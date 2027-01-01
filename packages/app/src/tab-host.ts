/**
 * tab-host.ts — the browser-process side of the split (RFC 0004).
 *
 * `RemoteTab` is the shell's handle to a tab: every engine op is a typed RPC
 * to that tab's web-content worker, and frame/nav replies refresh the cached
 * metadata the chrome needs synchronously (tab strip, /api/frame, navState).
 *
 * `TabHost` owns the tab list only — chrome bookkeeping; no DOM, no IR.
 */
import {
  type Frame,
  type HitInfo,
  type NavState,
  type NewTabRequest,
  type DownloadEvent,
  type HistorySnapshot,
  type TextEditorState,
  type EditCompositionRequest,
  type PointerButtonCode,
  type PointerPhase,
  type TouchPhase,
  type ClipboardAction,
} from "@browser-engine/ipc";
import { ProfileCookies, ProfileHsts } from "./profile-files.js";
import { isAddressSpace, parseCoop, type HstsChange } from "@browser-engine/guest/transport";
import type { OpenerPolicyInfo } from "./engine-runtime.js";

import {
  DEFAULT_APP_VIEWPORT,
  normalizeViewport,
  type EngineViewport,
} from "./host-api.js";
import type { PageFrame } from "./page.js";
import type { KeyInputOptions } from "./shell-protocol.js";
import { disposeMessage } from "@browser-engine/cli/transport";
import { crossesOpenerBoundary, type AuxiliaryWindowUpdate, type WindowMessageTransfer, type WindowOpenerPolicy } from "./session.js";
import { WebContentClient, type CookieSync } from "./webcontent-client.js";
import { BrowserLocalStorage } from "./local-storage.js";
import type { EditableHit } from "./page.js";

export interface TabSnapshot {
  readonly id: number;
  readonly title: string;
  readonly url: string;
  readonly active: boolean;
}

export interface ClickResult {
  readonly hit: HitInfo;
  readonly navigated: boolean;
  readonly frame: PageFrame;
  readonly editable: EditableHit | null;
  readonly editor: TextEditorState | null;
}

export interface PumpResult {
  readonly frames: number;
  readonly mutations: number;
  readonly frameRev: number;
}

/** Wire Frame → the PageFrame shape the chrome HTTP surface already speaks. */
function frameFromWire(f: Frame): PageFrame {
  const png = f.png;
  let encoded: string | undefined;
  return {
    url: f.url,
    title: f.title,
    width: f.width,
    height: f.height,
    get pngBase64() {
      return encoded ??= png === null ? "" : Buffer.from(png.buffer, png.byteOffset, png.byteLength).toString("base64");
    },
    bytes: png?.byteLength ?? 0,
    durationMs: f.durationMs,
    scriptsRun: f.scriptsRun,
    mutations: f.mutations,
    scriptError: f.scriptError,
    engine: "fine",
    frameRev: f.frameRev,
    ...(f.surfaceId === null ? {} : { surfaceId: f.surfaceId }),
    scriptsLoaded: f.scriptsLoaded,
    scriptsFailed: f.scriptsFailed,
    moduleUrls: f.moduleUrls,
    cookies: f.cookies,
    networkEvents: f.networkEvents,
    modulesEvaluated: f.modulesEvaluated,
    modulesLinked: f.modulesLinked,
    esmSupported: f.esmSupported,
    scrollY: f.scrollY,
    contentHeight: f.contentHeight,
    ...(f.imageFrameAt === null ? {} : { imageFrameAt: f.imageFrameAt }),
    ...(f.taskAt === null ? {} : { taskAt: f.taskAt }),
    audio: f.audio,
  };
}

/**
 * The shell's handle on one tab. Every operation is an RPC to the tab's
 * renderer worker; frame/nav replies refresh the cached chrome metadata.
 * Sync getters (`url`/`title`/`pngBytes`/…) serve the HTTP surface that reads
 * them between requests.
 */
