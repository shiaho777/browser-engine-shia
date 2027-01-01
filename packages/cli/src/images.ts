import { copyImageViewportRasterizer, isHtmlElement, SVG_NAMESPACE, type DecodedImage, type DomNode, type DomTree, type ImageIntrinsicSize, type NodeId } from "@browser-engine/ir";
import { mediaQueryListMatches, type MediaEnvironment } from "@browser-engine/css-parser";
import { decodePng } from "@browser-engine/test-harness";
import {
  decodeImageBytes,
  decodeImageBytesAsync,
  pngIsAnimated,
  sniffImageFormat,
  setSvgFontBackground,
  type SvgFontSource,
} from "@browser-engine/backend";
import { canvasKitDeferred, canvasKitIfReady } from "@browser-engine/backend";
import { jpegCodec } from "./jpeg.js";
import { createHash } from "node:crypto";
import { prepareExternalSvgImage } from "./svg-style.js";

export function isSvgImageElement(node: DomNode | undefined): node is DomNode & { kind: "element"; tag: "image" } {
  return node?.kind === "element" && node.namespaceURI === SVG_NAMESPACE && node.tag === "image";
}

export function isResourceImageElement(node: DomNode | undefined): node is DomNode & { kind: "element"; tag: "img" | "image" } {
  return isHtmlElement(node) && node.tag === "img" || isSvgImageElement(node);
}

export function svgImageHref(node: DomNode): string | undefined {
  return node.attrs?.get("href") ?? node.attrs?.get("xlink:href");
}

export type ImageLoader = (src: string, owner?: NodeId) => Uint8Array | undefined;

export function collectImages(
  dom: DomTree,
  loadExternal?: ImageLoader,
): Map<NodeId, DecodedImage> {
  const images = new Map<NodeId, DecodedImage>();
  const visit = (id: NodeId): void => {
    const node = dom.nodes.get(id);
    if (node === undefined) {
      return;
    }
    if (isResourceImageElement(node)) {
      const bytes = imageBytes(selectImageSources(node, {}, dom), loadExternal);
      if (bytes !== undefined) {
        const decoded = withImageDensity(tryDecode(bytes.bytes), bytes.density);
        if (decoded !== undefined) {
          images.set(node.id, decoded);
        }
      }
    }
    for (const child of node.children) {
      visit(child);
    }
    if (node.shadow !== undefined) visit(node.shadow);
  };
  visit(dom.root);
  return images;
}

export type AsyncImageLoader = (src: string) => Promise<Uint8Array | undefined>;
export type LoadedImage = {
  readonly src: string;
  readonly requestKey: string;
  readonly image: DecodedImage;
  readonly originClean?: boolean;
};
export type ImageLoadFailure = { readonly src: string; readonly requestKey: string };
export interface DeferredImageBytes {
  readonly bytes: Promise<Uint8Array | undefined>;
  readonly signal: AbortSignal;
  readonly intrinsicSize?: Promise<ImageIntrinsicSize | undefined>;
}
export interface DeferredImageRequest extends ImageLoadFailure, DeferredImageBytes {
  readonly decode: () => Promise<LoadedImage | undefined>;
}

