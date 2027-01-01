/**
 * CSS shorthand expansion (design.md §8.5; ROADMAP Phase 2).
 *
 * A shorthand like `border: 1px solid red` declares THREE concepts (width,
 * style, color) that the cascade must resolve as separate longhand properties
 * (`border-top-width`, `border-top-style`, `border-top-color`, and the other
 * three edges). The CSS Cascade spec (§4.1) requires shorthands to expand
 * BEFORE the cascade sorts declarations, so a longhand can override one
 * component of a shorthand declared earlier.
 *
 * This module is the *mechanism*: a data-driven table of shorthand→longhand
 * expanders. Each expander takes the shorthand's raw value string and returns
 * a list of `{ property, value }` longhand declarations. The cascade calls
 * {@link expandShorthand} for every declaration it encounters; a non-shorthand
 * returns `null` (meaning "keep as-is").
 *
 * Adding a new shorthand = adding one expander function here. No change to the
 * cascade, the parser, or the data table (Requirement 6.5 spirit).
 */
import type { Declaration } from "@browser-engine/ir";
import { fontObliqueAngle, readCssIdentifier, readCssString, splitCssAtTopLevel } from "@browser-engine/ir";
import { parsePropertyValue } from "./generated/css-parsing.js";
import { isAnimationRangeName, parseAnimationRangeList, parseCssAnimationTimeline, parseCssColor, parseCssTime, parseLineHeight, parseNonnegativeLength, parseViewTimelineInsetList, textWrapComponents, timelineName, whiteSpaceComponents } from "./value-runtime.js";

import {
  expandGrid,
  expandGridArea,
  expandGridColumn,
  expandGridRow,
  expandGridTemplate,
} from "./grid-shorthand.js";

/** A longhand declaration produced by shorthand expansion. */
export interface ExpandedDeclaration {
  readonly property: string;
  readonly value: string;
}

/** An expander: takes a shorthand value, returns longhand declarations or `null` if unparseable. */
export type ShorthandExpander = (value: string) => readonly ExpandedDeclaration[] | null;

// ---------------------------------------------------------------------------
// Value tokenization helpers.
// ---------------------------------------------------------------------------

/** Split a value string into top-level space-separated tokens (collapsing whitespace). */
/** Split on whitespace, keeping `calc(...)` and other parenthesized functions intact. */
function tokens(value: string): string[] {
  const out: string[] = [];
  let current = "";
  let depth = 0;
  for (const ch of value.trim()) {
    if (ch === "(") depth += 1;
    else if (ch === ")" && depth > 0) depth -= 1;
    if (depth === 0 && ch.trim() === "") {
      if (current.length > 0) out.push(current);
      current = "";
      continue;
    }
    current += ch;
  }
  if (current.length > 0) out.push(current);
  return out;
}

/** A `calc()` whose result is a number, not a length (`calc(2 + 1)`, not `calc(1px)`). */
function isUnitlessCalc(token: string): boolean {
  if (!/^calc\(/i.test(token) || !token.endsWith(")")) return false;
  return !/[a-z%]/i.test(token.slice(5, -1));
}

// ---------------------------------------------------------------------------
// Border-style keyword set (must match css-properties.data.ts LINE_STYLE_KEYWORDS).
// ---------------------------------------------------------------------------

const LINE_STYLES = new Set([
  "none",
  "hidden",
  "dotted",
  "dashed",
  "solid",
  "double",
  "groove",
  "ridge",
  "inset",
  "outset",
]);

// ---------------------------------------------------------------------------
// Border shorthand: `border: <width> <style> <color>` (any order, all optional).
// Expands to all 12 longhands (4 edges × 3 components).
// ---------------------------------------------------------------------------

/**
 * Classify a single border shorthand token as width, style, or color.
 * Returns at most one classification per token (border spec: ambiguous → style
 * wins for keywords like `solid`, then color for named/hex, then width).
 */
function classifyBorderToken(
  token: string,
): { kind: "width"; value: string } | { kind: "style"; value: string } | { kind: "color"; value: string } | null {
  // Style keyword?
  if (LINE_STYLES.has(token.toLowerCase())) {
    return { kind: "style", value: token.toLowerCase() };
  }
  // A bare 0 or a length (px/em/etc.)?
  if (token === "0" || /^[+-]?(\d+\.?\d*|\.\d+)(px|em|rem|vw|vh|vmin|vmax|pt|pc|in|cm|mm|q)?$/.test(token)) {
    return { kind: "width", value: token };
  }
  if (parseCssColor(token).ok) {
    return { kind: "color", value: token };
  }
  // Could also be a `thin`/`medium`/`thick` width keyword.
  if (/^(thin|medium|thick)$/i.test(token)) {
    return { kind: "width", value: token.toLowerCase() };
  }
  return null;
}

const BORDER_EDGES = ["top", "right", "bottom", "left"] as const;
const BORDER_COMPONENTS = ["width", "style", "color"] as const;
const CSS_WIDE_VALUES = new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);
const OUTLINE_LONGHANDS = ["outline-color", "outline-style", "outline-width"] as const;
const TEXT_DECORATION_LONGHANDS = ["text-decoration-line", "text-decoration-thickness", "text-decoration-style", "text-decoration-color"] as const;
const TRANSITION_LONGHANDS = [
  "transition-property", "transition-duration", "transition-timing-function", "transition-delay", "transition-behavior",
] as const;
const ANIMATION_LONGHANDS = [
  "animation-duration", "animation-timing-function", "animation-delay", "animation-iteration-count",
  "animation-direction", "animation-fill-mode", "animation-play-state", "animation-name",
] as const;
const ANIMATION_RESET_ONLY = [
  { property: "animation-timeline", value: "auto" },
  { property: "animation-range-start", value: "normal" },
  { property: "animation-range-end", value: "normal" },
] as const;
const ANIMATION_RANGE_LONGHANDS = ["animation-range-start", "animation-range-end"] as const;
const SCROLL_TIMELINE_LONGHANDS = ["scroll-timeline-name", "scroll-timeline-axis"] as const;
const VIEW_TIMELINE_LONGHANDS = ["view-timeline-name", "view-timeline-axis", "view-timeline-inset"] as const;
const EASING_TOKEN = /^(?:linear|ease(?:-in|-out|-in-out)?|step-start|step-end|(?:cubic-bezier|steps|linear)\(.+\))$/;

function expandTransition(value: string): readonly ExpandedDeclaration[] | null {
  const wide = value.trim().toLowerCase();
  if (CSS_WIDE_VALUES.has(wide)) return TRANSITION_LONGHANDS.map(property => ({ property, value: wide }));
  const tracks: string[][] = [];
  for (const item of splitCssAtTopLevel(value, ",")) {
    const tokens = splitCssAtTopLevel(item.trim(), /\s/).filter(Boolean);
    if (tokens.length === 0) return null;
    let name: string | undefined;
    let easing: string | undefined;
    let behavior: string | undefined;
    const times: number[] = [];
    for (const token of tokens) {
      const lower = token.toLowerCase();
      const time = parseCssTime(lower);
      if (time !== null) {
        if (times.length >= 2 || (times.length === 0 && time < 0)) return null;
        times.push(time);
      } else if (easing === undefined && EASING_TOKEN.test(lower)) {
        easing = lower;
      } else if (behavior === undefined && (lower === "normal" || lower === "allow-discrete")) {
        behavior = lower;
      } else if (name === undefined && /^-?[-_a-z][\w-]*$/i.test(token) && !CSS_WIDE_VALUES.has(lower)) {
        name = token.startsWith("--") ? token : lower;
      } else return null;
    }
    tracks.push([name ?? "all", `${(times[0] ?? 0) / 1000}s`, easing ?? "ease", `${(times[1] ?? 0) / 1000}s`, behavior ?? "normal"]);
  }
  if (tracks.length > 1 && tracks.some(track => track[0] === "none")) return null;
  return TRANSITION_LONGHANDS.map((property, i) => ({ property, value: tracks.map(track => track[i]).join(", ") }));
}

