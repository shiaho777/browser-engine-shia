/**
 * script.ts — the scripting bridge (M3.2: real JavaScript drives the DOM).
 *
 * This closes the interactive loop: REAL JavaScript, executed by V8 (Node's
 * built-in `vm`, the same engine-reuse seam the guest runtime uses — design.md
 * §11, "reuse V8"), mutates the document, and those mutations drive the
 * fine-grained incremental session ({@link FineSession}) so the engine
 * re-renders — recomputing only what the edit touched (M4).
 *
 * Scope (honest): this is a MINIMAL, sanctioned `document` surface —
 * `getElementById` / `querySelector` returning element wrappers with
 * `getAttribute` / `setAttribute` / `textContent`. It proves the data flow
 * (script → DOM mutation → incremental re-render) on real V8. Binding the FULL
 * generated DOM surface (`@browser-engine/guest`) to the live session, and
 * hardened guest isolation, are the larger follow-on; this bridge deliberately
 * exposes only the small, safe surface it implements rather than a stubbed-out
 * full API (no silent NotImplemented placeholders leak to the script).
 *
 * The cli is the wiring layer, so it may reuse `node:vm` to host the script and
 * compose it with the session.
 */
import { recordDocumentTime } from "./document-timing.js";
import { IntersectionMargin } from "./intersection-margin.js";
import vm from "node:vm";
import { randomUUID } from "node:crypto";
import { URL as HostURL } from "node:url";
import { TextEditHistory, type TextSelection } from "./text-edit-history.js";
import { LiveRangePoints, type RangePoint } from "./live-range-points.js";

import type { ComputedStyle, DecodedImage, DomNode, DomTree, Fragment, FragmentId, FragmentTarget, KeyframeBlock, KeyframeOffset, KeyframesRule, Matrix, NodeId, Rect, StyleImport } from "@browser-engine/ir";
import { effectiveZoom, segmentGraphemes, inputTypeOf, invertMatrix, isHtmlElement, isSvgForeignObject, mulMatrix, projectRect, pseudoElementNodeId, px, resolveCssUrls } from "@browser-engine/ir";
import { contentLanguageOf, countSiblingElements, directlyAssignedNodes, directlyAssignedSlot, domTreeRootOf, elementsInDomTree, enclosingShadowRoot, firstElementWithId, inputButtonLabelOf, lineHeightInPixels, readCssIdentifier, readCssString, serializeCssString, shadowSlots, splitCssAtTopLevel, usesTreeCounting, type TreeCountingFunction } from "@browser-engine/ir";
import { Canvas2DEngine, Path2DImpl, canvas2dApi, encodeCanvasBitmap } from "./canvas2d.js";
import { createImageBitmapApi } from "./image-bitmap.js";
import { makeImageDataConstructor } from "./image-data.js";
import type { GLContextAttributes } from "@browser-engine/gpu";
import { makeCanvasWebGLSurface, WebGLRenderingContextProto, type CanvasWebGLSurface } from "./webgl.js";
import { LINE_SHORTHAND_NAMES, CSS_PROPERTIES, FONT_SYNTHESIS_COMPONENTS, boxShorthandLonghands, canonicalGridAreas, canonicalGridLine, canonicalTrackList, defineCustomProperty, expandShorthand, isGridLineProperty, isSpecifiedCalc, isSpecifiedLength, isAnimationRangeName, parseCssAnimationTimeline, parseCssTime, parsePropertyValue, resolveTrackList, serializeBoxShorthand, serializeLineShorthand, serializeCssColor, serializeCssAnimationTimeline, serializeFlexFlow, serializeGrid, serializeGridArea, serializeGridPlacement, serializeGridTemplate, serializeListStyle, serializeTextDecoration, serializeTextWrap, serializeWhiteSpace, shorthandLonghands, toCamelCase } from "@browser-engine/generator";
import type { CssAnimationTimeline } from "@browser-engine/generator";
import { cssUnitValues, type CSSUnitValueLike } from "./css-unit-value.js";
import type { CssColor } from "@browser-engine/generator";
import { CSS, canonicalCssValue, cssValueAccepted, serializeCssCalc, serializeCssLengthPair, serializeOverflowClipMargin } from "./css-supports.js";
import { cachedDecodedImage, decodeDataUrl, imageRequestKey, imageSourceCandidates, isResourceImageElement, isSvgImageElement, svgImageHref, selectImageSources, warmDecodeImageBytes, withImageDensity, type LoadedImage, type ImageLoadFailure, type DeferredImageRequest } from "./images.js";
import { createFontFaceSet } from "./font-face-api.js";
import { importSupports, parseCssText, parseKeyframeBlock, parseKeyframeSelectors, parseStyleImport, serializeDeclaration, serializeKeyframeSelectors, serializeMediaQueryList, serializePropertyRegistration, serializeStyleImport, splitCssRules, type MediaEnvironment } from "@browser-engine/css-parser";
import type { PropertyRegistration } from "@browser-engine/ir";
import type { CssPropertyDef } from "@browser-engine/generator";
import { getBoundingClientRect as boundingRect, indexForTree, isReplacedElement, svgLength, svgTransform, svgViewBox, svgViewport, walkFragmentPositions } from "@browser-engine/layout";
import { DOMPoint, DOMPointReadOnly, geometryTags, svgShapePath } from "./svg-metrics.js";
import { measureSvg, svgPathMetrics } from "@browser-engine/backend";
import { prepareSvgTextFonts, serializeSvgImage, svgComputedAttributes, svgGeometryViewport, svgImageUsedSize } from "./svg-style.js";
import { resolveLengthPercentage, svgGeometryProperties } from "@browser-engine/ir";
import { fragmentTransform, hitTestPaintNodes, hitTestTextCaret, resolveCssTransformMatrix, scrollableOverflowBounds } from "@browser-engine/paint";
import { clampScrollOffset, installWindowScrollOffsets, scrollIntoViewDelta, scrollsTowardLeft, scrollsTowardTop, viewportScrollRange, type ScrollAlignment, type ScrollBehavior, type ScrollIntoViewRequest } from "./window-viewport.js";
import { installWindowNamedProperties } from "./window-named-properties.js";
import { installWindowCurrentEvent, replaceCurrentEvent, reportDocumentException } from "./window-events.js";
import { bindDocumentFunctionPrototype, documentExecuting, documentForCallback, runInDocument } from "./document-execution.js";
import { mutedScriptErrors, withMutedScriptErrors } from "./promise-events.js";
import { timelineBoundary, timelineLength, type TimelineGeometry } from "./scroll-animation-geometry.js";
import { namedScrollTimelines, type NamedTimelineBinding } from "./named-scroll-timelines.js";
import type { NavigationDocument } from "./event-loop.js";
import { collectRenderedText } from "./rendered-text.js";
import { resolveUrl } from "./loader.js";
import { customAnimationProperty, computeCustomAnimationValue, computedCustomRegistration, computedCustomValue,
  composeCustomValue, interpolateCustomValue, sampledCustomValues } from "@browser-engine/cascade";
import { selectorListMatcher, parseEasing, physicalCssPropertyName, sampleComputedStyle, sampledRootFontSize, sampleEasing, interpolateValue, composeAnimationValue, isValidCustomElementName, computeAnimationValue, computedCustomProperty, computedPseudoStyle, keyframeAnimations, overridesAnimation, referencesStyleColor, resolveKeyframeVariables, timelineTreeScope } from "@browser-engine/cascade";
import {
  computeValidity,
  controlChecked as domChecked,
  controlDisabled as domDisabled,
  controlSelected as domSelected,
  controlValueOf,
  inputType,
  isListedFormControl,
  ownerFormOf,
  radioGroupPeers,
  selectOptions,
  valueAsNumber,
  willValidate as domWillValidate,
} from "@browser-engine/cascade";
import type { Easing, ValidityFlags } from "@browser-engine/cascade";
import {
  coerceGuestString,
  defaultsToPassive,
  withPassiveListener,
  CustomEvent as CustomEvent,
  DOMException,
  ErrorEvent,
  Event as Event,
  EventTarget as CanvasEventTarget,
  UIEvent as UIEvent,
  MouseEvent as MouseEvent,
  PointerEvent as PointerEvent,
  Touch as GuestTouch,
  TouchEvent as GuestTouchEvent,
  TouchList as GuestTouchList,
  type TouchInit,
  type TouchEventInit,
  KeyboardEvent as KeyboardEvent,
  FocusEvent as FocusEvent,
  InputEvent as InputEvent,
  ClipboardEvent,
  DataTransfer,
  DataTransferItem,
  DataTransferItemList,
  clipboardTransfer,
  WheelEvent as WheelEvent,
  CompositionEvent as CompositionEvent,
  MessageEvent as MessageEvent,
  CloseEvent as CloseEvent,
  PromiseRejectionEvent,
  ToggleEvent,
  AnimationEvent,
  TransitionEvent,
  makeWebSocketApi,
  CookieJar,
  makeBlobClass,
  WrapperCache,
  type WsTransport,
  type WebSocketApi,
} from "@browser-engine/guest";

import { parseHtml, parseHtmlText, serializeDocumentType } from "@browser-engine/html-parser";
import { createBlankFrame, type BlankFrame } from "./blank-frame.js";
import { createMatchMedia } from "./match-media.js";
import { classMutation, FineSession, type DomMutation } from "./fine.js";
import { classPredicate, RankedClasses, scanElements } from "./ranked-classes.js";
import { CSSTransition, CssTransitions } from "./css-transitions.js";
import { decodeCssDataUrl, EMPTY_STYLE_IMPORTS, stylesheetImportUrl, type LinkedStylesheet } from "./stylesheets.js";
import { DocumentInput } from "./document-input.js";
import { createAttributeApi } from "./attribute-api.js";
import {
  asciiLowercase, normalizeNamespace, parsedAttributeName, qualifiedAttributeName, validateAttributeName,
} from "./dom-attributes.js";
import { HTML_NAMESPACE, SVG_NAMESPACE } from "@browser-engine/ir";
import { MediaEngine, mediaDescriptors, nodeMediaClock, type MediaClock } from "./media.js";
import { NodeFilter, TreeWalker } from "./tree-walker.js";
import { boundingRangeRect, DOMRect, DOMRectReadOnly, rangeRectList } from "./range-rects.js";
import { parseNavigationXmlTree } from "./xml-document.js";
import { serializeXml } from "./xml-serialization.js";

interface ResizeMeasurement {
  readonly rect: readonly [number, number, number, number];
  readonly content: readonly [number, number];
  readonly border: readonly [number, number];
  readonly device: readonly [number, number];
}

type ResizeGeometryReader = (id: NodeId) => { measurement: ResizeMeasurement; depth: number };

interface NodeCloneSource {
  readonly session: FineSession;
  prefix(id: NodeId): string | undefined;
  template(id: NodeId): NodeId | undefined;
  inert(id: NodeId): boolean;
  computedStyle(element: object, pseudoElement?: unknown): object;
  resizeGeometry(): ResizeGeometryReader;
  watchResizeGeometry(listener: () => void): () => void;
}

const nodeCloneSources = new WeakMap<object, { readonly source: NodeCloneSource; readonly id: NodeId }>();
const documentViews = new WeakMap<object, (() => object | null) | null>();
const documentTimelines = new WeakMap<object, object>();

function CSSMediaRule() {}
function CSSStyleRule() {}

const CSS_RULE_CREATION = Symbol();
interface CSSRuleData {
  readonly cssText: string;
  readonly type: number;
  readonly parentStyleSheet: object | null;
  readonly parentRule: object | null;
}

class CSSRule {
  readonly #data: CSSRuleData;
  constructor(creation: symbol, data: CSSRuleData) {
    if (creation !== CSS_RULE_CREATION) throw new TypeError("Illegal constructor");
    this.#data = data;
  }
  get cssText(): string { return this.#data.cssText; }
  get type(): number { return this.#data.type; }
  get parentStyleSheet(): object | null { return this.#data.parentStyleSheet; }
  get parentRule(): object | null { return this.#data.parentRule; }
}

interface CSSImportRuleData extends CSSRuleData {
  readonly href: string;
  readonly layerName: string | null;
  readonly supportsText: string | null;
  readonly media: MediaList;
  readonly styleSheet: object | null;
}

class CSSImportRule extends CSSRule {
  readonly #data: CSSImportRuleData;
  constructor(creation: symbol, data: CSSImportRuleData) {
    super(creation, data);
    this.#data = data;
  }
  get href(): string { return this.#data.href; }
  get layerName(): string | null { return this.#data.layerName; }
  get supportsText(): string | null { return this.#data.supportsText; }
  get media(): MediaList { return this.#data.media; }
  set media(value: string) { this.#data.media.mediaText = value; }
  get styleSheet(): object | null { return this.#data.styleSheet; }
}

class CSSPropertyRule extends CSSRule {
  readonly #definition: PropertyRegistration;
  constructor(creation: symbol, data: CSSRuleData, definition: PropertyRegistration) {
    super(creation, data);
    this.#definition = definition;
  }
  get name(): string { return this.#definition.name; }
  get syntax(): string { return this.#definition.syntax; }
  get inherits(): boolean { return this.#definition.inherits; }
  get initialValue(): string | null { return this.#definition.initialValue ?? null; }
}

interface CSSKeyframeRuleData extends CSSRuleData {
  readonly keyText: () => string;
  readonly setKeyText: (value: string) => void;
  readonly style: object;
}

class CSSKeyframeRule extends CSSRule {
  readonly #data: CSSKeyframeRuleData;
  constructor(creation: symbol, data: CSSKeyframeRuleData) {
    super(creation, data);
    this.#data = data;
  }
  get keyText(): string { return this.#data.keyText(); }
  set keyText(value: string) { this.#data.setKeyText(cssomString(value)); }
  get style(): object { return this.#data.style; }
  set style(value: unknown) { (this.#data.style as { cssText: unknown }).cssText = value; }
}

interface CSSKeyframeRuleList {
  readonly length: number;
  item(index: number): CSSKeyframeRule | null;
  [Symbol.iterator](): IterableIterator<CSSKeyframeRule>;
}

interface CSSKeyframesRuleData extends CSSRuleData {
  readonly name: () => string;
  readonly setName: (value: string) => void;
  readonly cssRules: CSSKeyframeRuleList;
  readonly appendRule: (value: string) => void;
  readonly deleteRule: (value: string) => void;
  readonly findRule: (value: string) => CSSKeyframeRule | null;
}

class CSSKeyframesRule extends CSSRule {
  readonly #data: CSSKeyframesRuleData;
  constructor(creation: symbol, data: CSSKeyframesRuleData) {
    super(creation, data);
    this.#data = data;
  }
  get name(): string { return this.#data.name(); }
  set name(value: string) { this.#data.setName(cssomString(value)); }
  get cssRules(): CSSKeyframeRuleList { return this.#data.cssRules; }
  get length(): number { return this.cssRules.length; }
  appendRule(value: string): void { this.#data.appendRule(cssomString(value)); }
  deleteRule(value: string): void { this.#data.deleteRule(cssomString(value)); }
  findRule(value: string): CSSKeyframeRule | null { return this.#data.findRule(cssomString(value)); }
}

function propertyRuleDefinition(cssText: string): PropertyRegistration | null | undefined {
  if (!/^@property\b/i.test(cssText)) return undefined;
  return parseCssText(cssText).propertyRegistrations?.[0] ?? null;
}

function keyframesRuleDefinition(cssText: string): KeyframesRule | null | undefined {
  if (!/^@(?:-webkit-)?keyframes\b/i.test(cssText)) return undefined;
  return parseCssText(cssText).keyframes?.[0] ?? null;
}

for (const [name, value] of Object.entries({
  STYLE_RULE: 1, CHARSET_RULE: 2, IMPORT_RULE: 3, MEDIA_RULE: 4, FONT_FACE_RULE: 5, PAGE_RULE: 6,
  KEYFRAMES_RULE: 7, KEYFRAME_RULE: 8, WEBKIT_KEYFRAMES_RULE: 7, WEBKIT_KEYFRAME_RULE: 8,
  MARGIN_RULE: 9, NAMESPACE_RULE: 10,
})) {
  Object.defineProperty(CSSRule, name, { value, enumerable: true });
  Object.defineProperty(CSSRule.prototype, name, { value, enumerable: true });
}

class MediaList {
  readonly #read: () => string;
  readonly #write: (value: string) => void;
  constructor(read: () => string, write: (value: string) => void) {
    this.#read = read;
    this.#write = write;
  }
  get mediaText(): string {
    return this.#read();
  }
  set mediaText(value: string) {
    this.#write(coerceGuestString(value));
  }
  get length(): number {
    return this.#queries().length;
  }
  item(index: number): string | null {
    return this.#queries()[Number(index) >>> 0] ?? null;
  }
  appendMedium(value: string): void {
    const medium = serializeMediaQueryList(coerceGuestString(value));
    if (splitCssAtTopLevel(medium, ",").length !== 1) return;
    const queries = this.#queries();
    if (!queries.includes(medium)) this.#write([...queries, medium].join(", "));
  }
  deleteMedium(value: string): void {
    const medium = serializeMediaQueryList(coerceGuestString(value));
    const queries = this.#queries();
    if (splitCssAtTopLevel(medium, ",").length !== 1) return;
    if (!queries.includes(medium)) throw new DOMException("Media query was not found", "NotFoundError");
    this.#write(queries.filter(query => query !== medium).join(", "));
  }
  toString(): string {
    return this.mediaText;
  }
  #queries(): string[] {
    const text = this.#read();
    return text === "" ? [] : splitCssAtTopLevel(text, ",").map(query => query.trim());
  }
}

/** `@media <prelude> {` → serialized prelude, or null when the rule is not `@media`. */
function mediaRulePrelude(cssText: string): string | null {
  const trimmed = cssText.trim();
  const header = /^@media\b/i.exec(trimmed);
  if (header === null) return null;
  let depth = 0;
  for (let i = header[0].length; i < trimmed.length; i += 1) {
    const ch = trimmed[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "(") depth += 1;
    else if (ch === ")") depth -= 1;
    else if (ch === "{" && depth <= 0) {
      return serializeMediaQueryList(trimmed.slice(header[0].length, i));
    }
  }
  return "not all";
}

function cssRuleObject(cssText: string): object {
  const trimmed = cssText.trim();
  const prelude = mediaRulePrelude(trimmed);
  if (prelude !== null) {
    const open = trimmed.indexOf("{");
    const close = trimmed.lastIndexOf("}");
    const body = open >= 0 && close > open ? trimmed.slice(open + 1, close) : "";
    return {
      cssText: trimmed,
      type: 4,
      conditionText: prelude,
      media: { mediaText: prelude },
      cssRules: splitCssBlocks(body).map(cssRuleObject),
      constructor: CSSMediaRule,
    };
  }
  const style = /^([^{]+)\{([^}]*)\}$/.exec(trimmed);
  if (style !== null) {
    return {
      cssText: trimmed,
      selectorText: (style[1] ?? "").trim(),
      style: declarationStyle(style[2] ?? ""),
      constructor: CSSStyleRule,
    };
  }
  return { cssText: trimmed };
}

function splitCssBlocks(text: string): string[] {
  const rules: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        const rule = text.slice(start, i + 1).trim();
        if (rule !== "") rules.push(rule);
        let j = i + 1;
        while (j < text.length && /\s/.test(text[j] ?? "")) j += 1;
        start = j;
        i = j - 1;
      }
    }
  }
  return rules;
}

function declarationStyle(body: string): Record<string, string> {
  const style: Record<string, string> = {};
  for (const part of body.split(";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const name = part.slice(0, colon).trim();
    const value = part.slice(colon + 1).trim();
    if (name === "") continue;
    style[name] = value;
    style[name.replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase())] = value;
  }
  return style;
}

/** CSS property metadata for CSSOM serialization: css-name → { field, tsType }. */
const CSS_NAME_TO_META = new Map(CSS_PROPERTIES.map((p) => [p.name, { field: p.field, tsType: p.tsType }]));
/** CSSOM property aliases accepted on CSSStyleDeclaration objects. */
const CSSOM_PROPERTY_ALIAS_TO_NAME = new Map<string, string>([
  ...CSS_PROPERTIES.flatMap((p): [string, string][] => [[p.name, p.name], [p.field, p.name]]),
  ...LINE_SHORTHAND_NAMES.flatMap((name): [string, string][] => [[name, name], [toCamelCase(name), name]]),
  ...["animation-range", "scroll-timeline", "view-timeline", "size", "min-size", "max-size"].flatMap((name): [string, string][] => [[name, name], [toCamelCase(name), name]]),
  ["overscroll-behavior", "overscroll-behavior"],
  ["overscrollBehavior", "overscroll-behavior"],
  ["cssFloat", "float"],
  ["grid-gap", "gap"],
  ["gridGap", "gap"],
  ["grid-row-gap", "row-gap"],
  ["gridRowGap", "row-gap"],
  ["grid-column-gap", "column-gap"],
  ["gridColumnGap", "column-gap"],
  ["-webkit-box-decoration-break", "box-decoration-break"],
  ["webkitBoxDecorationBreak", "box-decoration-break"],
  ["WebkitBoxDecorationBreak", "box-decoration-break"],
]);

const DOCUMENT_POSITION_DISCONNECTED = 0x01;
const DOCUMENT_POSITION_PRECEDING = 0x02;
const DOCUMENT_POSITION_FOLLOWING = 0x04;
const DOCUMENT_POSITION_CONTAINS = 0x08;
const DOCUMENT_POSITION_CONTAINED_BY = 0x10;
const DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC = 0x20;
const plainHtmlTags = new Set(["article", "aside", "b", "blockquote", "code", "div", "em", "footer", "h1", "h2",
  "h3", "h4", "h5", "h6", "header", "i", "main", "nav", "p", "section", "small", "span", "strong"]);
const URL_SOURCE_ELEMENTS = new Set(["audio", "embed", "frame", "iframe", "img", "input", "script", "source", "track", "video"]);

const SCROLL_KEYS = new Map<string, readonly [axis: "x" | "y", direction: -1 | 1, unit: "line" | "page" | "end"]>([
  ["ArrowLeft", ["x", -1, "line"]], ["ArrowRight", ["x", 1, "line"]],
  ["ArrowUp", ["y", -1, "line"]], ["ArrowDown", ["y", 1, "line"]],
  ["PageUp", ["y", -1, "page"]], ["PageDown", ["y", 1, "page"]],
  ["Home", ["y", -1, "end"]], ["End", ["y", 1, "end"]],
]);

const NODE_DOCUMENT_POSITION_CONSTANTS = Object.freeze({
  DOCUMENT_POSITION_DISCONNECTED,
  DOCUMENT_POSITION_PRECEDING,
  DOCUMENT_POSITION_FOLLOWING,
  DOCUMENT_POSITION_CONTAINS,
  DOCUMENT_POSITION_CONTAINED_BY,
  DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC,
});
const NODE_TYPE_CONSTANTS = Object.freeze({
  ELEMENT_NODE: 1, ATTRIBUTE_NODE: 2, TEXT_NODE: 3, CDATA_SECTION_NODE: 4,
  ENTITY_REFERENCE_NODE: 5, ENTITY_NODE: 6, PROCESSING_INSTRUCTION_NODE: 7, COMMENT_NODE: 8,
  DOCUMENT_NODE: 9, DOCUMENT_TYPE_NODE: 10, DOCUMENT_FRAGMENT_NODE: 11, NOTATION_NODE: 12,
});

/**
 * Resolve a Web-Animations keyframe property KEY — accepted as either a CSS
 * name (`"background-color"`) or the camelCase IDL form (`"backgroundColor"`) —
 * to its data-table row. Returns `undefined` for a property the engine does not
 * know (the caller rejects it loudly rather than animating a phantom property).
 */
const PROP_BY_KEY: ReadonlyMap<string, CssPropertyDef> = (() => {
  const m = new Map<string, CssPropertyDef>();
  for (const p of CSS_PROPERTIES) {
    m.set(p.name, p);
    m.set(p.field, p);
  }
  return m;
})();

/** One animated property's resolved keyframe track: parsed computed values by offset. */
interface PropTrack {
  readonly def: CssPropertyDef;
  readonly kfs: { readonly offset: number; readonly value: unknown; readonly easing: Easing; readonly composite: KeyframeComposite }[];
  readonly implicitEasing: Easing;
}

type KeyframeComposite = "auto" | "replace" | "add" | "accumulate";
interface EffectFrameValue {
  readonly specified: string;
  readonly value: unknown;
}
interface EffectFrame {
  readonly offset: number | null;
  readonly computedOffset: number;
  readonly easing: Easing;
  readonly easingText: string;
  readonly composite: KeyframeComposite;
  readonly values: Map<CssPropertyDef, EffectFrameValue>;
}

/** A fully-parsed animation effect (timing + per-property tracks). Pure data. */
interface AnimationEffect {
  readonly tracks: PropTrack[];
  readonly keyframes: readonly EffectFrame[];
  readonly cssKeyframes: boolean;
  readonly implicitKeyframeEasing: string;
  readonly treeCounting: boolean;
  readonly durationMs: number;
  readonly autoDuration: boolean;
  readonly delayMs: number;
  readonly easing: Easing;
  readonly timingEasingText: string;
  readonly fill: "auto" | "none" | "forwards" | "backwards" | "both";
  readonly composite: Exclude<KeyframeComposite, "auto">;
  readonly iterations: number;
  readonly direction: "normal" | "reverse" | "alternate" | "alternate-reverse";
}

const linearEasing = parseEasing("linear");
const defaultCssEasing = parseEasing("ease");

function easingText(easing: Easing, source?: string): string {
  const keyword = source?.trim().toLowerCase();
  if (keyword === "ease" || keyword === "ease-in" || keyword === "ease-out" || keyword === "ease-in-out") return keyword;
  if (easing.kind === "linear") return "linear";
  if (easing.kind === "steps") {
    const position = easing.position === "end" || easing.position === "jump-end" ? "" :
      easing.position === "jump-start" ? ", start" : `, ${easing.position}`;
    return `steps(${easing.count}${position})`;
  }
  return `cubic-bezier(${easing.x1}, ${easing.y1}, ${easing.x2}, ${easing.y2})`;
}

const implicitOffset = Symbol("implicit keyframe offset");

/** A raw keyframe object from guest script: property keys + optional `offset`. */
type RawKeyframe = Record<string, unknown> & { [implicitOffset]?: number };

function keyframeList(input: unknown): readonly RawKeyframe[] {
  if (input === null || input === undefined) return [];
  if (Array.isArray(input)) return input as RawKeyframe[];
  if (typeof input !== "object") return [];
  const values = input as Record<string, unknown>;
  const offsets = new Map<number, RawKeyframe>();
  for (const property of Object.keys(values)) {
    if (property === "offset" || property === "easing" || property === "composite") continue;
    const sequence = Array.isArray(values[property]) ? values[property] as unknown[] : [values[property]];
    for (let index = 0; index < sequence.length; index += 1) {
      const offset = sequence.length === 1 ? 1 : index / (sequence.length - 1);
      const frame = offsets.get(offset) ?? { [implicitOffset]: offset };
      frame[property] = sequence[index];
      offsets.set(offset, frame);
    }
  }
  const frames = [...offsets.values()];
  frames.sort((left, right) => left[implicitOffset]! - right[implicitOffset]!);
  for (const [index, frame] of frames.entries()) {
    for (const name of ["easing", "composite"] as const) {
      const value = values[name];
      if (Array.isArray(value)) {
        if (value.length > 0) frame[name] = value[index % value.length];
      } else if (value !== undefined) frame[name] = value;
    }
    const supplied = values["offset"];
    if (Array.isArray(supplied) && index < supplied.length) frame["offset"] = supplied[index];
    else if (typeof supplied === "number" && frames.length === 1) frame["offset"] = supplied;
  }
  return frames;
}

/**
 * Distribute keyframe offsets per web-animations-1 §3.8.2: an explicit `offset`
 * is honored; a missing first/last defaults to 0/1; runs of missing middle
 * offsets are spaced evenly between their known neighbors.
 */
function distributeOffsets(frames: readonly RawKeyframe[]): number[] {
  const n = frames.length;
  const offsets: (number | null)[] = frames.map((f) => {
    const o = f["offset"];
    return typeof o === "number" ? o : f[implicitOffset] ?? null;
  });
  if (n > 0 && offsets[n - 1] === null) offsets[n - 1] = 1;
  if (n > 1 && offsets[0] === null) offsets[0] = 0;
  let i = 0;
  while (i < n) {
    if (offsets[i] === null) {
      let j = i;
      while (j < n && offsets[j] === null) j++;
      const lo = offsets[i - 1] ?? 0;
      const hi = offsets[j] ?? 1;
      const span = j - (i - 1);
      for (let k = i; k < j; k++) offsets[k] = lo + ((hi - lo) * (k - (i - 1))) / span;
      i = j;
    } else i++;
  }
  return offsets.map((o) => o ?? 0);
}

/**
 * Parse guest `keyframes` + `options` into a typed {@link AnimationEffect},
 * reusing the GENERATED per-property parser for each keyframe value and the
 * cascade's {@link parseEasing}. Unknown properties / unparseable values throw
 * (no silent skip — an animation that can't be honored is an error, not a no-op).
 */
function buildEffect(keyframes: readonly RawKeyframe[], options: unknown, frameEasing?: Easing, frameEasingSource?: string): AnimationEffect {
  const offsets = distributeOffsets(keyframes);
  const cssKeyframes = frameEasing !== undefined;
  const implicitKeyframeEasing = easingText(frameEasing ?? linearEasing, frameEasingSource);
  const frames: EffectFrame[] = [];
  const customTracks = new Map<string, CssPropertyDef>();
  const groupedFrames = new Map<string, EffectFrame>();
  const explicitEmptyFrames = new Set<EffectFrame>();
  const frameOwners = new Map<number, Map<CssPropertyDef, EffectFrame>>();
  keyframes.forEach((frame, idx) => {
    const offset = offsets[idx] ?? 0;
    let easing = frameEasing ?? linearEasing;
    let source = frameEasingSource;
    if (typeof frame["easing"] === "string") {
      try { easing = parseEasing(frame["easing"]); source = frame["easing"]; }
      catch (error) { if (frameEasing === undefined) throw error; }
    }
    const composite: KeyframeComposite = frame["composite"] === "replace" || frame["composite"] === "add" ||
      frame["composite"] === "accumulate" ? frame["composite"] : "auto";
    const text = easingText(easing, source);
    const group = `${offset}/${text}/${composite}`;
    let normalized = cssKeyframes ? groupedFrames.get(group) : undefined;
    if (normalized === undefined) {
      normalized = { offset: typeof frame["offset"] === "number" ? frame["offset"] : null,
        computedOffset: offset, easing, easingText: text, composite, values: new Map() };
      if (cssKeyframes) groupedFrames.set(group, normalized);
      frames.push(normalized);
    }
    const owners = frameOwners.get(offset) ?? new Map<CssPropertyDef, EffectFrame>();
    if (cssKeyframes) frameOwners.set(offset, owners);
    let propertyCount = 0;
    for (const key of Object.keys(frame)) {
      if (key === "offset" || key === "easing" || key === "composite") continue;
      const raw = String(frame[key]);
      const property = PROP_BY_KEY.get(key)?.name ?? cssomPropertyName(key);
      for (const { property: longhand, value: specified } of expandShorthand(property, raw) ?? [{ property, value: raw }]) {
        const custom = longhand.startsWith("--") && longhand.length > 2;
        let def = PROP_BY_KEY.get(longhand);
        if (custom) {
          def = customTracks.get(longhand) ?? customAnimationProperty(longhand);
          customTracks.set(longhand, def);
        }
        if (def === undefined) {
          if (cssKeyframes) continue;
          throw new Error(`cannot animate unknown property: ${key}`);
        }
        if (def.animationType === "none") continue;
        const keyword = ["initial", "inherit", "unset"].includes(specified.trim().toLowerCase()) ? specified.trim().toLowerCase() : null;
        const parsed = custom ? { ok: true as const, value: specified } : parsePropertyValue(def.name, specified);
        if (!parsed.ok && keyword === null) {
          if (cssKeyframes) continue;
          throw new Error(`unparseable keyframe value for ${key}: ${raw}`);
        }
        const value = keyword ?? (parsed.ok ? parsed.value : undefined);
        const previous = owners.get(def);
        if (previous !== undefined && previous !== normalized) previous.values.delete(def);
        normalized.values.set(def, { specified, value });
        if (cssKeyframes) owners.set(def, normalized);
        propertyCount++;
      }
    }
    if (cssKeyframes && propertyCount === 0) explicitEmptyFrames.add(normalized);
  });
  const normalizedFrames = frames.filter(frame => !cssKeyframes || frame.values.size > 0 || explicitEmptyFrames.has(frame));
  normalizedFrames.sort((a, b) => a.computedOffset - b.computedOffset);
  const trackMap = new Map<CssPropertyDef, PropTrack>();
  for (const frame of normalizedFrames) {
    for (const [def, { value }] of frame.values) {
      let track = trackMap.get(def);
      if (track === undefined) {
        track = { def, kfs: [], implicitEasing: frameEasing ?? linearEasing };
        trackMap.set(def, track);
      }
      track.kfs.push({ offset: frame.computedOffset, value, easing: frame.easing, composite: frame.composite });
    }
  }

  const opt = typeof options === "number" ? { duration: options } : (options as Record<string, unknown> | undefined) ?? {};
  const durationMs = Math.max(0, Number(opt["duration"]) || 0);
  const delayMs = Number(opt["delay"]) || 0;
  const timingEasingSource = typeof opt["easing"] === "string" ? opt["easing"] : "linear";
  const easing = parseEasing(timingEasingSource);
  const fillRaw = typeof opt["fill"] === "string" ? opt["fill"] : "auto";
  const fill = (["auto", "none", "forwards", "backwards", "both"].includes(fillRaw) ? fillRaw : "auto") as
    | "auto"
    | "none"
    | "forwards"
    | "backwards"
    | "both";
  const iterationsValue = Number(opt["iterations"] ?? 1);
  const iterations = Number.isNaN(iterationsValue) || iterationsValue < 0 ? 1 : iterationsValue;
  const direction = opt["direction"] === "reverse" || opt["direction"] === "alternate" || opt["direction"] === "alternate-reverse"
    ? opt["direction"] : "normal";
  const composite = opt["composite"] === "add" || opt["composite"] === "accumulate" ? opt["composite"] : "replace";
  const tracks = [...trackMap.values()];
  const treeCounting = tracks.some(track => track.kfs.some(({ value }) => isSpecifiedCalc(value) && usesTreeCounting(value.ast)));
  return { tracks, keyframes: normalizedFrames, cssKeyframes, implicitKeyframeEasing, treeCounting, durationMs, autoDuration: opt["duration"] === undefined || opt["duration"] === "auto" || opt["autoDuration"] === true,
    delayMs, easing, timingEasingText: easingText(easing, timingEasingSource), fill, iterations, direction, composite };
}

/** Sample one property track at fraction `f ∈ [0,1]` (interpolating its segment). */
function sampleTrack(
  track: PropTrack, fraction: number, underlying: unknown, compute: (value: unknown) => unknown,
  composite: AnimationEffect["composite"], fontSize: number, customBase?: ComputedStyle,
): unknown {
  const first = track.kfs[0]!;
  const last = track.kfs.at(-1)!;
  let next = track.kfs.findIndex(frame => frame.offset > fraction);
  if (fraction < 0 && first.offset === 0) next = track.kfs.length > 1 ? 1 : -1;
  if ((fraction > 1 || fraction === 1 && track.def.tsType === "LengthPercentagePairOrAuto") && last.offset === 1) next = track.kfs.length - 1;
  const from = next === 0 ? undefined : next === -1 ? last : track.kfs[next - 1];
  const to = next === -1 ? undefined : track.kfs[next];
  const start = from?.offset ?? 0;
  const end = to?.offset ?? 1;
  const definition = customBase && computedCustomRegistration(customBase, track.def.name)?.definition;
  const valueAt = (frame: PropTrack["kfs"][number] | undefined): unknown => {
    if (frame === undefined) return underlying;
    const value = compute(frame.value);
    const operation = frame.composite === "auto" ? composite : frame.composite;
    if (operation === "replace") return value;
    if (customBase) return composeCustomValue(definition, underlying as string | null, value as string | null, operation);
    return composeAnimationValue(track.def, underlying, value, operation, fontSize);
  };
  if (start === end) return valueAt(from ?? to ?? first);
  const progress = (fraction - start) / (end - start);
  const easing = from?.easing ?? track.implicitEasing;
  const eased = easing.kind === "linear" ? progress : sampleEasing(easing, progress);
  if (customBase) return interpolateCustomValue(definition, valueAt(from) as string | null, valueAt(to) as string | null, eased);
  return interpolateValue(track.def, valueAt(from), valueAt(to), eased, fontSize);
}

function serializeUnresolvedLength(value: unknown): string {
  if (isSpecifiedLength(value)) return `${value.value}${value.unit}`;
  if (isSpecifiedCalc(value)) return serializeCssCalc(value.ast);
  return "";
}

/**
 * Specified value of `flex` / `flex-flow`, rebuilt from the longhands the
 * shorthand expanded into. `null` means this name is not that shorthand, or
 * its longhands are not all present (the raw declaration, if any, still wins).
 */
/** `flex-grow` / `flex-shrink` accept a unitless `calc()`; fold constants to `calc(n)`. */
function canonicalFlexComponent(property: string, value: string): string | null {
  const text = value.trim();
  // Specified flex-basis keeps `calc()` (the computed value resolves it later).
  // `calc(3px)` must not collapse to `3px` at specified-value time.
  if (property === "flex-basis" && /^calc\(/i.test(text) && text.endsWith(")")) {
    return text.replace(/\s+/g, " ");
  }
  const canon = canonicalCssValue(property, value);
  if (canon !== null) return canon;
  if (property !== "flex-grow" && property !== "flex-shrink") return null;
  if (!/^calc\(/i.test(text) || !text.endsWith(")")) return null;
  const inner = text.slice(5, -1);
  if (/[a-z%]/i.test(inner)) return null;
  const n = evalUnitlessCalc(inner);
  return n === null ? null : `calc(${n})`;
}

/** Evaluate a unitless `calc()` body (`2 + 1`, `-1`). Returns null if it is not pure arithmetic. */
function evalUnitlessCalc(input: string): number | null {
  const compact = input.replace(/\s+/g, "");
  const tokens = compact.match(/\d*\.?\d+|[()+\-*/]/g);
  if (tokens === null || tokens.join("") !== compact) return null;
  let i = 0;
  const parseExpr = (): number | null => {
    let left = parseTerm();
    if (left === null) return null;
    while (tokens[i] === "+" || tokens[i] === "-") {
      const op = tokens[i];
      i += 1;
      const right = parseTerm();
      if (right === null) return null;
      left = op === "+" ? left + right : left - right;
    }
    return left;
  };
  const parseTerm = (): number | null => {
    let left = parseFactor();
    if (left === null) return null;
    while (tokens[i] === "*" || tokens[i] === "/") {
      const op = tokens[i];
      i += 1;
      const right = parseFactor();
      if (right === null || (op === "/" && right === 0)) return null;
      left = op === "*" ? left * right : left / right;
    }
    return left;
  };
  const parseFactor = (): number | null => {
    const tok = tokens[i];
    if (tok === undefined) return null;
    if (tok === "+" || tok === "-") {
      i += 1;
      const inner = parseFactor();
      return inner === null ? null : tok === "-" ? -inner : inner;
    }
    if (tok === "(") {
      i += 1;
      const inner = parseExpr();
      if (inner === null || tokens[i] !== ")") return null;
      i += 1;
      return inner;
    }
    if (/^(?:\d+\.?\d*|\.\d+)$/.test(tok)) {
      i += 1;
      const n = Number(tok);
      return Number.isFinite(n) ? n : null;
    }
    return null;
  };
  const result = parseExpr();
  return result === null || i !== tokens.length || !Number.isFinite(result) ? null : result;
}

/** Computed `flex-basis`: negative lengths clamp to 0; a pure percentage calc simplifies. */
function cssLength(serialized: string): number | null {
  const match = /^(-?\d+(?:\.\d+)?)px$/.exec(serialized.trim());
  if (match === null) return null;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : null;
}

function serializeFlexBasisComputed(raw: string): string {
  const pxMatch = /^(-?[\d.]+)px$/.exec(raw);
  if (pxMatch !== null) {
    const n = Number(pxMatch[1]);
    return Number.isFinite(n) && n < 0 ? "0px" : raw;
  }
  const flat = raw.replace(/\s+/g, "");
  const onlyPct = /^calc\(([+-]?\d*\.?\d+)%\)$/.exec(flat);
  if (onlyPct !== null) return `${onlyPct[1]}%`;
  const pctPlusZero = /^calc\(([+-]?\d*\.?\d+)%\+0px\)$/.exec(flat);
  if (pctPlusZero !== null) return `${pctPlusZero[1]}%`;
  return raw;
}

const animationShorthandDefaults = ["auto", "ease", "0s", "1", "normal", "none", "running", "none"];

function serializeAnimationShorthand(values: readonly string[], computed = false): string | null {
  if (values.some(value => value === "")) return null;
  if (values.some(value => /^(?:initial|inherit|unset|revert|revert-layer)$/.test(value))) {
    return values.every(value => value === values[0]) ? values[0]! : null;
  }
  const reset = values.slice(8);
  if (reset[0] !== "auto" || reset[1] !== "normal" || reset[2] !== "normal") return null;
  const lists = values.slice(0, 8).map(value => splitCssAtTopLevel(value, ",").map(part => part.trim()));
  const count = computed ? lists.at(-1)!.length : Math.max(...lists.map(list => list.length));
  const tracks: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const track = lists.map(list => list[computed ? index % list.length : index] ?? "");
    const rawName = track[7]!;
    const name = readCssString(rawName, 0) ?? readCssIdentifier(rawName, 0);
    if (name?.end === rawName.length) track[7] = CSS.escape(name.text);
    if (!computed) {
      tracks.push(track.filter(Boolean).join(" "));
      continue;
    }
    if (track[1] === "step-end") track[1] = "steps(1)";
    if (track[1] === "step-start") track[1] = "steps(1, start)";
    if (track[0] === "auto" && track[2] !== "0s") track[0] = "0s";
    const nameConflict = [/^auto$/, /^(?:linear|ease(?:-in|-out|-in-out)?|step-start|step-end)$/, /$^/, /^infinite$/,
      /^(?:normal|reverse|alternate|alternate-reverse)$/, /^(?:forwards|backwards|both)$/, /^(?:running|paused)$/];
    const serialized = track.filter((value, component) => value !== animationShorthandDefaults[component] ||
      component === 0 && track[2] !== "0s" || nameConflict[component]?.test(track[7]!) === true).join(" ");
    tracks.push(serialized || "none");
  }
  return tracks.join(", ");
}

function serializeAnimationRange(values: readonly string[]): string | null {
  if (values.length !== 2 || values.some(value => value === "")) return null;
  if (values.some(value => /^(?:initial|inherit|unset|revert|revert-layer)$/.test(value))) {
    return values[0] === values[1] ? values[0]! : null;
  }
  const starts = splitCssAtTopLevel(values[0]!, ",").map(part => part.trim());
  const ends = splitCssAtTopLevel(values[1]!, ",").map(part => part.trim());
  if (starts.length !== ends.length) return null;
  return starts.map((start, index) => {
    const name = splitCssAtTopLevel(start, /\s/)[0]!;
    const end = ends[index]!;
    const implicit = isAnimationRangeName(name) ? end === name : end === "normal" || end === "100%";
    return implicit ? start : `${start} ${end}`;
  }).join(", ");
}

function serializeNamedTimeline(values: readonly string[]): string | null {
  if (values.some(value => value === "")) return null;
  if (values.some(value => /^(?:initial|inherit|unset|revert|revert-layer)$/.test(value))) {
    return values.every(value => value === values[0]) ? values[0]! : null;
  }
  const lists = values.map(value => splitCssAtTopLevel(value, ",").map(part => part.trim()));
  const names = lists[0] ?? [];
  if (lists.some(list => list.length !== names.length)) return null;
  return names.map((name, index) => [name, lists[1]?.[index] === "block" ? "" : lists[1]?.[index],
    lists[2]?.[index] === "auto" ? "" : lists[2]?.[index]].filter(Boolean).join(" ")).join(", ");
}

function specifiedShorthand(name: string, map: ReadonlyMap<string, StyleBlockEntry>): string | null {
  const box = boxShorthandLonghands(name);
  if (box !== undefined) {
    const declarations = box.map((property) => map.get(property));
    if (declarations.some((declaration) => declaration?.priority !== declarations[0]?.priority)) return null;
    return serializeBoxShorthand(declarations.map((declaration) => declaration?.value ?? ""));
  }
  if (LINE_SHORTHAND_NAMES.includes(name)) {
    const declarations = (shorthandLonghands(name) ?? []).map((property) => map.get(property));
    if (declarations.some((declaration) => declaration?.priority !== declarations[0]?.priority)) return null;
    return serializeLineShorthand(name, declarations.map((declaration) => declaration?.value ?? ""));
  }
  if (name === "text-decoration") {
    const declarations = (shorthandLonghands(name) ?? []).map(property => map.get(property));
    if (declarations.some(declaration => declaration?.priority !== declarations[0]?.priority)) return null;
    return serializeTextDecoration(declarations.map(declaration => declaration?.value ?? ""));
  }
  if (name === "animation") {
    const declarations = (shorthandLonghands(name) ?? []).map(property => map.get(property));
    if (declarations.some(declaration => declaration?.priority !== declarations[0]?.priority)) return null;
    return serializeAnimationShorthand(declarations.map(declaration => declaration?.value ?? ""));
  }
  if (name === "animation-range" || name === "scroll-timeline" || name === "view-timeline") {
    const declarations = (shorthandLonghands(name) ?? []).map(property => map.get(property));
    if (declarations.some(declaration => declaration?.priority !== declarations[0]?.priority)) return null;
    const values = declarations.map(declaration => declaration?.value ?? "");
    return name === "animation-range" ? serializeAnimationRange(values) : serializeNamedTimeline(values);
  }
  if (name === "white-space" || name === "text-wrap") {
    const declarations = shorthandLonghands(name)?.map((property) => map.get(property)) ?? [];
    const first = declarations[0];
    if (first === undefined || declarations.some((decl) => decl?.priority !== first.priority)) return null;
    const values = declarations.map((decl) => decl!.value);
    if (values.some((value) => /^(inherit|initial|unset|revert|revert-layer)$/.test(value))) {
      return values.every((value) => value === first.value) ? first.value : null;
    }
    return name === "white-space" ? serializeWhiteSpace(values[0]!, values[1]!, values[2]!)
      : serializeTextWrap(values[0]!, values[1]!);
  }
  if (name === "list-style") {
    const position = map.get("list-style-position");
    const image = map.get("list-style-image");
    const type = map.get("list-style-type");
    if (position === undefined || image?.priority !== position.priority || type?.priority !== position.priority) return null;
    return serializeListStyle(position.value, image.value, type.value);
  }
  if (name === "flex") {
    const grow = map.get("flex-grow");
    const shrink = map.get("flex-shrink");
    const basis = map.get("flex-basis");
    if (grow === undefined || shrink === undefined || basis === undefined) return null;
    return `${grow.value} ${shrink.value} ${basis.value}`;
  }
  if (name === "flex-flow") {
    const direction = map.get("flex-direction");
    const wrap = map.get("flex-wrap");
    if (direction === undefined || wrap === undefined) return null;
    return serializeFlexFlow(direction.value, wrap.value);
  }
  if (name === "gap") {
    const row = map.get("row-gap");
    const column = map.get("column-gap");
    if (row === undefined || column === undefined || row.priority !== column.priority) return null;
    if (row.value === column.value) return row.value;
    if ([row.value, column.value].some(value => /^(inherit|initial|unset|revert|revert-layer)$/.test(value))) return null;
    return `${row.value} ${column.value}`;
  }
  const read = (key: string): string | null => map.get(key)?.value ?? null;
  if (name === "font-synthesis") {
    const components = FONT_SYNTHESIS_COMPONENTS.map((part) => read(`font-synthesis-${part}`));
    if (components.every((value) => value === "auto" || value === "none")) {
      return FONT_SYNTHESIS_COMPONENTS.filter((_, index) => components[index] === "auto").join(" ") || "none";
    }
    return components.every((value) => value === components[0]) ? components[0] ?? null : null;
  }
  if (name === "grid-column" || name === "grid-row") {
    const axis = name === "grid-column" ? "column" : "row";
    const start = read(`grid-${axis}-start`);
    const end = read(`grid-${axis}-end`);
    if (start === null || end === null) return null;
    return serializeGridPlacement(start, end);
  }
  if (name === "grid-area") {
    const rowStart = read("grid-row-start");
    const columnStart = read("grid-column-start");
    const rowEnd = read("grid-row-end");
    const columnEnd = read("grid-column-end");
    if (rowStart === null || columnStart === null || rowEnd === null || columnEnd === null) return null;
    return serializeGridArea(rowStart, columnStart, rowEnd, columnEnd);
  }
  if (name === "grid-template") {
    const rows = read("grid-template-rows");
    const columns = read("grid-template-columns");
    const areas = read("grid-template-areas");
    if (rows === null || columns === null || areas === null) return null;
    return serializeGridTemplate(rows, columns, areas);
  }
  if (name === "grid") {
    const rows = read("grid-template-rows");
    const columns = read("grid-template-columns");
    const areas = read("grid-template-areas");
    const autoRows = read("grid-auto-rows");
    const autoColumns = read("grid-auto-columns");
    const flow = read("grid-auto-flow");
    if (rows === null || columns === null || areas === null || autoRows === null || autoColumns === null || flow === null) {
      return null;
    }
    return serializeGrid(rows, columns, areas, autoRows, autoColumns, flow);
  }
  return null;
}

interface StyleBlockEntry {
  value: string;
  priority: "" | "important";
  sourceUrl?: string | undefined;
}

const boxPropertyGroups = new Map<string, { group: string; logical: boolean }>();
for (const group of ["margin", "padding", "inset"]) {
  for (const property of boxShorthandLonghands(group) ?? []) boxPropertyGroups.set(property, { group, logical: false });
  for (const axis of ["block", "inline"]) {
    for (const property of boxShorthandLonghands(`${group}-${axis}`) ?? []) {
      boxPropertyGroups.set(property, { group, logical: true });
    }
  }
}

function writeStyleDeclaration(map: Map<string, StyleBlockEntry>, name: string, declaration: StyleBlockEntry): void {
  const mapping = boxPropertyGroups.get(name);
  if (mapping !== undefined && map.has(name)) {
    let follows = false;
    for (const property of map.keys()) {
      if (property === name) {
        follows = true;
      } else if (follows) {
        const other = boxPropertyGroups.get(property);
        if (other?.group === mapping.group && other.logical !== mapping.logical) {
          map.delete(name);
          break;
        }
      }
    }
  }
  map.set(name, declaration);
}

function cssomPropertyName(raw: string): string {
  if (raw.startsWith("--")) return raw;
  const name = raw.toLowerCase();
  if (name === "grid-gap" || name === "grid-row-gap" || name === "grid-column-gap") return name.slice(5);
  return name === "-webkit-box-decoration-break" ? "box-decoration-break" : name;
}

/** Parse a cssText declaration block, expanding shorthands into longhands. */
function styleBlockFromCssText(text: string): Map<string, StyleBlockEntry> {
  const map = new Map<string, StyleBlockEntry>();
  for (const piece of splitCssAtTopLevel(text, ";")) {
    const idx = piece.indexOf(":");
    if (idx <= 0) continue;
    const name = cssomPropertyName(piece.slice(0, idx).trim());
    let raw = piece.slice(idx + 1).trim();
    let priority: "" | "important" = "";
    const important = /!\s*important\s*$/i.exec(raw);
    if (important !== null) {
      priority = "important";
      raw = raw.slice(0, important.index).trim();
    }
    if (name === "" || raw === "") continue;
    const longhands = shorthandLonghands(name);
    if (longhands !== null) {
      const expanded = expandShorthand(name, raw);
      if (expanded === null) {
        if (cssValueAccepted(name, raw)) {
          for (const longhand of longhands) map.delete(longhand);
          map.set(name, { value: raw, priority });
        }
        continue;
      }
      const stored: { property: string; value: string }[] = [];
      let ok = true;
      for (const decl of expanded) {
        const canon = canonicalFlexComponent(decl.property, decl.value);
        if (canon === null) {
          ok = false;
          break;
        }
        stored.push({ property: decl.property, value: canon });
      }
      if (!ok) continue;
      map.delete(name);
      for (const longhand of longhands) map.delete(longhand);
      for (const decl of stored) map.set(decl.property, { value: decl.value, priority });
      continue;
    }
    if (isGridLineProperty(name)) {
      const line = canonicalGridLine(name, raw);
      if (line === null) continue;
      map.set(name, { value: line, priority });
      continue;
    }
    if (name === "grid-template-areas") {
      const areas = canonicalGridAreas(raw);
      if (areas === null) continue;
      map.set(name, { value: areas, priority });
      continue;
    }
    if (name === "overflow-clip-margin" || name.startsWith("outline-") || boxPropertyGroups.has(name)) {
      const canonical = canonicalCssValue(name, raw);
      if (canonical !== null && (priority === "important" || map.get(name)?.priority !== "important")) {
        writeStyleDeclaration(map, name, { value: canonical, priority });
      }
    } else map.set(name, { value: raw, priority });
  }
  return map;
}

/**
 * Declaration block text. A shorthand whose longhands round-trip is emitted in
 * place of those longhands. A block that is only that shorthand keeps a trailing
 * semicolon so `grid: 10px / 20px;` matches the CSSOM serialization tests.
 */
function serializeStyleBlock(map: ReadonlyMap<string, StyleBlockEntry>): string {
  const skip = new Set<string>();
  const prefix: string[] = [];
  const tryShorthand = (name: string): void => {
    const longhands = shorthandLonghands(name);
    if (longhands === null || longhands.some((key) => !map.has(key) || skip.has(key))) return;
    const serial = specifiedShorthand(name, map);
    if (serial === null || serial === "") return;
    const expanded = expandShorthand(name, serial);
    if (expanded === null) return;
    for (const longhand of longhands) {
      const produced = expanded.find((decl) => decl.property === longhand);
      if (produced === undefined) return;
      const canon = canonicalFlexComponent(produced.property, produced.value);
      if (canon !== map.get(longhand)?.value) return;
    }
    const priority = map.get(longhands[0]!)?.priority;
    if (longhands.some((key) => map.get(key)?.priority !== priority)) return;
    prefix.push(`${name}: ${serial}${priority === "important" ? " !important" : ""}`);
    for (const longhand of longhands) skip.add(longhand);
  };
  tryShorthand("grid");
  tryShorthand("grid-template");
  tryShorthand("grid-area");
  tryShorthand("grid-column");
  tryShorthand("grid-row");
  tryShorthand("animation");
  tryShorthand("animation-range");
  tryShorthand("scroll-timeline");
  tryShorthand("view-timeline");
  tryShorthand("flex");
  tryShorthand("flex-flow");
  tryShorthand("gap");
  tryShorthand("list-style");
  tryShorthand("text-decoration");
  tryShorthand("font-synthesis");
  tryShorthand("white-space");
  tryShorthand("text-wrap");
  for (const name of LINE_SHORTHAND_NAMES) tryShorthand(name);
  const rest = [...map]
    .filter(([key]) => !skip.has(key))
    .map(([key, decl]) => `${key}: ${decl.value}${decl.priority === "important" ? " !important" : ""}`);
  if (prefix.length === 0) return rest.join("; ");
  const body = rest.length === 0 ? prefix.join("; ") : `${prefix.join("; ")}; ${rest.join("; ")}`;
  return body.endsWith(";") ? body : `${body};`;
}

/** Serialize a ComputedStyle value to its CSSOM string form (by declared tsType). */
function serializeComputed(tsType: string, value: unknown): string {
  if (value === undefined || value === null) return "";
  if (tsType === "Color" && typeof value === "object") {
    const color = value as Exclude<CssColor, string>;
    return serializeCssColor("kind" in color ? color : {
      r: Math.round(color.r), g: Math.round(color.g), b: Math.round(color.b), a: color.a,
    });
  }
  if (tsType === "Px") {
    return typeof value === "number" ? `${value}px` : serializeUnresolvedLength(value);
  }
  if (tsType === "Edges<Px>" && typeof value === "object") {
    const e = value as { top: number; right: number; bottom: number; left: number };
    return `${e.top}px ${e.right}px ${e.bottom}px ${e.left}px`;
  }
  if (tsType === "LengthOrAuto" || tsType === "LengthSizing" || tsType === "DecorationThickness" || tsType === 'Px | "normal"') {
    if (typeof value === "number") return `${value}px`;
    if (typeof value === "string") return value;
    return serializeUnresolvedLength(value);
  }
  if (tsType === "LengthPercentagePairOrAuto") return serializeCssLengthPair(value);
  if (tsType === "{ box: string; offset: Px }" && typeof value === "object") {
    const { box, offset } = value as { box: string; offset: number };
    return serializeOverflowClipMargin(box, offset);
  }
  if (tsType === "TransformValue") {
    const matrix = resolveCssTransformMatrix(value, 0, 0);
    return matrix === null ? typeof value === "string" ? value : "" :
      `matrix(${matrix.map(component => Number(component.toPrecision(6))).join(", ")})`;
  }
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function serializeKeyframeValue(def: CssPropertyDef, value: unknown, specified?: string, computed = true): string {
  if (!computed && specified !== undefined) {
    if (def.syntax.kind === "color" && /^[a-z-]+$/i.test(specified.trim())) return specified.trim().toLowerCase();
    if (def.tsType !== "TransformValue") return canonicalCssValue(def.name, specified) ?? specified;
  }
  if (def.name === "transform" && specified !== undefined && Array.isArray(value)) {
    return specified.trim().replace(/\btranslate\(\s*([^,()]+),\s*(?:0|0px)\s*\)/gi, "translate($1)");
  }
  const text = serializeComputed(def.tsType, value);
  if (def.name === "background-size" && text !== "") {
    return splitCssAtTopLevel(text, ",").map(part => {
      const tokens = part.trim().split(/\s+/);
      if (tokens.length === 1 && !["auto", "cover", "contain"].includes(tokens[0]!)) return `${tokens[0]} auto`;
      return tokens.join(" ");
    }).join(", ");
  }
  if ((def.name === "text-shadow" || def.name === "box-shadow" || def.name === "filter") && text !== "none") {
    const shadow = (layer: string): string => {
      const tokens = splitCssAtTopLevel(layer.trim(), /\s/).filter(Boolean);
      const color = tokens.findIndex(token => parsePropertyValue("color", token).ok);
      if (color === -1) return tokens.join(" ");
      const parsed = parsePropertyValue("color", tokens.splice(color, 1)[0]!);
      const serialized = parsed.ok ? serializeCssColor(parsed.value as CssColor) : "";
      return [serialized, ...tokens.map(token => token === "0" ? "0px" : token)].join(" ");
    };
    if (def.name !== "filter") return splitCssAtTopLevel(text, ",").map(shadow).join(", ");
    return splitCssAtTopLevel(text, /\s/).filter(Boolean).map(part => {
      const drop = /^drop-shadow\(([\s\S]+)\)$/i.exec(part);
      if (drop !== null) return `drop-shadow(${shadow(drop[1]!)})`;
      return part.replace(/^(brightness|contrast|grayscale|invert|opacity|saturate|sepia)\(\s*([+-]?(?:\d*\.)?\d+)%\s*\)$/i,
        (_, name: string, percent: string) => `${name}(${Number(percent) / 100})`);
    }).join(" ");
  }
  return text || specified || "";
}

/** The result of running a script: how many DOM mutations it performed. */
export interface ScriptResult {
  readonly mutations: number;
}

/**
 * Execute `source` as real JavaScript (via V8) against a minimal `document`
 * bound to `session`. Mutating calls (`setAttribute`, `textContent =`) drive the
 * session's incremental DOM mutations; the caller re-renders afterwards to see
 * the effect. Returns the mutation count.
 */
export function runScript(session: FineSession, source: string): ScriptResult {
  const { document, globals, mutations, installNamedProperties } = buildDocumentApi(session);
  const sandbox: Record<string, unknown> = { document, ...globals };
  installWindowScrollOffsets(sandbox, globals);
  const context = vm.createContext(sandbox);
  const stopNamedProperties = installNamedProperties(context);
  try {
    vm.runInContext(source, context, { timeout: 1000 });
  } finally {
    stopNamedProperties();
  }
  return { mutations: mutations() };
}

/**
 * Build the minimal `document` surface bound to `session`, plus a getter for the
 * number of mutations performed through it. Shared by {@link runScript} and the
 * WPT harness ({@link import("./wpt.js")}), so both drive the SAME real DOM
 * surface on real V8.
 */
/**
 * What activation behavior hands the navigation host (RFC 0011): link clicks
 * carry `target`; form submissions may carry `method`/`body`/`contentType`.
 */
export interface ActivationInit {
  readonly replace?: boolean;
  readonly target?: string;
  readonly method?: string;
  readonly body?: string;
  readonly contentType?: string;
  readonly formActionPolicy?: string;
  readonly download?: string;
  /** Element-level `referrerpolicy` attr — overrides the document policy. */
  readonly referrerPolicy?: string;
}

export type DocumentApiOptions = {
  readonly userActivation?: () => void;
  readonly hasPendingStylesheets?: () => boolean;
  /**
   * How geometry reads (`getBoundingClientRect`, `clientWidth`, `offset*`)
   * resolve the layout tree:
   * - `full`      — lay out again on every read (correct but O(page) per read);
   * - `cached`    — reuse one tree until the DOM (or UI/media state) changed;
   * - `throttled` — `cached` plus a 48 ms cool-down after mutations;
   * - `stub`      — no geometry at all.
   */
  readonly initiallyHidden?: boolean;
  readonly geometryMode?: "full" | "cached" | "throttled" | "stub";
  /**
   * Guest-realm compiler for inline `on<type>` attribute handlers. The vm
   * context is owned by the caller (created around the sandbox AFTER this
   * factory runs), so inject a closure that compiles lazily.
   */
  readonly inlineHandlerCompiler?: (body: string) => unknown;
  /** Hash-navigation sink for a/area activation (fires hashchange upstream). */
  readonly hashNavigator?: (fragment: string) => void;
  /**
   * RFC 0011: full-navigation sink for activation behavior — a/area clicks
   * and form submissions resolve here. `init` carries the spec inputs the
   * host needs: `target` (link/form target), `method`/`body`/`contentType`
   * (form POST). Fragment hops prefer the host too when this is set — the
   * host performs the same-document check and history entry itself.
   */
  readonly navigator?: (url: string, init?: ActivationInit) => void;
  /**
   * RFC 0013: resolves an iframe element's nested browsing context to its
   * window proxy (for `iframe.contentWindow`). Lazily read per access — the
   * host populates frames after child documents load.
   */
  readonly frameLookup?: (nodeId: NodeId) => unknown;
  /**
   * Animation-frame scheduler shared with `requestAnimationFrame`. Blank
   * iframes deliver resize and media-query change events on it.
   */
  readonly scheduleFrame?: (cb: (now: number) => void) => void;
  readonly scheduleGeometryFrame?: (cb: () => void) => void;
  readonly animationTime?: () => number;
  readonly scheduleScroll?: (cb: () => void) => void;
  readonly dispatchWindowEvent?: (event: unknown, capture: boolean) => void;
  readonly windowEventTarget?: () => object;
  readonly documentView?: () => object | null;
  readonly documentExecution?: NavigationDocument | undefined;
  /**
   * Mutable holder for the <script> element currently executing (HTML:
   * `document.currentScript`). The runner sets it before each inline source
   * and clears it after; the document getter reads it live.
   */
  readonly currentScriptBox?: { current: NodeId | null };
  /**
   * Mutable holder for the sandbox's `location` object, which the runner
   * installs AFTER this factory runs (window.location identity). The
   * document getter `document.location` reads it live — per HTML,
   * document.location must be the SAME object as window.location. When the
   * box is empty (standalone callers), a minimal parse of the session URL
   * backs the getter instead.
   */
  readonly locationBox?: { current: unknown };
  /**
   * Shared by a frame tree. `owner` is the document token whose frame
   * currently holds focus; `systemFocus` is the top-level window.
   */
  readonly focusGroup?: { systemFocus: boolean; owner: symbol };
  /**
   * Dynamic script execution (HTML §4.12.1): when guest code appends a
   * <script> element (createElement + setAttribute + appendChild — the SPA
   * chunk-loader pattern), the node must fetch and evaluate. The document API
   * owns no vm context, so the runner injects this hook; it reads the node's
   * attributes, fetches the (already-resolved) src, evaluates, and drains.
   */
  readonly onDynamicScript?: (nodeId: NodeId) => void;
  readonly parserScript?: () => NodeId | null;
  readonly ignoreDestructiveWrite?: () => boolean;
  readonly onWrittenScript?: (node: NodeId, active: () => boolean, execute: (task: () => void) => void) => void | Promise<void>;
  readonly onDocumentOpened?: () => void;
  readonly onDocumentClosed?: () => void;
  readonly openWindow?: (url: unknown, name: unknown, features: unknown) => unknown;
  /**
   * Microtask scheduler for observer delivery (MutationObserver records and
   * Resize/IntersectionObserver entries both ride the microtask queue). The
   * virtual-event-loop runner injects `loop.microtask` so observer callbacks
   * interleave with guest `queueMicrotask` calls in true FIFO order; callers
   * on a real event loop leave this unset and get the ambient queue.
   */
  readonly queueMicrotask?: (fn: () => void) => void;
  readonly queueDomTask?: (fn: () => void) => void;
  /**
   * RFC 0033: resolves a `drawImage(imgEl)` source — the element's decoded
   * pixels from the page's resource pass (`PageState.decodedImages`,
   * updated lazily as images land). Absent ⇒ image sources draw nothing.
   */
  readonly canvasImageSource?: (nodeId: NodeId) => DecodedImage | undefined;
  readonly fetchElementImage?: (url: string, element: DomNode, requestKey: string) => Promise<{ bytes: Uint8Array; originClean: boolean } | null | undefined>;
  readonly readCachedImage?: (url: string, element: DomNode) => { bytes: Uint8Array; originClean: boolean } | undefined;
  readonly hasImageResource?: (url: string, element: DomNode) => boolean;
  /**
   * Live viewport geometry for IntersectionObserver root-bounds and layout —
   * a getter because scrolling moves the viewport in document space between
   * evaluations. Defaults to an 800×600 viewport at scroll origin.
   */
  readonly viewport?: () => {
    readonly width: number;
    readonly height: number;
    readonly scrollY: number;
  };
  /**
   * Error sink for exceptions thrown by guest event listeners that the
   * document object dispatches directly (DOMContentLoaded lifecycle,
   * document.dispatchEvent): per HTML each listener error is reported as an
   * uncaught exception and independent listeners still run. The runner
   * connects this to its uncaught-error record.
   */
  readonly onListenerError?: (error: unknown) => void;
  /**
   * RFC 0022: WebSocket transport — a raw duplex byte channel to ws:/wss:
   * endpoints (`nodeWsTransport` for real sockets, `createWsLoopback` for
   * tests). When unset, `new WebSocket(...)` still works but every
   * connection fails the spec-shaped way (error + unclean close events).
   */
  readonly wsTransport?: WsTransport;
  /**
   * The network stack's cookie jar. The WebSocket upgrade sends its `Cookie`
   * header from this jar (plus the live `document.cookie` string) and stores
   * `Set-Cookie` from the handshake response.
   */
  readonly cookieJar?: CookieJar;
  /**
   * RFC 0035: the document's media engine — created by the host (engine-
   * runtime) so scriptless pages still load/probe/frame media; here it gets
   * bound to dispatch + the page clock and the element IDL surface.
   */
  readonly media?: MediaEngine;
  /** Page-clock adapter for media timers (loop clock in the classic runner). */
  readonly mediaClock?: MediaClock;
};

let documentIntrinsics: vm.Script | undefined;

export function buildDocumentApi(
  session: FineSession,
  options: DocumentApiOptions = {},
): {
  readonly document: object;
  readonly elementFor: (id: NodeId) => object | null;
  readonly globals: Record<string, unknown>;
  readonly installNamedProperties: (context: vm.Context) => () => void;
  readonly installBodyWindowHandlers: (window: Record<string, unknown>) => () => void;
  readonly fireWindowLoad: (window: object, dispatchEvent: (event: unknown) => boolean) => void;
  readonly checkFontReadiness: () => void;
  readonly mutations: () => number;
  readonly tickAnimations: (nowMs: number) => void;
  readonly hasActiveAnimations: () => boolean;
  /** Fire DOMContentLoaded at the document (HTML end-of-parsing lifecycle). */
  readonly setHidden: (hidden: boolean) => void;
  readonly fireDocumentLifecycleEvents: () => void;
  readonly advanceParserToggles: (script: NodeId | null) => void;
  readonly finishParserInsertion: (script: NodeId) => void;
  /**
   * Fire `load` (or `error`) on a dynamically-executed <script> element —
   * webpack-style loaders resolve chunk promises from the script's load
   * event; without it every dynamic chunk "times out" from the page's view.
   */
  readonly fireScriptElementEvent: (nodeId: NodeId, type: "load" | "error") => void;
  /** RFC 0011: dispatch click + activation behavior on a node (UI clicks). */
  readonly clickElement: (nodeId: NodeId, init?: Record<string, unknown>) => void;
  /** RFC 0013: dispatch an event at an element (iframe `load`, …). */
  readonly dispatchElementEvent: (nodeId: NodeId, type: string, init?: Record<string, unknown>) => void;
  readonly replaceText: (nodeId: NodeId, text: string, selection?: {start: number; end: number}, restore?: boolean) => string | null;
  /** RFC 0020: UI-input synthesis — pointer/mouse/keyboard/focus/tab. */
  readonly ui: {
    readonly pointerMove: (nodeId: NodeId | null, init?: Record<string, unknown>) => void;
    readonly pointerButton: (nodeId: NodeId | null, phase: "down" | "up" | "cancel", init?: Record<string, unknown>) => void;
    readonly wheel: (nodeId: NodeId | null, dx: number, dy: number, init: Record<string, unknown>,
      tree: ReturnType<FineSession["layoutTree"]>, dispatchEvent?: boolean) => readonly [number, number] | null;
    readonly clipboard: (action: "copy" | "cut" | "paste", text: string) => { text: string | null; cutId: string | null };
    readonly finishCut: (id: string, written: boolean) => boolean;
    readonly pointerBoundary: (nodeId: NodeId | null, init?: Record<string, unknown>) => void;
    readonly click: (nodeId: NodeId, init?: Record<string, unknown>) => void;
    readonly contextMenu: (nodeId: NodeId, init?: Record<string, unknown>) => void;
    readonly dblClick: (nodeId: NodeId, init?: Record<string, unknown>) => void;
    readonly selectOption: (nodeId: NodeId, optionId: NodeId) => void;
    readonly key: (detail: { key: string; code?: string; repeat?: boolean; location?: number;
                           ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean },
                   phase?: "down" | "up", chain?: (key: string) => void) => boolean;
    readonly scrollKey: (target: NodeId, key: string) => boolean;
    readonly tab: (dir: 1 | -1) => void;
    /** IME session on the focused element: compositionstart / update / end. */
    readonly insertText: (data: string) => void;
    readonly compositionStart: () => void;
    readonly compositionUpdate: (data: string, selection?: { start: number; end: number }) => void;
    readonly compositionEnd: (data?: string) => void;
    readonly compositionTargetId: () => NodeId | null;
    readonly focusedId: () => NodeId | null;
  };
  /** Identity of this document in the shared frame-focus group. */
  readonly focusToken: symbol;
  /**
   * RFC 0022: bind the guest realm's intrinsics to the WebSocket api after
   * `vm.createContext` — `bindWsRealm({ArrayBuffer, TypeError})`. Realm-bound
   * objects pass guest `instanceof` checks (same pattern as fetch realm
   * errors). Idempotent; safe to skip when no ws transport is configured.
   */
  readonly bindWsRealm: (realm: {
    ArrayBuffer?: new (length: number) => ArrayBuffer;
    TypeError?: new (message: string) => Error;
    Uint8ClampedArray?: Uint8ClampedArrayConstructor;
    FunctionPrototype?: object;
  }) => void;
  /**
   * RFC 0033: rasterize every live `<canvas>`'s recorded op log to its
   * current bitmap — pulled lazily by the paint path each frame, so canvas
   * draws land without a mutation-cascade round-trip.
   */
  readonly canvasBitmaps: () => ReadonlyMap<NodeId, DecodedImage>;
  readonly disconnectWebSocketsForHistory: () => void;
  readonly disposeDocumentResources: () => void;
  readonly publishImage: (id: NodeId, loaded: LoadedImage) => void;
  readonly publishImageFailure: (id: NodeId, failed: ImageLoadFailure) => void;
  readonly observeImageRequest: (id: NodeId, request: DeferredImageRequest) => void;
  readonly hasPendingEagerImages: () => boolean;
  readonly publishDocumentScrollRange: (width: number, height: number, range: ReturnType<typeof viewportScrollRange>, deferred: boolean) => void;
  readonly updateDocumentScroll: (y: number, x?: number) => void;
  readonly scrollToFragment: (target: FragmentTarget) => void;
  readonly scrollState: () => {
    readonly x: number;
    readonly y: number;
    readonly revision: number;
    readonly elements: NonNullable<ReturnType<FineSession["layoutSnapshot"]>["scrollOffsets"]>;
  };
} {
  let compileInlineHandler: ((body: string) => unknown) | null = null;
  const inertParsedScripts = new Set<NodeId>();
  let navigateToHashFragment: ((fragment: string) => void) | null = null;
  const navigatorSink = options.navigator ?? null;
  const frameLookup = options.frameLookup ?? null;
  const frameDocument = (id: NodeId): object | null => {
    const w = (frameLookup?.(id) ?? srcdocFrames.get(id)?.window ?? blankFrames.get(id)?.window) as
      { document?: unknown } | null | undefined;
    try {
      const doc = w?.document;
      return typeof doc === "object" && doc !== null ? doc : null;
    } catch (error) {
      if (error instanceof DOMException && error.name === "SecurityError") return null;
      throw error;
    }
  };
  const blankFrames = new Map<NodeId, BlankFrame>();
  const srcdocFrames = new Map<NodeId, { readonly session: FineSession; readonly window: object }>();
  const scheduleFrame = options.scheduleFrame ?? ((cb: (now: number) => void) => queueMicrotask(() => cb(performance.now())));
  let mutations = 0;
  let collectionMutationEpoch = 0;
  let collectionTreeEpoch = 0;
  let collectionIdEpoch = 0;
  let collectionClassEpoch = 0;
  type CollectionIds = readonly NodeId[] | RankedClasses;
  const geometryMode = options.geometryMode ?? "full";
  compileInlineHandler = options.inlineHandlerCompiler ?? null;
  navigateToHashFragment = options.hashNavigator ?? null;
  const profileGeom = process.env["ENGINE_PROFILE"] === "1";
  let gBcrCalls = 0;
  let gBcrLayoutFulls = 0;
  let gCsCalls = 0;
  let gCsCascade = 0;
  let layoutTreeCache: ReturnType<FineSession["layoutTree"]> | null = null;
  let layoutHasRanges = false;
  let layoutTreeEpoch = -1;
  let layoutSizeEpoch = -1;
  let layoutUiEpoch = -1;
  let layoutMediaEpoch = -1;
  let layoutEffectRevision = -1;
  let layoutFontRevision = -1;
  let layoutStylesheetRevision = -1;
  let layoutWidth = -1;
  let layoutHeight = -1;
  let layoutEmbeddedContentRevision = -1;
  let layoutTreeAt = 0;
  let geometryCheckPending = false;
  const GEOM_THROTTLE_MS = 48;
  const resolveLayoutTree = (preparePaint = false, needRanges = false, currentViewport?: ReturnType<typeof geometryViewport>): FragmentTree | null => {
    if (geometryMode === "stub") return null;
    if (!currentViewport) session.refreshEmbeddingViewport();
    if (geometryMode === "full") {
      gBcrLayoutFulls += 1;
      return session.layoutSnapshot(geometryViewport());
    }
    if (geometryMode === "cached") {
      const viewport = currentViewport ?? geometryViewport();
      const presented = session.presentedTextLayout(viewport, true);
      if (presented !== undefined) {
        if (layoutTreeCache !== presented) layoutTreeCache = null;
        return presented;
      }
      // One layout per change batch: repeated reads inside a script turn see
      // the same tree, exactly like a browser's dirty-flag layout.
      const epoch = session.layoutGeometryEpoch;
      const changed = layoutSizeEpoch !== epoch || layoutUiEpoch !== session.uiEpoch || layoutMediaEpoch !== session.mediaEpoch ||
        layoutWidth !== viewport.width || layoutHeight !== viewport.height ||
        layoutStylesheetRevision !== session.stylesheetRevision || layoutEmbeddedContentRevision !== session.embeddedContentRevision;
      const missingRanges = needRanges && !layoutHasRanges;
      if (layoutTreeCache === null || changed || missingRanges || layoutScrollRevision !== scrollRevision) {
        const forPaint = preparePaint || needRanges || geometryCheckPending || options.media?.isPlaying() === true;
        const projected = !changed && !missingRanges && layoutTreeCache
          ? session.projectGeometryScroll(layoutTreeCache, viewport, forPaint) : undefined;
        if (projected) {
          layoutTreeCache = projected;
        } else {
          gBcrLayoutFulls += 1;
          layoutTreeCache = session.layoutSnapshot(needRanges
            ? { ...viewport, preparePaint: true, textRangeGeometry: true }
            : forPaint ? { ...viewport, preparePaint: true } : viewport);
          layoutHasRanges = forPaint;
        }
        layoutEmbeddedContentRevision = session.embeddedContentRevision;
        layoutWidth = viewport.width;
        layoutHeight = viewport.height;
        layoutStylesheetRevision = session.stylesheetRevision;
        layoutSizeEpoch = epoch;
        layoutUiEpoch = session.uiEpoch;
        layoutMediaEpoch = session.mediaEpoch;
        layoutFontRevision = session.fontRevision;
        layoutEffectRevision = session.layoutStyleEffectRevision;
        layoutScrollRevision = scrollRevision;
      }
      return layoutTreeCache;
    }
    const now = performance.now();
    if (
      layoutTreeCache === null ||
      layoutScrollRevision !== scrollRevision ||
      layoutFontRevision !== session.fontRevision ||
      layoutEmbeddedContentRevision !== session.embeddedContentRevision ||
      (layoutTreeEpoch !== mutations && now - layoutTreeAt >= GEOM_THROTTLE_MS)
    ) {
      gBcrLayoutFulls += 1;
      layoutTreeCache = session.layoutSnapshot(geometryViewport());
      layoutTreeEpoch = mutations;
      layoutFontRevision = session.fontRevision;
      layoutEmbeddedContentRevision = session.embeddedContentRevision;
      layoutTreeAt = now;
      layoutScrollRevision = scrollRevision;
    }
    return layoutTreeCache;
  };
  const layoutForSize = (id: NodeId): FragmentTree | null => {
    if (geometryMode !== "cached") return layoutForNode(id);
    session.refreshEmbeddingViewport();
    const viewport = geometryViewport();
    if (layoutTreeCache && layoutSizeEpoch < session.layoutGeometryEpoch &&
        layoutWidth === viewport.width && layoutHeight === viewport.height && layoutScrollRevision === scrollRevision &&
        layoutUiEpoch === session.uiEpoch && layoutMediaEpoch === session.mediaEpoch &&
        layoutStylesheetRevision === session.stylesheetRevision && layoutFontRevision === session.fontRevision &&
        layoutEmbeddedContentRevision === session.embeddedContentRevision && layoutEffectRevision === session.layoutStyleEffectRevision &&
        session.canReuseBoxSize(id, layoutSizeEpoch)) return layoutTreeCache;
    const presented = session.presentedBoxSizeTree(id, viewport);
    if (presented) return presented;
    return session.isDocumentAttached(id) ? resolveLayoutTree(false, false, viewport) : null;
  };
  const measuredBox = (id: NodeId, sizeOnly = false) => {
    if (geometryMode !== "cached" || layoutTreeCache || geometryCheckPending || options.media?.isPlaying()) return;
    session.refreshEmbeddingViewport();
    return session.measureFlowBox(id, geometryViewport(), sizeOnly);
  };
  const boxDimension = (id: NodeId, axis: "width" | "height", padding = false): number => {
    const measured = measuredBox(id, true);
    if (measured) return Math.round((padding ? measured.paddingBox : measured.borderBox)[axis]);
    const tree = layoutForSize(id);
    if (!tree) return 0;
    const key = nodeFragmentsFor(tree).get(id);
    const fragment = key === undefined ? undefined : tree.fragments.get(key);
    if (!fragment) return padding ? 0 : Math.round(boundingRect(tree, id)[axis]);
    const rect = padding ? fragment.box.paddingBox : fragment.box.borderBox;
    const value = Math.round(rect[axis] / (fragment.effectiveZoom ?? 1));
    return padding ? Math.max(0, value) : value;
  };
  const layoutForNode = (id: NodeId): FragmentTree | null =>
    session.isDocumentAttached(id) ? resolveLayoutTree() : null;
  /**
   * Fragment boxes are in the parent fragment's margin-origin coordinates.
   * `getBoundingClientRect` / `offset*` need the viewport border box, so walk
   * each ancestor's margin-box origin and add this box.
   */
  type FragmentTree = ReturnType<FineSession["layoutTree"]>;
  type BorderBox = { x: number; y: number; width: number; height: number };
  class FragmentPlacement {
    readonly x: number;
    readonly y: number;
    #styleEpoch = -1;
    #matrix: Matrix | undefined;

    constructor(readonly tree: FragmentTree, readonly fragment: Fragment, readonly parent: FragmentPlacement | null) {
      this.x = parent === null ? 0 : parent.x + parent.fragment.box.marginBox.x;
      this.y = parent === null ? 0 : parent.y + parent.fragment.box.marginBox.y;
    }

    get matrix(): Matrix | undefined {
      return this.#resolve(session.projectionEpoch + session.uiEpoch + session.mediaEpoch);
    }

    #resolve(epoch: number): Matrix | undefined {
      if (this.#styleEpoch !== epoch) {
        const { fragment, tree, parent } = this;
        const style = fragment.paintStyle ?? session.layoutProjectionStyle(tree, fragment.node) ?? styleOf(fragment.node);
        const local = fragmentTransform(fragment, style, this.x, this.y);
        const inherited = parent === null ? undefined : parent.#resolve(epoch);
        this.#matrix = local === null ? inherited : inherited === undefined ? local : mulMatrix(inherited, local);
        this.#styleEpoch = epoch;
      }
      return this.#matrix;
    }
  }
  const treePlacementReaders = new WeakMap<FragmentTree, (nodeId: NodeId) => FragmentPlacement | null>();
  const nodeFragmentsFor = (tree: FragmentTree) => indexForTree(tree).byNode;
  const fragmentParentsFor = (tree: FragmentTree) => indexForTree(tree).parents;
  const makePlacementReader = (tree: FragmentTree): (nodeId: NodeId) => FragmentPlacement | null => {
    const byNode = nodeFragmentsFor(tree);
    const parentOf = fragmentParentsFor(tree);
    const placed = new Map<FragmentId, FragmentPlacement>();
    const placement = (id: FragmentId): FragmentPlacement | null => {
      const cached = placed.get(id);
      if (cached !== undefined) return cached;
      const parentId = parentOf.get(id);
      const fragment = tree.fragments.get(id);
      if (fragment === undefined) return null;
      const parent = parentId === undefined ? null : placement(parentId);
      const next = new FragmentPlacement(tree, fragment, parent);
      placed.set(id, next);
      return next;
    };
    return (nodeId) => {
      const id = byNode.get(nodeId);
      return id === undefined ? null : placement(id);
    };
  };
  const placementOf = (tree: FragmentTree, nodeId: NodeId): FragmentPlacement | null => {
    let read = treePlacementReaders.get(tree);
    if (read === undefined) {
      read = makePlacementReader(tree);
      treePlacementReaders.set(tree, read);
    }
    return read(nodeId);
  };
  const viewportBorder = (tree: FragmentTree, nodeId: NodeId, projected = false): BorderBox | null => {
    const at = placementOf(tree, nodeId);
    if (at === null) return null;
    return projectRect(at.fragment.box.borderBox, at.x, at.y, projected ? at.matrix : undefined);
  };
  const rectFromTree = (
    tree: ReturnType<FineSession["layoutTree"]> | null,
    nodeId: NodeId,
    projected = false,
  ): { x: number; y: number; width: number; height: number; top: number; left: number; right: number; bottom: number } => {
    if (tree === null) {
      return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
    }
    const placed = viewportBorder(tree, nodeId, projected);
    const r = placed ?? boundingRect(tree, nodeId);
    const x = Number(r.x);
    const y = Number(r.y);
    const w = Number(r.width);
    const h = Number(r.height);
    return { x, y, width: w, height: h, top: y, left: x, right: x + w, bottom: y + h };
  };

  const elementScroll = new Map<NodeId, { top: number; left: number }>();
  let elementScrollSnapshot: ReadonlyMap<NodeId, { x: number; y: number }> = new Map();
  const elementPrefixes = new Map<NodeId, string>();
  let documentScrollX = 0;
  let documentScrollY = 0;
  let scrollRevision = 0;
  let layoutScrollRevision = -1;
  const scrollState = () => ({ x: documentScrollX, y: documentScrollY, revision: scrollRevision, elements: elementScrollSnapshot });
  let previousViewport: { width: number; height: number; scrollX: number; scrollY: number;
    scrollOffsets: typeof elementScrollSnapshot } | undefined;
  const geometryViewport = () => {
    const viewport = options.viewport?.();
    const width = viewport?.width ?? session.mediaEnvironment?.widthPx ?? 800;
    const height = viewport?.height ?? session.mediaEnvironment?.heightPx ?? 600;
    if (previousViewport && previousViewport.width === width && previousViewport.height === height &&
        previousViewport.scrollX === documentScrollX && previousViewport.scrollY === documentScrollY &&
        previousViewport.scrollOffsets === elementScrollSnapshot) return previousViewport;
    previousViewport = { width, height, scrollX: documentScrollX, scrollY: documentScrollY, scrollOffsets: elementScrollSnapshot };
    return previousViewport;
  };
  /**
   * Assigned once geometry observers exist. A scroll offset change asks them
   * to re-evaluate; the callback itself stays on the following microtask.
   */
  let onScrollOffset = (): void => {};

  const axisLength = (value: unknown): number => {
    const n = typeof value === "number" ? value : Number(value);
    return Number.isFinite(n) ? n : 0;
  };
  let currentGeometryStyles: { epoch: number; compute: (id: NodeId) => ComputedStyle } | undefined;
  const styleOf = (id: NodeId): ComputedStyle | null => {
    try {
      if (layoutTreeCache !== null && geometryMode === "cached" &&
          layoutSizeEpoch === session.layoutGeometryEpoch && layoutUiEpoch === session.uiEpoch && layoutMediaEpoch === session.mediaEpoch) {
        const style = session.layoutCurrentStyle(layoutTreeCache, id);
        if (style !== undefined) return style;
      }
      const media = session.mediaEnvironment;
      if (geometryMode === "cached" && media !== undefined && session.isDocumentAttached(id)) {
        const epoch = session.geometryEpoch + session.uiEpoch + session.mediaEpoch;
        if (currentGeometryStyles?.epoch !== epoch) currentGeometryStyles = { epoch, compute: session.layoutStyles(media, documentScrollY).compute };
        return currentGeometryStyles.compute(id);
      }
      return session.computed(id);
    } catch {
      return null;
    }
  };
  const layoutZoom = (tree: FragmentTree | null, id: NodeId): number => {
    if (tree === null) return 1;
    const fragment = nodeFragmentsFor(tree).get(id);
    return fragment === undefined ? 1 : tree.fragments.get(fragment)?.effectiveZoom ?? 1;
  };
  const renderedImageDimension = (id: NodeId, axis: "width" | "height"): number | undefined => {
    const tree = layoutForNode(id);
    if (tree === null) return undefined;
    const fragment = nodeFragmentsFor(tree).get(id);
    const box = fragment === undefined ? undefined : tree.fragments.get(fragment)?.box;
    return box === undefined ? undefined : Math.round(box.contentBox[axis] / layoutZoom(tree, id));
  };
  const offsetParentId = (id: NodeId, tree: FragmentTree | null): NodeId | null => {
    if (tree === null) return null;
    const boxes = nodeFragmentsFor(tree);
    if (!boxes.has(id)) return null;
    const zoom = layoutZoom(tree, id);
    let current = session.dom.nodes.get(id)?.parent ?? null;
    while (current !== null) {
      const node = session.dom.nodes.get(current);
      if (node === undefined || node.kind !== "element") break;
      if (boxes.has(current)) {
        const style = styleOf(current);
        const position = style?.["position"];
        if (layoutZoom(tree, current) !== zoom || typeof position === "string" && position !== "static") return current;
        if (node.tag === "body" || node.tag === "html") return current;
      }
      current = node.parent;
    }
    return null;
  };
  const scrollsOnAxis = (value: unknown): boolean =>
    value === "auto" || value === "scroll" || value === "hidden";
  const rootElementId = (): NodeId | undefined =>
    session.dom.nodes.get(session.dom.root)?.children.find((id) => session.dom.nodes.get(id)?.kind === "element");
  const rootHtmlId = (): NodeId | undefined => {
    const id = rootElementId();
    return id !== undefined && session.dom.nodes.get(id)?.tag === "html" ? id : undefined;
  };
  const overflowIsScrollable = (style: Record<string, unknown> | null): boolean =>
    style?.["display"] !== "contents" && style?.["display"] !== "none" &&
    (scrollsOnAxis(style?.["overflow"]) || scrollsOnAxis(style?.["overflowX"]) || scrollsOnAxis(style?.["overflowY"]));
  const overflowIsClipped = (style: Record<string, unknown> | null): boolean =>
    style?.["display"] !== "contents" && style?.["display"] !== "none" &&
    [style?.["overflow"], style?.["overflowX"], style?.["overflowY"]].some((value) => value === "clip");
  const scrollingElementId = (): NodeId | undefined => {
    if (session.contentType === "image/svg+xml") return rootElementId();
    const html = rootHtmlId();
    if (html === undefined || session.dom.nodes.get(session.dom.root)?.documentMode !== "quirks") return html;
    const body = session.dom.nodes.get(html)?.children.find((id) => session.dom.nodes.get(id)?.tag === "body");
    return body !== undefined && overflowIsScrollable(styleOf(html)) && overflowIsScrollable(styleOf(body)) ? undefined : body;
  };
  const isViewportScrollElement = (id: NodeId): boolean => id === scrollingElementId();
  const scrollZoom = (id: NodeId, tree?: FragmentTree): number =>
    id === session.dom.root || isViewportScrollElement(id) ? 1 : layoutZoom(tree ?? layoutForNode(id), id);
  const isScrollportNode = (id: NodeId): boolean => {
    const tag = session.dom.nodes.get(id)?.tag;
    if (tag === "html" || isViewportScrollElement(id)) return false;
    if (tag === "body") {
      const html = rootHtmlId();
      const htmlStyle = html === undefined ? null : styleOf(html);
      if (!overflowIsScrollable(htmlStyle) && !overflowIsClipped(htmlStyle)) return false;
    }
    return overflowIsScrollable(styleOf(id));
  };
  const nearestScrollport = (id: NodeId): NodeId | null => {
    let current = session.dom.nodes.get(id)?.parent ?? null;
    while (current !== null) {
      const node = session.dom.nodes.get(current);
      if (node === undefined || node.kind !== "element") break;
      if (isScrollportNode(current)) return current;
      current = node.parent;
    }
    return null;
  };
  const contentBorder = rectFromTree;
  const firstBorder = (tree: FragmentTree, id: NodeId): BorderBox => {
    const at = placementOf(tree, id);
    const first = at?.fragment.inlineBoxes?.[0]?.box.borderBox;
    return at === null || first === undefined ? contentBorder(tree, id) : projectRect(first, at.x, at.y);
  };
  const offsetOrigin = (tree: FragmentTree, id: NodeId): { x: number; y: number } => {
    const border = firstBorder(tree, id);
    const fragment = placementOf(tree, id)?.fragment;
    if (fragment === undefined || fragment.inlineBoxes !== undefined) return border;
    const { paddingBox, borderBox } = fragment.box;
    return { x: border.x + paddingBox.x - borderBox.x, y: border.y + paddingBox.y - borderBox.y };
  };
  function* layoutAncestors(tree: FragmentTree, node: NodeId): Iterable<NodeId> {
    const parents = fragmentParentsFor(tree);
    let fragmentId = nodeFragmentsFor(tree).get(node);
    let previous = node;
    while (fragmentId !== undefined) {
      fragmentId = parents.get(fragmentId);
      if (fragmentId === undefined) break;
      const fragment = tree.fragments.get(fragmentId);
      if (fragment === undefined || fragment.node === previous || fragment.paintStyle !== undefined) continue;
      if (session.dom.nodes.get(fragment.node)?.kind === "element") {
        previous = fragment.node;
        yield fragment.node;
      }
    }
  }
  const ancestorScroll = (id: NodeId, tree: FragmentTree | null): { top: number; left: number } => {
    let top = documentScrollY;
    let left = documentScrollX;
    if (tree !== null && elementScroll.size > 0) {
      for (const current of layoutAncestors(tree, id)) {
        const scroll = elementScroll.get(current);
        if (scroll === undefined) continue;
        const matrix = placementOf(tree, current)?.matrix;
        top += matrix === undefined ? scroll.top : matrix[1] * scroll.left + matrix[3] * scroll.top;
        left += matrix === undefined ? scroll.left : matrix[0] * scroll.left + matrix[2] * scroll.top;
      }
    }
    return { top, left };
  };
  const visualBorder = (
    tree: ReturnType<FineSession["layoutTree"]> | null,
    id: NodeId,
  ): { x: number; y: number; width: number; height: number; top: number; left: number; right: number; bottom: number } => {
    if (!tree) return rectFromTree(tree, id);
    const at = placementOf(tree, id);
    if (at === null) {
      return session.elementNamespace(id) === SVG_NAMESPACE
        ? boundingRangeRect(visualClientRects(tree, id)) : rectFromTree(tree, id, true);
    }
    if (at.fragment.inlineBoxes !== undefined) return boundingRangeRect(visualClientRects(tree, id));
    const content = projectRect(at.fragment.box.borderBox, at.x, at.y, at.matrix);
    const scroll = elementScroll.size ? ancestorScroll(id, tree) : undefined;
    const x = content.x - (scroll?.left ?? documentScrollX);
    const y = content.y - (scroll?.top ?? documentScrollY);
    return {
      x, y, width: content.width, height: content.height,
      top: y, left: x, right: x + content.width, bottom: y + content.height,
    };
  };
  function visualClientRects(tree: FragmentTree | null, id: NodeId): DOMRect[] {
    if (tree === null) return [];
    const at = placementOf(tree, id);
    if (at === null) {
      if (session.elementNamespace(id) !== SVG_NAMESPACE) return [];
      const measured = svgGeometry(id, tree);
      if (measured === undefined) return [];
      const root = placementOf(tree, measured.root);
      if (root === null) return [];
      const box = root.fragment.box.contentBox;
      const zoom = root.fragment.effectiveZoom ?? 1;
      const rect = projectRect({ x: px(box.x + measured.absolute.x * zoom), y: px(box.y + measured.absolute.y * zoom),
        width: px(measured.absolute.width * zoom), height: px(measured.absolute.height * zoom) }, root.x, root.y, root.matrix);
      const scroll = ancestorScroll(measured.root, tree);
      return [new DOMRect(rect.x - scroll.left, rect.y - scroll.top, rect.width, rect.height)];
    }
    const scroll = ancestorScroll(id, tree);
    const project = (box: Rect): DOMRect => {
      const { x, y, width, height } = projectRect(box, at.x, at.y, at.matrix);
      return new DOMRect(x - scroll.left, y - scroll.top, width, height);
    };
    return at.fragment.inlineBoxes === undefined ? [project(at.fragment.box.borderBox)] :
      at.fragment.inlineBoxes.map(({ box }) => project(box.borderBox));
  }
  const elementScrollport = (tree: FragmentTree, id: NodeId, projected = false): BorderBox | null => {
    const at = placementOf(tree, id);
    return at === null ? null : projectRect(at.fragment.box.paddingBox, at.x, at.y, projected ? at.matrix : undefined);
  };
  const scrollExtent = (
    tree: NonNullable<ReturnType<FineSession["layoutTree"]>>,
    id: NodeId,
  ): { width: number; height: number; clientWidth: number; clientHeight: number } => {
    if (isViewportScrollElement(id)) {
      const { width, height } = geometryViewport();
      const range = getDocumentScrollRange(tree);
      return {
        width: width + (range === undefined ? 0 : range.maxX - range.minX),
        height: height + (range === undefined ? 0 : range.maxY - range.minY),
        clientWidth: width,
        clientHeight: height,
      };
    }
    const fragmentId = nodeFragmentsFor(tree).get(id);
    const fragment = fragmentId === undefined ? undefined : tree.fragments.get(fragmentId);
    if (fragment === undefined) return { width: 0, height: 0, clientWidth: 0, clientHeight: 0 };
    const readStyle = geometryMode === "cached"
      ? (node: NodeId) => session.layoutProjectionStyle(tree, node) ?? styleOf(node)
      : styleOf;
    const style = readStyle(id);
    const { paddingBox: port } = fragment.box;
    const bounds = scrollableOverflowBounds(tree, fragment, readStyle);
    return {
      width: scrollsTowardLeft(style) ? port.x + port.width - bounds.x : bounds.x + bounds.width - port.x,
      height: scrollsTowardTop(style) ? port.y + port.height - bounds.y : bounds.y + bounds.height - port.y,
      clientWidth: port.width,
      clientHeight: port.height,
    };
  };
  const clampScroll = (id: NodeId, top: number, left: number, tree = resolveLayoutTree()): { top: number; left: number } => {
    if (tree === null) return { top: clampScrollOffset(top, 0, Infinity), left: clampScrollOffset(left, 0, Infinity) };
    const extent = scrollExtent(tree, id);
    const maxTop = Math.max(0, extent.height - extent.clientHeight);
    const maxLeft = Math.max(0, extent.width - extent.clientWidth);
    const style = styleOf(id);
    const leftward = scrollsTowardLeft(style);
    const upward = scrollsTowardTop(style);
    return {
      top: clampScrollOffset(top, upward ? -maxTop : 0, upward ? 0 : maxTop),
      left: clampScrollOffset(left, leftward ? -maxLeft : 0, leftward ? 0 : maxLeft),
    };
  };
  const pendingScroll = new Set<NodeId>();
  const enqueueScroll = (id: NodeId, dispatchScroll: () => void): void => {
    if (pendingScroll.has(id)) return;
    pendingScroll.add(id);
    (options.scheduleScroll ?? enqueueMicrotask)(() => {
      pendingScroll.delete(id);
      dispatchScroll();
    });
  };
  type ScrollPosition = { readonly top: number; readonly left: number };
  type ScrollResult = { interrupted: boolean };
  const commitElementScroll = (id: NodeId, next: ScrollPosition): void => {
    const prev = elementScroll.get(id) ?? { top: 0, left: 0 };
    if (next.top === prev.top && next.left === prev.left) return;
    if (next.top !== 0 || next.left !== 0) elementScroll.set(id, next);
    else elementScroll.delete(id);
    elementScrollSnapshot = new Map([...elementScroll].map(([node, offset]) => [node, { x: offset.left, y: offset.top }]));
    scrollRevision += 1;
    onScrollOffset();
    enqueueScroll(id, () => dispatch(id, platformEvent("scroll", {})));
  };
  const elementScrollOffset = (id: NodeId): { top: number; left: number } =>
    isViewportScrollElement(id) ? { top: documentScrollY, left: documentScrollX } : elementScroll.get(id) ?? { top: 0, left: 0 };
  const commitDocumentScroll = (x: number, y: number): void => {
    if (x === documentScrollX && y === documentScrollY) return;
    documentScrollX = x;
    documentScrollY = y;
    scrollRevision += 1;
    onScrollOffset();
    enqueueScroll(session.dom.root, () => {
      dispatch(session.dom.root, platformEvent("scroll", { bubbles: true }));
    });
  };
  let viewportStyleKey: string | undefined;
  let documentScrollGeometry: {
    readonly key: string;
    readonly range: ReturnType<typeof viewportScrollRange>;
  } | undefined;
  const scrollGeometryKey = (width: number, height: number) =>
    `${session.projectionEpoch}/${session.uiEpoch}/${session.mediaEpoch}/${session.fontRevision}/${session.stylesheetRevision}/${session.embeddedContentRevision}/${width}/${height}`;
  const getDocumentScrollRange = (layoutTree?: FragmentTree): ReturnType<typeof viewportScrollRange> | undefined => {
    const { width, height } = geometryViewport();
    const key = scrollGeometryKey(width, height);
    if (documentScrollGeometry?.key === key) return documentScrollGeometry.range;
    const tree = layoutTree ?? resolveLayoutTree();
    if (tree === null) return undefined;
    const html = rootHtmlId();
    const compute = (id: NodeId) => session.layoutProjectionStyle(tree, id) ?? styleOf(id) ?? session.computed(id);
    const range = viewportScrollRange(tree, compute, html === undefined ? null : compute(html), { width, height });
    documentScrollGeometry = { key, range };
    return range;
  };
  const scrollDimension = (id: NodeId, axis: "width" | "height"): number => {
    if (geometryMode === "cached" && isViewportScrollElement(id)) {
      const range = getDocumentScrollRange();
      if (!range) return 0;
      const { width, height } = geometryViewport();
      return Math.round(axis === "width" ? width + range.maxX - range.minX : height + range.maxY - range.minY);
    }
    const tree = resolveLayoutTree();
    return tree ? Math.round(scrollExtent(tree, id)[axis] / scrollZoom(id, tree)) : 0;
  };
  const clampDocumentScroll = (x: number, y: number, layoutTree?: FragmentTree): ScrollPosition => {
    if (x === 0 && y === 0) return { left: 0, top: 0 };
    const range = getDocumentScrollRange(layoutTree);
    if (range !== undefined) {
      return { left: clampScrollOffset(x, range.minX, range.maxX), top: clampScrollOffset(y, range.minY, range.maxY) };
    }
    const html = rootHtmlId();
    const style = html === undefined ? null : styleOf(html);
    const leftward = scrollsTowardLeft(style);
    const upward = scrollsTowardTop(style);
    return {
      left: clampScrollOffset(x, leftward ? -Infinity : 0, leftward ? 0 : Infinity),
      top: clampScrollOffset(y, upward ? -Infinity : 0, upward ? 0 : Infinity),
    };
  };

  interface SmoothScroll {
    readonly from: ScrollPosition;
    readonly to: ScrollPosition;
    readonly duration: number;
    readonly resolve: (interrupted: boolean) => void;
    start?: number;
  }
  const smoothScrolls = new Map<NodeId, SmoothScroll>();
  const pendingScrollEnd = new Set<NodeId>();
  const enqueueScrollEnd = (id: NodeId): void => {
    if (pendingScrollEnd.has(id)) return;
    pendingScrollEnd.add(id);
    (options.scheduleScroll ?? enqueueMicrotask)(() => {
      pendingScrollEnd.delete(id);
      const isDocument = id === session.dom.root;
      dispatch(id, platformEvent("scrollend", { bubbles: isDocument }));
    });
  };
  const interruptScroll = (id: NodeId): void => {
    const active = smoothScrolls.get(id);
    if (active !== undefined) {
      smoothScrolls.delete(id);
      active.resolve(true);
    }
  };
  const applyScroll = (id: NodeId, position: ScrollPosition): void => {
    if (id === session.dom.root) commitDocumentScroll(position.left, position.top);
    else commitElementScroll(id, position);
  };
  const readScroll = (id: NodeId): ScrollPosition =>
    id === session.dom.root ? { left: documentScrollX, top: documentScrollY } : elementScrollOffset(id);
  const scheduleSmoothFrame = options.scheduleFrame ??
    ((callback: (now: number) => void) => { setTimeout(() => callback(performance.now()), 16); });
  const scrollEasing = parseEasing("ease-in-out");
  const advanceScrolls = (now: number): void => {
    for (const [id, scroll] of smoothScrolls) {
      if (id !== session.dom.root && !session.isDocumentAttached(id)) {
        interruptScroll(id);
        continue;
      }
      scroll.start ??= now;
      const progress = Math.min(1, (now - scroll.start) / scroll.duration);
      const eased = sampleEasing(scrollEasing, progress);
      applyScroll(id, {
        left: Math.round(scroll.from.left + (scroll.to.left - scroll.from.left) * eased),
        top: Math.round(scroll.from.top + (scroll.to.top - scroll.from.top) * eased),
      });
      if (progress === 1) {
        smoothScrolls.delete(id);
        enqueueScrollEnd(id);
        scroll.resolve(false);
      }
    }
    if (smoothScrolls.size > 0) scheduleSmoothFrame(advanceScrolls);
    else smoothFramePending = false;
  };
  let smoothFramePending = false;
  const scrollContainerTo = (
    target: NodeId, offset: ScrollPosition, behavior: ScrollBehavior, tree?: FragmentTree,
  ): { position: ScrollPosition; completion?: Promise<boolean> } => {
    const id = isViewportScrollElement(target) ? session.dom.root : target;
    const from = readScroll(id);
    if (id !== session.dom.root && !isScrollportNode(id)) return { position: from };
    const to = id === session.dom.root
      ? clampDocumentScroll(offset.left, offset.top, tree)
      : clampScroll(id, offset.top, offset.left, tree);
    interruptScroll(id);
    if (from.left === to.left && from.top === to.top) return { position: to };
    const styled = id === session.dom.root ? rootHtmlId() : id;
    const smooth = behavior === "smooth" || (behavior === "auto" && styled !== undefined && styleOf(styled)?.["scrollBehavior"] === "smooth");
    if (!smooth) {
      applyScroll(id, to);
      enqueueScrollEnd(id);
      return { position: to };
    }
    const duration = Math.min(420, Math.max(180, Math.sqrt(Math.hypot(from.left - to.left, from.top - to.top)) * 12));
    const completion = new RealmPromise<boolean>((resolve) => {
      smoothScrolls.set(id, { from, to, duration, resolve });
    });
    if (!smoothFramePending) {
      smoothFramePending = true;
      scheduleSmoothFrame(advanceScrolls);
    }
    return { position: to, completion };
  };
  const enumValue = <T extends string>(value: unknown, choices: readonly T[], fallback: T): T => {
    if (value === undefined) return fallback;
    const text = coerceGuestString(value) as T;
    if (!choices.includes(text)) throw new RealmTypeError(`Invalid scroll option '${text}'`);
    return text;
  };
  const scrollBehavior = (value: unknown): ScrollBehavior => enumValue(value, ["auto", "instant", "smooth"], "auto");
  const scrollResult = (interrupted: boolean): ScrollResult =>
    Object.assign(Object.create(realmObjectPrototype) as object, { interrupted });
  const finishScrolls = (pending: readonly Promise<boolean>[]): Promise<ScrollResult> =>
    pending.length === 0 ? RealmPromise.resolve(scrollResult(false))
      : RealmPromise.all(pending).then((results) => scrollResult(results.includes(true)));
  const scrollPromise = (run: () => Promise<ScrollResult>): Promise<ScrollResult> =>
    new RealmPromise((resolve) => { resolve(run()); });
  const scrollToPosition = (id: NodeId, relative: boolean, x?: unknown, y?: unknown): Promise<ScrollResult> =>
    scrollPromise(() => {
      const dictionary = (typeof x === "object" && x !== null || typeof x === "function")
        ? x as { left?: unknown; top?: unknown; behavior?: unknown } : undefined;
      const behavior = scrollBehavior(dictionary?.behavior);
      const left = dictionary === undefined ? x : dictionary.left;
      const top = dictionary === undefined ? y : dictionary.top;
      const from = readScroll(id);
      const zoom = scrollZoom(id);
      const next = {
        left: relative ? from.left + axisLength(left) * zoom : left === undefined ? from.left : axisLength(left) * zoom,
        top: relative ? from.top + axisLength(top) * zoom : top === undefined ? from.top : axisLength(top) * zoom,
      };
      const { completion } = scrollContainerTo(id, next, behavior);
      return finishScrolls(completion === undefined ? [] : [completion]);
    });
  const scrollWindowTo = (x?: unknown, y?: unknown): Promise<ScrollResult> => scrollToPosition(session.dom.root, false, x, y);
  const scrollBoxIntoView = (tree: FragmentTree, id: NodeId, request: ScrollIntoViewRequest, nearest: boolean): Promise<ScrollResult> => {
    const { behavior, block, inline, style: targetStyle } = request;
    const target = { ...request.rect };
    const pending: Promise<boolean>[] = [];
    for (const ancestor of layoutAncestors(tree, id)) {
      const style = styleOf(ancestor);
      if (isScrollportNode(ancestor)) {
        const at = placementOf(tree, ancestor);
        const port = elementScrollport(tree, ancestor, true);
        if (port !== null) {
          const matrix = at?.matrix;
          const inverse = matrix === undefined ? undefined : invertMatrix(matrix);
          if (inverse === null) continue;
          const project = (left: number, top: number) => ({
            x: matrix === undefined ? left : matrix[0] * left + matrix[2] * top,
            y: matrix === undefined ? top : matrix[1] * left + matrix[3] * top,
          });
          const previous = elementScrollOffset(ancestor);
          const current = project(previous.left, previous.top);
          const delta = scrollIntoViewDelta(target, { ...port, x: port.x + current.x, y: port.y + current.y },
            targetStyle, style, block, inline);
          const left = inverse === undefined ? delta.x : inverse[0] * delta.x + inverse[2] * delta.y;
          const top = inverse === undefined ? delta.y : inverse[1] * delta.x + inverse[3] * delta.y;
          const { position, completion } = scrollContainerTo(ancestor,
            { top: previous.top + top, left: previous.left + left }, behavior, tree);
          if (completion !== undefined) pending.push(completion);
          const next = project(position.left, position.top);
          target.x -= next.x;
          target.y -= next.y;
          if (nearest) return finishScrolls(pending);
        }
      }
      if (style?.["position"] === "fixed") return finishScrolls(pending);
    }
    const html = rootHtmlId();
    const { width, height } = geometryViewport();
    const delta = scrollIntoViewDelta(target, { x: documentScrollX, y: documentScrollY, width, height },
      targetStyle, html === undefined ? null : styleOf(html), block, inline);
    const { position, completion } = scrollContainerTo(session.dom.root,
      { left: documentScrollX + delta.x, top: documentScrollY + delta.y }, behavior, tree);
    if (completion !== undefined) pending.push(completion);
    if (!nearest) {
      const x = Math.max(0, target.x - position.left);
      const y = Math.max(0, target.y - position.top);
      const right = Math.min(width, target.x + target.width - position.left);
      const bottom = Math.min(height, target.y + target.height - position.top);
      if (right >= x && bottom >= y) {
        const parent = session.scrollIntoViewInParent({ ...request, rect: { x, y, width: right - x, height: bottom - y } });
        if (parent !== undefined) pending.push(parent);
      }
    }
    return finishScrolls(pending);
  };
  const scrollElementIntoView = (id: NodeId, arg: unknown): Promise<ScrollResult> =>
    scrollPromise(() => {
      const options = (typeof arg === "object" && arg !== null || typeof arg === "function")
        ? arg as { block?: unknown; inline?: unknown; container?: unknown; behavior?: unknown } : undefined;
      const alignments: readonly ScrollAlignment[] = ["start", "center", "end", "nearest"];
      const behavior = scrollBehavior(options?.behavior);
      const block = enumValue(options?.block, alignments, arg != null && !arg ? "end" : "start");
      const nearest = enumValue(options?.container, ["all", "nearest"], "all") === "nearest";
      const inline = enumValue(options?.inline, alignments, "nearest");
      const tree = layoutForNode(id);
      if (tree === null) return finishScrolls([]);
      const target = viewportBorder(tree, id, true);
      const targetStyle = styleOf(id);
      if (target === null || targetStyle?.["position"] === "fixed") return finishScrolls([]);
      return scrollBoxIntoView(tree, id, { rect: target, style: targetStyle, behavior, block, inline }, nearest);
    });
  session.setEmbeddedTargetScroller((owner, request) => {
    const tree = layoutForNode(owner);
    if (tree === null || styleOf(owner)?.["position"] === "fixed") return RealmPromise.resolve(false);
    const at = placementOf(tree, owner);
    if (at === null) return RealmPromise.resolve(false);
    const box = at.fragment.box.contentBox;
    const target: Rect = { x: px(box.x + request.rect.x), y: px(box.y + request.rect.y),
      width: px(request.rect.width), height: px(request.rect.height) };
    const rect = projectRect(target, at.x, at.y, at.matrix);
    return scrollBoxIntoView(tree, owner, { ...request, rect }, false).then(({ interrupted }) => interrupted);
  });
  const scrollToFragment = (target: FragmentTarget): void => {
    if (target === "top") void scrollWindowTo({ left: 0, top: 0 });
    if (typeof target !== "number") return;
    void scrollElementIntoView(target, { block: "start", inline: "nearest" });
    const focus = isFocusable(target) ? target : null;
    setFocused(focus, focus !== null && (hadKeyboardEvent || showsFocusOnPointer(focus)));
    sequentialFocusStart = target;
  };
  const ownerSvg = (id: NodeId): DomNode | undefined => {
    let parent = session.dom.nodes.get(id)?.parent;
    while (parent != null) {
      const node = session.dom.nodes.get(parent);
      if (node?.namespaceURI !== SVG_NAMESPACE || isSvgForeignObject(node)) return undefined;
      if (node.tag === "svg") return node;
      parent = node?.parent;
    }
    return undefined;
  };
  const svgUserViewport = (id: NodeId, tree: FragmentTree | null): { width: number; height: number } => {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return geometryViewport();
    const view = svgViewBox(node);
    if (view !== undefined) return { width: view[2], height: view[3] };
    const box = tree === null ? undefined : placementOf(tree, id)?.fragment.box.contentBox;
    if (box !== undefined) {
      const zoom = effectiveZoom(styleOf(id));
      return { width: box.width / zoom, height: box.height / zoom };
    }
    const owner = ownerSvg(id);
    const parent = owner === undefined ? geometryViewport() : svgUserViewport(owner.id, tree);
    const style = styleOf(id);
    return style === null ? parent : svgGeometryViewport(node, style, parent);
  };
  const svgImageDimensions = (id: NodeId, style: ComputedStyle, viewport: { width: number; height: number }): { width: number; height: number } => {
    const state = session.imageState(id);
    return svgImageUsedSize(style, viewport, state?.broken === true ? undefined : state?.intrinsicSize);
  };
  type SvgGeometry = { root: NodeId; local: Rect; absolute: Rect };
  const svgGeometryCache = new WeakMap<FragmentTree, { revision: string; values: Map<NodeId, SvgGeometry | undefined> }>();
  const svgGeometry = (id: NodeId, tree: FragmentTree | null): SvgGeometry | undefined => {
    if (tree === null) return computeSvgGeometry(id, null);
    const revision = `${session.geometryEpoch}/${session.styleEffectRevision}/${session.uiEpoch}/${session.mediaEpoch}/${mutations}`;
    let cache = svgGeometryCache.get(tree);
    if (cache?.revision !== revision) {
      cache = { revision, values: new Map() };
      svgGeometryCache.set(tree, cache);
    }
    if (!cache.values.has(id)) cache.values.set(id, computeSvgGeometry(id, tree));
    return cache.values.get(id);
  };
  const computeSvgGeometry = (id: NodeId, tree: FragmentTree | null): SvgGeometry | undefined => {
    const node = session.dom.nodes.get(id);
    if (node?.namespaceURI !== SVG_NAMESPACE || styleOf(id)?.display === "none") return undefined;
    let root = node.tag === "svg" ? node : ownerSvg(id);
    if (root === undefined) return undefined;
    let outer: DomNode | undefined;
    while ((outer = ownerSvg(root.id)) !== undefined && session.dom.nodes.get(root.parent!)?.namespaceURI === SVG_NAMESPACE) root = outer;
    const box = tree === null ? undefined : placementOf(tree, root.id)?.fragment.box.contentBox;
    const zoom = effectiveZoom(styleOf(root.id));
    const width = box === undefined ? svgLength(root.attrs?.get("width"))?.value ?? 300 : box.width / zoom;
    const height = box === undefined ? svgLength(root.attrs?.get("height"))?.value ?? 150 : box.height / zoom;
    const rootBox = { x: px(0), y: px(0), width: px(width), height: px(height) };
    const targetId = root.id === id ? "" : node.attrs?.get("id") || `shia-svg-geometry-${id}-${randomUUID()}`;
    const rootId = root.id;
    const attributesFor = (current: DomNode): Map<string, string> => {
      const style = styleOf(current.id);
      if (style === null) return new Map();
      const owner = ownerSvg(current.id);
      const viewport = owner === undefined ? rootBox : svgUserViewport(owner.id, tree);
      const attrs = svgComputedAttributes(current, style, current.id === rootId, viewport);
      if (isSvgImageElement(current)) {
        const size = svgImageDimensions(current.id, style, viewport);
        attrs.set("width", String(size.width));
        attrs.set("height", String(size.height));
      }
      return attrs;
    };
    const useNative = width > 0 && height > 0 && !isSvgImageElement(node) && !isSvgForeignObject(node);
    const source = useNative ? serializeSvgImage(session.dom, root, width, height, 1, styleOf, (src, owner) => {
      const child = owner === undefined ? undefined : session.dom.nodes.get(owner);
      const url = child === undefined ? src : simpleImageUrl(child);
      return url === undefined ? undefined : decodeDataUrl(url) ?? (child === undefined ? undefined : options.readCachedImage?.(url, child)?.bytes);
    }, session.fontScope, rootId === id ? undefined : { node: id, id: targetId }) : undefined;
    const measured = source === undefined ? undefined : measureSvg(source.bytes, targetId, width, height, source.fonts);
    if (id === rootId && measured !== undefined) {
      const viewport = svgViewport(root, rootBox);
      const inverse = invertMatrix(viewport.transform);
      return { root: rootId, local: inverse === null ? measured.local : projectRect(measured.absolute, 0, 0, inverse), absolute: measured.absolute };
    }
    if (measured !== undefined && node.tag !== "svg" && !isSvgImageElement(node)) return { root: rootId, ...measured };
    if (!isSvgForeignObject(node) && !isSvgImageElement(node) && node.tag !== "svg") return undefined;
    let viewport = svgViewport(root, rootBox);
    let transform = viewport.transform;
    const chain: DomNode[] = [];
    for (let current: DomNode | undefined = node; current !== undefined && current.id !== rootId;
      current = current.parent === null ? undefined : session.dom.nodes.get(current.parent)) chain.push(current);
    const geometryBox = (current: DomNode, nested: boolean): Rect => {
      const css = attributesFor(current);
      const style = styleOf(current.id);
      const image = style !== null && isSvgImageElement(current) ? svgImageDimensions(current.id, style, viewport) : undefined;
      const length = (name: string, basis: number): number => {
        const parsed = svgLength(css.get(name) ?? current.attrs?.get(name));
        if (parsed !== undefined) return parsed.unit === "%" ? parsed.value * basis / 100 : parsed.value;
        if (name === "width" || name === "height") return nested ? basis : current.id === id ? measured?.local[name] ?? 0 : 0;
        return 0;
      };
      return { x: px(length("x", viewport.width)), y: px(length("y", viewport.height)),
        width: px(image?.width ?? Math.max(0, length("width", viewport.width))), height: px(image?.height ?? Math.max(0, length("height", viewport.height))) };
    };
    for (const current of chain.reverse()) {
      if (styleOf(current.id)?.display === "none") return undefined;
      transform = mulMatrix(transform, svgTransform(current));
      if (current.tag === "svg") {
        const nested = svgViewport(current, geometryBox(current, true));
        transform = mulMatrix(transform, nested.transform);
        viewport = nested;
      }
    }
    if (node.tag === "svg") {
      const inverse = invertMatrix(transform);
      if (measured === undefined || inverse === null) return undefined;
      return { root: rootId, local: projectRect(measured.absolute, 0, 0, inverse), absolute: measured.absolute };
    }
    const local = geometryBox(node, false);
    return { root: rootId, local, absolute: projectRect(local, 0, 0, transform) };
  };
  const svgLengthUnits = ["", "%", "em", "ex", "px", "cm", "mm", "in", "pt", "pc"];
  const parseReflectedSvgLength = (text: string): { value: number; unit: string } | undefined => {
    const match = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)(%|[a-z]*)$/i.exec(text.trim());
    if (match === null || !Number.isFinite(Number(match[1])) || !svgLengthUnits.includes(match[2]!.toLowerCase())) return undefined;
    return { value: Number(match[1]), unit: match[2]!.toLowerCase() };
  };
  const reflectedSvgLength = (id: NodeId, attribute: string): object => {
    const nonnegative = ["width", "height", "r", "rx", "ry"].includes(attribute);
    const defaultValue = session.dom.nodes.get(id)?.tag === "svg" && (attribute === "width" || attribute === "height") ? { value: 100, unit: "%" } : { value: 0, unit: "" };
    const read = () => {
      const raw = session.dom.nodes.get(id)?.attrs?.get(attribute);
      const parsed = raw === undefined ? undefined : parseReflectedSvgLength(raw);
      return parsed === undefined || nonnegative && parsed.value < 0 ? defaultValue : parsed;
    };
    const unitScale = (unit: string): number => {
      if (unit === "%") {
        const owner = ownerSvg(id);
        const viewport = owner === undefined ? geometryViewport() : svgUserViewport(owner.id, layoutForNode(id));
        if (attribute === "r") return Math.hypot(viewport.width, viewport.height) / Math.SQRT2 / 100;
        return (["y", "cy", "ry", "height", "y1", "y2"].includes(attribute) ? viewport.height : viewport.width) / 100;
      }
      if (unit === "em" || unit === "ex") return (styleOf(id)?.fontSize ?? 16) / (unit === "ex" ? 2 : 1);
      return ({ cm: 96 / 2.54, mm: 96 / 25.4, in: 96, pt: 96 / 72, pc: 16 } as Record<string, number>)[unit] ?? 1;
    };
    const userValue = (): number => { const { value, unit } = read(); return value * unitScale(unit); };
    const serialize = (): string => { const { value, unit } = read(); return `${value}${unit}`; };
    const valueUnit = (type: unknown): string => {
      const unit = svgLengthUnits[Number(type) - 1];
      if (unit === undefined) throw new DOMException("Invalid SVG length unit", "NotSupportedError");
      return unit;
    };
    const lengthObject = (readonly: boolean): object => {
      const write = (text: string): void => {
        if (readonly) throw new DOMException("The animated length is read-only", "NoModificationAllowedError");
        if (parseReflectedSvgLength(text) === undefined) throw new DOMException("Invalid SVG length", "SyntaxError");
        session.setAttribute(id, attribute, text);
        mutations += 1;
      };
      const setUserValue = (value: number, unit: string): void => {
        const scale = unitScale(unit);
        write(scale === 0 ? `${value}` : `${value / scale}${unit}`);
      };
      const length = {
        get unitType() { return svgLengthUnits.indexOf(read().unit) + 1; },
        get value() { return userValue(); },
        set value(value: number) { setUserValue(Number(value), read().unit); },
        get valueInSpecifiedUnits() { return read().value; },
        set valueInSpecifiedUnits(value: number) { write(`${Number(value)}${read().unit}`); },
        get valueAsString() { return serialize(); },
        set valueAsString(value: string) { write(String(value)); },
        newValueSpecifiedUnits(type: unknown, value: unknown) { write(`${Number(value)}${valueUnit(type)}`); },
        convertToSpecifiedUnits(type: unknown) { setUserValue(userValue(), valueUnit(type)); },
      };
      Object.setPrototypeOf(length, SVGLengthCtor.prototype as object);
      return length;
    };
    const baseVal = lengthObject(false);
    const animVal = lengthObject(true);
    const animated = { get baseVal() { return baseVal; }, get animVal() { return animVal; } };
    Object.setPrototypeOf(animated, SVGAnimatedLengthCtor.prototype as object);
    return animated;
  };
  if (profileGeom) {
    process.once("exit", () => {
      console.error(
        `[profile] script.geom gBCR=${gBcrCalls} layoutFull=${gBcrLayoutFulls} gCS=${gCsCalls} cascade=${gCsCascade} mode=${geometryMode}`,
      );
    });
  }

  interface ActiveAnimation {
    readonly nodeId: NodeId;
    readonly handle: Animation;
    readonly cssName: string | undefined;
    targetNodeId: NodeId | null;
    effect: AnimationEffect;
    cssTimeline?: CssAnimationTimeline;
    scrollEffect?: ScrollEffect;
    scrollTimelineObject?: ScrollTimeline;
    timelineKey?: string;
    namedTreeScope?: NodeId;
    namedBindingKey?: string;
    namedKeyframes?: ScrollEffect["resolveKeyframes"];
    pendingScrollPause?: boolean;
    effectObject?: KeyframeEffect | null;
    effectReplaced?: boolean;
    keyframesOverridden?: boolean;
    compositeOverridden?: boolean;
    readyPromise?: AnimationPromise;
    finishedPromise?: AnimationPromise;
    rangeStart: string;
    rangeEnd: string;
    startTime: number | null;
    holdTime: number;
    state: "idle" | "running" | "paused" | "finished";
  }
  interface AnimationPromise {
    readonly promise: Promise<object>;
    readonly resolve: () => void;
    readonly reject: () => void;
    settled: boolean;
  }
  type ProgressTimeline = Extract<CssAnimationTimeline, { kind: "scroll" | "view" }>;
  interface ScrollEffect {
    readonly timeline: ProgressTimeline;
    readonly sourceNode?: NodeId | null;
    rangeStart: string;
    rangeEnd: string;
    readonly resolveKeyframes?: (geometry: TimelineGeometry, start: number, end: number) => AnimationEffect;
    keyframeGeometry?: string;
    sampledTime: number | null;
    geometry?: TimelineGeometry;
    attachmentStart?: number;
    attachmentEnd?: number;
  }
  interface CssAnimationInstance {
    readonly animation: ActiveAnimation;
    readonly rule: KeyframesRule;
    readonly sourceUrl: string | undefined;
    readonly timing: string;
    readonly paused: boolean;
  }
  type CssAnimationPhase = "idle" | "before" | "active" | "after";
  type CssAnimationNotice = "animationstart" | "animationiteration" | "animationend" | "animationcancel";
  const animations = new Map<NodeId, Set<ActiveAnimation>>();
  const cssAnimations = new Map<NodeId, { readonly base: ComputedStyle; readonly instances: readonly CssAnimationInstance[] }>();
  const stylePausedAnimations = new Set<NodeId>();
  const runningAnimations = new Set<ActiveAnimation>();
  const scrollAnimations = new Set<ActiveAnimation>();
  let sampledScrollGeneration = "";
  const cssAnimationSamples = new WeakMap<ActiveAnimation, { readonly phase: CssAnimationPhase; readonly iteration: number }>();
  const pendingCssAnimationSamples = new Map<ActiveAnimation, number | undefined>();
  const cssAnimationNotices: { readonly animation: ActiveAnimation; readonly type: CssAnimationNotice; readonly elapsedTime: number }[] = [];
  const animationTime = options.animationTime ?? (() => 0);
  const numericCss = cssUnitValues(message => new RealmTypeError(message));
  const CSSUnitValue = numericCss.CSSUnitValue;
  const percent = (value: number): CSSUnitValueLike => new CSSUnitValue(value, "percent");
  let documentAnimationTime = animationTime();
  type TimelineClock = number | CSSUnitValueLike | null;
  const timelineTimes = new WeakMap<object, { time: () => TimelineClock; duration: () => TimelineClock }>();
  class AnimationTimeline {
    constructor() {
      if (new.target === AnimationTimeline) throw new RealmTypeError("Illegal constructor");
    }

    get currentTime(): TimelineClock {
      const clock = timelineTimes.get(this);
      if (clock === undefined) throw new RealmTypeError("Illegal invocation");
      return clock.time();
    }
    get duration(): TimelineClock {
      const clock = timelineTimes.get(this);
      if (clock === undefined) throw new RealmTypeError("Illegal invocation");
      return clock.duration();
    }
  }
  class DocumentTimeline extends AnimationTimeline {
    constructor(init: { originTime?: number } = {}) {
      super();
      const origin = Number(init?.originTime ?? 0);
      if (!Number.isFinite(origin)) throw new RealmTypeError("Expected a finite timeline origin");
      timelineTimes.set(this, { time: () => options.documentView?.() === null ? null : documentAnimationTime - origin, duration: () => null });
    }
  }
  const documentTimeline = new DocumentTimeline();
  const transitionTarget = (id: NodeId): object => makeElementCached(id);
  const invalidateAnimatedStyles = (nodes: readonly NodeId[], paintOnly = false): void => {
    session.invalidateStyleEffects(nodes, paintOnly);
    mutations += 1;
  };
  const animationPaintOnly = (animation: ActiveAnimation): boolean =>
    animation.targetNodeId !== null && isHtmlElement(session.dom.nodes.get(animation.targetNodeId)) && animation.effect.tracks.length > 0 &&
    animation.effect.tracks.every(track => track.def.name === "opacity");
  const activeDuration = (effect: AnimationEffect): number => effect.durationMs === 0 ? 0 : effect.durationMs * effect.iterations;
  const animationEnd = ({ effect }: ActiveAnimation): number => Math.max(0, effect.delayMs + activeDuration(effect));
  const fillsAfter = ({ effect }: ActiveAnimation): boolean => effect.fill === "forwards" || effect.fill === "both";
  const animationCurrentTime = (animation: ActiveAnimation, now: number): number =>
    animation.startTime === null ? animation.holdTime : Math.min(now - animation.startTime, animationEnd(animation));
  const sourceForTimeline = (tree: FragmentTree, id: NodeId, timeline: ProgressTimeline): NodeId | undefined => {
    const root = rootElementId();
    if (timeline.kind === "scroll" && timeline.source === "self") return id;
    if (timeline.kind === "scroll" && timeline.source === "root") return scrollingElementId() ?? root;
    return [...layoutAncestors(tree, id)].find(isScrollportNode) ?? scrollingElementId() ?? root;
  };
  const scrollEffectGeometry = (tree: FragmentTree, id: NodeId, timeline: ProgressTimeline): TimelineGeometry | null => {
    const root = rootElementId();
    const view = timeline.kind === "view";
    const source = sourceForTimeline(tree, id, timeline);
    if (source === undefined || !nodeFragmentsFor(tree).has(source)) return null;
    const rootPort = source === root || isViewportScrollElement(source);
    const sourceStyle = session.layoutProjectionStyle(tree, source) ?? styleOf(source);
    const vertical = /^(?:vertical|sideways)/.test(String(sourceStyle?.["writingMode"]));
    const horizontal = timeline.axis === "x" || (timeline.axis === "block" ? vertical : timeline.axis === "inline" && !vertical);
    const axis = horizontal ? "overflowX" : "overflowY";
    if (!rootPort && !scrollsOnAxis(userScrollOverflow(sourceStyle, axis))) return null;
    const offset = rootPort ? { left: documentScrollX, top: documentScrollY } : elementScrollOffset(source);
    const reverse = horizontal ? scrollsTowardLeft(sourceStyle) : scrollsTowardTop(sourceStyle);
    const axisOffset = Math.abs(horizontal ? offset.left : offset.top);
    const extent = scrollExtent(tree, rootPort ? scrollingElementId() ?? source : source);
    const maximum = horizontal ? extent.width - extent.clientWidth : extent.height - extent.clientHeight;
    if (!(maximum > 0)) return null;
    const viewport = geometryViewport();
    const style = session.layoutProjectionStyle(tree, id) ?? styleOf(id);
    const rootStyle = root === undefined ? undefined : session.layoutProjectionStyle(tree, root) ?? styleOf(root) ?? undefined;
    const context = { ...viewport, zoom: layoutZoom(tree, id), fontSize: style?.fontSize ?? 16, rootFontSize: rootStyle?.fontSize ?? 16 };
    if (!view) return { offset: axisOffset, maximum, context };
    const rect = viewportBorder(tree, id);
    const port = rootPort ? { x: 0, y: 0, width: viewport.width, height: viewport.height } : elementScrollport(tree, source);
    if (rect === null || port === null) return null;
    const room = horizontal ? port.width : port.height;
    const width = horizontal ? rect.width : rect.height;
    const leading = horizontal ? rect.x - port.x : rect.y - port.y;
    const start = reverse ? room - leading - width : leading;
    const inset = (index: number, defaultProperty: string): number => {
      const value = timeline.insets[index] ?? timeline.insets[0] ?? "auto";
      if (value !== "auto") return timelineLength(value, room, context) ?? 0;
      if (sourceStyle === null) return 0;
      return timelineLength(serializeUnresolvedLength(sourceStyle[defaultProperty]), room,
        { ...context, zoom: layoutZoom(tree, source), fontSize: sourceStyle.fontSize }) ?? 0;
    };
    const startPadding = horizontal ? reverse ? "scrollPaddingRight" : "scrollPaddingLeft" : reverse ? "scrollPaddingBottom" : "scrollPaddingTop";
    const endPadding = horizontal ? reverse ? "scrollPaddingLeft" : "scrollPaddingRight" : reverse ? "scrollPaddingTop" : "scrollPaddingBottom";
    const firstEdge = inset(0, startPadding);
    const lastEdge = room - inset(1, endPadding);
    return { offset: axisOffset, maximum, context, view: { firstEntering: start - lastEdge,
      lastEntering: start + width - lastEdge, firstExiting: start - firstEdge, lastExiting: start + width - firstEdge } };
  };
  interface ProgressTimelineState {
    readonly node: NodeId | null;
    readonly timeline: ProgressTimeline;
  }
  const timelineStates = new WeakMap<object, ProgressTimelineState>();
  const progressState = (value: object): ProgressTimelineState => {
    const state = timelineStates.get(value);
    if (state === undefined) throw new RealmTypeError("Illegal invocation");
    return state;
  };
  const timelineGeometry = (state: ProgressTimelineState): TimelineGeometry | null => {
    if (state.node === null || !session.isDocumentAttached(state.node)) return null;
    const tree = resolveLayoutTree();
    return tree === null ? null : scrollEffectGeometry(tree, state.node, state.timeline);
  };
  const progressPercent = (geometry: TimelineGeometry, offset: number): number | null => {
    const lower = geometry.view?.firstEntering ?? 0;
    const upper = geometry.view?.lastExiting ?? geometry.maximum;
    return upper === lower ? null : 100 * (offset - lower) / (upper - lower);
  };
  const setProgressTimeline = (object: ScrollTimeline, state: ProgressTimelineState): void => {
    timelineStates.set(object, state);
    timelineTimes.set(object, { duration: () => percent(100), time: () => {
      const geometry = timelineGeometry(state);
      const value = geometry === null ? null : progressPercent(geometry, geometry.offset);
      return value === null ? null : percent(value);
    } });
  };
  const timelineAxis = (axis: unknown): ProgressTimeline["axis"] => {
    const value = axis === undefined ? "block" : coerceGuestString(axis);
    if (value !== "block" && value !== "inline" && value !== "x" && value !== "y") throw new RealmTypeError("Invalid timeline axis");
    return value;
  };
  const sourceElement = (value: unknown): NodeId | null => {
    if (value === null) return null;
    const id = idFromWrapper(value);
    if (id === undefined || session.dom.nodes.get(id)?.kind !== "element") throw new RealmTypeError("Expected a timeline source element");
    return id;
  };
  class ScrollTimeline extends AnimationTimeline {
    constructor(init: { source?: unknown; axis?: unknown } = {}) {
      super();
      const node = init?.source === undefined ? scrollingElementId() ?? null : sourceElement(init.source);
      setProgressTimeline(this, { node, timeline: { kind: "scroll", source: "self", axis: timelineAxis(init?.axis) } });
    }

    get source(): object | null {
      const state = progressState(this);
      if (state.node === null) return null;
      if (state.timeline.kind === "scroll" && state.timeline.source === "self") return makeElementCached(state.node);
      const tree = resolveLayoutTree();
      const source = tree === null ? undefined : sourceForTimeline(tree, state.node, state.timeline);
      return source === undefined ? null : makeElementCached(source);
    }
    get axis(): ProgressTimeline["axis"] { return progressState(this).timeline.axis; }
  }
  class ViewTimeline extends ScrollTimeline {
    constructor(init: { subject?: unknown; axis?: unknown; inset?: unknown } = {}) {
      super({ source: null, axis: init?.axis });
      const axis = timelineAxis(init?.axis);
      const inset = init?.inset === undefined ? "" : Array.isArray(init.inset) ? init.inset.map(coerceGuestString).join(" ") : coerceGuestString(init.inset);
      const timeline = parseCssAnimationTimeline(`view(${axis} ${inset})`);
      if (timeline?.kind !== "view") throw new RealmTypeError("Invalid view timeline insets");
      setProgressTimeline(this, { node: init?.subject === undefined ? null : sourceElement(init.subject), timeline });
    }

    get subject(): object | null {
      const node = progressState(this).node;
      return node === null ? null : makeElementCached(node);
    }
    get startOffset(): CSSUnitValueLike | null {
      const view = timelineGeometry(progressState(this))?.view;
      return view === undefined ? null : new CSSUnitValue(view.firstEntering, "px");
    }
    get endOffset(): CSSUnitValueLike | null {
      const view = timelineGeometry(progressState(this))?.view;
      return view === undefined ? null : new CSSUnitValue(view.lastExiting, "px");
    }
  }
  const authorScrollTimeline = (node: NodeId, timeline: ProgressTimeline): ScrollTimeline => {
    const result = Object.create(timeline.kind === "view" ? ViewTimeline.prototype : ScrollTimeline.prototype) as ScrollTimeline;
    setProgressTimeline(result, { node, timeline });
    return result;
  };
  let namedTimelineGeneration = "";
  let namedTimelineLookup: ReturnType<typeof namedScrollTimelines> | undefined;
  const namedTimelineObjects = new Map<string, { readonly node: NodeId; readonly object: WeakRef<ScrollTimeline> }>();
  const sharedNamedTimeline = (binding: NamedTimelineBinding): ScrollTimeline => {
    const key = `${binding.node}/${binding.treeScope}/${binding.name}/${binding.timeline.kind}`;
    let object = namedTimelineObjects.get(key)?.object.deref();
    if (object === undefined) {
      object = authorScrollTimeline(binding.node, binding.timeline);
      namedTimelineObjects.set(key, { node: binding.node, object: new WeakRef(object) });
    } else setProgressTimeline(object, { node: binding.node, timeline: binding.timeline });
    return object;
  };
  const refreshNamedTimeline = (animation: ActiveAnimation, tree: FragmentTree): boolean => {
    if (animation.cssTimeline?.kind !== "name") return false;
    const generation = `${session.geometryEpoch - session.styleEffectRevision}/${session.uiEpoch}/${session.mediaEpoch}`;
    if (namedTimelineLookup === undefined || namedTimelineGeneration !== generation) {
      namedTimelineLookup = namedScrollTimelines(session.dom, node => session.layoutProjectionStyle(tree, node) ?? styleOf(node));
      namedTimelineGeneration = generation;
      for (const [key, entry] of namedTimelineObjects) {
        if (!session.isDocumentAttached(entry.node) || entry.object.deref() === undefined) namedTimelineObjects.delete(key);
      }
    }
    const binding = namedTimelineLookup(animation.nodeId, animation.cssTimeline.name,
      animation.namedTreeScope ?? domTreeRootOf(session.dom, animation.nodeId));
    if (binding === undefined) {
      const changed = animation.scrollEffect !== undefined;
      delete animation.namedBindingKey;
      delete animation.scrollEffect;
      delete animation.scrollTimelineObject;
      animation.holdTime = 0;
      return changed;
    }
    const key = `${binding.node}/${binding.treeScope}/${binding.name}/${serializeCssAnimationTimeline(binding.timeline)}`;
    if (animation.namedBindingKey === key && animation.scrollEffect !== undefined) return false;
    const previous = animation.scrollEffect;
    const held = animation.state === "paused" && animation.pendingScrollPause !== true && previous?.sampledTime != null;
    animation.namedBindingKey = key;
    animation.scrollTimelineObject = sharedNamedTimeline(binding);
    animation.scrollEffect = { timeline: binding.timeline, sourceNode: binding.node, rangeStart: animation.rangeStart,
      rangeEnd: animation.rangeEnd, sampledTime: held ? previous.sampledTime : null,
      ...(held && previous.geometry !== undefined ? { geometry: previous.geometry } : {}),
      ...(held && previous.attachmentStart !== undefined ? { attachmentStart: previous.attachmentStart } : {}),
      ...(held && previous.attachmentEnd !== undefined ? { attachmentEnd: previous.attachmentEnd } : {}),
      ...(animation.namedKeyframes === undefined ? {} : { resolveKeyframes: animation.namedKeyframes }) };
    return true;
  };
  const recordCssAnimation = (animation: ActiveAnimation, cancelledTime?: number): void => {
    if (animation.cssName === undefined) return;
    const { effect } = animation;
    const time = animation.holdTime - effect.delayMs;
    const end = activeDuration(effect);
    const start = Math.min(end, Math.max(0, -effect.delayMs));
    const phase = animation.state === "idle" || animation.scrollEffect?.sampledTime === null || animation.scrollEffect === undefined && animation.cssTimeline?.kind === "name"
      ? "idle" : time < 0 ? "before" : time >= end ? "after" : "active";
    const iteration = phase === "active" && effect.durationMs > 0 ? Math.floor(time / effect.durationMs) : 0;
    const previous = cssAnimationSamples.get(animation);
    const before = previous?.phase ?? "idle";
    const push = (type: CssAnimationNotice, at: number): void => {
      cssAnimationNotices.push({ animation, type, elapsedTime: at / 1000 });
    };
    if (before !== phase) {
      if (phase === "idle") {
        if (before === "before" || before === "active") push("animationcancel", Math.min(end, Math.max(0, (cancelledTime ?? 0) - effect.delayMs)));
      } else if (phase === "before") {
        if (before === "after") push("animationstart", end);
        if (before === "active" || before === "after") push("animationend", start);
      } else if (phase === "active") {
        push("animationstart", before === "after" ? end : start);
      } else {
        if (before === "idle" || before === "before") push("animationstart", start);
        push("animationend", end);
      }
    } else if (phase === "active" && previous !== undefined && previous.iteration !== iteration) {
      push("animationiteration", Math.max(previous.iteration, iteration) * effect.durationMs);
    }
    cssAnimationSamples.set(animation, { phase, iteration });
  };
  const animationSampleAt = (animation: ActiveAnimation): { progress: number; iteration: number } | undefined => {
    const { effect, state } = animation;
    if (state === "idle" || animation.scrollEffect?.sampledTime === null) return undefined;
    const time = animation.cssTimeline?.kind === "name" && animation.scrollEffect === undefined ? -Infinity : animation.holdTime - effect.delayMs;
    const duration = activeDuration(effect);
    if (time < 0 && effect.fill !== "backwards" && effect.fill !== "both") return undefined;
    if (time >= duration && !fillsAfter(animation)) return undefined;
    const after = time >= duration;
    const overall = time < 0 ? 0 : after && effect.iterations !== Infinity ? effect.iterations
      : effect.durationMs === 0 ? 1 : time / effect.durationMs;
    const atEnd = after && overall > 0 && Number.isInteger(overall);
    const iteration = Math.floor(overall) - (atEnd ? 1 : 0);
    const reverse = effect.direction === "reverse" || (effect.direction === "alternate" && iteration % 2 === 1) ||
      (effect.direction === "alternate-reverse" && iteration % 2 === 0);
    const fraction = overall - iteration;
    const progress = reverse ? 1 - fraction : fraction;
    return { progress: sampleEasing(effect.easing, progress), iteration };
  };
  const animationProgressAt = (animation: ActiveAnimation): number | undefined => animationSampleAt(animation)?.progress;
  const animationStyles = (id: NodeId, base: ComputedStyle, parent: ComputedStyle | undefined,
    rootFontSize: number | undefined): ReadonlyMap<string, unknown> | undefined => {
    const list = animations.get(id);
    const declared = cssAnimations.get(id)?.instances.filter(instance => instance.animation.targetNodeId === id);
    if (list === undefined && declared === undefined) return undefined;
    let values: Map<string, unknown> | undefined;
    let siblings: ReturnType<typeof countSiblingElements> | undefined;
    const viewport = geometryViewport();
    const treeCount = (kind: TreeCountingFunction): number => {
      const current = siblings ??= countSiblingElements(session.dom, session.dom.nodes.get(id));
      return kind === "sibling-index" ? current.index : current.count;
    };
    let custom: Map<string, string | null> | undefined;
    for (const animation of [...(declared?.map(instance => instance.animation) ?? []), ...(list ?? [])]) {
      const progress = animationProgressAt(animation);
      if (progress === undefined) continue;
      for (const track of animation.effect.tracks) {
        const { field } = track.def;
        if (overridesAnimation(base, field)) continue;
        if (field.startsWith("--")) {
          const inherited = custom ??= new Map(sampledCustomValues(sampleComputedStyle(base, parent, undefined, rootFontSize)));
          const underlying = inherited.has(field) ? inherited.get(field) : computedCustomValue(base, field);
          const result = sampleTrack(track, progress, underlying,
            value => computeCustomAnimationValue(field, String(value), base, parent, viewport, rootFontSize, inherited),
            animation.effect.composite, base.fontSize, base) as string | null;
          inherited.set(field, result);
          (values ??= new Map()).set(field, result);
          continue;
        }
        const underlying = values?.has(field) === true ? values.get(field) : base[field];
        const sample = sampleTrack(track, progress, underlying,
          value => computeAnimationValue(track.def, value, base, parent, viewport, rootFontSize,
            animation.effect.treeCounting ? treeCount : undefined), animation.effect.composite, base.fontSize);
        (values ??= new Map()).set(field, sample);
      }
    }
    return values;
  };
  const animationScrollTiming = (animation: ActiveAnimation): { start: number; span: number; scale: number } | null => {
    const scroll = animation.scrollEffect;
    if (scroll?.geometry === undefined || scroll.attachmentStart === undefined || scroll.attachmentEnd === undefined) return null;
    const start = progressPercent(scroll.geometry, scroll.attachmentStart);
    const end = progressPercent(scroll.geometry, scroll.attachmentEnd);
    if (start === null || end === null) return null;
    const span = end - start;
    const duration = animationEnd(animation);
    return { start, span, scale: duration === 0 || !Number.isFinite(duration) ? 0 : span / duration };
  };
  const animationState = (animation: ActiveAnimation): ActiveAnimation["state"] =>
    animation.state === "running" && animation.scrollEffect?.sampledTime !== null && animation.scrollEffect !== undefined &&
    animation.holdTime >= animationEnd(animation) ? "finished" : animation.state;
  const animationPending = (animation: ActiveAnimation): boolean => animation.pendingScrollPause === true || animation.state === "running" &&
    (animation.scrollEffect === undefined ? animation.startTime === null : animation.scrollEffect.geometry === undefined);
  const animationLocalTime = (animation: ActiveAnimation): TimelineClock => {
    if (animation.state === "idle") return null;
    if (animation.scrollEffect === undefined) return animation.cssTimeline?.kind === "name" ? null : animationCurrentTime(animation, animationTime());
    const timing = animationScrollTiming(animation);
    if (timing === null || animation.scrollEffect.sampledTime === null) return null;
    if (animation.state === "running" && animation.scrollEffect.geometry !== undefined) {
      const position = progressPercent(animation.scrollEffect.geometry, animation.scrollEffect.geometry.offset);
      if (position !== null) return percent(Math.min(timing.span, position - timing.start));
    }
    return percent(Math.min(animation.holdTime, animationEnd(animation)) * timing.scale);
  };
  const animationRangeValue = (value: string, end: boolean): string | { rangeName: string; offset: CSSUnitValueLike } => {
    if (value === "normal") return value;
    const range = /^(cover|contain|entry(?:-crossing)?|exit(?:-crossing)?|scroll)(?:\s+(.*))?$/.exec(value);
    const offset = range === null ? value : range[2] ?? (end ? "100%" : "0%");
    const length = /^([+-]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?)([a-z%]+)$/i.exec(offset);
    if (length === null) return value;
    return { rangeName: range?.[1] ?? "none", offset: new CSSUnitValue(Number(length[1]), length[2] === "%" ? "percent" : length[2]!) };
  };
  const animationRangeText = (value: unknown, end: boolean): string => {
    if (value === undefined) return "normal";
    let text: string;
    if (typeof value === "object" && value !== null && "rangeName" in value && "offset" in value) {
      const rangeName = coerceGuestString(value.rangeName);
      text = `${rangeName === "none" ? "" : rangeName + " "}${coerceGuestString(value.offset)}`;
    } else text = coerceGuestString(value);
    const parsed = parsePropertyValue(end ? "animation-range-end" : "animation-range-start", text);
    if (!parsed.ok || typeof parsed.value !== "string" || splitCssAtTopLevel(parsed.value, ",").length !== 1) {
      throw new RealmTypeError("Invalid animation attachment range");
    }
    return parsed.value;
  };
  const setAnimationRange = (animation: ActiveAnimation, value: unknown, end: boolean): void => {
    const field = end ? "rangeEnd" : "rangeStart";
    const text = animationRangeText(value, end);
    if (animation[field] === text) return;
    animation[field] = text;
    if (animation.scrollEffect !== undefined) {
      animation.scrollEffect[field] = text;
      if (animation.targetNodeId !== null) invalidateAnimatedStyles([animation.targetNodeId], animationPaintOnly(animation));
    }
  };
  interface KeyframeEffectState {
    target: NodeId | null;
    effect: AnimationEffect;
    animation?: ActiveAnimation;
  }
  const keyframeEffects = new WeakMap<object, KeyframeEffectState>();
  const effectState = (object: object): KeyframeEffectState => {
    const data = keyframeEffects.get(object);
    if (data === undefined) throw new RealmTypeError("Illegal invocation");
    return data;
  };
  const effectTiming = (effect: AnimationEffect) => ({ delay: effect.delayMs, direction: effect.direction,
    duration: effect.autoDuration ? "auto" : effect.durationMs, easing: effect.timingEasingText,
    endDelay: 0, fill: effect.fill, iterationStart: 0, iterations: effect.iterations });
  const effectKeyframes = (state: KeyframeEffectState): Record<string, unknown>[] => {
    const target = state.target;
    if (target !== null && session.isDocumentAttached(target) && state.animation?.cssName !== undefined) session.computed(target);
    const effect = state.animation?.effect ?? state.effect;
    const base = target !== null && effect.cssKeyframes ? session.baseComputed(target) : undefined;
    const parentId = target === null ? null : session.dom.nodes.get(target)?.parent ?? null;
    const parent = base !== undefined && parentId !== null ? session.baseComputed(parentId) : undefined;
    const rootId = rootElementId();
    const rootFontSize = rootId === undefined || base === undefined ? undefined : sampledRootFontSize(session.baseComputed(rootId));
    const viewport = geometryViewport();
    const siblings = target === null ? undefined : countSiblingElements(session.dom, session.dom.nodes.get(target));
    const treeCount = (name: TreeCountingFunction): number => name === "sibling-index" ? siblings?.index ?? 1 : siblings?.count ?? 1;
    const frames: Record<string, unknown>[] = effect.keyframes.map(frame => {
      const result: Record<string, unknown> = { offset: frame.offset, computedOffset: frame.computedOffset,
        easing: frame.easingText, composite: frame.composite };
      for (const [def, property] of frame.values) {
        if (def.name.startsWith("--")) {
          result[def.name] = base === undefined ? property.specified :
            computeCustomAnimationValue(def.name, property.specified, base, parent, viewport, rootFontSize, new Map()) ?? "";
          continue;
        }
        const value = base === undefined ? property.value : computeAnimationValue(def, property.value, base, parent,
          viewport, rootFontSize, effect.treeCounting ? treeCount : undefined);
        result[def.name === "x" || def.name === "y" ? def.name : def.field] = serializeKeyframeValue(def, value, property.specified, base !== undefined);
      }
      return result;
    });
    if (base === undefined || target === null || !session.isDocumentAttached(target) || base.display === "none") return frames;
    for (const offset of [0, 1]) {
      const missing = effect.tracks.filter(track => !track.kfs.some(frame => frame.offset === offset));
      if (missing.length === 0) continue;
      let endpoint = frames.find(frame => frame["computedOffset"] === offset &&
        frame["easing"] === effect.implicitKeyframeEasing && frame["composite"] === "auto");
      if (endpoint === undefined) {
        endpoint = { offset, computedOffset: offset, easing: effect.implicitKeyframeEasing, composite: "replace" };
        frames.push(endpoint);
      }
      for (const { def } of missing) endpoint[def.name === "x" || def.name === "y" ? def.name : def.field] = def.name.startsWith("--")
        ? computedCustomProperty(base, def.name) : serializeKeyframeValue(def, base[def.field]);
    }
    frames.sort((a, b) => Number(a["computedOffset"]) - Number(b["computedOffset"]));
    return frames;
  };
  class KeyframeEffect {
    constructor(target: unknown, keyframes: unknown, timing?: unknown) {
      keyframeEffects.set(this, { target: sourceElement(target), effect: buildEffect(keyframeList(keyframes), timing) });
    }
    get target(): object | null {
      const target = effectState(this).target;
      return target === null ? null : makeElementCached(target);
    }
    set target(value: unknown) {
      const state = effectState(this);
      const target = sourceElement(value);
      if (state.target === target) return;
      state.target = target;
      if (state.animation !== undefined) retargetAnimation(state.animation, target);
    }
    get composite(): AnimationEffect["composite"] {
      const state = effectState(this);
      if (state.animation !== undefined) refreshCssAnimation(state.animation);
      return (state.animation?.effect ?? state.effect).composite;
    }
    set composite(value: unknown) {
      if (value !== "replace" && value !== "add" && value !== "accumulate") throw new RealmTypeError("Invalid composite operation");
      const state = effectState(this);
      const animation = state.animation;
      const effect: AnimationEffect = { ...(animation?.effect ?? state.effect), composite: value };
      state.effect = effect;
      if (animation !== undefined) {
        animation.effect = effect;
        animation.compositeOverridden = true;
        if (animation.targetNodeId !== null) invalidateAnimatedStyles([animation.targetNodeId], animationPaintOnly(animation));
      }
    }
    getTiming(): object {
      const state = effectState(this);
      if (state.animation !== undefined) refreshCssAnimation(state.animation);
      return effectTiming(state.animation?.effect ?? state.effect);
    }
    getKeyframes(): Record<string, unknown>[] {
      return effectKeyframes(effectState(this));
    }
    setKeyframes(keyframes: unknown): void {
      const state = effectState(this);
      const animation = state.animation;
      const effect = animation?.effect ?? state.effect;
      const replacement = buildEffect(keyframeList(keyframes), undefined);
      const next = { ...effect, tracks: replacement.tracks, keyframes: replacement.keyframes,
        treeCounting: replacement.treeCounting, cssKeyframes: false, implicitKeyframeEasing: replacement.implicitKeyframeEasing };
      state.effect = next;
      if (animation === undefined) return;
      const paintOnly = animationPaintOnly(animation);
      animation.effect = next;
      animation.keyframesOverridden = true;
      delete animation.namedKeyframes;
      if (animation.scrollEffect !== undefined) {
        const { resolveKeyframes: _resolveKeyframes, ...scrollEffect } = animation.scrollEffect;
        animation.scrollEffect = scrollEffect;
      }
      if (animation.targetNodeId !== null) invalidateAnimatedStyles([animation.targetNodeId], paintOnly && animationPaintOnly(animation));
    }
    getComputedTiming(): object {
      const state = effectState(this);
      const animation = state.animation;
      if (animation !== undefined) refreshCssAnimation(animation);
      const effect = animation?.effect ?? state.effect;
      const sample = animation === undefined ? undefined : animationSampleAt(animation);
      const scroll = animation === undefined ? null : animationScrollTiming(animation);
      const time = (ms: number): TimelineClock => scroll === null ? ms : percent(ms * scroll.scale);
      return {
        ...effectTiming(effect), duration: time(effect.durationMs), activeDuration: time(activeDuration(effect)),
        endTime: time(Math.max(0, effect.delayMs + activeDuration(effect))),
        localTime: animation === undefined ? null : animationLocalTime(animation),
        progress: sample?.progress ?? null, currentIteration: sample?.iteration ?? null,
      };
    }
  }
  const animationPromise = (animation: ActiveAnimation): AnimationPromise => {
    let resolve!: () => void;
    let reject!: () => void;
    const promise = new RealmPromise<object>((resolvePromise, rejectPromise) => {
      resolve = () => resolvePromise(animation.handle);
      reject = () => rejectPromise(new DOMException("The animation was cancelled", "AbortError"));
    });
    return { promise, resolve, reject, settled: false };
  };
  const settleAnimationPromises = (animation: ActiveAnimation): void => {
    const ready = animation.readyPromise;
    if (ready !== undefined && !ready.settled && !animationPending(animation)) {
      ready.settled = true;
      ready.resolve();
    }
    const finished = animation.finishedPromise;
    if (finished !== undefined && !finished.settled && animationState(animation) === "finished") {
      finished.settled = true;
      finished.resolve();
    } else if (finished?.settled === true && animationState(animation) !== "finished") delete animation.finishedPromise;
  };
  const removeEffectTarget = (animation: ActiveAnimation): void => {
    const target = animation.targetNodeId;
    if (target === null) return;
    const list = animations.get(target);
    list?.delete(animation);
    if (list?.size === 0) animations.delete(target);
  };
  const registerEffectTarget = (animation: ActiveAnimation): void => {
    const target = animation.targetNodeId;
    if (target === null || animation.cssName !== undefined && target === animation.nodeId || animation.state === "idle" ||
        animation.state === "finished" && !fillsAfter(animation)) return;
    const list = animations.get(target) ?? new Set<ActiveAnimation>();
    list.add(animation);
    animations.set(target, list);
  };
  const retargetAnimation = (animation: ActiveAnimation, target: NodeId | null): void => {
    const previous = animation.targetNodeId;
    if (previous === target) return;
    removeEffectTarget(animation);
    animation.targetNodeId = target;
    registerEffectTarget(animation);
    const changed = [previous, target].filter((node): node is NodeId => node !== null);
    invalidateAnimatedStyles(changed);
  };
  const refreshCssAnimation = (animation: ActiveAnimation): void => {
    if (animation.cssName !== undefined && session.isDocumentAttached(animation.nodeId)) session.computed(animation.nodeId);
  };
  const updateAnimation = (animation: ActiveAnimation, state: ActiveAnimation["state"], holdTime: number, startTime: number | null,
    invalidate = true): void => {
    const cancelled = state === "idle" && animation.cssName !== undefined ? animationCurrentTime(animation, animationTime()) : undefined;
    const wasPending = animationPending(animation);
    if (state === "idle") {
      for (const task of [animation.readyPromise, animation.finishedPromise]) {
        if (task !== undefined && !task.settled) { task.settled = true; task.reject(); }
      }
      delete animation.readyPromise;
      delete animation.finishedPromise;
    }
    animation.state = state;
    if (state !== "paused") delete animation.pendingScrollPause;
    animation.holdTime = holdTime;
    animation.startTime = startTime;
    if (state === "running" && (animation.cssTimeline === undefined || animation.cssTimeline.kind === "auto")) runningAnimations.add(animation);
    else runningAnimations.delete(animation);
    if ((state === "running" || animation.pendingScrollPause === true) && (animation.scrollEffect !== undefined || animation.cssTimeline?.kind === "name")) {
      if (!scrollAnimations.has(animation)) sampledScrollGeneration = "";
      scrollAnimations.add(animation);
    } else scrollAnimations.delete(animation);
    if (state === "idle" || state === "finished" && !fillsAfter(animation)) removeEffectTarget(animation);
    else registerEffectTarget(animation);
    if (animation.cssName !== undefined && (invalidate || state === "idle")) pendingCssAnimationSamples.set(animation, cancelled);
    if (!wasPending && animationPending(animation) && animation.readyPromise?.settled === true) delete animation.readyPromise;
    settleAnimationPromises(animation);
    if (invalidate && animation.targetNodeId !== null) invalidateAnimatedStyles([animation.targetNodeId], animationPaintOnly(animation));
  };
  const pauseAtCurrentTimeline = (animation: ActiveAnimation): void => {
    if ((animation.scrollEffect !== undefined || animation.cssTimeline?.kind === "name") && animation.scrollEffect?.sampledTime == null) {
      animation.pendingScrollPause = true;
      if (animation.readyPromise?.settled === true) delete animation.readyPromise;
    }
  };
  const animationObjects = new WeakMap<object, ActiveAnimation>();
  const animationRecord = (object: object): ActiveAnimation => {
    const animation = animationObjects.get(object);
    if (animation === undefined) throw new RealmTypeError("Illegal invocation");
    return animation;
  };
  const replaceAnimationEffect = (animation: ActiveAnimation, next: KeyframeEffect | null): void => {
    if (animation.effectObject === next) return;
    const time = animation.holdTime;
    if (animation.effectObject != null) {
      const old = effectState(animation.effectObject);
      old.effect = { ...animation.effect, cssKeyframes: false };
      delete old.animation;
    }
    const state = next === null ? undefined : effectState(next);
    if (state?.animation !== undefined) replaceAnimationEffect(state.animation, null);
    animation.effectObject = next;
    animation.effectReplaced = true;
    delete animation.keyframesOverridden;
    delete animation.compositeOverridden;
    delete animation.namedKeyframes;
    if (animation.scrollEffect?.resolveKeyframes !== undefined) {
      const { resolveKeyframes: _resolveKeyframes, ...scrollEffect } = animation.scrollEffect;
      animation.scrollEffect = scrollEffect;
    }
    animation.effect = state?.effect ?? buildEffect([], 0);
    if (state !== undefined) state.animation = animation;
    const target = state?.target ?? null;
    if (animation.targetNodeId === target && target !== null) invalidateAnimatedStyles([target]);
    else retargetAnimation(animation, target);
    const end = animationEnd(animation);
    const playState = animation.state === "running" && time >= end ? "finished" :
      animation.state === "finished" && time < end ? "running" : animation.state;
    const start = playState === "running" && animation.startTime !== null ? animationTime() - time : animation.startTime;
    updateAnimation(animation, playState, time, start);
  };
  class Animation extends EventTarget {
    constructor(effect: KeyframeEffect | null = null, timeline: AnimationTimeline | null = documentTimeline) {
      super();
      const state = effect === null ? undefined : effectState(effect);
      const animation = createAnimation(state?.target ?? session.dom.root, buildEffect([], 0), undefined, this);
      animation.targetNodeId = null;
      animation.effectObject = null;
      if (effect !== null) replaceAnimationEffect(animation, effect);
      if (timeline !== documentTimeline) this.timeline = timeline;
    }
    cancel(): void {
      const animation = animationRecord(this);
      if (animation.state !== "idle") updateAnimation(animation, "idle", 0, null);
    }
    finish(): void {
      const animation = animationRecord(this);
      updateAnimation(animation, "finished", animationEnd(animation), null);
    }
    pause(): void {
      const animation = animationRecord(this);
      if (animation.state === "paused") return;
      const time = animationCurrentTime(animation, animationTime());
      pauseAtCurrentTimeline(animation);
      updateAnimation(animation, "paused", time, null);
    }
    play(): void {
      const animation = animationRecord(this);
      if (animation.state === "running") return;
      const time = animation.holdTime;
      updateAnimation(animation, "running", time < 0 || time >= animationEnd(animation) ? 0 : time, null);
    }
    get playState(): ActiveAnimation["state"] {
      const animation = animationRecord(this);
      refreshCssAnimation(animation);
      return animationState(animation);
    }
    get pending(): boolean { return animationPending(animationRecord(this)); }
    get startTime(): TimelineClock {
      const animation = animationRecord(this);
      if (animation.scrollEffect === undefined) return animation.startTime;
      const timing = animationScrollTiming(animation);
      return timing === null || animation.state === "idle" ? null : percent(timing.start);
    }
    get timeline(): AnimationTimeline | null {
      const animation = animationRecord(this);
      refreshCssAnimation(animation);
      if (animation.cssTimeline?.kind === "name") {
        const tree = resolveLayoutTree();
        if (tree !== null && refreshNamedTimeline(animation, tree)) {
          if (animation.targetNodeId !== null) invalidateAnimatedStyles([animation.targetNodeId], animationPaintOnly(animation));
          pendingCssAnimationSamples.set(animation, undefined);
        }
      }
      if (animation.scrollEffect !== undefined) return animation.scrollTimelineObject ??= authorScrollTimeline(animation.nodeId, animation.scrollEffect.timeline);
      return animation.cssTimeline === undefined || animation.cssTimeline.kind === "auto" ? documentTimeline : null;
    }
    set timeline(value: AnimationTimeline | null) {
      const animation = animationRecord(this);
      if (value !== null && !timelineTimes.has(value)) throw new RealmTypeError("Expected an AnimationTimeline");
      const binding = value === null ? undefined : timelineStates.get(value);
      delete animation.scrollEffect;
      delete animation.scrollTimelineObject;
      if (binding !== undefined && value !== null) {
        animation.cssTimeline = binding.timeline;
        animation.scrollTimelineObject = value as ScrollTimeline;
        animation.scrollEffect = { timeline: binding.timeline, sourceNode: binding.node,
          rangeStart: animation.rangeStart, rangeEnd: animation.rangeEnd, sampledTime: null };
      } else animation.cssTimeline = { kind: value === null ? "none" : "auto" };
      updateAnimation(animation, animation.state, animation.holdTime, null);
    }
    get effect(): KeyframeEffect | null {
      const animation = animationRecord(this);
      refreshCssAnimation(animation);
      if (animation.effectObject === undefined) {
        const object = Object.create(KeyframeEffect.prototype) as KeyframeEffect;
        keyframeEffects.set(object, { target: animation.targetNodeId, effect: animation.effect, animation });
        animation.effectObject = object;
      }
      return animation.effectObject;
    }
    set effect(value: KeyframeEffect | null) {
      if (value !== null) effectState(value);
      replaceAnimationEffect(animationRecord(this), value);
    }
    get rangeStart(): ReturnType<typeof animationRangeValue> { return animationRangeValue(animationRecord(this).rangeStart, false); }
    set rangeStart(value: unknown) { setAnimationRange(animationRecord(this), value, false); }
    get rangeEnd(): ReturnType<typeof animationRangeValue> { return animationRangeValue(animationRecord(this).rangeEnd, true); }
    set rangeEnd(value: unknown) { setAnimationRange(animationRecord(this), value, true); }
    get ready(): Promise<object> {
      const animation = animationRecord(this);
      const task = animation.readyPromise ??= animationPromise(animation);
      settleAnimationPromises(animation);
      return task.promise;
    }
    get finished(): Promise<object> {
      const animation = animationRecord(this);
      const task = animation.finishedPromise ??= animationPromise(animation);
      settleAnimationPromises(animation);
      return task.promise;
    }
    get currentTime(): TimelineClock { return animationLocalTime(animationRecord(this)); }
    set currentTime(value: unknown) {
      const animation = animationRecord(this);
      if (value === null) {
        if (animation.state !== "idle") throw new RealmTypeError("Cannot clear a resolved animation time");
        return;
      }
      const timing = animationScrollTiming(animation);
      const time = typeof value !== "object" ? Number(value) : "unit" in value && value.unit === "percent" &&
        "value" in value && typeof value.value === "number" && timing !== null && timing.scale !== 0 ? value.value / timing.scale : NaN;
      if (!Number.isFinite(time)) throw new RealmTypeError("Expected a finite animation time");
      if (animation.state === "idle" || animation.state === "paused") updateAnimation(animation, "paused", time, null);
      else if (time >= animationEnd(animation)) updateAnimation(animation, "finished", time, null);
      else updateAnimation(animation, "running", time, animation.startTime === null ? null : animationTime() - time);
    }
  }
  class CSSAnimation extends Animation {
    constructor() {
      super();
      throw new RealmTypeError("Illegal constructor");
    }
    get animationName(): string { return animationRecord(this).cssName ?? ""; }
  }
  const createAnimation = (nodeId: NodeId, effect: AnimationEffect, cssName?: string, existing?: Animation): ActiveAnimation => {
    const handle = existing ?? Object.setPrototypeOf(new EventTarget(), cssName === undefined ? Animation.prototype : CSSAnimation.prototype) as Animation;
    const animation: ActiveAnimation = { nodeId, targetNodeId: nodeId, effect, handle, startTime: null, holdTime: 0, state: "idle", cssName,
      rangeStart: "normal", rangeEnd: "normal" };
    animationObjects.set(handle, animation);
    return animation;
  };

  const syncCssAnimations = (nodeId: NodeId, base: ComputedStyle): void => {
    const prior = cssAnimations.get(nodeId);
    if (prior?.base === base) return;
    const bindings = keyframeAnimations(base);
    if (bindings === undefined && prior === undefined) return;
    const fields = ["animationDuration", "animationDelay", "animationTimingFunction", "animationFillMode",
      "animationIterationCount", "animationDirection", "animationPlayState", "animationTimeline", "animationRangeStart", "animationRangeEnd", "animationComposition"];
    const lists = new Map(fields.map(field => [field, splitCssAtTopLevel(String(base[field]), ",").map(part => part.trim())]));
    const at = (field: string, position: number): string => {
      const values = lists.get(field)!;
      return values[position % values.length] ?? "";
    };
    const unused = [...(prior?.instances ?? [])].reverse();
    const instances: CssAnimationInstance[] = [];
    const now = animationTime();
    for (const { index, frames, sourceUrl } of [...(bindings ?? [])].reverse()) {
      const previousIndex = unused.findIndex(instance => instance.rule.name === frames.name);
      const previous = previousIndex === -1 ? undefined : unused.splice(previousIndex, 1)[0];
      const parts = fields.map(field => at(field, index));
      const namedTreeScope = timelineTreeScope(base, "animation-timeline") ?? domTreeRootOf(session.dom, nodeId);
      const timing = [...parts.filter((_, part) => part !== 6), String(namedTreeScope)].join("\u0000");
      const paused = parts[6] === "paused";
      const variableDependent = frames.frames.some(frame => frame.declarations.some(declaration => /var\(/i.test(declaration.value)));
      const sameRule = previous !== undefined && previous.rule === frames && previous.sourceUrl === sourceUrl && previous.timing === timing;
      if (sameRule && (!variableDependent || previous.animation.keyframesOverridden === true || previous.animation.effectReplaced === true)) {
        if (previous.paused === paused) instances.unshift(previous);
        else {
          const animation = previous.animation;
          const time = animationCurrentTime(animation, now);
          if (animation.state !== "idle") {
            if (paused) pauseAtCurrentTimeline(animation);
            updateAnimation(animation, paused ? "paused" : "running", time, null, false);
          }
          instances.unshift({ ...previous, paused });
        }
        continue;
      }
      const timeline = parseCssAnimationTimeline(parts[7]!) ?? { kind: "auto" };
      const scrollDriven = timeline.kind === "scroll" || timeline.kind === "view" || timeline.kind === "name";
      const iterations = parts[4] === "infinite" ? Infinity : Number(parts[4]);
      const duration = parseCssTime(parts[0]!) ?? (scrollDriven && iterations > 0 ? 1000 / iterations : 0);
      const delay = parseCssTime(parts[1]!) ?? 0;
      let easing = defaultCssEasing;
      try { easing = parseEasing(parts[2]!); } catch { void 0; }
      const framesForEffect = frames.frames.flatMap(frame => {
        const declarations: RawKeyframe = Object.create(null) as RawKeyframe;
        const custom = new Map(frame.declarations.filter(declaration => declaration.property.startsWith("--"))
          .map(declaration => [declaration.property, declaration.value]));
        for (const declaration of frame.declarations) {
          if (declaration.property.startsWith("--")) {
            declarations[declaration.property] = resolveCssUrls(declaration.value, sourceUrl);
            continue;
          }
          const resolved = /var\(/i.test(declaration.value) ? resolveKeyframeVariables(base, declaration.value, custom) : declaration.value;
          if (resolved === null) continue;
          if (declaration.property === "animation-timing-function") declarations["easing"] = declaration.value;
          else if (declaration.property === "animation-composition") declarations["composite"] = resolved;
          else for (const longhand of expandShorthand(declaration.property, resolved) ?? [{ property: declaration.property, value: resolved }]) {
            declarations[longhand.property] = resolveCssUrls(longhand.value, sourceUrl);
          }
        }
        return frame.offsets.map((offset: KeyframeOffset) => ({ declarations, offset }));
      });
      const effectOptions = { duration, autoDuration: parts[0] === "auto", delay, fill: parts[3], iterations, direction: parts[5], composite: parts[10] };
      const initialFrames = framesForEffect.flatMap(frame => typeof frame.offset === "number"
        ? [{ ...frame.declarations, offset: frame.offset }] : []);
      const declaredEffect = previous?.animation.effectReplaced === true ? previous.animation.effect : buildEffect(initialFrames, effectOptions, easing, parts[2]);
      const overridden = previous?.animation.keyframesOverridden === true ? previous.animation.effect : undefined;
      let effect = overridden === undefined ? declaredEffect : { ...declaredEffect,
        tracks: overridden.tracks, keyframes: overridden.keyframes, cssKeyframes: false,
        implicitKeyframeEasing: overridden.implicitKeyframeEasing, treeCounting: overridden.treeCounting };
      if (previous?.animation.compositeOverridden === true) effect = { ...effect, composite: previous.animation.effect.composite };
      const animation = previous?.animation ?? createAnimation(nodeId, effect, frames.name);
      const start = animation.startTime;
      const time = start === null ? animation.holdTime : now - start;
      animation.effect = effect;
      animation.cssTimeline = timeline;
      animation.rangeStart = parts[8]!;
      animation.rangeEnd = parts[9]!;
      if (animation.timelineKey !== parts[7]) delete animation.scrollTimelineObject;
      animation.timelineKey = parts[7]!;
      delete animation.namedTreeScope;
      delete animation.namedBindingKey;
      delete animation.namedKeyframes;
      if (scrollDriven) {
        const resolveKeyframes = animation.keyframesOverridden === true || animation.effectReplaced === true || !framesForEffect.some(frame => typeof frame.offset !== "number") ? undefined
          : (geometry: TimelineGeometry, lower: number, upper: number) => buildEffect(framesForEffect.flatMap(frame => {
            const { declarations, offset } = frame;
            if (typeof offset === "number") return [{ ...declarations, offset }];
            if (geometry.view === undefined && offset.range !== "scroll") return [];
            const absolute = timelineBoundary(`${offset.range} ${offset.offset * 100}%`, false, geometry);
            return absolute === null ? [] : [{ ...declarations, offset: (absolute - lower) / (upper - lower) }];
          }), effectOptions, easing, parts[2]);
        if (timeline.kind === "name") {
          animation.namedTreeScope = namedTreeScope;
          if (resolveKeyframes !== undefined) animation.namedKeyframes = resolveKeyframes;
          delete animation.scrollEffect;
          delete animation.scrollTimelineObject;
        } else {
          animation.scrollEffect = { timeline, rangeStart: parts[8]!, rangeEnd: parts[9]!,
            ...(resolveKeyframes === undefined ? {} : { resolveKeyframes }), sampledTime: animation.scrollEffect?.sampledTime ?? null };
        }
      } else delete animation.scrollEffect;
      if (previous === undefined || animation.state !== "idle") {
        const hold = previous === undefined || previous.paused !== paused ? paused : animation.state === "paused";
        if (hold) {
          if (previous === undefined || !previous.paused) pauseAtCurrentTimeline(animation);
          updateAnimation(animation, "paused", time, null, false);
        }
        else if (timeline.kind !== "auto") updateAnimation(animation, "running", scrollDriven ? time : 0, null, false);
        else {
          const state = time >= animationEnd(animation) ? "finished" : "running";
          updateAnimation(animation, state, time, previous === undefined && state === "running" ? null : start ?? now - time, false);
        }
      }
      instances.unshift({ animation, rule: frames, sourceUrl, timing, paused });
    }
    for (const { animation } of unused) updateAnimation(animation, "idle", 0, null, false);
    if (instances.some(instance => instance.paused)) stylePausedAnimations.add(nodeId);
    else stylePausedAnimations.delete(nodeId);
    if (instances.length === 0) cssAnimations.delete(nodeId);
    else {
      cssAnimations.set(nodeId, { base, instances });
      for (const { animation } of instances) pendingCssAnimationSamples.set(animation, undefined);
    }
  };

  const transitionChanged = (id: NodeId, paintOnly: boolean): void =>
    invalidateAnimatedStyles([id], paintOnly && isHtmlElement(session.dom.nodes.get(id)));
  const cssTransitions = new CssTransitions(animationTime, transitionTarget, transitionChanged);
  let transitionStyleDocument = -1;
  const pseudoTransitions = [
    ["before", new CssTransitions(animationTime, transitionTarget, transitionChanged, "::before")],
    ["after", new CssTransitions(animationTime, transitionTarget, transitionChanged, "::after")],
  ] as const;
  const transitions = [cssTransitions, ...pseudoTransitions.map(([, timeline]) => timeline)];
  session.setStyleEffect((id, base, parent, rootFontSize, computedRootFontSize, kind) => {
    if (kind !== "element") return sampleComputedStyle(base, parent, undefined, rootFontSize);
    if (cssAnimations.size || keyframeAnimations(base)) syncCssAnimations(id, base);
    const samples = animations.size || cssAnimations.size ? animationStyles(id, base, parent, computedRootFontSize) : undefined;
    const element = cssTransitions.resolve(id, base, parent, rootFontSize, samples);
    if (!base["beforeBox"] && !base["afterBox"] && !base["beforeStyle"] && !base["afterStyle"]) {
      if (!pseudoTransitions[0][1].empty) pseudoTransitions[0][1].forget(id);
      if (!pseudoTransitions[1][1].empty) pseudoTransitions[1][1].forget(id);
      return element;
    }
    const pseudoRootFont = sampledRootFontSize(element) ?? rootFontSize;
    let result = element;
    for (const [name, timeline] of pseudoTransitions) {
      const box = base[`${name}Box`] as ComputedStyle | undefined;
      const field = box === undefined ? `${name}Style` : `${name}Box`;
      const pseudo = box ?? base[field] as ComputedStyle | undefined;
      if (box === undefined) timeline.forget(id);
      if (pseudo === undefined) continue;
      const animated = box === undefined ? sampleComputedStyle(pseudo, element, undefined, pseudoRootFont)
        : timeline.resolve(id, pseudo, element, pseudoRootFont);
      if (animated !== pseudo) result = { ...result, [field]: animated };
      const textField = `${name}TextStyle`;
      const text = base[textField] as ComputedStyle | undefined;
      if (text !== undefined) {
        const sampled = sampleComputedStyle(text, animated, undefined, pseudoRootFont);
        if (sampled !== text) result = { ...result, [textField]: sampled };
      }
    }
    return result;
  }, (id, base) => !animations.size && !cssAnimations.size && !keyframeAnimations(base) &&
    pseudoTransitions[0][1].empty && pseudoTransitions[1][1].empty && cssTransitions.rememberInitial(id, base),
  (id, item) => !animations.size && !cssAnimations.size && pseudoTransitions[0][1].empty &&
    pseudoTransitions[1][1].empty && cssTransitions.rememberMeasured(id, item),
  styles => !animations.size && !cssAnimations.size && pseudoTransitions[0][1].empty &&
    pseudoTransitions[1][1].empty && !styles.some(style => keyframeAnimations(style))
    ? cssTransitions.initialWriter() : undefined);
  const updateChildAnimations = (mutation: DomMutation) => {
    if (animations.size > 0 || cssAnimations.size > 0) {
      const changed = (session.dom.nodes.get(mutation.target)?.children ?? []).filter(id => {
        const list = animations.get(id);
        const declared = cssAnimations.get(id)?.instances;
        return list !== undefined && [...list].some(animation => animation.effect.treeCounting) ||
          declared?.some(instance => instance.animation.effect.treeCounting) === true;
      });
      if (changed.length > 0) invalidateAnimatedStyles(changed);
    }
    if (mutation.removedNodes.length === 0) return;
    const removed = [...mutation.removedNodes];
    const now = animationTime();
    for (const id of removed) {
      for (const timeline of transitions) timeline.forget(id, now);
      const declaration = cssAnimations.get(id);
      if (declaration !== undefined && !session.isDocumentAttached(id)) {
        cssAnimations.delete(id);
        stylePausedAnimations.delete(id);
        for (const { animation } of declaration.instances) updateAnimation(animation, "idle", 0, null, false);
      }
      const node = session.dom.nodes.get(id);
      if (node !== undefined) removed.push(...node.children);
      if (node?.shadow !== undefined) removed.push(node.shadow);
    }
  };
  session.onMutation(mutation => {
    if (mutation.kind === "childList") updateChildAnimations(mutation);
  }, { ignoreClass: true });

  const activeAnimations = (node: NodeId, subtree: boolean): object[] => {
    const descendant = (id: NodeId): boolean => id === node || (subtree && ancestorChain(id).includes(node));
    return [
      ...transitions.flatMap(timeline => [...timeline.running].filter(descendant).flatMap(id => timeline.animations(id))),
      ...[...cssAnimations].filter(([id]) => descendant(id)).flatMap(([id, { instances }]) => instances.map(({ animation }) => animation)
        .filter(animation => animation.targetNodeId === id)
        .filter(animation => animationProgressAt(animation) !== undefined || animation.state === "running").map(animation => animation.handle)),
      ...[...animations].filter(([id]) => descendant(id)).flatMap(([, list]) => [...list]
        .filter(animation => animationProgressAt(animation) !== undefined || animation.state === "running")
        .map(animation => animation.handle)),
    ];
  };

  const animationDeclarationStyle = (): ((id: NodeId) => ComputedStyle) => {
    const media = session.mediaEnvironment;
    return geometryMode === "cached" && media !== undefined ? session.layoutStyles(media, documentScrollY).compute : session.computed.bind(session);
  };
  let transitionDeclarationGeneration = "";
  const tickTransitions = (now: number): void => {
    const generation = animationDeclarationGeneration();
    if (transitionDeclarationGeneration !== generation) {
      transitionDeclarationGeneration = generation;
      const running = new Set(transitions.flatMap(timeline => [...timeline.running]));
      const compute = running.size === 0 ? undefined : animationDeclarationStyle();
      for (const id of running) {
        if (session.isDocumentAttached(id)) compute?.(id);
        else for (const timeline of transitions) timeline.forget(id, now);
      }
    }
    const changed = transitions.flatMap(timeline => timeline.tick(now));
    if (changed.length > 0) {
      const paintOnly = changed.every(({ node, paintOnly }) => paintOnly && isHtmlElement(session.dom.nodes.get(node)));
      invalidateAnimatedStyles(changed.map(({ node }) => node), paintOnly);
      if (!paintOnly && (elementScroll.size > 0 || documentScrollX !== 0 || documentScrollY !== 0)) {
        const tree = resolveLayoutTree();
        const documentPosition = clampDocumentScroll(documentScrollX, documentScrollY, tree ?? undefined);
        commitDocumentScroll(documentPosition.left, documentPosition.top);
        for (const [id, offset] of elementScroll) {
          const next = clampScroll(id, offset.top, offset.left, tree);
          commitElementScroll(id, next);
        }
      }
    }
    for (const { node, type, propertyName, elapsedTime, animation, pseudoElement } of transitions.flatMap(timeline => timeline.takeEvents())) {
      dispatch(node, platformEvent(type, { bubbles: true, propertyName, elapsedTime, animation, pseudoElement }));
    }
  };

  const scrollGeneration = (): string => `${scrollRevision}/${session.projectionEpoch}/${session.uiEpoch}/${session.mediaEpoch}/${session.fontRevision}`;
  const sampleScrollAnimations = (): void => {
    if (scrollAnimations.size === 0 || sampledScrollGeneration === scrollGeneration()) return;
    const tree = resolveLayoutTree();
    if (tree === null) return;
    const changed = new Set<NodeId>();
    let paintOnly = true;
    for (const animation of scrollAnimations) {
      if (refreshNamedTimeline(animation, tree)) {
        if (animation.targetNodeId !== null) changed.add(animation.targetNodeId);
        paintOnly &&= animationPaintOnly(animation);
        pendingCssAnimationSamples.set(animation, undefined);
      }
      const effect = animation.scrollEffect;
      if (effect === undefined) continue;
      const source = effect.sourceNode === undefined ? animation.nodeId : effect.sourceNode;
      const geometry = source === null ? null : scrollEffectGeometry(tree, source, effect.timeline);
      let time: number | null = null;
      let rebuilt = false;
      delete effect.geometry;
      delete effect.attachmentStart;
      delete effect.attachmentEnd;
      if (geometry !== null) {
        effect.geometry = geometry;
        const start = timelineBoundary(effect.rangeStart, false, geometry);
        const end = timelineBoundary(effect.rangeEnd, true, geometry);
        if (start !== null && end !== null && end !== start) {
          effect.attachmentStart = start;
          effect.attachmentEnd = end;
          if (effect.resolveKeyframes !== undefined) {
            const view = geometry.view;
            const key = `${start}/${end}/${geometry.maximum}/${view?.firstEntering}/${view?.lastEntering}/${view?.firstExiting}/${view?.lastExiting}`;
            if (effect.keyframeGeometry !== key) {
              effect.keyframeGeometry = key;
              animation.effect = effect.resolveKeyframes(geometry, start, end);
              rebuilt = true;
            }
          }
          const progress = (geometry.offset - start) / (end - start);
          const duration = animationEnd(animation);
          time = Number.isFinite(duration) ? progress * duration : 0;
        }
      }
      if (animation.pendingScrollPause === true && time !== null) {
        delete animation.pendingScrollPause;
        scrollAnimations.delete(animation);
      }
      if (effect.sampledTime === time && !rebuilt) { settleAnimationPromises(animation); continue; }
      effect.sampledTime = time;
      if (time !== null) animation.holdTime = time;
      if (animation.targetNodeId !== null) changed.add(animation.targetNodeId);
      paintOnly &&= animationPaintOnly(animation);
      pendingCssAnimationSamples.set(animation, undefined);
      settleAnimationPromises(animation);
    }
    if (changed.size > 0) invalidateAnimatedStyles([...changed], paintOnly);
    sampledScrollGeneration = scrollGeneration();
  };

  let cssAnimationDeclarationGeneration = "";
  const animationDeclarationGeneration = (): string => `${session.geometryEpoch - session.styleEffectRevision}/${session.uiEpoch}/${session.mediaEpoch}`;
  const tickAnimations = (nowMs: number): void => {
    documentAnimationTime = nowMs;
    const declarationGeneration = animationDeclarationGeneration();
    if (cssAnimationDeclarationGeneration !== declarationGeneration) {
      cssAnimationDeclarationGeneration = declarationGeneration;
      const compute = stylePausedAnimations.size === 0 ? undefined : animationDeclarationStyle();
      for (const id of stylePausedAnimations) if (session.isDocumentAttached(id)) compute?.(id);
    }
    if (transitionStyleDocument !== documentVersion) {
      transitionStyleDocument = documentVersion;
      if (geometryMode === "cached") {
        const viewport = geometryViewport();
        const media = session.mediaEnvironment;
        if (!media || media.widthPx !== viewport.width || media.heightPx !== viewport.height ||
            geometryObservers.size || resizeDependents.size || scrollAnimations.size || layoutTreeCache) {
          resolveLayoutTree();
        } else if (!session.presentedTextLayout(viewport, true) &&
            (viewportStyleKey !== scrollGeometryKey(viewport.width, viewport.height) ||
              session.layoutStyles(media, documentScrollY).sheets.some(sheet => sheet.keyframes?.length))) {
          const compute = session.layoutStyles(media, documentScrollY).compute;
          const work = [session.dom.root];
          while (work.length) {
            const id = work.pop()!;
            const node = session.dom.nodes.get(id);
            if (!node || node.kind === "element" && compute(id).display === "none") continue;
            if (node.shadow !== undefined) work.push(node.shadow);
            for (let i = node.children.length - 1; i >= 0; i--) work.push(node.children[i]!);
          }
        }
      } else if (geometryMode !== "stub") session.layoutSnapshot(geometryViewport());
    }
    const changed = new Set<NodeId>();
    let paintOnly = true;
    for (const animation of runningAnimations) {
      animation.startTime ??= nowMs - animation.holdTime;
      settleAnimationPromises(animation);
      const time = animationCurrentTime(animation, nowMs);
      if (time !== animation.holdTime) {
        if (animation.targetNodeId !== null) changed.add(animation.targetNodeId);
        paintOnly &&= animationPaintOnly(animation);
      }
      animation.holdTime = time;
      if (time >= animationEnd(animation)) {
        updateAnimation(animation, "finished", time, animation.startTime);
        if (animation.targetNodeId !== null) changed.delete(animation.targetNodeId);
      } else if (animation.cssName !== undefined) pendingCssAnimationSamples.set(animation, undefined);
    }
    if (changed.size > 0) invalidateAnimatedStyles([...changed], paintOnly);
    sampleScrollAnimations();
    if (transitions.some(timeline => timeline.active)) tickTransitions(nowMs);
    for (const [animation, cancelledTime] of pendingCssAnimationSamples) recordCssAnimation(animation, cancelledTime);
    pendingCssAnimationSamples.clear();
    for (const { animation, type, elapsedTime } of cssAnimationNotices.splice(0)) {
      dispatch(animation.nodeId, platformEvent(type, { bubbles: true, elapsedTime,
        animationName: animation.cssName, animation: animation.handle }));
    }
    // Rendering-step observers (Resize/IntersectionObserver) evaluate against
    // the post-animation layout at every frame boundary.
    notifyResizeDependents();
    if (geometryObservers.size > 0) scheduleGeometryCheck();
    if (options.scheduleGeometryFrame === undefined) runGeometryCheck();
  };
  const hasActiveAnimations = (): boolean =>
    transitions.some(timeline => timeline.active) || runningAnimations.size > 0 || pendingCssAnimationSamples.size > 0 ||
    geometryObservers.size > 0 && (geometryCheckPending || lastGeometryCheck !== geometryCheckRevision()) ||
    resizeDependents.size > 0 && lastResizeDependentCheck !== geometryCheckRevision() ||
    stylePausedAnimations.size > 0 && cssAnimationDeclarationGeneration !== animationDeclarationGeneration() ||
    scrollAnimations.size > 0 && sampledScrollGeneration !== scrollGeneration();

  /** Map a guest element/text wrapper back to its session node id. */
  const idOf = new WeakMap<object, NodeId>();
  /** Recover a node id from a guest wrapper value (safely, for unknown inputs). */
  const idFromWrapper = (w: unknown): NodeId | undefined =>
    typeof w === "object" && w !== null ? idOf.get(w) : undefined;

  /** Registered event listeners, per node id. */
  type ListenerCallback = GuestFn | { readonly handleEvent?: unknown };
  type Listener = { readonly type: string; readonly callback: ListenerCallback; readonly capture: boolean;
    readonly once: boolean; readonly passive: boolean; readonly document: NavigationDocument | undefined; readonly muted: boolean };
  const listeners = new Map<NodeId, Listener[]>();

  const inlineListener: GuestFn = value => {
    const event = value as GuestEvent;
    const node = idFromWrapper(event.currentTarget);
    if (node === undefined) return;
    const body = session.dom.nodes.get(node)?.attrs?.get(`on${event.type}`);
    if (body !== undefined && inlineHandlerFor(body)?.call(event.currentTarget, event) === false) event.preventDefault();
  };

  function syncInlineListener(id: NodeId, type: string): void {
    const list = listeners.get(id);
    const active = session.dom.nodes.get(id)?.attrs?.has(`on${type}`) === true &&
      !((type === "load" || type === "storage") && windowHandlerElement(id));
    const existing = list?.findIndex(item => item.type === type && item.callback === inlineListener) ?? -1;
    if (active && existing === -1) {
      const next = list ?? [];
      next.push({ type, callback: inlineListener, capture: false, once: false, passive: false, document: options.documentExecution, muted: false });
      if (list === undefined) listeners.set(id, next);
    } else if (!active && existing !== -1) {
      list!.splice(existing, 1);
      if (list!.length === 0) listeners.delete(id);
    }
  }

  function addNodeListener(id: NodeId, type: unknown, callback: unknown, listenerInit: unknown): void {
    if (typeof callback !== "function" && (typeof callback !== "object" || callback === null)) return;
    const name = String(type);
    syncInlineListener(id, name);
    const init = listenerOptions(listenerInit);
    const capture = listenerInit === true || Boolean(init?.capture);
    const root = rootElementId();
    const node = session.dom.nodes.get(id);
    const rootTarget = id === session.dom.root || id === root || node?.tag === "body" && node.parent === root;
    const passive = init?.passive === undefined ? defaultsToPassive(name) && rootTarget : Boolean(init.passive);
    const list = listeners.get(id) ?? [];
    if (list.some((listener) => listener.type === name && listener.callback === callback && listener.capture === capture)) return;
    list.push({ type: name, callback, capture, once: Boolean(init?.once), passive, document: documentExecuting() ?? options.documentExecution,
      muted: mutedScriptErrors() });
    listeners.set(id, list);
  }

  function removeNodeListener(id: NodeId, type: unknown, callback: unknown, options: unknown): void {
    const capture = options === true || Boolean(listenerOptions(options)?.capture);
    const list = listeners.get(id);
    if (list === undefined) return;
    const index = list.findIndex((listener) => listener.type === String(type) && listener.callback === callback && listener.capture === capture);
    if (index >= 0) list.splice(index, 1);
  }
  const listenerOptions = (options: unknown) =>
    (typeof options === "object" && options !== null) || typeof options === "function"
      ? options as { capture?: unknown; once?: unknown; passive?: unknown }
      : undefined;
  /** Stable CSSStyleDeclaration wrappers; element.style keeps identity and expando state.
   * WeakRef-keyed (RFC 0041): a declaration nobody references may be collected;
   * re-access mints a fresh one — identity is only observable while referenced. */
  const styleWrappers = new WrapperCache();
  /** Live per-node property state the tree does not model (checked/open/
   * value/selected/indeterminate/customError/touched/selection). Fields the
   * cascade can see mirror through {@link syncControlState} into the
   * session's `DocControl` input; `open` and `valueDirty` stay script-local. */
  const nodeState = new Map<NodeId, {
    checked?: boolean;
    open?: boolean;
    value?: string;
    selected?: boolean;
    selectedDirty?: boolean;
    indeterminate?: boolean;
    customError?: string;
    touched?: boolean;
    valueDirty?: boolean;
    selStart?: number;
    selEnd?: number;
    selDir?: "forward" | "backward" | "none";
    historyGeneration?: object;
  }>();
  const textHistory = new TextEditHistory<NodeId>();

  /** Push a control's cascade-visible fields into `DocControl` so
   * `:checked`/`:valid`/`:placeholder-shown`/… recompute (fresh map identity
   * → incremental invalidation + script-side gcs cache epoch bump). */
  function syncControlState(id: NodeId): void {
    const s = nodeState.get(id);
    const patch =
      s === undefined
        ? undefined
        : {
            ...(s.checked !== undefined ? { checked: s.checked } : {}),
            ...(s.selected !== undefined ? { selected: s.selected } : {}),
            ...(s.indeterminate !== undefined ? { indeterminate: s.indeterminate } : {}),
            ...(s.value !== undefined ? { value: s.value } : {}),
            ...(s.selStart !== undefined ? { selectionStart: s.selStart } : {}),
            ...(s.selEnd !== undefined ? { selectionEnd: s.selEnd } : {}),
            ...(s.customError !== undefined ? { customError: s.customError } : {}),
            ...(s.touched !== undefined ? { touched: s.touched } : {}),
          };
    session.setControlState(
      id,
      patch !== undefined && Object.keys(patch).length > 0 ? patch : undefined,
    );
    if (validationFor !== null && !Object.values(validityFlagsOf(validationFor)).some(Boolean)) {
      hideValidationBubble();
    }
  }

  const scriptedClicks = new Set<NodeId>();

  function patchControl(
    id: NodeId,
    fields: Partial<{
      checked: boolean;
      selected: boolean;
      selectedDirty: boolean;
      indeterminate: boolean;
      value: string;
      customError: string;
      touched: boolean;
      valueDirty: boolean;
      selStart: number;
      selEnd: number;
      selDir: "forward" | "backward" | "none";
      historyGeneration: object;
    }>,
  ): void {
    const s = nodeState.get(id) ?? {};
    Object.assign(s, fields);
    nodeState.set(id, s);
    syncControlState(id);
  }

  /** Mark a control user-committed — feeds `:user-valid`/`:user-invalid`. */
  function markTouched(id: NodeId): void {
    if (nodeState.get(id)?.touched !== true) patchControl(id, { touched: true });
  }
  /**
   * Inline `on<type>` attribute handler compiler. The guest context is created
   * by the CALLER of buildDocumentApi (the WPT runner / event loop), so it
   * injects a compiler that evals in its realm; without one, inline handlers
   * are inert. Hash navigation from link activation is injected the same way.
   * (Declared at the top of the factory, assigned from DocumentApiOptions.)
   */
  const inlineHandlerCache = new Map<string, GuestFn>();
  const bodyWindowHandlerNames = ["onload", "onstorage"] as const;
  type BodyWindowHandler = (typeof bodyWindowHandlerNames)[number];
  const bodyWindowHandlers: Record<BodyWindowHandler, GuestFn | string | null> = { onload: null, onstorage: null };
  const windowHandlerElement = (id: NodeId): boolean => {
    const tag = session.dom.nodes.get(id)?.tag;
    return (tag === "body" || tag === "frameset") && (nodeDocId.get(id) ?? 0) === 0;
  };
  const getBodyWindowHandler = (name: BodyWindowHandler): GuestFn | null => {
    const handler = bodyWindowHandlers[name];
    if (typeof handler !== "string") return handler;
    bodyWindowHandlers[name] = null;
    try {
      const compiled = inlineHandlerFor(handler);
      bodyWindowHandlers[name] = compiled;
      return compiled;
    } catch (error) {
      options.onListenerError?.(error);
      return null;
    }
  };
  const setBodyWindowHandler = (name: BodyWindowHandler, handler: unknown): void => {
    bodyWindowHandlers[name] = typeof handler === "function" ? handler as GuestFn : null;
  };

  let idIndexEpoch = -1;
  let idIndex = new Map<string, NodeId>();
  const rebuildIdIndex = (): void => {
    idIndex = new Map();
    const visit = (id: NodeId): void => {
      const node = session.dom.nodes.get(id);
      if (node === undefined) return;
      if (node.kind === "element") {
        const attrId = node.attrs?.get("id");
        if (attrId !== undefined && attrId !== "" && !idIndex.has(attrId)) {
          idIndex.set(attrId, id);
        }
      }
      for (const child of node.children) visit(child);
    };
    visit(session.dom.root);
    idIndexEpoch = collectionIdEpoch;
  };
  const findByIdIndexed = (want: string): NodeId | null => {
    if (idIndexEpoch !== collectionIdEpoch) rebuildIdIndex();
    return idIndex.get(want) ?? null;
  };
  const queries = new Map<string, NodeId[]>();
  const matchers = new Map<string, ReturnType<typeof selectorListMatcher>>();
  let queryTreeEpoch = -1;
  let retainedIds = 0;
  const matcherFor = (selector: string) => {
    let compiled = matchers.get(selector);
    if (!compiled) {
      compiled = selectorListMatcher(selector);
      if (selector.length <= 1024) {
        if (matchers.size >= 128) matchers.clear();
        matchers.set(selector, compiled);
      }
    }
    return compiled;
  };
  const queryAll = (selector: string, scopeRoot: NodeId | null, first = false): CollectionIds => {
    const trimmed = selector.trim();
    if (!trimmed) return [];
    const root = scopeRoot ?? session.dom.root;
    const simple = /^(?:[.#][\w-]+|[a-zA-Z][\w-]*|\*)$/.test(trimmed);
    const prefix = trimmed[0];
    if (first && simple && prefix === "#" && scopeRoot === null) {
      const found = findByIdIndexed(trimmed.slice(1));
      return found === null ? [] : [found];
    }
    if (queryTreeEpoch !== collectionTreeEpoch) {
      queries.clear();
      retainedIds = 0;
      queryTreeEpoch = collectionTreeEpoch;
    }
    const revision = prefix === "#" ? collectionIdEpoch : prefix === "." ? collectionClassEpoch : 0;
    const key = simple && trimmed.length <= 256 ? root + ":" + revision + ":" + trimmed : undefined;
    if (key !== undefined) {
      const cached = queries.get(key) ?? (first ? queries.get("first:" + key) : undefined);
      if (cached) return cached;
    }
    const dom = selectorDocument(root);
    const name = trimmed.slice(1);
    const lower = asciiLowercase(trimmed);
    const matches = simple ? undefined : matcherFor(trimmed);
    const tracked = dom.nodes.size >= 256 && trimmed.length <= 256 &&
      (simple ? prefix === "." : /^(?:[a-zA-Z][\w-]*)?(?:\.[a-zA-Z_-][\w-]*)+$/.test(trimmed));
    const program = tracked ? root + ":" + trimmed : undefined;
    if (program && matches) {
      const projected = session.classQueries.narrow(root, trimmed.split(".").slice(1), dom.nodes,
        node => matches(dom, node.id), first);
      if (projected) return projected;
    }
    if (program && session.classQueries.ready(program)) {
      const predicate = matches ? (node: DomNode) => matches(dom, node.id) : classPredicate([name]);
      const selected = session.classQueries.read(program, dom.nodes,
        visit => matchingElements(root, visit), predicate);
      if (first) return selected.length ? [selected.at(0)!] : [];
      if (selected instanceof RankedClasses) {
        if (selected.length <= 16) return Array.from({ length: selected.length }, (_, i) => selected.at(i)!);
        selected.shared = true;
      }
      return selected;
    }
    const accept = (node: DomNode): boolean => {
      if (matches) return matches(dom, node.id);
      if (prefix === "#") return node.attrs?.get("id") === name;
      if (prefix === ".") {
        const cls = node.attrs?.get("class");
        return !!cls && (cls === name || (cls.includes(name) && cls.split(/[\t\n\f\r ]+/).includes(name)));
      }
      return prefix === "*" || node.tag === (foldAttributeNames(node.id) ? lower : trimmed);
    };
    const out: NodeId[] = [];
    const stack = [root];
    let visited = 0;
    while (stack.length) {
      const id = stack.pop()!;
      const node = dom.nodes.get(id);
      if (!node) continue;
      visited++;
      if (id !== root && node.kind === "element" && accept(node)) {
        out.push(id);
        if (first) break;
      }
      for (let i = node.children.length - 1; i >= 0; --i) stack.push(node.children[i]!);
    }
    if (program && visited >= 256) session.classQueries.observe(program);
    if (key !== undefined && out.length <= 4096) {
      if (queries.size >= 128 || retainedIds + out.length > 16384) {
        queries.clear();
        retainedIds = 0;
      }
      retainedIds += out.length;
      queries.set(first && out.length ? "first:" + key : key, out);
    }
    return out;
  };

  /** Collect matching element descendants from a connected subtree in tree order. */
  /** Element ids under `scopeRoot` matching a tag (or all elements for "*"). */
  const matchingElements = (scopeRoot: NodeId, matches: (element: DomNode) => boolean): NodeId[] =>
    scanElements(session.dom.nodes, scopeRoot, matches);
  const elementIdsByTagName = (scopeRoot: NodeId, want: string): NodeId[] =>
    matchingElements(scopeRoot, (node) => want === "*" || node.tag === want);

  const liveCollections = new WeakMap<object, Map<string, WeakRef<object>>>();
  const collectionFor = (root: NodeId, key: string, query: () => CollectionIds, revision: () => number): object => {
    const owner = root === session.dom.root ? document : makeElementCached(root);
    let entries = liveCollections.get(owner);
    if (entries === undefined) {
      entries = new Map();
      liveCollections.set(owner, entries);
    }
    const existing = entries.get(key)?.deref();
    if (existing !== undefined) return existing;
    const collection = makeLiveCollection(query, revision, owner);
    if (entries.size >= 128 && !entries.has(key)) entries.delete(entries.keys().next().value!);
    entries.set(key, new WeakRef(collection));
    return collection;
  };

  const tagNameCollection = (root: NodeId, name: unknown): object => {
    const want = coerceGuestString(name);
    const lower = asciiLowercase(want);
    return collectionFor(root, JSON.stringify(["tag", want]), () => matchingElements(root, (node) =>
      want === "*" || (foldAttributeNames(node.id) ? node.tag === lower : qualifiedElementName(node.id) === want)), () => collectionTreeEpoch);
  };
  const namespaceCollection = (root: NodeId, namespace: unknown, localName: unknown): object => {
    const ns = namespace == null ? null : coerceGuestString(namespace) || null;
    const local = coerceGuestString(localName);
    return collectionFor(root, JSON.stringify(["namespace", ns, local]), () => matchingElements(root, (node) =>
      (local === "*" || node.tag === local) && (ns === "*" || session.elementNamespace(node.id) === ns)), () => collectionTreeEpoch);
  };

  /** Element ids under `scopeRoot` with `attr === value` (shadow-scoped getElementById). */
  const elementIdsByAttrValue = (scopeRoot: NodeId, attr: string, value: string): NodeId[] =>
    elementIdsByTagName(scopeRoot, "*").filter(
      (id) => session.dom.nodes.get(id)?.attrs?.get(attr) === value,
    );

  // --- Shadow DOM (RFC 0018) -------------------------------------------------
  // The shadow root hangs off `host.shadow` — NEVER in `children` — so light-
  // DOM queries (getElementsByTagName/querySelector) stay tree-scoped for free.
  // ---------------------------------------------------------------------------

  const enclosingShadowRootId = (id: NodeId): NodeId | undefined => enclosingShadowRoot(session.dom, id);
  const slotsInSubtree = (rootId: NodeId): NodeId[] => Array.from(shadowSlots(session.dom, rootId), (slot) => slot.id);
  const slotAssignedIds = (slotId: NodeId): readonly NodeId[] => directlyAssignedNodes(session.dom, slotId);

  /** `AssignedNodesOptions.flatten` (Web IDL boolean; absent ⇒ false). */
  const slotFlatten = (opts: unknown): boolean => {
    if (opts === null || typeof opts !== "object") return false;
    return Boolean((opts as { flatten?: unknown }).flatten);
  };

  /** Element and text children — the slotables used as a nested slot's fallback. */
  const slotableChildIds = (id: NodeId): NodeId[] =>
    (session.dom.nodes.get(id)?.children ?? []).filter((cid) => {
      const kind = session.dom.nodes.get(cid)?.kind;
      return kind === "element" || kind === "text";
    });

  /**
   * DOM "find flattened slotables". `flatten: false` is the assigned list.
   * `flatten: true` replaces an assigned slot (whose root is a shadow root)
   * with that slot's flattened nodes, or with its own slotable children when
   * that list is empty. A cycle returns nothing rather than looping.
   */
  const flattenedSlotables = (slotId: NodeId, flatten: boolean, seen?: Set<NodeId>): readonly NodeId[] => {
    if (enclosingShadowRootId(slotId) === undefined) return [];
    const assigned = slotAssignedIds(slotId);
    if (!flatten) return assigned;
    const stack = seen ?? new Set<NodeId>();
    if (stack.has(slotId)) return [];
    stack.add(slotId);
    const result: NodeId[] = [];
    for (const nodeId of assigned.length > 0 ? assigned : slotableChildIds(slotId)) {
      const node = session.dom.nodes.get(nodeId);
      if (node?.kind === "element" && node.tag === "slot" && enclosingShadowRootId(nodeId) !== undefined) {
        result.push(...flattenedSlotables(nodeId, true, stack));
      } else {
        result.push(nodeId);
      }
    }
    stack.delete(slotId);
    return result;
  };

  const assignedSlotFor = (id: NodeId): NodeId | undefined => directlyAssignedSlot(session.dom, id);
  const assignedSlotOf = function (this: unknown): object | null {
    const id = idFromWrapper(this);
    const sid = id === undefined ? undefined : assignedSlotFor(id);
    if (sid === undefined) return null;
    const root = enclosingShadowRootId(sid);
    return root === undefined || session.dom.nodes.get(root)?.attrs?.get("mode") === "closed" ? null : makeElementCached(sid);
  };
  const shadowHostTags = new Set(["article", "aside", "blockquote", "body", "div", "footer",
    "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav", "p", "section", "span"]);
  const attachShadowTo = (id: NodeId, init: unknown): object => {
    const settings = init as { mode?: unknown; slotAssignment?: unknown; clonable?: unknown; serializable?: unknown; delegatesFocus?: unknown } | null;
    const mode = settings?.mode;
    if (mode !== "open" && mode !== "closed") throw new RealmTypeError("Expected an open or closed shadow root");
    const assignment = settings?.slotAssignment ?? "named";
    if (assignment !== "named" && assignment !== "manual") throw new RealmTypeError("Invalid shadow slot assignment mode");
    const node = session.dom.nodes.get(id);
    const tag = node?.tag ?? "";
    if (node?.kind !== "element" || (!shadowHostTags.has(tag) && !isValidCustomElementName(tag))) {
      throw new DOMException(`'${tag || "node"}' does not support shadow roots`, "NotSupportedError");
    }
    if (ceDefinitionFor(id)?.disableShadow === true) {
      throw new DOMException("The custom element definition disables shadow roots", "NotSupportedError");
    }
    const root = session.attachShadow(id, mode, assignment);
    if (root === null) throw new DOMException("This element already has a shadow root", "NotSupportedError");
    for (const flag of ["clonable", "serializable", "delegatesFocus"] as const) {
      if (settings?.[flag]) session.setAttribute(root, flag, "true");
    }
    const owner = nodeDocId.get(id);
    if (owner !== undefined) nodeDocId.set(root, owner);
    mutations += 1;
    return makeElementCached(root);
  };

  /** Element ids under `scopeRoot` whose class attribute contains every token. */
  const classNameQuery = (root: NodeId, tokens: readonly string[]): (() => CollectionIds) => {
    if (!tokens.length) return () => [];
    const matches = classPredicate(tokens);
    const selector = tokens.length === 1 && /^[\w-]+$/.test(tokens[0]!) ? "." + tokens[0]! : JSON.stringify(tokens);
    const key = root + ":" + selector;
    const scan = (visit: (node: DomNode) => boolean) => matchingElements(root, visit);
    return () => {
      if (selector.length > 256 || session.dom.nodes.size < 256) return scan(matches);
      return session.classQueries.read(key, session.dom.nodes, scan, matches);
    };
  };
  const classNameCollection = (root: NodeId, names: unknown): object => {
    const tokens = [...new Set(coerceGuestString(names).split(/[\t\n\f\r ]+/).filter(Boolean))].sort();
    return collectionFor(root, JSON.stringify(["class", ...tokens]), classNameQuery(root, tokens), () => collectionClassEpoch);
  };

  type LiveCollectionState = {
    readonly snapshotIds: () => CollectionIds;
    readonly namedIds: () => ReadonlyMap<string, NodeId>;
  };
  const liveCollectionStates = new WeakMap<object, LiveCollectionState>();
  function HTMLCollectionCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  Object.defineProperty(HTMLCollectionCtor, "name", { value: "HTMLCollection", configurable: true });
  const liveCollectionState = (value: object): LiveCollectionState => {
    const state = liveCollectionStates.get(value);
    if (state === undefined) throw new RealmTypeError("Illegal invocation");
    return state;
  };
  const collectionItem = (state: LiveCollectionState, index: number): object | null => {
    const id = state.snapshotIds().at(index);
    return id === undefined ? null : makeElementCached(id);
  };
  Object.defineProperties(HTMLCollectionCtor.prototype, {
    length: { configurable: true, enumerable: true, get(this: object): number { return liveCollectionState(this).snapshotIds().length; } },
    item: {
      configurable: true, enumerable: true, writable: true,
      value(this: object, index: unknown): object | null {
        if (arguments.length === 0 || typeof index === "bigint" || typeof index === "symbol") throw new RealmTypeError("Expected an index");
        return collectionItem(liveCollectionState(this), Number(index) >>> 0);
      },
    },
    namedItem: {
      configurable: true, enumerable: true, writable: true,
      value(this: object, rawName: unknown): object | null {
        if (arguments.length === 0) throw new RealmTypeError("Expected a name");
        const id = liveCollectionState(this).namedIds().get(coerceGuestString(rawName));
        return id === undefined ? null : makeElementCached(id);
      },
    },
    [Symbol.iterator]: {
      configurable: true, writable: true,
      value(this: object): Generator<object> {
        const state = liveCollectionState(this);
        return (function* () {
          for (let index = 0; index < state.snapshotIds().length; index++) yield makeElementCached(state.snapshotIds().at(index)!);
        })();
      },
    },
    [Symbol.toStringTag]: { value: "HTMLCollection", configurable: true },
  });
  const isIndexKey = (prop: string): boolean => {
    const first = prop.charCodeAt(0);
    if (prop.length === 1) return first >= 48 && first <= 57;
    if (!(first >= 49 && first <= 57)) return false;
    for (let i = 1; i < prop.length; i++) {
      const code = prop.charCodeAt(i);
      if (code < 48 || code > 57) return false;
    }
    return true;
  };
  const isCollectionIndex = (prop: PropertyKey): prop is string =>
    typeof prop === "string" && prop.length <= 10 && isIndexKey(prop) && (prop.length < 10 || Number(prop) < 0xffffffff);
  const makeLiveCollection = (queryIds: (owner?: object) => CollectionIds, revision = () => collectionMutationEpoch, owner?: object): object => {
    let observed = -1;
    let ids: readonly NodeId[] = [];
    let ranked: WeakRef<RankedClasses> | undefined;
    let nameEpoch = -1;
    let nameRevision = -1;
    let names = new Map<string, NodeId>();
    const snapshotIds = (): CollectionIds => {
      const current = revision();
      const prior = ranked?.deref();
      if (observed === current && (!ranked || prior)) return prior ?? ids;
      const next = queryIds(owner);
      observed = current;
      if (next instanceof RankedClasses) {
        if (next !== prior) {
          ranked = new WeakRef(next);
          ids = [];
        }
        return next;
      }
      ranked = undefined;
      ids = next.filter(id => session.dom.nodes.has(id));
      return ids;
    };
    const namedIds = (): ReadonlyMap<string, NodeId> => {
      const list = snapshotIds();
      if (nameEpoch !== collectionMutationEpoch || nameRevision !== observed) {
        nameEpoch = collectionMutationEpoch;
        nameRevision = observed;
        names = new Map();
        for (const id of list) {
          const node = session.dom.nodes.get(id);
          if (node === undefined) continue;
          const idAttr = node.attrs?.get("id");
          const nameAttr = isHtmlElement(node) ? node.attrs?.get("name") : undefined;
          if (idAttr && !names.has(idAttr)) names.set(idAttr, id);
          if (nameAttr && !names.has(nameAttr)) names.set(nameAttr, id);
        }
      }
      return names;
    };
    const target = Object.create(HTMLCollectionCtor.prototype as object) as object;
    const visibleName = (prop: PropertyKey): prop is string =>
      typeof prop === "string" && !isCollectionIndex(prop) && !Reflect.has(target, prop) && namedIds().has(prop);
    const collection = new Proxy(target, {
      get(_target, prop, receiver) {
        if (isCollectionIndex(prop)) {
          const id = snapshotIds().at(Number(prop));
          if (id !== undefined) return makeElementCached(id);
        } else if (visibleName(prop)) {
          return makeElementCached(namedIds().get(prop)!);
        }
        return Reflect.get(target, prop, receiver) as unknown;
      },
      has(_target, prop) {
        if (isCollectionIndex(prop) && Number(prop) < snapshotIds().length) return true;
        return Reflect.has(target, prop) || visibleName(prop);
      },
      ownKeys() {
        const indices = Array.from({ length: snapshotIds().length }, (_, index) => String(index));
        const supported = [...namedIds().keys()].filter(visibleName);
        return [...indices, ...supported, ...Reflect.ownKeys(target)];
      },
      getOwnPropertyDescriptor(_target, prop) {
        const ordinary = Reflect.getOwnPropertyDescriptor(target, prop);
        if (ordinary !== undefined) return ordinary;
        if (isCollectionIndex(prop)) {
          const id = snapshotIds().at(Number(prop));
          return id === undefined ? undefined : { value: makeElementCached(id), writable: false, enumerable: true, configurable: true };
        }
        if (visibleName(prop)) return { value: makeElementCached(namedIds().get(prop)!), writable: false, enumerable: false, configurable: true };
        return undefined;
      },
      defineProperty(_target, prop, descriptor) {
        if (isCollectionIndex(prop) || visibleName(prop)) return false;
        return Reflect.defineProperty(target, prop, descriptor);
      },
      set(_target, prop, value, receiver) {
        if (receiver === collection && (isCollectionIndex(prop) || visibleName(prop))) return false;
        return Reflect.set(target, prop, value, receiver);
      },
      deleteProperty(_target, prop) {
        if (Reflect.getOwnPropertyDescriptor(target, prop) !== undefined) return Reflect.deleteProperty(target, prop);
        if (isCollectionIndex(prop) && Number(prop) < snapshotIds().length || visibleName(prop)) return false;
        return true;
      },
      preventExtensions: () => false,
    });
    liveCollectionStates.set(collection, { snapshotIds, namedIds });
    return collection;
  };

  /**
   * NodeList (DOM §7.1): `childNodes` returns a LIVE NodeList,
   * `querySelectorAll` a STATIC one. Same array-like surface as
   * HTMLCollection but WITHOUT the named getter, plus forEach; the
   * NodeListCtor.prototype ancestor makes `instanceof NodeList` work.
   */
  const NodeListCtor = function NodeList(): never {
    throw new Error("Illegal constructor");
  } as unknown as new () => object;
  Object.setPrototypeOf(NodeListCtor.prototype as object, Object.prototype);
  const makeNodeList = (snapshotIds: () => CollectionIds): object => {
    const valuesIterator = function* (): Generator<object> {
      for (const id of snapshotIds()) yield makeElementCached(id);
    };
    const methods: Record<string, unknown> = {
      item: (index: unknown): object | null => {
        const list = snapshotIds();
        const i = Math.trunc(Number(index));
        if (!Number.isFinite(i) || i < 0 || i >= list.length) return null;
        return makeElementCached(list.at(i)!);
      },
      forEach: (callback: unknown, thisArg?: unknown): void => {
        if (typeof callback !== "function") return;
        const list = snapshotIds();
        for (let i = 0; i < list.length; i += 1) {
          (callback as (n: object, i: number, l: object) => void).call(
            thisArg,
            makeElementCached(list.at(i)!),
            i,
            proxyRef,
          );
        }
      },
      keys: function* (): Generator<number> {
        let i = 0;
        for (const _ of snapshotIds()) yield i++;
      },
      values: function* (): Generator<object> {
        yield* valuesIterator();
      },
      entries: function* (): Generator<[number, object]> {
        let i = 0;
        for (const id of snapshotIds()) yield [i++, makeElementCached(id)];
      },
      [Symbol.iterator]: valuesIterator,
      toString: () => "[object NodeList]",
    };
    const proxyRef: object = new Proxy(methods, {
      getPrototypeOf(): object | null {
        return NodeListCtor.prototype as object;
      },
      get(_target, prop) {
        if (typeof prop === "symbol") return Reflect.get(methods, prop) as unknown;
        if (isIndexKey(prop)) {
          const list = snapshotIds();
          const i = Number(prop);
          return i < list.length ? makeElementCached(list.at(i)!) : undefined;
        }
        switch (prop) {
          case "length":
            return snapshotIds().length;
          default:
            return Reflect.get(methods, prop);
        }
      },
      has(_target, prop) {
        if (typeof prop === "string" && isIndexKey(prop)) return Number(prop) < snapshotIds().length;
        if (prop === "length") return true;
        return prop in methods;
      },
      ownKeys() {
        const keys = Array.from({ length: snapshotIds().length }, (_, i) => String(i));
        keys.push("length");
        return keys;
      },
      getOwnPropertyDescriptor(_target, prop) {
        if (typeof prop === "string" && isIndexKey(prop)) {
          const list = snapshotIds();
          const i = Number(prop);
          if (i < list.length) {
            return { value: makeElementCached(list.at(i)!), writable: true, enumerable: true, configurable: true };
          }
          return undefined;
        }
        if (prop === "length") {
          // configurable:true satisfies the proxy target-invariant check (the plain
          // methods object has no own 'length'); live semantics still hold — reads
          // re-query and assignment is rejected by the set trap.
          return { value: snapshotIds().length, writable: false, enumerable: true, configurable: true };
        }
        return undefined;
      },
      set(_target, prop, value) {
        return Reflect.set(methods, prop, value);
      },
    });
    return proxyRef;
  };

  const selectorDocument = (id: NodeId): DomTree => {
    const dom = session.dom;
    if (dom.uiState?.target === undefined || (nodeDocId.get(id) ?? 0) === 0) return dom;
    return { ...dom, uiState: { ...dom.uiState, target: undefined } };
  };

  /** Whether `id`'s element matches `selector` (full selector engine). */
  const matchesSel = (id: NodeId, selector: string): boolean => {
    const node = session.dom.nodes.get(id);
    if (node === undefined || node.kind !== "element") return false;
    return matcherFor(selector)(selectorDocument(id), id);
  };

  const localCloneSource: NodeCloneSource = {
    session,
    prefix: (id) => elementPrefixOf(id),
    template: (id) => session.dom.nodes.get(id)?.templateContent,
    inert: (id) => inertParsedScripts.has(id),
    computedStyle: getComputedStyle,
    resizeGeometry: () => resizeGeometryReader(),
    watchResizeGeometry: listener => watchResizeGeometry(listener),
  };

  const cloneSubtree = (sourceId: NodeId, deep: boolean, from = localCloneSource, documentId?: number): NodeId | null => {
    const source = from.session.dom.nodes.get(sourceId);
    if (source === undefined || source.kind === "document") return null;
    let cloneId: NodeId;
    if (source.kind === "element") {
      cloneId = session.createElement(source.tag ?? "", source.customElementIs, from.session.elementNamespace(sourceId));
      session.copyAttributes(sourceId, cloneId, from.session);
      const prefix = from.prefix(sourceId);
      if (prefix !== undefined) elementPrefixes.set(cloneId, prefix);
    } else if (source.documentType !== undefined) {
      cloneId = session.createDocumentType(source.documentType);
    } else if (source.kind === "text") {
      cloneId = session.createTextNode(source.text ?? "", source.cdataSection);
    } else {
      cloneId = session.createComment(source.text ?? "", source.processingInstructionTarget);
    }
    const owner = documentId ?? nodeDocId.get(sourceId);
    if (owner !== undefined && owner !== 0) nodeDocId.set(cloneId, owner);
    if (from.inert(sourceId)) inertParsedScripts.add(cloneId);
    if (deep) {
      const contentId = from.template(sourceId);
      const cloneContent = session.dom.nodes.get(cloneId)?.templateContent;
      if (contentId !== undefined && cloneContent !== undefined) {
        for (const childId of from.session.dom.nodes.get(contentId)?.children ?? []) {
          const childCloneId = cloneSubtree(childId, true, from, documentId);
          if (childCloneId !== null) session.appendChild(cloneContent, childCloneId);
        }
      }
      for (const childId of source.children) {
        const childCloneId = cloneSubtree(childId, true, from, documentId);
        if (childCloneId !== null) session.appendChild(cloneId, childCloneId);
      }
    }
    const shadow = source.shadow === undefined ? undefined : from.session.dom.nodes.get(source.shadow);
    if (shadow?.attrs?.get("clonable") === "true") {
      const root = session.attachShadow(cloneId, shadow.attrs.get("mode") === "closed" ? "closed" : "open",
        shadow.slotAssignment ?? "named");
      if (root !== null) {
        if (owner !== undefined && owner !== 0) nodeDocId.set(root, owner);
        for (const [name, value] of shadow.attrs) session.setAttribute(root, name, value);
        for (const childId of shadow.children) {
          const childCloneId = cloneSubtree(childId, true, from, documentId);
          if (childCloneId !== null) session.appendChild(root, childCloneId);
        }
      }
    }
    return cloneId;
  };

  const importNodeInto = (docId: number, node: unknown, deep: unknown): object => {
    if (node !== null && typeof node === "object" && (node as { nodeType?: unknown }).nodeType === 9) {
      throw new DOMException("Documents cannot be imported", "NotSupportedError");
    }
    const attribute = attributeApi.fromNode(node);
    if (attribute !== undefined) return attributeApi.import(attribute, docWrapperById.get(docId) ?? documentRef);
    const original = typeof node === "object" && node !== null ? nodeCloneSources.get(node) : undefined;
    if (original === undefined) throw new RealmTypeError("Expected a Node");
    const { source, id } = original;
    if (source.session.dom.nodes.get(id)?.tag === "#shadow-root") {
      throw new DOMException("Shadow roots cannot be imported", "NotSupportedError");
    }
    const clone = cloneSubtree(id, Boolean(deep), source, docId);
    if (clone === null) throw new TypeError("Expected a Node");
    return makeElementCached(clone);
  };

  /** Compare two nodes by DOM structure/data, not wrapper identity or node ids. */
  const nodesStructurallyEqual = (leftId: NodeId, rightId: NodeId): boolean => {
    const left = session.dom.nodes.get(leftId);
    const right = session.dom.nodes.get(rightId);
    if (left === undefined || right === undefined) return false;
    if (left.kind !== right.kind || left.cdataSection !== right.cdataSection) return false;
    if (left.kind === "element" && (left.tag ?? "") !== (right.tag ?? "")) return false;
    if ((left.kind === "text" || left.kind === "comment") && (left.text ?? "") !== (right.text ?? "")) return false;
    if (left.kind === "doctype" && (left.documentType?.name !== right.documentType?.name ||
        left.documentType?.publicId !== right.documentType?.publicId || left.documentType?.systemId !== right.documentType?.systemId)) return false;
    const leftAttrs = left.attrs ?? new Map<string, string>();
    const rightAttrs = right.attrs ?? new Map<string, string>();
    if (leftAttrs.size !== rightAttrs.size) return false;
    for (const [name, value] of leftAttrs) {
      if (rightAttrs.get(name) !== value) return false;
    }
    if (left.children.length !== right.children.length) return false;
    for (let i = 0; i < left.children.length; i += 1) {
      const leftChild = left.children[i];
      const rightChild = right.children[i];
      if (leftChild === undefined || rightChild === undefined) return false;
      if (!nodesStructurallyEqual(leftChild, rightChild)) return false;
    }
    return true;
  };

  /** Put a subtree into normalized DOM form: no empty/adjacent text nodes. */
  const normalizeSubtree = (targetId: NodeId): boolean => {
    const target = session.dom.nodes.get(targetId);
    if (target === undefined || target.kind === "text" || target.kind === "comment") return false;
    let changed = false;

    for (const childId of [...target.children]) {
      const child = session.dom.nodes.get(childId);
      if (child?.kind === "element" || child?.kind === "document") {
        changed = normalizeSubtree(childId) || changed;
      }
    }

    let head: DomNode | null = null;
    let following: DomNode[] = [];
    const flush = (): void => {
      if (head !== null && following.length > 0) {
        session.mergeTextRun(head, following);
        changed = true;
      }
      head = null;
      following = [];
    };
    for (const childId of [...(session.dom.nodes.get(targetId)?.children ?? [])]) {
      const child = session.dom.nodes.get(childId);
      if (child === undefined || child.parent !== targetId) continue;
      if (child.kind !== "text" || child.cdataSection === true) {
        flush();
      } else if (head !== null) {
        following.push(child);
      } else if ((child.text ?? "") === "") {
        session.removeChild(targetId, childId);
        changed = true;
      } else {
        head = child;
      }
    }
    flush();

    return changed;
  };

  /** DOM Standard document-position comparison, computed from the live tree. */
  const compareNodeDocumentPosition = (referenceId: NodeId, otherId: NodeId): number => {
    if (referenceId === otherId) return 0;

    const referencePath = ancestorPath(referenceId);
    const otherPath = ancestorPath(otherId);
    const referenceRoot = referencePath[referencePath.length - 1];
    const otherRoot = otherPath[otherPath.length - 1];

    if (referenceRoot === undefined || otherRoot === undefined || referenceRoot !== otherRoot) {
      const direction =
        Number(referenceId) < Number(otherId)
          ? DOCUMENT_POSITION_FOLLOWING
          : DOCUMENT_POSITION_PRECEDING;
      return DOCUMENT_POSITION_DISCONNECTED | DOCUMENT_POSITION_IMPLEMENTATION_SPECIFIC | direction;
    }

    if (referencePath.includes(otherId)) {
      return DOCUMENT_POSITION_CONTAINS | DOCUMENT_POSITION_PRECEDING;
    }
    if (otherPath.includes(referenceId)) {
      return DOCUMENT_POSITION_CONTAINED_BY | DOCUMENT_POSITION_FOLLOWING;
    }

    const referenceFromRoot = [...referencePath].reverse();
    const otherFromRoot = [...otherPath].reverse();
    let i = 0;
    while (
      i < referenceFromRoot.length &&
      i < otherFromRoot.length &&
      referenceFromRoot[i] === otherFromRoot[i]
    ) {
      i += 1;
    }

    const commonAncestor = referenceFromRoot[i - 1];
    const referenceBranch = referenceFromRoot[i];
    const otherBranch = otherFromRoot[i];
    const siblings = commonAncestor === undefined ? [] : (session.dom.nodes.get(commonAncestor)?.children ?? []);
    const referenceIndex = referenceBranch === undefined ? -1 : siblings.indexOf(referenceBranch);
    const otherIndex = otherBranch === undefined ? -1 : siblings.indexOf(otherBranch);
    return referenceIndex < otherIndex ? DOCUMENT_POSITION_FOLLOWING : DOCUMENT_POSITION_PRECEDING;
  };

  const insertionNodes = (id: NodeId): NodeId[] => {
    const node = session.dom.nodes.get(id);
    return node?.tag === "#document-fragment" ? [...node.children] : [id];
  };

  const validateDocumentTypes = (parent: NodeId, nodes: readonly NodeId[]): void => {
    if (session.dom.nodes.get(parent)?.kind !== "document" && nodes.some((node) => session.dom.nodes.get(node)?.kind === "doctype")) {
      throw new DOMException("DocumentType can only be inserted into a document", "HierarchyRequestError");
    }
  };

  function nodesForInsertion(parent: NodeId, id: NodeId, ref: NodeId | null): NodeId[] {
    const container = session.dom.nodes.get(parent);
    const source = session.dom.nodes.get(id);
    if (container === undefined || (container.kind !== "element" && container.kind !== "document") ||
        source === undefined || source.kind === "document" || source.tag === "#shadow-root" || nodeInside(parent, id)) {
      throw new DOMException("The node cannot be inserted here", "HierarchyRequestError");
    }
    if (ref !== null && !container.children.includes(ref)) {
      throw new DOMException("The reference node is not a child of this node", "NotFoundError");
    }
    const nodes = insertionNodes(id);
    validateDocumentTypes(parent, nodes);
    if (container.kind !== "document") return nodes;

    const moving = new Set(nodes);
    const proposed = container.children.filter((child) => !moving.has(child));
    const next = ref === id ? container.children[container.children.indexOf(id) + 1] ?? null : ref;
    proposed.splice(next === null ? proposed.length : proposed.indexOf(next), 0, ...nodes);
    let element = false;
    let doctype = false;
    for (const child of proposed) {
      const kind = session.dom.nodes.get(child)?.kind;
      if (kind === "text" || kind === "document" || kind === "element" && element || kind === "doctype" && (element || doctype)) {
        throw new DOMException("This node cannot be inserted into the document at this position", "HierarchyRequestError");
      }
      element ||= kind === "element";
      doctype ||= kind === "doctype";
    }
    return nodes;
  }

  function insertPreparedChildren(parent: NodeId, nodes: readonly NodeId[], ref: NodeId | null): void {
    for (const node of nodes) ensureAdopted(parent, node);
    session.editChildList(parent, [], nodes, ref);
    if (nodes.length === 0) return;
    mutations += 1;
    notifyDynamicScripts(nodes);
    for (const node of nodes) connectBlankIframes(node);
  }

  const insertWrappedNode = (parent: NodeId, id: NodeId, ref: NodeId | null): void => {
    insertPreparedChildren(parent, nodesForInsertion(parent, id, ref), ref);
  };

  function insertDocumentChild(root: NodeId, node: unknown, before: unknown): unknown {
    rejectAttributeInsertion(node);
    const id = idFromWrapper(node);
    if (id === undefined) throw new RealmTypeError("Expected a Node");
    const ref = before == null ? null : idFromWrapper(before);
    if (ref === undefined) throw new RealmTypeError("Expected a reference Node");
    if (ref !== id) insertWrappedNode(root, id, ref);
    return node;
  }

  const removeWrappedChild = (parent: NodeId, child: unknown): unknown => withCeReactions(() => {
    const id = idFromWrapper(child);
    if (id === undefined) throw new RealmTypeError("removeChild expects a Node");
    if (session.dom.nodes.get(id)?.parent !== parent) {
      throw new DOMException("The node to be removed is not a child of this node", "NotFoundError");
    }
    session.removeChild(parent, id);
    mutations += 1;
    return child;
  });

  /** Convert ParentNode variadic arguments into nodes, using Text nodes for strings. */
  const nodeIdsFromParentNodeArgs = (values: unknown[]): NodeId[] => {
    const out: NodeId[] = [];
    for (const value of values) {
      const id = idFromWrapper(value);
      if (id === undefined) {
        out.push(session.createTextNode(String(value)));
        continue;
      }
      out.push(...insertionNodes(id));
    }
    return out;
  };

  const replaceParentChildren = (parent: NodeId, values: unknown[]): void => {
    const nodes = nodeIdsFromParentNodeArgs(values);
    for (const node of nodes) ensureAdopted(parent, node);
    session.editChildList(parent, session.dom.nodes.get(parent)?.children ?? [], nodes, null);
    mutations += 1;
    notifyDynamicScripts(nodes);
    for (const node of nodes) connectBlankIframes(node);
  };

  /**
   * After any tree insertion, <script> elements inserted from guest script
   * (not parser-created) get executed per HTML script-element semantics:
   * "when a script element that is not parser-inserted becomes connected,
   * fetch and run it." The runner's hook does the fetch/eval; this is a
   * no-op when no hook was injected (standalone callers).
   */
  const notifyDynamicScripts = (ids: readonly (NodeId | null | undefined)[]): void => {
    if (options.onDynamicScript === undefined) return;
    const pending: NodeId[] = [];
    for (let i = ids.length - 1; i >= 0; i--) {
      const id = ids[i];
      if (id == null) continue;
      const node = session.dom.nodes.get(id);
      if (node?.kind === "text" && node.parent !== null && session.dom.nodes.get(node.parent)?.tag === "script") {
        pending.push(node.parent);
      } else if (node?.kind === "element" && (node.tag === "script" || node.children.length || node.shadow !== undefined) &&
          session.isDocumentAttached(id)) pending.push(id);
    }
    while (pending.length) {
      const id = pending.pop()!;
      const node = session.dom.nodes.get(id);
      if (node?.kind !== "element") continue;
      if (node.tag === "script") {
        if (!inertParsedScripts.has(id) && session.isDocumentAttached(id)) options.onDynamicScript(id);
      } else if (node.tag !== "template") {
        for (let i = node.children.length - 1; i >= 0; i--) pending.push(node.children[i]!);
        if (node.shadow !== undefined) pending.push(node.shadow);
      }
    }
  };

  /** Detach nodes before variadic insertion, mirroring DOM's convert-nodes step. */
  const detachForVariadicInsert = (ids: readonly NodeId[]): void => {
    for (const id of ids) {
      const parent = session.dom.nodes.get(id)?.parent ?? null;
      if (parent !== null) session.removeChild(parent, id);
    }
  };

  /** Insert variadic ParentNode content at either edge of `parentId`. */
  const insertParentNodeContent = (parentId: NodeId, values: unknown[], edge: "append" | "prepend"): void => {
    if (values.length === 0) return;
    const ids = nodeIdsFromParentNodeArgs(values);
    const ref = edge === "prepend" ? (session.dom.nodes.get(parentId)?.children[0] ?? null) : null;
    for (const id of ids) ensureAdopted(parentId, id);
    session.editChildList(parentId, [], ids, ref);
    mutations += 1;
    notifyDynamicScripts(ids);
  };

  /** Insert variadic ChildNode content before or after `targetId` in its parent. */
  const insertChildNodeContent = (targetId: NodeId, values: unknown[], side: "before" | "after"): void => {
    if (values.length === 0) return;
    const parentId = session.dom.nodes.get(targetId)?.parent ?? null;
    if (parentId === null) return;
    const ids = nodeIdsFromParentNodeArgs(values);
    const moving = new Set(ids);
    const siblings = session.dom.nodes.get(parentId)?.children ?? [];
    const targetIndex = siblings.indexOf(targetId);
    if (targetIndex < 0) return;
    const viable =
      side === "before"
        ? [...siblings.slice(0, targetIndex)].reverse().find((id) => !moving.has(id))
        : siblings.slice(targetIndex + 1).find((id) => !moving.has(id));
    detachForVariadicInsert(ids);
    let ref: NodeId | null = null;
    if (side === "before") {
      const kids = session.dom.nodes.get(parentId)?.children ?? [];
      ref = viable === undefined ? (kids[0] ?? null) : (kids[kids.indexOf(viable) + 1] ?? null);
    } else {
      ref = viable ?? null;
    }
    for (const id of ids) {
      session.insertBefore(parentId, id, ref);
    }
    mutations += 1;
    notifyDynamicScripts(ids);
  };

  /** Replace a ChildNode receiver with variadic content at its old position. */
  const replaceChildNodeContent = (targetId: NodeId, values: unknown[]): void => {
    const parentId = session.dom.nodes.get(targetId)?.parent ?? null;
    if (parentId === null) return;
    const ids = nodeIdsFromParentNodeArgs(values);
    const moving = new Set(ids);
    const siblings = session.dom.nodes.get(parentId)?.children ?? [];
    const targetIndex = siblings.indexOf(targetId);
    if (targetIndex < 0) return;
    const viableNextSibling = siblings.slice(targetIndex + 1).find((id) => !moving.has(id)) ?? null;
    detachForVariadicInsert(ids);
    if (session.dom.nodes.get(targetId)?.parent === parentId) {
      session.removeChild(parentId, targetId);
    }
    const ref = viableNextSibling !== null && session.dom.nodes.get(viableNextSibling)?.parent === parentId
      ? viableNextSibling
      : null;
    for (const id of ids) {
      session.insertBefore(parentId, id, ref);
    }
    mutations += 1;
    notifyDynamicScripts(ids);
  };

  /**
   * DOM §4.4 insertAdjacent: insert `ids` relative to `targetId` at the given
   * position. "beforebegin"/"afterend" require a parent (throw SyntaxError per
   * spec when the receiver has none); returns whether any node was inserted.
   */
  const insertAdjacentNodes = (targetId: NodeId, ids: readonly NodeId[], position: unknown): boolean => {
    const where = coerceGuestString(position).toLowerCase();
    if (where !== "beforebegin" && where !== "afterbegin" && where !== "beforeend" && where !== "afterend") {
      throw new SyntaxError(`insertAdjacent: invalid position '${coerceGuestString(position)}'`);
    }
    const parentId = session.dom.nodes.get(targetId)?.parent ?? null;
    if (parentId === null && (where === "beforebegin" || where === "afterend")) {
      throw new SyntaxError("insertAdjacent: no parent for 'beforebegin'/'afterend'");
    }
    detachForVariadicInsert(ids);
    let parentIdUsed: NodeId = targetId;
    let ref: NodeId | null = null;
    if (where === "beforebegin") {
      parentIdUsed = parentId as NodeId;
      ref = targetId;
    } else if (where === "afterend") {
      parentIdUsed = parentId as NodeId;
      // after `targetId` — ref must be the real next sibling (null would append).
      const kids = session.dom.nodes.get(parentId as NodeId)?.children ?? [];
      const targetIndex = kids.indexOf(targetId);
      ref = targetIndex >= 0 ? (kids[targetIndex + 1] ?? null) : null;
    } else if (where === "afterbegin") {
      parentIdUsed = targetId;
      ref = (session.dom.nodes.get(targetId)?.children[0] ?? null);
    } else {
      parentIdUsed = targetId;
      ref = null;
    }
    for (const id of ids) {
      session.insertBefore(parentIdUsed, id, ref);
    }
    mutations += 1;
    return ids.length > 0;
  };

  /** A guest-visible node wrapper bound to a node id in the session. */
  let documentRef: object | null = null;
  /**
   * Node document identity. Absent means the main document (`0`). A node
   * moved by `adoptNode` records the destination document here.
   */
  const nodeDocId = new Map<NodeId, number>();
  const docWrapperById = new Map<number, object>();
  const templateDocuments = new Map<number, number>();
  const inertTemplateDocuments = new Set<number>();
  let nextForeignDocId = 1;
  let adoptNodeInto: (docId: number, node: unknown) => object = () => {
    throw new TypeError("adoptNode is unavailable");
  };
  let createHTMLDocument: (title: unknown) => object = () => {
    throw new TypeError("createHTMLDocument is unavailable");
  };
  let createXMLDocument: (namespace: unknown, name: unknown, doctype?: unknown) => object = () => {
    throw new TypeError("createDocument is unavailable");
  };
  let ensureAdopted: (parentId: NodeId, childId: NodeId) => void = () => {};
  /**
   * `[CEReactions]`: DOM writes enqueue lifecycle reactions, then this invokes
   * them before the write returns. Outside a scope, reactions wait on the
   * backup element queue until the next microtask checkpoint.
   */
  let withCeReactions: <T>(fn: () => T) => T = (fn) => fn();
  const cookieJar = options.cookieJar ?? new CookieJar();
  const canvasContexts = new Map<NodeId, object>();
  /** Which context mode a canvas is locked into (first getContext wins). */
  const canvasKinds = new Map<NodeId, "2d" | "webgl">();
  const canvasEngines = new Map<NodeId, Canvas2DEngine>();
  const webglSurfaces = new Map<NodeId, CanvasWebGLSurface>();
  const offscreenWebGL = new WeakMap<object, CanvasWebGLSurface>();
  const webglCanvases = new Set<CanvasWebGLSurface>();
  // drawImage(canvasElement)/OffscreenCanvas source resolution — guest-facing
  // objects map back to their engine through this registry.
  const canvasObjects = new WeakMap<object, Canvas2DEngine>();
  const isCanvasDrawSource = (source: unknown): boolean => {
    if (typeof source !== "object" || source === null) return false;
    const id = idOf.get(source);
    return canvasObjects.has(source) || offscreenWebGL.has(source) || id !== undefined && session.dom.nodes.get(id)?.tag === "canvas";
  };
  /** `ImageBitmap` → its immutable decoded pixels. */
  const { ImageBitmap: ImageBitmapCtor, bitmapImages, makeImageBitmap, createImageBitmap } =
    createImageBitmapApi(() => RealmPromise, source => imageBitmapPixels(source), message => new RealmTypeError(message));
  /** Whether an `<img>`/SVG element's source is cross-origin (canvas taint). */
  const decodedImageSource = (id: NodeId): DecodedImage | undefined => {
    if (session.dom.nodes.get(id)?.tag === "video") return options.media?.useVideoPixels(id) ?? options.canvasImageSource?.(id);
    const detached = detachedImageState(id);
    if (detached !== undefined) return detached.image;
    const bitmap = session.imageBitmap(id);
    return bitmap === undefined ? options.canvasImageSource?.(id) : bitmap ?? undefined;
  };
  const crossOriginImageElement = (id: NodeId): boolean => {
    const node = session.dom.nodes.get(id);
    if (node?.kind !== "element" || (node.tag !== "img" && node.tag !== "image")) return false;
    const src = session.imageState(id)?.src ?? node.attrs?.get("src") ?? node.attrs?.get("href");
    if (src === undefined || src === "") return false;
    const detached = detachedImageState(id);
    if (detached !== undefined) return !detached.originClean;
    const originClean = session.imageState(id)?.originClean;
    if (originClean !== undefined) return !originClean;
    try {
      const url = new HostURL(src, session.baseUrl);
      if (url.protocol === "data:" || url.protocol === "blob:") return false;
      return url.origin !== new HostURL(session.url).origin;
    } catch {
      return false;
    }
  };
  /**
   * Resolve `createImageBitmap(source)` for the sources this engine can hand
   * over synchronously: an existing ImageBitmap (copy), a canvas / WebGL
   * canvas / OffscreenCanvas bitmap, a decoded `<img>`, or ImageData.
   */
  const imageBitmapPixels = (source: unknown): DecodedImage | undefined => {
    const id = typeof source === "object" && source !== null ? idOf.get(source) : undefined;
    if (id !== undefined) {
      if (crossOriginImageElement(id)) {
        throw new DOMException(
          "createImageBitmap: the image is not origin-clean.",
          "SecurityError",
        );
      }
      const engine = canvasEngines.get(id);
      if (engine !== undefined && !engine.originClean) {
        throw new DOMException(
          "createImageBitmap: the canvas is not origin-clean.",
          "SecurityError",
        );
      }
      const img = engine?.rasterize();
      if (img !== undefined) return { width: img.width, height: img.height, pixels: img.pixels.slice() };
      const gl = webglSurfaces.get(id)?.snapshot();
      if (gl !== undefined) return { width: gl.width, height: gl.height, pixels: gl.pixels.slice() };
      const decoded = decodedImageSource(id);
      if (decoded !== undefined) {
        return { width: decoded.width, height: decoded.height, pixels: decoded.pixels.slice() };
      }
      const tag = session.dom.nodes.get(id)?.tag;
      if (tag === "img" || tag === "image") throw new DOMException("The image has no available bitmap", "InvalidStateError");
    }
    const off = typeof source === "object" && source !== null ? canvasObjects.get(source) : undefined;
    if (off !== undefined) {
      const img = off.rasterize();
      if (img !== undefined) return { width: img.width, height: img.height, pixels: img.pixels.slice() };
    }
    const surface = typeof source === "object" && source !== null ? offscreenWebGL.get(source) : undefined;
    if (surface !== undefined) {
      const image = surface.snapshot();
      return { ...image, pixels: image.pixels.slice() };
    }
    return undefined;
  };
  const canvasDirection = (id: NodeId | undefined): "ltr" | "rtl" =>
    id !== undefined && session.computed(id)["direction"] === "rtl" ? "rtl" : "ltr";
  const canvasLength = (id: NodeId, name: "width" | "height"): number => {
    const raw = session.dom.nodes.get(id)?.attrs?.get(name);
    const n = raw !== undefined && raw.trim() ? Number(raw) : NaN;
    return Number.isFinite(n) && n >= 0 ? Math.floor(n) : name === "width" ? 300 : 150;
  };
  const makeCanvas2dContext = (canvasId: NodeId, opts?: { opaque?: boolean }): object => {
    let engine = canvasEngines.get(canvasId);
    if (engine === undefined) {
      engine = new Canvas2DEngine(canvasLength(canvasId, "width"), canvasLength(canvasId, "height"), {
        ...opts,
        fontScope: session.fontScope,
        sourceDirection: () => canvasDirection(canvasId),
        invalidate: () => { session.canvasEpoch++; },
      });
      canvasEngines.set(canvasId, engine);
      // The element wrapper → engine mapping lets drawImage(canvasEl) pull the
      // peer bitmap; registered lazily on ctx.canvas access as well.
      canvasObjects.set(makeElementCached(canvasId), engine);
    }
    return canvas2dApi(engine, {
      canvasRef: () => makeElementCached(canvasId),
      imageData: ImageData,
      pixelArray: () => RealmPixelArray,
      typeError: (message) => new RealmTypeError(message),
      resolveImage: (source) => {
        if (typeof source === "object" && source !== null) {
          const bmp = bitmapImages.get(source);
          if (bmp !== undefined) return bmp;
        }
        const id = idOf.get(source as object);
        if (id === undefined) return typeof source === "object" && source !== null ? offscreenWebGL.get(source)?.snapshot() : undefined;
        return webglSurfaces.get(id)?.snapshot() ?? decodedImageSource(id);
      },
      resolveCanvas: (source) =>
        typeof source === "object" && source !== null ? canvasObjects.get(source) : undefined,
      isCanvasSource: isCanvasDrawSource,
      isCrossOriginImage: (source) => {
        const id = idOf.get(source as object);
        return id !== undefined && crossOriginImageElement(id);
      },
    });
  };
  class WebGLContextEvent extends Event {
    readonly statusMessage: string;
    constructor(type: string, init: { statusMessage?: string; cancelable?: boolean; bubbles?: boolean; composed?: boolean } = {}) {
      super(type, init);
      this.statusMessage = String(init.statusMessage ?? "");
    }
  }

  const contextEvent = (type: string): WebGLContextEvent => {
    const event = new WebGLContextEvent(type, { cancelable: type === "webglcontextlost" });
    event._setTrusted(true);
    return event;
  };

  const textureSourceOptions = {
    queueContextTask: (task: () => void) => (options.queueDomTask ?? enqueueMicrotask)(task),
    imageSource: (source: unknown): DecodedImage | undefined => {
      if (typeof source !== "object" || source === null) return undefined;
      const bitmap = bitmapImages.get(source);
      if (bitmap !== undefined) return bitmap;
      const id = idOf.get(source);
      if (id !== undefined) return webglSurfaces.get(id)?.snapshot() ?? canvasEngines.get(id)?.rasterize() ?? decodedImageSource(id);
      return offscreenWebGL.get(source)?.snapshot() ?? canvasObjects.get(source)?.rasterize();
    },
    originClean: (source: unknown): boolean => {
      if (typeof source !== "object" || source === null) return true;
      const id = idOf.get(source);
      return id === undefined ? canvasObjects.get(source)?.originClean !== false
        : !crossOriginImageElement(id) && canvasEngines.get(id)?.originClean !== false && options.media?.frameOriginClean(id) !== false;
    },
  };
  const makeWebGLCtx = (canvasId: NodeId, attrs?: GLContextAttributes): object | null => {
    const surface = makeCanvasWebGLSurface(canvasLength(canvasId, "width"), canvasLength(canvasId, "height"), makeElementCached(canvasId), attrs, {
      ...textureSourceOptions,
      invalidate: () => { session.canvasEpoch++; },
      contextEvent: type => dispatch(canvasId, contextEvent(type) as unknown as GuestEvent),
    });
    if (surface === null) return null;
    webglSurfaces.set(canvasId, surface);
    webglCanvases.add(surface);
    return surface.api;
  };
  const encodeCanvas = (id: NodeId, type: unknown, quality: unknown) => {
    const engine = canvasEngines.get(id);
    if (engine?.originClean === false) throw new DOMException("The canvas has been tainted by cross-origin data.", "SecurityError");
    const mime = typeof type === "string" && type !== "" ? type : "image/png";
    const compression = typeof quality === "number" ? quality : undefined;
    const gl = webglSurfaces.get(id);
    const width = canvasLength(id, "width"), height = canvasLength(id, "height");
    if (!width || !height || width * height > 64 * 1024 * 1024) return undefined;
    if (gl !== undefined) return encodeCanvasBitmap(gl.snapshot(), mime, compression);
    if (engine !== undefined) return engine.toEncodedBytes(mime, compression);
    return encodeCanvasBitmap({ width, height, pixels: new Uint8ClampedArray(width * height * 4) }, mime, compression);
  };
  /**
   * URL decomposition IDL attributes (HTML §2.6 "URL decomposition IDL
   * attributes") for hyperlink elements (`a`, `area`): every accessor reflects
   * the resolved absolute URL of the `href` content attribute. Libraries (e.g.
   * axios's browser URL normalizer) rely on `document.createElement("a")` +
   * `setAttribute("href", url)` and then read `protocol`/`host`/`pathname`…
   * without these getters the reads come back `undefined` and the consuming
   * code crashes on `undefined.charAt`. Returned as PROPERTY DESCRIPTORS and
   * installed with `Object.defineProperties` — an object-literal spread would
   * invoke each getter once at element-creation time and freeze the fallback
   * values in as plain data properties. Setters re-serialize through the URL
   * per component per spec; the remaining setters are silent no-ops matching
   * the rest of this surface.
   */
  const urlDecompositionDescriptors = (
    nodeId: NodeId,
    session: FineSession,
  ): PropertyDescriptorMap => {
    const resolvedUrl = (): URL | null => {
      const node = session.dom.nodes.get(nodeId);
      const raw = node?.attrs?.get("href");
      if (raw === undefined || raw === "") return null;
      try {
        // Host-realm URL: inside a vm context the guest realm may not define a
        // `URL` global, so reference the statically imported binding.
        return new HostURL(raw, session.baseUrl);
      } catch {
        return null;
      }
    };
    return {
      protocol: {
        // No href → the spec's "no resolved URL" state: every component is "".
        get: () => resolvedUrl()?.protocol ?? "",
        set: (value: unknown) => {
          const url = resolvedUrl();
          if (url !== null) {
            session.setAttribute(nodeId, "href", `${String(value)}${url.href.slice(url.href.indexOf(":") + 1)}`);
            mutations += 1;
          }
        },
      },
      host: { get: () => resolvedUrl()?.host ?? "" },
      hostname: { get: () => resolvedUrl()?.hostname ?? "" },
      port: { get: () => resolvedUrl()?.port ?? "" },
      pathname: { get: () => resolvedUrl()?.pathname ?? "" },
      search: { get: () => resolvedUrl()?.search ?? "" },
      hash: {
        get: () => resolvedUrl()?.hash ?? "",
        set: (value: unknown) => {
          const url = resolvedUrl();
          if (url === null) return;
          url.hash = coerceGuestString(value);
          session.setAttribute(nodeId, "href", url.href);
          mutations += 1;
        },
      },
      origin: { get: () => resolvedUrl()?.origin ?? "" },
    };
  };
  const classLists = new WeakMap<object, object>();
  const tokenListFor = (nodeId: NodeId, attribute: string, supported?: readonly string[]): object => {
    const raw = () => session.dom.nodes.get(nodeId)?.attrs?.get(attribute);
    const tokens = (value = raw()): string[] => {
      if (!value) return [];
      if (!/[\t\n\f\r ]/.test(value)) return [value];
      return [...new Set(value.split(/[\t\n\f\r ]+/).filter(Boolean))];
    };
    const store = (value: string): void => {
      session.setAttribute(nodeId, attribute, value);
      mutations += 1;
    };
    const write = (list: string[]): void => {
      if (list.length || raw() !== undefined) store(list.join(" "));
    };
    const validate = (token: string): void => {
      if (token === "") throw new Error("SyntaxError: token must not be empty");
      if (/[\t\n\f\r ]/.test(token)) throw new Error("InvalidCharacterError: token must not contain ASCII whitespace");
    };
    const validateAll = (values: unknown[]): string[] => {
      const out = values.map(String);
      for (const token of out) validate(token);
      return out;
    };
    return {
      add(...cs: unknown[]): void {
        if (cs.length === 1) {
          const name = String(cs[0]);
          validate(name);
          const value = raw();
          if (!value || value === name) return store(name);
          if (!/[\t\n\f\r ]/.test(value)) return store(value + " " + name);
          const list = tokens(value);
          if (!list.includes(name)) list.push(name);
          return write(list);
        }
        const names = validateAll(cs);
        const set = tokens();
        for (const name of names) if (!set.includes(name)) set.push(name);
        write(set);
      },
      remove(...cs: unknown[]): void {
        if (cs.length === 1) {
          const name = String(cs[0]);
          validate(name);
          const value = raw();
          if (value === undefined) return;
          if (value === name) return store("");
          return write(tokens(value).filter(token => token !== name));
        }
        const drop = new Set(validateAll(cs));
        write(tokens().filter((t) => !drop.has(t)));
      },
      toggle(c: unknown, force?: unknown): boolean {
        const name = String(c);
        validate(name);
        const list = tokens();
        const has = list.includes(name);
        const shouldHave = force === undefined ? !has : Boolean(force);
        if (shouldHave && !has) {
          list.push(name);
          write(list);
        } else if (!shouldHave && has) write(list.filter(t => t !== name));
        return shouldHave;
      },
      replace(oldToken: unknown, newToken: unknown): boolean {
        const oldName = String(oldToken);
        const newName = String(newToken);
        validate(oldName);
        validate(newName);
        const list = tokens();
        if (!list.includes(oldName)) return false;
        const out: string[] = [];
        let replaced = false;
        for (const token of list) {
          if (token === oldName || token === newName) {
            if (!replaced) {
              out.push(newName);
              replaced = true;
            }
          } else {
            out.push(token);
          }
        }
        write(out);
        return true;
      },
      contains(c: unknown): boolean {
        return tokens().includes(String(c));
      },
      item(i: unknown): string | null {
        return tokens()[Number(i)] ?? null;
      },
      get value(): string {
        return session.dom.nodes.get(nodeId)?.attrs?.get(attribute) ?? "";
      },
      set value(value: unknown) {
        session.setAttribute(nodeId, attribute, String(value));
        mutations += 1;
      },
      toString(): string {
        return session.dom.nodes.get(nodeId)?.attrs?.get(attribute) ?? "";
      },
      supports(value: unknown): boolean {
        if (supported === undefined) throw new RealmTypeError("This token list has no supported tokens");
        return supported.includes(String(value).toLowerCase());
      },
      get length(): number {
        return tokens().length;
      },
    };
  };

  const formCollections = new WeakMap<object, object>();
  const elementReceiver = (receiver: object): NodeId => {
    const id = idOf.get(receiver);
    if (id === undefined) throw new RealmTypeError("Expected an Element");
    const kind = session.dom.nodes.get(id)?.kind;
    if (kind !== "element" && kind !== "doctype") throw new RealmTypeError("Expected an Element");
    return id;
  };
  const elementDescriptors = () => {
    const members: Record<string, unknown> = {
      get localName(): string {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        return node?.kind === "element" ? (node.tag ?? "") : "";
      },
      getAttribute(name: unknown): string | null {
        const nodeId = elementReceiver(this);
        return session.qualifiedAttributeValue(nodeId, attributeNameOf(nodeId, name));
      },
      getAttributeNS(namespace: unknown, name: unknown): string | null {
        const nodeId = elementReceiver(this);
        return session.attributeByNamespace(nodeId, normalizeNamespace(namespace), coerceGuestString(name))?.value ?? null;
      },
      hasAttributeNS(namespace: unknown, name: unknown): boolean {
        const nodeId = elementReceiver(this);
        return session.attributeByNamespace(nodeId, normalizeNamespace(namespace), coerceGuestString(name)) !== undefined;
      },
      setAttributeNS(namespace: unknown, qualifiedName: unknown, value: unknown): void {
        const nodeId = elementReceiver(this);
        const name = qualifiedAttributeName(namespace, coerceGuestString(qualifiedName));
        withCeReactions(() => {
          session.setNamespacedAttribute(nodeId, name, coerceGuestString(value));
          mutations += 1;
          if (name.namespace === null) afterPlainAttributeWrite(nodeId, name.localName);
        });
      },
      removeAttributeNS(namespace: unknown, name: unknown): void {
        const nodeId = elementReceiver(this);
        const attribute = attributeApi.getNS(nodeId, namespace, name);
        if (attribute !== null) attributeApi.remove(nodeId, attribute);
      },
      setAttribute(name: unknown, value: unknown): void {
        const nodeId = elementReceiver(this);
        const attr = attributeNameOf(nodeId, validateAttributeName(coerceGuestString(name)));
        withCeReactions(() => {
          const namespace = session.setQualifiedAttribute(nodeId, attr, coerceGuestString(value));
          mutations += 1;
          if (namespace === null) afterPlainAttributeWrite(nodeId, attr);
        });
      },
      // a/area href: the activation behavior reads this attribute, and tests
      // retarget links through the IDL property.
      get href(): string {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        const href = node?.attrs?.get("href");
        if (href === undefined) return "";
        if (node?.tag !== "a" && node?.tag !== "area") return href;
        return resolveUrl(href, session.baseUrl) ?? href;
      },
      set href(value: unknown) {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          session.setAttribute(nodeId, "href", coerceGuestString(value));
          mutations += 1;
        });
      },
      get src(): string {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        const source = node?.attrs?.get("src");
        if (source === undefined) return "";
        return isHtmlElement(node) && URL_SOURCE_ELEMENTS.has(node.tag ?? "")
          ? resolveUrl(source, session.baseUrl) ?? source : source;
      },
      set src(value: unknown) {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          session.setAttribute(nodeId, "src", coerceGuestString(value));
          mutations += 1;
          if (session.dom.nodes.get(nodeId)?.tag === "script") afterPlainAttributeWrite(nodeId, "src");
        });
      },
      hasAttribute(name: unknown): boolean {
        const nodeId = elementReceiver(this);
        return session.qualifiedAttributeValue(nodeId, attributeNameOf(nodeId, name)) !== null;
      },
      hasAttributes(): boolean { const nodeId = elementReceiver(this); return session.hasAttributes(nodeId); },
      removeAttribute(name: unknown): void {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          session.removeQualifiedAttribute(nodeId, attributeNameOf(nodeId, name));
          mutations += 1;
        });
      },
      getAttributeNames(): string[] { const nodeId = elementReceiver(this); return session.qualifiedAttributeNames(nodeId); },
      toggleAttribute(name: unknown, force?: unknown): boolean {
        const nodeId = elementReceiver(this);
        const attr = attributeNameOf(nodeId, validateAttributeName(coerceGuestString(name)));
        return withCeReactions(() => {
          const has = session.qualifiedAttributeValue(nodeId, attr) !== null;
          const shouldHave = arguments.length > 1 ? Boolean(force) : !has;
          if (shouldHave && !has) {
            session.setAttribute(nodeId, attr, "");
            mutations += 1;
          } else if (!shouldHave && has) {
            session.removeQualifiedAttribute(nodeId, attr);
            mutations += 1;
          }
          return shouldHave;
        });
      },
      get tagName(): string { const nodeId = elementReceiver(this); return qualifiedElementName(nodeId); },
      get namespaceURI(): string | null { const nodeId = elementReceiver(this); return session.elementNamespace(nodeId); },
      get prefix(): string | null { const nodeId = elementReceiver(this); return elementPrefixOf(nodeId) ?? null; },
      get id(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("id") ?? "";
      },
      set id(value: unknown) {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          session.setAttribute(nodeId, "id", String(value));
          mutations += 1;
        });
      },
      get lang(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("lang") ?? "";
      },
      set lang(value: unknown) {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          session.setAttribute(nodeId, "lang", String(value));
          mutations += 1;
        });
      },
      get dir(): string {
        const nodeId = elementReceiver(this);
        const value = session.dom.nodes.get(nodeId)?.attrs?.get("dir")?.toLowerCase();
        return value === "ltr" || value === "rtl" || value === "auto" ? value : "";
      },
      set dir(value: unknown) {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          session.setAttribute(nodeId, "dir", String(value));
          mutations += 1;
        });
      },
      get hidden(): boolean | "until-found" {
        const nodeId = elementReceiver(this);
        const value = session.dom.nodes.get(nodeId)?.attrs?.get("hidden");
        return value?.toLowerCase() === "until-found" ? "until-found" : value !== undefined;
      },
      set hidden(value: unknown) {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          if (value == null || value === false || value === 0 || value === "" || Number.isNaN(value)) {
            session.removeAttribute(nodeId, "hidden");
          } else {
            const state = coerceGuestString(value).toLowerCase() === "until-found" ? "until-found" : "";
            session.setAttribute(nodeId, "hidden", state);
          }
          mutations += 1;
        });
      },
      get className(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("class") ?? "";
      },
      set className(value: unknown) {
        const nodeId = elementReceiver(this);
        if (typeof value === "string" && !ceRegistry.size && !ceUpgraded.size) {
          session.setClassName(nodeId, value);
          mutations++;
          return;
        }
        withCeReactions(() => {
          session.setClassName(nodeId, String(value));
          mutations += 1;
        });
      },
      get classList(): object {
        let list = classLists.get(this);
        if (!list) {
          list = tokenListFor(elementReceiver(this), "class");
          classLists.set(this, list);
        }
        return list;
      },
      get dataset(): object {
        const nodeId = elementReceiver(this);
        const toKebab = (p: string): string => `data-${p.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)}`;
        const toCamel = (name: string): string | null =>
          name.startsWith("data-") && !/[A-Z]/.test(name)
            ? name.slice("data-".length).replace(/-([a-z])/g, (_m, c: string) => c.toUpperCase())
            : null;
        const keys = (): string[] => {
          const out: string[] = [];
          const seen = new Set<string>();
          for (const name of session.dom.nodes.get(nodeId)?.attrs?.keys() ?? []) {
            const prop = toCamel(name);
            if (prop !== null && !seen.has(prop)) {
              out.push(prop);
              seen.add(prop);
            }
          }
          return out;
        };
        return new Proxy(
          {},
          {
            get: (_t, prop): unknown =>
              typeof prop === "string" ? session.dom.nodes.get(nodeId)?.attrs?.get(toKebab(prop)) : undefined,
            set: (_t, prop, value): boolean => {
              if (typeof prop === "string") {
                session.setAttribute(nodeId, toKebab(prop), String(value));
                mutations += 1;
              }
              return true;
            },
            deleteProperty: (_t, prop): boolean => {
              if (typeof prop === "string") {
                const attr = toKebab(prop);
                if (session.dom.nodes.get(nodeId)?.attrs?.has(attr) === true) {
                  session.removeAttribute(nodeId, attr);
                  mutations += 1;
                }
              }
              return true;
            },
            has: (_t, prop): boolean =>
              typeof prop === "string" && (session.dom.nodes.get(nodeId)?.attrs?.has(toKebab(prop)) ?? false),
            ownKeys: (): string[] => keys(),
            getOwnPropertyDescriptor: (_t, prop): PropertyDescriptor | undefined => {
              if (typeof prop !== "string") return undefined;
              const value = session.dom.nodes.get(nodeId)?.attrs?.get(toKebab(prop));
              return value === undefined ? undefined : { value, writable: true, enumerable: true, configurable: true };
            },
          },
        );
      },
      get style(): object {
        const nodeId = elementReceiver(this);
        return makeStyleDeclarationCached(nodeId);
      },
      set style(value: unknown) {
        const nodeId = elementReceiver(this);
        // `el.style = "left: 50px"` assigns cssText. A string replaces the
        // declaration; the CSSStyleDeclaration object itself stays put.
        withCeReactions(() => {
          session.setAttribute(nodeId, "style", value == null ? "" : cssomString(value));
          mutations += 1;
        });
      },
      get data(): string {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag === "object" && session.elementNamespace(nodeId) === HTML_NAMESPACE) {
          const source = node.attrs?.get("data");
          return source === undefined ? "" : resolveUrl(source, session.baseUrl) ?? source;
        }
        return node?.kind === "text" || node?.kind === "comment" ? (node.text ?? "") : "";
      },
      set data(value: unknown) {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag === "object" && session.elementNamespace(nodeId) === HTML_NAMESPACE) {
          session.setAttribute(nodeId, "data", coerceGuestString(value));
          mutations += 1;
        } else if (node?.kind === "text" || node?.kind === "comment") {
          session.setText(nodeId, String(value));
          mutations += 1;
        }
      },
      get children(): object {
        const nodeId = elementReceiver(this);
        return collectionFor(nodeId, "children", () =>
          (session.dom.nodes.get(nodeId)?.children ?? []).filter(
            (childId) => session.dom.nodes.get(childId)?.kind === "element",
          ), () => collectionTreeEpoch,
        );
      },
      get firstElementChild(): object | null {
        const nodeId = elementReceiver(this);
        return edgeElementChild(nodeId, 1);
      },
      get lastElementChild(): object | null {
        const nodeId = elementReceiver(this);
        return edgeElementChild(nodeId, -1);
      },
      get childElementCount(): number {
        const nodeId = elementReceiver(this);
        return (session.dom.nodes.get(nodeId)?.children ?? []).filter(
          (c) => session.dom.nodes.get(c)?.kind === "element",
        ).length;
      },
      get innerHTML(): string {
        const nodeId = elementReceiver(this);
        return serializeChildrenHtml(session.dom.nodes.get(nodeId)?.templateContent ?? nodeId);
      },
      set innerHTML(html: unknown) {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          replaceInnerHtml(session.dom.nodes.get(nodeId)?.templateContent ?? nodeId, coerceGuestString(html), nodeId);
          mutations += 1;
        });
      },
      get outerHTML(): string {
        const nodeId = elementReceiver(this);
        return serializeNodeHtml(nodeId);
      },
      set outerHTML(html: unknown) {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          replaceOuterHtml(nodeId, coerceGuestString(html));
          mutations += 1;
        });
      },
      get content(): object | null {
        const nodeId = elementReceiver(this);
        const fragment = session.dom.nodes.get(nodeId)?.templateContent;
        if (fragment === undefined) return null;
        if (!nodeDocId.has(fragment)) associateTemplateContents(fragment, nodeDocId.get(nodeId) ?? 0);
        return makeElementCached(fragment);
      },
      append(...values: unknown[]): void {
        const nodeId = elementReceiver(this);
        withCeReactions(() => insertParentNodeContent(nodeId, values, "append"));
      },
      prepend(...values: unknown[]): void {
        const nodeId = elementReceiver(this);
        withCeReactions(() => insertParentNodeContent(nodeId, values, "prepend"));
      },
      replaceChildren(...values: unknown[]): void {
        const nodeId = elementReceiver(this);
        withCeReactions(() => replaceParentChildren(nodeId, values));
      },
      /**
       * HTML §4.2.5 / DOM §4.4: insert adjacent element/text relative to this
       * element ("beforebegin" | "afterbegin" | "beforeend" | "afterend",
       * case-insensitive). Returns the inserted element (insertAdjacentElement)
       * so chains like `d.insertAdjacentElement("afterend", el).focus()` work.
       * Throws SyntaxError on an unknown position, matching the platform.
       */
      insertAdjacentElement(position: unknown, element: unknown): object | null {
        const nodeId = elementReceiver(this);
        return withCeReactions(() => {
          const id = idFromWrapper(element);
          if (id === undefined) return null;
          insertAdjacentNodes(nodeId, [id], position);
          return element as object;
        });
      },
      insertAdjacentText(position: unknown, text: unknown): void {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          insertAdjacentNodes(nodeId, [session.createTextNode(coerceGuestString(text))], position);
        });
      },
      /**
       * DOM §4.4 `insertAdjacentHTML`: fragment-parse `text` (no declarative
       * shadow roots, same as innerHTML) and insert the resulting nodes at
       * `position`. Real sites (e.g. example.com's s.js) boot through this.
       */
      insertAdjacentHTML(position: unknown, text: unknown): void {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          const where = coerceGuestString(position).toLowerCase();
          const html = coerceGuestString(text);
          const context = where === "beforebegin" || where === "afterend"
            ? session.dom.nodes.get(nodeId)?.parent ?? null : nodeId;
          const ids = importHtmlFragment(html, undefined, fragmentContextFor(context));
          insertAdjacentNodes(nodeId, ids, where);
          if (html === "") return;
          mutations += 1;
          notifyDynamicScripts(ids);
          for (const id of ids) connectBlankIframes(id);
        });
      },
      getElementsByTagName(tag: unknown): object {
        const nodeId = elementReceiver(this);
        return tagNameCollection(nodeId, tag);
      },
      getElementsByTagNameNS(namespace: unknown, localName: unknown): object {
        const nodeId = elementReceiver(this);
        return namespaceCollection(nodeId, namespace, localName);
      },
      getElementsByClassName(names: unknown): object {
        const nodeId = elementReceiver(this);
        return classNameCollection(nodeId, names);
      },
      querySelector(selector: unknown): object | null {
        const nodeId = elementReceiver(this);
        const ids = queryAll(String(selector), nodeId, true);
        return ids.length > 0 ? makeElementCached(ids.at(0)!) : null;
      },
      querySelectorAll(selector: unknown): object {
        const nodeId = elementReceiver(this);
        // Static NodeList: the query is evaluated ONCE (DOM §8.2.3), unlike
        // the live childNodes collection.
        const snapshot = queryAll(String(selector), nodeId);
        return makeNodeList(() => snapshot);
      },
      matches(selector: unknown): boolean {
        const nodeId = elementReceiver(this);
        return matchesSel(nodeId, String(selector));
      },
      closest(selector: unknown): object | null {
        const nodeId = elementReceiver(this);
        const matches = matcherFor(String(selector));
        const dom = selectorDocument(nodeId);
        let cur: NodeId | null = nodeId;
        while (cur !== null) {
          if (dom.nodes.get(cur)?.kind === "element" && matches(dom, cur)) return makeElementCached(cur);
          cur = dom.nodes.get(cur)?.parent ?? null;
        }
        return null;
      },
      click(): void {
        const nodeId = elementReceiver(this);
        if (controlDisabled(nodeId) || scriptedClicks.has(nodeId)) return;
        scriptedClicks.add(nodeId);
        try {
          const picked = suggestionValueOf(nodeId);
          if (!dispatch(nodeId, activationClick(false))) return;
          if (picked !== null) commitSuggestion(picked);
          else runActivationBehavior(nodeId);
        } finally {
          scriptedClicks.delete(nodeId);
        }
      },
      focus(): void {
        const nodeId = elementReceiver(this);
        if (isFocusable(nodeId)) setFocused(nodeId, showsFocusOnPointer(nodeId) || hadKeyboardEvent);
      },
      blur(): void {
        const nodeId = elementReceiver(this);
        if (focusedId === nodeId) setFocused(null, false);
      },
      get tabIndex(): number {
        const nodeId = elementReceiver(this);
        const attr = elementAttr(nodeId, "tabindex");
        if (attr !== undefined) {
          const parsed = Number(attr);
          return Number.isNaN(parsed) ? -1 : Math.trunc(parsed);
        }
        // Natively focusable elements default to 0, others to -1.
        return isFocusCandidate(nodeId) ? 0 : -1;
      },
      set tabIndex(v: unknown) {
        const nodeId = elementReceiver(this);
        session.setAttribute(nodeId, "tabindex", String(Math.trunc(Number(v) || 0)));
        mutations += 1;
      },
      get value(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        const tag = node?.tag;
        if (node !== undefined && inputButtonLabelOf(node) !== undefined) return node.attrs?.get("value") ?? "";
        if (tag === "input" || tag === "textarea") return controlValue(nodeId);
        if (tag === "output" || tag === "select") return controlValueOf(session.dom, node!);
        if (tag === "option") return optionValue(nodeId);
        if (tag === "button") return node?.attrs?.get("value") ?? "";
        return undefined;
      },
      set value(v: unknown) {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        const tag = node?.tag;
        const str = coerceGuestString(v);
        if (node !== undefined && inputButtonLabelOf(node) !== undefined) {
          session.setAttribute(nodeId, "value", str);
          mutations += 1;
          return;
        }
        if (tag === "input" || tag === "textarea") {
          setTextValue(nodeId, str);
          mutations += 1;
          return;
        }
        if (tag === "output") {
          patchControl(nodeId, { value: str });
          return;
        }
        if (tag === "option") {
          session.setAttribute(nodeId, "value", str);
          mutations += 1;
          return;
        }
        if (tag === "button") {
          session.setAttribute(nodeId, "value", str);
          mutations += 1;
          return;
        }
        if (tag === "select" && node !== undefined) {
          const ids = optionIdsOf(nodeId);
          selectOnly(ids, ids.find((id) => optionValue(id) === str), true);
        }
      },
      // RFC 0011: form element methods — submit() skips the submit event per
      // spec; requestSubmit() runs it (cancelable). No-ops on non-forms.
      submit(): void {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag === "form") {
          submitForm(nodeId, null, true);
        }
      },
      requestSubmit(submitter?: unknown): void {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "form") return;
        const subId = idFromWrapper(submitter) ?? null;
        submitForm(nodeId, subId);
      },
      reset(): void {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag === "form") resetForm(nodeId);
      },
      /**
       * RFC 0013: `iframe.contentWindow` — the child context's window proxy
       * (postMessage-capable); null until the frame loads / on non-iframes.
       */
      get srcdoc(): string {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "iframe") return "";
        return session.dom.nodes.get(nodeId)?.attrs?.get("srcdoc") ?? "";
      },
      set srcdoc(value: unknown) {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "iframe") return;
        session.setAttribute(nodeId, "srcdoc", String(value));
        mutations += 1;
        navigateSrcdoc(nodeId);
      },
      get credentialless(): boolean {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        return node?.tag === "iframe" && node.attrs?.has("credentialless") === true;
      },
      set credentialless(value: unknown) {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "iframe") return;
        if (value) session.setAttribute(nodeId, "credentialless", "");
        else session.removeAttribute(nodeId, "credentialless");
        mutations += 1;
      },
      get media(): string {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag;
        if (tag !== "style" && tag !== "link") return "";
        return session.dom.nodes.get(nodeId)?.attrs?.get("media") ?? "";
      },
      set media(value: unknown) {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag;
        if (tag !== "style" && tag !== "link") return;
        session.setAttribute(nodeId, "media", coerceGuestString(value));
        mutations += 1;
      },
      get contentWindow(): object | null {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag;
        if (tag !== "iframe" && tag !== "object") return null;
        const w = frameLookup?.(nodeId) ?? srcdocFrames.get(nodeId)?.window ?? blankFrames.get(nodeId)?.window;
        return typeof w === "object" && w !== null ? w : null;
      },
      /**
       * `iframe.contentDocument` — `contentWindow.document` per spec: the
       * child's document wrapper when the two contexts are same-origin,
       * null otherwise (cross-origin frames only expose the proxy).
       */
      get contentDocument(): object | null {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag;
        return tag === "iframe" || tag === "object" ? frameDocument(nodeId) : null;
      },
      getSVGDocument(): object | null {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag;
        if (tag !== "iframe" && tag !== "object" && tag !== "embed") return null;
        const doc = frameDocument(nodeId) as { contentType?: string } | null;
        return doc?.contentType === "image/svg+xml" ? doc : null;
      },
      /** `control.form` — the owning form element (form=-attr aware). */
      get form(): object | null {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.kind !== "element") return null;
        const control = node.tag === "label" ? labeledControlOf(nodeId) : node.tag === "option" ? ownerSelect(nodeId) : nodeId;
        const owner = control === null ? null : ownerForm(control);
        return owner !== null ? makeElementCached(owner) : null;
      },
      get checked(): boolean {
        const nodeId = elementReceiver(this);
        return controlChecked(nodeId);
      },
      set checked(value: unknown) {
        const nodeId = elementReceiver(this);
        patchControl(nodeId, { checked: Boolean(value) });
        // Checking a radio unchecks its group (same name, same form owner).
        if (value === true) {
          const n = session.dom.nodes.get(nodeId);
          if (n?.tag === "input" && inputType(n) === "radio") radioGroupUncheck(nodeId);
        }
      },
      /**
       * RFC 0021: `input.indeterminate` — the visual tri-state flag (property
       * only, never an attribute). Feeds `:indeterminate` via DocControl.
       */
      get indeterminate(): boolean {
        const nodeId = elementReceiver(this);
        return nodeState.get(nodeId)?.indeterminate === true;
      },
      set indeterminate(value: unknown) {
        const nodeId = elementReceiver(this);
        patchControl(nodeId, { indeterminate: Boolean(value) });
      },

      // ---- RFC 0021: form-control IDL surface -------------------------------

      /** Sanitized `type`: input falls back to "text" for unknown values,
       * button to "submit"; select reports "select-one"/"select-multiple";
       * textarea/fieldset/output report their tag. */
      get type(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        const tag = node?.tag;
        if (tag === "input" && node !== undefined) return inputType(node);
        if (node?.tag === "button") return buttonType(node);
        if (tag === "select") return node?.attrs?.has("multiple") === true ? "select-multiple" : "select-one";
        if (tag === "textarea") return "textarea";
        if (tag === "fieldset") return "fieldset";
        if (tag === "output") return "output";
        if (tag === "source" || tag === "object" || tag === "embed" || tag === "script") return node?.attrs?.get("type") ?? "";
        return undefined;
      },
      set type(v: unknown) {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag;
        if (tag === "input" || tag === "button" || tag === "source" || tag === "object" || tag === "embed" || tag === "script") {
          session.setAttribute(nodeId, "type", coerceGuestString(v));
          mutations += 1;
        }
      },
      /** `disabled` reflects the ATTRIBUTE (fieldset-inherited disablement
       * is visible via `:disabled`/`willValidate`, not this property). */
      get disabled(): boolean {
        const nodeId = elementReceiver(this);
        return hasElementAttr(nodeId, "disabled");
      },
      set disabled(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectBool.set(nodeId, "disabled", v);
      },
      get name(): string {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        return node?.documentType?.name ?? node?.attrs?.get("name") ?? "";
      },
      set name(v: unknown) {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.kind === "element") reflectStr.set(nodeId, "name", v);
      },
      get required(): boolean {
        const nodeId = elementReceiver(this);
        return hasElementAttr(nodeId, "required");
      },
      set required(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectBool.set(nodeId, "required", v);
      },
      get readOnly(): boolean {
        const nodeId = elementReceiver(this);
        return hasElementAttr(nodeId, "readonly");
      },
      set readOnly(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectBool.set(nodeId, "readonly", v);
      },
      get placeholder(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("placeholder") ?? "";
      },
      set placeholder(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "placeholder", v);
      },
      get pattern(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("pattern") ?? "";
      },
      set pattern(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "pattern", v);
      },
      get min(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("min") ?? "";
      },
      set min(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "min", v);
      },
      get max(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("max") ?? "";
      },
      set max(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "max", v);
      },
      get step(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("step") ?? "";
      },
      set step(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "step", v);
      },
      get minLength(): number {
        const nodeId = elementReceiver(this);
        return reflectLong.get(nodeId, "minlength", -1);
      },
      set minLength(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectLong.set(nodeId, "minlength", v);
      },
      get maxLength(): number {
        const nodeId = elementReceiver(this);
        return reflectLong.get(nodeId, "maxlength", -1);
      },
      set maxLength(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectLong.set(nodeId, "maxlength", v);
      },
      get multiple(): boolean {
        const nodeId = elementReceiver(this);
        return hasElementAttr(nodeId, "multiple");
      },
      set multiple(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectBool.set(nodeId, "multiple", v);
      },
      get size(): number {
        const nodeId = elementReceiver(this);
        return reflectLong.get(nodeId, "size", 20);
      },
      set size(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectLong.set(nodeId, "size", v);
      },
      get autocomplete(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("autocomplete") ?? "";
      },
      set autocomplete(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "autocomplete", v);
      },
      get autofocus(): boolean {
        const nodeId = elementReceiver(this);
        return hasElementAttr(nodeId, "autofocus");
      },
      set autofocus(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectBool.set(nodeId, "autofocus", v);
      },
      /** defaultValue — the `value` attribute (input) / text children
       * (textarea/output). Setting it also updates the live value when the
       * value isn't dirty (HTML §4.10.19.3 dirty-value flag). */
      get defaultValue(): string {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag === "textarea" || node?.tag === "output") {
          return node.children
            .map((c) => session.dom.nodes.get(c))
            .filter((c) => c?.kind === "text")
            .map((c) => (c as { text: string }).text)
            .join("");
        }
        return node?.attrs?.get("value") ?? "";
      },
      set defaultValue(v: unknown) {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag === "textarea" || node?.tag === "output") {
          replaceTextContent(session, nodeId, coerceGuestString(v));
        } else {
          session.setAttribute(nodeId, "value", coerceGuestString(v));
        }
        if (nodeState.get(nodeId)?.valueDirty !== true) {
          patchControl(nodeId, { value: coerceGuestString(v) });
        }
        mutations += 1;
      },
      get defaultChecked(): boolean {
        const nodeId = elementReceiver(this);
        return hasElementAttr(nodeId, "checked");
      },
      set defaultChecked(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectBool.set(nodeId, "checked", v);
      },
      /** `input.valueAsNumber` — value in the type's numeric domain; NaN
       * when empty/unparsable; only number/date-family types may set. */
      get valueAsNumber(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "input") return undefined;
        const n = valueAsNumber(inputType(node), controlValue(nodeId));
        return n === null ? NaN : n;
      },
      set valueAsNumber(v: unknown) {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "input") return;
        const n = Number(v);
        if (Math.abs(n) === Infinity) throw new RealmTypeError("valueAsNumber must be finite or NaN");
        const t = inputType(node);
        if (!["number", "range", "date", "month", "week", "time", "datetime-local"].includes(t)) {
          throw new DOMException("valueAsNumber: not allowed for this input type", "InvalidStateError");
        }
        if (Number.isNaN(n)) {
          setTextValue(nodeId, "");
        } else if (t === "number" || t === "range") {
          setTextValue(nodeId, String(n));
        } else if (t === "date") {
          const d = new Date(n);
          setTextValue(nodeId, Number.isNaN(d.getTime()) ? "" : d.toISOString().slice(0, 10));
        } else {
          setTextValue(nodeId, String(n));
        }
        mutations += 1;
      },
      /** `input.valueAsDate` — date/month/week only (HTML §4.10.5.4). */
      get valueAsDate(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "input") return undefined;
        const t = inputType(node);
        if (t !== "date" && t !== "month" && t !== "week") {
          throw new DOMException("valueAsDate: not allowed for this input type", "InvalidStateError");
        }
        const n = valueAsNumber(t, controlValue(nodeId));
        return n === null ? null : new Date(n);
      },
      set valueAsDate(v: unknown) {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "input") return;
        const t = inputType(node);
        if (t !== "date" && t !== "month" && t !== "week") {
          throw new DOMException("valueAsDate: not allowed for this input type", "InvalidStateError");
        }
        if (v === null) {
          setTextValue(nodeId, "");
          mutations += 1;
          return;
        }
        if (Object.prototype.toString.call(v) !== "[object Date]") {
          throw new TypeError("valueAsDate: expected a Date or null");
        }
        const ms = (v as Date).getTime();
        if (!Number.isFinite(ms)) {
          setTextValue(nodeId, "");
        } else if (t === "date") {
          const d = new Date(ms);
          const y = String(d.getUTCFullYear()).padStart(4, "0");
          const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
          const day = String(d.getUTCDate()).padStart(2, "0");
          setTextValue(nodeId, `${y}-${mo}-${day}`);
        } else if (t === "month") {
          const d = new Date(ms);
          const y = String(d.getUTCFullYear()).padStart(4, "0");
          const mo = String(d.getUTCMonth() + 1).padStart(2, "0");
          setTextValue(nodeId, `${y}-${mo}`);
        } else {
          // ISO week of the UTC calendar day (Monday-based, week with Jan 4).
          const utc = Date.UTC(new Date(ms).getUTCFullYear(), new Date(ms).getUTCMonth(), new Date(ms).getUTCDate());
          const dow = new Date(utc).getUTCDay() || 7;
          const thursday = utc + (4 - dow) * 86400000;
          const year = new Date(thursday).getUTCFullYear();
          const jan4 = Date.UTC(year, 0, 4);
          const jan4dow = (new Date(jan4).getUTCDay() + 6) % 7;
          const week1 = jan4 - jan4dow * 86400000;
          const week = Math.floor((thursday - week1) / (7 * 86400000)) + 1;
          setTextValue(nodeId, `${String(year).padStart(4, "0")}-W${String(week).padStart(2, "0")}`);
        }
        mutations += 1;
      },
      stepUp(n?: unknown): void {
        const nodeId = elementReceiver(this);
        stepBy(nodeId, Math.trunc(Number(n ?? 1) || 1), 1);
      },
      stepDown(n?: unknown): void {
        const nodeId = elementReceiver(this);
        stepBy(nodeId, Math.trunc(Number(n ?? 1) || 1), -1);
      },

      // ---- Constraint-validation IDL (shared flags engine) ----------------
      get validity(): object {
        const nodeId = elementReceiver(this);
        return validityObject(nodeId);
      },
      get validationMessage(): string {
        const nodeId = elementReceiver(this);
        return validationMessageOf(nodeId);
      },
      get willValidate(): boolean {
        const nodeId = elementReceiver(this);
        return controlWillValidate(nodeId);
      },
      checkValidity(): boolean {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.tag === "form"
          ? checkFormValidity(nodeId, false)
          : checkControlValidity(nodeId, false);
      },
      reportValidity(): boolean {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.tag === "form"
          ? checkFormValidity(nodeId, true)
          : checkControlValidity(nodeId, true);
      },
      setCustomValidity(msg: unknown): void {
        const nodeId = elementReceiver(this);
        patchControl(nodeId, { customError: coerceGuestString(msg) });
      },

      // ---- Selection (text-entry controls; the rest reject per spec) -------
      get selectionStart(): unknown {
        const nodeId = elementReceiver(this);
        if (!isTextEditingControl(nodeId)) return null;
        return selOf(nodeId).start;
      },
      set selectionStart(v: unknown) {
        const nodeId = elementReceiver(this);
        if (!isTextEditingControl(nodeId)) return;
        const len = controlValue(nodeId).length;
        patchControl(nodeId, { selStart: Math.max(0, Math.min(Math.trunc(Number(v) || 0), len)) });
      },
      get selectionEnd(): unknown {
        const nodeId = elementReceiver(this);
        if (!isTextEditingControl(nodeId)) return null;
        return selOf(nodeId).end;
      },
      set selectionEnd(v: unknown) {
        const nodeId = elementReceiver(this);
        if (!isTextEditingControl(nodeId)) return;
        const len = controlValue(nodeId).length;
        patchControl(nodeId, { selEnd: Math.max(0, Math.min(Math.trunc(Number(v) || 0), len)) });
      },
      get selectionDirection(): unknown {
        const nodeId = elementReceiver(this);
        if (!isTextEditingControl(nodeId)) return null;
        return selOf(nodeId).dir;
      },
      set selectionDirection(v: unknown) {
        const nodeId = elementReceiver(this);
        if (!isTextEditingControl(nodeId)) return;
        const d = String(v);
        if (d === "forward" || d === "backward" || d === "none") {
          patchControl(nodeId, { selDir: d });
        }
      },
      setSelectionRange(start: unknown, end: unknown, dir?: unknown): void {
        const nodeId = elementReceiver(this);
        if (!isTextEditingControl(nodeId)) return;
        const len = controlValue(nodeId).length;
        const s = Math.max(0, Math.min(Math.trunc(Number(start) || 0), len));
        const e = Math.max(0, Math.min(Math.trunc(Number(end) || 0), len));
        const d = coerceGuestString(dir);
        patchControl(nodeId, {
          selStart: s, selEnd: Math.max(s, e),
          selDir: d === "forward" || d === "backward" || d === "none" ? d : "none",
        });
      },
      select(): void {
        const nodeId = elementReceiver(this);
        if (!isTextEditingControl(nodeId)) return;
        const len = controlValue(nodeId).length;
        patchControl(nodeId, { selStart: 0, selEnd: len, selDir: "none" });
      },
      setRangeText(replacement: unknown, start?: unknown, end?: unknown, mode?: unknown): void {
        const nodeId = elementReceiver(this);
        if (!isTextEditingControl(nodeId)) return;
        const value = controlValue(nodeId);
        const sel = selOf(nodeId);
        const s = start === undefined ? sel.start : Math.max(0, Math.min(Math.trunc(Number(start) || 0), value.length));
        const e = end === undefined ? sel.end : Math.max(0, Math.min(Math.trunc(Number(end) || 0), value.length));
        const rep = coerceGuestString(replacement);
        const next = value.slice(0, s) + rep + value.slice(e);
        const caret = s + rep.length;
        setTextValue(nodeId, next);
        const m = coerceGuestString(mode === undefined ? "preserve" : mode);
        patchControl(nodeId, m === "select" ? { selStart: s, selEnd: caret } :
          m === "start" ? { selStart: s, selEnd: s } :
          m === "end" ? { selStart: caret, selEnd: caret } : {});
      },

      // ---- select / option / datalist collections -------------------------
      get selectedOptions(): unknown {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "select") return undefined;
        return controlCollection(() =>
          optionIdsOf(nodeId).filter((oid) => {
            const n = session.dom.nodes.get(oid);
            return n !== undefined && domSelected(session.dom, n);
          }),
        );
      },
      get selectedIndex(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "select") return undefined;
        return optionIdsOf(nodeId).findIndex((oid) => {
          const n = session.dom.nodes.get(oid);
          return n !== undefined && domSelected(session.dom, n);
        });
      },
      set selectedIndex(v: unknown) {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "select") return;
        const idx = Math.trunc(Number(v));
        const ids = optionIdsOf(nodeId);
        selectOnly(ids, ids[idx], true);
      },
      add(element?: unknown, before?: unknown): void {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "select") return;
        const el = idFromWrapper(element);
        const tag = el === undefined ? undefined : session.dom.nodes.get(el)?.tag;
        if (el === undefined || (tag !== "option" && tag !== "optgroup")) throw new RealmTypeError("Expected an option or optgroup");
        let beforeId: NodeId | null = null;
        if (before != null) {
          const reference = idFromWrapper(before);
          if (reference !== undefined) {
            if (reference === nodeId || !nodeInside(reference, nodeId)) throw new DOMException("Reference is outside the select", "NotFoundError");
            beforeId = reference;
          } else {
            beforeId = optionIdsOf(nodeId)[Number(before) | 0] ?? null;
          }
        }
        const parent = beforeId === null ? nodeId : session.dom.nodes.get(beforeId)?.parent ?? nodeId;
        withCeReactions(() => session.editChildList(parent, [], [el], beforeId));
        mutations += 1;
      },
      remove(index?: unknown): void {
        const nodeId = elementReceiver(this);
        withCeReactions(() => {
          const tag = session.dom.nodes.get(nodeId)?.tag;
          if (tag === "select" && index !== undefined) {
            // select.remove(i) — drop the i-th option (HTML §4.10.7).
            const target = optionIdsOf(nodeId)[Math.trunc(Number(index))];
            if (target === undefined) return;
            const parent = session.dom.nodes.get(target)?.parent;
            if (parent !== null && parent !== undefined) session.removeChild(parent, target);
            mutations += 1;
            return;
          }
          removeElement(nodeId);
        });
      },
      item(index: unknown): unknown {
        const nodeId = elementReceiver(this);
        const ids = optionIdsOf(nodeId);
        const id = ids[Math.trunc(Number(index))];
        return id === undefined ? null : makeElementCached(id);
      },
      namedItem(name: unknown): unknown {
        const nodeId = elementReceiver(this);
        const key = String(name);
        const id = optionIdsOf(nodeId).find((oid) => {
          const n = session.dom.nodes.get(oid);
          return n?.attrs?.get("id") === key || n?.attrs?.get("name") === key;
        });
        return id === undefined ? null : makeElementCached(id);
      },

      // ---- option IDL ------------------------------------------------------
      get selected(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "option") return undefined;
        return domSelected(session.dom, node);
      },
      set selected(v: unknown) {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "option") return;
        const selected = Boolean(v);
        setOptionSelected(nodeId, selected, true);
        const sel = ownerSelect(nodeId);
        if (sel !== null) reconcileSelect(sel, selected ? nodeId : undefined);
      },
      get defaultSelected(): boolean {
        const nodeId = elementReceiver(this);
        return hasElementAttr(nodeId, "selected");
      },
      set defaultSelected(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectBool.set(nodeId, "selected", v);
      },
      get index(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "option") return undefined;
        const sel = ownerSelect(nodeId);
        if (sel === null) return -1;
        return optionIdsOf(sel).indexOf(nodeId);
      },
      get text(): string {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag === "script") return textContentOf(session.dom, nodeId);
        return controlTextOf(nodeId).trim().replace(/\s+/g, " ");
      },
      set text(v: unknown) {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag;
        if (tag !== "option" && tag !== "script") return;
        replaceTextContent(session, nodeId, coerceGuestString(v));
        mutations += 1;
        if (tag === "script") notifyDynamicScripts([nodeId]);
      },
      get label(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("label") ??
          controlTextOf(nodeId).trim().replace(/\s+/g, " ");
      },
      set label(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "label", v);
      },

      // ---- textarea IDL ----------------------------------------------------
      get textLength(): unknown {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "textarea") return undefined;
        return [...controlValue(nodeId)].length;
      },
      get rows(): unknown {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "textarea") return undefined;
        return reflectLong.get(nodeId, "rows", 2);
      },
      set rows(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectLong.set(nodeId, "rows", v);
      },
      get cols(): unknown {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "textarea") return undefined;
        return reflectLong.get(nodeId, "cols", 20);
      },
      set cols(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectLong.set(nodeId, "cols", v);
      },
      get wrap(): unknown {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "textarea") return undefined;
        return session.dom.nodes.get(nodeId)?.attrs?.get("wrap") ?? "soft";
      },
      set wrap(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "wrap", v);
      },

      // ---- label / output / fieldset / datalist / form ----------------------
      get htmlFor(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("for") ?? "";
      },
      set htmlFor(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "for", v);
      },
      get control(): unknown {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "label") return undefined;
        const c = labeledControlOf(nodeId);
        return c === null ? null : makeElementCached(c);
      },
      /** label.labels is meaningless; controls expose `labels` — the
       * HTMLLabelElement set pointing at this control. */
      get labels(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.kind !== "element") return undefined;
        if (!labelable(node)) return node.tag === "input" ? null : undefined;
        let labels = labelLists.get(nodeId);
        if (labels === undefined) {
          labels = makeNodeList(() => labelsOf(nodeId));
          labelLists.set(nodeId, labels);
        }
        return labels;
      },
      /** `input[list]` → the referenced datalist element (or null). */
      get list(): unknown {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "input") return undefined;
        const d = listDatalist(nodeId);
        return d === null ? null : makeElementCached(d);
      },
      get files(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "input") return undefined;
        if (inputType(node) !== "file") return null;
        // No file picker exists — an honest empty FileList-shaped object.
        return { length: 0, item: () => null };
      },
      /** form.elements / fieldset.elements — live named/indexed collection. */
      get elements(): unknown {
        const nodeId = elementReceiver(this);
        const node = session.dom.nodes.get(nodeId);
        if (node?.tag !== "form" && node?.tag !== "fieldset") return undefined;
        let controls = formCollections.get(this);
        if (!controls) {
          controls = controlCollection(() => associatedControls(nodeId));
          formCollections.set(this, controls);
        }
        return controls;
      },
      get length(): unknown {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag;
        if (tag === "form") return associatedControls(nodeId).length;
        if (tag === "select") return optionIdsOf(nodeId).length;
        return undefined;
      },
      get noValidate(): boolean {
        const nodeId = elementReceiver(this);
        return hasElementAttr(nodeId, "novalidate");
      },
      set noValidate(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectBool.set(nodeId, "novalidate", v);
      },
      get acceptCharset(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("accept-charset") ?? "";
      },
      set acceptCharset(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "accept-charset", v);
      },
      get action(): string {
        const nodeId = elementReceiver(this);
        return session.dom.nodes.get(nodeId)?.attrs?.get("action") ?? "";
      },
      set action(v: unknown) {
        const nodeId = elementReceiver(this);
        reflectStr.set(nodeId, "action", v);
      },
      /** form.method — sanitized get/post/dialog (missing/invalid ⇒ "get"). */
      get method(): unknown {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "form") return undefined;
        const raw = (session.dom.nodes.get(nodeId)?.attrs?.get("method") ?? "").toLowerCase();
        return raw === "post" || raw === "dialog" ? raw : "get";
      },
      set method(v: unknown) {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag === "form") {
          reflectStr.set(nodeId, "method", v);
        }
      },
      get enctype(): unknown {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag !== "form") return undefined;
        const raw = (session.dom.nodes.get(nodeId)?.attrs?.get("enctype") ?? "").toLowerCase();
        return raw === "text/plain" || raw === "multipart/form-data"
          ? raw
          : "application/x-www-form-urlencoded";
      },
      set enctype(v: unknown) {
        const nodeId = elementReceiver(this);
        if (session.dom.nodes.get(nodeId)?.tag === "form") {
          reflectStr.set(nodeId, "enctype", v);
        }
      },
      getBoundingClientRect(): object {
        const nodeId = elementReceiver(this);
        gBcrCalls += 1;
        const rect = measuredBox(nodeId)?.borderBox;
        if (rect) {
          const x = rect.x - documentScrollX, y = rect.y - documentScrollY;
          return { x, y, top: y, left: x, width: rect.width, height: rect.height, right: x + rect.width, bottom: y + rect.height };
        }
        if (geometryMode === "stub" || !session.isDocumentAttached(nodeId)) {
          return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
        }
        return visualBorder(resolveLayoutTree(), nodeId);
      },
      getClientRects(): object {
        const nodeId = elementReceiver(this);
        gBcrCalls += 1;
        return rangeRectList(visualClientRects(geometryMode === "stub" ? null : layoutForNode(nodeId), nodeId));
      },
      get currentCSSZoom(): number {
        const nodeId = elementReceiver(this);
        return layoutZoom(layoutForNode(nodeId), nodeId);
      },
      get offsetWidth(): number {
        const nodeId = elementReceiver(this);
        return boxDimension(nodeId, "width");
      },
      get offsetHeight(): number {
        const nodeId = elementReceiver(this);
        return boxDimension(nodeId, "height");
      },
      get offsetTop(): number {
        const nodeId = elementReceiver(this);
        const tree = layoutForNode(nodeId);
        if (tree === null) return 0;
        const zoom = layoutZoom(tree, nodeId);
        const content = firstBorder(tree, nodeId);
        const parent = offsetParentId(nodeId, tree);
        if (parent === null || tree === null) return Math.round(content.y / zoom);
        const parentNode = session.dom.nodes.get(parent);
        // Root sticky is measured from the viewport: `scrollY + top`. The
        // body's padding edge sits below its margin, so subtracting it here
        // would miss that sum.
        if (nearestScrollport(nodeId) === null && (parentNode?.tag === "body" || parentNode?.tag === "html")) {
          return Math.round(content.y / zoom);
        }
        return Math.round((content.y - offsetOrigin(tree, parent).y) / zoom);
      },
      get offsetLeft(): number {
        const nodeId = elementReceiver(this);
        const tree = layoutForNode(nodeId);
        if (tree === null) return 0;
        const zoom = layoutZoom(tree, nodeId);
        const content = firstBorder(tree, nodeId);
        const parent = offsetParentId(nodeId, tree);
        if (parent === null || tree === null) return Math.round(content.x / zoom);
        const parentNode = session.dom.nodes.get(parent);
        if (nearestScrollport(nodeId) === null && (parentNode?.tag === "body" || parentNode?.tag === "html")) {
          return Math.round(content.x / zoom);
        }
        return Math.round((content.x - offsetOrigin(tree, parent).x) / zoom);
      },
      get offsetParent(): unknown {
        const nodeId = elementReceiver(this);
        const parent = offsetParentId(nodeId, layoutForNode(nodeId));
        return parent === null ? null : makeElementCached(parent);
      },
      get clientTop(): number {
        const nodeId = elementReceiver(this);
        const tree = layoutForNode(nodeId);
        const fragment = tree === null ? undefined : placementOf(tree, nodeId)?.fragment;
        if (fragment === undefined) return 0;
        const { borderBox, paddingBox } = fragment.box;
        return Math.round((paddingBox.y - borderBox.y) / layoutZoom(tree, nodeId));
      },
      get clientLeft(): number {
        const nodeId = elementReceiver(this);
        const tree = layoutForNode(nodeId);
        const fragment = tree === null ? undefined : placementOf(tree, nodeId)?.fragment;
        if (fragment === undefined) return 0;
        const { borderBox, paddingBox } = fragment.box;
        return Math.round((paddingBox.x - borderBox.x) / layoutZoom(tree, nodeId));
      },
      get clientWidth(): number {
        const nodeId = elementReceiver(this);
        if (isViewportScrollElement(nodeId)) return geometryViewport().width;
        return boxDimension(nodeId, "width", true);
      },
      get clientHeight(): number {
        const nodeId = elementReceiver(this);
        if (isViewportScrollElement(nodeId)) return geometryViewport().height;
        return boxDimension(nodeId, "height", true);
      },
      get scrollWidth(): number {
        return scrollDimension(elementReceiver(this), "width");
      },
      get scrollHeight(): number {
        return scrollDimension(elementReceiver(this), "height");
      },
      get scrollTop(): number {
        const nodeId = elementReceiver(this);
        return elementScrollOffset(nodeId).top / scrollZoom(nodeId);
      },
      set scrollTop(v: unknown) {
        const nodeId = elementReceiver(this);
        const prev = elementScrollOffset(nodeId);
        scrollContainerTo(nodeId, { top: axisLength(v) * scrollZoom(nodeId), left: prev.left }, "auto");
      },
      get scrollLeft(): number {
        const nodeId = elementReceiver(this);
        return elementScrollOffset(nodeId).left / scrollZoom(nodeId);
      },
      set scrollLeft(v: unknown) {
        const nodeId = elementReceiver(this);
        const prev = elementScrollOffset(nodeId);
        scrollContainerTo(nodeId, { top: prev.top, left: axisLength(v) * scrollZoom(nodeId) }, "auto");
      },
      scrollTo(x?: unknown, y?: unknown): Promise<ScrollResult> {
        const nodeId = elementReceiver(this);
        return scrollToPosition(nodeId, false, x, y);
      },
      scroll(x?: unknown, y?: unknown): Promise<ScrollResult> {
        const nodeId = elementReceiver(this);
        return scrollToPosition(nodeId, false, x, y);
      },
      scrollBy(x?: unknown, y?: unknown): Promise<ScrollResult> {
        const nodeId = elementReceiver(this);
        return scrollToPosition(nodeId, true, x, y);
      },
      scrollIntoView(options?: unknown): Promise<ScrollResult> {
        const nodeId = elementReceiver(this);
        return scrollElementIntoView(nodeId, options);
      },
      getContext(type: unknown, opts?: unknown): object | null {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag ?? "";
        if (tag !== "canvas") return null;
        const kind = coerceGuestString(type).toLowerCase();
        if (kind !== "2d" && kind !== "webgl" && kind !== "experimental-webgl") return null;
        const want = kind === "2d" ? "2d" : "webgl";
        // Spec: the FIRST getContext fixes the context mode — a later call for
        // a different mode on the same canvas returns null.
        const locked = canvasKinds.get(nodeId);
        if (locked !== undefined && locked !== want) return null;
        let ctx = canvasContexts.get(nodeId);
        if (ctx === undefined) {
          if (want === "webgl") {
            const attrs =
              typeof opts === "object" && opts !== null ? (opts as GLContextAttributes) : undefined;
            const webgl = makeWebGLCtx(nodeId, attrs);
            if (webgl === null) return null;
            ctx = webgl;
          } else {
            const opaque =
              typeof opts === "object" && opts !== null && (opts as { alpha?: unknown }).alpha === false;
            ctx = makeCanvas2dContext(nodeId, opaque ? { opaque: true } : undefined);
          }
          canvasContexts.set(nodeId, ctx);
          canvasKinds.set(nodeId, want);
        }
        return ctx;
      },
      toDataURL(type?: unknown, quality?: unknown): string {
        const nodeId = elementReceiver(this);
        const encoded = encodeCanvas(nodeId, type, quality);
        if (encoded === undefined) return "data:,";
        return `data:${encoded.mime};base64,${Buffer.from(encoded.bytes).toString("base64")}`;
      },
      toBlob(callback: unknown, type?: unknown, quality?: unknown): void {
        const nodeId = elementReceiver(this);
        if (typeof callback !== "function") throw new RealmTypeError("Expected a Blob callback");
        const encoded = encodeCanvas(nodeId, type, quality);
        const blob = encoded === undefined ? null : new BlobCtor([encoded.bytes], { type: encoded.mime });
        const deliver = () => {
          try { (callback as (value: typeof blob) => void)(blob); }
          catch (error) { options.onListenerError?.(error); }
        };
        if (options.queueDomTask) options.queueDomTask(deliver);
        else deliver();
      },
      get width(): number {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag ?? "";
        if (tag === "img") {
          const rendered = renderedImageDimension(nodeId, "width");
          if (rendered !== undefined) return rendered;
        }
        if (tag === "canvas" || tag === "img" || tag === "video") {
          if (tag === "canvas") return canvasLength(nodeId, "width");
          const raw = session.dom.nodes.get(nodeId)?.attrs?.get("width");
          const n = raw !== undefined ? Number(raw) : NaN;
          if (Number.isFinite(n) && n >= 0) return n;
          return tag === "img" ? Math.trunc(imageState(nodeId)?.width ?? 0) : 0;
        }
        return Math.round(rectFromTree(resolveLayoutTree(), nodeId).width);
      },
      set width(value: unknown) {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag ?? "";
        if (tag === "iframe") {
          const n = Number(value);
          if (Number.isFinite(n)) {
            session.setAttribute(nodeId, "width", String(n));
            mutations += 1;
            refreshIframeViewport(nodeId);
          }
          return;
        }
        if (tag === "canvas" || tag === "img" || tag === "video") {
          const n = Number(value) || 0;
          session.setAttribute(nodeId, "width", String(n));
          // Spec: setting canvas dims resets the bitmap AND the context state.
          if (tag === "canvas") {
            const h = session.dom.nodes.get(nodeId)?.attrs?.get("height");
            const hh = Number.isFinite(Number(h)) ? Number(h) : 150;
            canvasEngines.get(nodeId)?.resize(n, hh);
            webglSurfaces.get(nodeId)?.resize(n, hh);
          }
          mutations += 1;
        }
      },
      get height(): number {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag ?? "";
        if (tag === "img") {
          const rendered = renderedImageDimension(nodeId, "height");
          if (rendered !== undefined) return rendered;
        }
        if (tag === "canvas" || tag === "img" || tag === "video") {
          if (tag === "canvas") return canvasLength(nodeId, "height");
          const raw = session.dom.nodes.get(nodeId)?.attrs?.get("height");
          const n = raw !== undefined ? Number(raw) : NaN;
          if (Number.isFinite(n) && n >= 0) return n;
          return tag === "img" ? Math.trunc(imageState(nodeId)?.height ?? 0) : 0;
        }
        return Math.round(rectFromTree(resolveLayoutTree(), nodeId).height);
      },
      set height(value: unknown) {
        const nodeId = elementReceiver(this);
        const tag = session.dom.nodes.get(nodeId)?.tag ?? "";
        if (tag === "iframe") {
          const n = Number(value);
          if (Number.isFinite(n)) {
            session.setAttribute(nodeId, "height", String(n));
            mutations += 1;
            refreshIframeViewport(nodeId);
          }
          return;
        }
        if (tag === "canvas" || tag === "img" || tag === "video") {
          const n = Number(value) || 0;
          session.setAttribute(nodeId, "height", String(n));
          if (tag === "canvas") {
            const w = session.dom.nodes.get(nodeId)?.attrs?.get("width");
            const ww = Number.isFinite(Number(w)) ? Number(w) : 300;
            canvasEngines.get(nodeId)?.resize(ww, n);
            webglSurfaces.get(nodeId)?.resize(ww, n);
          }
          mutations += 1;
        }
      },
    };
    return Object.getOwnPropertyDescriptors(members);
  };
  const allMembers = elementDescriptors();
  const sharedMembers = { ...allMembers };
  const standardMembers: PropertyDescriptorMap = {};
  for (const key of ["data", "defaultValue", "height", "list", "placeholder", "rows", "size", "type", "value", "width"]) {
    standardMembers[key] = allMembers[key]!;
    delete sharedMembers[key];
  }
  delete sharedMembers["remove"];
  const makeElement = (nodeId: NodeId, tag: string, prototype: object): object => {
    const fragment = tag === "#shadow-root" || tag === "#document-fragment" || session.dom.nodes.get(nodeId)?.kind === "doctype";
    const wrapper = fragment ? Object.create(prototype, allMembers) as object :
      tag.includes("-") && isValidCustomElementName(tag) ? Object.create(prototype) as object :
      Object.create(prototype, standardMembers) as object;
    if (tag === "select") Object.defineProperty(wrapper, "remove", allMembers["remove"]!);
    idOf.set(wrapper, nodeId);
    // HTMLFormElement named getter (HTML §4.10.3): `form.foo` resolves the
    // associated control named `foo` (or a RadioNodeList for a group). The
    // wrapper is a plain object, so a Proxy supplies the dynamic named-getter
    // trap; real properties keep winning (`in` check first).
    if (session.dom.nodes.get(nodeId)?.tag === "form") {
      const proxied = new Proxy(wrapper, {
        get(t, prop, recv) {
          if (Reflect.has(t, prop)) return Reflect.get(t, prop, recv) as unknown;
          if (typeof prop !== "string" || prop === "") return undefined;
          const hits = associatedControls(nodeId).filter((cid) => {
            const n = session.dom.nodes.get(cid);
            return n?.attrs?.get("name") === prop || n?.attrs?.get("id") === prop;
          });
          if (hits.length === 0) return undefined;
          if (hits.length === 1) return makeElementCached(hits[0]!);
          // RadioNodeList shape: the group with a live `value` accessor.
          return radioNodeList(hits);
        },
        has(t, prop) {
          if (Reflect.has(t, prop)) return true;
          if (typeof prop !== "string" || prop === "") return false;
          return associatedControls(nodeId).some((cid) => {
            const n = session.dom.nodes.get(cid);
            return n?.attrs?.get("name") === prop || n?.attrs?.get("id") === prop;
          });
        },
      });
      idOf.set(proxied, nodeId);
      return proxied;
    }
    return wrapper;
  };

  type StylePriority = "" | "important";
  interface StyleDeclarationObject {
    readonly length: number;
    item(index: unknown): string;
    getPropertyValue(prop: unknown): string;
    getPropertyPriority(prop: unknown): string;
    setProperty(prop: unknown, value?: unknown, priority?: unknown): void;
    removeProperty(prop: unknown): string;
    cssText: string;
  }

  const makeStyleDeclarationCached = (nodeId: NodeId): object => {
    const cached = styleWrappers.get(nodeId);
    if (cached !== undefined) return cached;
    const created = makeStyleDeclaration(nodeId);
    styleWrappers.set(nodeId, created);
    return created;
  };

  const makeStyleDeclaration = (nodeId: NodeId): object => {
    const read = (): { text: string; source: DomNode["inlineStyleSource"] } => {
      const node = session.dom.nodes.get(nodeId);
      return { text: node?.attrs?.get("style") ?? "", source: node?.inlineStyleSource };
    };
    const commit = (map: Map<string, StyleBlockEntry>, value: string): void => {
      const node = session.dom.nodes.get(nodeId);
      const baseUrl = session.baseUrl;
      const declarationBases = new Map<string, string>();
      for (const [name, { sourceUrl }] of map) {
        if (sourceUrl !== undefined && sourceUrl !== baseUrl) declarationBases.set(name, sourceUrl);
      }
      const previous = node?.inlineStyleSource;
      if (value === node?.attrs?.get("style") && [...map].every(([name]) =>
        (declarationBases.get(name) ?? baseUrl) === (previous?.declarationBases?.get(name) ?? previous?.baseUrl ?? baseUrl))) return;
      session.setInlineStyle(nodeId, value, declarationBases);
      mutations += 1;
      refreshIframeViewport(nodeId);
    };
    return makeStoredStyleDeclaration(read, commit);
  };

  const makeStoredStyleDeclaration = (
    read: () => { text: string; source: DomNode["inlineStyleSource"] },
    write: (map: Map<string, StyleBlockEntry>, text: string) => void,
  ): object => {
    const parse = (): Map<string, StyleBlockEntry> => {
      const map = new Map<string, StyleBlockEntry>();
      const { text, source } = read();
      for (const decl of splitCssAtTopLevel(text, ";")) {
        const idx = decl.indexOf(":");
        if (idx <= 0) continue;
        const name = cssomPropertyName(decl.slice(0, idx).trim());
        let value = decl.slice(idx + 1).trim();
        let priority: StylePriority = "";
        const important = /!\s*important\s*$/i.exec(value);
        if (important !== null) {
          priority = "important";
          value = value.slice(0, important.index).trim();
        }
        if (name === "" || value === "") continue;
        const add = (key: string, text: string): void => {
          if (priority === "important" || map.get(key)?.priority !== "important") {
            const sourceUrl = source?.declarationBases?.get(name) ?? source?.baseUrl;
            writeStyleDeclaration(map, key, { value: text, priority, sourceUrl });
          }
        };
        const box = boxShorthandLonghands(name);
        if (name === "white-space" || name === "text-wrap" || name === "outline" || name === "animation" || name === "gap" ||
            name === "animation-range" || name === "scroll-timeline" || name === "view-timeline" || box !== undefined) {
          const expanded = expandShorthand(name, value);
          if (expanded === null && /var\(/i.test(value)) add(name, value);
          for (const decl of expanded ?? []) {
            const canonical = name === "outline" || name === "gap" || box !== undefined ? canonicalCssValue(decl.property, decl.value) : decl.value;
            if (canonical !== null) add(decl.property, canonical);
          }
        } else if (name.startsWith("outline-") || name.startsWith("overscroll-behavior-") || name === "row-gap" ||
            name === "column-gap" || boxPropertyGroups.has(name)) {
          const canonical = canonicalCssValue(name, value);
          if (canonical !== null) add(name, canonical);
        } else {
          add(name, value);
        }
      }
      return map;
    };
    const serialize = (map: Map<string, StyleBlockEntry>): string =>
      [...map]
        .map(([key, decl]) => `${key}: ${decl.value}${decl.priority === "important" ? " !important" : ""};`)
        .join(" ");
    const commit = (map: Map<string, StyleBlockEntry>): void => write(map, serialize(map));
    const declaredAliases = (map: Map<string, StyleBlockEntry>): string[] => {
      const keys: string[] = [];
      const seen = new Set<string>();
      const add = (key: string): void => {
        if (!seen.has(key)) {
          keys.push(key);
          seen.add(key);
        }
      };
      for (const name of map.keys()) {
        for (const [alias, cssName] of CSSOM_PROPERTY_ALIAS_TO_NAME) {
          if (cssName === name) add(alias);
        }
      }
      return keys;
    };
    const styleDeclaration: StyleDeclarationObject = {
      get length(): number {
        return parse().size;
      },
      item(index: unknown): string {
        const n = Number(index);
        if (!Number.isInteger(n) || n < 0) return "";
        return [...parse().keys()][n] ?? "";
      },
      getPropertyValue(prop: unknown): string {
        const map = parse();
        const name = cssomPropertyName(String(prop));
        const flex = specifiedShorthand(name, map);
        if (flex !== null) return flex;
        return map.get(name)?.value ?? "";
      },
      getPropertyPriority(prop: unknown): string {
        const map = parse();
        const name = cssomPropertyName(String(prop));
        const box = boxShorthandLonghands(name);
        if (box !== undefined && specifiedShorthand(name, map) !== null) return map.get(box[0]!)?.priority ?? "";
        if ((name === "animation-range" || name === "scroll-timeline" || name === "view-timeline" || name === "gap") && specifiedShorthand(name, map) !== null) {
          return map.get(shorthandLonghands(name)![0]!)?.priority ?? "";
        }
        return map.get(name)?.priority ?? "";
      },
      setProperty(prop: unknown, value?: unknown, priority?: unknown): void {
        const map = parse();
        const name = cssomPropertyName(String(prop));
        const text = value === undefined ? "" : cssomString(value);
        const priorityText = priority === undefined ? "" : cssomString(priority);
        const flag: StylePriority = priorityText.toLowerCase() === "important" ? "important" : "";
        const longhands = shorthandLonghands(name);
        // An empty value removes the declaration before priority is checked.
        if (text === "") {
          map.delete(name);
          if (longhands !== null) for (const longhand of longhands) map.delete(longhand);
          commit(map);
          return;
        }
        if (priorityText !== "" && flag !== "important") return;
        const gridLine = canonicalGridLine(name, text);
        if (isGridLineProperty(name)) {
          if (gridLine === null) return;
          map.set(name, { value: gridLine, priority: flag });
          commit(map);
          return;
        }
        if (name === "grid-template-columns" || name === "grid-template-rows") {
          const canon = canonicalTrackList(text);
          if (canon === null) return;
          map.set(name, { value: canon, priority: flag });
          commit(map);
          return;
        }
        if (name === "grid-template-areas") {
          const areas = canonicalGridAreas(text);
          if (areas === null) return;
          map.set(name, { value: areas, priority: flag });
          commit(map);
          return;
        }
        if (longhands !== null) {
          const expanded = expandShorthand(name, text);
          if (expanded === null) {
            if (cssValueAccepted(name, text)) {
              map.delete(name);
              for (const longhand of longhands) map.delete(longhand);
              map.set(name, { value: text, priority: flag });
              commit(map);
            }
            return;
          }
          const stored: { property: string; value: string }[] = [];
          for (const decl of expanded) {
            const canon = canonicalFlexComponent(decl.property, decl.value);
            if (canon === null) return;
            stored.push({ property: decl.property, value: canon });
          }
          map.delete(name);
          for (const longhand of longhands) map.delete(longhand);
          for (const decl of stored) map.set(decl.property, { value: decl.value, priority: flag });
          commit(map);
          return;
        }
        const stored = canonicalCssValue(name, text);
        if (stored === null) return;
        writeStyleDeclaration(map, name, { value: stored, priority: flag });
        commit(map);
      },
      removeProperty(prop: unknown): string {
        const map = parse();
        const name = cssomPropertyName(String(prop));
        const oldValue = specifiedShorthand(name, map) ?? map.get(name)?.value ?? "";
        map.delete(name);
        for (const longhand of shorthandLonghands(name) ?? []) map.delete(longhand);
        commit(map);
        return oldValue;
      },
      get cssText(): string {
        const text = serializeStyleBlock(parse());
        return text === "" || text.endsWith(";") ? text : `${text};`;
      },
      set cssText(value: unknown) {
        commit(styleBlockFromCssText(value == null ? "" : cssomString(value)));
      },
    };
    const ownKeys = (target: StyleDeclarationObject): Array<string | symbol> => {
      const map = parse();
      const keys: Array<string | symbol> = [];
      const seen = new Set<string | symbol>();
      const add = (key: string | symbol): void => {
        if (!seen.has(key)) {
          keys.push(key);
          seen.add(key);
        }
      };
      for (let i = 0; i < map.size; i += 1) add(String(i));
      for (const alias of declaredAliases(map)) add(alias);
      for (const key of Reflect.ownKeys(target)) add(key);
      return keys;
    };
    const namedDescriptor = (prop: string): PropertyDescriptor | undefined => {
      if (isCssomArrayIndex(prop)) {
        const value = styleDeclaration.item(Number(prop));
        return value === "" ? undefined : { value, writable: false, enumerable: true, configurable: true };
      }
      const cssName = CSSOM_PROPERTY_ALIAS_TO_NAME.get(prop);
      if (cssName === undefined) return undefined;
      const value = parse().get(cssName)?.value;
      return value === undefined ? undefined : { value, writable: true, enumerable: true, configurable: true };
    };
    return new Proxy(styleDeclaration, {
      get(target, prop, receiver): unknown {
        if (typeof prop === "string" && isCssomArrayIndex(prop)) {
          return target.item(Number(prop));
        }
        const cssName = typeof prop === "string" ? CSSOM_PROPERTY_ALIAS_TO_NAME.get(prop) : undefined;
        if (cssName !== undefined) return target.getPropertyValue(cssName);
        return Reflect.get(target, prop, receiver);
      },
      set(target, prop, value): boolean {
        const cssName = typeof prop === "string" ? CSSOM_PROPERTY_ALIAS_TO_NAME.get(prop) : undefined;
        if (cssName !== undefined) {
          target.setProperty(cssName, value);
          return true;
        }
        return Reflect.set(target, prop, value);
      },
      has(target, prop): boolean {
        return (typeof prop === "string" && CSSOM_PROPERTY_ALIAS_TO_NAME.has(prop)) || Reflect.has(target, prop);
      },
      ownKeys,
      getOwnPropertyDescriptor(target, prop): PropertyDescriptor | undefined {
        if (typeof prop === "string") {
          const descriptor = namedDescriptor(prop);
          if (descriptor !== undefined) return descriptor;
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
  };

  const styleSheetCache = new WeakMap<NonNullable<DomNode["styleSheet"]>, object>();
  const linkedStyleSheetCache = new WeakMap<LinkedStylesheet, object>();
  interface ImportedSheetOwner {
    readonly rule: object;
    readonly parent: object;
    readonly path: () => readonly number[] | null;
    readonly source: () => LinkedStylesheet | null;
    readonly media: { readonly mediaText: string };
  }
  const constructedSheets = new WeakMap<object, () => DomNode["styleSheet"]>();
  const adoptedLists = new Map<NodeId, { items: object[]; view: object[] }>();
  const validateAdoption = (value: unknown): object => {
    if (typeof value !== "object" || value === null || !constructedSheets.has(value)) {
      if (value instanceof CSSStyleSheet || Object.prototype.toString.call(value) === "[object CSSStyleSheet]") {
        throw new DOMException("Only sheets constructed in this document can be adopted", "NotAllowedError");
      }
      throw new TypeError("Expected a CSSStyleSheet");
    }
    return value;
  };
  const updateAdopted = (root: NodeId, items: object[]): void => {
    const sources: NonNullable<DomNode["styleSheet"]>[] = [];
    for (const item of items) {
      const source = constructedSheets.get(item)?.();
      if (source) sources.push(source);
    }
    session.setAdoptedSheets(root, sources);
    mutations++;
  };
  const notifySheetEdit = (sheet: object): void => {
    for (const [root, list] of adoptedLists) {
      if (list.items.includes(sheet)) updateAdopted(root, list.items);
    }
  };
  const adoptedList = (root: NodeId): { items: object[]; view: object[] } => {
    const existing = adoptedLists.get(root);
    if (existing) return existing;
    const items = new RealmArray() as object[];
    const view: object[] = new Proxy(items, {
      set(target, key, value) {
        if (key === "length") {
          const count = Number(value);
          if (count > target.length) return false;
          target.length = count;
        } else if (typeof key === "string" && isCssomArrayIndex(key)) {
          if (Number(key) > target.length) return false;
          target[Number(key)] = validateAdoption(value);
        } else return Reflect.set(target, key, value);
        updateAdopted(root, items);
        return true;
      },
      deleteProperty(target, key) {
        if (typeof key !== "string" || !isCssomArrayIndex(key)) return Reflect.deleteProperty(target, key);
        if (Number(key) !== target.length - 1) return false;
        target.pop();
        updateAdopted(root, items);
        return true;
      },
      defineProperty(target, key, descriptor): boolean {
        if (key !== "length" && !(typeof key === "string" && isCssomArrayIndex(key))) {
          return Reflect.defineProperty(target, key, descriptor);
        }
        if (!("value" in descriptor) || descriptor.configurable === false || descriptor.writable === false ||
            descriptor.enumerable === false) return false;
        return Reflect.set(view, key, descriptor.value);
      },
    });
    const result = { items, view };
    adoptedLists.set(root, result);
    return result;
  };
  const adoptSheets = (root: NodeId, value: unknown): void => {
    if (value == null || typeof (value as Iterable<unknown>)[Symbol.iterator] !== "function") {
      throw new TypeError("Expected a sequence of sheets");
    }
    const next = Array.from(value as Iterable<unknown>, validateAdoption);
    const { items } = adoptedList(root);
    items.length = 0;
    for (const item of next) items.push(item);
    updateAdopted(root, items);
  };
  function CSSStyleSheet(): object {
    if (new.target === undefined) throw new TypeError("CSSStyleSheet requires new");
    return makeStyleSheetObject(session.createElement("style"), true);
  }
  const makeStyleSheetObject = (nodeId: NodeId, constructed = false, linked?: LinkedStylesheet, imported?: ImportedSheetOwner): object => {
    let currentStyle = constructed ? { baseUrl: session.baseUrl, text: "" }
      : imported === undefined ? session.dom.nodes.get(nodeId)?.styleSheet : undefined;
    const cached = imported !== undefined ? undefined : linked !== undefined ? linkedStyleSheetCache.get(linked)
      : currentStyle === undefined ? undefined : styleSheetCache.get(currentStyle);
    if (cached !== undefined) return cached;
    let currentLink = linked;
    let disabled = false;
    let decoded: { source: LinkedStylesheet; text: string } | undefined;
    const liveSource = (): LinkedStylesheet | undefined => imported?.source() ?? currentLink;
    const styleText = (): string => {
      const source = liveSource();
      if (source !== undefined) {
        if (source.originClean !== true) throw new DOMException("Cannot read the rules of a cross-origin stylesheet", "SecurityError");
        if (decoded?.source !== source) decoded = { source, text: new TextDecoder().decode(source.bytes) };
        return decoded.text;
      }
      return currentStyle?.text ?? "";
    };
    const rewriteStyleText = (text: string): void => {
      const source = liveSource();
      if (source !== undefined) {
        const update = { ...source, bytes: new TextEncoder().encode(text) };
        if (imported !== undefined) {
          const path = imported.path();
          if (path !== null) session.editImportedStylesheet(nodeId, path, source, update);
        } else {
          session.editLinkedStylesheet(nodeId, source, update);
          linkedStyleSheetCache.set(update, sheet);
        }
        currentLink = update;
        decoded = { source: update, text };
        return;
      }
      if (currentStyle === undefined || currentStyle.text === text) return;
      const active = currentStyle === session.dom.nodes.get(nodeId)?.styleSheet;
      currentStyle = session.setStyleElementText(nodeId, currentStyle, text);
      styleSheetCache.set(currentStyle, sheet);
      if (active) mutations += 1;
      if (constructed) notifySheetEdit(sheet);
    };
    type StyleRuleEntry = { cssText: string; directive: StyleImport | null; registration?: PropertyRegistration; keyframes?: KeyframesRule; view?: object };
    let rules: StyleRuleEntry[] = [];
    let rulesFromText = "";
    const ensureRulesParsed = (): void => {
      const text = styleText();
      if (text === rulesFromText) return;
      rulesFromText = text;
      rules = [];
      let acceptsImport = true;
      for (const cssText of splitCssRules(text)) {
        if (/^@charset\b/i.test(cssText)) continue;
        const directive = parseStyleImport(cssText);
        if (/^@import\b/i.test(cssText)) {
          if (acceptsImport && directive !== null) rules.push({ cssText, directive });
          continue;
        }
        if (!layerStatement(cssText)) acceptsImport = false;
        const registration = propertyRuleDefinition(cssText);
        const keyframes = keyframesRuleDefinition(cssText);
        if (registration !== null && keyframes !== null) rules.push({ cssText, directive: null,
          ...(registration === undefined ? {} : { registration }), ...(keyframes === undefined ? {} : { keyframes }) });
      }
    };
    const rebuildText = (): void => {
      rewriteStyleText(rules.map((r) => r.cssText).join("\n"));
      rulesFromText = rules.map((r) => r.cssText).join("\n");
    };
    const layerStatement = (text: string): boolean => /^@layer\b[^{};]+;?\s*$/i.test(text);
    const active = (): boolean => imported !== undefined ? imported.path() !== null
      : !constructed && (currentLink === undefined ? currentStyle === session.dom.nodes.get(nodeId)?.styleSheet
        : currentLink === session.linkedStylesheet(nodeId));
    const makeKeyframesRule = (entry: StyleRuleEntry, definition: KeyframesRule): CSSKeyframesRule => {
      type FrameEntry = { keyText: string; text: string; view?: CSSKeyframeRule };
      const frameEntry = (frame: KeyframeBlock): FrameEntry => ({
        keyText: serializeKeyframeSelectors(frame.offsets),
        text: serializeStyleBlock(styleBlockFromCssText(frame.declarations.map(declaration =>
          serializeDeclaration({ ...declaration, value: canonicalCssValue(declaration.property, declaration.value) ?? declaration.value })).join("; "))),
      });
      const frames = definition.frames.map(frameEntry);
      let name = definition.name;
      const prefix = /^@-webkit-keyframes\b/i.test(entry.cssText) ? "@-webkit-keyframes" : "@keyframes";
      let indexed = 0;
      const parentStyleSheet = (): object | null => rules.includes(entry) ? sheet : null;
      const frameText = (frame: FrameEntry, cascade = false): string => {
        const map = cascade ? styleBlockFromCssText(frame.text) : undefined;
        for (const declaration of map?.values() ?? []) declaration.priority = "";
        const text = (map === undefined ? frame.text : serializeStyleBlock(map)).trim();
        return text === "" ? `${frame.keyText} { }` : `${frame.keyText} { ${text.endsWith(";") ? text : text + ";"} }`;
      };
      const ruleText = (serializedName: string, cascade = false): string => `${prefix} ${serializedName} { \n${frames.map(frame => "  " + frameText(frame, cascade) + "\n").join("")}}`;
      const changed = (): void => {
        if (!rules.includes(entry)) return;
        entry.cssText = ruleText(serializeCssString(name), true);
        rebuildText();
      };
      const updateIndexes = (): void => {
        for (let index = frames.length; index < indexed; index++) Reflect.deleteProperty(view, String(index));
        for (let index = indexed; index < frames.length; index++) {
          Object.defineProperty(view, String(index), { enumerable: true, configurable: true, get: () => cssRules.item(index) });
        }
        indexed = frames.length;
      };
      const frameChanged = (frame: FrameEntry): void => { if (frames.includes(frame)) changed(); };
      const frameView = (frame: FrameEntry): CSSKeyframeRule => {
        if (frame.view !== undefined) return frame.view;
        const style = makeStoredStyleDeclaration(() => ({ text: frame.text, source: undefined }), map => {
          frame.text = serializeStyleBlock(map);
          frameChanged(frame);
        });
        return frame.view = new CSSKeyframeRule(CSS_RULE_CREATION, {
          get cssText(): string { return frameText(frame); },
          type: 8,
          get parentRule(): object | null { return frames.includes(frame) ? view : null; },
          get parentStyleSheet(): object | null { return frames.includes(frame) ? parentStyleSheet() : null; },
          keyText: () => frame.keyText,
          setKeyText: (value) => {
            const offsets = parseKeyframeSelectors(value);
            if (offsets === null) throw new DOMException("Invalid keyframe selector", "SyntaxError");
            frame.keyText = serializeKeyframeSelectors(offsets);
            frameChanged(frame);
          },
          style,
        });
      };
      const cssRules = new Proxy<CSSKeyframeRuleList>({
        get length(): number { return frames.length; },
        item(index: number): CSSKeyframeRule | null {
          const frame = frames[Number(index) >>> 0];
          return frame === undefined ? null : frameView(frame);
        },
        *[Symbol.iterator](): IterableIterator<CSSKeyframeRule> {
          for (const frame of frames) yield frameView(frame);
        },
      }, {
        get(target, property, receiver): unknown {
          if (typeof property === "string" && isCssomArrayIndex(property)) return target.item(Number(property)) ?? undefined;
          return Reflect.get(target, property, receiver);
        },
        has(target, property): boolean {
          if (typeof property === "string" && isCssomArrayIndex(property)) return Number(property) < target.length;
          return Reflect.has(target, property);
        },
      });
      const findIndex = (value: string): number => {
        const offsets = parseKeyframeSelectors(value);
        if (offsets === null) return -1;
        const keyText = serializeKeyframeSelectors(offsets);
        for (let index = frames.length - 1; index >= 0; index--) if (frames[index]?.keyText === keyText) return index;
        return -1;
      };
      const view = new CSSKeyframesRule(CSS_RULE_CREATION, {
        get cssText(): string { return ruleText(CSS.escape(name)); },
        type: 7,
        parentRule: null,
        get parentStyleSheet(): object | null { return parentStyleSheet(); },
        name: () => name,
        setName: value => { name = value; changed(); },
        cssRules,
        appendRule: value => {
          const frame = parseKeyframeBlock(value);
          if (frame === null) return;
          frames.push(frameEntry(frame));
          updateIndexes();
          changed();
        },
        deleteRule: value => {
          const index = findIndex(value);
          if (index < 0) return;
          frames.splice(index, 1);
          updateIndexes();
          changed();
        },
        findRule: value => {
          const frame = frames[findIndex(value)];
          return frame === undefined ? null : frameView(frame);
        },
      });
      updateIndexes();
      return view;
    };
    const ruleView = (entry: StyleRuleEntry): object => {
      if (entry.view !== undefined) return entry.view;
      if (entry.keyframes !== undefined) return entry.view = makeKeyframesRule(entry, entry.keyframes);
      if (entry.registration !== undefined) {
        const registration = entry.registration;
        return entry.view = new CSSPropertyRule(CSS_RULE_CREATION, {
          cssText: serializePropertyRegistration(registration),
          type: 0,
          get parentStyleSheet(): object | null { return rules.includes(entry) ? sheet : null; },
          parentRule: null,
        }, registration);
      }
      const directive = entry.directive;
      if (directive === null) return cssRuleObject(entry.cssText);
      let mediaText = directive.media === "" ? "" : serializeMediaQueryList(directive.media);
      const media = new MediaList(() => mediaText, (value) => {
        const next = value.trim() === "" ? "" : serializeMediaQueryList(value);
        if (next === mediaText) return;
        mediaText = next;
        entry.directive = { ...directive, media: next };
        entry.cssText = serializeStyleImport(entry.directive);
        if (rules.includes(entry)) rebuildText();
      });
      const address = (): string | null => stylesheetImportUrl(directive.href, liveSource()?.url ?? currentStyle?.baseUrl);
      const path = (): readonly number[] | null => {
        if (!active()) return null;
        const index = rules.filter(rule => rule.directive !== null).indexOf(entry);
        const prefix = imported?.path() ?? [];
        return index === -1 ? null : [...prefix, index];
      };
      const source = (): LinkedStylesheet | null => {
        const target = address();
        const indexes = path();
        if (target === null || indexes === null || !importSupports(directive)) return null;
        let graph = session.styleImports(nodeId);
        for (const [depth, index] of indexes.entries()) {
          const child = graph[index];
          if (depth + 1 === indexes.length && child?.requestedUrl === target) return child.source;
          graph = child?.imports ?? EMPTY_STYLE_IMPORTS;
        }
        if (!target.startsWith("data:") || session.csp?.check("style", target, "elem").allowed === false) return null;
        const bytes = decodeCssDataUrl(target);
        return bytes === undefined ? null : { url: target, bytes, originClean: liveSource()?.originClean ?? true };
      };
      let child: object | undefined;
      const view: CSSImportRule = new CSSImportRule(CSS_RULE_CREATION, {
        get cssText(): string { return serializeStyleImport({ ...directive, media: mediaText }); },
        get type(): number { return 3; },
        get href(): string { return directive.href; },
        get parentStyleSheet(): object | null { return rules.includes(entry) ? sheet : null; },
        get parentRule(): null { return null; },
        get layerName(): string | null { return directive.layer; },
        get supportsText(): string | null { return directive.supports; },
        get media(): MediaList { return media; },
        get styleSheet(): object | null {
          const loaded = source();
          if (loaded === null) return null;
          return child ??= makeStyleSheetObject(nodeId, false, loaded, { path, parent: sheet, rule: view, source, media });
        },
      });
      return entry.view = view;
    };
    const rulesView = new Proxy({
      get length(): number {
        ensureRulesParsed();
        return rules.length;
      },
      item(index: number): object | null {
        ensureRulesParsed();
        const entry = rules[Number(index) >>> 0];
        return entry === undefined ? null : ruleView(entry);
      },
      *[Symbol.iterator](): IterableIterator<object> {
        ensureRulesParsed();
        for (const entry of rules) yield ruleView(entry);
      },
    }, {
      get(target, property, receiver): unknown {
        if (typeof property === "string" && isCssomArrayIndex(property)) return target.item(Number(property)) ?? undefined;
        return Reflect.get(target, property, receiver);
      },
      has(target, property): boolean {
        if (typeof property === "string" && isCssomArrayIndex(property)) return Number(property) < target.length;
        return Reflect.has(target, property);
      },
    });
    const sheet: Record<string, unknown> = {
      get href(): string | null {
        const source = liveSource();
        return source?.href ?? source?.url ?? null;
      },
      get ownerNode(): object | null {
        return imported !== undefined || !active() ? null : makeElementCached(nodeId);
      },
      get parentStyleSheet(): object | null {
        return imported !== undefined && imported.path() !== null ? imported.parent : null;
      },
      get ownerRule(): object | null {
        return imported?.rule ?? null;
      },
      get cssRules(): typeof rulesView {
        ensureRulesParsed();
        return rulesView;
      },
      get rules(): typeof rulesView {
        ensureRulesParsed();
        return rulesView;
      },
      replaceSync(cssText: unknown): void {
        if (!constructed) throw new DOMException("The stylesheet has an owner node", "NotAllowedError");
        const rules = splitCssRules(coerceGuestString(cssText));
        rewriteStyleText(rules.filter(rule => !/^@import\b/i.test(rule)).join("\n"));
      },
      replace(cssText: unknown): Promise<object> {
        return RealmPromise.resolve().then(() => {
          (sheet["replaceSync"] as (text: unknown) => void)(cssText);
          return sheet;
        });
      },
      insertRule(cssText: unknown, index?: unknown): number {
        ensureRulesParsed();
        const parsed = splitCssRules(coerceGuestString(cssText));
        const rule = parsed[0];
        const directive = rule === undefined ? null : parseStyleImport(rule);
        const registration = rule === undefined ? undefined : propertyRuleDefinition(rule);
        const keyframes = rule === undefined ? undefined : keyframesRuleDefinition(rule);
        if (rule === undefined || parsed.length !== 1 || /^@charset\b/i.test(rule) ||
            registration === null || keyframes === null || /^@import\b/i.test(rule) && (directive === null || constructed)) {
          throw new DOMException("Invalid CSS rule", "SyntaxError");
        }
        const i = index === undefined ? 0 : Number(index) >>> 0;
        if (i > rules.length) throw new DOMException("Rule index out of range", "IndexSizeError");
        if ((directive !== null && rules.slice(0, i).some(entry => entry.directive === null && !layerStatement(entry.cssText))) ||
            (directive === null && !layerStatement(rule) && rules.slice(i).some(entry => entry.directive !== null))) {
          throw new DOMException("Invalid position for CSS rule", "HierarchyRequestError");
        }
        rules.splice(i, 0, { cssText: layerStatement(rule) && !rule.endsWith(";") ? rule + ";" : rule, directive,
          ...(registration === undefined ? {} : { registration }), ...(keyframes === undefined ? {} : { keyframes }) });
        rebuildText();
        return i;
      },
      deleteRule(index: unknown): void {
        ensureRulesParsed();
        const i = Number(index) >>> 0;
        if (i >= rules.length) throw new DOMException("Rule index out of range", "IndexSizeError");
        rules.splice(i, 1);
        rebuildText();
      },
      get cssText(): string {
        return styleText();
      },
      get disabled(): boolean {
        return disabled;
      },
      set disabled(value: unknown) {
        if (!constructed || disabled === Boolean(value)) return;
        disabled = Boolean(value);
        notifySheetEdit(sheet);
      },
      get media(): { mediaText: string } {
        if (imported !== undefined) return imported.media;
        const node = session.dom.nodes.get(nodeId);
        return { mediaText: node?.attrs?.get("media") ?? "" };
      },
      get title(): string | null {
        const node = session.dom.nodes.get(nodeId);
        return node?.attrs?.get("title") ?? null;
      },
      toString(): string {
        return "[object CSSStyleSheet]";
      },
    };
    Object.setPrototypeOf(sheet, CSSStyleSheet.prototype as object);
    if (constructed) constructedSheets.set(sheet, () => disabled ? undefined : currentStyle);
    if (imported === undefined) {
      if (linked !== undefined) linkedStyleSheetCache.set(linked, sheet);
      else if (currentStyle !== undefined) styleSheetCache.set(currentStyle, sheet);
    }
    return sheet;
  };

  const sheetForElement = (id: NodeId, tag: string | undefined): object | null => {
    if (tag === "style") return session.dom.nodes.get(id)?.styleSheet === undefined ? null : makeStyleSheetObject(id);
    const linked = tag === "link" ? session.linkedStylesheet(id) : undefined;
    return linked == null ? null : makeStyleSheetObject(id, false, linked);
  };

  /**
   * Stylesheets whose owner node is a light descendant of `rootId`.
   * Nested shadow roots are not descended into: their sheets belong to that
   * shadow root (CSSOM `ShadowRoot.styleSheets` / `Document.styleSheets`).
   */
  const styleSheetsUnder = (rootId: NodeId): object[] => {
    const sheets: object[] = [];
    const visit = (id: NodeId): void => {
      const node = session.dom.nodes.get(id);
      if (node === undefined) return;
      const sheet = node.kind === "element" ? sheetForElement(id, node.tag) : null;
      if (sheet !== null) sheets.push(sheet);
      for (const child of node.children) visit(child);
    };
    for (const child of session.dom.nodes.get(rootId)?.children ?? []) visit(child);
    return sheets;
  };

  /** Live list of the document's style/link sheets (document.styleSheets). */
  const documentStyleSheetsList = (): object[] => styleSheetsUnder(session.dom.root);

  /** Cache wrappers per node id so repeated lookups return a stable object.
   * WeakRef + FinalizationRegistry (RFC 0041): the map must never pin a
   * wrapper — guest code holding nothing means the wrapper (and the node's
   * JS-side state) is collectible, which is what makes wrapper caches
   * leak-free across long sessions and navigations. */
  const wrapperCache = new WrapperCache();
  type ImageState = { src: string; requestKey: string; width: number; height: number; partial?: true; broken?: true };
  const detachedImages = new WeakMap<object, ImageState & { image: DecodedImage | undefined; originClean: boolean }>();
  const detachedImageState = (id: NodeId) => {
    const wrapper = wrapperCache.get(id);
    const state = wrapper === undefined ? undefined : detachedImages.get(wrapper);
    const node = session.dom.nodes.get(id);
    return state !== undefined && node !== undefined && state.requestKey === imageRequestKey(node, session.dom) ? state : undefined;
  };
  const imageState = (id: NodeId): ImageState | undefined => detachedImageState(id) ?? session.imageState(id);
  const imageRequests = new Map<NodeId, DeferredImageRequest>();
  type ImageDecodeWaiter = {
    readonly element: object;
    readonly key: string;
    readonly picture: NodeId | null;
    readonly stableRequest: boolean;
    readonly resolve: () => void;
    readonly reject: (reason: unknown) => void;
    scheduled?: true;
  };
  const pendingImageDecodes = new Map<NodeId, Set<ImageDecodeWaiter>>();
  let imageDocumentDisposed = false;
  const imageDecodeError = () => new DOMException("The image could not be decoded", "EncodingError");
  const pictureParent = (node: DomNode): NodeId | null =>
    node.parent !== null && session.dom.nodes.get(node.parent)?.tag === "picture" ? node.parent : null;
  const settleImageDecodes = (id: NodeId): void => {
    const waiters = pendingImageDecodes.get(id);
    if (waiters === undefined) return;
    const node = session.dom.nodes.get(id);
    const state = imageState(id);
    for (const waiter of waiters) {
      if (waiter.scheduled) continue;
      const stale = node === undefined || (nodeDocId.get(id) ?? 0) !== 0 || idFromWrapper(waiter.element) !== id ||
        imageRequestKey(node, session.dom) !== waiter.key || (!waiter.stableRequest && pictureParent(node) !== waiter.picture);
      const failed = stale || state?.broken === true || (node !== undefined && imageSourceCandidates(node, false, session.dom).length === 0);
      if (!failed && (state === undefined || state.partial === true)) continue;
      waiter.scheduled = true;
      (options.queueDomTask ?? enqueueMicrotask)(() => {
        if (!waiters.delete(waiter)) return;
        if (waiters.size === 0) pendingImageDecodes.delete(id);
        const current = session.dom.nodes.get(id);
        if (imageDocumentDisposed || failed || current === undefined || (nodeDocId.get(id) ?? 0) !== 0 || imageRequestKey(current, session.dom) !== waiter.key) {
          waiter.reject(imageDecodeError());
        } else waiter.resolve();
      });
    }
  };
  const decodeImage = (id: NodeId, element: object): Promise<void> => new RealmPromise<void>((resolve, reject) => {
    const node = session.dom.nodes.get(id);
    if (imageDocumentDisposed || node === undefined) { reject(imageDecodeError()); return; }
    const state = imageState(id);
    const url = simpleImageUrl(node);
    const waiter = { element, key: imageRequestKey(node, session.dom), picture: pictureParent(node),
      stableRequest: state !== undefined && state.partial !== true && state.broken !== true ||
        url !== undefined && options.hasImageResource?.(url, node) === true, resolve, reject };
    const waiters = pendingImageDecodes.get(id) ?? new Set<ImageDecodeWaiter>();
    waiters.add(waiter);
    pendingImageDecodes.set(id, waiters);
    enqueueMicrotask(() => {
      settleImageDecodes(id);
      const current = session.dom.nodes.get(id);
      if (current !== undefined && pendingImageDecodes.has(id)) updateImageSource(current);
    });
  });
  const imageUpdates = new Map<NodeId, { wrapper: object; key: string; lazy: boolean }>();
  const pendingImageEvents = new Map<NodeId, object>();
  const queueImageEvent = (id: NodeId, dispatchEvent: () => void): void => {
    const token = {};
    pendingImageEvents.set(id, token);
    (options.queueDomTask ?? enqueueMicrotask)(() => {
      try { dispatchEvent(); }
      finally { if (pendingImageEvents.get(id) === token) pendingImageEvents.delete(id); }
    });
  };
  const observingDetached = new WeakSet<DeferredImageRequest>();
  const publishImageResult = (id: NodeId, result: ImageLoadFailure, image?: DecodedImage, originClean?: boolean, notify = true): void => {
    const node = session.dom.nodes.get(id);
    if (!isResourceImageElement(node) || imageRequestKey(node, session.dom) !== result.requestKey) return;
    let src: string;
    try { src = result.src === "" ? "" : new HostURL(result.src, session.baseUrl).href; } catch { return; }
    const naturalSize = image?.intrinsicSize ?? image;
    const width = naturalSize?.width ?? 0;
    const height = naturalSize?.height ?? 0;
    const aspectRatio = image?.intrinsicSize?.aspectRatio;
    if (imageRequests.get(id)?.requestKey === result.requestKey) imageRequests.delete(id);
    if (!session.isDocumentAttached(id)) {
      const wrapper = wrapperCache.get(id);
      if (wrapper === undefined) return;
      const previous = detachedImages.get(wrapper);
      if (previous?.src === src && previous.requestKey === result.requestKey && previous.partial !== true &&
          (previous.image === undefined) === (image === undefined)) return;
      const detached = { src, requestKey: result.requestKey, width, height, image, originClean: originClean === true,
        ...(image === undefined ? { broken: true as const } : {}) };
      detachedImages.set(wrapper, detached);
      if (notify) queueImageEvent(id, () => {
        if (detachedImages.get(wrapper) === detached && detachedImageState(id) === detached) {
          dispatch(id, platformEvent(image === undefined ? "error" : "load"));
        }
      });
      settleImageDecodes(id);
      return;
    }
    const previous = session.imageState(id);
    if (previous?.src === src && previous.requestKey === result.requestKey && previous.partial !== true &&
        previous.width === width && previous.height === height &&
        previous.intrinsicSize?.aspectRatio === aspectRatio &&
        previous.intrinsicSize?.relativeWidth === image?.intrinsicSize?.relativeWidth &&
        previous.intrinsicSize?.relativeHeight === image?.intrinsicSize?.relativeHeight &&
        (previous.intrinsicSize === undefined) === (image === undefined)) return;
    const state = { src, requestKey: result.requestKey, width, height,
      ...(originClean === undefined ? {} : { originClean }),
      ...(image === undefined ? { broken: true as const } : {
        intrinsicSize: image.intrinsicSize ?? { width, height }, bitmap: new WeakRef(image),
      }) };
    session.recordImageState(id, state);
    if (notify) queueImageEvent(id, () => {
      if (imageState(id) === state && session.isDocumentAttached(id)) {
        dispatch(id, platformEvent(image === undefined ? "error" : "load"));
      }
    });
    settleImageDecodes(id);
  };
  const simpleImageUrl = (node: DomNode): string | undefined => {
    const raw = (isSvgImageElement(node) ? svgImageHref(node) : node.attrs?.get("src"))?.trim();
    const parent = node.parent === null ? undefined : session.dom.nodes.get(node.parent);
    if (!raw || node.attrs?.has("srcset") || parent?.tag === "picture") return undefined;
    const src = resolveUrl(raw, session.baseUrl);
    if (src === null) return undefined;
    const gate = session.csp?.gateSubresourceUrl(src);
    const url = gate?.url ?? src;
    return gate?.blocked || session.csp?.check("img", url).allowed === false ? undefined : url;
  };
  const restoreCachedImage = (node: DomNode): void => {
    const id = node.id;
    if (session.imageState(id) !== undefined) return;
    const url = simpleImageUrl(node);
    if (url === undefined) return;
    const detached = detachedImageState(id);
    if (detached?.src === url && detached.partial !== true) {
      publishImageResult(id, { src: url, requestKey: detached.requestKey }, detached.image, detached.originClean, false);
      return;
    }
    const inline = decodeDataUrl(url);
    const response = inline === undefined ? options.readCachedImage?.(url, node) : { bytes: inline, originClean: true };
    if (response === undefined) return;
    const image = cachedDecodedImage(response.bytes);
    if (image !== undefined) publishImageResult(id, { src: url, requestKey: imageRequestKey(node, session.dom) }, image, response.originClean);
  };
  const updateImageSource = (node: DomNode): void => {
    if (imageDocumentDisposed) return;
    const id = node.id;
    const wrapper = wrapperCache.get(id) ?? (session.isDocumentAttached(id) ? makeElementCached(id) : undefined);
    if (wrapper === undefined || (nodeDocId.get(id) ?? 0) !== 0) return;
    const key = imageRequestKey(node, session.dom);
    const lazy = !isSvgImageElement(node) && node.attrs?.get("loading")?.trim().toLowerCase() === "lazy";
    if (!lazy) {
      restoreCachedImage(node);
      const available = imageState(id);
      if (available?.requestKey === key && available.partial !== true) return;
      const pending = imageRequests.get(id);
      if (pending?.requestKey === key && !pending.signal.aborted) return;
    }
    const previous = imageUpdates.get(id);
    if (previous?.key === key && previous.lazy === lazy) return;
    const update = { wrapper, key, lazy };
    imageUpdates.set(id, update);
    enqueueMicrotask(() => {
      if (imageUpdates.get(id) !== update) return;
      const current = session.dom.nodes.get(id);
      const finish = (): void => {
        if (imageUpdates.get(id) === update) imageUpdates.delete(id);
      };
      if (current === undefined || (nodeDocId.get(id) ?? 0) !== 0 || imageRequestKey(current, session.dom) !== key || lazy) {
        finish();
        return;
      }
      const selected = selectImageSources(current, {
        viewportWidth: geometryViewport().width, dpr: session.mediaEnvironment?.resolutionDppx ?? 1,
      }, session.dom)[0];
      if (selected === undefined) {
        finish();
        if (current.attrs?.has("src") || current.attrs?.has("srcset") || isSvgImageElement(current) && svgImageHref(current) !== undefined) publishImageResult(id, { src: "", requestKey: key });
        else settleImageDecodes(id);
        return;
      }
      if (imageState(id)?.requestKey === key && imageState(id)?.partial !== true) {
        finish();
        return;
      }
      const src = resolveUrl(selected.src, session.baseUrl) ?? selected.src;
      void (async () => {
        let image: DecodedImage | undefined;
        let originClean = false;
        try {
          const gate = session.csp?.gateSubresourceUrl(src);
          const url = gate?.url ?? src;
          if (!gate?.blocked && session.csp?.check("img", url).allowed !== false) {
            const inline = decodeDataUrl(url);
            const cached = inline === undefined ? options.readCachedImage?.(url, current) : { bytes: inline, originClean: true };
            const response = cached ?? await options.fetchElementImage?.(url, current, key);
            if (response === null) return;
            if (response !== undefined) {
              image = withImageDensity(cachedDecodedImage(response.bytes) ?? await warmDecodeImageBytes(response.bytes), selected.density);
              originClean = response.originClean;
            }
          }
          if (imageUpdates.get(id) === update) publishImageResult(id, { src, requestKey: key }, image, originClean);
        } catch {
          if (imageUpdates.get(id) === update) publishImageResult(id, { src, requestKey: key });
        } finally {
          finish();
        }
      })();
    });
  };
  const retainDetachedImage = (id: NodeId): void => {
    if (!isResourceImageElement(session.dom.nodes.get(id)) || session.isDocumentAttached(id)) return;
    const wrapper = wrapperCache.get(id);
    if (wrapper === undefined) return;
    const current = session.imageState(id);
    if (current !== undefined && detachedImageState(id) === undefined) {
      detachedImages.set(wrapper, { ...current, image: current.bitmap?.deref(), originClean: current.originClean === true });
    }
    const request = imageRequests.get(id);
    if (request === undefined || request.signal.aborted || observingDetached.has(request)) return;
    observingDetached.add(request);
    void request.decode().then((loaded) => {
      if (imageRequests.get(id) !== request || request.signal.aborted || session.isDocumentAttached(id)) return;
      publishImageResult(id, loaded ?? request, loaded?.image, loaded?.originClean);
    }, () => undefined).finally(() => observingDetached.delete(request));
  };
  const observeImageRequest = (id: NodeId, request: DeferredImageRequest): void => {
    const current = imageRequests.get(id);
    if (current?.bytes !== request.bytes || current.requestKey !== request.requestKey) {
      imageRequests.set(id, request);
      void request.bytes.then(() => {
        if (request.signal.aborted && imageRequests.get(id) === request) imageRequests.delete(id);
      }, () => {
        if (imageRequests.get(id) === request) imageRequests.delete(id);
      });
      void request.intrinsicSize?.then(size => {
        const node = session.dom.nodes.get(id);
        if (size === undefined || node === undefined || request.signal.aborted || imageRequests.get(id) !== request ||
            imageRequestKey(node, session.dom) !== request.requestKey || !session.isDocumentAttached(id)) return;
        const previous = session.presentedImage(id);
        if (previous?.intrinsicSize !== undefined && previous.partial !== true) return;
        if (!HostURL.canParse(request.src, session.baseUrl)) return;
        const state = { src: new HostURL(request.src, session.baseUrl).href, requestKey: request.requestKey,
          width: size.width, height: size.height, intrinsicSize: size, partial: true as const };
        session.recordImageState(id, state);
        request.signal.addEventListener("abort", () => {
          if (session.imageState(id) === state) session.recordImageState(id, undefined);
        }, { once: true });
      });
    }
    retainDetachedImage(id);
  };
  const hasPendingEagerImages = (): boolean => {
    for (const [id, request] of imageRequests) {
      const node = session.dom.nodes.get(id);
      if (node === undefined || request.signal.aborted || node.attrs?.get("loading")?.trim().toLowerCase() === "lazy") continue;
      if (imageRequestKey(node, session.dom) === request.requestKey) return true;
    }
    for (const [id, update] of imageUpdates) {
      const node = session.dom.nodes.get(id);
      if (node !== undefined && !update.lazy && imageRequestKey(node, session.dom) === update.key) return true;
    }
    for (const id of pendingImageEvents.keys()) {
      if (session.dom.nodes.get(id)?.attrs?.get("loading")?.trim().toLowerCase() !== "lazy") return true;
    }
    return false;
  };
  const makeElementCached = (id: NodeId): object => {
    const cached = wrapperCache.get(id);
    if (cached !== undefined) return cached;
    const node = session.dom.nodes.get(id);
    if (node?.kind === "text" || node?.kind === "comment") {
      const prototype = (node.kind === "text"
        ? (node.cdataSection === true ? CDATASectionCtor.prototype : TextCtor.prototype)
        : (node.processingInstructionTarget === undefined ? CommentCtor.prototype : ProcessingInstructionCtor.prototype)) as object;
      const wrapper = Object.create(prototype) as object;
      idOf.set(wrapper, id);
      wrapperCache.set(id, wrapper);
      nodeCloneSources.set(wrapper, { source: localCloneSource, id });
      return wrapper;
    }
    const tag = node?.kind === "element" ? (node.tag ?? "") : "";
    const namespace = session.elementNamespace(id);
    const prototype: unknown = namespace === HTML_NAMESPACE ? interfaceCtorForTag(tag) ?? HTMLElementCtor.prototype : ElementCtor.prototype;
    if (namespace === HTML_NAMESPACE && plainHtmlTags.has(tag)) {
      const element = Object.create(prototype as object) as object;
      idOf.set(element, id);
      wrapperCache.set(id, element);
      nodeCloneSources.set(element, { source: localCloneSource, id });
      if (ceRegistry.size) ceUpgradeIfDefined(id);
      return element;
    }
    const w = makeElement(id, tag, prototype as object);
    if (tag === "img" || tag === "source") {
      const fields = tag === "img" ? [["srcset", "srcset"], ["sizes", "sizes"], ["loading", "loading"], ["fetchPriority", "fetchpriority"]] as const
        : [["srcset", "srcset"], ["sizes", "sizes"], ["media", "media"], ["type", "type"]] as const;
      for (const [property, attribute] of fields) {
        Object.defineProperty(w, property, {
          configurable: true,
          enumerable: true,
          get: () => session.dom.nodes.get(id)?.attrs?.get(attribute) ?? "",
          set: (value: unknown) => reflectStr.set(id, attribute, value),
        });
      }
    }
    if (tag === "img") {
      const imagePosition = (axis: "x" | "y"): number => {
        const tree = layoutForNode(id);
        return tree === null ? 0 : Math.round(firstBorder(tree, id)[axis]);
      };
      Object.defineProperties(w, {
        x: { configurable: true, get: () => imagePosition("x") },
        y: { configurable: true, get: () => imagePosition("y") },
        currentSrc: { configurable: true, get: () => imageState(id)?.src ?? "" },
        naturalWidth: { configurable: true, get: () => Math.trunc(imageState(id)?.width ?? 0) },
        naturalHeight: { configurable: true, get: () => Math.trunc(imageState(id)?.height ?? 0) },
        complete: { configurable: true, get: () => {
          const img = session.dom.nodes.get(id);
          const state = imageState(id);
          return (state !== undefined && state.partial !== true) || img === undefined || imageSourceCandidates(img, false, session.dom).length === 0;
        } },
      });
    }
    if (["img", "script", "link"].includes(tag) || (tag === "audio" || tag === "video") && options.media === undefined) {
      Object.defineProperty(w, "crossOrigin", {
        configurable: true,
        enumerable: true,
        get: () => {
          const value = session.dom.nodes.get(id)?.attrs?.get("crossorigin");
          return value === undefined ? null : value.toLowerCase() === "use-credentials" ? "use-credentials" : "anonymous";
        },
        set: (value: unknown) => withCeReactions(() => {
          if (value == null) session.removeAttribute(id, "crossorigin");
          else session.setAttribute(id, "crossorigin", coerceGuestString(value));
          mutations += 1;
        }),
      });
    }
    if (tag === "select" || tag === "datalist") {
      const collection = controlCollection(() => optionIdsOf(id));
      const select = w as { selectedIndex: unknown; add(element?: unknown, before?: unknown): void; remove(index?: unknown): void };
      if (tag === "select") Object.defineProperties(collection, {
        selectedIndex: {
          configurable: true, enumerable: true,
          get: () => select.selectedIndex,
          set: (value: unknown) => { select.selectedIndex = value; },
        },
        add: { configurable: true, writable: true, value: (element: unknown, before?: unknown) => select.add(element, before) },
        remove: { configurable: true, writable: true, value: (index: unknown) => select.remove(Number(index) | 0) },
      });
      Object.defineProperty(w, "options", {
        configurable: true,
        enumerable: true,
        get: () => collection,
      });
    }
    if (tag === "body" || tag === "frameset") {
      for (const name of bodyWindowHandlerNames) Object.defineProperty(w, name, {
        configurable: true,
        enumerable: true,
        get: () => windowHandlerElement(id) ? getBodyWindowHandler(name) : null,
        set: (handler: unknown) => {
          if (windowHandlerElement(id)) setBodyWindowHandler(name, handler);
        },
      });
    }
    if (node?.kind === "doctype") {
      Object.setPrototypeOf(w, DocumentTypeCtor.prototype as object);
    } else if (tag === "#shadow-root") {
      Object.setPrototypeOf(w, ShadowRootCtor.prototype as object);
    } else if (tag === "#document-fragment") {
      Object.setPrototypeOf(w, DocumentFragmentCtor.prototype as object);
    } else if (namespace === SVG_NAMESPACE) {
      const embedded = isSvgForeignObject(node);
      const graphics = ["svg", "g", "path", "rect", "circle", "ellipse", "line", "polyline", "polygon", "use", "image", "text", "tspan", "textPath", "foreignObject", "a", "switch"].includes(tag);
      Object.setPrototypeOf(w, (embedded ? SVGForeignObjectElementCtor : tag === "image" ? SVGImageElementCtor : geometryTags.has(tag) ? SVGGeometryElementCtor : graphics ? SVGGraphicsElementCtor : SVGElementCtor).prototype as object);
      if (tag === "image") Reflect.deleteProperty(w, "href");
      const lengths = tag === "line" ? ["x1", "y1", "x2", "y2"] : svgGeometryProperties(tag);
      if (lengths.length > 0) {
        for (const attribute of lengths) {
          const animated = reflectedSvgLength(id, attribute);
          Reflect.deleteProperty(w, attribute);
          Object.defineProperty(w, attribute, { configurable: true, enumerable: true, get: () => animated });
        }
      }
    }
    // URL decomposition accessors live on the element itself so they win over
    // any same-named prototype member (installed AFTER the prototype is set —
    // defineProperties with own accessors).
    if (tag === "a" || tag === "area") {
      Object.defineProperties(w, urlDecompositionDescriptors(id, session));
    }
    if (tag === "base") {
      Object.defineProperty(w, "href", {
        configurable: true,
        enumerable: true,
        get: () => {
          const value = session.dom.nodes.get(id)?.attrs?.get("href");
          if (value === undefined) return "";
          const fallback = session.fallbackBaseUrl;
          return HostURL.canParse(value, fallback) ? new HostURL(value, fallback).href : value;
        },
        set: (value: unknown) => reflectStr.set(id, "href", value),
      });
    }
    if (tag === "iframe") {
      const sandbox = tokenListFor(id, "sandbox", [
        "allow-downloads", "allow-forms", "allow-modals", "allow-popups", "allow-popups-to-escape-sandbox",
        "allow-same-origin", "allow-scripts", "allow-top-navigation", "allow-top-navigation-by-user-activation",
      ]);
      Object.defineProperty(w, "sandbox", {
        configurable: true,
        enumerable: true,
        get: () => sandbox,
        set: (value: unknown) => reflectStr.set(id, "sandbox", value),
      });
    }
    if (tag === "script") {
      for (const [property, attribute] of [["noModule", "nomodule"], ["defer", "defer"]] as const) {
        Object.defineProperty(w, property, {
          configurable: true, enumerable: true,
          get: () => reflectBool.get(id, attribute),
          set: (value: unknown) => reflectBool.set(id, attribute, value),
        });
      }
    }
    if (tag === "meta" || tag === "script") {
      const attributes = tag === "meta" ? [["content", "content"], ["httpEquiv", "http-equiv"]] as const
        : [["nonce", "nonce"], ["integrity", "integrity"], ["referrerPolicy", "referrerpolicy"], ["fetchPriority", "fetchpriority"]] as const;
      for (const [property, attribute] of attributes) {
        Object.defineProperty(w, property, {
          configurable: true,
          enumerable: true,
          get: () => session.dom.nodes.get(id)?.attrs?.get(attribute) ?? "",
          set: (value: unknown) => reflectStr.set(id, attribute, value),
        });
      }
    }
    if (tag === "link") {
      for (const [property, attribute] of [
        ["rel", "rel"], ["type", "type"], ["media", "media"],
        ["referrerPolicy", "referrerpolicy"], ["integrity", "integrity"],
        ["as", "as"], ["imageSrcset", "imagesrcset"], ["imageSizes", "imagesizes"], ["fetchPriority", "fetchpriority"],
      ] as const) {
        Object.defineProperty(w, property, {
          configurable: true,
          enumerable: true,
          get: () => session.dom.nodes.get(id)?.attrs?.get(attribute) ?? "",
          set: (value: unknown) => reflectStr.set(id, attribute, value),
        });
      }
      Object.defineProperties(w, {
        relList: { configurable: true, enumerable: true, value: tokenListFor(id, "rel", ["stylesheet", "alternate", "preload"]) },
        href: {
          configurable: true,
          enumerable: true,
          get: () => {
            const value = session.dom.nodes.get(id)?.attrs?.get("href");
            if (value === undefined) return "";
            return HostURL.canParse(value, session.baseUrl) ? new HostURL(value, session.baseUrl).href : value;
          },
          set: (value: unknown) => reflectStr.set(id, "href", value),
        },
      });
    }
    // RFC 0035: the HTMLMediaElement/HTMLVideoElement surface — state lives
    // in the shared MediaEngine (scriptless pages still load/probe/frame it).
    if ((tag === "video" || tag === "audio") && options.media !== undefined) {
      Object.defineProperties(w, mediaDescriptors(options.media, id));
      const controls = tokenListFor(id, "controlslist", ["nodownload", "nofullscreen", "noremoteplayback"]);
      Object.defineProperty(w, "controlsList", { enumerable: true, configurable: true,
        get: () => controls, set: (value: unknown) => reflectStr.set(id, "controlslist", value) });
    }
    if (tag === "track" && options.media !== undefined) {
      Object.defineProperties(w, options.media.textTracks.descriptors(id, (name, value) => {
        if (value === null) session.removeAttribute(id, name);
        else session.setAttribute(id, name, value);
        mutations += 1;
      }));
    }
    if (tag === "style" || tag === "link") {
      Object.defineProperty(w, "sheet", {
        get: () => sheetForElement(id, tag),
        enumerable: true,
        configurable: true,
      });
    }
    if (tag === "#shadow-root") {
      // ShadowRoot surface: host, mode, and a getElementById scoped to the
      // shadow tree (document.getElementById must never reach inside — the
      // shadow root is not in `children`, so document walks never see it).
      Object.defineProperties(w, {
        host: {
          get: () => {
            const p = session.dom.nodes.get(id)?.parent;
            return p === null || p === undefined ? null : makeElementCached(p);
          },
          enumerable: true,
        },
        mode: {
          get: () => session.dom.nodes.get(id)?.attrs?.get("mode") ?? "open",
          enumerable: true,
        },
        adoptedStyleSheets: {
          get: () => adoptedList(id).view,
          set: (value: unknown) => adoptSheets(id, value),
          enumerable: true,
        },
        styleSheets: {
          get: () => styleSheetsUnder(id),
          enumerable: true,
        },
        getElementById: {
          value: (idAttr: unknown) => {
            const want = coerceGuestString(idAttr);
            const found = elementIdsByAttrValue(id, "id", want)[0];
            return found === undefined ? null : makeElementCached(found);
          },
        },
      });
    }
    wrapperCache.set(id, w);
    nodeCloneSources.set(w, { source: localCloneSource, id });
    // Custom Elements: a defined tag/`is=` upgrades on first wrapper creation —
    // the ctor runs with the wrapper as `this` (HTMLElement.super() yields it).
    ceUpgradeIfDefined(id);
    return w;
  };

  /** The first/last element child of `id`, ignoring text and comment nodes. */
  const edgeElementChild = (id: NodeId, dir: 1 | -1): object | null => {
    const kids = session.dom.nodes.get(id)?.children ?? [];
    let i = dir === 1 ? 0 : kids.length - 1;
    while (i >= 0 && i < kids.length) {
      const child = kids[i];
      if (child !== undefined && session.dom.nodes.get(child)?.kind === "element") return makeElementCached(child);
      i += dir;
    }
    return null;
  };

  /** The nearest element sibling of `id` in direction `dir` (+1 next, −1 prev). */
  const siblingElement = (id: NodeId, dir: 1 | -1): object | null => {
    const parent = session.dom.nodes.get(id)?.parent ?? null;
    if (parent === null) return null;
    const kids = session.dom.nodes.get(parent)?.children ?? [];
    let i = kids.indexOf(id) + dir;
    while (i >= 0 && i < kids.length) {
      const sib = kids[i];
      if (sib !== undefined && session.dom.nodes.get(sib)?.kind === "element") return makeElementCached(sib);
      i += dir;
    }
    return null;
  };

  const siblingNode = (id: NodeId, dir: 1 | -1): object | null => {
    const parent = session.dom.nodes.get(id)?.parent ?? null;
    if (parent === null) return null;
    const kids = session.dom.nodes.get(parent)?.children ?? [];
    const i = kids.indexOf(id) + dir;
    if (i < 0 || i >= kids.length) return null;
    const sib = kids[i];
    return sib === undefined ? null : makeElementCached(sib);
  };

  const escapeHtmlText = (value: string): string =>
    value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const escapeHtmlAttr = (value: string): string =>
    escapeHtmlText(value).replace(/"/g, "&quot;");
  const VOID_HTML = new Set([
    "area","base","br","col","embed","hr","img","input","link","meta","param","source","track","wbr",
  ]);
  const serializeNodeHtml = (id: NodeId): string => {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return "";
    if (node.kind === "text") {
      if (node.cdataSection === true && (ownerDocumentOf(id) as { contentType?: string } | null)?.contentType !== "text/html") {
        return "<![CDATA[" + (node.text ?? "") + "]]>";
      }
      return escapeHtmlText(node.text ?? "");
    }
    if (node.kind === "comment") {
      return node.processingInstructionTarget === undefined ? `<!--${node.text ?? ""}-->`
        : `<?${node.processingInstructionTarget} ${node.text ?? ""}?>`;
    }
    if (node.kind === "document") return serializeChildrenHtml(id);
    if (node.kind === "doctype") return serializeDocumentType(node.documentType);
    const tag = node.tag ?? "";
    let attrs = "";
    for (const [name, value] of session.attributeEntries(id)) {
      attrs += ` ${name}="${escapeHtmlAttr(value)}"`;
    }
    if (VOID_HTML.has(tag)) return `<${tag}${attrs}>`;
    return `<${tag}${attrs}>${serializeChildrenHtml(node.templateContent ?? id)}</${tag}>`;
  };

  const serializeChildrenHtml = (id: NodeId): string => {
    const kids = session.dom.nodes.get(id)?.children ?? [];
    let out = "";
    for (const child of kids) out += serializeNodeHtml(child);
    return out;
  };

  const importParsedNode = (source: DomNode, sourceTree: DomTree, owner?: number, inertScripts = owner !== undefined): NodeId | null => {
    if (source.kind === "document") return null;
    let id: NodeId;
    if (source.kind === "element") {
      const namespace = source.namespaceURI === undefined ? HTML_NAMESPACE : source.namespaceURI;
      id = session.createElement(source.tag ?? "", source.attrs?.get("is"), namespace);
      if (source.prefix !== undefined) elementPrefixes.set(id, source.prefix);
      for (const [name, value] of source.attrs ?? []) {
        session.setNamespacedAttribute(id, source.attributeNames?.get(name) ?? parsedAttributeName(namespace, name), value);
      }
    } else if (source.documentType !== undefined) {
      id = session.createDocumentType(source.documentType);
    } else if (source.kind === "text") {
      id = session.createTextNode(source.text ?? "", source.cdataSection);
    } else {
      id = session.createComment(source.text ?? "", source.processingInstructionTarget);
    }
    if (owner !== undefined) nodeDocId.set(id, owner);
    if (inertScripts && source.tag === "script") inertParsedScripts.add(id);
    const shadow = source.shadow === undefined ? undefined : sourceTree.nodes.get(source.shadow);
    if (shadow !== undefined) {
      const root = session.attachShadow(id, shadow.attrs?.get("mode") === "closed" ? "closed" : "open",
        shadow.attrs?.get("slotAssignment") === "manual" ? "manual" : "named");
      if (root !== null) {
        if (owner !== undefined) nodeDocId.set(root, owner);
        for (const [name, value] of shadow.attrs ?? []) session.setAttribute(root, name, value);
        for (const childId of shadow.children) {
          const child = sourceTree.nodes.get(childId);
          if (child === undefined) continue;
          const imported = importParsedNode(child, sourceTree, owner, inertScripts);
          if (imported !== null) session.appendChild(root, imported);
        }
      }
    }
    const content = session.dom.nodes.get(id)?.templateContent ?? id;
    for (const childId of source.children) {
      const child = sourceTree.nodes.get(childId);
      if (child === undefined) continue;
      const imported = importParsedNode(child, sourceTree, owner, inertScripts);
      if (imported !== null) session.appendChild(content, imported);
    }
    return id;
  };

  const fragmentContentRoots = (tree: ReturnType<typeof parseHtml>): NodeId[] => {
    const out: NodeId[] = [];
    const isOutline = (n: ReturnType<typeof tree.nodes.get>) =>
      n !== undefined && n.kind === "element" &&
      (n.tag === "html" || n.tag === "head" || n.tag === "body");
    const visit = (id: NodeId): void => {
      const n = tree.nodes.get(id);
      if (n === undefined) return;
      if (isOutline(n)) {
        for (const c of n.children) visit(c);
        return;
      }
      out.push(id);
    };
    for (const c of tree.nodes.get(tree.root)?.children ?? []) visit(c);
    return out;
  };

  const fragmentContextFor = (id: NodeId | null): DomNode | undefined => {
    if (id === null) return undefined;
    const node = session.dom.nodes.get(id);
    if (node?.tag === "#shadow-root" && node.parent !== null) return session.dom.nodes.get(node.parent);
    return node?.kind === "element" ? node : undefined;
  };

  const importHtmlFragment = (html: string, owner?: number, context?: DomNode): NodeId[] => {
    if (html === "") return [];
    // Fragment parsing leaves declarative shadow roots off (HTML: the flag
    // defaults to false for innerHTML). A `<template shadowrootmode>` stays
    // a template instead of disappearing into an unimported shadow root.
    const tree = parseHtmlText(html, {
      fragment: true, ...(context === undefined ? {} : { fragmentContext: context }),
    });
    const nodes: NodeId[] = [];
    for (const contentId of fragmentContentRoots(tree)) {
      const child = tree.nodes.get(contentId);
      if (child === undefined) continue;
      const imported = importParsedNode(child, tree, owner);
      if (imported !== null) nodes.push(imported);
    }
    return nodes;
  };

  const replaceInnerHtml = (id: NodeId, html: string, context = id): void => {
    const node = session.dom.nodes.get(id);
    if (node === undefined || node.kind === "text" || node.kind === "comment") return;
    session.editChildList(id, node.children, importHtmlFragment(html, nodeDocId.get(id), fragmentContextFor(context)), null);
  };

  function setHtmlUnsafe(id: NodeId, source: unknown, options: unknown, sink: string): void {
    if (typeof source === "symbol") throw new RealmTypeError("Cannot convert a Symbol value to a string");
    const html = source === null ? "null" : source === undefined ? "undefined" : coerceGuestString(source);
    if (options != null && typeof options !== "object" && typeof options !== "function") {
      throw new RealmTypeError("Expected HTML insertion options");
    }
    const settings = options as { sanitizer?: unknown; runScripts?: unknown } | null | undefined;
    if (session.csp?.allowsUntrustedScriptSink(sink, html) === false) throw new RealmTypeError("This document requires TrustedHTML");
    if (settings?.sanitizer !== undefined || Boolean(settings?.runScripts)) {
      throw new RealmTypeError("These HTML insertion options are unsupported");
    }
    const node = session.dom.nodes.get(id);
    if (node === undefined) return;
    const context = fragmentContextFor(id);
    const owner = nodeDocId.get(id);
    const tree = parseHtmlText(html, {
      fragment: true,
      allowDeclarativeShadowRoots: true,
      ...(context === undefined ? {} : { fragmentContext: context }),
    });
    withCeReactions(() => {
      const target = node.tag === "template"
        ? idFromWrapper((makeElementCached(id) as { readonly content: object }).content) ?? id : id;
      const children: NodeId[] = [];
      for (const incoming of fragmentContentRoots(tree)) {
        const child = tree.nodes.get(incoming);
        if (child === undefined) continue;
        const imported = importParsedNode(child, tree, owner, true);
        if (imported !== null) children.push(imported);
      }
      session.editChildList(target, session.dom.nodes.get(target)?.children ?? [], children, null);
      mutations += 1;
    });
  }

  const replaceOuterHtml = (id: NodeId, html: string): void => {
    const parent = session.dom.nodes.get(id)?.parent ?? null;
    if (parent === null) return;
    const kids = session.dom.nodes.get(parent)?.children ?? [];
    const index = kids.indexOf(id);
    const ref = index >= 0 && index + 1 < kids.length ? (kids[index + 1] ?? null) : null;
    session.editChildList(parent, [id], importHtmlFragment(html, nodeDocId.get(parent), fragmentContextFor(parent)), ref);
  };


  const wrap = (id: NodeId | null): object | null => (id === null ? null : makeElementCached(id));

  function documentTypeOf(root: NodeId): object | null {
    const id = session.dom.nodes.get(root)?.children.find((child) => session.dom.nodes.get(child)?.kind === "doctype");
    return wrap(id ?? null);
  }

  function constructedNode(id: NodeId, owner: number): object {
    if (owner !== 0) nodeDocId.set(id, owner);
    mutations += 1;
    return makeElementCached(id);
  }

  function documentNodeFactories(owner: number, contentType: string) {
    return {
      createDocumentFragment(): object { return constructedNode(session.createElement("#document-fragment"), owner); },
      createTextNode(text: unknown): object { return constructedNode(session.createTextNode(String(text)), owner); },
      createCDATASection(data: unknown): object {
        if (arguments.length === 0) throw new RealmTypeError("createCDATASection requires data");
        if (typeof data === "symbol") throw new RealmTypeError("Cannot convert a Symbol value to a string");
        const text = data === null ? "null" : data === undefined ? "undefined" : coerceGuestString(data);
        if (contentType === "text/html") throw new DOMException("CDATA requires an XML document", "NotSupportedError");
        if (text.includes("]]>")) throw new DOMException("Invalid CDATA section data", "InvalidCharacterError");
        return constructedNode(session.createTextNode(text, true), owner);
      },
      createComment(text: unknown): object { return constructedNode(session.createComment(String(text)), owner); },
      createProcessingInstruction(target: unknown, data: unknown): object {
        const name = String(target);
        const value = String(data);
        if (!/^[:_\p{L}][\p{L}\p{N}\p{M}_.:\-\u00b7\u203f\u2040]*$/u.test(name) || value.includes("?>")) {
          throw new DOMException("Invalid processing instruction", "InvalidCharacterError");
        }
        return constructedNode(session.createComment(value, name), owner);
      },
    };
  }

  function documentImplementation(owner: number) {
    return {
      createHTMLDocument(title?: unknown): object { return createHTMLDocument(title); },
      createDocument(namespace: unknown, name: unknown, doctype?: unknown): object { return createXMLDocument(namespace, name, doctype); },
      createDocumentType(qualifiedName: unknown, publicId: unknown, systemId: unknown): object {
        if (arguments.length < 3) throw new RealmTypeError("createDocumentType requires a name and two identifiers");
        const name = coerceGuestString(qualifiedName);
        if (!/^[:_\p{L}][\p{L}\p{N}\p{M}_.:\-\u00b7\u203f\u2040]*$/u.test(name)) {
          throw new DOMException("Invalid document type name", "InvalidCharacterError");
        }
        return constructedNode(session.createDocumentType({ name, publicId: String(publicId), systemId: String(systemId) }), owner);
      },
    };
  }

  // ---- DOM events: capture → target → bubble propagation ------------------

  type GuestFn = (...args: unknown[]) => unknown;
  interface GuestEvent {
    type: string;
    bubbles: boolean;
    cancelable: boolean;
    target: object | null;
    currentTarget: object | null;
    eventPhase: number;
    defaultPrevented: boolean;
    __stop: boolean;
    __stopImmediate: boolean;
    preventDefault(): void;
    stopPropagation(): void;
    stopImmediatePropagation(): void;
  }

  /**
   * An engine-created event. RFC 0020: platform events are real guest event
   * class instances (typed by name via {@link classForEventType}) marked
   * trusted — `e instanceof MouseEvent` and `e.isTrusted` hold inside
   * listeners, while guest `new Event(...)` yields the same class untrusted.
   */
  function makeEvent(type: string, opts?: { bubbles?: boolean; cancelable?: boolean; composed?: boolean }): GuestEvent {
    return platformEvent(type, { ...opts });
  }

  /**
   * The DOM ancestor path of `id` (node → root, inclusive). Stops at a
   * `"#shadow-root"` — its DOM parent is null (the host is only its
   * SHADOW-INCLUDING parent). Event dispatch uses {@link shadowPath} instead.
   */
  function ancestorPath(id: NodeId): NodeId[] {
    const path: NodeId[] = [];
    let cur: NodeId | null = id;
    while (cur !== null) {
      path.push(cur);
      const n = session.dom.nodes.get(cur);
      cur = n === undefined || n.tag === "#shadow-root" ? null : (n.parent ?? null);
    }
    return path;
  }

  // The dispatch machinery drives BOTH internal plain-object events
  // ({@link makeEvent}) and real guest `Event` instances whose target /
  // currentTarget / eventPhase are readonly accessors — mutate and read
  // dispatch state through the internal hooks when they exist.
  type DispatchableEvent = GuestEvent & {
    _setTarget?: (v: object | null) => void;
    _setCurrentTarget?: (v: object | null) => void;
    _setPhase?: (p: number) => void;
    _setComposedPath?: (path: object[]) => void;
    _propagationStopped?: () => boolean;
    _immediatePropagationStopped?: () => boolean;
    _resetDispatchState?: () => void;
  };

  function setEventTarget(evt: GuestEvent, value: object | null): void {
    const impl = evt as DispatchableEvent;
    if (typeof impl._setTarget === "function") impl._setTarget(value);
    else evt.target = value;
  }

  function setEventCurrentTarget(evt: GuestEvent, value: object | null): void {
    const impl = evt as DispatchableEvent;
    if (typeof impl._setCurrentTarget === "function") impl._setCurrentTarget(value);
    else evt.currentTarget = value;
  }

  function setEventPhase(evt: GuestEvent, phase: number): void {
    const impl = evt as DispatchableEvent;
    if (typeof impl._setPhase === "function") impl._setPhase(phase);
    else evt.eventPhase = phase;
  }

  function propagationStopped(evt: GuestEvent): boolean {
    const impl = evt as DispatchableEvent;
    if (typeof impl._propagationStopped === "function") return impl._propagationStopped();
    return evt.__stop === true;
  }

  function immediatePropagationStopped(evt: GuestEvent): boolean {
    const impl = evt as DispatchableEvent;
    if (typeof impl._immediatePropagationStopped === "function") return impl._immediatePropagationStopped();
    return evt.__stopImmediate === true;
  }

  function invokePropertyHandler(node: NodeId, evt: GuestEvent): void {
    if (propagationStopped(evt) || ((evt.type === "load" || evt.type === "storage") && windowHandlerElement(node))) return;
    const host = makeElementCached(node) as Record<string, unknown>;
    const handler = host[`on${evt.type}`];
    if (typeof handler !== "function") return;
    setEventCurrentTarget(evt, host);
    const result = runInDocument(documentExecuting() ?? options.documentExecution,
      () => (handler as (this: unknown, event: GuestEvent) => unknown).call(host, evt));
    if (result === false) evt.preventDefault();
  }

  function iframeCssPx(style: string, name: string): number | undefined {
    const match = new RegExp(`(?:^|;)\\s*${name}\\s*:\\s*(-?\\d+(?:\\.\\d+)?)px`, "i").exec(style);
    if (match === null) return undefined;
    const value = Number(match[1]);
    return Number.isFinite(value) ? value : undefined;
  }

  function iframeViewport(nodeId: NodeId): { width: number; height: number } {
    const node = session.dom.nodes.get(nodeId);
    const style = node?.attrs?.get("style") ?? "";
    const widthAttr = Number(node?.attrs?.get("width"));
    const heightAttr = Number(node?.attrs?.get("height"));
    return {
      width: iframeCssPx(style, "width") ?? (Number.isFinite(widthAttr) && widthAttr > 0 ? widthAttr : 300),
      height: iframeCssPx(style, "height") ?? (Number.isFinite(heightAttr) && heightAttr > 0 ? heightAttr : 150),
    };
  }

  function iframeMedia(nodeId: NodeId): MediaEnvironment {
    const box = iframeViewport(nodeId);
    return { type: "screen", widthPx: box.width, heightPx: box.height };
  }

  /** `srcdoc` iframe: a child session whose `@media` viewport is this element's size. */
  function navigateSrcdoc(nodeId: NodeId): void {
    const node = session.dom.nodes.get(nodeId);
    if (node?.tag !== "iframe" || frameLookup !== null) return;
    if (!isConnectedToDocument(session.dom, nodeId)) return;
    const srcdoc = node.attrs?.get("srcdoc");
    if (srcdoc === undefined) return;
    const childSession = new FineSession(srcdoc, session.url);
    childSession.setMedia(iframeMedia(nodeId));
    const child = buildDocumentApi(childSession, { scheduleFrame, focusGroup,
      ...(options.scheduleGeometryFrame === undefined ? {} : { scheduleGeometryFrame: options.scheduleGeometryFrame }) });
    iframeFocusTokens.set(nodeId, child.focusToken);
    const frameWindow = {
      document: child.document,
      getComputedStyle: child.globals["getComputedStyle"] as (el: unknown) => object,
      get innerWidth(): number {
        return iframeViewport(nodeId).width;
      },
      get innerHeight(): number {
        return iframeViewport(nodeId).height;
      },
      matchMedia: createMatchMedia(() => iframeMedia(nodeId)),
      addEventListener(): void {},
      removeEventListener(): void {},
    };
    srcdocFrames.set(nodeId, { session: childSession, window: frameWindow });
    blankFrames.delete(nodeId);
    dispatch(nodeId, makeEvent("load"));
  }

  function refreshIframeViewport(nodeId: NodeId): void {
    srcdocFrames.get(nodeId)?.session.setMedia(iframeMedia(nodeId));
    blankFrames.get(nodeId)?.viewportChanged();
  }

  /** about:blank iframe: a child window whose media viewport is this element's size. */
  function connectBlankIframes(nodeId: NodeId): void {
    const node = session.dom.nodes.get(nodeId);
    if (node === undefined) return;
    if (node.kind === "element" && node.tag === "iframe" && frameLookup === null) {
      const srcdoc = node.attrs?.get("srcdoc");
      const src = node.attrs?.get("src");
      if (srcdoc !== undefined) {
        navigateSrcdoc(nodeId);
      } else if (!blankFrames.has(nodeId) && !srcdocFrames.has(nodeId) && (src === undefined || src === "" || src === "about:blank")) {
        blankFrames.set(nodeId, createBlankFrame({
          viewport: () => iframeViewport(nodeId),
          scheduleFrame,
        }));
        dispatch(nodeId, makeEvent("load"));
      }
    }
    for (const child of node.children) connectBlankIframes(child);
  }

  function inlineHandlerFor(body: string): GuestFn | null {
    if (compileInlineHandler === null) return null;
    // RFC 0027: inline event handlers are `script-src-attr` inline blocks —
    // a refused policy blocks BOTH the compile and the dispatch (the handler
    // simply does not exist for this event).
    const csp = session.csp;
    if (csp !== null && !csp.checkInline("script", { text: body }, "attr").allowed) return null;
    let handler = inlineHandlerCache.get(body);
    if (handler === undefined) {
      const compiled = compileInlineHandler(body);
      if (typeof compiled !== "function") return null;
      handler = compiled as GuestFn;
      inlineHandlerCache.set(body, handler);
    }
    return handler;
  }

  /** The nearest form ancestor of `id` (or null). */
  function ownerForm(id: NodeId): NodeId | null {
    const node = session.dom.nodes.get(id);
    return node === undefined ? null : ownerFormOf(session.dom, node);
  }

  function buttonType(node: DomNode): "button" | "reset" | "submit" {
    const type = node.attrs?.get("type")?.toLowerCase();
    return type === "button" || type === "reset" ? type : "submit";
  }

  const implicitSubmissionInputs = new Set([
    "text", "search", "tel", "url", "email", "password", "date", "month", "week",
    "time", "datetime-local", "number",
  ]);

  function blocksImplicitSubmission(node: DomNode | undefined): boolean {
    return node?.tag === "input" && implicitSubmissionInputs.has(inputType(node));
  }

  /** The labeled control (HTML §4.10.4): `label[for=id]` resolves by id;
   * otherwise the first labelable descendant in tree order. */
  function labeledControlOf(labelId: NodeId): NodeId | null {
    const forAttr = session.dom.nodes.get(labelId)?.attrs?.get("for");
    if (forAttr !== undefined) {
      const match = firstElementWithId(session.dom, domTreeRootOf(session.dom, labelId), forAttr);
      return match !== undefined && labelable(match) ? match.id : null;
    }
    const visit = (id: NodeId): NodeId | null => {
      for (const childId of session.dom.nodes.get(id)?.children ?? []) {
        const n = session.dom.nodes.get(childId);
        if (n?.kind === "element" && labelable(n)) {
          return childId;
        }
        const found = visit(childId);
        if (found !== null) return found;
      }
      return null;
    };
    return visit(labelId);
  }

  /** The labelable elements (HTML §4.10.4): the controls a label forwards to. */
  function labelable(n: DomNode): boolean {
    return (
      (n.tag === "input" && inputType(n) !== "hidden") ||
      n.tag === "button" ||
      n.tag === "select" ||
      n.tag === "textarea" ||
      n.tag === "meter" ||
      n.tag === "output" ||
      n.tag === "progress"
    );
  }

  /** Dropdown select-one (not multiple, display size 1) must not sit with zero selection. */
  function selectDropdown(id: NodeId): boolean {
    const node = session.dom.nodes.get(id);
    if (node?.tag !== "select" || node.attrs?.has("multiple") === true) return false;
    const raw = node.attrs?.get("size");
    if (raw === undefined) return true;
    const n = Number(raw);
    return !Number.isFinite(n) || Math.trunc(n) <= 1;
  }

  const initializedSelects = new Set<NodeId>();

  function removeElement(id: NodeId): void {
    const parent = session.dom.nodes.get(id)?.parent;
    if (parent === null || parent === undefined) return;
    session.removeChild(parent, id);
    mutations += 1;
  }

  function setOptionSelected(id: NodeId, selected: boolean, dirty = false): void {
    const state = nodeState.get(id);
    const option = session.dom.nodes.get(id);
    if (option === undefined) return;
    if (dirty && state?.selectedDirty !== true) {
      patchControl(id, { selected, selectedDirty: true });
    } else if (domSelected(session.dom, option) !== selected) {
      patchControl(id, { selected });
    }
  }

  function selectOnly(ids: readonly NodeId[], selected: NodeId | undefined, dirty: boolean): void {
    for (const id of ids) setOptionSelected(id, id === selected, dirty && id === selected);
  }

  function reconcileSelect(id: NodeId, preferred?: NodeId): void {
    const node = session.dom.nodes.get(id);
    if (node?.tag !== "select") return;
    initializedSelects.add(id);
    if (node.attrs?.has("multiple")) return;
    const options = selectOptions(session.dom, node);
    const selected = options.filter((option) => domSelected(session.dom, option));
    const keep = preferred !== undefined && selected.some((option) => option.id === preferred)
      ? preferred : selected.at(-1)?.id;
    for (const option of selected) {
      if (option.id !== keep) setOptionSelected(option.id, false);
    }
    if (keep === undefined && selectDropdown(id)) {
      const first = options.find((option) => !domDisabled(option, session.dom));
      if (first !== undefined) setOptionSelected(first.id, true);
    }
  }

  function userSelectOption(id: NodeId, optionId: NodeId): void {
    if (!selectDropdown(id) || controlDisabled(id)) return;
    const ids = optionIdsOf(id);
    const option = session.dom.nodes.get(optionId);
    if (option === undefined || !ids.includes(optionId) || domDisabled(option, session.dom) || domSelected(session.dom, option)) return;
    selectOnly(ids, optionId, true);
    markTouched(id);
    mutations += 1;
    dispatch(id, platformEvent("input", { bubbles: true, composed: true }));
    dispatch(id, platformEvent("change", { bubbles: true }));
  }

  function moveSelectSelection(id: NodeId, direction: number, boundary: boolean): void {
    if (!selectDropdown(id) || controlDisabled(id)) return;
    const node = session.dom.nodes.get(id)!;
    const options = selectOptions(session.dom, node);
    const current = boundary ? -1 : options.findIndex((option) => domSelected(session.dom, option));
    const start = current === -1 ? (direction > 0 ? 0 : options.length - 1) : current + direction;
    for (let index = start; index >= 0 && index < options.length; index += direction) {
      const option = options[index]!;
      if (domDisabled(option, session.dom)) continue;
      userSelectOption(id, option.id);
      break;
    }
  }

  function ownerSelect(id: NodeId): NodeId | null {
    const node = session.dom.nodes.get(id);
    let cur = node?.parent ?? null;
    let grouped = node?.tag === "optgroup";
    while (cur !== null) {
      const parent = session.dom.nodes.get(cur);
      const tag = parent?.tag;
      if (tag === "select") return cur;
      if (tag === "datalist" || tag === "option" || tag === "hr" || (tag === "optgroup" && grouped)) return null;
      grouped ||= tag === "optgroup";
      cur = parent?.parent ?? null;
    }
    return null;
  }

  function checkableInputType(id: NodeId): "checkbox" | "radio" | undefined {
    const node = session.dom.nodes.get(id);
    if (node?.tag !== "input") return undefined;
    const type = inputType(node);
    return type === "checkbox" || type === "radio" ? type : undefined;
  }

  function beginCheckableClick(id: NodeId): ((canceled: boolean) => void) | undefined {
    const type = checkableInputType(id);
    if (type === undefined) return undefined;
    const checked = controlChecked(id);
    const indeterminate = nodeState.get(id)?.indeterminate === true;
    const node = session.dom.nodes.get(id)!;
    const selectedRadios = type === "radio" && !checked ? radioGroupPeers(session.dom, node).filter(controlChecked) : [];
    const previousRadio = checked ? id : selectedRadios.at(-1);
    if (type === "checkbox") patchControl(id, { checked: !checked, indeterminate: false });
    else if (!checked) {
      patchControl(id, { checked: true });
      for (const peer of selectedRadios) patchControl(peer, { checked: false });
    }
    return (canceled) => {
      if (checkableInputType(id) !== type) return;
      if (canceled) {
        if (type === "checkbox") patchControl(id, { checked, indeterminate });
        else {
          const current = session.dom.nodes.get(id)!;
          if (previousRadio !== undefined && (previousRadio === id || radioGroupPeers(session.dom, current).includes(previousRadio))) {
            patchControl(previousRadio, { checked: true });
            radioGroupUncheck(previousRadio);
          } else patchControl(id, { checked: false });
        }
        return;
      }
      if (!session.isDocumentAttached(id) || type === "radio" && (checked || !controlChecked(id))) return;
      markTouched(id);
      const input = new Event("input", { bubbles: true, composed: true });
      input._setTrusted(true);
      dispatch(id, input as unknown as GuestEvent);
      dispatch(id, makeEvent("change", { bubbles: true }));
    };
  }

  /** Uncheck every other radio in `id`'s group (same name + form owner —
   * HTML §4.10.5.1.17 radio-button-group semantics). */
  function radioGroupUncheck(id: NodeId): void {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return;
    for (const peer of radioGroupPeers(session.dom, node)) {
      if (controlChecked(peer)) patchControl(peer, { checked: false });
    }
  }

  function activateFormControl(id: NodeId, type: string): void {
    const form = ownerForm(id);
    if (form === null) return;
    if (type === "submit") submitForm(form, id);
    else if (type === "reset") resetForm(form);
  }

  /**
   * a/area activation (RFC 0011, HTML §4.8.11): resolve `href` against the
   * document and navigate — full navigations via the host navigator (which
   * itself detects same-document fragment hops), falling back to the harness
   * hashNavigator for test paths without a session host. No `href` ⇒ the
   * element isn't a link; `download` ⇒ no navigation.
   */
  function activateLink(id: NodeId): void {
    const node = session.dom.nodes.get(id);
    if (node?.kind !== "element") return;
    const href = node.attrs?.get("href");
    if (href === undefined) return;
    let abs: string | null = null;
    try {
      abs = new HostURL(href, session.baseUrl).href;
    } catch {
      abs = null;
    }
    if (abs === null) return;
    // `javascript:` URLs are SCRIPT EXECUTION, not a navigation. They never
    // reach the navigator; the realm's inline-handler compiler evaluates the
    // body only when CSP permits an inline script (CSP3: a `javascript:`
    // navigation is an inline script with no nonce). Without a compiler — the
    // host harness — the URL is inert.
    if (/^javascript:/i.test(abs)) {
      if (compileInlineHandler === null) return;
      let code = abs.slice(abs.indexOf(":") + 1);
      try {
        code = decodeURIComponent(code);
      } catch {
        /* keep the raw body when it is not valid percent-encoding */
      }
      if (code.trim() === "") return;
      const csp = session.csp;
      if (csp !== null && !csp.checkInline("script", { text: code }, "elem").allowed) return;
      try {
        const handler = compileInlineHandler(code);
        if (typeof handler === "function") {
          (handler as GuestFn).call(makeElementCached(id), makeEvent("click"));
        }
      } catch {
        // A throwing `javascript:` URL reports to the console; the click still
        // does not navigate.
      }
      return;
    }
    const target = node.attrs?.get("target") ?? "";
    const download = node.attrs?.get("download");
    const referrerPolicy = node.attrs?.get("referrerpolicy");
    if (navigatorSink !== null) {
      const init: { target?: string; download?: string; referrerPolicy?: string } = {};
      if (target !== "") init.target = target;
      // The attr is a filename HINT (empty string ⇒ server/URL decides).
      if (download !== undefined) init.download = download;
      if (referrerPolicy !== undefined) init.referrerPolicy = referrerPolicy;
      if (
        init.target !== undefined ||
        init.download !== undefined ||
        init.referrerPolicy !== undefined
      ) {
        navigatorSink(abs, init);
      } else {
        navigatorSink(abs, undefined);
      }
      return;
    }
    if (download !== undefined) return; // harness path: still suppress nav
    // Harness path (no session host): same-document fragment hops only.
    const hashIndex = href.indexOf("#");
    if (hashIndex >= 0 && sameDocumentHref(abs, session.url)) {
      navigateToHashFragment?.(href.slice(hashIndex + 1));
    }
  }

  function sameDocumentHref(a: string, b: string): boolean {
    try {
      const ua = new HostURL(a);
      const ub = new HostURL(b);
      ua.hash = "";
      ub.hash = "";
      return ua.href === ub.href;
    } catch {
      return a.split("#")[0] === b.split("#")[0];
    }
  }

  // ---- Form submission (RFC 0011, HTML §4.10.21) -----------------------------

  /** Live control value: nodeState override (script/keyboard edits) wins;
   * otherwise textarea text / the `value` attribute seed. */
  function controlValue(id: NodeId): string {
    const state = nodeState.get(id);
    if (state?.value !== undefined) return state.value;
    const node = session.dom.nodes.get(id);
    if (node?.kind !== "element") return "";
    if (node.tag === "textarea") {
      return (node.children ?? [])
        .map((c) => session.dom.nodes.get(c))
        .filter((c) => c?.kind === "text")
        .map((c) => (c as { text: string }).text)
        .join("");
    }
    return node.attrs?.get("value") ?? "";
  }

  function controlChecked(id: NodeId): boolean {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return false;
    return domChecked(session.dom, node);
  }

  /** "Actually disabled" — attr OR `fieldset[disabled]` ancestor (HTML
   * §4.10.18.1), shared with `:disabled` matching via cascade/form-state. */
  function controlDisabled(id: NodeId): boolean {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return false;
    return domDisabled(node, session.dom);
  }

  /** Node text via the module helper (select option default value). */
  const controlTextOf = (id: NodeId): string => textContentOf(session.dom, id);

  // ---- RFC 0021: form-control surface helpers -------------------------------

  /** option.value — the `value` attribute, else the option's label text
   * (HTML §4.10.11 option value rule). */
  function optionValue(id: NodeId): string {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return "";
    return node.attrs?.get("value") ?? controlTextOf(id).trim().replace(/\s+/g, " ");
  }

  /** boolean content-attribute reflector (`el.disabled = x` ⇄ attr). */
  const reflectBool = {
    get: (id: NodeId, attr: string): boolean => hasElementAttr(id, attr),
    set: (id: NodeId, attr: string, v: unknown): void => {
      if (v === true || (typeof v !== "boolean" && Boolean(v))) {
        session.setAttribute(id, attr, "");
      } else {
        session.removeAttribute(id, attr);
      }
      mutations += 1;
    },
  };
  /** string content-attribute reflector. */
  const reflectStr = {
    get: (id: NodeId, attr: string): string =>
      session.dom.nodes.get(id)?.attrs?.get(attr) ?? "",
    set: (id: NodeId, attr: string, v: unknown): void => {
      session.setAttribute(id, attr, coerceGuestString(v));
      mutations += 1;
    },
  };
  /** integer content-attribute reflector (min -2147483648 clamp per IDL). */
  const reflectLong = {
    get: (id: NodeId, attr: string, dflt: number): number => {
      const raw = session.dom.nodes.get(id)?.attrs?.get(attr);
      const n = raw === undefined ? NaN : parseInt(raw, 10);
      return Number.isFinite(n) ? n : dflt;
    },
    set: (id: NodeId, attr: string, v: unknown): void => {
      session.setAttribute(id, attr, String(Math.trunc(Number(v) || 0)));
      mutations += 1;
    },
  };

  // ---- Constraint validation (HTML §4.10.21.2 — flags computed by the
  // shared cascade/form-state module so `:valid` and `checkValidity` agree)

  function validityFlagsOf(id: NodeId): ValidityFlags {
    const node = session.dom.nodes.get(id);
    if (node === undefined || node.kind !== "element") {
      return { valueMissing: false, typeMismatch: false, patternMismatch: false,
        tooLong: false, tooShort: false, rangeUnderflow: false, rangeOverflow: false,
        stepMismatch: false, badInput: false, customError: false };
    }
    return computeValidity(session.dom, node);
  }

  /** A ValidityState snapshot: all ten flags + `valid`. */
  function validityObject(id: NodeId): object {
    const f = validityFlagsOf(id);
    return {
      ...f,
      get valid(): boolean {
        return Object.values(f).every((v) => !v);
      },
    };
  }

  /** Spec-shape default validation messages per failing flag. */
  const VALIDATION_MESSAGES: Readonly<Record<keyof ValidityFlags, string>> = {
    valueMissing: "Please fill out this field.",
    typeMismatch: "Please enter a valid value.",
    patternMismatch: "Please match the requested format.",
    tooLong: "Please shorten this text.",
    tooShort: "Please lengthen this text.",
    rangeUnderflow: "Value must be greater than or equal to the minimum.",
    rangeOverflow: "Value must be less than or equal to the maximum.",
    stepMismatch: "Please enter a valid value.",
    badInput: "Please enter a number.",
    customError: "",
  };
  const VALIDATION_MESSAGES_ZH: Readonly<Record<keyof ValidityFlags, string>> = {
    valueMissing: "请填写此字段。",
    typeMismatch: "请输入有效的值。",
    patternMismatch: "请输入符合要求格式的值。",
    tooLong: "输入内容太长，请缩短。",
    tooShort: "输入内容太短，请补充。",
    rangeUnderflow: "输入值低于允许的最小值。",
    rangeOverflow: "输入值高于允许的最大值。",
    stepMismatch: "请输入符合步长要求的值。",
    badInput: "请输入数字。",
    customError: "",
  };

  function validationMessageOf(id: NodeId): string {
    const f = validityFlagsOf(id);
    if (f.customError) return nodeState.get(id)?.customError ?? "";
    const node = session.dom.nodes.get(id);
    const chinese = /^zh(?:-|$)/i.test(contentLanguageOf(session.dom, node) ?? "");
    if (f.valueMissing && node?.tag === "input" && inputType(node) === "checkbox") {
      return chinese ? "勾选此复选框后才能继续。" : "Select this checkbox to continue.";
    }
    const messages = chinese ? VALIDATION_MESSAGES_ZH : VALIDATION_MESSAGES;
    for (const key of Object.keys(VALIDATION_MESSAGES) as (keyof ValidityFlags)[]) {
      if (f[key]) return messages[key];
    }
    return "";
  }

  let validationBubble: NodeId | null = null;
  let validationFor: NodeId | null = null;

  function hideValidationBubble(): void {
    const box = validationBubble;
    validationBubble = null;
    validationFor = null;
    if (box === null) return;
    const parent = session.dom.nodes.get(box)?.parent;
    if (parent !== null && parent !== undefined) session.removeChild(parent, box);
    mutations += 1;
  }

  /** The UA validation hint: a document bubble showing `validationMessage`. */
  function showValidationBubble(id: NodeId): void {
    const message = validationMessageOf(id);
    hideValidationBubble();
    if (message === "") return;
    const body = elementIdsByTagName(session.dom.root, "body")[0];
    if (body === undefined) return;
    const anchor = visualBorder(layoutForNode(id), id);
    const viewport = geometryViewport();
    const width = Math.max(0, Math.min(188, viewport.width - 16));
    const left = Math.max(8, Math.min(anchor.left - 22, viewport.width - width - 8));
    const top = anchor.bottom + 64 <= viewport.height ? anchor.bottom + 8 : Math.max(8, anchor.top - 64);
    const box = session.createElement("div");
    session.setAttribute(box, "id", "validation-message");
    session.setAttribute(box, "role", "alert");
    session.setAttribute(box, "data-validation-for", session.dom.nodes.get(id)?.attrs?.get("id") ?? String(id));
    session.setAttribute(
      box,
      "style",
      `position:fixed;z-index:1000;left:${left}px;top:${top}px;width:${width}px;box-sizing:border-box;` +
      "pointer-events:none;background:#f8fafc;border:1px solid #b5bdc8;border-radius:5px;color:#263345;" +
      "min-height:56px;border-inline-start:4px solid #ad5630;padding:9px 12px;box-shadow:0 2px 6px #20263038;" +
      "font:13px/18px system-ui,sans-serif;overflow-wrap:anywhere",
    );
    session.appendChild(box, session.createTextNode(message));
    session.appendChild(body, box);
    validationBubble = box;
    validationFor = id;
    mutations += 1;
  }

  /** checkValidity/reportValidity (HTML §4.10.21.3). Both fire cancelable
   * `invalid`. Only reportValidity shows the message, and only when the
   * event is not canceled. */
  function checkControlValidity(id: NodeId, report: boolean): boolean {
    const f = validityFlagsOf(id);
    if (Object.values(f).every((v) => !v)) {
      if (report && validationFor === id) hideValidationBubble();
      return true;
    }
    const show = dispatch(id, makeEvent("invalid", { cancelable: true }));
    if (report && show) {
      showValidationBubble(id);
      if (isFocusable(id)) setFocused(id, showsFocusOnPointer(id) || hadKeyboardEvent);
    }
    return false;
  }

  /** form.checkValidity / form.reportValidity walk candidate controls.
   * The visible hint is the first control whose `invalid` event was not canceled. */
  function checkFormValidity(formId: NodeId, report: boolean): boolean {
    const invalid: NodeId[] = [];
    for (const cid of associatedControls(formId)) {
      const node = session.dom.nodes.get(cid);
      if (node === undefined || !domWillValidate(session.dom, node)) continue;
      if (Object.values(computeValidity(session.dom, node)).some((flag) => flag)) invalid.push(cid);
    }
    if (invalid.length === 0) {
      if (report) hideValidationBubble();
      return true;
    }
    let firstShown: NodeId | null = null;
    for (const cid of invalid) {
      const show = dispatch(cid, makeEvent("invalid", { cancelable: true }));
      if (show && firstShown === null) firstShown = cid;
    }
    if (report && firstShown !== null) {
      showValidationBubble(firstShown);
      if (isFocusable(firstShown)) setFocused(firstShown, showsFocusOnPointer(firstShown) || hadKeyboardEvent);
    }
    return false;
  }

  function controlWillValidate(id: NodeId): boolean {
    const node = session.dom.nodes.get(id);
    return node !== undefined && domWillValidate(session.dom, node);
  }

  /** The option elements of a select/datalist (DOM order, ids). */
  function optionIdsOf(id: NodeId): NodeId[] {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return [];
    return selectOptions(session.dom, node).map((o) => o.id);
  }

  /**
   * A live HTMLCollection-like view over a computed id list — numeric
   * indices, `length`, `item`, `namedItem`, and named-property lookup
   * resolve against the CURRENT dom on every access (a Proxy, so indices
   * stay live without re-materializing).
   */
  function controlCollection(ids: () => readonly NodeId[]): object {
    const target: Record<string | symbol, unknown> = {};
    return new Proxy(target, {
      get(_t, prop) {
        const list = ids();
        if (Object.prototype.hasOwnProperty.call(target, prop)) return target[prop];
        if (prop === "length") return list.length;
        if (prop === "item") return (i: unknown) => {
          const n = Math.trunc(Number(i));
          const id = Number.isFinite(n) && n >= 0 ? list[n] : undefined;
          return id === undefined ? null : makeElementCached(id);
        };
        if (prop === "namedItem") return (name: unknown) => {
          const key = String(name);
          const hits = list.filter((c) => {
            const n = session.dom.nodes.get(c);
            return n?.attrs?.get("id") === key || n?.attrs?.get("name") === key;
          });
          if (hits.length === 0) return null;
          // HTMLFormControlsCollection.namedItem: multiple hits ⇒ RadioNodeList.
          return hits.length === 1 ? makeElementCached(hits[0]!) : radioNodeList(hits);
        };
        if (prop === Symbol.iterator) {
          return function* () {
            for (const c of ids()) yield makeElementCached(c);
          };
        }
        if (typeof prop === "string") {
          if (/^\d+$/.test(prop)) {
            const id = list[Number(prop)];
            return id === undefined ? undefined : makeElementCached(id);
          }
          const hits = list.filter((c) => {
            const n = session.dom.nodes.get(c);
            return n?.attrs?.get("id") === prop || n?.attrs?.get("name") === prop;
          });
          if (hits.length === 1) return makeElementCached(hits[0]!);
          if (hits.length > 1) return radioNodeList(hits);
        }
        return (target)[prop];
      },
      has(_t, prop) {
        if (Reflect.has(target, prop) || prop === "length" || prop === "item" || prop === "namedItem" || prop === Symbol.iterator) return true;
        if (typeof prop !== "string") return false;
        const list = ids();
        if (/^\d+$/.test(prop)) return Number(prop) < list.length;
        return list.some((c) => {
          const n = session.dom.nodes.get(c);
          return n?.attrs?.get("id") === prop || n?.attrs?.get("name") === prop;
        });
      },
      getOwnPropertyDescriptor(_t, prop) {
        if (typeof prop === "string" && /^(0|[1-9][0-9]*)$/.test(prop)) {
          const id = ids()[Number(prop)];
          if (id !== undefined) return { configurable: true, enumerable: true, writable: false, value: makeElementCached(id) };
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });
  }

  /**
   * RadioNodeList: a control collection over a same-named group plus the
   * live `value` accessor (HTML §4.10.5 — reads the checked member's value,
   * setting checks the member whose value matches).
   */
  function radioNodeList(hitIds: readonly NodeId[]): object {
    const list = controlCollection(() => hitIds);
    Object.defineProperty(list, "value", {
      configurable: true,
      get: () => {
        const sel = hitIds.find((cid) => controlChecked(cid));
        return sel === undefined ? "" : controlValue(sel);
      },
      set: (v: unknown) => {
        const wanted = String(v);
        const hit = hitIds.find((cid) => {
          const n = session.dom.nodes.get(cid);
          if (n === undefined) return false;
          const kind = n.tag === "input" ? (n.attrs?.get("type") ?? "text").toLowerCase() : "";
          return (kind === "radio" || kind === "checkbox") && controlValue(cid) === wanted;
        });
        if (hit !== undefined) patchControl(hit, { checked: true });
      },
    });
    return list;
  }

  /** Elements labeling `id` — `label[for=id]` plus wrapping ancestors. */
  const labelLists = new Map<NodeId, object>();
  function labelsOf(id: NodeId): NodeId[] {
    const out: NodeId[] = [];
    for (const node of elementsInDomTree(session.dom, domTreeRootOf(session.dom, id))) {
      if (node.tag === "label" && labeledControlOf(node.id) === id) out.push(node.id);
    }
    return out;
  }

  /** Selection state for text-entry controls (caret at end by default). */
  function selOf(id: NodeId): { start: number; end: number; dir: TextSelection["direction"] } {
    const s = nodeState.get(id);
    const len = controlValue(id).length;
    return {
      start: Math.min(s?.selStart ?? len, len),
      end: Math.min(s?.selEnd ?? len, len),
      dir: s?.selDir ?? "none",
    };
  }

  function editSelection(id: NodeId): TextSelection {
    const { start, end, dir } = selOf(id);
    return { start, end, direction: dir };
  }

  /** The datalist element an `input[list]` resolves to (or null). */
  function listDatalist(id: NodeId): NodeId | null {
    const listAttr = session.dom.nodes.get(id)?.attrs?.get("list");
    if (listAttr === undefined) return null;
    for (const [lid, n] of session.dom.nodes) {
      if (n?.kind === "element" && n.tag === "datalist" && n.attrs?.get("id") === listAttr) {
        return lid;
      }
    }
    return null;
  }

  let suggestionFor: NodeId | null = null;
  let suggestionBox: NodeId | null = null;
  let suggestionActive = 0;
  let pickingSuggestion = false;

  function optionLabel(id: NodeId): string {
    const label = session.dom.nodes.get(id)?.attrs?.get("label");
    if (label !== undefined && label.trim() !== "") return label;
    const text = controlTextOf(id).trim().replace(/\s+/g, " ");
    return text !== "" ? text : optionValue(id);
  }

  function suggestionChoices(inputId: NodeId): { value: string; label: string }[] {
    const list = listDatalist(inputId);
    if (list === null) return [];
    const typed = controlValue(inputId).trim().toLowerCase();
    const out: { value: string; label: string }[] = [];
    for (const oid of optionIdsOf(list)) {
      if (hasElementAttr(oid, "disabled")) continue;
      const value = optionValue(oid);
      const label = optionLabel(oid);
      if (typed !== "" && !value.toLowerCase().includes(typed) && !label.toLowerCase().includes(typed)) continue;
      out.push({ value, label });
    }
    return out;
  }

  function closeSuggestions(): void {
    const box = suggestionBox;
    suggestionBox = null;
    suggestionFor = null;
    suggestionActive = 0;
    if (box !== null) {
      const parent = session.dom.nodes.get(box)?.parent;
      if (parent !== null && parent !== undefined) session.removeChild(parent, box);
    }
  }

  /** Suggestion popup for `input[list]`. The datalist element stays hidden. */
  function renderSuggestions(inputId: NodeId): void {
    const choices = suggestionChoices(inputId);
    closeSuggestions();
    if (choices.length === 0) return;
    const body = elementIdsByTagName(session.dom.root, "body")[0];
    if (body === undefined) return;
    const box = session.createElement("div");
    session.setAttribute(box, "id", "datalist-suggestions");
    session.setAttribute(box, "role", "listbox");
    session.setAttribute(box, "data-datalist-popup", "true");
    session.setAttribute(box, "style", "position:absolute;z-index:1000;background:#fff;border:1px solid #000");
    choices.forEach((choice, index) => {
      const row = session.createElement("div");
      session.setAttribute(row, "role", "option");
      session.setAttribute(row, "data-datalist-value", choice.value);
      if (index === 0) session.setAttribute(row, "data-active", "true");
      session.setAttribute(row, "style", index === 0 ? "background:#def" : "background:#fff");
      session.appendChild(row, session.createTextNode(choice.label));
      session.appendChild(box, row);
    });
    session.appendChild(body, box);
    suggestionBox = box;
    suggestionFor = inputId;
    suggestionActive = 0;
    mutations += 1;
  }

  function syncSuggestions(id: NodeId | null): void {
    if (pickingSuggestion) return;
    if (id !== null && isTextEditingControl(id) && listDatalist(id) !== null &&
        !hasElementAttr(id, "disabled") && !hasElementAttr(id, "readonly")) {
      renderSuggestions(id);
      return;
    }
    if (suggestionFor !== null) closeSuggestions();
  }

  function suggestionValueOf(id: NodeId): string | null {
    let cur: NodeId | null = id;
    while (cur !== null) {
      const value = session.dom.nodes.get(cur)?.attrs?.get("data-datalist-value");
      if (value !== undefined) return value;
      cur = session.dom.nodes.get(cur)?.parent ?? null;
    }
    return null;
  }

  function moveSuggestion(delta: number): void {
    if (suggestionBox === null) return;
    const rows = (session.dom.nodes.get(suggestionBox)?.children ?? []).filter(
      (child) => session.dom.nodes.get(child)?.kind === "element",
    );
    if (rows.length === 0) return;
    suggestionActive = (suggestionActive + delta + rows.length) % rows.length;
    rows.forEach((row, index) => {
      const on = index === suggestionActive;
      if (on) session.setAttribute(row, "data-active", "true");
      else session.removeAttribute(row, "data-active");
      session.setAttribute(row, "style", on ? "background:#def" : "background:#fff");
    });
  }

  function commitSuggestion(value: string): void {
    const input = suggestionFor;
    if (input === null) return;
    setTextValue(input, value);
    markTouched(input);
    mutations += 1;
    dispatch(input, platformEvent("input", {
      bubbles: true, cancelable: false, data: value, inputType: "insertReplacementText",
    }));
    closeSuggestions();
  }

  function commitActiveSuggestion(): boolean {
    if (suggestionBox === null) return false;
    const rows = (session.dom.nodes.get(suggestionBox)?.children ?? []).filter(
      (child) => session.dom.nodes.get(child)?.kind === "element",
    );
    const row = rows[suggestionActive];
    const value = row === undefined ? undefined : session.dom.nodes.get(row)?.attrs?.get("data-datalist-value");
    if (value === undefined) return false;
    commitSuggestion(value);
    return true;
  }

  /** `input.stepUp`/`stepDown` (number/range — HTML §4.10.5.3.10/11). */
  function stepBy(id: NodeId, n: number, dir: 1 | -1): void {
    const node = session.dom.nodes.get(id);
    if (node?.tag !== "input") return;
    const t = inputType(node);
    if (t !== "number" && t !== "range") {
      throw new DOMException("stepUp: not allowed for this input type", "InvalidStateError");
    }
    const stepRaw = node.attrs?.get("step");
    const step = stepRaw === undefined ? 1 : Number(stepRaw);
    const unit = Number.isFinite(step) && step > 0 ? step : 1;
    const cur = valueAsNumber(t, controlValue(id));
    const base = Number(node.attrs?.get("min") ?? "") || 0;
    const next = cur === null ? base + n * dir * unit : cur + n * dir * unit;
    const min = Number(node.attrs?.get("min"));
    const max = Number(node.attrs?.get("max"));
    let v = next;
    if (Number.isFinite(min) && v < min) v = min;
    if (Number.isFinite(max) && v > max) v = max;
    setTextValue(id, String(v));
    mutations += 1;
  }

  /** All form-associated elements belonging to `formId` (descendants + `form=`). */
  function associatedControls(formId: NodeId): NodeId[] {
    const formNode = session.dom.nodes.get(formId);
    const out: NodeId[] = [];
    const root = formNode?.tag === "fieldset" ? formId : domTreeRootOf(session.dom, formId);
    for (const node of elementsInDomTree(session.dom, root)) {
      if (node.id === formId || !isListedFormControl(node)) continue;
      if (formNode?.tag === "fieldset" || ownerFormOf(session.dom, node) === formId) out.push(node.id);
    }
    return out;
  }

  /**
   * Successful controls (HTML §4.10.21.7): named, enabled; checkable controls
   * only when checked; only the activating submitter contributes a name.
   */
  function successfulControls(formId: NodeId, submitterId: NodeId | null): [string, string][] {
    const pairs: [string, string][] = [];
    for (const id of associatedControls(formId)) {
      const node = session.dom.nodes.get(id);
      if (node?.kind !== "element" || controlDisabled(id)) continue;
      const name = node.attrs?.get("name");
      const tag = node.tag;
      const type = (node.attrs?.get("type") ?? "").toLowerCase();
      if (tag === "select") {
        if (name === undefined) continue;
        for (const opt of selectOptions(session.dom, node)) {
          if (domSelected(session.dom, opt) && !domDisabled(opt, session.dom)) {
            pairs.push([name, optionValue(opt.id)]);
          }
        }
        continue;
      }
      if (tag === "output") {
        if (name !== undefined) pairs.push([name, controlValue(id)]);
        continue;
      }
      if (tag === "fieldset") continue; // fieldsets are listed, not submittable.
      if (tag === "textarea") {
        if (name !== undefined) pairs.push([name, controlValue(id)]);
        continue;
      }
      if (tag === "button") {
        const btype = buttonType(node);
        if (btype === "submit" && id === submitterId && name !== undefined) {
          pairs.push([name, node.attrs?.get("value") ?? ""]);
        }
        continue;
      }
      if (tag === "input") {
        if (type === "checkbox" || type === "radio") {
          if (name !== undefined && controlChecked(id)) {
            pairs.push([name, node.attrs?.get("value") ?? "on"]);
          }
          continue;
        }
        if (type === "submit" || type === "image") {
          if (id === submitterId && name !== undefined) {
            pairs.push([name, controlValue(id)]);
          }
          continue;
        }
        if (type === "button" || type === "reset" || type === "file") continue;
        // hidden/text/…/empty/unknown — text semantics submit the value.
        if (name !== undefined) pairs.push([name, controlValue(id)]);
      }
    }
    return pairs;
  }

  /** `multipart/form-data` for a list of successful text controls. */
  function encodeMultipartFields(pairs: readonly [string, string][]): { body: string; contentType: string } {
    const boundary = "----browserengineform";
    const quote = (s: string): string => s.replace(/\\/g, "\\\\").replace(/"/g, "\\\"");
    const chunks = pairs.map(
      ([name, value]) =>
        `--${boundary}\r\nContent-Disposition: form-data; name="${quote(name)}"\r\n\r\n${value}\r\n`,
    );
    chunks.push(`--${boundary}--\r\n`);
    return { body: chunks.join(""), contentType: `multipart/form-data; boundary=${boundary}` };
  }

  /** application/x-www-form-urlencoded — space is "+", everything else %XX. */
  function encodeUrlencoded(pairs: readonly [string, string][]): string {
    const enc = (s: string): string => encodeURIComponent(s).replace(/%20/g, "+");
    return pairs.map(([n, v]) => `${enc(n)}=${enc(v)}`).join("&");
  }

  /**
   * Form submission (HTML §4.10.21): dispatch `submit` (cancelable — aborts),
   * then mutate-or-navigate per method. `form.submit()` skips the event per
   * spec (`skipEvent`). Submitter `formaction`/`formmethod`/`formenctype`
   * override the form's attributes.
   */
  function submitForm(formId: NodeId, submitterId: NodeId | null, skipEvent = false): void {
    const form = session.dom.nodes.get(formId);
    if (form?.kind !== "element") return;
    const csp = session.csp;
    if (csp?.allowsSandbox("allow-forms") === false) return;
    if (!skipEvent && !dispatch(formId, makeEvent("submit", { bubbles: true, cancelable: true }))) {
      return;
    }
    // Interactive validation (HTML §4.10.21.6): unless the form/submitter
    // opts out, invalid controls abort the submission — each gets a
    // cancelable `invalid` event and the first invalid control takes focus.
    const subNode = submitterId !== null ? session.dom.nodes.get(submitterId) : undefined;
    const novalidate =
      form.attrs?.has("novalidate") === true ||
      subNode?.attrs?.has("formnovalidate") === true;
    if (!novalidate) {
      const invalid: NodeId[] = [];
      for (const cid of associatedControls(formId)) {
        const cn = session.dom.nodes.get(cid);
        if (cn === undefined || !domWillValidate(session.dom, cn)) continue;
        const flags = computeValidity(session.dom, cn);
        if (Object.values(flags).some((v) => v)) invalid.push(cid);
      }
      if (invalid.length > 0) {
        let firstShown: NodeId | null = null;
        for (const cid of invalid) {
          const show = dispatch(cid, makeEvent("invalid", { cancelable: true }));
          if (show && firstShown === null) firstShown = cid;
        }
        const first = invalid.find((cid) => isFocusable(cid));
        if (first !== undefined) setFocused(first, showsFocusOnPointer(first) || hadKeyboardEvent);
        if (firstShown !== null) showValidationBubble(firstShown);
        return;
      }
    }
    const sub = submitterId !== null ? session.dom.nodes.get(submitterId) : undefined;
    const subAttrs = sub?.kind === "element" ? sub.attrs : undefined;
    const action = subAttrs?.get("formaction") ?? form.attrs?.get("action") ?? session.documentUrl;
    const method = (subAttrs?.get("formmethod") ?? form.attrs?.get("method") ?? "get").toLowerCase();
    const enctype = (subAttrs?.get("formenctype") ?? form.attrs?.get("enctype") ?? "application/x-www-form-urlencoded").toLowerCase();
    const target = subAttrs?.get("formtarget") ?? form.attrs?.get("target") ?? "";
    // Element-level Referrer-Policy: submitter's `formreferrerpolicy` wins
    // over the form's `referrerpolicy` (HTML §4.10.21 submission rules).
    const referrerPolicy = subAttrs?.get("formreferrerpolicy") ?? form.attrs?.get("referrerpolicy");
    const formActionPolicy = csp?.formActionSnapshot();
    const navigationInit = {
      ...(referrerPolicy !== undefined ? { referrerPolicy } : {}),
      ...(formActionPolicy !== undefined ? { formActionPolicy } : {}),
    };
    let abs: string;
    try {
      abs = new HostURL(action, session.baseUrl).href;
    } catch {
      return;
    }
    if (method === "dialog") return; // dialog closes a <dialog> — out of scope.
    const pairs = successfulControls(formId, submitterId);
    if (method === "post") {
      if (csp?.checkFormAction(abs).allowed === false) return;
      let body: string;
      let contentType = enctype;
      if (enctype === "text/plain") {
        body = pairs.map(([n, v]) => `${n}=${v}`).join("\r\n") + "\r\n";
      } else if (enctype === "multipart/form-data") {
        const encoded = encodeMultipartFields(pairs);
        body = encoded.body;
        contentType = encoded.contentType;
      } else {
        body = encodeUrlencoded(pairs);
        contentType = "application/x-www-form-urlencoded";
      }
      navigatorSink?.(abs, {
        method: "POST",
        body,
        contentType,
        ...(target === "" ? {} : { target }),
        ...navigationInit,
      });
      return;
    }
    // GET (and anything else): query replaces action's existing query.
    const url = new HostURL(abs);
    url.search = encodeUrlencoded(pairs);
    if (csp?.checkFormAction(url.href).allowed === false) return;
    navigatorSink?.(url.href, {
      ...(target === "" ? {} : { target }),
      ...navigationInit,
    });
  }

  /** `reset` activation: cancelable event first, then controls revert to markup defaults. */
  function resetForm(formId: NodeId): void {
    if (!dispatch(formId, makeEvent("reset", { bubbles: true, cancelable: true }))) return;
    for (const id of associatedControls(formId)) {
      nodeState.delete(id);
      if (isTextEditingControl(id)) patchControl(id, { historyGeneration: {} });
      else syncControlState(id);
      if (session.dom.nodes.get(id)?.tag === "select") {
        for (const option of optionIdsOf(id)) {
          if (nodeState.delete(option)) syncControlState(option);
        }
        reconcileSelect(id);
      }
    }
    mutations += 1;
  }

  function toggleDetails(summaryId: NodeId): void {
    const parentId = session.dom.nodes.get(summaryId)?.parent ?? null;
    if (parentId === null) return;
    const details = session.dom.nodes.get(parentId);
    if (details === undefined || details.tag !== "details") return;
    withCeReactions(() => {
      if (details.attrs?.has("open") === true) session.removeAttribute(parentId, "open");
      else session.setAttribute(parentId, "open", "");
      mutations += 1;
    });
  }

  function runActivationBehavior(startId: NodeId, visited: Set<NodeId> = new Set()): void {
    let cur: NodeId | null = startId;
    while (cur !== null && !visited.has(cur)) {
      visited.add(cur);
      const node = session.dom.nodes.get(cur);
      if (node?.kind === "element") {
        const tag = node.tag;
        const type = (node.attrs?.get("type") ?? "").toLowerCase();
        if (tag === "input" && (type === "checkbox" || type === "radio")) return;
        if (tag === "input" && (type === "submit" || type === "image")) {
          activateFormControl(cur, "submit");
          return;
        }
        if (tag === "button" && buttonType(node) === "submit") {
          activateFormControl(cur, "submit");
          return;
        }
        if ((tag === "input" || tag === "button") && type === "reset") {
          activateFormControl(cur, "reset");
          return;
        }
        if ((tag === "a" || tag === "area") && node.attrs?.has("href") === true) {
          activateLink(cur);
          return;
        }
        if (tag === "summary") {
          toggleDetails(cur);
          return;
        }
        if (tag === "label") {
          const control = labeledControlOf(cur);
          if (control !== null && !controlDisabled(control)) {
            if (checkableInputType(control) !== undefined) {
              dispatch(control, platformEvent("click", { bubbles: true, composed: true, cancelable: true }));
            } else runActivationBehavior(control, visited);
          }
          return;
        }
      }
      cur = node?.parent ?? null;
    }
  }

  /**
   * The shadow-including parent of `id` (DOM §"shadow-including tree"):
   * a slotted light DOM child routes through its assigned `<slot>`; a shadow
   * root's parent is its host; anything else falls back to the DOM parent.
   * This is the parent relation EVENT paths follow — the flattened tree.
   */
  const shadowParentOf = (id: NodeId): NodeId | null => {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return null;
    if (node.tag === "#shadow-root") return node.parent ?? null;
    const slot = assignedSlotFor(id);
    if (slot !== undefined) return slot;
    return node.parent ?? null;
  };

  /** The shadow-including ancestor path `[id, ...ancestors, topmost]`. */
  const shadowPath = (id: NodeId): NodeId[] => {
    const path: NodeId[] = [id];
    let cur = shadowParentOf(id);
    let guard = 0;
    while (cur !== null && guard < 4096) {
      path.push(cur);
      cur = shadowParentOf(cur);
      guard += 1;
    }
    return path;
  };

  const eventScopes = (id: NodeId): NodeId[] => {
    const roots: NodeId[] = [];
    let root = session.dom.nodes.get(id)?.tag === "#shadow-root" ? id : enclosingShadowRootId(id);
    while (root !== undefined) {
      roots.push(root);
      root = enclosingShadowRootId(root);
    }
    return roots;
  };
  const eventView = (id: NodeId): object => id === session.dom.root ? document : makeElementCached(id);
  let windowContext: vm.Context | undefined;

  /** Invoke the listeners registered on `node` for this phase; honour stop flags. */
  function invokeAt(node: NodeId, evt: GuestEvent, capturePhase: boolean): void {
    if (!capturePhase) syncInlineListener(node, evt.type);
    const list = listeners.get(node);
    if (list === undefined) return;
    for (const listener of [...list]) {
      if (listener.type !== evt.type || !list.includes(listener)) continue;
      if (listener.capture !== capturePhase) continue;
      if (listener.once) list.splice(list.indexOf(listener), 1);
      const callback = listener.callback;
      try {
        runInDocument(listener.document, () => withMutedScriptErrors(listener.muted, () => withPassiveListener(evt, listener.passive, () => {
          if (typeof callback === "function") callback.call(evt.currentTarget, evt);
          else {
            const handleEvent = callback.handleEvent;
            if (typeof handleEvent === "function") Reflect.apply(handleEvent, callback, [evt]);
          }
        })));
      } catch (error) {
        options.onListenerError?.(error);
      }
      if (immediatePropagationStopped(evt)) return;
    }
  }

  /** Dispatch `event` to `targetId` through capture/target/bubble phases. */
  function dispatch(targetId: NodeId, event: GuestEvent, relatedTarget?: NodeId): boolean {
    const fullPath = shadowPath(targetId);
    const targetScopes = eventScopes(targetId);
    const relatedScopes = relatedTarget === undefined ? [] : eventScopes(relatedTarget);
    const stop = (event as { composed?: boolean }).composed === true || targetScopes[0] === undefined
      ? -1 : fullPath.indexOf(targetScopes[0]);
    const retarget = (target: NodeId, targetRoots: NodeId[], scopes: NodeId[]): NodeId => {
      for (const root of targetRoots) {
        if (scopes.includes(root)) break;
        target = session.dom.nodes.get(root)?.parent ?? target;
      }
      return target;
    };
    const path = (stop < 0 ? fullPath : fullPath.slice(0, stop + 1)).map((id) => {
      const scopes = eventScopes(id);
      const target = retarget(targetId, targetScopes, scopes);
      const related = relatedTarget === undefined ? undefined : retarget(relatedTarget, relatedScopes, scopes);
      return { id, target, related, scopes, closed: scopes.filter((root) => session.dom.nodes.get(root)?.attrs?.get("mode") === "closed") };
    }).filter(({ target, related }) => target !== related);
    if (path.length === 0) return !event.defaultPrevented;
    const top = path.at(-1)!;
    const windowTarget = top.id === session.dom.root && event.type !== "load" ? options.windowEventTarget?.() : undefined;
    const impl = event as DispatchableEvent;
    const mouseEvent = relatedTarget !== undefined && event instanceof MouseEvent ? event : undefined;
    const hasClosed = path.some((item) => item.closed.length > 0);
    const fullView = hasClosed ? [] : path.map((item) => eventView(item.id));
    if (windowTarget !== undefined && !hasClosed) fullView.push(windowTarget);
    const invoke = (item: typeof path[number], capture: boolean): void => {
      setEventTarget(event, eventView(item.target));
      if (item.related !== undefined) mouseEvent?._setRelatedTarget(eventView(item.related));
      setEventCurrentTarget(event, eventView(item.id));
      setEventPhase(event, item.id === item.target ? 2 : capture ? 1 : 3);
      if (hasClosed) {
        const view = path.filter((other) => other.closed.every((root) => item.scopes.includes(root))).map((other) => eventView(other.id));
        if (windowTarget !== undefined) view.push(windowTarget);
        impl._setComposedPath?.(view);
      } else impl._setComposedPath?.(fullView);
      const context = item.scopes.length === 0 ? windowContext : undefined;
      const previous = context === undefined ? undefined : replaceCurrentEvent(context, event);
      try {
        invokeAt(item.id, event, capture);
        if (!capture && !immediatePropagationStopped(event)) invokePropertyHandler(item.id, event);
      } finally {
        if (context !== undefined) replaceCurrentEvent(context, previous);
      }
    };
    const invokeWindow = (capture: boolean): void => {
      if (windowTarget === undefined) return;
      setEventTarget(event, eventView(top.target));
      if (top.related !== undefined) mouseEvent?._setRelatedTarget(eventView(top.related));
      setEventCurrentTarget(event, windowTarget);
      setEventPhase(event, capture ? 1 : 3);
      impl._setComposedPath?.(hasClosed ? [...path.filter((item) => item.closed.length === 0).map((item) => eventView(item.id)), windowTarget] : fullView);
      const context = windowContext;
      const previous = context === undefined ? undefined : replaceCurrentEvent(context, event);
      try { options.dispatchWindowEvent?.(event, capture); }
      finally { if (context !== undefined) replaceCurrentEvent(context, previous); }
    };
    const finishCheckableClick = event.type === "click" && event instanceof MouseEvent
      ? beginCheckableClick(targetId) : undefined;
    try {
      if (propagationStopped(event)) return !event.defaultPrevented;
      invokeWindow(true);
      if (propagationStopped(event)) return !event.defaultPrevented;
      for (let i = path.length - 1; i >= 1; i -= 1) {
        invoke(path[i]!, true);
        if (propagationStopped(event)) return !event.defaultPrevented;
      }
      invoke(path[0]!, true);
      if (!immediatePropagationStopped(event)) invoke(path[0]!, false);
      for (let i = 1; i < path.length && !propagationStopped(event); i += 1) {
        const item = path[i]!;
        if (event.bubbles || item.id === item.target) invoke(item, false);
      }
      if (event.bubbles && !propagationStopped(event)) invokeWindow(false);
      return !event.defaultPrevented;
    } finally {
      setEventPhase(event, 0);
      setEventCurrentTarget(event, null);
      setEventTarget(event, stop < 0 ? eventView(path.at(-1)?.target ?? targetId) : null);
      if (relatedTarget !== undefined) mouseEvent?._setRelatedTarget(stop < 0 ? eventView(retarget(relatedTarget, relatedScopes, [])) : null);
      impl._setComposedPath?.([]);
      impl._resetDispatchState?.();
      finishCheckableClick?.(event.defaultPrevented);
    }
  }

  /**
   * RFC 0020 — typed platform events. `dispatch` drives any object with the
   * {@link DispatchableEvent} hooks, and every guest event class implements
   * them, so engine-dispatched events are REAL class instances: `e instanceof
   * MouseEvent` / `e instanceof PointerEvent` / `e instanceof Event` hold,
   * and the engine marks them trusted (guest-constructed ones are not).
   */
  type AnyEventCtor = new (type: string, init?: unknown) => Event;
  function classForEventType(type: string): AnyEventCtor {
    // Pointer Events §5.2.5: click/auxclick/dblclick/contextmenu are
    // PointerEvent in a pointer-capable UA.
    if (type === "click" || type === "auxclick" || type === "dblclick" || type === "contextmenu" ||
        type === "gotpointercapture" || type === "lostpointercapture" || type.startsWith("pointer")) {
      return PointerEvent as unknown as AnyEventCtor;
    }
    if (type.startsWith("mouse")) return MouseEvent as unknown as AnyEventCtor;
    if (type.startsWith("touch")) return TouchEvent as unknown as AnyEventCtor;
    if (type.startsWith("key")) return KeyboardEvent as unknown as AnyEventCtor;
    if (type === "focus" || type === "blur" || type === "focusin" || type === "focusout") {
      return FocusEvent as unknown as AnyEventCtor;
    }
    if (type === "input" || type === "beforeinput") return InputEvent as unknown as AnyEventCtor;
    if (type === "copy" || type === "cut" || type === "paste") return ClipboardEvent as unknown as AnyEventCtor;
    if (type === "wheel") return WheelEvent as unknown as AnyEventCtor;
    if (type.startsWith("composition")) return CompositionEvent as unknown as AnyEventCtor;
    if (type.startsWith("animation")) return AnimationEvent as unknown as AnyEventCtor;
    if (type.startsWith("transition")) return TransitionEvent as unknown as AnyEventCtor;
    if (type === "toggle" || type === "beforetoggle") return ToggleEvent as unknown as AnyEventCtor;
    return Event as unknown as AnyEventCtor;
  }

  /** Build a trusted, typed platform event for `type` carrying `init`. */
  function platformEvent(type: string, init?: Record<string, unknown>, trusted = true): GuestEvent {
    const EventClass = classForEventType(type);
    const eventInit = EventClass === TouchEvent || EventClass === MouseEvent || EventClass.prototype instanceof MouseEvent
      ? { view: options.windowEventTarget?.(), ...init }
      : init;
    const evt = new EventClass(type, eventInit ?? {});
    evt._setTrusted(trusted);
    return evt as unknown as GuestEvent;
  }

  function activationClick(trusted: boolean): GuestEvent {
    return platformEvent("click", {
      bubbles: true, cancelable: true, composed: true, pointerId: -1,
    }, trusted);
  }

  // -----------------------------------------------------------------------
  // Focus machinery (UI Events §focus + HTML §6.5)
  // -----------------------------------------------------------------------

  let focusedId: NodeId | null = null;
  let focusVisibleNow = false;
  // Selectors :focus-visible modality. A non-modifier key sets it; a pointer
  // press clears it. Script focus() matches only while this is set (text
  // controls always match, so the caret stays visible).
  let hadKeyboardEvent = true;
  // HTML sequential focus navigation starting point. A click on content that
  // is not itself a tab stop records that node so the next Tab continues
  // after it instead of jumping back to the first control.
  let sequentialFocusStart: NodeId | null = null;
  let keyboardScrollStart: NodeId | null = null;
  const MODIFIER_KEYS = new Set(["Shift", "Control", "Alt", "Meta", "OS", "Hyper"]);
  const docToken = Symbol("document-focus");
  const focusGroup = options.focusGroup ?? { systemFocus: true, owner: docToken };
  /** iframe element → child document token, so focusing the frame moves focus in. */
  const iframeFocusTokens = new Map<NodeId, symbol>();
  let composition: {
    id: NodeId; prefix: string; suffix: string; text: string;
    original?: { value: string; selection: TextSelection; generation: object | undefined };
  } | null = null;
  let activeId: NodeId | null = null;
  let hoverId: NodeId | null = null;

  const elementAttr = (id: NodeId, name: string): string | undefined =>
    session.dom.nodes.get(id)?.attrs?.get(name);

  const hasElementAttr = (id: NodeId, name: string): boolean =>
    elementAttr(id, name) !== undefined;

  /** Text-editing controls — the subset that can receive inserted text and
   * always renders `:focus-visible` per the UA heuristic. */
  const isTextEditingControl = (id: NodeId): boolean => {
    const tag = session.dom.nodes.get(id)?.tag;
    return tag === "textarea" || (tag === "input" &&
      !["checkbox", "radio", "submit", "reset", "button", "image", "file", "hidden", "range", "color"]
        .includes((elementAttr(id, "type") ?? "text").toLowerCase()));
  };

  function isContentEditingHost(id: NodeId): boolean {
    const value = elementAttr(id, "contenteditable")?.toLowerCase();
    return value === "" || value === "true" || value === "plaintext-only";
  }

  function showsFocusOnPointer(id: NodeId): boolean {
    return isTextEditingControl(id) || isContentEditingHost(id);
  }

  /** HTML §"focusable area": natively focusable tags + valid tabindex. */
  function isFocusCandidate(id: NodeId): boolean {
    const node = session.dom.nodes.get(id);
    if (node === undefined || node.kind !== "element") return false;
    if (!isConnectedToDocument(session.dom, id)) return false;
    // `inert` subtrees and `hidden` elements cannot take focus.
    if (hasElementAttr(id, "inert") || hasElementAttr(id, "hidden")) return false;
    const tabindex = elementAttr(id, "tabindex");
    if (tabindex !== undefined && /^[+-]?\d+$/.test(tabindex.trim())) {
      return !hasElementAttr(id, "disabled");
    }
    const tag = node.tag ?? "";
    switch (tag) {
      case "a": case "area":
        return hasElementAttr(id, "href");
      case "button":
      case "select":
      case "textarea":
        return !hasElementAttr(id, "disabled");
      case "input": {
        const t = (elementAttr(id, "type") ?? "text").toLowerCase();
        return t !== "hidden" && !hasElementAttr(id, "disabled");
      }
      case "iframe":
        return true;
      case "audio": case "video":
        return hasElementAttr(id, "controls");
      case "body": case "html":
        return true;
      default:
        return isContentEditingHost(id) && !hasElementAttr(id, "disabled");
    }
  }

  function isFocusable(id: NodeId): boolean {
    if (!isFocusCandidate(id)) return false;
    const visibility = styleOf(id)?.["visibility"];
    if (visibility === "hidden" || visibility === "collapse") return false;
    for (let node: NodeId | null = id; node !== null; node = shadowParentOf(node)) {
      if (hasElementAttr(node, "inert") || styleOf(node)?.display === "none") return false;
    }
    return true;
  }

  function setTextValue(id: NodeId, v: string): void {
    // Setting the value IDL marks dirty (so defaultValue writes stop
    // tracking it) and resets the caret to end (HTML §4.10.19.3).
    if (controlValue(id) !== v) {
      textHistory.endTyping();
      patchControl(id, { value: v, valueDirty: true, selStart: v.length, selEnd: v.length, selDir: "none", historyGeneration: {} });
    } else {
      patchControl(id, { value: v, valueDirty: true, selStart: v.length, selEnd: v.length });
    }
  }

  /**
   * Move focus (UI Events §5.3.1 event order): blur → focusout on the old
   * element, then focus → focusin on the new. `visible` feeds
   * `:focus-visible` — keyboard navigation, autofocus, text controls, and
   * script focus() after the user has used the keyboard. A pointer press
   * clears that modality, so a later script focus() on a button does not match.
   */
  function claimDocumentFocus(id: NodeId): void {
    focusGroup.systemFocus = true;
    const child = session.dom.nodes.get(id)?.tag === "iframe" ? iframeFocusTokens.get(id) : undefined;
    focusGroup.owner = child ?? docToken;
  }

  function setFocused(id: NodeId | null, visible: boolean): void {
    // Blur commits an open IME session (UI Events: composition ends when
    // focus leaves the editing host) before blur/focus events.
    if (id !== focusedId && composition !== null) compositionEnd();
    if (id !== null) claimDocumentFocus(id);
    if (id === focusedId) {
      if (id !== null && visible !== focusVisibleNow) {
        focusVisibleNow = visible;
        session.setUiState({ focusVisible: visible });
      }
      return;
    }
    const oldId = focusedId;
    textHistory.endTyping();
    if (oldId !== null && session.dom.nodes.has(oldId)) {
      if (validationFor === oldId) hideValidationBubble();
      const rel = id !== null && session.dom.nodes.has(id) ? makeElementCached(id) : null;
      dispatch(oldId, platformEvent("blur", { bubbles: false, cancelable: false, relatedTarget: rel }));
      dispatch(oldId, platformEvent("focusout", { bubbles: true, cancelable: false, relatedTarget: rel }));
    }
    focusedId = id;
    focusVisibleNow = id !== null && visible;
    session.setUiState(id !== null
      ? { focus: id, focusVisible: focusVisibleNow }
      : { focus: undefined, focusVisible: false });
    if (id !== null) {
      const rel = oldId !== null && session.dom.nodes.has(oldId) ? makeElementCached(oldId) : null;
      dispatch(id, platformEvent("focus", { bubbles: false, cancelable: false, relatedTarget: rel }));
      dispatch(id, platformEvent("focusin", { bubbles: true, cancelable: false, relatedTarget: rel }));
    }
    syncSuggestions(id);
  }

  /** Focus may move during a mousedown's default action (UI Events §5.2.2.1).
   * `preventDefault()` on mousedown suppresses it — browsers key off that. */
  function nodeInside(node: NodeId, ancestor: NodeId): boolean {
    let cur: NodeId | null = session.dom.nodes.get(node)?.parent ?? null;
    while (cur !== null) {
      if (cur === ancestor) return true;
      cur = session.dom.nodes.get(cur)?.parent ?? null;
    }
    return false;
  }

  function focusFromPointer(targetId: NodeId): void {
    // Remember the click even when focus lands on an ancestor (or <body>).
    // Tab then searches from this node, not from the start of the document.
    sequentialFocusStart = targetId;
    keyboardScrollStart = targetId;
    let cur: NodeId | null = targetId;
    while (cur !== null) {
      if (isFocusable(cur)) {
        if (cur === targetId) sequentialFocusStart = null;
        setFocused(cur, showsFocusOnPointer(cur));
        return;
      }
      cur = session.dom.nodes.get(cur)?.parent ?? null;
    }
    // Chrome moves focus to nothing when a mousedown lands on unfocusable
    // content — a plain-div click blurs the old field.
    setFocused(null, false);
  }

  /** Insert `text` into the focused editable control via the input-event
   * pipeline (beforeinput cancelable → mutate → input). Returns false when
   * the element can't take text. */
  function insertText(id: NodeId, data: string, inputType = "insertText"): boolean {
    const node = session.dom.nodes.get(id);
    if (node === undefined || !isTextEditingControl(id) || controlDisabled(id) || hasElementAttr(id, "readonly")) return false;
    const text = node.tag === "textarea" ? data.replace(/\r\n?/g, "\n") : data.replace(/[\r\n]/g, "");
    if (text === "") return false;
    applyTextInput(id, text, inputType, () => {
      const value = controlValue(id);
      const { start, end, dir } = selOf(id);
      const caret = start + text.length;
      const direction = start === end && dir === "none" ? "none" : "forward";
      return { value: value.slice(0, start) + text + value.slice(end), selection: { start: caret, end: caret, direction } };
    });
    return true;
  }

  let pendingCut: { readonly id: string; readonly apply: () => void } | null = null;

  function uiClipboard(action: "copy" | "cut" | "paste", text: string): { text: string | null; cutId: string | null } {
    pendingCut = null;
    textHistory.endTyping();
    const focused = focusedId;
    const target = focused ?? idFromWrapper(document.body) ?? session.dom.root;
    const clipboard = clipboardTransfer(action === "paste" ? text : null);
    let allowed: boolean;
    let replacement: string | null;
    try {
      allowed = dispatch(target, platformEvent(action, {
        bubbles: true, cancelable: true, composed: true, clipboardData: clipboard.transfer,
      }));
    } finally {
      replacement = clipboard.close();
    }
    if (!allowed) return { text: replacement, cutId: null };
    if (action === "copy") return { text: selectedText() || null, cutId: null };
    if (action === "paste") {
      if (focused !== null && focused === focusedId) insertText(focused, text, "insertFromPaste");
      return { text: null, cutId: null };
    }
    if (focused === null || !canCut(focused)) return { text: null, cutId: null };
    const value = controlValue(focused);
    const { start, end } = selOf(focused);
    if (start === end) return { text: null, cutId: null };
    const id = randomUUID();
    pendingCut = {
      id,
      apply() {
        const isCurrent = (): boolean => {
          if (!canCut(focused) || controlValue(focused) !== value) return false;
          const selection = selOf(focused);
          return selection.start === start && selection.end === end;
        };
        if (!isCurrent()) return;
        applyTextInput(focused, null, "deleteByCut", () => isCurrent() ? {
          value: value.slice(0, start) + value.slice(end), selection: { start, end: start, direction: "forward" },
        } : undefined);
      },
    };
    return { text: value.slice(start, end), cutId: id };
  }

  function canCut(id: NodeId): boolean {
    const node = session.dom.nodes.get(id);
    return id === focusedId && node !== undefined && session.isDocumentAttached(id) && isTextEditingControl(id) &&
      inputTypeOf(node) !== "password" && !controlDisabled(id) && !hasElementAttr(id, "readonly");
  }

  function finishCut(id: string, written: boolean): boolean {
    if (pendingCut?.id !== id) return false;
    const cut = pendingCut;
    pendingCut = null;
    if (written) cut.apply();
    return true;
  }

  interface TextEdit {
    readonly value: string;
    readonly selection?: { readonly start: number; readonly end: number; readonly direction?: "none" | "forward" | "backward" };
  }

  function editText(id: NodeId, value: string, data: string | null, inputType: string, selection?: TextEdit["selection"]): void {
    applyTextInput(id, data, inputType, () => ({ value, ...(selection === undefined ? {} : { selection }) }));
  }

  function applyTextInput(id: NodeId, data: string | null, inputType: string, change: () => TextEdit | undefined,
                          recordHistory = true): void {
    verticalCaret = undefined;
    const details = { bubbles: true, composed: true, data, inputType };
    if (!dispatch(id, platformEvent("beforeinput", { ...details, cancelable: true }))) return;
    if (recordHistory) markTouched(id);
    const edit = change();
    if (edit === undefined) return;
    const value = controlValue(id);
    const before = editSelection(id);
    const after: TextSelection = {
      start: edit.selection?.start ?? edit.value.length,
      end: edit.selection?.end ?? edit.value.length,
      direction: edit.selection?.direction ?? "none",
    };
    if (recordHistory) {
      textHistory.record(id, nodeState.get(id)?.historyGeneration, value, edit.value, before, after, inputType === "insertText");
    }
    if (recordHistory || value !== edit.value || before.start !== after.start ||
        before.end !== after.end || before.direction !== after.direction) {
      if (!recordHistory) markTouched(id);
      patchControl(id, { value: edit.value, valueDirty: true, selStart: after.start, selEnd: after.end, selDir: after.direction });
      mutations += 1;
    }
    dispatch(id, platformEvent("input", details));
    if (focusedId === id && listDatalist(id) !== null) renderSuggestions(id);
  }

  function replayTextEdit(redo: boolean): void {
    const edit = textHistory.replay(redo);
    if (edit === undefined) return;
    const id = edit.target;
    const attached = (): boolean => session.isDocumentAttached(id) && isTextEditingControl(id);
    if (!attached()) {
      edit.commit();
      return;
    }
    applyTextInput(id, null, redo ? "historyRedo" : "historyUndo", () => {
      if (!attached()) return undefined;
      const replacement = () => canComposeText(id) ? edit.replace(controlValue(id), nodeState.get(id)?.historyGeneration) : undefined;
      let change = replacement();
      if (change !== undefined && focusedId !== id && isFocusable(id)) {
        setFocused(id, true);
        change = replacement();
      }
      if (!attached() || !edit.commit()) return undefined;
      return change ?? { value: controlValue(id), selection: editSelection(id) };
    }, false);
  }

  const editingKeyCodes = new Map([
    ["ArrowLeft", 37], ["ArrowUp", 38], ["ArrowRight", 39], ["ArrowDown", 40], ["Delete", 46],
    ["Home", 36], ["End", 35], ["Backspace", 8], ["Tab", 9], ["Enter", 13],
  ]);
  let verticalCaret: { readonly id: NodeId; readonly offset: number; readonly inline: number; readonly value: string } | undefined;

  function adjacentGrapheme(value: string, offset: number, direction: -1 | 1): number {
    const part = segmentGraphemes(value).containing(direction < 0 ? offset - 1 : offset);
    return part === undefined ? offset : direction < 0 ? part.index : part.index + part.segment.length;
  }

  function deleteFromControl(id: NodeId, direction: -1 | 1): boolean {
    if (!isTextEditingControl(id) || controlDisabled(id) || hasElementAttr(id, "readonly")) return false;
    applyTextInput(id, null, direction < 0 ? "deleteContentBackward" : "deleteContentForward", () => {
      const value = controlValue(id);
      const { start, end, dir } = selOf(id);
      const from = start === end && direction < 0 ? adjacentGrapheme(value, start, -1) : start;
      const to = start === end && direction > 0 ? adjacentGrapheme(value, end, 1) : end;
      if (from === to) return undefined;
      const selection: TextEdit["selection"] = {
        start: from, end: from, direction: start !== end || dir !== "none" ? "forward" : "none",
      };
      return { value: value.slice(0, from) + value.slice(to), selection };
    });
    return true;
  }

  function adjacentControlLine(id: NodeId, value: string, offset: number, direction: -1 | 1): number {
    const run = placementOf(layoutForRange(), id)?.fragment.controlText?.run;
    const ranges = run?.advanceAxis === "y" ? undefined : run?.ranges;
    const caret = ranges?.rectangles(offset, offset, false)[0];
    if (caret === undefined || ranges === undefined) return offset;
    const inline = verticalCaret?.id === id && verticalCaret.offset === offset && verticalCaret.value === value
      ? verticalCaret.inline : caret.x;
    let nearestLine = Infinity;
    let nearestInline = Infinity;
    let next = direction < 0 ? 0 : value.length;
    for (const { rect, start, end, reverse } of ranges) {
      const lineDistance = (rect.y - caret.y) * direction;
      if (lineDistance <= 0 || lineDistance > nearestLine) continue;
      const first = Math.abs(rect.x - inline);
      const last = Math.abs(rect.x + rect.width - inline);
      const distance = Math.min(first, last);
      if (lineDistance === nearestLine && distance >= nearestInline) continue;
      nearestLine = lineDistance;
      nearestInline = distance;
      next = (last < first) !== reverse ? end : start;
    }
    verticalCaret = { id, offset: next, inline, value };
    return next;
  }

  function moveControlCaret(id: NodeId, key: string, extend: boolean): void {
    if (!isTextEditingControl(id) || controlDisabled(id)) return;
    const horizontal = key === "ArrowLeft" || key === "ArrowRight";
    if (!horizontal && ((key !== "ArrowUp" && key !== "ArrowDown") || session.dom.nodes.get(id)?.tag !== "textarea")) return;
    const selection = selOf(id);
    const backward = selection.dir === "backward";
    const anchor = backward ? selection.end : selection.start;
    const focus = backward ? selection.start : selection.end;
    const value = controlValue(id);
    let next: number;
    if (horizontal) {
      const rtl = styleOf(id)?.["direction"] === "rtl";
      const direction = (key === "ArrowRight") !== rtl ? 1 : -1;
      next = !extend && selection.start !== selection.end
        ? direction < 0 ? selection.start : selection.end
        : adjacentGrapheme(value, focus, direction);
    } else {
      next = adjacentControlLine(id, value, focus, key === "ArrowUp" ? -1 : 1);
    }
    const base = extend ? anchor : next;
    patchControl(id, {
      selStart: Math.min(base, next), selEnd: Math.max(base, next),
      selDir: next === base ? "none" : next < base ? "backward" : "forward",
    });
  }

  const compositionTarget = (): NodeId => focusedId ?? session.dom.root;

  const canComposeText = (id: NodeId): boolean =>
    isTextEditingControl(id) && !controlDisabled(id) && !hasElementAttr(id, "readonly");

  /** UI Events compositionstart. Canceling it aborts the session. */
  function compositionStart(): void {
    if (composition !== null) compositionEnd();
    textHistory.endTyping();
    const id = compositionTarget();
    const editable = canComposeText(id);
    const value = editable ? controlValue(id) : "";
    const selection = editSelection(id);
    const { start, end } = selection;
    const original = editable ? { value, selection, generation: nodeState.get(id)?.historyGeneration } : undefined;
    const state = {
      id, prefix: value.slice(0, start), suffix: value.slice(end), text: value.slice(start, end),
      ...(original === undefined ? {} : { original }),
    };
    composition = state;
    const allowed = dispatch(id, platformEvent("compositionstart", {
      bubbles: true, cancelable: true, composed: true, data: state.text,
    }));
    if (!allowed && composition === state) composition = null;
  }

  function compositionUpdate(data: string, selection?: { start: number; end: number }): void {
    const state = composition;
    if (state === null) return;
    const { id, prefix, suffix } = state;
    if (canComposeText(id)) patchControl(id, { selStart: prefix.length, selEnd: prefix.length + state.text.length });
    dispatch(id, platformEvent("compositionupdate", {
      bubbles: true, cancelable: false, composed: true, data,
    }));
    if (composition !== state) return;
    if (!canComposeText(id)) {
      state.text = data;
      return;
    }
    const init = { bubbles: true, composed: true, data, inputType: "insertCompositionText", isComposing: true };
    dispatch(id, platformEvent("beforeinput", init));
    if (composition !== state || !isConnectedToDocument(session.dom, id)) return;
    state.text = data;
    const end = prefix.length + Math.max(0, Math.min(data.length, selection?.end ?? data.length));
    const start = prefix.length + Math.max(0, Math.min(end - prefix.length, selection?.start ?? data.length));
    patchControl(id, { value: prefix + data + suffix, valueDirty: true, selStart: start, selEnd: end, selDir: "none" });
    markTouched(id);
    mutations += 1;
    dispatch(id, platformEvent("input", { ...init, data: data === "" ? null : data }));
  }

  function compositionEnd(data?: string): void {
    const state = composition;
    if (state === null) return;
    const previousLength = state.text.length;
    if (data !== undefined) compositionUpdate(data);
    if (composition !== state) return;
    composition = null;
    const original = state.original;
    if (original !== undefined && canComposeText(state.id) &&
        nodeState.get(state.id)?.historyGeneration === original.generation) {
      const { start, direction } = original.selection;
      const before: TextSelection = data === undefined ? original.selection : {
        start, end: Math.min(start + previousLength, original.value.length),
        direction: direction === "none" ? "none" : "forward",
      };
      textHistory.record(state.id, original.generation, original.value, controlValue(state.id),
        before, editSelection(state.id), false);
    }
    dispatch(state.id, platformEvent("compositionend", {
      bubbles: true, cancelable: false, composed: true, data: state.text,
    }));
  }

  // -----------------------------------------------------------------------
  // UI input sequences (UI Events §5) — the host's event-synthesis surface.
  // -----------------------------------------------------------------------

  type PointerInit = {
    button?: number; buttons?: number;
    clientX?: number; clientY?: number; screenX?: number; screenY?: number;
    ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean;
    pointerId?: number; pointerType?: string; isPrimary?: boolean;
    pressure?: number; tangentialPressure?: number; tiltX?: number; tiltY?: number; twist?: number;
    radiusX?: number; radiusY?: number; rotationAngle?: number;
  };

  const pointerInit = (raw: Record<string, unknown> | undefined, button: number, buttons: number): Record<string, unknown> => {
    const i = raw as PointerInit | undefined;
    return {
    bubbles: true, cancelable: true, composed: true,
    pointerId: i?.pointerId ?? (i?.pointerType === "pen" ? 2 : 1),
    pointerType: i?.pointerType ?? "mouse",
    isPrimary: i?.isPrimary ?? true,
    width: i?.pointerType === "touch" && buttons !== 0 ? (i.radiusX ?? 1) * 2 : 1,
    height: i?.pointerType === "touch" && buttons !== 0 ? (i.radiusY ?? 1) * 2 : 1,
    pressure: buttons !== 0 ? i?.pressure ?? 0.5 : 0,
    tangentialPressure: i?.tangentialPressure ?? 0,
    tiltX: i?.tiltX ?? 0,
    tiltY: i?.tiltY ?? 0,
    twist: i?.twist ?? 0,
    button, buttons,
    clientX: i?.clientX ?? 0, clientY: i?.clientY ?? 0,
    screenX: i?.screenX ?? i?.clientX ?? 0, screenY: i?.screenY ?? i?.clientY ?? 0,
    ctrlKey: i?.ctrlKey === true, shiftKey: i?.shiftKey === true,
    altKey: i?.altKey === true, metaKey: i?.metaKey === true,
    };
  };

  function pointerActivationInit(init: Record<string, unknown>): Record<string, unknown> {
    return { ...init, isPrimary: false, width: 1, height: 1, pressure: 0, tangentialPressure: 0, tiltX: 0, tiltY: 0, twist: 0 };
  }

  function setHover(id: NodeId | null): void {
    hoverId = id;
    session.setUiState({ hover: id ?? undefined });
  }

  function setActive(id: NodeId | null): void {
    activeId = id;
    session.setUiState({ active: id ?? undefined });
  }

  function pointerTarget(id: NodeId | null): NodeId | null {
    while (id !== null && session.dom.nodes.get(id)?.kind !== "element") {
      id = session.dom.nodes.get(id)?.parent ?? null;
    }
    return id;
  }

  let wheelRemainder: { container: NodeId; from: ScrollPosition; left: number; top: number } | undefined;

  function userScrollOverflow(style: Record<string, unknown> | null, axis: "overflowX" | "overflowY"): unknown {
    const value = style?.[axis];
    return value === undefined || value === "visible" ? style?.["overflow"] ?? value : value;
  }

  function allowsUserScroll(mode: unknown, viewport: boolean): boolean {
    return mode === "auto" || mode === "scroll" || viewport && mode !== "hidden" && mode !== "clip";
  }

  function blocksUserScrollChaining(mode: unknown, boundary: unknown, viewport: boolean): boolean {
    return (viewport || scrollsOnAxis(mode)) && (boundary === "contain" || boundary === "none");
  }

  function* userScrollChain(tree: FragmentTree, target: NodeId): Iterable<NodeId> {
    yield target;
    if (target === session.dom.root) return;
    yield* layoutAncestors(tree, target);
    yield session.dom.root;
  }

  function uiWheel(
    id: NodeId | null, dx: number, dy: number, init: Record<string, unknown>, painted: FragmentTree, dispatchEvent = true,
  ): readonly [number, number] | null {
    const target = pointerTarget(id) ?? rootElementId() ?? session.dom.root;
    const before = mutations;
    if (dispatchEvent) {
      const event = platformEvent("wheel", { ...pointerInit(init, 0, mouseDevice.press?.buttons ?? 0), deltaMode: 0, deltaX: dx, deltaY: dy });
      if (!dispatch(target, event) || init["ctrlKey"] === true) return null;
    }
    const tree = before === mutations ? painted : resolveLayoutTree();
    if (tree === null || !session.isDocumentAttached(target)) return null;
    const root = session.dom.root;
    const previous = wheelRemainder;
    wheelRemainder = undefined;
    for (const container of userScrollChain(tree, target)) {
      const viewport = container === root;
      if (!viewport && !isScrollportNode(container)) continue;
      const overflowSource = viewport ? tree.viewportOverflowSource ?? rootHtmlId() : container;
      const style = overflowSource === undefined ? null : styleOf(overflowSource);
      const overflowX = userScrollOverflow(style, "overflowX");
      const overflowY = userScrollOverflow(style, "overflowY");
      const from = readScroll(container);
      const continuing = previous?.container === container && previous.from.left === from.left && previous.from.top === from.top;
      const left = allowsUserScroll(overflowX, viewport) ? dx + (continuing ? previous.left : 0) : 0;
      const top = allowsUserScroll(overflowY, viewport) ? dy + (continuing ? previous.top : 0) : 0;
      const position = {
        left: from.left + left,
        top: from.top + top,
      };
      const clamp = (position: ScrollPosition): ScrollPosition => viewport
        ? clampDocumentScroll(position.left, position.top, tree) : clampScroll(container, position.top, position.left, tree);
      const next = clamp(position);
      const moved = from.left !== next.left || from.top !== next.top;
      const limit = moved || left === 0 && top === 0 ? next : clamp({
        left: from.left + Math.sign(left), top: from.top + Math.sign(top),
      });
      if (moved || limit.left !== from.left || limit.top !== from.top) {
        wheelRemainder = { container, from: next,
          left: Math.round(position.left) === next.left ? position.left - next.left : 0,
          top: Math.round(position.top) === next.top ? position.top - next.top : 0 };
      }
      if (moved) {
        interruptScroll(container);
        applyScroll(container, next);
        enqueueScrollEnd(container);
      }
      if (wheelRemainder !== undefined) return null;
      const html = viewport ? rootHtmlId() : undefined;
      const boundaryStyle = html === undefined ? style : styleOf(html);
      if (blocksUserScrollChaining(overflowX, boundaryStyle?.["overscrollBehaviorX"], viewport)) dx = 0;
      if (blocksUserScrollChaining(overflowY, boundaryStyle?.["overscrollBehaviorY"], viewport)) dy = 0;
      if (dx === 0 && dy === 0) return null;
    }
    return [dx, dy];
  }

  function documentHitCoordinates(x: unknown, y: unknown): { x: number; y: number } {
    const left = Number(x);
    const top = Number(y);
    if (!Number.isFinite(left) || !Number.isFinite(top)) throw new RealmTypeError("Coordinates must be finite");
    return { x: left, y: top };
  }

  function documentHitPoint(x: unknown, y: unknown): { x: number; y: number } | null {
    const { x: left, y: top } = documentHitCoordinates(x, y);
    const viewport = geometryViewport();
    if (left < 0 || top < 0 || left >= viewport.width || top >= viewport.height) return null;
    return { x: left + documentScrollX, y: top + documentScrollY };
  }

  function documentHitElement(id: NodeId | null, scopes: readonly NodeId[]): object | null {
    while (id !== null) {
      const node = session.dom.nodes.get(id);
      if (node?.kind === "element" && !node.tag?.startsWith("#")) {
        const root = enclosingShadowRootId(id);
        if (root === undefined || scopes.includes(root)) return makeElementCached(id);
        id = session.dom.nodes.get(root)?.parent ?? null;
      } else id = node?.parent ?? null;
    }
    return null;
  }

  const paintedHits = new WeakMap<FragmentTree, { x: number; y: number; revision: string; nodes: NodeId[] }>();
  function nodesAtPoint(tree: FragmentTree, point: { x: number; y: number }): readonly NodeId[] {
    const revision = `${session.geometryEpoch}/${session.uiEpoch}/${session.mediaEpoch}/${session.stylesheetRevision}/${scrollRevision}/${mutations}`;
    const saved = paintedHits.get(tree);
    if (saved?.x === point.x && saved.y === point.y && saved.revision === revision) return saved.nodes;
    const readStyle = (id: NodeId) => session.layoutCurrentStyle(tree, id) ?? styleOf(id) ?? session.computed(id);
    const nodes = hitTestPaintNodes(tree, readStyle, point.x, point.y, session.dom);
    if (nodes.length <= 256) paintedHits.set(tree, { ...point, revision, nodes });
    return nodes;
  }

  function hitElementAt(x: unknown, y: unknown, scopes: readonly NodeId[] = []): object | null {
    const point = documentHitPoint(x, y);
    if (point === null || document.documentElement === null) return null;
    const tree = resolveLayoutTree();
    if (tree !== null) {
      return documentHitElement(nodesAtPoint(tree, point)[0] ?? null, scopes) ?? document.documentElement;
    }
    return document.documentElement;
  }
  function hitElementsAt(x: unknown, y: unknown, scopes: readonly NodeId[] = []): object[] {
    const point = documentHitPoint(x, y);
    if (point === null || document.documentElement === null) return [];
    const elements: object[] = [];
    const tree = resolveLayoutTree();
    if (tree !== null) {
      for (const id of nodesAtPoint(tree, point)) {
        const element = documentHitElement(id, scopes);
        if (element !== null && element !== elements.at(-1)) elements.push(element);
      }
    }
    if (document.documentElement !== null && document.documentElement !== elements.at(-1)) elements.push(document.documentElement);
    return elements;
  }

  function shadowHitScopes(receiver: unknown): NodeId[] {
    const id = idFromWrapper(receiver);
    if (id === undefined || session.dom.nodes.get(id)?.tag !== "#shadow-root") throw new RealmTypeError("Expected a ShadowRoot");
    return eventScopes(id);
  }

  const detachedDocumentHitTesting = {
    caretPositionFromPoint(x: unknown, y: unknown, options?: unknown): null {
      documentHitCoordinates(x, y);
      caretShadowRoots(options);
      return null;
    },
    elementFromPoint(x: unknown, y: unknown): null {
      documentHitCoordinates(x, y);
      return null;
    },
    elementsFromPoint(x: unknown, y: unknown): object[] {
      documentHitCoordinates(x, y);
      return [];
    },
    getSelection(): null { return null; },
  };

  const pointerHover = new Map<number, NodeId>();
  function updateHover(target: NodeId | null, init: Record<string, unknown>, mouseOnly = false): void {
    const touchOnly = !mouseOnly && init["pointerType"] === "touch";
    const pointerId = Number(init["pointerId"]);
    const previous = mouseOnly ? hoverId : pointerHover.get(pointerId) ?? null;
    if (previous === target) return;
    const oldPath = previous === null ? [] : shadowPath(previous);
    const newPath = target === null ? [] : shadowPath(target);
    let oldEnd = oldPath.length;
    let newEnd = newPath.length;
    while (oldEnd > 0 && newEnd > 0 && oldPath[oldEnd - 1] === newPath[newEnd - 1]) {
      oldEnd -= 1;
      newEnd -= 1;
    }
    if (!mouseOnly) {
      if (target === null) pointerHover.delete(pointerId);
      else pointerHover.set(pointerId, target);
    }
    if (!touchOnly) setHover(target);
    const boundaryInit = { ...init, bubbles: false, cancelable: false, composed: false };
    for (const family of mouseOnly ? ["mouse"] : touchOnly ? ["pointer"] : ["pointer", "mouse"]) {
      if (previous !== null) {
        dispatch(previous, platformEvent(family + "out", init), target ?? undefined);
        for (const id of oldPath.slice(0, oldEnd)) {
          if (session.dom.nodes.get(id)?.kind === "element") {
            dispatch(id, platformEvent(family + "leave", boundaryInit), target ?? undefined);
          }
        }
      }
      if (target !== null) {
        dispatch(target, platformEvent(family + "over", init), previous ?? undefined);
        for (const id of newPath.slice(0, newEnd).reverse()) {
          if (session.dom.nodes.get(id)?.kind === "element") {
            dispatch(id, platformEvent(family + "enter", boundaryInit), previous ?? undefined);
          }
        }
      }
    }
  }

  interface PointerPress {
    readonly target: NodeId;
    readonly button: number;
    readonly buttons: number;
    mouse: boolean;
    readonly picked: ReturnType<typeof suggestionValueOf>;
    selection?: { readonly node: NodeId; readonly offset: number; readonly control: boolean };
  }
  interface PointerCaptureState {
    pending: NodeId | null;
    current: NodeId | null;
  }
  interface PointerDevice {
    id: number | null;
    press: PointerPress | null;
    capture: PointerCaptureState;
  }

  const createDevice = (): PointerDevice => ({ id: null, press: null, capture: { pending: null, current: null } });
  const mouseDevice = createDevice();
  const penDevice = createDevice();
  const deviceFor = (init?: Record<string, unknown>): PointerDevice => init?.["pointerType"] === "pen" ? penDevice : mouseDevice;
  const anyPressed = (): boolean => mouseDevice.press !== null || penDevice.press !== null;

  function processPointerCapture(init: Record<string, unknown>, hitTarget: NodeId | null, capture = deviceFor(init).capture): NodeId | null {
    if (capture.pending !== null && !session.isDocumentAttached(capture.pending)) capture.pending = null;
    const previous = capture.current;
    const next = capture.pending;
    if (previous === next) return next;
    const captureInit = { ...init, cancelable: false };
    if (previous !== null) {
      const target = session.isDocumentAttached(previous) ? previous : session.dom.root;
      dispatch(target, platformEvent("lostpointercapture", captureInit));
    }
    capture.current = next !== null && session.isDocumentAttached(next) ? next : null;
    updateHover(capture.current ?? hitTarget, init["pointerType"] === "touch" ? init : { ...init, button: -1 });
    if (capture.current !== null) dispatch(capture.current, platformEvent("gotpointercapture", captureInit));
    return capture.current !== null && session.isDocumentAttached(capture.current) ? capture.current : null;
  }

  function uiPointerMove(id: NodeId | null, init?: Record<string, unknown>): void {
    if (init?.["pointerType"] === "touch") {
      moveTouch(pointerTarget(id), init);
      return;
    }
    const device = deviceFor(init);
    const pointerPress = device.press;
    const pi = pointerInit(init, -1, pointerPress?.buttons ?? 0);
    device.id = Number(pi["pointerId"]);
    const hitTarget = pointerTarget(id);
    const targetId = processPointerCapture(pi, hitTarget) ?? hitTarget;
    updateHover(targetId, pi);
    if (targetId === null) return;
    const samples = (raw: unknown): Record<string, unknown>[] | undefined => {
      if (!Array.isArray(raw) || raw.length === 0) return undefined;
      return raw.map((sample) => {
        const s = typeof sample === "object" && sample !== null ? sample as Record<string, unknown> : {};
        return { ...pi, ...s, bubbles: false, cancelable: false };
      });
    };
    const coalesced = samples(init?.["coalesced"]);
    const predicted = samples(init?.["predicted"]);
    const moveAllowed = dispatch(targetId, platformEvent("pointermove", {
      ...pi,
      ...(coalesced !== undefined ? { coalescedEvents: coalesced } : {}),
      ...(predicted !== undefined ? { predictedEvents: predicted } : {}),
    }));
    const mouseAllowed = pointerPress?.mouse !== false && dispatch(targetId, platformEvent("mousemove", { ...pi, button: 0 }));
    const anchor = pointerPress?.selection;
    if (!moveAllowed || !mouseAllowed || anchor === undefined) return;
    if (anchor.control) {
      const caret = init?.["caret"];
      if (hitTarget === anchor.node && focusedId === anchor.node && typeof caret === "number") {
        setControlSelection(anchor.node, anchor.offset, caret);
      }
    } else {
      const end = selectableTextAt(init);
      if (end !== null) setPointerDocumentSelection(anchor.node, anchor.offset, end.node, end.offset);
    }
  }

  /** A full primary/secondary button click sequence ending in click or
   * auxclick. Right-button context menus ride {@link uiContextMenu}. */
  function notePointer(): void {
    hadKeyboardEvent = false;
    verticalCaret = undefined;
    textHistory.endTyping();
  }

  /** A typing key (not a modifier alone) records keyboard modality and
   * draws the ring on whatever is already focused. */
  function noteKeyboard(key: string): void {
    if (MODIFIER_KEYS.has(key)) return;
    hadKeyboardEvent = true;
    if (focusedId !== null) setFocused(focusedId, true);
  }

  function beginPointerPress(targetId: NodeId, init?: Record<string, unknown>): void {
    options.userActivation?.();
    notePointer();
    const picked = suggestionValueOf(targetId);
    if (picked !== null) pickingSuggestion = true;
    const button = typeof init?.["button"] === "number" ? init["button"] : 0;
    const buttons = button === 1 ? 4 : button === 2 ? 2 : 1 << button;
    const downInit = pointerInit(init, button, buttons);
    const device = deviceFor(init);
    device.id = Number(downInit["pointerId"]);
    const caret = init?.["caret"];
    const priorSelection = button === 0 && typeof caret === "number" && Number.isFinite(caret) && isTextEditingControl(targetId)
      ? selOf(targetId) : undefined;
    updateHover(targetId, pointerInit(init, -1, 0));
    const press: PointerPress = { target: targetId, button, buttons, mouse: true, picked };
    device.press = press;
    press.mouse = dispatch(targetId, platformEvent("pointerdown", downInit));
    const allowed = press.mouse && dispatch(targetId, platformEvent("mousedown", downInit));
    if (allowed && picked === null) {
      focusFromPointer(targetId);
      if (focusedId === targetId && priorSelection !== undefined && typeof caret === "number") {
        const selection = selOf(targetId);
        if (selection.start === priorSelection.start && selection.end === priorSelection.end && selection.dir === priorSelection.dir) {
          const offset = Math.max(0, Math.min(Math.trunc(caret), controlValue(targetId).length));
          showControlSelection(targetId);
          setControlSelection(targetId, offset, offset);
          press.selection = { node: targetId, offset, control: true };
        }
      } else if (button === 0) {
        const start = selectableTextAt(init);
        if (start !== null && dispatch(targetId, platformEvent("selectstart", { bubbles: true, cancelable: true }))) {
          setPointerDocumentSelection(start.node, start.offset, start.node, start.offset);
          press.selection = { ...start, control: false };
        }
      }
    }
    setActive(targetId);
    if (button === 2) dispatch(targetId, platformEvent("contextmenu", pointerActivationInit(downInit)));
  }

  function finishPointerPress(targetId: NodeId | null, press: PointerPress, init?: Record<string, unknown>): void {
    const upInit = pointerInit(init, press.button, 0);
    const captured = processPointerCapture(upInit, targetId);
    const releaseTarget = captured ?? targetId;
    if (releaseTarget !== null) {
      dispatch(releaseTarget, platformEvent("pointerup", upInit));
      if (press.mouse) dispatch(releaseTarget, platformEvent("mouseup", upInit));
    }
    deviceFor(init).capture.pending = null;
    processPointerCapture(upInit, releaseTarget);
    setActive(null);
    pickingSuggestion = false;
    const suggestion = releaseTarget === press.target ? press.picked : null;
    if (releaseTarget !== null && (suggestion !== null ||
        (session.isDocumentAttached(releaseTarget) && (captured !== null || session.isDocumentAttached(press.target))))) {
      const pressPath = captured !== null || releaseTarget === press.target ? undefined : new Set(shadowPath(press.target));
      const clickTarget = pressPath === undefined ? releaseTarget : shadowPath(releaseTarget).find((id) => pressPath.has(id));
      const clickInit = pointerActivationInit(upInit);
      if (clickTarget !== undefined && press.button === 0) {
        if (!controlDisabled(clickTarget) && dispatch(clickTarget, platformEvent("click", clickInit)) && press.picked === null) {
          runActivationBehavior(clickTarget);
        }
      } else if (clickTarget !== undefined) dispatch(clickTarget, platformEvent("auxclick", clickInit));
      if (suggestion !== null) commitSuggestion(suggestion);
    }
    if (captured !== null) updateHover(targetId, { ...upInit, button: -1 });
  }

  interface TouchGesture {
    readonly target: NodeId;
    readonly origin: Touch;
    readonly directions: readonly [number, number];
    readonly primary: boolean;
    readonly capture: PointerCaptureState;
    sample: Touch;
    pan: "x" | "y" | null;
    moved: boolean;
    canCancel: boolean;
    skipCompatibility: boolean;
    preventPan: boolean;
    multiple: boolean;
    pointerActive: boolean;
  }
  const touchGestures = new Map<number, TouchGesture>();
  const touchSlop = 15;

  function touchDirections(target: NodeId): readonly [number, number] {
    const tree = resolveLayoutTree();
    if (tree === null) return [0, 0];
    const limits = [3, 3];
    const found = [false, false];
    for (const node of userScrollChain(tree, target)) {
      const viewport = node === session.dom.root;
      const source = viewport ? rootHtmlId() : node;
      const style = source === undefined ? null : styleOf(source);
      const action = style?.["touchAction"];
      const actions = new Set(typeof action === "string" ? action.split(" ") : ["auto"]);
      const both = actions.has("auto") || actions.has("manipulation");
      const permitted = [
        both || actions.has("pan-x") ? 3 : Number(actions.has("pan-left")) | (Number(actions.has("pan-right")) << 1),
        both || actions.has("pan-y") ? 3 : Number(actions.has("pan-up")) | (Number(actions.has("pan-down")) << 1),
      ];
      for (const [index, overflow] of ["overflowX", "overflowY"].entries()) {
        if (found[index]) continue;
        limits[index] = limits[index]! & permitted[index]!;
        const mode = userScrollOverflow(style, overflow === "overflowX" ? "overflowX" : "overflowY");
        found[index] = viewport || isScrollportNode(node) && allowsUserScroll(mode, false);
      }
      if (found[0] && found[1]) break;
    }
    return [limits[0]!, limits[1]!];
  }

  function touchSample(target: NodeId, init: PointerInit, previous?: Touch): Touch {
    const x = init.clientX ?? previous?.clientX ?? 0;
    const y = init.clientY ?? previous?.clientY ?? 0;
    return new Touch({
      target: makeElementCached(target), identifier: init.pointerId ?? previous?.identifier ?? 3,
      clientX: x, clientY: y, screenX: init.screenX ?? x, screenY: init.screenY ?? y,
      pageX: x + documentScrollX, pageY: y + documentScrollY,
      radiusX: init.radiusX ?? previous?.radiusX ?? 1, radiusY: init.radiusY ?? previous?.radiusY ?? 1,
      force: init.pressure ?? previous?.force ?? 1, rotationAngle: init.rotationAngle ?? previous?.rotationAngle ?? 0,
    });
  }

  function touchPointer(gesture: TouchGesture, button: number, buttons: number): Record<string, unknown> {
    const { sample, primary } = gesture;
    return pointerInit({
      pointerType: "touch", pointerId: sample.identifier, clientX: sample.clientX, clientY: sample.clientY,
      screenX: sample.screenX, screenY: sample.screenY, pressure: sample.force,
      radiusX: sample.radiusX, radiusY: sample.radiusY, isPrimary: primary,
    }, button, buttons);
  }

  function dispatchTouch(gesture: TouchGesture, type: string, input?: PointerInit): boolean {
    const changed = [gesture.sample];
    const active = [...touchGestures.values()];
    return dispatch(gesture.target, platformEvent(type, {
      bubbles: true, composed: true, cancelable: type !== "touchcancel" && gesture.canCancel,
      touches: active.map(contact => contact.sample),
      targetTouches: active.filter(contact => contact.target === gesture.target).map(contact => contact.sample),
      changedTouches: changed,
      altKey: input?.altKey, ctrlKey: input?.ctrlKey, metaKey: input?.metaKey, shiftKey: input?.shiftKey,
    }));
  }

  function beginTouch(target: NodeId, init: PointerInit): void {
    const sample = touchSample(target, init);
    const primary = touchGestures.size === 0;
    for (const contact of touchGestures.values()) contact.multiple = true;
    const gesture: TouchGesture = {
      target, sample, origin: sample, directions: touchDirections(target), pan: null, moved: false,
      primary, capture: { pending: null, current: null },
      canCancel: true, skipCompatibility: false, preventPan: false, multiple: !primary, pointerActive: true,
    };
    touchGestures.set(sample.identifier, gesture);
    const down = touchPointer(gesture, 0, 1);
    notePointer();
    updateHover(target, down);
    gesture.capture.pending = target;
    gesture.skipCompatibility = !dispatch(target, platformEvent("pointerdown", down));
    gesture.preventPan = !dispatchTouch(gesture, "touchstart", init);
    if (primary) setActive(target);
  }

  function releaseTouchPointer(gesture: TouchGesture, target: NodeId | null, init: Record<string, unknown>, cancel: boolean): void {
    const captured = processPointerCapture(init, target, gesture.capture) ?? target;
    if (captured !== null && session.isDocumentAttached(captured)) {
      dispatch(captured, platformEvent(cancel ? "pointercancel" : "pointerup", { ...init, cancelable: !cancel }));
    }
    gesture.capture.pending = null;
    processPointerCapture(init, null, gesture.capture);
    updateHover(null, init);
    if (gesture.primary) setActive(null);
    gesture.pointerActive = false;
  }

  function moveTouch(target: NodeId | null, init: PointerInit): void {
    const gesture = touchGestures.get(init.pointerId ?? 3);
    if (gesture === undefined) return;
    const prior = gesture.sample;
    const sample = touchSample(gesture.target, init, prior);
    gesture.sample = sample;
    const deltaX = gesture.origin.clientX - sample.clientX;
    const deltaY = gesture.origin.clientY - sample.clientY;
    const newMovement = !gesture.moved && Math.hypot(deltaX, deltaY) > touchSlop;
    gesture.moved ||= newMovement;
    if (gesture.pan === null) {
      const move = touchPointer(gesture, -1, 1);
      const recipient = processPointerCapture(move, target, gesture.capture) ?? target;
      updateHover(recipient, move);
      if (recipient !== null) dispatch(recipient, platformEvent("pointermove", move));
    }
    if (gesture.moved || gesture.preventPan) {
      const allowed = dispatchTouch(gesture, "touchmove", init);
      gesture.preventPan ||= !allowed;
      if (!gesture.preventPan) gesture.canCancel = false;
    }
    if (gesture.preventPan || gesture.multiple || !gesture.moved) return;
    if (newMovement) {
      const horizontal = Math.abs(deltaX) >= Math.abs(deltaY);
      const direction = (horizontal ? deltaX : deltaY) < 0 ? 1 : 2;
      if ((gesture.directions[horizontal ? 0 : 1] & direction) === 0) return;
      gesture.pan = horizontal ? "x" : "y";
      const cancel = { ...pointerInit({ pointerType: "touch", pointerId: sample.identifier, isPrimary: gesture.primary }, 0, 0), view: null };
      releaseTouchPointer(gesture, target, cancel, true);
    }
    if (gesture.pan === null) return;
    const tree = resolveLayoutTree();
    if (tree === null) return;
    const panX = gesture.pan === "x";
    const delta = panX ? deltaX : deltaY;
    const step = newMovement ? delta - Math.sign(delta) * touchSlop
      : panX ? prior.clientX - sample.clientX : prior.clientY - sample.clientY;
    uiWheel(gesture.target, panX ? step : 0, panX ? 0 : step, {}, tree, false);
  }

  function finishTouch(cancel: boolean, init?: PointerInit): void {
    const id = init?.pointerId ?? 3;
    const gesture = touchGestures.get(id);
    if (gesture === undefined) return;
    const up = touchPointer(gesture, 0, 0);
    if (gesture.pan === null) {
      if (!cancel) options.userActivation?.();
      releaseTouchPointer(gesture, gesture.target, up, cancel);
    }
    touchGestures.delete(id);
    const allowed = dispatchTouch(gesture, cancel ? "touchcancel" : "touchend", init);
    if (cancel || !allowed || gesture.preventPan || gesture.multiple || gesture.moved || !session.isDocumentAttached(gesture.target)) return;
    const { target } = gesture;
    updateHover(target, up, true);
    const click = { ...up, detail: 1 };
    if (!gesture.skipCompatibility) {
      dispatch(target, platformEvent("mousemove", up));
      if (dispatch(target, platformEvent("mousedown", { ...click, buttons: 1 }))) focusFromPointer(target);
      dispatch(target, platformEvent("mouseup", click));
    }
    if (!controlDisabled(target) && dispatch(target, platformEvent("click", pointerActivationInit(click)))) {
      runActivationBehavior(target);
    }
  }

  function uiPointerButton(id: NodeId | null, phase: "down" | "up" | "cancel", init?: Record<string, unknown>): void {
    const target = pointerTarget(id);
    if (init?.["pointerType"] === "touch") {
      if (phase === "down") {
        const point = documentHitPoint(Number(init?.["clientX"]), Number(init?.["clientY"]));
        const touchTarget = target ?? (point === null ? null : rootElementId() ?? null);
        if (touchTarget !== null && !touchGestures.has(Number(init["pointerId"] ?? 3))) beginTouch(touchTarget, init);
      } else finishTouch(phase === "cancel", init);
      return;
    }
    const device = deviceFor(init);
    if (phase === "down") {
      if (target !== null && device.press === null) beginPointerPress(target, init);
    } else if (device.press !== null) {
      const press = device.press;
      device.press = null;
      if (phase === "up") finishPointerPress(target, press, init);
      else {
        const pi = { ...pointerInit(init, -1, 0), cancelable: false };
        const canceled = processPointerCapture(pi, null) ?? press.target;
        if (session.isDocumentAttached(canceled)) dispatch(canceled, platformEvent("pointercancel", pi));
        deviceFor(init).capture.pending = null;
        processPointerCapture(pi, null);
        setActive(null);
        pickingSuggestion = false;
      }
    }
  }

  function uiClick(targetId: NodeId, init?: Record<string, unknown>): void {
    if (deviceFor(init).press !== null) return;
    uiPointerButton(targetId, "down", init);
    uiPointerButton(targetId, "up", init);
  }

  function uiContextMenu(targetId: NodeId, init?: Record<string, unknown>): void {
    uiClick(targetId, { ...init, button: 2 });
  }

  function uiDblClick(targetId: NodeId, init?: Record<string, unknown>): void {
    uiClick(targetId, { ...init, button: 0 });
    uiClick(targetId, { ...init, button: 0 });
    const pi = pointerInit(init, 0, 0);
    dispatch(targetId, platformEvent("dblclick", { ...pi, detail: 2 }));
  }

  function keyboardActivate(id: NodeId): void {
    if (controlDisabled(id)) return;
    if (dispatch(id, activationClick(true))) runActivationBehavior(id);
  }

  function enterDefault(id: NodeId): void {
    const node = session.dom.nodes.get(id);
    if (node === undefined || controlDisabled(id) || !isConnectedToDocument(session.dom, id)) return;
    if (node.tag === "textarea") {
      if (hasElementAttr(id, "readonly")) return;
      const value = controlValue(id);
      const { start, end } = selOf(id);
      editText(id, value.slice(0, start) + "\n" + value.slice(end), null, "insertLineBreak", {
        start: start + 1, end: start + 1,
      });
      return;
    }
    if (blocksImplicitSubmission(node)) {
      const form = ownerForm(id);
      if (form === null) return;
      const controls = associatedControls(form).map((control) => session.dom.nodes.get(control));
      const submitter = controls.find((control) => {
        if (control?.tag === "button") return buttonType(control) === "submit";
        if (control?.tag !== "input") return false;
        const type = inputType(control);
        return type === "submit" || type === "image";
      });
      if (submitter !== undefined) keyboardActivate(submitter.id);
      else if (controls.filter(blocksImplicitSubmission).length <= 1) submitForm(form, null);
      return;
    }
    if (node.tag === "button" || node.tag === "summary" ||
        ((node.tag === "a" || node.tag === "area") && node.attrs?.has("href") === true) ||
        (node.tag === "input" && ["button", "reset", "submit", "image"].includes(inputType(node)))) {
      keyboardActivate(id);
    }
  }

  function keyboardScroll(target: NodeId, key: string): boolean {
    const command = SCROLL_KEYS.get(key);
    if (command === undefined) return true;
    const tree = layoutForNode(target);
    if (tree === null) return true;
    const [axis, direction, unit] = command;
    const axisProperty = axis === "x" ? "overflowX" : "overflowY";
    const boundaryProperty = axis === "x" ? "overscrollBehaviorX" : "overscrollBehaviorY";
    const root = session.dom.root;
    for (const container of userScrollChain(tree, target)) {
      const viewport = container === root;
      if (!viewport && !isScrollportNode(container)) continue;
      const source = viewport ? tree.viewportOverflowSource ?? rootHtmlId() : container;
      const style = source === undefined ? null : styleOf(source);
      const overflow = userScrollOverflow(style, axisProperty);
      if (allowsUserScroll(overflow, viewport)) {
        const height = viewport ? geometryViewport().height : elementScrollport(tree, container)?.height ?? 0;
        const amount = unit === "line" ? 40 : unit === "page" ? Math.max(height * 0.875, height - 40) : Number.MAX_SAFE_INTEGER;
        const current = readScroll(container);
        const target = { left: current.left, top: current.top };
        if (axis === "x") target.left += direction * amount;
        else target.top += direction * amount;
        const { position } = scrollContainerTo(container, target, "instant", tree);
        if (position.left !== current.left || position.top !== current.top) return true;
      }
      const html = viewport ? rootHtmlId() : undefined;
      const boundaryStyle = html === undefined ? style : styleOf(html);
      if (blocksUserScrollChaining(overflow, boundaryStyle?.[boundaryProperty], viewport)) return true;
    }
    return false;
  }

  let spacePressed: NodeId | null = null;

  function spaceActivates(id: NodeId): boolean {
    const node = session.dom.nodes.get(id);
    return node?.tag === "button" || node?.tag === "summary" ||
      node?.tag === "input" && ["button", "reset", "submit", "image", "checkbox", "radio"].includes(inputType(node));
  }

  /** Key synthesis on the focused element (body when nothing focused):
   * keydown → [keypress for printable] → beforeinput/input value editing →
   * keyup. preventDefault on keydown suppresses the text default action. */
  function uiKey(detail: { key: string; code?: string; repeat?: boolean; location?: number;
                          ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean; metaKey?: boolean },
                 phase?: "down" | "up", chain?: (key: string) => void): boolean {
    const html = rootHtmlId();
    const body = html === undefined ? undefined : session.dom.nodes.get(html)?.children.find((id) => session.dom.nodes.get(id)?.tag === "body");
    const targetId = focusedId ?? body ?? html ?? session.dom.root;
    const enter = detail.key === "Enter";
    const keyCode = editingKeyCodes.get(detail.key) ?? (detail.key.length === 1 ? detail.key.toUpperCase().charCodeAt(0) : 0);
    const init: Record<string, unknown> = {
      bubbles: true, cancelable: true, composed: true,
      key: detail.key, code: detail.code ?? "", repeat: detail.repeat === true,
      location: detail.location ?? 0,
      ctrlKey: detail.ctrlKey === true, shiftKey: detail.shiftKey === true,
      altKey: detail.altKey === true, metaKey: detail.metaKey === true,
      charCode: detail.key.length === 1 ? detail.key.charCodeAt(0) : 0,
      keyCode,
      isComposing: composition !== null,
    };
    if (phase === "up") {
      const allowed = dispatch(targetId, platformEvent("keyup", { ...init, repeat: false }));
      if (detail.key === " " && spacePressed !== null) {
        const pressed = spacePressed;
        spacePressed = null;
        if (activeId === pressed && !anyPressed()) setActive(null);
        if (allowed && targetId === pressed && focusedId === pressed && session.isDocumentAttached(pressed)) keyboardActivate(pressed);
      }
      return allowed;
    }
    if (detail.key !== "Escape" && !detail.repeat) options.userActivation?.();
    noteKeyboard(detail.key);
    if (detail.key !== "ArrowUp" && detail.key !== "ArrowDown") verticalCaret = undefined;
    const printable = detail.key.length === 1 && !detail.ctrlKey && !detail.metaKey && !detail.altKey;
    if (!printable && !MODIFIER_KEYS.has(detail.key)) textHistory.endTyping();
    const allowed = dispatch(targetId, platformEvent("keydown", init));
    if (allowed && composition === null && focusedId === targetId && !detail.ctrlKey && !detail.metaKey && !detail.altKey) {
      if (detail.key === "ArrowDown" || detail.key === "Home") moveSelectSelection(targetId, 1, detail.key === "Home");
      else if (detail.key === "ArrowUp" || detail.key === "End") moveSelectSelection(targetId, -1, detail.key === "End");
    }
    if (allowed && suggestionBox !== null && suggestionFor === targetId) {
      if (detail.key === "ArrowDown") moveSuggestion(1);
      else if (detail.key === "ArrowUp") moveSuggestion(-1);
      else if (detail.key === "Escape") closeSuggestions();
    }
    // An open IME session owns the text. Printable keys must not also
    // insertText, or the composition string would be duplicated.
    if (allowed && composition === null) {
      const key = detail.key.toLowerCase();
      const editable = isTextEditingControl(targetId) || isContentEditingHost(targetId);
      const recentScrollTarget = keyboardScrollStart !== null && session.isDocumentAttached(keyboardScrollStart) ? keyboardScrollStart : null;
      const scrollTarget = focusedId === null || focusedId === body || focusedId === html
        ? recentScrollTarget ?? sequentialFocusStart ?? targetId : focusedId;
      const nativeControl = session.dom.nodes.get(targetId);
      const consumesScrollKey = editable || nativeControl?.tag === "select" ||
        nativeControl?.tag === "input" && ["number", "radio", "range"].includes(inputType(nativeControl));
      const undoKey = !detail.altKey && (detail.ctrlKey || detail.metaKey) && key === "z";
      const redoKey = !detail.altKey && detail.ctrlKey && !detail.metaKey && !detail.shiftKey && key === "y";
      if (undoKey || redoKey) {
        replayTextEdit(redoKey || detail.shiftKey === true);
      } else if (key === "a" && !detail.altKey && !detail.shiftKey && (detail.ctrlKey || detail.metaKey) &&
          focusedId === targetId && isTextEditingControl(targetId) && !controlDisabled(targetId)) {
        showControlSelection(targetId);
        setControlSelection(targetId, 0, controlValue(targetId).length);
        dispatch(targetId, platformEvent("select", { bubbles: true, cancelable: false }));
      } else if (enter) {
        if (dispatch(targetId, platformEvent("keypress", { ...init, charCode: 13 }))) {
          if (suggestionFor !== targetId || !commitActiveSuggestion()) enterDefault(targetId);
        }
      } else if (printable) {
        if (dispatch(targetId, platformEvent("keypress", init))) {
          if (detail.key !== " " || editable) insertText(targetId, detail.key);
          else if (focusedId === targetId && spaceActivates(targetId) && !controlDisabled(targetId)) {
            spacePressed = targetId;
            if (!anyPressed()) setActive(targetId);
          } else if (!consumesScrollKey) {
            const key = detail.shiftKey === true ? "PageUp" : "PageDown";
            if (!keyboardScroll(scrollTarget, key)) chain?.(key);
          }
        }
      } else if (detail.key === "Backspace" || detail.key === "Delete") {
        if (focusedId === targetId) deleteFromControl(targetId, detail.key === "Backspace" ? -1 : 1);
      } else if (detail.key.startsWith("Arrow") && editable && focusedId === targetId && !detail.ctrlKey && !detail.metaKey && !detail.altKey &&
          (detail.key === "ArrowLeft" || detail.key === "ArrowRight" || suggestionFor !== targetId)) {
        moveControlCaret(targetId, detail.key, detail.shiftKey === true);
      } else if (detail.key === "Tab") {
        uiTab(detail.shiftKey === true ? -1 : 1);
      } else if (!consumesScrollKey && !detail.ctrlKey && !detail.metaKey && !detail.altKey) {
        if (!keyboardScroll(scrollTarget, detail.key)) chain?.(detail.key);
      }
    } else if (allowed && composition !== null && detail.key === "Tab") {
      uiTab(detail.shiftKey === true ? -1 : 1);
    }
    if (phase === undefined) uiKey(detail, "up");
    return allowed;
  }

  /** Focus traversal: Tab order = positive tabindex (sorted) then natural
   * order of the remaining focusable set, flattened-tree preorder. */
  function uiTab(dir: 1 | -1): void {
    hadKeyboardEvent = true;
    keyboardScrollStart = null;
    const candidates: NodeId[] = [];
    forEachElementPreorder(session.dom.root, (id) => {
      const tag = session.dom.nodes.get(id)?.tag;
      const tabindex = Number(elementAttr(id, "tabindex") ?? "0");
      if (tag !== "body" && tag !== "html" && !(tabindex < 0) && isFocusable(id)) candidates.push(id);
    });
    if (candidates.length === 0) { setFocused(null, false); return; }
    const ranked = (id: NodeId): { group: 0 | 1; order: number } => {
      const ti = Number(elementAttr(id, "tabindex") ?? "0");
      return ti > 0 && !Number.isNaN(ti) ? { group: 0, order: ti } : { group: 1, order: 0 };
    };
    const sorted = [...candidates].sort((a, b) => {
      const ra = ranked(a), rb = ranked(b);
      if (ra.group !== rb.group) return ra.group - rb.group;
      if (ra.order !== rb.order) return ra.order - rb.order;
      return 0; // stable sort keeps document order within a group
    });
    // If the click landed inside the focused area but that node is not itself
    // a tab stop, search from the click (HTML sequential navigation, DOM
    // mechanism). Otherwise continue from the focused tab stop.
    let origin: NodeId | null = focusedId;
    if (sequentialFocusStart !== null && focusedId !== null && nodeInside(sequentialFocusStart, focusedId)) {
      origin = sequentialFocusStart;
    } else if (sequentialFocusStart !== null && (focusedId === null || sorted.indexOf(focusedId) === -1)) {
      origin = sequentialFocusStart;
    }
    const tree: NodeId[] = [];
    forEachElementPreorder(session.dom.root, (id) => { tree.push(id); });
    const treeIndex = new Map<NodeId, number>();
    tree.forEach((id, i) => treeIndex.set(id, i));
    const inOrder = origin !== null && sorted.indexOf(origin) !== -1;
    let next: NodeId | null;
    if (origin !== null && !inOrder) {
      const at = treeIndex.get(origin) ?? -1;
      if (dir === 1) {
        let best = Infinity;
        next = null;
        for (const id of sorted) {
          const idx = treeIndex.get(id) ?? -1;
          if (idx > at && idx < best) { best = idx; next = id; }
        }
        next = next ?? sorted[0] ?? null;
      } else {
        let best = -1;
        next = null;
        for (const id of sorted) {
          const idx = treeIndex.get(id) ?? -1;
          if (idx >= 0 && idx < at && idx > best) { best = idx; next = id; }
        }
        next = next ?? sorted[sorted.length - 1] ?? null;
      }
    } else {
      const idx = origin === null ? -1 : sorted.indexOf(origin);
      if (idx === -1) next = dir === 1 ? sorted[0]! : sorted[sorted.length - 1]!;
      else {
        const n = sorted[idx + dir];
        next = n === undefined ? (dir === 1 ? sorted[0]! : sorted[sorted.length - 1]!) : n;
      }
    }
    sequentialFocusStart = null;
    // Keyboard modality → :focus-visible applies.
    setFocused(next, true);
  }

  function NodeCtor(): never {
    throw new Error("Illegal constructor");
  }
  Object.assign(NodeCtor, NODE_DOCUMENT_POSITION_CONSTANTS, NODE_TYPE_CONSTANTS);
  Object.assign(NodeCtor.prototype, NODE_DOCUMENT_POSITION_CONSTANTS, NODE_TYPE_CONSTANTS);
  const requireNodeReceiver = (receiver: unknown): NodeId => {
    const id = idFromWrapper(receiver);
    if (id === undefined) throw new RealmTypeError("Expected a Node");
    return id;
  };
  Object.defineProperties(NodeCtor.prototype, Object.getOwnPropertyDescriptors({
    get nodeType(): number {
      const nodeId = requireNodeReceiver(this);
      const node = session.dom.nodes.get(nodeId);
      if (node === undefined) return 0;
      if (node.kind === "element") return node.tag === "#document-fragment" || node.tag === "#shadow-root" ? 11 : 1;
      if (node.kind === "text") return node.cdataSection === true ? 4 : 3;
      if (node.kind === "comment") return node.processingInstructionTarget === undefined ? 8 : 7;
      return node.kind === "doctype" ? 10 : 9;
    },
    get nodeName(): string {
      const nodeId = requireNodeReceiver(this);
      const node = session.dom.nodes.get(nodeId);
      if (node === undefined) return "#document";
      if (node.kind === "text") return node.cdataSection === true ? "#cdata-section" : "#text";
      if (node.kind === "comment") return node.processingInstructionTarget ?? "#comment";
      if (node.kind === "doctype") return node.documentType?.name ?? "";
      if (node.kind === "document") return "#document";
      if (node.tag === "#document-fragment" || node.tag === "#shadow-root") return "#document-fragment";
      return qualifiedElementName(nodeId);
    },
    get ownerDocument(): object | null {
      const nodeId = requireNodeReceiver(this);
      const docId = nodeDocId.get(nodeId) ?? 0;
      return docWrapperById.get(docId) ?? documentRef;
    },
    get baseURI(): string {
      const nodeId = requireNodeReceiver(this);
      return inertTemplateDocuments.has(nodeDocId.get(nodeId) ?? 0) ? "about:blank" : session.baseUrl;
    },
    get textContent(): string | null {
      const nodeId = requireNodeReceiver(this);
      return session.dom.nodes.get(nodeId)?.kind === "doctype" ? null : textContentOf(session.dom, nodeId);
    },
    set textContent(text: unknown) {
      const nodeId = requireNodeReceiver(this);
      if (session.dom.nodes.get(nodeId)?.kind === "doctype") return;
      withCeReactions(() => {
        replaceTextContent(session, nodeId, textContentString(text));
        mutations += 1;
        if (session.dom.nodes.get(nodeId)?.tag === "script") notifyDynamicScripts([nodeId]);
      });
    },
    get nodeValue(): string | null {
      const nodeId = requireNodeReceiver(this);
      const node = session.dom.nodes.get(nodeId);
      return node?.kind === "text" || node?.kind === "comment" ? (node.text ?? "") : null;
    },
    set nodeValue(value: unknown) {
      const nodeId = requireNodeReceiver(this);
      const node = session.dom.nodes.get(nodeId);
      if (node?.kind === "text" || node?.kind === "comment") {
        session.setText(nodeId, textContentString(value));
        mutations += 1;
      }
    },
    get childNodes(): object {
      const nodeId = requireNodeReceiver(this);
      return makeNodeList(() => session.dom.nodes.get(nodeId)?.children ?? []);
    },
    hasChildNodes(this: unknown): boolean {
      const nodeId = requireNodeReceiver(this);
      return (session.dom.nodes.get(nodeId)?.children.length ?? 0) > 0;
    },
    get firstChild(): object | null {
      const nodeId = requireNodeReceiver(this);
      const kids = session.dom.nodes.get(nodeId)?.children ?? [];
      const first = kids[0];
      return first !== undefined ? makeElementCached(first) : null;
    },
    get lastChild(): object | null {
      const nodeId = requireNodeReceiver(this);
      const kids = session.dom.nodes.get(nodeId)?.children ?? [];
      const last = kids[kids.length - 1];
      return last !== undefined ? makeElementCached(last) : null;
    },
    get parentNode(): object | null {
      const nodeId = requireNodeReceiver(this);
      const node = session.dom.nodes.get(nodeId);
      if (node === undefined || node.tag === "#shadow-root") return null;
      const p = node.parent ?? null;
      return p === null ? null : makeElementCached(p);
    },
    get parentElement(): object | null {
      const nodeId = requireNodeReceiver(this);
      const node = session.dom.nodes.get(nodeId);
      if (node === undefined || node.tag === "#shadow-root") return null;
      const p = node.parent ?? null;
      return p !== null && session.dom.nodes.get(p)?.kind === "element" ? makeElementCached(p) : null;
    },
    get isConnected(): boolean {
      const nodeId = requireNodeReceiver(this);
      return isConnectedToDocument(session.dom, nodeId);
    },
    contains(this: unknown, other: unknown): boolean {
      const nodeId = requireNodeReceiver(this);
      const otherId = idFromWrapper(other);
      return otherId !== undefined && containsNode(session.dom, nodeId, otherId);
    },
    cloneNode(this: unknown, deep?: unknown): object {
      const nodeId = requireNodeReceiver(this);
      const cloneId = cloneSubtree(nodeId, Boolean(deep));
      if (cloneId === null) throw new Error("cloneNode cannot clone this node");
      return makeElementCached(cloneId);
    },
    isEqualNode(this: unknown, other: unknown): boolean {
      const nodeId = requireNodeReceiver(this);
      const otherId = idFromWrapper(other);
      return otherId !== undefined && nodesStructurallyEqual(nodeId, otherId);
    },
    normalize(this: unknown): void {
      const nodeId = requireNodeReceiver(this);
      if (normalizeSubtree(nodeId)) mutations += 1;
    },
    compareDocumentPosition(this: unknown, other: unknown): number {
      const nodeId = requireNodeReceiver(this);
      const otherId = idFromWrapper(other);
      if (otherId === undefined) throw new TypeError("compareDocumentPosition requires a Node");
      return compareNodeDocumentPosition(nodeId, otherId);
    },
    get nextSibling(): object | null {
      const nodeId = requireNodeReceiver(this);
      return siblingNode(nodeId, 1);
    },
    get previousSibling(): object | null {
      const nodeId = requireNodeReceiver(this);
      return siblingNode(nodeId, -1);
    },
    appendChild(this: unknown, child: unknown): unknown {
      const nodeId = requireNodeReceiver(this);
      rejectAttributeInsertion(child);
      return withCeReactions(() => {
        const childId = idFromWrapper(child);
        if (childId !== undefined) insertWrappedNode(nodeId, childId, null);
        return child;
      });
    },
    removeChild(this: unknown, child: unknown): unknown {
      const nodeId = requireNodeReceiver(this);
      return removeWrappedChild(nodeId, child);
    },
    replaceChild(this: unknown, newChild: unknown, oldChild: unknown): unknown {
      const nodeId = requireNodeReceiver(this);
      rejectAttributeInsertion(newChild);
      const newChildId = idFromWrapper(newChild);
      const oldChildId = idFromWrapper(oldChild);
      return withCeReactions(() => {
        if (newChildId !== undefined && oldChildId !== undefined) {
          if (session.dom.nodes.get(oldChildId)?.parent !== nodeId) {
            throw new Error("replaceChild oldChild is not a child of this node");
          }
          const nodes = insertionNodes(newChildId);
          validateDocumentTypes(nodeId, nodes);
          const siblings = session.dom.nodes.get(nodeId)?.children ?? [];
          const next = siblings[siblings.indexOf(oldChildId) + 1] ?? null;
          for (const node of nodes) ensureAdopted(nodeId, node);
          session.editChildList(nodeId, [oldChildId], nodes, next);
          mutations += 1;
          notifyDynamicScripts(nodes);
          for (const node of nodes) connectBlankIframes(node);
        }
        return oldChild;
      });
    },
    insertBefore(this: unknown, child: unknown, ref: unknown): unknown {
      const nodeId = requireNodeReceiver(this);
      rejectAttributeInsertion(child);
      const childId = idFromWrapper(child);
      const refId = idFromWrapper(ref) ?? null;
      if (childId !== undefined && refId !== null && childId === refId) {
        return child;
      }
      return withCeReactions(() => {
        if (childId !== undefined) {
          if (refId !== null && session.dom.nodes.get(refId)?.parent !== nodeId) {
            throw new Error("insertBefore reference node is not a child of this node");
          }
          insertWrappedNode(nodeId, childId, refId);
        }
        return child;
      });
    },
    getRootNode(this: unknown, opts?: unknown): object {
      const nodeId = requireNodeReceiver(this);
      const composed = (opts as { composed?: unknown } | null)?.composed === true;
      let cur: NodeId | null = nodeId;
      let top: NodeId = nodeId;
      while (cur !== null) {
        const n = session.dom.nodes.get(cur);
        if (n === undefined) break;
        if (!composed && n.tag === "#shadow-root") return makeElementCached(cur);
        top = cur;
        cur = n.parent;
      }
      return top === session.dom.root ? (document) : makeElementCached(top);
    },
    addEventListener(this: unknown, type: unknown, callback: unknown, options: unknown): void {
      const nodeId = requireNodeReceiver(this);
      addNodeListener(nodeId, type, callback, options);
    },
    removeEventListener(this: unknown, type: unknown, callback: unknown, options: unknown): void {
      const nodeId = requireNodeReceiver(this);
      removeNodeListener(nodeId, type, callback, options);
    },
    dispatchEvent(this: unknown, event: unknown): boolean {
      const nodeId = requireNodeReceiver(this);
      return dispatch(nodeId, event as GuestEvent);
    },
    isSameNode(other: unknown): boolean { return this === other; },
  }));
  const childNodeDescriptors = Object.getOwnPropertyDescriptors({
    get nextElementSibling(): object | null {
      const nodeId = requireNodeReceiver(this);
      return siblingElement(nodeId, 1);
    },
    get previousElementSibling(): object | null {
      const nodeId = requireNodeReceiver(this);
      return siblingElement(nodeId, -1);
    },
    before(this: unknown, ...values: unknown[]): void {
      const nodeId = requireNodeReceiver(this);
      withCeReactions(() => insertChildNodeContent(nodeId, values, "before"));
    },
    after(this: unknown, ...values: unknown[]): void {
      const nodeId = requireNodeReceiver(this);
      withCeReactions(() => insertChildNodeContent(nodeId, values, "after"));
    },
    replaceWith(this: unknown, ...values: unknown[]): void {
      const nodeId = requireNodeReceiver(this);
      withCeReactions(() => replaceChildNodeContent(nodeId, values));
    },
  });
  function DocumentTypeCtor(): never { throw new RealmTypeError("Illegal constructor"); }
  Object.setPrototypeOf(DocumentTypeCtor.prototype as object, NodeCtor.prototype as object);
  Object.defineProperties(DocumentTypeCtor.prototype, childNodeDescriptors);
  for (const key of ["publicId", "systemId"] as const) {
    Object.defineProperty(DocumentTypeCtor.prototype, key, {
      configurable: true,
      enumerable: true,
      get(this: unknown): string {
        const id = idFromWrapper(this);
        const value = id === undefined ? undefined : session.dom.nodes.get(id)?.documentType;
        if (value === undefined) throw new RealmTypeError("Expected a DocumentType");
        return value[key];
      },
    });
  }
  function ElementCtor(): never {
    throw new Error("Illegal constructor");
  }
  Object.setPrototypeOf(ElementCtor.prototype as object, NodeCtor.prototype as object);
  Object.defineProperties(ElementCtor.prototype, childNodeDescriptors);
  Object.defineProperties(ElementCtor.prototype, sharedMembers);
  /** Set while a custom element's constructor runs: `super()` (extends
   * HTMLElement) must yield the wrapper being upgraded instead of throwing. */
  let pendingCeUpgrade: { readonly element: object; readonly definition: CeDefinition; used: boolean } | null = null;
  let RealmTypeError: new (message: string) => Error = TypeError;
  class Touch extends GuestTouch {
    constructor(init: TouchInit) { super(init, RealmTypeError); }
  }
  class TouchList extends GuestTouchList {
    constructor(token?: symbol, source?: Iterable<GuestTouch>) { super(token, source, RealmTypeError); }
  }
  class TouchEvent extends GuestTouchEvent {
    constructor(type: string, init?: TouchEventInit) {
      if (arguments.length === 0) throw new RealmTypeError("TouchEvent requires an event type");
      super(type, init, TouchList);
    }
  }
  const xmlNavigation = session.contentType === "application/xhtml+xml" || session.contentType === "image/svg+xml";
  const ownerDocumentOf = (id: NodeId): object | null => docWrapperById.get(nodeDocId.get(id) ?? 0) ?? documentRef;
  const htmlDocumentOf = (id: NodeId): boolean =>
    (nodeDocId.get(id) ?? 0) === 0 ? !xmlNavigation :
      (ownerDocumentOf(id) as { contentType?: string } | null)?.contentType === "text/html";
  const foldAttributeNames = (id: NodeId): boolean => session.elementNamespace(id) === HTML_NAMESPACE && htmlDocumentOf(id);
  const attributeNameOf = (id: NodeId, name: unknown): string => {
    const text = coerceGuestString(name);
    return foldAttributeNames(id) ? asciiLowercase(text) : text;
  };
  const elementPrefixOf = (id: NodeId): string | undefined =>
    elementPrefixes.get(id) ?? session.dom.nodes.get(id)?.prefix;
  const qualifiedElementName = (id: NodeId): string => {
    const local = session.dom.nodes.get(id)?.tag ?? "";
    const prefix = elementPrefixOf(id);
    const name = prefix === undefined ? local : `${prefix}:${local}`;
    return foldAttributeNames(id) ? name.toUpperCase() : name;
  };
  const afterPlainAttributeWrite = (id: NodeId, name: string): void => {
    if (session.elementNamespace(id) !== HTML_NAMESPACE) return;
    const node = session.dom.nodes.get(id);
    if (node?.tag === "canvas" && (name === "width" || name === "height")) {
      const width = Number(node.attrs?.get("width"));
      const height = Number(node.attrs?.get("height"));
      const w = Number.isFinite(width) && width >= 0 ? width : 300;
      const h = Number.isFinite(height) && height >= 0 ? height : 150;
      canvasEngines.get(id)?.resize(w, h);
      webglSurfaces.get(id)?.resize(w, h);
    }
    if (name === "src") {
      if (node?.tag === "script" && node.attrs?.has("src") === true &&
          !inertParsedScripts.has(id) && isConnectedToDocument(session.dom, id)) options.onDynamicScript?.(id);
      if (node?.tag === "video" || node?.tag === "audio") options.media?.srcChanged(id);
    }
  };
  const attributeApi = createAttributeApi(session, {
    nodePrototype: NodeCtor.prototype as object,
    wrapper: makeElementCached,
    document: ownerDocumentOf,
    foldNames: foldAttributeNames,
    typeError: (message) => new RealmTypeError(message),
    write: (action, id, attribute) => withCeReactions(() => {
      const result = action();
      if (id !== null) {
        mutations += 1;
        if (attribute.identifier.namespace === null) afterPlainAttributeWrite(id, attribute.name);
      }
      return result;
    }),
  });
  const rejectAttributeInsertion = (value: unknown): void => {
    if (attributeApi.fromNode(value) !== undefined) throw new DOMException("Attributes cannot be children", "HierarchyRequestError");
  };
  const requireElementId = (receiver: unknown): NodeId => {
    const id = idFromWrapper(receiver);
    if (id === undefined || session.dom.nodes.get(id)?.kind !== "element" ||
        (receiver as { nodeType?: number }).nodeType !== 1) throw new RealmTypeError("Expected an Element");
    return id;
  };
  const createNamespacedElement = (docId: number, namespace: unknown, tag: unknown): object => {
    const name = qualifiedAttributeName(namespace, coerceGuestString(tag));
    const id = session.createElement(name.localName, undefined, name.namespace);
    if (docId !== 0) nodeDocId.set(id, docId);
    if (name.prefix !== null) elementPrefixes.set(id, name.prefix);
    mutations += 1;
    return makeElementCached(id);
  };
  let RealmPixelArray = Uint8ClampedArray;
  const ImageData = makeImageDataConstructor(() => RealmPixelArray, (message) => new RealmTypeError(message));
  function HTMLElementCtor(this: unknown): object {
    return constructHTMLElement(new.target, HTMLElementCtor.prototype as object, this);
  }
  Object.setPrototypeOf(HTMLElementCtor.prototype as object, ElementCtor.prototype as object);
  const htmlElementReceiver = (receiver: unknown): DomNode => {
    const id = idFromWrapper(receiver);
    const element = id === undefined ? undefined : session.dom.nodes.get(id);
    if (element?.kind !== "element" || !(receiver instanceof HTMLElementCtor)) {
      throw new RealmTypeError("Expected an HTMLElement");
    }
    return element;
  };
  Object.defineProperty(HTMLElementCtor.prototype, "title", {
    configurable: true,
    enumerable: true,
    get(this: unknown): string { return reflectStr.get(htmlElementReceiver(this).id, "title"); },
    set(this: unknown, value: unknown): void {
      const { id } = htmlElementReceiver(this);
      withCeReactions(() => reflectStr.set(id, "title", value));
    },
  });
  function readRenderedText(this: unknown): string {
    const element = htmlElementReceiver(this);
    const tree = layoutForNode(element.id);
    if (tree !== null) {
      const boxes = nodeFragmentsFor(tree);
      const text = collectRenderedText(session.dom, element.id, (id) => boxes.has(id), styleOf);
      if (text !== null) return text;
    }
    return textContentOf(session.dom, element.id);
  }
  const renderedTextLines = (value: unknown): string[] => {
    if (typeof value === "symbol") throw new RealmTypeError("Cannot convert a Symbol value to a string");
    return textContentString(value).split(/\r\n?|\n/);
  };
  const renderedTextChildren = (parent: NodeId, lines: readonly string[]): NodeId[] => {
    const children: NodeId[] = [];
    for (const [index, line] of lines.entries()) {
      if (index > 0) children.push(session.createElement("br"));
      if (line !== "") children.push(session.createTextNode(line));
    }
    for (const child of children) ensureAdopted(parent, child);
    return children;
  };
  Object.defineProperty(HTMLElementCtor.prototype, "innerText", {
    configurable: true,
    enumerable: true,
    get: readRenderedText,
    set(this: unknown, value: unknown): void {
      const { id } = htmlElementReceiver(this);
      const lines = renderedTextLines(value);
      withCeReactions(() => {
        const children = renderedTextChildren(id, lines);
        session.editChildList(id, session.dom.nodes.get(id)?.children ?? [], children, null);
        mutations += 1;
      });
    },
  });
  Object.defineProperty(HTMLElementCtor.prototype, "outerText", {
    configurable: true,
    enumerable: true,
    get: readRenderedText,
    set(this: unknown, value: unknown): void {
      const { id } = htmlElementReceiver(this);
      const lines = renderedTextLines(value);
      const parentId = session.dom.nodes.get(id)?.parent;
      if (parentId == null) throw new DOMException("The element has no parent", "NoModificationAllowedError");
      const parent = session.dom.nodes.get(parentId)!;
      if (parent.kind === "document" && (lines.length !== 2 || lines.some((line) => line !== ""))) {
        throw new DOMException("The replacement is not a valid document element", "HierarchyRequestError");
      }
      const index = parent.children.indexOf(id);
      const previous = parent.children[index - 1];
      const next = parent.children[index + 1] ?? null;
      withCeReactions(() => {
        const children = renderedTextChildren(parentId, lines);
        if (children.length === 0) {
          const empty = session.createTextNode("");
          ensureAdopted(parentId, empty);
          children.push(empty);
        }
        session.editChildList(parentId, [id], children, next);
        const merge = (left: NodeId | undefined, right: NodeId | null): void => {
          if (left === undefined || right === null) return;
          const a = session.dom.nodes.get(left);
          const b = session.dom.nodes.get(right);
          if (a?.kind !== "text" || b?.kind !== "text") return;
          session.setText(left, (a.text ?? "") + (b.text ?? ""));
          session.removeChild(parentId, right);
        };
        merge(children.at(-1), next);
        merge(previous, children[0]!);
        mutations += 1;
      });
    },
  });
  function CharacterData(): never { throw new RealmTypeError("Illegal constructor"); }
  Object.setPrototypeOf(CharacterData.prototype as object, NodeCtor.prototype as object);
  Object.defineProperties(CharacterData.prototype, childNodeDescriptors);
  const characterNode = (receiver: unknown): DomNode => {
    const id = idFromWrapper(receiver);
    const node = id === undefined ? undefined : session.dom.nodes.get(id);
    if (node?.kind !== "text" && node?.kind !== "comment") throw new RealmTypeError("Expected a CharacterData node");
    return node;
  };
  const characterOffset = (source: string, value: unknown): number => {
    const offset = Number(value) >>> 0;
    if (offset > source.length) throw new DOMException("Offset is outside the character data", "IndexSizeError");
    return offset;
  };
  const replaceCharacterData = (node: DomNode, offset: unknown, count: unknown, value: string): void => {
    const text = node.text ?? "";
    const start = characterOffset(text, offset);
    const removed = Math.min(text.length - start, Number(count) >>> 0);
    session.setText(node.id, text.slice(0, start) + value + text.slice(start + removed), { start, removed, inserted: value.length });
    mutations += 1;
  };
  Object.defineProperties(CharacterData.prototype, Object.getOwnPropertyDescriptors({
    get length(): number { return characterNode(this).text?.length ?? 0; },
    get data(): string { return characterNode(this).text ?? ""; },
    set data(value: unknown) {
      session.setText(characterNode(this).id, textContentString(value));
      mutations += 1;
    },
  }));
  Object.assign(CharacterData.prototype, {
    remove(this: unknown): void { withCeReactions(() => removeElement(characterNode(this).id)); },
    substringData(this: unknown, offset: unknown, count: unknown): string {
      if (arguments.length < 2) throw new RealmTypeError("CharacterData.substringData requires an offset and a count");
      const text = characterNode(this).text ?? "";
      const start = characterOffset(text, offset);
      return text.slice(start, start + (Number(count) >>> 0));
    },
    appendData(this: unknown, value: unknown): void {
      if (arguments.length === 0) throw new RealmTypeError("CharacterData.appendData requires data");
      const node = characterNode(this);
      replaceCharacterData(node, node.text?.length ?? 0, 0, String(value));
    },
    insertData(this: unknown, offset: unknown, value: unknown): void {
      if (arguments.length < 2) throw new RealmTypeError("CharacterData.insertData requires an offset and data");
      replaceCharacterData(characterNode(this), offset, 0, String(value));
    },
    deleteData(this: unknown, offset: unknown, count: unknown): void {
      if (arguments.length < 2) throw new RealmTypeError("CharacterData.deleteData requires an offset and a count");
      replaceCharacterData(characterNode(this), offset, count, "");
    },
    replaceData(this: unknown, offset: unknown, count: unknown, value: unknown): void {
      if (arguments.length < 3) throw new RealmTypeError("CharacterData.replaceData requires an offset, a count and data");
      replaceCharacterData(characterNode(this), offset, count, String(value));
    },
  });
  const TextCtor = function Text(data?: unknown): object {
    if (new.target === undefined) throw new RealmTypeError("Text must be constructed with new");
    mutations += 1;
    return makeElementCached(session.createTextNode(data === null ? "null" : coerceGuestString(data)));
  };
  Object.setPrototypeOf(TextCtor.prototype as object, CharacterData.prototype as object);
  function splitText(node: DomNode, offset: number): NodeId {
    const following = session.createTextNode((node.text ?? "").slice(offset), node.cdataSection);
    ensureAdopted(node.id, following);
    session.splitText(node.id, following, offset);
    mutations += 1;
    return following;
  }
  Object.defineProperty(TextCtor.prototype, "splitText", {
    configurable: true, enumerable: true, writable: true,
    value(this: unknown, value: unknown): object {
      if (arguments.length === 0) throw new RealmTypeError("Text.splitText requires an offset");
      const node = characterNode(this);
      if (node.kind !== "text") throw new RealmTypeError("Expected a Text node");
      return makeElementCached(splitText(node, characterOffset(node.text ?? "", value)));
    },
  });
  Object.defineProperty(TextCtor.prototype, "assignedSlot", { configurable: true, enumerable: true, get: assignedSlotOf });
  Object.defineProperty(TextCtor.prototype, "wholeText", {
    configurable: true, enumerable: true,
    get(this: unknown): string {
      const node = characterNode(this);
      if (node.kind !== "text") throw new RealmTypeError("Expected a Text node");
      const nodes = session.dom.nodes;
      const siblings = node.parent === null ? undefined : nodes.get(node.parent)?.children;
      let start = siblings?.indexOf(node.id) ?? -1;
      if (siblings === undefined || start < 0) return node.text ?? "";
      while (start > 0 && nodes.get(siblings[start - 1]!)?.kind === "text") start -= 1;
      let text = "";
      for (let index = start; index < siblings.length; index += 1) {
        const sibling = nodes.get(siblings[index]!);
        if (sibling?.kind !== "text") break;
        text += sibling.text ?? "";
      }
      return text;
    },
  });
  const CDATASectionCtor = function CDATASection(): never { throw new RealmTypeError("Illegal constructor"); };
  Object.setPrototypeOf(CDATASectionCtor, TextCtor);
  Object.setPrototypeOf(CDATASectionCtor.prototype as object, TextCtor.prototype as object);
  const CommentCtor = function Comment(data?: unknown): object {
    if (new.target === undefined) throw new RealmTypeError("Comment must be constructed with new");
    mutations += 1;
    return makeElementCached(session.createComment(data === null ? "null" : coerceGuestString(data)));
  };
  function ProcessingInstructionCtor(): never { throw new RealmTypeError("Illegal constructor"); }
  Object.setPrototypeOf(CommentCtor.prototype as object, CharacterData.prototype as object);
  Object.setPrototypeOf(ProcessingInstructionCtor.prototype as object, CharacterData.prototype as object);
  Object.defineProperty(ProcessingInstructionCtor.prototype, "target", {
    configurable: true, enumerable: true,
    get(this: unknown): string { return characterNode(this).processingInstructionTarget ?? ""; },
  });
  const activeCapture = (value: unknown): PointerCaptureState | undefined => {
    const id = Number(value) | 0;
    const touch = touchGestures.get(id);
    if (touch !== undefined) return touch.pointerActive ? touch.capture : undefined;
    return id === mouseDevice.id ? mouseDevice.capture : id === penDevice.id ? penDevice.capture : undefined;
  };
  Object.defineProperties(ElementCtor.prototype, {
    getAnimations: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, options?: { subtree?: boolean }): object[] {
        const nodeId = requireElementId(this);
        if (options?.subtree === true) resolveLayoutTree();
        else if (session.isDocumentAttached(nodeId)) session.computed(nodeId);
        return activeAnimations(nodeId, options?.subtree === true);
      },
    },
    animate: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, keyframes: unknown, options: unknown): object {
        const nodeId = requireElementId(this);
        const settings = typeof options === "object" && options !== null ? options as Record<string, unknown> : undefined;
        const timeline = settings?.["timeline"];
        const binding = typeof timeline === "object" && timeline !== null ? timelineStates.get(timeline) : undefined;
        const frames = keyframeList(keyframes);
        const duration = Number(settings?.["iterations"] ?? 1);
        const timing = binding !== undefined && (settings?.["duration"] === undefined || settings["duration"] === "auto")
          ? { ...settings, duration: duration > 0 ? 1000 / duration : 0, autoDuration: true } : options;
        const effect = buildEffect(frames, timing);
        const animation = createAnimation(nodeId, effect);
        animation.rangeStart = animationRangeText(settings?.["rangeStart"], false);
        animation.rangeEnd = animationRangeText(settings?.["rangeEnd"], true);
        if (binding !== undefined) {
          animation.cssTimeline = binding.timeline;
          animation.scrollTimelineObject = timeline as ScrollTimeline;
          animation.scrollEffect = { timeline: binding.timeline, sourceNode: binding.node,
            rangeStart: animation.rangeStart, rangeEnd: animation.rangeEnd, sampledTime: null };
        } else if (timeline === null) animation.cssTimeline = { kind: "none" };
        updateAnimation(animation, "running", 0, null);
        return animation.handle;
      },
    },
    setPointerCapture: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, id: unknown): void {
        const target = requireElementId(this);
        if (arguments.length === 0) throw new RealmTypeError("setPointerCapture requires a pointer ID");
        const capture = activeCapture(id);
        if (capture === undefined) throw new DOMException("Pointer is inactive", "NotFoundError");
        if (!session.isDocumentAttached(target)) throw new DOMException("Element is disconnected", "InvalidStateError");
        if ((capture !== mouseDevice.capture || mouseDevice.press) &&
            (capture !== penDevice.capture || penDevice.press)) capture.pending = target;
      },
    },
    releasePointerCapture: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, id: unknown): void {
        const target = requireElementId(this);
        if (arguments.length === 0) throw new RealmTypeError("releasePointerCapture requires a pointer ID");
        const capture = activeCapture(id);
        if (capture === undefined) throw new DOMException("Pointer is inactive", "NotFoundError");
        if (capture.pending === target) capture.pending = null;
      },
    },
    hasPointerCapture: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, id: unknown): boolean {
        const target = requireElementId(this);
        if (arguments.length === 0) throw new RealmTypeError("hasPointerCapture requires a pointer ID");
        return activeCapture(id)?.pending === target && session.isDocumentAttached(target);
      },
    },
    setHTMLUnsafe: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, source: unknown, options?: unknown): void {
        const id = requireElementId(this);
        if (arguments.length === 0) throw new RealmTypeError("setHTMLUnsafe requires an HTML value");
        setHtmlUnsafe(id, source, options, "Element setHTMLUnsafe");
      },
    },
    attributes: {
      configurable: true, enumerable: true,
      get(this: unknown): object { return attributeApi.mapOf(requireElementId(this)); },
    },
    getAttributeNode: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, name: unknown): object | null { return attributeApi.get(requireElementId(this), name); },
    },
    getAttributeNodeNS: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, namespace: unknown, name: unknown): object | null {
        return attributeApi.getNS(requireElementId(this), namespace, name);
      },
    },
    setAttributeNode: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, attribute: unknown): object | null { return attributeApi.attach(requireElementId(this), attribute); },
    },
    setAttributeNodeNS: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, attribute: unknown): object | null { return attributeApi.attach(requireElementId(this), attribute); },
    },
    removeAttributeNode: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, attribute: unknown): object { return attributeApi.remove(requireElementId(this), attribute); },
    },
    remove: {
      writable: true, configurable: true, enumerable: true,
      value(this: unknown): void {
        const id = idFromWrapper(this);
        if (id === undefined || session.dom.nodes.get(id)?.kind !== "element") throw new RealmTypeError("Expected an Element");
        withCeReactions(() => removeElement(id));
      },
    },
    assignedSlot: { configurable: true, enumerable: true, get: assignedSlotOf },
    shadowRoot: {
      configurable: true, enumerable: true,
      get(this: unknown): object | null {
        const id = idFromWrapper(this);
        const root = id === undefined ? undefined : session.dom.nodes.get(id)?.shadow;
        return root === undefined || session.dom.nodes.get(root)?.attrs?.get("mode") === "closed" ? null : makeElementCached(root);
      },
    },
    slot: {
      configurable: true, enumerable: true,
      get(this: unknown): string {
        const id = idFromWrapper(this);
        return id === undefined ? "" : session.dom.nodes.get(id)?.attrs?.get("slot") ?? "";
      },
      set(this: unknown, value: unknown) {
        const id = idFromWrapper(this);
        if (id !== undefined) withCeReactions(() => reflectStr.set(id, "slot", value));
      },
    },
    attachShadow: {
      writable: true, configurable: true, enumerable: true,
      value(this: unknown, init: unknown): object {
        const id = idFromWrapper(this);
        if (id === undefined) throw new RealmTypeError("Expected an Element");
        return attachShadowTo(id, init);
      },
    },
  });
  for (const type of [
    "beforeinput", "blur", "change", "click", "dblclick", "error", "focus", "input",
    "copy", "cut", "keydown", "keyup", "load", "paste", "reset", "slotchange", "submit",
    "gotpointercapture", "lostpointercapture", "pointercancel", "pointerdown", "pointerenter",
    "pointerleave", "pointermove", "pointerout", "pointerover", "pointerup",
  ]) {
    const handlers = new Map<NodeId, GuestFn>();
    Object.defineProperty(HTMLElementCtor.prototype, `on${type}`, {
      configurable: true,
      enumerable: true,
      get(this: unknown): GuestFn | null {
        const id = idFromWrapper(this);
        return id === undefined ? null : handlers.get(id) ?? null;
      },
      set(this: unknown, callback: unknown) {
        const id = idFromWrapper(this);
        if (id === undefined) return;
        if (typeof callback === "function") handlers.set(id, callback as GuestFn);
        else handlers.delete(id);
      },
    });
  }
  // AriaMixin string reflection (ARIA in HTML). Each IDL attribute reflects a
  // content attribute and therefore queues a custom element attribute reaction.
  const ariaStringReflect: ReadonlyArray<readonly [string, string]> = [
    ["ariaAtomic", "aria-atomic"],
    ["ariaAutoComplete", "aria-autocomplete"],
    ["ariaBrailleLabel", "aria-braillelabel"],
    ["ariaBrailleRoleDescription", "aria-brailleroledescription"],
    ["ariaBusy", "aria-busy"],
    ["ariaChecked", "aria-checked"],
    ["ariaColCount", "aria-colcount"],
    ["ariaColIndex", "aria-colindex"],
    ["ariaColSpan", "aria-colspan"],
    ["ariaCurrent", "aria-current"],
    ["ariaDisabled", "aria-disabled"],
    ["ariaExpanded", "aria-expanded"],
    ["ariaHasPopup", "aria-haspopup"],
    ["ariaHidden", "aria-hidden"],
    ["ariaInvalid", "aria-invalid"],
    ["ariaKeyShortcuts", "aria-keyshortcuts"],
    ["ariaLabel", "aria-label"],
    ["ariaLevel", "aria-level"],
    ["ariaLive", "aria-live"],
    ["ariaModal", "aria-modal"],
    ["ariaMultiLine", "aria-multiline"],
    ["ariaMultiSelectable", "aria-multiselectable"],
    ["ariaOrientation", "aria-orientation"],
    ["ariaPlaceholder", "aria-placeholder"],
    ["ariaPosInSet", "aria-posinset"],
    ["ariaPressed", "aria-pressed"],
    ["ariaReadOnly", "aria-readonly"],
    ["ariaRelevant", "aria-relevant"],
    ["ariaRequired", "aria-required"],
    ["ariaRoleDescription", "aria-roledescription"],
    ["ariaRowCount", "aria-rowcount"],
    ["ariaRowIndex", "aria-rowindex"],
    ["ariaRowSpan", "aria-rowspan"],
    ["ariaSelected", "aria-selected"],
    ["ariaSetSize", "aria-setsize"],
    ["ariaSort", "aria-sort"],
    ["ariaValueMax", "aria-valuemax"],
    ["ariaValueMin", "aria-valuemin"],
    ["ariaValueNow", "aria-valuenow"],
    ["ariaValueText", "aria-valuetext"],
  ];
  for (const [prop, attr] of ariaStringReflect) {
    Object.defineProperty(ElementCtor.prototype, prop, {
      configurable: true,
      enumerable: true,
      get(this: unknown): string | null {
        const id = idFromWrapper(this);
        if (id === undefined) return null;
        return session.dom.nodes.get(id)?.attrs?.get(attr) ?? null;
      },
      set(this: unknown, value: unknown): void {
        const id = idFromWrapper(this);
        if (id === undefined) return;
        withCeReactions(() => {
          if (value === null) session.removeAttribute(id, attr);
          else session.setAttribute(id, attr, textContentString(value));
          mutations += 1;
        });
      },
    });
  }

  function SVGElementCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  Object.setPrototypeOf(SVGElementCtor.prototype as object, ElementCtor.prototype as object);
  Object.setPrototypeOf(SVGElementCtor, ElementCtor);
  for (const name of ["ownerSVGElement", "viewportElement"]) Object.defineProperty(SVGElementCtor.prototype, name, {
    configurable: true, enumerable: true,
    get(this: unknown): object | null {
      const id = idFromWrapper(this);
      if (id === undefined || session.elementNamespace(id) !== SVG_NAMESPACE) throw new RealmTypeError("Illegal invocation");
      const owner = ownerSvg(id);
      return owner === undefined ? null : makeElementCached(owner.id);
    },
  });
  function SVGGraphicsElementCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  Object.setPrototypeOf(SVGGraphicsElementCtor.prototype as object, SVGElementCtor.prototype as object);
  Object.setPrototypeOf(SVGGraphicsElementCtor, SVGElementCtor);
  Object.defineProperty(SVGGraphicsElementCtor.prototype, "getBBox", {
    configurable: true, enumerable: true, writable: true,
    value(this: unknown): DOMRect {
      const id = idFromWrapper(this);
      if (id === undefined || session.elementNamespace(id) !== SVG_NAMESPACE) throw new RealmTypeError("Illegal invocation");
      const rect = svgGeometry(id, layoutForNode(id))?.local;
      return rect === undefined ? new DOMRect() : new DOMRect(rect.x, rect.y, rect.width, rect.height);
    },
  });
  function SVGGeometryElementCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  Object.setPrototypeOf(SVGGeometryElementCtor.prototype as object, SVGGraphicsElementCtor.prototype as object);
  Object.setPrototypeOf(SVGGeometryElementCtor, SVGGraphicsElementCtor);
  const shapeMetrics = (receiver: unknown, distance: number): Float64Array | undefined => {
    const id = idFromWrapper(receiver);
    const node = id === undefined ? undefined : session.dom.nodes.get(id);
    if (id === undefined || node?.namespaceURI !== SVG_NAMESPACE || !geometryTags.has(node.tag ?? "")) {
      throw new RealmTypeError("Illegal invocation");
    }
    const owner = ownerSvg(id);
    const viewport = owner === undefined ? geometryViewport() : svgUserViewport(owner.id, layoutForNode(id));
    const style = styleOf(id);
    const css = style === null ? new Map<string, string>() : svgComputedAttributes(node, style, false, viewport);
    const data = svgShapePath(node, css, name => {
      const value = css.get(name);
      if (value !== undefined && Number.isFinite(Number(value))) return Number(value);
      const length = reflectedSvgLength(id, name) as { baseVal: { value: number } };
      return length.baseVal.value;
    });
    return data === "" ? undefined : svgPathMetrics(data, distance);
  };
  Object.defineProperties(SVGGeometryElementCtor.prototype, {
    getTotalLength: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown): number {
        return Math.fround(shapeMetrics(this, 0)?.[0] ?? 0);
      },
    },
    getPointAtLength: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, distance: unknown): DOMPoint {
        const offset = Math.fround(Number(distance));
        if (!Number.isFinite(offset)) throw new RealmTypeError("Expected a finite distance");
        const result = shapeMetrics(this, offset);
        if (result === undefined) throw new DOMException("The path is empty", "InvalidStateError");
        return new DOMPoint(Math.fround(result[1]!), Math.fround(result[2]!));
      },
    },
  });
  function SVGImageElementCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  Object.setPrototypeOf(SVGImageElementCtor.prototype as object, SVGGraphicsElementCtor.prototype as object);
  Object.setPrototypeOf(SVGImageElementCtor, SVGGraphicsElementCtor);
  const svgHrefObjects = new WeakMap<object, object>();
  const svgStringOwners = new WeakMap<object, NodeId>();
  function SVGAnimatedStringCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  function SVGLengthCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  function SVGAnimatedLengthCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  for (const [value, unit] of ["UNKNOWN", "NUMBER", "PERCENTAGE", "EMS", "EXS", "PX", "CM", "MM", "IN", "PT", "PC"].entries()) {
    for (const target of [SVGLengthCtor, SVGLengthCtor.prototype]) {
      Object.defineProperty(target, `SVG_LENGTHTYPE_${unit}`, { value, enumerable: true });
    }
  }
  const svgStringOwner = (value: object): NodeId => {
    const id = svgStringOwners.get(value);
    if (id === undefined) throw new RealmTypeError("Illegal invocation");
    return id;
  };
  const readSvgString = (value: object): string => {
    const node = session.dom.nodes.get(svgStringOwner(value));
    return node === undefined ? "" : svgImageHref(node) ?? "";
  };
  Object.defineProperties(SVGAnimatedStringCtor.prototype, {
    baseVal: {
      configurable: true, enumerable: true,
      get(this: object): string { return readSvgString(this); },
      set(this: object, value: unknown) {
        session.setAttribute(svgStringOwner(this), "href", coerceGuestString(value));
        mutations += 1;
      },
    },
    animVal: { configurable: true, enumerable: true, get(this: object): string { return readSvgString(this); } },
  });
  Object.defineProperty(SVGImageElementCtor.prototype, "href", {
    configurable: true, enumerable: true,
    get(this: object): object {
      const id = idFromWrapper(this);
      if (id === undefined || !isSvgImageElement(session.dom.nodes.get(id))) throw new RealmTypeError("Illegal invocation");
      let value = svgHrefObjects.get(this);
      if (value === undefined) {
        value = Object.create(SVGAnimatedStringCtor.prototype as object) as object;
        svgStringOwners.set(value, id);
        svgHrefObjects.set(this, value);
      }
      return value;
    },
  });
  Object.defineProperty(SVGImageElementCtor.prototype, "decode", {
    configurable: true, enumerable: true, writable: true,
    value(this: unknown): Promise<void> {
      const id = idFromWrapper(this);
      if (id === undefined || !isSvgImageElement(session.dom.nodes.get(id))) return RealmPromise.reject(new RealmTypeError("Expected an SVGImageElement"));
      return decodeImage(id, this as object);
    },
  });
  function SVGForeignObjectElementCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  Object.setPrototypeOf(SVGForeignObjectElementCtor.prototype as object, SVGGraphicsElementCtor.prototype as object);
  Object.setPrototypeOf(SVGForeignObjectElementCtor, SVGGraphicsElementCtor);
  for (const [name, constructor] of [["SVGElement", SVGElementCtor], ["SVGGraphicsElement", SVGGraphicsElementCtor], ["SVGGeometryElement", SVGGeometryElementCtor],
    ["SVGAnimatedString", SVGAnimatedStringCtor], ["SVGLength", SVGLengthCtor], ["SVGAnimatedLength", SVGAnimatedLengthCtor],
    ["SVGImageElement", SVGImageElementCtor], ["SVGForeignObjectElement", SVGForeignObjectElementCtor]] as const) {
    Object.defineProperty(constructor, "name", { value: name, configurable: true });
    Object.defineProperty(constructor.prototype, Symbol.toStringTag, { value: name, configurable: true });
  }
  function DocumentCtor(): object {
    if (new.target === undefined) throw new RealmTypeError("Document must be constructed");
    return createXMLDocument(null, "", null);
  }
  Object.setPrototypeOf(DocumentCtor.prototype as object, NodeCtor.prototype as object);
  Object.defineProperty(DocumentCtor.prototype, "defaultView", {
    configurable: true, enumerable: true,
    get(this: object): object | null {
      const view = documentViews.get(this);
      if (view === undefined) throw new RealmTypeError("Illegal invocation");
      return view?.() ?? null;
    },
  });
  Object.defineProperty(DocumentCtor.prototype, "timeline", {
    configurable: true, enumerable: true,
    get(this: object): object {
      const timeline = documentTimelines.get(this);
      if (timeline === undefined) throw new RealmTypeError("Illegal invocation");
      return timeline;
    },
  });
  function XMLDocument(): never { throw new RealmTypeError("Illegal constructor"); }
  Object.setPrototypeOf(XMLDocument.prototype as object, DocumentCtor.prototype as object);
  function DocumentFragmentCtor(): object {
    if (new.target === undefined) throw new RealmTypeError("DocumentFragment must be constructed");
    const fragment = constructedNode(session.createElement("#document-fragment"), 0);
    const prototype: unknown = new.target.prototype;
    if (prototype !== null && (typeof prototype === "object" || typeof prototype === "function")) {
      Object.setPrototypeOf(fragment, prototype);
    }
    return fragment;
  }
  Object.setPrototypeOf(DocumentFragmentCtor.prototype as object, NodeCtor.prototype as object);
  Object.defineProperty(DocumentFragmentCtor.prototype, Symbol.toStringTag, { value: "DocumentFragment", configurable: true });
  Object.defineProperty(DocumentFragmentCtor.prototype, "getElementById", {
    configurable: true, enumerable: true, writable: true,
    value(this: unknown, name: unknown): object | null {
      const id = requireNodeReceiver(this);
      const tag = session.dom.nodes.get(id)?.tag;
      if ((tag !== "#document-fragment" && tag !== "#shadow-root") || arguments.length === 0) {
        throw new RealmTypeError("getElementById requires a DocumentFragment and an ID");
      }
      const value = coerceGuestString(name);
      return value === "" ? null : wrap(elementIdsByAttrValue(id, "id", value)[0] ?? null);
    },
  });
  /** Shadow DOM (RFC 0018): shadow roots are `DocumentFragment` subclasses. */
  function ShadowRootCtor(): never {
    throw new RealmTypeError("Illegal constructor");
  }
  Object.setPrototypeOf(ShadowRootCtor.prototype as object, DocumentFragmentCtor.prototype as object);
  Object.defineProperty(ShadowRootCtor.prototype, Symbol.toStringTag, { value: "ShadowRoot", configurable: true });
  Object.defineProperties(ShadowRootCtor.prototype, {
    elementFromPoint: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, x: unknown, y: unknown) { return hitElementAt(x, y, shadowHitScopes(this)); },
    },
    elementsFromPoint: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, x: unknown, y: unknown) { return hitElementsAt(x, y, shadowHitScopes(this)); },
    },
    setHTMLUnsafe: {
      configurable: true, enumerable: true, writable: true,
      value(this: unknown, source: unknown, options?: unknown): void {
        const id = idFromWrapper(this);
        if (id === undefined || session.dom.nodes.get(id)?.tag !== "#shadow-root") throw new RealmTypeError("Expected a ShadowRoot");
        if (arguments.length === 0) throw new RealmTypeError("setHTMLUnsafe requires an HTML value");
        setHtmlUnsafe(id, source, options, "ShadowRoot setHTMLUnsafe");
      },
    },
    ...Object.fromEntries(["clonable", "serializable", "delegatesFocus"].map(flag => [flag, {
      configurable: true, enumerable: true,
      get(this: unknown): boolean {
        const id = idFromWrapper(this);
        if (id === undefined || session.dom.nodes.get(id)?.tag !== "#shadow-root") throw new RealmTypeError("Expected a ShadowRoot");
        return session.dom.nodes.get(id)?.attrs?.get(flag) === "true";
      },
    }])),
    slotAssignment: {
      configurable: true, enumerable: true,
      get(this: unknown): "manual" | "named" {
        const id = idFromWrapper(this);
        return id === undefined ? "named" : (session.dom.nodes.get(id)?.slotAssignment ?? "named");
      },
    },
    activeElement: {
      configurable: true, enumerable: true,
      get(this: unknown): object | null {
        const id = idFromWrapper(this);
        if (id === undefined) return null;
        let active = focusedId;
        while (active !== null) {
          const root = enclosingShadowRootId(active);
          if (root === id) return makeElementCached(active);
          if (root === undefined) break;
          active = session.dom.nodes.get(root)?.parent ?? null;
        }
        return null;
      },
    },
  });

  /** `window.getComputedStyle(el)` — a read-only CSSOM declaration over the
   * node's resolved {@link ComputedStyle} (the cascade product). */
  const computedPropertyNames = CSS_PROPERTIES.map((p) => p.name);
  let gcsMutEpoch = -1;
  const gcsProxyCache = new Map<NodeId | string, object>();
  const gcsValueCache = new Map<NodeId | string, ComputedStyle>();
  const gcsSerializedCache = new Map<NodeId | string, Map<string, string>>();

  function syncComputedStyleCache(): void {
    session.refreshEmbeddingViewport();
    const epoch = mutations + session.uiEpoch + session.mediaEpoch + session.stylesheetRevision;
    if (gcsMutEpoch === epoch) return;
    gcsMutEpoch = epoch;
    gcsProxyCache.clear();
    gcsValueCache.clear();
    gcsSerializedCache.clear();
  }

  function getComputedStyle(el: unknown, pseudoElement?: unknown): object {
    gCsCalls += 1;
    const id = idFromWrapper(el);
    if (id === undefined && typeof el === "object" && el !== null) {
      const foreign = nodeCloneSources.get(el);
      if (foreign !== undefined && foreign.source.session !== session) return foreign.source.computedStyle(el, pseudoElement);
    }
    const selector = coerceGuestString(pseudoElement);
    const hasColon = selector.startsWith(":");
    const token = hasColon ? readCssIdentifier(selector, selector.startsWith("::") ? 2 : 1) : null;
    const ident = token?.end === selector.length ? token.text.toLowerCase() : undefined;
    const name = selector.startsWith("::") && (ident === "placeholder" || ident === "-webkit-input-placeholder")
      ? "placeholder" : ident === "before" || ident === "after" || (ident === "marker" && selector.startsWith("::")) ? ident : undefined;
    const invalid = name === undefined && hasColon;
    const key = id === undefined || invalid ? undefined : name === undefined ? id : `${id}:${name}`;
    const boxId = id === undefined || name === "marker" || name === "placeholder" ? undefined : name === undefined ? id : pseudoElementNodeId(id, name);
    const names = invalid ? [] : computedPropertyNames;
    syncComputedStyleCache();
    if (key !== undefined) {
      const hit = gcsProxyCache.get(key);
      if (hit !== undefined) return hit;
    }

    const item = (index: unknown): string => {
      const n = Number(index);
      if (!Number.isInteger(n) || n < 0) return "";
      return names[n] ?? "";
    };

    const ensureRaw = (): ComputedStyle | null => {
      if (id === undefined || key === undefined || (name !== undefined && !session.isDocumentAttached(id))) return null;
      let raw = gcsValueCache.get(key);
      if (raw !== undefined) return raw;
      const presented = geometryMode === "cached" && name === undefined
        ? session.presentedTextLayout(geometryViewport()) : undefined;
      if (presented !== undefined && session.isDocumentAttached(id)) raw = session.layoutSnapshotStyle(presented, id);
      if (raw === undefined) {
        gCsCascade += 1;
        const media = session.mediaEnvironment;
        raw = geometryMode === "cached" && media !== undefined && session.isDocumentAttached(id)
          ? session.layoutStyles(media, documentScrollY).compute(id)
          : session.computed(id);
      }
      if (name !== undefined) raw = computedPseudoStyle(raw, name);
      gcsValueCache.set(key, raw);
      return raw;
    };

    const fieldString = (field: string, tsType: string): string => {
      if (key === undefined) return "";
      syncComputedStyleCache();
      let ser = gcsSerializedCache.get(key);
      if (ser === undefined) {
        ser = new Map();
        gcsSerializedCache.set(key, ser);
      }
      const cached = ser.get(field);
      if (cached !== undefined) return cached;
      const raw = ensureRaw();
      if (raw === null) return "";
      const height = field === "lineHeight" ? lineHeightInPixels(raw[field], Number(raw["fontSize"])) : undefined;
      const opacity = field === "opacity" && typeof raw[field] === "number" ? raw[field] : undefined;
      const out = height !== undefined ? `${Number(height.toPrecision(6))}px` :
        opacity === undefined ? serializeComputed(tsType, raw[field]) : String(Number(opacity.toPrecision(6)));
      ser.set(field, out);
      return out;
    };

    const resolveCssName = (cssName: string): string => {
      if (key === undefined) return "";
      cssName = cssomPropertyName(cssName);
      const box = boxShorthandLonghands(cssName);
      if (box !== undefined) return serializeBoxShorthand(box.map(resolveCssName)) ?? "";
      syncComputedStyleCache();
      const style = ensureRaw();
      const physical = physicalCssPropertyName(cssName, style);
      if (physical !== cssName) return resolveCssName(physical);
      if ((cssName === "min-width" || cssName === "min-height") && style?.[toCamelCase(cssName)] === "auto") {
        if (id === undefined || !session.isDocumentAttached(id) || style.display === "none" || style.display === "contents" ||
          style["position"] === "absolute" || style["position"] === "fixed") return "0px";
        let parent = name === undefined ? session.dom.nodes.get(id)?.parent : id;
        while (parent != null) {
          if (session.dom.nodes.get(parent)?.kind !== "element") break;
          const display = session.computed(parent).display;
          if (display !== "contents") return ["flex", "inline-flex", "grid", "inline-grid", "-webkit-box", "-webkit-inline-box"].includes(display) ? "auto" : "0px";
          parent = session.dom.nodes.get(parent)?.parent;
        }
        return "0px";
      }
      if (cssName === "transform" && style !== null && Array.isArray(style["transform"])) {
        const value = style["transform"];
        if (value.length === 6) return serializeComputed("TransformValue", value);
        const tree = id === undefined ? null : layoutForNode(id);
        const fragment = tree === null || boxId === undefined ? undefined : nodeFragmentsFor(tree).get(boxId);
        const bounds = fragment === undefined ? undefined : tree?.fragments.get(fragment)?.box.borderBox;
        const zoom = effectiveZoom(style);
        const matrix = resolveCssTransformMatrix(value, (bounds?.width ?? 0) / zoom, (bounds?.height ?? 0) / zoom);
        return serializeComputed("TransformValue", matrix ?? value);
      }
      const size = cssName === "width" || cssName === "height" ? cssName : undefined;
      if (size !== undefined && id !== undefined && name === undefined && style !== null && session.isDocumentAttached(id) && style.display !== "none") {
        const node = session.dom.nodes.get(id);
        if (node?.namespaceURI === SVG_NAMESPACE && (node.tag === "rect" || isSvgImageElement(node) || isSvgForeignObject(node))) {
          const tree = layoutForNode(id);
          const owner = ownerSvg(id);
          const viewport = owner === undefined ? geometryViewport() : svgUserViewport(owner.id, tree);
          const used = isSvgImageElement(node) ? svgImageDimensions(id, style, viewport)[size] : Math.max(0, resolveLengthPercentage(style[size], viewport[size]) ?? 0);
          return `${Number(used.toPrecision(6))}px`;
        }
      }
      const paddingSide = /^padding-(top|right|bottom|left)$/.exec(cssName)?.[1];
      if (paddingSide !== undefined && style !== null) {
        const padding = style[toCamelCase(cssName)];
        if (typeof padding === "number") return `${Number(Math.max(0, padding).toPrecision(6))}px`;
      }
      if ((size !== undefined || paddingSide !== undefined) && id !== undefined && boxId !== undefined && style !== null) {
        const node = session.dom.nodes.get(id);
        if (node !== undefined && style["display"] !== "none" && style["display"] !== "contents" &&
            (style["display"] !== "inline" || (name === undefined && isReplacedElement(node)))) {
          const tree = layoutForNode(id);
          const fragment = tree === null ? undefined : nodeFragmentsFor(tree).get(boxId);
          const geometry = fragment === undefined ? undefined : tree?.fragments.get(fragment)?.box;
          if (geometry !== undefined && size !== undefined) {
            const sized = style["boxSizing"] === "border-box" ? geometry.borderBox : geometry.contentBox;
            return `${Number((sized[size] / effectiveZoom(style)).toPrecision(6))}px`;
          }
          if (geometry !== undefined && paddingSide !== undefined) {
            const { paddingBox, contentBox } = geometry;
            const left = contentBox.x - paddingBox.x;
            const top = contentBox.y - paddingBox.y;
            const sides: Record<string, number> = {
              top, left,
              right: paddingBox.width - contentBox.width - left,
              bottom: paddingBox.height - contentBox.height - top,
            };
            return `${Number((Math.max(0, sides[paddingSide]!) / effectiveZoom(style)).toPrecision(6))}px`;
          }
        }
      }
      if (cssName.startsWith("--")) {
        syncComputedStyleCache();
        const style = ensureRaw();
        return style === null ? "" : computedCustomProperty(style, cssName);
      }
      if (LINE_SHORTHAND_NAMES.includes(cssName)) {
        const values = (shorthandLonghands(cssName) ?? []).map((name) => {
          const meta = CSS_NAME_TO_META.get(name);
          return meta === undefined ? "" : fieldString(meta.field, meta.tsType);
        });
        return serializeLineShorthand(cssName, values, true) ?? "";
      }
      if (cssName === "text-decoration") {
        const values = (shorthandLonghands(cssName) ?? []).map(name => {
          const meta = CSS_NAME_TO_META.get(name);
          return meta === undefined ? "" : name === "text-decoration-color" && style !== null && referencesStyleColor(style, meta.field)
            ? "currentcolor" : fieldString(meta.field, meta.tsType);
        });
        return serializeTextDecoration(values) ?? "";
      }
      if (cssName === "animation") {
        const values = (shorthandLonghands(cssName) ?? []).map(name => fieldString(toCamelCase(name), "string"));
        return serializeAnimationShorthand(values, true) ?? "";
      }
      if (cssName === "animation-range" || cssName === "scroll-timeline" || cssName === "view-timeline") {
        const values = (shorthandLonghands(cssName) ?? []).map(name => fieldString(toCamelCase(name), "string"));
        return (cssName === "animation-range" ? serializeAnimationRange(values) : serializeNamedTimeline(values)) ?? "";
      }
      if (cssName === "list-style") {
        return serializeListStyle(fieldString("listStylePosition", "string"),
          fieldString("listStyleImage", "string"), fieldString("listStyleType", "string")) ?? "";
      }
      if (cssName === "font-synthesis") {
        const raw = fieldString("fontSynthesis", "string");
        if (raw !== "" && raw !== "weight style small-caps position") return raw;
        const fields = ["fontSynthesisWeight", "fontSynthesisStyle", "fontSynthesisSmallCaps", "fontSynthesisPosition"];
        return FONT_SYNTHESIS_COMPONENTS.filter((_, index) => fieldString(fields[index]!, "string") !== "none").join(" ") || "none";
      }
      // Shorthand computed values are the longhands, not the shorthand's own
      // initial string. `flex: none` expands to grow/shrink/basis and must
      // read back as `0 0 auto`.
      if (cssName === "flex") {
        const grow = Math.max(0, Number(fieldString("flexGrow", "number")));
        const shrink = Math.max(0, Number(fieldString("flexShrink", "number")));
        const basis = serializeFlexBasisComputed(fieldString("flexBasis", "LengthOrAuto"));
        const growText = Number.isFinite(grow) ? String(grow) : "0";
        const shrinkText = Number.isFinite(shrink) ? String(shrink) : "1";
        return `${growText} ${shrinkText} ${basis}`;
      }
      if (cssName === "flex-basis") {
        return serializeFlexBasisComputed(fieldString("flexBasis", "LengthOrAuto"));
      }
      if (cssName === "flex-flow") {
        const direction = fieldString("flexDirection", "string");
        const wrap = fieldString("flexWrap", "string");
        return serializeFlexFlow(direction === "" ? "row" : direction, wrap === "" ? "nowrap" : wrap);
      }
      if (cssName === "gap") {
        const row = fieldString("rowGap", 'Px | "normal"') || "normal";
        const column = fieldString("columnGap", 'Px | "normal"') || "normal";
        return row === column ? row : `${row} ${column}`;
      }
      if (cssName === "grid-column" || cssName === "grid-row") {
        const axis = cssName === "grid-column" ? "Column" : "Row";
        return serializeGridPlacement(
          fieldString(`grid${axis}Start`, "string"),
          fieldString(`grid${axis}End`, "string"),
        );
      }
      if (cssName === "grid-area") {
        return serializeGridArea(
          fieldString("gridRowStart", "string"),
          fieldString("gridColumnStart", "string"),
          fieldString("gridRowEnd", "string"),
          fieldString("gridColumnEnd", "string"),
        );
      }
      if (name === undefined && (cssName === "grid-template-columns" || cssName === "grid-template-rows")) {
        const field = cssName === "grid-template-columns" ? "gridTemplateColumns" : "gridTemplateRows";
        const specified = fieldString(field, "string");
        const display = fieldString("display", "string");
        const axis = cssName === "grid-template-columns" ? "width" : "height";
        const breadth = cssLength(fieldString(axis, "LengthOrAuto"));
        const em = cssLength(fieldString("fontSize", "Px"));
        // A subgrid declaration on a grid container whose parent is not a
        // grid computes to the initial value. The specified value stays put.
        // This does not depend on a definite size: an auto-width grid still
        // has to drop the subgrid.
        if (/^subgrid\b/i.test(specified.trim()) && (display === "grid" || display === "inline-grid") && id !== undefined) {
          const node = session.dom.nodes.get(id);
          const parentId = node?.parent ?? null;
          const parent = parentId === null ? undefined : session.dom.nodes.get(parentId);
          const parentComputed = parentId !== null && parent?.kind === "element"
            ? (session.computed(parentId) as { display?: unknown }).display
            : undefined;
          const parentDisplay = typeof parentComputed === "string" ? parentComputed : "";
          if (parentDisplay !== "grid" && parentDisplay !== "inline-grid") return "none";
          return specified.trim();
        }
        if ((display === "grid" || display === "inline-grid") && id !== undefined && breadth !== null && em !== null && breadth > 0) {
          const node = session.dom.nodes.get(id);
          const kids = (node?.children ?? []).filter((childId) => session.dom.nodes.get(childId)?.kind === "element");
          let content = 0;
          const first = kids[0];
          let leadingImplicit = false;
          if (first !== undefined) {
            const childStyle = session.computed(first) as Record<string, unknown>;
            const childSize = childStyle[axis];
            if (typeof childSize === "number" && childSize > 0) content = childSize;
            // `auto / 1` ends on the first explicit line, so the item sits in one
            // leading implicit track and does not occupy the explicit list.
            const startKey = axis === "width" ? "gridColumnStart" : "gridRowStart";
            const endKey = axis === "width" ? "gridColumnEnd" : "gridRowEnd";
            const start = childStyle[startKey];
            const end = childStyle[endKey];
            leadingImplicit = (start === "auto" || start === "") && typeof end === "string" && Number(end) === 1;
          }
          const px = (n: number): string => `${Math.round(Math.max(0, n) * 1000) / 1000}px`;
          if (specified.trim().toLowerCase() === "none") {
            if (kids.length === 0) return "none";
            // One implicit auto track. It stretches to the container, and it
            // does not shrink below the item's contribution.
            return px(Math.max(content, breadth));
          }
          // Layout's unset template is the sentinel "0", not an author length of 0px.
          if (specified.trim() === "0") return specified;
          const resolved = resolveTrackList(specified, {
            breadth,
            em,
            items: leadingImplicit ? 0 : kids.length,
            content: leadingImplicit ? 0 : content,
          });
          if (resolved === null) return specified;
          if (!leadingImplicit) return resolved;
          const explicitSum = [...resolved.matchAll(/(\d+(?:\.\d+)?)px/g)].reduce((sum, match) => sum + Number(match[1] ?? 0), 0);
          return `${px(Math.max(content, breadth - explicitSum))} ${resolved}`;
        }
        return specified;
      }
      if (cssName === "grid-template" || cssName === "grid") {
        const rows = fieldString("gridTemplateRows", "string");
        const columns = fieldString("gridTemplateColumns", "string");
        const areas = fieldString("gridTemplateAreas", "string");
        // Unset templates stay at the layout initial "0", not an author `none`.
        if (cssName === "grid-template") {
          if (rows === "0" && columns === "0" && (areas === "none" || areas === "")) return "none";
          return serializeGridTemplate(rows, columns, areas);
        }
        const autoRows = fieldString("gridAutoRows", "string");
        const autoColumns = fieldString("gridAutoColumns", "string");
        const flow = fieldString("gridAutoFlow", "string");
        if (rows === "0" && columns === "0" && (areas === "none" || areas === "") && autoRows === "auto" && autoColumns === "auto" && flow === "row") {
          return "none";
        }
        return serializeGrid(rows, columns, areas, autoRows, autoColumns, flow);
      }
      const meta = CSS_NAME_TO_META.get(cssName);
      if (meta === undefined) return "";
      return fieldString(meta.field, meta.tsType);
    };

    const decl: Record<string, unknown> = {
      length: names.length,
      item,
      getPropertyValue: (name: unknown): string => resolveCssName(String(name)),
      getPropertyPriority: (): string => "",
      setProperty: (): never => {
        throw new DOMException("Computed style declarations are read-only", "NoModificationAllowedError");
      },
      removeProperty: (): never => {
        throw new DOMException("Computed style declarations are read-only", "NoModificationAllowedError");
      },
      cssText: "",
    };

    const ownKeys = (): Array<string | symbol> => {
      const keys: Array<string | symbol> = [];
      const seen = new Set<string | symbol>();
      const add = (key: string | symbol): void => {
        if (!seen.has(key)) {
          keys.push(key);
          seen.add(key);
        }
      };
      for (let i = 0; i < names.length; i += 1) add(String(i));
      for (const alias of CSSOM_PROPERTY_ALIAS_TO_NAME.keys()) add(alias);
      for (const key of Reflect.ownKeys(decl)) add(key);
      return keys;
    };

    const namedDescriptor = (prop: string): PropertyDescriptor | undefined => {
      if (isCssomArrayIndex(prop)) {
        const value = item(Number(prop));
        return value === "" ? undefined : { value, writable: false, enumerable: true, configurable: true };
      }
      const cssName = prop === "cssFloat" ? "float" : CSSOM_PROPERTY_ALIAS_TO_NAME.get(prop);
      if (cssName === undefined) return undefined;
      const value = resolveCssName(cssName);
      return value === "" && cssName !== "float"
        ? { value: "", writable: false, enumerable: true, configurable: true }
        : { value, writable: false, enumerable: true, configurable: true };
    };

    const proxy = new Proxy(decl, {
      get(target, prop, receiver): unknown {
        if (typeof prop === "string" && isCssomArrayIndex(prop)) {
          return item(Number(prop));
        }
        if (prop === "cssFloat") return resolveCssName("float");
        const cssName = typeof prop === "string" ? CSSOM_PROPERTY_ALIAS_TO_NAME.get(prop) : undefined;
        if (cssName !== undefined) return resolveCssName(cssName);
        return Reflect.get(target, prop, receiver);
      },
      set(target, prop, value, receiver): boolean {
        if (typeof prop === "string" && (prop === "cssText" || prop === "cssFloat" || CSSOM_PROPERTY_ALIAS_TO_NAME.has(prop))) {
          throw new DOMException("Computed style declarations are read-only", "NoModificationAllowedError");
        }
        return Reflect.set(target, prop, value, receiver);
      },
      has(target, prop): boolean {
        return (
          (typeof prop === "string" && (prop === "cssFloat" || CSSOM_PROPERTY_ALIAS_TO_NAME.has(prop))) ||
          Reflect.has(target, prop)
        );
      },
      ownKeys,
      getOwnPropertyDescriptor(target, prop): PropertyDescriptor | undefined {
        if (typeof prop === "string") {
          const descriptor = namedDescriptor(prop);
          if (descriptor !== undefined) return descriptor;
        }
        return Reflect.getOwnPropertyDescriptor(target, prop);
      },
    });

    if (key !== undefined) gcsProxyCache.set(key, proxy);
    return proxy;
  }

  let rangeLayout: { signature: string; tree: FragmentTree } | undefined;
  const layoutForRange = (): FragmentTree => {
    if (geometryMode === "cached") return resolveLayoutTree(true, true)!;
    const viewport = geometryViewport();
    const presented = session.presentedTextLayout(viewport, true);
    if (presented !== undefined) {
      rangeLayout = undefined;
      return presented;
    }
    const signature = [
      session.layoutGeometryEpoch, session.mediaEpoch, session.uiEpoch, session.fontRevision, scrollRevision,
      session.stylesheetRevision, session.embeddedContentRevision, viewport.width, viewport.height,
    ].join("/");
    if (rangeLayout?.signature === signature) return rangeLayout.tree;
    const tree = session.layoutSnapshot({ ...viewport, textRangeGeometry: true });
    rangeLayout = { signature, tree };
    return tree;
  };
  const rangeTextRects = (tree: FragmentTree, id: NodeId, start: number, end: number): DOMRect[] => {
    const at = placementOf(tree, id);
    const run = at?.fragment.text;
    if (at === null || run?.ranges === undefined) return [];
    const content = at.fragment.box.contentBox;
    const scroll = ancestorScroll(id, tree);
    return run.ranges.rectangles(start, end, run.advanceAxis === "y").map((rect) => {
      const projected = projectRect(rect, at.x + content.x, at.y + content.y, at.matrix);
      return new DOMRect(projected.x - scroll.left, projected.y - scroll.top, projected.width, projected.height);
    });
  };

  function rangeNodeId(value: unknown): NodeId {
    const id = value === document ? session.dom.root : idFromWrapper(value);
    if (id === undefined) throw new RealmTypeError("Expected a Node");
    return id;
  }
  function rangeNodeLength(id: NodeId): number {
    const node = session.dom.nodes.get(id);
    return node?.kind === "text" || node?.kind === "comment" ? (node.text?.length ?? 0) : (node?.children.length ?? 0);
  }
  function rangeOrder(id: NodeId, offset: number, other: NodeId, otherOffset: number): number | null {
    if (id === other) return offset - otherOffset;
    if (domTreeRootOf(session.dom, id) !== domTreeRootOf(session.dom, other)) return null;
    const childUnder = (ancestor: NodeId, descendant: NodeId): NodeId | null => {
      for (let node = descendant; ;) {
        const parent = session.dom.nodes.get(node)?.parent ?? null;
        if (parent === ancestor) return node;
        if (parent === null) return null;
        node = parent;
      }
    };
    const inside = childUnder(id, other);
    if (inside !== null) return (session.dom.nodes.get(id)?.children.indexOf(inside) ?? -1) < offset ? 1 : -1;
    const around = childUnder(other, id);
    if (around !== null) return (session.dom.nodes.get(other)?.children.indexOf(around) ?? -1) < otherOffset ? -1 : 1;
    const relation = compareNodeDocumentPosition(id, other);
    if (relation & DOCUMENT_POSITION_DISCONNECTED) return null;
    return relation & DOCUMENT_POSITION_FOLLOWING ? -1 : 1;
  }
  function rangeOffset(id: NodeId, offset: unknown): number {
    if (session.dom.nodes.get(id)?.kind === "doctype") throw new DOMException("DocumentType has no range boundaries", "InvalidNodeTypeError");
    const index = Number(offset) >>> 0;
    if (index > rangeNodeLength(id)) throw new DOMException("Offset exceeds the node length", "IndexSizeError");
    return index;
  }

  let selectedRange: Range | null = null;
  let clearSelectionDirection = (): void => {};
  let setPointerDocumentSelection: (anchor: NodeId, start: number, focus: NodeId, end: number) => void;
  let showControlSelection: (id: NodeId) => void;
  let selectionChangeQueued = false;
  const controlSelectionChanges = new Set<NodeId>();
  let liveRangePoints: LiveRangePoints | undefined;

  function trackRange(range: Range): [RangePoint, RangePoint] {
    if (liveRangePoints === undefined) {
      const points = liveRangePoints = new LiveRangePoints();
      session.onRangePointMutation((mutation) => {
        if (points.adjust(session.dom, mutation, selectedRange)) {
          queueSelectionChange();
        } else if (selectedRange !== null && !selectedRange.collapsed) {
          const target = mutation.kind === "text" ? mutation.node : mutation.parent;
          if (nodeInside(target, rangeNodeId(selectedRange.commonAncestorContainer))) {
            session.setTextSelection(textSpansOf(selectedRange));
          }
        }
      });
    }
    return liveRangePoints.create(range, session.dom.root);
  }

  function queueSelectionChange(): void {
    session.setTextSelection(selectedRange === null || selectedRange.collapsed ? undefined : textSpansOf(selectedRange));
    if (selectionChangeQueued) return;
    selectionChangeQueued = true;
    const fire = (): void => {
      selectionChangeQueued = false;
      dispatch(session.dom.root, platformEvent("selectionchange", { bubbles: false, cancelable: false }));
    };
    if (options.queueDomTask !== undefined) options.queueDomTask(fire);
    else setTimeout(fire, 0);
  }

  function setControlSelection(id: NodeId, anchor: number, focus: number): void {
    const length = controlValue(id).length;
    const start = Math.max(0, Math.min(anchor, focus, length));
    const end = Math.max(0, Math.min(Math.max(anchor, focus), length));
    const previous = selOf(id);
    if (previous.start === start && previous.end === end && previous.dir === "none") return;
    patchControl(id, { selStart: start, selEnd: end, selDir: "none" });
    if (controlSelectionChanges.has(id)) return;
    controlSelectionChanges.add(id);
    const fire = (): void => {
      controlSelectionChanges.delete(id);
      dispatch(id, platformEvent("selectionchange", { bubbles: true, cancelable: false }));
    };
    if (options.queueDomTask !== undefined) options.queueDomTask(fire);
    else setTimeout(fire, 0);
  }

  class Range {
    readonly #startPoint: RangePoint;
    readonly #endPoint: RangePoint;

    constructor() {
      [this.#startPoint, this.#endPoint] = trackRange(this);
    }

    get #startId(): NodeId { return this.#startPoint.node; }
    get #endId(): NodeId { return this.#endPoint.node; }
    get #start(): number { return this.#startPoint.offset; }
    get #end(): number { return this.#endPoint.offset; }

    get startContainer(): object { return this.#wrap(this.#startId); }
    get endContainer(): object { return this.#wrap(this.#endId); }
    get startOffset(): number { return this.#start; }
    get endOffset(): number { return this.#end; }
    get collapsed(): boolean { return this.#startId === this.#endId && this.#start === this.#end; }

    #wrap(id: NodeId): object { return id === session.dom.root ? document : makeElementCached(id); }
    #setBoundary(node: unknown, offset: unknown, start: boolean): void {
      const id = rangeNodeId(node);
      const index = rangeOffset(id, offset);
      const otherId = start ? this.#endId : this.#startId;
      const otherOffset = start ? this.#end : this.#start;
      const order = rangeOrder(id, index, otherId, otherOffset);
      const changed = start ? id !== this.#startId || index !== this.#start : id !== this.#endId || index !== this.#end;
      if (start || order === null || order < 0) {
        liveRangePoints!.set(this.#startPoint, id, index);
      }
      if (!start || order === null || order > 0) {
        liveRangePoints!.set(this.#endPoint, id, index);
      }
      if (changed && this === selectedRange) {
        clearSelectionDirection();
        queueSelectionChange();
      }
    }
    #neighbor(node: unknown, after: boolean): [object, number] {
      const id = rangeNodeId(node);
      const self = session.dom.nodes.get(id);
      const parent = self?.tag === "#shadow-root" ? null : self?.parent ?? null;
      if (parent === null) throw new DOMException("The node has no parent", "InvalidNodeTypeError");
      const index = session.dom.nodes.get(parent)?.children.indexOf(id) ?? -1;
      return [this.#wrap(parent), index + Number(after)];
    }
    setStart(node: unknown, offset: unknown): void { this.#setBoundary(node, offset, true); }
    setEnd(node: unknown, offset: unknown): void { this.#setBoundary(node, offset, false); }
    setStartBefore(node: unknown): void { this.setStart(...this.#neighbor(node, false)); }
    setStartAfter(node: unknown): void { this.setStart(...this.#neighbor(node, true)); }
    setEndBefore(node: unknown): void { this.setEnd(...this.#neighbor(node, false)); }
    setEndAfter(node: unknown): void { this.setEnd(...this.#neighbor(node, true)); }
    selectNode(node: unknown): void {
      this.setStartBefore(node);
      this.setEndAfter(node);
    }
    selectNodeContents(node: unknown): void {
      this.setStart(node, 0);
      this.setEnd(node, rangeNodeLength(rangeNodeId(node)));
    }
    collapse(toStart = false): void {
      if (this.collapsed) return;
      if (toStart) {
        liveRangePoints!.set(this.#endPoint, this.#startId, this.#start);
      } else {
        liveRangePoints!.set(this.#startPoint, this.#endId, this.#end);
      }
      if (this === selectedRange) {
        clearSelectionDirection();
        queueSelectionChange();
      }
    }

    deleteContents(): void {
      if (this.collapsed) return;
      const start = session.dom.nodes.get(this.#startId);
      const end = session.dom.nodes.get(this.#endId);
      if (start === undefined || end === undefined) return;
      const startOffset = this.#start;
      const endOffset = this.#end;
      const startData = start.kind === "text" || start.kind === "comment";
      const endData = end.kind === "text" || end.kind === "comment";
      if (start.id === end.id && startData) {
        replaceCharacterData(start, startOffset, endOffset - startOffset, "");
        return;
      }

      const { root, includes } = intersectRangeText(this);
      const removals: DomNode[] = [];
      const pending = [root];
      while (pending.length > 0) {
        const node = session.dom.nodes.get(pending.pop()!);
        if (node === undefined || !includes(node)) continue;
        const afterStart = rangeOrder(node.id, 0, start.id, startOffset);
        const beforeEnd = rangeOrder(node.id, rangeNodeLength(node.id), end.id, endOffset);
        if (node.parent !== null && afterStart !== null && afterStart > 0 && beforeEnd !== null && beforeEnd < 0) {
          removals.push(node);
        } else {
          for (let index = node.children.length - 1; index >= 0; index--) pending.push(node.children[index]!);
        }
      }

      let collapseNode = start.id;
      let collapseOffset = startOffset;
      if (!nodeInside(end.id, start.id)) {
        let reference = start;
        for (let parent = session.dom.nodes.get(reference.parent!); parent !== undefined;) {
          if (nodeInside(end.id, parent.id)) {
            collapseNode = parent.id;
            collapseOffset = parent.children.indexOf(reference.id) + 1;
            break;
          }
          reference = parent;
          parent = parent.parent === null ? undefined : session.dom.nodes.get(parent.parent);
        }
      }

      withCeReactions(() => {
        if (startData) replaceCharacterData(start, startOffset, rangeNodeLength(start.id) - startOffset, "");
        for (const node of removals) session.removeChild(node.parent!, node.id);
        if (endData) replaceCharacterData(end, 0, endOffset, "");
        if (removals.length > 0) mutations += 1;
        liveRangePoints!.set(this.#startPoint, collapseNode, collapseOffset);
        liveRangePoints!.set(this.#endPoint, collapseNode, collapseOffset);
        if (this === selectedRange) queueSelectionChange();
      });
    }

    insertNode(value: unknown): void {
      rejectAttributeInsertion(value);
      const id = rangeNodeId(value);
      const start = session.dom.nodes.get(this.#startId);
      if (start === undefined || start.id === id || start.kind === "comment" || start.kind === "text" && start.parent === null) {
        throw new DOMException("The range has no insertion point", "HierarchyRequestError");
      }
      const parent = start.kind === "text" ? start.parent! : start.id;
      let ref = start.kind === "text" ? start.id : start.children[this.#start] ?? null;
      const nodes = nodesForInsertion(parent, id, ref);
      withCeReactions(() => {
        if (start.kind === "text") ref = splitText(start, this.#start);
        else if (ref === id) {
          const siblings = session.dom.nodes.get(parent)?.children ?? [];
          ref = siblings[siblings.indexOf(id) + 1] ?? null;
        }
        insertPreparedChildren(parent, nodes, ref);
        if (!this.collapsed) return;
        const siblings = session.dom.nodes.get(parent)?.children ?? [];
        const last = nodes.at(-1);
        const offset = last === undefined ? ref === null ? siblings.length : siblings.indexOf(ref) : siblings.indexOf(last) + 1;
        liveRangePoints!.set(this.#endPoint, parent, offset);
        if (this === selectedRange) queueSelectionChange();
      });
    }

    get commonAncestorContainer(): object { return this.#wrap(this.#commonAncestor() ?? this.#startId); }

    #commonAncestor(): NodeId | null {
      const ancestors = new Set<NodeId>();
      for (let id: NodeId | null = this.#startId; id !== null; id = session.dom.nodes.get(id)?.parent ?? null) {
        ancestors.add(id);
      }
      let common: NodeId | null = this.#endId;
      while (common !== null && !ancestors.has(common)) common = session.dom.nodes.get(common)?.parent ?? null;
      return common;
    }

    #rects(): DOMRect[] {
      if (geometryMode === "stub" || !session.isDocumentAttached(this.#startId) || !session.isDocumentAttached(this.#endId)) return [];
      if (this.collapsed && session.dom.nodes.get(this.#startId)?.kind !== "text") return [];
      const tree = layoutForRange();
      if (this.#startId === this.#endId && session.dom.nodes.get(this.#startId)?.kind === "text") {
        return rangeTextRects(tree, this.#startId, this.#start, this.#end);
      }
      const rects: DOMRect[] = [];
      const common = this.#commonAncestor();
      if (common === null) return rects;
      const pending = [{ id: common, parentSelected: false }];
      while (pending.length > 0) {
        const { id, parentSelected } = pending.pop()!;
        const node = session.dom.nodes.get(id);
        if (node === undefined) continue;
        const parent = node.parent === null ? undefined : session.dom.nodes.get(node.parent);
        let selected = parentSelected;
        if (!selected && parent !== undefined && id !== common) {
          const index = parent.children.indexOf(id);
          const startOrder = rangeOrder(parent.id, index, this.#startId, this.#start);
          const endOrder = rangeOrder(parent.id, index + 1, this.#endId, this.#end);
          const startsAfter = rangeOrder(parent.id, index, this.#endId, this.#end);
          const endsBefore = rangeOrder(parent.id, index + 1, this.#startId, this.#start);
          if (startOrder === null || endOrder === null || startsAfter === null || endsBefore === null ||
              startsAfter >= 0 || endsBefore <= 0) continue;
          selected = startOrder >= 0 && endOrder <= 0;
        }
        if (node.kind === "text") {
          const start = id === this.#startId ? this.#start : 0;
          const end = id === this.#endId ? this.#end : node.text?.length ?? 0;
          rects.push(...rangeTextRects(tree, id, start, end));
          continue;
        }
        const hasBox = node.kind === "element" && nodeFragmentsFor(tree).has(id);
        if (selected && !parentSelected && hasBox) {
          rects.push(...visualClientRects(tree, id));
        }
        for (let index = node.children.length - 1; index >= 0; index -= 1) {
          pending.push({ id: node.children[index]!, parentSelected: parentSelected || selected && hasBox });
        }
      }
      return rects;
    }

    getClientRects(): object { return rangeRectList(this.#rects()); }
    getBoundingClientRect(): DOMRect { return boundingRangeRect(this.#rects()); }
    toString(): string { return rangeContents(this, false); }
    detach(): void {}
    cloneRange(): Range {
      const clone = new Range();
      clone.setStart(this.startContainer, this.#start);
      clone.setEnd(this.endContainer, this.#end);
      return clone;
    }
    createContextualFragment(html: unknown): object {
      const start = session.dom.nodes.get(rangeNodeId(this.startContainer));
      const context = start?.kind === "element" ? start.id : start?.parent ?? null;
      const id = session.createElement("#document-fragment");
      replaceInnerHtml(id, coerceGuestString(html), context ?? id);
      return makeElementCached(id);
    }
  }

  function intersectRangeText(range: Range) {
    const start = rangeNodeId(range.startContainer);
    const end = rangeNodeId(range.endContainer);
    const root = rangeNodeId(range.commonAncestorContainer);
    const includes = (node: DomNode): boolean => {
      const after = rangeOrder(node.id, rangeNodeLength(node.id), start, range.startOffset);
      const before = rangeOrder(node.id, 0, end, range.endOffset);
      return after !== null && before !== null && after > 0 && before < 0;
    };
    const span = (node: DomNode) => ({
      start: node.id === start ? range.startOffset : 0,
      end: node.id === end ? range.endOffset : node.text?.length ?? 0,
    });
    return { root, includes, span };
  }

  function rangeContents(range: Range, rendered: boolean): string {
    if (range.collapsed) return "";
    const { root, includes, span } = intersectRangeText(range);
    const text = (node: DomNode): string => {
      const { start, end } = span(node);
      return (node.text ?? "").slice(start, end);
    };
    if (rendered) {
      const tree = layoutForRange();
      const boxes = nodeFragmentsFor(tree);
      return collectRenderedText(session.dom, root, (id) => boxes.has(id), styleOf, { includes, text }) ?? "";
    }
    const contents: string[] = [];
    const pending = [root];
    while (pending.length > 0) {
      const node = session.dom.nodes.get(pending.pop()!);
      if (node === undefined || !includes(node)) continue;
      if (node.kind === "text") contents.push(text(node));
      else for (let index = node.children.length - 1; index >= 0; index -= 1) pending.push(node.children[index]!);
    }
    return contents.join("");
  }

  function textSpansOf(range: Range): NonNullable<DomTree["textSelection"]> {
    const { root, includes, span } = intersectRangeText(range);
    const spans = new Map<NodeId, { start: number; end: number }>();
    const visit = [root];
    while (visit.length > 0) {
      const id = visit.pop()!;
      const node = session.dom.nodes.get(id);
      if (node === undefined || !includes(node)) continue;
      if (node.kind === "text") {
        const selection = span(node);
        if (selection.end > selection.start) spans.set(id, selection);
      } else for (const child of node.children) visit.push(child);
    }
    return spans;
  }

  function selectedText(): string {
    if (selectedRange !== null) return rangeContents(selectedRange, true);
    if (focusedId === null || !isTextEditingControl(focusedId)) return "";
    const control = session.dom.nodes.get(focusedId);
    if (control === undefined || inputTypeOf(control) === "password") return "";
    const { start, end } = selOf(focusedId);
    return controlValue(focusedId).slice(start, end);
  }

  const caretToken = Symbol();
  class CaretPosition {
    readonly #id: NodeId;
    readonly #offset: number;

    constructor(token: symbol, id: NodeId, offset: number) {
      if (token !== caretToken) throw new RealmTypeError("Illegal constructor");
      this.#id = id;
      this.#offset = offset;
    }

    get offset(): number { return this.#offset; }
    get offsetNode(): object { return this.#id === session.dom.root ? document : makeElementCached(this.#id); }

    getClientRect(): DOMRect {
      const id = this.#id;
      if (!session.isDocumentAttached(id)) return new DOMRect();
      if (isTextEditingControl(id)) {
        const tree = layoutForRange();
        const at = placementOf(tree, id);
        if (at === null) return new DOMRect();
        const field = at.fragment.controlText;
        const content = at.fragment.box.contentBox;
        const tag = session.dom.nodes.get(id);
        const password = tag !== undefined && inputTypeOf(tag) === "password";
        const offset = password ? Array.from(controlValue(id).slice(0, this.#offset)).length : this.#offset;
        const rect = field?.run.ranges?.rectangles(offset, offset, field.run.advanceAxis === "y")[0];
        const glyphHeight = Math.min(content.height, field?.run.fontSize ?? styleOf(id)?.fontSize ?? 16);
        const local = rect ?? { x: px(0), y: px((content.height - glyphHeight) / 2), width: px(0), height: px(glyphHeight) };
        const projected = projectRect(local,
          at.x + content.x + (field?.rect.x ?? 0), at.y + content.y + (rect === undefined ? 0 : field?.rect.y ?? 0), at.matrix);
        const scroll = ancestorScroll(id, tree);
        return new DOMRect(projected.x - scroll.left, projected.y - scroll.top, projected.width, projected.height);
      }
      const range = new Range();
      range.setStart(this.offsetNode, Math.min(this.#offset, session.dom.nodes.get(id)?.kind === "text"
        ? session.dom.nodes.get(id)?.text?.length ?? 0 : session.dom.nodes.get(id)?.children.length ?? 0));
      range.collapse(true);
      return range.getBoundingClientRect();
    }
  }

  function caretShadowRoots(options: unknown): Set<NodeId> {
    if (options != null && typeof options !== "object" && typeof options !== "function") {
      throw new RealmTypeError("Expected a caret position options object");
    }
    const roots = (options as { shadowRoots?: unknown } | null | undefined)?.shadowRoots;
    const permitted = new Set<NodeId>();
    if (roots !== undefined) {
      if (roots === null || typeof roots !== "object" || !(Symbol.iterator in roots)) {
        throw new RealmTypeError("shadowRoots must be iterable");
      }
      for (const root of roots as Iterable<unknown>) {
        const id = idFromWrapper(root);
        if (id === undefined || session.dom.nodes.get(id)?.tag !== "#shadow-root") throw new RealmTypeError("Expected a ShadowRoot");
        for (let ancestor: NodeId | null = id; ancestor !== null; ancestor = session.dom.nodes.get(ancestor)?.parent ?? null) {
          if (session.dom.nodes.get(ancestor)?.tag === "#shadow-root") permitted.add(ancestor);
        }
      }
    }
    return permitted;
  }

  function positionedCaret(point: { x: number; y: number }): ReturnType<typeof hitTestTextCaret> {
    if (geometryMode === "stub" || rootElementId() === undefined) return null;
    const tree = layoutForRange();
    const computed = (id: NodeId) => session.layoutCurrentStyle(tree, id) ?? styleOf(id) ?? session.computed(id);
    return hitTestTextCaret(tree, computed, point.x, point.y, session.dom);
  }

  function selectableTextAt(input: Record<string, unknown> | undefined): { node: NodeId; offset: number } | null {
    const x = input?.["clientX"];
    const y = input?.["clientY"];
    if (typeof x !== "number" || typeof y !== "number") return null;
    const point = documentHitPoint(x, y);
    const hit = point === null ? null : positionedCaret(point);
    if (hit === null || session.dom.nodes.get(hit.node)?.kind !== "text" || domTreeRootOf(session.dom, hit.node) !== session.dom.root) return null;
    let explicitSelection = false;
    for (let id = session.dom.nodes.get(hit.node)?.parent ?? null; id !== null; id = session.dom.nodes.get(id)?.parent ?? null) {
      const node = session.dom.nodes.get(id);
      if (node?.tag === "button" || node?.tag === "select" || (node?.tag === "a" && node.attrs?.has("href") === true)) return null;
      if (explicitSelection || node?.kind !== "element") continue;
      const value = styleOf(id)?.["userSelect"];
      if (value === "none") return null;
      if (value === "text" || value === "all") explicitSelection = true;
    }
    return { node: hit.node, offset: hit.caret };
  }

  function caretPositionFromPoint(x: unknown, y: unknown, options?: unknown): CaretPosition | null {
    const point = documentHitPoint(x, y);
    const permitted = caretShadowRoots(options);
    const hit = point === null ? null : positionedCaret(point);
    if (hit === null) return null;
    let id = hit.node;
    let offset = hit.caret;
    const node = session.dom.nodes.get(id);
    if (node !== undefined && isTextEditingControl(id) && inputTypeOf(node) === "password") {
      offset = Array.from(controlValue(id)).slice(0, offset).join("").length;
    }
    for (;;) {
      const root = domTreeRootOf(session.dom, id);
      const shadow = session.dom.nodes.get(root);
      if (shadow?.tag !== "#shadow-root" || permitted.has(root)) return new CaretPosition(caretToken, id, offset);
      const host = shadow.parent === null ? undefined : session.dom.nodes.get(shadow.parent);
      const parent = host?.parent == null ? undefined : session.dom.nodes.get(host.parent);
      if (host === undefined || parent === undefined) return null;
      id = parent.id;
      offset = parent.children.indexOf(host.id);
    }
  }

  const selectionToken = Symbol();
  class Selection {
    #range: Range | null = null;
    #direction: "forward" | "backward" | "none" = "none";
    #pointerDirection = false;
    #controlCursor: { readonly control: NodeId; readonly range: Range } | null = null;

    constructor(token: symbol) {
      if (token !== selectionToken) throw new RealmTypeError("Illegal constructor");
      clearSelectionDirection = () => { this.#direction = "none"; };
      setPointerDocumentSelection = (anchor, start, focus, end) => this.#setBoundaries(anchor, start, focus, end, true);
      showControlSelection = (control) => {
        this.#setRange(null, "none");
        const body = document.body;
        if (body === null) return;
        const range = new Range();
        range.setStart(body, 0);
        range.collapse(true);
        this.#controlCursor = { control, range };
      };
    }

    get #visibleRange(): Range | null {
      const cursor = this.#controlCursor;
      return cursor !== null && cursor.control === focusedId ? cursor.range : this.#range;
    }

    get anchorNode(): object | null { return (this.#direction === "backward" ? this.#visibleRange?.endContainer : this.#visibleRange?.startContainer) ?? null; }
    get focusNode(): object | null { return (this.#direction === "backward" ? this.#visibleRange?.startContainer : this.#visibleRange?.endContainer) ?? null; }
    get anchorOffset(): number { return (this.#direction === "backward" ? this.#visibleRange?.endOffset : this.#visibleRange?.startOffset) ?? 0; }
    get focusOffset(): number { return (this.#direction === "backward" ? this.#visibleRange?.startOffset : this.#visibleRange?.endOffset) ?? 0; }
    get rangeCount(): number { return this.#visibleRange === null ? 0 : 1; }
    get isCollapsed(): boolean { return this.#visibleRange?.collapsed ?? true; }
    get type(): string {
      const range = this.#visibleRange;
      if (range === null) return "None";
      if (this.#controlCursor?.range === range) {
        const { start, end } = selOf(this.#controlCursor.control);
        return start === end ? "Caret" : "Range";
      }
      return range.collapsed ? "Caret" : "Range";
    }
    get direction(): "forward" | "backward" | "none" {
      return this.#pointerDirection || this.#visibleRange?.collapsed !== false ? "none" : this.#direction;
    }

    #setRange(range: Range | null, direction: "forward" | "backward" | "none", pointer = false): void {
      this.#controlCursor = null;
      if (range === this.#range && direction === this.#direction && pointer === this.#pointerDirection) return;
      const previous = this.#range;
      const changed = direction !== this.#direction || pointer !== this.#pointerDirection || previous?.startContainer !== range?.startContainer ||
        previous?.startOffset !== range?.startOffset || previous?.endContainer !== range?.endContainer ||
        previous?.endOffset !== range?.endOffset;
      this.#range = range;
      this.#direction = direction;
      this.#pointerDirection = pointer;
      selectedRange = range;
      if (changed) queueSelectionChange();
    }

    addRange(range: unknown): void {
      if (!(range instanceof Range)) throw new RealmTypeError("Expected a Range");
      const start = range.startContainer === document ? session.dom.root : idFromWrapper(range.startContainer);
      const end = range.endContainer === document ? session.dom.root : idFromWrapper(range.endContainer);
      if (this.#range === null && start !== undefined && end !== undefined &&
          session.isDocumentAttached(start) && session.isDocumentAttached(end)) this.#setRange(range, range.collapsed ? "none" : "forward");
    }

    getRangeAt(index: unknown): Range {
      const range = this.#visibleRange;
      if ((Number(index) >>> 0) !== 0 || range === null) {
        throw new DOMException("Selection has no range at this index", "IndexSizeError");
      }
      return range;
    }

    removeRange(range: unknown): void {
      if (!(range instanceof Range)) throw new RealmTypeError("Expected a Range");
      if (range !== this.#visibleRange) throw new DOMException("The range is not in this selection", "NotFoundError");
      this.removeAllRanges();
    }

    removeAllRanges(): void { this.#setRange(null, "none"); }
    empty(): void { this.removeAllRanges(); }

    collapse(node: unknown, offset: unknown = 0): void {
      if (arguments.length === 0) throw new RealmTypeError("Selection.collapse requires a node");
      if (node == null) { this.removeAllRanges(); return; }
      const id = rangeNodeId(node);
      const at = rangeOffset(id, offset);
      if (!session.isDocumentAttached(id)) return;
      const range = new Range();
      range.setStart(node, at);
      range.collapse(true);
      this.#setRange(range, "none");
    }

    setPosition(node: unknown, offset?: unknown): void {
      if (arguments.length === 0) throw new RealmTypeError("Selection.setPosition requires a node");
      this.collapse(node, offset);
    }

    #collapseEndpoint(toStart: boolean): void {
      if (this.#range === null) throw new DOMException("Selection is empty", "InvalidStateError");
      const next = this.#range.cloneRange();
      next.collapse(toStart);
      this.#setRange(next, "none");
    }

    collapseToStart(): void { this.#collapseEndpoint(true); }
    collapseToEnd(): void { this.#collapseEndpoint(false); }

    setBaseAndExtent(anchor: unknown, anchorOffset: unknown, focus: unknown, focusOffset: unknown): void {
      if (arguments.length < 4) throw new RealmTypeError("Selection.setBaseAndExtent requires four arguments");
      const start = rangeNodeId(anchor);
      const end = rangeNodeId(focus);
      const a = rangeOffset(start, anchorOffset);
      const b = rangeOffset(end, focusOffset);
      if (!session.isDocumentAttached(start) || !session.isDocumentAttached(end)) return;
      this.#setBoundaries(start, a, end, b);
    }

    #setBoundaries(start: NodeId, a: number, end: NodeId, b: number, pointer = false): void {
      const order = rangeOrder(start, a, end, b);
      if (order === null) { this.collapse(eventView(end), b); return; }
      const next = new Range();
      next.setStart(eventView(order > 0 ? end : start), order > 0 ? b : a);
      next.setEnd(eventView(order > 0 ? start : end), order > 0 ? a : b);
      this.#setRange(next, order > 0 ? "backward" : order < 0 ? "forward" : "none", pointer);
    }

    extend(focus: unknown, offset: unknown = 0): void {
      const id = rangeNodeId(focus);
      if (!session.isDocumentAttached(id)) return;
      if (this.#range === null) throw new DOMException("Selection is empty", "InvalidStateError");
      this.setBaseAndExtent(this.anchorNode, this.anchorOffset, focus, offset);
    }

    selectAllChildren(node: unknown): void {
      const id = rangeNodeId(node);
      if (session.dom.nodes.get(id)?.kind === "doctype") throw new DOMException("DocumentType cannot be selected", "InvalidNodeTypeError");
      if (domTreeRootOf(session.dom, id) !== session.dom.root) return;
      this.setBaseAndExtent(node, 0, node, session.dom.nodes.get(id)?.children.length ?? 0);
    }

    containsNode(node: unknown, allowPartial = false): boolean {
      const id = rangeNodeId(node);
      const range = this.#range;
      if (range === null || domTreeRootOf(session.dom, id) !== session.dom.root) return false;
      const length = rangeNodeLength(id);
      const comparedToStart = rangeOrder(id, allowPartial ? length : 0, rangeNodeId(range.startContainer), range.startOffset);
      const comparedToEnd = rangeOrder(id, allowPartial ? 0 : length, rangeNodeId(range.endContainer), range.endOffset);
      return comparedToStart !== null && comparedToEnd !== null && comparedToStart >= 0 && comparedToEnd <= 0;
    }

    toString(): string { return selectedText(); }
  }
  const selection = new Selection(selectionToken);
  const getSelection = (): Selection => selection;

  const createTreeWalker = (root: unknown, whatToShow?: number, filter?: unknown): TreeWalker =>
    new TreeWalker({
      get: (id) => session.dom.nodes.get(id),
      wrap: (id) => id === session.dom.root ? document : makeElementCached(id),
      id: (value) => value === document ? session.dom.root : idFromWrapper(value),
    }, root, whatToShow, filter);
  let input: DocumentInput | null = null;
  let executingInput: DocumentInput | null = null;
  const parserInsertions = new Map<NodeId, DocumentInput>();
  let readyState = options.parserScript === undefined ? "complete" : "loading";
  let documentVersion = 0;
  let RealmPromise = Promise;
  let RealmArray = Array;
  let realmObjectPrototype: object = Object.prototype;
  let fontReadyPromise: Promise<object> | undefined;
  let fulfillFontReady: ((value: object) => void) | undefined;
  let fontLayoutEpoch = -1;
  let fontCycle = 0;
  let waitingForFonts = false;
  let fontReadinessDisposed = false;
  const makeFontReadyPromise = (): Promise<object> => {
    const promise = new RealmPromise<object>((resolve) => { fulfillFontReady = resolve; });
    fontReadyPromise = promise;
    return promise;
  };
  const checkFontReadiness = (): void => {
    if (fontReadyPromise === undefined || waitingForFonts || fontReadinessDisposed ||
        readyState !== "complete" || options.hasPendingStylesheets?.() === true) return;
    const layoutEpoch = (): number => session.layoutGeometryEpoch + session.uiEpoch + session.mediaEpoch + session.fontRevision;
    let pending = session.pendingFonts();
    if (fontLayoutEpoch !== layoutEpoch()) {
      do {
        fontLayoutEpoch = layoutEpoch();
        const tree = session.layoutSnapshot(geometryViewport());
        walkFragmentPositions(tree, (fragment) => {
          const node = session.dom.nodes.get(fragment.node);
          if (node?.namespaceURI === SVG_NAMESPACE && node.tag === "svg") {
            prepareSvgTextFonts(session.dom, node, id => session.layoutSnapshotStyle(tree, id) ?? styleOf(id), session.fontScope);
          }
        });
        pending = session.pendingFonts();
      } while (pending.length === 0 && fontLayoutEpoch !== layoutEpoch());
    }
    if (session.fontLoadingCycle !== fontCycle) {
      if (fulfillFontReady === undefined) fontReadyPromise = makeFontReadyPromise();
      fontCycle = session.fontLoadingCycle;
    }
    if (pending.length === 0) {
      fulfillFontReady?.(documentFonts);
      fulfillFontReady = undefined;
      return;
    }
    waitingForFonts = true;
    void Promise.allSettled(pending).then(() => {
      waitingForFonts = false;
      checkFontReadiness();
    });
  };
  const { FontFace, fonts: documentFonts } = createFontFaceSet({
    create: (family, source, descriptors) => session.createScriptedFont(family, source, descriptors),
    fonts: (families, selection, sample) => session.cssWebFonts(families, selection, sample),
    set: (font, enabled) => session.setScriptedFont(font, enabled),
    ready: () => {
      fontReadyPromise ??= makeFontReadyPromise();
      checkFontReadiness();
      return fontReadyPromise;
    },
    status: () => session.pendingFonts().length > 0 ? "loading" : "loaded",
  }, {
    array: () => RealmArray,
    promise: () => RealmPromise,
    typeError: (message) => new RealmTypeError(message),
  });
  const setReadiness = (state: string): void => {
    if (readyState === state) return;
    readyState = state;
    dispatch(session.dom.root, platformEvent("readystatechange"));
    if (state === "complete" && fontReadyPromise !== undefined) checkFontReadiness();
  };
  const ensureHtmlDocument = (): void => {
    if (session.contentType !== "text/html") throw new DOMException("Dynamic markup requires an HTML document", "InvalidStateError");
  };
  const runInputScript = (stream: DocumentInput, node: NodeId, active: () => boolean, execute: (task: () => void) => void) =>
    options.onWrittenScript?.(node, active, (task) => execute(() => {
      const previous = executingInput;
      executingInput = stream;
      try {
        task();
      } finally {
        executingInput = previous;
      }
    }));
  const openDocumentInput = (): DocumentInput | null => {
    if (options.parserScript?.() != null || executingInput !== null) return input;
    input?.cancel();
    for (const [id] of listeners) {
      if (isConnectedToDocument(session.dom, id)) listeners.delete(id);
    }
    for (const name of bodyWindowHandlerNames) bodyWindowHandlers[name] = null;
    textHistory.clear();
    options.onDocumentOpened?.();
    const root = session.dom.root;
    session.editChildList(root, session.dom.nodes.get(root)?.children ?? [], [], null);
    session.setDocumentMode("no-quirks");
    documentVersion += 1;
    mutations += 1;
    readyState = "loading";
    const replacement: DocumentInput = new DocumentInput(session, { parent: root, before: null, fragment: false }, {
      script: (node, active, execute) => runInputScript(replacement, node, active, execute),
      changed: () => { mutations += 1; },
      closed: () => {
        if (input !== replacement) return;
        input = null;
        if (options.onDocumentClosed !== undefined) options.onDocumentClosed();
        else {
          fireDocumentLifecycleEvents();
          setReadiness("complete");
        }
      },
    });
    input = replacement;
    return replacement;
  };
  const writeDocument = (values: unknown[], newline: boolean): void => {
    const content = values.map(coerceGuestString).join("") + (newline ? "\n" : "");
    ensureHtmlDocument();
    const stream = executingInput ?? input;
    if (stream !== null) {
      stream.write(content);
      return;
    }
    const script = options.parserScript?.() ?? null;
    if (script === null) {
      if (options.ignoreDestructiveWrite?.() === true) return;
      openDocumentInput()?.write(content);
      return;
    }
    let insertion = parserInsertions.get(script);
    if (insertion === undefined) {
      const scriptParent = session.dom.nodes.get(script)?.parent;
      if (scriptParent == null) return;
      const inHead = session.dom.nodes.get(scriptParent)?.tag === "head";
      const parent = inHead ? elementIdsByTagName(session.dom.root, "body")[0] ?? scriptParent : scriptParent;
      const children = session.dom.nodes.get(parent)?.children ?? [];
      const before = children[parent === scriptParent ? children.indexOf(script) + 1 : 0] ?? null;
      const fragment: DocumentInput = new DocumentInput(session, { parent, before, fragment: true }, {
        script: (node, active, execute) => runInputScript(fragment, node, active, execute),
        changed: () => { mutations += 1; },
        closed: () => { parserInsertions.delete(script); },
      });
      insertion = fragment;
      parserInsertions.set(script, insertion);
    }
    insertion.write(content);
  };

  let documentHidden = options.initiallyHidden === true;
  const document = {
    open(...args: unknown[]): unknown {
      if (args.length >= 3) return options.openWindow?.(args[0], args[1], args[2]) ?? null;
      ensureHtmlDocument();
      openDocumentInput();
      return document;
    },
    write(...values: unknown[]): void {
      writeDocument(values, false);
    },
    writeln(...values: unknown[]): void {
      writeDocument(values, true);
    },
    close(): void {
      ensureHtmlDocument();
      input?.close();
    },
    createTreeWalker,
    createRange(): Range { return new Range(); },
    getSelection,
    caretPositionFromPoint,
    get nodeType(): number {
      return 9;
    },
    get nodeName(): string {
      return "#document";
    },
    get baseURI(): string {
      return session.baseUrl;
    },
    get adoptedStyleSheets(): object[] {
      return adoptedList(session.dom.root).view;
    },
    set adoptedStyleSheets(value: unknown) {
      adoptSheets(session.dom.root, value);
    },
    get styleSheets(): object[] {
      return documentStyleSheetsList();
    },
    get location(): unknown {
      if (options.locationBox !== undefined && options.locationBox.current !== null) {
        return options.locationBox.current;
      }
      // Standalone callers: minimal Location-shaped parse of the session URL.
      try {
        const u = new HostURL(session.url);
        return {
          href: u.href,
          protocol: u.protocol,
          host: u.host,
          hostname: u.hostname,
          port: u.port,
          pathname: u.pathname,
          search: u.search,
          hash: u.hash,
          origin: u.origin,
          toString: () => u.href,
        };
      } catch {
        return null;
      }
    },
    get URL(): string {
      return session.documentUrl;
    },
    get documentURI(): string {
      return session.documentUrl;
    },
    get domain(): string {
      if (session.csp?.allowsSandbox("allow-same-origin") === false) return "";
      try {
        return new URL(session.requestUrl).hostname;
      } catch {
        return "";
      }
    },
    set domain(_v: unknown) {
      if (session.csp?.sandboxTokens !== undefined) {
        throw new DOMException("The document is sandboxed", "SecurityError");
      }
    },
    get referrer(): string {
      return session.referrer;
    },
    get title(): string {
      for (const [id, n] of session.dom.nodes) {
        if (n.kind === "element" && n.tag === "title" && isConnectedToDocument(session.dom, id)) {
          return textContentOf(session.dom, id).trim();
        }
      }
      return "";
    },
    set title(value: unknown) {
      for (const [id, n] of session.dom.nodes) {
        if (n.kind === "element" && n.tag === "title" && isConnectedToDocument(session.dom, id)) {
          replaceTextContent(session, id, coerceGuestString(value));
          mutations += 1;
          return;
        }
      }
      const head = session.contentType === "text/html" ? elementIdsByTagName(session.dom.root, "head")[0] : undefined;
      if (head === undefined) return;
      const title = session.createElement("title");
      session.appendChild(head, title);
      replaceTextContent(session, title, coerceGuestString(value));
      mutations += 1;
    },
    get characterSet(): string {
      return session.documentEncoding;
    },
    get charset(): string {
      return session.documentEncoding;
    },
    get inputEncoding(): string {
      return session.documentEncoding;
    },
    get compatMode(): string {
      return session.dom.nodes.get(session.dom.root)?.documentMode === "quirks" ? "BackCompat" : "CSS1Compat";
    },
    get scrollingElement(): object | null {
      return wrap(scrollingElementId() ?? null);
    },
    get contentType(): string {
      return session.contentType;
    },
    get documentElement(): object | null {
      return wrap(rootElementId() ?? null);
    },
    get doctype(): object | null { return documentTypeOf(session.dom.root); },
    get childNodes(): object {
      return makeNodeList(() => session.dom.nodes.get(session.dom.root)?.children ?? []);
    },
    get firstChild(): object | null {
      return wrap(session.dom.nodes.get(session.dom.root)?.children[0] ?? null);
    },
    get lastChild(): object | null {
      return wrap(session.dom.nodes.get(session.dom.root)?.children.at(-1) ?? null);
    },
    get children(): object {
      return collectionFor(session.dom.root, "children", () =>
        (session.dom.nodes.get(session.dom.root)?.children ?? []).filter(
          (childId) => session.dom.nodes.get(childId)?.kind === "element",
        ), () => collectionTreeEpoch,
      );
    },
    get images(): object {
      return collectionFor(session.dom.root, "images", () => elementIdsByTagName(session.dom.root, "img"), () => collectionTreeEpoch);
    },
    get head(): object | null {
      const html = rootElementId();
      const head = html === undefined ? undefined : session.dom.nodes.get(html)?.children.find(id => {
        const node = session.dom.nodes.get(id);
        return isHtmlElement(node) && node.tag === "head";
      });
      return wrap(head ?? null);
    },
    get body(): object | null {
      const children = session.dom.nodes.get(session.dom.root)?.children ?? [];
      const html = children.find((id) => session.dom.nodes.get(id)?.tag === "html");
      for (const id of html === undefined ? children : session.dom.nodes.get(html)?.children ?? []) {
        const tag = session.dom.nodes.get(id)?.tag;
        if (tag === "body" || tag === "frameset") return makeElementCached(id);
      }
      return null;
    },
    get scripts(): object {
      return collectionFor(session.dom.root, "scripts", () => elementIdsByTagName(session.dom.root, "script"), () => collectionTreeEpoch);
    },
    get currentScript(): object | null {
      const id = options.currentScriptBox?.current ?? null;
      return id !== null ? makeElementCached(id) : null;
    },
    get cookie(): string {
      if (session.csp?.allowsSandbox("allow-same-origin") === false) {
        throw new DOMException("The document has an opaque origin", "SecurityError");
      }
      return cookieJar.documentCookie(session.requestUrl);
    },
    set cookie(v: unknown) {
      if (session.csp?.allowsSandbox("allow-same-origin") === false) {
        throw new DOMException("The document has an opaque origin", "SecurityError");
      }
      cookieJar.storeFromDocument(session.requestUrl, coerceGuestString(v));
    },
    get readyState(): string {
      return readyState;
    },
    get fonts(): object {
      return documentFonts;
    },
    onvisibilitychange: null as GuestFn | null,
    get visibilityState(): string {
      return documentHidden ? "hidden" : "visible";
    },
    get hidden(): boolean {
      return documentHidden;
    },
    getAnimations(): object[] {
      resolveLayoutTree();
      return activeAnimations(session.dom.root, true);
    },
    addEventListener(type: unknown, callback: unknown, options?: unknown): void {
      addNodeListener(session.dom.root, type, callback, options);
    },
    removeEventListener(type: unknown, callback: unknown, options?: unknown): void {
      removeNodeListener(session.dom.root, type, callback, options);
    },
    dispatchEvent(event: unknown): boolean {
      return dispatch(session.dom.root, event as GuestEvent);
    },
    elementFromPoint(x: unknown, y: unknown): object | null { return hitElementAt(x, y); },
    elementsFromPoint(x: unknown, y: unknown): object[] { return hitElementsAt(x, y); },
    getElementById(id: unknown): object | null {
      return wrap(findByIdIndexed(String(id)));
    },
    /** HTML §6.5.2: the focused element, falling back to <body>/<html>. */
    get activeElement(): object | null {
      let active = focusedId;
      while (active !== null && session.dom.nodes.has(active)) {
        const root = enclosingShadowRootId(active);
        if (root === undefined) return makeElementCached(active);
        active = session.dom.nodes.get(root)?.parent ?? null;
      }
      const body = elementIdsByTagName(session.dom.root, "body")[0];
      return body !== undefined ? makeElementCached(body) : null;
    },
    hasFocus(): boolean {
      // HTML has-focus steps: the top window must be focused, and this
      // document must be the frame that currently holds the focused area.
      // A child frame owning focus makes the parent return false.
      return focusGroup.systemFocus && focusGroup.owner === docToken;
    },
    querySelector(selector: unknown): object | null {
      const ids = queryAll(String(selector), null, true);
      return ids.length > 0 ? makeElementCached(ids.at(0)!) : null;
    },
    querySelectorAll(selector: unknown): object {
      // Static NodeList: evaluated once at call time (DOM §8.2.3).
      const snapshot = queryAll(String(selector), null);
      return makeNodeList(() => snapshot);
    },
    getElementsByTagName(tag: unknown): object {
      return tagNameCollection(session.dom.root, tag);
    },
    getElementsByTagNameNS(namespace: unknown, localName: unknown): object {
      return namespaceCollection(session.dom.root, namespace, localName);
    },
    getElementsByClassName(names: unknown): object {
      return classNameCollection(session.dom.root, names);
    },
    createElement(tag: unknown, opts?: unknown): object {
      return withCeReactions(() => {
        // Custom Elements §4.5.1: `{ is: "x-foo" }` marks a customized built-in —
        // the `is` attribute lands before the upgrade check resolves it.
        const is = (opts as Record<string, unknown> | undefined)?.["is"];
        const name = is === undefined ? undefined : coerceGuestString(is);
        const id = session.createElement(String(tag), name);
        mutations += 1;
        if (name !== undefined) session.setAttribute(id, "is", name);
        return makeElementCached(id);
      });
    },
    createElementNS(namespace: unknown, tag: unknown): object { return createNamespacedElement(0, namespace, tag); },
    createAttribute(name: unknown): object { return attributeApi.create(document, name, document.contentType === "text/html"); },
    createAttributeNS(namespace: unknown, name: unknown): object { return attributeApi.createNS(document, namespace, name); },
    ...documentNodeFactories(0, session.contentType),
    importNode(node: unknown, deep?: unknown): object {
      return importNodeInto(0, node, deep);
    },
    /**
     * DOM: move `node` into this document. Same-document adoption only detaches
     * it. A different document runs `adoptedCallback` with the old document.
     */
    adoptNode(node: unknown): object {
      return adoptNodeInto(0, node);
    },
    implementation: documentImplementation(0),
    createEvent(eventType: unknown): object {
      // Real event instances so initEvent/initCustomEvent and dispatch share
      // one implementation with guest-constructed events. Legacy createEvent
      // yields an UNINITIALIZED event: empty type until initEvent runs.
      const kind = coerceGuestString(eventType);
      if (kind === "CustomEvent") return new CustomEvent("");
      if (kind === "MouseEvent" || kind === "MouseEvents") return new MouseEvent("");
      if (kind === "PointerEvent") return new PointerEvent("");
      if (kind === "TouchEvent") return new TouchEvent("");
      if (kind === "KeyboardEvent") return new KeyboardEvent("");
      if (kind === "FocusEvent") return new FocusEvent("");
      if (kind === "InputEvent") return new InputEvent("");
      if (kind === "WheelEvent") return new WheelEvent("");
      if (kind === "CompositionEvent") return new CompositionEvent("");
      if (kind === "AnimationEvent") return new AnimationEvent("");
      return new Event("");
    },
    createEventObject(): { data: unknown; type: string } {
      return { data: undefined, type: "" };
    },
    fireEvent(type: unknown, event?: unknown): boolean {
      const ev =
        event !== null && typeof event === "object"
          ? { ...(event), type: coerceGuestString(type).replace(/^on/, "") }
          : { type: coerceGuestString(type).replace(/^on/, "") };
      return document.dispatchEvent(ev);
    },
    hasChildNodes(): boolean {
      return (session.dom.nodes.get(session.dom.root)?.children.length ?? 0) > 0;
    },
    normalize(): void {
      if (normalizeSubtree(session.dom.root)) mutations += 1;
    },
    removeChild(child: unknown): unknown {
      return removeWrappedChild(session.dom.root, child);
    },
    appendChild(child: unknown): unknown { return insertDocumentChild(session.dom.root, child, null); },
    insertBefore(child: unknown, before: unknown): unknown { return insertDocumentChild(session.dom.root, child, before); },
    contains(other: unknown): boolean {
      const id = idFromWrapper(other);
      return id !== undefined && containsNode(session.dom, session.dom.root, id);
    },
    compareDocumentPosition(other: unknown): number {
      const otherId = idFromWrapper(other);
      if (otherId === undefined) throw new TypeError("compareDocumentPosition requires a Node");
      return compareNodeDocumentPosition(session.dom.root, otherId);
    },
    ...NODE_DOCUMENT_POSITION_CONSTANTS,
  };
  idOf.set(document, session.dom.root);
  documentViews.set(document, options.documentView ?? options.windowEventTarget ?? null);
  documentTimelines.set(document, documentTimeline);
  documentRef = document;
  docWrapperById.set(0, document);
  wrapperCache.set(session.dom.root, document);
  nodeCloneSources.set(document, { source: localCloneSource, id: session.dom.root });

  Object.setPrototypeOf(document, (xmlNavigation ? XMLDocument : DocumentCtor).prototype as object);
  const HTMLCanvasElementCtor = function HTMLCanvasElement(this: unknown) {
    return constructHTMLElement(new.target, HTMLCanvasElementCtor.prototype as object, this);
  } as unknown as new () => object;
  // RFC 0035: HTMLMediaElement — the common <video>/<audio> base interface.
  const HTMLMediaElementCtor = function HTMLMediaElement() {} as unknown as new () => object;
  Object.setPrototypeOf(HTMLMediaElementCtor.prototype as object, HTMLElementCtor.prototype as object);
  // WebIDL interface constants live on the constructor too (instances get
  // the same names from mediaDescriptors' own-property `consts`).
  Object.defineProperties(HTMLMediaElementCtor, {
    NETWORK_EMPTY: { value: 0 }, NETWORK_IDLE: { value: 1 },
    NETWORK_LOADING: { value: 2 }, NETWORK_NO_SOURCE: { value: 3 },
    HAVE_NOTHING: { value: 0 }, HAVE_METADATA: { value: 1 },
    HAVE_CURRENT_DATA: { value: 2 }, HAVE_FUTURE_DATA: { value: 3 },
    HAVE_ENOUGH_DATA: { value: 4 },
  });

  /**
   * The HTML element interface map (HTML §4.13): every tag with a distinct
   * DOM interface gets its own constructor whose prototype chains to
   * HTMLElement.prototype, so `instanceof HTMLAnchorElement` works and
   * `new HTMLAnchorElement()` creates the matching element. This is the real
   * platform surface — bundles feature-check these constructors constantly.
   */
  const HTML_INTERFACE_TAGS: ReadonlyArray<readonly [string, string]> = [
    ["HTMLAnchorElement", "a"],
    ["HTMLAreaElement", "area"],
    ["HTMLAudioElement", "audio"],
    ["HTMLBaseElement", "base"],
    ["HTMLBodyElement", "body"],
    ["HTMLBRElement", "br"],
    ["HTMLButtonElement", "button"],
    ["HTMLCanvasElement", "canvas"],
    ["HTMLDataElement", "data"],
    ["HTMLDataListElement", "datalist"],
    ["HTMLDetailsElement", "details"],
    ["HTMLDialogElement", "dialog"],
    ["HTMLDivElement", "div"],
    ["HTMLDListElement", "dl"],
    ["HTMLEmbedElement", "embed"],
    ["HTMLFieldSetElement", "fieldset"],
    ["HTMLFormElement", "form"],
    ["HTMLHeadingElement", "h1"],
    ["HTMLHeadElement", "head"],
    ["HTMLHGroupElement", "hgroup"],
    ["HTMLHRElement", "hr"],
    ["HTMLHtmlElement", "html"],
    ["HTMLIFrameElement", "iframe"],
    ["HTMLImageElement", "img"],
    ["HTMLInputElement", "input"],
    ["HTMLLabelElement", "label"],
    ["HTMLLegendElement", "legend"],
    ["HTMLLIElement", "li"],
    ["HTMLLinkElement", "link"],
    ["HTMLMapElement", "map"],
    ["HTMLMenuElement", "menu"],
    ["HTMLMetaElement", "meta"],
    ["HTMLMeterElement", "meter"],
    ["HTMLModElement", "del"],
    ["HTMLObjectElement", "object"],
    ["HTMLOListElement", "ol"],
    ["HTMLOptGroupElement", "optgroup"],
    ["HTMLOptionElement", "option"],
    ["HTMLOutputElement", "output"],
    ["HTMLParagraphElement", "p"],
    ["HTMLParamElement", "param"],
    ["HTMLPictureElement", "picture"],
    ["HTMLPreElement", "pre"],
    ["HTMLProgressElement", "progress"],
    ["HTMLQuoteElement", "blockquote"],
    ["HTMLScriptElement", "script"],
    ["HTMLSelectElement", "select"],
    ["HTMLSlotElement", "slot"],
    ["HTMLSourceElement", "source"],
    ["HTMLSpanElement", "span"],
    ["HTMLStyleElement", "style"],
    ["HTMLTableCaptionElement", "caption"],
    ["HTMLTableCellElement", "td"],
    ["HTMLTableColElement", "col"],
    ["HTMLTableElement", "table"],
    ["HTMLTableRowElement", "tr"],
    ["HTMLTableSectionElement", "tbody"],
    ["HTMLTemplateElement", "template"],
    ["HTMLTextAreaElement", "textarea"],
    ["HTMLTimeElement", "time"],
    ["HTMLTitleElement", "title"],
    ["HTMLTrackElement", "track"],
    ["HTMLUListElement", "ul"],
    ["HTMLVideoElement", "video"],
    ["HTMLUnknownElement", "unknown"],
  ];

  /** name → constructor; also the map used to pick a wrapper's prototype. */
  const qualityRecords = new WeakMap<object, Record<string, number>>();
  function VideoPlaybackQuality(): never { throw new RealmTypeError("Illegal constructor"); }
  for (const key of ["creationTime", "totalVideoFrames", "droppedVideoFrames", "corruptedVideoFrames"]) {
    Object.defineProperty(VideoPlaybackQuality.prototype, key, { enumerable: true, configurable: true, get(this: object) {
      const value = qualityRecords.get(this);
      if (!value) throw new RealmTypeError("Expected VideoPlaybackQuality");
      return value[key];
    } });
  }
  Object.defineProperty(VideoPlaybackQuality.prototype, Symbol.toStringTag, { value: "VideoPlaybackQuality", configurable: true });
  const htmlInterfaceCtors = new Map<string, { ctor: new () => object; tag: string }>();
  for (const [name, tag] of HTML_INTERFACE_TAGS) {
    if (name === "HTMLCanvasElement") {
      htmlInterfaceCtors.set(name, { ctor: HTMLCanvasElementCtor, tag });
      continue;
    }
    const ctor = function (this: unknown, _w?: unknown, _h?: unknown): object {
      return constructHTMLElement(new.target, ctor.prototype as object, this);
    } as unknown as new () => object;
    Object.setPrototypeOf(
      ctor.prototype as object,
      name === "HTMLAudioElement" || name === "HTMLVideoElement"
        ? (HTMLMediaElementCtor.prototype as object)
        : (HTMLElementCtor.prototype as object),
    );
    if (tag === "a" || tag === "area" || tag === "base" || tag === "form") {
      const targetElement = (receiver: unknown): NodeId => {
        const id = requireElementId(receiver);
        const node = session.dom.nodes.get(id);
        if (!isHtmlElement(node) || node.tag !== tag) throw new RealmTypeError(`Expected an ${name}`);
        return id;
      };
      Object.defineProperty(ctor.prototype, "target", {
        configurable: true, enumerable: true,
        get(this: unknown): string { return session.dom.nodes.get(targetElement(this))?.attrs?.get("target") ?? ""; },
        set(this: unknown, value: unknown) { reflectStr.set(targetElement(this), "target", value); },
      });
    }
    if (tag === "img") {
      Object.defineProperty(ctor.prototype, "decode", {
        configurable: true, enumerable: true, writable: true,
        value(this: unknown): Promise<void> {
          const id = idFromWrapper(this);
          if (id === undefined || session.dom.nodes.get(id)?.tag !== "img") return RealmPromise.reject(new RealmTypeError("Expected an HTMLImageElement"));
          return decodeImage(id, this as object);
        },
      });
    }
    if (tag === "video") {
      const videoState = (receiver: unknown) => {
        const id = idFromWrapper(receiver);
        if (id === undefined || session.dom.nodes.get(id)?.tag !== "video") throw new RealmTypeError("Expected an HTMLVideoElement");
        return options.media?.state(id);
      };
      Object.defineProperties(ctor.prototype, {
        getVideoPlaybackQuality: {
          configurable: true, enumerable: true, writable: true,
          value(this: unknown) {
            const state = videoState(this);
            const data = state ? options.media!.playbackQuality(state) :
              { totalVideoFrames: 0, droppedVideoFrames: 0, corruptedVideoFrames: 0 };
            const record = Object.create(VideoPlaybackQuality.prototype as object) as object;
            qualityRecords.set(record, { creationTime: animationTime(), ...data });
            return record;
          },
        },
        requestVideoFrameCallback: {
          configurable: true, enumerable: true, writable: true,
          value(this: unknown, callback: unknown): number {
            const state = videoState(this);
            if (typeof callback !== "function") throw new RealmTypeError("Expected a video frame callback");
            return state === undefined ? 0 : options.media!.requestVideoFrameCallback(state, (now, metadata) => {
              Reflect.apply(callback, undefined, [now, metadata]);
            });
          },
        },
        cancelVideoFrameCallback: {
          configurable: true, enumerable: true, writable: true,
          value(this: unknown, id: unknown): void {
            const state = videoState(this);
            if (arguments.length === 0 || typeof id === "bigint" || typeof id === "symbol") {
              throw new RealmTypeError("Expected a video frame callback identifier");
            }
            const handle = Number(id) >>> 0;
            if (state !== undefined) options.media!.cancelVideoFrameCallback(state, handle);
          },
        },
      });
    }
    if (tag === "details") {
      Object.defineProperty(ctor.prototype, "open", {
        configurable: true, enumerable: true,
        get(this: unknown): boolean { return hasElementAttr(requireElementId(this), "open"); },
        set(this: unknown, value: unknown) {
          const id = requireElementId(this);
          withCeReactions(() => {
            if (value) session.setAttribute(id, "open", "");
            else session.removeAttribute(id, "open");
            mutations += 1;
          });
        },
      });
    }
    if (tag === "ol" || tag === "ul" || tag === "li") {
      const listId = (receiver: unknown): NodeId => {
        const id = idFromWrapper(receiver);
        const node = id === undefined ? undefined : session.dom.nodes.get(id);
        if (id === undefined || !isHtmlElement(node) || node.tag !== tag) throw new RealmTypeError(`Expected an ${name}`);
        return id;
      };
      if (tag !== "ul") {
        const attribute = tag === "ol" ? "start" : "value";
        const fallback = tag === "ol" ? 1 : 0;
        Object.defineProperty(ctor.prototype, attribute, {
          configurable: true, enumerable: true,
          get(this: unknown): number {
            const value = reflectLong.get(listId(this), attribute, fallback);
            return (value | 0) === value ? value : fallback;
          },
          set(this: unknown, value: unknown) {
            const id = listId(this);
            if (typeof value === "symbol" || typeof value === "bigint") throw new RealmTypeError("Expected a number");
            withCeReactions(() => reflectLong.set(id, attribute, +(value as number) | 0));
          },
        });
      }
      if (tag !== "li") {
        Object.defineProperty(ctor.prototype, "type", {
          configurable: true, enumerable: true,
          get(this: unknown): string { return reflectStr.get(listId(this), "type"); },
          set(this: unknown, value: unknown) { withCeReactions(() => reflectStr.set(listId(this), "type", value)); },
        });
      }
      if (tag === "ol") {
        Object.defineProperty(ctor.prototype, "reversed", {
          configurable: true, enumerable: true,
          get(this: unknown): boolean { return reflectBool.get(listId(this), "reversed"); },
          set(this: unknown, value: unknown) { withCeReactions(() => reflectBool.set(listId(this), "reversed", value)); },
        });
      }
    }
    if (tag === "slot") {
      const slotIdFor = (receiver: unknown): NodeId => {
        const id = idFromWrapper(receiver);
        if (id === undefined || session.dom.nodes.get(id)?.tag !== "slot") throw new RealmTypeError("Expected an HTMLSlotElement");
        return id;
      };
      Object.defineProperties(ctor.prototype, {
        name: {
          configurable: true, enumerable: true,
          get(this: unknown): string { return session.dom.nodes.get(slotIdFor(this))?.attrs?.get("name") ?? ""; },
          set(this: unknown, value: unknown) { withCeReactions(() => reflectStr.set(slotIdFor(this), "name", value)); },
        },
        assignedNodes: {
          configurable: true, enumerable: true, writable: true,
          value(this: unknown, opts?: unknown): object[] {
            return flattenedSlotables(slotIdFor(this), slotFlatten(opts)).map(makeElementCached);
          },
        },
        assignedElements: {
          configurable: true, enumerable: true, writable: true,
          value(this: unknown, opts?: unknown): object[] {
            return flattenedSlotables(slotIdFor(this), slotFlatten(opts))
              .filter((id) => session.dom.nodes.get(id)?.kind === "element").map(makeElementCached);
          },
        },
        assign: {
          configurable: true, enumerable: true, writable: true,
          value(this: unknown, ...items: unknown[]): void {
            const slot = slotIdFor(this);
            const ids = items.map((item) => {
              const id = idFromWrapper(item);
              const node = id === undefined ? undefined : session.dom.nodes.get(id);
              if (node?.kind === "text" || (node?.kind === "element" && !(node.tag ?? "").startsWith("#"))) return node.id;
              throw new RealmTypeError("Slot assignments require Elements or Text nodes");
            });
            const roots = session.assignManualSlot(slot, ids);
            if (roots.length > 0) {
              mutations += 1;
              updateSlotChanges(roots);
            }
          },
        },
      });
    }
    htmlInterfaceCtors.set(name, { ctor, tag });
  }
  function Option(text?: unknown, value?: unknown, defaultSelected?: unknown, selected?: unknown): object {
    const id = session.createElement("option");
    if (text !== undefined) session.appendChild(id, session.createTextNode(coerceGuestString(text)));
    if (value !== undefined) session.setAttribute(id, "value", coerceGuestString(value));
    if (defaultSelected) session.setAttribute(id, "selected", "");
    setOptionSelected(id, Boolean(selected));
    mutations += 1;
    return makeElementCached(id);
  }
  Option.prototype = htmlInterfaceCtors.get("HTMLOptionElement")!.ctor.prototype as object;
  function ImageCtor(width?: unknown, height?: unknown): object {
    const id = session.createElement("img");
    const wrapper = makeElementCached(id);
    if (width !== undefined) session.setAttribute(id, "width", String(Math.max(0, Math.floor(Number(width) || 0))));
    if (height !== undefined) session.setAttribute(id, "height", String(Math.max(0, Math.floor(Number(height) || 0))));
    return wrapper;
  }
  ImageCtor.prototype = htmlInterfaceCtors.get("HTMLImageElement")!.ctor.prototype as object;
  /** A wrapper for `tag` gets `ctor.prototype` when the tag has its own interface. */
  const tagPrototypes = new Map<string, object>();
  for (const { ctor, tag } of htmlInterfaceCtors.values()) {
    if (!tagPrototypes.has(tag)) tagPrototypes.set(tag, ctor.prototype as object);
  }
  const interfaceCtorForTag = (tag: string): object | null => tagPrototypes.get(tag) ?? null;
  Object.setPrototypeOf(HTMLCanvasElementCtor.prototype, HTMLElementCtor.prototype as object);
  const CanvasRenderingContext2DCtor = function CanvasRenderingContext2D() {} as unknown as new () => object;
  const initializeOffscreenCanvas = function(this: CanvasEventTarget, w?: unknown, h?: unknown) {
    const { root, nodes } = session.dom;
    const documentElement = nodes.get(root)?.children.find((id) => nodes.get(id)?.kind === "element");
    const inheritedDirection = canvasDirection(documentElement);
    let bw = Math.max(0, Math.floor(Number(w) || 0));
    let bh = Math.max(0, Math.floor(Number(h) || 0));
    let cached: object | null = null;
    let engine: Canvas2DEngine | null = null;
    let glSurface: CanvasWebGLSurface | null = null;
    const ensure = (): Canvas2DEngine => {
      if (engine === null) {
        engine = new Canvas2DEngine(bw, bh, { fontScope: session.fontScope, sourceDirection: () => inheritedDirection });
        canvasObjects.set(this, engine);
      }
      return engine;
    };
    Object.defineProperty(this, "width", {
      enumerable: true,
      get: () => bw,
      // OffscreenCanvas width/height setters resize the bitmap (and reset
      // context state) — same "set bitmap dimensions" algorithm as <canvas>.
      set: (v: unknown) => {
        bw = Math.max(0, Math.floor(Number(v) || 0));
        engine?.resize(bw, bh);
        glSurface?.resize(bw, bh);
      },
    });
    Object.defineProperty(this, "height", {
      enumerable: true,
      get: () => bh,
      set: (v: unknown) => {
        bh = Math.max(0, Math.floor(Number(v) || 0));
        engine?.resize(bw, bh);
        glSurface?.resize(bw, bh);
      },
    });
    Object.defineProperty(this, "getContext", {
      enumerable: true,
      value: (type: unknown, opts?: unknown): object | null => {
        const kind = coerceGuestString(type).toLowerCase();
        if (kind === "webgl" || kind === "experimental-webgl") {
          if (engine !== null) return null;
          if (glSurface === null) {
            const attrs = typeof opts === "object" && opts !== null ? opts as GLContextAttributes : undefined;
            glSurface = makeCanvasWebGLSurface(bw, bh, this, attrs, {
              ...textureSourceOptions,
              contextEvent: type => this.dispatchEvent(contextEvent(type)),
            });
            if (glSurface === null) return null;
            offscreenWebGL.set(this, glSurface);
            webglCanvases.add(glSurface);
          }
          return glSurface.api;
        }
        if (kind !== "2d" || glSurface !== null) return null;
        if (cached === null) {
          const eng = ensure();
          cached = canvas2dApi(eng, {
            canvasRef: () => this,
            imageData: ImageData,
            pixelArray: () => RealmPixelArray,
            typeError: (message) => new RealmTypeError(message),
            resolveImage: (source) => {
              if (typeof source === "object" && source !== null) {
                const bmp = bitmapImages.get(source);
                if (bmp !== undefined) return bmp;
              }
              const id = idOf.get(source as object);
              return id === undefined ? undefined : decodedImageSource(id);
            },
            resolveCanvas: (source) =>
              typeof source === "object" && source !== null ? canvasObjects.get(source) : undefined,
            isCanvasSource: isCanvasDrawSource,
            isCrossOriginImage: (source) => {
              const sid = idOf.get(source as object);
              return sid !== undefined && crossOriginImageElement(sid);
            },
          });
        }
        void opts;
        return cached;
      },
    });
    Object.defineProperty(this, "transferToImageBitmap", {
      enumerable: true,
      value: (): object => {
        if (glSurface !== null) {
          const image = glSurface.snapshot();
          const bitmap = makeImageBitmap({ ...image, pixels: image.pixels.slice() });
          glSurface.clearDrawingBuffer();
          return bitmap;
        }
        const img = ensure().rasterize();
        const bitmap = makeImageBitmap(
          img ?? { width: bw, height: bh, pixels: new Uint8ClampedArray(bw * bh * 4) },
        );
        // Transferring consumes the canvas's bitmap (the context stays usable
        // and starts from a cleared surface).
        ensure().reset();
        return bitmap;
      },
    });
  };
  const OffscreenCanvasCtor = class OffscreenCanvas extends CanvasEventTarget {
    constructor(w?: unknown, h?: unknown) {
      super();
      initializeOffscreenCanvas.call(this, w, h);
    }
  };
  // RFC 0036: `WebGLRenderingContext` — interface object (non-constructible
  // per WebIDL); ctx objects carry its prototype so `instanceof` works.
  const WebGLRenderingContextCtor = function WebGLRenderingContext(): object {
    throw new TypeError("Illegal constructor");
  } as unknown as new () => object;
  WebGLRenderingContextCtor.prototype = WebGLRenderingContextProto;
  // -------------------------------------------------------------------------
  // Observers (DOM §"mutation observers"; IntersectionObserver; ResizeObserver)
  //
  // MutationObserver rides the session's synchronous mutation sink and batches
  // records into ONE compound microtask per notification round (DOM §"queue a
  // mutation observer compound microtask"). ResizeObserver/IntersectionObserver
  // are RENDERING-STEP observers: they evaluate against the FragmentTree at
  // frame boundaries (tickAnimations) and on a scheduled microtask after
  // observe()/mutations — never synchronously inside a DOM write.
  // -------------------------------------------------------------------------

  const enqueueMicrotask =
    options.queueMicrotask ?? ((fn: () => void) => queueMicrotask(fn));

  interface RectObj {
    readonly x: number;
    readonly y: number;
    readonly width: number;
    readonly height: number;
    readonly top: number;
    readonly left: number;
    readonly right: number;
    readonly bottom: number;
    toJSON(): object;
  }
  const rectObj = (x: number, y: number, w: number, h: number): RectObj => {
    return new DOMRectReadOnly(x, y, w, h);
  };

  /** node → layout fragment index built once per geometry evaluation pass. */
  type FragmentIndex = Pick<ReadonlyMap<NodeId, Fragment>, "get" | "has">;

  // -- MutationObserver -------------------------------------------------------

  interface MutationInit {
    readonly childList: boolean;
    readonly attributes: boolean;
    readonly characterData: boolean;
    readonly subtree: boolean;
    readonly attributeOldValue: boolean;
    readonly characterDataOldValue: boolean;
    readonly attributeFilter: readonly string[] | null;
  }
  interface MutationRecordObj {
    readonly type: string;
    readonly target: object | null;
    readonly addedNodes: object;
    readonly removedNodes: object;
    readonly previousSibling: object | null;
    readonly nextSibling: object | null;
    readonly attributeName: string | null;
    readonly attributeNamespace: string | null;
    readonly oldValue: string | null;
  }
  interface MutationObserverIface {
    observe(target: unknown, init?: unknown): void;
    disconnect(): void;
    takeRecords(): MutationRecordObj[];
  }
  /**
   * A copy of an ancestor's `subtree` registration, parked on a node that was
   * just removed. It keeps mutations inside that detached subtree visible
   * until the next mutation-observer checkpoint, then it is dropped.
   */
  interface TransientRegistration {
    /** The removed node the copy is attached to. */
    readonly node: NodeId;
    /** The ancestor registration this copy was taken from. */
    readonly source: NodeId;
    readonly init: MutationInit;
  }
  const mutationObservers = new Set<{
    readonly regs: Map<NodeId, MutationInit>;
    transients: TransientRegistration[];
    queue: MutationRecordObj[];
    readonly cb: (records: MutationRecordObj[], obs: unknown) => void;
  }>();
  let mutationMicrotaskQueued = false;

  const staticNodeList = (ids: readonly NodeId[]): object => {
    const snapshot = [...ids];
    return makeNodeList(() => snapshot);
  };
  const wrapOrNull = (id: NodeId | null): object | null => id === null ? null : eventView(id);

  class MutationRecord {
    constructor() { throw new RealmTypeError("Illegal constructor"); }
  }

  const registrationMatches = (targetId: NodeId, init: MutationInit, m: DomMutation, ancestors: ReadonlySet<NodeId>): boolean => {
    if (m.target !== targetId && !(init.subtree && ancestors.has(targetId))) return false;
    if (m.kind === "childList" && !init.childList) return false;
    if (m.kind === "attributes") {
      if (!init.attributes) return false;
      if (init.attributeFilter !== null && (m.attributeNamespace !== undefined ||
        (m.attributeName !== null && !init.attributeFilter.includes(m.attributeName)))) {
        return false;
      }
    }
    if (m.kind === "characterData" && !init.characterData) return false;
    return true;
  };

  /** Inclusive ancestors of `parent`, stopping at a shadow root. Closest first. */
  const ancestorChain = (parent: NodeId): NodeId[] => {
    const chain: NodeId[] = [];
    let cur: NodeId | null = parent;
    while (cur !== null) {
      chain.push(cur);
      const node = session.dom.nodes.get(cur);
      if (node === undefined || node.tag === "#shadow-root") break;
      cur = node.parent ?? null;
    }
    return chain;
  };

  const flushMutationObservers = (): void => {
    mutationMicrotaskQueued = false;
    const snapshot = [...mutationObservers];
    const stale = new Map<(typeof snapshot)[number], Set<TransientRegistration>>();
    for (const obs of snapshot) stale.set(obs, new Set(obs.transients));
    for (const obs of snapshot) {
      const old = stale.get(obs);
      if (old !== undefined && old.size > 0) obs.transients = obs.transients.filter((reg) => !old.has(reg));
      if (obs.queue.length === 0) continue;
      const records = obs.queue;
      obs.queue = [];
      try {
        obs.cb.call(obs, records, obs);
      } catch (error) {
        options.onListenerError?.(error);
      }
    }
  };

  const queueMutationCheckpoint = (): void => {
    if (mutationMicrotaskQueued) return;
    mutationMicrotaskQueued = true;
    enqueueMicrotask(flushMutationObservers);
  };

  /**
   * Park `subtree` registrations from `parent`'s ancestors onto `removed`.
   * The node has already left the tree, so later mutations inside it would
   * otherwise miss every ancestor observer.
   */
  const addTransientObservers = (removed: NodeId, parent: NodeId): boolean => {
    const ancestors = new Set(ancestorChain(parent));
    let added = false;
    for (const obs of mutationObservers) {
      const sources = new Map<NodeId, MutationInit>();
      for (const source of ancestors) {
        const init = obs.regs.get(source);
        if (init?.subtree === true) sources.set(source, init);
      }
      for (const reg of obs.transients) if (ancestors.has(reg.node)) sources.set(reg.source, reg.init);
      for (const [source, init] of sources) {
        if (obs.transients.some((reg) => reg.node === removed && reg.source === source)) continue;
        obs.transients.push({ node: removed, source, init });
        added = true;
      }
    }
    return added;
  };

  const routeMutation = (m: DomMutation): void => {
    if (m.kind === "childList") {
      collectionTreeEpoch += 1;
      collectionIdEpoch += 1;
      collectionClassEpoch += 1;
      collectionMutationEpoch += 1;
    } else if (m.kind === "attributes") {
      collectionMutationEpoch += 1;
      if (m.attributeNamespace === undefined && m.attributeName === "class") collectionClassEpoch += 1;
      if (m.attributeNamespace === undefined && m.attributeName === "id") collectionIdEpoch += 1;
    }
    if (m.kind === "attributes" && m.attributeNamespace === undefined && m.attributeName?.startsWith("on")) {
      syncInlineListener(m.target, m.attributeName.slice(2));
    }
    if (mutationObservers.size) routeObservedMutation(m);
    notifyResizeDependents();
    if (geometryObservers.size > 0) scheduleGeometryCheck();
  };
  const routeObservedMutation = (m: DomMutation): void => {
    let queued = false;
    const ancestors = new Set(ancestorChain(m.target));
    for (const obs of mutationObservers) {
      let interested = false;
      let wantOld = false;
      const consider = (target: NodeId, init: MutationInit): void => {
        if (!registrationMatches(target, init, m, ancestors)) return;
        interested = true;
        wantOld ||= (m.kind === "attributes" && init.attributeOldValue) || (m.kind === "characterData" && init.characterDataOldValue);
      };
      for (const [targetId, registered] of obs.regs) {
        consider(targetId, registered);
      }
      for (const reg of obs.transients) consider(reg.node, reg.init);
      if (!interested) continue;
      const record = {
        type: m.kind,
        target: wrapOrNull(m.target),
        addedNodes: staticNodeList(m.addedNodes),
        removedNodes: staticNodeList(m.removedNodes),
        previousSibling: wrapOrNull(m.previousSibling),
        nextSibling: wrapOrNull(m.nextSibling),
        attributeName: m.attributeLocalName ?? m.attributeName,
        attributeNamespace: m.attributeNamespace ?? null,
        oldValue: wantOld ? m.oldValue : null,
      };
      Object.setPrototypeOf(record, MutationRecord.prototype);
      obs.queue.push(Object.freeze(record));
      queued = true;
    }
    // After the removal record: the detached subtree still carries subtree
    // observers until this checkpoint notifies.
    let parked = false;
    if (m.kind === "childList") {
      for (const removed of m.removedNodes) {
        if (addTransientObservers(removed, m.target)) parked = true;
      }
    }
    if (queued || parked) queueMutationCheckpoint();
  };
  session.onMutation(routeMutation, {
    measuredClass(id, old) {
      collectionMutationEpoch++;
      collectionClassEpoch++;
      if (mutationObservers.size) routeObservedMutation(classMutation(id, old));
      if (resizeDependents.size) notifyResizeDependents();
      if (geometryObservers.size) scheduleGeometryCheck();
    },
  });

  class MutationObserverImpl implements MutationObserverIface {
    readonly regs = new Map<NodeId, MutationInit>();
    transients: TransientRegistration[] = [];
    queue: MutationRecordObj[] = [];
    readonly cb: (records: MutationRecordObj[], obs: unknown) => void;
    constructor(cb: unknown) {
      if (typeof cb !== "function") {
        throw new RealmTypeError("MutationObserver: callback is not a function");
      }
      this.cb = cb as (records: MutationRecordObj[], obs: unknown) => void;
      mutationObservers.add(this);
    }
    observe(target: unknown, init?: unknown): void {
      const id = idFromWrapper(target);
      if (id === undefined) {
        throw new RealmTypeError("MutationObserver.observe: target is not a Node");
      }
      const o = (init ?? {}) as Record<string, unknown>;
      const normalized: MutationInit = {
        childList: Boolean(o["childList"]),
        // DOM §observe: attributeOldValue/attributeFilter imply attributes;
        // characterDataOldValue implies characterData.
        attributes:
          o["attributes"] !== undefined
            ? Boolean(o["attributes"])
            : o["attributeOldValue"] !== undefined || o["attributeFilter"] !== undefined,
        characterData:
          o["characterData"] !== undefined
            ? Boolean(o["characterData"])
            : o["characterDataOldValue"] !== undefined,
        subtree: Boolean(o["subtree"]),
        attributeOldValue: Boolean(o["attributeOldValue"]),
        characterDataOldValue: Boolean(o["characterDataOldValue"]),
        attributeFilter: Array.isArray(o["attributeFilter"])
          ? (o["attributeFilter"] as unknown[]).map(String)
          : null,
      };
      if ((!normalized.childList && !normalized.attributes && !normalized.characterData) ||
        (!normalized.attributes && (normalized.attributeOldValue || normalized.attributeFilter !== null)) ||
        (!normalized.characterData && normalized.characterDataOldValue)) {
        throw new RealmTypeError("MutationObserver.observe: incompatible mutation options");
      }
      // Re-observing replaces that registration and drops transients copied from it.
      this.transients = this.transients.filter((reg) => reg.source !== id);
      this.regs.set(id, normalized);
    }
    disconnect(): void {
      this.regs.clear();
      this.transients = [];
      this.queue = [];
    }
    takeRecords(): MutationRecordObj[] {
      const out = this.queue;
      this.queue = [];
      return out;
    }
  }
  const MutationObserverCtor = MutationObserverImpl as unknown as new (
    cb: unknown,
  ) => MutationObserverIface;

  // -- ResizeObserver / IntersectionObserver (rendering-step observers) --------

  const geometryObservers = new Set<object>();
  const resizeDependents = new Set<() => void>();
  let lastResizeDependentCheck = "";
  let resizeDocumentDisposed = false;
  let geometryCheckRunning = false;
  let geometryRegistrationRevision = 0;
  let lastGeometryCheck = "";
  const observerFragments = new WeakMap<FragmentTree, FragmentIndex>();
  const geometryCheckRevision = (): string => {
    const viewport = geometryViewport();
    return `${session.projectionEpoch}/${session.uiEpoch}/${session.mediaEpoch}/${session.embeddedContentRevision}/${session.stylesheetRevision}/${scrollRevision}/${viewport.width}/${viewport.height}/${geometryRegistrationRevision}`;
  };
  const notifyResizeDependents = (): void => {
    if (resizeDependents.size === 0) return;
    const revision = geometryCheckRevision();
    if (revision === lastResizeDependentCheck) return;
    lastResizeDependentCheck = revision;
    for (const listener of resizeDependents) listener();
  };
  const watchResizeGeometry = (listener: () => void): (() => void) => {
    if (resizeDocumentDisposed) return () => {};
    if (resizeDependents.size === 0) lastResizeDependentCheck = geometryCheckRevision();
    resizeDependents.add(listener);
    return () => { resizeDependents.delete(listener); };
  };

  const observerGeometry = (): { tree: FragmentTree | null; fragments: FragmentIndex } => {
    const tree = resolveLayoutTree(true);
    if (tree === null) return { tree, fragments: new Map() };
    let fragByNode = observerFragments.get(tree);
    if (!fragByNode) {
      const byNode = nodeFragmentsFor(tree);
      fragByNode = {
        has: id => byNode.has(id),
        get: id => {
          const key = byNode.get(id);
          return key === undefined ? undefined : tree.fragments.get(key);
        },
      };
      observerFragments.set(tree, fragByNode);
    }
    return { tree, fragments: fragByNode };
  };
  const reportResizeLoop = (): void => {
    const message = "ResizeObserver loop completed with undelivered notifications.";
    const window = options.windowEventTarget?.();
    if (window === undefined || options.dispatchWindowEvent === undefined) {
      options.onListenerError?.(new Error(message));
      return;
    }
    const event = new ErrorEvent("error", { cancelable: true, message });
    event._setTrusted(true);
    event._setTarget(window);
    event._setCurrentTarget(window);
    event._setPhase(2);
    try {
      options.dispatchWindowEvent(event, true);
      if (!event._immediatePropagationStopped()) options.dispatchWindowEvent(event, false);
    } finally {
      event._setCurrentTarget(null);
      event._setPhase(0);
    }
  };
  const runGeometryCheck = (): void => {
    if (!geometryCheckPending || geometryCheckRunning) return;
    geometryCheckPending = false;
    if (geometryObservers.size === 0 || geometryCheckRevision() === lastGeometryCheck) return;
    geometryCheckRunning = true;
    let skipped = false;
    try {
      let depth = 0;
      let revision = geometryCheckRevision();
      let geometry = observerGeometry();
      for (;;) {
        const resized = new Map<NodeId, ResizeMeasurement>();
        const foreign = new Map<NodeCloneSource, ResizeGeometryReader>();
        const observers = [...geometryObservers].filter(observer => observer instanceof ResizeObserverImpl);
        let nextDepth = Infinity;
        skipped = false;
        for (const observer of observers) {
          const result = observer.gather(geometry.tree, geometry.fragments, resized, foreign, depth);
          nextDepth = Math.min(nextDepth, result.depth);
          skipped ||= result.skipped;
        }
        if (nextDepth === Infinity) break;
        for (const observer of observers) observer.broadcast();
        const nextRevision = geometryCheckRevision();
        if (nextRevision === revision) break;
        revision = nextRevision;
        depth = nextDepth;
        geometry = observerGeometry();
      }
      lastGeometryCheck = revision;
      if (skipped) reportResizeLoop();
      const now = performance.now();
      for (const observer of geometryObservers) {
        if (observer instanceof IntersectionObserverImpl) observer.eval(geometry.tree, geometry.fragments, now);
      }
      for (const observer of geometryObservers) {
        if (observer instanceof IntersectionObserverImpl) observer.flush();
      }
    } finally {
      geometryCheckRunning = false;
    }
    if (skipped) lastGeometryCheck = "";
    scheduleGeometryCheck();
  };
  const scheduleGeometryCheck = (): void => {
    if (geometryCheckPending || geometryCheckRunning || geometryObservers.size === 0 || lastGeometryCheck === geometryCheckRevision()) return;
    geometryCheckPending = true;
    if (options.scheduleGeometryFrame !== undefined) options.scheduleGeometryFrame(runGeometryCheck);
    else if (options.scheduleFrame !== undefined) options.scheduleFrame(runGeometryCheck);
    else enqueueMicrotask(runGeometryCheck);
  };
  onScrollOffset = (): void => {
    if ([...geometryObservers].some(observer => observer instanceof IntersectionObserverImpl)) scheduleGeometryCheck();
  };

  interface ResizeTargetReg {
    readonly source: NodeCloneSource;
    readonly id: NodeId;
    lastInline: number;
    lastBlock: number;
    seen: boolean;
    readonly box: "content-box" | "border-box" | "device-pixel-content-box";
  }
  const resizeEntryToken = Symbol();
  class ResizeObserverSize {
    readonly #size: readonly [number, number];
    constructor(token: symbol, inline: number, block: number) {
      if (token !== resizeEntryToken) throw new RealmTypeError("Illegal constructor");
      this.#size = [inline, block];
    }
    static #read(receiver: unknown): readonly [number, number] {
      if (typeof receiver !== "object" || receiver === null || !(#size in receiver)) throw new RealmTypeError("Illegal invocation");
      return receiver.#size;
    }
    get inlineSize(): number { return ResizeObserverSize.#read(this)[0]; }
    get blockSize(): number { return ResizeObserverSize.#read(this)[1]; }
  }
  interface ResizeEntryData {
    readonly target: object | null;
    readonly contentRect: DOMRectReadOnly;
    readonly borderBoxSize: readonly ResizeObserverSize[];
    readonly contentBoxSize: readonly ResizeObserverSize[];
    readonly devicePixelContentBoxSize: readonly ResizeObserverSize[];
  }
  class ResizeObserverEntry {
    readonly #data: ResizeEntryData;
    constructor(token: symbol, data: ResizeEntryData) {
      if (token !== resizeEntryToken) throw new RealmTypeError("Illegal constructor");
      this.#data = data;
    }
    static #read(receiver: unknown): ResizeEntryData {
      if (typeof receiver !== "object" || receiver === null || !(#data in receiver)) throw new RealmTypeError("Illegal invocation");
      return receiver.#data;
    }
    get target() { return ResizeObserverEntry.#read(this).target; }
    get contentRect() { return ResizeObserverEntry.#read(this).contentRect; }
    get borderBoxSize() { return ResizeObserverEntry.#read(this).borderBoxSize; }
    get contentBoxSize() { return ResizeObserverEntry.#read(this).contentBoxSize; }
    get devicePixelContentBoxSize() { return ResizeObserverEntry.#read(this).devicePixelContentBoxSize; }
  }
  const resizeTarget = (target: unknown): { target: object; id: NodeId; source: NodeCloneSource } => {
    const record = typeof target === "object" && target !== null ? nodeCloneSources.get(target) : undefined;
    if (record === undefined || record.source.session.dom.nodes.get(record.id)?.kind !== "element") {
      throw new RealmTypeError("ResizeObserver: target is not an Element");
    }
    return { target: target as object, ...record };
  };
  const resizeTargetDepth = (id: NodeId): number => {
    let depth = 0;
    let current: NodeId | null = id;
    while (current !== null) {
      const node = session.dom.nodes.get(current);
      if (node === undefined) break;
      if (node.kind === "element" && node.tag !== "#shadow-root") depth += 1;
      current = directlyAssignedSlot(session.dom, current) ?? node.parent;
    }
    return Math.max(1, depth);
  };
  const resizeSizes = (tree: FragmentTree | null, id: NodeId, frag: Fragment | undefined): ResizeMeasurement => {
    const node = session.dom.nodes.get(id);
    const computed = (key: NodeId): ComputedStyle | null =>
      tree === null ? styleOf(key) : session.layoutSnapshotStyle(tree, key) ?? styleOf(key);
    const style = frag === undefined && node?.namespaceURI !== SVG_NAMESPACE ? null : computed(id);
    const parentDisplay = style?.display === "inline" && node?.parent != null
      ? String(computed(node.parent)?.display ?? "") : "";
    const inline = node !== undefined && style?.display === "inline" && !isReplacedElement(node) &&
      !parentDisplay.includes("flex") && !parentDisplay.includes("grid") &&
      style["position"] !== "absolute" && style["position"] !== "fixed" && (!style["float"] || style["float"] === "none");
    const box = inline ? undefined : frag?.box;
    const svg = box === undefined && tree !== null && node?.namespaceURI === SVG_NAMESPACE
      ? svgGeometry(id, tree)?.local : undefined;
    const zoom = frag?.effectiveZoom ?? 1;
    const contentWidth = Number(box?.contentBox.width ?? svg?.width ?? 0);
    const contentHeight = Number(box?.contentBox.height ?? svg?.height ?? 0);
    const borderWidth = Number(box?.borderBox.width ?? contentWidth);
    const borderHeight = Number(box?.borderBox.height ?? contentHeight);
    const paddingX = box === undefined ? 0 : (box.contentBox.x - box.paddingBox.x) / zoom;
    const paddingY = box === undefined ? 0 : (box.contentBox.y - box.paddingBox.y) / zoom;
    const vertical = /^(vertical|sideways)-/.test(cssomString(style?.["writingMode"] ?? ""));
    const size = (width: number, height: number): readonly [number, number] => vertical ? [height, width] : [width, height];
    const dpr = session.mediaEnvironment?.resolutionDppx ?? 1;
    const svgZoom = svg === undefined ? 1 : effectiveZoom(style);
    const at = tree === null || box === undefined ? null : placementOf(tree, id);
    const dx = at === null || box === undefined ? 0 : at.x + box.contentBox.x;
    const dy = at === null || box === undefined ? 0 : at.y + box.contentBox.y;
    const deviceWidth = Math.round((dx + contentWidth * svgZoom) * dpr) - Math.round(dx * dpr);
    const deviceHeight = Math.round((dy + contentHeight * svgZoom) * dpr) - Math.round(dy * dpr);
    return {
      rect: [paddingX, paddingY, contentWidth / zoom, contentHeight / zoom],
      content: size(contentWidth / zoom, contentHeight / zoom),
      border: size(borderWidth / zoom, borderHeight / zoom),
      device: size(deviceWidth, deviceHeight),
    };
  };
  const resizeGeometryReader = (): ResizeGeometryReader => {
    if (resizeDocumentDisposed) return () => ({
      measurement: { rect: [0, 0, 0, 0], content: [0, 0], border: [0, 0], device: [0, 0] }, depth: 1,
    });
    const { tree, fragments } = observerGeometry();
    const measured = new Map<NodeId, ReturnType<ResizeGeometryReader>>();
    return (id) => {
      let value = measured.get(id);
      if (value === undefined) {
        value = { measurement: resizeSizes(tree, id, fragments.get(id)), depth: resizeTargetDepth(id) };
        measured.set(id, value);
      }
      return value;
    };
  };
  class ResizeObserverImpl {
    readonly #cb: (entries: unknown[], obs: unknown) => void;
    readonly #document: NavigationDocument | undefined;
    readonly #muted = mutedScriptErrors();
    readonly #targets = new Map<object, ResizeTargetReg>();
    readonly #foreign = new Map<NodeCloneSource, { count: number; unsubscribe: () => void }>();
    #pending: unknown[] = [];
    constructor(cb: unknown) {
      if (typeof cb !== "function") {
        throw new RealmTypeError("ResizeObserver: callback is not a function");
      }
      this.#cb = cb as (entries: unknown[], obs: unknown) => void;
      this.#document = documentForCallback(cb) ?? documentExecuting() ?? options.documentExecution;
    }
    observe(target: unknown, init: unknown = undefined): void {
      if (typeof this !== "object" || this === null || !(#targets in this)) throw new RealmTypeError("Illegal invocation");
      const observed = resizeTarget(target);
      const box = cssomString((init as Record<string, unknown> | null | undefined)?.["box"] ?? "content-box");
      if (box !== "content-box" && box !== "border-box" && box !== "device-pixel-content-box") {
        throw new RealmTypeError("ResizeObserver: invalid observed box");
      }
      let previous = this.#targets.get(observed.target);
      if (previous !== undefined && (previous.source !== observed.source || previous.id !== observed.id)) {
        this.unobserve(observed.target);
        previous = undefined;
      }
      if (previous?.box === box) return;
      if (observed.source !== localCloneSource && previous === undefined) {
        let subscription = this.#foreign.get(observed.source);
        if (subscription === undefined) {
          subscription = { count: 0, unsubscribe: observed.source.watchResizeGeometry(() => {
            geometryRegistrationRevision += 1;
            scheduleGeometryCheck();
          }) };
          this.#foreign.set(observed.source, subscription);
        }
        subscription.count += 1;
      }
      this.#targets.set(observed.target, {
        id: observed.id,
        source: observed.source,
        box,
        lastInline: 0,
        lastBlock: 0,
        seen: false,
      });
      geometryObservers.add(this);
      geometryRegistrationRevision += 1;
      scheduleGeometryCheck();
    }
    unobserve(target: unknown): void {
      if (typeof this !== "object" || this === null || !(#targets in this)) throw new RealmTypeError("Illegal invocation");
      const observed = resizeTarget(target);
      const previous = this.#targets.get(observed.target);
      if (previous === undefined) return;
      this.#targets.delete(observed.target);
      const subscription = this.#foreign.get(previous.source);
      if (subscription !== undefined && --subscription.count === 0) {
        subscription.unsubscribe();
        this.#foreign.delete(previous.source);
      }
      if (this.#targets.size === 0) geometryObservers.delete(this);
    }
    disconnect(): void {
      if (typeof this !== "object" || this === null || !(#targets in this)) throw new RealmTypeError("Illegal invocation");
      this.#targets.clear();
      for (const subscription of this.#foreign.values()) subscription.unsubscribe();
      this.#foreign.clear();
      this.#pending = [];
      geometryObservers.delete(this);
    }
    gather(tree: FragmentTree | null, fragByNode: FragmentIndex, resized: Map<NodeId, ResizeMeasurement>,
      foreign: Map<NodeCloneSource, ResizeGeometryReader>, depth: number): { depth: number; skipped: boolean } {
      let shallowest = Infinity;
      let skipped = false;
      this.#pending = [];
      for (const [target, reg] of this.#targets) {
        const { id, source } = reg;
        let sizes: ResizeMeasurement;
        let targetDepth: number | undefined;
        if (source === localCloneSource) {
          const saved = resized.get(id);
          sizes = saved ?? resizeSizes(tree, id, fragByNode.get(id));
          if (saved === undefined) resized.set(id, sizes);
        } else {
          let reader = foreign.get(source);
          if (reader === undefined) {
            reader = source.resizeGeometry();
            foreign.set(source, reader);
          }
          const value = reader(id);
          sizes = value.measurement;
          targetDepth = value.depth;
        }
        const { rect, content, border, device } = sizes;
        const observed = reg.box === "border-box" ? border : reg.box === "device-pixel-content-box" ? device : content;
        if (reg.seen && observed[0] === reg.lastInline && observed[1] === reg.lastBlock) continue;
        targetDepth ??= resizeTargetDepth(id);
        if (targetDepth <= depth) {
          skipped = true;
          continue;
        }
        shallowest = Math.min(shallowest, targetDepth);
        reg.seen = true;
        reg.lastInline = observed[0];
        reg.lastBlock = observed[1];
        this.#pending.push(new ResizeObserverEntry(resizeEntryToken, {
          target,
          contentRect: new DOMRectReadOnly(...rect),
          borderBoxSize: Object.freeze(RealmArray.of(new ResizeObserverSize(resizeEntryToken, ...border))),
          contentBoxSize: Object.freeze(RealmArray.of(new ResizeObserverSize(resizeEntryToken, ...content))),
          devicePixelContentBoxSize: Object.freeze(RealmArray.of(new ResizeObserverSize(resizeEntryToken, ...device))),
        }));
      }
      return { depth: shallowest, skipped };
    }
    broadcast(): void {
      const entries = this.#pending;
      this.#pending = [];
      if (entries.length === 0) return;
      try {
        runInDocument(this.#document, () => withMutedScriptErrors(this.#muted, () => this.#cb(RealmArray.from(entries), this)));
      } catch (error) {
        if (!reportDocumentException(this.#document, error, this.#muted)) options.onListenerError?.(error);
      }
    }
  }
  function ResizeObserverCtor(callback: unknown): object {
    if (new.target === undefined) throw new RealmTypeError("ResizeObserver must be constructed");
    return Reflect.construct(ResizeObserverImpl, [callback], new.target) as ResizeObserverImpl;
  }
  function ResizeObserverEntryCtor(): never { throw new RealmTypeError("Illegal constructor"); }
  function ResizeObserverSizeCtor(): never { throw new RealmTypeError("Illegal constructor"); }
  const resizeInterfaces = [[ResizeObserverCtor, ResizeObserverImpl, "ResizeObserver"],
    [ResizeObserverEntryCtor, ResizeObserverEntry, "ResizeObserverEntry"],
    [ResizeObserverSizeCtor, ResizeObserverSize, "ResizeObserverSize"]] as const;
  for (const [ctor, implementation, name] of resizeInterfaces) {
    Object.defineProperty(ctor, "name", { value: name, configurable: true });
    Object.defineProperty(ctor, "prototype", { value: implementation.prototype, writable: false });
    Object.defineProperty(ctor.prototype, "constructor", { value: ctor, writable: true, configurable: true });
    Object.defineProperty(ctor.prototype, Symbol.toStringTag, { value: ctor.name, configurable: true });
    for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
      if (name !== "constructor") Object.defineProperty(ctor.prototype, name, { enumerable: true });
    }
  }

  /** Border box in client coordinates: layout position minus live scroll offsets. */
  const clientBox = (tree: FragmentTree | null, id: NodeId): RectObj | null => {
    if (tree === null || viewportBorder(tree, id) === null) return null;
    const box = visualBorder(tree, id);
    return rectObj(box.x, box.y, box.width, box.height);
  };

  type IntersectionObserverEntryData = {
    readonly target: object | null;
    readonly time: number;
    readonly rootBounds: RectObj;
    readonly boundingClientRect: RectObj;
    readonly intersectionRect: RectObj;
    readonly isIntersecting: boolean;
    readonly intersectionRatio: number;
  };
  const intersectionEntryToken = Symbol();
  class IntersectionObserverEntry {
    readonly #data: IntersectionObserverEntryData;
    constructor(token: symbol, data: IntersectionObserverEntryData) {
      if (token !== intersectionEntryToken) throw new TypeError("Illegal constructor");
      this.#data = data;
    }
    get target() { return this.#data.target; }
    get time() { return this.#data.time; }
    get rootBounds() { return this.#data.rootBounds; }
    get boundingClientRect() { return this.#data.boundingClientRect; }
    get intersectionRect() { return this.#data.intersectionRect; }
    get isIntersecting() { return this.#data.isIntersecting; }
    get intersectionRatio() { return this.#data.intersectionRatio; }
  }

  class IntersectionObserverImpl {
    readonly #cb: (entries: unknown[], obs: unknown) => void;
    readonly root: object | null;
    readonly #rootId: NodeId | null;
    readonly #rootMargin: IntersectionMargin;
    readonly #scrollMargin: IntersectionMargin;
    readonly thresholds: readonly number[];
    readonly #targets = new Map<NodeId, { prevIndex: number; prevIntersecting: boolean }>();
    #pending: IntersectionObserverEntry[] = [];
    #flushQueued = false;
    constructor(cb: unknown, init?: unknown) {
      if (typeof cb !== "function") {
        throw new TypeError("IntersectionObserver: callback is not a function");
      }
      this.#cb = cb as (entries: unknown[], obs: unknown) => void;
      const o = (init ?? {}) as Record<string, unknown>;
      const rootRaw = o["root"];
      let rootId: NodeId | null = null;
      if (rootRaw !== undefined && rootRaw !== null) {
        const resolved = idFromWrapper(rootRaw);
        const kind = resolved === undefined ? undefined : session.dom.nodes.get(resolved)?.kind;
        if (resolved === undefined || (kind !== "document" && kind !== "element")) {
          throw new TypeError("IntersectionObserver: root must be an Element or Document");
        }
        rootId = resolved;
      }
      this.#rootId = rootId;
      this.root = rootId === null ? null : rootRaw as object;
      this.#rootMargin = new IntersectionMargin(o["rootMargin"]);
      this.#scrollMargin = new IntersectionMargin(o["scrollMargin"]);
      const traw = o["threshold"];
      const list: unknown[] = typeof traw === "object" && traw !== null && Symbol.iterator in traw
        ? Array.from(traw as Iterable<unknown>) : [traw ?? 0];
      if (!list.length) list.push(0);
      const parsed = list.map((v) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 1) {
          throw new RangeError("IntersectionObserver: threshold must be between 0 and 1");
        }
        return n;
      });
      this.thresholds = Object.freeze(parsed.sort((a, b) => a - b));
    }
    get rootMargin(): string { return this.#rootMargin.text; }
    get scrollMargin(): string { return this.#scrollMargin.text; }
    #element(target: unknown): NodeId {
      const id = idFromWrapper(target);
      if (id === undefined || session.dom.nodes.get(id)?.kind !== "element") {
        throw new TypeError("IntersectionObserver: target is not an Element");
      }
      return id;
    }
    observe(target: unknown): void {
      const id = this.#element(target);
      if (this.#targets.has(id)) return;
      this.#targets.set(id, { prevIndex: -1, prevIntersecting: false });
      geometryObservers.add(this);
      geometryRegistrationRevision += 1;
      scheduleGeometryCheck();
    }
    unobserve(target: unknown): void {
      this.#targets.delete(this.#element(target));
      if (this.#targets.size === 0) geometryObservers.delete(this);
    }
    disconnect(): void {
      this.#targets.clear();
      geometryObservers.delete(this);
    }
    takeRecords(): unknown[] {
      const out = this.#pending;
      this.#pending = [];
      return out;
    }
    eval(tree: FragmentTree | null, fragByNode: FragmentIndex, now: number): void {
      // Client coordinates. Document and element scroll move the target; the
      // viewport stays at (0, 0). An element root's box stays put while its
      // descendants slide, which is what `scrollTop` has to change.
      const view = options.viewport?.() ?? { width: 800, height: 600, scrollY: 0 };
      const viewport = this.#rootId === null || this.#rootId === session.dom.root;
      const portBox = (id: NodeId): RectObj | null => {
        if (!tree) return null;
        const port = elementScrollport(tree, id, true);
        if (port === null) return null;
        const scroll = ancestorScroll(id, tree);
        return rectObj(port.x - scroll.left, port.y - scroll.top, port.width, port.height);
      };
      const scrollRoot = viewport || isScrollportNode(this.#rootId);
      const rootBox = viewport ? rectObj(0, 0, view.width, view.height)
        : scrollRoot || overflowIsClipped(styleOf(this.#rootId)) ? portBox(this.#rootId) : clientBox(tree, this.#rootId);
      const expand = (box: RectObj, root: boolean, scrolling: boolean): RectObj => {
        const [t, r, b, l] = root ? this.#rootMargin.resolve(box.width) : [0, 0, 0, 0];
        const [st, sr, sb, sl] = scrolling ? this.#scrollMargin.resolve(box.width) : [0, 0, 0, 0];
        return rectObj(box.x - l - sl, box.y - t - st, Math.max(0, box.width + l + r + sl + sr),
          Math.max(0, box.height + t + b + st + sb));
      };
      const rootBounds = rootBox ? expand(rootBox, true, scrollRoot) : rectObj(0, 0, 0, 0);
      const clips = new Map<NodeId, RectObj | null>();
      const clipOf = (id: NodeId): RectObj | null => {
        if (!tree || !rootBox || id === this.#rootId) return null;
        let clip = rootBounds;
        for (const current of layoutAncestors(tree, id)) {
          if (current === this.#rootId) return clip;
          let port = clips.get(current);
          if (port === undefined) {
            const scrolling = isScrollportNode(current);
            const style = styleOf(current);
            const box = scrolling || overflowIsClipped(style) ? portBox(current) : null;
            port = box && expand(box, false, scrolling);
            if (port && !scrolling) {
              const x = userScrollOverflow(style, "overflowX") === "clip";
              const y = userScrollOverflow(style, "overflowY") === "clip";
              port = rectObj(x ? port.x : rootBounds.x, y ? port.y : rootBounds.y,
                x ? port.width : rootBounds.width, y ? port.height : rootBounds.height);
            }
            clips.set(current, port);
          }
          if (!port) continue;
          const x = Math.max(clip.left, port.left);
          const y = Math.max(clip.top, port.top);
          const w = Math.min(clip.right, port.right) - x;
          const h = Math.min(clip.bottom, port.bottom) - y;
          if (w < 0 || h < 0) return null;
          clip = rectObj(x, y, w, h);
        }
        return viewport ? clip : null;
      };

      for (const [id, state] of this.#targets) {
        const box = fragByNode.has(id) ? clientBox(tree, id) : null;
        const target = box ?? rectObj(0, 0, 0, 0);
        const bounds = box && clipOf(id);
        const clip = bounds ?? rootBounds;
        const interX = Math.max(target.x, clip.x);
        const interY = Math.max(target.y, clip.y);
        const interW = Math.min(target.right, clip.right) - interX;
        const interH = Math.min(target.bottom, clip.bottom) - interY;
        // Edge-touching counts as intersecting (spec); a non-laid-out node
        // (display:none) has no box to intersect — report not-intersecting.
        const isIntersecting = bounds !== null && interW >= 0 && interH >= 0;
        const ratio =
          isIntersecting && target.width * target.height > 0
            ? Math.max(0, Math.min(1, (Math.max(0, interW) * Math.max(0, interH)) / (target.width * target.height)))
            : isIntersecting ? 1 : 0;
        // Spec: thresholdIndex counts thresholds already passed — for
        // isIntersecting the first index whose threshold > ratio.
        let index = 0;
        if (isIntersecting) {
          index = this.thresholds.length;
          for (let i = 0; i < this.thresholds.length; i += 1) {
            if ((this.thresholds[i] as number) > ratio) {
              index = i;
              break;
            }
          }
        }
        if (index === state.prevIndex && isIntersecting === state.prevIntersecting) continue;
        state.prevIndex = index;
        state.prevIntersecting = isIntersecting;
        this.#pending.push(new IntersectionObserverEntry(intersectionEntryToken, {
          target: wrapOrNull(id),
          time: now,
          rootBounds,
          boundingClientRect: target,
          intersectionRect: isIntersecting ? rectObj(interX, interY, Math.max(0, interW), Math.max(0, interH)) : rectObj(0, 0, 0, 0),
          isIntersecting,
          intersectionRatio: ratio,
        }));
      }
    }
    flush(): void {
      // Entries were computed above. The callback waits for the next
      // microtask, so this evaluation does not call back into guest code.
      if (this.#pending.length === 0 || this.#flushQueued) return;
      this.#flushQueued = true;
      enqueueMicrotask(() => {
        this.#flushQueued = false;
        const entries = this.#pending;
        this.#pending = [];
        if (entries.length === 0) return;
        try {
          this.#cb(entries, this);
        } catch (error) {
          options.onListenerError?.(error);
        }
      });
    }
  }
  const IntersectionObserverCtor = IntersectionObserverImpl as unknown as new (
    cb: unknown,
    init?: unknown,
  ) => object;

  // -------------------------------------------------------------------------
  // Custom Elements v1 (HTML §4.13)
  //
  // A per-document registry maps local names → { ctor, observedAttributes,
  // extendTag }. Upgrading is lazy and host-driven: `makeElementCached` calls
  // `ceUpgradeIfDefined` once the plain wrapper exists, so EVERY wrapper path
  // (createElement, querySelector, childNodes, innerHTML-driven insertions)
  // upgrades uniformly. `super()` inside a custom-element class returns the
  // wrapper being upgraded via `pendingCeUpgrade`. Lifecycle callbacks are
  // delivered from the session mutation sink through the `[CEReactions]`
  // element queue: a DOM write enqueues every reaction, then invokes that
  // queue before it returns. A missing callback does not flush reactions
  // already waiting on the element. Outside a scope, the backup queue runs
  // at the next microtask checkpoint.
  // -------------------------------------------------------------------------

  interface CeDefinition {
    readonly name: string;
    readonly ctor: new () => object;
    readonly observedAttributes: ReadonlySet<string>;
    readonly callbacks: ReadonlyMap<string, (...args: unknown[]) => unknown>;
    readonly disableShadow: boolean;
    /** Customized built-in: the element local name the class extends. */
    readonly extendTag: string | null;
  }
  const ceRegistry = new Map<string, CeDefinition>();
  const ceByConstructor = new Map<object, CeDefinition>();
  let ceDefining = false;
  /** Node ids already through the upgrade reaction (ctor ran). */
  const ceUpgraded = new Set<NodeId>();
  const ceFailed = new Set<NodeId>();
  const ceConstructing = new Set<NodeId>();
  const ceWaiters = new Map<
    string,
    { readonly promise: Promise<unknown>; resolve: (ctor: unknown) => void }
  >();

  function constructHTMLElement(target: object | undefined, base: object, receiver: unknown): object {
    const definition = target === undefined ? undefined : ceByConstructor.get(target);
    if (definition === undefined) throw new RealmTypeError("Illegal constructor");
    const generic = HTMLElementCtor.prototype as object;
    const expected = definition.extendTag === null ? generic : (interfaceCtorForTag(definition.extendTag) ?? generic);
    if (base !== expected) throw new RealmTypeError("Custom element extends the wrong HTML interface");
    const prototype = typeof receiver === "object" && receiver !== null ? Object.getPrototypeOf(receiver) as object | null : null;
    const pending = pendingCeUpgrade;
    if (pending?.definition === definition) {
      if (pending.used) throw new DOMException("The custom element has already been constructed", "InvalidStateError");
      pending.used = true;
      Object.setPrototypeOf(pending.element, prototype ?? base);
      return pending.element;
    }
    const id = session.createElement(definition.extendTag ?? definition.name, definition.extendTag === null ? undefined : definition.name);
    if (definition.extendTag !== null) session.setAttribute(id, "is", definition.name);
    ceUpgraded.add(id);
    session.setCustomElementDefined(id);
    const element = makeElementCached(id);
    Object.setPrototypeOf(element, prototype ?? base);
    mutations += 1;
    return element;
  }

  /** The CE definition a node resolves to: `is=` for customized built-ins,
   * otherwise a same-named autonomous definition. */
  const ceDefinitionFor = (id: NodeId): CeDefinition | undefined => {
    const node = session.dom.nodes.get(id);
    if (node?.kind !== "element") return undefined;
    const is = node.customElementIs;
    if (is !== undefined) {
      const d = ceRegistry.get(is);
      if (d !== undefined && d.extendTag === node.tag) return d;
    }
    const d = ceRegistry.get(node.tag ?? "");
    return d !== undefined && d.extendTag === null ? d : undefined;
  };

  /** Invoke a CE lifecycle callback on the node's wrapper. */
  const ceInvoke = (id: NodeId, def: CeDefinition, kind: string, args: unknown[]): void => {
    const method = def.callbacks.get(kind);
    if (method === undefined) return;
    try {
      method.apply(makeElementCached(id), args);
    } catch (error) {
      options.onListenerError?.(error);
    }
  };

  interface CeQueuedReaction {
    readonly name: string;
    readonly args: readonly unknown[];
    readonly def: CeDefinition;
  }
  /** Per-element callback reactions. Drained when that element's queue entry runs. */
  const ceReactionQueues = new Map<NodeId, CeQueuedReaction[]>();
  /** `[CEReactions]` scopes. The top queue collects elements touched by the current DOM write. */
  const ceElementStack: NodeId[][] = [];
  /** Reactions enqueued while no `[CEReactions]` scope is active. */
  const ceBackupQueue: NodeId[] = [];
  let ceProcessingBackup = false;

  const invokeCeQueue = (queue: NodeId[]): void => {
    while (queue.length > 0) {
      const id = queue.shift();
      if (id === undefined) break;
      const reactions = ceReactionQueues.get(id);
      if (reactions === undefined) continue;
      // Live drain: a reaction enqueued on this element while one of its
      // callbacks runs is invoked before the next element.
      while (reactions.length > 0) {
        const reaction = reactions.shift();
        if (reaction === undefined) break;
        ceInvoke(id, reaction.def, reaction.name, [...reaction.args]);
      }
    }
  };

  const enqueueCeElement = (id: NodeId): void => {
    const current = ceElementStack[ceElementStack.length - 1];
    if (current === undefined) {
      ceBackupQueue.push(id);
      if (ceProcessingBackup) return;
      ceProcessingBackup = true;
      enqueueMicrotask(() => {
        invokeCeQueue(ceBackupQueue);
        ceProcessingBackup = false;
      });
      return;
    }
    current.push(id);
  };

  /**
   * Queue one lifecycle callback. A missing callback, or an unobserved
   * attribute, returns without touching the element queue — already-queued
   * reactions on that element stay where they are.
   */
  const enqueueCeCallback = (id: NodeId, name: string, args: readonly unknown[]): void => {
    const def = ceDefinitionFor(id);
    if (def === undefined || !ceUpgraded.has(id)) return;
    if (!def.callbacks.has(name)) return;
    if (name === "attributeChangedCallback") {
      const attr = args[0];
      if (typeof attr !== "string" || !def.observedAttributes.has(attr)) return;
    }
    let queued = ceReactionQueues.get(id);
    if (queued === undefined) {
      queued = [];
      ceReactionQueues.set(id, queued);
    }
    queued.push({ name, args, def });
    enqueueCeElement(id);
  };

  withCeReactions = <T>(fn: () => T): T => {
    const queue: NodeId[] = [];
    ceElementStack.push(queue);
    try {
      return fn();
    } finally {
      ceElementStack.pop();
      invokeCeQueue(queue);
    }
  };

  /**
   * Upgrade `id` if it is not already upgraded (Custom Elements §"upgrade an
   * element"): run the constructor on the existing wrapper, then enqueue
   * attributeChangedCallback per observed attribute present, then
   * connectedCallback when connected.
   */
  const ceUpgradeIfDefined = (id: NodeId): void => {
    if (ceUpgraded.has(id) || ceFailed.has(id) || ceConstructing.has(id)) return;
    const def = ceDefinitionFor(id);
    if (def === undefined) return;
    if (def.disableShadow && session.dom.nodes.get(id)?.shadow !== undefined) {
      ceFailed.add(id);
      options.onListenerError?.(new DOMException("The custom element definition disables shadow roots", "NotSupportedError"));
      return;
    }
    const attrs = session.dom.nodes.get(id)?.attrs;
    ceConstructing.add(id);
    const w = makeElementCached(id);
    const prev = pendingCeUpgrade;
    const upgrade = { element: w, definition: def, used: false };
    pendingCeUpgrade = upgrade;
    try {
      if (Reflect.construct(def.ctor, [], def.ctor) !== w || !upgrade.used) {
        throw new RealmTypeError("Custom element constructor must return its own element");
      }
    } catch (error) {
      ceFailed.add(id);
      options.onListenerError?.(error);
      return;
    } finally {
      pendingCeUpgrade = prev;
      ceConstructing.delete(id);
    }
    ceUpgraded.add(id);
    session.setCustomElementDefined(id);
    if (attrs !== undefined) {
      for (const [k, v] of attrs) {
        if (def.observedAttributes.has(k)) {
          enqueueCeCallback(id, "attributeChangedCallback", [k, null, v, null]);
        }
      }
    }
    if (isConnectedToDocument(session.dom, id)) enqueueCeCallback(id, "connectedCallback", []);
  };

  /** Shadow-including preorder: the node, its shadow tree, then light children. */
  const shadowIncludingPreorder = (id: NodeId, fn: (id: NodeId) => void): void => {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return;
    fn(id);
    if (node.shadow !== undefined) shadowIncludingPreorder(node.shadow, fn);
    for (const child of node.children) shadowIncludingPreorder(child, fn);
  };

  function associateTemplateContents(fragment: NodeId, owner: number): void {
    let documentId = inertTemplateDocuments.has(owner) ? owner : templateDocuments.get(owner);
    if (documentId === undefined) {
      documentId = nextForeignDocId++;
      const source = docWrapperById.get(owner) as { contentType?: string } | undefined;
      const document = detachedDocument(session.createDetachedDocument(), documentId, source?.contentType ?? session.contentType);
      Object.defineProperties(document, {
        URL: { get: () => "about:blank" },
        documentURI: { get: () => "about:blank" },
        baseURI: { get: () => "about:blank" },
      });
      templateDocuments.set(owner, documentId);
      inertTemplateDocuments.add(documentId);
    }
    adoptInertSubtree(fragment, documentId);
  }

  function adoptInertSubtree(root: NodeId, documentId: number): void {
    const document = docWrapperById.get(documentId) ?? null;
    shadowIncludingPreorder(root, (id) => {
      if (nodeDocId.get(id) !== documentId) {
        nodeDocId.set(id, documentId);
        attributeApi.onElementAdopted(id, document);
      }
      const fragment = session.dom.nodes.get(id)?.templateContent;
      if (fragment !== undefined) adoptInertSubtree(fragment, documentId);
    });
  }

  adoptNodeInto = (docId: number, node: unknown): object => withCeReactions(() => {
    if (node !== null && typeof node === "object" && (node as { nodeType?: unknown }).nodeType === 9) {
      throw new DOMException("Document nodes cannot be adopted", "NotSupportedError");
    }
    const attribute = attributeApi.fromNode(node);
    if (attribute !== undefined) return attributeApi.adopt(attribute, docWrapperById.get(docId) ?? documentRef);
    const id = idFromWrapper(node);
    if (id === undefined) throw new TypeError("adoptNode: node is not a Node");
    const current = session.dom.nodes.get(id);
    if (current === undefined) throw new TypeError("adoptNode: node is not a Node");
    if (current.kind === "element" && current.tag === "#shadow-root") {
      throw new DOMException("Shadow roots cannot be adopted", "NotSupportedError");
    }
    const oldDoc = nodeDocId.get(id) ?? 0;
    const parent = current.parent;
    if (parent !== null) {
      session.removeChild(parent, id);
      mutations += 1;
    }
    if (oldDoc !== docId) {
      const oldWrapper = docWrapperById.get(oldDoc) ?? documentRef;
      const newWrapper = docId === 0 ? documentRef : (docWrapperById.get(docId) ?? null);
      shadowIncludingPreorder(id, (cur) => {
        if (docId === 0) nodeDocId.delete(cur);
        else nodeDocId.set(cur, docId);
        attributeApi.onElementAdopted(cur, newWrapper);
        const descendant = session.dom.nodes.get(cur);
        if (isResourceImageElement(descendant)) {
          settleImageDecodes(cur);
          if (docId !== 0) imageUpdates.delete(cur);
          else if (!session.isDocumentAttached(cur)) updateImageSource(descendant);
        }
        const fragment = descendant?.templateContent;
        if (fragment !== undefined && nodeDocId.has(fragment)) associateTemplateContents(fragment, docId);
        if (descendant?.kind !== "element" || descendant.tag === "#shadow-root") return;
        const def = ceDefinitionFor(cur);
        if (def !== undefined && ceUpgraded.has(cur)) {
          enqueueCeCallback(cur, "adoptedCallback", [oldWrapper, newWrapper]);
        }
      });
    }
    return makeElementCached(id);
  });

  ensureAdopted = (parentId: NodeId, childId: NodeId): void => {
    const parentDoc = nodeDocId.get(parentId) ?? 0;
    const childDoc = nodeDocId.get(childId) ?? 0;
    if (parentDoc !== childDoc) adoptNodeInto(parentDoc, makeElementCached(childId));
  };

  function detachedDocument(root: NodeId, docId: number, contentType: string) {
    const wrapper = {
      contentType,
      nodeType: 9,
      nodeName: "#document",
      ownerDocument: null,
      parentNode: null,
      implementation: documentImplementation(docId),
      createTreeWalker,
      ...detachedDocumentHitTesting,
      ...documentNodeFactories(docId, contentType),
      get documentElement(): object | null { return edgeElementChild(root, 1); },
      get doctype(): object | null { return documentTypeOf(root); },
      get childNodes(): object { return makeNodeList(() => session.dom.nodes.get(root)?.children ?? []); },
      get firstChild(): object | null { return wrap(session.dom.nodes.get(root)?.children[0] ?? null); },
      get lastChild(): object | null { return wrap(session.dom.nodes.get(root)?.children.at(-1) ?? null); },
      normalize(): void {
        if (normalizeSubtree(root)) mutations += 1;
      },
      createRange(): Range {
        const range = new Range();
        range.setStart(wrapper, 0);
        range.collapse(true);
        return range;
      },
      createElement(name: unknown): object {
        return contentType === "text/html"
          ? constructedNode(session.createElement(String(name)), docId)
          : createNamespacedElement(docId, null, name);
      },
      createElementNS(namespace: unknown, name: unknown): object { return createNamespacedElement(docId, namespace, name); },
      createAttribute(name: unknown): object { return attributeApi.create(wrapper, name, contentType === "text/html"); },
      createAttributeNS(namespace: unknown, name: unknown): object { return attributeApi.createNS(wrapper, namespace, name); },
      adoptNode(node: unknown): object { return adoptNodeInto(docId, node); },
      importNode(node: unknown, deep?: unknown): object { return importNodeInto(docId, node, deep); },
      appendChild(node: unknown): unknown { return insertDocumentChild(root, node, null); },
      insertBefore(node: unknown, before: unknown): unknown { return insertDocumentChild(root, node, before); },
      removeChild(child: unknown): unknown { return removeWrappedChild(root, child); },
      contains(node: unknown): boolean {
        const id = idFromWrapper(node);
        return id !== undefined && containsNode(session.dom, root, id);
      },
      getElementById(value: unknown): object | null {
        const name = coerceGuestString(value);
        if (name === "") return null;
        return wrap(elementIdsByTagName(root, "*").find((id) => session.dom.nodes.get(id)?.attrs?.get("id") === name) ?? null);
      },
      getElementsByTagName(tag: unknown): object { return tagNameCollection(root, tag); },
      getElementsByTagNameNS(namespace: unknown, localName: unknown): object { return namespaceCollection(root, namespace, localName); },
      querySelector(selector: unknown): object | null { return wrap(queryAll(coerceGuestString(selector), root, true).at(0) ?? null); },
      querySelectorAll(selector: unknown): object {
        const nodes = queryAll(coerceGuestString(selector), root);
        return makeNodeList(() => nodes);
      },
    };
    Object.setPrototypeOf(wrapper, (contentType === "text/html" ? DocumentCtor : XMLDocument).prototype as object);
    if (contentType !== "text/html") {
      Object.defineProperty(wrapper, "rootElement", {
        configurable: true,
        get: () => {
          const element = wrapper.documentElement;
          const id = idFromWrapper(element);
          const node = id === undefined ? undefined : session.dom.nodes.get(id);
          return node?.tag === "svg" && node.namespaceURI === SVG_NAMESPACE ? element : null;
        },
      });
    }
    docWrapperById.set(docId, wrapper);
    documentViews.set(wrapper, null);
    const timeline = new DocumentTimeline();
    timelineTimes.set(timeline, { time: () => null, duration: () => null });
    documentTimelines.set(wrapper, timeline);
    nodeDocId.set(root, docId);
    idOf.set(wrapper, root);
    wrapperCache.set(root, wrapper);
    nodeCloneSources.set(wrapper, { source: localCloneSource, id: root });
    return wrapper;
  }

  const createForeignHtml = (title: unknown, parsed?: DomTree): object => {
    const docId = nextForeignDocId;
    nextForeignDocId += 1;
    const root = session.createDetachedDocument();
    const html = session.createElement("html");
    const head = session.createElement("head");
    const body = session.createElement("body");
    const stamp = (id: NodeId): void => {
      nodeDocId.set(id, docId);
    };
    stamp(root);
    stamp(html);
    stamp(head);
    stamp(body);
    if (parsed === undefined && title !== undefined) {
      const titleEl = session.createElement("title");
      stamp(titleEl);
      const titleText = coerceGuestString(title);
      if (titleText !== "") {
        const text = session.createTextNode(titleText);
        stamp(text);
        session.appendChild(titleEl, text);
      }
      session.appendChild(head, titleEl);
    }
    session.appendChild(html, head);
    session.appendChild(html, body);
    if (parsed !== undefined) {
      const element = (parent: NodeId, tag: string) =>
        parsed.nodes.get(parent)?.children.map((id) => parsed.nodes.get(id)).find((node) => node?.tag === tag);
      const parsedHtml = element(parsed.root, "html");
      if (parsedHtml !== undefined) {
        for (const [attribute, value] of parsedHtml.attrs ?? []) session.setAttribute(html, attribute, value);
        for (const [tag, target] of [["head", head], ["body", body]] as const) {
          const source = element(parsedHtml.id, tag);
          for (const [attribute, value] of source?.attrs ?? []) session.setAttribute(target, attribute, value);
          for (const child of source?.children ?? []) {
            const node = parsed.nodes.get(child);
            if (node === undefined) continue;
            const imported = importParsedNode(node, parsed, docId);
            if (imported !== null) session.appendChild(target, imported);
          }
        }
      }
    }
    if (parsed === undefined) {
      const doctype = session.createDocumentType({ name: "html", publicId: "", systemId: "" });
      stamp(doctype);
      session.appendChild(root, doctype);
      session.appendChild(root, html);
    } else {
      let placed = false;
      for (const id of parsed.nodes.get(parsed.root)?.children ?? []) {
        const child = parsed.nodes.get(id);
        if (child?.kind === "element" && child.tag === "html") {
          session.appendChild(root, html);
          placed = true;
        } else if (child?.kind === "doctype" || child?.kind === "comment") {
          const copied = importParsedNode(child, parsed, docId);
          if (copied !== null) session.appendChild(root, copied);
        }
      }
      if (!placed) session.appendChild(root, html);
    }
    const wrapper = detachedDocument(root, docId, "text/html");
    Object.defineProperties(wrapper, {
      head: { configurable: true, enumerable: true, get: () => makeElementCached(head) },
      body: { configurable: true, enumerable: true, get: () => makeElementCached(body) },
      title: { configurable: true, enumerable: true, get: () => {
        const titleNode = elementIdsByTagName(head, "title")[0];
        return titleNode === undefined ? "" : textContentOf(session.dom, titleNode);
      } },
    });
    return wrapper;
  };
  createHTMLDocument = (title: unknown): object => createForeignHtml(title);
  createXMLDocument = (namespace, name, doctype): object => {
    const typeId = doctype == null ? undefined : idFromWrapper(doctype);
    if (doctype != null && (typeId === undefined || session.dom.nodes.get(typeId)?.kind !== "doctype")) {
      throw new RealmTypeError("Expected a DocumentType");
    }
    const qualifiedName = name == null ? "" : coerceGuestString(name);
    const docId = nextForeignDocId++;
    const root = session.createDetachedDocument();
    const type = namespace === HTML_NAMESPACE ? "application/xhtml+xml" :
      namespace === SVG_NAMESPACE ? "image/svg+xml" : "application/xml";
    const element = qualifiedName === "" ? null : createNamespacedElement(docId, namespace, qualifiedName);
    const wrapper = detachedDocument(root, docId, type);
    if (typeId !== undefined) wrapper.appendChild(doctype);
    if (element !== null) wrapper.appendChild(element);
    return wrapper;
  };

  class DOMParser {
    parseFromString(source: unknown, type: unknown): object {
      if (arguments.length < 2) throw new RealmTypeError("DOMParser.parseFromString requires a source and a MIME type");
      const bytes = new TextEncoder().encode(coerceGuestString(source));
      const mime = coerceGuestString(type);
      let document: object;
      if (mime === "text/html") {
        document = createForeignHtml(undefined, parseHtml(bytes, { allowDeclarativeShadowRoots: false }));
      } else if (mime === "text/xml" || mime === "application/xml" || mime === "application/xhtml+xml" || mime === "image/svg+xml") {
        const docId = nextForeignDocId++;
        const tree = parseNavigationXmlTree(new TextDecoder().decode(bytes), mime, undefined, true);
        const root = session.createDetachedDocument(tree?.nodes.get(tree.root)?.xmlDeclaration);
        document = detachedDocument(root, docId, mime);
        if (tree === null) {
          const parserError = session.createElement("parsererror", undefined, "http://www.mozilla.org/newlayout/xml/parsererror.xml");
          const message = session.createTextNode("The XML document is not well-formed.");
          nodeDocId.set(parserError, docId);
          nodeDocId.set(message, docId);
          session.appendChild(parserError, message);
          session.appendChild(root, parserError);
        } else {
          for (const child of tree.nodes.get(tree.root)?.children ?? []) {
            const source = tree.nodes.get(child);
            if (source === undefined) continue;
            const node = importParsedNode(source, tree, docId);
            if (node !== null) session.appendChild(root, node);
          }
        }
      } else {
        throw new RealmTypeError("Unsupported DOMParser document type");
      }
      return Object.defineProperties(document, {
        URL: { value: session.documentUrl },
        documentURI: { value: session.documentUrl },
        baseURI: { value: session.documentUrl },
        characterSet: { value: "UTF-8" },
        charset: { value: "UTF-8" },
        inputEncoding: { value: "UTF-8" },
        location: { value: null },
      });
    }
  }

  class XMLSerializer {
    serializeToString(node: unknown): string {
      if (attributeApi.fromNode(node) !== undefined) return "";
      const original = typeof node === "object" && node !== null ? nodeCloneSources.get(node) : undefined;
      if (original === undefined) throw new RealmTypeError("XMLSerializer.serializeToString requires a Node");
      return serializeXml(original.source, original.id, VOID_HTML);
    }
  }

  /** `id` and its element descendants in tree order — INCLUDING shadow trees
   * (a host's shadow children connect/disconnect with it). */
  const forEachElementPreorder = (id: NodeId, fn: (id: NodeId) => void): void => {
    const node = session.dom.nodes.get(id);
    if (node === undefined) return;
    if (node.kind === "element") fn(id);
    if (node.shadow !== undefined) forEachElementPreorder(node.shadow, fn);
    for (const child of node.children) forEachElementPreorder(child, fn);
  };

  /** Every element under `root` matching `tag`, traversing shadow roots too —
   * used by `customElements.define` upgrades (light-DOM queries stay clean). */
  const elementIdsByTagNameDeep = (root: NodeId, want: string): NodeId[] => {
    const out: NodeId[] = [];
    const visit = (id: NodeId): void => {
      const node = session.dom.nodes.get(id);
      if (node === undefined) return;
      if (node.kind === "element" && node.tag === want) out.push(id);
      if (node.shadow !== undefined) visit(node.shadow);
      for (const child of node.children) visit(child);
    };
    for (const child of session.dom.nodes.get(root)?.children ?? []) visit(child);
    return out;
  };

  /**
   * `slotchange` (HTML §4.15): recompute the slot assignment signature for
   * every slot in each affected shadow root and fire a bubbling `slotchange`
   * (per slot, on a microtask) when the assignment actually changed.
   */
  const slotSignatures = new Map<NodeId, string>();
  const slotSignature = (id: NodeId): string => {
    const assigned = slotAssignedIds(id);
    return assigned.length > 0 ? assigned.join(",") : `fallback:${slotableChildIds(id).join(",")}`;
  };
  /** Slots whose change signal is queued but not yet delivered — spec signals
   * ONCE per slot until the event fires, so rapid re-assignment coalesces. */
  const slotPending = new Set<NodeId>();
  const shadowRootAffectedBy = (id: NodeId): NodeId | undefined => {
    const n = session.dom.nodes.get(id);
    if (n === undefined) return undefined;
    if (n.tag === "#shadow-root") return id;          // children of the root itself
    if (n.shadow !== undefined) return n.shadow;       // mutation on the host (light children)
    const sr = enclosingShadowRootId(id);              // node inside a shadow tree
    if (sr !== undefined) return sr;
    const p = n.parent;                                 // `slot=` attr on a light child
    if (p !== null && p !== undefined) {
      const ps = session.dom.nodes.get(p)?.shadow;
      if (ps !== undefined) return ps;
    }
    return undefined;
  };
  const queueSlotChange = (m: DomMutation): void => {
    if (m.kind === "attributes" && m.attributeName !== "slot" && m.attributeName !== "name") return;
    const roots = new Set<NodeId>();
    for (const id of [m.target, ...m.addedNodes, ...m.removedNodes]) {
      const r = shadowRootAffectedBy(id);
      if (r !== undefined) roots.add(r);
    }
    updateSlotChanges(roots);
  };
  const updateSlotChanges = (roots: Iterable<NodeId>): void => {
    for (const root of roots) {
      for (const sid of slotsInSubtree(root)) {
        const sig = slotSignature(sid);
        if ((slotSignatures.get(sid) ?? "fallback:") === sig) continue;
        slotSignatures.set(sid, sig);
        if (slotPending.has(sid)) continue;
        slotPending.add(sid);
        const fire = (): void => {
          slotPending.delete(sid);
          dispatch(sid, makeEvent("slotchange", { bubbles: true }));
        };
        enqueueMicrotask(fire);
      }
    }
  };
  if (session.hasShadowRoots) for (const node of session.dom.nodes.values()) {
    if (node.tag === "slot" && enclosingShadowRootId(node.id) !== undefined) slotSignatures.set(node.id, slotSignature(node.id));
  }

  // -----------------------------------------------------------------------
  // Autofocus (HTML §4.3.11.1): the first inserted element carrying the
  // `autofocus` attribute takes focus when the autofocus queue is flushed —
  // on the next microtask after insertion. Only one autofocus lands per
  // document.
  // -----------------------------------------------------------------------
  let autofocusDone = false;
  const autofocusQueue: NodeId[] = [];
  let autofocusScheduled = false;
  const flushAutofocus = (): void => {
    autofocusScheduled = false;
    if (autofocusDone) return;
    while (autofocusQueue.length > 0) {
      const cand = autofocusQueue.shift();
      if (cand === undefined) break;
      if (!session.dom.nodes.has(cand) || !isFocusable(cand)) continue;
      setFocused(cand, true); // autofocus is a keyboard-like modality
      autofocusDone = true;
      break;
    }
  };
  const queueAutofocus = (id: NodeId): void => {
    if (session.csp?.allowsSandbox("allow-scripts") === false) return;
    if (autofocusDone || autofocusQueue.includes(id)) return;
    autofocusQueue.push(id);
    if (autofocusScheduled) return;
    autofocusScheduled = true;
    if (options.queueMicrotask !== undefined) options.queueMicrotask(flushAutofocus);
    else void Promise.resolve().then(flushAutofocus);
  };

  // Lifecycle dispatch rides the session mutation sink (always active —
  // independent of whether any MutationObserver is registered).
  const pendingDetailsToggles = new Map<NodeId, boolean>();
  const queueDetailsToggle = (id: NodeId, wasOpen: boolean): void => {
    if (pendingDetailsToggles.has(id)) return;
    pendingDetailsToggles.set(id, wasOpen);
    const fire = (): void => {
      const oldState = pendingDetailsToggles.get(id) === true ? "open" : "closed";
      pendingDetailsToggles.delete(id);
      const newState = hasElementAttr(id, "open") ? "open" : "closed";
      dispatch(id, platformEvent("toggle", { oldState, newState }));
    };
    if (options.queueDomTask !== undefined) options.queueDomTask(fire);
    else setTimeout(fire, 0);
  };
  const parserTogglePositions = new Map<NodeId, number>();
  const parserToggles: { id: NodeId; position: number }[] = [];
  let parserPosition = 0;
  const selects: NodeId[] = [];
  const collectBindings = (id: NodeId): void => {
    const node = session.dom.nodes.get(id);
    if (node?.attrs?.has("autofocus")) queueAutofocus(id);
    if (node?.tag === "script") parserTogglePositions.set(id, parserPosition);
    if (node?.tag === "details" && node.attrs?.has("open")) parserToggles.push({ id, position: parserPosition });
    if (node?.tag === "select") selects.push(id);
    parserPosition++;
  };
  const initialBindings = session.initialBindingNodes;
  if (initialBindings) initialBindings.forEach(collectBindings);
  else forEachElementPreorder(session.dom.root, collectBindings);
  let nextParserToggle = 0;
  const advanceParserToggles = (script: NodeId | null): void => {
    const position = script === null ? Infinity : parserTogglePositions.get(script);
    if (position === undefined) return;
    while (nextParserToggle < parserToggles.length && parserToggles[nextParserToggle]!.position < position) {
      const { id } = parserToggles[nextParserToggle++]!;
      if (session.dom.nodes.has(id)) queueDetailsToggle(id, false);
    }
  };
  if (options.parserScript === undefined) advanceParserToggles(null);
  const reactToMutation = (m: DomMutation): void => {
    if (m.kind === "attributes" && m.attributeNamespace === undefined && m.attributeName === "open" &&
      session.dom.nodes.get(m.target)?.tag === "details") {
      const wasOpen = m.oldValue !== null;
      if (hasElementAttr(m.target, "open") !== wasOpen) queueDetailsToggle(m.target, wasOpen);
    }
    queueSlotChange(m);
    const mediaTracks = options.media?.textTracks;
    if (mediaTracks !== undefined && m.kind !== "characterData") {
      const target = session.dom.nodes.get(m.target);
      if (m.kind === "attributes" && target?.tag === "track" && target.parent != null) {
        const tag = session.dom.nodes.get(target.parent)?.tag;
        if (tag === "audio" || tag === "video") mediaTracks.sync(target.parent);
      } else if (m.kind === "childList" && (target?.tag === "audio" || target?.tag === "video")) {
        mediaTracks.sync(m.target);
      }
    }
    if (m.kind === "childList") {
      const owner = nodeDocId.get(m.target);
      if (owner !== undefined && inertTemplateDocuments.has(owner)) {
        for (const added of m.addedNodes) if (nodeDocId.get(added) !== owner) adoptInertSubtree(added, owner);
      }
      const target = session.dom.nodes.get(m.target);
      const select = target?.tag === "select" ? m.target
        : target?.tag === "option" || target?.tag === "datalist" || target?.tag === "hr" ? null : ownerSelect(m.target);
      if (select !== null && target !== undefined) {
        const inserted = selectOptions(session.dom, target, m.addedNodes);
        if (inserted.length !== 0 || selectOptions(session.dom, target, m.removedNodes).length !== 0) {
          const preferred = inserted.filter((option) => domSelected(session.dom, option)).at(-1);
          reconcileSelect(select, preferred?.id);
        }
      }
      for (const removed of m.removedNodes) {
        // A detached focused/hovered/active element silently loses its UI
        // state — no blur events fire on a node outside the document.
        forEachElementPreorder(removed, (id) => {
          retainDetachedImage(id);
          if (id === focusedId) {
            focusedId = null;
            focusVisibleNow = false;
            session.setUiState({ focus: undefined, focusVisible: false });
          }
          if (id === hoverId) setHover(null);
          for (const [pointerId, node] of pointerHover) if (id === node) pointerHover.delete(pointerId);
          if (id === activeId) setActive(null);
        });
      }
      for (const added of m.addedNodes) {
        const connected = isConnectedToDocument(session.dom, added);
        forEachElementPreorder(added, (id) => {
          const node = session.dom.nodes.get(id);
          if (node?.tag === "select" && !initializedSelects.has(id)) reconcileSelect(id);
          if (!connected) return;
          if (isResourceImageElement(node)) {
            updateImageSource(node);
            settleImageDecodes(id);
          }
          if (mediaTracks !== undefined && (node?.tag === "audio" || node?.tag === "video")) mediaTracks.sync(id);
          if (elementAttr(id, "autofocus") !== undefined) queueAutofocus(id);
        });
      }
      const picture = session.dom.nodes.get(m.target);
      if (picture?.tag === "picture") for (const id of picture.children) {
        if (session.dom.nodes.get(id)?.tag === "img") settleImageDecodes(id);
      }
    }
    if (m.kind === "attributes") {
      const image = session.dom.nodes.get(m.target);
      if (isSvgImageElement(image) && ["href", "xlink:href", "crossorigin"].includes(m.attributeName ?? "")) {
        settleImageDecodes(m.target);
        updateImageSource(image);
      }
    }
    if (m.kind === "attributes" && m.attributeName !== null && m.attributeNamespace == null) {
      const node = session.dom.nodes.get(m.target);
      const attr = m.attributeName;
      const present = hasElementAttr(m.target, attr);
      const toggled = present !== (m.oldValue !== null);
      if (node?.tag === "img" && ["src", "srcset", "sizes", "crossorigin", "loading"].includes(attr)) {
        settleImageDecodes(m.target);
        updateImageSource(node);
      }
      if (node?.tag === "source" && node.parent !== null && ["srcset", "sizes", "media", "type"].includes(attr)) {
        const picture = session.dom.nodes.get(node.parent);
        if (picture?.tag === "picture") for (const id of picture.children) {
          if (session.dom.nodes.get(id)?.tag === "img") settleImageDecodes(id);
        }
      }
      if (node?.tag === "select") {
        if (attr === "size") reconcileSelect(m.target);
        if (attr === "multiple" && toggled && !present) {
          const first = selectOptions(session.dom, node).find((option) => domSelected(session.dom, option));
          reconcileSelect(m.target, first?.id);
        }
      } else if (toggled && ((node?.tag === "option" && attr === "selected") ||
        ((node?.tag === "option" || node?.tag === "optgroup") && attr === "disabled"))) {
        let preferred: NodeId | undefined;
        if (attr === "selected" && nodeState.get(m.target)?.selectedDirty !== true) {
          setOptionSelected(m.target, present);
          if (present) preferred = m.target;
        }
        const select = ownerSelect(m.target);
        if (select !== null) reconcileSelect(select, preferred);
      }
    }
    if (ceRegistry.size === 0 && ceUpgraded.size === 0) return;
    if (m.kind === "childList") {
      for (const removed of m.removedNodes) {
        // The removed subtree was connected iff the former parent is still in
        // the document (check NOW, post-removal).
        if (!isConnectedToDocument(session.dom, m.target)) continue;
        forEachElementPreorder(removed, (id) => {
          const def = ceDefinitionFor(id);
          if (def !== undefined && ceUpgraded.has(id)) {
            enqueueCeCallback(id, "disconnectedCallback", []);
          }
        });
      }
      for (const added of m.addedNodes) {
        if (!isConnectedToDocument(session.dom, added)) continue;
        forEachElementPreorder(added, (id) => {
          const def = ceDefinitionFor(id);
          if (def === undefined) return;
          const wasUpgraded = ceUpgraded.has(id);
          ceUpgradeIfDefined(id); // ctor now; attr/connected reactions join this scope's queue
          if (wasUpgraded) enqueueCeCallback(id, "connectedCallback", []);
        });
      }
      return;
    }
    if (m.kind === "attributes" && m.attributeName !== null) {
      const def = ceDefinitionFor(m.target);
      if (def === undefined || !ceUpgraded.has(m.target)) return;
      const local = m.attributeLocalName ?? m.attributeName;
      if (!def.observedAttributes.has(local)) return;
      const newValue = session.dom.nodes.get(m.target)?.attrs?.get(m.attributeName) ?? null;
      enqueueCeCallback(m.target, "attributeChangedCallback", [local, m.oldValue, newValue, m.attributeNamespace ?? null]);
    }
  };
  session.onMutation(m => {
    if (m.kind === "attributes" && m.attributeName === "class" && m.attributeNamespace === undefined &&
        !ceUpgraded.has(m.target)) return;
    reactToMutation(m);
  }, {
    measuredClass(id, old) {
      if (ceUpgraded.has(id)) reactToMutation(classMutation(id, old));
    },
  });
  for (const id of selects) reconcileSelect(id);

  const ceDefine = (name: unknown, ctor: unknown, opts?: unknown): void => {
    withCeReactions(() => ceDefineBody(name, ctor, opts));
  };
  const ceDefineBody = (name: unknown, ctor: unknown, opts?: unknown): void => {
    const local = coerceGuestString(name);
    if (typeof ctor !== "function") throw new RealmTypeError("Custom element definition requires a constructor");
    try {
      Reflect.construct(new Proxy(ctor, { construct: () => ({}) }), []);
    } catch {
      throw new RealmTypeError("Custom element definition requires a constructor");
    }
    if (!isValidCustomElementName(local)) {
      throw new DOMException(`'${local}' is not a valid custom element name`, "SyntaxError");
    }
    if (ceRegistry.has(local)) {
      throw new DOMException(`custom element '${local}' is already defined`, "NotSupportedError");
    }
    if (ceByConstructor.has(ctor)) {
      throw new DOMException("this constructor is already used for another custom element", "NotSupportedError");
    }
    const rawExtends = (opts as Record<string, unknown> | undefined)?.["extends"];
    const extendTag = rawExtends === undefined ? null : coerceGuestString(rawExtends);
    if (extendTag !== null && (isValidCustomElementName(extendTag) ||
      (interfaceCtorForTag(extendTag) === null && !/^(?:abbr|address|article|aside|b|bdi|bdo|cite|code|dd|dfn|dt|em|figcaption|figure|footer|header|hgroup|i|kbd|main|mark|nav|noscript|rp|rt|ruby|s|samp|search|section|small|strong|sub|summary|sup|u|var|wbr)$/.test(extendTag)))) {
      throw new DOMException(`'${extendTag}' is not a supported HTML element name`, "NotSupportedError");
    }
    if (ceDefining) throw new DOMException("A custom element definition is running", "NotSupportedError");
    const callbacks = new Map<string, (...args: unknown[]) => unknown>();
    const readSequence = (value: unknown): string[] => {
      if (value === undefined) return [];
      if ((typeof value !== "object" && typeof value !== "function") || value === null) throw new RealmTypeError("Expected an iterable of strings");
      const method = (value as Partial<Iterable<unknown>>)[Symbol.iterator];
      if (typeof method !== "function") throw new RealmTypeError("Expected an iterable of strings");
      return Array.from({ [Symbol.iterator]: () => method.call(value) }, (item) => {
        if (typeof item === "symbol") throw new RealmTypeError("Cannot convert a symbol to a string");
        return String(item);
      });
    };
    let observed: string[];
    let disableShadow: boolean;
    ceDefining = true;
    try {
      const prototype: unknown = ctor.prototype;
      if ((typeof prototype !== "object" && typeof prototype !== "function") || prototype === null) {
        throw new RealmTypeError("Custom element constructor prototype must be an object");
      }
      const readCallback = (name: string): void => {
        const method = (prototype as Record<string, unknown>)[name];
        if (method === undefined) return;
        if (typeof method !== "function") throw new RealmTypeError(`${name} must be a function`);
        callbacks.set(name, method as (...args: unknown[]) => unknown);
      };
      for (const name of ["connectedCallback", "disconnectedCallback", "connectedMoveCallback", "adoptedCallback", "attributeChangedCallback"]) readCallback(name);
      observed = callbacks.has("attributeChangedCallback")
        ? readSequence((ctor as { observedAttributes?: unknown }).observedAttributes) : [];
      disableShadow = readSequence((ctor as { disabledFeatures?: unknown }).disabledFeatures).includes("shadow");
      if ((ctor as { formAssociated?: unknown }).formAssociated) {
        for (const name of ["formAssociatedCallback", "formResetCallback", "formDisabledCallback", "formStateRestoreCallback"]) readCallback(name);
      }
    } finally {
      ceDefining = false;
    }
    const def: CeDefinition = {
      name: local,
      ctor: ctor as new () => object,
      observedAttributes: new Set(observed),
      callbacks,
      disableShadow,
      extendTag,
    };
    ceRegistry.set(local, def);
    ceByConstructor.set(ctor, def);
    // Feeds `:defined` matching through the cascade's DomTree input.
    session.defineCustomElement(local, def.extendTag);
    // whenDefined waiters resolve with the constructor.
    const waiter = ceWaiters.get(local);
    if (waiter !== undefined) {
      ceWaiters.delete(local);
      waiter.resolve(def.ctor);
    }
    // Upgrade matching elements already in the document, in tree order —
    // upgrade covers ctor, attributeChangedCallback (per observed attr), and
    // connectedCallback (for connected nodes).
    const tags = def.extendTag === null ? [local] : [def.extendTag];
    for (const tag of tags) {
      for (const id of elementIdsByTagNameDeep(session.dom.root, tag)) {
        if (ceDefinitionFor(id) === def) ceUpgradeIfDefined(id);
      }
    }
  };

  class CustomElementRegistry {
    constructor() { throw new RealmTypeError("Illegal constructor"); }
  }
  Object.assign(CustomElementRegistry.prototype, {
    define: ceDefine,
    get(name: unknown): unknown {
      return ceRegistry.get(coerceGuestString(name))?.ctor;
    },
    getName(ctor: unknown): string | null {
      if (typeof ctor !== "function") throw new RealmTypeError("Expected a custom element constructor");
      return ceByConstructor.get(ctor)?.name ?? null;
    },
    whenDefined(name: unknown): Promise<unknown> {
      const local = coerceGuestString(name);
      if (!isValidCustomElementName(local)) {
        return RealmPromise.reject(
          new DOMException(`'${local}' is not a valid custom element name`, "SyntaxError"),
        );
      }
      const existing = ceRegistry.get(local);
      if (existing !== undefined) return RealmPromise.resolve(existing.ctor);
      const pending = ceWaiters.get(local);
      if (pending !== undefined) return pending.promise;
      let resolveFn: (ctor: unknown) => void = () => undefined;
      const promise = new RealmPromise<unknown>((resolve) => {
        resolveFn = resolve;
      });
      ceWaiters.set(local, { promise, resolve: resolveFn });
      return promise;
    },
    upgrade(wrapper: unknown): void {
      const id = idFromWrapper(wrapper);
      if (id === undefined) throw new RealmTypeError("Custom element upgrade requires a Node");
      withCeReactions(() => shadowIncludingPreorder(id, ceUpgradeIfDefined));
    },
  });
  const customElementsApi = Object.create(CustomElementRegistry.prototype) as CustomElementRegistry;


  // RFC 0022: WebSocket api bundle — the class is installed in domGlobals;
  // `bindRealm` is returned so the runner can bind realm ArrayBuffer/TypeError
  // after `vm.createContext` (same post-context pattern as fetch realm errors).
  const BlobCtor = makeBlobClass();
  const wsApi: WebSocketApi = makeWebSocketApi({
    baseUrl: session.url,
    initiator: session.url,
    opaqueInitiator: session.csp?.allowsSandbox("allow-same-origin") === false,
    jar: cookieJar,
    ...(options.wsTransport !== undefined ? { transport: options.wsTransport } : {}),
    queueTask: options.queueDomTask ?? enqueueMicrotask,
    BlobCtor,
  });
  const domGlobals: Record<string, unknown> = {
    Blob: BlobCtor,
    CSS: {
      ...CSS,
      ...numericCss.functions,
      registerProperty(definition: unknown): void {
        if (definition === null || (typeof definition !== "object" && typeof definition !== "function")) {
          throw new RealmTypeError("CSS.registerProperty requires a property definition");
        }
        const input = definition as Record<string, unknown>;
        const inherits = input["inherits"];
        const rawInitial = input["initialValue"];
        const initial = rawInitial === undefined ? undefined : cssomString(rawInitial);
        const rawName = input["name"];
        if (rawName === undefined) throw new RealmTypeError("CSS.registerProperty requires a name");
        const name = cssomString(rawName);
        const rawSyntax = input["syntax"];
        const syntax = rawSyntax === undefined ? "*" : cssomString(rawSyntax);
        const property = defineCustomProperty(name, syntax, inherits === undefined || Boolean(inherits), initial);
        if (property === null) throw new DOMException("Invalid custom property definition", "SyntaxError");
        if (!session.registerCustomProperty(property)) {
          throw new DOMException("Custom property is already registered", "InvalidModificationError");
        }
      },
    },
    DOMParser,
    XMLSerializer,
    NodeFilter,
    TreeWalker,
    Range,
    DOMRect,
    DOMRectReadOnly,
    CaretPosition,
    Selection,
    getSelection,
    CSSStyleSheet,
    CSSRule,
    CSSImportRule,
    CSSPropertyRule,
    CSSKeyframesRule,
    CSSKeyframeRule,
    MediaList,
    Event: Event,
    CustomEvent: CustomEvent,
    UIEvent: UIEvent,
    MouseEvent: MouseEvent,
    PointerEvent: PointerEvent,
    Touch,
    TouchEvent,
    TouchList,
    KeyboardEvent: KeyboardEvent,
    FocusEvent: FocusEvent,
    InputEvent: InputEvent,
    ClipboardEvent,
    DataTransfer,
    DataTransferItem,
    DataTransferItemList,
    WheelEvent: WheelEvent,
    CompositionEvent: CompositionEvent,
    AnimationEvent,
    TransitionEvent,
    Animation,
    CSSAnimation,
    CSSTransition,
    Node: NodeCtor,
    Attr: attributeApi.Attr,
    NamedNodeMap: attributeApi.NamedNodeMap,
    XMLDocument,
    Element: ElementCtor,
    HTMLElement: HTMLElementCtor,
    MutationObserver: MutationObserverCtor,
    MutationRecord,
    ResizeObserver: ResizeObserverCtor,
    ResizeObserverEntry: ResizeObserverEntryCtor,
    ResizeObserverSize: ResizeObserverSizeCtor,
    VideoPlaybackQuality,
    IntersectionObserver: IntersectionObserverCtor,
    IntersectionObserverEntry,
    Image: ImageCtor,
    customElements: customElementsApi,
    CustomElementRegistry,
    ...Object.fromEntries([...htmlInterfaceCtors].map(([name, { ctor }]) => [name, ctor])),
    CanvasRenderingContext2D: CanvasRenderingContext2DCtor,
    OffscreenCanvas: OffscreenCanvasCtor,
    ImageBitmap: ImageBitmapCtor,
    createImageBitmap,
    WebGLRenderingContext: WebGLRenderingContextCtor,
    WebGLContextEvent,
    // RFC 0035: media interfaces — HTMLMediaElement is the common base;
    // `new Audio(src)` is the spec's detached-<audio> constructor.
    HTMLMediaElement: HTMLMediaElementCtor,
    ...(options.media?.sourceGlobals ?? {}),
    ...(options.media?.textTracks.globals(document) ?? {}),
    Audio: function Audio(this: unknown, src?: unknown): object {
      const el = (document as { createElement(t: string): object }).createElement("audio");
      if (src !== undefined) {
        (el as { src: string }).src = coerceGuestString(src);
      }
      return el;
    },
    // RFC 0033: real Path2D — an owned verb list consumed by fill/stroke/clip.
    Path2D: Path2DImpl,
    ImageData,
    FontFace,
    // `new Text(data)` — a text node created directly in the live tree.
    Text: TextCtor,
    CDATASection: CDATASectionCtor,
    Option,
    Comment: CommentCtor,
    CharacterData,
    ProcessingInstruction: ProcessingInstructionCtor,
    DocumentType: DocumentTypeCtor,
    NodeList: NodeListCtor,
    HTMLCollection: HTMLCollectionCtor,
    SVGElement: SVGElementCtor,
    DOMPoint, DOMPointReadOnly,
    SVGGeometryElement: SVGGeometryElementCtor,
    SVGGraphicsElement: SVGGraphicsElementCtor,
    SVGAnimatedString: SVGAnimatedStringCtor,
    SVGLength: SVGLengthCtor,
    SVGAnimatedLength: SVGAnimatedLengthCtor,
    SVGImageElement: SVGImageElementCtor,
    SVGForeignObjectElement: SVGForeignObjectElementCtor,
    ShadowRoot: ShadowRootCtor,
    Document: DocumentCtor,
    AnimationTimeline,
    DocumentTimeline,
    ScrollTimeline,
    ViewTimeline,
    CSSUnitValue,
    KeyframeEffect,
    DocumentFragment: DocumentFragmentCtor,
    MessageEvent: MessageEvent,
    CloseEvent: CloseEvent,
    PromiseRejectionEvent,
    ToggleEvent,
    // RFC 0022: the guest WebSocket class — RFC 6455 handshake + framing run
    // engine-side over the injected raw-socket transport; events ride the
    // document's microtask queue like every other guest-facing delivery.
    WebSocket: wsApi.WebSocket,
    getComputedStyle,
    get scrollX(): number {
      return documentScrollX;
    },
    get scrollY(): number {
      return documentScrollY;
    },
    scroll: scrollWindowTo,
    scrollTo: scrollWindowTo,
    scrollBy(x?: unknown, y?: unknown): Promise<ScrollResult> {
      return scrollToPosition(session.dom.root, true, x, y);
    },
  };
  /**
   * HTML §7.8 lifecycle: after parsing completes (all classic scripts have
   * run), the document fires `DOMContentLoaded` at the document, then `load`
   * at the window. Many SPAs defer hydration until these events — the runner
   * calls this between script evaluation and the first timer drain.
   */
  const fireDocumentLifecycleEvents = (): void => {
    if (input !== null) return;
    advanceParserToggles(null);
    const version = documentVersion;
    recordDocumentTime(document, "domInteractive");
    setReadiness("interactive");
    if (version !== documentVersion) return;
    recordDocumentTime(document, "domContentLoadedEventStart");
    try {
      dispatch(session.dom.root, makeEvent("DOMContentLoaded", { bubbles: true }));
    } finally {
      recordDocumentTime(document, "domContentLoadedEventEnd");
    }
  };
  const installBodyWindowHandlers = (window: Record<string, unknown>): (() => void) => {
    const body = idFromWrapper(document.body);
    for (const name of bodyWindowHandlerNames) {
      bodyWindowHandlers[name] = body === undefined ? null : session.dom.nodes.get(body)?.attrs?.get(name) ?? null;
      Object.defineProperty(window, name, {
        configurable: true,
        enumerable: true,
        get: () => getBodyWindowHandler(name),
        set: (handler: unknown) => setBodyWindowHandler(name, handler),
      });
    }
    return session.onMutation((mutation) => {
      if (mutation.kind !== "attributes" || !windowHandlerElement(mutation.target)) return;
      const name = mutation.attributeName;
      if (name === "onload" || name === "onstorage") {
        bodyWindowHandlers[name] = session.dom.nodes.get(mutation.target)?.attrs?.get(name) ?? null;
      }
    }, { ignoreClass: true });
  };
  const fireWindowLoad = (window: object, dispatchEvent: (event: unknown) => boolean): void => {
    if (input !== null || readyState === "complete") return;
    const version = documentVersion;
    recordDocumentTime(document, "domComplete");
    setReadiness("complete");
    if (version !== documentVersion) return;
    const event = platformEvent("load");
    setEventTarget(event, document);
    setEventCurrentTarget(event, window);
    setEventPhase(event, 2);
    const dispatchable = event as DispatchableEvent;
    dispatchable._setComposedPath?.([window]);
    recordDocumentTime(document, "loadEventStart");
    try {
      dispatchEvent(event);
    } finally {
      recordDocumentTime(document, "loadEventEnd");
      setEventCurrentTarget(event, null);
      setEventPhase(event, 0);
      dispatchable._setComposedPath?.([]);
      dispatchable._resetDispatchState?.();
    }
  };
  const fireScriptElementEvent = (nodeId: NodeId, type: "load" | "error"): void => {
    // HTML script element: `load` fires when the script has been fetched and
    // executed; `error` when the fetch or evaluation failed. Listeners attach
    // via the element's registry (el.onload / addEventListener).
    dispatch(nodeId, makeEvent(type));
  };
  // RFC 0035: bind the media engine to THIS api's dispatch + clock — one
  // engine per document shared by the classic and module runs (second binder
  // wins harmlessly: same session, same dispatch semantics).
  if (options.media !== undefined) {
    const clock = options.mediaClock ?? nodeMediaClock();
    options.media.bindRuntime({
      emit: (id, type, event): void => {
        event?._setTrusted(true);
        dispatch(id, event === undefined ? platformEvent(type, {}) : event as unknown as GuestEvent);
      },
      clock,
    });
  }
  return {
    document,
    elementFor: id => session.dom.nodes.get(id)?.kind === "element" ? makeElementCached(id) : null,
    globals: domGlobals,
    installNamedProperties: (context) => {
      windowContext = context;
      installWindowCurrentEvent(context);
      documentIntrinsics ??= new vm.Script("({ Promise, Array, objectPrototype: Object.prototype, functionPrototype: Function.prototype })");
      const intrinsics = documentIntrinsics.runInContext(context) as {
        Promise: PromiseConstructor; Array: ArrayConstructor; objectPrototype: object; functionPrototype: object;
      };
      RealmPromise = intrinsics.Promise;
      RealmArray = intrinsics.Array;
      realmObjectPrototype = intrinsics.objectPrototype;
      const functionPrototype = intrinsics.functionPrototype;
      bindDocumentFunctionPrototype(functionPrototype, options.documentExecution ?? session);
      for (const [name, value] of Object.entries(domGlobals)) {
        if (typeof value !== "function" || !/^[A-Z]/.test(name)) continue;
        const descriptor = Object.getOwnPropertyDescriptor(context, name);
        if (descriptor?.configurable && descriptor.value === value) Object.defineProperty(context, name, { enumerable: false });
      }
      for (const [ctor] of resizeInterfaces) {
        Object.setPrototypeOf(ctor, functionPrototype);
        Object.setPrototypeOf(ctor.prototype, realmObjectPrototype);
        for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(ctor.prototype))) {
          for (const member of [descriptor.value, descriptor.get, descriptor.set]) {
            if (typeof member === "function") Object.setPrototypeOf(member, functionPrototype);
          }
        }
      }
      return installWindowNamedProperties(context, session, makeElementCached, makeLiveCollection);
    },
    installBodyWindowHandlers,
    fireWindowLoad,
    checkFontReadiness,
    mutations: () => mutations,
    tickAnimations,
    hasActiveAnimations,
    setHidden(hidden: boolean) {
      if (documentHidden === hidden) return;
      documentHidden = hidden;
      if (hidden) {
        layoutTreeCache = null;
        layoutHasRanges = false;
        rangeLayout = undefined;
        currentGeometryStyles = undefined;
        session.releaseScriptLayoutCache();
        gcsProxyCache.clear();
        gcsValueCache.clear();
        gcsSerializedCache.clear();
        for (const engine of canvasEngines.values()) engine.releaseCachedRaster();
      }
      dispatch(session.dom.root, platformEvent("visibilitychange", { bubbles: true }));
    },
    fireDocumentLifecycleEvents,
    advanceParserToggles,
    finishParserInsertion: (script) => parserInsertions.get(script)?.close(),
    scrollState,
    scrollToFragment,
    publishDocumentScrollRange: (width, height, range, deferred) => {
      const key = scrollGeometryKey(width, height);
      documentScrollGeometry = { key, range };
      viewportStyleKey = deferred ? key : undefined;
    },
    updateDocumentScroll: (y, x = documentScrollX) => {
      if (x === documentScrollX && y === documentScrollY) return;
      interruptScroll(session.dom.root);
      commitDocumentScroll(x, y);
    },
    fireScriptElementEvent,
    /**
     * RFC 0011: the host's UI-click entry point — identical semantics to
     * `el.click()` (dispatch click; run activation when not canceled) so a
     * shell tap and a script click share one path.
     */
    clickElement: (id: NodeId, init): void => {
      const target = pointerTarget(id);
      if (target !== null) uiClick(target, init);
    },
    /**
     * RFC 0013: element-targeted event delivery for the host (e.g. `load` on
     * an iframe after its child document boots). Events are typed by name.
     */
    dispatchElementEvent: (id: NodeId, type: string, init?: Record<string, unknown>): void => {
      if (session.dom.nodes.get(id)?.kind !== "element") return;
      dispatch(id, platformEvent(type, init ?? {}));
    },
    replaceText: (id, text, selection, restore) => {
      if (!isTextEditingControl(id)) return null;
      const prior = controlValue(id);
      if (controlDisabled(id) || hasElementAttr(id, "readonly")) return prior;
      if (restore) {
        if (prior !== "") return prior;
        setTextValue(id, text);
        if (selection) patchControl(id, { selStart: selection.start, selEnd: selection.end });
      } else if (text !== prior) editText(id, text, text, "insertReplacementText", selection);
      else if (selection !== undefined) patchControl(id, { selStart: selection.start, selEnd: selection.end });
      return controlValue(id);
    },
    /**
     * RFC 0020: the host's UI-input synthesis surface — real pointer, mouse,
     * keyboard, focus, and tab-traversal sequences backed by the shared
     * dispatch machinery. Id form keeps the boundary explicit; resolving the
     * element wrapper is left to the caller.
     */
    ui: {
      pointerMove: uiPointerMove,
      pointerButton: uiPointerButton,
      wheel: uiWheel,
      clipboard: uiClipboard,
      finishCut,
      pointerBoundary: (id, init) => updateHover(pointerTarget(id), pointerInit(init, -1, 0)),
      click: uiClick,
      contextMenu: uiContextMenu,
      dblClick: uiDblClick,
      selectOption: userSelectOption,
      key: uiKey,
      scrollKey: keyboardScroll,
      tab: uiTab,
      insertText: (data) => {
        if (focusedId !== null && composition === null) insertText(focusedId, data);
      },
      compositionStart,
      compositionUpdate,
      compositionEnd,
      compositionTargetId: () => composition?.id ?? null,
      focusedId: (): NodeId | null => focusedId,
    },
    focusToken: docToken,
    bindWsRealm: (realm) => {
      RealmTypeError = realm.TypeError ?? TypeError;
      RealmPixelArray = realm.Uint8ClampedArray ?? Uint8ClampedArray;
      if (realm.FunctionPrototype !== undefined) {
        const method = Object.getOwnPropertyDescriptor(CaretPosition.prototype, "getClientRect")?.value as object;
        Object.setPrototypeOf(method, realm.FunctionPrototype);
      }
      wsApi.bindRealm(realm);
    },
    publishImage: (id, loaded) => publishImageResult(id, loaded, loaded.image, loaded.originClean),
    publishImageFailure: (id, failed) => publishImageResult(id, failed),
    observeImageRequest,
    hasPendingEagerImages,
    canvasBitmaps: (): ReadonlyMap<NodeId, DecodedImage> => {
      const out = new Map<NodeId, DecodedImage>();
      for (const [id, engine] of canvasEngines) {
        if (!isConnectedToDocument(session.dom, id)) continue;
        const img = engine.rasterize();
        if (img !== undefined) out.set(id, img);
      }
      // WebGL drawing buffers ride the same channel — the framebuffer IS the
      // canvas bitmap (snapshot() applies preserveDrawingBuffer semantics).
      for (const [id, surface] of webglSurfaces) {
        if (!isConnectedToDocument(session.dom, id)) continue;
        out.set(id, surface.snapshot());
      }
      return out;
    },
    disconnectWebSocketsForHistory: () => wsApi.disconnectForHistory(),
    disposeDocumentResources: (): void => {
      resizeDocumentDisposed = true;
      for (const listener of resizeDependents) listener();
      resizeDependents.clear();
      for (const observer of [...geometryObservers]) {
        if (observer instanceof ResizeObserverImpl || observer instanceof IntersectionObserverImpl) observer.disconnect();
      }
      wsApi.dispose();
      imageDocumentDisposed = true;
      imageUpdates.clear();
      pendingImageEvents.clear();
      for (const waiters of pendingImageDecodes.values()) for (const waiter of waiters) waiter.reject(imageDecodeError());
      pendingImageDecodes.clear();
      fontReadinessDisposed = true;
      input?.cancel();
      for (const insertion of parserInsertions.values()) insertion.cancel();
      parserInsertions.clear();
      for (const surface of webglCanvases) surface.dispose();
      webglCanvases.clear();
      webglSurfaces.clear();
    },
  };
}

// ---------------------------------------------------------------------------
// Minimal DOM queries over the session's current DOM.
// ---------------------------------------------------------------------------

/** Whether `nodeId` is currently reachable from the document root. */
export function isConnectedToDocument(dom: DomTree, nodeId: NodeId): boolean {
  let current: NodeId | null | undefined = nodeId;
  const seen = new Set<NodeId>();
  while (current !== null && current !== undefined) {
    if (seen.has(current)) return false;
    seen.add(current);
    if (current === dom.root) return true;
    current = dom.nodes.get(current)?.parent;
  }
  return false;
}

/** Whether `maybeDescendant` is currently contained by `root`, inclusive.
 * A `"#shadow-root"` ends the walk — its DOM parent is null, so document
 * containment never reaches inside a shadow tree. */
function containsNode(dom: DomTree, root: NodeId, maybeDescendant: NodeId): boolean {
  let current: NodeId | null | undefined = maybeDescendant;
  const seen = new Set<NodeId>();
  while (current !== null && current !== undefined) {
    if (current === root) return true;
    if (seen.has(current)) return false;
    seen.add(current);
    const n = dom.nodes.get(current);
    current = n === undefined || n.tag === "#shadow-root" ? null : n.parent;
  }
  return false;
}

/** WebIDL-compatible coercion for nullable `Node.textContent`. */
function textContentString(text: unknown): string {
  // WebIDL's DOMString conversion intentionally delegates to JavaScript stringification.
  // eslint-disable-next-line @typescript-eslint/no-base-to-string
  return text === null ? "" : String(text);
}

/** WebIDL-compatible DOMString conversion for CSSOM method arguments. */
function cssomString(value: unknown): string {
  return String(value);
}

/** Whether a property key is a canonical CSSOM indexed-property name. */
function isCssomArrayIndex(prop: string): boolean {
  if (prop === "") return false;
  const index = Number(prop);
  return Number.isInteger(index) && index >= 0 && index < 4294967295 && String(index) === prop;
}

/** Replace a node's text content using DOM's "replace all" setter semantics. */
function replaceTextContent(session: FineSession, nodeId: NodeId, text: string): void {
  const node = session.dom.nodes.get(nodeId);
  if (node === undefined) return;
  if (node.kind === "text" || node.kind === "comment") {
    session.setText(nodeId, text);
    return;
  }
  session.editChildList(nodeId, node.children, text === "" ? [] : [session.createTextNode(text)], null);
}

/** The recursive text content of a node, following tree order for descendants. */
function textContentOf(dom: DomTree, nodeId: NodeId): string {
  const node = dom.nodes.get(nodeId);
  if (node === undefined) return "";
  if (node.kind === "text") return node.text ?? "";
  if (node.kind === "comment") return node.text ?? "";
  let text = "";
  for (const childId of node.children) {
    const child = dom.nodes.get(childId);
    if (child !== undefined && child.kind === "text") {
      text += child.text ?? "";
    } else if (child !== undefined && (child.kind === "element" || child.kind === "document")) {
      text += textContentOf(dom, childId);
    }
  }
  return text;
}
