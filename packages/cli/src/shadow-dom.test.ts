/**
 * Shadow DOM v1 (RFC 0018): attachShadow modes, slot assignment + slotchange,
 * composed-tree layout, scoped stylesheets (:host / no leak), event
 * retargeting + composed/composedPath, and CE-in-shadow lifecycle.
 *
 * Built by `tsc` then run with: `node --test packages/cli/dist/*.test.js`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { FragmentId } from "@browser-engine/ir";

import { FineSession } from "./fine.js";
import { runScriptsOnSession } from "./event-loop.js";

const DOC = '<html><body><div id="h"><span id="a" slot="x">A</span><b id="b">B</b></div></body></html>';

const run = (session: FineSession, src: string): string => {
  const r = runScriptsOnSession(session, [src]);
  assert.equal(r.error, null);
  return JSON.stringify((r.sandbox as Record<string, unknown>)["__r"]);
};

void test("autonomous custom elements can declare reactive properties named like built-in control fields", () => {
  const out = run(new FineSession('<item-panel></item-panel><input list="options"><datalist id="options"></datalist>'), `
    class ItemPanel extends HTMLElement {
      set list(value) { this.items = value; }
      get list() { return this.items; }
      constructor() {
        super();
        this.list = ['reply'];
        this.type = 1;
        this.data = { value: 2 };
        this.value = 'draft';
        this.height = 16;
        this.size = { width: 16, height: 16 };
      }
    }
    customElements.define('item-panel', ItemPanel);
    const panel = document.querySelector('item-panel');
    const input = document.querySelector('input');
    __r = [panel.list, panel.type, panel.data, panel.value, panel.height, panel.size.width,
      input.list.id, input.hasAttributes(), panel.hasAttributes()];
  `);
  assert.equal(out, JSON.stringify([["reply"], 1, { value: 2 }, "draft", 16, 16, "options", true, false]));
});

void test("template fragments preserve the order of elements, bindings, and comment sentinels", () => {
  const out = run(new FineSession(DOC), `
    const template = document.createElement('template');
    template.innerHTML = ' <reply-item .data$lit$="marker"></reply-item><!--part--><style>p{color:red}</style><hr>';
    const root = document.importNode(template.content, true);
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_COMMENT);
    const item = walker.nextNode();
    __r = [item.tagName, item.getAttribute('.data$lit$'), walker.nextNode().data,
      walker.nextNode().tagName, walker.nextNode().tagName, walker.nextNode()];
  `);
  assert.equal(out, JSON.stringify(["REPLY-ITEM", "marker", "part", "STYLE", "HR", null]));
});

void test("a nested shadow host inherits its own scoped defaults, with inline overrides", () => {
  const session = new FineSession(`<outer-panel><template shadowrootmode="open">
    <inner-menu><template shadowrootmode="open">
      <style>:host{--menu-display:none} #options{display:var(--menu-display)}</style>
      <ul id="options"><li>Reply</li></ul>
    </template></inner-menu>
  </template></outer-panel>`);
  const menu = [...session.dom.nodes.values()].find((node) => node.tag === "inner-menu");
  const options = [...session.dom.nodes.values()].find((node) => node.attrs?.get("id") === "options");
  assert.ok(menu && options);
  assert.equal(session.computed(options.id)["display"], "none");
  session.setAttribute(menu.id, "style", "--menu-display:block");
  assert.equal(session.computed(options.id)["display"], "block");
});

void test("attachShadow: open/closed modes, host/instanceof, double-attach + bad-host errors", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const h = document.getElementById("h");
    const sr = h.attachShadow({ mode: "open" });
    log.push("sr:" + (sr instanceof ShadowRoot) + ":" + (sr.host === h) + ":" + (h.shadowRoot === sr));
    try { h.attachShadow({ mode: "open" }); } catch (e) { log.push("double:" + e.name); }
    const bad = document.createElement("input");
    try { bad.attachShadow({ mode: "open" }); } catch (e) { log.push("badhost:" + e.name); }
    const c = document.createElement("section");
    const csr = c.attachShadow({ mode: "closed" });
    log.push("closed:" + (c.shadowRoot === null) + ":" + (csr instanceof ShadowRoot) + ":" + csr.mode);
    __r = log;
    `,
  );
  assert.equal(
    out,
    JSON.stringify([
      "sr:true:true:true",
      "double:NotSupportedError",
      "badhost:NotSupportedError",
      "closed:true:true:closed",
    ]),
  );
});

void test("slot assignment: named/default slots, assignedNodes, assignedSlot, fallback content", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const sr = document.getElementById("h").attachShadow({ mode: "open" });
    sr.innerHTML = '<div><slot name="x" id="sx"></slot><slot id="sd"><i id="fb">FALLBACK</i></slot></div>';
    const sx = sr.querySelector("#sx");
    const sd = sr.querySelector("#sd");
    log.push("sx:" + sx.assignedNodes().length + ":" + sx.assignedNodes()[0].id);
    log.push("sd:" + sd.assignedNodes().length + ":" + sd.assignedNodes()[0].tagName);
    log.push("slotof:" + (document.getElementById("a").assignedSlot === sx) + ":" + (document.getElementById("b").assignedSlot === sd));
    log.push("els:" + sd.assignedElements().length);
    // fallback: a named slot nobody matches shows its own children
    sr.innerHTML += '<slot name="zzz" id="sz"><u id="fb2">F2</u></slot>';
    log.push("fallback:" + sr.querySelector("#sz").assignedNodes().length);
    __r = log;
    `,
  );
  assert.equal(
    out,
    JSON.stringify(["sx:1:a", "sd:1:B", "slotof:true:true", "els:1", "fallback:0"]),
  );
});

void test("composed-tree layout: host renders shadow children, slot draws slotted content", () => {
  const session = new FineSession(
    '<html><body><div id="h" style="width:300px"><span id="a">LIGHT</span></div></body></html>',
  );
  const r = runScriptsOnSession(session, [
    `
    const sr = document.getElementById("h").attachShadow({ mode: "open" });
    sr.innerHTML = '<div id="si" style="height:50px"><slot></slot></div><b id="after">TAIL</b>';
    __r = true;
    `,
  ]);
  assert.equal(r.error, null);
  const dom = session.dom;
  const find = (pred: (n: { tag?: string; kind: string; attrs?: ReadonlyMap<string, string>; text?: string }) => boolean): number | undefined => {
    for (const [id, n] of dom.nodes) if (pred(n)) return id;
    return undefined;
  };
  const si = find((n) => n.attrs?.get("id") === "si")!;
  const after = find((n) => n.kind === "text" && n.text === "TAIL")!;
  const light = find((n) => n.kind === "text" && n.text === "LIGHT")!;
  const tree = session.layoutTree();
  const boxes = new Map<number, { y: number; width: number; height: number }>();
  const visit = (id: FragmentId, originY: number): void => {
    const fragment = tree.fragments.get(id);
    if (fragment === undefined) return;
    const { borderBox, marginBox } = fragment.box;
    boxes.set(fragment.node, { y: originY + borderBox.y, width: borderBox.width, height: borderBox.height });
    for (const child of fragment.children) visit(child, originY + marginBox.y);
  };
  visit(tree.root, 0);
  const fSi = boxes.get(si)!;
  const fLight = boxes.get(light)!;
  const fAfter = boxes.get(after)!;
  assert.equal(fSi.width, 300);
  assert.equal(fSi.height, 50);
  assert.ok(Math.abs(fLight.y - fSi.y) < 1, `light y=${fLight.y} vs si y=${fSi.y}`);
  assert.ok(fAfter.y >= fSi.y + fSi.height, `after y=${fAfter.y}`);
});

void test("style scoping: shadow sheets style shadow nodes only; :host reaches the host", () => {
  const session = new FineSession(
    '<html><body><style>.inner { color: red }</style><div id="h"><span id="a">A</span></div><div id="plain"><span class="inner" id="o">O</span></div></body></html>',
  );
  const r = runScriptsOnSession(session, [
    `
    const sr = document.getElementById("h").attachShadow({ mode: "open" });
    sr.innerHTML = '<style>:host { outline-style: solid } .inner { color: blue; font-weight: normal }</style><div class="inner" id="si"><slot></slot></div>';
    __r = true;
    `,
  ]);
  assert.equal(r.error, null);
  const dom = session.dom;
  const findId = (pred: (n: { tag?: string; kind: string; attrs?: ReadonlyMap<string, string>; parent: unknown }) => boolean): number => {
    for (const [id, n] of dom.nodes) if (pred(n)) return id;
    throw new Error("not found");
  };
  const inShadow = (n: { parent: unknown }): boolean => {
    let c = n.parent as number | null;
    while (c !== null) {
      const p = dom.nodes.get(c as never);
      if (p?.tag === "#shadow-root") return true;
      c = p?.parent ?? null;
    }
    return false;
  };
  const siId = findId((n) => n.attrs?.get("id") === "si" && inShadow(n));
  const oId = findId((n) => n.attrs?.get("id") === "o");
  const hId = findId((n) => n.attrs?.get("id") === "h");
  const csSi = session.computed(siId as never);
  const csO = session.computed(oId as never);
  const csH = session.computed(hId as never);
  assert.deepEqual(csSi.color, { r: 0, g: 0, b: 255, a: 1 }, "shadow .inner is blue");
  assert.equal(csSi["fontWeight"], 400, "shadow font-weight beats nothing — document div rule must not leak");
  assert.deepEqual(csO.color, { r: 255, g: 0, b: 0, a: 1 }, "document .inner is red — shadow sheet did not leak out");
  assert.equal(csH["outlineStyle"], "solid", ":host rule applied to host");
});

void test("live layout snapshots preserve scoped sizes and use the current viewport", () => {
  const session = new FineSession(`<style>#h::part(box) { height: 30px }</style><div id="h"><i slot="item" id="item"></i></div>`);
  const rects = run(session, `
    const host = document.getElementById('h');
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML = '<style>:host { width: 320px } .box { width: 25vw; height: 50px } ::slotted(i) { display: block; width: 72px; height: 12px }</style><div class="box" part="box"><slot name="item"></slot></div>';
    const hostRect = host.getBoundingClientRect();
    const shadowRect = root.querySelector('.box').getBoundingClientRect();
    __r = [hostRect.width, shadowRect.width, shadowRect.height, document.getElementById('item').getBoundingClientRect().width];
  `);
  assert.deepEqual(JSON.parse(rects), [320, 200, 30, 72]);
  const snapshot = session.layoutSnapshot({ width: 1000, height: 600, scrollY: 0 });
  const box = [...session.dom.nodes.values()].find((node) => node.attrs?.get("part") === "box");
  const fragment = [...snapshot.fragments.values()].find((entry) => entry.node === box?.id);
  assert.equal(fragment?.box.borderBox.width, 250);
});

void test("inline edits refresh inherited dimensions and styles selected via the style attribute", () => {
  const inherited = new FineSession('<div id="host" style="font-size: 20px"><div id="child" style="width:2em"></div></div>');
  const sizes = run(inherited, `
    const host = document.getElementById('host');
    const child = document.getElementById('child');
    const before = child.offsetWidth;
    host.style.setProperty('font-size', '40px');
    __r = [before, child.offsetWidth];
  `);
  assert.deepEqual(JSON.parse(sizes), [40, 80]);

  const sibling = new FineSession('<style>#target { width:40px } #trigger[style] + #target { width:80px }</style><div id="trigger"></div><div id="target"></div>');
  const widths = run(sibling, `
    const trigger = document.getElementById('trigger');
    const target = document.getElementById('target');
    const before = target.offsetWidth;
    trigger.style.color = 'red';
    __r = [before, target.offsetWidth];
  `);
  assert.deepEqual(JSON.parse(widths), [40, 80]);
});

void test("event scoping: non-composed trapped at shadow root; composed retargets to host", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const sr = document.getElementById("h").attachShadow({ mode: "open" });
    sr.innerHTML = '<div id="si"><slot name="x"></slot></div>';
    const inner = sr.querySelector("#si");
    let docTarget = null, srTarget = null, plen = 0;
    document.body.addEventListener("evt", (e) => { docTarget = e.target && e.target.id; });
    sr.addEventListener("evt", (e) => { srTarget = e.target && e.target.id; plen = e.composedPath().length; });
    inner.dispatchEvent(new Event("evt", { bubbles: true }));               // non-composed
    log.push("nc:" + docTarget + "/" + srTarget + "/" + plen);
    docTarget = null;
    inner.dispatchEvent(new Event("evt", { bubbles: true, composed: true })); // composed
    log.push("c:" + docTarget + "/" + srTarget);
    // same-scope listeners see the real target; document sees the HOST.
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["nc:null/si/2", "c:h/si"]));
});

void test("slotted-node events propagate through the flattened tree", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const sr = document.getElementById("h").attachShadow({ mode: "open" });
    sr.innerHTML = '<div id="wrap"><slot name="x" id="sx"></slot></div>';
    const a = document.getElementById("a"); // light child, slot="x"
    sr.querySelector("#wrap").addEventListener("evt", (e) => log.push("wrap:" + e.target.id));
    sr.addEventListener("evt", (e) => log.push("sr:" + e.target.id));
    a.dispatchEvent(new Event("evt", { bubbles: true, composed: true }));
    __r = log;
    `,
  );
  // Flattened-tree routing (DOM spec): a slotted light child's shadow-
  // including parent is its <slot>, so the path runs a→slot→wrap→shadowroot
  // →host→body→…. Listeners inside the shadow tree see the UNretargeted
  // target "a" (slotted content is visible to its slot's tree scope).
  assert.equal(out, JSON.stringify(["wrap:a", "sr:a"]));
});

void test("slotchange fires when assignment changes; CE inside shadow gets lifecycle", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const sr = document.getElementById("h").attachShadow({ mode: "open" });
    sr.innerHTML = '<slot name="x" id="sx"></slot><x-ins id="c"></x-ins>';
    class XIns extends HTMLElement {
      connectedCallback() { log.push("conn"); }
      disconnectedCallback() { log.push("disc"); }
    }
    customElements.define("x-ins", XIns);
    const sx = sr.querySelector("#sx");
    sx.addEventListener("slotchange", () => log.push("slotchange"));
    const a = document.getElementById("a");
    a.setAttribute("slot", "y");       // leaves slot x → change
    queueMicrotask(() => {
      a.setAttribute("slot", "x");     // returns → change
      setTimeout(() => {
        document.body.removeChild(document.getElementById("h"));
        setTimeout(() => { __r = log; }, 0);
      }, 0);
    });
    `,
  );
  // innerHTML: x-ins upgrades+connects (and slot gains its assignment → one
  // slotchange); reassign out → slotchange; back → slotchange; removal → disc.
  const entries = JSON.parse(out) as string[];
  assert.equal(entries.filter((e) => e === "conn").length, 1);
  assert.equal(entries.filter((e) => e === "disc").length, 1);
  assert.ok(entries.filter((e) => e === "slotchange").length >= 2, `slotchanges: ${entries.join(",")}`);
  assert.equal(entries[0], "conn");
  assert.equal(entries[entries.length - 1], "disc");
});

void test("getRootNode + composed flag on ShadowRoot accessors", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const sr = document.getElementById("h").attachShadow({ mode: "open" });
    sr.innerHTML = '<p id="ip">T</p>';
    const ip = sr.querySelector("#ip");
    log.push("root:" + (ip.getRootNode() === sr) + ":" + (ip.getRootNode({ composed: true }) === document));
    log.push("lightroot:" + (document.getElementById("a").getRootNode() === document));
    log.push("docget:" + (document.querySelector("#ip") === null) + ":" + (sr.getElementById("ip") === ip));
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["root:true:true", "lightroot:true", "docget:true:true"]));
});

void test("assignedNodes({ flatten: true }) walks nested slots and uses fallback", () => {
  const out = run(
    new FineSession("<!doctype html><div id='outer'></div>"),
    `
    const log = [];
    const outer = document.getElementById("outer");
    const outerShadow = outer.attachShadow({ mode: "open" });
    const innerHost = document.createElement("div");
    const outerSlot = document.createElement("slot");
    outerSlot.id = "outerSlot";
    const fallback = document.createElement("em");
    fallback.id = "fb";
    outerSlot.appendChild(fallback);
    innerHost.appendChild(outerSlot);
    outerShadow.appendChild(innerHost);
    const innerShadow = innerHost.attachShadow({ mode: "open" });
    const innerSlot = document.createElement("slot");
    innerSlot.id = "innerSlot";
    innerShadow.appendChild(innerSlot);
    const leaf = document.createElement("span");
    leaf.id = "leaf";
    outer.appendChild(leaf);
    const ids = (list) => list.map((n) => n.id || n.nodeName).join(",");
    log.push("plain:" + ids(innerSlot.assignedNodes()));
    log.push("flat:" + ids(innerSlot.assignedNodes({ flatten: true })));
    log.push("els:" + ids(innerSlot.assignedElements({ flatten: true })));
    log.push("off:" + ids(innerSlot.assignedNodes({ flatten: false })));
    outer.removeChild(leaf);
    log.push("fallback:" + ids(innerSlot.assignedNodes({ flatten: true })));
    log.push("plain-left:" + ids(innerSlot.assignedNodes()));
    outer.appendChild(document.createTextNode("T"));
    const flat = innerSlot.assignedNodes({ flatten: true });
    log.push("text:" + flat.length + ":" + flat[0].data + ":" + innerSlot.assignedElements({ flatten: true }).length);
    const loose = document.createElement("slot");
    log.push("loose:" + loose.assignedNodes({ flatten: true }).length);
    __r = log;
    `,
  );
  assert.equal(
    out,
    JSON.stringify([
      "plain:outerSlot",
      "flat:leaf",
      "els:leaf",
      "off:outerSlot",
      "fallback:fb",
      "plain-left:outerSlot",
      "text:1:T:0",
      "loose:0",
    ]),
  );
});

void test("declarative shadow DOM: parser attaches open/closed roots; innerHTML does not", () => {
  const session = new FineSession(
    '<!doctype html><div id="h"><span id="a" slot="x">A</span>' +
      '<template shadowrootmode="OPEN"><style>:host { outline-style: solid } #in { color: blue }</style>' +
      '<slot name="x" id="sx"></slot><b id="in">IN</b></template>' +
      '<template shadowrootmode="open"><i id="second">S</i></template></div>' +
      '<section id="c"><template shadowrootmode="closed"><u id="hid">H</u></template></section>',
  );
  const out = run(
    session,
    `
    const log = [];
    const h = document.getElementById("h");
    const sr = h.shadowRoot;
    const sx = sr.querySelector("#sx");
    log.push("open:" + (sr instanceof ShadowRoot) + ":" + sr.mode + ":" + (sr.host === h));
    log.push("slot:" + sx.assignedNodes().length + ":" + sx.assignedNodes()[0].id);
    log.push("slotted:" + (document.getElementById("a").assignedSlot === sx));
    log.push("hidden:" + (document.getElementById("in") === null) + ":" + (h.querySelector("#in") === null) + ":" + sr.querySelector("#in").textContent);
    const second = h.querySelector("template");
    log.push("second:" + (second.querySelector("#second") === null) + ":" + second.content.querySelector("#second").id);
    const c = document.getElementById("c");
    log.push("closed:" + (c.shadowRoot === null) + ":" + (document.getElementById("hid") === null));
    const box = document.createElement("div");
    document.body.appendChild(box);
    box.innerHTML = '<span id="s"><template shadowrootmode="open"><b id="b">B</b></template></span>';
    const s = box.querySelector("#s");
    log.push("inner:" + (s.shadowRoot === null) + ":" + (s.querySelector("#b") === null) + ":" +
      s.querySelector("template").content.querySelector("#b").id);
    __r = log;
    `,
  );
  assert.equal(
    out,
    JSON.stringify([
      "open:true:open:true",
      "slot:1:a",
      "slotted:true",
      "hidden:true:true:IN",
      "second:true:second",
      "closed:true:true",
      "inner:true:true:b",
    ]),
  );
  const dom = session.dom;
  const findId = (pred: (n: { tag?: string; attrs?: ReadonlyMap<string, string>; parent: unknown }) => boolean): number => {
    for (const [id, n] of dom.nodes) if (pred(n)) return id;
    throw new Error("not found");
  };
  const inShadow = (n: { parent: unknown }): boolean => {
    let cur = n.parent as number | null;
    while (cur !== null) {
      const p = dom.nodes.get(cur as never);
      if (p?.tag === "#shadow-root") return true;
      cur = p?.parent ?? null;
    }
    return false;
  };
  const inId = findId((n) => n.attrs?.get("id") === "in" && inShadow(n));
  const hId = findId((n) => n.attrs?.get("id") === "h");
  assert.deepEqual(session.computed(inId as never).color, { r: 0, g: 0, b: 255, a: 1 });
  assert.equal(session.computed(hId as never)["outlineStyle"], "solid");
  const closed = findId((n) => n.tag === "#shadow-root" && n.attrs?.get("mode") === "closed");
  assert.equal(dom.nodes.get(closed as never)?.parent, findId((n) => n.attrs?.get("id") === "c"));
});

void test("shadow style.sheet is listed on the shadow root and insertRule restyles it", () => {
  const session = new FineSession(
    "<!doctype html><head><style id='doc'>p { color: black }</style></head><body><div id='h'></div></body>",
  );
  const out = run(
    session,
    `
    const host = document.getElementById("h");
    const sr = host.attachShadow({ mode: "open" });
    const style = document.createElement("style");
    style.textContent = ".inner { color: red }";
    sr.appendChild(style);
    const inner = document.createElement("div");
    inner.id = "inner";
    inner.className = "inner";
    sr.appendChild(inner);
    const nestedHost = document.createElement("div");
    const nested = nestedHost.attachShadow({ mode: "open" });
    const nestedStyle = document.createElement("style");
    nestedStyle.textContent = ".x { color: green }";
    nested.appendChild(nestedStyle);
    sr.appendChild(nestedHost);
    const log = [];
    log.push("same:" + (style.sheet === sr.styleSheets[0]));
    log.push("owner:" + (style.sheet.ownerNode === style));
    log.push("rule:" + style.sheet.cssRules[0].cssText.includes("red"));
    log.push("count:" + sr.styleSheets.length);
    log.push("nested:" + nested.styleSheets.length + ":" + (nested.styleSheets[0] === nestedStyle.sheet));
    const docIds = [...document.styleSheets].map((s) => s.ownerNode && s.ownerNode.id);
    log.push("doc:" + docIds.join(","));
    style.sheet.insertRule(".inner { color: blue }", 1);
    log.push("text:" + style.textContent);
    __r = log;
    `,
  );
  assert.equal(
    out,
    JSON.stringify([
      "same:true",
      "owner:true",
      "rule:true",
      "count:1",
      "nested:1:true",
      "doc:doc",
      "text:.inner { color: red }",
    ]),
  );
  let innerId: number | undefined;
  for (const [id, node] of session.dom.nodes) {
    if (node.attrs?.get("id") === "inner") innerId = id;
  }
  assert.ok(innerId !== undefined);
  assert.deepEqual(session.computed(innerId as never).color, { r: 0, g: 0, b: 255, a: 1 });
});

void test("adoptNode moves shadow trees into the destination document", () => {
  const out = run(
    new FineSession("<!doctype html><body></body>"),
    `
    const log = [];
    const other = document.implementation.createHTMLDocument("elsewhere");
    class InShadow extends HTMLElement {
      adoptedCallback(oldDoc, newDoc) {
        log.push("inner:" + (oldDoc === document) + ":" + (newDoc === other) + ":" + (this.ownerDocument === newDoc));
      }
    }
    customElements.define("in-shadow", InShadow);
    const host = document.createElement("div");
    document.body.appendChild(host);
    const sr = host.attachShadow({ mode: "open" });
    const inner = document.createElement("in-shadow");
    const text = document.createTextNode("t");
    inner.appendChild(text);
    sr.appendChild(inner);
    other.adoptNode(host);
    log.push("host:" + (host.ownerDocument === other) + ":" + (host.parentNode === null));
    log.push("sr:" + (sr.ownerDocument === other));
    log.push("inner-owner:" + (inner.ownerDocument === other) + ":" + (inner.parentNode === sr));
    log.push("text-owner:" + (text.ownerDocument === other));
    const pulled = document.createElement("span");
    sr.appendChild(pulled);
    log.push("pulled-in:" + (pulled.ownerDocument === other));
    document.adoptNode(pulled);
    log.push("pulled-out:" + (pulled.ownerDocument === document) + ":" + (pulled.parentNode === null) + ":" + (sr.contains(pulled) === false));
    const host2 = other.createElement("section");
    const sr2 = host2.attachShadow({ mode: "open" });
    log.push("new-root:" + (sr2.ownerDocument === other));
    let shadowErr = "no";
    try { other.adoptNode(sr); } catch (e) { shadowErr = e.name; }
    log.push("root:" + shadowErr);
    __r = log;
    `,
  );
  assert.equal(
    out,
    JSON.stringify([
      "inner:true:true:true",
      "host:true:true",
      "sr:true",
      "inner-owner:true:true",
      "text-owner:true",
      "pulled-in:true",
      "pulled-out:true:true:true",
      "new-root:true",
      "root:NotSupportedError",
    ]),
  );
});

void test("::slotted, ::part, and :host-context match across the shadow boundary", () => {
  const session = new FineSession(
    "<!doctype html><style>" +
      "span.lit { color: red }" +
      "::part(tab) { color: blue }" +
      "::part(btn) { outline-style: solid }" +
      "::part(one) { color: blue }" +
      "::part(two) { color: blue !important }" +
      "</style>" +
      "<body class='dark'>" +
      "<div id='h'>" +
      "<span id='a' class='lit'>A</span><span id='c'>C</span><b id='b' slot='x'>B</b>" +
      "<template shadowrootmode='open'>" +
      "<style>" +
      "::slotted(span) { color: blue }" +
      "slot[name=x]::slotted(b) { outline-style: solid }" +
      "</style>" +
      "<span id='inside'>I</span><slot></slot><slot name='x'></slot>" +
      "</template></div>" +
      "<div id='part'>" +
      "<template shadowrootmode='open'><span id='p' part='tab'>P</span><b id='q'>Q</b></template>" +
      "</div>" +
      "<div id='outer'>" +
      "<template shadowrootmode='open'>" +
      "<div id='inner' exportparts='tab:btn'><template shadowrootmode='open'>" +
      "<span id='deep' part='tab'>D</span></template></div></template></div>" +
      "<div id='beat'>" +
      "<template shadowrootmode='open'><style>span { color: red }</style>" +
      "<span id='p1' part='one'>1</span></template></div>" +
      "<div id='imp'>" +
      "<template shadowrootmode='open'><style>span { color: red !important }</style>" +
      "<span id='p2' part='two'>2</span></template></div>" +
      "<div id='hc'>" +
      "<template shadowrootmode='open'><style>" +
      ":host-context(.dark) { outline-style: dashed }" +
      ":host-context(.dark) > .inner { color: blue }" +
      ":host-context(.missing) > .inner { font-style: italic }" +
      "</style><div class='inner' id='hin'>x</div></template></div>" +
      "</body>",
  );
  const dom = session.dom;
  const idOf = (want: string): number => {
    for (const [id, n] of dom.nodes) if (n.attrs?.get("id") === want) return id;
    throw new Error(`missing #${want}`);
  };
  const color = (want: string) => session.computed(idOf(want) as never).color;
  const blue = { r: 0, g: 0, b: 255, a: 1 };
  const red = { r: 255, g: 0, b: 0, a: 1 };
  const black = { r: 0, g: 0, b: 0, a: 1 };
  assert.deepEqual(color("a"), red, "document author rule beats ::slotted");
  assert.deepEqual(color("c"), blue, "::slotted(span) styles the assigned element");
  assert.deepEqual(color("inside"), black, "::slotted does not style shadow-tree spans");
  assert.equal(session.computed(idOf("b") as never)["outlineStyle"], "solid");
  assert.deepEqual(color("b"), black, "named ::slotted(b) does not paint span's color");
  assert.deepEqual(color("p"), blue, "::part(tab) styles the part from outside");
  assert.equal(session.computed(idOf("q") as never)["outlineStyle"], "none");
  assert.deepEqual(color("deep"), black, "unexported part name is not visible outside");
  assert.equal(session.computed(idOf("deep") as never)["outlineStyle"], "solid", "exportparts forwards tab as btn");
  assert.deepEqual(color("p1"), blue, "::part normal beats the shadow's own author rule");
  assert.deepEqual(color("p2"), red, "shadow !important beats ::part !important");
  assert.equal(session.computed(idOf("hc") as never)["outlineStyle"], "dashed");
  assert.deepEqual(color("hin"), blue, ":host-context() > .inner crosses the featureless shadow root");
  assert.equal(session.computed(idOf("hin") as never)["fontStyle"], "normal");
});

void test("clonable shadow roots preserve their flags and subtree for shallow and deep clones", () => {
  const session = new FineSession('<div id="host"><span>light</span><template shadowrootmode="open" shadowrootclonable shadowrootserializable><b>shadow</b></template></div>');
  const out = run(session, `
    const host = document.getElementById('host');
    const shallow = host.cloneNode();
    const deep = host.cloneNode(true);
    const created = document.createElement('div');
    const root = created.attachShadow({mode:'open',clonable:true,delegatesFocus:true});
    root.innerHTML = '<i>created</i>';
    const cloned = document.importNode(created, false);
    const ordinary = document.createElement('div');
    ordinary.attachShadow({mode:'open'}).textContent = 'ordinary';
    __r = [host.shadowRoot.clonable, shallow.children.length, shallow.shadowRoot.textContent,
      deep.children.length, deep.shadowRoot.textContent, deep.shadowRoot.serializable,
      shallow.shadowRoot !== host.shadowRoot, cloned.shadowRoot.textContent,
      cloned.shadowRoot.delegatesFocus, ordinary.cloneNode(true).shadowRoot === null];
  `);
  assert.equal(out, JSON.stringify([true, 0, "shadow", 1, "shadow", true, true, "created", true, true]));
});

void test("adopted sheets stay live, scope host selectors and share edits across roots", () => {
  const out = run(new FineSession(DOC), `
    const h = document.getElementById('h');
    const root = h.attachShadow({mode:'open'});
    root.innerHTML = '<div id="inside"><span></span></div>';
    const item = root.getElementById('inside');
    item.attachShadow({mode:'open'});
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(':host, span {min-height:68px} div {width:82px}');
    root.adoptedStyleSheets = [sheet];
    const view = document.adoptedStyleSheets;
    view.push(sheet);
    const read = e => getComputedStyle(e).width;
    const result = [getComputedStyle(h).minHeight, getComputedStyle(item).minHeight, read(h), read(item)];
    sheet.replaceSync('div {width:105px}');
    result.push(read(item),read(h));
    view.pop();
    result.push(read(item), view === document.adoptedStyleSheets, root.styleSheets.length);
    sheet.disabled = true;
    result.push(read(item) !== '105px');
    __r = result;
  `);
  assert.deepEqual(JSON.parse(out), ["68px", "0px", "82px", "82px", "105px", "105px", "105px", true, 0, true]);
});
