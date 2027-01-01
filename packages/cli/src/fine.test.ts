/**
 * Tests + HARD-DATA benchmark for the M4 fine-grained incremental session.
 *
 * The flagship measurement: editing ONE node in an N-node document recomputes
 * O(1) cascades with `FineSession` (per-node inputs) versus O(N) with the
 * coarse `LiveSession` (one whole-DOM input). This is the "recompute only what
 * changed" thesis, on real numbers, on the real pipeline.
 *
 * Built by `tsc` then run with: `node --test packages/cli/dist/*.test.js`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { styleWithZoom } from "@browser-engine/ir";
import type { DomTree, NodeId, PaintCmd } from "@browser-engine/ir";
import { DEFAULT_MEDIA_ENVIRONMENT } from "@browser-engine/css-parser";

import { FineSession } from "./fine.js";
import { CssTransitions } from "./css-transitions.js";
import { LiveSession } from "./live.js";
import { viewportScrollRange } from "./window-viewport.js";
import { documentBaseUrl, indexedResourceIds, mayHaveDocumentImages, mayHaveInlineSvg } from "./loader.js";

void test("image and SVG absence is invalidated by insertion, removal and shadow attachment", () => {
  const session = new FineSession("<!doctype html><div></div>");
  const host = [...session.dom.nodes.values()].find(node => node.tag === "div")!.id;
  const flags = () => {
    documentBaseUrl(session.dom, "https://example.test/");
    return [mayHaveDocumentImages(session.dom), mayHaveInlineSvg(session.dom)];
  };
  assert.deepEqual(flags(), [false, false]);
  assert.deepEqual(indexedResourceIds(session.dom, "mediaIds"), []);
  const video = session.createElement("video");
  session.appendChild(host, video);
  flags();
  assert.deepEqual(indexedResourceIds(session.dom, "mediaIds"), [video]);
  session.removeChild(host, video);
  const img = session.createElement("img");
  session.appendChild(host, img);
  assert.deepEqual(flags(), [true, false]);
  assert.deepEqual(indexedResourceIds(session.dom, "imageIds"), [img]);
  assert.deepEqual(indexedResourceIds(session.dom, "mediaIds"), []);
  session.removeChild(host, img);
  const svg = session.createElement("svg", undefined, "http://www.w3.org/2000/svg");
  session.appendChild(host, svg);
  assert.deepEqual(flags(), [false, true]);
  session.removeChild(host, svg);
  assert.deepEqual(flags(), [false, false]);
  assert.notEqual(session.attachShadow(host, "open"), null);
  assert.deepEqual(flags(), [true, true]);
  assert.equal(indexedResourceIds(session.dom, "imageIds"), undefined);
  assert.equal(indexedResourceIds(session.dom, "mediaIds"), undefined);
});

void test("viewport bounds agree with ordered paint traversal under clipping, transforms and fixed layers", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}main{width:420px;transform:translate(20px,5px)}' +
    'aside{width:120px;height:80px;overflow:hidden}div{width:2000px;height:800px;position:relative;z-index:2}' +
    'section{width:930px;height:780px;transform:scale(1.2)}footer{position:fixed;top:2000px;width:3000px;height:20px}' +
    '</style><main><aside><div>clipped</div></aside><section>visible</section></main><footer>fixed</footer>');
  const view = { width: 800, height: 600, scrollY: 0 };
  const tree = session.layoutSnapshot(view);
  const { compute } = session.layoutStyles({ ...DEFAULT_MEDIA_ENVIRONMENT, widthPx: 800, heightPx: 600 }, 0);
  const expected = new Map<number, number>();
  const actual = new Map<number, number>();
  const ordered = viewportScrollRange(tree, compute, null, view, (id, _frag, rect) => expected.set(id, rect.y));
  const fast = viewportScrollRange(tree, compute, null, view, undefined, (id, _style, y) => actual.set(id, y));
  assert.ok(expected.size > 5 && ordered.maxX > 0 && ordered.maxY > 0);
  assert.deepEqual(actual, expected);
  assert.deepEqual(fast, ordered);
});

void test("document rules survive unrelated selector invalidation and refresh for stylesheet changes", () => {
  const session = new FineSession('<!doctype html><style>#subject{width:10px}#subject:has(+.hot){width:20px}</style><div id="subject"></div><div id="sibling"></div>');
  const media = { ...DEFAULT_MEDIA_ENVIRONMENT, widthPx: 800, heightPx: 600 };
  const subject = [...session.dom.nodes.values()].find(node => node.attrs?.get("id") === "subject")!.id;
  const sibling = [...session.dom.nodes.values()].find(node => node.attrs?.get("id") === "sibling")!.id;
  const style = [...session.dom.nodes.values()].find(node => node.tag === "style")!;
  const first = session.layoutStyles(media, 0);
  assert.equal(first.compute(subject)["width"], 10);
  session.setAttribute(sibling, "class", "hot");
  const next = session.layoutStyles(media, 0);
  assert.equal(next.sheets, first.sheets);
  assert.equal(next.compute(subject)["width"], 20);
  session.setText(style.children[0]!, "#subject{width:40px}");
  const edited = session.layoutStyles(media, 0);
  assert.notEqual(edited.sheets, first.sheets);
  assert.equal(edited.compute(subject)["width"], 40);
  session.setAttribute(style.id, "media", "(min-width:1000px)");
  const disabled = session.layoutStyles(media, 0);
  assert.equal(disabled.compute(subject)["width"], "auto");
  const wide = session.layoutStyles({ ...media, widthPx: 1200 }, 0);
  assert.equal(wide.compute(subject)["width"], 40);
});

/** Build a document of N styled sibling divs (`.item`) under a container. */
function listDoc(n: number): string {
  const items = Array.from({ length: n }, () => '<div class="item">x</div>').join("");
  return (
    "<html><head><style>.item { width: 10px; height: 10px; background-color: red }" +
    " .hot { background-color: blue }</style></head>" +
    `<body><div class="container">${items}</div></body></html>`
  );
}

/** The node id of the k-th `.item` div (0-based) in a parsed list document. */
function itemNodeIds(dom: DomTree): NodeId[] {
  const ids: NodeId[] = [];
  for (const [id, node] of dom.nodes) {
    if (node.kind === "element" && node.tag === "div" && (node.attrs?.get("class") ?? "").includes("item")) {
      ids.push(id);
    }
  }
  return ids;
}

// ---------------------------------------------------------------------------
// Correctness: the fine session renders identically to the coarse one
// ---------------------------------------------------------------------------

function rectFills(list: { commands: readonly PaintCmd[] }): string {
  return JSON.stringify(
    list.commands.filter((c): c is Extract<PaintCmd, { op: "rect" }> => c.op === "rect").map((c) => c.fill),
  );
}

void test("FineSession renders identically to LiveSession (same pipeline, finer deps)", () => {
  const html = listDoc(5);
  const fine = new FineSession(html);
  const live = new LiveSession(html);
  assert.equal(rectFills(fine.render()), rectFills(live.render()));
});

