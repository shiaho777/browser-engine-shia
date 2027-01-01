/**
 * RFC 0032 — the parent-side `Worker` global.
 *
 * `new Worker(url, opts)` fetches the worker source through the document's
 * OWN subresource channel (initiator = the document, destination =
 * `"worker"`), CSP-checks it (`worker-src` → `script-src` → `default-src`),
 * then spawns a real `worker_threads` worker running
 * `dedicated-worker.ts` — a `vm` realm with a DedicatedWorkerGlobalScope.
 *
 * Inbound worker→parent messages are enqueued as TASKS on the page's
 * virtual event loop — they surface to guest `onmessage` handlers only
 * when the loop pumps (deterministic ordering; matches "queue a task" in
 * the spec). `terminate()` kills the thread and drops its pending inbound
 * tasks.
 *
 * The wire is framed (`{t:"msg", data}`), which also carries the nested
 * `Worker` broker: a worker realm's `new Worker(...)` sends `nestedOpen` to
 * this process, which owns the source channel/CSP and spawns the child
 * thread. `nestedPost`/`nestedClose`/`nestedMsg`/`nestedError` bridge the
 * two. Transfer lists ride every hop. Terminating a parent terminates the
 * whole nested subtree.
 */
import { Worker as NodeWorker } from "node:worker_threads";

import { ErrorEvent, Event, MessageEvent, type ErrorEventInit, type RawFetchResult } from "@browser-engine/guest";
import type { CspContext } from "./csp.js";
import type { VirtualEventLoop } from "./event-loop.js";
import { disposeMessage, messageTransferList, prepareWorkerMessage, receiveWindowMessage, type MessagePacket } from "./message-channel.js";
import { answerWorkerImport, type WorkerImportRequest } from "./worker-script-import.js";
import { decodeDataUrl } from "./images.js";
import { answerWorkerFetch, type WorkerFetchBroker, type WorkerFetchRequest } from "./worker-fetch.js";
import { WorkerSocketBroker, type WorkerSocketRequest, type WorkerWebSocketOptions } from "./worker-websocket.js";

/** Serialized worker fetch request (the page's fetch stack executes it). */
export interface WorkerFetchInit {
  readonly method?: string;
  readonly headers?: readonly (readonly [string, string])[];
  readonly body?: string | Uint8Array | null;
  readonly credentials?: string;
  readonly mode?: string;
  readonly redirect?: string;
}

/** Raw response handed back to the worker realm. */
export interface WorkerFetchResult {
  readonly status: number;
  readonly statusText: string;
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Uint8Array;
  readonly redirected: boolean;
  readonly type?: string;
}

type WorkerScriptSource = Uint8Array | { readonly bytes: Uint8Array; readonly url: string };

export function workerScriptBytes(source: WorkerScriptSource | undefined): Uint8Array | undefined {
  return source instanceof Uint8Array ? source : source?.bytes;
}

export interface WorkerGlobalDeps {
  /** The page's virtual loop — inbound messages enqueue as tasks. */
  readonly loop: VirtualEventLoop;
  /** The owning document's URL — base for worker-script resolution. */
  readonly documentUrl: string;
  readonly resolveBlob?: (url: string) => Uint8Array | undefined;
  readonly baseUrl?: () => string;
  readonly sandbox: () => Record<string, unknown>;
  readonly typeError: (message: string) => Error;
  /** Bytes channel for the worker script (destination "worker"). */
  readonly fetchWorkerSource: (url: string, entry?: boolean) => Promise<WorkerScriptSource | undefined>;
  /** The document's CSP — `worker-src`/`script-src` gate the spawn. */
  readonly csp: CspContext | null;
  /** Cleanup hook — the session runtime disposes live workers on teardown. */
  readonly registerWorker?: (dispose: () => void) => void;
  /** `fetch` from inside the worker, executed by the PAGE's stack (cookies,
   *  CSP `connect-src`, COEP) instead of raw undici in the thread. */
  readonly fetchInWorker?: WorkerFetchBroker;
  readonly webSocket?: WorkerWebSocketOptions;
  readonly registerWebSocketHistory?: (disconnect: () => void) => void;
  readonly fontResource?: (url: string) => Promise<Uint8Array | undefined>;
}

interface ParentWorker {
  postMessage: (...args: unknown[]) => void;
  terminate: () => void;
  onmessage: unknown;
  onmessageerror: unknown;
  onerror: unknown;
  addEventListener: (type: string, fn: unknown) => void;
  removeEventListener: (type: string, fn: unknown) => void;
}

