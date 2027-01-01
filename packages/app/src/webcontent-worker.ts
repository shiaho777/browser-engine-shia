import { PatchWriter } from "./patch-exchange.js";
import { activeRendererPages, maxRendererPages } from "./renderer-channel.js";
import { rasterMemory, RendererMemory, releaseRasterStorage } from "./renderer-memory.js";
import { staticDocument, packStaticPixels, packLivePatch, packLiveSurface, type StaticSnapshot } from "./static-page.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { loadRequest, type NavigationTransfer } from "./renderer-navigation.js";
import { siteIsolationKey } from "./site-isolation.js";
import { isMainThread, parentPort, workerData } from "node:worker_threads";
import { MessagePort, threadId } from "node:worker_threads";
import { pageFrameBroker } from "./renderer-process.js";
import { recordSurfacePaint, surfaceGeneration, trimBackgroundLayouts, trimIdleRendering, type PageState } from "./page.js";
import { markScroll, packRepeatedRows, packSurface, patchPixelBytes, rowCompression } from "./surface-patch.js";

import { setMediaAllocator, mediaRegion, rendererGroupOrigin, mediaScratch, disposeMessage, messageTransferList, setImageDecodeBackground, pcmBatchWindow, pipelinePrimaryFontName, type AudioBatchOffer } from "@browser-engine/cli/runtime";
import type { AuxiliaryWindowUpdate, WindowMessageEnvelope } from "./session.js";
import { bindNetworkWirePort, withNetworkWirePort, CookieJar, HstsStore, type HstsChange, isAddressSpace } from "@browser-engine/guest";
import {
  servePort,
  type AppReply,
  type AppRequest,
  type Frame,
  type JourneySnapshot,
  type NavState,
  type PortLike,
} from "@browser-engine/ipc";

import { TabSession } from "./tab-session.js";
import { LocalStorageRegistry, SessionStorageRegistry, supersededNavigation } from "./session.js";
import { storagePortLinks } from "./local-storage.js";
import { normalizeViewport, type EngineViewport } from "./host-api.js";
import type { AudioBatchMessage, HstsUpdateMessage } from "./webcontent-client.js";
import type { MediaOutputUpdate } from "./media-scene.js";
import { DraftRecovery, type RendererCheckpointMessage, type RendererRecovery, type RendererRestoredMessage } from "./renderer-recovery.js";
import type { OpenerPolicyInfo } from "./engine-runtime.js";
import { renderTracing, traceRenderPhase, traceRenderRequest } from "./render-trace.js";
import { readJourneyPage, type JourneyWindow } from "./journey-state.js";


const lastPumped = new WeakMap<TabSession, {
  source: WeakRef<object>;
  surfaceId: string | null;
  scrollY: number;
  contentHeight: number;
  url: string;
}>();

function nextPumpAt(page: PageState | null): number | null {
  if (!page) return null;
  const frame = page.frame;
  const documentTask = page.runtime?.nextClassicTaskAt?.() ?? Infinity;
  const media = page.media?.isPlaying() === true && !frame.audio?.some((track) => track.playing)
    ? performance.timeOrigin + performance.now() + 25 : Infinity;
  const repaint = page.pumpPaintPending && page.pumpPaintDueAt !== undefined && !page.media?.isPlaying()
    ? performance.timeOrigin + page.pumpPaintDueAt : Infinity;
  const taskAt = Math.min(documentTask, media, repaint, page.pumpLayoutBeforeTasks && !page.media?.videoSuspended
    ? performance.timeOrigin + performance.now() : Infinity);
  return Number.isFinite(taskAt) ? taskAt : null;
}

function wireFrame(tab: TabSession, skipUnchanged?: boolean, taskAt = nextPumpAt(tab.page)): Frame | null {
  const page = tab.page;
  if (page === null) return null;
  const frame = page.frame;
  const pixels = page.nativePixels;
  const surfaceKey = page.videoScene === undefined ? pixels?.peekRaster()?.pixels ?? pixels : pixels;
  const surfaceId = surfaceKey === undefined ? null : surfaceGeneration(surfaceKey);
  if (skipUnchanged) {
    const last = lastPumped.get(tab);
    if (last?.source.deref() === frame && last.surfaceId === surfaceId &&
        last.scrollY === page.scrollY && last.contentHeight === page.contentHeight && last.url === tab.url) return null;
  }
  if (skipUnchanged !== undefined || pixels) {
    lastPumped.set(tab, {
      source: new WeakRef(frame), surfaceId, scrollY: page.scrollY, contentHeight: page.contentHeight, url: tab.url,
    });
  } else lastPumped.delete(tab);
  return {
    url: tab.url,
    title: frame.title,
    width: frame.width,
    height: frame.height,
    png: pixels === undefined ? page.pngBytes : null,
    surfaceId,
    durationMs: frame.durationMs,
    frameRev: frame.frameRev,
    scriptsRun: frame.scriptsRun,
    mutations: frame.mutations,
    scriptError: frame.scriptError,
    scriptsLoaded: frame.scriptsLoaded,
    scriptsFailed: frame.scriptsFailed,
    moduleUrls: frame.moduleUrls,
    cookies: frame.cookies,
    networkEvents: frame.networkEvents,
    modulesEvaluated: frame.modulesEvaluated,
    modulesLinked: frame.modulesLinked,
    esmSupported: frame.esmSupported,
    scrollY: page.scrollY,
    contentHeight: page.contentHeight,
    imageFrameAt: frame.imageFrameAt ?? null,
    taskAt,
    audio: frame.audio ?? [],
  };
}

