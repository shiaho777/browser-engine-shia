#!/usr/bin/env node
/**
 * Generate `packages/guest/src/generated/public-suffixes.ts` from the
 * Public Suffix List (https://publicsuffix.org/list/public_suffix_list.dat).
 *
 *   node tools/generate-psl.mjs [path-to-public_suffix_list.dat]
 *
 * Rules are split into exact / wildcard / exception sets, with Unicode labels
 * converted to their ASCII (punycode) form so they match `URL.hostname`.
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { domainToASCII } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const OUT = resolve(repoRoot, "packages/guest/src/generated/public-suffixes.ts");
const URL_SRC = "https://publicsuffix.org/list/public_suffix_list.dat";

const input = process.argv[2];
const text = input !== undefined
  ? readFileSync(resolve(input), "utf8")
  : await (await fetch(URL_SRC)).text();
const version = /^\/\/ VERSION:\s*(\S+)/m.exec(text)?.[1] ?? "unknown";

const exact = [];
const wildcard = [];
const exception = [];
for (const rawLine of text.split("\n")) {
  const line = rawLine.split("//")[0]?.trim() ?? "";
  if (line === "") continue;
  let rule = line.toLowerCase();
  let kind = "exact";
  if (rule.startsWith("!")) {
    kind = "exception";
    rule = rule.slice(1);
  } else if (rule.startsWith("*.")) {
    kind = "wildcard";
    rule = rule.slice(2);
  }
  // The URL API stores hostnames in ASCII; convert IDN rules the same way.
  const ascii = rule
    .split(".")
    .map((label) => {
      if (label === "*") return label;
      const converted = domainToASCII(label);
      return converted === "" ? label : converted;
    })
    .join(".");
  if (kind === "exception") exception.push(`!${ascii}`);
  else if (kind === "wildcard") wildcard.push(ascii);
  else exact.push(ascii);
}

exact.sort();
wildcard.sort();
exception.sort();

const emit = (rows) => rows.map((r) => `  ${JSON.stringify(r)},`).join("\n");
const out = `/**
 * GENERATED — do not edit by hand.
 *
 * Public Suffix List ${version}. Regenerate with:
 *
 *   node tools/generate-psl.mjs
 *
 * \`PSL_EXACT\` and \`PSL_WILDCARD\` name public suffixes; \`PSL_EXCEPTION\`
 * entries (written with their leading \`!\`) carve a registrable domain out of
 * a wildcard rule. All rules are lowercased ASCII (punycode).
 */

export const PSL_VERSION = ${JSON.stringify(version)};

export const PSL_EXACT: readonly string[] = [
${emit(exact)}
];

export const PSL_WILDCARD: readonly string[] = [
${emit(wildcard)}
];

export const PSL_EXCEPTION: readonly string[] = [
${emit(exception)}
];
`;

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, out);
console.log(
  `wrote ${OUT}: ${exact.length} exact, ${wildcard.length} wildcard, ${exception.length} exception rules (${version})`,
);
