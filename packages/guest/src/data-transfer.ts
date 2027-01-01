import { getGuestBlobData, type GuestFile } from "./blob.js";

type TransferValue = string | GuestFile;
type TransferEntry = { readonly type: string; readonly value: TransferValue };
type TransferStore = { mode: "readwrite" | "readonly" | "detached"; readonly entries: TransferEntry[] };
interface TransferFiles {
  readonly length: number;
  item(index: number): GuestFile | null;
  [Symbol.iterator](): IterableIterator<GuestFile>;
}

const itemToken = Symbol();
const transferStores = new WeakMap<DataTransfer, TransferStore>();
const listStores = new WeakMap<object, TransferStore>();

function normalizedFormat(format: unknown): string {
  const type = String(format).toLowerCase();
  if (type === "text") return "text/plain";
  if (type === "url") return "text/uri-list";
  return type;
}

function indexedView<T extends object, V>(target: T, item: (index: number) => V | undefined): T {
  const indexOf = (property: PropertyKey): number | undefined =>
    typeof property === "string" && /^(?:0|[1-9]\d*)$/.test(property) ? Number(property) : undefined;
  return new Proxy(target, {
    get(object, property, receiver) {
      const index = indexOf(property);
      return index === undefined ? Reflect.get(object, property, receiver) : item(index);
    },
    has(object, property) {
      const index = indexOf(property);
      return index === undefined ? Reflect.has(object, property) : item(index) !== undefined;
    },
  });
}

export class DataTransferItem {
  readonly #store: TransferStore;
  readonly #entry: TransferEntry;

  constructor(token: symbol, store: TransferStore, entry: TransferEntry) {
    if (token !== itemToken) throw new TypeError("Illegal constructor");
    this.#store = store;
    this.#entry = entry;
  }

  get kind(): string {
    return !this.#available() ? "" : typeof this.#entry.value === "string" ? "string" : "file";
  }

  get type(): string { return this.#available() ? this.#entry.type : ""; }

  #available(): boolean { return this.#store.entries.includes(this.#entry); }

  getAsString(callback: ((data: string) => void) | null): void {
    const value = this.#entry.value;
    if (this.#available() && typeof value === "string" && typeof callback === "function") {
      setTimeout(() => {
        try { callback(value); } catch { return; }
      }, 0);
    }
  }

  getAsFile(): GuestFile | null {
    const value = this.#entry.value;
    return !this.#available() || typeof value === "string" ? null : value;
  }
}

const itemWrappers = new WeakMap<TransferEntry, DataTransferItem>();

function itemFor(store: TransferStore, entry: TransferEntry): DataTransferItem {
  const cached = itemWrappers.get(entry);
  if (cached !== undefined) return cached;
  const item = new DataTransferItem(itemToken, store, entry);
  itemWrappers.set(entry, item);
  return item;
}

export class DataTransferItemList {
  constructor(token: symbol) {
    if (token !== itemToken) throw new TypeError("Illegal constructor");
  }

  get length(): number { return listStores.get(this)!.entries.length; }

  *[Symbol.iterator](): IterableIterator<DataTransferItem> {
    const store = listStores.get(this)!;
    for (const entry of store.entries) yield itemFor(store, entry);
  }

  add(value: unknown, format?: unknown): DataTransferItem | null {
    const store = listStores.get(this)!;
    if (store.mode !== "readwrite") return null;
    const file = value !== null && typeof value === "object" && getGuestBlobData(value)?.name !== undefined
      ? value as GuestFile : undefined;
    if (file === undefined && arguments.length < 2) throw new TypeError("A string item requires a format");
    const type = file?.type ?? String(format).toLowerCase();
    if (file === undefined && store.entries.some((entry) => entry.type === type && typeof entry.value === "string")) {
      throw new DOMException("That string format already exists", "NotSupportedError");
    }
    const entry = { type, value: file ?? String(value) };
    store.entries.push(entry);
    return itemFor(store, entry);
  }

  remove(index: number): void {
    const store = listStores.get(this)!;
    if (store.mode !== "readwrite") throw new DOMException("Data transfer is read-only", "InvalidStateError");
    store.entries.splice(index >>> 0, 1);
  }

  clear(): void {
    const store = listStores.get(this)!;
    if (store.mode === "readwrite") store.entries.length = 0;
  }
}

export class DataTransfer {
  readonly #store: TransferStore = { mode: "readwrite", entries: [] };
  readonly #items: DataTransferItemList;
  readonly #files: TransferFiles;
  #types: readonly string[] = Object.freeze([]);

  constructor() {
    const store = this.#store;
    transferStores.set(this, store);
    this.#items = indexedView(new DataTransferItemList(itemToken), (index) => {
      const entry = store.entries[index];
      return entry === undefined ? undefined : itemFor(store, entry);
    });
    listStores.set(this.#items, store);
    const files = () => store.entries.flatMap(({ value }) => typeof value === "string" ? [] : [value]);
    this.#files = indexedView({
      get length(): number { return files().length; },
      item(index: number): GuestFile | null { return files()[index >>> 0] ?? null; },
      [Symbol.iterator](): IterableIterator<GuestFile> { return files().values(); },
    }, (index) => files()[index]);
  }

  get items(): DataTransferItemList { return this.#items; }
  get files(): TransferFiles { return this.#files; }

  get types(): readonly string[] {
    const types = this.#store.entries.filter(({ value }) => typeof value === "string").map(({ type }) => type);
    if (this.#store.entries.some(({ value }) => typeof value !== "string")) types.push("Files");
    if (types.length !== this.#types.length || types.some((type, index) => type !== this.#types[index])) this.#types = Object.freeze(types);
    return this.#types;
  }

  getData(format: unknown): string {
    const type = normalizedFormat(format);
    const data = this.#store.entries.find((entry) => entry.type === type && typeof entry.value === "string")?.value;
    if (typeof data !== "string") return "";
    if (String(format).toLowerCase() !== "url") return data;
    return data.split(/\r?\n/).find((line) => line !== "" && !line.startsWith("#")) ?? "";
  }

  setData(format: unknown, data: unknown): void {
    const { mode, entries } = this.#store;
    if (mode !== "readwrite") return;
    const type = normalizedFormat(format);
    const index = entries.findIndex((entry) => entry.type === type && typeof entry.value === "string");
    const value = String(data);
    if (index < 0) entries.push({ type, value });
    else entries[index] = { type, value };
  }

  clearData(format?: unknown): void {
    const { mode, entries } = this.#store;
    if (mode !== "readwrite") return;
    const type = format === undefined ? undefined : normalizedFormat(format);
    for (let index = entries.length - 1; index >= 0; index--) {
      const entry = entries[index]!;
      if (typeof entry.value === "string" && (type === undefined || entry.type === type)) entries.splice(index, 1);
    }
  }
}

export function clipboardTransfer(contents: string | null): { transfer: DataTransfer; close(): string | null } {
  const transfer = new DataTransfer();
  const store = transferStores.get(transfer)!;
  if (contents !== null) {
    transfer.setData("text/plain", contents);
    store.mode = "readonly";
  }
  return {
    transfer,
    close() {
      const plain = store.entries.find(({ type, value }) => type === "text/plain" && typeof value === "string")?.value;
      store.entries.length = 0;
      store.mode = "detached";
      return contents === null && typeof plain === "string" ? plain : null;
    },
  };
}