export async function collectImagesAsync(
  dom: DomTree,
  loadExternal?: ImageLoader,
  options: {
    readonly concurrency?: number;
    readonly onlyNodes?: ReadonlySet<NodeId>;
    readonly fetchFn?: (src: string, id: NodeId) => Promise<Uint8Array | DeferredImageBytes | null | undefined>;
    readonly maxImages?: number;
    readonly timeoutMs?: number;
    /** Per-node srcset selection context (dpr / slot width from layout). */
    readonly sourceContext?: (node: DomNode) => ImageSourceContext | undefined;
    readonly onDecoded?: (id: NodeId, loaded: LoadedImage) => void;
    readonly onFailed?: (id: NodeId, failed: ImageLoadFailure) => void;
    readonly onPending?: (id: NodeId) => void;
    readonly onDeferred?: (id: NodeId, request: DeferredImageRequest) => void;
    readonly originClean?: (bytes: Uint8Array) => boolean | undefined;
  } = {},
): Promise<Map<NodeId, DecodedImage>> {
  const only = options.onlyNodes;
  const fetchFn = options.fetchFn;
  const maxImages = options.maxImages;
  const timeoutMs = options.timeoutMs;
  const targets: DomNode[] = [];
  const visit = (id: NodeId): void => {
    const node = dom.nodes.get(id);
    if (node === undefined) return;
    if (isResourceImageElement(node)) {
      targets.push(node);
    }
    if (only !== undefined) return;
    for (const child of node.children) visit(child);
    if (node.shadow !== undefined) visit(node.shadow);
  };
  if (only === undefined) visit(dom.root);
  else for (const id of only) visit(id);
  const limited =
    maxImages !== undefined && maxImages >= 0 && targets.length > maxImages
      ? targets.slice(0, maxImages)
      : targets;

  const jobs: { id: NodeId; src: string; requestKey: string; bytes: Uint8Array; density: number }[] = [];
  const decode = async (src: string, requestKey: string, bytes: Uint8Array, density: number): Promise<LoadedImage | undefined> => {
    const image = withImageDensity(await tryDecodeAsync(bytes), density);
    if (image === undefined) return undefined;
    const originClean = src.startsWith("data:") ? true : options.originClean?.(bytes);
    return { src, requestKey, image, ...(originClean === undefined ? {} : { originClean }) };
  };
  const deadline =
    timeoutMs !== undefined && timeoutMs > 0 ? Date.now() + Math.max(timeoutMs, 200) * 2 : null;
  const resolveOne = async (node: DomNode): Promise<void> => {
    if (deadline !== null && Date.now() >= deadline) return;
    const context = options.sourceContext?.(node);
    const requestKey = imageRequestKey(node, dom);
    const candidates = selectImageSources(node, context ?? {}, dom);
    const resource = imageBytes(candidates, loadExternal, node.id);
    if (resource !== undefined) {
      jobs.push({ id: node.id, requestKey, ...resource });
      return;
    }
    let pending = false;
    if (fetchFn !== undefined) {
      const tryList = candidates.filter(({ src }) => !src.startsWith("data:")).slice(0, 2);
      for (const { src, density } of tryList) {
        if (deadline !== null && Date.now() >= deadline) {
          pending = true;
          break;
        }
        try {
          const fetched = fetchFn(src, node.id).then((bytes) => ({ bytes }));
          const result =
            timeoutMs !== undefined && timeoutMs > 0
              ? await raceTimeout(fetched, timeoutMs)
              : await fetched;
          if (result === undefined) {
            pending = true;
            continue;
          }
          if (result.bytes === null || (result.bytes !== undefined && "signal" in result.bytes)) {
            pending = true;
            const deferred = result.bytes;
            if (deferred !== null) {
              options.onDeferred?.(node.id, {
                ...deferred, src, requestKey,
                ...(deferred.intrinsicSize === undefined ? {} : {
                  intrinsicSize: deferred.intrinsicSize.then(size => size === undefined ? undefined : {
                    width: size.width / density, height: size.height / density,
                    ...(size.aspectRatio === undefined ? {} : { aspectRatio: size.aspectRatio }),
                  }),
                }),
                decode: async () => {
                  const bytes = await deferred.bytes;
                  return bytes === undefined || deferred.signal.aborted ? undefined : decode(src, requestKey, bytes, density);
                },
              });
            }
            break;
          }
          if (result.bytes !== undefined) {
            jobs.push({ id: node.id, requestKey, src, density, bytes: result.bytes });
            return;
          }
        } catch {
          continue;
        }
      }
    }
    if (pending) options.onPending?.(node.id);
    else if (candidates[0] !== undefined &&
        (fetchFn !== undefined || loadExternal !== undefined || candidates[0].src.startsWith("data:"))) {
      options.onFailed?.(node.id, { src: candidates[0].src, requestKey });
    } else if (candidates.length === 0 && (node.attrs?.has("src") || node.attrs?.has("srcset") || isSvgImageElement(node) && svgImageHref(node) !== undefined)) {
      options.onFailed?.(node.id, { src: "", requestKey });
    }
  };

  const concurrency = Math.max(1, options.concurrency ?? 16);
  let cursor = 0;
  const fetchWorkers = Array.from(
    { length: Math.min(concurrency, Math.max(1, limited.length)) },
    async () => {
      while (true) {
        const i = cursor;
        cursor += 1;
        if (i >= limited.length) return;
        await resolveOne(limited[i]!);
      }
    },
  );
  const fetchPhase =
    limited.length > 0
      ? Promise.all(fetchWorkers)
      : Promise.resolve();
  if (timeoutMs !== undefined && timeoutMs > 0) {
    await raceTimeout(fetchPhase.then(() => true), Math.max(timeoutMs, 200) * 2);
  } else {
    await fetchPhase;
  }

  const images = new Map<NodeId, DecodedImage>();
  let next = 0;
  const decodeWorkers = Array.from(
    { length: Math.min(concurrency, Math.max(1, jobs.length)) },
    async () => {
      while (true) {
        const i = next;
        next += 1;
        if (i >= jobs.length) return;
        const job = jobs[i]!;
        const loaded = await decode(job.src, job.requestKey, job.bytes, job.density);
        if (loaded !== undefined) {
          images.set(job.id, loaded.image);
          options.onDecoded?.(job.id, loaded);
        } else {
          options.onFailed?.(job.id, { src: job.src, requestKey: job.requestKey });
        }
      }
    },
  );
  const decodePhase = jobs.length > 0 ? Promise.all(decodeWorkers) : Promise.resolve();
  if (timeoutMs !== undefined && timeoutMs > 0) {
    await raceTimeout(decodePhase.then(() => true), Math.max(400, timeoutMs));
  } else {
    await decodePhase;
  }
  return images;
}

