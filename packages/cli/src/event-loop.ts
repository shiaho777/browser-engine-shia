import { moduleGraph } from "./module-graph.js";
/**
 * event-loop.ts — a deterministic event loop + async networking for real JS
 * (#4: the event-loop / network half of "be a real browser").
 *
 * The browser event loop is microtasks (promise reactions, `queueMicrotask`)
 * drained to empty after each macrotask, and macrotasks (timers) ordered by due
 * time. This module models exactly that on a VIRTUAL CLOCK so it is fully
 * deterministic and testable: real JavaScript (V8 via `node:vm`) schedules work
 * through `setTimeout` / `queueMicrotask` / `fetch`, those callbacks mutate the
 * live {@link FineSession} DOM, and {@link EventDrivenRun} drains the loop to a
 * fixed point — exactly the ordering a browser guarantees (all microtasks
 * before the next timer).
 *
 * Networking is an injected, deterministic resolver (a `url → body` map — the
 * same shape the resource loader uses), surfaced to scripts as a `fetch()`
 * returning a thenable `Response` with `.text()`. No real sockets: the resolver
 * is the seam where a real transport would plug in. The async DATA FLOW
 * (fetch → promise reaction → DOM mutation → re-render) is real and ordered.
 */
import { installIdleCallbacks } from "./idle-callbacks.js";
import vm from "node:vm";
import { mediaTaskDepth, runMediaTask } from "./media-task.js";
import { webcrypto } from "node:crypto";
import { MIMEType } from "node:util";

import { canvasKitIfReady, deferCanvasKitInitialization, loadCanvasKit } from "@browser-engine/backend";
import type { DomNode, NodeId } from "@browser-engine/ir";
import { decodeXmlDocument } from "@browser-engine/html-parser";

import { FineSession, type DocumentIsolation } from "./fine.js";
import { CSS } from "./css-supports.js";
import { SecurityPolicyViolationEvent, type CspContext } from "./csp.js";
import { createMatchMedia } from "./match-media.js";
import { BROWSER_LANGUAGES, createMediaPreferences } from "./preferences.js";
import { makeWorkerCtor, toWorkerFetchResultAsync, workerScriptBytes, type WorkerGlobalDeps } from "./worker-global.js";
import type { WorkerFetchBroker } from "./worker-fetch.js";
import type { WorkerWebSocketOptions } from "./worker-websocket.js";
import { bindMessageRealm, disposeMessageRealm, installMessageChannel } from "./message-channel.js";
import { makeSharedWorkerCtor, SharedWorkerRegistry } from "./shared-worker-global.js";
import { buildDocumentApi, type ActivationInit } from "./script.js";
import { createServiceWorkerContainer, installServiceWorkerGlobals } from "./service-worker.js";
import { BROWSER_USER_AGENT, defaultFetch, documentBaseUrl, type FetchFn } from "./loader.js";
import { installResourceTiming, ResourceTimingTimeline } from "./resource-timing.js";
import { checkVirtualPreflight, filterVirtualCors, virtualCorsOrigin, virtualResourceBytes, virtualResourceResponse, type VirtualResource } from "./virtual-fetch.js";
import { isXmlMimeType, xhrResponseDocument } from "./xml-document.js";
import { installWindowScrollOffsets, installWindowViewport } from "./window-viewport.js";
import { dispatchWindowListeners, installWindowListeners, resetWindowListeners } from "./window-events.js";
import { mutedScriptErrors, registerPromiseRealm, withMutedScriptErrors } from "./promise-events.js";
export { registerPromiseRealm } from "./promise-events.js";
import { runInDocument, viewForDocument } from "./document-execution.js";
import { bindStorageRealm, disconnectDocumentStorage, documentStorage, type StorageAreaLike } from "./storage-api.js";
import {
  coerceGuestString,
  makeBlobClass,
  makeFileClass,
  getGuestBlobData,
  ObjectUrlRegistry,
  makeFetchApi,
  adaptResponseLike,
  bodyToBytes,
  DOMException,
  UIEvent as GuestUIEvent,
  MouseEvent as GuestMouseEvent,
  PointerEvent as GuestPointerEvent,
  KeyboardEvent as GuestKeyboardEvent,
  FocusEvent as GuestFocusEvent,
  InputEvent as GuestInputEvent,
  WheelEvent as GuestWheelEvent,
  CompositionEvent as GuestCompositionEvent,
  ErrorEvent,
  PromiseRejectionEvent,
  type FetchApi,
  type NormalizedRequest,
  type RawFetchResult,
  type WsTransport,
  type CookieJar,
  type AddressSpace,
  type HstsStore,
  mixedContentVerdict,
  isPotentiallyTrustworthyUrl,
  integrityMatches,
  createBrowserNetworkStack,
  networkStackToBrowserFetch,
} from "@browser-engine/guest";

export type GuestBrowserFetch = (
  input: unknown,
  init?: unknown,
  initiatorType?: string,
) => Promise<{
  ok: boolean;
  status: number;
  url: string;
  headers: { get: (name: unknown) => string | null; has: (name: unknown) => boolean };
  text: () => Promise<string>;
  json: () => Promise<unknown>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}>;

export interface ScriptNetworkOptions {
  readonly initiallyHidden?: boolean;
  readonly deferCanvasKit?: boolean;
  readonly documentLoadSignal?: AbortSignal;
  readonly addressSpace?: AddressSpace;
  readonly browserFetch?: GuestBrowserFetch;
  readonly resourceTiming?: ResourceTimingTimeline;
  readonly hsts?: HstsStore;
  readonly fetchModule?: FetchFn;
  readonly fetchDynamicScript?: (
    url: string,
    options: { readonly crossOrigin?: string; readonly referrerPolicy?: string },
  ) => Promise<Uint8Array | undefined>;
  readonly scriptMutedErrors?: (url: string) => boolean | undefined;
  /**
   * RFC 0022: raw-socket transport for guest `new WebSocket(...)` —
   * `nodeWsTransport()` for real TCP/TLS, `createWsLoopback()` for tests.
   * Unset ⇒ sockets fail closed (error + 1006 close events, spec-shaped).
   */
  readonly wsTransport?: WsTransport;
  /** RFC 0022: cookie jar attached to the WebSocket upgrade request. */
  readonly cookieJar?: CookieJar;
  /**
   * Keep guest intervals alive after the initial flush so a host can keep
   * pumping the returned `drain`/`flushAsync` hooks for continuous rendering.
   * Live handles are unref'd so they never hold the host process open.
   */
  readonly keepAlive?: boolean;
  readonly deferDocumentEvents?: boolean;
  readonly deferWindowLoad?: () => boolean;
  readonly observeStylesheetLoads?: (
    dispatch: (id: NodeId, event: "load" | "error") => void,
    schedule: (job: Promise<() => void>) => () => void,
  ) => void | Promise<void>;
  /**
   * Aligned with `sources` (external scripts may be interleaved): the <script>
   * element node executing each source, or null when unknown. Drives
   * `document.currentScript`.
   */
  readonly scriptNodeIds?: readonly (import("@browser-engine/ir").NodeId | null)[];
  /** Shared holder the document API reads for `document.currentScript`. */
  readonly currentScriptBox?: { current: import("@browser-engine/ir").NodeId | null };
  /**
   * Aligned with `sources`: the URL each source came from (inline = null),
   * used as the vm filename so guest stack frames identify the script.
   */
  readonly scriptUrls?: readonly (string | null)[];
  /** RFC 0013: iframe nodeId → child context window proxy (contentWindow). */
  readonly frameLookup?: (nodeId: import("@browser-engine/ir").NodeId) => unknown;
  /**
   * RFC 0010: the session's navigation bridge. When present, the sandbox's
   * `location`/`history` become LIVE objects delegating here (real
   * navigations, real pushState). Absent ⇒ the legacy static stubs.
   */
  readonly sessionHost?: NavigationHost;
  /**
   * RFC 0010: session-scoped storage to install as `localStorage`/
   * `sessionStorage`. Absent ⇒ fresh per-boot memory stores (harness paths).
   */
  readonly storage?: SessionStorageBag;
  /**
   * Live viewport geometry getter (IntersectionObserver root bounds; scroll
   * offsets move the viewport in document space between evaluations).
   */
  readonly viewport?: () => {
    readonly width: number;
    readonly height: number;
    readonly scrollY: number;
  };
  /**
   * RFC 0027: the document's CSP context. `connect-src` gates guest
   * `fetch`/XHR/WebSocket targets, `script-src` gates dynamic `<script>`
   * injection, and `style-src`/`style-src-attr` flow through the session's
   * cascade gate. Absent ⇒ no policy (the default for harness paths).
   */
  readonly csp?: import("./csp.js").CspContext | null;
  /**
   * RFC 0032: the dedicated worker-script byte channel — `destination:
   * "worker"`, `mode: "same-origin"`, `credentials: "same-origin"` per
   * Fetch §"fetch a classic worker script" (classic worker URLs are
   * same-origin-restricted). Absent ⇒ the runner's generic `fetchFn`.
   */
  readonly fetchWorkerSource?: WorkerGlobalDeps["fetchWorkerSource"];
  /**
   * RFC 0033: `drawImage(imgEl)` source resolution — element NodeId → the
   * decoded pixels the page's resource pass produced. Absent ⇒ `<img>`
   * sources draw nothing (canvas/canvas sources still work).
   */
  readonly canvasImageSource?: (nodeId: import("@browser-engine/ir").NodeId) => import("@browser-engine/ir").DecodedImage | undefined;
  readonly fetchElementImage?: import("./script.js").DocumentApiOptions["fetchElementImage"];
  readonly readCachedImage?: import("./script.js").DocumentApiOptions["readCachedImage"];
  readonly hasImageResource?: import("./script.js").DocumentApiOptions["hasImageResource"];
  /**
   * RFC 0034: the session's service-worker registry — installs
   * `navigator.serviceWorker` (a real container: register/ready/controller/
   * message events) and lets `respondWith` interception see this page.
   * Absent ⇒ `navigator.serviceWorker` is undefined.
   */
  readonly serviceWorkerRegistry?: import("./service-worker.js").ServiceWorkerRegistry;
  /**
   * RFC 0042: the shared-worker registry — one instance per network stack /
   * browsing-context tree so same-(url,name) connects share one realm.
   * Absent ⇒ a per-session registry (intra-page sharing still works).
   */
  readonly sharedWorkerRegistry?: import("./shared-worker-global.js").SharedWorkerRegistry;
  /**
   * RFC 0042: the shared worker-script byte channel — `destination:
   * "sharedworker"`, `mode: "same-origin"`. Absent ⇒ fetchWorkerSource, then
   * the runner's generic fetchFn.
   */
  readonly fetchSharedWorkerSource?: (url: string) => Promise<Uint8Array | undefined>;
  /**
   * RFC 0035: the document's media engine (`<video>`/`<audio>` — fetch,
   * probe, playback clock). The runner binds dispatch + the loop clock;
   * element wrappers get the HTMLMediaElement surface.
   */
  readonly media?: import("./media.js").MediaEngine;
}

export type NavigationDocument = Pick<FineSession,
  "geometryEpoch" | "baseUrl" | "requestUrl" | "dom" | "fontRevision" | "styleEffectRevision" | "layoutStyleEffectRevision" | "navigationScrollY" | "setDocumentUrl" | "setFragmentTarget" | "scrollToFragment" |
  "bindScrollIntoViewParent" | "scrollEmbeddedTargetIntoView" | "layoutSnapshot" | "preparedLayout" | "publishTextLayout" | "setEmbeddedContent" | "onMutation" |
  "hasLayoutStyles" | "mediaEnvironment" | "setEmbeddingViewportReader" | "refreshEmbeddingViewport" | "paintStyleEffectNodes" | "acknowledgePaintStyleEffects">;

/**
 * The session's navigation bridge (RFC 0010) — a structural interface so the
 * app layer's `SessionHost` satisfies it without a dependency edge. Guest
 * `location`/`history` delegate to these methods; navigation intent is queued
 * asynchronously (real navigation happens after the current task).
 */
export interface NavigationHost {
  readonly windowName?: string;
  setWindowName?(name: string): void;
  /** The committed document URL — `location.href` reads this live. */
  currentUrl: string;
  /** `history.state` — mutated synchronously by pushState/replaceState. */
  currentState: unknown;
  scrollRestoration: "auto" | "manual";
  readonly historyLength: number;
  /**
   * Commit a new document URL before its scripts run — the host reflects the
   * NEW page during boot (guest `location.assign` resolves against it).
   */
  commit(url: string, state?: unknown, document?: NavigationDocument | null): void;
  publishWindow?(document: NavigationDocument, window: object, globals: Record<string, unknown>, dispose: () => void,
    elementFor: (id: NodeId) => object | null): void;
  hasDocumentView?(document: NavigationDocument): boolean;
  windowViewFor?(requester: NavigationDocument): object | null;
  setDocumentCsp?(csp: import("./csp.js").CspContext | null, addressSpace?: AddressSpace): void;
  setOpenerPolicy?(policy: import("@browser-engine/guest").Coop, reportOnly?: import("@browser-engine/guest").ReportOnlyPolicy<import("@browser-engine/guest").Coop>): void;
  reportOpenerAccess?: ((property: string) => void) | undefined;
  readonly parentWindow?: unknown;
  readonly topWindow?: unknown;
  credentialless?: boolean;
  activate?(): void;
  assign(url: string): void;
  replace(url: string): void;
  /**
   * RFC 0011: activation-behavior sink — a/area clicks and form submissions.
   * `init` carries target/method/body; the host applies target dispatch
   * (_blank/_parent/_top) and queues the intent. Optional: absent ⇒
   * activation falls back to assign semantics.
   */
  submit?(url: string, init?: ActivationInit): void;
  submitFromDocument?: NonNullable<NavigationHost["submit"]>;
  navigateTarget?(url: string, target: string, init?: ActivationInit): void;
  reload(): void;
  setHash(fragment: string): void;
  back(): void;
  forward(): void;
  go(delta?: number): void;
  pushState(state: unknown, url?: string | null): void;
  replaceState(state: unknown, url?: string | null): void;
  /**
   * `window.open(url, target, features)` — synchronous: returns the opened
   * navigable's WindowProxy, or null (noopener/remote/unavailable).
   */
  openWindow?(
    url: string | undefined,
    target: string | undefined,
    features: string | undefined,
  ): unknown;
  /**
   * The realm's own `window` object — set by installNavigationGlobals so
   * `window.open(url,'_self')` can return the identical proxy (spec: _self's
   * WindowProxy IS the caller's own).
   */
  selfWindow?: unknown;
  /** `window.close()` — gated on scriptOpened inside the host (spec). */
  closeWindow?(): void;
  postMessageRemote?(
    targetTabId: number,
    data: unknown,
    targetOrigin?: unknown,
    transfer?: unknown,
  ): void;
  /** The opener tab's id — null ⇒ `window.opener` is null (noopener/none). */
  openerTabId?: number | null;
  openerDisowned?: boolean;
  /** `window.focus()` — asks the shell to activate this tab. */
  focusWindow?(): void;
  /** `opener.focus()`/`e.source.focus()` — activate a REMOTE tab. */
  focusRemote?(targetTabId: number): void;
}

/** The Web Storage shape the sandbox exposes (structural — StorageImpl-compatible). */
/** Session-provided storage pair (RFC 0010). */
export interface SessionStorageBag {
  readonly localStorage: StorageAreaLike;
  readonly sessionStorage: StorageAreaLike;
}

/** The outcome of an event-driven run: work performed + DOM mutations. */
export interface EventDrivenRun {
  /** Microtasks drained. */
  readonly microtasks: number;
  /** Timer callbacks fired. */
  readonly timers: number;
  /** Animation frames flushed (`requestAnimationFrame` callbacks). */
  readonly frames: number;
  /** DOM mutations performed across the whole run. */
  readonly mutations: number;
  /** A top-level error from the initial synchronous script, if any. */
  readonly error: string | null;
  readonly disposed?: boolean;
  readonly finishDocumentStartup?: () => void;
  readonly waitForDocumentWork?: <T>(work: Promise<T>) => Promise<T | undefined>;
  readonly sandbox?: Record<string, unknown>;
  readonly context?: import("node:vm").Context;
  readonly window?: object;
  readonly getMutations?: () => number;
  readonly drain?: (deadline?: number) => void | Promise<void>;
  readonly setHidden?: (hidden: boolean) => void;
  readonly nextTaskAt?: () => number | undefined;
  readonly ordinaryTaskDelay?: () => number;
  readonly frameInProgress?: () => boolean;
  readonly flushAsync?: (maxMs?: number, maxFrames?: number, afterDrain?: boolean) => Promise<void>;
  readonly flushInput?: () => Promise<void>;
  readonly completeDocumentLoading?: () => Promise<void>;
  readonly completeWindowLoading?: () => Promise<void>;
  readonly scriptsFailed?: number;
  readonly publishDocumentScrollRange?: ReturnType<typeof buildDocumentApi>["publishDocumentScrollRange"];
  readonly updateDocumentScroll?: ReturnType<typeof buildDocumentApi>["updateDocumentScroll"];
  readonly scrollState?: ReturnType<typeof buildDocumentApi>["scrollState"];
  readonly replaceText?: ReturnType<typeof buildDocumentApi>["replaceText"];
  readonly publishImage?: ReturnType<typeof buildDocumentApi>["publishImage"];
  readonly publishImageFailure?: ReturnType<typeof buildDocumentApi>["publishImageFailure"];
  readonly observeImageRequest?: ReturnType<typeof buildDocumentApi>["observeImageRequest"];
  /** RFC 0032: terminate every dedicated worker this document spawned —
   *  worker threads survive page teardown otherwise (unref'd ≠ collected). */
  readonly disposeWorkers?: () => void;
  readonly disconnectWebSocketsForHistory?: () => void;
  /**
   * RFC 0033: rasterize every live `<canvas>`'s op log to its current
   * bitmap — the paint path pulls this lazily per frame.
   */
  readonly canvasBitmaps?: () => ReadonlyMap<import("@browser-engine/ir").NodeId, import("@browser-engine/ir").DecodedImage>;
  /**
   * RFC 0011: dispatch a UI click at a DOM node — identical to `el.click()`
   * (event + activation behavior). Lets the host's hit-tested clicks honor
   * listeners/preventDefault.
   */
  readonly clickElement?: ReturnType<typeof buildDocumentApi>["clickElement"];
  /** RFC 0013: dispatch an event at an element (iframe `load`, …). */
  readonly dispatchElementEvent?: (
    nodeId: import("@browser-engine/ir").NodeId,
    type: string,
    init?: Record<string, unknown>,
  ) => void;
  /**
   * RFC 0020: the host's UI-input synthesis surface — real pointer/mouse/
   * keyboard/focus/tab sequences through the shared dispatch machinery.
   */
  readonly ui?: {
    readonly pointerMove: ReturnType<typeof buildDocumentApi>["ui"]["pointerMove"];
    readonly pointerButton: ReturnType<typeof buildDocumentApi>["ui"]["pointerButton"];
    readonly wheel: ReturnType<typeof buildDocumentApi>["ui"]["wheel"];
    readonly clipboard: ReturnType<typeof buildDocumentApi>["ui"]["clipboard"];
    readonly finishCut: ReturnType<typeof buildDocumentApi>["ui"]["finishCut"];
    readonly pointerBoundary: ReturnType<typeof buildDocumentApi>["ui"]["pointerBoundary"];
    readonly click: (nodeId: import("@browser-engine/ir").NodeId, init?: Record<string, unknown>) => void;
    readonly contextMenu: (nodeId: import("@browser-engine/ir").NodeId, init?: Record<string, unknown>) => void;
    readonly dblClick: (nodeId: import("@browser-engine/ir").NodeId, init?: Record<string, unknown>) => void;
    readonly selectOption: (nodeId: import("@browser-engine/ir").NodeId, optionId: import("@browser-engine/ir").NodeId) => void;
    readonly key: ReturnType<typeof buildDocumentApi>["ui"]["key"];
    readonly scrollKey: ReturnType<typeof buildDocumentApi>["ui"]["scrollKey"];
    readonly tab: (dir: 1 | -1) => void;
    readonly insertText: ReturnType<typeof buildDocumentApi>["ui"]["insertText"];
    readonly compositionStart: () => void;
    readonly compositionUpdate: ReturnType<typeof buildDocumentApi>["ui"]["compositionUpdate"];
    readonly compositionEnd: (data?: string) => void;
    readonly compositionTargetId: ReturnType<typeof buildDocumentApi>["ui"]["compositionTargetId"];
    readonly focusedId: () => import("@browser-engine/ir").NodeId | null;
  };
}

