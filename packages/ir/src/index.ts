/**
 * @browser-engine/ir
 *
 * Strongly-typed, immutable, nominally-branded inter-stage IR boundary
 * (design.md §6). Each pipeline stage produces exactly one frozen, branded IR
 * value; stages communicate ONLY through these values (single-direction data
 * flow), which makes v0-style cross-stage reverse reads and wrong-field reads
 * structurally impossible:
 *
 *   - Requirement 3.1 — every stage output (DomTree, StyleSheet, ComputedStyle,
 *     FragmentTree, DisplayList) is an immutable IR value with a *distinct*
 *     nominal brand (see `Branded` in `./brand.js`). The brand is phantom, so
 *     branding is free at runtime; immutability is enforced at runtime by
 *     `deepFreeze` (`./freeze.js`).
 *   - Requirement 3.3 — `ComputedStyle` carries NO geometry fields. Geometry
 *     types live in `./geometry.js` and appear only inside `FragmentTree` and
 *     paint commands; `./computed-style.js` does not import them at all.
 */
export const PACKAGE_NAME = "@browser-engine/ir" as const;

let graphemeSegmenter: Intl.Segmenter | undefined;

export function segmentGraphemes(text: string): Intl.Segments {
  return (graphemeSegmenter ??= new Intl.Segmenter("und", { granularity: "grapheme" })).segment(text);
}

// ---- branding + runtime immutability --------------------------------------
export type { Branded, Px, NodeId, FragmentId } from "./brand.js";
export { px, nodeId, fragmentId } from "./brand.js";
export { readCssEscape, readCssIdentifier, readCssString, serializeCssString } from "./css-string.js";
export { deepFreeze } from "./freeze.js";

// ---- NotImplemented: the single sanctioned "unimplemented path" signal -----
// (design.md §2 bug#4, §12; Requirement 5). Stages and the wiring layer throw
// this to fail loudly instead of returning a placeholder; the Scoreboard reads
// the carried `feature`/`category` to mark a capability not implemented (5.4).
export type { NotImplementedCategory, NotImplementedOptions } from "./not-implemented.js";
export { NotImplemented, notImplemented, isNotImplemented } from "./not-implemented.js";

// ---- shared value + geometry types ----------------------------------------
export type { Color, DisplayValue, Edges, FlexDirection, FloatValue, PositionValue } from "./values.js";
export type { Rect, Point, BoxGeometry } from "./geometry.js";
export { IDENTITY_MATRIX, invertMatrix, mulMatrix, originRelativeMatrix, projectRect } from "./geometry.js";

// ---- stage 1: DOM ----------------------------------------------------------
export type { DomTree, DomNode, DomNodeKind, DomControlState, DomAttributeName, DocumentContentType, DocumentMode, DocumentTypeData, EmbeddedSvgSizing } from "./dom.js";
export { HTML_NAMESPACE, SVG_NAMESPACE, MATHML_NAMESPACE, SVG_PRESENTATION_PROPERTIES, svgGeometryField, svgGeometryProperties, elementNamespaceOf, isHtmlElement, isSvgForeignObject } from "./dom.js";
export { contentLanguageOf, countSiblingElements, elementRanks, nodePositions, htmlAutoDirection, localizedCase } from "./dom.js";
export { bidiClass, strongTextDirection, type BidiClass } from "./bidi-class.js";
export { BIDI_BRACKET_PAIRS } from "./generated/bidi-ranges.js";
export { domTreeRootOf, elementsInDomTree, firstElementWithId, fragmentTarget, type FragmentTarget } from "./dom.js";
export { enclosingShadowRoot, shadowSlots, directlyAssignedSlot, directlyAssignedNodes } from "./shadow-slots.js";
export { fontObliqueAngle, lineHeightInPixels } from "./values.js";
export { automaticTextDecorationInset, evaluateCalc, isSpecifiedCalc, isSpecifiedLength, linearLengthPercentage, resolveLengthPercentage, serializeCssCalc, textDecorationInsets, usesTreeCounting, type CalcNode, type SpecifiedCalc, type SpecifiedLength, type TreeCountingFunction } from "./css-math.js";
export { inputButtonLabelOf, optionLabel, selectDisplayOption, selectOptionDisabled, selectOptionGroup, selectOptions } from "./dom.js";
export { inputTypeOf, textControlKind, textControlValueOf } from "./dom.js";

// ---- stage 2: Stylesheet ---------------------------------------------------
export type {
  StyleSheet,
  StyleImport,
  StyleRule,
  FontFaceRule,
  KeyframeBlock,
  KeyframeOffset,
  KeyframesRule,
  PropertyRegistration,
  PropertySyntaxComponent,
  Declaration,
  Selector,
  SelectorList,
  Specificity,
} from "./stylesheet.js";

// ---- stage 3: ComputedStyle (NO geometry — Requirement 3.3) ----------------
export { DEFAULT_MARKER_TEXT_STYLE, NATIVE_BUTTON_APPEARANCE, STANDARD_FONT_FAMILY,
  EFFECTIVE_ZOOM, ZOOMED_LENGTHS, containsPaint, effectiveZoom, styleWithZoom } from "./computed-style.js";
export type { ComputedStyle, NativeButtonAppearance } from "./computed-style.js";

// ---- stage 4: FragmentTree (single source of geometry truth) ---------------
export { pseudoElementNodeId } from "./fragment-tree.js";
export { TextRangeGeometry } from "./fragment-tree.js";
export type { FragmentTree, Fragment, LaidGlyph, ListMarker, ScrollOffset, TextDecorationMark, TextRangeBox, TextRun } from "./fragment-tree.js";

// ---- stage 5: DisplayList --------------------------------------------------
export type {
  DisplayList,
  ImageSampling,
  ImageTileCommand,
  ImageMaskCommand,
  GradientCommand,
  TilePattern,
  PaintCmd,
  BorderSide,
  Glyph,
  FontAxisValue,
  DecodedImage,
  ImageIntrinsicSize,
  ImageFrame,
  ImageAnimation,
  Matrix,
} from "./display-list.js";
export { registerImageViewportRasterizer, copyImageViewportRasterizer, rasterImageViewport } from "./display-list.js";
export { createGradientSampler } from "./gradient.js";
export { presentedImage } from "./image-frame.js";
export { diffCommands, matchRetainedLayers, mergeRects, paintCmdBounds, paintCmdEqual, replaceImageSources, unionRect } from "./display-diff.js";
export type { ListDiff } from "./display-diff.js";
export { splitCssAtTopLevel } from "./css-component-list.js";
export { firstCssUrl, readCssUrl, resolveCssUrls } from "./css-url.js";

export { videoRingLayout } from "./video-ring.js";