void test("scrolling reuses formatting contexts with fresh fixed and sticky positions", () => {
  const html = `<!doctype html><style>
    body { margin:0; width:1100px; height:1600px }
    #fixed { position:fixed; top:20px; right:10px; width:60px; height:24px }
    #sticky { position:sticky; top:0; width:100%; height:28px }
    #inner { height:110px; overflow:auto; border:1px solid; width:320px }
    #inside { position:sticky; top:0; left:0; width:200px; height:20px }
    #grid { display:grid; grid-template-columns:repeat(4,100px); gap:4px }
    .card { border:1px solid; height:60px }
    #transformed { transform:translate(10px,5px); width:200px; height:80px }
  </style><div id="fixed"></div><div id="sticky"></div>
  <div id="inner"><div id="inside"></div><div style="height:400px;width:900px"></div></div>
  <div id="transformed"><div style="position:fixed;top:3px;left:6px;width:20px;height:12px"></div></div>
  <div id="grid">${Array.from({ length: 24 }, (_, i) => `<div class="card">Card ${i}</div>`).join("")}</div>`;
  const session = new FineSession(html);
  const inner = [...session.dom.nodes.values()].find(node => node.attrs?.get("id") === "inner")!.id;
  const card = [...session.dom.nodes.values()].find(node => node.attrs?.get("class") === "card")!.id;
  const geometry = (tree: ReturnType<FineSession["layoutSnapshot"]>) => {
    const boxes: unknown[] = [];
    const visit = (id: typeof tree.root): void => {
      const fragment = tree.fragments.get(id)!;
      boxes.push([fragment.node, fragment.box, fragment.coordinateTransform]);
      fragment.children.forEach(visit);
    };
    visit(tree.root);
    return boxes;
  };
  const initial = session.layoutSnapshot({ width: 800, height: 600, scrollY: 0 });
  const original = [...initial.fragments.values()].find(fragment => fragment.node === card)!;
  for (const [x, y, innerX, innerY] of [[30, 50, 40, 25], [70, 260, 95, 195], [0, 0, 0, 0]] as const) {
    const viewport = { width: 800, height: 600, scrollX: x, scrollY: y,
      scrollOffsets: new Map([[inner, { x: innerX, y: innerY }]]) };
    const reused = session.layoutSnapshot(viewport);
    const fresh = new FineSession(html).layoutSnapshot(viewport);
    assert.deepEqual(geometry(reused), geometry(fresh));
    assert.equal([...reused.fragments.values()].find(fragment => fragment.node === card), original);
  }
});

void test("a fine-grained mutation is reflected and stays correct vs a fresh render", () => {
  const fine = new FineSession(listDoc(4));
  fine.render();
  const items = itemNodeIds(fine.dom);
  fine.setAttribute(items[1]!, "class", "item hot");

  // A fresh fine session built with the same edit must render identically.
  const fresh = new FineSession(listDoc(4));
  const freshItems = itemNodeIds(fresh.dom);
  fresh.setAttribute(freshItems[1]!, "class", "item hot");
  assert.equal(rectFills(fine.render()), rectFills(fresh.render()));

  // And the edited item is now blue while the rest stay red.
  const blue = fine.render().commands.filter((c) => c.op === "rect" && c.fill.b === 255);
  assert.equal(blue.length, 1, "exactly the one edited item turned blue");
});

// ---------------------------------------------------------------------------
// HARD DATA: per-edit recompute is O(1) for fine vs O(N) for coarse
// ---------------------------------------------------------------------------

void test("HARD DATA: editing 1 of N nodes — fine recompute is ~constant, coarse is ~O(N)", () => {
  const measure = (n: number, make: (html: string) => { render: () => unknown; recomputeCount: number; dom: DomTree; setAttribute: (id: NodeId, k: string, v: string) => void }): number => {
    const session = make(listDoc(n));
    session.render(); // prime all caches.
    const items = itemNodeIds(session.dom);
    const before = session.recomputeCount;
    session.setAttribute(items[Math.floor(n / 2)]!, "class", "item hot"); // edit ONE middle item.
    session.render();
    return session.recomputeCount - before; // compute-fns run for this one edit.
  };

  const N1 = 20;
  const N2 = 80;
  const fine1 = measure(N1, (h) => new FineSession(h));
  const fine2 = measure(N2, (h) => new FineSession(h));
  const coarse1 = measure(N1, (h) => new LiveSession(h));
  const coarse2 = measure(N2, (h) => new LiveSession(h));

  // FINE: the per-edit recompute count barely grows when N quadruples (it is
  // dominated by the single edited cascade + the whole-tree layout/paint, not
  // by N cascades). We assert it does NOT scale with N.
  assert.ok(
    fine2 <= fine1 + 5,
    `fine recompute should be ~constant in N: N=${N1}→${fine1}, N=${N2}→${fine2}`,
  );

  // COARSE: the per-edit recompute count grows roughly with N (every node's
  // cascade re-runs because they all depend on the single whole-DOM input).
  assert.ok(
    coarse2 - coarse1 >= (N2 - N1) - 5,
    `coarse recompute should scale with N: N=${N1}→${coarse1}, N=${N2}→${coarse2}`,
  );

  // The headline asymmetry: at N=80, fine recomputes far fewer cascades than
  // coarse — an order-of-magnitude-class win on style recalc.
  assert.ok(
    fine2 * 4 < coarse2,
    `fine must dramatically beat coarse at N=${N2}: fine=${fine2}, coarse=${coarse2}`,
  );
});

void test("HARD DATA: re-render with NO mutation recomputes nothing in either session", () => {
  for (const session of [new FineSession(listDoc(30)), new LiveSession(listDoc(30))]) {
    session.render();
    const before = session.recomputeCount;
    session.render();
    assert.equal(session.recomputeCount, before, "a no-op re-render recomputes nothing");
  }
});

// ---------------------------------------------------------------------------
// M4.2: PAINT-ONLY INVALIDATION — a paint-only edit re-paints without relayout
// ---------------------------------------------------------------------------

const paintVsLayoutDoc =
  "<html><head><style>#a { width: 40px; height: 30px; background-color: red }" +
  " .blue { background-color: blue !important } .wide { width: 80px !important }</style></head>" +
  '<body><div id="a">x</div></body></html>';

function divA(session: FineSession): NodeId {
  for (const [id, node] of session.dom.nodes) {
    if (node.kind === "element" && node.attrs?.get("id") === "a") return id;
  }
  throw new Error("no #a");
}

void test("M4.2: a PAINT-ONLY mutation (background) re-paints WITHOUT re-laying-out", () => {
  const session = new FineSession(paintVsLayoutDoc);
  session.render();
  const layoutBefore = session.layoutTree();

  // Change only the background colour (a paint-only property).
  session.setAttribute(divA(session), "class", "blue");
  const list = session.render();
  const layoutAfter = session.layoutTree();

  // Layout was NOT recomputed: the kernel returns the very same FragmentTree.
  assert.equal(layoutAfter, layoutBefore, "paint-only edit must reuse the cached layout (no relayout)");
  // But the paint DID update: the background is now blue.
  assert.ok(
    list.commands.some((c) => c.op === "rect" && c.fill.b === 255),
    "the re-paint reflects the new blue background",
  );
});

