import { spawnFrame, type FrameRenderer } from "./renderer-process.js";
import { MessagePort } from "node:worker_threads";
import type { StoragePortConnector } from "./local-storage.js";
import type { NodeId } from "@browser-engine/ir";
import { disposeMessage, messageTransferList, prepareWindowMessage, type VirtualResource, type WindowMessage } from "@browser-engine/cli/runtime";
import { CookieJar, type AddressSpace, type Coep, type ReportOnlyPolicy } from "@browser-engine/guest";
import type { NetworkResponse } from "@browser-engine/guest";
import { viewportChanged, type EngineViewport, type WheelInput, type WheelRemainder } from "./host-api.js";
import type { LoadNavigationOptions, NewTabInit, SessionStorageSnapshot } from "./session.js";
import type { FrameHistoryPosition, FrameHistoryStep } from "./frame-history.js";
import type { FrameNavigationHandoff, FrameResponseHandoff } from "./site-isolation.js";
import type { EmbeddedResourceElement, EmbeddedResourcePolicy } from "./embedded-resource.js";
import type { ContextKeyInput } from "./browsing-context.js";
import type {
  OopifLoadMsg,
  OopifReply,
  OopifRequest,
  OopifResultMsg,
} from "./oopif-worker.js";

interface PendingCall {
  readonly resolve: (msg: OopifResultMsg) => void;
  readonly reject: (err: Error) => void;
  readonly navigation: boolean;
}

export interface IsolatedFrameDeps {
  /** The iframe element nodeId in the parent document. */
  readonly ownerElement: NodeId;
  readonly windowName?: string;
  /** Outbound child→parent postMessage delivery (routes via the parent ctx). */
  readonly onMessageOut: (
    frame: IsolatedFrame,
    message: WindowMessage,
    origin: string,
  ) => void;
  /**
   * `target=_parent`/`_top`/`parent.location=` inside the remote frame asks
   * the embedder to navigate (the worker's RemoteParent relays it).
   */
  readonly onNavigateOut?: (frame: IsolatedFrame, url: string, options: LoadNavigationOptions, destination: "parent" | "top") => void;
  readonly onNewTab?: (url: string, init?: NewTabInit) => void;
  readonly onHistory?: (frame: IsolatedFrame, step: FrameHistoryStep, operation: "initial" | "push" | "replace") => void;
  readonly onHistoryDiscard?: (frame: IsolatedFrame, ids: readonly number[]) => void;
  readonly onHistoryGo?: (frame: IsolatedFrame, delta: number) => void;
  readonly onFrame?: (frame: IsolatedFrame) => void;
  readonly onHandoff?: (frame: IsolatedFrame, navigation: FrameNavigationHandoff) => Promise<boolean>;
  /**
   * url→html fixtures: a virtual transport inside the worker (tests /
   * engine:// pages); absent ⇒ the worker runs a real network stack.
   */
  readonly resources?: Readonly<Record<string, VirtualResource>>;
  readonly workerUrl?: string | URL;
  readonly credentiallessPartition?: () => MessagePort;
  readonly connectStoragePort?: StoragePortConnector;
}

