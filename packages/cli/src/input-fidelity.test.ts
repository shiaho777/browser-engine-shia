/**
 * Input fidelity (RFC 0020): typed platform events (PointerEvent family
 * through real guest classes, `isTrusted` on engine dispatch), the host's
 * UI-input synthesis surface (`run.ui`), focus machinery (focus/blur/
 * activeElement/hasFocus/tabIndex/autofocus/Tab traversal), keyboard text
 * editing via the input-event pipeline, and the incremental `DomTree.uiState`
 * feeding `:focus`, `:focus-within`, `:focus-visible`, `:active`, `:hover`.
 *
 * UI actions are host-driven on the returned `run.ui` object (the same
 * surface `clickElement`/`dispatchElementEvent` use); guest scripts register
 * listeners and leave results in `__r`.
 *
 * Built by `tsc` then run with: `node --test packages/cli/dist/*.test.js`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { NodeId } from "@browser-engine/ir";
import { FineSession } from "./fine.js";
import { runScriptsOnSession, type EventDrivenRun } from "./event-loop.js";

const BASE = "https://x.test/app/index.html";

/** The NodeId of the element with the given `id` attribute. */
const idOf = (session: FineSession, attrVal: string): NodeId => {
  for (const [id, n] of session.dom.nodes) {
    if (n.attrs?.get("id") === attrVal) return id;
  }
  throw new Error(`missing #${attrVal}`);
};

const run = (html: string, src = ""): { r: EventDrivenRun; s: FineSession } => {
  const s = new FineSession(html, BASE);
  const r = runScriptsOnSession(s, [src]);
  assert.equal(r.error, null);
  return { r, s };
};

const sandboxOf = (r: EventDrivenRun): Record<string, unknown> => r.sandbox as Record<string, unknown>;

/** vm-realm arrays/objects fail cross-realm deepStrictEqual — JSON round-trip. */
const j = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
const rOf = (r: EventDrivenRun): unknown => j(sandboxOf(r)["__r"]);

void test("pointer dispatch includes Window capture and bubble with the document's event path", () => {
  const { r, s } = run("<button id='target'>Open</button>", `
    const button = document.getElementById('target');
    const detached = document.createElement('div');
    __r = [document.contains(document), document.contains(button), document.contains(detached)];
    function onWindow(e) {
      __r.push([e.eventPhase, this === window, e.currentTarget === window, e.target === button, e.composedPath().at(-1) === window]);
    }
    window.addEventListener('click', onWindow, { capture: true, once: true });
    window.addEventListener('click', onWindow);
    document.addEventListener('click', e => __r.push(e.eventPhase));
    button.addEventListener('click', e => __r.push(e.eventPhase));
  `);
  r.ui!.click(idOf(s, "target"), {});
  r.ui!.click(idOf(s, "target"), {});
  assert.deepEqual(rOf(r), [true, true, false, [1, true, true, true, true], 2, 3, [3, true, true, true, true],
    2, 3, [3, true, true, true, true]]);
});

void test("document range projects shared text fragments and refreshes selections after changes", () => {
  const { r } = run(`<!doctype html><style>
    body { margin: 0 }
    #word { font: 20px/40px monospace; transform: translateX(17px) }
  </style><div id="word">abcd</div><div id="host"></div>`, `
    const word = document.getElementById("word");
    const text = word.firstChild;
    const range = document.createRange();
    range.setStart(text, 1);
    range.setEnd(text, 3);
    const list = range.getClientRects();
    const initial = range.getBoundingClientRect();
    word.style.transform = "translateX(37px)";
    const moved = range.getBoundingClientRect();
    const selection = getSelection();
    selection.addRange(range);
    const selected = selection.getRangeAt(0) === range && selection.anchorNode === text && selection.focusOffset === 3;
    selection.removeRange(range);
    const cleared = selection.rangeCount;
    range.collapse(true);
    const caret = range.getBoundingClientRect();
    const at = document.caretPositionFromPoint(caret.x, caret.y + caret.height / 2);
    const host = document.getElementById("host");
    const root = host.attachShadow({ mode: "closed" });
    root.innerHTML = '<input value="example">';
    const field = root.firstChild;
    const rect = field.getBoundingClientRect();
    const x = rect.left + 1;
    const y = rect.top + rect.height / 2;
    const hidden = document.caretPositionFromPoint(x, y);
    const exposed = document.caretPositionFromPoint(x, y, { shadowRoots: [root] });
    selection.setBaseAndExtent(text, 3, text, 1);
    const directed = [selection.direction, selection.anchorOffset, selection.focusOffset, String(selection)];
    const selectedRange = selection.getRangeAt(0);
    selectedRange.setEnd(text, 4);
    const afterRangeEdit = [selection.direction, selection.getRangeAt(0) === selectedRange, String(selection)];
    __r = [
      list.length, list.item(1) === null, list[0] instanceof DOMRect, list[0].x === initial.x,
      initial.width > 0, Math.round(moved.x - initial.x), moved.width === initial.width,
      selected, cleared, caret.width, caret.height > 0,
      at instanceof CaretPosition, at.offsetNode === text, at.offset, at.getClientRect().x === caret.x,
      hidden.offsetNode === host.parentNode, exposed.offsetNode === field, exposed.offset,
      directed, afterRangeEdit,
    ];
  `);
  try {
    assert.deepEqual(rOf(r), [1, true, true, true, true, 20, true, true, 0, 0, true, true, true, 1, true, true, true, 0,
      ["backward", 3, 1, "bc"], ["none", true, "bcd"]]);
  } finally {
    r.disposeWorkers?.();
  }
});

