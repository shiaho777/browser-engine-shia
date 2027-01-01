import { AsyncLocalStorage } from "node:async_hooks";
import { StorageValues, CookieJar, type StoredCookie, cookieMatchesOrigin, validStoredCookie } from "@browser-engine/guest/transport";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { MessagePort } from "node:worker_threads";
import type { StorageAreaLike, StorageChange } from "@browser-engine/cli";

type Entries = readonly (readonly [string, string])[];
export type StorageMutation = Pick<StorageChange, "key" | "newValue" | "url">;
export type StorageObserver = (change: StorageChange) => void;

export type StorageRequest =
  | { readonly kind: "storage-observe"; readonly origin: string }
  | { readonly kind: "storage-write"; readonly origin: string; readonly id: number; readonly change: StorageMutation }
  | { readonly kind: "storage-flush"; readonly id: number };

export type StorageUpdate =
  | { readonly kind: "storage-snapshot"; readonly origin: string; readonly entries: Entries }
  | { readonly kind: "storage-update"; readonly origin: string; readonly id?: number; readonly change: StorageChange | null }
  | { readonly kind: "storage-flushed"; readonly id: number; readonly error?: "quota" | "persistence" };

export interface StorageLink {
  readonly disconnected?: AbortSignal;
  readonly load: (origin: string) => Promise<Entries>;
  readonly write: (request: Extract<StorageRequest, { kind: "storage-write" }>) => void;
  readonly flush?: () => Promise<void>;
}

export type StorageKind = "local" | "session";
export type StoragePortConnector = (port: MessagePort) => void;
interface StoragePortMessage<T> { readonly area: StorageKind; readonly message: T }

type CookieRequest = { area: "cookies"; origin: string } | { area: "cookies"; cookie: StoredCookie };
type CookieUpdate = { area: "cookies"; origin?: string; cookies: readonly StoredCookie[] };

export interface CookieAuthority {
  snapshot(): readonly StoredCookie[];
  update(cookie: StoredCookie): void;
  observe(observer: (cookie: StoredCookie) => void): () => void;
}

export interface StorageBacking {
  snapshotArea(origin: string): Entries;
  applyArea(origin: string, change: StorageMutation, source?: StorageObserver): StorageChange | null;
  observeArea(origin: string, observer: StorageObserver): () => void;
}