function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    }, ms);
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

/** Parsed srcset candidate — `w` width descriptor or `x` density descriptor. */
export interface SrcsetCandidate {
  readonly url: string;
  /** Source width in px (`w` descriptor). */
  readonly width?: number;
  /** Source density (`x` descriptor; default 1 when descriptors are `x`-typed). */
  readonly density?: number;
}

export function parseSrcset(srcset: string): readonly SrcsetCandidate[] {
  const out: SrcsetCandidate[] = [];
  const skipSeparators = /[\t\n\f\r ,]+/y;
  const readUrl = /[^\t\n\f\r ]+/y;
  const whitespace = /[\t\n\f\r ]/;
  let cursor = 0;
  while (cursor < srcset.length) {
    skipSeparators.lastIndex = cursor;
    if (skipSeparators.test(srcset)) cursor = skipSeparators.lastIndex;
    readUrl.lastIndex = cursor;
    const rawUrl = readUrl.exec(srcset)?.[0];
    if (rawUrl === undefined) break;
    cursor = readUrl.lastIndex;
    const url = rawUrl.replace(/,+$/, "");
    if (url !== rawUrl) {
      out.push({ url });
      continue;
    }
    const attributes: string[] = [];
    let descriptor = "";
    let parens = 0;
    while (cursor < srcset.length) {
      const char = srcset[cursor++]!;
      if (char === "," && parens === 0) break;
      if (whitespace.test(char) && parens === 0) {
        if (descriptor !== "") attributes.push(descriptor);
        descriptor = "";
      } else {
        if (char === "(") parens += 1;
        if (char === ")" && parens > 0) parens -= 1;
        descriptor += char;
      }
    }
    if (descriptor !== "") attributes.push(descriptor);
    let width: number | undefined;
    let density: number | undefined;
    let height: number | undefined;
    let valid = true;
    for (const attr of attributes) {
      const suffix = attr.at(-1);
      const raw = attr.slice(0, -1);
      const value = Number(raw);
      if (suffix === "w" && width === undefined && density === undefined && /^\d+$/.test(raw) && value > 0) {
        width = value;
      } else if (suffix === "h" && height === undefined && density === undefined && /^\d+$/.test(raw) && value > 0) {
        height = value;
      } else if (suffix === "x" && density === undefined && width === undefined && height === undefined &&
          /^-?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(raw) && value >= 0) {
        density = value;
      } else {
        valid = false;
        break;
      }
    }
    if (valid && (height === undefined || width !== undefined)) {
      out.push({ url, ...(width !== undefined ? { width } : {}), ...(density !== undefined ? { density } : {}) });
    }
  }
  return out;
}

/**
 * Resolve a `sizes` attribute to a slot width in CSS px for a given viewport
 * width. `<sizes> = <source-size-list>`: a comma list of `(<media-condition>)
 * <length>` entries plus a trailing bare length; the first matching entry wins.
 * Supported conditions: `min-width`/`max-width` in px; supported lengths: px,
 * vw, em/rem (16px base). Unknown/invalid → falls through to the next entry;
 * no match and no bare default → `100vw`.
 */
