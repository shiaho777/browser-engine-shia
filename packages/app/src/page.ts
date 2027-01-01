import { patchPixelBytes, scrollFits, scrollPacket } from "./surface-patch.js";
import { randomUUID } from "node:crypto";
import * as zlib from "node:zlib";
import { decodeRaster, rasterMemory, releaseRasterStorage } from "./renderer-memory.js";
import { DocumentImageCache } from "./document-image-cache.js";
import { aboutPage } from "./about.js";
import { readFileSync, existsSync } from "node:fs";
import { shareableLayout, sharedLayout } from "./layout-sharing.js";
import { renderTracing, traceRenderPhase, traceRenderSpan } from "./render-trace.js";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import type { ComputedStyle, DecodedImage, DisplayList, DocumentMode, DomNode, DomTree, Fragment, FragmentTarget, FragmentTree, ImageIntrinsicSize, NodeId, PaintCmd, Rect, StyleSheet } from "@browser-engine/ir";
import { diffCommands, paintCmdEqual, fragmentTarget, isHtmlElement, matchRetainedLayers, mergeRects, nodeId, optionLabel, px, replaceImageSources, selectDisplayOption, selectOptions, textControlKind, textControlValueOf } from "@browser-engine/ir";
import type { SelectChoice } from "@browser-engine/ipc";
import { decodeHtmlDocument, decodeXmlDocument, parseCompletedHtmlHead, parseHtml, parseHtmlText, IncrementalHtmlParser } from "@browser-engine/html-parser";
import { controlDisabled, createComputedStyleResolver } from "@browser-engine/cascade";
import { layout, layoutSegments, projectScrollLayout, resumeViewport, LayoutFragmentCache, type IncrementalLayout } from "@browser-engine/layout";
import { backgroundImageSources, canvasBackground, cssImageSources, hitTestPaintBounds, paint, resampleOpacityLayers } from "@browser-engine/paint";
import { fragmentBorderBox, hitTest } from "@browser-engine/layout";
import { encodeSurfaceToPng, paintCmdRasterBounds, rasterImageBodyComplete, readRasterImageHeader, renderDisplayRows, renderDisplayListBands, renderDisplayListOnGpu, type RetainedLayerSurface, type Surface } from "@browser-engine/backend";
import {
  clampScrollOffset,
  viewportScrollRange,
  cacheLoader,
  collectImagesAsync,
  decodeDataUrl,
  imagePreloadSource,
  imageSourceCandidates,
  imageRequestKey,
  isResourceImageElement,
  tryDecode,
  defaultFetch,
  collectCrossoriginSettings,
  collectStylesheetRequestSettings,
  documentBaseUrl,
  indexedResourceIds,
  mayHaveDocumentImages,
  documentCsp,
  cspFromHeaders,
  CspContext,
  documentReferrerPolicy,
  headerReferrerPolicy,
  controlChromeOf,
  documentStylesheets,
  discoverSubresources,
  navigationXmlContentType,
  loadResourceUrlsWithTrace,
  loadResourcesWithTrace,
  parseNavigationXmlTree,
  warmDecodeImageBytes,
  pipelineFontRegistry,
  pipelineRasterSource,
  rendererGroupOrigin,
  trimDocumentShaping,
  trimIdleFonts,
  trimIdleStylesheets,
  pipelinePrimaryFontName,
  pipelineShaperFor,
  characterWidthRatioFor,
  normalLineHeightFor,
  browserFontPreferences,
  layoutWithWebFonts,
  prepareWebFonts,
  webFontRevision,
  withAppendChild,
  withAttribute,
  withNewNode,
  withText,
  type FetchFn,
  type AudioPlayback,
  type DeferredImageBytes,
  type ResourceSource,
} from "@browser-engine/cli/runtime";

import {
  DEMO_HTML,
  DEMO_URL,
  errorPageHtml,
  FONTS_HTML,
  FONTS_URL,
  FORM_HTML,
  FORM_URL,
  HOME_HTML,
  HOME_URL,
  LIVE_HTML,
  LIVE_URL,
} from "./home.js";
import {
  DEFAULT_APP_VIEWPORT,
  viewportChanged as changedViewport,
  normalizeViewport,
  type EngineViewport,
} from "./host-api.js";
import {
  bindFormActionReporter, bootFineSession, createPageNetwork, type DocumentCommit, type HistoryRestoreState, type InlineDocumentContext,
  type FrameLookup, type OpenerPolicyInfo, type PageRuntime, type ScriptExecutionSummary,
} from "./engine-runtime.js";
import { ResourceTimingTimeline } from "@browser-engine/cli/runtime";
import type { FineSession, ImageLoader, NavigationHost, SessionStorageBag } from "@browser-engine/cli/runtime";
import type { BrowserNetworkStack, NetworkEarlyHints, NetworkRedirect, NetworkResponse } from "@browser-engine/guest";
import {
  crossoriginSettings, integrityMatches, NetworkCertificateError, NetworkRedirectBlocked, networkStackToFetchFn, parseCoep, releaseIdleNetwork,
  readIsolationReportOnlyPolicies, withCoepReportOnly, type AddressSpace, type Coep, type Coop, type CorsSettings, type ReportOnlyPolicy,
} from "@browser-engine/guest";
import { focusOverlayBounds, normalizeFocus, paintFocusOverlay, type EditFocus } from "./focus-overlay.js";
import { fragmentScrollY } from "./fragment-navigation.js";
import { fragmentOf, sameDocumentUrl } from "./session.js";
import { collectSvgIcons } from "./svg-images.js";
import { embeddedViewer, imageResourceType, mimeEssence } from "./embedded-resource.js";
import { copyVideoOverlayPixels, videoScene, videoSceneCommand, type VideoOverlayRect, type VideoScene } from "./media-scene.js";
import { captionPainter } from "./media-captions.js";
import { frameAccessibility } from "./a11y.js";
import { allowedStylesheetUrl, stylesheetResponseSource } from "./linked-stylesheets.js";
import { responseImagePreloads } from "./response-image-preloads.js";
export type { EditFocus } from "./focus-overlay.js";

const PROFILE = process.env["ENGINE_PROFILE"] === "1";
const BROKEN_IMAGE = { width: 0, height: 0, broken: true } as const;

type LayoutImage = ImageIntrinsicSize & { readonly broken?: true; readonly intrinsicSize?: ImageIntrinsicSize };

function imageLayoutChanged(before: LayoutImage | undefined, after: LayoutImage | undefined): boolean {
  if (before === after) return false;
  const beforeSize = before?.intrinsicSize ?? before;
  const afterSize = after?.intrinsicSize ?? after;
  return before?.broken !== after?.broken || beforeSize?.width !== afterSize?.width ||
    beforeSize?.height !== afterSize?.height || beforeSize?.aspectRatio !== afterSize?.aspectRatio ||
    beforeSize?.relativeWidth !== afterSize?.relativeWidth || beforeSize?.relativeHeight !== afterSize?.relativeHeight;
}

interface DocumentFonts {
  readonly scope: object | string;
  readonly revision: number;
  readonly live: boolean;
}

/**
 * The `MediaEnvironment` for the live page pipeline — viewport dims, the real
 * DPR (for `(resolution: …)`/`srcset`-consistent media queries), and the
 * user's prefers-* settings arriving with the viewport (Electron
 * `nativeTheme`, shell chrome, or HTTP client hints).
 */
function mediaEnvironmentFor(viewport: EngineViewport) {
  return {
    type: "screen" as const,
    widthPx: viewport.width,
    heightPx: viewport.height,
    resolutionDppx: Math.max(1, Math.min(3, Number(viewport.devicePixelRatio ?? 1) || 1)),
    ...(viewport.prefersColorScheme !== undefined
      ? { prefersColorScheme: viewport.prefersColorScheme }
      : {}),
    ...(viewport.prefersReducedMotion === true ? { prefersReducedMotion: true } : {}),
  };
}

function mark(label: string, t0: number, cpu?: NodeJS.CpuUsage): number {
  if (PROFILE || renderTracing) {
    const now = performance.now();
    if (PROFILE) console.error(`[profile] ${label}=${Math.round(now - t0)}ms`);
    traceRenderPhase(label, t0, now, cpu && process.threadCpuUsage(cpu));
    return now;
  }
  return t0;
}

export type { EngineViewport as Viewport };
export { DEFAULT_APP_VIEWPORT, normalizeViewport };
export type { ScriptExecutionSummary };

export interface PageFrame {
  readonly url: string;
  readonly title: string;
  readonly width: number;
  readonly height: number;
  readonly pngBase64: string;
  readonly bytes: number;
  readonly durationMs: number;
  readonly scriptsRun: number;
  readonly mutations: number;
  readonly scriptError: string | null;
  readonly engine: "fine";
  readonly frameRev: number;
  readonly surfaceId?: string;
  readonly imageFrameAt?: number | undefined;
  readonly taskAt?: number | undefined;
  /** Carried across the renderer boundary for chrome scrollbars. */
  readonly scrollY?: number;
  readonly scrollX?: number;
  readonly contentHeight?: number;
  readonly contentWidth?: number;
  readonly audio?: readonly AudioPlayback[];
  readonly scriptsLoaded: number;
  readonly scriptsFailed: number;
  readonly moduleUrls: number;
  readonly cookies: number;
  readonly networkEvents: number;
  readonly modulesEvaluated: number;
  readonly modulesLinked: number;
  readonly esmSupported: boolean;
}

interface ImageFetchSettings {
  readonly cors?: CorsSettings;
  readonly integrity?: string;
  readonly referrerPolicy?: string;
  readonly initiatorType?: "img" | "link" | "css" | "early-hint";
}

export type PageImageFetch = (src: string, signal?: AbortSignal, settings?: ImageFetchSettings) => Promise<Uint8Array | undefined>;
type ImageFetchWithMetadata = (src: string, signal?: AbortSignal, settings?: ImageFetchSettings,
  onSize?: (size: ImageIntrinsicSize) => void) => Promise<Uint8Array | undefined>;

export interface PageState {
  readonly url: string;
  readonly srcdoc?: import("./session.js").SrcdocHistory;
  readonly title: string;
  readonly dom: DomTree;
  readonly fragmentTree: FragmentTree;
  readonly displayList: DisplayList;
  readonly frame: PageFrame;
  readonly viewport: EngineViewport;
  readonly scripts: ScriptExecutionSummary;
  readonly pngBytes: Uint8Array;
  readonly nativePixels?: FramePixels;
  readonly softwarePixels?: FramePixels;
  readonly videoScene?: VideoScene | undefined;
  readonly loader?: ReturnType<typeof cacheLoader>;
  readonly imageFetch?: PageImageFetch;
  readonly imageBytes?: Map<string, Uint8Array>;
  readonly decodedImages?: Map<NodeId, DecodedImage>;
  readonly imageRequestKeys?: ReadonlyMap<NodeId, string>;
  readonly imageFailureKeys?: ReadonlyMap<NodeId, string>;
  readonly needsSurfacePolling?: boolean;
  readonly bgImages?: Map<string, DecodedImage>;
  readonly scrollY: number;
  readonly scrollX?: number;
  readonly scrollRevision?: number;
  readonly minScrollX?: number;
  readonly minScrollY?: number;
  readonly contentHeight: number;
  readonly contentWidth?: number;
  readonly paintStyleOf?: (id: NodeId) => ComputedStyle;
  readonly lastFullPumpPaintAt?: number;
  readonly lastFullPumpPaintCostMs?: number;
  readonly layoutCostMs?: number;
  readonly pumpResourceStamp?: number;
  /**
   * Document clock origin (`performance.now()` at first paint). Animated
   * images sample `now - mediaEpoch`. Absent ⇒ paint time 0, the first frame.
   */
  readonly mediaEpoch?: number;
  readonly imageAnimationEpochs?: WeakMap<object, number>;
  readonly frameRev: number;
  readonly layoutMutationCount?: number;
  readonly paintedUiState?: DomTree["uiState"];
  readonly paintedTextSelection?: DomTree["textSelection"];
  readonly visualRevision?: number;
  readonly canvasRevision?: number;
  readonly stylesheetRevision?: number;
  readonly styleEffectRevision?: number;
  readonly layoutStyleEffectRevision?: number;
  readonly effectPaintSnapshot?: { readonly base: (id: NodeId) => ComputedStyle; readonly styles: ReadonlyMap<NodeId, ComputedStyle> } | null;
  /** When the pump loop last repainted an idle page (see `pumpFrame`). */
  readonly lastPumpPaintAt?: number;
  readonly lastPumpPaintCostMs?: number;
  /** A mutation landed while repaints were coalesced — paint before going idle. */
  readonly pumpPaintPending?: boolean;
  readonly pumpPaintDueAt?: number | undefined;
  readonly pumpYieldedForTasks?: boolean;
  readonly pumpLayoutBeforeTasks?: boolean;
  readonly focus: EditFocus | null;
  /** Present when loaded with keepAlive: lets a host pump guest work + repaint. */
  readonly runtime?: PageRuntime;
  /**
   * RFC 0013: iframe nodeId → the child context's composited frame bitmap.
   * Lives on the page so EVERY repaint path (scroll, relayout, traversal)
   * keeps frames visible.
   */
  readonly frameImages?: ReadonlyMap<NodeId, DecodedImage>;
  readonly childImagesChanged?: boolean;
  /**
   * RFC 0027: the document's CSP context (response headers + `<meta>`), or
   * null when no policy applies. A PARENT context reads this to gate child
   * navigations with `frame-src`; violations accumulate on the context.
   */
  readonly csp?: import("@browser-engine/cli").CspContext | null;
  /** RFC 0027: the document's own `frame-ancestors` refused embedding —
   *  the caller (parent context) renders a blank frame instead. */
  readonly cspBlocked?: boolean;
  /** RFC 0028: cors-anonymous fetch channel for `@font-face` sources. */
  readonly fontFetch?: PageImageFetch;
  readonly documentFonts: DocumentFonts;
  readonly mediaTextRevision?: number;
  readonly mediaFrameRevision?: number;
  /**
   * RFC 0031: the document's isolation policies — parsed from its response
   * headers. A parent context reads `coep` to gate iframe subloads; the tab
   * strip reads `coop`/`crossOriginIsolated` for the chrome UI surface.
   */
  readonly coep?: import("@browser-engine/guest").Coep;
  readonly coop?: import("@browser-engine/guest").Coop;
  readonly coepReportOnly?: ReportOnlyPolicy<Coep>;
  readonly coopReportOnly?: ReportOnlyPolicy<Coop>;
  readonly credentialless?: boolean;
  readonly originAgentCluster?: boolean;
  readonly crossOriginIsolated?: boolean;
  readonly addressSpace?: AddressSpace;
  /** RFC 0037: the accessibility tree for the rendered document — rebuilt
   *  every finishPage so DOM/style/layout edits flow to AT consumers. */
  readonly axTree?: import("./a11y.js").AXNode | null;
  /** RFC 0037: live-region announcements produced by diffing the previous
   *  AX tree against this one (empty when nothing live changed). */
  readonly axAnnouncements?: readonly import("./a11y.js").AXAnnouncement[];
  /**
   * RFC 0038: the session's live layout-damage store — carried on the page so
   * `repaintPage` feeds it back into `layout()`. Mutations the guest performs
   * mark it; a repaint consumes the marks and replays undamaged boundaries.
   */
  readonly layoutDamage?: import("@browser-engine/cli").LayoutDamageStore;
  /**
   * RFC 0038: the global inputs the last layout ran with — a change bumps the
   * damage store's epoch so stale entries can never hit.
   */
  readonly layoutInputs?: string;
  /**
   * RFC 0033: canvas engines outlive the sandbox — repaints (scroll,
   * relayout, traversal) must re-rasterize the op logs even when no live
   * `runtime` exists. Present whenever the page ran scripts.
   */
  readonly canvases?: {
    readonly bitmaps: () => ReadonlyMap<NodeId, DecodedImage>;
    readonly imageBox: { current: ReadonlyMap<NodeId, DecodedImage> | undefined };
    readonly publishImage?: (id: NodeId, loaded: import("@browser-engine/cli").LoadedImage) => void;
    readonly publishImageFailure?: (id: NodeId, failed: import("@browser-engine/cli").ImageLoadFailure) => void;
    readonly observeImageRequest?: (id: NodeId, request: import("@browser-engine/cli").DeferredImageRequest) => void;
    readonly imageState?: FineSession["imageState"];
  };
  /**
   * RFC 0035: the document's media engine — unconditional (scriptless pages
   * probe/frame too). `prime()` runs during each render's resource pass;
   * `frames()` merges current frames into the paint image map; `dispose()`
   * kills playback timers at context teardown.
   */
  readonly media?: import("@browser-engine/cli").MediaEngine;
  /**
   * RFC 0039: retained raster state — the previous frame's clipped command
   * list, its device-pixel buffer, and the focus overlay's paint bounds. The
   * next render diffs commands → damage rect → repairs `pixels` in place.
   */
  readonly raster?: {
    readonly commands: readonly import("@browser-engine/ir").PaintCmd[];
    readonly pixels: Uint8ClampedArray;
    readonly w: number;
    readonly h: number;
    readonly focusRect: Rect | null;
    readonly update?: { readonly base: string; readonly scrollRows?: number; readonly rects: readonly VideoOverlayRect[] };
    /** RFC 0039: retained transformed/filtered layer surfaces. */
    readonly layers?: readonly (RetainedLayerSurface | null)[] | undefined;
  } | null;
  /** RFC 0039: damage stats of the LAST render — evidence surface. */
  readonly paintDamage?: PaintDamageStats;
  /** RFC 0038 style memo — computed styles reused across renders when clean. */
  readonly styleMemo?: StyleMemo;
  /**
   * RFC 0040: present when the document body streamed in over the wire —
   * `received`/`total` are wire bytes, `snapshots` counts partial-DOM parses
   * the incremental parser produced mid-flight, `nodes` is the final count.
   */
  readonly documentStream?: {
    readonly received: number;
    readonly total: number | null;
    readonly snapshots: number;
    readonly nodes: number;
  };
}

export interface LoadPageOptions {
  readonly fetchFn?: FetchFn;
  readonly navigationResponse?: NetworkResponse;
  readonly embeddingDestination?: "object" | "embed";
  readonly navigationReferrer?: string;
  readonly parentDocumentEncoding?: { readonly origin: string; readonly encoding: string };
  readonly redirectLimit?: number;
  readonly onNavigationRedirect?: (redirect: NetworkRedirect) => boolean;
  readonly allowNavigationRedirect?: (url: string) => boolean;
  readonly viewport?: EngineViewport;
  readonly initiallyHidden?: boolean;
  readonly nativeSurface?: boolean;
  /** Embedded contexts legitimately render at iframe sizes — floor override. */
  readonly viewportMinEdge?: number;
  readonly runScripts?: boolean;
  /** Keep guest timers/rAF alive after load so pumpFrames can re-render. */
  readonly keepAlive?: boolean;
  /**
   * RFC 0010: the SESSION's shared network stack — cookie jar and HTTP cache
   * survive across navigations. When given, the document fetch goes through
   * it as a real navigation (destination=document, mode=navigate, Referer
   * from `initiator`), and the committed URL is the post-redirect `res.url`.
   */
  readonly network?: BrowserNetworkStack;
  /** RFC 0010: live location/history bridge for the guest sandbox. */
  readonly sessionHost?: NavigationHost;
  readonly historyRestore?: HistoryRestoreState;
  readonly credentialless?: boolean;
  /** RFC 0010: session-scoped local/session storage. */
  readonly storage?: SessionStorageBag;
  readonly storageForDocument?: (url: string) => SessionStorageBag | Promise<SessionStorageBag>;
  readonly sandboxTokens?: ReadonlySet<string>;
  /** The URL that initiated this navigation (Referer source, SameSite ctx). */
  readonly initiator?: string;
  readonly opaqueInitiator?: boolean;
  readonly initiatorAddressSpace?: AddressSpace;
  readonly navigationFromDocument?: boolean;
  readonly formActionPolicy?: string;
  /**
   * RFC 0011: navigation method/body — form POST submissions ride the
   * document request as a real POST through the owned redirect loop.
   */
  readonly method?: string;
  readonly body?: string;
  readonly contentType?: string;
  /** window.open noreferrer / explicit Referrer-Policy for the navigation. */
  readonly referrerPolicy?: string;
  /**
   * Called with the document response BEFORE parsing — returning "download"
   * consumes the response into the download path and `loadPage` returns null
   * (the navigation is never committed).
   */
  readonly onNavResponse?: (res: NetworkResponse) => NavigationDisposition | Promise<NavigationDisposition>;
  readonly canPreloadFromResponseHead?: () => boolean;
  readonly navigationSignal?: AbortSignal;
  readonly documentLoadSignal?: AbortSignal;
  readonly onBeforeDocumentCommit?: (commit: DocumentCommit) => void | Promise<void>;
  /** RFC 0013: iframe nodeId → its child context's window proxy. */
  readonly frameLookup?: FrameLookup;
  /**
   * RFC 0027: ancestor browsing-context origins (innermost parent first) —
   * a document's own `frame-ancestors` directive is checked against this
   * chain once its response headers are known.
   */
  readonly ancestorOrigins?: readonly string[];
  /**
   * RFC 0031: the EMBEDDER's COEP — a cross-origin iframe navigation under
   * `require-corp` must carry an allowing CORP (and itself be COEP'd).
   */
  readonly initiatorCoep?: import("@browser-engine/guest").Coep;
  readonly initiatorCoepReportOnly?: ReportOnlyPolicy<Coep>;
  /**
   * RFC 0031: the opener's identity+policy captured at `window.open` time —
   * the opened document's own COOP can sever the opener link once ITS
   * response headers are known (before any opened-document script runs).
   */
  readonly openerInfo?: OpenerPolicyInfo;
}

type NavigationDisposition = "page" | "download" | "handoff";

/** Milliseconds since the document clock started. No epoch ⇒ first frame. */
function documentMediaTime(page: Pick<PageState, "mediaEpoch">, now = performance.now()): number {
  const epoch = page.mediaEpoch;
  if (epoch === undefined) return 0;
  return Math.max(0, now - epoch);
}

function stampMediaEpoch(page: PageState, epoch: number): PageState {
  const nextFrameMs = page.displayList.nextImageFrameMs;
  const imageFrameAt = nextFrameMs === undefined ? undefined : performance.timeOrigin + epoch + nextFrameMs;
  if (page.mediaEpoch === epoch && page.frame.imageFrameAt === imageFrameAt) return page;
  return withFrameFields(page, {
    mediaEpoch: epoch,
    frame: withFrameFields(page.frame, { imageFrameAt }),
  });
}

type VideoCutout = Extract<PaintCmd, { op: "image" }>;

const videoCutoutImage: DecodedImage = { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
const videoSceneRasters = new WeakMap<VideoScene, NonNullable<PageState["raster"]> & { readonly dpr: number }>();

export function withFrameFields<T extends object>(frame: T, changes: Partial<T>): T {
  return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(frame), ...Object.getOwnPropertyDescriptors(changes) }) as T;
}

function focusDecorator(
  tree: FragmentTree, dom: DomTree, focus: EditFocus | null, scrollY: number, ratio: number, scrollX: number,
  style: ComputedStyle | undefined,
): (surface: Surface) => void {
  if (!focus) return noDecoration;
  return surface => paintFocusOverlay(surface, tree, dom, focus, scrollY, ratio, undefined, scrollX, style);
}

function noDecoration(): void {}

function renderVideoScene(
  media: PageState["media"] | null,
  list: DisplayList,
  width: number,
  height: number,
  dpr: number,
  previous: VideoScene | undefined,
  focusRect: Rect | null,
  decorate: (overlay: Surface) => void,
): VideoScene | undefined {
  const presentation = media?.videoPresentation();
  if (presentation === undefined) return undefined;
  const flatten = new Map<number, DisplayList["commands"][number] | null>();
  const cutout = videoSceneCommand(list, presentation.image, flatten);
  if (cutout === undefined) return undefined;
  const started = performance.now();
  const hole: VideoCutout = { op: "image", rect: cutout.rect, src: videoCutoutImage,
    ...(cutout.radius === undefined ? {} : { radius: cutout.radius }) };
  const commands: DisplayList["commands"][number][] = [];
  for (let i = 0; i < list.commands.length; i++) {
    const replacement = flatten.get(i);
    if (replacement === null) continue;
    const command = replacement ?? list.commands[i]!;
    commands.push(command.op === "image" && command.src === presentation.image ? hole : command);
  }
  const known = previous?.track === presentation.playback.track.key ? videoSceneRasters.get(previous) : undefined;
  const overlay = renderWithDamage({ ...list, commands }, width, height, dpr, known?.dpr === dpr ? known : null, focusRect, hole);
  mark("video-overlay", started);
  if (overlay.stats.identical && previous !== undefined && previous.rect.every((value, index) =>
    value === [cutout.rect.x, cutout.rect.y, cutout.rect.width, cutout.rect.height][index]! * dpr)) return previous;
  decorate(overlay);
  const update = previous === undefined || overlay.updatedRegions === undefined
    ? undefined : { base: previous.id, rects: overlay.updatedRegions };
  const scene = videoScene(presentation.playback.track.key, overlay, cutout, dpr, update);
  videoSceneRasters.set(scene, { commands, pixels: scene.overlay.pixels, w: overlay.width, h: overlay.height,
    focusRect, layers: overlay.layers, dpr });
  return scene;
}

function paintEffectSubtree(page: PageState): ReadonlySet<NodeId> | undefined {
  const changed = page.runtime?.navigationDocument.paintStyleEffectNodes(page.styleEffectRevision ?? 0);
  if (changed === undefined || changed.length === 0 || page.paintStyleOf === undefined) return undefined;
  const affected = new Set<NodeId>();
  const remaining = [...changed];
  while (remaining.length > 0) {
    const id = remaining.pop()!;
    if (affected.has(id)) continue;
    const node = page.dom.nodes.get(id);
    if (node === undefined || node.shadow !== undefined || node.tag === "slot") return undefined;
    affected.add(id);
    remaining.push(...node.children);
  }
  for (const fragment of page.fragmentTree.fragments.values()) {
    if (affected.has(fragment.node) && fragment.paintStyle !== undefined) return undefined;
  }
  return affected;
}

/**
 * Run one event-loop turn against a live page — timers, rAF, microtasks —
 * so pending guest work mutates the DOM, then repaint. Returns the new state, or
 * the same state unchanged when the page has no live runtime.
 *
 * A turn that changed nothing reuses the current frame instead of repainting.
 * Raster producers with their own clocks may still request a frame.
 */
