import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { loadavg } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { RendererVideo } from "../../packages/app/dist/renderer-video.js";
import { readVideoFrame, setVideoFrameClock } from "../../packages/cli/dist/transport.js";
import { videoRingLayout as L } from "@browser-engine/ir/video-ring";

const width = 638, height = 360, frameRate = 30, slots = 10, segment = 36;
const size = width * height * 4;
const period = 1000 / frameRate;
const blockMs = 1337, blockAt = 15;
const makeRing = index => ({
  streamId: "segment-" + index, start: index * segment / frameRate, frameRate, slots, width, height,
  history: 1, buffer: new SharedArrayBuffer(L.HEADER_BYTES + size * slots),
});
const header = ring => new Int32Array(ring.buffer, 0, L.HEADER_FIELDS);

if (!isMainThread) {
  const sender = new RendererVideo(true, value => parentPort.postMessage(value));
  const [ring, nextRing] = workerData;
  const init = sender.update({ kind: "media-output", presentation: { ring, nextRing }, audio: [] });
  parentPort.on("message", packet => {
    if (packet === "block") {
      const start = performance.now();
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, blockMs);
      parentPort.postMessage({ blocked: performance.now() - start, start });
    } else sender.accept(packet);
  });
  parentPort.postMessage(init);
} else {
  const startLoad = loadavg();
  const workers = [];
  async function create(name) {
    const source = [makeRing(0), makeRing(1)];
    const worker = new Worker(new URL(import.meta.url), { workerData: source });
    workers.push(worker);
    const [packet] = await once(worker, "message");
    const receiver = new RendererVideo(false, value => worker.postMessage(value));
    const { ring, nextRing } = receiver.update(packet).presentation;
    const result = { name, receipts: [], latePreviousSegment: [] };
    worker.on("message", message => {
      if (message.blocked) {
        result.stallMs = message.blocked;
        result.stallStartMs = message.start - start;
        return;
      }
      assert(receiver.accept(message));
      const index = message.stream === ring.streamId ? 0 : 1;
      const stream = index ? nextRing : ring;
      const frame = readVideoFrame(stream, stream.start + message.index / frameRate);
      const id = segment * index + message.index;
      assert.equal(frame.index, message.index);
      assert.equal(frame.pixels[0], id + 1);
      assert.equal(frame.pixels.at(-1), id + 1);
      if (id <= (result.receipts.at(-1)?.id ?? -1)) {
        assert(id < segment && result.receipts.at(-1).id >= segment);
        result.latePreviousSegment.push(id);
        return;
      }
      result.receipts.push({ id, ms: performance.now() - start });
    });
    return { source, worker, receiver, streams: [ring, nextRing], result };
  }
  let start;
  try {
    const paths = await Promise.all(["same-loop", "independent"].map(create));
    start = performance.now();
    const input = [];
    for (let id = 0; id < segment * 2; id++) {
      const due = start + period * id;
      await delay(Math.max(0, due - performance.now()));
      if (id === blockAt) paths[0].worker.postMessage("block");
      input.push(performance.now() - start);
      const part = Math.floor(id / segment), local = id % segment;
      for (const path of paths) {
        const ring = path.source[part];
        const words = header(ring);
        setVideoFrameClock(path.streams[part], id / frameRate);
        new Uint8Array(ring.buffer, L.HEADER_BYTES + (local % slots) * size, size).fill(id + 1);
        Atomics.store(words, L.WRITE, local + 1);
        Atomics.notify(words, L.WRITE);
      }
    }
    const until = performance.now() + 1500;
    while (paths.some(p => p.result.receipts.at(-1)?.id !== input.length - 1) && performance.now() < until) await delay(10);
    const stall = paths[0].result;
    assert(stall.stallMs >= blockMs - 1);
    const report = { width, height, slots, frameRate, segment, blockMs, blockAt, startLoad, node: process.version,
      system: process.platform + "-" + process.arch, input, results: [] };
    for (const path of paths) {
      const result = path.result;
      const frames = result.receipts;
      assert.equal(frames.at(-1).id, input.length - 1);
      assert.equal(frames[0].id, 0);
      const edge = frames.findIndex(f => f.id >= segment);
      result.gaps = {
        delivered: frames.length,
        duringStall: frames.filter(f => f.ms >= stall.stallStartMs && f.ms < stall.stallStartMs + stall.stallMs).length,
        maxMs: Math.max(...frames.slice(1).map((f, i) => f.ms - frames[i].ms)),
        boundaryMs: frames[edge].ms - frames[edge - 1].ms,
        firstSecondSegmentFrame: frames[edge].id,
      };
      path.receiver.close();
      report.results.push(result);
      console.log(result.name, result.gaps);
    }
    writeFileSync(process.argv[2], JSON.stringify(report, null, 2) + "\n");
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
  }
}