void test("M4.2: a LAYOUT-affecting mutation (width) DOES re-lay-out", () => {
  const session = new FineSession(paintVsLayoutDoc);
  session.render();
  const layoutBefore = session.layoutTree();

  session.setAttribute(divA(session), "class", "wide");
  session.render();
  const layoutAfter = session.layoutTree();

  assert.notEqual(layoutAfter, layoutBefore, "a width change must produce a fresh layout");
  // And the new width took effect.
  const rect = session.render().commands.find((c) => c.op === "rect");
  assert.ok(rect !== undefined && rect.op === "rect");
  assert.equal(Number(rect.rect.width), 80, "the div is now 80px wide");
});

void test("M4.2: paint-only invalidation holds at scale (1 of N paint edits never relayouts)", () => {
  const items = Array.from({ length: 50 }, (_, i) => `<div id="n${i}" class="box">x</div>`).join("");
  const html =
    "<html><head><style>.box { width: 6px; height: 6px; background-color: red } .blue { background-color: blue }</style></head>" +
    `<body>${items}</body></html>`;
  const session = new FineSession(html);
  session.render();
  const layoutBefore = session.layoutTree();

  // Edit the colour of one middle item — paint only.
  let target: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) {
    if (node.attrs?.get("id") === "n25") target = id;
  }
  session.setAttribute(target!, "class", "box blue");
  session.render();

  assert.equal(session.layoutTree(), layoutBefore, "a paint-only edit never relayouts, even at scale");
  assert.equal(
    session.render().commands.filter((c) => c.op === "rect" && c.fill.b === 255).length,
    1,
    "exactly the edited item repainted blue",
  );
});

// ---------------------------------------------------------------------------
// Real text fidelity: the production pipeline shapes text PROPORTIONALLY
// ---------------------------------------------------------------------------

/** The glyph advances of the first `text` command a session renders. */
function textAdvances(session: FineSession): number[] {
  const cmd = session.render().commands.find((c): c is Extract<PaintCmd, { op: "text" }> => c.op === "text");
  assert.ok(cmd !== undefined, "the document must emit a text command");
  return cmd.glyphs.map((g) => Number(g.advance));
}

void test("the pipeline shapes text proportionally: 'm' advances wider than 'i'", () => {
  const wide = textAdvances(new FineSession("<div>mmmm</div>"));
  const thin = textAdvances(new FineSession("<div>iiii</div>"));
  assert.equal(wide.length, 4);
  assert.equal(thin.length, 4);
  assert.ok(wide[0]! > thin[0]!, `'m' (${wide[0]}) must advance wider than 'i' (${thin[0]})`);
  // Monospace would give every glyph the SAME advance; proportional does not.
  const mixed = textAdvances(new FineSession("<div>Wil</div>"));
  assert.ok(new Set(mixed).size > 1, "a mixed run has more than one distinct advance (not monospace)");
});

// ---------------------------------------------------------------------------
// Structural DOM mutation (createElement / appendChild / removeChild).
// ---------------------------------------------------------------------------

void test("createElement + appendChild adds a rendered, laid-out element", () => {
  const session = new FineSession(
    "<html><head><style>.box{width:10px;height:10px;background-color:red}</style></head><body></body></html>",
  );
  let body: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) if (node.tag === "body") body = id;
  assert.ok(body !== null);

  const before = session.render().commands.filter((c) => c.op === "rect").length;
  const div = session.createElement("div");
  session.setAttribute(div, "class", "box");
  session.appendChild(body, div);
  const after = session.render().commands.filter((c) => c.op === "rect" && c.fill.r === 255).length;

  assert.equal(after, before + 1, "the created .box element paints a red rect");
  // The new node is genuinely in the laid-out tree.
  const frag = [...session.layoutTree().fragments.values()].find((f) => Number(f.node) === Number(div));
  assert.ok(frag !== undefined, "the appended element has a layout fragment");
  assert.equal(Number(frag.box.borderBox.width), 10);
});

void test("removeChild detaches an element so it no longer renders", () => {
  const session = new FineSession(
    '<html><head><style>#a{width:8px;height:8px;background-color:blue}</style></head><body><div id="a"></div></body></html>',
  );
  let body: NodeId | null = null;
  let a: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) {
    if (node.tag === "body") body = id;
    if (node.attrs?.get("id") === "a") a = id;
  }
  assert.ok(session.render().commands.some((c) => c.op === "rect" && c.fill.b === 255), "the blue div renders");
  session.removeChild(body!, a!);
  assert.ok(!session.render().commands.some((c) => c.op === "rect" && c.fill.b === 255), "removed div no longer renders");
});

void test("insertBefore orders created children correctly", () => {
  const session = new FineSession("<html><body></body></html>");
  let body: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) if (node.tag === "body") body = id;
  const a = session.createElement("div");
  const b = session.createElement("div");
  session.appendChild(body!, a);
  session.insertBefore(body!, b, a); // b before a
  assert.deepEqual(
    session.dom.nodes.get(body!)!.children.map((c) => Number(c)),
    [Number(b), Number(a)],
    "insertBefore placed b ahead of a",
  );
});

void test("removeAttribute deletes the attribute key and restyles through fine-grained attrs", () => {
  const session = new FineSession(
    '<html><head><style>.on{width:12px;height:12px;background-color:red}</style></head><body><div id="x" class="on"></div></body></html>',
  );
  let x: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) if (node.attrs?.get("id") === "x") x = id;
  assert.ok(x !== null);
  assert.ok(session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255), "precondition: .on paints");

  session.removeAttribute(x, "class");

  assert.equal(session.dom.nodes.get(x)?.attrs?.has("class"), false, "class key is removed");
  assert.ok(!session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255), "class rule no longer matches");
});

void test("external stylesheet links stay synced across append, href change, and removal", () => {
  const encodeSheet = (css: string): Uint8Array => new TextEncoder().encode(css);
  const sheets = new Map<string, Uint8Array>([
    ["fine://dynamic-stylesheet/a.css", encodeSheet("#x{width:14px;height:14px;background-color:red}")],
    ["fine://dynamic-stylesheet/b.css", encodeSheet("#x{width:18px;height:18px;background-color:blue}")],
  ]);
  const session = new FineSession(
    '<html><head></head><body><div id="x"></div></body></html>',
    "fine://dynamic-stylesheet",
    { loadExternalSheet: (href) => sheets.get(href) },
  );
  let head: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) {
    if (node.tag === "head") head = id;
  }
  assert.ok(head !== null);

  const link = session.createElement("link");
  session.setAttribute(link, "rel", "stylesheet");
  session.setAttribute(link, "href", "a.css");
  session.appendChild(head, link);
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 14),
    "appending a stylesheet link applies its loaded CSS",
  );

  session.setAttribute(link, "href", "b.css");
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.b === 255 && Number(c.rect.width) === 18),
    "changing href refreshes the loaded stylesheet input",
  );

  session.removeChild(head, link);
  assert.ok(
    !session.render().commands.some((c) => c.op === "rect" && (c.fill.r === 255 || c.fill.b === 255)),
    "removing the stylesheet link removes its declarations from the live cascade",
  );
});

