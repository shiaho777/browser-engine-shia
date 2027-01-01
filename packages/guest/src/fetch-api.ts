/**
 * Guest Fetch API primitives (Fetch §5, RFC 0019): spec-shaped `Headers`,
 * `Request`, `Response`, and a minimal `ReadableStream` — constructed per
 * document (the classes capture the document base URL for `Request`'s
 * URL resolution, matching the realm binding of real implementations).
 *
 * These REPLACE the injected host-undici classes on the guest global: the
 * responses `fetch()` returns are real `Response` instances (`instanceof`,
 * `clone()`, `bodyUsed`, `body` stream) instead of structural look-alikes.
 *
 * `makeFetchApi(baseUrl)` returns the classes plus {@link makeGuestFetch} —
 * the shared `(input, init)` normaliser used by every script runner, which
 * delegates the actual transport to an injected {@link FetchCore}. That
 * keeps request semantics (Request input, init merging, body extraction,
 * forbidden methods, abort) in ONE place; cores differ only in transport:
 * the real NetworkStack, the harness byte loader, or the in-memory
 * `resources` map.
 */

import { makeBlobClass } from "./blob.js";
import { DOMException } from "./abort.js";
import { coerceGuestString } from "./coerce.js";
import { NetworkCertificateError } from "./certificate-error.js";

// ---------------------------------------------------------------------------
// Headers
// ---------------------------------------------------------------------------

export type HeadersInit =
  | ReadonlyArray<readonly [string, string]>
  | Readonly<Record<string, string>>
  | {
      readonly entries?: () => Iterable<[string, string]>;
      readonly get?: (n: unknown) => string | null;
      readonly has?: (n: unknown) => boolean;
      readonly forEach?: (fn: (v: string, k: string) => void) => void;
    }
  | null
  | undefined;

export interface GuestHeaders {
  append(name: unknown, value: unknown): void;
  delete(name: unknown): void;
  get(name: unknown): string | null;
  getSet(name: unknown): string[];
  getSetCookie(): string[];
  has(name: unknown): boolean;
  set(name: unknown, value: unknown): void;
  entries(): IterableIterator<[string, string]>;
  keys(): IterableIterator<string>;
  values(): IterableIterator<string>;
  forEach(fn: (value: string, key: string, parent: GuestHeaders) => void, thisArg?: unknown): void;
  [Symbol.iterator](): IterableIterator<[string, string]>;
  /** Internal: snapshot as a plain name→value map (names lowercased). */
  toJSON(): Record<string, string>;
}

/** Error constructors bound to a realm — swapped per vm context so guest
 * `e instanceof TypeError`/`DOMException` checks hold for errors the API
 * throws (host-constructed errors fail cross-realm instanceof). */
export interface RealmErrors {
  TypeError: new (message?: string) => Error;
  RangeError: new (message?: string) => Error;
  DOMException: new (message: string, name: string) => Error;
}

export const HOST_REALM_ERRORS: RealmErrors = { TypeError, RangeError, DOMException };

/** Opaque (and other filtered) response headers are immutable. */
const immutableHeaders = new WeakMap<object, true>();

function lockHeaders(headers: object): void {
  immutableHeaders.set(headers, true);
}

function headersLocked(headers: object): boolean {
  return immutableHeaders.get(headers) === true;
}

export function makeHeaders(init?: HeadersInit, errs: RealmErrors = HOST_REALM_ERRORS): GuestHeaders {
  const entries: [string, string][] = [];
  const find = (name: string): number[] => {
    const idx: number[] = [];
    for (let i = 0; i < entries.length; i += 1) if (entries[i]![0] === name) idx.push(i);
    return idx;
  };
  const api: GuestHeaders = {
    append(name: unknown, value: unknown): void {
      entries.push([coerceGuestString(name).toLowerCase(), coerceGuestString(value).trim()]);
    },
    delete(name: unknown): void {
      const key = coerceGuestString(name).toLowerCase();
      for (const i of find(key).reverse()) entries.splice(i, 1);
    },
    get(name: unknown): string | null {
      const idx = find(coerceGuestString(name).toLowerCase());
      if (idx.length === 0) return null;
      return idx.map((i) => entries[i]![1]).join(", ");
    },
    getSet(name: unknown): string[] {
      return find(coerceGuestString(name).toLowerCase()).map((i) => entries[i]![1]);
    },
    getSetCookie(): string[] {
      return api.getSet("set-cookie");
    },
    has(name: unknown): boolean {
      return find(coerceGuestString(name).toLowerCase()).length > 0;
    },
    set(name: unknown, value: unknown): void {
      const key = coerceGuestString(name).toLowerCase();
      for (const i of find(key).reverse()) entries.splice(i, 1);
      entries.push([key, coerceGuestString(value)]);
    },
    *entries(): IterableIterator<[string, string]> {
      yield* entries.map(([k, v]) => [k, v] as [string, string]);
    },
    *keys(): IterableIterator<string> {
      yield* entries.map(([k]) => k);
    },
    *values(): IterableIterator<string> {
      yield* entries.map(([, v]) => v);
    },
    forEach(fn: (value: string, key: string, parent: GuestHeaders) => void, thisArg?: unknown): void {
      for (const [k, v] of entries) fn.call(thisArg, v, k, api);
    },
    *[Symbol.iterator](): IterableIterator<[string, string]> {
      yield* api.entries();
    },
    toJSON(): Record<string, string> {
      const out = Object.create(null) as Record<string, string>;
      for (const [k] of entries) if (!(k in out)) out[k] = api.get(k)!;
      return out;
    },
  };
  if (init === undefined || init === null) return api;
  // Tuple sequence first — an Array init is ALWAYS a sequence-of-pairs
  // (a plain object with numeric keys is not a Headers init shape anyway).
  if (Array.isArray(init)) {
    for (const pair of init as readonly [string, string][]) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new errs.TypeError("Headers init: each entry must be a [name, value] pair");
      }
      api.append(pair[0], pair[1]);
    }
    return api;
  }
  const obj = init as {
    entries?: () => Iterable<[string, string]>;
    forEach?: (fn: (v: string, k: string) => void) => void;
    [Symbol.iterator]?: () => Iterator<[string, string]>;
  };
  if (typeof obj.entries === "function") {
    for (const [k, v] of obj.entries()) api.append(k, v);
  } else if (typeof obj[Symbol.iterator] === "function") {
    for (const pair of init as Iterable<[string, string]>) {
      if (Array.isArray(pair) && pair.length === 2) api.append(pair[0], pair[1]);
    }
  } else if (typeof obj.forEach === "function") {
    obj.forEach((v, k) => api.append(k, v));
  } else if (typeof init === "object") {
    for (const [k, v] of Object.entries(init as Record<string, unknown>)) api.append(k, String(v));
  }
  return api;
}

// ---------------------------------------------------------------------------
// ReadableStream — byte pull-queue (RFC 0040). Default readers yield the
// producer's chunks; BYOB readers fill a caller-supplied view from the same
// queue; pipeTo/pipeThrough move those bytes into a WritableStream.
// ---------------------------------------------------------------------------

export interface GuestStreamReader {
  read(view?: Uint8Array): Promise<{ value: Uint8Array | undefined; done: boolean }>;
  cancel(reason?: unknown): Promise<void>;
  releaseLock(): void;
  readonly closed: Promise<void>;
}

