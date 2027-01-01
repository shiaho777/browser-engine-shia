/**
 * Ruby — RFC 0026. Under test:
 *
 *   1. Partition: children split by COMPUTED display (`ruby-text`,
 *      `ruby-text-container`, `ruby-base`, `none`) — `<rp>` parens never
 *      paint, `rb`/`rbc` unwrap, bare text is base content.
 *   2. Geometry: the ruby box shrink-wraps to max(base, widest annotation);
 *      the narrower run centres under `space-around`/`center` and flushes
 *      to the inline-start edge under `start`; annotations stack on the
 *      `ruby-position` side and grow the box's block extent.
 *   3. Atomic integration: `display:ruby` is inline-level — it packs into
 *      a line box between text runs and the LINE grows to fit it; the
 *      atomic baseline is the BASE run's baseline (`rubyBaselineOff`).
 *   4. Cascade plumbing: `rt { font-size: 50% }` resolves through the
 *      font-size percentage fix (`resolveFontSizeLength`); `ruby-position:
 *      under` drops the annotation below the base; inside `writing-mode:
 *      vertical-rl` the annotation transposes to the base's right side.
 *
 * Placeholder shaper: glyphId = code point, advance = fontSize/2.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  px,
  type DomTree,
  type Fragment,
  type FragmentTree,
  type NodeId,
} from "@browser-engine/ir";
import { parseHtml } from "@browser-engine/html-parser";
import { parseCss } from "@browser-engine/css-parser";
import { cascade } from "@browser-engine/cascade";
import { fragmentBorderBox, layout } from "@browser-engine/layout";
import { uaStylesheet } from "./stylesheets.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);

function lay(
  html: string,
  css = "",
  w = 400,
  h = 300,
): { dom: DomTree; tree: FragmentTree; styleOf: (n: NodeId) => ReturnType<typeof cascade> } {
  const dom: DomTree = parseHtml(enc(html));
  const sheets = [uaStylesheet(), ...(css !== "" ? [parseCss(enc(css))] : [])];
  const origins = sheets.map((_, index) => index === 0 ? "ua" as const : "author" as const);
  const styleOf = (n: NodeId) => cascade(dom, sheets, n, undefined, origins);
  return { dom, styleOf, tree: layout(dom, styleOf, { viewportWidth: px(w), viewportHeight: px(h) }) };
}

function nodeByTag(dom: DomTree, tag: string, nth = 0): NodeId {
  let seen = 0;
  for (const [id, n] of dom.nodes) {
    if (n.kind === "element" && n.tag === tag) {
      if (seen === nth) return id;
      seen += 1;
    }
  }
  throw new Error(`no <${tag}>#${nth}`);
}

/** The fragment for `node` — coords stay parent-space (marginBox-origin). */
function fragOf(tree: FragmentTree, node: NodeId): Fragment {
  for (const f of tree.fragments.values()) {
    if (f.node === node) return f;
  }
  throw new Error("no fragment");
}

/** Text carried by the fragment for `node`, or "" for a box. */
function textOf(tree: FragmentTree, node: NodeId): string {
  const f = fragOf(tree, node);
  return f.text === undefined
    ? ""
    : f.text.glyphs.map((g) => String.fromCodePoint(g.glyphId)).join("");
}

/** The text node ids in document order under `root`. */
function textNodes(dom: DomTree, root: NodeId): NodeId[] {
  const out: NodeId[] = [];
  const walk = (id: NodeId): void => {
    const n = dom.nodes.get(id);
    if (n === undefined) return;
    if (n.kind === "text" && (n.text ?? "").trim() !== "") out.push(id);
    for (const c of n.children) walk(c);
  };
  walk(root);
  return out;
}

