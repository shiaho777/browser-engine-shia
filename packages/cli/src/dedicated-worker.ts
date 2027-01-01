/**
 * RFC 0032 — the dedicated-worker REALM (the script side of `new Worker()`).
 *
 * This file is the `worker_threads` entry the page sandbox spawns. Inside
 * the thread we build a `vm` context with the DedicatedWorkerGlobalScope
 * surface (`self`, `postMessage`, `onmessage`, `importScripts`, `close`,
 * `location`, `name`, timers, `fetch`) and evaluate the worker source —
 * Node's own event loop inside the thread IS the worker's event loop, so
 * inbound parentPort messages queue as real tasks (the same ordering a
 * browser guarantees).
 *
 * Honest boundaries (documented in RFC 0032 style):
 * - classic and module workers: module graphs run on `vm.SourceTextModule`;
 *   bare specifiers/import maps and JSON/WASM import attributes are absent;
 * - `importScripts` (classic only) is genuinely blocking: `data:`/`file:`
 *   resolve in-thread; http(s) blocks on a SharedArrayBuffer broker to the
 *   page's source channel (cookies + `script-src`), 8 MB and 15 s caps;
 * - `fetch` is executed by the PAGE's stack (connect-src/cookies/CORS/COEP);
 *   streaming response bodies are drained to bytes before returning;
 * - payloads use V8 structured clone; transferables are forwarded at every
 *   hop, and a worker realm can construct nested `Worker`s (brokered by the
 *   owning page process, which holds the source channel and CSP).
 */
import { parentPort, workerData } from "node:worker_threads";
import vm from "node:vm";

import { DOMException, ErrorEvent, Event, MessageEvent, makeBlobClass, makeWebSocketApi, type ErrorEventInit } from "@browser-engine/guest";
import type { WebFontDefinition } from "@browser-engine/font";
import { matchWebFontDefinitions, normalizeFontFamily } from "@browser-engine/font/matching";
import type { WorkerFetchResult } from "./worker-global.js";
import { createWorkerFetchClient } from "./worker-fetch.js";
import { WorkerSocketClient, type WorkerSocketReply } from "./worker-websocket.js";
import { bindMessageRealm, disposeMessage, disposeMessageRealm, installMessageChannel, messageTransferList, prepareWorkerMessage, receiveWindowMessage, type MessagePacket } from "./message-channel.js";
import { makeImageDataConstructor } from "./image-data.js";
import { createImageBitmapApi } from "./image-bitmap.js";
import { workerLocation } from "./worker-location.js";
import { createWorkerGlobalContext } from "./worker-global-context.js";
import { installWindowListeners } from "./window-events.js";
import { registerPromiseRealm } from "./promise-events.js";
import { loadWorkerImport } from "./worker-script-import.js";
import { createFontFaceSet } from "./font-face-api.js";
import { createScriptedWebFont, documentWebFonts, matchDocumentWebFonts, prepareWebFontState, setScriptedWebFont, webFontLoadingCycle, type WebFontRegistry } from "./webfont-state.js";

const data = workerData as {
  source: string;
  url: string;
  name: string;
  type: "classic" | "module";
  socketInitiator?: string;
  socketOpaque?: boolean;
};

// ---------------------------------------------------------------------------
// Nested `Worker` — brokered by the parent (registry/CSP/source live there)
// ---------------------------------------------------------------------------

interface NestedClient {
  dispatch: (packet: MessagePacket) => void;
  fail: (details: ErrorEventInit) => void;
}

const nestedClients = new Map<number, NestedClient>();
let nestedSeq = 0;

