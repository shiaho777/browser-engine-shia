import type { VideoOverlayRect } from "./media-scene.js";

const PATCH_HEADER_BYTES = 24;
const PATCH_RECT_BYTES = 16;
const PATCH_LIMIT = 8;
export const repeatedRowCompression = 3;
export const solidRectCompression = 4;

export function rowCompression(packet: Uint8Array): number {
  return packet.length === PATCH_RECT_BYTES + 4 ? solidRectCompression : repeatedRowCompression;
}

export function packRepeatedRows(raw: Buffer, width: number, rect: VideoOverlayRect): Buffer | undefined {
  const [x, y, w, h] = rect;
  const stride = width * 4;
  const bytes = w * 4;
  const size = bytes * h;
  if (size < 32768 || size > 4 * 1024 * 1024 || h < 8 || bytes > 32768) return;
  const start = y * stride + x * 4;
  const last = start + (h - 1) * stride;
  if (last + bytes > raw.length || raw.readUInt32LE(start) !== raw.readUInt32LE(last)) return;
  if (width === w) {
    if (raw.compare(raw, start + stride, start + size, start, start + size - stride)) return;
  } else {
    for (let row = start + stride; row <= last; row += stride) {
      if (raw.compare(raw, start, start + bytes, row, row + bytes)) return;
    }
  }
  const uniform = bytes > 4 && raw.readUInt32LE(start) === raw.readUInt32LE(start + bytes - 4) &&
    raw.compare(raw, start, start + bytes - 4, start + 4, start + bytes) === 0;
  const patternBytes = uniform ? 4 : bytes;
  const packet = Buffer.allocUnsafeSlow(PATCH_RECT_BYTES + patternBytes);
  for (let i = 0; i < 4; i++) packet.writeUInt32LE(rect[i]!, i * 4);
  raw.copy(packet, PATCH_RECT_BYTES, start, start + patternBytes);
  return packet;
}

export function unpackRepeatedRows(data: Uint8Array, width: number, height: number, target?: ArrayBuffer,
  compression = repeatedRowCompression): Uint8Array {
  const packet = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  if (packet.length <= PATCH_RECT_BYTES) throw new Error("Missing repeated row");
  const x = packet.readUInt32LE(0), y = packet.readUInt32LE(4);
  const w = packet.readUInt32LE(8), h = packet.readUInt32LE(12);
  const bytes = w * 4;
  const size = bytes * h;
  const solid = compression === solidRectCompression;
  if ((!solid && compression !== repeatedRowCompression) || !w || h < 8 || x + w > width || y + h > height || bytes > 32768 ||
      size > 4 * 1024 * 1024 || size + PATCH_HEADER_BYTES + PATCH_RECT_BYTES >= width * height * 4 ||
      packet.length !== PATCH_RECT_BYTES + (solid ? 4 : bytes) || target && target.byteLength !== width * height * 4) {
    throw new Error("Invalid repeated surface row");
  }
  const pattern = packet.subarray(PATCH_RECT_BYTES);
  if (!target) {
    const update = Buffer.allocUnsafeSlow(PATCH_HEADER_BYTES + PATCH_RECT_BYTES + size);
    update.fill(0, 0, PATCH_HEADER_BYTES);
    update.writeUInt32LE(1, 4);
    packet.copy(update, PATCH_HEADER_BYTES, 0, PATCH_RECT_BYTES);
    update.fill(pattern, PATCH_HEADER_BYTES + PATCH_RECT_BYTES);
    return update;
  }
  if (solid) {
    const pixels = new Uint32Array(target);
    const word = pattern.byteOffset % 4 === 0 ? new Uint32Array(pattern.buffer, pattern.byteOffset, 1)[0]!
      : new Uint32Array(Uint8Array.from(pattern).buffer)[0]!;
    const from = y * width + x;
    if (width === w) pixels.fill(word, from, from + w * h);
    else for (let offset = from; offset < from + h * width; offset += width) pixels.fill(word, offset, offset + w);
    return new Uint8Array(target);
  }
  const output = Buffer.from(target);
  const start = (y * width + x) * 4;
  if (width === w) output.fill(pattern, start, start + size);
  else for (let row = 0; row < h; row++) pattern.copy(output, start + row * width * 4);
  return new Uint8Array(target);
}

export function patchPixelBytes(rects: readonly VideoOverlayRect[], width: number, height: number): number | undefined {
  if (rects.length === 0 || rects.length > PATCH_LIMIT) return undefined;
  let pixelBytes = 0;
  for (const [x, y, w, h] of rects) {
    if (![x, y, w, h].every(Number.isSafeInteger) || x < 0 || y < 0 || w <= 0 || h <= 0 || x + w > width || y + h > height) {
      return undefined;
    }
    pixelBytes += w * h * 4;
  }
  return PATCH_HEADER_BYTES + PATCH_RECT_BYTES * rects.length + pixelBytes < width * height * 4 ? pixelBytes : undefined;
}