void test("selected text spans follow split text and collapse when the containing subtree moves", () => {
  const { r, s } = run("<main><b id='word'>abcd</b><i>next</i></main><section></section>", `
    const word = document.getElementById("word");
    const text = word.firstChild;
    const selection = getSelection();
    selection.setBaseAndExtent(text, 3, text, 1);
    text.insertData(0,"Q");
    text.replaceData(2,1,"XX");
    const following = text.splitText(3);
    window.normalizeSelection = () => word.normalize();
    window.moveSelection = () => document.querySelector("section").appendChild(word);
    __r = [
      selection.direction, selection.anchorNode === following, selection.anchorOffset,
      selection.focusNode === text, selection.focusOffset, String(selection),
    ];
  `);
  try {
    assert.deepEqual(rOf(r), ["backward", true, 2, true, 2, "XXc"]);
    const children = s.dom.nodes.get(idOf(s, "word"))?.children ?? [];
    assert.deepEqual(children.map((id) => s.dom.textSelection?.get(id)), [{ start: 2, end: 3 }, { start: 0, end: 2 }]);
    (sandboxOf(r)["normalizeSelection"] as () => void)();
    assert.deepEqual([...s.dom.textSelection!.entries()], [[children[0], { start: 2, end: 5 }]]);
    (sandboxOf(r)["moveSelection"] as () => void)();
    assert.equal(s.dom.textSelection, undefined);
  } finally {
    r.disposeWorkers?.();
  }
});

void test("text editing keys preserve graphemes and the column through an empty line", () => {
  const { r, s } = run(`<input id="name" value="A👩‍👩‍👧‍👦B"><textarea id="lines" style="font:20px/24px monospace">ABCD\n\nCDAB</textarea>`, `
    const nameField = document.getElementById("name");
    const lines = document.getElementById("lines");
    __r = [];
    nameField.onclick = () => nameField.setSelectionRange(12, 12);
    lines.onclick = () => lines.setSelectionRange(3, 3);
    for (const field of [nameField, lines]) {
      field.onkeyup = () => __r.push([field.value, field.selectionStart, field.selectionEnd, field.selectionDirection]);
    }
  `);
  r.ui!.click(idOf(s, "name"), {});
  r.ui!.key({ key: "ArrowLeft", shiftKey: true });
  r.ui!.key({ key: "Delete" });
  r.ui!.click(idOf(s, "lines"), {});
  r.ui!.key({ key: "ArrowDown" });
  r.ui!.key({ key: "ArrowDown" });
  assert.deepEqual(rOf(r), [
    ["A👩‍👩‍👧‍👦B", 1, 12, "backward"], ["AB", 1, 1, "forward"],
    ["ABCD\n\nCDAB", 5, 5, "none"], ["ABCD\n\nCDAB", 9, 9, "none"],
  ]);
});

void test("synchronous layouts reuse unrelated styles and recascade structural and relational changes", () => {
  const { s, r } = run(`<style>
    #clock + #adjacent { width: 12px }
    #clock.active + #adjacent { width: 24px }
    #local:empty + #peer { width: 36px }
    #anchor:has(.flag):not(:has(.blocked)) #peer { width: 48px }
  </style><div id="anchor"><div id="local"></div><div id="peer"></div></div>
  <div id="clock">0:00</div><div id="adjacent"></div><aside id="unrelated">same</aside>`, `
    globalThis.update = (kind) => {
      const clock = document.getElementById('clock');
      const local = document.getElementById('local');
      if (kind === 'clock') clock.textContent = '0:01';
      if (kind === 'unrelated') document.getElementById('unrelated').appendChild(document.createElement('span'));
      if (kind === 'toggle') clock.className = 'active';
      if (kind === 'insert') local.appendChild(document.createElement('span'));
      if (kind === 'flag') local.firstChild.className = 'flag';
      if (kind === 'remove') local.firstChild.remove();
    };
  `);
  const update = sandboxOf(r)["update"] as (kind: string) => void;
  let snapshot = s.layoutSnapshot();
  const style = (id: string) => s.layoutSnapshotStyle(snapshot, idOf(s, id));
  const unrelated = style("unrelated");
  assert.ok(unrelated);
  assert.equal(Number(style("adjacent")?.["width"]), 12);
  assert.equal(Number(style("peer")?.["width"]), 36);
  const peer = style("peer");
  update("unrelated");
  snapshot = s.layoutSnapshot();
  assert.equal(style("peer"), peer);
  const updatedUnrelated = style("unrelated");
  update("clock");
  snapshot = s.layoutSnapshot();
  assert.equal(style("unrelated"), updatedUnrelated);
  update("toggle");
  snapshot = s.layoutSnapshot();
  assert.equal(Number(style("adjacent")?.["width"]), 24);
  update("insert");
  snapshot = s.layoutSnapshot();
  assert.equal(style("peer")?.["width"], "auto");
  update("flag");
  snapshot = s.layoutSnapshot();
  assert.equal(Number(style("peer")?.["width"]), 48);
  update("remove");
  snapshot = s.layoutSnapshot();
  assert.equal(Number(style("peer")?.["width"]), 36);
});