/** A minimal Promise-shaped thenable scheduled on the virtual loop's microtasks. */
class Thenable<T> {
  #value: T | undefined;
  #error: unknown;
  #settled = false;
  #failed = false;
  readonly #cbs: ((v: T) => void)[] = [];
  readonly #rcbs: ((e: unknown) => void)[] = [];
  constructor(private readonly loop: VirtualEventLoop) {}

  resolve(value: T): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#value = value;
    for (const cb of this.#cbs) this.loop.microtask(() => cb(value));
    this.#cbs.length = 0;
    this.#rcbs.length = 0;
  }

  reject(reason: unknown): void {
    if (this.#settled) return;
    this.#settled = true;
    this.#failed = true;
    this.#error = reason;
    for (const cb of this.#rcbs) this.loop.microtask(() => cb(reason));
    this.#cbs.length = 0;
    this.#rcbs.length = 0;
  }

  then(onFulfilled: (v: T) => unknown, onRejected?: (e: unknown) => unknown): Thenable<unknown> {
    const next = new Thenable<unknown>(this.loop);
    const run = (v: T): void => {
      const result = onFulfilled(v);
      if (result instanceof Thenable) {
        result.then((r) => next.resolve(r), (e) => next.reject(e));
      } else {
        next.resolve(result);
      }
    };
    const runRejected = (e: unknown): void => {
      if (onRejected === undefined) {
        next.reject(e);
        return;
      }
      const result = onRejected(e);
      if (result instanceof Thenable) {
        result.then((r) => next.resolve(r), (e2) => next.reject(e2));
      } else {
        next.resolve(result);
      }
    };
    if (this.#settled) {
      if (this.#failed) this.loop.microtask(() => runRejected(this.#error));
      else this.loop.microtask(() => run(this.#value as T));
    } else {
      this.#cbs.push(run);
      this.#rcbs.push(runRejected);
    }
    return next;
  }

  catch(onRejected: (e: unknown) => unknown): Thenable<unknown> {
    return this.then((v) => v, onRejected);
  }

  finally(fn: () => unknown): Thenable<T> {
    const next = new Thenable<T>(this.loop);
    const run = (v: T): void => {
      fn();
      next.resolve(v);
    };
    const runRejected = (e: unknown): void => {
      fn();
      next.reject(e);
    };
    if (this.#settled) {
      if (this.#failed) this.loop.microtask(() => runRejected(this.#error));
      else this.loop.microtask(() => run(this.#value as T));
    } else {
      this.#cbs.push(run);
      this.#rcbs.push(runRejected);
    }
    return next;
  }
}

interface Timer {
  readonly id: number;
  readonly due: number;
  readonly fn: () => void;
  readonly media?: boolean;
  readonly posted?: boolean;
  readonly domTask?: boolean;
  readonly recurring?: boolean;
  readonly costKey?: object;
  readonly source?: readonly string[];
}

function beforeTimer(a: Timer, b: Timer): boolean {
  return a.due < b.due || a.due === b.due && a.id < b.id;
}

class TimerQueue {
  readonly heap: Timer[] = [];
  #index: Map<number, number> | undefined;

  get first(): Timer | undefined { return this.heap[0]; }

  #put(at: number, timer: Timer): void {
    this.heap[at] = timer;
    this.#index?.set(timer.id, at);
  }

  #rise(index: number, timer: Timer): void {
    while (index > 0) {
      const parent = (index - 1) >>> 1;
      const prior = this.heap[parent]!;
      if (!beforeTimer(timer, prior)) break;
      this.#put(index, prior);
      index = parent;
    }
    this.#put(index, timer);
  }

  push(timer: Timer): void {
    if (this.heap.length === 8 && !this.#index) {
      this.#index = new Map<number, number>();
      for (let i = 0; i < this.heap.length; i++) this.#index.set(this.heap[i]!.id, i);
    }
    this.#rise(this.heap.length, timer);
  }

  remove(id: number): boolean {
    let index = 0;
    if (this.heap[0]?.id !== id) {
      if (this.#index) {
        const found = this.#index.get(id);
        if (found === undefined) return false;
        index = found;
      } else {
        while (++index < this.heap.length && this.heap[index]!.id !== id) continue;
        if (index >= this.heap.length) return false;
      }
    }
    if (this.heap.length <= 4) this.#index = undefined;
    else this.#index?.delete(id);
    const tail = this.heap.pop()!;
    if (tail.id === id) return true;
    if (beforeTimer(tail, this.heap[index]!)) {
      this.#rise(index, tail);
      return true;
    }
    for (;;) {
      let child: number = index * 2 + 1;
      if (child >= this.heap.length) break;
      if (child + 1 < this.heap.length && beforeTimer(this.heap[child + 1]!, this.heap[child]!)) child++;
      if (!beforeTimer(this.heap[child]!, tail)) break;
      this.#put(index, this.heap[child]!);
      index = child;
    }
    this.#put(index, tail);
    return true;
  }
}

/** A virtual-clock event loop: microtask FIFO + due-ordered macrotask timers. */
export class VirtualEventLoop {
  readonly #microtasks: ((() => void) | undefined)[] = [];
  #microtaskHead = 0;
  readonly #ordinary = new TimerQueue();
  readonly #periodic = new TimerQueue();
  readonly #media = new TimerQueue();
  readonly #loading = new TimerQueue();
  readonly #posted = new TimerQueue();
  readonly #dom = new TimerQueue();

  #earliestOrdinary(skipPosted = false, skipDom = false, skipTimer = false, skipInterval = false): Timer | undefined {
    const timeout = skipTimer ? undefined : this.#ordinary.first;
    const periodic = skipTimer || skipInterval ? undefined : this.#periodic.first;
    const ordinary = periodic && (!timeout || beforeTimer(periodic, timeout)) ? periodic : timeout;
    const posted = skipPosted ? undefined : this.#posted.first;
    const next = posted && (!ordinary || beforeTimer(posted, ordinary)) ? posted : ordinary;
    const dom = skipDom ? undefined : this.#dom.first;
    return dom && (!next || beforeTimer(dom, next)) ? dom : next;
  }

  #earliest(skipInterval = false): Timer | undefined {
    const ordinary = this.#earliestOrdinary(false, false, false, skipInterval);
    const media = this.#media.first;
    return media && (!ordinary || beforeTimer(media, ordinary)) ? media : ordinary;
  }
  readonly #intervals = new Set<number>();
  #hidden = false;
  #frameContinuation: {
    before: (() => void)[];
    ids?: number[];
    after?: (() => void)[];
    index: number;
    timestamp: number;
  } | undefined;
  #beforeFrame: (() => void)[] = [];
  #afterFrame: (() => void)[] = [];
  #raf = new Map<number, { cb: (t: number) => void; source?: readonly string[] }>();
  #clock = 0;
  /**
   * Wall-clock anchor for runs whose transport is REAL (keepAlive site
   * sessions): a timer must not fire before its delay has ACTUALLY elapsed,
   * or a page's 120s chunk-load timeout fires the instant the queue is
   * otherwise empty — while the host network is still mid-flight. Purely
   * virtual runs (tests) leave this off for determinism.
   */
  readonly #realTime: boolean;
  readonly #traceCallbacks: boolean;
  taskTimeline?: ResourceTimingTimeline;
  readonly #traceSources: boolean;
  readonly #enqueueMicrotask: ((fn: () => void) => void) | undefined;
  readonly #onTaskQueued: (() => void) | undefined;
  readonly #startedAtMs: number;
  readonly #timerCosts = new WeakMap<object, number>();
  readonly #callbackCosts = new WeakMap<(t: number) => void, number>();
  #nextFrameAt = 0;
  #periodicWakeAt = 0;
  #intervalWork = 0;
  #intervalOverrun = 0;
  #lastIntervalId = 0;
  #frameSinceTimer = false;
  #frameAfterSlowTask = false;
  #deferredFrameForTimers = false;
  #yieldedBeforeOrdinary = false;
  #nextTimerId = 1;
  #nextRafId = 1;
  #onFrame: ((now: number) => void) | undefined;
  #frameWork: (() => boolean) | undefined;
  #onUncaught: ((error: unknown) => void) | undefined;
  microtaskCount = 0;
  timerCount = 0;
  frameCount = 0;

  constructor(options: { realTime?: boolean; enqueueMicrotask?: (fn: () => void) => void; onTaskQueued?: () => void } = {}) {
    this.#realTime = options.realTime === true;
    this.#traceCallbacks = this.#realTime && process.env["SHIA_TASK_TRACE_DETAILS"] === "1";
    this.#traceSources = this.#traceCallbacks && process.env["SHIA_TASK_TRACE_SOURCE"] === "1";
    this.#enqueueMicrotask = options.enqueueMicrotask;
    this.#onTaskQueued = options.onTaskQueued;
    this.#startedAtMs = performance.now();
  }

  /** Real milliseconds elapsed since the loop started (0 when not real-time). */
  get #realElapsedMs(): number {
    return this.#realTime ? performance.now() - this.#startedAtMs : Number.POSITIVE_INFINITY;
  }

  frameInProgress(): boolean {
    return !this.#hidden && this.#frameContinuation !== undefined;
  }

  ordinaryTaskDelay(): number {
    if (!this.#realTime) return 0;
    return Math.max(0, this.now() - (this.#earliestOrdinary()?.due ?? Infinity));
  }

  #reserveForFrame(id: number, cost: number): boolean {
    return id !== this.#lastIntervalId && cost >= 2 && this.#intervalWork >= 2 && this.#intervalWork + cost > 6;
  }

  nextTaskAt(): number | undefined {
    if (!this.#realTime) return undefined;
    const frame = this.#hasFrameWork() ? this.#nextFrameAt : Infinity;
    const first = this.#earliest();
    let due = Math.min(frame, first?.due ?? Infinity);
    if (frame !== Infinity && first?.recurring && first.costKey && !this.#frameContinuation) {
      const cost = this.#timerCosts.get(first.costKey);
      if (cost !== undefined) {
        const start = Math.max(due, this.#periodicWakeAt);
        const wake = this.#reserveForFrame(first.id, cost) || !this.#frameSinceTimer && start + cost > frame ? frame : start;
        due = Math.min(frame, wake, this.#ordinary.first?.due ?? Infinity,
          this.#posted.first?.due ?? Infinity, this.#dom.first?.due ?? Infinity, this.#media.first?.due ?? Infinity);
      }
    }
    return Number.isFinite(due) ? performance.timeOrigin + this.#startedAtMs + due : undefined;
  }

  /**
   * Report uncaught errors from timer/rAF callbacks without aborting the loop
   * (HTML: an exception in a timer task reports to the global error handler
   * and the task completes).
   */
  onUncaught(handler: (error: unknown) => void): void {
    this.#onUncaught = handler;
  }

  #runGuarded(fn: () => void): void {
    try {
      fn();
    } catch (e) {
      if (this.#onUncaught === undefined) throw e;
      this.#onUncaught(e);
    }
  }

  #scheduledSource(): { source?: readonly string[] } {
    if (!this.#traceSources) return {};
    const source: string[] = [];
    const internal: string[] = [];
    for (const line of new Error().stack?.split("\n") ?? []) {
      const frame = line.trim();
      const match = /(https?:\/\/[^\s)]+):(\d+):(\d+)\)?$/.exec(frame);
      if (match === null && internal.length < 3) {
        const engine = /\/packages\/([^/]+)\/dist\/([^\s)]+):(\d+):(\d+)\)?$/.exec(frame);
        if (engine !== null && !frame.includes("#scheduledSource")) internal.push(`${engine[1]}/${engine[2]}:${engine[3]}:${engine[4]}`);
      }
      if (match === null) continue;
      try {
        const url = new URL(match[1]!);
        source.push(`${url.origin}${url.pathname}:${match[2]}:${match[3]}`);
      } catch { continue; }
      if (source.length === 3) break;
    }
    return source.length !== 0 ? { source } : internal.length !== 0 ? { source: internal } : {};
  }

  #runMeasured(kind: string, id: number | undefined, due: number | undefined, fn: () => void, guarded = true,
    source?: readonly string[]): void {
    const timing = this.taskTimeline?.watchingTasks ? this.taskTimeline : undefined;
    if (!this.#traceCallbacks && !timing) {
      if (guarded) this.#runGuarded(fn);
      else fn();
      return;
    }
    const start = performance.now();
    const cpu = this.#traceCallbacks ? process.threadCpuUsage?.() : undefined;
    try {
      if (guarded) this.#runGuarded(fn);
      else fn();
    } finally {
      const finished = performance.now();
      timing?.reportTask(start, finished - start);
      if (this.#traceCallbacks && finished - start >= 25) {
        const usage = cpu === undefined ? undefined : process.threadCpuUsage(cpu);
        console.error("[shia-task-callback]", JSON.stringify({
          loop: this.#startedAtMs, kind, id, source,
          start: performance.timeOrigin + start, time: performance.timeOrigin + finished,
          elapsedMs: finished - start, delayMs: due === undefined ? undefined : start - this.#startedAtMs - due,
          threadCpuMs: usage === undefined ? undefined : (usage.user + usage.system) / 1000,
        }));
      }
    }
  }

  /**
   * Register a per-frame HOOK driven by the same clock as `requestAnimationFrame`:
   * `onFrame(now)` runs at the start of every flushed frame (before the rAF
   * callbacks, matching the HTML "update the rendering" order), and `hasWork`
   * lets a frame be produced even when no rAF callback is queued (so a running
   * CSS animation keeps the clock ticking until it finishes).
   */
  onAnimationFrame(onFrame: (now: number) => void, hasWork: () => boolean): void {
    this.#onFrame = onFrame;
    this.#frameWork = hasWork;
  }

  /**
   * The loop's virtual clock in ms (0 until the first drain step; RFC 0035 —
   * media playback anchors here so `video.currentTime` advances exactly with
   * the timers the loop fires).
   */
  now(): number {
    return this.#realTime ? Math.max(this.#clock, this.#realElapsedMs) : this.#clock;
  }

  microtask(fn: () => void): void {
    if (this.#enqueueMicrotask === undefined) this.#microtasks.push(fn);
    else this.#enqueueMicrotask(() => this.#runMicrotask(fn));
  }

  #runMicrotask(fn: () => void): void {
    this.microtaskCount += 1;
    this.#runGuarded(fn);
  }

  setTimeout(fn: () => void, delay: number, media = false, costKey: object = fn): number {
    const id = this.#nextTimerId++;
    const task = mutedScriptErrors() ? () => withMutedScriptErrors(true, fn) : fn;
    const depth = this.#realTime && !media && delay <= 2000 ? mediaTaskDepth() : 0;
    const timer = { id, costKey, due: this.now() + Math.max(0, delay || 0),
      fn: depth ? () => runMediaTask(task, depth - 1) : task, ...(media ? { media: true } : {}), ...this.#scheduledSource() };
    (media ? this.#media : this.#ordinary).push(timer);
    if (depth) this.#loading.push(timer);
    this.#onTaskQueued?.();
    return id;
  }

  queueDomTask(fn: () => void): void {
    if (!this.#realTime) {
      this.setTimeout(fn, 0);
      return;
    }
    const task = mutedScriptErrors() ? () => withMutedScriptErrors(true, fn) : fn;
    this.#dom.push({ id: this.#nextTimerId++, domTask: true, due: this.now(), fn: task, ...this.#scheduledSource() });
    this.#onTaskQueued?.();
  }

  postMessageTask(fn: () => void): void {
    if (!this.#realTime) {
      this.setTimeout(fn, 0);
      return;
    }
    const task = mutedScriptErrors() ? () => withMutedScriptErrors(true, fn) : fn;
    this.#posted.push({ id: this.#nextTimerId++, posted: true, due: this.now(), fn: task, ...this.#scheduledSource() });
    this.#onTaskQueued?.();
  }

  clearTimeout(id: number): void {
    this.#loading.remove(id);
    this.#intervals.delete(id);
    if (!this.#ordinary.remove(id) && !this.#periodic.remove(id)) this.#media.remove(id);
  }

  setInterval(fn: () => void, delay: number, costKey: object = fn): number {
    const period = Math.max(1, delay || 0);
    const id = this.#nextTimerId++;
    const source = this.#scheduledSource();
    const muted = mutedScriptErrors();
    this.#intervals.add(id);
    const tick = (): void => {
      try {
        withMutedScriptErrors(muted, fn);
      } finally {
        if (this.#intervals.has(id)) {
          timer.due = this.now() + (this.#hidden ? Math.max(1000, period) : period);
          this.#periodic.push(timer);
        }
      }
    };
    const timer = { id, costKey, recurring: true, due: this.now() + period, fn: tick, ...source };
    this.#periodic.push(timer);
    this.#onTaskQueued?.();
    return id;
  }

  clearInterval(id: number): void {
    this.clearTimeout(id);
  }

  clearIntervals(): void {
    for (const id of this.#intervals) this.clearInterval(id);
  }

  requestAnimationFrame(cb: (t: number) => void): number {
    const id = this.#nextRafId++;
    const callback = mutedScriptErrors() ? (time: number) => withMutedScriptErrors(true, () => cb(time)) : cb;
    this.#raf.set(id, { cb: callback, ...this.#scheduledSource() });
    this.#onTaskQueued?.();
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.#raf.delete(id);
  }

  beforeAnimationFrame(fn: () => void): void {
    this.#beforeFrame.push(fn);
    this.#onTaskQueued?.();
  }

  afterAnimationFrame(fn: () => void): void {
    this.#afterFrame.push(fn);
    this.#onTaskQueued?.();
  }

  setHidden(hidden: boolean): void {
    if (this.#hidden === hidden) return;
    this.#hidden = hidden;
    this.#periodicWakeAt = 0;
    this.#intervalWork = 0;
    this.#intervalOverrun = 0;
    if (!hidden) {
      this.#nextFrameAt = this.now();
      this.#onTaskQueued?.();
    }
  }

  idleBudget(): number {
    if (!this.#realTime) return 16;
    if (this.#hidden) return -1;
    const next = this.#hasFrameWork() ? this.#nextFrameAt : Infinity;
    return Math.max(0, Math.min(50, Math.min(next, this.#media.first?.due ?? Infinity) - this.now()));
  }

  #hasFrameWork(): boolean {
    if (this.#hidden) return false;
    return this.#frameContinuation !== undefined || this.#beforeFrame.length > 0 || this.#afterFrame.length > 0 || this.#raf.size > 0 || this.#frameWork?.() === true;
  }

  /** Make a fresh loop-bound {@link Thenable}. */
  deferred<T>(): Thenable<T> {
    return new Thenable<T>(this);
  }

  /**
   * Drain microtasks, then either flush one ANIMATION FRAME (the queued
   * `requestAnimationFrame` callbacks, advancing the clock ~16ms) or fire the
   * earliest timer — repeating to a fixed point. The frame budget caps runaway
   * self-scheduling rAF loops (a real engine bounds them by wall-clock; we bound
   * by `maxFrames`).
   */
  drain(maxSteps = 100000, maxFrames = 1000, deadline = Infinity): void {
    for (const task of this.#drainTasks(maxSteps, maxFrames, deadline)) void task;
  }

  #taskQueueState(): { timers: number; ordinaryDue: number; mediaDue: number; oldestOrdinaryMs: number; oldestMediaMs: number; frames: number } {
    const now = this.now();
    let ordinaryDue = 0;
    let mediaDue = 0;
    let oldestOrdinaryMs = 0;
    let oldestMediaMs = 0;
    for (const queue of [this.#ordinary, this.#periodic, this.#posted, this.#dom, this.#media]) for (const timer of queue.heap) {
      if (timer.due > now) continue;
      if (timer.media === true) {
        mediaDue += 1;
        oldestMediaMs = Math.max(oldestMediaMs, now - timer.due);
      } else {
        ordinaryDue += 1;
        oldestOrdinaryMs = Math.max(oldestOrdinaryMs, now - timer.due);
      }
    }
    return { timers: this.#ordinary.heap.length + this.#periodic.heap.length + this.#posted.heap.length + this.#dom.heap.length + this.#media.heap.length, ordinaryDue, mediaDue, oldestOrdinaryMs, oldestMediaMs,
      frames: this.#raf.size };
  }

  async drainWithMicrotasks(
    checkpoint: () => Promise<void>,
    maxSteps: number,
    maxFrames: number,
    deadline: number,
    active: () => boolean,
    waitingForVideo = false,
    videoFrameDue?: () => boolean,
  ): Promise<void> {
    const started = performance.now();
    const ensureTaskProgress = this.#realTime && started < deadline;
    const trace = process.env["SHIA_RENDER_TRACE"] === "1" && this.#realTime;
    const before = trace ? this.#taskQueueState() : undefined;
    const timers = this.timerCount;
    const frames = this.frameCount;
    let checkpointMs = 0;
    try {
      await checkpoint();
      if (trace) checkpointMs = performance.now() - started;
      if (!active()) return;
      for (const task of this.#drainTasks(maxSteps, maxFrames, deadline, ensureTaskProgress, waitingForVideo, videoFrameDue)) {
        void task;
        const checkpointStarted = trace ? performance.now() : 0;
        await checkpoint();
        if (trace) checkpointMs += performance.now() - checkpointStarted;
        if (!active()) return;
      }
    } finally {
      if (before !== undefined) {
        const finished = performance.now();
        const after = this.#taskQueueState();
        if (before.ordinaryDue > 0 || before.mediaDue > 0 || finished - started > 50) {
          console.error("[shia-task-queue]", JSON.stringify({ loop: this.#startedAtMs, time: performance.timeOrigin + finished,
            elapsedMs: finished - started, checkpointMs, timers: this.timerCount - timers, frames: this.frameCount - frames, before, after }));
        }
      }
    }
  }

  *#drainTasks(maxSteps: number, maxFrames: number, deadline: number, ensureTaskProgress = false, waitingForVideo = false,
    videoFrameDue?: () => boolean): Generator<void> {
    let steps = 0;
    let frames = 0;
    let servicedMedia = false;
    let loadingMediaRemaining = 3;
    let continuations = 3;
    let servicedPeriodic = false;
    let servicedOrdinary = false;
    let servicedMessage = false;
    let servicedDom = false;
    let catchUpUntil = 0;
    let catchUpRemaining = 0;
    let frameReserve = 0;
    const prioritizeLoading = waitingForVideo && ensureTaskProgress && !this.#hidden;
    const dueAtStart = prioritizeLoading ? this.#realElapsedMs : -Infinity;
    let periodicRemaining = 6;
    let periodicUntil = 0;
    let taskBudgetEnd = Infinity;
    let lastTaskStart = Infinity;
    let lastCostKey: object | undefined;
    let lastRecurring = 0;
    let budgetedProgress = false;
    for (;;) {
      let elapsed = this.#realElapsedMs;
      if (this.#realTime) this.#clock = Math.max(this.#clock, elapsed);
      while (this.#microtasks.length > 0) {
        if (steps++ > maxSteps) return;
        const task = this.#microtasks[this.#microtaskHead]!;
        this.#microtasks[this.#microtaskHead++] = undefined;
        if (this.#microtaskHead === this.#microtasks.length) {
          this.#microtaskHead = 0;
          this.#microtasks.length = 0;
        } else if (this.#microtaskHead >= 1024 && this.#microtaskHead * 2 >= this.#microtasks.length) {
          this.#microtasks.copyWithin(0, this.#microtaskHead);
          this.#microtasks.length -= this.#microtaskHead;
          this.#microtaskHead = 0;
        }
        this.#runMicrotask(task);
      }
      if (taskBudgetEnd !== Infinity) {
        const now = performance.now();
        elapsed = now - this.#startedAtMs;
        const cost = now - lastTaskStart;
        if (lastCostKey) {
          if (cost >= 2) this.#timerCosts.set(lastCostKey, Math.min(8, cost));
          else this.#timerCosts.delete(lastCostKey);
        }
        if (lastRecurring && cost >= 2 && !this.#hidden && this.#hasFrameWork()) {
          this.#lastIntervalId = lastRecurring;
          if (elapsed < this.#nextFrameAt) {
            this.#intervalWork += cost;
            this.#periodicWakeAt = Math.min(this.#nextFrameAt, elapsed + Math.min(6, cost));
          } else if (this.#nextFrameAt > 0 && !this.#frameContinuation) {
            this.#intervalOverrun += Math.min(cost, elapsed - this.#nextFrameAt);
          }
        }
        budgetedProgress = true;
        const reserve = Math.min(4, cost);
        if (now >= taskBudgetEnd || now + reserve > taskBudgetEnd) {
          if (elapsed >= this.#nextFrameAt && this.#hasFrameWork()) {
            this.#frameAfterSlowTask = true;
            this.#deferredFrameForTimers = true;
          }
          return;
        }
        taskBudgetEnd = Infinity;
      }
      const media = this.#realTime && (!servicedMedia || prioritizeLoading && loadingMediaRemaining > 0 &&
        (this.#media.first?.due ?? Infinity) <= dueAtStart) ? this.#media.first : undefined;
      const interval = this.#periodic.first;
      const waitForFrame = ensureTaskProgress && !prioritizeLoading && maxFrames > 0 && !this.#hidden &&
        this.#intervalWork >= 2 && elapsed < this.#nextFrameAt && interval?.costKey !== undefined &&
        elapsed - interval.due < 100 && this.#reserveForFrame(interval.id, this.#timerCosts.get(interval.costKey) ?? 0) &&
        this.#hasFrameWork();
      const ordinary = ensureTaskProgress ? this.#earliestOrdinary(false, false, false, waitForFrame) : undefined;
      const expired = performance.now() >= deadline;
      const frameDue = frames < maxFrames && (!this.#realTime || (frames === 0 && elapsed >= this.#nextFrameAt)) && this.#hasFrameWork();
      const progressed = servicedOrdinary || servicedMessage || servicedDom;
      if (progressed || !ordinary || ordinary.due > elapsed) this.#yieldedBeforeOrdinary = false;
      if (expired && videoFrameDue && ensureTaskProgress && !this.#hidden &&
          (progressed || !this.#yieldedBeforeOrdinary && (servicedMedia || servicedPeriodic || frames > 0)) &&
          performance.now() >= deadline + 24 && videoFrameDue()) {
        this.#yieldedBeforeOrdinary = !progressed && !!ordinary && ordinary.due <= elapsed;
        if (frameDue) this.#deferredFrameForTimers = true;
        return;
      }
      const delay = elapsed - (ordinary?.due ?? Infinity);
      const overdueOrdinary = delay >= (prioritizeLoading ? 32 : 100);
      const unserved = ensureTaskProgress && delay >= 0
        ? this.#earliestOrdinary(servicedMessage, servicedDom, servicedOrdinary, waitForFrame) : undefined;
      const saturated = delay >= 1000 && this.#ordinary.heap.length + this.#dom.heap.length + this.#posted.heap.length >= 64;
      if ((servicedMedia || saturated && !frameDue || prioritizeLoading) && expired && catchUpUntil === 0 &&
          delay >= (prioritizeLoading ? 100 : 500) && !this.#deferredFrameForTimers &&
          this.#ordinary.heap.length + this.#dom.heap.length + this.#posted.heap.length >= 8) {
        const starved = prioritizeLoading && saturated && delay >= 2000;
        catchUpUntil = elapsed + (starved ? 24 : prioritizeLoading ? 12 : 8);
        catchUpRemaining = starved ? 32 : prioritizeLoading ? 16 : 8;
      }
      const hasBudget = !expired || catchUpRemaining > 0 && elapsed < catchUpUntil;
      const catchUp = hasBudget && overdueOrdinary && !this.#deferredFrameForTimers ? ordinary : undefined;
      const message = !servicedMessage && overdueOrdinary && !ordinary?.posted ? this.#posted.first : undefined;
      const domTask = !servicedDom && overdueOrdinary && !ordinary?.domTask ? this.#dom.first : undefined;
      const loadingInterval = prioritizeLoading && periodicRemaining > 0 && (this.#periodic.first?.due ?? Infinity) <= dueAtStart &&
        (!servicedPeriodic || elapsed < periodicUntil);
      const overdueInterval = !servicedPeriodic && delay >= 500 && (servicedMedia || this.#media.first || saturated);
      const periodic = !this.#hidden && !waitForFrame && (loadingInterval || overdueInterval) ? interval : undefined;
      const load = prioritizeLoading && continuations > 0 ? this.#loading.first : undefined;
      const preferred = media && media.due <= elapsed ? media : load && load.due <= dueAtStart ? load : periodic && elapsed - periodic.due >= (prioritizeLoading ? 0 : 100) ? periodic :
        message && message.due <= elapsed ? message :
        domTask && domTask.due <= elapsed ? domTask : unserved && unserved.due <= elapsed ? unserved : catchUp;
      const overdueFrame = frameDue && (this.#frameContinuation !== undefined || !overdueOrdinary || this.#deferredFrameForTimers);
      if (steps >= maxSteps || expired && (!ensureTaskProgress || preferred === undefined && !overdueFrame)) {
        if (ensureTaskProgress && frameDue && overdueOrdinary) this.#deferredFrameForTimers = true;
        return;
      }
      const timerDue = preferred !== undefined || !expired && this.#realTime && this.#frameSinceTimer && (this.#earliest()?.due ?? Infinity) <= elapsed;
      const intervalCost = frameDue && preferred?.recurring && preferred.costKey && !this.#frameSinceTimer &&
        ensureTaskProgress && !prioritizeLoading && !this.#frameContinuation && Number.isFinite(deadline)
        ? this.#timerCosts.get(preferred.costKey) : undefined;
      const drawFirst = intervalCost !== undefined && (this.#reserveForFrame(preferred!.id, intervalCost) || this.#periodicWakeAt === this.#nextFrameAt ||
        elapsed - this.#nextFrameAt >= 2 || this.#startedAtMs + elapsed + intervalCost + 2 >= deadline);
      // Flush a frame when a rAF callback is queued OR a CSS animation is still
      // running — either way the frame clock must advance ~16ms.
      const resumeFrame = this.#frameAfterSlowTask && frameDue || (this.#frameContinuation
        ? progressed || !ensureTaskProgress || delay < 0
        : frameDue && this.#deferredFrameForTimers && !this.#yieldedBeforeOrdinary &&
          ensureTaskProgress && videoFrameDue && videoFrameDue());
      if (frameDue && (!timerDue || (resumeFrame || drawFirst) && (!media || media.due > elapsed))) {
        this.#deferredFrameForTimers = false;
        this.#frameAfterSlowTask = false;
        if (this.#realTime) {
          const start = this.#frameContinuation?.timestamp ?? elapsed;
          const late = start - this.#nextFrameAt;
          if (late >= 16) this.#intervalOverrun = 0;
          const correction = this.#nextFrameAt > 0 && late > 0 && late < 16 ? Math.min(4, late) : 0;
          this.#nextFrameAt = start + 16 - correction;
        }
        else this.#clock += 16;
        frames += 1;
        this.#frameSinceTimer = true;
        if (!this.#frameContinuation) {
          this.#intervalWork = this.#intervalOverrun;
          this.#intervalOverrun = 0;
        }
        let frame = this.#frameContinuation;
        const resuming = frame !== undefined;
        this.#frameContinuation = undefined;
        if (!frame) {
          this.frameCount += 1;
          frame = { before: this.#beforeFrame, index: 0, timestamp: this.#clock };
          this.#beforeFrame = [];
        }
        const sliceStart = this.#startedAtMs + elapsed;
        const sliceEnd = ensureTaskProgress && Number.isFinite(deadline)
          ? Math.min(Math.max(sliceStart + 1, deadline), sliceStart + 8) : Infinity;
        const pause = (started?: number) => {
          if (steps <= maxSteps) {
            if (sliceEnd === Infinity) return false;
            const now = performance.now();
            if (started !== undefined) frameReserve = Math.min(4, Math.max(frameReserve / 2, now - started));
            if (now < sliceEnd && now + frameReserve <= sliceEnd) return false;
          }
          this.#frameContinuation = frame;
          this.#nextFrameAt = this.#realElapsedMs;
          return true;
        };
        const timestamp = frame.timestamp;
        if (!frame.ids) {
          while (frame.index < frame.before.length) {
            const callback = frame.before[frame.index++]!;
            steps++;
            const started = sliceEnd === Infinity ? undefined : performance.now();
            this.#runMeasured("before-frame", undefined, undefined, callback);
            yield;
            if (pause(started)) return;
          }
          steps++;
          const started = sliceEnd === Infinity ? undefined : performance.now();
          this.#runMeasured("frame-sample", undefined, undefined, () => this.#onFrame?.(timestamp), false);
          frame.ids = [...this.#raf.keys()];
          frame.index = 0;
          if ((frame.ids.length || this.#afterFrame.length) && pause(started)) return;
        }
        if (!frame.after) {
          let ranCallback = false;
          while (frame.index < frame.ids.length) {
            const id = frame.ids[frame.index++]!;
            const callback = this.#raf.get(id);
            if (!callback) continue;
            const started = sliceEnd === Infinity ? undefined : performance.now();
            const estimate = started === undefined ? undefined : this.#callbackCosts.get(callback.cb);
            if (started !== undefined && estimate && (ranCallback || !resuming && started - sliceStart >= 1) &&
                started + estimate > sliceEnd) {
              frame.index--;
              this.#frameContinuation = frame;
              this.#nextFrameAt = this.#realElapsedMs;
              return;
            }
            steps++;
            this.#raf.delete(id);
            this.#runMeasured("animation-frame", id, undefined, () => callback.cb(timestamp), true, callback.source);
            yield;
            ranCallback = true;
            if (started !== undefined) {
              const cost = performance.now() - started;
              frameReserve = Math.min(4, Math.max(frameReserve, cost));
              if (cost >= 2) this.#callbackCosts.set(callback.cb, Math.min(cost, 8));
              else if (estimate) this.#callbackCosts.delete(callback.cb);
            }
            while (frame.index < frame.ids.length && !this.#raf.has(frame.ids[frame.index]!)) frame.index++;
            if ((frame.index < frame.ids.length || this.#afterFrame.length) && pause(started)) return;
          }
          frame.after = this.#afterFrame;
          this.#afterFrame = [];
          frame.index = 0;
          if (frame.after.length && pause()) return;
        }
        while (frame.index < frame.after.length) {
          const callback = frame.after[frame.index++]!;
          steps++;
          const started = sliceEnd === Infinity ? undefined : performance.now();
          this.#runMeasured("after-frame", undefined, undefined, callback);
          yield;
          if (frame.index < frame.after.length && pause(started)) return;
        }
        if (this.#realTime && ensureTaskProgress && this.ordinaryTaskDelay() >= 100) {
          const completed = this.#realElapsedMs;
          const cost = completed - elapsed;
          if (cost > 50) {
            const pressured = prioritizeLoading && this.ordinaryTaskDelay() >= 2000;
            const interval = pressured ? Math.min(1000, cost * 2) : prioritizeLoading ? Math.min(1000, cost) : 16;
            this.#nextFrameAt = completed + interval;
          }
        }
        if (sliceEnd !== Infinity && !prioritizeLoading && sliceStart < deadline) {
          const now = performance.now();
          if (now >= sliceEnd || now - sliceStart >= 2 && now + frameReserve > sliceEnd) return;
        }
        continue;
      }
      const next = preferred ?? this.#earliest(waitForFrame);
      if (!next || next.due > this.#realElapsedMs) return;
      if (next.recurring && next.costKey && !this.#frameSinceTimer && !this.#hidden && !overdueOrdinary &&
          !prioritizeLoading && ensureTaskProgress && maxFrames > 0 && elapsed < this.#nextFrameAt) {
        const cost = this.#timerCosts.get(next.costKey);
        if (cost && elapsed + cost > this.#nextFrameAt && this.#hasFrameWork() &&
            Math.min(this.#ordinary.first?.due ?? Infinity, this.#posted.first?.due ?? Infinity,
              this.#dom.first?.due ?? Infinity, this.#media.first?.due ?? Infinity) > elapsed) {
          this.#periodicWakeAt = this.#nextFrameAt;
          return;
        }
      }
      if ((budgetedProgress || frames > 0 && next.recurring && !prioritizeLoading) &&
          next.costKey && !next.media && !this.#hidden && !expired) {
        const estimate = this.#timerCosts.get(next.costKey);
        if (estimate && performance.now() + estimate > deadline) {
          if (frameDue) {
            this.#frameAfterSlowTask = true;
            this.#deferredFrameForTimers = true;
          }
          return;
        }
      }
      if (next.media === true) {
        this.#media.remove(next.id);
        servicedMedia = true;
        loadingMediaRemaining--;
      } else if (next.domTask) {
        this.#dom.remove(next.id);
        servicedDom = true;
      } else if (next.posted) {
        this.#posted.remove(next.id);
        servicedMessage = true;
      } else if (next.recurring) {
        this.#periodic.remove(next.id);
        if (!servicedPeriodic) periodicUntil = elapsed + 6;
        periodicRemaining--;
        servicedPeriodic = true;
        if (next === ordinary || !this.#ordinary.first || this.#ordinary.first.due > elapsed) servicedOrdinary = true;
      } else {
        this.#ordinary.remove(next.id);
        if (this.#loading.remove(next.id)) continuations--;
        if (next === ordinary || !this.#ordinary.first || this.#ordinary.first.due > elapsed) servicedOrdinary = true;
      }
      if (!next.media && catchUpRemaining > 0) catchUpRemaining--;
      this.#clock = Math.max(this.#clock, next.due);
      this.timerCount += 1;
      this.#frameSinceTimer = false;
      if (steps++ > maxSteps) return;
      const taskStart = ensureTaskProgress && !prioritizeLoading && !next.media && Number.isFinite(deadline)
        ? performance.now() : Infinity;
      this.#runMeasured(next.media === true ? "media-timer" : next.posted ? "posted-message" : next.domTask ? "dom-task" : next.recurring ? "interval" : "timer", next.id, next.due, next.fn, true, next.source);
      lastTaskStart = taskStart;
      lastCostKey = next.costKey;
      lastRecurring = next.recurring ? next.id : 0;
      if (taskStart !== Infinity && saturated && !this.#hidden && !this.#hasFrameWork() &&
          (servicedPeriodic || servicedMedia) && taskStart < deadline + 8) {
        taskBudgetEnd = deadline + 8;
      } else if (taskStart < deadline) taskBudgetEnd = deadline;
      else if (taskStart !== Infinity && performance.now() - taskStart >= 16) taskBudgetEnd = deadline;
      yield;
    }
  }
}




function installFallbackConstructors(sandbox: Record<string, unknown>): void {
  const NodeCtor = function Node() {} as unknown as new () => object;
  const ElementCtor = function Element() {} as unknown as new () => object;
  Object.setPrototypeOf(ElementCtor.prototype, (NodeCtor as unknown as { prototype: object }).prototype);
  const HTMLElementCtor = function HTMLElement() {} as unknown as new () => object;
  Object.setPrototypeOf(HTMLElementCtor.prototype, (ElementCtor as unknown as { prototype: object }).prototype);
  const SVGElementCtor = function SVGElement() {} as unknown as new () => object;
  Object.setPrototypeOf(SVGElementCtor.prototype, (ElementCtor as unknown as { prototype: object }).prototype);
  const DocumentCtor = function Document() {} as unknown as new () => object;
  Object.setPrototypeOf(DocumentCtor.prototype, (NodeCtor as unknown as { prototype: object }).prototype);
  const DocumentFragmentCtor = function DocumentFragment() {} as unknown as new () => object;
  Object.setPrototypeOf(DocumentFragmentCtor.prototype, (NodeCtor as unknown as { prototype: object }).prototype);
  const EventCtor = function Event(this: { type: string; bubbles: boolean; cancelable: boolean; defaultPrevented: boolean; preventDefault: () => void; stopPropagation: () => void; stopImmediatePropagation: () => void }, type: unknown) {
    this.type = String(type);
    this.bubbles = false;
    this.cancelable = false;
    this.defaultPrevented = false;
    this.preventDefault = () => {
      this.defaultPrevented = true;
    };
    this.stopPropagation = () => {};
    this.stopImmediatePropagation = () => {};
  };
  const CustomEventCtor = function CustomEvent(this: { type: string; detail: unknown; bubbles: boolean; cancelable: boolean; defaultPrevented: boolean; preventDefault: () => void; stopPropagation: () => void; stopImmediatePropagation: () => void }, type: unknown, init?: unknown) {
    EventCtor.call(this, type);
    this.detail = init && typeof init === "object" ? (init as { detail?: unknown }).detail : undefined;
  };
  const ImageCtor = function Image(this: { width: number; height: number; src: string; onload: null; onerror: null; complete: boolean }, w?: unknown, h?: unknown) {
    this.width = Number(w) || 0;
    this.height = Number(h) || 0;
    this.src = "";
    this.onload = null;
    this.onerror = null;
    this.complete = false;
  };
  if (sandbox["Node"] === undefined) sandbox["Node"] = NodeCtor;
  if (sandbox["Element"] === undefined) sandbox["Element"] = ElementCtor;
  if (sandbox["HTMLElement"] === undefined) sandbox["HTMLElement"] = HTMLElementCtor;
  if (sandbox["SVGElement"] === undefined) sandbox["SVGElement"] = SVGElementCtor;
  if (sandbox["Document"] === undefined) sandbox["Document"] = DocumentCtor;
  if (sandbox["DocumentFragment"] === undefined) sandbox["DocumentFragment"] = DocumentFragmentCtor;
  if (sandbox["Event"] === undefined) sandbox["Event"] = EventCtor;
  if (sandbox["CustomEvent"] === undefined) sandbox["CustomEvent"] = CustomEventCtor;
  if (sandbox["Image"] === undefined) sandbox["Image"] = ImageCtor;
  if (sandbox["HTMLImageElement"] === undefined) sandbox["HTMLImageElement"] = ImageCtor;
}

function installFormData(sandbox: Record<string, unknown>): void {
  const define = (value: unknown) => {
    Object.defineProperty(sandbox, "FormData", { configurable: true, enumerable: true, writable: true, value });
  };
  Object.defineProperty(sandbox, "FormData", {
    configurable: true,
    enumerable: true,
    get() {
      const ctor = FormData;
      define(ctor);
      return ctor;
    },
    set: define,
  });
}

function installEventTarget(sandbox: Record<string, unknown>, fetchApi?: FetchApi, document?: NavigationDocument, host?: NavigationHost): void {
  installWindowListeners(sandbox, document, undefined, requester => host?.windowViewFor?.(requester) ?? null);
  // A static fallback only when the document API did not provide the real
  // computed-style facade (external-sandbox contexts).
  if (sandbox["getComputedStyle"] === undefined) sandbox["getComputedStyle"] = (_el?: unknown) => new Proxy(
    {
      display: "block",
      visibility: "visible",
      position: "static",
      opacity: "1",
      width: "auto",
      height: "auto",
      overflow: "visible",
      "font-size": "16px",
      color: "rgb(0, 0, 0)",
      "background-color": "rgba(0, 0, 0, 0)",
      getPropertyValue(name: unknown) {
        const key = String(name);
        const v = (this as Record<string, unknown>)[key];
        return typeof v === "string" ? v : "";
      },
    },
    {
      get: (t, prop) => {
        if (prop === "getPropertyValue") return (n: unknown) => {
          const key = String(n);
          const v = (t as Record<string, unknown>)[key];
          return typeof v === "string" ? v : "";
        };
        if (typeof prop === "string" && prop in t) return (t as Record<string, unknown>)[prop];
        return "";
      },
    },
  );
  // CSSOM View §5: the `screen` object — desktop viewport dimensions, as a
  // barebones but real surface (bundles use screen.width/height for
  // responsive bootstrapping decisions).
  const screenObj = {
    width: 1280,
    height: 800,
    availWidth: 1280,
    availHeight: 800,
    availLeft: 0,
    availTop: 0,
    colorDepth: 24,
    pixelDepth: 24,
    orientation: { type: "landscape-primary", angle: 0, onchange: null },
  };
  sandbox["screen"] = screenObj;
  sandbox["outerWidth"] = 1280;
  sandbox["outerHeight"] = 800;
  sandbox["screenX"] = 0;
  sandbox["screenY"] = 0;
  sandbox["screenLeft"] = 0;
  sandbox["screenTop"] = 0;
  if (sandbox["Node"] === undefined || sandbox["Element"] === undefined || sandbox["HTMLElement"] === undefined ||
      sandbox["SVGElement"] === undefined || sandbox["Document"] === undefined || sandbox["DocumentFragment"] === undefined ||
      sandbox["Event"] === undefined || sandbox["CustomEvent"] === undefined ||
      sandbox["Image"] === undefined || sandbox["HTMLImageElement"] === undefined) installFallbackConstructors(sandbox);
  sandbox["MathMLElement"] = function MathMLElement() {};
  // RFC 0020: real typed event classes — guard-installed so the
  // document API's realm constructors (which carry the dispatch hooks)
  // always win when present.
  if (sandbox["UIEvent"] === undefined) sandbox["UIEvent"] = GuestUIEvent;
  if (sandbox["MouseEvent"] === undefined) sandbox["MouseEvent"] = GuestMouseEvent;
  if (sandbox["PointerEvent"] === undefined) sandbox["PointerEvent"] = GuestPointerEvent;
  if (sandbox["KeyboardEvent"] === undefined) sandbox["KeyboardEvent"] = GuestKeyboardEvent;
  if (sandbox["FocusEvent"] === undefined) sandbox["FocusEvent"] = GuestFocusEvent;
  if (sandbox["InputEvent"] === undefined) sandbox["InputEvent"] = GuestInputEvent;
  if (sandbox["WheelEvent"] === undefined) sandbox["WheelEvent"] = GuestWheelEvent;
  if (sandbox["CompositionEvent"] === undefined) sandbox["CompositionEvent"] = GuestCompositionEvent;
  if (sandbox["PromiseRejectionEvent"] === undefined) sandbox["PromiseRejectionEvent"] = PromiseRejectionEvent;
  sandbox["CSS"] ??= { ...CSS };
  if (sandbox["TextEncoder"] === undefined) sandbox["TextEncoder"] = TextEncoder;
  if (sandbox["TextDecoder"] === undefined) sandbox["TextDecoder"] = TextDecoder;
  if (sandbox["URL"] === undefined) sandbox["URL"] = URL;
  if (sandbox["URLSearchParams"] === undefined) sandbox["URLSearchParams"] = URLSearchParams;
  if (sandbox["AbortController"] === undefined) sandbox["AbortController"] = AbortController;
  if (sandbox["AbortSignal"] === undefined) sandbox["AbortSignal"] = AbortSignal;
  // Fetch API primitives (Fetch §5, RFC 0019): the guest realm's OWN
  // spec-shaped classes — `instanceof` works, `Response.clone()`/`bodyUsed`/
  // `body` streams are real, and `fetch()` returns true `Response` instances.
  // The caller supplies the per-document api bundle so sandbox classes and
  // the runner's fetch impl share ONE class set (`instanceof` must hold for
  // guest-constructed Requests passed back into fetch).
  const api = fetchApi ?? makeFetchApi("about:blank");
  if (sandbox["Headers"] === undefined) sandbox["Headers"] = api.Headers;
  if (sandbox["Request"] === undefined) sandbox["Request"] = api.Request;
  if (sandbox["Response"] === undefined) sandbox["Response"] = api.Response;
  if (sandbox["ReadableStream"] === undefined) sandbox["ReadableStream"] = api.ReadableStream;
  if (sandbox["WritableStream"] === undefined) sandbox["WritableStream"] = api.WritableStream;
  if (sandbox["TransformStream"] === undefined) sandbox["TransformStream"] = api.TransformStream;
  if (sandbox["FormData"] === undefined) installFormData(sandbox);
  if (sandbox["Blob"] === undefined) sandbox["Blob"] = makeBlobClass();
  if (sandbox["File"] === undefined) sandbox["File"] = makeFileClass();
}



function xhrDocumentMime(responseValue: string | null | undefined, overrideValue: string | null): string {
  const parse = (value: string | null | undefined, fallback: string): MIMEType => {
    try {
      return new MIMEType(value ?? fallback);
    } catch {
      return new MIMEType(fallback);
    }
  };
  const response = parse(responseValue, "text/xml");
  if (overrideValue === null) return response.toString();
  const override = parse(overrideValue, "application/octet-stream");
  const charset = response.params.get("charset");
  if (charset !== null && !override.params.has("charset")) override.params.set("charset", charset);
  return override.toString();
}

/**
 * XMLHttpRequest (XHR §4, RFC 0019) over the guest `fetch` — the same
 * transport every fetch call uses, so redirects/cookies/network errors are
 * shared behavior. Spec-correct event semantics: a received HTTP response
 * (ANY status — 404 included) completes with `load`; `error` is reserved
 * for transport failure; `abort`/`timeout` are their own events.
 *
 * Real surface: `getAllResponseHeaders`/`getResponseHeader` read the
 * response's enumerable header list; `responseType` decodes
 * ""/text/json/arraybuffer/blob; `abort()` cancels the in-flight fetch;
 * `timeout` rejects via AbortSignal.timeout; `upload` is an
 * XMLHttpRequestUpload. Its progress events carry the encoded body
 * length — the same bytes `bodyToBytes` hands the transport — not a
 * simulated trickle. The body is submitted as one buffer, so end-of-body
 * reports that length once (XHR fire-a-progress-event: `lengthComputable`
 * is false when the length is 0).
 */
export function installXMLHttpRequest(
  sandbox: Record<string, unknown>,
  doFetch: (input: unknown, init?: unknown) => Promise<object>,
  baseUrl: string | (() => string),
): void {
  // DOMException instances thrown to guest code must be the realm's own
  // (installed on the sandbox after vm context creation) so guest
  // `instanceof DOMException` holds.
  const domError = (message: string, name: string): Error =>
    new ((sandbox["DOMException"] as typeof DOMException | undefined) ?? DOMException)(
      message,
      name,
    );
  type XhrSelf = {
    readyState: number;
    status: number;
    statusText: string;
    responseText: string;
    responseXML: object | null;
    response: unknown;
    responseURL: string;
    responseType: string;
    responseUrl: string;
    withCredentials: boolean;
    timeout: number;
    upload: object;
    onreadystatechange: ((this: XhrSelf, ev?: unknown) => void) | null;
    onload: ((this: XhrSelf, ev?: unknown) => void) | null;
    onerror: ((this: XhrSelf, ev?: unknown) => void) | null;
    onloadend: ((this: XhrSelf, ev?: unknown) => void) | null;
    onloadstart: ((this: XhrSelf, ev?: unknown) => void) | null;
    onabort: ((this: XhrSelf, ev?: unknown) => void) | null;
    ontimeout: ((this: XhrSelf, ev?: unknown) => void) | null;
    onprogress: ((this: XhrSelf, ev?: unknown) => void) | null;
    open: (method: unknown, url: unknown, async?: unknown, user?: unknown, password?: unknown) => void;
    setRequestHeader: (name: unknown, value: unknown) => void;
    overrideMimeType: (mime: unknown) => void;
    send: (body?: unknown) => void;
    abort: () => void;
    getAllResponseHeaders: () => string;
    getResponseHeader: (name: unknown) => string | null;
    addEventListener: (type: unknown, fn: unknown) => void;
    removeEventListener: (type: unknown, fn: unknown) => void;
    dispatchEvent: (ev: unknown) => boolean;
  };
  const Ctor = function XMLHttpRequest(this: XhrSelf) {
    // Aliased once here because `self` is captured across the async XHR
    // callbacks below, where `this` would be unbound.
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const self = this;
    self.readyState = 0;
    self.status = 0;
    self.statusText = "";
    self.responseText = "";
    self.response = "";
    self.responseURL = "";
    self.responseUrl = "";
    self.responseType = "";
    self.withCredentials = false;
    self.timeout = 0;
    self.onreadystatechange = null;
    self.onload = null;
    self.onerror = null;
    self.onloadend = null;
    self.onloadstart = null;
    self.onabort = null;
    self.ontimeout = null;
    self.onprogress = null;
    let method = "GET";
    let url = "";
    const headers = Object.create(null) as Record<string, string>;
    const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    let sendFlag = false;
    let abortController: AbortController | null = null;
    let responseHeaders:
      | { get(n: unknown): string | null; entries?: () => Iterable<[string, string]> }
      | null = null;
    let mimeOverride: string | null = null;
    let xmlDoc: object | null = null;
    Object.defineProperty(self, "responseXML", {
      configurable: true,
      enumerable: true,
      get(): object | null {
        if (self.responseType !== "" && self.responseType !== "document") {
          throw domError(
            "responseXML is only available when responseType is \"\" or \"document\"",
            "InvalidStateError",
          );
        }
        return self.readyState === 4 ? xmlDoc : null;
      },
    });
    const uploadListeners = new Map<string, Set<(...args: unknown[]) => void>>();
    // `null` = this send has no request body. A 0-length body is present.
    let uploadBytes: number | null = null;
    let uploadComplete = true;
    self.upload = {
      addEventListener: (type: unknown, fn: unknown) => {
        if (typeof fn !== "function") return;
        const key = String(type);
        let set = uploadListeners.get(key);
        if (set === undefined) {
          set = new Set();
          uploadListeners.set(key, set);
        }
        set.add(fn as (...args: unknown[]) => void);
      },
      removeEventListener: (type: unknown, fn: unknown) => {
        const set = uploadListeners.get(String(type));
        if (set === undefined || typeof fn !== "function") return;
        set.delete(fn as (...args: unknown[]) => void);
      },
      onloadstart: null,
      onprogress: null,
      onload: null,
      onloadend: null,
      onerror: null,
      onabort: null,
      ontimeout: null,
    };
    const emit = (type: string): void => {
      if (self.status === 206 && self.responseType === "arraybuffer" && self.readyState >= 2) {
        runMediaTask(() => dispatchXhr(type));
      } else dispatchXhr(type);
    };
    const dispatchXhr = (type: string): void => {
      const prop = ({
        readystatechange: self.onreadystatechange,
        load: self.onload,
        error: self.onerror,
        loadend: self.onloadend,
        loadstart: self.onloadstart,
        abort: self.onabort,
        timeout: self.ontimeout,
        progress: self.onprogress,
      } as Record<string, ((this: XhrSelf, ev?: unknown) => void) | null>)[type];
      const ev = { type, target: self, currentTarget: self };
      if (typeof prop === "function") {
        try {
          prop.call(self, ev);
        } catch {
          // Guest/page code may throw here; swallowed by design.
        }
      }
      const set = listeners.get(type);
      if (set !== undefined) {
        for (const fn of set) {
          try {
            fn.call(self, ev);
          } catch {
            // Guest/page code may throw here; swallowed by design.
          }
        }
      }
    };
    // XHR "fire a progress event": `loaded` is bytes transmitted. A zero
    // length leaves `lengthComputable` false and `total` at 0.
    const emitUpload = (type: string, transmitted: number, length: number): void => {
      const up = self.upload as Record<string, unknown>;
      const prop = up[`on${type}`];
      const ev = {
        type,
        target: self.upload,
        currentTarget: self.upload,
        loaded: transmitted,
        total: length === 0 ? 0 : length,
        lengthComputable: length !== 0,
      };
      if (typeof prop === "function") {
        try {
          (prop as (ev: unknown) => void).call(self.upload, ev);
        } catch {
          // Guest/page code may throw here; swallowed by design.
        }
      }
      const set = uploadListeners.get(type);
      if (set !== undefined) {
        for (const fn of set) {
          try {
            fn.call(self.upload, ev);
          } catch {
            // Guest/page code may throw here; swallowed by design.
          }
        }
      }
    };
    const finishUpload = (): void => {
      const length = uploadBytes;
      if (length === null || uploadComplete) return;
      uploadComplete = true;
      emitUpload("progress", length, length);
      emitUpload("load", length, length);
      emitUpload("loadend", length, length);
    };
    const failUpload = (type: "abort" | "error" | "timeout"): void => {
      if (uploadBytes === null || uploadComplete) return;
      uploadComplete = true;
      emitUpload(type, 0, 0);
      emitUpload("loadend", 0, 0);
    };
    self.open = (m: unknown, u: unknown, async?: unknown, _user?: unknown, _password?: unknown) => {
      method = (m === undefined || m === null ? "GET" : coerceGuestString(m)).toUpperCase();
      const raw = coerceGuestString(u);
      try {
        url = new URL(raw, typeof baseUrl === "function" ? baseUrl() : baseUrl).href;
      } catch {
        url = raw;
      }
      if (async === false) {
        throw domError("Synchronous XMLHttpRequest is not supported", "InvalidAccessError");
      }
      sendFlag = false;
      abortController = null;
      responseHeaders = null;
      self.readyState = 1;
      self.status = 0;
      self.statusText = "";
      self.responseText = "";
      self.response = "";
      self.responseURL = "";
      self.responseUrl = "";
      emit("readystatechange");
    };
    self.setRequestHeader = (name: unknown, value: unknown) => {
      if (self.readyState !== 1 || sendFlag) {
        throw domError("setRequestHeader must be called after open() and before send()", "InvalidStateError");
      }
      headers[String(name)] = String(value);
    };
    self.overrideMimeType = (mime: unknown) => {
      mimeOverride = coerceGuestString(mime);
    };
    self.send = (body?: unknown) => {
      if (self.readyState !== 1 || sendFlag) {
        throw domError("send() requires readyState OPENED", "InvalidStateError");
      }
      sendFlag = true;
      xmlDoc = null;
      abortController = new AbortController();
      const ctrl = abortController;
      let timedOut = false;
      let timeoutId: ReturnType<typeof setTimeout> | undefined;
      if (self.timeout > 0) {
        timeoutId = setTimeout(() => {
          timedOut = true;
          ctrl.abort();
        }, self.timeout);
      }
      // GET/HEAD force a null body (XHR send). Otherwise the length is the
      // encoded payload fetch will transmit — UTF-8, multipart, or raw bytes.
      const carriesBody = body !== undefined && body !== null && method !== "GET" && method !== "HEAD";
      const encoded = carriesBody ? bodyToBytes(body) : null;
      uploadBytes = encoded === null ? null : encoded.byteLength;
      uploadComplete = uploadBytes === null;
      emit("loadstart");
      if (uploadBytes !== null) emitUpload("loadstart", 0, uploadBytes);
      const init: Record<string, unknown> = { method, headers, signal: ctrl.signal };
      // RFC 0028: XHR is a CORS-mode fetch; withCredentials maps to
      // credentials "include" (XHR §"the send() method" + Fetch §4.2).
      init["mode"] = "cors";
      init["credentials"] = self.withCredentials ? "include" : "same-origin";
      if (body !== undefined && body !== null && method !== "GET" && method !== "HEAD") {
        init["body"] = body;
      }
      const settle = (): void => {
        if (timeoutId !== undefined) clearTimeout(timeoutId);
      };
      if (!sendFlag || abortController !== ctrl) {
        settle();
        return;
      }
      void Promise.resolve(doFetch(url, init))
        .then(async (res) => {
          if (!sendFlag || abortController !== ctrl) return;
          // Response headers mean the request body has been submitted.
          // End-of-body progress/load/loadend run before the response is read.
          finishUpload();
          if (!sendFlag) return; // aborted meanwhile
          const status = Number((res as { status?: unknown }).status ?? 0);
          const rawResUrl = (res as { url?: unknown }).url;
          const resUrl = rawResUrl === undefined || rawResUrl === null ? url : coerceGuestString(rawResUrl);
          const resHeaders = (res as { headers?: unknown }).headers;
          responseHeaders =
            typeof resHeaders === "object" && resHeaders !== null
              ? (resHeaders as { get(n: unknown): string | null; entries?: () => Iterable<[string, string]> })
              : null;
          self.status = status;
          self.statusText = "";
          self.responseURL = resUrl;
          self.responseUrl = resUrl;
          self.readyState = 2;
          emit("readystatechange");
          if (!sendFlag || abortController !== ctrl) return;
          let text = "";
          let parsed: unknown = "";
          let documentBytes: Uint8Array | undefined;
          const rtype = self.responseType;
          const mime = rtype === "" || rtype === "document" ? xhrDocumentMime(responseHeaders?.get("content-type"), mimeOverride) : "";
          const xmlText = rtype === "" && isXmlMimeType(mime);
          const readDocument = rtype === "document" || xmlText;
          const arrayBuffer = (res as { arrayBuffer?: () => Promise<ArrayBuffer> }).arrayBuffer;
          // RFC 0040: when the fetch body is a live stream, XHR reads it
          // chunk-wise — readyState 3 + a ProgressEvent per wire chunk with
          // real loaded/total; responseText tracks the prefix as it lands.
          const liveBody = (res as { body?: unknown }).body;
          const canStream =
            liveBody !== null &&
            liveBody !== undefined &&
            typeof (liveBody as { getReader?: unknown }).getReader === "function";
          if (canStream && sendFlag) {
            const totalHeader = responseHeaders?.get("content-length");
            const total = totalHeader !== null && totalHeader !== undefined ? Number(totalHeader) : NaN;
            const reader = (liveBody as { getReader(): { read(): Promise<{ value?: Uint8Array; done: boolean }> } }).getReader();
            const parts: Uint8Array[] = [];
            let loaded = 0;
            const dec = rtype === "document" ? undefined : new TextDecoder();
            const textParts: string[] = [];
            for (;;) {
              if (!sendFlag) {
                // abort() mid-body — cancel the wire, drop the load path.
                void (reader as { cancel?: (r?: unknown) => Promise<void> }).cancel?.("aborted");
                break;
              }
              const { value, done } = await reader.read();
              if (done) break;
              if (value === undefined) continue;
              parts.push(value);
              loaded += value.byteLength;
              if (dec !== undefined) textParts.push(dec.decode(value, { stream: true }));
              if (rtype === "" || rtype === "text") {
                self.responseText = textParts.join("");
                self.response = self.responseText;
              }
              self.readyState = 3;
              emit("readystatechange");
              const loadedEv = loaded;
              const totalEv = Number.isFinite(total) ? total : 0;
              const computable = Number.isFinite(total);
              // ProgressEvent shape: listeners read ev.loaded/total.
              const ev = {
                type: "progress",
                target: self,
                currentTarget: self,
                loaded: loadedEv,
                total: totalEv,
                lengthComputable: computable,
              };
              if (typeof self.onprogress === "function") {
                try {
                  self.onprogress.call(self, ev);
                } catch {
                  // Guest/page code may throw here; swallowed by design.
                }
              }
              const pset = listeners.get("progress");
              if (pset !== undefined) {
                for (const fn of pset) {
                  try {
                    fn.call(self, ev);
                  } catch {
                    // Guest/page code may throw here; swallowed by design.
                  }
                }
              }
            }
            if (!sendFlag) return; // aborted
            if (dec !== undefined) textParts.push(dec.decode());
            const all = new Uint8Array(loaded);
            let off = 0;
            for (const p of parts) {
              all.set(p, off);
              off += p.byteLength;
            }
            if (readDocument) documentBytes = all;
            text = textParts.join("");
            if (rtype === "arraybuffer") {
              parsed = all.buffer.slice(0, all.byteLength);
            } else if (rtype === "blob") {
              const BlobCtor = makeBlobClass();
              parsed = new BlobCtor([all], { type: responseHeaders?.get("content-type") ?? "" });
            } else if (rtype === "json") {
              try {
                parsed = JSON.parse(text) as unknown;
              } catch {
                parsed = null;
              }
            } else {
              parsed = text;
            }
          } else if (rtype === "arraybuffer" || rtype === "blob" || (readDocument && typeof arrayBuffer === "function")) {
            const buf = typeof arrayBuffer === "function" ? await arrayBuffer.call(res) : new ArrayBuffer(0);
            if (rtype === "arraybuffer") parsed = buf;
            else if (rtype === "blob") {
              const BlobCtor = makeBlobClass();
              parsed = new BlobCtor([buf], { type: responseHeaders?.get("content-type") ?? "" });
            } else {
              documentBytes = new Uint8Array(buf);
            }
          } else {
            const textFn = (res as { text?: unknown }).text;
            if (typeof textFn === "function") {
              text = String(await (textFn as () => Promise<unknown>).call(res));
            }
            if (rtype === "json") {
              try {
                parsed = JSON.parse(text) as unknown;
              } catch {
                parsed = null;
              }
            } else {
              parsed = text;
            }
          }
          if (xmlText && documentBytes !== undefined) {
            text = decodeXmlDocument(documentBytes, mime).text;
            parsed = text;
          }
          xmlDoc = xhrResponseDocument(documentBytes ?? text, mime, rtype);
          if (rtype === "document") parsed = xmlDoc;
          if (!sendFlag) return;
          self.responseText = rtype === "" || rtype === "text" ? text : "";
          if (!sendFlag) return;
          self.response = parsed;
          self.readyState = 3;
          emit("readystatechange");
          emit("progress");
          self.readyState = 4;
          emit("readystatechange");
          // Spec: ANY received HTTP response completes with `load` — a 404 is
          // a successful completion, not a network error.
          emit("load");
          emit("loadend");
          settle();
        })
        .catch(() => {
          settle();
          if (!sendFlag) return;
          if (timedOut) {
            failUpload("timeout");
            self.readyState = 4;
            self.response = "";
            self.responseText = "";
            xmlDoc = null;
            emit("readystatechange");
            emit("timeout");
            emit("loadend");
            return;
          }
          // abort() clears sendFlag and reports the upload itself; reaching
          // here is a transport failure before end-of-body.
          failUpload("error");
          self.status = 0;
          self.statusText = "";
          self.responseText = "";
          self.response = "";
          xmlDoc = null;
          self.readyState = 4;
          emit("readystatechange");
          emit("error");
          emit("loadend");
        });
    };
    self.abort = () => {
      if (!sendFlag) return;
      sendFlag = false;
      abortController?.abort();
      self.readyState = 0;
      failUpload("abort");
      emit("abort");
      emit("loadend");
    };
    self.getAllResponseHeaders = () => {
      if (responseHeaders === null) return "";
      const h = responseHeaders;
      if (typeof h.entries === "function") {
        const lines: string[] = [];
        for (const [k, v] of h.entries()) if (!/^set-cookie2?$/i.test(k)) lines.push(`${k}: ${v}`);
        return lines.length > 0 ? lines.join("\r\n") + "\r\n" : "";
      }
      // Structural headers (older stubs): probe the common names.
      const out: string[] = [];
      for (const name of ["content-type", "content-length", "etag", "last-modified", "cache-control", "expires", "date", "server", "location"]) {
        const v = h.get(name);
        if (v !== null) out.push(`${name}: ${v}`);
      }
      return out.length > 0 ? out.join("\r\n") + "\r\n" : "";
    };
    self.getResponseHeader = (name: unknown) => {
      const field = String(name).trim();
      return responseHeaders === null || /^set-cookie2?$/i.test(field) ? null : responseHeaders.get(field);
    };
    self.addEventListener = (type: unknown, fn: unknown) => {
      if (typeof fn !== "function") return;
      const key = String(type);
      let set = listeners.get(key);
      if (set === undefined) {
        set = new Set();
        listeners.set(key, set);
      }
      set.add(fn as (...args: unknown[]) => void);
    };
    self.removeEventListener = (type: unknown, fn: unknown) => {
      const set = listeners.get(String(type));
      if (set === undefined || typeof fn !== "function") return;
      set.delete(fn as (...args: unknown[]) => void);
    };
    self.dispatchEvent = (ev: unknown) => {
      const t = (ev as { type?: unknown })?.type;
      emit(typeof t === "string" ? t : coerceGuestString(t ?? ""));
      return true;
    };
  } as unknown as {
    new (): XhrSelf;
    UNSENT: number;
    OPENED: number;
    HEADERS_RECEIVED: number;
    LOADING: number;
    DONE: number;
  };
  Ctor.UNSENT = 0;
  Ctor.OPENED = 1;
  Ctor.HEADERS_RECEIVED = 2;
  Ctor.LOADING = 3;
  Ctor.DONE = 4;
  sandbox["XMLHttpRequest"] = Ctor;
}


/**
 * RFC 0010: install `location`/`history`/`localStorage`/`sessionStorage`.
 * With a session host they are LIVE objects delegating to it (real
 * navigations queue as intents; pushState's URL update is synchronously
 * visible). Without one — harness/WPT paths — they are the historical
 * static stubs. Shared by the classic and module script runners so both
 * script kinds observe identical navigation semantics.
 */
const openerWindows = new WeakMap<Record<string, unknown>, object>();

export function openerWindowFor(globals: Record<string, unknown> | null): object | undefined {
  return globals === null ? undefined : openerWindows.get(globals);
}

export function installNavigationGlobals(
  sandbox: Record<string, unknown>,
  href: string,
  host?: NavigationHost,
  storage?: SessionStorageBag,
  documentUrl = () => host?.currentUrl ?? href,
): void {
  let localName = "";
  Object.defineProperty(sandbox, "name", {
    configurable: true,
    enumerable: true,
    get: () => host?.windowName ?? localName,
    set: (value: unknown) => {
      const name = String(value);
      if (host?.windowName === undefined) localName = name;
      else host.setWindowName?.(name);
    },
  });
  const location: Record<string, unknown> = {};
  const urlParts = (raw: string): Record<string, string> => {
    try {
      const u = new URL(raw);
      return {
        protocol: u.protocol,
        host: u.host,
        hostname: u.hostname,
        port: u.port,
        pathname: u.pathname,
        search: u.search,
        hash: u.hash,
        origin: u.origin,
      };
    } catch {
      return {
        protocol: "",
        host: "",
        hostname: "",
        port: "",
        pathname: "",
        search: "",
        hash: "",
        origin: "",
      };
    }
  };
  if (host !== undefined) {
    const live = host;
    for (const part of ["protocol", "host", "hostname", "port", "pathname", "search", "origin"]) {
      Object.defineProperty(location, part, {
        get: () => urlParts(live.currentUrl)[part] ?? "",
        enumerable: true,
      });
    }
    Object.defineProperty(location, "href", {
      get: () => live.currentUrl,
      set: (v: unknown) => live.assign(String(v)),
      enumerable: true,
    });
    Object.defineProperty(location, "hash", {
      get: () => urlParts(live.currentUrl)["hash"] ?? "",
      set: (v: unknown) => live.setHash(String(v)),
      enumerable: true,
    });
    location["toString"] = () => live.currentUrl;
    location["assign"] = (u: unknown) => live.assign(String(u));
    location["replace"] = (u: unknown) => live.replace(String(u));
    location["reload"] = () => live.reload();
  } else {
    const parts = urlParts(href);
    for (const [k, v] of Object.entries(parts)) location[k] = v;
    location["href"] = href;
    location["toString"] = () => href;
    location["assign"] = (_u: unknown) => {};
    location["replace"] = (_u: unknown) => {};
    location["reload"] = () => {};
  }
  const history: Record<string, unknown> = {};
  if (host !== undefined) {
    const live = host;
    Object.defineProperty(history, "length", {
      get: () => live.historyLength,
      enumerable: true,
    });
    Object.defineProperty(history, "state", {
      get: () => live.currentState,
      enumerable: true,
    });
    Object.defineProperty(history, "scrollRestoration", {
      get: () => live.scrollRestoration,
      set: (v: unknown) => {
        if (v === "auto" || v === "manual") live.scrollRestoration = v;
      },
      enumerable: true,
    });
    history["back"] = () => live.back();
    history["forward"] = () => live.forward();
    history["go"] = (n?: unknown) => live.go(Number(n) || 0);
    // pushState's URL arg is optional in the spec (omitted ⇒ current URL).
    const toUrlArg = (u: unknown): string | null => {
      if (u === undefined || u === null) return null;
      if (typeof u === "string") return u;
      if (typeof u === "number" || typeof u === "boolean" || typeof u === "bigint") return String(u);
      const s = (u as { toString?: () => unknown }).toString?.();
      return typeof s === "string" ? s : null;
    };
    history["pushState"] = (s?: unknown, _t?: unknown, u?: unknown) =>
      live.pushState(s, toUrlArg(u));
    history["replaceState"] = (s?: unknown, _t?: unknown, u?: unknown) =>
      live.replaceState(s, toUrlArg(u));
  } else {
    Object.assign(history, {
      length: 1,
      state: null,
      scrollRestoration: "auto",
      back: () => {},
      forward: () => {},
      go: (_n?: unknown) => {},
      pushState: (_s?: unknown, _t?: unknown, _u?: unknown) => {},
      replaceState: (_s?: unknown, _t?: unknown, _u?: unknown) => {},
    });
  }
  // RFC 0010: session-injected storage survives navigation; without a session
  // the historical per-boot memory stores remain (harness/WPT paths).
  const localStorage = storage?.localStorage ?? createMemoryStorage();
  const sessionStorage = storage?.sessionStorage ?? createMemoryStorage();
  Object.defineProperty(sandbox, "location", {
    get: () => location,
    set: (url: unknown) => host?.assign(String(url)),
    enumerable: true,
  });
  sandbox["history"] = history;
  Object.defineProperty(sandbox, "origin", {
    value: urlParts(href)["origin"] || "null", configurable: true, enumerable: true,
  });
  sandbox["localStorage"] = documentStorage(sandbox, localStorage, documentUrl);
  sandbox["sessionStorage"] = documentStorage(sandbox, sessionStorage, documentUrl);
  if (host !== undefined) {
    const live = host;
    const toStr = (v: unknown): string | undefined => v === undefined ? undefined : coerceGuestString(v);
    sandbox["open"] = (u?: unknown, t?: unknown, f?: unknown): unknown =>
      live.openWindow?.(toStr(u), toStr(t), toStr(f)) ?? null;
    // `window.close()` — the host silently ignores it on non-script-opened
    // tabs (spec: only script-closable contexts may self-close).
    sandbox["close"] = (): void => live.closeWindow?.();
    // `window.opener` — a REPLY proxy to the opener tab (the live context
    // lives in another worker; only postMessage crosses). null when the tab
    // has no opener or was opened with noopener/noreferrer.
    const openerTabId = live.openerTabId;
    const reportOpenerAccess = live.reportOpenerAccess;
    const openerWindow =
      openerTabId === undefined || openerTabId === null
        ? null
        : (() => {
            const isClosed = (): boolean => live.openerTabId !== openerTabId;
            const postMessage = (data: unknown, targetOrigin?: unknown, transfer?: unknown): void => {
              if (!isClosed()) live.postMessageRemote?.(openerTabId, data, targetOrigin, transfer);
            };
            const focus = (): void => { if (!isClosed()) live.focusRemote?.(openerTabId); };
            const window = {
              get window() { return window; },
              get self() { return window; },
              get frames() { return window; },
              get postMessage() { reportOpenerAccess?.("postMessage"); return postMessage; },
              get focus() { reportOpenerAccess?.("focus"); return focus; },
              get closed() { reportOpenerAccess?.("closed"); return isClosed(); },
            };
            return window;
          })();
    if (openerWindow !== null) openerWindows.set(sandbox, openerWindow);
    Object.defineProperty(sandbox, "opener", {
      configurable: true,
      enumerable: true,
      get: () => live.openerTabId === openerTabId && live.openerDisowned !== true ? openerWindow : null,
      set: (value: unknown) => {
        if (value === null) {
          live.openerDisowned = true;
          return;
        }
        Object.defineProperty(sandbox, "opener", { value, writable: true, enumerable: true, configurable: true });
      },
    });
    // `window.focus()` routes to the tab strip; `window.blur()` is an honest
    // no-op — there is no chrome focus model to move away to.
    sandbox["focus"] = (): void => live.focusWindow?.();
    sandbox["blur"] = (): void => {};
  }
}

let errorsScript: vm.Script | undefined;

function errorIntrinsics(context: vm.Context) {
  errorsScript ??= new vm.Script(`({
    TypeError, RangeError, ArrayBuffer, Uint8ClampedArray, EvalError, FunctionPrototype: Function.prototype,
    DOMException: typeof DOMException !== "undefined" ? DOMException : null
  })`);
  return errorsScript.runInContext(context) as {
    TypeError: typeof TypeError; RangeError: typeof RangeError; ArrayBuffer: typeof ArrayBuffer;
    Uint8ClampedArray: Uint8ClampedArrayConstructor; EvalError: typeof EvalError;
    FunctionPrototype: object; DOMException: typeof DOMException | null;
  };
}

export function installOpaqueOriginGlobals(context: vm.Context): void {
  vm.runInContext(`{
    const denyStorage = () => { throw new DOMException("The document has an opaque origin", "SecurityError"); };
    Object.defineProperties(globalThis, {
      origin: { get: () => "null", enumerable: true },
      localStorage: { get: denyStorage, enumerable: true },
      sessionStorage: { get: denyStorage, enumerable: true },
    });
  }`, context);
}

function dispatchCspViolations(csp: CspContext | null, loop: VirtualEventLoop, document: object): () => void {
  if (csp === null) return () => undefined;
  const target = document as { readonly referrer: string; dispatchEvent(event: SecurityPolicyViolationEvent): boolean };
  let next = 0;
  let task: number | undefined;
  const queue = (): void => {
    if (task !== undefined || next >= csp.violations.length) return;
    task = loop.setTimeout(() => {
      task = undefined;
      const batch = csp.violations.slice(next);
      next += batch.length;
      for (const violation of batch) {
        target.dispatchEvent(csp.violationEvent(violation, target.referrer));
      }
    }, 0);
  };
  const stop = csp.observeViolations(queue);
  queue();
  return () => {
    stop();
    if (task !== undefined) loop.clearTimeout(task);
  };
}

function windowTimers(loop: VirtualEventLoop, receiver: () => object) {
  const schedule = (repeating: boolean, fn: unknown, delay: unknown, args: unknown[]) => {
    if (typeof fn !== "function") return 0;
    const ms = Math.max(0, Number(delay) | 0);
    const task = () => { Reflect.apply(fn, receiver(), args); };
    return repeating ? loop.setInterval(task, ms, fn) : loop.setTimeout(task, ms, false, fn);
  };
  const clear = (id: unknown) => loop.clearTimeout(Number(id) | 0);
  return {
    setTimeout: (fn: unknown, delay?: unknown, ...args: unknown[]) => schedule(false, fn, delay, args),
    setInterval: (fn: unknown, delay?: unknown, ...args: unknown[]) => schedule(true, fn, delay, args),
    clearTimeout: clear, clearInterval: clear,
  };
}

function installDocumentObjectUrls(
  sandbox: Record<string, unknown>, registry: ObjectUrlRegistry, documentUrl: string, opaqueOrigin: boolean,
): void {
  const origin = !opaqueOrigin && URL.canParse(documentUrl) ? new URL(documentUrl).origin : "null";
  const Base = sandbox["URL"] as typeof URL;
  const mediaSource = sandbox["MediaSource"];
  sandbox["URL"] = class URL extends Base {
    static override createObjectURL(blob: Blob): string {
      if (typeof mediaSource === "function" && blob instanceof mediaSource) return super.createObjectURL(blob);
      return registry.createObjectURL(blob, origin);
    }

    static override revokeObjectURL(value: string): void {
      const url = String(value);
      if (registry.resolve(url) === undefined) super.revokeObjectURL(url);
      else registry.revokeObjectURL(url);
    }
  };
}

function workerBlobBytes(registry: ObjectUrlRegistry, url: string): Uint8Array | undefined {
  const blob = registry.resolve(url);
  return blob === undefined ? undefined : getGuestBlobData(blob)?.bytes;
}

function installBrowserGlobals(
  loop: VirtualEventLoop,
  sandbox: Record<string, unknown>,
  session: FineSession,
  viewport?: ScriptNetworkOptions["viewport"],
  consoleCapture?: (level: string, parts: string[]) => void,
  host?: NavigationHost,
  storage?: SessionStorageBag,
  fetchApi?: FetchApi,
  isolation?: DocumentIsolation,
  serviceWorker?: object,
): FetchApi {
  const href = session.url;
  const secureContext = isPotentiallyTrustworthyUrl(href);
  const mediaPreferences = createMediaPreferences();
  const pageMedia = installWindowViewport(sandbox, session, viewport);
  const navigator = {
    userAgent: BROWSER_USER_AGENT,
    appName: "Netscape",
    appVersion: "5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
    appCodeName: "Mozilla",
    product: "Gecko",
    productSub: "20030107",
    vendor: "Google Inc.",
    vendorSub: "",
    language: BROWSER_LANGUAGES[0],
    languages: [...BROWSER_LANGUAGES],
    platform: "MacIntel",
    hardwareConcurrency: 8,
    maxTouchPoints: 0,
    cookieEnabled: true,
    onLine: true,
    webdriver: false,
    doNotTrack: null,
    pdfViewerEnabled: true,
    javaEnabled: () => false,
    sendBeacon: () => true,
    // RFC 0034: real container when a registry is wired, else undefined
    // (the honest absence — pages feature-detect this member).
    ...(serviceWorker !== undefined && secureContext ? { serviceWorker } : {}),
    preferences: mediaPreferences.api,
  };
  // RFC 0031: `crossOriginIsolated` + `originAgentCluster` — read-only globals
  // off the document's parsed isolation state (boot runs before scripts).
  sandbox["crossOriginIsolated"] = isolation?.crossOriginIsolated ?? false;
  sandbox["originAgentCluster"] = isolation?.originAgentCluster ?? false;
  // `isSecureContext` — potentially-trustworthy origin (Secure Contexts
  // §3.2); COOP/COEP isolation doesn't create it but implies it in practice.
  if (serviceWorker !== undefined && secureContext) installServiceWorkerGlobals(sandbox);
  sandbox["isSecureContext"] = secureContext;
  sandbox["crypto"] = {
    getRandomValues: webcrypto.getRandomValues.bind(webcrypto),
    ...(secureContext ? { subtle: webcrypto.subtle, randomUUID: webcrypto.randomUUID.bind(webcrypto) } : {}),
  };
  installNavigationGlobals(sandbox, href, host, storage, () => session.documentUrl);
  sandbox["window"] = sandbox;
  sandbox["self"] = sandbox;
  sandbox["globalThis"] = sandbox;
  sandbox["SecurityPolicyViolationEvent"] = SecurityPolicyViolationEvent;
  sandbox["ErrorEvent"] = ErrorEvent;
  sandbox["top"] = host?.topWindow ?? sandbox;
  sandbox["parent"] = host?.parentWindow ?? sandbox;
  Object.defineProperty(sandbox, "credentialless", { value: host?.credentialless === true, enumerable: true, configurable: true });
  sandbox["frames"] = sandbox;
  sandbox["navigator"] = navigator;
  // Console API (Console §1): guest output is CAPTURED into a bounded ring
  // buffer (survivable diagnostics; DevTools-parity) — never printed, never
  // dropped silently. Errors and warnings are kept even past the cap.
  const consoleLog: { level: string; message: string }[] = [];
  sandbox["__consoleLog"] = consoleLog;
  const formatArgs = (args: unknown[]): string =>
    args
      .map((a) => {
        if (typeof a === "string") return a;
        if (typeof a === "object" && a !== null && "message" in a) {
          // Cross-realm Error: instanceof fails across vm boundaries, so
          // duck-type on the message member (name when present). Include the
          // first stack frame when the guest preserved one — site bundles
          // strip stacks at runtime, so capture whatever survives.
          const name = (a as { name?: unknown }).name;
          const message = String((a as { message?: unknown }).message);
          const label = typeof name === "string" && name !== "" ? `${name}: ${message}` : message;
          const stack = (a as { stack?: unknown }).stack;
          const firstFrame =
            typeof stack === "string"
              ? (stack.split("\n").find((l) => l.includes("at ")) ?? "").trim()
              : "";
          return firstFrame !== "" ? `${label} :: ${firstFrame.slice(0, 160)}` : label;
        }
        if (typeof a === "object" && a !== null) {
          try {
            return JSON.stringify(a) ?? "[object]";
          } catch {
            return "[unserializable]";
          }
        }
        if (typeof a === "symbol" || typeof a === "function") {
          return a.toString();
        }
        return String(a);
      })
      .join(" ");
  const record = (level: string): ((...args: unknown[]) => void) => {
    return (...args: unknown[]) => {
      const message = formatArgs(args);
      if (level === "error" || level === "warn") {
        if (consoleLog.length >= 200) consoleLog.splice(0, consoleLog.length - 199);
      } else if (consoleLog.length >= 200) {
        return;
      }
      consoleLog.push({ level, message });
    };
  };
  const quietConsole = {
    log: record("log"),
    info: record("info"),
    warn: record("warn"),
    error: record("error"),
    debug: record("debug"),
    trace: record("trace"),
    dir: record("log"),
    table: record("log"),
    group: record("group"),
    groupEnd: record("group"),
    groupCollapsed: record("group"),
    time: record("time"),
    timeEnd: record("time"),
    assert: record("assert"),
    clear: () => {
      consoleLog.length = 0;
    },
    count: record("count"),
    countReset: record("count"),
  };
  sandbox["console"] = quietConsole;
  if (consoleCapture !== undefined) {
    sandbox["__consoleSink"] = (level: string, parts: string[]): void => consoleCapture(level, parts);
  }
  sandbox["atob"] = (data: unknown) => Buffer.from(String(data), "base64").toString("binary");
  sandbox["btoa"] = (data: unknown) => Buffer.from(String(data), "binary").toString("base64");
  sandbox["matchMedia"] = createMatchMedia(() => mediaPreferences.environment(pageMedia()));
  sandbox["CSS"] ??= { ...CSS };
  const api = fetchApi ?? makeFetchApi(href);
  installEventTarget(sandbox, api, host === undefined ? undefined : session, host);
  installIdleCallbacks(sandbox, () => loop.now(), () => loop.idleBudget());
  installMessageChannel(sandbox, (fn) => loop.postMessageTask(fn));
  return api;
}

function createMemoryStorage(): {
  length: number;
  getItem: (k: unknown) => string | null;
  setItem: (k: unknown, v: unknown) => void;
  removeItem: (k: unknown) => void;
  clear: () => void;
  key: (i: unknown) => string | null;
} {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    getItem: (k) => map.get(String(k)) ?? null,
    setItem: (k, v) => {
      map.set(String(k), String(v));
    },
    removeItem: (k) => {
      map.delete(String(k));
    },
    clear: () => {
      map.clear();
    },
    key: (i) => [...map.keys()][Number(i)] ?? null,
  };
}

function documentWebSocketOptions(session: FineSession, csp: CspContext | null,
  options: Pick<ScriptNetworkOptions, "wsTransport" | "cookieJar" | "hsts">): WorkerWebSocketOptions {
  const source = options.wsTransport;
  const transport: WsTransport | undefined = source === undefined ? undefined : {
    connect: (url, peer, signal) => {
      options.hsts?.upgrade(url);
      if (url.protocol === "ws:" && isPotentiallyTrustworthyUrl(session.url) && !isPotentiallyTrustworthyUrl(url.href)) {
        throw new TypeError(`Mixed Content: insecure WebSocket '${url.href}' from secure context '${session.url}' was blocked`);
      }
      if (csp !== null) {
        const gated = csp.gateSubresourceUrl(url.href);
        if (gated.blocked || !csp.check("connect", gated.url).allowed) {
          throw new TypeError(`Refused to connect to '${url.href}' because it violates the document's Content Security Policy directive: "connect-src".`);
        }
        if (gated.url !== url.href) url = new URL(gated.url);
      }
      return source.connect(url, peer, signal);
    },
  };
  return { initiator: session.url, opaqueInitiator: csp?.allowsSandbox("allow-same-origin") === false,
    ...(options.cookieJar === undefined ? {} : { jar: options.cookieJar }), ...(transport === undefined ? {} : { transport }) };
}

export function runScriptsOnSession(
  session: FineSession,
  sources: readonly string[],
  resources: ReadonlyMap<string, VirtualResource> = new Map(),
  options: {
    readonly wsTransport?: WsTransport;
    readonly cookieJar?: CookieJar;
    readonly csp?: import("./csp.js").CspContext | null;
    /** RFC 0033: drawImage(imgEl) source resolution (decodedImages). */
    readonly canvasImageSource?: (
      nodeId: import("@browser-engine/ir").NodeId,
    ) => import("@browser-engine/ir").DecodedImage | undefined;
    /** RFC 0034: navigator.serviceWorker backing registry. */
    readonly serviceWorkerRegistry?: import("./service-worker.js").ServiceWorkerRegistry;
    /** RFC 0042: shared-worker registry (absent ⇒ per-session default). */
    readonly sharedWorkerRegistry?: import("./shared-worker-global.js").SharedWorkerRegistry;
    /** RFC 0035: the document's media engine. */
    readonly media?: import("./media.js").MediaEngine;
  } = {},
): EventDrivenRun {
  const locationBox: { current: unknown } = { current: null };
  const loop = new VirtualEventLoop();
  const csp = options.csp ?? session.csp ?? null;
  // RFC 0032: live dedicated workers spawned by this document — the run
  // disposes them (an unref'd thread still pins `node --test` runs).
  const liveWorkers = new Set<() => void>();
  const workerSocketHistory = new Set<() => void>();
  const webSocket = documentWebSocketOptions(session, csp, options);
  const objectUrls = new ObjectUrlRegistry();
  const { document, globals: domGlobals, installNamedProperties, installBodyWindowHandlers, mutations, tickAnimations, hasActiveAnimations, ui, bindWsRealm, canvasBitmaps, disconnectWebSocketsForHistory, disposeDocumentResources } =
    buildDocumentApi(session, {
      locationBox,
      animationTime: () => loop.now(),
      scheduleGeometryFrame: (fn) => loop.afterAnimationFrame(fn),
      windowEventTarget: () => window,
      dispatchWindowEvent: (event, capture) => dispatchWindowListeners(sandbox, event, capture),
      inlineHandlerCompiler: (body) => vm.compileFunction(body, ["event"], { parsingContext: context }),
      // Observer delivery rides the SAME microtask queue guests see, so
      // MutationObserver callbacks interleave with queueMicrotask in FIFO order.
      queueMicrotask: (fn) => loop.microtask(fn),
      queueDomTask: fn => loop.queueDomTask(fn),
      ...(options.wsTransport !== undefined ? { wsTransport: options.wsTransport } : {}),
      ...(options.cookieJar !== undefined ? { cookieJar: options.cookieJar } : {}),
      ...(options.canvasImageSource !== undefined ? { canvasImageSource: options.canvasImageSource } : {}),
      ...(options.media !== undefined
        ? {
            media: options.media,
            mediaClock: {
              now: () => loop.now(),
              setTimeout: (fn: () => void, ms: number) => loop.setTimeout(fn, ms, true),
              clearTimeout: (id: number) => loop.clearTimeout(id),
            },
          }
        : {}),
    });
  loop.onAnimationFrame((now) => {
    tickAnimations(now);
    options.media?.runVideoFrameCallbacks(now, false, (error) => { throw error; });
  }, () => hasActiveAnimations() || options.media?.hasVideoFrameCallbacks() === true);

  // The fetch api bundle is shared with the sandbox classes (installed via
  // installBrowserGlobals below) so `instanceof` holds for guest-constructed
  // Request objects passed back into fetch — one bundle per document.
  const fetchApi = makeFetchApi(session.requestUrl, () => session.baseUrl);
  // Bound to the REALM's TypeError once the vm context exists (fetch
  // rejections fire at drain time — after context creation) so guest
  // `instanceof TypeError` holds across the realm boundary.
  let realmTypeError: typeof TypeError | undefined;
  const fetchFn = (input: unknown, init?: unknown): Thenable<object> => {
    // Normalization is synchronous — Request construction errors throw here,
    // before any async step (matching the platform's argument checking).
    const request = new fetchApi.Request(input, init);
    const deferred = loop.deferred<object>();
    const signal = request.signal as { aborted?: boolean } | null | undefined;
    // RFC 0027: `connect-src` — a refused URL rejects the fetch promise with a
    // TypeError (Fetch §5.6's network-error path), never reaching the map.
    if (csp !== null && !csp.check("connect", request.url).allowed) {
      loop.microtask(() =>
        deferred.reject(
          new TypeError(
            `Refused to connect to '${request.url}' because it violates the document's Content Security Policy directive: "connect-src".`,
          ),
        ),
      );
      return deferred;
    }
    const opaque = csp?.allowsSandbox("allow-same-origin") === false;
    if (request.mode === "same-origin" && virtualCorsOrigin(request.url, session.requestUrl, opaque) !== undefined) {
      loop.microtask(() =>
        deferred.reject(
          // The realm's own TypeError — guest `instanceof TypeError` holds.
          new (realmTypeError ?? TypeError)(
            `Failed to fetch: request mode "same-origin" cannot fetch cross-origin URL '${request.url}'`,
          ),
        ),
      );
      return deferred;
    }
    // RFC 0029: baseline mixed content is CLIENT-side policy — the virtual
    // Map transport enforces the same block rules as the real stack (fetch
    // lands on destination "empty": blockable, not upgradable).
    const mixed = mixedContentVerdict(request.url, session.requestUrl, "empty", request.mode);
    if (mixed.action === "block") {
      loop.microtask(() =>
        deferred.reject(
          new (realmTypeError ?? TypeError)(
            `Mixed Content: fetch of insecure URL '${request.url}' from secure context '${session.url}' was blocked`,
          ),
        ),
      );
      return deferred;
    }
    const fetchUrl = mixed.action === "upgrade" ? mixed.url : request.url;
    if (signal?.aborted === true) {
      // Fetch §4.3: a pre-aborted signal REJECTS the fetch promise with an
      // "AbortError" DOMException. (HTTP-level failures like 404 resolve an
      // ok=false Response; transport errors and aborts reject.) The realm's
      // own DOMException is installed on the sandbox after context creation.
      loop.microtask(() =>
        deferred.reject(
          new ((sandbox["DOMException"] as typeof DOMException | undefined) ?? DOMException)(
            "The operation was aborted.",
            "AbortError",
          ),
        ),
      );
      return deferred;
    }
    const foreignOrigin = virtualCorsOrigin(fetchUrl, session.requestUrl, opaque);
    if (foreignOrigin !== undefined && request.mode === "no-cors" && request.redirect !== "follow") {
      loop.microtask(() =>
        deferred.reject(
          new (realmTypeError ?? TypeError)(
            `Failed to fetch: request mode "no-cors" requires redirect mode "follow"`,
          ),
        ),
      );
      return deferred;
    }
    loop.microtask(() => {
      try {
        const origin = request.mode === "cors" ? foreignOrigin : undefined;
        if (origin !== undefined) {
          checkVirtualPreflight(request, origin, virtualResourceResponse(resources.get(`OPTIONS ${fetchUrl}`), fetchUrl));
        }
        const resource = resources.get(`${request.method} ${fetchUrl}`) ?? resources.get(fetchUrl) ?? resources.get(String(input));
        const raw = virtualResourceResponse(resource, fetchUrl);
        const filtered = origin !== undefined ? filterVirtualCors(raw, origin, request.credentials === "include")
          : request.mode === "no-cors" && foreignOrigin !== undefined ? { ...raw, type: "opaque" }
          : { ...raw, type: "basic" };
        const redirect = raw.status === 301 || raw.status === 302 || raw.status === 303 ||
          raw.status === 307 || raw.status === 308;
        if (redirect && request.redirect === "error") throw new TypeError("Failed to fetch: redirect mode is error");
        const response = redirect && request.redirect === "manual"
          ? { ...filtered, type: "opaqueredirect" } : filtered;
        deferred.resolve(fetchApi.responseFromRaw(response));
      } catch (error) {
        deferred.reject(new (realmTypeError ?? TypeError)(error instanceof Error ? error.message : String(error)));
      }
    });
    return deferred;
  };

  const fetchInWorker: WorkerFetchBroker = async (url, init) => {
    const res = await fetchFn(url, {
      method: init.method,
      headers: init.headers !== undefined ? Object.fromEntries(init.headers) : undefined,
      body: init.body ?? undefined,
      credentials: init.credentials,
      mode: init.mode,
      redirect: init.redirect,
    });
    return toWorkerFetchResultAsync(await adaptResponseLike(res, url));
  };

  const context = vm.createContext(vm.constants?.DONT_CONTEXTIFY ?? {});
  const sandbox: Record<string, unknown> = Object.assign(context, {
    document,
    ...domGlobals,
    ...windowTimers(loop, () => window),
    queueMicrotask: (fn: unknown) => {
      if (typeof fn === "function") loop.microtask(fn as () => void);
    },
    requestAnimationFrame: (fn: unknown) =>
      typeof fn === "function" ? loop.requestAnimationFrame(fn as (t: number) => void) : 0,
    cancelAnimationFrame: (id: unknown) => loop.cancelAnimationFrame(Number(id)),
    fetch: fetchFn,
    // RFC 0032: workers spawn from the sync runner too — the virtual
    // resource map is the worker-source channel here.
    Worker: makeWorkerCtor({
      loop,
      resolveBlob: (url) => workerBlobBytes(objectUrls, url),
      documentUrl: session.url,
      baseUrl: () => documentBaseUrl(session.dom, session.url),
      sandbox: () => sandbox,
      typeError: (message) => new (realmTypeError ?? TypeError)(message),
      fetchWorkerSource: (u) => {
        return Promise.resolve(virtualResourceBytes(resources.get(u)));
      },
      csp,
      registerWorker: (dispose) => liveWorkers.add(dispose),
      webSocket,
      registerWebSocketHistory: (disconnect) => workerSocketHistory.add(disconnect),
      // RFC 0032: worker `fetch` runs on the PAGE's stack, so `connect-src`,
      // cookies and mixed-content policy do not vanish at the thread edge.
      fetchInWorker,
      fontResource: (url) => session.fontResource(url, csp),
    }),
    // RFC 0042: SharedWorker — the virtual resource map is the script
    // channel; a caller-supplied registry shares realms across pages.
    SharedWorker: makeSharedWorkerCtor({
      loop,
      documentUrl: session.url,
      fetchInWorker,
      webSocket,
      fetchWorkerSource: (u) => {
        return Promise.resolve(virtualResourceBytes(resources.get(u)));
      },
      csp,
      registry: options.sharedWorkerRegistry ?? new SharedWorkerRegistry(),
      registerWorker: (dispose) => liveWorkers.add(dispose),
    }),
  });
  installWindowScrollOffsets(sandbox, domGlobals);
  installBrowserGlobals(
    loop,
    sandbox,
    session,
    undefined,
    undefined,
    undefined,
    undefined,
    fetchApi,
    session.isolation,
    // RFC 0034: navigator.serviceWorker — a real container when the session
    // network stack carries a registry; inbound worker→page messages dispatch
    // as virtual-loop tasks like every other inbound event.
    ...(options.serviceWorkerRegistry !== undefined
      ? [createServiceWorkerContainer({
          registry: options.serviceWorkerRegistry,
          pageUrl: session.url,
          postTask: (fn) => loop.postMessageTask(fn),
          typeError: (message) => new (realmTypeError ?? TypeError)(message),
        })]
      : []),
  );
  loop.taskTimeline = new ResourceTimingTimeline();
  installResourceTiming(sandbox, loop.taskTimeline, session.url);
  installDocumentObjectUrls(sandbox, objectUrls, session.requestUrl, csp?.allowsSandbox("allow-same-origin") === false);
  const stopCspEvents = dispatchCspViolations(csp, loop, document);
  options.media?.installEncryptedMedia(sandbox, session.url);
  locationBox.current = sandbox["location"];
  installXMLHttpRequest(
    sandbox,
    (sandbox["fetch"] as (input: unknown, init?: unknown) => Promise<object>),
    () => session.baseUrl,
  );

  let error: string | null = null;
  const window = bindMessageRealm(sandbox, context);
  bindStorageRealm(sandbox, context, window);
  if (csp?.allowsSandbox("allow-same-origin") === false) installOpaqueOriginGlobals(context);
  const stopNamedProperties = installNamedProperties(context);
  const stopBodyWindowHandlers = installBodyWindowHandlers(sandbox);
  // Bind the realm's own error intrinsics so API-thrown errors pass guest
  // `instanceof TypeError`/`instanceof DOMException` checks (host-constructed
  // errors fail cross-realm identity).
  {
    const errs = errorIntrinsics(context);
    // Node's vm realm has no DOMException intrinsic — fall back to the
    // guest-package class, installed as the sandbox global so guest
    // `e instanceof DOMException` still holds.
    const de = errs.DOMException ?? DOMException;
    fetchApi.bindRealmErrors({ ...errs, DOMException: de });
    sandbox["DOMException"] = de;
    realmTypeError = errs.TypeError;
    // RFC 0022: realm ArrayBuffer for binaryType:"arraybuffer" delivery.
    bindWsRealm(errs);
    // RFC 0027: `unsafe-eval` — replace the realm's eval/Function globals with
    // throwing stubs when an enforcing policy omits the keyword.
    if (csp !== null && !csp.allowsEval) {
      const blockedEval = (): never => {
        csp.recordBlockedEval();
        throw new errs.EvalError(
          "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script",
        );
      };
      sandbox["eval"] = blockedEval;
      sandbox["Function"] = new Proxy(Function, {
        construct: () => blockedEval(),
        apply: () => blockedEval(),
      });
    }
  }
  for (const source of sources) {
    if (source.trim() === "") continue;
    try {
      vm.runInContext(source, context, { timeout: 5000 });
    } catch (e) {
      if (error === null) error = e instanceof Error ? e.message : String(e);
    }
  }
  try {
    loop.drain();
  } catch (e) {
    if (error === null) error = e instanceof Error ? e.message : String(e);
  }

  return {
    microtasks: loop.microtaskCount,
    timers: loop.timerCount,
    frames: loop.frameCount,
    mutations: mutations(),
    error,
    sandbox,
    context,
    getMutations: mutations,
    drain: () => loop.drain(),
    disconnectWebSocketsForHistory: () => {
      disconnectWebSocketsForHistory();
      for (const disconnect of workerSocketHistory) disconnect();
    },
    disposeWorkers: () => {
      disposeMessageRealm(sandbox);
      disconnectDocumentStorage(sandbox);
      stopCspEvents();
      stopNamedProperties();
      stopBodyWindowHandlers();
      for (const dispose of [...liveWorkers]) dispose();
      liveWorkers.clear();
      workerSocketHistory.clear();
      objectUrls.clear();
      disposeDocumentResources();
    },
    canvasBitmaps,
    ui,
  };
}

type ScriptSource = string | Promise<string | null> | (() => string | null);

export function runScriptsOnSessionReal(
  session: FineSession,
  sources: readonly ScriptSource[],
  fetchFn: FetchFn = defaultFetch,
  options: ScriptNetworkOptions = {},
): Promise<EventDrivenRun> {
  return runInDocument(options.sessionHost === undefined ? undefined : session,
    () => runScriptsOnSessionRealInner(session, sources, fetchFn, options));
}

async function runScriptsOnSessionRealInner(
  session: FineSession,
  sources: readonly ScriptSource[],
  fetchFn: FetchFn = defaultFetch,
  options: ScriptNetworkOptions = {},
): Promise<EventDrivenRun> {
  if (canvasKitIfReady() === undefined && !(options.deferCanvasKit && deferCanvasKitInitialization())) await loadCanvasKit();
  const locationBox: { current: unknown } = { current: null };
  const box = options.currentScriptBox ?? { current: null };
  let parserScript: NodeId | null = null;
  let ignoreDestructiveWrite = false;
  type ParserScriptTask = { active: () => boolean; execute: (task: () => void) => void };
  let writtenScriptEvaluator: ((node: NodeId, parser?: ParserScriptTask) => void | Promise<void>) | null = null;
  // Late-bound dynamic script evaluator: the vm context exists only after
  // the sandbox is fully assembled, but appendChild can fire any time.
  let dynamicScriptEvaluator: ((nodeId: NodeId) => void) | null = null;
  let loopErrorSink: ((error: unknown) => void) | null = null;
  const navHost = options.sessionHost;
  // RFC 0032: live dedicated workers — the run disposes them on teardown.
  const liveWorkers = new Set<() => void>();
  const workerSocketHistory = new Set<() => void>();
  const objectUrls = new ObjectUrlRegistry();
  let disposed = false;
  let resumeParser: (() => void) | undefined;
  const wakeParser = () => resumeParser?.();
  const loop = new VirtualEventLoop({
    realTime: true,
    enqueueMicrotask: (fn) => queueMicrotask(() => { if (!disposed) fn(); }),
    onTaskQueued: wakeParser,
  });
  loop.setHidden(options.initiallyHidden === true);
  const microtaskCheckpoint = (): Promise<void> => new Promise((resolve) => { setImmediate(resolve); });
  let draining: Promise<void> | undefined;
  const scriptDocument = navHost === undefined ? undefined : session;
  const drainTasks = (maxSteps: number, maxFrames: number, deadline: number): Promise<void> =>
    draining ??= runInDocument(scriptDocument,
      () => loop.drainWithMicrotasks(microtaskCheckpoint, maxSteps, maxFrames, deadline, () => !disposed,
        maxFrames > 0 && Number.isFinite(deadline) && options.media?.needsVideoData(3500) === true,
        maxFrames > 0 && Number.isFinite(deadline) && options.media ? () => options.media!.hasDueVideoFrame() : undefined))
      .finally(() => { draining = undefined; });
  const waitForDocumentWork = async <T>(work: Promise<T>): Promise<T | undefined> => {
    const state: { settled?: { value: T } | { error: unknown } } = {};
    void work.then(
      (value) => { state.settled = { value }; wakeParser(); },
      (error: unknown) => { state.settled = { error }; wakeParser(); },
    );
    await Promise.resolve();
    while (state.settled === undefined && !disposed) {
      await drainTasks(1000, 1, performance.now() + 8);
      if (state.settled !== undefined || disposed) break;
      const next = loop.nextTaskAt();
      await new Promise<void>((resolve) => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        resumeParser = () => {
          resumeParser = undefined;
          if (timer !== undefined) clearTimeout(timer);
          resolve();
        };
        if (next !== undefined) timer = setTimeout(resumeParser, Math.max(0, next - performance.timeOrigin - performance.now()));
      });
    }
    if (disposed || state.settled === undefined) return undefined;
    if ("error" in state.settled) throw state.settled.error;
    return state.settled.value;
  };
  // RFC 0027: the document's CSP context — options take precedence, else the
  // session's installed policy (set by the app layer from response headers).
  const csp = options.csp ?? session.csp ?? null;
  const webSocket = documentWebSocketOptions(session, csp, options);
  const stylesheetJobs = new Set<() => void>();
  const { document, elementFor, globals: domGlobals, installNamedProperties, installBodyWindowHandlers, mutations, tickAnimations, hasActiveAnimations, setHidden, fireDocumentLifecycleEvents, advanceParserToggles, finishParserInsertion, fireWindowLoad, checkFontReadiness, fireScriptElementEvent, clickElement, dispatchElementEvent, replaceText, ui, bindWsRealm, canvasBitmaps, disconnectWebSocketsForHistory, disposeDocumentResources, publishDocumentScrollRange, updateDocumentScroll, scrollState, scrollToFragment, publishImage, publishImageFailure, observeImageRequest, hasPendingEagerImages } =
    buildDocumentApi(session, {
      initiallyHidden: options.initiallyHidden === true,
      // App runtime reads the real FragmentTree. A stub here made
      // getBoundingClientRect and the observers report empty boxes.
      // Reuse the tree across reads in one script turn; observers that probe
      // dozens of elements must not trigger dozens of full layouts.
      geometryMode: "cached",
      animationTime: () => loop.now(),
      hasPendingStylesheets: () => stylesheetJobs.size > 0,
      locationBox,
      windowEventTarget: () => window,
      documentView: () => disposed ? null : viewForDocument(session, navHost, window),
      documentExecution: scriptDocument,
      dispatchWindowEvent: (event, capture) => dispatchWindowListeners(sandbox, event, capture),
      inlineHandlerCompiler: (body) => vm.compileFunction(body, ["event"], { parsingContext: context }),
      currentScriptBox: box,
      parserScript: () => parserScript,
      ignoreDestructiveWrite: () => ignoreDestructiveWrite,
      onWrittenScript: (node, active, execute) => writtenScriptEvaluator?.(node, { active, execute }),
      onDocumentOpened: () => resetWindowListeners(sandbox),
      onDocumentClosed: () => {
        fireDocumentLifecycleEvents();
        fireWindowLoad(window, dispatchLoadEvent);
      },
      openWindow: (url, name, features) => {
        const open = sandbox["open"];
        return typeof open === "function" ? Reflect.apply(open as (...args: unknown[]) => unknown, window, [url, name, features]) : null;
      },
      queueMicrotask: (fn) => loop.microtask(fn),
      queueDomTask: fn => loop.queueDomTask(fn),
      scheduleFrame: (fn) => { loop.requestAnimationFrame(fn); },
      scheduleGeometryFrame: (fn) => loop.afterAnimationFrame(fn),
      scheduleScroll: (fn) => loop.beforeAnimationFrame(fn),
      ...(options.viewport !== undefined ? { viewport: options.viewport } : {}),
      // RFC 0027: WebSocket targets are `connect-src` fetches — wrap the host
      // transport so a refused URL fails the socket before any bytes move
      // (the WS layer surfaces the throw as error + 1006 close events).
      ...(webSocket.transport !== undefined ? { wsTransport: webSocket.transport } : {}),
      ...(options.cookieJar !== undefined ? { cookieJar: options.cookieJar } : {}),
      onDynamicScript: (nodeId: NodeId) => dynamicScriptEvaluator?.(nodeId),
      ...(options.canvasImageSource !== undefined ? { canvasImageSource: options.canvasImageSource } : {}),
      ...(options.fetchElementImage === undefined ? {} : {
        fetchElementImage: (...args: Parameters<NonNullable<ScriptNetworkOptions["fetchElementImage"]>>) => trackWork(options.fetchElementImage!(...args)),
      }),
      ...(options.readCachedImage === undefined ? {} : { readCachedImage: options.readCachedImage }),
      ...(options.hasImageResource === undefined ? {} : { hasImageResource: options.hasImageResource }),
      ...(options.media !== undefined
        ? {
            media: options.media,
            mediaClock: {
              now: () => loop.now(),
              setTimeout: (fn: () => void, ms: number) => loop.setTimeout(fn, ms, true),
              clearTimeout: (id: number) => loop.clearTimeout(id),
            },
          }
        : {}),
      // RFC 0011: link clicks and form submissions become real host
      // navigations — target dispatch (_blank/_parent/_top) lives in the host.
      ...(options.frameLookup !== undefined ? { frameLookup: options.frameLookup } : {}),
      ...(navHost !== undefined
        ? {
            userActivation: () => navHost.activate?.(),
            navigator: (url: string, init?: ActivationInit) => {
              if (init?.target !== undefined && navHost.navigateTarget !== undefined) {
                navHost.navigateTarget(url, init.target, init);
                return;
              }
              if (navHost.submitFromDocument !== undefined) navHost.submitFromDocument(url, init);
              else if (navHost.submit !== undefined) navHost.submit(url, init);
              else navHost.assign(url);
            },
          }
        : {}),
      // listener exceptions (lifecycle + document.dispatchEvent) surface as
      // the run's error instead of vanishing
      onListenerError: (error: unknown) => {
        if (error === null) return;
        loopErrorSink?.(error);
      },
    });
  if (navHost !== undefined) session.setFragmentScroller(scrollToFragment, () => scrollState().y);
  loop.onAnimationFrame((now) => {
    tickAnimations(now);
    options.media?.runVideoFrameCallbacks(now, true, (error) => loopErrorSink?.(error));
  }, () => hasActiveAnimations() || options.media?.hasVideoFrameCallbacks() === true);
  const decoder = new TextDecoder();
  let inflight = 0;
  const waiters = new Set<() => void>();
  const finishWork = () => {
    if (--inflight === 0) for (const resume of waiters) resume();
  };
  const opaqueOrigin = csp?.allowsSandbox("allow-same-origin") === false;
  const classicScriptMuted = (url: string | null, node: DomNode | undefined): boolean => {
    if (url === null || !node?.attrs?.get("src")) return false;
    const crossOrigin = node.attrs.get("crossorigin");
    if (crossOrigin !== undefined) return false;
    const muted = options.scriptMutedErrors?.(url);
    if (muted !== undefined) return muted;
    const script = new URL(url, session.baseUrl);
    return (script.protocol === "http:" || script.protocol === "https:") &&
      (opaqueOrigin || script.origin !== new URL(session.requestUrl).origin);
  };
  const resourceTiming = options.resourceTiming ?? new ResourceTimingTimeline();
  const defaultNetwork = options.browserFetch === undefined && fetchFn === defaultFetch
    ? createBrowserNetworkStack() : undefined;
  const hsts = options.hsts ?? defaultNetwork?.hsts;
  const browserFetch = options.browserFetch ?? (defaultNetwork === undefined
    ? undefined
    : networkStackToBrowserFetch(defaultNetwork, session.requestUrl, session.isolation.coep, undefined, opaqueOrigin, options.addressSpace, resourceTiming.report));

  const resolveFetchUrl = (input: unknown): string => {
    const raw = String(input);
    try {
      return new URL(raw, session.baseUrl).href;
    } catch {
      return raw;
    }
  };
  // RFC 0019: the guest fetch goes through the shared makeFetchApi facade —
  // Request-input normalization, init merging (method/headers/body/mode/
  // credentials/referrerPolicy), forbidden methods, and abort handling all
  // live there; this runner only supplies the transport core. Responses are
  // real guest `Response` instances (clone/bodyUsed/body stream work).
  const fetchApi = makeFetchApi(session.requestUrl, () => session.baseUrl);
  // Bound to the realm's TypeError after vm context creation so fetch
  // rejections pass guest `instanceof TypeError` checks.
  let realmTypeError: typeof TypeError | undefined;
  const fetchCore = async (req: NormalizedRequest, initiatorType?: string): Promise<RawFetchResult> => {
    // RFC 0027: `connect-src` — a refused URL rejects the fetch promise with
    // a TypeError (Fetch §5.6's "network error" path); mixed-content upgrade
    // applies first. `blockedUrl` in the violation records the ORIGINAL URL.
    let url = hsts?.upgradeUrl(req.url) ?? req.url;
    if (csp !== null) {
      const gated = csp.gateSubresourceUrl(url);
      const refused = gated.blocked || !csp.check("connect", gated.url).allowed;
      if (refused) {
        throw new TypeError(
          `Refused to connect to '${url}' because it violates the document's Content Security Policy directive: "connect-src".`,
        );
      }
      url = gated.url;
    }
    // RFC 0029: baseline mixed content — an http target from a secure
    // document rejects (fetch lands on destination "empty": blockable).
    // The stack-backed browserFetch path repeats this check in the stack.
    const mixed = mixedContentVerdict(url, session.requestUrl, "empty", req.mode);
    if (mixed.action === "block") {
      throw new TypeError(
        `Mixed Content: fetch of insecure URL '${url}' from secure context '${session.url}' was blocked`,
      );
    }
    if (mixed.action === "upgrade") url = mixed.url;
    const origin = virtualCorsOrigin(url, session.requestUrl, opaqueOrigin);
    if (req.mode === "same-origin" && origin !== undefined) {
      // Realm TypeError — guest `instanceof TypeError` holds.
      throw new (realmTypeError ?? TypeError)(
        `Failed to fetch: request mode "same-origin" cannot fetch cross-origin URL '${url}'`,
      );
    }
    if (browserFetch !== undefined) {
      // The injected stack-backed fetch gets the full init so the same
      // transport sees exactly what the guest asked for.
      const res = await browserFetch(url, {
        method: req.method,
        headers: req.headers,
        body: req.body,
        signal: req.signal,
        mode: req.mode,
        credentials: req.credentials,
        cache: req.cache,
        redirect: req.redirect,
        integrity: req.integrity,
        referrer: req.referrer,
        referrerPolicy: req.referrerPolicy,
      }, initiatorType);
      const raw = await adaptResponseLike(res, url);
      const responseOrigin = origin ?? virtualCorsOrigin(raw.url || url, session.requestUrl, opaqueOrigin);
      return req.mode === "cors" && responseOrigin !== undefined && raw.type !== "cors" && raw.type !== "opaqueredirect"
        ? filterVirtualCors(raw, responseOrigin, req.credentials === "include") : raw;
    }
    if (req.mode === "cors" && origin !== undefined) checkVirtualPreflight(req, origin, undefined);
    const bytes = await fetchFn(url);
    // no-cors filtering happens in makeFetch (opaque filtered response). The
    // bytes still travel; script is not given status, headers, URL, or body.
    const ok = bytes !== undefined;
    const body = ok ? bytes : new Uint8Array();
    const text = ok ? decoder.decode(bytes) : "";
    const looksJson =
      ok &&
      (text.trimStart().startsWith("{") ||
        text.trimStart().startsWith("[") ||
        url.includes("/x/") ||
        url.includes("api.") ||
        url.endsWith(".json"));
    const contentType = !ok
      ? "text/plain"
      : looksJson
        ? "application/json; charset=utf-8"
        : url.includes(".js")
          ? "application/javascript; charset=utf-8"
          : url.includes(".css")
            ? "text/css; charset=utf-8"
            : "text/html; charset=utf-8";
    const raw: RawFetchResult = {
      status: ok ? 200 : 404,
      url,
      headers: { "content-type": contentType, "content-length": String(body.byteLength) },
      body,
    };
    return req.mode === "cors" && origin !== undefined
      ? filterVirtualCors(raw, origin, req.credentials === "include") : raw;
  };
  const guestFetch = fetchApi.makeFetch(fetchCore, opaqueOrigin);
  const xhrFetch = fetchApi.makeFetch((req) => fetchCore(req, "xmlhttprequest"), opaqueOrigin);
  const workerFetch = fetchApi.makeFetch((req) => fetchCore(req, "worker"), opaqueOrigin);
  const trackWork = <T>(work: Promise<T>): Promise<T> => {
    inflight++;
    void work.then(finishWork, finishWork);
    return work;
  };
  const fetchImpl = (input: unknown, init?: unknown): Promise<object> =>
    trackWork(guestFetch(input, init) as Promise<object>);

  const fetchInWorker: WorkerFetchBroker = async (url, init) => {
    const res = await trackWork(workerFetch(url, {
      method: init.method,
      headers: init.headers !== undefined ? Object.fromEntries(init.headers) : undefined,
      body: init.body ?? undefined,
      credentials: init.credentials,
      mode: init.mode,
      redirect: init.redirect,
    }));
    return toWorkerFetchResultAsync(await adaptResponseLike(res, url));
  };

  const context = vm.createContext(vm.constants?.DONT_CONTEXTIFY ?? {});
  const sandbox: Record<string, unknown> = Object.assign(context, {
    document,
    ...domGlobals,
    ...windowTimers(loop, () => window),
    queueMicrotask: (fn: unknown) => {
      if (typeof fn !== "function") {
        throw new (realmTypeError ?? TypeError)("queueMicrotask requires a callback");
      }
      loop.microtask(() => {
        try {
          Reflect.apply(fn, undefined, []);
        } catch (cause) {
          const event = new ErrorEvent("error", { cancelable: true, error: cause, message: String(cause) });
          event._setTarget(window);
          event._setCurrentTarget(window);
          try {
            if (dispatchLoadEvent(event)) throw cause;
          } finally {
            event._setCurrentTarget(null);
          }
        }
      });
    },
    requestAnimationFrame: (fn: unknown) =>
      typeof fn === "function" ? loop.requestAnimationFrame(fn as (t: number) => void) : 0,
    cancelAnimationFrame: (id: unknown) => loop.cancelAnimationFrame(Number(id)),
    fetch: fetchImpl,
    // RFC 0032: `new Worker(url)` spawns a REAL worker_threads realm — the
    // source rides the document's fetch channel (destination "worker"),
    // `worker-src` gates the spawn, inbound messages are loop tasks.
    Worker: makeWorkerCtor({
      loop,
      resolveBlob: (url) => workerBlobBytes(objectUrls, url),
      documentUrl: session.requestUrl,
      baseUrl: () => session.baseUrl,
      sandbox: () => sandbox,
      typeError: (message) => new (realmTypeError ?? TypeError)(message),
      fetchWorkerSource:
        options.fetchWorkerSource ?? ((u) => Promise.resolve(fetchFn(u))),
      csp,
      registerWorker: (dispose) => liveWorkers.add(dispose),
      webSocket,
      registerWebSocketHistory: (disconnect) => workerSocketHistory.add(disconnect),
      fetchInWorker,
      fontResource: (url) => trackWork(session.fontResource(url, csp)),
    }),
    // RFC 0042: `new SharedWorker(url)` — shared realm per (url,name); the
    // stack-bound registry makes navigations/iframes share workers.
    SharedWorker: makeSharedWorkerCtor({
      loop,
      documentUrl: session.url,
      fetchInWorker,
      webSocket,
      fetchWorkerSource: async (u, entry) => options.fetchWorkerSource === undefined
        ? fetchFn(u) : workerScriptBytes(await options.fetchWorkerSource(u, entry)),
      ...(options.fetchSharedWorkerSource !== undefined
        ? { fetchSharedWorkerSource: options.fetchSharedWorkerSource }
        : {}),
      csp,
      registry: options.sharedWorkerRegistry ?? new SharedWorkerRegistry(),
      registerWorker: (dispose) => liveWorkers.add(dispose),
    }),
  });
  installBrowserGlobals(
    loop,
    sandbox,
    session,
    options.viewport,
    undefined,
    options.sessionHost,
    options.storage,
    fetchApi,
    session.isolation,
    ...(options.serviceWorkerRegistry !== undefined
      ? [createServiceWorkerContainer({
          registry: options.serviceWorkerRegistry,
          pageUrl: session.url,
          ...(options.addressSpace !== undefined ? { initiatorAddressSpace: options.addressSpace } : {}),
          postTask: (fn) => loop.postMessageTask(fn),
          typeError: (message) => new (realmTypeError ?? TypeError)(message),
        })]
      : []),
  );
  installDocumentObjectUrls(sandbox, objectUrls, session.requestUrl, csp?.allowsSandbox("allow-same-origin") === false);
  const stopCspEvents = dispatchCspViolations(csp, loop, document);
  options.media?.installEncryptedMedia(sandbox, session.url);
  loop.taskTimeline = resourceTiming;
  installResourceTiming(sandbox, resourceTiming, session.url);
  // document.location must be the SAME object as window.location (HTML §7.3);
  // hand the document getter the installed location after globals exist.
  locationBox.current = sandbox["location"];
  installWindowScrollOffsets(sandbox, domGlobals);
  installXMLHttpRequest(sandbox, (input, init) => trackWork(xhrFetch(input, init)), () => session.baseUrl);

  let error: string | null = null;
  const window = bindMessageRealm(sandbox, context);
  bindStorageRealm(sandbox, context, window);
  if (csp?.allowsSandbox("allow-same-origin") === false) installOpaqueOriginGlobals(context);
  const stopNamedProperties = installNamedProperties(context);
  const stopBodyWindowHandlers = installBodyWindowHandlers(sandbox);
  const dispatchLoadEvent = sandbox["dispatchEvent"] as (event: unknown) => boolean;
  const closePromiseRealm = registerPromiseRealm(context, sandbox, task => {
    if (!disposed) loop.setTimeout(task, 0);
  });
  // Bind realm error intrinsics (same rationale as the virtual runner).
  {
    const errs = errorIntrinsics(context);
    const de = errs.DOMException ?? DOMException;
    fetchApi.bindRealmErrors({ ...errs, DOMException: de });
    sandbox["DOMException"] = de;
    realmTypeError = errs.TypeError;
    bindWsRealm(errs);
    // RFC 0027: `unsafe-eval` — with an enforcing script-src/default-src that
    // lacks the keyword, the realm's `eval`/`Function` globals become throwing
    // stubs (the VM's own eval machinery is unaffected; guest code sees
    // EvalError like a real CSP-blocked eval).
    if (csp !== null && !csp.allowsEval) {
      const blockedEval = (): never => {
        csp.recordBlockedEval();
        throw new errs.EvalError(
          "Refused to evaluate a string as JavaScript because 'unsafe-eval' is not an allowed source of script",
        );
      };
      sandbox["eval"] = blockedEval;
      sandbox["Function"] = new Proxy(Function, {
        construct: () => blockedEval(),
        apply: () => blockedEval(),
      });
    }
  }
  // `window.open(url,'_self')` must return the realm's OWN WindowProxy — the
  // contextified global — not a host-side wrapper (identity breaks across
  // the vm boundary otherwise).
  const disposeRuntime = (): void => {
    if (disposed) return;
    disposed = true;
    finishDocumentStartup();
    wakeParser();
    for (const resume of waiters) resume();
    disposeMessageRealm(sandbox);
    disconnectDocumentStorage(sandbox);
    stopCspEvents();
    stopNamedProperties();
    stopBodyWindowHandlers();
    loop.clearIntervals();
    closePromiseRealm();
    for (const dispose of [...liveWorkers]) dispose();
    liveWorkers.clear();
    workerSocketHistory.clear();
    objectUrls.clear();
    disposeDocumentResources();
  };
  const loadSignal = options.documentLoadSignal;
  const finishDocumentStartup = (): void => loadSignal?.removeEventListener("abort", disposeRuntime);
  if (loadSignal?.aborted) disposeRuntime();
  else loadSignal?.addEventListener("abort", disposeRuntime, { once: true });
  if (options.sessionHost !== undefined) {
    options.sessionHost.selfWindow = window;
    options.sessionHost.publishWindow?.(session, window, sandbox, disposeRuntime, elementFor);
  }
  // First error wins; include a short stack like the ESM runner so page
  // failures are diagnosable without a debugger.
  const formatError = (e: unknown): string => {
    const message = e instanceof Error ? e.message : String(e);
    const stack = e instanceof Error && e.stack ? e.stack.split("\n").slice(0, 6).join(" | ") : "";
    return stack ? `${message} :: ${stack}` : message;
  };
  // Dynamic script execution (HTML §4.12.1): a guest-appended <script> with
  // a src fetches and evaluates in this context; inline text evaluates
  // directly. Each inserted script element runs at most once; evaluation is
  // scheduled as a microtask-adjacent task so chunk code registers modules
  // before the next timer fires. currentScript points at the executing node.
  let modules: ReturnType<typeof moduleGraph> | undefined;
  const graph = () => modules ??= moduleGraph(context, options.fetchModule ?? fetchFn, csp,
    () => !disposed && !loadSignal?.aborted, options.sessionHost ? session : undefined);
  const executeClassic = (source: string, filename: string, external: boolean): void => {
    const base = external && URL.canParse(filename, session.baseUrl) ? new URL(filename, session.baseUrl).href : session.baseUrl;
    vm.runInContext(source, context, {
      timeout: 2000, filename,
      importModuleDynamically: specifier => trackWork(graph().importFrom(specifier, base)),
    });
  };
  const executedDynamicScripts = new Set<NodeId>();
  for (const id of options.scriptNodeIds ?? []) if (id !== null) executedDynamicScripts.add(id);
  // CSP3 'strict-dynamic': scripts allowed through a nonce (or through trust
  // propagation) may create further scripts without a nonce. Trust is keyed by
  // the executing <script> node, which the currentScript box names.
  const trustedScripts = new Set<NodeId>();
  const createdByTrustedScript = (): boolean => {
    if (csp === null) return false;
    const creator = box.current;
    if (creator === null) return false;
    if (trustedScripts.has(creator)) return true;
    const creatorNode = session.dom.nodes.get(creator);
    return csp.nonceAllowsScript(creatorNode?.attrs?.get("nonce") ?? undefined);
  };
  const inlineScriptText = (nodeId: NodeId): string => {
    const node = session.dom.nodes.get(nodeId);
    if (node === undefined) return "";
    if (node.kind === "text") return node.text ?? "";
    let out = "";
    for (const child of node.children) out += inlineScriptText(child);
    return out;
  };
  writtenScriptEvaluator = (nodeId: NodeId, parser?: ParserScriptTask): void | Promise<void> => {
    if (disposed || loadSignal?.aborted || executedDynamicScripts.has(nodeId)) return;
    const node = session.dom.nodes.get(nodeId);
    if (node === undefined || node.kind !== "element") return;
    if (parser !== undefined) {
      for (let parent = node.parent; parent !== null;) {
        const ancestor = session.dom.nodes.get(parent);
        if (ancestor?.tag === "template") return;
        parent = ancestor?.parent ?? null;
      }
    }
    const type = node.attrs?.get("type")?.trim().toLowerCase();
    const module = type === "module";
    if (!module && (type && !/javascript|ecmascript/.test(type) || node.attrs?.has("nomodule"))) return;
    const src = node.attrs?.get("src")?.trim();
    if (src === undefined && !inlineScriptText(nodeId).trim()) return;
    executedDynamicScripts.add(nodeId);
    if (src === "") {
      loop.queueDomTask(() => fireScriptElementEvent(nodeId, "error"));
      return;
    }
    const trustedByCreator = parser === undefined && createdByTrustedScript();
    const nonce = node.attrs?.get("nonce");
    const moduleEvent = (event: "load" | "error") => {
      if (!disposed) loop.queueDomTask(() => {
        if (!disposed && !loadSignal?.aborted && parser?.active() !== false) fireScriptElementEvent(nodeId, event);
      });
    };
    const evaluate = (code: string, label: string): void => {
      if (disposed) return;
      if (module) {
        const run = async () => {
          const loader = graph();
          const entry = src === undefined ? loader.compile(session.baseUrl, code) : await loader.moduleFor(label, code);
          await loader.execute(entry);
        };
        void trackWork(run().then(() => moduleEvent("load"), () => moduleEvent("error")));
        return;
      }
      const task = (): void => {
        if (parser !== undefined && (!parser.active() || !session.isDocumentAttached(nodeId))) return;
        const priorScript = box.current;
        const priorIgnore = ignoreDestructiveWrite;
        ignoreDestructiveWrite = src !== undefined && src !== "";
        box.current = nodeId;
        try {
          withMutedScriptErrors(classicScriptMuted(src === undefined || src === "" ? null : label, node),
            () => executeClassic(code, label, src !== undefined));
          // script executed → `load` fires on the element (webpack loaders
          // resolve their chunk promise from this event)
          fireScriptElementEvent(nodeId, "load");
        } catch (e) {
          if (error === null) error = formatError(e);
          fireScriptElementEvent(nodeId, "error");
        } finally {
          box.current = priorScript;
          ignoreDestructiveWrite = priorIgnore;
        }
      };
      if (parser === undefined) loop.microtask(task);
      else parser.execute(task);
    };
    if (src !== undefined && src !== "") {
      let href = resolveFetchUrl(src);
      // RFC 0027: `script-src` — a refused dynamic fetch behaves like a
      // network error (element fires `error`, the loader pattern still works).
      if (csp !== null) {
        const gated = csp.gateSubresourceUrl(href);
        // `<script src>` injection is a script-src-ELEM fetch. A nonced
        // element (or one created by a trusted script under 'strict-dynamic')
        // may load even when host sources are ignored.
        if (
          gated.blocked ||
          !csp.check("script", gated.url, "elem", { nonce, trusted: trustedByCreator }).allowed
        ) {
          fireScriptElementEvent(nodeId, "error");
          return;
        }
        trustedScripts.add(nodeId);
        href = gated.url;
      }
      const load = trackWork((async (): Promise<void> => {
        try {
          const integrity = node.attrs?.get("integrity")?.trim();
          const crossOrigin = node.attrs?.get("crossorigin") ?? (module ? "anonymous" : undefined);
          const referrerPolicy = node.attrs?.get("referrerpolicy");
          const fetchCode = async (): Promise<string> => {
            if (disposed || loadSignal?.aborted) throw new Error("Inactive document");
            let bytes: Uint8Array | undefined;
            if (options.fetchDynamicScript) {
              bytes = await options.fetchDynamicScript(href, {
                ...(crossOrigin !== undefined ? { crossOrigin } : {}),
                ...(referrerPolicy !== undefined ? { referrerPolicy } : {}),
              });
            } else if (module) {
              bytes = await (options.fetchModule ?? fetchFn)(href);
            } else if (browserFetch) {
              const response = await browserFetch(href);
              if (!response.ok) throw new Error("Script unavailable");
              if (!integrity) return response.text();
              bytes = new Uint8Array(await response.arrayBuffer());
            } else {
              bytes = await fetchFn(href);
            }
            if (!bytes || integrity && !integrityMatches(bytes, integrity)) throw new Error("Script unavailable");
            return decoder.decode(bytes);
          };
          if (module && !integrity && parser === undefined) {
            const loader = graph();
            const entry = await loader.moduleFor(href, fetchCode);
            await loader.execute(entry);
            moduleEvent("load");
            return;
          }
          const code = await fetchCode();
          if (disposed || loadSignal?.aborted || parser !== undefined && !parser.active()) return;
          evaluate(code, href);
        } catch {
          // network failure: report `error` on the element (the page's loader
          // listens for it) and let the script simply never run.
          if (module) moduleEvent("error");
          else if (!disposed && !loadSignal?.aborted && parser?.active() !== false) fireScriptElementEvent(nodeId, "error");
        }
      })());
      if (parser !== undefined) return load;
    } else {
      const inline = inlineScriptText(nodeId);
      // RFC 0027: `script-src-elem`/`script-src` gates injected inline bodies —
      // the element's nonce/hash may still unblock it (webpack-style loaders
      // that inject nonced bootstraps keep working).
      if (inline.trim() !== "") {
        if (csp !== null &&
          !csp.checkInline(
            "script",
            { nonce: node.attrs?.get("nonce"), text: inline.trim(), trusted: trustedByCreator },
            "elem",
          ).allowed) {
          fireScriptElementEvent(nodeId, "error");
          return;
        }
        if (csp !== null) trustedScripts.add(nodeId);
        evaluate(inline, "inline-dynamic");
      }
    }
  };
  dynamicScriptEvaluator = (nodeId) => { void writtenScriptEvaluator?.(nodeId); };
  loop.onUncaught((e) => {
    if (error === null) error = formatError(e);
  });
  loopErrorSink = (e: unknown): void => {
    if (error === null) error = formatError(e);
  };
  let documentLoadingComplete = false;
  let windowLoadRequested = false;
  let windowLoadDelivered = false;
  const queueWindowLoad = (): boolean => {
    if (!windowLoadRequested || stylesheetJobs.size > 0 || hasPendingEagerImages()) return false;
    windowLoadRequested = false;
    loop.queueDomTask(() => {
      if (stylesheetJobs.size === 0 && !hasPendingEagerImages()) {
        windowLoadDelivered = true;
        fireWindowLoad(window, dispatchLoadEvent);
      } else {
        windowLoadRequested = true;
      }
    });
    return true;
  };
  const requestWindowLoad = (): void => {
    windowLoadRequested = true;
    queueWindowLoad();
  };
  await options.observeStylesheetLoads?.(dispatchElementEvent, (job) => {
    let release = (): void => {};
    const cancelled = new Promise<undefined>((resolve) => { release = () => resolve(undefined); });
    const cancel = (): void => {
      stylesheetJobs.delete(cancel);
      release();
      queueWindowLoad();
      checkFontReadiness();
    };
    stylesheetJobs.add(cancel);
    const scheduled = Promise.race([job, cancelled]).then((complete) => {
      if (complete === undefined || !stylesheetJobs.has(cancel)) return;
      loop.queueDomTask(() => {
        if (!stylesheetJobs.delete(cancel)) return;
        try {
          complete();
        } finally {
          queueWindowLoad();
          checkFontReadiness();
        }
      });
    });
    if (!windowLoadDelivered) void trackWork(scheduled);
    else void scheduled;
    return cancel;
  });
  let scriptsFailed = 0;
  const notifyScript = (script: NodeId | null, type: "load" | "error"): void => {
    if (disposed || script === null) return;
    try {
      fireScriptElementEvent(script, type);
    } catch (error) {
      loopErrorSink?.(error);
    }
  };
  for (let i = 0; i < sources.length; i += 1) {
    if (disposed) break;
    const script = options.scriptNodeIds?.[i] ?? null;
    const node = script === null ? undefined : session.dom.nodes.get(script);
    const deferred = options.scriptUrls?.[i] != null && (node?.attrs?.has("defer") || node?.attrs?.has("async"));
    if (deferred) advanceParserToggles(null);
    else if (script !== null) advanceParserToggles(script);
    const input = sources[i] ?? "";
    const prepared = typeof input === "function" ? input() : input;
    const source = typeof prepared === "string" || prepared === null ? prepared : await waitForDocumentWork(prepared) ?? null;
    if (disposed) break;
    const isExternal = options.scriptUrls?.[i] != null;
    if (source === null || source.trim() === "") {
      if (isExternal) notifyScript(script, source === null ? "error" : "load");
      continue;
    }
    box.current = script;
    if (deferred) {
      ignoreDestructiveWrite = true;
    } else {
      parserScript = box.current;
    }
    // Seed 'strict-dynamic' trust for nonced static scripts (usually the
    // inline bootstrap that then injects the app's chunks).
    if (csp !== null && box.current !== null) {
      const nonce = session.dom.nodes.get(box.current)?.attrs?.get("nonce");
      if (csp.nonceAllowsScript(nonce)) trustedScripts.add(box.current);
    }
    const filename = options.scriptUrls?.[i] ?? `inline-script-${i}.js`;
    try {
      // Per-source filename: guest stack frames must identify WHICH script
      // failed (inline sources are labeled by index, externals by URL when
      // the host provided scriptUrls).
      withMutedScriptErrors(classicScriptMuted(isExternal ? filename : null, node),
        () => executeClassic(source, filename, isExternal));
    } catch (e) {
      scriptsFailed += 1;
      if (error === null) error = `${filename}: ${formatError(e)}`;
    } finally {
      await microtaskCheckpoint();
      if (parserScript !== null) finishParserInsertion(parserScript);
      parserScript = null;
      box.current = null;
      ignoreDestructiveWrite = false;
    }
    if (isExternal) notifyScript(script, "load");
  }
  box.current = null;
  advanceParserToggles(null);
  const waitForChildFrames = options.deferWindowLoad?.() === true;
  // HTML end-of-parsing lifecycle: DOMContentLoaded at the document, then
  // `load` at the window. SPAs commonly defer hydration until these fire.
  // Callback errors report through the loop's uncaught handler like any task.
  const queueDocumentEvents = (): void => {
    if (documentLoadingComplete || disposed) return;
    documentLoadingComplete = true;
    loop.microtask(() => {
      fireDocumentLifecycleEvents();
      if (!waitForChildFrames) void trackWork(microtaskCheckpoint().then(requestWindowLoad));
    });
  };
  if (options.deferDocumentEvents !== true) queueDocumentEvents();
  const flushAsync = async (maxMs = 500, maxFrames = 1000, afterDrain = false): Promise<void> => {
    if (disposed) return;
    const queued = queueWindowLoad();
    if (options.keepAlive === true && maxFrames === 0 &&
        (maxMs <= 0 || afterDrain && !queued && inflight === 0)) return;
    const deadline = performance.now() + Math.max(0, maxMs);
    const drain = async () => {
      await drainTasks(100000, maxFrames, deadline);
      if (queueWindowLoad()) await drainTasks(100000, 0, deadline);
    };
    await drain();
    if (maxMs <= 0 && options.keepAlive === true) return;
    let rounds = 0;
    while (!disposed && inflight > 0 && rounds < 24 && performance.now() < deadline) {
      await new Promise<void>((resolve) => {
        const resume = () => {
          waiters.delete(resume);
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(resume, Math.min(50, Math.max(0, deadline - performance.now())));
        waiters.add(resume);
      });
      await drain();
      rounds += 1;
    }
    if (options.keepAlive !== true || maxFrames > 0) await drain();
    if (options.keepAlive !== true && documentLoadingComplete) {
      loop.clearIntervals();
    }
  };

  try {
    await flushAsync();
  } catch (e) {
    if (error === null) error = formatError(e);
  }

  return {
    microtasks: loop.microtaskCount,
    timers: loop.timerCount,
    frames: loop.frameCount,
    mutations: mutations(),
    get error() { return error; },
    get disposed() { return disposed; },
    finishDocumentStartup,
    waitForDocumentWork,
    scriptsFailed,
    sandbox,
    context,
    window,
    getMutations: mutations,
    drain: (deadline = Infinity) => drainTasks(100000, 1, deadline),
    setHidden(hidden) {
      if (disposed) return;
      loop.setHidden(hidden);
      runInDocument(scriptDocument, () => setHidden(hidden));
    },
    nextTaskAt: () => loop.nextTaskAt(),
    ordinaryTaskDelay: () => loop.ordinaryTaskDelay(),
    frameInProgress: () => loop.frameInProgress(),
    flushAsync,
    flushInput: () => drainTasks(1000, 0, performance.now() + 4),
    ...(options.deferDocumentEvents === true ? { completeDocumentLoading: async () => {
      queueDocumentEvents();
      await flushAsync();
    } } : {}),
    ...(waitForChildFrames ? { completeWindowLoading: async () => {
      requestWindowLoad();
      await flushAsync();
    } } : {}),
    publishDocumentScrollRange,
    updateDocumentScroll,
    scrollState,
    replaceText,
    publishImage,
    publishImageFailure,
    observeImageRequest,
    disconnectWebSocketsForHistory: () => {
      disconnectWebSocketsForHistory();
      for (const disconnect of workerSocketHistory) disconnect();
    },
    disposeWorkers: disposeRuntime,
    canvasBitmaps,
    clickElement: (nodeId, init) => {
      try {
        clickElement(nodeId, init);
      } catch {
        // Guest activation code may throw here; swallowed by design.
      }
    },
    dispatchElementEvent: (nodeId, type, init) => {
      try {
        dispatchElementEvent(nodeId, type, init);
      } catch {
        // Guest listeners may throw here; swallowed by design.
      }
    },
    ui: {
      pointerMove: (nodeId, init) => { try { ui.pointerMove(nodeId, init); } catch { /* guest listeners */ } },
      pointerButton: (nodeId, phase, init) => {
        try { ui.pointerButton(nodeId, phase, init); } catch { return; }
      },
      wheel: ui.wheel,
      clipboard: ui.clipboard,
      finishCut: ui.finishCut,
      pointerBoundary: ui.pointerBoundary,
      click: (nodeId, init) => { try { ui.click(nodeId, init); } catch { /* guest listeners */ } },
      contextMenu: (nodeId, init) => { try { ui.contextMenu(nodeId, init); } catch { /* guest listeners */ } },
      dblClick: (nodeId, init) => { try { ui.dblClick(nodeId, init); } catch { /* guest listeners */ } },
      selectOption: ui.selectOption,
      key: (detail, phase, chain) => { try { return ui.key(detail, phase, chain); } catch { return false; } },
      scrollKey: ui.scrollKey,
      tab: (dir) => { try { ui.tab(dir); } catch { /* guest listeners */ } },
      compositionStart: () => { try { ui.compositionStart(); } catch { /* guest listeners */ } },
      compositionUpdate: (data, selection) => { try { ui.compositionUpdate(data, selection); } catch { /* guest listeners */ } },
      compositionEnd: (data) => { try { ui.compositionEnd(data); } catch { /* guest listeners */ } },
      insertText: ui.insertText,
      compositionTargetId: ui.compositionTargetId,
      focusedId: () => ui.focusedId(),
    },
  };
}

/**
 * Run `source` as real JavaScript against a document parsed from `html`, with a
 * deterministic event loop and an injected `fetch` resolver, then drain the loop
 * to completion. `resources` maps a URL to its response body text.
 */
export function runEventDriven(
  html: string,
  source: string,
  resources: ReadonlyMap<string, VirtualResource> = new Map(),
): EventDrivenRun {
  return runScriptsOnSession(new FineSession(html), [source], resources);
}

/**
 * Like {@link runEventDriven}, but `fetch` uses a REAL network transport
 * (`fetchFn`, defaulting to Node's global `fetch` — real HTTP/TLS via
 * {@link defaultFetch}). The run is async: it runs the script, drains the loop,
 * then awaits each in-flight real fetch and re-drains, repeating to a fixed
 * point — so genuine network completion drives promise reactions and DOM
 * mutations in the correct event-loop order. Tests inject a deterministic
 * `fetchFn`; production uses the real socket-backed default.
 */
export async function runEventDrivenReal(
  html: string,
  source: string,
  fetchFn: FetchFn = defaultFetch,
): Promise<EventDrivenRun> {
  return runScriptsOnSessionReal(new FineSession(html), [source], fetchFn);
}
