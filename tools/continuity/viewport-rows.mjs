import assert from "node:assert/strict";
import { layout, resumeViewport } from "@browser-engine/layout";
import { loadPage } from "../../packages/app/dist/page.js";

const viewport = { width: 640, height: 360, devicePixelRatio: 1 };
const options = { viewportWidth: 640, viewportHeight: 360, viewportFirst: true };
const heights = Array.from({ length: 320 }, (_, i) =>
  i < 3 ? 50 : (320 - i) % 5 === 2 ? 48 : i % 8 === 0 ? 46 : i % 2 ? 44 : 42);
const body = heights.map((_, i) => '<section>Item ' + i + '</section>').join("\n");
const html = `<!doctype html><style>body{margin:0}section{height:42px;content-visibility:auto}
section:nth-child(even){height:44px}section:nth-child(8n+1){height:46px}
section:nth-last-child(5n+2){height:48px}section:nth-child(-n+3){height:50px}
</style><main>${body}</main>`;
const page = await loadPage(html, { viewport, keepAlive: true, nativeSurface: true, runScripts: true });
try {
  const style = page.paintStyleOf;
  const rows = Array.from(page.dom.nodes.values()).filter(n => n.tag === "section");
  assert.deepEqual(rows.map(n => style(n.id).height), heights);
  const tree = layout(page.dom, style, options);
  const eager = layout(page.dom, style, { ...options, viewportFirst: false });
  const boxes = tree => new Map(Array.from(tree.fragments.values(), f => [f.node, f.box]));
  const initial = boxes(tree), full = boxes(eager);
  for (const row of rows) assert.deepEqual(initial.get(row.id), full.get(row.id));
  const advance = (y, from) => resumeViewport(tree, page.dom, style, { ...options, scrollY: y, previousScrollY: from }, true);
  const first = advance(2400, 0);
  assert(first);
  assert.equal(advance(2420, 2400), first);
  const next = advance(3000, 2900);
  assert(next && first !== next);
  const prior = new Set(first.fragments.values());
  const reused = Array.from(next.fragments.values()).filter(f => prior.has(f) && !initial.has(f.node));
  assert(reused.length > 0);
  for (const f of next.fragments.values()) for (const id of f.children) assert(next.fragments.has(id));
  console.log({ rows: rows.length, reused: reused.length });
} finally {
  page.runtime?.disposeWorkers?.();
}
