import { parseSfnt } from "./truetype.js";
import { isWoff, unwrapWoff } from "./woff.js";
import { isWoff2, unwrapWoff2 } from "./woff2.js";
import type { FontFace } from "./types.js";

function isSfnt(bytes: Uint8Array): boolean {
  if (bytes.length < 4) return false;
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, false);
  return v === 0x00010000 || v === 0x74746366 || v === 0x74727565 || v === 0x4f54544f;
}

export function faceFromSourceBytes(bytes: Uint8Array): FontFace | null {
  try {
    const sfnt = isWoff2(bytes) ? unwrapWoff2(bytes) : isWoff(bytes) ? unwrapWoff(bytes) : isSfnt(bytes) ? bytes : null;
    if (sfnt === null) return null;
    return parseSfnt(sfnt, 0);
  } catch {
    return null;
  }
}