export interface GuestReadableStream {
  readonly locked: boolean;
  cancel(reason?: unknown): Promise<void>;
  getReader(options?: { mode?: unknown }): GuestStreamReader;
  pipeTo(dest: unknown, options?: unknown): Promise<void>;
  pipeThrough(transform: unknown, options?: unknown): GuestReadableStream;
  [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array>;
}

export interface GuestWritableStream {
  readonly locked: boolean;
  abort(reason?: unknown): Promise<void>;
  close(): Promise<void>;
  getWriter(): GuestStreamWriter;
}

export interface GuestStreamWriter {
  readonly closed: Promise<void>;
  readonly ready: Promise<void>;
  readonly desiredSize: number | null;
  write(chunk: unknown): Promise<void>;
  close(): Promise<void>;
  abort(reason?: unknown): Promise<void>;
  releaseLock(): void;
}

interface AbortLike {
  aborted?: boolean;
  reason?: unknown;
  addEventListener?(type: string, fn: () => void): void;
  removeEventListener?(type: string, fn: () => void): void;
}

interface ByteQueue {
  chunks: Uint8Array[];
  done: boolean;
  failure: unknown;
  locked: boolean;
  waiters: Array<() => void>;
}

function wakeQueue(q: ByteQueue): void {
  const pending = q.waiters.splice(0);
  for (const w of pending) w();
}

function waitQueue(q: ByteQueue): Promise<void> {
  return new Promise((resolve) => q.waiters.push(resolve));
}

function failureError(failure: unknown): Error {
  return failure instanceof Error
    ? failure
    : new Error(failure === null ? "stream error" : JSON.stringify(failure));
}

/** Drop one producer chunk, including a zero-length chunk (buffered empty bodies). */
function shiftChunk(q: ByteQueue): Uint8Array | undefined {
  return q.chunks.shift();
}

/** Copy up to `view.byteLength` queued bytes into `view`. Returns the count. */
function pullInto(q: ByteQueue, view: Uint8Array): number {
  let off = 0;
  while (off < view.byteLength && q.chunks.length > 0) {
    const head = q.chunks[0]!;
    if (head.byteLength === 0) {
      q.chunks.shift();
      continue;
    }
    const take = Math.min(head.byteLength, view.byteLength - off);
    view.set(head.subarray(0, take), off);
    off += take;
    if (take === head.byteLength) q.chunks.shift();
    else q.chunks[0] = head.subarray(take);
  }
  return off;
}

function byobView(view: unknown): Uint8Array {
  if (!ArrayBuffer.isView(view)) throw new TypeError("BYOB read requires an ArrayBuffer view");
  const v = view as ArrayBufferView;
  if (v.byteLength === 0) throw new TypeError("BYOB read view must be non-empty");
  return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
}

function readerClosed(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  let resolve: () => void = () => {};
  let reject: (e: unknown) => void = () => {};
  const promise = new Promise<void>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  void promise.catch(() => undefined);
  return { promise, resolve, reject };
}

function lockQueue(q: ByteQueue): void {
  if (q.locked) throw new TypeError("ReadableStream is locked");
  q.locked = true;
}

function defaultReader(q: ByteQueue, cancel: (reason?: unknown) => Promise<void>): GuestStreamReader {
  lockQueue(q);
  const closed = readerClosed();
  let released = false;
  return {
    async read(): Promise<{ value: Uint8Array | undefined; done: boolean }> {
      if (released) throw new TypeError("Reader is released");
      for (;;) {
        if (q.failure !== undefined) {
          const err = failureError(q.failure);
          closed.reject(err);
          throw err;
        }
        const next = shiftChunk(q);
        if (next !== undefined) return { value: next, done: false };
        if (q.done) {
          closed.resolve();
          return { value: undefined, done: true };
        }
        await waitQueue(q);
      }
    },
    cancel,
    releaseLock(): void {
      released = true;
      q.locked = false;
    },
    get closed(): Promise<void> {
      return closed.promise;
    },
  };
}

function byobReader(q: ByteQueue, cancel: (reason?: unknown) => Promise<void>): GuestStreamReader {
  lockQueue(q);
  const closed = readerClosed();
  let released = false;
  return {
    async read(view?: Uint8Array): Promise<{ value: Uint8Array | undefined; done: boolean }> {
      if (released) throw new TypeError("Reader is released");
      const target = byobView(view);
      for (;;) {
        if (q.failure !== undefined) {
          const err = failureError(q.failure);
          closed.reject(err);
          throw err;
        }
        const n = pullInto(q, target);
        if (n > 0) {
          return { value: new Uint8Array(target.buffer, target.byteOffset, n), done: false };
        }
        if (q.done) {
          closed.resolve();
          return { value: undefined, done: true };
        }
        await waitQueue(q);
      }
    },
    cancel,
    releaseLock(): void {
      released = true;
      q.locked = false;
    },
    get closed(): Promise<void> {
      return closed.promise;
    },
  };
}

function readerFor(q: ByteQueue, cancel: (reason?: unknown) => Promise<void>, options?: { mode?: unknown }): GuestStreamReader {
  const mode = options === undefined || options === null ? undefined : options.mode;
  if (mode === undefined || mode === "default") return defaultReader(q, cancel);
  if (mode === "byob") return byobReader(q, cancel);
  throw new TypeError(`ReadableStream reader mode '${String(mode)}' is not supported`);
}

function bytesOfChunk(chunk: unknown): Uint8Array {
  if (typeof chunk === "string") return new TextEncoder().encode(chunk);
  if (chunk instanceof ArrayBuffer) return new Uint8Array(chunk);
  if (ArrayBuffer.isView(chunk)) {
    const v = chunk as ArrayBufferView;
    return new Uint8Array(v.buffer, v.byteOffset, v.byteLength);
  }
  throw new TypeError("ReadableStream chunk must be bytes or a string");
}

interface WritableState {
  locked: boolean;
  state: "writable" | "closed" | "errored";
  sink: {
    write?: (chunk: unknown) => unknown;
    close?: () => unknown;
    abort?: (reason: unknown) => unknown;
  };
  resolveClosed: () => void;
  rejectClosed: (e: unknown) => void;
}

function writableClosed(): { promise: Promise<void>; resolve: () => void; reject: (e: unknown) => void } {
  return readerClosed();
}

async function writeChunk(st: WritableState, chunk: unknown): Promise<void> {
  if (st.state !== "writable") throw new TypeError("WritableStream is closed");
  try {
    await st.sink.write?.(chunk);
  } catch (e) {
    st.state = "errored";
    st.rejectClosed(e);
    throw e;
  }
}

async function closeWritable(st: WritableState): Promise<void> {
  if (st.state !== "writable") throw new TypeError("WritableStream is closed");
  st.state = "closed";
  try {
    await st.sink.close?.();
  } catch (e) {
    st.state = "errored";
    st.rejectClosed(e);
    throw e;
  }
  st.locked = false;
  st.resolveClosed();
}

async function abortWritable(st: WritableState, reason: unknown): Promise<void> {
  if (st.state === "closed") throw new TypeError("WritableStream is closed");
  if (st.state === "errored") return;
  st.state = "errored";
  st.locked = false;
  try {
    await st.sink.abort?.(reason);
  } catch (e) {
    st.rejectClosed(e);
    throw e;
  }
  st.rejectClosed(reason instanceof Error ? reason : new Error(String(reason ?? "aborted")));
}

/** A WritableStream sink. `write` is awaited, so pipeTo observes backpressure. */
export function makeWritableStream(sink?: {
  write?: (chunk: unknown) => unknown;
  close?: () => unknown;
  abort?: (reason: unknown) => unknown;
}): GuestWritableStream {
  const closed = writableClosed();
  const st: WritableState = {
    locked: false,
    state: "writable",
    sink: sink ?? {},
    resolveClosed: closed.resolve,
    rejectClosed: closed.reject,
  };
  const writer: GuestStreamWriter = {
    get closed(): Promise<void> {
      return closed.promise;
    },
    get ready(): Promise<void> {
      return Promise.resolve();
    },
    get desiredSize(): number | null {
      return st.state === "writable" ? 1 : null;
    },
    write: (chunk) => writeChunk(st, chunk),
    close: () => closeWritable(st),
    abort: (reason) => abortWritable(st, reason),
    releaseLock(): void {
      st.locked = false;
    },
  };
  return {
    get locked(): boolean {
      return st.locked;
    },
    abort: (reason) => abortWritable(st, reason),
    close: () => closeWritable(st),
    getWriter(): GuestStreamWriter {
      if (st.locked) throw new TypeError("WritableStream is locked");
      st.locked = true;
      return writer;
    },
  };
}

function abortReason(signal: AbortLike): unknown {
  if (signal.reason !== undefined) return signal.reason;
  return new DOMException("The operation was aborted.", "AbortError");
}

function isAborted(signal: AbortLike | undefined): boolean {
  return signal !== undefined && signal.aborted === true;
}

function readOrAbort(reader: GuestStreamReader, signal: AbortLike | undefined): Promise<{ value: Uint8Array | undefined; done: boolean }> {
  const readP = reader.read();
  void readP.catch(() => undefined);
  if (signal === undefined) return readP;
  if (signal.aborted === true) return Promise.reject(abortReason(signal));
  return new Promise((resolve, reject) => {
    let settled = false;
    const onAbort = (): void => {
      if (settled) return;
      settled = true;
      reject(abortReason(signal));
    };
    signal.addEventListener?.("abort", onAbort);
    readP.then(
      (value) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener?.("abort", onAbort);
        resolve(value);
      },
      (e: unknown) => {
        if (settled) return;
        settled = true;
        signal.removeEventListener?.("abort", onAbort);
        reject(e);
      },
    );
  });
}