export function parseSizes(sizes: string, viewportWidth: number): number {
  const entries = sizes.split(",");
  let fallback: number | undefined;
  for (const entry of entries) {
    const trimmed = entry.trim();
    if (trimmed.length === 0) continue;
    const m = /^\(\s*(min|max)-width\s*:\s*([\d.]+)px\s*\)\s*(.+)$/.exec(trimmed);
    if (m !== null) {
      const condPx = Number(m[2]);
      const ok = m[1] === "min" ? viewportWidth >= condPx : viewportWidth <= condPx;
      if (ok) {
        const v = parseSlotLength(m[3]!.trim(), viewportWidth);
        if (v !== undefined) return v;
      }
      continue;
    }
    // Bare length (the list default) — only the LAST entry may be bare.
    const v = parseSlotLength(trimmed, viewportWidth);
    if (v !== undefined) fallback = v;
  }
  return fallback ?? viewportWidth;
}

function parseSlotLength(token: string, viewportWidth: number): number | undefined {
  const raw = token.trim().toLowerCase();
  if (raw === "0") return 0;
  const simple = parseOneLength(raw, viewportWidth);
  if (simple !== undefined) return simple;
  const calc = /^calc\((.*)\)$/.exec(raw);
  if (calc === null) return undefined;
  return parseCalcSum(calc[1]!, viewportWidth);
}

/** One `<length>` or percentage. In `sizes`, a percentage is of the viewport. */
function parseOneLength(token: string, viewportWidth: number): number | undefined {
  if (token === "0" || token === "+0" || token === "-0") return 0;
  const m = /^([+-]?[\d.]+)(px|vw|em|rem|%)$/.exec(token);
  if (m === null) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) return undefined;
  switch (m[2]) {
    case "vw":
    case "%":
      return (n / 100) * viewportWidth;
    case "em":
    case "rem":
      return n * 16;
    default:
      return n;
  }
}

/**
 * `calc()` of added and subtracted lengths (`100vw - 20px`). A product or a
 * nested calc is left unsupported and the source-size entry falls through.
 */
function parseCalcSum(expr: string, viewportWidth: number): number | undefined {
  const compact = expr.replace(/\s+/g, "");
  if (compact.length === 0) return undefined;
  const parts = compact.match(/[+-]?[\d.]+(?:px|vw|em|rem|%)?/g);
  if (parts === null || parts.join("") !== compact) return undefined;
  let sum = 0;
  for (const part of parts) {
    const value = parseOneLength(part, viewportWidth);
    if (value === undefined) return undefined;
    sum += value;
  }
  return sum;
}

/** Context for source selection — all fields optional. */
export interface ImageSourceContext {
  /** Prefer the smallest candidate (thumbnail/first-paint mode). */
  readonly preferSmall?: boolean;
  /** Device pixel ratio used for `w`/`x` source selection (default 1). */
  readonly dpr?: number;
  /** CSS-px slot the image will occupy (default: `sizes` attr, else 100vw). */
  readonly slotWidth?: number;
  /** Viewport width in CSS px — evaluates `sizes` media conditions. */
  readonly viewportWidth?: number;
}

/** MIME types this engine can decode. An unsupported `<source type>` is skipped. */
const SUPPORTED_IMAGE_TYPES: ReadonlySet<string> = new Set([
  "image/png",
  "image/apng",
  "image/jpeg",
  "image/jpg",
  "image/pjpeg",
  "image/gif",
  "image/webp",
  "image/bmp",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/avif",
  "image/svg+xml",
]);

function imageTypeSupported(type: string): boolean {
  const mime = type.split(";")[0]?.trim().toLowerCase() ?? "";
  return mime.length > 0 && SUPPORTED_IMAGE_TYPES.has(mime);
}

function sourceMediaMatches(query: string, viewportWidth: number): boolean {
  return mediaQueryListMatches(query, {
    type: "screen",
    widthPx: viewportWidth,
    heightPx: 600,
  });
}

/**
 * The `<source>` before `<img>` inside `<picture>` that the HTML source
 * selection algorithm picks, or undefined so the img's own attributes win.
 * A later `<source>` is ignored. `type` must be a format we decode. `media`
 * is evaluated against the viewport width.
 */
function pictureSource(
  img: DomNode,
  dom: DomTree | undefined,
  viewportWidth: number,
): { readonly srcset: string; readonly sizes?: string } | undefined {
  if (dom === undefined || img.parent === null) return undefined;
  const parent = dom.nodes.get(img.parent);
  if (parent === undefined || parent.tag !== "picture") return undefined;
  for (const childId of parent.children) {
    if (childId === img.id) break;
    const child = dom.nodes.get(childId);
    if (child === undefined || child.kind !== "element" || child.tag !== "source") continue;
    const media = child.attrs?.get("media");
    if (media !== undefined && media.trim().length > 0 && !sourceMediaMatches(media, viewportWidth)) {
      continue;
    }
    const type = child.attrs?.get("type");
    if (type !== undefined && type.trim().length > 0 && !imageTypeSupported(type)) continue;
    const srcset = child.attrs?.get("srcset");
    if (srcset === undefined || parseSrcset(srcset).length === 0) continue;
    const sizes = child.attrs?.get("sizes") ?? img.attrs?.get("sizes") ?? img.attrs?.get("data-sizes");
    return { srcset, ...(sizes !== undefined ? { sizes } : {}) };
  }
  return undefined;
}

