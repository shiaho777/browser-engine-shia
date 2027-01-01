#!/usr/bin/env node
/**
 * Generate `packages/layout/src/generated/hyphen-en-us.ts` from the TeX
 * hyphenation patterns (`hyph-en-us.tex`, Gerard D.C. Kuiken / hyph-utf8).
 *
 *   node tools/generate-hyphen-tables.mjs [path-to-hyph-en-us.tex]
 *
 * Without a path it downloads the file. The generated table is a committed
 * artifact, like the UCD bidi tables: `hyphens: auto` reads it instead of
 * carrying a hand-picked word list.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const OUT = resolve(repoRoot, "packages/layout/src/generated/hyphen-en-us.ts");
const URL_SRC =
  "https://raw.githubusercontent.com/hyphenation/tex-hyphen/master/" +
  "hyph-utf8/tex/generic/hyph-utf8/patterns/tex/hyph-en-us.tex";

const input = process.argv[2];
const text = input !== undefined
  ? readFileSync(resolve(input), "utf8")
  : await (await fetch(URL_SRC)).text();

const version = /^\s*% version:\s*(\S+)/m.exec(text)?.[1] ?? "unknown";
const left = Number(/^\s*% hyphenmins:[\s\S]*?left:\s*(\d+)/m.exec(text)?.[1] ?? 2);
const right = Number(/^\s*% hyphenmins:[\s\S]*?right:\s*(\d+)/m.exec(text)?.[1] ?? 3);

function block(name) {
  const start = text.indexOf(`\\${name}{`);
  if (start < 0) return [];
  const open = text.indexOf("{", start);
  const close = text.indexOf("\n}", open);
  if (close < 0) throw new Error(`unterminated \\${name}{`);
  return text
    .slice(open + 1, close)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("%"));
}

const patterns = block("patterns");
for (const p of patterns) {
  if (!/^[.a-z0-9]+$/.test(p)) throw new Error(`unexpected pattern '${p}'`);
}

const exceptions = [];
for (const word of block("hyphenation")) {
  if (!/^[a-z-]+$/i.test(word)) continue;
  const parts = word.toLowerCase().split("-");
  const plain = parts.join("");
  const breaks = [];
  let at = 0;
  for (let i = 0; i < parts.length - 1; i += 1) {
    at += parts[i].length;
    if (at > 0 && at < plain.length) breaks.push(at);
  }
  exceptions.push([plain, breaks]);
}
exceptions.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));

const q = (s) => JSON.stringify(s);
const out = `/**
 * GENERATED — do not edit by hand.
 *
 * Hyphenation patterns for American English from the TeX \`hyph-en-us.tex\`
 * (version ${version}, Gerard D.C. Kuiken, hyph-utf8). Regenerate with:
 *
 *   node tools/generate-hyphen-tables.mjs
 *
 * \`HYPHEN_EN_US_PATTERNS\` are Liang patterns (letters with interleaved
 * weights); \`HYPHEN_EN_US_EXCEPTIONS\` is TeX's explicit exception list.
 * \`HYPHEN_EN_US_LEFT\`/\`RIGHT\` are the minimum prefix/suffix letters that may
 * be left on a line.
 */

export const HYPHEN_EN_US_VERSION = ${q(version)};
export const HYPHEN_EN_US_LEFT = ${left};
export const HYPHEN_EN_US_RIGHT = ${right};

export const HYPHEN_EN_US_PATTERNS: readonly string[] = [
${patterns.map((p) => `  ${q(p)},`).join("\n")}
];

/** \`[plain lowercase word, break positions]\` — a break at index k is before
 *  \`word[k]\`. */
export const HYPHEN_EN_US_EXCEPTIONS: readonly (readonly [string, readonly number[]])[] = [
${exceptions.map(([w, b]) => `  [${q(w)}, [${b.join(", ")}]],`).join("\n")}
];
`;

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, out);
console.log(
  `wrote ${OUT}: ${patterns.length} patterns, ${exceptions.length} exceptions (en-us ${version})`,
);
