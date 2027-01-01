import { hash } from "node:crypto";
import { isHtmlElement } from "@browser-engine/ir";
import { uaDeclarations, uaDigest, uaNamespaces, uaRulePlan, uaSelectors } from "./ua-sheet.generated.js";
/**
 * stylesheets.ts — collect a document's stylesheets from its DOM (the real
 * `collectStylesheets(db, qDom, url)` of design.md §7.2).
 *
 * Task 3.3 shipped a deliberate Phase-1 hack: `qSheets` parsed the document's
 * OWN source bytes as one CSS sheet. That is wrong for a real HTML document,
 * whose styles live in `<style>` elements and external `<link rel=stylesheet>`s,
 * not in the markup bytes. This module replaces that hack with real collection:
 *
 *   - **`<style>` elements** — the concatenated text of the element's children
 *     is parsed as a CSS sheet (the tokenizer emits `<style>` content as a
 *     single RAWTEXT characters node, so this is just its `text`).
 *   - **`<link rel="stylesheet" href="data:…">`** — an inline `data:` URL whose
 *     explicit `text/css` payload is decoded and parsed. External `http(s)` links need
 *     the resource loader (M2's networking sub-step) and are collected via the
 *     injected `fetchSheet` hook when provided; with no hook an external link is
 *     SKIPPED (a stylesheet that fails to load is a real, graceful web
 *     condition — the document renders unstyled — NOT an unimplemented
 *     capability, so it does not throw).
 *
 * Sheets are returned in DOCUMENT ORDER (a depth-first walk from the root), so
 * the cascade's source-order tie-breaking matches the document.
 *
 * The cli is the wiring layer, so it may import the css-parser stage to build
 * the sheets; the stage-boundary rule polices stage→stage imports, not wiring.
 */
import type { DomNode, DomTree, NodeId, StyleSheet } from "@browser-engine/ir";
import { DEFAULT_MEDIA_ENVIRONMENT, importSupports, mediaQueryListMatches, parseCss, parseCssText, styleImportLayer, styleImportSlot } from "@browser-engine/css-parser";
import type { MediaEnvironment } from "@browser-engine/css-parser";
import { integrityMatches } from "@browser-engine/guest";
import { controlChecked, prepareUserAgentRules, trimStylePrograms } from "@browser-engine/cascade";

import { isActiveStylesheetLink, isEnabledStylesheetLink } from "./link-rel.js";
import { documentBaseUrl, resolveDocumentBaseHref, resolveUrl, type ResourceLoader } from "./loader.js";
import type { CspContext } from "./csp.js";

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

/**
 * The minimal user-agent (UA) default stylesheet. Non-rendered elements
 * (`head` and its metadata children) are `display:none` so their text content
 * never paints — the browser default that, without it, would render a
 * `<style>`/`<script>` element's source as visible body text. This is the UA
 * origin expressed as DATA (Platform-as-Data); author rules override it by the
 * normal cascade (it is the LOWEST-precedence sheet, prepended first).
 */
