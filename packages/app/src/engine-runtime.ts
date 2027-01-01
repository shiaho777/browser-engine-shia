import type { DecodedImage, DomTree, NodeId } from "@browser-engine/ir";
import { MediaEngine, ResourceTimingTimeline, ServiceWorkerRegistry, SharedWorkerRegistry } from "@browser-engine/cli/runtime";
import type { MediaFetchInit, MediaFetchResult } from "@browser-engine/cli/runtime";
import { decodeImageBytesAsync } from "@browser-engine/backend";
import {
  FineSession,
  documentFetchSettings,
  cspFromHeaders,
  defaultFetch,
  documentCsp,
  documentReferrerPolicy,
  isEsmSupported,
  indexedResourceIds,
  isResourceImageElement,
  runModuleScripts,
  runScriptsOnSessionReal,
  workerSandboxAllows,
  type EventDrivenRun,
  type CspContext,
  type FetchFn,
  type SheetLoader,
  type NavigationHost,
  type NavigationDocument,
  type SessionStorageBag,
  type ScriptNetworkOptions,
} from "@browser-engine/cli/runtime";
import {
  createBrowserNetworkStack,
  DOMException,
  integrityMatches,
  networkStackToFetchFn,
  MessageEvent,
  networkStackToBrowserFetch,
  nodeWsTransport,
  serviceSocketTransport,
  parseCoep,
  parseCoop,
  readIsolationReportOnlyPolicies,
  sendIsolationReport,
  serializePolicyReportUrl,
  crossOriginIsolated,
  coopSeversOpenerLink,
  wsProxyFromEnvironment,
  type BrowserNetworkStack,
  type AddressSpace,
  type CookieJar,
  type Coop,
  type ReportOnlyPolicy,
  type WsTransport,
} from "@browser-engine/guest";
import { sameDocumentUrl, type SrcdocHistory } from "./session.js";
import { observeLinkedStylesheets } from "./linked-stylesheets.js";
import { embeddedResourceElement } from "./embedded-resource.js";

export type FrameLookup = (nodeId: NodeId, document: NavigationDocument) => unknown;

export interface DocumentCommit {
  readonly url: string;
  readonly document: NavigationDocument;
  readonly credentialless: boolean;
  readonly srcdoc?: SrcdocHistory;
}

export type InlineDocumentContext = Pick<SrcdocHistory, "requestUrl" | "referrer" | "referrerPolicy">;

export interface HistoryRestoreState {
  readonly url: string;
  readonly state: unknown;
  readonly initialScrollY?: number;
}

export interface OpenerPolicyInfo {
  readonly origin: string | null;
  readonly coop: Coop;
  readonly popup: boolean;
  readonly url?: string;
  readonly reportOnly?: ReportOnlyPolicy<Coop>;
}

export interface ScriptRecord {
  readonly kind: "classic" | "module";
  readonly inline: boolean;
  readonly url: string | null;
  readonly source: string | null;
  readonly nomodule: boolean;
  /** SRI metadata (`integrity` attribute) for an external script. */
  readonly integrity?: string;
  /** RFC 0027: true when a `script-src` policy refused this script —
   *  the record exists for diagnostics but contributes no fetch/source. */
  readonly blocked?: boolean;
  readonly nodeId?: NodeId;
}

export function bindFormActionReporter(csp: CspContext, network: BrowserNetworkStack, opaqueOrigin: boolean, addressSpace?: AddressSpace): void {
  csp.onFormActionViolation = (violation) => {
    const target = URL.canParse(violation.blockedUrl) ? new URL(violation.blockedUrl) : null;
    const url = violation.documentUrl;
    const document = URL.canParse(url) ? new URL(url) : null;
    if (target !== null) {
      target.hash = "";
      target.username = "";
      target.password = "";
    }
    const report = {
      ...violation,
      blockedUrl: target === null ? "" : target.origin === "null" ? target.protocol
        : target.origin === document?.origin ? target.href : target.origin,
    };
    for (const endpoint of csp.reportTargets(violation)) {
      if (!URL.canParse(endpoint.url, url)) continue;
      const contentType = endpoint.kind === "report-to" ? "application/reports+json" : "application/csp-report";
      void network.request({
        url: new URL(endpoint.url, url).href,
        method: "POST",
        headers: { "content-type": contentType },
        body: new TextEncoder().encode(csp.reportBody(report, endpoint.kind)),
        initiator: url,
        ...(opaqueOrigin ? { opaqueInitiator: true } : {}),
        ...(addressSpace !== undefined ? { initiatorAddressSpace: addressSpace } : {}),
      }).catch(() => undefined);
    }
  };
}

export interface CollectedScripts {
  readonly sources: readonly string[];
  readonly externalUrls: readonly string[];
  readonly skipped: number;
  readonly records: readonly ScriptRecord[];
  readonly moduleUrls: readonly string[];
  readonly classicExternalUrls: readonly string[];
  /** External URL → SRI metadata (the last <script> naming the URL wins). */
  readonly integrityByUrl: ReadonlyMap<string, string>;
}

export interface ScriptExecutionSummary {
  readonly scripts: number;
  readonly mutations: number;
  readonly microtasks: number;
  readonly timers: number;
  readonly frames: number;
  readonly error: string | null;
  readonly externalUrls: readonly string[];
  readonly moduleUrls: readonly string[];
  readonly scriptsLoaded: number;
  readonly scriptsFailed: number;
  readonly cookies: number;
  readonly networkEvents: number;
  readonly modulesEvaluated: number;
  readonly modulesLinked: number;
  readonly esmSupported: boolean;
}

function textContent(dom: DomTree, nodeId: NodeId): string {
  const node = dom.nodes.get(nodeId);
  if (node === undefined) return "";
  if (node.kind === "text" || node.kind === "comment") {
    return node.text ?? "";
  }
  let out = "";
  for (const child of node.children) {
    out += textContent(dom, child);
  }
  return out;
}

function isModuleType(typeAttr: string | undefined): boolean {
  return (typeAttr ?? "").trim().toLowerCase() === "module";
}

function isRunnableScriptType(typeAttr: string | undefined): boolean {
  if (typeAttr === undefined || typeAttr.trim() === "") return true;
  const t = typeAttr.trim().toLowerCase();
  return (
    t === "text/javascript" ||
    t === "application/javascript" ||
    t === "application/ecmascript" ||
    t === "text/ecmascript" ||
    t === "module"
  );
}

export function collectDocumentScripts(
  dom: DomTree,
  baseUrl: string,
  csp?: import("@browser-engine/cli").CspContext | null,
): CollectedScripts {
  const sources: string[] = [];
  const externalUrls: string[] = [];
  const moduleUrls: string[] = [];
  const classicExternalUrls: string[] = [];
  const records: ScriptRecord[] = [];
  const integrityByUrl = new Map<string, string>();
  let skipped = 0;
  const hasCsp = csp !== null && csp !== undefined && !csp.empty;
  const allowsScripts = csp?.allowsSandbox("allow-scripts") ?? true;

  const visit = (id: NodeId): void => {
    const node = dom.nodes.get(id);
    if (node === undefined) return;
    if (node.kind === "element" && node.tag === "script") {
      if (!allowsScripts || !isRunnableScriptType(node.attrs?.get("type"))) {
        skipped += 1;
        return;
      }
      const nomodule = node.attrs?.has("nomodule") ?? false;
      const module = isModuleType(node.attrs?.get("type"));
      if (nomodule && module) {
        skipped += 1;
        return;
      }
      const src = node.attrs?.get("src")?.trim();
      const integrity = node.attrs?.get("integrity")?.trim();
      if (src !== undefined && src !== "") {
        let abs = src;
        try {
          abs = new URL(src, baseUrl).href;
        } catch {
          // Invalid URL input: keep the raw/fallback value.
        }
        if (nomodule) {
          skipped += 1;
          records.push({ kind: "classic", inline: false, url: abs, source: null, nomodule: true });
          return;
        }
        // RFC 0027: `script-src` gates the EXTERNAL fetch target. A refused
        // script is recorded (diagnostics) but contributes no fetch/source.
        if (hasCsp) {
          const gated = csp.gateSubresourceUrl(abs);
          // `<script src>` is a script-src-ELEM fetch (CSP3) — the elem chain
          // refines script-src/default-src.
          if (gated.blocked || !csp.check("script", gated.url, "elem", { nonce: node.attrs?.get("nonce") }).allowed) {
            skipped += 1;
            records.push({
              kind: module ? "module" : "classic",
              inline: false,
              url: abs,
              source: null,
              nomodule: false,
              blocked: true,
            });
            return;
          }
          abs = gated.url;
        }
        externalUrls.push(abs);
        if (module) moduleUrls.push(abs);
        else classicExternalUrls.push(abs);
        if (integrity !== undefined && integrity !== "") integrityByUrl.set(abs, integrity);
        records.push({
          kind: module ? "module" : "classic",
          inline: false,
          url: abs,
          source: null,
          nomodule: false,
          nodeId: id,
          ...(integrity !== undefined && integrity !== "" ? { integrity } : {}),
        });
        return;
      }
      const body = textContent(dom, id);
      if (body.trim() !== "") {
        if (nomodule) {
          skipped += 1;
          records.push({ kind: "classic", inline: true, url: null, source: body, nomodule: true });
          return;
        }
        if (!module) {
          sources.push(body);
        }
        records.push({
          kind: module ? "module" : "classic",
          inline: true,
          url: null,
          source: body,
          nodeId: id,
          nomodule: false,
        });
      }
      return;
    }
    for (const child of node.children) {
      visit(child);
    }
  };

  visit(dom.root);
  return { sources, externalUrls, skipped, records, moduleUrls, classicExternalUrls, integrityByUrl };
}


