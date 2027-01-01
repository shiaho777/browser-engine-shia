/**
 * Cold-CanvasKit degradation: a fresh Canvas2DEngine must report its real
 * dimensions with transparent pixels even before the WASM module settles, so
 * paint/getImageData/toDataURL never see `undefined` or a 1×1 fallback.
 *
 * Kept in its own test file (process-isolated) so earlier warm-up calls in
 * other files cannot mask the cold path.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { decodePng } from "@browser-engine/test-harness";

import { Canvas2DEngine } from "./canvas2d.js";
import { runScriptsOnSessionReal } from "./event-loop.js";
import { FineSession } from "./fine.js";

void test("real page scripts wait for CanvasKit before their first synchronous read", async () => {
  const engine = new Canvas2DEngine(8, 6);
  const img = engine.rasterize();
  assert.ok(img !== undefined);
  assert.equal(img.width, 8);
  assert.equal(img.height, 6);
  assert.equal(img.pixels.length, 8 * 6 * 4);
  assert.ok(img.pixels.every((b) => b === 0), "cold pixels are transparent");

  const png = engine.toPngBytes();
  assert.ok(png !== undefined);
  const decoded = decodePng(png);
  assert.equal(decoded.width, 8);
  assert.equal(decoded.height, 6);
  assert.equal(decoded.data[3], 0, "the encoded PNG is transparent");

  const page = await runScriptsOnSessionReal(new FineSession('<!doctype html><canvas id="out"></canvas>'), [
    `const pen = document.getElementById("out").getContext("2d");
     pen.fillStyle = "red";
     pen.fillRect(0, 0, 1, 1);
     window.firstPixel = Array.from(pen.getImageData(0, 0, 1, 1).data).join(",");`,
  ]);
  assert.equal(page.error, null);
  assert.equal(page.sandbox?.["firstPixel"], "255,0,0,255");
});
