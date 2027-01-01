/**
 * css-properties.data.ts — the declarative CSS property data table
 * (design.md §4.2, §8.5; Requirement 6.1, 14.2).
 *
 * This file is the *data* in "Platform-as-Data". Every Phase 1 CSS property is
 * one row of pure declarative metadata plus its `computeValue` algorithm. The
 * code generator (`emit/css-codegen.ts`) reads `CSS_PROPERTIES` and emits, with
 * NO hand-written per-property boilerplate (Requirements 6.2, 6.5):
 *   - the parser (one function per `syntax`),
 *   - the initial-value table (from each `initial`),
 *   - the inheritance table (from each `inherited`),
 *   - the ComputedStyle field types (from each `tsType`).
 *
 * Adding a CSS property = adding one row here + its `computeValue`. Nothing
 * else is hand-written (proven by `add-property.test.ts`, Requirement 6.5).
 *
 * Phase 1 subset (Requirement 14.2): color, display, width, height, margin,
 * background-color, font-size.
 */
import { isSpecifiedCalc, linearLengthPercentage, px, svgGeometryField, type Color, type Edges, type Px } from "@browser-engine/ir";
import type { FlexDirection, FloatValue, PositionValue } from "@browser-engine/ir";
import { defineProperty, type CssPropertyDef } from "./css-property-def.js";
import { color, edges, integer, keyword, length, lengthOr, number, string as stringValue, transform } from "./value-grammar.js";
import type { DecorationThickness, LengthOrAuto, LengthPercentagePairOrAuto, LengthSizing, TransformValue } from "./value-grammar.js";
import { LINE_WIDTH_KEYWORDS, TEXT_WRAP_MODES, TEXT_WRAP_STYLES, WHITE_SPACE_COLLAPSES } from "./value-runtime.js";

// ---- shared initial-value constants ---------------------------------------

const BLACK: Color = { r: 0, g: 0, b: 0, a: 1 };
const TRANSPARENT: Color = { r: 0, g: 0, b: 0, a: 0 };
const ZERO_EDGES: Edges<Px> = { top: px(0), right: px(0), bottom: px(0), left: px(0) };

/**
 * The display outer/inner keywords accepted by the parser. Beyond the typed
 * {@link DisplayValue} union, this includes the legacy/vendor display values
 * (`-webkit-box`, `inline-flex`, etc.) so they PARSE instead of being silently
 * dropped — the layout engine normalizes them to a supported branch in
 * {@link readDisplay}. The list is typed `string[]` (not `DisplayValue[]`)
 * precisely to admit those extra keywords.
 */
const DISPLAY_KEYWORDS: readonly string[] = [
  "block",
  "inline",
  "inline-block",
  "flex",
  "grid",
  "table",
  // CSS 2.1 §17 internal table displays: the UA stylesheet assigns these to
  // table structure tags; layout/paint consume them via the table branch.
  "table-row-group",
  "table-header-group",
  "table-footer-group",
  "table-row",
  "table-column-group",
  "table-column",
  "table-cell",
  "table-caption",
  "contents",
  "none",
  // Inline-level variants: parsed and normalized to their block-level counterpart's
  // layout internally (the inline *outer* role awaits a real inline formatting context).
  "inline-flex",
  "inline-grid",
  "inline-table",
  "list-item",
  // Legacy / vendor-prefixed flexbox values: every modern browser maps these to
  // standard flex, so we accept them at parse time and normalize to "flex".
  "-webkit-box",
  "-webkit-inline-box",
  "-ms-flexbox",
  "-ms-inline-flexbox",
  "-webkit-inline-flex",
  // CSS Ruby internal values: `ruby` is a real layout branch; the internal
  // roles (`ruby-base`/`ruby-text`/…-container) PARSE so the ruby partition
  // can read them off the computed `display`, and normalize to `inline`
  // for layout outside a ruby container (CSS Ruby §2.2 inlinification).
  "ruby",
  "ruby-base",
  "ruby-text",
  "ruby-base-container",
  "ruby-text-container",
];

// ---- the rows --------------------------------------------------------------

/** `color` — inherited; the foreground/text color (initial: black). */
const COLOR: CssPropertyDef<Color, Color> = defineProperty<Color, Color>({
  name: "color",
  inherited: true,
  initial: BLACK,
  syntax: color(),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "Color",
});

/**
 * `display` — not inherited; the box's display type (initial: inline). The value
 * is stored as a `string` (not the narrower {@link DisplayValue} union) so legacy
 * / vendor display keywords (`-webkit-box`, `inline-flex`, …) that PARSE here can
 * be carried into ComputedStyle and normalized to a real layout branch by the
 * layout engine's `readDisplay`. This matches how real browsers treat these
 * values: accepted at parse time, mapped to a standard display internally.
 */
const DISPLAY: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "display",
  inherited: false,
  initial: "inline",
  syntax: keyword(...DISPLAY_KEYWORDS),
  computeValue: (specified) => specified,
  animationType: "discrete",
  tsType: "string",
});

const WIDTH = sizing("width", "auto");
const HEIGHT = sizing("height", "auto");

/** `margin` — not inherited; a 1-to-4 `<length>` quad (initial: 0 all edges). */
const MARGIN: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "margin",
  inherited: false,
  initial: ZERO_EDGES,
  syntax: edges(["auto"]),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "Edges<Px>",
});

/** `background-color` — not inherited; a `<color>` (initial: transparent). */
const BACKGROUND_COLOR: CssPropertyDef<Color, Color> = defineProperty<Color, Color>({
  name: "background-color",
  inherited: false,
  initial: TRANSPARENT,
  syntax: color(),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "Color",
  // field defaults to "backgroundColor" via toCamelCase.
});

export const FONT_SIZE_KEYWORDS = ["xx-small", "x-small", "small", "medium", "large", "x-large", "xx-large", "xxx-large"] as const;

const FONT_SIZE: CssPropertyDef<Px, Px> = defineProperty<Px, Px>({
  name: "font-size",
  inherited: true,
  initial: px(16),
  syntax: lengthOr(...FONT_SIZE_KEYWORDS, "smaller", "larger"),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "Px",
});

// ---------------------------------------------------------------------------
// Layout properties (platform-as-data-layout spec, Requirement 1.1). Each is a
// single declarative row reusing an existing or new grammar shape — no new
// per-property parsing/initial/inheritance/field code (the whole point).
// ---------------------------------------------------------------------------

/** `position` — not inherited; the positioning scheme (initial: static). */
const POSITION: CssPropertyDef<PositionValue, PositionValue> = defineProperty<
  PositionValue,
  PositionValue
>({
  name: "position",
  inherited: false,
  initial: "static",
  syntax: keyword("static", "relative", "absolute", "fixed", "sticky"),
  computeValue: (specified) => specified,
  animationType: "discrete",
  tsType: "PositionValue",
});

/** `float` — not inherited; the float scheme (initial: none). */
const FLOAT: CssPropertyDef<FloatValue, FloatValue> = defineProperty<FloatValue, FloatValue>({
  name: "float",
  inherited: false,
  initial: "none",
  syntax: keyword("none", "left", "right"),
  computeValue: (specified) => specified,
  animationType: "discrete",
  tsType: "FloatValue",
});

/** `overlay` — not inherited; top-layer participation (initial: none). */
const OVERLAY: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "overlay",
  inherited: false,
  initial: "none",
  syntax: keyword("none", "auto"),
  computeValue: (specified) => specified,
  animationType: "discrete",
  tsType: "string",
});

/** `top` — not inherited; a `<length>` or `auto` inset (initial: auto). */
const TOP: CssPropertyDef<LengthOrAuto, LengthOrAuto> = defineProperty<LengthOrAuto, LengthOrAuto>({
  name: "top",
  inherited: false,
  initial: "auto",
  syntax: lengthOr("auto"),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "LengthOrAuto",
});

/** `right` — not inherited; a `<length>` or `auto` inset (initial: auto). */
const RIGHT: CssPropertyDef<LengthOrAuto, LengthOrAuto> = defineProperty<LengthOrAuto, LengthOrAuto>({
  name: "right",
  inherited: false,
  initial: "auto",
  syntax: lengthOr("auto"),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "LengthOrAuto",
});

/** `bottom` — not inherited; a `<length>` or `auto` inset (initial: auto). */
const BOTTOM: CssPropertyDef<LengthOrAuto, LengthOrAuto> = defineProperty<LengthOrAuto, LengthOrAuto>({
  name: "bottom",
  inherited: false,
  initial: "auto",
  syntax: lengthOr("auto"),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "LengthOrAuto",
});

/** `left` — not inherited; a `<length>` or `auto` inset (initial: auto). */
const LEFT: CssPropertyDef<LengthOrAuto, LengthOrAuto> = defineProperty<LengthOrAuto, LengthOrAuto>({
  name: "left",
  inherited: false,
  initial: "auto",
  syntax: lengthOr("auto"),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "LengthOrAuto",
});

/** `flex-direction` — not inherited; the flex main axis (initial: row). */
const FLEX_DIRECTION: CssPropertyDef<FlexDirection, FlexDirection> = defineProperty<
  FlexDirection,
  FlexDirection
>({
  name: "flex-direction",
  inherited: false,
  initial: "row",
  syntax: keyword("row", "row-reverse", "column", "column-reverse"),
  computeValue: (specified) => specified,
  animationType: "discrete",
  tsType: "FlexDirection",
  // field defaults to "flexDirection" via toCamelCase.
});

/**
 * `grid-template-columns` — not inherited; a free-form track-list string
 * (initial: "0", which the layout engine reads as a single column). Values
 * like "1fr 2fr", "100px 1fr", "repeat(3, 1fr)", "minmax(100px, 1fr)" are
 * parsed by the layout engine's `parseTrackList` into per-track sizing
 * descriptors. A bare integer (backward compat) is treated as that many
 * equal `1fr` tracks.
 */
const GRID_TEMPLATE_COLUMNS: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "grid-template-columns",
  inherited: false,
  initial: "0",
  syntax: stringValue(),
  computeValue: (specified) => specified,
  animationType: "discrete",
  tsType: "string",
  // field defaults to "gridTemplateColumns" via toCamelCase.
});

// ---------------------------------------------------------------------------
// Compositing properties (platform-as-data-layout spec, Requirement 1.2).
// ---------------------------------------------------------------------------

/** `opacity` — not inherited; a `<number>` clamped to 0..1 (initial: 1). */
const OPACITY: CssPropertyDef<number, number> = defineProperty<number, number>({
  name: "opacity",
  inherited: false,
  initial: 1,
  syntax: number({ min: 0, max: 1 }),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "number",
});

/** `transform` — not inherited; `none` or a `matrix(...)` (initial: none). */
const TRANSFORM: CssPropertyDef<TransformValue, TransformValue> = defineProperty<
  TransformValue,
  TransformValue
>({
  name: "transform",
  inherited: false,
  initial: "none",
  syntax: transform(),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "TransformValue",
});

