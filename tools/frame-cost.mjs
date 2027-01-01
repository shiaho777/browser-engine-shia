import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const rows = Number(process.argv[3] ?? 240);
const rounds = Number(process.argv[4] ?? 16);
if (![rows, rounds].every(n => Number.isSafeInteger(n) && n > 0 && n <= 2000)) throw new Error("Invalid workload");
const html = `<!doctype html><meta charset="utf-8"><title>Feed</title><style>
body{margin:0}.feed{width:900px}.feed .card{display:flex;height:48px}
.feed .card:nth-child(even){background:#eee}.feed .card.active{height:64px}
.shell .feed .card .label{width:360px}.feed .card .score{width:80px}
.shell .feed .active .score{width:100px;color:red}
</style><body class="shell"><main class="feed">${Array.from({length:rows},(_,i) =>
  `<section class="card"><span class="label">Item ${i} in catalog</span><span class="score">${i}</span></section>`).join("")}</main>
<script>
(function () {
  const cards = document.querySelectorAll(".card"), scores = document.querySelectorAll(".score");
  const feed = document.querySelector("main");
  const t = performance.now();
  const initial = feed.offsetHeight;
  const firstMs = performance.now()-t;
  const times = [], values = [];
  let last = -1;
  for (let i = 0; i < ${rounds}; i++) {
    const j = (i * 73 + 1) % cards.length;
    const start = performance.now();
    if (last >= 0) cards[last].className = "card";
    cards[j].className = "card active";
    const width = scores[j].offsetWidth, height = feed.offsetHeight, y = cards[j].getBoundingClientRect().top;
    times.push(performance.now()-start);
    values.push(width,height,y);
    last = j;
  }
  document.title = JSON.stringify({initial,firstMs,times,values});
})();
</script>`;
const server = createServer((req,res) => {
  res.setHeader("Content-Type","text/html; charset=utf-8");
  res.end(html);
});
server.listen(0,"127.0.0.1");
await once(server, "listening");
const url = "http://127.0.0.1:" + server.address().port + "/";
function result(title) {
  const data = JSON.parse(title);
  if (data.initial !== rows*48 || data.values.length !== rounds*3 ||
      data.values.some((v,i) => v !== [100,rows*48+16,((Math.floor(i/3)*73+1)%rows)*48][i%3])) throw new Error("Incorrect geometry " + title);
  const times = data.times.slice().sort((a,b) => a-b);
  return {...data, totalEditMs:times.reduce((a,b) => a+b,0), medianMs: times[Math.ceil(rounds/2)-1], p95Ms:times[Math.ceil(rounds*.95)-1]};
}
const report = {rows,rounds,platform:process.platform,arch:process.arch,node:process.version,loadBefore:loadavg()};
try {
  if (process.env.SHIA_ONLY !== "1") {
    const profile = await mkdtemp(join(tmpdir(),"shia-frame-"));
    try {
      const browser = process.env.CHROME_BIN ?? (process.platform === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
      report.browser = (await promisify(execFile)(browser, ["--version"], {timeout:10000})).stdout.trim();
      const {stdout} = await promisify(execFile)(browser,["--headless=new","--no-first-run","--no-default-browser-check",
        "--user-data-dir="+profile,"--window-size=1280,800","--force-device-scale-factor=1","--dump-dom",url],{timeout:30000});
      report.chrome = result(stdout.match(/<title>([^<]+)<\/title>/)?.[1]);
    } finally {
      await rm(profile,{recursive:true,force:true,maxRetries:3});
    }
  }
  const { TabSession } = await import("../packages/app/dist/tab-session.js");
  const tab = new TabSession();
  let restore, trace;
  if (process.env.SHIA_LAYOUT_TIMING === "1") {
    const { FineSession } = await import("../packages/cli/dist/fine.js");
    const { retainedFragmentIndex } = await import("../packages/layout/dist/index.js");
    const { PerformanceObserver } = await import("node:perf_hooks");
    const collections = [];
    const observer = new PerformanceObserver(list => collections.push(...list.getEntries()));
    observer.observe({ entryTypes: ["gc"] });
    const snapshot = FineSession.prototype.layoutSnapshot;
    const samples = report.layoutSnapshots = [];
    FineSession.prototype.layoutSnapshot = function (...args) {
      const start = performance.now();
      const before = process.threadCpuUsage();
      const tree = snapshot.apply(this, args);
      const { user, system } = process.threadCpuUsage(before);
      const elapsedMs = performance.now() - start;
      samples.push({ elapsedMs, cpuMs: (user + system) / 1000, retained: !!retainedFragmentIndex(tree) });
      return tree;
    };
    const write = FineSession.prototype.setClassName;
    const writes = report.classWrites = [];
    FineSession.prototype.setClassName = function (...args) {
      const start = performance.now();
      const before = process.threadCpuUsage();
      const result = write.apply(this, args);
      const { user, system } = process.threadCpuUsage(before);
      writes.push({start, elapsedMs: performance.now() - start, cpuMs: (user + system) / 1000});
      return result;
    };
    const measure = FineSession.prototype.measureFlowBox;
    const reads = report.flowReads = [];
    FineSession.prototype.measureFlowBox = function (...args) {
      const start = performance.now();
      const before = process.threadCpuUsage();
      const box = measure.apply(this, args);
      const after = process.threadCpuUsage();
      const elapsedMs = performance.now() - start;
      reads.push({start, elapsedMs, cpuMs: (after.user + after.system - before.user - before.system) / 1000,
        threadUs: after.user + after.system, resolved: !!box});
      return box;
    };
    trace = async () => {
      await new Promise(resolve => setImmediate(resolve));
      collections.push(...observer.takeRecords());
      report.gc = collections.map(e => ({ start: e.startTime, elapsedMs: e.duration, kind: e.detail.kind }));
      if (reads.length !== 1 + 3 * rounds || writes.length !== 2 * rounds - 1) {
        report.traceIncomplete = true;
        return;
      }
      report.updateWindows = report.shia.times.map((pageMs, i) => {
        const prior = reads[i * 3], last = reads[i * 3 + 3];
        const start = prior.start + prior.elapsedMs, end = last.start + last.elapsedMs;
        const elapsedMs = end - start;
        const cpuMs = (last.threadUs - prior.threadUs) / 1000;
        const gcMs = report.gc.reduce((sum, e) => sum +
          Math.max(0, Math.min(end, e.start + e.elapsedMs) - Math.max(start, e.start)), 0);
        const writesMs = writes[2 * i].elapsedMs + (i ? writes[2 * i - 1].elapsedMs : 0);
        const geometryMs = reads[i * 3 + 1].elapsedMs + reads[i * 3 + 2].elapsedMs + last.elapsedMs;
        return {pageMs, elapsedMs, cpuMs, gcMs, writesMs, geometryMs, outsideCallsMs: elapsedMs - writesMs - geometryMs};
      });
    };
    restore = () => {
      observer.disconnect();
      FineSession.prototype.setClassName = write;
      FineSession.prototype.layoutSnapshot = snapshot;
      FineSession.prototype.measureFlowBox = measure;
    };
  }
  try {
    await tab.navigate(url,{viewport:{width:1280,height:800,devicePixelRatio:1},keepAlive:true});
    report.shia = result(tab.context.globals.document.title);
    await trace?.();
  } finally {
    restore?.();
    tab.dispose();
  }
  report.loadAfter = loadavg();
  await writeFile(process.argv[2] ?? "frame-cost.json",JSON.stringify(report,null,2)+"\n");
  for (const key of ["chrome","shia"]) if (report[key]) {
    const {firstMs,totalEditMs,medianMs,p95Ms} = report[key];
    console.log(key,{firstMs,totalEditMs,medianMs,p95Ms});
  }
} finally { server.close(); }
