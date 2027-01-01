import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createServer } from "node:http";
import { createInterface } from "node:readline";
import { finished } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

const { positionals, values } = parseArgs({ allowPositionals: true, options: {
  duration: { type: "string", default: "16" },
  "steady-gate": { type: "boolean" },
  "cadence-gate": { type: "boolean" },
  "visible-window": { type: "boolean" },
} });
if (process.platform !== "darwin") throw new Error("The system sample capture requires macOS.");
const duration = Number(values.duration);
if (!Number.isSafeInteger(duration) || duration < 4 || positionals.length > 1) {
  throw new Error("Use an output directory and a duration of at least four whole seconds.");
}
const directory = positionals[0] === undefined ? await mkdtemp(join(tmpdir(), "shia-av-")) : resolve(positionals[0]);
await mkdir(directory, { recursive: true });
const path = (name) => join(directory, name);
const captureSource = fileURLToPath(new URL("./native-av-capture-macos.swift", import.meta.url));
execFileSync("xcrun", ["swiftc", "-parse-as-library", "-O", captureSource, "-o", path("capture")], { stdio: "inherit" });
const fixture = path("marked.mp4");
const gain = duration >= 300 ? 0.04 : 0.2;
execFileSync("ffmpeg", [
  "-y", "-v", "error",
  "-f", "lavfi", "-i", `color=c=black:s=320x180:r=30:d=${duration}`,
  "-f", "lavfi", "-i", `aevalsrc=if(lt(mod(n\\,48000)\\,12000)\\,${gain}*sin(2*PI*880*t)\\,0):s=48000:d=${duration}`,
  "-vf", "drawbox=x=0:y=0:w=96:h=96:color=white:t=fill:enable='lt(mod(t,1),0.25)'",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "30", "-tune", "zerolatency", "-c:a", "aac",
  "-movflags", "+faststart", "-shortest", fixture,
]);
const bytes = await readFile(fixture);
const sourceAudio = execFileSync("ffmpeg", ["-v", "error", "-i", fixture, "-vn", "-t", "16", "-f", "f32le", "-ac", "1", "-ar", "48000", "pipe:1"],
  { maxBuffer: 10 * 1024 * 1024 });
const decodedOnsets = [];
for (let second = 0; second < Math.min(16, duration); second++) {
  const start = Math.max(0, second * 48000 - 600);
  const end = Math.min(start + 1800, sourceAudio.length / 4);
  for (let index = start; index < end; index++) {
    if (Math.abs(sourceAudio.readFloatLE(index * 4)) >= 0.006) {
      decodedOnsets.push({ second, time:index / 48000, offsetMs:(index / 48000 - second) * 1000 });
      break;
    }
  }
}

function signalStarts(samples, active, timestamp) {
  const starts = [];
  let previous = samples.length > 0 && active(samples[0]);
  for (const sample of samples.slice(1)) {
    const current = active(sample);
    if (current && !previous) starts.push(timestamp(sample));
    previous = current;
  }
  return starts;
}

function percentile(samples, fraction) {
  if (samples.length === 0) return null;
  const sorted = samples.slice().sort((left, right) => left - right);
  return sorted[Math.ceil(sorted.length * fraction) - 1];
}

async function readCapture(filename) {
  const batches = createInterface({ input: createReadStream(filename) });
  let captured = null;
  let incomplete = 0;
  for await (const line of batches) {
    let entry;
    try {
      entry = JSON.parse(line);
    } catch {
      incomplete++;
      continue;
    }
    if (captured === null) {
      captured = { ...entry, screen: [], audio: [], screenStatus: {} };
    } else {
      captured.screen.push(...entry.screen);
      captured.audio.push(...entry.audio);
      for (const [status, count] of Object.entries(entry.screenStatus ?? {})) {
        captured.screenStatus[status] = (captured.screenStatus[status] ?? 0) + count;
      }
    }
  }
  return { ...(captured ?? { window: null, screen: [], audio: [], screenStatus: {} }), incomplete };
}

