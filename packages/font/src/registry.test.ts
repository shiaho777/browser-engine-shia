/**
 * RFC 0005 evidence: `FontRegistry` — family→index resolution order, weight
 * picks, generic aliases, and lazy file materialization into the append-only
 * master table.
 */
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { compileTrueType, compileTrueTypeCollection, type CompileFont } from "./compile.js";
import { FontRegistry } from "./registry.js";
import { copyFontData, readFontFile } from "./font-file.js";
import { mapSystemFont, visitSystemFont } from "./system-fallback.js";
import { rasterizeOutline } from "./raster.js";
import { parseTrueType } from "./truetype.js";

function face(
  names?: { family: string; subfamily?: string },
  os2?: CompileFont["os2"],
): CompileFont {
  return {
    unitsPerEm: 1000,
    ascent: 800,
    descent: -200,
    glyphs: [
      { contours: [], advanceWidth: 600 },
      { contours: [], advanceWidth: 500 },
    ],
    cmap: new Map([[0x61, 1]]),
    ...(names !== undefined ? { names } : {}),
    ...(os2 !== undefined ? { os2 } : {}),
  };
}

function registryWithFixtures(): FontRegistry {
  const registry = new FontRegistry();
  registry.register(parseTrueType(compileTrueType(face({ family: "Test Sans" }))));
  registry.register(
    parseTrueType(compileTrueType(face({ family: "Test Sans", subfamily: "Bold" }))),
    { weightClass: 700, subfamily: "Bold" },
  );
  return registry;
}

void test("resolve: requested family first, then the eager fallback chain", () => {
  const registry = registryWithFixtures();
  const order = registry.resolve(["test sans"], { weight: 400 });
  assert.ok(order.length >= 2);
  assert.equal(order[0], 0, "regular member wins for weight 400");
  assert.deepEqual(order, registry.resolve(["missing-family"], { weight: 400 }),
    "unknown family still ends at the default chain");
  // Family member is picked by weight, not registration order.
  assert.equal(registry.resolve(["test sans"], { weight: 700 })[0], 1);
});

void test("system aliases wait for first use and share resolution between metrics and shaping", () => {
  const registry = registryWithFixtures();
  let calls = 0;
  registry.alias("system-ui", () => { calls++; return "Test Sans"; });
  registry.resolve(["monospace"], {});
  assert.equal(calls, 0);
  assert.equal(registry.primaryFace(["system-ui"], { weight: 700 }, {}), 1);
  assert.equal(registry.resolve(["system-ui"], { weight: 400 })[0], 0);
  assert.equal(calls, 1);
  registry.alias("system-ui", "absent");
  assert.equal(registry.primaryFace(["system-ui"], {}, {}), undefined);
});

void test("generic aliases route through registered families", () => {
  const registry = registryWithFixtures();
  registry.alias("monospace", "test sans");
  const order = registry.resolve(["monospace"], { weight: 400 });
  assert.equal(order[0], 0, "monospace alias lands on test sans");
});

void test("system fallback tries the next requested face when the platform face cannot load", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "font-registry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "Regional.ttf");
  const regional = { ...face({ family: "Regional" }), cmap: new Map([[0x4e2d, 1]]) };
  writeFileSync(path, compileTrueType(regional));
  const attempts: string[][] = [];
  const registry = new FontRegistry((base, text, language) => {
    attempts.push([base, text, language]);
    return base === "First"
      ? { path, postscriptName: "Unavailable", family: "Private" }
      : { path, postscriptName: "Regional-Regular", family: "Regional" };
  });
  registry.register(parseTrueType(compileTrueType(face({ family: "First" }))), { postscriptName: "First" });
  registry.register(parseTrueType(compileTrueType(face({ family: "Second" }))), { postscriptName: "Second" });
  assert.deepEqual(registry.resolve(["First", "Second"], {}, undefined, "a中", false, undefined, "zh-Hans"), [0, 1, 2]);
  assert.equal(registry.faces[2]?.glyphIdForCodePoint(0x4e2d), 1);
  assert.deepEqual(attempts, [["First", "中", "zh-Hans"], ["Second", "中", "zh-Hans"]]);
  assert.deepEqual(registry.resolve(["First", "Second"], {}, undefined, "a中", false, undefined, "zh-Hans"), [0, 1, 2]);
  assert.equal(attempts.length, 2);
});