export function imageSourceCandidates(
  img: DomNode,
  ctx: boolean | ImageSourceContext = false,
  dom?: DomTree,
): string[] {
  return selectImageSources(img, typeof ctx === "boolean" ? { preferSmall: ctx } : ctx, dom)
    .map(({ src }) => src);
}

interface ImageSource { readonly src: string; readonly density: number }

export function imagePreloadSource(attrs: ReadonlyMap<string, string>, environment: MediaEnvironment): string | undefined {
  const media = attrs.get("media")?.trim();
  if (media && !mediaQueryListMatches(media, environment)) return undefined;
  const type = attrs.get("type")?.trim();
  if (type && !imageTypeSupported(type)) return undefined;
  const href = attrs.get("href")?.trim();
  const parts = parseSrcset(attrs.get("imagesrcset") ?? "");
  if (parts.length === 0) return href || undefined;
  const slot = parseSizes(attrs.get("imagesizes") ?? "", environment.widthPx);
  return pickImageSource(withDefaultImageSource(parts, href), slot, environment.resolutionDppx ?? 1)?.src;
}

function withDefaultImageSource(parts: readonly SrcsetCandidate[], src: string | undefined): readonly SrcsetCandidate[] {
  if (!src || parts.some(part => part.width !== undefined || (part.density ?? 1) === 1)) return parts;
  return [...parts, { url: src }];
}

export function selectImageSources(img: DomNode, options: ImageSourceContext, dom?: DomTree): readonly ImageSource[] {
  if (isSvgImageElement(img)) {
    const src = svgImageHref(img)?.trim();
    return src ? [{ src, density: 1 }] : [];
  }
  const viewportWidth = options.viewportWidth ?? 800;
  const fromPicture = pictureSource(img, dom, viewportWidth);
  const src = img.attrs?.get("src")?.trim();
  const srcset = fromPicture?.srcset ?? img.attrs?.get("srcset") ?? img.attrs?.get("data-srcset");
  const parts = srcset === undefined ? [] : parseSrcset(srcset);
  if (parts.length === 0) {
    const values = [src, img.attrs?.get("data-src"), img.attrs?.get("data-src-img")];
    return [...new Set(values)].flatMap(src => src ? [{ src, density: 1 }] : []);
  }
  const sizes = fromPicture?.sizes ?? img.attrs?.get("sizes") ?? img.attrs?.get("data-sizes") ?? "";
  const useAuto = /^\s*auto\s*(?:,|$)/i.test(sizes) && img.attrs?.get("loading")?.trim().toLowerCase() === "lazy";
  const slot = useAuto && options.slotWidth !== undefined ? options.slotWidth : parseSizes(sizes, viewportWidth);
  const dpr = options.preferSmall === true ? 0 : options.dpr ?? 1;
  const best = pickImageSource(fromPicture === undefined ? withDefaultImageSource(parts, src) : parts, slot, dpr);
  return best === undefined ? [] : [best];
}

function pickImageSource(parts: readonly SrcsetCandidate[], slot: number, dpr: number): ImageSource | undefined {
  let best: ImageSource | undefined;
  for (const part of parts) {
    const density = part.width === undefined ? part.density ?? 1 : part.width / slot;
    if (best === undefined || (best.density >= dpr ? density >= dpr && density < best.density : density > best.density)) {
      best = { src: part.url, density };
    }
  }
  return best;
}

function imageBytes(
  candidates: readonly ImageSource[],
  loadExternal?: ImageLoader,
  owner?: NodeId,
): (ImageSource & { readonly bytes: Uint8Array }) | undefined {
  for (const { src, density } of candidates) {
    const data = decodeDataUrl(src);
    if (data !== undefined) return { src, density, bytes: data };
    const external = loadExternal?.(src, owner);
    if (external !== undefined) return { src, density, bytes: external };
  }
  return undefined;
}

const densityViews = new WeakMap<DecodedImage, Map<number, DecodedImage>>();
const densityViewOwners = new WeakMap<DecodedImage, DecodedImage>();