void test("typed event constructors are guest-realm classes with spec fields", () => {
  const { r } = run("<body><p>x</p></body>", `
    __r = [];
    const pe = new PointerEvent("pointerdown", {
      pointerId: 7, pointerType: "pen", isPrimary: false, pressure: 0.5,
      tiltX: 12, tiltY: -8, twist: 45, width: 2, height: 3,
      clientX: 9, clientY: 8, button: 1, buttons: 2, ctrlKey: true,
    });
    __r.push(pe instanceof PointerEvent, pe instanceof MouseEvent,
             pe instanceof UIEvent, pe instanceof Event);
    __r.push(pe.pointerId, pe.pointerType, pe.isPrimary, pe.pressure,
             pe.tiltX, pe.tiltY, pe.twist, pe.width, pe.height,
             pe.clientX, pe.clientY, pe.button, pe.buttons, pe.ctrlKey);
    __r.push(pe.getCoalescedEvents().length, pe.isTrusted);
    const ke = new KeyboardEvent("keydown", { key: "a", code: "KeyA", repeat: true, location: 1 });
    __r.push(ke instanceof KeyboardEvent, ke.key, ke.code, ke.repeat, ke.location);
    const fe = new FocusEvent("focus", { relatedTarget: null });
    __r.push(fe instanceof FocusEvent);
    const ie = new InputEvent("beforeinput", { inputType: "insertText", data: "x" });
    __r.push(ie.inputType, ie.data);
    const we = new WheelEvent("wheel", { deltaX: 1, deltaY: -2, deltaMode: 1 });
    __r.push(we.deltaX, we.deltaY, we.deltaMode);
    const ce = new CompositionEvent("compositionstart", { data: "あ" });
    __r.push(ce.data);
    __r.push(new Event("x").isTrusted, new MouseEvent("y").isTrusted);
  `);
  assert.deepEqual(
    JSON.parse(JSON.stringify(sandboxOf(r)["__r"])),
    [true, true, true, true,
     7, "pen", false, 0.5, 12, -8, 45, 2, 3, 9, 8, 1, 2, true,
     0, false,
     true, "a", "KeyA", true, 1,
     true,
     "insertText", "x",
     1, -2, 1,
     "あ",
     false, false],
  );
});

void test("ui.click produces the full pointer+mouse sequence and focuses the control", () => {
  const { r, s } = run("<body><button id='b'>B</button></body>", `
    __r = [];
    for (const t of ["pointerover","pointerenter","mouseover","mouseenter",
                     "pointerdown","mousedown","focus","focusin",
                     "pointerup","mouseup","click"])
      document.getElementById("b").addEventListener(t, (e) =>
        __r.push(t + ":" + e.constructor.name + ":" + e.isTrusted + ":" +
          (e instanceof FocusEvent ? "-" : e.button)));
  `);
  r.ui!.click(idOf(s, "b"), { clientX: 4, clientY: 5 });
  const seq = (sandboxOf(r)["__r"] as string[]).join("|");
  assert.equal(
    seq,
    "pointerover:PointerEvent:true:-1|" +
    "pointerenter:PointerEvent:true:-1|" +
    "mouseover:MouseEvent:true:-1|" +
    "mouseenter:MouseEvent:true:-1|" +
    "pointerdown:PointerEvent:true:0|" +
    "mousedown:MouseEvent:true:0|" +
    "focus:FocusEvent:true:-|" +
    "focusin:FocusEvent:true:-|" +
    "pointerup:PointerEvent:true:0|" +
    "mouseup:MouseEvent:true:0|" +
    "click:PointerEvent:true:0",
  );
  // Focus moved as the mousedown default action.
  assert.equal(r.ui!.focusedId(), idOf(s, "b"));
});

void test("click on an unfocusable element moves focus to <body>", () => {
  const { r, s } = run("<body><input id='i'><div id='d'>x</div></body>", `
    document.getElementById("i").focus();
  `);
  assert.equal(r.ui!.focusedId(), idOf(s, "i"));
  r.ui!.click(idOf(s, "d"), {});
  // Chrome semantics: focus leaves the input and lands on <body>.
  assert.equal(
    (sandboxOf(r)["document"] as { activeElement: { tagName: string } }).activeElement.tagName,
    "BODY",
  );
  assert.notEqual(r.ui!.focusedId(), idOf(s, "i"));
});

void test("mousedown preventDefault suppresses the focus default action", () => {
  const { r, s } = run("<body><button id='b'>B</button></body>", `
    document.getElementById("b").addEventListener("mousedown", (e) => e.preventDefault());
  `);
  r.ui!.click(idOf(s, "b"), {});
  assert.equal(r.ui!.focusedId(), null);
});

void test("focus transitions fire blur→focusout→focus→focusin with relatedTarget", () => {
  const { r, s } = run("<body><input id='a'><input id='b'></body>", `
    __r = [];
    document.getElementById("a").addEventListener("blur", (e) =>
      __r.push("blur:" + e.constructor.name + ":" + e.bubbles + ":" + (e.relatedTarget && e.relatedTarget.id)));
    document.getElementById("a").addEventListener("focusout", (e) =>
      __r.push("focusout:" + e.bubbles));
    document.getElementById("b").addEventListener("focus", (e) =>
      __r.push("focus:" + e.bubbles + ":" + (e.relatedTarget && e.relatedTarget.id)));
    document.getElementById("b").addEventListener("focusin", (e) =>
      __r.push("focusin:" + e.bubbles));
    document.getElementById("a").focus();
    document.getElementById("b").focus();
  `);
  assert.deepEqual(
    rOf(r),
    ["blur:FocusEvent:false:b", "focusout:true", "focus:false:a", "focusin:true"],
  );
  assert.equal(r.ui!.focusedId(), idOf(s, "b"));
});

