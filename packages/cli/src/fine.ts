/**
 * fine.ts — FINE-GRAINED incremental session (M4: the performance flagship).
 *
 * ## The thesis, made measurable
 *
 * MANIFESTO: "performance comes from MECHANISM, not micro-optimization — the
 * incremental kernel makes 'recompute only what changed' the default." M3's
 * `LiveSession` proved the live loop but held the DOM as ONE input, so any
 * mutation re-verified every node's cascade (the early-stop pruned value-equal
 * dependents, but each cascade still ran). That is O(N) style recalc per edit.
 *
 * This session makes style recalc **O(affected), not O(document)** by changing
 * the DEPENDENCY GRANULARITY — without touching the cascade:
 *
 *   - the DOM is decomposed into PER-NODE kernel inputs ({@link NodeInput}),
 *     one slot per node id;
 *   - the cascade reads the DOM through a LAZY FACADE whose `nodes.get(id)`
 *     calls `db.getInput(NodeInput, …)`. Because the kernel records a dependency
 *     for every input read during a query, `qFineComputed(node)` ends up
 *     depending on EXACTLY the nodes the cascade touched — the node itself plus
 *     its ancestors (for inheritance + descendant/child combinators) — never the
 *     whole tree.
 *
 * So mutating node X's attribute bumps only `NodeInput[X]`; every node whose
 * cascade did not read X stays cache-clean and is NOT recomputed. On a flat list
 * of N items, editing one item recomputes O(1) cascades instead of O(N) — the
 * `recomputeDelta()` diagnostic proves it on hard data (`fine.bench.test`).
 *
 * Layout still walks the whole tree (it produces the whole FragmentTree), so a
 * single edit re-lays-out the document; per-SUBTREE layout incrementality is the
 * next step (M4.2) and slots in behind this same session API. The STYLE-recalc
 * win is real and measured today.
 *
 * The cascade and `collectStylesheets` are reused UNCHANGED: this is pure
 * dependency-graph plumbing, exactly the "mechanism, not micro-optimization"
 * the manifesto promises.
 */
import { ClassQueries, scanElements } from "./ranked-classes.js";
import { StyleCache } from "./style-cache.js";
import type { RangePointMutation, RangeTextEdit } from "./live-range-points.js";
import {
  type ComputedStyle,
  type DecodedImage,
  type ImageIntrinsicSize,
  type DisplayList,
  type DomControlState,
  type DocumentTypeData,
  type DomNode,
  type DomTree,
  type PropertyRegistration,
  type FragmentTarget,
  type FragmentTree,
  type NodeId,
  type StyleSheet,
  enclosingShadowRoot,
  elementNamespaceOf,
  isHtmlElement,
  HTML_NAMESPACE,
  EFFECTIVE_ZOOM,
  STANDARD_FONT_FAMILY,
  styleWithZoom,
  nodeId,
  px,
} from "@browser-engine/ir";
import {
  IncrementalDb,
  type Db,
  define,
  defineInput,
  type InputSlot,
  type QueryTraceObserver,
  type QueryDef,
} from "@browser-engine/kernel";
import { parseHtmlInto } from "@browser-engine/html-parser";
import {
  cascade,
  cascadeWithRuleIndex,
  bindClassProbe,
  compileSiblingReader,
  compileStyleReader,
  fixedFlexWidth,
  measureFlexItem,
  type MeasuredFlexItem,
  fixedRowTemplate,
  buildRuleIndex,
  matchRulesForIndexed,
  selectorTargetsHost,
  slottedRulesFor,
  slottedShadowRoots,
  partRulesFor,
  partExposures,
  sampledRootFontSize,
  inlineVisualStyleChange,
  computedStyleChangesOnly,
  usesSiblingGeometry,
  type IndexedPropertyRegistration,
  type IndexedRule,
} from "@browser-engine/cascade";
import { establishesTransformContainingBlock, layout, FlowMeasurements, LayoutFragmentCache, projectScrollLayout, RetainedFlow, type IncrementalLayout } from "@browser-engine/layout";
import { paint } from "@browser-engine/paint";
import {
  DEFAULT_MEDIA_ENVIRONMENT,
  type MediaEnvironment,
} from "@browser-engine/css-parser";

import { collectStylesheets, controlChromeOf, documentStylesheets, EMPTY_STYLE_IMPORTS, sheetForIndex, styleText, uaStylesheet, withParsedStyleSources, type ImportedStylesheet, type LinkedStylesheet, type SheetLoader, type StyleImportGraph } from "./stylesheets.js";
import type { ScrollIntoViewRequest } from "./window-viewport.js";
import { collectImages, decodeInlineImage, imageRequestKey, imageSourceCandidates } from "./images.js";
import { isActiveStylesheetLink } from "./link-rel.js";
import { cacheLoader, explicitDocumentBaseUrl, invalidateResourceElements, resolveUrl, trackResourceElements, type ResourceSource } from "./loader.js";
import type { NodeRef, Url } from "./pipeline.js";

import { browserFontPreferences, characterWidthRatioFor, normalLineHeightFor, pipelineFontRegistry, pipelineShaperFor, releaseDocumentFonts } from "./fonts.js";
import { createScriptedWebFont, decodeDocumentFont, documentWebFonts, fetchDocumentFontResource, matchDocumentWebFonts, pendingWebFonts, setScriptedWebFont, webFontLoadingCycle, webFontRevision, type WebFont, type WebFontOptions } from "./webfonts.js";
import type { FontSelect } from "@browser-engine/font";
import { syncDefinitions } from "./webfont-state.js";
import { DOMException, type Coep, type Coop } from "@browser-engine/guest";
import { ElementAttribute, parsedAttributeName, plainAttributeName, projectedAttributeName, type AttributeName } from "./dom-attributes.js";

/**
 * RFC 0031: a document's isolation state — parsed from response headers at
 * boot. `crossOriginIsolated` = COOP same-origin ∧ COEP require-corp/
 * credentialless (the SharedArrayBuffer/high-res-timer gate in real
 * browsers — we expose the flag honestly even though we ship neither).
 */
export interface DocumentIsolation {
  readonly coep: Coep;
  readonly coop: Coop;
  /** `Origin-Agent-Cluster: ?1` on the response — observational only (our
   *  site isolation is already origin-keyed for every frame). */
  readonly originAgentCluster: boolean;
  readonly crossOriginIsolated: boolean;
}

/**
 * Per-node STRUCTURE input (kind/tag/text/children/parent) — what LAYOUT reads
 * to walk the tree and size text. Keyed `${url}\u0000${nodeId}`.
 */
export const NodeStruct: InputSlot<string, DomNode> = defineInput<string, DomNode>("FineNodeStruct");
/**
 * Per-node ATTRIBUTES input — what the CASCADE reads for selector matching.
 * Split from structure so a class/style edit (attrs) does NOT invalidate LAYOUT
 * (which never reads attrs): the basis of paint-only invalidation at node level.
 */
export const NodeAttrs: InputSlot<string, ReadonlyMap<string, string>> =
  defineInput<string, ReadonlyMap<string, string>>("FineNodeAttrs");
interface LoadedImageState {
  readonly src: string;
  readonly requestKey: string;
  readonly width: number;
  readonly height: number;
  readonly broken?: true;
  readonly partial?: true;
  readonly bitmap?: WeakRef<DecodedImage>;
  readonly originClean?: boolean;
  readonly intrinsicSize?: ImageIntrinsicSize;
}

const ImageState = defineInput<string, LoadedImageState | undefined>("FineImageState");

function intrinsicImageState(
  dom: DomTree,
  id: NodeId,
  state: LoadedImageState | undefined,
): LoadedImageState | undefined {
  if (state === undefined) return undefined;
  const node = dom.nodes.get(id);
  return node !== undefined && state.requestKey === imageRequestKey(node, dom) ? state : undefined;
}

function presentedImageState(dom: DomTree, id: NodeId, state: LoadedImageState | undefined): LoadedImageState | undefined {
  const current = intrinsicImageState(dom, id, state);
  if (current !== undefined || state?.intrinsicSize === undefined || state.partial === true) return current;
  const node = dom.nodes.get(id);
  return node?.tag === "img" && imageSourceCandidates(node, false, dom).length > 0 ? state : undefined;
}
/** The document root node id (a tiny per-document input the facade reads). */
export const DocRoot: InputSlot<Url, NodeId> = defineInput<Url, NodeId>("FineDocRoot");
/** Custom-element names defined in this document — a per-document input the
 * CASCADE facade attaches to the DomTree so `:defined` can resolve them. A
 * fresh Set is installed per `define()` so input identity tracks change. */
export const DocDefined: InputSlot<Url, ReadonlySet<string>> =
  defineInput<Url, ReadonlySet<string>>("FineDocDefined");
/** Name → `extends` local name, or `null` for an autonomous custom element. */
export const DocCustomElements: InputSlot<Url, ReadonlyMap<string, string | null>> =
  defineInput<Url, ReadonlyMap<string, string | null>>("FineDocCustomElements");
/** Live UI interaction state — focus/active/hover node ids + the
 * focus-visible modality flag — attached to the DomTree by the cascade
 * facade so state pseudos (`:focus`, `:focus-visible`, `:active`,
 * `:hover`, `:focus-within`) can match. A FRESH object per change so
 * input identity signals every transition. */
export interface DocUiStateValue {
  readonly focus?: NodeId | undefined;
  readonly focusVisible?: boolean | undefined;
  readonly active?: NodeId | undefined;
  readonly hover?: NodeId | undefined;
  readonly target?: NodeId | undefined;
}
export const DocUiState: InputSlot<Url, DocUiStateValue> =
  defineInput<Url, DocUiStateValue>("FineDocUiState");
/**
 * Live form-control state — the per-control overrides that script or user
 * interaction wrote without touching attributes (`checked`, `selected`,
 * `indeterminate`, `value`, `customError`, `touched`). Attached to the
 * DomTree by the cascade facade so `:checked`, `:valid`, `:invalid`,
 * `:placeholder-shown`, `:indeterminate`, `:user-valid`/`:user-invalid`
 * reflect live control state, not markup. A FRESH Map per change so input
 * identity signals every write.
 */
export const DocControl: InputSlot<Url, ReadonlyMap<NodeId, DomControlState>> =
  defineInput<Url, ReadonlyMap<NodeId, DomControlState>>("FineDocControl");
/**
 * External stylesheet bytes loaded by the wiring layer before the pure query
 * graph runs. Keys are the raw `href` values from the DOM; callers that need
 * URL/base resolution do it before seeding this input.
 */
export const FineExternalSheets: InputSlot<Url, ReadonlyMap<string, Uint8Array>> =
  defineInput<Url, ReadonlyMap<string, Uint8Array>>("FineExternalSheets");
const FineExternalSheetSources = defineInput<Url, ReadonlyMap<string, ResourceSource>>("FineExternalSheetSources");
const FineDocumentBase = defineInput<Url, string>("FineDocumentBase");
const FineLinkedSheets = defineInput<Url, ReadonlyMap<NodeId, LinkedStylesheet | null>>("FineLinkedSheets");
const FineRegisteredProperties = defineInput<Url, ReadonlyMap<string, IndexedPropertyRegistration>>("FineRegisteredProperties");
const emptyRegisteredProperties: ReadonlyMap<string, IndexedPropertyRegistration> = new Map();
const FineStyleImports = defineInput<Url, ReadonlyMap<NodeId, StyleImportGraph>>("FineStyleImports");

/** The media environment (viewport/DPR/prefers-*) feeding `@media`
 * evaluation in the fine-grained engine; unset ⇒ the default screen env. */
export const FineMedia: InputSlot<Url, MediaEnvironment> =
  defineInput<Url, MediaEnvironment>("FineMedia");

/**
 * The document's Content-Security-Policy context (RFC 0027) — set at session
 * construction from response headers + `<meta http-equiv>`; consulted by
 * `qFineSheets` (`style-src` on `<style>`/`<link>`), `qFineComputed`
 * (`style-src-attr` on `style=` attributes), and the script bridge
 * (`script-src`, `connect-src`). `null` = no policy.
 */
export const DocCsp: InputSlot<Url, import("./csp.js").CspContext | null> =
  defineInput<Url, import("./csp.js").CspContext | null>("FineDocCsp");

const EMPTY_ATTRS: ReadonlyMap<string, string> = new Map();
const EMPTY_EXTERNAL_SHEETS: ReadonlyMap<string, Uint8Array> = new Map();

/** The memo key for a node's input slots. */
function nodeKey(url: Url, node: NodeId): string {
  return `${url}\u0000${String(node)}`;
}

/**
 * Attributes that change a replaced element's intrinsic geometry — the ONLY
 * attrs the structure channel keeps, so `type`/`cols`/`size` edits correctly
 * invalidate layout while paint-only attr edits (class/style) still don't.
 */
const LAYOUT_ATTRS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["input", new Set(["type", "size", "width", "height"])],
  ["textarea", new Set(["cols", "rows"])],
  ["select", new Set(["size", "multiple"])],
  ["img", new Set(["width", "height", "src", "data-src"])],
  ["svg", new Set(["width", "height", "viewBox", "viewbox", "preserveAspectRatio", "preserveaspectratio"])],
  ["foreignObject", new Set(["x", "y", "width", "height", "transform"])],
  ["foreignobject", new Set(["x", "y", "width", "height", "transform"])],
  ["g", new Set(["transform"])],
  ["a", new Set(["transform"])],
  ["iframe", new Set(["width", "height"])],
  ["object", new Set(["width", "height"])],
  ["embed", new Set(["width", "height"])],
  ["slot", new Set(["name"])],
]);

/** Layout-relevant on EVERY element: `dir` resolves paragraph direction and
 * `dir=auto` picks first-strong at bidi time (its edit must invalidate). */
const COMMON_LAYOUT_ATTRS: ReadonlySet<string> = new Set(["dir", "lang", "xml:lang", "slot"]);

/** The structure-only part of a DOM node (everything the cascade matches on —
 * `attrs` — excluded; replaced elements keep their layout-geometry attrs). */
function structOf(node: DomNode): DomNode {
  const tagKeep = node.tag !== undefined ? LAYOUT_ATTRS.get(node.tag) : undefined;
  const keep =
    node.tag === undefined
      ? undefined
      : tagKeep === undefined
        ? COMMON_LAYOUT_ATTRS
        : new Set([...tagKeep, ...COMMON_LAYOUT_ATTRS]);
  const attrs =
    keep === undefined || node.attrs === undefined
      ? undefined
      : [...node.attrs].filter(([k]) => keep.has(k));
  const base: DomNode = {
    id: node.id,
    kind: node.kind,
    children: node.children,
    parent: node.parent,
    ...(node.namespaceURI !== undefined ? { namespaceURI: node.namespaceURI } : {}),
    ...(node.documentMode !== undefined ? { documentMode: node.documentMode } : {}),
    ...(node.documentContentType !== undefined ? { documentContentType: node.documentContentType } : {}),
    ...(node.embeddedContent !== undefined ? { embeddedContent: node.embeddedContent } : {}),
    ...(node.slotAssignment !== undefined ? { slotAssignment: node.slotAssignment } : {}),
    ...(node.manuallyAssigned !== undefined ? { manuallyAssigned: node.manuallyAssigned } : {}),
    ...(node.customElementDefined !== undefined ? { customElementDefined: node.customElementDefined } : {}),
    ...(node.customElementIs !== undefined ? { customElementIs: node.customElementIs } : {}),
    ...(node.processingInstructionTarget !== undefined ? { processingInstructionTarget: node.processingInstructionTarget } : {}),
    ...(node.cdataSection === true ? { cdataSection: true } : {}),
    ...(node.styleSheet !== undefined ? { styleSheet: node.styleSheet } : {}),
    ...(node.adoptedStyleSheets !== undefined ? { adoptedStyleSheets: node.adoptedStyleSheets } : {}),
    ...(node.inlineStyleSource !== undefined ? { inlineStyleSource: node.inlineStyleSource } : {}),
  };
  const withAttrs =
    attrs !== undefined && attrs.length > 0
      ? { ...base, attrs: new Map(attrs) as ReadonlyMap<string, string> }
      : base;
  const withShadow = node.shadow !== undefined ? { ...withAttrs, shadow: node.shadow } : withAttrs;
  return node.tag !== undefined
    ? node.text !== undefined
      ? { ...withShadow, tag: node.tag, text: node.text }
      : { ...withShadow, tag: node.tag }
    : node.text !== undefined
      ? { ...withShadow, text: node.text }
      : withShadow;
}

/**
 * Build a lazy {@link DomTree} facade over the per-node inputs. The `structOnly`
 * flavour reads ONLY `NodeStruct` (so the consumer — layout — depends only on
 * structure); the full flavour also merges `NodeAttrs` (so the consumer —
 * cascade / stylesheet / image collection — depends on attrs too). Every node a
 * consumer touches is recorded as a per-node dependency of the running query.
 */
function domFacade(
  db: { getInput: <K, V>(slot: InputSlot<K, V>, key: K) => V },
  url: Url,
  mode: boolean | "stylesheets" | "resources",
): DomTree {
  const root = db.getInput(DocRoot, url);
  const resolved = new Map<NodeId, DomNode>();
  const read = (id: NodeId): DomNode | undefined => {
    const previous = resolved.get(id);
    if (previous !== undefined) return previous;
    try {
      const key = nodeKey(url, id);
      const struct = db.getInput(NodeStruct, key);
      let node = struct;
      if (mode === false || (mode === "stylesheets" && (struct.tag === "style" || struct.tag === "link" || struct.tag === "base")) ||
          (mode === "resources" && (struct.tag === "img" || struct.tag === "source"))) {
        const attrs = db.getInput(NodeAttrs, key);
        if (attrs !== EMPTY_ATTRS) node = { ...struct, attrs };
      }
      resolved.set(id, node);
      return node;
    } catch {
      return undefined; // a node id not present in the document.
    }
  };
  const nodes = { get: read } as unknown as ReadonlyMap<NodeId, DomNode>;
  if (mode !== false) {
    return { root, nodes } as unknown as DomTree;
  }
  let defined: ReadonlySet<string> | undefined;
  try {
    defined = db.getInput(DocDefined, url);
  } catch {
    defined = undefined;
  }
  let customElements: ReadonlyMap<string, string | null> | undefined;
  try {
    customElements = db.getInput(DocCustomElements, url);
  } catch {
    customElements = undefined;
  }
  let uiState: DocUiStateValue | undefined;
  try {
    uiState = db.getInput(DocUiState, url);
  } catch {
    uiState = undefined;
  }
  let control: ReadonlyMap<NodeId, DomControlState> | undefined;
  try {
    control = db.getInput(DocControl, url);
  } catch {
    control = undefined;
  }
  return {
    root,
    nodes,
    hasCustomElementStates: true,
    ...(defined !== undefined ? { defined } : {}),
    ...(customElements !== undefined ? { customElements } : {}),
    ...(uiState !== undefined ? { uiState } : {}),
    ...(control !== undefined ? { control } : {}),
  } as unknown as DomTree;
}

/**
 * The document's CSP context, or `null` when no policy applies. Reads the
 * per-document {@link DocCsp} input so the query graph invalidates the sheet
 * index + computed styles when the context identity changes.
 */
function docCsp(db: { getInput: <K, V>(slot: InputSlot<K, V>, key: K) => V }, url: Url) {
  try {
    return db.getInput(DocCsp, url);
  } catch {
    return null;
  }
}

const lastFineSheets = new WeakMap<Db, Map<Url, StyleSheet[]>>();

function fineExternalLoader(db: Db, url: Url): SheetLoader {
  return cacheLoader(db.getInput(FineExternalSheets, url), db.getInput(FineDocumentBase, url),
    db.getInput(FineExternalSheetSources, url));
}

/** `qFineSheets` — collect stylesheets from the live (full) DOM facade. */
export const qFineSheets = define((db, url: Url) => {
  const dom = domFacade(db, url, "stylesheets");
  let media: MediaEnvironment = DEFAULT_MEDIA_ENVIRONMENT;
  try {
    media = db.getInput(FineMedia, url);
  } catch {
    /* unset ⇒ default env */
  }
  const sheets = documentStylesheets(
    dom,
    fineExternalLoader(db, url),
    media,
    docCsp(db, url),
    db.getInput(FineLinkedSheets, url),
    db.getInput(FineStyleImports, url),
  );
  let documents = lastFineSheets.get(db);
  if (documents === undefined) {
    documents = new Map();
    lastFineSheets.set(db, documents);
  }
  const previous = documents.get(url);
  if (previous !== undefined && sheets.length === previous.length && sheets.every((sheet, index) => sheet === previous[index])) {
    return previous;
  }
  documents.set(url, sheets);
  return sheets;
}, "qFineSheets");

/**
 * `qFineComputed` — the cascade for one node, reading the DOM through the full
 * per-node facade so its dependency footprint is the node + its ancestors only.
 */
export const qFineRuleIndex: QueryDef<
  Url,
  { readonly index: ReturnType<typeof buildRuleIndex>; readonly layerOrder: readonly (readonly string[])[] | undefined }
> = define((db, url: Url) => {
  return indexStyleSheets(db.query(qFineSheets, url), db.getInput(FineRegisteredProperties, url));
}, "qFineRuleIndex");