export class IsolatedFrame {
  readonly ownerElement: NodeId;
  #worker: FrameRenderer;
  #windowName: string;
  #seq = 0;
  #latestNavigationRequest = 0;
  #pending = new Map<number, PendingCall>();
  #png: Uint8Array | undefined;
  #closed = false;
  #disposed = false;
  #lastRestart: number | null = null;
  #pumping = false;
  #imageRequestsActive = true;
  #background = false;
  #hidden = false;
  #onMessageOut: IsolatedFrameDeps["onMessageOut"];
  readonly #onNav: IsolatedFrameDeps["onNavigateOut"];
  readonly #onNewTab: IsolatedFrameDeps["onNewTab"];
  readonly #onHistory: IsolatedFrameDeps["onHistory"];
  readonly #onHistoryDiscard: IsolatedFrameDeps["onHistoryDiscard"];
  readonly #onHistoryGo: IsolatedFrameDeps["onHistoryGo"];
  readonly #onFrame: IsolatedFrameDeps["onFrame"];
  readonly #onHandoff: IsolatedFrameDeps["onHandoff"];
  readonly #handoffs = new Map<number, Promise<boolean>>();
  readonly #resources: Readonly<Record<string, VirtualResource>> | undefined;
  readonly #workerUrl: string | URL;
  readonly #credentiallessPartition: (() => MessagePort) | undefined;
  readonly #connectStoragePort: StoragePortConnector | undefined;
  readonly #cookies = new CookieJar();
  #storage: SessionStorageSnapshot = { areas: [] };
  #loadOptions: Omit<OopifLoadMsg, "id" | "type" | "navigationResponse" | "recovery" | "credentiallessPartition"> | null = null;
  #nextHistoryId = 1;
  /** The committed URL (post-redirect), reported by the worker. */
  url = "about:blank";
  title = "";
  #intrinsicSize: OopifResultMsg["intrinsicSize"];
  historyStep: FrameHistoryStep | undefined;
  #historyPosition: FrameHistoryPosition = { index: -1, length: 0 };

  constructor(deps: IsolatedFrameDeps) {
    this.ownerElement = deps.ownerElement;
    this.#windowName = deps.windowName ?? "";
    this.#onMessageOut = deps.onMessageOut;
    this.#onNav = deps.onNavigateOut;
    this.#onNewTab = deps.onNewTab;
    this.#onHistory = deps.onHistory;
    this.#onHistoryDiscard = deps.onHistoryDiscard;
    this.#onHistoryGo = deps.onHistoryGo;
    this.#onFrame = deps.onFrame;
    this.#onHandoff = deps.onHandoff;
    this.#resources = deps.resources;
    this.#workerUrl = deps.workerUrl ?? new URL("./oopif-worker.js", import.meta.url);
    this.#credentiallessPartition = deps.credentiallessPartition;
    this.#connectStoragePort = deps.connectStoragePort;
    this.#worker = this.#spawn();
  }

