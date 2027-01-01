/**
 * Tests for {@link HarfBuzzShaper} — the real shaping adapter (RFC 0002).
 *
 * Deterministic cases run on the in-repo compiled builtin face plus a small
 * synthetic Greek face compiled here via `compileTrueType` (no committed
 * binary fixtures). Cases that need GSUB/GPOS intelligence (ligatures,
 * kerning) run only when a system font carrying those tables is present —
 * the same conditional pattern `system-font.test.ts` already uses.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";

import { builtinFont } from "./builtin.js";
import { compileTrueType, type CompileGlyph } from "./compile.js";
import { parseTrueType } from "./truetype.js";
import { readFontFile, horizontalTables } from "./font-file.js";
import { variationMetrics } from "./variations.js";
import { HarfBuzzShaper, harfBuzzFaceFor } from "./harfbuzz.js";
import { readFontTracking, trackAtSize } from "./tracking.js";
import { cssFontFeatures } from "./features.js";
import { FontRegistry } from "./registry.js";
import type { FontFace } from "./types.js";

// `harfbuzzjs` self-initializes under its top-level await — importing it here
// yields a fully ready module (the production path does the same in
// `packages/cli/src/fonts.ts`).
const hb = await import("harfbuzzjs");

/** A closed square contour (consistent winding) for fixture glyphs. */
function box(x0: number, y0: number, x1: number, y1: number): CompileGlyph["contours"][number] {
  return [
    { x: x0, y: y0, onCurve: true },
    { x: x1, y: y0, onCurve: true },
    { x: x1, y: y1, onCurve: true },
    { x: x0, y: y1, onCurve: true },
  ];
}

/**
 * A fixture face covering ONLY the Greek letters α β γ (the builtin face is
 * ASCII-only) — deterministic, compiled in-memory, used to prove the
 * engine-owned fallback loop re-shapes missing spans on the next face.
 */
function greekFont(): FontFace {
  const g = (advance: number): CompileGlyph => ({
    contours: [box(40, 0, 460, 660)],
    advanceWidth: advance,
  });
  return parseTrueType(
    compileTrueType({
      unitsPerEm: 1000,
      ascent: 800,
      descent: 200,
      glyphs: [
        { contours: [], advanceWidth: 500 }, // gid 0 = .notdef
        g(600), // gid 1 = α
        g(650), // gid 2 = β
        g(700), // gid 3 = γ
      ],
      cmap: new Map([
        [0x03b1, 1],
        [0x03b2, 2],
        [0x03b3, 3],
      ]),
    }),
  );
}

void test("shapes to REAL glyph ids (not code points) with advances + clusters", () => {
  const face = builtinFont();
  const shaper = new HarfBuzzShaper(hb, [face]);
  const glyphs = shaper.shape("Hi", [0]);

  assert.equal(glyphs.length, 2, "two source chars ⇒ two glyphs (no liga in this font)");
  // The builtin cmap maps 'H' → a real glyph index that is NOT the code point.
  const realH = face.glyphIdForCodePoint(0x48);
  assert.notEqual(realH, 0x48, "the builtin font's 'H' gid differs from its code point");
  assert.equal(glyphs[0]!.glyphId, realH, "the shaped glyph id is the font-local gid");
  assert.equal(glyphs[0]!.faceIndex, 0);
  assert.equal(glyphs[1]!.glyphId, face.glyphIdForCodePoint(0x69));
  assert.deepEqual(
    glyphs.map((g) => g.cluster),
    [0, 1],
    "clusters map back to source offsets",
  );
  for (const g of glyphs) {
    assert.ok(g.advanceEm > 0, `glyph ${g.glyphId} has a positive em advance`);
    assert.ok(g.advanceEm < 1, "builtin advances are sub-em");
  }
});

