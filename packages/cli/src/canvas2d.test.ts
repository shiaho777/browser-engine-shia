/**
 * RFC 0033 — real `<canvas>` 2D: a CanvasKit-backed op-log engine behind the
 * guest `CanvasRenderingContext2D`. Under test: fill/stroke pixels, path
 * rasterization + hit-testing, transforms, save/restore, clipping, gradients,
 * text, ImageData, drawImage, PNG export, bitmap reset semantics, and the
 * element → `canvasBitmaps` → paint-snapshot channel.
 *
 * CanvasKit is warmed once up front — the engine rasterizes lazily and reports
 * `undefined` while the WASM module is cold.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { decodePng } from "@browser-engine/test-harness";
import { loadCanvasKit } from "@browser-engine/backend";
import type { DecodedImage, NodeId } from "@browser-engine/ir";

import { Canvas2DEngine } from "./canvas2d.js";
import { FineSession } from "./fine.js";
import { runScriptsOnSession } from "./event-loop.js";

const PAGE = "https://example.com/app.html";

function session(html = "<!doctype html><title>t</title><canvas id=c></canvas>"): FineSession {
  return new FineSession(html, PAGE);
}

interface Run {
  readonly sandbox: Record<string, unknown>;
  readonly bitmaps: () => ReadonlyMap<NodeId, DecodedImage>;
}

/** Run `src` against a session and expose the canvas-bitmap channel. */
function run(src: string, html?: string, imageSource?: (id: NodeId) => DecodedImage | undefined): Run {
  const r = runScriptsOnSession(session(html), [src], new Map(), {
    ...(imageSource !== undefined ? { canvasImageSource: imageSource } : {}),
  });
  assert.equal(r.error, null);
  return {
    sandbox: r.sandbox as Record<string, unknown>,
    bitmaps: () => r.canvasBitmaps?.() ?? new Map(),
  };
}

/** The single canvas in the test documents is the only engine → first entry. */
function onlyBitmap(bitmaps: ReadonlyMap<NodeId, DecodedImage>): DecodedImage {
  assert.equal(bitmaps.size, 1, "expected exactly one canvas bitmap");
  return [...bitmaps.values()][0]!;
}

function px(img: DecodedImage, x: number, y: number): [number, number, number, number] {
  const i = (y * img.width + x) * 4;
  return [img.pixels[i]!, img.pixels[i + 1]!, img.pixels[i + 2]!, img.pixels[i + 3]!];
}

void test("fillRect rasterizes real pixels; canvasBitmaps carries them by NodeId", async () => {
  await loadCanvasKit();
  const r = run(`const c = document.getElementById("c");
    c.width = 8; c.height = 8;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 4, 4);`);
  const img = onlyBitmap(r.bitmaps());
  assert.equal(img.width, 8);
  assert.equal(img.height, 8);
  assert.deepEqual(px(img, 1, 1), [255, 0, 0, 255]);
  assert.deepEqual(px(img, 6, 6), [0, 0, 0, 0]);
});

void test("getContext('2d') returns the SAME context; non-2d kinds → null", async () => {
  await loadCanvasKit();
  const r = run(`const c = document.getElementById("c");
    __same = c.getContext("2d") === c.getContext("2d");
    __webgl = c.getContext("webgl");
    __other = document.createElement("div").getContext("2d");`);
  assert.equal(r.sandbox["__same"], true);
  assert.equal(r.sandbox["__webgl"], null);
  assert.equal(r.sandbox["__other"], null);
});

void test("path fill + isPointInPath; stroke + isPointInStroke via real Skia geometry", async () => {
  await loadCanvasKit();
  const r = run(`const ctx = document.getElementById("c").getContext("2d");
    ctx.beginPath(); ctx.rect(2, 2, 4, 4);
    __inside = ctx.isPointInPath(4, 4);
    __outside = ctx.isPointInPath(8, 8);
    ctx.fillStyle = "#00ff00"; ctx.fill();
    ctx.beginPath(); ctx.moveTo(0, 9); ctx.lineTo(9, 9); ctx.lineWidth = 3;
    __inStroke = ctx.isPointInStroke(5, 9);
    __outStroke = ctx.isPointInStroke(5, 0);`);
  assert.equal(r.sandbox["__inside"], true);
  assert.equal(r.sandbox["__outside"], false);
  assert.equal(r.sandbox["__inStroke"], true);
  assert.equal(r.sandbox["__outStroke"], false);
  const img = onlyBitmap(r.bitmaps());
  assert.deepEqual(px(img, 4, 4), [0, 255, 0, 255]);
});