void test("external stylesheet links resolve through the frozen base href in FineSession", () => {
  const encodeSheet = (css: string): Uint8Array => new TextEncoder().encode(css);
  const documentUrl = "https://site.test/pages/index.html";
  const stylesheetUrl = "https://cdn.test/assets/theme.css";
  const loads: string[] = [];
  const session = new FineSession(
    '<html><head><base href="https://cdn.test/assets/"><link rel="stylesheet" href="theme.css"></head>' +
      '<body><div id="x"></div></body></html>',
    documentUrl,
    {
      loadExternalSheet: (href) => {
        loads.push(href);
        return href === stylesheetUrl
          ? encodeSheet("#x{width:16px;height:16px;background-color:red}")
          : undefined;
      },
    },
  );

  assert.deepEqual(loads, [stylesheetUrl], "FineSession fetches the base-resolved stylesheet URL");
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 16),
    "base-resolved stylesheet participates in the live cascade",
  );
});

void test("base href mutations rescan stylesheet URLs only when the effective base changes", () => {
  const encodeSheet = (css: string): Uint8Array => new TextEncoder().encode(css);
  const documentUrl = "https://site.test/pages/index.html";
  const firstTheme = "https://cdn-a.test/assets/theme.css";
  const firstNext = "https://cdn-a.test/assets/next.css";
  const changedNext = "https://cdn-b.test/assets/next.css";
  const sheets = new Map<string, Uint8Array>([
    [firstTheme, encodeSheet("#x{width:16px;height:16px;background-color:red}")],
    [firstNext, encodeSheet("#x{width:20px;height:20px;background-color:rgb(0,255,0)}")],
    [changedNext, encodeSheet("#x{width:24px;height:24px;background-color:blue}")],
  ]);
  const loads: string[] = [];
  const session = new FineSession(
    '<html><head><base id="first-base" href="https://cdn-a.test/assets/">' +
      '<base id="later-base" href="https://ignored.test/assets/">' +
      '<link id="theme" rel="stylesheet" href="theme.css"></head><body><div id="x"></div></body></html>',
    documentUrl,
    {
      loadExternalSheet: (href) => {
        loads.push(href);
        return sheets.get(href);
      },
    },
  );
  let firstBase: NodeId | null = null;
  let laterBase: NodeId | null = null;
  let link: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) {
    if (node.attrs?.get("id") === "first-base") firstBase = id;
    if (node.attrs?.get("id") === "later-base") laterBase = id;
    if (node.attrs?.get("id") === "theme") link = id;
  }
  assert.ok(firstBase !== null);
  assert.ok(laterBase !== null);
  assert.ok(link !== null);

  assert.deepEqual(loads, [firstTheme], "initial stylesheet fetch uses the first base");
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 16),
    "initial base-resolved stylesheet applies",
  );

  session.setAttribute(laterBase, "href", "https://cdn-b.test/assets/");

  assert.deepEqual(loads, [firstTheme], "mutating a later base does not refetch or retarget resources");
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 16),
    "later base mutation keeps the first-base stylesheet active",
  );

  session.setAttribute(link, "href", "next.css");

  assert.deepEqual(loads, [firstTheme, firstNext], "link href mutation reloads against the first base");
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.g === 255 && Number(c.rect.width) === 20),
    "link href mutation applies the first-base replacement stylesheet",
  );

  session.setAttribute(firstBase, "href", "https://cdn-b.test/assets/");

  assert.deepEqual(loads, [firstTheme, firstNext, changedNext], "changing the first base reloads current link URLs");
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.b === 255 && Number(c.rect.width) === 24),
    "first base mutation applies the current link through the new base",
  );
});

void test("alternate stylesheet links stay inactive until rel becomes an active stylesheet", () => {
  const encodeSheet = (css: string): Uint8Array => new TextEncoder().encode(css);
  const sheets = new Map<string, Uint8Array>([
    ["fine://alternate-stylesheet/theme.css", encodeSheet("#x{width:14px;height:14px;background-color:red}")],
  ]);
  const loads: string[] = [];
  const session = new FineSession(
    '<html><head></head><body><div id="x"></div></body></html>',
    "fine://alternate-stylesheet",
    {
      loadExternalSheet: (href) => {
        loads.push(href);
        return sheets.get(href);
      },
    },
  );
  let head: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) {
    if (node.tag === "head") head = id;
  }
  assert.ok(head !== null);

  const link = session.createElement("link");
  session.setAttribute(link, "rel", "alternate stylesheet");
  session.setAttribute(link, "href", "theme.css");
  session.appendChild(head, link);

  assert.deepEqual(loads, [], "inactive alternate stylesheet is not loaded");
  assert.ok(
    !session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255),
    "inactive alternate stylesheet does not apply",
  );

  session.setAttribute(link, "rel", "stylesheet");

  assert.deepEqual(loads, ["fine://alternate-stylesheet/theme.css"], "becoming active loads the stylesheet once");
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 14),
    "active stylesheet applies after rel mutation",
  );
});

void test("disabled stylesheet links stay inactive until disabled is removed", () => {
  const encodeSheet = (css: string): Uint8Array => new TextEncoder().encode(css);
  const sheets = new Map<string, Uint8Array>([
    ["fine://disabled-stylesheet/theme.css", encodeSheet("#x{width:14px;height:14px;background-color:red}")],
  ]);
  const loads: string[] = [];
  const session = new FineSession(
    '<html><head></head><body><div id="x"></div></body></html>',
    "fine://disabled-stylesheet",
    {
      loadExternalSheet: (href) => {
        loads.push(href);
        return sheets.get(href);
      },
    },
  );
  let head: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) {
    if (node.tag === "head") head = id;
  }
  assert.ok(head !== null);

  const link = session.createElement("link");
  session.setAttribute(link, "rel", "stylesheet");
  session.setAttribute(link, "disabled", "");
  session.setAttribute(link, "href", "theme.css");
  session.appendChild(head, link);

  assert.deepEqual(loads, [], "disabled stylesheet is not loaded");
  assert.ok(
    !session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255),
    "disabled stylesheet does not apply",
  );

  session.removeAttribute(link, "disabled");

  assert.deepEqual(loads, ["fine://disabled-stylesheet/theme.css"], "removing disabled loads the stylesheet once");
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 14),
    "enabled stylesheet applies after disabled removal",
  );
});

void test("print media stylesheet links stay inactive until media matches screen", () => {
  const encodeSheet = (css: string): Uint8Array => new TextEncoder().encode(css);
  const sheets = new Map<string, Uint8Array>([
    ["fine://media-stylesheet/theme.css", encodeSheet("#x{width:14px;height:14px;background-color:red}")],
  ]);
  const loads: string[] = [];
  const session = new FineSession(
    '<html><head></head><body><div id="x"></div></body></html>',
    "fine://media-stylesheet",
    {
      loadExternalSheet: (href) => {
        loads.push(href);
        return sheets.get(href);
      },
    },
  );
  let head: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) {
    if (node.tag === "head") head = id;
  }
  assert.ok(head !== null);

  const link = session.createElement("link");
  session.setAttribute(link, "rel", "stylesheet");
  session.setAttribute(link, "media", "print");
  session.setAttribute(link, "href", "theme.css");
  session.appendChild(head, link);

  assert.deepEqual(loads, [], "print-only stylesheet is not loaded for screen rendering");
  assert.ok(
    !session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255),
    "print-only stylesheet does not apply",
  );

  session.setAttribute(link, "media", "screen");

  assert.deepEqual(loads, ["fine://media-stylesheet/theme.css"], "matching media loads the stylesheet once");
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 14),
    "screen media stylesheet applies after media mutation",
  );
});