function makeNestedWorker(url: unknown, opts?: unknown): Record<string, unknown> {
  const opt =
    typeof opts === "string"
      ? { name: opts }
      : ((opts ?? {}) as { type?: unknown; name?: unknown });
  const type =
    opt.type === undefined ? "classic" : opt.type === "module" ? "module" : "classic";
  if (opt.type !== undefined && opt.type !== "classic" && opt.type !== "module") {
    throw new RealmTypeError(
      `Worker type "${typeof opt.type === "string" ? opt.type : "unknown"}" is not a valid WorkerType`,
    );
  }
  const resolved = new URL(String(url), data.url).href;
  const name = typeof opt.name === "string" ? opt.name : "";
  const id = nestedSeq++;
  const listeners = new Map<string, ((ev: unknown) => void)[]>();
  let onmessage: unknown = null;
  let onerror: unknown = null;
  let dead = false;

  const emit = (kind: "message" | "error", ev: unknown): void => {
    if (dead) return;
    const handler = kind === "message" ? onmessage : onerror;
    if (typeof handler === "function") (handler as (e: unknown) => void)(ev);
    for (const fn of [...(listeners.get(kind) ?? [])]) fn(ev);
  };
  const api: Record<string, unknown> = {
    postMessage: (...args: unknown[]): void => {
      if (dead) return;
      postPacket(args, id);
    },
    terminate: (): void => {
      if (dead) return;
      dead = true;
      nestedClients.delete(id);
      parentPort?.postMessage({ t: "nestedClose", id });
    },
    addEventListener: (type: string, fn: unknown): void => {
      if (typeof fn !== "function") return;
      const list = listeners.get(type) ?? [];
      list.push(fn as (ev: unknown) => void);
      listeners.set(type, list);
    },
    removeEventListener: (type: string, fn: unknown): void => {
      const list = listeners.get(type);
      if (list === undefined) return;
      const i = list.indexOf(fn as (ev: unknown) => void);
      if (i >= 0) list.splice(i, 1);
    },
  };
  Object.defineProperty(api, "onmessage", {
    get: () => onmessage,
    set: (fn: unknown) => {
      onmessage = typeof fn === "function" ? fn : null;
    },
    enumerable: true,
    configurable: true,
  });
  Object.defineProperty(api, "onerror", {
    get: () => onerror,
    set: (fn: unknown) => {
      onerror = typeof fn === "function" ? fn : null;
    },
    enumerable: true,
    configurable: true,
  });
  nestedClients.set(id, {
    dispatch: (packet) => emit("message", new MessageEvent("message", receiveWindowMessage(packet, sandbox))),
    fail: (details) => emit("error", new ErrorEvent("error", { cancelable: true, filename: resolved, ...details })),
  });
  parentPort?.postMessage({ t: "nestedOpen", id, url: resolved, name, type });
  return api;
}

// ---------------------------------------------------------------------------
// Worker `fetch` + synchronous `importScripts` broker
// ---------------------------------------------------------------------------

const workerFetch = createWorkerFetchClient(
  data.url,
  (frame) => parentPort?.postMessage(frame),
  (message) => new RealmTypeError(message),
);

// `sandbox` is the DedicatedWorkerGlobalScope — `self`/`globalThis` point at
// the realm global like a real worker's global proxy does.
function postPacket(args: readonly unknown[], nestedId?: number): void {
  const packet = prepareWorkerMessage(args, (message) => new RealmTypeError(message));
  try {
    const frame = nestedId === undefined ? { t: "msg", packet } : { t: "nestedPost", id: nestedId, packet };
    parentPort?.postMessage(frame, messageTransferList(packet));
  } catch {
    disposeMessage(packet);
  }
}

let closing = false;
const timeOrigin = performance.now();
let nextTimer = 1;
const timers = new Map<number, ReturnType<typeof setTimeout>>();
function clearWorkerTimer(id: number): void {
  clearTimeout(timers.get(id));
  timers.delete(id);
}

function workerTimer(repeat: boolean, handler: unknown, delay: unknown, args: readonly unknown[]): number {
  if (closing || typeof handler !== "function") return 0;
  const id = nextTimer++;
  const callback = (): void => {
    if (!repeat) timers.delete(id);
    if (!closing) {
      try {
        Reflect.apply(handler, sandbox, args);
      } catch (error) {
        reportError(error);
      }
    }
  };
  const timer = (repeat ? setInterval : setTimeout)(callback, Number(delay) || 0);
  timers.set(id, timer);
  return id;
}

function closeWorker(): void {
  if (closing) return;
  closing = true;
  closePromiseRealm();
  workerWebSocket.dispose();
  workerSockets.dispose();
  disposeMessageRealm(sandbox);
  for (const timer of timers.keys()) clearWorkerTimer(timer);
  setImmediate(() => parentPort?.close());
}