function startExternalScripts(
  urls: readonly string[],
  fetchFn: FetchFn,
  integrityByUrl?: ReadonlyMap<string, string>,
): ReadonlyMap<string, Promise<string | null>> {
  const decoder = new TextDecoder();
  const requests = new Map<string, Promise<string | null>>();
  const load = async (url: string): Promise<string | null> => {
    try {
      const bytes = await fetchFn(url);
      if (bytes === undefined) return null;
      const integrity = integrityByUrl?.get(url);
      if (integrity !== undefined && !integrityMatches(bytes, integrity)) {
        // SRI mismatch is a network error: the script never executes.
        return null;
      }
      return decoder.decode(bytes);
    } catch {
      return null;
    }
  };
  for (const url of urls) {
    if (!requests.has(url)) requests.set(url, load(url));
  }
  return requests;
}

async function collectExternalResults(
  urls: readonly string[], requests: ReadonlyMap<string, Promise<string | null>>,
): Promise<{ sources: string[]; failed: string[]; loaded: string[] }> {
  const missingSource = Promise.resolve(null);
  const results = await Promise.all(urls.map((url) => requests.get(url) ?? missingSource));
  const sources: string[] = [];
  const failed: string[] = [];
  const loaded: string[] = [];
  for (const [index, url] of urls.entries()) {
    const source = results[index];
    if (source == null) failed.push(url);
    else {
      sources.push(source);
      loaded.push(url);
    }
  }
  return { sources, failed, loaded };
}

export function loadExternalScripts(
  urls: readonly string[], fetchFn: FetchFn = defaultFetch, integrityByUrl?: ReadonlyMap<string, string>,
): Promise<{ sources: string[]; failed: string[]; loaded: string[] }> {
  return collectExternalResults(urls, startExternalScripts(urls, fetchFn, integrityByUrl));
}

/**
 * A live guest runtime kept after boot: pumping it lets guest timers, rAF
 * callbacks, and microtasks keep mutating the DOM for continuous rendering.
 */
export interface PageRuntime {
  readonly navigationDocument: NavigationDocument;
  readonly layoutStyles?: FineSession["layoutStyles"];
  readonly styleEffectResolver?: FineSession["styleEffectResolver"];
  readonly visualRevision?: () => number;
  readonly canvasRevision?: () => number;
  readonly linkedStylesheets?: {
    readonly dispose: () => void;
    readonly revision: () => number;
  };
  readonly updateViewport?: (media: import("@browser-engine/css-parser").MediaEnvironment, scrollY: number) => void;
  /** Drain the classic-run virtual event loop (timers + rAF + microtasks). */
  readonly drainClassic: (deadline?: number) => Promise<void>;
  readonly setHidden?: (hidden: boolean) => void;
  readonly nextClassicTaskAt?: () => number | undefined;
  readonly ordinaryTaskDelay?: () => number;
  readonly frameInProgress?: () => boolean;
  /** Wait once for in-flight guest fetches (classic run). */
  readonly flushClassic: (maxMs?: number, maxFrames?: number, afterDrain?: boolean) => Promise<void>;
  readonly flushInput?: () => Promise<void>;
  readonly completeWindowLoading?: () => Promise<void>;
  /** Wait for in-flight module fetches/timers; null when ESM is off. */
  readonly settleModules: ((maxMs?: number) => Promise<void>) | null;
  /** Total guest DOM mutations so far (classic + modules). */
  readonly mutations: () => number;
  readonly publishDocumentScrollRange?: NonNullable<import("@browser-engine/cli").EventDrivenRun["publishDocumentScrollRange"]>;
  readonly updateDocumentScroll?: NonNullable<import("@browser-engine/cli").EventDrivenRun["updateDocumentScroll"]>;
  readonly scrollState?: NonNullable<import("@browser-engine/cli").EventDrivenRun["scrollState"]>;
  /**
   * RFC 0010: dispatch a window-level event into the live sandbox
   * (hashchange/popstate/pageshow…). Null when no live sandbox exists.
   */
  /** Dispatch a host-originated event; result = continued (not canceled). */
  readonly fireEvent: ((type: string, payload?: Record<string, unknown>) => boolean) | null;
  /**
   * RFC 0011: dispatch a click at a DOM node through the live sandbox —
   * identical to `el.click()` (listeners + activation behavior). Null when no
   * live runtime exists (scriptless pages take the host's direct path).
   */
  readonly clickElement: NonNullable<import("@browser-engine/cli").EventDrivenRun["clickElement"]> | null;
  readonly replaceText?: NonNullable<import("@browser-engine/cli").EventDrivenRun["replaceText"]>;
  readonly ui?: Pick<NonNullable<import("@browser-engine/cli").EventDrivenRun["ui"]>,
    "key" | "scrollKey" | "click" | "insertText" | "focusedId" | "pointerMove" | "pointerButton" | "wheel" | "pointerBoundary" | "selectOption" |
    "compositionStart" | "compositionUpdate" | "compositionEnd" | "compositionTargetId" | "clipboard" | "finishCut"> | undefined;
  /**
   * RFC 0013: dispatch an event AT an element (iframe `load` …). Null without
   * a live runtime.
   */
  readonly dispatchElementEvent:
    | ((nodeId: NodeId, type: string, init?: Record<string, unknown>) => void)
    | null;
  /**
   * RFC 0013: the live sandbox globals — the frame host injects
   *   `parent`/`top`/`frames` proxies and iframe `load` delivery here.
   */
  readonly globals: Record<string, unknown> | null;
  readonly window?: object;
  /** RFC 0032: terminate every dedicated `Worker` this document spawned. */
  readonly disposeWorkers: (() => void) | null;
  readonly disconnectWebSocketsForHistory?: () => void;
  /**
   * RFC 0033: rasterize every live `<canvas>`'s op log to its current
   * bitmap — the paint path pulls this lazily per render.
   */
  readonly canvasBitmaps: (() => ReadonlyMap<NodeId, DecodedImage>) | null;
  /**
   * RFC 0033: the mutable holder behind `drawImage(imgEl)` resolution —
   * each render publishes the freshest `decodedImages` here so canvas
   * draws see the same images the paint pass used.
   */
  readonly canvasImageBox: { current: ReadonlyMap<NodeId, DecodedImage> | undefined };
}

