import { nodeId, selectDisplayOption, selectOptions, textControlKind, textControlValueOf } from "@browser-engine/ir";
import { renderTracing, traceRenderPhase } from "./render-trace.js";
import { controlDisabled } from "@browser-engine/cascade";

import {
  DEFAULT_APP_VIEWPORT,
  normalizeViewport,
  viewportChanged,
  type EngineViewport,
} from "./host-api.js";
import {
  LocalStorageRegistry,
  SessionHistory,
  SessionHost,
  SessionStorageRegistry,
  isSupersededNavigation,
  type SessionHistorySnapshot,
  type SessionStorageSnapshot,
  type StorageArea,
} from "./session.js";
import { BrowsingContext, type DownloadedFile } from "./browsing-context.js";
import { BrowserLocalStorage, connectStoragePort as attachStoragePort, type StoragePortConnector } from "./local-storage.js";
import type { ClipboardAction, EditCompositionRequest, NewTabRequest, PointerButtonCode, PointerPhase, TextEditorState, TouchPhase } from "@browser-engine/ipc";
import { crossesOpenerBoundary, type AuxiliaryWindowUpdate, type LoadNavigationOptions, type NewTabInit,
  type WindowMessageTransfer, type WindowOpenerPolicy } from "./session.js";
import { AuxiliaryWindows } from "./auxiliary-windows.js";
import { createBrowserNetworkStack, type BrowserNetworkStack, type CookieJar } from "@browser-engine/guest";
import { disposeMessage, ServiceWorkerRegistry, SharedWorkerRegistry } from "@browser-engine/cli/runtime";
import { fetchServiceWorkerScript, type OpenerPolicyInfo, type PageRuntime } from "./engine-runtime.js";
import type { EditFocus } from "./focus-overlay.js";
import type { KeyInputOptions } from "./shell-protocol.js";
import {
  applyFocus,
  applyTextEdit,
  canReuseScrollLayout,
  clampHorizontalScroll,
  clampVerticalScroll,
  editableHitFromPoint,
  findLinkHref,
  hitTestPage,
  repaintPage,
  fastScrollPaint,
  resolveNavigationTarget,
  tagOf,
  withFrameFields,
  type EditableHit,
  type PageFrame,
  type PageState,
} from "./page.js";

export interface HitInfo {
  readonly x: number;
  readonly y: number;
  readonly nodeId: string | null;
  readonly tag: string | null;
  readonly href: string | null;
  readonly cursor: "default" | "pointer" | "text";
  readonly editable: EditableHit | null;
}

export interface ClickResult {
  readonly hit: HitInfo;
  readonly navigated: boolean;
  readonly frame: PageFrame;
  readonly editable: EditableHit | null;
  readonly editor?: TextEditorState | null;
}

export interface TabSnapshot {
  readonly id: number;
  readonly title: string;
  readonly url: string;
  readonly active: boolean;
}

export interface TypeOptions {
  readonly caret?: number;
  readonly selStart?: number;
  readonly selEnd?: number;
  readonly preview?: boolean;
}

interface PointerInputOptions extends Pick<KeyInputOptions, "shiftKey" | "ctrlKey" | "altKey" | "metaKey"> {
  readonly pointerType?: "mouse" | "pen" | "touch";
  readonly pointerId?: number;
  readonly button?: PointerButtonCode;
  readonly pressure?: number;
  readonly tangentialPressure?: number;
  readonly tiltX?: number;
  readonly tiltY?: number;
  readonly twist?: number;
  readonly radiusX?: number;
  readonly radiusY?: number;
  readonly rotationAngle?: number;
}

interface PressedPointer {
  readonly document: WeakRef<PageState["dom"]>;
  readonly button: PointerButtonCode;
  readonly pointerType: NonNullable<PointerInputOptions["pointerType"]>;
  readonly staticTarget: string | null;
}

const EMPTY_HIT = (x: number, y: number): HitInfo => ({
  x,
  y,
  nodeId: null,
  tag: null,
  href: null,
  cursor: "default",
  editable: null,
});

/**
 * A browser tab (RFC 0004+0010+0013): the ROOT browsing context plus the
 * shell's input surface — viewport, hit-testing, clicks, text editing. All
 * navigation/session semantics live in {@link BrowsingContext}; nested
 * iframes get contexts of the same class (see `ctx.frames`).
 */