void test("transforms + save/restore isolate state correctly", async () => {
  await loadCanvasKit();
  const r = run(`const ctx = document.getElementById("c").getContext("2d");
    ctx.translate(4, 0);
    ctx.fillStyle = "rgb(0,0,255)";
    ctx.fillRect(0, 0, 2, 2);   // lands at x=4..6
    ctx.save();
    ctx.translate(0, 6);
    ctx.fillStyle = "red";
    ctx.fillRect(0, 0, 2, 2);   // lands at (4,6)
    ctx.restore();
    // Post-restore: translation back to (4,0), fillStyle back to blue.
    ctx.fillRect(4, 0, 2, 2);   // lands at (8,0)`);
  const img = onlyBitmap(r.bitmaps());
  assert.deepEqual(px(img, 5, 0), [0, 0, 255, 255]);  // translated blue
  assert.deepEqual(px(img, 5, 7), [255, 0, 0, 255]);  // saved+translated red
  assert.deepEqual(px(img, 9, 0), [0, 0, 255, 255]);  // post-restore, still translated
  assert.deepEqual(px(img, 1, 1), [0, 0, 0, 0]);      // untranslated region empty
});

void test("clip confines subsequent drawing to the clip region", async () => {
  await loadCanvasKit();
  const r = run(`const ctx = document.getElementById("c").getContext("2d");
    ctx.beginPath(); ctx.rect(0, 0, 5, 150); ctx.clip();
    ctx.fillStyle = "black"; ctx.fillRect(0, 0, 300, 150);`);
  const img = onlyBitmap(r.bitmaps());
  assert.deepEqual(px(img, 2, 75), [0, 0, 0, 255]);
  assert.deepEqual(px(img, 10, 75), [0, 0, 0, 0]); // outside the clip
});

void test("linear gradient produces a real color ramp", async () => {
  await loadCanvasKit();
  const r = run(`const ctx = document.getElementById("c").getContext("2d");
    const g = ctx.createLinearGradient(0, 0, 10, 0);
    g.addColorStop(0, "#ff0000"); g.addColorStop(1, "#0000ff");
    ctx.fillStyle = g; ctx.fillRect(0, 0, 10, 4);`);
  const img = onlyBitmap(r.bitmaps());
  const left = px(img, 0, 2);
  const right = px(img, 9, 2);
  assert.ok(left[0] > 200 && left[2] < 60, `left should be red-ish, got ${left.join(",")}`);
  assert.ok(right[2] > 200 && right[0] < 60, `right should be blue-ish, got ${right.join(",")}`);
});

void test("ImageData: get/put round-trips real pixels", async () => {
  await loadCanvasKit();
  const r = run(`const ctx = document.getElementById("c").getContext("2d");
    ctx.fillStyle = "lime"; ctx.fillRect(0, 0, 3, 3);
    const d = ctx.getImageData(0, 0, 3, 3);
    __w = d.width; __a = d.data[3];
    d.data[0] = 255; d.data[1] = 0; d.data[2] = 255; d.data[3] = 255;
    ctx.putImageData(d, 5, 5);`);
  assert.equal(r.sandbox["__w"], 3);
  assert.equal(r.sandbox["__a"], 255);
  const img = onlyBitmap(r.bitmaps());
  assert.deepEqual(px(img, 1, 1), [0, 255, 0, 255]);
  assert.deepEqual(px(img, 5, 5), [255, 0, 255, 255]);
});

void test("fillText rasterizes glyph ink; measureText returns real metrics", async () => {
  await loadCanvasKit();
  const r = run(`const ctx = document.getElementById("c").getContext("2d");
    ctx.font = "20px sans-serif"; ctx.fillStyle = "black";
    ctx.fillText("Hi", 4, 30);
    const m = ctx.measureText("Hi");
    __w = m.width;`);
  assert.ok((r.sandbox["__w"] as number) > 5, "measureText must report a real advance");
  const img = onlyBitmap(r.bitmaps());
  let inked = 0;
  for (let i = 3; i < img.pixels.length; i += 4) if (img.pixels[i]! > 0) inked += 1;
  assert.ok(inked > 8, `glyphs should ink pixels, got ${inked}`);
});

