import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createRequire } from "node:module";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { execFileSync } from "node:child_process";
import { parseArgs } from "node:util";

const args = parseArgs({ options: {
  root: { type: "string" }, stream: { type: "string" }, runtime: { type: "string" }, browser: { type: "string" },
  "runtime-retry": { type: "string", multiple: true }, "browser-retry": { type: "string", multiple: true },
  ledger: { type: "string" }, out: { type: "string" },
} }).values;
if (!args.root || !args.stream || !args.runtime || !args.browser || !args.ledger || !args.out) {
  throw new Error("Specify --root, --stream, --runtime, --browser, --ledger and --out");
}
const identity = ({ file, scenario }) => JSON.stringify([file, scenario]);
const root = resolve(args.root);
const git = (...parameters) => execFileSync("git", ["-C", root, ...parameters], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trim();
const pin = git("rev-parse", "HEAD");
if (git("ls-files", "-t").split("\n").some(line => line.startsWith("S ")) || git("status", "--porcelain", "--untracked-files=no") !== "") {
  throw new Error("A complete, clean Test262 checkout is required");
}
async function journal(path) {
  const data = await readFile(resolve(path));
  const lines = data.toString("utf8").trim().split("\n");
  const header = JSON.parse(lines.shift());
  if (header.pin !== pin || lines.length !== header.count) throw new Error("Incomplete or mismatched journal " + path);
  const entries = new Map();
  for (const line of lines) {
    const item = JSON.parse(line);
    const key = identity(item);
    if (entries.has(key)) throw new Error("Duplicate Test262 identity " + key);
    entries.set(key, item);
  }
  return { source: { path: resolve(path), sha256: createHash("sha256").update(data).digest("hex"), header }, entries };
}
async function side(basePath, retryPaths, runtime) {
  const base = await journal(basePath);
  if (base.source.header.scope !== "all selected scenarios") throw new Error("Expected complete scenario baseline");
  const observations = new Map([...base.entries].map(([id, entry]) => [id, [{ source: 0, ...entry }]]));
  const sources = [base.source];
  for (const path of retryPaths ?? []) {
    const retry = await journal(path);
    for (const field of runtime ? ["node", "v8", "platform", "architecture"] : ["chromeVersion", "wptPin", "platform", "architecture"]) {
      if (retry.source.header[field] !== base.source.header[field]) throw new Error("Retry changed the tested executable or environment: " + field);
    }
    const source = sources.length;
    sources.push(retry.source);
    for (const [id, entry] of retry.entries) {
      if (!observations.has(id)) throw new Error("Retry identity is missing from baseline " + id);
      observations.get(id).push({ source, ...entry });
    }
  }
  return { sources, observations };
}
const [runtime, browser] = await Promise.all([
  side(args.runtime, args["runtime-retry"], true), side(args.browser, args["browser-retry"], false),
]);
const TestStream = createRequire(import.meta.url)(resolve(args.stream));
const metadata = new Map();
for await (const test of new TestStream(root, { paths: ["test"], omitRuntime: true })) {
  const file = relative(root, isAbsolute(test.file) ? test.file : resolve(root, test.file));
  if (file.startsWith(".." + sep) || isAbsolute(file)) throw new Error("Test262 path escaped root");
  const key = identity({ file, scenario: test.scenario });
  if (metadata.has(key)) throw new Error("Duplicate upstream identity " + key);
  metadata.set(key, { file, scenario: test.scenario, flags: test.attrs.flags, features: test.attrs.features ?? [] });
}
for (const side of [runtime, browser]) {
  if (side.observations.size !== metadata.size || [...side.observations.keys()].some(id => !metadata.has(id))) {
    throw new Error("The baseline failed exact identity validation");
  }
}
const newCounts = () => ({ scenarios: 0, bothApplicable: 0, bothPass: 0, browserPassRuntimeFail: 0, runtimePassBrowserFail: 0,
  bothFail: 0, executionError: 0, eitherInapplicable: 0, runtimeInapplicable: 0, browserInapplicable: 0 });
const totals = newCounts();
const families = {};
const output = createWriteStream(resolve(args.ledger), { flags: "w" });
const header = { schemaVersion: 1, pin, selection: "latest same-executable observation per case, raw attempts preserved, applicability from locked metadata", runtime: runtime.sources, browser: browser.sources };
async function write(value) { if (!output.write(JSON.stringify(value) + "\n")) await once(output, "drain"); }
await write(header);
for (const [key, test] of metadata) {
  const native = runtime.observations.get(key);
  const chrome = browser.observations.get(key);
  const n = native.at(-1), c = chrome.at(-1);
  const nativeInapplicable = test.flags.CanBlockIsFalse || test.features.includes("IsHTMLDDA") || n.status === "inapplicable";
  const browserInapplicable = test.flags.CanBlockIsTrue || c.status === "inapplicable";
  let status;
  if (nativeInapplicable || browserInapplicable) status = "eitherInapplicable";
  else if (n.status === "execution-error" || c.status === "execution-error") status = "executionError";
  else if (n.status === "pass" && c.status === "pass") status = "bothPass";
  else if (c.status === "pass") status = "browserPassRuntimeFail";
  else if (n.status === "pass") status = "runtimePassBrowserFail";
  else status = "bothFail";
  const family = test.file.split("/").slice(0, 3).join("/");
  for (const counts of [totals, families[family] ??= newCounts()]) {
    counts.scenarios++;
    if (!nativeInapplicable && !browserInapplicable) counts.bothApplicable++;
    if (nativeInapplicable) counts.runtimeInapplicable++;
    if (browserInapplicable) counts.browserInapplicable++;
    counts[status]++;
  }
  await write({ file: test.file, scenario: test.scenario, status, nativeInapplicable: Boolean(nativeInapplicable), browserInapplicable: Boolean(browserInapplicable), native, browser: chrome });
}
output.end();
await once(output, "finish");
await writeFile(resolve(args.out), JSON.stringify({ ...header, ledger: resolve(args.ledger), totals, families }, null, 2) + "\n");
