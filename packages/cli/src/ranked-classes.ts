import type { DomNode, NodeId } from "@browser-engine/ir";

const history = 256;
const maxSpan = 1 << 20;
const maxRuns = 256;

type Predicate = (node: DomNode) => boolean;
type Scan = (visit: Predicate) => NodeId[];

const maxBytes = 768 * 1024;
const maxQueries = 24;

export function scanElements(nodes: ReadonlyMap<NodeId, DomNode>, scopeRoot: NodeId, matches: Predicate, direct = false): NodeId[] {
  const out: NodeId[] = [];
  const levels: (readonly NodeId[])[] = [];
  const positions: number[] = [];
  let children = nodes.get(scopeRoot)?.children ?? [];
  let cursor = 0;
  for (;;) {
    if (cursor === children.length) {
      if (!levels.length) break;
      children = levels.pop()!;
      cursor = positions.pop()!;
      continue;
    }
    const node = nodes.get(children[cursor++]!);
    if (!node) continue;
    if (node.kind === "element" && matches(node)) out.push(node.id);
    if (!direct && node.children.length) {
      levels.push(children);
      positions.push(cursor);
      children = node.children;
      cursor = 0;
    }
  }
  return out;
}

export function classPredicate(tokens: readonly string[]): Predicate {
  if (tokens.length === 1) {
    const token = tokens[0]!;
    return node => {
      const raw = node.attrs?.get("class");
      if (!raw || raw === token) return raw === token;
      let start = raw.indexOf(token);
      while (start !== -1) {
        const end = start + token.length;
        if ((!start || separator(raw.charCodeAt(start - 1))) && (end === raw.length || separator(raw.charCodeAt(end)))) return true;
        start = raw.indexOf(token, start + 1);
      }
      return false;
    };
  }
  return node => {
    const raw = node.attrs?.get("class");
    if (!raw) return false;
    const words = raw.split(/[\t\n\f\r ]+/);
    return tokens.every(token => words.includes(token));
  };
}

function separator(code: number): boolean {
  return code === 32 || code === 9 || code === 10 || code === 12 || code === 13;
}

export class ClassQueries {
  private readonly targets: NodeId[] = [];
  private readonly plans = new Map<string, RankedClasses>();
  private readonly candidates = new Map<string, number>();
  private bytes = 0;
  private epoch = 0;

  record(target: NodeId): void {
    const epoch = ++this.epoch;
    if (this.plans.size) this.targets[epoch % history] = target;
  }

  invalidate(): void {
    this.bytes = 0;
    this.plans.clear();
    this.candidates.clear();
  }

  ready(key: string): boolean {
    if (this.plans.has(key)) return true;
    const prior = this.candidates.get(key);
    return prior !== undefined && prior !== this.epoch;
  }

  observe(key: string): void {
    if (this.candidates.size >= 64) this.candidates.delete(this.candidates.keys().next().value!);
    this.candidates.set(key, this.epoch);
  }

  narrow(root: NodeId, classes: readonly string[], nodes: ReadonlyMap<NodeId, DomNode>,
    matches: Predicate, first: boolean, direct = false): NodeId[] | undefined {
    let chosen: RankedClasses | undefined;
    let token = "";
    for (const name of classes) {
      if (!/^[\w-]+$/.test(name)) continue;
      const view = this.plans.get(root + ":." + name);
      if (view && view.length <= 128 && this.epoch - view.epoch <= history && (!chosen || view.length < chosen.length)) {
        chosen = view;
        token = name;
      }
    }
    if (!chosen) return;
    const candidates = chosen.epoch === this.epoch ? chosen :
      this.read(root + ":." + token, nodes, visit => scanElements(nodes, root, visit), classPredicate([token]));
    if (candidates.length > 128) return;
    const selected: NodeId[] = [];
    for (let i = 0; i < candidates.length; i++) {
      const node = nodes.get(candidates.at(i)!);
      if (node && (!direct || node.parent === root) && matches(node)) {
        selected.push(node.id);
        if (first) break;
      }
    }
    return selected;
  }

  read(key: string, nodes: ReadonlyMap<NodeId, DomNode>, scan: Scan, matches: Predicate): RankedClasses | NodeId[] {
    const epoch = this.epoch;
    let index = this.plans.get(key);
    if (index) {
      if (index.epoch === epoch) return index;
      this.plans.delete(key);
      this.bytes -= index.bytes;
      if (epoch - index.epoch <= history) {
        let changed = false;
        for (let i = index.epoch + 1; i <= epoch; i++) {
          const id = this.targets[i % history]!;
          const pos = index.position(id);
          if (pos < 0) continue;
          const node = nodes.get(id);
          if (!node) {
            index = undefined;
            break;
          }
          const selected = matches(node);
          if (index.has(pos) === selected) continue;
          if (!changed && index.shared) index = index.copy();
          index.set(pos, selected);
          changed = true;
        }
        if (index) {
          index.epoch = epoch;
          this.plans.set(key, index);
          this.bytes += index.bytes;
          return index;
        }
      }
    }
    const result = RankedClasses.build(epoch, scan, matches);
    if (result instanceof RankedClasses) {
      while (this.plans.size && (this.plans.size >= maxQueries || this.bytes + result.bytes > maxBytes)) {
        const oldest = this.plans.keys().next().value!;
        this.bytes -= this.plans.get(oldest)!.bytes;
        this.plans.delete(oldest);
      }
      this.bytes += result.bytes;
      this.plans.set(key, result);
    }
    return result;
  }
}