export async function pumpFrame(page: PageState, settleMs = 200, presentDomChanges = false, splitVideo = false, hidden = false): Promise<PageState> {
  const runtime = page.runtime;
  const fontChanged = (): boolean => webFontRevision(pipelineFontRegistry, page.documentFonts.scope) !== page.documentFonts.revision;
  const mediaChanged = (): boolean => page.media?.textTracks.revision !== page.mediaTextRevision || page.media?.frameRevision !== page.mediaFrameRevision;
  const imageDue = (now: number): boolean =>
    page.displayList.nextImageFrameMs !== undefined && documentMediaTime(page, now) >= page.displayList.nextImageFrameMs;
  if (runtime === undefined) {
    if (fontChanged() || mediaChanged()) return repaintPage(page, page.viewport);
    return imageDue(performance.now())
      ? fastScrollPaint(page, page.viewport, page.scrollY, { mediaFrame: true })
      : page;
  }
  const before = page.layoutMutationCount ?? runtime.mutations();
  const playingBeforeFlush = page.media?.isPlaying() === true;
  const finishLayout = async (liveMedia: boolean): Promise<PageState> => {
    const started = performance.now();
    const next = await traceRenderSpan("full-repaint", () =>
      repaintPage(page, page.viewport, page.focus, runtime.scrollState?.().y ?? page.scrollY,
        { liveMedia, deferImageReplacement: true }));
    const completed = performance.now();
    return withFrameFields(next, {
      lastPumpPaintAt: completed, lastPumpPaintCostMs: completed - started,
      lastFullPumpPaintAt: completed, lastFullPumpPaintCostMs: completed - started,
      pumpLayoutBeforeTasks: false, pumpPaintPending: false, pumpPaintDueAt: undefined, pumpYieldedForTasks: false,
    });
  };
  if (page.pumpLayoutBeforeTasks && page.pumpPaintPending && !presentDomChanges && !hidden &&
      !playingBeforeFlush && !runtime.frameInProgress?.()) return finishLayout(false);
  if (page.pumpLayoutBeforeTasks && page.pumpPaintPending && !presentDomChanges && !hidden &&
      !page.media?.videoSuspended && playingBeforeFlush && !page.media?.needsVideoData(
        Math.min(6000, Math.max(2500, 2 * (page.lastFullPumpPaintCostMs ?? 0) + 1000)))) {
    void page.media?.materializePlaying().catch(() => undefined);
    return finishLayout(true);
  }
  const taskOverdue = performance.timeOrigin + performance.now() - (runtime.nextClassicTaskAt?.() ?? Infinity);
  const continuing = runtime.frameInProgress?.() === true;
  const recentLayout = page.lastFullPumpPaintCostMs ?? Math.min(12, page.layoutCostMs ?? 0);
  const drainLimit = hidden && !playingBeforeFlush && !presentDomChanges ? 4
    : presentDomChanges ? 8 : Math.max(4, Math.min(12, 16 - recentLayout));
  const activeVideo = playingBeforeFlush && page.media?.hasOpenVideoSource() === true;
  const loading = activeVideo && taskOverdue > 48 && page.media?.needsVideoData(3500);
  const timeSlice = continuing ? Math.min(8, drainLimit) : loading ? Math.min(64, taskOverdue / 4)
    : playingBeforeFlush ? Math.min(12, Math.max(8, drainLimit))
    : Math.min(drainLimit, Math.max(8, settleMs, taskOverdue / 4));
  const drainStarted = performance.now();
  const deadline = drainStarted + timeSlice;
  await traceRenderSpan("classic-drain", () => runtime.drainClassic(deadline));
  const slicedFrame = runtime.frameInProgress?.() === true;
  const remainingSlice = activeVideo || slicedFrame ? 0 : Number.isFinite(timeSlice) ? Math.max(0, deadline - performance.now()) : undefined;
  await traceRenderSpan("classic-flush", () => runtime.flushClassic(remainingSlice, 0, true));
  const settleModules = runtime.settleModules;
  if (settleModules !== null && !activeVideo && !slicedFrame) {
    const budget = Math.min(settleMs, Math.max(0, deadline - performance.now()));
    if (budget > 0) await traceRenderSpan("module-settle", () => settleModules(budget));
  }
  if (hidden && !presentDomChanges && !playingBeforeFlush && page.pumpPaintPending &&
      page.pumpPaintDueAt === undefined && !page.media?.isPlaying()) return page;
  const now = performance.now();
  const last = page.lastPumpPaintAt ?? Number.NEGATIVE_INFINITY;
  const paintCompleted = (next: PageState, fields: Partial<PageState> = {}): PageState => {
    const finished = performance.now();
    return withFrameFields(next, { lastPumpPaintAt: finished, lastPumpPaintCostMs: finished - now, pumpYieldedForTasks: false, pumpLayoutBeforeTasks: false, ...fields });
  };
  const changed = runtime.mutations() !== before || presentDomChanges && runtime.mutations() !== page.layoutMutationCount;
  const mediaPlaying = page.media?.isPlaying() === true;
  const resourceStamp = imageResourceStamp(page.imageBytes, page.imageFetch);
  const fontPending = fontChanged();
  const scroll = runtime.scrollState?.();
  const scrolled = scroll !== undefined && scroll.revision !== (page.scrollRevision ?? 0);
  const stylesheetChanged = runtime.linkedStylesheets?.revision() !== page.stylesheetRevision;
  const styleEffectChanged = runtime.navigationDocument.styleEffectRevision !== (page.styleEffectRevision ?? 0);
  const styleEffectDelta = runtime.navigationDocument.styleEffectRevision - (page.styleEffectRevision ?? 0);
  const visualRevision = runtime.visualRevision?.();
  const visualChanged = visualRevision !== page.visualRevision;
  const canvasChanged = runtime.canvasRevision?.() !== page.canvasRevision;
  const onlyEffectVisualChange = visualRevision !== undefined && page.visualRevision !== undefined
    ? visualRevision - page.visualRevision === styleEffectDelta : !visualChanged;
  const selectionChanged = page.paintedTextSelection !== page.dom.textSelection;
  const documentChanged = page.pumpPaintPending === true || changed || scrolled || stylesheetChanged || styleEffectChanged || fontPending ||
    page.pumpResourceStamp !== resourceStamp || visualChanged;
  if ((hidden || (page.nativePixels ?? page.softwarePixels)?.background) && !presentDomChanges && !playingBeforeFlush && !mediaPlaying) {
    const deferred = documentChanged || canvasChanged || selectionChanged || mediaChanged() || imageDue(now);
    return deferred && (!page.pumpPaintPending || page.pumpPaintDueAt !== undefined)
      ? withFrameFields(page, { pumpPaintPending: true, pumpPaintDueAt: undefined }) : page;
  }
  if (slicedFrame && !presentDomChanges && !scrolled && !selectionChanged && !mediaPlaying && !mediaChanged() &&
      !imageDue(now) && !fontPending && !stylesheetChanged && !page.childImagesChanged) {
    return documentChanged && !page.pumpPaintPending ? withFrameFields(page, { pumpPaintPending: true }) : page;
  }
  if (canvasChanged && !documentChanged && !selectionChanged && !mediaPlaying && !mediaChanged() && page.paintStyleOf &&
      runtime.mutations() === page.layoutMutationCount && !page.frameImages?.size) {
    const next = await fastScrollPaint(page, page.viewport, page.scrollY, { mediaFrame: true });
    return paintCompleted(next);
  }
  const pending = selectionChanged || documentChanged || canvasChanged;
  const paintOnlyEffects = styleEffectDelta > 0 && runtime.mutations() - before === styleEffectDelta &&
    runtime.navigationDocument.layoutStyleEffectRevision === (page.layoutStyleEffectRevision ?? 0) &&
    !scrolled && !stylesheetChanged && !fontPending && onlyEffectVisualChange && !selectionChanged && page.pumpResourceStamp === resourceStamp;
  const effectStyleNodes = paintOnlyEffects ? paintEffectSubtree(page) : undefined;
  const paintEffectFrame = async (nodes: ReadonlySet<NodeId>): Promise<PageState> => {
    const next = await traceRenderSpan("animation-fast-paint", () =>
      fastScrollPaint(page, page.viewport, page.scrollY, { effectStyleNodes: nodes, mediaFrame: mediaPlaying }));
    return paintCompleted(next, { pumpPaintPending: false });
  };
  if (!mediaPlaying && effectStyleNodes !== undefined) return paintEffectFrame(effectStyleNodes);
  if (!mediaPlaying && selectionChanged && !documentChanged) {
    const next = await fastScrollPaint(page, page.viewport, page.scrollY, { selectionOnly: true });
    return paintCompleted(next);
  }
  const fullCost = page.lastFullPumpPaintCostMs ?? 0;
  const sinceFullPaint = now - (page.lastFullPumpPaintAt ?? Number.NEGATIVE_INFINITY);
  const overdue = runtime.ordinaryTaskDelay?.() ?? 0;
  const congested = overdue >= 500 && fullCost > ACTIVE_REPAINT_MS;
  const pressure = Math.min(1, Math.max(0, overdue - 16) / 240);
  const activeInterval = congested ? Math.min(1200, fullCost * 2)
    : !mediaPlaying && page.lastFullPumpPaintCostMs !== undefined
      ? Math.min(750, Math.max(1000 / 60 * (1 + pressure) - fullCost, fullCost * (1 + pressure)))
      : Math.min(750, Math.max(ACTIVE_REPAINT_MS, fullCost));
  const paintDueAt = Math.min((page.lastFullPumpPaintAt ?? last) + activeInterval,
    page.pumpPaintPending ? page.pumpPaintDueAt ?? Infinity : Infinity);
  const deferPaint = (): PageState => page.pumpPaintPending && page.pumpPaintDueAt === paintDueAt
    ? page : withFrameFields(page, { pumpPaintPending: true, pumpPaintDueAt: paintDueAt });
  if (congested && !mediaPlaying && !mediaChanged() && !scrolled && !presentDomChanges && !selectionChanged &&
      !fontPending && !stylesheetChanged && pending && now < paintDueAt) return deferPaint();
  const backgroundPaintDeferred = pending && !presentDomChanges && !scrolled && !selectionChanged &&
    !stylesheetChanged && !styleEffectChanged && !fontPending && now < paintDueAt;
  if (!mediaPlaying && !mediaChanged() && imageDue(now) && (!pending || backgroundPaintDeferred)) {
    const next = await fastScrollPaint(page, page.viewport, page.scrollY, { mediaFrame: true });
    return paintCompleted(next, { pumpPaintPending: pending, pumpPaintDueAt: pending ? paintDueAt : undefined });
  }
  if (mediaPlaying) {
    void page.media?.materializePlaying().catch(() => undefined);
    const primed = await page.media?.primeVideoFrame();
    const firstVideo = primed || mediaChanged() && page.media?.hasUnpresentedVideo();
    if (!splitVideo && !pending && !mediaChanged() && !imageDue(now) && !page.childImagesChanged &&
        !page.needsSurfacePolling && page.media && !presentDomChanges && playingBeforeFlush) {
      return withFrameFields(page, { frame: withFrameFields(page.frame, { audio: page.media.audioPlayback() }) });
    }
    if (splitVideo && page.media?.videoSuspended && !presentDomChanges && !page.frameImages?.size) {
      return withFrameFields(page, { pumpPaintPending: true,
        frame: withFrameFields(page.frame, { audio: page.media.audioPlayback() }) });
    }
    const paintCost = Math.max(fullCost, page.lastPumpPaintCostMs ?? 0);
    const lead = Math.max(2500, Math.min(6000, 2 * paintCost + Math.min(2000, now - drainStarted) + 1000));
    const lowBuffer = page.media?.needsVideoData(lead) === true;
    const waitingForSegment = lowBuffer && overdue >= 1000 && page.media?.waitingForSegment() === true;
    const preservePlayback = lowBuffer && paintCost > 150 && !presentDomChanges &&
      !scrolled && !stylesheetChanged && !fontPending && !selectionChanged && !page.childImagesChanged;
    const layoutInterval = preservePlayback ? Math.max(waitingForSegment ? 3000 : 1500,
      Math.min(4500, paintCost * 3 + Math.min(1000, now - drainStarted)))
      : Math.max(MEDIA_LAYOUT_INTERVAL_MS, Math.min(2400, paintCost * 2));
    const deferEffects = fullCost > 100 && effectStyleNodes === undefined &&
      runtime.navigationDocument.layoutStyleEffectRevision === (page.layoutStyleEffectRevision ?? 0);
    const deferLayout = !pending || (!presentDomChanges && !scrolled && (!styleEffectChanged || deferEffects) && !stylesheetChanged &&
      !selectionChanged && sinceFullPaint < layoutInterval);
    if (preservePlayback && deferLayout && !firstVideo && !mediaChanged() && !canvasChanged && !imageDue(now) && page.media) {
      return withFrameFields(page, { pumpPaintPending: pending,
        frame: withFrameFields(page.frame, { audio: page.media.audioPlayback() }) });
    }
    if (splitVideo && deferLayout && page.videoScene !== undefined && !fontPending && !scrolled &&
        !stylesheetChanged && !imageDue(now) &&
        page.media?.textTracks.revision === page.mediaTextRevision) {
      const presentation = page.media.videoPresentation()?.playback;
      if (presentation?.track.key === page.videoScene.track &&
          page.media.canReuseVideoScene(presentation.track.key, page.decodedImages) &&
          !canvasChanged && runtime.canvasRevision !== undefined) {
        return withFrameFields(page, {
          pumpPaintPending: pending,
          frame: withFrameFields(page.frame, { audio: page.media.audioPlayback() }),
        });
      }
    }
    const inputOrResourceChanged = presentDomChanges || canvasChanged || scrolled || selectionChanged || fontPending ||
      page.media?.textTracks.revision !== page.mediaTextRevision;
    const interactive = inputOrResourceChanged || styleEffectChanged && !deferEffects;
    const taskBudget = Math.min(1200, Math.max(240, paintCost * 1.5));
    const shouldYield = (overdue >= 100 || lowBuffer) && paintCost > 50 &&
      (page.pumpYieldedForTasks !== true || overdue >= 1000 || lowBuffer) && now - last < taskBudget;
    const independentVideo = splitVideo && page.videoScene !== undefined;
    const unchangedVideo = (lowBuffer || page.videoScene !== undefined) && !mediaChanged() && !imageDue(now) && !stylesheetChanged;
    if (!firstVideo && !inputOrResourceChanged && shouldYield && sinceFullPaint < layoutInterval + taskBudget &&
        (independentVideo || unchangedVideo)) {
      return withFrameFields(page, { pumpPaintPending: pending, pumpYieldedForTasks: true,
        frame: withFrameFields(page.frame, { audio: page.media?.audioPlayback() ?? [] }) });
    }
    const interval = splitVideo && !interactive ? Math.max(MEDIA_REPAINT_MS, Math.min(240, (page.lastPumpPaintCostMs ?? 0) / 2)) : MEDIA_REPAINT_MS;
    if (!firstVideo && !interactive && now - last < interval) {
      return pending ? withFrameFields(page, { pumpPaintPending: true }) : page;
    }
    if (!firstVideo && effectStyleNodes !== undefined) return paintEffectFrame(effectStyleNodes);
    const lateFrame = activeVideo && now - drainStarted > Math.max(120, 500 - fullCost) &&
      !presentDomChanges && !scrolled && !selectionChanged && !page.childImagesChanged && !stylesheetChanged;
    const splitLayout = !deferLayout && !independentVideo && !hidden &&
      !page.pumpLayoutBeforeTasks && page.mediaFrameRevision !== page.media?.frameRevision &&
      (lateFrame || !inputOrResourceChanged && !stylesheetChanged && !page.childImagesChanged &&
        now - drainStarted >= 120 && (!styleEffectChanged || deferEffects));
    if (!fontPending && page.paintStyleOf !== undefined && page.media !== undefined && (deferLayout || splitLayout)) {
      const next = await traceRenderSpan("media-fast-paint", () =>
        fastScrollPaint(page, page.viewport, scroll?.y ?? page.scrollY, { mediaFrame: true }));
      return paintCompleted(next, { pumpPaintPending: pending, pumpLayoutBeforeTasks: splitLayout });
    }
  } else if (changed && !mediaChanged()) {
    if (backgroundPaintDeferred && !imageDue(now) && !page.childImagesChanged) return deferPaint();
    const spent = now - drainStarted;
    if (spent >= 4 && spent + recentLayout >= 16 && recentLayout >= 8 && !presentDomChanges && !scrolled && !selectionChanged &&
        !stylesheetChanged && !fontPending && !imageDue(now) && !page.childImagesChanged) {
      return withFrameFields(page, { pumpPaintPending: true, pumpLayoutBeforeTasks: true, pumpPaintDueAt: now });
    }
  } else if (!pending && !mediaChanged() &&
    (page.needsSurfacePolling !== true || now - last < SURFACE_POLL_MS)) {
    return page;
  }
  return finishLayout(mediaPlaying);
}

const SURFACE_POLL_MS = 500;
/** Minimum spacing between repaints while the page is still mutating. */
const ACTIVE_REPAINT_MS = 120;
/** Video playback frame cadence (~25 fps). */
const MEDIA_REPAINT_MS = 1000 / 30;
const MEDIA_LAYOUT_INTERVAL_MS = 750;

/** Pump up to `count` frames, stopping early when guest work stops mutating the DOM. */
export async function pumpFrames(
  page: PageState,
  count: number,
  options: { readonly settleMs?: number; readonly idleStop?: boolean; readonly presentDomChanges?: boolean; readonly splitVideo?: boolean; readonly hidden?: boolean } = {},
): Promise<{ page: PageState; frames: number; mutations: number }> {
  const settleMs = options.settleMs ?? 200;
  const startMutations = page.runtime?.mutations() ?? 0;
  let current = page;
  let frames = 0;
  for (let i = 0; i < count; i += 1) {
    const before = current.runtime?.mutations() ?? 0;
    const next = await pumpFrame(current, settleMs, options.presentDomChanges, options.splitVideo, options.hidden);
    frames += 1;
    current = next;
    if (options.idleStop === true && !current.runtime?.frameInProgress?.() && (current.runtime?.mutations() ?? 0) === before) break;
  }
  return {
    page: current,
    frames,
    mutations: (current.runtime?.mutations() ?? 0) - startMutations,
  };
}

export interface EditableHit {
  readonly nodeId: string;
  readonly tag: string;
  readonly value: string;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly multiline: boolean;
  readonly password: boolean;
  readonly choices: readonly SelectChoice[] | null;
  /** Specified directionality (`auto` ⇒ per-paragraph first-strong). */
  readonly dir: string;
  readonly caret?: number;
}

/**
 * The directionality the editor overlay must reproduce. HTML's `dir=auto` on a
 * form control resolves from the control's VALUE (unlike a normal element,
 * whose content supplies the first strong character); `auto` is therefore
 * passed through so the overlay's native `dir=auto` + `unicode-bidi:plaintext`
 * computes it per paragraph. An explicit `ltr`/`rtl` on the control or an
 * ancestor is inherited.
 */
export function editableDirectionOf(dom: DomTree, node: NodeId): "auto" | "ltr" | "rtl" {
  let current = dom.nodes.get(node);
  let first = true;
  while (current !== undefined) {
    const dir = current.attrs?.get("dir")?.toLowerCase();
    if (dir === "auto" && first) return "auto";
    if (dir === "ltr" || dir === "rtl") return dir;
    current = current.parent === null ? undefined : dom.nodes.get(current.parent);
    first = false;
  }
  return "ltr";
}

/**
 * RFC 0038: fingerprint of the layout-global inputs — viewport box, scroll
 * offset, dpr. Any drift between renders invalidates every cached boundary
 * (fixed pinning, sticky clamping, %-sizes all read these).
 */
function layoutInputKey(viewport: EngineViewport, scrollY: number, scrollX = 0): string {
  const key = [
    viewport.width,
    viewport.height,
    scrollY,
    Number(viewport.devicePixelRatio ?? 1) || 1,
  ].join(",");
  return scrollX === 0 ? key : `${key},${scrollX}`;
}

function titleOf(dom: DomTree): string {
  for (const node of dom.nodes.values()) {
    if (node.kind === "element" && node.tag === "title") {
      const texts: string[] = [];
      for (const childId of node.children) {
        const child = dom.nodes.get(childId);
        if (child?.kind === "text" && child.text !== undefined) {
          texts.push(child.text);
        }
      }
      const title = texts.join("").trim();
      if (title !== "") return title;
    }
  }
  return "browser-engine-shia";
}

function commandVisibleInViewport(
  cmd: DisplayList["commands"][number],
  maxY: number,
  maxX: number,
): boolean {
  switch (cmd.op) {
    case "push-clip":
      return true;
    case "rect":
    case "border":
    case "image": {
      const x = Number(cmd.rect.x);
      const y = Number(cmd.rect.y);
      const w = Number(cmd.rect.width);
      const h = Number(cmd.rect.height);
      if (!(w > 0) || !(h > 0)) return false;
      if (y >= maxY || y + h <= 0) return false;
      if (x >= maxX || x + w <= 0) return false;
      return true;
    }
    case "text": {
      const y = Number(cmd.at.y);
      const x = Number(cmd.at.x);
      if (y >= maxY + 64 || y + 64 <= 0) return false;
      if (x >= maxX + 64) return false;
      return true;
    }
    case "line": {
      const y0 = Number(cmd.from.y);
      const y1 = Number(cmd.to.y);
      const x0 = Number(cmd.from.x);
      const x1 = Number(cmd.to.x);
      if (Math.min(y0, y1) >= maxY || Math.max(y0, y1) <= 0) return false;
      if (Math.min(x0, x1) >= maxX) return false;
      return true;
    }
    case "tile": {
      const x = Number(cmd.area.x);
      const y = Number(cmd.area.y);
      const w = Number(cmd.area.width);
      const h = Number(cmd.area.height);
      if (!(w > 0) || !(h > 0)) return false;
      return !(y >= maxY || y + h <= 0 || x >= maxX || x + w <= 0);
    }
    case "pop-clip":
    case "push-layer":
    case "pop-layer":
      return true;
    default:
      return true;
  }
}

function clipDisplayListToViewport(
  list: DisplayList,
  maxHeight: number,
  maxWidth: number,
): DisplayList {
  let layers: boolean[] | undefined;
  let transformedDepth = 0;
  let kept: PaintCmd[] | undefined;
  for (let i = 0; i < list.commands.length; i++) {
    const cmd = list.commands[i]!;
    if (cmd.op === "push-layer") {
      const [a, b, c, d, e, f] = cmd.transform;
      const transformed = a !== 1 || b !== 0 || c !== 0 || d !== 1 || e !== 0 || f !== 0;
      (layers ??= []).push(transformed);
      if (transformed) transformedDepth++;
    } else if (cmd.op === "pop-layer") {
      if (layers?.pop()) transformedDepth--;
    } else if (!transformedDepth && !commandVisibleInViewport(cmd, maxHeight, maxWidth)) {
      kept ??= list.commands.slice(0, i);
      continue;
    }
    kept?.push(cmd);
  }
  return kept ? { commands: kept } as unknown as DisplayList : list;
}

const scrollScenes = new WeakMap<object, Map<number, WeakRef<DisplayList>>>();
const initialScenes = new WeakMap<FragmentTree, {
  list: WeakRef<DisplayList>;
  index: object | undefined;
  range: ReturnType<typeof viewportScrollRange>;
}>();

const backgroundSources = new WeakMap<DecodedImage, WeakRef<Uint8Array>>();