export function withImageDensity(image: DecodedImage | undefined, density: number): DecodedImage | undefined {
  if (image === undefined || density === 1) return image;
  let views = densityViews.get(image);
  if (views === undefined) {
    views = new Map();
    densityViews.set(image, views);
  }
  const cached = views.get(density);
  if (cached !== undefined) return cached;
  const natural = image.intrinsicSize ?? image;
  const width = image.intrinsicSize?.relativeWidth === true ? natural.width : density > 0 ? natural.width / density : 0;
  const height = image.intrinsicSize?.relativeHeight === true ? natural.height : density > 0 ? natural.height / density : 0;
  const view = {
    ...image,
    sourceSize: image.sourceSize ?? { width: natural.width, height: natural.height },
    intrinsicSize: {
      ...image.intrinsicSize,
      width: Number.isFinite(width) ? width : 0,
      height: Number.isFinite(height) ? height : 0,
    },
  };
  if (views.size >= 8) views.delete(views.keys().next().value!);
  copyImageViewportRasterizer(image, view);
  views.set(density, view);
  densityViewOwners.set(view, image);
  return view;
}

export function imageRequestKey(img: DomNode, dom: DomTree): string {
  if (isSvgImageElement(img)) return JSON.stringify([svgImageHref(img) ?? "", img.attrs?.get("crossorigin") ?? ""]);
  const parent = img.parent === null ? undefined : dom.nodes.get(img.parent);
  const source = (node: DomNode) => ["src", "srcset", "sizes", "media", "type", "crossorigin", "data-src", "data-src-img", "data-srcset", "data-sizes"]
    .map((name) => node.attrs?.get(name) ?? "");
  const parts = [source(img)];
  if (parent?.tag === "picture") {
    for (const id of parent.children) {
      if (id === img.id) break;
      const child = dom.nodes.get(id);
      if (child?.tag === "source") parts.push(source(child));
    }
  }
  return JSON.stringify(parts);
}

const decodeCache = new Map<string, WeakRef<DecodedImage>>();
const recentDecodes = new Map<string, { readonly image: DecodedImage; readonly bytes: number }>();
const failedDecodes = new Set<string>();
const decodeAsyncInflight = new Map<string, Promise<DecodedImage | undefined>>();
let recentDecodeByteBudget = 24 * 1024 * 1024;
let recentDecodeEntryBudget = 512;
let failedDecodeEntryBudget = 2048;
let recentDecodedBytes = 0;
const expiredDecode = new FinalizationRegistry<{ readonly key: string; readonly reference: WeakRef<DecodedImage> }>(({ key, reference }) => {
  if (decodeCache.get(key) === reference) decodeCache.delete(key);
});

function decodedBytes(image: DecodedImage): number {
  const buffers = new Set<ArrayBufferLike>([image.pixels.buffer]);
  for (const frame of image.frames ?? []) buffers.add(frame.pixels.buffer);
  let bytes = 0;
  for (const buffer of buffers) bytes += buffer.byteLength;
  return bytes + (image.animation?.retainedBytes ?? 0);
}

function keepRecentDecode(key: string, image: DecodedImage): void {
  const previous = recentDecodes.get(key);
  if (previous !== undefined) {
    recentDecodes.delete(key);
    recentDecodes.set(key, previous);
    return;
  }
  const bytes = decodedBytes(image);
  if (bytes > recentDecodeByteBudget) return;
  recentDecodes.set(key, { image, bytes });
  recentDecodedBytes += bytes;
  trimRecentDecodes();
}

export function setImageDecodeBackground(background: boolean, hidden = 0): void {
  setSvgFontBackground(background);
  recentDecodeByteBudget = (background ? 2 : hidden >= 5 ? 6 : hidden >= 2 ? 12 : 24) * 1024 * 1024;
  recentDecodeEntryBudget = background ? 64 : hidden >= 5 ? 128 : hidden >= 2 ? 256 : 512;
  failedDecodeEntryBudget = background ? 128 : 2048;
  trimRecentDecodes();
  if (background) {
    for (const [key, ref] of decodeCache) if (!ref.deref()) decodeCache.delete(key);
    while (failedDecodes.size > failedDecodeEntryBudget) failedDecodes.delete(failedDecodes.values().next().value!);
  }
}

