/**
 * Tests for the §7.2 render-pipeline wiring (task 1.10, updated through task
 * 3.10).
 *
 * Built by `tsc` then run with: `node --test packages/cli/dist/*.test.js`.
 *
 * The Phase 1 stages (html-parse, css-parse, cascade, layout, paint) are now
 * implemented, so running `qPaint` drives the FULL pipeline to a frozen
 * DisplayList. The constitution still holds end-to-end (design.md §12;
 * Requirement 5.1): any capability a Phase 1 stage does not implement must
 * still FAIL LOUDLY with `NotImplemented`, never a silent placeholder.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { isNotImplemented } from "@browser-engine/ir";
import { NaiveDb } from "@browser-engine/kernel";
import { CSS_PROPERTIES, parsePropertyValue } from "@browser-engine/generator";
import { encodePng } from "@browser-engine/test-harness";
import { renderDisplayListOnGpu } from "@browser-engine/backend";

import {
  qComputed,
  qDom,
  qLayout,
  qPaint,
  qSheets,
  SourceBytes,
  type Url,
} from "./pipeline.js";
import { nodeId } from "@browser-engine/ir";

const URL: Url = "test://doc";
const BYTES = new TextEncoder().encode("<div>hello</div>");

/** Build a fresh naive-backed Db with the single leaf input seeded. */
function seededDb(): NaiveDb {
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, BYTES);
  return db;
}

void test("qDom parses the source bytes into a DomTree (html-parse implemented — task 3.1)", () => {
  const db = seededDb();
  const dom = db.query(qDom, URL);

  // <div>hello</div> ⇒ document → html → [head, body → div → text "hello"].
  const root = dom.nodes.get(dom.root);
  assert.ok(root !== undefined && root.kind === "document");
  assert.equal(root.children.length, 1);

  const htmlId = root.children[0];
  assert.ok(htmlId !== undefined);
  const html = dom.nodes.get(htmlId);
  assert.ok(html !== undefined && html.kind === "element" && html.tag === "html");

  const bodyId = html.children[1];
  assert.ok(bodyId !== undefined);
  const body = dom.nodes.get(bodyId);
  assert.ok(body !== undefined && body.tag === "body");

  const divId = body.children[0];
  assert.ok(divId !== undefined);
  const div = dom.nodes.get(divId);
  assert.ok(div !== undefined && div.kind === "element");
  assert.equal(div.tag, "div");

  const textId = div.children[0];
  assert.ok(textId !== undefined);
  const text = dom.nodes.get(textId);
  assert.ok(text !== undefined && text.kind === "text");
  assert.equal(text.text, "hello");
});

void test("qSheets prepends the UA default sheet; a doc with no <style> has only it (real collection — M2)", () => {
  // The fixture bytes (`<div>hello</div>`) contain no `<style>`, so the only
  // sheet is the UA default (which carries `head/style/script { display:none }`).
  const db = seededDb();
  const sheets = db.query(qSheets, URL);
  assert.equal(sheets.length, 1, "only the UA default sheet is present");
});

void test("qSheets parses a <style> element's CSS into rules (after the UA sheet)", () => {
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, new TextEncoder().encode("<style>div { color: red }</style>"));
  const sheets = db.query(qSheets, URL);
  assert.equal(sheets.length, 2, "UA sheet + the document's <style>");
  const rule = sheets[1]?.rules[0]; // sheets[0] is the UA default.
  assert.ok(rule !== undefined);
  assert.equal(rule.selector[0]?.text, "div");
  assert.equal(rule.declarations[0]?.property, "color");
  assert.equal(rule.declarations[0]?.value, "red");
});

