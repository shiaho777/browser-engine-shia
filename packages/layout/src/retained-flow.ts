import { deepFreeze, type ComputedStyle, type DomNode, type DomTree, type Fragment, type FragmentId, type FragmentTree, type LaidGlyph, type NodeId } from "@browser-engine/ir";
import type { CachedSubtree } from "./index.js";

class FragmentLookup<K extends number> {
  readonly pages = new Map<number, (FragmentId | undefined)[]>();
  private base = -Infinity;
  private page: (FragmentId | undefined)[] = [];

  set(key: K, value: FragmentId, first = false): void {
    const index = key & 255;
    const base = key - index;
    if (this.base !== base) {
      this.base = base;
      let page = this.pages.get(base);
      if (!page) this.pages.set(base, page = []);
      this.page = page;
    }
    if (!first || this.page[index] === undefined) this.page[index] = value;
  }

  get(key: K): FragmentId | undefined {
    const index = key & 255;
    return this.pages.get(key - index)?.[index];
  }

  patched(updates: ReadonlyMap<K, FragmentId | undefined>): FragmentLookup<K> {
    const next = new FragmentLookup<K>();
    for (const [base, page] of this.pages) next.pages.set(base, page);
    const touched = new Set<number>();
    for (const [key, value] of updates) {
      const index = key & 255;
      const base = key - index;
      if (!touched.has(base)) {
        next.pages.set(base, this.pages.get(base)?.slice() ?? []);
        touched.add(base);
      }
      next.pages.get(base)![index] = value;
    }
    for (const base of touched) {
      if (!next.pages.get(base)!.some(id => id !== undefined)) next.pages.delete(base);
    }
    return next;
  }

  has(key: K): boolean {
    return this.get(key) !== undefined;
  }
}

type Row = Pick<CachedSubtree, "root" | "descendants">;
type Location = { row: number; parent: FragmentId | undefined };
type Range = {
  height: number;
  first: number | undefined;
  last: number | undefined;
} & ({ row: Row } | { split: number; left: Range; right: Range });

function paintable(row: Row): boolean {
  if (row.root.node < 0 || row.root.paintChildren) return false;
  for (const fragment of row.descendants.values()) {
    if (fragment.node < 0 || fragment.paintChildren) return false;
  }
  return true;
}

function leaf(row: Row): Range {
  return { row, height: row.root.box.borderBox.height, first: row.root.firstBaseline, last: row.root.lastBaseline };
}

function join(left: Range, right: Range, split: number): Range {
  return {
    split, left, right, height: left.height + right.height,
    first: left.first ?? (right.first === undefined ? undefined : left.height + right.first),
    last: right.last === undefined ? left.last : left.height + right.last,
  };
}

function build(rows: readonly Row[], start: number, end: number): Range {
  if (end === start + 1) return leaf(rows[start]!);
  const split = (start + end) >>> 1;
  return join(build(rows, start, split), build(rows, split, end), split);
}

export function freezeGlyphs(glyphs: readonly LaidGlyph[]): readonly LaidGlyph[] {
  if (Object.isFrozen(glyphs)) return glyphs;
  for (const glyph of glyphs) {
    if (glyph.variations) deepFreeze(glyph.variations);
    if (glyph.verticalOrigin) deepFreeze(glyph.verticalOrigin);
    if (glyph.color) deepFreeze(glyph.color);
    Object.freeze(glyph);
  }
  return Object.freeze(glyphs);
}

function freezeBox(box: Fragment["box"]): void {
  Object.freeze(box.contentBox);
  if (box.paddingBox !== box.contentBox) Object.freeze(box.paddingBox);
  if (box.borderBox !== box.paddingBox) Object.freeze(box.borderBox);
  if (box.marginBox !== box.borderBox) Object.freeze(box.marginBox);
  Object.freeze(box);
}

