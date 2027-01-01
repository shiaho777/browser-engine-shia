/**
 * RFC 0006 evidence: `@font-face` descriptor parsing (`src` source lists,
 * `local()`/`url()`/`format()`), scope-isolated registry resolution,
 * `findLocal` name matching, weight-range scoring, and the WOFF unwrapping
 * round-trip on compiled fixtures.
 */
import { deflateSync } from "node:zlib";
import test from "node:test";
import assert from "node:assert/strict";

import { compileTrueType, type CompileFont } from "./compile.js";
import {
  collectFontFaceDescriptors,
  fontFaceFormatSupported,
  parseFontFaceRule,
} from "./fontface.js";
import { faceFromSourceBytes } from "./font-source.js";
import { isWoff, unwrapWoff } from "./woff.js";
import { isWoff2, unwrapWoff2 } from "./woff2.js";
import { FontRegistry } from "./registry.js";
import { parseTrueType } from "./truetype.js";

function fixtureFace(family: string, weightClass?: number): CompileFont {
  return {
    unitsPerEm: 1000,
    ascent: 800,
    descent: -200,
    glyphs: [
      { contours: [], advanceWidth: 600 },
      { contours: [], advanceWidth: 512 },
    ],
    cmap: new Map([[0x61, 1]]),
    names: { family },
    ...(weightClass !== undefined ? { os2: { weightClass } } : {}),
  };
}

const decl = (property: string, value: string) => ({ property, value, important: false });

// ---------------------------------------------------------------------------
// Descriptor parsing.
// ---------------------------------------------------------------------------

void test("parseFontFaceRule: url + format + local sources, weight range", () => {
  const d = parseFontFaceRule([
    decl("font-family", "'My Webfont'"),
    decl("src", "local('System Font'), url(fonts/my.woff) format('woff'), url(fallback.ttf)"),
    decl("font-weight", "100 900"),
    decl("font-style", "italic"),
    decl("font-stretch", "condensed"),
  ]);
  assert.ok(d !== null);
  assert.equal(d.family, "my webfont");
  assert.deepEqual(
    d.sources,
    [
      { kind: "local", name: "System Font" },
      { kind: "url", url: "fonts/my.woff", format: "woff" },
      { kind: "url", url: "fallback.ttf" },
    ],
  );
  assert.deepEqual(d.weight, { lo: 100, hi: 900 });
  assert.equal(d.italic, true);
  assert.equal(d.widthClass, 3);
});

void test("parseFontFaceRule: missing family or empty src is dropped", () => {
  assert.equal(parseFontFaceRule([decl("src", "url(a.ttf)")]), null);
  assert.equal(parseFontFaceRule([decl("font-family", "X"), decl("src", "nonsense()")]), null);
});

void test("unicode-range merges valid code point intervals and ignores invalid declarations", () => {
  const rule = [decl("font-family", "Segmented"), decl("src", "url(font.ttf)")];
  const valid = decl("unicode-range", "u+1F6??, U+41, U+42-5A, U+?????, U+100000-10FFFF");
  assert.deepEqual(parseFontFaceRule([...rule, valid])?.unicodeRanges, [[0, 0x10ffff]]);
  const previous = decl("unicode-range", "u+1F6??, U+41, U+42-5A, U+A0");
  const expected = [[0x41, 0x5a], [0xa0, 0xa0], [0x1f600, 0x1f6ff]];
  for (const value of ["U+110000", "U+61-60", "U+61,", "U+ 0061", "U+A?0", "U+00?????", "U+??????", "U+61, nonsense"]) {
    const invalid = decl("unicode-range", value);
    assert.equal(parseFontFaceRule([...rule, invalid])?.unicodeRanges, undefined, value);
    assert.deepEqual(parseFontFaceRule([...rule, previous, invalid])?.unicodeRanges, expected, value);
  }
  assert.deepEqual(parseFontFaceRule([...rule, previous, { ...valid, important: true }])?.unicodeRanges, expected);
});

void test("fontFaceFormatSupported accepts TrueType, WOFF and WOFF2 hints", () => {
  assert.equal(fontFaceFormatSupported(undefined), true);
  assert.equal(fontFaceFormatSupported("truetype"), true);
  assert.equal(fontFaceFormatSupported("woff"), true);
  assert.equal(fontFaceFormatSupported("woff2"), true);
  assert.equal(fontFaceFormatSupported("woff2-variations"), true);
  assert.equal(fontFaceFormatSupported("svg"), false);
  assert.equal(fontFaceFormatSupported("embedded-opentype"), false);
});