void test("Canvas text metrics share drawing alignment and exclude trailing blank ink", async () => {
  await loadCanvasKit();
  const r = run(String.raw`const ctx = document.getElementById("c").getContext("2d");
    ctx.font = "24px sans-serif";
    ctx.textAlign = "left";
    const left = ctx.measureText("Hgj");
    const trailing = ctx.measureText("Hgj  ");
    const whitespace = ctx.measureText(" ");
    const normalized = ctx.measureText("\u0000H\tH\nH").width === ctx.measureText("H H H").width;
    ctx.textAlign = "center";
    ctx.textBaseline = "top";
    const center = ctx.measureText("Hgj");
    ctx.fillText("Hgj", 90, 30);
    const data = ctx.getImageData(0, 0, 180, 100).data;
    let inkLeft = 180;
    let inkTop = 100;
    for (let i = 0; i < 180 * 100; i += 1) {
      if (data[i * 4 + 3] === 0) continue;
      inkLeft = Math.min(inkLeft, i % 180);
      inkTop = Math.min(inkTop, Math.floor(i / 180));
    }
    let missingText = false;
    try { ctx.measureText(); } catch (error) { missingText = error instanceof TypeError; }
    __checks = [
      trailing.width > left.width && trailing.actualBoundingBoxRight === left.actualBoundingBoxRight,
      whitespace.width > 0 && whitespace.actualBoundingBoxAscent === 0 && whitespace.actualBoundingBoxDescent === 0,
      normalized,
      Math.abs(center.actualBoundingBoxLeft - left.actualBoundingBoxLeft - left.width / 2) < 0.01,
      center.actualBoundingBoxAscent < left.actualBoundingBoxAscent,
      Math.abs(inkLeft - (90 - center.actualBoundingBoxLeft)) <= 2,
      Math.abs(inkTop - (30 - center.actualBoundingBoxAscent)) <= 2,
      missingText,
    ];`);
  assert.deepEqual(Array.from(r.sandbox["__checks"] as boolean[]), Array<boolean>(8).fill(true));
});

void test("Canvas text follows live inherited direction and applies an optional maximum width", async () => {
  await loadCanvasKit();
  const r = run(`const canvas = document.getElementById("c");
    const ctx = canvas.getContext("2d");
    ctx.font = "24px sans-serif";
    const measure = () => ctx.measureText("ABCD");
    const rightAligned = measure();
    canvas.parentElement.setAttribute("dir", "ltr");
    const leftAligned = measure();
    canvas.style.direction = "rtl";
    const cssAligned = measure();
    ctx.textAlign = "center";
    ctx.fillText("ABCD", 100, 40, 28);
    ctx.fillText("ABCD", 200, 40, 0);
    ctx.strokeText("ABCD", 200, 40, Infinity);
    ctx.fillText("ABCD", Infinity, 40);
    __checks = [rightAligned.actualBoundingBoxLeft > 40, leftAligned.actualBoundingBoxLeft < 4,
      cssAligned.actualBoundingBoxLeft === rightAligned.actualBoundingBoxLeft, measure().width > 40];`,
    "<!doctype html><section dir=rtl><canvas id=c width=220 height=60></canvas></section>");
  assert.deepEqual(Array.from(r.sandbox["__checks"] as boolean[]), [true, true, true, true]);
  const bitmap = onlyBitmap(r.bitmaps());
  const columns: number[] = [];
  for (let x = 0; x < bitmap.width; x += 1) {
    for (let y = 0; y < bitmap.height; y += 1) {
      if (px(bitmap, x, y)[3] !== 0) {
        columns.push(x);
        break;
      }
    }
  }
  assert.ok(columns.length > 15);
  assert.ok(columns[0]! >= 84 && columns.at(-1)! <= 115);
});

