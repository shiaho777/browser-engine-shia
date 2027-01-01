/**
 * RFC 0034 — the service-worker REALM (the script side of
 * `navigator.serviceWorker.register()`).
 *
 * A `worker_threads` entry like RFC 0032's dedicated worker, but the global
 * is a `ServiceWorkerGlobalScope`: event-driven (`install`/`activate`/
 * `fetch`/`message`), `ExtendableEvent.waitUntil`/`FetchEvent.respondWith`
 * lifetime semantics, `self.registration`, `self.clients`, `skipWaiting`,
 * and a per-worker `caches` (CacheStorage). `fetch` inside the realm is NOT
 * raw undici — it loop-backs to the parent, which re-enters the page's
 * network stack with `skipServiceWorker` set (so cookies/CORS/COEP apply
 * and a SW handler can never intercept itself).
 *
 * Honest boundaries:
 * - `caches` lives in the worker thread — real Cache API semantics but not
 *   shared across realms and not persisted to disk;
 * - `clients.matchAll()` returns only the clients the registry knows (the
 *   registering page), `Client.postMessage` delivers to that page's
 *   `navigator.serviceWorker` message listeners;
 * - `skipWaiting()`/`clients.claim()` resolve immediately — there is no
 *   incumbent-worker waiting state to skip;
 * - no `FetchEvent.handled`, `preloadResponse`, `navigationPreload`,
 *   `isReload`, `resultingClientId`, `replacesClientId`, `notificationclick`,
 *   and no `importScripts` beyond the dedicated-worker channel;
 * - `push`/`sync` events are real (PushMessageData text/json/arrayBuffer/blob,
 *   SyncEvent.tag/lastChance); the PUSH SERVICE itself is a host seam — the
 *   registry injects payloads, there is no vendor endpoint/encryption.
 */
import { workerLocation } from "./worker-location.js";
import { parentPort, workerData } from "node:worker_threads";
import vm from "node:vm";

import { CacheDirectory, type StoredCacheEntry } from "./sw-cache.js";
import { createWorkerGlobalContext } from "./worker-global-context.js";
import { requestWorkerImport } from "./worker-script-import.js";
import { Event, makeBlobClass } from "@browser-engine/guest";
import { installWindowListeners } from "./window-events.js";
import { registerPromiseRealm } from "./promise-events.js";
import { bindMessageRealm, installMessageChannel } from "./message-channel.js";
import { makeImageDataConstructor } from "./image-data.js";
import { createImageBitmapApi } from "./image-bitmap.js";

const data = workerData as {
  source: string;
  url: string;
  scope: string;
  cachesDir?: string;
};

// ---- protocol -------------------------------------------------------------
// Inbound (parent → worker):
//   {type:"dispatch", id, event:"install"|"activate"|"fetch"|"message"|"push"|"sync", request?}
// Outbound (worker → parent):
//   {type:"evaluated"}            — top-level script eval finished
//   {type:"result", id, response?}— dispatch settled (fetch events carry a
//                                 serialized respondWith response or none)
//   {type:"swFetch", id, req}     — realm's fetch() → parent's network stack
//   {type:"clientMessage", msg, clientId} — Client.postMessage → the page's
//                                 navigator.serviceWorker message listeners
// Inbound reply:
//   {type:"swFetchResult", id, ok, response?, error?}
// ---------------------------------------------------------------------------

interface SerializedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  mode?: string;
  destination?: string;
  credentials?: string;
  body?: Uint8Array;
  clientId?: string;
}
interface SerializedResponse {
  url: string;
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: Uint8Array;
}

let swFetchSeq = 0;
const swFetchPending = new Map<number, { resolve: (r: SerializedResponse) => void; reject: (e: unknown) => void }>();

/** Loop-back fetch: parent does the real request through the page's stack. */
async function realmFetch(input: unknown, init?: RequestInit): Promise<SerializedResponse> {
  const request = new RequestShim(input, init).toWire();
  const id = swFetchSeq++;
  return new Promise<SerializedResponse>((resolve, reject) => {
    swFetchPending.set(id, { resolve, reject });
    try {
      parentPort?.postMessage({ type: "swFetch", id, req: request });
    } catch (error) {
      swFetchPending.delete(id);
      reject(error instanceof Error ? error : new Error(String(error)));
    }
  });
}