void test("ruby: annotation sits above the base and the box shrink-wraps", () => {
  const { dom, tree } = lay(`<div><ruby id="r">漢<rt>かん</rt></ruby></div>`);
  const ruby = fragOf(tree, nodeByTag(dom, "ruby"));
  const rt = fragOf(tree, nodeByTag(dom, "rt"));
  const base = fragOf(tree, textNodes(dom, nodeByTag(dom, "ruby"))[0]!);
  assert.equal(Number(ruby.box.contentBox.width), 8); // 漢 = 16px*0.5
  assert.equal(Number(ruby.box.contentBox.height), 24); // 16 base + 8 annotation
  // Annotation at the top of the ruby box, base below it (children are
  // stored in the ruby's own margin-box space).
  assert.equal(Number(rt.box.contentBox.y), 0);
  assert.equal(Number(base.box.contentBox.y), 8);
  assert.equal(textOf(tree, nodeByTag(dom, "rt")), "かん");
});

void test("ruby: a wider annotation widens the box and centres the base", () => {
  const { dom, tree } = lay(`<div><ruby id="r">A<rt>longannotation</rt></ruby></div>`);
  const ruby = fragOf(tree, nodeByTag(dom, "ruby"));
  const base = fragOf(tree, textNodes(dom, nodeByTag(dom, "ruby"))[0]!);
  // rt = 14 glyphs × 8px × 0.5 = 56; base "A" = 8 → box takes the annotation's width.
  assert.equal(Number(ruby.box.contentBox.width), 56);
  assert.equal(Number(base.box.contentBox.x), (56 - 8) / 2);
});

void test("ruby: a long annotation overhangs adjacent text when enabled", () => {
  const html = '<p><span>前</span><ruby>漢<rt>注音注音注音</rt></ruby><span>後</span></p>';
  for (const [style, rubyWidth, annotationStart, trailingStart] of [
    ["", 20, 6, 28],
    ["ruby{ruby-overhang:none}", 24, 8, 32],
    ["rt{ruby-overhang:none}", 24, 8, 32],
  ] as const) {
    const { dom, tree } = lay(html, `body,p{margin:0}${style}`);
    const ruby = fragmentBorderBox(tree, nodeByTag(dom, "ruby"))!;
    const annotation = fragmentBorderBox(tree, nodeByTag(dom, "rt"))!;
    const trailing = fragmentBorderBox(tree, nodeByTag(dom, "span", 1))!;
    assert.deepEqual([ruby.x, ruby.width, annotation.x, annotation.width, trailing.x], [8, rubyWidth, annotationStart, 24, trailingStart]);
  }
});

void test("ruby: overhang contributes to line fitting and leaves actual line edges clear", () => {
  const html = '<p><span>前</span><ruby>漢<rt>注音注音注音</rt></ruby><span>後</span></p>';
  for (const [lineWidth, rubyWidth, trailingStart, wraps] of [[37, 20, 28, false], [35, 22, 0, true]] as const) {
    const { dom, tree } = lay(html, `body,p{margin:0}p{width:${lineWidth}px}`);
    const first = fragmentBorderBox(tree, nodeByTag(dom, "span"))!;
    const trailing = fragmentBorderBox(tree, nodeByTag(dom, "span", 1))!;
    assert.equal(fragmentBorderBox(tree, nodeByTag(dom, "ruby"))!.width, rubyWidth);
    assert.equal(trailing.x, trailingStart);
    assert.equal(trailing.y > first.y, wraps);
  }
});

void test("ruby: shrink-to-fit width includes the used overhang", () => {
  const html = '<p><span>前</span><ruby>漢<rt>注音注音注音</rt></ruby><span>後</span></p>';
  for (const [mode, width] of [["auto", 36], ["none", 40]] as const) {
    const { dom, tree } = lay(html, `body,p{margin:0}p{display:inline-block;ruby-overhang:${mode}}`);
    assert.equal(fragmentBorderBox(tree, nodeByTag(dom, "p"))!.width, width);
  }
});

void test("ruby: adjoining annotations do not overlap each other", () => {
  const { dom, tree } = lay('<p><span>前</span><ruby>漢<rt>注音注音注音</rt></ruby><ruby>字<rt>別注別注別注</rt></ruby><span>後</span></p>',
    'body,p{margin:0}');
  const first = fragmentBorderBox(tree, nodeByTag(dom, "rt"))!;
  const second = fragmentBorderBox(tree, nodeByTag(dom, "rt", 1))!;
  assert.equal(first.x, 6);
  assert.equal(second.x, 30);
  assert.equal(first.x + first.width, second.x);
});

