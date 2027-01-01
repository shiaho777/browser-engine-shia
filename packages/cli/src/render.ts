/**
 * The `render <html> -o out.png` command (task 3.11; Requirement 14.1).
 *
 * This is the wiring layer's *end-to-end* entry point: it drives the FULL
 * pipeline parse → cascade → layout → paint → **backend** for a supported
 * minimal document and writes a PNG screenshot.
 *
 *     SourceBytes (input)         ── seed the document's raw bytes
 *        │
 *        ▼  qPaint (parse → cascade → layout → paint)
 *     DisplayList  ── the backend-agnostic abstract paint commands (§8.6)
 *        │
 *        ▼  ScreenshotBackend.render(list, surface)
 *     Surface      ── an RGBA pixel buffer (the backend's ONLY output target)
 *        │
 *        ▼  encodeSurfaceToPng
 *     PNG bytes    ── written to the `-o` output path
 *
 * The cli is an orchestration layer (not a stage), so it may legally import the
 * stage packages AND the backend to wire them together. Crucially, the backend
 * receives ONLY the `DisplayList` + a `Surface` — never an upstream IR handle —
 * so the Requirement 3.5 "backend reads rendering data exclusively through the
 * DisplayList" boundary holds end-to-end.
 *
 * Phase 1 reuse boundary (Requirement 8.1): the screenshot backend is a minimal
 * self-built software rasterizer; integrating a production Skia/FreeType backend
 * is later work and changes nothing in this wiring (design.md §14 keeps the
 * default backend an open question).
 */
import { writeFileSync } from "node:fs";
import { readFileSync } from "node:fs";

import type { ComputedStyle, DecodedImage, DisplayList, NodeId, Rect } from "@browser-engine/ir";
import { NaiveDb } from "@browser-engine/kernel";
import { parseHtml } from "@browser-engine/html-parser";
import { createComputedStyleResolver } from "@browser-engine/cascade";
import { layout } from "@browser-engine/layout";
import { canvasBackground, cssImageSources, paint } from "@browser-engine/paint";
import {
  createSkiaBackend,
  createSurface,
  encodeSurfaceToPng,
  loadCanvasKit,
  renderDisplayListOnGpu,
  ScreenshotBackend,
} from "@browser-engine/backend";
import type { PaintBackend } from "@browser-engine/backend";

import { qPaint, qSheets, SourceBytes, type Url } from "./pipeline.js";
import { controlChromeOf, decodeCssDataUrl, documentStylesheets, expandStyleImports, loadStyleImports, withParsedStyleSources, type LinkedStylesheet } from "./stylesheets.js";
import { collectImages, decodeDataUrl, warmDecodeImageBytes } from "./images.js";
import {
  cacheLoader, defaultFetch, discoverSubresources, documentBaseUrl, loadResourceUrlsWithTrace,
  resolveUrl, type FetchFn, type ResourceLoadEvent, type ResourceSource,
} from "./loader.js";
import {
  pipelineFaceTable,
  pipelineFontRegistry,
  pipelineRasterSource,
  pipelineShaperFor,
  characterWidthRatioFor,
  normalLineHeightFor,
  browserFontPreferences,
} from "./fonts.js";
import { layoutWithWebFonts, prepareWebFonts, registerFontFacesSync } from "./webfonts.js";
import { createStageTraceCollector, type StageTrace, type StageTraceSummary } from "./stage-trace.js";

/**
 * The default screenshot canvas size, in device pixels. Phase 1 has no viewport
 * query plumbed into the DisplayList, so the surface is sized to fit the painted
 * content (see {@link surfaceSizeFor}) but never smaller than this, matching the
 * layout engine's 800px default viewport width.
 */
export const DEFAULT_CANVAS_WIDTH = 800;
/** The default canvas height when the document paints nothing tall. */
export const DEFAULT_CANVAS_HEIGHT = 600;

/** Result of an in-memory render: the PNG bytes plus the surface dimensions. */
export interface RenderResult {
  readonly png: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly trace?: StageTrace;
  readonly resourceTrace?: ResourceTrace;
}

/** Options for in-memory rendering. */
export interface RenderOptions {
  /** Attach a per-query stage trace to the returned result. */
  readonly trace?: boolean;
  /**
   * Render through this {@link PaintBackend} instead of the default GPU
   * pipeline (RFC 0001). The caller owns backend lifecycle — a Skia backend is
   * built once via `await createSkiaBackend()` and stays synchronous per render.
   */
  readonly backend?: PaintBackend;
}

