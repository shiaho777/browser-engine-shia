import { RendererMemory } from "./renderer-memory.js";
/**
 * RFC 0030 — the out-of-process iframe WORKER. Runs inside the web-content
 * process as a `node:worker_threads` worker: one worker per isolated child
 * navigable. It owns a full `BrowsingContext` (nested iframes inside an
 * OOPIF work — deeper cross-origin frames isolate recursively), its own
 * network stack + cookie jar, and its own storage registries.
 *
 * Wire protocol is plain structured-clone messages (not the generated IPC
 * codec — that codec is the browser↔content boundary; this boundary is
 * content-internal). `resources` fixtures let tests drive a virtual
 * transport; absent ⇒ a real network stack is built.
 */
import { parentPort, workerData } from "node:worker_threads";
import type { MessagePort } from "node:worker_threads";
import { storagePortLinks } from "./local-storage.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { bindNetworkWirePort, CookieJar, createBrowserNetworkStack } from "@browser-engine/guest";
import type { AddressSpace, BrowserNetworkStack, Coep, NetworkResponse, ReportOnlyPolicy, StoredCookie } from "@browser-engine/guest";
import {
  disposeMessage, messageTransferList, virtualNetworkTransport, type VirtualResource, type WindowMessage,
} from "@browser-engine/cli/runtime";
import { CspContext, setImageDecodeBackground } from "@browser-engine/cli/runtime";
import type { EmbeddedResourceElement, EmbeddedResourcePolicy } from "./embedded-resource.js";
import { svgDocumentSizing } from "./embedded-resource.js";
import type { EngineViewport, WheelInput, WheelRemainder } from "./host-api.js";
import { BrowsingContext, type ContextKeyInput } from "./browsing-context.js";
import { CredentiallessPartition } from "./credentialless.js";
import type { BrowsingContextDeps, FrameChild } from "./browsing-context.js";
import { trimIdleRendering, type PageFrame } from "./page.js";
import type { FrameHistoryPosition, FrameHistoryStep } from "./frame-history.js";
import { canRejoinFrame, siteIsolationKey, type FrameNavigationHandoff } from "./site-isolation.js";
import {
  LocalStorageRegistry, SessionStorageRegistry, type LoadNavigationOptions, type NavigationInit, type NewTabInit,
  isSupersededNavigation, supersededNavigation, type SessionHost, type SessionStorageSnapshot,
} from "./session.js";

export interface OopifRecovery {
  readonly step: FrameHistoryStep;
  readonly nextHistoryId: number;
  readonly position: FrameHistoryPosition;
  readonly cookies: readonly StoredCookie[];
  readonly storage: SessionStorageSnapshot;
}

export interface OopifLoadMsg {
  readonly type: "load";
  readonly id: number;
  readonly windowName?: string;
  readonly url: string;
  readonly viewport: EngineViewport;
  readonly credentialless?: boolean;
  readonly credentiallessPartition?: MessagePort;
  readonly ancestorOrigins: readonly string[];
  /** The embedder's URL — becomes `window.parent`'s remote location. */
  readonly parentUrl: string;
  readonly parentIsTopLevel: boolean;
  readonly sandboxTokens?: readonly string[];
  readonly initiatorAddressSpace?: AddressSpace;
  readonly referrerPolicy?: string;
  readonly navigationOptions?: LoadNavigationOptions;
  readonly navigationResponse?: NetworkResponse;
  readonly embeddingDestination?: EmbeddedResourceElement;
  readonly embeddingPolicy?: EmbeddedResourcePolicy;
  readonly recovery?: OopifRecovery;
  /** RFC 0031: the embedder's COEP gates this child document fetch. */
  readonly initiatorCoep?: "require-corp" | "credentialless" | "unsafe-none";
  readonly initiatorCoepReportOnly?: ReportOnlyPolicy<Coep>;
  /** url→html fixtures: a virtual transport replaces the network stack. */
  readonly resources?: Readonly<Record<string, VirtualResource>>;
}