export async function bootFineSession(
  document: string | DomTree,
  url: string,
  options: {
    readonly fetchFn?: FetchFn;
    readonly fontFetch?: FetchFn;
    readonly runScripts?: boolean;
    readonly initiallyHidden?: boolean;
    readonly deferCanvasKit?: boolean;
    readonly loadExternalSheet?: SheetLoader;
    readonly network?: BrowserNetworkStack;
    readonly fetchElementImage?: ScriptNetworkOptions["fetchElementImage"];
    readonly readCachedImage?: ScriptNetworkOptions["readCachedImage"];
    readonly hasImageResource?: ScriptNetworkOptions["hasImageResource"];
    readonly onBeforeDocumentCommit?: (commit: DocumentCommit) => void | Promise<void>;
    readonly documentLoadSignal?: AbortSignal;
    readonly inlineContext?: InlineDocumentContext;
    readonly onDocumentPrepared?: (session: FineSession) => void;
    readonly onAfterClassic?: (session: FineSession, dispatch?: EventDrivenRun["dispatchElementEvent"]) => void | Promise<void>;
    /** Keep guest timers/rAF alive after boot so a host can pump frames. */
    readonly keepAlive?: boolean;
    /** RFC 0010: the session's navigation bridge for live location/history. */
    readonly sessionHost?: NavigationHost;
    readonly historyRestore?: HistoryRestoreState;
    readonly credentialless?: boolean;
    /** RFC 0010: session-scoped local/session storage. */
    readonly storage?: SessionStorageBag;
    readonly storageForDocument?: (url: string) => SessionStorageBag | Promise<SessionStorageBag>;
    readonly sandboxTokens?: ReadonlySet<string>;
    readonly inheritedCsp?: CspContext;
    readonly fallbackBaseUrl?: string;
    readonly addressSpace?: AddressSpace;
    readonly resourceTiming?: ResourceTimingTimeline;
    /** RFC 0013: iframe nodeId → child context window proxy. */
    readonly frameLookup?: FrameLookup;
    /**
     * RFC 0027: the document response's headers (lowercase names) — the
     * `content-security-policy*` entries become the session's enforce/report
     * policies, together with `<meta http-equiv>` tags parsed from `html`.
     */
    readonly responseHeaders?: Readonly<Record<string, string>>;
    /**
     * RFC 0027: ancestor browsing-context origins (innermost parent first) —
     * consulted by this document's OWN `frame-ancestors` directive.
     */
    readonly ancestorOrigins?: readonly string[];
    /**
     * RFC 0035: the page's real media environment (viewport px, DPR,
     * prefers-*) — `<source media="…">` selection evaluates against it.
     */
    readonly mediaEnv?: import("@browser-engine/css-parser").MediaEnvironment;
    /**
     * RFC 0031: the opener's identity+COOP captured when this document's tab
     * was created. Once THIS document's COOP is parsed (headers, pre-script)
     * the pair is re-checked — a severed link nulls `window.opener` before
     * any of the opened document's scripts observe it.
     */
    readonly openerInfo?: OpenerPolicyInfo;
  } = {},
): Promise<{
  session: FineSession;
  scripts: ScriptExecutionSummary;
  network: BrowserNetworkStack | null;
  /**
   * RFC 0033: canvas plumbing survives the boot even WITHOUT keepAlive —
   * every repaint (scroll/relayout) must re-rasterize the op logs, and the
   * drawImage(imgEl) box publishes each render's decodedImages. The engines
   * live behind these closures; the guest sandbox itself may be gone.
   */
  canvas: {
    readonly bitmaps: () => ReadonlyMap<NodeId, DecodedImage>;
    readonly imageBox: { current: ReadonlyMap<NodeId, DecodedImage> | undefined };
    readonly publishImage?: NonNullable<EventDrivenRun["publishImage"]>;
    readonly publishImageFailure?: NonNullable<EventDrivenRun["publishImageFailure"]>;
    readonly observeImageRequest?: NonNullable<EventDrivenRun["observeImageRequest"]>;
    readonly imageState?: FineSession["imageState"];
  };
  /**
   * RFC 0035: the document's media engine — unconditional like `canvas` so
   * scriptless pages still probe/frame <video>/<audio>; PageState carries it
   * for repaint and teardown (`dispose()` kills playback timers).
   */
  media: MediaEngine;
  /** Present only with keepAlive: hooks to pump guest work after boot. */
  runtime?: PageRuntime;
  /** RFC 0027: `frame-ancestors` refused this embedding — the document must
   *  not render (the caller decides whether to even construct a session). */
  cspBlocked?: boolean;
}> {
  const network = options.network ?? null;
  const inline = options.inlineContext;
  const requestUrl = inline?.requestUrl ?? url;
  const runScripts = options.runScripts ?? true;
  const sessionOpts = {
    fontScope: {},
    webFontOptions: { fetchBytes: options.fontFetch, displayTimeline: options.keepAlive === true },
    ...(options.fallbackBaseUrl === undefined ? {} : { fallbackBaseUrl: options.fallbackBaseUrl }),
    ...(options.loadExternalSheet === undefined ? {} : { loadExternalSheet: options.loadExternalSheet }),
    ...(inline === undefined ? {} : { requestUrl, referrer: inline.referrer }),
  };
  const session = new FineSession(document, url, sessionOpts);
  let documentMedia = options.mediaEnv;
  let documentScroll = 0;
  if (documentMedia !== undefined) session.setMedia(documentMedia);
  // RFC 0027: assemble the document's CSP — response headers (navigation-time)
  // plus `<meta http-equiv>` tags from the just-parsed DOM — then install it
  // as a session input BEFORE any style/script query runs. `frame-ancestors`
  // is a navigation directive: a refused embedding yields `cspBlocked` and the
  // document never proceeds to script/style work.
  const csp = documentCsp(session.dom, requestUrl, options.responseHeaders, options.sandboxTokens, options.inheritedCsp);
  session.setCsp(csp.empty ? null : csp);
  const ancestors = options.ancestorOrigins;
  const cspBlocked = ancestors !== undefined && ancestors.length > 0 && !csp.checkAncestors(ancestors);
  if (!cspBlocked && options.onBeforeDocumentCommit !== undefined) {
    await options.onBeforeDocumentCommit({ url, document: session, credentialless: options.credentialless === true });
  }
  // RFC 0031: COEP/COOP/`Origin-Agent-Cluster` response headers — installed
  // before any script runs so `crossOriginIsolated`/`originAgentCluster`
  // globals and subresource COEP gates see them from script-time zero.
  {
    const h = options.responseHeaders ?? {};
    const coep = parseCoep(h["cross-origin-embedder-policy"]);
    const coop = parseCoop(h["cross-origin-opener-policy"]);
    const reportOnly = readIsolationReportOnlyPolicies(h, url).coop;
    session.setIsolation({
      coep,
      coop,
      originAgentCluster:
        h["origin-agent-cluster"]?.trim() === "?1",
      crossOriginIsolated: crossOriginIsolated(coep, coop),
    });
    if (options.sessionHost !== undefined) options.sessionHost.reportOpenerAccess = undefined;
    // COOP sever (HTML §7.1.3.1): the pair keeps `window.opener` iff BOTH
    // policies tolerate the pairing. The opener-side half ran at open time
    // (target-URL origin); this half resolves once THIS response's COOP is
    // known — before any of this document's scripts run.
    if (options.openerInfo !== undefined && options.sessionHost !== undefined) {
      const info = options.openerInfo;
      let ownOrigin: string | null = null;
      try {
        ownOrigin = new URL(url).origin;
      } catch {
        ownOrigin = null;
      }
      const sameOrigin = ownOrigin !== null && ownOrigin === info.origin;
      const severed =
        coopSeversOpenerLink(info.coop, coop, sameOrigin, info.popup) ||
        coopSeversOpenerLink(coop, info.coop, sameOrigin, info.popup);
      if (network !== null && typeof options.sessionHost.openerTabId === "number") {
        const ownPolicy = reportOnly?.value ?? coop;
        const openerPolicy = info.reportOnly?.value ?? info.coop;
        const reportSevered = coopSeversOpenerLink(openerPolicy, ownPolicy, sameOrigin, info.popup) ||
          coopSeversOpenerLink(ownPolicy, openerPolicy, sameOrigin, info.popup);
        if (reportSevered) {
          const openerUrl = info.url === undefined ? null : serializePolicyReportUrl(info.url);
          const matchingOpenerUrl = sameOrigin ? openerUrl : null;
          if (reportOnly !== undefined) {
            sendIsolationReport(network, "coop", reportOnly, {
              type: "navigation-to-response", effectivePolicy: ownPolicy, previousResponseURL: matchingOpenerUrl, referrer: "",
            });
          }
          if (info.reportOnly !== undefined) {
            sendIsolationReport(network, "coop", info.reportOnly, {
              type: "navigation-from-response", effectivePolicy: openerPolicy,
              nextResponseURL: sameOrigin ? serializePolicyReportUrl(url) : null,
            });
          }
          if (!severed) {
            options.sessionHost.reportOpenerAccess = (property) => {
              if (reportOnly !== undefined) {
                sendIsolationReport(network, "coop", reportOnly, {
                  type: "access-to-opener", effectivePolicy: ownPolicy, property,
                  openerURL: matchingOpenerUrl, referrer: "",
                });
              }
              if (info.reportOnly !== undefined) {
                sendIsolationReport(network, "coop", info.reportOnly, {
                  type: "access-from-openee", effectivePolicy: openerPolicy, property,
                  openeeURL: sameOrigin ? serializePolicyReportUrl(url) : null,
                });
              }
            };
          }
        }
      }
      if (severed) options.sessionHost.openerTabId = null;
    }
    options.sessionHost?.setOpenerPolicy?.(coop, reportOnly);
  }
  const opaqueOrigin = !csp.allowsSandbox("allow-same-origin");
  const addressSpace = csp.treatsAddressAsPublic ? "public" : options.addressSpace;
  const resourceTiming = options.resourceTiming ?? new ResourceTimingTimeline();
  const requestOrigin = {
    resourceTiming: resourceTiming.report,
    ...(opaqueOrigin ? { opaqueInitiator: true } : {}),
    ...(opaqueOrigin && inline !== undefined ? { referrer: "" } : {}),
    ...(addressSpace !== undefined ? { initiatorAddressSpace: addressSpace } : {}),
  };
  const documentStorage = opaqueOrigin || cspBlocked ? undefined : options.storage ?? options.storageForDocument?.(url);
  const storage = documentStorage instanceof Promise ? await documentStorage : documentStorage;
  options.documentLoadSignal?.throwIfAborted();
  if (!cspBlocked) {
    const restored = !opaqueOrigin && options.historyRestore !== undefined && sameDocumentUrl(url, options.historyRestore.url)
      ? options.historyRestore : undefined;
    options.sessionHost?.commit(restored?.url ?? url, restored?.state ?? null, session);
    if (options.sessionHost !== undefined) options.sessionHost.credentialless = options.credentialless === true;
    options.sessionHost?.setDocumentCsp?.(session.csp, addressSpace);
    options.onDocumentPrepared?.(session);
  }
  // RFC 0035: the media engine — created BEFORE the runScripts gate so
  // scriptless documents still fetch/probe/frame <video>/<audio> through the
  // document's real network channel (media-src CSP, COEP, referrer policy,
  // mixed content — the adapter is the stack, not a side channel).
  const responseReferrerPolicy = options.responseHeaders?.["referrer-policy"];
  const mediaDocPolicy = documentReferrerPolicy(session.dom, responseReferrerPolicy) ?? inline?.referrerPolicy;
  const fetchMedia =
    options.fetchFn !== undefined
      ? async (u: string): Promise<{ bytes: Uint8Array; mime?: string } | null> => {
          const b = await options.fetchFn!(u).catch(() => undefined);
          return b === undefined ? null : { bytes: b };
        }
      : network !== null
        ? async (
            u: string,
            init: MediaFetchInit,
          ): Promise<MediaFetchResult | null> => {
            try {
              const target = csp.gateSubresourceUrl(u);
              if (target.blocked) return null;
              const res = await network.requestStream({
                url: target.url,
                destination: init.destination,
                // HTML §media element fetch: no-cors+include by default;
                // `crossorigin` upgrades to cors (anonymous→same-origin creds).
                mode: init.cors === undefined ? "no-cors" : "cors",
                credentials: init.cors?.credentials ?? "include",
                ...(init.range !== undefined ? {
                  headers: { range: `bytes=${init.range.start}-${init.range.end}` },
                  cache: "no-store",
                } : {}),
                allowRedirect: (next) => {
                  const redirect = csp.gateSubresourceUrl(next);
                  return !redirect.blocked && csp.check("media", redirect.url).allowed;
                },
                initiator: requestUrl,
                ...requestOrigin,
                ...(mediaDocPolicy !== undefined ? { referrerPolicy: mediaDocPolicy } : {}),
                ...(session.isolation.coep !== "unsafe-none"
                  ? { initiatorCoep: session.isolation.coep }
                  : {}),
              });
              if (!res.ok || (init.range !== undefined && res.status !== 206 && init.acceptFullResponse !== true)) {
                res.cancel?.();
                return null;
              }
              let bytes: Uint8Array;
              if (init.range !== undefined && res.status === 206) {
                const max = init.range.end - init.range.start + 1;
                if (res.totalBytes !== null && res.totalBytes > max) {
                  res.cancel?.();
                  return null;
                }
                const buffer = new Uint8Array(res.totalBytes ?? max);
                let offset = 0;
                for await (const chunk of res.bodyStream) {
                  if (offset + chunk.byteLength > buffer.byteLength) {
                    res.cancel?.();
                    return null;
                  }
                  buffer.set(chunk, offset);
                  offset += chunk.byteLength;
                }
                bytes = buffer.subarray(0, offset);
              } else {
                bytes = await res.collect();
              }
              const mime = res.headers["content-type"];
              const contentRange = res.headers["content-range"];
              const etag = res.headers["etag"];
              const validator = etag !== undefined && !etag.startsWith("W/") ? etag : res.headers["last-modified"];
              return {
                bytes, status: res.status, responseUrl: res.url,
                originClean: init.cors !== undefined || (!opaqueOrigin &&
                  !(res.crossOrigin ?? (new URL(res.url).origin !== new URL(requestUrl).origin))),
                ...(mime !== undefined ? { mime } : {}),
                ...(contentRange !== undefined ? { contentRange } : {}),
                ...(validator !== undefined ? { validator } : {}),
              };
            } catch {
              return null;
            }
          }
        : undefined;
  const fetchPoster =
    options.fetchFn !== undefined
      ? async (u: string) => {
          const b = await options.fetchFn!(u).catch(() => undefined);
          return b === undefined ? undefined : decodeImageBytesAsync(b);
        }
      : network !== null
        ? async (u: string) => {
            // The poster is an ordinary image fetch — destination "image",
            // img-src gated below via the same csp the element consults.
            try {
              const res = await network.request({
                url: u,
                destination: "image",
                mode: "no-cors",
                credentials: "include",
                initiator: requestUrl,
                ...requestOrigin,
                ...(mediaDocPolicy !== undefined ? { referrerPolicy: mediaDocPolicy } : {}),
                ...(session.isolation.coep !== "unsafe-none"
                  ? { initiatorCoep: session.isolation.coep }
                  : {}),
              });
              if (!res.ok) return undefined;
              return decodeImageBytesAsync(res.body);
            } catch {
              return undefined;
            }
          }
        : undefined;
  const fetchTrack: NonNullable<import("@browser-engine/cli").MediaEngineDeps["fetchTrack"]> = async (u, cors, signal) => {
    const target = csp.gateSubresourceUrl(u);
    if (target.blocked || !csp.check("media", target.url).allowed) return null;
    if (options.fetchFn !== undefined) return await options.fetchFn(target.url).catch(() => undefined) ?? null;
    if (network === null) return null;
    try {
      const result = await network.requestStream({
        url: target.url, destination: "track", initiator: requestUrl, ...requestOrigin,
        mode: cors === undefined ? "same-origin" : "cors",
        credentials: cors?.credentials ?? "same-origin",
        ...(mediaDocPolicy !== undefined ? { referrerPolicy: mediaDocPolicy } : {}),
        allowRedirect: (next) => csp.check("media", next).allowed,
      });
      const limit = 2 * 1024 * 1024;
      if (signal.aborted || !result.ok || (result.totalBytes !== null && result.totalBytes > limit)) {
        result.cancel?.();
        return null;
      }
      const cancel = (): void => { result.cancel?.(); };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        const chunks: Uint8Array[] = [];
        let length = 0;
        for await (const chunk of result.bodyStream) {
          length += chunk.byteLength;
          if (length > limit) {
            cancel();
            return null;
          }
          chunks.push(chunk);
        }
        return signal.aborted ? null : new Uint8Array(Buffer.concat(chunks, length));
      } finally {
        signal.removeEventListener("abort", cancel);
      }
    } catch {
      return null;
    }
  };
  const documentOrigin = new URL(requestUrl).origin;
  const encryptedPolicy = /(?:^|,)\s*encrypted-media\s*=\s*(\*|\([^)]*\))/.exec(options.responseHeaders?.["permissions-policy"] ?? "")?.[1];
  const encryptedMediaPermitted = !opaqueOrigin && (options.ancestorOrigins?.every((origin) => origin === documentOrigin) ?? true) &&
    (encryptedPolicy === undefined || encryptedPolicy === "*" || /(?:^|\s)self(?:\s|$)/.test(encryptedPolicy.slice(1, -1)) ||
      encryptedPolicy.slice(1, -1).split(/\s+/).includes(JSON.stringify(documentOrigin)));
  const media = new MediaEngine({
    dom: () => session.dom,
    baseUrl: () => session.baseUrl,
    autoplayAllowed: csp.allowsSandbox("allow-scripts"),
    encryptedMediaPermitted,
    setAttribute: (id: NodeId, name: string, v: string) => session.setAttribute(id, name, v),
    removeAttribute: (id: NodeId, name: string) => session.removeAttribute(id, name),
    ...(options.mediaEnv !== undefined ? { mediaEnv: options.mediaEnv } : {}),
    ...(fetchMedia !== undefined ? { fetchMedia } : {}),
    fetchTrack,
    ...(fetchPoster !== undefined ? { fetchPoster } : {}),
    mediaAllowed: (u: string) => {
      if (csp.empty) return true;
      const gated = csp.gateSubresourceUrl(u);
      if (gated.blocked) return false;
      return csp.check("media", gated.url).allowed;
    },
  });
  const observeStyles = (...[dispatch, schedule]: Parameters<NonNullable<ScriptNetworkOptions["observeStylesheetLoads"]>>) =>
    observeLinkedStylesheets(session, {
      documentUrl: url,
      ...(responseReferrerPolicy === undefined ? {} : { responseReferrerPolicy }),
      ...(options.loadExternalSheet === undefined ? {} : { initialLoader: options.loadExternalSheet }),
      awaitAllInitial: !runScripts,
      ...(network === null ? {} : { network }),
      ...(options.fetchFn === undefined ? {} : { fetchFn: options.fetchFn }),
      requestContext: { ...requestOrigin, ...(options.documentLoadSignal === undefined ? {} : { signal: options.documentLoadSignal }) },
      dispatch,
      schedule,
    });
  const loadStaticStyles = async (): Promise<void> => {
    const styleLoads = observeStyles(() => {}, (job) => {
      let active = true;
      void job.then((complete) => { if (active) complete(); });
      return () => { active = false; };
    });
    try {
      await styleLoads.ready;
    } finally {
      styleLoads.dispose();
    }
  };
  if (!runScripts) {
    await loadStaticStyles();
    return {
      session,
      network,
      scripts: {
        scripts: 0,
        mutations: 0,
        microtasks: 0,
        timers: 0,
        frames: 0,
        error: null,
        externalUrls: [],
        moduleUrls: [],
        scriptsLoaded: 0,
        scriptsFailed: 0,
        cookies: network?.jar.size ?? 0,
        networkEvents: network?.events.length ?? 0,
        modulesEvaluated: 0,
        modulesLinked: 0,
        esmSupported: isEsmSupported(),
      },
      // No scripts ran → no canvas engines exist; empty plumbing keeps the
      // renderDom signature uniform.
      canvas: {
        bitmaps: () => new Map<NodeId, DecodedImage>(),
        imageBox: { current: undefined },
      },
      media,
    };
  }

  const profile = process.env["ENGINE_PROFILE"] === "1";
  const mark = (label: string, t0: number): number => {
    if (!profile) return t0;
    const now = performance.now();
    console.error(`[profile] boot.${label}=${Math.round(now - t0)}ms`);
    return now;
  };
  let t = performance.now();
  const base = session.baseUrl;
  if (network !== null && csp.policies.some((policy) => policy.directives.has("form-action"))) {
    bindFormActionReporter(csp, network, opaqueOrigin, addressSpace);
  }
  // RFC 0009/0010: script fetches are subresource requests OF this document —
  // initiator = the document URL, referrer policy = the document's own meta
  // (parsed by now), destination routed per script kind. A caller fetchFn
  // (tests/harness) still wins.
  const { referrerPolicy, crossMap } = documentFetchSettings(session.dom, url, responseReferrerPolicy);
  const docPolicy = referrerPolicy ?? inline?.referrerPolicy;
  // RFC 0028: `<script crossorigin>` upgrades the element's fetch to
  // cors-mode (anonymous or use-credentials); unmarked scripts stay
  // no-cors legacy loads.
  const collected = collectDocumentScripts(session.dom, base, csp);
  const classicUrls = collected.classicExternalUrls;
  const mutedClassicScripts = new Map<string, boolean>();
  const moduleUrls = collected.moduleUrls;
  // RFC 0029: script loads declare destination "script" — a classic script
  // fetches as no-cors + credentials include. `crossorigin` attributes
  // override via crossMap.
  const fetchClassicFromNetwork = network === null ? undefined
      : networkStackToFetchFn(network, {
          initiator: requestUrl,
          ...requestOrigin,
          ...(docPolicy !== undefined ? { referrerPolicy: docPolicy } : {}),
          destination: "script",
          mode: "no-cors",
          credentials: "include",
          // RFC 0031: the document's COEP gates its no-cors subresources.
          ...(session.isolation.coep !== "unsafe-none"
            ? { initiatorCoep: session.isolation.coep }
            : {}),
          ...(crossMap.size > 0 ? { requestFor: (u) => crossMap.get(u) } : {}),
          acceptResponse: (requested, response) => {
            if (!crossMap.has(requested)) mutedClassicScripts.set(requested, response.crossOrigin === true);
            return true;
          },
        });
  const fetchFn: FetchFn = options.fetchFn ?? (fetchClassicFromNetwork === undefined ? defaultFetch
    : url => fetchClassicFromNetwork(url, options.documentLoadSignal));
  // A MODULE graph request is ALWAYS a cors fetch with same-origin
  // credentials (HTML §fetch a module worker/module script graph) — the
  // whole import graph shares it, so the channel can't key off the URL set.
  const fetchModuleFromNetwork = network === null ? undefined
      : networkStackToFetchFn(network, {
          initiator: requestUrl,
          ...requestOrigin,
          ...(docPolicy !== undefined ? { referrerPolicy: docPolicy } : {}),
          destination: "script",
          mode: "cors",
          credentials: "same-origin",
          ...(session.isolation.coep !== "unsafe-none"
            ? { initiatorCoep: session.isolation.coep }
            : {}),
          ...(crossMap.size > 0 ? { requestFor: (u) => crossMap.get(u) } : {}),
        });
  const moduleQueue: (() => void)[] = [];
  let fetchingModules = 0;
  const fetchFnModules: FetchFn = options.fetchFn ?? (fetchModuleFromNetwork === undefined ? defaultFetch
    : async url => {
      if (fetchingModules >= 8) await new Promise<void>(resolve => moduleQueue.push(resolve));
      else fetchingModules++;
      try {
        if (options.documentLoadSignal?.aborted) return undefined;
        return await fetchModuleFromNetwork(url, options.documentLoadSignal);
      } finally {
        const next = moduleQueue.shift();
        if (next) next();
        else fetchingModules--;
      }
    });
  if (profile) {
    console.error(
      `[profile] boot.scripts classic=${classicUrls.length} module=${moduleUrls.length} inline=${collected.sources.length}`,
    );
  }
  const classicByUrl = startExternalScripts(classicUrls, fetchFn, collected.integrityByUrl);
  const modulesByUrl = startExternalScripts(moduleUrls, fetchFnModules, collected.integrityByUrl);
  type ClassicEntry = { url: string | null; source: Parameters<typeof runScriptsOnSessionReal>[1][number]; nodeId: NodeId | null };
  const classicEntries: ClassicEntry[] = [];
  const deferredEntries: ClassicEntry[] = [];
  const pendingModules: { url: string; source: string | null | Promise<string | null> }[] = [];
  let inlineClassicLoaded = csp.empty ? collected.sources.length : 0;
  let inlineModulePreparations = 0;
  for (const rec of collected.records) {
    if (rec.nomodule || rec.blocked === true) continue;
    if (rec.inline) {
      if (rec.source === null) continue;
      const text = rec.source;
      const nonce = rec.nodeId === undefined ? undefined : session.dom.nodes.get(rec.nodeId)?.attrs?.get("nonce");
      const prepare = () => csp.checkInline("script", { nonce, text }, "elem").allowed ? text : null;
      if (rec.kind === "module") {
        const moduleEntry = { url: `${url}#inline-module-${pendingModules.length}`, source: csp.empty ? text : null };
        pendingModules.push(moduleEntry);
        if (!csp.empty) {
          inlineModulePreparations += 1;
          classicEntries.push({ url: null, nodeId: rec.nodeId ?? null, source: () => {
            moduleEntry.source = prepare();
            return null;
          } });
        }
      } else {
        classicEntries.push({ url: null, nodeId: rec.nodeId ?? null, source: csp.empty ? text : () => {
          const prepared = prepare();
          if (prepared !== null) inlineClassicLoaded += 1;
          return prepared;
        } });
      }
      continue;
    }
    if (rec.url === null) continue;
    const source = (rec.kind === "classic" ? classicByUrl : modulesByUrl).get(rec.url);
    if (source === undefined) continue;
    if (rec.kind === "module") {
      pendingModules.push({ url: rec.url, source });
      continue;
    }
    const attrs = rec.nodeId === undefined ? undefined : session.dom.nodes.get(rec.nodeId)?.attrs;
    const entry = { url: rec.url, source, nodeId: rec.nodeId ?? null };
    if (attrs?.has("defer") || attrs?.has("async")) deferredEntries.push(entry);
    else classicEntries.push(entry);
  }
  classicEntries.push(...deferredEntries);
  const classicSources = classicEntries.map((entry) => entry.source);
  const browserFetch =
    network !== null
      ? networkStackToBrowserFetch(
          network,
          requestUrl,
          // RFC 0031: the document's own COEP gates its guest `fetch` calls.
          session.isolation.coep,
          docPolicy,
          opaqueOrigin,
          addressSpace,
          resourceTiming.report,
          options.documentLoadSignal,
          opaqueOrigin && inline !== undefined,
        )
      : undefined;
  // RFC 0032: classic worker scripts are same-origin-restricted fetches —
  // `destination:"worker"`, `mode:"same-origin"`, creds same-origin (Fetch
  // §"fetch a classic worker script"), gated by the document's COEP.
  const fetchWorkerScript = async (scriptUrl: string, destination: "worker" | "sharedworker", entry: boolean) => {
    if (network === null) {
      const bytes = await options.fetchFn?.(scriptUrl);
      return bytes === undefined ? undefined : { bytes, url: scriptUrl };
    }
    const res = await network.request({
      url: scriptUrl,
      ...(options.documentLoadSignal === undefined ? {} : { signal: options.documentLoadSignal }),
      initiator: requestUrl,
      ...requestOrigin,
      ...(docPolicy !== undefined ? { referrerPolicy: docPolicy } : {}),
      destination,
      mode: "same-origin",
      credentials: "same-origin",
      initiatorCoep: session.isolation.coep,
    });
    return res.ok && (!entry || workerSandboxAllows(res.headers)) ? { bytes: res.body, url: res.url } : undefined;
  };
  let disposeLinkedStylesheets: (() => void) | undefined;
  const netOpts: {
    documentLoadSignal?: AbortSignal;
    addressSpace?: AddressSpace;
    resourceTiming: ResourceTimingTimeline;
    hsts?: NonNullable<ScriptNetworkOptions["hsts"]>;
    browserFetch?: NonNullable<typeof browserFetch>;
    fetchModule: FetchFn;
    fetchDynamicScript?: NonNullable<ScriptNetworkOptions["fetchDynamicScript"]>;
    scriptMutedErrors?: NonNullable<ScriptNetworkOptions["scriptMutedErrors"]>;
    fetchElementImage?: NonNullable<ScriptNetworkOptions["fetchElementImage"]>;
    readCachedImage?: NonNullable<ScriptNetworkOptions["readCachedImage"]>;
    hasImageResource?: NonNullable<ScriptNetworkOptions["hasImageResource"]>;
    keepAlive?: boolean;
    deferDocumentEvents?: boolean;
    deferWindowLoad?: () => boolean;
    observeStylesheetLoads?: NonNullable<ScriptNetworkOptions["observeStylesheetLoads"]>;
    viewport?: () => { width: number; height: number; scrollY: number };
    scriptNodeIds?: (NodeId | null)[];
    scriptUrls?: (string | null)[];
    currentScriptBox?: { current: NodeId | null };
    sessionHost?: NavigationHost;
    storage?: SessionStorageBag;
    frameLookup?: (nodeId: NodeId) => unknown;
    csp?: typeof csp;
    fetchWorkerSource?: NonNullable<ScriptNetworkOptions["fetchWorkerSource"]>;
    canvasImageSource?: (nodeId: NodeId) => DecodedImage | undefined;
    serviceWorkerRegistry?: ServiceWorkerRegistry;
    sharedWorkerRegistry?: SharedWorkerRegistry;
    fetchSharedWorkerSource?: (u: string) => Promise<Uint8Array | undefined>;
    media?: MediaEngine;
    cookieJar?: CookieJar;
    wsTransport?: WsTransport;
  } = { resourceTiming, fetchModule: fetchFnModules, ...(browserFetch !== undefined ? { browserFetch } : {}) };
  if (options.documentLoadSignal !== undefined) netOpts.documentLoadSignal = options.documentLoadSignal;
  netOpts.observeStylesheetLoads = (dispatch, schedule) => {
    const watch = observeStyles(dispatch, schedule);
    disposeLinkedStylesheets = watch.dispose;
    return watch.ready;
  };
  if (addressSpace !== undefined) netOpts.addressSpace = addressSpace;
  netOpts.scriptMutedErrors = url => mutedClassicScripts.get(url);
  if (network !== null) netOpts.hsts = network.hsts;
  if (options.fetchFn !== undefined) {
    netOpts.fetchDynamicScript = options.fetchFn;
    netOpts.fetchElementImage = async (resourceUrl) => {
      const bytes = await options.fetchFn!(resourceUrl);
      return bytes === undefined ? undefined : { bytes, originClean: !opaqueOrigin && new URL(resourceUrl).origin === new URL(requestUrl).origin };
    };
  } else if (network !== null) {
    netOpts.fetchDynamicScript = async (scriptUrl, { crossOrigin, referrerPolicy }) => {
      const policy = referrerPolicy || docPolicy;
      const response = await network.request({
        url: scriptUrl,
        ...(options.documentLoadSignal === undefined ? {} : { signal: options.documentLoadSignal }),
        initiator: requestUrl,
        ...requestOrigin,
        destination: "script",
        mode: crossOrigin === undefined ? "no-cors" : "cors",
        credentials: crossOrigin === undefined || crossOrigin.toLowerCase() === "use-credentials"
          ? "include"
          : "same-origin",
        initiatorCoep: session.isolation.coep,
        ...(policy !== undefined ? { referrerPolicy: policy } : {}),
      });
      if (crossOrigin === undefined) mutedClassicScripts.set(scriptUrl, response.crossOrigin === true);
      return response.ok ? response.body : undefined;
    };
    netOpts.fetchElementImage = async (resourceUrl, element) => {
      const crossOrigin = element.attrs?.get("crossorigin") ?? null;
      const response = await network.request({
        url: resourceUrl,
        initiator: requestUrl,
        ...requestOrigin,
        destination: "image",
        mode: crossOrigin === null ? "no-cors" : "cors",
        credentials: crossOrigin === null || crossOrigin.toLowerCase() === "use-credentials" ? "include" : "same-origin",
        initiatorCoep: session.isolation.coep,
        ...(docPolicy !== undefined ? { referrerPolicy: docPolicy } : {}),
      });
      if (!response.ok) return undefined;
      return {
        bytes: response.body,
        originClean: crossOrigin !== null || (!opaqueOrigin && new URL(response.url).origin === new URL(requestUrl).origin),
      };
    };
  }
  if (options.fetchElementImage !== undefined) netOpts.fetchElementImage = options.fetchElementImage;
  if (options.readCachedImage !== undefined) netOpts.readCachedImage = options.readCachedImage;
  if (options.hasImageResource !== undefined) netOpts.hasImageResource = options.hasImageResource;
  // RFC 0033: mutable decoded-image holder — each render publishes the
  // freshest map; `drawImage(imgEl)` resolves through it.
  const canvasImageBox: { current: ReadonlyMap<NodeId, DecodedImage> | undefined } = {
    current: undefined,
  };
  netOpts.canvasImageSource = (nodeId) => canvasImageBox.current?.get(nodeId);
  if (!csp.empty) netOpts.csp = csp;
  if (options.keepAlive) netOpts.keepAlive = true;
  if (options.sessionHost !== undefined) netOpts.sessionHost = options.sessionHost;
  if (storage !== undefined) netOpts.storage = storage;
  const lookupFrame = options.frameLookup;
  if (lookupFrame !== undefined) netOpts.frameLookup = (id) => lookupFrame(id, session);
  if (network !== null || options.fetchFn !== undefined) {
    netOpts.fetchWorkerSource = (scriptUrl, entry = false) => fetchWorkerScript(scriptUrl, "worker", entry);
  }
  netOpts.media = media;
  if (documentMedia !== undefined) {
    netOpts.viewport = () => ({ width: documentMedia!.widthPx, height: documentMedia!.heightPx, scrollY: documentScroll });
  }
  // WebSocket upgrade shares the session jar. CONNECT is used only when a
  // proxy is configured (explicit resolver reads the process environment).
  if (network !== null) netOpts.cookieJar = network.jar;
  const socketTransport = serviceSocketTransport(nodeWsTransport({ proxy: wsProxyFromEnvironment, tls: { rejectUnauthorized: true } }));
  const authorizeWebSocket = network?.authorizeWebSocket;
  if (authorizeWebSocket !== undefined) {
    netOpts.wsTransport = { connect: async (target, _peer, signal) => {
      signal?.throwIfAborted();
      const peer = await authorizeWebSocket(target, { initiator: requestUrl, ...requestOrigin });
      signal?.throwIfAborted();
      return socketTransport.connect(target, peer, signal);
    } };
  } else if (options.fetchFn === undefined) {
    netOpts.wsTransport = socketTransport;
  }
  // RFC 0034: the stack's attached registry doubles as the navigator.
  // serviceWorker container's backing — one registry, two faces.
  const swRegistry = network?.serviceWorker;
  if (!opaqueOrigin && swRegistry instanceof ServiceWorkerRegistry) netOpts.serviceWorkerRegistry = swRegistry;
  // RFC 0042: same play for SharedWorker — the stack-bound registry is the
  // sharing scope; the script channel rides destination:"sharedworker".
  const shRegistry = network?.sharedWorkers;
  if (!opaqueOrigin && shRegistry instanceof SharedWorkerRegistry && network !== null) {
    netOpts.sharedWorkerRegistry = shRegistry;
    netOpts.fetchSharedWorkerSource = async (scriptUrl) => (await fetchWorkerScript(scriptUrl, "sharedworker", true))?.bytes;
  }
  // (moduleOpts gets the same registry below — module scripts share the face)
  netOpts.scriptNodeIds = classicEntries.map((entry) => entry.nodeId);
  netOpts.scriptUrls = classicEntries.map((entry) => entry.url);
  if (pendingModules.length > 0 && isEsmSupported()) netOpts.deferDocumentEvents = true;
  if (options.frameLookup !== undefined && options.keepAlive === true) {
    netOpts.deferWindowLoad = () => {
      const dom = session.dom;
      const images = indexedResourceIds(dom, "imageIds");
      if (images) {
        for (const id of images) {
          const node = dom.nodes.get(id);
          if (isResourceImageElement(node) && node.attrs?.get("loading")?.trim().toLowerCase() !== "lazy" &&
              session.isDocumentAttached(id)) return true;
        }
        return false;
      }
      for (const node of dom.nodes.values()) {
        if ((node.tag === "iframe" || embeddedResourceElement(node) !== undefined || isResourceImageElement(node) &&
            node.attrs?.get("loading")?.trim().toLowerCase() !== "lazy") && session.isDocumentAttached(node.id)) return true;
      }
      return false;
    };
  }
  const currentScriptBox: { current: NodeId | null } = { current: null };
  netOpts.currentScriptBox = currentScriptBox;
  let run: EventDrivenRun = {
    microtasks: 0,
    timers: 0,
    frames: 0,
    mutations: 0,
    error: null,
  };
  // keepAlive boots the document API even with ZERO scripts — a scriptless
  // page still has a live DOM: click activation and form submission (RFC 0011)
  // need its listeners/dispatch machinery.
  if (classicSources.length > 0 || pendingModules.length > 0 || options.keepAlive === true) {
    const deferCanvasKit = options.deferCanvasKit === true;
    run = await runScriptsOnSessionReal(session, classicSources, fetchFn, { ...netOpts, deferCanvasKit, initiallyHidden: options.initiallyHidden === true });
  } else {
    await loadStaticStyles();
  }
  t = mark("classic", t);
  if (run.disposed !== true && options.onAfterClassic !== undefined) {
    await options.onAfterClassic(session, run.dispatchElementEvent);
    t = mark("afterClassic", t);
  }

  const moduleOpts: {
    documentLoadSignal?: AbortSignal;
    addressSpace?: AddressSpace;
    resourceTiming: ResourceTimingTimeline;
    hsts?: NonNullable<ScriptNetworkOptions["hsts"]>;
    sandbox?: Record<string, unknown>;
    context?: NonNullable<EventDrivenRun["context"]>;
    drain?: () => void | Promise<void>;
    browserFetch?: NonNullable<typeof browserFetch>;
    sessionHost?: NavigationHost;
    storage?: SessionStorageBag;
    frameLookup?: (nodeId: NodeId) => unknown;
    settleMs?: number;
    budgetMs?: number;
    keepAlive?: boolean;
    csp?: typeof csp;
    canvasImageSource?: (nodeId: NodeId) => DecodedImage | undefined;
    serviceWorkerRegistry?: ServiceWorkerRegistry;
    sharedWorkerRegistry?: SharedWorkerRegistry;
    fetchSharedWorkerSource?: (u: string) => Promise<Uint8Array | undefined>;
    media?: MediaEngine;
    cookieJar?: CookieJar;
    wsTransport?: WsTransport;
  } = { settleMs: 400, budgetMs: 16_000, resourceTiming };
  if (options.documentLoadSignal !== undefined) moduleOpts.documentLoadSignal = options.documentLoadSignal;
  if (addressSpace !== undefined) moduleOpts.addressSpace = addressSpace;
  if (network !== null) moduleOpts.hsts = network.hsts;
  moduleOpts.canvasImageSource = (nodeId) => canvasImageBox.current?.get(nodeId);
  if (!csp.empty) moduleOpts.csp = csp;
  if (options.sessionHost !== undefined) moduleOpts.sessionHost = options.sessionHost;
  if (storage !== undefined) moduleOpts.storage = storage;
  if (netOpts.frameLookup !== undefined) moduleOpts.frameLookup = netOpts.frameLookup;
  if (netOpts.serviceWorkerRegistry !== undefined) moduleOpts.serviceWorkerRegistry = netOpts.serviceWorkerRegistry;
  if (netOpts.sharedWorkerRegistry !== undefined) {
    moduleOpts.sharedWorkerRegistry = netOpts.sharedWorkerRegistry;
    if (netOpts.fetchSharedWorkerSource !== undefined) {
      moduleOpts.fetchSharedWorkerSource = netOpts.fetchSharedWorkerSource;
    }
  }
  moduleOpts.media = media;
  if (netOpts.cookieJar !== undefined) moduleOpts.cookieJar = netOpts.cookieJar;
  if (netOpts.wsTransport !== undefined) moduleOpts.wsTransport = netOpts.wsTransport;
  if (browserFetch !== undefined) {
    moduleOpts.browserFetch = browserFetch;
  }
  if (options.keepAlive) moduleOpts.keepAlive = true;
  if (run.sandbox !== undefined && run.context !== undefined) {
    moduleOpts.sandbox = run.sandbox;
    moduleOpts.context = run.context;
    if (run.drain !== undefined) moduleOpts.drain = run.drain;
  }
  const scriptResults = Promise.all([
    collectExternalResults(classicUrls, classicByUrl),
    collectExternalResults(moduleUrls, modulesByUrl),
    Promise.all(pendingModules.map(async (entry) => ({ url: entry.url, source: await entry.source }))),
  ]);
  const emptyResults = { sources: [], failed: [], loaded: [] };
  const [classicExternal, moduleExternal, resolvedModules] = (await (run.waitForDocumentWork?.(scriptResults) ?? scriptResults)) ??
    [emptyResults, emptyResults, []];
  const moduleEntries = resolvedModules.flatMap((entry) => entry.source === null ? [] : [{ url: entry.url, source: entry.source }]);
  const moduleRun = await runModuleScripts(session, run.disposed === true ? [] : moduleEntries, fetchFnModules, moduleOpts);
  mark("modules", t);
  if (run.completeDocumentLoading !== undefined) {
    await run.completeDocumentLoading();
  }
  if (run.drain !== undefined) {
    try {
      await run.drain(options.keepAlive ? performance.now() + 32 : Infinity);
    } catch {
      // Guest/page code may throw here; swallowed by design.
    }
  }
  run.finishDocumentStartup?.();
  if (run.getMutations !== undefined) {
    run = { ...run, mutations: run.getMutations() + (moduleRun.mutations ?? 0) };
  } else if ((moduleRun.mutations ?? 0) > 0) {
    run = {
      ...run,
      mutations: run.mutations + moduleRun.mutations,
    };
  }

  const errorParts: string[] = [];
  if (run.error !== null) errorParts.push(run.error);
  if (classicExternal.failed.length > 0) {
    errorParts.push(
      `classic fail ${classicExternal.failed.length}: ${classicExternal.failed[0]}${
        classicExternal.failed.length > 1 ? ` (+${classicExternal.failed.length - 1})` : ""
      }`,
    );
  }
  if (moduleExternal.failed.length > 0) {
    errorParts.push(
      `module fetch fail ${moduleExternal.failed.length}: ${moduleExternal.failed[0]}${
        moduleExternal.failed.length > 1 ? ` (+${moduleExternal.failed.length - 1})` : ""
      }`,
    );
  }
  if (!moduleRun.supported && moduleEntries.length > 0) {
    errorParts.push(moduleRun.errors[0] ?? "ESM unsupported");
  }
  if (moduleRun.supported && moduleRun.errors.length > 0) {
    errorParts.push(`esm: ${moduleRun.errors[0]}`);
    if (moduleRun.errors.length > 1) {
      errorParts.push(`(+${moduleRun.errors.length - 1} more module errors)`);
    }
  }

  // RFC 0027: CSP report delivery — `report-uri` gets one legacy
  // `application/csp-report` POST per violation; `report-to` groups (resolved
  // through `Reporting-Endpoints`) get one Reporting API
  // `application/reports+json` batch. Both ride the document's network stack
  // (best-effort, fire-and-forget so a dead endpoint cannot stall boot).
  // Without a network stack (tests) the violation list on the context remains
  // the observable artifact.
  const bootstrapViolations = csp.violations.filter((violation) => violation.directive !== "form-action");
  if (network !== null && bootstrapViolations.length > 0) {
    for (const target of csp.reportTargets()) {
      let abs = target.url;
      try {
        abs = new URL(target.url, base).href;
      } catch {
        continue;
      }
      if (target.kind === "report-to") {
        void network
          .request({
            url: abs,
            method: "POST",
            headers: { "content-type": "application/reports+json" },
            body: new TextEncoder().encode(csp.reportToBody(bootstrapViolations)),
            initiator: url,
            ...requestOrigin,
          })
          .catch(() => undefined);
        continue;
      }
      for (const v of bootstrapViolations) {
        void network
          .request({
            url: abs,
            method: "POST",
            headers: { "content-type": "application/csp-report" },
            body: new TextEncoder().encode(csp.reportBody(v)),
            initiator: url,
            ...requestOrigin,
          })
          .catch(() => undefined);
      }
    }
  }

  const mergedCanvasBitmaps = (): ReadonlyMap<NodeId, DecodedImage> => {
    const a = run.canvasBitmaps?.();
    const b = moduleRun.canvasBitmaps?.();
    if ((a === undefined || a.size === 0) && (b === undefined || b.size === 0)) {
      return a ?? b ?? new Map();
    }
    if (b === undefined || b.size === 0) return a!;
    if (a === undefined || a.size === 0) return b;
    const merged = new Map(a);
    for (const [k, v] of b) merged.set(k, v);
    return merged;
  };
  if (options.keepAlive !== true) disposeLinkedStylesheets?.();

  return {
    session,
    network,
    canvas: {
      bitmaps: mergedCanvasBitmaps,
      imageBox: canvasImageBox,
      ...(run.publishImage === undefined ? {} : { publishImage: run.publishImage }),
      ...(run.publishImageFailure === undefined ? {} : { publishImageFailure: run.publishImageFailure }),
      ...(run.observeImageRequest === undefined ? {} : { observeImageRequest: run.observeImageRequest }),
      imageState: (id: NodeId) => session.imageState(id),
    },
    media,
    ...(cspBlocked ? { cspBlocked } : {}),
    ...(options.keepAlive
      ? {
          runtime: {
            navigationDocument: session,
            layoutStyles: (media, scrollY) => session.layoutStyles(media, scrollY),
            styleEffectResolver: (compute) => session.styleEffectResolver(compute),
            canvasRevision: () => session.canvasEpoch,
            visualRevision: () => session.geometryEpoch + session.uiEpoch + session.mediaEpoch,
            ...(disposeLinkedStylesheets === undefined ? {} : {
              linkedStylesheets: { dispose: disposeLinkedStylesheets, revision: () => session.stylesheetRevision },
            }),
            updateViewport: (media, scrollY) => {
              documentScroll = scrollY;
              if (JSON.stringify(documentMedia) !== JSON.stringify(media)) {
                documentMedia = media;
                session.setMedia(media);
              }
            },
            drainClassic: async (deadline?: number) => {
              try {
                await run.drain?.(deadline);
              } catch {
                // Guest/page code may throw here; swallowed by design.
              }
            },
            flushClassic: async (maxMs?: number, maxFrames?: number, afterDrain?: boolean): Promise<void> => {
              try {
                await run.flushAsync?.(maxMs, maxFrames, afterDrain);
              } catch {
                // Guest/page code may throw here; swallowed by design.
              }
            },
            ...(run.setHidden ? { setHidden: run.setHidden } : {}),
            ...(run.nextTaskAt === undefined ? {} : { nextClassicTaskAt: run.nextTaskAt }),
            ...(run.ordinaryTaskDelay === undefined ? {} : { ordinaryTaskDelay: run.ordinaryTaskDelay }),
            ...(run.frameInProgress === undefined ? {} : { frameInProgress: run.frameInProgress }),
            settleModules:
              moduleRun.settle === undefined ? null : (maxMs?: number) => moduleRun.settle!(maxMs),
            ...(run.flushInput === undefined ? {} : { flushInput: run.flushInput }),
            ...(run.completeWindowLoading === undefined ? {} : { completeWindowLoading: run.completeWindowLoading }),
            mutations: (): number =>
              (run.getMutations?.() ?? run.mutations) + (moduleRun.getMutations?.() ?? 0),
            ...(run.publishDocumentScrollRange === undefined ? {} : { publishDocumentScrollRange: run.publishDocumentScrollRange }),
            ...(run.updateDocumentScroll === undefined ? {} : { updateDocumentScroll: run.updateDocumentScroll }),
            ...(run.scrollState === undefined ? {} : { scrollState: run.scrollState }),
            fireEvent: (type: string, payload?: Record<string, unknown>): boolean => {
              const dispatch = run.sandbox?.["dispatchEvent"] as
                | ((event: unknown) => boolean)
                | undefined;
              if (typeof dispatch !== "function") return true;
              try {
                if (type === "hashchange" || type === "popstate") {
                  const target = run.window;
                  return dispatch({ type, ...payload, target, currentTarget: target, bubbles: false, cancelable: false });
                }
                return dispatch(type === "message" || type === "messageerror"
                  ? new MessageEvent(type, payload)
                  : { type, ...(payload ?? {}) });
              } catch {
                // Guest/page code may throw here; a throwing dispatch path
                // does not veto host actions.
                return true;
              }
            },
            ...(run.replaceText === undefined ? {} : { replaceText: run.replaceText }),
            ui: run.ui ?? moduleRun.ui,
            clickElement:
              run.clickElement ?? moduleRun.clickElement ?? null,
            dispatchElementEvent:
              run.dispatchElementEvent ?? moduleRun.dispatchElementEvent ?? null,
            globals: run.sandbox ?? null,
            ...(run.window === undefined ? {} : { window: run.window }),
            disconnectWebSocketsForHistory: () => {
              run.disconnectWebSocketsForHistory?.();
              moduleRun.disconnectWebSocketsForHistory?.();
            },
            disposeWorkers: () => {
              moduleRun.dispose?.();
              run.disposeWorkers?.();
            },
            canvasBitmaps: mergedCanvasBitmaps,
            canvasImageBox,
          },
        }
      : {}),
    scripts: {
      scripts: classicSources.length - collected.sources.length - inlineModulePreparations + inlineClassicLoaded -
        classicExternal.failed.length + moduleEntries.length,
      mutations: run.mutations,
      microtasks: run.microtasks,
      timers: run.timers,
      frames: run.frames,
      error: errorParts.length === 0 ? null : errorParts.join("; "),
      externalUrls: collected.externalUrls,
      moduleUrls: collected.moduleUrls,
      scriptsLoaded:
        classicExternal.loaded.length + moduleExternal.loaded.length + inlineClassicLoaded,
      scriptsFailed: classicExternal.failed.length + moduleExternal.failed.length + moduleRun.failed + (run.scriptsFailed ?? 0),
      cookies: network?.jar.size ?? 0,
      networkEvents: network?.events.length ?? 0,
      modulesEvaluated: moduleRun.evaluated,
      modulesLinked: moduleRun.linked,
      esmSupported: moduleRun.supported,
    },
  };
}