  #spawn(): FrameRenderer {
    const worker = spawnFrame(String(this.#workerUrl), this.#connectStoragePort);
    worker.unref();
    worker.on("message", (raw: OopifReply) => {
      if (this.#worker === worker) this.#onReply(raw);
      else if (raw.type === "postMessage") disposeMessage(raw.message.packet);
    });
    worker.once("error", () => this.#workerExited(worker));
    worker.once("exit", () => this.#workerExited(worker));
    if (this.#hidden) worker.postMessage({ type: "visibility", hidden: true } satisfies OopifRequest);
    if (this.#background) worker.postMessage({ type: "memory-budget", background: true } satisfies OopifRequest);
    if (!this.#imageRequestsActive) worker.postMessage({ type: "image-activity", active: false } satisfies OopifRequest);
    return worker;
  }

  #workerExited(worker: FrameRenderer): void {
    if (this.#closed || this.#worker !== worker) return;
    this.#close(new Error("oopif worker exited"));
    const options = this.#loadOptions;
    const step = this.historyStep;
    const now = performance.now();
    if (this.#disposed || options === null || step === undefined ||
      (this.#lastRestart !== null && now - this.#lastRestart < 10_000)) {
      this.#png = undefined;
      this.#onFrame?.(this);
      return;
    }
    this.#lastRestart = now;
    try {
      this.#worker = this.#spawn();
    } catch {
      this.#png = undefined;
      this.#onFrame?.(this);
      return;
    }
    this.#closed = false;
    const replacement = this.#worker;
    const credentiallessPartition = this.#credentiallessPartition?.();
    void this.#call({
      ...options,
      type: "load",
      url: step.snapshot.entry.url,
      windowName: this.#windowName,
      ...(credentiallessPartition !== undefined ? { credentiallessPartition } : {}),
      recovery: {
        step,
        nextHistoryId: this.#nextHistoryId,
        position: this.#historyPosition,
        cookies: this.#cookies.snapshot(),
        storage: this.#storage,
      },
    }).then((result) => {
      if (this.#worker !== replacement || this.#closed) return;
      if (result.ok) this.#onFrame?.(this);
      else void replacement.terminate();
    }).catch(() => undefined);
  }

  #close(err: Error): void {
    this.#closed = true;
    this.#pumping = false;
    for (const [, p] of this.#pending) p.reject(err);
    this.#pending.clear();
    this.#handoffs.clear();
  }

  #onReply(msg: OopifReply): void {
    if (this.#closed) {
      if (msg.type === "postMessage") disposeMessage(msg.message.packet);
      return;
    }
    if (msg.type === "pump-complete") {
      this.#pumping = false;
      return;
    }
    if (msg.type === "history") {
      this.#nextHistoryId = Math.max(this.#nextHistoryId, msg.step.id + 1);
      this.historyStep = msg.step;
      this.#onHistory?.(this, msg.step, msg.operation);
      return;
    }
    if (msg.type === "session-storage") {
      this.#storage = msg.storage;
      return;
    }
    if (msg.type === "cookie-update") {
      this.#cookies.applySharedChanges([msg.cookie]);
      return;
    }
    if (msg.type === "history-discard") {
      this.#onHistoryDiscard?.(this, msg.ids);
      return;
    }
    if (msg.type === "history-go") {
      this.#onHistoryGo?.(this, msg.delta);
      return;
    }
    if (msg.type === "history-position-request") {
      this.#worker.postMessage({ type: "history-position", position: this.#historyPosition, id: msg.id } satisfies OopifRequest);
      return;
    }
    if (msg.type === "window-name") {
      this.#windowName = msg.name;
      return;
    }
    if (msg.type === "navigation-handoff") {
      if (msg.id !== undefined && msg.id !== this.#latestNavigationRequest) return;
      const handoff = (this.#onHandoff?.(this, msg.navigation) ?? Promise.resolve(false)).catch(() => false);
      if (msg.id !== undefined) this.#handoffs.set(msg.id, handoff);
      return;
    }
    if (msg.type === "frame") {
      this.#updateFrame(msg);
      this.#onFrame?.(this);
      return;
    }
    if (msg.type === "postMessage") {
      this.#onMessageOut(this, msg.message, msg.sourceOrigin);
      return;
    }
    if (msg.type === "popup") {
      this.#onNewTab?.(msg.url, msg.init);
      return;
    }
    if (msg.type === "nav") {
      // The remote document asked to navigate its embedder
      // (target=_parent/_top, parent.location=…).
      this.#onNav?.(this, msg.url, msg.options, msg.destination);
      return;
    }
    if (msg.type === "result") {
      const pending = this.#pending.get(msg.id);
      if (pending === undefined) return;
      this.#pending.delete(msg.id);
      const handoff = this.#handoffs.get(msg.id);
      this.#handoffs.delete(msg.id);
      if (pending.navigation && msg.id !== this.#latestNavigationRequest) {
        pending.resolve({ ...msg, ok: false });
        return;
      }
      if (handoff !== undefined) {
        void handoff.then((accepted) => pending.resolve(accepted ? { ...msg, ok: true } : msg));
        return;
      }
      if (msg.ok) {
        this.#updateFrame(msg);
      }
      pending.resolve(msg);
    }
  }

  #updateFrame(msg: Pick<OopifResultMsg, "url" | "title" | "png" | "intrinsicSize">): void {
    if (msg.url !== undefined) {
      this.url = msg.url;
      this.#intrinsicSize = msg.intrinsicSize;
    }
    if (msg.title !== undefined) this.title = msg.title;
    if (msg.png !== undefined) this.#png = msg.png;
  }

  #call(msg: { type: "load" | "navigate" | "viewport" | "history-restore" | "wheel" | "key" | "storage-flush" } & Record<string, unknown>): Promise<OopifResultMsg> {
    if (this.#closed) return Promise.reject(new Error("oopif disposed"));
    const id = ++this.#seq;
    const navigation = msg.type === "load" || msg.type === "navigate";
    if (navigation) this.#latestNavigationRequest = id;
    return new Promise<OopifResultMsg>((resolve, reject) => {
      this.#pending.set(id, { resolve, reject, navigation });
      const partition = msg["credentiallessPartition"];
      this.#worker.postMessage({ ...msg, id }, partition instanceof MessagePort ? [partition] : []);
    });
  }

  async flushSessionStorage(): Promise<void> {
    if (this.#closed) return;
    const result = await this.#call({ type: "storage-flush" }).catch((error: unknown) => {
      if (this.#closed) return undefined;
      throw error;
    });
    if (result?.ok === false) throw new Error(result.error ?? "Frame storage flush failed");
  }

  cancelPendingNavigation(): void {
    if (this.#closed) return;
    this.#latestNavigationRequest = 0;
    this.#worker.postMessage({ type: "cancel-navigation" } satisfies OopifRequest);
  }

  setHistoryPosition(position: FrameHistoryPosition): void {
    if (this.#closed || (this.#historyPosition.index === position.index && this.#historyPosition.length === position.length)) return;
    this.#historyPosition = position;
    this.#worker.postMessage({ type: "history-position", position } satisfies OopifRequest);
  }

  requestPump(): void {
    if (this.#closed || this.#pumping || !this.#imageRequestsActive) return;
    this.#pumping = true;
    this.#worker.postMessage({ type: "pump" } satisfies OopifRequest);
  }

  async wheelAt(input: WheelInput): Promise<WheelRemainder> {
    if (this.#closed || !this.#imageRequestsActive) return null;
    const worker = this.#worker;
    const result = await this.#call({ type: "wheel", input }).catch(() => null);
    return this.#worker === worker && result?.ok === true ? result.wheelRemainder ?? null : null;
  }

  async keyAtFocus(input: ContextKeyInput, phase: "down" | "up"): Promise<string | null> {
    if (this.#closed || !this.#imageRequestsActive) return null;
    const worker = this.#worker;
    const result = await this.#call({ type: "key", input, phase }).catch(() => null);
    return this.#worker === worker && result?.ok === true ? result.scrollKey ?? null : null;
  }

  disconnectWebSocketsForHistory(): void {
    if (!this.#closed) this.#worker.postMessage({ type: "disconnect-websockets-for-history" } satisfies OopifRequest);
  }

  setHidden(hidden: boolean): void {
    if (this.#hidden === hidden) return;
    this.#hidden = hidden;
    if (!this.#closed) this.#worker.postMessage({ type: "visibility", hidden } satisfies OopifRequest);
  }

  setMemoryPressure(background: boolean): void {
    if (this.#background === background) return;
    this.#background = background;
    if (!this.#closed) this.#worker.postMessage({ type: "memory-budget", background } satisfies OopifRequest);
  }

  setFrameImageRequestsActive(active: boolean): void {
    if (this.#imageRequestsActive === active) return;
    this.#imageRequestsActive = active;
    if (!this.#closed) this.#worker.postMessage({ type: "image-activity", active } satisfies OopifRequest);
  }

  async applyFrameViewport(viewport: EngineViewport): Promise<boolean> {
    const previous = this.#loadOptions;
    if (previous === null || !viewportChanged(previous.viewport, viewport)) return false;
    this.#loadOptions = { ...previous, viewport };
    if (this.#closed) return false;
    const worker = this.#worker;
    const result = await this.#call({ type: "viewport", viewport }).catch(() => null);
    if (result?.ok === true) return true;
    if (this.#worker === worker && !this.#closed && this.#loadOptions.viewport === viewport) {
      this.#loadOptions = { ...this.#loadOptions, viewport: previous.viewport };
    }
    return false;
  }

  async restoreHistory(step: FrameHistoryStep, sameWorker: boolean): Promise<boolean> {
    const result = await this.#call({ type: "history-restore", step, sameWorker });
    if (result.ok) this.historyStep = result.historyStep ?? step;
    return result.ok;
  }

  async load(opts: {
    readonly url: string;
    readonly viewport: EngineViewport;
    readonly ancestorOrigins: readonly string[];
    readonly credentialless?: boolean;
    readonly parentUrl: string;
    readonly parentIsTopLevel: boolean;
    readonly sandboxTokens?: readonly string[];
    readonly initiatorAddressSpace?: AddressSpace;
    readonly referrerPolicy?: string;
    readonly initiatorCoep?: "require-corp" | "credentialless" | "unsafe-none";
    readonly initiatorCoepReportOnly?: ReportOnlyPolicy<Coep>;
    readonly navigationResponse?: NetworkResponse;
    readonly navigationOptions?: LoadNavigationOptions;
    readonly embeddingDestination?: EmbeddedResourceElement;
    readonly embeddingPolicy?: EmbeddedResourcePolicy;
  }): Promise<boolean> {
    const credentiallessPartition = this.#credentiallessPartition?.();
    this.#loadOptions = {
      url: opts.url,
      viewport: opts.viewport,
      ancestorOrigins: opts.ancestorOrigins,
      ...(opts.embeddingDestination === undefined ? {} : { embeddingDestination: opts.embeddingDestination }),
      ...(opts.embeddingPolicy === undefined ? {} : { embeddingPolicy: opts.embeddingPolicy }),
      ...(opts.credentialless !== undefined ? { credentialless: opts.credentialless } : {}),
      parentUrl: opts.parentUrl,
      parentIsTopLevel: opts.parentIsTopLevel,
      ...(opts.sandboxTokens !== undefined ? { sandboxTokens: opts.sandboxTokens } : {}),
      ...(opts.initiatorAddressSpace !== undefined ? { initiatorAddressSpace: opts.initiatorAddressSpace } : {}),
      ...(opts.referrerPolicy !== undefined ? { referrerPolicy: opts.referrerPolicy } : {}),
      ...(opts.initiatorCoep !== undefined
        ? { initiatorCoep: opts.initiatorCoep }
        : {}),
      ...(opts.initiatorCoepReportOnly !== undefined ? { initiatorCoepReportOnly: opts.initiatorCoepReportOnly } : {}),
      ...(this.#resources !== undefined ? { resources: this.#resources } : {}),
    };
    const res = await this.#call({
      ...this.#loadOptions,
      type: "load",
      windowName: this.#windowName,
      ...(credentiallessPartition !== undefined ? { credentiallessPartition } : {}),
      ...(opts.navigationResponse !== undefined ? { navigationResponse: opts.navigationResponse } : {}),
      ...(opts.navigationOptions !== undefined ? { navigationOptions: opts.navigationOptions } : {}),
    });
    if (!res.ok) return false;
    // The load reply carries the first frame's pixels synchronously.
    return true;
  }

  setCredentiallessMode(credentialless: boolean): void {
    if (this.#loadOptions === null || this.#closed || (this.#loadOptions.credentialless === true) === credentialless) return;
    this.#loadOptions = { ...this.#loadOptions, credentialless };
    this.#worker.postMessage({ type: "credentialless-mode", credentialless } satisfies OopifRequest);
  }

  /** Attribute-drift / named-target navigation of the remote document. */
  async navigate(url: string, options?: LoadNavigationOptions, sandboxTokens?: readonly string[] | null): Promise<null> {
    const res = await this.#call({ type: "navigate", url, options, sandboxTokens });
    if (res.ok && this.#loadOptions !== null && sandboxTokens !== undefined) {
      const { sandboxTokens: previous, ...load } = this.#loadOptions;
      if (sandboxTokens !== null || previous !== undefined) {
        this.#loadOptions = { ...load, ...(sandboxTokens !== null ? { sandboxTokens } : {}) };
      }
    }
    return null;
  }

  async commitNavigation(navigation: FrameResponseHandoff): Promise<boolean> {
    const result = await this.#call({
      type: "navigate",
      url: navigation.response.url,
      options: { push: navigation.push },
      navigationResponse: navigation.response,
    });
    return result.ok;
  }

  /** The child's composited bitmap (PNG bytes), or undefined before paint. */
  get rendererPid(): number | undefined { return this.#worker.pid; }

  get framePngBytes(): Uint8Array | undefined {
    return this.#png;
  }

  get intrinsicSize(): OopifResultMsg["intrinsicSize"] {
    return this.#intrinsicSize;
  }

  get windowName(): string {
    return this.#windowName;
  }

  /**
   * Parent→child postMessage (parent's `childProxy.postMessage` called this).
   * `targetOrigin` is re-checked inside the worker against the child's own
   * committed origin.
   */
  deliverRemoteMessage(
    data: unknown,
    targetOrigin: unknown,
    sourceOrigin: string,
    sourceUrl: string,
    transfer?: unknown,
  ): void {
    const message = prepareWindowMessage(data, targetOrigin, transfer);
    if (this.#closed) {
      disposeMessage(message.packet);
      return;
    }
    try {
      this.#worker.postMessage({
        type: "deliver",
        message,
        sourceOrigin,
        sourceUrl,
      } satisfies OopifRequest, messageTransferList(message.packet));
    } catch {
      disposeMessage(message.packet);
    }
  }

  /**
   * The cross-origin WindowProxy the embedder sees: `postMessage`, `closed`,
   * `location.href` (HTML §7.4.3 cross-origin objects).
   */
  proxyFor(source: { readonly url: string; readonly serializedOrigin?: string }): Record<string, unknown> {
    return {
      postMessage: (data: unknown, targetOrigin?: unknown, transfer?: unknown) => {
        // event.origin inside the remote document names the SENDER.
        const sourceOrigin = source.serializedOrigin ?? (URL.canParse(source.url) ? new URL(source.url).origin : "null");
        this.deliverRemoteMessage(data, targetOrigin, sourceOrigin, source.url, transfer);
      },
      closed: this.#closed,
      location: { href: this.url },
      get document(): never {
        throw new DOMException("Blocked cross-origin access to a document", "SecurityError");
      },
    };
  }

  /** Cross-origin frames never expose a document — always null. */
  documentFor(): null {
    return null;
  }

  /** No guest intents to drain parent-side — the worker owns its queue. */
  drainIntents(): Promise<null> {
    return Promise.resolve(null);
  }

  /** Honest boundary: the page lives in another process — never a PageState. */
  get page(): null {
    return null;
  }

  /** Honest boundary: the sandbox globals live in another process. */
  get globals(): null {
    return null;
  }

  canGoBack(): boolean {
    return this.#historyPosition.index > 0;
  }

  canGoForward(): boolean {
    const { index, length } = this.#historyPosition;
    return index >= 0 && index < length - 1;
  }

  get closed(): boolean {
    return this.#closed;
  }

  async killRenderer(): Promise<void> {
    if (!this.#closed) await this.#worker.terminate();
  }

  dispose(): void {
    this.#disposed = true;
    if (this.#closed) return;
    this.#close(new Error("oopif disposed"));
    try {
      this.#worker.postMessage({ type: "dispose" } satisfies OopifRequest);
    } catch {
      void this.#worker.terminate();
      return;
    }
    const worker = this.#worker;
    const timeout = setTimeout(() => { void worker.terminate(); }, 1_000);
    timeout.unref();
    worker.once("exit", () => clearTimeout(timeout));
  }
}