export class RemoteTab {
  #client: WebContentClient;
  #id: number;
  #pendingHistory: HistorySnapshot | undefined;
  #viewport: EngineViewport = { ...DEFAULT_APP_VIEWPORT };
  #nav: NavState = {
    canGoBack: false,
    canGoForward: false,
    url: "engine://home",
    title: "New Tab",
    hasPage: false,
    pendingNewTabs: [],
    pendingDownloads: [],
    closeRequested: false,
    focusRequests: [],
    openerTabId: null,
    openerDisowned: false,
    auxiliaryCloseRequests: [],
    coep: "unsafe-none",
    coop: "unsafe-none",
    crossOriginIsolated: false,
    originAgentCluster: false,
  };
  #png: Uint8Array | null = null;
  #frameRev = 0;
  #lastFrame: PageFrame | null = null;
  #openerTabId: number | null;
  #documentPolicy: WindowOpenerPolicy | null = null;
  readonly scriptOpened: boolean;
  /**
   * `_blank` navigation requests surface on ANY nav reply — TabHost installs
   * this to open a real tab cloned from this opener.
   */
  onNewTabRequest: ((req: NewTabRequest, opener: RemoteTab) => void) | null = null;
  /** Downloaded-file notices ride every nav reply — the chrome badge hook. */
  onDownload: ((file: DownloadEvent) => void) | null = null;
  /** `window.close()` on a script-opened tab — the shell closes this tab. */
  onCloseRequest: ((tab: RemoteTab) => void) | null = null;
  onPostMessageRoute: ((msg: WindowMessageTransfer, sender: RemoteTab) => void) | null = null;
  onMediaOutput: (() => void) | null = null;
  onOpenerSevered: (() => void) | null = null;
  onContextGroupChange: (() => void) | null = null;
  onAuxiliaryCloseRequest: ((referenceId: string) => void) | null = null;
  /** `window.focus()`/`proxy.focus()` — the shell activates the target tab. */
  onFocusRequest: ((targetTabId: number, source: RemoteTab) => void) | null = null;

  constructor(
    id: number,
    profileDir?: string,
    downloadsDir?: string,
    identity?: {
      tabId?: number;
      openerTabId?: number | null;
      windowName?: string;
      scriptOpened?: boolean;
      sandboxTokens?: string;
      openerInfo?: OpenerPolicyInfo;
    },
    cookieSync?: CookieSync,
    nativeSurface = false,
    localStorage?: BrowserLocalStorage,
  ) {
    this.#id = id;
    this.#openerTabId = identity?.openerTabId ?? null;
    this.scriptOpened = identity?.scriptOpened === true;
    this.#client = new WebContentClient(profileDir, downloadsDir, identity, cookieSync, nativeSurface, localStorage);
    this.#client.onWindowMessage = (message) => {
      if (this.onPostMessageRoute === null) disposeMessage(message.message.packet);
      else this.onPostMessageRoute(message, this);
    };
    this.#client.onRendererRestored = (message) => { this.#adopt(message); };
    this.#client.onMediaOutput = () => this.onMediaOutput?.();
  }

  syncHsts(change: HstsChange): void {
    this.#client.syncHsts(change);
  }

  get id(): number {
    return this.#id;
  }

  get url(): string {
    return this.#nav.url;
  }

  get title(): string {
    return this.#nav.title;
  }

  get viewport(): EngineViewport {
    return this.#viewport;
  }

  #taskAt: number | undefined;
  #scheduledFrame: PageFrame | undefined;

  #receiveFrame(frame: Frame): void {
    this.#png = frame.png;
    this.#frameRev = frame.frameRev;
    this.#lastFrame = frameFromWire(frame);
    this.#taskAt = this.#lastFrame.taskAt;
    this.#scheduledFrame = undefined;
  }

  get taskAt(): number | undefined { return this.#taskAt; }

  get presentation(): PageFrame | null { return this.#lastFrame; }

  get frame(): PageFrame | null {
    if (!this.#lastFrame || this.#lastFrame.taskAt === this.#taskAt) return this.#lastFrame;
    return this.#scheduledFrame ??= Object.defineProperties({}, {
      ...Object.getOwnPropertyDescriptors(this.#lastFrame),
      taskAt: { value: this.#taskAt, enumerable: true, configurable: true },
    }) as PageFrame;
  }

  get pngBytes(): Uint8Array | null {
    return this.#png;
  }

  get frameRev(): number {
    return this.#frameRev;
  }

  canGoBack(): boolean {
    return this.#nav.canGoBack;
  }

  canGoForward(): boolean {
    return this.#nav.canGoForward;
  }

  navState(): NavState {
    return this.#nav;
  }

  /**
   * Shell-bound side-channel drain — every nav reply carries work the worker
   * wants done in the browser process (new tabs, downloads, closes,
   * cross-tab postMessage routing).
   */
  #drainNav(nav: NavState): void {
    if (this.#openerTabId !== null && nav.hasPage && nav.openerTabId === null) this.onOpenerSevered?.();
    this.#openerTabId = nav.openerTabId;
    if (nav.openerDisowned) this.#client.rememberDisownedOpener();
    if (nav.hasPage) {
      const origin = URL.canParse(nav.url) ? new URL(nav.url).origin : null;
      const policy = { origin, coop: nav.coop, isolated: nav.crossOriginIsolated };
      if (crossesOpenerBoundary(this.#documentPolicy, policy)) this.onContextGroupChange?.();
      this.#documentPolicy = policy;
    }
    for (const req of nav.pendingNewTabs) {
      this.onNewTabRequest?.(req, this);
    }
    for (const referenceId of nav.auxiliaryCloseRequests) this.onAuxiliaryCloseRequest?.(referenceId);
    for (const dl of nav.pendingDownloads) {
      this.onDownload?.(dl);
    }
    for (const targetId of nav.focusRequests) {
      this.onFocusRequest?.(targetId, this);
    }
    if (nav.closeRequested) this.onCloseRequest?.(this);
  }

  #adopt(result: { frame: Frame | null; nav: NavState }): PageFrame | null {
    this.#nav = result.nav;
    this.#drainNav(result.nav);
    if (result.frame !== null) {
      this.#receiveFrame(result.frame);
    }
    return this.frame;
  }

  async navigate(
    target: string,
    options: import("./session.js").LoadNavigationOptions & { viewport?: Partial<EngineViewport> } = {},
  ): Promise<PageFrame> {
    const viewport = { ...this.#viewport, ...options.viewport };
    const pending = this.#pendingHistory;
    if (pending && !this.#client.prepareNavigation(pending, viewport, target)) {
      await this.importSessionHistory(pending, viewport, true);
    }
    const { frame, nav } = await this.#client.navigate(target, viewport, {
      ...options,
    });
    this.#viewport = { ...this.#viewport, ...options.viewport };
    const adopted = this.#adopt({ frame, nav });
    if (adopted === null) throw new Error("navigate produced no frame");
    if (pending === this.#pendingHistory) this.#pendingHistory = undefined;
    return adopted;
  }

  async loadHtml(
    html: string,
    title = "upload.html",
    viewport?: Partial<EngineViewport>,
  ): Promise<PageFrame> {
    const merged = { ...this.#viewport, ...viewport };
    const { frame, nav } = await this.#client.loadHtml(html, title, merged);
    this.#viewport = merged;
    const adopted = this.#adopt({ frame, nav });
    if (adopted === null) throw new Error("loadHtml produced no frame");
    return adopted;
  }

  cancelPendingNavigation(): void {
    this.#client.cancelPendingNavigation();
  }

  async back(viewport?: Partial<EngineViewport>): Promise<PageFrame | null> {
    if (viewport !== undefined) this.#viewport = { ...this.#viewport, ...viewport };
    return this.#adopt(await this.#client.back(this.#viewport));
  }

  async forward(viewport?: Partial<EngineViewport>): Promise<PageFrame | null> {
    if (viewport !== undefined) this.#viewport = { ...this.#viewport, ...viewport };
    return this.#adopt(await this.#client.forward(this.#viewport));
  }

  async reload(viewport?: Partial<EngineViewport>): Promise<PageFrame | null> {
    if (viewport !== undefined) this.#viewport = { ...this.#viewport, ...viewport };
    return this.#adopt(await this.#client.reload(this.#viewport));
  }

  async applyViewport(input: Partial<EngineViewport> | null | undefined): Promise<PageFrame | null> {
    const next = normalizeViewport(input, this.#viewport);
    this.#viewport = next;
    return this.#adopt(await this.#client.setViewport(next));
  }

  async scrollBy(
    deltaX: number,
    deltaY: number,
    options: { settle?: boolean; viewport?: Partial<EngineViewport> } = {},
  ): Promise<PageFrame | null> {
    if (options.viewport !== undefined) {
      this.#viewport = normalizeViewport(options.viewport, this.#viewport);
    }
    return this.#adopt(
      await this.#client.scroll(deltaX, deltaY, {
        settle: options.settle === true,
        viewport: this.#viewport,
      }),
    );
  }

  hitTestAt(x: number, y: number): Promise<HitInfo> {
    return this.#client.hitTest(x, y);
  }

  async wheelAt(x: number, y: number, dx: number, dy: number, modifiers: number): Promise<PageFrame | null> {
    return this.#adopt(await this.#client.wheel(x, y, dx, dy, modifiers));
  }

  async movePointer(x: number, y: number, leave: boolean): Promise<HitInfo> {
    const result = await this.#client.movePointer(x, y, leave);
    this.#adopt(result);
    return result.hit;
  }

  async pointerButtonAt(x: number, y: number, phase: PointerPhase, button: PointerButtonCode = 0): Promise<TextEditorState | null> {
    const result = await this.#client.pointerButton(x, y, phase, button);
    this.#adopt(result);
    return result.editor;
  }

  async touchAt(x: number, y: number, phase: TouchPhase, pressure: number, pointerId = 3): Promise<TextEditorState | null> {
    const result = await this.#client.touchContact(x, y, phase, pressure, pointerId);
    this.#adopt(result);
    return result.editor;
  }

  async clickAt(
    x: number,
    y: number,
    viewport?: Partial<EngineViewport>,
  ): Promise<ClickResult> {
    if (viewport !== undefined) this.#viewport = { ...this.#viewport, ...viewport };
    const result = await this.#client.click(x, y, this.#viewport);
    this.#nav = result.nav;
    this.#drainNav(result.nav);
    if (result.frame !== null) {
      this.#receiveFrame(result.frame);
    }
    if (this.#lastFrame === null) throw new Error("click produced no frame");
    return {
      hit: result.hit,
      navigated: result.navigated,
      frame: this.frame!,
      editable: result.editable,
      editor: result.editor,
    };
  }

  async commitSelect(nodeId: string, optionId: string): Promise<PageFrame | null> {
    return this.#adopt(await this.#client.commitSelect(nodeId, optionId));
  }

  async pressKey(key: string, code: string, options?: KeyInputOptions): Promise<TextEditorState | null> {
    const result = await this.#client.pressKey(key, code, options);
    this.#adopt(result);
    return result.editor;
  }

  async insertText(nodeId: string, text: string): Promise<TextEditorState | null> {
    const result = await this.#client.insertText(nodeId, text);
    this.#adopt(result);
    return result.editor;
  }

  async clipboard(action: ClipboardAction, text: string, modifiers: number): Promise<{
    text: string | null; cutId: string | null; editor: TextEditorState | null;
  }> {
    const result = await this.#client.clipboard(action, text, modifiers);
    this.#adopt(result);
    return { text: result.text, cutId: result.cutId, editor: result.editor };
  }

  async finishCut(id: string, written: boolean): Promise<TextEditorState | null> {
    const result = await this.#client.finishCut(id, written);
    this.#adopt(result);
    return result.editor;
  }

  async editComposition(edit: Omit<EditCompositionRequest, "kind">): Promise<TextEditorState | null> {
    const result = await this.#client.editComposition(edit);
    this.#adopt(result);
    return result.editor;
  }

  async commitText(
    nodeIdRaw: string,
    text: string,
    options: { caret?: number; selStart?: number; selEnd?: number; preview?: boolean } = {},
  ): Promise<PageFrame | null> {
    return this.#adopt(await this.#client.commitText(nodeIdRaw, text, options));
  }

  async pump(
    count = 1,
    options: { settleMs?: number; idleStop?: boolean; splitVideo?: boolean } = {},
  ): Promise<PumpResult> {
    if (this.#client.parked) return { frames: 0, mutations: 0, frameRev: this.#frameRev };
    const result = await this.#client.pump(count, { ...options, skipUnchanged: this.#lastFrame !== null });
    this.#nav = result.nav;
    this.#drainNav(result.nav);
    if (result.frame !== null) {
      this.#receiveFrame(result.frame);
    } else if (this.#lastFrame && this.#taskAt !== (result.taskAt ?? undefined)) {
      this.#taskAt = result.taskAt ?? undefined;
      this.#scheduledFrame = undefined;
    }
    return { frames: result.frames, mutations: result.mutations, frameRev: this.#frameRev };
  }

  audio(key: string, start: number, revision?: number): ReturnType<WebContentClient["audio"]> {
    return this.#client.audio(key, start, revision);
  }

  offerTo(target: RemoteTab, url: string): Promise<void> | undefined {
    return this.#client.offerTo(target.#client, url);
  }

  get rendererPid(): number | undefined { return this.#client.rendererPid; }
  get passive(): boolean { return this.#client.passive; }
  get parked(): boolean { return this.#client.parked; }
  setHidden(hidden: boolean): void { this.#client.setHidden(hidden); }
  setActivity(hidden: boolean, background: boolean): void { this.#client.setActivity(hidden, background); }

  setMemoryPressure(background: boolean): void {
    this.#client.setMemoryPressure(background);
  }

  surface(journeySelectors: readonly string[] | null = null, base: string | null = null, windowRead = false): ReturnType<WebContentClient["surface"]> {
    return this.#client.surface(journeySelectors, base, windowRead);
  }

  get videoOutput(): ReturnType<WebContentClient["videoOutput"]> {
    return this.#client.videoOutput(this.url);
  }

  playback(): ReturnType<WebContentClient["playback"]> {
    return this.#client.playback(this.url);
  }

  deliverWindowMessage(transfer: WindowMessageTransfer): void {
    this.#client.sendWindowMessage(transfer);
    void this.pump(1).catch(() => undefined);
  }

  updateAuxiliaryWindow(update: AuxiliaryWindowUpdate): void {
    this.#client.updateAuxiliaryWindow(update);
  }

  /** sessionStorage snapshot across origins — the duplication clone. */
  async exportSessionStorage(): Promise<readonly { origin: string; keys: readonly string[]; values: readonly string[] }[]> {
    return this.#client.exportSessionStorage();
  }

  /** Clone a sessionStorage snapshot into this tab (starts equal, diverges). */
  async importSessionStorage(
    areas: readonly { origin: string; keys: readonly string[]; values: readonly string[] }[],
  ): Promise<void> {
    await this.#client.importSessionStorage(areas);
  }

  /** Serialized session history — the shell persists it across restarts. */
  stageHistory(history: HistorySnapshot): void {
    const entry = history.entries[history.index];
    if (!entry) return;
    this.#pendingHistory = history;
    this.#nav = { ...this.#nav, title: entry.title, url: entry.url,
      canGoBack: history.index > 0, canGoForward: history.index + 1 < history.entries.length };
  }

  get pendingHistory(): HistorySnapshot | undefined {
    return this.#pendingHistory;
  }

  historyCheckpoint(): HistorySnapshot | undefined {
    return this.#pendingHistory ?? this.#client.historyCheckpoint();
  }

  async exportSessionHistory(): Promise<HistorySnapshot> {
    return this.#pendingHistory ?? this.#client.exportSessionHistory();
  }

  /**
   * Restore a persisted history — the current entry reloads fresh (live
   * page/VM state is never serialized; honest boundary).
   */
  async importSessionHistory(snapshot: HistorySnapshot, viewport = this.#viewport, deferLoad = false): Promise<PageFrame | null> {
    this.#viewport = viewport;
    const reply = await this.#client.importSessionHistory(snapshot, viewport, deferLoad);
    if (this.#pendingHistory === snapshot && (reply.frame || deferLoad)) this.#pendingHistory = undefined;
    return this.#adopt(reply);
  }

  /** Liveness + the renderer's own font-stack report. */
  async ping(): Promise<{ ok: boolean; fonts: string }> {
    const reply = await this.#client.ping();
    return { ok: reply.ok, fonts: reply.fonts };
  }

  killRenderer(): Promise<void> {
    return this.#client.kill();
  }

  /** Shutdown the renderer — called by TabHost.close / server teardown. */
  async dispose(): Promise<void> {
    await this.#client.terminate();
  }
}

/**
 * The shell's tab list. Chrome bookkeeping only: which renderers exist,
 * which is active — content lives behind each `RemoteTab`'s worker.
 */
export class TabHost {
  #tabs: RemoteTab[] = [];
  #active = 0;
  #nextId = 1;
  readonly #profileDir: string | undefined;
  readonly #downloadsDir: string | undefined;
  readonly #nativeSurface: boolean;
  readonly #hsts: ProfileHsts;
  readonly #cookieJar: ProfileCookies;
  readonly #localStorage: BrowserLocalStorage;
  /** Chrome-level download notification (renderer already wrote the file). */
  onDownload: ((file: DownloadEvent) => void) | null = null;
  /** Chrome hook when a script-opened tab asks to close itself. */
  onTabClosed: ((id: number) => void) | null = null;
  onMediaOutput: ((id: number) => void) | null = null;
  /**
   * Named top-level traversables (HTML §7.1.2.3): `window.open(u,'w')` on an
   * unknown name registers under 'w'; later opens with 'w' reuse that tab.
   */
  readonly #namedTabs = new WeakMap<RemoteTab, Map<string, RemoteTab>>();
  readonly #windowReferences = new WeakMap<RemoteTab, Map<string, RemoteTab>>();
  readonly #initializingTabs = new WeakMap<RemoteTab, Promise<void>>();
  readonly #openers = new WeakMap<RemoteTab, RemoteTab>();
  readonly #severedPeers = new WeakMap<RemoteTab, WeakSet<RemoteTab>>();

  constructor(
    options: { readonly profileDir?: string; readonly downloadsDir?: string; readonly nativeSurface?: boolean } = {},
  ) {
    this.#profileDir = options.profileDir;
    this.#hsts = new ProfileHsts(options.profileDir);
    this.#cookieJar = new ProfileCookies(options.profileDir);
    this.#downloadsDir = options.downloadsDir;
    this.#nativeSurface = options.nativeSurface === true;
    this.#localStorage = new BrowserLocalStorage(options.profileDir ? `${options.profileDir}/local-storage.json` : undefined);
    this.#tabs.push(this.#makeTab(this.#nextId));
    this.#nextId += 1;
  }

  /** Every renderer carries the `_blank` → real-tab hook + cross-tab wires. */
  #makeTab(
    id: number,
    identity?: {
      tabId?: number;
      openerTabId?: number | null;
      windowName?: string;
      scriptOpened?: boolean;
      sandboxTokens?: string;
      openerInfo?: OpenerPolicyInfo;
    },
  ): RemoteTab {
    const tab = new RemoteTab(id, this.#profileDir, this.#downloadsDir, {
      tabId: id,
      ...identity,
    }, {
      hsts: this.#hsts,
      updateHsts: change => {
        this.#hsts.update(change);
        for (const current of this.#tabs) current.syncHsts(change);
      },
      cookies: this.#cookieJar,
    }, this.#nativeSurface, this.#localStorage);
    tab.onNewTabRequest = (req, opener) => {
      void this.openInNewTab(req, opener).catch(() => {
        if (req.windowReferenceId !== null && this.#windowReferences.get(opener)?.has(req.windowReferenceId) !== true) {
          this.#closeWindowReference(opener, req.windowReferenceId);
        }
      });
    };
    tab.onDownload = (file) => this.onDownload?.(file);
    tab.onMediaOutput = () => this.onMediaOutput?.(tab.id);
    tab.onOpenerSevered = () => this.#severOpenerLink(tab);
    tab.onContextGroupChange = () => {
      this.#severOpenerLink(tab);
      for (const target of this.#tabs) if (this.#openers.get(target) === tab) this.#severOpenerLink(target);
      this.#namedTabs.delete(tab);
    };
    tab.onAuxiliaryCloseRequest = (referenceId) => {
      const target = this.#windowReferences.get(tab)?.get(referenceId);
      if (target !== undefined && target.scriptOpened && this.#tabs.includes(target)) {
        this.close(target.id);
        this.onTabClosed?.(target.id);
      }
    };
    tab.onCloseRequest = (self) => {
      this.close(self.id);
      this.onTabClosed?.(self.id);
    };
    tab.onPostMessageRoute = (msg) => {
      const target = this.#tabs.find((t) => t.id === msg.targetTabId);
      if (target === undefined || this.#severedPeers.get(tab)?.has(target) === true) disposeMessage(msg.message.packet);
      else target.deliverWindowMessage(msg);
    };
    // `window.focus()`/`opener.focus()` → activate the target tab in chrome.
    tab.onFocusRequest = (targetId) => {
      this.select(targetId);
    };
    return tab;
  }

  get active(): RemoteTab {
    return this.#tabs[this.#active]!;
  }

  get activeId(): number {
    return this.active.id;
  }

  /** A specific tab's handle (for cross-tab tests/tools beyond the strip). */
  tab(id: number): RemoteTab | undefined {
    return this.#tabs.find((t) => t.id === id);
  }

  get openTabs(): readonly RemoteTab[] {
    return this.#tabs;
  }

  list(): TabSnapshot[] {
    return this.#tabs.map((tab, index) => ({
      id: tab.id,
      title: tab.title,
      url: tab.url,
      active: index === this.#active,
    }));
  }

  /**
   * Export every tab's session history (the shell persists these to disk).
   * The active index travels so a restore reopens the right tab.
   */
  async exportSession(): Promise<{ tabs: { id: number; history: HistorySnapshot }[]; activeIndex: number }> {
    const activeIndex = this.#active;
    const tabs = await Promise.all(this.#tabs.map(async tab => ({
      id: tab.id,
      history: tab.historyCheckpoint() ?? await tab.exportSessionHistory(),
    })));
    return { tabs, activeIndex };
  }

  async stageSession(
    saved: { tabs: readonly { history: HistorySnapshot }[]; activeIndex: number },
  ): Promise<void> {
    if (!saved.tabs.length) return;
    const previous = this.#tabs;
    this.#tabs = [];
    for (let i = 0; i < saved.tabs.length; i += 1) {
      this.#tabs.push(this.#makeTab(this.#nextId));
      this.#nextId += 1;
    }
    this.#active = Math.min(Math.max(saved.activeIndex, 0), this.#tabs.length - 1);
    saved.tabs.forEach(({ history }, i) => this.#tabs[i]!.stageHistory(history));
    await Promise.all(previous.map(tab => tab.dispose()));
  }

  async restoreSession(
    saved: { tabs: readonly { history: HistorySnapshot }[]; activeIndex: number },
  ): Promise<TabSnapshot[]> {
    await this.stageSession(saved);
    const active = this.active;
    if (active.pendingHistory) await active.importSessionHistory(active.pendingHistory);
    return this.list();
  }

  create(): TabSnapshot[] {
    this.#tabs.push(this.#makeTab(this.#nextId));
    this.#nextId += 1;
    this.#active = this.#tabs.length - 1;
    return this.list();
  }

  /**
   * `target=_blank` / `window.open` semantics: a REAL new tab whose
   * sessionStorage starts as a copy of the opener's (then diverges per
   * spec). Named requests reuse the registered traversable; `window.open`
   * requests inherit opener linkage (`window.opener`/`postMessage` back) and
   * the script-closable bit.
   */
  async openInNewTab(req: NewTabRequest, opener: RemoteTab): Promise<TabSnapshot[]> {
    const navigation = {
      initiator: req.initiator ?? opener.url,
      ...(isAddressSpace(req.initiatorAddressSpace) ? { initiatorAddressSpace: req.initiatorAddressSpace } : {}),
      navigationFromDocument: req.navigationFromDocument,
      ...(req.method !== null ? { method: req.method } : {}),
      ...(req.body !== null ? { body: req.body } : {}),
      ...(req.contentType !== null ? { contentType: req.contentType } : {}),
      opaqueInitiator: req.opaqueInitiator,
      suppressAttachment: req.suppressAttachment,
      ...(req.formActionPolicy !== null ? { formActionPolicy: req.formActionPolicy } : {}),
      ...(req.referrerPolicy !== null ? { referrerPolicy: req.referrerPolicy } : {}),
    };
    const reference = req.windowReferenceId;
    let named = this.#namedTabs.get(opener);
    if (req.name !== null) {
      const existing = named?.get(req.name);
      if (existing !== undefined && this.#tabs.includes(existing)) {
        if (reference !== null) this.#linkWindowReference(opener, reference, existing);
        await this.#initializingTabs.get(existing);
        if (req.url !== "") await existing.navigate(req.url, navigation);
        if (!this.#tabs.includes(existing)) return this.list();
        this.#active = this.#tabs.indexOf(existing);
        if (reference !== null) this.#readyWindowReference(opener, reference, existing);
        return this.list();
      }
    }
    const snapshot = req.noopener ? Promise.resolve([]) : opener.exportSessionStorage();
    const reportOnly = parseCoop(req.openerCoopReportOnly);
    const tab = this.#makeTab(this.#nextId, {
      // noopener/noreferrer ⇒ no opener link (spec); else the new tab can
      // postMessage back through the shell's cross-tab router.
      openerTabId: req.noopener ? null : opener.id,
      ...(req.name === null ? {} : { windowName: req.name }),
      scriptOpened: req.scriptOpened,
      ...(req.sandboxTokens !== null ? { sandboxTokens: req.sandboxTokens } : {}),
      // RFC 0031: COOP severing resolves when the OPENED document's response
      // headers land — the opener's origin+coop travel with the request so
      // the pair can be evaluated inside that tab's boot (pre-script).
      ...(req.noopener
        ? {}
        : {
            openerInfo: {
              origin: req.openerOrigin,
              coop: parseCoop(req.openerCoop),
              popup: req.popup,
              ...(req.openerUrl !== null ? { url: req.openerUrl } : {}),
              ...(req.openerUrl !== null && reportOnly !== "unsafe-none" ? {
                reportOnly: {
                  value: reportOnly,
                  documentUrl: req.openerUrl,
                  ...(req.openerReportingEndpoint !== null ? { endpoint: req.openerReportingEndpoint } : {}),
                },
              } : {}),
            },
          }),
    });
    this.#nextId += 1;
    this.#tabs.push(tab);
    if (!req.noopener) this.#openers.set(tab, opener);
    this.#active = this.#tabs.length - 1;
    if (req.name !== null) {
      if (named === undefined) {
        named = new Map();
        this.#namedTabs.set(opener, named);
      }
      named.set(req.name, tab);
    }
    if (reference !== null) this.#linkWindowReference(opener, reference, tab);
    const initializing = snapshot.then(storage => tab.importSessionStorage(storage));
    this.#initializingTabs.set(tab, initializing);
    try {
      await initializing.catch((error: unknown) => {
        if (this.#tabs.includes(tab)) this.close(tab.id);
        throw error;
      });
      if (this.#tabs.includes(tab)) await tab.navigate(req.url || "about:blank", navigation);
      if (reference !== null) this.#readyWindowReference(opener, reference, tab);
    } finally {
      this.#initializingTabs.delete(tab);
    }
    return this.list();
  }

  #linkWindowReference(opener: RemoteTab, referenceId: string, tab: RemoteTab): void {
    let references = this.#windowReferences.get(opener);
    if (references === undefined) {
      references = new Map();
      this.#windowReferences.set(opener, references);
    }
    references.set(referenceId, tab);
    opener.updateAuxiliaryWindow({ kind: "auxiliary-window", state: "connected", referenceId, tabId: tab.id });
  }

  #readyWindowReference(opener: RemoteTab, referenceId: string, tab: RemoteTab): void {
    if (this.#windowReferences.get(opener)?.get(referenceId) !== tab) return;
    opener.updateAuxiliaryWindow({ kind: "auxiliary-window", state: "ready", referenceId });
  }

  #closeWindowReference(opener: RemoteTab, referenceId: string): void {
    this.#windowReferences.get(opener)?.delete(referenceId);
    opener.updateAuxiliaryWindow({ kind: "auxiliary-window", state: "closed", referenceId });
  }

  #forgetAuxiliaryTarget(target: RemoteTab): void {
    for (const opener of this.#tabs) {
      const names = this.#namedTabs.get(opener);
      for (const [name, tab] of names ?? []) {
        if (tab === target) names?.delete(name);
      }
      for (const [referenceId, tab] of this.#windowReferences.get(opener) ?? []) {
        if (tab === target) this.#closeWindowReference(opener, referenceId);
      }
    }
  }

  #severOpenerLink(tab: RemoteTab): void {
    const opener = this.#openers.get(tab);
    if (opener === undefined) return;
    this.#openers.delete(tab);
    tab.updateAuxiliaryWindow({ kind: "auxiliary-window", state: "opener-detached", openerTabId: opener.id });
    for (const [source, receiver] of [[tab, opener], [opener, tab]] as const) {
      const peers = this.#severedPeers.get(source) ?? new WeakSet<RemoteTab>();
      peers.add(receiver);
      this.#severedPeers.set(source, peers);
    }
    this.#forgetAuxiliaryTarget(tab);
  }

  /**
   * Tab duplication: cloned sessionStorage + current URL. Honest boundary —
   * the joint session history list is NOT cloned.
   */
  async duplicate(id = this.activeId): Promise<TabSnapshot[]> {
    const opener = this.#tabs.find((tab) => tab.id === id);
    if (opener === undefined) return this.list();
    return this.openInNewTab(
      {
        url: opener.url,
        initiator: null,
        initiatorAddressSpace: null,
        navigationFromDocument: false,
        method: null,
        body: null,
        contentType: null,
        opaqueInitiator: false,
        suppressAttachment: false,
        formActionPolicy: null,
        sandboxTokens: null,
        referrerPolicy: null,
        popup: false,
        width: null,
        height: null,
        name: null,
        scriptOpened: false,
        windowReferenceId: null,
        noopener: false,
        openerOrigin: null,
        openerCoop: null,
        openerUrl: null,
        openerCoopReportOnly: null,
        openerReportingEndpoint: null,
      },
      opener,
    );
  }

  select(id: number): boolean {
    const index = this.#tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return false;
    this.#active = index;
    return true;
  }

  close(id: number): TabSnapshot[] {
    const target = this.tab(id);
    if (target !== undefined) this.#forgetAuxiliaryTarget(target);
    if (this.#tabs.length <= 1) {
      const old = this.#tabs[0]!;
      this.#tabs = [this.#makeTab(this.#nextId)];
      this.#nextId += 1;
      this.#active = 0;
      void old.dispose();
      return this.list();
    }
    const index = this.#tabs.findIndex((tab) => tab.id === id);
    if (index < 0) return this.list();
    const [removed] = this.#tabs.splice(index, 1);
    if (this.#active >= this.#tabs.length) {
      this.#active = this.#tabs.length - 1;
    } else if (this.#active > index) {
      this.#active -= 1;
    }
    void removed?.dispose();
    return this.list();
  }

  /** Terminate every renderer — server/electron shutdown path. */
  async dispose(): Promise<void> {
    await Promise.all(this.#tabs.map((tab) => tab.dispose()));
    await Promise.all([this.#cookieJar.flush(), this.#hsts.flush()]);
    this.#tabs = [this.#makeTab(this.#nextId)];
    this.#nextId += 1;
    this.#active = 0;
  }
}
