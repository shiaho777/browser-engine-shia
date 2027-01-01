/**
 * `webfonts.ts` — the `@font-face` loading phase (RFC 0006).
 *
 * Same architecture as `loader.ts`'s image/stylesheet model: real fetching is
 * async and effectful, so it happens in a phase BEFORE the synchronous render
 * pipeline — never inside a kernel query. The flow per descriptor:
 *
 *   parseFontFaceRule → walk `src` in order →
 *     `local(name)`   → `registry.findLocal` (no fetch — name-table match)
 *     `url(u)`        → `data:` payload decoded inline → prefetched
 *                       ResourceCache → `fetchBytes` → sniff sfnt/WOFF →
 *                       faceFromSourceBytes → registry.register(scope)
 *
 * The FIRST usable source wins (CSS Fonts §4.3 source-list semantics). A
 * registered face is tagged with the page's `scope` so it resolves only for
 * that page's shaper — never another tab's `font-family`, never the generic
 * fallback chain.
 */
import { readCssIdentifier, readCssString, serializeCssString, splitCssAtTopLevel, type StyleSheet } from "@browser-engine/ir";
import { expandShorthand } from "@browser-engine/generator/shorthand-expansion";
import {
  collectFontFaceDescriptors,
  fontFaceFormatSupported,
  fontStretchWidthClass,
  parseFontFaceRule,
  type FontFaceDescriptor,
} from "@browser-engine/font/descriptors";
import type { FontFace, FontRegistrationInfo, FontRegistry, FontSelect, WebFontDefinition } from "@browser-engine/font";

import type { FetchFn, ResourceCache } from "./loader.js";
import { resolveUrl } from "./resource-url.js";

export type WebFontRegistry = Pick<FontRegistry, "faces" | "findLocal" | "useWebFonts" | "matchingWebFonts">;

/** Stable diagnostic for one attempted `@font-face` registration. */
export interface WebFontEvent {
  readonly family: string;
  readonly status: "registered" | "all-sources-failed";
  /** The source that succeeded (`url:`, `local:`), or the last failure reason. */
  readonly detail: string;
}

/** Options for {@link registerFontFaces}. */
export interface WebFontOptions {
  readonly displayTimeline?: boolean;
  readonly brokerFontUrls?: boolean;
  readonly decode?: (bytes: Uint8Array) => FontFace | null;
  /** The resource cache the loader phase already filled (optional). */
  readonly cache?: ResourceCache | undefined;
  /**
   * A synchronous href→bytes loader (the document's `cacheLoader`) — consulted
   * before `fetchBytes`; resolves relative hrefs itself.
   */
  readonly load?: ((href: string) => Uint8Array | undefined) | undefined;
  /** Fetch for non-cached URLs (defaults to Node's real `fetch`). */
  readonly fetchBytes?: FetchFn | undefined;
  /** RFC 0027: the document's CSP — `font-src` gates `url()` sources
   *  (`local()` is not a fetch). A refused source is skipped like a 404. */
  readonly csp?: import("./csp.js").CspContext | null;
}

/** Decode a `data:` URL payload (base64 or percent-encoded) → bytes. */
function decodeDataUrlBytes(url: string): Uint8Array | undefined {
  const comma = url.indexOf(",");
  if (comma === -1 || url.slice(0, 5).toLowerCase() !== "data:") return undefined;
  const meta = url.slice(5, comma);
  const payload = url.slice(comma + 1);
  if (/(?:^|;)base64/i.test(meta)) {
    try {
      return Uint8Array.from(Buffer.from(payload, "base64"));
    } catch {
      return undefined;
    }
  }
  try {
    return new TextEncoder().encode(decodeURIComponent(payload));
  } catch {
    return undefined;
  }
}

type FontCandidate =
  | { readonly face: FontFace; readonly detail: string }
  | { readonly url: string };

interface FontResource {
  readonly promise: Promise<FontFace | null>;
  face: FontFace | null | undefined;
}

interface FontLoadContext {
  readonly started: () => void;
  readonly registry: WebFontRegistry;
  readonly baseUrl: string;
  readonly options: WebFontOptions;
  readonly network: boolean;
  readonly resources: Map<string, FontResource>;
  readonly pending: Set<Promise<WebFontEvent>>;
  changed(font: WebFont): void;
}