async function renderDom(
  dom: DomTree,
  pageUrl: string,
  viewport: EngineViewport,
  documentFonts: DocumentFonts,
  load?: ReturnType<typeof cacheLoader>,
  focus: EditFocus | null = null,
  imageFetch?: (src: string) => Promise<Uint8Array | undefined>,
  scrollYInput = 0,
  frameImages?: ReadonlyMap<NodeId, DecodedImage>,
  csp?: import("@browser-engine/cli").CspContext | null,
  /** RFC 0028: `@font-face` fetches are cors-mode+anonymous by spec — a
   *  dedicated channel; falls back to the generic image fetch. */
  fontFetch?: (src: string) => Promise<Uint8Array | undefined>,
  /** RFC 0033: canvas plumbing — bitmaps merge into paint's image map and
   *  the freshest `decodedImages` publish to `imageBox` each render so
   *  drawImage(imgEl) sees the same images the paint pass used. */
  canvases?: PageState["canvases"] | null,
  /** RFC 0035: media engine — `prime()` fetches/probes in this resource
   *  pass; `frames()` merges the current video frames into paint's map. */
  media?: import("@browser-engine/cli").MediaEngine | null,
  /** RFC 0038: live damage store for incremental layout — when present, the
   *  layout pass replays undamaged formatting-context boundaries. */
  incremental?: import("@browser-engine/cli").LayoutDamageStore,
  /** Document time for animated images. `0` paints the first frame. */
  mediaTimeMs = 0,
  /** RFC 0038 style memo from the previous render. */
  styleMemo?: StyleMemo,
  previousResources?: {
    readonly page: PageState;
    readonly deferResourceWait: boolean;
    readonly deferImageReplacement: boolean;
  },
  layoutStyles?: PageRuntime["layoutStyles"],
  scroll?: { readonly x: number; readonly revision?: number; readonly elements?: FragmentTree["scrollOffsets"] },
  anchorTarget: FragmentTarget = null,
  nativeSurface = false,
  styleEffectResolver?: PageRuntime["styleEffectResolver"],
  waitForEagerImages = false,
  animationEpochs?: WeakMap<object, number>,
  compactInitial = false,
  segment?: { version: () => number; signal?: AbortSignal | undefined; share?: boolean; owner?: { readonly geometryEpoch: number } },
): Promise<{
  fragmentTree: FragmentTree;
  layoutCostMs: number;
  documentFonts: DocumentFonts;
  mediaTextRevision?: number;
  mediaFrameRevision?: number;
  displayList: DisplayList;
  width: number;
  height: number;
  pixels: FramePixels;
  nativeSurface: boolean;
  contentHeight: number;
  contentWidth: number;
  scrollX: number;
  scrollY: number;
  scrollRevision: number;
  minScrollX: number;
  minScrollY: number;
  scrollRange: ReturnType<typeof viewportScrollRange>;
  decodedImages: Map<NodeId, DecodedImage>;
  imageAnimationEpochs: WeakMap<object, number>;
  imageRequestKeys: ReadonlyMap<NodeId, string>;
  imageFailureKeys: ReadonlyMap<NodeId, string>;
  needsSurfacePolling: boolean;
  bgImages: Map<string, DecodedImage>;
  audio: AudioPlayback[];
  videoScene?: VideoScene;
  /** RFC 0037: computed-style resolver — the AX tree reads display/visibility. */
  styleOf: ReturnType<typeof createComputedStyleResolver>;
  /** RFC 0038 style memo for the next render. */
  styleMemo?: StyleMemo;
}> {
  let t = performance.now();
  let phaseCpu = renderTracing ? process.threadCpuUsage?.() : undefined;
  const phase = (label: string): void => {
    t = mark(label, t, phaseCpu);
    if (renderTracing) phaseCpu = process.threadCpuUsage?.();
  };
  const viewportBox = { width: viewport.width, height: viewport.height };
  const height = viewport.height;
  const widthLimit = viewport.width;
  const dpr = Math.max(1, Math.min(3, Number(viewport.devicePixelRatio ?? 1) || 1));
  const scrollY = clampScrollOffset(scrollYInput, -Infinity, Infinity);
  const scrollX = clampScrollOffset(scroll?.x ?? 0, -Infinity, Infinity);
  const scrollLayout = {
    scrollX, scrollY, previousScrollY: previousResources?.page.scrollY ?? scrollY,
    ...(scroll?.elements !== undefined ? { scrollOffsets: scroll.elements } : {}),
  };
  const maxVisibleImages = 220;
  const resourceBase = documentBaseUrl(dom, pageUrl);
  // RFC 0027: `style-src-elem` gates `<style>`/`<link>` at collection.
  const mediaEnv = mediaEnvironmentFor(viewport);
  const sharedStyles = layoutStyles?.(mediaEnv, scrollY);
  const sheets = sharedStyles?.sheets ?? documentStylesheets(dom, load, mediaEnv, csp ?? null);
  phase("sheets");
  const fonts = prepareWebFonts(sheets, pipelineFontRegistry, resourceBase, documentFonts.scope, {
    displayTimeline: documentFonts.live,
    ...(load !== undefined ? { load } : {}),
    ...(fontFetch !== undefined
      ? { fetchBytes: fontFetch }
      : imageFetch !== undefined
        ? { fetchBytes: imageFetch }
        : {}),
    ...(csp !== undefined ? { csp } : {}),
  });
  phase("webfonts");
  const origins = sheets.map((_, i) => (i === 0 ? ("ua" as const) : ("author" as const)));
  // RFC 0027: `style-src-attr`/`style-src` without 'unsafe-inline' suppresses
  // `style=` declarations at cascade time (attribute kept, declarations win
  // nothing).
  const styleGate =
    csp !== null && csp !== undefined
      ? {
          inlineStyleAllowed: (node: DomNode) =>
            csp.checkInline(
              "style",
              { text: node.attrs?.get("style") ?? "" },
              "attr",
            ).allowed,
        }
      : undefined;
  if (incremental !== undefined) {
    let structural = false;
    let attributes = false;
    const scan = (rules: readonly { selector?: readonly { text: string }[]; rules?: readonly unknown[] }[]): void => {
      for (const rule of rules) {
        for (const sel of rule.selector ?? []) {
          if (/:has\(|[+~]|:nth-(?:last-)?child\([^)]*\bof\b/i.test(sel.text)) {
            attributes = structural = true;
            return;
          }
          if (!structural && /:(?:first|last|only|nth|nth-last)-(?:child|of-type)\b|:empty\b/i.test(sel.text)) structural = true;
        }
        if (rule.rules !== undefined) scan(rule.rules as typeof rules);
        if (attributes) return;
      }
    };
    scan(sheets);
    incremental.siblingSelectors = structural;
    incremental.siblingAttributeSelectors = attributes;
  }
  // RFC 0038: cross-render style memo. A clean node's frozen ComputedStyle is
  // reusable; the damage oracle proves the node, its ancestors and (when
  // sibling selectors are absent) its siblings cannot restyle it.
  const memoKey = sharedStyles === undefined ? resourceBase + ":" + styleMemoKey(sheets, viewportBox) : undefined;
  let styleCache: Map<NodeId, ComputedStyle> | undefined;
  if (memoKey !== undefined && (
    incremental === undefined ||
    styleMemo === undefined ||
    styleMemo.key !== memoKey ||
    incremental.global ||
    (incremental.siblingSelectors && incremental.structural.size > 0) ||
    (incremental.siblingAttributeSelectors && incremental.content.size > 0)
  )) {
    styleCache = new Map();
  } else if (memoKey !== undefined && styleMemo !== undefined && incremental !== undefined) {
    styleCache = styleMemo.cache;
    for (const id of styleCache.keys()) {
      if (!dom.nodes.has(id) || !incremental.clean(id)) styleCache.delete(id);
    }
  }
  const rawStyleOf = sharedStyles?.compute ?? createComputedStyleResolver(
    dom,
    sheets,
    viewportBox,
    origins,
    undefined,
    {
      ...(csp?.allowsSandbox("allow-same-origin") === false ? {} : { documentUrl: pageUrl }),
      documentBaseUrl: resourceBase,
      styleEpoch: () => 0,
      ...browserFontPreferences,
      characterWidthRatio: characterWidthRatioFor(documentFonts.scope),
      normalLineHeight: normalLineHeightFor(documentFonts.scope),
      ...styleGate,
      ...(viewport.prefersColorScheme !== undefined
        ? { prefersColorScheme: viewport.prefersColorScheme }
        : {}),
    },
    styleCache,
  );
  const styleOf = sharedStyles === undefined ? styleEffectResolver?.(rawStyleOf) ?? rawStyleOf : rawStyleOf;
  phase("styleResolver");
  let fontRevision = documentFonts.revision;
  let layoutCostMs = 0;
  const layoutPage = async (options: Parameters<typeof layout>[2]): Promise<FragmentTree> => {
    const settings = () => ({
      shaper: pipelineShaperFor(documentFonts.scope), viewportWidth: px(viewport.width), viewportHeight: px(viewport.height),
      viewportFirst: nativeSurface && documentFonts.live === true && !focus && !dom.control?.size &&
        !dom.textSelection?.size && !scroll?.elements?.size && anchorTarget === null && !dom.uiState?.focus && dom.uiState?.target === undefined,
      textRangeGeometry: documentFonts.live === true, deferGlyphs: true, ...scrollLayout, ...options,
    });
    if (segment && nativeSurface && documentFonts.live && dom.nodes.size >= 384 &&
        (!previousResources || previousResources.page.layoutCostMs === undefined || previousResources.page.layoutCostMs >= 8)) {
      const version = segment.version();
      const revision = fonts.revision();
      if (revision !== fontRevision) {
        styleCache?.clear();
        if (incremental) incremental.epoch++;
      }
      fontRevision = revision;
      const slices = layoutSegments(dom, styleOf, settings());
      let started = performance.now(), cost = 0;
      let valid = false;
      try {
        segment.signal?.throwIfAborted();
        for (;;) {
          const step = slices.next();
          const now = performance.now();
          if (step.done) {
            if (revision !== fonts.revision()) break;
            layoutCostMs = cost + now - started;
            valid = true;
            return step.value;
          }
          if (now - started < 7) continue;
          cost += now - started;
          await new Promise<void>(resolve => setImmediate(resolve));
          segment.signal?.throwIfAborted();
          if (segment.version() !== version || revision !== fonts.revision()) break;
          started = performance.now();
        }
      } finally {
        if (!valid) {
          styleCache?.clear();
          if (incremental) {
            incremental.epoch++;
            incremental.entries.clear();
            incremental.flow?.clear();
          }
        }
      }
    }
    const run = (): FragmentTree => {
      let fragmentTree: FragmentTree;
      do {
        const latest = fonts.revision();
        if (latest !== fontRevision) {
          styleCache?.clear();
          if (incremental !== undefined) incremental.epoch += 1;
        }
        fontRevision = latest;
        const started = performance.now();
        fragmentTree = layout(dom, styleOf, settings());
        layoutCostMs = performance.now() - started;
      } while (fontRevision !== fonts.revision());
      return fragmentTree;
    };
    return documentFonts.live ? run() : layoutWithWebFonts(fonts, run);
  };
  const previousFrame = previousResources?.page;
  const previousKeys = previousFrame?.imageRequestKeys;
  const previousBackgrounds = previousFrame?.bgImages;
  const previousScale = previousFrame?.viewport.devicePixelRatio ?? 1;
  const liveDocument = previousFrame?.runtime !== undefined;
  const deferImages = previousResources?.deferImageReplacement === true;
  const deferWait = previousResources?.deferResourceWait === true;
  const imageAnimationEpochs = previousFrame?.imageAnimationEpochs ?? animationEpochs ?? new WeakMap<object, number>();
  const previousImages = new Map<NodeId, DecodedImage>();
  const previousFailures = new Map<NodeId, string>();
  if (previousFrame?.imageRequestKeys !== undefined &&
      (previousFrame.viewport.devicePixelRatio ?? 1) === dpr) {
    for (const [id, requestKey] of previousFrame.imageRequestKeys) {
      const node = dom.nodes.get(id);
      const image = previousFrame.decodedImages?.get(id);
      if (isResourceImageElement(node) && image !== undefined &&
          (imageRequestKey(node, dom) === requestKey || imageSourceCandidates(node, false, dom).length > 0)) {
        previousImages.set(id, image);
      }
    }
  }
  for (const [id, requestKey] of previousFrame?.imageFailureKeys ?? []) {
    const node = dom.nodes.get(id);
    if (isResourceImageElement(node) && imageRequestKey(node, dom) === requestKey) previousFailures.set(id, requestKey);
  }
  const imageFailureKeys = new Map(previousFailures);
  const imageSizeOf = (images: ReadonlyMap<NodeId, DecodedImage>, id: NodeId): LayoutImage | undefined => {
    const loaded = images.get(id);
    if (loaded !== undefined) return loaded;
    if (imageFailureKeys.has(id)) return BROKEN_IMAGE;
    return canvases?.imageState?.(id);
  };
  const imageLayoutInputs = new Map<NodeId, LayoutImage | undefined>();
  const prepared = documentFonts.live && sharedStyles && previousFrame?.runtime && fonts.revision() === fontRevision
    ? previousFrame.runtime.navigationDocument.preparedLayout(mediaEnv, scrollX, scrollY, scroll?.elements, (id, state) => {
        if (imageLayoutChanged(state, imageSizeOf(previousImages, id))) return false;
        imageLayoutInputs.set(id, state);
        return true;
      }, [...previousImages.keys(), ...previousFailures.keys()]) : undefined;
  const flow = incremental?.flow;
  if (flow?.sequence && incremental) {
    if (prepared || incremental.global || incremental.structural.size || !documentFonts.live ||
        incremental.siblingAttributeSelectors && incremental.content.size) flow.clear();
    else for (const id of incremental.content) {
      flow.invalidate(dom, id);
      if (!flow.sequence) break;
    }
  }
  if (prepared && incremental) {
    if (incremental.global) incremental.entries.clear();
    else for (const id of incremental.entries.keys()) if (!incremental.clean(id)) incremental.entries.delete(id);
  }
  const firstLayout = () => layoutPage({
    clipMaxY: viewport.height + 80,
    imageOf: (id) => {
      const image = imageSizeOf(previousImages, id);
      imageLayoutInputs.set(id, image);
      return image;
    },
    ...(incremental !== undefined ? { incremental } : {}),
  });
  const share = !prepared && segment?.share && segment.owner && nativeSurface && documentFonts.live &&
    !scrollY && !scrollX && !scroll?.elements?.size && anchorTarget === null && !focus && !fonts.revision() &&
    !previousFrame && !csp?.policies.length && !sheets.some(s => s.fontFaces?.length) && shareableLayout(dom, pageUrl);
  if (renderTracing && share) phase("layout-share-eligible");
  const epoch = share ? segment.version() : 0;
  let reusedLayout = false;
  let fragmentTree = prepared ?? (share ? await sharedLayout(JSON.stringify([pageUrl, resourceBase, mediaEnv, dpr, dom.nodes.size]),
    dom, segment.owner!, () => !segment.signal?.aborted && segment.version() === epoch && !fonts.revision(), firstLayout,
    () => { reusedLayout = true; }) : await firstLayout());
  const html = dom.nodes.get(dom.root)?.children.find((id) => dom.nodes.get(id)?.tag === "html");
  phase(prepared ? "layout-reuse" : reusedLayout ? "layout-shared" : "layout+cascade");
  // RFC 0038: this render committed the accumulated damage — clear it so the
  // NEXT mutations mark fresh dirt. Consuming here (not in finishPage) keeps
  // the window tight against mutations landing between layout and paint.
  incremental?.consume();
  // Image-queue selection runs TWICE: once on the attribute-sized first layout,
  // and again after decode+relayout (decoded intrinsic sizes change paragraph
  // line counts, which moves floats' static positions — a lazy image excluded
  // on pass 1 can become visible on pass 2).
  let scrollRange = { minX: 0, maxX: 0, minY: 0, maxY: 0 };
  const anchorOffset = (): number => clampScrollOffset(
    fragmentScrollY(dom, fragmentTree, anchorTarget, height, styleOf) ?? scrollY,
    scrollRange.minY,
    scrollRange.maxY,
  );
  const selectImageQueue = (): {
    ids: Set<NodeId>;
    nearViewport: ReadonlySet<NodeId>;
    nearLazy: ReadonlySet<NodeId>;
    slots: Map<NodeId, number>;
    backgrounds: Map<import("@browser-engine/ir").FragmentId, number>;
    complete: boolean;
  } => {
  const backgrounds = new Map<import("@browser-engine/ir").FragmentId, number>();
  let visited = 0;
  const hasImages = mayHaveDocumentImages(dom);
  const candidates: { id: NodeId; y: number; x: number; w: number; h: number; area: number }[] = [];
  const imgSlot = new Map<NodeId, number>();
  const imgAttr = (id: NodeId, name: string): string => {
    const node = dom.nodes.get(id);
    return (node?.attrs?.get(name) ?? "").trim().toLowerCase();
  };
  const seenImg = new Set<NodeId>();
  scrollRange = viewportScrollRange(fragmentTree, styleOf, html === undefined ? null : styleOf(html), viewport,
    !hasImages ? undefined : (_id, frag, bounds, clip) => {
    const node = dom.nodes.get(frag.node);
    if (node?.kind !== "element" || node.tag !== "img" || seenImg.has(frag.node)) return;
    const slot = Number(frag.box.borderBox.width) || Number(node.attrs?.get("width")) || 0;
    if (slot > 0) imgSlot.set(frag.node, slot);
    seenImg.add(frag.node);
    const x = clip === undefined ? bounds.x : Math.max(bounds.x, clip.x);
    const y = clip === undefined ? bounds.y : Math.max(bounds.y, clip.y);
    const fullWidth = Math.max(1, bounds.width || slot);
    const fullHeight = Math.max(1, bounds.height || Number(node.attrs?.get("height")) || 0);
    const right = clip === undefined ? bounds.x + fullWidth : Math.min(bounds.x + fullWidth, clip.x + clip.width);
    const bottom = clip === undefined ? bounds.y + fullHeight : Math.min(bounds.y + fullHeight, clip.y + clip.height);
    const w = Math.max(0, right - x);
    const h = Math.max(0, bottom - y);
    candidates.push({ id: frag.node, x, y, w, h, area: fullWidth * fullHeight });
  }, (fragId, style, top) => {
    visited++;
    if ((style["backgroundImage"] ?? "none") !== "none" || (style["borderImage"] ?? "none") !== "none" ||
        (style["maskImage"] ?? style["mask"] ?? "none") !== "none") backgrounds.set(fragId, top);
  });
  if (!candidates.length) {
    const empty = new Set<NodeId>();
    return { ids: empty, nearViewport: empty, nearLazy: empty, slots: imgSlot, backgrounds, complete: visited === fragmentTree.fragments.size };
  }
  const imageViewportX = clampScrollOffset(scrollX, scrollRange.minX, scrollRange.maxX);
  const imageViewportY = anchorOffset();
  const rankedImgs: typeof candidates = [];
  const farImgs: typeof candidates = [];
  for (const item of candidates) {
    const { x, y, w, h } = item;
    if (w > 0 && h > 0 && y < imageViewportY + height + 520 && y + h > imageViewportY - 120 &&
        x < imageViewportX + widthLimit + 40 && x + w > imageViewportX - 40) {
      rankedImgs.push(item);
    } else {
      farImgs.push(item);
    }
  }
  // `loading=lazy` defers fetches until the image nears the viewport — images
  // outside the fetch window are dropped. Eager/absent images are still
  // requested (bounded by the overall budget below), matching spec default.
  // `fetchpriority` orders within each band: high first, low last.
  const prioRank = (id: NodeId): number => {
    const p = imgAttr(id, "fetchpriority");
    return p === "high" ? 0 : p === "low" ? 2 : 1;
  };
  const visibleEnough = rankedImgs.filter((item) => {
    const x0 = Math.max(imageViewportX, item.x);
    const y0 = Math.max(imageViewportY, item.y);
    const x1 = Math.min(imageViewportX + widthLimit, item.x + item.w);
    const y1 = Math.min(imageViewportY + height + 160, item.y + item.h);
    const vis = Math.max(0, x1 - x0) * Math.max(0, y1 - y0);
    if (vis <= 0) return false;
    const ratio = vis / Math.max(1, item.area);
    if (item.w >= 400 && item.h >= 200 && ratio < 0.35) return false;
    if (item.w >= 200 && item.h >= 100 && item.w <= 420 && ratio >= 0.08) return true;
    if (item.w >= 120 && item.h >= 60 && ratio >= 0.15) return true;
    if (item.w >= 20 && item.h >= 18 && ratio >= 0.4 && vis >= 400) return true;
    return ratio >= 0.12 || vis >= 4_000;
  });
  visibleEnough.sort(
    (a, b) => prioRank(a.id) - prioRank(b.id) || b.area - a.area || a.y - b.y || a.x - b.x,
  );
  const picked: typeof rankedImgs = [];
  const geoCount = new Map<string, number>();
  for (const item of visibleEnough) {
    const key = `${Math.round(item.x / 8)}:${Math.round(item.y / 8)}:${Math.round(item.w / 8)}:${Math.round(item.h / 8)}`;
    const n = geoCount.get(key) ?? 0;
    if (n >= 2) continue;
    geoCount.set(key, n + 1);
    picked.push(item);
    if (picked.length >= maxVisibleImages) break;
  }
  const visibleIds = new Set(picked.map((item) => item.id));
  const lazyDistance = 1250;
  const nearLazy = new Set(candidates.filter(({ id, x, y, w, h }) => imgAttr(id, "loading") === "lazy" && w > 0 && h > 0 &&
    y < imageViewportY + height + lazyDistance && y + h > imageViewportY - lazyDistance &&
    x < imageViewportX + widthLimit + lazyDistance && x + w > imageViewportX - lazyDistance).map(({ id }) => id));
  const eagerRemainder = [...rankedImgs, ...farImgs]
    .filter((item) => !visibleIds.has(item.id) && imgAttr(item.id, "loading") !== "lazy")
    .sort((a, b) => prioRank(a.id) - prioRank(b.id) || a.y - b.y);
  for (const item of eagerRemainder) {
    if (picked.length >= maxVisibleImages) break;
    picked.push(item);
  }
  return {
    ids: new Set<NodeId>(picked.map((item) => item.id)),
    nearViewport: new Set(rankedImgs.map((item) => item.id)),
    nearLazy,
    slots: imgSlot,
    backgrounds, complete: visited === fragmentTree.fragments.size,
  };
  };
  const sceneEntry = reusedLayout ? initialScenes.get(fragmentTree) : undefined;
  const sceneList = sceneEntry?.list.deref();
  const queue1 = sceneList && sceneEntry ? (() => {
    scrollRange = sceneEntry.range;
    const emptyIds = new Set<NodeId>();
    return { ids: emptyIds, nearViewport: emptyIds, nearLazy: emptyIds, slots: new Map<NodeId, number>(),
      backgrounds: new Map<import("@browser-engine/ir").FragmentId, number>(), complete: true };
  })() : selectImageQueue();
  if (renderTracing) phase("viewport-queue");
  let visibleImgIds = queue1.ids;
  const imgSlot = queue1.slots;
  let cssQueue = queue1;
  const queuedImageIds = new Set(visibleImgIds);
  const viewportChanged = previousFrame === undefined || previousFrame.viewport.width !== viewport.width ||
    (previousFrame.viewport.devicePixelRatio ?? 1) !== dpr;
  for (const id of queue1.nearLazy) {
    const state = canvases?.imageState?.(id);
    if (viewportChanged || state === undefined || state.partial === true) queuedImageIds.add(id);
  }
  for (const image of eagerDocumentImages(dom)) {
    if (queuedImageIds.has(image.id)) continue;
    const state = canvases?.imageState?.(image.id);
    if (viewportChanged || state === undefined || state.partial === true) queuedImageIds.add(image.id);
  }
  if (PROFILE) console.error(`[profile] visibleImgs=${visibleImgIds.size} frags=${fragmentTree.fragments.size}`);
  // RFC 0027: `img-src` — every image fetch (element, srcset, CSS url()) is a
  // subresource fetch gated by URL; a refused URL yields no bytes so the
  // element renders its broken/placeholder path like a network failure.
  const gateImg =
    csp !== null && csp !== undefined
      ? (src: string): string | null => {
          let abs = src;
          try {
            abs = new URL(src, resourceBase).href;
          } catch {
            /* keep raw */
          }
          const gated = csp.gateSubresourceUrl(abs);
          if (gated.blocked) return null;
          return csp.check("img", gated.url).allowed ? gated.url : null;
        }
      : null;
  const gatedImageFetch =
    imageFetch === undefined
      ? undefined
      : gateImg === null
        ? imageFetch
        : async (src: string): Promise<Uint8Array | undefined> => {
            const ok = gateImg(src);
            if (ok === null) return undefined;
            return imageFetch(ok);
          };
  const imageFetchContext = imageFetch === undefined ? undefined : imageFetchContexts.get(imageFetch);
  const activePreloads = imageFetchContext?.syncPreloads?.();
  const readImage = (url: string, settings?: ImageFetchSettings): Uint8Array | undefined =>
    settings?.cors === undefined ? load?.(url) : imageFetchContext?.bytes.get(imageFetchKey(url, settings));
  const loadImage: ImageLoader = (src, id) => {
    const absolute = resolveImageKey(src, resourceBase);
    const url = gateImg === null ? absolute : gateImg(absolute);
    const attrs = id === undefined ? undefined : dom.nodes.get(id)?.attrs;
    return url === null ? undefined : readImage(url, imageElementSettings(attrs));
  };
  const fetchInBackground = (url: string, context: ImageFetchContext, owner?: ImageRequestOwner): Uint8Array | DeferredImageBytes | undefined => {
    const cached = readImage(url, owner?.settings);
    if (cached !== undefined) return cached;
    const key = imageFetchKey(resolveImageKey(url, context.base), owner?.settings);
    if (context.failed.has(key)) return undefined;
    const request = context.acquire(url, owner);
    return { bytes: request.promise, signal: request.signal,
      ...(request.intrinsicSize === undefined ? {} : { intrinsicSize: request.intrinsicSize }) };
  };
  const fetchImage = gatedImageFetch === undefined ? undefined
    : (src: string, id: NodeId): Promise<Uint8Array | DeferredImageBytes | null | undefined> => {
        const absolute = resolveImageKey(src, resourceBase);
        const node = dom.nodes.get(id);
        const owner = node === undefined ? undefined : { id, key: imageRequestKey(node, dom), settings: imageElementSettings(node.attrs) };
        const replaced = deferImages && node !== undefined && previousImages.has(id) &&
          previousKeys?.get(id) !== owner?.key;
        if (imageFetchContext === undefined) return gatedImageFetch(absolute);
        const url = gateImg === null ? absolute : gateImg(absolute);
        if (url === null) return Promise.resolve(undefined);
        const outsideViewport = nativeSurface && !queue1.nearViewport.has(id) &&
          canvases?.observeImageRequest !== undefined;
        if (replaced || outsideViewport || deferWait ||
            liveDocument && imageFetchContext.hasPendingPreload(url, owner?.settings)) {
          return Promise.resolve(fetchInBackground(url, imageFetchContext, owner));
        }
        const request = imageFetchContext.acquire(url, owner);
        const full = request.promise.then(bytes => request.signal.aborted ? null : bytes);
        if (waitForEagerImages || canvases?.observeImageRequest === undefined || request.intrinsicSize === undefined) return full;
        const deferred = { bytes: request.promise, signal: request.signal, intrinsicSize: request.intrinsicSize };
        const partial = request.intrinsicSize.then<Uint8Array | DeferredImageBytes | null | undefined>(size =>
          size === undefined ? full : deferred);
        return Promise.race([full, partial]);
      };
  // RFC 0035: media elements load in the same resource pass — probe +
  // frame materialization runs parallel with image collection.
  const mediaPrime = !deferWait ? media?.prime() : undefined;
  if (deferWait && media) media.primeInBackground();
  const imageRequestKeys = new Map<NodeId, string>();
  const pendingImages = new Set<NodeId>();
  const notePendingImage = (id: NodeId): void => { pendingImages.add(id); };
  const imageResourceObservers = {
    ...(canvases?.observeImageRequest === undefined ? {} : { onDeferred: canvases.observeImageRequest }),
    ...(imageFetchContext === undefined ? {} : { originClean: (bytes: Uint8Array) => imageFetchContext.scope.originClean.get(bytes) }),
  };
  const recordImage = (id: NodeId, image: import("@browser-engine/cli").LoadedImage): void => {
    imageFailureKeys.delete(id);
    imageRequestKeys.set(id, image.requestKey);
    canvases?.publishImage?.(id, image);
  };
  const recordImageFailure = (id: NodeId, image: import("@browser-engine/cli").ImageLoadFailure): void => {
    imageFailureKeys.set(id, image.requestKey);
    canvases?.publishImageFailure?.(id, image);
  };
  const reconcileImages = (images: Map<NodeId, DecodedImage>): void => {
    for (const id of images.keys()) {
      const node = dom.nodes.get(id);
      if (isResourceImageElement(node) && imageRequestKeys.get(id) === imageRequestKey(node, dom)) continue;
      images.delete(id);
      imageRequestKeys.delete(id);
    }
    for (const id of pendingImages) {
      const retained = previousImages.get(id);
      const key = previousKeys?.get(id);
      if (retained === undefined || key === undefined || images.has(id)) continue;
      images.set(id, retained);
      imageRequestKeys.set(id, key);
    }
  };
  const images = !queuedImageIds.size ? new Map<NodeId, DecodedImage>() : await collectImagesAsync(dom, loadImage, {
    concurrency: 32,
    onlyNodes: queuedImageIds,
    timeoutMs: 4500,
    ...(fetchImage !== undefined ? { fetchFn: fetchImage } : {}),
    onDecoded: recordImage,
    onPending: notePendingImage,
    ...imageResourceObservers,
    onFailed: recordImageFailure,
    sourceContext: (node) => ({
      dpr,
      viewportWidth: viewport.width,
      ...(imgSlot.has(node.id) ? { slotWidth: imgSlot.get(node.id)! } : {}),
    }),
  });
  if (renderTracing) phase("image-requests");
  await mediaPrime;
  reconcileImages(images);
  phase("images");
  if (PROFILE) console.error(`[profile] decodedImgs=${images.size}`);
  // Decode→relayout convergence: decoded intrinsic sizes change line counts,
  // which moves floats; re-select the queue on the settled geometry and fetch
  // lazy images that only now fall inside the viewport window.
  const affectedImages = new Set([...pendingImages, ...images.keys(), ...previousImages.keys(),
    ...imageFailureKeys.keys(), ...previousFailures.keys()]);
  const changedIntrinsicSizes = [...affectedImages].some((id) => {
    if (imageLayoutInputs.has(id)) return imageLayoutChanged(imageLayoutInputs.get(id), imageSizeOf(images, id));
    if (pendingImages.has(id) && canvases?.imageState?.(id)?.partial === true) return true;
    const before = previousImages.get(id) ?? (previousFailures.has(id) ? BROKEN_IMAGE : undefined);
    const after = images.get(id) ?? (imageFailureKeys.has(id) ? BROKEN_IMAGE : undefined);
    return imageLayoutChanged(before, after);
  });
  if (changedIntrinsicSizes) {
    flow?.clear();
    fragmentTree = await traceRenderSpan("image-intrinsic-layout", () => layoutPage({
      clipMaxY: viewport.height + 80,
      imageOf: (id) => imageSizeOf(images, id),
    }));
    const queue2 = selectImageQueue();
    visibleImgIds = queue2.ids;
    cssQueue = queue2;
    const extraIds = [...new Set([...queue2.ids, ...queue2.nearLazy])].filter((id) => {
      if (images.has(id) || pendingImages.has(id)) return false;
      const state = canvases?.imageState?.(id);
      return queue2.ids.has(id) || viewportChanged || state === undefined || state.partial === true;
    });
    if (extraIds.length > 0) {
      for (const [id, w] of queue2.slots) imgSlot.set(id, w);
      const extra = await collectImagesAsync(dom, loadImage, {
        concurrency: 32,
        onlyNodes: new Set(extraIds),
        maxImages: maxVisibleImages,
        timeoutMs: 4500,
        ...(fetchImage !== undefined ? { fetchFn: fetchImage } : {}),
        onDecoded: recordImage,
        onPending: notePendingImage,
        ...imageResourceObservers,
        onFailed: recordImageFailure,
        sourceContext: (node) => ({
          dpr,
          viewportWidth: viewport.width,
          ...(imgSlot.has(node.id) ? { slotWidth: imgSlot.get(node.id)! } : {}),
        }),
      });
      for (const [id, img] of extra) images.set(id, img);
      reconcileImages(images);
      fragmentTree = await traceRenderSpan("image-intrinsic-layout", () => layoutPage({
        clipMaxY: viewport.height + 80,
        imageOf: (id) => imageSizeOf(images, id),
      }));
      cssQueue = selectImageQueue();
    }
  }
  phase("post-images");
  for (const id of images.keys()) {
    if (visibleImgIds.has(id)) continue;
    images.delete(id);
    imageRequestKeys.delete(id);
  }

  const bgDecoded = new Map<string, DecodedImage>();
  const cssSources = new Set<string>();
  const bgJobs = new Map<string, { absolute: string; url: string }>();
  const trackOffscreen = imageFetchContext?.hasCssRequests() === true ||
    imageFetchContext?.bytes instanceof DocumentImageCache && imageFetchContext.bytes.shouldTrim;
  const addBackgrounds = (sources: readonly string[], nearViewport: boolean): void => {
    for (const source of sources) {
      if (source === "" || bgJobs.has(source)) continue;
      const absolute = resolveImageKey(source, resourceBase);
      if (!nearViewport) {
        cssSources.add(csp?.upgrade(absolute) ?? absolute);
        continue;
      }
      const url = gateImg === null ? absolute : gateImg(absolute);
      if (url === null) continue;
      cssSources.add(url);
      bgJobs.set(source, { absolute, url });
    }
  };
  const canvasStyle = canvasBackground(styleOf, dom)?.style;
  if (typeof canvasStyle?.["backgroundImage"] === "string") {
    addBackgrounds(backgroundImageSources(canvasStyle["backgroundImage"], dpr), true);
  }
  const collectBackgrounds = (frag: Fragment, y: number): void => {
    const nearViewport = y <= scrollY + height + 400 && y + frag.box.borderBox.height >= scrollY - 100;
    if (nearViewport || trackOffscreen) addBackgrounds(cssImageSources(frag.paintStyle ?? styleOf(frag.node), dpr), nearViewport);
  };
  if (cssQueue.complete) {
    for (const [id, y] of cssQueue.backgrounds) collectBackgrounds(fragmentTree.fragments.get(id)!, y);
  } else {
    for (const [id, frag] of fragmentTree.fragments) collectBackgrounds(frag, cssQueue.backgrounds.get(id) ?? frag.box.borderBox.y);
  }
  const deferCssImageWait = liveDocument;
  const prepareBackground = async (src: string, absolute: string, url: string): Promise<void> => {
    const previous = previousBackgrounds?.get(absolute);
    const dataUrl = url.startsWith("data:");
    const available = dataUrl ? undefined : load?.(url);
    if (previous !== undefined && (previous.format !== "svg" || previousScale === dpr) &&
        (dataUrl || available === undefined || backgroundSources.get(previous)?.deref() === available)) {
      bgDecoded.set(src, previous);
      bgDecoded.set(absolute, previous);
      return;
    }
    let bytes = dataUrl ? decodeDataUrl(url) : available;
    if (bytes === undefined && !dataUrl) {
      if (imageFetchContext === undefined) {
        bytes = await imageFetch?.(url);
      } else if (!imageFetchContext.cssFailures.has(url)) {
        const request = imageFetchContext.acquire(url, "css");
        if (!deferCssImageWait) bytes = await request.promise;
      }
    }
    if (bytes === undefined) return;
    const decoded = await warmDecodeImageBytes(bytes, dpr);
    if (decoded !== undefined) {
      if (!dataUrl) backgroundSources.set(decoded, new WeakRef(bytes));
      bgDecoded.set(src, decoded);
      bgDecoded.set(absolute, decoded);
    }
  };
  if (bgJobs.size) {
    const bgQueue = bgJobs.entries();
    await Promise.all(Array.from({ length: Math.min(32, bgJobs.size) }, async () => {
      for (const [src, { absolute, url }] of bgQueue) {
        await prepareBackground(src, absolute, url).catch(() => undefined);
      }
    }));
  }
  imageFetchContext?.releaseSuperseded(dom, cssSources, activePreloads);
  if (imageFetchContext?.bytes instanceof DocumentImageCache && imageFetchContext.bytes.shouldTrim) {
    trimDocumentImages(imageFetchContext.bytes, dom, resourceBase, viewport, csp, cssSources, imageFetchContext);
  }
  const bgDataCache = new Map<string, import("@browser-engine/ir").DecodedImage | undefined>();
  const imageBySrc = (src: string) => {
    const hit = bgDecoded.get(src);
    if (hit !== undefined) return hit;
    if (!src.startsWith("data:") || (gateImg !== null && gateImg(src) === null)) return undefined;
    if (bgDataCache.has(src)) return bgDataCache.get(src);
    const bytes = decodeDataUrl(src);
    const decoded = bytes === undefined ? undefined : tryDecode(bytes);
    bgDataCache.set(src, decoded);
    if (decoded !== undefined) bgDecoded.set(src, decoded);
    return decoded;
  };
  if (fontRevision !== fonts.revision()) {
    fragmentTree = await layoutPage({ clipMaxY: viewport.height + 80, imageOf: (id) => imageSizeOf(images, id) });
    selectImageQueue();
  }
  const minScrollX = Math.ceil(scrollRange.minX);
  const maxScrollX = Math.round(scrollRange.maxX);
  const minScrollY = Math.ceil(scrollRange.minY);
  const maxScrollY = Math.round(scrollRange.maxY);
  const contentHeight = height + maxScrollY - minScrollY;
  const scrollYClamped = anchorOffset();
  const scrollXClamped = clampScrollOffset(scrollX, minScrollX, maxScrollX);
  if (scrollX !== scrollXClamped || scrollY !== scrollYClamped) {
    fragmentTree = await layoutPage({
      scrollX: scrollXClamped,
      scrollY: scrollYClamped,
      imageOf: (id) => imageSizeOf(images, id),
    });
  }
  // RFC 0013: iframe elements composite their child context's rendered frame
  // bitmap through the same imageOf channel <img> uses.
  if (frameImages !== undefined) {
    for (const [node, img] of frameImages) {
      if (img !== undefined) images.set(node, img);
    }
  }
  // RFC 0033: `<canvas>` elements paint their Skia-rasterized bitmap through
  // the same channel — rasterized lazily at this exact point each render.
  if (canvases !== null && canvases !== undefined) {
    for (const [node, img] of canvases.bitmaps()) {
      if (img !== undefined) images.set(node, img);
    }
    // …and publish the decoded-image map for drawImage(imgEl) resolution.
    canvases.imageBox.current = images;
  }
  // RFC 0035: a <video>'s current frame is just another DecodedImage —
  // poster or the decoded frame at currentTime, through the same channel.
  await collectSvgIcons(dom, fragmentTree, styleOf, { width: widthLimit, height, scrollX: scrollXClamped, scrollY: scrollYClamped, dpr }, images, (src, id) => {
    const absolute = resolveImageKey(src, resourceBase);
    const url = gateImg === null ? absolute : gateImg(absolute);
    return url === null ? undefined : url.startsWith("data:") ? decodeDataUrl(url) : loadImage(url, id);
  }, documentFonts.scope);
  const audio = media?.audioPlayback() ?? [];
  media?.applyFrames(images);
  const mediaTextRevision = media?.textTracks.revision;
  const mediaFrameRevision = media?.frameRevision;
  const mediaOverlay = captionPainter(media, documentFonts.scope);
  const editFocus = textControlFocus(dom, focus);
  const reusableScene = share && !scrollYClamped && !scrollXClamped && !images.size && !bgDecoded.size &&
    !fontRevision && !fonts.revision() && segment.version() === epoch && !segment.signal?.aborted;
  const sharedList = reusableScene ? sceneList : undefined;
  const viewportIndex = sharedList ? sceneEntry?.index : nativeSurface && dom.nodes.size >= 128 ? {} : undefined;
  if (viewportIndex) rememberViewport(fragmentTree, styleOf, viewportIndex);
  const fullDisplayList = sharedList ?? paint(fragmentTree, styleOf, (node) => images.get(node), {
    dom,
    ...(viewportIndex ? { viewportIndex } : {}),
    clipMaxY: height,
    scrollX: scrollXClamped,
    scrollY: scrollYClamped,
    imageBySrc,
    devicePixelRatio: dpr,
    controlOf: controlChromeOf(dom),
    ...(editFocus === undefined ? {} : { editFocus }),
    mediaTimeMs: previousFrame?.mediaEpoch === undefined ? mediaTimeMs : documentMediaTime(previousFrame),
    imageAnimationEpochs,
    ...(mediaOverlay === undefined ? {} : { mediaOverlay }),
    // Screen-space viewport rect — `background-attachment: fixed` positions
    // against it (paint emits screen-space commands post scroll shift).
    viewport: { x: px(0), y: px(0), width: px(widthLimit), height: px(height) },
  });
  phase(sharedList ? "paint-shared" : "paint");
  if (PROFILE) console.error(`[profile] paintCmds=${fullDisplayList.commands.length} bg=${bgDecoded.size} dpr=${dpr}`);
  const displayList = sharedList ?? clipDisplayListToViewport(fullDisplayList, height, widthLimit);
  if (reusableScene && !sharedList && cssQueue === queue1 && !queue1.ids.size && !queue1.backgrounds.size &&
      !fullDisplayList.textInputArea && fullDisplayList.nextImageFrameMs === undefined && displayList.commands.length <= 8192 &&
      !displayList.commands.some(c => c.op === "image" || c.op === "tile" || c.op === "push-layer")) {
    const reference = new WeakRef(displayList);
    initialScenes.set(fragmentTree, { list: reference, index: viewportIndex, range: scrollRange });
    if (viewportIndex) scrollScenes.set(viewportIndex, new Map([[0, reference]]));
  }
  if (PROFILE) console.error(`[profile] clippedCmds=${displayList.commands.length}`);
  phase("clip");
  const width = widthLimit;
  const overlayFocus = editFocus === undefined ? focus : null;
  const newFocusRect = overlayFocus !== null ? focusOverlayBounds(fragmentTree, dom, overlayFocus, scrollYClamped, scrollXClamped) : null;
  const focusStyle = overlayFocus === null ? undefined : styleOf(overlayFocus.nodeId);
  const decorate = focusDecorator(fragmentTree, dom, overlayFocus, scrollYClamped, dpr, scrollXClamped, focusStyle);
  const scene = renderVideoScene(media, displayList, width, height, dpr, previousFrame?.videoScene, newFocusRect, decorate);
  const resumedScroll = nativeSurface && rendererGroupOrigin && previousFrame &&
    (previousFrame.fragmentTree.deferredTop !== undefined || previousFrame.fragmentTree.deferredBottom !== undefined) &&
    !scene && !previousFrame.videoScene && !focus && !scroll?.elements?.size &&
    (previousFrame.scrollX ?? 0) === scrollXClamped && previousFrame.documentFonts.revision === fontRevision &&
    stablePaintInputs(previousFrame, viewport) ? scrollYClamped - previousFrame.scrollY : 0;
  const pixels = prepareFramePixels(displayList, width, height, dpr, previousFrame, newFocusRect, decorate, nativeSurface, scene !== undefined,
    (compactInitial || !!share) && !scrollXClamped && !scrollYClamped, resumedScroll, !fontRevision && !!segment?.share);
  media?.composeVideoFrames(nativeSurface ? scene?.track : undefined);
  return {
    fragmentTree,
    layoutCostMs,
    documentFonts: { ...documentFonts, revision: fontRevision },
    ...(mediaTextRevision === undefined ? {} : { mediaTextRevision }),
    ...(mediaFrameRevision === undefined ? {} : { mediaFrameRevision }),
    displayList: fullDisplayList,
    width,
    height,
    pixels,
    nativeSurface,
    contentHeight,
    contentWidth: width + maxScrollX - minScrollX,
    scrollY: scrollYClamped,
    scrollX: scrollXClamped,
    scrollRevision: scroll?.revision ?? 0,
    minScrollX,
    minScrollY,
    scrollRange,
    decodedImages: images,
    imageAnimationEpochs,
    imageRequestKeys,
    imageFailureKeys,
    needsSurfacePolling: hasTimedSurface(dom),
    bgImages: bgDecoded,
    audio,
    ...(scene === undefined ? {} : { videoScene: scene }),
    styleOf,
    ...(memoKey !== undefined && styleCache !== undefined ? { styleMemo: { key: memoKey, cache: styleCache } } : {}),
  };
}

/**
 * RFC 0039: retained-surface render — diffs the previous clipped command list
 * against the new one; the damage union (plus previous/next focus-overlay
 * bounds) is repaired in place in `prev.pixels`. An identical diff short-
 * circuits rasterization entirely.
 */
export interface StyleMemo {
  /** Stylesheet+viewport fingerprint; a mismatch discards the cache. */
  readonly key: string;
  readonly cache: Map<NodeId, ComputedStyle>;
}

export interface PaintDamageStats {
  /** Commands identical between frames (aligned prefix+suffix). */
  readonly unchangedCommands: number;
  /** Commands inside the changed spans. */
  readonly changedCommands: number;
  /** Damage-union area in CSS px² — 0 for an identical frame. */
  readonly damageArea: number;
  readonly viewportArea: number;
  /** The diff produced no damage — the retained buffer was returned as-is. */
  readonly identical: boolean;
  /** A damage-scissored in-place repair actually ran. */
  readonly repaired: boolean;
}

const generations = new WeakMap<object, string>();

export function surfaceGeneration(pixels: object): string {
  let value = generations.get(pixels);
  if (!value) {
    value = randomUUID();
    generations.set(pixels, value);
  }
  return value;
}

type FrameRaster = NonNullable<PageState["raster"]>;

let spareRaster: WeakRef<ArrayBuffer> | undefined;

function recycleRaster(pixels: Uint8ClampedArray): void {
  const storage = pixels.buffer as ArrayBuffer & { transfer?: (length?: number) => ArrayBuffer };
  if (!(storage instanceof ArrayBuffer) || !storage.transfer || pixels.byteOffset ||
      pixels.byteLength < 512 * 1024 || storage.byteLength > pixels.byteLength + 1) return;
  if (storage.byteLength !== pixels.byteLength || pixels.byteLength > 16 * 1024 * 1024 || spareRaster?.deref()) storage.transfer(0);
  else spareRaster = new WeakRef(storage.transfer());
}

function takeSpareRaster(size: number): ArrayBuffer | undefined {
  const storage = spareRaster?.deref();
  spareRaster = undefined;
  if (!storage || storage.byteLength === size) return storage;
  releaseRasterStorage(storage);
  return undefined;
}

function claimRaster(size: number): Uint8ClampedArray | undefined {
  if (size < 512 * 1024 || size > 16 * 1024 * 1024) return;
  const storage = takeSpareRaster(size) ?? rasterMemory()?.allocateRaster?.(size);
  return storage ? new Uint8ClampedArray(storage) : undefined;
}

interface ScrollSource {
  commands: DisplayList["commands"];
  generation: string;
  delta: number;
}

interface ScrollOutput {
  width: number;
  height: number;
  generation: string;
  packet: Buffer;
}

function clippedScrollDamage(before: readonly PaintCmd[], after: readonly PaintCmd[], dpr: number,
    delta: number, height: number): Rect[] | undefined {
  const start = Math.max(0, -delta) * dpr;
  const end = (height - Math.max(0, delta)) * dpr;
  const outside = (rect: Rect) => Math.floor(rect.y * dpr) >= end || Math.ceil((rect.y + rect.height) * dpr) <= start;
  type Clip = { cmd: PaintCmd; parent: Clip | undefined; hidden: boolean };
  const collect = (list: readonly PaintCmd[]) => {
    const draws: { cmd: PaintCmd; clip: Clip | undefined }[] = [];
    let clip: Clip | undefined;
    for (const cmd of list) {
      if (cmd.op === "push-clip") clip = { cmd, parent: clip, hidden: !!clip?.hidden || outside(cmd.rect) };
      else if (cmd.op === "pop-clip") {
        if (!clip) return;
        clip = clip.parent;
      } else if (cmd.op === "push-layer" || cmd.op === "pop-layer") return;
      else if (!clip?.hidden && !(cmd.op === "rect" && outside(cmd.rect))) draws.push({ cmd, clip });
    }
    return clip ? undefined : draws;
  };
  const prev = collect(before), next = collect(after);
  if (!prev || !next) return;
  const lookahead = Math.abs(delta) * 3 >= height ? 96 : 24;
  let budget = 16 * (before.length + after.length);
  const same = (i: number, j: number) => {
    const a = prev[i], b = next[j];
    if (!a || !b || !paintCmdEqual(a.cmd, b.cmd)) return false;
    let left = a.clip, right = b.clip;
    while (left && right) {
      if (--budget < 0 || !paintCmdEqual(left.cmd, right.cmd)) return false;
      left = left.parent;
      right = right.parent;
    }
    return !left && !right;
  };
  const damages: Rect[] = [];
  for (let i = 0, j = 0; i < prev.length || j < next.length;) {
    if (same(i, j)) { i++; j++; continue; }
    let old = i < prev.length ? 1 : 0, fresh = j < next.length ? 1 : 0;
    if (old && fresh) for (let k = 1; k <= lookahead && (i + k < prev.length || j + k < next.length); k++) {
      if (same(i + k, j)) { old = k; fresh = 0; break; }
      if (same(i, j + k)) { old = 0; fresh = k; break; }
      if (--budget < 0) return;
    }
    while (old || fresh) {
      const item = old ? prev[i++]! : next[j++]!;
      if (old) old--; else fresh--;
      const box = paintCmdRasterBounds(item.cmd, pipelineRasterSource, dpr);
      if (!box || damages.length >= 512) return;
      if (!outside(box)) damages.push(box);
    }
  }
  return damages;
}

function scrollOutput(source: ScrollSource, list: DisplayList, width: number, height: number, dpr: number, generation: string,
    allocate: (size: number) => Buffer | undefined): ScrollOutput | undefined {
  const { delta } = source;
  const moved = shiftedCommands(source.commands, list.commands, delta, width, height);
  if (!moved) return;
  const w = width * dpr, h = height * dpr;
  const viewport = { x: px(0), y: px(0), width: px(width), height: px(height) };
  const damages = moved.some(c => c.op === "push-clip") || list.commands.some(c => c.op === "push-clip")
    ? clippedScrollDamage(moved, list.commands, dpr, delta, height)
    : diffCommands(moved, list.commands, viewport, cmd => paintCmdRasterBounds(cmd, pipelineRasterSource, dpr), dpr).damages;
  if (!damages) return;
  const dy = delta * dpr;
  const spans = [[dy < 0 ? 0 : h - dy, dy < 0 ? -dy : h] as [number, number]];
  for (const box of damages) {
    const top = Math.max(0, Math.floor(box.y * dpr));
    const bottom = Math.min(h, Math.ceil((box.y + box.height) * dpr));
    if (top < bottom) spans.push([top, bottom]);
  }
  spans.sort((a, b) => a[0] - b[0]);
  const ranges: [number, number, number, number][] = [];
  for (const [top, bottom] of spans) {
    const tail = ranges.at(-1);
    if (tail && top <= tail[1] + tail[3]) tail[3] = Math.max(tail[3], bottom - tail[1]);
    else ranges.push([0, top, w, bottom - top]);
  }
  const size = patchPixelBytes(ranges, w, h);
  if (!size || size > Math.min(8 * 1024 * 1024, w * h * 3)) return;
  const { packet, pixels } = scrollPacket(ranges, size, dy, allocate);
  renderDisplayRows(list, w, h, pipelineRasterSource, dpr, ranges, pixels);
  return { packet, width: w, height: h, generation };
}

interface FramePixels {
  scrollSource(): ScrollSource | undefined;
  hasDirectOutput(): boolean;
  drawFrame(allocate: (size: number) => Buffer | undefined): ScrollOutput | undefined;
  drawScroll(base: string, allocate: (size: number) => Buffer | undefined): ScrollOutput | undefined;
  readonly raster: FrameRaster;
  readonly damage: PaintDamageStats;
  readonly png: Uint8Array;
  readonly background: boolean;
  setBackground(background: boolean): void;
  pinRaster(): void;
  rasterForTransfer(): FrameRaster;
  compressedSurface(): { bytes: Uint8Array; width: number; height: number; generation: string } | undefined;
  compressedFor(source: Uint8ClampedArray): Uint8Array | undefined;
  rememberCompressed(source: Uint8ClampedArray, bytes: Uint8Array, release?: boolean): void;
  restoreRaster(width: number, height: number): FrameRaster | undefined;
  takeRaster(raster: FrameRaster): boolean;
  peekRaster(): FrameRaster | undefined;
  peekPng(): Uint8Array | undefined;
}

interface SharedRaster {
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly commands: WeakRef<DisplayList["commands"]>;
  readonly encoded: WeakRef<Uint8Array>;
}

const sharedRasters: SharedRaster[] = [];

function previousRaster(list: DisplayList, width: number, height: number, dpr: number): Uint8Array | undefined {
  for (let i = sharedRasters.length - 1; i >= 0; --i) {
    const entry = sharedRasters[i]!;
    const commands = entry.commands.deref();
    const bytes = entry.encoded.deref();
    if (!commands || !bytes?.byteLength) {
      sharedRasters.splice(i, 1);
      continue;
    }
    if (entry.width === width && entry.height === height && entry.dpr === dpr && commands.length === list.commands.length &&
        (commands === list.commands || commands.every((cmd, index) => paintCmdEqual(cmd, list.commands[index]!)))) return bytes;
  }
  return;
}

function prepareFramePixels(
  list: DisplayList,
  width: number,
  height: number,
  dpr: number,
  previous: PageState | undefined,
  focusRect: Rect | null,
  decorate: (surface: Surface) => void,
  nativeSurface: boolean,
  hasVideoScene: boolean,
  compactInitial = false,
  scrollDelta = 0,
  systemFontsOnly = false,
): FramePixels {
  let priorFrame = previous?.nativePixels ?? previous?.softwarePixels;
  let background = priorFrame?.background === true;
  let pinned = hasVideoScene;
  const input = scrollDelta && priorFrame && !background && nativeSurface && !hasVideoScene && !focusRect &&
    decorate === noDecoration && rendererGroupOrigin && process.env["SHIA_PATCH_EXCHANGE"] === "1" &&
    Number.isInteger(dpr) && Number.isInteger(scrollDelta) && Number.isInteger(width) && Number.isInteger(height) &&
    previous?.viewport.width === width && previous.viewport.height === height && (previous.viewport.devicePixelRatio ?? 1) === dpr &&
    list.commands.length && list.commands.length <= 6000 && !list.commands.some(cmd => cmd.op === "push-layer" || cmd.op === "pop-layer")
    ? priorFrame.scrollSource() : undefined;
  const delta = scrollDelta + (input?.delta ?? 0);
  let pendingScroll = input && scrollFits(delta, height) && Math.abs(delta) * width * dpr * dpr * 4 <= 8 * 1024 * 1024
    ? { ...input, delta } : undefined;
  let sentGeneration: string | undefined;
  let directFrame = (!previous || !!scrollDelta && !priorFrame?.peekRaster()) && !compactInitial &&
    nativeSurface && !hasVideoScene && !focusRect &&
    decorate === noDecoration && !!rendererGroupOrigin && process.env["SHIA_WINDOW_EXCHANGE"] === "1" &&
    Math.round(width * dpr) * Math.round(height * dpr) <= 4 * 1024 * 1024;
  const deferRaster = background || nativeSurface && hasVideoScene || !!pendingScroll || directFrame;
  if (deferRaster) priorFrame = undefined;
  let prior = deferRaster ? undefined : priorFrame ? priorFrame.peekRaster() ??
    priorFrame.restoreRaster(Math.max(1, Math.round(width * dpr)), Math.max(1, Math.round(height * dpr))) : previous?.raster;
  let priorPng = prior === undefined ? undefined : priorFrame?.peekPng();
  let rendered: { raster: FrameRaster; damage: PaintDamageStats } | undefined;
  let png: Uint8Array | undefined;
  let saved: { bytes: Uint8Array; w: number; h: number; generation?: string | undefined; damage: PaintDamageStats } | undefined;
  const restoreRaster = (expectedW?: number, expectedH?: number): FrameRaster | undefined => {
    if (!saved || background || rendered) return rendered?.raster;
    const snapshot = saved;
    const { bytes, w, h, generation, damage } = snapshot;
    if (expectedW !== undefined && (expectedW !== w || expectedH !== h)) return;
    saved = undefined;
    const size = w * h * 4;
    try {
      const storage = takeSpareRaster(size);
      const decoded = decodeRaster(bytes, size, storage);
      if (storage && decoded?.buffer !== storage) releaseRasterStorage(storage);
      const data = decoded ?? zlib.zstdDecompressSync(bytes, { chunkSize: size + 1, maxOutputLength: size,
        params: { [zlib.constants.ZSTD_d_windowLogMax]: 24 } });
      if (data.byteLength !== size) return;
      const pixels = new Uint8ClampedArray(data.buffer, data.byteOffset, size);
      if (generation) generations.set(pixels, generation);
      const raster = { commands: list.commands, w, h, focusRect, pixels };
      rendered = { raster, damage };
      saved = snapshot;
      return raster;
    } catch {
      return;
    }
  };
  const rasterize = () => {
    directFrame = false;
    pendingScroll = undefined;
    if (!rendered && saved) restoreRaster();
    if (rendered !== undefined) return rendered;
    saved = undefined;
    const started = performance.now();
    const rasterCpu = renderTracing ? process.threadCpuUsage?.() : undefined;
    const base = nativeSurface && prior ? generations.get(prior.pixels) : undefined;
    const reuse = prior != null && !hasVideoScene && priorFrame?.takeRaster(prior) === true;
    priorFrame = undefined;
    const surface = renderWithDamage(list, width, height, dpr, prior ?? null, focusRect, undefined,
      reuse ? nativeSurface ? "view" : "in-place" : nativeSurface && !prior && !hasVideoScene ? "spare" : undefined, scrollDelta);
    if (sentGeneration) generations.set(surface.pixels, sentGeneration);
    if (surface.stats.identical && !reuse) pinned = true;
    const update = base && surface.updatedRegions ? { base, rects: surface.updatedRegions,
      ...(surface.scrollRows ? { scrollRows: surface.scrollRows } : {}) } : undefined;
    prior = undefined;
    if (!surface.stats.identical) {
      priorPng = undefined;
      decorate(surface);
    }
    mark("gpu", started, rasterCpu);
    rendered = {
      raster: {
        commands: list.commands,
        ...(update ? { update } : {}),
        pixels: surface.pixels,
        w: surface.width,
        h: surface.height,
        focusRect,
        ...(surface.layers === undefined ? {} : { layers: surface.layers }),
      },
      damage: surface.stats,
    };
    return rendered;
  };
  const pixels: FramePixels = {
    scrollSource() {
      if (pendingScroll) return pendingScroll;
      if (background || hasVideoScene || focusRect || decorate !== noDecoration) return;
      const generation = sentGeneration ?? saved?.generation ?? (rendered && generations.get(rendered.raster.pixels));
      return generation ? { generation, commands: list.commands, delta: 0 } : undefined;
    },
    hasDirectOutput: () => !!pendingScroll || directFrame,
    drawFrame(allocate) {
      if (!directFrame || background || rendered || saved) return;
      directFrame = false;
      pendingScroll = undefined;
      const w = Math.max(1, Math.round(width * dpr)), h = Math.max(1, Math.round(height * dpr));
      const packet = allocate(w * h * 4);
      if (!packet) return;
      const scratch = new Uint8ClampedArray(packet.buffer, packet.byteOffset, packet.length);
      const result = renderDisplayListOnGpu(list, width, height, pipelineRasterSource, {
        clipMaxY: height, clipMaxX: width, pixelRatio: dpr, scratch,
      });
      if (result.pixels !== scratch) throw new Error("Shared frame target was replaced");
      sentGeneration = surfaceGeneration(pixels);
      return { packet, width: w, height: h, generation: sentGeneration };
    },
    drawScroll(base, allocate) {
      if (background || pendingScroll?.generation !== base) return;
      const output = scrollOutput(pendingScroll, list, width, height, dpr, surfaceGeneration(pixels), allocate);
      pendingScroll = undefined;
      sentGeneration = output?.generation;
      if (output) directFrame = false;
      return output;
    },
    get raster() {
      const result = rasterize().raster;
      if (nativeSurface) {
        pinned = true;
        saved = undefined;
      }
      return result;
    },
    pinRaster() { pinned = true; saved = undefined; },
    rasterForTransfer: () => rasterize().raster,
    compressedSurface() {
      if (rendered || !saved?.generation || !saved.bytes.byteLength) return;
      return { bytes: saved.bytes, width: saved.w, height: saved.h, generation: saved.generation };
    },
    compressedFor(source) {
      return rendered?.raster.pixels === source ? saved?.bytes : undefined;
    },
    rememberCompressed(source, bytes, release) {
      if (!nativeSurface || pinned || background || !rendered || rendered.raster.pixels !== source ||
          bytes.byteLength > (release ? 256 : 128) * 1024 || bytes.byteLength * 8 > source.byteLength ||
          source.byteLength > 16 * 1024 * 1024 || rendered.raster.layers?.some(Boolean)) return;
      const { w, h } = rendered.raster;
      const compact = bytes.buffer.byteLength > bytes.byteLength + 16384 ? Uint8Array.from(bytes) : bytes;
      saved = { bytes: compact, w, h, generation: generations.get(source), damage: rendered.damage };
      if (release && saved.generation && !rendered.raster.update && !rendered.damage.repaired &&
          source.byteLength >= 512 * 1024 && source.buffer instanceof ArrayBuffer &&
          source.byteLength === source.buffer.byteLength && source.buffer !== compact.buffer) {
        rendered = undefined;
        releaseRasterStorage(source.buffer);
      }
    },
    restoreRaster,
    takeRaster(raster) {
      if (pinned || rendered?.raster !== raster || !nativeSurface && generations.has(raster.pixels)) return false;
      saved = undefined;
      rendered = undefined;
      return true;
    },
    get damage() { return saved?.damage ?? rasterize().damage; },
    get png() {
      if (png !== undefined) return png;
      const { raster, damage } = rasterize();
      if (damage.identical && priorPng !== undefined) {
        png = priorPng;
      } else {
        const started = performance.now();
        png = encodeSurfaceToPng({ pixels: raster.pixels, width: raster.w, height: raster.h }, { level: 1 });
        mark("png", started);
      }
      return png;
    },
    get background() { return background; },
    setBackground(value) {
      background = value;
      if (value) {
        directFrame = false;
        pendingScroll = undefined;
        if (pinned) saved = undefined;
        if (nativeSurface && !pinned && rendered) recycleRaster(rendered.raster.pixels);
        rendered = undefined;
        prior = undefined;
        priorPng = undefined;
        png = undefined;
      }
    },
    peekRaster: () => rendered?.raster,
    peekPng: () => png,
  };
  if (compactInitial && nativeSurface && !deferRaster && !previous && decorate === noDecoration &&
      !focusRect && typeof zlib.zstdDecompressSync === "function") {
    const encode = rasterMemory()?.encodeBand;
    if (encode) {
      const start = performance.now();
      const cpu = renderTracing ? process.threadCpuUsage?.() : undefined;
      const share = rendererGroupOrigin && systemFontsOnly && list.commands.length <= 2048 &&
        list.commands.every(cmd => cmd.op === "rect" || cmd.op === "line" || cmd.op === "border" || cmd.op === "text");
      const priorBytes = share ? previousRaster(list, width, height, dpr) : undefined;
      let bytes: Uint8Array | undefined = priorBytes;
      const complete = !!priorBytes || renderDisplayListBands(list, width, height, pipelineRasterSource, dpr, (band, offset, total) => {
        const result = encode(band, offset, total);
        if (result instanceof Uint8Array) bytes = result;
        return result !== undefined;
      });
      if (complete && bytes) {
        saved = { bytes, w: Math.max(1, Math.round(width * dpr)), h: Math.max(1, Math.round(height * dpr)),
          generation: surfaceGeneration(pixels), damage: { unchangedCommands: 0, changedCommands: 0,
            damageArea: width * height, viewportArea: width * height, identical: false, repaired: false } };
        if (share && !priorBytes) {
          if (sharedRasters.length >= 4) sharedRasters.shift();
          sharedRasters.push({ width, height, dpr, commands: new WeakRef(list.commands), encoded: new WeakRef(bytes) });
        }
        mark(priorBytes ? "gpu-bands-reuse" : "gpu-bands", start, cpu);
      }
    }
  }
  if (!deferRaster && !saved) rasterize();
  return pixels;
}

function shiftedCommands(previous: readonly PaintCmd[], next: readonly PaintCmd[], delta: number, width: number, height: number): PaintCmd[] | undefined {
  const moved: PaintCmd[] = [];
  const shift = <T extends { y: number }>(point: T): T => ({ ...point, y: px(point.y - delta) });
  for (const cmd of previous) {
    switch (cmd.op) {
      case "rect":
        if (!moved.length && !cmd.radius && cmd.rect.x <= 0 && cmd.rect.y <= 0 && cmd.rect.width + cmd.rect.x >= width &&
            cmd.rect.height + cmd.rect.y >= height && next[0] && paintCmdEqual(cmd, next[0])) {
          moved.push(cmd);
          break;
        }
        moved.push({ ...cmd, rect: shift(cmd.rect) });
        break;
      case "linear-gradient":
      case "radial-gradient":
      case "conic-gradient":
        moved.push({ ...cmd, rect: shift(cmd.rect),
          ...("cy" in cmd ? { cy: cmd.cy - delta } : {}),
          ...("pattern" in cmd ? { pattern: { ...cmd.pattern, area: shift(cmd.pattern.area) } } : {}) });
        break;
      case "tile": moved.push({ ...cmd, area: shift(cmd.area), origin: shift(cmd.origin) }); break;
      case "push-clip": moved.push({ ...cmd, rect: shift(cmd.rect), ...(cmd.exclude ? { exclude: shift(cmd.exclude) } : {}) }); break;
      case "pop-clip": moved.push(cmd); break;
      case "image":
      case "border": moved.push({ ...cmd, rect: shift(cmd.rect) }); break;
      case "line": moved.push({ ...cmd, from: shift(cmd.from), to: shift(cmd.to) }); break;
      case "text": moved.push({ ...cmd, at: shift(cmd.at) }); break;
      default: return;
    }
  }
  return moved;
}

function renderWithDamage(
  displayList: DisplayList,
  width: number,
  height: number,
  dpr: number,
  prev: PageState["raster"] | null,
  focusRect: Rect | null,
  cutout?: VideoCutout,
  reuse?: "in-place" | "view" | "spare",
  scrollDelta = 0,
): {
  width: number;
  height: number;
  pixels: Uint8ClampedArray;
  stats: PaintDamageStats;
  updatedRegions?: readonly VideoOverlayRect[];
  scrollRows?: number;
  layers?: readonly (RetainedLayerSurface | null)[] | undefined;
} {
  const devW = Math.max(1, Math.round(width * dpr));
  const devH = Math.max(1, Math.round(height * dpr));
  const viewportCss: Rect = { x: px(0), y: px(0), width: px(width), height: px(height) };
  let diff: {
    readonly damage: Rect | null;
    readonly damages: readonly Rect[];
    readonly layerCount: number;
    readonly layersStable: boolean;
    readonly changedLayers: readonly number[];
    unchanged: number;
    changed: number;
  } = {
    damage: null,
    damages: [],
    layerCount: 0,
    layersStable: true,
    changedLayers: [],
    unchanged: 0,
    changed: 0,
  };
  /** Viewport-clipped damage clusters — one scissored repair pass each. */
  const damageRects: Rect[] = [];
  let shiftRows = 0;
  if (prev != null && prev.w === devW && prev.h === devH) {
    const moved = scrollDelta && Number.isInteger(scrollDelta) && Number.isInteger(dpr) && Math.abs(scrollDelta) < height / 2 &&
      !cutout && !prev.focusRect && !focusRect && !prev.layers?.length && displayList.commands.length > 0 &&
      !displayList.commands.some(c => c.op === "push-layer")
      ? shiftedCommands(prev.commands, displayList.commands, scrollDelta, width, height) : undefined;
    diff = diffCommands(moved ?? prev.commands, displayList.commands, viewportCss,
      cmd => paintCmdRasterBounds(cmd, pipelineRasterSource, dpr), dpr);
    let regions = diff.damages;
    if (moved) {
      shiftRows = scrollDelta * dpr;
      const exposed = { x: px(0), y: px(scrollDelta > 0 ? height - scrollDelta : 0), width: px(width), height: px(Math.abs(scrollDelta)) };
      regions = mergeRects([...regions, exposed]);
    }
    if (prev.focusRect != null || focusRect != null) {
      const raw = [...regions];
      if (prev.focusRect != null) raw.push(prev.focusRect);
      if (focusRect != null) raw.push(focusRect);
      regions = mergeRects(raw);
    }
    // Two edits far apart stay two rects: the pixels between them are never
    // re-rasterized. Overlapping clusters merge; the count is capped so a
    // pathological frame cannot turn into hundreds of passes.
    for (const d of regions) {
      const x0 = Math.max(0, Number(d.x));
      const y0 = Math.max(0, Number(d.y));
      const x1 = Math.min(width, Number(d.x) + Number(d.width));
      const y1 = Math.min(height, Number(d.y) + Number(d.height));
      if (x1 <= x0 || y1 <= y0) continue;
      damageRects.push({ x: px(x0), y: px(y0), width: px(x1 - x0), height: px(y1 - y0) });
    }
    if (damageRects.length === 0) {
      // Identical frame — the retained buffer already IS the output.
      return {
        width: devW,
        height: devH,
        pixels: prev.pixels,
        stats: {
          unchangedCommands: diff.unchanged,
          changedCommands: diff.changed,
          damageArea: 0,
          viewportArea: width * height,
          identical: true,
          repaired: false,
        },
        ...(prev.layers !== undefined ? { layers: prev.layers } : {}),
      };
    }
  }
  const damageArea = damageRects.reduce(
    (sum, r) => sum + Number(r.width) * Number(r.height),
    0,
  );
  const prevLayers = prev?.layers;
  const mappedLayers = prev != null && prevLayers !== undefined && diff.layerCount > 0 && !diff.layersStable
    ? matchRetainedLayers(prev.commands, displayList.commands, Array.from(prevLayers, layer => layer != null))
      .map(index => index === null ? null : prevLayers[index] ?? null)
    : prevLayers;
  const reuseLayers = mappedLayers === undefined || diff.layerCount === 0 ? [] :
    Array.from({ length: diff.layerCount }, (_, i) => mappedLayers[i] != null && (!diff.layersStable || !diff.changedLayers.includes(i)));
  const layerOpts: {
    readonly reuseLayers?: readonly boolean[];
    readonly layerSurfaces?: readonly (RetainedLayerSurface | null)[];
  } =
    mappedLayers === undefined
      ? {}
      : {
          layerSurfaces: mappedLayers,
          ...(reuseLayers.length > 0 ? { reuseLayers } : {}),
        };
  const renderOptions = { clipMaxY: height, clipMaxX: width, pixelRatio: dpr, ...layerOpts,
    ...(cutout === undefined ? {} : { cutout }) };
  if (prev != null && damageRects.length > 0 && (!shiftRows || damageArea < width * height * 0.75)) {
    // Repair each cluster in place. A transformed/filtered layer that was NOT
    // retained makes the executor drop the damage hint (full resample); it
    // then returns a NEW buffer, which is already a complete frame.
    const old = prev.pixels;
    const repairTarget = cutout !== undefined ? copyVideoOverlayPixels(old)
      : reuse === "view" ? new Uint8ClampedArray(old.buffer, old.byteOffset, old.length)
      : reuse === "in-place" ? old : old.slice();
    if (shiftRows) repairTarget.copyWithin(Math.max(0, -shiftRows) * devW * 4, Math.max(0, shiftRows) * devW * 4);
    let pixels: Uint8ClampedArray = repairTarget;
    let layers = prevLayers;
    for (const damage of damageRects) {
      const surface = renderDisplayListOnGpu(displayList, width, height, pipelineRasterSource, {
        ...renderOptions,
        damage,
        into: pixels,
      });
      if (surface.layers !== undefined) layers = surface.layers;
      if (surface.pixels !== pixels) {
        pixels = surface.pixels;
        break;
      }
    }
    const updatedRegions = pixels !== repairTarget || shiftRows && pixels.byteLength > 32 * 1024 * 1024 ? undefined : damageRects.map((rect): VideoOverlayRect => {
      const x = Math.floor(rect.x * dpr);
      const y = Math.floor(rect.y * dpr);
      return [x, y, Math.min(devW, Math.ceil((rect.x + rect.width) * dpr)) - x,
        Math.min(devH, Math.ceil((rect.y + rect.height) * dpr)) - y];
    });
    return {
      width: devW,
      height: devH,
      pixels,
      stats: {
        unchangedCommands: diff.unchanged,
        changedCommands: diff.changed,
        damageArea,
        viewportArea: width * height,
        identical: false,
        repaired: true,
      },
      ...(updatedRegions === undefined ? {} : { updatedRegions }),
      ...(shiftRows ? { scrollRows: shiftRows } : {}),
      ...(layers !== undefined ? { layers } : {}),
    };
  }
  const scratch = reuse === "spare" ? claimRaster(devW * devH * 4) : undefined;
  const surface = renderDisplayListOnGpu(displayList, width, height, pipelineRasterSource,
    scratch ? { ...renderOptions, scratch } : renderOptions);
  return {
    width: surface.width,
    height: surface.height,
    pixels: surface.pixels,
    stats: {
      unchangedCommands: diff.unchanged,
      changedCommands: diff.changed,
      damageArea: width * height,
      viewportArea: width * height,
      identical: false,
      repaired: false,
    },
    ...(surface.layers !== undefined ? { layers: surface.layers } : {}),
  };
}

/** Stylesheet+viewport fingerprint for the cross-render style memo. */
function styleMemoKey(
  sheets: readonly StyleSheet[],
  viewport: { readonly width: number; readonly height: number },
): string {
  let hash = 2166136261 >>> 0;
  const mix = (n: number): void => {
    hash ^= n;
    hash = Math.imul(hash, 16777619) >>> 0;
  };
  for (const sheet of sheets) {
    mix(sheet.rules.length);
    mix(sheet.fontFaces?.length ?? 0);
    mix(sheet.layerOrder?.length ?? 0);
    for (const rule of sheet.rules) {
      mix(rule.selector.length);
      mix(rule.declarations.length);
    }
  }
  return `${viewport.width}x${viewport.height}:${hash.toString(36)}`;
}

function toFrame(
  url: string,
  title: string,
  width: number,
  height: number,
  pixels: FramePixels,
  durationMs: number,
  scripts: ScriptExecutionSummary,
  frameRev: number,
  audio: readonly AudioPlayback[],
  scrollX: number,
  contentWidth: number,
): PageFrame {
  let pngBase64: string | undefined;
  return {
    url,
    title,
    width,
    height,
    get pngBase64() { return pngBase64 ??= Buffer.from(pixels.png).toString("base64"); },
    get bytes() { return pixels.png.byteLength; },
    durationMs,
    scriptsRun: scripts.scripts,
    mutations: scripts.mutations,
    scriptError: scripts.error,
    engine: "fine",
    frameRev,
    audio,
    scrollX,
    contentWidth,
    scriptsLoaded: scripts.scriptsLoaded,
    scriptsFailed: scripts.scriptsFailed,
    moduleUrls: scripts.moduleUrls.length,
    cookies: scripts.cookies,
    networkEvents: scripts.networkEvents,
    modulesEvaluated: scripts.modulesEvaluated,
    modulesLinked: scripts.modulesLinked,
    esmSupported: scripts.esmSupported,
  };
}

function resolveImageKey(src: string, baseUrl: string): string {
  try {
    return new URL(src, baseUrl).href;
  } catch {
    return src;
  }
}

function allowedImageUrl(csp: CspContext | null, url: string, redirected = false): string | null {
  if (csp === null) return url;
  const gated = csp.gateSubresourceUrl(url);
  return gated.blocked || !csp.check("img", gated.url, undefined, { redirected }).allowed ? null : gated.url;
}

function makeCombinedImageLoader(
  loader: ReturnType<typeof cacheLoader> | undefined,
  imageBytes: Map<string, Uint8Array> | undefined,
  baseUrl: string,
): ReturnType<typeof cacheLoader> | undefined {
  if (loader === undefined && (imageBytes === undefined || imageBytes.size === 0)) {
    return undefined;
  }
  const load = (href: string): Uint8Array | undefined => {
    const key = resolveImageKey(href, baseUrl);
    const cached = imageBytes?.get(key) ?? imageBytes?.get(href);
    if (cached !== undefined) return cached;
    return loader?.(href);
  };
  return loader?.source === undefined ? load : Object.assign(load, { source: loader.source });
}

interface ImageFetchContext {
  readonly bytes: Map<string, Uint8Array>;
  readonly base: string;
  readonly failed: Set<string>;
  readonly cssFailures: Set<string>;
  readonly scope: ImageRequestScope;
  readonly acquire: (src: string, owner?: ImageRequestOwner | ImagePreloadOwner | ResponseImagePreloadOwner | "css") => PendingImageBytes;
  readonly hasPendingPreload: (url: string, settings?: ImageFetchSettings) => boolean;
  readonly hasResource: (url: string, settings?: ImageFetchSettings) => boolean;
  readonly hasCssRequests: () => boolean;
  readonly releaseSuperseded: (dom: DomTree, cssSources: ReadonlySet<string>, activePreloads?: ReadonlyMap<NodeId, ImagePreloadRegistration>) => void;
  preloads?: ReadonlyMap<NodeId, ImagePreloadRegistration>;
  readonly responseKeys: Set<string>;
  syncPreloads?: () => ReadonlyMap<NodeId, ImagePreloadRegistration>;
  restartResponsePreloads?: () => void;
  settled: number;
}

interface ImageRequestOwner {
  readonly id: NodeId;
  readonly key: string;
  readonly settings: ImageFetchSettings;
}

interface ImagePreloadOwner {
  readonly preload: NodeId;
  readonly settings: ImageFetchSettings;
}

interface ResponseImagePreloadOwner {
  readonly responsePreload: true;
  readonly settings: ImageFetchSettings;
}

interface ImagePreloadRegistration {
  readonly key: string;
  readonly request: PendingImageBytes;
}

function imageElementSettings(attrs: ReadonlyMap<string, string> | undefined): ImageFetchSettings {
  const cors = crossoriginSettings(attrs?.get("crossorigin"));
  const referrerPolicy = attrs?.get("referrerpolicy")?.trim() || undefined;
  return {
    ...(cors === null ? {} : { cors }),
    ...(referrerPolicy === undefined ? {} : { referrerPolicy }),
    initiatorType: "img",
  };
}

function imagePreloadSettings(attrs: ReadonlyMap<string, string>, early = false): ImageFetchSettings {
  const cors = crossoriginSettings(attrs.get("crossorigin"));
  const integrity = attrs.get("integrity")?.trim();
  const referrerPolicy = early ? undefined : attrs.get("referrerpolicy")?.trim() || undefined;
  return {
    ...(cors === null ? {} : { cors }),
    ...(integrity === undefined ? {} : { integrity }),
    ...(referrerPolicy === undefined ? {} : { referrerPolicy }),
    initiatorType: early ? "early-hint" : "link",
  };
}

function imageFetchKey(url: string, settings?: ImageFetchSettings): string {
  const credentials = settings?.cors?.credentials;
  const integrity = settings?.integrity;
  return credentials === undefined && !integrity ? url : JSON.stringify([url, credentials ?? null, integrity ?? ""]);
}

function trimDocumentImages(cache: DocumentImageCache, dom: DomTree, base: string,
  viewport: EngineViewport, csp: CspContext | null | undefined, css: Iterable<string>,
  context?: ImageFetchContext): void {
  const active = new Set(css);
  for (const entry of context?.preloads?.values() ?? []) active.add(entry.key);
  for (const key of context?.responseKeys ?? []) active.add(key);
  for (const node of dom.nodes.values()) {
    if (!isResourceImageElement(node)) continue;
    const settings = imageElementSettings(node.attrs);
    const sources = imageSourceCandidates(node, { viewportWidth: viewport.width, dpr: viewport.devicePixelRatio ?? 1 }, dom);
    for (const source of sources) {
      const url = resolveImageKey(source, base);
      active.add(imageFetchKey(csp?.upgrade(url) ?? url, settings));
    }
  }
  cache.trim(active);
}

class ImageRequestScope {
  #controller = new AbortController();
  #revision = 0;
  #signal: AbortSignal;
  readonly originClean = new WeakMap<Uint8Array, boolean>();

  constructor(readonly navigationSignal?: AbortSignal) {
    this.#signal = this.#requestSignal();
  }

  #requestSignal(): AbortSignal {
    return this.navigationSignal === undefined ? this.#controller.signal : AbortSignal.any([this.#controller.signal, this.navigationSignal]);
  }

  get signal(): AbortSignal { return this.#signal; }
  get revision(): number { return this.#revision; }

  setActive(active: boolean): void {
    if (!active) {
      this.#controller.abort();
    } else if (this.signal.aborted) {
      this.#controller = new AbortController();
      this.#signal = this.#requestSignal();
      this.#revision += 1;
    }
  }
}

interface PendingImageBytes {
  readonly signal: AbortSignal;
  readonly promise: Promise<Uint8Array | undefined>;
  readonly intrinsicSize?: Promise<ImageIntrinsicSize | undefined>;
}

interface SharedImageRequest extends PendingImageBytes {
  readonly controller: AbortController;
  readonly owners: Map<NodeId, string>;
  readonly preloadOwners: Set<NodeId>;
  hasResponsePreload: boolean;
  hasCssOwner: boolean;
  hasReader: boolean;
}

const imageFetchContexts = new WeakMap<PageImageFetch, ImageFetchContext>();

export function setPageImageRequestsActive(page: PageState | null, active: boolean): void {
  const context = page?.imageFetch === undefined ? undefined : imageFetchContexts.get(page.imageFetch);
  if (context === undefined) return;
  const restoring = active && context.scope.signal.aborted;
  context.scope.setActive(active);
  if (restoring) context.restartResponsePreloads?.();
}

function imageResourceStamp(bytes: Map<string, Uint8Array> | undefined, fetchFn: PageImageFetch | undefined): number {
  const context = fetchFn === undefined ? undefined : imageFetchContexts.get(fetchFn);
  return (bytes instanceof DocumentImageCache ? bytes.revision : bytes?.size ?? 0) +
    (context === undefined ? 0 : context.settled + context.scope.revision);
}

function makeCachingImageFetch(
  fetchFn: ImageFetchWithMetadata | undefined,
  imageBytes: Map<string, Uint8Array>,
  baseUrl: string,
  scope?: ImageRequestScope,
): PageImageFetch | undefined {
  if (fetchFn === undefined) return undefined;
  const existing = imageFetchContexts.get(fetchFn);
  if (existing?.bytes === imageBytes) return fetchFn;
  const requestScope = scope ?? existing?.scope ?? new ImageRequestScope();
  const pending = new Map<string, SharedImageRequest>();
  const selected = new Map<NodeId, string>();
  const failedPreloads = new Set<string>();
  const failedOwners = new Map<NodeId, { key: string; source: string; revision: number }>();
  const acquire = (src: string, owner?: ImageRequestOwner | ImagePreloadOwner | ResponseImagePreloadOwner | "css"): PendingImageBytes => {
    const scopeSignal = requestScope.signal;
    if (scopeSignal.aborted) return { signal: scopeSignal, promise: Promise.resolve(undefined) };
    const requestOwner = owner === "css" ? undefined : owner;
    const element = requestOwner !== undefined && "key" in requestOwner ? requestOwner : undefined;
    const preload = requestOwner !== undefined && "preload" in requestOwner ? requestOwner.preload : undefined;
    const responsePreload = requestOwner !== undefined && "responsePreload" in requestOwner;
    const settings: ImageFetchSettings | undefined = owner === "css" ? { initiatorType: "css" } : requestOwner?.settings;
    const url = resolveImageKey(src, baseUrl);
    const key = imageFetchKey(url, settings);
    if (url.startsWith("data:")) {
      const bytes = decodeDataUrl(url);
      const accepted = bytes !== undefined && integrityMatches(bytes, settings?.integrity);
      if (accepted) requestScope.originClean.set(bytes, true);
      return { signal: scopeSignal, promise: Promise.resolve(accepted ? bytes : undefined) };
    }
    const hit = imageBytes.get(key);
    if (hit !== undefined) {
      if (element !== undefined) {
        selected.delete(element.id);
        failedOwners.delete(element.id);
      }
      return { signal: scopeSignal, promise: Promise.resolve(hit) };
    }
    if (element !== undefined) {
      const failure = failedOwners.get(element.id);
      if (failure?.key === element.key && failure.source === key && failure.revision === requestScope.revision) {
        return { signal: scopeSignal, promise: Promise.resolve(undefined) };
      }
      failedOwners.delete(element.id);
    }
    if (failedPreloads.has(key)) {
      if (preload === undefined && !responsePreload) failedPreloads.delete(key);
      return { signal: scopeSignal, promise: Promise.resolve(undefined) };
    }
    if (element !== undefined) selected.set(element.id, key);
    const active = pending.get(key);
    if (active !== undefined && !active.signal.aborted) {
      if (owner === "css") active.hasCssOwner = true;
      else if (owner === undefined) active.hasReader = true;
      else if (element !== undefined) active.owners.set(element.id, element.key);
      else if (preload !== undefined) active.preloadOwners.add(preload);
      else if (responsePreload) active.hasResponsePreload = true;
      return active;
    }
    const controller = new AbortController();
    const signal = AbortSignal.any([scopeSignal, controller.signal]);
    const owners = new Map<NodeId, string>();
    const preloadOwners = new Set<NodeId>();
    if (element !== undefined) owners.set(element.id, element.key);
    if (preload !== undefined) preloadOwners.add(preload);
    let publishSize!: (size: ImageIntrinsicSize | undefined) => void;
    const intrinsicSize = new Promise<ImageIntrinsicSize | undefined>(resolve => { publishSize = resolve; });
    const request = Promise.resolve().then(() => signal.aborted ? undefined : fetchFn(url, signal, settings, size => {
      if (signal.aborted) return;
      publishSize(size);
      context.settled += 1;
    })).catch(() => undefined).then((bytes) => {
      publishSize(undefined);
      if (signal.aborted) return undefined;
      if (bytes !== undefined) {
        imageBytes.set(key, bytes);
        context.failed.delete(key);
        context.cssFailures.delete(key);
      } else {
        if (entry.hasResponsePreload || preloadOwners.size !== 0) failedPreloads.add(key);
        if (entry.hasCssOwner) context.cssFailures.add(key);
        for (const [id, ownerKey] of owners) {
          if (!failedOwners.has(id) && failedOwners.size === 256) failedOwners.delete(failedOwners.keys().next().value!);
          failedOwners.set(id, { key: ownerKey, source: key, revision: requestScope.revision });
        }
        if (!context.failed.has(key)) {
          if (context.failed.size >= 256) context.failed.delete(context.failed.values().next().value!);
          context.failed.add(key);
          context.settled += 1;
        }
      }
      return bytes;
    }).finally(() => {
      if (pending.get(key)?.promise !== request) return;
      pending.delete(key);
      for (const id of owners.keys()) if (selected.get(id) === key) selected.delete(id);
    });
    const entry = { signal, promise: request, intrinsicSize, controller, owners, preloadOwners, hasResponsePreload: responsePreload,
      hasCssOwner: owner === "css", hasReader: owner === undefined };
    pending.set(key, entry);
    return entry;
  };
  const hasCssRequests = (): boolean => {
    if (context.cssFailures.size > 0) return true;
    for (const request of pending.values()) if (request.hasCssOwner) return true;
    return false;
  };
  const releaseSuperseded = (dom: DomTree, cssSources: ReadonlySet<string>, activePreloads?: ReadonlyMap<NodeId, ImagePreloadRegistration>): void => {
    for (const url of context.cssFailures) if (!cssSources.has(url)) context.cssFailures.delete(url);
    for (const [id, failure] of failedOwners) {
      const node = dom.nodes.get(id);
      if (node === undefined || imageRequestKey(node, dom) !== failure.key) failedOwners.delete(id);
    }
    for (const [url, request] of pending) {
      request.hasCssOwner &&= cssSources.has(url);
      for (const [id, key] of request.owners) {
        const node = dom.nodes.get(id);
        if (node === undefined || selected.get(id) !== url || imageRequestKey(node, dom) !== key) {
          request.owners.delete(id);
          if (selected.get(id) === url) selected.delete(id);
        }
      }
      for (const id of request.preloadOwners) if (activePreloads?.get(id)?.key !== url) request.preloadOwners.delete(id);
      if (!request.hasCssOwner && !request.hasReader && !request.hasResponsePreload &&
          request.owners.size === 0 && request.preloadOwners.size === 0) {
        request.controller.abort();
      }
    }
  };
  const context: ImageFetchContext = {
    bytes: imageBytes, base: baseUrl, failed: new Set(), cssFailures: new Set(), responseKeys: new Set(), settled: 0,
    scope: requestScope, acquire, hasCssRequests, releaseSuperseded,
    hasPendingPreload: (url, settings) => {
      const request = pending.get(imageFetchKey(url, settings));
      return request !== undefined && !request.signal.aborted && (request.hasResponsePreload || request.preloadOwners.size !== 0);
    },
    hasResource: (url, settings) => {
      const key = imageFetchKey(url, settings);
      const request = pending.get(key);
      return !requestScope.signal.aborted && (imageBytes.has(key) || request !== undefined && !request.signal.aborted);
    },
  };
  const cachedFetch = (src: string): Promise<Uint8Array | undefined> => acquire(src).promise;
  imageFetchContexts.set(cachedFetch, context);
  return cachedFetch;
}

interface DocumentImagePolicy {
  readonly csp: CspContext | null;
  readonly coep: Coep;
  readonly addressSpace: AddressSpace | undefined;
  readonly referrerPolicy: string | undefined;
  readonly coepReportOnly?: ReportOnlyPolicy<Coep>;
}

interface DocumentImages {
  readonly url: string;
  readonly scope: ImageRequestScope;
  readonly bytes: Map<string, Uint8Array>;
  readonly fetch: PageImageFetch | undefined;
  configure(policy: DocumentImagePolicy, url?: string): void;
}

async function readStreamingImage(network: BrowserNetworkStack, request: import("@browser-engine/guest").NetworkRequest,
  onSize: (size: ImageIntrinsicSize) => void): Promise<NetworkResponse> {
  const response = await network.requestStream(request);
  if (!response.ok) {
    response.cancel?.();
    return { ...response, body: new Uint8Array() };
  }
  const maxPrefix = 4096;
  let prefix: Uint8Array | undefined = new Uint8Array(64);
  let length = 0;
  const identityEncoding = response.headers["content-encoding"] === undefined;
  const body = await response.collect(chunk => {
    if (prefix === undefined) return;
    if (identityEncoding && response.totalBytes === response.bytesReceived()) {
      prefix = undefined;
      return;
    }
    const count = Math.min(chunk.length, maxPrefix - length);
    if (length + count > prefix.length) {
      const next = new Uint8Array(Math.max(prefix.length * 2, length + count));
      next.set(prefix.subarray(0, length));
      prefix = next;
    }
    prefix.set(chunk.subarray(0, count), length);
    length += count;
    const header = readRasterImageHeader(prefix.subarray(0, length));
    if (header !== undefined || length === maxPrefix) prefix = undefined;
    if (header != null && !rasterImageBodyComplete(header, chunk, response.bytesReceived())) {
      onSize({ width: header.width, height: header.height });
    }
  });
  return { ...response, body };
}

function createDocumentImages(options: {
  readonly url: string;
  readonly baseUrl?: string;
  readonly policy: DocumentImagePolicy;
  readonly reportTiming: ResourceTimingTimeline["report"];
  readonly network?: BrowserNetworkStack;
  readonly fetchFn?: FetchFn;
  readonly documentImage?: readonly [string, Uint8Array];
  readonly navigationSignal?: AbortSignal;
}): DocumentImages {
  const { network, fetchFn, reportTiming } = options;
  let url = options.url;
  let policy = options.policy;
  const scope = new ImageRequestScope(options.navigationSignal);
  const bytes = new DocumentImageCache(options.documentImage);
  const fetcher: ImageFetchWithMetadata | undefined = fetchFn !== undefined
    ? async (src, _signal, settings) => {
        const body = await fetchFn(src);
        return body !== undefined && integrityMatches(body, settings?.integrity) ? body : undefined;
      }
    : network === undefined ? undefined : async (src, signal, settings, onSize) => {
        const initiator = url;
        const requestPolicy = policy;
        const cors = settings?.cors;
        const referrerPolicy = settings?.referrerPolicy ?? requestPolicy.referrerPolicy;
        const opaqueInitiator = requestPolicy.csp?.allowsSandbox("allow-same-origin") === false;
        const addressSpace = requestPolicy.csp?.treatsAddressAsPublic === true ? "public" : requestPolicy.addressSpace;
        const request: import("@browser-engine/guest").NetworkRequest = {
          url: src,
          initiator,
          resourceTiming: reportTiming,
          destination: "image",
          mode: cors?.mode ?? "no-cors",
          credentials: cors?.credentials ?? "include",
          initiatorCoep: requestPolicy.coep,
          ...(requestPolicy.coepReportOnly === undefined ? {} : { initiatorCoepReportOnly: requestPolicy.coepReportOnly }),
          initiatorType: settings?.initiatorType ?? "img",
          ...(opaqueInitiator ? { opaqueInitiator: true } : {}),
          ...(addressSpace === undefined ? {} : { initiatorAddressSpace: addressSpace }),
          ...(referrerPolicy === undefined ? {} : { referrerPolicy }),
          ...(signal === undefined ? {} : { signal }),
          allowRedirect: (target) => allowedImageUrl(requestPolicy.csp, target, true) !== null,
        };
        const response = onSize === undefined || settings?.integrity
          ? await network.request(request) : await readStreamingImage(network, request, onSize);
        if (!response.ok || signal?.aborted === true) return undefined;
        const originClean = cors !== undefined || (!opaqueInitiator && response.crossOrigin !== true &&
          new URL(response.url || src, initiator).origin === new URL(initiator).origin);
        if (settings?.integrity && (!originClean || !integrityMatches(response.body, settings.integrity))) return undefined;
        const previous = scope.originClean.get(response.body);
        const body = previous === undefined || previous === originClean ? response.body : response.body.slice();
        scope.originClean.set(body, originClean);
        return body;
      };
  return { get url() { return url; }, scope, bytes, fetch: makeCachingImageFetch(fetcher, bytes, options.baseUrl ?? url, scope),
    configure(next, nextUrl = url) { policy = next; url = nextUrl; } };
}

function startResponseImagePreloads(
  images: DocumentImages,
  links: readonly ReadonlyMap<string, string>[],
  viewport: EngineViewport,
  csp: CspContext,
  early = false,
): void {
  const context = images.fetch === undefined ? undefined : imageFetchContexts.get(images.fetch);
  if (context === undefined) return;
  const environment = mediaEnvironmentFor(viewport);
  const candidates = links.flatMap(attrs => {
    const src = imagePreloadSource(early ? new Map([["href", attrs.get("href") ?? ""], ["type", attrs.get("type") ?? ""]]) : attrs, environment);
    if (src === undefined || !URL.canParse(src, images.url)) return [];
    const url = new URL(src, images.url);
    if (url.protocol !== "http:" && url.protocol !== "https:" && url.protocol !== "data:") return [];
    const allowed = allowedImageUrl(csp, url.href);
    return allowed === null ? [] : [{ url: allowed, settings: imagePreloadSettings(attrs, early) }];
  });
  if (candidates.length === 0) return;
  const start = (): void => {
    for (const { url, settings } of candidates) {
      context.responseKeys.add(imageFetchKey(url, settings));
      context.acquire(url, { responsePreload: true, settings });
    }
  };
  const restart = context.restartResponsePreloads;
  context.restartResponsePreloads = restart === undefined ? start : () => { restart(); start(); };
  start();
}

type ImageResponseContext = Pick<NetworkResponse, "url" | "headers" | "addressSpace">;

function responseImagePolicy(csp: CspContext, head: ImageResponseContext): DocumentImagePolicy {
  const reportOnly = readIsolationReportOnlyPolicies(head.headers, head.url).coep;
  return {
    csp,
    coep: parseCoep(head.headers["cross-origin-embedder-policy"]),
    addressSpace: head.addressSpace,
    referrerPolicy: headerReferrerPolicy(head.headers["referrer-policy"]),
    ...(reportOnly === undefined ? {} : { coepReportOnly: reportOnly }),
  };
}

function canReuseEarlyImages(early: ImageResponseContext, final: ImageResponseContext): boolean {
  if (new URL(early.url).origin !== new URL(final.url).origin || early.addressSpace !== final.addressSpace) return false;
  if (headerReferrerPolicy(early.headers["referrer-policy"]) !== headerReferrerPolicy(final.headers["referrer-policy"])) return false;
  return ["content-security-policy", "content-security-policy-report-only", "cross-origin-embedder-policy",
    "cross-origin-embedder-policy-report-only", "reporting-endpoints"]
    .every(name => early.headers[name] === final.headers[name]);
}

type DispatchImagePreload = (dispatch: NonNullable<PageRuntime["dispatchElementEvent"]>) => void;

function observeImagePreloads(
  session: FineSession,
  context: ImageFetchContext,
  notify: (task: DispatchImagePreload) => void,
): void {
  const links = new Set<NodeId>();
  const active = new Map<NodeId, ImagePreloadRegistration>();
  const isImagePreload = (node: DomNode | undefined): node is DomNode & { attrs: ReadonlyMap<string, string> } =>
    isHtmlElement(node) && node.tag === "link" &&
    node.attrs?.get("rel")?.toLowerCase().split(/\s+/).includes("preload") === true &&
    node.attrs.get("as")?.toLowerCase() === "image";
  const discover = (dom: DomTree, root: NodeId): boolean => {
    const remaining = [root];
    let changed = false;
    while (remaining.length !== 0) {
      const id = remaining.pop()!;
      const node = dom.nodes.get(id);
      if (node === undefined) continue;
      if (isImagePreload(node)) {
        links.add(id);
        changed = true;
      } else if (node.tag === "base" && links.size !== 0) {
        changed = true;
      }
      for (let i = node.children.length - 1; i >= 0; i--) remaining.push(node.children[i]!);
      if (node.shadow != null) remaining.push(node.shadow);
    }
    return changed;
  };
  const sync = (): ReadonlyMap<NodeId, ImagePreloadRegistration> => {
    if (context.scope.signal.aborted || links.size === 0) return active;
    const environment = session.mediaEnvironment;
    if (environment === undefined) return active;
    const dom = session.dom;
    const base = session.baseUrl;
    for (const id of links) {
      const node = dom.nodes.get(id);
      if (!isImagePreload(node) || !session.isDocumentAttached(id)) {
        links.delete(id);
        active.delete(id);
        continue;
      }
      const attrs = node.attrs;
      const src = imagePreloadSource(attrs, environment);
      if (src === undefined) {
        active.delete(id);
        continue;
      }
      const absolute = resolveImageKey(src, base);
      const settings = imagePreloadSettings(attrs);
      const key = imageFetchKey(session.csp?.upgrade(absolute) ?? absolute, settings);
      const previous = active.get(id);
      if (previous?.key === key && !previous.request.signal.aborted) continue;
      const url = allowedImageUrl(session.csp, absolute);
      const request = url === null
        ? { signal: context.scope.signal, promise: Promise.resolve(undefined) }
        : context.acquire(url, { preload: id, settings });
      const registration = { key, request };
      active.set(id, registration);
      void request.promise.then(bytes => {
        notify(dispatch => {
          sync();
          if (active.get(id) !== registration || request.signal.aborted) return;
          dispatch(id, bytes === undefined ? "error" : "load");
        });
      });
    }
    return active;
  };
  context.preloads = active;
  context.syncPreloads = sync;
  const initial = session.dom;
  discover(initial, initial.root);
  sync();

  let scheduled = false;
  const relevantAttributes = new Set(["href", "rel", "as", "media", "type", "imagesrcset", "imagesizes", "crossorigin", "integrity", "referrerpolicy"]);
  session.onMutation(mutation => {
    if (context.scope.signal.aborted || mutation.kind === "characterData" ||
        mutation.kind === "attributes" && !relevantAttributes.has(mutation.attributeName ?? "")) return;
    const dom = session.dom;
    if (mutation.kind === "attributes") {
      if (isImagePreload(dom.nodes.get(mutation.target))) links.add(mutation.target);
      else if (!links.has(mutation.target) && (links.size === 0 || dom.nodes.get(mutation.target)?.tag !== "base")) return;
    } else {
      let discovered = false;
      for (const id of mutation.addedNodes) discovered = discover(dom, id) || discovered;
      if (!discovered && (links.size === 0 || mutation.removedNodes.length === 0)) return;
    }
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      sync();
    });
  }, { ignoreClass: true });
}