void test("lazy registerFile materializes into the append-only master table", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "font-registry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "Lazy.ttf");
  writeFileSync(path, compileTrueType(face({ family: "Lazy Fam" })));

  const registry = registryWithFixtures();
  const before = registry.faces.length;
  assert.equal(registry.registerFile(path), 1);
  assert.equal(registry.faces.length, before, "probing never materializes");

  const order = registry.resolve(["lazy fam"], { weight: 400 });
  assert.equal(registry.faces.length, before + 1, "first selection parses the file");
  const idx = order[0]!;
  assert.ok(idx >= before);
  const faceObj = registry.faces[idx]!;
  assert.equal(faceObj.glyphIdForCodePoint(0x61), 1, "materialized face parses");
  // Repeated resolves hit the same slot — the master table is stable.
  assert.deepEqual(registry.resolve(["lazy fam"], { weight: 400 }), order);
});

void test("collection faces share the same font bytes and retain their own glyph maps", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "font-registry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "Shared.ttc");
  writeFileSync(path, compileTrueTypeCollection([
    face({ family: "First" }),
    { ...face({ family: "Second" }), cmap: new Map([[0x4e2d, 1]]) },
  ]));
  const registry = new FontRegistry();
  assert.equal(registry.registerFile(path), 2);
  const [first, second] = registry.resolve(["First", "Second"]).map((index) => registry.faces[index]!);
  assert.ok(first?.data !== undefined);
  assert.equal(second?.data, first.data);
  assert.equal(first.glyphIdForCodePoint(0x61), 1);
  assert.equal(second.glyphIdForCodePoint(0x61), 0);
  assert.equal(second.glyphIdForCodePoint(0x4e2d), 1);
});

void test("registerFile lazily materializes OpenType CFF and rasterizes cubic contours", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cff-registry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "Probe.otf");
  const encoded = "T1RUTwAJAIAAAwAQQ0ZGIMSpCaoAAAL4AAAAq09TLzJFAEPJAAABAAAAAGBjbWFwAHgAWgAAApwAAAA8aGVhZC+TNJAAAACcAAAANmhoZWEFQwIgAAAA1AAAACRobXR4Bb4ALQAAA6QAAAAMbWF4cAADUAAAAAD4AAAABm5hbWWyVBuxAAABYAAAATtwb3N0AAMAAAAAAtgAAAAgAAEAAAABAAD4u/r3Xw889QADA+gAAAAA5y34egAAAADnLfh6AC0ABQH0ArcAAAADAAIAAAAAAAAAAQAAAyD/OAAAAmwALQB4AfQAAQAAAAAAAAAAAAAAAAAAAAMAAFAAAAMAAAADAeoBkAAFAAQAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAA/Pz8/AAAAIABDAyD/OAAAAyAAyAAAAAAAAAAAAAAAAAAAACAAAAAAAAoAfgABAAAAAAABAA4AAAABAAAAAAACAAcADgABAAAAAAADABYAFQABAAAAAAAEABYAFQABAAAAAAAGABQAKwADAAEECQABABwAPwADAAEECQACAA4AWwADAAEECQADACwAaQADAAEECQAEACwAaQADAAEECQAGACgAlVNoaWEgQ0ZGIFByb2JlUmVndWxhclNoaWEgQ0ZGIFByb2JlIFJlZ3VsYXJTaGlhQ0ZGUHJvYmUtUmVndWxhcgBTAGgAaQBhACAAQwBGAEYAIABQAHIAbwBiAGUAUgBlAGcAdQBsAGEAcgBTAGgAaQBhACAAQwBGAEYAIABQAHIAbwBiAGUAIABSAGUAZwB1AGwAYQByAFMAaABpAGEAQwBGAEYAUAByAG8AYgBlAC0AUgBlAGcAdQBsAGEAcgAAAAACAAAAAwAAABQAAwABAAAAFAAEACgAAAAGAAQAAQACACAAQ///AAAAIABD////4f+/AAEAAAAAAAAAAwAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAEABAEAAQEBFVNoaWFDRkZQcm9iZS1SZWd1bGFyAAEBARn4GwL4HAP4GAS4kPiI+UsF8Q+L9z8S9hEAAgEBFyVTaGlhIENGRiBQcm9iZSBSZWd1bGFyU2hpYSBDRkYgUHJvYmUAAAAAAQAkAAMBAQQHOvjsDveODvkA+Ij5ABX7B/cq++hF+/Ia+/L340X3DPcqHlnCBfsq+wf7Pur3fxr3f/c+6vcq+wceDgACWAAAAPoAAAJsAC0=";
  writeFileSync(path, Buffer.from(encoded, "base64"));

  const registry = new FontRegistry();
  assert.equal(registry.registerFile(path), 1);
  assert.equal(registry.faces.length, 0);
  const index = registry.resolve(["Shia CFF Probe"], {})[0]!;
  const loaded = registry.faces[index]!;
  assert.equal(registry.faces.length, 1);
  assert.equal(registry.findLocal("Shia CFF Probe Regular"), index);
  const glyph = loaded.glyphIdForCodePoint(0x43);
  assert.equal(glyph, 2);
  assert.equal(loaded.metricsOf(glyph).advanceWidth, 620);
  const outline = loaded.outlineOf(glyph);
  assert.equal(outline.contours[0]?.filter((vertex) => vertex.cubic === true).length, 8);
  const raster = rasterizeOutline(outline, 64 / loaded.unitsPerEm);
  assert.ok(raster.coverage.some((sample) => sample === 1));
  assert.ok(raster.coverage.some((sample) => sample > 0 && sample < 1));
  assert.equal(loaded.outlineOf(loaded.glyphIdForCodePoint(0x20)).contours.length, 0);
});

