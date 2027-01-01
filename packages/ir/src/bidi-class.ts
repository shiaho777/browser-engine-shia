import { BIDI_CLASS_NAMES, BIDI_DEFAULT_CODE, BIDI_DEFAULT_RANGES, BIDI_RANGES } from "./generated/bidi-ranges.js";

export type BidiClass = typeof BIDI_CLASS_NAMES[number];

function lookup(table: readonly (readonly [number, number, number])[], codePoint: number): number | undefined {
  let low = 0;
  let high = table.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const entry = table[middle]!;
    if (codePoint < entry[0]) high = middle - 1;
    else if (codePoint > entry[1]) low = middle + 1;
    else return entry[2];
  }
  return undefined;
}

const cachedPoints = new Uint32Array(4096);
const cachedClasses = new Uint8Array(4096);

export function bidiClass(character: string): BidiClass {
  const codePoint = character.codePointAt(0) ?? 0;
  const slot = codePoint & 4095;
  if (cachedPoints[slot] === codePoint + 1) return BIDI_CLASS_NAMES[cachedClasses[slot]!]!;
  const code = lookup(BIDI_RANGES, codePoint) ?? lookup(BIDI_DEFAULT_RANGES, codePoint) ?? BIDI_DEFAULT_CODE;
  cachedPoints[slot] = codePoint + 1;
  cachedClasses[slot] = code;
  return BIDI_CLASS_NAMES[code]!;
}

export function strongTextDirection(text: string): "ltr" | "rtl" | undefined {
  for (const character of text) {
    const type = bidiClass(character);
    if (type === "L") return "ltr";
    if (type === "R" || type === "AL") return "rtl";
  }
  return undefined;
}