function trackingTable(): Uint8Array {
  const bytes = new Uint8Array(72);
  const view = new DataView(bytes.buffer);
  view.setUint32(0, 0x00010000);
  view.setUint16(6, 12);
  view.setUint16(8, 36);
  view.setUint16(12, 2);
  view.setUint16(14, 2);
  view.setUint32(16, 52);
  view.setInt32(20, -65536);
  view.setUint16(26, 60);
  view.setInt32(28, 65536);
  view.setUint16(34, 64);
  view.setUint16(36, 1);
  view.setUint16(38, 2);
  view.setUint32(40, 52);
  view.setUint16(50, 68);
  view.setUint32(52, 16 * 65536);
  view.setUint32(56, 24 * 65536);
  view.setInt16(60, -60);
  view.setInt16(62, 10);
  view.setInt16(64, 20);
  view.setInt16(66, 30);
  view.setInt16(68, 15);
  view.setInt16(70, -10);
  return bytes;
}

void test("normal AAT tracking interpolates sizes and handles invalid table offsets", () => {
  const bytes = trackingTable();
  const track = readFontTracking(bytes);
  assert.ok(track);
  assert.deepEqual([10, 16, 20, 24, 30].map((size) => trackAtSize(track.horizontal, size)), [-20, -20, 0, 20, 20]);
  assert.equal(trackAtSize(track.vertical, 24), -10);
  const malformed = bytes.slice();
  new DataView(malformed.buffer).setUint32(16, 0xfffffff0);
  assert.deepEqual(readFontTracking(malformed)?.horizontal, []);
  assert.equal(readFontTracking(bytes.subarray(0, 26)), null);
});

void test("HarfBuzz advances use the font tracking curve at the requested CSS size", () => {
  const sfnt = trackingTable();
  class FaceWithTracking extends hb.Face {
    override referenceTable(tag: string): Uint8Array | undefined {
      if (tag === "trak") return sfnt;
      if (tag === "STAT") return Uint8Array.of(1);
      return super.referenceTable(tag);
    }
  }
  const face = builtinFont();
  const shaper = new HarfBuzzShaper({ ...hb, Face: FaceWithTracking }, [face]);
  const advances = (fontSizePx?: number) => shaper.shape("H\u200bi", [0], fontSizePx === undefined ? {} : { fontSizePx })
    .map((glyph) => Math.round(glyph.advanceEm * face.unitsPerEm));
  const base = advances();
  assert.deepEqual(advances(16), base.map((advance) => advance === 0 ? 0 : advance - 20));
  assert.deepEqual(advances(20), base);
  assert.deepEqual(advances(24), base.map((advance) => advance === 0 ? 0 : advance + 20));
  assert.deepEqual(advances(16), base.map((advance) => advance === 0 ? 0 : advance - 20));
});

void test("legacy horizontal pairs alter advances and respect font-kerning none", () => {
  const data = new Uint8Array(24);
  const view = new DataView(data.buffer);
  const face = builtinFont();
  view.setUint16(2, 1);
  view.setUint16(6, 20);
  view.setUint16(8, 1);
  view.setUint16(10, 1);
  view.setUint16(18, face.glyphIdForCodePoint(65));
  view.setUint16(20, face.glyphIdForCodePoint(86));
  view.setInt16(22, -40);
  class FaceWithKerning extends hb.Face {
    override referenceTable(tag: string): Uint8Array | undefined {
      return tag === "kern" ? data : super.referenceTable(tag);
    }
  }
  const shaper = new HarfBuzzShaper({ ...hb, Face: FaceWithKerning }, [face], { legacyKerning: true });
  const base = shaper.shape("AV", [0], { direction: "ltr", features: [{ tag: "kern", value: 0 }] });
  const kerned = shaper.shape("AV", [0], { direction: "ltr" });
  const shifts = kerned.map((glyph, i) => Math.round((glyph.advanceEm - base[i]!.advanceEm) * face.unitsPerEm));
  assert.deepEqual(shifts, [-20, -20]);
  assert.equal(Math.round((kerned[1]!.xOffsetEm - base[1]!.xOffsetEm) * face.unitsPerEm), -20);
});

void test("explicit rtl direction emits the run in VISUAL order (reversed clusters)", () => {
  const shaper = new HarfBuzzShaper(hb, [builtinFont()]);
  const glyphs = shaper.shape("abc", [0], { direction: "rtl", script: "Latn" });
  assert.deepEqual(
    glyphs.map((g) => g.cluster),
    [2, 1, 0],
    "rtl ⇒ glyphs emitted right-to-left, clusters reversed",
  );
  // Positions are still pen-advances left-to-right on the canvas — the ORDER
  // is what flips.
  assert.equal(glyphs.length, 3);
});

