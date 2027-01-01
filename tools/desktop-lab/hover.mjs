import { createHash } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, loadavg } from "node:os";
import { join } from "node:path";
import { createAppShell } from "../../packages/app/dist/server.js";

const output = process.argv[2];
if (!output) throw new Error("Expected report path");
const viewport = { width: 960, height: 682, devicePixelRatio: 1 };
const hash = frame => createHash("sha256").update(frame).digest("hex");
const since = start => +(performance.now() - start).toFixed(4);
const points = [[390, 330], [710, 330], [390, 420], [710, 420]];
const urls = ["form", "fonts", "live", "demo"].map(name => "engine://" + name);
const report = { viewport, platform: process.platform, arch: process.arch, node: process.version, load: loadavg() };

function compile(base, target) {
  const program = [];
  for (let i = 0; i < base.length;) {
    if (base[i] === target[i]) { i++; continue; }
    let end = i + 1;
    while (end < base.length && base[end] === base[i] && target[end] === target[i]) end++;
    program.push(i, end, base[i], target[i]);
    i = end;
  }
  if (!program.length) throw new Error("Missing hover effect");
  return Uint32Array.from(program);
}

function paint(frame, program, reverse) {
  if (!program) return;
  for (let i = 0; i < program.length; i += 4) {
    frame.fill(program[i + (reverse ? 2 : 3)], program[i], program[i + 1]);
  }
}

async function capture() {
  const profileDir = await mkdtemp(join(tmpdir(), "shia-hover-"));
  const app = createAppShell({ profileDir, waitForViewport: true });
  const disconnect = app.connect(() => {});
  try {
    const home = await app.resize(viewport);
    const id = home.tabs.find(tab => tab.active)?.id;
    if (!id || !home.frame?.compiledHome) throw new Error("Expected compiled home");
    async function read() {
      const { pixels, patch } = await app.surface(id);
      if (patch || pixels?.length !== viewport.width * viewport.height * 4) throw new Error("Expected full frame");
      return new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4).slice();
    }
    const base = await read();
    report.base = hash(base);
    async function hover(x, y, expected) {
      const start = performance.now();
      const { hit } = await app.act(id, "hover", { x, y, leave: false });
      const actionMs = since(start);
      if (hit.href !== expected) throw new Error("Unexpected target " + JSON.stringify(hit));
      const frame = await read();
      return { x, y, href: hit.href, cursor: hit.cursor, actionMs, throughCopyMs: since(start), frame };
    }
    const first = await hover(20, 30, null);
    if (hash(first.frame) !== report.base) throw new Error("Home changed on restore");
    report.firstBackgroundActionMs = first.actionMs;
    report.secondBackgroundActionMs = (await hover(21, 30, null)).actionMs;
    const programs = [];
    for (const [i, [x, y]] of points.entries()) {
      const { frame, cursor } = await hover(x, y, urls[i]);
      programs.push({ cursor, spans: compile(base, frame) });
    }
    report.programBytes = programs.map(p => p.spans.byteLength);
    const reference = [];
    for (const i of [2, 0, 3, 1, -1]) {
      const [x, y] = points[i] ?? [5, 15];
      const { frame, ...event } = await hover(x + 15, y + 15, urls[i] ?? null);
      reference.push({ ...event, hash: hash(frame) });
    }
    return { base, programs, reference };
  } finally {
    disconnect();
    await app.close();
    await rm(profileDir, { recursive: true, force: true });
  }
}

const deadline = setTimeout(() => { throw new Error("Home hover timed out"); }, 30000);
const { base, programs, reference } = await capture().finally(() => clearTimeout(deadline));
let last;
report.replay = reference.map(event => {
  const start = performance.now();
  const index = points.findIndex(([x, y]) => Math.abs(event.x - x) <= 20 && Math.abs(event.y - y) <= 20);
  const current = programs[index];
  if (!current && (event.x !== 20 || event.y !== 30)) throw new Error("Outside sampled regions");
  paint(base, last?.spans, true);
  paint(base, current?.spans, false);
  last = current;
  const localPaintMs = since(start);
  if (event.hash !== hash(base) || (urls[index] ?? null) !== event.href ||
      (current && event.cursor !== current.cursor)) throw new Error("Replay mismatch " + event.href);
  return { ...event, localPaintMs };
});
if (hash(base) !== report.base) throw new Error("Final frame mismatch");
await writeFile(output, JSON.stringify(report, null, 2) + "\n");
console.log(report);