function fontUrl(source: string, baseUrl: string, csp: WebFontOptions["csp"]): string | null {
  const url = resolveUrl(source, baseUrl);
  if (url === null || csp === undefined || csp === null) return url;
  const gated = csp.gateSubresourceUrl(url);
  return gated.blocked || !csp.check("font", gated.url).allowed ? null : gated.url;
}

export async function fetchDocumentFontResource(
  url: string, baseUrl: string, options: WebFontOptions,
): Promise<Uint8Array | undefined> {
  const address = fontUrl(url, baseUrl, options.csp);
  if (address === null) return undefined;
  return decodeDataUrlBytes(address) ?? options.cache?.get(address) ?? options.load?.(address) ?? await options.fetchBytes?.(address);
}

function* fontCandidates(descriptor: FontFaceDescriptor, context: FontLoadContext): IterableIterator<FontCandidate> {
  const { registry, baseUrl, options } = context;
  for (const source of descriptor.sources) {
    if (source.kind === "local") {
      const face = registry.faces[registry.findLocal(source.name)];
      if (face !== undefined) yield { face, detail: `local:${source.name}` };
      continue;
    }
    if (!fontFaceFormatSupported(source.format)) continue;
    const url = fontUrl(source.url, baseUrl, options.csp);
    if (url === null) continue;
    const bytes = options.brokerFontUrls === true ? undefined
      : decodeDataUrlBytes(url) ?? options.cache?.get(url) ?? options.load?.(url);
    if (bytes === undefined) {
      const cached = context.resources.get(url)?.face;
      if (cached) yield { face: cached, detail: `url:${url}` };
      else if (cached === undefined && context.network && (options.brokerFontUrls === true || !url.startsWith("data:"))) yield { url };
      continue;
    }
    const face = options.decode?.(bytes);
    if (face !== null && face !== undefined) yield { face, detail: `url:${url}` };
  }
}

async function decodeFont(bytes: Uint8Array, options: WebFontOptions): Promise<FontFace | null> {
  try {
    const decode = options.decode ?? (await import("@browser-engine/font/source")).faceFromSourceBytes;
    return decode(bytes);
  } catch {
    return null;
  }
}

async function fetchFont(url: string, options: WebFontOptions): Promise<FontFace | null> {
  try {
    const fetchBytes = options.fetchBytes ?? (await import("./loader.js")).defaultFetch;
    const bytes = await fetchBytes(url);
    return bytes === undefined ? null : await decodeFont(bytes, options);
  } catch {
    return null;
  }
}

export class WebFont implements WebFontDefinition {
  readonly info: FontRegistrationInfo;
  face: FontFace | undefined;
  event: WebFontEvent | undefined;
  completion: Promise<WebFontEvent> | undefined;
  blocked = false;
  #displayExpiresAt = Infinity;
  #skippedOptional = false;
  #finished: Promise<WebFontEvent> | undefined;
  #finish: ((event: WebFontEvent) => void) | undefined;
  #connected: boolean;
  errorName: "SyntaxError" | "NetworkError" = "NetworkError";
  #blockTimer: ReturnType<typeof setTimeout> | undefined;
  #expiryTimer: ReturnType<typeof setTimeout> | undefined;

  constructor(readonly descriptor: FontFaceDescriptor, order: number, readonly key: string, public context: FontLoadContext,
    readonly scripted = false) {
    this.info = descriptorInfo(descriptor, order);
    this.#connected = !scripted;
  }

  get failed(): boolean {
    return this.event?.status === "all-sources-failed" || this.face === undefined && performance.now() >= this.#displayExpiresAt;
  }

  get status(): "unloaded" | "loading" | "loaded" | "error" {
    if (this.event !== undefined) return this.event.status === "registered" ? "loaded" : "error";
    return this.completion === undefined ? "unloaded" : "loading";
  }

