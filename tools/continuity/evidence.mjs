import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const read = name => readFileSync(name, "utf8");
const json = name => JSON.parse(read(name));
const output = "tools/live-collections";
const round = n => Math.round(n * 100) / 100;
function analyse(name) {
  const file = join(process.argv[2] || "artifacts/native/live-lanes", name);
  const task = Object.values(json(file + ".json").tasks).find(t => t.playback);
  const { sampleOrigin, timing } = task.playback;
  const gap = timing.stalls.filter(s => !s.firstFramePending).sort((a, b) => b.frameGapMs - a.frameGapMs)[0];
  const end = sampleOrigin + gap.ms, start = end - gap.frameGapMs;
  const events = [];
  function add(kind, a, b, detail = {}) {
    if (a > end || b < start) return;
    events.push({ kind, from: round(Math.max(0, a - start)), to: round(Math.min(gap.frameGapMs, b - start)), ...detail });
  }
  for (const text of read(file + ".log").split("\n")) {
    const m = /^\[shia-(trace|task-queue|task-callback|video-decode)\] (.+)$/.exec(text);
    if (!m) continue;
    const v = JSON.parse(m[2]);
    if (m[1] === "trace" && ["full-repaint", "media-fast-paint", "layout+cascade", "paint", "gpu"].includes(v.name))
      add(v.name, v.ts / 1000, (v.ts + v.dur) / 1000);
    if (m[1] === "task-queue") add("queue", v.time - v.elapsedMs, v.time);
    if (m[1] === "task-callback") add(v.kind, v.start, v.time, { threadCpuMs: v.threadCpuMs });
    if (m[1] === "video-decode" && v.event === "first-frame") add(v.event, v.time, v.time, { segmentSeconds: v.start });
  }
  events.sort((a, b) => a.from - b.from);
  let last = 0, coverage = 0;
  for (const event of events.filter(e => ["queue", "full-repaint", "media-fast-paint"].includes(e.kind))) {
    coverage += Math.max(0, event.to - Math.max(last, event.from));
    last = Math.max(last, event.to);
  }
  assert(coverage <= gap.frameGapMs);
  return { name, frameGapMs: gap.frameGapMs, bufferedAtEndMs: gap.bufferedMs, pumpMs: gap.pumpMs,
    unionMs: round(coverage), events };
}
const gaps = ["detail", "play"].map(analyse);
const windows = ["single", "tree", "eight"].map(label => {
  const d = json(join(output, "plan-" + label + ".json"));
  const layouts = d.stages.filter(s => s.name === "layout+cascade");
  const cpu = layouts.reduce((n, s) => n + s.args.threadUserUs + s.args.threadSystemUs, 0) / 1000;
  assert.equal(layouts.length, d.visits);
  return { count: d.visits, peakMiB: round(d.summary.peakRss / 1048576), treeCpuMs: round(d.summary.cpuMs),
    layoutCpuMs: round(cpu), slowestMs: round(d.surface.firstSurfaceMs), distinctFrames: new Set((d.surfaces ?? [d.surface]).map(s => s.pixels)).size };
});
writeFileSync(join(output, "continuity.json"), JSON.stringify({ gaps, windows }, null, 2) + "\n");
console.table(windows);
console.log(gaps);
