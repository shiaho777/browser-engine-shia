/**
 * RFC 0039: retained-surface partial repaint — a damaged display list renders
 * into the PREVIOUS frame's pixel buffer, restricted to the damage rect, and
 * produces byte-identical output to a full render of the new list.
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { DisplayList, PaintCmd, Rect } from "@browser-engine/ir";
import { diffCommands, px } from "@browser-engine/ir";
import type { GlyphRasterSource } from "@browser-engine/font";

import { renderDisplayListOnGpu } from "./gpu-render.js";
import { ScreenshotBackend } from "./screenshot.js";
import { createSurface } from "./surface.js";
import { createSkiaBackend } from "./skia.js";

function displayList(commands: readonly PaintCmd[]): DisplayList {
  return Object.freeze({ commands: Object.freeze([...commands]) }) as unknown as DisplayList;
}
function rect(x: number, y: number, w: number, h: number): Rect {
  return { x: px(x), y: px(y), width: px(w), height: px(h) };
}
const RED = { r: 255, g: 0, b: 0, a: 1 };
const GREEN = { r: 0, g: 200, b: 0, a: 1 };
const BLUE = { r: 0, g: 0, b: 255, a: 1 };

function pixelsEqual(a: Uint8ClampedArray, b: Uint8ClampedArray): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

void test("image and tile filter changes repair precisely with transparent texels", async () => {
  const src = { width: 2, height: 1, pixels: new Uint8ClampedArray([255, 0, 0, 255, 0, 255, 0, 0]) };
  const bounds = rect(0, 0, 40, 18);
  const area = rect(1, 2, 20, 5);
  const before = displayList([
    { op: "image", rect: rect(1, 10, 10, 5), src, sampling: "nearest" },
    { op: "tile", area, origin: { x: area.x, y: area.y }, tile: { width: px(10), height: px(5) },
      step: { x: px(10), y: px(5) }, src, repeatX: true, repeatY: false, sampling: "nearest" },
  ]);
  const after = displayList(before.commands.map((cmd) =>
    cmd.op === "image" || cmd.op === "tile" ? { ...cmd, sampling: "linear" } : cmd));
  const damage = diffCommands(before.commands, after.commands, bounds).damage;
  assert.ok(damage !== null);
  const gpu = renderDisplayListOnGpu(after, 40, 18);
  for (const pixelRatio of [1, 2]) {
    const retained = renderDisplayListOnGpu(before, 40, 18, undefined, { pixelRatio });
    const repaired = renderDisplayListOnGpu(after, 40, 18, undefined, { pixelRatio, damage, into: retained.pixels });
    const full = renderDisplayListOnGpu(after, 40, 18, undefined, { pixelRatio });
    assert.equal(repaired.pixels, retained.pixels);
    assert.deepEqual(repaired.pixels, full.pixels);
  }
  const software = createSurface(40, 18);
  const skia = createSurface(40, 18);
  new ScreenshotBackend().render(after, software);
  (await createSkiaBackend()).render(after, skia);
  assert.deepEqual(software.pixels, gpu.pixels);
  for (const [x, y] of [[5, 4], [15, 4], [5, 12]] as const) {
    const offset = (y * gpu.width + x) * 4;
    const expected = [255, 102, 102, 255];
    assert.deepEqual([...gpu.pixels.subarray(offset, offset + 4)], expected);
    assert.ok(expected.every((channel, i) => Math.abs(channel - skia.pixels[offset + i]!) <= 1));
  }
});

void test("software and GPU paint the same rotated glyph ink in both directions", () => {
  const rasterSource: GlyphRasterSource = {
    ascentEm: 0.75,
    raster: () => ({ width: 2, height: 3, left: 0, top: 3,
      coverage: Float64Array.from([1, 0, 1, 0, 1, 1]) }),
  };
  const list = displayList([{
    op: "text",
    at: { x: px(0), y: px(0) },
    fill: BLUE,
    fontSize: px(8),
    glyphs: [
      { glyphId: 1, faceIndex: 0, advance: px(5), offset: { x: px(4), y: px(5) }, rotation: 90 },
      { glyphId: 1, faceIndex: 0, advance: px(5), offset: { x: px(10), y: px(12) }, rotation: -90 },
    ],
  }]);
  const software = createSurface(24, 24);
  new ScreenshotBackend({ rasterSource }).render(list, software);
  const gpu = renderDisplayListOnGpu(list, 24, 24, rasterSource);
  assert.ok(pixelsEqual(software.pixels, gpu.pixels));
  const ink: string[] = [];
  for (let y = 0; y < 24; y += 1) {
    for (let x = 0; x < 24; x += 1) {
      if (gpu.pixels[(y * 24 + x) * 4] === 0) ink.push(`${x},${y}`);
    }
  }
  assert.deepEqual(ink, ["6,5", "7,5", "8,5", "6,6", "15,15", "13,16", "14,16", "15,16"]);
});

void test("changed rect repaints into the retained buffer — identical to a full render", () => {
  const w = 64;
  const h = 40;
  const prevList = displayList([
    { op: "rect", rect: rect(0, 0, 64, 8), fill: GREEN },
    { op: "rect", rect: rect(10, 12, 20, 10), fill: BLUE },
    { op: "rect", rect: rect(0, 32, 64, 8), fill: GREEN },
  ]);
  const first = renderDisplayListOnGpu(prevList, w, h);
  const nextList = displayList([
    { op: "rect", rect: rect(0, 0, 64, 8), fill: GREEN },
    { op: "rect", rect: rect(10, 12, 20, 10), fill: RED }, // colour change only
    { op: "rect", rect: rect(0, 32, 64, 8), fill: GREEN },
  ]);
  const partial = renderDisplayListOnGpu(nextList, w, h, undefined, {
    damage: rect(10, 12, 20, 10),
    into: first.pixels,
  });
  assert.ok(partial.pixels === first.pixels, "repairs in place, same buffer");
  const fresh = renderDisplayListOnGpu(nextList, w, h);
  assert.ok(pixelsEqual(partial.pixels, fresh.pixels), "partial == full render");
});

void test("a REMOVED rect clears its old bounds inside the damage rect", () => {
  const w = 32;
  const h = 32;
  const prevList = displayList([{ op: "rect", rect: rect(4, 4, 16, 16), fill: BLUE }]);
  const first = renderDisplayListOnGpu(prevList, w, h);
  const nextList = displayList([]);
  const partial = renderDisplayListOnGpu(nextList, w, h, undefined, {
    damage: rect(4, 4, 16, 16),
    into: first.pixels,
  });
  const fresh = renderDisplayListOnGpu(nextList, w, h);
  assert.ok(pixelsEqual(partial.pixels, fresh.pixels), "vanished content clears to background");
});

void test("an opacity layer's composite is scissored — partial == full", () => {
  const w = 48;
  const h = 48;
  const layer = (inner: PaintCmd): PaintCmd[] => [
    { op: "push-layer", opacity: 0.5, transform: [1, 0, 0, 1, 0, 0] },
    inner,
    { op: "pop-layer" },
  ];
  const prevList = displayList([
    ...layer({ op: "rect", rect: rect(8, 8, 16, 16), fill: BLUE }),
    { op: "rect", rect: rect(30, 30, 10, 10), fill: GREEN },
  ]);
  const first = renderDisplayListOnGpu(prevList, w, h);
  const nextList = displayList([
    ...layer({ op: "rect", rect: rect(8, 8, 16, 16), fill: RED }),
    { op: "rect", rect: rect(30, 30, 10, 10), fill: GREEN },
  ]);
  const partial = renderDisplayListOnGpu(nextList, w, h, undefined, {
    damage: rect(8, 8, 16, 16),
    into: first.pixels,
  });
  const fresh = renderDisplayListOnGpu(nextList, w, h);
  assert.ok(pixelsEqual(partial.pixels, fresh.pixels), "layer content repairs inside damage");
});

void test("a transformed layer DROPS the damage hint — full render, still correct", () => {
  const w = 48;
  const h = 48;
  const rotate: PaintCmd = {
    op: "push-layer",
    opacity: 0.9,
    transform: [0, -1, 1, 0, 20, 0],
  };
  const prevList = displayList([rotate, { op: "rect", rect: rect(4, 4, 8, 8), fill: BLUE }, { op: "pop-layer" }]);
  const first = renderDisplayListOnGpu(prevList, w, h);
  const nextList = displayList([rotate, { op: "rect", rect: rect(4, 4, 8, 8), fill: GREEN }, { op: "pop-layer" }]);
  // Damage is a lie here (transformed output lands outside it) — the executor
  // must refuse the hint and repaint the full frame into the retained buffer.
  const partial = renderDisplayListOnGpu(nextList, w, h, undefined, {
    damage: rect(4, 4, 8, 8),
    into: first.pixels,
  });
  const fresh = renderDisplayListOnGpu(nextList, w, h);
  assert.ok(pixelsEqual(partial.pixels, fresh.pixels), "transform layers force a full render");
});

void test("the damage scissor never writes outside its rect", () => {
  const w = 32;
  const h = 32;
  const list = displayList([{ op: "rect", rect: rect(0, 0, 32, 32), fill: BLUE }]);
  const junk = new Uint8ClampedArray(w * h * 4).fill(7);
  renderDisplayListOnGpu(list, w, h, undefined, { damage: rect(4, 4, 8, 8), into: junk });
  let outsideChanged = 0;
  for (let y = 0; y < h; y += 1) {
    for (let x = 0; x < w; x += 1) {
      if (x >= 4 && x < 12 && y >= 4 && y < 12) continue;
      if (junk[(y * w + x) * 4] !== 7) outsideChanged += 1;
    }
  }
  assert.equal(outsideChanged, 0, "no pixel outside the damage rect was touched");
});

void test("no `into` buffer with a damage hint → clean full render", () => {
  const list = displayList([{ op: "rect", rect: rect(2, 2, 8, 8), fill: RED }]);
  const s = renderDisplayListOnGpu(list, 24, 24, undefined, { damage: rect(2, 2, 8, 8) });
  const fresh = renderDisplayListOnGpu(list, 24, 24);
  assert.ok(pixelsEqual(s.pixels, fresh.pixels));
});

void test("an UNCHANGED transformed layer is reused and keeps the damage hint", () => {
  const w = 64;
  const h = 48;
  const layer = [
    { op: "push-layer", opacity: 1, transform: [1, 0, 0, 1, 6, 2] } as PaintCmd,
    { op: "rect", rect: rect(4, 4, 16, 12), fill: BLUE } as PaintCmd,
    { op: "pop-layer" } as PaintCmd,
  ];
  const prevList = displayList([
    ...layer,
    { op: "rect", rect: rect(40, 30, 12, 10), fill: RED },
  ]);
  const first = renderDisplayListOnGpu(prevList, w, h);
  assert.ok(first.layers?.[0] != null, "transformed layer retained");

  const nextList = displayList([
    ...layer,
    { op: "rect", rect: rect(40, 30, 12, 10), fill: GREEN },
  ]);
  const partial = renderDisplayListOnGpu(nextList, w, h, undefined, {
    damage: rect(40, 30, 12, 10),
    into: first.pixels,
    reuseLayers: [true],
    layerSurfaces: first.layers ?? [],
  });
  assert.ok(partial.pixels === first.pixels, "damage kept — repaired in place");
  const fresh = renderDisplayListOnGpu(nextList, w, h);
  assert.ok(pixelsEqual(partial.pixels, fresh.pixels), "reused layer == full render");
  assert.ok(partial.layers?.[0] != null, "reused layer carried into the next frame");
});

void test("a CHANGED transformed layer falls back to a full render", () => {
  const w = 64;
  const h = 48;
  const prevList = displayList([
    { op: "push-layer", opacity: 1, transform: [1, 0, 0, 1, 6, 2] },
    { op: "rect", rect: rect(4, 4, 16, 12), fill: BLUE },
    { op: "pop-layer" },
    { op: "rect", rect: rect(40, 30, 12, 10), fill: RED },
  ]);
  const first = renderDisplayListOnGpu(prevList, w, h);
  const nextList = displayList([
    { op: "push-layer", opacity: 1, transform: [1, 0, 0, 1, 6, 2] },
    { op: "rect", rect: rect(4, 4, 16, 12), fill: GREEN }, // layer content changed
    { op: "pop-layer" },
    { op: "rect", rect: rect(40, 30, 12, 10), fill: RED },
  ]);
  const partial = renderDisplayListOnGpu(nextList, w, h, undefined, {
    damage: rect(4, 4, 16, 12),
    into: first.pixels,
    reuseLayers: [false],
    layerSurfaces: first.layers ?? [],
  });
  const fresh = renderDisplayListOnGpu(nextList, w, h);
  assert.ok(pixelsEqual(partial.pixels, fresh.pixels), "changed layer still correct");
  assert.notEqual(partial.pixels, first.pixels, "damage hint dropped for the changed layer");
});

void test("large image reductions include edge texels without bleeding invisible colors", async () => {
  const src = { width: 5, height: 1, pixels: new Uint8ClampedArray([
    255, 0, 0, 255, 0, 255, 0, 0, 0, 255, 0, 0, 0, 255, 0, 0, 255, 0, 0, 255,
  ]) };
  const list = displayList([
    { op: "rect", rect: rect(0, 0, 2, 1), fill: BLUE },
    { op: "image", rect: rect(0, 0, 1, 1), src, sampling: "linear" },
    { op: "image", rect: rect(1, 0, 1, 1), src, sampling: "nearest" },
  ]);
  const gpu = renderDisplayListOnGpu(list, 2, 1);
  const software = createSurface(2, 1);
  const skia = createSurface(2, 1);
  new ScreenshotBackend().render(list, software);
  (await createSkiaBackend()).render(list, skia);
  assert.deepEqual([...gpu.pixels], [102, 0, 153, 255, 0, 0, 255, 255]);
  assert.deepEqual(software.pixels, gpu.pixels);
  assert.deepEqual(skia.pixels, gpu.pixels);
});