export function storagePortLinks(port: MessagePort) {
  type Pending<T> = { readonly resolve: (value: T) => void; readonly reject: (error: Error) => void };
  const endpoint = (area: StorageKind) => {
    let receiver: ((message: Extract<StorageUpdate, { kind: "storage-update" }>) => void) | undefined;
    let closed = false;
    let nextFlush = 0;
    const connection = new AbortController();
    const loads = new Map<string, Pending<Entries>[]>();
    const flushes = new Map<number, Pending<void>>();
    const send = (message: StorageRequest): void => port.postMessage({ area, message } satisfies StoragePortMessage<StorageRequest>);
    const link: StorageLink = {
      disconnected: connection.signal,
      load: origin => new Promise((resolve, reject) => {
        if (closed) { reject(new Error("Web storage connection closed")); return; }
        const queue = loads.get(origin) ?? [];
        queue.push({ resolve, reject });
        loads.set(origin, queue);
        try { send({ kind: "storage-observe", origin }); }
        catch (error) {
          queue.pop();
          if (!queue.length) loads.delete(origin);
          throw error;
        }
      }),
      write: request => {
        if (closed) throw new Error("Web storage connection closed");
        send(request);
      },
      flush: () => new Promise((resolve, reject) => {
        if (closed) { reject(new Error("Web storage connection closed")); return; }
        const id = ++nextFlush;
        flushes.set(id, { resolve, reject });
        send({ kind: "storage-flush", id });
      }),
    };
    return {
      link,
      bind: (receive: NonNullable<typeof receiver>) => { receiver = receive; },
      receive(message: StorageUpdate) {
        if (message.kind === "storage-snapshot") {
          const queue = loads.get(message.origin);
          queue?.shift()?.resolve(message.entries);
          if (!queue?.length) loads.delete(message.origin);
        } else if (message.kind === "storage-flushed") {
          const request = flushes.get(message.id);
          flushes.delete(message.id);
          if (message.error) request?.reject(new Error("Web storage write failed: " + message.error));
          else request?.resolve();
        } else receiver?.(message);
      },
      close() {
        closed = true;
        connection.abort();
        const error = new Error("Web storage connection closed");
        for (const queue of loads.values()) for (const pending of queue) pending.reject(error);
        for (const pending of flushes.values()) pending.reject(error);
        loads.clear();
        flushes.clear();
      },
    };
  };
  const endpoints = { local: endpoint("local"), session: endpoint("session") };
  const pending = new Map<string, Pending<readonly StoredCookie[]>>();
  let closed = false;
  const cookies = new CookieJar(cookie => port.postMessage({ area: "cookies", cookie } satisfies CookieRequest),
    origin => new Promise((resolve, reject) => {
      if (closed) return reject(new Error("Cookie connection closed"));
      pending.set(origin, { resolve, reject });
      port.postMessage({ area: "cookies", origin } satisfies CookieRequest);
    }));
  port.on("message", AsyncLocalStorage.bind((packet: StoragePortMessage<StorageUpdate> | CookieUpdate) => {
    if (packet.area !== "cookies") endpoints[packet.area].receive(packet.message);
    else if (packet.origin === undefined) cookies.applySharedChanges(packet.cookies);
    else {
      pending.get(packet.origin)?.resolve(packet.cookies);
      pending.delete(packet.origin);
    }
  }));
  port.once("close", () => {
    closed = true;
    for (const request of pending.values()) request.reject(new Error("Cookie connection closed"));
    pending.clear();
    endpoints.local.close();
    endpoints.session.close();
  });
  port.unref();
  return { ...endpoints, cookies };
}

function applyChange(values: Map<string, string>, change: StorageMutation): void {
  if (change.key === null) values.clear();
  else if (change.newValue === null) values.delete(change.key);
  else values.set(change.key, change.newValue);
}

export class StorageAreaState {
  #committed = new StorageValues();
  #visible = this.#committed;
  readonly #pending = new Map<number, { readonly change: StorageMutation; readonly source?: StorageObserver }>();
  readonly #listeners = new Set<StorageObserver>();
  #nextWrite = 1;
  readonly area = this.#view(() => this.origin);

  constructor(readonly origin: string, readonly persist?: () => void, readonly link?: StorageLink,
    readonly onChange?: (key: string | null, value: string | null) => void) {}

  hydrate(entries: Entries): void {
    this.#committed = new StorageValues(entries);
    this.#restoreVisible();
  }