/** Stable resource-loaded-page evidence for async URL renders. */
export interface ResourceTrace {
  readonly url: string;
  readonly rootBytes: number;
  readonly discoveredResources: readonly string[];
  readonly loadedResources: readonly string[];
  readonly missingResources: readonly string[];
  readonly loadedBytes: number;
  readonly stylesheetCount: number;
  readonly authorStylesheetCount: number;
  readonly authorRuleCount: number;
  readonly authorDeclarationCount: number;
  readonly decodedImageCount: number;
  readonly displayCommands: number;
  readonly imagePaintCount: number;
  readonly paintOps: readonly string[];
}

/**
 * Run the full pipeline for `htmlBytes` and return the rendered PNG + its size.
 * Pure with respect to the filesystem (no reads/writes) so tests can call it
 * directly instead of spawning a process.
 *
 * @param htmlBytes the document's raw source bytes (seeded as `SourceBytes`).
 * @param url the document address / cache key (defaults to `render://input`).
 */
export function renderHtmlToPng(
  htmlBytes: Uint8Array,
  url: Url = "render://input",
  options: RenderOptions = {},
): RenderResult {
  // 1. Seed the pipeline's sole leaf input and drive parse → … → paint.
  const collector = options.trace === true ? createStageTraceCollector() : undefined;
  const db = new NaiveDb(collector === undefined ? {} : { onQuery: collector.onQuery });
  db.setInput(SourceBytes, url, htmlBytes);
  // `@font-face` sync subset (RFC 0006): local() + data: sources need no
  // network — register before the paint query so `font-family` can hit them.
  registerFontFacesSync(db.query(qSheets, url), pipelineFontRegistry, url, url);
  const displayList = db.query(qPaint, url);

  // 2. Render the WHOLE DisplayList — through the GPU compositor by default,
  //    or through the caller-supplied PaintBackend (e.g. Skia, RFC 0001).
  const { width, height } = surfaceSizeFor(displayList);
  const surface = paintWithBackend(displayList, width, height, options.backend);

  // 3. Encode the rendered pixels to PNG bytes.
  const png = encodeSurfaceToPng(surface);
  return collector === undefined
    ? { png, width: surface.width, height: surface.height }
    : { png, width: surface.width, height: surface.height, trace: collector.trace() };
}

/**
 * Render a document fetched from a real URL (M2.3). The async resource phase
 * runs first — fetch the root HTML, then fetch its external subresources
 * (`<link rel=stylesheet>`, `<img>`) into a cache — after which the pure,
 * synchronous pipeline (parse → collect → cascade → layout → paint) renders the
 * document with the cache-backed loaders supplying the fetched bytes. A failed
 * fetch is graceful (the resource is absent, the document renders without it).
 *
 * @param url the document URL to fetch and render (the resolution base).
 * @param fetchFn injectable fetch (defaults to Node's global `fetch`); tests
 *   pass a deterministic stub.
 * @throws Error only if the ROOT document itself cannot be fetched (there is
 *   nothing to render); subresource failures are non-fatal.
 */