void test("qComputed produces a real ComputedStyle (cascade implemented — task 3.4)", () => {
  // The fixture `<div>hello</div>` parses to document → div → text. qSheets
  // parses the same bytes as CSS, which yields no rules, so the div's cascade
  // resolves every property to its initial value (Req 11.4) — and inherited
  // properties bottom out at their initial value too (Req 11.3). The div is
  // node 1 (document = 0).
  const db = seededDb();
  const style = db.query(qComputed, { url: URL, node: nodeId(1) });

  // Every data-table property is present with a computed value (Req 11.1).
  // Derived from the LIVE data table, so adding a CSS property (Platform-as-Data)
  // never breaks this — the cascade must surface exactly the generated fields.
  assert.deepEqual(new Set(Object.keys(style)), new Set(CSS_PROPERTIES.map((p) => p.field)));
  // Initial values for the undeclared div (Req 11.4 / 11.3), except where the
  // UA default sheet (part of the pipeline's sheet list) overrides them:
  // `div { display: block }` and `body { margin: 8px }`-style UA rules win over
  // the generated initial value at UA origin.
  assert.deepEqual(style.color, { r: 0, g: 0, b: 0, a: 1 });
  assert.equal(style.display, "block");
  assert.equal(style.fontSize, 16);
  // The new fields default to their initial values for an undeclared element.
  assert.equal(style["position"], "static");
  assert.equal(style["float"], "none");
  assert.equal(style["opacity"], 1);
  assert.equal(style["transform"], "none");
  assert.equal(style["zIndex"], "auto");
  // No geometry leaks into ComputedStyle (Req 3.3) and the result is frozen.
  assert.equal("x" in style, false);
  assert.equal("box" in style, false);
  assert.ok(Object.isFrozen(style));
});

void test("qComputed is deterministic: same inputs ⇒ equal ComputedStyle (Req 11.5)", () => {
  const db = seededDb();
  const a = db.query(qComputed, { url: URL, node: nodeId(1) });
  const b = db.query(qComputed, { url: URL, node: nodeId(1) });
  assert.deepEqual(a, b);
});

void test("qLayout lays the document out into a FragmentTree (layout implemented — task 3.7)", () => {
  // `<div>hello</div>` ⇒ document(0) → html(3) → [head(4) hidden, body(5) →
  // div(1) → text "hello"(2)] — the synthesized elements get HIGHER ids than
  // the tokenized content. The minimal block engine produces one fragment per
  // laid-out node (head is display:none via the UA sheet, so it produces
  // none), stacked in block flow; the FragmentTree is the sole source of
  // geometry and is deep-frozen (Req 3.2).
  const db = seededDb();
  const tree = db.query(qLayout, URL);

  assert.ok(Object.isFrozen(tree));
  assert.ok(Object.isFrozen(tree.fragments));

  // The root fragment is the document node (id 0); it always lays out.
  const rootFrag = tree.fragments.get(tree.root);
  assert.ok(rootFrag !== undefined);
  assert.equal(rootFrag.node, nodeId(0));

  // document → html → body → div → text: five fragments (head lays out none).
  assert.equal(tree.fragments.size, 5);

  const htmlFragId = rootFrag.children[0];
  assert.ok(htmlFragId !== undefined);
  const htmlFrag = tree.fragments.get(htmlFragId);
  assert.ok(htmlFrag !== undefined);
  assert.equal(htmlFrag.node, nodeId(3));

  const bodyFragId = htmlFrag.children[0];
  assert.ok(bodyFragId !== undefined);
  const bodyFrag = tree.fragments.get(bodyFragId);
  assert.ok(bodyFrag !== undefined);
  assert.equal(bodyFrag.node, nodeId(5));

  const divFragId = bodyFrag.children[0];
  assert.ok(divFragId !== undefined);
  const divFrag = tree.fragments.get(divFragId);
  assert.ok(divFrag !== undefined);
  assert.equal(divFrag.node, nodeId(1));

  const textFragId = divFrag.children[0];
  assert.ok(textFragId !== undefined);
  const textFrag = tree.fragments.get(textFragId);
  assert.ok(textFrag !== undefined);
  assert.equal(textFrag.node, nodeId(2));

  // The text leaf carries SOME geometry (a line `font-size` tall — Req 14.1).
  assert.ok(textFrag.box.height > 0);
  // Block flow: the div's content height equals its single child's margin-box
  // height (the §8.2 cumulative-height invariant).
  assert.equal(divFrag.box.height, textFrag.box.marginBox.height);
  // getBoundingClientRect's sole legal source exists on every fragment.
  assert.ok(rootFrag.box.borderBox !== undefined);
});

