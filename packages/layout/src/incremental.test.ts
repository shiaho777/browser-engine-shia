/**
 * RFC 0038: incremental layout — subtree reuse at formatting-context
 * boundaries. Unit-level harness: hand-built DomTrees, a caller-owned
 * {@link IncrementalLayout} store, and a `clean` oracle standing in for the
 * session's damage tracker.
 */
import test from "node:test";

import assert from "node:assert/strict";

import { PackedFragments } from "./retained-flow.js";
import { deepFreeze, fragmentId, nodeId, px } from "@browser-engine/ir";
import type {
  Color,
  ComputedStyle,
  DisplayValue,
  DomNode,
  DomTree,
  Edges,
  Fragment,
  FragmentId,
  NodeId,
  Px,
} from "@browser-engine/ir";

import { FlowMeasurements, fontSelection, fragmentIndexSource, layout, LayoutFragmentCache, projectScrollLayout, RetainedFlow, retainedFragmentIndex } from "./index.js";
import type { CachedSubtree, IncrementalLayout } from "./index.js";

interface NodeSpec {
  readonly id: number;
  readonly kind: DomNode["kind"];
  readonly tag?: string;
  readonly text?: string;
  readonly children?: readonly number[];
  readonly parent: number | null;
}

function buildDom(specs: readonly NodeSpec[]): DomTree {
  const nodes = new Map<NodeId, DomNode>();
  for (const spec of specs) {
    const base = {
      id: nodeId(spec.id),
      kind: spec.kind,
      children: (spec.children ?? []).map(nodeId),
      parent: spec.parent === null ? null : nodeId(spec.parent),
    };
    const node: DomNode =
      spec.kind === "element"
        ? { ...base, tag: spec.tag ?? "", attrs: new Map<string, string>() }
        : spec.kind === "text" || spec.kind === "comment"
          ? { ...base, text: spec.text ?? "" }
          : base;
    nodes.set(node.id, node);
  }
  return deepFreeze({ root: nodeId(0), nodes } as unknown as DomTree);
}

const BLACK: Color = { r: 0, g: 0, b: 0, a: 1 };
const TRANSPARENT: Color = { r: 0, g: 0, b: 0, a: 0 };
const ZERO_EDGES: Edges<Px> = { top: px(0), right: px(0), bottom: px(0), left: px(0) };

interface StyleSpec {
  readonly display?: DisplayValue;
  readonly width?: number | "auto";
  readonly height?: number | "auto";
  readonly extra?: Readonly<Record<string, unknown>>;
}

function makeStyle(spec: StyleSpec = {}): ComputedStyle {
  const style: Record<string, unknown> = {
    display: spec.display ?? "inline",
    color: BLACK,
    fontSize: px(16),
    margin: ZERO_EDGES,
    width: spec.width ?? "auto",
    height: spec.height ?? "auto",
    backgroundColor: TRANSPARENT,
  };
  if (spec.extra !== undefined) Object.assign(style, spec.extra);
  return deepFreeze(style as unknown as ComputedStyle);
}

/** A caller-side damage oracle: `dirty` ids fail clean(), everything else passes. */
function makeStore(): IncrementalLayout & { dirty: Set<NodeId> } {
  const dirty = new Set<NodeId>();
  return {
    dirty,
    clean: (id: NodeId) => !dirty.has(id),
    entries: new Map<NodeId, CachedSubtree>(),
    epoch: 0,
    stats: { hits: 0, misses: 0, stores: 0, bypassed: 0 },
  };
}

/** Flatten a FragmentTree to node→borderBox for equality comparison. */
function boxesOf(tree: ReturnType<typeof layout>): Map<string, string> {
  const out = new Map<string, string>();
  for (const f of tree.fragments.values()) {
    const bb = f.box.borderBox;
    out.set(`${String(f.node)}@${bb.x},${bb.y},${bb.width}x${bb.height}`, JSON.stringify(bb));
  }
  return out;
}

/**
 * document(0)
 * ├─ div#a(1, overflow:hidden) ─ p(2) ─ "alpha"(3)
 * └─ div#b(4, overflow:hidden) ─ p(5) ─ "beta"(6)
 */
function twoPanelDom(): DomTree {
  return buildDom([
    { id: 0, kind: "document", parent: null, children: [1, 4] },
    { id: 1, kind: "element", tag: "div", parent: 0, children: [2] },
    { id: 2, kind: "element", tag: "p", parent: 1, children: [3] },
    { id: 3, kind: "text", parent: 2, text: "alpha panel" },
    { id: 4, kind: "element", tag: "div", parent: 0, children: [5] },
    { id: 5, kind: "element", tag: "p", parent: 4, children: [6] },
    { id: 6, kind: "text", parent: 5, text: "beta panel" },
  ]);
}

void test("font selections share identical inputs without losing synthesis or variation settings", () => {
  const style = { ...makeStyle(), fontFamily: "Example", fontSynthesisWeight: "none" };
  const base = fontSelection(Object.freeze(style));
  assert.equal(base.synthesis, "style small-caps position");
  assert.equal(fontSelection(Object.freeze({ ...style, width: px(123) })), base);
  const varied = fontSelection(Object.freeze({ ...style, fontVariationSettings: '"wght" 550' }));
  assert.equal(varied.variationSettings, '"wght" 550');
  assert.equal(fontSelection(Object.freeze({ ...style, fontSynthesisWeight: "auto" })).synthesis, undefined);
  assert.notEqual(fontSelection({ ...style }), base);
});

function bfcStyles(): Map<number, ComputedStyle> {
  return new Map([
    [1, makeStyle({ display: "block", extra: { overflow: "hidden" } })],
    [2, makeStyle({ display: "block" })],
    [4, makeStyle({ display: "block", extra: { overflow: "hidden" } })],
    [5, makeStyle({ display: "block" })],
  ]);
}

void test("a clean BFC boundary replays with identical geometry", () => {
  const dom = twoPanelDom();
  const styles = new Map(bfcStyles());
  const incr = makeStore();
  const styleOf = (n: NodeId) => styles.get(n) ?? makeStyle({ display: "block" });

  const first = layout(dom, styleOf, { incremental: incr });
  assert.equal(incr.stats?.stores, 2); // both BFC panels stored

  incr.dirty.add(nodeId(4)); // only #b mutated
  const second = layout(dom, styleOf, { incremental: incr });
  assert.equal(incr.stats?.hits, 1); // #a replayed
  assert.ok(second.fragments.size === first.fragments.size);

  // Replay must be geometrically identical to a cache-free run.
  const fresh = layout(dom, styleOf, {});
  const a = [...boxesOf(second)].sort();
  const b = [...boxesOf(fresh)].sort();
  assert.deepEqual(a, b);
});

