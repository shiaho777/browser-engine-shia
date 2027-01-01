import assert from "node:assert/strict";
import { test } from "node:test";
import { deserialize, serialize } from "node:v8";
import { closeSync } from "node:fs";
import { videoRingLayout as L } from "@browser-engine/ir/video-ring";
import { rasterMemory } from "./renderer-memory.js";
import { attachAudio, attachMedia } from "./media-exchange.js";
import { RendererVideo } from "./renderer-video.js";
import { videoScenePatch, type VideoScene } from "./media-scene.js";

void test("video overlay IPC preserves older scenes and falls back to full pixels on skipped generations", () => {
  const sender = new RendererVideo(true, () => {});
  const receiver = new RendererVideo(false, () => {});
  const transfer = (scene: VideoScene) => sender.update({
    kind: "media-output", url: "https://media.example/", scene, presentation: null, audio: [],
  });
  const copy = (packet: ReturnType<typeof transfer>) => deserialize(serialize(packet)) as ReturnType<typeof transfer>;
  const first: VideoScene = { id: "a", track: "v", rect: [2, 3, 50, 54],
    overlay: { width: 128, height: 96, pixels: new Uint8ClampedArray(new SharedArrayBuffer(128 * 96 * 4)) } };
  const next: VideoScene = { ...first, id: "b", update: { base: first.id, rects: [[1, 0, 2, 1]] },
    overlay: { ...first.overlay, pixels: first.overlay.pixels.slice() } };
  next.overlay.pixels.fill(255, 4, 12);
  try {
    const full = receiver.update(copy(transfer(first)));
    const delta = transfer(next);
    assert.equal(delta.scene, undefined);
    assert.equal(delta.delta?.bytes.length, 48);
    assert.throws(() => receiver.update({ ...copy(delta), delta: { ...delta.delta!, rect: [1, 1, -5, 20] } }), /Invalid video scene/);
    const received = receiver.update(copy(delta));
    assert.ok(received.scene);
    assert.deepEqual(received.scene.overlay.pixels, next.overlay.pixels);
    assert.equal(full.scene?.overlay.pixels[4], 0);
    const patch = videoScenePatch(received.scene, first.id, 14);
    assert.equal(patch?.bytes.readUInt32LE(0), 14);
    assert.equal(patch?.pixelBytes, 8);
    assert.equal(transfer({ ...next, id: "d", update: { base: "c", rects: [[1, 0, 2, 1]] } }).scene?.id, "d");
  } finally {
    sender.close();
    receiver.close();
  }
});

void test("media slots share only live generations of the correct kind and origin group", t => {
  const memory = rasterMemory();
  if (!memory?.mapExchange || !memory.createExchange) return t.skip("Native media exchange unavailable");
  const fd = memory.createExchange();
  assert.notEqual(fd, undefined);
  const other = memory.createExchange();
  try {
    assert.ok(other !== undefined && fd !== undefined);
    const [audio, slot, version] = memory.mapExchange(fd, 64, false)!;
    const region = { slot, version, bytes: 64 };
    const message = { kind: "mapped-audio" as const, id: 1, region, offset: 8, length: 16, sampleRate: 48000, channels: 2 };
    const samples = attachAudio(fd, message).samples!;
    new Uint8Array(audio)[8] = 43;
    assert.equal(samples[0], 43);
    assert.throws(() => attachAudio(fd, { ...message, offset: 56 }), /range/);
    assert.throws(() => attachAudio(fd, { ...message, region: { ...region, version: version + 1 } }), /Expired/);
    assert.equal(attachMedia(other, region, false), undefined);
    assert.equal(attachMedia(fd, region, true), undefined);
    const [buffer, video, revision] = memory.mapExchange(fd, L.HEADER_BYTES + 16, true)!;
    const sender = new RendererVideo(true, () => assert.fail("Unexpected frame copy"));
    const receiver = new RendererVideo(false, packet => assert(sender.accept(packet)), undefined,
      descriptor => attachMedia(fd, descriptor, true));
    try {
      const packet = sender.bind({ ring: { streamId: "stream", width: 2, height: 1, slots: 2, start: 0,
        frameRate: 24, history: 0, buffer, region: { slot: video, version: revision, bytes: buffer.byteLength } } });
      assert(!("buffer" in packet.ring));
      const mapped = receiver.bind(packet).ring;
      new Uint8Array(buffer)[L.HEADER_BYTES] = 114;
      assert.equal(new Uint8Array(mapped.buffer)[L.HEADER_BYTES], 114);
      Atomics.store(new Int32Array(mapped.buffer), L.READ, 1);
      assert.equal(Atomics.load(new Int32Array(buffer), L.READ), 1);
    } finally {
      receiver.close();
      sender.close();
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (other !== undefined) closeSync(other);
  }
});