void test("collectFontFaceDescriptors walks sheets in order", () => {
  const sheet = {
    fontFaces: [
      { declarations: [decl("font-family", "A"), decl("src", "url(a.ttf)")], order: 0 },
      { declarations: [decl("font-family", "B"), decl("src", "local(B)")], order: 1 },
    ],
  };
  const list = collectFontFaceDescriptors([{ fontFaces: [] }, sheet, {}]);
  assert.deepEqual(list.map((d) => d.family), ["a", "b"]);
});

// ---------------------------------------------------------------------------
// Registry scope + local() + weight ranges.
// ---------------------------------------------------------------------------

void test("scoped registrations are invisible to other scopes and fallbacks", () => {
  const registry = new FontRegistry();
  registry.register(parseTrueType(compileTrueType(fixtureFace("Global"))));
  registry.register(
    parseTrueType(compileTrueType(fixtureFace("ScopedFace"))),
    { family: "webfont" },
    "page-1",
  );

  // Unscoped resolve never sees the scoped face — not even by name.
  assert.equal(registry.resolve(["webfont"], {}, undefined)[0], 0);
  assert.equal(registry.resolve(["webfont"], {}, "other-page")[0], 0);
  // The owning scope resolves it.
  const scoped = registry.resolve(["webfont"], {}, "page-1");
  assert.equal(scoped[0], 1);
  // Scoped faces never enter the generic fallback chain.
  assert.deepEqual(registry.resolve(["global"], {}, "page-1")[0], 0);
  assert.ok(!registry.resolve(["global"], {}, "page-1").includes(1));
});

void test("findLocal matches postscript/full/family names inside scope", () => {
  const registry = new FontRegistry();
  // "Local One"/"Regular" → postscriptName "LocalOne-Regular", fullName
  // "Local One Regular" (compile.ts derives them).
  registry.register(parseTrueType(compileTrueType(fixtureFace("Local One"))));
  registry.register(parseTrueType(compileTrueType(fixtureFace("Scoped Local"))), { family: "scoped local" }, "s1");

  assert.equal(registry.findLocal("localone-regular"), 0, "postscript name");
  assert.equal(registry.findLocal("Local One Regular"), 0, "full name");
  assert.equal(registry.findLocal("local one"), 0, "family name");
  assert.equal(registry.findLocal("scoped local", "s2"), -1, "scoped face invisible elsewhere");
  assert.equal(registry.findLocal("scoped local", "s1"), 1);
  assert.equal(registry.findLocal("does not exist"), -1);
});

void test("weightRange descriptors match in-range weights exactly", () => {
  const registry = new FontRegistry();
  registry.register(parseTrueType(compileTrueType(fixtureFace("Regular", 400))));
  registry.register(
    parseTrueType(compileTrueType(fixtureFace("Var"))),
    { family: "vf", weightRange: [100, 900] },
    "p",
  );
  // An in-range request hits the variable face with weight distance 0.
  const order = registry.resolve(["vf"], { weight: 700 }, "p");
  assert.equal(order[0], 1);
});

// ---------------------------------------------------------------------------
// Source bytes → face (sfnt / WOFF).
// ---------------------------------------------------------------------------

void test("faceFromSourceBytes: raw sfnt and WOFF round-trip", () => {
  const sfnt = compileTrueType(fixtureFace("Roundtrip", 700));
  const face = faceFromSourceBytes(sfnt);
  assert.ok(face !== null);
  assert.equal(face.weight, 700, "OS/2 usWeightClass flows through");

  // Wrap the sfnt into a WOFF 1.0 container: deflate each table.
  const woff = wrapWoff(sfnt);
  assert.ok(isWoff(woff));
  const unwrapped = unwrapWoff(woff);
  const face2 = faceFromSourceBytes(woff);
  assert.ok(face2 !== null);
  assert.equal(face2.glyphIdForCodePoint(0x61), face.glyphIdForCodePoint(0x61));
  assert.equal(face2.weight, 700);
  assert.ok(unwrapped.byteLength > 44);
});