void test("ruby: annotations on opposite sides of one narrow glyph share its available space", () => {
  const { dom, tree } = lay('<p><ruby>漢<rt>注音注音注音</rt></ruby><span>i</span><ruby>字<rt>別注別注別注</rt></ruby></p>',
    'body,p{margin:0}span{font-size:8px;letter-spacing:-3px}');
  const first = fragmentBorderBox(tree, nodeByTag(dom, "rt"))!;
  const second = fragmentBorderBox(tree, nodeByTag(dom, "rt", 1))!;
  const between = fragmentBorderBox(tree, nodeByTag(dom, "span"))!;
  assert.equal(between.width, 1);
  assert.equal(first.x + first.width, second.x);
  assert.equal(between.x + 0.5, second.x);
});

void test("ruby: vertical annotations overhang the physical inline axis", () => {
  const { dom, tree } = lay('<p><span>前</span><ruby>漢<rt>注音注音注音</rt></ruby><span>後</span></p>',
    'body,p{margin:0}p{writing-mode:vertical-rl;height:80px}');
  const ruby = fragmentBorderBox(tree, nodeByTag(dom, "ruby"))!;
  const annotation = fragmentBorderBox(tree, nodeByTag(dom, "rt"))!;
  const trailing = fragmentBorderBox(tree, nodeByTag(dom, "span", 1))!;
  assert.deepEqual([ruby.y, ruby.height, annotation.y, annotation.height, trailing.y], [8, 20, 6, 24, 28]);
});

void test("ruby: nested annotations form distinct levels above and below the same base", () => {
  const html = '<p><ruby id="outer"><ruby id="inner">漢<rt>內</rt></ruby><rt>外</rt></ruby></p>';
  for (const [placement, order] of [
    ["#outer,#inner{ruby-position:over}", ["外", "內", "漢"]],
    ["#outer{ruby-position:under}#inner{ruby-position:over}", ["內", "漢", "外"]],
    ["#outer,#inner{ruby-position:under}", ["漢", "內", "外"]],
  ] as const) {
    const { dom, tree } = lay(html, `body,p{margin:0}${placement}`);
    const inner = nodeByTag(dom, "ruby", 1);
    const [base] = textNodes(dom, inner);
    const nodes = [base!, nodeByTag(dom, "rt"), nodeByTag(dom, "rt", 1)];
    const levels = nodes.map((id) => ({ text: textOf(tree, id), box: fragmentBorderBox(tree, id)! }));
    levels.sort((a, b) => a.box.y - b.box.y);
    assert.deepEqual(levels.map(({ text }) => text), order);
    assert.ok(levels[0]!.box.y + levels[0]!.box.height <= levels[1]!.box.y);
    assert.ok(levels[1]!.box.y + levels[1]!.box.height <= levels[2]!.box.y);
  }
});

void test("ruby: a base wrapper keeps nested ruby and the text on either side", () => {
  const { dom, tree } = lay('<p><ruby><rb>甲<ruby>乙<rt>內</rt></ruby>丙</rb><rt>外外外</rt></ruby></p>', 'body,p{margin:0}');
  const rb = nodeByTag(dom, "rb");
  const innerRuby = nodeByTag(dom, "ruby", 1);
  const plainBase = textNodes(dom, rb).filter((id) => dom.nodes.get(id)?.parent === rb);
  assert.deepEqual(plainBase.map((id) => textOf(tree, id)), ["甲", "丙"]);
  assert.deepEqual([plainBase[0]!, innerRuby, plainBase[1]!].map((id) => fragmentBorderBox(tree, id)!.x), [0, 8, 16]);
  assert.equal(fragmentBorderBox(tree, rb)!.width, 24);
  assert.equal(textOf(tree, nodeByTag(dom, "rt")), "內");
  assert.equal(textOf(tree, nodeByTag(dom, "rt", 1)), "外外外");
});

