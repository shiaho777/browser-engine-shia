/**
 * RFC 0042 — the shared-worker REALM (the script side of `new SharedWorker()`).
 *
 * Same `worker_threads` + `vm` model as `dedicated-worker.ts`, but the
 * global is a SharedWorkerGlobalScope: every connecting client is a LANE —
 * the parent posts `{t:"connect", lane}` and the realm fires a `connect`
 * event carrying the lane's port. Messages between a page and the worker
 * ride `{t:"msg", lane, data}` frames; each lane's port is an independent
 * endpoint with its own queue, `onmessage`, `start()` and `close()`.
 *
 * Port semantics mirror real MessagePorts: a port whose `onmessage` isn't
 * set and whose `start()` wasn't called QUEUES inbound messages; setting
 * `onmessage` or calling `start()` flushes the queue. `close()` on either
 * side severs the lane.
 *
 */
import { workerLocation } from "./worker-location.js";
import { parentPort, workerData } from "node:worker_threads";
import vm from "node:vm";
import { DOMException, Event, MessageEvent, makeBlobClass, makeWebSocketApi } from "@browser-engine/guest";
import { createWorkerGlobalContext } from "./worker-global-context.js";
import { installWindowListeners } from "./window-events.js";
import { registerPromiseRealm } from "./promise-events.js";
import { bindMessageRealm, disposeMessageRealm, installMessageChannel } from "./message-channel.js";
import { makeImageDataConstructor } from "./image-data.js";
import { createImageBitmapApi } from "./image-bitmap.js";
import { loadWorkerImport } from "./worker-script-import.js";
import { createWorkerFetchClient, type WorkerFetchReply } from "./worker-fetch.js";
import { WorkerSocketClient, type WorkerSocketReply } from "./worker-websocket.js";

const data = workerData as {
  source: string;
  url: string;
  name: string;
  socketInitiator?: string;
  socketOpaque?: boolean;
};

/** lane → { port face, inbound dispatcher } — lanes die on either side's close. */
const lanes = new Map<number, { port: Record<string, unknown>; dispatch: (payload: unknown) => void }>();

const makeLanePort = (lane: number): Record<string, unknown> => {
  const listeners: ((ev: { data: unknown }) => void)[] = [];
  const inboundQueue: unknown[] = [];
  let onmessage: unknown = null;
  let started = false;
  let closed = false;
  const dispatch = (payload: unknown): void => {
    if (closed) return;
    if (!started) {
      inboundQueue.push(payload);
      return;
    }
    const ev = { type: "message", data: payload };
    if (typeof onmessage === "function") (onmessage as (e: unknown) => void)(ev);
    for (const fn of [...listeners]) fn(ev);
  };
  const start = (): void => {
    if (started || closed) return;
    started = true;
    for (const pending of inboundQueue.splice(0)) dispatch(pending);
  };
  const port: Record<string, unknown> = {
    postMessage: (payload: unknown, transfer?: readonly unknown[]): void => {
      if (closed) return;
      parentPort?.postMessage({ t: "msg", lane, data: payload }, transfer as never);
    },
    start,
    close: (): void => {
      if (closed) return;
      closed = true;
      inboundQueue.length = 0;
      lanes.delete(lane);
      parentPort?.postMessage({ t: "closed", lane });
    },
    addEventListener: (type: string, fn: unknown): void => {
      // Spec quirk mirrored faithfully: addEventListener does NOT start the
      // port — only `start()` or an `onmessage` assignment opens it.
      if (type === "message" && typeof fn === "function") {
        listeners.push(fn as (ev: { data: unknown }) => void);
      }
    },
    removeEventListener: (type: string, fn: unknown): void => {
      if (type !== "message") return;
      const i = listeners.indexOf(fn as (ev: { data: unknown }) => void);
      if (i >= 0) listeners.splice(i, 1);
    },
  };
  Object.defineProperty(port, "onmessage", {
    get: () => onmessage,
    set: (fn: unknown) => {
      onmessage = typeof fn === "function" ? fn : null;
      start();
    },
    enumerable: true,
    configurable: true,
  });
  lanes.set(lane, { port, dispatch });
  return port;
};


/**
 * Nested `SharedWorker` — a worker realm constructing another shared worker.
 * The parent owns the registry, so the request is brokered over frames:
 * `nestedOpen` allocates a lane in another realm, and this realm's port
 * posts `nestedPost`/`nestedClose`; inbound replies arrive as `nestedMsg`.
 */
interface NestedClient {
  dispatch: (payload: unknown) => void;
  fail: (message: string) => void;
}

const nestedClients = new Map<number, NestedClient>();
let nestedSeq = 0;