/** Streams `pipeTo`: pull chunks and write them. One buffer submission is not faked into extra progress. */
export function pipeReadableTo(stream: GuestReadableStream, dest: unknown, options?: unknown): Promise<void> {
  const opts = (typeof options === "object" && options !== null ? options : {}) as {
    preventClose?: boolean;
    preventAbort?: boolean;
    preventCancel?: boolean;
    signal?: AbortLike;
  };
  const writable = dest as Partial<GuestWritableStream> | null;
  if (writable === null || typeof writable !== "object" || typeof writable.getWriter !== "function") {
    return Promise.reject(new TypeError("pipeTo requires a WritableStream"));
  }
  if (stream.locked) return Promise.reject(new TypeError("ReadableStream is locked"));
  if (writable.locked === true) return Promise.reject(new TypeError("WritableStream is locked"));
  let reader: GuestStreamReader;
  try {
    reader = stream.getReader();
  } catch (e) {
    return Promise.reject(e instanceof Error ? e : new TypeError(String(e)));
  }
  let writer: GuestStreamWriter;
  try {
    writer = writable.getWriter();
  } catch (e) {
    reader.releaseLock();
    return Promise.reject(e instanceof Error ? e : new TypeError(String(e)));
  }
  const signal = opts.signal;
  return (async (): Promise<void> => {
    try {
      if (isAborted(signal)) throw abortReason(signal!);
      for (;;) {
        let next: { value: Uint8Array | undefined; done: boolean };
        try {
          next = await readOrAbort(reader, signal);
        } catch (e) {
          if (isAborted(signal) || (e instanceof DOMException && e.name === "AbortError")) {
            const reason = isAborted(signal) ? abortReason(signal!) : e;
            if (opts.preventCancel !== true) await reader.cancel(reason).catch(() => undefined);
            if (opts.preventAbort !== true) await writer.abort(reason).catch(() => undefined);
            throw reason;
          }
          if (opts.preventAbort !== true) await writer.abort(e).catch(() => undefined);
          throw e;
        }
        if (next.done) {
          if (opts.preventClose !== true) await writer.close();
          return;
        }
        try {
          await writer.write(next.value);
        } catch (e) {
          if (opts.preventCancel !== true) await reader.cancel(e).catch(() => undefined);
          throw e;
        }
        if (isAborted(signal)) {
          const reason = abortReason(signal!);
          if (opts.preventCancel !== true) await reader.cancel(reason).catch(() => undefined);
          if (opts.preventAbort !== true) await writer.abort(reason).catch(() => undefined);
          throw reason;
        }
      }
    } finally {
      reader.releaseLock();
      writer.releaseLock();
    }
  })();
}

/** Streams `pipeThrough`: start piping into `transform.writable` and return its readable. */
export function pipeReadableThrough(stream: GuestReadableStream, transform: unknown, options?: unknown): GuestReadableStream {
  if (stream.locked) throw new TypeError("ReadableStream is locked");
  const pair = transform as { readable?: GuestReadableStream; writable?: unknown } | null;
  if (pair === null || typeof pair !== "object" || pair.readable === undefined || pair.writable === undefined) {
    throw new TypeError("pipeThrough requires a readable and a writable");
  }
  const writable = pair.writable as { locked?: boolean; getWriter?: unknown };
  if (writable.locked === true) throw new TypeError("WritableStream is locked");
  // The pipe promise is marked handled (Streams pipeThrough step 5). Errors
  // surface on the transform's readable via its sink.
  void pipeReadableTo(stream, pair.writable, options).catch(() => undefined);
  return pair.readable;
}

function attachPipe(stream: GuestReadableStream): void {
  stream.pipeTo = (dest, options) => pipeReadableTo(stream, dest, options);
  stream.pipeThrough = (transform, options) => pipeReadableThrough(stream, transform, options);
}

/**
 * A push-backed live stream — chunks arrive AS the transport yields them
 * (RFC 0040). `push`/`close`/`error` are the producer's handle; readers block
 * on a pending `read()` until the next chunk lands.
 */
export interface ChannelStream extends GuestReadableStream {
  push(chunk: Uint8Array): void;
  close(): void;
  error(e: unknown): void;
  /** True once closed/cancelled/errored — producers should stop feeding. */
  readonly closed: boolean;
  /** Register a callback fired when a consumer cancels the stream. */
  onCancel(cb: () => void): void;
}

function streamFromQueue(q: ByteQueue, cancel: (reason?: unknown) => Promise<void>): GuestReadableStream {
  const stream = {
    get locked(): boolean {
      return q.locked;
    },
    cancel,
    getReader(options?: { mode?: unknown }): GuestStreamReader {
      return readerFor(q, (reason) => stream.cancel(reason), options);
    },
    async *[Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> {
      const reader = stream.getReader();
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return;
          if (value !== undefined) yield value;
        }
      } finally {
        reader.releaseLock();
      }
    },
  } as GuestReadableStream;
  attachPipe(stream);
  return stream;
}

export function makeChannelStream(): ChannelStream {
  const q: ByteQueue = { chunks: [], done: false, failure: undefined, locked: false, waiters: [] };
  const hooks: Array<() => void> = [];
  const stream = streamFromQueue(q, () => {
    const wasDone = q.done;
    q.done = true;
    q.chunks.length = 0;
    wakeQueue(q);
    if (!wasDone) for (const cb of hooks.splice(0)) cb();
    return Promise.resolve();
  }) as ChannelStream;
  stream.push = (chunk: Uint8Array): void => {
    if (q.done) return;
    q.chunks.push(chunk);
    wakeQueue(q);
  };
  stream.close = (): void => {
    q.done = true;
    wakeQueue(q);
  };
  stream.error = (e: unknown): void => {
    q.failure = e;
    q.done = true;
    q.chunks.length = 0;
    wakeQueue(q);
  };
  Object.defineProperty(stream, "closed", { get: () => q.done });
  stream.onCancel = (cb: () => void): void => {
    if (q.done) cb();
    else hooks.push(cb);
  };
  return stream;
}

/**
 * RFC 0040: tee a live body source into two independent branches. Each
 * source chunk is fanned into both channels as it lands — consumers read at
 * their own pace (channels buffer). Cancellation of BOTH branches cancels
 * the source; one branch cancelling keeps the other alive.
 */
export function teeStream(src: GuestReadableStream): [GuestReadableStream, GuestReadableStream] {
  const a = makeChannelStream();
  const b = makeChannelStream();
  let cancelled = false;
  const pump = (async () => {
    try {
      for await (const chunk of src) {
        if (cancelled) break;
        a.push(chunk);
        b.push(chunk);
      }
      a.close();
      b.close();
    } catch (e) {
      a.error(e);
      b.error(e);
    }
  })();
  void pump.catch(() => undefined);
  // If BOTH branches are cancelled the wire pull stops — one branch
  // cancelling alone keeps the other alive (spec tee semantics).
  const wrapCancel = (branch: ChannelStream, other: ChannelStream): void => {
    const orig = branch.cancel.bind(branch);
    branch.cancel = (reason?: unknown): Promise<void> => {
      void orig(reason);
      (branch as { __cancelled?: boolean }).__cancelled = true;
      if ((other as { __cancelled?: boolean }).__cancelled === true) {
        cancelled = true;
        void src.cancel(reason);
      }
      return Promise.resolve();
    };
  };
  wrapCancel(a, b);
  wrapCancel(b, a);
  return [a, b];
}

/** Drain any pull source (guest stream or a web ReadableStream) into bytes. */
export async function drainStream(
  src: { getReader(): { read(): Promise<{ value: unknown; done: boolean }> } },
): Promise<Uint8Array> {
  const reader = src.getReader();
  const parts: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value === undefined) continue;
    const chunk =
      value instanceof Uint8Array
        ? value
        : new Uint8Array(value as ArrayBufferLike);
    parts.push(chunk);
    total += chunk.byteLength;
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

export function makeBufferedStream(chunks: readonly Uint8Array[]): GuestReadableStream {
  // The body is already complete: queued bytes are readable, then the stream
  // ends. `done` starts true so an empty queue does not wait for a producer.
  const q: ByteQueue = {
    chunks: [...chunks],
    done: true,
    failure: undefined,
    locked: false,
    waiters: [],
  };
  return streamFromQueue(q, () => {
    q.done = true;
    q.chunks.length = 0;
    wakeQueue(q);
    return Promise.resolve();
  });
}

// ---------------------------------------------------------------------------
// Body helpers
// ---------------------------------------------------------------------------

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Convert a platform body type to bytes synchronously; null when absent. */
/** True for guest `ReadableStream` impls AND host/undici/web-streams bodies. */
function isReadableStreamLike(body: unknown): boolean {
  return (
    body !== null &&
    typeof body === "object" &&
    typeof (body as { getReader?: unknown }).getReader === "function"
  );
}