void test("ruby: a ruby inside an annotation keeps its own annotation and inline neighbors", () => {
  const { dom, tree } = lay('<p><ruby>甲<rt>外<ruby>內<rt>小</rt></ruby>字</rt></ruby></p>', 'body,p{margin:0}');
  const outer = nodeByTag(dom, "rt");
  const inner = nodeByTag(dom, "rt", 1);
  assert.deepEqual(textNodes(dom, outer).map((id) => dom.nodes.get(id)?.text), ["外", "內", "小", "字"]);
  assert.equal(textOf(tree, inner), "小");
  const container = fragmentBorderBox(tree, outer)!;
  const annotation = fragmentBorderBox(tree, inner)!;
  assert.ok(annotation.x > container.x && annotation.x + annotation.width < container.x + container.width);
  assert.equal(annotation.y, container.y);
});

void test("ruby: three nested layers stay ordered across a vertical column", () => {
  const { dom, tree } = lay('<p><ruby><ruby><ruby>漢<rt>一</rt></ruby><rt>二</rt></ruby><rt>三</rt></ruby></p>',
    'body,p{margin:0}p{writing-mode:vertical-rl;height:100px}');
  const annotationBoxes = [0, 1, 2].map((nth) => fragmentBorderBox(tree, nodeByTag(dom, "rt", nth))!);
  assert.ok(annotationBoxes[0]!.x + annotationBoxes[0]!.width <= annotationBoxes[1]!.x);
  assert.ok(annotationBoxes[1]!.x + annotationBoxes[1]!.width <= annotationBoxes[2]!.x);
  assert.equal(new Set(annotationBoxes.map((box) => box.y)).size, 1);
});

void test("ruby: inter-character Bopomofo is an upright stack to the right of a horizontal base", () => {
  const html = '<p><ruby><rb>花</rb><rt><em>ㄏㄨㄚˇ</em></rt></ruby><span>後</span></p>';
  const { dom, tree, styleOf } = lay(html, 'body,p{margin:0}ruby{ruby-position:inter-character}rt{writing-mode:horizontal-tb;inline-size:20px}');
  const ruby = fragmentBorderBox(tree, nodeByTag(dom, "ruby"))!;
  const rt = nodeByTag(dom, "rt");
  const annotation = fragmentBorderBox(tree, rt)!;
  const text = textNodes(dom, rt)[0]!;
  assert.equal(styleOf(rt)["writingMode"], "vertical-rl");
  assert.equal(styleOf(nodeByTag(dom, "em"))["writingMode"], "vertical-rl");
  assert.equal(styleOf(rt)["height"], 20);
  assert.deepEqual([annotation.x - ruby.x, annotation.width, annotation.height], [8, 8, 20]);
  assert.equal(fragmentBorderBox(tree, nodeByTag(dom, "span"))!.x, ruby.x + ruby.width);
  const run = fragOf(tree, text).text!;
  assert.equal(run.advanceAxis, "y");
  assert.equal(run.glyphs.length, 4);
  assert.ok(run.glyphs.every((glyph) => glyph.rotate90 !== true));
  assert.ok(run.glyphs[2]!.y > run.glyphs[0]!.y);
});

void test("ruby: inter-character columns count toward width and stay with their respective bases", () => {
  const { dom, tree } = lay('<p><ruby><rb>花</rb><rb>火</rb><rt>ㄏㄨㄚ</rt><rt>ㄏㄨㄛ</rt></ruby><span>後</span></p>',
    'body,p{margin:0}ruby{ruby-position:inter-character}');
  const box = (id: NodeId) => fragmentBorderBox(tree, id)!;
  const bases = [0, 1].map((n) => box(textNodes(dom, nodeByTag(dom, "rb", n))[0]!));
  const annotations = [0, 1].map((n) => box(nodeByTag(dom, "rt", n)));
  assert.equal(annotations[0]!.x, bases[0]!.x + bases[0]!.width);
  assert.equal(annotations[1]!.x, bases[1]!.x + bases[1]!.width);
  assert.equal(annotations[0]!.x + annotations[0]!.width, bases[1]!.x);
  assert.equal(annotations[1]!.x + annotations[1]!.width, box(nodeByTag(dom, "span")).x);
  assert.equal(annotations[0]!.height, bases[0]!.height);
});

