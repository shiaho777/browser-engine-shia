/**
 * Tests for the M3.2 scripting bridge: REAL JavaScript (executed by V8 via
 * `node:vm`) mutates the DOM, and the fine-grained session re-renders to reflect
 * it. This is the interactive loop end-to-end: script → DOM mutation →
 * incremental re-render.
 *
 * Built by `tsc` then run with: `node --test packages/cli/dist/*.test.js`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { PaintCmd } from "@browser-engine/ir";

import { retainedFragmentIndex } from "@browser-engine/layout";
import { FineSession } from "./fine.js";
import { buildDocumentApi, runScript } from "./script.js";
import { pipelineFaceTable } from "./fonts.js";

const styled =
  "<html><head><style>.box { width: 10px; height: 10px; background-color: red }" +
  " .hot { background-color: blue }</style></head>" +
  '<body><div id="a" class="box">hi</div></body></html>';

function rectFills(list: { commands: readonly PaintCmd[] }): { r: number; g: number; b: number }[] {
  return list.commands
    .filter((c): c is Extract<PaintCmd, { op: "rect" }> => c.op === "rect")
    .map((c) => ({ r: c.fill.r, g: c.fill.g, b: c.fill.b }));
}

void test("ordinary HTML elements allow expando fields while controls keep reflected values", () => {
  const session = new FineSession('<!doctype html><section><span>example</span></section><input><canvas></canvas>');
  const { document, disposeDocumentResources } = buildDocumentApi(session);
  try {
    const doc = document as { querySelector(tag: string): Record<string, unknown> };
    const section = doc.querySelector("section");
    const span = doc.querySelector("span");
    assert.equal("width" in section, false);
    assert.equal("value" in span, false);
    section["width"] = 42;
    span["value"] = "field";
    assert.equal(doc.querySelector("section")["width"], 42);
    assert.equal(doc.querySelector("span")["value"], "field");
    const input = doc.querySelector("input");
    input["value"] = 13;
    assert.equal(input["value"], "13");
    assert.equal(doc.querySelector("canvas")["width"], 300);
  } finally {
    disposeDocumentResources();
  }
});

void test("synchronous geometry uses the presented fragment tree until layout changes", () => {
  const session = new FineSession(`<!doctype html><div id="box" style="width:40px;height:20px;color:red"></div>`);
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const tree = session.layoutSnapshot(viewport);
  const styles = new Map([...session.dom.nodes.keys()].map(id =>
    [id, session.layoutSnapshotStyle(tree, id) ?? session.computed(id)] as const));
  session.publishTextLayout(tree, viewport, id => styles.get(id)!);
  const layout = session.layoutSnapshot.bind(session);
  let layouts = 0;
  session.layoutSnapshot = (...parameters) => {
    layouts += 1;
    return layout(...parameters);
  };
  const { document, globals } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const box = (document as { getElementById(id: string): { offsetWidth: number; style: { width: string; color: string } } }).getElementById("box");
  const computed = session.computed.bind(session);
  let cascades = 0;
  session.computed = id => {
    cascades += 1;
    return computed(id);
  };
  const style = (globals["getComputedStyle"] as (element: object) => { color: string })(box);
  assert.equal(style.color, "rgb(255, 0, 0)");
  assert.equal(cascades, 0);
  assert.equal(box.offsetWidth, 40);
  assert.equal(layouts, 0);
  const uiEpoch = session.uiEpoch;
  session.setUiState({ hover: undefined });
  assert.equal(session.uiEpoch, uiEpoch);
  assert.equal(box.offsetWidth, 40);
  assert.equal(layouts, 0);
  box.style.width = "92px";
  assert.equal(box.offsetWidth, 92);
  assert.equal(box.offsetWidth, 92);
  assert.equal(layouts, 1);
  box.style.color = "blue";
  assert.equal(style.color, "rgb(0, 0, 255)");
  assert.equal(cascades, 1);
});

void test("synchronous geometry drops presented boxes after a live control edit", () => {
  const session = new FineSession(`<!doctype html><style>
    #box { width: 40px; height: 20px }
    #toggle:checked + #box { width: 92px }
    </style><input id="toggle" type="checkbox"><div id="box"></div>`);
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const initial = session.layoutSnapshot(viewport);
  const styles = new Map([...session.dom.nodes.keys()].map(id =>
    [id, session.layoutSnapshotStyle(initial, id) ?? session.computed(id)] as const));
  session.publishTextLayout(initial, viewport, id => styles.get(id)!);
  const { document, globals } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const doc = document as { getElementById(id: string): { checked: boolean; offsetWidth: number } };
  const toggle = doc.getElementById("toggle");
  const box = doc.getElementById("box");
  const style = (globals["getComputedStyle"] as (element: object) => { width: string })(box);
  assert.equal(box.offsetWidth, 40);
  toggle.checked = true;
  assert.equal(box.offsetWidth, 92);
  assert.equal(style.width, "92px");
  toggle.checked = false;
  assert.equal(box.offsetWidth, 40);
  assert.equal(style.width, "40px");
});

void test("opacity sampling preserves synchronous geometry while CSSOM and layout changes remain current", () => {
  const session = new FineSession('<!doctype html><div id="box" style="width:40px;height:20px"><span>Text</span></div>');
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const { document, globals, disposeDocumentResources } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const tree = session.layoutSnapshot({ ...viewport, textRangeGeometry: true });
  session.publishTextLayout(tree, viewport, id => session.layoutSnapshotStyle(tree, id) ?? session.computed(id));
  const layout = session.layoutSnapshot.bind(session);
  let layouts = 0;
  session.layoutSnapshot = (...parameters) => {
    layouts++;
    return layout(...parameters);
  };
  const box = (document as { getElementById(id: string): {
    offsetWidth: number;
    animate(frames: { opacity: number[] }, duration: number): { pause(): void; currentTime: number };
    style: { width: string };
  } }).getElementById("box");
  const computed = globals["getComputedStyle"] as (element: object) => { opacity: string };
  try {
    const animation = box.animate({ opacity: [0.2, 0.8] }, 1000);
    animation.pause();
    for (const [time, opacity] of [[0, "0.2"], [500, "0.5"], [750, "0.65"]] as const) {
      animation.currentTime = time;
      assert.equal(box.offsetWidth, 40);
      assert.equal(computed(box).opacity, opacity);
    }
    assert.equal(layouts, 0);
    box.style.width = "92px";
    assert.equal(box.offsetWidth, 92);
    assert.equal(layouts, 1);
  } finally {
    disposeDocumentResources();
  }
});

void test("inline transform edits reuse flow fragments and refresh projection, hit and selector geometry", () => {
  const session = new FineSession(`<!doctype html><style>
    body { margin:0 }
    #thumb { width:40px;height:30px;transform:translateX(0px) }
    #child { position:fixed;top:4px;left:3px;width:20px;height:10px }
    #selector { width:30px;height:12px;transform:translateX(0px) }
    #selector[style*="20px"] { width:70px }
  </style><div id="thumb"><div id="child"></div></div><div id="selector"></div>`);
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const { document, globals, disposeDocumentResources } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const initial = session.layoutSnapshot(viewport);
  session.publishTextLayout(initial, viewport, id => session.layoutSnapshotStyle(initial, id) ?? session.computed(id));
  const original = session.layoutSnapshot.bind(session);
  let layouts = 0;
  session.layoutSnapshot = (...args) => { layouts++; return original(...args); };
  type Element = { clientWidth: number; style: { transform: string }; getBoundingClientRect(): { x: number; width: number } };
  const doc = document as { getElementById(id: string): Element; elementFromPoint(x: number, y: number): Element };
  const thumb = doc.getElementById("thumb");
  const child = doc.getElementById("child");
  const selector = doc.getElementById("selector");
  const computed = globals["getComputedStyle"] as (element: object) => { transform: string };
  try {
    assert.equal(thumb.clientWidth, 40);
    for (const x of [30, 50, 70]) {
      thumb.style.transform = `translateX(${x}px)`;
      assert.equal(thumb.clientWidth, 40);
      assert.equal(thumb.getBoundingClientRect().x, x);
      assert.equal(child.getBoundingClientRect().x, x + 3);
      assert.equal(doc.elementFromPoint(x + 8, 8), child);
      assert.equal(computed(thumb).transform, `matrix(1, 0, 0, 1, ${x}, 0)`);
    }
    assert.equal(layouts, 0);
    selector.style.transform = "translateX(20px)";
    assert.equal(selector.clientWidth, 70);
    assert.equal(layouts, 1);
    thumb.style.transform = "none";
    assert.equal(child.getBoundingClientRect().x, 3);
    assert.equal(layouts, 2);
  } finally { disposeDocumentResources(); }
});

void test("class changes that only alter visuals reuse synchronous geometry", () => {
  const session = new FineSession(`<!doctype html><style>
    body { margin:0 }
    #box { width:40px;height:30px;transform:translateX(0px) }
    #box.active { color:red;opacity:.5;transform:translateX(20px) }
    #box.wide { width:70px }
    #box.child-wide span { width:55px;display:inline-block }
  </style><div id="box"><span>text</span></div>`);
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const { document, globals, disposeDocumentResources } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const initial = session.layoutSnapshot(viewport);
  session.publishTextLayout(initial, viewport, id => session.layoutSnapshotStyle(initial, id) ?? session.computed(id));
  const original = session.layoutSnapshot.bind(session);
  let layouts = 0;
  session.layoutSnapshot = (...args) => { layouts++; return original(...args); };
  const box = (document as { getElementById(id: string): { className: string; clientWidth: number; getBoundingClientRect(): { x: number } } }).getElementById("box");
  const computed = globals["getComputedStyle"] as (target: object) => { color: string; opacity: string };
  try {
    assert.equal(box.clientWidth, 40);
    box.className = "active";
    assert.equal(box.clientWidth, 40);
    assert.equal(box.getBoundingClientRect().x, 20);
    assert.equal(computed(box).opacity, "0.5");
    assert.equal(computed(box).color, "rgb(255, 0, 0)");
    assert.equal(layouts, 0);
    box.className = "wide";
    assert.equal(box.clientWidth, 70);
    assert.equal(layouts, 1);
    box.className = "child-wide";
    assert.equal(box.clientWidth, 40);
    assert.equal(layouts, 2);
  } finally { disposeDocumentResources(); }
});

void test("a repeated row keeps its pre-change height for a newly enabled transition", () => {
  const session = new FineSession(`<!doctype html><style>body{margin:0}.row{display:flex;height:20px}
    .row.tall{height:40px;transition:height 1s linear}</style>
    <main>${'<section class="row"></section>'.repeat(40)}</main>`);
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const { document, globals, tickAnimations, disposeDocumentResources } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  type Row = { className: string; offsetHeight: number };
  const doc = document as { querySelector(selector: string): Row; querySelectorAll(selector: string): Row[] };
  const computed = globals["getComputedStyle"] as (element: object) => { height: string };
  try {
    const main = doc.querySelector("main");
    const rows = doc.querySelectorAll(".row");
    assert.equal(main.offsetHeight, 800);
    const row = rows[30]!;
    row.className = "row tall";
    assert.equal(computed(row).height, "20px");
    tickAnimations(0);
    tickAnimations(500);
    assert.equal(computed(row).height, "30px");
    assert.equal(rows[31]!.offsetHeight, 20);
    tickAnimations(1000);
    assert.equal(computed(row).height, "40px");
    assert.equal(main.offsetHeight, 820);
  } finally { disposeDocumentResources(); }
});

void test("opacity transitions sample without invalidating otherwise-current geometry", () => {
  const session = new FineSession('<!doctype html><div id="box" style="width:40px;height:20px;opacity:.2;transition:opacity 1s linear"></div>');
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const { document, globals, tickAnimations, disposeDocumentResources } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const box = (document as { getElementById(id: string): { offsetWidth: number; style: { opacity: string } } }).getElementById("box");
  const computed = globals["getComputedStyle"] as (element: object) => { opacity: string };
  try {
    assert.equal(computed(box).opacity, "0.2");
    box.style.opacity = "0.8";
    assert.equal(computed(box).opacity, "0.2");
    tickAnimations(0);
    assert.equal(box.offsetWidth, 40);
    let layouts = 0;
    const original = session.layoutSnapshot.bind(session);
    session.layoutSnapshot = (...args) => { layouts++; return original(...args); };
    tickAnimations(500);
    assert.equal(computed(box).opacity, "0.5");
    assert.equal(box.offsetWidth, 40);
    tickAnimations(1000);
    assert.equal(computed(box).opacity, "0.8");
    assert.equal(box.offsetWidth, 40);
    assert.equal(layouts, 0);
  } finally {
    disposeDocumentResources();
  }
});

void test("keyframe effects report live CSS keyframes, replacement timing and composed values", () => {
  const session = new FineSession(`<!doctype html><style>
    @keyframes grow { from { width: 10px; animation-composition:add } to { width: 160px } }
    #box { width: 50px; height: 20px; animation: grow 1s linear both paused }
  </style><div id="box"></div><div id="other" style="width:30px;height:20px"></div>`);
  runScript(session, `
    const box = document.getElementById("box");
    const other = document.getElementById("other");
    const animation = box.getAnimations()[0];
    if (!(animation instanceof Animation) || !(animation instanceof CSSAnimation)) throw Error("animation identity");
    const frames = animation.effect.getKeyframes();
    if (frames.length !== 2 || frames[0].width !== "10px" || frames[0].composite !== "add" ||
        frames[1].width !== "160px" || frames[1].computedOffset !== 1) throw Error("CSS keyframes");
    frames[0].width = "99px";
    animation.currentTime = "500";
    if (getComputedStyle(box).width !== "110px" || animation.effect.getKeyframes()[0].width !== "10px") throw Error("composition");
    const replacement = new KeyframeEffect(other, { opacity: [0.2, 0.8] }, { duration: 1000, fill: "both" });
    animation.effect = replacement;
    if (animation.effect !== replacement || getComputedStyle(box).width !== "50px" || getComputedStyle(other).opacity !== "0.5") throw Error("retargeting");
    replacement.setKeyframes([{ opacity: 0.4 }, { offset: .5, opacity: .6 }, { opacity: .8 }]);
    if (replacement.getKeyframes()[0].offset !== null || replacement.getKeyframes()[2].computedOffset !== 1 ||
        getComputedStyle(other).opacity !== "0.6") throw Error("keyframe replacement");
    box.style.animationDuration = "4s";
    if (animation.effect.getTiming().duration !== 1000) throw Error("replacement timing");
    animation.effect = null;
    if (getComputedStyle(other).opacity !== "1" || replacement.getKeyframes().length !== 3) throw Error("effect detachment");
    const standalone = new Animation(replacement, document.timeline);
    standalone.currentTime = 500;
    if (standalone.effect !== replacement || getComputedStyle(other).opacity !== "0.6") throw Error("standalone animation");
  `);
});

void test("logical box shorthands expose the winning physical property as writing direction changes", () => {
  const session = new FineSession('<main style="direction:ltr;margin-left:18px;margin-right:4px"><div id="child"></div></main>');
  runScript(session, `
    const child = document.getElementById("child");
    child.style.setProperty("margin-inline", "11px 19px");
    child.style.setProperty("margin-left", "7px");
    child.style.setProperty("inset-block", "8px 12px", "important");
    const style = getComputedStyle(child);
    if (child.style.marginInline !== "11px 19px" || style.marginInline !== "7px 19px") throw Error("LTR sides");
    if (child.style.getPropertyPriority("inset-block") !== "important" ||
        child.style.insetBlockStart !== "8px") throw Error("inset shorthand");
    child.dir = "RTL";
    if (child.dir !== "rtl" || child.getAttribute("dir") !== "RTL" ||
        style.marginInline !== "11px 7px" || style.marginRight !== "11px") throw Error("RTL sides");
    child.style.marginInlineStart = "inherit";
    if (style.marginRight !== "18px" || style.marginInlineStart !== "18px") throw Error("logical inheritance");
    child.style.setProperty("--flow", "ltr");
    child.style.direction = "var(--flow)";
    child.style.marginInlineStart = "32px";
    if (style.marginLeft !== "32px" || style.marginInlineStart !== "32px") throw Error("variable direction");
  `);
});

void test("opposing position offsets stretch only auto sizes and keep the original percentage basis", () => {
  const session = new FineSession(`
    <div style="position:relative;width:240px;height:200px">
      <button id="fixed" style="position:absolute;box-sizing:content-box;border:0;width:60px;height:32px;
        padding:5px 0 9px;inset-block:24px 27px">target</button>
      <div id="automatic" style="position:absolute;inset:30px 0 40px;width:50%;padding:5px 0 7px;margin:3px 0 9px"></div>
    </div>`);
  runScript(session, `
    const fixed = document.getElementById("fixed").getBoundingClientRect();
    const automatic = document.getElementById("automatic");
    const available = automatic.getBoundingClientRect();
    automatic.style.maxHeight = "66px";
    const capped = automatic.getBoundingClientRect();
    if (fixed.width !== 60 || fixed.height !== 46 || available.width !== 120 || available.height !== 118 ||
        capped.width !== 120 || capped.height !== 78) throw Error("absolute-position geometry");
  `);
});

void test("transform hints establish the actual percentage basis for positioned padding", () => {
  const session = new FineSession(`
    <body style="margin:0">
      <section id="holder" style="margin:80px 0 0 40px;width:200px;height:170px;will-change:transform">
        <div style="width:0">
          <div id="abs" style="position:absolute;top:10px;left:25px;width:30px;height:24px;
            padding-block-start:calc(10% + 40px);padding-inline-start:calc(10% - 40px)"></div>
          <div id="fixed" style="position:fixed;top:10px;left:120px;width:30px;height:24px;
            padding-block-start:calc(10% + 40px);padding-inline-start:calc(10% - 40px)"></div>
        </div>
      </section>
    </body>`);
  runScript(session, `
    const holder = document.getElementById("holder");
    const absolute = document.getElementById("abs");
    const fixed = document.getElementById("fixed");
    const check = (element, left) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      if (rect.left !== left || rect.top !== 90 || rect.height !== 84 ||
          style.paddingBlockStart !== "60px" || style.paddingInlineStart !== "0px") throw Error("containing block");
    };
    check(absolute, 65);
    check(fixed, 160);
    holder.style.willChange = "opacity";
    if (absolute.getBoundingClientRect().left !== 25 || fixed.getBoundingClientRect().left !== 120) throw Error("viewport");
    holder.style.willChange = "opacity, transform";
    check(absolute, 65);
    check(fixed, 160);
    holder.style.willChange = "auto";
    holder.style.transform = "translateX(0px)";
    check(absolute, 65);
    check(fixed, 160);
  `);
});

void test("TreeWalker can walk a live template clone before the fragment is inserted", () => {
  const session = new FineSession('<main id="root"><footer></footer></main>');
  runScript(session, `
    const root = document.getElementById('root');
    const template = document.createElement('template');
    const content = template.content;
    template.innerHTML = '<section><!--marker--><span>visible</span><aside><b>blocked</b></aside></section><hr>';
    const fragment = document.importNode(content, true);
    if (!(fragment instanceof DocumentFragment) || fragment.nodeType !== 11) throw Error('fragment identity');
    const walker = document.createTreeWalker(fragment, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_COMMENT, {
      acceptNode(node) {
        if (node.nodeName === 'SECTION') return NodeFilter.FILTER_SKIP;
        if (node.nodeName === 'ASIDE') return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      }
    });
    if (walker.root !== fragment || walker.currentNode !== fragment) throw Error('walker root');
    if (walker.nextNode().nodeName !== '#comment' || walker.nextNode().nodeName !== 'SPAN') throw Error('walk order');
    if (walker.nextSibling().nodeName !== 'HR' || walker.nextNode() !== null) throw Error('filter');
    if (walker.previousNode().nodeName !== 'SPAN') throw Error('reverse walk');
    if (root.insertBefore(fragment, root.firstChild) !== fragment || fragment.firstChild !== null) throw Error('insertion');
    if (root.firstChild.nodeName !== 'SECTION' || content.firstChild.nodeName !== 'SECTION') throw Error('cloning');
    const empty = document.createDocumentFragment();
    empty.appendChild(document.createElement('header'));
    root.appendChild(empty);
    if (root.lastChild.nodeName !== 'HEADER' || empty.firstChild !== null) throw Error('append fragment');
  `);
});

void test("DOM selector lists match in document order without duplicate or nested comma matches", () => {
  const session = new FineSession(`
    <h3 id="section"><a id="first" href="#section" data-name="Topic, types"><span>Types</span></a></h3>
    <h2 id="other"><a id="second">Other topic</a></h2>`);
  runScript(session, `
    const permalinks = 'h2#other a, h3#section a[href="#section"], [data-name="Topic, types"]';
    const first = document.getElementById('first');
    const all = document.querySelectorAll(permalinks);
    if (all.length !== 2 || all[0] !== first || all[1].id !== 'second') throw Error('tree order or duplicates');
    if (document.querySelector(permalinks) !== first) throw Error('first match');
    if (!first.matches('a:is([data-name="Topic, types"], .alternate), h2')) throw Error('nested selector list');
    if (first.querySelector('span').closest('h3#section, #missing') !== first.parentElement) throw Error('ancestor');
    if (first.parentElement.querySelectorAll(permalinks).length !== 1) throw Error('scoped list');
  `);
});

void test("constructed and document stylesheets expose the CSSStyleSheet interface", () => {
  const session = new FineSession('<style>div { color: red }</style><div></div>');
  runScript(session, `
    const owner = document.querySelector('style');
    const attached = owner.sheet;
    const sheet = new CSSStyleSheet();
    if (!(sheet instanceof CSSStyleSheet) || !(attached instanceof CSSStyleSheet)) throw Error('sheet identity');
    if (sheet.ownerNode !== null || attached.ownerNode !== owner) throw Error('sheet owners');
    sheet.replaceSync('p { color: green }');
    sheet.insertRule('a { color: blue }', 0);
    if (sheet.cssRules.length !== 2 || sheet.cssRules[0].cssText !== 'a { color: blue }') throw Error('CSS rules');
    sheet.deleteRule(0);
    if (sheet.cssRules.length !== 1 || sheet.cssRules[0].cssText !== 'p { color: green }') throw Error('deleted rule');
    try {
      attached.replaceSync('');
      throw Error('attached sheet was replaced');
    } catch (error) {
      if (error.name !== 'NotAllowedError') throw error;
    }
  `);
});

void test("keyframe CSSOM edits preserve rule identity and update sampled author animations", () => {
  const session = new FineSession(`<!doctype html><style>
    @keyframes sample { from { opacity: .2 } 50% { opacity: .4 } to { opacity: .8 } }
    div { animation: sample 1000ms -500ms linear paused }
  </style><div></div>`);
  runScript(session, `
    const sheet = document.styleSheets[0];
    const rule = sheet.cssRules[0];
    const child = rule.cssRules[1];
    const div = document.querySelector("div");
    if (!(rule instanceof CSSKeyframesRule) || !(child instanceof CSSKeyframeRule)) throw Error("keyframe types");
    if (rule[1] !== child || rule.cssRules !== rule.cssRules || child.parentStyleSheet !== sheet || child.parentRule !== rule) throw Error("rule identity");
    if (child.style.opacity !== "0.4" || getComputedStyle(div).opacity !== "0.4") throw Error("initial sample");
    child.style.opacity = "0.6";
    if (rule.cssRules[1] !== child || getComputedStyle(div).opacity !== "0.6") throw Error("edited sample");
    rule.appendRule("50% { opacity: .7 }");
    if (rule.findRule("50%").style.opacity !== "0.7" || getComputedStyle(div).opacity !== "0.7") throw Error("appended sample");
    rule.deleteRule("50%");
    if (rule.findRule("50%") !== child || getComputedStyle(div).opacity !== "0.6") throw Error("removed sample");
    child.keyText = "from, 25%";
    if (child.keyText !== "0%, 25%") throw Error("selector serialization");
    try { child.keyText = "-1%"; throw Error("invalid selector"); } catch (error) { if (error.name !== "SyntaxError") throw error; }
    try { sheet.insertRule("@keyframes none {}", 0); throw Error("invalid name"); } catch (error) { if (error.name !== "SyntaxError") throw error; }
    sheet.deleteRule(0);
    if (rule.parentStyleSheet !== null || child.parentStyleSheet !== null || child.parentRule !== rule) throw Error("detached rule");
  `);
});

void test("DOM ranges create detached HTML fragments and maintain their boundaries", () => {
  const session = new FineSession('<main><p>first</p><p>second</p></main>');
  runScript(session, `
    const range = document.createRange();
    const main = document.querySelector('main');
    if (!(range instanceof Range) || range.startContainer !== document || !range.collapsed) throw Error('initial range');
    range.selectNode(main.lastChild);
    if (range.startContainer !== main || range.startOffset !== 1 || range.endOffset !== 2) throw Error('selected node');
    const clone = range.cloneRange();
    clone.collapse(true);
    if (!clone.collapsed || range.collapsed) throw Error('clone boundaries');
    const overlay = range.createContextualFragment('<span class="message">text</span>');
    if (!(overlay instanceof DocumentFragment) || overlay.firstChild.textContent !== 'text') throw Error('detached fragment');
    main.appendChild(overlay);
    if (main.querySelector('.message') !== main.lastChild) throw Error('inserted fragment');
  `);
});

void test("CDATA from XML keeps text boundaries and its node type across document adoption", () => {
  const session = new FineSession("<main></main>");
  runScript(session, `
    const xml = document.implementation.createDocument(null, "element");
    const section = xml.createCDATASection("<x> & text");
    xml.documentElement.appendChild(section);
    if (!(section instanceof CDATASection) || !(section instanceof Text) ||
        section.nodeType !== 4 || section.nodeName !== "#cdata-section" || section.length !== 10) throw Error("CDATA interface");
    if (xml.documentElement.innerHTML !== "<![CDATA[<x> & text]]>") throw Error("XML contents");
    const range = xml.createRange();
    range.setStart(section, 1);
    range.setEnd(section, 6);
    const following = section.splitText(3);
    if (following.nodeType !== 4 || range.endContainer !== following ||
        range.endOffset !== 3 || range.toString() !== "x> & ") throw Error("CDATA range split");
    const html = document.querySelector("main");
    html.appendChild(document.adoptNode(following));
    if (following.nodeType !== 4 || following.ownerDocument !== document ||
        html.innerHTML !== " &amp; text") throw Error("CDATA adoption");
    for (const [owner, source, name] of [[document, "x", "NotSupportedError"], [xml, "]]>", "InvalidCharacterError"]]) {
      try {
        owner.createCDATASection(source);
        throw Error("Invalid CDATA accepted");
      } catch (error) {
        if (error.name !== name) throw error;
      }
    }
  `);
});

void test("SVG attributes retain their namespaces and custom controls can define options", () => {
  const session = new FineSession('<svg><use></use></svg><widget-menu></widget-menu><select><option>item</option></select>');
  runScript(session, `
    const xlink = 'http://www.w3.org/1999/xlink';
    const use = document.querySelector('use');
    use.setAttributeNS(xlink, 'xlink:href', '#icon');
    if (use.getAttributeNS(xlink, 'href') !== '#icon' || use.getAttribute('xlink:href') !== '#icon') throw Error('namespaced value');
    const clone = use.cloneNode();
    if (!clone.hasAttributeNS(xlink, 'href')) throw Error('cloned attribute');
    clone.removeAttributeNS(xlink, 'href');
    if (clone.hasAttributeNS(xlink, 'href') || !use.hasAttributeNS(xlink, 'href')) throw Error('removed attribute');
    const menu = document.querySelector('widget-menu');
    if ('options' in menu) throw Error('select property on a custom element');
    menu.options = ['first'];
    if (menu.options[0] !== 'first' || document.querySelector('select').options.length !== 1) throw Error('control options');
  `);
});

/**
 * Decode rendered glyphs back to code points: `glyphId` is a REAL font-local
 * id since RFC 0002, so invert the owning face's cmap (printable ASCII is
 * enough for these tests' strings) — a glyph no cp maps to decodes as -1.
 */
