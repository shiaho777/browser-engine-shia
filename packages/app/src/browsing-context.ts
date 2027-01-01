import { rememberStaticDocument } from "./static-page.js";
/**
 * Browsing context (RFC 0013): the per-document-tree-node session machine —
 * structured history, the guest↔host bridge, owned navigation lifecycle,
 * bfcache retention, and nested child contexts for iframes.
 *
 * Extracted from TabSession so the TOP-LEVEL context and every nested
 * `<iframe>` run the SAME navigation semantics — one implementation, no
 * parallel frame machinery to drift. A context shares its tab's network
 * stack (one cookie jar / HTTP cache) and storage registries; only history,
 * the live page, and the guest host are per-context.
 */

import { closeSync, mkdirSync, openSync, writeSync } from "node:fs";
import { extname, join } from "node:path";
import type { DocumentCommit, HistoryRestoreState, OpenerPolicyInfo, PageRuntime } from "./engine-runtime.js";
import type { Coep, ReportOnlyPolicy } from "@browser-engine/guest";
import { CredentiallessPartition } from "./credentialless.js";
import type { StoragePortConnector } from "./local-storage.js";

import type { DomNode, DomTree, FragmentTree, NodeId, Rect } from "@browser-engine/ir";
import { fragmentTarget, isHtmlElement } from "@browser-engine/ir";
import { decodeImageBytesAsync } from "@browser-engine/backend";
import type { DecodedImage } from "@browser-engine/ir";

import { normalizeViewport, viewportChanged, type EngineViewport, type WheelInput, type WheelRemainder } from "./host-api.js";
import {
  LocalStorageRegistry,
  SessionHistory,
  SessionHost,
  SessionStorageRegistry,
  localStorageOrigin,
  sameDocumentUrl,
  fragmentOf,
  parseWindowFeatures,
  snapshotSessionEntry,
  supersededNavigation,
  type NavigationIntent,
  type NavigationInit,
  type LoadNavigationOptions,
  type NewTabInit,
  type RetainedPage,
  type SessionEntry,
  type SessionHistorySnapshot,
  type SrcdocHistory,
  type WindowFeatures,
  type WindowMessageTransfer,
  type WindowOpenerPolicy,
} from "./session.js";
import type { BrowserNetworkStack, NetworkResponse } from "@browser-engine/guest";
import { computeReferer, MessageEvent } from "@browser-engine/guest";
import {
  disposeMessage, documentBaseUrl, documentReferrerPolicy, headerReferrerPolicy, intersectSandboxTokens, openerWindowFor, prepareWindowMessage,
  receiveWindowMessage, runInDocument, scheduleWindowMessage, type CspContext, type NavigationDocument, type VirtualResource, type WindowMessage,
} from "@browser-engine/cli/runtime";
import { domFacadeDocument } from "./frame-dom-facade.js";
import {
  documentResourceType, embeddedImageHint, embeddedResourceElement, embeddedResourceUrl, embeddedResponseMime, imageResourceType,
  mimeEssence, permitsEmbeddedNavigation, svgDocumentSizing, type EmbeddedResourceElement,
} from "./embedded-resource.js";
import { IsolatedFrame } from "./isolated-frame.js";
import type { FrameHistoryBridge, FrameHistoryPosition, FrameHistorySnapshot, FrameHistoryStep } from "./frame-history.js";
import { canRejoinFrame, shouldIsolateFrame, siteIsolationKey, type FrameNavigationHandoff, type FrameRequestHandoff, type FrameResponseHandoff } from "./site-isolation.js";
import {
  hitTestPage,
  loadHtmlDocument,
  loadPage,
  pumpFrames,
  repaintPage,
  refreshFramePixels,
  resolveNavigationTarget,
  withFrameFields,
  type PageFrame,
  type PageState,
  setPageImageRequestsActive,
  setPageMemoryBudget,
} from "./page.js";

/** A retained (bfcache) entry's payload — the page plus its live children. */
export interface RetainedEntry extends RetainedPage {
  readonly page: PageState;
  readonly origin: string | null;
  readonly frames: Map<NodeId, FrameChild>;
  readonly credentiallessPartition: CredentiallessPartition | undefined;
  /** iframe load signatures retained alongside the frame tree. */
  readonly sigs: ReadonlyMap<NodeId, string>;
  readonly embeddedImages: Map<NodeId, DecodedImage>;
}

/** Construction wiring for a browsing context (shared per tab). */
export interface BrowsingContextDeps {
  readonly nativeSurface?: boolean;
  readonly embeddingDestination?: EmbeddedResourceElement;
  readonly embeddingPolicy?: CspContext;
  readonly embedderReportOnly?: ReportOnlyPolicy<Coep>;
  readonly embedderCoep?: Coep;
  readonly topDocumentPartition?: CredentiallessPartition;
  readonly credentiallessFor?: () => boolean;
  /** The TAB's network stack — jar/cache shared by every nested context. */
  readonly network: BrowserNetworkStack;
  /** Per-origin localStorage (process-wide). */
  readonly localRegistry: LocalStorageRegistry;
  /** Per-(tab,origin) sessionStorage. */
  readonly sessionStores: SessionStorageRegistry;
  readonly connectStoragePort?: StoragePortConnector;
  /** Root context — `target=_top` resolves here. Absent ⇒ self (the tab root). */
  root?: BrowsingContext;
  /** Parent context — `target=_parent` / `parent`/`top` proxies. */
  readonly parent: BrowsingContext | null;
  readonly frameHistory?: FrameHistoryBridge;
  readonly handoffNavigation?: (navigation: FrameResponseHandoff, sandbox: ReadonlySet<string> | undefined) => boolean | Promise<boolean>;
  readonly routeTopLevel?: (navigation: FrameRequestHandoff) => boolean;
  readonly handoffRequest?: (navigation: FrameRequestHandoff, sandbox: ReadonlySet<string> | undefined) => boolean;
  /** Nesting depth — iframe recursion is capped (self-src cycles). */
  readonly depth: number;
  /** The element in the PARENT document owning this context (iframe node). */
  readonly ownerElement?: NodeId;
  readonly frameName?: string;
  /** The iframe's `sandbox` token list; absent ⇒ unsandboxed. */
  readonly sandboxTokens?: ReadonlySet<string>;
  readonly sandboxTokensFor?: () => ReadonlySet<string> | undefined;
  /** Child viewport provider: the iframe's laid-out content-box size. */
  readonly viewportFor: () => EngineViewport;
  /** Tab-level new-tab hook for `target=_blank`/`window.open`/unknown names. */
  readonly onNewTab?: (
    url: string,
    init?: NewTabInit,
  ) => void;
  readonly onOpenWindow?: (url: string, features: WindowFeatures) => BrowsingContext | null;
  readonly openWindowReference?: (name: string | null, origin: () => string) => { id: string; proxy: object };
  readonly onDocumentOpenerPolicy?: (policy: WindowOpenerPolicy) => void;
  /**
   * Download sink: when the thunk returns a directory, `a[download]` and
   * `Content-Disposition: attachment` document responses write there instead
   * of navigating. Undefined/undefined-returning ⇒ downloads stay suppressed.
   */
  readonly downloadsDir?: () => string | undefined;
  /** Chrome callback once a download lands on disk. */
  readonly onDownload?: (file: DownloadedFile) => void;
  /**
   * The chrome-level beforeunload prompt: consulted ONLY when guest code
   * canceled the event (preventDefault/returnValue) — `false` aborts the
   * navigation. Unset ⇒ the shell declines to prompt ⇒ proceed.
   */
  readonly confirmLeave?: () => boolean;
  /** `window.close()` on a script-opened tab — the shell closes the tab. */
  readonly onCloseTab?: () => void;
  /**
   * Cross-tab postMessage relay — the shell routes the message to
   * `targetTabId`'s renderer (worker→worker messaging is browser-mediated).
   */
  readonly onPostMessageRemote?: (msg: WindowMessageTransfer) => void;
  /** Owning tab id — tags outbound postMessages; 0 when unknown (tests). */
  readonly tabId?: number;
  /** Opener tab id — feeds `window.opener`; null/absent ⇒ no opener. */
  readonly openerTabId?: number | null;
  readonly openerDisowned?: boolean;
  /**
   * RFC 0031: the opener's identity+COOP captured at window-open time — the
   * opened document's own COOP can sever `window.opener` on its first commit.
   */
  readonly openerInfo?: OpenerPolicyInfo;
  /** `window.open`-created ⇒ `window.close()` may self-close (script-closable). */
  readonly scriptOpened?: boolean;
  /** `window.focus()` / `proxy.focus()` targets — the shell activates them. */
  readonly onFocusRequest?: (tabId: number) => void;
  /**
   * RFC 0030: a byte-fetch transport REPLACING the network stack for document
   * loads — used by the OOPIF worker's `resources` fixtures (the isolated
   * context then never touches the real wire). http(s) URLs still parse and
   * navigate normally; headers simply don't exist.
   */
  readonly virtualFetch?: (url: string) => Promise<Uint8Array | undefined>;
  /**
   * RFC 0030: ancestor-origin chain supplier for a context whose parents
   * live OUTSIDE this process (OOPIF worker — `deps.parent` is null but the
   * document still has ancestors for `frame-ancestors` checks).
   */
  readonly ancestorOriginsFor?: () => readonly string[];
  /**
   * RFC 0030: OOPIF wiring — `resources` gives the isolated worker a virtual
   * transport (tests/fixtures); `workerUrl` overrides the worker entry path
   * (tests run from dist). Absent ⇒ real network stack + compiled worker.
   */
  readonly oopif?: {
    readonly resources?: Readonly<Record<string, VirtualResource>>;
    readonly workerUrl?: string | URL;
  };
}

const MAX_FRAME_DEPTH = 3;

/** Unique-per-load opaque origins (sandboxed frames never share storage/DOM). */
let opaqueSeq = 0;

/**
 * One event in a download's lifecycle — `started` → `progress`* →
 * `completed` | `failed`. `bytes` is the running total; `totalBytes` is the
 * Content-Length expectation (null when the server didn't declare one).
 * NOTE: the network stack buffers response bodies, so `progress` reflects
 * disk-write progress, not wire progress (honest boundary).
 */
export interface DownloadedFile {
  /** The post-redirect URL that produced the bytes. */
  readonly url: string;
  readonly filename: string;
  readonly path: string;
  readonly bytes: number;
  readonly totalBytes: number | null;
  readonly state: "started" | "progress" | "completed" | "failed";
  readonly error: string | null;
}

/**
 * RFC 6266 filename from `Content-Disposition`: returns null when the header
 * isn't an attachment. `filename*=` (RFC 5987 encoding) wins over `filename=`.
 */
function attachmentFilename(headers: Readonly<Record<string, string>>): string | null {
  const cd = headers["content-disposition"];
  if (cd === undefined || !/(?:^|;)\s*attachment\b/i.test(cd)) return null;
  const star = /filename\*=([^']*)''([^;]*)/i.exec(cd);
  if (star !== null) {
    try {
      return decodeURIComponent(star[2]!.trim());
    } catch {
      // fall through to the plain filename
    }
  }
  const plain = /filename="([^"]*)"|filename=([^;\s]+)/i.exec(cd);
  return plain !== null ? (plain[1] ?? plain[2] ?? null) : null;
}

function isAttachment(headers: Readonly<Record<string, string>>): boolean {
  return /^\s*attachment(?:\s*;|\s*$)/i.test(headers["content-disposition"] ?? "");
}