void test("activeElement falls back to body; hasFocus; tabIndex reflects markup and property sets it", () => {
  const { r } = run("<body><div id='d'>x</div><a id='l' href='#x'>l</a></body>", `
    __r = [];
    __r.push(document.activeElement.tagName, document.hasFocus());
    __r.push(document.getElementById("d").tabIndex);   // -1: not focusable
    __r.push(document.getElementById("l").tabIndex);   // 0: link with href
    document.getElementById("d").tabIndex = 3;
    __r.push(document.getElementById("d").tabIndex);
    document.getElementById("d").setAttribute("tabindex", "2");
    __r.push(document.getElementById("d").tabIndex);
  `);
  assert.deepEqual(rOf(r), ["BODY", true, -1, 0, 3, 2]);
});

void test("hasFocus follows the frame that holds focus", () => {
  const { r } = run("<body><button id='p'>P</button></body>", `
    __r = [];
    const f = document.createElement("iframe");
    f.srcdoc = "<button id='c'>C</button>";
    document.body.appendChild(f);
    const child = f.contentDocument;
    __r.push("parent0:" + document.hasFocus(), "child0:" + child.hasFocus());
    child.getElementById("c").focus();
    __r.push("parent1:" + document.hasFocus(), "child1:" + child.hasFocus(), "active:" + child.activeElement.id);
    document.getElementById("p").focus();
    __r.push("parent2:" + document.hasFocus(), "child2:" + child.hasFocus());
    f.focus();
    __r.push("parent3:" + document.hasFocus(), "child3:" + child.hasFocus());
  `);
  assert.deepEqual(rOf(r), [
    "parent0:true", "child0:false",
    "parent1:false", "child1:true", "active:c",
    "parent2:true", "child2:false",
    "parent3:false", "child3:true",
  ]);
});

void test(":focus / :focus-within / :focus-visible / :active / :hover react to uiState", () => {
  const { r, s } = run(
    `<body><style>
       #wrap:focus-within { color: green }
       #b:focus { outline-color: blue }
       #b:focus-visible { outline-color: purple }
       #b:hover { color: pink }
       #i:active { color: orange }
     </style><div id='wrap'><button id='b'>B</button><input id='i'></div></body>`,
  );
  const b = idOf(s, "b");
  const wrap = idOf(s, "wrap");
  const gcs = (id: NodeId, prop: string) =>
    (sandboxOf(r)["getComputedStyle"] as (el: unknown) => Record<string, string>)(
      (sandboxOf(r)["document"] as { getElementById: (x: string) => unknown }).getElementById(
        s.dom.nodes.get(id)?.attrs?.get("id") ?? "",
      ),
    )[prop];
  // Pointer click: focused but NOT focus-visible; wrap matches :focus-within.
  r.ui!.click(b, {});
  assert.equal(gcs(b, "outlineColor"), "rgb(0, 0, 255)");
  assert.equal(gcs(wrap, "color"), "rgb(0, 128, 0)");
  // Keyboard modality → :focus-visible.
  r.ui!.tab(1); // b → i
  r.ui!.tab(-1); // back to b
  assert.equal(gcs(b, "outlineColor"), "rgb(128, 0, 128)");
  // :hover on pointerMove.
  r.ui!.pointerMove(b, {});
  assert.equal(gcs(b, "color"), "rgb(255, 192, 203)");
});

void test(":focus-visible remembers keyboard modality and clears it on pointer press", () => {
  const { r, s } = run(
    `<body><style>
       #a:focus { outline-color: blue }
       #a:focus-visible { outline-color: purple }
       #b:focus { outline-color: blue }
       #b:focus-visible { outline-color: purple }
       #t:focus-visible { outline-color: orange }
     </style><button id='a'>A</button><button id='b'>B</button><input id='t'></body>`,
  );
  const gcs = (attr: string, prop: string) =>
    (sandboxOf(r)["getComputedStyle"] as (el: unknown) => Record<string, string>)(
      (sandboxOf(r)["document"] as { getElementById: (x: string) => unknown }).getElementById(attr),
    )[prop];
  const focus = (attr: string): void => {
    (sandboxOf(r)["document"] as { getElementById: (x: string) => { focus: () => void } })
      .getElementById(attr).focus();
  };
  focus("a");
  assert.equal(gcs("a", "outlineColor"), "rgb(128, 0, 128)");
  // A typing key turns the modality on and draws the ring on the current focus.
  r.ui!.key({ key: "x" });
  assert.equal(gcs("a", "outlineColor"), "rgb(128, 0, 128)");
  // Pointer press clears it. The clicked button is focused but not focus-visible.
  r.ui!.click(idOf(s, "b"), {});
  assert.equal(gcs("b", "outlineColor"), "rgb(0, 0, 255)");
  focus("a");
  assert.equal(gcs("a", "outlineColor"), "rgb(0, 0, 255)");
  // A modifier alone does not count as keyboard modality.
  r.ui!.key({ key: "Shift" });
  focus("a");
  assert.equal(gcs("a", "outlineColor"), "rgb(0, 0, 255)");
  r.ui!.key({ key: "Enter" });
  focus("b");
  assert.equal(gcs("b", "outlineColor"), "rgb(128, 0, 128)");
  // Text controls keep :focus-visible after a pointer focus.
  r.ui!.click(idOf(s, "t"), {});
  assert.equal(gcs("t", "outlineColor"), "rgb(255, 165, 0)");
});