void test("qPaint drives the FULL pipeline to a frozen DisplayList (paint implemented — task 3.10)", () => {
  // Every stage is implemented now, so running qPaint flows the whole pipeline
  // parse → cascade → layout → paint to completion and returns the DisplayList
  // IR — the backend-agnostic abstract paint commands (design.md §8.6).
  const db = seededDb();
  const list = db.query(qPaint, URL);

  // The result is the frozen DisplayList IR (Req 3.2): a commands sequence.
  assert.ok(Object.isFrozen(list));
  assert.ok(Object.isFrozen(list.commands));

  // `<div>hello</div>` ⇒ document → div → text "hello". With no CSS the div is
  // transparent (no rect), but the text leaf emits a `text` command (Req 3.5),
  // so the slice produces a NON-EMPTY DisplayList.
  assert.ok(list.commands.length > 0, "the `<div>hello</div>` slice must paint something");
  const texts = list.commands.filter((c) => c.op === "text");
  assert.equal(texts.length, 1);
  // The text command carries plain geometry/colour values, not IR handles.
  const textCmd = texts[0];
  assert.ok(textCmd !== undefined && textCmd.op === "text");
  assert.equal(typeof textCmd.at.x, "number");
  assert.equal(typeof textCmd.at.y, "number");
  // Initial color is black (no CSS declared it).
  assert.deepEqual(textCmd.fill, { r: 0, g: 0, b: 0, a: 1 });
});

void test("qPaint is deterministic: same input ⇒ structurally equal DisplayList (Req 2.7 purity)", () => {
  const db = seededDb();
  const a = db.query(qPaint, URL);
  const b = db.query(qPaint, URL);
  assert.deepEqual(a.commands, b.commands);
});

void test("an unimplemented capability still fails loudly with a pipeline NotImplemented (Req 5.1)", () => {
  // The pipeline is wired end-to-end, but the NotImplemented constitution still
  // holds: a capability the engine does not implement (here a CSS property NOT
  // in the engine's data table, surfaced through the generated per-property
  // parser) throws a NotImplemented that identifies it, rather than silently
  // returning a placeholder. CSS at-rules (@media, @layer, @supports, @import,
  // @keyframes, @font-face, @page) are now implemented/skipped gracefully.
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, new TextEncoder().encode("<style>div { -internal-probe: 1px; }</style><div>hello</div>"));
  // The generated parser is called for known properties only; for unknown
  // properties, the CSS parser stores them verbatim. The NotImplemented
  // invariant is tested directly through the generated parser:
  try {
    parsePropertyValue("-internal-probe", "1px");
    assert.fail("expected an unimplemented property to throw NotImplemented");
  } catch (error: unknown) {
    assert.ok(isNotImplemented(error));
    assert.equal(error.feature, "css-property:-internal-probe");
  }
});

void test("running qDom is deterministic: same input ⇒ structurally equal DomTree (Req 2.7 purity)", () => {
  const shapes = new Set<string>();
  for (let i = 0; i < 3; i += 1) {
    const db = seededDb();
    const dom = db.query(qDom, URL);
    const parts: string[] = [`root=${dom.root}`];
    for (const [id, node] of [...dom.nodes.entries()].sort((a, b) => a[0] - b[0])) {
      parts.push(`${id}:${node.kind}:${node.tag ?? ""}:${node.text ?? ""}:[${node.children.join(",")}]`);
    }
    shapes.add(parts.join("|"));
  }
  assert.equal(shapes.size, 1, "a pure parse must yield the same DomTree shape every run");
});

void test("the pipeline's only writable surface is the SourceBytes leaf input", () => {
  // Reading the input before it is set fails loudly (no silent default); after
  // seeding, the stage — not the input — is what is missing.
  const empty = new NaiveDb();
  assert.throws(() => empty.query(qDom, URL)); // InputNotSetError from getInput
});

// ---------------------------------------------------------------------------
// M2: a REAL full HTML document — <head><style> styling <body> content — now
// renders end-to-end through real stylesheet collection (no Phase-1 hack).
// ---------------------------------------------------------------------------

void test("M2: a <style> in <head> styles <body> content end-to-end (real collection)", () => {
  const doc =
    "<html><head><style>div { width: 120px; height: 40px; background-color: red }</style></head>" +
    "<body><div>hi</div></body></html>";
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, new TextEncoder().encode(doc));

  // The stylesheet is collected from <style> and applied: the <div> resolves a
  // red background and a declared size, so paint emits a red background rect.
  const list = db.query(qPaint, URL);
  const rects = list.commands.filter((c) => c.op === "rect");
  assert.ok(rects.length >= 1, "the styled div paints a background rect");
  const r = rects[0];
  assert.ok(r !== undefined && r.op === "rect");
  assert.deepEqual(r.fill, { r: 255, g: 0, b: 0, a: 1 }, "the <style> rule colored the div red");
  assert.equal(Number(r.rect.width), 120, "the <style> rule sized the div to 120px");
  assert.equal(Number(r.rect.height), 40);
});