function pumpSurfaceRows(page: PageState | null, base: string | null): Uint8Array | null {
  if (!base || !page?.nativePixels || page.nativePixels.hasDirectOutput() || page.nativePixels.background || page.videoScene || page.media?.isPlaying()) return null;
  const raster = page.nativePixels.rasterForTransfer();
  const update = raster.update;
  if (update?.base !== base || update.scrollRows || update.rects.length !== 1 || patchPixelBytes(update.rects, raster.w, raster.h) === undefined) return null;
  const { pixels } = raster;
  return packRepeatedRows(Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength), raster.w, update.rects[0]!) ?? null;
}

function navOf(tab: TabSession): NavState {
  return {
    canGoBack: tab.canGoBack(),
    canGoForward: tab.canGoForward(),
    url: tab.url,
    title: tab.title,
    hasPage: tab.page !== null,
    // `_blank` requests drain through nav state — the shell opens real tabs.
    pendingNewTabs: tab.takeNewTabRequests(),
    // Download completions ride the same drain for chrome notification.
    pendingDownloads: tab.takeDownloadEvents(),
    // `window.close()` on a script-opened tab — the shell closes it.
    closeRequested: tab.takeCloseRequested(),
    // Cross-tab postMessages the shell routes to their target tab's renderer.
    // `window.focus()` targets — the shell activates the referenced tab.
    focusRequests: tab.takeFocusRequests(),
    openerTabId: tab.sessionHost.openerTabId,
    openerDisowned: tab.sessionHost.openerDisowned,
    auxiliaryCloseRequests: tab.takeAuxiliaryCloseRequests(),
    // RFC 0031: the committed document's isolation state for chrome surfaces.
    coep: tab.page?.coep ?? "unsafe-none",
    coop: tab.page?.coop ?? "unsafe-none",
    crossOriginIsolated: tab.page?.crossOriginIsolated ?? false,
    originAgentCluster: tab.page?.originAgentCluster ?? false,
  };
}

function viewportOrNull(v: { width: number; height: number; devicePixelRatio: number } | null): EngineViewport | undefined {
  if (v === null) return undefined;
  return normalizeViewport({ width: v.width, height: v.height, devicePixelRatio: v.devicePixelRatio });
}

function journeySnapshot(tab: TabSession, selectors: readonly string[] | null): JourneySnapshot | null {
  if (selectors === null || process.env["SHIA_NATIVE_JOURNEY"] !== "1") return null;
  const page = tab.page;
  const globals = tab.context.globals;
  if (page === null || globals?.["document"] === undefined || page.pumpPaintPending === true ||
      (page.runtime !== undefined && page.layoutMutationCount !== page.runtime.mutations())) return null;
  const url = new URL(tab.url);
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  url.hash = "";
  let status: number | null = null;
  for (const event of tab.network.events) {
    if (event.url === url.href) status = event.status;
  }
  return {
    ...readJourneyPage(globals as unknown as JourneyWindow, selectors),
    url: tab.url, status,
    scriptError: page.frame.scriptError,
  };
}

