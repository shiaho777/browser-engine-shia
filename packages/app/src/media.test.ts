/**
 * RFC 0035 — `<video>`/`<audio>` end-to-end: media bytes arrive through the
 * document's real network stack (media-src CSP gated, fetch-metadata
 * destination "video"/"audio"), get probed + decoded by the MediaEngine, and
 * the decoded frame rides the same `imageOf` channel as `<img>`/`<canvas>`
 * into paint. Also under test: play/ended event delivery on the real-time
 * virtual loop and `preload="none"` fetch suppression.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { decodePng } from "@browser-engine/test-harness";
import type { AudioPlayback } from "@browser-engine/ipc";

import { fastScrollPaint, loadHtmlDocument, loadPage, repaintPage, withFrameFields } from "./page.js";
import { pumpFrame } from "./page.js";
import { createAppShell, startAppServer } from "./server.js";
import { videoScenePatch, videoScenePng, type VideoScene } from "./media-scene.js";

process.env["BROWSER_ENGINE_USE_CURL"] = "0";

const VP = { width: 800, height: 600, devicePixelRatio: 1 };

void test("positioned content paints over an earlier zero-index backdrop through a transparent wrapper", async () => {
  const page = await loadHtmlDocument(`<!doctype html><style>
    body { margin: 0 }
    main { position: relative; width: 120px; height: 80px }
    .backdrop { position: absolute; inset: 0; z-index: 0; background: black }
    .content { position: relative; width: 120px; height: 80px; background: lime }
  </style><main><div class="backdrop"></div><div><div class="content"></div></div></main>`,
  "https://example.test/", VP);
  const image = decodePng(page.pngBytes);
  const index = (40 * image.width + 40) * 4;
  assert.deepEqual([...image.data.slice(index, index + 4)], [0, 255, 0, 255]);
});

function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string; hits: Map<string, number> }> {
  const hits = new Map<string, number>();
  const server = createServer((req, res) => {
    req.on("end", () => {
      const p = req.url ?? "/";
      hits.set(p, (hits.get(p) ?? 0) + 1);
      handler(req, res);
    });
    req.resume();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}`, hits });
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

function writeByteRange(
  req: IncomingMessage,
  res: ServerResponse,
  media: Uint8Array,
  type: string,
  requests: { start: number; end: number; partial: boolean }[],
  maxPart = Number.POSITIVE_INFINITY,
): void {
  const range = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? "");
  const start = range === null ? 0 : Number(range[1]);
  const end = range === null ? media.byteLength - 1 : Math.min(media.byteLength - 1, Number(range[2]), start + maxPart - 1);
  requests.push({ start, end, partial: range !== null });
  if (start > end) {
    res.writeHead(416, { "content-range": `bytes */${media.byteLength}` }).end();
    return;
  }
  res.writeHead(range === null ? 200 : 206, {
    "content-type": type,
    "content-length": end - start + 1,
    etag: '"reference-media"',
    ...(range !== null ? { "content-range": `bytes ${start}-${end}/${media.byteLength}` } : {}),
  });
  res.end(media.subarray(start, end + 1));
}

void test("a native playback change reaches the host during a renderer long task", { timeout: 15000 }, async () => {
  const sampleRate = 8000;
  const samples = sampleRate * 4;
  const bytes = Buffer.alloc(44 + samples * 2);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.length - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(sampleRate, 24);
  bytes.writeUInt32LE(sampleRate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.length - 44, 40);
  const source = await serve((req, res) => {
    if (req.url === "/audio.wav") {
      res.writeHead(200, { "content-type": "audio/wav" }).end(bytes);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`
      <!doctype html><body style="margin:0">
      <button id="pause" style="width:100px;height:40px">Pause</button>
      <audio autoplay loop src="/audio.wav"></audio>
      <script>
        const sound = document.querySelector('audio');
        document.getElementById('pause').onclick = () => {
          sound.pause();
          queueMicrotask(() => {
            const start = performance.now();
            while (performance.now() < start + 450) {}
          });
        };
      </script>`);
  });
  const shell = createAppShell();
  let tabId: number | undefined;
  let armed = false;
  let notificationAt: number | undefined;
  const off = shell.connect((event) => {
    if (event.type === "tabs" || event.type === "snapshot") tabId = event.tabs.find(tab => tab.active)?.id;
    if (event.type === "media" && armed && event.tabId === tabId && shell.playback(event.tabId).some(track => !track.playing)) {
      notificationAt ??= performance.now();
    }
  });
  try {
    await shell.resize(VP);
    assert.ok(tabId !== undefined);
    await shell.act(tabId, "navigate", { url: source.url });
    const deadline = performance.now() + 5000;
    while (!shell.playback(tabId).some(track => track.playing) && performance.now() < deadline) await sleep(20);
    assert.ok(shell.playback(tabId).some(track => track.playing));
    armed = true;
    await shell.act(tabId, "click", { x: 30, y: 15 });
    assert.ok(notificationAt !== undefined, "expected the host to receive the pause");
    assert.ok(performance.now() - notificationAt >= 150, "the media update arrived after the renderer operation");
    assert.ok(shell.playback(tabId).every(track => !track.playing));
  } finally {
    off();
    await shell.close();
    await close(source.server);
  }
});

void test("WAV metadata and a distant seek use bounded HTTP ranges and report disjoint buffered data", async () => {
  const rate = 48_000;
  const seconds = 70;
  const bytes = Buffer.alloc(44 + 2 * rate * seconds);
  bytes.write("RIFF", 0);
  bytes.writeUInt32LE(bytes.byteLength - 8, 4);
  bytes.write("WAVEfmt ", 8);
  bytes.writeUInt32LE(16, 16);
  bytes.writeUInt16LE(1, 20);
  bytes.writeUInt16LE(1, 22);
  bytes.writeUInt32LE(rate, 24);
  bytes.writeUInt32LE(rate * 2, 28);
  bytes.writeUInt16LE(2, 32);
  bytes.writeUInt16LE(16, 34);
  bytes.write("data", 36);
  bytes.writeUInt32LE(bytes.byteLength - 44, 40);
  for (let pos = 44; pos < bytes.byteLength; pos += 2) {
    bytes.writeInt16LE(Math.round(16_000 * Math.sin((pos - 44) * Math.PI * 440 / rate)), pos);
  }
  const requests: { start: number; end: number; partial: boolean }[] = [];
  const { server, url } = await serve((req, res) => writeByteRange(req, res, bytes, "audio/wav", requests));
  const page = await loadHtmlDocument(`<!doctype html><audio id="player" preload="metadata" src="${url}/music.wav"></audio>
    <script>
      const media = document.getElementById("player");
      window.read = () => ({duration:media.duration, ready:media.readyState, seeking:media.seeking,
        time:media.currentTime, ranges:Array.from({length:media.buffered.length}, (_,i) =>
          [media.buffered.start(i), media.buffered.end(i)])});
      window.skip = () => { media.currentTime = 61; };
    </script>`, `${url}/page`, VP, { keepAlive: true });
  const read = page.runtime?.globals?.["read"] as () => {
    duration: number; ready: number; seeking: boolean; time: number; ranges: readonly (readonly [number, number])[];
  };
  try {
    assert.equal(read().duration, seconds);
    assert.equal(read().ready, 1);
    assert.equal(requests.length, 1);
    const first = read().ranges[0];
    assert.ok(first !== undefined && first[0] === 0 && first[1] > 2 && first[1] < 3);
    const skip = page.runtime?.globals?.["skip"] as () => void;
    skip();
    assert.equal(read().seeking, true);
    const deadline = Date.now() + 4_000;
    while (read().seeking && Date.now() < deadline) await sleep(10);
    assert.equal(read().seeking, false);
    assert.equal(read().time, 61);
    assert.equal(read().ready, 3);
    const ranges = read().ranges;
    assert.equal(ranges.length, 2);
    assert.ok(ranges[1]![0] > 55 && ranges[1]![0] <= 61 && ranges[1]![1] >= 63);
    assert.ok(requests.every(({ partial }) => partial));
    assert.ok(requests.slice(1).every(({ start }) => start > bytes.byteLength * 0.7));
    const playback = page.media?.audioPlayback()[0];
    assert.ok(playback !== undefined);
    const pcm = await page.media?.audioWindow(playback.key, 61);
    assert.equal(pcm?.samples.length, rate);
    assert.ok(pcm?.samples.some((sample) => Math.abs(sample) > 0.45));
  } finally {
    page.media?.dispose();
    await close(server);
  }
});

for (const metadataAtEnd of [false, true]) {
  void test(`ffmpeg probes and seeks real MP4 media with metadata at the ${metadataAtEnd ? "end" : "start"} without a full download`, async (t) => {
    const dir = mkdtempSync(join(tmpdir(), "app-range-mp4-"));
    let media: Buffer;
    try {
      const target = join(dir, "clip.mp4");
      execFileSync("ffmpeg", [
        "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=28",
        "-f", "lavfi", "-i", "sine=frequency=330:sample_rate=16000:duration=28",
        "-c:v", "libx264", "-preset", "ultrafast", "-crf", "12", "-g", "24", "-c:a", "aac",
        ...(metadataAtEnd ? [] : ["-movflags", "+faststart"]), "-shortest", target,
      ], { stdio: "ignore" });
      media = readFileSync(target);
    } catch {
      t.skip("ffmpeg H.264 encoder is unavailable");
      return;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    assert.ok(media.byteLength > 1024 * 1024);
    const requests: { start: number; end: number; partial: boolean }[] = [];
    const { server, url } = await serve((req, res) => writeByteRange(
      req, res, media, "video/mp4", requests, metadataAtEnd ? 64 * 1024 : undefined,
    ));
    const page = await loadHtmlDocument(`<!doctype html><video id="player" preload="metadata" src="${url}/clip.mp4"></video>
      <script>
        const media = document.getElementById("player");
        window.read = () => ({duration:media.duration, ready:media.readyState, seeking:media.seeking,
          time:media.currentTime, ranges:Array.from({length:media.buffered.length}, (_,i) =>
            [media.buffered.start(i), media.buffered.end(i)])});
        window.skip = () => { media.currentTime = 23; };
        window.playMedia = () => media.play();
      </script>`, `${url}/page`, VP, { keepAlive: true });
    const read = page.runtime?.globals?.["read"] as () => {
      duration: number; ready: number; seeking: boolean; time: number; ranges: readonly (readonly [number, number])[];
    };
    try {
      assert.equal(read().duration, 28);
      assert.equal(read().ready, 1);
      const initial = requests.reduce((total, { start, end }) => total + end - start + 1, 0);
      assert.ok(initial < media.byteLength / 2, JSON.stringify({ bytes: media.byteLength, requests }));
      const skip = page.runtime?.globals?.["skip"] as () => void;
      skip();
      const deadline = Date.now() + 6_000;
      while (read().seeking && Date.now() < deadline) await sleep(10);
      assert.equal(read().seeking, false);
      assert.equal(read().time, 23);
      assert.equal(read().ready, 3);
      assert.ok(read().ranges.some(([start, end]) => start >= 22 && end > 23), JSON.stringify({ media: read(), requests }));
      assert.ok(requests.every(({ partial }) => partial));
      assert.ok(requests.some(({ start }) => start > media.byteLength / 2));
      assert.ok(requests.reduce((total, { start, end }) => total + end - start + 1, 0) < media.byteLength);
      assert.equal([...page.media!.frames().values()][0]?.width, 320);
      const play = page.runtime?.globals?.["playMedia"] as () => Promise<void>;
      await play();
      const frames = new Set<number>();
      let live = page;
      const playbackDeadline = Date.now() + 3_000;
      while (frames.size < 5 && Date.now() < playbackDeadline) {
        live = await pumpFrame(live, 0);
        const track = live.media?.videoPresentation()?.playback.track;
        if (track?.playing === true) frames.add(track.time);
        await sleep(25);
      }
      assert.ok(frames.size >= 5, JSON.stringify({ frames: [...frames], error: live.frame.scriptError }));
      const track = live.media?.audioPlayback()[0];
      assert.ok(track?.playing);
      const audio = await live.media?.audioWindow(track.key, 23);
      assert.ok(audio?.samples.some((sample) => Math.abs(sample) > 0.05));
      t.diagnostic(`metadata ${initial} bytes out of ${media.byteLength}, ${frames.size} advancing frames and non-silent PCM after seek`);
    } finally {
      page.media?.dispose();
      await close(server);
    }
  });
}

/** Solid-red 64×48 mp4 (plus a sine track) — skipped when ffmpeg is absent. */
function makeRedMp4(seconds = 0.4, fragmented = false, resolution = "64x48", color = "red", coding: readonly string[] = []): Uint8Array | null {
  const dir = mkdtempSync(join(tmpdir(), "app-media-test-"));
  const p = join(dir, "clip.mp4");
  try {
    execFileSync(
      "ffmpeg",
      [
        "-v", "error",
        "-f", "lavfi", "-i", `color=c=${color}:size=${resolution}:duration=${seconds}:rate=10`,
        "-f", "lavfi", "-i", `sine=frequency=330:duration=${seconds}:sample_rate=8000`,
        "-pix_fmt", "yuv420p",
        "-shortest",
        ...(fragmented ? ["-movflags", "frag_keyframe+empty_moov+default_base_moof"] : []),
        ...coding,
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

const MP4 = makeRedMp4();

void test("portable audio plays and seeks through HTTP without ffmpeg on PATH", async (t) => {
  const ffmpeg = process.env["SHIA_MEDIA_TEST_FFMPEG"] ?? "ffmpeg";
  try { execFileSync(ffmpeg, ["-version"], { stdio: "ignore" }); }
  catch { t.skip("ffmpeg is needed to generate the test media"); return; }
  const formats = [
    { path: "tone.mp3", encoder: "libmp3lame", mime: "audio/mpeg" },
    { path: "tone.flac", encoder: "flac", mime: "audio/flac" },
    { path: "tone.opus", encoder: "libopus", mime: "audio/ogg; codecs=opus" },
    { path: "tone.ogg", encoder: "libvorbis", mime: "audio/ogg; codecs=vorbis" },
  ];
  const fixtures = new Map<string, { bytes: Buffer; mime: string }>();
  const directory = mkdtempSync(join(tmpdir(), "shia-portable-audio-"));
  const rate = 48_000;
  const seconds = 22;
  const wave = Buffer.alloc(44 + 4 * rate * seconds);
  wave.write("RIFF", 0);
  wave.writeUInt32LE(wave.length - 8, 4);
  wave.write("WAVEfmt ", 8);
  wave.writeUInt32LE(16, 16);
  wave.writeUInt16LE(1, 20);
  wave.writeUInt16LE(2, 22);
  wave.writeUInt32LE(rate, 24);
  wave.writeUInt32LE(rate * 4, 28);
  wave.writeUInt16LE(4, 32);
  wave.writeUInt16LE(16, 34);
  wave.write("data", 36);
  wave.writeUInt32LE(wave.length - 44, 40);
  for (let index = 0; index < rate * seconds; index += 1) {
    const phase = Math.floor(index / (rate * 7));
    wave.writeInt16LE(Math.round(12_000 * Math.sin(2 * Math.PI * (440 + phase * 220) * index / rate)), 44 + 4 * index);
    wave.writeInt16LE(Math.round(8_000 * Math.sin(2 * Math.PI * (510 + phase * 220) * index / rate)), 46 + 4 * index);
  }
  try {
    writeFileSync(join(directory, "input.wav"), wave);
    for (const format of formats) {
      const path = join(directory, format.path);
      execFileSync(ffmpeg, ["-v", "error", "-i", join(directory, "input.wav"), "-c:a", format.encoder, path], { stdio: "ignore", timeout: 10_000 });
      fixtures.set(`/${format.path}`, { bytes: readFileSync(path), mime: format.mime });
    }
  } finally { rmSync(directory, { recursive: true, force: true }); }
  const http = await serve((req, res) => {
    const found = fixtures.get(req.url ?? "");
    if (found !== undefined) { res.writeHead(200, { "content-type": found.mime }).end(found.bytes); return; }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>${formats.map((format) => `<audio preload="metadata">
      <source src="/unsupported.mp4" type='audio/mp4; codecs="mp4a.40.2"'>
      <source src="/${format.path}" type="${format.mime}">
    </audio>`).join("")}<script>
      const players = Array.from(document.querySelectorAll('audio'));
      window.playAt = async (index) => {
        for (const audio of players) audio.pause();
        await players[index].play();
      };
      window.seek = (index, time) => { players[index].currentTime = time; };
      window.inspect = () => players.map((audio) => ({duration:audio.duration, time:audio.currentTime, url:audio.currentSrc,
        supported:audio.canPlayType(audio.querySelectorAll('source')[1].type), unsupported:audio.canPlayType('audio/ogg;codecs=theora')}));
    </script>`);
  });
  const savedPath = process.env["PATH"];
  const emptyPath = mkdtempSync(join(tmpdir(), "shia-without-ffmpeg-"));
  process.env["PATH"] = emptyPath;
  let page: Awaited<ReturnType<typeof loadPage>> = null;
  const frequency = (samples: Float32Array, channel: number): number => {
    const length = Math.min(rate / 5, Math.floor(samples.length / 2));
    let crossings = 0;
    for (let frame = 1; frame < length; frame += 1) {
      if (samples[(frame - 1) * 2 + channel]! <= 0 && samples[frame * 2 + channel]! > 0) crossings += 1;
    }
    return crossings * rate / (length - 1);
  };
  try {
    page = await loadPage(http.url, { viewport: VP, keepAlive: true });
    assert.ok(page !== null);
    assert.deepEqual(page.media?.decoders.map((decoder) => decoder.name), ["wav", "portable-audio"]);
    const globals = page.runtime!.globals!;
    const inspect = globals["inspect"] as () => { duration: number; time: number; url: string; supported: string; unsupported: string }[];
    const play = globals["playAt"] as (index: number) => Promise<void>;
    const seek = globals["seek"] as (index: number, time: number) => void;
    for (const [index, format] of formats.entries()) {
      const audio = inspect()[index]!;
      assert.ok(audio.supported.length > 0 && audio.unsupported === "" && Math.abs(audio.duration - seconds) < 0.12 &&
        audio.url.endsWith(`/${format.path}`), JSON.stringify(audio));
      await play(index);
      const track = page.media?.audioPlayback().find((playback) => playback.playing);
      assert.ok(track !== undefined, format.path);
      for (const [position, left, right] of [[0, 440, 510], [18, 880, 950], [8, 660, 730]] as const) {
        seek(index, position);
        const pcm = await page.media?.audioWindow(track.key, position);
        assert.ok(pcm?.channels === 2 && pcm.sampleRate === rate && pcm.samples.length === rate * 2,
          `${format.path} at ${position}s returned ${pcm?.samples.length ?? 0} samples`);
        const leftHz = frequency(pcm.samples, 0);
        const rightHz = frequency(pcm.samples, 1);
        assert.ok(Math.abs(leftHz - left) < 9 && Math.abs(rightHz - right) < 9,
          `${format.path} at ${position}s returned ${leftHz.toFixed(1)} and ${rightHz.toFixed(1)} Hz`);
      }
      assert.equal(http.hits.get(`/${format.path}`), 1);
    }
    assert.equal(http.hits.get("/unsupported.mp4"), undefined);
  } finally {
    if (savedPath === undefined) delete process.env["PATH"];
    else process.env["PATH"] = savedPath;
    page?.runtime?.disposeWorkers?.();
    page?.media?.dispose();
    rmSync(emptyPath, { recursive: true, force: true });
    await close(http.server);
  }
});