/**
 * `z-index` — not inherited; `auto | <integer>` (initial: auto). Paint and
 * layout treat a non-integer as the `auto` stacking level.
 */
const Z_INDEX: CssPropertyDef<number | "auto", number | "auto"> = defineProperty<
  number | "auto",
  number | "auto"
>({
  name: "z-index",
  inherited: false,
  initial: "auto",
  syntax: integer({ keywords: ["auto"] }),
  computeValue: (specified) => specified,
  animationType: "by-computed-value",
  tsType: "number | \"auto\"",
  // field defaults to "zIndex" via toCamelCase.
});

// ===========================================================================
// Breadth expansion (compat / CSS-coverage battle). Each property below is a
// single declarative row reusing an EXISTING grammar shape — zero new parser,
// initial, inheritance, or field code. This is Platform-as-Data closing the
// coverage gap one row at a time: CSS-property count and real pass count both
// rise while the hand-written surface barely moves.
// ===========================================================================

// ---- box model: padding + per-edge margin/padding longhands ---------------

/** `padding` — not inherited; a 1-to-4 `<length>` quad (initial: 0). */
const PADDING: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "padding",
  inherited: false,
  initial: ZERO_EDGES,
  syntax: edges(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Edges<Px>",
});

/** Build a per-edge `<length>` longhand row (margin-top, padding-left, …). */
function edgeLength(name: string): CssPropertyDef<Px, Px> {
  return defineProperty<Px, Px>({
    name,
    inherited: false,
    initial: px(0),
    syntax: length(name.startsWith("padding-")),
    computeValue: (s) => s,
    animationType: "by-computed-value",
    tsType: "Px",
  });
}

/** Margin longhands accept `auto` so the shorthand can expand and one side can override it. */
function marginEdge(name: string): CssPropertyDef<LengthOrAuto, LengthOrAuto> {
  return defineProperty<LengthOrAuto, LengthOrAuto>({
    name,
    inherited: false,
    initial: px(0),
    syntax: lengthOr("auto"),
    computeValue: (s) => s,
    animationType: "by-computed-value",
    tsType: "LengthOrAuto",
  });
}

const MARGIN_TOP = marginEdge("margin-top");
const MARGIN_RIGHT = marginEdge("margin-right");
const MARGIN_BOTTOM = marginEdge("margin-bottom");
const MARGIN_LEFT = marginEdge("margin-left");
const PADDING_TOP = edgeLength("padding-top");
const PADDING_RIGHT = edgeLength("padding-right");
const PADDING_BOTTOM = edgeLength("padding-bottom");
const PADDING_LEFT = edgeLength("padding-left");

/** Build a `<length>`-or-`auto`/`none` sizing row (min/max width/height). */
function sizing(name: string, keywordValue: "auto" | "none"): CssPropertyDef<LengthSizing, LengthSizing> {
  const boxSize = /^(?:(?:min|max)-)?(?:width|height|inline-size|block-size)$/.test(name);
  return defineProperty<LengthSizing, LengthSizing>({
    name,
    inherited: false,
    initial: keywordValue,
    syntax: boxSize
      ? { ...lengthOr(keywordValue, "min-content", "max-content", "fit-content", "stretch", "-webkit-fill-available"), nonnegative: true }
      : lengthOr(keywordValue),
    computeValue: (s) => typeof s === "number" && boxSize ? px(Math.max(0, s)) : s,
    animationType: "by-computed-value",
    tsType: "LengthSizing",
  });
}

const MIN_WIDTH = sizing("min-width", "auto");
const MIN_HEIGHT = sizing("min-height", "auto");
const MAX_WIDTH = sizing("max-width", "none");
const MAX_HEIGHT = sizing("max-height", "none");

// ---- borders --------------------------------------------------------------

/** `border-width` — not inherited; a 1-to-4 `<length>` quad (initial: 0). */
const BORDER_WIDTH: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "border-width",
  inherited: false,
  initial: ZERO_EDGES,
  syntax: edges(["thin", "medium", "thick"]),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Edges<Px>",
});