async function dispatch(tab: TabSession, msg: AppRequest, incoming?: Pick<NavigationTransfer, "remaining" | "referrer">): Promise<AppReply> {
  const frameReply = (): AppReply => ({
    kind: "frameReply",
    frame: wireFrame(tab),
    nav: navOf(tab),
  });

  switch (msg.kind) {
    case "load": {
      await tab.navigate(msg.url, {
        ...(incoming?.referrer !== undefined ? { navigationReferrer: incoming.referrer } : {}),
        ...(incoming?.remaining !== undefined ? { redirectLimit: incoming.remaining } : {}),
        viewport: normalizeViewport(msg.viewport, tab.viewport),
        push: msg.push,
        ...(msg.keepAlive ? { keepAlive: true } : {}),
        ...(msg.referrerPolicy !== null ? { referrerPolicy: msg.referrerPolicy } : {}),
        ...(msg.initiator !== null ? { initiator: msg.initiator } : {}),
        ...(isAddressSpace(msg.initiatorAddressSpace) ? { initiatorAddressSpace: msg.initiatorAddressSpace } : {}),
        navigationFromDocument: msg.navigationFromDocument,
        ...(msg.method !== null ? { method: msg.method } : {}),
        ...(msg.body !== null ? { body: msg.body } : {}),
        ...(msg.contentType !== null ? { contentType: msg.contentType } : {}),
        opaqueInitiator: msg.opaqueInitiator,
        suppressAttachment: msg.suppressAttachment,
        ...(msg.formActionPolicy !== null ? { formActionPolicy: msg.formActionPolicy } : {}),
      });
      return frameReply();
    }
    case "loadHtml": {
      await tab.loadHtml(msg.html, msg.title, normalizeViewport(msg.viewport, tab.viewport));
      return frameReply();
    }
    case "back": {
      const vp = viewportOrNull(msg.viewport);
      await tab.back(vp ?? undefined);
      return frameReply();
    }
    case "forward": {
      const vp = viewportOrNull(msg.viewport);
      await tab.forward(vp ?? undefined);
      return frameReply();
    }
    case "reload": {
      const vp = viewportOrNull(msg.viewport);
      await tab.reload(vp ?? undefined);
      return frameReply();
    }
    case "setViewport": {
      await tab.applyViewport(normalizeViewport(msg.viewport, tab.viewport));
      return frameReply();
    }
    case "scroll": {
      const vp = viewportOrNull(msg.viewport);
      if (vp !== undefined) tab.setViewport(vp);
      await tab.scrollBy(msg.dx, msg.dy, { settle: msg.settle });
      return frameReply();
    }
    case "hitTest": {
      return { kind: "hitInfoReply", hit: tab.hitTestAt(msg.x, msg.y) };
    }
    case "wheel": {
      await tab.wheelAt(msg.x, msg.y, msg.dx, msg.dy, msg.modifiers);
      return frameReply();
    }
    case "movePointer": {
      const previous = tab.frame;
      const hit = await tab.movePointer(msg.x, msg.y, msg.leave);
      return { kind: "movePointerReply", hit, frame: previous === tab.frame ? null : wireFrame(tab), nav: navOf(tab) };
    }
    case "pointerButton": {
      const previous = tab.frame;
      const { button } = msg;
      if (button !== 0 && button !== 1 && button !== 2) throw new TypeError("Invalid pointer button");
      const editor = await tab.pointerButtonAt(msg.x, msg.y, msg.phase, { button });
      return { kind: "keyReply", editor, frame: previous === tab.frame ? null : wireFrame(tab), nav: navOf(tab) };
    }
    case "touchContact": {
      const previous = tab.frame;
      const { x, y, phase, pressure, pointerId } = msg;
      if (!Number.isFinite(pressure) || pressure < 0 || pressure > 1) throw new TypeError("Invalid touch pressure");
      if (pointerId < 3 || pointerId > 0x7fffffff) throw new TypeError("Invalid touch pointer ID");
      const editor = await tab.touchAt(x, y, phase, pressure, pointerId);
      return { kind: "keyReply", editor, frame: previous === tab.frame ? null : wireFrame(tab), nav: navOf(tab) };
    }
    case "clickAt": {
      const vp = viewportOrNull(msg.viewport);
      const result = await tab.clickAt(msg.x, msg.y, vp ?? undefined);
      return {
        kind: "clickReply",
        hit: result.hit,
        navigated: result.navigated,
        frame: wireFrame(tab),
        editable: result.editable,
        editor: result.editor ?? null,
        nav: navOf(tab),
      };
    }
    case "commitSelect": {
      await tab.commitSelect(msg.nodeId, msg.optionId);
      return frameReply();
    }
    case "pressKey": {
      const editor = await tab.pressKey(msg.key, msg.code, msg);
      return { kind: "keyReply", editor, frame: wireFrame(tab), nav: navOf(tab) };
    }
    case "insertText": {
      const editor = await tab.insertText(msg.nodeId, msg.text);
      return { kind: "keyReply", editor, frame: wireFrame(tab), nav: navOf(tab) };
    }
    case "clipboard": {
      const previous = tab.frame;
      const result = await tab.clipboard(msg.action, msg.text, msg.modifiers);
      return { kind: "clipboardReply", ...result, frame: previous === tab.frame ? null : wireFrame(tab), nav: navOf(tab) };
    }
    case "finishCut": {
      const previous = tab.frame;
      const editor = await tab.finishCut(msg.id, msg.written);
      return { kind: "keyReply", editor, frame: previous === tab.frame ? null : wireFrame(tab), nav: navOf(tab) };
    }
    case "editComposition": {
      const editor = await tab.editComposition(msg);
      return { kind: "keyReply", editor, frame: wireFrame(tab), nav: navOf(tab) };
    }
    case "commitText": {
      await tab.commitText(msg.nodeId, msg.text, {
        caret: msg.caret,
        selStart: msg.selStart,
        selEnd: msg.selEnd,
        preview: msg.preview,
      });
      return frameReply();
    }
    case "pump": {
      const result = await tab.pump(msg.count, {
        settleMs: msg.settleMs,
        idleStop: msg.idleStop,
        splitVideo: msg.splitVideo,
      });
      const surfaceRows = pumpSurfaceRows(tab.page, msg.surfaceBase);
      const taskAt = nextPumpAt(tab.page);
      return {
        kind: "pumpReply",
        surfaceRows,
        taskAt,
        frames: result.frames,
        mutations: result.mutations,
        frameRev: result.frameRev,
        frame: wireFrame(tab, msg.skipUnchanged, taskAt),
        nav: navOf(tab),
      };
    }
    case "getFrame": {
      return {
        kind: "frameBytesReply",
        png: tab.pngBytes,
        frameRev: tab.frameRev,
      };
    }
    case "getSurface": {
      const start = renderTracing ? performance.now() : 0;
      const native = tab.page?.nativePixels;
      if (msg.journeySelectors === null && patchWriter && residents.has(tab) && native && (native.hasDirectOutput() || !msg.base)) {
        let reserved: Buffer | undefined;
        try {
          const rows = msg.base ? native.drawScroll(msg.base, length => reserved = patchWriter.reserve(tab, length)) : undefined;
          const output = rows ?? native.drawFrame(length => reserved = patchWriter.reserveFrame(tab, length));
          if (output) {
            if (tab.page) recordSurfacePaint(tab.page);
            if (renderTracing) traceRenderPhase(!rows ? "surface-direct" : reserved ? "scroll-direct" : "scroll-rows", start, performance.now());
            return { kind: "surfaceReply", width: output.width, height: output.height, generation: output.generation,
              pixels: output.packet, patch: !!rows, frameRev: tab.frameRev, compression: 0, journey: null };
          }
        } catch (error) {
          if (reserved) patchWriter.cancel(tab, reserved);
          throw error;
        }
      }
      const saved = native?.compressedSurface();
      const snapshot = saved?.generation === msg.base ? undefined : saved;
      const raster = snapshot ? undefined : native ? native.rasterForTransfer() : tab.page?.raster;
      if (native && tab.page && (snapshot || raster)) recordSurfacePaint(tab.page, raster?.commands);
      const pixels = raster?.pixels;
      const generation = snapshot?.generation ?? (pixels ? surfaceGeneration(pixels) : "");
      const rects = generation && generation === msg.base ? [[0, 0, 1, 1] as const]
        : raster?.update?.base === msg.base ? raster?.update?.rects : undefined;
      const size = rects && raster ? patchPixelBytes(rects, raster.w, raster.h) : undefined;
      const raw = pixels && size !== undefined ? Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength) : undefined;
      const delta = generation !== msg.base && raster?.update?.base === msg.base ? raster.update.scrollRows : 0;
      const rows = !delta && raw && raster && rects?.length === 1 ? packRepeatedRows(raw, raster.w, rects[0]!) : undefined;
      const allocate = patchWriter && msg.journeySelectors === null && residents.has(tab)
        ? (length: number) => patchWriter.reserve(tab, length) : undefined;
      const patch = rows ?? (raw && raster && rects && size !== undefined
        ? packSurface(raw, raster.w, rects, size, 0, undefined, allocate) : undefined);
      if (patch && delta) markScroll(patch, delta);
      const packedPatch = patch && !rows && !(patch.buffer instanceof SharedArrayBuffer) ? packLivePatch(patch) : undefined;
      if (packedPatch && patch && patch.buffer instanceof ArrayBuffer && patch.buffer.byteLength === patch.byteLength) {
        releaseRasterStorage(patch.buffer);
      }
      const cached = snapshot?.bytes ?? (!patch && pixels ? native?.compressedFor(pixels) : undefined);
      const packed = cached ? { compression: 2, pixels: cached } :
        !patch && pixels && pixels.byteLength >= 65536 && tab.page
          ? staticDocument(tab.page) ? packStaticPixels(pixels) :
            !tab.page.media?.isPlaying() && !tab.page.videoScene ? packLiveSurface(pixels) : undefined
          : undefined;
      if (!patch && !packed) native?.pinRaster();
      else if (!cached && pixels && packed?.compression === 2 && native && tab.page) {
        const { scripts, scriptsLoaded, modulesEvaluated, mutations } = tab.page.scripts;
        const release = msg.base === null && !scripts && !scriptsLoaded && !modulesEvaluated && !mutations &&
          !tab.page.videoScene && !tab.page.media?.isPlaying() && !tab.page.scrollX && !tab.page.scrollY;
        native.rememberCompressed(pixels, packed.pixels, release);
      }
      const rasterReady = renderTracing ? performance.now() : 0;
      if (renderTracing) traceRenderPhase("surface-raster", start, rasterReady);
      const journey = journeySnapshot(tab, msg.journeySelectors);
      if (renderTracing) traceRenderPhase("surface-inspection", rasterReady, performance.now());
      return {
        kind: "surfaceReply",
        width: snapshot?.width ?? raster?.w ?? 0,
        height: snapshot?.height ?? raster?.h ?? 0,
        frameRev: tab.frameRev,
        generation,
        patch: patch !== undefined,
        compression: rows ? rowCompression(rows) : packedPatch ? 2 : packed?.compression ?? 0,
        pixels: packedPatch ?? patch ?? packed?.pixels ?? (pixels === undefined ? null : new Uint8Array(pixels.buffer, pixels.byteOffset, pixels.byteLength)),
        journey,
      };
    }
    case "getAudio": {
      const pcm = await tab.page?.media?.audioWindow(msg.key, msg.start);
      return {
        kind: "audioReply",
        samples: pcm == null ? null : new Uint8Array(pcm.samples.buffer, pcm.samples.byteOffset, pcm.samples.byteLength),
        sampleRate: pcm?.sampleRate ?? 0,
        channels: pcm?.channels ?? 0,
      };
    }
    case "getNav": {
      return { kind: "navStateReply", nav: navOf(tab) };
    }
    case "exportSessionStorage": {
      await tab.flushSessionStorage();
      return {
        kind: "sessionStorageReply",
        areas: tab.exportSessionStorage().areas.map((a) => ({
          origin: a.origin,
          keys: [...a.keys],
          values: [...a.values],
        })),
      };
    }
    case "importSessionStorage": {
      tab.importSessionStorage({ areas: msg.areas });
      return { kind: "statusReply", ok: true, fonts: "" };
    }
    case "exportHistory": {
      const snap = tab.exportSessionHistory();
      return {
        kind: "historyReply",
        snapshot: {
          index: snap.index,
          entries: snap.entries.map((e) => ({
            url: e.url,
            title: e.title,
            scrollY: e.scrollY,
            stateJson: e.stateJson,
            docKey: e.docKey,
          })),
        },
      };
    }
    case "importHistory": {
      if (msg.viewport) tab.setViewport(normalizeViewport(msg.viewport, tab.viewport));
      await tab.context.importHistory({
        index: msg.snapshot.index,
        entries: msg.snapshot.entries.map((e) => ({
          url: e.url,
          title: e.title,
          scrollY: e.scrollY,
          stateJson: e.stateJson,
          docKey: e.docKey,
        })),
      }, msg.deferLoad ? { skipReload: true, migration: true, scrollY: 0 } : undefined);
      return frameReply();
    }
    case "ping": {
      return { kind: "statusReply", ok: true, fonts: pipelinePrimaryFontName() };
    }
    case "dispose": {
      tab.dispose();
      return { kind: "statusReply", ok: true, fonts: "" };
    }
  }
}