void test("italic prefers the italic member; stretch prefers width class", () => {
  const registry = new FontRegistry();
  registry.register(parseTrueType(compileTrueType(face({ family: "F" }))));
  registry.register(
    parseTrueType(compileTrueType(face({ family: "F", subfamily: "Italic" }))),
    { italic: true, subfamily: "Italic" },
  );
  registry.register(
    parseTrueType(compileTrueType(face({ family: "F", subfamily: "Condensed" }))),
    { widthClass: 3, subfamily: "Condensed" },
  );
  assert.equal(registry.resolve(["f"], { italic: true })[0], 1);
  assert.equal(registry.resolve(["f"], { widthClass: 3 })[0], 2);
  assert.equal(registry.resolve(["f"], {})[0], 0);
});

void test("unreadable and non-sfnt probes contribute zero faces", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "font-registry-bad-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = new FontRegistry();
  assert.equal(registry.registerFile(join(dir, "nope.ttf")), 0);
  const bad = join(dir, "bad.ttf");
  writeFileSync(bad, new Uint8Array([0, 1, 2, 3]));
  assert.equal(registry.registerFile(bad), 0);
});

void test("deferred default faces preserve fallback positions and load once on use", () => {
  const registry = new FontRegistry();
  let calls = 0;
  const regular = parseTrueType(compileTrueType(face({ family: "Fallback" })));
  const index = registry.registerDeferredDefault({ faceIndex: 0, family: "Fallback", weightClass: 400, italic: false,
    subfamily: null, fullName: null, postscriptName: null, widthClass: 5 }, () => { calls++; return regular; });
  const primary = registry.register(parseTrueType(compileTrueType(face({ family: "Primary" }))));
  assert.deepEqual(registry.resolve(["Primary"]), [primary, index]);
  assert.equal(calls, 0);
  assert.equal(registry.faces[index], regular);
  assert.equal(registry.faces[index]?.glyphIdForCodePoint(97), 1);
  assert.equal(calls, 1);
});