void test("ruby: a spanning side annotation follows the rightmost base, including RTL", () => {
  const html = '<p><ruby><rb>花</rb><rb>火</rb><rtc>ㄏㄨㄚ</rtc></ruby></p>';
  for (const direction of ["ltr", "rtl"]) {
    const { dom, tree } = lay(html, `body,p{margin:0}ruby{ruby-position:inter-character;direction:${direction}}`);
    const bases = [0, 1].map((n) => fragmentBorderBox(tree, textNodes(dom, nodeByTag(dom, "rb", n))[0]!)!);
    const annotation = fragmentBorderBox(tree, nodeByTag(dom, "rtc"))!;
    assert.equal(annotation.x, Math.max(...bases.map((base) => base.x + base.width)));
  }
});

void test("ruby: long side annotations align against the base center or start edge", () => {
  const html = '<p><ruby><rb>花</rb><rt>ㄏㄨㄚ</rt></ruby></p>';
  for (const [align, offset] of [["center", -4], ["start", 0]] as const) {
    const { dom, tree } = lay(html, `body,p{margin:0}ruby{ruby-position:inter-character}rt{font-size:16px;ruby-align:${align}}`);
    const base = fragmentBorderBox(tree, textNodes(dom, nodeByTag(dom, "rb"))[0]!)!;
    const annotation = fragmentBorderBox(tree, nodeByTag(dom, "rt"))!;
    assert.equal(annotation.height, 24);
    assert.equal(annotation.y - base.y, offset);
  }
});

void test("ruby: inter-character follows the over side in vertical writing", () => {
  const html = '<p lang="zh-TW"><ruby><rb>花</rb><rt>ㄏㄨㄚ</rt></ruby><span>後</span></p>';
  const { dom, tree, styleOf } = lay(html, 'body,p{margin:0}p{writing-mode:vertical-lr;height:80px}ruby{ruby-position:inter-character}');
  const base = fragmentBorderBox(tree, textNodes(dom, nodeByTag(dom, "rb"))[0]!)!;
  const rt = nodeByTag(dom, "rt");
  const annotation = fragmentBorderBox(tree, rt)!;
  assert.equal(styleOf(rt)["writingMode"], "vertical-lr");
  assert.equal(styleOf(rt).fontSize, 4.8);
  assert.ok(annotation.x + annotation.width <= base.x);
  assert.equal(fragmentBorderBox(tree, nodeByTag(dom, "span"))!.y, base.y + base.height);
});

void test("ruby: `ruby-align: start` flushes the narrower run to inline-start", () => {
  const { dom, tree } = lay(
    `<div><ruby id="r" style="ruby-align:start">A<rt>longannotation</rt></ruby></div>`,
  );
  const base = fragOf(tree, textNodes(dom, nodeByTag(dom, "ruby"))[0]!);
  assert.equal(Number(base.box.contentBox.x), 0);
});

void test("ruby: <rp> parens never paint", () => {
  const { dom, tree } = lay(`<div><ruby id="r">漢<rp>(</rp><rt>かん</rt><rp>)</rp></ruby></div>`);
  // No fragment may carry the paren text nodes.
  const rpNodes: NodeId[] = [];
  for (const [id, n] of dom.nodes) if (n.kind === "element" && n.tag === "rp") rpNodes.push(id);
  for (const f of tree.fragments.values()) {
    for (const rp of rpNodes) assert.notEqual(f.node, rp);
  }
  assert.equal(Number(fragOf(tree, nodeByTag(dom, "ruby")).box.contentBox.width), 8);
});

void test("ruby: `ruby-position: under` moves the annotation below the base", () => {
  const { dom, tree } = lay(
    `<div><ruby id="r"><rb>漢字</rb><rt style="ruby-position:under">かんじ</rt></ruby></div>`,
  );
  const rt = fragOf(tree, nodeByTag(dom, "rt"));
  const base = fragOf(tree, textNodes(dom, nodeByTag(dom, "rb"))[0]!);
  assert.equal(Number(base.box.contentBox.y), 0);
  assert.equal(Number(rt.box.contentBox.y), 16); // below the 16px base line
});

