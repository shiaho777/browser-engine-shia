import assert from "node:assert/strict";
import { setImmediate, setTimeout as sleep } from "node:timers/promises";
import { test } from "node:test";
import type { AudioPlayback, AudioReply } from "@browser-engine/ipc";

import { NativeAudio } from "./native-audio.js";
import type { FrameInfo, TabInfo } from "./shell-protocol.js";

const tab: TabInfo = {
  id: 1, title: "", url: "https://example.test/", active: true, loading: false, crashed: false, bookmarked: false, bookmarkable: true,
  canGoBack: false, canGoForward: false, crossOriginIsolated: false,
};

const playback: AudioPlayback = {
  key: "track", revision: 0, time: 0.1, bufferedEnd: 10, rate: 1, volume: 1, playing: true, video: false,
  streamEnd: "unconfirmed",
};

function frames(pcm: AudioPlayback, source = tab): Map<number, FrameInfo> {
  return new Map([[source.id, {
    tabId: source.id, seq: 1, url: source.url, title: "", width: 600, height: 400, scrollY: 0, contentHeight: 400,
    bytes: 0, durationMs: 0, frameRev: 1, scriptsRun: 0, scriptsLoaded: 0, scriptsFailed: 0, moduleUrls: 0,
    modulesLinked: 0, esmSupported: true, mutations: 0, scriptError: null, audio: [pcm],
  }]]);
}

function wave(second: number): AudioReply {
  const samples = Buffer.alloc(4000);
  for (let i = 0; i < 1000; i++) samples.writeFloatLE(second * 1000 + i, i * 4);
  return { kind: "audioReply", sampleRate: 1000, channels: 1, samples };
}

interface Packet {
  readonly kind: number;
  readonly bytes: Buffer;
  readonly rate: number | undefined;
  readonly channels: number | undefined;
  readonly id: number | undefined;
}

void test("native audio applies device consumption as credit and changes volume without dropping the queue", async (t) => {
  const packets: Packet[] = [];
  const audio = new NativeAudio((kind, bytes, rate, channels, id) => {
    packets.push({ kind, bytes: Buffer.from(bytes), rate, channels, id });
  }, (_tab, _key, second) => Promise.resolve(wave(second)), () => {});
  t.after(() => audio.close());

  audio.line("audio-device", ["coreaudio", "44100", "2", "1024", "0", "0", "test"]);
  audio.update([tab], frames(playback));
  await setImmediate();
  const [config, initial] = packets;
  assert.ok(config && initial);
  assert.deepEqual([config.kind, config.rate, config.channels], [5, 1000, 1]);
  assert.deepEqual([initial.kind, initial.id, initial.bytes.length, initial.bytes.readFloatLE(), initial.bytes.readFloatLE(1396)],
    [6, config.id, 1400, 100, 449]);

  audio.line("audio-state", [String(config.id), "350", "100", "0"]);
  const additional = packets.filter((packet) => packet.kind === 6 && packet !== initial);
  assert.deepEqual(additional.map((packet) => [packet.id, packet.bytes.length, packet.bytes.readFloatLE()]), [
    [config.id, 2200, 450], [config.id, 2400, 1000],
  ]);
  audio.update([tab], frames({ ...playback, volume: 0.25 }));
  const gain = packets.find((packet) => packet.kind === 5 && packet !== config);
  assert.ok(gain);
  assert.deepEqual([gain.id, gain.bytes.readFloatLE(4)], [config.id, 0.25]);
  audio.update([tab], frames({ ...playback, playing: false }));
  assert.deepEqual([packets.at(-1)?.kind, packets.at(-1)?.id], [7, config.id]);
});

void test("native video position accounts for output buffers after SDL has mixed the audio", async (t) => {
  const packets: Packet[] = [];
  const audio = new NativeAudio((kind, bytes, rate, channels, id) => {
    packets.push({ kind, bytes: Buffer.from(bytes), rate, channels, id });
  }, (_tab, _key, second) => Promise.resolve(wave(second)), () => {});
  t.after(() => audio.close());

  audio.line("audio-queue-depth", ["3072", "44100"]);
  audio.line("audio-device-latency", ["0.01576"]);
  audio.line("audio-device", ["coreaudio", "44100", "2", "1024", "0", "0", "test"]);
  audio.update([tab], frames(playback));
  await setImmediate();
  const id = String(packets[0]?.id);

  audio.line("audio-state", [id, "350", "100", "0", "15000"]);
  const afterMix = audio.position(tab.id, playback.key, playback.revision);
  assert.ok(afterMix?.reported);
  assert.ok(Math.abs(afterMix.mediaTime - (0.365 - 3072 / 44100 - 0.01576)) <= 0.01);

  audio.line("audio-state", [id, "600", "0", "0"]);
  const draining = audio.position(tab.id, playback.key, playback.revision);
  assert.ok(draining && draining.mediaTime < 0.69);
  await sleep(90);
  audio.line("audio-state", [id, "600", "0", "0"]);
  assert.equal(audio.position(tab.id, playback.key, playback.revision)?.mediaTime, 0.7);
});

