import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { loadavg } from "node:os";
import { FineSession } from "../packages/cli/dist/fine.js";
import { DEFAULT_MEDIA_ENVIRONMENT } from "../packages/css-parser/dist/index.js";

const [, , destination, source] = process.argv;
if (!source || !destination) throw new Error("Expected report path and HTML document");
const html = await readFile(source, "utf8");
const media = Object.freeze({ ...DEFAULT_MEDIA_ENVIRONMENT, widthPx: 1280, heightPx: 800 });
const report = {
  html: createHash("sha256").update(html).digest("hex"),
  node: process.version, platform: process.platform, arch: process.arch, load: loadavg(), visits: [],
};
const first = new Map();
for (const url of ["https://pages.test/one/", "https://pages.test/two/", "https://separate.test/one/"]) {
  const page = new FineSession(html, url);
  const elements = [...page.dom.nodes.values()].filter(node => node.kind === "element");
  const styles = new Array(elements.length);
  const before = process.threadCpuUsage();
  const started = performance.now();
  const { compute } = page.layoutStyles(media, 0);
  for (let i = 0; i < elements.length; i++) styles[i] = compute(elements[i].id);
  const elapsedMs = performance.now() - started;
  const cpu = process.threadCpuUsage(before);
  const shared = new Set();
  let sameObject = 0;
  for (let i = 0; i < elements.length; i++) {
    const id = elements[i].id;
    if (!report.visits.length) first.set(id, styles[i]);
    else if (first.get(id) === styles[i]) {
      sameObject++;
      shared.add(styles[i]);
    }
  }
  report.visits.push({ url, elapsedMs, threadMs: (cpu.user + cpu.system) / 1000, elements: elements.length,
    distinct: new Set(styles).size, sameObject, sharedDistinct: shared.size });
}
if (!report.visits[1].sharedDistinct || report.visits[2].sharedDistinct) throw new Error("Unexpected style reuse");
await writeFile(destination, JSON.stringify(report, null, 2) + "\n");
console.table(report.visits);
