/**
 * Vertical writing modes — RFC 0025. Three layers under test:
 *
 *   1. Cascade-level logical→physical mapping: `margin-block-start`,
 *      `inline-size`, logical border/padding/inset resolve against the
 *      element's own `writing-mode` + `direction` and re-enter cascade order
 *      against colliding physical declarations.
 *   2. Layout transposition: a `writing-mode: vertical-*` subtree is laid out
 *      in a virtual horizontal space (inline↔x, block↔y) and re-mapped into
 *      physical fragment geometry — text columns stack block-wise, margins
 *      and nested modes included.
 *   3. Glyph orientation metadata: `text-orientation` (mixed/upright/
 *      sideways) sets `rotate90` on the glyphs that need it; perpendicular
 *      children keep their own writing-mode stamp so the outer pass does
 *      not re-rotate them.
 *
 * Glyph ids are source code points under the placeholder shaper (8px advance
 * at the default 16px font); fragment coords are stored relative to the
 * parent's margin-box origin, so the harness accumulates them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  px,
  type DomTree,
  type Fragment,
  type FragmentId,
  type FragmentTree,
  type NodeId,
  type Rect,
} from "@browser-engine/ir";
import { parseHtml } from "@browser-engine/html-parser";
import { parseCss } from "@browser-engine/css-parser";
import { cascade } from "@browser-engine/cascade";
import { layout, type TextShaper } from "@browser-engine/layout";
import { paint } from "@browser-engine/paint";
import { decodePng, encodePng } from "@browser-engine/test-harness";
import { renderHtmlToPng, renderUrlToPng } from "./render.js";
import { uaStylesheet } from "./stylesheets.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const cp = String.fromCodePoint;

/** parseHtml → cascade(UA + author) → layout for `html`. */
function lay(
  html: string,
  css = "",
  w = 400,
  h = 300,
  shaper?: TextShaper,
): { dom: DomTree; tree: FragmentTree; styleOf: (n: NodeId) => ReturnType<typeof cascade> } {
  const dom: DomTree = parseHtml(enc(html));
  const sheets = [uaStylesheet(), ...(css !== "" ? [parseCss(enc(css))] : [])];
  const styleOf = (n: NodeId) => cascade(dom, sheets, n);
  return {
    dom,
    styleOf,
    tree: layout(dom, styleOf, {
      viewportWidth: px(w),
      viewportHeight: px(h),
      ...(shaper === undefined ? {} : { shaper }),
    }),
  };
}

/** First element carrying `id="tag"`. */
function nodeByTag(dom: DomTree, tag: string): NodeId {
  for (const [id, n] of dom.nodes) {
    if (n.kind === "element" && n.attrs?.get("id") === tag) return id;
  }
  throw new Error(`no #${tag}`);
}

/** Absolute position of the fragment for `node` (margin-box-origin walk). */
function absFrag(tree: FragmentTree, node: NodeId): { f: Fragment; abs: Rect } | undefined {
  const q: { id: FragmentId; ox: number; oy: number }[] = [{ id: tree.root, ox: 0, oy: 0 }];
  while (q.length > 0) {
    const { id, ox, oy } = q.shift()!;
    const f = tree.fragments.get(id)!;
    if (f.node === node) {
      return {
        f,
        abs: {
          x: px(ox + Number(f.box.borderBox.x)),
          y: px(oy + Number(f.box.borderBox.y)),
          width: f.box.borderBox.width,
          height: f.box.borderBox.height,
        },
      };
    }
    for (const cid of f.children) {
      q.push({ id: cid, ox: ox + Number(f.box.marginBox.x), oy: oy + Number(f.box.marginBox.y) });
    }
  }
  return undefined;
}

