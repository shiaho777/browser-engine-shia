import { test } from "node:test";
import assert from "node:assert/strict";
import { hash } from "node:crypto";
import { parseCss } from "@browser-engine/css-parser";
import { UA_CSS, uaStylesheet } from "./stylesheets.js";
import { buildRuleIndex, userAgentRulePlan } from "@browser-engine/cascade";
import { uaDigest, uaRulePlan } from "./ua-sheet.generated.js";

void test("built-in rules preserve parser output, including namespaces and source order", () => {
  assert.equal(hash("sha256", UA_CSS), uaDigest, "Run node tools/generate-ua-sheet.mjs after compiling changes to UA_CSS");
  const sheet = uaStylesheet();
  const parsed = parseCss(new TextEncoder().encode(UA_CSS));
  assert.deepEqual(sheet, parsed);
  assert.deepEqual(uaRulePlan, userAgentRulePlan(parsed) ?? null);
  const author = parseCss(new TextEncoder().encode("p, [hidden], .lqip { display:block } * { color:red }"));
  const original = buildRuleIndex([sheet], ["ua"]);
  const expected = buildRuleIndex([parsed], ["ua"]);
  const merged = buildRuleIndex([sheet, author], ["ua", "author"]);
  const reference = buildRuleIndex([parsed, author], ["ua", "author"]);
  for (const key of ["byTag", "byId", "byClass", "byAttribute", "universal"] as const) {
    assert.deepEqual(merged[key], reference[key]);
    assert.deepEqual(original[key], expected[key]);
  }
  assert.equal(uaStylesheet(), sheet);
  assert.ok(Object.isFrozen(sheet.rules) && sheet.rules.every(rule => Object.isFrozen(rule.declarations)));
});
