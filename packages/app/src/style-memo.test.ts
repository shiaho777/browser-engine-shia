/**
 * RFC 0038: cross-render style memo — a clean node's frozen ComputedStyle is
 * reused by identity, while content-dirty subtrees, sibling-selector sheets
 * and global stylesheet edits invalidate the affected entries. Correctness is
 * checked against a fresh full load every time.
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { NodeId } from "@browser-engine/ir";

import { loadPage, repaintPage } from "./page.js";

const VP = { width: 480, height: 320, devicePixelRatio: 1 };

function elements(page: { dom: { nodes: ReadonlyMap<NodeId, { kind: string; tag?: string; attrs?: ReadonlyMap<string, string> }> } }, tag: string, id?: string): NodeId[] {
  const out: NodeId[] = [];
  for (const [nid, n] of page.dom.nodes) {
    if (n.kind !== "element" || n.tag !== tag) continue;
    if (id !== undefined && n.attrs?.get("id") !== id) continue;
    out.push(nid);
  }
  return out;
}

void test("style memo reuses clean nodes and invalidates the edited subtree", async () => {
  const HTML = (a: string, b: string) => `<!doctype html><html><head><style>
    p { color: rgb(10, 20, 30); font-size: 16px }
    .a { margin: 2px }
    </style></head><body>
    <p class="a" id="a">${a}</p><p id="b">${b}</p>
    </body></html>`;
  const page = await loadPage(
    `${HTML("alpha", "beta")}<script>window.__m = () => {
      document.getElementById('b').textContent = 'beta changed';
      return true;
    };</script>`,
    { viewport: VP, runScripts: true, keepAlive: true },
  );
  assert.ok(page?.styleMemo !== undefined);
  const ps = elements(page, "p");
  assert.equal(ps.length, 2);
  const [aId, bId] = ps as [NodeId, NodeId];
  const beforeA = page.styleMemo.cache.get(aId);
  const beforeB = page.styleMemo.cache.get(bId);
  assert.ok(beforeA !== undefined && beforeB !== undefined);

  (page.runtime?.globals?.["__m"] as (() => boolean) | undefined)?.();
  const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
  assert.equal(next.styleMemo?.cache.get(aId), beforeA, "#a computed style object reused");
  assert.notEqual(next.styleMemo?.cache.get(bId), beforeB, "#b invalidated (structural dirt)");

  const fresh = await loadPage(HTML("alpha", "beta changed"), { viewport: VP, runScripts: false });
  assert.ok(fresh !== null);
  assert.deepEqual(next.pngBytes, fresh.pngBytes, "memoised render == fresh render");
  page.runtime?.disposeWorkers?.();
});

void test("a content-dirty ancestor invalidates inherited child styles", async () => {
  const HTML = (parentClass: string) => `<!doctype html><html><head><style>
    .red { color: rgb(200, 0, 0) } .blue { color: rgb(0, 0, 200) }
    #child { font-size: 18px }
    </style></head><body>
    <div id="parent" class="${parentClass}"><span id="child">inherited</span></div>
    </body></html>`;
  const page = await loadPage(
    `${HTML("red")}<script>window.__m = () => {
      document.getElementById('parent').className = 'blue';
      return true;
    };</script>`,
    { viewport: VP, runScripts: true, keepAlive: true },
  );
  assert.ok(page?.styleMemo !== undefined);
  const childId = elements(page, "span", "child")[0] as NodeId;
  const beforeChild = page.styleMemo.cache.get(childId);
  assert.ok(beforeChild !== undefined);
  (page.runtime?.globals?.["__m"] as (() => boolean) | undefined)?.();
  const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
  assert.notEqual(
    next.styleMemo?.cache.get(childId),
    beforeChild,
    "child style invalidated through the content-dirty ancestor",
  );
  const fresh = await loadPage(HTML("blue"), { viewport: VP, runScripts: false });
  assert.ok(fresh !== null);
  assert.deepEqual(next.pngBytes, fresh.pngBytes, "inherited style recalc == fresh");
  page.runtime?.disposeWorkers?.();
});

void test("sibling-selector sheets and global style edits clear the memo safely", async () => {
  const SHEET = (color: string) => `p:first-child { color: ${color} }`;
  const HTML = (color: string, first: string) => `<!doctype html><html><head><style>
    ${SHEET(color)}
    </style></head><body><div><p id="one">${first}</p><p id="two">second</p></div></body></html>`;
  const page = await loadPage(
    `${HTML("rgb(180, 0, 0)", "first")}<script>window.__m = () => {
      document.querySelector('style').textContent = 'p:first-child { color: rgb(0, 160, 0) }';
      document.getElementById('one').textContent = 'first changed';
      return true;
    };</script>`,
    { viewport: VP, runScripts: true, keepAlive: true },
  );
  assert.ok(page?.styleMemo !== undefined);
  const before = page.styleMemo.cache;
  (page.runtime?.globals?.["__m"] as (() => boolean) | undefined)?.();
  const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
  assert.notEqual(next.styleMemo?.cache, before, "global/sibling dirt rebuilds the memo");
  const fresh = await loadPage(HTML("rgb(0, 160, 0)", "first changed"), { viewport: VP, runScripts: false });
  assert.ok(fresh !== null);
  assert.deepEqual(next.pngBytes, fresh.pngBytes, "cleared memo == fresh render");
  page.runtime?.disposeWorkers?.();
});
