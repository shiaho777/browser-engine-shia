import { releasePatch } from "./patch-exchange.js";
import { unpackLivePatch, unpackStaticPixels, validSnapshot, type StaticSnapshot } from "./static-page.js";
import { rasterMemory, releaseRasterStorage } from "./renderer-memory.js";
import { applySurfacePatch, repeatedRowCompression, rowCompression, solidRectCompression, unpackRepeatedRows } from "./surface-patch.js";
import { deliverDownloads } from "./renderer-download.js";
import { RendererHistory, loadRequest, validateTransfer, withNavigation, type Migration, type NavigationTransfer } from "./renderer-navigation.js";
import { acquirePageSlot } from "./renderer-group.js";
import { RendererProcess } from "./renderer-process.js";
import { MessageChannel } from "node:worker_threads";
import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ProfileHsts } from "./profile-files.js";
import { CookieJar, type HstsChange } from "@browser-engine/guest/transport";

import {
  ChannelClosedError,
  RpcClient,
  type AppReply,
  type AppRequest,
  type AudioReply,
  type SurfaceReply,
  type ClipboardAction,
  type ClipboardReply,
  type EditCompositionRequest,
  type Frame,
  type HitInfo,
  type HistorySnapshot,
  type KeyReply,
  type NavState,
  type PointerButtonCode,
  type PointerPhase,
  type TouchPhase,
  type StatusReply,
  type StorageAreaSnapshot,
} from "@browser-engine/ipc";

import type { EngineViewport } from "./host-api.js";
import type { KeyInputOptions } from "./shell-protocol.js";
import type { OpenerPolicyInfo } from "./engine-runtime.js";
import type { MediaOutputUpdate, VideoScene } from "./media-scene.js";
import { disposeMessage, messageTransferList, pcmBatchWindow, waitForPcmBatchWindow } from "@browser-engine/cli/transport";
import type { AudioBatchOffer, VideoPresentation } from "@browser-engine/cli";
import type { AuxiliaryWindowUpdate, WindowMessageEnvelope, WindowMessageTransfer } from "./session.js";
import { siteIsolationKey } from "./site-isolation.js";
import { SessionStorageRegistry, supersededNavigation } from "./session.js";
import type { RendererCheckpoint, RendererCheckpointMessage, RendererRecovery, RendererRestoredMessage } from "./renderer-recovery.js";
import { BrowserLocalStorage, connectStoragePort, type CookieAuthority } from "./local-storage.js";


export interface HstsUpdateMessage {
  readonly kind: "hsts-update";
  readonly change: HstsChange;
}

export interface CookieSync {
  readonly hsts?: ProfileHsts;
  readonly updateHsts?: (change: HstsChange) => void;
  readonly cookies: CookieAuthority;
}

export interface AudioBatchMessage {
  readonly kind: "audio-batch";
  readonly offer: AudioBatchOffer;
}

/** The renderer exited (or errored) mid-call. */
export class RendererDeadError extends Error {
  constructor() {
    super("web-content renderer exited");
    this.name = "RendererDeadError";
  }
}

export interface ClickOutcome {
  readonly hit: HitInfo;
  readonly navigated: boolean;
  readonly frame: Frame | null;
  readonly editable: HitInfo["editable"];
  readonly editor: KeyReply["editor"];
  readonly nav: NavState;
}

export interface PumpOutcome {
  readonly taskAt: number | null;
  readonly frames: number;
  readonly mutations: number;
  readonly frameRev: number;
  readonly frame: Frame | null;
  readonly nav: NavState;
}

function wireViewport(v: Partial<EngineViewport> | null | undefined): {
  width: number;
  height: number;
  devicePixelRatio: number;
} | null {
  if (v === null || v === undefined) return null;
  return {
    width: v.width ?? 0,
    height: v.height ?? 0,
    devicePixelRatio: v.devicePixelRatio ?? 0,
  };
}

interface PendingRenderer {
  worker: RendererProcess;
  rpc: RpcClient;
  cleanup: Promise<void>;
  checkpoint: RendererCheckpoint | null;
  output?: MediaOutputUpdate;
}

export class WebContentClient {
  #pending: PendingRenderer | null = null;
  #handoff: { target: WebContentClient; url: string; done: () => void } | undefined;