void test("focus outlines keep their CSSOM, paint and box geometry in sync", () => {
  const { r, s } = run(`<style>
    #target { width: 48px; height: 22px; outline-offset: 2px; --ring: green solid calc(1px + 4px) }
    #target:focus-visible { outline: var(--ring); outline: solid hidden }
  </style><div id="target" tabindex="0"></div>`, `
    const target = document.getElementById('target');
    const measure = () => {
      const style = getComputedStyle(target);
      const box = target.getBoundingClientRect();
      return [style.outlineColor, style.outlineStyle, style.outlineWidth, style.outlineOffset, box.width, box.height];
    };
    __r = [measure()];
    globalThis.measureFocus = () => __r.push(measure());
    globalThis.replaceOutline = () => {
      target.style.outline = 'blue dotted thin';
      target.style.outline = '2% solid red';
      __r.push([target.style.outline, target.style.outlineWidth, target.style.outlineStyle, target.style.outlineColor]);
      __r.push(measure());
      target.style.removeProperty('outline');
    };
  `);
  r.ui!.tab(1);
  (sandboxOf(r)["measureFocus"] as () => void)();
  const ring = s.render().commands.find((cmd) => cmd.op === "border" && cmd.edges.top.color.g === 128);
  assert.ok(ring?.op === "border");
  assert.equal(ring.rect.width, 62);
  assert.equal(ring.rect.height, 36);
  assert.equal(ring.edges.top.width, 5);
  (sandboxOf(r)["replaceOutline"] as () => void)();
  (sandboxOf(r)["measureFocus"] as () => void)();
  assert.deepEqual(rOf(r), [
    ["rgb(0, 0, 0)", "none", "3px", "2px", 48, 22],
    ["rgb(0, 128, 0)", "solid", "5px", "2px", 48, 22],
    ["thin dotted blue", "thin", "dotted", "blue"],
    ["rgb(0, 0, 255)", "dotted", "1px", "2px", 48, 22],
    ["rgb(0, 128, 0)", "solid", "5px", "2px", 48, 22],
  ]);
});

void test("document hit tests do not invent a root or use another document's viewport", () => {
  const { r } = run('<div id="target" style="width:40px;height:40px"></div>', `
    const html = document.implementation.createHTMLDocument('other');
    const xml = document.implementation.createDocument(null, 'other');
    const root = document.documentElement;
    __r = [document.elementFromPoint(10, 10)?.id, html.elementFromPoint(10, 10), html.elementsFromPoint(10, 10),
      xml.elementFromPoint(10, 10), xml.elementsFromPoint(10, 10)];
    try { document.removeChild(html.documentElement); } catch (err) { __r.push(err.name); }
    __r.push(document.removeChild(root) === root, root.parentNode, document.elementFromPoint(10, 10),
      document.elementsFromPoint(10, 10));
  `);
  assert.deepEqual(rOf(r), ["target", null, [], null, [], "NotFoundError", true, null, null, []]);
});

void test("hover enter/over → move → out/leave sequences fire in UA order", () => {
  const { r, s } = run("<body><div id='a'>A</div><div id='b'>B</div></body>", `
    __r = [];
    for (const el of ["a", "b"])
      for (const t of ["pointerover","pointerenter","mouseover","mouseenter",
                       "pointermove","mousemove","pointerout","pointerleave",
                       "mouseout","mouseleave"])
        document.getElementById(el).addEventListener(t, (e) => __r.push(el + ":" + t));
  `);
  r.ui!.pointerMove(idOf(s, "a"), {});
  r.ui!.pointerMove(idOf(s, "b"), {});
  assert.deepEqual(rOf(r), [
    "a:pointerover", "a:pointerenter", "a:mouseover", "a:mouseenter",
    "a:pointermove", "a:mousemove",
    "a:pointerout", "a:pointerleave", "b:pointerover", "b:pointerenter",
    "a:mouseout", "a:mouseleave", "b:mouseover", "b:mouseenter",
    "b:pointermove", "b:mousemove",
  ]);
});

void test("contextmenu rides a right-button sequence; auxclick for middle; dblclick after two clicks", () => {
  const { r, s } = run("<body><div id='m'>M</div></body>", `
    __r = [];
    for (const t of ["pointerdown","mousedown","contextmenu","pointerup","mouseup","auxclick","click","dblclick"])
      document.getElementById("m").addEventListener(t, (e) => __r.push(t + ":" + e.button));
  `);
  r.ui!.contextMenu(idOf(s, "m"), {});
  assert.deepEqual(rOf(r), [
    "pointerdown:2", "mousedown:2", "contextmenu:2", "pointerup:2", "mouseup:2", "auxclick:2",
  ]);
  (sandboxOf(r)["__r"] as unknown[]).length = 0;
  r.ui!.click(idOf(s, "m"), { button: 1 });
  assert.deepEqual(rOf(r), [
    "pointerdown:1", "mousedown:1", "pointerup:1", "mouseup:1", "auxclick:1",
  ]);
  (sandboxOf(r)["__r"] as unknown[]).length = 0;
  r.ui!.dblClick(idOf(s, "m"), {});
  assert.deepEqual(rOf(r), [
    "pointerdown:0", "mousedown:0", "pointerup:0", "mouseup:0", "click:0",
    "pointerdown:0", "mousedown:0", "pointerup:0", "mouseup:0", "click:0",
    "dblclick:0",
  ]);
});