void test("ruby: <rb>/<rbc> unwrap into base content", () => {
  const { dom, tree } = lay(`<div><ruby id="r"><rbc><rb>漢</rb><rb>字</rb></rbc><rt>かんじ</rt></ruby></div>`);
  const ruby = fragOf(tree, nodeByTag(dom, "ruby"));
  // The single rt pairs with the FIRST unannotated base (漢): its segment is
  // max(8px base, 3×4px annotation) = 12; 字 keeps an 8px segment.
  assert.equal(Number(ruby.box.contentBox.width), 20);
});

void test("ruby: rb/rt pair per segment instead of stacking every annotation", () => {
  const { dom, tree } = lay(
    `<div><ruby id="r"><rb>漢</rb><rb>字</rb><rt>かん</rt><rt>じ</rt></ruby></div>`,
  );
  const ruby = fragOf(tree, nodeByTag(dom, "ruby"));
  assert.equal(Number(ruby.box.contentBox.width), 16); // 8 + 8 segments
  assert.equal(Number(ruby.box.contentBox.height), 24); // one 8px annotation row
  const rt0 = fragOf(tree, nodeByTag(dom, "rt", 0));
  const rt1 = fragOf(tree, nodeByTag(dom, "rt", 1));
  assert.equal(Number(rt0.box.contentBox.x), 0, "かん sits over 漢");
  assert.equal(Number(rt1.box.contentBox.x), 10, "じ is centred over the 8px 字 segment");
  assert.equal(Number(rt0.box.contentBox.y), 0, "both annotations share the top row");
  assert.equal(Number(rt1.box.contentBox.y), 0);
});

void test("ruby: implicit text+rt segments pair in order", () => {
  const { dom, tree } = lay(`<div><ruby id="r">漢<rt>かん</rt>字<rt>じ</rt></ruby></div>`);
  const ruby = fragOf(tree, nodeByTag(dom, "ruby"));
  assert.equal(Number(ruby.box.contentBox.width), 16);
  assert.equal(Number(ruby.box.contentBox.height), 24);
  const rt0 = fragOf(tree, nodeByTag(dom, "rt", 0));
  const rt1 = fragOf(tree, nodeByTag(dom, "rt", 1));
  assert.equal(Number(rt0.box.contentBox.x), 0);
  assert.equal(Number(rt1.box.contentBox.x), 10);
});

void test("ruby: <rtc> contributes stacked annotations", () => {
  const { dom, tree } = lay(
    `<div><ruby id="r"><rb>漢字</rb><rtc><rt>a1</rt><rt>a2</rt></rtc></ruby></div>`,
  );
  const ruby = fragOf(tree, nodeByTag(dom, "ruby"));
  assert.equal(Number(ruby.box.contentBox.height), 16 + 8 + 8); // base + two anns
  // Both rt fragments stack above the base, closest annotation adjacent.
  const rt0 = fragOf(tree, nodeByTag(dom, "rt", 0));
  const rt1 = fragOf(tree, nodeByTag(dom, "rt", 1));
  assert.equal(Number(rt0.box.contentBox.y), 8);
  assert.equal(Number(rt1.box.contentBox.y), 0);
});

void test("ruby: flows inline between text runs and the line grows to fit it", () => {
  const { dom, tree } = lay(`<div id="d">前<ruby id="r">漢<rt>かん</rt></ruby>後</div>`);
  const d = fragOf(tree, nodeByTag(dom, "div"));
  const ruby = fragOf(tree, nodeByTag(dom, "ruby"));
  // Ruby is the SECOND inline member: 前 ends at x=8.
  assert.equal(Number(ruby.box.marginBox.x), 8);
  // Its 24px margin box sits on a 24px-tall line — annotation included.
  assert.equal(Number(d.box.contentBox.height), 24);
  // And the following text continues on the same line (x=16), not wrapped.
  // (Index 3: the walk also descends into the ruby — 漢 and かん's text
  // nodes come between 前 and 後.)
  const after = fragOf(tree, textNodes(dom, nodeByTag(dom, "div"))[3]!);
  assert.equal(Number(after.box.contentBox.x), 16);
  assert.equal(Number(after.box.contentBox.y), Number(fragOf(tree, textNodes(dom, nodeByTag(dom, "div"))[0]!).box.contentBox.y));
});