function freezeFragment(fragment: Fragment): Fragment {
  if (Object.isFrozen(fragment)) return fragment;
  const text = fragment.text;
  if (text && !Object.isFrozen(text)) {
    freezeGlyphs(text.glyphs);
    if (text.ranges) Object.freeze(text.ranges);
    if (text.letterBorder || text.letterBackground || text.letterImage || text.lineBackground || text.lineImage || text.decorations) {
      deepFreeze(text);
    } else Object.freeze(text);
  }
  freezeBox(fragment.box);
  if (fragment.inlineBoxes) {
    for (const row of fragment.inlineBoxes) {
      if (row.box !== fragment.box) freezeBox(row.box);
      Object.freeze(row);
    }
    Object.freeze(fragment.inlineBoxes);
  }
  Object.freeze(fragment.children);
  if (fragment.paintChildren) Object.freeze(fragment.paintChildren);
  if (fragment.scrollFlowBounds) Object.freeze(fragment.scrollFlowBounds);
  if (fragment.paintOffset) Object.freeze(fragment.paintOffset);
  if (fragment.coordinateTransform || fragment.svgViewport || fragment.collapsedTableBorder ||
      fragment.rubyOverhang || fragment.paintStyle || fragment.imageFallbackIcon || fragment.controlText) return deepFreeze(fragment);
  return Object.freeze(fragment);
}

function patchRows(range: Range, count: number, dirty: ReadonlySet<number>, update: (row: Row, index: number) => Row): Range {
  const sorted = dirty.size > 1 ? [...dirty] : undefined;
  if (sorted && sorted.length > 2) sorted.sort((a, b) => a - b);
  else if (sorted && sorted[1]! < sorted[0]!) sorted.reverse();
  let cursor = 0;
  let index = sorted ? sorted[0]! : dirty.values().next().value!;
  function visit(current: Range, end: number): Range {
    if (index >= end) return current;
    if ("row" in current) {
      const next = leaf(update(current.row, index));
      index = sorted?.[++cursor] ?? count;
      return next;
    }
    const left = visit(current.left, current.split);
    const right = visit(current.right, end);
    return join(left, right, current.split);
  }
  return visit(range, count);
}

interface Sequence {
  owner: NodeId;
  children: readonly NodeId[];
  style: ComputedStyle;
  epoch: number;
  width: number;
  height: number | undefined;
  ids: readonly FragmentId[];
  byNode: FragmentLookup<NodeId>;
  locations: ReadonlyMap<FragmentId, Location>;
  range: Range;
}

export const flowMiss = new Error("retained layout invalidated");

export class RetainedFlow {
  constructor(readonly forPaint = false) {}
  sequence: Sequence | undefined;
  readonly dirty = new Set<number>();

  clear(): void {
    this.sequence = undefined;
    this.dirty.clear();
  }

  invalidate(dom: DomTree, id: NodeId): void {
    const sequence = this.sequence;
    if (!sequence) return;
    let current = dom.nodes.get(id);
    if (!current) return this.clear();
    while (current?.parent != null) {
      if (current.parent === sequence.owner) {
        const fid = sequence.byNode.get(current.id);
        const loc = fid === undefined ? undefined : sequence.locations.get(fid);
        if (!loc || loc.parent !== undefined) return this.clear();
        this.dirty.add(loc.row);
        if (this.dirty.size * 4 > sequence.ids.length) this.clear();
        return;
      }
      current = dom.nodes.get(current.parent);
    }
    current = dom.nodes.get(sequence.owner);
    while (current) {
      if (current.id === id) return this.clear();
      current = current.parent === null ? undefined : dom.nodes.get(current.parent);
    }
  }

  seed(node: DomNode, style: ComputedStyle, epoch: number, width: number, height: number | undefined,
    ids: readonly FragmentId[], rows: readonly Row[], fragments: Fragments): void {
    const byNode = new FragmentLookup<NodeId>();
    const locations = new Map<FragmentId, Location>();
    const visit = (row: number, id: FragmentId, f: Fragment | undefined, parent?: FragmentId): boolean => {
      if (!f || f.node < 0 || f.paintChildren || byNode.has(f.node) || locations.has(id)) return false;
      byNode.set(f.node, id);
      for (const child of f.children) if (!visit(row, child, rows[row]!.descendants.get(child), id)) return false;
      locations.set(id, { row, parent });
      return true;
    };
    for (let row = 0; row < rows.length; row++) {
      const { root } = rows[row]!;
      const key = ids[row]!;
      if (this.forPaint) {
        if (!paintable(rows[row]!)) return;
        byNode.set(root.node, key);
        locations.set(key, { row, parent: undefined });
        placements.set(root, fragments.get(key)!);
        continue;
      }
      if (!visit(row, key, root)) return;
    }
    this.sequence = { owner: node.id, children: node.children, style, epoch, width, height, ids,
      byNode, locations, range: build(rows, 0, rows.length) };
    this.dirty.clear();
  }