function expandAnimation(value: string): readonly ExpandedDeclaration[] | null {
  const wide = value.trim().toLowerCase();
  if (CSS_WIDE_VALUES.has(wide)) return [
    ...ANIMATION_LONGHANDS.map(property => ({ property, value: wide })),
    ...ANIMATION_RESET_ONLY.map(({ property }) => ({ property, value: wide })),
  ];
  const tracks: string[][] = [];
  for (const item of splitCssAtTopLevel(value, ",")) {
    const tokens = splitCssAtTopLevel(item.trim(), /\s/).filter(Boolean);
    if (tokens.length === 0) return null;
    let easing: string | undefined;
    let iterations: string | undefined;
    let direction: string | undefined;
    let fill: string | undefined;
    let state: string | undefined;
    let name: string | undefined;
    const times: string[] = [];
    for (const token of tokens) {
      const lower = token.toLowerCase();
      const time = parseCssTime(lower);
      if (lower === "auto" && times.length === 0) times.push("auto");
      else if (time !== null) {
        if (times.length >= 2 || times.length === 0 && time < 0) return null;
        times.push(lower.endsWith("ms") ? `${time}ms` : `${time / 1000}s`);
      } else if (easing === undefined && EASING_TOKEN.test(lower)) easing = lower;
      else if (iterations === undefined && (lower === "infinite" || /^[+]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[-+]?\d+)?$/.test(lower))) iterations = lower;
      else if (direction === undefined && /^(?:normal|reverse|alternate|alternate-reverse)$/.test(lower)) direction = lower;
      else if (fill === undefined && /^(?:none|forwards|backwards|both)$/.test(lower)) fill = lower;
      else if (state === undefined && /^(?:running|paused)$/.test(lower)) state = lower;
      else {
        const quoted = readCssString(token, 0);
        const identifier = quoted ?? readCssIdentifier(token, 0);
        if (name !== undefined || identifier?.end !== token.length ||
            quoted === null && (CSS_WIDE_VALUES.has(lower) || lower === "default")) return null;
        name = token;
      }
    }
    tracks.push([times[0] ?? "auto", easing ?? "ease", times[1] ?? "0s", iterations ?? "1",
      direction ?? "normal", fill ?? "none", state ?? "running", name ?? "none"]);
  }
  return [
    ...ANIMATION_LONGHANDS.map((property, index) => ({ property, value: tracks.map(track => track[index]).join(", ") })),
    ...ANIMATION_RESET_ONLY,
  ];
}

function expandAnimationRange(value: string): readonly ExpandedDeclaration[] | null {
  const wide = value.trim().toLowerCase();
  if (CSS_WIDE_VALUES.has(wide)) return ANIMATION_RANGE_LONGHANDS.map(property => ({ property, value: wide }));
  const starts: string[] = [];
  const ends: string[] = [];
  for (const part of splitCssAtTopLevel(value, ",")) {
    const tokens = splitCssAtTopLevel(part.trim().toLowerCase(), /\s/).filter(Boolean);
    if (tokens.length === 0) return null;
    const named = isAnimationRangeName(tokens[0]!);
    const length = named && tokens[1] !== undefined && parseAnimationRangeList(tokens[1]).ok && tokens[1] !== "normal" &&
      !isAnimationRangeName(tokens[1]) ? 2 : 1;
    const start = parseAnimationRangeList(tokens.slice(0, length).join(" "));
    const end = parseAnimationRangeList(tokens.length > length ? tokens.slice(length).join(" ") : named ? tokens[0]! : "normal", true);
    if (!start.ok || !end.ok) return null;
    starts.push(start.value);
    ends.push(end.value);
  }
  return [{ property: ANIMATION_RANGE_LONGHANDS[0], value: starts.join(", ") },
    { property: ANIMATION_RANGE_LONGHANDS[1], value: ends.join(", ") }];
}

function expandNamedTimeline(value: string, view: boolean): readonly ExpandedDeclaration[] | null {
  const properties = view ? VIEW_TIMELINE_LONGHANDS : SCROLL_TIMELINE_LONGHANDS;
  const wide = value.trim().toLowerCase();
  if (CSS_WIDE_VALUES.has(wide)) return properties.map(property => ({ property, value: wide }));
  const names: string[] = [], axes: string[] = [], insets: string[] = [];
  for (const part of splitCssAtTopLevel(value, ",")) {
    const tokens = splitCssAtTopLevel(part.trim(), /\s/).filter(Boolean);
    const name = tokens.length === 0 ? null : timelineName(tokens[0]!);
    if (name === null) return null;
    const rest = tokens.slice(1);
    if (view) {
      const timeline = parseCssAnimationTimeline(`view(${rest.join(" ")})`);
      if (timeline?.kind !== "view") return null;
      const inset = parseViewTimelineInsetList(timeline.insets.join(" ") || "auto");
      if (!inset.ok) return null;
      axes.push(timeline.axis);
      insets.push(inset.value);
    } else {
      if (rest.length > 1 || rest.length === 1 && !/^(?:block|inline|x|y)$/i.test(rest[0]!)) return null;
      axes.push(rest[0]?.toLowerCase() ?? "block");
    }
    names.push(name);
  }
  const values = [names, axes, insets];
  return properties.map((property, index) => ({ property, value: values[index]!.join(", ") }));
}
const LIST_STYLE_LONGHANDS = ["list-style-position", "list-style-image", "list-style-type"] as const;
const FONT_LONGHANDS = [
  "font-style", "font-variant", "font-weight", "font-stretch", "font-size", "line-height", "font-family",
  "font-feature-settings", "font-kerning", "font-optical-sizing", "font-size-adjust", "font-variation-settings",
  "font-variant-caps", "font-variant-ligatures", "font-variant-numeric", "font-variant-east-asian",
  "font-variant-alternates", "font-variant-position",
];
const BACKGROUND_LONGHANDS = ["background-image", "background-position", "background-size", "background-repeat",
  "background-attachment", "background-origin", "background-clip", "background-color"];
const MASK_LONGHANDS = ["mask-image", "mask-position", "mask-size", "mask-repeat", "mask-origin", "mask-clip"];

function borderLonghands(edges: readonly string[], components: readonly string[] = BORDER_COMPONENTS): string[] {
  return edges.flatMap((edge) => components.map((component) => `border-${edge}-${component}`));
}

function expandBorderSides(edges: readonly string[]): ShorthandExpander {
  return (value) => {
    const lower = value.trim().toLowerCase();
    if (CSS_WIDE_VALUES.has(lower)) return borderLonghands(edges).map((property) => ({ property, value: lower }));
    const toks = tokens(value);
    if (toks.length === 0 || toks.length > 3) return null;
    const values: Partial<Record<(typeof BORDER_COMPONENTS)[number], string>> = {};
    for (const tok of toks) {
      const classified = classifyBorderToken(tok);
      if (classified === null || values[classified.kind] !== undefined) return null;
      values[classified.kind] = classified.value;
    }
    return edges.flatMap((edge) => [
      { property: `border-${edge}-width`, value: values.width ?? "medium" },
      { property: `border-${edge}-style`, value: values.style ?? "none" },
      { property: `border-${edge}-color`, value: values.color ?? "currentcolor" },
    ]);
  };
}