function SharedWorker(url: unknown, opts?: unknown): Record<string, unknown> {
  const opt =
    typeof opts === "string"
      ? { name: opts }
      : ((opts ?? {}) as { type?: unknown; name?: unknown });
  if (opt.type !== undefined && opt.type !== "classic") {
    throw new TypeError(
      `SharedWorker type "${typeof opt.type === "string" ? opt.type : "unknown"}" is not supported — only "classic" workers exist yet`,
    );
  }
  const resolved = new URL(String(url), data.url).href;
  const name = typeof opt.name === "string" ? opt.name : "";
  const id = nestedSeq++;
  const portListeners: ((ev: { data: unknown }) => void)[] = [];
  const errorListeners: ((ev: unknown) => void)[] = [];
  const inboundQueue: unknown[] = [];
  let portOnmessage: unknown = null;
  let workerOnerror: unknown = null;
  let started = false;
  let closed = false;

  const dispatch = (payload: unknown): void => {
    if (closed) return;
    if (!started) {
      inboundQueue.push(payload);
      return;
    }
    const ev = { type: "message", data: payload };
    if (typeof portOnmessage === "function") (portOnmessage as (e: unknown) => void)(ev);
    for (const fn of [...portListeners]) fn(ev);
  };
  const fail = (message: string): void => {
    const ev = { type: "error", message };
    if (typeof workerOnerror === "function") (workerOnerror as (e: unknown) => void)(ev);
    for (const fn of [...errorListeners]) fn(ev);
  };
  const start = (): void => {
    if (started || closed) return;
    started = true;
    for (const pending of inboundQueue.splice(0)) dispatch(pending);
  };

  const port: Record<string, unknown> = {
    postMessage: (payload: unknown, transfer?: readonly unknown[]): void => {
      if (closed) return;
      parentPort?.postMessage(
        { t: "nestedPost", id, data: payload, ...(transfer !== undefined ? { transfer } : {}) },
        transfer as never,
      );
    },
    start,
    close: (): void => {
      if (closed) return;
      closed = true;
      inboundQueue.length = 0;
      nestedClients.delete(id);
      parentPort?.postMessage({ t: "nestedClose", id });
    },
    addEventListener: (type: string, fn: unknown): void => {
      if (type === "message" && typeof fn === "function") {
        portListeners.push(fn as (ev: { data: unknown }) => void);
      }
    },
    removeEventListener: (type: string, fn: unknown): void => {
      if (type !== "message") return;
      const i = portListeners.indexOf(fn as (ev: { data: unknown }) => void);
      if (i >= 0) portListeners.splice(i, 1);
    },
  };
  Object.defineProperty(port, "onmessage", {
    get: () => portOnmessage,
    set: (fn: unknown) => {
      portOnmessage = typeof fn === "function" ? fn : null;
      start();
    },
    enumerable: true,
    configurable: true,
  });

  const worker: Record<string, unknown> = {
    port,
    addEventListener: (type: string, fn: unknown): void => {
      if (type === "error" && typeof fn === "function") {
        errorListeners.push(fn as (ev: unknown) => void);
      }
    },
    removeEventListener: (type: string, fn: unknown): void => {
      if (type !== "error") return;
      const i = errorListeners.indexOf(fn as (ev: unknown) => void);
      if (i >= 0) errorListeners.splice(i, 1);
    },
  };
  Object.setPrototypeOf(worker, (new.target?.prototype ?? SharedWorker.prototype) as object);
  Object.defineProperty(worker, "onerror", {
    get: () => workerOnerror,
    set: (fn: unknown) => {
      workerOnerror = typeof fn === "function" ? fn : null;
    },
    enumerable: true,
    configurable: true,
  });

  nestedClients.set(id, { dispatch, fail });
  parentPort?.postMessage({ t: "nestedOpen", id, url: resolved, name });
  return worker;
}

const ctx = createWorkerGlobalContext("SharedWorkerGlobalScope");
const sandbox: Record<string, unknown> = ctx;
const scope = vm.runInContext("globalThis", ctx) as object;
const RealmTypeError = vm.runInContext("TypeError", ctx) as typeof TypeError;
const RealmPromise = vm.runInContext("Promise", ctx) as PromiseConstructor;
const RealmPixelArray = vm.runInContext("Uint8ClampedArray", ctx) as Uint8ClampedArrayConstructor;
const workerFetch = createWorkerFetchClient(data.url, (frame) => parentPort?.postMessage(frame),
  (message) => new RealmTypeError(message));