void test("hebrew text auto-detects RTL even when glyphs are .notdef", () => {
  // The builtin face has no Hebrew coverage — but direction detection and
  // visual reordering are HarfBuzz's job, independent of coverage.
  const shaper = new HarfBuzzShaper(hb, [builtinFont()]);
  const glyphs = shaper.shape("שלום", [0]);
  assert.deepEqual(
    glyphs.map((g) => g.cluster),
    [3, 2, 1, 0],
    "guessed rtl ⇒ reversed visual order",
  );
  assert.ok(
    glyphs.every((g) => g.glyphId === 0 && g.faceIndex === 0),
    "no face covers Hebrew ⇒ the primary face's .notdef is emitted, not dropped",
  );
});

void test("missing coverage falls back to the next face, spliced in place", () => {
  const builtin = builtinFont();
  const greek = greekFont();
  const shaper = new HarfBuzzShaper(hb, [builtin, greek]);
  // 'A' is covered by builtin (face 0); 'α','β' only by the Greek face (face 1).
  const glyphs = shaper.shape("Aαβ", [0, 1]);
  assert.equal(glyphs.length, 3);
  assert.equal(glyphs[0]!.faceIndex, 0, "'A' stays on the primary face");
  assert.equal(glyphs[0]!.glyphId, builtin.glyphIdForCodePoint(0x41));
  assert.equal(glyphs[1]!.faceIndex, 1, "'α' fell back to the Greek face");
  assert.equal(glyphs[1]!.glyphId, 1, "α is gid 1 in the fixture face");
  assert.equal(glyphs[2]!.faceIndex, 1);
  assert.equal(glyphs[2]!.glyphId, 2);
  assert.deepEqual(
    glyphs.map((g) => g.cluster),
    [0, 1, 2],
    "clusters survive the fallback re-shape",
  );
});

void test("fallback preserves VISUAL position for interleaved spans", () => {
  const builtin = builtinFont();
  const greek = greekFont();
  const shaper = new HarfBuzzShaper(hb, [builtin, greek]);
  // Alternating coverage: α (face1) A (face0) β (face1) — two separate missing
  // spans must each be spliced at their own output position.
  const glyphs = shaper.shape("αAβ", [0, 1]);
  assert.deepEqual(
    glyphs.map((g) => g.faceIndex),
    [1, 0, 1],
    "interleaved faces splice correctly",
  );
  assert.deepEqual(
    glyphs.map((g) => g.cluster),
    [0, 1, 2],
    "logical order preserved",
  );
});

void test("a span no face covers emits the primary face's .notdef honestly", () => {
  const shaper = new HarfBuzzShaper(hb, [builtinFont(), greekFont()]);
  // Emoji U+1F600: covered by neither face.
  const glyphs = shaper.shape("A\u{1F600}", [0, 1]);
  const emoji = glyphs.find((g) => g.cluster === 1);
  assert.ok(emoji !== undefined, "the uncovered cluster still produces output");
  assert.equal(emoji.glyphId, 0, "the LAST face's .notdef is emitted");
  assert.ok(emoji.advanceEm > 0, ".notdef keeps its advance (it draws a box)");
});

void test("a face with no sfnt bytes is skipped in the face order", () => {
  const dataless: FontFace = {
    unitsPerEm: 1000,
    numGlyphs: 0,
    ascent: 800,
    descent: 200,
    glyphIdForCodePoint: () => 0,
    metricsOf: () => ({ advanceWidth: 0, leftSideBearing: 0 }),
    outlineOf: () => ({ contours: [], xMin: 0, yMin: 0, xMax: 0, yMax: 0 }),
  };
  const shaper = new HarfBuzzShaper(hb, [dataless, builtinFont()]);
  const glyphs = shaper.shape("Hi", [0, 1]);
  assert.equal(glyphs.length, 2);
  assert.ok(
    glyphs.every((g) => g.faceIndex === 1),
    "shaping skipped the byte-less face and used the builtin face",
  );
});