void test("style element text mutations restyle through qFineSheets dependencies", () => {
  const session = new FineSession(
    '<html><head><style id="sheet">#x{width:10px;height:10px;background-color:red}</style></head><body><div id="x"></div></body></html>',
  );
  let styleText: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) {
    if (node.kind === "text" && (node.text ?? "").includes("background-color:red")) styleText = id;
  }
  assert.ok(styleText !== null);
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 10),
    "precondition: the initial style text applies",
  );

  session.setText(styleText, "#x{width:18px;height:18px;background-color:blue}");

  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.b === 255 && Number(c.rect.width) === 18),
    "editing the style text invalidates sheets and applies the new rule",
  );
});

void test("removing a style element drops its rules from the live cascade", () => {
  const session = new FineSession(
    '<html><head><style id="sheet">#x{width:20px;height:20px;color:red}</style></head><body><div id="x"></div></body></html>',
  );
  let head: NodeId | null = null;
  let sheet: NodeId | null = null;
  let x: NodeId | null = null;
  for (const [id, node] of session.dom.nodes) {
    if (node.tag === "head") head = id;
    if (node.attrs?.get("id") === "sheet") sheet = id;
    if (node.attrs?.get("id") === "x") x = id;
  }
  assert.ok(head !== null);
  assert.ok(sheet !== null);
  assert.ok(x !== null);
  assert.equal(session.computed(x)["width"], 20, "precondition: the style rule applies");

  session.removeChild(head, sheet);

  assert.equal(session.computed(x)["width"], "auto", "removed style rules no longer affect width");
  assert.equal(session.computed(x).color.r, 0, "removed style rules no longer affect color");
});

import { runScript } from "./script.js";

void test("a script classList.add restyles + re-renders (class selector takes effect)", () => {
  const session = new FineSession(
    '<html><head><style>.on{width:12px;height:12px;background-color:red}</style></head><body><div id="x"></div></body></html>',
  );
  assert.ok(!session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255), "no red before");
  runScript(session, 'document.getElementById("x").classList.add("on");');
  assert.ok(
    session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 12),
    "classList.add('on') applied the .on rule and re-rendered a 12px red box",
  );
});

void test("stylesheet SRI: a digest mismatch suppresses the sheet", async () => {
  const { createHash } = await import("node:crypto");
  const bytes = new TextEncoder().encode("#x{width:14px;height:14px;background-color:red}");
  const digest = createHash("sha256").update(bytes).digest("base64");
  const sheet = (): Uint8Array => bytes;
  const make = (integrity: string): FineSession =>
    new FineSession(
      `<html><head><link rel="stylesheet" href="a.css" integrity="${integrity}"></head><body><div id="x"></div></body></html>`,
      "https://sri.test/",
      { loadExternalSheet: sheet },
    );
  const applied = make(`sha256-${digest}`);
  assert.ok(
    applied.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 14),
    "a matching digest applies the sheet",
  );
  const rejected = make("sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=");
  assert.ok(
    !rejected.render().commands.some((c) => c.op === "rect" && c.fill.r === 255 && Number(c.rect.width) === 14),
    "a mismatched digest drops the sheet",
  );
});

void test("observer layout reuse checks scroll, viewport, images and document changes", () => {
  const session = new FineSession('<div id="target">original</div><img src="icon.png">');
  const media = { ...DEFAULT_MEDIA_ENVIRONMENT, widthPx: 800, heightPx: 600 };
  const element = [...session.dom.nodes.values()].find(node => node.tag === "div")!.id;
  const image = [...session.dom.nodes.values()].find(node => node.tag === "img")!.id;
  const reuse = () => session.preparedLayout(media, 0, 0, undefined, () => true, []);
  const layout = session.layoutSnapshot({width: 800, height: 600, scrollY: 0, preparePaint: true});
  assert.equal(reuse(), layout);
  assert.equal(session.preparedLayout(media, 0, 30, undefined, () => true, []), undefined);
  assert.equal(session.preparedLayout(media, 0, 0, undefined, () => false, [image]), undefined);
  session.setAttribute(element, "style", "width: 12px");
  assert.equal(reuse(), undefined);
  session.layoutSnapshot({width: 800, height: 600, scrollY: 0, preparePaint: true});
  assert.equal(session.preparedLayout({...media, widthPx: 1200}, 0, 0, undefined, () => true, []), undefined);
});

void test("repeated sibling styles keep structural matches and rebuild after a hidden document edit", () => {
  const session = new FineSession('<!doctype html><style>.item{width:10px}.item:nth-child(even){width:12px}' +
    '.hot + .item{height:80px}</style><main>' + '<div class="item"></div>'.repeat(40) + '</main>');
  const ids = itemNodeIds(session.dom);
  const before = session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0);
  for (const [i, id] of ids.entries()) assert.equal(before.compute(id)["width"], i % 2 ? 12 : 10);
  assert.equal(session.computed(ids[1]!)["width"], 12);
  session.releaseScriptLayoutCache();
  session.setAttribute(ids[0]!, "class", "item hot");
  const after = session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0);
  assert.equal(after.compute(ids[1]!)["height"], 80);
  assert.equal(after.compute(ids[3]!)["height"], "auto");
  assert.equal(session.computed(ids[1]!)["height"], 80);
});

void test("initial sheet owners respect templates and stylesheet reordering across documents", () => {
  const html = '<!doctype html><style>.item{width:10px}</style><style>.item{width:12px}</style>' +
    '<template><style>.item{width:25px}</style></template><main>' + '<div class="item"></div>'.repeat(32) + '</main>';
  for (const base of ["https://one.test/a/", "https://two.test/b/"]) {
    const session = new FineSession(html, base);
    const ids = itemNodeIds(session.dom);
    const style = [...session.dom.nodes.values()].find(node => node.tag === "style")!;
    const read = () => session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0);
    const first = read();
    assert.equal(first.sheets.at(-1)?.sourceUrl, base);
    for (const id of ids) assert.equal(first.compute(id)["width"], 12);
    session.appendChild(style.parent!, style.id);
    assert.equal(read().compute(ids[1]!)["width"], 10);
  }
});

void test("measured rows switch class variants without reusing stale ancestor or descendant styles", () => {
  const html = '<!doctype html><style>body{margin:0}section{display:flex;height:16px}' +
    'section:nth-child(even){height:18px}.open{height:32px}main.wide .open{height:40px}' +
    '.name{width:40px}.open .name{width:90px}</style><main>' +
    '<section class="row"><span class="name">title</span></section>'.repeat(40) + '</main>';
  const session = new FineSession(html);
  const nodes = [...session.dom.nodes.values()];
  const main = nodes.find(node => node.tag === "main")!.id;
  const rows = nodes.filter(node => node.tag === "section");
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const measure = (id: NodeId) => session.measureFlowBox(id, viewport, true)!.borderBox;
  assert.equal(measure(main).height, 680);
  const a = rows[0]!, b = rows[2]!;
  session.setAttribute(a.id, "class", "row open");
  assert.equal(measure(a.children[0]!).width, 90);
  session.setAttribute(a.id, "class", "row");
  session.setAttribute(b.id, "class", "row open");
  assert.equal(measure(main).height, 696);
  assert.equal(measure(a.children[0]!).width, 40);
  assert.equal(measure(b.children[0]!).width, 90);
  session.setAttribute(main, "class", "wide");
  assert.equal(session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0).compute(b.id)["height"], 40);
});