void test("replayed fragments keep their cached frozen objects (no clones)", () => {
  const dom = twoPanelDom();
  const styles = new Map(bfcStyles());
  const incr = makeStore();
  const styleOf = (n: NodeId) => styles.get(n) ?? makeStyle({ display: "block" });

  layout(dom, styleOf, { incremental: incr });
  const oldEntry = incr.entries.get(nodeId(1));
  assert.ok(oldEntry !== undefined);
  const oldIds = [...oldEntry.descendants.keys()];
  const maxOldId = Math.max(...oldIds.map(Number));

  incr.dirty.add(nodeId(4));
  const second = layout(dom, styleOf, { incremental: incr });
  // Same frozen fragment objects under the SAME ids — replay is allocation-free.
  for (const id of oldIds) {
    assert.equal(second.fragments.get(id), oldEntry.descendants.get(id));
  }
  // New allocations start above the replayed high-water mark.
  assert.ok(Number(second.root) > maxOldId, "new root id avoids cached ids");
  assert.ok(oldIds.some((id) => second.fragments.get(id)?.node === nodeId(2)));
});

void test("a subtree that pushes out-of-flow requests is never cached", () => {
  // #abs child escapes its BFC parent (static position → not a CB owner),
  // so the parent's subtree contributes absReqs to an ancestor frame.
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "div", parent: 0, children: [2, 4] },
    { id: 2, kind: "element", tag: "p", parent: 1, children: [3] },
    { id: 3, kind: "text", parent: 2, text: "flow" },
    { id: 4, kind: "element", tag: "div", parent: 1, children: [] },
  ]);
  const styles = new Map([
    [1, makeStyle({ display: "block", extra: { overflow: "hidden" } })],
    [4, makeStyle({ display: "block", extra: { position: "absolute", top: px(10), left: px(10) } })],
  ]);
  const incr = makeStore();
  const styleOf = (n: NodeId) => styles.get(n) ?? makeStyle({ display: "block" });

  layout(dom, styleOf, { incremental: incr });
  assert.equal(incr.entries.has(nodeId(1)), false); // leaked OOF → not cached
  assert.ok((incr.stats?.bypassed ?? 0) >= 1);
});

void test("plain in-flow blocks are never treated as boundaries", () => {
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "div", parent: 0, children: [2] },
    { id: 2, kind: "element", tag: "p", parent: 1, children: [3] },
    { id: 3, kind: "text", parent: 2, text: "plain" },
  ]);
  const styles = new Map([[1, makeStyle({ display: "block" })]]);
  const incr = makeStore();
  layout(dom, (n) => styles.get(n) ?? makeStyle({ display: "block" }), { incremental: incr });
  // div(1) participates in the root BFC — no entry may be recorded.
  assert.equal(incr.entries.size, 0);
});

void test("a changed containing width misses even when the subtree is clean", () => {
  const dom = twoPanelDom();
  const styles = new Map(bfcStyles());
  const incr = makeStore();
  const styleOf = (n: NodeId) => styles.get(n) ?? makeStyle({ display: "block" });

  layout(dom, styleOf, { incremental: incr });
  // Root now lays out at a narrower viewport — containing width differs.
  const narrow = layout(dom, styleOf, { incremental: incr, viewportWidth: px(400) });
  assert.ok(narrow.fragments.size > 0);
  assert.equal(incr.stats?.hits, 0); // nothing may hit at a new width
});

void test("epoch drift invalidates every entry at once", () => {
  const dom = twoPanelDom();
  const styles = new Map(bfcStyles());
  const incr = makeStore();
  const styleOf = (n: NodeId) => styles.get(n) ?? makeStyle({ display: "block" });

  layout(dom, styleOf, { incremental: incr });
  incr.epoch += 1; // caller-side global change (viewport, sheets…)
  layout(dom, styleOf, { incremental: incr });
  assert.equal(incr.stats?.hits, 0);
});

void test("flex items are boundaries — a clean item replays inside a mutated sibling flow", () => {
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "div", parent: 0, children: [2, 4] },
    { id: 2, kind: "element", tag: "div", parent: 1, children: [3] },
    { id: 3, kind: "text", parent: 2, text: "item one" },
    { id: 4, kind: "element", tag: "div", parent: 1, children: [5] },
    { id: 5, kind: "text", parent: 4, text: "item two" },
  ]);
  const styles = new Map<number, ComputedStyle>([
    [1, makeStyle({ display: "block", extra: { display: "flex" } })],
  ]);
  const incr = makeStore();
  const styleOf = (n: NodeId) => styles.get(n) ?? makeStyle({ display: "block" });

  layout(dom, styleOf, { incremental: incr });
  const flexEntries = [...incr.entries.keys()];
  assert.ok(flexEntries.length >= 2, `flex items must cache, got ${flexEntries.length}`);

  incr.dirty.add(nodeId(4));
  const second = layout(dom, styleOf, { incremental: incr });
  assert.ok((incr.stats?.hits ?? 0) >= 1);
  const fresh = layout(dom, styleOf, {});
  assert.deepEqual([...boxesOf(second)].sort(), [...boxesOf(fresh)].sort());
});

void test("a cached subtree under a repositioned parent lands at its NEW coordinates", () => {
  // Move #b down via margin on #a — #b's replayed subtree must still take its
  // fresh position (fragments are parent-relative, so geometry is identical).
  const dom = twoPanelDom();
  const styles = new Map(bfcStyles());
  const incr = makeStore();
  const styleOf = (n: NodeId) => styles.get(n) ?? makeStyle({ display: "block" });

  layout(dom, styleOf, { incremental: incr });
  // Mutate #a's style (simulated: taller margin) — #a dirty, #b clean.
  styles.set(1, makeStyle({ display: "block", extra: { overflow: "hidden", marginTop: px(40) } }));
  incr.dirty.add(nodeId(1));
  const second = layout(dom, styleOf, { incremental: incr });
  const fresh = layout(dom, styleOf, {});
  assert.deepEqual([...boxesOf(second)].sort(), [...boxesOf(fresh)].sort());
  assert.ok((incr.stats?.hits ?? 0) >= 1);
});

void test("fragment replay preserves the text run verbatim", () => {
  const dom = twoPanelDom();
  const styles = new Map(bfcStyles());
  const incr = makeStore();
  const styleOf = (n: NodeId) => styles.get(n) ?? makeStyle({ display: "block" });

  const first = layout(dom, styleOf, { incremental: incr });
  const textFrag = [...first.fragments.values()].find(
    (f: Fragment) => f.node === nodeId(3),
  );
  assert.ok(textFrag?.text !== undefined);

  incr.dirty.add(nodeId(4));
  const second = layout(dom, styleOf, { incremental: incr });
  const replayedText = [...second.fragments.values()].find(
    (f: Fragment) => f.node === nodeId(3),
  );
  // The text run is the SAME frozen payload — glyphs shared verbatim.
  assert.equal(replayedText?.text, textFrag.text);
});

