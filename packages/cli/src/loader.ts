/**
 * loader.ts — the resource-loading phase (M2.3: "open a real URL").
 *
 * ## Why a separate async phase (and not inside the kernel)
 *
 * The render pipeline (`qDom → … → qPaint`) is a graph of PURE, SYNCHRONOUS
 * kernel queries — that purity is what makes the incremental kernel sound. Real
 * networking is ASYNC and effectful, so it does NOT belong inside a query. This
 * module is the async phase that runs BEFORE the sync pipeline: it fetches the
 * document's subresources (external `<link rel=stylesheet>` and `<img>`) into a
 * content-addressed cache, then the existing sync collectors
 * (`collectStylesheets` / `collectImages`) read that cache through their
 * already-wired sync `loadExternal` / `ImageLoader` hooks. The pure pipeline is
 * untouched; async I/O is confined here (design.md §8.1: reuse the network
 * stack as irreducible infrastructure — here Node's global `fetch`).
 *
 * Resolution: subresource hrefs may be relative; they resolve against the
 * document's effective base URL (the frozen URL of the first `<base href>`, or
 * the document URL when that base is absent/invalid/disallowed) via the WHATWG
 * URL parser. A fetch that fails (network, 404, non-OK) yields `undefined` — a
 * broken subresource is a graceful web condition (the document renders without
 * it), never a thrown error.
 */
import { isHtmlElement, type DomNode, type DomTree, type NodeId } from "@browser-engine/ir";
import { crossoriginSettings } from "@browser-engine/guest";
import type { MediaEnvironment } from "@browser-engine/css-parser";

import { imageSourceCandidates, parseSrcset } from "./images.js";
import { isActiveStylesheetLink, isEnabledStylesheetLink } from "./link-rel.js";

import { resolveUrl } from "./resource-url.js";

export { resolveUrl };

/** Fetch a URL to bytes, or `undefined` on any failure (injected for tests). */
export type FetchFn = (url: string) => Promise<Uint8Array | undefined>;

/** A loaded subresource cache, keyed by ABSOLUTE resolved URL. */
export type ResourceCache = ReadonlyMap<string, Uint8Array>;

export interface ResourceSource {
  readonly url: string;
  readonly originClean?: boolean;
  readonly referrerPolicy?: string;
}

export interface ResourceLoader {
  (href: string): Uint8Array | undefined;
  readonly source?: (href: string) => ResourceSource | undefined;
  readonly requiresElementRequest?: (href: string) => boolean;
}

/** Stable diagnostic for one attempted external resource fetch. */
export interface ResourceLoadEvent {
  readonly url: string;
  readonly status: "loaded" | "missing";
  readonly byteLength: number;
}

/** Loaded subresource cache plus stable fetch diagnostics. */
export interface ResourceLoadResult {
  readonly cache: ResourceCache;
  readonly events: readonly ResourceLoadEvent[];
}

export const DEFAULT_FETCH_TIMEOUT_MS = 8_000;

/**
 * The User-Agent sent for every resource fetch. A real browser UA string avoids
 * bot-detection walls (e.g. verification/captcha pages) that many sites serve to
 * bare Node fetch, which sends no `User-Agent` by default.
 */
export const BROWSER_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 BrowserEngineShia/0.0";

/** Default `Accept` for a top-level HTML navigation. */
const DEFAULT_ACCEPT =
  "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8";

/**
 * Content-type-aware `Accept` for subresources. Stylesheets get the CSS accept
 * list; images get the image accept list; everything else gets the default.
 */
function acceptFor(url: string): string {
  if (/\.css(\?|$)/i.test(url)) {
    return "text/css,*/*;q=0.1";
  }
  if (/\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)(\?|$)/i.test(url)) {
    return "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";
  }
  return DEFAULT_ACCEPT;
}

/**
 * Build the browser-like request headers for a single resource fetch. Mirrors
 * the headers a real browser sends for a top-level navigation / subresource so
 * the document and its external CSS/images are returned as real content rather
 * than bot walls.
 */