function textFrag(tree: FragmentTree, dom: DomTree): Fragment | undefined {
  for (const f of tree.fragments.values()) {
    const n = dom.nodes.get(f.node);
    if (n?.kind === "text" && f.text !== undefined) return f;
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Cascade: logical → physical mapping
// ---------------------------------------------------------------------------

void test("logical margins map to physical edges in horizontal-tb", () => {
  const { dom, styleOf } = lay("<div id=a>x</div>", "#a{margin-block-start:20px;margin-inline-end:12px}");
  const s = styleOf(nodeByTag(dom, "a")) as unknown as Record<string, number>;
  assert.equal(s["marginTop"], 20);
  assert.equal(s["marginRight"], 12);
  assert.equal(s["marginBottom"], 0);
  assert.equal(s["marginLeft"], 0);
});

void test("logical margins follow direction:rtl inline axis", () => {
  const { dom, styleOf } = lay("<div id=a>x</div>", "#a{direction:rtl;margin-inline-start:30px}");
  const s = styleOf(nodeByTag(dom, "a")) as unknown as Record<string, number>;
  assert.equal(s["marginRight"], 30);
  assert.equal(s["marginLeft"], 0);
});

void test("logical margins map under vertical-rl (inline-start→top, block-start→right)", () => {
  const { dom, styleOf } = lay(
    "<div id=a>x</div>",
    "#a{writing-mode:vertical-rl;margin-inline-start:30px;margin-block-start:9px}",
  );
  const s = styleOf(nodeByTag(dom, "a")) as unknown as Record<string, number>;
  assert.equal(s["marginTop"], 30); // inline-start
  assert.equal(s["marginRight"], 9); // block-start
  assert.equal(s["marginLeft"], 0);
});

void test("logical box pairs resolve variables and calc before physical edge overrides", () => {
  const { dom, styleOf, tree } = lay(`<!doctype html><div id="card"><div id="tile"></div></div><div id="upright"></div>`, `
    :root { --spacing: .25rem }
    body { margin:0 }
    #card { width:100px; padding-inline:calc(var(--spacing) * 6); padding-right:0 }
    #tile { height:12px }
    #upright { writing-mode:vertical-rl; direction:rtl;
      margin-block:calc(var(--spacing) * 2) calc(var(--spacing) * 3);
      padding-inline:calc(var(--spacing) * 4) calc(var(--spacing) * 2);
      inset-inline:calc(var(--spacing) * 3) auto }
  `);
  const card = styleOf(nodeByTag(dom, "card"));
  assert.deepEqual([card["paddingLeft"], card["paddingRight"]], [24, 0]);
  assert.equal(absFrag(tree, nodeByTag(dom, "tile"))?.abs.x, 24);
  const upright = styleOf(nodeByTag(dom, "upright"));
  assert.deepEqual([upright["marginRight"], upright["marginLeft"]], [8, 12]);
  assert.deepEqual([upright["paddingBottom"], upright["paddingTop"]], [16, 8]);
  assert.deepEqual([upright["bottom"], upright["top"]], [12, "auto"]);
});

void test("logical auto margins center and honor physical overrides", () => {
  const { dom, styleOf, tree } = lay(`<!doctype html><main id="center"></main><aside id="pair"></aside>`, `
    body { margin:0 }
    #center { width:100px; height:10px; margin-inline-start:auto; margin-inline-end:auto }
    #pair { display:block; direction:rtl; width:100px; height:10px; margin-inline:auto; margin-right:20px }
  `);
  const center = nodeByTag(dom, "center");
  const pair = nodeByTag(dom, "pair");
  assert.deepEqual([styleOf(center)["marginLeft"], styleOf(center)["marginRight"]], ["auto", "auto"]);
  assert.equal(absFrag(tree, center)?.abs.x, 150);
  assert.deepEqual([styleOf(pair)["marginLeft"], styleOf(pair)["marginRight"]], ["auto", 20]);
  assert.equal(absFrag(tree, pair)?.abs.x, 280);
});

void test("logical sizing maps inline-size/block-size to physical axes", () => {
  const { dom, styleOf } = lay(
    "<div id=a>x</div>",
    "#a{writing-mode:vertical-rl;inline-size:100px;block-size:50px}",
  );
  const s = styleOf(nodeByTag(dom, "a")) as unknown as Record<string, number>;
  assert.equal(s["height"], 100); // inline extent is physical height
  assert.equal(s["width"], 50); // block extent is physical width
  const h = lay("<div id=a>x</div>", "#a{inline-size:100px;block-size:50px}");
  const hs = h.styleOf(nodeByTag(h.dom, "a")) as unknown as Record<string, number>;
  assert.equal(hs["width"], 100);
  assert.equal(hs["height"], 50);
});

void test("mapped logical declarations re-enter cascade order vs physical", () => {
  // Later physical declaration beats the earlier logical one for the same slot.
  const a = lay(
    "<div id=a>x</div>",
    "#a{writing-mode:vertical-rl;margin-inline-start:30px;margin-top:9px}",
  );
  const sa = a.styleOf(nodeByTag(a.dom, "a")) as unknown as Record<string, number>;
  assert.equal(sa["marginTop"], 9);
  // Reversed order: the logical declaration wins its physical slot.
  const b = lay(
    "<div id=a>x</div>",
    "#a{writing-mode:vertical-rl;margin-top:9px;margin-inline-start:30px}",
  );
  const sb = b.styleOf(nodeByTag(b.dom, "a")) as unknown as Record<string, number>;
  assert.equal(sb["marginTop"], 30);
});

void test("logical padding/border widths map in vertical-lr", () => {
  const { dom, styleOf } = lay(
    "<div id=a>x</div>",
    "#a{writing-mode:vertical-lr;padding-block-start:7px;border-inline-start-width:3px}",
  );
  const s = styleOf(nodeByTag(dom, "a")) as unknown as Record<string, number>;
  // vertical-lr: block-start = left, inline-start (ltr) = top
  assert.equal(s["paddingLeft"], 7);
  assert.equal(s["borderTopWidth"], 3);
});

void test("margin-block/margin-inline shorthands expand then map", () => {
  const { dom, styleOf } = lay(
    "<div id=a>x</div>",
    "#a{writing-mode:vertical-rl;margin-block:4px 6px;margin-inline:10px}",
  );
  const s = styleOf(nodeByTag(dom, "a")) as unknown as Record<string, number>;
  // v-rl: block-start→right, block-end→left, inline-*→top/bottom
  assert.equal(s["marginRight"], 4);
  assert.equal(s["marginLeft"], 6);
  assert.equal(s["marginTop"], 10);
  assert.equal(s["marginBottom"], 10);
});

// ---------------------------------------------------------------------------
// Layout: transposed geometry
// ---------------------------------------------------------------------------

void test("vertical-rl text stacks glyphs down, columns right→left", () => {
  // 8 ideographs at 8px each; inline extent (physical height) 40 → 5 per column.
  const { dom, tree } = lay(
    "<div id=v>中中中中中中中中</div>",
    "#v{writing-mode:vertical-rl;height:40px}",
  );
  const t = textFrag(tree, dom)!;
  assert.equal(t.text!.writingMode, "vertical-rl");
  assert.equal(t.text!.advanceAxis, "y");
  const pts = t.text!.glyphs.map((g) => ({ x: Number(g.x), y: Number(g.y) }));
  // First column: glyphs advance downward.
  assert.deepEqual(pts.slice(0, 3).map((p) => [p.x, p.y]), [[16, 0], [16, 8], [16, 16]]);
  // Second column wraps to a column LEFT of the first (rl block direction).
  assert.equal(pts[5]!.x, 0);
  assert.equal(pts[5]!.y, 0);
});

void test("vertical-lr columns stack left→right", () => {
  const { dom, tree } = lay(
    "<div id=v>中中中中中中中中</div>",
    "#v{writing-mode:vertical-lr;height:40px}",
  );
  const t = textFrag(tree, dom)!;
  const pts = t.text!.glyphs.map((g) => ({ x: Number(g.x), y: Number(g.y) }));
  assert.equal(pts[0]!.x, 0);
  assert.equal(pts[5]!.x, 16); // next column to the right
});

void test("writing-mode is inherited into descendants", () => {
  const { dom, tree } = lay(
    "<div id=v><p>中中中</p></div>",
    "#v{writing-mode:vertical-rl;height:80px}",
  );
  const t = textFrag(tree, dom)!;
  assert.equal(t.text!.writingMode, "vertical-rl");
  assert.equal(t.text!.advanceAxis, "y");
});

void test("block progression: later block children move left in vertical-rl", () => {
  const { dom, tree } = lay(
    "<div id=v><p id=a>中</p><p id=b>中</p></div>",
    "#v{writing-mode:vertical-rl;height:80px}p{margin:0}",
  );
  const a = absFrag(tree, nodeByTag(dom, "a"))!;
  const b = absFrag(tree, nodeByTag(dom, "b"))!;
  // First block child's border box sits further RIGHT than the second.
  assert.ok(
    Number(a.abs.x) > Number(b.abs.x),
    `a.x=${Number(a.abs.x)} should exceed b.x=${Number(b.abs.x)}`,
  );
});

void test("inline direction rtl in vertical-rl starts text at the bottom", () => {
  const ltr = lay(
    "<div id=v>中a</div>",
    "#v{writing-mode:vertical-rl;height:80px}",
  );
  const rtl = lay(
    "<div id=v>中a</div>",
    "#v{writing-mode:vertical-rl;direction:rtl;height:80px}",
  );
  const ltrT = textFrag(ltr.tree, ltr.dom)!.text!.glyphs;
  const rtlT = textFrag(rtl.tree, rtl.dom)!.text!.glyphs;
  // rtl: the first glyph's inline offset maps to the far (bottom) edge.
  assert.ok(Number(rtlT[0]!.y) > Number(ltrT[0]!.y));
});

void test("physical box edges transpose: margin + padding land on mapped edges", () => {
  const { dom, tree } = lay(
    "<div id=v>x</div>",
    "#v{writing-mode:vertical-rl;padding-block-start:10px;margin-inline-start:20px}",
  );
  const d = absFrag(tree, nodeByTag(dom, "v"))!;
  // margin-inline-start → physical margin-top 20: the margin box top sits 20
  // above the border box top.
  const marginTop = Number(d.f.box.borderBox.y) - Number(d.f.box.marginBox.y);
  assert.equal(marginTop, 20);
  // padding-block-start → physical padding-right 10: the content box is 10
  // inside the border box on the RIGHT edge (v-rl block-start = right).
  const bbRight = Number(d.f.box.borderBox.x) + Number(d.f.box.borderBox.width);
  const cbRight = Number(d.f.box.contentBox.x) + Number(d.f.box.contentBox.width);
  assert.equal(bbRight - cbRight, 10);
  assert.equal(Number(d.f.box.contentBox.x) - Number(d.f.box.borderBox.x), 0);
});

void test("perpendicular child: horizontal-tb inside vertical-rl stays horizontal", () => {
  const { dom, tree } = lay(
    "<div id=v><p id=h>ab</p></div>",
    "#v{writing-mode:vertical-rl;height:80px}#h{writing-mode:horizontal-tb}",
  );
  const t = textFrag(tree, dom)!;
  assert.equal(t.text!.writingMode, "horizontal-tb");
  assert.equal(t.text!.advanceAxis, "x");
  // Glyphs advance horizontally and carry no rotation flags.
  const pts = t.text!.glyphs;
  assert.equal(Number(pts[0]!.y), Number(pts[1]!.y));
  assert.ok(Number(pts[1]!.x) > Number(pts[0]!.x));
  assert.ok(pts.every((g) => g.rotate90 !== true));
});

void test("orthogonal blocks shrink to their content in either writing axis", () => {
  const { dom, tree } = lay(
    '<section><div class="v" id="vertical"><div class="size"></div></div></section>' +
      '<section class="v"><div class="h" id="horizontal"><div class="size"></div></div></section>',
    'section{width:160px;height:250px}.v{writing-mode:vertical-rl}.h{writing-mode:horizontal-tb}' +
      '.size{inline-size:48px;block-size:17px}',
  );
  for (const [id, width, height] of [["vertical", 17, 48], ["horizontal", 48, 17]] as const) {
    const { abs } = absFrag(tree, nodeByTag(dom, id))!;
    assert.deepEqual([abs.width, abs.height], [width, height]);
  }
});

void test("orthogonal fitting honors the parent maximum and nearest scrollport", () => {
  const pieces = '<span></span><span></span><span></span>';
  const { dom, tree } = lay(
    `<section><div><div id="parent-limit">${pieces}</div></div></section>` +
      `<section class="scroll"><div><div id="scroll-limit">${pieces}</div></div></section>`,
    'section{width:160px}.scroll{height:85px;overflow:auto}' +
      'section>div{max-height:100px}section>div>div{writing-mode:vertical-rl;font-size:0}' +
      'span{display:inline-block;width:12px;height:44px}',
  );
  const first = absFrag(tree, nodeByTag(dom, "parent-limit"))!.abs;
  const second = absFrag(tree, nodeByTag(dom, "scroll-limit"))!.abs;
  assert.deepEqual([first.width, first.height], [24, 100]);
  assert.deepEqual([second.width, second.height], [36, 85]);
});

void test("only definite parent sizes resolve an orthogonal percentage size", () => {
  const { dom, tree } = lay(
    '<section><div id="indefinite"><div></div></div></section>' +
      '<section class="fixed"><div id="definite"><div></div></div></section>',
    'section{width:160px;max-height:70px}.fixed{height:250px;max-height:none}' +
      'section>div{writing-mode:vertical-rl;height:50%}section>div>div{width:17px;height:48px}',
  );
  assert.equal(absFrag(tree, nodeByTag(dom, "indefinite"))!.abs.height, 48);
  assert.equal(absFrag(tree, nodeByTag(dom, "definite"))!.abs.height, 125);
});

void test("orthogonal root percentage spacing uses the parent inline axis", () => {
  const { dom, tree } = lay(
    '<section><div id="vertical"><div></div></div></section>' +
      '<section class="vertical"><div id="horizontal"><div></div></div></section>',
    'section{width:160px;height:250px;border:1px solid}.vertical,#vertical{writing-mode:vertical-rl}' +
      '#horizontal{writing-mode:horizontal-tb}section>div{padding:10%;margin:5%}' +
      'section>div>div{inline-size:48px;block-size:17px}',
  );
  for (const [id, pad, margin] of [["vertical", 16, 8], ["horizontal", 25, 12.5]] as const) {
    const { box } = absFrag(tree, nodeByTag(dom, id))!.f;
    assert.deepEqual([box.borderBox.width - box.contentBox.width, box.borderBox.height - box.contentBox.height], [pad * 2, pad * 2]);
    assert.deepEqual([box.marginBox.width - box.borderBox.width, box.marginBox.height - box.borderBox.height], [margin * 2, margin * 2]);
  }
});

void test("an inline orthogonal child has an independent layout and intrinsic contribution", () => {
  const { dom, tree } = lay(
    '<div id="parent"><span id="orthogonal">abcd</span></div>',
    '#parent{display:inline-block}#orthogonal{writing-mode:vertical-rl;line-height:1.25}',
  );
  const parent = absFrag(tree, nodeByTag(dom, "parent"))!.abs;
  const orthogonal = absFrag(tree, nodeByTag(dom, "orthogonal"))!.abs;
  assert.deepEqual([parent.width, orthogonal.width, orthogonal.height], [20, 20, 32]);
  assert.equal(textFrag(tree, dom)?.text?.writingMode, "vertical-rl");
});

void test("orthogonal flow roots honor flex sizing and opposing absolute insets", () => {
  const { dom, tree } = lay(
    '<aside><div id="item"><div></div></div></aside>' +
      '<article id="container"><div id="positioned">abcd</div></article>',
    'aside{display:flex;width:100px;height:85px}#item{writing-mode:vertical-rl;flex:1 1 0}' +
      '#item>div{width:17px;height:48px}article{position:relative;width:100px;height:90px}' +
      '#positioned{writing-mode:vertical-rl;position:absolute;inset:10px 15px 15px 5px;padding:3px}',
  );
  const item = absFrag(tree, nodeByTag(dom, "item"))!.abs;
  const container = absFrag(tree, nodeByTag(dom, "container"))!.abs;
  const positioned = absFrag(tree, nodeByTag(dom, "positioned"))!.abs;
  assert.deepEqual([item.width, item.height], [100, 85]);
  assert.deepEqual([positioned.x - container.x, positioned.y - container.y, positioned.width, positioned.height], [5, 10, 80, 65]);
  assert.equal(textFrag(tree, dom)?.text?.writingMode, "vertical-rl");
});

void test("viewport positioned boxes use physical insets when the root is vertical", () => {
  const cases = [
    { writingMode: "vertical-lr", inset: "left:7px", expected: [14, 10, 35, 25] },
    { writingMode: "vertical-rl", inset: "right:7px", expected: [351, 10, 35, 25] },
  ];
  for (const { writingMode, inset, expected } of cases) {
    const { dom, tree } = lay(
      '<div id="absolute"></div><div id="fixed"></div>',
      `html{writing-mode:${writingMode}}#absolute,#fixed{${inset};top:5px;margin:5px 7px;` +
        'border:solid;border-width:5px 7px;padding:5px 7px;height:5px;width:7px}' +
        '#absolute{position:absolute}#fixed{position:fixed}',
    );
    for (const id of ["absolute", "fixed"]) {
      const { x, y, width, height } = absFrag(tree, nodeByTag(dom, id))!.abs;
      assert.deepEqual([x, y, width, height], expected, `${writingMode} ${id}`);
    }
  }
});

void test("viewport static positioning uses the parent block start in vertical flow", () => {
  const { dom, tree } = lay(
    '<div id="target"></div><div id="spacer"></div>',
    'html{writing-mode:vertical-rl}#target{position:absolute;width:25px;height:100px}' +
      '#spacer{width:800px;height:200px}',
  );
  const spacer = absFrag(tree, nodeByTag(dom, "spacer"))!.abs;
  const target = absFrag(tree, nodeByTag(dom, "target"))!.abs;
  assert.deepEqual([spacer.x, spacer.y, spacer.width, spacer.height], [-408, 8, 800, 200]);
  assert.deepEqual([target.x, target.y, target.width, target.height], [367, 8, 25, 100]);
});

void test("vertical writing preserves replaced physical sizes and aspect ratios", () => {
  const { dom, tree } = lay(
    '<article><canvas id="default"></canvas><canvas id="natural" width="40" height="20"></canvas>' +
      '<canvas id="one-attribute" width="25"></canvas><canvas id="zero" width="0" height="13"></canvas>' +
      '<canvas id="width" width="40" height="20"></canvas><canvas id="inline" width="40" height="20"></canvas>' +
      '<canvas id="max" width="40" height="20"></canvas><canvas id="preferred" width="40" height="20"></canvas>' +
      '<canvas id="auto-ratio" width="40" height="20"></canvas><iframe id="frame"></iframe></article>' +
      '<aside><canvas id="orthogonal" width="40" height="20"></canvas></aside>',
    'article{writing-mode:sideways-lr;width:800px;height:12px}canvas,iframe{display:block;border:0}' +
      '#width{width:60px}#inline{inline-size:30px}#max{max-width:24px}' +
      '#preferred{height:30px;aspect-ratio:1/1}#auto-ratio{height:30px;aspect-ratio:auto 1/1}' +
      '#orthogonal{writing-mode:vertical-rl;height:50%}',
  );
  const sizes = {
    default: [300, 150], natural: [40, 20], "one-attribute": [25, 150], zero: [0, 13],
    width: [60, 30], inline: [60, 30], max: [24, 12], preferred: [30, 30],
    "auto-ratio": [60, 30], frame: [300, 150], orthogonal: [40, 20],
  };
  for (const [id, size] of Object.entries(sizes)) {
    const { abs } = absFrag(tree, nodeByTag(dom, id))!;
    assert.deepEqual([abs.width, abs.height], size, id);
  }
});

void test("a decoded image stays upright in final pixels through vertical flow", async () => {
  const data = Uint8Array.of(
    255, 0, 0, 255, 0, 255, 0, 255, 255, 0, 255, 255,
    0, 0, 255, 255, 255, 255, 0, 255, 0, 255, 255, 255,
  );
  const image = encodePng({ width: 3, height: 2, data });
  const doc = (src: string): Uint8Array => enc('<style>html,body{margin:0}' +
    'main{writing-mode:vertical-rl;width:10px;height:10px}img{display:block}</style>' +
    `<main><img src="${src}"></main>`);
  const sync = renderHtmlToPng(doc(`data:image/png;base64,${Buffer.from(image).toString("base64")}`));
  const fetched = await renderUrlToPng("https://vertical-replaced.test/", (url) =>
    Promise.resolve(url.endsWith("picture.png") ? image : doc("picture.png")));
  for (const { png } of [sync, fetched]) {
    const rendered = decodePng(png);
    for (let y = 0; y < 2; y += 1) {
      const offset = (y * rendered.width + 7) * 4;
      assert.deepEqual(rendered.data.slice(offset, offset + 12), data.slice(y * 12, (y + 1) * 12));
    }
  }
});

void test("nested vertical-lr inside vertical-rl keeps its own mode", () => {
  const { dom, tree } = lay(
    "<div id=v><p id=h>中中中中中中</p></div>",
    "#v{writing-mode:vertical-rl;height:80px}#h{writing-mode:vertical-lr}",
  );
  const t = textFrag(tree, dom)!;
  assert.equal(t.text!.writingMode, "vertical-lr");
  const h = absFrag(tree, nodeByTag(dom, "h"))!;
  // The child is the first block child of a v-rl parent: its margin box hugs
  // the parent's content RIGHT edge.
  const div = absFrag(tree, nodeByTag(dom, "v"))!;
  const hMbRight = Number(h.abs.x) - (Number(h.f.box.borderBox.x) - Number(h.f.box.marginBox.x)) + Number(h.f.box.marginBox.width);
  const divContentRight = Number(div.abs.x) + Number(div.abs.width);
  assert.equal(hMbRight, divContentRight);
});

void test("text-orientation mixed rotates latin but keeps CJK upright", () => {
  const { dom, tree } = lay(
    "<div id=v>中ab文</div>",
    "#v{writing-mode:vertical-rl;height:80px}",
  );
  const gs = textFrag(tree, dom)!.text!.glyphs;
  assert.equal(cp(gs[0]!.glyphId), "中");
  assert.ok(gs[0]!.rotate90 !== true); // CJK upright
  assert.equal(gs[1]!.rotate90, true); // 'a' rotates
  assert.equal(gs[2]!.rotate90, true); // 'b' rotates
  assert.ok(gs[3]!.rotate90 !== true); // 文 upright
});

void test("text-orientation upright keeps everything upright", () => {
  const { dom, tree } = lay(
    "<div id=v>中a</div>",
    "#v{writing-mode:vertical-rl;text-orientation:upright;height:80px}",
  );
  const gs = textFrag(tree, dom)!.text!.glyphs;
  assert.ok(gs.every((g) => g.rotate90 !== true));
});

void test("text-orientation sideways rotates everything", () => {
  const { dom, tree } = lay(
    "<div id=v>中a</div>",
    "#v{writing-mode:vertical-rl;text-orientation:sideways;height:80px}",
  );
  const gs = textFrag(tree, dom)!.text!.glyphs;
  assert.ok(gs.every((g) => g.rotate90 === true));
});

void test("sideways-rl implies sideways orientation for all glyphs", () => {
  const { dom, tree } = lay(
    "<div id=v>中a</div>",
    "#v{writing-mode:sideways-rl;height:80px}",
  );
  const gs = textFrag(tree, dom)!.text!.glyphs;
  assert.ok(gs.every((g) => g.rotate90 === true));
});

void test("mixed vertical text measures upright glyphs before wrapping and paints sideways glyphs rotated", () => {
  const calls: [string, string | undefined][] = [];
  const shaper: TextShaper = {
    shapeLine(text, font) {
      calls.push([text, font.vertical]);
      const advance = px(font.vertical === undefined ? 8 : 24);
      const glyphs = Array.from(text, (char, index) => ({
        glyphId: char === "A" ? 0x6f22 : char === "「" ? 2 : 1,
        faceIndex: 0,
        cluster: index,
        xOffset: px(0),
        yOffset: px(0),
        advance,
        ...(font.vertical === undefined ? {} : { verticalOrigin: { x: px(1), y: px(18) } }),
      }));
      return { advance: px(glyphs.length * advance), glyphs };
    },
  };
  const { dom, tree, styleOf } = lay("<div id=v>漢A「</div>", "#v{writing-mode:vertical-rl;height:40px}", 400, 300, shaper);
  const glyphs = textFrag(tree, dom)!.text!.glyphs;
  assert.ok(calls.some(([text, mode]) => text === "漢" && mode === "standard"));
  assert.ok(calls.some(([text, mode]) => text === "「" && mode === "alternate"));
  assert.deepEqual(glyphs.map(({ advance, rotate90, atBaseline }) => [advance, rotate90, atBaseline]),
    [[24, undefined, true], [8, true, undefined], [24, undefined, true]]);
  assert.ok(glyphs[2]!.x < glyphs[0]!.x);

  const commands = paint(tree, styleOf).commands.filter((command) => command.op === "text");
  assert.equal(commands.find((command) => command.glyphs.some(({ glyphId }) => glyphId === 1))?.ascentEm, 0);
  assert.equal(commands.flatMap(({ glyphs }) => glyphs).find(({ glyphId }) => glyphId === 0x6f22)?.rotation, 90);
});

void test("the sideways-lr paint rotation is counterclockwise", () => {
  const { tree, styleOf } = lay("<div id=v>A</div>", "#v{writing-mode:sideways-lr;height:80px}");
  const text = paint(tree, styleOf).commands.find((command) => command.op === "text" && command.glyphs.length > 0);
  assert.ok(text?.op === "text");
  assert.equal(text.glyphs[0]?.rotation, -90);
});

void test("horizontal-tb output is byte-identical (regression)", () => {
  const plain = lay("<div id=d>a b c</div><p>x</p>");
  const t = textFrag(plain.tree, plain.dom)!;
  assert.equal(t.text!.writingMode, undefined);
  assert.equal(t.text!.advanceAxis, undefined);
  const div = absFrag(plain.tree, nodeByTag(plain.dom, "d"))!;
  assert.equal(Number(div.abs.x), 8);
  assert.equal(Number(div.abs.y), 8);
});
