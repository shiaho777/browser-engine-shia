import type { RangedMediaSource } from "./media-range.js";

interface Box {
  readonly type: string;
  readonly start: number;
  readonly body: number;
  readonly end: number;
}

export interface Mp4Encryption {
  readonly ids: readonly string[];
  readonly supported: boolean;
  readonly initData: Uint8Array<ArrayBuffer> | null;
}

const containers = new Set(["moov", "trak", "mdia", "minf", "stbl"]);
const signatures = new Set(["ftyp", "moov", "mdat", "free", "wide", "styp", "skip"]);

const view = (bytes: Uint8Array): Buffer => Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);

export async function inspectMp4Encryption(bytes: Uint8Array, range: RangedMediaSource | null): Promise<Mp4Encryption | null> {
  if (bytes.byteLength < 8 || !signatures.has(view(bytes).toString("ascii", 4, 8))) return null;
  const read = async (start: number, length: number): Promise<Buffer> => {
    if (start + length <= bytes.byteLength) return view(bytes.subarray(start, start + length));
    return range === null ? view(bytes.subarray(start, start + length)) : view(await range.read(start, length));
  };
  let visited = 0;
  async function* boxes(start: number, end: number): AsyncGenerator<Box> {
    for (let at = start; at + 8 <= end;) {
      if (++visited > 8192) throw new Error("MP4 metadata has too many boxes");
      const header = await read(at, Math.min(16, end - at));
      if (header.length < 8) break;
      const size = header.readUInt32BE(0);
      const body = at + (size === 1 ? 16 : 8);
      const length = size === 0 ? end - at : size === 1 && header.length >= 16 ? Number(header.readBigUInt64BE(8)) : size;
      if (!Number.isSafeInteger(length) || length < body - at || length > end - at) break;
      const box = { type: header.toString("ascii", 4, 8), start: at, body, end: at + length };
      yield box;
      at = box.end;
    }
  }

  const ids = new Set<string>();
  let encrypted = false;
  let supported = true;
  const headers: Uint8Array[] = [];
  let initSize = 0;

  const readPssh = async (box: Box): Promise<void> => {
    const size = box.end - box.start;
    if (size < 32 || initSize + size > 1024 * 1024) return;
    headers.push(await read(box.start, size));
    initSize += size;
  };

  const readSampleEntry = async (entry: Box): Promise<void> => {
    encrypted = true;
    let headerSize = 78;
    if (entry.type === "enca") {
      const header = await read(entry.body, Math.min(entry.end - entry.body, 10));
      const version = header.length < 10 ? -1 : header.readUInt16BE(8);
      headerSize = version === 0 ? 28 : version === 1 ? 44 : version === 2 ? 64 : entry.end - entry.body;
    }
    let scheme = "";
    let keyId: string | undefined;
    for await (const child of boxes(entry.body + headerSize, entry.end)) {
      if (child.type !== "sinf") continue;
      for await (const part of boxes(child.body, child.end)) {
        if (part.type === "schm" && part.end - part.body >= 8) scheme = (await read(part.body + 4, 4)).toString("ascii");
        if (part.type !== "schi") continue;
        for await (const encryption of boxes(part.body, part.end)) {
          if (encryption.type !== "tenc" || encryption.end - encryption.body < 24) continue;
          const data = await read(encryption.body, 24);
          if ((data[0] === 0 || data[0] === 1) && data[5] === 0 && data[6] === 1 && (data[7] === 8 || data[7] === 16)) {
            keyId = data.toString("base64url", 8, 24);
          }
        }
      }
    }
    if (scheme !== "cenc" || keyId === undefined) supported = false;
    else ids.add(keyId);
  };

  const visitMetadata = async (parent: Box): Promise<void> => {
    for await (const child of boxes(parent.body, parent.end)) {
      if (child.type === "pssh") await readPssh(child);
      else if (containers.has(child.type)) await visitMetadata(child);
      else if (child.type === "stsd") {
        for await (const entry of boxes(child.body + 8, child.end)) {
          if (entry.type === "encv" || entry.type === "enca") await readSampleEntry(entry);
        }
      } else if (child.type === "sgpd" && child.end - child.body >= 8 &&
        (await read(child.body + 4, 4)).toString("ascii") === "seig") {
        supported = false;
      }
    }
  };

  try {
    for await (const box of boxes(0, range?.length ?? bytes.byteLength)) {
      if (box.type === "moov") await visitMetadata(box);
      else if (box.type === "pssh") await readPssh(box);
      else if (box.type === "moof") break;
    }
  } catch {
    if (encrypted) supported = false;
  }
  if (!encrypted && headers.length === 0) return null;
  return { ids: [...ids], supported, initData: initSize === 0 ? null : Uint8Array.from(Buffer.concat(headers, initSize)) };
}