function textGlyphIds(list: { commands: readonly PaintCmd[] }): number[] {
  const out: number[] = [];
  for (const c of list.commands) {
    if (c.op !== "text") continue;
    for (const g of c.glyphs) {
      const face = pipelineFaceTable[g.faceIndex];
      let cp = -1;
      if (face !== undefined) {
        for (let candidate = 0x20; candidate <= 0x7e; candidate += 1) {
          if (face.glyphIdForCodePoint(candidate) === g.glyphId) {
            cp = candidate;
            break;
          }
        }
      }
      out.push(cp);
    }
  }
  return out;
}

void test("real JS setAttribute mutates the DOM and the engine re-renders the new style", () => {
  const session = new FineSession(styled);
  // Before: the div is `.box` ⇒ red.
  assert.deepEqual(rectFills(session.render()), [{ r: 255, g: 0, b: 0 }]);

  // Real V8-executed JavaScript toggles the class.
  const result = runScript(session, `document.getElementById("a").setAttribute("class", "box hot");`);
  assert.equal(result.mutations, 1);

  // After re-render: the `.hot` rule wins ⇒ blue.
  assert.deepEqual(rectFills(session.render()), [{ r: 0, g: 0, b: 255 }]);
});

void test("real JS textContent assignment changes the rendered glyph run", () => {
  const session = new FineSession(styled);
  assert.deepEqual(textGlyphIds(session.render()), [0x68, 0x69]); // "hi"

  runScript(session, `document.getElementById("a").textContent = "ok";`);

  assert.deepEqual(textGlyphIds(session.render()), [0x6f, 0x6b]); // "ok"
});