function browserHeaders(url: string): Record<string, string> {
  // Fetch Metadata destination follows the accept guess (script/style/image/
  // document); Chrome sends these on every request and bot-walls gate on them.
  const dest = /\.css(\?|$)/i.test(url)
    ? "style"
    : /\.(png|jpe?g|gif|webp|avif|svg|ico|bmp)(\?|$)/i.test(url)
      ? "image"
      : /\.m?js(\?|$)/i.test(url)
        ? "script"
        : "document";
  const mode = dest === "document" ? "navigate" : "no-cors";
  const headers: Record<string, string> = {
    "User-Agent": BROWSER_USER_AGENT,
    Accept: acceptFor(url),
    "Accept-Language": "en-US,en;q=0.9,zh-CN;q=0.8,zh;q=0.7",
    "Accept-Encoding": "gzip, deflate, br",
    "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
    "sec-ch-ua-mobile": "?0",
    "sec-ch-ua-platform": '"macOS"',
    "sec-fetch-dest": dest,
    "sec-fetch-mode": mode,
    "sec-fetch-site": "none",
  };
  if (dest === "document") {
    headers["sec-fetch-user"] = "?1";
    headers["Upgrade-Insecure-Requests"] = "1";
  }
  return headers;
}

export const defaultFetch = async (url: string, resolved?: (url: string) => void): Promise<Uint8Array | undefined> => {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, DEFAULT_FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      redirect: "follow",
      headers: browserHeaders(url),
    });
    if (!res.ok) {
      return undefined;
    }
    const bytes = new Uint8Array(await res.arrayBuffer());
    resolved?.(res.url || url);
    return bytes;
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
};

/** The URL base used for document subresources: frozen first `<base href>`, else the document URL. */
export function documentBaseUrl(dom: DomTree, documentUrl: string): string {
  return explicitDocumentBaseUrl(dom, documentUrl) ?? documentUrl;
}

export function explicitDocumentBaseUrl(dom: DomTree, documentUrl: string): string | null {
  const href = resourceElements(dom, true).base;
  return href === undefined ? null : resolveDocumentBaseHref(href, documentUrl);
}

export function resolveDocumentBaseHref(href: string, documentUrl: string): string {
  const resolved = resolveUrl(href, documentUrl);
  return resolved === null || isDisallowedBaseUrl(resolved) ? documentUrl : resolved;
}

/** HTML disallows data:/javascript: document bases; they freeze back to the fallback URL. */
function isDisallowedBaseUrl(url: string): boolean {
  try {
    const scheme = new URL(url).protocol;
    return scheme === "data:" || scheme === "javascript:";
  } catch {
    return true;
  }
}

/**
 * Discover the absolute URLs of a document's EXTERNAL subresources — external
 * `<link rel=stylesheet href>` and `<img src>` (inline `data:` URLs need no
 * fetch and are skipped). Deduplicated, in document order.
 */
export function discoverSubresources(
  dom: DomTree,
  documentUrl: string,
  options: {
    readonly stylesheetsOnly?: boolean;
    readonly stylesheetMedia?: MediaEnvironment;
    readonly shouldFetchStylesheet?: (link: DomNode) => boolean;
    /** RFC 0027: the document's CSP — `style-src`/`img-src` gate each
     *  discovered URL; `upgrade-insecure-requests`/`block-all-mixed-content`
     *  rewrite/refuse http targets. */
    readonly csp?: import("./csp.js").CspContext | null;
  } = {},
): string[] {
  const { base, elements } = resourceElements(dom);
  const baseUrl = base === undefined ? documentUrl : resolveDocumentBaseHref(base, documentUrl);
  const urls = new Set<string>();
  const stylesheetsOnly = options.stylesheetsOnly === true;
  const csp = options.csp ?? null;
  const add = (
    href: string | undefined,
    opts: { readonly allowEmpty?: boolean; readonly kind: "img" | "style" },
  ): void => {
    if (href === undefined || (!opts.allowEmpty && href.length === 0) || isDataUrl(href)) {
      return;
    }
    const abs = resolveUrl(href, baseUrl);
    if (abs !== null) {
      if (csp !== null) {
        const gated = csp.gateSubresourceUrl(abs);
        if (gated.blocked || !csp.check(opts.kind, gated.url).allowed) return;
        urls.add(gated.url);
        return;
      }
      urls.add(abs);
    }
  };
  for (const node of elements) {
    if (node.kind !== "element") {
      continue;
    }
    if (isActiveStylesheetLink(node, options.stylesheetMedia)) {
      if (options.shouldFetchStylesheet?.(node) !== false) {
        add(node.attrs?.get("href"), { allowEmpty: true, kind: "style" });
      }
    } else if (!stylesheetsOnly && node.tag === "img") {
      for (const src of imageSourceCandidates(node, false, dom)) add(src, { kind: "img" });
    }
  }
  return [...urls];
}