void test("padded plain blocks are replay boundaries when no float can reach in", () => {
  const dom = twoPanelDom();
  const padded = makeStyle({
    display: "block",
    extra: { padding: { top: 4, right: 4, bottom: 4, left: 4 } },
  });
  const styles = new Map([
    [1, padded],
    [2, makeStyle({ display: "block" })],
    [4, padded],
    [5, makeStyle({ display: "block" })],
  ]);
  const incr = makeStore();
  const styleOf = (n: NodeId) => styles.get(n) ?? makeStyle({ display: "block" });

  const first = layout(dom, styleOf, { incremental: incr });
  assert.ok((incr.stats?.stores ?? 0) >= 2, "both padded panels stored");

  incr.dirty.add(nodeId(4)); // only #b mutated
  const second = layout(dom, styleOf, { incremental: incr });
  assert.ok((incr.stats?.hits ?? 0) >= 1, "the clean padded panel replayed");
  const fresh = layout(dom, styleOf, {});
  assert.deepEqual([...boxesOf(second)].sort(), [...boxesOf(fresh)].sort());
  assert.ok(second.fragments.size > 0 && first.fragments.size > 0);
});

void test("a plain block with an escaping float is never a replay boundary", () => {
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "div", parent: 0, children: [2, 3] },
    { id: 2, kind: "element", tag: "div", parent: 1, children: [] },
    { id: 3, kind: "element", tag: "p", parent: 1, children: [4] },
    { id: 4, kind: "text", parent: 3, text: "wrapped" },
  ]);
  const styles = new Map([
    [1, makeStyle({
      display: "block",
      extra: { padding: { top: 4, right: 4, bottom: 4, left: 4 } },
    })],
    [2, makeStyle({
      display: "block",
      width: 24,
      height: 24,
      extra: { float: "left" },
    })],
    [3, makeStyle({ display: "block" })],
  ]);
  const incr = makeStore();
  layout(dom, (n) => styles.get(n) ?? makeStyle({ display: "block" }), { incremental: incr });
  assert.equal(incr.entries.has(nodeId(1)), false, "escaping float disables plain-block reuse");
});

void test("packed descendants retain insertion order and reject overlapping replay", () => {
  for (const order of [[8, 6, 4, 2, 7, 5, 3, 1], [100, 21, 200, 12],
    Array.from({ length: 513 }, (_, i) => 1 + ((i * 128) % 513))]) {
    const map = new Map(order.map(key => [fragmentId(key), { node: nodeId(key) } as Fragment]));
    const packed = new PackedFragments(map);
    const restored = new Map<FragmentId, Fragment>();
    assert.equal(packed.occupied(restored), false);
    assert.equal(packed.matches(restored), false);
    packed.restore(restored);
    assert.equal(packed.matches(restored), true);
    assert.equal(packed.occupied(restored), true);
    assert.deepEqual([...restored], [...map]);
    assert.deepEqual([...packed], [...map]);
    assert.equal(packed.get(fragmentId(0)), undefined);
  }
});

void test("small subtree storage promotes on the ninth descendant without dropping earlier children", () => {
  const children = Array.from({ length: 9 }, (_, i) => i + 2);
  const dom = buildDom([
    { id: 0, kind: "document", children: [1], parent: null },
    { id: 1, kind: "element", tag: "div", children, parent: 0 },
    ...children.map((id): NodeSpec => ({ id, kind: "element", tag: "p", parent: 1 })),
  ]);
  const parent = makeStyle({ display: "block", extra: { overflow: "hidden" } });
  const child = makeStyle({ display: "block", height: 10 });
  const styleOf = (id: NodeId) => id === 1 ? parent : child;
  const entries = new LayoutFragmentCache();
  const incremental = { ...makeStore(), entries };
  const initial = layout(dom, styleOf, { incremental });
  const items = entries.get(nodeId(1))!.descendants;
  assert.deepEqual([...items.values()].map(item => item.node), children);
  assert.ok(items instanceof Map);
  assert.deepEqual(boxesOf(layout(dom, styleOf, { incremental })), boxesOf(initial));
});

void test("incremental flex rows move after one edit without moving the old snapshot", () => {
  const rows = Array.from({length: 30}, (_, i) => 2 + i * 2);
  const dom = buildDom([
    { id: 0, kind: "document", children: [1], parent: null },
    { id: 1, kind: "element", tag: "main", children: rows, parent: 0 },
    ...rows.flatMap((id): NodeSpec[] => [
      { id, kind: "element", tag: "section", children: [id + 1], parent: 1 },
      { id: id + 1, kind: "element", tag: "span", parent: id },
    ]),
  ]);
  const common = makeStyle({ display: "block" });
  const card = makeStyle({ display: "block", height: 32, extra: { display: "flex", alignItems: "stretch" } });
  const styles = new Map(rows.map(id => [id, card]));
  const styleOf = (id: NodeId) => styles.get(id) ?? common;
  const entries = new LayoutFragmentCache();
  const incremental = { ...makeStore(), entries };
  const initial = layout(dom, styleOf, { incremental });
  const boxes = boxesOf(initial);
  const before = entries.get(nodeId(4))!;
  assert.ok(before.descendants instanceof PackedFragments);
  const other = entries.get(nodeId(6))!;
  entries.set(nodeId(6), { ...other, descendants: new Map(other.descendants) });
  entries.setBackground(true);
  entries.trimBackground(entries.size, initial.fragments);
  entries.setBackground(false);
  const packed = entries.get(nodeId(4))!;
  assert.equal(packed, before);
  const migrated = entries.get(nodeId(6))!;
  assert.ok(migrated.descendants instanceof PackedFragments);
  assert.deepEqual([...migrated.descendants], [...other.descendants]);
  styles.set(10, makeStyle({ display: "block", height: 64, extra: { display: "flex", alignItems: "stretch" } }));
  incremental.dirty.add(nodeId(10));
  const changed = layout(dom, styleOf, { incremental });
  assert.deepEqual(boxesOf(changed), boxesOf(layout(dom, styleOf)));
  assert.deepEqual(boxesOf(initial), boxes);
  const row = (tree: typeof initial, id: number) => [...tree.fragments.values()].find(f => f.node === id)!;
  assert.equal(row(initial, 4), row(changed, 4));
  assert.equal(row(changed, 18).box.borderBox.y - row(initial, 18).box.borderBox.y, 32);
  assert.equal(row(changed, 11).box.borderBox.height, 64);
});