void test("real JS textContent reads descendants and replaces the child subtree", () => {
  const session = new FineSession(
    '<html><body><div id="host"><span id="first">hello</span><span> world</span></div></body></html>',
  );

  runScript(
    session,
    `const host = document.getElementById("host");
     if (host.textContent !== "hello world") throw new Error("read failed: " + host.textContent);
     host.textContent = "updated";
     if (host.textContent !== "updated") throw new Error("write failed: " + host.textContent);
     if (host.querySelector("span") !== null) throw new Error("old child subtree survived");`,
  );

  assert.deepEqual(textGlyphIds(session.render()), [0x75, 0x70, 0x64, 0x61, 0x74, 0x65, 0x64]); // "updated"
});

void test("real JS can read back the DOM it mutated (getAttribute / textContent)", () => {
  const session = new FineSession(styled);
  session.render();
  // The script reads, mutates, and the assertions ride on a returned marker
  // attribute so we observe the script's own view of the DOM.
  runScript(
    session,
    `const el = document.querySelector("#a");
     if (el.getAttribute("class") !== "box") throw new Error("read failed: " + el.getAttribute("class"));
     el.setAttribute("data-seen", el.textContent);`,
  );
  // The script wrote its observed textContent ("hi") into data-seen.
  const a = [...session.dom.nodes.values()].find((n) => n.attrs?.get("id") === "a");
  assert.equal(a?.attrs?.get("data-seen"), "hi");
});

void test("real JS observes document and node baseURI through the shared document base URL", () => {
  const session = new FineSession(
    '<html><head><base id="first-base" href="https://cdn.test/assets/">' +
      '<base id="later-base" href="https://ignored.test/assets/"></head><body><div id="x"></div></body></html>',
    "https://site.test/pages/index.html",
  );

  const result = runScript(
    session,
    `const x = document.getElementById("x");
     const first = document.getElementById("first-base");
     const later = document.getElementById("later-base");
     if (document.URL !== "https://site.test/pages/index.html") throw new Error("document URL mismatch: " + document.URL);
     if (document.documentURI !== document.URL) throw new Error("documentURI mismatch: " + document.documentURI);
     if (document.baseURI !== "https://cdn.test/assets/") throw new Error("baseURI read failed: " + document.baseURI);
     if (x.baseURI !== document.baseURI) throw new Error("node baseURI mismatch: " + x.baseURI);
     later.setAttribute("href", "https://later.test/assets/");
     if (document.baseURI !== "https://cdn.test/assets/") throw new Error("later base changed baseURI: " + document.baseURI);
     first.setAttribute("href", "https://other.test/root/");
     if (document.baseURI !== "https://other.test/root/") throw new Error("first base mutation not reflected: " + document.baseURI);
     if (x.baseURI !== "https://other.test/root/") throw new Error("node baseURI not updated: " + x.baseURI);`,
  );

  assert.equal(result.mutations, 2);
});

void test("resource src reflects the current absolute URL independently of whether an image loaded", () => {
  const session = new FineSession('<base id="base" href="https://cdn.test/images/">' +
    '<img id="lazy" src="first.png" loading="lazy"><video id="video" src="clip.mp4"></video>',
    "https://site.test/page/index.html");
  runScript(session, `
    const lazy = document.getElementById("lazy");
    const video = document.getElementById("video");
    const detached = new Image();
    if (lazy.src !== "https://cdn.test/images/first.png" || video.src !== "https://cdn.test/images/clip.mp4" ||
        lazy.getAttribute("src") !== "first.png" || detached.src !== "") throw Error("initial source");
    detached.src = "second.png";
    if (detached.src !== "https://cdn.test/images/second.png" || detached.getAttribute("src") !== "second.png") throw Error("detached source");
    detached.setAttribute("src", "third.png");
    document.getElementById("base").href = "https://other.test/content/";
    if (lazy.src !== "https://other.test/content/first.png" || detached.src !== "https://other.test/content/third.png") throw Error("live source");
    detached.removeAttribute("src");
    lazy.setAttribute("src", "invalid://bad host/image.png");
    if (detached.src !== "" || lazy.src !== "invalid://bad host/image.png") throw Error("missing or invalid source");
  `);
});

void test("parsed template contents stay detached with a shared inert owner through clone and adoption", () => {
  const session = new FineSession('<template id="outer"><strong id="leaf">Item</strong><template></template></template>',
    "https://site.test/catalog");
  runScript(session, `
    const template = document.getElementById("outer");
    if (template.childNodes.length !== 0 || document.getElementById("leaf") || document.querySelector("strong") ||
        template.querySelector("strong")) throw Error("template contents were exposed in the document tree");
    const content = template.content;
    const inert = content.ownerDocument;
    const leaf = content.querySelector("strong");
    if (inert === document || inert.defaultView !== null || leaf.ownerDocument !== inert || leaf.baseURI !== "about:blank" ||
        content.querySelector("template").content.ownerDocument !== inert || leaf.isConnected) throw Error("incorrect inert ownership");
    const clone = template.cloneNode(true);
    const retained = clone.content;
    const receiver = document.implementation.createHTMLDocument("");
    receiver.adoptNode(clone);
    if (clone.ownerDocument !== receiver || clone.content !== retained || retained.ownerDocument === inert ||
        retained.querySelector("strong").ownerDocument !== retained.ownerDocument ||
        !clone.outerHTML.includes("<strong")) throw Error("template clone lost content or receiving ownership");
    document.body.appendChild(content.cloneNode(true));
    const mounted = document.getElementById("leaf");
    if (mounted === leaf || !mounted.isConnected || mounted.ownerDocument !== document) throw Error("content did not activate when inserted");
  `);
});

void test("real JS observes document URL as baseURI when the first base href is invalid or missing", () => {
  const missing = new FineSession('<html><body><div id="x"></div></body></html>', "https://site.test/pages/index.html");
  runScript(
    missing,
    `if (document.baseURI !== "https://site.test/pages/index.html") throw new Error("missing base fallback failed");
     if (document.getElementById("x").baseURI !== document.baseURI) throw new Error("node missing base fallback failed");`,
  );

  const invalid = new FineSession(
    '<html><head><base href="http://bad.test:99999/assets/"><base href="https://later.test/assets/"></head>' +
      '<body><div id="x"></div></body></html>',
    "https://site.test/pages/index.html",
  );
  runScript(
    invalid,
    `if (document.baseURI !== "https://site.test/pages/index.html") throw new Error("invalid first base fallback failed: " + document.baseURI);
     if (document.getElementById("x").baseURI !== document.baseURI) throw new Error("node invalid base fallback failed");`,
  );
});

void test("real JS removeAttribute deletes the key and updates selector-driven style", () => {
  const session = new FineSession(
    '<html><head><style>[data-on]{width:12px;height:12px;background-color:red}</style></head><body><div id="x" data-on="yes"></div></body></html>',
  );
  assert.ok(session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255), "precondition: attr rule paints");

  const result = runScript(
    session,
    `const x = document.getElementById("x");
     x.removeAttribute("data-on");
     if (x.hasAttribute("data-on")) throw new Error("attribute key survived");
     if (x.getAttribute("data-on") !== null) throw new Error("getAttribute did not return null");
     if (x.matches("[data-on]")) throw new Error("presence selector still matches");`,
  );

  assert.equal(result.mutations, 1);
  assert.ok(!session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255), "attr rule no longer paints");
});

