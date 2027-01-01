import { once } from "node:events";
import { createServer } from "node:http";
import { createHash } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { profileTree } from "./process-tree.mjs";

const dynamic = process.env.SHIA_DYNAMIC_TABS === "1";
if (dynamic) process.env.SHIA_NATIVE_JOURNEY = "1";
const workload = process.argv[2] === "--workload";
const tabs = Number(process.argv[workload ? 4 : 3] ?? 4);
if (!Number.isInteger(tabs) || tabs < 1 || tabs > 32) throw new Error("Expected between 1 and 32 tabs");

if (workload) {
  const deadline = setTimeout(() => { console.error("Scene workload timed out"); process.exit(1); }, 60000 + tabs * 5000);
  const boot = performance.now();
  const { createAppShell } = await import("../packages/app/dist/server.js");
  const app = createAppShell({}, process.argv[3] + "/0");
  const leave = app.connect(() => {});
  const viewport = { width: 1280, height: 800, devicePixelRatio: 1 };
  let restoring = false;
  const resumed = [];
  const ids = [], saved = new Map();
  async function snapshot(id) {
    const frame = await app.surface(id, dynamic ? ["#draft", "#state", "#updates"] : null);
    if (dynamic) {
      const values = frame.journey?.nodes.map(node => node.text);
      const stage = saved.has(id) && restoring ? "resumed" : "visible";
      if (restoring) resumed.push({ index: ids.indexOf(id), ticks: Number(values?.[2]) });
      if (values?.[0] !== "draft-" + ids.indexOf(id) || values[1] !== stage || restoring && !(Number(values[2]) > 0)) {
        throw new Error("Unexpected live page state " + JSON.stringify(frame.journey));
      }
    }
    if (!frame.pixels || frame.patch || frame.width !== viewport.width || frame.height !== viewport.height) throw new Error("Missing scene");
    return createHash("sha256").update(frame.pixels).digest("hex");
  }
  try {
    let started = boot;
    const first = await app.resize(viewport);
    for (let i = 0; i < tabs; i++) {
      const url = process.argv[3] + "/" + i;
      const response = i ? await app.createTab(url) : first;
      const tab = response.tabs.find(t => t.active);
      if (tab.url !== url || tab.crashed || tab.title !== "Catalog " + i) throw new Error("Unexpected document at tab " + i + " with title " + tab.title);
      ids.push(tab.id);
      const loaded = performance.now();
      saved.set(tab.id, await snapshot(tab.id));
      const presented = performance.now();
      console.log("open " + JSON.stringify({ index: i, startAt: performance.timeOrigin + started,
        loadedAt: performance.timeOrigin + loaded, loadMs: Math.round(loaded - started),
        snapshotMs: Math.round(presented - loaded), readyMs: Math.round(presented - boot) }));
      started = presented;
    }
    console.log("phase scroll");
    const active = ids.at(-1);
    for (let i = 0; i < 16; i++) {
      await app.act(active, "scroll", { dy: i < 8 ? 150 : -150, settle: true });
      const actual = await snapshot(active);
      console.log("scroll-hash " + actual);
      if (i === 7 && actual === saved.get(active)) throw new Error("Scroll did not advance");
    }
    if (dynamic) app.setWindowVisible(false);
    console.log("phase idle");
    await delay(6500);
    console.log("phase restore");
    restoring = true;
    if (dynamic) app.setWindowVisible(true);
    for (const id of dynamic ? [...ids].reverse() : ids) {
      await app.act(id, "activate");
      const hash = await snapshot(id);
      if (!dynamic && hash !== saved.get(id)) throw new Error("Restored surface mismatch in tab " + id);
      console.log("hash " + hash);
    }
    if (dynamic) console.log("resumed " + JSON.stringify(resumed));
    await delay(250);
  } finally {
    leave();
    await app.close();
    clearTimeout(deadline);
  }
} else {
  const visits = new Map();
  const requests = new Map();
  const server = createServer((req, res) => {
    const id = Number(req.url.slice(1)) || 0;
    if (/^\/\d+$/.test(req.url)) {
      if (!requests.has(id)) requests.set(id, performance.timeOrigin + performance.now());
      visits.set(id, (visits.get(id) ?? 0) + 1);
    }
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Catalog ${id}</title><style>body{margin:0}header{position:sticky;top:0;background:#143054;color:white;padding:12px}section{height:66px;display:flex;align-items:center;background:#eee}section:nth-child(even){background:#fafafa}b{width:160px;padding-left:16px}</style><header>Catalog ${id}</header>` +
      (dynamic ? `<input id="draft"><span id="state">visible</span><span id="updates">0</span><canvas width="960" height="420"></canvas><script>
        document.querySelector("#draft").value = "draft-${id}";
        const ctx = document.querySelector("canvas").getContext("2d");
        ctx.fillStyle = "rgb(10,100,180)";
        ctx.fillRect(0, 0, 960, 420);
        let frames = 0, hiddenAt = -1, ticks = 0, hiddenTicks = 0;
        function animate() { frames++; requestAnimationFrame(animate); }
        requestAnimationFrame(animate);
        const updates = document.querySelector("#updates");
        setInterval(() => {
          ticks++;
          if (document.hidden) {
            updates.textContent = String(ticks - hiddenTicks);
            ctx.fillStyle = ticks % 2 ? "#156b9e" : "#3084aa";
            ctx.fillRect(0, 0, 80, 80);
          }
        }, 150);
        document.addEventListener("visibilitychange", () => {
          if (document.hidden) { hiddenAt = frames; hiddenTicks = ticks; }
          else document.querySelector("#state").textContent =
            frames === hiddenAt && ticks > hiddenTicks && document.visibilityState === "visible" ? "resumed" : "failed";
        });
      </script>` : "") +
      Array.from({length:220}, (_,i)=>`<section><b>Article ${i}</b><span>Document window ${id} / example ${i}</span></section>`).join(""));
  });
  const hashes = [], scroll = [], opens = [], resumed = [];
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const url = "http://127.0.0.1:" + server.address().port;
    const report = await profileTree(process.execPath, [fileURLToPath(import.meta.url), "--workload", url, String(tabs)], 120, line => {
      if (line.startsWith("open ")) {
        const { startAt, loadedAt, ...row } = JSON.parse(line.slice(5));
        const requestAt = requests.get(row.index);
        if (requestAt !== undefined) {
          row.beforeRequestMs = Math.round(requestAt - startAt);
          row.afterRequestMs = Math.round(loadedAt - requestAt);
        }
        opens.push(row);
      }
      if (line.startsWith("resumed ")) resumed.push(...JSON.parse(line.slice(8)));
      if (line.startsWith("phase ")) return line.slice(6);
      if (line.startsWith("scroll-hash ")) scroll.push(line.slice(12));
      if (line.startsWith("hash ")) hashes.push(line.slice(5));
    });
    await writeFile(process.argv[2] ?? "scene-cost.json", JSON.stringify({ ...report, dynamic, opens, visits: Object.fromEntries(visits), tabs, hashes, scroll, resumed }, null, 2) + "\n");
    console.log(report.summary, hashes.length);
    if (report.summary.code !== 0 || hashes.length !== tabs || new Set(hashes).size !== tabs || scroll.length !== 16 || (!dynamic && scroll.at(-1) !== hashes.at(-1)) || visits.size !== tabs || [...visits.values()].some(count => count !== 1)) process.exitCode = 1;
  } finally {
    server.close();
    server.closeAllConnections();
  }
}