export class TabSession {
  #disposed = false;
  /** The root browsing context — top-level document, iframe parent chain ends here. */
  #ctx: BrowsingContext;
  // RFC 0034: one registry per tab session → SW registrations survive
  // navigations inside the tab; the registry is the stack's intercept seam.
  #swRegistry: ServiceWorkerRegistry;
  // RFC 0042: shared workers live per-tab-stack — every document + iframe
  // in the context tree shares the realms; navigations keep them alive.
  #sharedWorkers = new SharedWorkerRegistry();
  #network: BrowserNetworkStack;
  #sessionStores: SessionStorageRegistry;
  #localRegistry: LocalStorageRegistry;
  #viewport: EngineViewport = { ...DEFAULT_APP_VIEWPORT };
  #scrollInput: { dom: WeakRef<PageState["dom"]>; x: number; y: number; remainderX: number; remainderY: number } | undefined;
  readonly #pressedPointers = new Map<string, PressedPointer>();
  readonly #pressedTouches = new Map<number, PressedPointer>();
  #cutKeyUp: { readonly id: string; readonly detail: Parameters<NonNullable<PageRuntime["ui"]>["key"]>[0] } | null = null;
  #id: number;
  readonly #auxiliaryWindows: AuxiliaryWindows | undefined;
  readonly #originalOpenerId: number | null;
  readonly #revokedAuxiliarySenders = new Set<number>();
  #documentOpenerPolicy: WindowOpenerPolicy | null = null;
  /** The tab strip installs this to give `target=_blank`/`window.open`/named
   *  targets a real new tab. */
  onNewTab:
    | ((
        url: string,
        init?: NewTabInit,
      ) => void)
    | null = null;
  /**
   * The chrome-level beforeunload prompt (HTML §5.11): consulted only when
   * guest code canceled `beforeunload` — `false` aborts the navigation.
   */
  confirmBeforeLeave: (() => boolean) | null = null;
  /** `_blank`/`window.open` targets with no handler queue here for the host. */
  #newTabRequests: NewTabRequest[] = [];
  /**
   * Where `a[download]`/`Content-Disposition: attachment` payloads land.
   * null ⇒ downloads stay suppressed (pre-download-subsystem behavior).
   */
  downloadsDir: string | null = null;
  /** Chrome notification once a download hits disk. */
  onDownload: ((file: DownloadedFile) => void) | null = null;
  /** Download lifecycle events queue here for the wire (worker → shell). */
  #downloadEvents: DownloadedFile[] = [];
  /** `window.close()` on a script-opened tab sets this for the shell drain. */
  #closeRequested = false;
  onWindowMessage: ((transfer: WindowMessageTransfer) => void) | null = null;
  /** `window.focus()` targets (own or remote tab ids) for the shell. */
  #focusRequests: number[] = [];
  #auxiliaryCloseRequests: string[] = [];