  emit(sequence: Sequence, out: Map<FragmentId, Fragment>, x: number, y: number, place: Offset): void {
    let index = 0;
    const append = (range: Range): void => {
      if ("split" in range) {
        append(range.left);
        append(range.right);
        return;
      }
      const { root, descendants } = range.row;
      for (const [id, fragment] of descendants) out.set(id, fragment);
      let placed = placements.get(root);
      if (!placed || placed.box.marginBox.x !== x || placed.box.marginBox.y !== y) {
        placed = place(root, x, y);
        placements.set(root, placed);
      }
      out.set(sequence.ids[index++]!, placed);
      y += range.height;
    };
    append(sequence.range);
  }

  update(sequence: Sequence, resolve: (id: NodeId) => Row): Sequence {
    if (!this.dirty.size) return sequence;
    let changedNodes: Map<NodeId, FragmentId | undefined> | undefined;
    const range = patchRows(sequence.range, sequence.ids.length, this.dirty, (previous, index) => {
      const freshRow = resolve(previous.root.node);
      if (this.forPaint) {
        if (!paintable(freshRow)) throw flowMiss;
        return freshRow;
      }
      const { root, descendants } = freshRow;
      if (descendants.size !== previous.descendants.size) throw flowMiss;
      const next = new Map<FragmentId, Fragment>();
      const align = (fresh: Fragment, old: Fragment, key: FragmentId): Fragment => {
        if (fresh.paintChildren || fresh.children.length !== old.children.length) throw flowMiss;
        if (fresh.node !== old.node) {
          if (fresh.node < 0 || fresh === root || sequence.byNode.has(fresh.node) || changedNodes?.has(fresh.node)) throw flowMiss;
          changedNodes ??= new Map();
          changedNodes.set(old.node, undefined);
          changedNodes.set(fresh.node, key);
        }
        for (let i = 0; i < fresh.children.length; i++) {
          const child = descendants.get(fresh.children[i]!);
          const key = old.children[i]!;
          if (!child) throw flowMiss;
          next.set(key, align(child, previous.descendants.get(key)!, key));
        }
        return freezeFragment(fresh.children.length ? { ...fresh, children: old.children } : fresh);
      };
      return { root: align(root, previous.root, sequence.ids[index]!), descendants: next };
    });
    this.dirty.clear();
    const byNode = changedNodes ? sequence.byNode.patched(changedNodes) : sequence.byNode;
    return this.sequence = { ...sequence, range, byNode };
  }
}

const placements = new WeakMap<Fragment, Fragment>();

type Offset = (fragment: Fragment, x: number, y: number) => Fragment;
type Fragments = ReadonlyMap<FragmentId, Fragment>;

abstract class FragmentView implements Fragments {
  abstract readonly size: number;
  abstract get(id: FragmentId): Fragment | undefined;
  abstract has(id: FragmentId): boolean;
  abstract ordered(): Iterable<FragmentId>;
  *keys() { yield* this.ordered(); return undefined; }
  *values() { for (const key of this.ordered()) yield this.get(key)!; return undefined; }
  *entries() {
    for (const key of this.ordered()) yield [key, this.get(key)!] as [FragmentId, Fragment];
    return undefined;
  }
  [Symbol.iterator]() { return this.entries(); }
  forEach(callback: (value: Fragment, key: FragmentId, map: Fragments) => void, thisArg?: unknown): void {
    for (const key of this.ordered()) callback.call(thisArg, this.get(key)!, key, this);
  }
}

export class PackedFragments extends FragmentView {
  static readonly limit = 8;
  readonly #values: Fragment[];
  readonly #first: number;
  readonly #ids: FragmentId[] | undefined;
  readonly #order: number | Uint16Array;
  readonly size: number;

