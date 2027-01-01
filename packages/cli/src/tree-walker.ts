import type { DomNode, NodeId } from "@browser-engine/ir";
import { DOMException } from "@browser-engine/guest";

const ACCEPT = 1;
const REJECT = 2;
const SKIP = 3;

export const NodeFilter = Object.assign(function NodeFilter(): never {
  throw new TypeError("Illegal constructor");
}, {
  FILTER_ACCEPT: ACCEPT, FILTER_REJECT: REJECT, FILTER_SKIP: SKIP,
  SHOW_ALL: 0xffffffff, SHOW_ELEMENT: 0x1, SHOW_ATTRIBUTE: 0x2,
  SHOW_TEXT: 0x4, SHOW_CDATA_SECTION: 0x8, SHOW_ENTITY_REFERENCE: 0x10,
  SHOW_ENTITY: 0x20, SHOW_PROCESSING_INSTRUCTION: 0x40, SHOW_COMMENT: 0x80,
  SHOW_DOCUMENT: 0x100, SHOW_DOCUMENT_TYPE: 0x200, SHOW_DOCUMENT_FRAGMENT: 0x400,
  SHOW_NOTATION: 0x800,
});

interface WalkerDocument {
  get(id: NodeId): DomNode | undefined;
  wrap(id: NodeId): object;
  id(value: unknown): NodeId | undefined;
}

export class TreeWalker {
  readonly #document: WalkerDocument;
  readonly #root: NodeId;
  readonly #show: number;
  readonly #filter: object | null;
  #current: NodeId;
  #filtering = false;

  constructor(document: WalkerDocument, root: unknown, show = NodeFilter.SHOW_ALL, filter: unknown = null) {
    if (document === undefined) throw new TypeError("Illegal constructor");
    const id = document.id(root);
    if (id === undefined) throw new TypeError("Expected a Node for the root");
    if (filter !== null && typeof filter !== "object" && typeof filter !== "function") {
      throw new TypeError("Expected a NodeFilter");
    }
    this.#document = document;
    this.#root = this.#current = id;
    this.#show = Number(show) >>> 0;
    this.#filter = filter;
  }

  get root(): object { return this.#document.wrap(this.#root); }
  get currentNode(): object { return this.#document.wrap(this.#current); }
  set currentNode(value: unknown) {
    const id = this.#document.id(value);
    if (id === undefined) throw new TypeError("Expected a Node");
    this.#current = id;
  }
  get whatToShow(): number { return this.#show; }
  get filter(): object | null { return this.#filter; }

  #accept(id: NodeId): number {
    if (this.#filtering) throw new DOMException("The filter is already running", "InvalidStateError");
    const node = this.#document.get(id);
    if (node === undefined) return SKIP;
    const flag = node.kind === "document" ? NodeFilter.SHOW_DOCUMENT
      : node.kind === "text" ? node.cdataSection === true ? NodeFilter.SHOW_CDATA_SECTION : NodeFilter.SHOW_TEXT
      : node.kind === "comment" ? NodeFilter.SHOW_COMMENT
      : node.tag === "#document-fragment" || node.tag === "#shadow-root" ? NodeFilter.SHOW_DOCUMENT_FRAGMENT
      : NodeFilter.SHOW_ELEMENT;
    if (!(this.#show & flag)) return SKIP;
    const filter = this.#filter;
    if (filter === null) return ACCEPT;
    this.#filtering = true;
    try {
      const accept = typeof filter === "function" ? filter : (filter as { acceptNode?: unknown }).acceptNode;
      if (typeof accept !== "function") throw new TypeError("NodeFilter.acceptNode is not callable");
      return Number(Reflect.apply(accept, typeof filter === "function" ? undefined : filter, [this.#document.wrap(id)])) & 0xffff;
    } finally {
      this.#filtering = false;
    }
  }

  #parent(id: NodeId): NodeId | null { return this.#document.get(id)?.parent ?? null; }
  #child(id: NodeId, direction: 1 | -1): NodeId | null {
    return this.#document.get(id)?.children.at(direction === 1 ? 0 : -1) ?? null;
  }
  #sibling(id: NodeId, direction: 1 | -1): NodeId | null {
    const parent = this.#parent(id);
    if (parent === null) return null;
    const siblings = this.#document.get(parent)?.children ?? [];
    const index = siblings.indexOf(id);
    return index < 0 ? null : siblings[index + direction] ?? null;
  }
  #visit(id: NodeId): object {
    this.#current = id;
    return this.#document.wrap(id);
  }

  parentNode(): object | null {
    let node: NodeId | null = this.#current;
    while (node !== null && node !== this.#root) {
      node = this.#parent(node);
      if (node !== null && this.#accept(node) === ACCEPT) return this.#visit(node);
    }
    return null;
  }

  #children(direction: 1 | -1): object | null {
    const parent = this.#current;
    let node = this.#child(parent, direction);
    while (node !== null) {
      const status = this.#accept(node);
      if (status === ACCEPT) return this.#visit(node);
      const child = status === SKIP ? this.#child(node, direction) : null;
      if (child !== null) {
        node = child;
        continue;
      }
      let sibling = this.#sibling(node, direction);
      while (sibling === null) {
        const ancestor = this.#parent(node);
        if (ancestor === null || ancestor === parent || ancestor === this.#root) return null;
        node = ancestor;
        sibling = this.#sibling(node, direction);
      }
      node = sibling;
    }
    return null;
  }

  #siblings(direction: 1 | -1): object | null {
    let node: NodeId | null = this.#current;
    while (node !== null && node !== this.#root) {
      let sibling = this.#sibling(node, direction);
      while (sibling !== null) {
        node = sibling;
        const status = this.#accept(node);
        if (status === ACCEPT) return this.#visit(node);
        sibling = (status === REJECT ? null : this.#child(node, direction)) ?? this.#sibling(node, direction);
      }
      node = this.#parent(node);
      if (node !== null && node !== this.#root && this.#accept(node) === ACCEPT) return null;
    }
    return null;
  }

  firstChild(): object | null { return this.#children(1); }
  lastChild(): object | null { return this.#children(-1); }
  nextSibling(): object | null { return this.#siblings(1); }
  previousSibling(): object | null { return this.#siblings(-1); }

  nextNode(): object | null {
    let node = this.#current;
    let status = ACCEPT;
    for (;;) {
      const child = status === REJECT ? null : this.#child(node, 1);
      if (child !== null) {
        node = child;
      } else {
        let sibling: NodeId | null = null;
        for (let candidate: NodeId | null = node; candidate !== null && candidate !== this.#root; candidate = this.#parent(candidate)) {
          sibling = this.#sibling(candidate, 1);
          if (sibling !== null) break;
        }
        if (sibling === null) return null;
        node = sibling;
      }
      status = this.#accept(node);
      if (status === ACCEPT) return this.#visit(node);
    }
  }

  previousNode(): object | null {
    let node = this.#current;
    while (node !== this.#root) {
      let sibling = this.#sibling(node, -1);
      while (sibling !== null) {
        node = sibling;
        let status = this.#accept(node);
        let child = status === REJECT ? null : this.#child(node, -1);
        while (child !== null) {
          node = child;
          status = this.#accept(node);
          child = status === REJECT ? null : this.#child(node, -1);
        }
        if (status === ACCEPT) return this.#visit(node);
        sibling = this.#sibling(node, -1);
      }
      if (node === this.#root) return null;
      const parent = this.#parent(node);
      if (parent === null) return null;
      node = parent;
      if (this.#accept(node) === ACCEPT) return this.#visit(node);
    }
    return null;
  }
}