let armed = false;
const pageEvents = [];
const html = `<!doctype html><meta charset="utf-8"><title>Shia AV capture fixture</title>
<style>body{background:black;margin:0}video{display:block;width:320px;height:180px}</style>
<video aria-label="Audio and video timing marker"></video>
<script>
const video = document.querySelector('video');
const report = name => fetch('/report?name=' + name + '&position=' + video.currentTime);
for (const name of ['playing','waiting','ended','error']) video.addEventListener(name, () => report(name));
async function ready() {
  if (await fetch('/start').then(response => response.text()) === 'yes') {
    video.src = '/marked.mp4';
    video.play().catch(() => report('play-rejected'));
  } else setTimeout(ready, 80);
}
ready();
</script>`;
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/report") {
    pageEvents.push({ name:url.searchParams.get("name"),position:Number(url.searchParams.get("position")),received:performance.now() });
    res.writeHead(204).end();
    return;
  }
  if (url.pathname === "/start") {
    res.writeHead(200, { "cache-control": "no-store" }).end(armed ? "yes" : "no");
    return;
  }
  if (url.pathname === "/marked.mp4") {
    const headers = { "content-type": "video/mp4", "accept-ranges": "bytes" };
    const range = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range ?? "");
    if (range) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), bytes.length - 1) : bytes.length - 1;
      if (start <= end) {
        res.writeHead(206, {
          ...headers, "content-range": `bytes ${start}-${end}/${bytes.length}`, "content-length": end - start + 1,
        }).end(bytes.subarray(start, end + 1));
      } else res.writeHead(416, { "content-range": `bytes */${bytes.length}` }).end();
      return;
    }
    res.writeHead(200, { ...headers, "content-length": bytes.length }).end(bytes);
    return;
  }
  res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(html);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + server.address().port;
const launcher = process.env.SHIA_PACKAGE_LAUNCHER;
const binary = launcher === undefined ? process.execPath : resolve(launcher);
const entry = fileURLToPath(new URL("../packages/app/dist/launch.js", import.meta.url));
const launch = [...(launcher === undefined ? ["--experimental-vm-modules", entry, "--native"] : []), "--temp-profile", "--url", url];
const app = spawn(binary, launch, {
  env: { ...process.env, ...(launcher === undefined ? {} : { PATH: "/usr/bin:/bin" }), SHIA_RENDER_TRACE: "1", SHIA_NATIVE_JOURNEY: "1", SHIA_NATIVE_JOURNEY_POINTER_SOURCE:"replay",
    SHIA_NATIVE_JOURNEY_FLOATING: values["visible-window"] ? "1" : "0",
    SHIA_NATIVE_JOURNEY_SIZE:"480x270", SHIA_NATIVE_JOURNEY_SELECTORS:'["video"]' },
  stdio:["ignore","ignore","pipe"],
});
const appClosed = once(app, "close");
const appExited = once(app, "exit");
const lines = createInterface({ input: app.stderr });
const trace = createWriteStream(path("shia-trace.log"));
app.stderr.pipe(trace);
let pid = null;
let device = null;
let queue = null;
let underruns = 0;
let lastVideo = null;
let videoFrames = 0;
let videoSkippedFrames = 0;
const videoGaps = [];
const longVideoGaps = [];
const visibility = [];
const clockSamples = [];
lines.on("line", (line) => {
  const prefix = "[shia-desktop] ";
  if (!line.startsWith(prefix)) return;
  const event = JSON.parse(line.slice(prefix.length));
  if (event.event === "journey-window") pid = event.pid;
  else if (event.event === "audio-device") device = event;
  else if (event.event === "audio-queue-depth") queue = event;
  else if (event.event === "audio-state") underruns = Math.max(underruns, event.shortReads);
  else if (event.event === "window-clock") {
    const before = Number(event.beforeNs);
    const after = Number(event.afterNs);
    if (Number.isSafeInteger(before) && Number.isSafeInteger(after) && after >= before && /^\d+$/.test(event.hostTicks) &&
        Number.isSafeInteger(event.numerator) && event.numerator > 0 && Number.isSafeInteger(event.denominator) && event.denominator > 0) {
      const host = Number(BigInt(event.hostTicks) * BigInt(event.numerator) / BigInt(event.denominator));
      clockSamples.push({ offsetNs: host - (before + after) / 2, bracketNs: after - before });
    }
  } else if (event.event === "window-visibility") {
    const { event: _, ...state } = event;
    visibility.push(state);
  } else if (event.event === "video-presented") {
    const time = Number(event.sdlTicksNS) / 1e6;
    if (lastVideo !== null && lastVideo.key === event.key && lastVideo.revision === event.revision) {
      if (event.mediaTime <= lastVideo.mediaTime) return;
      const gapMs = time - lastVideo.time;
      videoGaps.push(gapMs);
      if (gapMs > 100) {
        const { nativeReadMs, nativeQueueMs, nativeUploadMs, nativeDrawMs, nativePresentMs,
          nativeRenderFlushMs, nativeRenderSubmitMs, frameToAcknowledgementMs } = event;
        longVideoGaps.push({ startSDLMillis: lastVideo.time, endSDLMillis: time, gapMs,
          startMediaTime: lastVideo.mediaTime, endMediaTime: event.mediaTime,
          nativeReadMs, nativeQueueMs, nativeUploadMs, nativeDrawMs, nativePresentMs,
          nativeRenderFlushMs, nativeRenderSubmitMs, frameToAcknowledgementMs });
      }
      videoSkippedFrames += Math.max(0, Math.round((event.mediaTime - lastVideo.mediaTime) * 30) - 1);
    }
    lastVideo = { key: event.key, revision: event.revision, time, mediaTime: event.mediaTime };
    videoFrames++;
  }
});