function scopedSheet(sheet: StyleSheet, host: boolean): StyleSheet {
  if (!sheet.rules.some(rule => rule.selector.some(value => value.text.includes(":host")))) {
    return host ? { ...sheet, rules: [] } : sheet;
  }
  let changed = false;
  const rules = sheet.rules.flatMap(rule => {
    const selector = rule.selector.filter(value =>
      (value.text.includes(":host") && selectorTargetsHost(value.text)) === host);
    if (selector.length === rule.selector.length) return [rule];
    changed = true;
    return selector.length ? [{ ...rule, selector }] : [];
  });
  return changed ? { ...sheet, rules } : sheet;
}

interface SheetIndex {
  readonly index: ReturnType<typeof buildRuleIndex>;
  readonly layerOrder: readonly (readonly string[])[] | undefined;
}

interface SheetSequence {
  next?: WeakMap<StyleSheet, SheetSequence>;
  result?: SheetIndex;
}

const sheetSequences: SheetSequence = {};

function stylesheetSequence(sheets: readonly StyleSheet[]): SheetSequence | undefined {
  if (!sheets.length || sheets.length > 12) return;
  let current = sheetSequences;
  for (const sheet of sheets) {
    if (!Object.isFrozen(sheet) || !Object.isFrozen(sheet.rules)) return;
    const next = current.next ??= new WeakMap<StyleSheet, SheetSequence>();
    let found = next.get(sheet);
    if (!found) next.set(sheet, found = {});
    current = found;
  }
  return current;
}

function indexStyleSheets(sheets: readonly StyleSheet[], registered = emptyRegisteredProperties): SheetIndex {
  const sequence = registered.size === 0 ? stylesheetSequence(sheets) : undefined;
  if (sequence?.result) return sequence.result;
  const origins: readonly ("ua" | "author")[] = sheets.map((_, i) => (i === 0 ? "ua" : "author"));
  const layerOrder: (readonly string[])[] = [];
  for (const sheet of sheets) {
    if (sheet.layerOrder) {
      for (const layer of sheet.layerOrder) {
        if (!layerOrder.some((l) => l.join(".") === layer.join("."))) {
          layerOrder.push(layer);
        }
      }
    }
  }
  const index = buildRuleIndex(sheets.map(sheet => scopedSheet(sheet, false)), origins, layerOrder.length > 0 ? layerOrder : undefined);
  const result = Object.freeze({
    index: registered.size === 0 ? index : {
      ...index, propertyRegistrations: new Map([...(index.propertyRegistrations ?? []), ...registered]),
    },
    layerOrder: layerOrder.length > 0 ? Object.freeze(layerOrder) : undefined,
  });
  if (sequence) sequence.result = result;
  return result;
}

function enclosingShadow(dom: DomTree, node: NodeId): NodeId | undefined {
  let cursor: NodeId | null = node;
  while (cursor !== null) {
    const current = dom.nodes.get(cursor);
    if (current === undefined) break;
    if (current.tag === "#shadow-root") return current.id;
    cursor = current.parent;
  }
  return undefined;
}

function scopedRules(
  dom: DomTree,
  node: NodeId,
  insideShadow: boolean,
  index: ReturnType<typeof buildRuleIndex>,
  shadowIndex: (root: NodeId) => ReturnType<typeof buildRuleIndex>,
  hostRules: (root: NodeId) => readonly IndexedRule[],
): IndexedRule[] {
  const extras: IndexedRule[] = [];
  const ownShadow = dom.nodes.get(node)?.shadow;
  if (ownShadow !== undefined) extras.push(...hostRules(ownShadow));
  if (!insideShadow) {
    for (const root of new Set(slottedShadowRoots(dom, node))) {
      for (const rule of slottedRulesFor(shadowIndex(root), dom, node)) {
        extras.push({ ...rule, origin: "shadow-host", treeScope: root });
      }
    }
  } else {
    for (const exposure of partExposures(dom, node)) {
      const treeScope = enclosingShadow(dom, exposure.hostId) ?? dom.root;
      const scope = treeScope === dom.root ? index : shadowIndex(treeScope);
      for (const rule of partRulesFor(scope, dom, node, exposure.hostId, exposure.names)) {
        extras.push({ ...rule, origin: "part", treeScope });
      }
    }
  }
  return extras;
}

export const qFineComputed: QueryDef<NodeRef, ReturnType<typeof cascade>> = define((db, ref: NodeRef) => {
  const dom = domFacade(db, ref.url, false);
  const cache = new Map<NodeId, ReturnType<typeof cascade>>();
  // Shadow DOM (RFC 0018): find the enclosing shadow root by climbing parents
  // until a `"#shadow-root"` node. Each lookup goes through the facade, so the
  // query's dependencies cover the ancestor chain.
  const shadowRoot = enclosingShadow(dom, ref.node);
  // CSP (RFC 0027): `style-src-attr`/`style-src` without 'unsafe-inline'
  // suppresses `style=` declarations at cascade time — the attribute stays in
  // the DOM but contributes no winners. Applies to parser- AND script-written
  // attributes alike (both reach this query).
  const cspCtx = docCsp(db, ref.url);
  const document = db.query(qFineRuleIndex, ref.url);
  let characterWidthRatio: ReturnType<typeof characterWidthRatioFor> | undefined;
  let normalLineHeight: ReturnType<typeof normalLineHeightFor> | undefined;
  const cascadeOpts = {
    documentBaseUrl: db.getInput(FineDocumentBase, ref.url),
    registeredProperties: document.index.propertyRegistrations ?? emptyRegisteredProperties,
    ...browserFontPreferences,
    characterWidthRatio: (style: ComputedStyle, language?: string) => {
      characterWidthRatio ??= characterWidthRatioFor(db.getInput(FineFonts, ref.url).scope);
      return characterWidthRatio(style, language);
    },
    normalLineHeight: (style: ComputedStyle, language?: string) => {
      normalLineHeight ??= normalLineHeightFor(db.getInput(FineFonts, ref.url).scope);
      return normalLineHeight(style, language);
    },
    ...(cspCtx === null ? {} : {
      inlineStyleAllowed: (node: DomNode) =>
        cspCtx.checkInline("style", { text: node.attrs?.get("style") ?? "" }, "attr").allowed,
    }),
  };
  // Inside a shadow tree: style with that root's sheets; the shadow root
  // node's computed style IS the host's (inheritance crosses the boundary).
  // `::part` rules come from each ancestor scope that the part is exposed to.
  if (shadowRoot !== undefined) {
    const hostId = dom.nodes.get(shadowRoot)?.parent;
    if (hostId != null) cache.set(shadowRoot, db.query(qFineComputed, { url: ref.url, node: hostId }));
    const rootElement = dom.nodes.get(dom.root)?.children.find(id => dom.nodes.get(id)?.kind === "element");
    if (rootElement !== undefined) cache.set(rootElement, db.query(qFineComputed, { url: ref.url, node: rootElement }));
  }
  const shadowIndex = (root: NodeId) => db.query(qFineShadowIndex, { url: ref.url, node: root });
  const { index, layerOrder } = shadowRoot === undefined ? document : shadowIndex(shadowRoot);
  const extras = scopedRules(dom, ref.node, shadowRoot !== undefined, document.index, (root) => shadowIndex(root).index,
    (root) => db.query(qFineShadowHostRules, { url: ref.url, node: root }).rules);
  let media = DEFAULT_MEDIA_ENVIRONMENT;
  try {
    media = db.getInput(FineMedia, ref.url);
  } catch {
    void 0;
  }
  return cascadeWithRuleIndex(
    dom, index, ref.node, { width: media.widthPx, height: media.heightPx }, layerOrder, cache,
    extras.length > 0 ? { node: ref.node, rules: extras } : undefined,
    cascadeOpts,
  );
}, "qFineComputed");

const qFineShadowSheets = define((db, ref: NodeRef) => {
  const dom = domFacade(db, ref.url, false);
  let media: MediaEnvironment = DEFAULT_MEDIA_ENVIRONMENT;
  try {
    media = db.getInput(FineMedia, ref.url);
  } catch {
    /* unset ⇒ default env */
  }
  const shim = {
    root: ref.node,
    nodes: dom.nodes,
    ...(dom.defined !== undefined ? { defined: dom.defined } : {}),
    ...(dom.customElements !== undefined ? { customElements: dom.customElements } : {}),
    ...(dom.hasCustomElementStates === true ? { hasCustomElementStates: true } : {}),
  } as unknown as DomTree;
  return collectStylesheets(shim, fineExternalLoader(db, ref.url), media, docCsp(db, ref.url),
    db.getInput(FineLinkedSheets, ref.url), db.getInput(FineStyleImports, ref.url));
}, "qFineShadowSheets");

/**
 * `qFineShadowIndex` — the rule index for ONE shadow root's sheets
 * (UA sheet + `<style>`/`<link>` inside the shadow subtree). Keyed by the
 * shadow root node id so each shadow tree gets its own scoped index.
 */
export const qFineShadowIndex: QueryDef<
  NodeRef,
  { readonly index: ReturnType<typeof buildRuleIndex>; readonly layerOrder: readonly (readonly string[])[] | undefined }
> = define((db, ref: NodeRef) => {
  return indexStyleSheets([uaStylesheet(), ...db.query(qFineShadowSheets, ref)]);
}, "qFineShadowIndex");

/**
 * `qFineShadowHostRules` — the pre-filtered `:host` rules of a shadow root,
 * wrapped as `IndexedRule`s at `shadow-host` origin so the host element's
 * cascade can merge them BELOW all document rules (CSS Scoping §2.4).
 */
export const qFineShadowHostRules: QueryDef<
  NodeRef,
  { readonly node: NodeId; readonly rules: readonly IndexedRule[] }
> = define((db, ref: NodeRef) => {
  const dom = domFacade(db, ref.url, false);
  const hostId = dom.nodes.get(ref.node)?.parent;
  if (hostId === undefined || hostId === null) {
    return { node: ref.node, rules: [] };
  }
  const sheets = db.query(qFineShadowSheets, ref);
  // Keep only rules whose subject compound carries `:host` — rules like
  // `.inner { }` in the shadow sheet must never style the host element.
  const hostOnly = sheets
    .map(sheet => scopedSheet(sheet, true))
    .filter((sheet) => sheet.rules.length > 0);
  if (hostOnly.length === 0) return { node: hostId, rules: [] };
  const hostIndex = buildRuleIndex(hostOnly);
  const rules = matchRulesForIndexed(hostIndex, dom, hostId).map((i) => ({
    rule: i.rule,
    order: i.order,
    origin: "shadow-host" as const,
    treeScope: ref.node,
    layer: i.layer,
  }));
  return { node: hostId, rules };
}, "qFineShadowHostRules");

/**
 * The ComputedStyle fields the LAYOUT engine actually reads (everything else —
 * `color`, `background*`, `border*Color`, `opacity`, `transform`, `zIndex`,
 * `visibility`, `cursor`, … — is PAINT-ONLY). Kept in sync with the
 * fields `@browser-engine/layout` consults; the differential test
 * (`fine renders identically to the static pipeline`) is the safety net that
 * fails loudly if a layout-relevant field is ever omitted here.
 */
const LAYOUT_FIELDS: ReadonlySet<string> = new Set([
  "display", "fontSize",
  // Font selection is layout-relevant: family/weight/style/stretch decide the
  // shaped face and its advances; feature/variation/synthesis change metrics
  // (kern, small-caps widths, synthetic bold); direction drives bidi order.
  "fontFamily", "fontWeight", "fontStyle", "fontStretch", "fontKerning",
  "fontVariant", "fontVariantCaps", "fontVariantLigatures", "fontVariantNumeric",
  "fontVariantPosition", "fontVariantEastAsian", "fontVariantAlternates",
  "fontFeatureSettings", "fontVariationSettings", "fontOpticalSizing",
  "fontSynthesis", "fontSynthesisWeight", "fontSynthesisStyle", "fontSynthesisSmallCaps", "fontSynthesisPosition",
  "firstLetterFontVariantCaps", "firstLineFontVariantCaps", "firstLetterFontSynthesisSmallCaps", "firstLineFontSynthesisSmallCaps",
  "fontSizeAdjust", "fontPalette", "direction", "unicodeBidi",
  "textTransform",
  "width", "height", "minWidth", "maxWidth", "minHeight", "maxHeight",
  "margin", "marginTop", "marginRight", "marginBottom", "marginLeft",
  "padding", "paddingTop", "paddingRight", "paddingBottom", "paddingLeft",
  "borderWidth", "borderStyle",
  "borderTopWidth", "borderRightWidth", "borderBottomWidth", "borderLeftWidth",
  "borderTopStyle", "borderRightStyle", "borderBottomStyle", "borderLeftStyle",
  "boxSizing", "position", "top", "right", "bottom", "left", "float", "clear",
  "aspectRatio",
  // Writing mode chooses which physical axis is the block axis. Absolute
  // boxes size align-self / justify-self against the containing block's mode.
  "writingMode",
  "flexDirection", "flexGrow", "flexShrink", "flexBasis", "flexWrap",
  "justifyContent", "alignItems", "alignSelf", "alignContent", "justifySelf", "order",
  "gap", "columnGap", "rowGap",
  "gridTemplateColumns", "gridTemplateRows",
  "lineHeight", "textAlign", "whiteSpace", "letterSpacing", "wordSpacing",
  "beforeContent", "afterContent", "beforeBox", "afterBox", "beforeTextStyle", "afterTextStyle",
  "textIndent", "wordBreak", "overflowWrap",
  // `overflow` is LAYOUT-relevant, not paint-only: a non-visible value makes
  // the box a BFC root, which changes margin collapsing and float containment.
  "overflow", "overflowX", "overflowY",
]);

/** Project a full ComputedStyle to ONLY its layout-relevant fields (frozen). */
function projectLayoutStyle(full: ReturnType<typeof cascade>): ReturnType<typeof cascade> {
  const out: Record<string | symbol, unknown> = {};
  const src = styleWithZoom(full);
  if (src[EFFECTIVE_ZOOM] !== undefined) out[EFFECTIVE_ZOOM] = src[EFFECTIVE_ZOOM];
  if (src[STANDARD_FONT_FAMILY] !== undefined) out[STANDARD_FONT_FAMILY] = src[STANDARD_FONT_FAMILY];
  for (const key of Object.keys(src)) {
    if (LAYOUT_FIELDS.has(key)) {
      out[key] = src[key];
    }
  }
  if (establishesTransformContainingBlock(full)) out["willChange"] = "transform";
  return Object.freeze(out) as unknown as ReturnType<typeof cascade>;
}

/**
 * `qFineLayoutStyle` — the LAYOUT-RELEVANT projection of a node's computed
 * style. This is the key to PAINT-ONLY INVALIDATION: when a mutation changes a
 * node's paint-only properties (e.g. `color`, hover/animation effects), this
 * projection re-computes to a DEEP-EQUAL value, so the kernel's early-stop keeps
 * `qFineLayout` cache-clean — the document re-PAINTS without re-LAYING-OUT, the
 * optimization real engines call "paint-only invalidation".
 */
export const qFineLayoutStyle: QueryDef<NodeRef, ReturnType<typeof cascade>> = define((db, ref: NodeRef) => {
  return projectLayoutStyle(db.query(qFineComputed, ref));
}, "qFineLayoutStyle");

/** `qFineLayout` — lay the document out, reading the layout-style projection.
 * Uses the STRUCT-ONLY facade, so it depends on node structure (+ layout style)
 * but NOT on attrs — a class/style edit that is paint-only never invalidates it. */
export const qFineLayout = define((db, url: Url) => {
  const dom = domFacade(db, url, true);
  const resourceDom = domFacade(db, url, "resources");
  const imageOf = (id: NodeId): LoadedImageState | undefined =>
    presentedImageState(resourceDom, id, db.getInput(ImageState, nodeKey(url, id)));
  const damage = db.getInput(LayoutDamage, url);
  const scope = db.getInput(FineFonts, url).scope;
  if (damage !== undefined) {
    return layout(dom, (node) => db.query(qFineLayoutStyle, { url, node }), {
      shaper: pipelineShaperFor(scope),
      imageOf,
      incremental: damage,
    });
  }
  return layout(dom, (node) => db.query(qFineLayoutStyle, { url, node }), { shaper: pipelineShaperFor(scope), imageOf });
}, "qFineLayout");

/** `qFinePaint` — the DisplayList for the live document. */
export const qFinePaint: QueryDef<Url, DisplayList> = define((db, url: Url) => {
  const dom = domFacade(db, url, false);
  const fragments = db.query(qFineLayout, url);
  const images = collectImages(dom);
  return paint(
    fragments,
    (node) => db.query(qFineComputed, { url, node }),
    (node) => images.get(node),
    { dom, controlOf: controlChromeOf(dom), imageBySrc: decodeInlineImage },
  );
}, "qFinePaint");

/**
 * RFC 0038: per-session layout-damage store — the kernel-visible input slot.
 * The session owns the underlying object; mutations mark it BEFORE queries
 * recompute, so `qFineLayout` hands layout() a live damage view. The slot's
 * VALUE identity never changes across the session's life — it must not drive
 * invalidation by itself (the struct/attr/char inputs already do).
 */
export const LayoutDamage = defineInput<Url, LayoutDamageStore>("LayoutDamage");
const FineFonts = defineInput<Url, { readonly scope: object | Url; readonly revision: number }>("FineFonts");

/**
 * RFC 0038: damage view handed to layout(). `clean(id)` is conservative — it
 * answers "the subtree's internal inputs are provably unchanged" using the
 * mutation stream; anything uncertain returns false and the boundary re-lays
 * out (correctness never depends on reuse).
 */
export interface LayoutDamageStore {
  /** Nodes whose own box must re-lay out (childList targets; text parents). */
  readonly structural: ReadonlySet<NodeId>;
  /**
   * Nodes whose mutations can change DESCENDANTS' computed styles (attribute
   * edits — `class`/`style`/`id`, any cascade-visible attr). Ancestor walking
   * checks membership so inherited changes taint the whole subtree.
   */
  readonly content: ReadonlySet<NodeId>;
  /** A global-restyle source mutated (`<style>` text, `<link>`, `<base>`). */
  global: boolean;
  /**
   * Render-layer hint: the collected stylesheets contain structural
   * pseudo-classes (`:first-child`, `:nth-*`, `:empty`…) or sibling
   * combinators (`+`, `~`) — either can restyle SIBLINGS on a childList or
   * attribute edit, so damage fans out conservatively. Default false.
   */
  siblingSelectors: boolean;
  siblingAttributeSelectors?: boolean;
  flow?: RetainedFlow;
  /** Bumped by callers when untracked global inputs change (viewport/scroll). */
  epoch: number;
  /** The cross-run subtree cache handed to `layout()`. */
  readonly entries: Map<NodeId, import("@browser-engine/layout").CachedSubtree>;
  /** Fragment-id high-water mark across layout calls (maintained by layout). */
  nextId?: number;
  /** Reuse counters for benchmark evidence. */
  readonly stats: { hits: number; misses: number; stores: number; bypassed: number };
  /** "Subtree at `id` is provably unchanged since the damage snapshot." */
  clean(id: NodeId): boolean;
  /** Reset after a render consumes the damage. */
  consume(): void;
}

/** Options for {@link FineSession}. */
export interface FineSessionOptions {
  readonly requestUrl?: string;
  readonly referrer?: string;
  readonly contentType?: import("@browser-engine/ir").DocumentContentType;
  readonly fallbackBaseUrl?: string;
  /** Read-only query observer for trace/profiling evidence. */
  readonly onQuery?: QueryTraceObserver;
  /**
   * Optional sync stylesheet resource loader supplied by the wiring layer.
   * Called during session construction, never from inside a query.
   */
  readonly loadExternalSheet?: SheetLoader;
  /**
   * The document's Content-Security-Policy context (RFC 0027), built by the
   * boot path from response headers + `<meta>` tags. Stored as a per-document
   * input so style/sheet queries can consult it with dependency tracking.
   */
  readonly csp?: import("./csp.js").CspContext | null;
  readonly fontScope?: object;
  readonly webFontOptions?: Pick<WebFontOptions, "fetchBytes" | "displayTimeline">;
}

/**
 * A DOM mutation emitted by {@link FineSession} — the input to MutationObserver
 * record construction (DOM §"queue a mutation record"). Sinks are invoked
 * SYNCHRONOUSLY at mutation time; the document facade translates these into
 * MutationRecord objects and schedules the compound microtask.
 *
 * Reparenting (`appendChild`/`insertBefore` of an attached node) emits TWO
 * records, matching browser behavior: a `childList` removal on the old parent
 * followed by a `childList` addition on the new parent.
 */
export interface DomMutation {
  readonly kind: "childList" | "attributes" | "characterData";
  /** The record target — the parent for childList, the node itself otherwise. */
  readonly target: NodeId;
  readonly addedNodes: readonly NodeId[];
  readonly removedNodes: readonly NodeId[];
  /** Siblings adjacent to the added/removed nodes at mutation time. */
  readonly previousSibling: NodeId | null;
  readonly nextSibling: NodeId | null;
  readonly attributeName: string | null;
  readonly attributeNamespace?: string;
  readonly attributeLocalName?: string;
  /** Pre-mutation value of an attribute / character data (null when unset). */
  readonly oldValue: string | null;
}

/** Sink invoked synchronously for every DOM mutation the session performs. */
export type DomMutationSink = (mutation: DomMutation) => void;
const noMutationNodes: readonly NodeId[] = Object.freeze([]);

