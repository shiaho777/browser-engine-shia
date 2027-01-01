import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { packSurface } from "../packages/app/dist/surface-patch.js";

let width = 400, height = 300;
const child = spawn(process.argv[2] ?? "packages/app/dist/native/shia-window", [], {
  stdio: ["pipe", "pipe", "inherit", "ignore", "pipe"],
  env: { ...process.env, SDL_VIDEO_DRIVER: process.env.SDL_VIDEO_DRIVER ?? "dummy",
    SDL_RENDER_DRIVER: process.env.SDL_RENDER_DRIVER ?? "software",
    SHIA_NATIVE_JOURNEY: "1", SHIA_NATIVE_JOURNEY_POINTER_SOURCE: "replay", SHIA_NATIVE_JOURNEY_SIZE: width + "x" + height },
});
const exit = once(child, "exit");
let waitingFor;
const deadline = setTimeout(() => child.kill("SIGKILL"), 45000);
const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
const data = child.stdio[4][Symbol.asyncIterator]();

function send(kind, token, body = Buffer.alloc(0), w = width, h = height) {
  const header = Buffer.alloc(20);
  [kind, w, h, token, body.length].forEach((v, i) => header.writeUInt32LE(v, i * 4));
  child.stdin.write(Buffer.concat([header, body]));
}

async function expect(prefix) {
  waitingFor = prefix;
  for (;;) {
    const { done, value } = await lines.next();
    if (done) throw new Error("Window stopped before " + prefix);
    if (value.startsWith(prefix)) return value;
    if (/rejected|resync|skipped|renderer-reset|^presented /.test(value)) throw new Error("Unexpected " + value);
  }
}

async function capture(token, expected) {
  waitingFor = "capture " + token;
  send(12, token, undefined, 0, 0);
  const pixels = Buffer.alloc(12 + expected.length);
  let bytes = 0;
  while (bytes < pixels.length) {
    const part = await data.next();
    assert.ok(!part.done);
    bytes += part.value.copy(pixels, bytes);
  }
  assert.equal(pixels.readUInt32LE(), token);
  assert.equal(pixels.readUInt32LE(4), width);
  assert.equal(pixels.readUInt32LE(8), height);
  assert.ok(expected.equals(pixels.subarray(12)), "Incorrect surface at token " + token);
}

async function reset(token, video, kind, expected) {
  send(24, token, undefined, kind, 0);
  console.log(await expect("renderer-restored " + token + " " + video + " "));
  await capture(token, expected);
}

