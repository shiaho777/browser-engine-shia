import { createRequire } from "node:module";
import type { FontFace, GlyphRaster, GlyphRasterOptions } from "./types.js";

export interface SystemFontMatch {
  readonly path: string;
  readonly postscriptName: string;
  readonly family: string;
}

export type SystemFontMatcher = (base: string, text: string, language: string) => SystemFontMatch | undefined;

interface CoreTextFonts {
  readonly visitSystemFont?: <T>(fd: number, visit: (buffer: ArrayBuffer) => T) => T | undefined;
  readonly mapSystemFont?: (fd: number) => ArrayBuffer | undefined;
  readonly matchFont?: SystemFontMatcher;
  readonly createRasterFont?: (
    path: string, name: string, unitsPerEm: number, glyphCount: number, size: number, axes: readonly number[], suppressTracking: boolean,
  ) => object | undefined;
  readonly rasterGlyph?: (font: object, glyphId: number, subpixelX: number) => GlyphRaster<Float64Array | Uint8Array> | undefined;
  readonly glyphAdvance?: (font: object, glyphId: number) => number | undefined;
}

function loadCoreTextFonts(): CoreTextFonts | undefined {
  if (process.platform !== "darwin") return undefined;
  const require = createRequire(import.meta.url);
  try {
    return require(`./coretext-fonts-${process.arch}.node`) as CoreTextFonts;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "MODULE_NOT_FOUND") throw error;
    return undefined;
  }
}

const coreText = loadCoreTextFonts();
export const visitSystemFont = coreText?.visitSystemFont;
export const mapSystemFont = coreText?.mapSystemFont;
export const systemFontMatch = coreText?.matchFont;

export const hasSystemGlyphRaster = coreText?.createRasterFont !== undefined && coreText.rasterGlyph !== undefined;
interface SystemFontAtSize {
  readonly handle: object | null;
  advances?: Map<number, number | undefined>;
}

const systemFonts = new WeakMap<FontFace, Map<string, SystemFontAtSize>>();

function systemFontAtSize(
  face: FontFace, size: number, variations: GlyphRasterOptions["variations"], variationKey: string, suppressTracking: boolean,
): SystemFontAtSize | undefined {
  const identity = face.systemFont;
  if (identity === undefined || coreText?.createRasterFont === undefined) return undefined;
  let fonts = systemFonts.get(face);
  if (fonts === undefined) {
    fonts = new Map();
    systemFonts.set(face, fonts);
  }
  const key = `${size}/${variationKey}/${suppressTracking}`;
  let font = fonts.get(key);
  if (font === undefined) {
    const axes = variations?.flatMap(({ tag, value }) => [
      tag.charCodeAt(0) * 0x1000000 + tag.charCodeAt(1) * 0x10000 + tag.charCodeAt(2) * 0x100 + tag.charCodeAt(3),
      value,
    ]) ?? [];
    const handle = coreText.createRasterFont(
      identity.path, identity.postscriptName, face.unitsPerEm, face.numGlyphs, size, axes, suppressTracking,
    ) ?? null;
    font = { handle };
    if (fonts.size >= 16) fonts.delete(fonts.keys().next().value!);
    fonts.set(key, font);
  }
  return font;
}

export function rasterizeSystemMask(
  face: FontFace,
  glyphId: number,
  size: number,
  subpixelX: number,
  variations: GlyphRasterOptions["variations"],
  variationKey: string,
): GlyphRaster<Float64Array | Uint8Array> | undefined {
  if (coreText?.rasterGlyph === undefined) return undefined;
  const font = systemFontAtSize(face, size, variations, variationKey, false);
  return font?.handle == null ? undefined : coreText.rasterGlyph(font.handle, glyphId, subpixelX);
}

export function rasterizeSystemGlyph(...args: Parameters<typeof rasterizeSystemMask>): GlyphRaster | undefined {
  const raster = rasterizeSystemMask(...args);
  if (!raster) return;
  if (raster.coverage.BYTES_PER_ELEMENT !== 1) return raster as GlyphRaster;
  const source = raster.coverage;
  const coverage = new Float64Array(source.length);
  for (let i = 0; i < source.length; i++) coverage[i] = source[i]! / 255;
  return { ...raster, coverage };
}

export function bitmapGlyphAdvance(
  face: FontFace, glyphId: number, size: number, variations: GlyphRasterOptions["variations"], variationKey: string,
): number | undefined {
  if (coreText?.glyphAdvance === undefined) return undefined;
  const font = systemFontAtSize(face, size, variations, variationKey, true);
  if (font?.handle == null) return undefined;
  const advances = font.advances ??= new Map();
  if (!advances.has(glyphId)) {
    if (advances.size >= 512) advances.delete(advances.keys().next().value!);
    advances.set(glyphId, coreText.glyphAdvance(font.handle, glyphId));
  }
  return advances.get(glyphId);
}
