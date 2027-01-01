/**
 * Minimal, dependency-free PNG encoder for the screenshot backend (task 3.11).
 *
 * The Phase 1 `render <html> -o out.png` command (Requirement 14.1) must turn a
 * rendered {@link Surface} into real PNG bytes. The backend is a *stage* and may
 * import ONLY `@browser-engine/ir` (`local/no-cross-stage-import`), so it cannot
 * reuse the test-harness codec — it owns its own encoder here. Node ships
 * `zlib` (the exact DEFLATE/zlib stream PNG uses), so a correct encoder for the
 * 8-bit, non-interlaced, RGBA PNGs a screenshot needs is only a few dozen lines,
 * which keeps the backend self-contained and matches the project's
 * compat-per-LOC ethos.
 *
 * Output subset: bit depth 8, color type 6 (RGBA), non-interlaced, filter 0
 * (None) on every scanline. This is the standard subset the reftest decoder
 * (`@browser-engine/test-harness`) reads back, so encoded screenshots round-trip
 * through the harness for pixel comparison (Requirement 10.4).
 */
import zlib from "node:zlib";

import type { ImageIntrinsicSize } from "@browser-engine/ir";
import type { Surface } from "./surface.js";

/** The 8-byte PNG file signature. */
const PNG_SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const PNG_END_CHUNK = Uint8Array.from([0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
const PNG_DEPTHS: ReadonlyMap<number, readonly number[]> = new Map([
  [0, [1, 2, 4, 8, 16]], [2, [8, 16]], [3, [1, 2, 4, 8]], [4, [8, 16]], [6, [8, 16]],
]);

/** Standard CRC-32 lookup table (PNG chunk integrity). */
const CRC_TABLE: Uint32Array = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

/** CRC-32 of a byte range (PNG chunk checksum). */
export function crc32(bytes: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < bytes.length; i += 1) {
    const byte = bytes[i] as number;
    const idx = (c ^ byte) & 0xff;
    c = (CRC_TABLE[idx] as number) ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

export function readPngIntrinsicSize(prefix: Uint8Array): ImageIntrinsicSize | null | undefined {
  if (prefix.length < PNG_SIGNATURE.length) return undefined;
  if (!PNG_SIGNATURE.every((byte, index) => prefix[index] === byte)) return null;
  if (prefix.length < 33) return undefined;
  const view = new DataView(prefix.buffer, prefix.byteOffset, prefix.byteLength);
  if (view.getUint32(8) !== 13 || view.getUint32(12) !== 0x49484452 ||
      view.getUint32(29) !== crc32(prefix.subarray(12, 29))) return null;
  const width = view.getUint32(16);
  const height = view.getUint32(20);
  if (width === 0 || height === 0 || width > 0x7fffffff || height > 0x7fffffff) return null;
  if (PNG_DEPTHS.get(view.getUint8(25))?.includes(view.getUint8(24)) !== true ||
      view.getUint8(26) !== 0 || view.getUint8(27) !== 0 || view.getUint8(28) > 1) return null;
  for (let offset = 33; offset + 8 <= prefix.length;) {
    const length = view.getUint32(offset);
    const type = view.getUint32(offset + 4);
    if (type === 0x49444154) return { width, height };
    if (type === 0x65584966 || type === 0x49454e44 || length > 0x7fffffff) return null;
    offset += 12 + length;
  }
  return undefined;
}

export function endsWithPngImageEnd(bytes: Uint8Array): boolean {
  const offset = bytes.length - PNG_END_CHUNK.length;
  return offset >= 0 && PNG_END_CHUNK.every((byte, index) => bytes[offset + index] === byte);
}

/** Assemble one length-tagged, CRC-checked PNG chunk (`type` + `data`). */
export function makeChunk(type: string, data: Uint8Array): Uint8Array {
  const chunk = new Uint8Array(12 + data.length);
  const view = new DataView(chunk.buffer);
  view.setUint32(0, data.length);
  for (let i = 0; i < 4; i += 1) {
    chunk[4 + i] = type.charCodeAt(i);
  }
  chunk.set(data, 8);
  const crcInput = chunk.subarray(4, 8 + data.length);
  view.setUint32(8 + data.length, crc32(crcInput));
  return chunk;
}

/**
 * Encode a {@link Surface} (8-bit RGBA pixel buffer) into PNG bytes (color type
 * 6, non-interlaced, filter None). Round-trips with the reftest harness's
 * `decodePng`.
 *
 * @throws Error if the surface's pixel buffer length does not match its
 *   declared `width × height × 4` (a corrupt Surface).
 */
export interface EncodePngOptions {
  readonly level?: number;
}

export function encodeSurfaceToPng(surface: Surface, options: EncodePngOptions = {}): Uint8Array {
  const { width, height, pixels } = surface;
  if (pixels.length !== width * height * 4) {
    throw new Error(
      `Surface pixel length ${pixels.length} does not match ${width}x${height} RGBA (${width * height * 4})`,
    );
  }

  const stride = width * 4;
  // Filtered scanlines: a leading filter-type byte (0 = None) per row.
  const filtered = new Uint8Array((stride + 1) * height);
  for (let y = 0; y < height; y += 1) {
    const rowStart = y * (stride + 1);
    const inStart = y * stride;
    filtered.set(pixels.subarray(inStart, inStart + stride), rowStart + 1);
  }

  const level = options.level ?? 1;
  const compressed = zlib.deflateSync(filtered, { level });

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width);
  ihdrView.setUint32(4, height);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  ihdr[10] = 0; // compression method (DEFLATE)
  ihdr[11] = 0; // filter method
  ihdr[12] = 0; // interlace (none)

  const chunks = [
    makeChunk("IHDR", ihdr),
    makeChunk("IDAT", new Uint8Array(compressed)),
    makeChunk("IEND", new Uint8Array(0)),
  ];

  let total = PNG_SIGNATURE.length;
  for (const chunk of chunks) total += chunk.length;
  const out = new Uint8Array(total);
  out.set(PNG_SIGNATURE, 0);
  let pos = PNG_SIGNATURE.length;
  for (const chunk of chunks) {
    out.set(chunk, pos);
    pos += chunk.length;
  }
  return out;
}