const BORDER_SHORTHAND_EDGES: Readonly<Record<string, readonly string[]>> = {
  border: BORDER_EDGES,
  "border-top": ["top"],
  "border-right": ["right"],
  "border-bottom": ["bottom"],
  "border-left": ["left"],
  "border-block": ["block-start", "block-end"],
  "border-inline": ["inline-start", "inline-end"],
  "border-block-start": ["block-start"],
  "border-block-end": ["block-end"],
  "border-inline-start": ["inline-start"],
  "border-inline-end": ["inline-end"],
};
const BORDER_EDGE_SHORTHANDS: Readonly<Record<string, { edges: readonly string[]; component: string }>> = {
  "border-color": { edges: BORDER_EDGES, component: "color" },
  "border-style": { edges: BORDER_EDGES, component: "style" },
  "border-block-color": { edges: ["block-start", "block-end"], component: "color" },
  "border-block-style": { edges: ["block-start", "block-end"], component: "style" },
  "border-inline-color": { edges: ["inline-start", "inline-end"], component: "color" },
  "border-inline-style": { edges: ["inline-start", "inline-end"], component: "style" },
};
export const BORDER_SHORTHAND_NAMES = [...Object.keys(BORDER_SHORTHAND_EDGES), ...Object.keys(BORDER_EDGE_SHORTHANDS)];

export function serializeBorderShorthand(property: string, values: readonly string[]): string | null {
  if (values.length === 0 || values.some((value) => value === "")) return null;
  if (values.every((value) => value === values[0]) && CSS_WIDE_VALUES.has(values[0]!)) return values[0]!;
  if (Object.hasOwn(BORDER_EDGE_SHORTHANDS, property)) {
    if (values.some((value) => CSS_WIDE_VALUES.has(value))) return null;
    const sides = [...values];
    if (sides.length === 4 && sides[3] === sides[1]) sides.pop();
    if (sides.length === 3 && sides[2] === sides[0]) sides.pop();
    if (sides.length === 2 && sides[1] === sides[0]) sides.pop();
    return sides.join(" ");
  }
  const [width, style, color] = values;
  if (values.some((value, index) => value !== values[index % 3])) return null;
  if (style === "none" && width === "medium" && color === "currentcolor") return "none";
  return [width === "medium" ? "" : width, style, color === "currentcolor" ? "" : color].filter(Boolean).join(" ");
}

export const LINE_SHORTHAND_NAMES = [...BORDER_SHORTHAND_NAMES, "outline"];

const BOX_SHORTHANDS: Readonly<Record<string, readonly string[]>> = {
  margin: ["margin-top", "margin-right", "margin-bottom", "margin-left"],
  padding: ["padding-top", "padding-right", "padding-bottom", "padding-left"],
  inset: ["top", "right", "bottom", "left"],
  size: ["width", "height"],
  "min-size": ["min-width", "min-height"],
  "max-size": ["max-width", "max-height"],
  "overscroll-behavior": ["overscroll-behavior-x", "overscroll-behavior-y"],
  ...Object.fromEntries(["margin", "padding", "inset"].flatMap((stem) => ["block", "inline"].map((axis) => {
    const name = `${stem}-${axis}`;
    return [name, [`${name}-start`, `${name}-end`]];
  }))),
};

export function boxShorthandLonghands(property: string): readonly string[] | undefined {
  return Object.hasOwn(BOX_SHORTHANDS, property) ? BOX_SHORTHANDS[property] : undefined;
}

export function serializeBoxShorthand(values: readonly string[]): string | null {
  if ((values.length !== 2 && values.length !== 4) || values.some((value) => value === "")) return null;
  if (values.every((value) => value === values[0])) return values[0]!;
  if (values.some((value) => CSS_WIDE_VALUES.has(value))) return null;
  if (values.length === 2 || values[1] !== values[3]) return values.join(" ");
  return values[0] === values[2] ? values.slice(0, 2).join(" ") : values.slice(0, 3).join(" ");
}

export function serializeLineShorthand(property: string, values: readonly string[], computed = false): string | null {
  if (property !== "outline") return serializeBorderShorthand(property, values);
  if (values.length !== OUTLINE_LONGHANDS.length || values.some((value) => value === "")) return null;
  if (values.every((value) => value === values[0]) && CSS_WIDE_VALUES.has(values[0]!)) return values[0]!;
  const [color, style, width] = values;
  const specified = (computed ? values : [width!, style!, color!]).filter((value) => value !== "initial");
  return specified.some((value) => CSS_WIDE_VALUES.has(value)) ? null : specified.join(" ");
}

function expandOutline(value: string): readonly ExpandedDeclaration[] | null {
  const lower = value.trim().toLowerCase();
  if (CSS_WIDE_VALUES.has(lower)) return OUTLINE_LONGHANDS.map((property) => ({ property, value: lower }));
  const parts = tokens(value);
  if (parts.length === 0 || parts.length > OUTLINE_LONGHANDS.length) return null;
  const found = new Map<string, string>();
  for (const part of parts) {
    const property = OUTLINE_LONGHANDS.find((name) => parsePropertyValue(name, part).ok);
    if (property === undefined || found.has(property)) return null;
    found.set(property, part);
  }
  return OUTLINE_LONGHANDS.map((property) => ({ property, value: found.get(property) ?? "initial" }));
}

// ---------------------------------------------------------------------------
// Logical shorthands (CSS Logical §4): expand into LOGICAL longhands —
// `margin-block: a b` → margin-block-start + margin-block-end. The cascade
// then maps the logical names onto physical ones per the element's
// writing-mode (RFC 0025), so source order stays honest.
// ---------------------------------------------------------------------------

/**
 * `inset` / `margin`: a 1-to-4 edge list. Each token is a length or `auto`.
 * `inset` expands to the physical sides; `margin` expands to its longhands
 * so one side can override the shorthand.
 */
function expandBoxEdges(
  topName: string,
  rightName: string,
  bottomName: string,
  leftName: string,
  accepts?: (value: string) => boolean,
): ShorthandExpander {
  return (value: string): readonly ExpandedDeclaration[] | null => {
    const parts = tokens(value);
    if (parts.length < 1 || parts.length > 4) return null;
    const keyword = value.trim().toLowerCase();
    if (CSS_WIDE_VALUES.has(keyword)) {
      return [topName, rightName, bottomName, leftName].map((property) => ({ property, value: keyword }));
    }
    if (!parts.every(accepts ?? ((part) => parsePropertyValue(topName, part).ok))) return null;
    const top = parts[0]!;
    const right = parts[1] ?? top;
    const bottom = parts.length >= 3 ? parts[2]! : top;
    const left = parts.length === 4 ? parts[3]! : parts.length >= 2 ? right : top;
    return [
      { property: topName, value: top },
      { property: rightName, value: right },
      { property: bottomName, value: bottom },
      { property: leftName, value: left },
    ];
  };
}

/** `X-block|X-inline: <a> <b>?` → `X-{block|inline}-start` + `-end`. */
function expandLogicalPair(stem: string): ShorthandExpander {
  return expandPropertyPair(`${stem}-start`, `${stem}-end`);
}

function expandPropertyPair(startProperty: string, endProperty: string): ShorthandExpander {
  return (value: string): readonly ExpandedDeclaration[] | null => {
    const keyword = value.trim().toLowerCase();
    if (CSS_WIDE_VALUES.has(keyword)) {
      return [{ property: startProperty, value: keyword }, { property: endProperty, value: keyword }];
    }
    const parts = functionAwareTokens(value);
    if (parts.length === 0 || parts.length > 2) return null;
    const start = parts[0]!;
    const end = parts[1] ?? start;
    if (!parsePropertyValue(startProperty, start).ok || !parsePropertyValue(endProperty, end).ok) return null;
    return [{ property: startProperty, value: start }, { property: endProperty, value: end }];
  };
}