type WorkerType = "classic" | "module";

type WorkerFrame =
  | { t: "msg"; packet: MessagePacket }
  | { t: "error"; details: ErrorEventInit; parse?: boolean }
  | { t: "moduleFetch"; id: number; url: string }
  | WorkerFetchRequest
  | WorkerSocketRequest
  | WorkerImportRequest
  | { t: "nestedOpen"; id: number; url: string; name: string; type: WorkerType }
  | { t: "nestedPost"; id: number; packet: MessagePacket }
  | { t: "nestedClose"; id: number };

interface NestedEntry {
  child: WorkerRuntime | null;
  pending: MessagePacket[];
  closed: boolean;
}

interface WorkerRuntime {
  readonly node: NodeWorker;
  readonly sockets: WorkerSocketBroker;
  readonly url: string;
  readonly children: Set<WorkerRuntime>;
  readonly nested: Map<number, NestedEntry>;
  parent: WorkerRuntime | null;
  dead: boolean;
  readonly onMessage: (packet: MessagePacket) => void;
  readonly onError: (details: ErrorEventInit, parse?: boolean) => void;
}

interface BrokerEnv {
  readonly fetchWorkerSource: WorkerGlobalDeps["fetchWorkerSource"];
  readonly csp: CspContext | null;
  readonly fetchInWorker?: WorkerFetchBroker;
  readonly webSocket?: WorkerWebSocketOptions;
  readonly fontResource?: WorkerGlobalDeps["fontResource"];
}

/** Normalize the page stack's RawFetchResult into the worker wire shape. */
export function toWorkerFetchResult(raw: RawFetchResult): WorkerFetchResult {
  const headers: Record<string, string> = {};
  const h = raw.headers as unknown;
  if (h !== null && typeof h === "object") {
    if (typeof (h as { entries?: unknown }).entries === "function") {
      for (const [k, v] of (h as { entries(): Iterable<[string, string]> }).entries()) {
        headers[String(k)] = String(v);
      }
    } else if (typeof (h as Iterable<unknown>)[Symbol.iterator] === "function" && !Array.isArray(h)) {
      for (const pair of h as Iterable<[string, string]>) headers[String(pair[0])] = String(pair[1]);
    } else {
      for (const [k, v] of Object.entries(h as Record<string, unknown>)) headers[k] = String(v);
    }
  }
  return {
    status: raw.status,
    statusText: raw.statusText ?? "",
    url: raw.url,
    headers,
    body: raw.body,
    redirected: raw.redirected === true,
    ...(raw.type !== undefined ? { type: raw.type } : {}),
  };
}