// ---- minimal fetch API surface (Headers/Request/Response) -----------------
class HeadersShim {
  readonly #map = new Map<string, string>();
  constructor(init?: Record<string, string> | [string, string][] | HeadersShim) {
    if (init instanceof HeadersShim) {
      for (const [k, v] of init.#map) this.#map.set(k, v);
    } else if (Array.isArray(init)) {
      for (const [k, v] of init) this.#map.set(String(k).toLowerCase(), String(v));
    } else if (init !== undefined && init !== null) {
      for (const [k, v] of Object.entries(init)) this.#map.set(k.toLowerCase(), String(v));
    }
  }
  get(name: string): string | null {
    return this.#map.get(String(name).toLowerCase()) ?? null;
  }
  set(name: string, value: string): void {
    this.#map.set(String(name).toLowerCase(), String(value));
  }
  has(name: string): boolean {
    return this.#map.has(String(name).toLowerCase());
  }
  append(name: string, value: string): void {
    const k = String(name).toLowerCase();
    this.#map.set(k, this.#map.has(k) ? `${this.#map.get(k)!}, ${value}` : String(value));
  }
  delete(name: string): void {
    this.#map.delete(String(name).toLowerCase());
  }
  entries(): IterableIterator<[string, string]> {
    return this.#map.entries();
  }
  [Symbol.iterator](): IterableIterator<[string, string]> {
    return this.#map.entries();
  }
  toJSON(): Record<string, string> {
    return Object.fromEntries(this.#map);
  }
}

function bodyBytes(body: unknown): Uint8Array {
  if (body === undefined || body === null) return new Uint8Array(0);
  if (body instanceof Uint8Array) return body;
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (typeof body === "object" || typeof body === "number" || typeof body === "boolean") {
    return new TextEncoder().encode(JSON.stringify(body));
  }
  return new TextEncoder().encode(typeof body === "string" ? body : JSON.stringify(body) ?? "");
}

interface RequestInit {
  readonly method?: string;
  readonly headers?: ConstructorParameters<typeof HeadersShim>[0];
  readonly body?: unknown;
  readonly mode?: string;
  readonly destination?: string;
  readonly credentials?: string;
  readonly clientId?: string;
}

class RequestShim {
  readonly url: string;
  readonly method: string;
  readonly headers: HeadersShim;
  readonly mode: string;
  readonly destination: string;
  readonly credentials: string;
  readonly #body: Uint8Array;
  readonly clientId: string | undefined;
  constructor(input: unknown, init?: RequestInit) {
    const previous = input instanceof RequestShim ? input : undefined;
    this.url = previous?.url ?? new URL(String(input), data.url).href;
    this.method = (init?.method ?? previous?.method ?? "GET").toUpperCase();
    this.headers = new HeadersShim(init?.headers ?? previous?.headers);
    this.#body = init?.body !== undefined || previous === undefined ? bodyBytes(init?.body) : previous.#body;
    this.mode = init?.mode ?? previous?.mode ?? "cors";
    this.destination = init?.destination ?? previous?.destination ?? "";
    this.credentials = init?.credentials ?? previous?.credentials ?? "same-origin";
    this.clientId = init?.clientId ?? previous?.clientId;
  }
  clone(): RequestShim {
    return new RequestShim(this);
  }
  text(): Promise<string> {
    return Promise.resolve(new TextDecoder().decode(this.#body));
  }
  arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.resolve(this.#body.slice().buffer);
  }
  json(): Promise<unknown> {
    return Promise.resolve(JSON.parse(new TextDecoder().decode(this.#body)) as unknown);
  }
  toWire(): SerializedRequest {
    const r: SerializedRequest = {
      url: this.url,
      method: this.method,
      headers: this.headers.toJSON(),
      mode: this.mode,
      destination: this.destination === "" ? "empty" : this.destination,
      credentials: this.credentials,
      ...(this.#body.byteLength > 0 ? { body: this.#body } : {}),
      ...(this.clientId !== undefined ? { clientId: this.clientId } : {}),
    };
    return r;
  }
}

class ResponseShim {
  readonly status: number;
  readonly headers: HeadersShim;
  readonly url: string;
  readonly #body: Uint8Array;
  constructor(body?: unknown, init?: { status?: number; headers?: unknown; url?: string }) {
    this.status = init?.status ?? 200;
    this.headers = new HeadersShim(init?.headers as Record<string, string> | undefined);
    this.#body = bodyBytes(body);
    this.url = init?.url ?? "";
  }
  static fromWire(r: SerializedResponse): ResponseShim {
    const res = new ResponseShim(r.body, { status: r.status, headers: r.headers, url: r.url });
    return res;
  }
  get ok(): boolean {
    return this.status >= 200 && this.status < 300;
  }
  get statusText(): string {
    return this.status === 200 ? "OK" : "";
  }
  clone(): ResponseShim {
    return new ResponseShim(this.#body.slice(), { status: this.status, headers: this.headers, url: this.url });
  }
  text(): Promise<string> {
    return Promise.resolve(new TextDecoder().decode(this.#body));
  }
  arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.resolve(this.#body.slice().buffer);
  }
  json(): Promise<unknown> {
    return Promise.resolve(JSON.parse(new TextDecoder().decode(this.#body)) as unknown);
  }
  toWire(): SerializedResponse {
    return {
      url: this.url,
      status: this.status,
      ok: this.ok,
      headers: this.headers.toJSON(),
      body: this.#body,
    };
  }
}

// ---- CacheStorage (disk-backed when the profile supplies a directory) ------
const cacheDir =
  typeof data.cachesDir === "string" && data.cachesDir !== ""
    ? new CacheDirectory(data.cachesDir, data.url)
    : null;
function reqKey(input: unknown): string {
  const url = new URL(input instanceof RequestShim ? input.url : String(input), data.url);
  url.hash = "";
  return url.href;
}

function cacheRequest(input: unknown): RequestShim {
  const request = input instanceof RequestShim ? input : new RequestShim(input);
  if (request.method !== "GET" || !/^https?:/.test(request.url)) {
    throw new RealmTypeError("A cache request must use GET over HTTP or HTTPS");
  }
  return request;
}

function cacheEntry(response: SerializedResponse): StoredCacheEntry {
  if (response.status === 206 || response.headers["vary"]?.split(",").some((value) => value.trim() === "*") === true) {
    throw new RealmTypeError("Cannot store a partial response or Vary: * in Cache");
  }
  return { url: response.url, status: response.status, headers: response.headers, body: response.body };
}
class CacheShim {
  readonly #name: string;
  readonly #memory = new Map<string, StoredCacheEntry>();
  constructor(name: string) {
    this.#name = name;
  }
  #read(): Map<string, StoredCacheEntry> {
    return cacheDir === null ? new Map(this.#memory) : cacheDir.read(this.#name);
  }
  #write(entries: ReadonlyMap<string, StoredCacheEntry>): void {
    if (cacheDir !== null) {
      cacheDir.write(this.#name, entries);
      return;
    }
    this.#memory.clear();
    for (const [key, entry] of entries) this.#memory.set(key, entry);
  }
  match(input: unknown): Promise<unknown> {
    const hit = this.#read().get(reqKey(input));
    return Promise.resolve(
      hit === undefined
        ? undefined
        : ResponseShim.fromWire({
            url: hit.url,
            status: hit.status,
            ok: hit.status >= 200 && hit.status < 300,
            headers: { ...hit.headers },
            body: hit.body,
          }),
    );
  }
  put(request: unknown, response: unknown): Promise<void> {
    return Promise.resolve().then(() => {
      if (!(response instanceof ResponseShim)) {
        throw new RealmTypeError("Cache.put: response must be a Response");
      }
      const key = reqKey(cacheRequest(request));
      const entry = cacheEntry(response.toWire());
      const current = this.#read();
      current.set(key, entry);
      this.#write(current);
    });
  }
  add(request: unknown): Promise<void> {
    return this.addAll([request]);
  }
  async addAll(inputs: Iterable<unknown>): Promise<void> {
    if (inputs == null || typeof inputs[Symbol.iterator] !== "function") throw new RealmTypeError("Cache.addAll requires a sequence");
    const requests = [...inputs].map(cacheRequest);
    const keys = requests.map(reqKey);
    if (new Set(keys).size !== keys.length) throw new DOMException("Cache.addAll has duplicate requests", "InvalidStateError");
    const results = await Promise.all(requests.map(async (request) => {
      const response = await realmFetch(request);
      if (!response.ok) throw new RealmTypeError(`Cache.addAll received HTTP ${response.status}`);
      return cacheEntry(response);
    }));
    if (results.length === 0) return;
    const current = this.#read();
    for (const [index, key] of keys.entries()) current.set(key, results[index]!);
    this.#write(current);
  }
  delete(request: unknown): Promise<boolean> {
    const entries = this.#read();
    const had = entries.delete(reqKey(request));
    if (had) this.#write(entries);
    return Promise.resolve(had);
  }
  keys(): Promise<unknown[]> {
    return Promise.resolve([...this.#read().keys()].map((url) => new RequestShim(url)));
  }
}
const cacheStores = new Map<string, CacheShim>();
function cacheNames(): string[] {
  return cacheDir === null ? [...cacheStores.keys()] : cacheDir.names();
}
const cachesShim = {
  open: (name: unknown): Promise<CacheShim> => {
    const key = String(name);
    let c = cacheStores.get(key);
    if (c === undefined) {
      c = new CacheShim(key);
      cacheStores.set(key, c);
    }
    return Promise.resolve(c);
  },
  match: async (input: unknown): Promise<unknown> => {
    for (const name of cacheNames()) {
      let store = cacheStores.get(name);
      if (store === undefined) {
        store = new CacheShim(name);
        cacheStores.set(name, store);
      }
      const hit = await store.match(input);
      if (hit !== undefined) return hit;
    }
    return undefined;
  },
  keys: (): Promise<string[]> => Promise.resolve(cacheNames()),
  has: (name: unknown): Promise<boolean> =>
    Promise.resolve(cacheDir === null ? cacheStores.has(String(name)) : cacheDir.has(String(name))),
  delete: (name: unknown): Promise<boolean> => {
    const key = String(name);
    if (cacheDir !== null) {
      cacheStores.delete(key);
      return Promise.resolve(cacheDir.delete(key));
    }
    return Promise.resolve(cacheStores.delete(key));
  },
};

// ---- ExtendableEvent / FetchEvent ------------------------------------------
class ExtendableEventShim {
  readonly type: string;
  readonly #until: Promise<unknown>[] = [];
  constructor(type: string) {
    this.type = type;
  }
  waitUntil(p: unknown): void {
    if (p !== undefined && p !== null && typeof (p as Promise<unknown>).then === "function") {
      this.#until.push(p as Promise<unknown>);
    }
  }
  async settle(): Promise<void> {
    // Newly-added promises are also awaited (nested waitUntil).
    for (let i = 0; i < this.#until.length; i += 1) {
      await this.#until[i];
    }
  }
}

class FetchEventShim extends ExtendableEventShim {
  readonly request: RequestShim;
  readonly clientId: string | undefined;
  #responded: Promise<unknown> | null = null;
  constructor(payload: SerializedRequest) {
    super("fetch");
    this.request = new RequestShim(payload.url, {
      method: payload.method,
      headers: payload.headers,
      ...(payload.mode !== undefined ? { mode: payload.mode } : {}),
      ...(payload.destination !== undefined ? { destination: payload.destination === "empty" ? "" : payload.destination } : {}),
      ...(payload.credentials !== undefined ? { credentials: payload.credentials } : {}),
      ...(payload.body !== undefined ? { body: payload.body } : {}),
      ...(payload.clientId !== undefined ? { clientId: payload.clientId } : {}),
    });
    this.clientId = payload.clientId;
  }
  respondWith(r: unknown): void {
    if (this.#responded !== null) throw new Error("respondWith already called");
    const p = Promise.resolve(r);
    this.#responded = p;
    this.waitUntil(p.then(() => undefined).catch(() => undefined));
  }
  get responded(): Promise<unknown> | null {
    return this.#responded;
  }
}

class PushMessageDataShim {
  readonly #bytes: Uint8Array;
  constructor(payload: unknown) {
    if (payload instanceof Uint8Array) this.#bytes = payload.slice();
    else if (typeof payload === "string") this.#bytes = new TextEncoder().encode(payload);
    else if (payload === null || payload === undefined) this.#bytes = new Uint8Array(0);
    else this.#bytes = new TextEncoder().encode(JSON.stringify(payload));
  }
  arrayBuffer(): Promise<ArrayBuffer> {
    return Promise.resolve(this.#bytes.slice().buffer);
  }
  blob(): Promise<object> {
    const bytes = this.#bytes;
    return Promise.resolve({
      type: "application/octet-stream",
      size: bytes.byteLength,
      arrayBuffer: (): Promise<ArrayBuffer> => Promise.resolve(bytes.slice().buffer),
      text: (): Promise<string> => Promise.resolve(new TextDecoder().decode(bytes)),
    });
  }
  json(): Promise<unknown> {
    return Promise.resolve(JSON.parse(new TextDecoder().decode(this.#bytes)) as unknown);
  }
  text(): Promise<string> {
    return Promise.resolve(new TextDecoder().decode(this.#bytes));
  }
}

class PushEventShim extends ExtendableEventShim {
  readonly data: PushMessageDataShim | null;
  constructor(payload: unknown) {
    super("push");
    this.data = payload === null || payload === undefined ? null : new PushMessageDataShim(payload);
  }
}

class SyncEventShim extends ExtendableEventShim {
  readonly tag: string;
  readonly lastChance: boolean;
  constructor(tag: string, lastChance: boolean) {
    super("sync");
    this.tag = tag;
    this.lastChance = lastChance;
  }
}

class MessageEventShim extends ExtendableEventShim {
  readonly data: unknown;
  readonly source: unknown;
  constructor(payload: { data: unknown; clientId?: string }) {
    super("message");
    this.data = payload.data;
    this.source =
      payload.clientId !== undefined
        ? {
            id: payload.clientId,
            postMessage: (msg: unknown): void => {
              parentPort?.postMessage({ type: "clientMessage", msg, clientId: payload.clientId });
            },
          }
        : null;
  }
}

// ---- the global scope -------------------------------------------------------
const ctx = createWorkerGlobalContext("ServiceWorkerGlobalScope");
const sandbox: Record<string, unknown> = ctx;
Object.assign(sandbox, {
  location: workerLocation(data.url),
  registration: {
    scope: data.scope,
    // `active`/`installing`/`waiting` handles are the same worker face
    // back-referenced by the parent's registration record.
    active: null,
    installing: null,
    waiting: null,
    unregister: (): Promise<boolean> => Promise.resolve(false),
  },
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  console,
  Event,
  Blob: makeBlobClass(),
  caches: cachesShim,
  fetch: (input: unknown, init?: RequestInit): Promise<ResponseShim> =>
    realmFetch(input, init).then((response) => ResponseShim.fromWire(response)),
  Headers: HeadersShim,
  Request: RequestShim,
  Response: ResponseShim,
  PushMessageData: PushMessageDataShim,
  PushEvent: PushEventShim,
  SyncEvent: SyncEventShim,
  skipWaiting: (): Promise<void> => {
    parentPort?.postMessage({ type: "skipWaiting" });
    return Promise.resolve();
  },
  clients: {
    claim: (): Promise<void> => Promise.resolve(),
    matchAll: (): Promise<unknown[]> => Promise.resolve([]),
  },
  importScripts: (...urls: unknown[]): void => {
    for (const raw of urls) {
      const resolved = new URL(String(raw), data.url).href;
      const bytes = requestWorkerImport(resolved, request => parentPort?.postMessage(request));
      if (bytes === undefined) {
        throw new Error(`importScripts: failed to load '${resolved}'`);
      }
      vm.runInContext(new TextDecoder().decode(bytes), ctx, { filename: resolved });
    }
  },
});
sandbox["oninstall"] = null;
sandbox["onactivate"] = null;
sandbox["onfetch"] = null;
sandbox["onmessage"] = null;
sandbox["onpush"] = null;
sandbox["onsync"] = null;
installWindowListeners(sandbox, undefined, { reportException: (error) => { throw error; } });
registerPromiseRealm(ctx, sandbox);
const dispatchGlobal = sandbox["dispatchEvent"] as (event: object) => boolean;

const RealmTypeError = vm.runInContext("TypeError", ctx) as typeof TypeError;
const RealmPromise = vm.runInContext("Promise", ctx) as PromiseConstructor;
const RealmPixelArray = vm.runInContext("Uint8ClampedArray", ctx) as Uint8ClampedArrayConstructor;
sandbox["ImageData"] = makeImageDataConstructor(() => RealmPixelArray, message => new RealmTypeError(message));
const bitmapApi = createImageBitmapApi(() => RealmPromise, undefined, message => new RealmTypeError(message));
sandbox["ImageBitmap"] = bitmapApi.ImageBitmap;
sandbox["createImageBitmap"] = bitmapApi.createImageBitmap;
installMessageChannel(sandbox, task => setImmediate(task), false);
bindMessageRealm(sandbox, ctx);
Object.assign(sandbox, { DOMException });

async function dispatchEvent(ev: ExtendableEventShim): Promise<void> {
  dispatchGlobal(ev);
  await ev.settle();
}

parentPort?.on("message", (msg: { type: string; id?: number; event?: string; request?: SerializedRequest; data?: unknown; clientId?: string; tag?: string; lastChance?: boolean; ok?: boolean; response?: SerializedResponse; error?: string }) => {
  if (msg.type === "dispatch" && msg.id !== undefined) {
    const id = msg.id;
    const run = async (): Promise<void> => {
      const name = msg.event ?? "";
      if (name === "fetch") {
        const ev = new FetchEventShim(msg.request ?? { url: "", method: "GET", headers: {} });
        await dispatchEvent(ev);
        let response: SerializedResponse | null = null;
        if (ev.responded !== null) {
          // Non-Response respondWith is a spec error → treat as unhandled
          // (falls through to the wire) rather than synthesizing garbage.
          const r = await ev.responded.catch(() => null);
          if (r instanceof ResponseShim) response = r.toWire();
        }
        parentPort?.postMessage({ type: "result", id, response });
      } else if (name === "message") {
        await dispatchEvent(new MessageEventShim({ data: msg.data, ...(msg.clientId !== undefined ? { clientId: msg.clientId } : {}) }));
        parentPort?.postMessage({ type: "result", id });
      } else if (name === "push") {
        await dispatchEvent(new PushEventShim(msg.data ?? null));
        parentPort?.postMessage({ type: "result", id });
      } else if (name === "sync") {
        await dispatchEvent(new SyncEventShim(msg.tag ?? "", msg.lastChance === true));
        parentPort?.postMessage({ type: "result", id });
      } else {
        await dispatchEvent(new ExtendableEventShim(name));
        parentPort?.postMessage({ type: "result", id });
      }
    };
    run().catch((err: unknown) => {
      parentPort?.postMessage({ type: "result", id, error: String(err) });
    });
    return;
  }
  if (msg.type === "swFetchResult" && msg.id !== undefined) {
    const pending = swFetchPending.get(msg.id);
    if (pending === undefined) return;
    swFetchPending.delete(msg.id);
    if (msg.ok === true && msg.response !== undefined) pending.resolve(msg.response);
    else pending.reject(new RealmTypeError(msg.error ?? "Service worker fetch failed"));
  }
});

// Top-level evaluation — listeners register synchronously; `evaluated` tells
// the parent the realm is ready to receive event dispatches.
vm.runInContext(data.source, ctx, { filename: data.url });
parentPort?.postMessage({ type: "evaluated" });