  /**
   * `identity` wires the cross-tab machinery: `openerTabId` feeds
   * `window.opener`, `scriptOpened` gates `window.close()` (spec: only
   * script-created contexts are script-closable).
   */
  constructor(
    id = 1,
    localRegistry?: LocalStorageRegistry,
    identity?: {
      openerTabId?: number | null;
      openerDisowned?: boolean;
      windowName?: string;
      scriptOpened?: boolean;
      browserManaged?: boolean;
      sandboxTokens?: string;
      openerInfo?: OpenerPolicyInfo;
    },
    hsts?: import("@browser-engine/guest").HstsStore,
    swCachesDir?: string,
    jar?: CookieJar,
    nativeSurface = false,
    storage?: { readonly sessionStores: SessionStorageRegistry; readonly connectStoragePort?: StoragePortConnector },
    private readonly routing?: {
      readonly route: (navigation: import("./site-isolation.js").FrameRequestHandoff) => boolean;
      readonly transferring: () => boolean;
    },
  ) {
    this.#id = id;
    this.#originalOpenerId = identity?.openerTabId ?? null;
    this.#auxiliaryWindows = identity?.browserManaged === true ? new AuxiliaryWindows(id, transfer => {
      if (this.onWindowMessage === null) disposeMessage(transfer.message.packet);
      else this.onWindowMessage(transfer);
    }, tabId => { this.#focusRequests.push(tabId); }, referenceId => { this.#auxiliaryCloseRequests.push(referenceId); }) : undefined;
    this.#localRegistry = localRegistry ?? new LocalStorageRegistry();
    this.#sessionStores = storage?.sessionStores ?? new SessionStorageRegistry();
    const connectStoragePort = storage?.connectStoragePort ?? (() => {
      const local = new BrowserLocalStorage(this.#localRegistry);
      const session = new BrowserLocalStorage(this.#sessionStores);
      const connect: StoragePortConnector = port => attachStoragePort(port, local, session, this.#network.jar);
      return connect;
    })();
    this.#swRegistry = new ServiceWorkerRegistry({
      fetchScript: (scriptUrl, pageUrl, addressSpace) => fetchServiceWorkerScript(this.#network, scriptUrl, pageUrl, addressSpace),
      ...(swCachesDir !== undefined ? { cachesDir: swCachesDir } : {}),
    });
    this.#network = createBrowserNetworkStack({
      timeoutMs: 8_000,
      serviceWorker: this.#swRegistry,
      sharedWorkers: this.#sharedWorkers,
      ...(hsts !== undefined ? { hsts } : {}),
      ...(jar !== undefined ? { jar } : {}),
    });
    // root omitted ⇒ the context is its own root (top-level browsing context).
    this.#ctx = new BrowsingContext({
      ...(routing ? { routeTopLevel: routing.route } : {}),
      network: this.#network,
      nativeSurface,
      localRegistry: this.#localRegistry,
      sessionStores: this.#sessionStores,
      connectStoragePort,
      parent: null,
      depth: 0,
      viewportFor: () => this.#viewport,
      ...(this.#auxiliaryWindows === undefined ? {} : {
        openWindowReference: (name, origin) => this.#auxiliaryWindows!.open(name, origin),
        onDocumentOpenerPolicy: (policy) => {
          if (crossesOpenerBoundary(this.#documentOpenerPolicy, policy)) {
            for (const tabId of this.#auxiliaryWindows!.tabIds()) this.#revokedAuxiliarySenders.add(tabId);
            this.#auxiliaryWindows!.dispose();
          }
          this.#documentOpenerPolicy = policy;
        },
      }),
      onNewTab: (url, init) =>
        this.onNewTab !== null
          ? this.onNewTab(url, init)
          : this.#newTabRequests.push({
              url,
              initiator: init?.initiator ?? null,
              initiatorAddressSpace: init?.initiatorAddressSpace ?? null,
              navigationFromDocument: init?.navigationFromDocument === true,
              method: init?.method ?? null,
              body: init?.body ?? null,
              contentType: init?.contentType ?? null,
              sandboxTokens: init?.sandboxTokens ?? null,
              opaqueInitiator: init?.opaqueInitiator === true,
              suppressAttachment: init?.suppressAttachment === true,
              formActionPolicy: init?.formActionPolicy ?? null,
              popup: init?.popup ?? false,
              referrerPolicy: init?.referrerPolicy ?? null,
              width: init?.width ?? null,
              height: init?.height ?? null,
              name: init?.name ?? null,
              scriptOpened: init?.scriptOpened ?? false,
              windowReferenceId: init?.windowReferenceId ?? null,
              noopener: init?.noopener ?? false,
              // RFC 0031: the opened tab's own COOP re-evaluates this pair —
              // it needs OUR origin+coop captured at open time.
              openerOrigin: init?.opaqueInitiator === true || this.#ctx.messageOrigin === "null" ? null : this.#ctx.messageOrigin,
              openerCoop: this.#ctx.sessionHost.coop,
              openerUrl: this.#ctx.sessionHost.currentUrl,
              openerCoopReportOnly: this.#ctx.sessionHost.coopReportOnly?.value ?? null,
              openerReportingEndpoint: this.#ctx.sessionHost.coopReportOnly?.endpoint ?? null,
            }),
      downloadsDir: () => this.downloadsDir ?? undefined,
      onDownload: (file) => {
        this.#downloadEvents.push(file);
        this.onDownload?.(file);
      },
      confirmLeave: () => this.confirmBeforeLeave?.() ?? true,
      onCloseTab: () => {
        this.#closeRequested = true;
      },
      onPostMessageRemote: (msg) => {
        if (this.onWindowMessage === null) disposeMessage(msg.message.packet);
        else this.onWindowMessage(msg);
      },
      onFocusRequest: (tabId) => {
        this.#focusRequests.push(tabId);
      },
      tabId: id,
      openerTabId: identity?.openerTabId ?? null,
      openerDisowned: identity?.openerDisowned === true,
      ...(identity?.windowName === undefined ? {} : { frameName: identity.windowName }),
      scriptOpened: identity?.scriptOpened ?? false,
      ...(identity?.sandboxTokens !== undefined
        ? { sandboxTokens: new Set(identity.sandboxTokens.split(" ").filter(Boolean)) } : {}),
      ...(identity?.openerInfo !== undefined
        ? { openerInfo: identity.openerInfo }
        : {}),
    });
    if (this.#auxiliaryWindows !== undefined) this.#ctx.sessionHost.windowReferenceFor = tabId => this.#auxiliaryWindows?.source(tabId);
  }

  /**
   * Drain `_blank`/`window.open` requests made since the last call (the
   * worker lifts them into NavState so the browser process opens real tabs).
   */
  takeNewTabRequests(): NewTabRequest[] {
    const out = this.#newTabRequests;
    this.#newTabRequests = [];
    return out;
  }

  /** Drain download lifecycle events (surfaced to chrome via NavState). */
  takeDownloadEvents(): DownloadedFile[] {
    const out = this.#downloadEvents;
    this.#downloadEvents = [];
    return out;
  }

  /** `window.close()` pending since the last reply — shell closes the tab. */
  takeCloseRequested(): boolean {
    const out = this.#closeRequested;
    this.#closeRequested = false;
    return out;
  }

  /** Drain `window.focus()` targets for the shell's tab strip (NavState). */
  takeFocusRequests(): number[] {
    const out = this.#focusRequests;
    this.#focusRequests = [];
    return out;
  }

  takeAuxiliaryCloseRequests(): readonly string[] {
    const requests = this.#auxiliaryCloseRequests;
    this.#auxiliaryCloseRequests = [];
    return requests;
  }

  /**
   * Inbound cross-tab postMessage — delivers into the ROOT context's realm
   * (opener relationships are top-level). `e.source` is a reply proxy whose
   * postMessage routes back to the sender tab through the shell.
   */
  deliverWindowMessage(transfer: WindowMessageTransfer): void {
    if (this.#revokedAuxiliarySenders.has(transfer.fromTabId) ||
        transfer.fromTabId === this.#originalOpenerId && this.#ctx.sessionHost.openerTabId === null) {
      disposeMessage(transfer.message.packet);
      return;
    }
    this.#ctx.deliverCrossWindowMessage(transfer);
  }

  updateAuxiliaryWindow(update: AuxiliaryWindowUpdate): void {
    if (update.state === "opener-detached") {
      if (this.#ctx.sessionHost.openerTabId === update.openerTabId) this.#ctx.sessionHost.openerTabId = null;
      return;
    }
    this.#auxiliaryWindows?.update(update);
  }

  /** RFC: sessionStorage cloning — a snapshot across every live origin. */
  exportSessionStorage(): SessionStorageSnapshot {
    return this.#sessionStores.snapshot();
  }

  flushSessionStorage(): Promise<void> {
    return this.#ctx.flushSessionStorage();
  }

  get sessionStorageRevision(): number {
    return this.#sessionStores.revision;
  }

  /** Clone a snapshot into this tab's stores (starts equal, then diverges). */
  importSessionStorage(snapshot: SessionStorageSnapshot): void {
    this.#sessionStores.restore(snapshot);
  }

  /** Persistable form of this tab's session history (restart restore). */
  exportSessionHistory(): SessionHistorySnapshot {
    return this.#ctx.exportHistory();
  }

  /**
   * Restore a persisted history and reload its current entry — documents
   * come back fresh (live page state never serializes to disk).
   */
  async importSessionHistory(snapshot: SessionHistorySnapshot): Promise<void> {
    await this.#ctx.importHistory(snapshot);
  }

  /** The root browsing context (navigation/session internals, frames tree). */
  get context(): BrowsingContext {
    return this.#ctx;
  }

  /** The session's shared network stack (cookie jar + HTTP cache). */
  get network(): BrowserNetworkStack {
    return this.#network;
  }

  /** The guest↔host navigation bridge (location/history delegate). */
  get sessionHost(): SessionHost {
    return this.#ctx.sessionHost;
  }

  /**
   * Teardown — disposes the frame tree, terminating any out-of-process
   * (cross-origin) iframe workers (RFC 0030) and the session's service
   * workers (RFC 0034). Idempotent.
   */
  dispose(): void {
    this.#disposed = true;
    this.#auxiliaryWindows?.dispose();
    this.#swRegistry.dispose();
    this.#ctx.dispose();
    this.#network.dispose?.();
  }

  /** Structured session history (back/forward list). */
  get historyList(): SessionHistory {
    return this.#ctx.historyList;
  }

  /** The tab-scoped sessionStorage for the CURRENT origin (test/diag). */
  get sessionStorage(): StorageArea {
    return this.#ctx.sessionStorage;
  }

  get id(): number {
    return this.#id;
  }

  get viewport(): EngineViewport {
    return this.#viewport;
  }

  get url(): string {
    // The committed entry URL is authoritative (pushState may have rewritten
    // it without loading — the address bar must reflect the entry, not just
    // the loaded document's URL).
    return this.#ctx.url === "about:blank" && this.#ctx.page === null
      ? "engine://home"
      : this.#ctx.url;
  }

  get title(): string {
    return this.#ctx.title === "" ? "New Tab" : this.#ctx.title;
  }

  get frame(): PageFrame | null {
    return this.#ctx.page?.frame ?? null;
  }

  get pngBytes(): Uint8Array | null {
    return this.#ctx.page?.pngBytes ?? null;
  }

  get frameRev(): number {
    return this.#ctx.page?.frameRev ?? 0;
  }

  get page(): PageState | null {
    return this.#ctx.page;
  }

  get focus(): EditFocus | null {
    return this.#ctx.page?.focus ?? null;
  }

  canGoBack(): boolean {
    return this.#ctx.canGoBack();
  }

  canGoForward(): boolean {
    return this.#ctx.canGoForward();
  }

  setViewport(input: Partial<EngineViewport> | null | undefined): boolean {
    const next = normalizeViewport(input, this.#viewport);
    if (!viewportChanged(this.#viewport, next)) {
      this.#viewport = next;
      return false;
    }
    this.#viewport = next;
    return true;
  }

  async applyViewport(input: Partial<EngineViewport> | null | undefined): Promise<PageFrame | null> {
    const changed = this.setViewport(input);
    if (!changed || this.#ctx.page === null) {
      return this.#ctx.page?.frame ?? null;
    }
    return this.relayout();
  }

  async relayout(): Promise<PageFrame | null> {
    return this.#ctx.relayout();
  }

  async scrollBy(
    deltaX: number,
    deltaY: number,
    options: { readonly settle?: boolean } = {},
  ): Promise<PageFrame | null> {
    const page = this.#ctx.page;
    if (page === null) return null;
    const x = page.scrollX ?? 0;
    const y = page.scrollY;
    const prior = this.#scrollInput;
    const continuing = prior?.dom.deref() === page.dom && prior.x === x && prior.y === y;
    const requestedX = x + (continuing ? prior.remainderX : 0) + (Number.isFinite(deltaX) ? deltaX : 0);
    const requestedY = y + (continuing ? prior.remainderY : 0) + (Number.isFinite(deltaY) ? deltaY : 0);
    const nextX = clampHorizontalScroll(page, this.#viewport.width, requestedX);
    const nextY = clampVerticalScroll(page, this.#viewport.height, requestedY);
    this.#scrollInput = {
      dom: continuing ? prior.dom : new WeakRef(page.dom), x: nextX, y: nextY,
      remainderX: Math.round(requestedX) === nextX ? requestedX - nextX : 0,
      remainderY: Math.round(requestedY) === nextY ? requestedY - nextY : 0,
    };
    const settle = options.settle === true;
    if (!settle && nextX === x && nextY === y) return page.frame;
    const reuse = settle && (nextY !== y || nextX !== x) && canReuseScrollLayout(page, this.#viewport);
    const rendered = settle && !reuse
      ? await repaintPage(page, this.#viewport, page.focus, nextY, { scrollX: nextX })
      : await fastScrollPaint(page, this.#viewport, nextY, { quality: settle ? "full" : "fast", scrollX: nextX });
    this.#ctx.setRenderedPage(rendered);
    return this.#ctx.page?.frame ?? null;
  }

  get scrollY(): number {
    return this.#ctx.page?.scrollY ?? 0;
  }

  get contentHeight(): number {
    return this.#ctx.page?.contentHeight ?? this.#viewport.height;
  }

  async navigate(
    target: string,
    options: LoadNavigationOptions & { viewport?: Partial<EngineViewport> } = {},
  ): Promise<PageFrame> {
    if (this.#disposed) throw new DOMException("Tab has been closed", "AbortError");
    if (options.viewport !== undefined) {
      this.setViewport(options.viewport);
    }
    try {
      return await this.#ctx.navigate(target, options);
    } catch (error) {
      if (this.#disposed || isSupersededNavigation(error) || this.routing?.transferring()) throw error;
      return this.#ctx.page?.frame ?? (await this.navigate("engine://home"));
    }
  }

  /**
   * Advance the live page by up to `count` render cycles: drain guest
   * timers/rAF here AND in every live child context, repaint, re-composite.
   */
  async pump(
    count = 1,
    options: { readonly settleMs?: number; readonly idleStop?: boolean; readonly splitVideo?: boolean } = {},
  ): Promise<{ frames: number; mutations: number; frameRev: number }> {
    const r = await this.#ctx.pump(count, options);
    return { frames: r.frames, mutations: r.mutations, frameRev: r.frameRev };
  }

  async loadHtml(
    html: string,
    title = "upload.html",
    viewport?: Partial<EngineViewport>,
  ): Promise<PageFrame> {
    if (viewport !== undefined) {
      this.setViewport(viewport);
    }
    return this.#ctx.loadUploadedDocument(html, `engine://upload/${title}`);
  }

  async back(viewport?: Partial<EngineViewport>): Promise<PageFrame | null> {
    if (viewport !== undefined) {
      this.setViewport(viewport);
    }
    return this.#ctx.back();
  }

  async forward(viewport?: Partial<EngineViewport>): Promise<PageFrame | null> {
    if (viewport !== undefined) {
      this.setViewport(viewport);
    }
    return this.#ctx.forward();
  }

  async reload(viewport?: Partial<EngineViewport>): Promise<PageFrame | null> {
    if (viewport !== undefined) {
      this.setViewport(viewport);
    }
    return this.#ctx.reload();
  }

  hitTestAt(x: number, y: number, resolveCaret = false): HitInfo {
    const page = this.#ctx.page;
    if (page === null) return EMPTY_HIT(x, y);
    const hit = hitTestPage(page, x, y, resolveCaret);
    if (hit === null) return EMPTY_HIT(x, y);
    const href = findLinkHref(page.dom, hit.node);
    const editable = editableHitFromPoint(page, x, y, hit);
    const cssCursor = page.paintStyleOf?.(hit.node)["cursor"];
    let cursor: HitInfo["cursor"] = "default";
    if (href !== null || cssCursor === "pointer") cursor = "pointer";
    else if (editable?.choices != null) cursor = "pointer";
    else if (editable !== null || cssCursor === "text") cursor = "text";
    return {
      x,
      y,
      nodeId: String(hit.node),
      tag: tagOf(page.dom, hit.node),
      href,
      cursor,
      editable,
    };
  }

  async movePointer(x: number, y: number, leave = false,
    input: PointerInputOptions = {}): Promise<HitInfo> {
    const page = this.#ctx.page;
    const press = input.pointerType === "touch" ? this.#pressedTouches.get(input.pointerId ?? 3) : this.#pressedPointers.get(input.pointerType ?? "mouse");
    const held = page !== null && press?.document.deref() === page.dom;
    const hit = leave ? EMPTY_HIT(x, y) : this.hitTestAt(x, y, held);
    const target = hit.nodeId === null ? null : nodeId(Number(hit.nodeId));
    await this.#applyPageInput((ui) => ui.pointerMove(target, { ...input, clientX: x, clientY: y, caret: hit.editable?.caret }));
    return leave || page === this.#ctx.page ? hit : this.hitTestAt(x, y);
  }

  async wheelAt(x: number, y: number, dx: number, dy: number, modifiers = 0): Promise<PageFrame | null> {
    const page = this.#ctx.page;
    if (page === null) return null;
    if (![x, y, dx, dy].every(Number.isFinite) || x < 0 || y < 0 || x >= this.#viewport.width || y >= this.#viewport.height) {
      return page.frame;
    }
    if (page.runtime?.ui === undefined) return (modifiers & 1) !== 0 ? page.frame : this.scrollBy(dx, dy);
    await this.#ctx.wheelAt({ x, y, dx, dy, modifiers }, (invoke) => this.#applyPageInput(invoke));
    return this.#ctx.page?.frame ?? null;
  }

  async pointerButtonAt(x: number, y: number, phase: PointerPhase,
    input: PointerInputOptions = {}): Promise<TextEditorState | null> {
    const page = this.#ctx.page;
    if (page === null) return null;
    const pointerType = input.pointerType ?? "mouse";
    const contact = pointerType === "touch" ? input.pointerId ?? 3 : undefined;
    const press = contact === undefined ? this.#pressedPointers.get(pointerType) : this.#pressedTouches.get(contact);
    const pressed = press?.document.deref() === page.dom ? press : undefined;
    const inside = x >= 0 && y >= 0 && x < this.#viewport.width && y < this.#viewport.height;
    const hit = phase === "cancel" || !inside ? EMPTY_HIT(x, y) : this.hitTestAt(x, y, phase === "down");
    if (phase === "down") {
      if (pressed !== undefined) return null;
      const button = input.button ?? 0;
      const staticTarget = page.runtime?.ui === undefined && button === 0 ? hit.nodeId : null;
      const entry = { document: new WeakRef(page.dom), button, pointerType, staticTarget };
      if (contact === undefined) this.#pressedPointers.set(pointerType, entry);
      else {
        const current = this.#pressedTouches.values().next().value;
        if (current !== undefined && current.document.deref() !== page.dom) this.#pressedTouches.clear();
        if (page.runtime?.ui === undefined && this.#pressedTouches.size > 0) {
          for (const [id, prior] of this.#pressedTouches) this.#pressedTouches.set(id, { ...prior, staticTarget: null });
          this.#pressedTouches.set(contact, { ...entry, staticTarget: null });
        } else this.#pressedTouches.set(contact, entry);
      }
    } else {
      if (pressed !== undefined && pressed.pointerType !== pointerType) return null;
      if (phase === "up" && pressed !== undefined && input.button !== undefined && pressed.button !== input.button) return null;
      if (contact === undefined) this.#pressedPointers.delete(pointerType);
      else this.#pressedTouches.delete(contact);
      if (pressed === undefined) return null;
      if (phase === "up" && pressed.staticTarget !== null && pressed.staticTarget === hit.nodeId) {
        return (await this.clickAt(x, y)).editor ?? null;
      }
    }
    const target = hit.nodeId === null ? null : nodeId(Number(hit.nodeId));
    return this.#applyPageInput((ui) => ui.pointerButton(target, phase, {
      ...input, clientX: x, clientY: y, caret: hit.editable?.caret,
    }));
  }

  async touchAt(x: number, y: number, phase: TouchPhase, pressure: number, pointerId = 3): Promise<TextEditorState | null> {
    const input = { pointerType: "touch", pointerId, pressure } as const;
    if (phase !== "move") return this.pointerButtonAt(x, y, phase, input);
    const press = this.#pressedTouches.get(pointerId);
    if (press?.pointerType === "touch" && press.document.deref() === this.#ctx.page?.dom) {
      await this.movePointer(x, y, false, input);
    }
    return null;
  }

  async clickAt(
    x: number,
    y: number,
    viewport?: Partial<EngineViewport>,
  ): Promise<ClickResult> {
    if (viewport !== undefined) {
      this.setViewport(viewport);
    }
    const preciseHit = this.hitTestAt(x, y, true);
    const pointer = { clientX: x, clientY: y };
    const page = this.#ctx.page;
    if (page === null) {
      const frame = await this.navigate("engine://home");
      return { hit: preciseHit, navigated: true, frame, editable: null };
    }
    const node = preciseHit.nodeId === null ? undefined : page.dom.nodes.get(nodeId(Number(preciseHit.nodeId)));
    const parent = node?.kind === "text" && node.parent !== null ? page.dom.nodes.get(node.parent) : undefined;
    const hit = parent?.kind === "element" ? {
      ...preciseHit, nodeId: String(parent.id), tag: tagOf(page.dom, parent.id),
    } : preciseHit;
    if (hit.editable?.choices != null) {
      const id = nodeId(Number(hit.editable.nodeId));
      if (page.focus !== null) this.#ctx.setRenderedPage(await applyFocus(page, null));
      const urlBefore = this.url;
      page.runtime?.clickElement?.(id, pointer);
      await this.#ctx.drainIntents();
      return { hit, navigated: this.url !== urlBefore, frame: this.#ctx.page?.frame ?? page.frame, editable: hit.editable };
    }
    if (hit.editable !== null) {
      const id = nodeId(Number(hit.editable.nodeId));
      const caret = hit.editable.caret ?? hit.editable.value.length;
      const control = page.dom.nodes.get(id);
      const runtime = page.runtime;
      if (runtime?.ui !== undefined && control !== undefined && textControlKind(control) !== undefined) {
        const before = this.url;
        const editor = await this.#applyPageInput((ui) => ui.click(id, { ...pointer, caret }));
        const current = this.#ctx.page ?? page;
        const editable = current.runtime?.ui?.focusedId() === id ? hit.editable : null;
        return { hit: { ...hit, editable }, navigated: before !== this.url, frame: current.frame, editable, editor };
      }
      runtime?.clickElement?.(id, pointer);
      this.#ctx.setRenderedPage(
        await applyFocus(page, { nodeId: id, caret, selStart: caret, selEnd: caret }),
      );
      return {
        hit,
        navigated: false,
        frame: this.#ctx.page?.frame ?? page.frame,
        editable: { ...hit.editable, value: hit.editable.value },
      };
    }
    if (page.focus !== null) {
      this.#ctx.setRenderedPage(await applyFocus(page, null));
    }
    // RFC 0011: the click goes THROUGH the guest when a live runtime exists —
    // listeners run, preventDefault cancels, activation behavior navigates
    // (links, submit buttons, details — one code path as el.click()).
    const runtime = page.runtime;
    if (runtime?.clickElement !== undefined && runtime.clickElement !== null && preciseHit.nodeId !== null) {
      const urlBefore = this.url;
      const target = nodeId(Number(preciseHit.nodeId));
      if (runtime.ui === undefined) {
        runtime.clickElement(target, pointer);
        await this.#ctx.drainIntents();
      } else {
        await this.#applyPageInput(() => runtime.clickElement?.(target, pointer));
      }
      const current = this.#ctx.page;
      if (current !== null && (current.dom !== page.dom || current.scrollY !== page.scrollY || current.scrollX !== page.scrollX)) {
        const currentTarget = hitTestPage(current, x, y)?.node ?? null;
        await this.#applyPageInput((ui) => ui.pointerBoundary(currentTarget, pointer));
      }
      const frame = this.#ctx.page?.frame ?? page.frame;
      return { hit, navigated: this.url !== urlBefore, frame, editable: null };
    }
    if (hit.href === null) {
      const frame = this.#ctx.page?.frame ?? page.frame;
      return { hit, navigated: false, frame, editable: null };
    }
    // Scriptless/static page: no listeners to consult — direct traversal.
    const next = resolveNavigationTarget(hit.href, page.url);
    const frame = await this.navigate(next, { push: true });
    return { hit: { ...hit, href: next }, navigated: true, frame, editable: null };
  }

  async commitSelect(nodeIdRaw: string, optionIdRaw: string): Promise<PageFrame | null> {
    const page = this.#ctx.page;
    if (page === null) return null;
    const selectId = nodeId(Number(nodeIdRaw));
    if (page.runtime?.ui !== undefined) {
      await this.#applyPageInput((ui) => ui.selectOption(selectId, nodeId(Number(optionIdRaw))));
      return this.#ctx.page?.frame ?? null;
    }
    const select = page.dom.nodes.get(selectId);
    if (select?.tag !== "select" || select.attrs?.has("multiple") === true || Number(select.attrs?.get("size")) > 1 || controlDisabled(select, page.dom)) return page.frame;
    const options = selectOptions(page.dom, select);
    const option = options.find((candidate) => String(candidate.id) === optionIdRaw);
    if (option === undefined || controlDisabled(option, page.dom) || selectDisplayOption(page.dom, select, options)?.id === option.id) return page.frame;
    const control = new Map(page.dom.control);
    for (const candidate of options) {
      control.set(candidate.id, { ...control.get(candidate.id), selected: candidate.id === option.id });
    }
    control.set(select.id, { ...control.get(select.id), touched: true });
    if (page.layoutDamage !== undefined) page.layoutDamage.global = true;
    const edited = withFrameFields(page, { dom: { ...page.dom, control } });
    this.#ctx.setRenderedPage(await repaintPage(edited, this.#viewport, edited.focus, edited.scrollY, { deferImageReplacement: true }));
    return this.#ctx.page?.frame ?? null;
  }

  async pressKey(key: string, code: string, options: KeyInputOptions = {}): Promise<TextEditorState | null> {
    const phase = options.phase ?? "press";
    const detail = {
      key, code, location: code === "NumpadEnter" ? 3 : 0,
      repeat: options.repeat === true, shiftKey: options.shiftKey === true,
      ctrlKey: options.ctrlKey === true, altKey: options.altKey === true, metaKey: options.metaKey === true,
    };
    if (this.#ctx.focusedFrame !== undefined) {
      await this.#ctx.keyAtFocus(detail, phase === "press" ? "down" : phase);
      if (phase === "press") await this.#ctx.keyAtFocus(detail, "up");
      return null;
    }
    return this.#applyPageInput(async (ui, flushInput) => {
      if (phase === "up") await flushInput?.();
      ui.key(detail, phase === "press" ? "down" : phase);
      if (phase === "press") {
        await flushInput?.();
        ui.key(detail, "up");
      }
    });
  }

  async insertText(target: string, text: string): Promise<TextEditorState | null> {
    return this.#applyPageInput((ui) => {
      const focused = ui.focusedId();
      if (focused !== null && String(focused) === target) ui.insertText(text);
    });
  }

  async clipboard(action: ClipboardAction, text = "", modifiers = 0): Promise<{
    text: string | null; cutId: string | null; editor: TextEditorState | null;
  }> {
    let result: { text: string | null; cutId: string | null } = { text: null, cutId: null };
    const editor = await this.#applyPageInput(async (ui, flushInput) => {
      const previous = this.#cutKeyUp;
      this.#cutKeyUp = null;
      if (previous !== null && ui.finishCut(previous.id, false)) ui.key(previous.detail, "up");
      if (modifiers === 0) {
        result = ui.clipboard(action, text);
        return;
      }
      const letter = action === "copy" ? "C" : action === "cut" ? "X" : "V";
      const shiftKey = (modifiers & 4) !== 0;
      const detail = {
        key: shiftKey ? letter : letter.toLowerCase(), code: `Key${letter}`, shiftKey,
        ctrlKey: (modifiers & 1) !== 0, metaKey: (modifiers & 2) !== 0, altKey: (modifiers & 8) !== 0,
      };
      try {
        const allowed = ui.key(detail, "down");
        await flushInput?.();
        if (allowed) result = ui.clipboard(action, text);
      } finally {
        if (result.cutId === null) {
          await flushInput?.();
          ui.key(detail, "up");
        } else this.#cutKeyUp = { id: result.cutId, detail };
      }
    });
    return { ...result, editor };
  }

  async finishCut(id: string, written: boolean): Promise<TextEditorState | null> {
    const keyUp = this.#cutKeyUp?.id === id ? this.#cutKeyUp : null;
    if (keyUp !== null) this.#cutKeyUp = null;
    return this.#applyPageInput(async (ui, flushInput) => {
      const matched = ui.finishCut(id, written);
      if (matched && keyUp !== null) {
        await flushInput?.();
        ui.key(keyUp.detail, "up");
      }
    });
  }

  async editComposition({ phase, nodeId: target, text, start, length }:
    Omit<EditCompositionRequest, "kind">): Promise<TextEditorState | null> {
    return this.#applyPageInput((ui) => {
      const focused = ui.focusedId();
      if (focused === null || String(focused) !== target) return;
      if (phase === "start") ui.compositionStart();
      if (ui.compositionTargetId() !== focused) return;
      if (phase === "commit" || phase === "cancel") {
        ui.compositionEnd(phase === "commit" ? text : "");
        return;
      }
      const characters = Array.from(text);
      ui.compositionUpdate(text, start < 0 ? undefined : {
        start: characters.slice(0, start).join("").length,
        end: characters.slice(0, start + Math.max(0, length)).join("").length,
      });
    });
  }

  async #applyPageInput(
    action: (ui: NonNullable<PageRuntime["ui"]>, flushInput: PageRuntime["flushInput"]) => void | Promise<void>,
  ): Promise<TextEditorState | null> {
    const page = this.#ctx.page;
    const runtime = page?.runtime;
    const ui = runtime?.ui;
    if (page === null || runtime === undefined || ui === undefined) return null;
    const paintedMutations = page.layoutMutationCount ?? runtime.mutations();
    const inputStart = renderTracing ? performance.now() : 0;
    await action(ui, runtime.flushInput);
    await runtime.flushInput?.();
    await this.#ctx.drainIntents();
    const current = this.#ctx.page;
    if (current === null) return null;
    const paintStart = renderTracing ? performance.now() : 0;
    if (renderTracing) traceRenderPhase("input-dispatch", inputStart, paintStart);
    const scroll = current.runtime?.scrollState?.();
    const id = current.runtime?.ui?.focusedId() ?? null;
    const node = id === null ? undefined : current.dom.nodes.get(id);
    const kind = node === undefined ? undefined : textControlKind(node);
    let editor: Omit<TextEditorState, "area"> | null = null;
    let focus: EditFocus | null = null;
    if (node !== undefined && kind !== undefined && !controlDisabled(node, current.dom)) {
      const value = textControlValueOf(current.dom, node);
      const control = current.dom.control?.get(node.id);
      const caret = Math.min(control?.selectionEnd ?? value.length, value.length);
      focus = {
        nodeId: node.id, caret, selEnd: caret,
        selStart: Math.min(control?.selectionStart ?? caret, caret),
      };
      if (node.attrs?.has("readonly") !== true) {
        editor = { nodeId: String(node.id), value, multiline: kind === "textarea" };
      }
    }
    if (current.dom === page.dom && (
      (current.layoutMutationCount ?? paintedMutations) !== runtime.mutations() ||
      current.paintedUiState !== current.dom.uiState ||
      (scroll?.revision ?? 0) !== (current.scrollRevision ?? 0) ||
      current.pumpPaintPending === true ||
      current.focus?.nodeId !== focus?.nodeId || current.focus?.caret !== focus?.caret ||
      current.focus?.selStart !== focus?.selStart || current.focus?.selEnd !== focus?.selEnd
    )) {
      const scrollOnly = focus === null && scroll !== undefined &&
        (scroll.x !== (current.scrollX ?? 0) || scroll.y !== current.scrollY) && canReuseScrollLayout(current, this.#viewport);
      this.#ctx.setRenderedPage(scrollOnly
        ? await fastScrollPaint(current, this.#viewport, scroll.y, { scrollX: scroll.x, quality: "full" })
        : await repaintPage(current, this.#viewport, focus, scroll?.y ?? current.scrollY, { deferImageReplacement: true }));
    } else if (current.dom === page.dom && current.paintedTextSelection !== current.dom.textSelection) {
      this.#ctx.setRenderedPage(await fastScrollPaint(current, this.#viewport, current.scrollY, { selectionOnly: true }));
    }
    if (renderTracing) traceRenderPhase("input-paint", paintStart, performance.now());
    if (editor === null || focus === null) return null;
    const painted = this.#ctx.page ?? current;
    return { ...editor, area: painted.displayList.textInputArea ?? null };
  }

  async commitText(
    nodeIdRaw: string,
    text: string,
    options: TypeOptions = {},
  ): Promise<PageFrame | null> {
    const page = this.#ctx.page;
    if (page === null) return null;
    const id = nodeId(Number(nodeIdRaw));
    const caret = options.caret ?? text.length;
    const selStart = options.selStart ?? caret;
    const selEnd = options.selEnd ?? caret;
    this.#ctx.setRenderedPage(
      await applyTextEdit(page, id, text, this.#viewport, {
        caret,
        selStart,
        selEnd,
      }),
    );
    await this.#ctx.drainIntents();
    return this.#ctx.page?.frame ?? null;
  }

  async repaintRestoredDrafts(): Promise<void> {
    const page = this.#ctx.page;
    if (page) this.#ctx.setRenderedPage(await repaintPage(page, this.#viewport));
  }

  async blurFocus(): Promise<PageFrame | null> {
    const page = this.#ctx.page;
    if (page === null) return null;
    if (page.focus === null) return page.frame;
    this.#ctx.setRenderedPage(await applyFocus(page, null));
    return this.#ctx.page?.frame ?? null;
  }
}