/** Drain a live response stream before handing bytes to the worker. */
export async function toWorkerFetchResultAsync(raw: RawFetchResult): Promise<WorkerFetchResult> {
  if (raw.bodyStream === undefined) return toWorkerFetchResult(raw);
  const chunks: Uint8Array[] = [];
  let total = 0;
  for await (const chunk of raw.bodyStream) {
    chunks.push(chunk);
    total += chunk.length;
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  const { bodyStream: _stream, ...rest } = raw;
  return toWorkerFetchResult({ ...rest, body });
}

/** `worker-src` → `child-src` → `script-src` → `default-src` (CSP3 chain —
 *  already encoded in csp.ts's FALLBACK table). */
function workerAllowed(csp: CspContext, url: string): boolean {
  return csp.check("worker", url).allowed;
}

function safePost(node: NodeWorker, frame: unknown): void {
  try {
    node.postMessage(frame);
  } catch {
    // The thread exited between the frame being produced and posted.
  }
}

function postPacket(node: NodeWorker, packet: MessagePacket, nestedId?: number): void {
  try {
    const frame = nestedId === undefined ? { t: "msg", packet } : { t: "nestedMsg", id: nestedId, packet };
    node.postMessage(frame, messageTransferList(packet));
  } catch {
    disposeMessage(packet);
  }
}

function terminateRuntime(rt: WorkerRuntime): void {
  if (rt.dead) return;
  rt.dead = true;
  rt.sockets.dispose();
  for (const c of [...rt.children]) terminateRuntime(c);
  rt.children.clear();
  for (const e of rt.nested.values()) {
    e.closed = true;
    for (const packet of e.pending) disposeMessage(packet);
    if (e.child !== null) terminateRuntime(e.child);
  }
  rt.nested.clear();
  rt.parent?.children.delete(rt);
  void rt.node.terminate();
}

function spawnWorkerRuntime(
  url: string,
  name: string,
  type: WorkerType,
  source: string,
  env: BrokerEnv,
  parent: WorkerRuntime | null,
  onMessage: WorkerRuntime["onMessage"],
  onError: WorkerRuntime["onError"],
): WorkerRuntime {
  const webSocket = { ...env.webSocket, initiator: url,
    opaqueInitiator: env.webSocket?.opaqueInitiator === true || new URL(url).origin === "null" };
  const node = new NodeWorker(new URL("./dedicated-worker.js", import.meta.url), {
    workerData: { source, url, name, type, socketInitiator: webSocket.initiator, socketOpaque: webSocket.opaqueInitiator },
    // `vm.SourceTextModule` (the ESM graph for module workers) is behind the
    // experimental flag; only module workers pay for enabling it.
    ...(type === "module"
      ? { execArgv: ["--experimental-vm-modules", "--no-warnings"] }
      : {}),
  });
  const rt: WorkerRuntime = {
    node,
    sockets: new WorkerSocketBroker(webSocket, reply => safePost(node, reply)),
    url,
    children: new Set(),
    nested: new Map(),
    parent,
    dead: false,
    onMessage,
    onError,
  };
  parent?.children.add(rt);
  node.on("message", (frame: WorkerFrame) => handleWorkerFrame(rt, frame, env));
  node.on("error", (error: unknown) => {
    if (!rt.dead) rt.onError({ message: error instanceof Error ? error.message : String(error), filename: url });
  });
  node.on("exit", () => {
    if (rt.dead) return;
    rt.dead = true;
    rt.sockets.dispose();
    for (const c of [...rt.children]) terminateRuntime(c);
    rt.children.clear();
    for (const e of rt.nested.values()) {
      e.closed = true;
      for (const packet of e.pending) disposeMessage(packet);
      if (e.child !== null) terminateRuntime(e.child);
    }
    rt.nested.clear();
    rt.parent?.children.delete(rt);
  });
  node.unref();
  return rt;
}

function handleWorkerFrame(rt: WorkerRuntime, frame: WorkerFrame, env: BrokerEnv): void {
  switch (frame.t) {
    case "msg":
      if (rt.dead) disposeMessage(frame.packet);
      else rt.onMessage(frame.packet);
      return;
    case "error":
      if (!rt.dead) rt.onError(frame.details, frame.parse);
      return;
    case "moduleFetch": {
      // Module imports use `script-src`, not the worker's own `worker-src`.
      if (env.csp !== null && !env.csp.check("script", frame.url).allowed) {
        safePost(rt.node, { t: "moduleSource", id: frame.id, source: null });
        return;
      }
      void env
        .fetchWorkerSource(frame.url)
        .then((source) => {
          const bytes = workerScriptBytes(source);
          safePost(rt.node, {
            t: "moduleSource",
            id: frame.id,
            source: bytes === undefined ? null : new TextDecoder().decode(bytes),
          });
        })
        .catch(() => {
          safePost(rt.node, { t: "moduleSource", id: frame.id, source: null });
        });
      return;
    }
    case "fetch":
      void answerWorkerFetch(frame, env.fetchInWorker, (reply) => safePost(rt.node, reply), env.fontResource);
      return;
    case "socketOpen":
    case "socketWrite":
    case "socketCookies":
    case "socketClose":
    case "socketAbort":
      if (!rt.dead) rt.sockets.accept(frame);
      return;
    case "importFetch": {
      void answerWorkerImport(frame, async (url) => env.csp !== null && !env.csp.check("script", url).allowed
        ? undefined : decodeDataUrl(url) ?? workerScriptBytes(await env.fetchWorkerSource(url)));
      return;
    }
    case "nestedOpen": {
      const id = frame.id;
      let resolved: string;
      try {
        resolved = new URL(frame.url, rt.url).href;
      } catch {
        safePost(rt.node, { t: "nestedError", id, message: `Invalid worker URL '${frame.url}'` });
        return;
      }
      // The worker inherits the owner's CSP — the page's policy is the only
      // one this process has (documented boundary: no worker-scoped policy).
      if (env.csp !== null && !workerAllowed(env.csp, resolved)) {
        safePost(rt.node, {
          t: "nestedError",
          id,
          message: `Refused to create a worker from '${resolved}' because it violates the document's Content Security Policy directive: "worker-src".`,
        });
        return;
      }
      const entry: NestedEntry = { child: null, pending: [], closed: false };
      rt.nested.set(id, entry);
      void env
        .fetchWorkerSource(resolved, true)
        .then((source) => {
          if (entry.closed) return;
          if (source === undefined) {
            rt.nested.delete(id);
            for (const packet of entry.pending) disposeMessage(packet);
            safePost(rt.node, {
              t: "nestedError",
              id,
              message: `Worker source '${resolved}' failed to load`,
            });
            return;
          }
          const child = spawnWorkerRuntime(
            source instanceof Uint8Array ? resolved : source.url,
            frame.name,
            frame.type,
            new TextDecoder().decode(workerScriptBytes(source)),
            env,
            rt,
            (packet) => postPacket(rt.node, packet, id),
            (details) => safePost(rt.node, { t: "nestedError", id, details }),
          );
          entry.child = child;
          for (const packet of entry.pending.splice(0)) postPacket(child.node, packet);
        })
        .catch((error: unknown) => {
          if (entry.closed) return;
          rt.nested.delete(id);
          for (const packet of entry.pending) disposeMessage(packet);
          safePost(rt.node, {
            t: "nestedError",
            id,
            message: error instanceof Error ? error.message : String(error),
          });
        });
      return;
    }
    case "nestedPost": {
      const entry = rt.nested.get(frame.id);
      if (entry === undefined) {
        disposeMessage(frame.packet);
        return;
      }
      if (entry.child === null) {
        entry.pending.push(frame.packet);
        return;
      }
      postPacket(entry.child.node, frame.packet);
      return;
    }
    case "nestedClose": {
      const entry = rt.nested.get(frame.id);
      if (entry === undefined) return;
      rt.nested.delete(frame.id);
      for (const packet of entry.pending) disposeMessage(packet);
      if (entry.child !== null) terminateRuntime(entry.child);
      else entry.closed = true;
      return;
    }
  }
}

/**
 * Install `Worker` into a document sandbox. Returns the constructor placed
 * on `sandbox["Worker"]`.
 */
export function makeWorkerCtor(deps: WorkerGlobalDeps): (url: unknown, opts?: unknown) => ParentWorker {
  return function Worker(this: unknown, url: unknown, opts?: unknown): ParentWorker {
    const opt = (opts ?? {}) as { type?: unknown; name?: unknown };
    const type: WorkerType =
      opt.type === undefined ? "classic" : opt.type === "module" ? "module" : "classic";
    if (opt.type !== undefined && opt.type !== "classic" && opt.type !== "module") {
      throw deps.typeError(
        `Worker type "${typeof opt.type === "string" ? opt.type : "unknown"}" is not a valid WorkerType`,
      );
    }
    const resolved = new URL(String(url), deps.baseUrl?.() ?? deps.documentUrl).href;
    const listeners = new Map<string, ((ev: unknown) => void)[]>();
    // The guest-facing handle — `onmessage`/`onerror` are plain properties
    // (setter detection isn't needed: we read them at dispatch time).
    const api: ParentWorker = {
      onmessage: null,
      onmessageerror: null,
      onerror: null,
      postMessage: (...args: unknown[]): void => {
        const packet = prepareWorkerMessage(args, deps.typeError);
        if (dead) {
          disposeMessage(packet);
          return;
        }
        if (sourceFailed) {
          disposeMessage(packet);
          return;
        }
        if (runtime === null) pendingOut.push(packet);
        else postPacket(runtime.node, packet);
      },
      terminate: (): void => {
        dead = true;
        if (runtime !== null) terminateRuntime(runtime);
        runtime = null;
        for (const packet of pendingOut.splice(0)) disposeMessage(packet);
        for (const { value } of pendingIn.splice(0)) {
          if ("portQueues" in value) disposeMessage(value);
        }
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
    let runtime: WorkerRuntime | null = null;
    let dead = false;
    let sourceFailed = false;
    // postMessage-before-spawn queues (spec: messages queue as tasks on the
    // worker's event loop — it hasn't started yet, so WE hold the queue).
    const pendingOut: MessagePacket[] = [];
    const pendingIn: { kind: "message" | "error"; value: MessagePacket | ErrorEventInit; parse: boolean }[] = [];
    let deliveryScheduled = false;
    const scheduleDelivery = (): void => {
      if (deliveryScheduled || pendingIn.length === 0) return;
      deliveryScheduled = true;
      deps.loop.setTimeout(() => {
        const entry = pendingIn.shift();
        if (entry === undefined) return;
        const { kind, value, parse } = entry;
        const sandbox = deps.sandbox();
        const ev = "portQueues" in value
          ? new MessageEvent("message", receiveWindowMessage(value, sandbox))
          : parse ? new Event("error", { cancelable: true }) : new ErrorEvent("error", { cancelable: true, filename: resolved, ...value });
        ev._setTarget(api);
        ev._setCurrentTarget(api);
        ev._setPhase(2);
        ev._setTrusted(true);
        const handler = kind === "message" ? api.onmessage : api.onerror;
        try {
          if (typeof handler === "function" && (handler as (e: unknown) => unknown).call(api, ev) === false) ev.preventDefault();
          for (const fn of [...(listeners.get(kind) ?? [])]) fn.call(api, ev);
          if (ev instanceof ErrorEvent) queueMicrotask(() => {
            const dispatchToWindow = sandbox?.["dispatchEvent"];
            if (!ev.defaultPrevented && typeof dispatchToWindow === "function") {
              (dispatchToWindow as (event: Event) => boolean)(new ErrorEvent("error", {
                cancelable: true, filename: ev.filename, lineno: ev.lineno, colno: ev.colno, message: ev.message, error: ev.error,
              }));
            }
          });
        } finally {
          ev._setPhase(0);
          ev._setCurrentTarget(null);
          queueMicrotask(() => {
            deliveryScheduled = false;
            scheduleDelivery();
          });
        }
      }, 0);
    };
    const dispatch = (kind: "message" | "error", value: MessagePacket | ErrorEventInit, parse = false): void => {
      if (dead) {
        if ("portQueues" in value) disposeMessage(value);
        return;
      }
      pendingIn.push({ kind, value, parse });
      scheduleDelivery();
    };

    // CSP `worker-src` chain — a refused spawn is an async `error` event,
    // not a constructor throw (spec: "fire an event named error").
    const allowed = deps.csp !== null ? workerAllowed(deps.csp, resolved) : true;
    if (!allowed) {
      sourceFailed = true;
      dispatch("error", {
        message: `Refused to create a worker from '${resolved}' because it violates the document's Content Security Policy directive: "worker-src".`,
      });
      return api;
    }

    // Register at CONSTRUCTION time — a disposed page must kill even a
    // still-fetching worker (registering post-spawn races the fetch).
    deps.registerWorker?.(() => api.terminate());
    deps.registerWebSocketHistory?.(() => {
      if (runtime === null || runtime.dead) return;
      const visit = (worker: WorkerRuntime): void => {
        worker.sockets.disconnectForHistory();
        for (const child of worker.children) visit(child);
      };
      visit(runtime);
    });

    const env: BrokerEnv = {
      fetchWorkerSource: deps.fetchWorkerSource,
      csp: deps.csp,
      ...(deps.fetchInWorker !== undefined ? { fetchInWorker: deps.fetchInWorker } : {}),
      ...(deps.webSocket !== undefined ? { webSocket: deps.webSocket } : {}),
      ...(deps.fontResource !== undefined ? { fontResource: deps.fontResource } : {}),
    };
    const entry = resolved.startsWith("blob:")
      ? Promise.resolve(deps.resolveBlob?.(resolved))
      : deps.fetchWorkerSource(resolved, true);
    void entry.then((source) => {
        if (dead) return;
        if (source === undefined) {
          sourceFailed = true;
          dispatch("error", {
            message: `Worker source '${resolved}' failed to load`,
          });
          for (const packet of pendingOut.splice(0)) disposeMessage(packet);
          return;
        }
        runtime = spawnWorkerRuntime(
          source instanceof Uint8Array ? resolved : source.url,
          typeof opt.name === "string" ? opt.name : "",
          type,
          new TextDecoder().decode(workerScriptBytes(source)),
          env,
          null,
          (packet) => dispatch("message", packet),
          (details, parse) => dispatch("error", details, parse),
        );
        // Flush queued outbound posts now that the thread exists.
        for (const packet of pendingOut.splice(0)) postPacket(runtime.node, packet);
      })
      .catch((error: unknown) => {
        sourceFailed = true;
        dispatch("error", {
          message: error instanceof Error ? error.message : String(error),
        });
        for (const packet of pendingOut.splice(0)) disposeMessage(packet);
      });
    return api;
  };
}
