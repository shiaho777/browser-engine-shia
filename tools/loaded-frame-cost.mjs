import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { profileTree } from "./process-tree.mjs";

const viewport = { width: 800, height: 480, devicePixelRatio: 1 };
const duration = 5000;
const html = `<!doctype html><meta charset="utf-8"><style>body{margin:0}section{height:32px;display:flex}
b{width:8em}canvas{display:block}</style><canvas width="800" height="128"></canvas>
${"<section><b>Article</b><span>Document window</span></section>".repeat(220)}
<script>
const paint = document.querySelector("canvas").getContext("2d");
let n = 0;
function work(ms) {
  const end = performance.now() + ms;
  while (performance.now() < end) {}
}
function animate() {
  work(3);
  paint.fillStyle = "rgb(" + (++n % 256) + ",100,180)";
  paint.fillRect(0,0,800,128);
  requestAnimationFrame(animate);
}
setInterval(() => work(6), 2);
setInterval(() => work(3), 4);
requestAnimationFrame(animate);
</script>`;

if (process.argv[2] === "--workload") {
  const { createAppShell } = await import("../packages/app/dist/server.js");
  const app = createAppShell({}, process.argv[3]);
  const frames = [];
  let id, started, reading, error, queued = false;
  const sample = async () => {
    do {
      queued = false;
      const frame = await app.surface(id);
      const ms = performance.now() - started;
      if (frame.patch || frame.pixels?.length !== viewport.width * viewport.height * 4) throw new Error("Incomplete surface");
      if (ms <= duration && frame.frameRev !== frames.at(-1)?.revision) {
        frames.push({ ms, revision: frame.frameRev, red: frame.pixels[0] });
      }
    } while (queued && performance.now() - started < duration);
  };
  const disconnect = app.connect(event => {
    if (id === undefined || event.type !== "frame" || event.frame.tabId !== id || error || performance.now() - started >= duration) return;
    if (reading) queued = true;
    else reading = sample().catch(reason => { error = reason; }).finally(() => { reading = undefined; });
  });
  try {
    const active = (await app.resize(viewport)).tabs.find(tab => tab.active);
    if (!active || active.crashed) throw new Error("Missing page");
    started = performance.now();
    id = active.id;
    await delay(duration);
    await reading;
    if (error) throw error;
    if (new Set(frames.map(frame => frame.red)).size < 3) throw new Error("Animation did not advance");
    console.log("frames " + JSON.stringify(frames));
  } finally {
    disconnect();
    await app.close();
  }
} else {
  if (!process.argv[2]) throw new Error("Expected output path");
  const server = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end(html));
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + server.address().port + "/";
    let frames;
    const report = await profileTree(process.execPath, [fileURLToPath(import.meta.url), "--workload", url], 100, line => {
      if (line.startsWith("frames ")) frames = JSON.parse(line.slice(7));
    });
    if (report.summary.code !== 0 || !frames) throw new Error("Frame capture failed");
    const gaps = frames.slice(1).map((frame, index) => frame.ms - frames[index].ms).sort((a, b) => a - b);
    const percentile = p => gaps[Math.ceil(p * gaps.length) - 1];
    const delivery = {
      frames: frames.length, firstMs: frames[0].ms, endGapMs: duration - frames.at(-1).ms,
      medianMs: percentile(0.5), p95Ms: percentile(0.95), maxMs: percentile(1),
      over50ms: gaps.filter(ms => ms > 50).length, over100ms: gaps.filter(ms => ms > 100).length,
    };
    await writeFile(process.argv[2], JSON.stringify({ ...report, duration, viewport, delivery, frames }, null, 2) + "\n");
    console.log(delivery, report.summary);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
