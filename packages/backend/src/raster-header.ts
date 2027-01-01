import type { ImageIntrinsicSize } from "@browser-engine/ir";
import { readAvifIntrinsicSize } from "./avif-header.js";
import { sniffImageFormat } from "./codecs.js";
import { endsWithPngImageEnd, readPngIntrinsicSize } from "./png.js";

interface RasterImageHeader extends ImageIntrinsicSize {
  readonly format: "png" | "jpeg" | "gif" | "webp" | "avif";
  readonly fileSize?: number;
}

function exifOrientation(bytes: DataView): number | null | undefined {
  if (bytes.byteLength < 8) return null;
  const order = bytes.getUint16(0);
  if (order !== 0x4949 && order !== 0x4d4d) return null;
  const littleEndian = order === 0x4949;
  if (bytes.getUint16(2, littleEndian) !== 42) return null;
  const start = bytes.getUint32(4, littleEndian);
  if (start < 8 || start + 2 > bytes.byteLength) return null;
  const count = bytes.getUint16(start, littleEndian);
  const end = start + 2 + count * 12;
  if (end > bytes.byteLength) return null;
  for (let entry = start + 2; entry < end; entry += 12) {
    if (bytes.getUint16(entry, littleEndian) !== 0x0112) continue;
    if (bytes.getUint16(entry + 2, littleEndian) !== 3 || bytes.getUint32(entry + 4, littleEndian) !== 1) return null;
    const value = bytes.getUint16(entry + 8, littleEndian);
    return value >= 1 && value <= 8 ? value : null;
  }
  return undefined;
}

const JPEG_FRAME_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

function jpegSize(bytes: DataView): ImageIntrinsicSize | null | undefined {
  let size: ImageIntrinsicSize | undefined;
  let orientation: number | undefined;
  let offset = 2;
  while (offset < bytes.byteLength) {
    if (bytes.getUint8(offset) !== 0xff) return null;
    do { offset += 1; } while (offset < bytes.byteLength && bytes.getUint8(offset) === 0xff);
    if (offset + 3 > bytes.byteLength) return undefined;
    const marker = bytes.getUint8(offset++);
    if (marker === 0 || marker === 0xd8 || marker === 0xd9) return null;
    const length = bytes.getUint16(offset);
    if (length < 2) return null;
    if (offset + length > bytes.byteLength) return undefined;
    if (marker === 0xda) {
      if (size === undefined) return null;
      return orientation !== undefined && orientation >= 5 ? { width: size.height, height: size.width } : size;
    }
    if (marker === 0xe1 && length >= 8 && bytes.getUint32(offset + 2) === 0x45786966 && bytes.getUint16(offset + 6) === 0) {
      const tags = new DataView(bytes.buffer, bytes.byteOffset + offset + 8, length - 8);
      const value = exifOrientation(tags);
      if (value === null) return null;
      orientation ??= value;
    }
    if (JPEG_FRAME_MARKERS.has(marker)) {
      if (length < 8) return null;
      const height = bytes.getUint16(offset + 3);
      const width = bytes.getUint16(offset + 5);
      if (width === 0 || height === 0) return null;
      size = { width, height };
    }
    offset += length;
  }
  return undefined;
}

function webpFrameSize(bytes: DataView, chunk: number, start: number, length: number): ImageIntrinsicSize | null | undefined {
  if (chunk === 0x5650384c) {
    if (length < 5) return null;
    if (bytes.byteLength < start + 5) return undefined;
    const bits = bytes.getUint32(start + 1, true);
    if (bytes.getUint8(start) !== 0x2f || bits >>> 29 !== 0) return null;
    return { width: 1 + (bits & 0x3fff), height: 1 + ((bits >>> 14) & 0x3fff) };
  }
  if (length < 10) return null;
  if (bytes.byteLength < start + 10) return undefined;
  if ((bytes.getUint8(start) & 1) !== 0 || bytes.getUint8(start + 3) !== 0x9d || bytes.getUint16(start + 4) !== 0x012a) return null;
  const width = bytes.getUint16(start + 6, true) & 0x3fff;
  const height = bytes.getUint16(start + 8, true) & 0x3fff;
  return width === 0 || height === 0 ? null : { width, height };
}