  get finished(): Promise<WebFontEvent> {
    this.#finished ??= this.event === undefined
      ? new Promise((resolve) => { this.#finish = resolve; })
      : Promise.resolve(this.event);
    return this.#finished;
  }

  setConnected(connected: boolean): void {
    if (this.#connected === connected) return;
    this.#connected = connected;
    const completion = this.completion;
    if (completion === undefined || this.event !== undefined) return;
    if (connected) this.#track(completion);
    else this.context.pending.delete(completion);
  }

  initialize(binary: Uint8Array | undefined, valid: boolean): void {
    if (!valid) {
      this.errorName = "SyntaxError";
      this.#complete();
    } else if (binary !== undefined) {
      this.errorName = "SyntaxError";
      this.#track(decodeFont(binary, this.context.options).then((face) =>
        this.#complete(face === null ? undefined : { face, detail: "buffer" })));
    }
  }

  #track(completion: Promise<WebFontEvent>): void {
    this.completion = completion;
    if (!this.#connected || this.context.pending.has(completion)) return;
    const pending = this.context.pending;
    if (pending.size === 0) this.context.started();
    pending.add(completion);
    void completion.then(() => pending.delete(completion));
  }

  request(explicit = false): void {
    if (explicit) {
      this.#displayExpiresAt = Infinity;
      clearTimeout(this.#expiryTimer);
    } else if (this.#skippedOptional) return;
    if (this.event !== undefined || this.completion !== undefined) return;
    const context = this.context;
    const candidates = fontCandidates(this.descriptor, context);
    let first: ReturnType<typeof candidates.next>;
    try {
      first = candidates.next();
    } catch {
      this.#complete();
      return;
    }
    if (first.done) {
      this.#complete();
    } else if ("face" in first.value) {
      this.#complete(first.value);
    } else if (!explicit && context.options.displayTimeline === true && this.descriptor.display === "optional") {
      this.#skippedOptional = true;
    } else {
      if (context.options.displayTimeline === true) this.#startDisplay();
      this.#track(this.#finishOnline(first.value.url, candidates, context));
    }
  }

  #startDisplay(): void {
    const display = this.descriptor.display;
    if (display !== "block" && display !== "fallback") return;
    this.blocked = true;
    const blockMs = display === "block" ? 3000 : 100;
    this.#blockTimer = setTimeout(() => {
      this.blocked = false;
      this.context.changed(this);
    }, blockMs);
    this.#blockTimer.unref();
    if (display === "fallback") {
      const expiresMs = blockMs + 3000;
      this.#displayExpiresAt = performance.now() + expiresMs;
      this.#expiryTimer = setTimeout(() => this.context.changed(this), expiresMs);
      this.#expiryTimer.unref();
    }
  }

  #complete(candidate?: Extract<FontCandidate, { face: FontFace }>): WebFontEvent {
    clearTimeout(this.#blockTimer);
    clearTimeout(this.#expiryTimer);
    this.blocked = false;
    if (performance.now() >= this.#displayExpiresAt) candidate = undefined;
    this.face = candidate?.face;
    this.event = {
      family: this.descriptor.family,
      status: candidate === undefined ? "all-sources-failed" : "registered",
      detail: candidate?.detail ?? "",
    };
    this.context.changed(this);
    this.#finish?.(this.event);
    this.#finish = undefined;
    return this.event;
  }

  async #finishOnline(url: string, rest: IterableIterator<FontCandidate>, context: FontLoadContext): Promise<WebFontEvent> {
    let candidate: FontCandidate = { url };
    try {
      for (;;) {
        if ("face" in candidate) return this.#complete(candidate);
        const address = candidate.url;
        let resource = context.resources.get(address);
        if (resource === undefined) {
          const entry: FontResource = { promise: fetchFont(address, context.options), face: undefined };
          void entry.promise.then((face) => { entry.face = face; });
          context.resources.set(address, entry);
          resource = entry;
        }
        const face = await resource.promise;
        if (face !== null) return this.#complete({ face, detail: `url:${address}` });
        const next = rest.next();
        if (next.done) break;
        candidate = next.value;
      }
    } catch {
      return this.#complete();
    } finally {
      rest.return?.();
    }
    return this.#complete();
  }
}

interface FontLoadState {
  released?: true;
  definitions: Map<string, WebFont>;
  readonly scripted: Set<WebFont>;
  context?: FontLoadContext;
  sheets: readonly StyleSheet[];
  baseUrl: string;
  network: boolean;
  revision: number;
  loadingCycle: number;
  readonly resources: Map<string, FontResource>;
  readonly pending: Set<Promise<WebFontEvent>>;
}

const fontLoads = new WeakMap<WebFontRegistry, {
  readonly sessions: Map<unknown, FontLoadState>;
  readonly documents: WeakMap<object, FontLoadState>;
}>();

function loadedState(registry: WebFontRegistry, scope: unknown): FontLoadState | undefined {
  const states = fontLoads.get(registry);
  return typeof scope === "object" && scope !== null ? states?.documents.get(scope) : states?.sessions.get(scope);
}

export function webFontRevision(registry: WebFontRegistry, scope: unknown): number {
  return loadedState(registry, scope)?.revision ?? 0;
}

export function pendingWebFonts(registry: WebFontRegistry, scope: unknown): readonly Promise<WebFontEvent>[] {
  return [...(loadedState(registry, scope)?.pending ?? [])];
}

export function webFontLoadingCycle(registry: WebFontRegistry, scope: unknown): number {
  return loadedState(registry, scope)?.loadingCycle ?? 0;
}

export function documentWebFonts(registry: WebFontRegistry, scope: unknown): WebFont[] {
  const state = loadedState(registry, scope);
  return state === undefined ? [] : [...state.definitions.values(), ...state.scripted];
}

export function createScriptedWebFont(
  registry: WebFontRegistry, scope: unknown, family: string, source: string | Uint8Array,
  descriptors: readonly { property: string; value: string }[],
): WebFont {
  const state = loadedState(registry, scope);
  if (state?.context === undefined) throw new Error("The font source is unavailable");
  const binary = typeof source === "string" ? undefined : source;
  const familyName = readCssString(family.trim(), 0)?.text ?? family;
  const descriptor = parseFontFaceRule([
    { property: "font-family", value: serializeCssString(familyName) },
    ...(typeof source === "string" ? [{ property: "src", value: source }] : []),
    ...descriptors,
  ], binary !== undefined);
  const face = descriptor ?? { family: familyName.toLowerCase(), familyName, sources: [],
    weight: { lo: 400, hi: 400 }, italic: false, widthClass: 5, variationLimits: {} };
  const font = new WebFont(face, state.definitions.size + state.scripted.size, "", state.context, true);
  font.initialize(binary, descriptor !== null);
  return font;
}

export function setScriptedWebFont(
  registry: WebFontRegistry, scope: unknown, font: WebFont, enabled: boolean,
): boolean {
  const state = loadedState(registry, scope);
  if (state === undefined || !font.scripted || state.scripted.has(font) === enabled) return false;
  if (enabled) state.scripted.add(font);
  else state.scripted.delete(font);
  font.setConnected(enabled);
  state.revision += 1;
  registry.useWebFonts(scope, documentWebFonts(registry, scope));
  return true;
}

export function matchDocumentWebFonts(
  registry: WebFontRegistry, scope: unknown, families: readonly string[], selection: FontSelect, text: string,
): WebFont[] {
  return registry.matchingWebFonts(families, selection, scope, text).filter((font) => font instanceof WebFont);
}

export function parseFontQuery(value: string): { families: string[]; selection: FontSelect } | null {
  const expanded = expandShorthand("font", value);
  const family = expanded?.find((declaration) => declaration.property === "font-family")?.value;
  if (family === undefined) return null;
  const families: string[] = [];
  for (const part of splitCssAtTopLevel(family, ",")) {
    const name = part.trim();
    const quoted = readCssString(name, 0);
    if (quoted?.end === name.length) {
      families.push(quoted.text);
      continue;
    }
    const components: string[] = [];
    for (let i = 0; i < name.length;) {
      const token = readCssIdentifier(name, i);
      if (token === null || /^(?:initial|inherit|unset|default|revert|revert-layer)$/i.test(token.text)) return null;
      components.push(token.text);
      i = token.end;
      if (i < name.length && !/\s/.test(name[i]!)) return null;
      while (i < name.length && /\s/.test(name[i]!)) i += 1;
    }
    if (components.length === 0) return null;
    families.push(components.join(" "));
  }
  const property = (key: string) => expanded?.find((declaration) => declaration.property === key)?.value;
  return {
    families,
    selection: {
      weight: Number(property("font-weight")) || 400,
      italic: (property("font-style") ?? "normal") !== "normal",
      widthClass: fontStretchWidthClass(property("font-stretch") ?? "normal") ?? 5,
    },
  };
}

export function syncDefinitions(
  sheets: readonly StyleSheet[], registry: WebFontRegistry, baseUrl: string, scope: unknown,
  options: WebFontOptions, network: boolean,
): FontLoadState {
  let scopes = fontLoads.get(registry);
  if (scopes === undefined) {
    scopes = { sessions: new Map(), documents: new WeakMap() };
    fontLoads.set(registry, scopes);
  }
  let state = typeof scope === "object" && scope !== null ? scopes.documents.get(scope) : scopes.sessions.get(scope);
  if (state === undefined) {
    state = { definitions: new Map(), scripted: new Set(), sheets: [], baseUrl, network, revision: 0, loadingCycle: 0, resources: new Map(), pending: new Set() };
    if (typeof scope === "object" && scope !== null) scopes.documents.set(scope, state);
    else scopes.sessions.set(scope, state);
  }
  const sameSheets = state.baseUrl === baseUrl && (state.network || !network) && (state.sheets === sheets ||
    state.sheets.length === sheets.length && state.sheets.every((sheet, index) => sheet === sheets[index]));
  if (sameSheets && state.context?.options === options && state.context.network === network) return state;
  const current = state;
  const context: FontLoadContext = {
    registry, baseUrl, options, network, resources: state.resources, pending: state.pending,
    started: () => { current.loadingCycle += 1; },
    changed: (font) => {
      if (current.definitions.get(font.key) === font || current.scripted.has(font)) current.revision += 1;
    },
  };
  state.context = context;
  if (sameSheets) {
    for (const font of state.definitions.values()) {
      if (network || !font.context.network) font.context = { ...context, baseUrl: font.context.baseUrl };
    }
    return state;
  }
  const definitions = new Map<string, WebFont>();
  for (const sheet of sheets) {
    if (sheet.fontFaces === undefined) continue;
    const source = sheet.sourceUrl === undefined ? baseUrl : resolveUrl(sheet.sourceUrl, baseUrl) ?? baseUrl;
    const contextForSheet = source === baseUrl ? context : { ...context, baseUrl: source };
    for (const descriptor of collectFontFaceDescriptors([sheet])) {
      const order = definitions.size;
      const key = JSON.stringify([source, order, descriptor]);
      const previous = state.definitions.get(key);
      const font = previous !== undefined && (previous.context.network || !network || !previous.failed)
        ? previous
        : new WebFont(descriptor, order, key, contextForSheet);
      if (network || !font.context.network) font.context = contextForSheet;
      definitions.set(key, font);
    }
  }
  if (definitions.size !== state.definitions.size || [...definitions].some(([key, font]) => state.definitions.get(key) !== font)) {
    state.revision += 1;
    for (const old of state.definitions.values()) if (definitions.get(old.key) !== old) old.setConnected(false);
  }
  state.definitions = definitions;
  state.sheets = Object.isFrozen(sheets) ? sheets : sheets.slice();
  state.baseUrl = baseUrl;
  state.network = network;
  registry.useWebFonts(scope, documentWebFonts(registry, scope));
  return state;
}

export function prepareWebFontState(
  sheets: readonly StyleSheet[], registry: WebFontRegistry, baseUrl: string, scope: unknown, options: WebFontOptions = {},
): { pending(): readonly Promise<WebFontEvent>[]; revision(): number; dispose(): void } {
  const state = syncDefinitions(sheets, registry, baseUrl, scope, options, true);
  return {
    pending: () => [...state.pending],
    revision: () => state.revision,
    dispose: () => {
      if (loadedState(registry, scope) !== state) return;
      state.released = true;
      const states = fontLoads.get(registry);
      if (typeof scope === "object" && scope !== null) states?.documents.delete(scope);
      else states?.sessions.delete(scope);
      registry.useWebFonts(scope, []);
    },
  };
}

export async function layoutWithWebFonts<T>(
  fonts: { pending(): readonly Promise<WebFontEvent>[]; revision(): number }, layout: () => T,
): Promise<T> {
  for (;;) {
    const before = fonts.revision();
    const result = layout();
    const pending = fonts.pending();
    if (pending.length > 0) await Promise.all(pending);
    else if (before === fonts.revision()) return result;
  }
}

function descriptorInfo(d: FontFaceDescriptor, order: number): FontRegistrationInfo {
  return {
    family: d.family,
    italic: d.italic,
    widthClass: d.widthClass,
    sourceOrder: order,
    variationLimits: d.variationLimits,
    ...(d.variationDefaults === undefined ? {} : { variationDefaults: d.variationDefaults }),
    ...(d.unicodeRanges === undefined ? {} : { unicodeRanges: d.unicodeRanges }),
    ...(d.weight.lo === d.weight.hi
      ? { weightClass: d.weight.lo }
      : { weightRange: [d.weight.lo, d.weight.hi] }),
  };
}