const pendingPaintTiming = new WeakMap<NonNullable<PageState["runtime"]>, ResourceTimingTimeline["document"]>();

export function recordSurfacePaint(page: PageState, commands: readonly PaintCmd[] = page.displayList.commands): void {
  const runtime = page.runtime;
  const timing = runtime && pendingPaintTiming.get(runtime);
  if (!timing || !runtime) return;
  const contentful = commands.some(cmd => cmd.op === "image" || cmd.op === "text" && cmd.glyphs.length > 0);
  timing.paint(contentful);
  if (contentful) pendingPaintTiming.delete(runtime);
}

function publishTextLayout(page: PageState, range?: ReturnType<typeof viewportScrollRange>): PageState {
  const { runtime, paintStyleOf, fragmentTree } = page;
  if (runtime && pendingPaintTiming.has(runtime)) {
    const raster = page.nativePixels ? page.nativePixels.peekRaster() : page.raster;
    if (raster) recordSurfacePaint(page, raster.commands);
  }
  if (runtime !== undefined && paintStyleOf !== undefined && page.documentFonts.live === true &&
      page.documentFonts.revision === runtime.navigationDocument.fontRevision && page.layoutMutationCount === runtime.mutations() && page.visualRevision === runtime.visualRevision?.() && page.canvasRevision === runtime.canvasRevision?.() &&
      page.stylesheetRevision === runtime.linkedStylesheets?.revision() &&
      (page.scrollRevision ?? 0) === (runtime.scrollState?.().revision ?? 0)) {
    if (range && page.paintedUiState === page.dom.uiState && page.styleEffectRevision === runtime.navigationDocument.styleEffectRevision) {
      runtime.publishDocumentScrollRange?.(page.viewport.width, page.viewport.height, range,
        fragmentTree.deferredTop !== undefined || fragmentTree.deferredBottom !== undefined);
    }
    if (fragmentTree.deferredTop !== undefined || fragmentTree.deferredBottom !== undefined) return page;
    runtime.navigationDocument.publishTextLayout(fragmentTree, {
      width: page.viewport.width, height: page.viewport.height,
      scrollX: page.scrollX ?? 0, scrollY: page.scrollY,
    }, paintStyleOf);
    runtime.navigationDocument.acknowledgePaintStyleEffects(page.styleEffectRevision ?? 0);
  }
  return page;
}