void test("a primary system face keeps later families lazy and respects document font changes", t => {
  const dir = mkdtempSync(join(tmpdir(), "font-prefix-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const registry = new FontRegistry();
  const scope = {};
  const names = ["Primary", "Fallback"];
  for (const family of names) {
    const path = join(dir, family + ".ttf");
    writeFileSync(path, compileTrueType(face({ family })));
    registry.registerFile(path);
  }
  const revision = registry.selectionRevision;
  registry.useWebFonts(scope, []);
  assert.equal(registry.selectionRevision, revision);
  assert.equal(registry.primaryFace(names, {}, scope), 0);
  assert.equal(registry.faces.length, 1);
  registry.useWebFonts(scope, [{ info: { family: names[0]! }, failed: false, face: undefined, request() {} }]);
  const sibling = {};
  const changed = registry.selectionRevisionFor(scope);
  assert.ok(changed > revision);
  assert.equal(registry.selectionRevisionFor(sibling), revision);
  assert.equal(registry.primaryFace(names, {}, scope), undefined);
  assert.equal(registry.primaryFace(names, {}, {}), 0);
  registry.useWebFonts(scope, []);
  assert.equal(registry.primaryFace(names, {}, scope), 0);
  assert.ok(registry.selectionRevisionFor(scope) > changed);
  assert.equal(registry.selectionRevisionFor(sibling), revision);
  registry.alias("serif", "Primary");
  assert.equal(registry.selectionRevisionFor(sibling), registry.selectionRevision);
  assert.deepEqual(registry.resolve(names, {}, scope), [0, 1]);
});

void test("large font collections load just the requested member and preserve its tables", t => {
  const dir = mkdtempSync(join(tmpdir(), "font-collection-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "Large.ttc");
  const collection = compileTrueTypeCollection([
    face({ family: "One" }),
    { ...face({ family: "Two" }), cmap: new Map([[0x4e2d, 1]]) },
  ]);
  const bytes = new Uint8Array(9 * 1024 * 1024);
  bytes.set(collection);
  writeFileSync(path, bytes);
  const registry = new FontRegistry();
  assert.equal(registry.registerFile(path), 2);
  const [second, first] = registry.resolve(["Two", "One"]).map(i => registry.faces[i]!);
  assert.ok(second?.data && first?.data);
  assert.ok(second.data.length < collection.length && first.data.length < collection.length);
  assert.equal(second.glyphIdForCodePoint(0x4e2d), 1);
  assert.equal(first.glyphIdForCodePoint(0x4e2d), 0);
  assert.equal(first.glyphIdForCodePoint(0x61), 1);
  assert.deepEqual(second.metricsOf(1), { advanceWidth: 500, leftSideBearing: 0 });
  const view = new DataView(second.data.buffer, second.data.byteOffset, second.data.byteLength);
  let sum = 0;
  for (let i = 0; i < view.byteLength; i += 4) sum = (sum + view.getUint32(i)) >>> 0;
  assert.equal(sum, 0xb1b0afba);
});

void test("document faces share identical raster slots while retaining independent unicode ranges", () => {
  const registry = new FontRegistry();
  const font = parseTrueType(compileTrueType(face()));
  const load = (family: string, code: number) => {
    const scope = {};
    registry.useWebFonts(scope, [{
      face: font, info: { family, unicodeRanges: [[code, code]] }, failed: false, request() {},
    }]);
    return registry.resolve([family], {}, scope, "a")[0]!;
  };
  const index = load("First", 97);
  assert.equal(load("Second", 97), index);
  const other = load("Other", 98);
  assert.notEqual(other, index);
  assert.equal(registry.faces[index]!.glyphIdForCodePoint(97), 1);
  assert.equal(registry.faces[other]!.glyphIdForCodePoint(97), 0);
  assert.equal(registry.faces.length, 2);
});

void test("system font mappings keep private bytes after closing the file", t => {
  const path = "/System/Library/Fonts/Times.ttc";
  if (!mapSystemFont || !existsSync(path)) return t.skip();
  const fd = openSync(path, "r");
  let buffer;
  try {
    buffer = mapSystemFont(fd);
  } finally {
    closeSync(fd);
  }
  assert.ok(buffer);
  const bytes = new Uint8Array(buffer);
  const file = readFileSync(path);
  assert.ok(file.equals(bytes));
  bytes[0] = bytes[0]! ^ 255;
  assert.ok(readFileSync(path).equals(file));
});

void test("temporary font mapping releases the copy source and preserves the live face", t => {
  const path = "/System/Library/Fonts/SFNS.ttf";
  if (!visitSystemFont || !existsSync(path)) return t.skip();
  const bytes = readFontFile(path);
  const face = parseTrueType(bytes);
  const file = readFileSync(path);
  let transient: Uint8Array | undefined;
  const equal = copyFontData(bytes, input => {
    transient = input;
    return file.equals(input);
  });
  assert.equal(equal, true);
  assert.equal(transient?.byteLength, 0);
  assert.ok(file.equals(bytes));
  const id = face.glyphIdForCodePoint(65);
  assert.ok(id > 0 && face.metricsOf(id).advanceWidth > 0);
  assert.ok(face.outlineOf(id).contours.length);
  const local = bytes.slice();
  assert.equal(copyFontData(local, input => input), local);
});