try {
  await expect("viewport 400 300 ");
  const page = Buffer.alloc(width * height * 4, Buffer.from([30, 50, 70, 255]));
  send(1, 1, page);
  await expect("presented 1 ");
  page.writeUInt32LE(0xff0000ff);
  send(24, 1, undefined, 3, 0);
  send(23, 2, packSurface(page, width, [[0, 0, 1, 1]], 4, 1));
  await expect("renderer-restored 2 0 ");
  await expect("presented 2 ");
  await capture(2, page);
  await reset(2, 0, 0, page);
  const rect = [0, 0, width, height];
  const header = Buffer.alloc(28);
  [width, height, 4].forEach((n, i) => header.writeUInt32LE(n, i * 4));
  rect.forEach((n, i) => header.writeFloatLE(n, 12 + i * 4));
  const overlay = Buffer.alloc(page.length);
  send(24, 2, undefined, 3, 0);
  send(9, 3, Buffer.concat([header, overlay, page]));
  await expect("renderer-restored 3 4 ");
  const firstOverlay = await expect("presented 3 ");
  const firstVideo = await expect("video-presented 3 4 ");
  send(25, 4, undefined, 0, 0);
  assert.equal(await expect("presented 3 "), firstOverlay);
  assert.equal((await expect("video-presented 3 4 ")).split(" ").slice(0, 4).join(" "), firstVideo.split(" ").slice(0, 4).join(" "));
  await capture(3, page);
  await reset(3, 4, 1, page);
  const video = Buffer.alloc(page.length, Buffer.from([100, 60, 20, 255]));
  send(10, 5, Buffer.concat([Buffer.from([3,0,0,0]), video]));
  const advancedVideo = await expect("video-presented 3 5 ");
  send(25, 3, undefined, 0, 0);
  await expect("presented 3 ");
  assert.equal((await expect("video-presented 3 5 ")).split(" ")[3], advancedVideo.split(" ")[3]);
  overlay.fill(255, 0, 20 * 4);
  send(14, 6, packSurface(overlay, width, [[0, 0, 20, 1]], 80, 3, rect));
  await expect("presented 6 ");
  video.fill(255, 0, 20 * 4);
  await reset(6, 5, 2, video);
  send(10, 7, Buffer.concat([Buffer.from([3,0,0,0]), page]));
  await expect("video-frame-skipped 3 7");
  await capture(6, video);
  send(1, 2, page);
  await expect("surface-skipped 2");
  send(10, 4, Buffer.concat([Buffer.from([6,0,0,0]), page]));
  await expect("video-frame-skipped 6 4");
  const reused = Buffer.from(header);
  reused.fill(0, 0, 12);
  send(9, 8, Buffer.concat([reused, overlay]));
  await expect("presented 8 ");
  await reset(8, 5, 0, video);
  overlay.fill(255, 20 * 4, 30 * 4);
  send(14, 9, packSurface(overlay, width, [[20, 0, 10, 1]], 40, 8, rect));
  await expect("presented 9 ");
  video.fill(255, 20 * 4, 30 * 4);
  for (const kind of [1, 2, 0, 2, 1]) await reset(9, 5, kind, video);
  send(20, 9, undefined, 0, 0);
  await expect("window-visibility 0 ");
  send(24, 9, undefined, 0, 0);
  await expect("renderer-unavailable ");
  send(20, 0, undefined, 1, 0);
  await expect("window-visibility 1 ");
  await expect("renderer-reset ");
  send(1, 10, page);
  await expect("presented 10 ");
  await capture(10, page);
  await reset(10, 0, 2, page);
  header.writeUInt32LE(12, 8);
  send(9, 11, Buffer.concat([header, overlay, page]));
  await expect("presented 11 ");
  await expect("video-presented 11 12 ");
  send(9, 13, Buffer.concat([reused, overlay]));
  await expect("presented 13 ");
  const composite = Buffer.from(page);
  composite.fill(255, 0, 30 * 4);
  await reset(13, 12, 2, composite);
  send(20, 13, undefined, 0, 0);
  await expect("window-visibility 0 ");
  send(20, 13, undefined, 1, 0);
  await expect("window-visibility 1 ");
  send(9, 14, Buffer.concat([reused, overlay]));
  await expect("video-scene-resync 14");
  send(1, 15, page);
  const firstPage = await expect("presented 15 ");
  await capture(15, page);
  send(25, 14, undefined, 0, 0);
  send(25, 15, undefined, 0, 0);
  assert.equal(await expect("presented 15 "), firstPage);
  await capture(15, page);
  width = 512;
  height = 384;
  send(26, 15);
  await expect("viewport 512 384 ");
  send(24, 15, undefined, 2, 0);
  await expect("renderer-reset ");
  const resized = Buffer.alloc(width * height * 4, 255);
  send(1, 16, resized);
  await expect("presented 16 ");
  await reset(16, 0, 1, resized);
  const plane = Buffer.alloc(resized.length);
  [width, height, 20].forEach((n, i) => header.writeUInt32LE(n, i * 4));
  width *= 7;
  height *= 7;
  send(26, 16);
  await expect("viewport " + width + " " + height + " ");
  const large = Buffer.alloc(width * height * 4, 255);
  send(1, 17, large);
  await expect("presented 17 ");
  await reset(17, 0, 2, large);
  const ink = Buffer.from([0, 128, 192, 255]);
  large.fill(ink, 0, width * 14 * 4);
  send(23, 18, packSurface(large, width, [[0, 0, width, 14]], width * 14 * 4, 17));
  await expect("presented 18 ");
  await reset(18, 0, 1, large);
  [0, 0, width, height].forEach((n, i) => header.writeFloatLE(n, 12 + i * 4));
  large.fill(0);
  plane.fill(ink);
  send(9, 19, Buffer.concat([header, large, plane]));
  await expect("presented 19 ");
  await expect("video-presented 19 20 ");
  await reset(19, 20, 2, large.fill(ink));
  plane.fill(255);
  send(10, 21, Buffer.concat([Buffer.from([19,0,0,0]), plane]), width / 7, height / 7);
  await expect("video-presented 19 21 ");
  send(14, 22, packSurface(large, width, [[0, 0, width, 14]], width * 14 * 4, 19, [0, 0, width, height]));
  await expect("presented 22 ");
  await reset(22, 21, 0, large.fill(255, width * 14 * 4));
  for (let i = 0; i < large.length; i += 4) {
    large[i] = i >>> 2;
    large[i + 1] = i >>> 10;
    large[i + 2] = i >>> 18;
    large[i + 3] = 255;
  }
  send(1, 23, large);
  await expect("presented 23 ");
  await reset(23, 0, 2, large);
  const stripe = [506, 33, 1541, 53];
  for (let y = stripe[1]; y < stripe[1] + stripe[3]; y++) {
    const start = (y * width + stripe[0]) * 4;
    large.fill(ink, start, start + stripe[2] * 4);
  }
  send(23, 24, packSurface(large, width, [stripe], stripe[2] * stripe[3] * 4, 23));
  await expect("presented 24 ");
  await reset(24, 0, 1, large);
  console.log("24 exact captures including interrupted uploads, oversized scenes, timeout recovery, resize, repeated resets, overlay reuse, eviction and stale frame rejection");
} finally {
  child.stdin.end();
  const [code] = await exit;
  clearTimeout(deadline);
  if (code !== 0) throw new Error("Window failed or timed out waiting for " + waitingFor);
}