void test("WebVTT tracks load from HTTP and update captions across seeks and track changes", async (t) => {
  const movie = makeRedMp4(2);
  if (movie === null) { t.skip("ffmpeg not on PATH"); return; }
  const events: string[] = [];
  const { server, url, hits } = await serve((req, res) => {
    if (req.url === "/clip.mp4") {
      res.writeHead(200, { "content-type": "video/mp4" }).end(movie);
      return;
    }
    if (req.url === "/english.vtt" || req.url === "/other.vtt") {
      assert.equal(req.headers["sec-fetch-dest"], "track");
      events.push(req.url);
      res.writeHead(200, { "content-type": "text/vtt" }).end(req.url === "/english.vtt" ?
        "\ufeffWEBVTT\r\n\r\nSTYLE\r\n::cue(#second) { color: cyan; }\r\n::cue(.accent) { color: magenta !important; }\r\n::cue(v[voice=\"Alice\"]:future) { color: yellow !important; }\r\n::cue(v[voice=\"Alice\"]:past) { color: lime !important; }\r\n\r\nREGION\r\nid:bottom width:80% lines:2 regionanchor:50%,100% viewportanchor:50%,100%\r\n\r\nfirst\r\n00:00.000 --> 00:00.450\r\n<b>Hello &amp; welcome</b>\r\n\r\nsecond\r\n00:00.700 --> 00:01.700 region:bottom\r\nVisible again <c.accent><u>Accent</u></c> <00:01.200><v Alice>Voice</v>\r\n" :
        "WEBVTT\n\nother\n00:00.000 --> 00:02.000\nAnother language\n");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><style>
      body { margin: 0 } video { display: block; width: 400px; height: 300px }
    </style><video id="v" src="/clip.mp4">
      <track id="en" src="/english.vtt" kind="captions" srclang="en" default>
      <track id="other" src="/unused.vtt" srclang="fr">
    </video><p id="sibling">After video</p><script>
      const v = document.getElementById('v');
      const en = document.getElementById('en');
      const other = document.getElementById('other');
      const list = v.textTracks;
      const events = [];
      en.addEventListener('load', () => events.push('load'));
      en.addEventListener('cuechange', () => events.push('cuechange'));
      list.onremovetrack = (event) => events.push('removed:' + event.track.id);
      window.read = () => {
        const cue = en.track.cues?.getCueById('first');
        const html = cue?.getCueAsHTML();
        return {events:events.join(','), time:v.currentTime, active:en.track.activeCues?.[0]?.id ?? '',
          duration:v.duration, ready:v.readyState, error:v.error?.message, src:v.currentSrc,
          loaded:en.readyState === en.LOADED, inactive:other.readyState === other.NONE && other.track.cues === null,
          linked:list === v.textTracks && en.track === list.getTrackById('en') && en instanceof HTMLTrackElement,
          parser:en.parentNode === v && other.parentNode === v && document.getElementById('sibling').parentNode === document.body,
          region:en.track.cues?.getCueById('second')?.region?.width,
          cueType:cue instanceof TextTrackCue && cue instanceof VTTCue,
          html:html?.firstChild?.nodeName + ':' + html?.textContent,
          other:other.track.activeCues?.[0]?.id ?? '', count:list.length, paused:v.paused};
      };
      window.seek = (time) => { v.currentTime = time; };
      window.dynamic = () => {
        other.src = '/other.vtt';
        other.track.mode = 'hidden';
      };
      window.remove = () => en.remove();
      window.playCaption = async () => {
        v.currentTime = 0;
        const cue = new VTTCue(0, 0.9, '<i>Programmatic caption</i>');
        cue.pauseOnExit = true;
        cue.onexit = () => events.push('program-exit');
        const track = v.addTextTrack('captions', 'Live cue', 'en');
        track.addCue(cue);
        track.mode = 'showing';
        await v.play();
      };
    </script>`);
  });
  let page = await loadPage(url, { viewport: VP, keepAlive: true });
  assert.ok(page !== null);
  const globals = page.runtime!.globals!;
  const read = globals["read"] as () => {
    events: string; time: number; active: string; loaded: boolean; inactive: boolean; linked: boolean;
    parser: boolean; html: string; other: string; count: number; ready: number; duration: number;
    cueType: boolean; region: number; paused: boolean;
  };
  const seek = globals["seek"] as (time: number) => void;
  const countCaptionPixels = (bytes: Uint8Array, color?: readonly [number, number, number]): number => {
    const image = decodePng(bytes);
    let count = 0;
    for (let y = 250; y < 300; y += 1) for (let x = 20; x < 380; x += 1) {
      const pixel = (y * image.width + x) * 4;
      const matches = color === undefined ? image.data[pixel + 1]! > 200 && image.data[pixel + 2]! > 200
        : color.every((channel, i) => channel === 255 ? image.data[pixel + i]! > 200 : image.data[pixel + i]! < 80);
      if (matches) count += 1;
    }
    return count;
  };
  try {
    page = await pumpFrame(page, 0);
    const initial = read();
    assert.ok(initial.linked && initial.parser && initial.loaded && initial.inactive && initial.cueType, JSON.stringify(initial));
    assert.ok(initial.ready >= 2 && initial.duration >= 2, JSON.stringify(initial));
    assert.equal(initial.region, 80);
    assert.equal(initial.active, "first");
    assert.equal(initial.html, "B:Hello & welcome");
    assert.ok(initial.events.includes("load") && initial.events.includes("cuechange"), initial.events);
    assert.deepEqual(events, ["/english.vtt"]);
    assert.equal(hits.get("/unused.vtt"), undefined);
    assert.ok(countCaptionPixels(page.pngBytes) > 30);
    seek(0.55);
    page = await pumpFrame(page, 0);
    assert.equal(read().active, "");
    assert.equal(countCaptionPixels(page.pngBytes), 0);
    seek(1);
    page = await pumpFrame(page, 0);
    assert.equal(read().active, "second");
    assert.ok(countCaptionPixels(page.pngBytes, [0, 255, 255]) > 30);
    assert.ok(countCaptionPixels(page.pngBytes, [255, 0, 255]) > 20);
    assert.ok(countCaptionPixels(page.pngBytes, [255, 255, 0]) > 20);
    const beforeTimestamp = read().events;
    seek(1.4);
    page = await pumpFrame(page, 0);
    assert.equal(read().active, "second");
    assert.equal(read().events, beforeTimestamp);
    assert.equal(countCaptionPixels(page.pngBytes, [255, 255, 0]), 0);
    assert.ok(countCaptionPixels(page.pngBytes, [0, 255, 0]) > 20);
    (globals["dynamic"] as () => void)();
    page = await pumpFrame(page, 0);
    assert.equal(read().other, "other");
    assert.deepEqual(events, ["/english.vtt", "/other.vtt"]);
    (globals["remove"] as () => void)();
    page = await pumpFrame(page, 0);
    assert.equal(read().count, 1);
    assert.ok(read().events.includes("removed:en"));
    assert.equal(countCaptionPixels(page.pngBytes), 0);
    await (globals["playCaption"] as () => Promise<void>)();
    let capturedOverlay = false;
    const deadline = Date.now() + 4_000;
    while (!read().paused && Date.now() < deadline) {
      page = await pumpFrame(page, 0);
      if (page.videoScene !== undefined && !capturedOverlay) {
        const png = videoScenePng(page.videoScene);
        const scene = decodePng(png);
        assert.equal(scene.data[(30 * scene.width + 30) * 4 + 3], 0);
        assert.ok(countCaptionPixels(png) > 30);
        capturedOverlay = true;
      }
      await sleep(15);
    }
    page = await pumpFrame(page, 0);
    assert.ok(capturedOverlay);
    assert.ok(read().paused && read().time >= 0.9 && read().time < 1.35, JSON.stringify(read()));
    assert.ok(read().events.includes("program-exit"));
    assert.equal(countCaptionPixels(page.pngBytes), 0);
  } finally {
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
    await close(server);
  }
});

void test("WebVTT track requests enforce CSP and CORS and cancel a replaced source", async () => {
  const vtt = "WEBVTT\n\ncue\n00:00.000 --> 00:03.000\nReplacement caption\n";
  let pageOrigin = "";
  const modes = new Map<string, string | undefined>();
  const remote = await serve((req, res) => {
    const path = req.url ?? "";
    modes.set(path, req.headers["sec-fetch-mode"]);
    const headers: Record<string, string> = { "content-type": "text/vtt" };
    if (path !== "/denied.vtt") headers["access-control-allow-origin"] = pageOrigin;
    res.writeHead(200, headers).end(vtt);
  });
  const trackEvents = new EventEmitter();
  const main = await serve((req, res) => {
    if (req.url === "/slow.vtt") {
      res.on("close", () => trackEvents.emit("close"));
      res.writeHead(200, { "content-type": "text/vtt" });
      res.write("WEBVTT\n\nold\n00:00.000 --> 00:03.000\nNever committed\n");
      trackEvents.emit("start");
      return;
    }
    if (req.url === "/replacement.vtt") {
      res.writeHead(200, { "content-type": "text/vtt" }).end(vtt);
      return;
    }
    const blocked = req.url === "/blocked";
    const headers: Record<string, string> = { "content-type": "text/html" };
    if (blocked) headers["content-security-policy"] = "media-src 'self'";
    res.writeHead(200, headers).end(`<!doctype html>
      <video crossorigin preload="none"><track default id="cross" src="${remote.url}/${blocked ? "blocked" : "pass"}.vtt"></video>
      <video crossorigin preload="none"><track default id="denied" src="${remote.url}/denied.vtt"></video>
      <video preload="none"><track default id="sameOnly" src="${remote.url}/not-same.vtt"></video>
      <video preload="none"><track id="replaced" src="/slow.vtt"></video>
      <script>
        const replaced = document.getElementById('replaced');
        const states = () => ['cross', 'denied', 'sameOnly'].map((id) => document.getElementById(id).readyState).join(',');
        const lifecycle = [];
        replaced.onload = () => lifecycle.push('load');
        replaced.onerror = () => lifecycle.push('error');
        window.states = states;
        window.replaced = () => replaced.readyState + ':' + replaced.track.cues?.[0]?.text + ':' + lifecycle.join(',');
        window.start = () => { replaced.track.mode = 'hidden'; };
        window.replaceTrack = () => { replaced.setAttribute('src', '/replacement.vtt'); };
      </script>`);
  });
  pageOrigin = main.url;
  const pages: NonNullable<Awaited<ReturnType<typeof loadPage>>>[] = [];
  try {
    let page = await loadPage(main.url, { viewport: VP, keepAlive: true });
    assert.ok(page !== null);
    pages.push(page);
    const globals = page.runtime!.globals!;
    assert.equal((globals["states"] as () => string)(), "2,3,3");
    assert.deepEqual([...modes].sort(), [["/denied.vtt", "cors"], ["/pass.vtt", "cors"]]);
    const slowStarted = once(trackEvents, "start", { signal: AbortSignal.timeout(2_000) });
    (globals["start"] as () => void)();
    await slowStarted;
    const slowClosed = once(trackEvents, "close", { signal: AbortSignal.timeout(2_000) });
    (globals["replaceTrack"] as () => void)();
    await slowClosed;
    const replacement = globals["replaced"] as () => string;
    const deadline = Date.now() + 2000;
    while (replacement() !== "2:Replacement caption:load" && Date.now() < deadline) {
      page = await pumpFrame(page, 0);
      await sleep(10);
    }
    assert.equal(replacement(), "2:Replacement caption:load");
    const blocked = await loadPage(`${main.url}/blocked`, { viewport: VP, keepAlive: true });
    assert.ok(blocked !== null);
    pages.push(blocked);
    assert.equal((blocked.runtime!.globals!["states"] as () => string)(), "3,3,3");
    assert.equal(remote.hits.get("/blocked.vtt"), undefined);
    assert.equal(remote.hits.get("/denied.vtt"), 1);
  } finally {
    for (const page of pages) {
      page.runtime?.disposeWorkers?.();
      page.media?.dispose();
    }
    main.server.closeAllConnections();
    await Promise.all([close(main.server), close(remote.server)]);
  }
});

for (const ranged of [false, true]) void test(`Clear Key unlocks ${ranged ? "ranged" : "complete"} HTTP video and PCM until the session closes`, async (t) => {
  const kid = Buffer.from("00112233445566778899aabbccddeeff", "hex");
  const key = Buffer.from("efcdab89674523010011223344556677", "hex");
  const directory = mkdtempSync(join(tmpdir(), "app-clearkey-test-"));
  const path = join(directory, "movie.mp4");
  let mp4: Buffer;
  try {
    execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "color=c=red:size=96x64:duration=4:rate=10",
      "-f", "lavfi", "-i", "sine=frequency=440:duration=4:sample_rate=8000", "-pix_fmt", "yuv420p", "-shortest",
      "-movflags", "+faststart", "-encryption_scheme", "cenc-aes-ctr", "-encryption_key", key.toString("hex"),
      "-encryption_kid", kid.toString("hex"), path], { stdio: "ignore" });
    mp4 = readFileSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { t.skip("ffmpeg not on PATH"); return; }
    throw error;
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
  assert.ok(mp4.includes(Buffer.from("encv")) && mp4.includes(Buffer.from("enca")));
  const pssh = Buffer.alloc(52);
  pssh.writeUInt32BE(pssh.length, 0);
  pssh.write("pssh", 4);
  pssh[8] = 1;
  pssh.set(Buffer.from("1077efecc0b24d02ace33c1e52e2fb4b", "hex"), 12);
  pssh.writeUInt32BE(1, 28);
  pssh.set(kid, 32);
  const padding = Buffer.alloc(ranged ? 320 * 1024 : 0);
  if (ranged) {
    padding.writeUInt32BE(padding.length, 0);
    padding.write("free", 4);
  }
  const movie = Buffer.concat([mp4, padding, pssh]);
  const ranges: { start: number; end: number; partial: boolean }[] = [];
  let requests = 0;
  let licenseRequest = "";
  const server = createServer((req, res) => {
    if (req.url === "/movie.mp4") {
      requests += 1;
      if (ranged) writeByteRange(req, res, movie, "video/mp4", ranges);
      else res.writeHead(200, { "content-type": "video/mp4" }).end(movie);
    } else if (req.url === "/license") {
      req.setEncoding("utf8");
      req.on("data", (part: string) => { licenseRequest += part; });
      req.on("end", () => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ type: "temporary",
        keys: [{ kty: "oct", kid: kid.toString("base64url"), k: key.toString("base64url") }],
      })));
    } else if (req.url === "/policy-blocked") {
      res.writeHead(200, { "content-type": "text/html", "permissions-policy": "encrypted-media=()" }).end(`<!doctype html><script>
        window.access = () => navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{}]);
      </script>`);
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <style>body { margin: 0 } video { display: block; width: 288px; height: 192px }</style>
        <video id="v" src="/movie.mp4"></video><script>
          const v = document.getElementById('v');
          let init, session, playback;
          const events = [];
          v.addEventListener('encrypted', (event) => { init = event; events.push('encrypted'); });
          v.addEventListener('waitingforkey', () => events.push('waitingforkey'));
          v.addEventListener('playing', () => events.push('playing'));
          window.state = () => ({initType:init?.initDataType, typed:init instanceof MediaEncryptedEvent, trusted:init?.isTrusted,
            events:events.join(','), time:v.currentTime, ready:v.readyState, status:session?.keyStatuses?.size ?? 0,
            attached:v.mediaKeys instanceof MediaKeys, error:v.error?.message});
          window.start = () => { playback = v.play(); };
          window.license = async () => {
            const capability = {contentType:'video/mp4; codecs="avc1.42e01e"', encryptionScheme:'cenc'};
            const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [
              {videoCapabilities:[{...capability, robustness:'HW_SECURE_ALL'}]},
              {label:'temporary AVC', initDataTypes:['cenc', 'keyids'], videoCapabilities:[capability], sessionTypes:['temporary']}
            ]);
            if (access.getConfiguration().label !== 'temporary AVC') throw new Error('invalid configuration');
            const keys = await access.createMediaKeys();
            await v.setMediaKeys(keys);
            session = keys.createSession();
            const issued = new Promise((resolve, reject) => {
              session.onmessage = async (event) => {
                try {
                  if (!(event instanceof MediaKeyMessageEvent) || event.messageType !== 'license-request') throw new Error('invalid message');
                  const reply = await fetch('/license', {method:'POST', body:event.message});
                  await session.update(await reply.arrayBuffer());
                  resolve(session.keyStatuses.values().next().value);
                } catch (error) { reject(error); }
              };
            });
            await session.generateRequest(init.initDataType, init.initData);
            const status = await issued;
            await playback;
            return status;
          };
          window.closeKey = async () => { await session.close(); return session.closed; };
          window.capture = () => v.captureStream();
        </script>`);
    }
    req.resume();
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const page = await loadPage(origin, { viewport: VP, keepAlive: true });
  assert.ok(page !== null);
  let blocked: Awaited<ReturnType<typeof loadPage>> = null;
  try {
    const globals = page.runtime!.globals!;
    const state = globals["state"] as () => { initType: string; typed: boolean; trusted: boolean; events: string; time: number;
      ready: number; status: number; attached: boolean; error?: string };
    assert.equal(state().initType, "cenc");
    assert.ok(state().typed && state().trusted);
    (globals["start"] as () => void)();
    assert.equal(state().events, "encrypted,waitingforkey");
    assert.equal(state().ready, 0);
    assert.equal(page.media?.audioPlayback().length, 0);
    const signal = AbortSignal.timeout(5_000);
    const timedOut = new Promise<never>((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(new Error(JSON.stringify(state()))), { once: true });
    });
    assert.equal(await Promise.race([(globals["license"] as () => Promise<string>)(), timedOut]), "usable");
    assert.deepEqual(JSON.parse(licenseRequest), { kids: [kid.toString("base64url")], type: "temporary" });
    const playing = await pumpFrame(page, 0);
    const image = decodePng(playing.pngBytes);
    const at = (40 * image.width + 40) * 4;
    assert.ok(image.data[at]! > 220 && image.data[at + 1]! < 40 && image.data[at + 2]! < 40);
    const audio = playing.media?.audioPlayback()[0];
    assert.ok(audio?.playing && state().attached && state().status === 1 && state().ready >= 3, JSON.stringify(state()));
    const pcm = await playing.media?.audioWindow(audio.key, 0);
    assert.ok(pcm?.samples.some((sample) => Math.abs(sample) > 0.05));
    assert.throws(globals["capture"] as () => unknown, { name: "NotSupportedError" });
    assert.equal(requests, ranged ? 2 : 1);
    if (ranged) assert.ok(ranges.every((range) => range.partial));
    assert.equal(await (globals["closeKey"] as () => Promise<string>)(), "closed-by-application");
    const frozenTime = state().time;
    await sleep(35);
    assert.equal(state().time, frozenTime);
    assert.equal(state().status, 0);
    assert.equal(playing.media?.audioPlayback().length, 0);
    assert.ok(state().events.endsWith("waitingforkey"));
    blocked = await loadPage(`${origin}/policy-blocked`, { viewport: VP, keepAlive: true });
    assert.ok(blocked !== null);
    await assert.rejects(blocked.runtime!.globals!["access"] as () => Promise<unknown>, { name: "SecurityError" });
  } finally {
    for (const document of [page, blocked]) {
      document?.runtime?.disposeWorkers?.();
      document?.media?.dispose();
    }
    server.closeAllConnections();
    await close(server);
  }
});