  offerTo(target: WebContentClient, url: string): Promise<void> | undefined {
    const current = this.#checkpoint?.history;
    const origin = siteIsolationKey(url);
    if (!origin || !current || current.entries.length !== 1 || siteIsolationKey(current.entries[0]!.url) !== origin ||
        !this.nativeSurface || !target.nativeSurface || this.#handoff || !this.passive || !this.#worker ||
        this.#background || this.#disposed || target.#disposed || target.#worker || target.#checkpoint ||
        this.#profileDir !== target.#profileDir || this.#downloadsDir !== target.#downloadsDir ||
        this.#cookieAuthority !== target.#cookieAuthority || this.#localStorage !== target.#localStorage ||
        !this.#identity?.tabId || !target.#identity?.tabId || target.#identity.openerTabId || target.#identity.openerInfo || target.#identity.windowName ||
        target.#identity.sandboxTokens !== undefined || target.#identity.scriptOpened) return;
    return new Promise(resolve => {
      const done = () => {
        clearTimeout(timer);
        this.#handoff = undefined;
        resolve();
      };
      const timer = setTimeout(done, 240);
      this.#handoff = { target, url, done };
    });
  }
  #navigation = 0;
  readonly #transfers = new WeakMap<RendererProcess, Map<number, NavigationTransfer | undefined>>();
  onWindowMessage: ((message: WindowMessageTransfer) => void) | null = null;
  onRendererRestored: ((message: RendererRestoredMessage) => void) | null = null;
  onMediaOutput: (() => void) | null = null;
  #worker: RendererProcess | null = null;
  #background = false;
  #hidden = false;
  #lastRead = -Infinity;
  #readRevision = 0;
  #expireSurface: NodeJS.Timeout | undefined;
  #surfaceBase: { generation: string; width: number; height: number; pixels: ArrayBuffer } | undefined;

  #surfaceHint: { generation: string; width: number; height: number; expires: number } | undefined;
  #pendingRows: { base: string; reply: Extract<AppReply, { kind: "surfaceReply" }> } | undefined;
  #requestRevision = 0;

  #releaseSurface(): void {
    this.#readRevision++;
    this.#surfaceHint = undefined;
    this.#pendingRows = undefined;
    clearTimeout(this.#expireSurface);
    this.#expireSurface = undefined;
    this.#lastRead = -Infinity;
    const retained = this.#surfaceBase;
    this.#surfaceBase = undefined;
    if (retained) releaseRasterStorage(retained.pixels);
  }

  setHidden(hidden: boolean): void {
    this.setActivity(hidden, this.#background);
  }
  #ticket = 0;
  #deferredPark: (() => void) | undefined;
  #parked: StaticSnapshot | null = null;
  #retired = new Set<Promise<void>>();

  get passive(): boolean { return !this.#pending && this.#checkpoint?.passive === true; }
  get parked(): boolean { return this.#parked !== null; }

  setMemoryPressure(background: boolean): void {
    this.setActivity(this.#hidden, background);
  }

  setActivity(hidden: boolean, background: boolean): void {
    const visibility = this.#hidden !== hidden;
    if (!visibility && this.#background === background) return;
    if (hidden || background) this.#releaseSurface();
    if (visibility) {
      this.#hidden = hidden;
      if (!hidden) this.#handoff?.done();
      this.#ticket++;
    }
    if (this.#background === background) {
      this.#worker?.postMessage({ kind: "visibility", hidden });
      this.#pending?.worker.postMessage({ kind: "visibility", hidden });
      return;
    }
    this.#background = background;
    if (background && !this.#playback?.audio.some(track => track.playing)) this.#audioBatches = [];
    this.#deferredPark = undefined;
    const ticket = ++this.#ticket;
    const eligible = background && this.nativeSurface && !this.#pending && this.#checkpoint?.passive !== false &&
      !this.#identity?.openerTabId &&
      !this.#identity?.scriptOpened && !this.#identity?.sandboxTokens && !this.#identity?.windowName;
    const budget = { kind: "memory-budget", background, ...(visibility ? { hidden } : {}) };
    this.#worker?.postMessage(eligible ? { ...budget, ticket } : budget);
    this.#pending?.worker.postMessage(budget);
  }
  #workerCleanup: Promise<void> | null = null;
  #rpc: RpcClient | null = null;
  #disposed = false;
  #checkpoint: RendererCheckpoint | null = null;
  #lastRestart = 0;
  #restartCount = 0;
  readonly #histories = new WeakMap<RendererProcess, RendererHistory>();
  readonly #cookieAuthority: CookieAuthority;
  readonly #hsts: ProfileHsts;
  readonly #sessionStorage = new SessionStorageRegistry();
  readonly #sessionStorageAuthority = new BrowserLocalStorage(this.#sessionStorage);
  readonly #localStorage: BrowserLocalStorage;
  #videoScene: VideoScene | null = null;
  #videoPresentation: VideoPresentation | null = null;
  #playback: Pick<MediaOutputUpdate, "url" | "audio"> | null = null;
  #audioBatches: AudioBatchOffer[] = [];
  readonly #profileDir: string | undefined;
  readonly #downloadsDir: string | undefined;
  readonly #identity:
    | {
        tabId: number;
        openerTabId: number | null;
        openerDisowned: boolean;
        windowName?: string;
        scriptOpened: boolean;
        sandboxTokens?: string;
        openerInfo?: OpenerPolicyInfo;
      }
    | undefined;

  constructor(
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
    private readonly cookieSync?: CookieSync,
    private readonly nativeSurface = false,
    localStorage?: BrowserLocalStorage,
  ) {
    this.#profileDir = profileDir;
    this.#downloadsDir = downloadsDir;
    this.#cookieAuthority = cookieSync?.cookies ?? new CookieJar();
    this.#hsts = cookieSync?.hsts ?? new ProfileHsts(profileDir);
    this.#localStorage = localStorage ?? new BrowserLocalStorage(profileDir === undefined ? undefined : join(profileDir, "local-storage.json"));
    this.#identity = identity === undefined
      ? undefined
      : {
          tabId: identity.tabId ?? 0,
          openerTabId: identity.openerTabId ?? null,
          openerDisowned: false,
          ...(identity.windowName === undefined ? {} : { windowName: identity.windowName }),
          scriptOpened: identity.scriptOpened === true,
          ...(identity.sandboxTokens !== undefined ? { sandboxTokens: identity.sandboxTokens } : {}),
          ...(identity.openerInfo !== undefined
            ? { openerInfo: identity.openerInfo }
            : {}),
        };
  }

  get rendererPid(): number | undefined { return this.#worker?.pid; }
  #ensure(recovery?: RendererRecovery, destination?: string): RpcClient {
    if (this.#disposed) throw new ChannelClosedError("tab closed");
    if (this.#rpc !== null && !this.#rpc.closed) return this.#rpc;
    if (this.#parked && this.#checkpoint) {
      recovery = { checkpoint: this.#checkpoint, original: this.#parked.response, skipReload: false };
      destination = undefined;
    }
    const active = this.#startRenderer(recovery, undefined, destination);
    this.#parked = null;
    this.#worker = active.worker;
    this.#rpc = active.rpc;
    this.#workerCleanup = active.cleanup;
    return active.rpc;
  }

  #startRenderer(recovery?: RendererRecovery, incoming?: NavigationTransfer, destination?: string,
    reuse?: Pick<PendingRenderer, "worker" | "cleanup">): PendingRenderer {
    const projection = new RendererHistory();
    const saved = recovery?.checkpoint.history;
    const target = destination ?? saved?.entries[saved.index]?.url;
    const origin = target && siteIsolationKey(target) || undefined;
    if (recovery && saved && target) {
      recovery = { ...recovery, checkpoint: { ...recovery.checkpoint, history: projection.project(saved, target) } };
    }
    const identity = this.#identity;
    const slot = !reuse && !recovery && !incoming && origin && this.nativeSurface && identity?.tabId &&
      !identity.openerTabId && !identity.openerInfo && !identity.scriptOpened && !identity.windowName && identity.sandboxTokens === undefined
      ? acquirePageSlot({ origin, profile: this.#profileDir, downloads: this.#downloadsDir,
          cookies: this.#cookieAuthority, storage: this.#localStorage }) : undefined;
    const scratch = reuse?.worker.scratch ?? slot?.scratch ?? mkdtempSync(join(tmpdir(), "shia-renderer-"));
    const storage = new MessageChannel();
    let worker: RendererProcess;
    try {
      const launch = {
        profileDir: origin ? this.#profileDir ?? null : null,
        originLock: origin ?? (this.#profileDir ? "" : null),
        downloadsDir: this.#downloadsDir ? scratch : null,
        tabId: this.#identity?.tabId ?? 0,
        openerTabId: this.#identity?.openerTabId ?? null,
        openerDisowned: this.#identity?.openerDisowned ?? false,
        windowName: this.#identity?.windowName ?? null,
        scriptOpened: this.#identity?.scriptOpened ?? false,
        sandboxTokens: this.#identity?.sandboxTokens ?? null,
        openerInfo: this.#identity?.openerInfo ?? null,
        hsts: this.#hsts.snapshot(),
        recovery,
        incoming: incoming && { referrer: incoming.referrer, remaining: incoming.remaining },
        nativeSurface: this.nativeSurface,
        storagePort: storage.port2,
      };
      const connect = (port: import("node:worker_threads").MessagePort) =>
        connectStoragePort(port, this.#localStorage, this.#sessionStorageAuthority, this.#cookieAuthority);
      if (reuse && origin) {
        worker = reuse.worker;
        worker.reuseForPage(origin, launch, connect);
      } else {
        worker = new RendererProcess("page", launch, {
          scratch, connect, ...(slot ? { slot } : {}),
          ...(this.#profileDir ? { profile: this.#profileDir } : {}),
          ...(origin ? { origin } : {}),
        });
      }
      if (this.#background) worker.postMessage({ kind: "memory-budget", background: true, hidden: this.#hidden });
      else if (this.#hidden) worker.postMessage({ kind: "visibility", hidden: true });
    } catch (error) {
      storage.port1.close();
      storage.port2.close();
      slot?.terminate();
      if (!reuse) rmSync(scratch, { recursive: true, force: true });
      throw error;
    }
    const cleanup = reuse?.cleanup ?? new Promise<void>((done) => {
      worker.once("exit", () => done());
    }).then(() => rm(scratch, { recursive: true, force: true, maxRetries: 3 })).catch((error: unknown) => {
      console.error("Renderer temporary file cleanup failed", error);
    });
    worker.unref();
    this.#histories.set(worker, projection);
    connectStoragePort(storage.port1, this.#localStorage, this.#sessionStorageAuthority, this.#cookieAuthority, undefined, origin);
    const closeStorage = () => storage.port1.close();
    worker.once("exit", closeStorage);
    const transfers = new Map<number, NavigationTransfer | undefined>();
    this.#transfers.set(worker, transfers);
    let detach: () => void;
    const rpc = new RpcClient({
      postMessage: (data, transfer) =>
        worker.postMessage(data, transfer === undefined ? undefined : [...transfer]),
      onMessage: (cb) => {
        const receive = (
          data: ArrayBuffer | HstsUpdateMessage | MediaOutputUpdate | AudioBatchMessage | WindowMessageEnvelope |
            RendererCheckpointMessage | RendererRestoredMessage | NavigationTransfer | StaticSnapshot | { kind: "snapshot-unavailable"; ticket: number },
        ) => {
          const pending = this.#pending?.worker === worker ? this.#pending : undefined;
          if (this.#worker !== worker && !pending) {
            if (!(data instanceof ArrayBuffer) && data.kind === "window-message") disposeMessage(data.transfer.message.packet);
            return;
          }
          if (!(data instanceof ArrayBuffer) && data.kind === "renderer-checkpoint" && data.checkpoint.history) {
            data = { ...data, checkpoint: { ...data.checkpoint, history: projection.restore(data.checkpoint.history) } };
          }
          if (data instanceof ArrayBuffer) cb(data);
          else if (data.kind === "snapshot-unavailable") {
            if (data.ticket === this.#ticket && this.#worker === worker) this.#handoff?.done();
          } else if (data.kind === "static-snapshot") {
            if (this.#worker !== worker || !this.nativeSurface || this.#identity?.scriptOpened || this.#identity?.openerTabId) return;
            const park = () => {
              if (this.#worker !== worker || !this.#background || this.#pending || !this.#checkpoint || this.#disposed ||
                  data.ticket !== this.#ticket || !validSnapshot(data, this.#checkpoint, origin)) return;
              this.#parked = data;
              this.#worker = null;
              this.#rpc = null;
              this.#workerCleanup = null;
              const offer = this.#handoff;
              if (offer && data.reusableProcess && siteIsolationKey(offer.url) === origin) {
                const { target } = offer;
                if (!target.#disposed && !target.#worker && !target.#checkpoint && !target.#pending && !target.#navigation) {
                  worker.off("exit", closeStorage);
                  closeStorage();
                  worker.off("exit", onDead);
                  worker.off("error", onDead);
                  detach();
                  rpc.failAll(new ChannelClosedError("Static document parked"));
                  try {
                    const next = target.#startRenderer(undefined, undefined, offer.url, { worker, cleanup });
                    target.#worker = next.worker;
                    target.#rpc = next.rpc;
                    target.#workerCleanup = next.cleanup;
                    offer.done();
                    return;
                  } catch { offer.done(); }
                }
              }
              offer?.done();
              this.#retired.add(cleanup);
              void cleanup.finally(() => this.#retired.delete(cleanup));
              void worker.terminate();
            };
            if (transfers.size && this.#worker === worker) this.#deferredPark = park;
            else park();
          }
          else if (data.kind === "navigate-origin") {
            validateTransfer(data);
            if (transfers.has(data.id) && !transfers.get(data.id)) transfers.set(data.id, data);
          }
          else if (data.kind === "hsts-update") {
            if (this.cookieSync?.updateHsts) this.cookieSync.updateHsts(data.change);
            else this.#hsts.update(data.change);
          }
          else if (pending && data.kind === "media-output") {
            pending.output = { ...pending.output, ...data };
          } else if (pending && data.kind === "renderer-checkpoint") {
            pending.checkpoint = { ...pending.checkpoint, ...data.checkpoint };
          } else if (data.kind === "media-output") {
            if (data.scene !== undefined) this.#videoScene = data.scene;
            this.#videoPresentation = data.presentation;
            this.#playback = { url: data.url, audio: data.audio };
            this.onMediaOutput?.();
          } else if (data.kind === "audio-batch") {
            const offer = data.offer;
            this.#audioBatches = [offer, ...this.#audioBatches.filter((old) => old.key !== offer.key
              || old.revision === offer.revision && old.batch.start !== offer.batch.start)].slice(0, 6);
          } else if (data.kind === "window-message") {
            if (this.onWindowMessage === null) disposeMessage(data.transfer.message.packet);
            else this.onWindowMessage(data.transfer);
          } else if (data.kind === "renderer-checkpoint") {
            this.#checkpoint = { ...this.#checkpoint, ...data.checkpoint };
          } else if (data.kind === "renderer-restored") {
            this.onRendererRestored?.(data);
          }
        };
        worker.on("message", receive);
        const receiveAudio = (id: number, reply: AudioReply) => rpc.receiveAudio(id, reply);
        const receiveSurface = (id: number, reply: SurfaceReply) => {
          if (!rpc.receiveSurface(id, reply)) releasePatch(reply.pixels);
        };
        worker.on("mapped-patch", receiveSurface);
        worker.on("mapped-audio", receiveAudio);
        detach = () => {
          worker.off("message", receive);
          worker.off("mapped-patch", receiveSurface);
          worker.off("mapped-audio", receiveAudio);
        };
      },
    });
    const onDead = (code?: number) => {
      if (this.#worker === worker) this.#handoff?.done();
      const unavailable = code === 126;
      rpc.failAll(unavailable ? new ChannelClosedError("OS renderer isolation is unavailable") : new RendererDeadError());
      if (this.#worker !== worker) return;
      this.#cancelSwap();
      this.#releaseSurface();
      this.#rpc = null;
      this.#worker = null;
      this.#videoScene = null;
      this.#videoPresentation = null;
      this.#playback = null;
      this.#audioBatches = [];
      this.onMediaOutput?.();
      const now = performance.now();
      if (now - this.#lastRestart > 10_000) this.#restartCount = 0;
      if (unavailable || this.#disposed || this.#restartCount >= 2) return;
      this.#lastRestart = now;
      this.#restartCount += 1;
      try {
        this.#ensure(this.#checkpoint === null ? undefined : {
          checkpoint: this.#checkpoint,
          skipReload: this.#restartCount === 2,
        });
      } catch {
        return;
      }
    };
    worker.once("error", onDead);
    worker.once("exit", onDead);
    return { worker, rpc, cleanup, checkpoint: null };
  }

  sendWindowMessage(transfer: WindowMessageTransfer): void {
    this.#ticket++;
    const packet = transfer.message.packet;
    try {
      this.#ensure();
      if (this.#worker === null) throw new RendererDeadError();
      this.#worker.postMessage({ kind: "window-message", transfer } satisfies WindowMessageEnvelope, messageTransferList(packet));
    } catch {
      disposeMessage(packet);
    }
  }

  updateAuxiliaryWindow(update: AuxiliaryWindowUpdate): void {
    if (update.state === "opener-detached" && this.#identity?.openerTabId === update.openerTabId) {
      this.#identity.openerTabId = null;
    }
    this.#ticket++;
    this.#worker?.postMessage(update);
  }

  rememberDisownedOpener(): void {
    if (this.#identity !== undefined) this.#identity.openerDisowned = true;
  }

  syncHsts(change: HstsChange): void {
    const update: HstsUpdateMessage = { kind: "hsts-update", change };
    this.#worker?.postMessage(update);
    this.#pending?.worker.postMessage(update);
  }

  videoOutput(url: string): { scene: VideoScene; presentation: VideoPresentation } | null {
    return this.#playback?.url === url && this.#videoScene !== null && this.#videoPresentation !== null
      ? { scene: this.#videoScene, presentation: this.#videoPresentation } : null;
  }

  playback(url: string): MediaOutputUpdate["audio"] {
    return this.#playback?.url === url ? this.#playback.audio : [];
  }

  async #issue(rpc: RpcClient, worker: RendererProcess, request: AppRequest, windowRead = false) {
    if (request.kind !== "pump") this.#ticket++;
    const transfers = this.#transfers.get(worker)!;
    let id = 0;
    try {
      const projection = this.#histories.get(worker)!;
      if (request.kind === "importHistory") {
        const { snapshot } = request;
        const target = snapshot.entries[snapshot.index] ?? snapshot.entries.at(-1);
        if (target) request = { ...request, snapshot: projection.project(snapshot, target.url) };
      }
      const response = await rpc.call(request, key => {
        id = key;
        if (windowRead) worker.windowReads.add(key);
        transfers.set(id, undefined);
      });
      if (response.kind === "historyReply") return {
        reply: { ...response, snapshot: projection.restore(response.snapshot) }, transfer: transfers.get(id),
      };
      const reply = "nav" in response && response.nav.pendingDownloads.length
        ? await deliverDownloads(response, worker.scratch, this.#downloadsDir) : response;
      return { reply, transfer: transfers.get(id) };
    } finally {
      if (windowRead) worker.windowReads.delete(id);
      transfers.delete(id);
      if (this.#worker === worker && !transfers.size && this.#deferredPark) {
        const park = this.#deferredPark;
        this.#deferredPark = undefined;
        park();
      }
    }
  }

  async #call(msg: AppRequest, windowRead = false): Promise<AppReply> {
    this.#requestRevision++;
    this.#pendingRows = undefined;
    if (msg.kind !== "pump") this.#surfaceHint = undefined;
    const destination = msg.kind === "load" ? msg.url : msg.kind === "importHistory"
      ? (msg.snapshot.entries[msg.snapshot.index] ?? msg.snapshot.entries.at(-1))?.url : undefined;
    const rpc = this.#ensure(undefined, destination);
    const worker = this.#worker!;
    const revision = this.#navigation;
    const { reply, transfer } = await this.#issue(rpc, worker, msg, windowRead);
    if (transfer) {
      if (this.#rpc !== rpc || this.#navigation !== revision || this.#pending) throw supersededNavigation();
      const migrated = await this.#switchOrigin(transfer.request, worker, revision, transfer);
      return withNavigation(reply, migrated);
    }
    if (this.#rpc === rpc && this.#audioBatches.length > 0 && "frame" in reply && reply.frame !== null) {
      const audio = reply.frame.audio;
      this.#audioBatches = this.#audioBatches.filter((offer) =>
        audio.some((track) => track.key === offer.key && track.revision === offer.revision));
    }
    return reply;
  }

  #frameReply(reply: AppReply): { frame: Frame | null; nav: NavState } {
    if (reply.kind !== "frameReply") throw new Error(`ipc: expected frameReply, got ${reply.kind}`);
    const r = reply;
    return { frame: r.frame, nav: r.nav };
  }

  prepareNavigation(history: HistorySnapshot, viewport: EngineViewport, url: string): boolean {
    if (this.#worker || this.#checkpoint || this.#pending || this.#parked) return false;
    const checkpoint = { history, viewport, scrollY: 0 };
    this.#ensure({ checkpoint, migration: true, skipReload: true }, url);
    this.#checkpoint = checkpoint;
    return true;
  }

  navigate(
    url: string,
    viewport: Partial<EngineViewport>,
    options: import("./session.js").LoadNavigationOptions = {},
  ): Promise<{ frame: Frame | null; nav: NavState }> {
    this.#cancelSwap();
    const request = loadRequest(url, wireViewport(viewport) ?? { width: 0, height: 0, devicePixelRatio: 0 }, options);
    const history = this.#checkpoint?.history;
    const current = history?.entries[history.index];
    const target = siteIsolationKey(url);
    if (this.#parked) this.#ensure();
    if (target && current && siteIsolationKey(current.url) !== target && this.#worker && !options.navigationFromDocument &&
        !this.#checkpoint?.uploads?.length && !this.#checkpoint?.nestedHistory) {
      return this.#switchOrigin(request, this.#worker, this.#navigation);
    }
    return this.#call(request).then((r) => this.#frameReply(r));
  }

  #cancelSwap(): void {
    this.#releaseSurface();
    this.#navigation++;
    const pending = this.#pending;
    this.#pending = null;
    if (!pending) return;
    pending.rpc.failAll(supersededNavigation());
    void pending.worker.terminate();
  }

  async #switchOrigin(request: Migration, prior: RendererProcess, revision: number, incoming?: NavigationTransfer) {
    const resume = async () => this.#frameReply(await this.#call({ kind: "setViewport",
      viewport: request.viewport ?? wireViewport(this.#checkpoint?.viewport)! }));
    if (!incoming) {
      const channel = new MessageChannel();
      const ready = new Promise<boolean>(resolve => {
        channel.port1.once("message", value => resolve(value === true));
        channel.port1.once("close", () => resolve(false));
      });
      prior.postMessage({ kind: "prepare-navigation", port: channel.port2 }, [channel.port2]);
      const allowed = await ready.finally(() => channel.port1.close());
      if (this.#navigation !== revision || this.#worker !== prior || this.#disposed) throw supersededNavigation();
      if (!allowed) return resume();
    }
    let snapshot = this.#checkpoint;
    if (!snapshot) throw supersededNavigation();
    for (let step = 0; step < 32; step++) {
      const history = snapshot.history;
      let index = history?.index ?? -1;
      if (incoming?.historyIndex !== undefined) {
        const goal = incoming.historyIndex;
        const entry = history?.entries[goal];
        if (!entry || goal === index || siteIsolationKey(entry.url) !== siteIsolationKey(incoming.request.url)) {
          throw supersededNavigation();
        }
        request = { kind: goal < index ? "back" : "forward", viewport: request.viewport };
        index = goal + (goal < index ? 1 : -1);
      }
      const destination = request.kind === "load" ? request.url :
        history?.entries[index + (request.kind === "back" ? -1 : 1)]?.url;
      const checkpoint: RendererCheckpoint = {
        viewport: snapshot.viewport, scrollY: snapshot.scrollY,
        ...(history ? { history: { ...history, index, entries: history.entries.map((item, index) =>
          index === history.index ? { ...item, scrollY: snapshot!.scrollY } : item) } } : {}),
      };
      const candidate = this.#startRenderer({ checkpoint, skipReload: true, migration: true }, incoming, destination);
      this.#pending = candidate;
      try {
        const { reply, transfer } = await this.#issue(candidate.rpc, candidate.worker, request);
        if (this.#pending !== candidate || this.#worker !== prior || this.#disposed || this.#navigation !== revision) {
          throw supersededNavigation();
        }
        if (transfer) {
          if (candidate.checkpoint?.history) snapshot = candidate.checkpoint;
          incoming = transfer;
          request = transfer.request;
          this.#pending = null;
          void candidate.worker.terminate();
          continue;
        }
        const result = this.#frameReply(reply);
        if (!result.nav.hasPage || !siteIsolationKey(result.nav.url) || !candidate.checkpoint?.history) {
          const previous = await resume();
          return { frame: previous.frame, nav: { ...previous.nav,
            pendingDownloads: [...previous.nav.pendingDownloads, ...result.nav.pendingDownloads] } };
        }
        this.#pending = null;
        this.#rpc?.failAll(supersededNavigation());
        this.#worker = candidate.worker;
        this.#workerCleanup = candidate.cleanup;
        this.#rpc = candidate.rpc;
        this.#checkpoint = candidate.checkpoint;
        this.#audioBatches = [];
        this.#videoScene = candidate.output?.scene ?? null;
        this.#videoPresentation = candidate.output?.presentation ?? null;
        this.#playback = candidate.output ?? null;
        void prior.terminate();
        this.onMediaOutput?.();
        return result;
      } finally {
        if (this.#pending === candidate) this.#cancelSwap();
      }
    }
    throw new Error("Navigation exceeded the process transfer limit");
  }

  loadHtml(
    html: string,
    title: string,
    viewport: Partial<EngineViewport>,
  ): Promise<{ frame: Frame | null; nav: NavState }> {
    this.#cancelSwap();
    return this.#call({
      kind: "loadHtml",
      html,
      title,
      viewport: wireViewport(viewport) ?? { width: 0, height: 0, devicePixelRatio: 0 },
    }).then((r) => this.#frameReply(r));
  }

  cancelPendingNavigation(): void {
    this.#cancelSwap();
    this.#worker?.postMessage({ kind: "cancel-navigation" });
  }

  #traverse(kind: "back" | "forward", viewport?: Partial<EngineViewport>) {
    this.#cancelSwap();
    const history = this.#checkpoint?.history;
    const request = { kind, viewport: wireViewport(viewport) };
    if (history && this.#worker && !this.#checkpoint?.nestedHistory && !this.#checkpoint?.uploads?.length) {
      const current = history.entries[history.index];
      const goal = history.entries[history.index + (kind === "back" ? -1 : 1)];
      if (current && goal && siteIsolationKey(goal.url) && siteIsolationKey(current.url) !== siteIsolationKey(goal.url)) {
        return this.#switchOrigin(request, this.#worker, this.#navigation);
      }
    }
    return this.#call(request).then(r => this.#frameReply(r));
  }

  back(viewport?: Partial<EngineViewport>): Promise<{ frame: Frame | null; nav: NavState }> {
    return this.#traverse("back", viewport);
  }

  forward(viewport?: Partial<EngineViewport>): Promise<{ frame: Frame | null; nav: NavState }> {
    return this.#traverse("forward", viewport);
  }

  reload(viewport?: Partial<EngineViewport>): Promise<{ frame: Frame | null; nav: NavState }> {
    this.#cancelSwap();
    return this.#call({ kind: "reload", viewport: wireViewport(viewport) }).then((r) =>
      this.#frameReply(r),
    );
  }

  setViewport(viewport: Partial<EngineViewport>): Promise<{ frame: Frame | null; nav: NavState }> {
    const v = wireViewport(viewport);
    if (v === null) throw new Error("setViewport requires width/height");
    return this.#call({ kind: "setViewport", viewport: v }).then((r) => this.#frameReply(r));
  }

  scroll(
    dx: number,
    dy: number,
    options: { settle?: boolean; viewport?: Partial<EngineViewport> } = {},
  ): Promise<{ frame: Frame | null; nav: NavState }> {
    return this.#call({
      kind: "scroll",
      dx,
      dy,
      settle: options.settle === true,
      viewport: wireViewport(options.viewport),
    }).then((r) => this.#frameReply(r));
  }

  async hitTest(x: number, y: number): Promise<HitInfo> {
    const reply = await this.#call({ kind: "hitTest", x, y });
    if (reply.kind !== "hitInfoReply") throw new Error(`ipc: expected hitInfoReply, got ${reply.kind}`);
    return (reply).hit;
  }

  wheel(x: number, y: number, dx: number, dy: number, modifiers: number): Promise<{ frame: Frame | null; nav: NavState }> {
    return this.#call({ kind: "wheel", x, y, dx, dy, modifiers }).then((r) => this.#frameReply(r));
  }

  async movePointer(x: number, y: number, leave: boolean) {
    const reply = await this.#call({ kind: "movePointer", x, y, leave });
    if (reply.kind !== "movePointerReply") throw new Error(`ipc: expected movePointerReply, got ${reply.kind}`);
    return reply;
  }

  async pointerButton(x: number, y: number, phase: PointerPhase, button: PointerButtonCode): Promise<KeyReply> {
    const reply = await this.#call({ kind: "pointerButton", x, y, phase, button });
    if (reply.kind !== "keyReply") throw new Error(`ipc: expected keyReply, got ${reply.kind}`);
    return reply;
  }

  async touchContact(x: number, y: number, phase: TouchPhase, pressure: number, pointerId: number): Promise<KeyReply> {
    const reply = await this.#call({ kind: "touchContact", x, y, phase, pressure, pointerId });
    if (reply.kind !== "keyReply") throw new Error(`touchContact: unexpected reply ${reply.kind}`);
    return reply;
  }

  async click(x: number, y: number, viewport?: Partial<EngineViewport>): Promise<ClickOutcome> {
    const reply = await this.#call({
      kind: "clickAt",
      x,
      y,
      viewport: wireViewport(viewport),
    });
    if (reply.kind !== "clickReply") throw new Error(`ipc: expected clickReply, got ${reply.kind}`);
    const r = reply;
    return { hit: r.hit, navigated: r.navigated, frame: r.frame, editable: r.editable, editor: r.editor, nav: r.nav };
  }

  async commitSelect(nodeId: string, optionId: string): Promise<{ frame: Frame | null; nav: NavState }> {
    return this.#frameReply(await this.#call({ kind: "commitSelect", nodeId, optionId }));
  }

  async pressKey(key: string, code: string, options: KeyInputOptions = {}): Promise<KeyReply> {
    const reply = await this.#call({
      kind: "pressKey", key, code, phase: options.phase ?? "press",
      repeat: options.repeat === true, shiftKey: options.shiftKey === true,
      ctrlKey: options.ctrlKey === true, altKey: options.altKey === true, metaKey: options.metaKey === true,
    });
    if (reply.kind !== "keyReply") throw new Error(`ipc: expected keyReply, got ${reply.kind}`);
    return reply;
  }

  async insertText(nodeId: string, text: string): Promise<KeyReply> {
    const reply = await this.#call({ kind: "insertText", nodeId, text });
    if (reply.kind !== "keyReply") throw new Error(`ipc: expected keyReply, got ${reply.kind}`);
    return reply;
  }

  async clipboard(action: ClipboardAction, text: string, modifiers: number): Promise<ClipboardReply> {
    const reply = await this.#call({ kind: "clipboard", action, text, modifiers });
    if (reply.kind !== "clipboardReply") throw new Error(`ipc: expected clipboardReply, got ${reply.kind}`);
    return reply;
  }

  async finishCut(id: string, written: boolean): Promise<KeyReply> {
    const reply = await this.#call({ kind: "finishCut", id, written });
    if (reply.kind !== "keyReply") throw new Error(`ipc: expected keyReply, got ${reply.kind}`);
    return reply;
  }

  async editComposition(edit: Omit<EditCompositionRequest, "kind">): Promise<KeyReply> {
    const reply = await this.#call({ ...edit, kind: "editComposition" });
    if (reply.kind !== "keyReply") throw new Error(`ipc: expected keyReply, got ${reply.kind}`);
    return reply;
  }

  async commitText(
    nodeId: string,
    text: string,
    options: { caret?: number; selStart?: number; selEnd?: number; preview?: boolean } = {},
  ): Promise<{ frame: Frame | null; nav: NavState }> {
    const caret = options.caret ?? text.length;
    const reply = await this.#call({
      kind: "commitText",
      nodeId,
      text,
      caret,
      selStart: options.selStart ?? caret,
      selEnd: options.selEnd ?? caret,
      preview: options.preview === true,
    });
    return this.#frameReply(reply);
  }

  async pump(
    count: number,
    options: { settleMs?: number; idleStop?: boolean; splitVideo?: boolean; skipUnchanged?: boolean } = {},
  ): Promise<PumpOutcome> {
    const hint = this.#surfaceHint;
    const worker = this.#worker;
    const revision = this.#requestRevision + 1;
    const surfaceBase = hint && worker && !this.#pending && hint.expires >= performance.now() ? hint.generation : null;
    const reply = await this.#call({
      kind: "pump",
      surfaceBase,
      count,
      settleMs: options.settleMs ?? 200,
      idleStop: options.idleStop !== false,
      splitVideo: options.splitVideo === true,
      skipUnchanged: options.skipUnchanged === true,
    });
    if (reply.kind !== "pumpReply") throw new Error(`ipc: expected pumpReply, got ${reply.kind}`);
    if (surfaceBase && hint && hint === this.#surfaceHint && worker === this.#worker && revision === this.#requestRevision &&
        reply.surfaceRows && reply.surfaceRows.byteLength <= 32784 && reply.frame?.surfaceId && !this.#pending) {
      const pixels = reply.surfaceRows;
      this.#pendingRows = { base: surfaceBase, reply: {
        kind: "surfaceReply", width: hint.width, height: hint.height, frameRev: reply.frameRev,
        generation: reply.frame.surfaceId, pixels, patch: true, compression: rowCompression(pixels), journey: null,
      } };
    }
    const r = reply;
    return { frames: r.frames, mutations: r.mutations, frameRev: r.frameRev, frame: r.frame, taskAt: r.taskAt, nav: r.nav };
  }

  async frameBytes(): Promise<{ png: Uint8Array | null; frameRev: number }> {
    const reply = await this.#call({ kind: "getFrame" });
    if (reply.kind !== "frameBytesReply") {
      throw new Error(`ipc: expected frameBytesReply, got ${reply.kind}`);
    }
    const r = reply;
    return { png: r.png, frameRev: r.frameRev };
  }

  async audio(key: string, start: number, revision?: number): Promise<AudioReply> {
    const findBatch = (): AudioBatchOffer | undefined => this.#audioBatches.find((offer) => offer.key === key
      && offer.revision === revision && pcmBatchWindow(offer.batch, start, true) !== null);
    let offer = revision === undefined ? undefined : findBatch();
    if (offer === undefined) {
      const reply = await this.#call({ kind: "getAudio", key, start, revision: revision ?? null });
      if (reply.kind !== "audioReply") throw new Error(`ipc: expected audioReply, got ${reply.kind}`);
      if (revision === undefined || reply.samples !== null) return reply;
      offer = findBatch();
      if (offer === undefined) return reply;
    }
    const worker = this.#worker;
    const pcm = await waitForPcmBatchWindow(offer.batch, start);
    if (pcm === null || worker !== this.#worker) return { kind: "audioReply", samples: null, sampleRate: 0, channels: 0 };
    return { kind: "audioReply", samples: new Uint8Array(pcm.samples.buffer, pcm.samples.byteOffset, pcm.samples.byteLength),
      sampleRate: pcm.sampleRate, channels: pcm.channels };
  }

  async surface(journeySelectors: readonly string[] | null = null, base: string | null = null, windowRead = false): Promise<Extract<AppReply, { kind: "surfaceReply" }>> {
    const snapshot = this.#parked;
    if (snapshot && journeySelectors === null) {
      const { width, height, frameRev, generation } = snapshot;
      const size = width * height * 4;
      try {
        const pixels = await unpackStaticPixels(snapshot.pixels, snapshot.compression, size);
        if (this.#parked === snapshot && pixels.length === size) return { kind: "surfaceReply", width, height, frameRev, generation, pixels, patch: false, compression: 0, journey: null };
      } catch {
        this.#ensure();
      }
    }
    const automatic = !windowRead && base === null && this.nativeSurface && !this.#background && !this.#hidden &&
      process.platform === "darwin" && rasterMemory()?.snapshotRaster;
    const now = performance.now();
    const continuous = automatic && now - this.#lastRead < 250;
    if (!continuous && this.#surfaceBase) this.#releaseSurface();
    const previous = this.#surfaceBase;
    this.#surfaceBase = undefined;
    this.#lastRead = automatic ? now : -Infinity;
    const revision = ++this.#readRevision;
    const requested = previous?.generation ?? base;
    const pending = this.#pendingRows;
    this.#pendingRows = undefined;
    const reply = requested && pending?.base === requested && journeySelectors === null && !this.#pending
      ? pending.reply : await this.#call({ kind: "getSurface", journeySelectors, base: requested }, windowRead && !previous && journeySelectors === null);
    if (reply.kind !== "surfaceReply") throw new Error(`ipc: expected surfaceReply, got ${reply.kind}`);
    const { width, height, generation } = reply;
    const size = width * height * 4;
    if (reply.patch && !previous && base === null) throw new Error("Missing surface base");
    let pixels = reply.pixels;
    const storage = previous && !reply.patch ? previous.pixels : undefined;
    const rows = reply.patch && (reply.compression === repeatedRowCompression || reply.compression === solidRectCompression);
    if (reply.patch && previous && (width !== previous.width || height !== previous.height)) throw new Error("Invalid retained surface");
    try {
      if (rows && pixels) {
        pixels = unpackRepeatedRows(pixels, width, height, previous?.pixels, reply.compression);
      } else if (reply.compression) {
        if (!pixels || reply.patch && reply.compression !== 2) throw new Error("Invalid compressed surface");
        pixels = reply.patch ? await unpackLivePatch(pixels, size)
          : await unpackStaticPixels(pixels, reply.compression, size, storage?.byteLength === size ? storage : undefined);
      }
    } finally {
      if (storage && pixels?.buffer !== storage) releaseRasterStorage(storage);
    }
    if (reply.patch && previous && !rows) {
      if (!pixels) throw new Error("Invalid retained surface");
      const packet = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
      applySurfacePatch(packet, width, height, Buffer.from(previous.pixels));
      if (reply.compression && pixels.buffer instanceof ArrayBuffer && pixels.byteLength >= 128 * 1024) {
        releaseRasterStorage(pixels.buffer);
      }
      pixels = new Uint8Array(previous.pixels);
    }
    if (automatic && continuous && revision === this.#readRevision && generation && pixels && size >= 512 * 1024 &&
        size <= 4 * 1024 * 1024 && pixels.byteOffset === 0 && pixels.buffer instanceof ArrayBuffer &&
        pixels.buffer.byteLength === size) {
      const copy = automatic(pixels.buffer);
      if (copy) {
        this.#surfaceBase = { width, height, generation, pixels: pixels.buffer };
        if (this.#expireSurface) this.#expireSurface.refresh();
        else this.#expireSurface = setTimeout(() => this.#releaseSurface(), 400).unref();
        pixels = new Uint8Array(copy);
      }
    }
    if (this.nativeSurface && revision === this.#readRevision && !this.#background && !this.#hidden &&
        journeySelectors === null && (base !== null || this.#surfaceBase) && generation && pixels) {
      this.#surfaceHint = { generation, width, height, expires: now + 100 };
    }
    return pixels === reply.pixels ? reply : { ...reply, pixels, patch: reply.patch && !previous, compression: 0 };
  }

  async navState(): Promise<NavState> {
    const reply = await this.#call({ kind: "getNav" });
    if (reply.kind !== "navStateReply") {
      throw new Error(`ipc: expected navStateReply, got ${reply.kind}`);
    }
    return (reply).nav;
  }

  /** sessionStorage snapshot across origins — the duplication clone. */
  async exportSessionStorage(): Promise<readonly StorageAreaSnapshot[]> {
    if (this.#parked) return this.#sessionStorage.snapshot().areas;
    const reply = await this.#call({ kind: "exportSessionStorage" });
    if (reply.kind !== "sessionStorageReply") {
      throw new Error(`ipc: expected sessionStorageReply, got ${reply.kind}`);
    }
    return this.#sessionStorage.snapshot().areas;
  }

  /** Clone a sessionStorage snapshot into this renderer's stores. */
  async importSessionStorage(areas: readonly StorageAreaSnapshot[]): Promise<void> {
    this.#sessionStorage.restore({ areas });
    const reply = await this.#call({
      kind: "importSessionStorage",
      areas: areas.map((a) => ({ origin: a.origin, keys: [...a.keys], values: [...a.values] })),
    });
    if (reply.kind !== "statusReply") {
      throw new Error(`ipc: expected statusReply, got ${reply.kind}`);
    }
  }

  /** The renderer's serialized session history (restart persistence). */
  historyCheckpoint(): HistorySnapshot | undefined {
    const checkpoint = this.#checkpoint;
    const history = checkpoint?.history;
    if (history === undefined || checkpoint === null) return undefined;
    const current = history.entries[history.index];
    if (current === undefined || current.scrollY === checkpoint.scrollY) return history;
    const entries = [...history.entries];
    entries[history.index] = { ...current, scrollY: checkpoint.scrollY };
    return { entries, index: history.index };
  }

  async exportSessionHistory(): Promise<HistorySnapshot> {
    if (!this.#worker && !this.#checkpoint && !this.#pending && !this.#disposed) return { index: -1, entries: [] };
    const history = this.#parked && this.historyCheckpoint();
    if (history) return structuredClone(history);
    const reply = await this.#call({ kind: "exportHistory" });
    if (reply.kind !== "historyReply") {
      throw new Error(`ipc: expected historyReply, got ${reply.kind}`);
    }
    return reply.snapshot;
  }

  /** Restore a persisted history — reloads the current entry, returns frame. */
  async importSessionHistory(
    snapshot: HistorySnapshot, viewport?: EngineViewport, deferLoad = false,
  ): Promise<{ frame: Frame | null; nav: NavState }> {
    const reply = await this.#call({
      kind: "importHistory", viewport: wireViewport(viewport), deferLoad,
      snapshot: {
        index: snapshot.index,
        entries: snapshot.entries.map((e) => ({
          url: e.url,
          title: e.title,
          scrollY: e.scrollY,
          stateJson: e.stateJson,
          docKey: e.docKey,
        })),
      },
    });
    return this.#frameReply(reply);
  }

  async ping(): Promise<StatusReply> {
    const reply = await this.#call({ kind: "ping" });
    if (reply.kind !== "statusReply") throw new Error(`ipc: expected statusReply, got ${reply.kind}`);
    return reply;
  }

  /** Acknowledge shutdown; the worker stays alive until {@link terminate}. */
  async dispose(): Promise<void> {
    if (this.#rpc === null || this.#rpc.closed) return;
    try {
      await this.#call({ kind: "dispose" });
    } catch {
      // Disposal is best-effort — terminate below is authoritative.
    }
  }

  async kill(): Promise<void> {
    const worker = this.#worker;
    if (worker === null) return;
    const cleanup = this.#workerCleanup;
    await worker.terminate();
    await cleanup;
  }

  /** Terminate the renderer synchronously and free the channel. */
  async terminate(): Promise<void> {
    this.#releaseSurface();
    this.#cancelSwap();
    this.#disposed = true;
    this.#handoff?.done();
    this.#deferredPark = undefined;
    this.#parked = null;
    const worker = this.#worker;
    const cleanup = this.#workerCleanup;
    this.#worker = null;
    this.#workerCleanup = null;
    this.#audioBatches = [];
    if (this.#rpc !== null) {
      this.#rpc.failAll(new ChannelClosedError("tab closed"));
      this.#rpc = null;
    }
    if (worker !== null) await worker.terminate();
    await cleanup;
    await Promise.all(this.#retired);
    if (!this.cookieSync?.hsts) await this.#hsts.flush();
  }
}