export interface OopifNavigateMsg {
  readonly type: "navigate";
  readonly id: number;
  readonly url: string;
  readonly options?: LoadNavigationOptions;
  readonly sandboxTokens?: readonly string[] | null;
  readonly navigationResponse?: NetworkResponse;
}

export interface OopifDeliverMsg {
  readonly type: "deliver";
  readonly message: WindowMessage;
  readonly sourceOrigin: string;
  readonly sourceUrl: string;
}

export interface OopifDisposeMsg {
  readonly type: "dispose";
}

export type OopifRequest =
  | OopifLoadMsg
  | OopifNavigateMsg
  | OopifDeliverMsg
  | OopifDisposeMsg
  | { readonly type: "cancel-navigation" }
  | { readonly type: "pump" }
  | { readonly type: "disconnect-websockets-for-history" }
  | { readonly type: "visibility"; readonly hidden: boolean }
  | { readonly type: "memory-budget"; readonly background: boolean }
  | { readonly type: "image-activity"; readonly active: boolean }
  | { readonly type: "viewport"; readonly id: number; readonly viewport: EngineViewport }
  | { readonly type: "wheel"; readonly id: number; readonly input: WheelInput }
  | { readonly type: "key"; readonly id: number; readonly input: ContextKeyInput; readonly phase: "down" | "up" }
  | { readonly type: "storage-flush"; readonly id: number }
  | { readonly type: "history-position"; readonly position: FrameHistoryPosition; readonly id?: number }
  | { readonly type: "credentialless-mode"; readonly credentialless: boolean }
  | { readonly type: "history-restore"; readonly id: number; readonly step: FrameHistoryStep; readonly sameWorker: boolean };

export interface OopifResultMsg {
  readonly type: "result";
  readonly id: number;
  readonly ok: boolean;
  readonly url?: string;
  readonly title?: string;
  readonly png?: Uint8Array;
  readonly intrinsicSize?: ReturnType<typeof svgDocumentSizing>;
  readonly historyStep?: FrameHistoryStep;
  readonly wheelRemainder?: WheelRemainder;
  readonly scrollKey?: string | null;
  readonly error?: string;
}

export interface OopifPostMessageMsg {
  readonly type: "postMessage";
  readonly message: WindowMessage;
  readonly sourceOrigin: string;
}

/** `target=_parent`/`_top` (or `parent.location=`) inside the remote frame. */
export interface OopifNavReplyMsg {
  readonly type: "nav";
  readonly url: string;
  readonly options: LoadNavigationOptions;
  readonly destination: "parent" | "top";
}

export type OopifReply =
  | OopifResultMsg
  | OopifPostMessageMsg
  | OopifNavReplyMsg
  | { readonly type: "popup"; readonly url: string; readonly init?: NewTabInit }
  | { readonly type: "history"; readonly step: FrameHistoryStep; readonly operation: "initial" | "push" | "replace" }
  | { readonly type: "history-discard"; readonly ids: readonly number[] }
  | { readonly type: "history-go"; readonly delta: number }
  | { readonly type: "history-position-request"; readonly id: number }
  | { readonly type: "window-name"; readonly name: string }
  | { readonly type: "navigation-handoff"; readonly id?: number; readonly navigation: FrameNavigationHandoff }
  | { readonly type: "pump-complete" }
  | { readonly type: "session-storage"; readonly storage: SessionStorageSnapshot }
  | { readonly type: "cookie-update"; readonly cookie: StoredCookie }
  | { readonly type: "frame"; readonly url: string; readonly title: string; readonly png?: Uint8Array };

const port: MessagePort = (() => {
  if (parentPort === null) {
    throw new Error("oopif-worker: must run under node:worker_threads");
  }
  return parentPort;
})();