export function classMutation(target: NodeId, oldValue: string | null): DomMutation {
  return { kind: "attributes", target, attributeName: "class", oldValue, addedNodes: noMutationNodes,
    removedNodes: noMutationNodes, previousSibling: null, nextSibling: null };
}

const measuredRowTags = new Set(["section", "article", "div", "li", "p", "aside", "header", "footer", "nav", "span"]);

type PrepareInitialRows = (styles: readonly ComputedStyle[]) =>
  ((id: NodeId, style: ComputedStyle) => boolean) | undefined;

type StyleEffect = (
  node: NodeId,
  base: ReturnType<typeof cascade>,
  parent?: ReturnType<typeof cascade>,
  rootFontSize?: number,
  computedRootFontSize?: number,
  kind?: DomNode["kind"],
) => ReturnType<typeof cascade>;

interface SnapshotStyle {
  measurements?: {
    readonly flow: FlowMeasurements;
    original: DomNode | undefined;
    activated: DomNode | undefined;
    readonly pair: ReturnType<ReturnType<typeof compileSiblingReader>["classPair"]>;
    readonly itemWidth: Parameters<FlowMeasurements["read"]>[5];
    readonly refresh: Parameters<FlowMeasurements["read"]>[6];
    readonly compiledWidth: Parameters<FlowMeasurements["read"]>[7];
    epoch: number;
    readonly compute: SnapshotStyle["compute"];
    readonly sampled: SnapshotStyle["cache"] | undefined;
  };
  readonly media: MediaEnvironment;
  readonly mediaEpoch: number;
  readonly uiEpoch: number;
  readonly fontRevision: number;
  prepared?: {
    readonly tree: WeakRef<FragmentTree>;
    readonly epoch: number;
    readonly scrollX: number;
    readonly scrollY: number;
    readonly stylesheet: number;
  };
  readonly key: string;
  readonly sheets: readonly StyleSheet[];
  readonly cache: StyleCache;
  readonly siblingStyles: Set<NodeId>;
  readonly readNode: (id: NodeId, current?: DomNode) => ComputedStyle;
  readonly compute: (id: NodeId) => ReturnType<typeof cascade>;
  readonly classImpact: (before: string | null, after: string | null) => "remote" | "local" | "none";
  readonly attributeReferenced: (name: string, oldValue: string | null, newValue: string | null) => boolean;
  readonly attributeChangesRemoteMatch: (name: string, oldValue: string | null, newValue: string | null) => boolean;
  readonly styleAttributeChangesMatch: (oldValue: string | null, newValue: string | null) => boolean;
  readonly layout: IncrementalLayout;
  readonly possibleEmptinessChanges: Map<NodeId, boolean>;
  readonly childChangesRemoteMatch: (parent: NodeId) => boolean;
}

function sameScrollOffsets(left: FragmentTree["scrollOffsets"], right: FragmentTree["scrollOffsets"]): boolean {
  if (left === right) return true;
  if ((left?.size ?? 0) !== (right?.size ?? 0)) return false;
  for (const [id, offset] of left ?? []) {
    const current = right?.get(id);
    if (current?.x !== offset.x || current.y !== offset.y) return false;
  }
  return true;
}

const SCOPED_LAYOUT_ATTRIBUTES = new Set(["class", "style", "title", "role", "tabindex", "draggable", "hidden", "alt",
  "width", "height", "loading", "decoding", "fetchpriority", "src", "srcset", "sizes", "poster", "d", "transform", "opacity", "fill", "fill-opacity", "stroke", "stroke-width", "stroke-opacity", "stroke-dasharray"]);
const CLASS_VISUAL_FIELDS = new Set([
  "opacity", "color", "backgroundColor", "borderColor", "borderTopColor", "borderRightColor",
  "borderBottomColor", "borderLeftColor", "outlineColor", "textDecorationColor", "caretColor",
  "borderBlockStartColor", "borderBlockEndColor", "borderInlineStartColor", "borderInlineEndColor",
  "accentColor", "transform", "transformOrigin", "translate", "rotate", "scale",
]);
const TEXT_SENSITIVE_ELEMENTS = new Set(["style", "script", "textarea", "option", "select"]);
const NONLOCAL_CHILDREN = new Set(["style", "link", "base", "form", "fieldset", "input", "select", "option", "optgroup", "textarea", "button", "output", "object"]);

/**
 * A fine-grained incremental document session. Same API surface as
 * {@link import("./live.js").LiveSession}, but the DOM is decomposed into
 * per-node inputs so a mutation recomputes only the cascades that actually read
 * the edited node.
 */
export class FineSession {
  readonly #db: IncrementalDb;
  #hasShadowRoot = false;
  #bindingNodes: readonly NodeId[] | undefined;
  readonly #url: Url;
  #documentUrl: string;
  readonly #fallbackBaseUrl: string | undefined;
  readonly #requestUrl: string | undefined;
  readonly referrer: string;
  readonly fontScope: object | Url;
  readonly #webFontOptions: FineSessionOptions["webFontOptions"];
  #fontRevision = 0;
  #fontState: ReturnType<typeof syncDefinitions> | undefined;
  #loadExternalSheet: SheetLoader | undefined;
  #emptySheetBase: string | undefined;
  #linkedSheets: ReadonlyMap<NodeId, LinkedStylesheet | null> = new Map();
  #styleImports: ReadonlyMap<NodeId, StyleImportGraph> = new Map();
  #snapshotDocumentRules: { readonly media: string; readonly sheets: readonly StyleSheet[]; readonly document: ReturnType<typeof indexStyleSheets> } | undefined;
  readonly #stylesheetEdits = new Set<(id: NodeId) => void>();
  #stylesheetRevision = 0;
  #registeredProperties = emptyRegisteredProperties;
  #dom: DomTree;
  #cachedBaseUrl: string | null | undefined;
  #styleOwners: NodeId[] | undefined;
  #nodes: Map<NodeId, DomNode>;
  #root: NodeId;
  #nodeInputsReady = false;
  #pendingStructSeeds: Set<NodeId> = new Set();
  #pendingAttrSeeds: Set<NodeId> = new Set();
  #geometryEpoch = 0;
  #classParent: NodeId | undefined;
  #classFrom = -1;
  #classThrough = -1;
  #paintGeometryEffects = 0;
  #projectionPaintChanges = 0;
  readonly #isolatedSizeEdits = new Map<number, NodeId>();
  #styleEffectRevision = 0;
  #layoutStyleEffectRevision = 0;
  #paintEffectFloor = 0;
  readonly #paintEffectNodes = new Map<NodeId, number>();
  #embeddedContentRevision = 0;
  readonly #mutationSinks = new Set<DomMutationSink>();
  #classQueries: ClassQueries | undefined;

  get classQueries(): ClassQueries {
    return this.#classQueries ??= new ClassQueries();
  }