void test("synthetic caps preserve case, source clusters, locale and scoped font selection", () => {
  const characters = [..."aAiIİßS!バ"];
  const face = parseTrueType(compileTrueType({
    unitsPerEm: 1000, ascent: 800, descent: -200,
    glyphs: Array.from({ length: characters.length + 1 }, () => ({ contours: [], advanceWidth: 600 })),
    cmap: new Map(characters.map((character, index) => [character.codePointAt(0)!, index + 1])),
  }));
  const registry = new FontRegistry();
  const full = registry.register(face);
  const latinLower = registry.register(face, { unicodeRanges: [[0x61, 0x7a], [0xdf, 0xdf]] });
  const shaper = new HarfBuzzShaper(hb, registry.faces);
  const text = "aißA!バ";
  const options = { caps: { variant: "small-caps", synthesize: true }, language: "tr" } as const;
  const glyphs = shaper.shape(text, [latinLower, full], options);
  assert.deepEqual(glyphs.map((g) => [g.glyphId, g.faceIndex, g.cluster, g.sizeScale ?? 1]), [
    [2, latinLower, 0, 0.7], [5, latinLower, 1, 0.7], [7, latinLower, 2, 0.7], [7, latinLower, 2, 0.7],
    [2, full, 3, 1], [8, full, 4, 1], [9, full, 5, 1],
  ]);
  assert.equal(glyphs[0]!.advanceEm, 0.42);
  assert.deepEqual(shaper.shape("aA!", [full], { ...options, caps: { variant: "all-petite-caps", synthesize: true } })
    .map((g) => g.sizeScale ?? 1), [0.7, 0.7, 1]);
  assert.deepEqual(shaper.shape(text, [full], { ...options, caps: { variant: "small-caps", synthesize: false } })
    .map((g) => g.cluster), [0, 1, 2, 3, 4, 5]);
});

// ---------------------------------------------------------------------------
// Conditional: system fonts carrying GSUB/GPOS (macOS ships STIX; other hosts
// may not — same conditional pattern as system-font.test.ts).
// ---------------------------------------------------------------------------

const STIX = "/System/Library/Fonts/Supplemental/STIXGeneral.otf";

/** Minimal shaping-only FontFace over raw sfnt bytes (raster fields unused). */
function byteFace(data: Uint8Array, unitsPerEm: number): FontFace {
  return {
    unitsPerEm,
    numGlyphs: 0,
    ascent: unitsPerEm * 0.8,
    descent: unitsPerEm * 0.2,
    data,
    glyphIdForCodePoint: () => 0,
    metricsOf: () => ({ advanceWidth: 0, leftSideBearing: 0 }),
    outlineOf: () => ({ contours: [], xMin: 0, yMin: 0, xMax: 0, yMax: 0 }),
  };
}

void test(
  "ligature substitution (STIX 'fi' → one glyph) when the system font exists",
  { skip: !existsSync(STIX) },
  () => {
    const stix = byteFace(new Uint8Array(readFileSync(STIX)), 1000);
    const shaper = new HarfBuzzShaper(hb, [stix]);
    const glyphs = shaper.shape("fi", [0]);
    assert.equal(
      glyphs.length,
      1,
      "GSUB liga substitutes the pair into a single ligature glyph",
    );
    assert.equal(glyphs[0]!.cluster, 0, "the ligature claims cluster 0");
  },
);

void test(
  "kerning tightens 'AV' below the unpaired sum (STIX GPOS) when present",
  { skip: !existsSync(STIX) },
  () => {
    const stix = byteFace(new Uint8Array(readFileSync(STIX)), 1000);
    const shaper = new HarfBuzzShaper(hb, [stix]);
    const pair = shaper.shape("AV", [0]).reduce((s, g) => s + g.advanceEm, 0);
    const sepA = shaper.shape("A", [0])[0]!.advanceEm;
    const sepV = shaper.shape("V", [0])[0]!.advanceEm;
    assert.ok(
      pair < sepA + sepV,
      `GPOS kern applies: pair ${pair.toFixed(3)}em < sum ${(sepA + sepV).toFixed(3)}em`,
    );
  },
);

// ---- RFC 0005: features + variations reach the hb_shape call --------------