/** `border-{block|inline}-{width|style|color}` → start + end longhands. */
function expandBorderLogicalSuffix(axis: "block" | "inline", suffix: string): ShorthandExpander {
  return (value) => {
    const parts = tokens(value);
    if (parts.length === 0 || parts.length > 2) return null;
    const start = parts[0]!;
    const end = parts[1] ?? start;
    const cssWide = parts.length === 1 && CSS_WIDE_VALUES.has(start.toLowerCase());
    if (suffix === "color" && !cssWide && !parts.every((part) => parseCssColor(part).ok)) return null;
    if (suffix === "style" && !cssWide && !parts.every((part) => LINE_STYLES.has(part.toLowerCase()))) return null;
    return [
      { property: `border-${axis}-start-${suffix}`, value: start },
      { property: `border-${axis}-end-${suffix}`, value: end },
    ];
  };
}

/**
 * Expand `flex: <grow> <shrink>? <basis>?` into flex-grow, flex-shrink, flex-basis.
 *
 * Spec (CSS Flexbox §1.1): `flex: none` → `0 0 auto`; a single number → grow
 * (shrink=1, basis=0%); two numbers → grow + shrink (basis=0%); a number then a
 * width → grow + basis; `auto` → `1 1 auto`; initial → `0 1 auto`.
 */
function expandFlex(value: string): readonly ExpandedDeclaration[] | null {
  const toks = tokens(value);
  if (toks.length === 0 || toks.length > 3) return null;

  // Special keyword forms.
  const single = toks[0]!.toLowerCase();
  if (toks.length === 1) {
    if (single === "none") {
      return [
        { property: "flex-grow", value: "0" },
        { property: "flex-shrink", value: "0" },
        { property: "flex-basis", value: "auto" },
      ];
    }
    if (single === "auto") {
      return [
        { property: "flex-grow", value: "1" },
        { property: "flex-shrink", value: "1" },
        { property: "flex-basis", value: "auto" },
      ];
    }
    if (single === "initial") {
      return [
        { property: "flex-grow", value: "0" },
        { property: "flex-shrink", value: "1" },
        { property: "flex-basis", value: "auto" },
      ];
    }
  }

  let grow: string | null = null;
  let shrink: string | null = null;
  let basis: string | null = null;

  for (const tok of toks) {
    // A bare number, or a unitless calc(), is grow then shrink. A third number
    // is not a basis (`flex: 1 2 calc(0)` is invalid).
    const numeric = /^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(tok) || isUnitlessCalc(tok);
    if (numeric) {
      // A bare 0 after grow and shrink is a <length> basis (`flex: 1 2 0`).
      // Any other third number (`flex: 2 3 4`, `flex: 1 2 calc(0)`) is invalid.
      if (grow !== null && shrink !== null && basis === null && /^0(?:\.0+)?$/.test(tok)) {
        basis = tok;
      } else if (grow === null) {
        grow = tok;
      } else if (shrink === null) {
        shrink = tok;
      } else {
        return null;
      }
    } else {
      if (basis !== null) return null;
      basis = tok;
    }
  }

  // Defaults per spec.
  if (grow === null) grow = "1"; // `flex: <basis>` → grow=1
  if (shrink === null) shrink = "1";
  if (basis === null) basis = "0%"; // grow/shrink without basis → 0%

  return [
    { property: "flex-grow", value: grow },
    { property: "flex-shrink", value: shrink },
    { property: "flex-basis", value: basis },
  ];
}

const FLEX_FLOW_DIRECTION = new Set(["row", "row-reverse", "column", "column-reverse"]);
const FLEX_FLOW_WRAP = new Set(["nowrap", "wrap", "wrap-reverse", "balance"]);

/** `flex-flow: <flex-direction> || <flex-wrap>`. A missing side stays at its initial. */
function expandFlexFlow(value: string): readonly ExpandedDeclaration[] | null {
  const toks = tokens(value).map((tok) => tok.toLowerCase());
  if (toks.length < 1 || toks.length > 2) return null;
  let direction: string | null = null;
  let wrap: string | null = null;
  for (const tok of toks) {
    if (direction === null && FLEX_FLOW_DIRECTION.has(tok)) direction = tok;
    else if (wrap === null && FLEX_FLOW_WRAP.has(tok)) wrap = tok;
    else return null;
  }
  if (direction === null && wrap === null) return null;
  return [
    { property: "flex-direction", value: direction ?? "row" },
    { property: "flex-wrap", value: wrap ?? "nowrap" },
  ];
}

/** Longhands a shorthand resets. Absent when `property` is not one of these. */
export function shorthandLonghands(property: string): readonly string[] | null {
  const box = boxShorthandLonghands(property);
  if (box !== undefined) return box;
  const borderEdges = Object.hasOwn(BORDER_SHORTHAND_EDGES, property) ? BORDER_SHORTHAND_EDGES[property] : undefined;
  if (borderEdges !== undefined) return borderLonghands(borderEdges);
  const edgeShorthand = Object.hasOwn(BORDER_EDGE_SHORTHANDS, property) ? BORDER_EDGE_SHORTHANDS[property] : undefined;
  if (edgeShorthand !== undefined) return borderLonghands(edgeShorthand.edges, [edgeShorthand.component]);
  switch (property) {
    case "outline":
      return OUTLINE_LONGHANDS;
    case "text-decoration":
      return TEXT_DECORATION_LONGHANDS;
    case "transition":
      return TRANSITION_LONGHANDS;
    case "animation":
      return [...ANIMATION_LONGHANDS, ...ANIMATION_RESET_ONLY.map(({ property }) => property)];
    case "animation-range":
      return ANIMATION_RANGE_LONGHANDS;
    case "scroll-timeline":
      return SCROLL_TIMELINE_LONGHANDS;
    case "view-timeline":
      return VIEW_TIMELINE_LONGHANDS;
    case "white-space":
      return WHITE_SPACE_LONGHANDS;
    case "text-wrap":
      return TEXT_WRAP_LONGHANDS;
    case "scroll-margin":
      return SCROLL_MARGIN_LONGHANDS;
    case "scroll-padding":
      return SCROLL_PADDING_LONGHANDS;
    case "flex":
      return ["flex-grow", "flex-shrink", "flex-basis"];
    case "flex-flow":
      return ["flex-direction", "flex-wrap"];
    case "gap":
    case "grid-gap":
      return ["row-gap", "column-gap"];
    case "grid-row-gap":
      return ["row-gap"];
    case "grid-column-gap":
      return ["column-gap"];
    case "grid":
      return [
        "grid-template-rows",
        "grid-template-columns",
        "grid-template-areas",
        "grid-auto-rows",
        "grid-auto-columns",
        "grid-auto-flow",
      ];
    case "grid-template":
      return ["grid-template-rows", "grid-template-columns", "grid-template-areas"];
    case "grid-area":
      return ["grid-row-start", "grid-column-start", "grid-row-end", "grid-column-end"];
    case "grid-column":
      return ["grid-column-start", "grid-column-end"];
    case "grid-row":
      return ["grid-row-start", "grid-row-end"];
    case "font-synthesis":
      return FONT_SYNTHESIS_COMPONENTS.map((name) => `font-synthesis-${name}`);
    case "font":
      return FONT_LONGHANDS;
    case "list-style":
      return LIST_STYLE_LONGHANDS;
    case "background":
      return BACKGROUND_LONGHANDS;
    case "mask":
      return MASK_LONGHANDS;
    case "-webkit-mask-image":
      return ["mask-image"];
    case "-webkit-box-decoration-break":
      return ["box-decoration-break"];
    default:
      return null;
  }
}

export function serializeListStyle(position: string, image: string, type: string): string | null {
  const values = [position, image, type];
  if (values.some((value) => value === "")) return null;
  if (values.some((value) => CSS_WIDE_VALUES.has(value))) {
    return values.every((value) => value === position) ? position : null;
  }
  return [
    position === "outside" && type !== "inside" && type !== "outside" ? "" : position,
    image === "none" ? "" : image,
    type === "disc" ? "" : type,
  ].filter(Boolean).join(" ") || "outside";
}