void test("captureStream relays decoded video and unattenuated PCM to srcObject across source changes", async (t) => {
  const red = makeRedMp4(3);
  const blue = makeRedMp4(3, false, "96x64", "blue");
  if (red === null || blue === null) { t.skip("ffmpeg not on PATH"); return; }
  const http = await serve((req, res) => {
    if (req.url === "/red.mp4" || req.url === "/blue.mp4") {
      res.writeHead(200, { "content-type": "video/mp4" }).end(req.url === "/red.mp4" ? red : blue);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><style>
      body { margin: 0; background: black } #source { display: none } #mirror { display: block; width: 240px; height: 160px }
    </style><video id="source" src="/red.mp4" muted></video><video id="mirror"></video><script>
      const source = document.getElementById('source');
      const mirror = document.getElementById('mirror');
      const stream = source.captureStream();
      const events = [];
      const before = stream.getTracks().length;
      for (const kind of ['addtrack', 'removetrack']) stream.addEventListener(kind, (ev) => {
        if (!(ev instanceof MediaStreamTrackEvent)) throw new Error('invalid track event');
        events.push(kind + ':' + ev.track.kind + ':' + ev.track.readyState);
      });
      mirror.srcObject = stream;
      window.begin = async () => { const receiver = mirror.play(); await source.play(); await receiver; };
      window.state = () => ({before, same:stream === mirror.srcObject && stream instanceof MediaStream, active:stream.active,
        audio:stream.getAudioTracks().map((track) => track.muted), video:stream.getVideoTracks().map((track) => track.muted),
        ids:stream.getTracks().map((track) => track.id).join(','), width:mirror.videoWidth, duration:mirror.duration,
        time:mirror.currentTime, paused:mirror.paused, events:events.join(',')});
      window.toggle = (enabled) => { stream.getAudioTracks()[0].enabled = enabled; };
      window.pauseSource = () => source.pause();
      window.switchSource = () => { source.src = '/blue.mp4'; };
      window.tryClone = () => {
        const original = stream.getVideoTracks()[0];
        const copy = stream.clone().getVideoTracks()[0];
        copy.stop();
        return copy instanceof MediaStreamTrack && copy.id !== original.id && copy.readyState === 'ended' && original.readyState === 'live';
      };
    </script>`);
  });
  let page = await loadPage(http.url, { viewport: VP, keepAlive: true });
  assert.ok(page !== null);
  const globals = page.runtime!.globals!;
  const state = globals["state"] as () => { before: number; same: boolean; active: boolean; audio: boolean[]; video: boolean[];
    ids: string; width: number; duration: number; time: number; paused: boolean; events: string };
  const start = globals["begin"] as () => Promise<void>;
  const framePixel = (png: Uint8Array): number[] => {
    const image = decodePng(png);
    const i = (60 * image.width + 60) * 4;
    return [...image.data.slice(i, i + 4)];
  };
  const playing = (wanted: () => Promise<void>): Promise<void> => new Promise((resolve, reject) => {
    const signal = AbortSignal.timeout(4_000);
    signal.addEventListener("abort", () => reject(new Error(JSON.stringify(state()))), { once: true });
    void wanted().then(resolve, reject);
  });
  try {
    const initial = state();
    assert.ok(initial.same && initial.active && initial.before === 0 && initial.width === 64, JSON.stringify(initial));
    assert.equal(initial.duration, Infinity);
    assert.equal(initial.audio.join(","), "true");
    assert.equal(initial.video.join(","), "true");
    assert.ok(initial.events.includes("addtrack:video:live") && initial.events.includes("addtrack:audio:live"));
    assert.equal((globals["tryClone"] as () => boolean)(), true);
    await playing(start);
    page = await pumpFrame(page, 0);
    const first = framePixel(page.pngBytes);
    assert.ok(first[0]! > 220 && first[2]! < 40, first.join(","));
    const direct = page.media?.audioPlayback().find((track) => !track.key.includes(":"));
    const relay = page.media?.audioPlayback().find((track) => track.key.includes(":"));
    assert.ok(direct?.volume === 0 && relay?.volume === 1 && relay.playing);
    const samples = await page.media?.audioWindow(relay.key, 0);
    assert.ok(samples?.samples.some((value) => Math.abs(value) > 0.05));
    const toggle = globals["toggle"] as (enabled: boolean) => void;
    toggle(false);
    assert.equal(await page.media?.audioWindow(relay.key, 0), null);
    toggle(true);
    (globals["pauseSource"] as () => void)();
    assert.equal(state().audio.join(","), "true");
    assert.equal(state().video.join(","), "true");
    assert.equal(await page.media?.audioWindow(relay.key, 0), null);
    (globals["switchSource"] as () => void)();
    const deadline = Date.now() + 2500;
    while (state().width !== 96 && Date.now() < deadline) { page = await pumpFrame(page, 0); await sleep(15); }
    assert.equal(state().width, 96);
    assert.ok(state().ids !== initial.ids && state().events.includes("removetrack:video:ended") && state().events.includes("removetrack:audio:ended"));
    await playing(start);
    const switched = Date.now() + 2000;
    let second = framePixel(page.pngBytes);
    while (second[2]! < 220 && Date.now() < switched) {
      await sleep(35);
      page = await pumpFrame(page, 0);
      second = framePixel(page.pngBytes);
    }
    assert.ok(second[2]! > 220 && second[0]! < 40, second.join(","));
    assert.equal(http.hits.get("/red.mp4"), 1);
    assert.equal(http.hits.get("/blue.mp4"), 1);
  } finally {
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
    await close(http.server);
  }
});

void test("captureStream mutes opaque redirected media and forwards audio from a CORS-authorized resource", async (t) => {
  const movie = makeRedMp4(3);
  if (movie === null) { t.skip("ffmpeg not on PATH"); return; }
  let pageOrigin = "";
  const remote = await serve((req, res) => {
    res.writeHead(200, { "content-type": "video/mp4",
      ...(req.url === "/authorized.mp4" ? { "access-control-allow-origin": pageOrigin } : {}),
    }).end(movie);
  });
  const main = await serve((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(302, { location: `${remote.url}/opaque.mp4` }).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <audio muted id="opaque" src="/redirect"></audio>
      <audio muted crossorigin id="allowed" src="${remote.url}/authorized.mp4"></audio>
      <audio id="opaqueSink"></audio><audio id="allowedSink"></audio><script>
        const opaque = document.getElementById('opaque');
        const allowed = document.getElementById('allowed');
        const opaqueSink = document.getElementById('opaqueSink');
        const allowedSink = document.getElementById('allowedSink');
        const first = opaque.captureStream();
        const second = allowed.captureStream();
        opaqueSink.srcObject = first;
        allowedSink.srcObject = second;
        window.start = async () => {
          opaqueSink.play().catch(() => {});
          const received = allowedSink.play();
          await Promise.all([opaque.play(), allowed.play(), received]);
          return {opaque:first.getAudioTracks()[0]?.muted, allowed:second.getAudioTracks()[0]?.muted,
            opaqueReady:opaqueSink.readyState, allowedReady:allowedSink.readyState};
        };
      </script>`);
  });
  pageOrigin = main.url;
  const page = await loadPage(main.url, { viewport: VP, keepAlive: true });
  assert.ok(page !== null);
  try {
    const start = page.runtime!.globals!["start"] as () => Promise<{
      opaque: boolean; allowed: boolean; opaqueReady: number; allowedReady: number;
    }>;
    const state = await Promise.race([start(), sleep(4_000, undefined, { ref: false }).then(() => { throw new Error("capture did not start"); })]);
    assert.ok(state.opaque && !state.allowed && state.opaqueReady < 2 && state.allowedReady >= 3, JSON.stringify(state));
    const relays = (page.media?.audioPlayback() ?? []).filter((track) => track.key.includes(":"));
    assert.equal(relays.length, 1);
    assert.ok(relays[0]?.playing);
    const pcm = await page.media?.audioWindow(relays[0].key, 0);
    assert.ok(pcm?.samples.some((sample) => Math.abs(sample) > 0.05));
    assert.equal(remote.hits.get("/opaque.mp4"), 1);
    assert.equal(remote.hits.get("/authorized.mp4"), 1);
  } finally {
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
    await Promise.all([close(main.server), close(remote.server)]);
  }
});

