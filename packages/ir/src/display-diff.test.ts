import assert from "node:assert/strict";
import test from "node:test";

import { px } from "./brand.js";
import type { PaintCmd } from "./display-list.js";
import { diffCommands, matchRetainedLayers, paintCmdBounds, paintCmdEqual, replaceImageSources } from "./display-diff.js";

const R = (x: number, y: number, w: number, h: number) =>
  ({ x: px(x), y: px(y), width: px(w), height: px(h) });
const WHITE = { r: 255, g: 255, b: 255, a: 1 };
const BLACK = { r: 0, g: 0, b: 0, a: 1 };
const VIEWPORT = R(0, 0, 320, 240);

const rect = (x: number, y: number, w: number, h: number, fill = WHITE): PaintCmd =>
  ({ op: "rect", rect: R(x, y, w, h), fill });
const img = (x: number, src: object): PaintCmd =>
  ({
    op: "image",
    rect: R(x, 0, 10, 10),
    src: src as unknown as Extract<PaintCmd, { op: "image" }>["src"],
  });

void test("identical lists diff to no damage", () => {
  const list = [rect(0, 0, 10, 10), rect(20, 20, 10, 10, BLACK)];
  const d = diffCommands(list, list, VIEWPORT);
  assert.equal(d.damage, null);
  assert.equal(d.changed, 0);
});

void test("a mid-list changed rect damages only its old+new bounds", () => {
  const prev = [rect(0, 0, 10, 10), rect(40, 40, 10, 10), rect(200, 200, 10, 10)];
  const next = [rect(0, 0, 10, 10), rect(40, 40, 20, 8, BLACK), rect(200, 200, 10, 10)];
  const d = diffCommands(prev, next, VIEWPORT);
  assert.ok(d.damage !== null);
  // old bound (40,40,10,10) ∪ new bound (40,40,20,8) → (40,40,20,10)
  assert.equal(Number(d.damage.x), 40);
  assert.equal(Number(d.damage.width), 20);
  assert.equal(Number(d.damage.height), 10);
  assert.ok(d.unchanged >= 2 * 2, `prefix+suffix must stay intact, got ${d.unchanged}`);
});

void test("a moved rect damages old and new positions", () => {
  const prev = [rect(0, 0, 10, 10)];
  const next = [rect(100, 100, 10, 10)];
  const d = diffCommands(prev, next, VIEWPORT);
  assert.ok(d.damage !== null);
  assert.equal(Number(d.damage.x), 0); // union starts at the OLD rect
  assert.equal(Number(d.damage.width), 110);
});

void test("a changed push-layer damages the whole unbounded region", () => {
  // Changing the layer's opacity puts a BOUNDLESS envelope op inside the
  // trimmed middle — the union can't bound it, so the viewport is damaged.
  const prev = [
    rect(0, 0, 5, 5),
    { op: "push-layer", opacity: 0.5, transform: [1, 0, 0, 1, 0, 0] } as PaintCmd,
    rect(10, 10, 5, 5),
    { op: "pop-layer" } as PaintCmd,
    rect(200, 200, 5, 5),
  ];
  const next = [
    rect(0, 0, 5, 5),
    { op: "push-layer", opacity: 0.8, transform: [1, 0, 0, 1, 0, 0] } as PaintCmd,
    rect(10, 10, 5, 5),
    { op: "pop-layer" } as PaintCmd,
    rect(200, 200, 5, 5),
  ];
  const d = diffCommands(prev, next, VIEWPORT);
  assert.ok(d.damage !== null);
  assert.equal(Number(d.damage.width), 320); // whole viewport — conservative
});

