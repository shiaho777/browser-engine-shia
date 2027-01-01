import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { createWriteStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { openReferenceBrowser } from "./reference-browser.mjs";

const args = parseArgs({ options: {
  root: { type: "string" },
  "wpt-root": { type: "string" },
  stream: { type: "string" },
  out: { type: "string" },
  path: { type: "string", multiple: true },
  jobs: { type: "string", default: "2" },
  limit: { type: "string" },
  "retry-journal": { type: "string" },
  resume: { type: "boolean", default: false },
} }).values;
if (!args.root || !args["wpt-root"] || !args.stream || !args.out) {
  throw new Error("Specify --root, --wpt-root, --stream and --out");
}
const jobs = Number(args.jobs);
const limit = args.limit === undefined ? Infinity : Number(args.limit);
if (!Number.isInteger(jobs) || jobs < 1 || !(limit > 0) || limit !== Infinity && !Number.isInteger(limit)) {
  throw new Error("Invalid worker count or diagnostic case limit");
}
const root = resolve(args.root);
const wpt = resolve(args["wpt-root"]);
const output = resolve(args.out);
const journal = output.replace(/\.json$/, "") + ".jsonl";
const git = (directory, ...parameters) => execFileSync("git", ["-C", directory, ...parameters], {
  encoding: "utf8", maxBuffer: 16 * 1024 * 1024,
}).trim();
const pin = git(root, "rev-parse", "HEAD");
if (git(root, "ls-files", "-t").split("\n").some(line => line.startsWith("S ")) ||
    git(root, "status", "--porcelain", "--untracked-files=no") !== "") {
  throw new Error("A complete, clean Test262 checkout is required");
}
const wptPin = git(wpt, "rev-parse", "HEAD");
const provider = await readFile(join(wpt, "resources/test262/test262-provider.js"));
const reporter = await readFile(join(wpt, "resources/test262/test262-reporter.js"));
const TestStream = createRequire(import.meta.url)(resolve(args.stream));
const paths = args.path ?? ["test"];
const identity = ({ file, scenario }) => JSON.stringify([file, scenario]);
let requested;
if (args["retry-journal"] !== undefined) {
  const lines = (await readFile(resolve(args["retry-journal"]), "utf8")).trim().split("\n");
  const previous = JSON.parse(lines.shift());
  if (previous.pin !== pin || previous.wptPin !== wptPin || lines.length !== previous.count) {
    throw new Error("Retry requires a completed journal for the same locked sources");
  }
  requested = new Set(lines.map(line => JSON.parse(line)).filter(entry => entry.status !== "pass").map(identity));
}
const cases = [];
for await (const test of new TestStream(root, { paths, omitRuntime: true })) {
  const file = relative(root, isAbsolute(test.file) ? test.file : resolve(root, test.file));
  if (file.startsWith(".." + sep) || isAbsolute(file)) throw new Error("Test262 case escaped its source root");
  const entry = { file, scenario: test.scenario, attrs: test.attrs };
  if (requested !== undefined && !requested.has(identity(entry)) && !test.attrs.flags.CanBlockIsTrue) continue;
  cases.push(entry);
  if (cases.length === limit) break;
}
const keys = new Set(cases.map(identity));
if (cases.length === 0 || keys.size !== cases.length) throw new Error("Empty or duplicate Test262 case selection");
const { chromeVersion } = JSON.parse(await readFile(new URL("../docs/sites/journeys.json", import.meta.url)));
const header = {
  schemaVersion: 1, pin, wptPin, chromeVersion, paths,
  scope: limit !== Infinity ? "limited sample" : requested === undefined ? "all selected scenarios" : "previous failures and browser applicability",
  count: cases.length,
  identitiesSha256: createHash("sha256").update(JSON.stringify([...keys])).digest("hex"),
  hostSha256: createHash("sha256").update(provider).update(reporter)
    .update(await readFile(new URL(import.meta.url))).digest("hex"),
  platform: process.platform, architecture: process.arch,
};
const entries = new Map();
if (args.resume) {
  const lines = (await readFile(journal, "utf8")).trim().split("\n");
  if (JSON.stringify(JSON.parse(lines.shift())) !== JSON.stringify(header)) throw new Error("Test262 journal identity changed");
  for (const line of lines) {
    const entry = JSON.parse(line);
    const key = identity(entry);
    if (!keys.has(key) || entries.has(key)) throw new Error("Invalid identity in the Test262 journal");
    entries.set(key, entry);
  }
}
const log = createWriteStream(journal, { flags: args.resume ? "a" : "w" });
const record = entry => {
  entries.set(identity(entry), entry);
  log.write(JSON.stringify(entry) + "\n");
};
if (!args.resume) log.write(JSON.stringify(header) + "\n");

const headers = {
  "cross-origin-opener-policy": "same-origin",
  "cross-origin-embedder-policy": "require-corp",
  "cross-origin-resource-policy": "same-origin",
};
const script = source => `<script src="${source}" onerror="parent.test262HarnessDone('execution-error','Harness script failed to load')"></script>`;
const setup = '<script>window.TestUtils={gc(){globalThis.gc()}};window.$262.IsHTMLDDA=document.all;</script>';
const harness = new Map();
const artifacts = new Map([["/host/provider.js", provider], ["/host/reporter.js", reporter]]);
const html = test => {
  const { flags, includes, negative } = test.attrs;
  const url = "/source/" + test.file.split(sep).map(encodeURIComponent).join("/") + "?strict=" + Number(test.scenario === "strict mode");
  const harnessFiles = flags.raw ? [] : [...new Set(["assert.js", "sta.js", ...includes, ...(flags.async ? ["doneprintHandle.js"] : [])])];
  const metadata = [
    ...(negative === undefined ? [] : [`test262Negative(${JSON.stringify(negative.type)},${JSON.stringify(negative.phase)});`]),
    ...(flags.async ? ["test262IsAsync(true);"] : []),
  ].join("");
  const entry = flags.module
    ? `<script>window.__test262IsModule=true;</script><script type="module">test262Setup();import(${JSON.stringify(url)}).then(()=>{if(!${Boolean(flags.async)})test262Done()}).catch(error=>{setTimeout(()=>{throw error})});</script>`
    : `<script>test262Setup()</script><script src="${url}" onerror="test262ScriptError()"></script>`;
  return `<!doctype html><meta charset=utf-8>${script("/host/reporter.js")}${script("/host/provider.js")}${setup}<script>${metadata}</script>${harnessFiles.map(file => script("/harness/" + file.split("/").map(encodeURIComponent).join("/"))).join("")}<body>${entry}</body>`;
};
const server = createServer(async (request, response) => {
  try {
    const url = new URL(request.url, "http://127.0.0.1");
    const pathname = decodeURIComponent(url.pathname);
    const wrapper = /^\/case\/(\d+)(\/test)?$/.exec(pathname);
    if (wrapper) {
      const test = cases[Number(wrapper[1])];
      if (test === undefined) throw new Error("Unknown test");
      const content = wrapper[2] === undefined
        ? `<!doctype html><meta charset=utf-8><script>window.test262HarnessDone=(status,message)=>{window.__test262Result??={status,message}};</script><iframe src="/case/${wrapper[1]}/test"></iframe>`
        : html(test);
      response.writeHead(200, { ...headers, "content-type": "text/html; charset=utf-8" }).end(content);
      return;
    }
    let bytes = artifacts.get(pathname);
    if (pathname.startsWith("/harness/")) {
      bytes = harness.get(pathname);
      if (bytes === undefined) {
        const harnessRoot = join(root, "harness");
        const filename = resolve(harnessRoot, pathname.slice("/harness/".length));
        const inside = relative(harnessRoot, filename);
        if (inside === "" || inside === ".." || inside.startsWith(".." + sep) || isAbsolute(inside)) throw new Error("Invalid test harness file");
        bytes = await readFile(filename);
        harness.set(pathname, bytes);
      }
    } else if (pathname.startsWith("/source/")) {
      const filename = resolve(root, pathname.slice("/source/".length));
      const inside = relative(root, filename);
      if (!inside.startsWith("test" + sep) || isAbsolute(inside)) throw new Error("Invalid Test262 source path");
      bytes = await readFile(filename);
      if (url.searchParams.get("strict") === "1") bytes = Buffer.concat([Buffer.from('"use strict";\n'), bytes]);
    }
    if (bytes === undefined) throw new Error("Unknown resource");
    const type = pathname.endsWith(".json") ? "application/json" : pathname.endsWith(".wasm") ? "application/wasm" : "text/javascript";
    response.writeHead(200, { ...headers, "content-type": type, "cache-control": "public, max-age=3600" }).end(bytes);
  } catch {
    response.writeHead(404, headers).end();
  }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const origin = `http://127.0.0.1:${server.address().port}`;
const browser = await openReferenceBrowser(chromeVersion, { test262Gc: true });
let cursor = 0;
async function run() {
  const context = await browser.newContext();
  let page = await context.newPage();
  try {
    for (;;) {
      const index = cursor++;
      if (index >= cases.length) return;
      const test = cases[index];
      if (entries.has(identity(test))) continue;
      const { file, scenario } = test;
      if (test.attrs.flags.CanBlockIsTrue) {
        record({ file, scenario, status: "inapplicable", message: "Chrome window agents cannot block" });
        continue;
      }
      try {
        await page.goto(origin + "/case/" + index, { waitUntil: "domcontentloaded", timeout: 10000 });
        await page.waitForFunction(() => window.__test262Result !== undefined, null, { timeout: 10000 });
        const result = await page.evaluate(() => window.__test262Result);
        const status = typeof result.status === "number" ? ["pass", "fail", "error"][result.status] ?? "error" :
          ["pass", "fail", "error", "execution-error"].includes(result.status) ? result.status : "error";
        record({ file, scenario, status, message: result.message });
      } catch (error) {
        record({ file, scenario, status: "execution-error", message: String(error.message ?? error).slice(0, 1500) });
        await page.close({ runBeforeUnload: false }).catch(() => undefined);
        page = await context.newPage();
      }
      if (entries.size % 1000 === 0) console.error(entries.size + "/" + cases.length, "Test262 Chrome scenarios");
    }
  } finally {
    await context.close();
  }
}
try {
  await Promise.all(Array.from({ length: jobs }, run));
  const totals = {};
  for (const entry of entries.values()) totals[entry.status] = (totals[entry.status] ?? 0) + 1;
  await writeFile(output, JSON.stringify({ ...header, totals, executed: entries.size, journal }, null, 2) + "\n");
} finally {
  await browser.close();
  server.closeAllConnections();
  server.close();
  log.end();
  await once(log, "finish");
}