interface PageLaunch {
  channel: MessagePort;
  launch: { frameBroker: MessagePort; networkPort: MessagePort; storagePort: MessagePort; originLock: string; scratch: string };
}

if (rendererGroupOrigin && process.env["SHIA_MEDIA_EXCHANGE"] === "1") {
  setMediaAllocator((size, video) => rasterMemory()?.mapExchange?.(6, size, video));
}

const patchRegion = rendererGroupOrigin && process.env["SHIA_PATCH_EXCHANGE"] === "1" ? rasterMemory()?.mapPatches?.(6) : undefined;
const patchWriter = patchRegion ? new PatchWriter(patchRegion) : undefined;
const residents = new Map<TabSession, boolean>();
let activeRequests = 0;
const memory = new RendererMemory(() => {
  if (activeRequests > 0) return true;
  for (const tab of residents.keys()) if (tab.page?.media?.isPlaying()) return true;
  return false;
}, threadId, "renderer", () => {
  trimIdleRendering(backgroundPages());
});
let reduced = false;
let decodeTier = 0;
let pendingBudget: NodeJS.Immediate | undefined;

function backgroundPages(): PageState[] {
  const pages: PageState[] = [];
  for (const [tab, background] of residents) {
    if (background && tab.page) pages.push(tab.page);
  }
  return pages;
}