export async function renderUrlToPng(
  url: string,
  fetchFn: FetchFn = defaultFetch,
  options: RenderOptions = {},
): Promise<RenderResult> {
  const sources = new Map<string, ResourceSource>();
  const fetchResource = fetchFn === defaultFetch
    ? (address: string) => defaultFetch(address, (responseUrl) => sources.set(address, { url: responseUrl }))
    : fetchFn;
  const rootBytes = await fetchResource(url);
  if (rootBytes === undefined) {
    throw new Error(`render: failed to fetch the document at ${url}`);
  }
  await loadCanvasKit();
  const documentUrl = sources.get(url)?.url ?? url;
  const dom = withParsedStyleSources(parseHtml(rootBytes), documentUrl);
  const baseUrl = documentBaseUrl(dom, documentUrl);
  const discoveredResources = new Set(discoverSubresources(dom, documentUrl));
  const resourceLoad = await loadResourceUrlsWithTrace(discoveredResources, fetchResource);
  const cache = new Map(resourceLoad.cache);
  for (const address of cache.keys()) {
    if (!sources.has(address)) sources.set(address, { url: address });
  }
  const load = cacheLoader(cache, baseUrl, sources);
  const importEvents: ResourceLoadEvent[] = [];
  const requests = new Map<string, Promise<LinkedStylesheet | null>>();
  const fetchImport = (address: string): Promise<LinkedStylesheet | null> => {
    const cached = requests.get(address);
    if (cached !== undefined) return cached;
    const work = (async (): Promise<LinkedStylesheet | null> => {
      if (address.startsWith("data:")) {
        const bytes = decodeCssDataUrl(address);
        return bytes === undefined ? null : { url: address, bytes };
      }
      discoveredResources.add(address);
      let bytes = cache.get(address);
      if (bytes === undefined) {
        bytes = await fetchResource(address).catch(() => undefined);
        importEvents.push({ url: address, status: bytes === undefined ? "missing" : "loaded", byteLength: bytes?.length ?? 0 });
        if (bytes === undefined) return null;
        cache.set(address, bytes);
      }
      return { url: sources.get(address)?.url ?? address, bytes };
    })();
    requests.set(address, work);
    return work;
  };
  const roots = documentStylesheets(dom, load);
  const sheets = (await Promise.all(roots.map(async (sheet, index) => sheet.imports === undefined ? [sheet] :
    expandStyleImports(sheet, await loadStyleImports(sheet, fetchImport), undefined, String(index))))).flat();
  const fontScope = Symbol(url);
  const fonts = prepareWebFonts(sheets, pipelineFontRegistry, baseUrl, fontScope, {
    cache,
    fetchBytes: fetchResource,
  });
  const origins = sheets.map((_, index) => index === 0 ? "ua" as const : "author" as const);
  const cachedStyles = new Map<NodeId, ComputedStyle>();
  const styleOf = createComputedStyleResolver(dom, sheets, undefined, origins, undefined,
    { ...browserFontPreferences, documentBaseUrl: baseUrl, characterWidthRatio: characterWidthRatioFor(fontScope),
      normalLineHeight: normalLineHeightFor(fontScope) }, cachedStyles);
  const images = collectImages(dom, load);
  const fragmentTree = await layoutWithWebFonts(fonts, () => {
    cachedStyles.clear();
    return layout(dom, styleOf, { shaper: pipelineShaperFor(fontScope), imageOf: (node) => images.get(node) });
  }).finally(() => fonts.dispose());

  const sourceUrls = new Map<string, string>();
  const seenStyles = new Set<ComputedStyle>();
  const gatherImages = (style: ComputedStyle): void => {
    if (seenStyles.has(style)) return;
    seenStyles.add(style);
    for (const source of cssImageSources(style)) {
      if (source.startsWith("#")) continue;
      const absolute = resolveUrl(source, baseUrl);
      if (absolute !== null) sourceUrls.set(source, absolute);
    }
  };
  const canvasStyle = canvasBackground(styleOf, dom)?.style;
  if (canvasStyle !== undefined) gatherImages(canvasStyle);
  for (const fragment of fragmentTree.fragments.values()) gatherImages(fragment.paintStyle ?? styleOf(fragment.node));

  const cssUrls = new Set([...sourceUrls.values()].filter((address) => !address.startsWith("data:")));
  for (const address of cssUrls) discoveredResources.add(address);
  const cssResources = await loadResourceUrlsWithTrace(cssUrls, fetchResource, cache);
  const decoded = new Map<string, DecodedImage>();
  await Promise.all([...new Set(sourceUrls.values())].map(async (address) => {
    try {
      const bytes = address.startsWith("data:") ? decodeDataUrl(address) : cssResources.cache.get(address);
      if (bytes === undefined) return;
      const result = await warmDecodeImageBytes(bytes);
      if (result !== undefined) decoded.set(address, result);
    } catch {
      return;
    }
  }));
  const imageBySrc = (src: string): DecodedImage | undefined => decoded.get(sourceUrls.get(src) ?? src);
  const displayList = paint(
    fragmentTree,
    styleOf,
    (node) => images.get(node),
    { dom, imageBySrc, controlOf: controlChromeOf(dom) },
  );
  const authorSheets = sheets.slice(1);
  const authorRuleCount = authorSheets.reduce((sum, sheet) => sum + sheet.rules.length, 0);
  const authorDeclarationCount = authorSheets.reduce(
    (sum, sheet) => sum + sheet.rules.reduce((ruleSum, rule) => ruleSum + rule.declarations.length, 0),
    0,
  );

  const { width, height } = surfaceSizeFor(displayList);
  const surface = paintWithBackend(displayList, width, height, options.backend);
  const png = encodeSurfaceToPng(surface);
  if (options.trace !== true) {
    return { png, width: surface.width, height: surface.height };
  }
  const events = [...resourceLoad.events, ...importEvents, ...cssResources.events];
  const loadedResources = events.filter((event) => event.status === "loaded");
  const missingResources = events.filter((event) => event.status === "missing");
  return {
    png,
    width: surface.width,
    height: surface.height,
    resourceTrace: Object.freeze({
      url,
      rootBytes: rootBytes.byteLength,
      discoveredResources: Object.freeze([...discoveredResources].sort()),
      loadedResources: Object.freeze(loadedResources.map((event) => event.url).sort()),
      missingResources: Object.freeze(missingResources.map((event) => event.url).sort()),
      loadedBytes: loadedResources.reduce((sum, event) => sum + event.byteLength, 0),
      stylesheetCount: sheets.length,
      authorStylesheetCount: authorSheets.length,
      authorRuleCount,
      authorDeclarationCount,
      decodedImageCount: images.size,
      displayCommands: displayList.commands.length,
      imagePaintCount: displayList.commands.filter((cmd) => cmd.op === "image").length,
      paintOps: Object.freeze([...new Set(displayList.commands.map((cmd) => cmd.op))].sort()),
    }),
  };
}


