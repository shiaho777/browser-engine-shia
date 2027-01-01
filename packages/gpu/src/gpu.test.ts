/**
 * Tests for the GPU pipeline: the software device renders correctly, fragment
 * shaders (solid + gradient) evaluate, and — the headline — the MULTI-CORE
 * parallel device (real `worker_threads`) produces BYTE-FOR-BYTE identical
 * output to the serial device while genuinely fanning out across workers.
 *
 * Built by `tsc` then run with: `node --test packages/gpu/dist/*.test.js`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  renderSerial,
  renderBand,
  renderParallel,
  renderProgram,
  type DisplayCommand,
  shade,
  type CommandBuffer,
  type GpuColor,
} from "./index.js";

const RED: GpuColor = { r: 255, g: 0, b: 0, a: 1 };
const BLUE: GpuColor = { r: 0, g: 0, b: 255, a: 1 };
const WHITE: GpuColor = { r: 255, g: 255, b: 255, a: 1 };

void test("opaque rounded spans match per-pixel shading across clips and band boundaries", () => {
  for (const [x, y, w, h, radius, radiusY] of [
    [1, 2, 28, 17, 3, 5], [-2.25, 1.75, 27.6, 19, 12, 6], [4.5, 3, 10, 9, 40, 55],
    [0.8, -1, 30.6, 10, 0.5, 0.5], [2.6, 4.2, 0.25, 4.2, 1, 2],
  ] as const) {
    const cmd: CommandBuffer = { width: 32, height: 24, commands: [
      { op: "clear", color: { ...BLUE, a: 0.5 } },
      { op: "push-clip", x: 2, y: 0, w: 23, h: 21 },
      { op: "quad", x, y, w, h, radius, radiusY, fragment: { kind: "solid", color: RED } },
      { op: "pop-clip" },
    ] };
    const reference: CommandBuffer = { ...cmd, commands: cmd.commands.map(command => command.op === "quad"
      ? { ...command, fragment: { kind: "linear-gradient", axis: "x", from: RED, to: RED } } : command) };
    for (const top of [0, 5, 10, 15, 20]) {
      const bottom = Math.min(24, top + 5);
      assert.deepEqual(renderBand(cmd, top, bottom), renderBand(reference, top, bottom));
    }
  }
});

function pixel(s: { width: number; pixels: Uint8ClampedArray }, x: number, y: number): number[] {
  const i = (y * s.width + x) * 4;
  return [s.pixels[i]!, s.pixels[i + 1]!, s.pixels[i + 2]!, s.pixels[i + 3]!];
}

void test("the software device clears and draws a solid quad", () => {
  const cmd: CommandBuffer = {
    width: 8,
    height: 8,
    commands: [
      { op: "clear", color: WHITE },
      { op: "quad", x: 2, y: 2, w: 4, h: 4, fragment: { kind: "solid", color: RED } },
    ],
  };
  const s = renderSerial(cmd);
  assert.deepEqual(pixel(s, 0, 0), [255, 255, 255, 255], "cleared white outside the quad");
  assert.deepEqual(pixel(s, 3, 3), [255, 0, 0, 255], "red inside the quad");
});

void test("a linear-gradient fragment shader interpolates across the quad", () => {
  const mid = shade({ kind: "linear-gradient", from: RED, to: BLUE, axis: "x" }, 0.5, 0);
  assert.ok(Math.abs(mid.r - 127.5) < 1 && Math.abs(mid.b - 127.5) < 1, "midpoint blends red↔blue");
});

void test("HEADLINE: the multi-core parallel device matches the serial device byte-for-byte", async () => {
  // A non-trivial scene that spans many bands.
  const cmd: CommandBuffer = {
    width: 64,
    height: 64,
    commands: [
      { op: "clear", color: WHITE },
      { op: "quad", x: 0, y: 0, w: 64, h: 64, fragment: { kind: "linear-gradient", from: RED, to: BLUE, axis: "y" } },
      { op: "quad", x: 10, y: 10, w: 30, h: 40, fragment: { kind: "solid", color: { r: 0, g: 200, b: 0, a: 0.5 } } },
    ],
  };
  const serial = renderSerial(cmd);
  const { surface: parallel, workersUsed } = await renderParallel(cmd, 4);

  assert.ok(workersUsed > 1, `genuinely parallel across ${workersUsed} worker threads`);
  assert.deepEqual([...parallel.pixels], [...serial.pixels], "parallel raster == serial raster, exactly");
});

void test("the parallel device degenerates to serial for a 1-worker request", async () => {
  const cmd: CommandBuffer = {
    width: 4,
    height: 4,
    commands: [{ op: "clear", color: BLUE }],
  };
  const { surface, workersUsed } = await renderParallel(cmd, 1);
  assert.equal(workersUsed, 1);
  assert.deepEqual([...surface.pixels], [...renderSerial(cmd).pixels]);
});

import { displayListToCommandBuffer } from "./index.js";
import type { DisplayList } from "@browser-engine/ir";

void test("a paint DisplayList's rects render through the GPU device", async () => {
  const list = {
    commands: [
      { op: "rect", rect: { x: 1, y: 1, width: 6, height: 6 }, fill: RED },
      { op: "rect", rect: { x: 3, y: 3, width: 2, height: 2 }, fill: BLUE },
      // a non-rect op is skipped by the bridge (documented).
      { op: "text", glyphs: [], at: { x: 0, y: 0 }, fill: RED, fontSize: 16 },
    ],
  } as unknown as DisplayList;

  const cmd = displayListToCommandBuffer(list, 8, 8);
  const s = renderSerial(cmd);
  assert.deepEqual(pixel(s, 0, 0), [255, 255, 255, 255], "white clear outside any rect");
  assert.deepEqual(pixel(s, 1, 1), [255, 0, 0, 255], "first rect (red)");
  assert.deepEqual(pixel(s, 3, 3), [0, 0, 255, 255], "second rect (blue) paints over red");

  // The same buffer renders identically on the multi-core device.
  const { surface } = await renderParallel(cmd, 4);
  assert.deepEqual([...surface.pixels], [...s.pixels]);
});

void test("bounded transformed and blurred layers match full raster pixels and retain small surfaces", () => {
  const layer: DisplayCommand[] = [
    { op: "push-layer", opacity: 0.8, transform: [1, 0, 0, 1, 6, -3], filter: "blur(3px)" },
    { op: "push-clip", x: 10, y: 16, w: 40, h: 29, radius: 4 },
    { op: "quad", x: 12, y: 18, w: 27, h: 21, fragment: { kind: "solid", color: RED } },
    { op: "push-layer", opacity: 0.6 },
    { op: "quad", x: 26, y: 24, w: 14, h: 14, fragment: { kind: "solid", color: BLUE } },
    { op: "pop-layer" }, { op: "pop-clip" }, { op: "pop-layer" },
  ];
  const program = { width: 360, height: 240, background: WHITE, commands: layer };
  const compact = renderProgram(program);
  const full = renderProgram({ ...program, commands: [layer[0]!, { op: "clear", color: { r: 0, g: 0, b: 0, a: 0 } }, ...layer.slice(1)] });
  assert.deepEqual(compact.pixels, full.pixels);
  assert.ok(compact.layers?.[0]);
  assert.ok(full.layers?.[0]);
  assert.ok(compact.layers[0].pixels.length < full.layers[0].pixels.length / 10);
});

void test("opaque damage coverage preserves rounded corners, clipping and translucent overlays", () => {
  const width = 20, height = 12;
  const base: DisplayCommand = { op: "quad", x: 0, y: 0, w: width, h: height, fragment: { kind: "solid", color: BLUE } };
  for (const radius of [0, 3]) {
    const commands: CommandBuffer["commands"] = [
      base,
      { op: "quad", x: 3, y: 2, w: 14, h: 8, radius, fragment: { kind: "solid", color: RED } },
      { op: "push-clip", x: 5, y: 2, w: 10, h: 8, radius: 3 },
      { op: "quad", x: 0, y: 0, w: width, h: height, fragment: { kind: "solid", color: WHITE } },
      { op: "pop-clip" },
      { op: "quad", x: 3, y: 2, w: 14, h: 8, fragment: { kind: "solid", color: { ...BLUE, a: 0.5 } } },
    ];
    const reference = renderSerial({ width, height, commands: [{ op: "clear", color: WHITE }, ...commands] });
    const prior = renderProgram({ width, height, background: WHITE, commands: [base] });
    const result = renderProgram({ width, height, background: WHITE, commands }, {
      damage: { x0: 3, y0: 2, x1: 17, y1: 10 }, into: prior.pixels,
    });
    assert.equal(result.pixels, prior.pixels);
    assert.deepEqual(result.pixels, reference.pixels);
  }
});
