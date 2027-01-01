/**
 * @browser-engine/cli
 *
 * Command-line entry point and the pipeline *wiring layer*. The
 * `render <html> -o out.png` command drives the full parse → cascade → layout →
 * paint → **backend** pipeline (task 3.11; see `./render.ts`).
 *
 * Two invocation modes (dispatched in {@link runCli}):
 *   - `browser-engine render <input.html> -o <out.png>` — render a document to a
 *     PNG screenshot through the whole pipeline (Requirement 14.1).
 *   - `browser-engine wpt [wpt-root] [--limit N] [--json]` — run WPT-format
 *     tests against the engine.
 *   - `browser-engine wpt-subsets [manifest-dir] [--wpt-root path] [--json]` —
 *     run maintained WPT subset manifests and enforce their pass-count baselines.
 *   - `browser-engine` (no subcommand) — run the Phase 0 / constitution check
 *     gate and print its status (the historical default behaviour).
 *
 * Phase 0 (task 1.10): this package wires "input → each stage's IR" (see
 * `./pipeline.ts`) and aggregates the three constitution check types — WPT
 * subset, reftest suite, differential harness — plus the empty-pipeline
 * invariant into a single pass/fail gate (see `./checks.ts`). Running the gate
 * prints the status and exits non-zero only if a check fails, so CI can gate on
 * it. With the implemented Phase 1 stages and the empty WPT/reftest baselines,
 * the gate is green — the EXPECTED state (Requirement 12.5).
 */
export const PACKAGE_NAME = "@browser-engine/cli" as const;

// ---- §7.2 render-pipeline queries (wired, Phase 0 stages throw) -----------
export {
  qDom,
  qSheets,
  qComputed,
  qLayout,
  qPaint,
  SourceBytes,
  type NodeRef,
  type Url,
} from "./pipeline.js";

// ---- Phase 0 check gate (WPT + reftest + differential + empty pipeline) ----
export {
  checkDifferential,
  checkEmptyPipeline,
  checkReftests,
  checkWptSubset,
  checkWptRegressionGate,
  formatStatus,
  runPhase0Checks,
  statusForCommit,
  PHASE0_REFTESTS,
  PHASE0_WPT_SUBSET,
  type CheckResult,
  type Commit,
  type CommitStatus,
  type Phase0Status,
  type ReftestBaseline,
} from "./checks.js";

import { pathToFileURL } from "node:url";

import { formatStatus, runPhase0Checks } from "./checks.js";
import { runRender } from "./render.js";
import { runWptCommand } from "./wpt-run.js";
import { runWptSubsetsCommand } from "./wpt-subsets-run.js";

// ---- §3.11 render command (full parse → … → paint → backend → PNG) --------
export {
  renderHtmlToPng,
  renderFileToPng,
  renderUrlToPng,
  surfaceSizeFor,
  parseRenderArgs,
  formatStageTrace,
  formatResourceTrace,
  runRender,
  DEFAULT_CANVAS_WIDTH,
  DEFAULT_CANVAS_HEIGHT,
  type RenderResult,
  type RenderOptions,
  type ResourceTrace,
} from "./render.js";
export {
  StageTraceCollector,
  createStageTraceCollector,
  type PipelineStage,
  type StageTrace,
  type StageTraceEvent,
  type StageTraceSummary,
} from "./stage-trace.js";

export {
  collectStylesheets,
  type SheetLoader,
} from "./stylesheets.js";
export {
  collectImages,
  collectImagesAsync,
  warmDecodeImageBytes,
  collectFirstImageNodes,
  imagePreloadSource,
  imageSourceCandidates,
  imageRequestKey,
  isResourceImageElement,
  isSvgImageElement,
  svgImageHref,
  parseSrcset,
  parseSizes,
  tryDecode,
  setImageDecodeBackground,
  decodeDataUrl,
  type ImageLoader,
  type AsyncImageLoader,
  type ImageSourceContext,
  type LoadedImage,
  type ImageLoadFailure,
  type DeferredImageBytes,
  type DeferredImageRequest,
  type SrcsetCandidate,
} from "./images.js";
export { embeddedSvgImageHref, serializeSvgImage, svgComputedAttributes, svgGeometryViewport, svgImageUsedSize } from "./svg-style.js";
export {
  loadResources,
  loadResourcesWithTrace,
  loadResourceUrlsWithTrace,
  discoverSubresources,
  resolveUrl,
  cacheLoader,
  defaultFetch,
  documentBaseUrl,
  documentReferrerPolicy,
  headerReferrerPolicy,
  referrerPolicyToken,
  collectStylesheetRequestSettings,
  collectCrossoriginSettings,
  collectSubresourceDestinations,
  type FetchFn,
  type ResourceCache,
  type ResourceSource,
  type ResourceLoadEvent,
  type ResourceLoadResult,
} from "./loader.js";
export {
  pipelineShaper,
  pipelineShaperFor,
  characterWidthRatioFor,
  normalLineHeightFor,
  browserFontPreferences,
  pipelineFontRegistry,
  pipelineRasterSource,
  pipelineFaceTable,
  pipelinePrimaryFontName,
  pipelineFaces,
  pipelineBoldFaces,
} from "./fonts.js";
export {
  layoutWithWebFonts,
  prepareWebFonts,
  pendingWebFonts,
  registerFontFaces,
  registerFontFacesSync,
  webFontRevision,
  type WebFontEvent,
  type WebFontOptions,
} from "./webfonts.js";