void test("nested scrollport, fixed and sticky constraints match fresh layout on both axes and reversal", () => {
  const dom = buildDom([
    { id: 0, kind: "document", children: [1, 6], parent: null },
    { id: 1, kind: "element", tag: "main", children: [2, 5], parent: 0 },
    { id: 2, kind: "element", tag: "section", children: [3, 4], parent: 1 },
    { id: 3, kind: "element", tag: "header", parent: 2 },
    { id: 4, kind: "element", tag: "article", parent: 2 },
    { id: 5, kind: "element", tag: "footer", parent: 1 },
    { id: 6, kind: "element", tag: "aside", parent: 0 },
  ]);
  const styles = [
    makeStyle({ display: "block" }),
    makeStyle({ display: "block", width: 960 }),
    makeStyle({ display: "block", height: 130, width: 240, extra: { position: "sticky", top: 5, left: 3, overflow: "auto" } }),
    makeStyle({ display: "block", height: 30, width: 70, extra: { position: "sticky", left: 2, top: 4 } }),
    makeStyle({ display: "block", height: 520, width: 740 }),
    makeStyle({ display: "block", height: 860 }),
    makeStyle({ display: "block", height: 22, width: 88, extra: { position: "fixed", left: 9, top: 12 } }),
  ];
  const styleOf = (id: NodeId) => styles[id]!;
  const viewport = { viewportWidth: px(350), viewportHeight: px(230) };
  const incremental = makeStore();
  layout(dom, styleOf, { ...viewport, incremental });
  let current = layout(dom, styleOf, { ...viewport, incremental });
  for (const distance of [44, 205, 3, 0]) {
    const scrollOffsets = new Map([[nodeId(2), {x: distance, y: distance / 2}]]);
    const projected = projectScrollLayout(current, distance, distance, scrollOffsets);
    assert.ok(projected);
    assert.equal(fragmentIndexSource(projected), fragmentIndexSource(current));
    const fresh = layout(dom, styleOf, { ...viewport, scrollX: distance, scrollY: distance, scrollOffsets });
    assert.deepEqual(boxesOf(projected), boxesOf(fresh));
    assert.deepEqual(projected.scrollOffsets, fresh.scrollOffsets);
    current = projected;
  }
});

void test("retained flow reflows only dirty rows and preserves independent snapshots and siblings", () => {
  const rows = Array.from({ length: 96 }, (_, i) => 2 + i * 2);
  const dom = buildDom([
    { id: 0, kind: "document", children: [1, 201], parent: null },
    { id: 1, kind: "element", tag: "main", children: rows, parent: 0 },
    { id: 201, kind: "element", tag: "footer", parent: 0 },
    ...rows.flatMap((id): NodeSpec[] => [
      { id, kind: "element", tag: "section", children: [id + 1], parent: 1 },
      { id: id + 1, kind: "element", tag: "span", parent: id },
    ]),
  ]);
  const common = makeStyle({ display: "block" });
  const row = (height: number) => makeStyle({ height, extra: { display: "flex", alignItems: "stretch" } });
  const styles = new Map(rows.map(id => [id, row(36)]));
  const flow = new RetainedFlow();
  const incremental = { ...makeStore(), flow };
  const seen = new Set<NodeId>();
  const styleOf = (id: NodeId) => {
    seen.add(id);
    return styles.get(id) ?? common;
  };
  const initial = layout(dom, styleOf, { incremental });
  const boxes = boxesOf(initial);
  const change = (id: number, style: ComputedStyle) => {
    styles.set(id, style);
    flow.invalidate(dom, nodeId(id));
    incremental.entries.delete(nodeId(id));
    incremental.entries.delete(nodeId(id + 1));
  };
  change(12, row(56));
  change(172, row(18));
  seen.clear();
  const edited = layout(dom, styleOf, { incremental });
  const index = retainedFragmentIndex(edited);
  assert.ok(index);
  assert.ok(seen.size < 16);
  assert.equal(index.parents.get(index.byNode.get(nodeId(13))!), index.byNode.get(nodeId(12)));
  assert.equal(index.parents.get(index.byNode.get(nodeId(12))!), index.byNode.get(nodeId(1)));
  assert.equal(edited.fragments.size, initial.fragments.size);
  assert.equal(new Map(edited.fragments).size, initial.fragments.size);
  const firstEdit = boxesOf(edited);
  assert.deepEqual(firstEdit, boxesOf(layout(dom, styleOf)));
  for (const id of [192, 94, 8, 2, 12, 190, 10, 96, 98]) change(id, row(id % 29 + 4));
  const later = layout(dom, styleOf, { incremental });
  assert.deepEqual(boxesOf(later), boxesOf(layout(dom, styleOf)));
  assert.deepEqual(boxesOf(edited), firstEdit);
  assert.deepEqual(boxesOf(initial), boxes);
  change(18, makeStyle({ display: "block", height: 24 }));
  const fallback = layout(dom, styleOf, { incremental });
  assert.equal(retainedFragmentIndex(fallback), undefined);
  assert.deepEqual(boxesOf(fallback), boxesOf(layout(dom, styleOf)));
});

void test("definite single rows preserve generic placement, baselines, glyphs, selections and carets", () => {
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "section", parent: 0, children: [2, 4, 6] },
    { id: 2, kind: "element", tag: "div", parent: 1, children: [3] },
    { id: 3, kind: "text", parent: 2, text: "HELLO 23" },
    { id: 4, kind: "element", tag: "div", parent: 1, children: [5] },
    { id: 5, kind: "text", parent: 4, text: "中文标题" },
    { id: 6, kind: "element", tag: "div", parent: 1 },
  ]);
  const geometry = (generic: boolean, width: number) => {
    const root = makeStyle({ display: "block" });
    const row = makeStyle({ display: "flex", width, height: 42, extra: { columnGap: 4 } });
    const item = makeStyle({ display: "block", width: 96, extra: { order: generic ? 1 : 0 } });
    const text = makeStyle({ extra: { textTransform: generic ? "uppercase" : "none", wordSpacing: px(2) } });
    const tree = layout(dom, id => id === 0 ? root : id === 1 ? row : id === 3 || id === 5 ? text : item,
      { textRangeGeometry: true });
    const fragments = [...tree.fragments.values()];
    assert.equal(fragments.find(f => f.node === 3)?.text?.ranges?.length, width === 350 ? 8 : 7);
    assert.equal(fragments.find(f => f.node === 5)?.text?.glyphs.length, 4);
    return fragments.map(({ node, box, firstBaseline, lastBaseline, text }) => ({
      node, box, firstBaseline, lastBaseline, glyphs: text?.glyphs, ranges: [...(text?.ranges ?? [])],
      selections: [[0, 0], [1, 3], [3, 3], [5, 6], [6, 8], [8, 8]].map(([from, to]) =>
        text?.ranges?.rectangles(from!, to!, false)),
    }));
  };
  for (const width of [350, 130]) assert.deepEqual(geometry(false, width), geometry(true, width));
});

