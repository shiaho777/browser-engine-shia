import type { ComputedStyle, NodeId } from "@browser-engine/ir";

const pageBits = 6;
const pageSize = 1 << pageBits;
const pageMask = pageSize - 1;
const maxIndex = 1 << 17;

interface StylePage {
  used: number;
  items: (ComputedStyle | undefined)[];
}

export class StyleCache {
  #pages: (StylePage | undefined)[] = [];
  #overflow: Map<NodeId, ComputedStyle> | undefined;
  #count = 0;
  #spare: StylePage | undefined;

  get size(): number {
    return this.#count + (this.#overflow?.size ?? 0);
  }

  get(id: NodeId): ComputedStyle | undefined {
    return (id >>> 0) === id && id < maxIndex
      ? this.#pages[id >>> pageBits]?.items[id & pageMask] : this.#overflow?.get(id);
  }

  has(id: NodeId): boolean {
    return this.get(id) !== undefined;
  }

  set(id: NodeId, style: ComputedStyle): void {
    if ((id >>> 0) !== id || id >= maxIndex) {
      (this.#overflow ??= new Map()).set(id, style);
      return;
    }
    const slot = id >>> pageBits;
    let page = this.#pages[slot];
    if (!page) {
      this.#pages[slot] = page = this.#spare ?? { used: 0, items: new Array<ComputedStyle | undefined>(pageSize) };
      this.#spare = undefined;
    }
    const index = id & pageMask;
    if (!page.items[index]) {
      page.used++;
      this.#count++;
    }
    page.items[index] = style;
  }

  delete(id: NodeId): boolean {
    if ((id >>> 0) !== id || id >= maxIndex) return this.#overflow?.delete(id) ?? false;
    const page = this.#pages[id >>> pageBits];
    const index = id & pageMask;
    if (!page?.items[index]) return false;
    page.items[index] = undefined;
    if (!--page.used) {
      this.#pages[id >>> pageBits] = undefined;
      this.#spare = page;
    }
    this.#count--;
    return true;
  }

  clear(): void {
    this.#pages = [];
    this.#spare = undefined;
    this.#count = 0;
    this.#overflow = undefined;
  }

  exceedsDistinct(limit: number): boolean {
    if (this.size <= limit) return false;
    const seen = new Set<ComputedStyle>();
    for (const page of this.#pages) {
      if (!page) continue;
      for (const style of page.items) if (style && seen.add(style).size > limit) return true;
    }
    if (this.#overflow) for (const style of this.#overflow.values()) if (seen.add(style).size > limit) return true;
    return false;
  }
}
