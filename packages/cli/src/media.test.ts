import { mergeTimeline } from "./media-fragments.js";
/**
 * RFC 0035 — `<video>`/`<audio>`: decoder bridge (pure-TS WAV + ffmpeg
 * subprocess) and the MediaEngine state machine behind the HTMLMediaElement
 * IDL surface. Under test: probe/decode round-trips, resource selection
 * (`src` + `<source>` with type/media filters), the event sequence, the
 * playback clock on the virtual loop, seek/loop/pause semantics, error
 * codes, and the paint-frame channel.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { FineSession } from "./fine.js";
import { runScriptsOnSession } from "./event-loop.js";
import { bufferedVideoFrames, readVideoFrame, setVideoFrameClock } from "./media-video.js";
import { pcmBatchWindow } from "./media-pcm.js";
import { MEDIA_INITIAL_RANGE, RangedMediaSource, rangedDecoderArgs, type MediaByteRange } from "./media-range.js";
import {
  MediaEngine,
  canPlayMime,
  defaultMediaDecoders,
  ffmpegDecoder,
  wavDecoder,
  type MediaDecoder,
} from "./media.js";

const PAGE = "https://example.com/app.html";

void test("the decoder reads through delayed HTTP range blocks without a premature EOF", async () => {
  const blockSize = MEDIA_INITIAL_RANGE.end + 1;
  const bytes = new Uint8Array(3 * blockSize + 13);
  for (let block = 0; block < 4; block++) bytes.fill(block + 1, block * blockSize, (block + 1) * blockSize);
  const response = ({ start, end }: MediaByteRange) => ({
    bytes: bytes.subarray(start, end + 1),
    status: 206,
    contentRange: `bytes ${start}-${end}/${bytes.length}`,
  });
  const requests: MediaByteRange[] = [];
  const source = RangedMediaSource.open(response(MEDIA_INITIAL_RANGE), async (range) => {
    requests.push(range);
    if (range.start === blockSize) await new Promise<void>((resolve) => setTimeout(resolve, 20));
    return response(range);
  })!;
  try {
    const url = await source.decoderUrl();
    const start = blockSize - 3;
    const end = 2 * blockSize + 5;
    const middle = await fetch(url, { headers: { range: `bytes=${start}-${end}` } });
    assert.equal(middle.status, 206);
    assert.equal(middle.headers.get("content-range"), `bytes ${start}-${end}/${bytes.length}`);
    assert.deepEqual(new Uint8Array(await middle.arrayBuffer()), bytes.subarray(start, end + 1));
    const tail = await fetch(url, { headers: { range: `bytes=${end}-` } });
    assert.equal(tail.headers.get("content-range"), `bytes ${end}-${bytes.length - 1}/${bytes.length}`);
    assert.deepEqual(new Uint8Array(await tail.arrayBuffer()), bytes.subarray(end));
    assert.deepEqual(requests, [
      { start: blockSize, end: 2 * blockSize - 1 },
      { start: 2 * blockSize, end: 3 * blockSize - 1 },
      { start: 3 * blockSize, end: bytes.length - 1 },
    ]);
  } finally {
    source.close();
  }
});

/** Synthesize a real RIFF/WAVE resource — 16-bit PCM sine, no fixtures. */
function makeWav(seconds = 0.3, rate = 8000, channels = 1): Uint8Array {
  const frames = Math.floor(seconds * rate);
  const dataSize = frames * channels * 2;
  const out = new Uint8Array(44 + dataSize);
  const dv = new DataView(out.buffer);
  const w32 = (o: number, v: number): void => dv.setUint32(o, v, true);
  const w16 = (o: number, v: number): void => dv.setUint16(o, v, true);
  const tag = (o: number, s: string): void => {
    for (let i = 0; i < 4; i++) out[o + i] = s.charCodeAt(i);
  };
  tag(0, "RIFF");
  w32(4, 36 + dataSize);
  tag(8, "WAVE");
  tag(12, "fmt ");
  w32(16, 16);
  w16(20, 1); // PCM
  w16(22, channels);
  w32(24, rate);
  w32(28, rate * channels * 2); // byteRate
  w16(32, channels * 2); // block align
  w16(34, 16);
  tag(36, "data");
  w32(40, dataSize);
  for (let i = 0; i < frames * channels; i++) {
    dv.setInt16(44 + i * 2, Math.round(Math.sin(i / 8) * 12000), true);
  }
  return out;
}