/**
 * RFC 0028: the document's `crossorigin` attributes as a per-URL request
 * map — `img[src|srcset]`, `source`, `link[rel=stylesheet]`, and
 * `script[src]` elements carrying a CORS settings attribute pin the fetch
 * mode/credentials of their resolved URL. Absent attribute ⇒ the URL is
 * absent from the map (the element keeps its default no-cors fetch).
 */
export function collectCrossoriginSettings(
  dom: DomTree,
  documentUrl: string,
): ReadonlyMap<string, { readonly mode: "cors"; readonly credentials: "same-origin" | "include" }> {
  return crossoriginMap(dom, documentUrl, resourceElements(dom));
}

export function documentFetchSettings(dom: DomTree, documentUrl: string, responsePolicy?: string) {
  const resources = resourceElements(dom);
  return {
    referrerPolicy: referrerFromElements(resources.elements, responsePolicy),
    crossMap: crossoriginMap(dom, documentUrl, resources),
  };
}

function crossoriginMap(dom: DomTree, documentUrl: string, { base, elements }: ResourceElements) {
  const baseUrl = base === undefined ? documentUrl : resolveDocumentBaseHref(base, documentUrl);
  const out = new Map<string, { mode: "cors"; credentials: "same-origin" | "include" }>();
  const collect = (
    href: string | undefined,
    settings: { readonly mode: "cors"; readonly credentials: "same-origin" | "include" } | null,
  ): void => {
    if (settings === null || href === undefined || href.length === 0 || isDataUrl(href)) return;
    const abs = resolveUrl(href, baseUrl);
    if (abs !== null) out.set(abs, settings);
  };
  for (const node of elements) {
    if (node.kind !== "element") continue;
    const settings = crossoriginSettings(node.attrs?.get("crossorigin"));
    if (settings === null) continue;
    if (node.tag === "img") {
      collect(node.attrs?.get("src"), settings);
      for (const { url } of parseSrcset(node.attrs?.get("srcset") ?? "")) collect(url, settings);
      const parent = node.parent === null ? undefined : dom.nodes.get(node.parent);
      if (parent?.tag === "picture") {
        for (const id of parent.children) {
          if (id === node.id) break;
          const source = dom.nodes.get(id);
          if (source?.tag !== "source") continue;
          for (const { url } of parseSrcset(source.attrs?.get("srcset") ?? "")) collect(url, settings);
        }
      }
    } else if (node.tag === "video" || node.tag === "audio") {
      // RFC 0035: `crossorigin` media fetches are cors-mode too (the media
      // element's own src, its <source> children, and the poster image).
      collect(node.attrs?.get("src"), settings);
      collect(node.tag === "video" ? node.attrs?.get("poster") : undefined, settings);
      for (const childId of node.children) {
        const c = dom.nodes.get(childId);
        if (c?.tag === "source") collect(c.attrs?.get("src"), settings);
      }
    } else if (isActiveStylesheetLink(node) || (node.tag === "script" && node.attrs?.has("src"))) {
      collect(node.attrs?.get("href") ?? node.attrs?.get("src"), settings);
    }
  }
  return out;
}