void test("ruby: the atomic baseline is the BASE run's baseline", () => {
  const { dom, tree } = lay(`<div id="d">x<ruby id="r">漢<rt>かん</rt></ruby></div>`);
  const ruby = fragOf(tree, nodeByTag(dom, "ruby"));
  const textFrag = fragOf(tree, textNodes(dom, nodeByTag(dom, "div"))[0]!);
  // Baseline alignment puts the ruby's BASE baseline on the line baseline,
  // so its margin box pokes 8px (the annotation's height) above the text
  // run's top instead of hanging off the bottom margin edge.
  assert.equal(Number(ruby.box.marginBox.y), Number(textFrag.box.contentBox.y) - 8);
});

void test("ruby: annotation text uses its own computed style (font-size 50%)", () => {
  const { dom, tree, styleOf } = lay(`<div><ruby id="r" style="font-size:20px">漢<rt>かん</rt></ruby></div>`);
  const rtId = nodeByTag(dom, "rt");
  assert.equal(Number(styleOf(rtId).fontSize), 10);
  const rt = fragOf(tree, rtId);
  assert.equal(Number(rt.box.contentBox.height), 10); // line box = rt's own line-height × size
});

void test("ruby: nested inside vertical-rl the annotation lands on the right", () => {
  const { dom, tree } = lay(
    `<div id="v" style="writing-mode:vertical-rl"><ruby id="r">漢<rt>かん</rt></ruby></div>`,
  );
  const rt = fragOf(tree, nodeByTag(dom, "rt"));
  const base = fragOf(tree, textNodes(dom, nodeByTag(dom, "ruby"))[0]!);
  // After the v-rl transposition "over" the base = to its RIGHT.
  assert.ok(Number(rt.box.contentBox.x) > Number(base.box.contentBox.x));
  assert.equal(Number(rt.box.contentBox.y), Number(base.box.contentBox.y));
});

void test("ruby: stray <rt> outside a ruby renders as ordinary inline text", () => {
  const { dom, tree } = lay(`<div><rt>plain</rt></div>`);
  const f = fragOf(tree, nodeByTag(dom, "rt"));
  assert.ok(Number(f.box.contentBox.width) > 0);
});

void test("ruby: annotation-only ruby (no base) still shows its rt", () => {
  const { dom, tree } = lay(`<div><ruby id="r"><rt>かん</rt></ruby></div>`);
  assert.equal(textOf(tree, nodeByTag(dom, "rt")), "かん");
  assert.ok(Number(fragOf(tree, nodeByTag(dom, "ruby")).box.contentBox.width) > 0);
});

void test("cascade: font-size percentages resolve against the parent font size", () => {
  const { dom, styleOf } = lay(`<div style="font-size:20px"><b id="b" style="font-size:150%">x</b></div>`);
  assert.equal(Number(styleOf(nodeByTag(dom, "b")).fontSize), 30);
});

void test("ruby: `ruby-align: space-between` stretches the annotation across its segment", () => {
  const { dom, tree } = lay(
    `<div><ruby id="r" style="ruby-align:space-between"><rb>漢字</rb><rt>かん</rt></ruby></div>`,
  );
  const rt = fragOf(tree, nodeByTag(dom, "rt"));
  // Base 漢字 = 16px; rt かん = 8px. The two annotation glyphs spread to 0/8.
  assert.equal(Number(rt.box.contentBox.width), 16);
  const xs = rt.text!.glyphs.map((g) => Number(g.x));
  assert.deepEqual(xs, [0, 12]); // extra 8px sits between the two glyph boxes
});