// ---- M3: the live document session (DOM mutation → incremental re-render) ---
export {
  LiveSession,
  LiveDom,
  qLiveSheets,
  qLiveComputed,
  qLiveLayout,
  qLivePaint,
  withText,
  withAttribute,
  withRemoveAttribute,
  withNewNode,
  withAppendChild,
} from "./live.js";

// ---- M4: fine-grained incremental session (per-node inputs, O(changed) recalc) ---
export {
  FineSession,
  FineExternalSheets,
  NodeStruct,
  NodeAttrs,
  DocRoot,
  LayoutDamage,
  qFineSheets,
  qFineComputed,
  qFineLayoutStyle,
  qFineLayout,
  qFinePaint,
} from "./fine.js";
export type { DomMutation, DomMutationSink, LayoutDamageStore } from "./fine.js";
export { isXhtmlMimeType, navigationXmlContentType, parseNavigationXmlTree, parseXhtmlTree } from "./xml-document.js";

// ---- M3.2: scripting bridge (real V8 JavaScript drives the DOM) ------------
export { runScript, buildDocumentApi, type ScriptResult } from "./script.js";

// ---- WPT testharness-compatible runner (real conformance format) -----------
export { runWptHarness, type WptReport, type WptSubtest } from "./wpt.js";

// ---- Official WPT suite importer (ingests a real wpt/ checkout) -------------
export {
  runWptHtml,
  runWptScriptFile,
  runWptDirectory,
  runWptFile,
  runWptFiles,
  collectWptTests,
  extractScripts,
  type WptSuiteReport,
  type WptSuiteOptions,
  type ResourceResolver,
} from "./wpt-suite.js";
export {
  parseWptArgs,
  runWptCommand,
  formatWptReport,
  type WptCommandArgs,
} from "./wpt-run.js";
export {
  defaultWptSubsetDir,
  loadWptSubsetManifest,
  collectWptSubsetManifestFiles,
  runWptSubsetManifest,
  runWptSubsetManifestDir,
  type WptSubsetManifest,
  type WptSubsetManifestRun,
  type WptSubsetManifestRunSummary,
} from "./wpt-manifest.js";
export {
  parseWptSubsetArgs,
  runWptSubsetsCommand,
  formatWptSubsetSummary,
  type WptSubsetCommandArgs,
} from "./wpt-subsets-run.js";

// ---- Deterministic event loop + async fetch (real event-loop semantics) ----
export {
  runEventDriven,
  runEventDrivenReal,
  runScriptsOnSession,
  runScriptsOnSessionReal,
  installNavigationGlobals,
  openerWindowFor,
  type EventDrivenRun,
  type GuestBrowserFetch,
  type NavigationHost,
  type NavigationDocument,
  type ScriptNetworkOptions,
  type SessionStorageBag,
} from "./event-loop.js";
export { runInDocument } from "./document-execution.js";
export type { StorageAreaLike, StorageChange } from "./storage-api.js";
export { runModuleScripts, isEsmSupported, type ModuleEntry, type ModuleRunResult } from "./esm-runner.js";
export {
  ServiceWorkerRegistry,
  createServiceWorkerContainer,
  type PushPayload,
  type PushSubscriptionRecord,
  type ServiceWorkerRegistryDeps,
  type SwContainerDeps,
  type SwState,
} from "./service-worker.js";
export { CacheDirectory, type StoredCacheEntry } from "./sw-cache.js";
export {
  SharedWorkerRegistry,
  makeSharedWorkerCtor,
  type SharedWorkerGlobalDeps,
} from "./shared-worker-global.js";

// ---- RFC 0035: <video>/<audio> — decode + playback engine ------------------
export {
  MediaEngine,
  mediaDescriptors,
  wavDecoder,
  ffmpegDecoder,
  defaultMediaDecoders,
  canPlayMime,
  type MediaClock,
  type MediaDecoder,
  type MediaEngineDeps,
  type MediaFetchInit,
  type MediaProbeResult,
  type DecodedAudio,
  type AudioPlayback,
  type VideoPresentation,
  type MediaElementState,
} from "./media.js";
export type { MediaFetchResult } from "./media-range.js";
export { cuePresentation, type CueFormat, type VTTCue } from "./media-text-track.js";
export { markVideoFramePresented, readVideoFrame, setVideoFrameClock, type VideoFrameRing } from "./media-video.js";
export { pcmBatchWindow, waitForPcmBatchWindow } from "./media-pcm.js";
export type { AudioBatchOffer } from "./media.js";
export { virtualNetworkTransport, type VirtualResource } from "./virtual-fetch.js";
export { clampScrollOffset, scrollInset, scrollsTowardLeft, viewportScrollRange } from "./window-viewport.js";

