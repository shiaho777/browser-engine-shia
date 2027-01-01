import assert from "node:assert/strict";
import { test } from "node:test";
import { canvasKitIfReady, decodeImageBytes, loadCanvasKit } from "@browser-engine/backend";
import { runScriptsOnSessionReal } from "./event-loop.js";
import { FineSession } from "./fine.js";

void test("a live renderer loads Skia only on the first draw requiring it, including synchronous readback", async () => {
  const draw = (script: string) => runScriptsOnSessionReal(new FineSession('<!doctype html><canvas width="12" height="12"></canvas>'), [
    'const pen = document.querySelector("canvas").getContext("2d");' + script,
  ], undefined, { deferCanvasKit: true });
  const solid = await draw('pen.fillStyle = "red"; pen.fillRect(0,0,12,12); window.pixel = String(pen.getImageData(3,3,1,1).data);');
  assert.equal(solid.error, null);
  assert.equal(solid.sandbox?.["pixel"], "255,0,0,255");
  assert.equal(canvasKitIfReady(), undefined);
  const path = await draw(`
    pen.fillStyle = "blue";
    pen.beginPath();
    pen.arc(6,6,4,0,Math.PI*2);
    pen.fill();
    window.pixel = String(pen.getImageData(6,6,1,1).data);
    window.inside = pen.isPointInPath(6,6);
    window.data = pen.canvas.toDataURL("image/webp");
    pen.beginPath();
    pen.ellipse(6,6,5,1,Math.PI/4,0,-Math.PI*3,true);
    window.checks = [pen.isPointInPath(8,8), pen.isPointInPath(8,4)].join(",");
  `);
  assert.equal(path.error, null);
  assert.equal(path.sandbox?.["pixel"], "0,0,255,255");
  assert.equal(path.sandbox?.["inside"], true);
  assert.equal(path.sandbox?.["checks"], "true,false");
  const url = String(path.sandbox?.["data"]);
  assert.match(url, /^data:image\/webp;base64,/);
  const decoded = decodeImageBytes(Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
  assert.equal(decoded?.width, 12);
  assert.equal(decoded?.pixels[4 * 78 + 3], 255);
  const kit = canvasKitIfReady();
  assert.ok(kit);
  assert.equal(await loadCanvasKit(), kit);
});

void test("unbound canvas preserves size, Blob identity, asynchronous delivery and zero-size results", async () => {
  const result = await runScriptsOnSessionReal(new FineSession('<canvas width="7" height="5"></canvas>'), [`
    const canvas = document.querySelector("canvas");
    window.blank = canvas.toDataURL();
    let sync = true;
    canvas.toBlob(blob => { window.saved = !sync && blob instanceof Blob && blob.type === "image/webp" && blob.size > 0; }, "image/webp");
    sync = false;
    canvas.width = 0;
    window.empty = canvas.toDataURL();
    canvas.toBlob(blob => { window.none = blob === null; });
  `]);
  assert.equal(result.error, null);
  const data = Buffer.from(String(result.sandbox?.["blank"]).split(",")[1]!, "base64");
  assert.deepEqual([data.readUInt32BE(16), data.readUInt32BE(20)], [7, 5]);
  assert.equal(result.sandbox?.["saved"], true);
  assert.equal(result.sandbox?.["empty"], "data:,");
  assert.equal(result.sandbox?.["none"], true);
});
