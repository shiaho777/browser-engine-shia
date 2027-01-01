import { releaseRasterStorage } from "./renderer-memory.js";
import { isMarkedAsUntransferable } from "node:worker_threads";
import { setImmediate as yieldTurn } from "node:timers/promises";
import { copySurfaceRows, fullWidthPatchRows } from "./surface-patch.js";
import { promisify } from "node:util";
import * as zlib from "node:zlib";
import type { VideoOverlayRect } from "./media-scene.js";

interface SceneBand {
  readonly bytes: Uint8Array;
  readonly rgb: boolean;
}

export interface SceneBands {
  readonly bands: readonly SceneBand[];
  readonly width: number;
  readonly height: number;
  readonly generation: string;
}

const inflate = promisify(zlib.inflateRaw);
const unzstd = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : undefined;
const rowsPerBand = (stride: number) => Math.max(1, Math.floor(1024 * 1024 / stride));

function expandRgb(band: SceneBand, output: Uint8Array): void {
  const { bytes } = band;
  if (bytes.length !== output.length / 4 * 3) throw new Error("Invalid RGB scene band");
  for (let i = 0, j = 0; i < bytes.length; i += 3, j += 4) {
    output[j] = bytes[i]!;
    output[j + 1] = bytes[i + 1]!;
    output[j + 2] = bytes[i + 2]!;
    output[j + 3] = 255;
  }
}

function opaque(input: Buffer): boolean {
  for (let i = 3; i < input.length; i += 4) if (input[i] !== 255) return false;
  return true;
}

function compress(input: Buffer): SceneBand {
  const bytes = unzstd ? zlib.zstdCompressSync(input, { params: { [zlib.constants.ZSTD_c_compressionLevel]: 1 } })
    : zlib.deflateRawSync(input, { level: 1 });
  const rgbLength = input.length / 4 * 3;
  if (bytes.length > rgbLength && opaque(input)) {
    const packed = new Uint8Array(new SharedArrayBuffer(rgbLength));
    for (let i = 0, j = 0; i < input.length; i += 4, j += 3) {
      packed[j] = input[i]!;
      packed[j + 1] = input[i + 1]!;
      packed[j + 2] = input[i + 2]!;
    }
    return { bytes: packed, rgb: true };
  }
  const saved = new Uint8Array(new SharedArrayBuffer(bytes.length));
  saved.set(bytes);
  return { bytes: saved, rgb: false };
}

export function saveBands(width: number, height: number, generation: string, raw: Buffer, limit: number,
  rects?: readonly VideoOverlayRect[], previous?: SceneBands): SceneBands | undefined {
  const stride = width * 4;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width <= 0 || height <= 0 ||
      stride * height > 64 * 1024 * 1024 || (rects ? previous?.width !== width || previous.height !== height
        : raw.length !== stride * height)) return;
  const rows = rowsPerBand(stride);
  const bands: SceneBand[] = [];
  let total = 0;
  const retained = new Set<SceneBand>();
  let previousInput: Buffer | undefined;
  for (let top = 0; top < height; top += rows) {
    const bottom = Math.min(height, top + rows);
    const length = (bottom - top) * stride;
    let data = previous?.bands[bands.length];
    let input: Buffer | undefined;
    if (!rects) input = raw.subarray(top * stride, bottom * stride);
    else if (data && rects.some(([, y, , h]) => y < bottom && y + h > top)) {
      input = fullWidthPatchRows(raw, rects, width, top, bottom);
      if (!input) {
        const opts = { chunkSize: Math.max(64, length), maxOutputLength: length };
        input = data.rgb ? Buffer.allocUnsafe(length)
          : unzstd ? zlib.zstdDecompressSync(data.bytes, opts) : zlib.inflateRawSync(data.bytes, opts);
        if (data.rgb) expandRgb(data, input);
        if (input.byteLength !== length) return;
        copySurfaceRows(raw, rects, width, top, bottom, input);
      }
    }
    if (input) data = previousInput && input.equals(previousInput) ? bands[bands.length - 1] : compress(input);
    previousInput = input?.buffer === raw.buffer ? input : undefined;
    if (!data) return;
    if (!retained.has(data)) {
      if ((total += data.bytes.byteLength) > limit) return;
      retained.add(data);
    }
    bands.push(data);
  }
  return { width, height, generation, bands };
}

function discardBand(bytes: Uint8Array): void {
  if (bytes.buffer instanceof ArrayBuffer && !isMarkedAsUntransferable(bytes.buffer)) releaseRasterStorage(bytes.buffer);
}

async function decodeBands(layer: SceneBands, valid: () => boolean, output?: Uint8Array): Promise<Uint8Array[] | null> {
  const stride = layer.width * 4;
  const total = stride * layer.height;
  const step = rowsPerBand(stride) * stride;
  const parts: Uint8Array[] = [];
  let offset = 0;
  let complete = false;
  try {
    let last: SceneBand | undefined;
    for (const band of layer.bands) {
      const length = Math.min(total - offset, step);
      if (!valid() || length <= 0) return null;
      if (band === last && length === step) {
        await yieldTurn();
        if (!valid()) return null;
        if (output) output.copyWithin(offset, offset - step, offset);
        else parts.push(Uint8Array.from(parts[parts.length - 1]!));
      } else if (band.rgb) {
        await yieldTurn();
        if (!valid()) return null;
        const pixels = output?.subarray(offset, offset + length) ?? new Uint8Array(length);
        if (!output) parts.push(pixels);
        expandRgb(band, pixels);
      } else {
        const opts = { chunkSize: Math.max(64, length + 1), maxOutputLength: length };
        const decoded = unzstd ? await unzstd(band.bytes, opts) : await inflate(band.bytes, opts);
        if (!valid() || decoded.length !== length) {
          discardBand(decoded);
          return null;
        }
        if (output) {
          output.set(decoded, offset);
          discardBand(decoded);
        } else parts.push(decoded);
      }
      offset += length;
      last = band;
    }
    complete = offset === total;
    return complete ? parts : null;
  } finally {
    if (!complete) {
      if (output) discardBand(output);
      for (const part of parts) discardBand(part);
    }
  }
}

export function readBandParts(layer: SceneBands, valid: () => boolean): Promise<readonly Uint8Array[] | null> {
  return decodeBands(layer, valid);
}

export async function readBands(layer: SceneBands, valid: () => boolean): Promise<Uint8Array | null> {
  if (!valid()) return null;
  const bytes = new Uint8Array(layer.width * layer.height * 4);
  return await decodeBands(layer, valid, bytes) ? bytes : null;
}
