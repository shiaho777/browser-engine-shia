import test from "node:test";
import assert from "node:assert/strict";

import { px } from "@browser-engine/ir";

import {
  clearShapingCache,
  trimShapingCache,
  defaultShaper,
  shapeLineCached,
  type ShapingFont,
  type TextShaper,
} from "./text-shaper.js";

function countingShaper(): { shaper: TextShaper; calls: () => number } {
  let calls = 0;
  return {
    shaper: {
      shapeLine: (text, font) => {
        calls += 1;
        return defaultShaper.shapeLine(text, font);
      },
    },
    calls: () => calls,
  };
}

const FONT: ShapingFont = { fontSize: px(16) };

void test("shapeLineCached reuses a run under the same font", () => {
  const { shaper, calls } = countingShaper();
  const a = shapeLineCached(shaper, "hello", FONT);
  const b = shapeLineCached(shaper, "hello", { fontSize: px(16) });
  assert.equal(calls(), 1);
  assert.deepEqual(a, b);
  assert.equal(a.advance, b.advance);
});

void test("shapeLineCached separates size, direction, script and CSS selection", () => {
  const { shaper, calls } = countingShaper();
  shapeLineCached(shaper, "hello", FONT);
  shapeLineCached(shaper, "hello", { fontSize: px(17) });
  shapeLineCached(shaper, "hello", { fontSize: px(16), direction: "rtl" });
  shapeLineCached(shaper, "hello", { fontSize: px(16), script: "Arab" });
  shapeLineCached(shaper, "hello", { fontSize: px(16), css: { family: "serif" } });
  assert.equal(calls(), 5);
});

void test("clearShapingCache forces the next call through the shaper", () => {
  const { shaper, calls } = countingShaper();
  shapeLineCached(shaper, "word", FONT);
  clearShapingCache(shaper);
  shapeLineCached(shaper, "word", FONT);
  assert.equal(calls(), 2);
});

void test("the cache is per shaper instance", () => {
  const a = countingShaper();
  const b = countingShaper();
  shapeLineCached(a.shaper, "same", FONT);
  shapeLineCached(b.shaper, "same", FONT);
  assert.equal(a.calls(), 1);
  assert.equal(b.calls(), 1);
});

void test("shaping cache separates mutable selections, language and orientation and bounds large runs", () => {
  const { shaper, calls } = countingShaper();
  const css = { family: "serif" };
  const font = { ...FONT, css };
  shapeLineCached(shaper, "item", font);
  css.family = "sans-serif";
  shapeLineCached(shaper, "item", font);
  const stable = { ...FONT, css: Object.freeze(css) };
  shapeLineCached(shaper, "item", stable);
  shapeLineCached(shaper, "item", { ...stable, language: "ja" });
  shapeLineCached(shaper, "item", { ...stable, vertical: "standard" });
  assert.equal(calls(), 4);
  for (let i = 0; i < 132; i++) shapeLineCached(shaper, String(i).padStart(512, "x"), stable);
  shapeLineCached(shaper, "item", stable);
  assert.equal(calls(), 137);
});

void test("cache wrap evicts only the oldest runs and releases emptied font groups", () => {
  const { shaper, calls } = countingShaper();
  const other = { ...FONT, css: Object.freeze({ family: "serif" }) };
  shapeLineCached(shaper, "first", other);
  for (let i = 0; i < 4100; i++) shapeLineCached(shaper, String(i), FONT);
  shapeLineCached(shaper, "4", FONT);
  shapeLineCached(shaper, "4099", FONT);
  assert.equal(calls(), 4101);
  shapeLineCached(shaper, "first", other);
  shapeLineCached(shaper, "4", FONT);
  assert.equal(calls(), 4103);
  clearShapingCache(shaper);
  shapeLineCached(shaper, "4099", FONT);
  assert.equal(calls(), 4104);
});

void test("per-run script and direction reuse equivalent shapes without modifying the paragraph font", () => {
  const calls: string[] = [];
  const shaper: TextShaper = {
    shapeLine(text, font) {
      calls.push(font.direction + "/" + font.script);
      return defaultShaper.shapeLine(text, font);
    },
  };
  const font = Object.freeze({ ...FONT, direction: "rtl" as const, script: "Arab" });
  const latin = shapeLineCached(shaper, "a", font, "ltr", "Latn");
  assert.equal(shapeLineCached(shaper, "a", { ...font, direction: "ltr", script: "Latn" }), latin);
  shapeLineCached(shaper, "b", font, "ltr", "Latn");
  shapeLineCached(shaper, "a", font);
  shapeLineCached(shaper, "x".repeat(513), font, "ltr", "Zyyy");
  assert.deepEqual(calls, ["ltr/Latn", "ltr/Latn", "rtl/Arab", "ltr/Zyyy"]);
});

void test("an advance-only entry is upgraded once for painting", () => {
  const { shaper, calls } = countingShaper();
  const measured: TextShaper = {
    ...shaper,
    measureLine: (text, font) => ({ advance: defaultShaper.shapeLine(text, font).advance }),
  };
  const width = shapeLineCached(measured, "alpha beta", FONT, "ltr", "Latn", true);
  assert.equal(width.glyphs, undefined);
  assert.equal(calls(), 0);
  const run = shapeLineCached(measured, "alpha beta", FONT, "ltr", "Latn");
  assert.equal(run.advance, width.advance);
  assert.ok(run.glyphs.length);
  assert.equal(shapeLineCached(measured, "alpha beta", FONT, "ltr", "Latn", true), run);
  assert.equal(calls(), 1);
});

void test("an idle cache keeps its newest runs across a circular buffer wrap and can grow again", () => {
  const { shaper, calls } = countingShaper();
  for (let i = 0; i < 4098; i++) shapeLineCached(shaper, String(i), FONT);
  const saved = shapeLineCached(shaper, "4096", FONT);
  trimShapingCache(shaper, 12);
  for (const key of ["4095", "4096", "4097"]) shapeLineCached(shaper, key, FONT);
  assert.equal(calls(), 4098);
  shapeLineCached(shaper, "4094", FONT);
  assert.equal(calls(), 4099);
  assert.equal(shapeLineCached(shaper, "4096", FONT), saved);
  trimShapingCache(shaper, 0);
  assert.deepEqual(shapeLineCached(shaper, "4096", FONT), saved);
  assert.equal(calls(), 4100);
});
