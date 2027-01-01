/**
 * Storage — the Web Storage API (localStorage / sessionStorage).
 *
 * A simple in-memory `Map<string, string>` backend. Data does not persist
 * across runtime restarts (no disk serialization), which is acceptable for
 * a headless engine. The interface matches the spec: length, key(), getItem(),
 * setItem(), removeItem(), clear().
 */
import { Event, type EventInit } from "./event-system.js";

interface StorageEventInit extends EventInit {
  readonly key?: string | null;
  readonly oldValue?: string | null;
  readonly newValue?: string | null;
  readonly url?: string;
  readonly storageArea?: object | null;
}

export class StorageEvent extends Event {
  #key: string | null = null;
  #oldValue: string | null = null;
  #newValue: string | null = null;
  #url = "";
  #storageArea: object | null = null;

  constructor(type: unknown, init?: StorageEventInit) {
    if (arguments.length === 0) throw new TypeError("StorageEvent requires an event type");
    super(String(type), init);
    this.#update(init?.key, init?.oldValue, init?.newValue, init?.url, init?.storageArea);
  }

  get key(): string | null { return this.#key; }
  get oldValue(): string | null { return this.#oldValue; }
  get newValue(): string | null { return this.#newValue; }
  get url(): string { return this.#url; }
  get storageArea(): object | null { return this.#storageArea; }

  initStorageEvent(type: unknown, bubbles = false, cancelable = false,
    key?: string | null, oldValue?: string | null, newValue?: string | null, url?: string, storageArea?: object | null): void {
    if (arguments.length === 0) throw new TypeError("initStorageEvent requires an event type");
    if (this.eventPhase !== 0) return;
    this.initEvent(type, bubbles, cancelable);
    this.#update(key, oldValue, newValue, url, storageArea);
  }

  #update(key?: string | null, oldValue?: string | null, newValue?: string | null, url = "", storageArea?: object | null): void {
    this.#key = key == null ? null : String(key);
    this.#oldValue = oldValue == null ? null : String(oldValue);
    this.#newValue = newValue == null ? null : String(newValue);
    this.#url = String(url);
    this.#storageArea = storageArea ?? null;
  }
}

export class StorageValues extends Map<string, string> {
  #units = 0;

  constructor(entries?: Iterable<readonly [string, string]>) {
    super();
    if (entries) for (const [key, value] of entries) this.set(key, value);
  }

  #delta(key: string, value: string): number {
    const prior = this.get(key);
    return value.length + (prior === undefined ? key.length : -prior.length);
  }

  check(key: string, value: string): void {
    const growth = this.#delta(key, value);
    if (growth > 0 && this.#units + growth > 5 * 1024 * 1024) {
      throw new DOMException("Storage quota exceeded", "QuotaExceededError");
    }
  }

  override set(key: string, value: string): this {
    this.#units += this.#delta(key, value);
    return super.set(key, value);
  }

  override delete(key: string): boolean {
    const value = this.get(key);
    if (value === undefined) return false;
    this.#units -= key.length + value.length;
    return super.delete(key);
  }

  override clear(): void {
    this.#units = 0;
    super.clear();
  }
}

export class StorageImpl {
  readonly #data = new StorageValues();
  readonly #order: string[] = [];

  get length(): number {
    return this.#data.size;
  }

  key(index: number): string | null {
    if (index < 0 || index >= this.#order.length) return null;
    return this.#order[index] ?? null;
  }

  getItem(key: string): string | null {
    return this.#data.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    const str = String(value);
    this.#data.check(key, str);
    if (!this.#data.has(key)) {
      this.#order.push(key);
    }
    this.#data.set(key, str);
  }

  removeItem(key: string): void {
    if (this.#data.delete(key)) {
      const idx = this.#order.indexOf(key);
      if (idx !== -1) this.#order.splice(idx, 1);
    }
  }

  clear(): void {
    this.#data.clear();
    this.#order.length = 0;
  }
}