export function overlayChanges(current: Buffer, previous: Buffer | readonly Uint8Array[], width: number, height: number): VideoOverlayRect[] {
  const stride = width * 4;
  const bandHeight = Math.ceil(height / PATCH_LIMIT);
  const blocks = Buffer.isBuffer(previous) ? [previous] : previous;
  const step = blocks[0]!.byteLength;
  const equal = (start: number, end: number): boolean => {
    const index = Math.floor(start / step);
    const offset = index * step;
    return current.compare(blocks[index]!, start - offset, end - offset, start, end) === 0;
  };
  const rects: VideoOverlayRect[] = [];
  for (let band = 0; band < height; band += bandHeight) {
    let top = height;
    let bottom = 0;
    let left = width;
    let right = 0;
    const bandEnd = Math.min(band + bandHeight, height);
    let scan = band;
    for (let row = band; row < bandEnd; row += 1) {
      const start = row * stride;
      if (row === scan) {
        const rows = Math.floor((step - start % step) / stride);
        scan = Math.min(row + Math.max(1, rows), bandEnd, row + 64);
        if (scan > row + 1 && equal(start, scan * stride)) {
          row = scan - 1;
          continue;
        }
      }
      const end = start + stride;
      if (equal(start, end)) continue;
      if (top === height) top = row;
      bottom = row + 1;
      if (left > 0 && !equal(start, start + left * 4)) {
        let clean = 0;
        let changed = left;
        while (changed - clean > 16) {
          const middle = Math.floor((clean + changed) / 2);
          if (equal(start, start + middle * 4)) clean = middle;
          else changed = middle;
        }
        left = clean;
      }
      if (right < width && !equal(start + right * 4, end)) {
        let changed = right;
        let clean = width;
        while (clean - changed > 16) {
          const middle = Math.floor((clean + changed) / 2);
          if (equal(start + middle * 4, end)) clean = middle;
          else changed = middle;
        }
        right = clean;
      }
    }
    if (top < bottom) rects.push([left, top, right - left, bottom - top]);
  }
  return rects.length === 0 ? [[0, 0, 1, 1]] : rects;
}

function surfacePacket(rects: readonly VideoOverlayRect[], pixelBytes: number, baseToken: number,
    videoRect?: readonly number[], allocate?: (size: number) => Buffer | undefined): Buffer {
  const length = PATCH_HEADER_BYTES + PATCH_RECT_BYTES * rects.length + pixelBytes;
  const bytes = allocate?.(length) ?? Buffer.allocUnsafeSlow(length);
  bytes.fill(0, 0, PATCH_HEADER_BYTES);
  bytes.writeUInt32LE(baseToken, 0);
  bytes.writeUInt32LE(rects.length, 4);
  videoRect?.forEach((value, index) => bytes.writeFloatLE(value, 8 + index * 4));
  let offset = PATCH_HEADER_BYTES;
  for (const rect of rects) {
    rect.forEach((value, index) => bytes.writeUInt32LE(value, offset + index * 4));
    offset += PATCH_RECT_BYTES;
  }
  return bytes;
}

export function scrollPacket(rects: readonly VideoOverlayRect[], pixelBytes: number, delta: number, allocate: (size: number) => Buffer | undefined) {
  const packet = surfacePacket(rects, pixelBytes, 0, undefined, allocate);
  markScroll(packet, delta);
  const pixels = new Uint8ClampedArray(packet.buffer, packet.byteOffset + packet.length - pixelBytes, pixelBytes);
  return { packet, pixels };
}

export function packSurface(raw: Buffer, width: number, rects: readonly VideoOverlayRect[], pixelBytes: number,
  baseToken: number, videoRect?: readonly number[], allocate?: (size: number) => Buffer | undefined): Buffer {
  const bytes = surfacePacket(rects, pixelBytes, baseToken, videoRect, allocate);
  let offset = PATCH_HEADER_BYTES + PATCH_RECT_BYTES * rects.length;
  for (const [x, y, w, h] of rects) {
    const rowBytes = w * 4;
    if (w === width) {
      raw.copy(bytes, offset, y * rowBytes, (y + h) * rowBytes);
      offset += rowBytes * h;
      continue;
    }
    for (let row = 0; row < h; row += 1) {
      const start = ((y + row) * width + x) * 4;
      raw.copy(bytes, offset, start, start + rowBytes);
      offset += rowBytes;
    }
  }
  return bytes;
}

const SCROLL_MARKER = 0x7fc05348;

export function markScroll(packet: Buffer, delta: number): void {
  packet.writeInt32LE(delta, 8);
  packet.writeUInt32LE(SCROLL_MARKER, 20);
}

