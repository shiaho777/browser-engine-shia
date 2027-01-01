import type { DomNode, NodeId } from "@browser-engine/ir";

const history = 256;
const maxSpan = 1 << 20;
const maxRuns = 256;

export class ClassChanges {
  private readonly targets: NodeId[] = [];
  private floor = 0;

  record(epoch: number, target: NodeId): void {
    this.targets[epoch % history] = target;
  }

  invalidate(epoch: number): void {
    this.floor = epoch;
  }

  update(index: RankedClasses, epoch: number, nodes: ReadonlyMap<NodeId, DomNode>, matches: (node: DomNode) => boolean): boolean {
    if (index.epoch < this.floor || epoch - index.epoch > history) return false;
    for (let i = index.epoch + 1; i <= epoch; i++) {
      const id = this.targets[i % history];
      if (id === undefined) return false;
      const position = index.position(id);
      if (position < 0) continue;
      const node = nodes.get(id);
      if (!node) return false;
      index.set(position, matches(node));
    }
    index.epoch = epoch;
    return true;
  }
}

interface Run {
  first: number;
  last: number;
  offset: number;
}

export class RankedClasses {
  private readonly sums: Uint32Array;

  private constructor(
    public epoch: number,
    public length: number,
    private readonly order: Run[],
    private readonly byId: Run[],
    private readonly scope: Uint32Array,
    private readonly bits: Uint32Array,
  ) {
    this.sums = new Uint32Array(bits.length + 1);
    for (let i = 1; i < this.sums.length; i++) {
      let count = this.sums[i]!;
      for (let mask = bits[i - 1]!; mask; mask &= mask - 1) count++;
      this.sums[i] = count;
      const parent = i + (i & -i);
      if (parent < this.sums.length) this.sums[parent] = this.sums[parent]! + count;
    }
  }

  static build(epoch: number, scan: (visit: (node: DomNode) => boolean) => NodeId[], matches: (node: DomNode) => boolean): RankedClasses | NodeId[] {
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

  set(pos: number, selected: boolean): void {
    const word = pos >>> 5;
    const bit = 1 << (pos & 31);
    if (((this.bits[word]! & bit) !== 0) === selected) return;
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