void test(
  "kern=0 removes the AV kern; liga=0 splits the 'fi' ligature (STIX)",
  { skip: !existsSync(STIX) },
  () => {
    const stix = byteFace(new Uint8Array(readFileSync(STIX)), 1000);
    const shaper = new HarfBuzzShaper(hb, [stix]);
    const width = (features?: { tag: string; value: number }[]) =>
      shaper.shape("AV", [0], { features: features ?? [] }).reduce((s, g) => s + g.advanceEm, 0);
    const kerned = width();
    const unkerned = width([{ tag: "kern", value: 0 }]);
    assert.ok(
      unkerned > kerned,
      `font-kerning:none → -kern: ${unkerned.toFixed(3)}em > ${kerned.toFixed(3)}em`,
    );
    const lig = shaper.shape("fi", [0]).length;
    const noLig = shaper.shape("fi", [0], { features: [{ tag: "liga", value: 0 }] }).length;
    assert.equal(lig, 1, "default shapes to the fi ligature");
    assert.equal(noLig, 2, "liga=0 splits the ligature back into two glyphs");
  },
);

void test(
  "variation fonts accept font-variation-settings without breaking shaping (STIXVar)",
  { skip: !existsSync("/System/Library/Fonts/Supplemental/STIXVar.otf") },
  () => {
    const bytes = new Uint8Array(
      readFileSync("/System/Library/Fonts/Supplemental/STIXVar.otf"),
    );
    const face = byteFace(bytes, 1000);
    const shaper = new HarfBuzzShaper(hb, [face]);
    const plain = shaper.shape("Hello", [0]);
    const heavy = shaper.shape("Hello", [0], {
      variations: [{ tag: "wght", value: 900 }],
    });
    assert.equal(plain.length, heavy.length, "same text, same glyph count");
    // A wght-900 run may share advances with the default (STIXVar's wght axis
    // barely moves Latin advances) — what must hold is that the variation path
    // runs through hb without error and caches separately.
    const heavyAgain = shaper.shape("Hello", [0], {
      variations: [{ tag: "wght", value: 900 }],
    });
    assert.deepEqual(heavy, heavyAgain, "variation-keyed shaping is deterministic");
  },
);

void test(
  "font-variant-ligatures:none (via cssFontFeatures) splits the STIX 'fi' ligature",
  { skip: !existsSync(STIX) },
  () => {
    const stix = byteFace(new Uint8Array(readFileSync(STIX)), 1000);
    const shaper = new HarfBuzzShaper(hb, [stix]);
    const lig = shaper.shape("fi", [0]).length;
    // The CSS longhand folds to -liga -clig -dlig -hlig -calt and reaches hb.
    const off = shaper.shape("fi", [0], {
      features: cssFontFeatures({ variantLigatures: "none" }),
    }).length;
    assert.equal(lig, 1, "default keeps the fi ligature");
    assert.equal(off, 2, "variant-ligatures:none splits it into f + i");
  },
);

void test("horizontal variable font tables preserve advances and lazy full outlines", t => {
  const path = "/System/Library/Fonts/SFNS.ttf";
  if (!existsSync(path)) return t.skip();
  const bytes = readFontFile(path);
  if (!horizontalTables(bytes)) return t.skip();
  const original = readFileSync(path);
  const full = parseTrueType(original), compact = parseTrueType(bytes);
  const reference = new HarfBuzzShaper(hb, [full]);
  const actual = new HarfBuzzShaper(hb, [compact]);
  const slim = harfBuzzFaceFor(hb, bytes, 0, true);
  assert.equal(slim.referenceTable("gvar"), undefined);
  for (const weight of [300, 400, 700]) {
    const variations = [{ tag: "wght", value: weight }, { tag: "opsz", value: 24 }];
    assert.deepEqual(variationMetrics(compact, variations), variationMetrics(full, variations));
    const options = { variations, fontSizePx: 24 };
    const line = "AV office 0123456789 – Ready";
    assert.deepEqual(actual.shapeHorizontal(line, 0, options), reference.shapeHorizontal(line, 0, options));
  }
  const vertical = { direction: "ttb" as const, variations: [{ tag: "wght", value: 700 }] };
  assert.deepEqual(actual.shape("Abc", [0], vertical), reference.shape("Abc", [0], vertical));
  assert.ok(harfBuzzFaceFor(hb, bytes, 0).referenceTable("gvar")?.length);
  assert.ok(original.equals(bytes));
});