const timeout = performance.now() + 9000;
try {
  while (pid === null && performance.now() < timeout && app.exitCode === null) await delay(40);
  assert.ok(pid !== null && pid > 0, "Expected a native Shia window");
  const journal = path("system-av.ndjson");
  await writeFile(journal, "");
  const capturer = spawn(path("capture"), [String(pid), String(duration + 3), "40", "105", journal], {
    env: { ...process.env, SHIA_NATIVE_CAPTURE_FLOATING: values["visible-window"] ? "1" : "0" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const captureClosed = once(capturer, "close");
  let error = "";
  capturer.stderr.on("data", (chunk) => { error += chunk; });
  const ready = createInterface({ input:capturer.stdout });
  ready.on("line", (line) => { if (line === "ready") armed = true; });
  let captureTimedOut = false;
  const timer = setTimeout(() => { captureTimedOut = true; capturer.kill("SIGTERM"); }, (duration + 10) * 1000);
  const earlyAppExit = await Promise.race([appExited, captureClosed.then(() => null)]);
  if (earlyAppExit !== null) capturer.kill("SIGTERM");
  const [code, signal] = await captureClosed;
  clearTimeout(timer);
  ready.close();
  const captured = await readCapture(journal);
  await writeFile(path("system-av.json"), JSON.stringify(captured) + "\n");
  const captureExit = { code, signal, earlyAppExit, captureTimedOut, userStopped: code === 2, error: error.trim() };
  const screenMarkers = signalStarts(captured.screen, (sample) => sample.luminance > 190, (sample) => sample.time);
  const audioMarkers = signalStarts(captured.audio, (sample) => sample.firstSignal !== undefined, (sample) => sample.firstSignal);
  const offsets = [];
  let index = 0;
  for (const time of audioMarkers) {
    while (index + 1 < screenMarkers.length && Math.abs(time - screenMarkers[index + 1]) < Math.abs(time - screenMarkers[index])) index++;
    const picture = screenMarkers[index];
    if (picture === undefined || Math.abs(picture - time) > 0.35) continue;
    offsets.push({ audio: time, picture, offsetMs: (time - picture) * 1000 });
    index++;
  }
  const steady = offsets.slice(1).map(({ offsetMs }) => Math.abs(offsetMs));
  const ended = pageEvents.find(({ name }) => name === "ended") ?? null;
  const clockOffsets = clockSamples.map((sample) => sample.offsetNs);
  const offsetNs = percentile(clockOffsets, 0.5);
  const toHostSeconds = (sdlMilliseconds) => offsetNs === null ? null : sdlMilliseconds / 1000 + offsetNs / 1e9;
  const visibilityTimeline = visibility.map((state) => ({ ...state, hostTime: state.sdlTicksNS === undefined
    ? null : toHostSeconds(Number(state.sdlTicksNS) / 1e6) }));
  const displayDeltas = captured.screen.filter((sample) => Number.isFinite(sample.displayTimeSeconds))
    .map((sample) => Math.abs(sample.displayTimeSeconds - sample.time) * 1000);
  const result = {
    duration, window: captured.window, screenSamples: captured.screen.length, audioSamples: captured.audio.length, captureExit,
    device, queue, ended, underruns, screenMarkers: screenMarkers.length, audioMarkers: audioMarkers.length,
    firstMarkerMs: offsets[0]?.offsetMs ?? null, steadyAbsoluteP95Ms: percentile(steady, 0.95),
    steadyAbsoluteMaxMs: percentile(steady, 1), offsets, decodedOnsets,
    videoFrames, videoSkippedFrames,
    videoSubmissionP95Ms: percentile(videoGaps, 0.95), videoSubmissionMaxMs: percentile(videoGaps, 1),
    clockCalibration: offsetNs === null ? null : {
      samples: clockSamples.length, offsetSeconds: offsetNs / 1e9,
      maxSampleBracketMs: Math.max(...clockSamples.map((sample) => sample.bracketNs)) / 1e6,
      maxOffsetResidualMs: Math.max(...clockOffsets.map((offset) => Math.abs(offset - offsetNs))) / 1e6,
    },
    captureTiming: {
      screenStatus: captured.screenStatus,
      displayTimeToPtsAbsoluteP95Ms: percentile(displayDeltas, 0.95),
      screenDeliveryP95Ms: percentile(captured.screen.map((sample) => (sample.received - sample.time) * 1000), 0.95),
      audioDeliveryP95Ms: percentile(captured.audio.map((sample) => (sample.received - sample.time) * 1000), 0.95),
    },
    visibility: visibilityTimeline,
    longVideoGaps: longVideoGaps.map((gap) => ({ ...gap,
      startHostTime: toHostSeconds(gap.startSDLMillis), endHostTime: toHostSeconds(gap.endSDLMillis),
      startVisibility: visibilityTimeline.findLast((event) => Number(event.sdlTicksNS) / 1e6 <= gap.startSDLMillis)?.visible ?? null,
      visibilityChanges: visibilityTimeline.filter((event) => {
        const time = Number(event.sdlTicksNS) / 1e6;
        return time > gap.startSDLMillis && time <= gap.endSDLMillis;
      }),
    })),
  };
  await writeFile(path("result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ directory, ...result }, null, 2));
  assert.equal(earlyAppExit, null, "The Shia window stopped before capture completed");
  assert.equal(code, 0, captureExit.userStopped ? "Native capture was stopped before the sample completed"
    : "Native capture exited with " + (signal ?? error));
  assert.ok(captured.window !== null, "Expected the captured window identity");
  assert.equal(captured.incomplete, 0, "Expected complete capture records");
  if (values["steady-gate"]) {
    assert.equal(offsets.length, duration, "Expected each source marker in both system streams");
    assert.ok(ended !== null && ended.position >= duration - 0.05, "Expected playback through the end");
    assert.equal(underruns, 0, "Expected no native audio underruns");
    assert.ok(result.steadyAbsoluteP95Ms !== null && result.steadyAbsoluteP95Ms <= 40, "Steady audio and video diverged");
  }
  if (values["cadence-gate"]) {
    assert.ok(result.videoSubmissionP95Ms !== null && result.videoSubmissionP95Ms <= 50, "New video frame p95 exceeded 50 ms");
    assert.ok(result.videoSubmissionMaxMs !== null && result.videoSubmissionMaxMs <= 100, "New video frame gap exceeded 100 ms");
  }
} finally {
  app.kill("SIGTERM");
  const exit = await Promise.race([appClosed, delay(2500, null, { ref:false })]);
  if (exit === null) {
    app.kill("SIGKILL");
    await appClosed;
  }
  lines.close();
  await finished(trace);
  await writeFile(path("page-events.json"), JSON.stringify(pageEvents, null, 2) + "\n");
  await writeFile(path("source-onsets.json"), JSON.stringify(decodedOnsets, null, 2) + "\n");
  await new Promise((done) => { server.close(done); server.closeAllConnections(); });
}