function finishPage(
  url: string,
  dom: DomTree,
  rendered: Awaited<ReturnType<typeof renderDom>>,
  viewport: EngineViewport,
  scripts: ScriptExecutionSummary,
  started: number,
  loader: ReturnType<typeof cacheLoader> | undefined,
  frameRev: number,
  focus: EditFocus | null,
  imageFetch?: PageImageFetch,
  imageBytes?: Map<string, Uint8Array>,
  fontFetch?: PageImageFetch,
  canvases?: PageState["canvases"],
  media?: PageState["media"],
  previous?: PageState,
): PageState {
  const title = titleOf(dom);
  const { pixels } = rendered;
  const accessibility = frameAccessibility(dom, rendered.styleOf, rendered.fragmentTree, focus, previous);
  return {
    url,
    title,
    dom,
    fragmentTree: rendered.fragmentTree,
    layoutCostMs: rendered.layoutCostMs,
    displayList: rendered.displayList,
    documentFonts: rendered.documentFonts,
    ...(rendered.mediaTextRevision === undefined ? {} : { mediaTextRevision: rendered.mediaTextRevision }),
    ...(rendered.mediaFrameRevision === undefined ? {} : { mediaFrameRevision: rendered.mediaFrameRevision }),
    viewport,
    scripts,
    get pngBytes() { return pixels.png; },
    get raster() { return pixels.raster; },
    get paintDamage() { return pixels.damage; },
    ...(rendered.nativeSurface ? { nativePixels: pixels } : { softwarePixels: pixels }),
    imageRequestKeys: rendered.imageRequestKeys,
    imageFailureKeys: rendered.imageFailureKeys,
    needsSurfacePolling: rendered.needsSurfacePolling,
    ...(rendered.videoScene === undefined ? {} : { videoScene: rendered.videoScene }),
    scrollY: rendered.scrollY,
    scrollX: rendered.scrollX,
    scrollRevision: rendered.scrollRevision,
    minScrollX: rendered.minScrollX,
    minScrollY: rendered.minScrollY,
    contentHeight: rendered.contentHeight,
    contentWidth: rendered.contentWidth,
    frameRev,
    focus,
    paintedUiState: dom.uiState,
    paintedTextSelection: dom.textSelection,
    paintStyleOf: rendered.styleOf,
    frame: toFrame(
      url,
      title,
      rendered.width,
      rendered.height,
      pixels,
      performance.now() - started,
      scripts,
      frameRev,
      rendered.audio,
      rendered.scrollX,
      rendered.contentWidth,
    ),
    get axTree() { return accessibility.read(this.fragmentTree); },
    axAnnouncements: accessibility.announcements,
    ...(rendered.styleMemo !== undefined ? { styleMemo: rendered.styleMemo } : {}),
    ...(loader === undefined ? {} : { loader }),
    ...(imageFetch === undefined ? {} : { imageFetch }),
    ...(fontFetch === undefined ? {} : { fontFetch }),
    ...(imageBytes === undefined ? {} : { imageBytes }),
    decodedImages: rendered.decodedImages,
    imageAnimationEpochs: rendered.imageAnimationEpochs,
    bgImages: rendered.bgImages,
    ...(canvases === undefined ? {} : { canvases }),
    ...(media === undefined ? {} : { media }),
  };
}

function* eagerDocumentImages(dom: DomTree): Generator<DomNode> {
  if (!mayHaveDocumentImages(dom)) return;
  const indexed = indexedResourceIds(dom, "imageIds");
  if (indexed) {
    for (const id of indexed) {
      const node = dom.nodes.get(id);
      if (isResourceImageElement(node) && node.attrs?.get("loading")?.trim().toLowerCase() !== "lazy") yield node;
    }
    return;
  }
  const stack = [dom.root];
  while (stack.length > 0) {
    const node = dom.nodes.get(stack.pop()!);
    if (node === undefined) continue;
    if (isResourceImageElement(node) && node.attrs?.get("loading")?.trim().toLowerCase() !== "lazy") yield node;
    if (isHtmlElement(node)) {
      if (node.tag === "template" || node.tag === "iframe" || node.tag === "embed" ||
          node.tag === "object" && node.embeddedContent !== undefined) continue;
    }
    if (node.shadow !== undefined) stack.push(node.shadow);
    for (let index = node.children.length - 1; index >= 0; index--) stack.push(node.children[index]!);
  }
}

function collectDocumentImageSrcs(dom: DomTree, viewport: EngineViewport, maxImages: number): { src: string; node: DomNode }[] {
  // Prefetch order: `loading=lazy` images are SKIPPED here entirely (the whole
  // point of lazy is not fetching until the image nears the viewport — layout
  // gating happens later in renderDom). `fetchpriority` orders the warm queue:
  // high first, low last, stable otherwise.
  const entries: { src: string; node: DomNode; prio: number }[] = [];
  for (const node of eagerDocumentImages(dom)) {
    const p = (node.attrs?.get("fetchpriority") ?? "").trim().toLowerCase();
    const prio = p === "high" ? 0 : p === "low" ? 2 : 1;
    for (const src of imageSourceCandidates(node, {
      dpr: viewport.devicePixelRatio ?? 1, viewportWidth: viewport.width,
    }, dom)) {
      if (src.startsWith("data:")) continue;
      entries.push({ src, node, prio });
      break;
    }
  }
  entries.sort((a, b) => a.prio - b.prio);
  return entries.slice(0, maxImages);
}

async function stylesheetResult<T>(work: Promise<T>, timeout: number): Promise<T | null> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), timeout); })]);
  } finally {
    clearTimeout(timer);
  }
}