function trimRecentDecodes(): void {
  while (recentDecodedBytes > recentDecodeByteBudget || recentDecodes.size > recentDecodeEntryBudget) {
    const oldest = recentDecodes.entries().next().value;
    if (oldest === undefined) break;
    recentDecodedBytes -= oldest[1].bytes;
    recentDecodes.delete(oldest[0]);
  }
}

function cachedDecode(key: string): DecodedImage | null | undefined {
  if (failedDecodes.delete(key)) {
    failedDecodes.add(key);
    return null;
  }
  const reference = decodeCache.get(key);
  const image = reference?.deref();
  if (image !== undefined) keepRecentDecode(key, image);
  else if (reference !== undefined) decodeCache.delete(key);
  return image;
}

function rememberDecode(key: string, value: DecodedImage | undefined): DecodedImage | undefined {
  const active = decodeCache.get(key)?.deref();
  if (active !== undefined) {
    keepRecentDecode(key, active);
    return active;
  }
  if (value === undefined) {
    failedDecodes.delete(key);
    failedDecodes.add(key);
    while (failedDecodes.size > failedDecodeEntryBudget) {
      const oldest = failedDecodes.values().next().value;
      if (oldest === undefined) break;
      failedDecodes.delete(oldest);
    }
    return undefined;
  }
  failedDecodes.delete(key);
  const reference = new WeakRef(value);
  decodeCache.set(key, reference);
  expiredDecode.register(value, { key, reference });
  keepRecentDecode(key, value);
  return value;
}

export function decodedImageCacheStats(): { indexedEntries: number; recentEntries: number; recentBytes: number; failures: number; inflight: number } {
  return { indexedEntries: decodeCache.size, recentEntries: recentDecodes.size, recentBytes: recentDecodedBytes,
    failures: failedDecodes.size, inflight: decodeAsyncInflight.size };
}

function bytesKey(bytes: Uint8Array): string {
  return createHash("sha1").update(bytes).digest("hex");
}

/**
 * JPEG via jpeg-js — kept only as the SYNC-path fallback for JPEG when the
 * CanvasKit module is not initialized yet. Every other raster format decodes
 * through the Skia codec surface (RFC 0007).
 */
function decodeJpegFallback(bytes: Uint8Array): DecodedImage | undefined {
  if (sniffImageFormat(bytes) !== "jpeg") return undefined;
  const raw = jpegCodec().decode(bytes, { useTArray: true, formatAsRGBA: true });
  return {
    width: raw.width,
    height: raw.height,
    pixels: new Uint8ClampedArray(raw.data),
    format: "jpeg",
  };
}

function decodePngFast(bytes: Uint8Array): DecodedImage | undefined {
  try {
    const raw = decodePng(bytes);
    const pixels = new Uint8ClampedArray(raw.data.buffer, raw.data.byteOffset, raw.data.byteLength);
    return { width: raw.width, height: raw.height, pixels, format: "png" };
  } catch {
    return undefined;
  }
}

export function tryDecode(bytes: Uint8Array): DecodedImage | undefined {
  const key = bytesKey(bytes);
  const cached = cachedDecode(key);
  if (cached !== undefined) return cached ?? undefined;
  const format = sniffImageFormat(bytes);
  const warm = canvasKitIfReady() !== undefined;
  const animatedPng = format === "png" && pngIsAnimated(bytes);
  let decoded: DecodedImage | undefined;
  try {
    if (format === "svg") {
      const prepared = prepareExternalSvgImage(bytes);
      decoded = decodeImageBytes(prepared.bytes, prepared.fonts);
    } else if (format !== "png") {
      decoded = decodeImageBytes(bytes) ?? decodeJpegFallback(bytes);
    } else if (animatedPng && (warm || canvasKitDeferred())) {
      decoded = decodeImageBytes(bytes) ?? decodePngFast(bytes);
    } else {
      decoded = decodePngFast(bytes) ?? decodeImageBytes(bytes);
    }
  } catch {
    decoded = undefined;
  }
  const complete = !(animatedPng && !warm && !canvasKitIfReady()) &&
    (decoded !== undefined || format === "jpeg" || (warm && format !== "svg" && format !== "avif"));
  return complete ? rememberDecode(key, decoded) : decoded;
}

export function warmDecodeImageBytes(bytes: Uint8Array, svgScale = 1, svgFonts?: readonly SvgFontSource[]): Promise<DecodedImage | undefined> {
  return tryDecodeAsync(bytes, svgScale, svgFonts);
}

export function cachedDecodedImage(bytes: Uint8Array): DecodedImage | undefined {
  return cachedDecode(bytesKey(bytes)) ?? undefined;
}

