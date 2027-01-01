import test from "node:test";
import assert from "node:assert/strict";

import { breakUnits } from "./linebreak.js";
import { hyphenateWord, hyphenationLanguageSupported } from "./hyphen.js";

void test("hyphenateWord follows the en-US TeX patterns", () => {
  assert.deepEqual(hyphenateWord("hyphenation", "en-US"), [2, 6]); // hy-phen-ation
  assert.deepEqual(hyphenateWord("computer", "en"), [3]); // com-puter
  assert.deepEqual(hyphenateWord("beautiful", "en-us"), [4, 6]); // beau-ti-ful
});

void test("hyphenateWord honours the TeX exception list", () => {
  // `present` and `project` are exceptions with NO allowed break.
  assert.deepEqual(hyphenateWord("present", "en-US"), []);
  assert.deepEqual(hyphenateWord("project", "en-US"), []);
  assert.deepEqual(hyphenateWord("table", "en-US"), [2]); // ta-ble
});

void test("unsupported languages and non-letter tokens never hyphenate", () => {
  assert.equal(hyphenationLanguageSupported("en-GB"), false);
  assert.equal(hyphenationLanguageSupported(undefined), false);
  assert.deepEqual(hyphenateWord("ordinateur", "fr"), []);
  assert.deepEqual(hyphenateWord("hyphen8tion", "en-US"), []);
  assert.deepEqual(hyphenateWord("abc", "en-US"), []);
});

void test("automatic hyphenation preserves punctuation and source offsets", () => {
  const words = breakUnits("“hyphenation,” missing,", { hyphens: "auto", lang: "en" });
  assert.deepEqual(words.map(unit => unit.text), ["“hy", "phen", "ation,”", "miss", "ing,"]);
  assert.equal(words[3]?.spaceBefore, true);
});
