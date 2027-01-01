import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { parseCss } from "../packages/css-parser/dist/index.js";
import { userAgentRulePlan } from "../packages/cascade/dist/index.js";
import { UA_CSS } from "../packages/cli/dist/stylesheets.js";

const sheet = parseCss(new TextEncoder().encode(UA_CSS));
const plan = userAgentRulePlan(sheet);
const groups = [];
const entries = sheet.rules.map((rule, order) => {
  assert.equal(rule.selector.length, 1);
  assert.equal(rule.selector[0].namespaces, sheet.namespaces);
  assert.equal(rule.order, order);
  assert.equal(rule.layer, undefined);
  let group = groups.indexOf(rule.declarations);
  if (group < 0) group = groups.push(rule.declarations) - 1;
  return [rule.selector[0].text, rule.specificity, group];
});
const rows = values => values.map(value => "  " + JSON.stringify(value) + ",").join("\n");
const output = `import type { Declaration, Specificity } from "@browser-engine/ir";

export const uaDigest = "${hash("sha256", UA_CSS)}";
export const uaRulePlan = ${plan ? JSON.stringify(plan) + " as const" : "null"};
export const uaNamespaces = new Map<string, string | null>(${JSON.stringify([...sheet.namespaces])});
export const uaDeclarations: readonly (readonly Declaration[])[] = [
${rows(groups)}
];
export const uaSelectors: readonly [string, Specificity, number][] = [
${rows(entries)}
];
`;
await writeFile(new URL("../packages/cli/src/ua-sheet.generated.ts", import.meta.url), output);