void test("toDataURL produces a real decodable PNG of the bitmap", async () => {
  await loadCanvasKit();
  const r = run(`const c = document.getElementById("c");
    c.width = 6; c.height = 4;
    const ctx = c.getContext("2d");
    ctx.fillStyle = "#123456"; ctx.fillRect(0, 0, 6, 4);
    __url = c.toDataURL();`);
  const url = r.sandbox["__url"] as string;
  assert.ok(url.startsWith("data:image/png;base64,"));
  const decoded = decodePng(new Uint8Array(Buffer.from(url.slice(22), "base64")));
  assert.equal(decoded.width, 6);
  assert.equal(decoded.height, 4);
  assert.deepEqual([decoded.data[0], decoded.data[1], decoded.data[2]], [0x12, 0x34, 0x56]);
});

void test("setting width/height resets the bitmap AND context state (spec)", async () => {
  await loadCanvasKit();
  const r = run(`const c = document.getElementById("c");
    const ctx = c.getContext("2d");
    ctx.fillStyle = "red"; ctx.fillRect(0, 0, 300, 150);
    ctx.fillStyle = "blue";           // staged: reset must drop this too
    c.width = 10;
    __fs = ctx.fillStyle;             // back to default black
    ctx.fillRect(0, 0, 2, 2);`);
  assert.equal(r.sandbox["__fs"], "#000000");
  const img = onlyBitmap(r.bitmaps());
  assert.equal(img.width, 10);
  assert.deepEqual(px(img, 1, 1), [0, 0, 0, 255]); // default-black post-reset fill
  assert.deepEqual(px(img, 8, 8), [0, 0, 0, 0]);   // old red wiped
});

void test("drawImage(canvas→canvas) blits the peer bitmap; OffscreenCanvas is real", async () => {
  await loadCanvasKit();
  const r = run(`const a = document.getElementById("c");
    a.width = 8; a.height = 8;
    const actx = a.getContext("2d");
    actx.fillStyle = "cyan"; actx.fillRect(0, 0, 4, 4);
    const off = new OffscreenCanvas(8, 8);
    const octx = off.getContext("2d");
    octx.drawImage(a, 0, 0);
    __offW = off.width;`,
    "<!doctype html><title>t</title><canvas id=c></canvas>");
  assert.equal(r.sandbox["__offW"], 8);
  // The OffscreenCanvas isn't a DOM node → not in canvasBitmaps; check the DOM
  // canvas bitmap for the source fill instead.
  const img = onlyBitmap(r.bitmaps());
  assert.deepEqual(px(img, 2, 2), [0, 255, 255, 255]);
});

void test("drawImage(imgEl) resolves through the decoded-image channel", async () => {
  await loadCanvasKit();
  // A 2×2 red DecodedImage standing in for a decoded <img>.
  const src: DecodedImage = {
    width: 2,
    height: 2,
    pixels: new Uint8ClampedArray([255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255]),
  };
  const r = run(
    `const ctx = document.getElementById("c").getContext("2d");
     ctx.drawImage(document.getElementById("im"), 3, 3);`,
    '<!doctype html><title>t</title><canvas id=c></canvas><img id=im src="x.png">',
    () => src,
  );
  const img = onlyBitmap(r.bitmaps());
  assert.deepEqual(px(img, 3, 3), [255, 0, 0, 255]);
  assert.deepEqual(px(img, 0, 0), [0, 0, 0, 0]);
});

void test("drawImage smooths premultiplied colors and samples across a crop edge", async () => {
  await loadCanvasKit();
  const result = run(`
    const source = new OffscreenCanvas(3, 1);
    const input = source.getContext("2d");
    const data = input.createImageData(3, 1);
    data.data.set([255, 0, 0, 64, 0, 0, 255, 255, 255, 0, 0, 64]);
    input.putImageData(data, 0, 0);
    const canvas = document.getElementById("c");
    canvas.width = 4;
    canvas.height = 2;
    const output = canvas.getContext("2d");
    output.drawImage(source, 0, 0, 2, 1, 0, 0, 1, 1);
    output.save();
    output.imageSmoothingEnabled = false;
    output.drawImage(source, 1, 0, 1, 1, 0, 1, 3, 1);
    output.restore();
    output.drawImage(source, 1, 0, 1, 1, 1, 0, 3, 1);
  `);
  const image = onlyBitmap(result.bitmaps());
  const [red, green, blue, alpha] = px(image, 0, 0);
  assert.ok(Math.abs(red - 51) <= 2 && Math.abs(blue - 204) <= 2);
  assert.equal(green, 0);
  assert.ok(Math.abs(alpha - 160) <= 1);
  assert.deepEqual(px(image, 2, 0), [0, 0, 255, 255]);
  assert.ok(px(image, 1, 0)[0] > 0);
  assert.deepEqual(px(image, 1, 0), px(image, 3, 0));
  assert.deepEqual([0, 1, 2].map(x => px(image, x, 1)), [
    [0, 0, 255, 255], [0, 0, 255, 255], [0, 0, 255, 255],
  ]);
});