/**
 * RFC 0034: the session network stack WITH a service-worker registry wired
 * in — the registry double-serves as the stack's interception seam and the
 * script-fetch client for `register()`. Pass an existing registry to share
 * registrations across stacks (e.g. a whole profile); absent ⇒ a fresh one.
 */
export async function fetchServiceWorkerScript(
  stack: BrowserNetworkStack, scriptUrl: string, pageUrl: string, initiatorAddressSpace?: AddressSpace,
): Promise<{ bytes: Uint8Array; addressSpace?: AddressSpace; allowedScope?: string; responseHeaders: Readonly<Record<string, string>> }> {
  const response = await stack.request({
    url: scriptUrl,
    initiator: pageUrl,
    ...(initiatorAddressSpace !== undefined ? { initiatorAddressSpace } : {}),
    destination: "serviceworker",
    mode: "same-origin",
    credentials: "same-origin",
    redirect: "manual",
    skipServiceWorker: true,
  });
  if (response.status >= 300 && response.status < 400 && response.headers["location"] !== undefined) {
    throw new DOMException("Service Worker scripts cannot redirect", "SecurityError");
  }
  if (!response.ok || !workerSandboxAllows(response.headers)) throw new Error("Service worker script is unavailable");
  const treatsAsPublic = cspFromHeaders(response.headers).some((policy) =>
    !policy.reportOnly && policy.directives.has("treat-as-public-address"));
  const addressSpace = treatsAsPublic ? "public" : response.addressSpace;
  const allowedScope = response.headers["service-worker-allowed"];
  return {
    bytes: response.body,
    responseHeaders: response.headers,
    ...(addressSpace !== undefined ? { addressSpace } : {}),
    ...(allowedScope !== undefined ? { allowedScope } : {}),
  };
}

export function createPageNetwork(
  baseUrl?: string,
  swRegistry?: ServiceWorkerRegistry,
  sharedWorkers?: SharedWorkerRegistry,
): BrowserNetworkStack {
  const registry = swRegistry ?? new ServiceWorkerRegistry({
    // Lazy capture: the registry needs the stack to fetch worker scripts,
    // and the stack needs the registry as its interceptor — resolved after
    // construction (register() only ever runs post-construction).
    fetchScript: (scriptUrl, pageUrl, addressSpace) => fetchServiceWorkerScript(stack, scriptUrl, pageUrl, addressSpace),
  });
  const stack = createBrowserNetworkStack({
    timeoutMs: 8_000,
    serviceWorker: registry,
    // RFC 0042: the stack doubles as the shared-worker scope — documents
    // sharing the stack (context tree, navigations) share worker realms.
    sharedWorkers: sharedWorkers ?? new SharedWorkerRegistry(),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
  });
  return stack;
}