export const UA_CSS =
  '@namespace svg "http://www.w3.org/2000/svg";' +
  '@namespace "http://www.w3.org/1999/xhtml";' +
  "svg|svg:root { display: block } svg|foreignObject, svg|foreignobject { overflow: hidden }" +
  "html, body, div, p, h1, h2, h3, h4, h5, h6, section, article, aside, header, footer, main, nav, " +
  "ul, ol, menu, dir, dl, dt, dd, form, blockquote, pre, hr, figure, figcaption, address, " +
  "fieldset, legend { display: block }" +
  " li { display: list-item }" +
  // CSS 2.1 §17 UA table defaults: structure tags carry the internal table
  // displays so the table layout branch (and collapsed-border paint) engages.
  " table { display: table; box-sizing: border-box; text-indent: initial; border-collapse: separate; border-spacing: 2px }" +
  " thead { display: table-header-group }" +
  " tbody { display: table-row-group }" +
  " tfoot { display: table-footer-group }" +
  " tr { display: table-row }" +
  " td, th { display: table-cell; padding: 1px }" +
  " thead, tbody, tfoot, table > tr { vertical-align: middle }" +
  " tr, td, th { vertical-align: inherit }" +
  " th { font-weight: bold }" +
  " col { display: table-column }" +
  " colgroup { display: table-column-group }" +
  " caption { display: table-caption }" +
  " head, style, script, title, meta, link, base, noscript, template { display: none }" +
  ' [hidden]:not([hidden="until-found" i]) { display: none }' +
  ' [hidden="until-found" i] { content-visibility: hidden }' +
  " body { margin: 8px }" +
  // CSS Position 4: while an element is not in the top layer, `overlay`
  // computes to none. The UA rule outranks author and inline `overlay: auto`.
  " * { overlay: none !important }" +
  " h1, h2, h3, h4, h5, h6 { font-weight: bold }" +
  " h1 { font-size: 2em; margin: 0.67em 0 }" +
  " h2 { font-size: 1.5em; margin: 0.83em 0 }" +
  " h3 { font-size: 1.17em; margin: 1em 0 }" +
  " h4 { font-size: 1em; margin: 1.33em 0 }" +
  " h5 { font-size: 0.83em; margin: 1.67em 0 }" +
  " h6 { font-size: 0.67em; margin: 2.33em 0 }" +
  " p { margin: 1em 0 }" +
  " pre { margin: 1em 0; font-family: monospace; white-space: pre }" +
  " ul, ol, menu, dir, dl { margin-block: 1em }" +
  " :is(ul, ol, menu, dir, dl) :is(ul, ol, menu, dir, dl) { margin-block: 0 }" +
  " ul, ol, menu, dir { padding-inline-start: 40px }" +
  " dd { margin-inline-start: 40px }" +
  " ul, menu, dir { list-style-type: disc }" +
  " ol { list-style-type: decimal }" +
  " :is(ul, ol, menu, dir) :is(ul, menu, dir) { list-style-type: circle }" +
  " :is(ul, ol, menu, dir) :is(ul, ol, menu, dir) :is(ul, menu, dir) { list-style-type: square }" +
  " a { color: #0000ee }" +
  " a:any-link { text-decoration: underline }" +
  " u, ins { text-decoration: underline }" +
  " s, strike, del { text-decoration: line-through }" +
  // HTML §15 UA defaults: phrasing elements stay INLINE (the display initial
  // is `inline`, but the block-default list above must not swallow them) and
  // carry their semantic font adjustments.
  " strong, b { display: inline; font-weight: 700 }" +
  " em, i, cite, var, address { display: inline; font-style: italic }" +
  " code, kbd, samp, tt { display: inline; font-family: monospace }" +
  " small { display: inline; font-size: smaller }" +
  " sub, sup { display: inline; font-size: smaller }" +
  " mark { display: inline; background-color: yellow; color: black }" +
  // `<br>` is phrasing content: it must stay INLINE so it joins the surrounding
  // inline run as a forced line break instead of breaking the run as a block.
  " br { display: inline }" +
  " wbr { display: inline }" +
  // RFC 0021: form controls are atomic inline boxes (replaced elements in
  // layout); hidden inputs and the suggestion-source datalist never render.
  // `appearance: auto` is the used-value hook paint resolves per element
  // (a closed `<select>` becomes a menulist; `appearance: none` opts out).
  " input, textarea, select, button, meter, progress { display: inline-block }" +
  " input, textarea, select, button, meter, progress { appearance: auto }" +
  " input, textarea, select, button { letter-spacing: 0px; word-spacing: 0px; text-transform: none;" +
  " text-indent: 0px; text-shadow: none; text-align: start }" +
  " input { font: 13.333333px Arial;" +
  " color: light-dark(#000, #fff); background-color: light-dark(#fff, #3b3b3b); padding: 1px 2px; border: 2px inset light-dark(#767676, #858585) }" +
  " input:is([type=checkbox i], [type=radio i], [type=range i], [type=color i], [type=file i], [type=image i]) {" +
  " padding: 0; border: 0; background-color: transparent }" +
  " input:not([type=range i], [type=checkbox i], [type=radio i]) { overflow: clip }" +
  " input:is([type=search i], [type=checkbox i], [type=radio i], [type=color i]) { box-sizing: border-box }" +
  " input[type=image i] { overflow-clip-margin: content-box }" +
  " marquee { overflow: hidden; text-align: initial }" +
  " select { box-sizing: border-box; font: 13.333333px Arial; overflow: clip; white-space: pre;" +
  " color: light-dark(#000, #fff); background-color: light-dark(#fff, #3b3b3b); border: 1px solid light-dark(#767676, #858585) }" +
  " textarea { font: 13.333333px monospace; overflow: auto;" +
  " color: light-dark(#000, #fff); background-color: light-dark(#fff, #3b3b3b); padding: 2px; border: 1px solid light-dark(#767676, #858585);" +
  " white-space: pre-wrap; overflow-wrap: break-word }" +
  " textarea[wrap=off i] { white-space: pre }" +
  " input[type=hidden] { display: none }" +
  " datalist { display: none }" +
  " input:is([type=button i], [type=submit i], [type=reset i]) { white-space: pre }" +
  " button, input:is([type=button i], [type=submit i], [type=reset i]) { box-sizing: border-box; font: 13.333333px Arial; text-align: center; padding: 1px 6px;" +
  " color: light-dark(#000, #fff); background-color: light-dark(#efefef, #6b6b6b); border: 2px outset light-dark(#000, #fff) }" +
  " button:disabled, input:is([type=button i], [type=submit i], [type=reset i]):disabled { color: light-dark(rgba(16,16,16,.3), rgba(255,255,255,.3));" +
  " background-color: light-dark(rgba(239,239,239,.3), rgba(19,1,1,.3));" +
  " border-color: light-dark(rgba(118,118,118,.3), rgba(195,195,195,.3)) }" +
  // RFC 0023: bidi (UAX #9). `dir` isolates an element's content per HTML
  // §3.5.3's UA mapping (`[dir]` ⇒ isolate; the value sets `direction`);
  // `dir=auto` resolves first-strong inside the engine. `<bdi>`/`<output>`
  // isolate by default; `<bdo>` is the directional-override element.
  " [dir=ltr i] { unicode-bidi: isolate; direction: ltr }" +
  " [dir=rtl i] { unicode-bidi: isolate; direction: rtl }" +
  " [dir=auto i] { unicode-bidi: isolate }" +
  " pre[dir=auto i], textarea[dir=auto i] { unicode-bidi: plaintext }" +
  " bdi, output { unicode-bidi: isolate }" +
  " bdo, bdo[dir] { unicode-bidi: bidi-override }" +
  // RFC 0026: ruby internal display roles (CSS Ruby §2.2). `<rt>` runs at
  // half the parent's font size; `<rp>` parens are hidden (they exist for
  // pre-ruby fallback rendering, which this engine does not produce).
  " ruby { display: ruby }" +
  " rb { display: ruby-base } rbc { display: ruby-base-container }" +
  " rt { display: ruby-text }" +
  " rtc { display: ruby-text-container }" +
  " rtc, :not(rtc) > rt { font-size: 50% }" +
  " rtc:lang(zh-TW, zh-Hant, zh-Hanb), :not(rtc) > rt:lang(zh-TW, zh-Hant, zh-Hanb) { font-size: 30% }" +
  " rp { display: none }" +
  " .lqip { opacity: 0 !important; pointer-events: none !important }" +
  // RFC 0035: media elements — <video> paints its frame letterboxed
  // (object-fit: contain per HTML §14.3); <source>/<track> never render;
  // controls-less <audio> is display:none (no widget to show).
  " video { object-fit: contain }" +
  " source, track { display: none }" +
  " audio:not([controls]) { display: none }";

