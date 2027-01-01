import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const args = parseArgs({ options: {
  "wpt-root": { type: "string" },
  manifest: { type: "string" },
  out: { type: "string" },
  path: { type: "string", multiple: true },
} }).values;
if (!args["wpt-root"] || !args.manifest || !args.out) {
  throw new Error("Specify --wpt-root, --manifest and --out");
}

const root = resolve(args["wpt-root"]);
const git = (...parameters) => execFileSync("git", ["-C", root, ...parameters], {
  encoding: "utf8", maxBuffer: 32 * 1024 * 1024,
});
const pin = git("rev-parse", "HEAD").trim();
const checkout = git("ls-files", "-t", "-z").split("\0");
if (checkout.some((entry) => entry.startsWith("S "))) throw new Error("WPT checkout is sparse");
if (git("status", "--porcelain", "--untracked-files=no") !== "") throw new Error("WPT checkout has tracked changes");

const blobs = new Map();
for (const entry of git("ls-tree", "-r", "-z", "--full-tree", pin).split("\0")) {
  const match = /^\d+ blob ([0-9a-f]+)\t([\s\S]+)$/.exec(entry);
  if (match !== null) blobs.set(match[2], match[1]);
}
const source = await readFile(resolve(args.manifest));
const manifest = JSON.parse(source);
if (manifest.version !== 9 || manifest.url_base !== "/" || manifest.items === null || typeof manifest.items !== "object") {
  throw new Error("Expected upstream WPT manifest v9 with URL base /");
}
const selection = (args.path ?? []).map((path) => path.replace(/^\/+|\/+$/g, ""));
if (selection.some((path) => path === "" || path.split("/").some((segment) => segment === "." || segment === ".."))) {
  throw new Error("--path must name an upstream path relative to the WPT checkout");
}

const families = {};
const kinds = {};
const paths = new Set();
const variants = new Set();
const matched = new Set();
const files = [];
let supportingFiles = 0;

function addFile(kind, parts, data) {
  const path = parts.join("/");
  if (kind === "support" && path === ".git") return;
  const [blob, ...entries] = data;
  if (paths.has(path) || !blobs.has(path) || blobs.get(path) !== blob) {
    throw new Error(`Manifest path or blob does not match ${pin}: ${path}`);
  }
  paths.add(path);
  for (const prefix of selection) {
    if (path === prefix || path.startsWith(prefix + "/")) matched.add(prefix);
  }
  if (selection.length > 0 && !selection.some((prefix) => path === prefix || path.startsWith(prefix + "/"))) return;
  if (kind === "support" || kind === "spec") {
    supportingFiles += 1;
    return;
  }
  const family = parts.slice(0, ["css", "html"].includes(parts[0]) && parts.length > 2 ? 2 : 1).join("/");
  const cases = entries.map(([address, ...metadata]) => {
    if (address !== null && typeof address !== "string") throw new Error(`Invalid WPT variant in ${path}`);
    const url = "/" + (address ?? path);
    const identity = JSON.stringify([kind, url]);
    if (variants.has(identity)) throw new Error(`Duplicate WPT variant: ${kind} ${url}`);
    variants.add(identity);
    return { url, metadata };
  });
  if (cases.length === 0) throw new Error(`No variants in ${kind} ${path}`);
  files.push({ family, kind, path, blob, cases });
  families[family] = (families[family] ?? 0) + cases.length;
  kinds[kind] = (kinds[kind] ?? 0) + cases.length;
}

function visit(kind, node, parts) {
  if (Array.isArray(node)) {
    addFile(kind, parts, node);
    return;
  }
  for (const name of Object.keys(node).sort()) visit(kind, node[name], [...parts, name]);
}

for (const kind of Object.keys(manifest.items).sort()) visit(kind, manifest.items[kind], []);
const ignored = new Set(git("ls-files", "--cached", "--ignored", "--exclude-per-directory=.gitignore", "-z").split("\0"));
const omitted = [...blobs.keys()].filter((path) => !paths.has(path));
const missing = omitted.filter((path) => !ignored.has(path));
if (missing.length > 0) throw new Error(`Manifest is missing ${missing.length} tracked paths, including ${missing[0]}`);
if (matched.size !== new Set(selection).size || files.length === 0) throw new Error("Selection does not identify upstream tests");
await writeFile(resolve(args.out), JSON.stringify({
  schemaVersion: 1,
  pin,
  manifestVersion: manifest.version,
  manifestSha256: createHash("sha256").update(source).digest("hex"),
  scope: selection.length === 0 ? "entire upstream manifest" : "selected upstream source paths",
  selection,
  totals: { trackedFiles: blobs.size, testFiles: files.length, supportingFiles, variants: variants.size },
  omittedByUpstreamIgnore: omitted.sort(),
  families,
  kinds,
  files,
}) + "\n");
