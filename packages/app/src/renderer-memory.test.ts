import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { RendererMemory, rendererMemoryPath } from "./renderer-memory.js";

void test("background cleanup waits for work and releases caches on each hide", t => {
  if (!existsSync(rendererMemoryPath)) return t.skip();
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let busy = true;
  let purges = 0;
  const memory = new RendererMemory(() => busy, 0, "shell", () => { purges++; });
  memory.setBackground(true, true);
  t.mock.timers.tick(150);
  assert.equal(purges, 0);
  busy = false;
  memory.afterBackgroundWork();
  t.mock.timers.tick(60);
  assert.equal(purges, 1);
  memory.setBackground(false);
  memory.setBackground(true, true);
  t.mock.timers.tick(150);
  assert.equal(purges, 2);
  memory.setBackground(false);
  t.mock.timers.tick(16000);
  assert.equal(purges, 2);
});

void test("foreground pressure coalesces first surfaces and expires without a presentation", t => {
  t.mock.timers.enable({ apis: ["setTimeout", "setImmediate"] });
  const memory = new RendererMemory(() => false);
  const check = t.mock.method(memory, "afterPageLoad", () => {});
  const first = {}, second = {};
  memory.deferUntilSurface(first);
  memory.deferUntilSurface(second);
  memory.surfaceReady(first);
  t.mock.timers.tick(120);
  assert.equal(check.mock.callCount(), 0);
  memory.surfaceReady(second);
  t.mock.timers.tick(1);
  assert.equal(check.mock.callCount(), 1);
  memory.deferUntilSurface(first);
  t.mock.timers.tick(181);
  assert.equal(check.mock.callCount(), 2);
  memory.deferUntilSurface(second);
  memory.abandonSurface(second);
  t.mock.timers.tick(181);
  assert.equal(check.mock.callCount(), 2);
});
