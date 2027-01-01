import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { videoRingLayout as L } from "@browser-engine/ir/video-ring";
import { RendererVideo } from "../../packages/app/dist/renderer-video.js";
import { listenVideo, sendVideo } from "../../packages/app/dist/video-pipe.js";
import { readVideoFrame } from "../../packages/cli/dist/transport.js";

const width = 638, height = 360, slots = 10, count = 8, frameRate = 30;
const bytes = width * height * 4, slot = 2, blockedMs = 1337;
if (process.argv[2] === "sender") {
  const worker = new Worker(new URL("../../packages/app/dist/video-relay.js", import.meta.url), { workerData: { fd: 5 } });
  const sender = new RendererVideo(true, () => assert.fail(), rings => worker.postMessage({ slot, rings }));
  const make = part => {
    const buffer = new SharedArrayBuffer(L.HEADER_BYTES + slots * bytes);
    for (let i = 0; i < count; i++) new Uint8Array(buffer, L.HEADER_BYTES + bytes * i, bytes).fill(1 + part * count + i);
    const header = new Int32Array(buffer, 0, L.HEADER_FIELDS);
    Atomics.store(header, L.WRITE, count);
    Atomics.store(header, L.DONE, 1);
    return { streamId: "pipe-" + part, width, height, slots, history: 1, frameRate, start: part * count / frameRate, buffer };
  };
  const metadata = sender.update({ kind: "media-output", presentation: { ring: make(0), nextRing: make(1) }, audio: [] });
  process.send({ metadata, start: performance.timeOrigin + performance.now() });
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockedMs);
  process.send("unblocked");
} else {
  const child = spawn(process.execPath, [fileURLToPath(import.meta.url), "sender"], {
    stdio: ["ignore", "ignore", "inherit", "ipc", "ignore", "pipe"], serialization: "advanced",
  });
  const timer = setTimeout(() => child.kill("SIGKILL"), 6000);
  const socket = child.stdio[5];
  const receiver = new RendererVideo(false, packet => sendVideo(socket, slot, packet));
  let rings, start, lastMs;
  const received = [0, 0];
  try {
    listenVideo(socket, true, (route, packet) => {
      assert.equal(route, slot);
      assert(receiver.accept(packet));
      const part = rings.findIndex(r => r.streamId === packet.stream);
      const ring = rings[part];
      assert.equal(packet.index, received[part]++);
      const frame = readVideoFrame(ring, ring.start + packet.index / frameRate);
      assert.equal(frame.index, packet.index);
      assert.equal(frame.pixels[0], part * count + packet.index + 1);
      assert.equal(frame.pixels.at(-1), frame.pixels[0]);
      lastMs = performance.timeOrigin + performance.now() - start;
    }, () => { if (!child.killed) child.kill("SIGKILL"); });
    const ended = once(child, "exit").then(() => { throw new Error("Relay stopped"); });
    const [init] = await Promise.race([once(child, "message"), ended]);
    start = init.start;
    const p = receiver.update(init.metadata).presentation;
    rings = [p.ring, p.nextRing];
    const [done] = await Promise.race([once(child, "message"), ended]);
    assert.equal(done, "unblocked");
    assert.deepEqual(received, [count, count]);
    assert(lastMs < blockedMs);
    console.log(JSON.stringify({ width, height, blockedMs, received, lastMs, bytes: count * bytes * 2 }));
  } finally {
    clearTimeout(timer);
    receiver.close();
    child.kill();
  }
}