/** ffmpeg-generated mp4 (testsrc+sine) — skipped when ffmpeg is absent. */
function makeMp4(seconds = 0.4, keyframes?: number): Uint8Array | null {
  // mp4 needs a seekable mux target — route through a temp file.
  const dir = mkdtempSync(join(tmpdir(), "media-test-"));
  const p = join(dir, "clip.mp4");
  try {
    execFileSync(
      "ffmpeg",
      [
        "-v", "error",
        "-f", "lavfi", "-i", `testsrc=size=64x48:duration=${seconds}:rate=10`,
        "-f", "lavfi", "-i", `sine=frequency=330:duration=${seconds}:sample_rate=8000`,
        "-pix_fmt", "yuv420p",
        ...(keyframes ? ["-g", String(keyframes), "-bf", "0"] : []),
        "-shortest",
        p,
      ],
      { stdio: "ignore" },
    );
    return new Uint8Array(readFileSync(p));
  } catch {
    return null;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const FF = ffmpegDecoder();
const MP4 = FF === null ? null : makeMp4();

void test("AAC PCM windows preserve every sample at a six-second batch boundary", async (t) => {
  if (FF === null) {
    t.skip("ffmpeg or ffprobe not available");
    return;
  }
  const directory = mkdtempSync(join(tmpdir(), "shia-pcm-boundary-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, "clip.mp4");
  try {
    execFileSync("ffmpeg", [
      "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=96x64:rate=25:duration=10",
      "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=48000:duration=10.005333333",
      "-map", "0:v:0", "-map", "1:a:0", "-map", "1:a:0", "-c:v", "libx264", "-pix_fmt", "yuv420p",
      "-bf", "2", "-c:a", "aac", "-ac", "2", "-use_editlist", "0", path,
    ], { stdio: "ignore" });
  } catch {
    t.skip("ffmpeg H.264 or AAC encoder is unavailable");
    return;
  }
  const bytes = new Uint8Array(readFileSync(path));
  const audio = (await FF.probe(bytes))?.audio;
  assert.deepEqual(audio, { sampleRate: 48000, channels: 2 });
  assert.ok(audio && typeof FF.streamAudioWindows === "function");
  const controller = new AbortController();
  t.after(() => controller.abort());
  const windows = FF.streamAudioWindows(bytes, 0, 6, audio, controller.signal);
  const lengths: number[] = [];
  for await (const window of windows) lengths.push(window.samples.length);
  assert.deepEqual(lengths, Array.from({ length: 6 }, () => 96000));
  const next = await FF.decodeAudioWindow?.(bytes, 6, 1, audio);
  assert.equal(next?.samples.length, 96000);
  assert.ok(next.samples.some((sample) => Math.abs(sample) > 0.04));
});

void test("streaming video publishes complete timestamped frames across the decoder thread", async (t) => {
  if (FF === null || MP4 === null) {
    t.skip("ffmpeg or ffprobe not available");
    return;
  }
  const probe = await FF.probe(MP4);
  assert.ok(probe?.video);
  const split = Math.floor(MP4.length / 2);
  const tail = new Uint8Array(new SharedArrayBuffer(MP4.length - split));
  tail.set(MP4.subarray(split));
  const stream = FF.streamVideoParts?.([MP4.subarray(0, split), tail], 0.1, probe.video, 10);
  assert.ok(stream);
  t.after(() => stream.close());
  assert.equal(await stream.firstFrame, true);
  assert.ok(stream.nextTime > stream.ring.start);
  const deadline = performance.now() + 2000;
  while (stream.nextTime < 0.3 && performance.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const first = stream.takeThrough(0.1);
  const second = stream.takeThrough(0.2);
  assert.equal(first?.time, 0.1);
  assert.equal(second?.time, 0.2);
  assert.equal(second.image.pixels.length, 64 * 48 * 4);
  assert.notDeepEqual(first.image.pixels, second.image.pixels);
  assert.equal(stream.takeThrough(0.15), undefined);
  stream.close();
  assert.equal(stream.takeThrough(1), undefined);
});

void test("the compositor can release decoder capacity without a document paint", async (t) => {
  const bytes = FF === null ? null : makeMp4(2);
  if (FF === null || bytes === null) {
    t.skip("ffmpeg or ffprobe not available");
    return;
  }
  const probe = await FF.probe(bytes);
  assert.ok(probe?.video);
  const stream = FF.streamVideo?.(bytes, 0, probe.video, 10);
  assert.ok(stream);
  t.after(() => stream.close());
  const deadline = performance.now() + 3000;
  while (stream.nextTime < 1 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.deepEqual(bufferedVideoFrames(stream.ring), [0, 1]);
  assert.equal(readVideoFrame(stream.ring, 0)?.time, 0);
  setVideoFrameClock(stream.ring, 0.4);
  assert.equal(stream.takeThrough(0.8)?.time, 0.4);
  assert.equal(readVideoFrame(stream.ring, 0.8)?.time, 0.8);
  while (stream.nextTime < 1.5 && performance.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(readVideoFrame(stream.ring, 0), undefined);
  assert.equal(readVideoFrame(stream.ring, 1.3)?.time, 1.3);
  setVideoFrameClock(stream.ring, 1.9);
  while (!stream.finished && performance.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(stream.finished, true);
  assert.equal(stream.takeThrough(1.9)?.time, 1.9);
  assert.equal(readVideoFrame(stream.ring, 1.5)?.time, 1.5);
});

// ---------------------------------------------------------------------------
// Decoder units
// ---------------------------------------------------------------------------

void test("wav decoder: probe reads fmt+data chunks, decodeAudio yields interleaved PCM", async () => {
  const bytes = makeWav(0.25, 8000);
  const d = wavDecoder();
  const probe = await d.probe(bytes);
  assert.ok(probe !== null);
  assert.equal(probe.durationSec, 0.25);
  assert.equal(probe.audio?.sampleRate, 8000);
  assert.equal(probe.audio?.channels, 1);
  assert.equal(probe.mime, "audio/wav");
  const pcm = await d.decodeAudio?.(bytes);
  assert.ok(pcm !== null && pcm !== undefined);
  assert.equal(pcm.sampleRate, 8000);
  assert.equal(pcm.samples.length, 2000); // 0.25s * 8000Hz * 1ch
  assert.ok(Math.abs(pcm.samples[4]!) > 0.1); // real sine, not silence
});

void test("wav decoder: rejects non-WAVE bytes", async () => {
  assert.equal(await wavDecoder().probe(new Uint8Array([1, 2, 3, 4])), null);
});

void test("ffmpeg bridge: probe video+audio, frameAt returns RGBA, decodeAudio PCM", async (t) => {
  if (FF === null || MP4 === null) {
    t.skip("ffmpeg/ffprobe not on PATH");
    return;
  }
  const probe = await FF.probe(MP4);
  assert.ok(probe !== null);
  assert.ok(Math.abs(probe.durationSec - 0.4) < 0.15, `duration ${probe.durationSec}`);
  assert.equal(probe.video?.width, 64);
  assert.equal(probe.video?.height, 48);
  assert.equal(probe.audio?.sampleRate, 8000);
  const frame = await FF.frameAt?.(MP4, 0.1, probe);
  assert.ok(frame !== null && frame !== undefined);
  assert.equal(frame.width, 64);
  assert.equal(frame.height, 48);
  assert.equal(frame.pixels.length, 64 * 48 * 4);
  const audio = await FF.decodeAudio?.(MP4);
  assert.ok(audio !== null && audio !== undefined);
  assert.ok(audio.samples.length > 2000);
});

void test("canPlayType honors the live decoder set", () => {
  const all = defaultMediaDecoders();
  assert.equal(canPlayMime("audio/wav", all), "maybe");
  assert.equal(canPlayMime('audio/wav; codecs="pcm"', all), "probably");
  assert.equal(canPlayMime("text/plain", all), "");
  const wavOnly = [wavDecoder()];
  assert.equal(canPlayMime("video/mp4", wavOnly), "");
  assert.equal(canPlayMime("audio/mpeg", wavOnly), "");
});

// ---------------------------------------------------------------------------
// MediaEngine + element IDL (through the real sandbox)
// ---------------------------------------------------------------------------

function engineFor(
  session: FineSession,
  files: ReadonlyMap<string, Uint8Array>,
  extra: { allowed?: (u: string) => boolean; decoders?: readonly MediaDecoder[] } = {},
): MediaEngine {
  return new MediaEngine({
    dom: () => session.dom,
    baseUrl: () => session.url,
    setAttribute: (id, n, v) => session.setAttribute(id, n, v),
    removeAttribute: (id, n) => session.removeAttribute(id, n),
    fetchMedia: (u) => {
      const b = files.get(u);
      return Promise.resolve(b === undefined ? null : { bytes: b });
    },
    ...(extra.allowed !== undefined ? { mediaAllowed: extra.allowed } : {}),
    ...(extra.decoders !== undefined ? { decoders: [...extra.decoders] } : {}),
  });
}

interface MediaRun {
  readonly sandbox: Record<string, unknown>;
  readonly drain: () => void;
  readonly engine: MediaEngine;
}

function runMedia(
  html: string,
  script: string,
  files: ReadonlyMap<string, Uint8Array>,
  extra: { allowed?: (u: string) => boolean; decoders?: readonly MediaDecoder[] } = {},
): MediaRun {
  const session = new FineSession(html, PAGE);
  const engine = engineFor(session, files, extra);
  const r = runScriptsOnSession(session, [script], new Map(), { media: engine });
  assert.equal(r.error, null);
  return { sandbox: r.sandbox as Record<string, unknown>, drain: () => { void r.drain?.(); }, engine };
}

const WAV_URL = "https://example.com/tone.wav";
const MP4_URL = "https://example.com/clip.mp4";

void test("the media engine releases decoded PCM before a slow batch ends and cancels obsolete windows", { timeout: 5000 }, async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "shia-pcm-windows-"));
  const binary = join(directory, "ffmpeg");
  const release = join(directory, "release");
  const reset = join(directory, "reset");
  const stopped = join(directory, "stopped");
  writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
if (process.argv.includes("-version")) process.exit(0);
if (process.argv.includes("-show_streams")) {
  process.stdout.write(JSON.stringify({ format: { duration: "2.25" },
    streams: [{ codec_type: "audio", sample_rate: "8", channels: 1 }] }));
} else {
  const samples = Buffer.alloc(18 * 4);
  for (let i = 0; i < 18; i++) samples.writeFloatLE(i / 32, i * 4);
  const afterReset = fs.existsSync(${JSON.stringify(reset)});
  process.on("SIGTERM", () => {
    if (afterReset) fs.writeFileSync(${JSON.stringify(stopped)}, "");
    process.exit(0);
  });
  process.stdout.write(samples.subarray(0, 7));
  setImmediate(() => process.stdout.write(samples.subarray(7, 32)));
  const timer = setInterval(() => {
    if (fs.existsSync(${JSON.stringify(release)})) {
      clearInterval(timer);
      process.stdout.end(samples.subarray(32));
    }
  }, 5);
}
`, { mode: 0o700 });
  const decoder = ffmpegDecoder({ ffmpeg: binary, ffprobe: binary });
  assert.ok(decoder);
  const { engine } = runMedia('<audio src="/clip.mp4"></audio>', "", new Map([[MP4_URL, new Uint8Array([1])]]),
    { decoders: [decoder] });
  t.after(() => {
    engine.dispose();
    rmSync(directory, { recursive: true, force: true });
  });
  const state = engine.state(engine.collect()[0]!);
  await engine.ensureLoaded(state);
  await engine.play(state);
  const initial = engine.audioWindow(state.audioKey, 0);
  const following = engine.audioWindow(state.audioKey, 1);
  let rendererReceived = false;
  void following.then(() => { rendererReceived = true; });
  const tail = engine.audioWindow(state.audioKey, 2);
  const first = await initial;
  assert.deepEqual(Array.from(first?.samples ?? []), Array.from({ length: 8 }, (_, frame) => frame / 32));
  assert.equal(existsSync(release), false);
  const offer = [...engine.audioBatches()][0];
  assert.ok(offer);
  writeFileSync(release, "");
  const deadlineForWorker = performance.now() + 1000;
  let produced = pcmBatchWindow(offer.batch, 1);
  while (produced === undefined && performance.now() < deadlineForWorker) {
    produced = pcmBatchWindow(offer.batch, 1);
  }
  assert.equal(rendererReceived, false);
  assert.deepEqual(Array.from(produced?.samples ?? []),
    Array.from({ length: 8 }, (_, frame) => (frame + 8) / 32));
  assert.deepEqual(Array.from((await following)?.samples ?? []), Array.from({ length: 8 }, (_, frame) => (frame + 8) / 32));
  assert.deepEqual(Array.from((await tail)?.samples ?? []), [0.5, 17 / 32]);
  assert.equal(pcmBatchWindow(offer.batch, 2, true), null);

  rmSync(release);
  writeFileSync(reset, "");
  engine.load(state, false);
  await engine.ensureLoaded(state);
  assert.ok(await engine.audioWindow(state.audioKey, 0));
  const pending = engine.audioWindow(state.audioKey, 1);
  engine.load(state, false);
  assert.equal(await pending, null);
  const deadline = performance.now() + 1000;
  while (!existsSync(stopped) && performance.now() < deadline) await new Promise((done) => setTimeout(done, 10));
  assert.ok(existsSync(stopped));
});

void test("recorded MSE playback waits for its startup buffer and then resolves play", async (t) => {
  const run = runMedia("<video></video>", `
    const video = document.querySelector('video');
    const source = new MediaSource();
    video.src = URL.createObjectURL(source);
    source.addEventListener('sourceopen', () => {
      source.duration = 20;
      const buffer = source.addSourceBuffer('video/mp4');
      buffer.appendBuffer(new Uint8Array([0,0,0,8,109,111,111,118,0,0,0,8,109,100,97,116]));
      globalThis.appendMore = () => buffer.appendBuffer(new Uint8Array([0,0,0,8,109,100,97,116]));
    });
    video.play().then(() => { globalThis.started = true; });
  `, new Map(), { decoders: [{ name: "ffmpeg", probe(bytes) {
    return Promise.resolve({ durationSec: bytes.length >= 24 ? 10 : 5, video: { width: 1, height: 1 } });
  } }] });
  t.after(() => run.engine.dispose());
  await new Promise<void>((resolve) => setImmediate(resolve));
  run.drain();
  const state = run.engine.state(run.engine.collect()[0]!);
  assert.equal(state.bufferedEnd, 5);
  assert.equal(run.engine.needsVideoData(6000), true);
  assert.equal(state.clockStartMs, null);
  assert.equal(run.sandbox["started"], undefined);
  const appendMore = run.sandbox["appendMore"] as () => void;
  appendMore();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(state.bufferedEnd, 10);
  assert.notEqual(state.clockStartMs, null);
  run.drain();
  assert.equal(run.sandbox["started"], true);
});

for (const tail of [0, 0.015]) void test(`MSE playback resumes at a drained boundary after both tracks advance (tail ${tail})`, { timeout: 5000 }, async (t) => {
  const run = runMedia("<video></video>", `
    const video = document.querySelector("video");
    const source = new MediaSource();
    video.src = URL.createObjectURL(source);
    globalThis.events = [];
    for (const type of ["play", "playing", "waiting"]) {
      video.addEventListener(type, () => events.push([type, video.currentTime]));
    }
    let initialize;
    globalThis.initialized = new Promise(resolve => { initialize = resolve; });
    source.addEventListener("sourceopen", () => {
      source.duration = 90;
      const videoTrack = source.addSourceBuffer("video/mp4");
      const audioTrack = source.addSourceBuffer("audio/mp4");
      const initial = new Uint8Array([0,0,0,8,109,111,111,118,0,0,0,8,109,100,97,116]);
      const next = new Uint8Array([0,0,0,8,109,100,97,116]);
      const append = (track, bytes) => new Promise(resolve => {
        track.addEventListener("updateend", resolve, { once: true });
        track.appendBuffer(bytes);
      });
      initialize(Promise.all([append(videoTrack, initial), append(audioTrack, initial)]));
      globalThis.appendVideo = () => append(videoTrack, next);
      globalThis.appendAudio = () => append(audioTrack, next);
    });
    video.play();
  `, new Map(), { decoders: [{
    name: "ffmpeg",
    probe: (bytes, mime) => Promise.resolve({
      durationSec: bytes.length === 16 ? 10 + (mime?.startsWith("audio/") ? tail : 0) : 15,
      ...(mime?.startsWith("audio/")
        ? { audio: { channels: 1, sampleRate: 48000 } }
        : { video: { width: 1, height: 1 } }),
    }),
  }] });
  t.after(() => run.engine.dispose());
  await run.sandbox["initialized"];
  const state = run.engine.state(run.engine.collect()[0]!);
  const position = () => run.engine.currentTime(state);
  const events = () => Array.from(run.sandbox["events"] as [string, number][], (event) => Array.from(event));
  run.drain();
  assert.equal(position(), 10);
  assert.equal(state.clockStartMs, null);
  assert.equal(run.engine.waitingForSegment(), true);
  assert.deepEqual(events(), [["play", 0], ["waiting", 0], ["playing", 0], ["waiting", 10]]);

  await (run.sandbox["appendVideo"] as () => Promise<void>)();
  run.drain();
  assert.equal(state.bufferedEnd, 10 + tail);
  assert.equal(state.clockStartMs, null);
  assert.equal(run.engine.waitingForSegment(), true);
  await (run.sandbox["appendAudio"] as () => Promise<void>)();
  assert.equal(state.bufferedEnd, 15);
  assert.equal(position(), 10);
  assert.notEqual(state.clockStartMs, null);
  assert.equal(run.engine.waitingForSegment(), false);
  assert.deepEqual(events(), [["play", 0], ["waiting", 0], ["playing", 0], ["waiting", 10], ["playing", 10]]);
  run.drain();
  assert.equal(position(), 15);
});

void test("MSE prepares the appended video range before the previous frame ring drains", async (t) => {
  const session = new FineSession("<video></video>", PAGE);
  let now = 0;
  const starts: number[] = [];
  const closed: number[] = [];
  const engine = engineFor(session, new Map(), { decoders: [{
    name: "ffmpeg",
    probe(bytes) {
      return Promise.resolve({ durationSec: (bytes.length - 8) * 5 / 8,
        video: { width: 1, height: 1, frameRate: 25, opaque: true } });
    },
    streamVideo(_bytes, start) {
      starts.push(start);
      return {
        ring: { start, width: 1, height: 1, frameRate: 25, slots: 2, history: 1, buffer: new SharedArrayBuffer(32) },
        finished: false,
        drained: false,
        nextTime: start + 0.08,
        takeThrough: time => start > 0 && time >= start
          ? { time: start, image: { width: 1, height: 1, pixels: new Uint8ClampedArray([1, 2, 3, 255]) } } : undefined,
        close: () => { closed.push(start); },
      };
    },
  }] });
  t.after(() => engine.dispose());
  engine.bindRuntime({ emit: () => undefined, clock: {
    now: () => now, setTimeout: () => 1, clearTimeout: () => undefined,
  } });
  const { MediaSource, URL } = engine.sourceGlobals;
  const source = new MediaSource();
  const id = engine.collect()[0]!;
  session.setAttribute(id, "src", URL.createObjectURL(source as unknown as Blob));
  const state = engine.state(id);
  await engine.ensureLoaded(state);
  const buffer = source.addSourceBuffer("video/mp4");
  const append = async (bytes: number[]): Promise<void> => {
    const updated = new Promise<void>((done) => buffer.addEventListener("updateend", () => done(), { once: true }));
    buffer.appendBuffer(new Uint8Array(bytes));
    await updated;
  };
  const data = [0, 0, 0, 8, 109, 100, 97, 116];
  await append([0, 0, 0, 8, 109, 111, 111, 118, ...data]);
  await engine.play(state);
  assert.deepEqual(starts, [0]);
  await append(data);
  assert.equal(state.bufferedEnd, 10);
  assert.deepEqual(starts, [0, 5]);
  await append(data);
  assert.equal(state.bufferedEnd, 15);
  assert.deepEqual(starts, [0, 5]);
  assert.deepEqual(closed, []);
  now = 5100;
  await engine.materializePlaying();
  assert.equal(state.paintTime, 5);
  assert.deepEqual(engine.audioPlayback(), []);
  const presentation = engine.videoPresentation()?.playback;
  assert.equal(presentation?.track.playing, true);
  assert.equal(presentation?.ring.start, 5);
  assert.equal(presentation?.nextRing?.start, 10);
  assert.deepEqual(closed, [0]);
  assert.deepEqual(starts, [0, 5, 10]);
  engine.dispose();
  assert.deepEqual(closed, [0, 5, 10]);
});

void test("media element: play() loads through events, ends on the loop clock", async (t) => {
  if (MP4 === null) {
    t.skip("ffmpeg not available");
    return;
  }
  const files = new Map([[MP4_URL, MP4]]);
  const { sandbox, drain, engine } = runMedia(
    `<video id=v src="${MP4_URL}"></video>`,
    `
      const v = document.getElementById("v");
      const quality = v.getVideoPlaybackQuality();
      globalThis.quality = quality instanceof VideoPlaybackQuality && quality.totalVideoFrames === 0 &&
        quality.droppedVideoFrames === 0 && quality !== v.getVideoPlaybackQuality();
      globalThis.log = [];
      for (const ev of ["loadstart","durationchange","loadedmetadata","loadeddata","canplay","canplaythrough","play","playing","ended","timeupdate","pause"]) {
        v.addEventListener(ev, () => { log.push(ev); });
      }
      globalThis.done = v.play().then(() => { globalThis.playing = { paused: v.paused, w: v.videoWidth, h: v.videoHeight, dur: v.duration, ct: v.currentTime }; });
    `,
    files,
  );
  await (sandbox["done"] as Promise<void>);
  const playing = sandbox["playing"] as { paused: boolean; w: number; h: number; dur: number; ct: number };
  assert.equal(sandbox["quality"], true);
  assert.equal(playing.paused, false);
  assert.equal(engine.isPlaying(), true, "a playing video owns the repaint clock");
  assert.equal(playing.w, 64);
  assert.equal(playing.h, 48);
  assert.ok(Math.abs(playing.dur - 0.4) < 0.15);
  const log = sandbox["log"] as string[];
  // Spec order: fetch lifecycle events, then play, then playing.
  for (const want of ["loadstart", "durationchange", "loadedmetadata", "loadeddata", "canplay", "canplaythrough", "play", "playing"]) {
    assert.ok(log.includes(want), `missing ${want} in ${log.join(",")}`);
  }
  assert.ok(log.indexOf("loadstart") < log.indexOf("loadedmetadata"));
  assert.ok(log.indexOf("loadedmetadata") < log.indexOf("canplay"));
  assert.ok(log.indexOf("play") < log.indexOf("playing"));
  // Pump the loop — the 0.4s clip ends and `timeupdate` ticks on the way.
  drain();
  assert.ok(log.includes("ended"), `no ended in ${log.join(",")}`);
  assert.ok(log.includes("timeupdate"), `no timeupdate in ${log.join(",")}`);
  assert.equal(engine.isPlaying(), false, "ended video no longer drives media repaints");
});

void test("media element: pause() freezes the clock; seek clamps and events fire", async (t) => {
  if (MP4 === null) {
    t.skip("ffmpeg not available");
    return;
  }
  const files = new Map([[MP4_URL, MP4]]);
  const { sandbox, drain } = runMedia(
    `<audio id=a src="${MP4_URL}"></audio>`,
    `
      const a = document.getElementById("a");
      globalThis.log = [];
      for (const ev of ["seeking","seeked","timeupdate","pause","play","playing","ended"]) {
        a.addEventListener(ev, () => log.push(ev));
      }
      globalThis.done = a.play().then(() => {
        a.pause();
        a.currentTime = 0.2;
        globalThis.ranges = a.played.length;
        globalThis.snap = { paused: a.paused, ct: a.currentTime, dur: a.duration };
      });
    `,
    files,
  );
  await (sandbox["done"] as Promise<void>);
  const snap = sandbox["snap"] as { paused: boolean; ct: number; dur: number };
  assert.equal(snap.paused, true);
  assert.equal(sandbox["ranges"], 0);
  assert.ok(Math.abs(snap.ct - 0.2) < 0.01);
  const log = sandbox["log"] as string[];
  assert.ok(log.includes("pause"));
  assert.ok(log.includes("seeking"));
  assert.ok(log.includes("seeked"));
  assert.ok(log.indexOf("seeking") < log.indexOf("seeked"));
  // Paused media never reaches `ended`.
  drain();
  assert.equal((sandbox["log"] as string[]).includes("ended"), false);
});

void test("media element: <source> selection skips unplayable types; error on bad bytes", async () => {
  const wav = makeWav();
  const files = new Map([[WAV_URL, wav]]);
  // mp4 source unplayable under a wav-only decoder set → skipped to source #2.
  const session = new FineSession(
    `<audio id=a><source src="https://example.com/clip.mp4" type="video/mp4"><source src="${WAV_URL}"></audio>`,
    PAGE,
  );
  const engine = new MediaEngine({
    dom: () => session.dom,
    baseUrl: () => session.url,
    setAttribute: (id, n, v) => session.setAttribute(id, n, v),
    removeAttribute: (id, n) => session.removeAttribute(id, n),
    fetchMedia: (u) => {
      const b = files.get(u);
      return Promise.resolve(b === undefined ? null : { bytes: b });
    },
    decoders: [wavDecoder()],
  });
  const r = runScriptsOnSession(
    session,
    [
      `
        const a = document.getElementById("a");
        globalThis.log = [];
        a.addEventListener("loadedmetadata", () => log.push("meta:" + a.duration + ":" + a.currentSrc));
        globalThis.done = a.play();
      `,
    ],
    new Map(),
    { media: engine },
  );
  assert.equal(r.error, null);
  await ((r.sandbox as Record<string, unknown>)["done"] as Promise<void>);
  const log = (r.sandbox as Record<string, unknown>)["log"] as string[];
  assert.ok(log.some((x) => x.startsWith("meta:0.3")), `log=${log.join(",")}`);
  assert.ok(log.some((x) => x.includes("tone.wav")));

  // Corrupt bytes → MEDIA_ERR_DECODE(3) + error event.
  const bad = new Map([["https://example.com/bad.bin", new Uint8Array([9, 9, 9, 9])]]);
  const r2 = runMedia(
    `<audio id=a src="https://example.com/bad.bin"></audio>`,
    `
      const a = document.getElementById("a");
      a.addEventListener("error", () => { globalThis.errCode = a.error && a.error.code; });
      globalThis.done = a.play().catch((e) => { globalThis.playRej = e.name; });
    `,
    bad,
  );
  await (r2.sandbox["done"] as Promise<void>).catch(() => undefined);
  assert.equal(r2.sandbox["errCode"], 3);
  assert.equal(r2.sandbox["playRej"], "NotSupportedError");
});

void test("media element: loop replays; preload=none skips fetch; autoplay kicks", async (t) => {
  if (MP4 === null) {
    t.skip("ffmpeg not available");
    return;
  }
  // loop: ended never arrives; seeking/seeked do.
  const files = new Map([[MP4_URL, MP4]]);
  const { sandbox, drain } = runMedia(
    `<audio id=a src="${MP4_URL}" loop></audio>`,
    `
      const a = document.getElementById("a");
      globalThis.log = [];
      for (const ev of ["ended","seeking","seeked","playing"]) a.addEventListener(ev, () => log.push(ev));
      globalThis.done = a.play();
    `,
    files,
  );
  await (sandbox["done"] as Promise<void>);
  drain();
  const log = sandbox["log"] as string[];
  assert.ok(log.includes("seeking"), `no loop-seek in ${log.join(",")}`);
  assert.equal(log.includes("ended"), false);
  const a2 = sandbox;
  void a2;

  // preload="none" on a fresh page → prime() does not fetch.
  let fetched = 0;
  const session2 = new FineSession(`<video src="${MP4_URL}" preload="none"></video>`, PAGE);
  const engine2 = new MediaEngine({
    dom: () => session2.dom,
    baseUrl: () => session2.url,
    setAttribute: (id, n, v) => session2.setAttribute(id, n, v),
    removeAttribute: (id, n) => session2.removeAttribute(id, n),
    fetchMedia: (u) => {
      fetched += 1;
      const b = files.get(u);
      return Promise.resolve(b === undefined ? null : { bytes: b });
    },
  });
  await engine2.prime();
  assert.equal(fetched, 0);

  // autoplay inside a scripted doc — prime() drives load→play.
  const session3 = new FineSession(`<audio id=a src="${MP4_URL}" autoplay></audio>`, PAGE);
  const engine3 = new MediaEngine({
    dom: () => session3.dom,
    baseUrl: () => session3.url,
    setAttribute: (id, n, v) => session3.setAttribute(id, n, v),
    removeAttribute: (id, n) => session3.removeAttribute(id, n),
    fetchMedia: (u) => {
      const b = files.get(u);
      return Promise.resolve(b === undefined ? null : { bytes: b });
    },
  });
  const r3 = runScriptsOnSession(
    session3,
    [`const a=document.getElementById("a"); a.addEventListener("playing",()=>{globalThis.played=true;});`],
    new Map(),
    { media: engine3 },
  );
  await engine3.prime();
  await r3.drain?.();
  assert.equal((r3.sandbox as Record<string, unknown>)["played"], true);
  engine3.dispose();
});

void test("media-src gate refuses disallowed media URLs", async () => {
  const files = new Map([[WAV_URL, makeWav()]]);
  const { sandbox } = runMedia(
    `<audio id=a src="${WAV_URL}"></audio>`,
    `
      const a = document.getElementById("a");
      a.addEventListener("error", () => { globalThis.errCode = a.error && a.error.code; });
      globalThis.done = a.play().catch((e) => { globalThis.playRej = e.name; });
    `,
    files,
    { allowed: () => false },
  );
  await (sandbox["done"] as Promise<void>).catch(() => undefined);
  assert.equal(sandbox["errCode"], 4);
});

void test("video frames land on engine.frames() after materialize", async (t) => {
  if (MP4 === null) {
    t.skip("ffmpeg not available");
    return;
  }
  const files = new Map([[MP4_URL, MP4]]);
  const session = new FineSession(`<video id=v src="${MP4_URL}"></video>`, PAGE);
  const engine = engineFor(session, files);
  const r = runScriptsOnSession(
    session,
    [`const v=document.getElementById("v"); globalThis.done=v.load ? (v.play(), Promise.resolve()) : Promise.resolve();`],
    new Map(),
    { media: engine },
  );
  assert.equal(r.error, null);
  await engine.prime();
  const frames = engine.frames();
  assert.equal(frames.size, 1);
  const frame = [...frames.values()][0]!;
  assert.equal(frame.width, 64);
  assert.equal(frame.height, 48);
  // Decoded PCM is reachable through the same engine for audio checks.
  const pcm = await engine.decodeAudio([...frames.keys()][0]!);
  assert.ok(pcm !== null && pcm.samples.length > 1000);
  engine.dispose();
});

void test("isolated ranged media supplies one private seekable file and releases it on close", async () => {
  const prior = process.env["SHIA_MEDIA_TRANSPORT"];
  const bytes = makeWav(12, 24000);
  const range = ({ start, end }: MediaByteRange) => ({
    status: 206, bytes: bytes.subarray(start, end + 1), contentRange: `bytes ${start}-${end}/${bytes.length}`,
  });
  let requests = 0;
  const source = RangedMediaSource.open(range(MEDIA_INITIAL_RANGE), request => {
    requests++;
    return Promise.resolve(range(request));
  })!;
  let path = "";
  try {
    process.env["SHIA_MEDIA_TRANSPORT"] = "file";
    const [a, b] = await Promise.all([source.decoderUrl(), source.decoderUrl()]);
    path = a;
    assert.equal(a, b);
    assert.equal(Buffer.compare(readFileSync(path), bytes), 0);
    const args = rangedDecoderArgs({ url: path, format: "wav" }, true);
    assert.deepEqual(args.slice(0, 2), ["-protocol_whitelist", "file"]);
    assert.equal(args.at(-1), path);
    assert.ok(source.fullyBuffered);
    const before = requests;
    assert.equal(Buffer.compare(await source.read(262140, 16), bytes.subarray(262140, 262156)), 0);
    assert.equal(requests, before);
  } finally {
    source.close();
    if (prior === undefined) delete process.env["SHIA_MEDIA_TRANSPORT"];
    else process.env["SHIA_MEDIA_TRANSPORT"] = prior;
  }
  for (let i = 0; i < 10 && existsSync(path); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.ok(!existsSync(path));
});

void test("split MSE tracks start with 133 ms of overlap and exclude the initial seek from played", { timeout: 5000 }, async t => {
  const run = runMedia("<video></video>", `
    const v = document.querySelector("video"), source = new MediaSource();
    v.src = URL.createObjectURL(source);
    globalThis.ready = new Promise(resolve => source.addEventListener("sourceopen", () => {
      source.duration = 90;
      const buffers = ["video/mp4", "audio/mp4"].map(type => source.addSourceBuffer(type));
      resolve(Promise.all(buffers.map(buffer => new Promise(done => {
        buffer.addEventListener("updateend", done, {once:true});
        buffer.appendBuffer(new Uint8Array([0,0,0,8,109,111,111,118,0,0,0,8,109,100,97,116]));
      }))));
    }));
    v.controls = true;
    v.controls = false;
    v.playsInline = 1;
    v.controlsList.add("nodownload");
    globalThis.flags = !v.hasAttribute("controls") && v.playsInline && v.controlsList.contains("nodownload");
    globalThis.start = () => { v.currentTime = 10.022; return v.play(); };
    globalThis.intervals = () => Array.from({length:v.played.length}, (_,i) => [v.played.start(i),v.played.end(i)]);
  `, new Map(), { decoders: [{ name: "ffmpeg", probe: (_bytes, mime) => Promise.resolve(
    mime?.startsWith("audio/") ? { durationSec: 10.155, audio: { channels: 2, sampleRate: 48000 } } :
      { durationSec: 15, video: { width: 640, height: 320, frameRate: 25 } }) }] });
  t.after(() => run.engine.dispose());
  assert.equal(run.sandbox["flags"], true);
  await run.sandbox["ready"];
  const start = run.sandbox["start"] as () => Promise<void>;
  const intervals = run.sandbox["intervals"] as () => number[][];
  const started = start();
  const state = run.engine.state(run.engine.collect()[0]!);
  assert.notEqual(state.clockStartMs, null);
  await started;
  run.drain();
  assert.equal(JSON.stringify(intervals()), "[[10.022,10.155]]");
});

void test("sample clock rounding within one fragment preserves playback without closing real gaps", () => {
  const intervals = [[10.2666875, 10.366625], [10.1, 10.266625], [10.3666875, 10.466625], [10.5, 10.6]] as const;
  assert.deepEqual(mergeTimeline(intervals, true), [[10.1, 10.466625], [10.5, 10.6]]);
  assert.equal(mergeTimeline(intervals).length, 4);
  assert.equal(mergeTimeline([[0, 0.001], [0.0015, 0.0025]], true).length, 2);
});

void test("split MP4 initialization probes metadata before the media fragment and reads its frame cadence", async t => {
  if (!FF || !MP4) return t.skip("ffmpeg unavailable");
  const { movieBoxes } = await import("./media-fragments.js");
  const { sourceBufferResource } = await import("./media-source.js");
  const input = makeMp4(2, 5);
  assert.ok(input);
  const bytes = execFileSync("ffmpeg", ["-v", "error", "-i", "pipe:0", "-map", "0:v", "-c", "copy",
    "-movflags", "empty_moov+frag_keyframe+default_base_moof", "-f", "mp4", "pipe:1"], { input });
  const offset = [...movieBoxes(bytes)].find(box => box.type === "moof")!.start;
  const session = new FineSession("<video></video>", PAGE);
  const calls: number[] = [];
  const decoder = FF.forMediaSource!();
  const engine = engineFor(session, new Map(), { decoders: [{ ...decoder, forMediaSource() { return this; },
    probe(data, mime) { calls.push(data.length); return decoder.probe(data, mime); },
  }] });
  t.after(() => engine.dispose());
  engine.bindRuntime({ emit: () => undefined, clock: { now: () => 0, setTimeout: () => 1, clearTimeout: () => undefined } });
  const { MediaSource, URL } = engine.sourceGlobals;
  const source = new MediaSource();
  const id = engine.collect()[0]!;
  session.setAttribute(id, "src", URL.createObjectURL(source as unknown as Blob));
  await engine.ensureLoaded(engine.state(id));
  const buffer = source.addSourceBuffer("video/mp4");
  const append = async (data: Uint8Array) => {
    const finished = new Promise<void>(resolve => buffer.addEventListener("updateend", () => resolve(), { once: true }));
    buffer.appendBuffer(data);
    await finished;
  };
  await append(bytes.subarray(0, offset));
  assert.deepEqual(calls, [offset]);
  assert.equal(sourceBufferResource(buffer), null);
  await append(bytes.subarray(offset));
  const video = sourceBufferResource(buffer)?.probe.video;
  assert.equal(video?.width, 64);
  assert.equal(video?.height, 48);
  assert.equal(Math.round(video?.frameRate ?? 0), 10);
  assert.deepEqual(calls, [offset]);
  const resource = sourceBufferResource(buffer);
  assert.ok(resource?.videoParts && resource.videoPartsFrom && video);
  const parts = resource.videoPartsFrom(1.5);
  assert.equal(resource.videoPartsFrom(0), resource.videoParts);
  assert.equal(parts.length, 3);
  assert.equal(parts[0], resource.videoParts[0]);
  const decode = async (input: readonly Uint8Array[]) => {
    const stream = decoder.streamVideoParts!(input, 1.5, video, 10)!;
    try {
      const deadline = performance.now() + 3000;
      while (!stream.finished && performance.now() < deadline) await new Promise(done => setTimeout(done, 10));
      const frame = stream.takeThrough(1.5);
      assert.ok(frame);
      return frame.image.pixels;
    } finally {
      stream.close();
    }
  };
  assert.deepEqual(await decode(parts), await decode(resource.videoParts));
});
