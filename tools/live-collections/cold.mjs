import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { arch, cpus, loadavg, platform } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const baseline = process.env.SHIA_BASELINE;
const files = ["cli/dist/css-transitions", "layout/dist/text-shaper", "cli/dist/fonts", "cli/dist/webgl", "backend/dist/gpu-render", "backend/dist/image-tile", "backend/dist/screenshot",
  "gpu/dist/index", "html-parser/dist/index", "html-parser/dist/document-encoding", "cli/dist/loader", "cli/dist/script", "cli/dist/fine", "cli/dist/stylesheets",
  "cascade/dist/index", "cascade/dist/rule-index", "layout/dist/index", "layout/dist/retained-flow"];
const modules = new Map(files.map(path => [new URL("../../packages/" + path + ".js", import.meta.url).href, path.replaceAll("/", "-") + ".js"]));
const [mode, task] = process.argv.slice(2);
if (mode === "--save-baseline") {
  mkdirSync(task, { recursive: true });
  for (const [url, name] of modules) writeFileSync(join(task, name), readFileSync(new URL(url)), { flag: "wx" });
  process.exit(0);
}

const bytes = readFileSync(process.env.SHIA_DOCUMENT);
const sha = input => createHash("sha256").update(input).digest("hex");
const time = (stats, key, action) => {
  const start = performance.now();
  const all = process.cpuUsage();
  const cpu = process.threadCpuUsage();
  const result = action();
  const {user, system} = process.threadCpuUsage(cpu);
  const elapsedMs = +(performance.now() - start).toFixed(3);
  const usage = process.cpuUsage(all);
  stats[key] = { elapsedMs, cpuMs: (user + system) / 1000, processCpuMs: (usage.user + usage.system) / 1000 };
  return result;
};
function documentHash(dom) {
  const hash = createHash("sha256");
  for (const [id, n] of dom.nodes) {
    hash.update(JSON.stringify([id,n.parent,n.kind,n.tag,n.namespaceURI,n.text,n.children,n.shadow,n.documentMode,n.attrs && [...n.attrs]]));
  }
  return hash.digest("hex");
}

async function sample() {
  const stats = {};
  const output = {};
  if (mode === "before") registerHooks({ load(url, context, next) {
    const name = modules.get(url);
    if (!name) return next(url, context);
    return { shortCircuit: true, format: "module", source: readFileSync(join(baseline, name)) };
  } });
  if (task === "stream") {
    const { IncrementalHtmlParser } = await import("../../packages/html-parser/dist/index.js");
    const parser = IncrementalHtmlParser.forTree?.({documentBytes: {}}) ?? new IncrementalHtmlParser({documentBytes: {}});
    const tree = time(stats, "parse", () => {
      for (let i = 0; i < bytes.length; i += 32768) {
        parser.write(bytes.subarray(i, i + 32768));
        if (parser.pollTree) parser.pollTree();
        else parser.snapshot();
      }
      return time(stats, "finish", () => parser.finishTree ? parser.finishTree() : parser.finish().tree);
    });
    stats.peakRssKiB = process.resourceUsage().maxRSS;
    stats.memoryBytes = process.memoryUsage();
    stats.snapshots = parser.snapshots;
    output.nodes = tree.nodes.size;
    output.dom = documentHash(tree);
  } else {
    const { buildDocumentApi } = await import("../../packages/cli/dist/script.js");
    const { FineSession } = await import("../../packages/cli/dist/fine.js");
    const { DEFAULT_MEDIA_ENVIRONMENT } = await import("../../packages/css-parser/dist/index.js");
    const media = Object.freeze({...DEFAULT_MEDIA_ENVIRONMENT, widthPx:1280, heightPx:800});
    const html = bytes.toString("utf8");
    const {session, api, compute, tree} = time(stats, "total", () => {
      const session = time(stats, "dom", () => new FineSession(html));
      const api = time(stats, "bindings", () => buildDocumentApi(session, { geometryMode: "cached" }));
      const compute = time(stats, "styles", () => {
        const { compute } = session.layoutStyles(media, 0);
        for (const node of session.dom.nodes.values()) {
          if (node.kind === "element" || node.kind === "text") compute(node.id);
        }
        return compute;
      });
      const tree = time(stats, "layout", () => session.layoutSnapshot({width:1280, height:800, scrollY:0}));
      return {session, api, compute, tree};
    });
    stats.peakRssKiB = process.resourceUsage().maxRSS;
    stats.memoryBytes = process.memoryUsage();
    output.nodes = session.dom.nodes.size;
    output.dom = documentHash(session.dom);
    const styles = createHash("sha256");
    const hashes = new WeakMap();
    stats.distinctStyles = 0;
    for (const node of session.dom.nodes.values()) {
      if (node.kind !== "element" && node.kind !== "text") continue;
      const style = compute(node.id);
      if (!hashes.has(style)) {
        hashes.set(style, sha(JSON.stringify(style)));
        stats.distinctStyles++;
      }
      styles.update(hashes.get(style));
    }
    output.styles = styles.digest("hex");
    output.fragments = tree.fragments.size;
    const boxes = createHash("sha256");
    for (const [id, f] of tree.fragments) boxes.update(JSON.stringify([id,f.node,f.box,f.children,f.firstBaseline,f.lastBaseline]));
    output.geometry = boxes.digest("hex");
    const inline = createHash("sha256");
    for (const [id, f] of tree.fragments) if (f.inlineBoxes) inline.update(JSON.stringify([id,f.inlineBoxes]));
    if (tree.listMarkers) for (const entry of tree.listMarkers) inline.update(JSON.stringify(entry));
    output.inline = inline.digest("hex");
    const text = createHash("sha256");
    stats.deferredTextRuns = 0;
    output.glyphs = 0;
    for (const [id, fragment] of tree.fragments) {
      const run = fragment.text;
      if (!run) continue;
      if (Object.getOwnPropertyDescriptor(run, "glyphs")?.get) stats.deferredTextRuns++;
      output.glyphs += run.glyphs.length;
      text.update(JSON.stringify([id, run.glyphs, run.decorations]));
    }
    output.text = text.digest("hex");
    api.disposeDocumentResources();
  }
  return { stats, output };
}

if (task) {
  process.stdout.write(JSON.stringify(await sample()));
} else {
  const report = {node:process.version, platform:platform(), arch:arch(), cpu:cpus()[0].model, bytes:bytes.length, input:sha(bytes),
    loadBefore:loadavg(), modules:{}, results:{}};
  for (const version of baseline ? ["before","production"] : ["production"]) {
    report.modules[version] = Object.fromEntries([...modules].map(([url,name]) =>
      [name, sha(readFileSync(version === "before" ? join(baseline, name) : new URL(url)))]));
  }
  for (const name of process.env.SHIA_LAYOUT_ONLY === "1" ? ["document"] : ["stream","document"]) {
    const results = report.results[name] = {};
    for (const version of Object.keys(report.modules)) {
      const result = JSON.parse(execFileSync(process.execPath, [fileURLToPath(import.meta.url), version, name],
        {encoding:"utf8",timeout:120000,stdio:["ignore","pipe","inherit"]}));
      results[version] = result;
      console.log(name, version, result.stats, result.output.nodes, result.output.fragments);
      if (results.before) assert.deepEqual(result.output, results.before.output);
      if (name === "document" && report.results.stream) assert.equal(result.output.dom, report.results.stream[version].output.dom);
    }
  }
  report.loadAfter = loadavg();
  writeFileSync(mode, JSON.stringify(report,null,2) + "\n");
}