const storagePort = (workerData as { readonly storagePort?: MessagePort } | null)?.storagePort;
const networkPort = (workerData as { readonly networkPort?: MessagePort } | null)?.networkPort;
if (networkPort !== undefined) bindNetworkWirePort(networkPort, true);
const links = storagePort === undefined ? undefined : storagePortLinks(storagePort);
const linkedLocalStorage = links === undefined ? undefined : new LocalStorageRegistry(undefined, links.local.link);
const linkedSessionStorage = links === undefined ? undefined : new SessionStorageRegistry(undefined, links.session.link);
if (linkedLocalStorage !== undefined) links?.local.bind(update => linkedLocalStorage.receive(update));
if (linkedSessionStorage !== undefined) links?.session.bind(update => linkedSessionStorage.receive(update));
let ctx: BrowsingContext | null = null;
let imageRequestsActive = true;
let activeRequests = 0;
const memory = new RendererMemory(() => closing || activeRequests > 0 || ctx?.page?.media?.isPlaying() === true,
  0, "renderer", () => trimIdleRendering(ctx?.page ? [ctx.page] : []));
let background = false;
let hidden = false;
let remoteParent: RemoteParent | null = null;
let network: BrowserNetworkStack | null = null;
let sessionStores: SessionStorageRegistry | null = null;
let storageRevision = -1;
let sandboxTokens: ReadonlySet<string> | undefined;
let credentiallessMode = false;
let topPartition: CredentiallessPartition | undefined;
interface OopifOperation {
  navigationId?: number;
  outbound?: OopifPostMessageMsg[];
}
const requestScope = new AsyncLocalStorage<OopifOperation>();
let publishedDocument: SessionHost["navigationDocument"] = null;
let publishedUrl = "about:blank";
let historyPositionRequest = 0;
const pendingHistoryPositions = new Map<number, (position: FrameHistoryPosition) => void>();

function requestHistoryPosition(): Promise<FrameHistoryPosition> {
  const id = ++historyPositionRequest;
  return new Promise(resolve => {
    pendingHistoryPositions.set(id, resolve);
    port.postMessage({ type: "history-position-request", id } satisfies OopifReply);
  });
}

function sendWindowMessage(reply: OopifPostMessageMsg): void {
  try {
    port.postMessage(reply, messageTransferList(reply.message.packet));
  } catch {
    disposeMessage(reply.message.packet);
  }
}

function handoff(navigation: FrameNavigationHandoff): void {
  const navigationId = requestScope.getStore()?.navigationId;
  port.postMessage({
    type: "navigation-handoff", navigation, ...(navigationId === undefined ? {} : { id: navigationId }),
  } satisfies OopifReply);
}

/**
 * The remote embedder, made concrete: a real `BrowsingContext` (so
 * `deps.parent`/`deps.root` and every `instanceof BrowsingContext` narrow
 * still hold) whose ONLY outbound verbs are port messages — `deliverMessage`
 * ⇒ `postMessage` reply to the embedder thread; `navigate` ⇒ `nav` reply so
 * `target=_parent`/`_top`/`parent.location=` navigates the real embedder.
 * It never loads a page: `page`/`globals` stay null and its WindowProxy
 * exposes no `document` (cross-origin by construction).
 */
class RemoteParent extends BrowsingContext {
  readonly #remoteUrl: string;
  readonly #isTopLevel: boolean;

  constructor(deps: BrowsingContextDeps, url: string, isTopLevel: boolean) {
    super(deps);
    this.#remoteUrl = url;
    this.#isTopLevel = isTopLevel;
  }

  override get url(): string {
    return this.#remoteUrl;
  }

  override get isTopLevel(): boolean {
    return this.#isTopLevel;
  }