export function renderFileToPng(inputPath: string, outputPath: string): RenderResult {
  const htmlBytes = new Uint8Array(readFileSync(inputPath));
  const result = renderHtmlToPng(htmlBytes, `file://${inputPath}`);
  writeFileSync(outputPath, result.png);
  return result;
}

/**
 * Compute a canvas size that contains every painted command's bounds. Phase 1
 * does not thread a viewport size into the DisplayList, so we take the union of
 * all command rectangles (and text origins) and pad to the default canvas size,
 * guaranteeing a non-trivial image even for a tiny document.
 */
export function surfaceSizeFor(list: DisplayList): { width: number; height: number } {
  let maxX = 0;
  let maxY = 0;
  const extend = (rect: Rect): void => {
    maxX = Math.max(maxX, rect.x + rect.width);
    maxY = Math.max(maxY, rect.y + rect.height);
  };
  for (const cmd of list.commands) {
    switch (cmd.op) {
      case "rect":
      case "border":
      case "image":
      case "push-clip":
        extend(cmd.rect);
        break;
      case "text":
        maxX = Math.max(maxX, cmd.at.x);
        maxY = Math.max(maxY, cmd.at.y);
        break;
      case "tile":
        extend(cmd.area);
        break;
      case "linear-gradient":
      case "radial-gradient":
      case "conic-gradient":
        extend(cmd.pattern?.area ?? cmd.rect);
        break;
      case "pop-clip":
      case "push-layer":
      case "pop-layer":
        break;
    }
  }
  return {
    width: Math.max(DEFAULT_CANVAS_WIDTH, Math.ceil(maxX)),
    height: Math.max(DEFAULT_CANVAS_HEIGHT, Math.ceil(maxY)),
  };
}

/**
 * Render `list` through `backend` when one is supplied, else through the GPU
 * compositor (the default raster path). The DisplayList is the whole input in
 * both cases (Requirement 3.5).
 */
function paintWithBackend(
  list: DisplayList,
  width: number,
  height: number,
  backend: PaintBackend | undefined,
): { readonly width: number; readonly height: number; readonly pixels: Uint8ClampedArray } {
  if (backend === undefined) {
    return renderDisplayListOnGpu(list, width, height, pipelineRasterSource);
  }
  const surface = createSurface(width, height);
  backend.render(list, surface);
  return surface;
}

/** The `render --backend` choices: the production candidates plus the oracle. */
export type RenderBackend = "gpu" | "skia" | "cpu";

/** Parsed `render` command arguments. */
interface RenderArgs {
  readonly input: string;
  readonly output: string;
  readonly trace: boolean;
  readonly backend: RenderBackend;
}

/**
 * Parse `render <input> -o <output>` argv (the slice after the `render`
 * subcommand). Accepts `-o`/`--output` before or after the positional input.
 *
 * @throws Error if the input or output argument is missing.
 */
export function parseRenderArgs(argv: readonly string[]): RenderArgs {
  let input: string | undefined;
  let output: string | undefined;
  let trace = false;
  let backend: RenderBackend = "gpu";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "-o" || arg === "--output") {
      output = argv[i + 1];
      i += 1;
    } else if (arg === "--trace") {
      trace = true;
    } else if (arg === "--backend" || arg?.startsWith("--backend=")) {
      const value = arg === "--backend" ? argv[++i] : arg.slice("--backend=".length);
      if (value !== "gpu" && value !== "skia" && value !== "cpu") {
        throw new Error(`render: unknown --backend ${value ?? ""} (expected gpu|skia|cpu)`);
      }
      backend = value;
    } else if (arg !== undefined && arg.startsWith("-")) {
      throw new Error(`render: unknown option ${arg}`);
    } else if (arg !== undefined && !arg.startsWith("-")) {
      input ??= arg;
    }
  }
  if (input === undefined) {
    throw new Error("render: missing <input.html> argument (usage: render <input.html> -o <out.png>)");
  }
  if (output === undefined) {
    throw new Error("render: missing -o <out.png> argument (usage: render <input.html> -o <out.png>)");
  }
  return { input, output, trace, backend };
}