export function collectFirstImageNodes(dom: DomTree, maxImages: number): NodeId[] {
  const ids: NodeId[] = [];
  const visit = (id: NodeId): void => {
    if (ids.length >= maxImages) return;
    const node = dom.nodes.get(id);
    if (node === undefined) return;
    if (isResourceImageElement(node)) {
      ids.push(node.id);
    }
    for (const child of node.children) visit(child);
  };
  visit(dom.root);
  return ids;
}

const fontBuffers = new WeakMap<Uint8Array, number>();
let nextFontBuffer = 0;

function svgFontKey(font: SvgFontSource): readonly [string, number, number] {
  let serial = fontBuffers.get(font.bytes);
  if (serial === undefined) {
    serial = ++nextFontBuffer;
    fontBuffers.set(font.bytes, serial);
  }
  return [font.family, font.index, serial];
}

async function tryDecodeAsync(bytes: Uint8Array, svgScale = 1, svgFonts?: readonly SvgFontSource[]): Promise<DecodedImage | undefined> {
  const scale = svgScale > 1 && sniffImageFormat(bytes) === "svg" ? svgScale : 1;
  const base = scale === 1 ? bytesKey(bytes) : `${bytesKey(bytes)}@${scale}`;
  const key = svgFonts === undefined ? base : `${base}@svg-fonts=${JSON.stringify(svgFonts.map(svgFontKey))}`;
  const cached = cachedDecode(key);
  if (cached !== undefined) return cached ?? undefined;
  const existing = decodeAsyncInflight.get(key);
  if (existing !== undefined) return existing;

  const work = (async (): Promise<DecodedImage | undefined> => {
    try {
      if (sniffImageFormat(bytes) === "png") {
        if (pngIsAnimated(bytes)) return (await decodeImageBytesAsync(bytes)) ?? decodePngFast(bytes);
        return decodePngFast(bytes) ?? await decodeImageBytesAsync(bytes);
      }
      if (svgFonts === undefined && sniffImageFormat(bytes) === "svg") {
        const prepared = prepareExternalSvgImage(bytes);
        return await decodeImageBytesAsync(prepared.bytes, scale, prepared.fonts);
      }
      return (await decodeImageBytesAsync(bytes, scale, svgFonts)) ?? decodeJpegFallback(bytes);
    } catch {
      return undefined;
    }
  })().then((decoded) => rememberDecode(key, decoded));

  decodeAsyncInflight.set(key, work);
  try {
    return await work;
  } finally {
    decodeAsyncInflight.delete(key);
  }
}

/** Decode a `data:` URL to bytes (base64 or percent-encoded). */
export function decodeDataUrl(src: string): Uint8Array | undefined {
  if (src.slice(0, 5).toLowerCase() !== "data:") {
    return undefined;
  }
  const comma = src.indexOf(",");
  if (comma === -1) {
    return undefined;
  }
  const meta = src.slice(5, comma);
  const payload = src.slice(comma + 1);
  const base64 = /;base64\s*$/i.test(meta);
  if (base64 && !payload.includes("%")) return Uint8Array.from(Buffer.from(payload, "base64"));
  const bytes = new TextEncoder().encode(payload);
  const firstEscape = bytes.indexOf(37);
  let decoded = bytes;
  if (firstEscape !== -1) {
    const hex = (value: number | undefined): number => {
      if (value === undefined) return -1;
      if (value >= 48 && value <= 57) return value - 48;
      const lower = value | 32;
      return lower >= 97 && lower <= 102 ? lower - 87 : -1;
    };
    let write = firstEscape;
    for (let read = firstEscape; read < bytes.length; read += 1) {
      const value = bytes[read]!;
      if (value === 37) {
        const high = hex(bytes[read + 1]);
        const low = hex(bytes[read + 2]);
        if (high !== -1 && low !== -1) {
          bytes[write++] = high * 16 + low;
          read += 2;
          continue;
        }
      }
      bytes[write++] = value;
    }
    decoded = bytes.subarray(0, write);
  }
  if (base64) {
    const encoded = Buffer.from(decoded.buffer, decoded.byteOffset, decoded.byteLength).toString("latin1");
    return Uint8Array.from(Buffer.from(encoded, "base64"));
  }
  return decoded;
}

export function decodeInlineImage(src: string): DecodedImage | undefined {
  try {
    const bytes = decodeDataUrl(src);
    return bytes === undefined ? undefined : tryDecode(bytes);
  } catch {
    return undefined;
  }
}
