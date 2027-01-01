import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const directory = process.argv[2] === undefined
  ? await mkdtemp(join(tmpdir(), "shia-native-audio-check-"))
  : resolve(process.argv[2]);
await mkdir(directory, { recursive: true });

const sampleRate = 24000;
const tone = Buffer.alloc(44 + sampleRate * 24 * 2);
tone.write("RIFF");
tone.writeUInt32LE(tone.length - 8, 4);
tone.write("WAVEfmt ", 8);
tone.writeUInt32LE(16, 16);
tone.writeUInt16LE(1, 20);
tone.writeUInt16LE(1, 22);
tone.writeUInt32LE(sampleRate, 24);
tone.writeUInt32LE(sampleRate * 2, 28);
tone.writeUInt16LE(2, 32);
tone.writeUInt16LE(16, 34);
tone.write("data", 36);
tone.writeUInt32LE(tone.length - 44, 40);
for (let frame = 0; frame < (tone.length - 44) / 2; frame++) {
  tone.writeInt16LE(Math.round(Math.sin(2 * Math.PI * 440 * frame / sampleRate) * 6000), 44 + frame * 2);
}

const html = `<!doctype html><title>Shia native audio check</title>
<h1>Shia native audio check</h1>
<audio src="/tone.wav" autoplay controls></audio>
<output>Starting</output>
<script>
const tone = document.querySelector('audio');
const output = document.querySelector('output');
function report(name) {
  output.textContent = name;
  fetch('/event?name=' + name + '&time=' + tone.currentTime + '&wall=' + Date.now());
}
tone.addEventListener('playing', () => report('playing'));
function exercise() {
  setTimeout(() => {
    report('stall-start');
    const end = performance.now() + 850;
    while (performance.now() < end) {}
    report('stall-end');
  }, 1400);
  setTimeout(() => { tone.pause(); report('pause'); }, 3100);
  setTimeout(() => { tone.currentTime = 12.5; report('resume'); tone.play(); }, 4400);
  setTimeout(() => { tone.muted = true; report('mute'); }, 6300);
  setTimeout(() => { tone.volume = .35; tone.muted = false; report('unmute'); }, 7400);
}
function waitForDevice() {
  fetch('/warm').then(response => response.text()).then(state => {
    if (state === 'ready') exercise();
    else setTimeout(waitForDevice, 100);
  });
}
setTimeout(waitForDevice, 100);
</script>`;

const events = [];
const trace = [];
const record = (detail) => events.push({ received: performance.timeOrigin + performance.now(), ...detail });
let firstSound;
let reducedBlocks = 0;
let stopTimer;
const server = createServer((request, response) => {
  const url = new URL(request.url, "http://127.0.0.1");
  if (url.pathname === "/tone.wav") {
    const headers = { "content-type": "audio/wav", "accept-ranges": "bytes" };
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    if (range !== null) {
      const start = Number(range[1]);
      const end = range[2] ? Math.min(Number(range[2]), tone.length - 1) : tone.length - 1;
      if (start > end) response.writeHead(416, { "content-range": `bytes */${tone.length}` }).end();
      else response.writeHead(206, { ...headers, "content-length": end - start + 1,
        "content-range": `bytes ${start}-${end}/${tone.length}` }).end(tone.subarray(start, end + 1));
    } else response.writeHead(200, { ...headers, "content-length": tone.length }).end(tone);
  } else if (url.pathname === "/event") {
    record({ event: "page", name: url.searchParams.get("name"), mediaTime: Number(url.searchParams.get("time")),
      wall: Number(url.searchParams.get("wall")) });
    response.writeHead(204).end();
  } else if (url.pathname === "/warm") {
    response.writeHead(200, { "content-type": "text/plain" }).end(firstSound === undefined ? "wait" : "ready");
  } else {
    response.writeHead(200, { "content-type": "text/html" }).end(html);
  }
});

