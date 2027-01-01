import { createRequire } from "node:module";
import { px, registerImageViewportRasterizer, type DecodedImage, type Rect } from "@browser-engine/ir";

let decoder: typeof import("../bin/svg/raster.cjs") | undefined;
let initialization: Promise<void> | undefined;
const require = createRequire(import.meta.url);

export interface SvgFontSource {
  readonly family: string;
  readonly bytes: Uint8Array;
  readonly index: number;
}

type NativeSvgFace = import("../bin/svg/raster.cjs").SvgFontFace;
type NativeSvgFonts = import("../bin/svg/raster.cjs").SvgFontDatabase;
const svgFaces = new Map<SvgFontSource, NativeSvgFace>();
let svgFaceBytes = 0;
let svgFaceBudget = 48 * 1024 * 1024;

function trimSvgFaces(): void {
  while (svgFaces.size && (svgFaceBytes > svgFaceBudget || svgFaces.size > 128)) {
    const [source, face] = svgFaces.entries().next().value!;
    svgFaces.delete(source);
    svgFaceBytes -= source.bytes.byteLength;
    face.free();
  }
}

export function setSvgFontBackground(background: boolean): void {
  svgFaceBudget = (background ? 4 : 48) * 1024 * 1024;
  trimSvgFaces();
}

function svgFontDatabase(fonts: readonly SvgFontSource[]): NativeSvgFonts | undefined {
  if (fonts.length === 0 || decoder === undefined) return undefined;
  const db = new decoder.SvgFontDatabase();
  try {
    for (const source of fonts) {
      let face = svgFaces.get(source);
      if (face !== undefined) svgFaces.delete(source);
      else {
        face = decoder.load_svg_font(source.bytes, source.index, source.family);
        if (face === undefined) continue;
        svgFaceBytes += source.bytes.byteLength;
      }
      svgFaces.set(source, face);
      db.add(face);
      trimSvgFaces();
    }
    return db;
  } catch (error) {
    db.free();
    throw error;
  }
}

export function svgPathMetrics(data: string, distance: number): Float64Array | undefined {
  decoder ??= require("../bin/svg/raster.cjs") as typeof import("../bin/svg/raster.cjs");
  return decoder.svg_path_metrics(data, distance);
}

export function measureSvg(bytes: Uint8Array, id: string, width: number, height: number, fonts: readonly SvgFontSource[] = []): { local: Rect; absolute: Rect } | undefined {
  try {
    decoder ??= require("../bin/svg/raster.cjs") as typeof import("../bin/svg/raster.cjs");
    const db = svgFontDatabase(fonts);
    let values: Float32Array | undefined;
    try {
      values = db === undefined ? decoder.measure_svg(bytes, id, width, height)
        : decoder.measure_svg_with_fonts(bytes, id, width, height, db);
    } finally {
      db?.free();
    }
    if (values === undefined || values.length !== 8) return undefined;
    const rect = (offset: number): Rect => ({ x: px(values[offset]!), y: px(values[offset + 1]!),
      width: px(values[offset + 2]!), height: px(values[offset + 3]!) });
    return { local: rect(0), absolute: rect(4) };
  } catch {
    return undefined;
  }
}

export function sniffSvg(bytes: Uint8Array): boolean {
  const first = bytes[0];
  if (first !== 0x3c && first !== 0xef && first !== 0x20 && first !== 0x09 && first !== 0x0a && first !== 0x0d) return false;
  const source = new TextDecoder().decode(bytes.subarray(0, 8192));
  return /^(?:\s|<!--[^]*?-->|<\?[^]*?\?>|<!DOCTYPE[^]*?>)*<svg(?:\s|\/?>)/u.test(source);
}

export function loadSvgDecoder(): Promise<void> {
  initialization ??= import("../bin/svg/raster.cjs").then((module) => {
    decoder = module;
  }).catch((error: unknown) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}

function decodeSvgFrame(bytes: Uint8Array, rasterScale: number, viewport?: { width: number; height: number }, fonts: readonly SvgFontSource[] = []): DecodedImage | undefined {
  try {
    const db = svgFontDatabase(fonts);
    let frame: import("../bin/svg/raster.cjs").SvgRaster | undefined;
    try {
      frame = db === undefined ? viewport === undefined ? decoder?.decode_svg(bytes, rasterScale)
        : decoder?.decode_svg_at(bytes, rasterScale, viewport.width, viewport.height)
        : viewport === undefined ? decoder?.decode_svg_with_fonts(bytes, rasterScale, db)
          : decoder?.decode_svg_at_with_fonts(bytes, rasterScale, viewport.width, viewport.height, db);
    } finally {
      db?.free();
    }
    if (frame === undefined) return undefined;
    const { width, height, intrinsic_width: intrinsicWidth, intrinsic_height: intrinsicHeight,
      intrinsic_aspect_ratio: aspectRatio, relative_width: relativeWidth, relative_height: relativeHeight } = frame;
    const rgba = frame.into_pixels();
    if (rgba.length !== width * height * 4) return undefined;
    const pixels = new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.byteLength);
    return { width, height, pixels, format: "svg",
      ...(width === intrinsicWidth && height === intrinsicHeight && !(aspectRatio > 0) && !relativeWidth && !relativeHeight ? {}
        : { intrinsicSize: { width: intrinsicWidth, height: intrinsicHeight,
            ...(aspectRatio > 0 ? { aspectRatio } : {}),
            ...(relativeWidth ? { relativeWidth: true as const } : {}),
            ...(relativeHeight ? { relativeHeight: true as const } : {}) } }) };
  } catch {
    return undefined;
  }
}

export function decodeSvg(bytes: Uint8Array, rasterScale = 1, fonts: readonly SvgFontSource[] = []): DecodedImage | undefined {
  const image = decodeSvgFrame(bytes, rasterScale, undefined, fonts);
  if (image === undefined) return undefined;
  const natural = image.intrinsicSize ?? image;
  if (natural.width === 0 || natural.height === 0) return image;
  const source = bytes.slice();
  const variants = new Map<string, WeakRef<DecodedImage>>();
  registerImageViewportRasterizer(image, (width, height) => {
    width = Math.round(width * 64) / 64;
    height = Math.round(height * 64) / 64;
    if (width === natural.width && height === natural.height) return image;
    const key = `${width}/${height}`;
    const cached = variants.get(key)?.deref();
    if (cached !== undefined) return cached;
    const raster = decodeSvgFrame(source, rasterScale, { width, height }, fonts);
    if (raster === undefined) return undefined;
    if (variants.size >= 8) variants.delete(variants.keys().next().value!);
    variants.set(key, new WeakRef(raster));
    return raster;
  });
  return image;
}
