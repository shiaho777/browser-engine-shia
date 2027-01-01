import type { DecodedImage, ImageFrame } from "@browser-engine/ir";
import { crc32, makeChunk } from "./png.js";

const IHDR = 0x49484452;
const IDAT = 0x49444154;
const IEND = 0x49454e44;
const ACTL = 0x6163544c;
const FCTL = 0x6663544c;
const FDAT = 0x66644154;
const DECODED_BYTE_LIMIT = 128 * 1024 * 1024;

interface PngChunk {
  readonly type: number;
  readonly data: Uint8Array;
  readonly raw: Uint8Array;
}

interface Control {
  readonly width: number;
  readonly height: number;
  readonly x: number;
  readonly y: number;
  readonly delayMs: number;
  readonly dispose: number;
  readonly blend: number;
  readonly data: PngChunk[];
}

function* chunks(bytes: Uint8Array): Generator<PngChunk, void> {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 8; offset + 12 <= bytes.length;) {
    const size = view.getUint32(offset);
    const dataEnd = offset + 8 + size;
    const end = dataEnd + 4;
    if (end > bytes.length) return;
    const type = view.getUint32(offset + 4);
    const raw = bytes.subarray(offset, end);
    yield { type, raw, data: bytes.subarray(offset + 8, dataEnd) };
    if (type === IEND) return;
    offset = end;
  }
}

function validChecksum(raw: Uint8Array): boolean {
  const stored = new DataView(raw.buffer, raw.byteOffset, raw.byteLength).getUint32(raw.length - 4);
  return stored === crc32(raw.subarray(4, -4));
}

export function hasPngAnimationControl(bytes: Uint8Array): boolean {
  for (const { type, data } of chunks(bytes)) {
    if (type === ACTL) return data.length === 8;
    if (type === IDAT) return false;
  }
  return false;
}

function joinChunks(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((size, part) => size + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    bytes.set(part, offset);
    offset += part.length;
  }
  return bytes;
}

function drawFrame(
  target: Uint8ClampedArray,
  source: Uint8ClampedArray,
  width: number,
  frame: Control,
): void {
  for (let y = 0; y < frame.height; y += 1) {
    const from = y * frame.width * 4;
    const to = ((frame.y + y) * width + frame.x) * 4;
    if (frame.blend === 0) {
      target.set(source.subarray(from, from + frame.width * 4), to);
      continue;
    }
    for (let x = 0; x < frame.width * 4; x += 4) {
      const src = from + x;
      const dest = to + x;
      const srcAlpha = source[src + 3]! / 255;
      if (srcAlpha === 0) continue;
      const background = (target[dest + 3]! / 255) * (1 - srcAlpha);
      const alpha = srcAlpha + background;
      for (let channel = 0; channel < 3; channel += 1) {
        target[dest + channel] = (source[src + channel]! * srcAlpha + target[dest + channel]! * background) / alpha;
      }
      target[dest + 3] = alpha * 255;
    }
  }
}