function scheduleBackgroundLayouts(): void {
  if (pendingBudget || residents.size < 3) return;
  pendingBudget = setImmediate(() => {
    pendingBudget = undefined;
    const pages = backgroundPages();
    if (pages.length > 1) trimBackgroundLayouts(pages);
    if (pages.length >= activeRendererPages - 1) memory.afterPageLoad();
  }).unref();
}

function updateBudget(): void {
  let hidden = 0;
  for (const resident of residents.values()) if (resident) hidden++;
  const background = hidden > 0 && hidden === residents.size;
  const tier = background ? -1 : hidden >= 5 ? 2 : hidden >= 2 ? 1 : 0;
  if (reduced !== background || decodeTier !== tier) {
    reduced = background;
    decodeTier = tier;
    setImageDecodeBackground(background, hidden);
  }
  memory.setBackground(background, hidden >= activeRendererPages - 1);
  if (hidden > 1) scheduleBackgroundLayouts();
}

export function startGroupPage({ channel, launch }: PageLaunch): void {
  if (!rendererGroupOrigin || launch.originLock !== rendererGroupOrigin || residents.size >= maxRendererPages ||
      !launch.scratch || !(launch.networkPort instanceof MessagePort) || !(launch.frameBroker instanceof MessagePort) ||
      !(launch.storagePort instanceof MessagePort)) throw new Error("Invalid page channels");
  channel.once("close", () => {
    launch.networkPort.close();
    launch.frameBroker.close();
  });
  mediaScratch.run(launch.scratch, () => pageFrameBroker.run(launch.frameBroker, () =>
    withNetworkWirePort(launch.networkPort, () => startPage(channel, { ...launch, grouped: true, sandboxed: true }))));
}

if (!isMainThread && parentPort !== null && !(workerData as { frameRenderer?: boolean } | null)?.frameRenderer) {
  startPage(parentPort, workerData);
}

