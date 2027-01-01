import type { DomTree, NodeId } from "@browser-engine/ir";

export interface RangePoint {
  node: NodeId;
  offset: number;
  readonly owner: WeakRef<object>;
}

export interface RangeTextEdit {
  readonly start: number;
  readonly removed: number;
  readonly inserted: number;
}

export type RangePointMutation =
  | ({ readonly kind: "text"; readonly node: NodeId } & RangeTextEdit)
  | { readonly kind: "insert"; readonly parent: NodeId; readonly index: number }
  | { readonly kind: "remove"; readonly parent: NodeId; readonly index: number; readonly child: NodeId }
  | { readonly kind: "split"; readonly node: NodeId; readonly following: NodeId; readonly parent: NodeId;
      readonly index: number; readonly offset: number }
  | { readonly kind: "merge"; readonly node: NodeId; readonly following: NodeId; readonly parent: NodeId;
      readonly index: number; readonly offset: number };

export class LiveRangePoints {
  readonly #byNode = new Map<NodeId, Set<RangePoint>>();
  readonly #retired = new FinalizationRegistry<readonly RangePoint[]>((points) => {
    for (const point of points) this.#remove(point);
  });

  create(owner: object, node: NodeId): [RangePoint, RangePoint] {
    const reference = new WeakRef(owner);
    const start = { node, offset: 0, owner: reference };
    const end = { node, offset: 0, owner: reference };
    this.#add(start);
    this.#add(end);
    this.#retired.register(owner, [start, end]);
    return [start, end];
  }

  set(point: RangePoint, node: NodeId, offset: number): void {
    if (point.node !== node) {
      this.#remove(point);
      point.node = node;
      this.#add(point);
    }
    point.offset = offset;
  }

  adjust(dom: DomTree, mutation: RangePointMutation, selected: object | null): boolean {
    if (this.#byNode.size === 0) return false;
    let movedSelection = false;
    const adjust = (point: RangePoint, node: NodeId, offset: number): void => {
      if (point.node === node && point.offset === offset) return;
      if (selected !== null && point.owner.deref() === selected) movedSelection = true;
      this.set(point, node, offset);
    };

    if (mutation.kind === "text") {
      const { node, start, removed, inserted } = mutation;
      for (const point of this.#byNode.get(node) ?? []) {
        if (point.offset <= start) continue;
        adjust(point, node, point.offset <= start + removed ? start : point.offset + inserted - removed);
      }
      return movedSelection;
    }

    const { parent, index } = mutation;
    if (mutation.kind === "split") {
      for (const point of this.#byNode.get(parent) ?? []) {
        if (point.offset === index) adjust(point, parent, index + 1);
      }
      for (const point of [...(this.#byNode.get(mutation.node) ?? [])]) {
        if (point.offset > mutation.offset) adjust(point, mutation.following, point.offset - mutation.offset);
      }
      return movedSelection;
    }
    if (mutation.kind === "merge") {
      for (const point of [...(this.#byNode.get(parent) ?? [])]) {
        if (point.offset === index) adjust(point, mutation.node, mutation.offset);
      }
      for (const point of [...(this.#byNode.get(mutation.following) ?? [])]) {
        adjust(point, mutation.node, mutation.offset + point.offset);
      }
      return movedSelection;
    }

    for (const point of this.#byNode.get(parent) ?? []) {
      if (point.offset > index) adjust(point, parent, point.offset + (mutation.kind === "insert" ? 1 : -1));
    }
    if (mutation.kind === "remove") {
      const remaining = [mutation.child];
      while (remaining.length > 0) {
        const node = remaining.pop()!;
        for (const point of [...(this.#byNode.get(node) ?? [])]) adjust(point, parent, index);
        for (const child of dom.nodes.get(node)?.children ?? []) remaining.push(child);
      }
    }
    return movedSelection;
  }

  #add(point: RangePoint): void {
    let points = this.#byNode.get(point.node);
    if (points === undefined) {
      points = new Set();
      this.#byNode.set(point.node, points);
    }
    points.add(point);
  }

  #remove(point: RangePoint): void {
    const points = this.#byNode.get(point.node);
    points?.delete(point);
    if (points?.size === 0) this.#byNode.delete(point.node);
  }
}
