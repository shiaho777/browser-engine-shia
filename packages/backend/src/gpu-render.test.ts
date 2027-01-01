/**
 * Differential test: the GPU compositor ({@link renderDisplayListOnGpu}) renders
 * the WHOLE paint DisplayList — rects, borders, text (coverage), clips, and
 * opacity layers — and its output matches the CPU {@link ScreenshotBackend}
 * reference oracle pixel-for-pixel (within a tiny tolerance for independent
 * rounding). This is how "everything goes through GPU" stays honest: the CPU
 * path is the correctness oracle, the GPU path is the renderer.
 *
 * Built by `tsc` then run with: `node --test packages/backend/dist/*.test.js`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { Color, DisplayList, PaintCmd, Rect } from "@browser-engine/ir";
import { px } from "@browser-engine/ir";
import { builtinFont } from "@browser-engine/font";

import { ScreenshotBackend } from "./screenshot.js";
import { createSurface, type Surface } from "./surface.js";
import { paintCmdRasterBounds, renderDisplayListOnGpu } from "./gpu-render.js";

/** The REAL glyph id of `cp` in the default face table (`[builtinFont]`, faceIndex 0). */
function gidOf(cp: number): number {
  return builtinFont().glyphIdForCodePoint(cp);
}

function displayList(commands: readonly PaintCmd[]): DisplayList {
  return Object.freeze({ commands: Object.freeze([...commands]) }) as unknown as DisplayList;
}
function rect(x: number, y: number, w: number, h: number): Rect {
  return { x: px(x), y: px(y), width: px(w), height: px(h) };
}
const RED: Color = { r: 255, g: 0, b: 0, a: 1 };
const BLUE: Color = { r: 0, g: 0, b: 255, a: 1 };
const BLACK: Color = { r: 0, g: 0, b: 0, a: 1 };

/** Count pixels differing by more than `tol` per channel between two surfaces. */
function diffCount(a: Surface, gpu: { pixels: Uint8ClampedArray }, tol: number): number {
  let diff = 0;
  for (let i = 0; i < a.pixels.length; i += 4) {
    for (let k = 0; k < 3; k += 1) {
      if (Math.abs((a.pixels[i + k] as number) - (gpu.pixels[i + k] as number)) > tol) {
        diff += 1;
        break;
      }
    }
  }
  return diff;
}

function cpu(list: DisplayList, w: number, h: number): Surface {
  const s = createSurface(w, h);
  new ScreenshotBackend().render(list, s);
  return s;
}

void test("a repeated gradient in a translated layer preserves phase and clipping", () => {
  const list = displayList([
    { op: "push-layer", opacity: 1, transform: [1, 0, 0, 1, 17, 9] },
    {
      op: "linear-gradient",
      rect: rect(4, 2, 8, 12),
      angle: 90,
      stops: [{ offset: 0, color: RED }, { offset: 1, color: BLUE }],
      pattern: { area: rect(0, 2, 23, 12), repeatX: true, repeatY: false, step: { x: px(11), y: px(12) } },
    },
    { op: "pop-layer" },
  ]);
  const gpu = renderDisplayListOnGpu(list, 48, 30);
  assert.equal(diffCount(cpu(list, 48, 30), gpu, 1), 0);
  const at = (x: number, y: number): number[] => [...gpu.pixels.slice((y * 48 + x) * 4, (y * 48 + x) * 4 + 4)];
  assert.deepEqual(at(21, 12), at(32, 12));
  assert.notDeepEqual(at(21, 12), at(29, 12));
  assert.deepEqual(at(29, 12), [255, 255, 255, 255]);
});

void test("GPU renders rects + borders identically to the CPU reference", () => {
  const list = displayList([
    { op: "rect", rect: rect(2, 2, 30, 20), fill: RED },
    {
      op: "border",
      rect: rect(2, 2, 30, 20),
      edges: {
        top: { width: px(2), style: "solid", color: BLACK },
        right: { width: px(2), style: "solid", color: BLACK },
        bottom: { width: px(2), style: "solid", color: BLACK },
        left: { width: px(2), style: "solid", color: BLACK },
      },
    },
  ]);
  const w = 40;
  const h = 30;
  const ref = cpu(list, w, h);
  const gpu = renderDisplayListOnGpu(list, w, h);
  assert.equal(diffCount(ref, gpu, 0), 0, "rects + borders are byte-identical");
});