void test("geometry snapshots defer glyph placement without losing fallback metrics or immutable text", () => {
  const dom = buildDom([
    { id: 0, kind: "document", children: [1], parent: null },
    { id: 1, kind: "element", tag: "section", parent: 0, children: [2, 4] },
    { id: 2, kind: "element", tag: "div", parent: 1, children: [3] },
    { id: 3, kind: "text", text: "ABC 19", parent: 2 },
    { id: 4, kind: "element", tag: "div", parent: 1, children: [5] },
    { id: 5, kind: "text", text: "ABC 19", parent: 4 },
  ]);
  const styles = [makeStyle({ display: "block" }), makeStyle({ display: "flex", height: 48 }),
    makeStyle({ display: "block", width: 180 }), makeStyle({ extra: { lineHeight: "normal" } })];
  styles.push(styles[2]!, styles[3]!);
  let reads = 0;
  const readCount = () => reads;
  const shaper = {
    fontMetrics: () => ({ ascentEm: 0.8, descentEm: 0.2 }),
    glyphLineMetrics: (face: number) => ({ ascentEm: face ? 1.2 : 0.8, descentEm: 0.2 }),
    shapeLine(text: string) {
      return { advance: px(text.length * 9), glyphs: [...text].map((letter, i) => ({
        get glyphId() { reads++; return letter.charCodeAt(0); },
        advance: px(9), xOffset: px(i), yOffset: px(1), faceIndex: letter === "9" ? 1 : 0, cluster: i,
      })) };
    },
  };
  const incremental = { ...makeStore(), flow: new RetainedFlow() };
  const deferred = layout(dom, id => styles[id]!, { shaper, deferGlyphs: true, incremental });
  const line = [...deferred.fragments.values()].find(f => f.node === 3)!;
  assert.equal([...deferred.fragments.values()].find(f => f.node === 5)!.text, line.text);
  assert.equal(readCount(), 0);
  const glyphs = line.text!.glyphs;
  assert.equal(readCount(), 5);
  assert.equal(line.text!.glyphs, glyphs);
  assert.ok(Object.isFrozen(glyphs) && glyphs.every(Object.isFrozen));
  const full = layout(dom, id => styles[id]!, { shaper, textRangeGeometry: true });
  const reference = [...full.fragments.values()].find(f => f.node === 3)!;
  assert.equal(line.firstBaseline, reference.firstBaseline);
  assert.deepEqual(glyphs, reference.text!.glyphs);
  assert.deepEqual(boxesOf(deferred), boxesOf(full));
  assert.equal({ ...line.text! }.glyphs, glyphs);
  const beforeRanges = readCount();
  const live = layout(dom, id => styles[id]!, { shaper, deferGlyphs: true, textRangeGeometry: true });
  const text = [...live.fragments.values()].find(f => f.node === 3)!.text!;
  assert.equal(readCount(), beforeRanges);
  assert.deepEqual([...text.ranges!], [...reference.text!.ranges!]);
  assert.ok(Object.isFrozen(text.ranges));
  assert.deepEqual(text.glyphs, glyphs);
  assert.equal(readCount(), beforeRanges + 5);
});

void test("fixed text rows match normal layout with gaps, wrapping, decoration and generated content", () => {
  const dom = buildDom([
    { id: 0, kind: "document", children: [1], parent: null },
    { id: 1, kind: "element", tag: "section", children: [2, 4], parent: 0 },
    { id: 2, kind: "element", tag: "span", children: [3], parent: 1 },
    { id: 3, kind: "text", text: "中文", parent: 2 },
    { id: 4, kind: "element", tag: "span", children: [5], parent: 1 },
    { id: 5, kind: "text", text: "hello world", parent: 4 },
  ]);
  for (const extra of [{}, { textDecorationLine: "underline" }, { beforeContent: "new" }, { overflowY: "auto" }]) {
    for (const width of [56, 176]) {
      const styles = [makeStyle({ display: "block" }), makeStyle({ display: "flex", height: 60, extra: { columnGap: 5 } }),
        makeStyle({ display: "block", width: 90 }), makeStyle({}), makeStyle({ display: "block", width, extra }), makeStyle({})];
      const styleOf = (id: NodeId) => styles[id]!;
      const incremental = { ...makeStore(), flow: new RetainedFlow() };
      const fast = layout(dom, styleOf, { incremental, deferGlyphs: true });
      const normal = layout(dom, styleOf);
      assert.deepEqual([...fast.fragments], [...normal.fragments]);
    }
  }
});

void test("wrapped paragraph glyphs and selections agree with full layout before and after scrolling", () => {
  const paragraph = "First line,\nfirst line. Wrap 123  and a long word in this paragraph. 再见";
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "p", parent: 0, children: [2] },
    { id: 2, kind: "text", parent: 1, text: paragraph },
  ]);
  for (const textAlign of ["left", "center", "right", "justify"]) {
    const extra = { textAlign, lineHeight: "normal" };
    const styles = [makeStyle({ display: "block" }), makeStyle({ display: "block", width: 119, extra }), makeStyle({ extra })];
    const input = { textRangeGeometry: true, viewportWidth: px(300), scrollY: 70 };
    const full = layout(dom, id => styles[id]!, input);
    const lazy = layout(dom, id => styles[id]!, { ...input, deferGlyphs: true });
    const actual = [...lazy.fragments.values()].find(f => f.node === 2)!.text!;
    const expected = [...full.fragments.values()].find(f => f.node === 2)!.text!;
    assert.deepEqual(boxesOf(lazy), boxesOf(full));
    if (textAlign !== "justify") assert.equal(typeof Object.getOwnPropertyDescriptor(actual, "glyphs")?.get, "function");
    assert.deepEqual([...actual.ranges!], [...expected.ranges!]);
    assert.deepEqual(actual.glyphs, expected.glyphs);
    assert.deepEqual(actual.ranges!.rectangles(6, 50, false), expected.ranges!.rectangles(6, 50, false));
    assert.deepEqual(actual.ranges!.rectangles(13, 13, false), expected.ranges!.rectangles(13, 13, false));
  }
});

