#!/usr/bin/env node
/**
 * Generate `packages/ir/src/generated/bidi-ranges.ts` from the Unicode
 * Character Database's `DerivedBidiClass.txt`.
 *
 *   node tools/generate-bidi-tables.mjs [DerivedBidiClass.txt] [BidiBrackets.txt]
 *
 * Without paths it downloads both files from unicode.org. The output is a
 * committed artifact (like the CSS property tables): the layout stage reads it
 * instead of hand-maintained ranges, so every Bidi_Class value and bracket pair
 * comes from the UCD rather than an approximation.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const OUT = resolve(repoRoot, "packages/ir/src/generated/bidi-ranges.ts");

const LONG_TO_SHORT = {
  left_to_right: "L",
  right_to_left: "R",
  arabic_letter: "AL",
  european_number: "EN",
  european_separator: "ES",
  european_terminator: "ET",
  arabic_number: "AN",
  common_separator: "CS",
  nonspacing_mark: "NSM",
  boundary_neutral: "BN",
  paragraph_separator: "B",
  segment_separator: "S",
  white_space: "WS",
  other_neutral: "ON",
  left_to_right_embedding: "LRE",
  right_to_left_embedding: "RLE",
  pop_directional_format: "PDF",
  left_to_right_override: "LRO",
  right_to_left_override: "RLO",
  left_to_right_isolate: "LRI",
  right_to_left_isolate: "RLI",
  first_strong_isolate: "FSI",
  pop_directional_isolate: "PDI",
};

const CLASSES = [
  "L", "R", "AL", "EN", "ES", "ET", "AN", "CS", "NSM", "BN",
  "B", "S", "WS", "ON", "LRE", "RLE", "PDF", "LRO", "RLO",
  "LRI", "RLI", "FSI", "PDI",
];
const codeOf = new Map(CLASSES.map((name, i) => [name, i]));

function parseRange(spec) {
  const [a, b] = spec.split("..");
  const from = Number.parseInt(a, 16);
  const to = b === undefined ? from : Number.parseInt(b, 16);
  return [from, to];
}

function shortOf(token) {
  const lowered = token.toLowerCase();
  const long = LONG_TO_SHORT[lowered];
  if (long !== undefined) return long;
  const upper = token.toUpperCase();
  return codeOf.has(upper) ? upper : undefined;
}

function parse(text) {
  const explicit = [];
  const defaults = [];
  for (const rawLine of text.split("\n")) {
    const comment = rawLine.trim().replace(/^#\s*/, "");
    const missing = /^@missing:\s*([0-9A-Fa-f.]+)\s*;\s*([A-Za-z_]+)/.exec(comment);
    if (missing !== null) {
      const short = shortOf(missing[2]);
      if (short !== undefined) {
        const range = parseRange(missing[1]);
        // The global "everything else is L" line would overlap every specific
        // default and break the binary search; `BIDI_DEFAULT_CODE` covers it.
        const global = range[0] === 0 && range[1] === 0x10ffff;
        if (!global) defaults.push([...range, codeOf.get(short)]);
      }
      continue;
    }
    const line = rawLine.split("#")[0].trim();
    if (line === "") continue;
    const m = /^([0-9A-Fa-f.]+)\s*;\s*([A-Za-z_]+)\s*$/.exec(line);
    if (m === null) continue;
    const short = shortOf(m[2]);
    if (short === undefined) continue;
    explicit.push([...parseRange(m[1]), codeOf.get(short)]);
  }
  const byStart = (a, b) => a[0] - b[0];
  explicit.sort(byStart);
  defaults.sort(byStart);
  return { explicit, defaults };
}

const hex = (n) => `0x${n.toString(16).toUpperCase()}`;
const emit = (rows) => rows.map(([a, b, c]) => `  [${hex(a)}, ${hex(b)}, ${c}],`).join("\n");

const input = process.argv[2];
const bracketsInput = process.argv[3];
const fetchUcd = async (name) =>
  (await fetch(`https://www.unicode.org/Public/UCD/latest/ucd/${name}`)).text();
const text = input !== undefined ? readFileSync(resolve(input), "utf8") : await fetchUcd("DerivedBidiClass.txt");
const bracketText =
  bracketsInput !== undefined ? readFileSync(resolve(bracketsInput), "utf8") : await fetchUcd("BidiBrackets.txt");
const version = /^# DerivedBidiClass-([0-9.]+)\.txt/m.exec(text)?.[1] ?? "unknown";
const bracketVersion = /^# BidiBrackets-([0-9.]+)\.txt/m.exec(bracketText)?.[1] ?? "unknown";
const { explicit, defaults } = parse(text);

// BidiBrackets: `<cp>; <paired cp>; o|c # name`. Keep the opening side of
// each pair (the closing line is its mirror image).
const bracketPairs = [];
for (const rawLine of bracketText.split("\n")) {
  const line = rawLine.split("#")[0].trim();
  if (line === "") continue;
  const m = /^([0-9A-Fa-f]+)\s*;\s*([0-9A-Fa-f]+)\s*;\s*([oc])\s*$/.exec(line);
  if (m === null || m[3] !== "o") continue;
  bracketPairs.push([Number.parseInt(m[1], 16), Number.parseInt(m[2], 16)]);
}
bracketPairs.sort((a, b) => a[0] - b[0]);

const out = `/**
 * GENERATED — do not edit by hand.
 *
 * UAX #9 Bidi_Class ranges from the Unicode Character Database
 * (DerivedBidiClass-${version}.txt) and the paired brackets from
 * BidiBrackets-${bracketVersion}.txt. Regenerate with:
 *
 *   node tools/generate-bidi-tables.mjs
 *
 * \`BIDI_RANGES\` lists assigned code points; \`BIDI_DEFAULT_RANGES\` holds the
 * UCD's @missing defaults for unassigned code points (RTL blocks default to
 * R/AL, the currency block to ET, and so on). Anything outside both is \`L\`
 * per the UCD's global default.
 */

/** Class name per numeric code used in the tables below. */
export const BIDI_CLASS_NAMES = [
${CLASSES.map((c) => `  "${c}",`).join("\n")}
] as const;

export type GeneratedBidiClass = (typeof BIDI_CLASS_NAMES)[number];

/** Numeric code of \`L\`, the UCD's global default for unlisted code points. */
export const BIDI_DEFAULT_CODE = ${codeOf.get("L")};

/** Assigned code points: inclusive [from, to, classCode]. Sorted, disjoint. */
export const BIDI_RANGES: readonly (readonly [number, number, number])[] = [
${emit(explicit)}
];

/** @missing defaults for UNASSIGNED code points. Sorted, disjoint. */
export const BIDI_DEFAULT_RANGES: readonly (readonly [number, number, number])[] = [
${emit(defaults)}
];

/**
 * Bidi_Paired_Bracket pairs — \`[opening code point, closing code point]\`,
 * sorted by the opening code point. N0 (rule BD16) matches these instead of
 * a hand-picked ASCII subset.
 */
export const BIDI_BRACKET_PAIRS: readonly (readonly [number, number])[] = [
${bracketPairs.map(([o, c]) => `  [${hex(o)}, ${hex(c)}],`).join("\n")}
];
`;

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, out);
console.log(
  `wrote ${OUT} (Unicode ${version}, BidiBrackets ${bracketVersion}): ` +
    `${explicit.length} assigned ranges, ${defaults.length} defaults, ${bracketPairs.length} bracket pairs`,
);