void test("keyboard input: keydown→keypress→beforeinput→input→keyup with value editing; keydown preventDefault suppresses; Backspace skips keypress", () => {
  const { r, s } = run("<body><input id='i' value='ab'></body>", `
    __r = [];
    const i = document.getElementById("i");
    for (const t of ["keydown","keypress","beforeinput","input","keyup"])
      i.addEventListener(t, (e) =>
        __r.push(t + ":" + e.constructor.name + ":" + (e.key ?? e.inputType ?? "")));
    i.focus();
  `);
  r.ui!.key({ key: "x" });
  r.ui!.key({ key: "Backspace" });
  void s;
  const log = (sandboxOf(r)["__r"] as string[]).join("|");
  assert.equal(
    log,
    "keydown:KeyboardEvent:x|keypress:KeyboardEvent:x|" +
    "beforeinput:InputEvent:insertText|input:InputEvent:insertText|keyup:KeyboardEvent:x|" +
    "keydown:KeyboardEvent:Backspace|" +
    "beforeinput:InputEvent:deleteContentBackward|input:InputEvent:deleteContentBackward|" +
    "keyup:KeyboardEvent:Backspace",
  );
  // 'ab' + 'x' − backspace → 'ab'
  assert.equal(
    (sandboxOf(r)["document"] as { getElementById: (x: string) => { value: string } })
      .getElementById("i").value,
    "ab",
  );
});

void test(":active matches while the press is held (sampled inside mouseup)", () => {
  const { r, s } = run(
    `<body><style>#i:active { color: orange }</style><input id='i'></body>`,
    `__r = [];
     document.getElementById("i").addEventListener("mouseup", () =>
       __r.push(getComputedStyle(document.getElementById("i")).color));
     document.getElementById("i").addEventListener("pointerdown", () =>
       __r.push(getComputedStyle(document.getElementById("i")).color));`,
  );
  r.ui!.click(idOf(s, "i"), {});
  // pointerdown (before activation) → default color; mouseup (still held) → :active.
  assert.deepEqual(rOf(r), ["rgb(0, 0, 0)", "rgb(255, 165, 0)"]);
});

void test("keydown preventDefault suppresses text insertion and keypress", () => {
  const { r } = run("<body><input id='i'></body>", `
    __r = [];
    const i = document.getElementById("i");
    i.addEventListener("keydown", (e) => { __r.push("kd"); e.preventDefault(); });
    i.addEventListener("keypress", () => __r.push("kp"));
    i.addEventListener("input", () => __r.push("in"));
    i.addEventListener("keyup", () => __r.push("ku"));
    i.focus();
  `);
  r.ui!.key({ key: "z" });
  // keydown cancellation suppresses keypress AND the editing default action.
  assert.deepEqual(rOf(r), ["kd", "ku"]);
  assert.equal(
    (sandboxOf(r)["document"] as { getElementById: (x: string) => { value: string } })
      .getElementById("i").value,
    "",
  );
});

void test("Tab traversal: positive tabindex first, then natural order; Shift+Tab reverses; wraps around", () => {
  const { r, s } = run(
    "<body><input id='a'><span id='b' tabindex='2'>B</span><em id='c' tabindex='1'>C</em><button id='d'>D</button></body>",
  );
  const gcs_active = () =>
    (sandboxOf(r)["document"] as { activeElement: { id: string } }).activeElement.id;
  r.ui!.tab(1); // c (tabindex 1) — nothing focused → first in order
  assert.equal(gcs_active(), "c");
  r.ui!.tab(1); // b (tabindex 2)
  assert.equal(gcs_active(), "b");
  r.ui!.tab(1); // a (natural group, doc order)
  assert.equal(gcs_active(), "a");
  r.ui!.tab(1); // d
  assert.equal(gcs_active(), "d");
  r.ui!.tab(1); // wraps to c
  assert.equal(gcs_active(), "c");
  r.ui!.tab(-1); // backwards → d
  assert.equal(gcs_active(), "d");
  void s;
});

void test("Tab continues after the sequential focus navigation starting point", () => {
  const { r, s } = run(
    `<body>
      <button id='a'>A</button>
      <p id='p'>para</p>
      <button id='b'>B</button>
      <div id='box' tabindex='0'><button id='in1'>1</button><span id='mid'>m</span><button id='in2'>2</button></div>
      <button id='out'>O</button>
    </body>`,
  );
  const ae = (): { id: string; tagName: string } =>
    (sandboxOf(r)["document"] as { activeElement: { id: string; tagName: string } }).activeElement;
  r.ui!.click(idOf(s, "p"), {});
  assert.equal(ae().tagName, "BODY");
  r.ui!.tab(1);
  assert.equal(ae().id, "b");
  r.ui!.click(idOf(s, "p"), {});
  r.ui!.tab(-1);
  assert.equal(ae().id, "a");
  r.ui!.click(idOf(s, "mid"), {});
  assert.equal(ae().id, "box");
  r.ui!.tab(1);
  assert.equal(ae().id, "in2");
  r.ui!.click(idOf(s, "mid"), {});
  r.ui!.tab(-1);
  assert.equal(ae().id, "in1");
});

void test("autofocus: parser-inserted element takes focus on the microtask flush, once per document", async () => {
  const s = new FineSession("<body><input id='x'><input id='y' autofocus></body>", BASE);
  const r = runScriptsOnSession(s, [""]);
  // The virtual loop's drain flushes the autofocus microtask.
  await r.drain?.();
  assert.equal(
    (r.sandbox as Record<string, unknown>)["document"] !== undefined
      ? ((r.sandbox as Record<string, unknown>)["document"] as { activeElement: { id: string } }).activeElement.id
      : null,
    "y",
  );
});

void test("detaching the focused element resets focus to nothing (no events on dead nodes)", () => {
  const { r, s } = run("<body><input id='i'><div id='p'><button id='b'>B</button></div></body>", `
    document.getElementById("b").focus();
    document.getElementById("p").remove();
  `);
  assert.equal(r.ui!.focusedId(), null);
  // :focus no longer matches the dead button; activeElement is body.
  assert.equal(
    (sandboxOf(r)["document"] as { activeElement: { tagName: string } }).activeElement.tagName,
    "BODY",
  );
  void s;
});