interface Run {
  first: number;
  last: number;
  offset: number;
}

export class RankedClasses {
  private readonly sums: Uint32Array;
  readonly bytes: number;
  shared = false;

  private constructor(
    public epoch: number,
    public length: number,
    private readonly order: Run[],
    private readonly byId: Run[],
    private readonly scope: Uint32Array,
    private readonly bits: Uint32Array,
    sums?: Uint32Array,
  ) {
    this.bytes = scope.byteLength + bits.byteLength * 2 + 4 + order.length * 96;
    this.sums = sums ?? new Uint32Array(bits.length + 1);
    if (sums) return;
    for (let i = 1; i < this.sums.length; i++) {
      let count = this.sums[i]!;
      for (let mask = bits[i - 1]!; mask; mask &= mask - 1) count++;
      this.sums[i] = count;
      const parent = i + (i & -i);
      if (parent < this.sums.length) this.sums[parent] = this.sums[parent]! + count;
    }
  }

  copy(): RankedClasses {
    return new RankedClasses(this.epoch, this.length, this.order, this.byId, this.scope, this.bits.slice(), this.sums.slice());
  }

  static build(epoch: number, scan: Scan, matches: Predicate): RankedClasses | NodeId[] {
    const order: Run[] = [];
    const scope: number[] = [];
    const bits: number[] = [];
    let visited = 0;
    let span = 0;
    let eligible = true;
    const ids = scan(node => {
      const selected = matches(node);
      if (!eligible) return selected;
      const id = node.id;
      let run = order[order.length - 1];
      if (!run || id <= run.last || id - run.last > 256) {
        run = { first: id, last: id, offset: span };
        order.push(run);
      }
      const pos = run.offset + id - run.first;
      if (pos >= maxSpan || order.length > maxRuns) {
        eligible = false;
        return selected;
      }
      visited++;
      run.last = id;
      span = pos + 1;
      const word = pos >>> 5;
      const bit = 1 << (pos & 31);
      scope[word] = (scope[word] ?? 0) | bit;
      bits[word] = (bits[word] ?? 0) | (selected ? bit : 0);
      return selected;
    });
    if (!eligible || visited < 256 || span > visited * 8) return ids;
    const byId = order.slice().sort((a, b) => a.first - b.first);
    for (let i = 1; i < byId.length; i++) {
      if (byId[i - 1]!.last >= byId[i]!.first) return ids;
    }
    return new RankedClasses(epoch, ids.length, order, byId, Uint32Array.from(scope), Uint32Array.from(bits));
  }

  position(id: NodeId): number {
    let lo = 0, hi = this.byId.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      const run = this.byId[mid]!;
      if (id > run.last) lo = mid + 1;
      else if (id < run.first) hi = mid;
      else {
        const pos = run.offset + id - run.first;
        return (this.scope[pos >>> 5]! & (1 << (pos & 31))) !== 0 ? pos : -1;
      }
    }
    return -1;
  }

  private nodeAt(pos: number): NodeId {
    let lo = 0, hi = this.order.length;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (this.order[mid]!.offset <= pos) lo = mid;
      else hi = mid;
    }
    const run = this.order[lo]!;
    return (run.first + pos - run.offset) as NodeId;
  }

  has(pos: number): boolean {
    return (this.bits[pos >>> 5]! & (1 << (pos & 31))) !== 0;
  }

  set(pos: number, selected: boolean): void {
    const word = pos >>> 5;
    const bit = 1 << (pos & 31);
    this.bits[word] = this.bits[word]! ^ bit;
    const delta = selected ? 1 : -1;
    this.length += delta;
    for (let i = word + 1; i < this.sums.length; i += i & -i) this.sums[i] = this.sums[i]! + delta;
  }

  at(rank: number): NodeId | undefined {
    if (rank < 0 || rank >= this.length) return undefined;
    let word = 0;
    for (let step = 1 << (31 - Math.clz32(this.bits.length)); step > 0; step >>>= 1) {
      const next = word + step;
      if (next < this.sums.length && this.sums[next]! <= rank) {
        rank -= this.sums[next]!;
        word = next;
      }
    }
    let mask = this.bits[word]!;
    while (rank-- > 0) mask &= mask - 1;
    return this.nodeAt(word * 32 + 31 - Math.clz32(mask & -mask));
  }

  *[Symbol.iterator](): Generator<NodeId> {
    for (let word = 0; word < this.bits.length; word++) {
      for (let mask = this.bits[word]!; mask; mask &= mask - 1) {
        yield this.nodeAt(word * 32 + 31 - Math.clz32(mask & -mask));
      }
    }
  }
}
