import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { profileTree } from "../process-tree.mjs";

const [, , output, directory] = process.argv;
const workload = fileURLToPath(new URL("../first-surface-cost.mjs", import.meta.url));
const hash = data => createHash("sha256").update(data).digest("hex");
const pairs = [];
const cases = [
  ["configuring-npm/package-json", "#_content, #edit", false],
  ["commands/npm-install", "#_content > :nth-child(n+13), #edit", true],
  ["configuring-npm/npmrc", "#_content, #edit", false],
];
for (const [name, selector, cutFirst] of cases) {
  const source = await readFile(join(directory, name + ".html"), "utf8");
  assert(source.includes('id="_content"') && source.includes("</head>"));
  const variant = source.replace("</head>", "<style>" + selector + "{display:none!important}</style></head>");
  let page, visits = 0;
  const server = createServer((request, response) => {
    if (request.url !== "/") return response.writeHead(404).end();
    visits++;
    response.writeHead(200, { "Content-Type": "text/html;charset=utf-8", "Cache-Control": "no-store" }).end(page);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const url = "http://127.0.0.1:" + server.address().port + "/";
    const pair = { name, selector, cutFirst };
    for (const key of cutFirst ? ["cut", "original"] : ["original", "cut"]) {
      page = key === "original" ? source : variant;
      let frame;
      const tree = await profileTree(process.execPath, [workload, "--workload", url, "launch", "1"], 4, line => {
        if (line.startsWith("surface ")) frame = JSON.parse(line.slice(8));
      }, true);
      assert.equal(tree.summary.code, 0);
      assert(frame?.pixels);
      const layout = tree.stages.find(s => s.name === "layout+cascade");
      const cpu = layout.args.threadUserUs + layout.args.threadSystemUs;
      pair[key] = { html: hash(page), ...frame, layoutMs: layout.dur / 1000, layoutCpuMs: cpu / 1000,
        treeCpuMs: tree.summary.cpuMs, peakRss: tree.summary.peakRss, maxGapMs: tree.summary.maxGapMs, load: tree.host.loadAtStart };
    }
    assert.equal(visits, 2);
    pair.sameViewport = pair.original.pixels === pair.cut.pixels;
    pairs.push(pair);
    console.log(name, pair.sameViewport, ...[pair.original, pair.cut].map(p => [p.firstSurfaceMs, p.layoutCpuMs, p.treeCpuMs]));
  } finally {
    server.close();
  }
}
await writeFile(output, JSON.stringify({ node: process.version, system: process.platform + "-" + process.arch,
  viewport: [1280, 800, 1], pairs }, null, 2) + "\n");
