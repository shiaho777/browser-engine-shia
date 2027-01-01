import { closeSync, fstatSync, openSync, readFileSync, type Stats } from "node:fs";
import { mapSystemFont, visitSystemFont } from "./system-fallback.js";

const mapped = new WeakMap<Uint8Array, { path: string; file: Stats }>();

export function readFontFile(path: string): Uint8Array {
  if (!mapSystemFont || !path.startsWith("/System/Library/Fonts/")) {
    const file = readFileSync(path);
    return new Uint8Array(file.buffer, file.byteOffset, file.byteLength);
  }
  const fd = openSync(path, "r");
  try {
    const data = mapSystemFont(fd);
    if (!data) return readFileSync(fd);
    const bytes = new Uint8Array(data);
    if (visitSystemFont && data.byteLength >= 1024 * 1024) mapped.set(bytes, { path, file: fstatSync(fd) });
    return bytes;
  } finally {
    closeSync(fd);
  }
}

export function copyFontData<T>(bytes: Uint8Array, copy: (input: Uint8Array) => T): T {
  const source = mapped.get(bytes);
  if (source && visitSystemFont && bytes.byteLength === source.file.size) {
    let fd: number | undefined;
    try {
      fd = openSync(source.path, "r");
      const file = fstatSync(fd);
      if (file.dev !== source.file.dev || file.ino !== source.file.ino || file.size !== source.file.size ||
          file.mtimeMs !== source.file.mtimeMs || file.ctimeMs !== source.file.ctimeMs) {
        closeSync(fd);
        fd = undefined;
      }
    } catch {
      if (fd !== undefined) closeSync(fd);
      fd = undefined;
    }
    if (fd !== undefined) {
      try {
        const result = visitSystemFont(fd, buffer => buffer.byteLength === bytes.byteLength ? copy(new Uint8Array(buffer)) : undefined);
        if (result !== undefined) return result;
      } finally {
        closeSync(fd);
      }
    }
  }
  return copy(bytes);
}

interface OutlineRange {
  at: number;
  end: number;
  record: number;
  count: number;
}

const variableOutlines = new WeakMap<Uint8Array, OutlineRange | null>();

function outlineRange(bytes: Uint8Array): OutlineRange | null {
  const table = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (table.getUint32(0) !== 0x10000) return null;
  const count = table.getUint16(4);
  if (count < 4 || count > 512) return null;
  let record = 0, advances = false;
  const directoryEnd = 12 + count * 16;
  for (let i = 12; i < directoryEnd; i += 16) {
    const tag = table.getUint32(i), offset = table.getUint32(i + 8), length = table.getUint32(i + 12);
    if (offset < directoryEnd || offset + length > bytes.byteLength || offset % 4) return null;
    if (tag === 0x67766172) record = i;
    if (tag === 0x48564152 && length >= 20 && table.getUint32(offset) === 0x10000) {
      const store = table.getUint32(offset + 4);
      advances = store >= 20 && store + 8 <= length;
    }
  }
  if (!record || !advances) return null;
  const at = table.getUint32(record + 8);
  const length = table.getUint32(record + 12);
  const end = at + Math.ceil(length / 4) * 4;
  if (end > bytes.byteLength || length < 1024 * 1024 || length < bytes.byteLength / 2) return null;
  for (let i = 12; i < directoryEnd; i += 16) {
    const offset = table.getUint32(i + 8);
    if (i !== record && offset < end && offset + table.getUint32(i + 12) > at) return null;
  }
  return { at, end, record, count };
}

export function horizontalTables(bytes: Uint8Array): OutlineRange | null {
  if (bytes.byteLength < 1024 * 1024 || !mapped.has(bytes)) return null;
  let range = variableOutlines.get(bytes);
  if (range === undefined) variableOutlines.set(bytes, range = outlineRange(bytes));
  return range;
}

export function horizontalFontData(input: Uint8Array, range: OutlineRange): Uint8Array {
  const { at, end, record, count } = range;
  const table = new DataView(input.buffer, input.byteOffset, input.byteLength);
  const power = Math.floor(Math.log2(count - 1));
  table.setUint16(4, count - 1);
  table.setUint16(6, 16 << power);
  table.setUint16(8, power);
  table.setUint16(10, (count - 1) * 16 - (16 << power));
  for (let i = 12; i < 12 + count * 16; i += 16) {
    const offset = table.getUint32(i + 8);
    if (offset >= end) table.setUint32(i + 8, offset - (end - at));
  }
  input.copyWithin(record, record + 16, 12 + count * 16);
  input.copyWithin(at, end);
  return input.subarray(0, input.length - (end - at));
}