function localResourcePlan(dom: DomTree): "static" | "inline" | undefined {
  let inline = false;
  for (const node of dom.nodes.values()) {
    if (node.kind !== "element") continue;
    if (node.tag === "script") {
      if (node.attrs?.has("src") || node.attrs?.has("href") || node.attrs?.get("type")?.trim().toLowerCase() === "module") return;
      inline = true;
    }
    if (/^(?:img|image|link|object|embed|iframe|frame|source|video|audio|track|use|input|portal)$/.test(node.tag ?? "")) return;
    if (node.tag === "style" && node.children.some(id => /[@\\]|url\s*\(|image-set\s*\(/i.test(dom.nodes.get(id)?.text ?? ""))) return;
    if (!node.attrs?.size) continue;
    for (const [name, value] of node.attrs) {
      if (/^(?:on|src$|srcset$|background$|http-equiv$|poster$|xlink:href$)/i.test(name) ||
          name === "style" && /[\\]|url\s*\(|image-set\s*\(/i.test(value)) return;
    }
  }
  return inline ? "inline" : "static";
}

async function renderHtmlEngine(
  source: string | DomTree,
  url: string,
  viewport: EngineViewport,
  options: {
    readonly fetchFn?: FetchFn;
    readonly runScripts?: boolean;
    readonly loadExternalSheet?: ReturnType<typeof cacheLoader>;
    readonly resourceLoader?: ReturnType<typeof cacheLoader>;
    readonly resourceCache?: Map<string, Uint8Array> | ReadonlyMap<string, Uint8Array>;
    readonly inlineResourcesOnly?: boolean;
    readonly documentImage?: readonly [string, Uint8Array];
    readonly images?: DocumentImages;
    readonly resourceSources?: ReadonlyMap<string, ResourceSource>;
    readonly network?: ReturnType<typeof createPageNetwork>;
    readonly keepAlive?: boolean;
    readonly initiallyHidden?: boolean;
    readonly nativeSurface?: boolean;
    /** RFC 0010: session navigation bridge → live location/history. */
    readonly sessionHost?: NavigationHost;
    readonly historyRestore?: HistoryRestoreState;
    readonly credentialless?: boolean;
    /** RFC 0010: session-scoped storage pair. */
    readonly storage?: SessionStorageBag;
    readonly storageForDocument?: (url: string) => SessionStorageBag | Promise<SessionStorageBag>;
    readonly sandboxTokens?: ReadonlySet<string>;
    readonly inheritedCsp?: CspContext;
    readonly fallbackBaseUrl?: string;
    readonly inlineContext?: InlineDocumentContext;
    readonly addressSpace?: AddressSpace;
    readonly resourceTiming?: ResourceTimingTimeline;
    readonly onBeforeDocumentCommit?: (commit: DocumentCommit) => void | Promise<void>;
    readonly documentLoadSignal?: AbortSignal;
    /** RFC 0013: iframe nodeId → its child context's window proxy. */
    readonly frameLookup?: FrameLookup;
    /** RFC 0027: the navigation response's headers — `content-security-policy*`
     *  entries become the document's enforce/report policies. */
    readonly responseHeaders?: Readonly<Record<string, string>>;
    /** RFC 0027: ancestor browsing-context origins for `frame-ancestors`. */
    readonly ancestorOrigins?: readonly string[];
    /** RFC 0031: the opener's identity+policy for COOP sever decisions —
     *  the opened doc's own COOP resolves against it before scripts run. */
    readonly openerInfo?: OpenerPolicyInfo;
    /** RFC 0040: streaming-document counters from the fetch loop. */
    readonly documentStream?: PageState["documentStream"];
  } = {},
): Promise<PageState> {
  const started = performance.now();
  const requestUrl = options.inlineContext?.requestUrl ?? url;
  const inheritedReferrerPolicy = options.inlineContext?.referrerPolicy;
  const navigationNetwork = options.network ?? (options.fetchFn === undefined ? createPageNetwork(requestUrl) : undefined);
  const reportOnly = readIsolationReportOnlyPolicies(options.responseHeaders, url);
  const network = navigationNetwork === undefined ? undefined : withCoepReportOnly(navigationNetwork, reportOnly.coep);
  // The document's referrer policy is known only after parse — the getter is
  // read lazily per request (RFC 0009). Initiator is the page URL so Referer /
  // SameSite cookies / Sec-Fetch-Site all derive from the real origin.
  let docReferrerPolicy: string | undefined;
  // RFC 0028: `crossorigin` attributes pin cors-mode fetches per URL; the
  // pre-boot parse supplies the map (the DOM is stable at parse time).
  const earlyDom = typeof source === "string" ? parseHtmlText(source) : source;
  const quirks = earlyDom.nodes.get(earlyDom.root)?.documentMode === "quirks";
  const earlyDomForCors = options.fetchFn === undefined && network !== undefined ? earlyDom : null;
  const corsMap =
    earlyDomForCors !== null ? collectCrossoriginSettings(earlyDomForCors, options.fallbackBaseUrl ?? url) : null;
  const earlyCsp = documentCsp(earlyDom, requestUrl, options.responseHeaders, options.sandboxTokens, options.inheritedCsp);
  const addressSpace = earlyCsp?.treatsAddressAsPublic === true ? "public" : options.addressSpace;
  const resourceTiming = options.resourceTiming ?? new ResourceTimingTimeline();
  const requestContext = {
    resourceTiming: resourceTiming.report,
    ...(earlyCsp?.allowsSandbox("allow-same-origin") === false ? { opaqueInitiator: true } : {}),
    ...(options.inlineContext !== undefined && earlyCsp?.allowsSandbox("allow-same-origin") === false ? { referrer: "" } : {}),
    ...(addressSpace !== undefined ? { initiatorAddressSpace: addressSpace } : {}),
  };
  // RFC 0031: the document's COEP is only known once its own headers parse
  // inside boot — the resource channel reads it lazily per request.
  const coepRef: { current: import("@browser-engine/guest").Coep } = {
    current: "unsafe-none",
  };
  const resourceSources = new Map(options.resourceSources);
  const cspRef: { current: CspContext | null } = { current: earlyCsp };
  const customResourceFetch = options.fetchFn;
  const requestStylesheet: PageImageFetch | undefined = customResourceFetch ?? (network === undefined
    ? undefined
    : networkStackToFetchFn(network, {
        initiator: requestUrl,
        ...requestContext,
        referrerPolicy: () => docReferrerPolicy,
        destination: "style",
        mode: "no-cors",
        credentials: "include",
        allowRedirect: (_requested, target) => allowedStylesheetUrl(cspRef.current, target, true) !== undefined,
        acceptResponse: (requested, response) => {
          const source = stylesheetResponseSource(response, requestUrl, {
            opaque: requestContext.opaqueInitiator === true,
            quirks,
            cors: corsMap?.has(requested) === true,
          });
          if (source === undefined) return false;
          resourceSources.set(requested, source);
          return true;
        },
        get initiatorCoep() { return coepRef.current; },
        requestFor: (href) => corsMap?.get(href),
      }));
  const fetchForStylesheets: PageImageFetch | undefined = requestStylesheet === undefined ? undefined
    : (url, signal) => {
        const loading = options.documentLoadSignal;
        return requestStylesheet(url, loading === undefined ? signal
          : signal === undefined ? loading : AbortSignal.any([signal, loading]));
      };
  const fetchForFonts =
    options.fetchFn ??
    (network !== undefined
      ? networkStackToFetchFn(network, {
          initiator: requestUrl,
          ...requestContext,
          referrerPolicy: () => docReferrerPolicy,
          destination: "font",
          mode: "cors",
          credentials: "same-origin",
        })
      : undefined);
  const images = options.images ?? createDocumentImages({
    url: requestUrl,
    baseUrl: documentBaseUrl(earlyDom, options.fallbackBaseUrl ?? url),
    policy: {
      csp: earlyCsp,
      coep: parseCoep(options.responseHeaders?.["cross-origin-embedder-policy"]),
      addressSpace: options.addressSpace,
      referrerPolicy: requestContext.referrer === "" ? "no-referrer" : options.responseHeaders?.["referrer-policy"] ?? inheritedReferrerPolicy,
      ...(reportOnly.coep === undefined ? {} : { coepReportOnly: reportOnly.coep }),
    },
    reportTiming: resourceTiming.report,
    ...(navigationNetwork === undefined ? {} : { network: navigationNetwork }),
    ...(customResourceFetch === undefined ? {} : { fetchFn: customResourceFetch }),
    ...(options.documentImage === undefined ? {} : { documentImage: options.documentImage }),
    ...(options.documentLoadSignal === undefined ? {} : { navigationSignal: options.documentLoadSignal }),
  });
  const { bytes: warmImageBytes, fetch: imageFetch, scope: imageRequestScope } = images;
  const imageContext = imageFetch === undefined ? undefined : imageFetchContexts.get(imageFetch);
  let dispatchImagePreload: PageRuntime["dispatchElementEvent"] = null;
  const queuedPreloadEvents: DispatchImagePreload[] = [];
  const notifyPreload = (task: DispatchImagePreload): void => {
    if (dispatchImagePreload !== null) task(dispatchImagePreload);
    else queuedPreloadEvents.push(task);
  };
  const enablePreloadEvents = (dispatch: PageRuntime["dispatchElementEvent"]): void => {
    dispatchImagePreload = dispatch;
    if (dispatch !== null) for (const task of queuedPreloadEvents.splice(0)) task(dispatch);
  };
  const warmImages = (session: FineSession, limit: number): void => {
    if (imageContext === undefined) return;
    const dom = session.dom;
    const sources = collectDocumentImageSrcs(dom, viewport, limit);
    if (PROFILE) console.error(`[profile] prefetchImgs=${sources.length}`);
    for (const { src, node } of sources) {
      const absolute = allowedImageUrl(session.csp, resolveImageKey(src, session.baseUrl));
      if (absolute === null) continue;
      const request = imageContext.acquire(absolute, { id: node.id, key: imageRequestKey(node, dom), settings: imageElementSettings(node.attrs) });
      void request.promise.then(bytes => {
        if (bytes !== undefined && !request.signal.aborted) void warmDecodeImageBytes(bytes);
      });
    }
  };
  const configureResources = (session: FineSession): void => {
    cspRef.current = session.csp;
    coepRef.current = session.isolation.coep;
    docReferrerPolicy = requestContext.referrer === "" ? "no-referrer" :
      documentReferrerPolicy(session.dom, options.responseHeaders?.["referrer-policy"]) ?? inheritedReferrerPolicy;
    images.configure({ csp: session.csp, coep: coepRef.current, addressSpace: options.addressSpace, referrerPolicy: docReferrerPolicy,
      ...(reportOnly.coep === undefined ? {} : { coepReportOnly: reportOnly.coep }) });
  };
  const bootOptions: NonNullable<Parameters<typeof bootFineSession>[2]> = {
    ...options,
    deferCanvasKit: options.nativeSurface === true,
    resourceTiming,
    ...(fetchForFonts !== undefined ? { fontFetch: fetchForFonts } : {}),
    ...(network !== undefined ? { network } : {}),
    ...(imageContext === undefined ? {} : {
      hasImageResource(src, element) {
        return imageContext.hasResource(src, imageElementSettings(element.attrs));
      },
      readCachedImage(src, element) {
        if (imageContext.scope.signal.aborted) return undefined;
        const bytes = imageContext.bytes.get(imageFetchKey(src, imageElementSettings(element.attrs)));
        if (bytes === undefined) return undefined;
        const originClean = imageRequestScope.originClean.get(bytes) ??
          (requestContext.opaqueInitiator !== true && new URL(src).origin === new URL(requestUrl).origin);
        return { bytes, originClean };
      },
      async fetchElementImage(src, element, key) {
        const request = imageContext.acquire(src, { id: element.id, key, settings: imageElementSettings(element.attrs) });
        const bytes = await request.promise;
        if (request.signal.aborted) return null;
        if (bytes === undefined) return undefined;
        const originClean = imageRequestScope.originClean.get(bytes) ??
          (requestContext.opaqueInitiator !== true && new URL(src).origin === new URL(requestUrl).origin);
        return { bytes, originClean };
      },
    }),
    mediaEnv: mediaEnvironmentFor(viewport),
    onDocumentPrepared(session) {
      configureResources(session);
      if (imageContext !== undefined) observeImagePreloads(session, imageContext, notifyPreload);
    },
    onAfterClassic(session, dispatch) {
      configureResources(session);
      if (dispatch !== undefined) enablePreloadEvents(dispatch);
      warmImages(session, 180);
    },
  };
  let tBoot = performance.now();
  // Reuse the pre-boot parse for stylesheet prefetch AND the cors map when
  // the network path owns fetching (the fetchFn-injected path re-parses).
  const earlyCssWork =
    options.resourceCache === undefined
      ? loadResourcesWithTrace(earlyDom, options.fallbackBaseUrl ?? url, fetchForStylesheets, {
          stylesheetsOnly: true,
          stylesheetMedia: mediaEnvironmentFor(viewport),
          ...(earlyCsp !== null && !earlyCsp.empty ? { csp: earlyCsp } : {}),
        })
      : null;
  const boot = await bootFineSession(earlyDom, url, bootOptions);
  tBoot = mark("boot", tBoot);
  enablePreloadEvents(boot.runtime?.dispatchElementEvent ?? null);
  configureResources(boot.session);
  if (options.documentLoadSignal?.aborted) boot.media.dispose();
  else if (boot.cspBlocked !== true) warmImages(boot.session, 48);
  const baseForImages = boot.session.baseUrl;

  let resourceLoader = options.resourceLoader;
  if (fetchForStylesheets !== undefined) {
    const mergedCache = new Map<string, Uint8Array>();
    if (options.resourceCache !== undefined) {
      for (const [k, v] of options.resourceCache) mergedCache.set(k, v);
    }
    if (earlyCssWork !== null) {
      try {
        const early = await stylesheetResult(earlyCssWork, 2500);
        if (early !== null) {
          for (const [k, v] of early.cache) mergedCache.set(k, v);
        }
      } catch {
        // Guest/page code may throw here; swallowed by design.
      }
    }
    const postCssWork = loadResourcesWithTrace(boot.session.dom, url, fetchForStylesheets, {
      stylesheetsOnly: true,
      stylesheetMedia: boot.session.mediaEnvironment ?? mediaEnvironmentFor(viewport),
      shouldFetchStylesheet: (link) => boot.session.linkedStylesheet(link.id) === undefined,
      existing: mergedCache,
      ...(cspRef.current !== null ? { csp: cspRef.current } : {}),
    });
    let postDone: { cache: Map<string, Uint8Array> } | null = null;
    try {
      const loaded = await stylesheetResult(postCssWork, 6000);
      if (loaded !== null) postDone = { cache: new Map(loaded.cache) };
    } catch {
      // Guest/page code may throw here; swallowed by design.
    }
    const cssCache = postDone?.cache ?? mergedCache;
    if (postDone !== null || cssCache.size > 0) {
      const load = cacheLoader(cssCache, baseForImages, resourceSources);
      const prior = options.resourceLoader;
      resourceLoader =
        prior === undefined
          ? load
          : Object.assign((href: string) => load(href) ?? prior(href), {
              source: (href: string) => load.source?.(href) ?? prior.source?.(href),
            });
    }
  }
  tBoot = mark("postCss", tBoot);
  if (resourceLoader !== undefined) {
    boot.session.setExternalSheetLoader(resourceLoader);
  }
  const stylesheetRevision = boot.runtime?.linkedStylesheets?.revision();
  const combinedLoad = makeCombinedImageLoader(resourceLoader, warmImageBytes, baseForImages);
  const restore = options.historyRestore !== undefined && sameDocumentUrl(options.historyRestore.url, url)
    ? options.historyRestore : undefined;
  let anchorTarget: FragmentTarget = null;
  if (!boot.session.hasNavigatedFragment) {
    const target = fragmentTarget(boot.session.dom, fragmentOf(restore?.url ?? url));
    if (restore === undefined && target !== null) {
      const scrolled = boot.session.scrollToFragment(target);
      const root = boot.session.dom.nodes.get(boot.session.dom.root)?.children.find(
        (id) => boot.session.dom.nodes.get(id)?.tag === "html",
      );
      const writingMode = root === undefined ? undefined : boot.session.computed(root)["writingMode"];
      if (!scrolled || ((boot.runtime?.scrollState?.().elements.size ?? 0) === 0 &&
        (writingMode === undefined || writingMode === "horizontal-tb"))) anchorTarget = target;
    } else {
      boot.session.setFragmentTarget(target);
    }
  }
  const scroll = boot.runtime?.scrollState?.();
  const layoutMutationCount = boot.runtime?.mutations();
  const styleEffectRevision = boot.session.styleEffectRevision;
  const layoutStyleEffectRevision = boot.session.layoutStyleEffectRevision;
  const visualRevision = boot.runtime?.visualRevision?.();
  const canvasRevision = boot.runtime?.canvasRevision?.();
  const pumpResourceStamp = imageResourceStamp(warmImageBytes, imageFetch);
  tBoot = mark("prefetchWait", tBoot);
  if (PROFILE) console.error(`[profile] warmBytes=${warmImageBytes.size}`);
  if (options.inlineResourcesOnly && !boot.scripts.mutations && !boot.scripts.externalUrls.length && !boot.scripts.moduleUrls.length &&
      !boot.scripts.error && !boot.scripts.modulesEvaluated && !boot.scripts.scriptsFailed && !warmImageBytes.size && !options.documentLoadSignal?.aborted)
    releaseIdleNetwork("inline");
  const rendered = await renderDom(
    boot.session.dom,
    url,
    viewport,
    { scope: boot.session.fontScope, revision: 0, live: options.keepAlive === true },
    combinedLoad,
    null,
    imageFetch,
    restore?.initialScrollY ?? scroll?.y ?? 0,
    undefined,
    cspRef.current,
    fetchForFonts,
    boot.canvas,
    boot.media,
    boot.session.layoutDamage,
    0,
    undefined,
    undefined,
    boot.session.hasLayoutStyles
      ? boot.session.layoutStyles.bind(boot.session) : undefined,
    scroll,
    anchorTarget,
    options.nativeSurface === true,
    boot.runtime?.styleEffectResolver,
    boot.runtime?.completeWindowLoading !== undefined,
    undefined,
    !boot.scripts.scripts && !boot.scripts.scriptsLoaded && !boot.scripts.modulesEvaluated && !boot.scripts.mutations,
    { version: () => boot.session.geometryEpoch, signal: options.documentLoadSignal,
      owner: boot.session,
      share: !boot.scripts.scripts && !boot.scripts.scriptsLoaded && !boot.scripts.modulesEvaluated && !!rendererGroupOrigin && URL.parse(url)?.origin === rendererGroupOrigin && !options.inlineContext &&
        !options.sandboxTokens && !options.responseHeaders?.["set-cookie"] &&
        !/private|no-store/i.test(options.responseHeaders?.["cache-control"] ?? "") },
  );
  let scrollRevision = rendered.scrollRevision;
  if (scroll !== undefined && boot.runtime?.scrollState?.().revision === scroll.revision &&
      (scroll.x !== rendered.scrollX || scroll.y !== rendered.scrollY)) {
    boot.runtime?.updateDocumentScroll?.(rendered.scrollY, rendered.scrollX);
    scrollRevision = boot.runtime?.scrollState?.().revision ?? scrollRevision;
  }
  mark("renderDom", tBoot);
  const page0 = stampMediaEpoch(finishPage(
    url,
    boot.session.dom,
    rendered,
    viewport,
    boot.scripts,
    started,
    resourceLoader,
    1,
    null,
    imageFetch,
    warmImageBytes,
    fetchForFonts,
    boot.canvas,
    boot.media,
  ), performance.now());
  if (boot.runtime) pendingPaintTiming.set(boot.runtime, resourceTiming.document);
  // RFC 0027: expose the document's policy context on the page — a PARENT
  // context reads it for `frame-src` gating of child navigations; a refused
  // `frame-ancestors` verdict propagates as `cspBlocked`.
  const documentAddressSpace = cspRef.current?.treatsAddressAsPublic === true ? "public" : options.addressSpace;
  const page = withFrameFields(page0, {
    ...(documentAddressSpace === undefined ? {} : { addressSpace: documentAddressSpace }),
    ...(cspRef.current === null ? {} : { csp: cspRef.current }),
    ...(boot.cspBlocked === true ? { cspBlocked: true } : {}),
  // RFC 0038: carry the session's damage store + the input fingerprint so
  // repaints feed the cache and detect global-input changes.
    scrollRevision,
    layoutDamage: boot.session.layoutDamage,
    layoutInputs: layoutInputKey(viewport, rendered.scrollY, rendered.scrollX),
  // RFC 0031: isolation state survives on the page — a parent context reads
  // `coep` to gate this document's iframe subloads; chrome reads `coop`/
  // `crossOriginIsolated` off NavState.
    coep: boot.session.isolation.coep,
    coop: boot.session.isolation.coop,
    ...(reportOnly.coep !== undefined ? { coepReportOnly: reportOnly.coep } : {}),
    ...(reportOnly.coop !== undefined ? { coopReportOnly: reportOnly.coop } : {}),
    ...(options.credentialless === true ? { credentialless: true } : {}),
    originAgentCluster: boot.session.isolation.originAgentCluster,
    crossOriginIsolated: boot.session.isolation.crossOriginIsolated,
    ...(options.documentStream === undefined ? {} : { documentStream: options.documentStream }),
  });
  if (boot.runtime !== undefined && options.keepAlive) {
    return publishTextLayout(withFrameFields(page, {
      layoutMutationCount: layoutMutationCount ?? 0,
      ...(canvasRevision === undefined ? {} : { canvasRevision }),
      styleEffectRevision,
      layoutStyleEffectRevision,
      ...(visualRevision === undefined ? {} : { visualRevision }),
      pumpResourceStamp,
      runtime: boot.runtime,
      ...(stylesheetRevision === undefined ? {} : { stylesheetRevision }),
    }), rendered.scrollRange);
  }
  return page;
}

export function findLinkHref(dom: DomTree, node: NodeId): string | null {
  let current: NodeId | null = node;
  while (current !== null) {
    const item = dom.nodes.get(current);
    if (item === undefined) {
      return null;
    }
    if (item.kind === "element") {
      const attrs = item.attrs;
      if (attrs !== undefined) {
        if (item.tag === "a") {
          const href = attrs.get("href");
          if (href !== undefined && href.trim() !== "" && href.trim() !== "#") {
            return href.trim();
          }
        }
        const dataHref = attrs.get("data-href") ?? attrs.get("data-url") ?? attrs.get("data-target-url");
        if (dataHref !== undefined && dataHref.trim() !== "") {
          return dataHref.trim();
        }
        const role = attrs.get("role");
        if (role === "link") {
          const href = attrs.get("href");
          if (href !== undefined && href.trim() !== "") return href.trim();
        }
      }
    }
    current = item.parent;
  }
  return null;
}

export function resolveNavigationTarget(href: string, baseUrl: string): string {
  const trimmed = href.trim();
  if (trimmed === "" || trimmed === "#") {
    return baseUrl;
  }
  if (/^(https?:\/\/|engine:\/\/|file:\/\/|about:)/i.test(trimmed)) {
    return trimmed;
  }
  if (trimmed.startsWith("//")) {
    try {
      const base = new URL(baseUrl);
      return `${base.protocol}${trimmed}`;
    } catch {
      return `https:${trimmed}`;
    }
  }
  try {
    return new URL(trimmed, baseUrl).href;
  } catch {
    return trimmed;
  }
}

export function tagOf(dom: DomTree, node: NodeId): string | null {
  const item = dom.nodes.get(node);
  if (item === undefined) return null;
  if (item.kind === "element") return item.tag ?? null;
  return item.kind;
}

function maxNodeId(dom: DomTree): number {
  let max = 0;
  for (const id of dom.nodes.keys()) {
    const n = Number(id);
    if (Number.isFinite(n) && n > max) max = n;
  }
  return max;
}

function elementText(dom: DomTree, element: NodeId): string {
  const node = dom.nodes.get(element);
  if (node === undefined) return "";
  if (node.tag === "input" || node.tag === "textarea") return textControlValueOf(dom, node);
  const value = dom.control?.get(element)?.value;
  if (value !== undefined) return value;
  const parts: string[] = [];
  const visit = (id: NodeId): void => {
    const n = dom.nodes.get(id);
    if (n === undefined) return;
    if (n.kind === "text" && n.text !== undefined) {
      parts.push(n.text);
      return;
    }
    for (const child of n.children) visit(child);
  };
  visit(element);
  return parts.join("");
}

export function findEditableNode(dom: DomTree, from: NodeId): NodeId | null {
  let current: NodeId | null = from;
  while (current !== null) {
    const item = dom.nodes.get(current);
    if (item === undefined) return null;
    if (item.kind === "element") {
      if (textControlKind(item) !== undefined) return current;
      if (item.attrs?.has("data-editable")) return current;
    }
    current = item.parent;
  }
  return null;
}

export function setElementText(dom: DomTree, element: NodeId, text: string): DomTree {
  const node = dom.nodes.get(element);
  if (node === undefined || node.kind !== "element") return dom;
  let next = dom;
  if (node.tag === "input") {
    next = withAttribute(next, element, "value", text);
  }
  let textChild: NodeId | null = null;
  for (const child of node.children) {
    const c = next.nodes.get(child);
    if (c?.kind === "text") {
      textChild = child;
      break;
    }
  }
  if (textChild !== null) {
    return withText(next, textChild, text);
  }
  if (node.tag === "input" && text === (node.attrs?.get("value") ?? "")) {
    return next;
  }
  const id = nodeId(maxNodeId(next) + 1);
  const created: DomNode = {
    id,
    kind: "text",
    text,
    children: [],
    parent: null,
  };
  next = withNewNode(next, created);
  next = withAppendChild(next, element, id);
  return next;
}


function hasTimedSurface(dom: DomTree): boolean {
  const media = indexedResourceIds(dom, "mediaIds");
  if (media) return media.length !== 0;
  for (const { tag } of dom.nodes.values()) {
    if (tag === "video" || tag === "audio") return true;
  }
  return false;
}

type PaintResolver = NonNullable<PageState["paintStyleOf"]>;
const viewportIndexes = new WeakMap<FragmentTree, WeakMap<PaintResolver, object>>();
function rememberViewport(tree: FragmentTree, style: PaintResolver, index: object): void {
  let entries = viewportIndexes.get(tree);
  if (!entries) viewportIndexes.set(tree, entries = new WeakMap());
  entries.set(style, index);
}
const scrollLayouts = new WeakMap<FragmentTree, IncrementalLayout>();
const projectedScrolls = new WeakMap<FragmentTree, number>();
export function scrollLayoutStats(page: PageState) {
  const projections = projectedScrolls.get(page.fragmentTree);
  if (projections) return { hits: 0, misses: 0, stores: 0, bypassed: 0, projections };
  const stats = scrollLayouts.get(page.fragmentTree)?.stats;
  return stats && { ...stats, projections: 0 };
}

const pinnedStyles = new WeakMap<NonNullable<PageState["paintStyleOf"]>, boolean>();

export function setPageMemoryBudget(page: PageState, background: boolean): void {
  (page.nativePixels ?? page.softwarePixels)?.setBackground(background);
  if (page.imageBytes instanceof DocumentImageCache) {
    page.imageBytes.setBackground(background);
    if (background && page.imageBytes.shouldTrim) {
      const context = page.imageFetch && imageFetchContexts.get(page.imageFetch);
      trimDocumentImages(page.imageBytes, page.dom, documentBaseUrl(page.dom, page.url), page.viewport, page.csp,
        page.bgImages?.keys() ?? [], context);
    }
  }
  page.media?.setBackground(background);
  const cache = page.layoutDamage?.entries;
  if (cache instanceof LayoutFragmentCache) cache.setBackground(background);
  if (background) {
    page.layoutDamage?.flow?.clear();
    if (page.layoutDamage?.global || !page.runtime) cache?.clear();
    page.styleMemo?.cache.clear();
    projectedScrolls.delete(page.fragmentTree);
    scrollLayouts.delete(page.fragmentTree);
  }
}

export function trimIdleRendering(pages: readonly PageState[]): void {
  const storage = spareRaster?.deref();
  spareRaster = undefined;
  if (storage) releaseRasterStorage(storage);
  trimIdleFonts(pages.map(page => page.documentFonts.scope));
  trimIdleStylesheets();
  trimBackgroundLayouts(pages, false);
}

export function trimBackgroundLayouts(pages: readonly PageState[], shaping = true): void {
  if (shaping && pages.length >= 5) trimDocumentShaping(pages.map(page => page.documentFonts.scope));
  const budget = Math.floor(2048 / Math.max(1, pages.length));
  for (const page of pages) {
    if (page.imageBytes instanceof DocumentImageCache && page.imageBytes.divideBudget(pages.length)) {
      const context = page.imageFetch && imageFetchContexts.get(page.imageFetch);
      trimDocumentImages(page.imageBytes, page.dom, documentBaseUrl(page.dom, page.url), page.viewport, page.csp,
        page.bgImages?.keys() ?? [], context);
    }
    const cache = page.layoutDamage?.entries;
    if (cache instanceof LayoutFragmentCache) cache.trimBackground(budget, page.fragmentTree.fragments);
  }
}

export function releaseLayoutCaches(page: PageState): void {
  page.layoutDamage?.flow?.clear();
  page.layoutDamage?.entries.clear();
  page.styleMemo?.cache.clear();
  projectedScrolls.delete(page.fragmentTree);
  scrollLayouts.delete(page.fragmentTree);
}

const scrollResourcesReady = new WeakMap<NonNullable<PageState["paintStyleOf"]>, boolean>();

function stablePaintInputs(page: PageState, viewport: EngineViewport): boolean {
  const { runtime, paintStyleOf, layoutDamage } = page;
  if (!runtime || !paintStyleOf || page.focus || page.pumpPaintPending || page.needsSurfacePolling ||
      changedViewport(page.viewport, viewport) || page.paintedUiState !== page.dom.uiState ||
      runtime.mutations() !== page.layoutMutationCount || page.visualRevision !== runtime.visualRevision?.() ||
      page.canvasRevision !== runtime.canvasRevision?.() || page.stylesheetRevision !== runtime.linkedStylesheets?.revision() ||
      page.styleEffectRevision !== runtime.navigationDocument.styleEffectRevision ||
      page.documentFonts.revision !== runtime.navigationDocument.fontRevision ||
      page.pumpResourceStamp !== imageResourceStamp(page.imageBytes, page.imageFetch) ||
      layoutDamage?.global || layoutDamage?.content.size || layoutDamage?.structural.size) return false;
  return true;
}

export function refreshFramePixels(page: PageState, viewport: EngineViewport,
  images: ReadonlyMap<NodeId, DecodedImage>): Promise<PageState> | undefined {
  const prior = page.frameImages;
  if (!prior?.size || images.size !== prior.size || page.childImagesChanged || !stablePaintInputs(page, viewport) ||
      page.paintedTextSelection !== page.dom.textSelection || page.media?.frameRevision !== page.mediaFrameRevision ||
      page.media?.textTracks.revision !== page.mediaTextRevision || page.displayList.nextImageFrameMs !== undefined ||
      (page.runtime?.scrollState?.().revision ?? 0) !== (page.scrollRevision ?? 0)) return;
  let changed = false;
  for (const [node, image] of images) {
    const previous = prior.get(node);
    if (!previous || previous.width !== image.width || previous.height !== image.height ||
        page.dom.nodes.get(node)?.tag !== "iframe") return;
    if (image !== previous) changed = true;
  }
  return changed ? fastScrollPaint(withFrameFields(page, { frameImages: images }), viewport, page.scrollY, { mediaFrame: true, childFrame: true })
    : Promise.resolve(page);
}

export function canReuseScrollLayout(page: PageState, viewport: EngineViewport): boolean {
  const { paintStyleOf } = page;
  if (!paintStyleOf || page.frameImages?.size || !stablePaintInputs(page, viewport)) return false;
  const cached = scrollResourcesReady.get(paintStyleOf);
  if (cached !== undefined) return cached;
  const images = indexedResourceIds(page.dom, "imageIds");
  if (images) {
    const ready = images.every(id => page.dom.nodes.get(id)?.tag !== "img" || page.decodedImages?.has(id));
    scrollResourcesReady.set(paintStyleOf, ready);
    return ready;
  }
  for (const node of page.dom.nodes.values()) {
    if (node.tag === "iframe" || node.tag === "object" || node.tag === "embed" ||
        node.tag === "img" && !page.decodedImages?.has(node.id)) {
      scrollResourcesReady.set(paintStyleOf, false);
      return false;
    }
  }
  scrollResourcesReady.set(paintStyleOf, true);
  return true;
}

function updateBitmapCommands(page: PageState, decoded: ReadonlyMap<NodeId, DecodedImage>): DisplayList | undefined {
  const prior = page.decodedImages;
  if (!prior?.size || prior.size !== decoded.size) return;
  const replacements = new Map<DecodedImage, DecodedImage>();
  for (const [id, image] of decoded) {
    const old = prior.get(id);
    if (old === image) continue;
    const tag = page.dom.nodes.get(id)?.tag;
    if (!old || tag !== "canvas" && tag !== "iframe" || old.width !== image.width || old.height !== image.height ||
        old.intrinsicSize || image.intrinsicSize || old.frames || image.frames || old.animation || image.animation ||
        replacements.has(old)) return;
    replacements.set(old, image);
  }
  if (!replacements.size) return;
  if (prior.size > replacements.size) {
    for (const [id, image] of prior) if (replacements.has(image) && decoded.get(id) === image) return;
  }
  const list = page.displayList;
  const commands = replaceImageSources(list.commands, replacements);
  return commands ? { ...list, commands } : undefined;
}

export function fastScrollPaint(
  page: PageState,
  viewport: EngineViewport,
  scrollYInput: number,
  options: {
    readonly pixelRatio?: number;
    readonly quality?: "fast" | "full";
    readonly mediaFrame?: boolean;
    readonly childFrame?: boolean;
    readonly scrollX?: number;
    readonly selectionOnly?: boolean;
    readonly effectStyleNodes?: ReadonlySet<NodeId>;
  } = {},
): Promise<PageState> {
  const started = performance.now();
  const height = viewport.height;
  const width = viewport.width;
  const { dom, focus, csp } = page;
  const dprIn = options.pixelRatio ?? viewport.devicePixelRatio ?? 1;
  const dpr =
    options.quality === "fast"
      ? Math.max(1, Math.min(1.5, Number(dprIn) || 1))
      : Math.max(1, Math.min(3, Number(dprIn) || 1));
  const rootFrag = page.fragmentTree.fragments.get(page.fragmentTree.root);
  const contentHeight = Math.max(
    height,
    page.contentHeight || (rootFrag !== undefined ? Number(rootFrag.box.marginBox.height) : height),
  );
  const scrollY = clampVerticalScroll(page, height, scrollYInput);
  const scroll = page.runtime?.scrollState?.();
  const scrollX = clampHorizontalScroll(page, width, options.scrollX ?? scroll?.x ?? page.scrollX ?? 0);
  let resumed: FragmentTree | undefined;
  const deferredTop = page.fragmentTree.deferredTop;
  const deferredBottom = page.fragmentTree.deferredBottom;
  if ((deferredTop !== undefined || deferredBottom !== undefined) &&
      (scrollY + height + 96 >= (deferredTop ?? Infinity) || scrollY - 96 <= (deferredBottom ?? -Infinity) ||
       focus || dom.uiState?.focus || dom.uiState?.target !== undefined || dom.textSelection?.size || scroll?.elements?.size ||
       width !== page.viewport.width || height !== page.viewport.height)) {
    const style = page.paintStyleOf;
    if (style && !options.effectStyleNodes && !options.selectionOnly && !scrollX && !page.scrollX &&
        !scroll?.elements?.size && !dom.control?.size && !dom.uiState?.focus && dom.uiState?.target === undefined &&
        !dom.textSelection?.size && !page.frameImages?.size && !page.decodedImages?.size && !page.bgImages?.size &&
        !page.videoScene && !page.effectPaintSnapshot && !page.documentFonts.revision &&
        canReuseScrollLayout(page, viewport)) {
      const index = viewportIndexes.get(page.fragmentTree)?.get(style);
      resumed = resumeViewport(page.fragmentTree, dom, style, {
        viewportWidth: px(width), viewportHeight: px(height), shaper: pipelineShaperFor(page.documentFonts.scope),
        scrollY, previousScrollY: page.scrollY, textRangeGeometry: true, deferGlyphs: true,
      }, !!index && scrollScenes.has(index), renderTracing ? () => traceRenderPhase("viewport-shared", started, performance.now()) : undefined);
      if (renderTracing) traceRenderPhase(resumed ? "viewport-resume" : "viewport-fallback", started, performance.now());
    }
    if (!resumed) {
      page.runtime?.updateDocumentScroll?.(scrollY, scrollX);
      return repaintPage(page, viewport, focus, scrollY, { scrollX });
    }
  }
  const scrollChanged = scrollX !== (page.scrollX ?? 0) || scrollY !== page.scrollY ||
    (scroll !== undefined && scroll.revision !== (page.scrollRevision ?? 0));
  if (scroll !== undefined && (scroll.x !== scrollX || scroll.y !== scrollY)) {
    page.runtime?.updateDocumentScroll?.(scrollY, scrollX);
  }
  const mediaEnv = mediaEnvironmentFor(viewport);
  page.runtime?.updateViewport?.(mediaEnv, scrollY);
  const styleEffectRevision = page.runtime?.navigationDocument.styleEffectRevision;
  const layoutMutationCount = page.runtime?.mutations();
  const layoutStyleEffectRevision = page.runtime?.navigationDocument.layoutStyleEffectRevision;
  const visualRevision = page.runtime?.visualRevision?.();
  const canvasRevision = page.runtime?.canvasRevision?.();
  const styleEffects = options.effectStyleNodes !== undefined;
  const stable = !styleEffects && !changedViewport(page.viewport, viewport) && page.paintedUiState === page.dom.uiState &&
    page.runtime !== undefined && layoutMutationCount === page.layoutMutationCount &&
    page.styleEffectRevision === styleEffectRevision && page.layoutStyleEffectRevision === layoutStyleEffectRevision &&
    page.stylesheetRevision === page.runtime.linkedStylesheets?.revision() &&
    page.documentFonts.revision === page.runtime.navigationDocument.fontRevision &&
    !page.layoutDamage?.global && !page.layoutDamage?.content.size && !page.layoutDamage?.structural.size;
  let styleOf = styleEffects ? page.runtime?.layoutStyles?.(mediaEnv, scrollY).compute :
    stable || options.mediaFrame === true || options.selectionOnly === true ? page.paintStyleOf : undefined;
  if (styleOf === undefined && page.runtime?.navigationDocument.hasLayoutStyles) {
    styleOf = page.runtime?.layoutStyles?.(mediaEnv, scrollY).compute ?? page.paintStyleOf;
  }
  if (styleOf === undefined) {
    const sheets = documentStylesheets(page.dom, page.loader, mediaEnv, page.csp ?? null);
    const origins = sheets.map((_, i) => (i === 0 ? ("ua" as const) : ("author" as const)));
    styleOf = createComputedStyleResolver(page.dom, sheets, { width, height }, origins, undefined, {
      documentBaseUrl: documentBaseUrl(page.dom, page.frame.url),
      ...browserFontPreferences,
      characterWidthRatio: characterWidthRatioFor(page.documentFonts.scope),
      normalLineHeight: normalLineHeightFor(page.documentFonts.scope),
      ...(mediaEnv.prefersColorScheme === undefined ? {} : { prefersColorScheme: mediaEnv.prefersColorScheme }),
      ...(csp == null ? {} : {
        inlineStyleAllowed: (node: DomNode) => csp.checkInline("style", { text: node.attrs?.get("style") ?? "" }, "attr").allowed,
      }),
    });
    styleOf = page.runtime?.styleEffectResolver?.(styleOf) ?? styleOf;
  }
  let effectPaintSnapshot: PageState["effectPaintSnapshot"] = styleOf === page.paintStyleOf ? page.effectPaintSnapshot : null;
  if (options.effectStyleNodes !== undefined && page.paintStyleOf !== undefined) {
    const base = page.effectPaintSnapshot?.base ?? page.paintStyleOf;
    const styles = new Map(page.effectPaintSnapshot?.styles);
    for (const node of options.effectStyleNodes) styles.set(node, styleOf(node));
    effectPaintSnapshot = { base, styles };
    styleOf = node => styles.get(node) ?? base(node);
  }
  const decoded = new Map(page.decodedImages ?? []);
  if (canvasRevision !== page.canvasRevision && page.canvases) {
    for (const [id, bitmap] of page.canvases.bitmaps()) decoded.set(id, bitmap);
    page.canvases.imageBox.current = decoded;
  }
  const audio = page.media?.audioPlayback() ?? [];
  page.media?.applyFrames(decoded);
  // RFC 0013: iframe frame bitmaps composite through the same image channel.
  if (page.frameImages !== undefined) {
    for (const [n, img] of page.frameImages) {
      if (img !== undefined) decoded.set(n, img);
    }
  }
  const bgImages = page.bgImages ?? new Map<string, DecodedImage>();
  const imageBySrc = (src: string) => bgImages.get(src);
  let fragmentTree = resumed ?? page.fragmentTree;
  const { imageFailureKeys } = page;
  const checkPinned = (options.mediaFrame !== true && options.selectionOnly !== true && !styleEffects) || scrollChanged;
  let hasViewportPinned = !checkPinned ? false : stable ? fragmentTree.viewportPinned ?? pinnedStyles.get(styleOf) : undefined;
  if (hasViewportPinned === undefined) {
    hasViewportPinned = false;
    for (const [id, node] of page.dom.nodes) {
      if (node.kind !== "element") continue;
      const pos = styleOf(id)["position"];
      if (pos === "fixed" || pos === "sticky") {
        hasViewportPinned = true;
        break;
      }
    }
    if (stable) pinnedStyles.set(styleOf, hasViewportPinned);
  }
  if (hasViewportPinned) {
    const entries = page.layoutDamage?.entries;
    const reduced = entries instanceof LayoutFragmentCache && entries.background;
    const reusable = stable && !reduced && !page.frameImages?.size && !page.needsSurfacePolling && page.paintStyleOf === styleOf;
    const projected = reusable && page.canvasRevision === canvasRevision && page.visualRevision === visualRevision &&
      page.pumpResourceStamp === imageResourceStamp(page.imageBytes, page.imageFetch)
      ? projectScrollLayout(fragmentTree, scrollX, scrollY, scroll?.elements) : undefined;
    if (projected) {
      projectedScrolls.set(projected, (projectedScrolls.get(fragmentTree) ?? 0) + 1);
      fragmentTree = projected;
    } else {
      const incremental = reusable ? scrollLayouts.get(fragmentTree) ?? {
        entries: new LayoutFragmentCache(32768), epoch: 0, clean: () => true, stats: { hits: 0, misses: 0, stores: 0, bypassed: 0 },
      } : undefined;
      fragmentTree = layout(page.dom, styleOf, {
        ...(incremental ? { incremental } : {}),
        shaper: pipelineShaperFor(page.documentFonts.scope),
        viewportWidth: px(width),
        viewportHeight: px(height),
        clipMaxY: height + 80,
        scrollX,
        scrollY,
        ...(scroll !== undefined ? { scrollOffsets: scroll.elements } : {}),
        imageOf: (id) => {
          const node = dom.nodes.get(id);
          const failed = node?.tag === "img" && imageFailureKeys?.get(id) === imageRequestKey(node, dom);
          return decoded.get(id) ?? (failed ? BROKEN_IMAGE : undefined);
        },
      });
      if (incremental) scrollLayouts.set(fragmentTree, incremental);
    }
  } else if (scrollChanged && scroll !== undefined && (scroll.elements.size || fragmentTree.scrollOffsets?.size)) {
    fragmentTree = Object.freeze({ ...fragmentTree, scrollOffsets: scroll.elements });
  }
  const mediaOverlay = captionPainter(page.media, page.documentFonts.scope);
  const mediaTextRevision = page.media?.textTracks.revision;
  const mediaFrameRevision = page.media?.frameRevision;
  const editFocus = textControlFocus(dom, focus);
  const canReuseLayers = canvasRevision === page.canvasRevision && options.effectStyleNodes !== undefined && page.paintStyleOf !== undefined && !scrollChanged &&
    options.mediaFrame !== true && page.needsSurfacePolling !== true && page.mediaTextRevision === mediaTextRevision &&
    page.mediaFrameRevision === mediaFrameRevision && (page.displayList.nextImageFrameMs === undefined ||
      documentMediaTime(page) < page.displayList.nextImageFrameMs);
  const retained = canReuseLayers ? resampleOpacityLayers(page.displayList, options.effectStyleNodes, page.paintStyleOf, styleOf) : undefined;
  const refreshVideo = !scrollChanged && options.mediaFrame && !options.childFrame && !styleEffects && page.media &&
    (!page.videoScene || videoSceneRasters.get(page.videoScene)?.dpr === dpr) &&
    page.mediaTextRevision === mediaTextRevision && page.paintedTextSelection === dom.textSelection &&
    page.paintedUiState === dom.uiState && !page.childImagesChanged && canvasRevision === page.canvasRevision &&
    (page.displayList.nextImageFrameMs === undefined || documentMediaTime(page) < page.displayList.nextImageFrameMs) &&
    !changedViewport(page.viewport, viewport);
  const video = refreshVideo ? page.media?.videoPresentation(audio) : undefined;
  const priorVideo = video && page.decodedImages?.get(video.node);
  const videoCommand = priorVideo && video && (!page.videoScene || video.playback.track.key === page.videoScene.track) &&
    priorVideo.width === video.image.width && priorVideo.height === video.image.height &&
    decoded.get(video.node) === video.image && page.media?.canReuseVideoScene(video.playback.track.key, page.decodedImages)
    ? page.videoScene ? videoSceneCommand(page.displayList, priorVideo)
      : page.displayList.commands.find(command => command.op === "image" && command.src === priorVideo)
    : undefined;
  const updatedVideo = videoCommand && video ? {
    ...page.displayList,
    commands: page.displayList.commands.map(command => command.op === "image" && command.src === priorVideo ? { ...command, src: video.image } : command),
  } : undefined;
  const updatedBitmaps = stable && !updatedVideo && !scrollChanged && options.mediaFrame && !page.videoScene &&
    (canvasRevision !== page.canvasRevision || options.childFrame) && !page.childImagesChanged && !page.needsSurfacePolling &&
    !focus && page.paintStyleOf === styleOf && page.paintedTextSelection === dom.textSelection &&
    page.visualRevision === visualRevision && page.mediaFrameRevision === mediaFrameRevision &&
    page.mediaTextRevision === mediaTextRevision && page.displayList.nextImageFrameMs === undefined &&
    page.pumpResourceStamp === imageResourceStamp(page.imageBytes, page.imageFetch)
    ? updateBitmapCommands(page, decoded) : undefined;
  let viewportIndex: object | undefined;
  if (stable && scrollChanged && page.paintStyleOf === styleOf && (!hasViewportPinned || projectedScrolls.has(fragmentTree))) {
    viewportIndex = viewportIndexes.get(page.fragmentTree)?.get(styleOf) ?? {};
    rememberViewport(fragmentTree, styleOf, viewportIndex);
  }
  const positions = viewportIndex && !hasViewportPinned && !scrollX && !scroll?.elements?.size && !focus &&
    !dom.uiState?.focus && !dom.textSelection?.size && !page.videoScene && !decoded.size && !page.bgImages?.size &&
    !page.needsSurfacePolling && !mediaOverlay && !styleEffects && !page.effectPaintSnapshot &&
    page.visualRevision === visualRevision && page.canvasRevision === canvasRevision && !page.documentFonts.revision
    ? scrollScenes.get(viewportIndex) : undefined;
  const reusedScene = positions?.get(scrollY)?.deref();
  if (reusedScene && renderTracing) console.error("[shia-scroll-shared]", scrollY);
  const fullDisplayList = reusedScene ?? updatedVideo ?? updatedBitmaps ?? retained ?? paint(
    fragmentTree,
    styleOf,
    (node) => decoded.get(node),
    {
      dom: page.dom,
      ...(viewportIndex ? { viewportIndex } : {}),
      clipMaxY: height,
      scrollX,
      scrollY,
      imageBySrc,
      devicePixelRatio: Number(viewport.devicePixelRatio ?? 1) || 1,
      controlOf: controlChromeOf(page.dom),
      ...(editFocus === undefined ? {} : { editFocus }),
      mediaTimeMs: documentMediaTime(page),
      ...(page.imageAnimationEpochs === undefined ? {} : { imageAnimationEpochs: page.imageAnimationEpochs }),
      ...(mediaOverlay === undefined ? {} : { mediaOverlay }),
      viewport: { x: px(0), y: px(0), width: px(width), height: px(height) },
    },
  );
  const displayList = reusedScene ?? updatedVideo ?? clipDisplayListToViewport(fullDisplayList, height, width);
  if (positions && !reusedScene && !displayList.textInputArea && fullDisplayList.nextImageFrameMs === undefined &&
      displayList.commands.length <= 8192 && !displayList.commands.some(c => c.op === "image" || c.op === "tile" || c.op === "push-layer")) {
    if (positions.size >= 8) positions.delete(positions.keys().next().value!);
    positions.set(scrollY, new WeakRef(displayList));
  }
  const overlayFocus = editFocus === undefined ? focus : null;
  const newFocusRect = overlayFocus === null ? null : focusOverlayBounds(fragmentTree, dom, overlayFocus, scrollY, scrollX);
  const focusStyle = overlayFocus === null ? undefined : styleOf(overlayFocus.nodeId);
  const decorate = focusDecorator(fragmentTree, dom, overlayFocus, scrollY, dpr, scrollX, focusStyle);
  const nativeSurface = page.nativePixels !== undefined;
  const scene = updatedVideo && page.videoScene ? page.videoScene : nativeSurface || options.mediaFrame === true
    ? renderVideoScene(page.media, displayList, width, height, dpr, page.videoScene, newFocusRect, decorate)
    : undefined;
  const pixels = prepareFramePixels(displayList, width, height, dpr, page, newFocusRect, decorate, nativeSurface, scene !== undefined,
    false, stable && !scene && !page.videoScene && scrollX === (page.scrollX ?? 0) && !focus ? scrollY - page.scrollY : 0);
  page.media?.composeVideoFrames(nativeSurface ? scene?.track : undefined);
  const frame = toFrame(
    page.url,
    page.title,
    width,
    height,
    pixels,
    performance.now() - started,
    page.scripts,
    page.frameRev + 1,
    audio,
    scrollX,
    page.contentWidth ?? width,
  );
  const next = withFrameFields(page, {
    videoScene: scene,
    ...(mediaTextRevision === undefined ? {} : { mediaTextRevision }),
    ...(mediaFrameRevision === undefined ? {} : { mediaFrameRevision }),
    fragmentTree,
    paintStyleOf: styleOf,
    effectPaintSnapshot: effectPaintSnapshot ?? null,
    ...(styleEffects && styleEffectRevision !== undefined && layoutStyleEffectRevision !== undefined && layoutMutationCount !== undefined
      ? { styleEffectRevision, layoutStyleEffectRevision, layoutMutationCount } : {}),
    ...(styleEffects && visualRevision !== undefined ? { visualRevision } : {}),
    ...(canvasRevision === undefined ? {} : { canvasRevision }),
    paintedTextSelection: dom.textSelection,
    displayList: fullDisplayList,
    get pngBytes() { return pixels.png; },
    get raster() { return pixels.raster; },
    get paintDamage() { return pixels.damage; },
    ...(nativeSurface ? { nativePixels: pixels } : { softwarePixels: pixels }),
    scrollX,
    scrollY,
    scrollRevision: page.runtime?.scrollState?.().revision ?? page.scrollRevision ?? 0,
    contentHeight,
    frameRev: page.frameRev + 1,
    frame,
    viewport,
    decodedImages: decoded,
    bgImages,
  });
  const stamped = page.mediaEpoch === undefined ? next : stampMediaEpoch(next, page.mediaEpoch);
  return Promise.resolve(styleEffects || scrollChanged ? publishTextLayout(stamped) : stamped);
}

export async function repaintPage(
  page: PageState,
  viewport: EngineViewport,
  focus: EditFocus | null = page.focus,
  scrollY: number = page.scrollY ?? 0,
  options: {
    readonly frameImages?: ReadonlyMap<NodeId, DecodedImage>;
    readonly liveMedia?: boolean;
    readonly deferImageReplacement?: boolean;
    readonly scrollX?: number;
    readonly anchorTarget?: FragmentTarget;
  } = {},
): Promise<PageState> {
  page.runtime?.updateViewport?.(mediaEnvironmentFor(viewport), scrollY);
  const layoutMutationCount = page.runtime?.mutations();
  const styleEffectRevision = page.runtime?.navigationDocument.styleEffectRevision;
  const layoutStyleEffectRevision = page.runtime?.navigationDocument.layoutStyleEffectRevision;
  const visualRevision = page.runtime?.visualRevision?.();
  const canvasRevision = page.runtime?.canvasRevision?.();
  const pumpResourceStamp = imageResourceStamp(page.imageBytes, page.imageFetch);
  const stylesheetRevision = page.runtime?.linkedStylesheets?.revision();
  const started = performance.now();
  const epoch = page.mediaEpoch ?? started;
  const imageBytes = page.imageBytes ?? new Map<string, Uint8Array>();
  const combinedLoad = makeCombinedImageLoader(page.loader, imageBytes, page.url);
  const imageFetch = makeCachingImageFetch(page.imageFetch, imageBytes, page.url);
  const liveMedia = options.liveMedia === true || page.media?.hasOpenVideoSource() === true;
  const frameImages = options.frameImages ?? page.frameImages;
  const damage = page.layoutDamage;
  const liveScroll = page.runtime?.scrollState?.();
  const scrollX = options.scrollX ?? liveScroll?.x ?? page.scrollX ?? 0;
  const nextLayoutInputs = layoutInputKey(viewport, scrollY, scrollX);
  const uiChanged = page.paintedUiState !== page.dom.uiState;
  if (damage !== undefined && (page.layoutInputs !== nextLayoutInputs || uiChanged)) {
    // Viewport/scroll/dpr moved — every cached boundary's external inputs
    // changed; bump the epoch so the entries can never hit.
    damage.epoch += 1;
  }
  const rendered = await renderDom(
    page.dom,
    page.url,
    viewport,
    page.documentFonts,
    combinedLoad,
    focus,
    imageFetch,
    scrollY,
    frameImages,
    page.csp ?? null,
    page.fontFetch,
    page.canvases ?? null,
    page.media ?? null,
    damage,
    documentMediaTime({ mediaEpoch: epoch }, started),
    uiChanged ? undefined : page.styleMemo,
    { page, deferResourceWait: liveMedia, deferImageReplacement: options.deferImageReplacement === true },
    (liveMedia || page.runtime?.navigationDocument.hasLayoutStyles)
      ? page.runtime?.layoutStyles : undefined,
    { ...liveScroll, x: scrollX },
    options.anchorTarget ?? null,
    page.nativePixels !== undefined,
    page.runtime?.styleEffectResolver,
    false, undefined, false,
    page.runtime && { version: () => page.runtime!.navigationDocument.geometryEpoch },
  );
  const next = finishPage(
    page.url,
    page.dom,
    rendered,
    viewport,
    page.scripts,
    started,
    page.loader,
    page.frameRev + 1,
    focus,
    imageFetch,
    imageBytes,
    page.fontFetch,
    page.canvases,
    page.media,
    page,
  );
  page.runtime?.updateViewport?.(mediaEnvironmentFor(viewport), rendered.scrollY);
  if (liveScroll !== undefined && page.runtime?.scrollState?.().revision === liveScroll.revision &&
      (liveScroll.x !== rendered.scrollX || liveScroll.y !== rendered.scrollY)) {
    page.runtime?.updateDocumentScroll?.(rendered.scrollY, rendered.scrollX);
  }
  const carried =
    frameImages !== undefined ? withFrameFields(next, { frameImages }) : next;
  const withCsp =
    page.csp !== undefined ? withFrameFields(carried, { csp: page.csp }) : carried;
  const withIso = carryIsolation(page, withCsp);
  const withDamage = damage === undefined ? withIso : withFrameFields(withIso, {
    layoutDamage: damage, layoutInputs: nextLayoutInputs,
  });
  const withRuntime = page.runtime !== undefined
    ? withFrameFields(withDamage, {
        runtime: page.runtime, layoutMutationCount: layoutMutationCount ?? 0, pumpResourceStamp,
        ...(canvasRevision === undefined ? {} : { canvasRevision }),
        ...(styleEffectRevision === undefined ? {} : { styleEffectRevision }),
        ...(layoutStyleEffectRevision === undefined ? {} : { layoutStyleEffectRevision }),
        ...(visualRevision === undefined ? {} : { visualRevision }),
        ...(stylesheetRevision === undefined ? {} : { stylesheetRevision }),
      }) : withDamage;
  return publishTextLayout(stampMediaEpoch(withRuntime, epoch), rendered.scrollRange);
}

/** Carry a page's RFC 0031 isolation state onto a rebuilt PageState. */
function carryIsolation(from: PageState, to: PageState): PageState {
  return withFrameFields(to, {
    ...(from.addressSpace !== undefined ? { addressSpace: from.addressSpace } : {}),
    ...(from.coep !== undefined ? { coep: from.coep } : {}),
    ...(from.coop !== undefined ? { coop: from.coop } : {}),
    ...(from.coepReportOnly !== undefined ? { coepReportOnly: from.coepReportOnly } : {}),
    ...(from.coopReportOnly !== undefined ? { coopReportOnly: from.coopReportOnly } : {}),
    ...(from.credentialless === true ? { credentialless: true } : {}),
    ...(from.originAgentCluster !== undefined
      ? { originAgentCluster: from.originAgentCluster }
      : {}),
    ...(from.crossOriginIsolated !== undefined
      ? { crossOriginIsolated: from.crossOriginIsolated }
      : {}),
  });
}

export async function applyTextEdit(
  page: PageState,
  element: NodeId,
  text: string,
  viewport: EngineViewport,
  focusInput: Omit<EditFocus, "nodeId"> | null = null,
): Promise<PageState> {
  const focus =
    focusInput === null
      ? null
      : normalizeFocus(
          {
            nodeId: element,
            caret: focusInput.caret,
            selStart: focusInput.selStart,
            selEnd: focusInput.selEnd,
          },
          text.length,
        );
  const liveText = page.runtime?.replaceText?.(
    element, text, focus === null ? undefined : { start: focus.selStart, end: focus.selEnd },
  );
  if (liveText !== undefined && liveText !== null) {
    return repaintPage(page, viewport, focus === null ? null : normalizeFocus(focus, liveText.length));
  }
  const dom = setElementText(page.dom, element, text);
  const started = performance.now();
  const epoch = page.mediaEpoch ?? started;
  const imageBytes = page.imageBytes ?? new Map<string, Uint8Array>();
  const combinedLoad = makeCombinedImageLoader(page.loader, imageBytes, page.url);
  const imageFetch = makeCachingImageFetch(page.imageFetch, imageBytes, page.url);
  const rendered = await renderDom(
    dom,
    page.url,
    viewport,
    page.documentFonts,
    combinedLoad,
    focus,
    imageFetch,
    page.scrollY ?? 0,
    page.frameImages,
    page.csp ?? null,
    page.fontFetch,
    page.canvases ?? null,
    page.media ?? null,
    undefined,
    documentMediaTime({ mediaEpoch: epoch }, started),
    page.styleMemo,
    undefined,
    undefined,
    { x: page.scrollX ?? 0, revision: page.scrollRevision ?? 0, elements: page.fragmentTree.scrollOffsets },
    null,
    page.nativePixels !== undefined,
    undefined,
    false,
    page.imageAnimationEpochs,
  );
  const finished = finishPage(
    page.url,
    dom,
    rendered,
    viewport,
    page.scripts,
    started,
    page.loader,
    page.frameRev + 1,
    focus,
    page.imageFetch ?? imageFetch,
    imageBytes,
    page.fontFetch,
    page.canvases,
    page.media,
    page,
  );
  const carried =
    page.frameImages !== undefined ? withFrameFields(finished, { frameImages: page.frameImages }) : finished;
  const withCsp =
    page.csp !== undefined ? withFrameFields(carried, { csp: page.csp }) : carried;
  const withIso = carryIsolation(page, withCsp);
  // Editing must not kill the live runtime — guest listeners/activation stay.
  const withRuntime = page.runtime !== undefined ? withFrameFields(withIso, { runtime: page.runtime }) : withIso;
  return stampMediaEpoch(withRuntime, epoch);
}

export async function applyFocus(page: PageState, focus: EditFocus | null): Promise<PageState> {
  const textLen =
    focus === null ? 0 : elementText(page.dom, focus.nodeId).length;
  const nextFocus = focus === null ? null : normalizeFocus(focus, textLen);
  return repaintPage(page, page.viewport, nextFocus);
}

function textControlFocus(dom: DomTree, focus: EditFocus | null): EditFocus | undefined {
  const node = focus === null ? undefined : dom.nodes.get(focus.nodeId);
  return focus !== null && node !== undefined && textControlKind(node) !== undefined ? focus : undefined;
}

export function hitTestPage(
  page: PageState, x: number, y: number, resolveCaret = false, resolveContentPoint = false,
): (NonNullable<ReturnType<typeof hitTest>> & { contentPoint?: { x: number; y: number } }) | null {
  const documentX = x + (page.scrollX ?? 0);
  const documentY = y + (page.scrollY ?? 0);
  const styleOf = page.paintStyleOf;
  if (styleOf === undefined) return hitTest(page.fragmentTree, documentX, documentY);
  return hitTestPaintBounds(page.fragmentTree, styleOf, documentX, documentY, page.dom, resolveCaret, resolveContentPoint,
    viewportIndexes.get(page.fragmentTree)?.get(styleOf));
}

export function clampHorizontalScroll(page: PageState, viewportWidth: number, offset: number): number {
  const minimum = page.minScrollX ?? 0;
  const maximum = Math.max(0, (page.contentWidth ?? viewportWidth) - viewportWidth + minimum);
  return clampScrollOffset(offset, minimum, maximum);
}

export function clampVerticalScroll(page: PageState, viewportHeight: number, offset: number): number {
  const minimum = page.minScrollY ?? 0;
  const maximum = Math.max(0, page.contentHeight - viewportHeight + minimum);
  return clampScrollOffset(offset, minimum, maximum);
}

export function editableHitFromPoint(
  page: PageState, x: number, y: number,
  hit: ReturnType<typeof hitTest> = hitTestPage(page, x, y),
): EditableHit | null {
  const scrollY = page.scrollY ?? 0;
  const scrollX = page.scrollX ?? 0;
  if (hit === null) return null;
  const control = page.dom.nodes.get(hit.node);
  if (control?.tag === "select" && control.attrs?.has("multiple") !== true && !(Number(control.attrs?.get("size")) > 1)) {
    if (controlDisabled(control, page.dom)) return null;
    const options = selectOptions(page.dom, control);
    const selected = selectDisplayOption(page.dom, control, options);
    return {
      nodeId: String(control.id),
      tag: "select",
      value: selected === undefined ? "" : String(selected.id),
      x: hit.x - scrollX,
      y: hit.y - scrollY,
      width: hit.width,
      height: hit.height,
      multiline: false,
      password: false,
      dir: editableDirectionOf(page.dom, control.id),
      choices: options.map((option) => ({
        id: String(option.id),
        label: optionLabel(page.dom, option),
        disabled: controlDisabled(option, page.dom),
        selected: option.id === selected?.id,
      })),
    };
  }
  const editable = findEditableNode(page.dom, hit.node);
  if (editable === null) return null;
  const node = page.dom.nodes.get(editable);
  if (node === undefined || node.kind !== "element") return null;
  const box = editable === hit.node ? hit : fragmentBorderBox(page.fragmentTree, editable) ?? hit;
  const tag = node.tag ?? "div";
  const value = elementText(page.dom, editable);
  const password = textControlKind(node) === "password";
  const caret = editable !== hit.node || hit.caret === undefined ? undefined
    : password ? Array.from(value).slice(0, hit.caret).join("").length : hit.caret;
  return {
    nodeId: String(editable),
    tag,
    value,
    x: box.x - scrollX,
    y: box.y - scrollY,
    width: Math.max(box.width, 40),
    height: Math.max(box.height, 24),
    multiline: tag === "textarea" || node.attrs?.get("data-editable") === "multiline",
    password,
    ...(caret === undefined ? {} : { caret }),
    choices: null,
    dir: editableDirectionOf(page.dom, editable),
  };
}

function parseResponseDocument(
  bytes: Uint8Array,
  documentBytes: Parameters<typeof decodeHtmlDocument>[1],
  contentType: string | undefined,
): DomTree | null {
  const xmlType = navigationXmlContentType(contentType);
  if (xmlType === undefined) return parseHtml(bytes, { documentBytes: documentBytes ?? {} });
  const decoded = decodeXmlDocument(bytes, contentType);
  return parseNavigationXmlTree(decoded.text, xmlType, decoded.encoding);
}

function combineLoadSignals(first: AbortSignal | undefined, second: AbortSignal | undefined): AbortSignal | undefined {
  if (first === undefined || second === undefined) return first ?? second;
  return AbortSignal.any([first, second]);
}

function bindNavigationFetch(fetchBytes: FetchFn, signal: AbortSignal | undefined): FetchFn {
  if (signal === undefined) return fetchBytes;
  return async url => {
    signal.throwIfAborted();
    let stop!: () => void;
    const aborted = new Promise<never>((_, reject) => {
      stop = () => {
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : new DOMException("Navigation aborted", "AbortError"));
      };
      signal.addEventListener("abort", stop, { once: true });
    });
    try {
      return await Promise.race([fetchBytes(url), aborted]);
    } finally {
      signal.removeEventListener("abort", stop);
    }
  };
}

export async function loadPage(
  target: string,
  options: LoadPageOptions | FetchFn = {},
): Promise<PageState | null> {
  const opts: LoadPageOptions =
    typeof options === "function" ? { fetchFn: options } : options;
  opts.navigationSignal?.throwIfAborted();
  const viewport = normalizeViewport(opts.viewport, undefined, opts.viewportMinEdge ?? 200);
  const runScripts = opts.runScripts ?? true;
  const nativeSurface = opts.nativeSurface === true;
  const resourceTiming = new ResourceTimingTimeline();
  const trimmed = target.trim();
  const networkBase =
    trimmed === "" ||
    trimmed === HOME_URL ||
    trimmed === "about:home" ||
    trimmed === "engine://home" ||
    trimmed === "/"
      ? HOME_URL
      : trimmed;
  // RFC 0010: prefer the SESSION's shared stack — its cookie jar and HTTP
  // cache survive navigation. A caller-supplied fetchFn (tests) still wins.
  const network = opts.network ?? (opts.fetchFn === undefined ? createPageNetwork(networkBase) : null);
  // When the session stack exists, leave `fetchFn` UNDEFINED so
  // renderHtmlEngine builds its own gated subresource channel (no-cors mode,
  // destination map, lazy COEP ref). A bare adapter here would shadow that
  // channel and silently drop CORP/mixed-content/destination semantics.
  const fetchFn: FetchFn | undefined =
    opts.fetchFn === undefined ? undefined : bindNavigationFetch(opts.fetchFn,
      combineLoadSignals(opts.navigationSignal, opts.documentLoadSignal));
  const fetchOpt = fetchFn !== undefined ? { fetchFn } : {};
  const sessionOpts = {
    initiallyHidden: opts.initiallyHidden === true,
    ...(opts.sessionHost !== undefined ? { sessionHost: opts.sessionHost } : {}),
    ...(opts.historyRestore !== undefined ? { historyRestore: opts.historyRestore } : {}),
    ...(opts.credentialless === true ? { credentialless: true } : {}),
    ...(opts.storage !== undefined ? { storage: opts.storage } : {}),
    ...(opts.storageForDocument !== undefined ? { storageForDocument: opts.storageForDocument } : {}),
    ...(opts.sandboxTokens !== undefined ? { sandboxTokens: opts.sandboxTokens } : {}),
    ...(opts.frameLookup !== undefined ? { frameLookup: opts.frameLookup } : {}),
    ...(opts.onBeforeDocumentCommit !== undefined ? { onBeforeDocumentCommit: opts.onBeforeDocumentCommit } : {}),
    ...(opts.documentLoadSignal === undefined ? {} : { documentLoadSignal: opts.documentLoadSignal }),
  };
  const documentOpts = {
    ...fetchOpt,
    runScripts,
    nativeSurface,
    ...(network !== null ? { network } : {}),
    ...(opts.keepAlive === true ? { keepAlive: true } : {}),
    ...sessionOpts,
  };

  const about = aboutPage(trimmed);
  if (about !== null) return renderHtmlEngine(about, trimmed, viewport, { ...documentOpts, runScripts: false });

  if (
    trimmed === "" ||
    trimmed === HOME_URL ||
    trimmed === "about:home" ||
    trimmed === "engine://home" ||
    trimmed === "/"
  ) {
    return renderHtmlEngine(HOME_HTML, HOME_URL, viewport, documentOpts);
  }

  if (trimmed === DEMO_URL || trimmed === "engine://demo") {
    return renderHtmlEngine(DEMO_HTML, DEMO_URL, viewport, documentOpts);
  }

  if (trimmed === LIVE_URL || trimmed === "engine://live") {
    return renderHtmlEngine(LIVE_HTML, LIVE_URL, viewport, documentOpts);
  }

  if (trimmed === FONTS_URL || trimmed === "engine://fonts") {
    const html = FONTS_HTML.replaceAll("{{FONT_STACK}}", pipelinePrimaryFontName());
    return renderHtmlEngine(html, FONTS_URL, viewport, documentOpts);
  }

  if (trimmed === FORM_URL || trimmed === "engine://form") {
    return renderHtmlEngine(FORM_HTML, FORM_URL, viewport, documentOpts);
  }

  if (trimmed.startsWith("file://")) {
    const url = new URL(trimmed).href;
    const filePath = fileURLToPath(url);
    const bytes = readFileSync(filePath);
    const xmlType = /\.svg$/i.test(filePath) ? "image/svg+xml" :
      /\.(?:xht|xhtml)$/i.test(filePath) ? "application/xhtml+xml" : undefined;
    const document = parseResponseDocument(bytes, {}, xmlType);
    return renderHtmlEngine(document ?? errorPageHtml(url, "Malformed XML document"), url, viewport, {
      ...documentOpts,
      runScripts: document !== null && runScripts,
      ...(xmlType !== undefined && document !== null ? { responseHeaders: { "content-type": xmlType } } : {}),
    });
  }

  if (!/^(https?:\/\/|engine:\/\/)/i.test(trimmed)) {
    const asPath = resolve(trimmed);
    if (existsSync(asPath)) {
      return loadPage(pathToFileURL(asPath).href, opts);
    }
    if (trimmed.includes("<") && trimmed.includes(">")) {
      return renderHtmlEngine(trimmed, "engine://inline", viewport, documentOpts);
    }
    return loadPage(`https://${trimmed}`, opts);
  }

  let rootBytes: Uint8Array | undefined;
  let streamedDom: DomTree | undefined;
  const bilibiliHome = isBilibiliHomeUrl(trimmed);
  const byteOptions = (url: string, headers: Readonly<Record<string, string>> | undefined) => {
    const parent = opts.parentDocumentEncoding;
    const inherited = parent !== undefined && parent.origin !== "null" && URL.canParse(url) &&
      new URL(url).origin === parent.origin && (opts.sandboxTokens?.has("allow-same-origin") ?? true) &&
      (headers === undefined || new CspContext(cspFromHeaders(headers), url).allowsSandbox("allow-same-origin"))
      ? parent.encoding : undefined;
    return {
      contentType: headers?.["content-type"],
      ...(inherited === undefined ? {} : { inherited }),
      ...(headers === undefined ? { fallback: "UTF-8" as const } : {}),
    };
  };
  let documentUrl = trimmed;
  // RFC 0027: the navigation response's headers feed the document's CSP
  // (content-security-policy + -report-only entries).
  let navHeaders: Readonly<Record<string, string>> | undefined;
  let addressSpace: AddressSpace | undefined;
  let streamingImages: {
    images: DocumentImages;
    responsePolicyCount: number;
    earlyHead?: NetworkEarlyHints;
    commitTiming: () => void;
  } | undefined;
  const discardResponseImages = (): void => {
    streamingImages?.images.scope.setActive(false);
    streamingImages = undefined;
  };
  const prepareResponseImages = (
    head: ImageResponseContext,
    csp: CspContext,
    links: readonly ReadonlyMap<string, string>[],
    early = false,
  ) => {
    const samples: Parameters<ResourceTimingTimeline["report"]>[0][] = [];
    let timingCommitted = !early;
    const imageSignal = combineLoadSignals(opts.navigationSignal, opts.documentLoadSignal);
    const images = createDocumentImages({
      url: head.url,
      policy: responseImagePolicy(csp, head),
      reportTiming: sample => {
        if (timingCommitted) resourceTiming.report(sample);
        else if (samples.length < 250) samples.push(sample);
      },
      ...(network === null ? {} : { network }),
      ...(opts.fetchFn === undefined ? {} : { fetchFn: opts.fetchFn }),
      ...(imageSignal === undefined ? {} : { navigationSignal: imageSignal }),
    });
    startResponseImagePreloads(images, links, viewport, csp, early);
    return { images, responsePolicyCount: csp.policies.length, commitTiming() {
      timingCommitted = true;
      for (const sample of samples) resourceTiming.report(sample);
      samples.length = 0;
    } };
  };
  const canPreloadFromResponseHead = (opts.ancestorOrigins?.length ?? 0) === 0 && opts.embeddingDestination === undefined &&
    (opts.onNavResponse === undefined || opts.canPreloadFromResponseHead?.() === true);
  const stylesheetPlan = (
    dom: DomTree, head: ImageResponseContext, csp: CspContext,
    sources: Map<string, ResourceSource>, reportTiming: ResourceTimingTimeline["report"],
  ) => {
    const policy = documentReferrerPolicy(dom, head.headers["referrer-policy"]);
    const requests = collectStylesheetRequestSettings(dom, head.url, policy, csp);
    const blocking = new Set(discoverSubresources(dom, head.url, {
      stylesheetsOnly: true, stylesheetMedia: mediaEnvironmentFor(viewport), csp,
    }));
    const elementRequests = new Set<string>();
    for (const [url, settings] of requests) {
      if (settings !== null && blocking.has(url)) continue;
      elementRequests.add(url);
      if (settings === null) blocking.delete(url);
    }
    const opaque = !csp.allowsSandbox("allow-same-origin");
    const quirks = dom.nodes.get(dom.root)?.documentMode === "quirks";
    const space: AddressSpace | undefined = csp.treatsAddressAsPublic ? "public" : head.addressSpace;
    const coep = parseCoep(head.headers["cross-origin-embedder-policy"]);
    const coepReportOnly = readIsolationReportOnlyPolicies(head.headers, head.url).coep;
    return {
      blocking,
      elementRequests,
      key: (url: string) => JSON.stringify([head.url, policy, opaque, quirks, space, coep, coepReportOnly, requests.get(url),
        csp.policies.map(entry => [entry.source, entry.reportOnly, [...entry.directives]])]),
      fetch: opts.fetchFn === undefined && network !== null
        ? networkStackToFetchFn(withCoepReportOnly(network, coepReportOnly), {
            initiator: head.url,
            resourceTiming: reportTiming,
            initiatorType: "link",
            destination: "style",
            mode: "no-cors",
            credentials: "include",
            requestFor: url => requests.get(url) ?? undefined,
            ...(policy === undefined ? {} : { referrerPolicy: policy }),
            allowRedirect: (_requested, target) => allowedStylesheetUrl(csp, target, true) !== undefined,
            acceptResponse: (requested, response) => {
              const source = stylesheetResponseSource(response, head.url, { opaque, quirks, cors: requests.get(requested)?.mode === "cors" });
              if (source === undefined) return false;
              sources.set(requested, source);
              return true;
            },
            ...(opaque ? { opaqueInitiator: true } : {}),
            ...(space === undefined ? {} : { initiatorAddressSpace: space }),
            ...(coep === "unsafe-none" ? {} : { initiatorCoep: coep }),
          })
        : fetchFn,
    };
  };
  const earlyStylesheets = new Map<string, {
    key: string;
    abort: AbortController;
    result: Promise<Uint8Array | undefined>;
  }>();
  const earlyStyleSources = new Map<string, ResourceSource>();
  const earlyStyleTimings: Parameters<ResourceTimingTimeline["report"]>[0][] = [];
  const discardEarlyStylesheets = (): void => {
    for (const { abort } of earlyStylesheets.values()) abort.abort();
    earlyStylesheets.clear();
  };
  const watchStylesheetHead = (head: ImageResponseContext): ((chunk: Uint8Array) => void) => {
    const prefixLimit = 32768;
    let prefix: Uint8Array | undefined = new Uint8Array(1024);
    let length = 0;
    return (chunk) => {
      if (prefix === undefined) return;
      const count = Math.min(chunk.byteLength, prefixLimit - length);
      if (length + count > prefix.byteLength) {
        const next = new Uint8Array(Math.min(prefixLimit, Math.max(prefix.byteLength * 2, length + count)));
        next.set(prefix.subarray(0, length));
        prefix = next;
      }
      prefix.set(chunk.subarray(0, count), length);
      const previousLength = length;
      length += count;
      const sniffingLimitReached = previousLength < 1024 && length >= 1024;
      if (!sniffingLimitReached && length < prefixLimit && !prefix.subarray(Math.max(0, previousLength - 1), length).includes(0x3e)) return;
      const dom = parseCompletedHtmlHead(prefix.subarray(0, length), byteOptions(head.url, head.headers));
      if (dom !== undefined || length === prefixLimit) prefix = undefined;
      if (dom === undefined) return;
      const csp = documentCsp(dom, head.url, head.headers, opts.sandboxTokens);
      const plan = stylesheetPlan(dom, head, csp, earlyStyleSources, timing => earlyStyleTimings.push(timing));
      if (plan.fetch === undefined) return;
      for (const url of plan.blocking) {
        const abort = new AbortController();
        const signal = combineLoadSignals(opts.navigationSignal, abort.signal);
        earlyStylesheets.set(url, { key: plan.key(url), abort, result: plan.fetch(url, signal) });
      }
    };
  };
  const onEarlyHints = (head: NetworkEarlyHints | null): void => {
    if (head === null) {
      discardResponseImages();
      return;
    }
    const links = responseImagePreloads(head.headers["link"]);
    if (links.length === 0) return;
    const csp = documentCsp(parseHtml(new Uint8Array()), head.url, head.headers, opts.sandboxTokens);
    streamingImages = { ...prepareResponseImages(head, csp, links, true), earlyHead: head };
  };
  // RFC 0040: populated when the document streamed in — wire-byte counters
  // and how many partial-DOM snapshots the incremental parser produced.
  let documentStream: PageState["documentStream"];
  try {
    if (opts.navigationResponse !== undefined) {
      const response = opts.navigationResponse;
      if (opts.onNavResponse !== undefined && (await opts.onNavResponse(response)) !== "page") return null;
      if (response.ok) {
        rootBytes = response.body;
        documentUrl = response.url || trimmed;
        navHeaders = response.headers;
        addressSpace = response.addressSpace;
      }
    } else if (network !== null) {
      const formAction = opts.formActionPolicy !== undefined ? CspContext.fromFormActionSnapshot(opts.formActionPolicy) : null;
      if (formAction !== null) bindFormActionReporter(formAction, network, opts.opaqueInitiator === true, opts.initiatorAddressSpace);
      // RFC 0010: the document fetch IS a navigation — destination=document,
      // mode=navigate, initiator=the referring document. The session stack's
      // owned redirect loop means `res.url` is where we actually landed.
      resourceTiming.document.record("requestStart");
      const navReq = {
        url: trimmed,
        // RFC 0029: child-context navigations declare destination "iframe"
        // (Fetch Metadata §4.3 — the true Sec-Fetch-Dest for frames) so
        // baseline mixed-content can BLOCK them while top-level navigations
        // stay exempt. `ancestorOrigins` is only set for frame loads.
        destination: opts.embeddingDestination ?? (opts.ancestorOrigins !== undefined ? "iframe" : "document"),
        mode: "navigate" as const,
        ...(canPreloadFromResponseHead ? { onEarlyHints } : {}),
        ...(opts.navigationSignal === undefined ? {} : { signal: opts.navigationSignal }),
        ...(opts.navigationReferrer !== undefined ? { referrer: opts.navigationReferrer } : {}),
        ...(opts.redirectLimit !== undefined ? { redirectLimit: opts.redirectLimit } : {}),
        ...(opts.onNavigationRedirect !== undefined ? { handoffRedirect: opts.onNavigationRedirect } : {}),
        ...(opts.method !== undefined ? { method: opts.method } : {}),
        ...(opts.body !== undefined ? { body: new TextEncoder().encode(opts.body) } : {}),
        ...(opts.contentType !== undefined
          ? { headers: { "content-type": opts.contentType } }
          : {}),
        ...(opts.initiator !== undefined ? { initiator: opts.initiator } : {}),
        ...(opts.opaqueInitiator === true ? { opaqueInitiator: true as const } : {}),
        ...(opts.initiatorAddressSpace !== undefined ? { initiatorAddressSpace: opts.initiatorAddressSpace } : {}),
        ...(opts.navigationFromDocument === true ? { navigationFromDocument: true } : {}),
        ...(formAction === null ? {} : { cache: "no-store" }),
        ...(formAction !== null || opts.allowNavigationRedirect !== undefined ? {
          allowRedirect: (url: string) => (formAction?.checkFormAction(url, true).allowed ?? true) &&
            (opts.allowNavigationRedirect?.(url) ?? true),
        } : {}),
        ...(opts.initiatorCoep !== undefined
          ? { initiatorCoep: opts.initiatorCoep }
          : {}),
        ...(opts.initiatorCoepReportOnly !== undefined ? { initiatorCoepReportOnly: opts.initiatorCoepReportOnly } : {}),
        ...(opts.credentialless === true ? { credentiallessIframe: true } : {}),
        ...(opts.referrerPolicy !== undefined
          ? { referrerPolicy: opts.referrerPolicy }
          : {}),
      };
      const stackStreaming =
        (network as { requestStream?: unknown }).requestStream !== undefined
          ? (network as {
              requestStream(r: typeof navReq): Promise<import("@browser-engine/guest").StreamingNetworkResponse>;
            })
          : null;
      if (stackStreaming !== null) {
        const streaming = await traceRenderSpan("navigation-response-headers", () => stackStreaming.requestStream(navReq));
        resourceTiming.document.record("responseStart");
        const head = {
          url: streaming.url || trimmed,
          status: streaming.status,
          ok: streaming.ok,
          headers: streaming.headers,
          body: new Uint8Array(),
          ...(streaming.addressSpace !== undefined ? { addressSpace: streaming.addressSpace } : {}),
          ...(streaming.setCookieHeaders !== undefined ? { setCookieHeaders: streaming.setCookieHeaders } : {}),
        };
        const mime = mimeEssence(head.headers["content-type"]);
        if (head.ok && head.status !== 204 && head.status !== 205 &&
            (mime === "text/html" || mime === "application/xhtml+xml") && canPreloadFromResponseHead &&
            !/^\s*attachment(?:\s|;|$)/i.test(head.headers["content-disposition"] ?? "")) {
          const finalLinks = responseImagePreloads(head.headers["link"]);
          if (streamingImages !== undefined || finalLinks.length !== 0) {
            const csp = documentCsp(parseHtml(new Uint8Array()), head.url, head.headers, opts.sandboxTokens);
            if (streamingImages?.earlyHead !== undefined && canReuseEarlyImages(streamingImages.earlyHead, head)) {
              streamingImages.images.configure(responseImagePolicy(csp, head), head.url);
              streamingImages.responsePolicyCount = csp.policies.length;
              startResponseImagePreloads(streamingImages.images, finalLinks, viewport, csp);
            } else {
              discardResponseImages();
              if (finalLinks.length !== 0) streamingImages = prepareResponseImages(head, csp, finalLinks);
            }
          }
        } else {
          discardResponseImages();
        }
        const onChunk = head.ok && canPreloadFromResponseHead && opts.fetchFn === undefined && !bilibiliHome &&
          head.status !== 204 && head.status !== 205 && mime === "text/html" &&
          !/^\s*attachment(?:\s*;|$)/i.test(head.headers["content-disposition"] ?? "")
          ? watchStylesheetHead(head) : undefined;
        // A response can veto the commit — Content-Disposition: attachment
        // routes to the download path and the navigation evaporates. The veto
        // consumes `res.body` for the saved file, so drain the wire first.
        if (opts.onNavResponse !== undefined || navigationXmlContentType(head.headers["content-type"]) !== undefined) {
          const payload = await traceRenderSpan("navigation-response-body", () => streaming.collect(onChunk));
          opts.navigationSignal?.throwIfAborted();
          const full = { ...head, body: payload };
          const verdict = await opts.onNavResponse?.(full) ?? "page";
          if (verdict !== "page") {
            discardResponseImages();
            discardEarlyStylesheets();
            return null;
          }
          if (full.ok) {
            rootBytes = payload;
            documentUrl = full.url !== "" ? full.url : trimmed;
            navHeaders = full.headers;
            addressSpace = full.addressSpace;
            documentStream = {
              received: payload.byteLength,
              total: streaming.totalBytes,
              snapshots: 0,
              nodes: 0,
            };
          }
        } else if (head.ok) {
          documentUrl = head.url !== "" ? head.url : trimmed;
          const parser = IncrementalHtmlParser.forTree({ documentBytes: byteOptions(documentUrl, head.headers) });
          const parts: Uint8Array[] | undefined = bilibiliHome ? [] : undefined;
          for await (const chunk of streaming.bodyStream) {
            parser.write(chunk);
            onChunk?.(chunk);
            parser.pollTree();
            parts?.push(chunk);
          }
          streamedDom = parser.finishTree();
          if (parts !== undefined) rootBytes = Buffer.concat(parts, parser.receivedBytes);
          navHeaders = head.headers;
          addressSpace = head.addressSpace;
          documentStream = {
            received: parser.receivedBytes,
            total: streaming.totalBytes,
            snapshots: parser.snapshots,
            nodes: streamedDom.nodes.size,
          };
        }
      } else {
        const res = await traceRenderSpan("navigation-response", () => network.request(navReq));
        if (opts.onNavResponse !== undefined && (await opts.onNavResponse(res)) !== "page") {
          return null;
        }
        if (res.ok) {
          rootBytes = res.body;
          documentUrl = res.url !== "" ? res.url : trimmed;
          navHeaders = res.headers;
          addressSpace = res.addressSpace;
        }
      }
    } else {
      rootBytes = await (fetchFn ?? defaultFetch)(trimmed);
    }
  } catch (error: unknown) {
    discardResponseImages();
    discardEarlyStylesheets();
    opts.navigationSignal?.throwIfAborted();
    if (error instanceof NetworkRedirectBlocked) return null;
    if (error instanceof NetworkCertificateError) {
      const target = new URL(error.url);
      target.username = "";
      target.password = "";
      target.hash = "";
      return renderHtmlEngine(errorPageHtml(target.href, error.message, error), target.href, viewport, {
        ...fetchOpt,
        ...sessionOpts,
        runScripts: false,
        nativeSurface,
        responseHeaders: { "content-security-policy": "sandbox" },
      });
    }
    const message = error instanceof Error ? error.message : String(error);
    return renderHtmlEngine(errorPageHtml(trimmed, message), trimmed, viewport, {
      ...fetchOpt,
      ...sessionOpts,
      runScripts: false,
      nativeSurface,
    });
  }
  resourceTiming.document.record("responseEnd");
  if (rootBytes === undefined && streamedDom === undefined) {
    discardResponseImages();
    discardEarlyStylesheets();
    return renderHtmlEngine(
      errorPageHtml(trimmed, "failed to fetch (network, timeout, or non-OK HTTP status)"),
      trimmed,
      viewport,
      { ...fetchOpt, ...sessionOpts, runScripts: false, nativeSurface, ...(network !== null ? { network } : {}) },
    );
  }
  const contentType = navHeaders?.["content-type"];
  const documentBytes = byteOptions(documentUrl, navHeaders);
  if (bilibiliHome && rootBytes !== undefined && isBilibiliRiskCaptcha(decodeHtmlDocument(rootBytes, documentBytes).text)) {
    const fallback = bilibiliHomeShellUrl(trimmed);
    try {
      const alt = await (network !== null
          ? (url: string) => networkStackToFetchFn(network)(url, opts.navigationSignal)
        : (fetchFn ?? defaultFetch))(fallback);
      if (alt !== undefined) {
        const altHtml = decodeHtmlDocument(alt, documentBytes).text;
        if (!isBilibiliRiskCaptcha(altHtml) && alt.byteLength > rootBytes.byteLength) {
          discardResponseImages();
          if (navHeaders?.["link"] !== undefined) {
            const { link: _link, ...headers } = navHeaders;
            navHeaders = headers;
          }
          rootBytes = alt;
          streamedDom = undefined;
          documentUrl = fallback;
        }
      }
    } catch {
      // Guest/page code may throw here; swallowed by design.
    }
  }
  const viewer = rootBytes === undefined || (opts.embeddingDestination === undefined && !imageResourceType(mimeEssence(contentType))) ? undefined
    : embeddedViewer(rootBytes, documentUrl, contentType);
  const provisionalDom = viewer?.dom ?? streamedDom ?? (rootBytes === undefined ? null :
    parseResponseDocument(rootBytes, documentBytes, contentType));
  if (provisionalDom === null) {
    discardResponseImages();
    discardEarlyStylesheets();
    return renderHtmlEngine(errorPageHtml(documentUrl, "Malformed XML document"), documentUrl, viewport, {
      ...fetchOpt,
      ...sessionOpts,
      runScripts: false,
      nativeSurface,
      ...(network !== null ? { network } : {}),
    });
  }
  if (documentStream !== undefined) documentStream = { ...documentStream, nodes: provisionalDom.nodes.size };
  const baseUrl = documentBaseUrl(provisionalDom, documentUrl);
  // Stylesheet preload counts as a subresource fetch from this document —
  // carry it as initiator so Referer/SameSite/Fetch-Site derive correctly.
  // RFC 0031: the document's COEP is ALREADY known from its response headers
  // (boot hasn't run) — the preload channel is gated by it too.
  const navCsp = documentCsp(provisionalDom, documentUrl, navHeaders, opts.sandboxTokens);
  let images = streamingImages?.images;
  if (streamingImages !== undefined && (streamingImages.images.url !== documentUrl ||
      streamingImages.responsePolicyCount !== navCsp.policies.length)) {
    discardResponseImages();
    images = undefined;
  }
  if (images === undefined && navHeaders !== undefined &&
      !/^\s*attachment(?:\s|;|$)/i.test(navHeaders["content-disposition"] ?? "") &&
      (opts.ancestorOrigins === undefined || navCsp.checkAncestors(opts.ancestorOrigins))) {
    const mime = mimeEssence(contentType);
    const links = mime === "text/html" || mime === "application/xhtml+xml" || mime === ""
      ? responseImagePreloads(navHeaders["link"]) : [];
    if (links.length !== 0) {
      images = prepareResponseImages({ url: documentUrl, headers: navHeaders,
        ...(addressSpace === undefined ? {} : { addressSpace }) }, navCsp, links).images;
    }
  }
  const resourceSources = new Map<string, ResourceSource>();
  const plan = stylesheetPlan(provisionalDom, {
    url: documentUrl, headers: navHeaders ?? {}, ...(addressSpace === undefined ? {} : { addressSpace }),
  }, navCsp, resourceSources, resourceTiming.report);
  try {
    opts.navigationSignal?.throwIfAborted();
    streamingImages?.commitTiming();
    if (earlyStylesheets.size > 0) {
      for (const [url, request] of earlyStylesheets) {
        if (plan.blocking.has(url) && request.key === plan.key(url)) continue;
        request.abort.abort();
        earlyStylesheets.delete(url);
      }
    }
    const fetchStylesheet = plan.fetch === undefined ? undefined : async (url: string) => {
      const early = earlyStylesheets.get(url);
      if (early === undefined) return plan.fetch!(url, opts.navigationSignal);
      const result = await early.result;
      const source = earlyStyleSources.get(url);
      if (source !== undefined) resourceSources.set(url, source);
      return result;
    };
    const resourceLoad = await traceRenderSpan("navigation-stylesheets", () =>
      loadResourceUrlsWithTrace(plan.blocking, fetchStylesheet));
    opts.navigationSignal?.throwIfAborted();
    for (const timing of earlyStyleTimings) if (earlyStylesheets.has(timing.name)) resourceTiming.report(timing);
    const load = cacheLoader(resourceLoad.cache, baseUrl, resourceSources, plan.elementRequests);
    const local = nativeSurface && !images && !viewer && !plan.blocking.size && !plan.elementRequests.size &&
      !opts.embeddingDestination ? localResourcePlan(provisionalDom) : undefined;
    if (local === "static") releaseIdleNetwork();
    return await renderHtmlEngine(provisionalDom, documentUrl, viewport, {
      ...documentOpts,
      inlineResourcesOnly: local === "inline",
      resourceTiming,
      loadExternalSheet: load,
      resourceLoader: load,
      resourceCache: resourceLoad.cache,
      ...(images === undefined ? {} : { images }),
      ...(viewer?.image === undefined ? {} : { documentImage: viewer.image }),
      resourceSources,
      ...(navHeaders !== undefined ? { responseHeaders: navHeaders } : {}),
      ...(addressSpace !== undefined ? { addressSpace } : {}),
      ...(opts.ancestorOrigins !== undefined ? { ancestorOrigins: opts.ancestorOrigins } : {}),
      ...(opts.openerInfo !== undefined ? { openerInfo: opts.openerInfo } : {}),
      ...(documentStream !== undefined ? { documentStream } : {}),
    });
  } catch (error) {
    discardEarlyStylesheets();
    images?.scope.setActive(false);
    throw error;
  }
}

function isBilibiliHomeUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (!/(^|\.)bilibili\.com$/i.test(u.hostname)) return false;
    const path = u.pathname.replace(/\/+$/, "") || "/";
    return path === "/" || path === "/index.html" || path === "/index.htm";
  } catch {
    return false;
  }
}

function bilibiliHomeShellUrl(url: string): string {
  try {
    const u = new URL(url);
    u.pathname = "/index.html";
    u.search = "";
    u.hash = "";
    return u.href;
  } catch {
    return "https://www.bilibili.com/index.html";
  }
}

function isBilibiliRiskCaptcha(html: string): boolean {
  return (
    html.includes("验证码_哔哩哔哩") ||
    html.includes("risk-captcha") ||
    html.includes("window._riskdata_") ||
    html.includes("v_voucher")
  );
}

export async function loadHtmlDocument(
  html: string,
  url = "engine://upload",
  viewportInput?: EngineViewport,
  options: {
    readonly documentMode?: DocumentMode;
    readonly runScripts?: boolean;
    readonly keepAlive?: boolean;
    readonly initiallyHidden?: boolean;
    readonly nativeSurface?: boolean;
    readonly sessionHost?: NavigationHost;
    readonly historyRestore?: HistoryRestoreState;
    readonly onBeforeDocumentCommit?: (commit: DocumentCommit) => void | Promise<void>;
    readonly documentLoadSignal?: AbortSignal;
    readonly credentialless?: boolean;
    readonly network?: BrowserNetworkStack;
    readonly storage?: SessionStorageBag;
    readonly storageForDocument?: (url: string) => SessionStorageBag | Promise<SessionStorageBag>;
    readonly sandboxTokens?: ReadonlySet<string>;
    readonly inheritedCsp?: CspContext;
    readonly fallbackBaseUrl?: string;
    readonly inlineContext?: InlineDocumentContext;
    readonly addressSpace?: AddressSpace;
    readonly frameLookup?: FrameLookup;
    /** Embedded contexts legitimately render at iframe sizes (<200px). */
    readonly viewportMinEdge?: number;
    /** RFC 0027: response headers of a synthetic/in-memory navigation —
     *  `content-security-policy*` entries apply like a network response. */
    readonly responseHeaders?: Readonly<Record<string, string>>;
    /** RFC 0027: ancestor origins for `frame-ancestors` (embedded docs). */
    readonly ancestorOrigins?: readonly string[];
    /** RFC 0031: opener identity for synthetic loads — the document's own
     *  COOP (from `responseHeaders`) can sever `window.opener` pre-script. */
    readonly openerInfo?: OpenerPolicyInfo;
  } | boolean = true,
): Promise<PageState> {
  const viewport = normalizeViewport(
    viewportInput,
    undefined,
    typeof options === "boolean" ? 200 : (options.viewportMinEdge ?? 200),
  );
  const opts = typeof options === "boolean" ? { runScripts: options } : options;
  const source = opts.documentMode === undefined ? html
    : parseHtmlText(html, { documentMode: opts.documentMode });
  return renderHtmlEngine(source, url, viewport, {
    ...(opts.runScripts !== undefined ? { runScripts: opts.runScripts } : {}),
    ...(opts.keepAlive === true ? { keepAlive: true } : {}),
    initiallyHidden: opts.initiallyHidden === true,
    ...(opts.nativeSurface === true ? { nativeSurface: true } : {}),
    ...(opts.sessionHost !== undefined ? { sessionHost: opts.sessionHost } : {}),
    ...(opts.historyRestore !== undefined ? { historyRestore: opts.historyRestore } : {}),
    ...(opts.onBeforeDocumentCommit !== undefined ? { onBeforeDocumentCommit: opts.onBeforeDocumentCommit } : {}),
    ...(opts.documentLoadSignal === undefined ? {} : { documentLoadSignal: opts.documentLoadSignal }),
    ...(opts.credentialless === true ? { credentialless: true } : {}),
    ...(opts.network !== undefined ? { network: opts.network } : {}),
    ...(opts.storage !== undefined ? { storage: opts.storage } : {}),
    ...(opts.storageForDocument !== undefined ? { storageForDocument: opts.storageForDocument } : {}),
    ...(opts.sandboxTokens !== undefined ? { sandboxTokens: opts.sandboxTokens } : {}),
    ...(opts.inheritedCsp !== undefined ? { inheritedCsp: opts.inheritedCsp } : {}),
    ...(opts.fallbackBaseUrl !== undefined ? { fallbackBaseUrl: opts.fallbackBaseUrl } : {}),
    ...(opts.inlineContext === undefined ? {} : { inlineContext: opts.inlineContext }),
    ...(opts.addressSpace !== undefined ? { addressSpace: opts.addressSpace } : {}),
    ...(opts.frameLookup !== undefined ? { frameLookup: opts.frameLookup } : {}),
    ...(opts.responseHeaders !== undefined ? { responseHeaders: opts.responseHeaders } : {}),
    ...(opts.ancestorOrigins !== undefined ? { ancestorOrigins: opts.ancestorOrigins } : {}),
    ...(opts.openerInfo !== undefined ? { openerInfo: opts.openerInfo } : {}),
  });
}