void test("image commands compare src by identity", () => {
  const src = { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
  const other = { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
  assert.ok(paintCmdEqual(img(0, src), img(0, src)));
  assert.ok(!paintCmdEqual(img(0, src), img(0, other)));
});

void test("text bounds cover the glyph bodies around the baseline, not just the run origin", () => {
  const text: PaintCmd = {
    op: "text",
    at: { x: px(10), y: px(20) },
    fill: BLACK,
    fontSize: px(10),
    glyphs: [
      { glyphId: 5, faceIndex: 0, advance: px(6), offset: { x: px(0), y: px(0) } },
      { glyphId: 6, faceIndex: 0, advance: px(6), offset: { x: px(6), y: px(-2) } },
    ],
  };
  const b = paintCmdBounds(text);
  assert.ok(b !== null);
  assert.equal(Number(b.x), 10);
  assert.equal(Number(b.y), 15.5);
  assert.equal(Number(b.width), 12);
  assert.equal(Number(b.height), 18);
  assert.ok(Number(b.y) + Number(b.height) > 30, "the descender side is covered too");
});

void test("a variable outline or palette change damages text with identical glyph ids and advances", () => {
  const text = (value: number, fontPalette = "normal"): PaintCmd => ({
    op: "text", at: { x: px(10), y: px(20) }, fill: BLACK, fontSize: px(32), fontPalette,
    glyphs: [{ glyphId: 5, faceIndex: 0, advance: px(14), offset: { x: px(0), y: px(0) }, variations: [{ tag: "GRAD", value }] }],
  });
  assert.ok(paintCmdEqual(text(120), text(120)));
  assert.ok(!paintCmdEqual(text(120), text(-50)));
  assert.ok(!paintCmdEqual(text(120), text(120, "dark")));
  const damage = diffCommands([text(120)], [text(-50)], VIEWPORT);
  assert.ok(damage.damage !== null && damage.damage.width > 0);
});

void test("a reorder damages only the moved commands, not the whole middle", () => {
  const a = rect(0, 0, 10, 10);
  const b = rect(100, 0, 10, 10);
  const c = rect(200, 0, 10, 10);
  const d = diffCommands([a, b, c], [c, a, b], VIEWPORT);
  assert.ok(d.damage !== null);
  assert.equal(d.changed, 2, "one command left and one entered the LCS-unmatched set");
  assert.equal(Number(d.damage.width), 10, "only the moved command's old+new box is damaged");
});

void test("two distant edits yield separate damage rects (not the union)", () => {
  const prev = [rect(0, 0, 20, 20), rect(140, 140, 20, 20)];
  const next = [rect(0, 0, 30, 20), rect(140, 140, 30, 20)];
  const d = diffCommands(prev, next, VIEWPORT);
  assert.equal(d.damages.length, 2, "clusters stay separate");
  const spans = d.damages
    .map((r) => `${Number(r.x)},${Number(r.y)},${Number(r.width)},${Number(r.height)}`)
    .sort();
  assert.deepEqual(spans, ["0,0,30,20", "140,140,30,20"]);
  // The union still spans the untouched middle (kept for callers that need it).
  assert.equal(Number(d.damage?.width), 170);
});

void test("changedLayers marks only layers whose content changed", () => {
  const ID = [1, 0, 0, 1, 0, 0] as const;
  const layer = (fill = WHITE): PaintCmd[] => [
    { op: "push-layer", opacity: 1, transform: ID },
    rect(10, 10, 5, 5, fill),
    { op: "pop-layer" },
  ];
  const outside = rect(100, 100, 5, 5);
  const prev = [...layer(), outside];
  const next = [...layer(BLACK), outside];
  const d = diffCommands(prev, next, VIEWPORT);
  assert.equal(d.layersStable, true);
  assert.equal(d.layerCount, 1);
  assert.deepEqual(d.changedLayers, [0]);

  const opacityChange: PaintCmd[] = [
    { op: "push-layer", opacity: 0.5, transform: ID },
    rect(10, 10, 5, 5, BLACK),
    { op: "pop-layer" },
    outside,
  ];
  const d2 = diffCommands(prev, opacityChange, VIEWPORT);
  assert.equal(d2.layersStable, false);
  assert.deepEqual(d2.changedLayers, [0]);
});

void test("a change outside every layer leaves changedLayers empty", () => {
  const ID = [1, 0, 0, 1, 0, 0] as const;
  const prev: PaintCmd[] = [
    { op: "push-layer", opacity: 1, transform: ID },
    rect(10, 10, 5, 5),
    { op: "pop-layer" },
    rect(100, 100, 5, 5),
  ];
  const next = [...prev.slice(0, 3), rect(100, 100, 5, 5, BLACK)];
  const d = diffCommands(prev, next, VIEWPORT);
  assert.equal(d.layersStable, true);
  assert.deepEqual(d.changedLayers, []);
});

void test("retained layer content survives composition opacity and sibling changes", () => {
  const transform = [1, 0, 0, 1, 0, 0] as const;
  const layer = (x: number, opacity: number, hole: number): PaintCmd[] => [
    { op: "push-layer", opacity, transform, filter: "blur(2px)" },
    { op: "push-clip", rect: R(x, 0, 20, 20), exclude: R(x + hole, 1, 5, 5) },
    rect(x + 2, 2, 15, 15),
    { op: "pop-clip" }, { op: "pop-layer" },
  ];
  const previous = [...layer(10, 1, 5), ...layer(40, 1, 5), ...layer(70, 1, 5)];
  const next = [...layer(40, 0.4, 5), ...layer(100, 0.9, 5), ...layer(10, 0.6, 7), ...layer(70, 1, 5)];
  assert.deepEqual(matchRetainedLayers(previous, next, [true, true, true]), [1, null, null, 2]);
  assert.deepEqual(matchRetainedLayers(previous, next, [true, false, true]), [null, null, null, 2]);
  assert.equal(paintCmdEqual(previous[1]!, next[11]!), false);
});

void test("distant insertions and removals preserve the middle of a large display list", () => {
  const rows = Array.from({ length: 2600 }, (_, index) => rect(0, index * 3, 20, 2));
  const next = rows.slice();
  next.splice(2400, 1);
  next.splice(1600, 0, rect(40, 4800, 20, 2));
  next.splice(50, 1, rect(30, 150, 20, 2));
  next.splice(20, 0, rect(30, 60, 20, 2));
  const touched = new Set<PaintCmd>();
  const diff = diffCommands(rows, next, VIEWPORT, command => {
    touched.add(command);
    return paintCmdBounds(command);
  });
  assert.equal(diff.changed, 5);
  assert.deepEqual(touched, new Set([rows[2400], next[1601], rows[50], next[51], next[20]]));
  assert.equal(diffCommands(next, rows, VIEWPORT).changed, 5);
});

void test("dense changes keep the dirty regions bounded and cover both frames", () => {
  const before = Array.from({ length: 1800 }, (_, index) => rect(0, index * 4, 20, 2));
  const after = before.map((cmd, i) => i % 2 ? cmd : rect(10, i * 4, 20, 2, BLACK));
  const diff = diffCommands(before, after, VIEWPORT);
  assert.equal(diff.changed, 1800);
  assert.ok(diff.damages.length <= 8);
  for (let i = 0; i < 1800; i += 2) {
    for (const x of [0, 29]) {
      assert.ok(diff.damages.some(r => r.x <= x && r.x + r.width > x && r.y <= i * 4 && r.y + r.height >= i * 4 + 2));
    }
  }
});

void test("a divergent layer envelope still damages the viewport beyond the sparse diff limit", () => {
  const rows = Array.from({ length: 700 }, (_, index) => rect(0, index, 5, 1));
  const before: PaintCmd[] = [{ op: "push-layer", opacity: 1, transform: [1, 0, 0, 1, 0, 0] }, ...rows, { op: "pop-layer" }];
  const after: PaintCmd[] = [...rows, rect(5, 0, 1, 1)];
  assert.deepEqual(diffCommands(before, after, VIEWPORT).damages, [VIEWPORT]);
});

void test("unit-scale canvas updates damage only changed opaque rectangles", () => {
  const source = { width: 10, height: 10, solidColor: BLACK };
  const from = img(2, source);
  const to = img(2, { width: 10, height: 10, opaqueRects: [
    { left: 0, top: 0, right: 10, bottom: 10, color: BLACK },
    { left: 1, top: 3, right: 5, bottom: 8, color: WHITE },
  ] });
  assert.deepEqual(diffCommands([from], [to], VIEWPORT, paintCmdBounds, 1).damage, R(3, 3, 4, 5));
  assert.deepEqual(diffCommands([to], [from], VIEWPORT, paintCmdBounds, 1).damage, R(3, 3, 4, 5));
  assert.deepEqual(diffCommands([from], [to], VIEWPORT, paintCmdBounds, 2).damage, R(2, 0, 10, 10));
  assert.deepEqual(diffCommands([from], [img(4, source)], VIEWPORT, paintCmdBounds, 1).damage, R(2, 0, 12, 10));
});

void test("indexed bitmap updates preserve multiple positions and skipped frames without retaining previous images", () => {
  const black = { width: 10, height: 10, solidColor: BLACK, pixels: new Uint8ClampedArray(400) };
  const white = { ...black, solidColor: WHITE };
  const alsoBlack = { ...black };
  const start = [rect(0, 0, 8, 8), img(2, black), rect(16, 0, 4, 4), img(54, black)];
  const changed = replaceImageSources(start, new Map([[black, white]]))!;
  const restored = replaceImageSources(changed, new Map([[white, alsoBlack]]))!;
  const diff = diffCommands(start, changed, VIEWPORT, paintCmdBounds, 1);
  assert.deepEqual(diff.damages, [R(2, 0, 10, 10), R(54, 0, 10, 10)]);
  assert.equal(diff.unchanged, 4);
  assert.equal(diffCommands(start, restored, VIEWPORT, paintCmdBounds, 1).damage, null);
  assert.equal(diffCommands(start, restored, VIEWPORT, paintCmdBounds, 2).changed, 4);
  assert.equal(replaceImageSources(start, new Map([[black, white], [white, black]])), undefined);
  assert.deepEqual(diffCommands(changed, restored, VIEWPORT, paintCmdBounds, 1).damage, R(2, 0, 62, 10));
  const layered: PaintCmd[] = [{ op: "push-layer", opacity: 0.5, transform: [1, 0, 0, 1, 0, 0] },
    ...start, { op: "pop-layer" }];
  const next = replaceImageSources(layered, new Map([[black, white]]))!;
  assert.deepEqual(diffCommands(layered, next, VIEWPORT, paintCmdBounds, 1).changedLayers, [0]);
});