void test("bulk measurement preserves initial styles and keeps row edits local to each document", () => {
  const html = '<!doctype html><style>body{margin:0}section{display:flex;height:12px}' +
    'section:nth-child(even){height:16px}section.on{height:32px}span{width:10px}.on span{width:22px}</style>' +
    '<main>' + '<section><span>name</span></section>\n'.repeat(36) + '</main>';
  for (const index of [23, 24]) {
    const session = new FineSession(html);
    const nodes = [...session.dom.nodes.values()];
    const owner = nodes.find(node => node.tag === "main")!;
    const row = nodes.filter(node => node.tag === "section")[index]!;
    const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
    const initial = new Map<NodeId, unknown>();
    session.setStyleEffect((_id, style) => style, (id, style) => {
      initial.set(id, style["height"]);
      return true;
    });
    const measure = (id: NodeId) => session.measureFlowBox(id, viewport, true)!.borderBox;
    const height = index % 2 ? 16 : 12;
    assert.equal(measure(owner.id).height, 504);
    assert.equal(initial.get(row.id), height);
    session.setClassName(row.id, "on");
    assert.equal(measure(row.children[0]!).width, 22);
    assert.equal(measure(owner.id).height, 504 + 32 - height);
    session.setClassName(row.id, "");
    assert.equal(measure(owner.id).height, 504);
    assert.equal(measure(row.children[0]!).width, 10);
  }
});

void test("consecutive row reads follow media changes and ancestor detachment", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}section{display:flex;height:12px}' +
    '@media (min-width:900px){section{height:20px}}section.expanded{height:36px}</style><div><main>' +
    '<section><span>cell</span></section>'.repeat(32) + '</main></div>');
  const nodes = [...session.dom.nodes.values()];
  const wrapper = nodes.find(n => n.tag === "div")!;
  const main = nodes.find(n => n.tag === "main")!;
  const row = main.children[0]!;
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const read = () => session.measureFlowBox(main.id, viewport, true)?.height;
  assert.equal(read(), 384);
  session.setClassName(row, "expanded");
  assert.equal(read(), 408);
  viewport.width = 960;
  assert.equal(read(), 656);
  session.removeChild(wrapper.parent!, wrapper.id);
  session.setClassName(row, "");
  assert.equal(read(), undefined);
  session.appendChild(wrapper.parent!, wrapper.id);
  assert.equal(read(), 640);
});

void test("fixed dimensions preserve currentColor and descendant inheritance in either order", () => {
  for (const order of [["red", "plain", "blue"], ["plain", "blue", "red"]]) {
    const session = new FineSession('<!doctype html><style>main{display:flex;color:green}span{width:20px}' +
      '.red{width:50px;color:red}.blue{width:72px;color:#00f}</style><main>' +
      order.map(name => `<span class="${name}"><b>text</b></span>`).join("") + '</main>');
    const nodes = [...session.dom.nodes.values()].filter(n => n.tag === "span");
    const read = session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0).compute;
    for (const node of nodes) {
      const actual = read(node.id);
      const independent = session.computed(node.id);
      assert.deepEqual(actual.color, independent.color);
      assert.deepEqual(actual["borderTopColor"], independent["borderTopColor"]);
      assert.equal(actual["width"], independent["width"]);
      assert.deepEqual(read(node.children[0]!).color, actual.color);
    }
  }
});

void test("fixed size variants keep inherited dimensions, zoom, and logical overrides independent", () => {
  const session = new FineSession('<!doctype html><style>section{width:50px;height:20px}' +
    '.wide{width:75.5px;height:30px}code{width:inherit;height:inherit}a{width:22px}' +
    '.vertical{inline-size:99px}.scaled{zoom:2}</style><main>' +
    ["", "wide", "wide vertical", "scaled", "wide scaled"].map(name =>
      `<section class="${name}"><code>test</code><a>link</a></section>`).join("") + '</main>');
  const rows = [...session.dom.nodes.values()].filter(n => n.tag === "section");
  const read = session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0).compute;
  const sizes = rows.map(row => {
    const box = read(row.id);
    const child = read(row.children[0]!);
    return [box["width"], box["height"], child["width"], child["height"]];
  });
  assert.deepEqual(sizes.slice(0, 3), [[50, 20, 50, 20], [75.5, 30, 75.5, 30], [99, 30, 99, 30]]);
  assert.equal(styleWithZoom(read(rows[3]!.id))["width"], 100);
  assert.equal(styleWithZoom(read(rows[4]!.id))["width"], 151);
  assert.equal(read(rows[0]!.children[1]!), read(rows[1]!.children[1]!));
});

void test("alternating flex rows reuse child styles except for explicit inheritance", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}section{display:flex;height:24px;background:#fff}' +
    'section:nth-child(even){background:#eee}.open{height:34px}b{width:20px}' +
    'span{background-color:inherit;height:inherit}</style><main>' +
    '<section><b>a</b><span>b</span></section>'.repeat(32) + '</main>');
  const nodes = [...session.dom.nodes.values()];
  const rows = nodes.filter(node => node.tag === "section");
  const main = nodes.find(node => node.tag === "main")!;
  const view = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const measure = () => session.measureFlowBox(main.id, view, true)!.height;
  assert.equal(measure(), 768);
  const a = rows[0]!, b = rows[1]!;
  const observed: (string | null)[] = [];
  session.onMutation(m => observed.push(m.oldValue));
  session.setAttribute(b.id, "class", "open");
  assert.equal(measure(), 778);
  const read = session.layoutStyles({ ...DEFAULT_MEDIA_ENVIRONMENT, widthPx: 800, heightPx: 600 }, 0).compute;
  assert.equal(read(a.children[0]!), read(b.children[0]!));
  assert.equal(read(b.children[1]!)["height"], 34);
  assert.notDeepEqual(read(a.children[1]!)["backgroundColor"], read(b.children[1]!)["backgroundColor"]);
  assert.deepEqual(observed, [null]);
});

void test("class-only updates keep attributes independent after attr nodes are requested", () => {
  const session = new FineSession("<!doctype html><main><div></div><div></div></main>");
  const [a, b] = [...session.dom.nodes.values()].filter(node => node.tag === "div");
  session.setClassName(a!.id, "row");
  session.setClassName(b!.id, "row");
  const attr = session.attributeByNamespace(a!.id, null, "class");
  assert.ok(attr);
  session.setClassName(a!.id, "row active");
  assert.equal(attr.value, "row active");
  session.setAttribute(b!.id, "data-id", "42");
  session.setClassName(b!.id, "compact");
  assert.equal(session.dom.nodes.get(b!.id)?.attrs?.get("data-id"), "42");
  assert.equal(session.dom.nodes.get(a!.id)?.attrs?.get("class"), "row active");
});