function isFormDataBody(body: unknown): body is {
  entries: () => IterableIterator<[string, unknown]>;
  getBoundary?: () => string;
} {
  if (body === null || typeof body !== "object") return false;
  const rec = body as { constructor?: { name?: string }; entries?: unknown; getBoundary?: unknown };
  if (typeof rec.entries !== "function") return false;
  return rec.constructor?.name === "FormData" || typeof rec.getBoundary === "function";
}

function quoteDisposition(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
}

function filePartBytes(value: unknown): { data: Uint8Array; name: string; type: string } | null {
  if (value === null || typeof value !== "object") return null;
  const rec = value as { bytes?: () => Uint8Array; name?: unknown; type?: unknown; size?: unknown };
  if (typeof rec.bytes !== "function") return null;
  const data = rec.bytes();
  if (!(data instanceof Uint8Array)) return null;
  const name = typeof rec.name === "string" && rec.name !== "" ? rec.name : "blob";
  const type = typeof rec.type === "string" && rec.type !== "" ? rec.type : "application/octet-stream";
  return { data, name, type };
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((n, c) => n + c.byteLength, 0);
  const out = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    out.set(chunk, at);
    at += chunk.byteLength;
  }
  return out;
}

function indexOfBytes(hay: Uint8Array, needle: Uint8Array, from: number): number {
  if (needle.length === 0) return from;
  outer: for (let i = Math.max(0, from); i + needle.length <= hay.length; i += 1) {
    for (let j = 0; j < needle.length; j += 1) {
      if (hay[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function headerValue(headers: string, name: string): string | null {
  for (const line of headers.split("\r\n")) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() !== name) continue;
    return line.slice(colon + 1).trim();
  }
  return null;
}

function dispositionParam(header: string, key: string): string | null {
  const re = new RegExp(`(?:^|;)\\s*${key}\\s*=\\s*(?:"((?:\\\\.|[^"])*)"|([^;\\s]*))`, "i");
  const match = re.exec(header);
  if (match === null) return null;
  return (match[1] ?? match[2] ?? "").replace(/\\(.)/g, "$1");
}

export function multipartBoundary(contentType: string): string | null {
  const match = /boundary\s*=\s*(?:"([^"]+)"|([^;\s]+))/i.exec(contentType);
  if (match === null) return null;
  const value = (match[1] ?? match[2] ?? "").trim();
  return value === "" ? null : value;
}

/** Split a `multipart/form-data` body into parts. Binary file bodies stay bytes. */
export function parseMultipartFormData(
  bytes: Uint8Array,
  boundary: string,
): { name: string; filename?: string; type: string; body: Uint8Array }[] {
  const delim = encoder.encode(`--${boundary}`);
  const out: { name: string; filename?: string; type: string; body: Uint8Array }[] = [];
  let at = indexOfBytes(bytes, delim, 0);
  while (at >= 0) {
    at += delim.length;
    if (bytes[at] === 0x2d && bytes[at + 1] === 0x2d) break;
    if (bytes[at] === 0x0d && bytes[at + 1] === 0x0a) at += 2;
    const headerEnd = indexOfBytes(bytes, encoder.encode("\r\n\r\n"), at);
    if (headerEnd < 0) break;
    const headers = decoder.decode(bytes.subarray(at, headerEnd));
    const bodyStart = headerEnd + 4;
    const next = indexOfBytes(bytes, delim, bodyStart);
    if (next < 0) break;
    let bodyEnd = next;
    if (bodyEnd >= 2 && bytes[bodyEnd - 2] === 0x0d && bytes[bodyEnd - 1] === 0x0a) bodyEnd -= 2;
    const disposition = headerValue(headers, "content-disposition") ?? "";
    const name = dispositionParam(disposition, "name");
    if (name !== null) {
      const filename = dispositionParam(disposition, "filename");
      const part: { name: string; filename?: string; type: string; body: Uint8Array } = {
        name,
        type: headerValue(headers, "content-type") ?? "",
        body: bytes.slice(bodyStart, bodyEnd),
      };
      if (filename !== null) part.filename = filename;
      out.push(part);
    }
    at = next;
  }
  return out;
}

function formDataFromMultipart(bytes: Uint8Array, boundary: string): FormData {
  const fd = new FormData();
  for (const part of parseMultipartFormData(bytes, boundary)) {
    if (part.filename !== undefined) {
      const file = new File([part.body], part.filename, {
        type: part.type === "" ? "application/octet-stream" : part.type,
      });
      fd.append(part.name, file);
    } else {
      fd.append(part.name, decoder.decode(part.body));
    }
  }
  return fd;
}

/** Encode FormData as `multipart/form-data` bytes (text fields and file parts). */
export function encodeFormData(body: {
  entries: () => IterableIterator<[string, unknown]>;
  getBoundary?: () => string;
}, boundary?: string): Uint8Array {
  const line = boundary ?? (typeof body.getBoundary === "function" ? body.getBoundary() : "----guestboundary9f2e1a");
  const chunks: Uint8Array[] = [];
  const push = (text: string): void => {
    chunks.push(encoder.encode(text));
  };
  for (const [name, value] of body.entries()) {
    const file = filePartBytes(value);
    if (file !== null) {
      push(
        `--${line}\r\nContent-Disposition: form-data; name="${quoteDisposition(String(name))}"; filename="${quoteDisposition(file.name)}"\r\nContent-Type: ${file.type}\r\n\r\n`,
      );
      chunks.push(file.data);
      push("\r\n");
    } else {
      push(
        `--${line}\r\nContent-Disposition: form-data; name="${quoteDisposition(String(name))}"\r\n\r\n${String(value)}\r\n`,
      );
    }
  }
  push(`--${line}--\r\n`);
  return concatBytes(chunks);
}

/** ArrayBuffer across a vm realm fails `instanceof` but keeps this brand. */
function isArrayBufferLike(body: unknown): body is ArrayBuffer {
  if (body instanceof ArrayBuffer) return true;
  const tag = Object.prototype.toString.call(body);
  return tag === "[object ArrayBuffer]" || tag === "[object SharedArrayBuffer]";
}

/**
 * Bytes a request body will put on the wire. `null` means there is no body
 * (not a zero-length one). Blob/File use their eager `bytes()`; a view is
 * copied so a later mutation does not change the transmitted payload.
 */
export function bodyToBytes(body: unknown): Uint8Array | null {
  if (body === undefined || body === null) return null;
  if (typeof body === "string") return encoder.encode(body);
  if (body instanceof Uint8Array) return body;
  if (isArrayBufferLike(body)) return new Uint8Array(body);
  if (ArrayBuffer.isView(body)) {
    return new Uint8Array(body.buffer.slice(body.byteOffset, body.byteOffset + body.byteLength));
  }
  if (body instanceof URLSearchParams) return encoder.encode(body.toString());
  if (isFormDataBody(body)) return encodeFormData(body);
  if (typeof body === "object") {
    const blob = body as { bytes?: () => Uint8Array };
    if (typeof blob.bytes === "function") {
      const data = blob.bytes();
      if (data instanceof Uint8Array) return data;
    }
  }
  return null;
}

/** The content-type a body form implies (null = leave to the caller). */
export function impliedBodyContentType(body: unknown): string | null {
  if (typeof body === "string") return "text/plain;charset=UTF-8";
  if (body instanceof URLSearchParams) return "application/x-www-form-urlencoded;charset=UTF-8";
  if (isFormDataBody(body)) {
    const boundary = typeof body.getBoundary === "function" ? body.getBoundary() : "----guestboundary9f2e1a";
    return `multipart/form-data; boundary=${boundary}`;
  }
  const blob = body as { type?: unknown };
  if (body !== null && typeof body === "object" && typeof blob.type === "string" && blob.type !== "") {
    return blob.type;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Normalized request + transport core
// ---------------------------------------------------------------------------

const REQUEST_MODES: ReadonlySet<string> = new Set(["cors", "no-cors", "same-origin", "navigate"]);
const REDIRECT_MODES: ReadonlySet<string> = new Set(["follow", "error", "manual"]);
const CACHE_MODES: ReadonlySet<string> = new Set([
  "default", "no-store", "reload", "no-cache", "force-cache", "only-if-cached",
]);

/** A normalized request — the single shape every transport core accepts. */
export interface NormalizedRequest {
  readonly url: string;
  readonly method: string;
  /** Plain lowercased-name map for transport (network stack shape). */
  readonly headers: Record<string, string>;
  /** The guest Headers instance (enumerable — XHR needs the full list). */
  readonly headersList: GuestHeaders;
  readonly body: Uint8Array | undefined;
  readonly mode: string;
  readonly credentials: string;
  readonly redirect: string;
  /** Fetch cache mode (`default`, `no-store`, `reload`, `no-cache`, `force-cache`, `only-if-cached`). */
  readonly cache: string;
  /** SRI metadata (`sha256-…`). Empty ⇒ no check. */
  readonly integrity: string;
  readonly referrer: string;
  readonly referrerPolicy: string;
  readonly signal: unknown;
}

/** The transport-level result a core produces. `body` carries the buffered
 * payload for buffered transports; RFC 0040's `bodyStream` carries a live
 * body arriving off the wire (guest `res.body` reads chunks as they land). */
export interface RawFetchResult {
  readonly status: number;
  readonly statusText?: string;
  /** The FINAL url — last hop under redirects (drives responseURL). */
  readonly url: string;
  readonly headers: Record<string, string> | Iterable<readonly [string, string]> | GuestHeaders;
  readonly body: Uint8Array;
  /**
   * RFC 0040: when present, the body is a LIVE chunk stream arriving off the
   * wire — `body` is empty and the Response's `body`/`text()`/`json()` drain
   * it. Absent ⇒ `body` is the whole buffered payload.
   */
  readonly bodyStream?: GuestReadableStream;
  readonly redirected?: boolean;
  readonly type?: string;
}

/** Transport injection: normalized request → buffered raw response. Reject
 * to model a network failure (spec: fetch REJECTS on transport error). */
export type FetchCore = (request: NormalizedRequest) => Promise<RawFetchResult>;

function matchesFetchOrigin(left: string, right: string): boolean {
  if (right === "") return true;
  const a = new URL(left);
  const b = new URL(right, a);
  if (a.origin !== "null") return a.origin === b.origin;
  return a.host !== "" && a.protocol === b.protocol && a.host === b.host;
}

/** Common header names probed when a structural response can't enumerate. */
const PROBED_HEADER_NAMES = [
  "content-type",
  "content-length",
  "etag",
  "last-modified",
  "cache-control",
  "expires",
  "date",
  "server",
  "location",
  "set-cookie",
];

/** Probe a get/has-only header facade for the names consumers actually read. */
export function probeHeaders(
  h: { get(name: unknown): string | null },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of PROBED_HEADER_NAMES) {
    const v = h.get(name);
    if (v !== null) out[name] = v;
  }
  return out;
}

/**
 * Adapt a structural "response-like" object (the GuestBrowserFetch shape and
 * hand-rolled stubs) to {@link RawFetchResult}: headers are enumerated via
 * `entries()`/`forEach()`/`[Symbol.iterator]` when the object can, else
 * probed via {@link PROBED_HEADER_NAMES}; the body comes from
 * `arrayBuffer()` or `text()`.
 */
export async function adaptResponseLike(
  res: object,
  fallbackUrl: string,
): Promise<RawFetchResult> {
  const r = res as {
    status?: unknown;
    statusText?: unknown;
    url?: unknown;
    redirected?: unknown;
    type?: unknown;
    headers?: unknown;
    arrayBuffer?: unknown;
    text?: unknown;
  };
  // An already-filtered opaque response must not be rehydrated from the
  // request URL or by reading a body the filtered view is not allowed to have.
  if (r.type === "opaque" || r.type === "opaqueredirect") {
    return {
      status: 0,
      statusText: "",
      url: r.type === "opaque" ? "" : typeof r.url === "string" && r.url !== "" ? r.url : fallbackUrl,
      headers: {},
      body: new Uint8Array(),
      redirected: false,
      type: r.type,
    };
  }
  const h = r.headers as
    | {
        entries?: () => Iterable<[string, string]>;
        forEach?: (fn: (v: string, k: string) => void) => void;
        get?: (n: unknown) => string | null;
        [Symbol.iterator]?: () => Iterator<[string, string]>;
      }
    | undefined;
  const headers: Record<string, string> = {};
  if (h !== undefined && h !== null) {
    if (typeof h.entries === "function") {
      for (const [k, v] of h.entries()) headers[k.toLowerCase()] = v;
    } else if (typeof h[Symbol.iterator] === "function") {
      for (const pair of h as unknown as Iterable<[string, string]>) {
        if (Array.isArray(pair) && pair.length === 2) headers[pair[0].toLowerCase()] = pair[1];
      }
    } else if (typeof h.forEach === "function") {
      h.forEach((v, k) => {
        headers[k.toLowerCase()] = v;
      });
    } else if (typeof h.get === "function") {
      Object.assign(headers, probeHeaders({ get: h.get }));
    } else {
      // A plain record like { "content-type": "text/html" } — the lowest-
      // ceremony shape stub fetches hand back.
      for (const [k, v] of Object.entries(h as Record<string, unknown>)) {
        headers[k.toLowerCase()] = String(v);
      }
    }
  }
  let body = new Uint8Array();
  let bodyStream: GuestReadableStream | undefined;
  const liveBody = (r as { body?: unknown }).body;
  if (
    liveBody !== null &&
    liveBody !== undefined &&
    typeof (liveBody as GuestReadableStream).getReader === "function"
  ) {
    // RFC 0040: a live ReadableStream body tees into a guest channel —
    // chunks reach script readers as they land on the wire, not after a
    // full-buffer await. The web stream's reader interface matches ours.
    bodyStream = liveBody as GuestReadableStream;
  } else if (typeof r.arrayBuffer === "function") {
    body = new Uint8Array(await (r.arrayBuffer as () => Promise<ArrayBuffer>).call(res));
  } else if (typeof r.text === "function") {
    body = encoder.encode(await (r.text as () => Promise<string>).call(res));
  }
  return {
    status: Number(r.status ?? 0),
    statusText: typeof r.statusText === "string" ? r.statusText : "",
    url:
      r.url instanceof URL
        ? r.url.href
        : typeof r.url === "string" && r.url !== ""
          ? r.url
          : fallbackUrl,
    headers,
    body,
    ...(bodyStream !== undefined ? { bodyStream } : {}),
    redirected: r.redirected === true,
    ...(typeof r.type === "string" ? { type: r.type } : {}),
  };
}

export interface GuestRequest {
  readonly url: string;
  readonly method: string;
  readonly headers: GuestHeaders;
  readonly mode: string;
  readonly credentials: string;
  readonly redirect: string;
  readonly cache: string;
  readonly integrity: string;
  readonly referrer: string;
  readonly referrerPolicy: string;
  readonly signal: unknown;
  readonly body: GuestReadableStream | null;
  readonly bodyUsed: boolean;
  readonly destination: string;
  clone(): GuestRequest;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json(): Promise<unknown>;
  blob(): Promise<object>;
  /** Internal: raw request body bytes for the transport. */
  readonly bodyBytes: Uint8Array | undefined;
}

export interface GuestResponse {
  readonly type: string;
  readonly url: string;
  readonly redirected: boolean;
  readonly status: number;
  readonly ok: boolean;
  readonly statusText: string;
  readonly headers: GuestHeaders;
  readonly body: GuestReadableStream | null;
  readonly bodyUsed: boolean;
  clone(): GuestResponse;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
  json(): Promise<unknown>;
  blob(): Promise<object>;
  formData(): Promise<object>;
}

export interface FetchApi {
  readonly Headers: new (init?: unknown) => GuestHeaders;
  readonly Request: new (input: unknown, init?: unknown) => GuestRequest;
  readonly Response: {
    new (body?: unknown, init?: unknown): GuestResponse;
    error(): GuestResponse;
    redirect(url: unknown, status?: unknown): GuestResponse;
    json(data: unknown, init?: unknown): GuestResponse;
  };
  readonly ReadableStream: new () => GuestReadableStream;
  readonly WritableStream: new (sink?: unknown) => GuestWritableStream;
  readonly TransformStream: new (transformer?: unknown) => {
    readonly readable: GuestReadableStream;
    readonly writable: GuestWritableStream;
  };
  /** Build a guest Response from a transport-level result. */
  responseFromRaw(raw: RawFetchResult): GuestResponse;
  /** fetch(input, init) riding an injected transport core. */
  makeFetch(core: FetchCore, opaqueOrigin?: boolean): (input: unknown, init?: unknown) => Promise<GuestResponse>;
  /** Swap the error constructors to a vm realm's intrinsics (call once the
   * context exists) so API-thrown errors pass guest `instanceof` checks. */
  bindRealmErrors(errors: Partial<RealmErrors>): void;
}

const FORBIDDEN_METHODS = new Set(["CONNECT", "TRACE", "TRACK"]);

export function makeFetchApi(baseUrl: string, resolutionBase?: () => string): FetchApi {
  const errs: RealmErrors = { ...HOST_REALM_ERRORS };
  const resolveUrl = (raw: string): string => {
    try {
      return new URL(raw, resolutionBase?.() ?? baseUrl).href;
    } catch {
      throw new errs.TypeError(`Failed to fetch/construct: '${raw}' is not a valid URL`);
    }
  };

  class Headers {
    readonly #inner: GuestHeaders;
    constructor(init?: unknown) {
      this.#inner = makeHeaders(init as HeadersInit, errs);
    }
    #guard(op: "append" | "delete" | "set"): void {
      if (headersLocked(this)) {
        throw new errs.TypeError(`Failed to execute '${op}' on 'Headers': Headers are immutable`);
      }
    }
    append(name: unknown, value: unknown): void {
      this.#guard("append");
      this.#inner.append(name, value);
    }
    delete(name: unknown): void {
      this.#guard("delete");
      this.#inner.delete(name);
    }
    get(name: unknown): string | null { return this.#inner.get(name); }
    getSet(name: unknown): string[] { return this.#inner.getSet(name); }
    getSetCookie(): string[] { return this.#inner.getSetCookie(); }
    has(name: unknown): boolean { return this.#inner.has(name); }
    set(name: unknown, value: unknown): void {
      this.#guard("set");
      this.#inner.set(name, value);
    }
    entries(): IterableIterator<[string, string]> { return this.#inner.entries(); }
    keys(): IterableIterator<string> { return this.#inner.keys(); }
    values(): IterableIterator<string> { return this.#inner.values(); }
    forEach(fn: (value: string, key: string, parent: GuestHeaders) => void, thisArg?: unknown): void {
      this.#inner.forEach(fn, thisArg);
    }
    [Symbol.iterator](): IterableIterator<[string, string]> { return this.#inner.entries(); }
    /** Internal: transport view as a plain lowercased-name record. */
    toJSON(): Record<string, string> { return this.#inner.toJSON(); }
  }

  class BodyState {
    readonly bytes: Uint8Array | null;
    used = false;
    stream: GuestReadableStream | null;
    /** RFC 0040: true when the body is a LIVE chunk source (still arriving). */
    readonly live: boolean;
    /** The RAW live source (unwrapped) — clone() tees this, not the facade. */
    #inner: GuestReadableStream | null = null;
    get innerStream(): GuestReadableStream | null {
      return this.#inner;
    }
    constructor(body: Uint8Array | GuestReadableStream | null) {
      if (body !== null && body !== undefined && typeof (body as GuestReadableStream).getReader === "function") {
        this.bytes = null;
        this.live = true;
        this.stream = null;
        this.replaceStream(body as GuestReadableStream);
      } else {
        this.bytes = body as Uint8Array | null;
        this.live = false;
        this.stream = null;
        // Same facade as a live body, so getReader / pipeTo / BYOB disturb bodyUsed.
        if (body !== null && body !== undefined) this.replaceStream(makeBufferedStream([body as Uint8Array]));
      }
    }
    /**
     * RFC 0040: swap the live source (clone-tee installs a branch). Wraps it
     * so any pull — getReader().read() or async iteration — marks the body
     * disturbed (Fetch §"bodyUsed").
     */
    replaceStream(inner: GuestReadableStream): void {
      this.#inner = inner;
      const markUsed = (): void => {
        this.used = true;
      };
      const facade: GuestReadableStream = {
        get locked(): boolean {
          return inner.locked;
        },
        getReader(options?: { mode?: unknown }): GuestStreamReader {
          const reader = inner.getReader(options);
          return {
            read: (view?: Uint8Array) => {
              markUsed();
              return reader.read(view);
            },
            cancel: (reason?: unknown) => {
              markUsed();
              return reader.cancel(reason);
            },
            releaseLock: () => reader.releaseLock(),
            get closed(): Promise<void> {
              return reader.closed;
            },
          };
        },
        cancel: (reason?: unknown) => {
          markUsed();
          return inner.cancel(reason);
        },
        pipeTo: (dest, options) => pipeReadableTo(facade, dest, options),
        pipeThrough: (transform, options) => pipeReadableThrough(facade, transform, options),
        async *[Symbol.asyncIterator]() {
          markUsed();
          yield* inner[Symbol.asyncIterator]();
        },
      };
      this.stream = facade;
    }
    async #drain(): Promise<Uint8Array> {
      if (this.stream === null) return new Uint8Array();
      if (this.live) return drainStream(this.stream);
      return this.bytes ?? new Uint8Array();
    }
    consume(kind: "text" | "json" | "arraybuffer"): Promise<unknown> {
      const finish = (raw: Uint8Array): unknown => {
        if (kind === "arraybuffer") {
          return raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength);
        }
        const text = decoder.decode(raw);
        if (kind === "text") return text;
        return JSON.parse(text) as unknown;
      };
      // Fetch consume-body: a null body fulfills with an empty byte sequence
      // and does not disturb bodyUsed (there is no stream). Opaque responses
      // use this — script can read "" but never the internal payload.
      if (this.bytes === null && !this.live) {
        return new Promise((resolve, reject) => {
          try {
            resolve(finish(new Uint8Array()));
          } catch (error) {
            reject(error instanceof Error ? error : new Error(String(error)));
          }
        });
      }
      if (this.used) {
        return Promise.reject(new errs.TypeError("Body has already been consumed"));
      }
      this.used = true;
      return this.#drain().then(finish, (error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      });
    }
  }

  class Request {
    #state: BodyState;
    readonly url: string;
    readonly method: string;
    readonly headers: Headers;
    readonly mode: string;
    readonly credentials: string;
    readonly redirect: string;
    readonly cache: string;
    readonly integrity: string;
    readonly referrer: string;
    readonly referrerPolicy: string;
    readonly signal: unknown;
    readonly destination = "";
    constructor(input: unknown, init?: unknown) {
      if (input === null || input === undefined) {
        throw new errs.TypeError("Failed to construct 'Request': 1 argument required");
      }
      const opts = (typeof init === "object" && init !== null ? init : {}) as Record<string, unknown>;
      const src = input instanceof Request ? input : undefined;
      // URL: Request input → its url; {url} request-like → that url; else the
      // input coerced to string.
      const rawUrl = typeof input === "string"
        ? input
        : src !== undefined
          ? src.url
          : (input as Record<string, unknown>)["url"] ?? input;
      this.url = resolveUrl(coerceGuestString(rawUrl));
      this.method = coerceGuestString(opts["method"] ?? src?.method ?? "GET").toUpperCase();
      if (FORBIDDEN_METHODS.has(this.method)) {
        throw new errs.TypeError(`Failed to construct 'Request': '${this.method}' is unsupported`);
      }
      // Headers: init REPLACES the copied set (Fetch §5.4 request init).
      this.headers =
        opts["headers"] !== undefined
          ? new Headers(opts["headers"])
          : new Headers(src?.headers);
      const mode = opts["mode"] === undefined ? (src?.mode ?? "cors") : coerceGuestString(opts["mode"]);
      if (opts["mode"] === "navigate" || !REQUEST_MODES.has(mode)) {
        throw new errs.TypeError(`Failed to construct 'Request': '${mode}' is not a valid mode`);
      }
      // A copied navigate request is downgraded; script cannot create one.
      this.mode = mode === "navigate" ? "same-origin" : mode;
      this.credentials =
        opts["credentials"] === undefined ? (src?.credentials ?? "same-origin") : coerceGuestString(opts["credentials"]);
      const redirect = opts["redirect"] === undefined ? (src?.redirect ?? "follow") : coerceGuestString(opts["redirect"]);
      if (!REDIRECT_MODES.has(redirect)) {
        throw new errs.TypeError(`Failed to construct 'Request': '${redirect}' is not a valid redirect mode`);
      }
      this.redirect = redirect;
      const cache = opts["cache"] === undefined ? (src?.cache ?? "default") : coerceGuestString(opts["cache"]);
      if (!CACHE_MODES.has(cache)) {
        throw new errs.TypeError(`Failed to construct 'Request': '${cache}' is not a valid cache mode`);
      }
      if (cache === "only-if-cached" && this.mode !== "same-origin") {
        throw new errs.TypeError("Failed to construct 'Request': only-if-cached requires mode same-origin");
      }
      this.cache = cache;
      this.integrity = opts["integrity"] === undefined ? (src?.integrity ?? "") : coerceGuestString(opts["integrity"]);
      const referrer =
        opts["referrer"] === undefined ? (src?.referrer ?? "about:client") : coerceGuestString(opts["referrer"]);
      if (referrer === "" || referrer === "about:client") {
        this.referrer = referrer;
      } else {
        try {
          const url = resolveUrl(referrer);
          this.referrer = matchesFetchOrigin(baseUrl, url) ? url : "about:client";
        } catch {
          throw new errs.TypeError("Failed to construct 'Request': invalid referrer URL");
        }
      }
      this.referrerPolicy =
        opts["referrerPolicy"] === undefined ? (src?.referrerPolicy ?? "") : coerceGuestString(opts["referrerPolicy"]);
      this.signal = opts["signal"] ?? src?.signal ?? new AbortController().signal;
      let bodyBytes = src?.bodyBytes ?? null;
      if (opts["body"] !== undefined) bodyBytes = bodyToBytes(opts["body"]);
      if (bodyBytes !== null && (this.method === "GET" || this.method === "HEAD")) {
        throw new errs.TypeError("Failed to construct 'Request': Request with GET/HEAD cannot have a body");
      }
      if (bodyBytes !== null && opts["body"] !== undefined && !this.headers.has("content-type")) {
        const implied = impliedBodyContentType(opts["body"]);
        if (implied !== null) this.headers.set("content-type", implied);
      }
      // Fetch Request constructor: no-cors is limited to CORS-safelisted methods.
      if (this.mode === "no-cors" && this.method !== "GET" && this.method !== "HEAD" && this.method !== "POST") {
        throw new errs.TypeError(
          `Failed to construct 'Request': '${this.method}' is not a CORS-safelisted method`,
        );
      }
      this.#state = new BodyState(bodyBytes);
    }
    get body(): GuestReadableStream | null { return this.#state.stream; }
    get bodyUsed(): boolean { return this.#state.used; }
    get bodyBytes(): Uint8Array | undefined { return this.#state.bytes ?? undefined; }
    arrayBuffer(): Promise<ArrayBuffer> { return this.#state.consume("arraybuffer") as Promise<ArrayBuffer>; }
    text(): Promise<string> { return this.#state.consume("text") as Promise<string>; }
    json(): Promise<unknown> { return this.#state.consume("json"); }
    blob(): Promise<object> {
      const BlobCtor = makeBlobClass();
      const type = this.headers.get("content-type") ?? "";
      return this.#state.consume("arraybuffer").then((buf) => new BlobCtor([buf], { type }) as object);
    }
    clone(): Request {
      if (this.#state.used) throw new errs.TypeError("Failed to clone: body has already been consumed");
      const r = new Request(this.url, {
        method: this.method,
        headers: this.headers,
        mode: this.mode,
        credentials: this.credentials,
        redirect: this.redirect,
        cache: this.cache,
        integrity: this.integrity,
        referrer: this.referrer,
        referrerPolicy: this.referrerPolicy,
        signal: this.signal,
      });
      r.#state = new BodyState(this.#state.bytes);
      return r;
    }
  }

  class Response {
    #state: BodyState;
    readonly type: string;
    readonly url: string;
    readonly redirected: boolean;
    readonly status: number;
    readonly statusText: string;
    readonly headers: Headers;
    constructor(body?: unknown, init?: unknown) {
      const opts = (typeof init === "object" && init !== null ? init : {}) as Record<string, unknown>;
      this.status = opts["status"] === undefined ? 200 : Number(opts["status"]);
      if (this.status < 200 || this.status > 599) {
        throw new errs.RangeError("Failed to construct 'Response': status must be in the range 200 to 599");
      }
      this.statusText = opts["statusText"] === undefined ? "" : coerceGuestString(opts["statusText"]);
      this.headers = new Headers(opts["headers"]);
      this.url = "";
      this.redirected = false;
      this.type = "default";
      // RFC 0040: a ReadableStream body stays LIVE — it is not byte-coercible
      // (bodyToBytes would return null and silently drop the payload).
      this.#state = new BodyState(
        isReadableStreamLike(body) ? (body as GuestReadableStream) : bodyToBytes(body),
      );
      if (body !== null && body !== undefined && !this.headers.has("content-type")) {
        const implied = impliedBodyContentType(body);
        if (implied !== null) this.headers.set("content-type", implied);
      }
    }
    get ok(): boolean { return this.status >= 200 && this.status < 300; }
    get body(): GuestReadableStream | null { return this.#state.stream; }
    get bodyUsed(): boolean { return this.#state.used; }
    arrayBuffer(): Promise<ArrayBuffer> { return this.#state.consume("arraybuffer") as Promise<ArrayBuffer>; }
    text(): Promise<string> { return this.#state.consume("text") as Promise<string>; }
    json(): Promise<unknown> { return this.#state.consume("json"); }
    blob(): Promise<object> {
      const BlobCtor = makeBlobClass();
      const type = this.headers.get("content-type") ?? "";
      return this.#state.consume("arraybuffer").then((buf) => new BlobCtor([buf], { type }) as object);
    }
    formData(): Promise<FormData> {
      const ct = this.headers.get("content-type") ?? "";
      return this.arrayBuffer().then((buf) => {
        const bytes = new Uint8Array(buf);
        if (ct.includes("application/x-www-form-urlencoded")) {
          const params = new URLSearchParams(decoder.decode(bytes));
          const out = new FormData();
          params.forEach((v, k) => out.append(k, v));
          return out;
        }
        if (ct.includes("multipart/form-data")) {
          const boundary = multipartBoundary(ct);
          if (boundary === null) {
            throw new errs.TypeError("Failed to parse body as FormData: missing multipart boundary");
          }
          return formDataFromMultipart(bytes, boundary);
        }
        throw new errs.TypeError("Failed to parse body as FormData");
      });
    }
    /** Copy filtered-response fields. Status 0 (opaque / error) cannot go
     * through the public constructor range check. */
    #cloneFrom(body: Uint8Array | GuestReadableStream | null): Response {
      const legal = this.status >= 200 && this.status <= 599 ? this.status : 200;
      const filtered = this.type === "opaque" || this.type === "opaqueredirect";
      const r = new Response(body, {
        status: legal,
        statusText: filtered ? "" : this.statusText,
        headers: this.headers,
      });
      const mut = r as unknown as { url: string; redirected: boolean; type: string; status: number; statusText: string };
      mut.url = this.type === "opaque" ? "" : this.url;
      mut.redirected = filtered ? false : this.redirected;
      mut.type = this.type;
      mut.status = this.status;
      if (filtered) {
        mut.statusText = "";
        lockHeaders(r.headers);
      }
      return r;
    }
    clone(): Response {
      if (this.#state.used) throw new errs.TypeError("Failed to clone: body has already been consumed");
      // RFC 0040: a live-stream body tees — the RAW source is drained into
      // two channels; per Fetch the tee is internal so this response's
      // bodyUsed stays false until its own branch is consumed.
      if (this.#state.live && this.#state.innerStream !== null) {
        const [a, b] = teeStream(this.#state.innerStream);
        this.#state.replaceStream(a);
        return this.#cloneFrom(b);
      }
      return this.#cloneFrom(this.#state.bytes);
    }
    static error(): Response {
      // Spec: error responses have status 0 — bypass the public range check
      // by constructing a legal status then mutating the internal fields.
      const r = new Response(null, { status: 200 });
      const mut = r as unknown as { type: string; status: number };
      mut.type = "error";
      mut.status = 0;
      return r;
    }
    static redirect(url: unknown, status?: unknown): Response {
      const code = status === undefined ? 302 : Number(status);
      if (![301, 302, 303, 307, 308].includes(code)) {
        throw new errs.RangeError("Failed to call 'redirect': invalid redirect status");
      }
      const r = new Response(null, { status: code });
      r.headers.set("location", resolveUrl(coerceGuestString(url)));
      return r;
    }
    static json(data: unknown, init?: unknown): Response {
      const opts = (typeof init === "object" && init !== null ? init : {}) as Record<string, unknown>;
      const headers = new Headers(opts["headers"]);
      if (!headers.has("content-type")) headers.set("content-type", "application/json");
      return new Response(JSON.stringify(data), { ...opts, headers });
    }
  }

  class ReadableStreamImpl {
    readonly #inner = makeBufferedStream([]);
    get locked(): boolean { return this.#inner.locked; }
    cancel(reason?: unknown): Promise<void> { return this.#inner.cancel(reason); }
    getReader(options?: { mode?: unknown }): GuestStreamReader { return this.#inner.getReader(options); }
    pipeTo(dest: unknown, options?: unknown): Promise<void> { return this.#inner.pipeTo(dest, options); }
    pipeThrough(transform: unknown, options?: unknown): GuestReadableStream {
      return this.#inner.pipeThrough(transform, options);
    }
    [Symbol.asyncIterator](): AsyncIterableIterator<Uint8Array> { return this.#inner[Symbol.asyncIterator](); }
  }

  class WritableStreamImpl {
    readonly #inner: GuestWritableStream;
    constructor(sink?: unknown) {
      const rec = (typeof sink === "object" && sink !== null ? sink : {}) as {
        write?: (chunk: unknown) => unknown;
        close?: () => unknown;
        abort?: (reason: unknown) => unknown;
      };
      const underlying: {
        write?: (chunk: unknown) => unknown;
        close?: () => unknown;
        abort?: (reason: unknown) => unknown;
      } = {};
      if (rec.write !== undefined) underlying.write = (chunk) => rec.write!(chunk);
      if (rec.close !== undefined) underlying.close = () => rec.close!();
      if (rec.abort !== undefined) underlying.abort = (reason) => rec.abort!(reason);
      this.#inner = makeWritableStream(underlying);
    }
    get locked(): boolean { return this.#inner.locked; }
    abort(reason?: unknown): Promise<void> { return this.#inner.abort(reason); }
    close(): Promise<void> { return this.#inner.close(); }
    getWriter(): GuestStreamWriter { return this.#inner.getWriter(); }
  }

  class TransformStreamImpl {
    readonly readable: GuestReadableStream;
    readonly writable: GuestWritableStream;
    constructor(transformer?: unknown) {
      const readable = makeChannelStream();
      const t = (typeof transformer === "object" && transformer !== null ? transformer : {}) as {
        transform?: (chunk: unknown, controller: { enqueue(chunk: unknown): void }) => unknown;
        flush?: (controller: { enqueue(chunk: unknown): void }) => unknown;
      };
      const controller = {
        enqueue(chunk: unknown): void {
          readable.push(bytesOfChunk(chunk));
        },
      };
      this.readable = readable;
      this.writable = makeWritableStream({
        async write(chunk: unknown): Promise<void> {
          try {
            if (typeof t.transform === "function") await t.transform(chunk, controller);
            else controller.enqueue(chunk);
          } catch (e) {
            readable.error(e);
            throw e;
          }
        },
        async close(): Promise<void> {
          try {
            if (typeof t.flush === "function") await t.flush(controller);
          } catch (e) {
            readable.error(e);
            throw e;
          }
          readable.close();
        },
        abort(reason: unknown): void {
          readable.error(reason);
        },
      });
    }
  }

  const headersInto = (headers: Headers, source: RawFetchResult["headers"]): void => {
    const obj = source as { entries?: () => Iterable<[string, string]>; forEach?: (fn: (v: string, k: string) => void) => void; [Symbol.iterator]?: () => Iterator<[string, string]> };
    if (typeof obj?.entries === "function") {
      for (const [k, v] of obj.entries()) headers.append(k, v);
    } else if (typeof obj?.[Symbol.iterator] === "function") {
      for (const pair of source as Iterable<[string, string]>) {
        if (Array.isArray(pair) && pair.length === 2) headers.append(pair[0], pair[1]);
      }
    } else if (typeof obj?.forEach === "function") {
      obj.forEach((v, k) => headers.append(k, v));
    } else if (typeof source === "object" && source !== null) {
      for (const [k, v] of Object.entries(source as Record<string, string>)) headers.set(k, v);
    }
  };

  const isRedirectStatus = (status: number): boolean =>
    status === 301 || status === 302 || status === 303 || status === 307 || status === 308;

  const responseFromRaw = (raw: RawFetchResult): GuestResponse => {
    // Fetch filtered response: `no-cors` tainting is "opaque". Status, URL,
    // header list, and body of the internal response are not script-visible.
    if (raw.type === "opaque" || raw.type === "opaqueredirect") {
      if (raw.bodyStream !== undefined) {
        try {
          void raw.bodyStream.cancel().catch(() => undefined);
        } catch {
          // Cancel is best-effort; the filtered view still has no body.
        }
      }
      const r = new Response(null, { status: 200, statusText: "" });
      lockHeaders(r.headers);
      const mut = r as unknown as { url: string; redirected: boolean; type: string; status: number };
      mut.type = raw.type;
      mut.status = 0;
      mut.url = raw.type === "opaque" ? "" : raw.url.split("#", 1)[0] ?? "";
      mut.redirected = false;
      return r;
    }
    const headers = new Headers();
    headersInto(headers, raw.headers);
    headers.delete("set-cookie");
    headers.delete("set-cookie2");
    // Responses from the network may carry a 0 status (transport-level
    // failures a core resolved instead of rejecting — e.g. the budget filter).
    const status = raw.status === 0 ? 200 : raw.status;
    // RFC 0040: a live `bodyStream` becomes the Response's body source —
    // `res.body.getReader()` yields real wire chunks as they arrive.
    const r = new Response(raw.bodyStream ?? raw.body, {
      status,
      statusText: raw.statusText ?? "",
      headers,
    });
    const mut = r as unknown as { url: string; redirected: boolean; type: string; status: number };
    mut.status = raw.status;
    mut.url = raw.url;
    mut.redirected = raw.redirected === true;
    mut.type =
      raw.type ??
      (() => {
        try {
          return new URL(raw.url).origin === new URL(baseUrl).origin ? "basic" : "cors";
        } catch {
          return "basic";
        }
      })();
    return r;
  };

  return {
    Headers,
    Request,
    Response,
    ReadableStream: ReadableStreamImpl,
    WritableStream: WritableStreamImpl,
    TransformStream: TransformStreamImpl,
    responseFromRaw,
    bindRealmErrors(errors: Partial<RealmErrors>): void {
      if (errors.TypeError !== undefined) errs.TypeError = errors.TypeError;
      if (errors.RangeError !== undefined) errs.RangeError = errors.RangeError;
      if (errors.DOMException !== undefined) errs.DOMException = errors.DOMException;
    },
    makeFetch(core: FetchCore, opaqueOrigin = false): (input: unknown, init?: unknown) => Promise<GuestResponse> {
      return (input: unknown, init?: unknown): Promise<GuestResponse> => {
        // Argument normalization is SYNCHRONOUS — a malformed call throws
        // before any I/O, matching the platform.
        const request = new Request(input, init);
        const foreignRequest = opaqueOrigin || !matchesFetchOrigin(baseUrl, request.url);
        const signal = request.signal as
          | { aborted?: boolean; addEventListener?: (t: string, fn: () => void) => void }
          | null
          | undefined;
        const coreWork = (): Promise<GuestResponse> =>
          Promise.resolve(
            core({
              url: request.url,
              method: request.method,
              headers: request.headers.toJSON(),
              headersList: request.headers,
              body: request.bodyBytes,
              mode: request.mode,
              credentials: request.credentials,
              redirect: request.redirect,
              cache: request.cache,
              integrity: request.integrity,
              referrer: request.referrer,
              referrerPolicy: request.referrerPolicy,
              signal: request.signal,
            }),
          ).then(
            (raw) => {
              if (raw.type === "opaqueredirect") return responseFromRaw(raw);
              if (request.redirect === "error" && isRedirectStatus(raw.status)) {
                if (raw.bodyStream !== undefined) void raw.bodyStream.cancel().catch(() => undefined);
                throw new errs.TypeError("Failed to fetch: redirect mode is error");
              }
              if (request.redirect === "manual" && isRedirectStatus(raw.status)) {
                return responseFromRaw({
                  ...raw,
                  url: raw.url || request.url,
                  type: "opaqueredirect",
                });
              }
              const opaque = request.mode === "no-cors"
                && (foreignRequest || !matchesFetchOrigin(baseUrl, raw.url));
              return responseFromRaw(opaque ? { ...raw, type: "opaque" } : raw);
            },
            (e: unknown) => {
            // Fetch §4.2: a transport-level rejection is surfaced to script as
            // a TypeError (the spec's "network error" — distinct from an
            // HTTP-level failure which resolves with ok=false).
            if (e instanceof DOMException && e.name === "AbortError") throw e;
            const message = e instanceof NetworkCertificateError ? "Failed to fetch"
              : e instanceof Error ? e.message : String(e);
            throw new errs.TypeError(message);
          });
        if (signal?.aborted === true) {
          return Promise.reject(new errs.DOMException("The operation was aborted.", "AbortError"));
        }
        // Main fetch: no-cors whose redirect mode is not "follow" is a
        // network error — it is not an opaque-redirect response.
        if (foreignRequest && request.mode === "no-cors" && request.redirect !== "follow") {
          return Promise.reject(
            new errs.TypeError(
              `Failed to fetch: request mode "no-cors" requires redirect mode "follow"`,
            ),
          );
        }
        if (signal !== null && signal !== undefined && typeof signal.addEventListener === "function") {
          const abortRejection = new Promise<never>((_resolve, reject) => {
            signal.addEventListener!("abort", () =>
              reject(new errs.DOMException("The operation was aborted.", "AbortError")),
            );
          });
          void abortRejection.catch(() => undefined);
          return Promise.race([coreWork(), abortRejection]);
        }
        return coreWork();
      };
    },
  };
}