let closing = false;
const workerSockets = new WorkerSocketClient(frame => parentPort?.postMessage(frame));
const WorkerBlob = makeBlobClass();
const workerWebSocket = makeWebSocketApi({ baseUrl: data.url, initiator: data.socketInitiator ?? data.url,
  opaqueInitiator: data.socketOpaque === true, transport: workerSockets, BlobCtor: WorkerBlob,
  queueTask: callback => setImmediate(() => { if (!closing) callback(); }) });
workerWebSocket.bindRealm({ TypeError: RealmTypeError, ArrayBuffer: vm.runInContext("ArrayBuffer", ctx) as ArrayBufferConstructor });
Object.assign(sandbox, {
  location: workerLocation(data.url),
  name: data.name,
  setTimeout,
  clearTimeout,
  setInterval,
  clearInterval,
  queueMicrotask,
  fetch: workerFetch.fetch,
  WebSocket: workerWebSocket.WebSocket,
  Blob: WorkerBlob,
  DOMException,
  Event,
  Headers,
  Request,
  Response,
  console,
  MessageEvent,
  onconnect: null,
  onerror: null,
  SharedWorker,
  close: (): void => {
    if (closing) return;
    closing = true;
    closePromiseRealm();
    workerWebSocket.dispose();
    workerSockets.dispose();
    disposeMessageRealm(sandbox);
    parentPort?.close();
  },
  importScripts: (...urls: unknown[]): void => {
    for (const raw of urls) {
      const resolved = new URL(String(raw), data.url).href;
      const bytes = loadWorkerImport(resolved, data.url, (request) => parentPort?.postMessage(request));
      if (bytes === undefined) {
        throw new Error(`importScripts: failed to load '${resolved}'`);
      }
      vm.runInContext(new TextDecoder().decode(bytes), ctx, { filename: resolved });
    }
  },
});
installWindowListeners(sandbox, undefined, { reportException: (error) => { throw error; } });
const closePromiseRealm = registerPromiseRealm(ctx, sandbox);
const dispatchGlobal = sandbox["dispatchEvent"] as (event: Event) => boolean;
sandbox["ImageData"] = makeImageDataConstructor(() => RealmPixelArray, message => new RealmTypeError(message));
const bitmapApi = createImageBitmapApi(() => RealmPromise, undefined, message => new RealmTypeError(message));
sandbox["ImageBitmap"] = bitmapApi.ImageBitmap;
sandbox["createImageBitmap"] = bitmapApi.createImageBitmap;
installMessageChannel(sandbox, task => setImmediate(() => { if (!closing) task(); }), false);
bindMessageRealm(sandbox, ctx);

type LaneFrame =
  | { t: "connect"; lane: number }
  | { t: "msg"; lane: number; data?: unknown }
  | { t: "close"; lane: number }
  | { t: "nestedMsg"; id: number; data?: unknown }
  | { t: "nestedError"; id: number; message?: string };

parentPort?.on("message", (frame: LaneFrame | WorkerFetchReply | WorkerSocketReply) => {
  if (frame.t === "socketHistory") { workerWebSocket.disconnectForHistory(); return; }
  if (frame.t === "socketOpened" || frame.t === "socketData" || frame.t === "socketClosed" || frame.t === "socketFailed") {
    workerSockets.accept(frame);
    return;
  }
  if (frame.t === "fetchResult" || frame.t === "fetchError") {
    workerFetch.accept(frame);
    return;
  }
  if (frame.t === "nestedMsg") {
    nestedClients.get(frame.id)?.dispatch(frame.data);
    return;
  }
  if (frame.t === "nestedError") {
    nestedClients.get(frame.id)?.fail(frame.message ?? "SharedWorker failed to load");
    return;
  }
  if (frame.t === "connect") {
    const port = makeLanePort(frame.lane);
    const ev = new MessageEvent("connect", { data: "", source: port, ports: [port] });
    ev._setTrusted(true);
    ev._setTarget(scope);
    ev._setCurrentTarget(scope);
    ev._setPhase(2);
    try {
      dispatchGlobal(ev);
    } finally {
      ev._setCurrentTarget(null);
      ev._setPhase(0);
    }
    return;
  }
  if (frame.t === "close") {
    const lane = lanes.get(frame.lane);
    if (lane === undefined) return;
    // Client severed: the port face goes inert; the lane entry is dropped.
    lane.port["postMessage"] = () => undefined;
    lane.dispatch = () => undefined;
    lanes.delete(frame.lane);
    return;
  }
  if (frame.t === "msg") {
    lanes.get(frame.lane)?.dispatch(frame.data);
  }
});

// Top-level evaluation — a worker's script runs to completion before
// connect events dispatch (the browser evaluates the worker first).
vm.runInContext(data.source, ctx, { filename: data.url });