export function scrollFits(delta: number, height: number): boolean {
  return delta !== 0 && Math.abs(delta) * 4 <= height * 3;
}

export function scrollOffset(packet: Buffer, height: number): number {
  if (packet.byteLength < PATCH_HEADER_BYTES || packet.readUInt32LE(20) !== SCROLL_MARKER) return 0;
  const delta = packet.readInt32LE(8);
  if (!scrollFits(delta, height)) throw new Error("Invalid surface displacement");
  return delta;
}

export function surfaceRegions(packet: Buffer, width: number, height: number, length: number): VideoOverlayRect[] {
  const rects: VideoOverlayRect[] = [];
  if (packet.length < PATCH_HEADER_BYTES || length >= width * height * 4) throw new Error("Invalid surface update");
  const count = packet.readUInt32LE(4);
  let offset = PATCH_HEADER_BYTES + count * PATCH_RECT_BYTES;
  if (count < 1 || count > PATCH_LIMIT || offset > packet.length) throw new Error("Invalid region count");
  for (let i = PATCH_HEADER_BYTES; i < PATCH_HEADER_BYTES + count * PATCH_RECT_BYTES; i += PATCH_RECT_BYTES) {
    const x = packet.readUInt32LE(i);
    const y = packet.readUInt32LE(i + 4);
    const w = packet.readUInt32LE(i + 8);
    const h = packet.readUInt32LE(i + 12);
    if (!w || !h || x + w > width || y + h > height || offset + w * h * 4 > length) {
      throw new Error("Invalid composition rectangle");
    }
    rects.push([x, y, w, h]);
    offset += w * h * 4;
  }
  if (offset !== length) throw new Error("Trailing pixels in surface update");
  const delta = scrollOffset(packet, height);
  if (delta) {
    if (!rects.some(([x, y, w, h]) => !x && w === width &&
        (delta < 0 ? !y && h >= -delta : y <= height - delta && y + h === height))) throw new Error("Missing exposed rows");
  }
  return rects;
}

export function applySurfacePatch(packet: Buffer, width: number, height: number, target?: Buffer): VideoOverlayRect[] {
  const rects = surfaceRegions(packet, width, height, packet.length);
  if (target) {
    const delta = scrollOffset(packet, height);
    if (delta) target.copyWithin(Math.max(0, -delta) * width * 4, Math.max(0, delta) * width * 4);
  }
  if (target) copySurfaceRows(packet, rects, width, 0, height, target);
  return rects;
}

export function fullWidthPatchRows(packet: Buffer, rects: readonly VideoOverlayRect[], width: number,
  top: number, bottom: number): Buffer | undefined {
  let offset = PATCH_HEADER_BYTES + rects.length * PATCH_RECT_BYTES;
  let start: number | undefined;
  for (const [x, y, w, h] of rects) {
    if (y < bottom && y + h > top) {
      if (x || w !== width || y > top || y + h < bottom) return;
      start = offset + (top - y) * width * 4;
    }
    offset += w * h * 4;
  }
  if (start === undefined) return;
  const end = start + (bottom - top) * width * 4;
  return end <= packet.length ? packet.subarray(start, end) : undefined;
}

export function patchRowsMatch(packet: Buffer, rects: readonly VideoOverlayRect[], width: number,
  top: number, bottom: number, prior: Uint8Array): boolean {
  let offset = PATCH_HEADER_BYTES + rects.length * PATCH_RECT_BYTES;
  for (const [x, y, w, h] of rects) {
    const size = w * 4;
    const first = Math.max(y, top);
    const end = Math.min(y + h, bottom);
    for (let row = first; row < end; row++) {
      const from = offset + (row - y) * size;
      const to = ((row - top) * width + x) * 4;
      const bytes = w === width ? (end - row) * size : size;
      if (packet.compare(prior, to, to + bytes, from, from + bytes)) return false;
      if (w === width) break;
    }
    offset += h * size;
  }
  return true;
}

export function copySurfaceRows(packet: Buffer, rects: readonly VideoOverlayRect[], width: number,
  top: number, bottom: number, target: Buffer): void {
  let offset = PATCH_HEADER_BYTES + PATCH_RECT_BYTES * rects.length;
  for (const [x, y, w, h] of rects) {
    const bytes = w * 4;
    if (w === width) {
      const first = Math.max(y, top), end = Math.min(y + h, bottom);
      if (end > first) packet.copy(target, (first - top) * bytes, offset + (first - y) * bytes, offset + (end - y) * bytes);
      offset += h * bytes;
      continue;
    }
    for (let row = Math.max(y, top); row < Math.min(y + h, bottom); row++) {
      const start = offset + (row - y) * bytes;
      packet.copy(target, ((row - top) * width + x) * 4, start, start + bytes);
    }
    offset += h * bytes;
  }
}

export const videoPatches = new WeakMap<object, Buffer>();