function reportError(error: unknown, parse = false): void {
  const reported = error !== null && typeof error === "object" ? error as { readonly message?: unknown; readonly stack?: unknown } : undefined;
  const message = typeof reported?.message === "string" ? reported.message : String(error);
  const match = typeof reported?.stack === "string" ? /((?:https?|file):\/\/[^\s)]+?):(\d+)(?::(\d+))?(?=[\s)]|$)/.exec(reported.stack) : null;
  const details: ErrorEventInit = {
    message,
    filename: match?.[1] ?? data.url,
    lineno: Number(match?.[2] ?? 0),
    colno: Number(match?.[3] ?? 0),
  };
  const handler = sandbox["onerror"] as ((...args: unknown[]) => unknown) | null;
  if (!parse && typeof handler === "function" && handler.call(sandbox, message, details.filename, details.lineno, details.colno, error) === true) return;
  parentPort?.postMessage({ t: "error", details, parse });
}

const ctx = createWorkerGlobalContext("DedicatedWorkerGlobalScope");
const sandbox: Record<string, unknown> = ctx;
const workerSockets = new WorkerSocketClient(frame => parentPort?.postMessage(frame));
const WorkerBlob = makeBlobClass();
const workerWebSocket = makeWebSocketApi({ baseUrl: data.url, initiator: data.socketInitiator ?? data.url,
  opaqueInitiator: data.socketOpaque === true, transport: workerSockets, BlobCtor: WorkerBlob,
  queueTask: callback => setImmediate(() => { if (!closing) callback(); }) });
Object.assign(sandbox, {
  location: workerLocation(data.url),
  name: data.name,
  setTimeout: (handler: unknown, delay: unknown, ...args: unknown[]) => workerTimer(false, handler, delay, args),
  clearTimeout: clearWorkerTimer,
  setInterval: (handler: unknown, delay: unknown, ...args: unknown[]) => workerTimer(true, handler, delay, args),
  clearInterval: clearWorkerTimer,
  queueMicrotask,
  performance: {
    timeOrigin: performance.timeOrigin + timeOrigin,
    now: () => performance.now() - timeOrigin,
  },
  fetch: workerFetch.fetch,
  WebSocket: workerWebSocket.WebSocket,
  Blob: WorkerBlob,
  Response,
  Request,
  Headers,
  console,
  postMessage: (...args: unknown[]): void => postPacket(args),
  Worker: makeNestedWorker,
  close: closeWorker,
  importScripts: (...urls: unknown[]): void => {
    for (const raw of urls) {
      const resolved = new URL(String(raw), data.url).href;
      // data:/file: resolve locally; network scripts come from the PAGE's
      // source channel (cookies/CSP) through the synchronous broker.
      const bytes = loadWorkerImport(resolved, data.url, (request) => parentPort?.postMessage(request));
      if (bytes === undefined) {
        throw new Error(`importScripts: failed to load '${resolved}'`);
      }
      vm.runInContext(new TextDecoder().decode(bytes), ctx, { filename: resolved });
    }
  },
});
sandbox["onmessage"] = null;
sandbox["onerror"] = null;
sandbox["MessageEvent"] = MessageEvent;
sandbox["ErrorEvent"] = ErrorEvent;
sandbox["Event"] = Event;
sandbox["DOMException"] = DOMException;
sandbox["ImageData"] = makeImageDataConstructor(() => RealmPixelArray, (message) => new RealmTypeError(message));

installWindowListeners(sandbox, undefined, { reportException: reportError });
const closePromiseRealm = registerPromiseRealm(ctx, sandbox);
const dispatchGlobal = sandbox["dispatchEvent"] as (event: Event) => boolean;