void test("real JS toggleAttribute mutates only when the final attribute presence changes", () => {
  const session = new FineSession(
    '<html><head><style>[data-on]{width:12px;height:12px;background-color:red}</style></head><body><div id="x"></div></body></html>',
  );
  assert.ok(!session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255), "precondition: attr rule absent");

  const result = runScript(
    session,
    `const x = document.getElementById("x");
     if (x.toggleAttribute("data-on") !== true) throw new Error("missing no-force toggle did not return true");
     if (x.getAttribute("data-on") !== "") throw new Error("new boolean attribute value mismatch");
     if (!x.matches("[data-on]")) throw new Error("presence selector does not match after add");
     if (getComputedStyle(x).getPropertyValue("height") !== "12px") throw new Error("computed style did not update after add");
     if (x.toggleAttribute("data-on", true) !== true) throw new Error("force=true did not return true");
     if (x.toggleAttribute("data-on") !== false) throw new Error("present no-force toggle did not return false");
     if (x.hasAttribute("data-on")) throw new Error("attribute survived no-force removal");
     if (x.matches("[data-on]")) throw new Error("presence selector still matches after remove");
     if (getComputedStyle(x).getPropertyValue("height") !== "0px") throw new Error("computed style did not update after remove");
     if (x.toggleAttribute("data-on", false) !== false) throw new Error("force=false did not return false");`,
  );

  assert.equal(result.mutations, 2);
  assert.ok(!session.render().commands.some((c) => c.op === "rect" && c.fill.r === 255), "attr rule remains absent");
});

void test("real JS getAttributeNames reports live insertion order and HTML-normalized names", () => {
  const session = new FineSession(
    '<html><body><div id="x" DATA-FIRST="a" class="box" data-second="b"></div></body></html>',
  );

  const result = runScript(
    session,
    `const x = document.getElementById("x");
     const initial = x.getAttributeNames();
     if (initial.join("|") !== "id|data-first|class|data-second") throw new Error("initial order mismatch: " + initial.join("|"));
     x.setAttribute("DATA-LATE", "c");
     if (x.getAttribute("data-late") !== "c") throw new Error("setAttribute did not normalize lookup name");
     if (!x.hasAttribute("data-late")) throw new Error("hasAttribute missed normalized name");
     if (x.getAttributeNames().join("|") !== "id|data-first|class|data-second|data-late") {
       throw new Error("late insertion order mismatch: " + x.getAttributeNames().join("|"));
     }
     x.removeAttribute("CLASS");
     if (x.hasAttribute("class")) throw new Error("removeAttribute did not normalize removal name");
     if (x.getAttributeNames().join("|") !== "id|data-first|data-second|data-late") {
       throw new Error("removal order mismatch: " + x.getAttributeNames().join("|"));
     }
     x.toggleAttribute("DATA-FLAG", true);
     if (x.getAttributeNames().join("|") !== "id|data-first|data-second|data-late|data-flag") {
       throw new Error("toggle insertion order mismatch: " + x.getAttributeNames().join("|"));
     }`,
  );

  assert.equal(result.mutations, 3);
});

void test("real JS cloneNode creates independent shallow and deep detached copies", () => {
  const session = new FineSession(
    '<html><head><style>.copied{width:12px;height:12px;background-color:red}</style></head>' +
      '<body><section id="host"><article id="source" class="copied" data-k="v"><span id="inner">hello</span></article></section></body></html>',
  );

  const result = runScript(
    session,
    `const host = document.getElementById("host");
     const source = document.getElementById("source");
     const shallow = source.cloneNode(false);
     if (shallow === source) throw new Error("shallow clone reused the original wrapper");
     if (shallow.tagName !== "ARTICLE") throw new Error("shallow clone tag mismatch: " + shallow.tagName);
     if (shallow.getAttribute("class") !== "copied") throw new Error("shallow clone lost class");
     if (shallow.getAttribute("data-k") !== "v") throw new Error("shallow clone lost data attr");
     if (shallow.childNodes.length !== 0) throw new Error("shallow clone copied children");

     const deep = source.cloneNode(true);
     if (deep.childNodes.length !== 1) throw new Error("deep clone child count mismatch");
     if (deep.querySelector("span").textContent !== "hello") throw new Error("deep clone lost descendant text");
     source.setAttribute("data-k", "changed");
     source.querySelector("span").textContent = "source";
     if (deep.getAttribute("data-k") !== "v") throw new Error("deep clone shares attributes with original");
     if (deep.querySelector("span").textContent !== "hello") throw new Error("deep clone shares text with original");

     deep.setAttribute("id", "clone");
     deep.querySelector("span").setAttribute("id", "clone-inner");
     deep.querySelector("span").textContent = "clone";
     host.appendChild(deep);
     if (document.getElementById("clone") !== deep) throw new Error("appended clone not queryable");
     if (document.getElementById("clone-inner").textContent !== "clone") throw new Error("clone descendant not queryable");
     if (document.getElementById("inner").textContent !== "source") throw new Error("original descendant was mutated by clone edit");`,
  );

  assert.equal(result.mutations, 6);
  assert.equal(session.render().commands.filter((c) => c.op === "rect" && c.fill.r === 255).length, 2);
});

void test("real JS append and prepend insert strings and nodes in order", () => {
  const session = new FineSession(
    '<html><head><style>.made{width:12px;height:12px;background-color:red}</style></head>' +
      '<body><section id="host"><span id="middle">M</span></section><aside id="old"><b id="moved">X</b></aside></body></html>',
  );

  const result = runScript(
    session,
    `const host = document.getElementById("host");
     const middle = document.getElementById("middle");
     const tail = document.createElement("i");
     tail.id = "tail";
     tail.className = "made";
     tail.textContent = "T";
     host.append("A", tail, "Z");
     if (host.textContent !== "MA TZ".replace(" ", "")) throw new Error("append order mismatch: " + host.textContent);
     if (host.lastChild.textContent !== "Z") throw new Error("append string did not become a trailing text node");
     if (document.getElementById("tail") !== tail) throw new Error("appended node not queryable");

     const head = document.createElement("em");
     head.id = "head";
     head.textContent = "H";
     host.prepend("L", head);
     if (host.textContent !== "LHMATZ") throw new Error("prepend order mismatch: " + host.textContent);
     if (host.firstChild.textContent !== "L") throw new Error("prepend string did not become a leading text node");
     if (host.children[0] !== head) throw new Error("prepended element is not the first element child");

     const moved = document.getElementById("moved");
     host.prepend(moved, "Q");
     if (document.getElementById("old").textContent !== "") throw new Error("reparent left stale text in old parent");
     if (moved.parentElement !== host) throw new Error("moved node parent mismatch");
     if (host.textContent !== "XQLHMATZ") throw new Error("reparent prepend order mismatch: " + host.textContent);
     if (host.querySelector("#moved") !== moved) throw new Error("fresh scoped query missed moved node");`,
  );

  assert.equal(result.mutations, 10);
  assert.equal(session.render().commands.filter((c) => c.op === "rect" && c.fill.r === 255).length, 1);
});

void test("real JS before and after insert strings and nodes around the receiver", () => {
  const session = new FineSession(
    '<html><head><style>.made{width:12px;height:12px;background-color:red}</style></head>' +
      '<body><section id="host"><span id="left">L</span><span id="target">T</span><span id="right">R</span></section>' +
      '<aside id="old"><b id="moved">X</b></aside></body></html>',
  );

  const result = runScript(
    session,
    `const host = document.getElementById("host");
     const target = document.getElementById("target");
     const beforeNode = document.createElement("i");
     beforeNode.id = "before-node";
     beforeNode.textContent = "B";
     target.before("a", beforeNode);
     if (host.textContent !== "LaBTR") throw new Error("before order mismatch: " + host.textContent);
     if (host.children[1] !== beforeNode) throw new Error("before element position mismatch");

     const afterNode = document.createElement("em");
     afterNode.id = "after-node";
     afterNode.className = "made";
     afterNode.textContent = "A";
     target.after(afterNode, "z");
     if (host.textContent !== "LaBTAzR") throw new Error("after order mismatch: " + host.textContent);
     if (document.getElementById("after-node") !== afterNode) throw new Error("after node not queryable");

     const moved = document.getElementById("moved");
     target.after(moved, "q");
     if (document.getElementById("old").textContent !== "") throw new Error("reparent left stale text in old parent");
     if (moved.parentElement !== host) throw new Error("moved node parent mismatch");
     if (host.textContent !== "LaBTXqAzR") throw new Error("after reparent order mismatch: " + host.textContent);
     if (host.querySelector("#moved") !== moved) throw new Error("fresh scoped query missed moved node");

     const detached = document.createElement("p");
     detached.before("ignored");
     detached.after("ignored");
     if (detached.textContent !== "") throw new Error("detached before/after should be no-op");`,
  );

  assert.equal(result.mutations, 11);
  assert.equal(session.render().commands.filter((c) => c.op === "rect" && c.fill.r === 255).length, 1);
});

void test("real JS replaceWith replaces the receiver with strings and nodes", () => {
  const session = new FineSession(
    '<html><head><style>.made{width:12px;height:12px;background-color:red}</style></head>' +
      '<body><section id="host"><span id="left">L</span><span id="target">T</span><span id="right">R</span></section>' +
      '<aside id="old"><b id="moved">X</b></aside><section id="remove-host"><span id="remove-target">bye</span></section></body></html>',
  );

  const result = runScript(
    session,
    `const host = document.getElementById("host");
     const target = document.getElementById("target");
     const replacement = document.createElement("i");
     replacement.id = "replacement";
     replacement.className = "made";
     replacement.textContent = "N";
     target.replaceWith("a", replacement, "b");
     if (host.textContent !== "LaNbR") throw new Error("replaceWith order mismatch: " + host.textContent);
     if (target.parentNode !== null) throw new Error("receiver was not detached");
     if (document.getElementById("target") !== null) throw new Error("detached receiver remained queryable");
     if (host.children[1] !== replacement) throw new Error("replacement element position mismatch");
     if (getComputedStyle(replacement).getPropertyValue("width") !== "12px") throw new Error("replacement style did not apply");

     const moved = document.getElementById("moved");
     replacement.replaceWith(moved, "q");
     if (document.getElementById("old").textContent !== "") throw new Error("reparent left stale text in old parent");
     if (moved.parentElement !== host) throw new Error("moved node parent mismatch");
     if (replacement.parentNode !== null) throw new Error("replaced element was not detached");
     if (host.textContent !== "LaXqbR") throw new Error("replaceWith reparent order mismatch: " + host.textContent);
     if (host.querySelector("#moved") !== moved) throw new Error("fresh scoped query missed moved node");

     const removeTarget = document.getElementById("remove-target");
     removeTarget.replaceWith();
     if (document.getElementById("remove-target") !== null) throw new Error("empty replaceWith did not remove receiver");
     if (document.getElementById("remove-host").textContent !== "") throw new Error("empty replaceWith left text behind");

     const detached = document.createElement("p");
     detached.replaceWith("ignored");
     if (detached.textContent !== "") throw new Error("detached replaceWith should be no-op");
     if (document.querySelector("p") !== null) throw new Error("detached receiver entered the document");`,
  );

  assert.equal(result.mutations, 8);
  assert.equal(session.render().commands.filter((c) => c.op === "rect" && c.fill.r === 255).length, 0);
});

void test("real JS createComment creates traversable comments that do not render text", () => {
  const session = new FineSession(
    '<html><body><section id="host"><span id="visible">V</span></section></body></html>',
  );

  const result = runScript(
    session,
    `const host = document.getElementById("host");
     const visible = document.getElementById("visible");
     const comment = document.createComment("secret");
     if (comment.textContent !== "secret") throw new Error("comment textContent mismatch");
     if (comment.parentNode !== null) throw new Error("fresh comment should be detached");
     comment.textContent = "hidden";
     host.appendChild(comment);
     if (comment.parentNode !== host) throw new Error("comment parent mismatch after append");
     if (host.childNodes.length !== 2) throw new Error("comment missing from childNodes");
     if (host.childNodes[1] !== comment) throw new Error("comment childNodes position mismatch");
     if (host.children.length !== 1 || host.children[0] !== visible) throw new Error("comment leaked into children");
     if (host.textContent !== "V") throw new Error("comment contributed to host textContent: " + host.textContent);
     if (host.querySelector("comment") !== null) throw new Error("comment matched as an element");

     const clone = host.cloneNode(true);
     if (clone.childNodes.length !== 2) throw new Error("deep clone lost comment child");
     if (clone.childNodes[1].textContent !== "hidden") throw new Error("deep clone lost comment text");
     if (clone.children.length !== 1) throw new Error("comment leaked into clone children");
     if (clone.textContent !== "V") throw new Error("cloned comment contributed to textContent");`,
  );

  assert.equal(result.mutations, 3);
  assert.deepEqual(textGlyphIds(session.render()), [0x56]); // "V"; comment text is not rendered.
});