void test("natural audio completion drains submitted samples while a pause drops the existing queue", async (t) => {
  const packets: Packet[] = [];
  const audio = new NativeAudio((kind, bytes, rate, channels, id) => {
    packets.push({ kind, bytes: Buffer.from(bytes), rate, channels, id });
  }, (_tab, _key, second) => Promise.resolve(wave(second)), () => {});
  t.after(() => audio.close());
  audio.line("audio-device", ["coreaudio", "44100", "2", "1024", "0", "0", "test"]);
  const short = { ...playback, bufferedEnd: 0.25, streamEnd: "known" as const };
  audio.update([tab], frames(short));
  await setImmediate();
  const id = packets[0]?.id;
  assert.deepEqual(packets.map(({ kind, bytes }) => [kind, bytes.length]), [[5, 8], [6, 600], [21, 0]]);
  audio.update([tab], frames({ ...short, playing: false, streamEnd: "reached" }));
  audio.line("audio-state", [String(id), "150", "25", "0"]);
  assert.equal(packets.some((packet) => packet.kind === 7), false);
  audio.line("audio-state", [String(id), "150", "0", "0"]);
  assert.deepEqual([packets.at(-1)?.kind, packets.at(-1)?.id], [7, id]);

  const nextTrack = packets.length;
  audio.update([tab], frames(short));
  await setImmediate();
  const configuredAgain = packets[nextTrack]?.id;
  assert.notEqual(configuredAgain, id);
  audio.update([tab], frames({ ...short, playing: false }));
  assert.deepEqual([packets.at(-1)?.kind, packets.at(-1)?.id], [7, configuredAgain]);
});

void test("native audio discards PCM from earlier revisions and stops output while a tab navigates", async (t) => {
  const packets: Packet[] = [];
  let finishOld!: (pcm: AudioReply) => void;
  const old = new Promise<AudioReply>((resolve) => { finishOld = resolve; });
  const audio = new NativeAudio((kind, bytes, rate, channels, id) => {
    packets.push({ kind, bytes: Buffer.from(bytes), rate, channels, id });
  }, (_tab, _key, second) => second === 0 ? old : Promise.resolve(wave(second)), () => {});
  t.after(() => audio.close());

  audio.update([tab], frames(playback));
  audio.update([tab], frames({ ...playback, revision: 1, time: 4.2 }));
  await setImmediate();
  assert.equal(packets.length, 0);
  audio.line("audio-device", ["coreaudio", "44100", "2", "1024", "0", "0", "test"]);
  finishOld(wave(0));
  await setImmediate();
  const chunks = packets.filter((packet) => packet.kind === 6);
  assert.equal(chunks.length, 1);
  assert.equal(chunks[0]?.bytes.readFloatLE(), 4200);
  audio.update([{ ...tab, loading: true }], frames({ ...playback, revision: 1, time: 4.2 }));
  assert.deepEqual([packets.at(-1)?.kind, packets.at(-1)?.id], [7, chunks[0]?.id]);
});

void test("native audio reopens an unavailable device and uses the current track position", { timeout: 5000 }, async (t) => {
  const packets: Packet[] = [];
  let poll!: () => void;
  const reopening = new Promise<void>(resolve => { poll = resolve; });
  const audio = new NativeAudio((kind, bytes, rate, channels, id) => {
    packets.push({ kind, bytes: Buffer.from(bytes), rate, channels, id });
    if (kind === 8) poll();
  }, (_tab, _key, second) => Promise.resolve(wave(second)), () => {});
  t.after(() => audio.close());

  audio.line("audio-error", ["0", "Device unavailable"]);
  audio.update([tab], frames(playback));
  await setImmediate();
  assert.equal(packets.length, 0);
  await reopening;
  audio.update([tab], frames({ ...playback, time: 4.2 }));
  await setImmediate();
  assert.deepEqual(packets.map(packet => packet.kind), [8]);
  audio.line("audio-device", ["disk", "44100", "2", "1024", "0", "0", "test"]);
  assert.deepEqual(packets.map(packet => packet.kind), [8, 5, 6]);
  assert.equal(packets[2]?.bytes.readFloatLE(), 4200);
});

void test("native playback resumes with a fresh track after device loss and measures poll uncertainty", async t => {
  const packets: Packet[] = [];
  const events: Record<string, unknown>[] = [];
  const audio = new NativeAudio((kind, bytes, rate, channels, id) => {
    packets.push({ kind, bytes: Buffer.from(bytes), rate, channels, id });
  }, (_tab, _key, second) => Promise.resolve(wave(second)), (event, fields) => events.push({ event, ...fields }));
  t.after(() => audio.close());
  audio.line("audio-device", ["disk", "44100", "2", "1024", "0", "0", "test"]);
  audio.update([tab], frames(playback));
  await sleep(80);
  const id = String(packets.find(p => p.kind === 5)?.id);
  const token = String(packets.find(p => p.kind === 8)?.id);
  audio.line("audio-state", [id, "350", "100", "1", "0", "10000000", token]);
  audio.line("audio-output", ["1", "1", "250", "50", "0", "10001000", token]);
  assert.ok(events.some(e => e["event"] === "audio-clock" && Number(e["uncertaintyMs"]) >= 0));
  assert.ok(events.some(e => e["event"] === "audio-short-read" && e["count"] === 1));
  audio.line("audio-error", ["0", "removed"]);
  audio.line("audio-device", ["disk", "44100", "2", "1024", "0", "0", "test"]);
  await setImmediate();
  const restarted = packets.filter(p => p.kind === 6).at(-1);
  assert.notEqual(String(restarted?.id), id);
  assert.equal(restarted?.bytes.readFloatLE(), 350);
});