void test("GPU renders text (coverage) within tolerance of the CPU reference", () => {
  const list = displayList([
    {
      op: "text",
      glyphs: [
        { glyphId: gidOf(0x48), faceIndex: 0, advance: px(10), offset: { x: px(0), y: px(0) } },
        { glyphId: gidOf(0x69), faceIndex: 0, advance: px(10), offset: { x: px(12), y: px(0) } },
      ],
      at: { x: px(2), y: px(2) },
      fill: BLACK,
      fontSize: px(24),
    },
  ]);
  const w = 40;
  const h = 32;
  const ref = cpu(list, w, h);
  const gpu = renderDisplayListOnGpu(list, w, h);
  // Coverage sampling is identical (nearest at cell centres), so expect exact.
  assert.equal(diffCount(ref, gpu, 0), 0, "GPU text matches the CPU glyph raster");
});

void test("byte glyph masks match normalized masks across clipping, synthesis and rotation", () => {
  const bytes = Uint8Array.from({ length: 256 }, (_, i) => i);
  const glyph = { width: 16, height: 16, left: 0, top: 12 };
  const normalized = { ascentEm: 0.75, raster: () => ({ ...glyph, coverage: Float64Array.from(bytes, b => b / 255) }) };
  const compact = { ascentEm: 0.75, raster: (): never => assert.fail(), rasterMask: () => ({ ...glyph, coverage: bytes }) };
  for (const rotation of [undefined, 90, -90] as const) for (const synthesize of [false, true]) {
    const list = displayList([
      { op: "push-clip", rect: rect(16, 16, 16, 16), ...(synthesize ? { radius: px(8) } : {}) },
      { op: "text", glyphs: [{ glyphId: 1, faceIndex: 0, advance: px(16), offset: { x: px(0), y: px(0) },
        ...(rotation ? { rotation } : {}) }], at: { x: px(16), y: px(16) }, fontSize: px(16),
        fill: { ...BLUE, a: 0.65 }, ...(synthesize ? { fontWeight: 700, fontStyle: "italic" as const } : {}) },
      { op: "pop-clip" },
    ]);
    const bounds = paintCmdRasterBounds(list.commands[1]!, compact, 1);
    const reference = renderDisplayListOnGpu(list, 48, 48, normalized);
    assert.deepEqual(bounds, paintCmdRasterBounds(list.commands[1]!, normalized, 1));
    assert.ok(reference.pixels.some(value => value !== 255));
    assert.deepEqual(renderDisplayListOnGpu(list, 48, 48, compact).pixels, reference.pixels);
  }
});

void test("GPU composites an opacity layer + clip identically to the CPU reference", () => {
  const list = displayList([
    { op: "rect", rect: rect(0, 0, 30, 30), fill: BLUE },
    { op: "push-clip", rect: rect(5, 5, 20, 20) },
    { op: "push-layer", opacity: 0.5, transform: [1, 0, 0, 1, 0, 0] },
    { op: "rect", rect: rect(0, 0, 30, 30), fill: RED },
    { op: "pop-layer" },
    { op: "pop-clip" },
  ]);
  const w = 30;
  const h = 30;
  const ref = cpu(list, w, h);
  const gpu = renderDisplayListOnGpu(list, w, h);
  // Independent compositing math may differ by ±1 in a handful of blended pixels.
  assert.ok(diffCount(ref, gpu, 1) === 0, "opacity layer + clip matches within ±1");
});