/**
 * RFC 0029: resolved subresource URL → Fetch destination map. Same
 * discovery rules as {@link discoverSubresources} (link stylesheet →
 * "style"; img/source/srcset → "image") so the network stack can apply
 * Mixed Content Level 2 (image upgrades; style blocks) and correct
 * Sec-Fetch-* metadata. CSP gating is NOT repeated here — the discovery
 * pass owns it.
 */
export function collectSubresourceDestinations(
  dom: DomTree,
  documentUrl: string,
): ReadonlyMap<string, "image" | "style" | "video" | "audio"> {
  const { base, elements } = resourceElements(dom);
  const baseUrl = base === undefined ? documentUrl : resolveDocumentBaseHref(base, documentUrl);
  const out = new Map<string, "image" | "style" | "video" | "audio">();
  const add = (href: string | undefined, dest: "image" | "style" | "video" | "audio"): void => {
    if (href === undefined || href.length === 0 || isDataUrl(href)) return;
    const abs = resolveUrl(href, baseUrl);
    if (abs !== null) out.set(abs, dest);
  };
  for (const node of elements) {
    if (node.kind !== "element") continue;
    if (isActiveStylesheetLink(node)) {
      add(node.attrs?.get("href"), "style");
    } else if (node.tag === "img") {
      add(node.attrs?.get("src"), "image");
      for (const { url } of parseSrcset(node.attrs?.get("srcset") ?? "")) add(url, "image");
    } else if (node.tag === "video" || node.tag === "audio") {
      // RFC 0035: media elements declare their real Fetch destinations —
      // "video"/"audio" for the resource + <source> children, "image" for
      // the poster frame.
      const dest = node.tag === "video" ? "video" : "audio";
      add(node.attrs?.get("src"), dest);
      add(node.tag === "video" ? node.attrs?.get("poster") : undefined, "image");
      for (const childId of node.children) {
        const c = dom.nodes.get(childId);
        if (c?.tag === "source") add(c.attrs?.get("src"), dest);
      }
    } else if (node.tag === "source") {
      // A <source> under a media element was already collected by its
      // parent's branch above; here only <picture> image sources remain.
      const parent = node.parent !== null && node.parent !== undefined
        ? dom.nodes.get(node.parent)?.tag
        : undefined;
      if (parent === "video" || parent === "audio") continue;
      add(node.attrs?.get("src"), "image");
      for (const { url } of parseSrcset(node.attrs?.get("srcset") ?? "")) add(url, "image");
    }
  }
  return out;
}

type ResourceElements = {
  base: string | undefined;
  elements: DomNode[];
  images: boolean;
  svg: boolean;
  complex?: boolean;
  imageIds?: NodeId[];
  mediaIds?: NodeId[];
};
const parsedResources = new WeakMap<DomTree, ResourceElements>();
const trackedResources = new WeakSet<DomTree>();

export function trackResourceElements(dom: DomTree): void {
  trackedResources.add(dom);
}

function resourceTag(tag: string | undefined): boolean {
  return tag === "link" || tag === "img" || tag === "source" || tag === "meta" ||
    tag === "script" || tag === "video" || tag === "audio";
}

export function invalidateResourceElements(dom: DomTree, tag?: string): void {
  if (tag === undefined || tag === "base" || resourceTag(tag)) parsedResources.delete(dom);
}

export function mayHaveDocumentImages(dom: DomTree): boolean {
  return parsedResources.get(dom)?.images ?? true;
}

export function mayHaveInlineSvg(dom: DomTree): boolean {
  return parsedResources.get(dom)?.svg ?? true;
}

const noResources: readonly NodeId[] = Object.freeze([]);

export function indexedResourceIds(dom: DomTree, key: "imageIds" | "mediaIds"): readonly NodeId[] | undefined {
  const index = parsedResources.get(dom);
  if (!index || index.complex) return;
  return index[key] ?? noResources;
}