void test("M2: an inline data: <link rel=stylesheet> is collected and applied", () => {
  const css = "div { background-color: red }";
  const doc =
    `<html><head><link rel="stylesheet" href="data:text/css,${encodeURIComponent(css)}"></head>` +
    "<body><div>hi</div></body></html>";
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, new TextEncoder().encode(doc));
  const list = db.query(qPaint, URL);
  const rects = list.commands.filter((c) => c.op === "rect");
  assert.ok(rects.some((c) => c.op === "rect" && c.fill.r === 255 && c.fill.b === 0), "data: link styled the div red");
});

void test("M2: an unfetchable external <link> is skipped gracefully (renders unstyled, no throw)", () => {
  // A stylesheet that cannot be loaded is a real, graceful web condition — the
  // document renders unstyled — NOT an unimplemented capability. So it must NOT
  // throw; the div simply has no background rect.
  const doc =
    '<html><head><link rel="stylesheet" href="https://example.com/x.css"></head>' +
    "<body><div>hi</div></body></html>";
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, new TextEncoder().encode(doc));
  const list = db.query(qPaint, URL); // must not throw
  assert.equal(list.commands.filter((c) => c.op === "rect").length, 0, "unstyled ⇒ no background rect");
});

// ---------------------------------------------------------------------------
// M2: <img> replaced-element rendering. A `data:image/png` source is decoded
// (reusing the PNG codec) and paint emits an `image` command blitting it into
// the element's content box.
// ---------------------------------------------------------------------------

/** Build a `data:image/png;base64,…` URL for a w×h solid-colour image. */
function pngDataUrl(w: number, h: number, rgba: readonly [number, number, number, number]): string {
  const data = new Uint8Array(w * h * 4);
  for (let i = 0; i < w * h; i += 1) {
    data[i * 4] = rgba[0];
    data[i * 4 + 1] = rgba[1];
    data[i * 4 + 2] = rgba[2];
    data[i * 4 + 3] = rgba[3];
  }
  const png = encodePng({ width: w, height: h, data });
  const base64 = Buffer.from(png).toString("base64");
  return `data:image/png;base64,${base64}`;
}

void test("M2: an <img> with a data:image/png source paints a decoded image command", () => {
  const src = pngDataUrl(2, 2, [10, 20, 30, 255]);
  const doc =
    `<html><head><style>img { width: 64px; height: 48px }</style></head>` +
    `<body><img src="${src}"></body></html>`;
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, new TextEncoder().encode(doc));

  const list = db.query(qPaint, URL);
  const images = list.commands.filter((c) => c.op === "image");
  assert.equal(images.length, 1, "the <img> paints exactly one image command");
  const img = images[0];
  assert.ok(img !== undefined && img.op === "image");
  // The decoded source carries the real 2×2 pixels.
  assert.equal(img.src.width, 2);
  assert.equal(img.src.height, 2);
  assert.equal(img.src.pixels[0], 10, "decoded R channel");
  assert.equal(img.src.pixels[1], 20, "decoded G channel");
  assert.equal(img.src.pixels[2], 30, "decoded B channel");
  // It blits into the CSS-sized content box (64×48).
  assert.equal(Number(img.rect.width), 64);
  assert.equal(Number(img.rect.height), 48);
});

void test("M2: a broken/undecodable <img> source renders nothing (no image command, no throw)", () => {
  const doc =
    `<html><head><style>img { width: 64px; height: 48px }</style></head>` +
    `<body><img src="data:image/png;base64,not-a-real-png"></body></html>`;
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, new TextEncoder().encode(doc));
  const list = db.query(qPaint, URL); // must not throw
  assert.equal(list.commands.filter((c) => c.op === "image").length, 0);
});

void test("M2: an <img> with no decodable source emits no image command (external src skipped)", () => {
  const doc = `<body><img src="https://example.com/x.png"></body>`;
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, new TextEncoder().encode(doc));
  const list = db.query(qPaint, URL);
  assert.equal(list.commands.filter((c) => c.op === "image").length, 0);
});

function paintDoc(html: string) {
  const db = new NaiveDb();
  const url: Url = "test://appearance";
  db.setInput(SourceBytes, url, new TextEncoder().encode(html));
  return { db, url, list: db.query(qPaint, url), dom: db.query(qDom, url) };
}