void test("real JS CharacterData.data reflects text and comment node data", () => {
  const session = new FineSession(
    '<html><body><section id="host"><span id="visible">V</span></section></body></html>',
  );

  const result = runScript(
    session,
    `const host = document.getElementById("host");
     const visible = document.getElementById("visible");
     const text = document.createTextNode("alpha");
     host.appendChild(text);
     const characterData = Object.getOwnPropertyDescriptor(CharacterData.prototype, "data");
     const parentNode = Object.getOwnPropertyDescriptor(Node.prototype, "parentNode");
     if (text.hasOwnProperty("data") || characterData.get.call(text) !== "alpha" || parentNode.get.call(text) !== host) {
       throw new Error("text does not use shared DOM prototypes");
     }
     if (text.cloneNode !== visible.cloneNode || !text.isSameNode(host.lastChild) || text === text.cloneNode()) {
       throw new Error("shared Node methods lost text node identity");
     }
     if (text.data !== "alpha") throw new Error("text data read mismatch: " + text.data);
     if (text.textContent !== "alpha") throw new Error("text textContent precondition failed");
     text.data = "beta";
     if (text.textContent !== "beta") throw new Error("textContent did not follow data setter");
     text.textContent = "gamma";
     if (text.data !== "gamma") throw new Error("data did not follow textContent setter");

     const comment = document.createComment("secret");
     host.appendChild(comment);
     if (comment.data !== "secret") throw new Error("comment data read mismatch");
     comment.data = "hidden";
     if (comment.textContent !== "hidden") throw new Error("comment textContent did not follow data setter");
     comment.textContent = "quiet";
     if (comment.data !== "quiet") throw new Error("comment data did not follow textContent setter");
     if (host.childNodes[2] !== comment) throw new Error("comment missing from childNodes");
     if (host.textContent !== "Vgamma") throw new Error("comment data contributed to parent textContent: " + host.textContent);
     if (visible.textContent !== "V") throw new Error("visible text changed unexpectedly");`,
  );

  assert.equal(result.mutations, 8);
  assert.deepEqual(textGlyphIds(session.render()), [0x56, 0x67, 0x61, 0x6d, 0x6d, 0x61]);
});

void test("real JS hasChildNodes reflects live child-list mutations", () => {
  const session = new FineSession(
    '<html><body><section id="host"><span id="filled">V</span><span id="empty"></span></section><aside id="old"></aside></body></html>',
  );

  const result = runScript(
    session,
    `const host = document.getElementById("host");
     const filled = document.getElementById("filled");
     const empty = document.getElementById("empty");
     const old = document.getElementById("old");
     if (!document.hasChildNodes()) throw new Error("document should have an html child");
     if (!host.hasChildNodes()) throw new Error("host should have children");
     if (!filled.hasChildNodes()) throw new Error("filled span should have its text child");
     if (empty.hasChildNodes()) throw new Error("empty element should report false");

     const text = document.createTextNode("leaf");
     const comment = document.createComment("note");
     if (text.hasChildNodes()) throw new Error("text node should be a leaf");
     if (comment.hasChildNodes()) throw new Error("comment node should be a leaf");

     empty.appendChild(text);
     if (!empty.hasChildNodes()) throw new Error("appendChild text did not update child state");
     empty.removeChild(text);
     if (empty.hasChildNodes()) throw new Error("removeChild last child did not update child state");

     empty.appendChild(comment);
     if (!empty.hasChildNodes()) throw new Error("appendChild comment did not update child state");
     old.appendChild(comment);
     if (empty.hasChildNodes()) throw new Error("reparenting last child left stale true");
     if (!old.hasChildNodes()) throw new Error("new parent did not observe moved child");
     old.removeChild(comment);
     if (old.hasChildNodes()) throw new Error("removing moved child left stale true");`,
  );

  assert.equal(result.mutations, 7);
});

void test("real JS isEqualNode compares DOM structure rather than wrapper identity", () => {
  const session = new FineSession(
    '<html><body><article id="source" data-a="1" data-b="2"><span>text</span></article></body></html>',
  );

  const result = runScript(
    session,
    `const source = document.getElementById("source");
     source.appendChild(document.createComment("note"));
     const clone = source.cloneNode(true);
     if (source === clone) throw new Error("clone unexpectedly reused wrapper identity");
     if (!source.isEqualNode(clone)) throw new Error("deep clone should be structurally equal");
     if (source.isEqualNode(null)) throw new Error("null should not be equal");
     if (source.isEqualNode(document.createTextNode(source.textContent))) throw new Error("different node kind compared equal");

     const reorderedAttrs = document.createElement("article");
     reorderedAttrs.setAttribute("data-b", "2");
     reorderedAttrs.setAttribute("data-a", "1");
     reorderedAttrs.setAttribute("id", "source");
     reorderedAttrs.appendChild(document.createElement("span"));
     reorderedAttrs.children[0].textContent = "text";
     reorderedAttrs.appendChild(document.createComment("note"));
     if (!source.isEqualNode(reorderedAttrs)) throw new Error("attribute insertion order affected equality");

     clone.setAttribute("data-b", "changed");
     if (source.isEqualNode(clone)) throw new Error("attribute value change did not affect equality");
     clone.setAttribute("data-b", "2");
     clone.childNodes[0].textContent = "other";
     if (source.isEqualNode(clone)) throw new Error("text data change did not affect equality");
     clone.childNodes[0].textContent = "text";
     clone.childNodes[1].textContent = "changed";
     if (source.isEqualNode(clone)) throw new Error("comment data change did not affect equality");

     const wrongOrder = document.createElement("article");
     wrongOrder.setAttribute("data-a", "1");
     wrongOrder.setAttribute("data-b", "2");
     wrongOrder.setAttribute("id", "source");
     wrongOrder.appendChild(document.createComment("note"));
     const span = document.createElement("span");
     span.textContent = "text";
     wrongOrder.appendChild(span);
     if (source.isEqualNode(wrongOrder)) throw new Error("child order did not affect equality");`,
  );

  assert.equal(result.mutations, 26);
});

void test("real JS normalize merges adjacent text nodes and removes empty text nodes", () => {
  const session = new FineSession(
    '<html><body><section id="host"><span id="left">L</span><!--gap--><span id="nested"></span><span id="right">R</span></section></body></html>',
  );

  const result = runScript(
    session,
    `const host = document.getElementById("host");
     const left = document.getElementById("left");
     const nested = document.getElementById("nested");
     const right = document.getElementById("right");

     host.insertBefore(document.createTextNode("a"), left);
     host.insertBefore(document.createTextNode(""), left);
     host.insertBefore(document.createTextNode("b"), left);
     host.insertBefore(document.createTextNode("c"), right);
     host.insertBefore(document.createTextNode(""), right);
     host.insertBefore(document.createTextNode("d"), right);
     nested.appendChild(document.createTextNode("x"));
     nested.appendChild(document.createTextNode(""));
     nested.appendChild(document.createTextNode("y"));

     host.normalize();
     if (host.textContent !== "abLxycdR") throw new Error("unexpected host textContent: " + host.textContent);
     if (host.childNodes.length !== 6) throw new Error("host child count mismatch after normalize: " + host.childNodes.length);
     if (host.childNodes[0].textContent !== "ab") throw new Error("leading text run did not merge");
     if (host.childNodes[1] !== left) throw new Error("left element boundary moved");
     if (host.childNodes[2].textContent !== "gap") throw new Error("comment boundary changed");
     if (host.childNodes[3] !== nested) throw new Error("nested element boundary moved");
     if (nested.childNodes.length !== 1 || nested.firstChild.textContent !== "xy") throw new Error("nested text run did not normalize");
     if (host.childNodes[4].textContent !== "cd") throw new Error("post-nested text run did not merge");
     if (host.childNodes[5] !== right) throw new Error("right element boundary moved");

     const before = host.childNodes.length + ":" + host.textContent + ":" + nested.childNodes.length;
     host.normalize();
     const after = host.childNodes.length + ":" + host.textContent + ":" + nested.childNodes.length;
     if (before !== after) throw new Error("second normalize changed an already-normal subtree");`,
  );

  assert.equal(result.mutations, 19);
  assert.deepEqual(textGlyphIds(session.render()), [0x61, 0x62, 0x4c, 0x78, 0x79, 0x63, 0x64, 0x52]);
});

void test("real JS compareDocumentPosition reports live document order and disconnected nodes", () => {
  const session = new FineSession(
    '<html><body><section id="host"><article id="a"><span id="a-child"></span></article><article id="b"></article><article id="c"></article></section></body></html>',
  );

  const result = runScript(
    session,
    `const D = Node.DOCUMENT_POSITION_DISCONNECTED;
     const P = Node.DOCUMENT_POSITION_PRECEDING;
     const F = Node.DOCUMENT_POSITION_FOLLOWING;
     const C = Node.DOCUMENT_POSITION_CONTAINS;
     const CB = Node.DOCUMENT_POSITION_CONTAINED_BY;
     const I = Node.DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC;
     const host = document.getElementById("host");
     const a = document.getElementById("a");
     const aChild = document.getElementById("a-child");
     const b = document.getElementById("b");
     const c = document.getElementById("c");

     if (a.compareDocumentPosition(a) !== 0) throw new Error("same node should compare as zero");
     if (a.DOCUMENT_POSITION_FOLLOWING !== F) throw new Error("node constant mismatch");
     if (document.compareDocumentPosition(document) !== 0) throw new Error("document should compare to itself as zero");
     if (a.compareDocumentPosition(b) !== F) throw new Error("b should follow a");
     if (b.compareDocumentPosition(a) !== P) throw new Error("a should precede b");
     if (document.compareDocumentPosition(host) !== (CB | F)) throw new Error("document containment flags mismatch");
     if (host.compareDocumentPosition(aChild) !== (CB | F)) throw new Error("descendant flags mismatch");
     if (aChild.compareDocumentPosition(host) !== (C | P)) throw new Error("ancestor flags mismatch");

     host.insertBefore(c, a);
     if (c.compareDocumentPosition(a) !== F) throw new Error("reparented c should now precede a");
     if (a.compareDocumentPosition(c) !== P) throw new Error("a should now follow reparented c");

     b.remove();
     const detached = document.createElement("aside");
     const removed = b.compareDocumentPosition(a);
     const fresh = detached.compareDocumentPosition(a);
     if ((removed & D) === 0 || (removed & I) === 0) throw new Error("removed node did not report disconnected");
     if ((fresh & D) === 0 || (fresh & I) === 0) throw new Error("fresh node did not report disconnected");
     if (removed === 0 || fresh === 0) throw new Error("disconnected nodes compared as equal");`,
  );

  assert.equal(result.mutations, 3);
});

void test("a script that mutates nothing performs zero mutations and changes no output", () => {
  const session = new FineSession(styled);
  const before = rectFills(session.render());
  const result = runScript(session, `var x = document.getElementById("a").getAttribute("class");`);
  assert.equal(result.mutations, 0);
  assert.deepEqual(rectFills(session.render()), before);
});

void test("scripted mutation re-renders incrementally (only the edited node recomputes)", () => {
  // A list with many items; a script edits ONE — the per-node session recomputes
  // only that item's cascade (the M4 win, now driven by real JS).
  const items = Array.from({ length: 40 }, (_, i) => `<div id="i${i}" class="box">x</div>`).join("");
  const html =
    "<html><head><style>.box { width: 5px; height: 5px; background-color: red } .hot { background-color: blue }</style></head>" +
    `<body>${items}</body></html>`;
  const session = new FineSession(html);
  session.render();
  const before = session.recomputeCount;

  runScript(session, `document.getElementById("i20").setAttribute("class", "box hot");`);
  session.render();
  const delta = session.recomputeCount - before;

  // Constant-ish work for one scripted edit, NOT ~40 cascades.
  assert.ok(delta < 10, `one scripted edit recomputes O(1), not O(N): delta=${delta}`);
  // And exactly one box turned blue.
  assert.equal(session.render().commands.filter((c) => c.op === "rect" && c.fill.b === 255).length, 1);
});