  /** child→embedder: `window.parent.postMessage` lands here via proxyFor. */
  override deliverPreparedMessage(
    message: WindowMessage,
    source: FrameChild,
    sourceOrigin?: string,
  ): void {
    const reply: OopifPostMessageMsg = {
      type: "postMessage",
      message,
      sourceOrigin: sourceOrigin ?? (source instanceof BrowsingContext ? source.messageOrigin : "null"),
    };
    const rootHost = ctx?.sessionHost;
    const sourcePending = source instanceof BrowsingContext &&
      source.sessionHost.navigationDocument !== (source.page?.runtime?.navigationDocument ?? null);
    const outboundWindowMessages = requestScope.getStore()?.outbound;
    if (outboundWindowMessages !== undefined && (outboundWindowMessages.length > 0 || sourcePending ||
      rootHost?.navigationDocument !== publishedDocument || rootHost.currentUrl !== publishedUrl)) {
      outboundWindowMessages.push(reply);
      return;
    }
    checkpointStorage();
    sendWindowMessage(reply);
  }

  /** Embedder-side navigation request — completes in the parent thread. */
  override navigate(url: string, options: LoadNavigationOptions = {}): Promise<PageFrame> {
    port.postMessage({ type: "nav", url, options, destination: "parent" } satisfies OopifNavReplyMsg);
    // The navigation is unobservable from this thread; stay pending so the
    // caller's intent queue simply never sees a completion (spec-wise the
    // embedder's navigation races everything anyway).
    return new Promise<PageFrame>(() => {});
  }

  protected override enqueueDocumentNavigation(url: string, options: NavigationInit, destination: "parent" | "top" = "parent"): void {
    port.postMessage({ type: "nav", url, options, destination } satisfies OopifNavReplyMsg);
  }
}

function publishedFrameState(context: BrowsingContext) {
  publishedDocument = context.page?.runtime?.navigationDocument ?? null;
  publishedUrl = context.url;
  const png = context.page?.pngBytes;
  const intrinsicSize = svgDocumentSizing(context.page);
  return { url: publishedUrl, title: context.title, ...(png === undefined ? {} : { png }),
    ...(intrinsicSize === undefined ? {} : { intrinsicSize }) };
}