await new Promise((done) => server.listen(0, "127.0.0.1", done));
const index = fileURLToPath(new URL("../packages/app/dist/launch.js", import.meta.url));
const launcher = process.env.SHIA_PACKAGE_LAUNCHER;
const command = launcher === undefined ? process.execPath : resolve(launcher);
const args = launcher === undefined ? ["--experimental-vm-modules", index, "--native"] : [];
const child = spawn(command, [...args, "--temp-profile",
  "--url", `http://127.0.0.1:${server.address().port}/`], {
  env: { ...process.env, ...(launcher === undefined ? {} : { PATH: "/usr/bin:/bin" }), SHIA_RENDER_TRACE: "1" },
  stdio: ["ignore", "inherit", "pipe"],
});
const lines = createInterface({ input: child.stderr });
lines.on("line", (line) => {
  trace.push(line);
  const prefix = "[shia-desktop] ";
  if (!line.startsWith(prefix)) return;
  const entry = JSON.parse(line.slice(prefix.length));
  record(entry);
  if (entry.event !== "audio-output" || entry.nonSilentBlocks === 0) return;
  firstSound ??= events.at(-1).received;
  if (entry.peak > 0.03 && entry.peak < 0.10 && ++reducedBlocks >= 10) child.kill("SIGTERM");
});

try {
  stopTimer = setTimeout(() => child.kill("SIGTERM"), 22000);
  const code = await new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", done);
  });
  assert.equal(code, 0);
  const device = events.find((entry) => entry.event === "audio-device");
  assert.ok(device && !["disk", "dummy"].includes(device.driver), "A physical output path is required");
  assert.ok(!events.some((entry) => entry.event === "audio-error" || entry.event === "audio-pipe-error"));
  const page = (name) => events.find((entry) => entry.event === "page" && entry.name === name);
  const start = page("stall-start");
  const end = page("stall-end");
  assert.ok(start && end && end.wall - start.wall >= 800, "The document must execute the long task");
  const duringStall = events.filter((entry) => entry.received >= start.wall + 30 && entry.received <= end.wall - 30);
  const mix = duringStall.filter((entry) => entry.event === "audio-output");
  const blocks = mix.reduce((sum, entry) => sum + entry.blocks, 0);
  const nonSilent = mix.reduce((sum, entry) => sum + entry.nonSilentBlocks, 0);
  const maxGapMs = Math.max(...mix.map((entry) => entry.maxIntervalUs / 1000));
  const states = duringStall.filter((entry) => entry.event === "audio-state");
  assert.ok(blocks > 12 && blocks === nonSilent);
  assert.ok(maxGapMs <= Math.max(50, 1750 * device.period / device.rate));
  assert.ok(states.length > 12 && states.every((entry) => entry.shortReads === 0));
  assert.ok((states.at(-1).consumed - states[0].consumed) / sampleRate > 0.65);
  const pause = page("pause");
  const resume = page("resume");
  const mute = page("mute");
  const unmute = page("unmute");
  assert.ok(pause && resume && mute && unmute);
  for (const [begin, finish] of [[pause, resume], [mute, unmute]]) {
    assert.ok(events.some((entry) => entry.event === "audio-idle" && entry.received >= begin.wall - 40 && entry.received < finish.wall));
    assert.ok(!events.some((entry) => entry.event === "audio-output" && entry.nonSilentBlocks > 0
      && entry.received >= begin.wall + 450 && entry.received < finish.wall));
  }
  assert.ok(events.some((entry) => entry.event === "audio-state" && entry.id !== states[0].id
    && entry.received >= resume.wall && entry.mediaTime >= 12.5 && entry.mediaTime < 13.5));
  assert.ok(reducedBlocks >= 10);
  const result = { device, firstSoundMs: Math.round(firstSound - page("playing").wall), stallMs: end.wall - start.wall,
    blocks, nonSilent, maxGapMs, shortReads: states.at(-1).shortReads, reducedBlocks };
  await writeFile(join(directory, "result.json"), JSON.stringify(result, null, 2) + "\n");
  console.log(JSON.stringify({ directory, ...result }, null, 2));
} finally {
  clearTimeout(stopTimer);
  lines.close();
  server.closeAllConnections();
  server.close();
  await writeFile(join(directory, "events.json"), JSON.stringify(events, null, 2) + "\n");
  await writeFile(join(directory, "trace.log"), trace.join("\n") + "\n");
}