function expandListStyle(value: string): readonly ExpandedDeclaration[] | null {
  const wide = value.trim().toLowerCase();
  if (CSS_WIDE_VALUES.has(wide)) return LIST_STYLE_LONGHANDS.map((property) => ({ property, value: wide }));
  const tokens = functionAwareTokens(value);
  if (tokens.length === 0 || tokens.length > 3) return null;
  let position: string | undefined;
  let image: string | undefined;
  let type: string | undefined;
  let none = 0;
  for (const token of tokens) {
    const lower = token.toLowerCase();
    if (lower === "none") {
      none += 1;
    } else if (position === undefined && (lower === "inside" || lower === "outside")) {
      position = lower;
    } else {
      const parsedType = parsePropertyValue("list-style-type", token);
      if (parsedType.ok) {
        if (type !== undefined) return null;
        type = parsedType.value as string;
      } else {
        const parsedImage = parsePropertyValue("list-style-image", token);
        if (!parsedImage.ok || image !== undefined) return null;
        image = parsedImage.value as string;
      }
    }
  }
  if (none > Number(image === undefined) + Number(type === undefined)) return null;
  const values = [position ?? "outside", image ?? "none", type ?? (none > 0 ? "none" : "disc")];
  return LIST_STYLE_LONGHANDS.map((property, index) => ({ property, value: values[index]! }));
}

/**
 * Specified `flex-flow` serialization. An initial longhand is omitted, except
 * that the all-initial value is `row` (not the empty string, and not `row nowrap`).
 */
export function serializeFlexFlow(direction: string, wrap: string): string {
  const dir = direction === "" ? "row" : direction;
  const wr = wrap === "" ? "nowrap" : wrap;
  if (wr === "nowrap") return dir;
  if (dir === "row") return wr;
  return `${dir} ${wr}`;
}

// ---------------------------------------------------------------------------
// border-color / border-style / border-width shorthands.
// These expand to the 4 per-edge longhands using the 1-to-4 edge expansion rules.
// ---------------------------------------------------------------------------

/** Parse a 1-to-4 token list into 4 edges per CSS shorthand rules. */
function expandEdgeTokens(toks: string[]): [string, string, string, string] | null {
  if (toks.length < 1 || toks.length > 4) return null;
  const [a, b = a, c = a, d = b] = toks;
  return [a!, b!, c!, d!];
}

/** Expand `border-color: <1-4 colors>` into 4 per-edge color longhands. */
function expandBorderColor(value: string): readonly ExpandedDeclaration[] | null {
  const toks = tokens(value);
  if (!(toks.length === 1 && CSS_WIDE_VALUES.has(toks[0]!.toLowerCase())) &&
      !toks.every((token) => parseCssColor(token).ok)) return null;
  const edges = expandEdgeTokens(toks);
  if (edges === null) return null;
  const [top, right, bottom, left] = edges;
  return [
    { property: "border-top-color", value: top },
    { property: "border-right-color", value: right },
    { property: "border-bottom-color", value: bottom },
    { property: "border-left-color", value: left },
  ];
}

/** Expand `border-style: <1-4 styles>` into 4 per-edge style longhands. */
function expandBorderStyle(value: string): readonly ExpandedDeclaration[] | null {
  const toks = tokens(value).map((token) => token.toLowerCase());
  if (!(toks.length === 1 && CSS_WIDE_VALUES.has(toks[0]!)) &&
      !toks.every((token) => LINE_STYLES.has(token))) return null;
  const edges = expandEdgeTokens(toks);
  if (edges === null) return null;
  const [top, right, bottom, left] = edges;
  return [
    { property: "border-top-style", value: top },
    { property: "border-right-style", value: right },
    { property: "border-bottom-style", value: bottom },
    { property: "border-left-style", value: left },
  ];
}

/** Expand `border-width: <1-4 widths>` into 4 per-edge width longhands. */
function expandBorderWidth(value: string): readonly ExpandedDeclaration[] | null {
  const toks = tokens(value);
  const edges = expandEdgeTokens(toks);
  if (edges === null) return null;
  const [top, right, bottom, left] = edges;
  return [
    { property: "border-top-width", value: top },
    { property: "border-right-width", value: right },
    { property: "border-bottom-width", value: bottom },
    { property: "border-left-width", value: left },
  ];
}


function expandGap(value: string): readonly ExpandedDeclaration[] | null {
  const toks = tokens(value);
  if (toks.length < 1 || toks.length > 2) return null;
  if (toks.length === 1 && CSS_WIDE_VALUES.has(toks[0]!)) {
    return [{ property: "row-gap", value: toks[0]! }, { property: "column-gap", value: toks[0]! }];
  }
  if (toks.some((token) => token.toLowerCase() !== "normal" && !parseNonnegativeLength(token).ok)) return null;
  const row = toks[0]!;
  const col = toks[1] ?? row;
  return [
    { property: "row-gap", value: row },
    { property: "column-gap", value: col },
  ];
}

function expandGridRowGap(value: string): readonly ExpandedDeclaration[] | null {
  const v = value.trim();
  if (!CSS_WIDE_VALUES.has(v) && v.toLowerCase() !== "normal" && !parseNonnegativeLength(v).ok) return null;
  return [{ property: "row-gap", value: v }];
}

function expandGridColumnGap(value: string): readonly ExpandedDeclaration[] | null {
  const v = value.trim();
  if (!CSS_WIDE_VALUES.has(v) && v.toLowerCase() !== "normal" && !parseNonnegativeLength(v).ok) return null;
  return [{ property: "column-gap", value: v }];
}

// ---------------------------------------------------------------------------
// font-variant shorthand (RFC 0006): tokens route to the five longhands.
// Functional notations (`styleset(1, 2)`) carry inner whitespace → tokenize
// with parenthesis awareness.
// ---------------------------------------------------------------------------

/** Split on whitespace NOT inside parentheses. */
function functionAwareTokens(value: string): string[] {
  return splitCssAtTopLevel(value, /[\t\n\r\f ]/).filter(Boolean);
}

const VARIANT_LIGATURE_KEYS = new Set([
  "common-ligatures", "no-common-ligatures", "discretionary-ligatures",
  "no-discretionary-ligatures", "historical-ligatures", "no-historical-ligatures",
  "contextual", "no-contextual",
]);
const VARIANT_CAPS_KEYS = new Set([
  "small-caps", "all-small-caps", "petite-caps", "all-petite-caps", "unicase", "titling-caps",
]);
const VARIANT_NUMERIC_KEYS = new Set([
  "lining-nums", "oldstyle-nums", "proportional-nums", "tabular-nums",
  "diagonal-fractions", "stacked-fractions", "ordinal", "slashed-zero",
]);
const VARIANT_EAST_ASIAN_KEYS = new Set([
  "jis78", "jis83", "jis90", "jis04", "simplified", "traditional",
  "full-width", "proportional-width", "ruby",
]);
const VARIANT_POSITION_KEYS = new Set(["sub", "sup"]);
const VARIANT_ALTERNATE_FNS = /^(stylistic|styleset|character-variant|swash|ornaments|annotation)\(.*\)$/is;

/**
 * Expand `font-variant: <tokens>` → the five `font-variant-*` longhands.
 * `normal` resets every longhand; `none` disables ligatures only (spec: all
 * other longhands get `normal`).
 */
