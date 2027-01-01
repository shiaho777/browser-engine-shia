/**
 * Tests for CSS custom properties and var() substitution (ROADMAP Phase 2).
 */
import { test } from "node:test";
import assert from "node:assert/strict";

import { substituteVars, collectCustomProperties, isCustomProperty } from "./var-substitution.js";

void test("isCustomProperty detects -- prefixed names", () => {
  assert.ok(isCustomProperty("--foo"));
  assert.ok(isCustomProperty("--my-color"));
  assert.ok(!isCustomProperty("color"));
  assert.ok(!isCustomProperty("width"));
});

void test("substituteVars replaces a simple var() reference", () => {
  const custom = new Map([["--color", "red"]]);
  const result = substituteVars("var(--color)", custom);
  assert.equal(result, "red");
});

void test("substituteVars replaces var() inside a larger value", () => {
  const custom = new Map([["--w", "100px"]]);
  const result = substituteVars("calc(var(--w) + 50px)", custom);
  assert.equal(result, "calc(100px + 50px)");
});

void test("substituteVars uses fallback when property is undefined", () => {
  const custom = new Map<string, string>();
  const result = substituteVars("var(--missing, blue)", custom);
  assert.equal(result, "blue");
});

void test("substituteVars returns null when no fallback and undefined", () => {
  const custom = new Map<string, string>();
  const result = substituteVars("var(--missing)", custom);
  assert.equal(result, null);
});

void test("substituteVars resolves nested custom property references", () => {
  const custom = collectCustomProperties(new Map([
    ["--base", { value: "10px" }],
    ["--derived", { value: "calc(var(--base) * 2)" }],
  ]), new Map());
  const result = substituteVars("var(--derived)", custom);
  assert.equal(result, "calc(10px * 2)");
});

void test("substitution rejects cyclic custom properties", () => {
  const custom = collectCustomProperties(new Map([
    ["--a", { value: "var(--b)" }],
    ["--b", { value: "var(--a)" }],
  ]), new Map());
  const result = substituteVars("var(--a)", custom);
  assert.equal(result, null);
});

void test("substituteVars handles var() with fallback containing var()", () => {
  const custom = new Map([["--fallback", "green"]]);
  // --missing is undefined, fallback is var(--fallback)
  const result = substituteVars("var(--missing, var(--fallback))", custom);
  assert.equal(result, "green");
});

void test("substituteVars handles multiple var() in one value", () => {
  const custom = new Map([
    ["--w", "100px"],
    ["--h", "50px"],
  ]);
  const result = substituteVars("var(--w) var(--h)", custom);
  assert.equal(result, "100px 50px");
});

void test("substituteVars passes through values without var()", () => {
  const custom = new Map([["--foo", "red"]]);
  assert.equal(substituteVars("100px", custom), "100px");
  assert.equal(substituteVars("red", custom), "red");
  assert.equal(substituteVars("calc(100px + 50px)", custom), "calc(100px + 50px)");
});

void test("collectCustomProperties merges parent and node declarations", () => {
  const parentCustom = new Map([["--inherited", "blue"]]);
  const winners = new Map([
    ["--inherited", { value: "red" }], // override
    ["--own", { value: "green" }],
    ["color", { value: "var(--own)" }], // not a custom property
  ]);
  const result = collectCustomProperties(winners, parentCustom);
  assert.equal(result.get("--inherited"), "red"); // overridden
  assert.equal(result.get("--own"), "green");
  assert.equal(result.size, 2); // "color" is not a custom property
});

void test("collectCustomProperties inherits parent properties not overridden", () => {
  const parentCustom = new Map([["--from-parent", "inherited"]]);
  const winners = new Map([["--own", { value: "own" }]]);
  const result = collectCustomProperties(winners, parentCustom);
  assert.equal(result.get("--from-parent"), "inherited");
  assert.equal(result.get("--own"), "own");
});

void test("collectCustomProperties shares unchanged inheritance without leaking sibling overrides", () => {
  const parent = new Map([["--color", "blue"], ["--spacing", "2px"]]);
  const unchanged = new Map([["--color", { value: "blue" }], ["color", { value: "var(--color)" }]]);
  const overridden = new Map([["--color", { value: "red" }], ["--own", { value: "var(--spacing)" }]]);
  const child = collectCustomProperties(overridden, parent);

  assert.equal(collectCustomProperties(unchanged, parent), parent);
  assert.equal(collectCustomProperties(new Map(), child), child);
  assert.equal(substituteVars("var(--color) var(--own)", child), "red 2px");
  assert.deepEqual([...parent], [["--color", "blue"], ["--spacing", "2px"]]);
});

void test("custom properties retain their computed values across inheritance and honor initial", () => {
  const parent = collectCustomProperties(new Map([
    ["--source", { value: "red" }],
    ["--alias", { value: "var(--source)" }],
    ["--size", { value: "24px" }],
  ]), new Map());
  const child = collectCustomProperties(new Map([
    ["--source", { value: "blue" }],
    ["--size", { value: "initial" }],
    ["--copied", { value: "var(--alias)" }],
    ["--new-size", { value: "var(--size, 12px)" }],
  ]), parent);
  assert.equal(child.get("--source"), "blue");
  assert.equal(child.get("--alias"), "red");
  assert.equal(child.get("--copied"), "red");
  assert.equal(child.get("--new-size"), "12px");
  assert.equal(child.has("--size"), false);
  assert.equal(parent.get("--size"), "24px");
});

void test("a selected var fallback can inherit or reset a custom property", () => {
  const parent = new Map([["--ink", "red"], ["--spacing", "16px"]]);
  const values = collectCustomProperties(new Map([
    ["--ink", { value: "var(--missing, inherit)" }],
    ["--spacing", { value: "var(--missing, initial)" }],
    ["--actual", { value: "var(--spacing, 8px)" }],
  ]), parent);
  assert.deepEqual([...values], [["--ink", "red"], ["--actual", "8px"]]);
});

void test("cycles invalidate the active variables and leave unselected fallbacks untouched", () => {
  const literal = '"var(--literal, )"';
  const values = collectCustomProperties(new Map([
    ["--ok", { value: "green" }],
    ["--a", { value: "var(--b, red) var(--c, red)" }],
    ["--b", { value: "var(--a, red)" }],
    ["--c", { value: "var(--ok, var(--b))" }],
    ["--external", { value: "var(--a, blue)" }],
    ["--literal", { value: literal }],
  ]), new Map());
  assert.deepEqual([...values], [["--ok", "green"], ["--c", "green"], ["--external", "blue"], ["--literal", literal]]);
});