export function decodeApng(
  bytes: Uint8Array,
  decodePng: (frame: Uint8Array) => DecodedImage | undefined,
): DecodedImage | undefined {
  const parts = chunks(bytes);
  const header = parts.next().value;
  if (header === undefined || header.type !== IHDR || header.data.length !== 13 || !validChecksum(header.raw)) return undefined;
  const baseHeader = header.data.slice();
  const dimensions = new DataView(baseHeader.buffer, baseHeader.byteOffset, baseHeader.byteLength);
  const width = dimensions.getUint32(0);
  const height = dimensions.getUint32(4);
  const pixelBytes = width * height * 4;
  if (pixelBytes === 0 || pixelBytes > DECODED_BYTE_LIMIT) return undefined;
  const frameControls: Control[] = [];
  const common: Uint8Array[] = [];
  let expectedFrames = 0;
  let loopCount = 0;
  let seq = 0;
  let sawIdat = false;
  let idatEnded = false;
  let defaultIsFrame = false;
  let endChunk: Uint8Array | undefined;
  for (const { type, data, raw } of parts) {
    const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
    if (sawIdat && type !== IDAT) idatEnded = true;
    if ((type === ACTL || type === FCTL || type === FDAT || type === IEND) && !validChecksum(raw)) return undefined;
    switch (type) {
      case ACTL:
        if (sawIdat || expectedFrames !== 0 || data.length !== 8) return undefined;
        expectedFrames = view.getUint32(0);
        loopCount = view.getUint32(4);
        if (expectedFrames === 0 || (expectedFrames + 2) * pixelBytes > DECODED_BYTE_LIMIT) return undefined;
        break;
      case FCTL: {
        if (expectedFrames === 0 || data.length !== 26 || frameControls.length >= expectedFrames ||
            view.getUint32(0) !== seq++ || (!sawIdat && frameControls.length !== 0)) return undefined;
        const frame = {
          width: view.getUint32(4), height: view.getUint32(8),
          x: view.getUint32(12), y: view.getUint32(16),
          delayMs: Math.max(10, view.getUint16(20) * 1000 / (view.getUint16(22) || 100)),
          dispose: view.getUint8(24), blend: view.getUint8(25), data: [],
        };
        if (frame.width === 0 || frame.height === 0 || frame.x + frame.width > width || frame.y + frame.height > height ||
            frame.dispose > 2 || frame.blend > 1) return undefined;
        if (!sawIdat) {
          if (frame.x !== 0 || frame.y !== 0 || frame.width !== width || frame.height !== height) return undefined;
          defaultIsFrame = true;
        }
        frameControls.push(frame);
        break;
      }
      case IDAT:
        if (idatEnded || expectedFrames === 0) return undefined;
        sawIdat = true;
        if (defaultIsFrame) frameControls[0]!.data.push({ type, data, raw });
        break;
      case FDAT: {
        const frame = frameControls.at(-1);
        if (!sawIdat || frame === undefined || (defaultIsFrame && frameControls.length === 1) ||
            data.length < 4 || view.getUint32(0) !== seq++) return undefined;
        frame.data.push({ type, data, raw });
        break;
      }
      case IEND:
        if (data.length !== 0) return undefined;
        endChunk = raw;
        break;
      case IHDR:
        return undefined;
      default:
        if (!sawIdat) common.push(raw);
        break;
    }
  }
  if (!sawIdat || endChunk === undefined || frameControls.length !== expectedFrames || expectedFrames === 0) return undefined;
  const frames: ImageFrame[] = [];
  let canvas: Uint8ClampedArray = new Uint8ClampedArray(pixelBytes);
  for (const frame of frameControls) {
    if (frame.data.length === 0) return undefined;
    dimensions.setUint32(0, frame.width);
    dimensions.setUint32(4, frame.height);
    const imageData = frame.data.map((chunk) => chunk.type === IDAT ? chunk.raw : makeChunk("IDAT", chunk.data.subarray(4)));
    const encoded = joinChunks([bytes.subarray(0, 8), makeChunk("IHDR", baseHeader), ...common, ...imageData, endChunk]);
    const decoded = decodePng(encoded);
    if (decoded === undefined || decoded.width !== frame.width || decoded.height !== frame.height) return undefined;
    const wholeFrame = frame.width === width && frame.height === height;
    const replaces = frame.blend === 0 && wholeFrame;
    const pixels = replaces ? decoded.pixels : canvas.slice();
    if (!replaces) drawFrame(pixels, decoded.pixels, width, frame);
    frames.push({ delayMs: frame.delayMs, pixels });
    if (frame.dispose === 0) {
      canvas = pixels;
    } else if (frame.dispose === 1) {
      canvas = wholeFrame ? new Uint8ClampedArray(pixelBytes) : pixels.slice();
      if (!wholeFrame) {
        for (let y = frame.y; y < frame.y + frame.height; y += 1) {
          const start = (y * width + frame.x) * 4;
          canvas.fill(0, start, start + frame.width * 4);
        }
      }
    }
  }
  return {
    width, height, format: "png", pixels: frames[0]!.pixels,
    ...(frames.length > 1 ? { frames } : {}),
    ...(loopCount > 0 ? { loopCount } : {}),
  };
}
