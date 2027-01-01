/**
 * RFC 0037 — accessibility tree: built from the same DOM+style+layout+focus
 * inputs as paint, pruned by display/visibility/hidden/aria-hidden, roles per
 * ARIA-in-HTML (with `role=` override), names per the accName order
 * (labelledby → label → element semantics → name-from-content subtree).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { fragmentId, px } from "@browser-engine/ir";
import { decodePng } from "@browser-engine/test-harness";

import { axDump, axNodeAt, axPerform, axSnapshot, buildAxTree, type AXNode } from "./a11y.js";
import { loadPage, repaintPage } from "./page.js";

const VIEWPORT = { width: 800, height: 600, devicePixelRatio: 1 };

function find(root: AXNode | null | undefined, role: string, name?: string): AXNode | undefined {
  if (root === null || root === undefined) return undefined;
  if (root.role === role && (name === undefined || root.name === name)) return root;
  for (const c of root.children) {
    const hit = find(c, role, name);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function roles(root: AXNode | null | undefined): string[] {
  if (root === null || root === undefined) return [];
  return [root.role, ...root.children.flatMap(roles)];
}

function statesOfNode(n: AXNode | undefined): readonly string[] {
  return n?.states ?? [];
}

void test("implicit roles: landmarks, links, headings, lists, controls", async () => {
  const page = await loadPage(`<!doctype html><title>T</title>
    <nav><a href="/x">go</a></nav>
    <main><h2>Head</h2><ul><li>item</li></ul>
    <button>Press</button><input type="checkbox"><hr></main>`,
    { viewport: VIEWPORT, runScripts: false });
  const rs = roles(page?.axTree);
  for (const want of ["document", "navigation", "link", "main", "heading", "list", "listitem", "button", "checkbox", "separator"]) {
    assert.ok(rs.includes(want), `missing role ${want} in ${rs.join(",")}`);
  }
  const h = find(page?.axTree, "heading");
  assert.equal(h?.name, "Head");
  assert.ok(h?.states.includes("level:2"));
  const link = find(page?.axTree, "link");
  assert.equal(link?.name, "go");
  assert.ok(link?.states.includes("linked"));
});

void test("accName order: aria-labelledby > aria-label > alt/label > subtree", async () => {
  const page = await loadPage(`<!doctype html><title>T</title><body>
    <img id="i1" src="x" alt="alt text" aria-label="aria wins">
    <img id="i2" src="x" alt="fallback alt">
    <span id="lbl">via labelledby</span><button aria-labelledby="lbl">x</button>
    <label for="em">Email</label><input id="em" type="email">
    <a href="/y">subtree name</a>
  </body>`, { viewport: VIEWPORT, runScripts: false });
  assert.equal(find(page?.axTree, "img", "aria wins")?.name, "aria wins");
  assert.equal(find(page?.axTree, "img", "fallback alt")?.name, "fallback alt");
  assert.equal(find(page?.axTree, "button", "via labelledby")?.name, "via labelledby");
  assert.equal(find(page?.axTree, "textbox", "Email")?.name, "Email");
  assert.equal(find(page?.axTree, "link", "subtree name")?.name, "subtree name");
});

void test("hidden content is pruned: display:none, hidden attr, aria-hidden, head machinery", async () => {
  const page = await loadPage(`<!doctype html><head><style>*{}</style><title>T</title></head><body>
    <p>visible</p>
    <p style="display:none">gone a</p>
    <p hidden>gone b</p>
    <p aria-hidden="true">gone c</p>
    <div style="display:none"><button>gone d</button></div>
  </body>`, { viewport: VIEWPORT, runScripts: false });
  const dump = axDump(page?.axTree ?? null);
  assert.ok(dump.includes('"visible"'), dump);
  for (const gone of ["gone a", "gone b", "gone c", "gone d"]) {
    assert.ok(!dump.includes(gone), `${gone} leaked into AX tree:\n${dump}`);
  }
});

void test("states: checked/disabled/required/expanded/pressed/current", async () => {
  const page = await loadPage(`<!doctype html><title>T</title><body>
    <input type="checkbox" checked>
    <input type="text" required disabled>
    <details open><summary>d</summary></details>
    <button aria-pressed="true">b</button>
    <a href="#c" aria-current="page">c</a>
  </body>`, { viewport: VIEWPORT, runScripts: false });
  assert.ok(statesOfNode(find(page?.axTree, "checkbox")).includes("checked"));
  const tb = find(page?.axTree, "textbox");
  assert.ok(statesOfNode(tb).includes("required") && statesOfNode(tb).includes("disabled"));
  const det = find(page?.axTree, "group");
  assert.ok(statesOfNode(det).includes("expanded"), `details states: ${statesOfNode(det).join(",")}`);
  assert.ok(statesOfNode(find(page?.axTree, "button", "b")).includes("pressed"));
  assert.ok(statesOfNode(find(page?.axTree, "link")).includes("current"));
});

void test("AX nodes carry fragment geometry in absolute page coords", async () => {
  const page = await loadPage(`<!doctype html><title>T</title>
    <body><main><h1>H</h1><p>line</p></main></body>`,
    { viewport: VIEWPORT, runScripts: false });
  const main = find(page?.axTree, "main");
  assert.ok(main !== undefined, "main landmark should exist");
  const geo = main.geometry;
  assert.ok(geo !== null);
  // UA body margin applies (8px) — assert geometry exists + plausible bounds.
  assert.ok(geo.x >= 0 && geo.x < 24, `x=${geo.x}`);
  assert.ok(geo.y >= 0 && geo.y < 48, `y=${geo.y}`);
  assert.ok(geo.width > 700, `width=${geo.width}`);
  const h = find(page?.axTree, "heading");
  assert.ok((h?.geometry?.height ?? 0) > 8);
});

void test("AX tree rebuilds on repaint — DOM mutation flows to AT", async () => {
  const page = await loadPage(`<!doctype html><title>T</title><body><button>A</button></body>
    <script>window.__mutate = () => {
      const b = document.createElement('button'); b.textContent='New';
      document.body.appendChild(b); return true;
    };</script>`,
    { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  assert.ok(page !== null);
  try {
    const win = page.runtime?.globals as Record<string, unknown> | null;
    const mutate = win?.["__mutate"] as (() => boolean) | undefined;
    assert.ok(mutate !== undefined, "keepAlive runtime must expose the guest hook");
    assert.equal(mutate(), true);
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    assert.ok(find(next.axTree, "button", "New") !== undefined, axDump(next.axTree ?? null));
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("axSnapshot serializes to a plain JSON-shaped structure", async () => {
  const page = await loadPage(`<!doctype html><title>T</title><body><h3>x</h3></body>`,
    { viewport: VIEWPORT, runScripts: false });
  const snap = axSnapshot(page?.axTree ?? null) as { role: string; children: unknown[] };
  assert.equal(snap.role, "document");
  assert.ok(JSON.parse(JSON.stringify(snap)) !== null); // JSON-safe
});

void test("role= override beats implicit; unknown role falls through to implicit", async () => {
  const page = await loadPage(`<!doctype html><title>T</title><body>
    <div role="button" tabindex="0">div button</div>
    <span role="notarealrole"><a href="/z">z</a></span>
  </body>`, { viewport: VIEWPORT, runScripts: false });
  assert.ok(find(page?.axTree, "button", "div button") !== undefined);
  assert.ok(find(page?.axTree, "link", "z") !== undefined); // bogus role ignored, a→link stands
});

void test("AX values reflect the live textarea/select control state", async () => {
  const page = await loadPage(
    `<!doctype html><title>T</title>
     <textarea id="t">seed</textarea>
     <select id="s"><option value="a">A</option><option value="b" selected>B</option></select>`,
    { viewport: VIEWPORT, runScripts: false },
  );
  assert.equal(find(page?.axTree, "textbox")?.value, "seed");
  assert.equal(find(page?.axTree, "combobox")?.value, "b");
});

void test("StaticText AX nodes carry their own fragment geometry", async () => {
  const page = await loadPage(`<!doctype html><title>T</title><p style="margin:0">hello world</p>`, {
    viewport: VIEWPORT,
    runScripts: false,
  });
  const text = find(page?.axTree, "StaticText", "hello world");
  assert.ok(text !== undefined);
  assert.ok(text.geometry !== null, "static text has a geometry rect");
  assert.ok((text.geometry?.width ?? 0) > 0);
  assert.ok((text.geometry?.height ?? 0) > 0);
});

void test("AX geometry unions split fragments in document coordinates through a scrolled container", async () => {
  const page = await loadPage(`<!doctype html>
    <style>section { width: 72px; height: 24px; overflow: auto; font: 18px/24px monospace }</style>
    <section>one two three four five six seven</section>`, { viewport: VIEWPORT, runScripts: false });
  assert.ok(page !== null);
  const text = find(page.axTree, "StaticText", "one two three four five six seven");
  assert.ok(text?.geometry);
  const fragments = new Map(page.fragmentTree.fragments);
  const textFragment = [...fragments].find(([, fragment]) => fragment.node === text.nodeId);
  assert.ok(textFragment);
  const [textId, original] = textFragment;
  const parent = [...fragments].find(([, fragment]) => fragment.children.includes(textId));
  assert.ok(parent);
  const [parentId, container] = parent;
  const splitId = fragmentId(1_000_000);
  const box = original.box.borderBox;
  fragments.set(splitId, {
    ...original, children: [],
    box: { ...original.box, borderBox: { ...box, y: px(box.y + 24) } },
  });
  fragments.set(parentId, { ...container, children: [...container.children, splitId] });
  const section = [...page.dom.nodes.values()].find((node) => node.tag === "section");
  assert.ok(section);
  const scrolled = buildAxTree(page.dom, page.paintStyleOf ?? null, {
    ...page.fragmentTree, fragments, scrollOffsets: new Map([[section.id, { x: 0, y: 24 }]]),
  });
  assert.deepEqual(find(scrolled, "StaticText", text.name)?.geometry, {
    ...text.geometry, height: text.geometry.height + 24,
  });
});

void test("AX descriptions use aria-describedby; pseudo content joins names", async () => {
  const page = await loadPage(
    `<!doctype html><title>T</title><style>.x::before{content:"★"}</style>
     <button id="b" aria-describedby="d">Run</button><span id="d">starts the job</span>
     <button id="p" class="x">Go</button>`,
    { viewport: VIEWPORT, runScripts: false },
  );
  const button = find(page?.axTree, "button", "Run");
  assert.equal(button?.description, "starts the job");
  const pseudo = find(page?.axTree, "button", "★Go");
  assert.ok(pseudo !== undefined, "::before content contributes to the accessible name");
});


void test("axNodeAt returns the deepest node whose geometry contains the point", async () => {
  const page = await loadPage(
    `<!doctype html><title>T</title><button id="b" style="width:120px;height:40px">Press</button>`,
    { viewport: VIEWPORT, runScripts: false },
  );
  const button = find(page?.axTree, "button");
  assert.ok(button?.geometry !== null && button?.geometry !== undefined);
  const g = button.geometry;
  const hit = axNodeAt(page?.axTree ?? null, g.x + g.width / 2, g.y + g.height / 2);
  assert.ok(hit !== null);
  assert.ok(hit?.role === "StaticText" || hit?.role === "button", hit?.role);
  assert.equal(axNodeAt(page?.axTree ?? null, 1000, 1000), null);
});

void test("AX tree follows shadow slot projection order", async () => {
  const page = await loadPage(
    `<!doctype html><title>T</title>
     <div id="host"><span slot="a">light-a</span><span>light-default</span></div>
     <script>
       const host = document.getElementById("host");
       const root = host.attachShadow({ mode: "open" });
       root.innerHTML = '<span>shadow-first</span><slot name="a"></slot><span>shadow-last</span><slot></slot>';
     </script>`,
    { viewport: VIEWPORT, runScripts: true },
  );
  assert.ok(page !== null);
  const dump = axDump(page.axTree ?? null);
  const order = ["shadow-first", "light-a", "shadow-last", "light-default"];
  let last = -1;
  for (const name of order) {
    const at = dump.indexOf(name);
    assert.ok(at >= 0, `missing ${name} in \n${dump}`);
    assert.ok(at > last, `${name} is out of slot order`);
    last = at;
  }
});

void test("manual shadow slot changes keep painted pixels and accessibility order in sync", async () => {
  const page = await loadPage(`<!doctype html><title>Manual slots</title>
    <style>
      body{margin:0}
      button{display:block;width:40px;height:20px;padding:0;border:0}
      #first{background:#f00}
      #second{background:#00f}
    </style>
    <div id="host"><button id="first" aria-label="Alpha"></button><button id="second" aria-label="Beta"></button></div>
    <script>
      const root = document.getElementById("host").attachShadow({mode:"closed",slotAssignment:"manual"});
      root.innerHTML = "<slot></slot>";
      const slot = root.querySelector("slot");
      const first = document.getElementById("first"), second = document.getElementById("second");
      slot.assign(second, first);
      window.swap = () => {
        slot.assign(first, second);
        return slot.assignedNodes().map(node => node.id).join(",") + "|" + (first.assignedSlot === null);
      };
    </script>`, { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  assert.ok(page !== null);
  try {
    const firstPixel = (png: Uint8Array): number[] => [...decodePng(png).data.subarray(4 * (2 * VIEWPORT.width + 2), 4 * (2 * VIEWPORT.width + 2) + 4)];
    const initial = axDump(page.axTree ?? null);
    assert.ok(initial.includes("Alpha") && initial.includes("Beta"), initial);
    assert.ok(initial.indexOf("Beta") < initial.indexOf("Alpha"), initial);
    assert.deepEqual(firstPixel(page.pngBytes), [0, 0, 255, 255]);
    const swap = page.runtime?.globals?.["swap"] as (() => string) | undefined;
    assert.equal(swap?.(), "first,second|true");
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    const updated = axDump(next.axTree ?? null);
    assert.ok(updated.includes("Alpha") && updated.includes("Beta"), updated);
    assert.ok(updated.indexOf("Alpha") < updated.indexOf("Beta"), updated);
    assert.deepEqual(firstPixel(next.pngBytes), [255, 0, 0, 255]);
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

function byAxId(root: AXNode | null | undefined, id: number): AXNode | undefined {
  if (root === null || root === undefined) return undefined;
  if (root.id === id) return root;
  for (const c of root.children) {
    const hit = byAxId(c, id);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

function parentOf(root: AXNode, want: AXNode): AXNode | undefined {
  for (const c of root.children) {
    if (c === want) return root;
    const hit = parentOf(c, want);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

void test("aria-owns reparents, relations resolve to AX ids, actions are advertised", async () => {
  const page = await loadPage(`<!doctype html><title>T</title><body>
    <button id="btn">Go</button>
    <div id="owner" role="group" aria-owns="owned" aria-activedescendant="item"
         aria-flowto="btn" aria-controls="panel"><span>natural</span></div>
    <ul id="list"><li id="item">one</li></ul>
    <div id="owned">owned text</div>
    <div id="panel">panel</div>
    <input id="field" type="text">
    </body>`, { viewport: VIEWPORT, runScripts: false });
  const root = page?.axTree;
  assert.ok(root != null);
  const owner = find(root, "group");
  assert.ok(owner !== undefined);
  assert.equal(owner.relations.owns.length, 1);
  assert.equal(owner.relations.activeDescendant !== null, true);
  assert.equal(owner.relations.flowTo.length, 1);
  assert.equal(owner.relations.controls.length, 1);

  const owned = byAxId(root, owner.relations.owns[0] as number);
  assert.ok(owned !== undefined);
  assert.equal(parentOf(root, owned), owner, "aria-owns target moved under the owner");
  const active = byAxId(root, owner.relations.activeDescendant as number);
  assert.equal(active?.role, "listitem");
  const flow = byAxId(root, owner.relations.flowTo[0] as number);
  assert.equal(flow?.role, "button");

  const button = find(root, "button");
  assert.ok(button?.actions.includes("click"));
  assert.ok(button?.actions.includes("focus"));
  const field = find(root, "textbox");
  assert.ok(field?.actions.includes("setValue"));
  assert.ok(!field?.actions.includes("click"));

  const clicked: number[] = [];
  assert.equal(axPerform(button as AXNode, "click", { click: (id) => clicked.push(id) }), true);
  assert.deepEqual(clicked, [button?.nodeId]);
  assert.equal(axPerform(button as AXNode, "setValue", {}, "x"), false, "unadvertised action refuses");
  assert.equal(axPerform(field as AXNode, "setValue", {}, "x"), false, "no host callback ⇒ false");
  let focused: number | null = null;
  assert.equal(axPerform(field as AXNode, "focus", { focus: (id) => { focused = id; } }), true);
  assert.equal(focused, field?.nodeId);
});

void test("table cells associate column and row headers", async () => {
  const page = await loadPage(`<!doctype html><title>T</title><body>
    <table>
      <tr><th id="h1">Name</th><th id="h2">Age</th></tr>
      <tr><th id="h3" scope="row">Alice</th><td id="d1">30</td></tr>
    </table></body>`, { viewport: VIEWPORT, runScripts: false });
  const root = page?.axTree;
  assert.ok(root != null);
  const cell = find(root, "cell");
  assert.equal(cell?.name, "30");
  assert.equal(cell?.headers.length, 2);
  const names = cell?.headers.map((id) => byAxId(root, id)?.name).sort();
  assert.deepEqual(names, ["Age", "Alice"]);
});

void test("live regions diff into announcements (polite/assertive, atomic)", async () => {
  const html = `<!doctype html><title>T</title><body>
    <div id="live" aria-live="polite"><span id="a">A</span><span id="b">B</span></div>
    <div id="alert" role="alert" aria-atomic="true">old alert</div>
    <script>window.__m = () => {
      document.getElementById('b').textContent = 'B2';
      document.getElementById('alert').textContent = 'new alert';
      return true;
    };</script></body>`;
  const page = await loadPage(html, { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  assert.ok(page !== null);
  try {
    const mutate = (page.runtime?.globals as Record<string, unknown> | null)?.["__m"] as
      | (() => boolean)
      | undefined;
    assert.equal(mutate?.(), true);
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    const announcements = next.axAnnouncements ?? [];
    const polite = announcements.find((a) => a.politeness === "polite");
    const alert = announcements.find((a) => a.politeness === "assertive");
    assert.equal(polite?.text, "B2", "non-atomic announces only the changed run");
    assert.equal(alert?.text, "new alert");
    assert.equal(alert?.atomic, true);
    assert.ok(alert?.relevant.includes("text"));
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("a deferred tree preserves the painted frame when a quiet region becomes live", async t => {
  const page = await loadPage(`<!doctype html><style>.skip{visibility:hidden}button:before{content:"See "}</style>
    <input value="original"><button>details</button><div id="region"><span>same</span><span>before</span></div>
    <span class="skip">hidden</span>${"<p>item</p>".repeat(60)}
    <script>window.update = () => {
      document.querySelector("input").value = "new";
      document.querySelector("#region").setAttribute("aria-live", "polite");
      document.querySelector("#region span:last-child").textContent = "after";
    }</script>`, { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  assert.ok(page?.runtime);
  t.after(() => page.runtime?.disposeWorkers?.());
  (page.runtime.globals?.["update"] as () => void)();
  const next = await repaintPage(page, VIEWPORT);
  assert.deepEqual(next.axAnnouncements?.map(a => a.text), ["after"]);
  assert.equal(find(page.axTree, "textbox")?.value, "original");
  assert.equal(find(next.axTree, "textbox")?.value, "new");
  assert.equal(find(page.axTree, "StaticText", "hidden"), undefined);
  assert.ok(find(page.axTree, "button", "See details"));
  assert.ok(find(page.axTree, "StaticText", "before"));
});
