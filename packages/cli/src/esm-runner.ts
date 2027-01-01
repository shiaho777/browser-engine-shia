import { moduleGraph } from "./module-graph.js";
import { installIdleCallbacks } from "./idle-callbacks.js";
import vm from "node:vm";

import type { FineSession } from "./fine.js";
import { buildDocumentApi, type ActivationInit } from "./script.js";
import { BROWSER_USER_AGENT, defaultFetch, type FetchFn } from "./loader.js";
import { makeBlobClass, makeFileClass, globalObjectUrls, makeFetchApi, adaptResponseLike, DOMException,
  UIEvent as GuestUIEvent, MouseEvent as GuestMouseEvent, PointerEvent as GuestPointerEvent,
  KeyboardEvent as GuestKeyboardEvent, FocusEvent as GuestFocusEvent, InputEvent as GuestInputEvent,
  WheelEvent as GuestWheelEvent, CompositionEvent as GuestCompositionEvent,
  isPotentiallyTrustworthyUrl } from "@browser-engine/guest";
import type { AddressSpace, CookieJar, FetchApi, RawFetchResult, NormalizedRequest, WsTransport } from "@browser-engine/guest";
import type { GuestBrowserFetch, NavigationDocument, NavigationHost, SessionStorageBag } from "./event-loop.js";
import { viewForDocument } from "./document-execution.js";
import { installNavigationGlobals, installOpaqueOriginGlobals, installXMLHttpRequest } from "./event-loop.js";
import { dispatchWindowListeners, installWindowListeners } from "./window-events.js";
import { createServiceWorkerContainer, installServiceWorkerGlobals } from "./service-worker.js";
import { nodeMediaClock } from "./media.js";
import { CSS } from "./css-supports.js";
import { createMatchMedia } from "./match-media.js";
import { BROWSER_LANGUAGES, createMediaPreferences } from "./preferences.js";
import { installWindowScrollOffsets, installWindowViewport } from "./window-viewport.js";
import { bindMessageRealm, disposeMessageRealm, installMessageChannel } from "./message-channel.js";
import { installResourceTiming, ResourceTimingTimeline } from "./resource-timing.js";
import { checkVirtualPreflight, filterVirtualCors, virtualCorsOrigin } from "./virtual-fetch.js";
import { createBrowserNetworkStack, networkStackToBrowserFetch, type HstsStore } from "@browser-engine/guest";

export interface ModuleEntry {
  readonly url: string;
  readonly source: string;
}

export interface ModuleRunResult {
  readonly supported: boolean;
  readonly evaluated: number;
  readonly linked: number;
  readonly failed: number;
  readonly errors: readonly string[];
  readonly importedUrls: readonly string[];
  readonly mutations: number;
  /** Present only when the run used `keepAlive`: number of guest timers still armed. */
  readonly liveTimers?: number;
  /** Present only with `keepAlive`: wait for in-flight guest fetches/timers once. */
  readonly settle?: (maxMs?: number) => Promise<void>;
  /** Present only with `keepAlive`: total DOM mutations performed so far. */
  readonly getMutations?: () => number;
  readonly dispose?: () => void;
  readonly disconnectWebSocketsForHistory?: () => void;
  /** RFC 0011/0013: element-level dispatch entry points (module-only pages). */
  readonly clickElement?: ReturnType<typeof buildDocumentApi>["clickElement"] | undefined;
  readonly dispatchElementEvent?: ((
    nodeId: import("@browser-engine/ir").NodeId,
    type: string,
    init?: Record<string, unknown>,
  ) => void) | undefined;
  /** RFC 0020: UI-input synthesis for module pages. */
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
    readonly focusedId: () => import("@browser-engine/ir").NodeId | null;
    readonly insertText: ReturnType<typeof buildDocumentApi>["ui"]["insertText"];
    readonly compositionStart: ReturnType<typeof buildDocumentApi>["ui"]["compositionStart"];
    readonly compositionUpdate: ReturnType<typeof buildDocumentApi>["ui"]["compositionUpdate"];
    readonly compositionEnd: ReturnType<typeof buildDocumentApi>["ui"]["compositionEnd"];
    readonly compositionTargetId: ReturnType<typeof buildDocumentApi>["ui"]["compositionTargetId"];
  } | undefined;
  /** RFC 0033: rasterize canvases this module-run's sandbox drew on. */
  readonly canvasBitmaps?: () => ReadonlyMap<import("@browser-engine/ir").NodeId, import("@browser-engine/ir").DecodedImage>;
}

// Observer globals are REAL implementations installed by buildDocumentApi's
// `globals` (MutationObserver/ResizeObserver/IntersectionObserver + a shell
// PerformanceObserver) — nothing to stub here.