function resourceElements(dom: DomTree, baseOnly = false): ResourceElements {
  const cached = parsedResources.get(dom);
  if (cached) return cached;
  const reusable = trackedResources.has(dom) || Object.isFrozen(dom) && Object.isFrozen(dom.nodes);
  const collect = reusable || !baseOnly;
  const result: ResourceElements = { base: undefined, elements: [], images: false, svg: false };
  const pending = [dom.root];
  while (pending.length) {
    const node = dom.nodes.get(pending.pop()!);
    if (!node) continue;
    if (node.kind === "element") {
      const tag = node.tag;
      if (node.shadow !== undefined) result.images = result.svg = true;
      if (node.shadow !== undefined || tag === "template" || tag === "iframe" || tag === "embed" || tag === "object") {
        result.complex = true;
      }
      if (tag === "img" || tag === "image") {
        result.images = true;
        if (reusable && !result.complex) {
          if (result.imageIds?.length === 512) result.complex = true;
          else (result.imageIds ??= []).push(node.id);
        }
      }
      if (reusable && !result.complex && (tag === "video" || tag === "audio")) (result.mediaIds ??= []).push(node.id);
      if (tag === "svg") result.svg = true;
      if (tag === "template" && node.templateContent === undefined && isHtmlElement(node)) continue;
      if (tag === "base" && result.base === undefined) {
        result.base = node.attrs?.get("href");
        if (!collect && result.base !== undefined) return result;
      } else if (collect && resourceTag(tag)) result.elements.push(node);
    }
    const children = node.children;
    for (let i = children.length - 1; i >= 0; i--) pending.push(children[i]!);
  }
  if (reusable && result.elements.length <= 512) {
    if (result.complex) {
      delete result.imageIds;
      delete result.mediaIds;
    } else {
      if (result.imageIds) Object.freeze(result.imageIds);
      if (result.mediaIds) Object.freeze(result.mediaIds);
    }
    parsedResources.set(dom, result);
  }
  return result;
}

/** URL schemes are ASCII case-insensitive. */
function isDataUrl(href: string): boolean {
  return href.slice(0, 5).toLowerCase() === "data:";
}

/**
 * Fetch every external subresource of `dom` (resolved against `baseUrl`) into a
 * {@link ResourceCache}. Fetches run concurrently; a failed fetch is simply
 * absent from the cache (the collectors then skip that resource gracefully).
 */
export async function loadResources(
  dom: DomTree,
  baseUrl: string,
  fetchFn: FetchFn = defaultFetch,
): Promise<ResourceCache> {
  return (await loadResourcesWithTrace(dom, baseUrl, fetchFn)).cache;
}

/** Fetch subresources and retain deterministic per-resource diagnostics. */
export async function loadResourcesWithTrace(
  dom: DomTree,
  baseUrl: string,
  fetchFn: FetchFn = defaultFetch,
  options: {
    readonly stylesheetsOnly?: boolean;
    readonly stylesheetMedia?: MediaEnvironment;
    readonly shouldFetchStylesheet?: (link: DomNode) => boolean;
    readonly existing?: ResourceCache;
    /** RFC 0027: CSP gate for the discovered URLs (style-src/img-src +
     *  upgrade/mixed-content). */
    readonly csp?: import("./csp.js").CspContext | null;
  } = {},
): Promise<ResourceLoadResult> {
  const urls = discoverSubresources(dom, baseUrl, options);
  return loadResourceUrlsWithTrace(urls, fetchFn, options.existing);
}

export async function loadResourceUrlsWithTrace(
  urls: Iterable<string>,
  fetchFn: FetchFn = defaultFetch,
  existing?: ResourceCache,
): Promise<ResourceLoadResult> {
  const cache = new Map<string, Uint8Array>();
  if (existing !== undefined) {
    for (const [k, v] of existing) cache.set(k, v);
  }
  const pending = [...urls].filter((url) => !cache.has(url));
  const events = await Promise.all(
    pending.map(async (url): Promise<ResourceLoadEvent> => {
      const bytes = await fetchFn(url);
      if (bytes !== undefined) {
        cache.set(url, bytes);
        return Object.freeze({ url, status: "loaded", byteLength: bytes.byteLength });
      }
      return Object.freeze({ url, status: "missing", byteLength: 0 });
    }),
  );
  return Object.freeze({
    cache,
    events: Object.freeze(events),
  });
}