void test("faceFromSourceBytes reconstructs transformed WOFF2 fonts and accepts a sliced input", () => {
  const encoded = "d09GMgABAAAAAAHsAA0AAAAABIQAAAGbAAEAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHEQGYABMCoEMawE2AiQDDgsOAAQgBYIUB0AXJBgYG3IDAK4H7GAafhk+2EqDebqKcj326SPsC6aORYrI8Tz9vXnua9tDnzMLksqlgnXQ0JKGYlgpZAEJFDim90nK5NCyqiVSZUtDlJN6Uk/NuCakiHpCshnDBhxgIpssvA3u6/mFbt8A/+HQE6FW//9u6o0pdDSKPaCxKLRJgQRyoj0voE8BLqIoQM7clZu6h1o0Nnn5AVhgT1aQpOlutFiTp3+JpgKGSIoDgYgS9o03EseWvd50jprMBb5MCra7eGBLUKDCxBJMnA4s+RlGUfdYu/Il2Cf3vlddAAAGsIYOE+wDNCCQopsL7CI9zNUJtwJEHwaB4PO1fzib2H/4O8j85XPqnJ8SqAwQ1PVFKC/gNwQAIGUPAAgMjoACAABLPwREEgIUPkkCqoACAU0SAgxxZZZaAKlq29aI2lor6Tx3fl2vou/727vDIffmW4vrsdJBXftOU+mU5n1Wbt05KNq68q43fufk4JF/by9dufHl0cF7VFtDiclZSiwwKsCAqppCLNZODs+RJxnKtX4AIf9fo7/7yGUJtl8fbRoBAAAA";
  const raw = Buffer.from(encoded, "base64");
  const buffer = new Uint8Array(raw.length + 8);
  buffer.set(raw, 4);
  const bytes = buffer.subarray(4, 4 + raw.length);
  assert.equal(isWoff2(bytes), true);
  const corrupt = bytes.slice();
  corrupt[corrupt.length - 25] = corrupt[corrupt.length - 25]! ^ 0xff;
  assert.equal(faceFromSourceBytes(corrupt), null);
  const sfnt = unwrapWoff2(bytes);
  assert.equal(sfnt.byteOffset, 0);
  assert.equal(sfnt.buffer.byteLength, sfnt.length);
  const face = faceFromSourceBytes(bytes);
  assert.ok(face !== null);
  assert.deepEqual(face.data, sfnt);
  assert.equal(face.unitsPerEm, 1000);
  const glyph = face.glyphIdForCodePoint(0x41);
  assert.ok(glyph > 0);
  assert.ok(face.outlineOf(glyph).contours.length > 0);
  unwrapWoff2(bytes).fill(0);
  assert.deepEqual(face.data, sfnt);
  for (const size of [sfnt.length - 32, sfnt.length + 32]) {
    const advisorySize = bytes.slice();
    new DataView(advisorySize.buffer).setUint32(16, size);
    assert.deepEqual(faceFromSourceBytes(advisorySize)?.data, sfnt);
  }
});

void test("faceFromSourceBytes rejects a truncated WOFF2 and garbage", () => {
  assert.equal(faceFromSourceBytes(new Uint8Array([0x77, 0x4f, 0x46, 0x32, 0, 0, 0, 0])), null);
  assert.equal(faceFromSourceBytes(new Uint8Array([1, 2, 3, 4])), null);
});

/** Minimal WOFF 1.0 wrapper for tests (tables deflated, directory honest). */
function wrapWoff(sfnt: Uint8Array): Uint8Array {
  const v = new DataView(sfnt.buffer, sfnt.byteOffset, sfnt.byteLength);
  const flavor = v.getUint32(0, false);
  const numTables = v.getUint16(4, false);
  const recs: { tag: number; data: Uint8Array; checksum: number }[] = [];
  for (let i = 0; i < numTables; i += 1) {
    const o = 12 + i * 16;
    recs.push({
      tag: v.getUint32(o, false),
      checksum: v.getUint32(o + 4, false),
      data: sfnt.subarray(v.getUint32(o + 8, false), v.getUint32(o + 8, false) + v.getUint32(o + 12, false)),
    });
  }
  // WOFF spec: a table is stored uncompressed when deflate would not shrink it.
  const compressed = recs.map((r) => {
    const deflated = new Uint8Array(deflateSync(r.data));
    return { ...r, comp: deflated.byteLength < r.data.byteLength ? deflated : r.data };
  });
  const headSize = 44 + numTables * 20;
  let cursor = headSize;
  const offsets = compressed.map((c) => {
    const o = cursor;
    cursor += c.comp.byteLength + ((4 - (c.comp.byteLength % 4)) % 4);
    return o;
  });
  const out = new Uint8Array(cursor);
  const ov = new DataView(out.buffer);
  ov.setUint32(0, 0x774f4646, false); // "wOFF"
  ov.setUint32(4, flavor, false);
  ov.setUint32(8, out.byteLength, false);
  ov.setUint16(12, numTables, false);
  ov.setUint32(16, sfnt.byteLength, false); // totalSfntSize
  compressed.forEach((c, i) => {
    const o = 44 + i * 20;
    ov.setUint32(o, c.tag, false);
    ov.setUint32(o + 4, offsets[i] ?? headSize, false);
    ov.setUint32(o + 8, c.comp.byteLength, false);
    ov.setUint32(o + 12, c.data.byteLength, false);
    ov.setUint32(o + 16, c.checksum, false);
    out.set(c.comp, offsets[i] ?? headSize);
  });
  return out;
}