function startPage(channel: MessagePort, workerData: unknown): void {
  // Profile dir flows via workerData — localStorage persists per profile so
  // tabs/restarts share it (RFC 0010 honest-boundary lift).
  const profileDir =
    typeof workerData === "object" && workerData !== null
      ? (workerData as { profileDir?: unknown }).profileDir
      : undefined;
  const downloadsDir =
    typeof workerData === "object" && workerData !== null
      ? (workerData as { downloadsDir?: unknown }).downloadsDir
      : undefined;
  // Tab identity — tabId tags outbound cross-tab postMessages; opener/scriptOpened
  // feed window.opener + window.close's script-closable gate (shell decisions).
  const wd =
    typeof workerData === "object" && workerData !== null
      ? (workerData as {
          tabId?: unknown;
          openerTabId?: unknown;
          openerDisowned?: unknown;
          windowName?: unknown;
          scriptOpened?: unknown;
          sandboxTokens?: unknown;
          openerInfo?: OpenerPolicyInfo | null;
          recovery?: RendererRecovery;
          originLock?: string | null;
          incoming?: Pick<NavigationTransfer, "remaining" | "referrer">;
          nativeSurface?: unknown;
          storagePort?: MessagePort;
          networkPort?: MessagePort;
          grouped?: boolean;
          sandboxed?: boolean;
        })
      : undefined;
  if (!wd?.grouped && wd?.networkPort !== undefined) bindNetworkWirePort(wd.networkPort, true);
  const tabId = typeof wd?.tabId === "number" && wd.tabId > 0 ? wd.tabId : 1;
  const identity = {
    openerTabId: typeof wd?.openerTabId === "number" ? wd.openerTabId : null,
    openerDisowned: wd?.openerDisowned === true,
    ...(typeof wd?.windowName === "string" ? { windowName: wd.windowName } : {}),
    scriptOpened: wd?.scriptOpened === true,
    browserManaged: typeof wd?.tabId === "number" && wd.tabId > 0,
    ...(typeof wd?.sandboxTokens === "string" ? { sandboxTokens: wd.sandboxTokens } : {}),
    ...(wd?.openerInfo != null ? { openerInfo: wd.openerInfo } : {}),
  };
  const links = wd?.storagePort === undefined ? undefined : storagePortLinks(wd.storagePort);
  const localRegistry = links === undefined
    ? new LocalStorageRegistry(typeof profileDir === "string" && profileDir.length > 0
      ? `${profileDir}/local-storage.json` : undefined)
    : new LocalStorageRegistry(undefined, links.local.link);
  const sessionStores = links === undefined ? undefined : new SessionStorageRegistry(undefined, links.session.link);
  links?.local.bind(update => localRegistry.receive(update));
  if (sessionStores !== undefined) links?.session.bind(update => sessionStores.receive(update));
  const hsts = new HstsStore(change => channel.postMessage({ kind: "hsts-update", change } satisfies HstsUpdateMessage));
  for (const change of (workerData as { hsts?: HstsChange[] }).hsts ?? []) hsts.applyChange(change);
  const jar = links?.cookies ?? new CookieJar();
  const requests = new AsyncLocalStorage<{ id: number; transfer?: NavigationTransfer; finished?: boolean }>();
  let originLock = wd?.originLock ?? null;
  let incoming = wd?.incoming;
  const tab: TabSession = new TabSession(
    tabId,
    localRegistry,
    identity,
    hsts,
    typeof profileDir === "string" && profileDir.length > 0
      ? `${profileDir}/service-worker-caches`
      : undefined,
    jar,
    wd?.nativeSurface === true,
    sessionStores === undefined ? undefined : { sessionStores },
    {
      transferring: () => requests.getStore()?.transfer !== undefined,
      route: navigation => {
        const origin = siteIsolationKey(navigation.requestedUrl);
        if (!origin) return false;
        originLock ??= origin;
        if (originLock === origin) return false;
        const active = requests.getStore();
        if (!active || active.finished) return true;
        const { requestedUrl, initiator, push, options, referrer, redirectLimit } = navigation;
        active.transfer = {
          kind: "navigate-origin", id: active.id,
          ...(navigation.historyIndex === undefined ? {} : { historyIndex: navigation.historyIndex }),
          request: loadRequest(requestedUrl, { ...tab.viewport, devicePixelRatio: tab.viewport.devicePixelRatio ?? 1 }, { ...options, initiator, push }),
          ...(referrer === undefined ? {} : { referrer }),
          ...(redirectLimit === undefined ? {} : { remaining: redirectLimit }),
        };
        return true;
      },
    },
  );
  if (typeof downloadsDir === "string" && downloadsDir.length > 0) {
    tab.downloadsDir = downloadsDir;
  }
  let queue: Promise<unknown> = Promise.resolve();
  let navigationRevision = 0;
  const replaceNavigation = (): number => {
    tab.context.cancelPendingNavigation();
    return ++navigationRevision;
  };
  const drafts = new DraftRecovery();
  let nestedHistory = false;
  let historyRevision = -1;
  let storageRevision = -1;
  let viewportWidth = -1, viewportHeight = -1, viewportScale: number | undefined;
  let scrollY = -1;
  const sendCheckpoint = (): void => {
    const { viewport } = tab;
    const sameViewport = viewport.width === viewportWidth && viewport.height === viewportHeight &&
      viewport.devicePixelRatio === viewportScale;
    const historyChanged = historyRevision !== tab.context.historyRevision || nestedHistory !== tab.context.hasNestedHistory;
    const storageChanged = storageRevision !== tab.sessionStorageRevision;
    const edits = drafts.takeChanges();
    if (!edits && !historyChanged && !storageChanged && sameViewport && scrollY === tab.scrollY) return;
    historyRevision = tab.context.historyRevision;
    nestedHistory = tab.context.hasNestedHistory;
    storageRevision = tab.sessionStorageRevision;
    viewportWidth = viewport.width;
    viewportHeight = viewport.height;
    viewportScale = viewport.devicePixelRatio;
    scrollY = tab.scrollY;
    channel.postMessage({
      kind: "renderer-checkpoint",
      checkpoint: {
        viewport,
        scrollY,
        passive: !!tab.page && !!staticDocument(tab.page),
        ...(edits ? { drafts: edits } : {}),
        ...(historyChanged ? { nestedHistory, history: tab.exportSessionHistory(), uploads: tab.context.exportUploadedDocuments() } : {}),
        ...(storageChanged ? { storage: tab.exportSessionStorage() } : {}),
      },
    } satisfies RendererCheckpointMessage);
  };
  tab.onWindowMessage = (transfer) => {
    const packet = transfer.message.packet;
    try {
      channel.postMessage({ kind: "window-message", transfer } satisfies WindowMessageEnvelope, messageTransferList(packet));
    } catch {
      disposeMessage(packet);
    }
  };
  const recovery = wd?.recovery;
  if (recovery !== undefined) {
    const { checkpoint, skipReload } = recovery;
    queue = queue.then(async () => {
      tab.setViewport(checkpoint.viewport);
      if (checkpoint.storage !== undefined && sessionStores === undefined) tab.importSessionStorage(checkpoint.storage);
      if (checkpoint.history !== undefined) {
        if (recovery.migration) {
          await tab.context.importHistory(checkpoint.history, { ...checkpoint, skipReload, migration: true });
          return;
        }
        await tab.context.importHistory(checkpoint.history, { ...checkpoint, skipReload, ...(recovery.original ? { original: recovery.original } : {}) }).catch(async () => {
          await tab.context.importHistory(checkpoint.history!, { ...checkpoint, skipReload: true });
        });
      }
      if (!skipReload && checkpoint.drafts?.length) await drafts.restore(tab, checkpoint.drafts);
      sendCheckpoint();
      channel.postMessage({
        kind: "renderer-restored",
        frame: wireFrame(tab),
        nav: navOf(tab),
      } satisfies RendererRestoredMessage);
    });
  }
  residents.set(tab, false);
  updateBudget();
  let loads = 0;
  let interacted = false;
  const ready = queue;
  let addressFence = ready;
  const heldAudio = new Map<number, SharedArrayBuffer>();
  const port: PortLike = {
    postSurface(id, reply) {
      return !!patchWriter && reply.compression === 0 && reply.journey === null &&
        patchWriter.publish(tab, id, reply, descriptor => channel.postMessage(descriptor));
    },
    postAudio(id, { samples, sampleRate, channels }) {
      if (!wd?.grouped || !(samples?.buffer instanceof SharedArrayBuffer) || heldAudio.size >= 16) return false;
      const region = mediaRegion(samples.buffer);
      if (!region) return false;
      heldAudio.set(id, samples.buffer);
      channel.postMessage({ kind: "mapped-audio", id, region, offset: samples.byteOffset, length: samples.byteLength,
        sampleRate, channels } satisfies import("./media-exchange.js").MappedAudio);
      return true;
    },
    postMessage: (data, transfer) =>
      channel.postMessage(data, transfer === undefined ? undefined : [...transfer]),
    onMessage(cb) {
      const listener = wd?.grouped ? AsyncLocalStorage.bind(receive) : receive;
      channel.on("message", listener);
      const release = () => {
        if (!residents.delete(tab)) return;
        heldAudio.clear();
        patchWriter?.release(tab);
        memory.abandonSurface(tab);
        channel.off("message", listener);
        channel.off("close", release);
        replaceNavigation();
        stopObservingMedia?.();
        tab.dispose();
        wd?.storagePort?.close();
        updateBudget();
      };
      if (wd?.grouped) channel.once("close", release);
      function receive(data: ArrayBuffer | { kind: "audio-attached"; id: number } | HstsUpdateMessage | WindowMessageEnvelope | AuxiliaryWindowUpdate |
        { kind: "close-page" } | { kind: "new-page"; launch: { originLock: string; tabId: number; storagePort: MessagePort } } | { kind: "visibility"; hidden: boolean } | { kind: "memory-budget"; background: boolean; hidden?: boolean; ticket?: number } | { kind: "prepare-navigation"; port: MessagePort } | { kind: "cancel-navigation" }): void {
        if (data instanceof ArrayBuffer) cb(data);
        else if (data.kind === "audio-attached") heldAudio.delete(data.id);
        else if (data.kind === "close-page" && wd?.grouped) {
          release();
          channel.close();
        }
        else if (data.kind === "new-page") {
          if (!wd?.sandboxed || !originLock || data.launch.originLock !== originLock || !tab.page || !staticDocument(tab.page) ||
              interacted || loads !== 1 || data.launch.tabId === tabId || wd.recovery || wd.incoming) throw new Error("Unexpected renderer handoff");
          release();
          startPage(channel, { ...data.launch, grouped: wd.grouped, sandboxed: true });
        }
        else if (data.kind === "hsts-update") hsts.applyChange(data.change);
        else if (data.kind === "visibility") {
          queue = queue.then(() => { tab.context.setHidden(data.hidden); }).catch(() => undefined);
        }
        else if (data.kind === "memory-budget") {
          const hidden = data.hidden;
          if (hidden !== undefined) queue = queue.then(() => { tab.context.setHidden(hidden); }).catch(() => undefined);
          residents.set(tab, data.background);
          const page = tab.page;
          let sent = false;
          const response = data.background && !interacted && page && data.ticket !== undefined ? staticDocument(page) : undefined;
          if (page && response && data.ticket !== undefined && !tab.context.hasNestedHistory &&
              tab.context.historyList.entries.length === 1 && !page.runtime?.ui?.focusedId()) {
            const snapshot = page.nativePixels?.compressedSurface();
            const raster = snapshot ? undefined : page.raster;
            const packed = snapshot ? { pixels: snapshot.bytes, compression: 2 } : raster && packStaticPixels(raster.pixels);
            if (packed && (snapshot || raster)) {
              const w = snapshot?.width ?? raster!.w;
              const h = snapshot?.height ?? raster!.h;
              const generation = snapshot?.generation ?? surfaceGeneration(raster!.pixels);
              sent = true;
              sendCheckpoint();
              channel.postMessage({ kind: "static-snapshot", ticket: data.ticket, response, width: w, height: h,
                reusableProcess: loads === 1 && !wd?.recovery && !wd?.incoming && !!wd?.sandboxed,
                ...packed, frameRev: tab.frameRev, generation } satisfies StaticSnapshot);
            }
          }
          if (!sent && data.ticket !== undefined) channel.postMessage({ kind: "snapshot-unavailable", ticket: data.ticket });
          tab.context.setMemoryPressure(data.background);
          updateBudget();
        }
        else if (data.kind === "cancel-navigation") replaceNavigation();
        else if (data.kind === "prepare-navigation") {
          replaceNavigation();
          queue = addressFence = queue.then(() => {
            const allowed = tab.context.confirmCrossDocumentLeave();
            sendCheckpoint();
            data.port.postMessage(allowed);
          }).catch(() => data.port.postMessage(false)).finally(() => data.port.close());
        }
        else if (data.kind === "auxiliary-window") tab.updateAuxiliaryWindow(data);
        else if (data.kind === "window-message") {
          queue = queue.then(() => tab.deliverWindowMessage(data.transfer)).catch(() => {
            disposeMessage(data.transfer.message.packet);
          });
        }
      }
    },
  };
  // One op at a time — the renderer serializes work on its single page state.
  let previousOutput: MediaOutputUpdate | undefined;
  let previousScene: NonNullable<MediaOutputUpdate["scene"]> | null = null;
  let observedMedia: NonNullable<TabSession["page"]>["media"];
  let stopObservingMedia: (() => void) | undefined;
  let sharedAudio = false;
  const published = new WeakMap<SharedArrayBuffer, number>();
  const offerAudio = (offers: Iterable<AudioBatchOffer>, requested?: AudioBatchOffer): void => {
    for (const offer of offers) {
      if (offer !== requested && published.get(offer.batch.data) === offer.revision) continue;
      published.set(offer.batch.data, offer.revision);
      channel.postMessage({ kind: "audio-batch", offer } satisfies AudioBatchMessage);
    }
  };
  const publishMedia = (early: boolean): void => {
    const page = tab.page;
    const media = page?.media;
    if (early && media !== observedMedia) return;
    if (media !== observedMedia) {
      stopObservingMedia?.();
      observedMedia = media;
      stopObservingMedia = media?.observePlayback(() => publishMedia(true));
    }
    if (sharedAudio && media !== undefined) offerAudio(media.audioBatches());
    const audio = media?.audioPlayback() ?? [];
    const playback = media?.videoPresentation(audio)?.playback;
    const scene = media?.videoSuspended ? null : page?.videoScene ?? null;
    const presentation = playback?.track.key === scene?.track ? playback ?? null : null;
    const old = previousOutput?.presentation;
    const url = tab.url;
    if (previousOutput === undefined && audio.length === 0 && presentation === null) return;
    if (url === previousOutput?.url && scene === previousScene &&
        old?.ring === presentation?.ring && old?.nextRing === presentation?.nextRing &&
        old?.track.playing === presentation?.track.playing && old?.track.revision === presentation?.track.revision &&
        old?.track.bufferedEnd === presentation?.track.bufferedEnd && old?.track.rate === presentation?.track.rate &&
        old?.track.streamEnd === presentation?.track.streamEnd &&
        JSON.stringify(previousOutput.audio) === JSON.stringify(audio)) return;
    const update: MediaOutputUpdate = { kind: "media-output", url, audio, presentation,
      ...(scene === previousScene ? {} : { scene }) };
    channel.postMessage(update);
    previousOutput = update;
    previousScene = scene;
    if (early && renderTracing && presentation !== null &&
        (old?.ring !== presentation.ring || old.nextRing !== presentation.nextRing || old.track.bufferedEnd !== presentation.track.bufferedEnd)) {
      console.error("[shia-media-output]", JSON.stringify({ event: "early-video", tab: tab.id,
        time: performance.timeOrigin + performance.now(), position: presentation.mediaTime,
        bufferedEnd: presentation.track.bufferedEnd, ringStart: presentation.ring.start }));
    }
  };
  servePort(port, (msg, id) => {
    const arrival = renderTracing ? performance.now() : 0;
    if (msg.kind === "load") loads++;
    if (!["load", "setViewport", "scroll", "pump", "getFrame", "getSurface", "getNav", "hitTest", "ping",
      "exportHistory", "exportSessionStorage"].includes(msg.kind)) interacted = true;
    const navigation = msg.kind === "load" ? replaceNavigation() : undefined;
    if (msg.kind === "getAudio") {
      return ready.then(() => traceRenderRequest(tab.id, msg.kind, arrival, () => {
        const reply = dispatch(tab, msg);
        if (msg.revision === null || wd?.sandboxed) return reply;
        sharedAudio = true;
        const offers = [...(tab.page?.media?.audioBatches() ?? [])];
        const requested = offers.filter((offer) => offer.key === msg.key && offer.revision === msg.revision
          && pcmBatchWindow(offer.batch, msg.start, true) !== null).at(-1);
        offerAudio(offers, requested);
        if (requested === undefined) return reply;
        void reply.catch(() => undefined);
        return Promise.resolve({ kind: "audioReply", samples: null, sampleRate: 0, channels: 0 } satisfies AppReply);
      }));
    }
    const p = (navigation === undefined ? queue : addressFence).then(() => traceRenderRequest(tab.id, msg.kind, arrival, async () => {
      if (!residents.has(tab) || navigation !== undefined && navigation !== navigationRevision) throw supersededNavigation();
      if (msg.kind === "getSurface" || msg.kind === "getFrame") {
        const frame = await dispatch(tab, msg);
        memory.surfaceReady(tab);
        return frame;
      }
      const target = drafts.target(tab, msg);
      const before = tab.context.historyList.current?.documentKey;
      const active: { id: number; transfer?: NavigationTransfer; finished?: boolean } = { id };
      const initial = msg.kind === "load" ? incoming : undefined;
      if (initial) incoming = undefined;
      let reply: AppReply;
      activeRequests++;
      try {
        reply = await requests.run(active, () => dispatch(tab, msg, initial));
      } catch (error) {
        if (!active.transfer || tab.page !== null) throw error;
        reply = { kind: "frameReply", frame: null, nav: navOf(tab) };
      } finally {
        activeRequests--;
        active.finished = true;
        if (!activeRequests && reduced) memory.afterBackgroundWork();
        else if (msg.kind === "load" && (residents.get(tab) || residents.size >= activeRendererPages)) scheduleBackgroundLayouts();
      }
      if (active.transfer && (navigation === undefined || navigation === navigationRevision)) channel.postMessage(active.transfer);
      if (msg.kind !== "dispose") {
        drafts.update(tab, before === tab.context.historyList.current?.documentKey ? target : null);
        sendCheckpoint();
      }
      publishMedia(false);
      if (msg.kind === "load" && tab.page && !reduced && residents.size < activeRendererPages) {
        if (wd?.nativeSurface && !residents.get(tab) && process.memoryUsage.rss() < 256 * 1024 * 1024) {
          memory.deferUntilSurface(tab);
        } else setImmediate(() => memory.afterPageLoad(true)).unref();
      }
      return reply;
    }));
    const settled = p.then(
      () => undefined,
      () => undefined,
    );
    if (navigation === undefined) addressFence = queue = settled;
    else queue = Promise.all([queue, settled]);
    return p;
  });
}