void test("the app script runtime reads fragment-tree geometry", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    '<html><body><div id="b" style="width:120px;height:40px"></div></body></html>',
    "https://example.test/",
  );
  const run = await runScriptsOnSessionReal(
    session,
    [
      `var b = document.getElementById("b");
var r = b.getBoundingClientRect();
globalThis.rect = JSON.stringify({ w: r.width, h: r.height });
new IntersectionObserver(function (entries) {
  var e = entries[0];
  globalThis.io = e.isIntersecting + ":" + e.intersectionRatio + ":" + e.boundingClientRect.width;
}).observe(b);`,
    ],
    undefined,
    {},
  );
  assert.equal(run.error, null);
  assert.deepEqual(JSON.parse(String(run.sandbox?.["rect"])), { w: 120, h: 40 });
  assert.equal(run.sandbox?.["io"], "true:1:120");
});

void test("innerHTML parses table rows with implied tbody (HTML5 in-table insertion)", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body><div id='host'></div></body></html>",
    "https://example.test/",
  );
  const run = await runScriptsOnSessionReal(
    session,
    [
      `var p = document.getElementById("host");
p.innerHTML = "<div>A</div><table><tr><td>B</td></tr></table>";
var e = p.firstChild;
var table = e.nextSibling;
globalThis.shape = JSON.stringify({
  e: e.tagName,
  table: table.tagName,
  tbody: table.firstChild ? table.firstChild.tagName : "NULL",
  tr: table.firstChild && table.firstChild.firstChild ? table.firstChild.firstChild.tagName : "NULL",
  td: table.firstChild && table.firstChild.firstChild && table.firstChild.firstChild.firstChild
    ? table.firstChild.firstChild.firstChild.tagName : "NULL"
});`,
    ],
    undefined,
    {},
  );
  assert.equal(run.error, null);
  assert.deepEqual(JSON.parse(String(run.sandbox?.["shape"])), {
    e: "DIV",
    table: "TABLE",
    tbody: "TBODY",
    tr: "TR",
    td: "TD",
  });
});

void test("innerHTML flattens synthesized document outline (no head/body leakage)", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body><div id='host'></div></body></html>",
    "https://example.test/",
  );
  const run = await runScriptsOnSessionReal(
    session,
    [
      `var p = document.getElementById("host");
p.innerHTML = "<span>x</span>";
var tags = [];
for (var c = p.firstChild; c; c = c.nextSibling) tags.push(c.tagName);
globalThis.tags = tags.join(",");`,
    ],
    undefined,
    {},
  );
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["tags"], "SPAN");
});

void test("document.scripts + currentScript support self-locating inline scripts", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body><div id='app'></div></body></html>",
    "https://example.test/",
  );
  const src = `var host = document.getElementById("app");
var sc = document.createElement("script");
host.appendChild(sc);
var s = document.currentScript || document.scripts[document.scripts.length - 1];
globalThis.scriptsLen = document.scripts.length;
globalThis.removed = (s.parentNode ? "has-parent" : "no-parent");`;
  const run = await runScriptsOnSessionReal(session, [src], undefined, {});
  assert.equal(run.error, null);
  assert.ok(Number(run.sandbox?.["scriptsLen"]) >= 1);
  assert.equal(run.sandbox?.["removed"], "has-parent");
});

void test("a/area URL decomposition IDL attributes resolve href (axios anchor parse)", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body></body></html>",
    "https://www.bilibili.com/video/BV1GJ411x7h7/?spm=a",
  );
  const run = await runScriptsOnSessionReal(session, [`
    const a = document.createElement("a");
    a.setAttribute("href", "https://s1.hdslb.com/bfs/static/player/main/core.js?ver=3");
    globalThis.decomp = {
      protocol: a.protocol, host: a.host, hostname: a.hostname, port: a.port,
      pathname: a.pathname, search: a.search, origin: a.origin,
      pathnameStartsWithSlash: a.pathname.charAt(0) === "/",
    };
    const rel = document.createElement("a");
    rel.setAttribute("href", "/video/BV2/?p=1");
    globalThis.rel = { host: rel.host, pathname: rel.pathname };
    const empty = document.createElement("a");
    globalThis.empty = { href: empty.href, protocol: empty.protocol, pathname: empty.pathname };
    a.hash = "#frag";
    globalThis.afterHash = a.href;
  `], undefined, {});
  assert.equal(run.error, null);
  const decomp = (run.sandbox?.["decomp"] ?? {}) as Record<string, unknown>;
  assert.equal(decomp['protocol'], "https:");
  assert.equal(decomp['host'], "s1.hdslb.com");
  assert.equal(decomp['hostname'], "s1.hdslb.com");
  assert.equal(decomp['port'], "");
  assert.equal(decomp['pathname'], "/bfs/static/player/main/core.js");
  assert.equal(decomp['search'], "?ver=3");
  assert.equal(decomp['origin'], "https://s1.hdslb.com");
  assert.ok(decomp['pathnameStartsWithSlash'], "pathname must be defined and start with / (axios reads charAt)");
  const rel = (run.sandbox?.["rel"] ?? {}) as Record<string, unknown>;
  assert.equal(rel['host'], "www.bilibili.com", "relative href resolves against document base");
  assert.equal(rel['pathname'], "/video/BV2/");
  const empty = (run.sandbox?.["empty"] ?? {}) as Record<string, unknown>;
  assert.equal(empty['href'], "");
  assert.equal(empty['protocol'], "", "no href → spec's no-resolved-URL state: components are empty");
  assert.equal(empty['pathname'], "");
  assert.equal(run.sandbox?.["afterHash"], "https://s1.hdslb.com/bfs/static/player/main/core.js?ver=3#frag");
});
void test("insertAdjacentElement inserts relative to the receiver and returns the element", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body><div id='host'><span id='marker'></span></div></body></html>",
    "https://example.test/",
  );
  const run = await runScriptsOnSessionReal(session, [`
    const marker = document.getElementById("marker");
    const a = document.createElement("b");
    const returned = marker.insertAdjacentElement("beforebegin", a);
    globalThis.returnedIsA = returned === a;
    globalThis.afterBeginCount = (() => {
      const host = document.getElementById("host");
      const el = document.createElement("i");
      host.insertAdjacentElement("afterbegin", el);
      return host.children.length;
    })();
    marker.insertAdjacentElement("beforeend", document.createElement("u"));
    const tail = document.createElement("s");
    marker.insertAdjacentElement("afterend", tail);
    globalThis.hostChildTags = Array.from(document.getElementById("host").children).map((c) => c.localName).join(",");
    let threw = false;
    try { marker.insertAdjacentElement("sideways", document.createElement("b")); }
    catch (e) {
      // Cross-realm throw: verify by name/message rather than instanceof.
      threw = e !== null && typeof e === "object" && e.name === "SyntaxError";
    }
    globalThis.badPositionThrew = threw;
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["returnedIsA"], true);
  assert.equal(Number(run.sandbox?.["afterBeginCount"]), 3);
  // "u" lands INSIDE the span (beforeend inserts into the marker), so the
    // host-level tags end with the "s" that follows the span.
    assert.equal(run.sandbox?.["hostChildTags"], "i,b,span,s");
  assert.equal(run.sandbox?.["badPositionThrew"], true);
});

void test("NodeList: childNodes is live, querySelectorAll is static, forEach works", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body><ul id='list'><li>one</li><li>two</li></ul></body></html>",
    "https://example.test/",
  );
  const run = await runScriptsOnSessionReal(session, [`
    const list = document.getElementById("list");
    globalThis.isNodeList = list.childNodes instanceof NodeList;
    // static: snapshot taken before mutation
    const before = list.querySelectorAll("li");
    globalThis.staticLength = before.length;
    const li = document.createElement("li");
    li.textContent = "three";
    list.appendChild(li);
    globalThis.staticLengthAfter = before.length;
    globalThis.liveLength = list.childNodes.length;
    let seen = 0;
    list.childNodes.forEach(() => { seen += 1; });
    globalThis.forEachCount = seen;
    // querySelectorAll static snapshot survives a REMOVE of a matched node
    globalThis.staticAfterRemove = (() => {
      const snap = document.querySelectorAll("li");
      list.removeChild(list.children[list.children.length - 1]);
      return snap.length;
    })();
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["isNodeList"], true);
  assert.equal(Number(run.sandbox?.["staticLength"]), 2);
  assert.equal(Number(run.sandbox?.["staticLengthAfter"]), 2, "querySelectorAll snapshot must not grow");
  assert.equal(Number(run.sandbox?.["liveLength"]), 3, "childNodes must stay live");
  assert.equal(Number(run.sandbox?.["forEachCount"]), 3);
  assert.equal(Number(run.sandbox?.["staticAfterRemove"]), 3);
});

void test("element interfaces: instanceof + per-tag prototypes (HTMLAnchorElement for <a>)", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body><a id='link' href='/x'></a><div id='d'></div></body></html>",
    "https://example.test/",
  );
  const run = await runScriptsOnSessionReal(session, [`
    const a = document.getElementById("link");
    const d = document.getElementById("d");
    globalThis.aIsAnchor = a instanceof HTMLAnchorElement;
    globalThis.divIsDiv = d instanceof HTMLDivElement;
    globalThis.aIsHTMLElement = a instanceof HTMLElement;
    globalThis.aIsElement = a instanceof Element;
    const created = document.createElement("video");
    globalThis.createdIsVideo = created instanceof HTMLVideoElement;
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["aIsAnchor"], true);
  assert.equal(run.sandbox?.["divIsDiv"], true);
  assert.equal(run.sandbox?.["aIsHTMLElement"], true);
  assert.equal(run.sandbox?.["aIsElement"], true);
  assert.equal(run.sandbox?.["createdIsVideo"], true);
});

void test("document.location is the same object as window.location (protocol/host readable)", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body></body></html>",
    "https://www.zhihu.com/hot?x=1",
  );
  const run = await runScriptsOnSessionReal(session, [`
    globalThis.same = document.location === window.location;
    globalThis.protocol = document.location.protocol;
    globalThis.host = document.location.host;
    globalThis.pathname = document.location.pathname;
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["same"], true, "document.location must be window.location identity");
  assert.equal(run.sandbox?.["protocol"], "https:");
  assert.equal(run.sandbox?.["host"], "www.zhihu.com");
  assert.equal(run.sandbox?.["pathname"], "/hot");
});

void test("dynamic <script> execution: appended src script fetches, evaluates, and mutates the DOM", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body><div id='out'></div></body></html>",
    "https://example.test/",
  );
  const chunkCode = "globalThis.chunkRan = true; document.getElementById('out').textContent = 'chunk';";
  const responseFor = (href: string): {
    ok: boolean; status: number; url: string;
    headers: { get: (name: unknown) => string | null; has: (name: unknown) => boolean };
    text: () => Promise<string>;
    json: () => Promise<unknown>;
    arrayBuffer: () => Promise<ArrayBuffer>;
  } => {
    const body = href.endsWith("/chunk.js") ? chunkCode : "";
    const status = href.endsWith("/chunk.js") ? 200 : 404;
    return {
      ok: status === 200,
      status,
      url: href,
      headers: { get: () => null, has: () => false },
      text: () => Promise.resolve(body),
      json: () => Promise.resolve({}),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    };
  };
  type FetchResponse = ReturnType<typeof responseFor>;
  const browserFetch = (input: unknown): Promise<FetchResponse> => Promise.resolve(responseFor(String(input)));
  const run = await runScriptsOnSessionReal(session, [`
    const s = document.createElement("script");
    s.src = "/chunk.js";
    document.head.appendChild(s);
  `], undefined, { browserFetch });
  assert.equal(run.error, null);
  await run.flushAsync!();
  type NId = Parameters<typeof session.dom.nodes.get>[0];
  const outId = [...session.dom.nodes.values()].find((n) => n.attrs?.get("id") === "out");
  const text = (outId?.children ?? []).map((c: NId) => {
    const node = session.dom.nodes.get(c);
    return node && "text" in node ? String(node.text ?? "") : "";
  }).join("");
  assert.equal(text, "chunk", "dynamically injected script must execute and mutate the DOM");
  assert.equal(Boolean(run.sandbox?.["chunkRan"]), true);
});
void test("screen object exposes CSSOM View dimensions for mobile detection", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><body></body></html>", "https://example.test/");
  const run = await runScriptsOnSessionReal(session, [`
    globalThis.sw = window.screen.width;
    globalThis.sh = window.screen.height;
    globalThis.avail = window.screen.availWidth === window.screen.width;
    globalThis.depth = window.screen.colorDepth;
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(Number(run.sandbox?.["sw"]), 1280);
  assert.equal(Number(run.sandbox?.["sh"]), 800);
  assert.equal(run.sandbox?.["avail"], true);
  assert.equal(Number(run.sandbox?.["depth"]), 24);
});

void test("DOMContentLoaded fires after classic scripts; window load follows", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><body></body></html>", "https://example.test/");
  const run = await runScriptsOnSessionReal(session, [`
    const order = [];
    document.addEventListener("DOMContentLoaded", () => { order.push("dcl"); });
    window.addEventListener("load", () => { order.push("load"); });
    // registered late still works if it happens before script end
    globalThis.order = order;
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.flushAsync !== undefined, true);
  await run.flushAsync!();
  const order: unknown = run.sandbox?.["order"];
  assert.ok(Array.isArray(order));
  const names: string[] = order.map((entry) => String(entry));
  assert.ok(names.includes("dcl"), "DOMContentLoaded must fire");
  assert.ok(names.includes("load"), "window load must fire");
});

