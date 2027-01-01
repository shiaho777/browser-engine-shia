/**
 * Raster image decoding via the CanvasKit codec surface (RFC 0007).
 *
 * `MakeImageFromEncoded` decodes PNG/JPEG/WebP/GIF/BMP/ICO/AVIF in-process —
 * the same WASM Skia build that rasterizes for {@link SkiaBackend}. Pixels are
 * read back as straight-alpha RGBA8888, matching the `DecodedImage.pixels`
 * contract every backend already consumes. Decoding replaces the previous
 * subprocess shells (`dwebp`/`magick`/`sips` + temp files) entirely.
 *
 * Two entry points share one rule: the ASYNC path always has Skia (it awaits
 * {@link loadCanvasKit}); the SYNC path uses Skia only when the module is
 * already initialized, so a synchronous decode never blocks on WASM startup.
 */
import type { DecodedImage, ImageFrame } from "@browser-engine/ir";

import { canvasKitForDrawing, loadCanvasKit } from "./skia.js";
import { decodeSvg, loadSvgDecoder, sniffSvg, type SvgFontSource } from "./svg.js";
import { decodeAvif, loadAvifDecoder } from "./avif.js";
import { decodeApng, hasPngAnimationControl } from "./apng.js";

type CanvasKit = NonNullable<ReturnType<typeof canvasKitForDrawing>>;

/** The raster formats {@link sniffImageFormat} recognizes (magic bytes). */
export type ImageFormat = "png" | "jpeg" | "webp" | "gif" | "bmp" | "ico" | "avif" | "svg";

/** Pure magic-byte sniffing — no decode attempt, never throws. */
export function sniffImageFormat(bytes: Uint8Array): ImageFormat | undefined {
  const u32 = (off: number): number =>
    ((bytes[off]! << 24) | (bytes[off + 1]! << 16) | (bytes[off + 2]! << 8) | bytes[off + 3]!) >>> 0;
  if (bytes.length >= 8 && u32(0) === 0x89504e47) return "png";
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpeg";
  }
  // RIFF....WEBP
  if (
    bytes.length >= 12 &&
    u32(0) === 0x52494646 &&
    u32(8) === 0x57454250
  ) {
    return "webp";
  }
  if (bytes.length >= 6 && u32(0) === 0x47494638 && (bytes[4] === 0x37 || bytes[4] === 0x39)) {
    return "gif";
  }
  if (bytes.length >= 2 && bytes[0] === 0x42 && bytes[1] === 0x4d) return "bmp";
  if (bytes.length >= 4 && u32(0) === 0x00000100) return "ico";
  // ISOBMFF: size(4) + "ftyp" + brand — avif/avis (still or sequence).
  if (bytes.length >= 16 && u32(4) === 0x66747970) {
    const isAvif = (brand: number): boolean => brand === 0x61766966 || brand === 0x61766973;
    if (isAvif(u32(8))) return "avif";
    const end = Math.min(bytes.length, u32(0), 4096);
    for (let off = 16; off + 4 <= end; off += 4) {
      if (isAvif(u32(off))) return "avif";
    }
  }
  return sniffSvg(bytes) ? "svg" : undefined;
}

/** True when a PNG carries an `acTL` chunk (APNG). A still PNG does not. */
export function pngIsAnimated(bytes: Uint8Array): boolean {
  return sniffImageFormat(bytes) === "png" && hasPngAnimationControl(bytes);
}

function readStraightRgba(
  ck: CanvasKit,
  image: { width(): number; height(): number; readPixels: CanvasKitImage["readPixels"] },
  width: number,
  height: number,
): Uint8ClampedArray | undefined {
  const pixels = image.readPixels(0, 0, {
    width,
    height,
    alphaType: ck.AlphaType.Unpremul,
    colorType: ck.ColorType.RGBA_8888,
    colorSpace: ck.ColorSpace.SRGB,
  });
  if (pixels === null || pixels.length < width * height * 4) return undefined;
  return new Uint8ClampedArray(pixels.buffer, pixels.byteOffset, width * height * 4);
}

type CanvasKitImage = NonNullable<ReturnType<CanvasKit["MakeImageFromEncoded"]>>;

