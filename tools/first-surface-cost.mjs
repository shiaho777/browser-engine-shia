import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { fileURLToPath } from "node:url";
import { profileTree } from "./process-tree.mjs";

const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const viewport = { width: 1280, height: 800, devicePixelRatio: 1 };

const workload = process.argv[2] === "--workload";
const windows = Number(process.argv[workload ? 5 : 6] ?? 1);
if (!Number.isInteger(windows) || windows < 1 || windows > 8) throw new Error("Expected 1 to 8 concurrent windows");

if (workload) {
  const timeout = setTimeout(() => process.exit(1), 60000);
  const entry = process.argv[4] ?? "server";
  const cpu = process.cpuUsage();
  const boot = performance.now();
  if (entry === "index") await import("../packages/app/dist/index.js");
  if (entry === "launch") await import("../packages/app/dist/launch.js");
  const { createAppShell } = await import("../packages/app/dist/server.js");
  const open = async () => {
    const app = createAppShell({}, process.argv[3]);
    const disconnect = app.connect(() => {});
    try {
      const ready = performance.now();
      const usage = process.cpuUsage(cpu);
      const bootCpuMs = (usage.user + usage.system) / 1000;
      const bootRss = process.memoryUsage.rss();
      const response = await app.resize(viewport);
      const active = response.tabs.find(tab => tab.active);
      if (!active || active.crashed || active.url !== process.argv[3]) throw new Error("Document did not load");
      const loaded = performance.now();
      const frame = await app.surface(active.id, null);
      const presented = performance.now();
      if (frame.patch || frame.width !== viewport.width || frame.height !== viewport.height ||
          frame.pixels?.length !== frame.width * frame.height * 4) throw new Error("Incomplete surface");
      const pixels = new Uint32Array(frame.pixels.buffer, frame.pixels.byteOffset, frame.pixels.byteLength / 4);
      if (!pixels.some(pixel => pixel !== pixels[0])) throw new Error("Blank surface");
      console.log("surface " + JSON.stringify({ title: active.title, entry, bootCpuMs, bootRss, bootMs: ready - boot, navigationMs: loaded - ready,
        transferMs: presented - loaded, firstSurfaceMs: presented - boot, pixels: digest(frame.pixels) }));
    } finally {
      disconnect();
      await app.close();
    }
  };
  try {
    await Promise.all(Array.from({ length: windows }, open));
  } finally {
    clearTimeout(timeout);
  }
} else {
  const [, , destination, file, baseline, entry = "server"] = process.argv;
  if (!["server", "index", "launch"].includes(entry)) throw new Error("Invalid shell entry");
  if (!file || !destination) throw new Error("Expected report path and a self-contained HTML document");
  const html = await readFile(file);
  const reference = baseline ? JSON.parse(await readFile(baseline, "utf8")) : undefined;
  if (reference && (reference.html !== digest(html) || reference.viewport?.width !== viewport.width ||
      reference.viewport.height !== viewport.height || reference.viewport.devicePixelRatio !== viewport.devicePixelRatio)) {
    throw new Error("First surface comparison requires identical HTML and viewport");
  }
  let visits = 0;
  const server = createServer((request, response) => {
    if (request.url !== "/") return response.writeHead(404).end();
    visits++;
    response.writeHead(200, { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" }).end(html);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + server.address().port + "/";
    const surfaces = [];
    const report = await profileTree(process.execPath, [fileURLToPath(import.meta.url), "--workload", url, entry, String(windows)], 4, line => {
      if (line.startsWith("surface ")) surfaces.push(JSON.parse(line.slice(8)));
    }, true);
    if (report.summary.code !== 0 || surfaces.length !== windows || visits !== windows) throw new Error("Invalid first surface");
    const surface = surfaces.reduce((a, b) => a.firstSurfaceMs > b.firstSurfaceMs ? a : b);
    if (surfaces.some(frame => frame.pixels !== (reference?.surface?.pixels ?? surface.pixels))) throw new Error("First surface pixels changed");
    await writeFile(destination, JSON.stringify({ ...report, viewport, html: digest(html), visits, surface, ...(windows > 1 ? { windows, surfaces } : {}) }, null, 2) + "\n");
    console.log(report.summary, surface);
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
