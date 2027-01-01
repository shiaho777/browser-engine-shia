import test from "node:test";
import assert from "node:assert/strict";

import {
  advanceEmForCodePoint,
  builtinFont,
  fallbackCoverageSource,
  faceTableRasterSource,
  FontRegistry,
  loadPreferredSystemFont,
  loadTrueTypeFontFromPath,
} from "./index.js";
import { hasSystemGlyphRaster, rasterizeSystemGlyph, systemFontMatch } from "./system-fallback.js";

void test("preferred system font covers CJK when Arial Unicode is present", () => {
  const face = loadPreferredSystemFont();
  if (face === null) {
    assert.ok(true, "no system TTF available in this environment");
    return;
  }
  const gid = face.glyphIdForCodePoint("中".codePointAt(0)!);
  if (gid === 0) {
    assert.ok(face.numGlyphs > 0, "system font parsed without CJK coverage");
    return;
  }
  assert.ok(gid > 0);
  assert.ok(face.outlineOf(gid).contours.length > 0);
  const src = fallbackCoverageSource([face, builtinFont()]);
  const sid = src.glyphId("中".codePointAt(0)!);
  assert.ok(sid > 0);
  const r = src.raster(sid, 28);
  assert.ok(r.width > 0 && r.height > 0);
  let ink = 0;
  for (const c of r.coverage) if (c > 0) ink += 1;
  assert.ok(ink > 10, "CJK glyph paints ink");
});

void test("fallback coverage prefers first face then builtin", () => {
  const builtin = builtinFont();
  const system = loadTrueTypeFontFromPath("/Library/Fonts/Arial Unicode.ttf");
  const faces = system ? [system, builtin] : [builtin];
  const src = fallbackCoverageSource(faces);
  const H = src.glyphId("H".codePointAt(0)!);
  assert.ok(H > 0);
  assert.ok(src.advanceEm(H) > 0);
  assert.ok(advanceEmForCodePoint(faces, "i".codePointAt(0)!) > 0);
  if (system) {
    assert.ok(src.glyphId("测".codePointAt(0)!) > 0);
  }
});

void test("device-positioned glyphs use the selected system collection member", { skip: !hasSystemGlyphRaster }, () => {
  const text = "改";
  const match = systemFontMatch?.("ArialMT", text, "zh-Hans");
  assert.ok(match);
  const registry = new FontRegistry(systemFontMatch);
  assert.ok(registry.registerFile(match.path) > 0);
  const index = registry.findLocal(match.postscriptName);
  const face = registry.faces[index];
  assert.ok(face !== undefined);
  assert.deepEqual(face.systemFont, { path: match.path, postscriptName: match.postscriptName });
  const glyph = face.glyphIdForCodePoint(text.codePointAt(0)!);
  assert.ok(glyph > 0);
  const source = faceTableRasterSource(registry.faces);
  const left = source.raster(index, glyph, 26.666666, { subpixelX: -0.375 });
  const right = source.raster(index, glyph, 26.666666, { subpixelX: 0.375 });
  const mask = source.rasterMask!(index, glyph, 26.666666, { subpixelX: 0.375 });
  assert.ok(mask.coverage instanceof Uint8Array);
  assert.equal(mask.coverage.byteLength * 8, right.coverage.byteLength);
  assert.deepEqual(Float64Array.from(mask.coverage, value => value / 255), right.coverage);
  assert.equal(source.rasterMask!(index, glyph, 26.666666, { subpixelX: 0.42 }), mask);
  assert.ok(left.coverage.some((sample) => sample > 0 && sample < 1));
  assert.notDeepEqual(left.coverage, right.coverage);
  assert.equal(source.raster(index, glyph, 26.666666, { subpixelX: 0.42 }), right);
  assert.notEqual(source.raster(index, glyph, 26.666666, { subpixelX: 0.36 }), right);
  const shifted = source.raster(index, glyph, 26.5, { subpixelX: -0.5 });
  assert.equal(source.raster(index, glyph, 26.5, { subpixelX: -0.49 }), shifted);
  assert.notEqual(source.raster(index, glyph, 26.5, { subpixelX: 0.5 }), shifted);
  assert.notEqual(source.raster(index, glyph, 26.5 - 1 / 64), shifted);
  assert.notEqual(source.raster(index, glyph, 26.5 + 1 / 64, { subpixelX: -0.5 }), shifted);
  assert.equal(rasterizeSystemGlyph({
    ...face, systemFont: { path: match.path + ".missing", postscriptName: match.postscriptName },
  }, glyph, 26.666666, 0, undefined, ""), undefined);
});

void test("the system UI rasterizer respects an explicit variable weight", { skip: !hasSystemGlyphRaster }, (t) => {
  const match = systemFontMatch?.("", "E", "en");
  assert.ok(match);
  const registry = new FontRegistry(systemFontMatch);
  assert.ok(registry.registerFile(match.path) > 0);
  const index = registry.findLocal(match.postscriptName);
  const face = registry.faces[index];
  assert.ok(face !== undefined);
  const weight = face.variationAxes?.["wght"];
  if (weight === undefined) {
    t.skip("the installed system UI face has no weight axis");
    return;
  }
  const glyph = face.glyphIdForCodePoint(0x45);
  const source = faceTableRasterSource(registry.faces);
  const light = [{ tag: "wght", value: weight.default }];
  const bold = [{ tag: "wght", value: weight.max }];
  const lightMask = source.raster(index, glyph, 24, { variations: light, subpixelX: 0.25 });
  const boldMask = source.raster(index, glyph, 24, { variations: bold, subpixelX: 0.25 });
  const fixed = Object.freeze([Object.freeze({ ...bold[0]! })]);
  assert.equal(source.raster(index, glyph, 24, { variations: fixed, subpixelX: 0.25 }), boldMask);
  light[0]!.value = weight.max;
  assert.equal(source.raster(index, glyph, 24, { variations: light, subpixelX: 0.25 }), boldMask);
  const ink = (coverage: Float64Array) => coverage.reduce((total, value) => total + value, 0);
  assert.ok(ink(boldMask.coverage) > ink(lightMask.coverage));
  assert.deepEqual(boldMask, rasterizeSystemGlyph(face, glyph, 24, 0.25, bold, "bold"));
});