void test("drawImage and patterns use the source size independently of raster scale and srcset density", async () => {
  await loadCanvasKit();
  const red = [255, 0, 0, 255];
  const blue = [0, 0, 255, 255];
  const row = [...red, ...red, ...blue, ...blue];
  const source: DecodedImage = {
    width: 4,
    height: 4,
    sourceSize: { width: 2, height: 2 },
    intrinsicSize: { width: 1, height: 1 },
    pixels: new Uint8ClampedArray([...row, ...row, ...row, ...row]),
  };
  const result = run(
    `const ctx = document.getElementById("c").getContext("2d");
     const image = document.getElementById("im");
     ctx.imageSmoothingEnabled = false;
     ctx.drawImage(image, 0, 0);
     ctx.drawImage(image, 4, 0, 4, 2);
     ctx.drawImage(image, 1, 0, 1, 2, 8, 0, 1, 2);
     const pattern = ctx.createPattern(image, "repeat");
     ctx.fillStyle = pattern;
     ctx.fillRect(0, 4, 6, 2);
     pattern.setTransform({ a: 2, d: 2, e: 10 });
     ctx.fillStyle = pattern;
     ctx.fillRect(10, 8, 6, 2);`,
    '<!doctype html><canvas id="c"></canvas><img id="im" src="x.svg">',
    () => source,
  );
  const image = onlyBitmap(result.bitmaps());
  assert.deepEqual([px(image, 0, 0), px(image, 1, 0), px(image, 2, 0)], [red, blue, [0, 0, 0, 0]]);
  assert.deepEqual([px(image, 5, 0), px(image, 6, 0), px(image, 8, 0)], [red, blue, blue]);
  assert.deepEqual([px(image, 0, 4), px(image, 1, 4), px(image, 2, 4)], [red, blue, red]);
  assert.deepEqual([px(image, 11, 8), px(image, 12, 8), px(image, 14, 8)], [red, blue, red]);
});

void test("Path2D records an independent path usable by fill/stroke", async () => {
  await loadCanvasKit();
  const r = run(`const p = new Path2D();
    p.rect(1, 1, 3, 3);
    const ctx = document.getElementById("c").getContext("2d");
    ctx.fillStyle = "magenta"; ctx.fill(p);`);
  const img = onlyBitmap(r.bitmaps());
  assert.deepEqual(px(img, 2, 2), [255, 0, 255, 255]);
  assert.deepEqual(px(img, 8, 8), [0, 0, 0, 0]);
});

void test("canvas taint: a cross-origin image blocks getImageData/toDataURL", async () => {
  await loadCanvasKit();
  const src: DecodedImage = {
    width: 2,
    height: 2,
    pixels: new Uint8ClampedArray(16).fill(255),
  };
  const r = run(
    `const c = document.getElementById("c");
     const ctx = c.getContext("2d");
     ctx.drawImage(document.getElementById("im"), 0, 0);
     try { ctx.getImageData(0, 0, 1, 1); __get = "ok"; } catch (e) { __get = e.name; }
     try { c.toDataURL(); __url = "ok"; } catch (e) { __url = e.name; }`,
    '<!doctype html><title>t</title><canvas id=c></canvas><img id=im src="https://cdn.other/x.png">',
    () => src,
  );
  assert.equal(r.sandbox["__get"], "SecurityError");
  assert.equal(r.sandbox["__url"], "SecurityError");
});

void test("canvas taint: the same-origin image stays readable", async () => {
  await loadCanvasKit();
  const src: DecodedImage = {
    width: 2,
    height: 2,
    pixels: new Uint8ClampedArray(16).fill(255),
  };
  const r = run(
    `const c = document.getElementById("c");
     const ctx = c.getContext("2d");
     ctx.drawImage(document.getElementById("im"), 0, 0);
     try { ctx.getImageData(0, 0, 1, 1); __get = "ok"; } catch (e) { __get = e.name; }
     try { c.toDataURL(); __url = "ok"; } catch (e) { __url = e.name; }`,
    '<!doctype html><title>t</title><canvas id=c></canvas><img id=im src="/x.png">',
    () => src,
  );
  assert.equal(r.sandbox["__get"], "ok");
  assert.equal(r.sandbox["__url"], "ok");
});