void test("audio prefetch leaves browser connections available for video", () => {
  const moduleUrl = new URL("../client/audio.js", import.meta.url).href;
  execFileSync(process.execPath, ["--input-type=module", "--eval", `
    import assert from 'node:assert/strict';
    import { createAudioOutput } from ${JSON.stringify(moduleUrl)};
    globalThis.AudioContext = class {
      state = 'running';
      currentTime = 1;
      destination = {};
      createGain() { return { gain: {}, connect() {}, disconnect() {} }; }
    };
    const pending = [];
    const starts = [];
    globalThis.fetch = url => new Promise(resolve => {
      starts.push(new URL(url, 'http://localhost').searchParams.get('start'));
      pending.push(resolve);
    });
    const player = createAudioOutput();
    await player.unlock({ isTrusted: true });
    const track = { key: 'a', revision: 0, time: 0, bufferedEnd: 20, rate: 1, volume: 1, playing: true, video: true };
    player.show(1, [track]);
    assert.deepEqual(starts, ['0', '1']);
    pending.shift()({ status: 204 });
    await Promise.resolve();
    player.show(1, [track]);
    assert.deepEqual(starts, ['0', '1', '2']);
    player.reset();
  `], { timeout: 5000, stdio: "pipe" });
});

void test("the desktop can present video pixels independently of the page snapshot", async (t) => {
  const bytes = makeRedMp4(3);
  if (bytes === null) {
    t.skip("ffmpeg not on PATH");
    return;
  }
  const source = await serve((req, res) => {
    if (req.url === "/clip.mp4") res.writeHead(200, { "content-type": "video/mp4" }).end(bytes);
    else res.writeHead(200, { "content-type": "text/html" }).end(
      '<body style="margin:0"><video autoplay width="64" height="48" src="/clip.mp4"></video></body>',
    );
  });
  const shell = await startAppServer({ host: "127.0.0.1", port: 0 });
  const stop = new AbortController();
  t.after(async () => {
    stop.abort();
    await Promise.all([shell.close(), close(source.server)]);
  });
  const events = await fetch(new URL("/api/events", shell.url), { signal: stop.signal });
  assert.equal(events.status, 200);
  const reader = events.body?.getReader();
  assert.ok(reader !== undefined);
  const consume = (async () => {
    while (!(await reader.read()).done) { continue; }
  })().catch(() => undefined).finally(() => reader.releaseLock());
  t.after(async () => consume);
  const nav = await fetch(new URL("/api/tabs/active/navigate", shell.url), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ url: source.url }),
  });
  assert.equal(nav.status, 200);
  const { frame: { tabId } } = await nav.json() as { frame: { tabId: number } };
  const base = `/api/tabs/${tabId}`;
  const deadline = performance.now() + 2500;
  while (performance.now() < deadline) {
    const frame = await fetch(new URL(`${base}/frame.png`, shell.url));
    const sceneId = frame.headers.get("x-video-scene");
    const snapshot = decodePng(new Uint8Array(await frame.arrayBuffer()));
    if (sceneId !== null) {
      const scene = await fetch(new URL(`${base}/video.scene.png?scene=${sceneId}`, shell.url));
      const track = scene.headers.get("x-video-track");
      if (scene.status === 200 && track !== null) {
        const raster = decodePng(new Uint8Array(await scene.arrayBuffer()));
        const sample = (20 * raster.width + 20) * 4;
        assert.equal(raster.data[sample + 3], 0);
        assert.equal(snapshot.data[(20 * snapshot.width + 20) * 4 + 3], 255);
        const video = await fetch(new URL(`${base}/video.rgba?track=${track}`, shell.url));
        if (video.status === 200) {
          const pixels = new Uint8Array(await video.arrayBuffer());
          assert.equal(pixels.length, 64 * 48 * 4);
          assert.ok(pixels[0]! > 200 && pixels[1]! < 10 && pixels[3] === 255);
          const [playback] = JSON.parse(video.headers.get("x-media-playback") ?? "[]") as AudioPlayback[];
          assert.equal(playback?.key, track);
          return;
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  assert.fail("no independent video frame was published during playback");
});

void test("the video overlay survives new decoded frames and repairs page changes without mutating the old scene", { timeout: 12000 }, async (t) => {
  const bytes = makeRedMp4(6);
  if (bytes === null) {
    t.skip("ffmpeg not on PATH");
    return;
  }
  const source = await serve((req, res) => {
    if (req.url === "/clip.mp4") {
      res.writeHead(200, { "content-type": "video/mp4" }).end(bytes);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><style>
      body { margin:0; background:#204060 }
      video { position:absolute; left:0; top:0; width:80px; height:60px; will-change: transform }
      #badge { position:absolute; left:16px; top:16px; width:20px; height:20px; z-index:1; background:rgba(0, 0, 255, 0.5) }
    </style><video id="video" autoplay src="/clip.mp4"></video><div id="badge"></div><script>
      window.setBadgeColor = () => { document.getElementById('badge').style.background = 'rgba(255, 255, 0, 0.5)'; };
      window.moveVideo = () => { document.getElementById('video').style.left = '90px'; };
      window.translateVideo = () => { document.getElementById('video').style.transform = 'translate(10px, 20px)'; };
      window.transformVideo = () => { document.getElementById('video').style.transform = 'scale(0.9)'; };
    </script>`);
  });
  const viewport = { width: 240, height: 240, devicePixelRatio: 2 };
  let page = await loadPage(source.url, { viewport, keepAlive: true, nativeSurface: true });
  assert.ok(page !== null);
  try {
    const deadline = performance.now() + 2000;
    while (page.videoScene === undefined && performance.now() < deadline) {
      await sleep(25);
      page = await pumpFrame(page, 0);
    }
    const scene = page.videoScene;
    const media = page.media;
    assert.ok(scene !== undefined && media !== undefined);
    const retained = page;
    assert.ok(retained.nativePixels);
    assert.equal(retained.nativePixels.peekRaster(), undefined);
    assert.equal(retained.nativePixels.peekPng(), undefined);
    const bytesOf = (pixels: Uint8ClampedArray): Buffer => Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    const verifyPatch = (before: VideoScene, after: VideoScene): void => {
      assert.ok(after.overlay.pixels.buffer instanceof SharedArrayBuffer);
      assert.equal(after.update?.base, before.id);
      assert.equal(videoScenePatch(after, "superseded", 10), undefined);
      const renderer = videoScenePatch(after, before.id, 10);
      const pixels = videoScenePatch(after, "superseded", 10, before.overlay);
      assert.equal(renderer?.source, "renderer");
      assert.equal(pixels?.source, "pixels");
      for (const patch of [renderer, pixels]) {
        assert.ok(patch !== undefined && patch.bytes.length < after.overlay.pixels.byteLength);
        assert.equal(patch.bytes.readUInt32LE(0), 10);
        const count = patch.bytes.readUInt32LE(4);
        const reconstructed = Buffer.from(before.overlay.pixels);
        let offset = 24 + count * 16;
        for (let index = 0; index < count; index += 1) {
          const descriptor = 24 + index * 16;
          const x = patch.bytes.readUInt32LE(descriptor);
          const y = patch.bytes.readUInt32LE(descriptor + 4);
          const w = patch.bytes.readUInt32LE(descriptor + 8);
          const h = patch.bytes.readUInt32LE(descriptor + 12);
          for (let row = 0; row < h; row += 1) {
            patch.bytes.copy(reconstructed, ((y + row) * after.overlay.width + x) * 4, offset, offset + w * 4);
            offset += w * 4;
          }
        }
        assert.equal(offset, patch.bytes.length);
        assert.ok(reconstructed.equals(bytesOf(after.overlay.pixels)));
      }
    };
    const original = scene.overlay.pixels.slice();
    const rev = media.frameRevision;
    const nextFrame = performance.now() + 1000;
    while (media.frameRevision === rev && performance.now() < nextFrame) {
      await sleep(25);
      await media.materializePlaying();
    }
    assert.notEqual(media.frameRevision, rev);
    page = await repaintPage(page, viewport, null, 0, { liveMedia: true });
    assert.equal(page.videoScene?.id, scene.id);
    page = await fastScrollPaint(page, viewport, 0);
    assert.equal(page.videoScene?.id, scene.id);
    assert.equal(page.nativePixels?.peekRaster(), undefined);
    assert.ok(bytesOf(scene.overlay.pixels).equals(bytesOf(original)));

    const globals = page.runtime!.globals!;
    (globals["setBadgeColor"] as () => void)();
    page = await repaintPage(page, viewport, null, 0, { liveMedia: true });
    const changed = page.videoScene;
    assert.ok(changed !== undefined && changed !== scene);
    verifyPatch(scene, changed);
    const at = (x: number, y: number): number => (y * changed.overlay.width + x) * 4;
    assert.notDeepEqual(changed.overlay.pixels.slice(at(48, 48), at(48, 48) + 4), original.slice(at(48, 48), at(48, 48) + 4));
    assert.equal(changed.overlay.pixels[at(100, 40) + 3], 0);
    assert.ok(bytesOf(scene.overlay.pixels).equals(bytesOf(original)));
    assert.equal(page.nativePixels?.peekPng(), undefined);
    const previousImage = decodePng(retained.pngBytes);
    const currentImage = decodePng(page.pngBytes);
    assert.equal(previousImage.width, changed.overlay.width);
    assert.equal(currentImage.width, previousImage.width);
    const badge = at(48, 48);
    assert.ok(previousImage.data[badge + 2]! > currentImage.data[badge + 2]!);
    assert.ok(currentImage.data[badge + 1]! > previousImage.data[badge + 1]!);
    const fresh = await repaintPage(withFrameFields(page, { videoScene: undefined }), viewport, null, 0, { liveMedia: true });
    assert.ok(fresh.videoScene !== undefined && bytesOf(changed.overlay.pixels).equals(bytesOf(fresh.videoScene.overlay.pixels)));

    (globals["moveVideo"] as () => void)();
    page = await repaintPage(page, viewport, null, 0, { liveMedia: true });
    const moved = page.videoScene;
    assert.ok(moved !== undefined);
    verifyPatch(changed, moved);
    assert.deepEqual(moved.rect, [180, 0, 160, 120]);
    assert.equal(moved.overlay.pixels[at(100, 40) + 3], 255);
    assert.equal(moved.overlay.pixels[at(220, 40) + 3], 0);
    assert.equal(changed.overlay.pixels[at(100, 40) + 3], 0);
    const scaled = await fastScrollPaint(page, viewport, 0, { mediaFrame: true, pixelRatio: 1 });
    assert.equal(scaled.videoScene?.overlay.width, viewport.width);
    assert.deepEqual(scaled.videoScene?.rect, [90, 0, 80, 60]);
    assert.equal(scaled.videoScene?.update, undefined);
    assert.equal(scaled.nativePixels?.peekRaster(), undefined);

    const beforeHide = media.videoPresentation()!.playback;
    media.setHiddenTrack(moved.track);
    assert.equal(media.videoPresentation(), undefined);
    assert.equal(media.audioPlayback().find(track => track.key === moved.track)?.playing, true);
    await sleep(60);
    page = await pumpFrame(page, 0, false, true);
    assert.ok(page.pumpPaintPending);
    assert.equal(media.videoPresentation(), undefined);
    media.setHiddenTrack(undefined);
    page = await pumpFrame(page, 0, true, true);
    const resumed = media.videoPresentation()?.playback;
    assert.ok(resumed && resumed.mediaTime > beforeHide.mediaTime && resumed.ring !== beforeHide.ring);

    (globals["translateVideo"] as () => void)();
    page = await repaintPage(page, viewport, null, 0, { liveMedia: true });
    assert.deepEqual(page.videoScene?.rect, [200, 40, 160, 120]);
    assert.equal(page.videoScene?.overlay.pixels[at(240, 20) + 3], 255);
    assert.equal(page.videoScene?.overlay.pixels[at(240, 60) + 3], 0);
    (globals["transformVideo"] as () => void)();
    page = await repaintPage(page, viewport, null, 0, { liveMedia: true });
    assert.equal(page.videoScene, undefined);
    assert.equal(page.nativePixels?.peekRaster()?.w, viewport.width * 2);
    assert.equal(page.nativePixels?.peekPng(), undefined);
  } finally {
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
    await close(source.server);
  }
});

void test("the shell receives time-aligned PCM and frame metadata from the renderer", async (t) => {
  const mp4 = makeRedMp4(2.6);
  if (mp4 === null) {
    t.skip("ffmpeg not on PATH");
    return;
  }
  const source = await serve((req, res) => {
    if (req.url === "/clip.mp4") {
      res.writeHead(200, { "content-type": "video/mp4" }).end(mp4);
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end('<video autoplay src="/clip.mp4"></video>');
    }
  });
  t.after(() => close(source.server));
  const shell = await startAppServer({ host: "127.0.0.1", port: 0 });
  t.after(() => shell.close());
  const nav = await fetch(new URL("/api/tabs/active/navigate", shell.url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ url: source.url }),
  });
  assert.equal(nav.status, 200);
  const { frame: { tabId } } = await nav.json() as { frame: { tabId: number } };
  const frame = await fetch(new URL(`/api/tabs/${tabId}/frame.png`, shell.url));
  const [track] = JSON.parse(frame.headers.get("x-media-playback") ?? "[]") as AudioPlayback[];
  await frame.arrayBuffer();
  assert.ok(track?.video && track.playing);
  assert.ok(track.time >= 0 && track.time < track.bufferedEnd);
  const audioUrl = new URL(`/api/tabs/${tabId}/audio.pcm?key=${track.key}&start=1`, shell.url);
  const response = await fetch(audioUrl);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("x-sample-rate"), "8000");
  assert.equal(response.headers.get("x-channels"), "1");
  const bytes = await response.arrayBuffer();
  const samples = new Float32Array(bytes);
  assert.equal(samples.length, 8000);
  assert.ok(samples.some((sample) => Math.abs(sample) > 0.05));
  assert.deepEqual(await (await fetch(audioUrl)).arrayBuffer(), bytes);
  audioUrl.searchParams.set("start", "3");
  assert.equal((await fetch(audioUrl)).status, 204);
});

void test("fragmented MP4 uploaded through MediaSource reaches the video renderer", async (t) => {
  const mp4 = makeRedMp4(0.5, true, "640x480");
  if (mp4 === null) {
    t.skip("ffmpeg not on PATH");
    return;
  }
  const cut = Buffer.from(mp4).indexOf("moof") - 4;
  assert.ok(cut > 0);
  const page = await loadHtmlDocument(`<!doctype html><video id="v" style="width:64px;height:48px"></video>
    <script>
      const video = document.getElementById("v");
      const media = new MediaSource();
      const type = 'video/mp4; codecs="avc1.42e01e,mp4a.40.2"';
      const events = [];
      window.check = () => ({events:events.join(","), state:media.readyState, buffered:video.buffered.length, duration:video.duration, width:video.videoWidth});
      window.seekToEnd = () => { video.currentTime = video.duration; };
      window.finished = new Promise((resolve, reject) => {
        if (!MediaSource.isTypeSupported(type)) { reject(new Error("codec unavailable")); return; }
        media.onsourceopen = () => {
          const buffer = media.addSourceBuffer(type);
          buffer.onerror = reject;
          buffer.onupdatestart = () => events.push("start");
          buffer.onupdateend = () => {
            events.push("end");
            if (events.length === 2) buffer.appendBuffer(new Uint8Array([${mp4.slice(cut).join(",")}]));
            else { media.endOfStream(); resolve(); }
          };
          buffer.appendBuffer(new Uint8Array([${mp4.slice(0, cut).join(",")}]));
        };
      });
      video.src = URL.createObjectURL(media);
    </script>`, "https://media.test/", VP, { keepAlive: true });
  try {
    const globals = page.runtime!.globals!;
    await globals["finished"];
    const snapshot = (globals["check"] as () => { events: string; state: string; buffered: number; duration: number; width: number })();
    assert.equal(snapshot.events, "start,end,start,end");
    assert.equal(snapshot.state, "ended");
    assert.equal(snapshot.buffered, 1);
    assert.ok(snapshot.duration > 0);
    assert.equal(snapshot.width, 640);
    (globals["seekToEnd"] as () => void)();
    const next = await pumpFrame(page);
    const data = decodePng(next.pngBytes).data;
    const offset = (30 * VP.width + 30) * 4;
    assert.ok(data[offset]! > 220 && data[offset + 1]! < 60 && data[offset + 2]! < 60);
  } finally {
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
  }
});

void test("MediaSource preserves fragment gaps, applies the append window and removes stored media", async (t) => {
  const red = makeRedMp4(1, true, "96x64");
  const blue = makeRedMp4(1, true, "96x64", "blue");
  if (red === null || blue === null) { t.skip("ffmpeg not on PATH"); return; }
  const cut = Buffer.from(red).indexOf("moof") - 4;
  const second = Buffer.from(blue).indexOf("moof") - 4;
  const mdat = Buffer.from(red).indexOf("mdat") + 20;
  assert.ok(cut > 0 && second > 0 && mdat > cut && mdat < red.byteLength);
  const fixtures: Readonly<Record<string, Uint8Array>> = {
    "/init.mp4": red.subarray(0, cut), "/red-head.m4s": red.subarray(cut, mdat),
    "/red-tail.m4s": red.subarray(mdat), "/blue.m4s": blue.subarray(second),
  };
  const { server, url, hits } = await serve((req, res) => {
    const bytes = fixtures[req.url ?? ""];
    if (bytes !== undefined) {
      res.writeHead(200, { "content-type": "video/mp4" }).end(bytes);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><style>
      body { margin:0; background:black } video { display:block; width:288px; height:192px }
    </style><video id="v"></video><script>
      const v = document.getElementById('v');
      const ms = new MediaSource();
      const wait = (target, name) => new Promise((resolve) => target.addEventListener(name, resolve, {once:true}));
      const readRanges = (ranges) => Array.from({length:ranges.length}, (_, i) => [ranges.start(i), ranges.end(i)]);
      let buffer;
      const perform = (name, ...args) => new Promise((resolve, reject) => {
        const finished = () => { buffer.removeEventListener('error', failed); resolve(); };
        const failed = () => { buffer.removeEventListener('updateend', finished); reject(new Error(name + ' failed')); };
        buffer.addEventListener('error', failed, {once:true});
        buffer.addEventListener('updateend', finished, {once:true});
        buffer[name](...args);
      });
      const append = async (path) => perform('appendBuffer', await (await fetch(path)).arrayBuffer());
      window.state = () => ({source:readRanges(buffer.buffered), media:readRanges(v.buffered), time:v.currentTime,
        seeking:v.seeking, ready:v.readyState, duration:v.duration, mime:ms.readyState, ended:v.ended});
      window.seek = (time) => { v.currentTime = time; };
      window.remove = () => perform('remove', 0, 1.9);
      window.playVideo = () => v.play();
      window.finish = () => ms.endOfStream();
      window.append = async () => {
        await opened;
        buffer = ms.addSourceBuffer('video/mp4; codecs="avc1.42e01e,mp4a.40.2"');
        ms.duration = 5;
        await append('/init.mp4');
        buffer.appendWindowEnd = 0.75;
        await append('/red-head.m4s');
        const incomplete = buffer.buffered.length;
        await append('/red-tail.m4s');
        buffer.appendWindowEnd = Infinity;
        buffer.timestampOffset = 2;
        await append('/blue.m4s');
        return incomplete;
      };
      const opened = wait(ms, 'sourceopen');
      v.src = URL.createObjectURL(ms);
    </script>`);
  });
  let page = await loadPage(url, { viewport: VP, keepAlive: true });
  assert.ok(page !== null);
  const globals = page.runtime!.globals!;
  const state = globals["state"] as () => { source: readonly (readonly [number, number])[]; media: readonly (readonly [number, number])[];
    time: number; seeking: boolean; ready: number; duration: number; mime: string; ended: boolean };
  const seek = globals["seek"] as (time: number) => void;
  const pixel = (): readonly number[] => {
    const rgba = decodePng(page!.pngBytes);
    const offset = (60 * rgba.width + 60) * 4;
    return [...rgba.data.slice(offset, offset + 4)];
  };
  try {
    const timeout = () => sleep(4_000, undefined, { ref: false }).then(() => { throw new Error("MediaSource append or remove did not settle"); });
    assert.equal(await Promise.race([(globals["append"] as () => Promise<number>)(), timeout()]), 0);
    const both = state();
    assert.deepEqual(both.source, both.media);
    assert.equal(both.media.length, 2, JSON.stringify(both));
    assert.ok(both.media[0]![0] < 0.35 && both.media[0]![1] > 0.4 && both.media[0]![1] <= 0.75, JSON.stringify(both));
    assert.ok(both.media[1]![0] >= 2 && both.media[1]![0] < 2.35 && both.media[1]![1] > 2.8, JSON.stringify(both));
    seek(0.4);
    page = await pumpFrame(page, 0);
    assert.ok(pixel()[0]! > 220 && pixel()[2]! < 40, pixel().join(","));
    seek(1.5);
    page = await pumpFrame(page, 0);
    assert.ok(state().seeking && state().time === 1.5 && state().ready === 1, JSON.stringify(state()));
    seek(2.45);
    const decoded = Date.now() + 1000;
    while (pixel()[2]! < 220 && Date.now() < decoded) { await sleep(15); page = await pumpFrame(page, 0); }
    assert.ok(!state().seeking && pixel()[2]! > 220 && pixel()[0]! < 40, JSON.stringify({ state: state(), pixel: pixel() }));
    await Promise.race([(globals["remove"] as () => Promise<void>)(), timeout()]);
    assert.equal(JSON.stringify(state().media), JSON.stringify([both.media[1]]));
    assert.deepEqual(state().source, state().media);
    assert.equal(state().duration, 5);
    seek(0.4);
    page = await pumpFrame(page, 0);
    assert.ok(state().seeking && state().ready === 1);
    const track = page.media?.audioPlayback()[0];
    assert.ok(track === undefined || await page.media?.audioWindow(track.key, 0) === null);
    seek(2.45);
    (globals["finish"] as () => void)();
    await Promise.race([(globals["playVideo"] as () => Promise<void>)(), timeout()]);
    const deadline = Date.now() + 1000;
    while (pixel()[2]! < 220 && Date.now() < deadline) { await sleep(20); page = await pumpFrame(page, 0); }
    assert.ok(pixel()[2]! > 220 && state().mime === "ended");
    const ended = Date.now() + 2000;
    while (!state().ended && Date.now() < ended) { await sleep(20); page = await pumpFrame(page, 0); }
    assert.ok(state().ended && state().time === state().duration, JSON.stringify(state()));
    for (const name of Object.keys(fixtures)) assert.equal(hits.get(name), 1);
  } finally {
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
    await close(server);
  }
});

void test("split-media timeupdate survives duration changes and requests the next segment at the buffer boundary", async (t) => {
  const video = makeRedMp4(0.8, true, "96x64", "red", ["-an", "-bf", "0"]);
  const nextVideo = makeRedMp4(0.8, true, "96x64", "blue", ["-an", "-bf", "0"]);
  const audio = makeRedMp4(0.8, true, "96x64", "red", ["-vn"]);
  if (video === null || nextVideo === null || audio === null) {
    t.skip("ffmpeg H.264 or AAC unavailable");
    return;
  }
  const videoCut = Buffer.from(nextVideo).indexOf("moof") - 4;
  const audioCut = Buffer.from(audio).indexOf("moof") - 4;
  assert.ok(videoCut > 0 && audioCut > 0);
  const media: Readonly<Record<string, readonly [string, Uint8Array]>> = {
    "/video.mp4": ["video/mp4", video],
    "/audio.mp4": ["audio/mp4", audio],
    "/next-video.m4s": ["video/mp4", nextVideo.subarray(videoCut)],
    "/next-audio.m4s": ["audio/mp4", audio.subarray(audioCut)],
  };
  const { server, url, hits } = await serve((req, res) => {
    const resource = media[req.url ?? ""];
    if (resource !== undefined) {
      const send = () => res.writeHead(200, { "content-type": resource[0] }).end(resource[1]);
      if (req.url?.startsWith("/next-") === true) setTimeout(send, 220);
      else send();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <video id="player" muted></video><script>
      const player = document.getElementById('player');
      const source = new MediaSource();
      const events = [];
      const append = async (buffer, url) => {
        const bytes = await (await fetch(url)).arrayBuffer();
        await new Promise((resolve, reject) => {
          buffer.onupdateend = resolve;
          buffer.onerror = () => reject(new Error('append failed'));
          buffer.appendBuffer(bytes);
        });
      };
      let requested = false;
      let boundary = 0;
      let error = '';
      let durationTimer;
      let durationUpdates = 0;
      let progressUpdates = 0;
      window.readState = () => ({time:player.currentTime, boundary, events:events.slice(), error, durationUpdates, progressUpdates});
      window.start = new Promise((resolve, reject) => {
        source.onsourceopen = async () => {
          try {
            const video = source.addSourceBuffer('video/mp4; codecs="avc1.42e01e"');
            const audio = source.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
            await Promise.all([append(video, '/video.mp4'), append(audio, '/audio.mp4')]);
            boundary = player.buffered.end(0);
            player.addEventListener('waiting', () => events.push('waiting'));
            player.addEventListener('playing', () => events.push('playing'));
            player.addEventListener('timeupdate', () => {
              if (requested) return;
              if (player.currentTime + 1e-6 < boundary) {
                progressUpdates++;
                return;
              }
              requested = true;
              clearInterval(durationTimer);
              events.push('boundary-update');
              video.timestampOffset = video.buffered.end(0);
              audio.timestampOffset = audio.buffered.end(0);
              Promise.all([append(video, '/next-video.m4s'), append(audio, '/next-audio.m4s')])
                .catch(reason => { error = String(reason); });
            });
            await player.play();
            durationTimer = setInterval(() => { source.duration = 8 + durationUpdates++ % 2; }, 50);
            resolve();
          } catch (reason) { reject(reason); }
        };
      });
      player.src = URL.createObjectURL(source);
    </script>`);
  });
  let page = await loadPage(url, { viewport: VP, keepAlive: true, nativeSurface: true });
  assert.ok(page !== null);
  const globals = page.runtime!.globals!;
  const read = globals["readState"] as () => { time: number; boundary: number; events: string[]; error: string;
    durationUpdates: number; progressUpdates: number };
  try {
    await Promise.race([globals["start"], sleep(3_000, undefined, { ref: false }).then(() => { throw new Error("Playback did not start"); })]);
    const deadline = performance.now() + 2500;
    let heldVideoScene = false;
    while (read().time <= read().boundary + 0.2 && read().error === "" && performance.now() < deadline) {
      await sleep(20);
      page = await pumpFrame(page, 0, false, true);
      const presentation = page.media?.videoPresentation()?.playback;
      if (read().events.at(-1) === "waiting" && presentation !== undefined && !presentation.track.playing &&
          page.videoScene?.track === presentation.track.key) {
        heldVideoScene = true;
        assert.equal(page.nativePixels?.peekRaster(), undefined);
      }
    }
    const state = read();
    assert.equal(state.error, "");
    assert.deepEqual([...state.events], ["playing", "boundary-update", "waiting", "playing"]);
    assert.ok(state.time > state.boundary + 0.2, JSON.stringify(state));
    assert.ok(state.durationUpdates >= 5 && state.progressUpdates > 0, JSON.stringify(state));
    assert.ok(heldVideoScene, "Expected the native video scene to remain available while the next segment was withheld");
    assert.equal(hits.get("/next-video.m4s"), 1);
    assert.equal(hits.get("/next-audio.m4s"), 1);
  } finally {
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
    await close(server);
  }
});

for (const [codec, options] of [
  ["vp09.00.10.08", ["-c:v", "libvpx-vp9", "-deadline", "realtime", "-cpu-used", "8"]],
  ["av01.0.00M.08", ["-c:v", "libaom-av1", "-cpu-used", "8", "-movflags", "frag_keyframe+delay_moov+default_base_moof"]],
  ["hvc1.1.6.L30.B0", ["-c:v", "libx265", "-preset", "ultrafast", "-x265-params", "pools=1:frame-threads=1", "-tag:v", "hvc1"]],
] as const) void test(`MediaSource decodes ${codec} and Opus from fragmented MP4`, async (t) => {
  const movie = makeRedMp4(0.9, true, "96x64", "blue", ["-threads", "1", ...options, "-c:a", "libopus", "-strict", "-2"]);
  if (movie === null) { t.skip(`test encoders unavailable for ${codec} and Opus`); return; }
  const type = `video/mp4; codecs="${codec},opus"`;
  const cut = Buffer.from(movie).indexOf("moof") - 4;
  assert.ok(cut > 0);
  const { server, url } = await serve((req, res) => {
    if (req.url === "/clip.mp4") { res.writeHead(200, { "content-type": "video/mp4" }).end(movie); return; }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><style>
      body { margin:0;background:black } video { display:block;width:288px;height:192px }
    </style><video id="v"></video><script>
      const v = document.getElementById('v');
      const source = new MediaSource();
      const type = ${JSON.stringify(type)};
      const opened = new Promise((resolve) => { source.onsourceopen = resolve; });
      window.play = async () => {
        await opened;
        if (!MediaSource.isTypeSupported(type) || MediaSource.isTypeSupported('video/mp4; codecs="bogus"')) throw new Error('codec capability does not match');
        const buffer = source.addSourceBuffer(type);
        const append = (bytes) => new Promise((resolve, reject) => {
          buffer.onupdateend = resolve;
          buffer.onerror = () => reject(new Error('fragment append failed'));
          buffer.appendBuffer(bytes);
        });
        const movie = new Uint8Array(await (await fetch('/clip.mp4')).arrayBuffer());
        await append(movie.subarray(0, ${cut}));
        await append(movie.subarray(${cut}));
        source.endOfStream();
        await v.play();
        return {width:v.videoWidth, height:v.videoHeight, duration:v.duration, ranges:v.buffered.length};
      };
      v.src = URL.createObjectURL(source);
    </script>`);
  });
  let page = await loadPage(url, { viewport: VP, keepAlive: true });
  assert.ok(page !== null);
  try {
    const play = page.runtime!.globals!["play"] as () => Promise<{ width: number; height: number; duration: number; ranges: number }>;
    const data = await Promise.race([play(), sleep(4_000, undefined, { ref: false }).then(() => { throw new Error("MSE playback did not start"); })]);
    assert.ok(data.width === 96 && data.height === 64 && data.ranges === 1 && data.duration > 0.8, JSON.stringify(data));
    const deadline = Date.now() + 600;
    let blue = false;
    while (!blue && Date.now() < deadline) {
      page = await pumpFrame(page, 0);
      const image = decodePng(page.pngBytes);
      const at = (60 * image.width + 60) * 4;
      blue = image.data[at + 2]! > 220 && image.data[at]! < 40;
      if (!blue) await sleep(20);
    }
    assert.ok(blue);
    const audio = page.media?.audioPlayback()[0];
    assert.ok(audio?.playing);
    const pcm = await page.media?.audioWindow(audio.key, 0);
    assert.ok(pcm?.sampleRate === 48000 && pcm.samples.some((sample) => Math.abs(sample) > 0.05));
  } finally {
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
    await close(server);
  }
});

void test("encrypted MediaSource waits for both Clear Key tracks and stops when one session closes", async (t) => {
  const packager = process.env["SHIA_MEDIA_TEST_PACKAGER"] ?? "packager";
  try { execFileSync(packager, ["--version"], { stdio: "ignore" }); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") { t.skip("Shaka Packager not present"); return; }
    throw error;
  }
  const clear = makeRedMp4(2, false, "96x64", "blue", ["-g", "10", "-movflags", "+faststart"]);
  if (clear === null) { t.skip("ffmpeg not on PATH"); return; }
  const keys = [
    { id: "00112233445566778899aabbccddeeff", value: "000102030405060708090a0b0c0d0e0f" },
    { id: "112233445566778899aabbccddeeff00", value: "101112131415161718191a1b1c1d1e1f" },
  ];
  const fixtures = new Map<string, Buffer>();
  const directory = mkdtempSync(join(tmpdir(), "shia-encrypted-mse-"));
  try {
    writeFileSync(join(directory, "clear.mp4"), clear);
    execFileSync(packager, [
      "in=clear.mp4,stream=video,init_segment=video.mp4,segment_template=video-$Number$.m4s,drm_label=VIDEO",
      "in=clear.mp4,stream=audio,init_segment=audio.mp4,segment_template=audio-$Number$.m4s,drm_label=AUDIO",
      "--enable_raw_key_encryption", "--keys", keys.map((key, i) => `label=${i === 0 ? "VIDEO" : "AUDIO"}:key_id=${key.id}:key=${key.value}`).join(","),
      "--protection_systems", "CommonSystem", "--clear_lead", "0", "--segment_duration", "1", "--mpd_output", "clip.mpd",
    ], { cwd: directory, stdio: "ignore", timeout: 8_000 });
    for (const file of ["video.mp4", "video-1.m4s", "video-2.m4s", "audio.mp4", "audio-1.m4s"]) {
      fixtures.set(`/${file}`, readFileSync(join(directory, file)));
    }
    try { fixtures.set("/audio-2.m4s", readFileSync(join(directory, "audio-2.m4s"))); } catch { void 0; }
  } finally { rmSync(directory, { recursive: true, force: true }); }
  const http = await serve((req, res) => {
    const file = fixtures.get(req.url ?? "");
    if (file !== undefined) { res.writeHead(200, { "content-type": "video/mp4" }).end(file); return; }
    if (req.url?.startsWith("/license/") === true) {
      const selected = keys[Number(req.url.slice("/license/".length))];
      if (selected === undefined) { res.writeHead(404).end(); return; }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ keys: [{ kty: "oct",
        kid: Buffer.from(selected.id, "hex").toString("base64url"), k: Buffer.from(selected.value, "hex").toString("base64url"),
      }], type: "temporary" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><style>
      body { margin:0;background:black } video { display:block;width:288px;height:192px }
    </style><video id="v"></video><script>
      const v = document.getElementById('v');
      const media = new MediaSource();
      const encrypted = [];
      const sessions = [];
      let waits = 0, playing = 0, begun, keys;
      v.addEventListener('encrypted', (event) => encrypted.push(event));
      v.addEventListener('waitingforkey', () => waits++);
      v.addEventListener('playing', () => playing++);
      const opened = new Promise((resolve) => { media.onsourceopen = resolve; });
      const append = async (buffer, path) => {
        const bytes = await (await fetch(path)).arrayBuffer();
        await new Promise((resolve, reject) => {
          buffer.onupdateend = resolve;
          buffer.onerror = () => reject(new Error('append failed ' + path));
          buffer.appendBuffer(bytes);
        });
      };
      window.fill = async () => {
        await opened;
        const video = media.addSourceBuffer('video/mp4; codecs="avc1.42e01e"');
        const audio = media.addSourceBuffer('audio/mp4; codecs="mp4a.40.2"');
        await append(video, '/video.mp4');
        await append(audio, '/audio.mp4');
        await append(video, '/video-1.m4s');
        await append(video, '/video-2.m4s');
        await append(audio, '/audio-1.m4s');
        ${fixtures.has("/audio-2.m4s") ? "await append(audio, '/audio-2.m4s');" : ""}
        media.endOfStream();
        begun = v.play();
        return video.buffered.length === 1 && audio.buffered.length === 1 && video.resource === undefined;
      };
      window.license = async (index) => {
        if (!keys) {
          const access = await navigator.requestMediaKeySystemAccess('org.w3.clearkey', [{initDataTypes:['cenc'],
            videoCapabilities:[{contentType:'video/mp4; codecs="avc1.42e01e"'}], audioCapabilities:[{contentType:'audio/mp4; codecs="mp4a.40.2"'}]}]);
          keys = await access.createMediaKeys();
          await v.setMediaKeys(keys);
        }
        const session = keys.createSession();
        sessions.push(session);
        const update = new Promise((resolve, reject) => {
          session.onmessage = async (event) => {
            try {
              const issued = await fetch('/license/' + index, {method:'POST', body:event.message});
              await session.update(await issued.arrayBuffer());
              resolve(session.keyStatuses.size);
            } catch (error) { reject(error); }
          };
        });
        await session.generateRequest(encrypted[index].initDataType, encrypted[index].initData);
        return update;
      };
      window.playing = () => begun;
      window.closeAudio = () => sessions[1].close();
      window.capture = () => v.captureStream();
      window.state = () => ({encrypted:encrypted.length, waits, playing, ready:v.readyState, time:v.currentTime});
      v.src = URL.createObjectURL(media);
    </script>`);
  });
  let page = await loadPage(http.url, { viewport: VP, keepAlive: true });
  assert.ok(page !== null);
  const globals = page.runtime!.globals!;
  const state = globals["state"] as () => { encrypted: number; waits: number; playing: number; ready: number; time: number };
  const guard = () => sleep(5_000, undefined, { ref: false }).then(() => { throw new Error(JSON.stringify(state())); });
  try {
    assert.equal(await Promise.race([(globals["fill"] as () => Promise<boolean>)(), guard()]), true);
    assert.ok(state().encrypted === 2 && state().waits === 1 && state().playing === 0 && state().ready === 0, JSON.stringify(state()));
    assert.throws(globals["capture"] as () => unknown, { name: "NotSupportedError" });
    const license = globals["license"] as (index: number) => Promise<number>;
    assert.equal(await Promise.race([license(0), guard()]), 1);
    assert.equal(state().playing, 0);
    assert.equal(page.media?.audioPlayback().length, 0);
    assert.equal(await Promise.race([license(1), guard()]), 1);
    await Promise.race([(globals["playing"] as () => Promise<void>)(), guard()]);
    let blue = false;
    const deadline = Date.now() + 1500;
    while (!blue && Date.now() < deadline) {
      page = await pumpFrame(page, 0);
      const image = decodePng(page.pngBytes);
      const at = (60 * image.width + 60) * 4;
      blue = image.data[at + 2]! > 220 && image.data[at]! < 40;
      if (!blue) await sleep(20);
    }
    assert.ok(blue, JSON.stringify(state()));
    const audio = page.media?.audioPlayback()[0];
    assert.ok(audio?.playing, JSON.stringify(state()));
    const pcm = await page.media?.audioWindow(audio.key, 0);
    assert.ok(pcm?.samples.some((sample) => Math.abs(sample) > 0.05));
    await (globals["closeAudio"] as () => Promise<void>)();
    const frozen = state().time;
    await sleep(40);
    page = await pumpFrame(page, 0);
    assert.equal(state().time, frozen);
    assert.equal(state().waits, 2);
    assert.equal(page.media?.audioPlayback().length, 0);
    assert.equal(page.media?.frames().size, 0);
    for (const file of fixtures.keys()) assert.equal(http.hits.get(file), 1);
  } finally {
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
    await close(http.server);
  }
});

void test("page <video>: real-network fetch → decoded frame lands in the PNG", async (t) => {
  if (MP4 === null) {
    t.skip("ffmpeg not on PATH");
    return;
  }
  const { server, url, hits } = await serve((req, res) => {
    if (req.url === "/clip.mp4") {
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(MP4);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const page = await loadHtmlDocument(
      `<!doctype html><title>t</title><body style="margin:0"><video src="/clip.mp4"></video></body>`,
      url,
      VP,
      { runScripts: true },
    );
    assert.ok(page.pngBytes !== undefined);
    assert.equal(hits.get("/clip.mp4"), 1, "media must ride the page network stack");
    // The decoded red frame letterboxes inside the element box — scan for a
    // red-dominant region ≈ the video's painted rect.
    const d = decodePng(page.pngBytes).data;
    let reds = 0;
    let minX = -1;
    let maxX = -1;
    for (let y = 0; y < VP.height; y++) {
      for (let x = 0; x < VP.width; x++) {
        const i = (y * VP.width + x) * 4;
        if (d[i]! > 200 && d[i + 1]! < 60 && d[i + 2]! < 60 && d[i + 3] === 255) {
          reds++;
          if (minX < 0 || x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
      }
    }
    assert.ok(reds > 1500, `expected a painted red video frame, got ${reds} px`);
    assert.ok(maxX - minX + 1 >= 60, `frame should be ≈64px wide, got ${maxX - minX + 1}`);
  } finally {
    await close(server);
  }
});

void test("play() delivers play/playing/ended through the real-time loop", async (t) => {
  if (MP4 === null) {
    t.skip("ffmpeg not on PATH");
    return;
  }
  const { server, url } = await serve((req, res) => {
    if (req.url === "/clip.mp4") {
      res.writeHead(200, { "content-type": "video/mp4" });
      res.end(MP4);
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const page = await loadHtmlDocument(
      `<!doctype html><title>t</title><body><video id="v" src="/clip.mp4"></video>
      <script>
        const v = document.getElementById("v");
        window.__events = [];
        for (const n of ["play", "playing", "timeupdate", "ended"]) {
          v.addEventListener(n, () => window.__events.push(n));
        }
        window.__ended = false;
        v.addEventListener("ended", () => { window.__ended = true; });
        v.play();
      </script></body>`,
      url,
      VP,
      { runScripts: true, keepAlive: true },
    );
    try {
      const win = page.runtime?.globals as Record<string, unknown> | null;
      assert.ok(win !== null && win !== undefined, "keepAlive runtime required");
      // Real-time loop: pump until `ended` or the watchdog expires.
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && win["__ended"] !== true) {
        await pumpFrame(page, 30);
        await new Promise((r) => setTimeout(r, 60));
      }
      const events = (win["__events"] as unknown[]).map(String);
      assert.equal(win["__ended"], true, `ended never fired; events=${events.join(",")}`);
      assert.ok(events.includes("play"), "play event must fire");
      assert.ok(events.includes("playing"), "playing event must fire");
      assert.ok(events.includes("ended"), "ended event must fire");
      assert.ok(
        events.indexOf("play") < events.indexOf("playing"),
        `order: play before playing, got ${events.join(",")}`,
      );
    } finally {
      page.runtime?.disposeWorkers?.();
      page.media?.dispose();
    }
  } finally {
    await close(server);
  }
});

void test("media-src 'none' blocks the media fetch — no wire hit, element errors", async (t) => {
  if (MP4 === null) {
    t.skip("ffmpeg not on PATH");
    return;
  }
  const { server, url, hits } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "video/mp4" });
    res.end(MP4);
  });
  try {
    const page = await loadHtmlDocument(
      `<!doctype html><title>t</title><body><video id="v" src="/clip.mp4"></video>
      <script>
        const v = document.getElementById("v");
        window.__snapshot = () => ({
          readyState: v.readyState,
          networkState: v.networkState,
          error: v.error === null ? null : v.error.code,
        });
      </script></body>`,
      url,
      VP,
      {
        runScripts: true,
        keepAlive: true,
        responseHeaders: { "content-security-policy": "media-src 'none'" },
      },
    );
    try {
      const win = page.runtime?.globals as Record<string, unknown> | null;
      const snap = (win?.["__snapshot"] as () => { readyState: number; networkState: number; error: number | null })();
      assert.equal(hits.get("/clip.mp4") ?? 0, 0, "media-src 'none' must stop the wire hit");
      assert.equal(snap.readyState, 0);
      assert.ok(snap.error !== null, "element must carry a media error");
    } finally {
      page.runtime?.disposeWorkers?.();
      page.media?.dispose();
    }
  } finally {
    await close(server);
  }
});

void test("preload=none suppresses the fetch; play() fetches on demand", async (t) => {
  if (MP4 === null) {
    t.skip("ffmpeg not on PATH");
    return;
  }
  const { server, url, hits } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "video/mp4" });
    res.end(MP4);
  });
  try {
    const page = await loadHtmlDocument(
      `<!doctype html><title>t</title><body><video id="v" preload="none" src="/clip.mp4"></video>
      <script>
        const v = document.getElementById("v");
        window.__start = () => { v.play(); };
        window.__state = () => v.readyState;
      </script></body>`,
      url,
      VP,
      { runScripts: true, keepAlive: true },
    );
    try {
      const win = page.runtime?.globals as Record<string, unknown> | null;
      assert.equal(hits.get("/clip.mp4") ?? 0, 0, "preload=none must not fetch at load");
      (win?.["__start"] as () => void)();
      const deadline = Date.now() + 5000;
      while (Date.now() < deadline && (hits.get("/clip.mp4") ?? 0) === 0) {
        await new Promise((r) => setTimeout(r, 50));
      }
      assert.equal(hits.get("/clip.mp4"), 1, "play() must trigger the deferred fetch");
    } finally {
      page.runtime?.disposeWorkers?.();
      page.media?.dispose();
    }
  } finally {
    await close(server);
  }
});