void test("row indices ignore comments and text gaps across consecutive edits", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}section{display:flex;height:16px}' +
    'section:nth-child(even){height:24px}section.open{height:40px}span{width:30px}.open span{width:50px}</style><main>' +
    '<section><span>cell</span></section>\n<!--gap-->'.repeat(40) + '</main>');
  const nodes = [...session.dom.nodes.values()];
  const list = nodes.find(n => n.tag === "main")!;
  const rows = nodes.filter(n => n.tag === "section");
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const box = (id: NodeId) => session.measureFlowBox(id, viewport)!.borderBox;
  assert.equal(box(list.id).height, 800);
  session.setClassName(rows[1]!.id, "open");
  assert.equal(box(rows[1]!.children[0]!).width, 50);
  assert.equal(box(rows[32]!.id).y, 656);
  session.setClassName(rows[1]!.id, "");
  session.setClassName(rows[32]!.id, "open");
  assert.equal(box(rows[1]!.children[0]!).width, 30);
  assert.equal(box(rows[32]!.id).y, 640);
  assert.equal(box(list.id).height, 824);
});

void test("uniform row offsets survive sparse changes and promotion to multiple blocks", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}section{display:flex;height:10.5px}' +
    'section:nth-child(even){background:red}.tall{height:20px}.wide{width:320px}.short{height:8px}</style><main>' +
    '<section></section>'.repeat(130) + '</main>');
  const main = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
  const view = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const box = (id: NodeId) => session.measureFlowBox(id, view)!.borderBox;
  const row = (i: number) => main.children[i]!;
  assert.equal(box(main.id).height, 1365);
  session.setClassName(row(31), "tall");
  assert.equal(box(row(32)).y, 345.5);
  session.setClassName(row(31), "");
  session.setClassName(row(63), "wide");
  assert.equal(box(row(63)).width, 320);
  assert.equal(box(row(64)).y, 672);
  session.setClassName(row(5), "tall");
  session.setClassName(row(65), "short");
  assert.equal(box(row(64)).y, 681.5);
  assert.equal(box(row(128)).y, 1351);
  assert.equal(box(main.id).height, 1372);
  session.setClassName(row(5), "");
  session.setClassName(row(63), "");
  session.setClassName(row(65), "");
  assert.equal(box(row(128)).y, 1344);
  assert.equal(box(main.id).height, 1365);
});

void test("measured flex widths fall back on overflow or padding after a class change", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}main{width:160px}section{display:flex;height:20px}' +
    '.name{width:60px}.value{width:70px;color:red}.wide .value{width:120px}.pad .value{padding:3px}</style>' +
    '<main>' + '<section><span class="name">name</span><span class="value">value</span></section>'.repeat(32) + '</main>');
  const row = [...session.dom.nodes.values()].find(n => n.tag === "section")!;
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const measure = () => session.measureFlowBox(row.children[1]!, viewport, true)?.borderBox.width;
  assert.equal(measure(), 70);
  session.setClassName(row.id, "wide");
  assert.equal(measure(), undefined);
  session.setClassName(row.id, "pad");
  assert.equal(measure(), undefined);
  session.setClassName(row.id, "");
  assert.equal(measure(), 70);
});

void test("measured flex positions include gaps and recheck trailing siblings and transforms", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}main{width:160px}section{display:flex;column-gap:5px;height:20px}' +
    'span{width:50px}.moved .target{transform:translateX(1px)}.over .end{width:51px}</style>' +
    '<main>' + '<section><span></span><span class="target"></span><span class="end"></span></section>'.repeat(32) + '</main>');
  const row = [...session.dom.nodes.values()].filter(n => n.tag === "section")[4]!;
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const measure = (sizeOnly = false) => session.measureFlowBox(row.children[1]!, viewport, sizeOnly)?.borderBox;
  assert.equal(measure()?.x, 55);
  assert.equal(measure()?.y, 80);
  session.setClassName(row.id, "over");
  assert.equal(measure(true), undefined);
  session.setClassName(row.id, "moved");
  assert.equal(measure(), undefined);
  session.setClassName(row.id, "");
  assert.equal(measure(true)?.width, 50);
  assert.equal(measure()?.x, 55);
});

void test("repeated flex rows keep positional child rules separate through consecutive height changes", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}main{width:320px}.row{display:flex;height:24px}.row.open{height:32px}' +
    '.row .name{width:40px}.open .name{width:85px}.row:nth-child(even) .name{width:55px}' +
    '.row .value{width:20px}.row.open .value{width:35px}</style><main>' +
    '<section class="row"><span class="name"></span><span class="value"></span></section>'.repeat(32) + '</main>');
  const owner = [...session.dom.nodes.values()].find(node => node.tag === "main")!;
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const box = (id: NodeId) => session.measureFlowBox(id, viewport, true)!.borderBox;
  const widths = (i: number) => session.dom.nodes.get(owner.children[i]!)!.children.map(id => box(id).width);
  assert.equal(box(owner.id).height, 768);
  assert.deepEqual(widths(0), [40, 20]);
  assert.deepEqual(widths(1), [55, 20]);
  session.setClassName(owner.children[0]!, "row open");
  assert.deepEqual(widths(0), [85, 35]);
  session.setClassName(owner.children[1]!, "row open");
  assert.deepEqual(widths(1), [55, 35]);
  assert.deepEqual(widths(2), [40, 20]);
  assert.equal(box(owner.id).height, 784);
});

void test("fixed flex measurements preserve width and color before an animated class change", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}main{width:600px}.row{display:flex;height:26px}' +
    '.meter{width:35px;color:blue}.active .meter{width:100px;color:red}' +
    '.moving .meter{width:200px;color:blue;transition:width 1s linear,color 1s linear}</style><main>' +
    '<section class="row"><span class="meter">cell</span></section>'.repeat(40) + '</main>');
  const owner = [...session.dom.nodes.values()].find(node => node.tag === "main")!;
  const row = owner.children[5]!;
  const child = session.dom.nodes.get(row)!.children[0]!;
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const transitions = new CssTransitions(() => 10, () => ({}), () => {});
  const measured: NodeId[] = [];
  session.setStyleEffect((id, style, parent) => transitions.resolve(id, style, parent),
    (id, style) => transitions.rememberInitial(id, style), (id, item) => {
      measured.push(id);
      return transitions.rememberMeasured(id, item);
    });
  const box = (id: NodeId) => session.measureFlowBox(id, viewport, true)!.borderBox;
  assert.equal(box(owner.id).height, 1040);
  session.setClassName(row, "row active");
  assert.equal(box(child).width, 100);
  assert.deepEqual(measured, [child]);
  session.setClassName(row, "row moving");
  assert.equal(box(child).width, 100);
  assert.deepEqual(transitions.animations(child).map(a => a.transitionProperty).sort(), ["color", "width"]);
  transitions.tick(10);
  transitions.tick(510);
  session.invalidateStyleEffects([child]);
  assert.equal(box(child).width, 150);
});