  constructor(source: Fragments, ids: readonly FragmentId[] = [...source.keys()]) {
    super();
    this.size = ids.length;
    let first = Infinity, last = -Infinity;
    for (const id of ids) {
      if (id < first) first = id;
      if (id > last) last = id;
    }
    this.#first = first;
    this.#values = new Array<Fragment>(this.size);
    if (this.size > 65536 || last - first !== this.size - 1) this.#ids = ids.slice();
    const offsets = !this.#ids && this.size > PackedFragments.limit ? new Uint16Array(this.size) : undefined;
    let order = 0;
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i]!;
      const offset = this.#ids ? i : id - first;
      this.#values[offset] = source.get(id)!;
      if (offsets) offsets[i] = offset;
      else if (!this.#ids) order |= offset << (i * 3);
    }
    this.#order = offsets ?? order;
  }

  get dense(): boolean { return !this.#ids; }

  get(id: FragmentId): Fragment | undefined {
    return this.#values[this.#ids ? this.#ids.indexOf(id) : id - this.#first];
  }

  has(id: FragmentId): boolean { return this.get(id) !== undefined; }

  matches(live: Fragments): boolean {
    for (let i = 0; i < this.size; i++) {
      const id = this.#ids ? this.#ids[i]! : (this.#first + i) as FragmentId;
      if (live.get(id) !== this.#values[i]) return false;
    }
    return true;
  }

  *ordered() {
    if (this.#ids) yield* this.#ids;
    else if (typeof this.#order !== "number") {
      for (const offset of this.#order) yield (this.#first + offset) as FragmentId;
    } else for (let i = 0; i < this.size; i++) yield (this.#first + ((this.#order >>> (i * 3)) & 7)) as FragmentId;
  }

  occupied(target: Map<FragmentId, Fragment>): boolean {
    if (this.#ids) {
      for (const id of this.#ids) if (target.has(id)) return true;
    } else for (let i = 0; i < this.size; i++) if (target.has((this.#first + i) as FragmentId)) return true;
    return false;
  }

  restore(target: Map<FragmentId, Fragment>): void {
    for (let i = 0; i < this.size; i++) {
      const offset = this.#ids ? i : typeof this.#order === "number" ? (this.#order >>> (i * 3)) & 7 : this.#order[i]!;
      target.set(this.#ids ? this.#ids[i]! : (this.#first + offset) as FragmentId, this.#values[offset]!);
    }
  }
}

export class FlowFragments extends FragmentView {
  #placed: Map<FragmentId, Fragment> | undefined;
  #lastIndex = -1;
  #lastTop = 0;
  #lastRow: Row | undefined;
  readonly #outer: Fragments;
  readonly #sequence: Sequence;
  readonly #offset: Offset;
  readonly #x: number;
  readonly #y: number;

  constructor(outer: Fragments, sequence: Sequence, x: number, y: number, offset: Offset) {
    super();
    this.#outer = outer;
    this.#sequence = sequence;
    this.#x = x;
    this.#y = y;
    this.#offset = offset;
    Object.freeze(this);
  }

  get size() { return this.#outer.size + this.#sequence.locations.size; }
  has(key: FragmentId) { return this.#outer.has(key) || this.#sequence.locations.has(key); }

  get(key: FragmentId): Fragment | undefined {
    const loc = this.#sequence.locations.get(key);
    if (!loc) return this.#outer.get(key);
    if (loc.parent === undefined) {
      const hit = this.#placed?.get(key);
      if (hit) return hit;
    }
    if (loc.row !== this.#lastIndex) {
      let range = this.#sequence.range;
      let top = 0;
      while ("split" in range) {
        if (loc.row < range.split) range = range.left;
        else {
          top += range.left.height;
          range = range.right;
        }
      }
      this.#lastIndex = loc.row;
      this.#lastTop = top;
      this.#lastRow = range.row;
    }
    if (loc.parent !== undefined) return this.#lastRow!.descendants.get(key);
    const placed = freezeFragment(this.#offset(this.#lastRow!.root, this.#x, this.#y + this.#lastTop));
    (this.#placed ??= new Map()).set(key, placed);
    return placed;
  }

  *ordered() {
    for (const [key, fragment] of this.#outer) {
      if (fragment.node === this.#sequence.owner) yield* this.#sequence.locations.keys();
      yield key;
    }
  }

  index() {
    return sequenceIndex(this.#sequence, this.#outer);
  }
}

function sequenceIndex({ owner, byNode, locations }: Sequence, outer: Fragments) {
  const nodes = new Map<NodeId, FragmentId>();
  const parents = new Map<FragmentId, FragmentId>();
  for (const [key, fragment] of outer) {
    if (!nodes.has(fragment.node)) nodes.set(fragment.node, key);
    if (fragment.node !== owner) for (const child of fragment.children) parents.set(child, key);
  }
  const parent = nodes.get(owner);
  return {
    byNode: {
      get: (id: NodeId) => byNode.get(id) ?? nodes.get(id),
      has: (id: NodeId) => byNode.has(id) || nodes.has(id),
    },
    parents: { get: (id: FragmentId) => {
      const loc = locations.get(id);
      return loc ? loc.parent ?? parent : parents.get(id);
    } },
  };
}

export function finishFragments(fragments: Fragments, seed?: Sequence): void {
  if (!seed || seed.locations.size * 2 < fragments.size) {
    for (const fragment of fragments.values()) freezeFragment(fragment);
    return;
  }
  const outer = new Map<FragmentId, Fragment>();
  let owner = false;
  let overlap = false;
  fragments.forEach((fragment, key) => {
    freezeFragment(fragment);
    if (seed.locations.has(key)) return;
    if (fragment.node === seed.owner && fragment.children === seed.ids) owner = true;
    if (seed.byNode.has(fragment.node)) overlap = true;
    outer.set(key, fragment);
  });
  if (owner && !overlap && outer.size + seed.locations.size === fragments.size) {
    indices.set(fragments, sequenceIndex(seed, outer));
  }
}

export class ViewportFragments extends FragmentView {
  readonly size: number;
  constructor(private readonly base: Fragments, private readonly rows: Fragments) {
    super();
    let count = base.size;
    for (const id of rows.keys()) if (!base.has(id)) count++;
    this.size = count;
    Object.freeze(this);
  }
  get(id: FragmentId) { return this.rows.get(id) ?? this.base.get(id); }
  has(id: FragmentId) { return this.rows.has(id) || this.base.has(id); }
  *ordered() {
    yield* this.base.keys();
    for (const id of this.rows.keys()) if (!this.base.has(id)) yield id;
  }
}

export class ProjectedFragments extends FragmentView {
  readonly #changes: Fragments;
  constructor(readonly base: Fragments, changes: Fragments) {
    super();
    this.#changes = changes;
    Object.freeze(this);
  }
  get size() { return this.base.size; }
  has(key: FragmentId) { return this.base.has(key); }
  get(key: FragmentId) { return this.#changes.get(key) ?? this.base.get(key); }
  ordered() { return this.base.keys(); }
}

export function fragmentIndexSource(tree: FragmentTree): Fragments {
  const fragments = tree.fragments;
  return fragments instanceof ProjectedFragments ? fragments.base : fragments;
}

type GeometryIndex = ReturnType<FlowFragments["index"]>;
const indices = new WeakMap<Fragments, GeometryIndex>();

export function indexForTree(tree: FragmentTree): GeometryIndex {
  const fragments = fragmentIndexSource(tree);
  const cached = indices.get(fragments);
  if (cached) return cached;
  if (fragments instanceof FlowFragments) {
    const result = fragments.index();
    indices.set(fragments, result);
    return result;
  }
  const byNode = new FragmentLookup<NodeId>();
  const parents = new FragmentLookup<FragmentId>();
  for (const [id, fragment] of fragments) {
    byNode.set(fragment.node, id, true);
    for (const child of fragment.children) parents.set(child, id);
  }
  const result = { byNode, parents };
  indices.set(fragments, result);
  return result;
}

export function retainedFragmentIndex(tree: FragmentTree): GeometryIndex | undefined {
  const fragments = fragmentIndexSource(tree);
  return fragments instanceof FlowFragments ? indexForTree(tree) : undefined;
}