void test("canvas encodes JPEG and WebP (falling back to PNG when cold)", async () => {
  await loadCanvasKit();
  const { decode: decodeJpeg } = await import("jpeg-js");
  const r = run(
    `const c = document.getElementById("c");
     c.width = 8; c.height = 8;
     const ctx = c.getContext("2d");
     ctx.fillStyle = "red"; ctx.fillRect(0, 0, 8, 8);
     __jpeg = c.toDataURL("image/jpeg", 0.8);
     __webp = c.toDataURL("image/webp", 0.8);
     c.toBlob((b) => { __blobType = b.type; __blobSize = b.size; }, "image/jpeg", 0.8);`,
    "<!doctype html><title>t</title><canvas id=c></canvas>",
  );
  const jpeg = r.sandbox["__jpeg"] as string;
  assert.match(jpeg, /^data:image\/jpeg;base64,/);
  const decoded = decodeJpeg(Buffer.from(jpeg.slice("data:image/jpeg;base64,".length), "base64"));
  assert.equal(decoded.width, 8);
  const [rr, gg, bb] = [decoded.data[0], decoded.data[1], decoded.data[2]];
  assert.ok(rr! > 200 && gg! < 80 && bb! < 80, "JPEG keeps the red fill");
  // WebP is encoded when CanvasKit supports it; a cold build falls back to PNG.
  assert.match(r.sandbox["__webp"] as string, /^data:image\/(webp|png);base64,/);
  assert.equal(r.sandbox["__blobType"], "image/jpeg");
  assert.ok(Number(r.sandbox["__blobSize"]) > 0);
});