void test("row offsets across block boundaries track pending edits and skips", () => {
  const rows = Array.from({ length: 135 }, (_, index): NodeSpec => ({
    id: index + 2, parent: 1, kind: index === 32 ? "comment" : "element", tag: "section",
  }));
  const dom = buildDom([{ id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "main", parent: 0, children: rows.map(row => row.id) }, ...rows]);
  const owner = dom.nodes.get(nodeId(1))!;
  const heights = rows.map((row, index) => row.kind === "comment" ? 0 : 20 + index % 7);
  const block = makeStyle({ display: "block" });
  const style = (id: NodeId) => id === owner.id ? block : makeStyle({ display: "flex", height: heights[id - 2]! });
  const flow = FlowMeasurements.create(dom, owner, style, px(600))!;
  const check = () => {
    let top = 0;
    for (let index = 0; index < rows.length; index++) {
      if (!heights[index]) continue;
      const row = dom.nodes.get(owner.children[index]!)!;
      assert.equal(flow.read(dom, row, style)?.borderBox.y, top);
      top += heights[index]!;
    }
    assert.equal(flow.read(dom, owner, style, true)?.height, top);
  };
  check();
  for (const index of [0, 31, 33, 63, 64, 96, 97, 134]) {
    heights[index] = 35.5;
    flow.invalidate(dom, owner.children[index]!);
  }
  check();
});

void test("single-line flex items preserve intrinsic widths, padding, baselines and wrapping", () => {
  const dom = buildDom([
    { id: 0, kind: "document", children: [1], parent: null },
    { id: 1, kind: "element", tag: "section", children: [2, 4], parent: 0 },
    { id: 2, kind: "element", tag: "b", children: [3], parent: 1 },
    { id: 3, kind: "text", text: "Article 1", parent: 2 },
    { id: 4, kind: "element", tag: "span", children: [5], parent: 1 },
    { id: 5, kind: "text", text: "Document 1 / item 240", parent: 4 },
  ]);
  for (const alignItems of ["center", "flex-end", "start"]) for (const width of [100, 800]) {
    const styles = [makeStyle({ display: "block" }),
      makeStyle({ display: "flex", width, height: 66, extra: { alignItems, columnGap: 8, paddingTop: 6 } }),
      makeStyle({ display: "block", width: 160, extra: { paddingLeft: 16, paddingTop: 5 } }),
      makeStyle(), makeStyle({ display: "block" }), makeStyle()];
    const styleOf = (id: NodeId) => styles[id]!;
    const fast = layout(dom, styleOf, { deferGlyphs: true, textRangeGeometry: true });
    const full = layout(dom, styleOf, { textRangeGeometry: true });
    assert.deepEqual([...fast.fragments], [...full.fragments]);
    for (const [id, fragment] of fast.fragments) {
      if (fragment.text) assert.deepEqual([...fragment.text.ranges!], [...full.fragments.get(id)!.text!.ranges!]);
    }
  }
});

void test("repeated flex rows recalculate intrinsic text widths and fall back when a later row wraps", () => {
  const specs: NodeSpec[] = [
    { id: 0, kind: "document", children: [1], parent: null },
    { id: 1, kind: "element", tag: "main", children: [2, 5, 8, 11], parent: 0 },
  ];
  const styles = [makeStyle({ display: "block" }), makeStyle({ display: "block" })];
  const row = makeStyle({ display: "flex", width: 250, height: 66, extra: { alignItems: "center", paddingTop: 6 } });
  const item = makeStyle({ display: "block" });
  const body = makeStyle();
  for (const text of ["A", "Different width", "long text ".repeat(20), "Short again"]) {
    const id = specs.length;
    specs.push({ id, kind: "element", tag: "section", children: [id + 1], parent: 1 },
      { id: id + 1, kind: "element", tag: "span", children: [id + 2], parent: id },
      { id: id + 2, kind: "text", text, parent: id + 1 });
    styles.push(row, item, body);
  }
  const dom = buildDom(specs);
  const styleOf = (id: NodeId) => styles[id]!;
  const fast = layout(dom, styleOf, { deferGlyphs: true, textRangeGeometry: true });
  const full = layout(dom, styleOf, { textRangeGeometry: true });
  assert.deepEqual([...fast.fragments], [...full.fragments]);
});

void test("a taller first row can move across blocks before the previous row is reset", () => {
  const rows = Array.from({ length: 96 }, (_, i): NodeSpec => ({ id: i + 2, parent: 1, kind: "element", tag: "section" }));
  const dom = buildDom([{ id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "main", parent: 0, children: rows.map(row => row.id) }, ...rows]);
  const owner = dom.nodes.get(nodeId(1))!;
  const block = makeStyle({ display: "block" });
  const normal = makeStyle({ display: "flex", height: 20 });
  const tall = makeStyle({ display: "flex", height: 35 });
  let active = 0;
  const style = (id: NodeId) => id === owner.id ? block : id === owner.children[active] ? tall : normal;
  const flow = FlowMeasurements.create(dom, owner, style, px(600))!;
  for (const index of [64, 32, 95, 0]) {
    flow.invalidateRow(owner.children[index]!);
    flow.invalidateRow(owner.children[active]!);
    active = index;
    assert.equal(flow.read(dom, owner, style)?.height, 96 * 20 + 15);
    for (const i of [0, 31, 32, 63, 64, 95]) {
      const row = dom.nodes.get(owner.children[i]!)!;
      assert.equal(flow.read(dom, row, style)?.borderBox.y, 20 * i + (i > active ? 15 : 0));
    }
  }
});

void test("shared line prefixes keep independent suffixes, range geometry and wrap decisions", () => {
  const labels = ["Article view 1", "Article view 222", "Article view 333333333333333", "Article view x y", "Article view 4"];
  const dom = buildDom([
    { id: 0, kind: "document", children: [1], parent: null },
    { id: 1, kind: "element", tag: "section", parent: 0, children: labels.map((_, i) => i * 2 + 2) },
    ...labels.flatMap((text, i): NodeSpec[] => [
      { id: i * 2 + 2, kind: "element", tag: "div", parent: 1, children: [i * 2 + 3] },
      { id: i * 2 + 3, kind: "text", parent: i * 2 + 2, text },
    ]),
  ]);
  const block = makeStyle({ display: "block", width: 160 });
  const inline = makeStyle({ extra: { lineHeight: "normal" } });
  const styles = [makeStyle({ display: "block" }), makeStyle({ display: "flex", height: 60 }),
    ...labels.flatMap(() => [block, inline])];
  const shared = layout(dom, id => styles[id]!, { viewportWidth: px(900), deferGlyphs: true, textRangeGeometry: true });
  const separate = styles.map(style => ({ ...style }));
  const full = layout(dom, id => separate[id]!, { viewportWidth: px(900), textRangeGeometry: true });
  assert.deepEqual(boxesOf(shared), boxesOf(full));
  const lines = (tree: typeof shared) => [...tree.fragments.values()].flatMap(f => f.text ?
    [{ node: f.node, glyphs: f.text.glyphs, baseline: f.firstBaseline, ranges: [...(f.text.ranges ?? [])] }] : []);
  const actual = lines(shared);
  assert.equal(new Set(actual.map(line => line.node)).size, labels.length);
  const first = actual.find(line => line.node === 3)!;
  const second = actual.find(line => line.node === 5)!;
  assert.ok(Object.isFrozen(first.glyphs[0]));
  assert.equal(first.glyphs[0], second.glyphs[0]);
  assert.notEqual(first.glyphs.at(-1), second.glyphs.at(-1));
  assert.ok(actual.find(line => line.node === 7)?.ranges.some(range => range.line > 0));
  assert.deepEqual(actual, lines(full));
});

