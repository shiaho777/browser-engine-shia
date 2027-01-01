import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createWriteStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import vm from "node:vm";
import { Worker } from "node:worker_threads";

const args = parseArgs({ options: {
  root: { type: "string" },
  stream: { type: "string" },
  out: { type: "string" },
  path: { type: "string", multiple: true },
  jobs: { type: "string", default: "4" },
  "failed-from": { type: "string" },
  limit: { type: "string" },
  resume: { type: "boolean", default: false },
} }).values;
if (!args.root || !args.stream || !args.out) throw new Error("Specify --root, --stream and --out");
if (typeof vm.SourceTextModule !== "function" || typeof globalThis.gc !== "function") {
  throw new Error("Run the installed Node with --experimental-vm-modules --expose-gc");
}
const jobs = Number(args.jobs);
const limit = args.limit === undefined ? Infinity : Number(args.limit);
if (!Number.isInteger(jobs) || jobs < 1 || !(limit > 0) || limit !== Infinity && !Number.isInteger(limit)) {
  throw new Error("Invalid worker count or diagnostic case limit");
}
const root = resolve(args.root);
const output = resolve(args.out);
const journal = output.replace(/\.json$/, "") + ".jsonl";
const git = (...parameters) => execFileSync("git", ["-C", root, ...parameters], {
  encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
}).trim();
const pin = git("rev-parse", "HEAD");
if (git("ls-files", "-t").split("\n").some(line => line.startsWith("S ")) ||
    git("status", "--porcelain", "--untracked-files=no") !== "") {
  throw new Error("A complete, clean Test262 checkout is required");
}
const identity = ({ file, scenario }) => JSON.stringify([file, scenario]);
let requested;
if (args["failed-from"] !== undefined) {
  const baseline = JSON.parse(await readFile(resolve(args["failed-from"]), "utf8"));
  requested = new Set();
  for (const entry of baseline) {
    if (entry.result.pass) continue;
    const path = entry.file.replaceAll("\\", "/");
    const start = path.indexOf("/test/");
    if (start === -1 && !path.startsWith("test/")) throw new Error("Cannot identify a Test262 baseline source path");
    requested.add(identity({ file: start === -1 ? path : path.slice(start + 1), scenario: entry.scenario }));
  }
}
const TestStream = createRequire(import.meta.url)(resolve(args.stream));
const paths = args.path ?? ["test"];
const cases = [];
for await (const test of new TestStream(root, { paths, omitRuntime: true })) {
  const file = relative(root, isAbsolute(test.file) ? test.file : resolve(root, test.file));
  if (file.startsWith(".." + sep) || isAbsolute(file)) throw new Error("Test262 case escaped its source root");
  const testCase = { file, scenario: test.scenario, attrs: test.attrs };
  if (requested !== undefined && !requested.has(identity(testCase))) continue;
  cases.push(testCase);
  if (cases.length === limit) break;
}
const keys = new Set(cases.map(identity));
if (cases.length === 0 || keys.size !== cases.length) throw new Error("Empty or duplicate Test262 case selection");
const host = new URL("./test262-runtime-host.mjs", import.meta.url);
const header = {
  schemaVersion: 1, pin, node: process.version, v8: process.versions.v8, paths,
  scope: limit !== Infinity ? "limited sample" : requested === undefined ? "all selected scenarios" : "previously failing scenarios",
  count: cases.length,
  baselineMissing: requested === undefined ? [] : [...requested].filter(key => !keys.has(key)),
  identitiesSha256: createHash("sha256").update(JSON.stringify([...keys])).digest("hex"),
  hostSha256: createHash("sha256").update(await readFile(host)).update(await readFile(new URL(import.meta.url))).digest("hex"),
  platform: process.platform, architecture: process.arch,
};
const results = new Map();
if (args.resume) {
  const lines = (await readFile(journal, "utf8")).trim().split("\n");
  if (JSON.stringify(JSON.parse(lines.shift())) !== JSON.stringify(header)) throw new Error("Test262 runtime journal identity changed");
  for (const line of lines) {
    const entry = JSON.parse(line);
    const key = identity(entry);
    if (!keys.has(key) || results.has(key)) throw new Error("Invalid identity in Test262 runtime journal");
    results.set(key, entry);
  }
}
const log = createWriteStream(journal, { flags: args.resume ? "a" : "w" });
if (!args.resume) log.write(JSON.stringify(header) + "\n");

function runCase(worker, test) {
  return new Promise(resolveCase => {
    let finished = false;
    const done = (result, replace = false) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      worker.off("message", onMessage);
      worker.off("error", onError);
      worker.off("exit", onExit);
      resolveCase({ result, replace });
    };
    const onMessage = result => done(result);
    const onError = error => done({ status: "execution-error", message: String(error).slice(0, 1500) }, true);
    const onExit = code => done({ status: "execution-error", message: "Test262 worker exited " + code }, true);
    const timer = setTimeout(() => done({ status: "execution-error", message: "Test262 worker deadline exceeded" }, true), 12000);
    worker.once("message", onMessage);
    worker.once("error", onError);
    worker.once("exit", onExit);
    try { worker.postMessage(test); } catch (error) { onError(error); }
  });
}

let cursor = 0;
async function run() {
  const spawn = () => {
    const worker = new Worker(host, { workerData: { role: "test", root } });
    worker.on("error", () => undefined);
    return worker;
  };
  let worker = spawn();
  try {
    for (;;) {
      const index = cursor++;
      if (index >= cases.length) return;
      const test = cases[index];
      if (results.has(identity(test))) continue;
      const { result, replace } = await runCase(worker, test);
      const entry = { file: test.file, scenario: test.scenario, ...result };
      results.set(identity(entry), entry);
      log.write(JSON.stringify(entry) + "\n");
      if (replace) {
        await worker.terminate().catch(() => undefined);
        worker = spawn();
      }
      if (results.size % 1000 === 0) console.error(results.size + "/" + cases.length, "Test262 installed runtime scenarios");
    }
  } finally {
    await worker.terminate().catch(() => undefined);
  }
}
try {
  await Promise.all(Array.from({ length: jobs }, run));
  const totals = {};
  for (const entry of results.values()) totals[entry.status] = (totals[entry.status] ?? 0) + 1;
  await writeFile(output, JSON.stringify({ ...header, totals, executed: results.size, journal }, null, 2) + "\n");
} finally {
  log.end();
  await once(log, "finish");
}