  readonly #classSinks = new Map<DomMutationSink, { sink: DomMutationSink; direct: ((id: NodeId, old: string | null) => void) | undefined }>();
  #rangePointSinks: Set<(mutation: RangePointMutation) => void> | undefined;
  readonly #attributeLists = new Map<NodeId, ElementAttribute[]>();
  #suppressChildList: NodeId | null = null;
  readonly #manualSlotsByNode = new Map<NodeId, NodeId>();
  /** Next free node id for created nodes (one past the current maximum). */
  #nextId: number;
  /** Defined custom-element local names — a fresh Set per define so the
   * incremental input sees a new identity on each registration. */
  #definedNames: ReadonlySet<string> = new Set();
  #customElements: ReadonlyMap<string, string | null> = new Map();
  #uiState: DocUiStateValue = {};
  #csp: import("./csp.js").CspContext | null = null;
  /**
   * RFC 0038: live damage store for incremental layout. Mutations mark it in
   * `#emitMutation`; `qFineLayout` hands it to `layout()` so formatting-context
   * boundaries inside undamaged subtrees replay cached fragments instead of
   * re-laying out. `consume()` runs once a render has used the damage view.
   */
  readonly #damageStructural = new Set<NodeId>();
  readonly #damageContent = new Set<NodeId>();
  #damagedSubtrees: Set<NodeId> | undefined;
  readonly #affectedByAncestor = new Map<NodeId, boolean>();
  readonly #damage: LayoutDamageStore = {
    structural: this.#damageStructural,
    content: this.#damageContent,
    global: false,
    siblingSelectors: false,
    epoch: 0,
    entries: new LayoutFragmentCache(),
    stats: { hits: 0, misses: 0, stores: 0, bypassed: 0 },
    clean: (id: NodeId): boolean => this.#isCleanForLayout(id),
    consume: (): void => {
      this.#affectedByAncestor.clear();
      this.#damageStructural.clear();
      this.#damageContent.clear();
      this.#damagedSubtrees = undefined;
      this.#damage.global = false;
    },
  };
  /** RFC 0031: the document's isolation policies (COEP/COOP/OAC) — parsed
   *  from response headers by the boot path. Plain fields, not inputs: no
   *  incremental query reads them (subresource gates consult them at
   *  request time). */
  #isolation: DocumentIsolation = {
    coep: "unsafe-none",
    coop: "unsafe-none",
    originAgentCluster: false,
    crossOriginIsolated: false,
  };

  readonly contentType: import("@browser-engine/ir").DocumentContentType;
  readonly #imageStates = new Map<NodeId, LoadedImageState>();

  constructor(source: string | DomTree, url: Url = "fine://doc", options: FineSessionOptions = {}) {
    this.#requestUrl = options.requestUrl;
    this.referrer = options.referrer ?? "";
    this.#db = new IncrementalDb(options.onQuery === undefined ? {} : { onQuery: options.onQuery });
    this.#url = url;
    this.#documentUrl = url;
    this.#fallbackBaseUrl = options.fallbackBaseUrl;
    this.fontScope = options.fontScope ?? url;
    this.#webFontOptions = options.webFontOptions;
    this.#loadExternalSheet = options.loadExternalSheet;
    this.#csp = options.csp ?? null;
    this.#nodes = new Map();
    this.#root = typeof source === "string" ? parseHtmlInto(source, this.#nodes) : source.root;
    const original = typeof source === "string" ? this.#nodes : source.nodes;
    this.contentType = options.contentType ?? original.get(this.#root)?.documentContentType ?? "text/html";
    let max = 0;
    const templates: NodeId[] = [];
    const sources: NodeId[] = [];
    const controls = new Set<NodeId>();
    original.forEach((node, id) => {
      if (id > max) max = id;
      if (original !== this.#nodes) this.#nodes.set(id, node);
      if (node.kind !== "element") return;
      if (node.shadow !== undefined) this.#hasShadowRoot = true;
      const is = node.attrs?.get("is");
      if (is !== undefined) this.#nodes.set(id, { ...node, customElementIs: is });
      if (node.tag === "template" && node.templateContent === undefined && isHtmlElement(node)) templates.push(id);
      if (sources.length <= 512) {
        const control = node.tag === "script" || node.tag === "select" || node.attrs?.has("autofocus") ||
          node.tag === "details" && node.attrs?.has("open");
        if (control) controls.add(id);
        if (control || node.tag === "style" || node.tag === "link" || node.tag === "base" ||
            node.attrs?.has("style") || node.inlineStyleSource || node.styleSheet) sources.push(id);
      }
    });
    this.#dom = { root: this.#root, nodes: this.#nodes, hasCustomElementStates: true } as unknown as DomTree;
    const bounded = !this.#hasShadowRoot && sources.length <= 512;
    const ordered: NodeId[] = [];
    const initial = { nodes: this.#nodes, owners: [] as NodeId[], hasBase: false,
      onElement: bounded && controls.size ? (id: NodeId) => { if (controls.has(id)) ordered.push(id); } : undefined,
      sources: bounded && sources.length * 8 < original.size ? sources : undefined };
    if (sources.length) withParsedStyleSources(this.#dom, options.fallbackBaseUrl ?? url, initial);
    if (bounded) this.#bindingNodes = Object.freeze(ordered);
    this.#styleOwners = initial.owners;
    if (!initial.hasBase) this.#cachedBaseUrl = null;
    this.#nextId = max + 1;
    for (const id of templates) this.#attachTemplateContent(this.#nodes.get(id)!);
    trackResourceElements(this.#dom);
    if (!this.#hasShadowRoot) this.#damage.flow = new RetainedFlow(true);
    bindClassProbe(this.#dom, (root, direct, key, classes, matches) => {
      const existing = this.#classQueries?.narrow(root, classes, this.#nodes, matches, true, direct);
      if (existing) return existing.length !== 0;
      const program = root + (direct ? ">" : " ") + key;
      if (!this.classQueries.ready(program)) {
        this.classQueries.observe(program);
        return;
      }
      return this.classQueries.read(program, this.#nodes,
        visit => scanElements(this.#nodes, root, visit, direct), matches).length !== 0;
    });
    this.#seed(this.#dom);
  }

  /** Seed the document root + every node's structure/attrs + external sheets. */
  #seed(dom: DomTree): void {
    this.#db.setInput(DocRoot, this.#url, dom.root);
    this.#db.setInput(LayoutDamage, this.#url, this.#damage);
    this.#db.setInput(FineFonts, this.#url, { scope: this.fontScope, revision: this.#fontRevision });
    this.#db.setInput(DocDefined, this.#url, this.#definedNames);
    this.#db.setInput(DocCustomElements, this.#url, this.#customElements);
    this.#db.setInput(DocUiState, this.#url, this.#uiState);
    this.#db.setInput(DocControl, this.#url, this.#controlState);
    this.#db.setInput(DocCsp, this.#url, this.#csp);
    this.#db.setInput(FineLinkedSheets, this.#url, this.#linkedSheets);
    this.#db.setInput(FineRegisteredProperties, this.#url, this.#registeredProperties);
    this.#db.setInput(FineStyleImports, this.#url, this.#styleImports);
    this.#syncExternalSheets();
  }

  /** The current DOM tree. */
  get dom(): DomTree {
    return this.#dom;
  }

  get hasShadowRoots(): boolean {
    return this.#hasShadowRoot;
  }

  get initialBindingNodes(): readonly NodeId[] | undefined {
    return this.#hasShadowRoot ? undefined : this.#bindingNodes;
  }

  get documentEncoding(): string {
    return this.#nodes.get(this.#root)?.documentEncoding ?? "UTF-8";
  }

  setDocumentMode(mode: NonNullable<DomNode["documentMode"]>): void {
    const root = this.#nodes.get(this.#root);
    if (root === undefined || root.documentMode === mode) return;
    this.#nodes.set(this.#root, { ...root, documentMode: mode });
    this.#seedStruct(this.#root);
    this.#snapshotStyle = undefined;
    this.#snapshotDocumentRules = undefined;
    this.#geometryEpoch += 1;
    this.#damage.global = true;
  }

  /**
   * The document's CSP context (RFC 0027), or `null` when no policy applies.
   * Script/dynamic-resource bridges consult this for `script-src`/
   * `connect-src`/`frame-src` checks; the cascade consults the DocCsp input.
   */
  get csp(): import("./csp.js").CspContext | null {
    return this.#csp;
  }

  /**
   * Install/replace the CSP context after construction — the boot path parses
   * `<meta>` policies from the just-constructed DOM (`documentCsp` needs the
   * tree) and installs the result here before any style/script query runs.
   */
  setCsp(csp: import("./csp.js").CspContext | null): void {
    this.#snapshotStyle = undefined;
    this.#snapshotDocumentRules = undefined;
    this.#geometryEpoch += 1;
    this.#csp = csp;
    this.#db.setInput(DocCsp, this.#url, csp);
  }

  /**
   * The document's COEP/COOP/agent-cluster state (RFC 0031) — installed by
   * the boot path after response-header parse, before scripts run.
   */
  get isolation(): DocumentIsolation {
    return this.#isolation;
  }

  setIsolation(isolation: DocumentIsolation): void {
    this.#isolation = isolation;
  }

  /**
   * RFC 0038: the live layout-damage store. The render path hands it to
   * `layout()` as `options.incremental`; `qFineLayout` does the same through
   * the kernel input slot. Callers bump `epoch` on viewport/scrollY changes
   * and call `consume()` once a render has committed the damage.
   */
  get layoutDamage(): LayoutDamageStore {
    return this.#damage;
  }

  /**
   * RFC 0038: declare whether the sheet set can restyle siblings (structural
   * pseudo-classes, sibling combinators). When true, childList edits and
   * attribute edits fan out damage to all children of the touched parent —
   * a `+`/`~` or `:first-child` rule can change a sibling's own box.
   */

  #isCleanForLayout(id: NodeId): boolean {
    if (this.#damage.global) return false;
    if (!this.#damageStructural.size && !this.#damageContent.size) return true;
    if (this.#damagedSubtrees === undefined) {
      this.#affectedByAncestor.clear();
      const affected = new Set<NodeId>();
      for (const dirty of [this.#damageStructural, this.#damageContent]) {
        for (const node of dirty) {
          let ancestor: NodeId | null = node;
          while (ancestor !== null && !affected.has(ancestor)) {
            affected.add(ancestor);
            ancestor = this.#nodes.get(ancestor)?.parent ?? null;
          }
        }
      }
      this.#damagedSubtrees = affected;
    }
    if (this.#damagedSubtrees.has(id)) return false;
    if (!this.#damageContent.size) return true;
    const parent = this.#nodes.get(id)?.parent;
    if (parent == null) return true;
    const known = this.#affectedByAncestor.get(parent);
    if (known !== undefined) return !known;
    let cur: NodeId | null = parent;
    let affected = false;
    while (cur !== null) {
      if (this.#damageContent.has(cur)) { affected = true; break; }
      const inherited = this.#affectedByAncestor.get(cur);
      if (inherited !== undefined) { affected = inherited; break; }
      cur = this.#nodes.get(cur)?.parent ?? null;
    }
    this.#affectedByAncestor.set(parent, affected);
    return !affected;
  }

  /**
   * Register a defined custom-element local name (called by the script bridge's
   * `customElements.define`). Feeds `:defined` matching through the cascade
   * facade — installed as a FRESH Set so input identity signals the change.
   */
  defineCustomElement(localName: string, extendsTag: string | null = null): void {
    this.#snapshotStyle = undefined;
    this.#geometryEpoch += 1;
    const next = new Set(this.#definedNames);
    next.add(localName);
    this.#definedNames = next;
    const customs = new Map(this.#customElements);
    customs.set(localName, extendsTag);
    this.#customElements = customs;
    const live = this.#dom as {
      defined?: ReadonlySet<string>;
      customElements?: ReadonlyMap<string, string | null>;
    };
    live.defined = next;
    live.customElements = customs;
    this.#db.setInput(DocDefined, this.#url, next);
    this.#db.setInput(DocCustomElements, this.#url, customs);
  }

  setCustomElementDefined(id: NodeId): void {
    const node = this.#nodes.get(id);
    if (node?.kind !== "element" || node.customElementDefined === true) return;
    this.#nodes.set(id, { ...node, customElementDefined: true });
    this.#seedStruct(id);
    if (this.isDocumentAttached(id)) {
      this.#damageContent.add(id);
      this.#damagedSubtrees = undefined;
      this.#snapshotStyle = undefined;
      this.#geometryEpoch += 1;
    }
  }

  /**
   * Update the document's live UI state (focus/active/hover) — the script
   * bridge's focus machinery and pointer sequences drive this. A fresh
   * object per change keeps input identity honest.
   */
  #uiEpoch = 0;

  /** Monotonic counter bumped on every UI-state transition — script-side
   * caches (getComputedStyle) join it with the DOM mutation counter to
   * detect style-affecting UI changes. */
  get uiEpoch(): number {
    return this.#uiEpoch;
  }

  get geometryEpoch(): number {
    return this.#geometryEpoch + this.fontRevision;
  }

  get layoutGeometryEpoch(): number {
    return this.geometryEpoch - this.#paintGeometryEffects;
  }

  get projectionEpoch(): number {
    return this.layoutGeometryEpoch + this.#projectionPaintChanges;
  }

  get styleEffectRevision(): number {
    return this.#styleEffectRevision;
  }

  get layoutStyleEffectRevision(): number {
    return this.#layoutStyleEffectRevision;
  }

  paintStyleEffectNodes(after: number): readonly NodeId[] | undefined {
    if (after < this.#paintEffectFloor) return undefined;
    return [...this.#paintEffectNodes].filter(([, revision]) => revision > after).map(([node]) => node);
  }

  acknowledgePaintStyleEffects(revision: number): void {
    if (revision <= this.#paintEffectFloor) return;
    this.#paintEffectFloor = revision;
    for (const [node, changed] of this.#paintEffectNodes) {
      if (changed <= revision) this.#paintEffectNodes.delete(node);
    }
  }

  imageState(id: NodeId): LoadedImageState | undefined {
    return intrinsicImageState(this.#dom, id, this.#imageStates.get(id));
  }

  presentedImage(id: NodeId): LoadedImageState | undefined {
    return presentedImageState(this.#dom, id, this.#imageStates.get(id));
  }

  imageBitmap(id: NodeId): DecodedImage | null | undefined {
    const state = this.#imageStates.get(id);
    if (state === undefined) return undefined;
    return intrinsicImageState(this.#dom, id, state)?.bitmap?.deref() ?? null;
  }

  setEmbeddedContent(id: NodeId, content: DomNode["embeddedContent"]): void {
    const node = this.#nodes.get(id);
    if (node === undefined || node.embeddedContent === content) return;
    this.#nodes.set(id, { ...node, embeddedContent: content });
    this.#seedStruct(id);
    this.#embeddedContentRevision += 1;
    this.#geometryEpoch += 1;
    this.#damage.epoch += 1;
    if (this.#snapshotStyle !== undefined) this.#discardSnapshotAncestors(this.#snapshotStyle, node);
  }

  get embeddedContentRevision(): number {
    return this.#embeddedContentRevision;
  }

  recordImageState(id: NodeId, state: LoadedImageState | undefined): void {
    const previous = this.#imageStates.get(id);
    if (state === undefined) this.#imageStates.delete(id);
    else this.#imageStates.set(id, state);
    if (this.#nodeInputsReady) this.#db.setInput(ImageState, nodeKey(this.#url, id), state);
    if (previous?.width !== state?.width || previous?.height !== state?.height ||
        previous?.intrinsicSize?.width !== state?.intrinsicSize?.width ||
        previous?.intrinsicSize?.height !== state?.intrinsicSize?.height ||
        previous?.intrinsicSize?.aspectRatio !== state?.intrinsicSize?.aspectRatio ||
        previous?.intrinsicSize?.relativeWidth !== state?.intrinsicSize?.relativeWidth ||
        previous?.intrinsicSize?.relativeHeight !== state?.intrinsicSize?.relativeHeight ||
        previous?.broken !== state?.broken ||
        (previous?.intrinsicSize === undefined) !== (state?.intrinsicSize === undefined)) {
      this.#geometryEpoch += 1;
      this.#damage.epoch += 1;
      if (this.#snapshotStyle !== undefined) this.#discardSnapshotAncestors(this.#snapshotStyle, this.#nodes.get(id));
    }
  }

  get fontRevision(): number {
    const state = this.#fontState;
    return state && !state.released ? state.revision : webFontRevision(pipelineFontRegistry, this.fontScope);
  }

  get fontLoadingCycle(): number {
    return webFontLoadingCycle(pipelineFontRegistry, this.fontScope);
  }

  pendingFonts(): ReturnType<typeof pendingWebFonts> {
    return pendingWebFonts(pipelineFontRegistry, this.fontScope);
  }

  cssWebFonts(families?: readonly string[], selection: FontSelect = {}, text = " "): WebFont[] {
    this.#flushSeeds();
    this.#refreshFonts();
    return families === undefined
      ? documentWebFonts(pipelineFontRegistry, this.fontScope)
      : matchDocumentWebFonts(pipelineFontRegistry, this.fontScope, families, selection, text);
  }

  createScriptedFont(family: string, source: string | Uint8Array, descriptors: readonly { property: string; value: string }[]): WebFont {
    this.#flushSeeds();
    this.#refreshFonts();
    return createScriptedWebFont(pipelineFontRegistry, this.fontScope, family, source, descriptors);
  }

  setScriptedFont(font: WebFont, enabled: boolean): boolean {
    return setScriptedWebFont(pipelineFontRegistry, this.fontScope, font, enabled);
  }

  fontResource(url: string, csp = this.#csp): Promise<Uint8Array | undefined> {
    return fetchDocumentFontResource(url, this.baseUrl, { ...this.#webFontOptions, csp });
  }

  isDocumentAttached(id: NodeId): boolean {
    let node: NodeId | null | undefined = id;
    for (let hops = 0; node != null && hops <= this.#nodes.size; hops += 1) {
      if (node === this.#root) return true;
      node = this.#nodes.get(node)?.parent;
    }
    return false;
  }

  setUiState(partial: Partial<DocUiStateValue>): void {
    const prior = this.#uiState;
    const next: DocUiStateValue = { ...prior, ...partial };
    if (prior.focus === next.focus && prior.focusVisible === next.focusVisible && prior.active === next.active &&
        prior.hover === next.hover && prior.target === next.target) return;
    if (prior.focus !== next.focus || prior.focusVisible !== next.focusVisible) {
      if (prior.focus !== undefined) this.#damageContent.add(prior.focus);
      if (next.focus !== undefined) this.#damageContent.add(next.focus);
      this.#damagedSubtrees = undefined;
    }
    this.#uiState = next;
    this.#uiEpoch += 1;
    (this.#dom as { uiState?: DocUiStateValue }).uiState = next;
    this.#db.setInput(DocUiState, this.#url, next);
  }

  setTextSelection(selection: DomTree["textSelection"]): void {
    (this.#dom as { textSelection?: DomTree["textSelection"] }).textSelection = selection;
  }

  #fragmentScroller?: { readonly scroll: (target: FragmentTarget) => void; readonly readY: () => number };
  #embeddedTargetScroller?: (owner: NodeId, request: ScrollIntoViewRequest) => Promise<boolean>;
  #scrollIntoViewParent?: (request: ScrollIntoViewRequest) => Promise<boolean> | undefined;
  #pendingParentScroll: ScrollIntoViewRequest | undefined;
  #hasNavigatedFragment = false;

  get hasNavigatedFragment(): boolean {
    return this.#hasNavigatedFragment;
  }

  get navigationScrollY(): number | undefined {
    return this.#fragmentScroller?.readY();
  }

  setFragmentScroller(scroll: (target: FragmentTarget) => void, readY: () => number): void {
    this.#fragmentScroller = { scroll, readY };
  }

  setEmbeddedTargetScroller(scroll: (owner: NodeId, request: ScrollIntoViewRequest) => Promise<boolean>): void {
    this.#embeddedTargetScroller ??= scroll;
  }

  scrollEmbeddedTargetIntoView(owner: NodeId, request: ScrollIntoViewRequest): Promise<boolean> | undefined {
    return this.#embeddedTargetScroller?.(owner, request);
  }

  bindScrollIntoViewParent(scroll: (request: ScrollIntoViewRequest) => Promise<boolean> | undefined): void {
    this.#scrollIntoViewParent = scroll;
    const pending = this.#pendingParentScroll;
    this.#pendingParentScroll = undefined;
    if (pending !== undefined) void scroll(pending);
  }

  scrollIntoViewInParent(request: ScrollIntoViewRequest): Promise<boolean> | undefined {
    if (this.#scrollIntoViewParent !== undefined) return this.#scrollIntoViewParent(request);
    this.#pendingParentScroll = request;
    return undefined;
  }

  setFragmentTarget(target: FragmentTarget): void {
    const id = typeof target === "number" ? target : undefined;
    if (id === this.#uiState.target) return;
    this.setUiState({ target: id });
    this.#damage.global = true;
  }

  scrollToFragment(target: FragmentTarget): boolean {
    this.#hasNavigatedFragment = true;
    this.setFragmentTarget(target);
    if (this.contentType === "image/svg+xml") return true;
    if (this.#fragmentScroller === undefined) return false;
    this.#fragmentScroller.scroll(target);
    return true;
  }

  /** Live per-control state (checked/selected/value/… overrides that never
   * touch attributes) — the script bridge's form-control surface drives
   * this. A fresh Map per change keeps input identity honest; `uiEpoch`
   * bumps too since control state feeds computed style (`:checked`, …). */
  #controlState: ReadonlyMap<NodeId, DomControlState> = new Map();

  setControlState(id: NodeId, patch: DomControlState | undefined): void {
    const next = new Map(this.#controlState);
    if (patch === undefined) next.delete(id);
    else next.set(id, patch);
    this.setControlStates(next);
  }

  setControlStates(next: ReadonlyMap<NodeId, DomControlState>): void {
    const prior = this.#controlState;
    for (const id of prior.keys()) {
      if (!next.has(id)) this.#damageContent.add(id);
    }
    for (const [id, control] of next) {
      if (prior.get(id) !== control) this.#damageContent.add(id);
    }
    this.#damagedSubtrees = undefined;
    this.#controlState = next;
    this.#uiEpoch += 1;
    this.#geometryEpoch += 1;
    (this.#dom as { control?: ReadonlyMap<NodeId, DomControlState> }).control = next;
    this.#db.setInput(DocControl, this.#url, next);
  }

  /** Drop every per-control override (form reset — attrs govern again). */
  clearControlStates(): void {
    if (this.#controlState.size === 0) return;
    this.setControlStates(new Map());
  }

  /** The currently tracked UI state (read-only snapshot for callers). */
  get uiState(): DocUiStateValue {
    return { ...this.#uiState };
  }

  /** The immutable document URL that keys this session. */
  canvasEpoch = 0;
  #mediaEpoch = 0;
  #media: MediaEnvironment | undefined;
  #refreshEmbeddingViewport: (() => void) | undefined;

  setEmbeddingViewportReader(refresh: () => void): void {
    this.#refreshEmbeddingViewport = refresh;
  }

  refreshEmbeddingViewport(): void {
    this.#refreshEmbeddingViewport?.();
  }

  /** Bumps when {@link setMedia} replaces the viewport. Computed-style caches key on it. */
  get mediaEpoch(): number {
    return this.#mediaEpoch;
  }

  get hasLayoutStyles(): boolean {
    return this.#hasShadowRoot || this.#snapshotStyle !== undefined || this.#stylesheetRevision !== 0;
  }

  get mediaEnvironment(): MediaEnvironment | undefined {
    return this.#media;
  }

  /**
   * Install the media environment (`@media`, `<style media>`). The next
   * computed style reads the new viewport.
   */
  setMedia(env: MediaEnvironment): void {
    this.#mediaEpoch += 1;
    this.#media = env;
    this.#db.setInput(FineMedia, this.#url, env);
  }

  get url(): Url {
    return this.#url;
  }

  get documentUrl(): string {
    return this.#documentUrl;
  }

  get requestUrl(): string {
    return this.#requestUrl ?? this.#documentUrl;
  }

  setDocumentUrl(url: string): void {
    if (url === this.#documentUrl) return;
    const oldBase = this.#documentBaseUrl();
    this.#documentUrl = url;
    const base = this.#documentBaseUrl();
    if (oldBase.split("#", 1)[0] !== base.split("#", 1)[0]) {
      this.#snapshotStyle = undefined;
      this.#snapshotDocumentRules = undefined;
      this.#geometryEpoch += 1;
      this.#db.setInput(FineDocumentBase, this.#url, base);
    }
  }

  /** The current effective base URL exposed to resource loading and guest DOM APIs. */
  get baseUrl(): string {
    return this.#documentBaseUrl();
  }

  get fallbackBaseUrl(): string {
    return this.#fallbackBaseUrl ?? this.#documentUrl;
  }

  /** Diagnostic: total compute-fn executions so far. */
  get recomputeCount(): number {
    return this.#db.recomputeCount;
  }

  /** Render the current document to a DisplayList (incrementally). */
  render(): DisplayList {
    this.#flushSeeds();
    this.#refreshFonts();
    const list = this.#db.query(qFinePaint, this.#url);
    this.#damage.flow?.clear();
    this.#damage.consume();
    return list;
  }

  /**
   * The current FragmentTree (layout product). Exposed so callers can observe
   * layout caching: across a PAINT-ONLY mutation the kernel returns the SAME
   * frozen FragmentTree reference (layout did not recompute — paint-only
   * invalidation); a layout-affecting mutation returns a fresh one.
   */
  layoutTree(): ReturnType<typeof layout> {
    this.#flushSeeds();
    this.#refreshFonts();
    const tree = this.#db.query(qFineLayout, this.#url);
    this.#damage.flow?.clear();
    this.#damage.consume();
    return tree;
  }

  #fontLoadOptions: WebFontOptions | undefined;

  #refreshFonts(sheets?: readonly StyleSheet[]): boolean {
    const activeSheets = sheets ?? this.#db.query(qFineSheets, this.#url);
    let options = this.#fontLoadOptions;
    if (!options || options.csp !== this.#csp) {
      this.#fontLoadOptions = options = { ...this.#webFontOptions, csp: this.#csp, decode: decodeDocumentFont };
    }
    const network = this.#webFontOptions !== undefined;
    const base = this.baseUrl;
    let state = this.#fontState;
    if (!state || state.released || state.sheets !== activeSheets || state.baseUrl !== base ||
        state.context?.options !== options || state.context.network !== network || !state.network && network) {
      this.#fontState = state = syncDefinitions(activeSheets, pipelineFontRegistry, base, this.fontScope, options, network);
    }
    if (!network && state.definitions.size) {
      for (const font of state.definitions.values()) if (!font.context.network) font.request();
    }
    const revision = state.revision;
    if (revision === this.#fontRevision) return false;
    this.#fontRevision = revision;
    this.#damage.epoch += 1;
    this.#db.setInput(FineFonts, this.#url, { scope: this.fontScope, revision });
    return true;
  }

  #rangeStateSheets: { readonly sheets: readonly StyleSheet[]; readonly sensitive: boolean } | undefined;

  #renderedTextLayout: {
    readonly tree: ReturnType<typeof layout>;
    readonly width: number;
    readonly height: number;
    readonly scrollX: number;
    readonly scrollY: number;
    readonly stateSensitive: boolean;
    readonly geometryEpoch: number;
    readonly layoutGeometryEpoch: number;
    readonly embeddedRevision: number;
    readonly effects: number;
    readonly mediaEpoch: number;
    readonly fontRevision: number;
    readonly stylesheetRevision: number;
    readonly uiEpoch: number;
  } | undefined;

  publishTextLayout(
    tree: ReturnType<typeof layout>,
    viewport: { width: number; height: number; scrollX: number; scrollY: number },
    styleOf: (node: NodeId) => ReturnType<typeof cascade>,
  ): void {
    if (this.#snapshotStyle) delete this.#snapshotStyle.measurements;
    const rules = this.#snapshotDocumentRules;
    const current = rules && rules.media === JSON.stringify(this.mediaEnvironment) ? rules.sheets : undefined;
    if (!current) this.#flushSeeds();
    const sheets = current ?? this.#db.query(qFineSheets, this.#url);
    if (this.#rangeStateSheets?.sheets !== sheets) {
      const sensitive = sheets.some((sheet) => sheet.rules.some((rule) => rule.selector.some(({ text }) =>
        /\\|:(?:hover|active|focus(?:-within|-visible)?|target)(?![-\w])/i.test(text))));
      this.#rangeStateSheets = { sheets, sensitive };
    }
    const stateSensitive = this.#rangeStateSheets.sensitive || this.#hasShadowRoot;
    this.#rememberLayoutStyles(tree, styleOf);
    this.#renderedTextLayout = {
      tree, ...viewport, stateSensitive, geometryEpoch: this.#geometryEpoch,
      layoutGeometryEpoch: this.#geometryEpoch - this.#paintGeometryEffects,
      embeddedRevision: this.embeddedContentRevision, effects: this.layoutStyleEffectRevision,
      mediaEpoch: this.#mediaEpoch, fontRevision: this.fontRevision,
      stylesheetRevision: this.stylesheetRevision, uiEpoch: this.#uiEpoch,
    };
  }

  readonly #sampleCaches = new WeakMap<SnapshotStyle["compute"], SnapshotStyle["cache"]>();

  releaseScriptLayoutCache(): void {
    this.#classQueries?.invalidate();
    if (this.#nodeInputsReady && this.#db.discardDerivedInputs(NodeStruct, NodeAttrs, ImageState)) {
      this.#nodeInputsReady = false;
      this.#pendingStructSeeds.clear();
      this.#pendingAttrSeeds.clear();
    }
    this.#isolatedSizeEdits.clear();
    releaseDocumentFonts(this.fontScope);
    this.#fontState = undefined;
    const snapshot = this.#snapshotStyle;
    if (snapshot) {
      delete snapshot.measurements;
      snapshot.layout.flow?.clear();
      snapshot.layout.entries.clear();
      snapshot.layout.intrinsic?.clear();
      delete snapshot.prepared;
      if (this.#hasShadowRoot || this.#damage.global || snapshot.cache.size > 1536 || snapshot.siblingStyles.size > 256 ||
          snapshot.cache.exceedsDistinct(96)) {
        snapshot.cache.clear();
        snapshot.siblingStyles.clear();
        this.#snapshotStyle = undefined;
      }
    }
    const saved = this.#renderedTextLayout;
    if (!saved) return;
    const resolver = this.#layoutSnapshotStyles.get(saved.tree)?.compute;
    if (resolver && !this.#styleEffectRevision) this.#sampleCaches.get(resolver)?.clear();
    if (saved.geometryEpoch !== this.#geometryEpoch || saved.stylesheetRevision !== this.stylesheetRevision ||
        saved.fontRevision !== this.fontRevision || saved.mediaEpoch !== this.#mediaEpoch) {
      this.#layoutSnapshotStyles.delete(saved.tree);
      this.#renderedTextLayout = undefined;
    }
  }

  presentedBoxSizeTree(id: NodeId, viewport: {
    width: number; height: number; scrollX: number; scrollY: number; scrollOffsets: FragmentTree["scrollOffsets"];
  }): FragmentTree | undefined {
    const saved = this.#renderedTextLayout;
    if (!saved || !this.#isolatedSizeEdits.size || saved.width !== viewport.width || saved.height !== viewport.height ||
        saved.scrollX !== viewport.scrollX || saved.scrollY !== viewport.scrollY || saved.uiEpoch !== this.#uiEpoch ||
        saved.mediaEpoch !== this.#mediaEpoch || saved.stylesheetRevision !== this.stylesheetRevision ||
        saved.effects !== this.layoutStyleEffectRevision || saved.embeddedRevision !== this.embeddedContentRevision ||
        saved.fontRevision !== this.fontRevision || !sameScrollOffsets(saved.tree.scrollOffsets, viewport.scrollOffsets)) return;
    if (this.canReuseBoxSize(id, saved.layoutGeometryEpoch + saved.fontRevision)) return saved.tree;
    return;
  }

  presentedTextLayout(viewport: {
    width: number; height: number; scrollX: number; scrollY: number; scrollOffsets: FragmentTree["scrollOffsets"];
  }, geometryOnly = false): ReturnType<typeof layout> | undefined {
    const saved = this.#renderedTextLayout;
    if (saved === undefined || saved.width !== viewport.width || saved.height !== viewport.height ||
        saved.scrollX !== viewport.scrollX || saved.scrollY !== viewport.scrollY ||
        (geometryOnly ? saved.layoutGeometryEpoch !== this.#geometryEpoch - this.#paintGeometryEffects
          : saved.geometryEpoch !== this.#geometryEpoch) || saved.mediaEpoch !== this.#mediaEpoch ||
        saved.fontRevision !== this.fontRevision || saved.stylesheetRevision !== this.stylesheetRevision ||
        saved.stateSensitive && saved.uiEpoch !== this.#uiEpoch) return undefined;
    if (!sameScrollOffsets(saved.tree.scrollOffsets, viewport.scrollOffsets)) return undefined;
    return saved.tree;
  }

  readonly #layoutSnapshotStyles = new WeakMap<ReturnType<typeof layout>, {
    readonly compute: (id: NodeId) => ReturnType<typeof cascade>;
    readonly projectionEpoch: number;
    readonly visualEpoch: number;
    readonly embedded: number;
    readonly fontSelection: number;
  }>();
  #snapshotStyle: SnapshotStyle | undefined;
  #styleEffect: StyleEffect | undefined;

  #rememberInitial: ((id: NodeId, base: ComputedStyle) => boolean) | undefined;

  #rememberMeasured: ((id: NodeId, item: MeasuredFlexItem) => boolean) | undefined;

  #prepareRows: PrepareInitialRows | undefined;

  setStyleEffect(effect: StyleEffect, rememberInitial?: (id: NodeId, base: ComputedStyle) => boolean,
    rememberMeasured?: (id: NodeId, item: MeasuredFlexItem) => boolean,
    prepareRows?: PrepareInitialRows): void {
    this.#prepareRows = prepareRows;
    this.#rememberMeasured = rememberMeasured;
    this.#styleEffect = effect;
    this.#rememberInitial = rememberInitial;
  }

  styleEffectResolver(compute: (id: NodeId) => ReturnType<typeof cascade>): (id: NodeId) => ReturnType<typeof cascade> {
    const effect = this.#styleEffect;
    if (effect === undefined) return compute;
    const sampled = new StyleCache();
    const readNode = this.#snapshotStyle?.compute === compute ? this.#snapshotStyle.readNode : undefined;
    let rootFontSize: number | undefined;
    let computedRootFontSize: number | undefined;
    const resolve = (id: NodeId): ReturnType<typeof cascade> => {
      const existing = sampled.get(id);
      if (existing !== undefined) return existing;
      const node = this.#nodes.get(id);
      const parent = node?.parent == null ? undefined : sampled.get(node.parent) ?? resolve(node.parent);
      const style = node?.tag === "#shadow-root" && parent !== undefined
        ? parent : effect(id, readNode ? readNode(id, node) : compute(id), parent, rootFontSize, computedRootFontSize, node?.kind);
      if (node?.kind === "element" && node.parent === this.#dom.root) {
        rootFontSize = sampledRootFontSize(style);
        computedRootFontSize = style.fontSize;
      }
      sampled.set(id, style);
      return style;
    };
    if (this.#snapshotStyle?.compute === compute) this.#sampleCaches.set(resolve, sampled);
    return resolve;
  }

  invalidateStyleEffects(nodes: readonly NodeId[], paintOnly = false): void {
    if (nodes.length === 0) return;
    this.#geometryEpoch += 1;
    this.#styleEffectRevision += 1;
    if (paintOnly) {
      this.#paintGeometryEffects += 1;
      for (const node of nodes) this.#paintEffectNodes.set(node, this.#styleEffectRevision);
    } else {
      this.#layoutStyleEffectRevision += 1;
      this.acknowledgePaintStyleEffects(this.#styleEffectRevision);
    }
    for (const node of nodes) {
      this.#damageContent.add(node);
      if (this.#snapshotStyle !== undefined) {
        this.#discardSnapshotBranch(this.#snapshotStyle, node, false);
      }
    }
    this.#damagedSubtrees = undefined;
  }

  layoutSnapshotStyle(tree: ReturnType<typeof layout>, id: NodeId): ReturnType<typeof cascade> | undefined {
    return this.#layoutSnapshotStyles.get(tree)?.compute(id);
  }

  layoutProjectionStyle(tree: ReturnType<typeof layout>, id: NodeId): ReturnType<typeof cascade> | undefined {
    const saved = this.#layoutSnapshotStyles.get(tree);
    return saved?.projectionEpoch === this.projectionEpoch + this.#uiEpoch + this.#mediaEpoch ? saved.compute(id) : undefined;
  }

  layoutCurrentStyle(tree: ReturnType<typeof layout>, id: NodeId): ReturnType<typeof cascade> | undefined {
    const saved = this.#layoutSnapshotStyles.get(tree);
    return saved?.visualEpoch === this.geometryEpoch + this.#uiEpoch + this.#mediaEpoch ? saved.compute(id) : undefined;
  }

  #rememberLayoutStyles(tree: ReturnType<typeof layout>, compute: (id: NodeId) => ReturnType<typeof cascade>): void {
    this.#layoutSnapshotStyles.set(tree, { compute, projectionEpoch: this.projectionEpoch + this.#uiEpoch + this.#mediaEpoch,
      visualEpoch: this.geometryEpoch + this.#uiEpoch + this.#mediaEpoch, embedded: this.embeddedContentRevision,
      fontSelection: pipelineFontRegistry.selectionRevisionFor(this.fontScope) });
  }

  projectGeometryScroll(tree: FragmentTree, viewport: {
    scrollX: number; scrollY: number; scrollOffsets: FragmentTree["scrollOffsets"];
  }, preparePaint: boolean): FragmentTree | undefined {
    const snapshot = this.#snapshotStyle;
    const prepared = snapshot?.prepared;
    const ready = prepared?.tree.deref() === tree && prepared.epoch === this.geometryEpoch &&
      prepared.stylesheet === this.stylesheetRevision;
    if (preparePaint && !ready) return;
    const saved = this.#layoutSnapshotStyles.get(tree);
    if (!saved || saved.visualEpoch !== this.geometryEpoch + this.#uiEpoch + this.#mediaEpoch ||
        saved.embedded !== this.embeddedContentRevision || saved.fontSelection !== pipelineFontRegistry.selectionRevisionFor(this.fontScope)) return;
    const { scrollX, scrollY, scrollOffsets } = viewport;
    let projected = projectScrollLayout(tree, scrollX, scrollY, scrollOffsets);
    if (!projected) {
      if (sameScrollOffsets(tree.scrollOffsets, scrollOffsets)) projected = tree;
      else {
        const { scrollOffsets: _previous, ...rest } = tree;
        projected = Object.freeze({ ...rest,
          ...(scrollOffsets?.size ? { scrollOffsets: Object.freeze(new Map(scrollOffsets)) } : {}) });
      }
    }
    if (ready && snapshot) snapshot.prepared = { ...prepared, tree: new WeakRef(projected), scrollX, scrollY };
    this.#layoutSnapshotStyles.set(projected, saved);
    return projected;
  }

  #geometryMedia: { source: MediaEnvironment; media: MediaEnvironment } | undefined;

  #geometryStyles(widthPx: number, heightPx: number): SnapshotStyle {
    const active = this.mediaEnvironment ?? DEFAULT_MEDIA_ENVIRONMENT;
    let media = active;
    if (active.widthPx !== widthPx || active.heightPx !== heightPx) {
      const saved = this.#geometryMedia;
      if (saved?.source === active && saved.media.widthPx === widthPx && saved.media.heightPx === heightPx) {
        media = saved.media;
      } else {
        media = Object.freeze({ ...active, widthPx, heightPx });
        if (Object.isFrozen(active)) this.#geometryMedia = { source: active, media };
      }
    }
    const snapshot = this.#snapshotForViewport(media);
    return this.#refreshFonts(snapshot.sheets) ? this.#snapshotForViewport(media) : snapshot;
  }

  measureFlowBox(id: NodeId, viewport: { width: number; height: number; scrollX: number; scrollY: number;
    scrollOffsets: FragmentTree["scrollOffsets"] }, sizeOnly = false) {
    if (this.#hasShadowRoot || viewport.scrollOffsets?.size || this.#snapshotStyle?.layout.flow?.sequence ||
        this.presentedTextLayout(viewport, true)) return;
    const target = this.#nodes.get(id);
    if (!isHtmlElement(target)) return;
    let owner: DomNode | undefined = target;
    if (owner.children.length < 16 && owner.parent !== null) owner = this.#nodes.get(owner.parent);
    if (owner && owner.children.length < 16 && owner.parent !== null) owner = this.#nodes.get(owner.parent);
    if (!owner || owner.children.length < 16) return;
    const current = this.#snapshotStyle;
    const existing = current?.measurements;
    const known = existing?.flow.matches(owner) ? existing : undefined;
    const attached = known?.epoch === this.#geometryEpoch;
    if (!attached && !this.isDocumentAttached(id)) return;
    const fonts = this.#fontState;
    if (attached && current && current.mediaEpoch === this.#mediaEpoch && current.uiEpoch === this.#uiEpoch &&
        !current.possibleEmptinessChanges.size && Object.isFrozen(this.#media ?? DEFAULT_MEDIA_ENVIRONMENT) &&
        current.media.widthPx === viewport.width && current.media.heightPx === viewport.height &&
        fonts && !fonts.released && !fonts.definitions.size && !fonts.scripted.size && current.fontRevision === fonts.revision) {
      return this.#readMeasuredBox(current, target, sizeOnly, viewport);
    }
    const snapshot = this.#geometryStyles(viewport.width, viewport.height);
    const prior = snapshot.measurements === known && (attached || known?.flow.matches(owner)) ? known : undefined;
    const epoch = this.#geometryEpoch;
    const compute = prior?.epoch === epoch ? prior.compute : this.styleEffectResolver(snapshot.compute);
    let flow = prior?.flow;
    const sampled = prior?.compute === compute ? prior.sampled : this.#sampleCaches.get(compute);
    const siblings = owner.children;
    const { cache } = snapshot;
    const read = (!flow || prior?.compute !== compute || prior.epoch !== epoch) &&
      siblings.length >= 24 && !this.#styleEffectRevision ? compileSiblingReader(cache, siblings) : undefined;
    if (prior?.compute !== compute || prior.epoch !== epoch) {
      const initial = this.#rememberInitial;
      const parent = owner.id;
      let building = !flow;
      let eligible: boolean | undefined;
      const refresh = read ? (node: DomNode, position: number) => {
        if (cache.has(node.id) || !building && sampled?.has(node.id)) return;
        const style = read(node, position);
        if (!style) return;
        if (sampled && initial) {
          const same = building ? eligible ??= sampled.has(parent) && sampled.get(parent) === cache.get(parent)
            : sampled.get(parent) === cache.get(parent);
          if (same && initial(node.id, style)) {
            if (!building) {
              cache.set(node.id, style);
              sampled.set(node.id, style);
            }
            return style;
          }
        }
        if (building) return;
        cache.set(node.id, style);
        return sampled ? compute(node.id) : style;
      } : undefined;
      if (!flow) {
        delete snapshot.measurements;
        const prepare = this.#prepareRows;
        const run: Parameters<typeof FlowMeasurements.create>[6] = read && (!sampled || initial && prepare)
          ? (seed, start, stride, accepts) => sampled && sampled.get(parent) !== cache.get(parent) ? start
            : read.run(this.#dom, seed, start, stride, accepts, prepare)
          : undefined;
        flow = FlowMeasurements.create(this.#dom, owner, compute, px(viewport.width),
          sampled && initial ? refresh : undefined, fixedRowTemplate, run);
        if (!flow) return;
        building = false;
      }
      const pair = read?.classPair();
      if (pair) {
        this.#lastClass = pair.changed;
        this.#previousClass = pair.base;
      }
      const remember = this.#rememberMeasured;
      const itemWidth = !this.#styleEffectRevision && (remember || !this.#styleEffect)
        ? (node: DomNode, parent: ComputedStyle) => {
          if (sampled?.has(node.id)) return;
          const item = measureFlexItem(this.#dom, cache, node, parent);
          return item && (!remember || remember(node.id, item)) ? item.width : undefined;
        } : undefined;
      const projectedStyles = read?.projectedStyles();
      const compiledWidth: Parameters<FlowMeasurements["read"]>[7] = read && itemWidth && projectedStyles
        ? (row, parent, target, width, gap, position) =>
          read.width(this.#dom, row, parent, target, width, sampled, remember, gap, position)
        : undefined;
      if (compiledWidth && projectedStyles) flow.prepareFlexVariants(projectedStyles);
      snapshot.measurements = { flow, pair, epoch, compute, sampled, itemWidth, refresh, compiledWidth,
        original: undefined, activated: undefined };
    }
    return this.#readMeasuredBox(snapshot, target, sizeOnly, viewport);
  }

  #readMeasuredBox(snapshot: SnapshotStyle, target: DomNode, sizeOnly: boolean, viewport: { scrollX: number; scrollY: number }) {
    const { flow, compute, itemWidth, refresh, compiledWidth } = snapshot.measurements!;
    const box = flow.read(this.#dom, target, compute, sizeOnly, fixedFlexWidth, itemWidth, refresh, compiledWidth);
    if (!box) delete snapshot.measurements;
    else if (!sizeOnly && flow.isHidden(box) && (viewport.scrollX || viewport.scrollY)) return;
    return box;
  }

  layoutSnapshot(viewport?: {
    readonly width: number;
    readonly height: number;
    readonly textRangeGeometry?: boolean;
    readonly preparePaint?: boolean;
    readonly scrollX?: number;
    readonly scrollY: number;
    readonly scrollOffsets?: NonNullable<Parameters<typeof layout>[2]>["scrollOffsets"];
  }): ReturnType<typeof layout> {
    const dom = this.#dom;
    const trace = process.env["SHIA_RENDER_TRACE"] === "1" ? performance.now() : undefined;
    const snapshot = this.#geometryStyles(viewport?.width ?? DEFAULT_MEDIA_ENVIRONMENT.widthPx,
      viewport?.height ?? DEFAULT_MEDIA_ENVIRONMENT.heightPx);
    delete snapshot.measurements;
    const media = snapshot.media;
    const scrollX = viewport?.scrollX ?? 0;
    const scrollY = viewport?.scrollY ?? 0;
    const compute = this.styleEffectResolver(snapshot.compute);
    const prepare = viewport?.preparePaint === true;
    const epoch = this.geometryEpoch;
    snapshot.layout.epoch = pipelineFontRegistry.selectionRevisionFor(this.fontScope);
    const tree = layout(dom, compute, {
      shaper: pipelineShaperFor(this.fontScope),
      viewportWidth: px(media.widthPx),
      viewportHeight: px(media.heightPx),
      scrollX,
      scrollY,
      imageOf: (id) => presentedImageState(dom, id, this.#imageStates.get(id)),
      ...(viewport?.scrollOffsets !== undefined ? { scrollOffsets: viewport.scrollOffsets } : {}),
      deferGlyphs: true,
      textRangeGeometry: prepare || viewport?.textRangeGeometry === true,
      ...(viewport?.textRangeGeometry === true ? {} : { incremental: snapshot.layout }),
    });
    if (prepare && epoch === this.geometryEpoch) {
      snapshot.prepared = { tree: new WeakRef(tree), epoch, scrollX, scrollY, stylesheet: this.stylesheetRevision };
    }
    this.#rememberLayoutStyles(tree, compute);
    if (trace !== undefined && performance.now() - trace >= 8) {
      console.error("[shia-layout-read]", JSON.stringify({ scrollY, ms: performance.now() - trace,
        fragments: tree.fragments.size, caller: new Error().stack?.split("\n").slice(2, 7) }));
    }
    return tree;
  }

  preparedLayout(media: MediaEnvironment, scrollX: number, scrollY: number, offsets: FragmentTree["scrollOffsets"],
    matchesImage: (id: NodeId, state: LoadedImageState | undefined) => boolean, images: Iterable<NodeId>): FragmentTree | undefined {
    const snapshot = this.#snapshotStyle;
    const saved = snapshot?.prepared;
    if (!snapshot || !saved || saved.epoch !== this.geometryEpoch || saved.stylesheet !== this.stylesheetRevision ||
        saved.scrollX !== scrollX || saved.scrollY !== scrollY || snapshot !== this.#snapshotForViewport(media)) return undefined;
    const tree = saved.tree.deref();
    if (!tree || !sameScrollOffsets(tree.scrollOffsets, offsets)) return undefined;
    for (const id of this.#imageStates.keys()) if (!matchesImage(id, this.presentedImage(id))) return undefined;
    for (const id of images) if (!this.#imageStates.has(id) && !matchesImage(id, undefined)) return undefined;
    return tree;
  }

  layoutStyles(media: MediaEnvironment, _scrollY: number): Pick<SnapshotStyle, "sheets" | "compute"> {
    const snapshot = this.#snapshotForViewport(media);
    return { sheets: snapshot.sheets, compute: this.styleEffectResolver(snapshot.compute) };
  }

  #snapshotForViewport(media: MediaEnvironment): SnapshotStyle {
    const previous = this.#snapshotStyle;
    const revision = this.fontRevision;
    const key = previous?.media === media && Object.isFrozen(media) && previous.mediaEpoch === this.#mediaEpoch &&
        previous.uiEpoch === this.#uiEpoch && previous.fontRevision === revision
      ? previous.key : `${JSON.stringify(media)}/${this.#mediaEpoch}/${this.#uiEpoch}/${revision}`;
    let snapshot = previous?.key === key ? previous : undefined;
    if (snapshot && !snapshot.possibleEmptinessChanges.size) return snapshot;
    if (snapshot) for (const [id, hadContent] of snapshot.possibleEmptinessChanges) {
      const node = this.#nodes.get(id);
      if (node === undefined || this.#hasSelectorContent(node.children) === hadContent) continue;
      if (snapshot.childChangesRemoteMatch(id) || node.shadow !== undefined || enclosingShadow(this.#dom, id) !== undefined) {
        snapshot = undefined;
        break;
      }
      this.#discardSnapshotSubtree(snapshot, node.parent ?? id);
    }
    snapshot ??= this.#createSnapshotStyle(key, media, { width: media.widthPx, height: media.heightPx });
    snapshot.possibleEmptinessChanges.clear();
    this.#snapshotStyle = snapshot;
    return snapshot;
  }

  #createSnapshotStyle(key: string, media: MediaEnvironment, viewportBox: { width: number; height: number }): SnapshotStyle {
    const dom = this.#dom;
    const csp = this.#csp;
    const mediaKey = JSON.stringify(media);
    const reusable = !this.#hasShadowRoot && !this.#requestUrl && csp?.allowsSandbox("allow-same-origin") !== false;
    let rules = this.#snapshotDocumentRules;
    if (rules?.media !== mediaKey) {
      const sheets = documentStylesheets(dom, fineExternalLoader(this.#db, this.#url), media, csp, this.#linkedSheets,
        this.#styleImports, this.#styleOwners);
      const sources = reusable && sheets.length > 1 && sheets.length <= 12 && !this.#registeredProperties.size
        ? sheets.map(sheet => sheetForIndex(sheet, this.#url)) : sheets;
      rules = { media: mediaKey, sheets: Object.freeze(sheets), document: indexStyleSheets(sources, this.#registeredProperties) };
      this.#snapshotDocumentRules = rules;
    }
    const { sheets, document } = rules;
    const options = {
      ...(!this.#hasShadowRoot ? { styleEpoch: (parent: NodeId) => {
        return parent === this.#classParent && this.#classThrough === this.#geometryEpoch ? this.#classFrom : this.#geometryEpoch;
      } } : {}),
      ...(reusable ? { documentUrl: this.#url } : {}),
      documentBaseUrl: this.baseUrl,
      registeredProperties: document.index.propertyRegistrations ?? emptyRegisteredProperties,
      ...browserFontPreferences,
      characterWidthRatio: characterWidthRatioFor(this.fontScope),
      normalLineHeight: normalLineHeightFor(this.fontScope),
      ...(csp === null ? {} : {
        inlineStyleAllowed: (node: DomNode) => csp.checkInline("style", { text: node.attrs?.get("style") ?? "" }, "attr").allowed,
      }),
      ...(media.prefersColorScheme === undefined ? {} : { prefersColorScheme: media.prefersColorScheme }),
    };
    const cache = new StyleCache();
    const siblingStyles = new Set<NodeId>();
    const indices = new Map<NodeId, ReturnType<typeof indexStyleSheets>>();
    const hosts = new Map<NodeId, readonly IndexedRule[]>();
    const allIndices = [document.index];
    const indexFor = (root: NodeId) => {
      let scoped = indices.get(root);
      if (!scoped) {
        this.#flushSeeds();
        scoped = this.#db.query(qFineShadowIndex, { url: this.#url, node: root });
        indices.set(root, scoped);
        allIndices.push(scoped.index);
      }
      return scoped;
    };
    const hostRules = (root: NodeId) => {
      let matched = hosts.get(root);
      if (!matched) {
        indexFor(root);
        matched = this.#db.query(qFineShadowHostRules, { url: this.#url, node: root }).rules;
        hosts.set(root, matched);
      }
      return matched;
    };
    const direct = !this.#hasShadowRoot && compileStyleReader(dom, document.index, viewportBox, document.layerOrder, cache, options);
    const computeStyle = (id: NodeId, current?: DomNode): ReturnType<typeof cascade> => {
      if (direct && !this.#hasShadowRoot) return direct(id, current);
      const cached = cache.get(id);
      if (cached !== undefined) return cached;
      const node = dom.nodes.get(id);
      const inherited = node?.parent != null ? compute(node.parent) : undefined;
      if (node?.tag === "#shadow-root" && inherited !== undefined) {
        cache.set(id, inherited);
        return inherited;
      }
      const root = enclosingShadow(dom, id);
      const { index, layerOrder } = root === undefined ? document : indexFor(root);
      const extras = scopedRules(dom, id, root !== undefined, document.index,
        (scope) => indexFor(scope).index, hostRules);
      return cascadeWithRuleIndex(dom, index, id, viewportBox, layerOrder, cache,
        extras.length > 0 ? { node: id, rules: extras } : undefined, options);
    };
    const compute = (id: NodeId, current?: DomNode): ReturnType<typeof cascade> => {
      const style = computeStyle(id, current);
      if (usesSiblingGeometry(style)) siblingStyles.add(id);
      return style;
    };
    const attributeChangesRemoteMatch = !this.#hasShadowRoot ? document.index.attributeChangesRemoteMatch :
      (name: string, oldValue: string | null, newValue: string | null) =>
      allIndices.some((index) => index.attributeChangesRemoteMatch(name, oldValue, newValue));
    return {
      key, media, mediaEpoch: this.#mediaEpoch, uiEpoch: this.#uiEpoch, fontRevision: this.fontRevision,
      sheets, cache, siblingStyles, compute: id => compute(id), readNode: compute, attributeChangesRemoteMatch,
      classImpact: document.index.classImpact,
      attributeReferenced: document.index.attributeReferenced,
      styleAttributeChangesMatch: (oldValue, newValue) => allIndices.some(index => index.styleAttributeChangesMatch(oldValue, newValue)),
      layout: { entries: new LayoutFragmentCache(), intrinsic: new Map(), epoch: 0, clean: () => true,
        ...(this.#hasShadowRoot ? {} : { flow: new RetainedFlow() }) },
      possibleEmptinessChanges: new Map(),
      childChangesRemoteMatch: (parent) => allIndices.some((index) => index.childChangesRemoteMatch(dom, parent)),
    };
  }

  /** The current ComputedStyle of a node (via the kernel). */
  computed(node: NodeId): ReturnType<typeof cascade> {
    this.#flushSeeds();
    const compute = (id: NodeId) => this.#db.query(qFineComputed, { url: this.#url, node: id });
    return this.#styleEffect !== undefined && this.isDocumentAttached(node) ? this.styleEffectResolver(compute)(node) : compute(node);
  }

  baseComputed(node: NodeId): ReturnType<typeof cascade> {
    this.#flushSeeds();
    return this.#db.query(qFineComputed, { url: this.#url, node });
  }

  setExternalSheetLoader(loader: SheetLoader | undefined): void {
    this.#loadExternalSheet = loader;
    if (this.#syncExternalSheets(true)) this.#damage.epoch += 1;
  }

  get stylesheetRevision(): number {
    return this.#stylesheetRevision;
  }

  registerCustomProperty(definition: PropertyRegistration): boolean {
    if (this.#registeredProperties.has(definition.name)) return false;
    const registered = new Map(this.#registeredProperties);
    registered.set(definition.name, { definition, sourceUrl: this.baseUrl });
    this.#registeredProperties = registered;
    this.#db.setInput(FineRegisteredProperties, this.#url, registered);
    this.#stylesChanged();
    return true;
  }

  setLinkedStylesheet(id: NodeId, sheet: LinkedStylesheet | null | undefined): void {
    if (this.#linkedSheets.get(id) === sheet) return;
    const sheets = new Map(this.#linkedSheets);
    if (sheet === undefined) sheets.delete(id);
    else sheets.set(id, sheet);
    this.#linkedSheets = sheets;
    this.#db.setInput(FineLinkedSheets, this.#url, sheets);
    this.#stylesChanged();
  }

  #stylesChanged(): void {
    this.#snapshotStyle = undefined;
    this.#snapshotDocumentRules = undefined;
    this.#stylesheetRevision += 1;
    this.#geometryEpoch += 1;
    this.#damage.epoch += 1;
  }

  linkedStylesheet(id: NodeId): LinkedStylesheet | null | undefined {
    return this.#linkedSheets.get(id);
  }

  onStylesheetEdit(listener: (id: NodeId) => void): () => void {
    this.#stylesheetEdits.add(listener);
    return () => { this.#stylesheetEdits.delete(listener); };
  }

  editLinkedStylesheet(id: NodeId, previous: LinkedStylesheet, updated: LinkedStylesheet): void {
    if (this.#linkedSheets.get(id) !== previous) return;
    this.setLinkedStylesheet(id, updated);
    for (const listener of this.#stylesheetEdits) listener(id);
  }

  styleImports(id: NodeId): StyleImportGraph {
    return this.#styleImports.get(id) ?? EMPTY_STYLE_IMPORTS;
  }

  setStyleImports(id: NodeId, imports: StyleImportGraph): void {
    const old = this.styleImports(id);
    if (old.length === imports.length && old.every((entry, index) => entry === imports[index])) return;
    const next = new Map(this.#styleImports);
    if (imports.length > 0) next.set(id, imports);
    else next.delete(id);
    this.#styleImports = next;
    this.#db.setInput(FineStyleImports, this.#url, next);
    this.#stylesChanged();
  }

  editImportedStylesheet(id: NodeId, path: readonly number[], current: LinkedStylesheet, updated: LinkedStylesheet): void {
    const replace = (graph: StyleImportGraph, depth: number): StyleImportGraph => {
      const index = path[depth];
      const entry = index === undefined ? undefined : graph[index];
      if (entry == null || index === undefined) return graph;
      let next: ImportedStylesheet;
      if (depth + 1 === path.length) {
        if (entry.source !== current) return graph;
        next = { ...entry, source: updated };
      } else {
        const imports = replace(entry.imports, depth + 1);
        if (imports === entry.imports) return graph;
        next = { ...entry, imports };
      }
      const result = graph.slice();
      result[index] = next;
      return result;
    };
    const previous = this.styleImports(id);
    const changed = replace(previous, 0);
    if (changed === previous) return;
    this.setStyleImports(id, changed);
    for (const listener of this.#stylesheetEdits) listener(id);
  }

  setAdoptedSheets(id: NodeId, sheets: NonNullable<DomNode["adoptedStyleSheets"]>): void {
    const node = this.#nodes.get(id);
    if (!node) return;
    const previous = node.adoptedStyleSheets ?? [];
    if (previous.length === sheets.length && previous.every((sheet, i) => sheet === sheets[i])) return;
    this.#nodes.set(id, { ...node, adoptedStyleSheets: sheets });
    this.#seedStruct(id);
    this.#stylesChanged();
  }

  setStyleElementText(id: NodeId, sheet: NonNullable<DomNode["styleSheet"]>, text: string): NonNullable<DomNode["styleSheet"]> {
    if (sheet.text === text) return sheet;
    const updated = { ...sheet, text };
    const node = this.#nodes.get(id);
    if (node?.styleSheet === sheet) {
      this.#nodes.set(id, { ...node, styleSheet: updated });
      this.#seedStruct(id);
      this.#stylesChanged();
      for (const listener of this.#stylesheetEdits) listener(id);
    }
    return updated;
  }

  /**
   * Subscribe to DOM mutations (MutationObserver plumbing). The sink is invoked
   * synchronously during every mutating call; returns an unsubscribe function.
   */
  onMutation(sink: DomMutationSink, options?: { ignoreClass?: boolean;
    measuredClass?: (id: NodeId, old: string | null) => void }): () => void {
    this.#mutationSinks.add(sink);
    if (!options?.ignoreClass) this.#classSinks.set(sink, { sink, direct: options?.measuredClass });
    return () => {
      this.#mutationSinks.delete(sink);
      this.#classSinks.delete(sink);
    };
  }

  onRangePointMutation(sink: (mutation: RangePointMutation) => void): void {
    (this.#rangePointSinks ??= new Set()).add(sink);
  }

  #inlineVisualChange(snapshot: SnapshotStyle, mutation: DomMutation, stableSource: boolean): "paint" | Map<NodeId, ComputedStyle> | null {
    const target = this.#nodes.get(mutation.target);
    if (!stableSource || mutation.kind !== "attributes" || mutation.attributeName !== "style" ||
        mutation.attributeNamespace !== undefined || !isHtmlElement(target)) return null;
    const next = target.attrs?.get("style") ?? null;
    if (next === mutation.oldValue || snapshot.styleAttributeChangesMatch(mutation.oldValue, next) ||
        this.#csp?.inlineStylePolicyStable(mutation.oldValue, next) === false) return null;
    const change = inlineVisualStyleChange(mutation.oldValue, next);
    if (change !== "projection") return change;
    return this.#cachedSubtreeStyles(snapshot, target);
  }

  #cachedSubtreeStyles(snapshot: SnapshotStyle, target: DomNode): Map<NodeId, ComputedStyle> | null {
    if (!snapshot.cache.has(target.id) || target.children.length >= 128) return null;
    const previous = new Map<NodeId, ComputedStyle>();
    const nodes = [target.id];
    for (const id of nodes) {
      if (nodes.length > 128) return null;
      const node = this.#nodes.get(id);
      if (node === undefined || node.shadow !== undefined || node.kind === "element" && !isHtmlElement(node)) return null;
      if (node.kind === "element") {
        const style = snapshot.cache.get(id);
        if (style !== undefined) previous.set(id, style);
      }
      if (nodes.length + node.children.length > 128) return null;
      for (const child of node.children) nodes.push(child);
    }
    return previous;
  }

  #attributeVisualChange(snapshot: SnapshotStyle, mutation: DomMutation): Map<NodeId, ComputedStyle> | null {
    const target = this.#nodes.get(mutation.target);
    const name = mutation.attributeName;
    if (mutation.kind !== "attributes" || !name || name !== "class" && !name.startsWith("aria-") && !name.startsWith("data-") ||
        mutation.attributeNamespace !== undefined || !isHtmlElement(target) ||
        snapshot.attributeChangesRemoteMatch(name, mutation.oldValue, target.attrs?.get(name) ?? null)) return null;
    return this.#cachedSubtreeStyles(snapshot, target);
  }

  #attributeLayoutUnchanged(snapshot: SnapshotStyle, previous: Map<NodeId, ComputedStyle>): boolean {
    for (const [id, oldStyle] of previous) {
      const current = snapshot.compute(id);
      if (current === oldStyle) continue;
      if (oldStyle.display !== current.display || oldStyle.fontSize !== current.fontSize ||
          typeof oldStyle["width"] === "number" && oldStyle["width"] !== current["width"] ||
          typeof oldStyle["height"] === "number" && oldStyle["height"] !== current["height"] ||
          !computedStyleChangesOnly(oldStyle, current, CLASS_VISUAL_FIELDS)) return false;
    }
    return this.#projectionLayoutUnchanged(snapshot, previous);
  }

  #projectionLayoutUnchanged(snapshot: SnapshotStyle, previous: Map<NodeId, ComputedStyle>): boolean {
    const fields = ["beforeBox", "afterBox", "markerBox", "beforeStyle", "afterStyle", "firstLetterStyle", "firstLineStyle"];
    const signature = (style: ComputedStyle | undefined): string | undefined => style == null ? undefined :
      JSON.stringify([style["transform"], style["transformOrigin"], style["translate"], style["rotate"], style["scale"]]);
    for (const [id, oldStyle] of previous) {
      const style = snapshot.compute(id);
      if (style === oldStyle) continue;
      if (establishesTransformContainingBlock(oldStyle) !== establishesTransformContainingBlock(style)) return false;
      for (const field of fields) {
        if (signature(oldStyle[field] as ComputedStyle | undefined) !== signature(style[field] as ComputedStyle | undefined)) return false;
      }
    }
    return true;
  }

  #positionedBoundary(snapshot: SnapshotStyle, mutation: DomMutation): NodeId | undefined {
    if (mutation.attributeNamespace !== undefined) return;
    let current = this.#nodes.get(mutation.target);
    if (mutation.kind === "childList" && (!current || current.shadow !== undefined ||
        snapshot.childChangesRemoteMatch(current.id) || enclosingShadow(this.#dom, current.id) !== undefined)) return;
    while (current && current.parent !== null && current.parent !== this.#dom.root) {
      if (current.tag === "slot" || current.shadow !== undefined || current.tag === "#shadow-root") return;
      const style = snapshot.cache.get(current.id);
      if (style && (style["position"] === "absolute" || style["position"] === "fixed") &&
          style.display !== "contents" && style.display !== "none") return current.id;
      current = this.#nodes.get(current.parent);
    }
    return;
  }

  canReuseBoxSize(id: NodeId, epoch: number): boolean {
    const current = this.layoutGeometryEpoch;
    const snapshot = this.#snapshotStyle;
    if (!snapshot || epoch >= current || current - epoch > this.#isolatedSizeEdits.size) return false;
    for (const [id, hadContent] of snapshot.possibleEmptinessChanges) {
      const target = this.#nodes.get(id);
      if (!target || this.#hasSelectorContent(target.children) !== hadContent) return false;
    }
    const roots = new Set<NodeId>();
    for (let step = epoch + 1; step <= current; step++) {
      const root = this.#isolatedSizeEdits.get(step);
      if (root === undefined) return false;
      roots.add(root);
    }
    for (const root of roots) {
      if (!this.#nodes.has(root)) return false;
      const style = snapshot.compute(root);
      if ((style["position"] !== "absolute" && style["position"] !== "fixed") ||
          style.display === "contents" || style.display === "none") return false;
    }
    let node = this.#nodes.get(id);
    while (node) {
      if (roots.has(node.id) || node.tag === "slot" || node.shadow !== undefined && node.children.length > 0) return false;
      if (node.id === this.#dom.root) return true;
      node = node.parent === null ? undefined : this.#nodes.get(node.parent);
    }
    return false;
  }

  #notifyMutation(mutation: DomMutation): void {
    const sinks = mutation.kind === "attributes" && mutation.attributeName === "class" && mutation.attributeNamespace === undefined
      ? this.#classSinks.keys() : this.#mutationSinks;
    for (const sink of sinks) sink(mutation);
  }

  #emitMutation(mutation: DomMutation, forceStyleChange = false, affectsRendering = true, stableInlineSource = false): void {
    if (mutation.kind === "childList" || mutation.attributeName === "open" || mutation.attributeName === "autofocus") {
      this.#bindingNodes = undefined;
    }
    if (this.#classQueries) {
      if (mutation.kind === "childList") this.#classQueries.invalidate();
      else if (mutation.kind === "attributes" && mutation.attributeName === "class" && mutation.attributeNamespace === undefined) {
        this.#classQueries.record(mutation.target);
      }
    }
    if (!affectsRendering) {
      this.#notifyMutation(mutation);
      return;
    }
    if (mutation.kind !== "attributes") this.#syncStyleElements(mutation);
    if (this.isDocumentAttached(mutation.target)) {
      const noChange = !forceStyleChange && mutation.kind === "attributes" && mutation.attributeName !== null &&
        (this.#nodes.get(mutation.target)?.attrs?.get(mutation.attributeName) ?? null) === mutation.oldValue;
      if (!noChange) this.#geometryEpoch += 1;
      const snapshot = this.#snapshotStyle;
      const target = this.#nodes.get(mutation.target);
      const name = mutation.attributeName;
      if (!noChange && snapshot && !this.#hasShadowRoot && mutation.kind === "attributes" &&
          mutation.attributeNamespace === undefined && name && (name === "class" || name.startsWith("aria-") || name.startsWith("data-")) &&
          isHtmlElement(target) && /^(div|span|p|section|article|main|header|footer|aside|nav|ul|ol|li|b|em|strong)$/.test(target.tag ?? "") &&
          !snapshot.attributeReferenced(name, mutation.oldValue, target.attrs?.get(name) ?? null)) {
        this.#paintGeometryEffects++;
        this.#projectionPaintChanges++;
      } else if (!noChange && snapshot?.measurements && !this.#renderedTextLayout && !snapshot.prepared && !snapshot.layout.entries.size) {
        this.#invalidateSnapshot(snapshot, mutation);
      } else if (!noChange && snapshot !== undefined) {
        const visual = this.#inlineVisualChange(snapshot, mutation, stableInlineSource);
        const attributeStyles = visual === null ? this.#attributeVisualChange(snapshot, mutation) : null;
        const boundary = this.#positionedBoundary(snapshot, mutation);
        this.#invalidateSnapshot(snapshot, mutation, attributeStyles !== null);
        if (this.#snapshotStyle === snapshot && (visual === "paint" ||
            visual !== null && this.#projectionLayoutUnchanged(snapshot, visual) ||
            attributeStyles !== null && this.#attributeLayoutUnchanged(snapshot, attributeStyles))) {
          this.#paintGeometryEffects += 1;
          this.#projectionPaintChanges += 1;
        } else if (boundary !== undefined && snapshot === this.#snapshotStyle) {
          if (this.#isolatedSizeEdits.size >= 64) this.#isolatedSizeEdits.delete(this.#isolatedSizeEdits.keys().next().value!);
          this.#isolatedSizeEdits.set(this.layoutGeometryEpoch, boundary);
        }
      }
    }
    this.#markLayoutDamage(mutation);
    this.#notifyMutation(mutation);
  }

  #syncStyleElements(mutation: DomMutation): void {
    if (mutation.kind === "attributes") return;
    const target = this.#nodes.get(mutation.target);
    const owner = mutation.kind === "childList" ? target
      : target?.parent == null ? undefined : this.#nodes.get(target.parent);
    if (owner?.tag === "style") this.#refreshStyleElement(owner.id);
    if (mutation.kind !== "childList") return;
    const refreshSubtree = (id: NodeId, connected: boolean): void => {
      const node = this.#nodes.get(id);
      if (node === undefined) return;
      if (node.tag === "style") this.#refreshStyleElement(id, connected);
      for (const child of node.children) refreshSubtree(child, connected);
      if (node.shadow !== undefined) refreshSubtree(node.shadow, connected);
    };
    for (const id of mutation.removedNodes) refreshSubtree(id, false);
    for (const id of mutation.addedNodes) refreshSubtree(id, this.isDocumentAttached(id));
  }

  #refreshStyleElement(id: NodeId, connected = this.isDocumentAttached(id)): void {
    const node = this.#nodes.get(id);
    if (node === undefined) return;
    const styleSheet = connected
      ? { baseUrl: this.baseUrl, text: styleText(this.#dom, node) }
      : undefined;
    if (styleSheet !== undefined || node.styleSheet !== undefined) {
      this.#snapshotDocumentRules = undefined;
      this.#nodes.set(id, { ...node, styleSheet });
      this.#seedStruct(id);
    }
  }

  #recordRowEdit(parent: NodeId): void {
    if (parent !== this.#classParent || this.#classThrough !== this.#geometryEpoch - 1) {
      this.#classParent = parent;
      this.#classFrom = this.#geometryEpoch - 1;
    }
    this.#classThrough = this.#geometryEpoch;
  }

  #updateMeasuredRow(element: DomNode, old: string | null, value: string,
    samples: NonNullable<SnapshotStyle["measurements"]>, switched: boolean): boolean {
    const snapshot = this.#snapshotStyle!;
    if (element.parent !== samples.flow.owner || this.#hasShadowRoot || this.#renderedTextLayout ||
        snapshot.prepared || snapshot.layout.entries.size || snapshot.layout.intrinsic?.size || snapshot.layout.flow?.sequence ||
        (this.#damage.siblingAttributeSelectors ?? this.#damage.siblingSelectors) ||
        !isHtmlElement(element) || !measuredRowTags.has(element.tag ?? "")) return false;
    const { flow, sampled } = samples;
    if (samples.epoch !== this.#geometryEpoch && !this.isDocumentAttached(element.id)) return false;
    const impact = switched ? "local" : snapshot.classImpact(old, value);
    if (impact === "remote") return false;
    this.#geometryEpoch++;
    this.#damagedSubtrees = undefined;
    this.#damageContent.add(element.id);
    this.#recordRowEdit(flow.owner);
    if (impact === "none") {
      this.#paintGeometryEffects++;
      this.#projectionPaintChanges++;
      if (samples.epoch + 1 === this.#geometryEpoch) samples.epoch++;
      return true;
    }
    flow.invalidateRow(element.id);
    if (snapshot.cache.get(element.id) || sampled?.get(element.id)) this.#clearMeasuredRow(element, snapshot, sampled);
    if (!this.#styleEffectRevision && samples.epoch + 1 === this.#geometryEpoch) samples.epoch++;
    return true;
  }

  #clearMeasuredRow(element: DomNode, snapshot: SnapshotStyle, sampled: StyleCache | undefined): void {
    const { cache, siblingStyles } = snapshot;
    cache.delete(element.id);
    sampled?.delete(element.id);
    if (siblingStyles.size) siblingStyles.delete(element.id);
    for (const id of element.children) {
      if (!cache.has(id) && !sampled?.has(id)) continue;
      this.#discardMeasuredChildren(element.children, snapshot, sampled);
      return;
    }
  }

  #discardMeasuredChildren(ids: readonly NodeId[], { cache, siblingStyles }: SnapshotStyle,
    sampled: SnapshotStyle["cache"] | undefined): void {
    let level: readonly NodeId[] | undefined = ids;
    while (level?.length) {
      let next: NodeId[] | undefined;
      for (const id of level) {
        const observed = sampled?.delete(id);
        if (!cache.delete(id) && !observed) continue;
        if (siblingStyles.size) siblingStyles.delete(id);
        const children = this.#nodes.get(id)?.children;
        if (!children?.length) continue;
        for (const child of children) {
          if (cache.has(child) || sampled?.has(child)) (next ??= []).push(child);
        }
      }
      level = next;
    }
  }

  #invalidateSnapshot(snapshot: SnapshotStyle, mutation: DomMutation, knownLocal = false): void {
    const target = this.#nodes.get(mutation.target);
    const name = mutation.attributeName;
    const scopedEdit = mutation.kind === "attributes" && name !== null && target?.tag !== "source" &&
      (SCOPED_LAYOUT_ATTRIBUTES.has(name) || name.startsWith("data-") || name.startsWith("aria-")) &&
      (knownLocal || !snapshot.attributeChangesRemoteMatch(name, mutation.oldValue, target?.attrs?.get(name) ?? null));
    if (scopedEdit) {
      if (name === "class" && target?.parent != null && snapshot.measurements?.flow.owner === target.parent) {
        this.#recordRowEdit(target.parent);
      }
      const samples = snapshot.measurements;
      this.#discardSnapshotBranch(snapshot, mutation.target, true, !!samples && name === "class" && !this.#hasShadowRoot);
      if (samples && !this.#styleEffectRevision && samples.epoch + 1 === this.#geometryEpoch) samples.epoch++;
      return;
    }
    const parent = target?.parent == null ? undefined : this.#nodes.get(target.parent);
    const textEdit = mutation.kind === "characterData" && target?.kind === "text" &&
      parent !== undefined && !TEXT_SENSITIVE_ELEMENTS.has(parent.tag ?? "");
    const moved = mutation.addedNodes.length === 0 ? mutation.removedNodes :
      mutation.removedNodes.length === 0 ? mutation.addedNodes : [...mutation.addedNodes, ...mutation.removedNodes];
    const childEdit = mutation.kind === "childList" && target !== undefined &&
      !TEXT_SENSITIVE_ELEMENTS.has(target.tag ?? "") && moved.length > 0;
    const textReplacement = childEdit && moved.every((id) => {
        const kind = this.#nodes.get(id)?.kind;
        return kind === "text" || kind === "comment";
      });
    const localReplacement = childEdit && !textReplacement && !snapshot.childChangesRemoteMatch(target.id) && target.shadow === undefined &&
      moved.every((id) => this.#isLocalSnapshotSubtree(id)) &&
      (enclosingShadow(this.#dom, target.id) === undefined || this.#isLocalSnapshotSubtree(target.id));
    if (!textEdit && !textReplacement && !localReplacement) {
      this.#snapshotStyle = undefined;
      return;
    }
    const emptiness = snapshot.possibleEmptinessChanges;
    if (textEdit && !emptiness.has(parent.id)) {
      const others = parent.children.filter((id) => id !== mutation.target);
      emptiness.set(parent.id, Boolean(mutation.oldValue?.trim()) || this.#hasSelectorContent(others));
    }
    if (textReplacement || localReplacement) {
      if (!emptiness.has(target.id)) {
        const added = new Set(mutation.addedNodes);
        const previousChildren = target.children.filter((id) => !added.has(id));
        emptiness.set(target.id, this.#hasSelectorContent(previousChildren) || this.#hasSelectorContent(mutation.removedNodes));
      }
      for (const id of moved) this.#discardSnapshotSubtree(snapshot, id);
    }
    if (childEdit) {
      for (const id of snapshot.siblingStyles) {
        if (this.#nodes.get(id)?.parent === mutation.target) this.#discardSnapshotSubtree(snapshot, id);
      }
    }
    if (localReplacement) this.#discardSnapshotBranch(snapshot, mutation.target, true);
    else this.#discardSnapshotAncestors(snapshot, target);
  }

  #discardSnapshotBranch(snapshot: SnapshotStyle, id: NodeId, discardStyles: boolean, measuredOnly = false): void {
    this.#discardSnapshotSubtree(snapshot, id, discardStyles, measuredOnly);
    const parent = this.#nodes.get(id)?.parent;
    if (parent != null) this.#discardAncestorEntries(snapshot, this.#nodes.get(parent));
  }

  #discardSnapshotAncestors(snapshot: SnapshotStyle, node: DomNode | undefined): void {
    if (node) {
      snapshot.measurements?.flow.invalidate(this.#dom, node.id);
      snapshot.layout.flow?.invalidate(this.#dom, node.id);
    }
    this.#discardAncestorEntries(snapshot, node);
  }

  #discardAncestorEntries(snapshot: SnapshotStyle, ancestor: DomNode | undefined): void {
    if (!snapshot.layout.entries.size && !snapshot.layout.intrinsic?.size) return;
    while (ancestor !== undefined) {
      snapshot.layout.entries.delete(ancestor.id);
      snapshot.layout.intrinsic?.delete(ancestor.id);
      ancestor = ancestor.parent === null ? undefined : this.#nodes.get(ancestor.parent);
    }
  }

  #discardSnapshotSubtree(snapshot: SnapshotStyle, root: NodeId, discardStyles = true, measuredOnly = false): void {
    snapshot.measurements?.flow.invalidate(this.#dom, root);
    snapshot.layout.flow?.invalidate(this.#dom, root);
    const entries = snapshot.layout.entries.size ? snapshot.layout.entries : undefined;
    const intrinsic = snapshot.layout.intrinsic?.size ? snapshot.layout.intrinsic : undefined;
    if (!discardStyles && !entries && !intrinsic) return;
    const sampled = snapshot.measurements?.sampled;
    const sparse = measuredOnly && !entries && !intrinsic && !snapshot.prepared && !this.#renderedTextLayout;
    const subtree = [root];
    for (const id of subtree) {
      if (discardStyles) {
        const hadSample = sampled?.delete(id);
        if (!snapshot.cache.delete(id) && sparse && !hadSample) continue;
        if (snapshot.siblingStyles.size) snapshot.siblingStyles.delete(id);
      }
      entries?.delete(id);
      intrinsic?.delete(id);
      const node = this.#nodes.get(id);
      if (node?.shadow !== undefined) subtree.push(node.shadow);
      if (node !== undefined) for (const child of node.children) subtree.push(child);
    }
  }

  #isLocalSnapshotSubtree(root: NodeId): boolean {
    const subtree = [root];
    for (const id of subtree) {
      const node = this.#nodes.get(id);
      if (node === undefined || node.shadow !== undefined || node.tag === "slot" || NONLOCAL_CHILDREN.has(node.tag ?? "")) return false;
      for (const child of node.children) subtree.push(child);
    }
    return true;
  }

  #hasSelectorContent(children: readonly NodeId[]): boolean {
    return children.some((id) => {
      const node = this.#nodes.get(id);
      return node?.kind === "element" || (node?.kind === "text" && Boolean(node.text?.trim()));
    });
  }

  /**
   * RFC 0038: translate a DOM mutation into layout damage. Semantics:
   *  - `childList` on P → P's own box is dirty (its child list changed); its
   *    children's internals are untouched — they keep their cache entries and
   *    land at new positions inside P's re-layout. When the sheet set can
   *    restyle siblings (structural pseudos / `+`/`~` combinators) ALL of P's
   *    children become content-dirty instead.
   *  - `attributes` on N → N is content-dirty: descendants inherit.
   *  - `characterData` on text T → T's PARENT element is structurally dirty
   *    (its inline run changed); T itself is a leaf with no box to cache.
   *  - `<style>` text/`<link>` attrs/`<base>` → global: every computed style
   *    is suspect, all entries must miss.
   */
  #markLayoutDamage(mutation: DomMutation): void {
    this.#damagedSubtrees = undefined;
    const target = this.#nodes.get(mutation.target);
    // Global restyle sources — check the element owning the change. For
    // characterData the target IS the text node; its parent element is the
    // <style>/<link> owner.
    const owner =
      target?.kind === "element"
        ? target
        : target?.kind === "text" && target.parent !== null
          ? this.#nodes.get(target.parent)
          : undefined;
    const tag = owner?.kind === "element" ? owner.tag : undefined;
    if (tag === "style" || tag === "link" || tag === "base") {
      this.#damage.global = true;
      this.#snapshotDocumentRules = undefined;
    }
    if (mutation.kind === "childList") {
      this.#damageStructural.add(mutation.target);
      for (const moved of mutation.addedNodes) this.#damageContent.add(moved);
      if (mutation.removedNodes.length && this.#damage.entries.size) {
        const detached = [...mutation.removedNodes];
        while (detached.length) {
          const id = detached.pop()!;
          this.#damage.entries.delete(id);
          const node = this.#nodes.get(id);
          if (node?.shadow !== undefined) detached.push(node.shadow);
          for (const child of node?.children ?? []) detached.push(child);
        }
      }
      // An inserted/removed subtree that CONTAINS a sheet element is a global
      // restyle source even though the childList target itself is ordinary.
      for (const moved of [...mutation.addedNodes, ...mutation.removedNodes]) {
        if (this.#subtreeHasSheetNode(moved)) {
          this.#styleOwners = undefined;
          this.#damage.global = true;
          this.#snapshotDocumentRules = undefined;
        }
      }
      if (this.#damage.siblingSelectors) {
        for (const sib of target?.children ?? []) this.#damageContent.add(sib);
        for (const sib of mutation.removedNodes) this.#damageContent.add(sib);
      }
      return;
    }
    if (mutation.kind === "attributes") {
      this.#damageContent.add(mutation.target);
      const shadow = mutation.attributeName === "slot" && target?.parent != null ? this.#nodes.get(target.parent)?.shadow
        : mutation.attributeName === "name" && tag === "slot" ? enclosingShadowRoot(this.#dom, mutation.target) : undefined;
      const host = shadow === undefined ? undefined : this.#nodes.get(shadow)?.parent;
      if (host != null) this.#damageContent.add(host);
      const siblings = this.#damage.siblingAttributeSelectors ?? this.#damage.siblingSelectors;
      if (siblings && target?.parent !== null && target?.parent !== undefined) {
        for (const sib of this.#nodes.get(target.parent)?.children ?? []) {
          this.#damageContent.add(sib);
        }
      }
      return;
    }
    // characterData — the text node's own inline run changed inside its parent.
    const parent = target?.parent;
    this.#damageStructural.add(parent ?? mutation.target);
  }

  /** RFC 0038: does the subtree contain a global-restyle element? */
  #subtreeHasSheetNode(id: NodeId): boolean {
    const node = this.#nodes.get(id);
    if (node === undefined) return false;
    if (
      node.kind === "element" &&
      (node.tag === "style" || node.tag === "link" || node.tag === "base")
    ) {
      return true;
    }
    for (const c of node.children) {
      if (this.#subtreeHasSheetNode(c)) return true;
    }
    return false;
  }

  /**
   * Emit a childList record. `siblingList`/`index` describe the node list at
   * the mutation's logical instant — the OLD array + removed index for a
   * removal, the NEW array + insertion index for an addition — so the record's
   * sibling fields match what the platform reports.
   */
  #emitListEdit(
    target: NodeId,
    added: readonly NodeId[],
    removed: readonly NodeId[],
    siblingList: readonly NodeId[],
    index: number,
  ): void {
    if (this.#suppressChildList === target) return;
    const after = index + added.length + removed.length;
    this.#emitMutation({
      kind: "childList",
      target,
      addedNodes: added,
      removedNodes: removed,
      previousSibling: index > 0 ? (siblingList[index - 1] ?? null) : null,
      nextSibling: index >= 0 ? (siblingList[after] ?? null) : null,
      attributeName: null,
      oldValue: null,
    });
  }

  #emitAtomic(
    kind: "attributes" | "characterData",
    target: NodeId,
    attributeName: string | null,
    oldValue: string | null,
    namespace?: { readonly attributeNamespace: string; readonly attributeLocalName: string },
    forceStyleChange = false,
    affectsRendering = true,
    stableInlineSource = false,
  ): void {
    this.#emitMutation({
      kind,
      target,
      addedNodes: [],
      removedNodes: [],
      previousSibling: null,
      nextSibling: null,
      attributeName,
      ...namespace,
      oldValue,
    }, forceStyleChange, affectsRendering, stableInlineSource);
  }

  setText(node: NodeId, text: string, edit?: RangeTextEdit): void {
    const existing = this.#nodes.get(node);
    if (existing === undefined) return;
    const oldValue = existing.text ?? null;
    const unchanged = oldValue === text && existing.kind === "text" &&
      (existing.parent === null || !TEXT_SENSITIVE_ELEMENTS.has(this.#nodes.get(existing.parent)?.tag ?? ""));
    if (!unchanged) {
      this.#nodes.set(node, { ...existing, text });
      this.#seedStruct(node);
    }
    if (this.#rangePointSinks !== undefined) {
      const change = edit ?? { start: 0, removed: oldValue?.length ?? 0, inserted: text.length };
      for (const sink of this.#rangePointSinks) sink({ kind: "text", node, ...change });
    }
    this.#emitAtomic("characterData", node, null, oldValue, undefined, false, !unchanged);
  }

  splitText(node: NodeId, following: NodeId, offset: number): void {
    const original = this.#nodes.get(node);
    if (original?.kind !== "text") return;
    const source = original.text ?? "";
    if (original.parent !== null) {
      const parent = original.parent;
      const siblings = this.#nodes.get(parent)?.children ?? [];
      const index = siblings.indexOf(node) + 1;
      this.insertBefore(parent, following, siblings[index] ?? null);
      if (this.#rangePointSinks !== undefined) {
        for (const sink of this.#rangePointSinks) sink({ kind: "split", node, following, parent, index, offset });
      }
    }
    this.setText(node, source.slice(0, offset), { start: offset, removed: source.length - offset, inserted: 0 });
  }

  mergeTextRun(head: DomNode, following: readonly DomNode[]): void {
    const { id: node, parent } = head;
    if (parent === null || following.length === 0) return;
    const source = head.text ?? "";
    const appended = following.map((entry) => entry.text ?? "").join("");
    this.setText(node, source + appended, { start: source.length, removed: 0, inserted: appended.length });
    let offset = source.length;
    for (const entry of following) {
      if (this.#rangePointSinks !== undefined) {
        const index = this.#nodes.get(parent)?.children.indexOf(entry.id) ?? -1;
        for (const sink of this.#rangePointSinks) sink({ kind: "merge", node, following: entry.id, parent, index, offset });
      }
      this.removeChild(parent, entry.id);
      offset += entry.text?.length ?? 0;
    }
  }

  elementNamespace(node: NodeId): string | null {
    const element = this.#nodes.get(node);
    return element === undefined ? HTML_NAMESPACE : elementNamespaceOf(element);
  }

  attributes(node: NodeId): readonly ElementAttribute[] {
    return this.#attributeList(node);
  }

  materializedAttributes(node: NodeId): readonly ElementAttribute[] {
    return this.#attributeLists.get(node) ?? [];
  }

  attributeEntries(node: NodeId): Iterable<readonly [string, string]> {
    const list = this.#attributeLists.get(node);
    return list === undefined ? this.#nodes.get(node)?.attrs ?? EMPTY_ATTRS
      : list.map(({ name, value }) => [name, value] as const);
  }

  copyAttributes(source: NodeId, target: NodeId, from: FineSession = this): void {
    const list = from.#attributeLists.get(source);
    if (list !== undefined) {
      for (const attribute of list) {
        this.attachAttribute(target, new ElementAttribute(attribute.identifier, attribute.value));
      }
    } else {
      const namespace = from.elementNamespace(source);
      const sourceNode = from.#nodes.get(source);
      for (const [name, value] of sourceNode?.attrs ?? []) {
        this.setNamespacedAttribute(target, sourceNode?.attributeNames?.get(name) ?? parsedAttributeName(namespace, name), value);
      }
    }
  }

  #attributeList(node: NodeId): ElementAttribute[] {
    let list = this.#attributeLists.get(node);
    if (list !== undefined) return list;
    list = [];
    const namespace = this.elementNamespace(node);
    const source = this.#nodes.get(node);
    for (const [name, value] of source?.attrs ?? []) {
      const attribute = new ElementAttribute(source?.attributeNames?.get(name) ?? parsedAttributeName(namespace, name), value);
      attribute.owner = node;
      list.push(attribute);
    }
    this.#attributeLists.set(node, list);
    return list;
  }

  qualifiedAttributeValue(node: NodeId, name: string): string | null {
    const list = this.#attributeLists.get(node);
    return list === undefined ? this.#nodes.get(node)?.attrs?.get(name) ?? null
      : list.find((attribute) => attribute.name === name)?.value ?? null;
  }

  qualifiedAttributeNames(node: NodeId): string[] {
    const list = this.#attributeLists.get(node);
    return list === undefined ? [...(this.#nodes.get(node)?.attrs?.keys() ?? [])]
      : list.map((attribute) => attribute.name);
  }

  hasAttributes(node: NodeId): boolean {
    return (this.#attributeLists.get(node)?.length ?? this.#nodes.get(node)?.attrs?.size ?? 0) !== 0;
  }

  attributeByNamespace(node: NodeId, namespace: string | null, localName: string): ElementAttribute | undefined {
    return this.#attributeList(node).find(({ identifier }) =>
      identifier.namespace === namespace && identifier.localName === localName);
  }

  #lastClass: ReadonlyMap<string, string> | undefined;
  #previousClass: ReadonlyMap<string, string> | undefined;

  setClassName(node: NodeId, value: string): void {
    const element = this.#nodes.get(node);
    if (!element || element.kind !== "element" || this.#attributeLists.has(node) || LAYOUT_ATTRS.get(element.tag ?? "")?.has("class")) {
      this.#setPlainAttribute(node, "class", value);
      return;
    }
    const old = element.attrs?.get("class") ?? null;
    if (value !== old) {
      const measured = this.#snapshotStyle?.measurements;
      const pair = measured?.pair;
      let changed: DomNode;
      let switched = true;
      if (measured && pair && old === pair.changedClass && value === pair.baseClass &&
          measured.activated === element && measured.original) {
        changed = measured.original;
        measured.original = measured.activated = undefined;
      } else if (measured && pair && old === pair.baseClass && value === pair.changedClass &&
          element.parent === measured.flow.owner && element.attrs?.size === 1) {
        measured.original = element;
        changed = measured.activated = { ...element, attrs: pair.changed };
      } else {
        changed = this.#otherClassChange(element, old, value, pair);
        switched = !!pair && old === pair.changedClass && value === pair.baseClass && element.attrs?.size === 1;
      }
      this.#nodes.set(node, changed);
      if (this.#nodeInputsReady) this.#pendingAttrSeeds.add(node);
      if (measured && this.#updateMeasuredRow(changed, old, value, measured, switched)) {
        this.#classQueries?.record(node);
        if (this.#classSinks.size) {
          let mutation: DomMutation | undefined;
          for (const entry of this.#classSinks.values()) {
            const { direct, sink } = entry;
            if (direct) direct(node, old);
            else sink(mutation ??= classMutation(node, old));
          }
        }
        return;
      }
      invalidateResourceElements(this.#dom, changed.tag);
    }
    this.#emitAtomic("attributes", node, "class", old, undefined, value !== old);
  }

  #otherClassChange(element: DomNode, old: string | null, value: string,
    pair: NonNullable<SnapshotStyle["measurements"]>["pair"]): DomNode {
    const simple = !element.attrs?.size || old !== null && element.attrs.size === 1;
    const attrs = !simple ? new Map(element.attrs).set("class", value)
      : pair?.baseClass === value ? pair.base : pair?.changedClass === value ? pair.changed
      : this.#lastClass?.get("class") === value ? this.#lastClass
      : this.#previousClass?.get("class") === value ? this.#previousClass : this.#classAttributes(element, old, value);
    return { ...element, attrs };
  }

  #classAttributes(element: DomNode, old: string | null, value: string): ReadonlyMap<string, string> {
    const attrs = new Map<string, string>().set("class", value);
    if (value.length <= 128) {
      this.#previousClass = old !== null && old.length <= 128 ? element.attrs : this.#lastClass;
      this.#lastClass = attrs;
    }
    return attrs;
  }

  setAttribute(node: NodeId, name: string, value: string): void {
    if (name === "class") this.setClassName(node, value);
    else this.#setPlainAttribute(node, name, value);
  }

  setInlineStyle(node: NodeId, value: string, declarationBases: ReadonlyMap<string, string>): void {
    this.#setPlainAttribute(node, "style", value, declarationBases);
  }

  #setPlainAttribute(node: NodeId, name: string, value: string, declarationBases?: ReadonlyMap<string, string>): void {
    if (!this.#attributeLists.has(node)) {
      const element = this.#nodes.get(node);
      const old = element?.attrs?.get(name) ?? null;
      this.#commitAttribute(node, name, old, [[name, value]], undefined, declarationBases);
      return;
    }
    const existing = this.attributeByNamespace(node, null, name);
    if (existing !== undefined) this.setAttributeValue(existing, value, declarationBases);
    else this.attachAttribute(node, new ElementAttribute(plainAttributeName(name), value), declarationBases);
  }

  setQualifiedAttribute(node: NodeId, name: string, value: string): string | null {
    const list = this.elementNamespace(node) === HTML_NAMESPACE ? this.#attributeLists.get(node) : this.#attributeList(node);
    const existing = list?.find((attribute) => attribute.name === name);
    if (existing !== undefined) this.setAttributeValue(existing, value);
    else this.setAttribute(node, name, value);
    return existing?.identifier.namespace ?? null;
  }

  removeQualifiedAttribute(node: NodeId, name: string): void {
    const list = this.elementNamespace(node) === HTML_NAMESPACE ? this.#attributeLists.get(node) : this.#attributeList(node);
    if (list === undefined) this.removeAttribute(node, name);
    else {
      const existing = list.find((attribute) => attribute.name === name);
      if (existing !== undefined) this.detachAttribute(existing);
    }
  }

  setNamespacedAttribute(node: NodeId, name: AttributeName, value: string): void {
    if (name.namespace === null) {
      this.setAttribute(node, name.localName, value);
      return;
    }
    const attribute = this.attributeByNamespace(node, name.namespace, name.localName);
    if (attribute !== undefined) this.setAttributeValue(attribute, value);
    else this.attachAttribute(node, new ElementAttribute(name, value));
  }

  removeAttribute(node: NodeId, name: string): void {
    if (!this.#attributeLists.has(node)) {
      const oldValue = this.#nodes.get(node)?.attrs?.get(name);
      if (oldValue !== undefined) this.#commitAttribute(node, name, oldValue, [[name, null]]);
      return;
    }
    const existing = this.attributeByNamespace(node, null, name);
    if (existing !== undefined) this.detachAttribute(existing);
  }

  setAttributeValue(attribute: ElementAttribute, value: string, declarationBases?: ReadonlyMap<string, string>): void {
    const oldValue = attribute.value;
    attribute.value = value;
    if (attribute.owner !== null) {
      this.#commitAttributeNode(attribute.owner, attribute, oldValue, [projectedAttributeName(attribute)], declarationBases);
    }
  }

  attachAttribute(node: NodeId, attribute: ElementAttribute, declarationBases?: ReadonlyMap<string, string>): ElementAttribute | null {
    if (attribute.owner !== null && attribute.owner !== node) {
      throw new DOMException("The attribute already belongs to another element", "InUseAttributeError");
    }
    const { namespace, localName } = attribute.identifier;
    const list = this.#attributeList(node);
    const index = list.findIndex(({ identifier }) => identifier.namespace === namespace && identifier.localName === localName);
    const old = list[index] ?? null;
    if (old === attribute) return old;
    if (old === null) list.push(attribute);
    else {
      list[index] = attribute;
      old.owner = null;
    }
    attribute.owner = node;
    const names = [old === null ? null : projectedAttributeName(old), projectedAttributeName(attribute)];
    this.#commitAttributeNode(node, attribute, old?.value ?? null, names, declarationBases);
    return old;
  }

  detachAttribute(attribute: ElementAttribute): void {
    const node = attribute.owner;
    if (node === null) return;
    const list = this.#attributeList(node);
    list.splice(list.indexOf(attribute), 1);
    attribute.owner = null;
    this.#commitAttributeNode(node, attribute, attribute.value, [projectedAttributeName(attribute)]);
  }

  #commitAttributeNode(node: NodeId, attribute: ElementAttribute, oldValue: string | null, names: readonly (string | null)[],
    declarationBases?: ReadonlyMap<string, string>): void {
    const list = this.#attributeList(node);
    const updates = new Map<string, string | null>();
    for (const name of names) {
      if (name === null || updates.has(name)) continue;
      const plain = list.find((entry) => entry.identifier.namespace === null && entry.name === name);
      const standard = plain ?? list.find((entry) => projectedAttributeName(entry) === name);
      updates.set(name, standard?.value ?? null);
    }
    const { namespace, localName } = attribute.identifier;
    this.#commitAttribute(node, attribute.name, oldValue, updates,
      namespace === null ? undefined : { attributeNamespace: namespace, attributeLocalName: localName }, declarationBases);
  }

  #commitAttribute(node: NodeId, name: string, oldValue: string | null, updates: Iterable<readonly [string, string | null]>,
    namespace?: { readonly attributeNamespace: string; readonly attributeLocalName: string },
    declarationBases?: ReadonlyMap<string, string>): void {
    const existing = this.#nodes.get(node);
    if (existing?.kind !== "element") return;
    const previousBaseUrl = this.#documentBaseUrl();
    let attrs: Map<string, string> | undefined;
    let inlineStyleSource = existing.inlineStyleSource;
    let structureChanged = false;
    const changed: string[] = [];
    for (const [key, value] of updates) {
      if ((existing.attrs?.get(key) ?? null) !== value) {
        attrs ??= new Map(existing.attrs ?? []);
        if (value === null) attrs.delete(key);
        else attrs.set(key, value);
        changed.push(key);
        structureChanged ||= COMMON_LAYOUT_ATTRS.has(key) || LAYOUT_ATTRS.get(existing.tag ?? "")?.has(key) === true;
      }
      if (key === "style" && namespace === undefined) {
        inlineStyleSource = value === null ? undefined :
          { baseUrl: previousBaseUrl, ...(declarationBases?.size ? { declarationBases } : {}) };
      }
    }
    const sourceChanged = inlineStyleSource?.baseUrl !== existing.inlineStyleSource?.baseUrl ||
      inlineStyleSource?.declarationBases !== existing.inlineStyleSource?.declarationBases;
    const previousBases = existing.inlineStyleSource?.declarationBases;
    const currentBases = inlineStyleSource?.declarationBases;
    const stableInlineSource = name === "style" && namespace === undefined &&
      (inlineStyleSource?.baseUrl ?? previousBaseUrl) === (existing.inlineStyleSource?.baseUrl ?? previousBaseUrl) &&
      (previousBases?.size ?? 0) === (currentBases?.size ?? 0) &&
      [...previousBases ?? []].every(([property, url]) => currentBases?.get(property) === url);
    if (attrs !== undefined || sourceChanged) {
      const updated: DomNode = { ...existing, ...(attrs === undefined ? {} : { attrs }), inlineStyleSource };
      this.#nodes.set(node, updated);
      if (attrs !== undefined) {
        invalidateResourceElements(this.#dom, updated.tag);
        this.#seedAttrs(node);
      }
      if (structureChanged || sourceChanged) this.#seedStruct(node);
      for (const key of changed) this.#syncExternalSheetsIfAttributeMutation(updated, key, previousBaseUrl);
    }
    this.#emitAtomic("attributes", node, name, oldValue, namespace, changed.length > 0 || sourceChanged,
      namespace === undefined || changed.length !== 0, stableInlineSource);
  }

  #seedNode(node: NodeId): void {
    if (!this.#nodeInputsReady) return;
    this.#pendingStructSeeds.add(node);
    this.#pendingAttrSeeds.add(node);
    if (this.#nodes.get(node)?.tag === "img") {
      this.#db.setInput(ImageState, nodeKey(this.#url, node), this.#imageStates.get(node));
    }
  }

  #seedStruct(node: NodeId): void {
    if (this.#nodeInputsReady) this.#pendingStructSeeds.add(node);
  }

  #seedAttrs(node: NodeId): void {
    if (this.#nodeInputsReady) this.#pendingAttrSeeds.add(node);
  }

  #flushSeeds(): void {
    if (!this.#nodeInputsReady) {
      for (const [id, node] of this.#nodes) {
        const key = nodeKey(this.#url, id);
        this.#db.setInput(NodeStruct, key, structOf(node));
        this.#db.setInput(NodeAttrs, key, node.attrs ?? EMPTY_ATTRS);
        if (node.tag === "img" || this.#imageStates.has(id)) this.#db.setInput(ImageState, key, this.#imageStates.get(id));
      }
      this.#nodeInputsReady = true;
      return;
    }
    if (this.#pendingStructSeeds.size === 0 && this.#pendingAttrSeeds.size === 0) return;
    for (const node of this.#pendingStructSeeds) {
      const updated = this.#nodes.get(node);
      if (updated === undefined) continue;
      this.#db.setInput(NodeStruct, nodeKey(this.#url, node), structOf(updated));
    }
    for (const node of this.#pendingAttrSeeds) {
      const updated = this.#nodes.get(node);
      if (updated === undefined) continue;
      this.#db.setInput(NodeAttrs, nodeKey(this.#url, node), updated.attrs ?? EMPTY_ATTRS);
    }
    this.#pendingStructSeeds.clear();
    this.#pendingAttrSeeds.clear();
  }

  /** Detach `child` from its current parent, emitting the removal record the
   * platform reports for reparenting (remove-then-insert = two records). */
  #detachChild(child: NodeId): void {
    const c = this.#nodes.get(child);
    if (c === undefined || c.parent === null) return;
    const old = this.#nodes.get(c.parent);
    if (old === undefined) return;
    const oldSiblings = old.children;
    const index = oldSiblings.indexOf(child);
    this.#nodes.set(old.id, {
      ...old,
      children: old.children.filter((id) => id !== child),
    });
    invalidateResourceElements(this.#dom);
    this.#didRemoveChild(old.id, child, oldSiblings, index);
  }

  createElement(tag: string, customElementIs?: string, namespaceURI: string | null = HTML_NAMESPACE): NodeId {
    const id = nodeId(this.#nextId);
    this.#nextId += 1;
    const node: DomNode = {
      id,
      kind: "element",
      tag: namespaceURI === HTML_NAMESPACE ? tag.toLowerCase() : tag,
      ...(namespaceURI !== HTML_NAMESPACE ? { namespaceURI } : {}),
      ...(customElementIs !== undefined ? { customElementIs } : {}),
      attrs: new Map(),
      children: [],
      parent: null,
    };
    this.#nodes.set(id, node);
    if (namespaceURI === HTML_NAMESPACE && node.tag === "template") this.#seedNode(this.#attachTemplateContent(node));
    this.#seedNode(id);
    return id;
  }

  #attachTemplateContent(template: DomNode): NodeId {
    const id = nodeId(this.#nextId++);
    this.#nodes.set(id, { id, kind: "element", tag: "#document-fragment", attrs: new Map(), children: template.children, parent: null });
    this.#nodes.set(template.id, { ...template, children: [], templateContent: id });
    for (const childId of template.children) {
      const child = this.#nodes.get(childId);
      if (child !== undefined) this.#nodes.set(childId, { ...child, parent: id });
    }
    return id;
  }

  createTextNode(text: string, cdataSection = false): NodeId {
    return this.#createDetachedNode({ kind: "text", text, ...(cdataSection ? { cdataSection: true } : {}) });
  }

  createComment(text: string, processingInstructionTarget?: string): NodeId {
    return this.#createDetachedNode({ kind: "comment", text,
      ...(processingInstructionTarget === undefined ? {} : { processingInstructionTarget }) });
  }

  createDocumentType(documentType: DocumentTypeData): NodeId {
    return this.#createDetachedNode({ kind: "doctype", documentType });
  }

  createDetachedDocument(xmlDeclaration?: string): NodeId {
    return this.#createDetachedNode({ kind: "document", ...(xmlDeclaration === undefined ? {} : { xmlDeclaration }) });
  }

  #createDetachedNode(properties: Omit<DomNode, "id" | "children" | "parent">): NodeId {
    const id = nodeId(this.#nextId);
    this.#nextId += 1;
    this.#nodes.set(id, { ...properties, id, children: [], parent: null });
    this.#seedNode(id);
    return id;
  }

  /**
   * `attachShadow` (HTML §4.13.6): create a `"#shadow-root"` element node
   * side-attached to the host via `host.shadow` — it never appears in
   * `children`, keeping light-DOM structure queries clean. Its `parent`
   * is the host, so ancestor walks/inheritance cross the boundary.
   * Returns `null` when the host already has a shadow.
   */
  attachShadow(hostId: NodeId, mode: "open" | "closed", slotAssignment: "named" | "manual" = "named"): NodeId | null {
    const host = this.#nodes.get(hostId);
    if (host === undefined || host.kind !== "element" || host.shadow !== undefined) return null;
    if (this.isDocumentAttached(hostId)) {
      this.#snapshotStyle = undefined;
      this.#geometryEpoch += 1;
    }
    const id = nodeId(this.#nextId);
    this.#nextId += 1;
    const shadowRoot: DomNode = {
      id,
      kind: "element",
      tag: "#shadow-root",
      slotAssignment,
      attrs: new Map([["mode", mode]]),
      children: [],
      parent: hostId,
    };
    this.#hasShadowRoot = true;
    delete this.#damage.flow;
    this.#snapshotStyle = undefined;
    this.#nodes.set(id, shadowRoot);
    this.#nodes.set(hostId, { ...host, shadow: id });
    invalidateResourceElements(this.#dom);
    this.#seedNode(id);
    this.#seedStruct(hostId);
    return id;
  }

  assignManualSlot(slot: NodeId, candidates: readonly NodeId[]): readonly NodeId[] {
    const node = this.#nodes.get(slot);
    if (node?.tag !== "slot") return [];
    const list = [...new Set(candidates)];
    const updates = new Map<NodeId, readonly NodeId[]>([[slot, list]]);
    for (const old of node.manuallyAssigned ?? []) {
      if (this.#manualSlotsByNode.get(old) === slot) this.#manualSlotsByNode.delete(old);
    }
    for (const id of list) {
      const other = this.#manualSlotsByNode.get(id);
      if (other !== undefined) {
        const existing = updates.get(other) ?? this.#nodes.get(other)?.manuallyAssigned ?? [];
        updates.set(other, existing.filter((existingId) => existingId !== id));
      }
      this.#manualSlotsByNode.set(id, slot);
    }
    const roots = new Set<NodeId>();
    for (const [id, assigned] of updates) {
      const current = this.#nodes.get(id);
      if (current === undefined || (current.manuallyAssigned?.length ?? 0) === assigned.length &&
        assigned.every((value, index) => current.manuallyAssigned?.[index] === value)) continue;
      this.#nodes.set(id, { ...current, manuallyAssigned: assigned });
      this.#seedStruct(id);
      const root = enclosingShadowRoot(this.#dom, id);
      if (root === undefined || this.#nodes.get(root)?.slotAssignment !== "manual") continue;
      roots.add(root);
      const host = this.#nodes.get(root)?.parent;
      if (host != null && this.isDocumentAttached(host)) {
        this.#damageContent.add(host);
        this.#damagedSubtrees = undefined;
        this.#geometryEpoch += 1;
        this.#snapshotStyle = undefined;
      }
    }
    return [...roots];
  }

  /** The shadow root attached to `hostId`, if any (mode recorded in attrs). */
  shadowRootOf(hostId: NodeId): NodeId | null {
    return this.#nodes.get(hostId)?.shadow ?? null;
  }

  appendChild(parent: NodeId, child: NodeId): void {
    const previousBaseUrl = this.#documentBaseUrl();
    const p = this.#nodes.get(parent);
    const c = this.#nodes.get(child);
    if (p === undefined || c === undefined || parent === child) return;
    const oldParent = c.parent;
    this.#detachChild(child);
    const freshParent = this.#nodes.get(parent);
    if (freshParent === undefined) return;
    this.#nodes.set(parent, {
      ...freshParent,
      children: [...freshParent.children.filter((id) => id !== child), child],
    });
    this.#nodes.set(child, { ...c, parent });
    this.#seedStruct(parent);
    this.#seedStruct(child);
    if (oldParent !== null && oldParent !== parent) this.#seedStruct(oldParent);
    invalidateResourceElements(this.#dom);
    this.#syncExternalSheetsIfSubtreeMutationCanAffectResources(child, previousBaseUrl);
    const newChildren = this.#nodes.get(parent)?.children ?? [];
    this.#didInsertChild(parent, child, newChildren, newChildren.length - 1);
  }

  insertBefore(parent: NodeId, child: NodeId, ref: NodeId | null): void {
    const previousBaseUrl = this.#documentBaseUrl();
    const p = this.#nodes.get(parent);
    const c = this.#nodes.get(child);
    if (p === undefined || c === undefined || parent === child) return;
    const oldParent = c.parent;
    this.#detachChild(child);
    const freshParent = this.#nodes.get(parent);
    if (freshParent === undefined) return;
    const kids = freshParent.children.filter((id) => id !== child);
    const at = ref === null ? kids.length : kids.indexOf(ref);
    const idx = at < 0 ? kids.length : at;
    this.#nodes.set(parent, {
      ...freshParent,
      children: [...kids.slice(0, idx), child, ...kids.slice(idx)],
    });
    this.#nodes.set(child, { ...c, parent });
    this.#seedStruct(parent);
    this.#seedStruct(child);
    if (oldParent !== null && oldParent !== parent) this.#seedStruct(oldParent);
    invalidateResourceElements(this.#dom);
    this.#syncExternalSheetsIfSubtreeMutationCanAffectResources(child, previousBaseUrl);
    this.#didInsertChild(parent, child, this.#nodes.get(parent)?.children ?? [], idx);
  }

  removeChild(parent: NodeId, child: NodeId): void {
    const previousBaseUrl = this.#documentBaseUrl();
    const p = this.#nodes.get(parent);
    const c = this.#nodes.get(child);
    if (p === undefined || c === undefined) return;
    const oldSiblings = p.children;
    const index = oldSiblings.indexOf(child);
    this.#nodes.set(parent, {
      ...p,
      children: p.children.filter((id) => id !== child),
    });
    this.#nodes.set(child, { ...c, parent: null });
    this.#seedStruct(parent);
    this.#seedStruct(child);
    invalidateResourceElements(this.#dom);
    this.#syncExternalSheetsIfSubtreeMutationCanAffectResources(child, previousBaseUrl);
    this.#didRemoveChild(parent, child, oldSiblings, index);
  }

  #didInsertChild(parent: NodeId, child: NodeId, siblings: readonly NodeId[], index: number): void {
    if (this.#rangePointSinks !== undefined) {
      for (const sink of this.#rangePointSinks) sink({ kind: "insert", parent, index });
    }
    this.#emitListEdit(parent, [child], [], siblings, index);
  }

  #didRemoveChild(parent: NodeId, child: NodeId, siblings: readonly NodeId[], index: number): void {
    if (index < 0) return;
    if (this.#rangePointSinks !== undefined) {
      for (const sink of this.#rangePointSinks) sink({ kind: "remove", parent, child, index });
    }
    this.#emitListEdit(parent, [], [child], siblings, index);
  }

  editChildList(parent: NodeId, remove: readonly NodeId[], insert: readonly NodeId[], before: NodeId | null): void {
    if (!this.#nodes.has(parent)) return;
    const added = [...new Set([...insert].reverse())].reverse();
    const incoming = new Set(added);
    for (let current: NodeId | null = parent; current !== null; current = this.#nodes.get(current)?.parent ?? null) {
      if (incoming.has(current)) throw new DOMException("The insertion would create a node cycle", "HierarchyRequestError");
    }
    const donorFragments = new Map<NodeId, NodeId[]>();
    for (const id of added) {
      const old = this.#nodes.get(id)?.parent;
      if (old == null || old === parent || this.#nodes.get(old)?.tag !== "#document-fragment") continue;
      const children = donorFragments.get(old) ?? [];
      children.push(id);
      donorFragments.set(old, children);
    }
    for (const [fragment, children] of donorFragments) this.editChildList(fragment, children, [], null);
    const original = this.#nodes.get(parent)?.children ?? [];
    const removals = new Set(remove);
    const removed = original.filter((id) => removals.has(id));
    if (added.length === 0 && removed.length === 0) return;
    const ref = before === null || !incoming.has(before) ? before
      : original.slice(original.indexOf(before) + 1).find((id) => !incoming.has(id) && !removals.has(id)) ?? null;
    for (const id of added) {
      if (!removals.has(id) && this.#nodes.get(id)?.parent === parent) this.removeChild(parent, id);
    }
    const prior = this.#suppressChildList;
    this.#suppressChildList = parent;
    try {
      for (const id of removed) this.removeChild(parent, id);
      for (const id of added) this.insertBefore(parent, id, ref);
    } finally {
      this.#suppressChildList = prior;
    }
    if (added.length > 0) {
      const siblings = this.#nodes.get(parent)?.children ?? [];
      const index = siblings.indexOf(added[0]!);
      this.#emitMutation({
        kind: "childList", target: parent, addedNodes: added, removedNodes: removed,
        previousSibling: siblings[index - 1] ?? null, nextSibling: siblings[index + added.length] ?? null,
        attributeName: null, oldValue: null,
      });
    } else {
      this.#emitListEdit(parent, [], removed, original, original.indexOf(removed[0]!));
    }
  }

  /** Recompute the external stylesheet input from the current DOM. */
  #syncExternalSheets(loaderOnly = false): boolean {
    const base = this.#documentBaseUrl();
    const sources = new Map<string, ResourceSource>();
    const sheets = loadExternalStylesheets(this.#dom, base, this.#loadExternalSheet, sources, this.#styleOwners);
    if (loaderOnly && !sheets.size && this.#emptySheetBase === base && this.#db.getInput(FineDocumentBase, this.#url) === base) return false;
    this.#emptySheetBase = sheets.size ? undefined : base;
    this.#snapshotStyle = undefined;
    this.#snapshotDocumentRules = undefined;
    this.#geometryEpoch += 1;
    this.#db.setInput(FineDocumentBase, this.#url, base);
    this.#db.setInput(FineExternalSheets, this.#url, sheets);
    this.#db.setInput(FineExternalSheetSources, this.#url, sources);
    return true;
  }

  /** The document's current effective base URL for resolving external resources. */
  #documentBaseUrl(): string {
    const fallback = this.fallbackBaseUrl;
    if (this.#cachedBaseUrl === undefined) {
      this.#cachedBaseUrl = explicitDocumentBaseUrl(this.#dom, fallback);
    }
    return this.#cachedBaseUrl ?? fallback;
  }

  /** Rescan stylesheet resources only for mutations that can change external sheet URLs. */
  #syncExternalSheetsIfAttributeMutation(node: DomNode | undefined, name: string, previousBaseUrl: string): void {
    if (node?.tag === "base" && name === "href") this.#cachedBaseUrl = undefined;
    if (
      this.#documentBaseUrl() !== previousBaseUrl ||
      node?.kind === "element" &&
      node.tag === "link" &&
      (name === "href" || name === "rel" || name === "disabled" || name === "media")
    ) {
      this.#syncExternalSheets();
    }
  }

  /** Rescan when moving/removing a stylesheet link or changing the document base URL. */
  #syncExternalSheetsIfSubtreeMutationCanAffectResources(node: NodeId, previousBaseUrl: string): void {
    if (subtreeContainsTag(this.#dom, node, "base")) this.#cachedBaseUrl = undefined;
    if (this.#documentBaseUrl() !== previousBaseUrl || subtreeContainsTag(this.#dom, node, "link")) {
      this.#styleOwners = undefined;
      this.#syncExternalSheets();
    }
  }
}

/** Load the external stylesheets currently referenced by the parsed document. */
function loadExternalStylesheets(
  dom: DomTree,
  baseUrl: string,
  loadExternal: SheetLoader | undefined,
  sources: Map<string, ResourceSource>,
  owners?: readonly NodeId[],
): ReadonlyMap<string, Uint8Array> {
  if (loadExternal === undefined) {
    return EMPTY_EXTERNAL_SHEETS;
  }
  const sheets = new Map<string, Uint8Array>();
  const visit = (id: NodeId): void => {
    const node = dom.nodes.get(id);
    if (node === undefined) {
      return;
    }
    if (!isActiveStylesheetLink(node)) {
      if (!owners) for (const child of node.children) visit(child);
      return;
    }
    const href = node.attrs?.get("href");
    if (href !== undefined && href.length > 0 && !isDataUrl(href)) {
      const abs = resolveUrl(href, baseUrl);
      if (abs !== null) {
        const bytes = loadExternal(abs);
        if (bytes !== undefined) {
          sheets.set(abs, bytes);
          const source = loadExternal.source?.(abs);
          if (source !== undefined) sources.set(abs, source);
        }
      }
    }
    if (!owners) for (const child of node.children) visit(child);
  };
  if (owners) for (const id of owners) visit(id);
  else visit(dom.root);
  return sheets.size === 0 ? EMPTY_EXTERNAL_SHEETS : sheets;
}

function subtreeContainsTag(dom: DomTree, id: NodeId, tag: string): boolean {
  const node = dom.nodes.get(id);
  if (node === undefined) return false;
  if (node.kind === "element" && node.tag === tag) return true;
  if (node.children.length === 0) return false;
  for (const child of node.children) {
    if (subtreeContainsTag(dom, child, tag)) return true;
  }
  return false;
}

/** URL schemes are ASCII case-insensitive. */
function isDataUrl(href: string): boolean {
  return href.slice(0, 5).toLowerCase() === "data:";
}
