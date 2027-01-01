import assert from "node:assert/strict";
import test from "node:test";

import type { DecodedImage } from "./display-list.js";
import { presentedImage } from "./image-frame.js";

function px(r: number, g: number, b: number): Uint8ClampedArray {
  return new Uint8ClampedArray([r, g, b, 255]);
}

function gif(loopCount?: number): DecodedImage {
  const red = px(255, 0, 0);
  const blue = px(0, 0, 255);
  return {
    width: 1,
    height: 1,
    pixels: red,
    format: "gif",
    frames: [
      { delayMs: 100, pixels: red },
      { delayMs: 100, pixels: blue },
    ],
    ...(loopCount !== undefined ? { loopCount } : {}),
  };
}

void test("a still image stays the same object", () => {
  const still: DecodedImage = { width: 1, height: 1, pixels: px(1, 2, 3) };
  assert.equal(presentedImage(still, 500), still);
});

void test("an animated image walks its frames and loops", () => {
  const image = gif();
  assert.equal(presentedImage(image, 0), image);
  assert.equal(presentedImage(image, 99).pixels[0], 255);
  const mid = presentedImage(image, 100);
  assert.equal(mid.pixels[2], 255, "second frame is blue");
  assert.equal(presentedImage(image, 150), mid, "the same frame keeps its identity");
  assert.equal(presentedImage(image, 200), image, "the sequence loops");
});

void test("a finite loop holds the last frame", () => {
  const image = gif(1);
  assert.equal(presentedImage(image, 199).pixels[2], 255);
  const held = presentedImage(image, 10_000);
  assert.equal(held.pixels[2], 255);
  assert.equal(presentedImage(image, 10_000), held);
});

void test("a zero frame delay is sampled as 100ms", () => {
  const red = px(255, 0, 0);
  const blue = px(0, 0, 255);
  const image: DecodedImage = {
    width: 1,
    height: 1,
    pixels: red,
    frames: [
      { delayMs: 0, pixels: red },
      { delayMs: 0, pixels: blue },
    ],
  };
  assert.equal(presentedImage(image, 0), image);
  assert.equal(presentedImage(image, 100).pixels[2], 255);
});