/**
 * Walk an animated codec. Returns `undefined` for a still (or a failed
 * multi-frame decode) so the caller can fall back to a single bitmap.
 */
function decodeAnimatedFrames(
  ck: CanvasKit,
  bytes: Uint8Array,
  format: ImageFormat,
): DecodedImage | undefined {
  const anim = ck.MakeAnimatedImageFromEncoded(bytes);
  if (anim === null) return undefined;
  try {
    const count = anim.getFrameCount();
    if (!(count > 1)) return undefined;
    const width = anim.width();
    const height = anim.height();
    if (!(width > 0) || !(height > 0)) return undefined;
    const frames: ImageFrame[] = [];
    for (let i = 0; i < count; i += 1) {
      const delay = anim.currentFrameDuration();
      const still = anim.makeImageAtCurrentFrame();
      if (still === null) return undefined;
      try {
        const pixels = readStraightRgba(ck, still, width, height);
        if (pixels === undefined) return undefined;
        frames.push({ delayMs: delay > 0 ? delay : 100, pixels });
      } finally {
        still.delete();
      }
      if (i + 1 < count && anim.decodeNextFrame() < 0) break;
    }
    const first = frames[0];
    if (first === undefined || frames.length < 2) return undefined;
    const repetition = anim.getRepetitionCount();
    return {
      width,
      height,
      pixels: first.pixels,
      format,
      frames,
      ...(repetition > 0 ? { loopCount: repetition } : {}),
    };
  } finally {
    anim.delete();
  }
}

function decodeStillImage(
  ck: CanvasKit,
  bytes: Uint8Array,
  format: ImageFormat,
): DecodedImage | undefined {
  const image = ck.MakeImageFromEncoded(bytes);
  if (image === null) return undefined;
  try {
    const width = image.width();
    const height = image.height();
    if (!(width > 0) || !(height > 0)) return undefined;
    const pixels = readStraightRgba(ck, image, width, height);
    if (pixels === undefined) return undefined;
    return { width, height, pixels, format };
  } finally {
    image.delete();
  }
}

/**
 * Decode `bytes` through the ALREADY-INITIALIZED CanvasKit codec set.
 * Returns `undefined` when Skia is not warm or the bytes are not a supported
 * encoded image — callers chain fallbacks, nothing throws.
 *
 * GIF, animated WebP, APNG, and animated AVIF keep every frame. A still
 * image stays a single bitmap with no `frames` array.
 */
export function decodeImageBytes(bytes: Uint8Array, svgFonts: readonly SvgFontSource[] = []): DecodedImage | undefined {
  const format = sniffImageFormat(bytes);
  if (format === "svg") return decodeSvg(bytes, 1, svgFonts);
  if (format === "avif") return decodeAvif(bytes);
  if (format === undefined) return undefined;
  const ck = canvasKitForDrawing();
  if (ck === undefined) return undefined;
  if (format === "png" && hasPngAnimationControl(bytes)) {
    return decodeApng(bytes, (frame) => decodeStillImage(ck, frame, "png")) ?? decodeStillImage(ck, bytes, format);
  }
  if (format === "gif" || format === "webp") {
    const animated = decodeAnimatedFrames(ck, bytes, format);
    if (animated !== undefined) return animated;
  }
  return decodeStillImage(ck, bytes, format);
}

/**
 * Decode `bytes` ensuring the CanvasKit module is loaded first — the async
 * resource phase's entry point (full format coverage, no host tools).
 */
export async function decodeImageBytesAsync(
  bytes: Uint8Array,
  svgScale = 1,
  svgFonts: readonly SvgFontSource[] = [],
): Promise<DecodedImage | undefined> {
  try {
    const format = sniffImageFormat(bytes);
    if (format === "svg") {
      await loadSvgDecoder();
      return decodeSvg(bytes, svgScale, svgFonts);
    }
    if (format === "avif") {
      await loadAvifDecoder();
      return decodeAvif(bytes);
    }
    await loadCanvasKit();
  } catch {
    return undefined;
  }
  return decodeImageBytes(bytes);
}