let uaSheetCache: StyleSheet | undefined;
interface ParsedLink {
  readonly bytes: Uint8Array;
  readonly media: string;
  readonly sheet: StyleSheet;
}
const linkedSheetCache = new WeakMap<Uint8Array, ParsedLink>();
const linkedSources = new Map<string, ParsedLink>();
let linkedBytes = 0;

function trimLinkedSources(count: number, bytes: number): void {
  for (const [key, entry] of linkedSources) {
    if (linkedSources.size <= count && linkedBytes <= bytes) break;
    linkedSources.delete(key);
    linkedBytes -= entry.bytes.length;
  }
}

interface InlineSheet {
  parsed: StyleSheet;
  last: StyleSheet;
  portable: boolean;
  index?: { origin: string; sheet: StyleSheet };
}
const inlineSheetCache = new Map<string, InlineSheet>();
const indexSources = new WeakMap<StyleSheet, InlineSheet>();

export function sheetForIndex(sheet: StyleSheet, documentUrl: string): StyleSheet {
  const source = indexSources.get(sheet);
  if (!source) return sheet;
  const url = URL.parse(documentUrl);
  if (!url || url.protocol !== "https:" && url.protocol !== "http:") return sheet;
  if (source.index?.origin !== url.origin) {
    source.index = { origin: url.origin, sheet: Object.freeze({ ...source.parsed }) };
  }
  return source.index.sheet;
}
let inlineSheetUnits = 0;