function webpHeader(bytes: DataView): RasterImageHeader | null | undefined {
  if (bytes.byteLength < 20) return undefined;
  const fileSize = bytes.getUint32(4, true) + 8;
  let canvas: ImageIntrinsicSize | undefined;
  for (let position = 12; position + 8 <= bytes.byteLength;) {
    const chunk = bytes.getUint32(position);
    const length = bytes.getUint32(position + 4, true);
    const start = position + 8;
    const end = start + length + (length & 1);
    if (end > fileSize) return null;
    if (chunk === 0x56503858) {
      if (position !== 12 || length !== 10) return null;
      if (bytes.byteLength < end) return undefined;
      if ((bytes.getUint8(start) & 0x0a) !== 0) return null;
      const width = 1 + (bytes.getUint32(start + 3, true) >>> 8);
      const height = 1 + (bytes.getUint32(start + 6, true) >>> 8);
      if (width * height > 0xffffffff) return null;
      canvas = { width, height };
    } else if (chunk === 0x5650384c || chunk === 0x56503820) {
      const size = webpFrameSize(bytes, chunk, start, length);
      if (size == null) return size;
      if (canvas !== undefined && (size.width !== canvas.width || size.height !== canvas.height)) return null;
      return { ...size, format: "webp", fileSize };
    }
    position = end;
  }
  return undefined;
}

function gifHeader(bytes: DataView): RasterImageHeader | null | undefined {
  if (bytes.byteLength < 13) return undefined;
  if (bytes.getUint8(5) !== 0x61) return null;
  const width = bytes.getUint16(6, true);
  const height = bytes.getUint16(8, true);
  if (width === 0 || height === 0) return null;
  const paletteSize = (flags: number): number => (flags & 0x80) === 0 ? 0 : 3 << ((flags & 7) + 1);
  let offset = 13 + paletteSize(bytes.getUint8(10));
  while (offset < bytes.byteLength) {
    const block = bytes.getUint8(offset++);
    if (block === 0x2c) {
      if (offset + 9 > bytes.byteLength) return undefined;
      const left = bytes.getUint16(offset, true);
      const top = bytes.getUint16(offset + 2, true);
      const frameWidth = bytes.getUint16(offset + 4, true);
      const frameHeight = bytes.getUint16(offset + 6, true);
      if (frameWidth === 0 || frameHeight === 0 || left + frameWidth > width || top + frameHeight > height) return null;
      const dataStart = offset + 9 + paletteSize(bytes.getUint8(offset + 8));
      return dataStart < bytes.byteLength ? { format: "gif", width, height } : undefined;
    }
    if (block !== 0x21) return null;
    offset += 1;
    while (offset < bytes.byteLength) {
      const size = bytes.getUint8(offset++);
      if (size === 0) break;
      offset += size;
    }
  }
  return undefined;
}

export function readRasterImageHeader(bytes: Uint8Array): RasterImageHeader | null | undefined {
  if (bytes.byteLength < 12) return undefined;
  const format = sniffImageFormat(bytes.subarray(0, 12));
  if (format === "png") {
    const size = readPngIntrinsicSize(bytes);
    return size == null ? size : { ...size, format };
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (format === "jpeg") {
    const size = jpegSize(view);
    return size == null ? size : { ...size, format };
  }
  if (format === "webp") return webpHeader(view);
  if (format === "gif") return gifHeader(view);
  if (view.getUint32(4) === 0x66747970) {
    const size = readAvifIntrinsicSize(view);
    return size == null ? size : { ...size, format: "avif" };
  }
  return null;
}

export function rasterImageBodyComplete(header: RasterImageHeader, chunk: Uint8Array, count: number): boolean {
  switch (header.format) {
    case "png": return endsWithPngImageEnd(chunk);
    case "jpeg": return chunk.at(-2) === 0xff && chunk.at(-1) === 0xd9;
    case "gif": return chunk.at(-1) === 0x3b;
    case "webp": return header.fileSize !== undefined && count >= header.fileSize;
    case "avif": return false;
  }
}
