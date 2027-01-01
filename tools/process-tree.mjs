import { execFile, execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { createInterface } from "node:readline";
import { basename, dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);
const ticks = process.platform === "linux" ? Number(execFileSync("getconf", ["CLK_TCK"])) : 0;
const pageSize = ticks && Number(execFileSync("getconf", ["PAGESIZE"]));

let sampleDarwin;
function darwinSampler() {
  if (sampleDarwin) return sampleDarwin;
  const dir = mkdtempSync(join(tmpdir(), "shia-sample-"));
  try {
    const headers = join(process.env.npm_config_nodedir || dirname(dirname(process.execPath)), "include/node");
    const binary = join(dir, "tree.node");
    execFileSync(process.env.CC || "cc", ["-std=c11", "-O2", "-arch", process.arch === "x64" ? "x86_64" : process.arch,
      "-bundle", "-undefined", "dynamic_lookup", "-I", headers, fileURLToPath(new URL("./darwin-tree.c", import.meta.url)), "-o", binary]);
    return sampleDarwin = createRequire(import.meta.url)(binary);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function linuxTree(root) {
  const seen = new Set();
  const rows = [];
  async function visit(pid) {
    if (seen.has(pid)) return;
    seen.add(pid);
    try {
      const path = "/proc/" + pid;
      const [stat, threads] = await Promise.all([readFile(path + "/stat", "utf8"), readdir(path + "/task")]);
      const end = stat.lastIndexOf(")");
      const fields = stat.slice(end + 2).split(" ");
      rows.push({ pid, parent: Number(fields[1]), name: stat.slice(stat.indexOf("(") + 1, end),
        cpuMs: (Number(fields[11]) + Number(fields[12])) * 1000 / ticks, rss: Number(fields[21]) * pageSize });
      await Promise.all(threads.map(async tid => {
        const children = await readFile(path + "/task/" + tid + "/children", "utf8").catch(error => {
          if (["ENOENT", "ESRCH"].includes(error.code)) return "";
          throw error;
        });
        if (children.trim()) await Promise.all(children.trim().split(/\s+/).map(id => visit(Number(id))));
      }));
    } catch (error) {
      if (!["ENOENT", "ESRCH"].includes(error.code)) throw error;
    }
  }
  await visit(root);
  return rows;
}

async function processes() {
  if (ticks) {
    const rows = [];
    const pids = (await readdir("/proc")).filter(id => /^\d+$/.test(id));
    for (let i = 0; i < pids.length; i += 64) {
      await Promise.all(pids.slice(i, i + 64).map(async pid => {
        try {
          const stat = await readFile("/proc/" + pid + "/stat", "utf8");
          const end = stat.lastIndexOf(")");
          const fields = stat.slice(end + 2).split(" ");
          rows.push({ pid: Number(pid), parent: Number(fields[1]), name: stat.slice(stat.indexOf("(") + 1, end),
            cpuMs: (Number(fields[11]) + Number(fields[12])) * 1000 / ticks, rss: Number(fields[21]) * pageSize });
        } catch (error) {
          if (!["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) throw error;
        }
      }));
    }
    return rows;
  }
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss=,time=,comm="], { maxBuffer: 8 << 20 });
  const rows = [];
  for (const line of stdout.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([\d:.]+)\s+(.+)$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), parent: Number(m[2]), name: basename(m[5]),
      cpuMs: Math.round(m[4].split(":").reduce((n, part) => n * 60 + Number(part), 0) * 1000), rss: Number(m[3]) * 1024 });
  }
  return rows;
}

export async function profileTree(command, args, interval = 120, onLine, trace = false, control) {
  let sampler = processes;
  if (interval < 60) {
    if (ticks && existsSync("/proc/self/task/" + process.pid + "/children")) sampler = linuxTree;
    else if (process.platform === "darwin") {
      try { sampler = darwinSampler(); }
      catch (error) { console.warn("Using ps for process sampling", error.message); }
    }
    if (sampler === processes) interval = 60;
  }
  const loadAtStart = loadavg();
  const start = performance.now();
  const child = spawn(command, args, { stdio: [control ? "pipe" : "ignore", onLine || control ? "pipe" : "inherit", trace ? "pipe" : "inherit"],
    ...(trace ? { env: { ...process.env, SHIA_RENDER_TRACE: "1" } } : {}) });
  let phase = "startup";
  control?.start(child, name => { phase = name; });
  let text = "";
  if (onLine) child.stdout.setEncoding("utf8").on("data", data => {
    const lines = (text + data).split("\n");
    text = lines.pop();
    for (const line of lines) phase = onLine(line) ?? phase;
  });
  const exit = once(child, "close");
  const samples = [], peaks = new Map();
  let timer, done = false, resume;
  const stages = [];
  let forceSample = false;
  if (trace) createInterface({ input: child.stderr }).on("line", line => {
    if (control?.line(line)) return;
    if (!line.startsWith("[shia-trace] ")) {
      console.error(line);
      return;
    }
    let event;
    try { event = JSON.parse(line.slice(13)); } catch { return; }
    if (!control && !["load", "getSurface"].includes(event.args?.operation)) return;
    stages.push(event);
    if (event.args.memory || event.name === "surface-raster") {
      forceSample = true;
      clearTimeout(timer);
      resume?.();
    }
  });
  void exit.then(finish, finish);
  function finish() {
    done = true;
    clearTimeout(timer);
    resume?.();
  }
  try {
    while (!done) {
      forceSample = false;
      const began = performance.now();
      const children = new Map();
      let root;
      for (const row of await sampler(child.pid)) {
        if (row.pid === child.pid) root = row;
        if (!children.has(row.parent)) children.set(row.parent, []);
        children.get(row.parent).push(row);
      }
      if (root) {
        const tree = [root];
        for (const row of tree) {
          tree.push(...children.get(row.pid) ?? []);
          const peak = peaks.get(row.pid);
          peaks.set(row.pid, { ...row, cpuMs: Math.max(peak?.cpuMs ?? 0, row.cpuMs), rss: Math.max(peak?.rss ?? 0, row.rss) });
        }
        const now = performance.now();
        samples.push({ ms: Math.round(now - start), ...(trace ? { scanMs: +(now - began).toFixed(3) } : {}), phase, rss: tree.reduce((a, r) => a + r.rss, 0),
          cpuMs: [...peaks.values()].reduce((a, r) => a + r.cpuMs, 0), tree });
      }
      if (!done && !forceSample) await new Promise(resolve => {
        resume = resolve;
        timer = setTimeout(resolve, Math.max(1, interval - (performance.now() - began)));
      });
    }
    const [code, signal] = await exit;
    const phases = {};
    for (const row of samples) {
      const entry = phases[row.phase] ??= { samples: 0, peakRss: 0, meanRss: 0, startMs: row.ms, endMs: row.ms, firstCpuMs: row.cpuMs, cpuMs: 0 };
      entry.samples++;
      entry.peakRss = Math.max(entry.peakRss, row.rss);
      entry.meanRss += (row.rss - entry.meanRss) / entry.samples;
      entry.endMs = row.ms;
      entry.cpuMs = row.cpuMs - entry.firstCpuMs;
    }
    const summary = { code, signal, durationMs: Math.round(performance.now() - start), samples: samples.length,
      cpuMs: samples.at(-1)?.cpuMs, peakRss: samples.reduce((max, row) => Math.max(max, row.rss), 0),
      peakProcesses: samples.reduce((max, row) => Math.max(max, row.tree.length), 0) };
    if (trace) {
      const observed = new Map();
      for (const { pid, args } of stages) {
        if (!args.peakRssKiB) continue;
        observed.set(pid, Math.max(observed.get(pid) ?? 0, args.peakRssKiB * 1024));
      }
      summary.sampler = sampler.name;
      summary.maxGapMs = samples.reduce((max, row, i) => Math.max(max, row.ms - (samples[i - 1]?.ms ?? 0)), 0);
      summary.peakSampleMs = samples.find(row => row.rss === summary.peakRss)?.ms;
      summary.renderers = Array.from(observed, ([pid, reported]) => {
        const sampled = peaks.get(pid)?.rss ?? 0;
        return { pid, reported, sampled, missedBytes: Math.max(0, reported - sampled) };
      });
    }
    const host = { parallelism: availableParallelism(), loadAtStart, loadAtEnd: loadavg(), node: process.version };
    return { summary, phases, host, ...(trace ? { stages } : {}), platform: process.platform, interval, pid: child.pid, peaks: [...peaks.values()], samples };
  } finally {
    if (!done) child.kill();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, command, ...args] = process.argv.slice(2);
  if (!command) throw new Error("Usage: node tools/process-tree.mjs report.json command [args]");
  const report = await profileTree(command, args);
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(report.summary);
  process.exitCode = report.summary.code ?? 1;
}