function trimInlineSheets(count: number, units: number): void {
  if (inlineSheetCache.size <= count && inlineSheetUnits <= units) return;
  for (const key of inlineSheetCache.keys()) {
    inlineSheetCache.delete(key);
    inlineSheetUnits -= key.length;
    if (inlineSheetCache.size <= count && inlineSheetUnits <= units) break;
  }
}

export function trimIdleStylesheets(): void {
  trimStylePrograms();
  trimLinkedSources(2, 64 * 1024);
  trimInlineSheets(16, 64 * 1024);
}

function parseInlineSheet(text: string, media: MediaEnvironment | undefined, baseUrl?: string): StyleSheet {
  const bind = (sheet: StyleSheet): StyleSheet => baseUrl === undefined ? sheet : Object.freeze({ ...sheet, sourceUrl: baseUrl });
  if (text.length > 65536) return bind(parseCssText(text, media));
  const key = `${JSON.stringify(media)}\n${text}`;
  const cached = inlineSheetCache.get(key);
  if (cached !== undefined) {
    if (cached.last.sourceUrl !== baseUrl) {
      cached.last = bind(cached.parsed);
      if (cached.portable) indexSources.set(cached.last, cached);
    }
    return cached.last;
  }
  const parsed = parseCssText(text, media);
  const sheet = bind(parsed);
  if (key.length > 128 * 1024) return sheet;
  trimInlineSheets(127, 512 * 1024 - key.length);
  const portable = !parsed.imports && !parsed.fontFaces && !parsed.keyframes && !parsed.propertyRegistrations &&
    !/\\|--|(?:url|image-set|var|attr)\s*\(/i.test(text) &&
    !parsed.rules.some(rule => rule.declarations.some(d => d.property.startsWith("--") || /\\|(?:url|image-set|var|attr)\s*\(/i.test(d.value)));
  const source = { parsed, last: sheet, portable };
  if (portable) indexSources.set(sheet, source);
  inlineSheetCache.set(key, source);
  inlineSheetUnits += key.length;
  return sheet;
}

function parseLinkedSheet(bytes: Uint8Array, media: MediaEnvironment | undefined, href: string | undefined): StyleSheet {
  const key = JSON.stringify([media, href]);
  const cached = linkedSheetCache.get(bytes);
  if (cached?.media === key && Buffer.compare(bytes, cached.bytes) === 0) return cached.sheet;
  const share = bytes.length <= 128 * 1024 && key.length <= 4096 && href && /^https?:\/\//i.test(href);
  const prior = share ? linkedSources.get(key) : undefined;
  if (prior && Buffer.compare(bytes, prior.bytes) === 0) {
    linkedSources.delete(key);
    linkedSources.set(key, prior);
    linkedSheetCache.set(bytes, prior);
    return prior.sheet;
  }
  const parsed = parseCss(bytes, media);
  const sheet = href === undefined ? parsed : Object.freeze({ ...parsed, sourceUrl: href });
  const entry = { bytes: Uint8Array.from(bytes), media: key, sheet };
  linkedSheetCache.set(bytes, entry);
  if (share && Object.isFrozen(sheet.rules)) {
    if (prior) {
      linkedSources.delete(key);
      linkedBytes -= prior.bytes.length;
    }
    trimLinkedSources(7, 384 * 1024 - bytes.length);
    linkedBytes += bytes.length;
    linkedSources.set(key, entry);
  }
  return sheet;
}

/**
 * Element facts paint needs to resolve `appearance: auto` (the computed value
 * stays `auto`; the used widget depends on the tag). `listbox` is a select
 * that shows its options (`multiple` or `size` > 1) rather than a closed dropdown.
 */
export function controlChromeOf(
  dom: DomTree,
): (node: NodeId) => {
  readonly tag: string;
  readonly listbox: boolean;
  readonly inputType?: string;
  readonly checked?: boolean;
} | undefined {
  return (node) => {
    const el = dom.nodes.get(node);
    if (!isHtmlElement(el) || el.tag === undefined) return undefined;
    const tag = el.tag;
    let listbox = false;
    if (tag === "select") {
      const size = Number(el.attrs?.get("size"));
      listbox = el.attrs?.has("multiple") === true || (Number.isFinite(size) && size > 1);
    }
    if (tag === "input") {
      return {
        tag,
        listbox,
        inputType: (el.attrs?.get("type") ?? "text").toLowerCase(),
        checked: controlChecked(dom, el),
      };
    }
    return { tag, listbox };
  };
}

/** The parsed UA default stylesheet (built once). */
export function uaStylesheet(): StyleSheet {
  if (uaSheetCache) return uaSheetCache;
  if (hash("sha256", UA_CSS) !== uaDigest) return uaSheetCache = parseCssText(UA_CSS);
  Object.freeze(uaNamespaces);
  for (const group of uaDeclarations) {
    for (const declaration of group) Object.freeze(declaration);
    Object.freeze(group);
  }
  const rules = uaSelectors.map(([text, specificity, group], order) => Object.freeze({
    selector: Object.freeze([Object.freeze({ text, namespaces: uaNamespaces })]),
    declarations: uaDeclarations[group]!, specificity: Object.freeze(specificity), order, layer: undefined,
  }));
  uaSheetCache = Object.freeze({ namespaces: uaNamespaces, rules: Object.freeze(rules) } satisfies Pick<StyleSheet, "namespaces" | "rules">) as unknown as StyleSheet;
  prepareUserAgentRules(uaSheetCache, uaRulePlan);
  return uaSheetCache;
}

/**
 * The full stylesheet list the cascade sees for a document: the UA default
 * sheet FIRST (lowest precedence), then the document's own collected sheets.
 * This is the single point the live/static pipelines feed the cascade, so UA
 * defaults apply everywhere uniformly.
 */
export function documentStylesheets(
  dom: DomTree,
  loadExternal?: SheetLoader,
  media?: MediaEnvironment,
  csp?: CspContext | null,
  linked?: ReadonlyMap<NodeId, LinkedStylesheet | null>,
  imports?: ReadonlyMap<NodeId, StyleImportGraph>,
  owners?: readonly NodeId[],
): StyleSheet[] {
  return [uaStylesheet(), ...collectStylesheets(dom, loadExternal, media, csp, linked, imports, owners)];
}

/** Optional hook to load an external stylesheet by URL (M2 networking). */
export type SheetLoader = ResourceLoader;

export interface LinkedStylesheet {
  readonly url: string;
  readonly href?: string;
  readonly bytes: Uint8Array;
  readonly originClean?: boolean;
  readonly referrerPolicy?: string;
  readonly failed?: boolean;
}

export interface ImportedStylesheet {
  readonly requestedUrl: string;
  readonly source: LinkedStylesheet;
  readonly imports: StyleImportGraph;
}

export type StyleImportGraph = readonly (ImportedStylesheet | null)[];
export const EMPTY_STYLE_IMPORTS: StyleImportGraph = Object.freeze([]);

export function parseStyleSource(source: LinkedStylesheet): StyleSheet {
  return parseLinkedSheet(source.bytes, undefined, source.url);
}

export async function loadStyleImports(
  sheet: StyleSheet,
  fetch: (url: string, parent: LinkedStylesheet | undefined) => Promise<LinkedStylesheet | null>,
  isCurrent: () => boolean = () => true,
  previous: StyleImportGraph = EMPTY_STYLE_IMPORTS,
): Promise<StyleImportGraph> {
  const requests = new Map<string, Promise<LinkedStylesheet | null>>();
  const visit = async (
    parentSheet: StyleSheet,
    parent: LinkedStylesheet | undefined,
    ancestors: ReadonlySet<string>,
    prior: StyleImportGraph,
  ): Promise<StyleImportGraph> => {
    if (parentSheet.imports === undefined || !isCurrent()) return EMPTY_STYLE_IMPORTS;
    return Promise.all(parentSheet.imports.map(async (rule, index): Promise<ImportedStylesheet | null> => {
      if (!importSupports(rule)) return null;
      const address = stylesheetImportUrl(rule.href, parentSheet.sourceUrl);
      if (address === null || ancestors.has(address)) return null;
      const existing = prior[index]?.requestedUrl === address ? prior[index] : undefined;
      let source = existing?.source;
      if (source === undefined) {
        const key = JSON.stringify([address, parent?.url, parent?.referrerPolicy, parent?.originClean]);
        let request = requests.get(key);
        if (request === undefined) {
          request = fetch(address, parent).catch(() => null);
          requests.set(key, request);
        }
        source = await request ?? undefined;
      }
      if (source === undefined || !isCurrent() || ancestors.has(source.url)) return null;
      const imports = await visit(parseStyleSource(source), source, new Set([...ancestors, address, source.url]), existing?.imports ?? EMPTY_STYLE_IMPORTS);
      return existing !== undefined && imports === existing.imports ? existing : { source, imports, requestedUrl: address };
    }));
  };
  return visit(sheet, undefined, new Set(sheet.sourceUrl === undefined ? [] : [sheet.sourceUrl]), previous);
}

export function stylesheetImportUrl(href: string, base: string | undefined): string | null {
  if (!URL.canParse(href, base)) return null;
  const target = new URL(href, base);
  target.hash = "";
  return target.href;
}

const expandedImports = new WeakMap<StyleSheet, WeakMap<StyleImportGraph, Map<string, readonly StyleSheet[]>>>();

export function expandStyleImports(
  sheet: StyleSheet,
  imports: StyleImportGraph,
  media: MediaEnvironment | undefined,
  scope: string,
): readonly StyleSheet[] {
  if (sheet.imports === undefined && !sheet.layerOrder?.some(layer => layer.some(name => name.startsWith("\u0000layer:")))) return [sheet];
  let roots = expandedImports.get(sheet);
  if (roots === undefined) expandedImports.set(sheet, roots = new WeakMap<StyleImportGraph, Map<string, readonly StyleSheet[]>>());
  let entries = roots.get(imports);
  if (entries === undefined) roots.set(imports, entries = new Map<string, readonly StyleSheet[]>());
  const key = JSON.stringify([scope, media]);
  const cached = entries.get(key);
  if (cached !== undefined) return cached;
  const layers: (readonly string[])[] = [];
  const flattened: StyleSheet[] = [];
  const visit = (current: StyleSheet, graph: StyleImportGraph, prefix: readonly string[], path: string): void => {
    const pathOf = (layer: readonly string[] = []): readonly string[] =>
      [...prefix, ...layer.map((name) => name.startsWith("\u0000") ? name + ":" + path : name)];
    for (const layer of current.layerOrder ?? []) {
      const index = styleImportSlot(layer);
      if (index === undefined) {
        layers.push(pathOf(layer));
        continue;
      }
      const rule = current.imports?.[index];
      if (rule === undefined || !importSupports(rule) ||
          rule.media !== "" && !mediaQueryListMatches(rule.media, media ?? DEFAULT_MEDIA_ENVIRONMENT)) continue;
      const importLayer = styleImportLayer(rule, index);
      const childLayer = pathOf(importLayer);
      if (importLayer !== undefined) layers.push(childLayer);
      const imported = graph[index];
      if (imported?.requestedUrl !== stylesheetImportUrl(rule.href, current.sourceUrl) || imported.source.failed === true) continue;
      const child = parseLinkedSheet(imported.source.bytes, media, imported.source.url);
      visit(child, imported.imports, childLayer, path + "/" + index);
    }
    flattened.push({
      ...current,
      rules: current.rules.map(rule => rule.layer === undefined && prefix.length === 0 ? rule : { ...rule, layer: pathOf(rule.layer) }),
      ...(current.keyframes === undefined ? {} : {
        keyframes: current.keyframes.map(rule => rule.layer === undefined && prefix.length === 0 ? rule : { ...rule, layer: pathOf(rule.layer) }),
      }),
      layerOrder: undefined,
    });
  };
  visit(sheet, imports, [], scope);
  const first = flattened[0];
  if (first !== undefined && layers.length > 0) flattened[0] = { ...first, layerOrder: layers };
  entries.set(key, flattened);
  return flattened;
}

/**
 * Collect the document's stylesheets in document order. `<style>` elements and
 * inline `data:` `<link>`s are always collected; an external `<link>` is loaded
 * via `loadExternal` when provided, else skipped.
 */
export function collectStylesheets(
  dom: DomTree,
  loadExternal?: SheetLoader,
  media?: MediaEnvironment,
  csp?: CspContext | null,
  linked?: ReadonlyMap<NodeId, LinkedStylesheet | null>,
  imports?: ReadonlyMap<NodeId, StyleImportGraph>,
  owners?: readonly NodeId[],
): StyleSheet[] {
  const sheets: StyleSheet[] = [];
  const root = dom.nodes.get(dom.root);
  if (root === undefined) {
    return sheets;
  }
  // CSP (RFC 0027): `style-src-elem` gates `<style>` bodies and `<link>` hrefs.
  const base = csp !== null && csp !== undefined && !csp.empty
    ? documentBaseUrl(dom, csp.documentUrl)
    : "";
  const add = (id: NodeId, sheet: StyleSheet): void => {
    if (imports === undefined && sheet.imports !== undefined) sheets.push(sheet);
    else sheets.push(...expandStyleImports(sheet, imports?.get(id) ?? EMPTY_STYLE_IMPORTS, media, String(id)));
  };

  const visit = (id: NodeId): void => {
    const node = dom.nodes.get(id);
    if (node === undefined || node.tag === "template") {
      return;
    }
    if (node.kind === "element" && node.tag === "style") {
      const text = styleText(dom, node);
      if (csp !== null && csp !== undefined &&
        !csp.checkInline("style", { nonce: node.attrs?.get("nonce"), text }, "elem").allowed) {
        // Blocked inline sheet: skip (the violation is already recorded).
      } else if (elementMediaApplies(node, media)) {
        add(id, parseInlineSheet(node.styleSheet?.text ?? text, media, node.styleSheet?.baseUrl));
      }
    } else if (linked?.has(id) === true) {
      const applied = linked.get(id);
      if (applied != null && isEnabledStylesheetLink(node) &&
          elementMediaApplies(node, media)) {
        add(id, parseLinkedSheet(applied.bytes, media, applied.url));
      }
    } else if (isActiveStylesheetLink(node, media)) {
      const href = node.attrs?.get("href");
      const blocked =
        csp !== null && csp !== undefined &&
        href !== undefined &&
        !csp.check("style", resolveUrl(href, base) ?? href).allowed;
      if (!blocked) {
        const bytes = loadLinkedSheet(node, loadExternal);
        if (bytes !== undefined && href !== undefined) {
          add(id, parseLinkedSheet(bytes, media, loadExternal?.source?.(href)?.url ?? href));
        }
      }
    }
    if (!owners) for (const child of node.children) visit(child);
  };

  if (owners) for (const id of owners) visit(id);
  else visit(dom.root);
  for (const sheet of root.adoptedStyleSheets ?? []) {
    sheets.push(parseInlineSheet(sheet.text, media, sheet.baseUrl));
  }
  return sheets;
}

/** `<style media>` / `<link media>` is a query the sheet is wrapped in. */
function elementMediaApplies(node: DomNode, env: MediaEnvironment | undefined): boolean {
  const query = node.attrs?.get("media");
  if (query === undefined || query.trim() === "") return true;
  if (env === undefined) return true;
  return mediaQueryListMatches(query, env);
}

/** The concatenated text content of a `<style>` element's child text nodes. */
export function styleText(dom: DomTree, style: DomNode): string {
  let text = "";
  for (const childId of style.children) {
    const child = dom.nodes.get(childId);
    if (child !== undefined && child.kind === "text") {
      text += child.text ?? "";
    }
  }
  return text;
}

export function withParsedStyleSources(dom: DomTree, documentUrl: string,
  initial?: { nodes: Map<NodeId, DomNode>; owners: NodeId[]; hasBase: boolean;
    sources?: readonly NodeId[] | undefined; onElement?: ((id: NodeId) => void) | undefined }): DomTree {
  let baseUrl = documentUrl;
  let hasBase = false;
  let nodes = initial?.nodes;
  const paths = initial?.sources && new Set<NodeId>();
  if (paths && initial?.sources) {
    for (const source of initial.sources) {
      let current: NodeId | null | undefined = source;
      while (current != null && !paths.has(current)) {
        paths.add(current);
        current = dom.nodes.get(current)?.parent;
      }
    }
  }
  const visit = (id: NodeId, inDocument: boolean): void => {
    if (paths && !paths.has(id)) return;
    const node = dom.nodes.get(id);
    if (node === undefined) return;
    if (inDocument && node.kind === "element") initial?.onElement?.(id);
    if (initial && inDocument && (node.tag === "style" || node.tag === "link")) initial.owners.push(id);
    const href = node.tag === "base" && inDocument ? node.attrs?.get("href") : undefined;
    if (!hasBase && href !== undefined) {
      hasBase = true;
      baseUrl = resolveDocumentBaseHref(href, documentUrl);
    }
    const inlineStyleSource = node.inlineStyleSource ?? (node.attrs?.has("style") ? { baseUrl } : undefined);
    const styleSheet = node.styleSheet ?? (node.tag === "style" ? { baseUrl, text: styleText(dom, node) } : undefined);
    if (inlineStyleSource !== undefined || styleSheet !== undefined) {
      nodes ??= new Map(dom.nodes);
      nodes.set(id, { ...node, inlineStyleSource, styleSheet });
    }
    for (const child of node.children) visit(child, inDocument && node.tag !== "template");
    if (node.shadow !== undefined) visit(node.shadow, false);
  };
  visit(dom.root, true);
  if (initial) initial.hasBase = hasBase;
  return nodes === undefined ? dom : { ...dom, nodes };
}

/**
 * Resolve a `<link rel=stylesheet>`'s bytes: an inline `data:` URL is decoded
 * here; any other URL is loaded via the injected `loadExternal` hook (M2
 * networking), else skipped (returns `undefined`).
 */
function loadLinkedSheet(link: DomNode, loadExternal?: SheetLoader): Uint8Array | undefined {
  const href = link.attrs?.get("href");
  if (href === undefined) {
    return undefined;
  }
  const bytes = isDataUrl(href) ? decodeCssDataUrl(href) : loadExternal?.(href);
  const integrity = link.attrs?.get("integrity")?.trim();
  if (
    bytes !== undefined &&
    integrity !== undefined &&
    integrity !== "" &&
    !integrityMatches(bytes, integrity)
  ) {
    return undefined; // SRI mismatch: the sheet never applies.
  }
  return bytes;
}

/**
 * Decode a CSS `data:` URL's payload to bytes, or `undefined` when the media
 * type is not explicitly CSS-compatible. Supports
 * `data:text/css[;charset=...][;base64],<data>` (the `;base64` flag selects
 * base64 vs percent-decoded text).
 */
export function decodeCssDataUrl(href: string): Uint8Array | undefined {
  const comma = href.indexOf(",");
  if (comma === -1) {
    return undefined;
  }
  const meta = href.slice(5, comma);
  if (!isCssDataMediaType(meta)) {
    return undefined;
  }
  const payload = href.slice(comma + 1);
  if (hasBase64Flag(meta)) {
    return Uint8Array.from(Buffer.from(payload, "base64"));
  }
  try {
    return encode(decodeURIComponent(payload));
  } catch {
    return undefined;
  }
}

/** URL schemes are ASCII case-insensitive. */
function isDataUrl(href: string): boolean {
  return href.slice(0, 5).toLowerCase() === "data:";
}

/** Only explicit text/css data URLs with supported metadata participate as linked CSS. */
function isCssDataMediaType(meta: string): boolean {
  const [type = ""] = meta.split(";", 1);
  if (type.trim().toLowerCase() !== "text/css") {
    return false;
  }
  return meta
    .split(";")
    .slice(1)
    .every((part) => {
      const normalized = part.trim().toLowerCase();
      return normalized === "" || normalized === "base64" || normalized === "charset=utf-8";
    });
}

/** Whether the data URL metadata carries a standalone ;base64 flag. */
function hasBase64Flag(meta: string): boolean {
  return meta
    .split(";")
    .slice(1)
    .some((part) => part.trim().toLowerCase() === "base64");
}
