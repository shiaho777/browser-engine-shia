import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline";
import { SurfaceCompositor } from "../../packages/app/dist/compositor.js";
import { loadHomeScene } from "../../packages/app/dist/home-scene.js";

const binary = process.platform === "darwin" ? "shia-window.app/Contents/MacOS/shia-window" : "shia-window";
const file = fileURLToPath(new URL("../../packages/app/dist/" + binary, import.meta.url));
const scene = await loadHomeScene({ width: 960, height: 682, devicePixelRatio: 1 });
assert.ok(scene);
const window = spawn(file, ["--audio-pipe", "--home"], {
  stdio: ["pipe", "pipe", "inherit", "pipe", "pipe"],
  env: { ...process.env, SDL_VIDEO_DRIVER: "dummy", SDL_RENDER_DRIVER: "software", SDL_AUDIO_DRIVER: "dummy",
    SHIA_NATIVE_JOURNEY: "1", SHIA_NATIVE_JOURNEY_POINTER_SOURCE: "replay" },
});
const deadline = setTimeout(() => window.kill("SIGKILL"), 12000);
const exit = once(window, "exit");
const events = createInterface({ input: window.stdout })[Symbol.asyncIterator]();
const capture = window.stdio[4][Symbol.asyncIterator]();
async function until(prefix, alternate) {
  for (;;) {
    const { value, done } = await events.next();
    if (done || value.includes("rejected")) throw new Error("Missing " + prefix + " at " + value);
    if (value.startsWith(prefix)) return true;
    if (alternate && value.startsWith(alternate)) return false;
  }
}
function send(kind, token, w = 0, h = 0, bytes = Buffer.alloc(0)) {
  const header = Buffer.alloc(20);
  [kind, w, h, token, bytes.length].forEach((v, i) => header.writeUInt32LE(v, i * 4));
  window.stdin.write(header);
  if (bytes.length) window.stdin.write(bytes);
}
async function verify(token, state, override) {
  send(12, token);
  const expected = override ?? scene.surface(state);
  const packet = Buffer.allocUnsafe(12 + expected.pixels.length);
  let offset = 0;
  while (offset < packet.length) {
    const { value, done } = await capture.next();
    assert.ok(!done && offset + value.length <= packet.length);
    offset += value.copy(packet, offset);
  }
  assert.equal(packet.readUInt32LE(0), token);
  assert.equal(packet.readUInt32LE(4), expected.width);
  assert.equal(packet.readUInt32LE(8), expected.height);
  assert.ok(packet.subarray(12).equals(expected.pixels), "Different native pixels for state " + state);
}
try {
  await until("window-home ");
  let token = 0;
  for (const state of [0, 3, 1, 4, 2, 0]) {
    send(27, ++token, 960, 682, Buffer.from(scene.reference(state), "hex"));
    await until("presented " + token + " ");
    await verify(token, state);
    if (state === 4) {
      send(24, token, 2);
      await until("renderer-restored " + token + " ");
      await verify(token, state);
    }
  }
  send(27, ++token, 960, 682, Buffer.alloc(32));
  await until("home-miss " + token);
  send(1, ++token, 960, 682, scene.surface().pixels);
  await until("presented " + token + " ");
  await verify(token, 0);
  const compositor = new SurfaceCompositor();
  const frame = scene.surface(0);
  const { width, height } = frame;
  const pixels = Buffer.from(frame.pixels);
  let patchBytes = 0;
  try {
    await compositor.compose({ width, height, pixels: Uint8Array.from(pixels), patch: false, generation: "a", token: 0 });
    let base = "a";
    for (const scrollRows of [36, -17]) {
      const delta = Math.abs(scrollRows) * width * 4;
      if (scrollRows > 0) pixels.copyWithin(0, delta).fill(255, pixels.length - delta);
      else pixels.copyWithin(delta, 0).fill(255, 0, delta);
      const generation = base + "b";
      const patch = await compositor.compose({ width, height, pixels: Uint8Array.from(pixels), patch: false, generation, token, base, scrollRows });
      assert(patch.scroll);
      const restored = await compositor.restoreParts({ width, height, generation });
      assert(restored && Buffer.concat(restored).equals(pixels));
      patchBytes += patch.pixels.length;
      send(30, ++token, width, height, patch.pixels);
      await until("presented " + token + " ");
      await verify(token, "scroll", { width, height, pixels });
      base = generation;
    }
  } finally {
    compositor.close();
  }
  send(24, token, 2);
  await until("renderer-restored " + token + " ");
  await verify(token, "restored", { width, height, pixels });
  const prior = Buffer.alloc(4);
  prior.writeUInt32LE(token);
  send(28, token);
  send(1, ++token, width, height, scene.surface(3).pixels);
  await until("presented " + token + " ");
  send(29, ++token, width, height, prior);
  const hit = await until("presented " + token + " ", "texture-miss " + token);
  if (hit) await verify(token, "recall", { width, height, pixels });
  send(29, ++token, width, height, prior);
  await until("texture-miss " + token);
  console.log({ patchBytes, fullBytes: pixels.length * 2, hit });
  window.stdin.end();
  window.stdio[3].end();
  assert.equal((await exit)[0], 0);
  console.log("Native home, four cards, leave, renderer loss and full-frame fallback matched.");
} finally {
  clearTimeout(deadline);
  if (window.exitCode === null) window.kill("SIGKILL");
}