void test("checkbox activation still rides click; el.click() is a PointerEvent and does not steal focus", () => {
  const { r, s } = run("<body><input id='cb' type='checkbox'><input id='t'></body>", `
    __r = [];
    const cb = document.getElementById("cb");
    cb.addEventListener("click", (e) => __r.push("click:" + e.constructor.name));
    document.getElementById("t").focus();
    cb.click();
    __r.push("checked:" + cb.checked, "ae:" + document.activeElement.id);
  `);
  assert.deepEqual(rOf(r), ["click:PointerEvent", "checked:true", "ae:t"]);
  void s;
});

void test("element.click() dispatches an untrusted activation without changing focus", () => {
  const { r } = run("<body><button id='b'>B</button><input id='t'></body>", `
    __r = [];
    const b = document.getElementById("b");
    document.getElementById("t").focus();
    for (const t of ["pointerdown","mousedown","pointerup","mouseup","click","focus"])
      b.addEventListener(t, (e) => __r.push(t + ":" + e.constructor.name + ":" + e.pointerId + ":" + e.isTrusted));
    b.click();
    __r.push("ae:" + document.activeElement.id);
  `);
  assert.deepEqual(rOf(r), [
    "click:PointerEvent:-1:false",
    "ae:t",
  ]);
});

void test("IME composition: start/update/end replace the composition string; keys do not double-insert", () => {
  const { r, s } = run("<body><input id='i' value='x'><button id='b'>B</button></body>", `
    __r = [];
    const i = document.getElementById("i");
    i.focus();
    const note = (t) => (e) => __r.push(
      t + ":" + e.data + ":" + (e.inputType || "") + ":" + i.value + ":" + e.constructor.name);
    for (const t of ["compositionstart","compositionupdate","compositionend","beforeinput","input"])
      i.addEventListener(t, note(t));
    i.addEventListener("blur", () => __r.push("blur:" + i.value));
    i.addEventListener("keydown", (e) => __r.push("kd:" + e.isComposing + ":" + e.key));
    i.addEventListener("keypress", () => __r.push("kp"));
  `);
  const value = (): string =>
    (sandboxOf(r)["document"] as { getElementById: (id: string) => { value: string } })
      .getElementById("i").value;
  r.ui!.compositionStart();
  r.ui!.compositionUpdate("あ");
  r.ui!.compositionUpdate("あい");
  r.ui!.key({ key: "a" });
  r.ui!.compositionEnd("愛");
  assert.deepEqual(rOf(r), [
    "compositionstart:::x:CompositionEvent",
    "compositionupdate:あ::x:CompositionEvent",
    "beforeinput:あ:insertCompositionText:x:InputEvent",
    "input:あ:insertCompositionText:xあ:InputEvent",
    "compositionupdate:あい::xあ:CompositionEvent",
    "beforeinput:あい:insertCompositionText:xあ:InputEvent",
    "input:あい:insertCompositionText:xあい:InputEvent",
    "kd:true:a",
    "compositionupdate:愛::xあい:CompositionEvent",
    "beforeinput:愛:insertCompositionText:xあい:InputEvent",
    "input:愛:insertCompositionText:x愛:InputEvent",
    "compositionend:愛::x愛:CompositionEvent",
  ]);
  assert.equal(value(), "x愛");
  // A second end is a no-op. Blur of a new session commits before focus leaves.
  (sandboxOf(r)["__r"] as unknown[]).length = 0;
  r.ui!.compositionStart();
  r.ui!.compositionUpdate("か");
  r.ui!.click(idOf(s, "b"));
  const log = (sandboxOf(r)["__r"] as string[]).filter((line) =>
    line.startsWith("composition") || line.startsWith("blur"));
  assert.deepEqual(j(log), [
    "compositionstart:::x愛:CompositionEvent",
    "compositionupdate:か::x愛:CompositionEvent",
    "compositionend:か::x愛か:CompositionEvent",
    "blur:x愛か",
  ]);
  assert.equal(value(), "x愛か");
});

void test("canceled compositionstart aborts the session and composition input is non-cancelable", () => {
  const { r } = run("<body><input id='i' value='ab'></body>", `
    __r = [];
    const i = document.getElementById("i");
    i.focus();
    let blockStart = true;
    i.addEventListener("compositionstart", (e) => {
      __r.push("start");
      if (blockStart) e.preventDefault();
    });
    i.addEventListener("compositionupdate", (e) => __r.push("update:" + e.data));
    i.addEventListener("beforeinput", (e) => {
      __r.push("before:" + e.data);
      if (e.data === "no") e.preventDefault();
    });
    i.addEventListener("input", (e) => __r.push("input:" + e.data + ":" + i.value));
    i.addEventListener("compositionend", (e) => __r.push("end:" + e.data + ":" + i.value));
    __block = () => { blockStart = false; };
  `);
  const value = (): string =>
    (sandboxOf(r)["document"] as { getElementById: (id: string) => { value: string } })
      .getElementById("i").value;
  r.ui!.compositionStart();
  r.ui!.compositionUpdate("no");
  r.ui!.compositionEnd("no");
  assert.deepEqual(rOf(r), ["start"]);
  assert.equal(value(), "ab");
  (sandboxOf(r)["__block"] as () => void)();
  (sandboxOf(r)["__r"] as unknown[]).length = 0;
  r.ui!.compositionStart();
  r.ui!.compositionUpdate("no");
  r.ui!.compositionUpdate("ok");
  r.ui!.compositionEnd();
  assert.deepEqual(rOf(r), [
    "start",
    "update:no",
    "before:no",
    "input:no:abno",
    "update:ok",
    "before:ok",
    "input:ok:abok",
    "end:ok:abok",
  ]);
  assert.equal(value(), "abok");
});