async function handleLoad(msg: OopifLoadMsg | OopifNavigateMsg): Promise<OopifResultMsg> {
  const id = msg.id;
  try {
    if (msg.type === "load") {
      sandboxTokens = msg.sandboxTokens !== undefined ? new Set(msg.sandboxTokens) : undefined;
      credentiallessMode = msg.credentialless === true;
      // Pin the load-time values — the union-typed `msg` doesn't narrow
      // inside escaping closures.
      const ancestors = msg.ancestorOrigins;
      const viewport = msg.viewport;
      const url = msg.url;
      const parentUrl = msg.parentUrl;
      const jar = links?.cookies ?? new CookieJar((cookie) => port.postMessage({ type: "cookie-update", cookie } satisfies OopifReply));
      if (!links) jar.applySharedChanges(msg.recovery?.cookies ?? []);
      if (!credentiallessMode && msg.navigationResponse) await jar.prepare(new URL(msg.navigationResponse.url));
      const stack = (network ??= createBrowserNetworkStack({
        baseUrl: url,
        jar,
        ...(msg.resources !== undefined ? { transport: virtualNetworkTransport(new Map(Object.entries(msg.resources))) } : {}),
      }));
      if (topPartition) msg.credentiallessPartition?.close();
      else topPartition = new CredentiallessPartition(stack, msg.credentiallessPartition);
      if (msg.navigationResponse?.setCookieHeaders !== undefined) {
        const jar = credentiallessMode ? topPartition.network.jar : stack.jar;
        await jar.prepare(new URL(msg.navigationResponse.url));
        jar.storeFromSetCookie(msg.navigationResponse.url, msg.navigationResponse.setCookieHeaders);
      }
      // The remote embedder: `parent`/`top` globals and _parent/_top
      // navigations resolve against it — structurally, before any child
      // script runs (no post-commit patching).
      remoteParent = new RemoteParent(
        {
          network: stack,
          localRegistry: new LocalStorageRegistry(),
          sessionStores: new SessionStorageRegistry(),
          parent: null,
          topDocumentPartition: topPartition,
          depth: 0,
          viewportFor: () => viewport,
        },
        parentUrl,
        msg.parentIsTopLevel,
      );
      const parent_ = remoteParent;
      const stores = linkedSessionStorage ?? new SessionStorageRegistry();
      sessionStores = stores;
      if (msg.recovery !== undefined && linkedSessionStorage === undefined) stores.restore(msg.recovery.storage);
      ctx = new BrowsingContext({
        network: stack,
        ...(msg.embeddingDestination === undefined ? {} : { embeddingDestination: msg.embeddingDestination }),
        ...(msg.embeddingPolicy === undefined ? {} : {
          embeddingPolicy: new CspContext(msg.embeddingPolicy.policies, msg.embeddingPolicy.documentUrl),
        }),
        localRegistry: linkedLocalStorage ?? new LocalStorageRegistry(),
        sessionStores: stores,
        topDocumentPartition: topPartition,
        credentiallessFor: () => credentiallessMode,
        ...(msg.initiatorCoep !== undefined ? { embedderCoep: msg.initiatorCoep } : {}),
        ...(msg.initiatorCoepReportOnly !== undefined ? { embedderReportOnly: msg.initiatorCoepReportOnly } : {}),
        parent: parent_,
        frameName: msg.windowName ?? "",
        root: parent_,
        depth: 0,
        ancestorOriginsFor: () => ancestors,
        sandboxTokensFor: () => sandboxTokens,
        handoffRequest: (navigation, sandbox) => {
          const origin = siteIsolationKey(parentUrl);
          const destination = siteIsolationKey(navigation.requestedUrl);
          if (destination === null || destination === siteIsolationKey(url) ||
              (destination === origin && sandbox !== undefined && !sandbox.has("allow-same-origin"))) return false;
          handoff(navigation);
          return true;
        },
        handoffNavigation: (navigation, sandbox) => {
          const destination = siteIsolationKey(navigation.response.url);
          if (!canRejoinFrame(parentUrl, navigation.response, sandbox) &&
              (!destination || destination === siteIsolationKey(url) || destination === siteIsolationKey(parentUrl))) return false;
          handoff(navigation);
          return true;
        },
        frameHistory: {
          publish: (step, operation) => port.postMessage({ type: "history", step, operation } satisfies OopifReply),
          syncPosition: requestHistoryPosition,
          discard: (ids) => port.postMessage({ type: "history-discard", ids } satisfies OopifReply),
          go: (delta) => port.postMessage({ type: "history-go", delta } satisfies OopifReply),
        },
        onNewTab: (url, init) => port.postMessage({ type: "popup", url, init }),
        viewportFor: () => viewport,
      });
      ctx.sessionHost.onWindowNameChange = name => port.postMessage({ type: "window-name", name } satisfies OopifReply);
      ctx.setMemoryPressure(background);
      ctx.setHidden(hidden);
      ctx.setFrameImageRequestsActive(imageRequestsActive);
      if (msg.recovery !== undefined) {
        ctx.reserveFrameHistoryIds(msg.recovery.nextHistoryId);
        ctx.setExternalHistoryPosition(msg.recovery.position);
        await ctx.restoreFrameHistory(msg.recovery.step, false);
      } else await ctx.navigate(msg.url, {
        push: true,
        ...(msg.navigationResponse !== undefined ? { navigationResponse: msg.navigationResponse } : {}),
        initiator: parentUrl,
        ...msg.navigationOptions,
        ...(msg.referrerPolicy !== undefined ? { referrerPolicy: msg.referrerPolicy } : {}),
        ...(msg.initiatorAddressSpace !== undefined ? { initiatorAddressSpace: msg.initiatorAddressSpace } : {}),
        ...(msg.initiatorCoep !== undefined
          ? { initiatorCoep: msg.initiatorCoep }
          : {}),
      });
      return {
        type: "result",
        id,
        ok: true,
        ...publishedFrameState(ctx),
      };
    }
    if (ctx === null) {
      return { type: "result", id, ok: false, error: "navigate before load" };
    }
    if (msg.sandboxTokens !== undefined) {
      sandboxTokens = msg.sandboxTokens !== null ? new Set(msg.sandboxTokens) : undefined;
    }
    if (msg.navigationResponse?.setCookieHeaders !== undefined) {
      const jar = credentiallessMode ? topPartition?.network.jar : network?.jar;
      await jar?.prepare(new URL(msg.navigationResponse.url));
      jar?.storeFromSetCookie(msg.navigationResponse.url, msg.navigationResponse.setCookieHeaders);
    }
    await ctx.navigate(msg.url, {
      push: true, ...msg.options,
      ...(msg.navigationResponse !== undefined ? { navigationResponse: msg.navigationResponse } : {}),
    });
    return {
      type: "result",
      id,
      ok: true,
      ...publishedFrameState(ctx),
    };
  } catch (e) {
    return { type: "result", id, ok: false, error: e instanceof Error ? e.message : String(e) };
  }
}