void test("mixed inline lines defer glyphs without changing wraps, inline boxes or selection coordinates", () => {
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "p", parent: 0, children: [2, 3, 5] },
    { id: 2, kind: "text", parent: 1, text: "Several words before " },
    { id: 3, kind: "element", tag: "span", parent: 1, children: [4] },
    { id: 4, kind: "text", parent: 3, text: "inside a highlighted span" },
    { id: 5, kind: "text", parent: 1, text: " and a  few words after." },
  ]);
  for (const textAlign of ["left", "center", "right"]) {
    const extra = { textAlign, lineHeight: 20 };
    const styles = [makeStyle({ display: "block" }), makeStyle({ display: "block", width: 130, extra }), makeStyle({ extra }),
      makeStyle({ extra: { ...extra, paddingLeft: 3, paddingRight: 4 } }), makeStyle({ extra }), makeStyle({ extra })];
    const options = { textRangeGeometry: true, viewportWidth: px(280), scrollY: 18 };
    const full = layout(dom, id => styles[id]!, options);
    const lazy = layout(dom, id => styles[id]!, { ...options, deferGlyphs: true });
    assert.deepEqual(boxesOf(lazy), boxesOf(full));
    for (const [id, fragment] of lazy.fragments) {
      const original = full.fragments.get(id)!;
      assert.deepEqual(fragment.inlineBoxes, original.inlineBoxes);
      if (!fragment.text) continue;
      assert.equal(typeof Object.getOwnPropertyDescriptor(fragment.text, "glyphs")?.get, "function");
      assert.deepEqual(fragment.text.glyphs, original.text!.glyphs);
      assert.deepEqual([...fragment.text.ranges!], [...original.text!.ranges!]);
      assert.deepEqual(fragment.text.ranges!.rectangles(1, 16, false), original.text!.ranges!.rectangles(1, 16, false));
    }
  }
});

void test("decorated mixed lines retain fallback metrics, glyph offsets and selection geometry", () => {
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "p", parent: 0, children: [2, 3, 5] },
    { id: 2, kind: "text", parent: 1, text: "Prefix " },
    { id: 3, kind: "element", tag: "a", parent: 1, children: [4] },
    { id: 4, kind: "text", parent: 3, text: "a fallback font and more words" },
    { id: 5, kind: "text", parent: 1, text: " suffix" },
  ]);
  const shaper = {
    fontMetrics: () => ({ ascentEm: 0.8, descentEm: 0.2 }),
    glyphLineMetrics: (face: number) => ({ ascentEm: face ? 1.1 : 0.8, descentEm: 0.2 }),
    shapeLine(text: string) {
      return { advance: px(text.length * 8.5), glyphs: [...text].map((letter, i) => ({
        glyphId: letter === "a" ? 0xffffffff : letter.charCodeAt(0), cluster: i, faceIndex: letter === "a" ? 2 : 0,
        advance: px(8.5), xOffset: px(i % 2 ? -0.125 : 0), yOffset: px(letter === "f" ? 1.125 : 0),
      })) };
    },
  };
  const extra = { textAlign: "center", lineHeight: "normal" };
  const styles = [makeStyle({ display: "block" }), makeStyle({ display: "block", width: 128, extra }), makeStyle({ extra }),
    makeStyle({ extra: { ...extra, textDecorationLine: "underline", paddingLeft: 2 } }), makeStyle({ extra }), makeStyle({ extra })];
  for (const textRangeGeometry of [false, true]) {
    const options = { shaper, textRangeGeometry };
    const full = layout(dom, id => styles[id]!, options);
    const lazy = layout(dom, id => styles[id]!, { ...options, deferGlyphs: true });
    assert.deepEqual(boxesOf(lazy), boxesOf(full));
    for (const [id, fragment] of lazy.fragments) {
      const original = full.fragments.get(id)!;
      assert.deepEqual(fragment.inlineBoxes, original.inlineBoxes);
      const text = fragment.text;
      if (!text) continue;
      assert.equal(typeof Object.getOwnPropertyDescriptor(text, "glyphs")?.get, "function");
      assert.deepEqual(text.decorations, original.text!.decorations);
      if (fragment.node === 4) assert.ok(text.decorations?.length && Object.isFrozen(text.decorations));
      assert.deepEqual(text.glyphs, original.text!.glyphs);
      assert.equal(text.glyphs, text.glyphs);
      assert.ok(Object.isFrozen(text.glyphs));
      assert.deepEqual([...(text.ranges ?? [])], [...(original.text!.ranges ?? [])]);
    }
  }
});

void test("flat inline runs preserve collapsed gaps, nested geometry, decorations and selection offsets", () => {
  for (const width of [600, 76]) for (const padding of [ZERO_EDGES, { left: px(4.5), right: px(8), top: px(3), bottom: px(2) }]) {
    for (const [prefix, suffix] of [["Prefix ", " suffix"], ["  ", "\n "], ["  lead", "  tail"], ["Long\nfirst line ", "\nlast   line"], ["Été ", " עברית"]] as const) {
      const dom = buildDom([
        { id: 0, kind: "document", parent: null, children: [1] },
        { id: 1, kind: "element", tag: "p", parent: 0, children: [2, 3, 5] },
        { id: 2, kind: "text", parent: 1, text: prefix },
        { id: 3, kind: "element", tag: "a", parent: 1, children: [4] },
        { id: 4, kind: "text", parent: 3, text: " link.name(arg)  b   c" },
        { id: 5, kind: "text", parent: 1, text: suffix },
      ]);
      const extra = { lineHeight: 22, textAlign: "left", direction: "ltr" };
      const styles = [makeStyle({ display: "block" }), makeStyle({ display: "block", width, extra }),
        makeStyle({ extra }), makeStyle({ extra: { ...extra, padding, textDecorationLine: "underline line-through" } }),
        makeStyle({ extra: { ...extra, fontSize: px(18) } }), makeStyle({ extra })];
      const opts = { textRangeGeometry: true, viewportWidth: px(800) };
      const full = layout(dom, id => styles[id]!, opts);
      const result = layout(dom, id => styles[id]!, { ...opts, deferGlyphs: true });
      assert.deepEqual(boxesOf(result), boxesOf(full));
      for (const [id, f] of result.fragments) {
        const expected = full.fragments.get(id)!;
        assert.deepEqual(f.children, expected.children);
        assert.deepEqual(f.inlineBoxes, expected.inlineBoxes);
        assert.deepEqual(f.text?.decorations, expected.text?.decorations);
        assert.deepEqual(f.text?.glyphs, expected.text?.glyphs);
        assert.deepEqual([...(f.text?.ranges ?? [])], [...(expected.text?.ranges ?? [])]);
      }
    }
  }
});