void test("fetch primitives: Headers/Request/Response are constructible in the guest realm", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><body></body></html>", "https://example.test/");
  const run = await runScriptsOnSessionReal(session, [`
    const h = new Headers({ "content-type": "application/json" });
    globalThis.headerType = typeof Headers;
    globalThis.hasHeader = h.has("content-type");
    globalThis.reqType = typeof Request;
    globalThis.resType = typeof Response;
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["headerType"], "function");
  assert.equal(run.sandbox?.["hasHeader"], true);
  assert.equal(run.sandbox?.["reqType"], "function");
  assert.equal(run.sandbox?.["resType"], "function");
});

void test("guest fetch supports .catch chains (real promise surface)", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><body><div id='a'></div></body></html>", "https://example.test/");
  const transport = (url: string): Promise<Uint8Array | undefined> =>
    Promise.resolve(url === "https://example.test/x" ? new TextEncoder().encode("body-x") : undefined);
  const run = await runScriptsOnSessionReal(session, [`
    fetch("https://example.test/x")
      .catch(function () { return "rejected"; })
      .then(function (r) { return r.text(); })
      .then(function (b) { document.getElementById("a").setAttribute("data-via-catch", b); });
  `], transport, {});
  assert.equal(run.error, null);
  const a = [...session.dom.nodes.values()].find((n) => n.attrs?.get("id") === "a");
  assert.equal(a?.attrs?.get("data-via-catch"), "body-x", ".catch on guest fetch must pass through");
});

void test("guest fetch rejects on AbortSignal so timeout races surface as rejections", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><body><div id='a'></div></body></html>", "https://example.test/");
  const transport = (): Promise<Uint8Array | undefined> => new Promise(() => undefined);
  const run = await runScriptsOnSessionReal(session, [`
    const controller = new AbortController();
    Promise.race([
      fetch("https://example.test/slow", { signal: controller.signal }),
      new Promise(function (_r, reject) { setTimeout(function () { controller.abort(); reject(new Error("client-timeout")); }, 5); }),
    ]).then(function () {
      document.getElementById("a").setAttribute("data-outcome", "resolved");
    }, function (e) {
      document.getElementById("a").setAttribute("data-outcome", e && e.message === "client-timeout" ? "timeout-caught" : String(e && e.message));
    });
  `], transport, {});
  assert.equal(run.error, null);
  const a = [...session.dom.nodes.values()].find((n) => n.attrs?.get("id") === "a");
  assert.equal(a?.attrs?.get("data-outcome"), "timeout-caught",
    "abort must reject the fetch so the client's timeout branch wins the race cleanly");
});

void test("listener exceptions in DOMContentLoaded surface as uncaught errors", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><body></body></html>", "https://example.test/");
  const run = await runScriptsOnSessionReal(session, [`
    document.addEventListener("DOMContentLoaded", function () {
      throw new Error("dcl-listener-boom");
    });
  `], undefined, {});
  assert.ok(run.error !== null && run.error.includes("dcl-listener-boom"),
    "a throwing DCL listener must be reported, not swallowed");
});

void test("dynamic script fires load on the element after evaluation (webpack handshake)", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><body></body></html>", "https://example.test/");
  const browserFetch = (input: unknown): Promise<{
    ok: boolean; status: number; url: string;
    headers: { get: (name: unknown) => string | null; has: (name: unknown) => boolean };
    text: () => Promise<string>;
    json: () => Promise<unknown>;
    arrayBuffer: () => Promise<ArrayBuffer>;
  }> => {
    const href = String(input);
    return Promise.resolve({
      ok: true, status: 200, url: href,
      headers: { get: () => null, has: () => false },
      text: () => Promise.resolve("globalThis.chunkRan = true;"),
      json: () => Promise.resolve({}),
      arrayBuffer: () => Promise.resolve(new ArrayBuffer(0)),
    });
  };
  const run = await runScriptsOnSessionReal(session, [`
    globalThis.marks = [];
    const s = document.createElement("script");
    s.addEventListener("load", function () { globalThis.marks.push("load"); });
    s.addEventListener("error", function () { globalThis.marks.push("error"); });
    s.onload = function (event) {
      globalThis.marks.push(event.currentTarget === this ? "handler" : "wrong target");
    };
    globalThis.onloadRetained = !Object.hasOwn(s, "onload") && typeof s.onload === "function";
    s.src = "/chunk.js";
    document.head.appendChild(s);
  `], undefined, { browserFetch });
  assert.equal(run.error, null);
  await run.flushAsync!();
  assert.equal(JSON.stringify(run.sandbox?.["marks"]), '["load","handler"]');
  assert.equal(run.sandbox?.["onloadRetained"], true);
  assert.equal(Boolean(run.sandbox?.["chunkRan"]), true);
});

void test("guest console output is captured with levels and cross-realm errors", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><body></body></html>", "https://example.test/");
  const run = await runScriptsOnSessionReal(session, [`
    console.log("hello", 42);
    console.warn("careful");
    console.error(new TypeError("boom"));
    console.log("noise-1"); console.log("noise-2"); console.log("noise-3");
  `], undefined, {});
  assert.equal(run.error, null);
  const log = run.sandbox?.["__consoleLog"] as { level: string; message: string }[];
  assert.ok(Array.isArray(log));
  assert.ok(log.some((e) => e.level === "log" && e.message.includes("hello 42")));
  assert.ok(log.some((e) => e.level === "warn" && e.message === "careful"));
  assert.ok(log.some((e) => e.level === "error" && e.message.includes("TypeError: boom")),
    "cross-realm errors must format as name: message, not {}");
});

void test("matchMedia uses the real media-query evaluator", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><body></body></html>", "https://example.test/");
  const run = await runScriptsOnSessionReal(session, [`
    const known = matchMedia("(prefers-color-scheme), not all and (prefers-color-scheme)");
    const unknown = matchMedia("(prefers-color-scheme: 0), not all and (prefers-color-scheme: 0)");
    const broken = matchMedia("color)");
    globalThis.known = known.matches === true && known.media === "(prefers-color-scheme), not all and (prefers-color-scheme)";
    globalThis.unknown = unknown.matches === false;
    globalThis.broken = broken.media === "not all" && broken.matches === false;
    globalThis.wide = matchMedia("(min-width: 1000px)").matches === true;
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(Boolean(run.sandbox?.["known"]), true);
  assert.equal(Boolean(run.sandbox?.["unknown"]), true);
  assert.equal(Boolean(run.sandbox?.["broken"]), true);
  assert.equal(Boolean(run.sandbox?.["wide"]), true, "page viewport is 1280px wide");
});

void test("@media insertRule exposes a serialized mediaText", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<html><head><style id='s'></style></head><body></body></html>", "https://example.test/");
  const run = await runScriptsOnSessionReal(session, [`
    const sheet = document.getElementById("s").sheet;
    sheet.insertRule("@media (display-mode: browser) {}", 0);
    const rule = sheet.cssRules[0];
    globalThis.mediaText = rule.media.mediaText;
    globalThis.plain = sheet.cssRules.length;
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["mediaText"], "(display-mode: browser)");
});

void test("CSSOM edits update the active sheet without rewriting the owner's text", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><head><style id='s'>body { color: red; }</style></head><body></body></html>",
    "https://example.test/",
  );
  const run = await runScriptsOnSessionReal(session, [`
    const sheet = document.getElementById("s").sheet;
    globalThis.ownerIsStyle = sheet.ownerNode.getAttribute("id") === "s";
    globalThis.ruleCount = sheet.cssRules.length;
    globalThis.docSheetCount = document.styleSheets.length;
    const element = document.getElementById("s");
    sheet.insertRule("body { color: blue; }", 1);
    globalThis.afterInsert = [
      sheet === element.sheet,
      element.textContent,
      getComputedStyle(document.body).color,
    ];
    element.textContent = element.textContent;
    sheet.insertRule("body { color: green; }", 2);
    globalThis.afterReplace = [
      sheet !== element.sheet,
      sheet.ownerNode === null,
      getComputedStyle(document.body).color,
    ];
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(Boolean(run.sandbox?.["ownerIsStyle"]), true);
  assert.equal(Number(run.sandbox?.["ruleCount"]), 1);
  assert.equal(Number(run.sandbox?.["docSheetCount"]), 1);
  assert.deepEqual(Array.from(run.sandbox?.["afterInsert"] as unknown[]), [true, "body { color: red; }", "rgb(0, 0, 255)"]);
  assert.deepEqual(Array.from(run.sandbox?.["afterReplace"] as unknown[]), [true, true, "rgb(255, 0, 0)"]);
});

void test("document input attaches each stylesheet against the base available in parse order", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<!doctype html><body></body>", "https://example.test/article/index.html");
  const run = await runScriptsOnSessionReal(session, [`
    document.open();
    document.write('<!doctype html><style>#early { background-image: url(early.svg) }</style>');
    document.write('<base href="/assets/"><style>#late { background-image: url(late.svg) }</style>');
    document.write('<div id="early"></div><div id="late"></div>');
    document.close();
    document.querySelector("base").href = "/other/";
    globalThis.resources = JSON.stringify(["early", "late"].map(
      id => getComputedStyle(document.getElementById(id)).backgroundImage));
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["resources"], JSON.stringify([
    'url("https://example.test/article/early.svg")', 'url("https://example.test/assets/late.svg")',
  ]));
});


void test("SVG path metrics follow the cascade, hidden geometry, malformed tails and live updates", () => {
  const session = new FineSession(`<style>#curve { d: path("M0 0H30V40") }</style>
    <svg viewBox="0 0 100 100" style="display:none">
      <path id="curve" d="M0 0H10" pathLength="700"/>
      <circle id="circle" cx="20" cy="10" r="5"/>
      <rect id="empty"/>
    </svg>`);
  const result = runScript(session, `
    const path = document.getElementById("curve");
    const circle = document.getElementById("circle");
    const p = path.getPointAtLength(55);
    if (!(path instanceof SVGGeometryElement) || !(p instanceof DOMPoint) || p.x !== 30 || p.y !== 25 ||
        path.getTotalLength() !== 70) throw Error("path");
    path.removeAttribute("id");
    path.setAttribute("d", "M0 0L3\\f4L15. 20");
    if (path.getTotalLength() !== 5 || path.getPointAtLength(500).y !== 4) throw Error("prefix");
    circle.style.r = "10px";
    if (Math.abs(circle.getTotalLength() - 20 * Math.PI) > .05) throw Error("radius");
    let failure;
    try { document.getElementById("empty").getPointAtLength(0); } catch (e) { failure = e.name; }
    if (failure !== "InvalidStateError") throw Error("empty");
  `);
  assert.ok(result.mutations >= 3);
});

void test("selector queries stop at the first hit and preserve duplicates, scopes and static lists", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<main><i id=same class=item></i><i id=same class=item></i></main>", "https://example.test/");
  const run = await runScriptsOnSessionReal(session, [`
    const host = document.querySelector('main');
    const first = host.querySelector('.item');
    const snapshot = host.querySelectorAll('.item');
    const root = host.attachShadow({mode:'open'});
    root.innerHTML = '<span class=item></span>';
    const counts = [document.querySelectorAll('#same').length, root.querySelectorAll('.item').length];
    first.className = 'other';
    first.id = 'new';
    counts.push(host.querySelectorAll('.item').length, snapshot.length, document.querySelectorAll('#same').length);
    counts.push(Number(host.querySelector('i.other') === first), Number(document.querySelector('.item') === snapshot[1]));
    globalThis.result = counts.join(',');
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["result"], "2,1,1,2,1,1,1");
});

void test("size reads outside a positioned progress bar skip layout until its flow changes", () => {
  const session = new FineSession(`<!doctype html><div id="bar" style="position:relative;width:320px">
    <div id="progress" style="position:absolute;width:12px;height:8px">0</div></div>`);
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const { document, disposeDocumentResources } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const find = (id: string) => (document as { getElementById(id: string): {
    style: { width: string; position: string }; textContent: string; offsetWidth: number; clientWidth: number; offsetHeight: number;
  } }).getElementById(id);
  const bar = find("bar"), progress = find("progress");
  const layout = session.layoutSnapshot.bind(session);
  let count = 0;
  session.layoutSnapshot = options => { count++; return layout(options); };
  try {
    assert.equal(bar.clientWidth, 320);
    for (let i = 1; i <= 20; i++) {
      progress.style.width = i + "px";
      assert.equal(bar.offsetWidth, 320);
      progress.textContent = String(i);
      assert.equal(bar.clientWidth, 320);
    }
    assert.equal(count, 1);
    assert.equal(progress.offsetWidth, 20);
    assert.equal(count, 2);
    progress.style.position = "static";
    assert.equal(bar.offsetHeight, 8);
    assert.equal(count, 3);
  } finally { disposeDocumentResources?.(); }
});

void test("a first size read after a positioned edit uses published geometry only outside the changed subtree", () => {
  const session = new FineSession('<!doctype html><div id="track" style="position:relative;width:200px"><div id="thumb" style="position:absolute;width:10px">A</div></div>');
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const api = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const document = api.document as { getElementById(id: string): {
    firstChild: { nodeValue: string }; style: { width: string }; offsetWidth: number; clientWidth: number;
  } };
  try {
    const tree = session.layoutSnapshot(viewport);
    session.publishTextLayout(tree, viewport, id => session.layoutSnapshotStyle(tree, id) ?? session.computed(id));
    const track = document.getElementById("track");
    const thumb = document.getElementById("thumb");
    const layout = session.layoutSnapshot.bind(session);
    let layouts = 0;
    session.layoutSnapshot = options => { layouts++; return layout(options); };
    const original = session.geometryEpoch;
    let edits = 0;
    session.onMutation(change => { if (change.kind === "characterData") edits++; });
    thumb.firstChild.nodeValue = "A";
    assert.equal(edits, 1);
    assert.equal(session.geometryEpoch, original);
    thumb.style.width = "60px";
    assert.equal(track.clientWidth, 200);
    assert.equal(layouts, 0);
    assert.equal(thumb.offsetWidth, 60);
    assert.equal(layouts, 1);
    track.style.width = "260px";
    assert.equal(track.clientWidth, 260);
    assert.equal(layouts, 2);
  } finally { api.disposeDocumentResources(); }
});

void test("indexed DOM queries track id, class, mixed sibling ranks and moves while snapshots stay static", async () => {
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<main>" + Array.from({ length: 40 }, (_, i) =>
    (i % 2 ? "<b>" : "<i>") + i + (i % 2 ? "</b>" : "</i>") + " ").join("") + "</main>", "https://example.test/");
  const run = await runScriptsOnSessionReal(session, [`
    const parent = document.querySelector("main");
    const before = parent.querySelectorAll("*");
    const item = before[19];
    const checks = [];
    checks.push(item.matches("b:nth-child(20):nth-last-child(21):nth-of-type(10):nth-last-of-type(11)"));
    checks.push(parent.querySelectorAll(".chosen").length === 0 && document.getElementById("pin") === null);
    item.className = "chosen";
    item.id = "pin";
    checks.push(parent.querySelector(".chosen") === item && document.getElementById("pin") === item);
    checks.push(before[18].matches("i:has(+ .chosen)") && before[20].matches(".chosen + i"));
    parent.prepend(item);
    checks.push(item.matches("b:first-child:nth-of-type(1)") && document.querySelector("main > i:nth-child(2)") === before[0]);
    checks.push(before[19] === item && !(40 in before) && parent.querySelectorAll("*")[0] === item);
    item.removeAttribute("id");
    item.removeAttribute("class");
    checks.push(document.getElementById("pin") === null && parent.querySelector(".chosen") === null);
    globalThis.results = checks.join(",");
  `], undefined, {});
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["results"], Array(7).fill("true").join(","));
});