void test("nested affine layers draw into a clipped viewport from a distant source", () => {
  const list = displayList([
    { op: "push-clip", rect: rect(6, 8, 12, 8) },
    { op: "push-layer", opacity: 0.5, transform: [2, 0, 0, 2, 0, 200000] },
    { op: "push-layer", opacity: 1, transform: [0, -1, 1, 0, 2, -99998] },
    { op: "rect", rect: rect(-8, 0, 8, 10), fill: RED },
    { op: "pop-layer" },
    { op: "pop-layer" },
    { op: "pop-clip" },
  ]);
  const expected = displayList([
    { op: "rect", rect: rect(6, 8, 12, 8), fill: { ...RED, a: 0.5 } },
  ]);
  for (const pixelRatio of [1, 2]) {
    const gpu = renderDisplayListOnGpu(list, 32, 20, undefined, { pixelRatio });
    const reference = renderDisplayListOnGpu(expected, 32, 20, undefined, { pixelRatio });
    assert.deepEqual(gpu.pixels, reference.pixels);
    for (const layer of gpu.layers ?? []) {
      assert.ok(layer !== null && layer.pixels.byteLength <= (gpu.width + 5) ** 2 * 4);
    }
  }
});

void test("minification keeps even extreme affine source ranges bounded by the viewport", () => {
  const list = displayList([
    { op: "push-layer", opacity: 1, transform: [0.00001, 0, 0, 0.00001, 0, 0] },
    { op: "rect", rect: rect(200000, 300000, 1600000, 1000000), fill: BLUE },
    { op: "pop-layer" },
  ]);
  const gpu = renderDisplayListOnGpu(list, 24, 16);
  const expected = renderDisplayListOnGpu(displayList([{ op: "rect", rect: rect(2, 3, 16, 10), fill: BLUE }]), 24, 16);
  assert.deepEqual(gpu.pixels, expected.pixels);
  const source = gpu.layers?.[0];
  assert.ok(source && source.width <= 29 && source.height <= 21);
});

void test("GPU renders a `tile` command identically to the CPU reference (RFC 0008)", () => {
  // 2×2 red/blue checker tiled across a 10×6 area, plus a gapped (space) run.
  const img = {
    width: 2,
    height: 2,
    pixels: new Uint8ClampedArray([
      255, 0, 0, 255, 0, 0, 255, 255, 0, 0, 255, 255, 255, 0, 0, 255,
    ]),
  };
  const list = displayList([
    {
      op: "tile",
      area: rect(1, 1, 10, 6),
      src: img,
      tile: { width: px(2), height: px(2) },
      origin: { x: px(-1), y: px(0) },
      step: { x: px(2), y: px(2) },
      repeatX: true,
      repeatY: true,
    },
    {
      op: "tile",
      area: rect(0, 8, 12, 2),
      src: img,
      tile: { width: px(2), height: px(2) },
      origin: { x: px(0), y: px(8) },
      step: { x: px(4), y: px(2) },
      repeatX: true,
      repeatY: false,
    },
  ]);
  const ref = cpu(list, 16, 12);
  const gpu = renderDisplayListOnGpu(list, 16, 12);
  assert.equal(diffCount(ref, gpu, 0), 0, "tiled image quads match the CPU oracle exactly");
});

void test("integer canvas rects and solid images bypass readback and erase old scratch pixels", () => {
  const dimensions = { width: 6, height: 4 };
  const read = (): never => { throw new Error("unexpected readback"); };
  const list = displayList([
    { op: "image", rect: rect(0, 0, 6, 4), src: { ...dimensions, solidColor: RED, get pixels() { return read(); } } },
    { op: "image", rect: rect(1, 1, 6, 4), src: { ...dimensions, get pixels() { return read(); },
      opaqueRects: [{ left: 0, top: 0, right: 2, bottom: 2, color: BLUE }],
    } },
  ]);
  const scratch = new Uint8ClampedArray(8 * 6 * 4).fill(88);
  const frame = renderDisplayListOnGpu(list, 8, 6, undefined, { scratch });
  assert.equal(frame.pixels, scratch);
  const reference = displayList([
    { op: "rect", rect: rect(0, 0, 6, 4), fill: RED },
    { op: "rect", rect: rect(1, 1, 2, 2), fill: BLUE },
  ]);
  assert.deepEqual(frame.pixels, renderDisplayListOnGpu(reference, 8, 6).pixels);
});