void test("ImageBitmap: createImageBitmap copies canvas pixels and drawImage uses them", async () => {
  await loadCanvasKit();
  const r = run(
    `const src = document.getElementById("c");
     src.width = 4; src.height = 4;
     const sctx = src.getContext("2d");
     sctx.fillStyle = "red"; sctx.fillRect(0, 0, 4, 4);
     globalThis.__bmp = null;
     createImageBitmap(src).then((bmp) => {
       __bmp = { w: bmp.width, h: bmp.height, is: bmp instanceof ImageBitmap };
       const dst = document.getElementById("d");
       dst.width = 4; dst.height = 4;
       dst.getContext("2d").drawImage(bmp, 0, 0);
       bmp.close();
     });`,
    '<!doctype html><title>t</title><canvas id=c></canvas><canvas id=d></canvas>',
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  const info = r.sandbox["__bmp"] as { w: number; h: number; is: boolean };
  assert.equal(info.w, 4);
  assert.equal(info.h, 4);
  assert.equal(info.is, true);
  const bitmaps = [...r.bitmaps().values()];
  assert.equal(bitmaps.length, 2);
  // The destination is the second canvas in document order.
  assert.deepEqual(px(bitmaps[1]!, 1, 1), [255, 0, 0, 255]);
});

void test("OffscreenCanvas.transferToImageBitmap consumes the bitmap", async () => {
  await loadCanvasKit();
  const r = run(
    `const off = new OffscreenCanvas(2, 2);
     const octx = off.getContext("2d");
     octx.fillStyle = "blue"; octx.fillRect(0, 0, 2, 2);
     const bmp = off.transferToImageBitmap();
     __bmp = { w: bmp.width, h: bmp.height, is: bmp instanceof ImageBitmap };
     const dst = document.getElementById("c");
     dst.width = 2; dst.height = 2;
     dst.getContext("2d").drawImage(bmp, 0, 0);`,
    '<!doctype html><title>t</title><canvas id=c></canvas>',
  );
  const info = r.sandbox["__bmp"] as { w: number; h: number; is: boolean };
  assert.equal(info.w, 2);
  assert.equal(info.h, 2);
  assert.equal(info.is, true);
  const img = onlyBitmap(r.bitmaps());
  assert.deepEqual(px(img, 1, 1), [0, 0, 255, 255]);
});

void test("createImageBitmap refuses a cross-origin image", async () => {
  await loadCanvasKit();
  const r = run(
    `globalThis.__err = "pending";
     createImageBitmap(document.getElementById("im")).then(
       () => { __err = null; },
       (e) => { __err = e.name; },
     );`,
    '<!doctype html><title>t</title><img id=im src="https://cdn.other/x.png">',
    () => ({ width: 2, height: 2, pixels: new Uint8ClampedArray(16).fill(255) }),
  );
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(r.sandbox["__err"], "SecurityError");
});

void test("ctx.filter blur softens the drawn edge", async () => {
  await loadCanvasKit();
  const r = run(`const c = document.getElementById("c");
    c.width = 24; c.height = 24;
    const ctx = c.getContext("2d");
    ctx.filter = "blur(6px)";
    __filter = ctx.filter;
    ctx.fillStyle = "red";
    ctx.fillRect(8, 8, 8, 8);`);
  assert.equal(r.sandbox["__filter"], "blur(6px)");
  const img = onlyBitmap(r.bitmaps());
  // A hard 8..15 rect would leave x=6 transparent; the blur spreads ink there.
  const soft = px(img, 6, 12);
  assert.ok(soft[3] > 0 && soft[3] < 255, `expected a soft edge, got ${soft.join(",")}`);
  const centre = px(img, 12, 12);
  assert.ok(centre[0] > 150 && centre[3] > 150, "the centre stays opaque red");
});

void test("ctx.direction rtl places start-aligned text to the left of the origin", async () => {
  await loadCanvasKit();
  const scanRight = (direction: string): number => {
    const r = run(`const c = document.getElementById("c");
      c.width = 80; c.height = 24;
      const ctx = c.getContext("2d");
      ctx.font = "16px sans-serif";
      ctx.textAlign = "start";
      ctx.direction = "${direction}";
      ctx.fillStyle = "black";
      ctx.fillText("AB", 40, 18);`);
    const img = onlyBitmap(r.bitmaps());
    let rightmost = -1;
    for (let x = 0; x < 80; x += 1) {
      for (let y = 0; y < 24; y += 1) {
        if (px(img, x, y)[3] > 0) rightmost = Math.max(rightmost, x);
      }
    }
    return rightmost;
  };
  assert.ok(scanRight("ltr") > 42, "ltr start-aligned text extends right");
  assert.ok(scanRight("rtl") <= 41, "rtl start-aligned text stays left of the origin");
});

void test("drawImage(video) blits the media engine's current frame", async () => {
  await loadCanvasKit();
  const frame: DecodedImage = {
    width: 2,
    height: 2,
    pixels: new Uint8ClampedArray([0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255, 0, 0, 255, 255]),
  };
  const r = run(
    `const c = document.getElementById("c");
     c.width = 4; c.height = 4;
     c.getContext("2d").drawImage(document.getElementById("v"), 0, 0);`,
    '<!doctype html><title>t</title><canvas id=c></canvas><video id=v></video>',
    () => frame,
  );
  const img = onlyBitmap(r.bitmaps());
  assert.deepEqual(px(img, 0, 0), [0, 0, 255, 255]);
  assert.deepEqual(px(img, 1, 1), [0, 0, 255, 255]);
});

void test("nearest-neighbor minification selects the forward pixel at an exact source boundary", async () => {
  await loadCanvasKit();
  const result = run(`
    const source = document.createElement('canvas');
    source.width = 4; source.height = 1;
    const original = source.getContext('2d');
    const pixels = original.createImageData(4, 1);
    pixels.data.set([255,0,0,255, 0,255,0,255, 0,0,255,255, 255,255,0,255]);
    original.putImageData(pixels, 0, 0);
    const canvas = document.getElementById('c');
    canvas.width = 2; canvas.height = 1;
    const ctx = canvas.getContext('2d');
    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(source, 0, 0, 2, 1);
    globalThis.boundary = Array.from(ctx.getImageData(0, 0, 2, 1).data);
  `);
  assert.deepEqual(Array.from(result.sandbox["boundary"] as number[]), [0,255,0,255,255,255,0,255]);
});

void test("long canvas recordings compact without changing blended pixels and reset on full clear", async t => {
  await loadCanvasKit();
  const compacted = new Canvas2DEngine(160, 100);
  const reference = new Canvas2DEngine(160, 100);
  const draw = (engine: Canvas2DEngine, i: number) => {
    engine.setPaint("fill", i % 2 ? "rgba(210,30,50,0.37)" : "rgba(12,212,64,0.2)");
    engine.fillRect(i * 13 % 160, i * 29 % 100, 7, 9);
  };
  for (let i = 0; i < 4096; i++) {
    draw(compacted, i);
    draw(reference, i);
    if ((i + 1) % 256 === 0) compacted.rasterize();
  }
  t.diagnostic(`retained ${compacted.retainedOperations} of ${reference.retainedOperations} operations`);
  assert.equal(compacted.retainedOperations, 1);
  assert.equal(Buffer.compare(Buffer.from(compacted.rasterize()!.pixels), Buffer.from(reference.rasterize()!.pixels)), 0);
  compacted.clearRect(0, 0, 160, 100);
  assert.equal(compacted.retainedOperations, 0);
  assert.ok(compacted.rasterize()!.pixels.every(channel => channel === 0));
});

void test("opaque canvas repaints discard covered draws while preserving earlier pixels and clipped edges", () => {
  const engine = new Canvas2DEngine(6, 4);
  engine.setPaint("fill", "#112233");
  engine.fillRect(0, 0, 6, 4);
  const first = engine.rasterize()!;
  engine.setPaint("fill", "#334455");
  engine.fillRect(2, 2, -5, -4);
  const next = engine.rasterize()!;
  assert.deepEqual(Array.from(first.pixels.slice(0, 4)), [17, 34, 51, 255]);
  assert.deepEqual(Array.from(next.pixels.slice(0, 4)), [51, 68, 85, 255]);
  assert.deepEqual(next.pixels.slice(8, 12), first.pixels.slice(8, 12));
  engine.fillRect(-1, -1, 7, 5);
  assert.equal(engine.retainedOperations, 1);
  engine.setPaint("fill", "rgba(255,0,0,0.5)");
  engine.fillRect(0, 0, 6, 4);
  assert.equal(engine.retainedOperations, 2);
});

void test("repeated opaque tile updates keep the last pixels without growing the recording", () => {
  const surface = new Canvas2DEngine(8, 4);
  surface.setPaint("fill", "#223344");
  surface.fillRect(0, 0, 8, 4);
  for (let i = 0; i < 2048; i++) {
    surface.setPaint("fill", i % 2 ? "#00ff00" : "#ff0000");
    surface.fillRect(i % 2 * 4, 0, 4, 2);
  }
  assert.equal(surface.retainedOperations, 3);
  const pixels = surface.rasterize()!.pixels;
  assert.deepEqual([...pixels.slice(0, 4)], [255, 0, 0, 255]);
  assert.deepEqual([...pixels.slice(16, 20)], [0, 255, 0, 255]);
  assert.deepEqual([...pixels.slice(-4)], [34, 51, 68, 255]);
});

void test("hidden solid canvases discard display-list pixels and replay immutable snapshots", () => {
  const canvas = new Canvas2DEngine(960, 420);
  canvas.setPaint("fill", "#0a64b4");
  canvas.fillRect(0, 0, 960, 420);
  const frame = canvas.rasterize()!;
  const pixels = frame.pixels;
  assert.equal(frame.pixels, pixels);
  canvas.releaseCachedRaster();
  assert.equal(canvas.rasterize(), frame);
  canvas.resize(10, 10);
  canvas.setPaint("fill", "#ff0000");
  canvas.fillRect(0, 0, 10, 10);
  assert.notEqual(frame.pixels, pixels);
  assert.deepEqual(frame.pixels, pixels);
  assert.deepEqual(Array.from(canvas.rasterize()!.pixels.slice(0, 4)), [255, 0, 0, 255]);
});

void test("recording a lazy canvas as an image does not force pixel allocation", () => {
  const target = new Canvas2DEngine(100, 100);
  target.drawImage({
    width: 100, height: 100, solidColor: { r: 255, g: 0, b: 0, a: 1 },
    get pixels(): Uint8ClampedArray { throw new Error("unexpected raster read"); },
  }, 0, 0, 100, 100, 0, 0, 100, 100);
  assert.equal(target.retainedOperations, 1);
});