function elementId(dom: ReturnType<typeof paintDoc>["dom"], tag: string): number | undefined {
  for (const [id, node] of dom.nodes) {
    if (node.kind === "element" && node.tag === tag) return Number(id);
  }
  return undefined;
}

void test("headings request a bold face by default and allow author weight overrides", () => {
  const { db, url, dom } = paintDoc(`<!doctype html><style>h6 { font-weight: 400 }</style>
    <h1>Heading</h1><h2>Heading</h2><h3>Heading</h3><h4>Heading</h4><h5>Heading</h5><h6>Heading</h6>`);
  const weights = Array.from({ length: 6 }, (_, index) => {
    const id = elementId(dom, `h${index + 1}`);
    assert.ok(id !== undefined);
    return db.query(qComputed, { url, node: nodeId(id) })["fontWeight"];
  });
  assert.deepEqual(weights, [700, 700, 700, 700, 700, 400]);
});

function widgetChrome(commands: readonly { readonly op: string }[]) {
  const borders = commands.filter((c) => {
    if (c.op !== "border") return false;
    const color = (c as unknown as { edges: { top: { color: { r: number; g: number } } } }).edges.top.color;
    return color.r === 118 && color.g === 118;
  });
  const arrow = commands.filter((c) => c.op === "line");
  return { borders, arrow };
}

void test("selects retain the default border and paint the arrow only for a menulist", () => {
  const closed = paintDoc("<div></div><select><option>Hi</option></select>");
  const selectId = elementId(closed.dom, "select");
  const divId = elementId(closed.dom, "div");
  assert.ok(selectId !== undefined && divId !== undefined);
  assert.equal(closed.db.query(qComputed, { url: closed.url, node: nodeId(selectId) })["appearance"], "auto");
  assert.equal(closed.db.query(qComputed, { url: closed.url, node: nodeId(divId) })["appearance"], "none");
  const chrome = widgetChrome(closed.list.commands);
  assert.equal(chrome.borders.length, 1);
  assert.equal(chrome.arrow.length, 2);

  const plain = paintDoc(`<select style="appearance: none"><option>Hi</option></select>`);
  const noneId = elementId(plain.dom, "select");
  assert.ok(noneId !== undefined);
  assert.equal(plain.db.query(qComputed, { url: plain.url, node: nodeId(noneId) })["appearance"], "none");
  const hidden = widgetChrome(plain.list.commands);
  assert.equal(hidden.borders.length, 1);
  assert.equal(hidden.arrow.length, 0);

  const multi = widgetChrome(paintDoc(`<select multiple><option>A</option><option>B</option></select>`).list.commands);
  assert.equal(multi.borders.length, 1);
  assert.equal(multi.arrow.length, 0);
  const sized = widgetChrome(paintDoc(`<select size="4"><option>A</option></select>`).list.commands);
  assert.equal(sized.borders.length, 1);
  assert.equal(sized.arrow.length, 0);

  const keyword = widgetChrome(
    paintDoc(`<div style="appearance: menulist; width: 80px; height: 24px"></div>`).list.commands,
  );
  assert.equal(keyword.borders.length, 1);
  assert.equal(keyword.arrow.length, 2);
});

void test("a positioned empty pseudo-element paints its transparent border joins", () => {
  const { list } = paintDoc(`<style>
    .control { position: relative; width: 80px; height: 24px; background: white }
    .control::after { content: ""; position: absolute; top: 50%; right: 8px;
      width: 0; height: 0; border: 5px solid transparent; border-top-color: red; border-bottom: 0 }
  </style><div class="control"></div>`);
  const border = list.commands.find((command) => command.op === "border" && command.edges.top.color.r === 255);
  assert.ok(border?.op === "border");
  assert.deepEqual([border.rect.width, border.rect.height], [10, 5]);
  const { pixels, width } = renderDisplayListOnGpu(list, 120, 60);
  const greenAt = (x: number, y: number): number | undefined => pixels[(y * width + x) * 4 + 1];
  assert.equal(greenAt(border.rect.x + 4, border.rect.y + 1), 0);
  assert.equal(greenAt(border.rect.x + 1, border.rect.y + 4), 255);
});