/** `border-color` — not inherited; a `<color>` (initial: black, currentcolor-ish). */
const BORDER_COLOR: CssPropertyDef<Color, Color> = defineProperty<Color, Color>({
  name: "border-color",
  inherited: false,
  initial: BLACK,
  initialUsesCurrentColor: true,
  syntax: color(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Color",
});

/** The CSS line-style keywords shared by border-style / outline-style. */
const LINE_STYLE_KEYWORDS = [
  "none", "hidden", "dotted", "dashed", "solid", "double", "groove", "ridge", "inset", "outset",
] as const;

/** `border-style` — not inherited; a line-style keyword (initial: none). */
const BORDER_STYLE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "border-style",
  inherited: false,
  initial: "none",
  syntax: keyword(...LINE_STYLE_KEYWORDS),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `border-radius` — not inherited; a `<length>` (initial: 0). */
const BORDER_RADIUS: CssPropertyDef<Px, Px> = defineProperty<Px, Px>({
  name: "border-radius",
  inherited: false,
  initial: px(0),
  syntax: length(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Px",
});

// ---- backgrounds + visual -------------------------------------------------

/** `background-image` — not inherited; a free-form value (initial: none). */
const BACKGROUND_IMAGE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "background-image",
  inherited: false,
  initial: "none",
  syntax: stringValue(),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const BACKGROUND_REPEAT: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "background-repeat",
  inherited: false,
  initial: "repeat",
  syntax: { kind: "background-repeat" },
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `background-position` — not inherited; a free-form value (initial: 0% 0%). */
const BACKGROUND_POSITION: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "background-position",
  inherited: false,
  initial: "0% 0%",
  syntax: stringValue(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "string",
});

/** `box-sizing` — not inherited; a keyword (initial: content-box). */
const BOX_SIZING: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "box-sizing",
  inherited: false,
  initial: "content-box",
  syntax: keyword("content-box", "border-box"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `visibility` — inherited; a keyword (initial: visible). */
const VISIBILITY: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "visibility",
  inherited: true,
  initial: "visible",
  syntax: keyword("visible", "hidden", "collapse"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `overflow` — not inherited; a keyword (initial: visible). */
const OVERFLOW: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "overflow",
  inherited: false,
  initial: "visible",
  syntax: keyword("visible", "hidden", "clip", "scroll", "auto"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const OVERFLOW_CLIP_MARGIN = defineProperty<{ box: string; offset: Px }, { box: string; offset: Px }>({
  name: "overflow-clip-margin",
  inherited: false,
  initial: { box: "padding-box", offset: px(0) },
  syntax: { kind: "overflow-clip-margin" },
  computeValue: (value) => value,
  animationType: "discrete",
  tsType: "{ box: string; offset: Px }",
});

/** `cursor` — inherited; a keyword subset (initial: auto). */
const CURSOR: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "cursor",
  inherited: true,
  initial: "auto",
  syntax: keyword("auto", "default", "pointer", "text", "move", "not-allowed", "grab", "grabbing", "wait", "help", "crosshair"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

// ---- typography (mostly inherited) ----------------------------------------

/** `font-family` — inherited; a free-form family list (initial: sans-serif). */
const FONT_FAMILY: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "font-family",
  inherited: true,
  initial: "sans-serif",
  syntax: stringValue(),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const FONT_WEIGHT: CssPropertyDef<number | "normal" | "bold", number> = defineProperty<number | "normal" | "bold", number>({
  name: "font-weight",
  inherited: true,
  initial: 400,
  syntax: integer({ min: 1, max: 1000, keywords: ["normal", "bold"] }),
  computeValue: (s) => s === "normal" ? 400 : s === "bold" ? 700 : s,
  animationType: "by-computed-value",
  tsType: "number",
});

/** `font-style` — inherited; a keyword (initial: normal). */
const FONT_STYLE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "font-style",
  inherited: true,
  initial: "normal",
  syntax: { kind: "font-style" },
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const LINE_HEIGHT: CssPropertyDef<string | Px, string> = defineProperty<string | Px, string>({
  name: "line-height",
  inherited: true,
  initial: "normal",
  syntax: { kind: "line-height" },
  computeValue: (s) => typeof s === "number" ? `${s}px` : s,
  animationType: "discrete",
  tsType: "string",
});

/** `text-align` — inherited; a keyword (initial: start). */
const TEXT_ALIGN: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "text-align",
  inherited: true,
  initial: "start",
  syntax: keyword("start", "end", "left", "right", "center", "justify"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `text-decoration-line` — not inherited; a keyword (initial: none). */
const TEXT_DECORATION_LINE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "text-decoration-line",
  inherited: false,
  initial: "none",
  syntax: { kind: "keyword-set", keywords: ["none", "underline", "overline", "line-through", "blink", "spelling-error", "grammar-error"],
    exclusive: ["none", "spelling-error", "grammar-error"] },
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `text-transform` — inherited; a keyword (initial: none). */
const TEXT_TRANSFORM: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "text-transform",
  inherited: true,
  initial: "none",
  syntax: keyword("none", "capitalize", "uppercase", "lowercase"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const WHITE_SPACE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "white-space",
  inherited: true,
  initial: "normal",
  syntax: { kind: "white-space" },
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const WHITE_SPACE_COLLAPSE = defineProperty<string, string>({
  name: "white-space-collapse",
  inherited: true,
  initial: "collapse",
  syntax: keyword(...WHITE_SPACE_COLLAPSES),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const WHITE_SPACE_TRIM = defineProperty<string, string>({
  name: "white-space-trim",
  inherited: false,
  initial: "none",
  syntax: { kind: "white-space-trim" },
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `letter-spacing` — inherited; a `<length>` (initial: 0 normal). */
const LETTER_SPACING: CssPropertyDef<Px, Px> = defineProperty<Px, Px>({
  name: "letter-spacing",
  inherited: true,
  initial: px(0),
  syntax: length(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Px",
});

// ---- flexbox + grid item/container longhands ------------------------------

/** `flex-wrap` — not inherited; a keyword (initial: nowrap). */
const FLEX_WRAP: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "flex-wrap",
  inherited: false,
  initial: "nowrap",
  syntax: keyword("nowrap", "wrap", "wrap-reverse", "balance"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const JUSTIFY_CONTENT: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "justify-content",
  inherited: false,
  initial: "normal",
  syntax: keyword("normal", "stretch", "flex-start", "flex-end", "center", "space-between", "space-around", "space-evenly", "start", "end"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `align-items` — not inherited; a keyword (initial: stretch). */
const ALIGN_ITEMS: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "align-items",
  inherited: false,
  initial: "stretch",
  syntax: keyword("stretch", "flex-start", "flex-end", "center", "baseline", "first baseline", "last baseline", "start", "end"),
  computeValue: (s) => s === "first baseline" ? "baseline" : s,
  animationType: "discrete",
  tsType: "string",
});

const ALIGN_CONTENT: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "align-content",
  inherited: false,
  initial: "normal",
  syntax: keyword("normal", "stretch", "flex-start", "flex-end", "center", "space-between", "space-around", "space-evenly", "start", "end"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `align-self` — not inherited; a keyword (initial: auto). */
const ALIGN_SELF: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "align-self",
  inherited: false,
  initial: "auto",
  syntax: keyword("auto", "normal", "stretch", "flex-start", "flex-end", "center", "baseline", "first baseline", "last baseline", "start", "end"),
  computeValue: (s) => s === "first baseline" ? "baseline" : s,
  animationType: "discrete",
  tsType: "string",
});

/** `flex-grow` — not inherited; a `<number>` ≥ 0 (initial: 0). */
const FLEX_GROW: CssPropertyDef<number, number> = defineProperty<number, number>({
  name: "flex-grow",
  inherited: false,
  initial: 0,
  syntax: number({ min: 0 }),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "number",
});

/** `flex-shrink` — not inherited; a `<number>` ≥ 0 (initial: 1). */
const FLEX_SHRINK: CssPropertyDef<number, number> = defineProperty<number, number>({
  name: "flex-shrink",
  inherited: false,
  initial: 1,
  syntax: number({ min: 0 }),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "number",
});

/** `flex-basis` — not inherited; a `<length-percentage>`, `auto`, or a content keyword. */
const FLEX_BASIS: CssPropertyDef<LengthOrAuto, LengthOrAuto> = defineProperty<LengthOrAuto, LengthOrAuto>({
  name: "flex-basis",
  inherited: false,
  initial: "auto",
  syntax: { ...lengthOr("auto", "content", "min-content", "max-content", "fit-content", "stretch"), nonnegative: true },
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "LengthOrAuto",
});

/** `order` — not inherited; an `<integer>` (initial: 0). */
const ORDER: CssPropertyDef<number, number> = defineProperty<number, number>({
  name: "order",
  inherited: false,
  initial: 0,
  syntax: integer(),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "number",
});

/**
 * `grid-template-rows` — not inherited; a free-form track-list string
 * (initial: "0", which the layout engine reads as a single row). Values
 * like "1fr 2fr", "100px 1fr", "repeat(3, 1fr)", "minmax(100px, 1fr)" are
 * parsed by the layout engine's `parseTrackList` into per-track sizing
 * descriptors. A bare integer (backward compat) is treated as that many
 * equal `1fr` rows.
 */
const GRID_TEMPLATE_ROWS: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "grid-template-rows",
  inherited: false,
  initial: "0",
  syntax: stringValue(),
  computeValue: (specified) => specified,
  animationType: "discrete",
  tsType: "string",
  // field defaults to "gridTemplateRows" via toCamelCase.
});

/** `gap` — not inherited; a `<length>` (initial: 0). */
const GAP: CssPropertyDef<Px, Px> = defineProperty<Px, Px>({
  name: "gap",
  inherited: false,
  initial: px(0),
  syntax: length(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Px",
});

// ===========================================================================
// Breadth expansion — batch 2. Same discipline: every row reuses an EXISTING
// grammar shape and an existing tsType, so there is zero new parser / initial /
// inheritance / field / whitelist code. Coverage keeps climbing one row at a
// time while the hand-written surface stays flat (mechanism-density rises).
// ===========================================================================

// ---- per-edge border-width longhands (reuse the length shape) -------------

function lineWidth(name: string, initial = px(0)): CssPropertyDef<Px | keyof typeof LINE_WIDTH_KEYWORDS, Px> {
  return defineProperty<Px | keyof typeof LINE_WIDTH_KEYWORDS, Px>({
    name,
    inherited: false,
    initial,
    syntax: { kind: "line-width" },
    computeValue: (width) => typeof width === "string" ? LINE_WIDTH_KEYWORDS[width] :
      px(width > 0 ? Math.max(1, Math.floor(width)) : 0),
    animationType: "by-computed-value",
    tsType: "Px",
  });
}

const BORDER_TOP_WIDTH = lineWidth("border-top-width");
const BORDER_RIGHT_WIDTH = lineWidth("border-right-width");
const BORDER_BOTTOM_WIDTH = lineWidth("border-bottom-width");
const BORDER_LEFT_WIDTH = lineWidth("border-left-width");

// ---- outline (a border-like ring; reuses border grammar shapes) -----------

const OUTLINE_WIDTH = lineWidth("outline-width", LINE_WIDTH_KEYWORDS.medium);

/** `outline-style` — not inherited; a line-style keyword (initial: none). */
const OUTLINE_STYLE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "outline-style",
  inherited: false,
  initial: "none",
  syntax: keyword("auto", ...LINE_STYLE_KEYWORDS.filter((style) => style !== "hidden")),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `outline-color` — not inherited; a `<color>` (initial: black). */
const OUTLINE_COLOR: CssPropertyDef<Color, Color> = defineProperty<Color, Color>({
  name: "outline-color",
  inherited: false,
  initial: BLACK,
  initialUsesCurrentColor: true,
  syntax: color(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Color",
});

/** `outline-offset` — not inherited; a `<length>` (initial: 0). */
const OUTLINE_OFFSET: CssPropertyDef<Px, Px> = defineProperty<Px, Px>({
  name: "outline-offset",
  inherited: false,
  initial: px(0),
  syntax: { kind: "length", allowPercentage: false },
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Px",
});

// ---- list styling ----------------------------------------------------------

/** `list-style-type` — inherited; a marker keyword (initial: disc). */
const LIST_STYLE_TYPE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "list-style-type",
  inherited: true,
  initial: "disc",
  syntax: { kind: "list-style-type" },
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `list-style-position` — inherited; a keyword (initial: outside). */
const LIST_STYLE_POSITION: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "list-style-position",
  inherited: true,
  initial: "outside",
  syntax: keyword("inside", "outside"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

// ---- inline / text flow ----------------------------------------------------

/** `vertical-align` — not inherited; a keyword subset (initial: baseline). */
const VERTICAL_ALIGN: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "vertical-align",
  inherited: false,
  initial: "baseline",
  syntax: keyword("baseline", "sub", "super", "text-top", "text-bottom", "middle", "top", "bottom"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `text-indent` — inherited; a `<length>` (initial: 0). */
const TEXT_INDENT: CssPropertyDef<Px, Px> = defineProperty<Px, Px>({
  name: "text-indent",
  inherited: true,
  initial: px(0),
  syntax: length(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Px",
});

/** `word-spacing` — inherited; a `<length>` (initial: 0 normal). */
const WORD_SPACING: CssPropertyDef<Px, Px> = defineProperty<Px, Px>({
  name: "word-spacing",
  inherited: true,
  initial: px(0),
  syntax: length(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Px",
});

/** `word-break` — inherited; a keyword (initial: normal). */
const WORD_BREAK: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "word-break",
  inherited: true,
  initial: "normal",
  syntax: keyword("normal", "break-all", "keep-all", "break-word"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `overflow-wrap` — inherited; a keyword (initial: normal). */
const OVERFLOW_WRAP: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "overflow-wrap",
  inherited: true,
  initial: "normal",
  syntax: keyword("normal", "break-word", "anywhere"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `text-overflow` — not inherited; a keyword (initial: clip). */
const TEXT_OVERFLOW: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "text-overflow",
  inherited: false,
  initial: "clip",
  syntax: keyword("clip", "ellipsis"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `direction` — inherited; the base writing direction (initial: ltr). */
const DIRECTION: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "direction",
  inherited: true,
  initial: "ltr",
  syntax: keyword("ltr", "rtl"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `clear` — not inherited; the float-clearing scheme (initial: none). */
const CLEAR: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "clear",
  inherited: false,
  initial: "none",
  syntax: keyword("none", "left", "right", "both", "inline-start", "inline-end"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `content` — not inherited; a free-form generated-content value (initial: normal). */
const CONTENT: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "content",
  inherited: false,
  initial: "normal",
  syntax: stringValue(),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `text-decoration-style` — not inherited; a keyword (initial: solid). */
const TEXT_DECORATION_STYLE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "text-decoration-style",
  inherited: false,
  initial: "solid",
  syntax: keyword("solid", "double", "dotted", "dashed", "wavy"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `text-decoration-color` — not inherited; a `<color>` (initial: black). */
const TEXT_DECORATION_COLOR: CssPropertyDef<Color, Color> = defineProperty<Color, Color>({
  name: "text-decoration-color",
  inherited: false,
  initial: BLACK,
  initialUsesCurrentColor: true,
  syntax: color(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Color",
});

/** `font-variant` — the five-longhand SHORTHAND (RFC 0006): the cascade's
 * shorthand table routes its tokens to `font-variant-{caps,ligatures,numeric,
 * east-asian,position,alternates}`; this row's free-form syntax exists so the
 * full shorthand grammar survives parse-time validation. */
const FONT_VARIANT: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "font-variant",
  inherited: true,
  initial: "normal",
  syntax: stringValue(),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

// ---- interaction / UI ------------------------------------------------------

/** `pointer-events` — inherited; a keyword (initial: auto). */
const POINTER_EVENTS: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "pointer-events",
  inherited: true,
  initial: "auto",
  syntax: keyword("auto", "none", "all"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `user-select` — not inherited; a keyword (initial: auto). */
const USER_SELECT: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "user-select",
  inherited: false,
  initial: "auto",
  syntax: keyword("auto", "text", "none", "all", "contain"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `resize` — not inherited; a keyword (initial: none). */
const RESIZE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "resize",
  inherited: false,
  initial: "none",
  syntax: keyword("none", "both", "horizontal", "vertical"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `object-fit` — not inherited; a replaced-content fit keyword (initial: fill). */
const OBJECT_FIT: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "object-fit",
  inherited: false,
  initial: "fill",
  syntax: keyword("fill", "contain", "cover", "none", "scale-down"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const LINE_CLAMP: CssPropertyDef<number, number> = defineProperty<number, number>({
  name: "line-clamp",
  inherited: false,
  initial: 0,
  syntax: integer({ min: 0 }),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "number",
});

// ---- backgrounds (more longhands) -----------------------------------------

/** `background-attachment` — not inherited; a keyword (initial: scroll). */
const BACKGROUND_ATTACHMENT: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "background-attachment",
  inherited: false,
  initial: "scroll",
  syntax: keyword("scroll", "fixed", "local"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `background-clip` — not inherited; a box keyword (initial: border-box). */
const BACKGROUND_CLIP: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "background-clip",
  inherited: false,
  initial: "border-box",
  syntax: keyword("border-box", "padding-box", "content-box", "text"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `background-origin` — not inherited; a box keyword (initial: padding-box). */
const BACKGROUND_ORIGIN: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "background-origin",
  inherited: false,
  initial: "padding-box",
  syntax: keyword("border-box", "padding-box", "content-box"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `background-size` — not inherited; a free-form size value (initial: auto). */
const BACKGROUND_SIZE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "background-size",
  inherited: false,
  initial: "auto",
  syntax: stringValue(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "string",
});

// ---- tables ----------------------------------------------------------------

/** `border-collapse` — inherited; a keyword (initial: separate). */
const BORDER_COLLAPSE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "border-collapse",
  inherited: true,
  initial: "separate",
  syntax: keyword("separate", "collapse"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const BORDER_SPACING = defineProperty<{ horizontal: Px; vertical: Px }, string>({
  name: "border-spacing",
  inherited: true,
  initial: "0px",
  syntax: { kind: "nonnegative-length-pair" },
  computeValue: ({ horizontal, vertical }) => {
    const h = Math.max(0, horizontal);
    const v = Math.max(0, vertical);
    return h === v ? `${h}px` : `${h}px ${v}px`;
  },
  animationType: "by-computed-value",
  tsType: "string",
});

/** `table-layout` — not inherited; a keyword (initial: auto). */
const TABLE_LAYOUT: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "table-layout",
  inherited: false,
  initial: "auto",
  syntax: keyword("auto", "fixed"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `caption-side` — inherited; a keyword (initial: top). */
const CAPTION_SIDE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "caption-side",
  inherited: true,
  initial: "top",
  syntax: keyword("top", "bottom"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `empty-cells` — inherited; a keyword (initial: show). */
const EMPTY_CELLS: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "empty-cells",
  inherited: true,
  initial: "show",
  syntax: keyword("show", "hide"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

// ---- grid / multi-col gaps + misc -----------------------------------------

/** `column-gap` — not inherited; a `<length>` (initial: 0 normal). */
const COLUMN_GAP: CssPropertyDef<Px | "normal", Px | "normal"> = defineProperty<Px | "normal", Px | "normal">({
  name: "column-gap",
  inherited: false,
  initial: "normal",
  syntax: { ...lengthOr("normal"), nonnegative: true },
  computeValue: (s) => typeof s === "number" ? px(Math.max(0, s)) : s,
  animationType: "by-computed-value",
  tsType: 'Px | "normal"',
});

/** `row-gap` — not inherited; a `<length>` (initial: 0 normal). */
const ROW_GAP: CssPropertyDef<Px | "normal", Px | "normal"> = defineProperty<Px | "normal", Px | "normal">({
  name: "row-gap",
  inherited: false,
  initial: "normal",
  syntax: { ...lengthOr("normal"), nonnegative: true },
  computeValue: (s) => typeof s === "number" ? px(Math.max(0, s)) : s,
  animationType: "by-computed-value",
  tsType: 'Px | "normal"',
});

/** `tab-size` — inherited; an `<integer>` ≥ 0 (initial: 8). */
const TAB_SIZE: CssPropertyDef<number, number> = defineProperty<number, number>({
  name: "tab-size",
  inherited: true,
  initial: 8,
  syntax: integer({ min: 0 }),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "number",
});

// ===========================================================================
// Breadth expansion — batch 3 (push to the ceiling). Per-corner radii, per-edge
// border colors/styles, transitions/animations descriptors, transforms helpers,
// effects (filter/shadow), positioning/sizing extras, writing modes, and more
// — all reusing EXISTING grammar shapes and tsTypes. Zero emitter/whitelist
// change: each is one more data row.
// ===========================================================================

// ---- per-corner border radii (length) -------------------------------------

const BORDER_TOP_LEFT_RADIUS = edgeLength("border-top-left-radius");
const BORDER_TOP_RIGHT_RADIUS = edgeLength("border-top-right-radius");
const BORDER_BOTTOM_RIGHT_RADIUS = edgeLength("border-bottom-right-radius");
const BORDER_BOTTOM_LEFT_RADIUS = edgeLength("border-bottom-left-radius");

// ---- per-edge border colors (color) ---------------------------------------

/** Build a per-edge `<color>` longhand row (border-top-color, …). */
function edgeColor(name: string): CssPropertyDef<Color, Color> {
  return defineProperty<Color, Color>({
    name,
    inherited: false,
    initial: BLACK,
    initialUsesCurrentColor: true,
    syntax: color(),
    computeValue: (s) => s,
    animationType: "by-computed-value",
    tsType: "Color",
  });
}

const BORDER_TOP_COLOR = edgeColor("border-top-color");
const BORDER_RIGHT_COLOR = edgeColor("border-right-color");
const BORDER_BOTTOM_COLOR = edgeColor("border-bottom-color");
const BORDER_LEFT_COLOR = edgeColor("border-left-color");

// ---- per-edge border styles (line-style keyword) --------------------------

/** Build a per-edge line-style longhand row (border-top-style, …). */
function edgeLineStyle(name: string): CssPropertyDef<string, string> {
  return defineProperty<string, string>({
    name,
    inherited: false,
    initial: "none",
    syntax: keyword(...LINE_STYLE_KEYWORDS),
    computeValue: (s) => s,
    animationType: "discrete",
    tsType: "string",
  });
}

const BORDER_TOP_STYLE = edgeLineStyle("border-top-style");
const BORDER_RIGHT_STYLE = edgeLineStyle("border-right-style");
const BORDER_BOTTOM_STYLE = edgeLineStyle("border-bottom-style");
const BORDER_LEFT_STYLE = edgeLineStyle("border-left-style");

// ---- effects: filter / shadows / clipping (free-form string) --------------

/** Build a free-form string-valued row with the given initial. */
function stringProp(name: string, initial: string, inherited = false): CssPropertyDef<string, string> {
  return defineProperty<string, string>({
    name,
    inherited,
    initial,
    syntax: stringValue(),
    computeValue: (s) => s,
    animationType: "discrete",
    tsType: "string",
  });
}

const FILTER: CssPropertyDef<string, string> = { ...stringProp("filter", "none"), animationType: "by-computed-value" };
const BACKDROP_FILTER = stringProp("backdrop-filter", "none");
const BOX_SHADOW = stringProp("box-shadow", "none");
const TEXT_SHADOW = stringProp("text-shadow", "none", true);
const CLIP_PATH = stringProp("clip-path", "none");
const MASK = stringProp("mask", "none");
const MASK_IMAGE = stringProp("mask-image", "none");
const MASK_POSITION = stringProp("mask-position", "0% 0%");
const MASK_SIZE = stringProp("mask-size", "auto");
const MASK_REPEAT = stringProp("mask-repeat", "repeat");
const MASK_ORIGIN = stringProp("mask-origin", "border-box");
const MASK_CLIP = stringProp("mask-clip", "border-box");
const MIX_BLEND_MODE = stringProp("mix-blend-mode", "normal");
const BACKGROUND_BLEND_MODE = stringProp("background-blend-mode", "normal");
const WILL_CHANGE = stringProp("will-change", "auto");
const TRANSFORM_ORIGIN = stringProp("transform-origin", "50% 50%");
const PERSPECTIVE_ORIGIN = stringProp("perspective-origin", "50% 50%");

// ---- transitions + animations (descriptor longhands) ----------------------

const TRANSITION_PROPERTY: CssPropertyDef<string, string> = { ...stringProp("transition-property", "all"), animationType: "none" };
const TRANSITION_TIMING_FUNCTION: CssPropertyDef<string, string> = { ...stringProp("transition-timing-function", "ease"), animationType: "none" };
const TRANSITION_BEHAVIOR: CssPropertyDef<string, string> = { ...stringProp("transition-behavior", "normal"), animationType: "none" };
const ANIMATION_NAME: CssPropertyDef<string, string> = {
  ...stringProp("animation-name", "none"), syntax: { kind: "animation-name-list" }, animationType: "none",
};
const ANIMATION_TIMING_FUNCTION: CssPropertyDef<string, string> = { ...stringProp("animation-timing-function", "ease"), animationType: "none" };
const ANIMATION_DIRECTION: CssPropertyDef<string, string> = {
  ...stringProp("animation-direction", "normal"), syntax: { kind: "keyword-list", keywords: ["normal", "reverse", "alternate", "alternate-reverse"] }, animationType: "none",
};
const ANIMATION_FILL_MODE: CssPropertyDef<string, string> = {
  ...stringProp("animation-fill-mode", "none"), syntax: { kind: "keyword-list", keywords: ["none", "forwards", "backwards", "both"] }, animationType: "none",
};
const ANIMATION_PLAY_STATE: CssPropertyDef<string, string> = {
  ...stringProp("animation-play-state", "running"), syntax: { kind: "keyword-list", keywords: ["running", "paused"] }, animationType: "none",
};
const ANIMATION_COMPOSITION: CssPropertyDef<string, string> = {
  ...stringProp("animation-composition", "replace"), syntax: { kind: "keyword-list", keywords: ["replace", "add", "accumulate"] }, animationType: "none",
};

const TRANSITION_DURATION: CssPropertyDef<string, string> = {
  ...stringProp("transition-duration", "0s"), syntax: { kind: "time-list", allowNegative: false }, animationType: "none",
};
const TRANSITION_DELAY: CssPropertyDef<string, string> = {
  ...stringProp("transition-delay", "0s"), syntax: { kind: "time-list", allowNegative: true }, animationType: "none",
};

const ANIMATION_DURATION: CssPropertyDef<string, string> = {
  ...stringProp("animation-duration", "auto"), syntax: { kind: "time-list", allowNegative: false, allowAuto: true }, animationType: "none",
};
const ANIMATION_DELAY: CssPropertyDef<string, string> = {
  ...stringProp("animation-delay", "0s"), syntax: { kind: "time-list", allowNegative: true }, animationType: "none",
};
const ANIMATION_ITERATION_COUNT: CssPropertyDef<string, string> = {
  ...stringProp("animation-iteration-count", "1"), syntax: { kind: "animation-iteration-list" }, animationType: "none",
};
const ANIMATION_TIMELINE: CssPropertyDef<string, string> = {
  ...stringProp("animation-timeline", "auto"), syntax: { kind: "animation-timeline-list" }, animationType: "none",
};
const ANIMATION_RANGE_START: CssPropertyDef<string, string> = {
  ...stringProp("animation-range-start", "normal"), syntax: { kind: "animation-range-list" }, animationType: "none",
};
const ANIMATION_RANGE_END: CssPropertyDef<string, string> = {
  ...stringProp("animation-range-end", "normal"), syntax: { kind: "animation-range-list", end: true }, animationType: "none",
};
const SCROLL_TIMELINE_NAME: CssPropertyDef<string, string> = {
  ...stringProp("scroll-timeline-name", "none"), syntax: { kind: "timeline-name-list" }, animationType: "none",
};
const SCROLL_TIMELINE_AXIS: CssPropertyDef<string, string> = {
  ...stringProp("scroll-timeline-axis", "block"), syntax: { kind: "keyword-list", keywords: ["block", "inline", "x", "y"] }, animationType: "none",
};
const VIEW_TIMELINE_NAME: CssPropertyDef<string, string> = {
  ...stringProp("view-timeline-name", "none"), syntax: { kind: "timeline-name-list" }, animationType: "none",
};
const VIEW_TIMELINE_AXIS: CssPropertyDef<string, string> = {
  ...stringProp("view-timeline-axis", "block"), syntax: { kind: "keyword-list", keywords: ["block", "inline", "x", "y"] }, animationType: "none",
};
const VIEW_TIMELINE_INSET: CssPropertyDef<string, string> = {
  ...stringProp("view-timeline-inset", "auto"), syntax: { kind: "view-timeline-inset-list" }, animationType: "none",
};
const TIMELINE_SCOPE: CssPropertyDef<string, string> = {
  ...stringProp("timeline-scope", "none"), syntax: { kind: "timeline-name-list", scope: true }, animationType: "none",
};

// ---- 3D / perspective (length + number) -----------------------------------

/** `perspective` — not inherited; a `<length>` (initial: 0, meaning none). */
const PERSPECTIVE: CssPropertyDef<Px, Px> = defineProperty<Px, Px>({
  name: "perspective",
  inherited: false,
  initial: px(0),
  syntax: length(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Px",
});

const TRANSFORM_STYLE = stringProp("transform-style", "flat");
const BACKFACE_VISIBILITY = stringProp("backface-visibility", "visible");

// ---- writing modes ---------------------------------------------------------

const WRITING_MODE = stringProp("writing-mode", "horizontal-tb", true);
const TEXT_ORIENTATION = stringProp("text-orientation", "mixed", true);

// ---- positioning / sizing extras ------------------------------------------

/** `inset` — not inherited; a 1-to-4 length quad shorthand (initial: 0). */
const INSET: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "inset",
  inherited: false,
  initial: ZERO_EDGES,
  syntax: edges(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Edges<Px>",
});

/** `aspect-ratio` — not inherited; a free-form ratio value (initial: auto). */
const ASPECT_RATIO = stringProp("aspect-ratio", "auto");
const PLACE_ITEMS = stringProp("place-items", "normal");
const PLACE_CONTENT = stringProp("place-content", "normal");
const PLACE_SELF = stringProp("place-self", "auto");
const GRID_AUTO_FLOW = stringProp("grid-auto-flow", "row");
const GRID_AUTO_COLUMNS = stringProp("grid-auto-columns", "auto");
const GRID_AUTO_ROWS = stringProp("grid-auto-rows", "auto");
const GRID_AREA = stringProp("grid-area", "auto");
const GRID_COLUMN = stringProp("grid-column", "auto");
const GRID_ROW = stringProp("grid-row", "auto");
const GRID_ROW_START = stringProp("grid-row-start", "auto");
const GRID_ROW_END = stringProp("grid-row-end", "auto");
const GRID_COLUMN_START = stringProp("grid-column-start", "auto");
const GRID_COLUMN_END = stringProp("grid-column-end", "auto");

/** `justify-items` — not inherited; a keyword (initial: legacy/normal). */
const JUSTIFY_ITEMS = stringProp("justify-items", "normal");
const JUSTIFY_SELF = stringProp("justify-self", "auto");

// ---- scroll / overflow extras ---------------------------------------------

/** `overflow-x` — not inherited; a keyword (initial: visible). */
const OVERFLOW_X: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "overflow-x",
  inherited: false,
  initial: "visible",
  syntax: keyword("visible", "hidden", "clip", "scroll", "auto"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

/** `overflow-y` — not inherited; a keyword (initial: visible). */
const OVERFLOW_Y: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "overflow-y",
  inherited: false,
  initial: "visible",
  syntax: keyword("visible", "hidden", "clip", "scroll", "auto"),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});

const SCROLL_BEHAVIOR = stringProp("scroll-behavior", "auto");

const overscrollBehavior = (name: string): CssPropertyDef<string, string> => defineProperty<string, string>({
  name,
  inherited: false,
  initial: "auto",
  syntax: keyword("auto", "contain", "none", "chain"),
  computeValue: (value: string) => value,
  animationType: "discrete",
  tsType: "string",
});

/** `scroll-padding-block` — not inherited; a length quad (initial: 0). */
const SCROLL_PADDING: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "scroll-padding-block",
  inherited: false,
  initial: ZERO_EDGES,
  syntax: edges(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Edges<Px>",
});

/** `scroll-margin-block` — not inherited; a length quad (initial: 0). */
const SCROLL_MARGIN: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "scroll-margin-block",
  inherited: false,
  initial: ZERO_EDGES,
  syntax: edges(),
  computeValue: (s) => s,
  animationType: "by-computed-value",
  tsType: "Edges<Px>",
});

const SCROLL_SNAP_TYPE = stringProp("scroll-snap-type", "none");
const SCROLL_SNAP_ALIGN = stringProp("scroll-snap-align", "none");

// ---- misc visual / paint ---------------------------------------------------

const APPEARANCE = stringProp("appearance", "none");
const ACCENT_COLOR_PROP: CssPropertyDef<string, string> = stringProp("accent-color", "auto");
const CARET_COLOR = stringProp("caret-color", "auto", true);

/** `color-scheme` — inherited; a free-form value (initial: normal). */
const COLOR_SCHEME = stringProp("color-scheme", "normal", true);
const ISOLATION = stringProp("isolation", "auto");
const CONTAIN = stringProp("contain", "none");
const CONTENT_VISIBILITY = stringProp("content-visibility", "visible");
const TOUCH_ACTION = defineProperty<string, string>({
  name: "touch-action",
  inherited: false,
  initial: "auto",
  syntax: { kind: "touch-action" },
  computeValue: (value) => value === "pan-x pan-y pinch-zoom" ? "manipulation" : value,
  animationType: "none",
  tsType: "string",
});
const TEXT_RENDERING = stringProp("text-rendering", "auto", true);

/** `opacity`-like `order` already exists; here `flex` shorthand stays omitted. */

/** `z-index`-style stacking handled; `quotes` is a free-form inherited string. */
const QUOTES = stringProp("quotes", "auto", true);
const HYPHENS = stringProp("hyphens", "manual", true);
const FONT_STRETCH = stringProp("font-stretch", "normal", true);
const FONT_KERNING = stringProp("font-kerning", "auto", true);
const FONT_FEATURE_SETTINGS = stringProp("font-feature-settings", "normal", true);
const FONT_VARIANT_NUMERIC = stringProp("font-variant-numeric", "normal", true);
const FONT_VARIANT_LIGATURES = stringProp("font-variant-ligatures", "normal", true);
const FONT_VARIANT_CAPS = stringProp("font-variant-caps", "normal", true);
const FONT_VARIANT_POSITION = stringProp("font-variant-position", "normal", true);
const FONT_VARIANT_EAST_ASIAN = stringProp("font-variant-east-asian", "normal", true);
const FONT_VARIANT_ALTERNATES = stringProp("font-variant-alternates", "normal", true);
function computedDecorationLength(value: DecorationThickness): DecorationThickness {
  if (!isSpecifiedCalc(value)) return value;
  const terms = linearLengthPercentage(value.ast);
  if (terms === null || !terms.hasPercentage) return value;
  if (terms.pixels === 0) return { kind: "specified-length", value: terms.percentage, unit: "%" };
  return { kind: "specified-calc", ast: {
    type: "add", left: { type: "len", value: terms.percentage, unit: "%" }, right: { type: "px", value: terms.pixels },
  } };
}

const TEXT_DECORATION_THICKNESS = defineProperty<DecorationThickness, DecorationThickness>({
  name: "text-decoration-thickness",
  inherited: false,
  initial: "auto",
  syntax: lengthOr("auto", "from-font"),
  computeValue: computedDecorationLength,
  animationType: "by-computed-value",
  tsType: "DecorationThickness",
});
const TEXT_UNDERLINE_OFFSET = defineProperty<DecorationThickness, DecorationThickness>({
  name: "text-underline-offset",
  inherited: true,
  initial: "auto",
  syntax: lengthOr("auto"),
  computeValue: computedDecorationLength,
  animationType: "by-computed-value",
  tsType: "DecorationThickness",
});
const TEXT_UNDERLINE_POSITION = defineProperty<string, string>({
  name: "text-underline-position",
  inherited: true,
  initial: "auto",
  syntax: { kind: "keyword-set", keywords: ["auto", "under", "from-font", "left", "right"],
    exclusive: ["auto"], groups: [["under", "from-font"], ["left", "right"]] },
  computeValue: value => value,
  animationType: "discrete",
  tsType: "string",
});
const TEXT_DECORATION_INSET = defineProperty<LengthPercentagePairOrAuto, LengthPercentagePairOrAuto>({
  name: "text-decoration-inset",
  inherited: false,
  initial: { horizontal: px(0), vertical: px(0) },
  syntax: { kind: "length-percentage-pair-auto" },
  computeValue: (value) => {
    if (value === "auto") return value;
    const computed = (length: typeof value.horizontal): typeof value.horizontal => {
      const computedValue = computedDecorationLength(length);
      return typeof computedValue === "string" ? length : computedValue;
    };
    return { horizontal: computed(value.horizontal), vertical: computed(value.vertical) };
  },
  animationType: "by-computed-value",
  tsType: "LengthPercentagePairOrAuto",
});

// ===========================================================================
// Breadth expansion — batch 4 (close the gap to Chromium's long tail). Logical
// (block/inline) box properties, multi-column, fragmentation, SVG/paint, scroll
// per-edge longhands, individual transforms, generated content, and the family
// of shorthands — every one a single declarative row reusing an EXISTING
// grammar shape + tsType. Still zero new emitter / parser / whitelist code.
// ===========================================================================

/** A `<length>` row with an explicit initial + inheritance. */
function lenProp(name: string, initial: Px = px(0), inherited = false): CssPropertyDef<Px, Px> {
  return defineProperty<Px, Px>({
    name, inherited, initial, syntax: length(),
    computeValue: (s) => s, animationType: "by-computed-value", tsType: "Px",
  });
}
/** A `<number>` row with an explicit initial + inheritance. */
function numProp(name: string, initial: number, inherited = false): CssPropertyDef<number, number> {
  return defineProperty<number, number>({
    name, inherited, initial, syntax: number(),
    computeValue: (s) => s, animationType: "by-computed-value", tsType: "number",
  });
}
/** An `<integer>` row with an explicit initial + inheritance. */
function intProp(name: string, initial: number, inherited = false): CssPropertyDef<number, number> {
  return defineProperty<number, number>({
    name, inherited, initial, syntax: integer(),
    computeValue: (s) => s, animationType: "discrete", tsType: "number",
  });
}
/** A `<color>` row with an explicit initial + inheritance. */
function colorProp(name: string, initial: Color = BLACK, inherited = false): CssPropertyDef<Color, Color> {
  return defineProperty<Color, Color>({
    name, inherited, initial, syntax: color(),
    computeValue: (s) => s, animationType: "by-computed-value", tsType: "Color",
  });
}

// ---- logical (flow-relative) box model: margins/padding/inset longhands ----
const MARGIN_BLOCK_START = marginEdge("margin-block-start");
const MARGIN_BLOCK_END = marginEdge("margin-block-end");
const MARGIN_INLINE_START = marginEdge("margin-inline-start");
const MARGIN_INLINE_END = marginEdge("margin-inline-end");
const PADDING_BLOCK_START = edgeLength("padding-block-start");
const PADDING_BLOCK_END = edgeLength("padding-block-end");
const PADDING_INLINE_START = edgeLength("padding-inline-start");
const PADDING_INLINE_END = edgeLength("padding-inline-end");
const INSET_BLOCK_START = sizing("inset-block-start", "auto");
const INSET_BLOCK_END = sizing("inset-block-end", "auto");
const INSET_INLINE_START = sizing("inset-inline-start", "auto");
const INSET_INLINE_END = sizing("inset-inline-end", "auto");
const MARGIN_BLOCK: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "margin-block", inherited: false, initial: ZERO_EDGES, syntax: edges(),
  computeValue: (s) => s, animationType: "by-computed-value", tsType: "Edges<Px>",
});
const MARGIN_INLINE: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "margin-inline", inherited: false, initial: ZERO_EDGES, syntax: edges(),
  computeValue: (s) => s, animationType: "by-computed-value", tsType: "Edges<Px>",
});
const PADDING_BLOCK: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "padding-block", inherited: false, initial: ZERO_EDGES, syntax: edges(),
  computeValue: (s) => s, animationType: "by-computed-value", tsType: "Edges<Px>",
});
const PADDING_INLINE: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "padding-inline", inherited: false, initial: ZERO_EDGES, syntax: edges(),
  computeValue: (s) => s, animationType: "by-computed-value", tsType: "Edges<Px>",
});
const INSET_BLOCK: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "inset-block", inherited: false, initial: ZERO_EDGES, syntax: edges(["auto"]),
  computeValue: (s) => s, animationType: "by-computed-value", tsType: "Edges<Px>",
});
const INSET_INLINE: CssPropertyDef<Edges<Px>, Edges<Px>> = defineProperty<Edges<Px>, Edges<Px>>({
  name: "inset-inline", inherited: false, initial: ZERO_EDGES, syntax: edges(["auto"]),
  computeValue: (s) => s, animationType: "by-computed-value", tsType: "Edges<Px>",
});

// ---- logical sizing --------------------------------------------------------
const BLOCK_SIZE = sizing("block-size", "auto");
const INLINE_SIZE = sizing("inline-size", "auto");
const MIN_BLOCK_SIZE = sizing("min-block-size", "auto");
const MIN_INLINE_SIZE = sizing("min-inline-size", "auto");
const MAX_BLOCK_SIZE = sizing("max-block-size", "none");
const MAX_INLINE_SIZE = sizing("max-inline-size", "none");

// ---- logical borders -------------------------------------------------------
const BORDER_BLOCK_START_WIDTH = lineWidth("border-block-start-width");
const BORDER_BLOCK_END_WIDTH = lineWidth("border-block-end-width");
const BORDER_INLINE_START_WIDTH = lineWidth("border-inline-start-width");
const BORDER_INLINE_END_WIDTH = lineWidth("border-inline-end-width");
const BORDER_BLOCK_START_COLOR = edgeColor("border-block-start-color");
const BORDER_BLOCK_END_COLOR = edgeColor("border-block-end-color");
const BORDER_INLINE_START_COLOR = edgeColor("border-inline-start-color");
const BORDER_INLINE_END_COLOR = edgeColor("border-inline-end-color");
const BORDER_BLOCK_START_STYLE = edgeLineStyle("border-block-start-style");
const BORDER_BLOCK_END_STYLE = edgeLineStyle("border-block-end-style");
const BORDER_INLINE_START_STYLE = edgeLineStyle("border-inline-start-style");
const BORDER_INLINE_END_STYLE = edgeLineStyle("border-inline-end-style");
const BORDER_START_START_RADIUS = edgeLength("border-start-start-radius");
const BORDER_START_END_RADIUS = edgeLength("border-start-end-radius");
const BORDER_END_START_RADIUS = edgeLength("border-end-start-radius");
const BORDER_END_END_RADIUS = edgeLength("border-end-end-radius");

// ---- multi-column ----------------------------------------------------------
const COLUMN_COUNT = intProp("column-count", 0);
const COLUMN_WIDTH = lenProp("column-width");
const COLUMN_RULE_WIDTH = lenProp("column-rule-width");
const COLUMN_RULE_STYLE = edgeLineStyle("column-rule-style");
const COLUMN_RULE_COLOR = colorProp("column-rule-color");
const COLUMN_SPAN = stringProp("column-span", "none");
const COLUMN_FILL = stringProp("column-fill", "balance");

// ---- fragmentation ---------------------------------------------------------
const BREAK_BEFORE = stringProp("break-before", "auto");
const BREAK_AFTER = stringProp("break-after", "auto");
const BREAK_INSIDE = stringProp("break-inside", "auto");
const PAGE_BREAK_BEFORE = stringProp("page-break-before", "auto");
const PAGE_BREAK_AFTER = stringProp("page-break-after", "auto");
const PAGE_BREAK_INSIDE = stringProp("page-break-inside", "auto");
const ORPHANS = intProp("orphans", 2, true);
const WIDOWS = intProp("widows", 2, true);
const BOX_DECORATION_BREAK = defineProperty<string, string>({
  name: "box-decoration-break",
  inherited: false,
  initial: "slice",
  syntax: keyword("slice", "clone"),
  computeValue: value => value,
  animationType: "discrete",
  tsType: "string",
});

// ---- SVG / paint (fill & stroke are inherited) -----------------------------
const FILL = stringProp("fill", "black", true);
const STROKE = stringProp("stroke", "none", true);
const STROKE_WIDTH = lenProp("stroke-width", px(1), true);
const FILL_OPACITY = numProp("fill-opacity", 1, true);
const STROKE_OPACITY = numProp("stroke-opacity", 1, true);
const STROKE_LINECAP = stringProp("stroke-linecap", "butt", true);
const STROKE_LINEJOIN = stringProp("stroke-linejoin", "miter", true);
const STROKE_MITERLIMIT = numProp("stroke-miterlimit", 4, true);
const SVG_PATH_DATA = stringProp("d", "none");
const STROKE_DASHARRAY = stringProp("stroke-dasharray", "none", true);
const STROKE_DASHOFFSET = lenProp("stroke-dashoffset", px(0), true);
const PAINT_ORDER = stringProp("paint-order", "normal", true);
const FILL_RULE = stringProp("fill-rule", "nonzero", true);
const CLIP_RULE = stringProp("clip-rule", "nonzero", true);
const STOP_COLOR = colorProp("stop-color");
const STOP_OPACITY = numProp("stop-opacity", 1);
const FLOOD_COLOR = colorProp("flood-color");
const FLOOD_OPACITY = numProp("flood-opacity", 1);
const LIGHTING_COLOR = colorProp("lighting-color", { r: 255, g: 255, b: 255, a: 1 });
const TEXT_ANCHOR = stringProp("text-anchor", "start", true);

function svgGeometryLength(name: string, initial: LengthOrAuto = px(0), nonnegative = false): CssPropertyDef<LengthOrAuto, LengthOrAuto> {
  return defineProperty<LengthOrAuto, LengthOrAuto>({
    name, field: svgGeometryField(name), inherited: false, initial,
    syntax: { ...lengthOr(...(initial === "auto" ? ["auto"] : [])), ...(nonnegative ? { nonnegative: true as const } : {}) },
    computeValue: value => typeof value === "number" && nonnegative ? px(Math.max(0, value)) : value,
    animationType: "by-computed-value", tsType: "LengthOrAuto",
  });
}

const SVG_X = svgGeometryLength("x");
const SVG_Y = svgGeometryLength("y");
const SVG_CX = svgGeometryLength("cx");
const SVG_CY = svgGeometryLength("cy");
const SVG_R = svgGeometryLength("r", px(0), true);
const SVG_RX = svgGeometryLength("rx", "auto", true);
const SVG_RY = svgGeometryLength("ry", "auto", true);
const DOMINANT_BASELINE = stringProp("dominant-baseline", "auto");
const COLOR_INTERPOLATION = stringProp("color-interpolation", "srgb", true);
const SHAPE_RENDERING = stringProp("shape-rendering", "auto", true);
const VECTOR_EFFECT = stringProp("vector-effect", "none");
const MASK_TYPE = stringProp("mask-type", "luminance");
const MARKER_START = stringProp("marker-start", "none", true);
const MARKER_MID = stringProp("marker-mid", "none", true);
const MARKER_END = stringProp("marker-end", "none", true);

// ---- scroll per-edge longhands + extras ------------------------------------
const SCROLL_PADDING_TOP = sizing("scroll-padding-top", "auto");
const SCROLL_PADDING_RIGHT = sizing("scroll-padding-right", "auto");
const SCROLL_PADDING_BOTTOM = sizing("scroll-padding-bottom", "auto");
const SCROLL_PADDING_LEFT = sizing("scroll-padding-left", "auto");
const SCROLL_MARGIN_TOP = lenProp("scroll-margin-top");
const SCROLL_MARGIN_RIGHT = lenProp("scroll-margin-right");
const SCROLL_MARGIN_BOTTOM = lenProp("scroll-margin-bottom");
const SCROLL_MARGIN_LEFT = lenProp("scroll-margin-left");
const SCROLL_SNAP_STOP = stringProp("scroll-snap-stop", "normal");
const SCROLLBAR_WIDTH = stringProp("scrollbar-width", "auto");
const SCROLLBAR_COLOR = stringProp("scrollbar-color", "auto", true);
const SCROLLBAR_GUTTER = stringProp("scrollbar-gutter", "auto");

// ---- individual transforms + motion ----------------------------------------
const TRANSLATE: CssPropertyDef<string, string> = { ...stringProp("translate", "none"), animationType: "by-computed-value" };
const ROTATE = stringProp("rotate", "none");
const SCALE = stringProp("scale", "none");
const TRANSFORM_BOX = stringProp("transform-box", "view-box");
const OFFSET_PATH = stringProp("offset-path", "none");
const OFFSET_DISTANCE = lenProp("offset-distance");
const OFFSET_ROTATE = stringProp("offset-rotate", "auto");
const OFFSET_ANCHOR = stringProp("offset-anchor", "auto");

// ---- generated content / counters ------------------------------------------
const COUNTER_RESET = stringProp("counter-reset", "none");
const COUNTER_INCREMENT = stringProp("counter-increment", "none");
const COUNTER_SET = stringProp("counter-set", "none");
const LIST_STYLE_IMAGE: CssPropertyDef<string, string> = defineProperty<string, string>({
  name: "list-style-image",
  inherited: true,
  initial: "none",
  syntax: { kind: "list-style-image" },
  computeValue: (value) => value,
  animationType: "discrete",
  tsType: "string",
});

// ---- images ----------------------------------------------------------------
const IMAGE_RENDERING = stringProp("image-rendering", "auto", true);
const OBJECT_POSITION = stringProp("object-position", "50% 50%");
const IMAGE_ORIENTATION = stringProp("image-orientation", "from-image", true);

// ---- font / text long tail (mostly inherited) ------------------------------
const FONT_SIZE_ADJUST = stringProp("font-size-adjust", "none", true);
const FONT_OPTICAL_SIZING = stringProp("font-optical-sizing", "auto", true);
const FONT_VARIATION_SETTINGS = stringProp("font-variation-settings", "normal", true);
const FONT_PALETTE = stringProp("font-palette", "normal", true);
const LINE_BREAK = stringProp("line-break", "auto", true);
const TEXT_WRAP = defineProperty<string, string>({
  name: "text-wrap",
  inherited: true,
  initial: "wrap",
  syntax: { kind: "text-wrap" },
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});
const TEXT_WRAP_MODE = defineProperty<string, string>({
  name: "text-wrap-mode",
  inherited: true,
  initial: "wrap",
  syntax: keyword(...TEXT_WRAP_MODES),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});
const TEXT_WRAP_STYLE = defineProperty<string, string>({
  name: "text-wrap-style",
  inherited: true,
  initial: "auto",
  syntax: keyword(...TEXT_WRAP_STYLES),
  computeValue: (s) => s,
  animationType: "discrete",
  tsType: "string",
});
const TEXT_ALIGN_LAST = stringProp("text-align-last", "auto", true);
const TEXT_JUSTIFY = stringProp("text-justify", "auto", true);
const TEXT_COMBINE_UPRIGHT = stringProp("text-combine-upright", "none", true);
const HANGING_PUNCTUATION = stringProp("hanging-punctuation", "none", true);
const TEXT_EMPHASIS_COLOR = colorProp("text-emphasis-color", BLACK, true);
const TEXT_EMPHASIS_STYLE = stringProp("text-emphasis-style", "none", true);
const TEXT_EMPHASIS_POSITION = stringProp("text-emphasis-position", "over right", true);
const FONT_SYNTHESIS = stringProp("font-synthesis", "weight style small-caps position", true);
const FONT_SYNTHESIS_WEIGHT = fontSynthesisLonghand("font-synthesis-weight");
const FONT_SYNTHESIS_STYLE = fontSynthesisLonghand("font-synthesis-style");
const FONT_SYNTHESIS_SMALL_CAPS = fontSynthesisLonghand("font-synthesis-small-caps");
const FONT_SYNTHESIS_POSITION = fontSynthesisLonghand("font-synthesis-position");

function fontSynthesisLonghand(name: string): CssPropertyDef<string, string> {
  return defineProperty<string, string>({
    name,
    inherited: true,
    initial: "auto",
    syntax: keyword("auto", "none"),
    computeValue: (value) => value,
    animationType: "discrete",
    tsType: "string",
  });
}
const UNICODE_BIDI = stringProp("unicode-bidi", "normal");
const RUBY_ALIGN = stringProp("ruby-align", "space-around", true);
const RUBY_POSITION = stringProp("ruby-position", "over", true);
const RUBY_OVERHANG = defineProperty<string, string>({
  name: "ruby-overhang",
  inherited: true,
  initial: "auto",
  syntax: keyword("auto", "none"),
  computeValue: (value) => value,
  animationType: "discrete",
  tsType: "string",
});
const TEXT_SIZE_ADJUST = stringProp("text-size-adjust", "auto", true);

// ---- UI / misc visual -------------------------------------------------------
const CARET_SHAPE = stringProp("caret-shape", "auto", true);
const FIELD_SIZING = stringProp("field-sizing", "fixed");
const FORCED_COLOR_ADJUST = stringProp("forced-color-adjust", "auto", true);
const PRINT_COLOR_ADJUST = stringProp("print-color-adjust", "economy", true);
const ALL_PROP = stringProp("all", "");
const ZOOM = defineProperty<unknown, number>({
  name: "zoom",
  inherited: false,
  initial: 1,
  syntax: { kind: "zoom" },
  computeValue: (value) => typeof value === "number" && value > 0 ? value : 1,
  animationType: "by-computed-value",
  tsType: "number",
});
const ASPECT_RATIO_NONE = stringProp("contain-intrinsic-size", "auto");
const MIX_BLEND = stringProp("shape-outside", "none");
const SHAPE_MARGIN = lenProp("shape-margin");
const SHAPE_IMAGE_THRESHOLD = numProp("shape-image-threshold", 0);

// ---- the shorthands (free-form; the parser stores them, longhands resolve) --
const BACKGROUND = stringProp("background", "none");
const BORDER = stringProp("border", "none");
const BORDER_TOP = stringProp("border-top", "none");
const BORDER_RIGHT = stringProp("border-right", "none");
const BORDER_BOTTOM = stringProp("border-bottom", "none");
const BORDER_LEFT = stringProp("border-left", "none");
const BORDER_BLOCK = stringProp("border-block", "none");
const BORDER_INLINE = stringProp("border-inline", "none");
const BORDER_IMAGE = stringProp("border-image", "none");
const FONT_SHORTHAND = stringProp("font", "");
const LIST_STYLE = stringProp("list-style", "disc outside none", true);
const TEXT_DECORATION = stringProp("text-decoration", "none");
const FLEX = stringProp("flex", "0 1 auto");
const FLEX_FLOW = stringProp("flex-flow", "row nowrap");
const TRANSITION = stringProp("transition", "all 0s ease 0s");
const ANIMATION = stringProp("animation", "none");
const GRID = stringProp("grid", "none");
const GRID_TEMPLATE = stringProp("grid-template", "none");
const GRID_TEMPLATE_AREAS = stringProp("grid-template-areas", "none");
const COLUMNS = stringProp("columns", "auto");
const COLUMN_RULE = stringProp("column-rule", "none");
const OVERFLOW_BLOCK = stringProp("overflow-block", "visible");
const OVERFLOW_INLINE = stringProp("overflow-inline", "visible");
const INSET_SHORTHAND = stringProp("offset", "none");

/**
 * The Phase 1 CSS property table. The generator consumes exactly this array;
 * order here defines the order of emitted artifacts (deterministic output).
 *
 * Each row is individually strongly typed (`CssPropertyDef<Color, Color>`,
 * `CssPropertyDef<Px, Px>`, …) so its `initial`/`computeValue` stay checked at
 * the definition site. The element type erases those per-row value-type
 * parameters: because `computeValue` takes `Specified` in a contravariant
 * position, a `CssPropertyDef<Color, Color>` is not *assignable* to the erased
 * `CssPropertyDef<unknown, unknown>`, so we assert through the comparable base
 * type. The generator only reads the table generically (it never invokes
 * `computeValue` with a typed argument), so the erasure is sound.
 */
export const CSS_PROPERTIES: readonly CssPropertyDef[] = [
  COLOR,
  DISPLAY,
  WIDTH,
  HEIGHT,
  MARGIN,
  BACKGROUND_COLOR,
  FONT_SIZE,
  // Layout properties (platform-as-data-layout spec).
  POSITION,
  FLOAT,
  OVERLAY,
  TOP,
  RIGHT,
  BOTTOM,
  LEFT,
  FLEX_DIRECTION,
  GRID_TEMPLATE_COLUMNS,
  // Compositing properties (platform-as-data-layout spec).
  OPACITY,
  TRANSFORM,
  Z_INDEX,
  // Breadth expansion — box model.
  PADDING,
  MARGIN_TOP,
  MARGIN_RIGHT,
  MARGIN_BOTTOM,
  MARGIN_LEFT,
  PADDING_TOP,
  PADDING_RIGHT,
  PADDING_BOTTOM,
  PADDING_LEFT,
  MIN_WIDTH,
  MIN_HEIGHT,
  MAX_WIDTH,
  MAX_HEIGHT,
  BOX_SIZING,
  // Breadth expansion — borders.
  BORDER_WIDTH,
  BORDER_COLOR,
  BORDER_STYLE,
  BORDER_RADIUS,
  // Breadth expansion — backgrounds + visual.
  BACKGROUND_IMAGE,
  BACKGROUND_REPEAT,
  BACKGROUND_POSITION,
  VISIBILITY,
  OVERFLOW,
  OVERFLOW_CLIP_MARGIN,
  CURSOR,
  // Breadth expansion — typography.
  FONT_FAMILY,
  FONT_WEIGHT,
  FONT_STYLE,
  LINE_HEIGHT,
  TEXT_ALIGN,
  TEXT_DECORATION_LINE,
  TEXT_TRANSFORM,
  WHITE_SPACE,
  WHITE_SPACE_COLLAPSE,
  WHITE_SPACE_TRIM,
  LETTER_SPACING,
  // Breadth expansion — flexbox + grid.
  FLEX_WRAP,
  JUSTIFY_CONTENT,
  ALIGN_ITEMS,
  ALIGN_CONTENT,
  ALIGN_SELF,
  FLEX_GROW,
  FLEX_SHRINK,
  FLEX_BASIS,
  ORDER,
  GRID_TEMPLATE_ROWS,
  GAP,
  // Breadth expansion — batch 2: borders/outline.
  BORDER_TOP_WIDTH,
  BORDER_RIGHT_WIDTH,
  BORDER_BOTTOM_WIDTH,
  BORDER_LEFT_WIDTH,
  OUTLINE_WIDTH,
  OUTLINE_STYLE,
  OUTLINE_COLOR,
  OUTLINE_OFFSET,
  // Breadth expansion — batch 2: list styling.
  LIST_STYLE_TYPE,
  LIST_STYLE_POSITION,
  // Breadth expansion — batch 2: inline / text flow.
  VERTICAL_ALIGN,
  TEXT_INDENT,
  WORD_SPACING,
  WORD_BREAK,
  OVERFLOW_WRAP,
  TEXT_OVERFLOW,
  DIRECTION,
  CLEAR,
  CONTENT,
  TEXT_DECORATION_STYLE,
  TEXT_DECORATION_COLOR,
  FONT_VARIANT,
  // Breadth expansion — batch 2: interaction / UI.
  POINTER_EVENTS,
  USER_SELECT,
  RESIZE,
  OBJECT_FIT,
  LINE_CLAMP,
  // Breadth expansion — batch 2: backgrounds.
  BACKGROUND_ATTACHMENT,
  BACKGROUND_CLIP,
  BACKGROUND_ORIGIN,
  BACKGROUND_SIZE,
  // Breadth expansion — batch 2: tables.
  BORDER_COLLAPSE,
  BORDER_SPACING,
  TABLE_LAYOUT,
  CAPTION_SIDE,
  EMPTY_CELLS,
  // Breadth expansion — batch 2: gaps + misc.
  COLUMN_GAP,
  ROW_GAP,
  TAB_SIZE,
  // Breadth expansion — batch 3: per-corner radii.
  BORDER_TOP_LEFT_RADIUS,
  BORDER_TOP_RIGHT_RADIUS,
  BORDER_BOTTOM_RIGHT_RADIUS,
  BORDER_BOTTOM_LEFT_RADIUS,
  // Breadth expansion — batch 3: per-edge border colors.
  BORDER_TOP_COLOR,
  BORDER_RIGHT_COLOR,
  BORDER_BOTTOM_COLOR,
  BORDER_LEFT_COLOR,
  // Breadth expansion — batch 3: per-edge border styles.
  BORDER_TOP_STYLE,
  BORDER_RIGHT_STYLE,
  BORDER_BOTTOM_STYLE,
  BORDER_LEFT_STYLE,
  // Breadth expansion — batch 3: effects.
  FILTER,
  BACKDROP_FILTER,
  BOX_SHADOW,
  TEXT_SHADOW,
  CLIP_PATH,
  MASK,
  MASK_IMAGE,
  MASK_POSITION,
  MASK_SIZE,
  MASK_REPEAT,
  MASK_ORIGIN,
  MASK_CLIP,
  MIX_BLEND_MODE,
  BACKGROUND_BLEND_MODE,
  WILL_CHANGE,
  TRANSFORM_ORIGIN,
  PERSPECTIVE_ORIGIN,
  // Breadth expansion — batch 3: transitions + animations.
  TRANSITION_PROPERTY,
  TRANSITION_DURATION,
  TRANSITION_DELAY,
  TRANSITION_TIMING_FUNCTION,
  TRANSITION_BEHAVIOR,
  ANIMATION_NAME,
  ANIMATION_DURATION,
  ANIMATION_DELAY,
  ANIMATION_TIMING_FUNCTION,
  ANIMATION_ITERATION_COUNT,
  ANIMATION_DIRECTION,
  ANIMATION_FILL_MODE,
  ANIMATION_PLAY_STATE,
  ANIMATION_COMPOSITION,
  ANIMATION_TIMELINE,
  ANIMATION_RANGE_START,
  ANIMATION_RANGE_END,
  SCROLL_TIMELINE_NAME,
  SCROLL_TIMELINE_AXIS,
  VIEW_TIMELINE_NAME,
  VIEW_TIMELINE_AXIS,
  VIEW_TIMELINE_INSET,
  TIMELINE_SCOPE,
  // Breadth expansion — batch 3: 3D / perspective.
  PERSPECTIVE,
  TRANSFORM_STYLE,
  BACKFACE_VISIBILITY,
  // Breadth expansion — batch 3: writing modes.
  WRITING_MODE,
  TEXT_ORIENTATION,
  // Breadth expansion — batch 3: positioning / sizing extras.
  INSET,
  ASPECT_RATIO,
  PLACE_ITEMS,
  PLACE_CONTENT,
  PLACE_SELF,
  GRID_AUTO_FLOW,
  GRID_AUTO_COLUMNS,
  GRID_AUTO_ROWS,
  GRID_AREA,
  GRID_COLUMN,
  GRID_ROW,
  GRID_ROW_START,
  GRID_ROW_END,
  GRID_COLUMN_START,
  GRID_COLUMN_END,
  JUSTIFY_ITEMS,
  JUSTIFY_SELF,
  // Breadth expansion — batch 3: scroll / overflow extras.
  OVERFLOW_X,
  OVERFLOW_Y,
  SCROLL_BEHAVIOR,
  overscrollBehavior("overscroll-behavior-x"),
  overscrollBehavior("overscroll-behavior-y"),
  overscrollBehavior("overscroll-behavior-inline"),
  overscrollBehavior("overscroll-behavior-block"),
  SCROLL_PADDING,
  SCROLL_MARGIN,
  SCROLL_SNAP_TYPE,
  SCROLL_SNAP_ALIGN,
  // Breadth expansion — batch 3: misc visual / paint + typography tail.
  APPEARANCE,
  ACCENT_COLOR_PROP,
  CARET_COLOR,
  COLOR_SCHEME,
  ISOLATION,
  CONTAIN,
  CONTENT_VISIBILITY,
  TOUCH_ACTION,
  TEXT_RENDERING,
  QUOTES,
  HYPHENS,
  FONT_STRETCH,
  FONT_KERNING,
  FONT_FEATURE_SETTINGS,
  FONT_VARIANT_NUMERIC,
  FONT_VARIANT_LIGATURES,
  FONT_VARIANT_CAPS,
  FONT_VARIANT_POSITION,
  FONT_VARIANT_EAST_ASIAN,
  FONT_VARIANT_ALTERNATES,
  TEXT_DECORATION_THICKNESS,
  TEXT_DECORATION_INSET,
  TEXT_UNDERLINE_OFFSET,
  TEXT_UNDERLINE_POSITION,
  // Breadth expansion — batch 4: logical box model.
  MARGIN_BLOCK_START, MARGIN_BLOCK_END, MARGIN_INLINE_START, MARGIN_INLINE_END,
  PADDING_BLOCK_START, PADDING_BLOCK_END, PADDING_INLINE_START, PADDING_INLINE_END,
  INSET_BLOCK_START, INSET_BLOCK_END, INSET_INLINE_START, INSET_INLINE_END,
  MARGIN_BLOCK, MARGIN_INLINE, PADDING_BLOCK, PADDING_INLINE, INSET_BLOCK, INSET_INLINE,
  // Breadth expansion — batch 4: logical sizing.
  BLOCK_SIZE, INLINE_SIZE, MIN_BLOCK_SIZE, MIN_INLINE_SIZE, MAX_BLOCK_SIZE, MAX_INLINE_SIZE,
  // Breadth expansion — batch 4: logical borders.
  BORDER_BLOCK_START_WIDTH, BORDER_BLOCK_END_WIDTH, BORDER_INLINE_START_WIDTH, BORDER_INLINE_END_WIDTH,
  BORDER_BLOCK_START_COLOR, BORDER_BLOCK_END_COLOR, BORDER_INLINE_START_COLOR, BORDER_INLINE_END_COLOR,
  BORDER_BLOCK_START_STYLE, BORDER_BLOCK_END_STYLE, BORDER_INLINE_START_STYLE, BORDER_INLINE_END_STYLE,
  BORDER_START_START_RADIUS, BORDER_START_END_RADIUS, BORDER_END_START_RADIUS, BORDER_END_END_RADIUS,
  // Breadth expansion — batch 4: multi-column.
  COLUMN_COUNT, COLUMN_WIDTH, COLUMN_RULE_WIDTH, COLUMN_RULE_STYLE, COLUMN_RULE_COLOR, COLUMN_SPAN, COLUMN_FILL,
  // Breadth expansion — batch 4: fragmentation.
  BREAK_BEFORE, BREAK_AFTER, BREAK_INSIDE, PAGE_BREAK_BEFORE, PAGE_BREAK_AFTER, PAGE_BREAK_INSIDE,
  ORPHANS, WIDOWS, BOX_DECORATION_BREAK,
  // Breadth expansion — batch 4: SVG / paint.
  FILL, STROKE, STROKE_WIDTH, FILL_OPACITY, STROKE_OPACITY, STROKE_LINECAP, STROKE_LINEJOIN,
  STROKE_MITERLIMIT, SVG_PATH_DATA, STROKE_DASHARRAY, STROKE_DASHOFFSET, PAINT_ORDER, FILL_RULE, CLIP_RULE,
  SVG_X, SVG_Y, SVG_CX, SVG_CY, SVG_R, SVG_RX, SVG_RY,
  STOP_COLOR, STOP_OPACITY, FLOOD_COLOR, FLOOD_OPACITY, LIGHTING_COLOR, TEXT_ANCHOR, DOMINANT_BASELINE,
  COLOR_INTERPOLATION, SHAPE_RENDERING, VECTOR_EFFECT, MASK_TYPE, MARKER_START, MARKER_MID, MARKER_END,
  // Breadth expansion — batch 4: scroll per-edge longhands + extras.
  SCROLL_PADDING_TOP, SCROLL_PADDING_RIGHT, SCROLL_PADDING_BOTTOM, SCROLL_PADDING_LEFT,
  SCROLL_MARGIN_TOP, SCROLL_MARGIN_RIGHT, SCROLL_MARGIN_BOTTOM, SCROLL_MARGIN_LEFT,
  SCROLL_SNAP_STOP, SCROLLBAR_WIDTH, SCROLLBAR_COLOR, SCROLLBAR_GUTTER,
  // Breadth expansion — batch 4: individual transforms + motion.
  TRANSLATE, ROTATE, SCALE, TRANSFORM_BOX, OFFSET_PATH, OFFSET_DISTANCE, OFFSET_ROTATE, OFFSET_ANCHOR,
  // Breadth expansion — batch 4: generated content / counters / list image.
  COUNTER_RESET, COUNTER_INCREMENT, COUNTER_SET, LIST_STYLE_IMAGE,
  // Breadth expansion — batch 4: images.
  IMAGE_RENDERING, OBJECT_POSITION, IMAGE_ORIENTATION,
  // Breadth expansion — batch 4: font / text long tail.
  FONT_SIZE_ADJUST, FONT_OPTICAL_SIZING, FONT_VARIATION_SETTINGS, FONT_PALETTE, LINE_BREAK, TEXT_WRAP, TEXT_WRAP_MODE, TEXT_WRAP_STYLE, TEXT_ALIGN_LAST,
  TEXT_JUSTIFY, TEXT_COMBINE_UPRIGHT, HANGING_PUNCTUATION, TEXT_EMPHASIS_COLOR, TEXT_EMPHASIS_STYLE,
  TEXT_EMPHASIS_POSITION, FONT_SYNTHESIS, FONT_SYNTHESIS_WEIGHT, FONT_SYNTHESIS_STYLE, FONT_SYNTHESIS_SMALL_CAPS,
  FONT_SYNTHESIS_POSITION, UNICODE_BIDI, RUBY_ALIGN, RUBY_POSITION, RUBY_OVERHANG, TEXT_SIZE_ADJUST,
  // Breadth expansion — batch 4: UI / misc visual.
  CARET_SHAPE, FIELD_SIZING, FORCED_COLOR_ADJUST, PRINT_COLOR_ADJUST, ALL_PROP, ZOOM,
  ASPECT_RATIO_NONE, MIX_BLEND, SHAPE_MARGIN, SHAPE_IMAGE_THRESHOLD,
  // Breadth expansion — batch 4: shorthands.
  BACKGROUND, BORDER, BORDER_TOP, BORDER_RIGHT, BORDER_BOTTOM, BORDER_LEFT, BORDER_BLOCK, BORDER_INLINE,
  BORDER_IMAGE, FONT_SHORTHAND, LIST_STYLE, TEXT_DECORATION, FLEX, FLEX_FLOW, TRANSITION, ANIMATION,
  GRID, GRID_TEMPLATE, GRID_TEMPLATE_AREAS, COLUMNS, COLUMN_RULE, OVERFLOW_BLOCK, OVERFLOW_INLINE,
  INSET_SHORTHAND,
] as readonly CssPropertyDef[];