/**
 * Build the SYNC `loadExternal` hook the collectors call: it resolves a raw
 * href against the document's effective base URL and returns the pre-fetched
 * bytes from the cache (or `undefined` if the resource was not loaded).
 */
export function cacheLoader(
  cache: ResourceCache,
  baseUrl: string,
  sources?: ReadonlyMap<string, ResourceSource>,
  elementRequests?: ReadonlySet<string>,
): ResourceLoader {
  const load = (href: string): Uint8Array | undefined => {
    const abs = resolveUrl(href, baseUrl);
    return abs === null ? undefined : cache.get(abs);
  };
  return Object.assign(load, {
    ...(sources === undefined ? {} : { source: (href: string) => sources.get(resolveUrl(href, baseUrl) ?? href) }),
    ...(elementRequests === undefined || elementRequests.size === 0 ? {} : {
      requiresElementRequest: (href: string) => elementRequests.has(resolveUrl(href, baseUrl) ?? href),
    }),
  });
}

const REFERRER_POLICIES: ReadonlySet<string> = new Set([
  "no-referrer",
  "no-referrer-when-downgrade",
  "origin",
  "origin-when-cross-origin",
  "same-origin",
  "strict-origin",
  "strict-origin-when-cross-origin",
  "unsafe-url",
]);

export function referrerPolicyToken(value: string | undefined): string | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized !== undefined && REFERRER_POLICIES.has(normalized) ? normalized : undefined;
}

export function headerReferrerPolicy(value: string | undefined): string | undefined {
  let policy: string | undefined;
  for (const token of value?.split(",") ?? []) {
    const candidate = referrerPolicyToken(token);
    if (candidate !== undefined) policy = candidate;
  }
  return policy;
}

export function documentReferrerPolicy(dom: DomTree, responsePolicy?: string): string | undefined {
  return referrerFromElements(resourceElements(dom).elements, responsePolicy);
}

function referrerFromElements(elements: readonly DomNode[], responsePolicy?: string): string | undefined {
  let policy = headerReferrerPolicy(responsePolicy);
  for (const node of elements) {
    if (node.kind !== "element" || node.tag !== "meta") continue;
    const name = node.attrs?.get("name");
    if (name === undefined || name.trim().toLowerCase() !== "referrer") continue;
    const candidate = referrerPolicyToken(node.attrs?.get("content"));
    if (candidate !== undefined) policy = candidate;
  }
  return policy;
}

interface StylesheetRequestSettings {
  readonly mode: "cors" | "no-cors";
  readonly credentials: "same-origin" | "include";
  readonly referrerPolicy?: string;
}

export function collectStylesheetRequestSettings(
  dom: DomTree, documentUrl: string, referrerPolicy: string | undefined, csp: import("./csp.js").CspContext,
): ReadonlyMap<string, StylesheetRequestSettings | null> {
  const { base, elements } = resourceElements(dom);
  const baseUrl = base === undefined ? documentUrl : resolveDocumentBaseHref(base, documentUrl);
  const result = new Map<string, StylesheetRequestSettings | null>();
  for (const node of elements) {
    if (!isEnabledStylesheetLink(node)) continue;
    const href = node.attrs?.get("href");
    if (href === undefined || isDataUrl(href)) continue;
    const resolved = resolveUrl(href, baseUrl);
    if (resolved === null) continue;
    const { url, blocked } = csp.gateSubresourceUrl(resolved);
    if (blocked) continue;
    const previous = result.get(url);
    if (previous === null) continue;
    const cors = crossoriginSettings(node.attrs?.get("crossorigin"));
    const policy = referrerPolicyToken(node.attrs?.get("referrerpolicy")) ?? referrerPolicy;
    const mode = cors?.mode ?? "no-cors";
    const credentials = cors?.credentials ?? "include";
    if (previous === undefined) {
      result.set(url, { mode, credentials, ...(policy === undefined ? {} : { referrerPolicy: policy }) });
    } else if (mode !== previous.mode || credentials !== previous.credentials) {
      result.set(url, null);
    }
  }
  return result;
}

/** Re-export the NodeId type position used by image-cache callers. */
export type { NodeId };