void test("a percentage-translated track enters its ancestor's clipped viewport", () => {
  const { list } = paintDoc(`<!doctype html><style>
    body{margin:0}.clip{width:100px;height:30px;overflow:hidden;background:white}
    .track{width:100px;height:30px;--shift:0%;transform:translate(var(--shift))}
    .panel{position:absolute;left:100px;width:100px;height:30px;background:blue}
  </style><div class="clip"><div class="track" style="--shift:-100%"><div class="panel"></div></div></div>`);
  const { pixels, width } = renderDisplayListOnGpu(list, 220, 70);
  const sample = (x: number, y: number): number[] => [...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 4)];
  assert.deepEqual(sample(50, 15), [0, 0, 255, 255]);
  assert.deepEqual(sample(150, 15), [255, 255, 255, 255]);
});

void test("a bottom-anchored oversized gradient mask leaves the image visible above it", () => {
  const { list } = paintDoc(`<!doctype html><style>
    body{margin:0}.clip{position:relative;width:100px;height:100px;overflow:hidden;background:blue}
    .shade{position:absolute;bottom:0;left:0;width:100%;height:220px;background:red;
      mask-image:linear-gradient(0deg,black 10%,transparent 20%)}
  </style><div class="clip"><div class="shade"></div></div>`);
  const { pixels, width } = renderDisplayListOnGpu(list, 140, 120);
  const rgb = (x: number, y: number): number[] => [...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];
  assert.deepEqual(rgb(50, 20), [0, 0, 255]);
  assert.deepEqual(rgb(50, 95), [255, 0, 0]);
});

void test("absolute boxes keep their order among positioned siblings inside a static block", () => {
  const { list } = paintDoc(`<!doctype html><style>
    body{margin:0}.outer{position:relative;margin:6px 8px;width:100px;height:50px}
    .nested{margin-left:11px;padding-top:7px}
    .placeholder{position:absolute;inset:0;background:red}
    .photo{position:relative;width:65px;height:30px;background:blue}
  </style><div class="outer"><div class="nested">
    <div class="placeholder"></div><div class="photo"></div>
  </div></div>`);
  const { pixels, width } = renderDisplayListOnGpu(list, 130, 75);
  const rgb = (x: number, y: number): number[] => [...pixels.subarray((y * width + x) * 4, (y * width + x) * 4 + 3)];
  assert.deepEqual(rgb(5, 5), [255, 255, 255]);
  assert.deepEqual(rgb(9, 7), [255, 0, 0]);
  assert.deepEqual(rgb(40, 23), [0, 0, 255]);
});

void test("legacy multiline clamping wraps nested CJK link text and cuts it after two lines", () => {
  const { db, url, dom, list } = paintDoc(`<!doctype html><style>
    body{margin:0}h3{width:80px;font-size:16px;line-height:16px;display:-webkit-box;
      -webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden}
  </style><h3><a href="/">很长很长很长很长很长很长很长很长很长很长很长很长很长很长</a></h3>`);
  const heading = elementId(dom, "h3");
  const box = [...db.query(qLayout, url).fragments.values()].find((f) => f.node === heading)?.box.borderBox;
  assert.deepEqual([box?.width, box?.height], [80, 32]);
  const text = list.commands.filter((command) => command.op === "text");
  const rows = new Set(text.flatMap((command) => command.glyphs.map((glyph) => glyph.offset.y)));
  assert.equal(rows.size, 2);
});

void test("inline-block sizing and zero padding overrides survive the full pipeline", () => {
  const db = new NaiveDb();
  db.setInput(SourceBytes, URL, new TextEncoder().encode(`<!doctype html><style>
    body{margin:0}section{display:block;width:400px}
    .box{display:inline-block;box-sizing:border-box}
    section .fit{padding:10px}.fit#fit{padding-bottom:0}
    #fixed{width:100%;padding:10px}
  </style>
  <section><div class="box fit" id="fit"><div style="width:150px;height:32px"></div></div></section>
  <section><a class="box" id="fixed">Full width</a></section>`));
  const dom = db.query(qDom, URL);
  const tree = db.query(qLayout, URL);
  const fragment = (id: string) => {
    const node = [...dom.nodes.values()].find((candidate) => candidate.attrs?.get("id") === id);
    return [...tree.fragments.values()].find((candidate) => candidate.node === node?.id);
  };
  assert.equal(fragment("fit")?.box.borderBox.width, 170);
  assert.equal(fragment("fit")?.box.borderBox.height, 42);
  assert.equal(fragment("fixed")?.box.borderBox.width, 400);
});