function installEventTarget(sandbox: Record<string, unknown>, fetchApi?: FetchApi, document?: NavigationDocument): void {
  installWindowListeners(sandbox, document);
  sandbox["getComputedStyle"] = (_el?: unknown) => new Proxy(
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
  // CSSOM View §5 `screen` + window chrome dimensions (same surface as the
  // classic runner — bundles branch on screen.width during boot).
  sandbox["screen"] = {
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
  sandbox["outerWidth"] = 1280;
  sandbox["outerHeight"] = 800;
  sandbox["screenX"] = 0;
  sandbox["screenY"] = 0;
  sandbox["screenLeft"] = 0;
  sandbox["screenTop"] = 0;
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
  sandbox["MathMLElement"] = function MathMLElement() {};
  if (sandbox["Document"] === undefined) sandbox["Document"] = DocumentCtor;
  if (sandbox["DocumentFragment"] === undefined) sandbox["DocumentFragment"] = DocumentFragmentCtor;
  if (sandbox["Event"] === undefined) sandbox["Event"] = EventCtor;
  if (sandbox["CustomEvent"] === undefined) sandbox["CustomEvent"] = CustomEventCtor;
  // RFC 0020: real typed event classes (guard-installed like Event above).
  if (sandbox["UIEvent"] === undefined) sandbox["UIEvent"] = GuestUIEvent;
  if (sandbox["MouseEvent"] === undefined) sandbox["MouseEvent"] = GuestMouseEvent;
  if (sandbox["PointerEvent"] === undefined) sandbox["PointerEvent"] = GuestPointerEvent;
  if (sandbox["KeyboardEvent"] === undefined) sandbox["KeyboardEvent"] = GuestKeyboardEvent;
  if (sandbox["FocusEvent"] === undefined) sandbox["FocusEvent"] = GuestFocusEvent;
  if (sandbox["InputEvent"] === undefined) sandbox["InputEvent"] = GuestInputEvent;
  if (sandbox["WheelEvent"] === undefined) sandbox["WheelEvent"] = GuestWheelEvent;
  if (sandbox["CompositionEvent"] === undefined) sandbox["CompositionEvent"] = GuestCompositionEvent;
  sandbox["Image"] = ImageCtor;
  sandbox["HTMLImageElement"] = ImageCtor;
  sandbox["XMLHttpRequest"] = function XMLHttpRequest(this: {
    readyState: number;
    status: number;
    responseText: string;
    open: () => void;
    send: () => void;
  }) {
    this.readyState = 0;
    this.status = 0;
    this.responseText = "";
    this.open = () => {};
    this.send = () => {};
  };
  // Fetch §5 classes for the guest realm (RFC 0019) — same shared bundle
  // as the classic runner so instanceof holds across both paths.
  const api = fetchApi ?? makeFetchApi("about:blank");
  if (sandbox["Headers"] === undefined) sandbox["Headers"] = api.Headers;
  if (sandbox["Request"] === undefined) sandbox["Request"] = api.Request;
  if (sandbox["Response"] === undefined) sandbox["Response"] = api.Response;
  if (sandbox["ReadableStream"] === undefined) sandbox["ReadableStream"] = api.ReadableStream;
  sandbox["CSS"] ??= { ...CSS };
  if (sandbox["TextEncoder"] === undefined) sandbox["TextEncoder"] = TextEncoder;
  if (sandbox["TextDecoder"] === undefined) sandbox["TextDecoder"] = TextDecoder;
  if (sandbox["URL"] === undefined) sandbox["URL"] = URL;
  if (sandbox["URLSearchParams"] === undefined) sandbox["URLSearchParams"] = URLSearchParams;
  if (sandbox["AbortController"] === undefined) sandbox["AbortController"] = AbortController;
  if (sandbox["AbortSignal"] === undefined) sandbox["AbortSignal"] = AbortSignal;
  if (sandbox["Blob"] === undefined) sandbox["Blob"] = makeBlobClass();
  if (sandbox["File"] === undefined) sandbox["File"] = makeFileClass();
  if (typeof (URL as { createObjectURL?: unknown }).createObjectURL !== "function") {
    (URL as unknown as { createObjectURL?: unknown }).createObjectURL = (blob: unknown): string =>
      globalObjectUrls.createObjectURL(blob);
    (URL as unknown as { revokeObjectURL?: unknown }).revokeObjectURL = (url: unknown): void =>
      globalObjectUrls.revokeObjectURL(url);
  }
}


function quietConsole(): Record<string, (...args: unknown[]) => void> {
  const noop = (..._args: unknown[]): void => {};
  return {
    log: noop,
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    dir: noop,
    table: noop,
    group: noop,
    groupEnd: noop,
    groupCollapsed: noop,
    time: noop,
    timeEnd: noop,
    timeLog: noop,
    assert: noop,
    clear: noop,
    count: noop,
    countReset: noop,
  };
}




function installBrowserGlobals(
  sandbox: Record<string, unknown>,
  session: FineSession,
  host?: NavigationHost,
  storage?: SessionStorageBag,
  fetchApi?: FetchApi,
  serviceWorker?: object,
): FetchApi {
  const href = session.url;
  const secureContext = isPotentiallyTrustworthyUrl(href);
  if (serviceWorker !== undefined && secureContext) installServiceWorkerGlobals(sandbox);
  // RFC 0010: location/history/storage delegate to the shared installer so
  // module scripts see the same live session objects as classic scripts.
  installNavigationGlobals(sandbox, href, host, storage);
  const mediaPreferences = createMediaPreferences();
  const pageMedia = installWindowViewport(sandbox, session);
  const navigator = {
    userAgent: BROWSER_USER_AGENT,
    appName: "Netscape",
    appVersion: "5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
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
    // RFC 0034: module scripts see the same serviceWorker container.
    ...(serviceWorker !== undefined && secureContext ? { serviceWorker } : {}),
    preferences: mediaPreferences.api,
  };
  sandbox["window"] = sandbox;
  sandbox["self"] = sandbox;
  sandbox["globalThis"] = sandbox;
  sandbox["top"] = host?.topWindow ?? sandbox;
  sandbox["parent"] = host?.parentWindow ?? sandbox;
  Object.defineProperty(sandbox, "credentialless", { value: host?.credentialless === true, enumerable: true, configurable: true });
  sandbox["frames"] = sandbox;
  sandbox["navigator"] = navigator;
  sandbox["console"] = quietConsole();
  sandbox["atob"] = (data: unknown) => Buffer.from(String(data), "base64").toString("binary");
  sandbox["btoa"] = (data: unknown) => Buffer.from(String(data), "binary").toString("base64");
  sandbox["matchMedia"] = createMatchMedia(() => mediaPreferences.environment(pageMedia()));
  sandbox["CSS"] ??= { ...CSS };
  sandbox["queueMicrotask"] = (fn: unknown) => {
    if (typeof fn === "function") {
      queueMicrotask(() => {
        try {
          (fn as () => void)();
        } catch {
          // Guest code may throw here; swallowed by design.
        }
      });
    }
  };
  sandbox["setTimeout"] = (fn: unknown, delay?: unknown) =>
    typeof fn === "function"
      ? setTimeout(() => {
          try {
            (fn as () => void)();
          } catch {
            // Guest code may throw here; swallowed by design.
          }
        }, Number(delay) || 0)
      : 0;
  sandbox["clearTimeout"] = (id: unknown) => clearTimeout(Number(id));
  sandbox["setInterval"] = (fn: unknown, delay?: unknown) =>
    typeof fn === "function"
      ? setInterval(() => {
          try {
            (fn as () => void)();
          } catch {
            // Guest code may throw here; swallowed by design.
          }
        }, Number(delay) || 0)
      : 0;
  sandbox["clearInterval"] = (id: unknown) => clearInterval(Number(id));
  sandbox["requestAnimationFrame"] = (fn: unknown) =>
    typeof fn === "function"
      ? setTimeout(() => {
          try {
            (fn as (t: number) => void)(performance.now());
          } catch {
            // Guest code may throw here; swallowed by design.
          }
        }, 16)
      : 0;
  sandbox["cancelAnimationFrame"] = (id: unknown) => clearTimeout(Number(id));
  const api = fetchApi ?? makeFetchApi(href);
  installEventTarget(sandbox, api, host === undefined ? undefined : session);
  return api;
}

export function isEsmSupported(): boolean {
  return typeof vm.SourceTextModule === "function";
}

export async function runModuleScripts(
  session: FineSession,
  entries: readonly ModuleEntry[],
  fetchFn: FetchFn = defaultFetch,
  options: {
    readonly documentLoadSignal?: AbortSignal;
    readonly maxModules?: number;
    readonly sandbox?: Record<string, unknown>;
    readonly context?: import("node:vm").Context;
    readonly drain?: () => void | Promise<void>;
    readonly inheritWindow?: Record<string, unknown>;
    readonly browserFetch?: GuestBrowserFetch;
    readonly resourceTiming?: ResourceTimingTimeline;
    readonly hsts?: HstsStore;
    /** RFC 0022: raw-socket transport for guest `new WebSocket(...)`. */
    readonly wsTransport?: import("@browser-engine/guest").WsTransport;
    /** Cookie jar attached to the WebSocket upgrade request. */
    readonly cookieJar?: CookieJar;
    /** RFC 0010: live navigation bridge (shared semantics with classic). */
    readonly sessionHost?: NavigationHost;
    /** RFC 0010: session-scoped storage for module-only sandboxes. */
    readonly storage?: SessionStorageBag;
    /** RFC 0013: iframe nodeId → child context window proxy. */
    readonly frameLookup?: (nodeId: import("@browser-engine/ir").NodeId) => unknown;
    readonly settleMs?: number;
    readonly budgetMs?: number;
    /**
     * Keep the module runtime alive after the initial evaluation: live timers,
     * rAF callbacks, and fetches are not sealed, so an embedding host can keep
     * pumping guest work for continuous rendering. The returned result carries
     * `liveTimers`/`settle`/`getMutations` hooks for exactly that.
     */
    readonly keepAlive?: boolean;
    /** RFC 0027: the document's CSP context — `script-src` gates module-graph
     *  fetches, `connect-src` gates guest fetch/XHR. */
    readonly csp?: import("./csp.js").CspContext | null;
    /** RFC 0033: drawImage(imgEl) source resolution (decodedImages). */
    readonly canvasImageSource?: (
      nodeId: import("@browser-engine/ir").NodeId,
    ) => import("@browser-engine/ir").DecodedImage | undefined;
    /** RFC 0034: navigator.serviceWorker backing registry. */
    readonly serviceWorkerRegistry?: import("./service-worker.js").ServiceWorkerRegistry;
    readonly addressSpace?: AddressSpace;
    /** RFC 0035: the document's media engine (real-clock timers here). */
    readonly media?: import("./media.js").MediaEngine;
  } = {},
): Promise<ModuleRunResult> {
  if (!isEsmSupported()) {
    return {
      supported: false,
      evaluated: 0,
      linked: 0,
      failed: entries.length,
      errors: [
        "ESM not available: restart Node with --experimental-vm-modules to execute type=module scripts",
      ],
      importedUrls: [],
      mutations: 0,
    };
  }
  if (entries.length === 0) {
    return { supported: true, evaluated: 0, linked: 0, failed: 0, errors: [], importedUrls: [], mutations: 0 };
  }

  const maxModules = options.maxModules ?? 250;
  const decoder = new TextDecoder();
  let mutationsOf = (): number => 0;
  let bindWsRealmOf: ReturnType<typeof buildDocumentApi>["bindWsRealm"] | undefined;
  let clickElementOf: ((nodeId: import("@browser-engine/ir").NodeId) => void) | undefined;
  let dispatchElementEventOf:
    | ((nodeId: import("@browser-engine/ir").NodeId, type: string, init?: Record<string, unknown>) => void)
    | undefined;
  let uiOf: ModuleRunResult["ui"];
  let canvasBitmapsOf: ModuleRunResult["canvasBitmaps"];
  let disposeDocumentResourcesOf: (() => void) | undefined;
  let disconnectWebSocketsForHistoryOf: (() => void) | undefined;
  let stopNamedProperties: (() => void) | undefined;
  let sandbox: Record<string, unknown>;
  let context: import("node:vm").Context;
  let window: object;

  const safeRun = (fn: () => void): void => {
    try {
      fn();
    } catch {
      // Guest code may throw here; swallowed by design.
    }
  };
  const csp = options.csp ?? session.csp ?? null;
  const opaqueOrigin = csp?.allowsSandbox("allow-same-origin") === false;
  const resourceTiming = options.resourceTiming ?? new ResourceTimingTimeline();
  const defaultNetwork = options.browserFetch === undefined && fetchFn === defaultFetch
    ? createBrowserNetworkStack() : undefined;
  const hsts = options.hsts ?? defaultNetwork?.hsts;
  const browserFetch = options.browserFetch ?? (defaultNetwork === undefined
    ? undefined
    : networkStackToBrowserFetch(defaultNetwork, session.requestUrl, session.isolation.coep, undefined, opaqueOrigin, options.addressSpace, resourceTiming.report));
  const settleMs = options.settleMs ?? 50;
  const budgetMs = options.budgetMs ?? 1_000;
  let budgetDeadline = Date.now() + Math.max(200, budgetMs);
  const sharesRealm = options.context !== undefined && options.sandbox !== undefined;
  let sealed = false;
  const liveTimeouts = new Set<ReturnType<typeof setTimeout>>();
  const liveIntervals = new Set<ReturnType<typeof setInterval>>();
  const inflightFetches = new Set<Promise<unknown>>();
  const trackFetch = <T,>(work: Promise<T>): Promise<T> => {
    if (sealed) {
      return Promise.reject(new Error("module fetch sealed"));
    }
    inflightFetches.add(work);
    return work.finally(() => {
      inflightFetches.delete(work);
    });
  };
  // RFC 0019: ONE guest fetch-api bundle shared by sandbox classes, fetch(),
  // and XHR — module scripts see identical Request/Response semantics as
  // classic scripts.
  const fetchApi = makeFetchApi(session.requestUrl, () => session.baseUrl);
  const emptyRaw = (url: string): RawFetchResult =>
    ({ status: 0, url, headers: {}, body: new Uint8Array() });
  const isLowValueModuleFetch = (url: string): boolean => {
    const u = url.toLowerCase();
    return (
      u.includes("log-reporter") ||
      u.includes("bili-collect") ||
      u.includes("google-analytics") ||
      u.includes("googletagmanager") ||
      u.includes("/gtag/") ||
      u.includes("hm.baidu.com") ||
      u.includes("sentry") ||
      u.includes("hotjar") ||
      u.includes("clarity.ms") ||
      u.includes("sensorsdata") ||
      u.endsWith(".map") ||
      u.includes("favicon")
    );
  };
  // RFC 0027: the document's CSP context — `connect-src` gates guest
  // fetch/XHR targets below; `script-src` gates module-graph loads in
  // `loadSource`.
  // The module runner's fetch core: a NormalizedRequest in, a RawFetchResult
  // out. Budget/seal/low-value filtering stays module-specific policy on top
  // of the shared facade.
  const fetchCore = async (req: NormalizedRequest, initiatorType?: string): Promise<RawFetchResult> => {
    let url = hsts?.upgradeUrl(req.url) ?? req.url;
    if (sealed || Date.now() >= budgetDeadline || isLowValueModuleFetch(url)) {
      return emptyRaw(url);
    }
    if (csp !== null) {
      const gated = csp.gateSubresourceUrl(url);
      if (gated.blocked || !csp.check("connect", gated.url).allowed) {
        return emptyRaw(url);
      }
      url = gated.url;
    }
    const origin = virtualCorsOrigin(url, session.requestUrl, opaqueOrigin);
    if (req.mode === "same-origin" && origin !== undefined) throw new TypeError("Cannot fetch cross-origin URL in same-origin mode");
    if (browserFetch !== undefined) {
      const res = await trackFetch(browserFetch(url, {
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
      }, initiatorType) as Promise<object>);
      const raw = await adaptResponseLike(res, url);
      const responseOrigin = origin ?? virtualCorsOrigin(raw.url || url, session.requestUrl, opaqueOrigin);
      return req.mode === "cors" && responseOrigin !== undefined && raw.type !== "cors" && raw.type !== "opaqueredirect"
        ? filterVirtualCors(raw, responseOrigin, req.credentials === "include") : raw;
    }
    if (req.mode === "cors" && origin !== undefined) checkVirtualPreflight(req, origin, undefined);
    return trackFetch(
      (async (): Promise<RawFetchResult> => {
        const bytes = await fetchFn(url);
        const ok = bytes !== undefined;
        const body = ok ? decoder.decode(bytes) : "";
        const looksJson =
          ok &&
          (body.trimStart().startsWith("{") ||
            body.trimStart().startsWith("[") ||
            url.includes("/x/") ||
            url.includes("api.") ||
            url.endsWith(".json"));
        const contentType = !ok
          ? "text/plain"
          : looksJson
            ? "application/json; charset=utf-8"
            : url.includes(".js")
              ? "application/javascript; charset=utf-8"
              : "text/html; charset=utf-8";
        const raw: RawFetchResult = {
          status: ok ? 200 : 404,
          url,
          headers: {
            "content-type": contentType,
            "content-length": String(body.length),
          },
          body: ok ? bytes : new Uint8Array(),
        };
        return req.mode === "cors" && origin !== undefined
          ? filterVirtualCors(raw, origin, req.credentials === "include") : raw;
      })(),
    );
  };
  const makeFetch = (initiatorType?: string) =>
    fetchApi.makeFetch((req) => fetchCore(req, initiatorType), opaqueOrigin);

  const installTimers = (target: Record<string, unknown>): void => {
    // keepAlive timers must not hold the host process open: the host drives
    // pumping explicitly, so every guest handle is unref'd.
    const unref = (id: NodeJS.Timeout): NodeJS.Timeout => {
      id.unref?.();
      return id;
    };
    target["queueMicrotask"] = (fn: unknown) => {
      if (typeof fn === "function") queueMicrotask(fn as () => void);
    };
    target["setTimeout"] = (fn: unknown, delay?: unknown, ...args: unknown[]) => {
      if (typeof fn !== "function" || sealed) return 0;
      const id = unref(setTimeout(() => {
        liveTimeouts.delete(id);
        if (!sealed) safeRun(() => Reflect.apply(fn, target["window"] ?? target, args));
      }, Number(delay) || 0));
      liveTimeouts.add(id);
      return id as unknown as number;
    };
    target["clearTimeout"] = (id: unknown) => {
      const handle = id as ReturnType<typeof setTimeout>;
      liveTimeouts.delete(handle);
      clearTimeout(handle);
    };
    target["setInterval"] = (fn: unknown, delay?: unknown, ...args: unknown[]) => {
      if (typeof fn !== "function" || sealed) return 0;
      const id = unref(setInterval(() => {
        if (sealed) {
          clearInterval(id);
          liveIntervals.delete(id);
          return;
        }
        safeRun(() => Reflect.apply(fn, target["window"] ?? target, args));
      }, Number(delay) || 0));
      liveIntervals.add(id);
      return id as unknown as number;
    };
    target["clearInterval"] = (id: unknown) => {
      const handle = id as ReturnType<typeof setInterval>;
      liveIntervals.delete(handle);
      clearInterval(handle);
    };
    target["requestAnimationFrame"] = (fn: unknown) => {
      if (typeof fn !== "function" || sealed) return 0;
      const id = unref(setTimeout(() => {
        liveTimeouts.delete(id);
        if (!sealed) safeRun(() => (fn as (t: number) => void)(performance.now()));
      }, 16));
      liveTimeouts.add(id);
      return id as unknown as number;
    };
    target["cancelAnimationFrame"] = (id: unknown) => {
      const handle = id as ReturnType<typeof setTimeout>;
      liveTimeouts.delete(handle);
      clearTimeout(handle);
    };
  };
  const sealModuleRuntime = (): void => {
    sealed = true;
    for (const id of liveTimeouts) clearTimeout(id);
    liveTimeouts.clear();
    for (const id of liveIntervals) clearInterval(id);
    liveIntervals.clear();
    inflightFetches.clear();
    if (sharesRealm) return;
    disposeMessageRealm(sandbox);
    sandbox["fetch"] = (input: unknown) => {
      let url = String(input);
      try {
        url = new URL(url, session.url).href;
      } catch {
        // Invalid URL input: keep the raw/fallback value.
      }
      return Promise.resolve(fetchApi.responseFromRaw(emptyRaw(url)));
    };
    installTimers(sandbox);
  };

  if (options.context !== undefined && options.sandbox !== undefined) {
    sandbox = options.sandbox;
    context = options.context;
  } else {
    const navHost = options.sessionHost;
    const wsTransport: WsTransport | undefined = options.wsTransport === undefined
      ? undefined
      : {
          connect: (u, peer, signal) => {
            hsts?.upgrade(u);
            if (u.protocol === "ws:" && isPotentiallyTrustworthyUrl(session.url) && !isPotentiallyTrustworthyUrl(u.href)) {
              throw new TypeError(
                `Mixed Content: insecure WebSocket '${u.href}' from secure context '${session.url}' was blocked`,
              );
            }
            if (csp !== null) {
              const gated = csp.gateSubresourceUrl(u.href);
              if (gated.blocked || !csp.check("connect", gated.url).allowed) {
                throw new TypeError(
                  `Refused to connect to '${u.href}' because it violates the document's Content Security Policy directive: "connect-src".`,
                );
              }
              if (gated.url !== u.href) u = new URL(gated.url);
            }
            return options.wsTransport!.connect(u, peer, signal);
          },
        };
    const api = buildDocumentApi(session, {
      // Same rule as the classic runner: one layout per change batch.
      geometryMode: "cached",
      windowEventTarget: () => window,
      documentView: () => viewForDocument(session, navHost, window),
      documentExecution: navHost === undefined ? undefined : session,
      dispatchWindowEvent: (event, capture) => dispatchWindowListeners(sandbox, event, capture),
      ...(options.frameLookup !== undefined ? { frameLookup: options.frameLookup } : {}),
      ...(wsTransport !== undefined ? { wsTransport } : {}),
      ...(options.cookieJar !== undefined ? { cookieJar: options.cookieJar } : {}),
      ...(options.canvasImageSource !== undefined ? { canvasImageSource: options.canvasImageSource } : {}),
      ...(options.media !== undefined
        ? {
            media: options.media,
            // No virtual loop in the module runner — playback rides the
            // wall clock (real timers), matching the runner's transport.
            mediaClock: nodeMediaClock(),
          }
        : {}),
      // RFC 0011: module-only pages get the same activation sink classic
      // runs have — link clicks and form submits reach the session host.
      ...(navHost !== undefined
        ? {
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
    });
    mutationsOf = api.mutations;
    bindWsRealmOf = api.bindWsRealm;
    clickElementOf = api.clickElement;
    dispatchElementEventOf = api.dispatchElementEvent;
    uiOf = api.ui;
    canvasBitmapsOf = api.canvasBitmaps;
    disposeDocumentResourcesOf = api.disposeDocumentResources;
    disconnectWebSocketsForHistoryOf = api.disconnectWebSocketsForHistory;
    sandbox = {
      document: api.document,
      ...api.globals,
    };
    installWindowScrollOffsets(sandbox, api.globals);
    sandbox["fetch"] = makeFetch();
    installBrowserGlobals(
      sandbox,
      session,
      options.sessionHost,
      options.storage,
      fetchApi,
      options.serviceWorkerRegistry !== undefined
        ? createServiceWorkerContainer({
            registry: options.serviceWorkerRegistry,
            pageUrl: session.url,
            ...(options.addressSpace !== undefined ? { initiatorAddressSpace: options.addressSpace } : {}),
            postTask: (fn) => setTimeout(fn, 0),
          })
        : undefined,
    );
    options.media?.installEncryptedMedia(sandbox, session.url);
    installTimers(sandbox);
    installIdleCallbacks(sandbox);
    const postTask = sandbox["setTimeout"] as (task: () => void, delay: number) => unknown;
    installMessageChannel(sandbox, (fn) => { postTask(fn, 0); });
    installResourceTiming(sandbox, resourceTiming, session.url);
    installXMLHttpRequest(sandbox, makeFetch("xmlhttprequest"), () => session.baseUrl);
    if (options.inheritWindow !== undefined) {
      const skip = new Set([
        "document",
        "window",
        "self",
        "globalThis",
        "fetch",
        "queueMicrotask",
        "setTimeout",
        "clearTimeout",
        "setInterval",
        "clearInterval",
        "requestAnimationFrame",
        "cancelAnimationFrame",
      ]);
      for (const [key, value] of Object.entries(options.inheritWindow)) {
        if (skip.has(key)) continue;
        if (
          key.startsWith("__") ||
          key.startsWith("_") ||
          key === "abtest" ||
          key === "spmReportData" ||
          key === "reportConfig"
        ) {
          sandbox[key] = value;
        }
      }
    }
    context = vm.createContext(sandbox);
    window = vm.runInContext("this", context) as object;
    bindMessageRealm(sandbox, context);
    if (csp?.allowsSandbox("allow-same-origin") === false) installOpaqueOriginGlobals(context);
    stopNamedProperties = api.installNamedProperties(context);
  }

  // Bind the realm's error intrinsics into the fetch api bundle so
  // API-thrown TypeError/DOMException pass guest instanceof checks.
  if (!sharesRealm) {
    const errs = vm.runInContext(
      "({ TypeError, RangeError, ArrayBuffer, FunctionPrototype: Function.prototype, DOMException: typeof DOMException !== \"undefined\" ? DOMException : null })",
      context,
    ) as { TypeError: typeof TypeError; RangeError: typeof RangeError; ArrayBuffer: typeof ArrayBuffer; FunctionPrototype: object; DOMException: typeof DOMException | null };
    const de = errs.DOMException ?? DOMException;
    fetchApi.bindRealmErrors({ ...errs, DOMException: de });
    sandbox["DOMException"] = de;
    bindWsRealmOf?.({ ArrayBuffer: errs.ArrayBuffer, TypeError: errs.TypeError, FunctionPrototype: errs.FunctionPrototype });
  }

  const { moduleCache, sources, importedUrls, moduleFor, linkModule, evaluateModule } = moduleGraph(
    context, fetchFn, csp, () => !sealed && !options.documentLoadSignal?.aborted && Date.now() < budgetDeadline,
    options.sessionHost === undefined ? undefined : session, maxModules);
  const errors: string[] = [];
  let failed = 0;
  for (const entry of entries) sources.set(entry.url, entry.source);

  const withTimeout = async <T,>(work: Promise<T>, ms: number, label: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let cancel: (() => void) | undefined;
    const pump = options.drain === undefined ? undefined : setInterval(() => {
      void Promise.resolve().then(options.drain).catch(() => undefined);
    }, 16);
    try {
      return await Promise.race([
        work,
        new Promise<T>((_, reject) => {
          cancel = () => {
            sealModuleRuntime();
            reject(new DOMException("Document loading stopped", "AbortError"));
          };
          if (options.documentLoadSignal?.aborted) {
            cancel();
            return;
          }
          options.documentLoadSignal?.addEventListener("abort", cancel, { once: true });
          timer = setTimeout(() => {
            try {
              sealModuleRuntime();
            } catch {
              // Guest code may throw here; swallowed by design.
            }
            reject(new Error(label));
          }, ms);
        }),
      ]);
    } finally {
      if (cancel !== undefined) options.documentLoadSignal?.removeEventListener("abort", cancel);
      if (timer !== undefined) clearTimeout(timer);
      if (pump !== undefined) clearInterval(pump);
    }
  };

  const remainingMs = (): number => Math.max(0, budgetDeadline - Date.now());
  const profile = process.env["ENGINE_PROFILE"] === "1";
  const forceSealTimer = setTimeout(() => {
    try {
      sealModuleRuntime();
    } catch {
      // Guest code may throw here; swallowed by design.
    }
  }, Math.max(50, budgetMs));

  let evaluated = 0;
  for (const entry of entries) {
    if (options.documentLoadSignal?.aborted) break;
    if (remainingMs() <= 20 || sealed) {
      errors.push(`module budget exhausted before ${entry.url}`);
      break;
    }
    try {
      const tLink0 = performance.now();
      const mod = await moduleFor(entry.url);
      const linkMs = Math.min(options.keepAlive ? 16_000 : 8_000, Math.max(80, remainingMs()));
      await withTimeout(linkModule(mod), linkMs, `module link timeout ${entry.url}`);
      if (profile) {
        console.error(
          `[profile] module.link ${Math.round(performance.now() - tLink0)}ms size=${entry.source.length} url=${entry.url.slice(0, 80)}`,
        );
      }
      if (mod.status !== "evaluated" && !sealed) {
        const tEval0 = performance.now();
        const evalMs = Math.min(10_000, Math.max(80, remainingMs()));
        await withTimeout(evaluateModule(mod), evalMs, `module evaluate timeout ${entry.url}`);
        if (profile) {
          console.error(
            `[profile] module.eval ${Math.round(performance.now() - tEval0)}ms status=${mod.status}`,
          );
        }
      }
      if (mod.status === "evaluated") evaluated += 1;
    } catch (e) {
      failed += 1;
      const msg = e instanceof Error ? e.message : String(e);
      const stack = e instanceof Error && e.stack ? e.stack.split("\n").slice(0, 6).join(" | ") : "";
      errors.push(`module evaluate ${entry.url}: ${msg}${stack ? " :: " + stack : ""}`);
      if (profile) {
        console.error(`[profile] module.error ${msg.slice(0, 120)}`);
      }
    }
  }
  clearTimeout(forceSealTimer);

  const settleDeadline = Date.now() + Math.min(settleMs, Math.max(0, remainingMs()));
  while (!options.documentLoadSignal?.aborted && Date.now() < settleDeadline) {
    await options.drain?.();
    if (inflightFetches.size > 0) {
      const pending = Promise.allSettled([...inflightFetches]);
      await Promise.race([
        pending,
        new Promise<void>((resolve) => setTimeout(resolve, 16)),
      ]);
      continue;
    }
    if (liveTimeouts.size > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, 16));
      continue;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    if (inflightFetches.size === 0 && liveTimeouts.size === 0) break;
  }
  if (!options.keepAlive || options.documentLoadSignal?.aborted) {
    sealModuleRuntime();
  } else {
    budgetDeadline = Number.POSITIVE_INFINITY;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, 0));

  if (!options.keepAlive) {
    stopNamedProperties?.();
    return {
      supported: true,
      evaluated,
      linked: moduleCache.size,
      failed,
      errors: errors.slice(0, 12),
      importedUrls,
      mutations: mutationsOf(),
    };
  }
  return {
    supported: true,
    evaluated,
    linked: moduleCache.size,
    failed,
    errors: errors.slice(0, 12),
    importedUrls,
    mutations: mutationsOf(),
    liveTimers: liveTimeouts.size + liveIntervals.size,
    ...(canvasBitmapsOf !== undefined ? { canvasBitmaps: canvasBitmapsOf } : {}),
    settle: async (maxMs = 500): Promise<void> => {
      const deadline = performance.now() + Math.max(0, maxMs);
      for (let remaining = maxMs; remaining > 0; remaining = deadline - performance.now()) {
        if (inflightFetches.size === 0 && liveTimeouts.size === 0 && liveIntervals.size === 0) break;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(16, remaining)));
      }
    },
    getMutations: mutationsOf,
    disconnectWebSocketsForHistory: () => disconnectWebSocketsForHistoryOf?.(),
    dispose: () => {
      sealModuleRuntime();
      stopNamedProperties?.();
      disposeDocumentResourcesOf?.();
    },
    clickElement: clickElementOf,
    dispatchElementEvent: dispatchElementEventOf,
    ui: uiOf,
  };
}