void test("flex column plans restore the base widths and invalidate only affected row positions", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}main{width:320px}.row{display:flex;height:24px;column-gap:7px}' +
    '.row.open{height:32px}.row .name{width:40px}.open .name{width:85px}.row .value{width:20px}' +
    '.row.open .value{width:35px}.row .other{width:12px}</style><main>' +
    '<section class="row"><span class="name"></span> <!-- --> <span class="value"></span></section>'.repeat(40) + '</main>');
  const owner = [...session.dom.nodes.values()].find(node => node.tag === "main")!;
  const row = owner.children[6]!;
  const target = session.dom.nodes.get(row)!.children.at(-1)!;
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const box = (id: NodeId) => session.measureFlowBox(id, viewport)!.borderBox;
  assert.equal(box(owner.id).height, 960);
  assert.equal(box(target).x, 47);
  session.setClassName(row, "row open");
  assert.equal(box(target).width, 35);
  assert.equal(box(target).x, 92);
  assert.equal(box(row).y, 144);
  session.setClassName(owner.children[1]!, "row open");
  assert.equal(box(row).y, 152);
  session.setClassName(row, "row");
  assert.equal(box(target).width, 20);
  assert.equal(box(target).x, 47);
  session.setClassName(target, "other");
  assert.equal(box(target).width, 12);
});

void test("compiled sibling rows retain pseudo content for matching subjects and changed classes", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}.row{height:16px;display:flex}.row.on{height:22px}' +
    '#badge::before{content:"id"}[data-mark]::after{content:"attr"}.on::before{content:"on"}' +
    'aside::after{content:"tag"}</style><main>' + '<section class="row"></section>'.repeat(28) +
    '<section class="row"><span id="badge"></span><span data-mark></span><aside></aside></section>' +
    '<section class="row"></section></main>');
  const nodes = [...session.dom.nodes.values()];
  const owner = nodes.find(n => n.tag === "main")!;
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
  const read = () => session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0).compute;
  assert.equal(session.measureFlowBox(owner.id, viewport, true)?.height, 480);
  const first = read();
  assert.equal(first(owner.children[0]!)["beforeContent"], undefined);
  const targets = session.dom.nodes.get(owner.children[28]!)!.children;
  assert.equal(first(targets[0]!)["beforeContent"], "id");
  assert.equal(first(targets[1]!)["afterContent"], "attr");
  assert.equal(first(nodes.find(n => n.tag === "aside")!.id)["afterContent"], "tag");
  session.setClassName(owner.children[1]!, "row on");
  assert.equal(session.measureFlowBox(owner.id, viewport, true), undefined);
  assert.equal(read()(owner.children[1]!)["beforeContent"], "on");
  session.setClassName(owner.children[1]!, "row");
  assert.equal(session.measureFlowBox(owner.id, viewport, true)?.height, 480);
});

void test("style reuse across pages follows the document origin, inherited style and viewport", () => {
  const read = (url: string, body = "color:red", row = "height:24px", widthPx = 800) => {
    const session = new FineSession('<!doctype html><style>body{' + body + '}section{display:flex;' +
      row + '}</style><main><section>one</section></main>', url);
    const section = [...session.dom.nodes.values()].find(n => n.tag === "section")!;
    return session.layoutStyles({ ...DEFAULT_MEDIA_ENVIRONMENT, widthPx }, 0).compute(section.id);
  };
  const first = read("https://program.test/a/");
  const second = read("https://program.test/b/");
  assert.equal(first === second, true);
  assert.equal(first === read("https://other.test/a/"), false);
  assert.equal(first === read("https://program.test/c/", "color:red", "height:24px", 900), false);
  const blue = read("https://program.test/c/", "color:blue");
  assert.equal(blue.color.b, 255);
  assert.equal(first.color.r, 255);
  assert.equal(read("https://program.test/d/", "color:red", "height:31px")["height"], 31);
  const image = (path: string) => read("https://program.test/" + path + "/", "color:red", "background-image:url(icon.png)");
  assert.notDeepEqual(image("a")["backgroundImage"], image("b")["backgroundImage"]);
  const variable = (width: number) => read("https://program.test/a/", "--size:" + width + "px", "width:var(--size)");
  assert.equal(variable(20)["width"], 20);
  assert.equal(variable(42)["width"], 42);
});

void test("compiled first layout stops at a different row and preserves transition baselines", () => {
  for (const gap of ["", "\n"]) {
    const row = '<section class="row"></section>' + gap;
    const session = new FineSession('<!doctype html><style>body{margin:0}.row{display:flex;height:20px}' +
      '.row:nth-child(even){background:#eee}.row.tall{height:35px}.row.move{height:50px;transition:height 1s linear}' +
      '</style><main>' + row.repeat(25) + '<section class="row tall"></section>' + gap + row.repeat(38) + '</main>');
    const owner = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
    const target = owner.children[13 * (gap ? 2 : 1)]!;
    const transitions = new CssTransitions(() => 10, () => ({}), () => {});
    let compiled = 0;
    session.setStyleEffect((id, style, parent) => transitions.resolve(id, style, parent),
      (id, style) => transitions.rememberInitial(id, style), undefined, () => {
        const write = transitions.initialWriter()!;
        return (id, style) => {
          compiled++;
          return write(id, style);
        };
      });
    const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };
    const measure = () => session.measureFlowBox(owner.id, viewport, true)!.borderBox.height;
    assert.equal(measure(), 1295);
    assert.ok(compiled >= 40);
    session.setClassName(target, "row move");
    assert.equal(measure(), 1295);
    assert.equal(transitions.animations(target)[0]?.transitionProperty, "height");
    transitions.tick(10);
    transitions.tick(510);
    session.invalidateStyleEffects([target]);
    assert.equal(measure(), 1310);
  }
});

void test("page style reuse keeps font bases and shorthand precedence in the key", () => {
  const page = (path: string, size: number, padding: string) => {
    const session = new FineSession('<!doctype html><style>html{font-size:' + size + 'px}main{font-size:2em}' +
      'div{height:1rem;width:3em}' + padding + '</style><main><div class="item"></div></main>',
    "https://relative.test/" + path);
    return session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0).compute(itemNodeIds(session.dom)[0]!);
  };
  const side = "div{padding:2px}.item{padding-left:5px}";
  const first = page("first", 16, side);
  assert.equal(first === page("second", 16, side), true);
  assert.equal(first["width"], 96);
  assert.equal(first["height"], 16);
  assert.equal(first["paddingLeft"], 5);
  const changed = page("next", 18, side);
  assert.equal(changed["width"], 108);
  assert.equal(changed["height"], 18);
  assert.equal(page("other", 16, ".item{padding:2px}div{padding-left:5px}")["paddingLeft"], 2);
});

void test("style programs never bridge sandboxed opaque origins or blocked sheets", async () => {
  const { CspContext, cspFromHeaders } = await import("./csp.js");
  const url = "https://sandbox.test/page";
  const read = (policy: string) => {
    const csp = new CspContext(cspFromHeaders({ "content-security-policy": policy }), url);
    const page = new FineSession('<!doctype html><style>.item{width:50px}</style><div class="item"></div>', url, { csp });
    return page.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0).compute(itemNodeIds(page.dom)[0]!);
  };
  const first = read("default-src 'self'; style-src 'unsafe-inline'");
  assert.equal(first["width"], 50);
  const sandboxed = read("sandbox allow-scripts");
  assert.equal(sandboxed["width"], 50);
  assert.equal(sandboxed === first, false);
  assert.equal(read("style-src 'none'")["width"], "auto");
});