function inheritsEmbedderOrigin(url: string): boolean {
  return /^about:(?:blank|srcdoc)(?:#.*)?$/.test(url);
}

/**
 * Joint session history (HTML §7.4.1): the TAB holds ONE ordered log of every
 * committed entry across the whole frame tree. A step references its context
 * weakly (detached frames must not leak) AND by its ownerElement path — a
 * parent reload that rebuilds child contexts still resolves their targets.
 */
interface JointStep {
  readonly id: number;
  /**
   * Navigable contributions at this JSH index — usually one; a frame's FIRST
   * load joins its parent's current step instead (contiguous entry, so the
   * initial about:blank doesn't become its own back() stop).
   */
  readonly parts: JointPart[];
}

interface LocalJointPart {
  ref: WeakRef<BrowsingContext>;
  /** ownerElement chain from the root — "" joins to the root's own steps. */
  readonly path: readonly NodeId[];
  readonly documentKey?: number;
  /** The latest committed entry for this part (replace refreshes it). */
  entry: SessionEntry;
}

interface RemoteJointPart {
  ref: WeakRef<IsolatedFrame>;
  readonly path: readonly NodeId[];
  readonly documentKey: number;
  remoteEntry: FrameHistoryStep;
}

type JointPart = LocalJointPart | RemoteJointPart;

interface PublishedDocument {
  readonly document: NavigationDocument;
  readonly window: object;
  readonly globals: Record<string, unknown>;
  readonly origin: string | null;
  readonly dispose: () => void;
}

interface WindowFrameIndices {
  readonly globals: Record<string, unknown>;
  readonly elementFor: (id: NodeId) => object | null;
  readonly candidates: Set<NodeId>;
  readonly getters: (() => unknown)[];
  owners: readonly NodeId[];
}

interface InitialFrame {
  readonly context: BrowsingContext;
  readonly page: Promise<PageState | null>;
}

function iframeSandboxTokens(attrs: ReadonlyMap<string, string> | undefined): ReadonlySet<string> | undefined {
  const sandbox = attrs?.get("sandbox");
  return sandbox === undefined ? undefined : new Set(sandbox.split(/[\t\n\f\r ]+/).filter(Boolean));
}

function windowIndex(key: PropertyKey): number | undefined {
  if (typeof key !== "string" || key.length === 0 || key.length > 10) return undefined;
  const index = Number(key);
  return Number.isInteger(index) && index >= 0 && index < 0xffffffff && String(index) === key ? index : undefined;
}

function safeOrigin(url: string): string {
  return URL.canParse(url) ? new URL(url).origin : "null";
}

/**
 * RFC 0030: a child navigable is either an in-process BrowsingContext
 * (same-origin/embedder-inherited documents) or an IsolatedFrame (the
 * document lives in its own worker — the parent only ever sees a
 * WindowProxy-shaped handle and a composited bitmap).
 */
export type FrameChild = BrowsingContext | IsolatedFrame;
interface FrameTransition { readonly source: FrameChild; readonly push: boolean }
export type ContextKeyInput = Parameters<NonNullable<PageRuntime["ui"]>["key"]>[0];

interface DocumentNavigation {
  readonly controller: AbortController;
  readonly loading: AbortController;
  readonly settled: Promise<void>;
}

interface StagedDocumentHistory {
  readonly commit: DocumentCommit;
  readonly entry: SessionEntry;
}

interface IframeReconciliation {
  attempt?: AbortController;
  readonly settled: Promise<boolean>;
}

const documentOwners = new WeakMap<NavigationDocument, BrowsingContext>();

/**
 * One node of the frame tree: owns its session history, guest host, live
 * page, and nested iframe contexts. `navigate`/`back`/`forward`/`reload` are
 * the full RFC 0010+0011+0012 semantics for ANY depth.
 */
export class BrowsingContext {
  readonly #lifetime = new AbortController();
  #parked = false;
  #documentNavigation: DocumentNavigation | undefined;
  #committedNavigation: DocumentNavigation | undefined;
  #stagedDocumentHistory: StagedDocumentHistory | undefined;
  readonly #interruptedDocuments = new WeakSet<NavigationDocument>();
  #page: PageState | null = null;
  #history = new SessionHistory();
  readonly #uploadedDocuments = new Map<number, string>();
  #host = new SessionHost();
  #publishedDocument: PublishedDocument | undefined;
  /** iframe element nodeId → child context (in-process or isolated worker). */
  #frames = new Map<NodeId, FrameChild>();
  readonly #frameContentBoxes = new WeakMap<FragmentTree, ReadonlyMap<NodeId, Rect>>();
  #frameViewportOverride: EngineViewport | undefined;
  #frameImageRequestsActive = true;
  #background = false;
  #hidden = false;
  #resumePaint = false;
  readonly #documentFrames = new WeakMap<NavigationDocument, Map<NodeId, FrameChild>>();
  readonly #windowFrameIndices = new WeakMap<NavigationDocument, WindowFrameIndices>();
  readonly #frameWindows = new WeakMap<Map<NodeId, FrameChild>, Map<NodeId, Record<string, unknown>>>();
  readonly #frameViews = new WeakMap<Record<string, unknown>, WeakMap<FrameChild, Record<string, unknown>>>();
  readonly #initialFrames = new WeakMap<Map<NodeId, FrameChild>, Map<NodeId, InitialFrame>>();
  readonly #iframeReconciliations = new WeakMap<Map<NodeId, FrameChild>, Map<NodeId, IframeReconciliation>>();
  readonly #iframeSourceChanges = new WeakMap<Map<NodeId, FrameChild>, Set<NodeId>>();
  /** iframe nodeId → composited child bitmap for the current paint. */
  #frameImages = new Map<NodeId, DecodedImage>();
  readonly #localFrameImages = new WeakMap<Uint8ClampedArray, DecodedImage>();
  readonly #remoteImages = new WeakMap<Uint8Array, Promise<DecodedImage | undefined>>();
  readonly #embeddedOwners = new WeakMap<NavigationDocument, { owners: Set<NodeId>; added: Set<NodeId> }>();
  readonly #staticOwners = new WeakMap<DomTree, readonly NodeId[]>();
  #frameImageRequest = 0;
  #embeddedImages = new Map<NodeId, DecodedImage>();
  /** iframe nodeId → the src/srcdoc signature the child was loaded with. */
  #frameSignatures = new Map<NodeId, string>();
  /** Joint session history — only the ROOT's instances are ever used. */
  #jointLog: JointStep[] = [];
  #jointCursor = -1;
  #jointRevision = 0;
  #nextJointId = 1;
  #externalHistoryPosition: FrameHistoryPosition | undefined;
  #jointRestoring = false;
  readonly #deferredFrameHistory: Array<() => void> = [];
  #remoteFrameDirty = false;
  readonly #parkedFrames = new Map<number, Set<FrameChild>>();
  #parkedRevision = -1;
  #drainingIntents = false;
  readonly #deps: BrowsingContextDeps;
  #network: BrowserNetworkStack;
  #ownedCredentiallessPartition: CredentiallessPartition | undefined;
  #stagedCredentiallessPartition: { document: NavigationDocument; partition: CredentiallessPartition } | undefined;
  #credentiallessPartitionDocumentKey: number | undefined;

  #root: BrowsingContext;
  readonly #historyRoot: BrowsingContext;

  constructor(deps: BrowsingContextDeps) {
    this.#deps = deps;
    if (deps.frameName !== undefined) this.#host.windowName = deps.frameName;
    deps.root = deps.root ?? this; // root context defaults to itself
    this.#root = deps.root;
    this.#historyRoot = deps.frameHistory === undefined && deps.parent !== null ? deps.parent.#historyRoot : this;
    this.#network = deps.network;
    // Guest target dispatch: _blank → tab owner; _parent/_top → up the tree.
    this.#host.onNewTab = deps.onNewTab ?? null;
    this.#host.onCloseTab = deps.onCloseTab ?? null;
    this.#host.onPostMessageRemote = deps.onPostMessageRemote === undefined ? null :
      (transfer) => deps.onPostMessageRemote?.({ ...transfer, origin: this.messageOrigin });
    this.#host.tabId = deps.tabId ?? 0;
    this.#host.openerTabId = deps.openerTabId ?? null;
    this.#host.openerDisowned = deps.openerDisowned === true;
    this.#host.scriptOpened = deps.scriptOpened ?? false;
    this.#host.onFocusRequest = deps.onFocusRequest ?? null;
    const parent = deps.parent;
    this.#host.hasDocumentView = (document) => {
      if (this.#lifetime.signal.aborted || this.#parked || this.#host.navigationDocument !== document) return false;
      if (parent === null || deps.ownerElement === undefined) return true;
      const parentDocument = parent.#host.navigationDocument;
      return parentDocument !== null && parent.#host.hasDocumentView?.(parentDocument) === true &&
        parent.#frameConnected(deps.ownerElement, parentDocument.dom);
    };
    this.#host.windowViewFor = (document) => {
      const requester = documentOwners.get(document);
      if (requester === undefined || requester.#host.hasDocumentView?.(document) !== true || !this.#canAccessDocument(requester)) return null;
      return requester.#nestedMessageSource(this) ?? this.proxyFor(requester);
    };
    this.#host.publishWindow = (document, window, globals, dispose, elementFor) => {
      if (this.#host.navigationDocument !== document) return;
      documentOwners.set(document, this);
      this.#publishedDocument = { document, window, globals, dispose, origin: this.#originFor(this.#host.currentUrl, this.#host.documentCsp) };
      this.#installWindowFrameIndices(document, window, globals, elementFor);
      this.#deps.onDocumentOpenerPolicy?.({ origin: this.#activeOrigin(), coop: this.#host.coop,
        isolated: globals["crossOriginIsolated"] === true });
      const serializedOrigin = this.serializedOrigin;
      if (inheritsEmbedderOrigin(this.#host.currentUrl) && serializedOrigin !== "null") {
        Object.defineProperty(globals, "origin", { value: serializedOrigin, configurable: true, enumerable: true });
      }
    };
    this.#host.parentWindow = parent?.proxyFor(this);
    this.#host.topWindow = this.#root === this ? undefined : this.#root.proxyFor(this);
    this.#host.navigateParent = parent
      ? (url, init) => {
          if (!this.#canNavigateAncestor(parent, "parent")) return;
          parent.enqueueDocumentNavigation(url, { ...init, initiator: this.#host.currentUrl }, "parent");
        }
      : null;
    this.#host.navigateRoot =
      parent !== null
        ? (url, init) => {
            if (!this.#canNavigateAncestor(this.#root, "top")) return;
            this.#root.enqueueDocumentNavigation(url, { ...init, initiator: this.#host.currentUrl }, "top");
          }
        : null;
    // `target="name"` → a direct child frame whose iframe carries that name/id
    // (HTML §7.1.3.2: navigate the named navigable; absent ⇒ self).
    this.#host.navigateNamed = (url, name, init) => {
      const child = this.#findNamedFrame(name)?.frame;
      if (child === undefined) return false;
      if (child instanceof IsolatedFrame) {
        // Remote frame: the navigation rides the OOPIF port, not the
        // in-process intent queue.
        void child.navigate(url, { ...init, initiator: this.#host.currentUrl }).catch(() => {});
        return true;
      }
      child.sessionHost.submit(url, init);
      return true;
    };
    // `window.open` — synchronous routing + proxy return (HTML §7.2).
    this.#host.onOpenWindow = (url, target, features) =>
      this.#openWindow(url, target, features);
  }

  /** Direct child frame whose iframe element carries `name` (name or id). */
  #findNamedFrame(name: string): { owner: NodeId; frame: FrameChild } | undefined {
    const dom = this.#host.navigationDocument?.dom ?? this.#page?.dom;
    for (const [nodeId_, child] of this.#frames) {
      const node = dom?.nodes.get(nodeId_);
      if (
        node?.kind === "element" &&
        this.#frameConnected(nodeId_, dom) &&
        (child.windowName === name || node.tag !== "object" && node.attrs?.get("id") === name)
      ) {
        return { owner: nodeId_, frame: child };
      }
    }
    return undefined;
  }

  #openWindow(url: string, target: string, featuresRaw: string): unknown {
    const feats = parseWindowFeatures(featuresRaw);
    const t = target === "" ? "_blank" : target.toLowerCase();
    const named = t === "_self" || t === "_parent" || t === "_top" || t === "_blank" || feats.noopener
      ? undefined
      : this.#findNamedFrame(target);
    if (t === "_blank" || (named === undefined && !["_self", "_parent", "_top"].includes(t))) {
      // A NEW top-level traversable — the shell hook creates it. Features
      // travel so `noreferrer`/`popup` survive to the new tab's navigation;
      // an unknown NAME travels too (the spawned tab registers under it and
      // later opens with the same name reuse it — HTML §7.1.2.3).
      const policy = this.#host.documentCsp;
      if (policy?.allowsSandbox("allow-popups") === false) return null;
      const targetUrl = url === "" ? "about:blank" : url;
      const newWindow = this.#host.credentialless ? { ...feats, noopener: true } : feats;
      const created = policy?.sandboxTokens === undefined ? this.#deps.onOpenWindow?.(targetUrl, newWindow) ?? null : null;
      const name = t === "_blank" || newWindow.noopener || policy?.sandboxTokens !== undefined ? null : target;
      const reference = created === null && !newWindow.noopener ? this.#deps.openWindowReference?.(name, () => this.messageOrigin) : undefined;
      if (created === null) {
        this.#host.openAuxiliary(name === null ? targetUrl : url, {
          ...(feats.noreferrer ? { referrerPolicy: "no-referrer" } : {}),
          popup: feats.popup,
          ...(feats.width !== undefined ? { width: feats.width } : {}),
          ...(feats.height !== undefined ? { height: feats.height } : {}),
          name,
          scriptOpened: true,
          noopener: newWindow.noopener,
          ...(reference === undefined ? {} : { windowReferenceId: reference.id }),
        });
      }
      return newWindow.noopener ? null : (created?.proxyFor(this) ?? reference?.proxy ?? null);
    }
    const dest: FrameChild =
      t === "_self"
        ? this
        : t === "_parent"
          ? (this.#deps.parent ?? this)
          : t === "_top"
            ? this.#root
            : named!.frame;
    const ancestor = t === "_parent" ? "parent" : t === "_top" ? "top" : undefined;
    if (ancestor !== undefined && dest instanceof BrowsingContext && !this.#canNavigateAncestor(dest, ancestor)) return null;
    // Route through the destination's intent queue — same serialization as
    // location.assign, so an open() during a load can't interleave mid-nav.
    if (url !== "" && dest instanceof IsolatedFrame) {
      const previousDocument = dest.historyStep?.snapshot.entry.docKey;
      void dest.navigate(url, {
        ...this.#host.navigationInit(feats.noreferrer ? { referrerPolicy: "no-referrer" } : {}),
        initiator: this.#host.currentUrl,
      }).then(() => {
        if (named !== undefined && this.#frames.get(named.owner) === dest &&
            dest.historyStep?.snapshot.entry.docKey !== previousDocument && this.#frameConnected(named.owner)) {
          this.#page?.runtime?.dispatchElementEvent?.(named.owner, "load");
        }
      }).catch(() => {});
    } else if (url !== "" && dest instanceof BrowsingContext) {
      dest.enqueueDocumentNavigation(url, this.#host.navigationInit({
        ...(feats.noreferrer ? { referrerPolicy: "no-referrer" } : {}),
      }), ancestor);
      if (ancestor === undefined && dest !== this) void dest.drainIntents().catch(() => {});
    }
    if (named !== undefined) return this.frameLookup(named.owner);
    return dest === this
      ? (this.#host.selfWindow ?? this.proxyFor(this))
      : dest.proxyFor(this);
  }

  get isTopLevel(): boolean {
    return this.#deps.parent === null;
  }

  #canNavigateAncestor(target: BrowsingContext, destination: "parent" | "top"): boolean {
    if (target === this) return true;
    if (destination === "top" || target.isTopLevel) return this.#host.allowsTopNavigation();
    return this.#host.documentCsp?.sandboxTokens === undefined;
  }

  protected enqueueDocumentNavigation(url: string, options: NavigationInit, _destination?: "parent" | "top"): void {
    this.#host.submit(url, options);
  }

  get deps(): BrowsingContextDeps {
    return this.#deps;
  }

  get page(): PageState | null {
    return this.#page;
  }

  get historyList(): SessionHistory {
    return this.#history;
  }

  get sessionHost(): SessionHost {
    return this.#host;
  }

  get frames(): ReadonlyMap<NodeId, FrameChild> {
    return this.#frames;
  }

  disconnectWebSocketsForHistory(): void {
    this.#page?.runtime?.disconnectWebSocketsForHistory?.();
    for (const child of this.#frames.values()) child.disconnectWebSocketsForHistory();
  }

  async flushSessionStorage(flushOwn = true): Promise<void> {
    await Promise.all([
      ...(flushOwn ? [this.#deps.sessionStores.flush(), this.#deps.localRegistry.link?.flush?.()] : []),
      ...[...this.#frames.values()].map(child => child instanceof BrowsingContext
        ? child.flushSessionStorage(false) : child.flushSessionStorage()),
    ]);
  }

  /**
   * Teardown: dispose remote children (terminates their workers) and recurse
   * into in-process children. In-process contexts hold no OS resources of
   * their own; the recursion exists so nested OOPIFs are reached.
   */
  dispose(): void {
    this.#lifetime.abort();
    setPageImageRequestsActive(this.#page, false);
    delete this.#host.publishWindow;
    this.#publishedDocument?.dispose();
    if (this.#publishedDocument !== undefined) {
      const staged = this.#documentFrames.get(this.#publishedDocument.document);
      if (staged !== undefined) this.#discardInitialFrames(staged);
    }
    this.#publishedDocument = undefined;
    this.#discardInitialFrames(this.#frames);
    for (const child of this.#frames.values()) child.dispose();
    this.#frames.clear();
    this.#frameWindows.get(this.#frames)?.clear();
    // RFC 0032: the document's dedicated workers die with the context —
    // a disposed page must not leave worker_threads running.
    this.#page?.runtime?.disposeWorkers?.();
    this.#page?.runtime?.linkedStylesheets?.dispose();
    // RFC 0035: media playback timers die too — a playing <video> must not
    // outlive its browsing context.
    this.#page?.media?.dispose();
    if (this.#page?.runtime !== undefined) this.#page.runtime.canvasImageBox.current = undefined;
    this.#history.clearRetained();
    this.#ownedCredentiallessPartition?.dispose();
    this.#ownedCredentiallessPartition = undefined;
    this.#stagedCredentiallessPartition?.partition.dispose();
    this.#stagedCredentiallessPartition = undefined;
    for (const key of this.#parkedFrames.keys()) this.#discardParkedFrames(key);
    this.#page = null;
    this.#frameImages.clear();
    this.#embeddedImages.clear();
    this.#frameSignatures.clear();
    this.#host.selfWindow = null;
    this.#host.commit(this.#host.currentUrl, null, null);
    this.#host.drainIntents();
  }

  get url(): string {
    return this.#history.current?.url ?? this.#page?.url ?? "about:blank";
  }

  get windowName(): string {
    return this.#host.windowName ?? "";
  }

  get title(): string {
    return this.#page?.title ?? "";
  }

  get viewport(): EngineViewport {
    return this.#frameViewportOverride ?? this.#deps.viewportFor();
  }

  canGoBack(): boolean {
    // The root answers for the whole traversable — a child iframe's newest
    // navigation is itself a "backable" step in the joint log.
    if (this === this.#historyRoot) return this.#jointCursor > 0;
    return this.#history.canGoBack();
  }

  canGoForward(): boolean {
    if (this === this.#historyRoot) {
      return this.#jointCursor >= 0 && this.#jointCursor < this.#jointLog.length - 1;
    }
    return this.#history.canGoForward();
  }

  /**
   * Swap the live page after a host-side repaint/edit (scroll, text commit) —
   * no history write, no lifecycle events; the document identity is unchanged.
   */
  setRenderedPage(page: PageState): void {
    this.#page = page;
  }

  get focusedFrame(): FrameChild | undefined {
    const focused = this.#page?.runtime?.ui?.focusedId();
    return focused == null ? undefined : this.#frames.get(focused);
  }

  async keyAtFocus(input: ContextKeyInput, phase: "down" | "up"): Promise<string | null> {
    const initial = this.#page;
    if (initial === null) return null;
    const target = initial.runtime?.ui?.focusedId() ?? null;
    const child = target === null ? undefined : this.#frames.get(target);
    let scrollKey: string | null = null;
    if (child !== undefined && target !== null) {
      scrollKey = await this.#dispatchFrameInput(target, child, () => child.keyAtFocus(input, phase));
      if (scrollKey === null) return null;
    }
    const page = this.#page;
    if (page === null || page.dom !== initial.dom) return null;
    await this.#applyContextInput(page, (ui) => {
      if (scrollKey !== null && target !== null) {
        if (ui.scrollKey(target, scrollKey)) scrollKey = null;
      } else {
        ui.key(input, phase, (key) => { scrollKey = key; });
      }
    });
    return this.#page?.dom === page.dom ? scrollKey : null;
  }

  async wheelAt(
    input: WheelInput,
    applyInput?: (invoke: (ui: NonNullable<PageRuntime["ui"]>) => void) => Promise<unknown>,
  ): Promise<WheelRemainder> {
    const initial = this.#page;
    if (initial === null) return null;
    const { x, y, modifiers } = input;
    const hit = hitTestPage(initial, x, y, false, true);
    const child = hit?.contentPoint === undefined ? undefined : this.#frames.get(hit.node);
    let delta: WheelRemainder = [input.dx, input.dy];
    if (child !== undefined && hit?.contentPoint !== undefined) {
      const childInput = { ...input, ...hit.contentPoint };
      delta = await this.#dispatchFrameInput(hit.node, child, () => child.wheelAt(childInput));
      if (delta === null) return null;
    }
    const page = this.#page;
    if (page === null || page.dom !== initial.dom) return null;
    const [dx, dy] = delta;
    const invoke = (ui: NonNullable<PageRuntime["ui"]>): void => {
      delta = ui.wheel(hit?.node ?? null, dx, dy, { clientX: Math.trunc(x), clientY: Math.trunc(y),
        ctrlKey: (modifiers & 1) !== 0, metaKey: (modifiers & 2) !== 0,
        shiftKey: (modifiers & 4) !== 0, altKey: (modifiers & 8) !== 0 }, page.fragmentTree, child === undefined);
    };
    if (applyInput !== undefined) await applyInput(invoke);
    else await this.#applyContextInput(page, invoke);
    return this.#page?.dom === page.dom ? delta : null;
  }

  async #dispatchFrameInput<T>(owner: NodeId, child: FrameChild, dispatch: () => Promise<T>): Promise<T | null> {
    const document = this.#page?.dom;
    const stillAttached = (): boolean => this.#page?.dom === document && this.#frames.get(owner) === child;
    const frame = (): PageFrame | Uint8Array | undefined => child instanceof BrowsingContext ? child.#page?.frame : child.framePngBytes;
    const previous = frame();
    const result = await dispatch();
    if (!stillAttached()) return null;
    if (previous !== frame()) await this.#updateChildBitmaps();
    return stillAttached() ? result : null;
  }

  async #applyContextInput(page: PageState, invoke: (ui: NonNullable<PageRuntime["ui"]>) => void): Promise<void> {
    const runtime = page.runtime;
    const ui = runtime?.ui;
    if (runtime === undefined || ui === undefined) return;
    invoke(ui);
    await runtime.flushInput?.();
    await this.drainIntents();
    const scroll = runtime.scrollState?.();
    if (this.#page === page && (
      page.layoutMutationCount !== runtime.mutations() || page.paintedUiState !== page.dom.uiState ||
      page.pumpPaintPending === true || (scroll?.revision ?? 0) !== (page.scrollRevision ?? 0)
    )) {
      const rendered = await repaintPage(page, this.viewport, page.focus, scroll?.y ?? page.scrollY,
        { deferImageReplacement: true });
      if (this.#page === page) this.#page = rendered;
    }
  }

  async relayout(): Promise<PageFrame | null> {
    const page = this.#page;
    if (page === null) return null;
    const viewport = this.viewport;
    this.#page = await repaintPage(page, viewport, page.focus, page.runtime?.scrollState?.().y ?? page.scrollY);
    if (page.viewport.width !== viewport.width || page.viewport.height !== viewport.height) {
      this.#page.runtime?.fireEvent?.("resize");
    }
    if (this.#frames.size > 0 && await this.#syncChildViewports()) await this.#updateChildBitmaps();
    return this.#page?.frame ?? null;
  }

  async applyFrameViewport(viewport: EngineViewport): Promise<boolean> {
    const page = this.#page;
    if (!viewportChanged(this.viewport, viewport) && (page === null || !viewportChanged(page.viewport, viewport))) return false;
    this.#frameViewportOverride = viewport;
    return (await this.relayout()) !== null;
  }

  /**
   * Adopt a page loaded by an external path (host HTML upload) — pushes a
   * history entry, commits the host, fires pageshow, installs frame globals.
   */
  async loadUploadedDocument(html: string, url: string): Promise<PageFrame> {
    const page = await this.#renderUploadedDocument(html, url);
    this.#adoptPage(page, true, this.#history.current?.documentKey);
    this.#uploadedDocuments.set(this.#history.current!.documentKey, html);
    return page.frame;
  }

  #renderUploadedDocument(html: string, url: string, historyRestore?: HistoryRestoreState): Promise<PageState> {
    return loadHtmlDocument(html, url, this.viewport, {
      keepAlive: true,
      nativeSurface: this.#deps.nativeSurface === true,
      initiallyHidden: this.#hidden,
      sessionHost: this.#host,
      ...(historyRestore !== undefined ? { historyRestore } : {}),
      storage: {
        localStorage: this.#deps.localRegistry.forOrigin(url),
        sessionStorage: this.#deps.sessionStores.forOrigin(url),
      },
      frameLookup: this.frameLookup,
    });
  }

  /** Drain queued guest navigation intents (public wrapper for the shell). */
  async drainIntents(): Promise<PageFrame | null> {
    if (this.#page === null) return null;
    return this.#drainNavigationIntents(this.#page.frame);
  }

  get sessionStorage() {
    const partition = this.#page?.credentialless === true ? this.#topDocumentPartition() : undefined;
    return (partition?.sessionStorage ?? this.#deps.sessionStores).forOrigin(this.url);
  }

  #topDocumentPartition(): CredentiallessPartition {
    if (this.#deps.topDocumentPartition !== undefined) return this.#deps.topDocumentPartition;
    if (this.#deps.parent !== null) return this.#deps.parent.#topDocumentPartition();
    const staged = this.#publishedDocument?.document;
    if (staged !== undefined && staged !== this.#page?.runtime?.navigationDocument) {
      if (this.#stagedCredentiallessPartition?.document !== staged) {
        this.#stagedCredentiallessPartition?.partition.dispose();
        this.#stagedCredentiallessPartition = { document: staged, partition: new CredentiallessPartition(this.#network) };
      }
      return this.#stagedCredentiallessPartition.partition;
    }
    if (this.#ownedCredentiallessPartition === undefined) {
      this.#ownedCredentiallessPartition = new CredentiallessPartition(this.#network);
      this.#ownedCredentiallessPartition.network.cache.setBackground(this.#background);
      this.#credentiallessPartitionDocumentKey = this.#history.current?.documentKey;
    }
    return this.#ownedCredentiallessPartition;
  }

  #releaseCredentiallessPartition(): void {
    const partition = this.#ownedCredentiallessPartition;
    const key = this.#credentiallessPartitionDocumentKey;
    this.#ownedCredentiallessPartition = undefined;
    this.#credentiallessPartitionDocumentKey = undefined;
    if (partition !== undefined && (key === undefined || !this.#history.hasRetainedPage(key))) {
      for (const frame of this.#frames.values()) frame.dispose();
      partition.dispose();
    }
  }

  #frameIsCredentialless(attrs: ReadonlyMap<string, string> | undefined): boolean {
    const own = this.#publishedDocument === undefined ? this.#page?.credentialless : this.#host.credentialless;
    return own === true || attrs?.has("credentialless") === true;
  }

  /** The sandbox globals object of the live runtime (proxy injection). */
  get globals(): Record<string, unknown> | null {
    return this.#publishedDocument?.globals ?? this.#page?.runtime?.globals ?? null;
  }

  /**
   * The window proxy `source` sees for THIS context — postMessage is bound to
   * `source` so `event.source` identifies the actual caller (HTML §9.4.3):
   * `iframe.contentWindow` in a parent ⇒ proxy bound to the parent;
   * `window.parent` in a child ⇒ the parent's proxy bound to the child.
   */
  proxyFor(source: FrameChild): Record<string, unknown> {
    const cached = this.#proxyCache.get(source);
    if (cached !== undefined) return cached;
    const bindings: Record<string, unknown> = {
      postMessage: (data: unknown, targetOrigin?: unknown, transfer?: unknown) => {
        this.deliverMessage(data, targetOrigin, source, undefined, transfer);
      },
      closed: false,
    };
    // `proxy.document` — same-origin only (HTML §7.4.3.1 cross-origin objects
    // expose nothing but location/postMessage). The child's sandbox document
    // wrapper is a plain JS object — it crosses VM contexts safely since the
    // realm boundary here is lexical, not process isolation.
    Object.defineProperty(bindings, "document", {
      enumerable: true,
      get: () => {
        if (!this.#canAccessDocument(source)) throw new DOMException("Blocked cross-origin access to a document", "SecurityError");
        return this.documentFor(source);
      },
    });
    const proxy = this.#windowProxy(bindings, () => this, source);
    // WindowProxy identity is stable per caller (spec observable via ===).
    this.#proxyCache.set(source, proxy);
    return proxy;
  }

  #proxyCache = new WeakMap<FrameChild, Record<string, unknown>>();

  #windowProxy(bindings: Record<string, unknown>, active: () => FrameChild | undefined, source: FrameChild): Record<string, unknown> {
    const prototype = {
      __defineGetter__(key: PropertyKey, getter: () => unknown): void {
        Object.defineProperty(this, key, { configurable: true, enumerable: true, get: getter });
      },
    };
    Object.setPrototypeOf(prototype, null);
    Object.setPrototypeOf(bindings, prototype);
    type WindowCallable = (...args: unknown[]) => unknown;
    const projectedFunctions = new WeakMap<NavigationDocument, WeakMap<WindowCallable, WindowCallable>>();
    const canRead = (target: FrameChild | undefined): target is BrowsingContext =>
      target instanceof BrowsingContext && target.#canAccessDocument(source);
    const navigationObject = (name: "location" | "history") => {
      const getObject = (): object | undefined => {
        const target = active();
        if (!canRead(target)) throw new DOMException(`Blocked cross-origin access to ${name}`, "SecurityError");
        const value = target.globals?.[name];
        return typeof value === "object" && value !== null ? value : undefined;
      };
      return new Proxy(Object.create(null) as object, {
        get: (_receiver, key) => {
          const object = getObject();
          const value: unknown = object !== undefined && Object.hasOwn(object, key) ? Reflect.get(object, key) : undefined;
          if (typeof value !== "function") return value;
          return (...args: unknown[]) => {
            const current = getObject();
            const method: unknown = current !== undefined && Object.hasOwn(current, key) ? Reflect.get(current, key) : undefined;
            return typeof method === "function" ? (method as (...values: unknown[]) => unknown).apply(current, args) : undefined;
          };
        },
        set: (_receiver, key, value) => {
          const object = getObject();
          return object !== undefined && Object.hasOwn(object, key) && Reflect.set(object, key, value);
        },
      });
    };
    let location: object | undefined;
    let history: object | undefined;
    Object.defineProperties(bindings, {
      location: { enumerable: true, get: () => {
        const target = active();
        return canRead(target) && target.globals?.["location"] !== undefined
          ? location ??= navigationObject("location") : { href: target?.url ?? "about:blank" };
      } },
      history: { get: () => {
        const target = active();
        if (target === undefined) return undefined;
        if (!canRead(target)) throw new DOMException("Blocked cross-origin access to history", "SecurityError");
        return target.globals?.["history"] === undefined ? undefined : history ??= navigationObject("history");
      } },
    });
    for (const name of ["scrollX", "scrollY", "pageXOffset", "pageYOffset"]) {
      Object.defineProperty(bindings, name, { get: () => {
        const target = active();
        if (target === undefined) return undefined;
        if (!canRead(target)) throw new DOMException(`Blocked cross-origin access to ${name}`, "SecurityError");
        const page = target.#page;
        const offset = page?.runtime?.scrollState?.();
        return name === "scrollX" || name === "pageXOffset" ? offset?.x ?? page?.scrollX ?? 0 : offset?.y ?? page?.scrollY ?? 0;
      } });
    }
    const eventMethods = ["addEventListener", "removeEventListener", "dispatchEvent"] as const;
    let retainedEventMethods: Map<string, WindowCallable> | undefined;
    for (const name of ["getComputedStyle", ...eventMethods, "scroll", "scrollTo", "scrollBy"]) {
      const read = (): ((...args: unknown[]) => unknown) | undefined => {
        const target = active();
        if (target === undefined) return retainedEventMethods?.get(name);
        if (!(target instanceof BrowsingContext) || !target.#canAccessDocument(source)) {
          retainedEventMethods = undefined;
          throw new DOMException(`Blocked cross-origin access to ${name}`, "SecurityError");
        }
        const globals = target.globals;
        if (eventMethods.some(method => method === name) && globals !== null) {
          retainedEventMethods = new Map(eventMethods.flatMap(method => typeof globals[method] === "function"
            ? [[method, globals[method] as WindowCallable] as const] : []));
        }
        const method = globals?.[name];
        return typeof method === "function" ? method as (...args: unknown[]) => unknown : undefined;
      };
      const bridge = (...args: unknown[]): unknown => read()?.(...args);
      Object.defineProperty(bindings, name, { get: () => read() === undefined ? undefined : bridge });
    }
    return new Proxy(bindings, {
      get: (receiver, key, proxy: object): unknown => {
        if (Reflect.has(receiver, key)) return Reflect.get(receiver, key, proxy) as unknown;
        if (key === "self" || key === "window" || key === "frames") return proxy;
        if (key === "parent" || key === "top" || key === "opener") return undefined;
        const target = active();
        if (target === undefined) return undefined;
        const index = windowIndex(key);
        if ((key === "length" || index !== undefined) && target instanceof BrowsingContext) {
          const document = target.#host.navigationDocument;
          const owners = document === null ? undefined : target.#windowFrameIndices.get(document)?.owners;
          if (index === undefined) return owners?.length ?? 0;
          const owner = owners?.[index];
          return owner === undefined ? undefined : target.frameLookup(owner, document, source) ?? undefined;
        }
        if (!canRead(target)) {
          if (typeof key === "symbol" || key === "then" || key === "close" || key === "focus" || key === "blur" || key === "length") return undefined;
          throw new DOMException(`Blocked cross-origin access to ${key}`, "SecurityError");
        }
        if (key === "frameElement") return target.#frameOwnerElement(source);
        if (key === "innerWidth" || key === "innerHeight") {
          const parent = target.#deps.parent;
          const owner = target.#deps.ownerElement;
          if (parent !== null && owner !== undefined && parent.#frames.get(owner) === target &&
              embeddedResourceElement(parent.#page?.dom.nodes.get(owner)) !== undefined) {
            const viewport = parent.#embeddedViewport(owner);
            return key === "innerWidth" ? viewport.width : viewport.height;
          }
        }
        const window = target.#publishedDocument?.window ?? target.#page?.runtime?.window;
        if (window === undefined || !Object.hasOwn(window, key)) return undefined;
        const document = target.#host.navigationDocument;
        const value: unknown = runInDocument(document ?? undefined, () => Reflect.get(window, key) as unknown);
        const globals = target.globals;
        if (value === window || value === globals) return proxy;
        if (typeof value !== "function" || document === null) return value;
        const callable = value as WindowCallable;
        let projections = projectedFunctions.get(document);
        if (projections === undefined) {
          projections = new WeakMap();
          projectedFunctions.set(document, projections);
        }
        let projected = projections.get(callable);
        if (projected === undefined) {
          projected = new Proxy(callable, {
            apply(method, receiver: unknown, args: unknown[]) {
              const result = runInDocument(document, () => Reflect.apply(method, receiver === proxy ? window : receiver, args));
              return result === window || result === globals ? proxy : result;
            },
            construct(method, args: unknown[], newTarget) {
              return runInDocument(document, () => Reflect.construct(method, args, newTarget === projected ? method : newTarget) as object);
            },
          });
          projections.set(callable, projected);
        }
        return projected;
      },
      set: (receiver, key, value, proxy: object): boolean => {
        if (key !== "name" && Reflect.has(receiver, key)) return Reflect.set(receiver, key, value, proxy);
        const target = active();
        if (target === undefined) return false;
        if (!canRead(target)) throw new DOMException(`Blocked cross-origin access to ${String(key)}`, "SecurityError");
        const window = target.#publishedDocument?.window ?? target.#page?.runtime?.window;
        return window !== undefined && runInDocument(target.#host.navigationDocument ?? undefined, () => Reflect.set(window, key, value));
      },
    });
  }
  /**
   * Effective origin for same-origin checks (RFC 0013 cross-context DOM):
   * `about:blank`/`srcdoc` documents inherit the embedder's origin; a
   * sandboxed context without `allow-same-origin` gets a fresh opaque key
   * per load, which never equals any other context's.
   */
  #origin: string | null = null;

  #originFor(url: string, csp: CspContext | null | undefined): string | null {
    if (csp?.allowsSandbox("allow-same-origin") === false) return `opaque:${opaqueSeq++}`;
    const parent = this.#deps.parent;
    return inheritsEmbedderOrigin(url) && parent !== null ? parent.#activeOrigin() : localStorageOrigin(url);
  }

  #activeOrigin(): string | null {
    return this.#publishedDocument === undefined ? this.#origin : this.#publishedDocument.origin;
  }

  get serializedOrigin(): string {
    const origin = this.#activeOrigin();
    return origin?.startsWith("opaque:") === true ? "null" : safeOrigin(origin ?? this.url);
  }

  get messageOrigin(): string {
    if (this.#host.documentCsp?.allowsSandbox("allow-same-origin") === false) return "null";
    return inheritsEmbedderOrigin(this.#host.currentUrl) && this.#deps.parent !== null
      ? this.#deps.parent.serializedOrigin : safeOrigin(this.#host.currentUrl);
  }
  /**
   * The committed document's Referrer-Policy (response header, else
   * `<meta name=referrer>`) — the default for every navigation/subresource
   * this document initiates; element-level `referrerpolicy` attrs override.
   */
  #docPolicy: string | undefined;

  /** The context owning iframe element `nodeId` in the current page. */
  frameFor(nodeId: NodeId): FrameChild | undefined {
    return this.#frames.get(nodeId);
  }

  /** RFC 0030: uniform bitmap accessor across in-process and remote frames. */
  get framePngBytes(): Uint8Array | undefined {
    return this.#page?.pngBytes;
  }

  /**
   * `requester` asking for THIS context's document (contentDocument /
   * proxy.document): same-origin ⇒ the child's live document wrapper —
   * a plain JS object that crosses the VM boundary safely; a same-origin
   * SCRIPTLESS child has no wrapper, so we answer a read-only facade over
   * its committed DomTree instead (frame-dom-facade.ts); cross-origin ⇒
   * null (cross-origin objects expose no document per spec).
   */
  #canAccessDocument(requester: FrameChild): boolean {
    const origin = this.#activeOrigin();
    return requester instanceof BrowsingContext && origin !== null && origin === requester.#activeOrigin();
  }

  documentFor(requester: FrameChild): unknown {
    if (!this.#canAccessDocument(requester)) return null;
    const globals = this.globals;
    if (globals !== null) return globals["document"] ?? null;
    const page = this.#page;
    return page === null ? null : domFacadeDocument(page.dom, this.url, page.title);
  }

  /**
   * Install this context's frame-tree globals into its live sandbox:
   * `parent`/`top`/`frameElement`/`frames`/`length`/`postMessage`.
   */
  #installFrameGlobals(): void {
    const globals = this.globals;
    if (globals === null) return;
    const deps = this.#deps;
    globals["parent"] =
      deps.parent !== null ? deps.parent.proxyFor(this) : (globals["window"] ?? globals);
    globals["top"] =
      this.#root === this ? (globals["window"] ?? globals) : this.#root.proxyFor(this);
    this.#refreshWindowFrameIndices(this.#host.navigationDocument);
  }

  #frameOwnerElement(requester: FrameChild): object | null {
    const { parent, ownerElement } = this.#deps;
    if (parent === null || ownerElement === undefined || !parent.#canAccessDocument(requester)) return null;
    const document = parent.#host.navigationDocument;
    if (document === null || !parent.#frameConnected(ownerElement, document.dom)) return null;
    const frames = parent.#documentFrames.get(document);
    if (frames === undefined || frames.get(ownerElement) !== this &&
        parent.#initialFrames.get(frames)?.get(ownerElement)?.context !== this) return null;
    return parent.#windowFrameIndices.get(document)?.elementFor(ownerElement) ?? null;
  }

  #walkWindowOwners(dom: DomTree, roots: readonly NodeId[], visit: (owner: NodeId) => void): void {
    const stack = [...roots].reverse();
    while (stack.length > 0) {
      const node = dom.nodes.get(stack.pop()!);
      if (node === undefined) continue;
      if (this.#ownsEmbeddedResource(node)) visit(node.id);
      if (node.tag === "template" || node.tag === "iframe" || node.tag === "embed") continue;
      for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]!);
    }
  }

  #installWindowFrameIndices(document: NavigationDocument, window: object, globals: Record<string, unknown>,
    elementFor: (id: NodeId) => object | null): void {
    const indices: WindowFrameIndices = { globals, elementFor, candidates: new Set(), getters: [], owners: [] };
    this.#windowFrameIndices.set(document, indices);
    const add = (owner: NodeId): void => { indices.candidates.add(owner); };
    this.#walkWindowOwners(document.dom, [document.dom.root], add);
    Object.defineProperty(globals, "frames", {
      configurable: true,
      enumerable: true,
      get: () => window,
      set: (value: unknown) => Object.defineProperty(globals, "frames", { value, configurable: true, enumerable: true, writable: true }),
    });
    Object.defineProperty(globals, "length", {
      configurable: true,
      enumerable: true,
      get: () => indices.owners.length,
      set: (value: unknown) => Object.defineProperty(globals, "length", { value, configurable: true, enumerable: true, writable: true }),
    });
    Object.defineProperty(globals, "frameElement", {
      configurable: true,
      enumerable: true,
      get: () => this.#frameOwnerElement(this),
    });
    document.onMutation(mutation => {
      if (mutation.kind !== "childList") return;
      let changed = false;
      this.#walkWindowOwners(document.dom, mutation.removedNodes, owner => {
        if (indices.candidates.delete(owner)) changed = true;
      });
      this.#walkWindowOwners(document.dom, mutation.addedNodes, owner => {
        if (indices.candidates.has(owner)) return;
        add(owner);
        changed = true;
      });
      if (changed) this.#refreshWindowFrameIndices(document);
    }, { ignoreClass: true });
    this.#refreshWindowFrameIndices(document);
  }

  #refreshWindowFrameIndices(document: NavigationDocument | null): void {
    if (document === null) return;
    const indices = this.#windowFrameIndices.get(document);
    if (indices === undefined) return;
    const frames = this.#documentFrames.get(document);
    indices.owners = [...indices.candidates].filter(owner =>
      this.#frameConnected(owner, document.dom, true) && (frames?.has(owner) === true ||
        document.dom.nodes.get(owner)?.tag === "iframe" && this.#deps.depth < MAX_FRAME_DEPTH));
    for (let index = indices.getters.length; index < indices.owners.length; index++) {
      const get = () => {
        const owner = indices.owners[index];
        return owner === undefined ? undefined : this.frameLookup(owner, document) ?? undefined;
      };
      indices.getters.push(get);
      if (Object.getOwnPropertyDescriptor(indices.globals, index)?.configurable !== false) {
        Object.defineProperty(indices.globals, index, { configurable: true, enumerable: true, get });
      }
    }
    while (indices.getters.length > indices.owners.length) {
      const get = indices.getters.pop();
      const key = String(indices.getters.length);
      if (Object.getOwnPropertyDescriptor(indices.globals, key)?.get === get) Reflect.deleteProperty(indices.globals, key);
    }
  }

  deliverMessage(
    data: unknown,
    targetOrigin: unknown,
    source: FrameChild,
    sourceOrigin?: string,
    transfer?: unknown,
  ): void {
    this.deliverPreparedMessage(prepareWindowMessage(data, targetOrigin, transfer), source, sourceOrigin);
  }

  deliverPreparedMessage(
    message: WindowMessage,
    source: FrameChild,
    sourceOrigin?: string,
  ): void {
    const origin = sourceOrigin ?? (source instanceof BrowsingContext ? source.messageOrigin : safeOrigin(source.url));
    const document = this.#publishedDocument?.document ?? this.#page?.runtime?.navigationDocument ?? null;
    const frames = document === null ? this.#frames : this.#documentFrames.get(document) ?? this.#frames;
    const owner = source instanceof BrowsingContext && source.#deps.parent === this
      ? source.#deps.ownerElement
      : [...frames].find(([, frame]) => frame === source)?.[0];
    const direct = owner !== undefined && (frames.get(owner) === source || this.#initialFrames.get(frames)?.get(owner)?.context === source)
      ? this.frameLookup(owner, document) : null;
    const proxy = direct ?? this.#nestedMessageSource(source);
    this.#queueWindowMessage(message, origin, () => proxy ?? source.proxyFor(this));
  }

  #nestedMessageSource(source: FrameChild): Record<string, unknown> | null {
    if (!(source instanceof BrowsingContext)) return null;
    const { parent, ownerElement } = source.#deps;
    if (parent === null || ownerElement === undefined) return null;
    const document = parent.#host.navigationDocument;
    if (document === null) return null;
    const frames = parent.#documentFrames.get(document);
    if (frames === undefined || frames.get(ownerElement) !== source &&
        parent.#initialFrames.get(frames)?.get(ownerElement)?.context !== source) return null;
    return parent.frameLookup(ownerElement, document, this);
  }

  #queueWindowMessage(message: WindowMessage, origin: string, source: () => unknown): void {
    const { packet, targetOrigin } = message;
    const globals = this.globals;
    const dispatch = globals?.["dispatchEvent"];
    if (globals === null || typeof dispatch !== "function") {
      disposeMessage(packet);
      return;
    }
    scheduleWindowMessage(globals, () => {
      const actual = this.serializedOrigin;
      if (this.globals !== globals || (targetOrigin !== "*" &&
        (actual === "null" || (targetOrigin === "/" ? origin !== actual : targetOrigin !== actual)))) {
        disposeMessage(packet);
        return;
      }
      (dispatch as (event: MessageEvent) => unknown)(new MessageEvent("message", { ...receiveWindowMessage(packet, globals), origin, source: source() }));
    });
  }

  async navigate(
    target: string,
    options: Omit<NavigationInit, "download"> & {
      push?: boolean;
      keepAlive?: boolean;
      replaceLoadingDocument?: boolean;
      /** `a[download]` filename hint — non-null routes to the download path. */
      download?: string | null;
      /** RFC 0031: embedder COEP when this is a remote-frame navigation. */
      initiatorCoep?: import("@browser-engine/guest").Coep;
      initiatorCoepReportOnly?: ReportOnlyPolicy<Coep>;
      navigationResponse?: NetworkResponse;
      srcdocHtml?: string;
    } = {},
  ): Promise<PageFrame> {
    const currentUrl = this.#history.current?.url ?? this.#page?.url ?? "about:blank";
    const resolved = resolveNavigationTarget(target, currentUrl);
    // a[download]: same-origin resource saves instead of navigating (HTML
    // §4.6.3 — the attribute is honored for same-origin/blob/data only).
    if (options.download !== undefined && options.download !== null) {
      let sameOrigin = false;
      try {
        sameOrigin = new URL(resolved).origin === new URL(currentUrl).origin;
      } catch {
        // unparseable ⇒ not same-origin ⇒ falls through to a normal nav
      }
      if (sameOrigin) {
        await this.#performDownload(resolved, options.download, options.initiator ?? currentUrl, options);
        return this.#page!.frame;
      }
    }
    if (
      this.#page !== null &&
      options.srcdocHtml === undefined &&
      (options.method ?? "GET").toUpperCase() === "GET" &&
      sameDocumentUrl(resolved, currentUrl) &&
      fragmentOf(resolved) !== null
    ) {
      return this.#fragmentNavigate(resolved, options.push ?? true);
    }
    const push = (options.push ?? true) &&
      !(options.replaceLoadingDocument === true && this.#committedNavigation !== undefined);
    const page = await this.#prepareNavigation(async (navigationSignal, documentLoadSignal, commit) => {
      if (!this.confirmCrossDocumentLeave()) return null;
      let outgoingKey: number | undefined;
      const loaded = await this.#loadDocument(resolved, options.initiator ?? currentUrl, {
        ...options,
        push,
        navigationSignal,
        documentLoadSignal,
        onBeforeDocumentCommit: async (document) => {
          await commit();
          outgoingKey = this.#history.current?.documentKey;
          if (this.#stagedDocumentHistory === undefined) {
            if (this.#page) this.#history.recordScroll(this.#page.scrollY);
            this.#stashOutgoing(push);
          }
          await this.#stageDocumentHistory(document, push);
        },
      });
      if (loaded !== null) {
        this.#adoptPage(loaded, push, outgoingKey);
        try {
          if (!documentLoadSignal.aborted) await this.#loadChildren(documentLoadSignal);
        } finally {
          const document = loaded.runtime?.navigationDocument;
          if (documentLoadSignal.aborted && document !== undefined) this.#interruptedDocuments.add(document);
        }
        documentLoadSignal.throwIfAborted();
      }
      return loaded;
    });
    if (page === null) {
      // A Content-Disposition: attachment response consumes the navigation —
      // the current document stays (spec: no commit).
      if (this.#page === null) await this.#committedNavigation?.settled;
      return this.#page!.frame;
    }
    return this.#drainNavigationIntents(this.#page!.frame);
  }

  async #stageDocumentHistory(commit: DocumentCommit, push: boolean): Promise<void> {
    const current = this.#history.current;
    const entry = push || current === undefined ? this.#history.push(commit.url, "", 0, null, commit.srcdoc) :
      this.#history.replaceDocument(commit.url, "", commit.srcdoc);
    this.#stagedDocumentHistory = { commit, entry };
    if (push || current === undefined) this.#recordJoint(entry);
    else this.#refreshJointEntry(entry);
    this.#broadcastHistoryLength();
    const position = await this.#historyRoot.#deps.frameHistory?.syncPosition?.();
    if (position !== undefined) this.setExternalHistoryPosition(position);
  }

  cancelPendingNavigation(): void {
    const pending = this.#documentNavigation;
    if (pending !== undefined && pending !== this.#committedNavigation) pending.controller.abort(supersededNavigation());
  }

  async #prepareNavigation<T>(prepare: (signal: AbortSignal, loadSignal: AbortSignal, beforeCommit: () => Promise<void>) => Promise<T>): Promise<T> {
    const previous = this.#documentNavigation;
    this.cancelPendingNavigation();
    const controller = new AbortController();
    const loading = new AbortController();
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const navigation = { controller, loading, settled };
    this.#documentNavigation = navigation;
    const signal = AbortSignal.any([controller.signal, this.#lifetime.signal]);
    const loadSignal = AbortSignal.any([loading.signal, this.#lifetime.signal]);
    try {
      if (previous !== undefined && previous !== this.#committedNavigation) await previous.settled;
      signal.throwIfAborted();
      return await prepare(signal, loadSignal, async () => {
        signal.throwIfAborted();
        const committed = this.#committedNavigation;
        if (committed !== undefined && committed !== navigation) {
          committed.loading.abort(supersededNavigation());
          await committed.settled;
          signal.throwIfAborted();
        }
        this.#committedNavigation = navigation;
      });
    } finally {
      if (this.#documentNavigation === navigation) this.#documentNavigation = undefined;
      if (this.#committedNavigation === navigation) this.#committedNavigation = undefined;
      settle();
    }
  }

  /**
   * Commit a freshly loaded page: history entry, host commit, pageshow,
   * nested-iframe discovery + child loading, and the frame-aware repaint.
   */
  #adoptPage(page: PageState, push: boolean, outgoingKey: number | undefined, migratedFrom?: FrameChild): void {
    const candidate = this.#stagedDocumentHistory;
    const document = page.runtime?.navigationDocument;
    const staged = candidate !== undefined && (candidate.commit.document === document ||
      document === undefined && candidate.commit.url === page.url) ? candidate : undefined;
    const previousKey = staged === undefined ? this.#history.current?.documentKey : outgoingKey;
    if (this.#page !== page) this.#setDocumentImageRequestsActive(false);
    if (this.#page !== null && this.#page !== page &&
        (previousKey === undefined || !this.#history.hasRetainedPage(previousKey))) {
      this.#page.runtime?.disposeWorkers?.();
      this.#page.runtime?.linkedStylesheets?.dispose();
      this.#page.media?.dispose();
      this.#discardInitialFrames(this.#frames);
      for (const child of this.#frames.values()) child.dispose();
      this.#frames.clear();
      this.#frameWindows.get(this.#frames)?.clear();
    }
    this.#releaseCredentiallessPartition();
    this.#page = page;
    if (this.#background) setPageMemoryBudget(page, true);
    page.runtime?.setHidden?.(this.#hidden);
    if (this.#hidden) page.media?.setHiddenTrack(page.videoScene?.track);
    const parent = this.#deps.parent;
    if (parent !== null && document !== undefined) {
      const owner = this.#deps.ownerElement;
      if (owner !== undefined) {
        let lastPage: PageState | null = null;
        let lastRevision: number | undefined;
        document.setEmbeddingViewportReader(() => {
          const embedding = parent.#page;
          const current = this.#page;
          if (embedding === null || current?.runtime?.navigationDocument !== document ||
              parent.#frames.get(owner) !== this || !parent.#frameConnected(owner)) return;
          embedding.runtime?.navigationDocument.refreshEmbeddingViewport();
          const revision = embedding.runtime?.visualRevision?.();
          if (embedding === lastPage && revision === lastRevision) return;
          const { width, height } = parent.#embeddedViewport(owner);
          lastPage = embedding;
          lastRevision = revision;
          const media = document.mediaEnvironment;
          if (media?.widthPx === width && media.heightPx === height) return;
          current.runtime.updateViewport?.({ type: "screen", ...media, widthPx: width, heightPx: height },
            current.runtime.scrollState?.().y ?? current.scrollY);
        });
      }
    }
    const published = this.#publishedDocument;
    this.#origin = published !== undefined && published.document === document ? published.origin : this.#originFor(page.url, page.csp);
    this.#publishedDocument = undefined;
    this.#host.setDocumentCsp(page.csp ?? null, page.addressSpace);
    this.#host.setOpenerPolicy(page.coop ?? "unsafe-none", page.coopReportOnly);
    this.#host.credentialless = page.credentialless === true;
    this.#frames = document === undefined ? new Map<NodeId, FrameChild>() : this.#framesForDocument(document);
    this.#setDocumentImageRequestsActive(this.#frameImageRequestsActive);
    this.#frameImages = new Map();
    this.#embeddedImages = new Map();
    this.#frameSignatures = new Map();
    const current = this.#history.current;
    const state = current !== undefined && !sameDocumentUrl(current.url, page.url) ? null : undefined;
    const entry = push && staged === undefined
      ? this.#history.push(page.url, page.title, 0, null, page.srcdoc)
      : (this.#history.replaceCurrent(page.url, page.title, state), this.#history.current)!;
    if (staged !== undefined) this.#stagedDocumentHistory = undefined;
    const stagedPartition = this.#stagedCredentiallessPartition;
    this.#stagedCredentiallessPartition = undefined;
    if (stagedPartition !== undefined) {
      if (stagedPartition.document === document) {
        this.#ownedCredentiallessPartition = stagedPartition.partition;
        this.#ownedCredentiallessPartition.network.cache.setBackground(this.#background);
        this.#credentiallessPartitionDocumentKey = entry.documentKey;
      } else stagedPartition.partition.dispose();
    }
    if (push && this.#uploadedDocuments.size > 0) {
      const retained = new Set(this.#history.entries.map((item) => item.documentKey));
      for (const key of this.#uploadedDocuments.keys()) {
        if (!retained.has(key)) this.#uploadedDocuments.delete(key);
      }
    }
    if (migratedFrom !== undefined) {
      this.#recordMigratedEntry(entry, migratedFrom, push);
    } else if (push && staged === undefined) this.#recordJoint(entry);
    else this.#refreshJointEntry(entry);
    if (!push && outgoingKey !== undefined) this.#history.dropRetained(outgoingKey);
    this.#host.commit(entry.url, entry.state, page.runtime?.navigationDocument ?? null);
    const runtime = page.runtime;
    const owner = this.#deps.ownerElement;
    runtime?.navigationDocument.bindScrollIntoViewParent((request) => {
      if (parent === null || owner === undefined || this.#page?.runtime !== runtime ||
        parent.#frames.get(owner) !== this || !this.#canAccessDocument(parent)) return undefined;
      return parent.#page?.runtime?.navigationDocument.scrollEmbeddedTargetIntoView(owner, request);
    });
    this.#broadcastHistoryLength(); // JSH length is traversable-wide
    this.#installFrameGlobals();
    page.runtime?.fireEvent?.("pageshow", { persisted: false });
  }

  /** loadPage wired to this context's shared stack, storage, and host. */
  async #loadDocument(
    resolved: string,
    initiator: string,
    request: LoadNavigationOptions & {
      srcdocHtml?: string;
      srcdocHistory?: SrcdocHistory;
      navigationResponse?: NetworkResponse;
      navigationReferrer?: string;
      navigationSignal?: AbortSignal;
      documentLoadSignal?: AbortSignal;
      onBeforeDocumentCommit?: (commit: DocumentCommit) => void | Promise<void>;
      redirectLimit?: number;
      historyRestore?: HistoryRestoreState;
      credentiallessRestore?: boolean;
      /** RFC 0031: the embedder's COEP gates this child document fetch. */
      initiatorCoep?: import("@browser-engine/guest").Coep;
      initiatorCoepReportOnly?: ReportOnlyPolicy<Coep>;
    } = {},
  ): Promise<PageState | null> {
    const { navigationSignal = this.#lifetime.signal, documentLoadSignal = this.#lifetime.signal, onBeforeDocumentCommit, ...options } = request;
    navigationSignal.throwIfAborted();
    // `about:blank`/srcdoc inherit the EMBEDDER's origin (HTML §7.4.1):
    // the blank iframe in a page reads its parent's localStorage, and is
    // same-origin for contentDocument purposes.
    const srcdocHtml = options.srcdocHistory?.html ?? options.srcdocHtml;
    const srcdoc = srcdocHtml !== undefined;
    const embedded = resolved === "about:blank" || srcdoc;
    // RFC 0027 `frame-src`: the PARENT's CSP gates this context's navigation
    // URL (srcdoc/about:blank are embedder content, exempt). A refused child
    // renders as an empty frame — return null before any bytes move.
    const parent = this.#deps.parent;
    const owner = this.#deps.ownerElement;
    const parentPublished = parent === null ? undefined : parent.#publishedDocument;
    const creatorDocument = parentPublished?.document ?? parent?.page?.runtime?.navigationDocument;
    const requestUrl = options.srcdocHistory?.requestUrl ?? creatorDocument?.requestUrl ?? initiator;
    const parentDom = parentPublished?.document.dom ?? parent?.page?.dom;
    const parentCsp = parentPublished === undefined ? parent?.page?.csp : parent?.sessionHost.documentCsp;
    const ownerNode = owner === undefined ? undefined : parentDom?.nodes.get(owner);
    const embeddingDestination = embeddedResourceElement(ownerNode) ?? this.#deps.embeddingDestination;
    const embeddingPolicy = parentCsp ?? this.#deps.embeddingPolicy;
    if (parent !== null && !embedded) {
      if (embeddingPolicy?.check("frame", resolved).allowed === false ||
          embeddingDestination !== undefined && embeddingPolicy?.check("object", resolved).allowed === false) {
        return null;
      }
    }
    // RFC 0027 `frame-ancestors`: the CHILD's own policy vets its ancestors —
    // build the origin chain parent-first so the child's response policies
    // (headers/meta) can be checked inside boot.
    const ancestorOrigins = this.#deps.ancestorOriginsFor?.() ?? this.#ancestorOriginChain(parent);
    const addressSpace = options.initiatorAddressSpace ??
      (this.#page?.url === initiator ? this.#page.addressSpace : parent?.page?.addressSpace);
    // Referrer-Policy: the RESPONSE HEADER carries the document policy —
    // captured in onNavResponse below, preferred over <meta name=referrer>.
    // The element attribute overrides everything at the call site.
    let headerPolicy: string | undefined;
    const attrs = ownerNode?.attrs;
    const creatorCredentialless = parent !== null && parent.#frameIsCredentialless(undefined);
    const credentialless = creatorCredentialless ||
      (options.credentiallessRestore ?? this.#deps.credentiallessFor?.() ?? attrs?.has("credentialless") ?? false);
    const partition = credentialless ? this.#topDocumentPartition() : undefined;
    const storagePartition = embedded && parent !== null && !creatorCredentialless ? undefined : partition;
    const storageScope = embedded && creatorCredentialless ? "inline" : undefined;
    const storageForDocument = (url: string) => {
      const storageUrl = srcdoc ? requestUrl : embedded && initiator !== "about:blank" ? initiator : url;
      const areas = {
        localStorage: storagePartition?.localStorage.forOrigin(storageUrl, storageScope) ?? this.#deps.localRegistry.forOrigin(storageUrl),
        sessionStorage: (storagePartition?.sessionStorage ?? this.#deps.sessionStores).forOrigin(storageUrl, storageScope),
      };
      const local = storagePartition === undefined ? this.#deps.localRegistry.prime(storageUrl)
        : storagePartition.localStorage.prime(storageUrl, storageScope);
      const session = (storagePartition?.sessionStorage ?? this.#deps.sessionStores).prime(storageUrl, storageScope);
      return local === undefined && session === undefined ? areas : Promise.all([local, session]).then(() => areas);
    };
    const elementTokens = owner !== undefined && parentDom !== undefined
      ? iframeSandboxTokens(attrs)
      : this.#deps.sandboxTokensFor?.() ?? this.#deps.sandboxTokens;
    const sandboxTokens = intersectSandboxTokens(parentCsp?.sandboxTokens, elementTokens);
    const environment = {
      storageForDocument,
      nativeSurface: this.#deps.nativeSurface === true,
      initiallyHidden: this.#hidden,
      ...(options.historyRestore !== undefined ? { historyRestore: options.historyRestore } : {}),
      ...(partition !== undefined ? { credentialless: true } : {}),
      ...(sandboxTokens !== undefined ? { sandboxTokens } : {}),
    };
    const initiatorCoep = options.initiatorCoep ?? parent?.page?.coep ?? this.#deps.embedderCoep;
    const initiatorCoepReportOnly = options.initiatorCoepReportOnly ?? parent?.page?.coepReportOnly ?? this.#deps.embedderReportOnly;
    if (!srcdoc && /^about:srcdoc(?:[?#]|$)/.test(resolved)) {
      return loadHtmlDocument(
        "<!doctype html><meta charset=utf-8><title>Navigation failed</title><p>Unable to load the inline document.</p>",
        resolved, this.viewport, {
          ...environment,
          sandboxTokens: new Set(),
          runScripts: false,
          keepAlive: true,
          sessionHost: this.#host,
          ...(onBeforeDocumentCommit === undefined ? {} : { onBeforeDocumentCommit }),
          ...(documentLoadSignal === undefined ? {} : { documentLoadSignal }),
        },
      );
    }
    if (embedded) {
      const inheritedCsp = parentCsp;
      const fallbackBaseUrl = options.srcdocHistory?.baseUrl ?? creatorDocument?.baseUrl ?? initiator;
      const documentUrl = srcdoc && !sameDocumentUrl(resolved, "about:srcdoc") ? "about:srcdoc" : resolved;
      const referrerPolicy = options.srcdocHistory?.referrerPolicy ?? options.referrerPolicy ??
        (parent === null ? undefined : parent.#docPolicy);
      const inline = srcdocHtml === undefined ? undefined : options.srcdocHistory ?? {
        html: srcdocHtml,
        baseUrl: fallbackBaseUrl,
        requestUrl,
        referrer: safeOrigin(requestUrl) === "null" ? "" : computeReferer(referrerPolicy ?? "", requestUrl, new URL(documentUrl)) ?? "",
        ...(referrerPolicy === undefined ? {} : { referrerPolicy }),
      };
      const page = await loadHtmlDocument(srcdocHtml ?? "", documentUrl, this.viewport, {
        ...(inline === undefined ? {} : { documentMode: "no-quirks", inlineContext: inline }),
        ...(this.#deps.parent !== null ? { viewportMinEdge: 1 } : {}),
        keepAlive: true,
        sessionHost: this.#host,
        ...(onBeforeDocumentCommit === undefined ? {} : {
          onBeforeDocumentCommit: (commit: DocumentCommit) => onBeforeDocumentCommit(inline === undefined ? commit : { ...commit, srcdoc: inline }),
        }),
        ...(documentLoadSignal === undefined ? {} : { documentLoadSignal }),
        fallbackBaseUrl,
        ...environment,
        ...(partition !== undefined || srcdoc ? { network: partition?.network ?? this.#network } : {}),
        ...(inheritedCsp != null ? { inheritedCsp } : {}),
        ...(addressSpace !== undefined ? { addressSpace } : {}),
        frameLookup: this.frameLookup,
        ancestorOrigins,
      });
      // srcdoc has no headers — it inherits the embedder's document policy.
      this.#docPolicy =
        documentReferrerPolicy(page.dom) ?? referrerPolicy ?? this.#docPolicy;
      // RFC 0027: a srcdoc document's own meta `frame-ancestors` can still
      // refuse the embedding.
      if (page.cspBlocked === true) return null;
      return inline === undefined ? page : withFrameFields(page, { srcdoc: inline });
    }
    const route = this.#deps.routeTopLevel;
    const handoffRequest = options.navigationResponse === undefined
      ? route ?? (this.#historyRoot.#jointRestoring ? undefined : this.#deps.handoffRequest) : undefined;
    const policy = options.referrerPolicy ?? this.#docPolicy;
    const navigationOptions = route ? {
      ...options,
      ...(policy !== undefined ? { referrerPolicy: policy } : {}),
      ...(addressSpace !== undefined ? { initiatorAddressSpace: addressSpace } : {}),
    } : options;
    if (handoffRequest?.({
      requestedUrl: resolved, initiator, options: navigationOptions, push: options.push ?? !options.replace, credentialless,
      }, sandboxTokens) === true) return null;
    let original: NetworkResponse | undefined;
    const page = await loadPage(resolved, {
      navigationSignal,
      ...(documentLoadSignal === undefined ? {} : { documentLoadSignal }),
      ...(onBeforeDocumentCommit === undefined ? {} : { onBeforeDocumentCommit }),
      ...(embeddingDestination === undefined ? {} : { embeddingDestination }),
      ...(embeddingDestination === undefined || embeddingPolicy === undefined || embeddingPolicy === null ? {} : {
        allowNavigationRedirect: (url) => embeddingPolicy.check("object", url, undefined, { redirected: true }).allowed &&
          embeddingPolicy.check("frame", url, undefined, { redirected: true }).allowed,
      }),
      ...(options.navigationResponse !== undefined ? { navigationResponse: options.navigationResponse } : {}),
      ...(options.navigationReferrer !== undefined ? { navigationReferrer: options.navigationReferrer } : {}),
      ...(options.redirectLimit !== undefined ? { redirectLimit: options.redirectLimit } : {}),
      ...(handoffRequest !== undefined ? {
        onNavigationRedirect: (redirect) => {
          const { body, contentType, ...init } = navigationOptions;
          return handoffRequest({
            requestedUrl: redirect.url, initiator, push: options.push ?? !options.replace,
            credentialless,
            referrer: redirect.referrer, redirectLimit: redirect.remaining,
            options: {
              ...init,
              method: redirect.method,
              ...(redirect.retainsBody && body !== undefined ? { body } : {}),
              ...(redirect.retainsBody && contentType !== undefined ? { contentType } : {}),
            },
          }, sandboxTokens);
        },
      } : {}),
      ...(ancestorOrigins.length > 0 ? { ancestorOrigins } : {}),
      ...(parent === null || parent.page === null ? {} : {
        parentDocumentEncoding: {
          origin: parent.serializedOrigin,
          encoding: parent.page.dom.nodes.get(parent.page.dom.root)?.documentEncoding ?? "UTF-8",
        },
      }),
      viewport: this.viewport,
      // Embedded contexts legitimately render at iframe sizes (<200px) —
      // an OOPIF worker root is embedded too (its parents are remote).
      ...(this.#deps.parent !== null || this.#deps.ancestorOriginsFor !== undefined
        ? { viewportMinEdge: 1 }
        : {}),
      keepAlive: true,
      // RFC 0030: a virtual transport replaces the network stack entirely —
      // `network` stays unset so loadPage uses the fetchFn path for the
      // document AND its subresources.
      ...(this.#deps.virtualFetch !== undefined
        ? { fetchFn: this.#deps.virtualFetch }
        : { network: partition?.network ?? this.#network }),
      sessionHost: this.#host,
      ...environment,
      frameLookup: this.frameLookup,
      ...(initiator !== "about:blank" ? { initiator } : {}),
      ...(addressSpace !== undefined ? { initiatorAddressSpace: addressSpace } : {}),
      ...(options.navigationFromDocument === true ? { navigationFromDocument: true } : {}),
      ...(initiatorCoep !== undefined ? { initiatorCoep } : {}),
      ...(initiatorCoepReportOnly !== undefined ? { initiatorCoepReportOnly } : {}),
      // RFC 0031: this tab was opened with an opener — once THIS document's
      // COOP parses inside boot, the pair re-evaluates and `window.opener`
      // severs before any of the opened document's scripts run.
      ...(this.#deps.openerInfo !== undefined
        ? { openerInfo: this.#deps.openerInfo }
        : {}),
      ...(options.method !== undefined ? { method: options.method } : {}),
      ...(options.body !== undefined ? { body: options.body } : {}),
      ...(options.contentType !== undefined ? { contentType: options.contentType } : {}),
      ...(options.opaqueInitiator === true ? { opaqueInitiator: true } : {}),
      ...(options.formActionPolicy === undefined ? {} : { formActionPolicy: options.formActionPolicy }),
      // Element attr > document policy > engine default (strict-origin-when-
      // cross-origin inside the network stack).
      ...((options.referrerPolicy ?? this.#docPolicy) !== undefined
        ? { referrerPolicy: (options.referrerPolicy ?? this.#docPolicy)! }
        : {}),
      canPreloadFromResponseHead: () => this.isTopLevel && this.#deps.handoffNavigation === undefined,
      onNavResponse: async (res: NetworkResponse): Promise<"page" | "download" | "handoff"> => {
        navigationSignal.throwIfAborted();
        if (embeddingDestination !== undefined && !permitsEmbeddedNavigation(res.headers, res.url || resolved, ancestorOrigins)) {
          return "handoff";
        }
        // The document's own Referrer-Policy header governs the outbound
        // Referer of every navigation this page initiates.
        if (this.#deps.nativeSurface && this.isTopLevel && (options.method ?? "GET") === "GET" &&
            !credentialless && !options.body && res.url === resolved && !options.navigationFromDocument) original = res;
        headerPolicy = headerReferrerPolicy(res.headers["referrer-policy"]);
        if (
          this.#deps.downloadsDir === undefined ||
          attachmentFilename(res.headers) === null
        ) {
          const handoff = this.#deps.handoffNavigation;
          return (await handoff?.({ requestedUrl: resolved, response: res, push: options.push ?? !options.replace, credentialless }, sandboxTokens)) === true
            ? "handoff" : "page";
        }
        if (options.suppressAttachment === true) return "download";
        try {
          this.#saveDownload(res, null, resolved);
        } catch {
          this.#deps.onDownload?.({
            url: resolved,
            filename: attachmentFilename(res.headers) ?? "download.bin",
            path: "",
            bytes: 0,
            totalBytes: null,
            state: "failed",
            error: "attachment write failed",
          });
        }
        return "download";
      },
    });
    if (navigationSignal.aborted) {
      setPageImageRequestsActive(page, false);
      page?.runtime?.disposeWorkers?.();
      page?.runtime?.linkedStylesheets?.dispose();
      page?.media?.dispose();
      navigationSignal.throwIfAborted();
    }
    if (page !== null) {
      // RFC 0027: the child document's `frame-ancestors` refused the embed —
      // the frame stays empty (a real browser paints a CSP error frame).
      if (page.cspBlocked === true) return null;
      if (original) rememberStaticDocument(page, original);
      // Header > <meta name=referrer> > keep prior (about:blank/srcdoc
      // documents inherit the embedder's policy per spec).
      this.#docPolicy =
        documentReferrerPolicy(page.dom) ?? headerPolicy ?? this.#docPolicy;
    }
    return page;
  }

  /**
   * `a[download]` (HTML §4.6.3): fetch the resource with document semantics
   * and persist it — the navigation never commits.
   */
  async #performDownload(
    resolved: string,
    filenameHint: string,
    initiator: string,
    source: Pick<NavigationInit, "initiatorAddressSpace" | "opaqueInitiator">,
  ): Promise<void> {
    if (this.#deps.downloadsDir?.() === undefined) return; // no sink ⇒ suppressed nav
    try {
      const network = this.#page?.credentialless === true ? this.#topDocumentPartition().network : this.#network;
      const res = await network.request({
        url: resolved,
        destination: "document",
        mode: "navigate",
        navigationFromDocument: true,
        ...(initiator !== "about:blank" ? { initiator } : {}),
        ...(source.initiatorAddressSpace !== undefined ? { initiatorAddressSpace: source.initiatorAddressSpace } : {}),
        ...(source.opaqueInitiator === true ? { opaqueInitiator: true } : {}),
        ...(this.#docPolicy !== undefined ? { referrerPolicy: this.#docPolicy } : {}),
      });
      this.#saveDownload(res, filenameHint === "" ? null : filenameHint, resolved);
    } catch (err) {
      // The fetch died — chrome sees a failed-download notice (filename is
      // best-effort: hint, else the URL basename, else a stub).
      this.#deps.onDownload?.({
        url: resolved,
        filename: filenameHint !== "" ? filenameHint : (resolved.split("/").pop() || "download.bin"),
        path: "",
        bytes: 0,
        totalBytes: null,
        state: "failed",
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /** Persist a response body into downloadsDir; chrome sees the result. */
  #saveDownload(
    res: NetworkResponse,
    filenameHint: string | null,
    requestUrl: string,
  ): void {
    const dir = this.#deps.downloadsDir?.();
    if (dir === undefined) return;
    const fromCd = attachmentFilename(res.headers);
    const fromUrl = (() => {
      try {
        const base = new URL(res.url !== "" ? res.url : requestUrl).pathname.split("/").pop() ?? "";
        return base === "" ? null : base;
      } catch {
        return null;
      }
    })();
    const raw = filenameHint ?? fromCd ?? fromUrl ?? "download.bin";
    // Filesystem-unsafe chars + ASCII controls sanitize to "_" (keep it
    // regex-free — no-control-regex forbids literal \x00-\x1f classes).
    const sanitized =
      Array.from(raw)
        .map((ch) => (ch < " " || ch === "\x7f" || '\\/:*?"<>|'.includes(ch) ? "_" : ch))
        .join("");
    const original = sanitized === "" || sanitized === "." || sanitized === ".." ? "download.bin" : sanitized;
    const extension = extname(original);
    const stem = original.slice(0, original.length - extension.length);
    mkdirSync(dir, { recursive: true });
    let filename = original;
    let path = join(dir, filename);
    let fd: number;
    for (let copy = 1; ; copy++) {
      try {
        fd = openSync(path, "wx");
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        filename = `${stem} (${copy})${extension}`;
        path = join(dir, filename);
      }
    }
    const url = res.url !== "" ? res.url : requestUrl;
    // The network stack buffers bodies (and undici hides content-length from
    // response.headers), so the exact total is the buffered length — always
    // known once the response lands. Wire progress would need a streaming
    // network layer; noted as an honest boundary.
    const totalBytes = res.body.byteLength;
    const emit = (bytes: number, state: DownloadedFile["state"], error: string | null = null): void =>
      this.#deps.onDownload?.({ url, filename, path, bytes, totalBytes, state, error });
    emit(0, "started");
    // Chunked stream to disk — progress events report WRITE progress (the
    // body arrives buffered from the network stack; honest boundary).
    try {
      const CHUNK = 64 * 1024;
      let off = 0;
      while (off < res.body.byteLength) {
        const end = Math.min(off + CHUNK, res.body.byteLength);
        const written = writeSync(fd, res.body, off, end - off, off);
        if (written === 0) throw new Error("Download write made no progress");
        off += written;
        if (off < res.body.byteLength) emit(off, "progress");
      }
    } catch (err) {
      emit(0, "failed", err instanceof Error ? err.message : String(err));
      return;
    } finally {
      closeSync(fd);
    }
    emit(res.body.byteLength, "completed");
  }

  deliverCrossWindowMessage(transfer: WindowMessageTransfer): void {
    const { origin, fromTabId, message } = transfer;
    const opener = fromTabId === this.#host.openerTabId ? openerWindowFor(this.globals) : undefined;
    this.#queueWindowMessage(message, origin, () => this.#host.windowReferenceFor?.(fromTabId) ?? opener ?? ({
      postMessage: (data: unknown, target?: unknown, transferList?: unknown): void =>
        this.#host.postMessageRemote(fromTabId, data, target, transferList),
      focus: (): void => this.#host.focusRemote(fromTabId),
      closed: false,
    }));
  }

  /** Same-document fragment hop — scroll, entry, hashchange; no reload. */
  async #fragmentNavigate(url: string, push: boolean, previousScrollY?: number): Promise<PageFrame> {
    const page = this.#page!;
    const oldUrl = this.#history.current?.url ?? page.url;
    const currentScrollY = previousScrollY ?? page.runtime?.scrollState?.().y ?? page.scrollY;
    if (url !== oldUrl) {
      if (push) {
        this.#history.recordScroll(currentScrollY);
        this.#recordJoint(this.#history.pushStateEntry(url, null));
      } else {
        this.#history.replaceCurrent(url, page.title);
        this.#refreshJointEntry(this.#history.current!);
      }
      if (previousScrollY === undefined || this.#host.currentUrl === oldUrl) {
        this.#host.commit(url, this.#history.current?.state ?? null);
      }
      this.#broadcastHistoryLength();
    }
    const viewport = this.viewport;
    let anchorTarget: ReturnType<typeof fragmentTarget> = null;
    let scrolled = previousScrollY !== undefined;
    if (!scrolled) {
      anchorTarget = fragmentTarget(page.dom, fragmentOf(url));
      scrolled = page.runtime?.navigationDocument.scrollToFragment(anchorTarget) === true;
    }
    if (!scrolled) {
      this.#page = await repaintPage(page, viewport, page.focus, currentScrollY, { anchorTarget });
    }
    if (url !== oldUrl) {
      page.runtime?.fireEvent?.("popstate", { state: this.#history.current?.state ?? null });
      page.runtime?.fireEvent?.("hashchange", { oldURL: oldUrl, newURL: url });
    }
    if (scrolled) {
      this.#page = await repaintPage(page, viewport, page.focus, page.runtime?.scrollState?.().y ?? currentScrollY);
    }
    return this.#drainNavigationIntents(this.#page!.frame);
  }

  /** This context's ownerElement chain from the root ([] = the root itself). */
  get #jointPath(): readonly NodeId[] {
    const parent = this.#deps.parent;
    if (parent === null || this === this.#historyRoot) return [];
    return [...parent.#jointPath, this.#deps.ownerElement ?? (-1 as NodeId)];
  }

  /**
   * `history.length` is traversable-wide (HTML §7.10.1): the JOINT log's
   * length is broadcast into EVERY live context's host, so a child nav bumps
   * what the parent observes and vice versa.
   */
  #broadcastHistoryLength(): void {
    const root = this.#historyRoot;
    const position = root.#externalHistoryPosition ?? { index: root.#jointCursor, length: root.#jointLog.length };
    const walk = (ctx: BrowsingContext): void => {
      ctx.#host.setHistoryLength(position.length);
      for (const child of ctx.#frames.values()) {
        if (child instanceof BrowsingContext) walk(child);
        else child.setHistoryPosition(position);
      }
    };
    walk(root);
  }

  setExternalHistoryPosition(position: FrameHistoryPosition): void {
    this.#historyRoot.#externalHistoryPosition = position;
    this.#broadcastHistoryLength();
  }

  #snapshotHistory(): FrameHistorySnapshot | undefined {
    const current = this.#history.current;
    if (current === undefined) return undefined;
    const staged = this.#stagedDocumentHistory;
    if (staged?.entry.stepId === current.stepId) {
      return { entry: snapshotSessionEntry(current), children: [], ...(staged.commit.credentialless ? { credentialless: true } : {}) };
    }
    const children: FrameHistorySnapshot["children"][number][] = [];
    for (const [ownerElement, child] of this.#frames) {
      const signature = this.#frameSignatures.get(ownerElement);
      const snapshot = child instanceof BrowsingContext ? child.#snapshotHistory() : child.historyStep?.snapshot;
      if (signature !== undefined && snapshot !== undefined) children.push({ ownerElement, signature, snapshot });
    }
    return {
      entry: snapshotSessionEntry({ ...current, scrollY: this.#page?.scrollY ?? current.scrollY }),
      ...(this.#page?.credentialless === true ? { credentialless: true } : {}),
      children,
    };
  }

  #publishJointStep(operation: "initial" | "push" | "replace"): void {
    const root = this.#historyRoot;
    const bridge = root.#deps.frameHistory;
    if (bridge === undefined || root.#jointRestoring) return;
    const step = root.currentFrameHistoryStep();
    if (step !== undefined) bridge.publish(step, operation);
  }

  currentFrameHistoryStep(): FrameHistoryStep | undefined {
    const step = this.#jointLog[this.#jointCursor];
    const snapshot = this.#snapshotHistory();
    return step !== undefined && snapshot !== undefined ? { id: step.id, snapshot } : undefined;
  }

  reserveFrameHistoryIds(nextId: number): void {
    this.#nextJointId = Math.max(this.#nextJointId, nextId);
  }

  #appendJointPart(part: JointPart, initial: boolean): void {
    const root = this.#historyRoot;
    if (root.#jointRestoring) return;
    root.#jointRevision += 1;
    if (initial && root.#jointCursor >= 0) {
      const parts = root.#jointLog[root.#jointCursor]!.parts;
      const key = part.path.join(",");
      const existing = parts.findIndex((candidate) => candidate.path.join(",") === key);
      if (existing < 0) parts.push(part);
      else parts[existing] = part;
      root.#publishJointStep("replace");
      return;
    }
    const wasEmpty = root.#jointCursor < 0;
    root.#jointLog.length = root.#jointCursor + 1;
    root.#jointLog.push({ id: root.#nextJointId++, parts: [part] });
    root.#jointCursor = root.#jointLog.length - 1;
    root.#publishJointStep(wasEmpty ? "initial" : "push");
  }

  #recordJoint(entry: SessionEntry): void {
    this.#appendJointPart(
      this.#localJointPart(entry),
      this !== this.#historyRoot && this.#history.index === 0,
    );
  }

  #localJointPart(entry: SessionEntry): LocalJointPart {
    const parent = this.#deps.parent;
    const documentKey = parent === null ? undefined : parent.#history.current?.documentKey;
    return {
      ref: new WeakRef(this), path: this.#jointPath, entry,
      ...(documentKey !== undefined ? { documentKey } : {}),
    };
  }

  #recordMigratedEntry(entry: SessionEntry, source: FrameChild, push: boolean): void {
    const root = this.#historyRoot;
    if (root.#jointRestoring) return;
    const part = this.#localJointPart(entry);
    if (!push && source instanceof IsolatedFrame && source.historyStep !== undefined) {
      for (let i = root.#jointCursor; i >= 0; i--) {
        const parts = root.#jointLog[i]!.parts;
        const index = parts.findIndex((candidate) =>
          "remoteEntry" in candidate && candidate.ref.deref() === source && candidate.remoteEntry.id === source.historyStep?.id);
        if (index >= 0) {
          parts[index] = part;
          root.#jointRevision += 1;
          this.#publishJointStep("replace");
          return;
        }
      }
    }
    this.#appendJointPart(part, source instanceof IsolatedFrame && source.historyStep === undefined);
  }

  #recordFrameHistory(
    frame: IsolatedFrame,
    step: FrameHistoryStep,
    operation: "initial" | "push" | "replace",
    transition?: FrameTransition,
  ): void {
    if (this.#frames.get(frame.ownerElement) !== frame) return;
    const root = this.#historyRoot;
    if (root.#jointRestoring) {
      if (operation !== "initial") {
        root.#deferredFrameHistory.push(() => this.#recordFrameHistory(frame, step, operation, transition));
      }
      return;
    }
    const documentKey = this.#history.current?.documentKey;
    if (documentKey === undefined) return;
    if (operation !== "replace") {
      const part: RemoteJointPart = {
        ref: new WeakRef(frame),
        path: [...this.#jointPath, frame.ownerElement],
        documentKey,
        remoteEntry: step,
      };
      const source = operation === "initial" ? transition?.source : undefined;
      const previous = source instanceof IsolatedFrame ? source.historyStep : source === undefined ? undefined : source.#history.current;
      if (previous !== undefined && transition?.push === false) {
        for (let i = root.#jointCursor; i >= 0; i--) {
          const parts = root.#jointLog[i]!.parts;
          const index = parts.findIndex((candidate) =>
            candidate.ref.deref() === source && ("entry" in candidate
              ? "stepId" in previous && candidate.entry.stepId === previous.stepId
              : "id" in previous && candidate.remoteEntry.id === previous.id));
          if (index >= 0) {
            parts[index] = part;
            root.#jointRevision += 1;
            this.#publishJointStep("replace");
            return;
          }
        }
      }
      this.#appendJointPart(part, operation === "initial" && previous === undefined);
    } else {
      for (const jointStep of this.#historyRoot.#jointLog) {
        for (const part of jointStep.parts) {
          if ("remoteEntry" in part && part.ref.deref() === frame && part.remoteEntry.id === step.id) {
            part.remoteEntry = step;
          }
        }
      }
      this.#publishJointStep("replace");
    }
    this.#broadcastHistoryLength();
  }

  #removeJointParts(matches: (part: JointPart) => boolean): void {
    const root = this.#historyRoot;
    if (root.#jointRestoring) return;
    const removed: number[] = [];
    let cursor = -1;
    root.#jointLog = root.#jointLog.flatMap((step, index) => {
      const parts = step.parts.filter((part) => !matches(part));
      if (parts.length === 0) {
        removed.push(step.id);
        return [];
      }
      if (index <= root.#jointCursor) cursor += 1;
      return [{ id: step.id, parts }];
    });
    root.#jointCursor = cursor;
    root.#jointRevision += 1;
    if (removed.length > 0) root.#deps.frameHistory?.discard(removed);
    this.#publishJointStep("replace");
    this.#broadcastHistoryLength();
  }

  #refreshJointEntry(entry: SessionEntry): void {
    for (const step of this.#historyRoot.#jointLog) {
      for (const part of step.parts) {
        if ("entry" in part && part.ref.deref() === this && part.entry.stepId === entry.stepId) {
          part.entry = entry;
          this.#publishJointStep("replace");
          return;
        }
      }
    }
  }

  #contextAtJointPath(path: readonly NodeId[]): BrowsingContext | undefined {
    let ctx: BrowsingContext = this.#historyRoot;
    for (const ownerId of path) {
      const next = ctx.#frames.get(ownerId);
      if (!(next instanceof BrowsingContext)) return undefined;
      ctx = next;
    }
    return ctx;
  }

  async #traverseJoint(delta: number): Promise<PageFrame | null> {
    const root = this.#historyRoot;
    if (root.#deps.frameHistory !== undefined) {
      root.#deps.frameHistory.go(delta);
      return this.#page?.frame ?? null;
    }
    return this.#applyJointStep(root.#jointCursor + delta);
  }

  async restoreFrameHistory(step: FrameHistoryStep, sameWorker: boolean): Promise<PageFrame | null> {
    if (sameWorker) {
      const target = this.#jointLog.findIndex((entry) => entry.id === step.id);
      if (target >= 0) return this.#applyJointStep(target);
    }
    this.#jointRestoring = true;
    try {
      await this.#restoreHistoryTree(step.snapshot);
      const current = this.#jointLog[this.#jointCursor];
      if (current !== undefined && step.id > 0) {
        this.#jointLog[this.#jointCursor] = { ...current, id: step.id };
        this.reserveFrameHistoryIds(step.id + 1);
      }
    } finally {
      this.#finishJointRestore();
    }
    return this.#page?.frame ?? null;
  }

  #finishJointRestore(): void {
    this.#jointRestoring = false;
    for (const apply of this.#deferredFrameHistory.splice(0)) apply();
  }

  async #restoreHistoryTree(tree: FrameHistorySnapshot): Promise<void> {
    const before = this.#page;
    const oldFrames = this.#frames;
    await this.importHistory({ entries: [tree.entry], index: 0 }, undefined, tree.credentialless === true);
    if (oldFrames !== this.#frames) {
      for (const child of oldFrames.values()) child.dispose();
      oldFrames.clear();
      before?.runtime?.disposeWorkers?.();
      before?.runtime?.linkedStylesheets?.dispose();
      before?.media?.dispose();
    }
    for (const { ownerElement, signature, snapshot } of tree.children) {
      if (this.#frameSignatures.get(ownerElement) !== signature) continue;
      const child = this.#frames.get(ownerElement);
      if (child instanceof BrowsingContext) await child.#restoreHistoryTree(snapshot);
      else if (child !== undefined) await child.restoreHistory({ id: 0, snapshot }, false);
    }
    if (tree.children.length > 0) await this.#updateChildBitmaps();
  }

  async #applyJointStep(target: number): Promise<PageFrame | null> {
    const root = this.#historyRoot;
    if (root.#jointRestoring || target < 0 || target >= root.#jointLog.length) return this.#page?.frame ?? null;
    const wanted = new Map<string, JointPart>();
    for (let i = target; i >= 0; i -= 1) {
      for (const part of root.#jointLog[i]!.parts) {
        const key = part.path.join(",");
        if (!wanted.has(key)) wanted.set(key, part);
      }
    }
    const top = wanted.get("");
    if (top && "entry" in top && root.#deps.routeTopLevel && root.#page &&
        shouldIsolateFrame(root.#page.url, top.entry.url)) {
      const historyIndex = root.#history.locateEntry(top.entry);
      if (historyIndex >= 0) {
        if (!root.confirmCrossDocumentLeave()) return root.#page.frame;
        root.#history.recordScroll(root.#page.runtime?.scrollState?.().y ?? root.#page.scrollY);
        if (root.#deps.routeTopLevel({ requestedUrl: top.entry.url, initiator: root.#page.url,
          options: {}, push: false, historyIndex })) return root.#page.frame;
      }
    }
    const affected = new Set<BrowsingContext>();
    const invalidate = (context: BrowsingContext): void => {
      for (let ctx: BrowsingContext | null = context; ctx !== null; ctx = ctx.#deps.parent) {
        affected.add(ctx);
        if (ctx === root) break;
      }
    };
    root.#jointRestoring = true;
    try {
      const items = [...wanted.values()].sort((a, b) => a.path.length - b.path.length);
      for (const part of items) {
        if ("remoteEntry" in part) {
          const parent = root.#contextAtJointPath(part.path.slice(0, -1));
          const owner = part.path.at(-1);
          if (parent === undefined || owner === undefined || parent.#history.current?.documentKey !== part.documentKey) continue;
          let frame = parent.#frames.get(owner);
          const parked = part.ref.deref();
          if (parked !== undefined && !parked.closed && frame !== parked && parent.#restoreParkedFrame(owner, parked)) {
            frame = parked;
            invalidate(parent);
          }
          if (!(frame instanceof IsolatedFrame)) continue;
          const sameWorker = frame === part.ref.deref();
          if (sameWorker && frame.historyStep?.id === part.remoteEntry.id) continue;
          if (await frame.restoreHistory(part.remoteEntry, sameWorker)) {
            part.ref = new WeakRef(frame);
            part.remoteEntry = frame.historyStep ?? part.remoteEntry;
            invalidate(parent);
          }
          continue;
        }
        const parent = part.path.length === 0 ? undefined : root.#contextAtJointPath(part.path.slice(0, -1));
        const owner = part.path.at(-1);
        if (parent !== undefined && part.documentKey !== undefined && parent.#history.current?.documentKey !== part.documentKey) continue;
        let ctx = root.#contextAtJointPath(part.path);
        const parked = part.ref.deref();
        if (parent !== undefined && owner !== undefined && parked !== undefined && parked !== ctx &&
          parent.#restoreParkedFrame(owner, parked)) {
          ctx = parked;
          invalidate(parent);
        }
        if (ctx === undefined && parent !== undefined && owner !== undefined && parent.#page !== null) {
          const active = parent.#frames.get(owner);
          if (active instanceof IsolatedFrame && !shouldIsolateFrame(parent.url, part.entry.url)) {
            ctx = parent.#createLocalFrame(owner, parent.#frameViewport(parent.#page, owner));
            parent.#parkFrame(active);
            parent.#frames.set(owner, ctx);
            await ctx.#restoreHistoryTree({ entry: snapshotSessionEntry(part.entry), children: [] });
            if (parent.#frames.get(owner) === ctx && ctx.#history.current !== undefined) {
              part.ref = new WeakRef(ctx);
              part.entry = ctx.#history.current;
              invalidate(parent);
            }
            continue;
          }
        }
        if (ctx === undefined) continue;
        const entry = part.entry;
        const current = ctx.#history.current;
        if (ctx === part.ref.deref() && current?.stepId === entry.stepId) continue;
        const idx = ctx === part.ref.deref() ? ctx.#history.locateEntry(entry) : -1;
        if (idx >= 0) {
          const d = idx - ctx.#history.index;
          if (d !== 0) await ctx.#traverseSession(d);
        } else if (ctx !== root) {
          const owner = ctx.#deps.ownerElement;
          if (owner !== undefined && ctx.#deps.parent !== null &&
            ctx.#deps.parent.#frameSignatures.get(owner)?.startsWith("src:") === true) {
            await ctx.navigate(entry.url);
          }
        }
      }
      root.#jointCursor = target;
      for (const ctx of [...affected].sort((a, b) => b.#jointPath.length - a.#jointPath.length)) {
        if (ctx.#frames.size > 0) await ctx.#syncChildViewports();
        await ctx.#updateChildBitmaps();
      }
      root.#broadcastHistoryLength();
    } finally {
      root.#finishJointRestore();
    }
    return this.#page?.frame ?? null;
  }

  /**
   * beforeunload (HTML §5.11): fire on the outgoing document; a canceled
   * event consults the chrome prompt. `false` means the user declined.
   */
  confirmCrossDocumentLeave(): boolean {
    const page = this.#page;
    if (page === null) return true;
    // `cancelable` matters: an uncancelable event can never block the
    // navigation, matching DOM's dispatch result semantics.
    const continued =
      page.runtime?.fireEvent?.("beforeunload", { cancelable: true }) ?? true;
    if (continued) return true;
    if (page.csp?.allowsSandbox("allow-modals") === false) return true;
    return this.#deps.confirmLeave?.() ?? true;
  }

  /** RFC 0012: pagehide + bfcache-retain the outgoing page (and its frames). */
  #stashOutgoing(allowed = true): void {
    const page = this.#page;
    if (page === null) return;
    const entry = this.#history.current;
    if (entry !== undefined) this.#refreshJointEntry(entry);
    const retain = allowed && this.isTopLevel && this.#deps.frameHistory === undefined &&
      page.runtime !== undefined && !this.#interruptedDocuments.has(page.runtime.navigationDocument);
    page.runtime?.fireEvent?.("pagehide", { persisted: retain });
    if (retain) {
      this.disconnectWebSocketsForHistory();
      setPageMemoryBudget(page, true);
      const frames = this.#frames;
      for (const child of frames.values()) child.setMemoryPressure(true);
      const partition = this.#ownedCredentiallessPartition;
      const documentKey = entry?.documentKey;
      const retained: RetainedEntry = {
        url: page.url,
        page,
        origin: this.#origin,
        frames,
        credentiallessPartition: partition,
        sigs: this.#frameSignatures,
        embeddedImages: this.#embeddedImages,
        discard: () => {
          if (frames === this.#frames) return;
          for (const child of frames.values()) child.dispose();
          frames.clear();
          this.#frameWindows.get(frames)?.clear();
          this.#discardInitialFrames(frames);
          if (documentKey !== undefined) this.#discardParkedFrames(documentKey);
          page.runtime?.disposeWorkers?.();
          page.runtime?.linkedStylesheets?.dispose();
          page.media?.dispose();
          partition?.dispose();
        },
      };
      this.#history.stashPage(retained);
    }
  }

  setHidden(hidden: boolean): void {
    if (this.#hidden === hidden) return;
    this.#hidden = hidden;
    this.#resumePaint = !hidden;
    this.#page?.runtime?.setHidden?.(hidden);
    this.#page?.media?.setHiddenTrack(hidden ? this.#page.videoScene?.track : undefined);
    for (const frame of this.#frames.values()) frame.setHidden(hidden);
  }

  setMemoryPressure(background: boolean): void {
    if (this.#background === background) return;
    this.#background = background;
    this.#history.setBackground(background);
    this.#network.cache.setBackground(background);
    this.#ownedCredentiallessPartition?.network.cache.setBackground(background);
    if (this.#page) setPageMemoryBudget(this.#page, background);
    for (const frame of this.#frames.values()) frame.setMemoryPressure(background);
    for (const frames of this.#parkedFrames.values()) {
      for (const frame of frames) frame.setMemoryPressure(background);
    }
  }

  setFrameImageRequestsActive(active: boolean): void {
    if (this.#frameImageRequestsActive === active) return;
    this.#frameImageRequestsActive = active;
    this.#setDocumentImageRequestsActive(active);
  }

  #setDocumentImageRequestsActive(active: boolean): void {
    setPageImageRequestsActive(this.#page, active);
    for (const child of this.#frames.values()) child.setFrameImageRequestsActive(active);
  }

  /**
   * Guest-queued navigation intents drain after the guest task — bounded so a
   * goto-loop terminates; re-entrant-safe (outer loop picks up nested work).
   */
  async #drainNavigationIntents(frame: PageFrame | null): Promise<PageFrame> {
    if (this.#drainingIntents || this.#page === null) {
      if (frame !== null && frame !== undefined) return frame;
      return this.#page?.frame ?? Promise.reject(new Error("no page"));
    }
    this.#drainingIntents = true;
    try {
      let last = frame ?? this.#page?.frame;
      if (last === null || last === undefined) {
        return Promise.reject(new Error("no page"));
      }
      for (let round = 0; round < 8; round += 1) {
        const intents = this.#host.drainIntents();
        if (intents.length === 0) {
          // Child contexts may have queued their own during the drain.
          last = (await this.#drainChildren(last)) ?? last;
          // Guest code may have inserted/navigated iframes during the drain.
          if (await this.#syncFrames()) last = this.#page?.frame ?? last;
          return last;
        }
        for (const intent of intents) {
          last = (await this.#applyIntent(intent)) ?? last;
        }
      }
      return last;
    } finally {
      this.#drainingIntents = false;
    }
  }

  /** Drain each child's queued intents (postMessage/navigation may cascade). */
  async #drainChildren(last: PageFrame): Promise<PageFrame | null> {
    let out: PageFrame | null = last;
    let anyRepaint = false;
    for (const child of this.#frames.values()) {
      // A remote frame drains its own intents inside the worker — the
      // parent's drain reaches only in-process children.
      if (!(child instanceof BrowsingContext) || child.#page === null) continue;
      const before = child.#page.frameRev;
      await child.#drainNavigationIntents(child.#page.frame);
      await child.#repaintDocumentChanges();
      const after = child.#page?.frameRev ?? 0;
      if (after !== before) anyRepaint = true;
    }
    if (anyRepaint && this.#page !== null) {
      await this.#updateChildBitmaps();
      out = this.#page.frame;
    }
    return out;
  }

  async #repaintDocumentChanges(): Promise<void> {
    const page = this.#page;
    const runtime = page?.runtime;
    if (page === null || runtime === undefined) return;
    const scroll = runtime.scrollState?.();
    if (page.layoutMutationCount === runtime.mutations() &&
        page.visualRevision === runtime.visualRevision?.() &&
        page.stylesheetRevision === runtime.linkedStylesheets?.revision() &&
        (scroll?.revision ?? 0) === (page.scrollRevision ?? 0)) return;
    const painted = await repaintPage(page, this.viewport, page.focus, scroll?.y ?? page.scrollY, {
      liveMedia: page.media?.isPlaying() === true,
      deferImageReplacement: true,
    });
    if (this.#page === page) this.#page = painted;
  }

  async #applyIntent(intent: NavigationIntent): Promise<PageFrame | null> {
    switch (intent.kind) {
      case "navigate": {
        if (intent.scrolledFragment !== undefined && this.#page?.runtime?.navigationDocument === intent.scrolledFragment.document) {
          return this.#fragmentNavigate(intent.url, !intent.replace, intent.scrolledFragment.previousY);
        }
        const previousDocument = this.#history.current?.documentKey;
        const frame = await this.navigate(intent.url, {
          ...intent,
          push: !intent.replace,
        });
        if (this.#history.current?.documentKey !== previousDocument) this.#notifyFrameLoad();
        return frame;
      }
      case "reload":
        return this.reload(this.#host.navigationInit());
      case "close":
        // `window.close()` — the tab owner closes us; nothing to render.
        this.#deps.onCloseTab?.();
        return this.#page?.frame ?? null;
      case "traverse":
        // history.go/back/forward is a TRAVERSABLE-level op: any context's
        // intent walks the root's joint history (HTML §7.4.1).
        return this.#traverseJoint(intent.delta);
      case "push-state": {
        const scrollY = intent.scrollY ?? this.#page?.runtime?.scrollState?.().y ?? this.#page?.scrollY ?? 0;
        this.#history.recordScroll(scrollY);
        this.#recordJoint(this.#history.pushStateEntry(intent.url, intent.state, scrollY));
        this.#host.commit(intent.url, intent.state);
        this.#broadcastHistoryLength(); // JSH length is traversable-wide
        return this.#page?.frame ?? null;
      }
      case "replace-state":
        this.#history.replaceCurrent(intent.url, undefined, intent.state);
        this.#host.commit(intent.url, intent.state);
        this.#refreshJointEntry(this.#history.current!);
        return this.#page?.frame ?? null;
    }
  }

  /** Session traversal: same-document hops, bfcache restore, or reload. */
  async #traverseSession(delta: number): Promise<PageFrame | null> {
    const prevEntry = this.#history.current;
    const peeked = this.#history.peek(delta);
    if (peeked === undefined) return this.#page?.frame ?? null;
    // beforeunload gates only cross-document unloads — same-document
    // traversals (pushState hops) never unload the page.
    if (
      (prevEntry === undefined || peeked.documentKey !== prevEntry.documentKey) &&
      !this.confirmCrossDocumentLeave()
    ) {
      return this.#page!.frame;
    }
    if (prevEntry !== undefined) {
      if (this.#page) this.#history.recordScroll(this.#page.runtime?.scrollState?.().y ?? this.#page.scrollY);
      if (prevEntry.documentKey !== peeked.documentKey) this.#stashOutgoing();
    }
    const entry = this.#history.traverse(delta);
    if (entry === null) return this.#page?.frame ?? null;
    this.#broadcastHistoryLength(); // JSH length is traversable-wide

    if (
      this.#page !== null &&
      prevEntry !== undefined &&
      entry.documentKey === prevEntry.documentKey
    ) {
      this.#host.commit(entry.url, entry.state);
      this.#page.runtime?.navigationDocument.setFragmentTarget(fragmentTarget(this.#page.dom, fragmentOf(entry.url)));
      this.#page.runtime?.fireEvent?.("popstate", { state: entry.state });
      const scrollY = this.#host.scrollRestoration === "auto" ? entry.scrollY : 0;
      this.#page = await repaintPage(this.#page, this.viewport, this.#page.focus, scrollY);
      if (fragmentOf(entry.url) !== fragmentOf(prevEntry.url)) {
        this.#page.runtime?.fireEvent?.("hashchange", {
          oldURL: prevEntry.url,
          newURL: entry.url,
        });
      }
      return this.#drainNavigationIntents(this.#page.frame);
    }

    const retained = this.#history.takePage(entry) as RetainedEntry | null;
    if (retained !== null) {
      this.#setDocumentImageRequestsActive(false);
      this.#host.commit(entry.url, entry.state, retained.page.runtime?.navigationDocument ?? null);
      retained.page.runtime?.navigationDocument.setFragmentTarget(fragmentTarget(retained.page.dom, fragmentOf(entry.url)));
      this.#releaseCredentiallessPartition();
      this.#page = retained.page;
      setPageMemoryBudget(retained.page, this.#background);
      retained.page.runtime?.setHidden?.(this.#hidden);
      retained.page.media?.setHiddenTrack(this.#hidden ? retained.page.videoScene?.track : undefined);
      this.#ownedCredentiallessPartition = retained.credentiallessPartition;
      this.#ownedCredentiallessPartition?.network.cache.setBackground(this.#background);
      for (const child of retained.frames.values()) {
        child.setMemoryPressure(this.#background);
        child.setHidden(this.#hidden);
      }
      this.#credentiallessPartitionDocumentKey = retained.credentiallessPartition === undefined ? undefined : entry.documentKey;
      this.#origin = retained.origin;
      this.#host.setDocumentCsp(retained.page.csp ?? null, retained.page.addressSpace);
      this.#host.setOpenerPolicy(retained.page.coop ?? "unsafe-none", retained.page.coopReportOnly);
      this.#host.credentialless = retained.page.credentialless === true;
      this.#frames = retained.frames;
      this.#setDocumentImageRequestsActive(this.#frameImageRequestsActive);
      this.#frameSignatures = new Map(retained.sigs);
      this.#frameImages = new Map();
      this.#embeddedImages = retained.embeddedImages;
      const restoreY = this.#host.scrollRestoration === "auto" ? entry.scrollY : 0;
      await this.#refreshFrameImages();
      this.#page = await repaintPage(
        retained.page,
        this.viewport,
        retained.page.focus,
        restoreY,
        { frameImages: this.#frameImages },
      );
      if (this.#frames.size > 0 && await this.#syncChildViewports()) await this.#updateChildBitmaps();
      this.#installFrameGlobals();
      retained.page.runtime?.fireEvent?.("pageshow", { persisted: true });
      return this.#drainNavigationIntents(this.#page.frame);
    }

    const page = await this.#loadHistoryDocument(entry);
    if (page === null) {
      // Download-consumed traverse (attachment response): undo the index move
      // — no commit happened, so no history step was taken either.
      this.#history.traverse(-delta);
      return this.#page?.frame ?? null;
    }
    this.#adoptPage(page, false, undefined);
    const restoreY = this.#host.scrollRestoration === "auto" ? entry.scrollY : 0;
    if (restoreY !== 0) {
      this.#page = await repaintPage(page, this.viewport, page.focus, restoreY);
    }
    await this.#loadChildren();
    return this.#drainNavigationIntents(this.#page?.frame ?? null);
  }

  async #loadHistoryDocument(entry: SessionEntry, recovering = false, credentiallessRestore?: boolean): Promise<PageState | null> {
    const html = this.#uploadedDocuments.get(entry.documentKey);
    const page = html === undefined
      ? await this.#loadDocument(entry.url, entry.srcdoc?.requestUrl ?? "about:blank", {
        historyRestore: entry,
        suppressAttachment: recovering,
        ...(entry.srcdoc === undefined ? {} : { srcdocHistory: entry.srcdoc }),
        ...(credentiallessRestore !== undefined ? { credentiallessRestore } : {}),
      })
      : await this.#renderUploadedDocument(html, entry.url, entry);
    if (page === null || page.url === entry.url || !sameDocumentUrl(page.url, entry.url)) return page;
    return withFrameFields(page, { url: entry.url, frame: withFrameFields(page.frame, { url: entry.url }) });
  }

  /**
   * Advance this context (and all live children) by `count` render cycles —
   * drain guest work, repaint what changed, composite child bitmaps.
   */
  async pump(
    count = 1,
    options: { readonly settleMs?: number; readonly idleStop?: boolean; readonly presentDomChanges?: boolean; readonly splitVideo?: boolean } = {},
  ): Promise<{ frames: number; mutations: number; frameRev: number }> {
    if (this.#page === null) return { frames: 0, mutations: 0, frameRev: 0 };
    const layoutMutationCount = this.#page.layoutMutationCount;
    const resume = this.#resumePaint;
    this.#resumePaint = false;
    const result = await pumpFrames(this.#page, count, {
      ...options, hidden: this.#hidden, presentDomChanges: resume || options.presentDomChanges === true,
    });
    this.#page = result.page;
    const childOptions = {
      ...options,
      splitVideo: false,
      presentDomChanges: options.presentDomChanges === true || result.page.layoutMutationCount !== layoutMutationCount,
    };
    let frames = result.frames;
    let mutations = result.mutations;
    let childChanged = this.#frames.size > 0 && await this.#syncChildViewports();
    for (const child of this.#frames.values()) {
      if (!(child instanceof BrowsingContext)) {
        child.requestPump();
        continue;
      }
      const revBefore = child.#page?.frameRev ?? 0;
      const sub = await child.pump(count, childOptions);
      frames += sub.frames;
      mutations += sub.mutations;
      if ((child.#page?.frameRev ?? 0) !== revBefore) childChanged = true;
    }
    // Script-driven iframe insertion/src mutation reconciles here.
    await this.#syncFrames(childChanged);
    await this.#drainNavigationIntents(this.#page.frame);
    return { frames, mutations, frameRev: this.#page.frameRev };
  }

  #framesForDocument(document: NavigationDocument): Map<NodeId, FrameChild> {
    const existing = this.#documentFrames.get(document);
    if (existing !== undefined) return existing;
    const frames = new Map<NodeId, FrameChild>();
    this.#documentFrames.set(document, frames);
    const sourceChanges = new Set<NodeId>();
    this.#iframeSourceChanges.set(frames, sourceChanges);
    document.onMutation((mutation) => {
      if (mutation.kind === "attributes" && mutation.attributeNamespace === undefined &&
          (mutation.attributeName === "src" || mutation.attributeName === "srcdoc")) {
        const node = document.dom.nodes.get(mutation.target);
        if (isHtmlElement(node) && node.tag === "iframe" &&
            (mutation.attributeName === "srcdoc" || !node.attrs?.has("srcdoc"))) {
          sourceChanges.add(mutation.target);
          this.#iframeReconciliations.get(frames)?.get(mutation.target)?.attempt?.abort();
        }
        return;
      }
      if (mutation.kind !== "childList") return;
      const index = this.#embeddedOwners.get(document);
      if (index) {
        for (const owner of mutation.removedNodes) index.added.delete(owner);
        for (const owner of mutation.addedNodes) {
          const node = document.dom.nodes.get(owner);
          if (node?.kind === "element" || node?.children.length || node?.shadow != null) index.added.add(owner);
        }
      }
      if (mutation.removedNodes.length === 0) return;
      const windows = this.#frameWindows.get(frames);
      if (frames.size === 0 && (windows?.size ?? 0) === 0 && !index?.owners.size) return;
      const removed = [...mutation.removedNodes];
      while (removed.length > 0) {
        const owner = removed.pop()!;
        index?.owners.delete(owner);
        sourceChanges.delete(owner);
        if (frames.has(owner) || windows?.has(owner) === true) {
          this.#iframeReconciliations.get(frames)?.get(owner)?.attempt?.abort();
          if (this.#frames === frames) {
            this.#removeChild(owner);
            this.#frameSignatures.delete(owner);
            this.#remoteFrameDirty = true;
          } else {
            this.#discardInitialFrame(frames, owner);
            frames.get(owner)?.dispose();
            frames.delete(owner);
            windows?.delete(owner);
          }
        }
        const node = document.dom.nodes.get(owner);
        if (node === undefined) continue;
        for (const child of node.children) removed.push(child);
        if (node.shadow != null) removed.push(node.shadow);
      }
    }, { ignoreClass: true });
    return frames;
  }

  #initialFrame(frames: Map<NodeId, FrameChild>, owner: NodeId): InitialFrame {
    let initials = this.#initialFrames.get(frames);
    if (initials === undefined) {
      initials = new Map<NodeId, InitialFrame>();
      this.#initialFrames.set(frames, initials);
    }
    const existing = initials.get(owner);
    if (existing !== undefined) return existing;
    const viewport = frames === this.#frames && this.#page !== null
      ? this.#frameViewport(this.#page, owner)
      : { width: 300, height: 150, devicePixelRatio: this.viewport.devicePixelRatio ?? 1 };
    const context = this.#createLocalFrame(owner, viewport);
    const attrs = this.#host.navigationDocument?.dom.nodes.get(owner)?.attrs;
    const sandbox = intersectSandboxTokens(this.#host.documentCsp?.sandboxTokens, iframeSandboxTokens(attrs));
    context.#origin = sandbox === undefined || sandbox.has("allow-same-origin") ? this.#activeOrigin() : `opaque:${opaqueSeq++}`;
    const page = context.#loadDocument("about:blank", this.#host.currentUrl).catch(() => null);
    const initial = { context, page };
    initials.set(owner, initial);
    return initial;
  }

  #discardInitialFrame(frames: Map<NodeId, FrameChild>, owner: NodeId): void {
    const initials = this.#initialFrames.get(frames);
    const initial = initials?.get(owner);
    if (initial === undefined) return;
    initials?.delete(owner);
    initial.context.dispose();
    void initial.page.then((page) => {
      page?.runtime?.disposeWorkers?.();
      page?.runtime?.linkedStylesheets?.dispose();
      page?.media?.dispose();
    }).catch(() => undefined);
  }

  #discardInitialFrames(frames: Map<NodeId, FrameChild>): void {
    const initials = this.#initialFrames.get(frames);
    if (initials === undefined) return;
    for (const owner of initials.keys()) this.#discardInitialFrame(frames, owner);
    this.#initialFrames.delete(frames);
  }

  readonly frameLookup = (nodeId: NodeId, document = this.#host.navigationDocument,
    requester: FrameChild = this): Record<string, unknown> | null => {
    const frames = document === null ? this.#frames : this.#framesForDocument(document);
    const connected = () => {
      if (document === null ? frames !== this.#frames : document !== this.#host.navigationDocument) return false;
      return this.#frameConnected(nodeId, document?.dom ?? this.#page?.dom);
    };
    const node = (document?.dom ?? this.#page?.dom)?.nodes.get(nodeId);
    if ((!frames.has(nodeId) && !(isHtmlElement(node) && node.tag === "iframe" && this.#deps.depth < MAX_FRAME_DEPTH)) || !connected()) return null;
    let windows = this.#frameWindows.get(frames);
    if (windows === undefined) {
      windows = new Map();
      this.#frameWindows.set(frames, windows);
    }
    const canonical = requester === this ? undefined : windows.get(nodeId) ?? this.frameLookup(nodeId, document) ?? undefined;
    let views = canonical === undefined ? undefined : this.#frameViews.get(canonical);
    if (canonical !== undefined && views === undefined) {
      views = new WeakMap();
      this.#frameViews.set(canonical, views);
    }
    const existing = requester === this ? windows.get(nodeId) : views?.get(requester);
    if (existing !== undefined) return existing;
    const isCurrent = () => windows.get(nodeId) === (canonical ?? proxy) && connected();
    const active = (): FrameChild | undefined => {
      if (!isCurrent()) return undefined;
      const target = frames.get(nodeId);
      if (node?.tag !== "iframe" || (target instanceof IsolatedFrame ? target.historyStep !== undefined :
        target !== undefined && (target.#publishedDocument !== undefined || target.#page !== null))) return target;
      return this.#initialFrame(frames, nodeId).context;
    };
    const documentFor = (target: FrameChild | undefined): unknown => {
      if (target === undefined) return null;
      if (!(target instanceof BrowsingContext) || !target.#canAccessDocument(requester)) {
        throw new DOMException("Blocked cross-origin access to a document", "SecurityError");
      }
      return target.documentFor(requester);
    };
    const proxy = this.#windowProxy({
      get closed() {
        const target = frames.get(nodeId);
        return !isCurrent() || (target instanceof IsolatedFrame && target.closed);
      },
      get document() {
        return documentFor(active());
      },
      postMessage: (data: unknown, targetOrigin?: unknown, transfer?: unknown) => {
        const target = active();
        if (target instanceof BrowsingContext) target.deliverMessage(data, targetOrigin, requester, undefined, transfer);
        else if (target !== undefined) target.deliverRemoteMessage(data, targetOrigin,
          requester instanceof BrowsingContext ? requester.messageOrigin : safeOrigin(requester.url), requester.url, transfer);
        else if (isCurrent()) disposeMessage(prepareWindowMessage(data, targetOrigin, transfer).packet);
      },
    }, active, requester);
    if (views === undefined) windows.set(nodeId, proxy);
    else views.set(requester, proxy);
    return proxy;
  };

  /**
   * Discover iframes in the live DOM, spawn/load their child contexts, and
   * composite each rendered child into the parent's image map. Async — the
   * frame pops in after the parent paints, like a real browser.
   */
  async #loadChildren(signal?: AbortSignal): Promise<void> {
    const page = this.#page;
    if (page === null) return;
    const dom = page.dom;
    const frames = this.#frames;
    const owners = this.#frameOwners(page);
    await this.#loadFrameResources(dom, owners, signal);
    if (signal?.aborted || this.#frames !== frames || this.#page === null) return;
    this.#refreshWindowFrameIndices(this.#host.navigationDocument);
    await page.runtime?.completeWindowLoading?.();
    if (signal?.aborted || this.#frames !== frames || this.#page === null) return;
    if (owners.length === 0 && page.runtime?.mutations() === page.layoutMutationCount) return;
    await this.#refreshFrameImages();
    if (this.#frames !== frames || this.#page === null) return;
    const painted = await repaintPage(
      this.#page,
      this.viewport,
      this.#page.focus,
      this.#page.runtime?.scrollState?.().y ?? this.#page.scrollY,
      { frameImages: this.#frameImages },
    );
    if (!signal?.aborted && this.#frames === frames) this.#page = painted;
  }

  #frameOwners(page: PageState): readonly NodeId[] {
    if (this.#deps.depth >= MAX_FRAME_DEPTH) return [];
    const document = page.runtime?.navigationDocument;
    if (!document) {
      const cached = this.#staticOwners.get(page.dom);
      if (cached) return cached;
      const owners: NodeId[] = [];
      for (const [id, node] of page.dom.nodes) if (this.#ownsEmbeddedResource(node)) owners.push(id);
      this.#staticOwners.set(page.dom, owners);
      return owners;
    }
    let index = this.#embeddedOwners.get(document);
    if (!index) {
      index = { owners: new Set(), added: new Set() };
      for (const [id, node] of document.dom.nodes) {
        if (this.#ownsEmbeddedResource(node) && this.#frameConnected(id, document.dom)) index.owners.add(id);
      }
      this.#embeddedOwners.set(document, index);
    } else if (index.added.size) {
      const pending = [...index.added];
      index.added.clear();
      const visited = new Set<NodeId>();
      while (pending.length) {
        const id = pending.pop()!;
        if (visited.has(id)) continue;
        visited.add(id);
        const node = document.dom.nodes.get(id);
        if (!node) continue;
        if (this.#ownsEmbeddedResource(node) && this.#frameConnected(id, document.dom)) index.owners.add(id);
        for (const child of node.children) pending.push(child);
        if (node.shadow != null) pending.push(node.shadow);
      }
    }
    return [...index.owners];
  }

  async #loadFrameResources(dom: DomTree, owners: readonly NodeId[], signal?: AbortSignal): Promise<boolean> {
    const frames = this.#frames;
    const planned = new Set(owners);
    const loading = new Map<NodeId, Promise<boolean>>();
    const load = (owner: NodeId): Promise<boolean> => {
      const existing = loading.get(owner);
      if (existing !== undefined) return existing;
      const task = Promise.resolve().then(async () => {
        let ancestor = dom.nodes.get(owner)?.parent;
        while (ancestor != null) {
          const node = dom.nodes.get(ancestor);
          if (planned.has(ancestor) && embeddedResourceElement(node) === "object") {
            await load(ancestor);
            break;
          }
          ancestor = node?.parent;
        }
        const page = this.#page;
        if (page === null || signal?.aborted || this.#frames !== frames) return false;
        const live = page.runtime?.navigationDocument.dom ?? page.dom;
        const node = live.nodes.get(owner);
        if (!this.#ownsEmbeddedResource(node) || !this.#frameConnected(owner, live)) return false;
        const element = embeddedResourceElement(node);
        return element === undefined ? this.#reconcileIframe(owner, signal) : this.#loadEmbeddedResource(node, element, signal);
      });
      loading.set(owner, task);
      return task;
    };
    return (await Promise.all(owners.map(load))).some(Boolean);
  }

  #reconcileIframe(owner: NodeId, signal?: AbortSignal): Promise<boolean> {
    const frames = this.#frames;
    let work = this.#iframeReconciliations.get(frames);
    if (work === undefined) {
      work = new Map();
      this.#iframeReconciliations.set(frames, work);
    }
    const existing = work.get(owner);
    if (existing !== undefined) return existing.settled;
    const current = work;
    const task: IframeReconciliation = {
      settled: Promise.resolve().then(async () => {
        const removeOnAbort = (): void => {
          if (this.#frames === frames) {
            this.#removeChild(owner);
            this.#frameSignatures.delete(owner);
          }
          task.attempt?.abort();
        };
        signal?.addEventListener("abort", removeOnAbort, { once: true });
        let changed = false;
        try {
          while (!signal?.aborted && this.#frames === frames) {
            const page = this.#page;
            if (page === null) break;
            const dom = page.runtime?.navigationDocument.dom ?? page.dom;
            const node = dom.nodes.get(owner);
            if (!isHtmlElement(node) || node.tag !== "iframe" || !this.#frameConnected(owner, dom)) break;
            const child = frames.get(owner);
            const baseUrl = documentBaseUrl(dom, this.url);
            const sourceChanged = this.#iframeSourceChanges.get(frames)?.delete(owner) === true;
            if (!changed && !sourceChanged && child !== undefined &&
                this.#frameSignatures.get(owner) === this.#childSignature(node, baseUrl)) break;
            changed = true;
            const attempt = new AbortController();
            task.attempt = attempt;
            const outdated = new Promise<void>(resolve => {
              attempt.signal.addEventListener("abort", () => resolve(), { once: true });
            });
            const navigation = child === undefined
              ? this.#loadOneChild(owner, node, attempt.signal)
              : this.#reloadChild(owner, node, child, attempt.signal);
            await Promise.race([navigation, outdated]);
            if (!attempt.signal.aborted) break;
          }
          return changed;
        } finally {
          current.delete(owner);
          signal?.removeEventListener("abort", removeOnAbort);
        }
      }),
    };
    current.set(owner, task);
    return task.settled;
  }

  /** Ancestor origins starting from `start` — innermost first (RFC 0027 +
   *  0030: the OOPIF worker gets this chain over the wire). */
  #ancestorOriginChain(start: BrowsingContext | null): string[] {
    const out: string[] = [];
    let anc: BrowsingContext | null = start;
    while (anc !== null) {
      if (anc.page !== null || anc.#publishedDocument !== undefined) out.push(anc.serializedOrigin);
      const remote = anc.#deps.ancestorOriginsFor?.();
      if (remote !== undefined) return [...out, ...remote];
      anc = anc.#deps.parent;
    }
    return out;
  }

  /** The URL/document identity a child is (re)loaded for — drift ⇒ re-navigate. */
  #childSignature(node: Pick<DomNode, "tag" | "attrs">, initiator: string): string {
    const srcdoc = node.attrs?.get("srcdoc");
    if (srcdoc !== undefined) return `srcdoc:${srcdoc}`;
    const src = node.attrs?.get("src");
    if (src === undefined) return "blank";
    return `src:${resolveNavigationTarget(src, initiator)}`;
  }

  #ownsEmbeddedResource(node: DomNode | undefined): node is DomNode & { kind: "element" } {
    return isHtmlElement(node) && (node.tag === "iframe" || embeddedResourceElement(node) !== undefined);
  }

  #embeddedResourceInput(page: PageState, node: DomNode, element: EmbeddedResourceElement) {
    const base = page.runtime?.navigationDocument.baseUrl ?? documentBaseUrl(page.dom, this.url);
    const url = embeddedResourceUrl(node, element, base);
    const type = mimeEssence(node.attrs?.get("type"));
    return { url, type, signature: JSON.stringify([element, url, type]) };
  }

  #setEmbeddedContent(owner: NodeId, content: DomNode["embeddedContent"]): void {
    const page = this.#page;
    if (page === null) return;
    const session = page.runtime?.navigationDocument;
    if (session !== undefined) {
      session.setEmbeddedContent(owner, content);
      return;
    }
    const node = page.dom.nodes.get(owner);
    if (node === undefined || node.embeddedContent === content) return;
    const nodes = new Map(page.dom.nodes);
    nodes.set(owner, { ...node, embeddedContent: content });
    this.#page = withFrameFields(page, { dom: { ...page.dom, nodes } });
  }

  #embeddedViewport(owner: NodeId): EngineViewport {
    const page = this.#page!;
    const runtime = page.runtime;
    const { width, height } = this.viewport;
    const scroll = runtime?.scrollState?.();
    const tree = runtime?.navigationDocument.layoutSnapshot({
      width, height, scrollY: scroll?.y ?? page.scrollY,
      ...(scroll === undefined ? {} : { scrollX: scroll.x, scrollOffsets: scroll.elements }),
    });
    return this.#frameViewport(page, owner, tree);
  }

  async #resizeEmbeddedSvg(owner: NodeId, child: FrameChild | undefined): Promise<void> {
    if (child === undefined || this.#frames.get(owner) !== child ||
        embeddedResourceElement(this.#page?.dom.nodes.get(owner)) === undefined) return;
    const size = child instanceof IsolatedFrame ? child.intrinsicSize : svgDocumentSizing(child.page);
    if (size === undefined) return;
    this.#setEmbeddedContent(owner, size);
    await child.applyFrameViewport(this.#embeddedViewport(owner));
  }

  #embeddedRendered(page: PageState, dom: DomTree, owner: NodeId): boolean {
    const style = page.paintStyleOf;
    if (style === undefined) return true;
    let node: DomNode | undefined = dom.nodes.get(owner);
    while (node !== undefined) {
      if (node.kind === "element" && style(node.id)["display"] === "none") return false;
      node = node.parent === null ? undefined : dom.nodes.get(node.parent);
    }
    return true;
  }

  async #loadEmbeddedResource(node: DomNode, element: EmbeddedResourceElement, signal?: AbortSignal): Promise<boolean> {
    const page = this.#page;
    if (page === null) return false;
    const owner = node.id;
    const dom = page.runtime?.navigationDocument.dom ?? page.dom;
    if (element === "object" && !this.#embeddedRendered(page, dom, owner)) return false;
    const children = this.#frames;
    const { url, type, signature } = this.#embeddedResourceInput(page, node, element);
    if (this.#frameSignatures.get(owner) === signature) return false;
    this.#frameSignatures.set(owner, signature);
    const current = (): boolean => {
      const page = this.#page;
      const node = page?.dom.nodes.get(owner);
      return !signal?.aborted && page !== null && node !== undefined && this.#frames === children && this.#frameConnected(owner) &&
        signature === this.#embeddedResourceInput(page, node, element).signature;
    };
    const finish = (success: boolean, embedLoad = false): boolean => {
      if (!current()) return false;
      if (!success) {
        this.#removeChild(owner);
        this.#setEmbeddedContent(owner, undefined);
      }
      if (success || embedLoad || element === "object" && (url !== null || type !== "")) {
        this.#page?.runtime?.dispatchElementEvent?.(owner, success || embedLoad ? "load" : "error");
      }
      return true;
    };
    const image = imageResourceType(type) || (type === "" && url !== null && embeddedImageHint(url));
    if (url === null && type !== "" && !node.attrs?.get(element === "object" ? "data" : "src")?.trim()) {
      page.csp?.check("object", "");
    }
    const gated = url === null ? undefined : page.csp?.gateSubresourceUrl(url);
    const requestUrl = gated?.url ?? url;
    if (requestUrl === null || gated?.blocked === true || (type !== "" && !image && !documentResourceType(type)) ||
        page.csp?.check("object", requestUrl).allowed === false) return finish(false);
    if (!image && page.csp?.check("frame", requestUrl).allowed === false) return finish(false, element === "embed");
    const credentials = page.credentialless === true;
    const network = credentials ? this.#topDocumentPartition().network : this.#network;
    let response: NetworkResponse;
    try {
      response = await network.request({
        url: requestUrl,
        ...(signal === undefined ? {} : { signal }),
        initiator: this.url,
        destination: element,
        mode: image ? "no-cors" : "navigate",
        credentials: "include",
        ...(credentials ? { credentiallessIframe: true } : {}),
        ...(this.serializedOrigin === "null" ? { opaqueInitiator: true } : {}),
        ...(this.#docPolicy === undefined ? {} : { referrerPolicy: this.#docPolicy }),
        ...(page.addressSpace === undefined ? {} : { initiatorAddressSpace: page.addressSpace }),
        ...(page.coep === undefined ? {} : { initiatorCoep: page.coep }),
        ...(page.coepReportOnly === undefined ? {} : { initiatorCoepReportOnly: page.coepReportOnly }),
        allowRedirect: (target) => current() &&
          page.csp?.check("object", target, undefined, { redirected: true }).allowed !== false &&
          (image || page.csp?.check("frame", target, undefined, { redirected: true }).allowed !== false),
      });
    } catch {
      return finish(false, element === "embed");
    }
    if (!current()) return false;
    if (!response.ok) return finish(false, element === "embed");
    if (image) {
      const decoded = await decodeImageBytesAsync(response.body);
      if (!current()) return false;
      if (decoded === undefined || decoded === null) return finish(false);
      this.#removeChild(owner);
      this.#embeddedImages.set(owner, decoded);
      this.#setEmbeddedContent(owner, decoded.intrinsicSize ?? { width: decoded.width, height: decoded.height });
      return finish(true);
    }
    const ancestors = this.#ancestorOriginChain(this);
    const supplied = mimeEssence(response.headers["content-type"]);
    const mime = embeddedResponseMime(response.headers, response.body);
    const attachment = isAttachment(response.headers);
    if (attachment || !documentResourceType(mime)) {
      if (element !== "object" || !attachment && mime !== "application/octet-stream" && !mime.startsWith("application/x-")) {
        return finish(false);
      }
      if (page.csp?.allowsSandbox("allow-downloads") === false) return finish(false);
      try {
        this.#saveDownload(response, null, requestUrl);
      } catch (error) {
        this.#deps.onDownload?.({ url: response.url, filename: attachmentFilename(response.headers) ?? "download.bin",
          path: "", bytes: 0, totalBytes: response.body.byteLength, state: "failed", error: String(error) });
      }
      if (children.has(owner)) return current();
      this.#embeddedImages.delete(owner);
      this.#setEmbeddedContent(owner, "document");
      const blank: NetworkResponse = {
        url: "about:blank", status: 200, ok: true, headers: { "content-type": "text/html" }, body: new Uint8Array(),
      };
      const loaded = await this.#commitEmbeddedDocument(owner, element, blank, ancestors, this.#embeddedViewport(owner), current);
      return loaded === "loaded" ? current() : finish(false);
    }
    if (!permitsEmbeddedNavigation(response.headers, response.url, ancestors)) {
      return finish(false, element === "embed");
    }
    this.#embeddedImages.delete(owner);
    this.#setEmbeddedContent(owner, "document");
    const viewport = this.#embeddedViewport(owner);
    const documentResponse = mime === supplied ? response : { ...response, headers: { ...response.headers, "content-type": mime } };
    const loaded = await this.#commitEmbeddedDocument(owner, element, documentResponse, ancestors, viewport, current);
    if (!current()) return false;
    if (loaded === "refused") return finish(false, element === "embed");
    if (loaded === "migrated") return true;
    if (mime === "image/svg+xml") await this.#resizeEmbeddedSvg(owner, children.get(owner));
    return finish(true);
  }

  async #commitEmbeddedDocument(
    owner: NodeId,
    element: EmbeddedResourceElement,
    response: NetworkResponse,
    ancestors: readonly string[],
    viewport: EngineViewport,
    current: () => boolean,
  ): Promise<"loaded" | "migrated" | "refused"> {
    const previous = this.#frames.get(owner);
    const policy = this.#page?.csp;
    const sandbox = policy?.sandboxTokens;
    const credentials = this.#page?.credentialless === true;
    if (previous instanceof BrowsingContext) {
      await previous.applyFrameViewport(viewport);
      if (!current()) return "refused";
      await previous.navigate(response.url, { initiator: this.url, navigationResponse: response }).catch(() => undefined);
      if (this.#frames.get(owner) instanceof IsolatedFrame) return "migrated";
      return previous.page?.url === response.url ? "loaded" : "refused";
    }
    if (previous instanceof IsolatedFrame) {
      await previous.applyFrameViewport(viewport);
      if (!current()) return "refused";
      const loaded = await previous.commitNavigation({ requestedUrl: response.url, response, credentialless: credentials, push: true })
        .catch(() => false);
      if (this.#frames.get(owner) instanceof BrowsingContext) return "migrated";
      return loaded && previous.url === response.url ? "loaded" : "refused";
    }
    if (shouldIsolateFrame(this.url, response.url)) {
      const remote = this.#createRemoteFrame(owner);
      this.#frames.set(owner, remote);
      const loaded = await remote.load({
        url: response.url, viewport, ancestorOrigins: ancestors, parentUrl: this.url, parentIsTopLevel: this.isTopLevel,
        navigationResponse: response, embeddingDestination: element, credentialless: credentials,
        ...(policy == null ? {} : { embeddingPolicy: { policies: policy.policies, documentUrl: policy.documentUrl } }),
        ...(sandbox === undefined ? {} : { sandboxTokens: [...sandbox] }),
      }).catch(() => false);
      if (!current() || !loaded) {
        if (this.#frames.get(owner) === remote) this.#removeChild(owner);
        else remote.dispose();
        return "refused";
      }
      return "loaded";
    }
    const child = this.#createLocalFrame(owner, viewport);
    const page = await child.#loadDocument(response.url, this.url, { navigationResponse: response }).catch(() => null);
    if (page === null || !current()) {
      child.dispose();
      return "refused";
    }
    this.#frames.set(owner, child);
    child.#adoptPage(page, true, undefined);
    await child.#loadChildren();
    return "loaded";
  }

  #createRemoteFrame(nodeId_: NodeId, transition?: FrameTransition): IsolatedFrame {
    const partition = this.#topDocumentPartition();
    const frame = new IsolatedFrame({
      ownerElement: nodeId_,
      windowName: transition?.source.windowName ?? this.#frameInitialName(nodeId_),
      ...(this.#deps.connectStoragePort === undefined ? {} : { connectStoragePort: this.#deps.connectStoragePort }),
      credentiallessPartition: () => partition.openPort(),
      onMessageOut: (frame, message, origin) => {
        if (this.#frames.get(nodeId_) === frame) this.deliverPreparedMessage(message, frame, origin);
        else disposeMessage(message.packet);
      },
      onHandoff: (frame, navigation) => this.#commitFrameHandoff(frame, navigation, transition),
      onHistory: (frame, step, operation) => {
        this.#recordFrameHistory(frame, step, operation, transition);
        if (operation === "initial") transition = undefined;
      },
      onHistoryDiscard: (frame, ids) => {
        if (this.#frames.get(nodeId_) !== frame) return;
        const removed = new Set(ids);
        this.#removeJointParts((part) =>
          "remoteEntry" in part && part.ref.deref() === frame && removed.has(part.remoteEntry.id));
      },
      onHistoryGo: (frame, delta) => {
        if (this.#frames.get(nodeId_) === frame) {
          const root = this.#historyRoot;
          root.#host.go(delta);
          if (!root.#jointRestoring) void root.drainIntents().catch(() => undefined);
        }
      },
      onFrame: (frame) => {
        if (this.#frames.get(nodeId_) === frame) this.#remoteFrameDirty = true;
      },
      // `target=_parent`/`_top` inside the remote frame navigates THIS
      // context (the embedder) — HTML §7.1.3.2 up-the-tree routing.
      onNavigateOut: (frame, navUrl, options, destination) => {
        if (this.#frames.get(nodeId_) !== frame) return;
        const receiver = destination === "top" ? this.#root : this;
        receiver.enqueueDocumentNavigation(navUrl, options, destination);
      },
      ...(this.#deps.onNewTab !== undefined ? { onNewTab: this.#deps.onNewTab } : {}),
      ...(this.#deps.oopif?.resources !== undefined
        ? { resources: this.#deps.oopif.resources }
        : {}),
      ...(this.#deps.oopif?.workerUrl !== undefined
        ? { workerUrl: this.#deps.oopif.workerUrl }
        : {}),
    });
    frame.setMemoryPressure(this.#background);
    frame.setHidden(this.#hidden);
    frame.setFrameImageRequestsActive(this.#frameImageRequestsActive);
    return frame;
  }

  #frameInitialName(owner: NodeId): string {
    const dom = this.#publishedDocument?.document.dom ?? this.#page?.runtime?.navigationDocument.dom ?? this.#page?.dom;
    return dom?.nodes.get(owner)?.attrs?.get("name") ?? "";
  }

  #createLocalFrame(nodeId_: NodeId, childViewport: EngineViewport, route?: BrowsingContextDeps["handoffNavigation"],
    windowName = this.#frameInitialName(nodeId_)): BrowsingContext {
    const context: BrowsingContext = new BrowsingContext({
      network: this.#network,
      localRegistry: this.#deps.localRegistry,
      sessionStores: this.#deps.sessionStores,
      ...(this.#deps.connectStoragePort === undefined ? {} : { connectStoragePort: this.#deps.connectStoragePort }),
      root: this.#root,
      parent: this,
      depth: this.#deps.depth + 1,
      ownerElement: nodeId_,
      frameName: windowName,
      handoffNavigation: (navigation, sandbox) => this.#frames.get(nodeId_) === context
        ? this.#commitRemoteHandoff(context, nodeId_, navigation, sandbox)
        : route?.(navigation, sandbox) ?? false,
      viewportFor: () => childViewport,
      ...(this.#deps.onNewTab !== undefined ? { onNewTab: this.#deps.onNewTab } : {}),
      ...(this.#deps.onOpenWindow !== undefined
        ? { onOpenWindow: this.#deps.onOpenWindow }
        : {}),
      ...(this.#deps.confirmLeave !== undefined ? { confirmLeave: this.#deps.confirmLeave } : {}),
      // Downloads bubble to the tab level — nested contexts share the sink.
      ...(this.#deps.downloadsDir !== undefined ? { downloadsDir: this.#deps.downloadsDir } : {}),
      ...(this.#deps.onDownload !== undefined ? { onDownload: this.#deps.onDownload } : {}),
      // Tab identity: a child's window.close()/opener acts on the WHOLE tab.
      ...(this.#deps.onCloseTab !== undefined ? { onCloseTab: this.#deps.onCloseTab } : {}),
      ...(this.#deps.onPostMessageRemote !== undefined
        ? { onPostMessageRemote: this.#deps.onPostMessageRemote }
        : {}),
      ...(this.#deps.onFocusRequest !== undefined
        ? { onFocusRequest: this.#deps.onFocusRequest }
        : {}),
      tabId: this.#deps.tabId ?? 0,
      openerTabId: this.#deps.openerTabId ?? null,
      scriptOpened: this.#deps.scriptOpened ?? false,
    });
    context.setMemoryPressure(this.#background);
    context.setHidden(this.#hidden);
    context.setFrameImageRequestsActive(this.#frameImageRequestsActive);
    return context;
  }

  #parkFrame(frame: FrameChild): void {
    const key = this.#history.current?.documentKey;
    if (key === undefined) return;
    if (frame instanceof BrowsingContext) frame.#parked = true;
    frame.setFrameImageRequestsActive(false);
    const parked = this.#parkedFrames.get(key) ?? new Set<FrameChild>();
    parked.add(frame);
    this.#parkedFrames.set(key, parked);
    this.#parkedRevision = -1;
  }

  #discardParkedFrames(key: number): void {
    const frames = this.#parkedFrames.get(key);
    this.#parkedFrames.delete(key);
    for (const frame of frames ?? []) frame.dispose();
  }

  #discardUnreferencedParkedFrames(): void {
    const root = this.#historyRoot;
    if (this.#parkedFrames.size === 0 || root.#jointRestoring || this.#parkedRevision === root.#jointRevision) return;
    this.#parkedRevision = root.#jointRevision;
    const needed = new Set<FrameChild>();
    for (const step of root.#jointLog) {
      for (const part of step.parts) {
        const frame = part.ref.deref();
        if (frame !== undefined) needed.add(frame);
      }
    }
    for (const [key, frames] of this.#parkedFrames) {
      for (const frame of frames) {
        if (!needed.has(frame)) {
          frames.delete(frame);
          frame.dispose();
        }
      }
      if (frames.size === 0) this.#parkedFrames.delete(key);
    }
  }

  #restoreParkedFrame(owner: NodeId, frame: FrameChild): boolean {
    const key = this.#history.current?.documentKey;
    const parked = key === undefined ? undefined : this.#parkedFrames.get(key);
    if (parked?.delete(frame) !== true) return false;
    const outgoing = this.#frames.get(owner);
    if (outgoing !== undefined && outgoing !== frame) this.#parkFrame(outgoing);
    this.#frames.set(owner, frame);
    if (frame instanceof BrowsingContext) frame.#parked = false;
    frame.setMemoryPressure(this.#background);
    frame.setHidden(this.#hidden);
    frame.setFrameImageRequestsActive(this.#frameImageRequestsActive);
    this.#remoteFrameDirty = true;
    return true;
  }

  async #commitFrameHandoff(frame: IsolatedFrame, handoff: FrameNavigationHandoff, transition?: FrameTransition): Promise<boolean> {
    const owner = frame.ownerElement;
    const embedding = this.#page;
    const frames = this.#frames;
    const signal = this.#iframeReconciliations.get(frames)?.get(owner)?.attempt?.signal;
    const current = () => !signal?.aborted && this.#frames === frames && frames.get(owner) === frame;
    if (embedding === null || !current()) return false;
    const node = (embedding.runtime?.navigationDocument.dom ?? embedding.dom).nodes.get(owner);
    const credentialless = this.#frameIsCredentialless(node?.attrs);
    if (credentialless !== (handoff.credentialless === true)) return false;
    const sandbox = intersectSandboxTokens(embedding.csp?.sandboxTokens, iframeSandboxTokens(node?.attrs));
    const kind = embeddedResourceElement(node) === undefined ? "frame" : "object";
    if (embedding.csp?.check(kind, handoff.requestedUrl).allowed === false) return false;
    const response = "response" in handoff ? handoff.response : undefined;
    const origin = siteIsolationKey(embedding.url);
    const destination = response?.url ?? handoff.requestedUrl;
    if (shouldIsolateFrame(embedding.url, destination)) {
      return this.#commitRemoteHandoff(frame, owner, handoff, sandbox, transition);
    }
    if (response !== undefined) {
      if (!canRejoinFrame(embedding.url, response, sandbox) ||
        embedding.csp?.check(kind, response.url).allowed === false) return false;
      if (response.setCookieHeaders !== undefined) {
        const network = credentialless ? this.#topDocumentPartition().network : this.#network;
        network.jar.storeFromSetCookie(response.url, response.setCookieHeaders);
      }
    } else if (origin === null || siteIsolationKey(handoff.requestedUrl) !== origin ||
      (sandbox !== undefined && !sandbox.has("allow-same-origin"))) {
      return false;
    }
    let forwarded = false;
    const child = this.#createLocalFrame(owner, this.#frameViewport(embedding, owner), async (navigation) => {
      if (canRejoinFrame(embedding.url, navigation.response, sandbox)) return false;
      if (!current() ||
        embedding.csp?.check(kind, navigation.response.url).allowed === false) return true;
      forwarded = shouldIsolateFrame(embedding.url, navigation.response.url) &&
          siteIsolationKey(frame.url) !== siteIsolationKey(navigation.response.url)
        ? await this.#commitRemoteHandoff(frame, owner, navigation, sandbox, transition)
        : await frame.commitNavigation(navigation);
      return true;
    }, frame.windowName);
    const lifetime = signal === undefined ? child.#lifetime.signal : AbortSignal.any([child.#lifetime.signal, signal]);
    const loading = { navigationSignal: lifetime, documentLoadSignal: lifetime };
    const page = await ("response" in handoff
      ? child.#loadDocument(handoff.response.url, embedding.url, { ...loading, navigationResponse: handoff.response })
      : child.#loadDocument(handoff.requestedUrl, handoff.initiator, {
          ...handoff.options,
          ...loading,
          ...(handoff.referrer !== undefined ? { navigationReferrer: handoff.referrer } : {}),
          ...(handoff.redirectLimit !== undefined ? { redirectLimit: handoff.redirectLimit } : {}),
        })).catch(() => null);
    if (page === null || !current()) {
      child.dispose();
      return forwarded;
    }
    await this.#adoptRejoinedFrame(frame, child, page, transition?.push ?? handoff.push, signal, transition?.source);
    return true;
  }

  #retireFrame(source: FrameChild): void {
    if (source instanceof IsolatedFrame ? source.historyStep !== undefined : source.#history.current !== undefined) this.#parkFrame(source);
    else source.dispose();
  }

  async #adoptRejoinedFrame(frame: IsolatedFrame, child: BrowsingContext, page: PageState, push: boolean,
    signal?: AbortSignal, source: FrameChild = frame): Promise<void> {
    const frames = this.#frames;
    this.#retireFrame(source);
    frames.set(frame.ownerElement, child);
    child.#adoptPage(page, push, undefined, source);
    await child.#loadChildren();
    await this.#resizeEmbeddedSvg(frame.ownerElement, child);
    await this.#updateChildBitmaps();
    if (!signal?.aborted && this.#frames === frames && frames.get(frame.ownerElement) === child) {
      this.#discardInitialFrame(frames, frame.ownerElement);
      this.#page?.runtime?.dispatchElementEvent?.(frame.ownerElement, "load");
    }
  }

  #frameViewport(page: PageState, owner: NodeId, tree = page.fragmentTree): EngineViewport {
    let boxes = this.#frameContentBoxes.get(tree);
    if (boxes === undefined) {
      const content = new Map<NodeId, Rect>();
      for (const fragment of tree.fragments.values()) {
        if (this.#ownsEmbeddedResource(page.dom.nodes.get(fragment.node)) && !content.has(fragment.node)) {
          content.set(fragment.node, fragment.box.contentBox);
        }
      }
      this.#frameContentBoxes.set(tree, content);
      boxes = content;
    }
    const rect = boxes.get(owner);
    return normalizeViewport({
      width: rect === undefined ? 300 : Math.max(1, Math.round(rect.width)),
      height: rect === undefined ? 150 : Math.max(1, Math.round(rect.height)),
    }, page.viewport, 1);
  }

  async #syncChildViewports(): Promise<boolean> {
    const page = this.#page;
    if (page === null) return false;
    let changed = false;
    const remote: Promise<boolean>[] = [];
    for (const [owner, child] of this.#frames) {
      if (!this.#frameConnected(owner)) continue;
      const viewport = this.#frameViewport(page, owner);
      if (child instanceof IsolatedFrame) {
        remote.push(child.applyFrameViewport(viewport));
      } else if (await child.applyFrameViewport(viewport)) {
        changed = true;
      }
    }
    const resized = await Promise.all(remote);
    return changed || resized.some(Boolean);
  }

  async #commitRemoteHandoff(
    context: FrameChild,
    owner: NodeId,
    handoff: FrameNavigationHandoff,
    sandbox: ReadonlySet<string> | undefined,
    transition: FrameTransition = { source: context, push: handoff.push },
  ): Promise<boolean> {
    const embedding = this.#page;
    const frames = this.#frames;
    const signal = this.#iframeReconciliations.get(frames)?.get(owner)?.attempt?.signal;
    const target = "response" in handoff ? handoff.response.url : handoff.requestedUrl;
    if (embedding === null || signal?.aborted || frames.get(owner) !== context ||
        ("response" in handoff && !handoff.response.ok) || !shouldIsolateFrame(embedding.url, target)) return false;
    const ownerNode = (embedding.runtime?.navigationDocument.dom ?? embedding.dom).nodes.get(owner);
    const credentialless = this.#frameIsCredentialless(ownerNode?.attrs);
    const element = embeddedResourceElement(ownerNode);
    if (credentialless !== (handoff.credentialless === true)) return true;
    if (embedding.csp?.check(element === undefined ? "frame" : "object", target).allowed === false) return true;
    const remote = this.#createRemoteFrame(owner, transition);
    frames.set(owner, remote);
    const withdraw = (): void => {
      if (this.#frames === frames && frames.get(owner) === remote && remote.historyStep === undefined) {
        frames.set(owner, context);
        remote.dispose();
      }
    };
    signal?.addEventListener("abort", withdraw, { once: true });
    try {
      await remote.load({
        url: target,
        ...("response" in handoff ? { navigationResponse: handoff.response } : {
          navigationOptions: { ...handoff.options, initiator: handoff.initiator,
            ...(handoff.referrer !== undefined ? { navigationReferrer: handoff.referrer } : {}),
            ...(handoff.redirectLimit !== undefined ? { redirectLimit: handoff.redirectLimit } : {}) },
        }),
        ...(embedding.coep !== undefined ? { initiatorCoep: embedding.coep } : {}),
        ...(embedding.coepReportOnly !== undefined ? { initiatorCoepReportOnly: embedding.coepReportOnly } : {}),
        parentUrl: embedding.url,
        parentIsTopLevel: this.isTopLevel,
        viewport: this.#frameViewport(embedding, owner),
        ancestorOrigins: this.#ancestorOriginChain(this),
        ...(element === undefined ? {} : { embeddingDestination: element }),
        ...(element === undefined || embedding.csp == null ? {} : {
          embeddingPolicy: { policies: embedding.csp.policies, documentUrl: embedding.csp.documentUrl },
        }),
        credentialless,
        ...(sandbox !== undefined ? { sandboxTokens: [...sandbox] } : {}),
      });
    } catch {
      withdraw();
    } finally {
      signal?.removeEventListener("abort", withdraw);
    }
    const current = () => this.#frames === frames && frames.get(owner) === remote;
    if (remote.historyStep === undefined || !current()) {
      if (current()) withdraw();
      else if (frames.get(owner) !== context && remote.historyStep === undefined) remote.dispose();
      return true;
    }
    this.#retireFrame(transition.source);
    await this.#resizeEmbeddedSvg(owner, remote);
    await this.#updateChildBitmaps();
    if (!signal?.aborted && current()) {
      this.#discardInitialFrame(frames, owner);
      this.#page?.runtime?.dispatchElementEvent?.(owner, "load");
    }
    return true;
  }

  /**
   * Spawn + load the child context for one iframe element: sandbox tokens,
   * laid-out size as its viewport, `src`/`srcdoc`/`about:blank` resolution,
   * nested contexts, then the element's `load` event.
   */
  async #loadOneChild(nodeId_: NodeId, node: { attrs?: ReadonlyMap<string, string> }, signal?: AbortSignal): Promise<void> {
    const page = this.#page;
    if (page === null || signal?.aborted) return;
    const frames = this.#frames;
    const owns = (child: FrameChild) => this.#frames === frames && frames.get(nodeId_) === child;
    const sandboxTokens = intersectSandboxTokens(page.csp?.sandboxTokens, iframeSandboxTokens(node.attrs));
    const childViewport = this.#frameViewport(page, nodeId_);
    const src = node.attrs?.get("src");
    const srcdoc = node.attrs?.get("srcdoc");
    const referrerPolicy = node.attrs?.get("referrerpolicy");
    const initiator = this.#history.current?.url ?? page.url;
    const baseUrl = documentBaseUrl(page.runtime?.navigationDocument.dom ?? page.dom, initiator);
    const resolved = srcdoc !== undefined
      ? "about:srcdoc"
      : resolveNavigationTarget(src ?? "about:blank", baseUrl);
    this.#frameSignatures.set(nodeId_, this.#childSignature(node, baseUrl));
    // RFC 0030 site isolation: a cross-origin child document runs in its own
    // worker — the parent keeps only a port-backed WindowProxy + a composited
    // bitmap. srcdoc/about:blank inherit the embedder's origin — never
    // isolated (HTML §7.4.1).
    if (srcdoc === undefined && shouldIsolateFrame(initiator, resolved)) {
      // RFC 0027 `frame-src`: the parent's CSP gates even remote children.
      const parentCsp = page.csp ?? null;
      if (parentCsp !== null && !parentCsp.check("frame", resolved).allowed) return;
      const remote = this.#createRemoteFrame(nodeId_);
      frames.set(nodeId_, remote);
      try {
        const ok = await remote.load({
          url: resolved,
          viewport: childViewport,
          parentUrl: initiator,
          parentIsTopLevel: this.isTopLevel,
          ancestorOrigins: this.#ancestorOriginChain(this),
          credentialless: this.#frameIsCredentialless(node.attrs),
          ...(referrerPolicy === undefined ? {} : { referrerPolicy }),
          ...(page.addressSpace !== undefined ? { initiatorAddressSpace: page.addressSpace } : {}),
          ...(sandboxTokens !== undefined ? { sandboxTokens: [...sandboxTokens] } : {}),
          ...(page.coep !== undefined && page.coep !== "unsafe-none"
            ? { initiatorCoep: page.coep }
            : {}),
          ...(page.coepReportOnly !== undefined ? { initiatorCoepReportOnly: page.coepReportOnly } : {}),
        });
        if (signal?.aborted) return;
        if (!ok) {
          if (owns(remote)) frames.delete(nodeId_);
          remote.dispose();
          return;
        }
      } catch {
        if (signal?.aborted) return;
        if (owns(remote)) frames.delete(nodeId_);
        remote.dispose();
        return;
      }
      this.#discardInitialFrame(frames, nodeId_);
      if (owns(remote)) this.#page?.runtime?.dispatchElementEvent?.(nodeId_, "load");
      else if (remote.historyStep === undefined) remote.dispose();
      return;
    }
    const initials = this.#initialFrames.get(frames);
    const initial = srcdoc === undefined && resolved === "about:blank" ? initials?.get(nodeId_) : undefined;
    if (initial !== undefined) initials?.delete(nodeId_);
    const child = initial?.context ?? this.#createLocalFrame(nodeId_, childViewport);
    frames.set(nodeId_, child);
    // A failed child document must NOT fail the parent navigation — a real
    // browser paints an error frame. Blank stays composited as no-bitmap.
    try {
      if (initial === undefined) {
        await child.navigate(resolved, {
          initiator,
          ...(srcdoc !== undefined ? { srcdocHtml: srcdoc } : {}),
          ...(referrerPolicy === undefined ? {} : { referrerPolicy }),
          ...(page.coep !== undefined && page.coep !== "unsafe-none"
            ? { initiatorCoep: page.coep }
            : {}),
        });
      } else {
        const childPage = await initial.page;
        if (childPage !== null && owns(child) && child.page === null) {
          child.#adoptPage(childPage, true, undefined);
          await child.applyFrameViewport(childViewport);
          if (!signal?.aborted) await child.#loadChildren();
        }
      }
    } catch {
      return;
    }
    // `load` on the iframe element once the child document boots.
    if (!signal?.aborted && owns(child)) {
      this.#discardInitialFrame(frames, nodeId_);
      this.#page?.runtime?.dispatchElementEvent?.(nodeId_, "load");
    }
  }

  /**
   * `src`/`srcdoc` attribute drift re-navigates the child (HTML §4.8.5 —
   * setting `src` is a full navigation of the nested navigable). srcdoc
   * reloads the inline document; src pushes a history entry in the child.
   */
  async #reloadChild(nodeId_: NodeId, node: { attrs?: ReadonlyMap<string, string> }, child: FrameChild, signal?: AbortSignal): Promise<void> {
    const page = this.#page;
    if (page === null || signal?.aborted) return;
    const initiator = this.#history.current?.url ?? page.url;
    const baseUrl = documentBaseUrl(page.runtime?.navigationDocument.dom ?? page.dom, initiator);
    const srcdoc = node.attrs?.get("srcdoc");
    const src = node.attrs?.get("src");
    this.#frameSignatures.set(nodeId_, this.#childSignature(node, baseUrl));
    const referrerPolicy = node.attrs?.get("referrerpolicy");
    const options = { initiator, replaceLoadingDocument: true, ...(referrerPolicy === undefined ? {} : { referrerPolicy }) };
    if (child instanceof IsolatedFrame) {
      child.setCredentiallessMode(this.#frameIsCredentialless(node.attrs));
      const target = resolveNavigationTarget(src ?? "about:blank", baseUrl);
      if (srcdoc !== undefined || target === "about:blank") {
        child.cancelPendingNavigation();
        const context = this.#createLocalFrame(nodeId_, this.#frameViewport(page, nodeId_), undefined, child.windowName);
        const lifetime = signal === undefined ? context.#lifetime.signal : AbortSignal.any([context.#lifetime.signal, signal]);
        const document = await context.#loadDocument(srcdoc !== undefined ? "about:srcdoc" : target, initiator, {
          navigationSignal: lifetime,
          documentLoadSignal: lifetime,
          ...(srcdoc === undefined ? {} : { srcdocHtml: srcdoc }),
        }).catch(() => null);
        if (document !== null && !signal?.aborted && this.#frames.get(nodeId_) === child) {
          await this.#adoptRejoinedFrame(child, context, document, true, signal);
        } else {
          context.dispose();
        }
        return;
      }
      try {
        const tokens = intersectSandboxTokens(page.csp?.sandboxTokens, iframeSandboxTokens(node.attrs));
        await child.navigate(target, options,
          tokens === undefined ? null : [...tokens]);
      } catch {
        return;
      }
      if (!signal?.aborted && this.#frames.get(nodeId_) === child) {
        this.#discardInitialFrame(this.#frames, nodeId_);
        this.#page?.runtime?.dispatchElementEvent?.(nodeId_, "load");
      }
      return;
    }
    try {
      if (srcdoc !== undefined) {
        await child.navigate("about:srcdoc", { ...options, srcdocHtml: srcdoc,
          ...(child.url === "about:srcdoc" ? { push: false } : {}) });
      } else {
        const resolved = resolveNavigationTarget(src ?? "about:blank", baseUrl);
        const origin = this.serializedOrigin;
        const sameAddress = child.url === resolved && origin !== "null" && origin === child.serializedOrigin;
        await child.navigate(resolved, sameAddress ? { ...options, push: false } : options);
      }
    } catch {
      return;
    }
    // Each nested navigation fires `load` on the iframe element (spec).
    if (!signal?.aborted && this.#frames.get(nodeId_) === child) {
      this.#discardInitialFrame(this.#frames, nodeId_);
      this.#page?.runtime?.dispatchElementEvent?.(nodeId_, "load");
    }
  }

  /** Parent-chain reachability — a detached iframe's context dies. */
  #frameConnected(nodeId_: NodeId, dom = this.#page?.dom, documentTree = false): boolean {
    if (dom === undefined) return false;
    let cur: NodeId | null | undefined = nodeId_;
    const seen = new Set<NodeId>();
    while (cur !== null && cur !== undefined) {
      if (seen.has(cur)) return false;
      seen.add(cur);
      if (cur === dom.root) return true;
      const node = dom.nodes.get(cur);
      if (cur !== nodeId_) {
        const element = embeddedResourceElement(node);
        if (node?.tag === "template" || documentTree && node?.tag === "#shadow-root") return false;
        if (element === "embed" || (element === "object" && node?.embeddedContent !== undefined)) return false;
      }
      cur = node?.parent;
    }
    return false;
  }

  #removeChild(owner: NodeId): void {
    const gone = this.#frames.get(owner);
    this.#discardInitialFrame(this.#frames, owner);
    this.#frames.delete(owner);
    this.#frameWindows.get(this.#frames)?.delete(owner);
    this.#embeddedImages.delete(owner);
    this.#frameImages.delete(owner);
    if (gone === undefined) return;
    gone.dispose();
    const path = [...this.#jointPath, owner].join(",");
    const documentKey = this.#history.current?.documentKey;
    const parked = documentKey === undefined ? undefined : this.#parkedFrames.get(documentKey);
    for (const candidate of parked ?? []) {
      const element = candidate instanceof IsolatedFrame ? candidate.ownerElement : candidate.#deps.ownerElement;
      if (element === owner) {
        parked?.delete(candidate);
        candidate.dispose();
      }
    }
    this.#removeJointParts((part) => part.path.join(",") === path && part.documentKey === documentKey);
  }

  /**
   * Frame-tree reconciliation after guest mutation (RFC 0013): diff the live
   * DOM's iframe set against live children — new elements load, detached
   * elements die, `src`/`srcdoc` drift re-navigates. Returns repaint-needed.
   */
  async #syncFrames(childChanged = false): Promise<boolean> {
    const page = this.#page;
    if (page === null) return false;
    const dom = page.dom;
    let changed = childChanged || this.#remoteFrameDirty;
    this.#remoteFrameDirty = false;
    for (const nodeId_ of new Set([...this.#frames.keys(), ...this.#frameSignatures.keys()])) {
      const n = dom.nodes.get(nodeId_);
      const frame = this.#frames.get(nodeId_);
      if (frame instanceof IsolatedFrame && n?.tag === "iframe") {
        frame.setCredentiallessMode(this.#frameIsCredentialless(n.attrs));
      }
      if (!this.#ownsEmbeddedResource(n) || !this.#frameConnected(nodeId_)) {
        this.#removeChild(nodeId_);
        this.#frameSignatures.delete(nodeId_);
        this.#setEmbeddedContent(nodeId_, undefined);
        changed = true;
      }
    }
    const owners = this.#frameOwners(page);
    if (owners.length && await this.#loadFrameResources(dom, owners)) changed = true;
    if (changed) {
      this.#refreshWindowFrameIndices(this.#host.navigationDocument);
      await this.#updateChildBitmaps();
    }
    this.#discardUnreferencedParkedFrames();
    return changed;
  }

  async #updateChildBitmaps(): Promise<void> {
    await this.#refreshFrameImages();
    const page = this.#page;
    if (page === null) return;
    if (page.media?.isPlaying() === true) {
      this.#page = withFrameFields(page, { frameImages: this.#frameImages, childImagesChanged: true, pumpPaintPending: true });
      return;
    }
    this.#page = await (refreshFramePixels(page, this.viewport, this.#frameImages) ??
      repaintPage(page, this.viewport, page.focus, page.runtime?.scrollState?.().y ?? page.scrollY, { frameImages: this.#frameImages }));
  }

  #localFrameImage(page: PageState | null): DecodedImage | undefined {
    if (page === null) return undefined;
    const raster = page.raster;
    if (raster == null) return undefined;
    page.softwarePixels?.pinRaster();
    const cached = this.#localFrameImages.get(raster.pixels);
    if (cached !== undefined) return cached;
    const image = { width: raster.w, height: raster.h, pixels: raster.pixels };
    this.#localFrameImages.set(raster.pixels, image);
    return image;
  }

  async #refreshFrameImages(): Promise<void> {
    const request = ++this.#frameImageRequest;
    const frames = this.#frames;
    const images = new Map(this.#embeddedImages);
    for (const [nodeId_, child] of frames) {
      const localImage = child instanceof BrowsingContext ? this.#localFrameImage(child.#page) : undefined;
      if (localImage !== undefined) {
        images.set(nodeId_, localImage);
        continue;
      }
      const png = child.framePngBytes;
      if (png === undefined || png.byteLength === 0) continue;
      let job = this.#remoteImages.get(png);
      if (!job) {
        job = decodeImageBytesAsync(png);
        this.#remoteImages.set(png, job);
      }
      const decoded = await job;
      if (decoded != null && frames.get(nodeId_) === child) images.set(nodeId_, decoded);
      else if (!decoded) this.#remoteImages.delete(png);
    }
    if (this.#frames === frames && this.#frameImageRequest === request) this.#frameImages = images;
  }

  /** Public entry: after the page is adopted, load its iframe children. */
  async loadChildrenAndRepaint(): Promise<PageFrame | null> {
    if (this.#page === null) return null;
    await this.#loadChildren();
    return this.#page.frame;
  }

  async back(): Promise<PageFrame | null> {
    return this.#traverseJoint(-1);
  }

  async forward(): Promise<PageFrame | null> {
    return this.#traverseJoint(1);
  }

  async reload(init: NavigationInit = {}): Promise<PageFrame | null> {
    const entry = this.#history.current;
    const target = entry?.url ?? this.#page?.url;
    if (target === undefined) return null;
    if (!this.confirmCrossDocumentLeave()) {
      return this.#page?.frame ?? null;
    }
    const initialScrollY = this.#host.scrollRestoration === "auto"
      ? this.#page?.runtime?.scrollState?.().y ?? this.#page?.scrollY ?? entry?.scrollY ?? 0
      : 0;
    const historyRestore = entry === undefined ? undefined : { ...entry, initialScrollY };
    this.#stashOutgoing(false);
    if (entry !== undefined) this.#history.dropRetained(entry.documentKey);
    const upload = entry === undefined ? undefined : this.#uploadedDocuments.get(entry.documentKey);
    const page = upload === undefined
      ? await this.#loadDocument(target, entry?.srcdoc?.requestUrl ?? init.initiator ?? "about:blank", {
          ...init,
          ...(entry?.srcdoc === undefined ? {} : { srcdocHistory: entry.srcdoc }),
          ...(historyRestore !== undefined ? { historyRestore } : {}),
        })
      : await this.#renderUploadedDocument(upload, target, historyRestore);
    if (page === null) return this.#page?.frame ?? null; // attachment ⇒ stay
    this.#adoptPage(page, false, undefined);
    await this.#loadChildren();
    this.#notifyFrameLoad();
    return this.#drainNavigationIntents(this.#page?.frame ?? null);
  }

  #notifyFrameLoad(): void {
    const { parent, ownerElement } = this.#deps;
    if (parent !== null && ownerElement !== undefined && parent.#frames.get(ownerElement) === this &&
        parent.#frameConnected(ownerElement)) {
      parent.#page?.runtime?.dispatchElementEvent?.(ownerElement, "load");
    }
  }

  /**
   * Session persistence: export the TOP-LEVEL context's history as data —
   * the shell writes it to disk across restarts. Nested-frame steps don't
   * serialize (their contexts die with the parent document anyway; on
   * restore the fresh document rebuilds its frames).
   */
  exportHistory(): SessionHistorySnapshot {
    const snapshot = this.#history.snapshot();
    const entry = snapshot.entries[snapshot.index];
    if (entry === undefined || this.#page === null) return snapshot;
    const entries = [...snapshot.entries];
    entries[snapshot.index] = { ...entry, scrollY: this.#page.scrollY };
    return { ...snapshot, entries };
  }

  get hasNestedHistory(): boolean {
    return this.#jointLog.length !== this.#history.length || this.#jointCursor !== this.#history.index;
  }

  get historyRevision(): number {
    return this.#history.revision;
  }

  exportUploadedDocuments(): readonly (readonly [number, string])[] {
    return [...this.#uploadedDocuments];
  }

  /**
   * Restore a persisted history and reload the current entry — documents
   * come back FRESH (retained pages/VMs don't serialize; honest boundary:
   * this is a reload-restore, not Firefox-style SHIP serialization). The
   * joint log rebuilds one step per entry so `history.length` and joint
   * traversal stay consistent.
   */
  async importHistory(snapshot: SessionHistorySnapshot, recovery?: {
    readonly uploads?: readonly (readonly [number, string])[];
    readonly scrollY: number;
    readonly skipReload: boolean;
    readonly original?: NetworkResponse;
    readonly migration?: true;
  }, credentiallessRestore?: boolean): Promise<PageFrame | null> {
    this.#history.restore(snapshot);
    this.#uploadedDocuments.clear();
    if (recovery?.uploads !== undefined) {
      const uploads = new Map(recovery.uploads);
      this.#history.entries.forEach((entry, index) => {
        const html = uploads.get(snapshot.entries[index]!.docKey);
        if (html !== undefined) this.#uploadedDocuments.set(entry.documentKey, html);
      });
    }
    const root = this.#historyRoot;
    if (this === root) {
      root.#jointLog = this.#history.entries.map((entry) => ({
        id: root.#nextJointId++,
        parts: [{ ref: new WeakRef(this), path: [], entry }],
      }));
      root.#jointCursor = this.#history.index;
      this.#broadcastHistoryLength();
    }
    const entry = this.#history.current;
    if (entry === undefined) return this.#page?.frame ?? null;
    if (recovery?.migration) return null;
    let page = recovery?.skipReload === true ? null : recovery?.original?.url === entry.url
      ? await this.#loadDocument(entry.url, "about:blank", { navigationResponse: recovery.original })
      : await this.#loadHistoryDocument(entry, recovery !== undefined, credentiallessRestore);
    if (page === null && recovery !== undefined) {
      page = await loadHtmlDocument(
        "<!doctype html><meta charset=utf-8><title>Renderer stopped</title><h1>Renderer stopped</h1><p>Reload this tab to try again.</p>",
        entry.url, this.viewport, {
          runScripts: false, sandboxTokens: new Set(), nativeSurface: this.#deps.nativeSurface === true,
        },
      );
    }
    if (page === null) return this.#page?.frame ?? null;
    this.#adoptPage(page, false, undefined);
    // adoptPage→replaceCurrent just refreshed the current entry's title; the
    // joint part for it must point at the REPLACED entry object.
    this.#refreshJointEntry(this.#history.current!);
    const scrollY = recovery?.skipReload === true ? 0 : recovery?.scrollY ??
      (this.#host.scrollRestoration === "auto" ? entry.scrollY : 0);
    if (scrollY !== 0) {
      this.#page = await repaintPage(page, this.viewport, page.focus, scrollY);
    }
    await this.#loadChildren();
    return this.#drainNavigationIntents(this.#page?.frame ?? null);
  }
}


