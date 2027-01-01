import { nativeVideoTiming } from "./continuity/video-timing.mjs";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const directory = process.argv[2] === undefined ? await mkdtemp(join(tmpdir(), "shia-native-video-")) : resolve(process.argv[2]);
await mkdir(directory, { recursive: true });
const clip = join(directory, "marked.mp4");
const headless = process.env.SHIA_NATIVE_VIDEO_HEADLESS === "1";
const fragmented = process.env.SHIA_NATIVE_VIDEO_MSE === "1";
const scratch = process.env.SHIA_NATIVE_VIDEO_CHECK_CLEANUP === "1" ? await mkdtemp(join(directory, "scratch-")) : undefined;
execFileSync("ffmpeg", [
  "-y", "-v", "error", "-f", "lavfi", "-i", "testsrc2=size=320x180:rate=24:duration=15",
  "-f", "lavfi", "-i", "sine=frequency=440:sample_rate=48000:duration=15",
  "-vf", "drawbox=x=0:y=0:w=64:h=64:color=white:t=fill:enable='lt(mod(t,1),0.125)'",
  "-af", "volume=0.08:enable='gte(mod(t,1),0.125)'",
  "-c:v", "libx264", "-pix_fmt", "yuv420p", "-g", "24", "-c:a", "aac", "-movflags",
  fragmented ? "+frag_keyframe+empty_moov+default_base_moof" : "+faststart", "-shortest", clip,
]);
const bytes = await readFile(clip);
let split = 0;
if (fragmented) {
  let fragments = 0;
  for (let start = 0; start + 8 <= bytes.length;) {
    const length = bytes.readUInt32BE(start);
    assert.ok(length >= 8 && start + length <= bytes.length);
    if (bytes.toString("ascii", start + 4, start + 8) === "moof" && ++fragments === 3) {
      split = start;
      break;
    }
    start += length;
  }
  assert.ok(split > 0);
}
const html = `<!doctype html><title>Shia native video check</title>
<style>
body { margin: 16px; height: 200vh; font: 20px sans-serif; background: #f1f4f7 }
.player { position: relative; width: 480px; height: 270px }
video { display: block; width: 100%; height: 100% }
.label { position: absolute; z-index: 1; right: 8px; bottom: 8px; color: white; background: rgba(0,0,0,.7); padding: 6px }
</style>
<h1>Native video, independent of document work</h1>
<div class="player"><video ${fragmented ? "" : 'src="/marked.mp4" autoplay'}></video><span class="label">Overlay</span></div>
<p id="state">Waiting for the first device samples</p>
<script>
const state = document.getElementById('state');
const video = document.querySelector('video');
function mark(name) {
  fetch('/event?name=' + name + '&wall=' + Date.now());
}
function run() {
  setTimeout(() => {
    mark('stall-start');
    const end = performance.now() + ${fragmented ? 1800 : 850};
    while (performance.now() < end) {}
    mark('stall-end');
    state.textContent = 'Long task finished';
  }, ${fragmented ? 350 : 500});
  setTimeout(() => {
    window.scrollTo(0, 60);
    state.textContent = 'Scrolled with video playing';
    mark('scroll');
  }, ${fragmented ? 2500 : 1600});
  setTimeout(() => {
    document.querySelector('.label').style.backgroundColor = 'rgba(0,48,128,.85)';
    mark('overlay-edit');
  }, ${fragmented ? 2800 : 1900});
  setTimeout(() => {
    video.pause();
    mark('pause');
  }, ${fragmented ? 3750 : 2850});
  setTimeout(() => {
    video.currentTime = 7.25;
    video.play();
    mark('seek');
  }, ${fragmented ? 4750 : 3850});
}
function arm() {
  fetch('/ready').then(response => response.text()).then(status => {
    if (status === 'yes') run();
    else setTimeout(arm, 100);
  });
}
${fragmented ? `
const source = new MediaSource();
source.onsourceopen = async () => {
  try {
    const data = await fetch('/marked.mp4').then(response => response.arrayBuffer());
    const buffer = source.addSourceBuffer('video/mp4; codecs="avc1.64000c,mp4a.40.2"');
    const append = bytes => new Promise((resolve, reject) => {
      buffer.onerror = reject;
      buffer.onupdateend = resolve;
      buffer.appendBuffer(bytes);
    });
    await append(data.slice(0, ${split}));
    await video.play();
    await append(data.slice(${split}));
    source.endOfStream();
    arm();
  } catch (error) {
    state.textContent = String(error);
    mark('mse-error');
  }
};
video.src = URL.createObjectURL(source);
` : "setTimeout(arm, 100);"}
</script>`;
const events = [];
const trace = [];
const record = (fields) => events.push({ received: performance.timeOrigin + performance.now(), ...fields });
let videoFrames = 0;
let heard = false;
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  switch (url.pathname) {
    case "/event":
      record({ event: "page", phase: url.searchParams.get("name"), wall: Number(url.searchParams.get("wall")) });
      response.writeHead(204).end();
      return;
    case "/ready":
      response.writeHead(200, { "content-type": "text/plain" }).end(videoFrames >= 8 && heard ? "yes" : "no");
      return;
    case "/marked.mp4":
      response.writeHead(200, { "content-type": "video/mp4", "content-length": bytes.length }).end(bytes);
      return;
    default:
      response.writeHead(200, { "content-type": "text/html" }).end(html);
  }
});
await new Promise((done) => server.listen(0, "127.0.0.1", done));
const app = fileURLToPath(new URL("../packages/app/dist/launch.js", import.meta.url));
const launcher = process.env.SHIA_PACKAGE_LAUNCHER;
const command = launcher === undefined ? process.execPath : resolve(launcher);
const args = launcher === undefined ? ["--experimental-vm-modules", app, "--native"] : [];
const child = spawn(command, [...args, "--temp-profile",
  "--url", `http://127.0.0.1:${server.address().port}/`], {
  env: {
    ...process.env, ...(headless ? { SDL_VIDEO_DRIVER: "dummy", SDL_RENDER_DRIVER: "software", SDL_AUDIO_DRIVER: "dummy" } : {}), ...(launcher === undefined ? {} : { PATH: "/usr/bin:/bin" }),
    ...(scratch === undefined ? {} : { TMPDIR: scratch, TMP: scratch, TEMP: scratch }), SHIA_RENDER_TRACE: "1",
  },
  stdio: ["ignore", "inherit", "pipe"],
});
let stopRequested = false;
function requestStop() {
  if (stopRequested) return;
  stopRequested = true;
  child.kill("SIGTERM");
}
const lines = createInterface({ input: child.stderr });
lines.on("line", (line) => {
  trace.push(line);
  const prefix = "[shia-desktop] ";
  if (!line.startsWith(prefix)) return;
  const entry = JSON.parse(line.slice(prefix.length));
  record(entry);
  if (entry.event === "video-presented") videoFrames++;
  if (entry.event === "audio-output" && entry.nonSilentBlocks > 0) heard = true;
  const seek = events.find((item) => item.event === "page" && item.phase === "seek");
  if (seek !== undefined && performance.timeOrigin + performance.now() > seek.wall + 1450) requestStop();
});
const timer = setTimeout(requestStop, 28000);
try {
  const code = await new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", done);
  });
  assert.equal(code, 0);
  if (scratch !== undefined) assert.deepEqual(await readdir(scratch), [], "Expected shutdown to reclaim renderer temporary files");
  const result = nativeVideoTiming(events, trace, headless, fragmented);
  if (headless) await writeFile(join(directory, "headless-timing.json"), JSON.stringify(result, null, 2) + "\n");
  assert.ok(result.sharedWindows > 0, "Expected the native audio queue to read decoded windows directly");
  await writeFile(join(directory, headless ? "headless-result.json" : "result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ directory, ...result }, null, 2));
} finally {
  clearTimeout(timer);
  lines.close();
  server.closeAllConnections();
  server.close();
  await writeFile(join(directory, "events.json"), JSON.stringify(events, null, 2) + "\n");
  await writeFile(join(directory, "trace.log"), trace.join("\n") + "\n");
}