/**
 * Run the `render` subcommand from CLI argv (the slice after `render`). Reads
 * the input file, renders it, writes the PNG, and prints a one-line summary.
 * Returns the process exit code (0 on success, 1 on a usage/IO error).
 */
export async function runRender(argv: readonly string[]): Promise<number> {
  let args: RenderArgs;
  try {
    args = parseRenderArgs(argv);
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
  try {
    // Build the requested backend once: `gpu` is the default in-repo pipeline,
    // `skia` the real-Skia rasterizer (RFC 0001), `cpu` the differential oracle.
    const backend =
      args.backend === "skia"
        ? await createSkiaBackend({
            faces: pipelineFaceTable,
            ascentEm: pipelineRasterSource.ascentEm,
          })
        : args.backend === "cpu"
          ? new ScreenshotBackend({ rasterSource: pipelineRasterSource })
          : undefined;
    const isUrl = /^https?:\/\//i.test(args.input);
    const renderOpts: RenderOptions =
      backend === undefined ? { trace: args.trace } : { trace: args.trace, backend };
    let result: RenderResult;
    if (isUrl) {
      // Fetch the document (and its subresources) from the network, then render.
      result = await renderUrlToPng(args.input, defaultFetch, renderOpts);
      writeFileSync(args.output, result.png);
    } else {
      const htmlBytes = new Uint8Array(readFileSync(args.input));
      result = renderHtmlToPng(htmlBytes, `file://${args.input}`, renderOpts);
      writeFileSync(args.output, result.png);
    }
    console.log(
      `rendered ${args.input} → ${args.output} (${result.width}x${result.height}, ${result.png.length} bytes)`,
    );
    if (result.trace !== undefined) {
      console.log(formatStageTrace(result.trace));
    }
    if (result.resourceTrace !== undefined) {
      console.log(formatResourceTrace(result.resourceTrace));
    }
    return 0;
  } catch (error: unknown) {
    console.error(`render failed: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}

/** Human-readable resource-loaded URL render evidence for `render URL --trace`. */
export function formatResourceTrace(trace: ResourceTrace): string {
  return [
    "resource trace:",
    `url=${trace.url}`,
    `rootBytes=${trace.rootBytes}`,
    `discovered=${trace.discoveredResources.length} loaded=${trace.loadedResources.length} missing=${trace.missingResources.length} loadedBytes=${trace.loadedBytes}`,
    `stylesheets=${trace.stylesheetCount} authorSheets=${trace.authorStylesheetCount} authorRules=${trace.authorRuleCount} authorDeclarations=${trace.authorDeclarationCount}`,
    `decodedImages=${trace.decodedImageCount} displayCommands=${trace.displayCommands} imagePaints=${trace.imagePaintCount}`,
    `paintOps=${trace.paintOps.join(",") || "none"}`,
    `loadedResources=${trace.loadedResources.join(",") || "none"}`,
    `missingResources=${trace.missingResources.join(",") || "none"}`,
  ].join("\n");
}

/** Human-readable render trace report for `render --trace`. */
export function formatStageTrace(trace: StageTrace): string {
  const lines = [
    "stage trace:",
    `total calls=${String(trace.totalCalls)} recomputes=${String(trace.totalRecomputes)} cacheHits=${String(trace.totalCacheHits)} durationMs=${formatMs(trace.totalDurationMs)}`,
    "stage calls recomputes cacheHits verifiedHits deps durationMs maxMs",
  ];
  for (const summary of trace.summaries) {
    lines.push(formatStageSummary(summary));
  }
  return lines.join("\n");
}

function formatStageSummary(summary: StageTraceSummary): string {
  return [
    summary.stage,
    String(summary.calls),
    String(summary.recomputes),
    String(summary.cacheHits),
    String(summary.verifiedCacheHits),
    String(summary.totalDependencyCount),
    formatMs(summary.totalDurationMs),
    formatMs(summary.maxDurationMs),
  ].join(" ");
}

function formatMs(value: number): string {
  return value.toFixed(3);
}