// ---- UA + document stylesheet collection -----------------------------------
export { controlChromeOf, decodeCssDataUrl, documentStylesheets, uaStylesheet, type LinkedStylesheet } from "./stylesheets.js";
export { EMPTY_STYLE_IMPORTS, loadStyleImports, parseStyleSource, styleText, type StyleImportGraph } from "./stylesheets.js";
export { isActiveStylesheetLink, isEnabledStylesheetLink, isPreferredStylesheetLink } from "./link-rel.js";

// ---- RFC 0027: Content-Security-Policy -------------------------------------
export {
  CspContext,
  cspFromHeaders,
  cspFromMeta,
  cspHash,
  documentCsp,
  intersectSandboxTokens,
  workerSandboxAllows,
  parseCspValue,
  type CspFetchKind,
  type CspInlineTarget,
  type CspPolicy,
  type CspVerdict,
  type CspViolation,
} from "./csp.js";

// ---- §3.12 Phase 1 vertical-slice fixtures (reftest baseline + scoreboard) -
// The `<div>hello</div>` reftest baseline (Req 14.3) and the first real WPT
// subset + scoreboard whose pass count is valid independent of display success
// (Req 14.4). The check gate (`runChecks`) runs these.
export {
  DIV_HELLO_SOURCE,
  DIV_HELLO_REFERENCE_PATH,
  PHASE1_CAPABILITIES,
  PHASE1_WPT_SUBSET,
  computePhase1Scoreboard,
  divHelloBaseline,
  loadDivHelloReference,
  phase1Reftests,
  renderDivHelloPng,
  type Phase1ScoreboardOptions,
} from "./phase1.js";

// ---- §5.12 Phase 2-4 WPT subset + configured threshold + regression gate ---
// The configured A-tier WPT subset (html-parsing + css-cascade + css-layout
// block/inline; Req 15.5), the configured target pass rate, the forward-only
// pass-count baseline (Req 10.2), and the Phase 2-4 scoreboard. The check gate
// (`runChecks`) runs this subset and the regression gate.
export {
  PHASE2_CAPABILITIES,
  PHASE2_GROUPS,
  PHASE2_GROUP_NAMES,
  PHASE2_WPT_SUBSET,
  PHASE2_TARGET_PASS_RATE,
  PHASE2_WPT_BASELINE,
  computePhase2Scoreboard,
  phase2PassRate,
  runPhase2WptSubset,
  type Phase2ScoreboardOptions,
} from "./phase2.js";

// ---- §7.9 Phase 5-7 WPT subset + real-site smoke set ----------------------
export {
  PHASE3_CAPABILITIES,
  PHASE3_GROUPS,
  PHASE3_GROUP_NAMES,
  PHASE3_WPT_SUBSET,
  PHASE3_TARGET_PASS_RATE,
  PHASE3_WPT_BASELINE,
  PHASE3_SMOKE_TESTS,
  assertZeroSilentStubs,
  computePhase3Scoreboard,
  phase3PassRate,
  probeSilentStubs,
  runPhase3WptSubset,
  runSmokeTests,
  type Phase3ScoreboardOptions,
  type SilentStubReport,
  type SmokeTest,
} from "./phase3.js";

/**
 * Run the Phase 0 check gate and print a human-readable report. Returns the
 * process exit code: 0 when every configured check passes (the EXPECTED Phase 0
 * green state — Requirement 12.5), non-zero otherwise so CI fails loudly.
 */
export function runChecks(): number {
  const status = runPhase0Checks();
  console.log(formatStatus(status));
  return status.passed ? 0 : 1;
}

/**
 * Dispatch the CLI from its argument vector (the slice after `node dist/index.js`).
 * `render` drives the full screenshot pipeline (task 3.11); any other / no
 * subcommand runs the constitution check gate (the historical default).
 */
export async function runCli(argv: readonly string[] = process.argv.slice(2)): Promise<number> {
  const [command, ...rest] = argv;
  if (command === "render") {
    return runRender(rest);
  }
  if (command === "wpt") {
    return runWptCommand(rest);
  }
  if (command === "wpt-subsets") {
    return runWptSubsetsCommand(rest);
  }
  return runChecks();
}

// Execute when invoked directly (the `browser-engine` bin / `node dist/index.js`).
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli();
}
export { ResourceTimingTimeline } from "./resource-timing.js";
export {
  disposeMessage, messageTransferList, prepareWindowMessage, receiveWindowMessage, scheduleWindowMessage,
  type WindowMessage, type MessagePacket,
} from "./message-channel.js";