function expandFontVariant(value: string): readonly ExpandedDeclaration[] | null {
  const toks = functionAwareTokens(value.trim().toLowerCase());
  if (toks.length === 0) return null;
  if (toks.length === 1 && toks[0] === "normal") {
    return [
      { property: "font-variant-ligatures", value: "normal" },
      { property: "font-variant-caps", value: "normal" },
      { property: "font-variant-numeric", value: "normal" },
      { property: "font-variant-east-asian", value: "normal" },
      { property: "font-variant-position", value: "normal" },
      { property: "font-variant-alternates", value: "normal" },
    ];
  }
  if (toks.length === 1 && toks[0] === "none") {
    return [{ property: "font-variant-ligatures", value: "none" }];
  }
  const bucket = new Map<string, string[]>();
  for (const tok of toks) {
    const prop = VARIANT_LIGATURE_KEYS.has(tok)
      ? "font-variant-ligatures"
      : VARIANT_CAPS_KEYS.has(tok)
        ? "font-variant-caps"
        : VARIANT_NUMERIC_KEYS.has(tok)
          ? "font-variant-numeric"
          : VARIANT_EAST_ASIAN_KEYS.has(tok)
            ? "font-variant-east-asian"
            : VARIANT_POSITION_KEYS.has(tok)
              ? "font-variant-position"
              : tok === "historical-forms" || VARIANT_ALTERNATE_FNS.test(tok)
                ? "font-variant-alternates"
                : null;
    if (prop === null) return null; // an unknown token invalidates the whole value.
    const list = bucket.get(prop) ?? [];
    list.push(tok);
    bucket.set(prop, list);
  }
  const out: ExpandedDeclaration[] = [];
  for (const [prop, list] of bucket) {
    out.push({ property: prop, value: list.join(" ") });
  }
  return out;
}

// ---------------------------------------------------------------------------
// `background` — the layered shorthand (RFC 0008). Each comma layer carries
// `[ <bg-image> || <position> [ / <bg-size> ]? || <repeat> || <attachment> ||
// <box>{1,2} ]`; only the FINAL layer may also carry `<bg-color>`.
// ---------------------------------------------------------------------------

const BG_REPEAT_KEYS = new Set(["repeat", "repeat-x", "repeat-y", "no-repeat", "space", "round"]);
const BG_ATTACHMENT_KEYS = new Set(["scroll", "fixed", "local"]);
const BG_BOX_KEYS = new Set(["border-box", "padding-box", "content-box"]);
const MASK_BOX_KEYS = new Set([...BG_BOX_KEYS, "fill-box", "stroke-box", "view-box"]);

/** Split on top-level commas (paren-aware). */
function commaSplit(value: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") depth = Math.max(0, depth - 1);
    else if (ch === "," && depth === 0) {
      out.push(value.slice(start, i).trim());
      start = i + 1;
    }
  }
  out.push(value.slice(start).trim());
  return out.filter((s) => s.length > 0);
}

