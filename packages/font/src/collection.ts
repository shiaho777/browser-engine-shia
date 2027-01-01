import { closeSync, fstatSync, openSync, readSync } from "node:fs";

export function readCollectionMember(path: string, index: number): Uint8Array | undefined {
  if (!/\.ttc$|\.otc$/i.test(path) || !Number.isInteger(index) || index < 0 || index >= 4096) return;
  const fd = openSync(path, "r");
  try {
    const size = fstatSync(fd).size;
    if (size < 512 * 1024) return;
    const read = (target: Buffer, start: number, length: number, offset: number) => {
      if (offset + length > size) throw new Error("font: truncated collection");
      for (let done = 0; done < length;) {
        const count = readSync(fd, target, start + done, length - done, offset + done);
        if (!count) throw new Error("font: incomplete table");
        done += count;
      }
    };
    const header = Buffer.allocUnsafe(16 + index * 4);
    read(header, 0, header.length, 0);
    if (header.readUInt32BE(0) !== 0x74746366 || index >= header.readUInt32BE(8)) return;
    if (size < 8 * 1024 * 1024 && header.readUInt32BE(8) < 4) return;
    const base = header.readUInt32BE(12 + index * 4);
    read(header, 0, 12, base);
    const count = header.readUInt16BE(4);
    if (count < 1 || count > 512) return;
    const dir = Buffer.allocUnsafe(12 + count * 16);
    header.copy(dir, 0, 0, 12);
    read(dir, 12, count * 16, base + 12);
    const tables = [];
    let total = dir.length;
    let head = 0;
    let sum = 0;
    let hasChecksums = true;
    for (let pos = 12; pos < dir.length; pos += 16) {
      const offset = dir.readUInt32BE(pos + 8);
      const length = dir.readUInt32BE(pos + 12);
      if (offset + length > size || total + length > Math.min(size / 3, 32 * 1024 * 1024)) return;
      const checksum = dir.readUInt32BE(pos + 4);
      if (!checksum && length) hasChecksums = false;
      sum += checksum;
      tables.push({ offset, length, pos });
      total += (length + 3) & ~3;
    }
    tables.sort((a, b) => a.offset - b.offset);
    const data = Buffer.alloc(total);
    let start = dir.length;
    let blockStart = start;
    let blockOffset = 0;
    let blockEnd = start;
    for (const { offset, length, pos } of tables) {
      if (dir.readUInt32BE(pos) === 0x68656164 && length >= 12) head = start;
      dir.writeUInt32BE(start, pos + 8);
      if (!length) continue;
      if (blockEnd === blockStart || offset - blockOffset !== start - blockStart) {
        if (blockEnd > blockStart) read(data, blockStart, blockEnd - blockStart, blockOffset);
        blockStart = start;
        blockOffset = offset;
      }
      blockEnd = start + length;
      start += (length + 3) & ~3;
    }
    if (!head) return;
    read(data, blockStart, blockEnd - blockStart, blockOffset);
    for (const { length, pos } of tables) {
      const padding = (-length) & 3;
      if (padding) {
        const end = dir.readUInt32BE(pos + 8) + length;
        data.fill(0, end, end + padding);
      }
    }
    dir.copy(data);
    data.writeUInt32BE(0, head + 8);
    if (!hasChecksums) sum = 0;
    const end = hasChecksums ? dir.length : total;
    const view = new DataView(data.buffer, data.byteOffset, end);
    for (let at = 0; at < end; at += 4) sum += view.getUint32(at);
    data.writeUInt32BE((0xb1b0afba - sum) >>> 0, head + 8);
    return data;
  } finally {
    closeSync(fd);
  }
}
