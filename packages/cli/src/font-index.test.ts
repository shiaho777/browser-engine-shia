import assert from "node:assert/strict";
import { test } from "node:test";
import { rendererFontCatalog, rendererFontPayload, systemFontIndex, type SystemFontEntry } from "./font-index.js";

void test("the renderer font index matches a fresh scan including collection members", () => {
  const first = rendererFontPayload();
  assert.equal(first, rendererFontPayload());
  const fonts = new Map(JSON.parse(first.systemFonts) as SystemFontEntry[]);
  assert.deepEqual(fonts, rendererFontCatalog().systemFonts);
  assert.deepEqual(fonts, systemFontIndex(true));
  assert.deepEqual(new Map(JSON.parse(rendererFontPayload().systemFonts) as SystemFontEntry[]), fonts);
});