/** `url(...)`, `rgb(...)` etc. or `#hex` or a named color → layer color token. */
function isColorToken(t: string): boolean {
  return (
    t.startsWith("#") ||
    /^light-dark\(/i.test(t) ||
    /^(rgb|hsl|hwb|lab|lch|oklab|oklch|color)a?\(/i.test(t) ||
    parseCssColor(t).ok
  );
}

/**
 * Expand `background: <layer>[, <layer>]*` into the longhand lists. Position
 * and size share a `/`; box keywords go origin→clip in order; a color is legal
 * only in the final layer. Any unparseable layer → `null` (the declaration is
 * dropped, matching invalid-value recovery).
 */
function expandBackground(value: string, mask = false): readonly ExpandedDeclaration[] | null {
  const wide = value.trim().toLowerCase();
  if (!mask && CSS_WIDE_VALUES.has(wide)) {
    return BACKGROUND_LONGHANDS.map((property) => ({ property, value: wide }));
  }
  if (!mask && /^#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(value)) {
    return [
      { property: "background-image", value: "none" }, { property: "background-position", value: "0% 0%" },
      { property: "background-size", value: "auto" }, { property: "background-repeat", value: "repeat" },
      { property: "background-attachment", value: "scroll" }, { property: "background-origin", value: "padding-box" },
      { property: "background-clip", value: "border-box" }, { property: "background-color", value },
    ];
  }
  const layers = commaSplit(value);
  if (layers.length === 0) return null;
  const images: string[] = [];
  const positions: string[] = [];
  const sizesOut: string[] = [];
  const repeats: string[] = [];
  const attachments: string[] = [];
  const origins: string[] = [];
  const clips: string[] = [];
  let color: string | null = null;
  for (let li = 0; li < layers.length; li += 1) {
    const last = li === layers.length - 1;
    const toks = functionAwareTokens(layers[li]!);
    if (toks.length === 0) return null;
    let image: string | null = null;
    const pos: string[] = [];
    const size: string[] = [];
    const rep: string[] = [];
    const box: string[] = [];
    let attach: string | null = null;
    let slash = false;
    let noClip = false;
    for (const tok of toks) {
      if (tok === "/") { slash = true; continue; }
      const lower = tok.toLowerCase();
      if (
        lower === "none" ||
        /^url\(/i.test(tok) ||
        /^(?:-webkit-)?image-set\(/i.test(tok) ||
        /^(linear-gradient|radial-gradient|conic-gradient|repeating-linear-gradient|repeating-radial-gradient|repeating-conic-gradient)\(/i.test(tok)
      ) {
        if (image !== null) return null;
        image = tok;
        continue;
      }
      if (isColorToken(tok)) {
        if (mask || !last || color !== null) return null;
        color = tok;
        continue;
      }
      if (BG_REPEAT_KEYS.has(lower)) { rep.push(lower); continue; }
      if (BG_ATTACHMENT_KEYS.has(lower)) {
        if (mask || attach !== null) return null;
        attach = lower;
        continue;
      }
      if ((mask ? MASK_BOX_KEYS : BG_BOX_KEYS).has(lower)) { box.push(lower); continue; }
      if (mask && lower === "no-clip") {
        if (noClip) return null;
        noClip = true;
        continue;
      }
      // `pos / size` may arrive glued inside one token ("center/cover").
      const parts = tok.split("/");
      if (parts.length > 2) return null;
      const [posPart, sizePart] = parts;
      if (posPart !== undefined && posPart !== "") {
        (slash ? size : pos).push(posPart);
      }
      if (sizePart !== undefined && sizePart !== "") {
        slash = true;
        size.push(sizePart);
      }
    }
    if (size.length > 0 && pos.length === 0) return null; // size without position is invalid
    if (mask && box.length > (noClip ? 1 : 2)) return null;
    images.push(image ?? "none");
    positions.push(pos.length > 0 ? pos.join(" ") : "0% 0%");
    sizesOut.push(size.length > 0 ? size.join(" ") : "auto");
    repeats.push(rep.length > 0 ? rep.join(" ") : "repeat");
    attachments.push(attach ?? "scroll");
    origins.push(box[0] ?? (mask ? "border-box" : "padding-box"));
    clips.push(noClip ? "no-clip" : box[1] ?? box[0] ?? "border-box");
  }
  const out: ExpandedDeclaration[] = [
    { property: "background-image", value: images.join(", ") },
    { property: "background-position", value: positions.join(", ") },
    { property: "background-size", value: sizesOut.join(", ") },
    { property: "background-repeat", value: repeats.join(", ") },
    { property: "background-attachment", value: attachments.join(", ") },
    { property: "background-origin", value: origins.join(", ") },
    { property: "background-clip", value: clips.join(", ") },
  ];
  if (!mask) out.push({ property: "background-color", value: color ?? "transparent" });
  return out;
}

function expandMask(value: string): readonly ExpandedDeclaration[] | null {
  const wide = value.trim().toLowerCase();
  if (CSS_WIDE_VALUES.has(wide)) return MASK_LONGHANDS.map((property) => ({ property, value: wide }));
  const layers = expandBackground(value, true);
  if (layers === null) return null;
  return layers.flatMap(({ property, value }) => {
    const name = property.replace(/^background-/, "mask-");
    return MASK_LONGHANDS.includes(name) ? [{ property: name, value }] : [];
  });
}

// ---------------------------------------------------------------------------
// `font` shorthand (CSS Fonts §2.1).
//
//   font: [ <style> || <variant> || <weight> || <stretch> ]? <size> [ / <line-height> ]? <family>
//
// Omitted sub-properties reset to their initial values. `font-weight` is
// emitted as an integer because that longhand's grammar does not accept the
// `normal` / `bold` keywords. System-font keywords stay unexpanded.
// ---------------------------------------------------------------------------

const FONT_SYSTEM = new Set([
  "caption", "icon", "menu", "message-box", "small-caption", "status-bar",
]);
const FONT_STRETCHES = new Set([
  "ultra-condensed", "extra-condensed", "condensed", "semi-condensed",
  "semi-expanded", "expanded", "extra-expanded", "ultra-expanded",
]);

function isFontSizeToken(token: string): boolean {
  if (token === "0") return true;
  return /^(?:[+-]?(?:\d+\.?\d*|\.\d+))(?:px|em|rem|ex|ch|ic|vw|vh|vmin|vmax|pt|pc|in|cm|mm|q|%)$/i.test(token);
}

/** `bold` → `700`. Relative keywords collapse to the same absolute stand-ins layout already uses. */
function fontWeightNumber(token: string): string | null {
  const lower = token.toLowerCase();
  if (lower === "normal" || lower === "lighter") return "400";
  if (lower === "bold" || lower === "bolder") return "700";
  if (/^[1-9]\d{0,2}$/.test(lower) || lower === "1000") {
    const n = Number(lower);
    if (n >= 1 && n <= 1000) return String(n);
  }
  return null;
}

/** Quote-aware tokens. `/` and `,` are their own tokens so `20px/1` splits. */
function fontTokens(value: string): string[] | null {
  const out: string[] = [];
  let i = 0;
  while (i < value.length) {
    const ch = value[i];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }
    if (ch === "\"" || ch === "'") {
      const start = i;
      i += 1;
      while (i < value.length && value[i] !== ch) i += 1;
      if (i >= value.length) return null;
      i += 1;
      out.push(value.slice(start, i));
      continue;
    }
    if (ch === "/" || ch === ",") {
      out.push(ch);
      i += 1;
      continue;
    }
    const start = i;
    let depth = 0;
    while (i < value.length) {
      const c = value[i];
      if (depth === 0 && (c === " " || c === "\t" || c === "\n" || c === "\r" || c === "\f" || c === "/" || c === ",")) break;
      if (c === "(") depth += 1;
      if (c === ")") depth -= 1;
      if (depth < 0) return null;
      i += 1;
    }
    if (depth !== 0) return null;
    out.push(value.slice(start, i));
  }
  return out;
}

function expandFont(value: string): readonly ExpandedDeclaration[] | null {
  const trimmed = value.trim();
  const cssWide = trimmed.toLowerCase();
  if (CSS_WIDE_VALUES.has(cssWide)) return FONT_LONGHANDS.map((property) => ({ property, value: cssWide }));
  if (trimmed === "" || FONT_SYSTEM.has(trimmed.toLowerCase())) return null;
  const toks = fontTokens(trimmed);
  if (toks === null || toks.length < 2) return null;

  let style: string | null = null;
  let variant: string | null = null;
  let weight: string | null = null;
  let stretch: string | null = null;
  let i = 0;
  while (i < toks.length && !isFontSizeToken(toks[i]!)) {
    const tok = toks[i]!;
    const lower = tok.toLowerCase();
    if (lower === "normal") {
      i += 1;
      continue;
    }
    if ((lower === "italic" || lower === "oblique") && style === null) {
      style = lower;
      i += 1;
      if (lower === "oblique" && fontObliqueAngle(toks[i] ?? "") !== undefined) {
        style += ` ${toks[i]!}`;
        i += 1;
      }
      continue;
    }
    if (lower === "small-caps" && variant === null) {
      variant = "small-caps";
      i += 1;
      continue;
    }
    const asWeight = fontWeightNumber(tok);
    if (asWeight !== null && weight === null) {
      weight = asWeight;
      i += 1;
      continue;
    }
    if (FONT_STRETCHES.has(lower) && stretch === null) {
      stretch = lower;
      i += 1;
      continue;
    }
    return null;
  }
  if (i >= toks.length || !isFontSizeToken(toks[i]!)) return null;
  const size = toks[i]!;
  i += 1;
  let lineHeight: string | null = null;
  if (i < toks.length && toks[i] === "/") {
    i += 1;
    const lh = toks[i];
    if (lh === undefined || !parseLineHeight(lh).ok) return null;
    lineHeight = lh;
    i += 1;
  }
  if (i >= toks.length) return null;
  let family = "";
  for (const tok of toks.slice(i)) {
    if (tok === ",") {
      family = family.replace(/\s*$/, "") + ", ";
    } else if (family === "" || family.endsWith(", ")) {
      family += tok;
    } else {
      family += ` ${tok}`;
    }
  }
  if (family.trim() === "" || family.endsWith(", ")) return null;

  return [
    { property: "font-style", value: style ?? "normal" },
    { property: "font-variant", value: variant ?? "normal" },
    { property: "font-weight", value: weight ?? "400" },
    { property: "font-stretch", value: stretch ?? "normal" },
    { property: "font-size", value: size },
    { property: "line-height", value: lineHeight ?? "normal" },
    { property: "font-family", value: family.trim() },
  ];
}

// ---------------------------------------------------------------------------
// The shorthand→expander table.
// ---------------------------------------------------------------------------

/** `text-decoration: <line> || <style> || <color>` (CSS Text Decor §3). The
 * line keywords may combine (`underline overline`); style/color are single
 * tokens. Resets all three longhands so a later shorthand fully overrides. */
function expandTextDecoration(value: string): readonly ExpandedDeclaration[] | null {
  const trimmed = value.trim();
  if (trimmed === "") return null;
  const wide = trimmed.toLowerCase();
  if (CSS_WIDE_VALUES.has(wide)) return TEXT_DECORATION_LONGHANDS.map(property => ({ property, value: wide }));
  const parts = tokens(trimmed);
  const lines: string[] = [];
  let style: string | null = null;
  let color: string | null = null;
  let thickness: string | null = null;
  for (const t of parts) {
    const lower = t.toLowerCase();
    if (parsePropertyValue("text-decoration-line", lower).ok) lines.push(lower);
    else if (style === null && parsePropertyValue("text-decoration-style", lower).ok) style = lower;
    else if (thickness === null && parsePropertyValue("text-decoration-thickness", t).ok) thickness = t;
    else if (color === null && parseCssColor(t).ok) color = t;
    else return null;
  }
  const line = parsePropertyValue("text-decoration-line", lines.length === 0 ? "none" : lines.join(" "));
  if (!line.ok || typeof line.value !== "string") return null;
  return [
    { property: "text-decoration-line", value: line.value },
    { property: "text-decoration-thickness", value: thickness ?? "auto" },
    { property: "text-decoration-style", value: style ?? "solid" },
    { property: "text-decoration-color", value: color ?? "currentcolor" },
  ];
}

export function serializeTextDecoration(values: readonly string[]): string | null {
  if (values.length !== 4 || values.some(value => value === "")) return null;
  if (values.some(value => CSS_WIDE_VALUES.has(value))) return values.every(value => value === values[0]) ? values[0]! : null;
  const defaults = ["none", "auto", "solid", "currentcolor"];
  return values.filter((value, index) => value !== defaults[index]).join(" ") || "none";
}

export const FONT_SYNTHESIS_COMPONENTS = ["weight", "style", "small-caps", "position"] as const;

function expandFontSynthesis(value: string): readonly ExpandedDeclaration[] | null {
  const lower = value.trim().toLowerCase();
  if (lower.includes("var(")) return null;
  if (/^(inherit|initial|unset|revert|revert-layer)$/.test(lower)) {
    return FONT_SYNTHESIS_COMPONENTS.map((name) => ({ property: `font-synthesis-${name}`, value: lower }));
  }
  const tokens = new Set(lower === "none" ? [] : lower.split(/\s+/));
  if ([...tokens].some((token) => !FONT_SYNTHESIS_COMPONENTS.some((name) => name === token)) ||
    lower !== "none" && lower.split(/\s+/).length !== tokens.size) return [];
  return FONT_SYNTHESIS_COMPONENTS.map((name) => ({
    property: `font-synthesis-${name}`, value: tokens.has(name) ? "auto" : "none",
  }));
}

const WHITE_SPACE_LONGHANDS = ["white-space-collapse", "text-wrap-mode", "white-space-trim"];
const TEXT_WRAP_LONGHANDS = ["text-wrap-mode", "text-wrap-style"];

function expandTextShorthand(
  input: string,
  names: readonly string[],
  components: (value: string) => readonly string[] | null,
): readonly ExpandedDeclaration[] | null {
  const value = input.trim().toLowerCase();
  if (/^(inherit|initial|unset|revert|revert-layer)$/.test(value)) {
    return names.map((property) => ({ property, value }));
  }
  const values = components(input);
  return values === null ? null : names.map((property, index) => ({ property, value: values[index]! }));
}

const SCROLL_MARGIN_LONGHANDS = ["scroll-margin-top", "scroll-margin-right", "scroll-margin-bottom", "scroll-margin-left"] as const;
const SCROLL_PADDING_LONGHANDS = ["scroll-padding-top", "scroll-padding-right", "scroll-padding-bottom", "scroll-padding-left"] as const;

const SHORTHAND_TABLE: Readonly<Record<string, ShorthandExpander>> = {
  outline: expandOutline,
  transition: expandTransition,
  animation: expandAnimation,
  "animation-range": expandAnimationRange,
  "scroll-timeline": value => expandNamedTimeline(value, false),
  "view-timeline": value => expandNamedTimeline(value, true),
  "white-space": (value) => expandTextShorthand(value, WHITE_SPACE_LONGHANDS, whiteSpaceComponents),
  "text-wrap": (value) => expandTextShorthand(value, TEXT_WRAP_LONGHANDS, textWrapComponents),
  "text-decoration": expandTextDecoration,
  ...Object.fromEntries(Object.entries(BORDER_SHORTHAND_EDGES).map(([property, edges]) => [property, expandBorderSides(edges)])),
  "border-block-width": expandBorderLogicalSuffix("block", "width"),
  "border-block-style": expandBorderLogicalSuffix("block", "style"),
  "border-block-color": expandBorderLogicalSuffix("block", "color"),
  "border-inline-width": expandBorderLogicalSuffix("inline", "width"),
  "border-inline-style": expandBorderLogicalSuffix("inline", "style"),
  "border-inline-color": expandBorderLogicalSuffix("inline", "color"),
  "margin-block": expandLogicalPair("margin-block"),
  "margin-inline": expandLogicalPair("margin-inline"),
  "padding-block": expandLogicalPair("padding-block"),
  "padding-inline": expandLogicalPair("padding-inline"),
  "inset-block": expandLogicalPair("inset-block"),
  "inset-inline": expandLogicalPair("inset-inline"),
  inset: expandBoxEdges("top", "right", "bottom", "left"),
  size: expandPropertyPair("width", "height"),
  "min-size": expandPropertyPair("min-width", "min-height"),
  "max-size": expandPropertyPair("max-width", "max-height"),
  margin: expandBoxEdges("margin-top", "margin-right", "margin-bottom", "margin-left"),
  padding: expandBoxEdges("padding-top", "padding-right", "padding-bottom", "padding-left"),
  "scroll-margin": expandBoxEdges(...SCROLL_MARGIN_LONGHANDS,
    (value) => parsePropertyValue("scroll-margin-top", value).ok),
  "scroll-padding": expandBoxEdges(...SCROLL_PADDING_LONGHANDS,
    (value) => parsePropertyValue("scroll-padding-top", value).ok),
  "overscroll-behavior": (value) => {
    const horizontal = "overscroll-behavior-x";
    const vertical = "overscroll-behavior-y";
    const wide = value.trim().toLowerCase();
    if (CSS_WIDE_VALUES.has(wide)) return [{ property: horizontal, value: wide }, { property: vertical, value: wide }];
    const parts = tokens(value).map((part) => part.toLowerCase());
    if (parts.length < 1 || parts.length > 2 || !parts.every((part) => parsePropertyValue(horizontal, part).ok &&
      !CSS_WIDE_VALUES.has(part))) return null;
    return [{ property: horizontal, value: parts[0]! }, { property: vertical, value: parts[1] ?? parts[0]! }];
  },
  "border-color": expandBorderColor,
  "border-style": expandBorderStyle,
  "border-width": expandBorderWidth,
  flex: expandFlex,
  "flex-flow": expandFlexFlow,
  grid: expandGrid,
  "grid-template": expandGridTemplate,
  "grid-area": expandGridArea,
  "grid-column": expandGridColumn,
  "grid-row": expandGridRow,
  gap: expandGap,
  "grid-gap": expandGap,
  "grid-row-gap": expandGridRowGap,
  "grid-column-gap": expandGridColumnGap,
  "font-variant": expandFontVariant,
  "font-synthesis": expandFontSynthesis,
  font: expandFont,
  "list-style": expandListStyle,
  background: expandBackground,
  "-webkit-line-clamp": (value: string) => [{ property: "line-clamp", value: value.trim().toLowerCase() === "none" ? "0" : value }],
  mask: expandMask,
  "-webkit-mask-image": (value: string) => [{ property: "mask-image", value }],
  "-webkit-box-decoration-break": (value: string) => {
    const token = value.trim().toLowerCase();
    return CSS_WIDE_VALUES.has(token) || parsePropertyValue("box-decoration-break", token).ok
      ? [{ property: "box-decoration-break", value: token }] : null;
  },
};

/**
 * If `property` is a shorthand, expand its `value` into longhand declarations.
 * Returns `null` for a non-shorthand (the caller keeps it as-is) or when the
 * shorthand value cannot be parsed (the caller treats it as no declaration,
 * matching the CSS parser's invalid-value-recovery behavior).
 */
export function expandShorthand(
  property: string,
  value: string,
): readonly ExpandedDeclaration[] | null {
  if (!Object.hasOwn(SHORTHAND_TABLE, property)) return null;
  const expander = SHORTHAND_TABLE[property];
  if (expander === undefined) {
    return null;
  }
  return expander(value);
}

/**
 * Expand all shorthands in a list of declarations, producing a new list where
 * every shorthand is replaced by its longhand declarations. Non-shorthand
 * declarations pass through unchanged. A shorthand whose value fails to expand
 * is dropped (matching CSS error recovery). Declaration order is preserved
 * (longhands from a shorthand appear in the shorthand's position, in the order
 * the expander emits them).
 *
 * The `important` flag and the cascade metadata (`specificity`, `seq`) are
 * carried through unchanged — the caller attaches them after expansion.
 */
export function expandDeclarations(
  decls: readonly Declaration[],
): readonly Declaration[] {
  if (Object.isFrozen(decls) && !decls.some(decl => Object.hasOwn(SHORTHAND_TABLE, decl.property))) return decls;
  const out: Declaration[] = [];
  const pushExpanded = (decl: Declaration): void => {
    if (/var\(/i.test(decl.value) && shorthandLonghands(decl.property) !== null) {
      out.push(decl);
      return;
    }
    const expanded = expandShorthand(decl.property, decl.value);
    if (expanded === null) {
      out.push(decl);
      return;
    }
    // A shorthand may emit another shorthand (`font` → `font-variant`).
    for (const e of expanded) {
      pushExpanded({ property: e.property, value: e.value, important: decl.important });
    }
  };
  for (const decl of decls) {
    pushExpanded(decl);
  }
  return out;
}