void test("large compact subtrees retain traversal order and skip oversized roots", () => {
  const children = Array.from({ length: 96 }, (_, i) => i + 2);
  const dom = buildDom([
    { id: 0, kind: "document", children: [1], parent: null },
    { id: 1, kind: "element", tag: "div", children, parent: 0 },
    ...children.map((id): NodeSpec => ({ id, kind: "element", tag: "p", parent: 1 })),
  ]);
  const parent = makeStyle({ display: "block", extra: { overflow: "hidden" } });
  const child = makeStyle({ display: "block", height: 10 });
  const styleOf = (id: NodeId) => id === 1 ? parent : child;
  const expected = boxesOf(layout(dom, styleOf));
  for (const limit of [96, 97]) {
    const entries = new LayoutFragmentCache(limit);
    const incremental = { ...makeStore(), entries };
    assert.deepEqual(boxesOf(layout(dom, styleOf, { incremental })), expected);
    const items = entries.get(nodeId(1))?.descendants;
    if (limit === 96) {
      assert.equal(items, undefined);
      assert.equal(incremental.stats!.bypassed, 1);
    } else {
      assert.ok(items instanceof PackedFragments && items.dense);
      assert.deepEqual([...items.values()].map(item => item.node), children);
    }
    assert.deepEqual(boxesOf(layout(dom, styleOf, { incremental })), expected);
    assert.equal(incremental.stats!.hits, limit === 96 ? 0 : 1);
  }
});

void test("compact glyph advances round-trip exactly with their selections or use full precision", () => {
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "p", parent: 0, children: [2, 3] },
    { id: 2, kind: "text", parent: 1, text: "hi there " },
    { id: 3, kind: "text", parent: 1, text: "again" },
  ]);
  const parent = makeStyle({ display: "block", width: 40000 });
  const child = makeStyle();
  const styleOf = (id: NodeId) => id < 2 ? parent : child;
  for (const width of [8.125, 8.123456789, 2048 - 1 / 1024, 2048]) {
    const shaper = {
      shapeLine(text: string) {
        return { advance: px(text.length * width), glyphs: [...text].map((_, i) => ({
          glyphId: 0xffffffff - i, cluster: i, faceIndex: 7, advance: px(width), xOffset: px(-0.1), yOffset: px(0),
        })) };
      },
    };
    const options = { shaper, viewportWidth: px(40000), textRangeGeometry: true };
    const full = layout(dom, styleOf, options);
    const lazy = layout(dom, styleOf, { ...options, deferGlyphs: true });
    let checked = 0;
    for (const [id, fragment] of lazy.fragments) {
      if (!fragment.text) continue;
      const expected = full.fragments.get(id)!.text!;
      assert.deepEqual(fragment.text.glyphs, expected.glyphs);
      assert.deepEqual([...(fragment.text.ranges ?? [])], [...(expected.ranges ?? [])]);
      checked++;
    }
    assert.equal(checked, 2);
  }
});

void test("nested text markers count bullet ancestors after a subtree replay", () => {
  const dom = buildDom([
    { id: 0, kind: "document", children: [1], parent: null },
    { id: 1, kind: "element", tag: "ul", children: [2, 3], parent: 0 },
    { id: 2, kind: "element", tag: "li", parent: 1 },
    { id: 3, kind: "element", tag: "li", children: [4], parent: 1 },
    { id: 4, kind: "element", tag: "ol", children: [5], parent: 3 },
    { id: 5, kind: "element", tag: "li", parent: 4 },
  ]);
  const block = makeStyle({ display: "block" });
  const root = makeStyle({ display: "block", extra: { overflow: "hidden" } });
  const bullet = makeStyle({ extra: { display: "list-item", listStyleType: "disc" } });
  const marker = makeStyle({ extra: { content: 'counters(list-item, ".")' } });
  const numbered = makeStyle({ extra: { display: "list-item", listStyleType: "decimal", markerStyle: marker } });
  const style = (id: NodeId) => id === 1 ? root : id === 2 || id === 3 ? bullet : id === 5 ? numbered : block;
  const incremental = makeStore();
  const first = layout(dom, style, { incremental });
  const second = layout(dom, style, { incremental });
  assert.ok(incremental.stats!.hits > 0);
  assert.equal(first.listMarkers?.size, 1);
  assert.deepEqual(second.listMarkers, first.listMarkers);
  const label = [...first.listMarkers!.values()][0]!.run.glyphs;
  assert.equal(label.length, 3);
  assert.equal(layout(dom, id => id === 5 ? bullet : style(id)).listMarkers, undefined);
});

void test("intrinsic inline runs preserve collapsed edges and selection across inline wrappers", () => {
  const dom = buildDom([
    { id: 0, kind: "document", parent: null, children: [1] },
    { id: 1, kind: "element", tag: "div", parent: 0, children: [2, 3, 5] },
    { id: 2, kind: "text", parent: 1, text: " head \n " },
    { id: 3, kind: "element", tag: "a", parent: 1, children: [4] },
    { id: 4, kind: "text", parent: 3, text: " two words " },
    { id: 5, kind: "text", parent: 1, text: "\t tail " },
  ]);
  const parent = makeStyle({ display: "block", extra: { width: "max-content" } });
  const inline = makeStyle();
  const zero = makeStyle({ extra: { paddingLeft: 0, paddingTop: 0, paddingRight: 0, paddingBottom: 0 } });
  const read = (wrapper: ComputedStyle) => layout(dom, id => id <= 1 ? parent : id === 3 ? wrapper : inline,
    { textRangeGeometry: true, deferGlyphs: true, viewportWidth: px(750) });
  const result = read(zero);
  const full = read(inline);
  assert.deepEqual(boxesOf(result), boxesOf(full));
  for (const [id, fragment] of result.fragments) {
    const expected = full.fragments.get(id)!;
    assert.deepEqual(fragment.text?.glyphs, expected.text?.glyphs);
    assert.deepEqual(fragment.text?.ranges, expected.text?.ranges);
  }
});