async function handleDeliver(msg: OopifDeliverMsg): Promise<void> {
  if (ctx === null || remoteParent === null) {
    disposeMessage(msg.message.packet);
    return;
  }
  ctx.deliverPreparedMessage(msg.message, remoteParent, msg.sourceOrigin);
  await pumpFrame();
}

function checkpointStorage(): void {
  const stores = sessionStores;
  if (stores === null || storageRevision === stores.revision) return;
  storageRevision = stores.revision;
  port.postMessage({ type: "session-storage", storage: stores.snapshot() } satisfies OopifReply);
}

async function pumpFrame(): Promise<void> {
  const context = ctx;
  if (context !== null && imageRequestsActive) {
    const revision = context.page?.frameRev;
    await context.pump(1, { settleMs: 0 });
    checkpointStorage();
    if (context.url !== publishedUrl || (context.page?.runtime?.navigationDocument ?? null) !== publishedDocument ||
      context.page?.frameRev !== revision) {
      port.postMessage({ type: "frame", ...publishedFrameState(context) } satisfies OopifReply);
    }
  }
}

async function handleRequest(raw: OopifRequest): Promise<void> {
  if (raw.type === "load" || raw.type === "navigate") {
    const result = await handleLoad(raw);
    if (result.ok) checkpointStorage();
    else if (isSupersededNavigation(new Error(result.error))) {
      const outbound = requestScope.getStore()?.outbound;
      if (outbound !== undefined) {
        for (const reply of outbound.splice(0)) disposeMessage(reply.message.packet);
      }
    }
    port.postMessage(result);
    return;
  }
  if (raw.type === "deliver") {
    await handleDeliver(raw);
    return;
  }
  if (raw.type === "credentialless-mode") {
    credentiallessMode = raw.credentialless;
    return;
  }
  if (raw.type === "pump") {
    try {
      await pumpFrame();
    } finally {
      port.postMessage({ type: "pump-complete" } satisfies OopifReply);
    }
    return;
  }
  if (raw.type === "storage-flush") {
    try {
      await ctx?.flushSessionStorage();
      port.postMessage({ type: "result", id: raw.id, ok: true } satisfies OopifReply);
    } catch (error) {
      port.postMessage({ type: "result", id: raw.id, ok: false, error: String(error) } satisfies OopifReply);
    }
    return;
  }
  if (raw.type === "viewport" || raw.type === "history-restore" || raw.type === "wheel" || raw.type === "key") {
    try {
      if (ctx === null) throw new Error(raw.type + " before load");
      const previousFrame = ctx.page?.frame;
      let wheelRemainder: WheelRemainder | undefined;
      let scrollKey: string | null | undefined;
      if (raw.type === "viewport") await ctx.applyFrameViewport(raw.viewport);
      else if (raw.type === "wheel") wheelRemainder = await ctx.wheelAt(raw.input);
      else if (raw.type === "key") scrollKey = await ctx.keyAtFocus(raw.input, raw.phase);
      else await ctx.restoreFrameHistory(raw.step, raw.sameWorker);
      checkpointStorage();
      const historyStep = raw.type === "history-restore" ? ctx.currentFrameHistoryStep() : undefined;
      const inputOnly = raw.type === "wheel" || raw.type === "key";
      const frame = inputOnly && ctx.page?.frame === previousFrame ? {} : publishedFrameState(ctx);
      port.postMessage({
        type: "result", id: raw.id, ok: true, ...frame,
        ...(historyStep !== undefined ? { historyStep } : {}),
        ...(wheelRemainder !== undefined ? { wheelRemainder } : {}),
        ...(scrollKey !== undefined ? { scrollKey } : {}),
      } satisfies OopifReply);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      port.postMessage({ type: "result", id: raw.id, ok: false, error: message } satisfies OopifReply);
    }
    return;
  }
}