installMessageChannel(sandbox, (callback) => setImmediate(() => {
  if (!closing) callback();
}), false);
const RealmTypeError = vm.runInContext("TypeError", ctx) as typeof TypeError;
workerWebSocket.bindRealm({ TypeError: RealmTypeError, ArrayBuffer: vm.runInContext("ArrayBuffer", ctx) as ArrayBufferConstructor });
const RealmPixelArray = vm.runInContext("Uint8ClampedArray", ctx) as Uint8ClampedArrayConstructor;
const RealmPromise = vm.runInContext("Promise", ctx) as PromiseConstructor;
const bitmapApi = createImageBitmapApi(() => RealmPromise, undefined, message => new RealmTypeError(message));
sandbox["ImageBitmap"] = bitmapApi.ImageBitmap;
sandbox["createImageBitmap"] = bitmapApi.createImageBitmap;
const RealmArray = vm.runInContext("Array", ctx) as ArrayConstructor;
const workerFontFamilies = new Map<string, WebFontDefinition[]>();
const fontRegistry: WebFontRegistry = {
  faces: [],
  findLocal: () => -1,
  useWebFonts: (_scope, definitions) => {
    workerFontFamilies.clear();
    for (const definition of definitions) {
      const family = definition.info.family;
      if (family === undefined || family === null) continue;
      const name = normalizeFontFamily(family);
      const matching = workerFontFamilies.get(name);
      if (matching === undefined) workerFontFamilies.set(name, [definition]);
      else matching.push(definition);
    }
  },
  matchingWebFonts: (families, selection, _scope, text) =>
    matchWebFontDefinitions(families, selection, text, (family) => workerFontFamilies.get(family)),
};
const fontScope = {};
const fontState = prepareWebFontState([], fontRegistry, data.url, fontScope, {
  brokerFontUrls: true,
  fetchBytes: (url) => workerFetch.fontBytes(url),
});
let fontReady: Promise<object> | undefined;
let fontCycle = -1;
const workerFonts = createFontFaceSet({
  create: (family, source, descriptors) => createScriptedWebFont(fontRegistry, fontScope, family, source, descriptors),
  fonts: (families, selection, text) => families === undefined ? documentWebFonts(fontRegistry, fontScope)
    : matchDocumentWebFonts(fontRegistry, fontScope, families, selection ?? {}, text ?? " "),
  set: (font, enabled) => setScriptedWebFont(fontRegistry, fontScope, font, enabled),
  status: () => fontState.pending().length > 0 ? "loading" : "loaded",
  ready: () => {
    const currentCycle = webFontLoadingCycle(fontRegistry, fontScope);
    if (fontReady === undefined || fontCycle !== currentCycle) {
      fontCycle = currentCycle;
      const settle = async (): Promise<object> => {
        let pending = fontState.pending();
        while (pending.length !== 0) {
          await Promise.all(pending);
          pending = fontState.pending();
        }
        return workerFonts.fonts;
      };
      fontReady = RealmPromise.resolve().then(settle);
    }
    return fontReady;
  },
}, {
  array: () => RealmArray,
  promise: () => RealmPromise,
  typeError: (message) => new RealmTypeError(message),
});
sandbox["FontFace"] = workerFonts.FontFace;
Object.defineProperty(sandbox, "fonts", { value: workerFonts.fonts, enumerable: true, configurable: true });
bindMessageRealm(sandbox, ctx);

interface GeneralFrame {
  t: "msg" | "nestedMsg" | "nestedError" | "moduleSource" | "fetchResult" | "fetchError";
  id?: number;
  packet?: MessagePacket;
  message?: string;
  details?: ErrorEventInit;
  source?: string | null;
  result?: WorkerFetchResult;
}
type Frame = GeneralFrame | WorkerSocketReply;

// ---- ESM graph for `type:"module"` workers --------------------------------
// The module graph is evaluated with `vm.SourceTextModule`; sources for
// imports are fetched through the PARENT (the page's worker source channel)
// so the virtual resource map / network stack still owns the bytes.

const SourceTextModuleCtor: typeof vm.SourceTextModule | undefined = (
  vm as unknown as { SourceTextModule?: typeof vm.SourceTextModule }
).SourceTextModule;
const moduleCache = new Map<string, vm.SourceTextModule>();
const moduleFetchWaiters = new Map<number, (source: string | null) => void>();
let moduleFetchSeq = 0;

function requestModuleSource(url: string): Promise<string | null> {
  return new Promise((resolve) => {
    const id = moduleFetchSeq++;
    moduleFetchWaiters.set(id, resolve);
    parentPort?.postMessage({ t: "moduleFetch", id, url });
  });
}

async function loadModule(url: string): Promise<vm.SourceTextModule> {
  const hit = moduleCache.get(url);
  if (hit !== undefined) return hit;
  if (SourceTextModuleCtor === undefined) {
    throw new Error("module workers require --experimental-vm-modules");
  }
  const source = url === data.url ? data.source : await requestModuleSource(url);
  if (source === null) throw new Error(`Failed to load module '${url}'`);
  const mod = new SourceTextModuleCtor(source, {
    identifier: url,
    context: ctx,
    initializeImportMeta: (meta) => {
      meta.url = url;
    },
    importModuleDynamically: (specifier, referrer) => {
      let resolved: string;
      try {
        resolved = new URL(specifier, referrer.identifier).href;
      } catch {
        throw new Error(`Cannot resolve module specifier '${specifier}' from '${referrer.identifier}'`);
      }
      // Dynamic import needs a LINKED module (V8 rejects unlinked ones).
      return instantiateModule(resolved);
    },
  });
  moduleCache.set(url, mod);
  return mod;
}