void test("unused metadata edits retain layout while nested class and attribute selectors still update", () => {
  const html = '<style>.wide .box{width:90px}.box{width:44px}main:not([data-small]) .box{height:28px}main[data-small] .box{height:12px}</style>' +
    '<main id="list">' + '<div class="box"></div>'.repeat(144) + '</main>';
  const session = new FineSession(html, "https://example.test/");
  const viewport = { width: 800, height: 600, scrollX: 0, scrollY: 0 };
  const { document, disposeDocumentResources } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const doc = document as { querySelector(selector: string): {
    offsetWidth: number; offsetHeight: number; className: string; setAttribute(name: string, value: string): void;
  } };
  const list = doc.querySelector("main");
  const box = doc.querySelector(".box");
  assert.equal(box.offsetWidth, 44);
  assert.equal(box.offsetHeight, 28);
  const epoch = session.layoutGeometryEpoch;
  list.className = "tracking";
  list.setAttribute("data-load", "complete");
  assert.equal(session.layoutGeometryEpoch, epoch);
  list.className = "tracking wide";
  assert.equal(box.offsetWidth, 90);
  list.setAttribute("data-small", "");
  assert.equal(box.offsetHeight, 12);
  disposeDocumentResources?.();
});

void test("cached geometry projects scrolling and keeps formatted feed updates local", () => {
  const session = new FineSession(`<!doctype html><style>
    body { margin:0 }
    header { position:sticky;top:0;height:30px }
    aside { position:fixed;top:6px;height:18px }
    section { display:flex;height:36.5px }
    section.wide { height:60.5px }
    span { width:48px }
    .wide span { width:80px }
  </style><header id="sticky"></header><aside id="fixed"></aside><main id="feed">
    ${Array.from({ length: 48 }, (_, i) => `<section id="r${i}"><span id="s${i}">${i}</span></section>`).join("\n  ")}
  </main>`);
  const viewport = { width: 600, height: 300, scrollX: 0, scrollY: 0 };
  const { document, globals, disposeDocumentResources } = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const snapshot = session.layoutSnapshot.bind(session);
  const trees: ReturnType<typeof snapshot>[] = [];
  session.layoutSnapshot = (...args) => {
    const tree = snapshot(...args);
    trees.push(tree);
    return tree;
  };
  type Element = { className: string; textContent: string; offsetWidth: number; offsetHeight: number; getBoundingClientRect(): { top: number } };
  const doc = document as { getElementById(id: string): Element };
  const scroll = globals["scrollTo"] as (x: number, y: number) => void;
  const feed = doc.getElementById("feed");
  const row = doc.getElementById("r3");
  const score = doc.getElementById("s3");
  const tail = doc.getElementById("r47");
  try {
    assert.equal(feed.offsetHeight, 1752);
    row.className = "wide";
    assert.equal(score.offsetWidth, 80);
    assert.equal(feed.offsetHeight, 1776);
    assert.equal(tail.getBoundingClientRect().top, 1769.5);
    assert.ok(retainedFragmentIndex(trees.at(-1)!));
    score.textContent = "New";
    assert.equal(score.offsetWidth, 80);
    assert.ok(retainedFragmentIndex(trees.at(-1)!));
    const count = trees.length;
    for (const y of [120, 440, 25, 0]) {
      scroll(0, y);
      assert.equal(tail.getBoundingClientRect().top, 1769.5 - y);
      assert.equal(doc.getElementById("sticky").getBoundingClientRect().top, 0);
      assert.equal(doc.getElementById("fixed").getBoundingClientRect().top, 6);
    }
    assert.equal(trees.length, count);
    row.className = "";
    assert.equal(feed.offsetHeight, 1752);
    assert.equal(score.offsetWidth, 48);
  } finally {
    disposeDocumentResources();
  }
});

void test("cached text ranges share one snapshot with box reads and refresh after edits or hiding", () => {
  const session = new FineSession('<!doctype html><div id="line" style="width:200px;font-size:16px">HELLO 23</div>');
  const viewport = { width: 500, height: 300, scrollX: 0, scrollY: 0 };
  const api = buildDocumentApi(session, { geometryMode: "cached", viewport: () => viewport });
  const doc = api.document as {
    getElementById(id: string): { firstChild: object; style: { fontSize: string }; offsetWidth: number };
    createRange(): {
      setStart(node: object, start: number): void;
      setEnd(node: object, end: number): void;
      getBoundingClientRect(): { width: number };
    };
  };
  const layout = session.layoutSnapshot.bind(session);
  let count = 0;
  session.layoutSnapshot = options => { count++; return layout(options); };
  try {
    const line = doc.getElementById("line");
    const range = doc.createRange();
    range.setStart(line.firstChild, 1);
    range.setEnd(line.firstChild, 4);
    const width = range.getBoundingClientRect().width;
    assert.ok(width > 0);
    assert.equal(line.offsetWidth, 200);
    assert.equal(range.getBoundingClientRect().width, width);
    assert.equal(count, 1);
    line.style.fontSize = "24px";
    assert.equal(line.offsetWidth, 200);
    const larger = range.getBoundingClientRect().width;
    assert.ok(larger > width);
    assert.equal(count, 3);
    api.setHidden?.(true);
    api.setHidden?.(false);
    assert.equal(range.getBoundingClientRect().width, larger);
    assert.equal(count, 4);
  } finally { api.disposeDocumentResources?.(); }
});

void test("definite flow queries defer descendants, update cumulative heights and fall back on intrinsic sizing", () => {
  const html = `<!doctype html><style>
    body { margin:0 }
    main { width:500px; padding:5px 8px; border:2px solid }
    section { display:flex; gap:3px; height:30.5px }
    section:nth-child(even) { height:42px }
    main section.big { height:58px }
    span { width:100px }
    .big .second { width:140px }
    main section.wrap { height:auto }
  </style><main id="list">${Array.from({length:40}, (_, i) =>
    `<section id="r${i}"><span>A</span><span class="second" id="s${i}">A longer label ${i}</span></section>`).join("\n")}</main>`;
  type Item = { offsetHeight: number; offsetWidth: number; clientHeight: number; className: string;
    textContent: string; getBoundingClientRect(): { top: number; left: number; width: number; height: number } };
  function setup(mode: "cached" | "full") {
    const session = new FineSession(html);
    const api = buildDocumentApi(session, { geometryMode: mode });
    const get = (id: string) => (api.document as { getElementById(id: string): Item }).getElementById(id);
    const original = session.layoutSnapshot.bind(session);
    let calls = 0;
    session.layoutSnapshot = (...args) => { calls++; return original(...args); };
    const read = () => [get("list").offsetHeight, get("list").clientHeight, get("s9").offsetWidth,
      get("r31").getBoundingClientRect().top, get("s9").getBoundingClientRect().left, get("s9").offsetHeight];
    return { get, read, calls: () => calls, dispose: api.disposeDocumentResources };
  }
  const fast = setup("cached"), full = setup("full");
  try {
    assert.deepEqual(fast.read(), full.read());
    for (const view of [fast, full]) {
      view.get("r27").className = "big";
      view.get("r9").className = "big";
      view.get("s9").textContent = "新标题";
      view.get("r0").className = "big";
    }
    assert.deepEqual(fast.read(), full.read());
    assert.equal(fast.calls(), 0);
    for (const view of [fast, full]) view.get("r9").className = "wrap";
    assert.deepEqual(fast.read(), full.read());
    assert.equal(fast.calls(), 1);
  } finally {
    fast.dispose();
    full.dispose();
  }
});

void test("element methods share their document prototype and resolve the receiver on every call", () => {
  const first = buildDocumentApi(new FineSession("<div id=a></div><span id=b></span>"));
  const other = buildDocumentApi(new FineSession("<div id=c></div>"));
  type Element = { getAttribute: (name: string) => string | null; className: string };
  const get = (doc: unknown, id: string) => (doc as { getElementById(key: string): Element }).getElementById(id);
  try {
    const a = get(first.document, "a"), b = get(first.document, "b"), c = get(other.document, "c");
    assert.equal(a.getAttribute, b.getAttribute);
    assert.notEqual(a.getAttribute, c.getAttribute);
    assert.equal(a.getAttribute.call(b, "id"), "b");
    assert.throws(() => a.getAttribute.call(c, "id"));
    a.className = "changed";
    assert.equal(b.className, "");
    assert.equal(a.getAttribute("class"), "changed");
  } finally {
    first.disposeDocumentResources();
    other.disposeDocumentResources();
  }
});