let messages: Promise<void> = Promise.resolve();
let runningSerial = messages;
let latestNavigation = messages;
let latestNavigationId: number | undefined;
let closing = false;
port.on("message", (raw: OopifRequest) => {
  if (closing) {
    if (raw.type === "deliver") disposeMessage(raw.message.packet);
    return;
  }
  if (raw.type === "dispose") {
    closing = true;
    memory.setBackground(false);
    ctx?.dispose();
    network?.dispose?.();
    for (const resolve of pendingHistoryPositions.values()) resolve({ index: -1, length: 0 });
    pendingHistoryPositions.clear();
    void messages.finally(() => {
      topPartition?.dispose();
      port.close();
    });
    return;
  }
  if (raw.type === "disconnect-websockets-for-history") {
    ctx?.disconnectWebSocketsForHistory();
    return;
  }
  if (raw.type === "visibility") {
    hidden = raw.hidden;
    ctx?.setHidden(hidden);
    return;
  }
  if (raw.type === "memory-budget") {
    background = raw.background;
    setImageDecodeBackground(background);
    ctx?.setMemoryPressure(background);
    memory.setBackground(background);
    return;
  }
  if (raw.type === "image-activity") {
    imageRequestsActive = raw.active;
    ctx?.setFrameImageRequestsActive(raw.active);
    return;
  }
  if (raw.type === "history-position") {
    ctx?.setExternalHistoryPosition(raw.position);
    if (raw.id !== undefined) {
      pendingHistoryPositions.get(raw.id)?.(raw.position);
      pendingHistoryPositions.delete(raw.id);
    }
    return;
  }
  const navigation = raw.type === "load" || raw.type === "navigate";
  if (navigation || raw.type === "cancel-navigation") {
    latestNavigationId = navigation ? raw.id : undefined;
    ctx?.cancelPendingNavigation();
    if (!navigation) return;
  }
  const receiver = raw.type === "deliver" ? ctx?.globals : undefined;
  const operation = (navigation ? runningSerial : messages).then(async () => {
    if (!navigation) {
      let observed: Promise<void>;
      do {
        observed = latestNavigation;
        await observed;
      } while (observed !== latestNavigation);
      runningSerial = operation;
    }
    if (closing || (receiver != null && receiver !== ctx?.globals)) {
      if (raw.type === "deliver") disposeMessage(raw.message.packet);
      return;
    }
    if (navigation && latestNavigationId !== raw.id) {
      port.postMessage({ type: "result", id: raw.id, ok: false, error: supersededNavigation().message } satisfies OopifReply);
      return;
    }
    const outbound: OopifPostMessageMsg[] = [];
    const scope: OopifOperation = { outbound, ...(navigation ? { navigationId: raw.id } : {}) };
    await requestScope.run(scope, async () => {
      activeRequests++;
      try {
        await handleRequest(raw);
      } finally {
        activeRequests--;
        if (!activeRequests && background) memory.afterBackgroundWork();
        delete scope.navigationId;
        delete scope.outbound;
        for (const reply of outbound) {
          if (closing) disposeMessage(reply.message.packet);
          else sendWindowMessage(reply);
        }
      }
    });
  }).catch(() => undefined);
  if (navigation) {
    latestNavigation = operation;
    messages = Promise.all([messages, operation]).then(() => undefined);
  } else messages = operation;
});