async function instantiateModule(url: string): Promise<vm.SourceTextModule> {
  const mod = await loadModule(url);
  if (mod.status === "unlinked") {
    await mod.link((specifier, referrer) => {
      let resolved: string;
      try {
        resolved = new URL(specifier, referrer.identifier).href;
      } catch {
        throw new Error(`Cannot resolve module specifier '${specifier}' from '${referrer.identifier}'`);
      }
      return loadModule(resolved);
    });
  }
  return mod;
}

// ---- Inbound dispatch (queued until the script/module graph is evaluated) --

const inboundQueue: Frame[] = [];
let ready = false;

const dispatchFrame = (frame: Frame): void => {
  if (frame.t === "socketHistory") { workerWebSocket.disconnectForHistory(); return; }
  if (frame.t === "socketOpened" || frame.t === "socketData" || frame.t === "socketClosed" || frame.t === "socketFailed") {
    workerSockets.accept(frame);
    return;
  }
  if (frame.t === "fetchResult" || frame.t === "fetchError") {
    workerFetch.accept({ ...frame, t: frame.t });
    return;
  }
  if (frame.t === "moduleSource") {
    const id = frame.id ?? -1;
    const resolve = moduleFetchWaiters.get(id);
    if (resolve !== undefined) {
      moduleFetchWaiters.delete(id);
      resolve(frame.source ?? null);
    }
    return;
  }
  if (frame.t === "nestedMsg") {
    if (frame.packet !== undefined) {
      const client = nestedClients.get(frame.id ?? -1);
      if (client === undefined || closing) disposeMessage(frame.packet);
      else client.dispatch(frame.packet);
    }
    return;
  }
  if (frame.t === "nestedError") {
    if (!closing) nestedClients.get(frame.id ?? -1)?.fail(frame.details ?? { message: frame.message ?? "Worker failed to load" });
    return;
  }
  if (frame.t !== "msg" || frame.packet === undefined) return;
  if (closing) {
    disposeMessage(frame.packet);
    return;
  }
  const ev = new MessageEvent("message", receiveWindowMessage(frame.packet, sandbox));
  ev._setTrusted(true);
  ev._setTarget(sandbox["self"] ?? sandbox);
  ev._setCurrentTarget(sandbox["self"] ?? sandbox);
  ev._setPhase(2);
  try {
    dispatchGlobal(ev);
  } finally {
    ev._setCurrentTarget(null);
    ev._setPhase(0);
  }
};

parentPort?.on("message", (frame: Frame) => {
  // Link/fetch replies are needed to FINISH evaluation — never queue them
  // behind the ready flag (that would deadlock the module graph or a
  // top-level fetch).
  if (frame.t === "moduleSource" || frame.t === "fetchResult" || frame.t === "fetchError" ||
      frame.t === "socketOpened" || frame.t === "socketData" || frame.t === "socketClosed" || frame.t === "socketFailed" || frame.t === "socketHistory") {
    dispatchFrame(frame);
    return;
  }
  if (!ready) {
    inboundQueue.push(frame);
    return;
  }
  dispatchFrame(frame);
});

function markReady(): void {
  ready = true;
  for (const frame of inboundQueue.splice(0)) dispatchFrame(frame);
}

// Top-level evaluation — an uncaught throw propagates to the parent's
// 'error' event (node worker_threads semantics), which the parent-side
// Worker maps onto `onerror`.
if (data.type === "module") {
  delete sandbox["importScripts"];
  void (async () => {
    const entry = await instantiateModule(data.url);
    await entry.evaluate();
    markReady();
  })().catch((error: unknown) => {
    // Surface as an uncaught error inside the worker thread.
    queueMicrotask(() => {
      throw error instanceof Error ? error : new Error(String(error));
    });
  });
} else {
  let script: vm.Script | undefined;
  try {
    script = new vm.Script(data.source, { filename: data.url });
  } catch (error) {
    reportError(error, true);
    closeWorker();
  }
  if (script !== undefined) {
    try {
      script.runInContext(ctx);
    } catch (error) {
      reportError(error);
    }
  }
  markReady();
}