  entries(): Entries {
    return [...this.#committed];
  }

  commit(change: StorageMutation): StorageChange | null {
    const oldValue = change.key === null ? null : this.#committed.get(change.key) ?? null;
    if (change.key === null ? this.#committed.size === 0 : oldValue === change.newValue) return null;
    if (change.key !== null && change.newValue !== null) this.#committed.check(change.key, change.newValue);
    const before = this.#committed;
    if (this.persist !== undefined && change.newValue === null) {
      this.#committed = change.key === null ? new StorageValues() : new StorageValues(before);
    }
    applyChange(this.#committed, change);
    try {
      this.persist?.();
    } catch (error) {
      if (change.key !== null && change.newValue !== null) {
        if (oldValue === null) before.delete(change.key);
        else before.set(change.key, oldValue);
      }
      this.#committed = before;
      throw error;
    }
    this.#visible = this.#committed;
    this.onChange?.(change.key, change.newValue);
    return { ...change, oldValue };
  }

  apply(change: StorageMutation, source?: StorageObserver): StorageChange | null {
    const applied = this.commit(change);
    if (applied !== null) this.#notify(applied, source);
    return applied;
  }

  observe(observer: StorageObserver): () => void {
    this.#listeners.add(observer);
    return () => this.#listeners.delete(observer);
  }

  receive(update: Extract<StorageUpdate, { kind: "storage-update" }>): void {
    const pending = update.id === undefined ? undefined : this.#pending.get(update.id);
    if (update.id !== undefined) this.#pending.delete(update.id);
    if (update.change !== null) applyChange(this.#committed, update.change);
    if (this.#pending.size === 0 || pending === undefined || update.change === null) this.#restoreVisible();
    if (update.change !== null) {
      this.onChange?.(update.change.key, update.change.newValue);
      this.#notify(update.change, pending?.source);
    }
  }

  readonly #rollbackPending = (): void => {
    this.#pending.clear();
    this.#visible = this.#committed;
  };

  #restoreVisible(): void {
    if (!this.#pending.size) this.link?.disconnected?.removeEventListener("abort", this.#rollbackPending);
    this.#visible = this.#pending.size === 0 ? this.#committed : new StorageValues(this.#committed);
    for (const { change } of this.#pending.values()) applyChange(this.#visible, change);
  }

  #write(change: StorageMutation, source?: StorageObserver): void {
    if (this.link === undefined) {
      this.apply(change, source);
      return;
    }
    if (change.key !== null && change.newValue !== null) this.#visible.check(change.key, change.newValue);
    const id = this.#nextWrite++;
    if (this.#pending.size === 0) {
      this.link.disconnected?.addEventListener("abort", this.#rollbackPending, { once: true });
      this.#visible = new StorageValues(this.#committed);
    }
    this.#pending.set(id, { change, ...(source === undefined ? {} : { source }) });
    applyChange(this.#visible, change);
    try {
      this.link.write({ kind: "storage-write", origin: this.origin, id, change });
    } catch (error) {
      this.#pending.delete(id);
      this.#restoreVisible();
      throw error;
    }
  }

  #notify(change: StorageChange, source?: StorageObserver): void {
    for (const listener of this.#listeners) if (listener !== source) listener(change);
  }

  #view(url: () => string, source?: StorageObserver): StorageAreaLike {
    const length = () => this.#visible.size;
    return {
      get length() { return length(); },
      key: index => [...this.#visible.keys()][Number(index) >>> 0] ?? null,
      keys: () => this.#visible.keys(),
      getItem: key => this.#visible.get(String(key)) ?? null,
      setItem: (key, value) => this.#write({ key: String(key), newValue: String(value), url: url() }, source),
      removeItem: key => this.#write({ key: String(key), newValue: null, url: url() }, source),
      clear: () => this.#write({ key: null, newValue: null, url: url() }, source),
      bindDocument: (documentUrl, notify) => {
        this.#listeners.add(notify);
        return { storage: this.#view(documentUrl, notify), disconnect: () => this.#listeners.delete(notify) };
      },
    };
  }
}

export class LocalStorageRegistry {
  readonly #stores = new Map<string, StorageAreaState>();
  readonly #subscriptions = new Map<string, Promise<void>>();

  constructor(readonly persistFile?: string, readonly link?: StorageLink) {
    if (persistFile === undefined) return;
    mkdirSync(dirname(persistFile), { recursive: true });
    this.#loadFromDisk(persistFile);
  }

  #store(origin: string): StorageAreaState {
    let store = this.#stores.get(origin);
    if (store === undefined) {
      store = new StorageAreaState(origin, this.persistFile === undefined ? undefined : () => this.flush(), this.link);
      this.#stores.set(origin, store);
    }
    return store;
  }

  forOrigin(url: string): StorageAreaLike {
    return this.#store(localStorageOrigin(url)).area;
  }

  prime(url: string): Promise<void> | undefined {
    if (this.link === undefined) return undefined;
    const origin = localStorageOrigin(url);
    const pending = this.#subscriptions.get(origin);
    if (pending !== undefined) return pending;
    const subscription = this.link.load(origin).then(entries => this.#store(origin).hydrate(entries)).catch((error: unknown) => {
      this.#subscriptions.delete(origin);
      throw error;
    });
    this.#subscriptions.set(origin, subscription);
    return subscription;
  }

  snapshotArea(origin: string): Entries {
    return this.#stores.get(origin)?.entries() ?? [];
  }

  applyArea(origin: string, change: StorageMutation, source?: StorageObserver): StorageChange | null {
    return this.#store(origin).apply(change, source);
  }

  observeArea(origin: string, observer: StorageObserver): () => void {
    return this.#store(origin).observe(observer);
  }

  receive(update: Extract<StorageUpdate, { kind: "storage-update" }>): void {
    this.#store(update.origin).receive(update);
  }

  flush(): void {
    const file = this.persistFile;
    if (file === undefined) return;
    const entries = Object.fromEntries([...this.#stores].map(([origin, store]) => [origin, Object.fromEntries(store.entries())]));
    const temporaryFile = `${file}.${randomUUID()}.tmp`;
    try {
      writeFileSync(temporaryFile, JSON.stringify(entries), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temporaryFile, file);
    } finally {
      rmSync(temporaryFile, { force: true });
    }
  }

  #loadFromDisk(file: string): void {
    let data: unknown;
    try {
      data = JSON.parse(readFileSync(file, "utf8"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      if (!(error instanceof SyntaxError)) throw error;
      renameSync(file, file + ".corrupt-" + randomUUID());
      return;
    }
    if (!data || typeof data !== "object" || Array.isArray(data) || Object.values(data).some(values =>
      !values || typeof values !== "object" || Array.isArray(values) || Object.values(values).some(value => typeof value !== "string"))) {
      renameSync(file, file + ".corrupt-" + randomUUID());
      return;
    }
    for (const [origin, values] of Object.entries(data as Record<string, unknown>)) {
      if (values === null || typeof values !== "object") continue;
      const entries = Object.entries(values as Record<string, unknown>).filter((entry): entry is [string, string] => typeof entry[1] === "string");
      this.#store(origin).hydrate(entries);
    }
  }
}

export class BrowserLocalStorage {
  readonly #registry: StorageBacking;

  constructor(source?: string | StorageBacking) {
    this.#registry = typeof source === "object" ? source : new LocalStorageRegistry(source);
  }

  connect(send: (update: StorageUpdate) => void): {
    readonly receive: (request: StorageRequest) => void;
    readonly close: () => void;
  } {
    const origins = new Map<string, { readonly observer: StorageObserver; readonly close: () => void }>();
    let closed = false;
    let failure: "quota" | "persistence" | undefined;
    return {
      receive: request => {
        if (closed) return;
        if (request.kind === "storage-flush") {
          send({ kind: "storage-flushed", id: request.id, ...(failure ? { error: failure } : {}) });
          failure = undefined;
          return;
        }
        const { origin } = request;
        if (request.kind === "storage-observe") {
          if (!origins.has(origin)) {
            const observer = (change: StorageChange) => send({ kind: "storage-update", origin, change });
            origins.set(origin, { observer, close: this.#registry.observeArea(origin, observer) });
          }
          send({ kind: "storage-snapshot", origin, entries: this.#registry.snapshotArea(origin) });
          return;
        }
        const subscription = origins.get(origin);
        if (subscription === undefined) return;
        let change: StorageChange | null = null;
        try {
          change = this.#registry.applyArea(origin, request.change, subscription.observer);
        } catch (error) {
          failure = error instanceof DOMException && error.name === "QuotaExceededError" ? "quota" : "persistence";
          if (failure === "persistence") console.error("Local storage could not be persisted", error);
        }
        send({ kind: "storage-update", origin, id: request.id, change });
      },
      close: () => {
        closed = true;
        for (const subscription of origins.values()) subscription.close();
        origins.clear();
      },
    };
  }

}

export function connectStoragePort(port: MessagePort, local: BrowserLocalStorage, session: BrowserLocalStorage,
  cookies?: CookieAuthority, connectChild?: StoragePortConnector, originLock?: string): void {
  const connect = (area: StorageKind, authority: BrowserLocalStorage) =>
    authority.connect(message => port.postMessage({ area, message } satisfies StoragePortMessage<StorageUpdate>));
  const connections = { local: connect("local", local), session: connect("session", session) };
  const subscriptions = { local: new Set<string>(), session: new Set<string>() };
  const origins = new Map<string, URL>();
  const matches = (cookie: StoredCookie) => {
    for (const url of origins.values()) if (cookieMatchesOrigin(cookie, url)) return true;
    return false;
  };
  const unsubscribe = cookies?.observe(cookie => {
    if (matches(cookie)) port.postMessage({ area: "cookies", cookies: [cookie] } satisfies CookieUpdate);
  });
  port.on("message", (packet: StoragePortMessage<StorageRequest> | CookieRequest | { area: "child"; port: MessagePort } | null) => {
    if (packet?.area === "child") {
      if (!(packet.port instanceof MessagePort)) return port.close();
      if (!connectChild) {
        packet.port.close();
        return port.close();
      }
      return connectChild(packet.port);
    }
    if (packet?.area === "cookies") {
      if (!cookies) return port.close();
      if ("origin" in packet) {
        const { origin } = packet;
        if (typeof origin !== "string" || origin.length > 8192 || !URL.canParse(origin) ||
            origins.has(origin) || origins.size >= 2048) return port.close();
        const url = new URL(origin);
        if (url.origin !== origin || !["https:", "http:"].includes(url.protocol)) return port.close();
        origins.set(origin, url);
        port.postMessage({ area: "cookies", origin,
          cookies: cookies.snapshot().filter(item => cookieMatchesOrigin(item, url)) } satisfies CookieUpdate);
      } else if (validStoredCookie(packet.cookie) && matches(packet.cookie)) {
        cookies.update(packet.cookie);
      } else port.close();
      return;
    }
    if (!packet || (packet.area !== "local" && packet.area !== "session")) return port.close();
    const request = packet.message;
    if (!request || !["storage-observe", "storage-write", "storage-flush"].includes(request.kind)) return port.close();
    if (request.kind !== "storage-observe" && (!Number.isSafeInteger(request.id) || request.id < 0)) return port.close();
    if (request.kind !== "storage-flush" && (typeof request.origin !== "string" || request.origin.length > 8192)) return port.close();
    if (request.kind !== "storage-flush") {
      const site = request.origin.replace(/^inline:/, "");
      if (/^https?:/i.test(site)) {
        if (!URL.canParse(site) || new URL(site).origin !== site || (originLock && originLock !== site)) return port.close();
        originLock ??= site;
      }
    }
    const subscribed = subscriptions[packet.area];
    if (request.kind === "storage-observe") {
      if (!subscribed.has(request.origin) && subscribed.size >= 2048) return port.close();
      subscribed.add(request.origin);
    }
    if (request.kind === "storage-write") {
      if (!subscribed.has(request.origin)) return port.close();
      const change = request.change;
      if (!change || typeof change.url !== "string" || (change.key !== null && typeof change.key !== "string") ||
          (change.newValue !== null && typeof change.newValue !== "string") ||
          (change.key === null && change.newValue !== null)) return port.close();
      const source = URL.parse(change.url);
      if (source && (source.protocol === "http:" || source.protocol === "https:" || source.protocol === "blob:" && source.origin !== "null") &&
          source.origin !== request.origin.replace(/^inline:/, "")) return port.close();
    }
    connections[packet.area].receive(request);
  });
  port.once("close", () => { unsubscribe?.(); connections.local.close(); connections.session.close(); });
  port.unref();
}

export function localStorageOrigin(url: string): string {
  try {
    const parsed = new URL(url);
    return parsed.origin !== "null" ? parsed.origin : `${parsed.protocol}//${parsed.host}`;
  } catch {
    return "about:";
  }
}