void test("pointermove exposes coalesced samples and predicted events", () => {
  const { r, s } = run("<body><div id='d'>D</div></body>", `
    __r = [];
    let moves = 0;
    document.getElementById("d").addEventListener("pointermove", (e) => {
      moves += 1;
      const c = e.getCoalescedEvents();
      const again = e.getCoalescedEvents();
      const p = e.getPredictedEvents();
      __r.push(moves);
      __r.push(c.map((ev) => ev.clientX + "/" + ev.pointerId + "/" + ev.isTrusted).join(","));
      __r.push(String(c !== again));
      __r.push(p.map((ev) => ev.clientX + "/" + ev.isTrusted).join(","));
    });
    document.getElementById("d").addEventListener("pointerdown", (e) => {
      __r.push("down:" + e.getCoalescedEvents().length + "/" + e.getPredictedEvents().length);
    });
  `);
  r.ui!.pointerMove(idOf(s, "d"), {
    clientX: 30,
    pointerId: 4,
    coalesced: [{ clientX: 10 }, { clientX: 20 }, { clientX: 30 }],
    predicted: [{ clientX: 40 }, { clientX: 48 }],
  });
  r.ui!.click(idOf(s, "d"), {});
  assert.deepEqual(rOf(r), [
    1,
    "10/4/true,20/4/true,30/4/true",
    "true",
    "40/true,48/true",
    "down:0/0",
  ]);
});

void test("a held mouse pointer keeps dragging outside the capturing element", () => {
  const { r, s } = run("<body><button id='handle'>Handle</button><button id='other'>Other</button></body>", `
    __r = [];
    const handle = document.getElementById("handle");
    handle.onpointerdown = (event) => {
      __r.push("down:" + event.buttons);
      handle.setPointerCapture(event.pointerId);
      __r.push("pending:" + handle.hasPointerCapture(event.pointerId));
    };
    for (const name of ["gotpointercapture", "pointermove", "pointerup", "lostpointercapture", "click"]) {
      document.addEventListener(name, (event) =>
        __r.push(event.type + ":" + event.target.id + ":" + event.buttons + ":" + handle.hasPointerCapture(event.pointerId)));
    }
  `);
  const handle = idOf(s, "handle");
  const other = idOf(s, "other");
  r.ui!.pointerButton(handle, "down");
  r.ui!.pointerMove(other);
  r.ui!.pointerButton(other, "up");
  r.ui!.pointerMove(other);
  assert.deepEqual(rOf(r), [
    "down:1", "pending:true", "gotpointercapture:handle:1:true", "pointermove:handle:1:true",
    "pointerup:handle:0:true", "lostpointercapture:handle:0:false", "click:handle:0:false", "pointermove:other:0:false",
  ]);
});

void test("mouse and pen capture survive a concurrent touch and release independently", () => {
  const { r, s } = run("<body><button id='a'>A</button><button id='b'>B</button></body>", `
    __r = [];
    document.addEventListener("pointerdown", e => e.target.setPointerCapture(e.pointerId));
    for (const name of ["pointermove", "pointerup", "pointercancel", "lostpointercapture"]) {
      document.addEventListener(name, e => __r.push([e.pointerType,e.target.id,e.type,e.buttons].join(":")));
    }
  `);
  const a = idOf(s, "a");
  const b = idOf(s, "b");
  const pen = { pointerType: "pen", pointerId: 2 };
  const finger = { pointerType: "touch", pointerId: 3, clientX: 1, clientY: 1 };
  const ui = r.ui!;
  ui.pointerButton(a, "down");
  ui.pointerButton(b, "down", pen);
  ui.pointerButton(a, "down", finger);
  ui.pointerMove(b);
  ui.pointerMove(a, pen);
  ui.pointerButton(b, "up");
  ui.pointerButton(a, "cancel", finger);
  ui.pointerMove(a, pen);
  ui.pointerButton(a, "up", pen);
  assert.deepEqual(rOf(r), [
    "mouse:a:pointermove:1", "pen:b:pointermove:1", "mouse:a:pointerup:0", "mouse:a:lostpointercapture:0",
    "touch:a:pointercancel:0", "touch:a:lostpointercapture:0", "pen:b:pointermove:1", "pen:b:pointerup:0", "pen:b:lostpointercapture:0",
  ]);
});

void test("shadow hit tests expose inner boxes only within their own scope", () => {
  const { r } = run('<div id="host"></div>', `
    const host = document.getElementById("host");
    const outer = host.attachShadow({mode:"open"});
    outer.innerHTML = '<div id="inner"></div>';
    const inner = outer.getElementById("inner");
    const closed = inner.attachShadow({mode:"closed"});
    closed.innerHTML = '<div id="target" style="height:44px;width:44px;background:red"></div>';
    __r = [document.elementFromPoint(15,15)?.id, outer.elementFromPoint(15,15)?.id,
      closed.elementFromPoint(15,15)?.id, closed.elementsFromPoint(15,15)[0]?.id,
      outer.elementsFromPoint(15,15).some(el => el.id==="target"), closed.elementFromPoint(-1,0)];
  `);
  assert.deepEqual(rOf(r), ["host","inner","target","target",false,null]);
});
