/**
 * interpolate.ts — the value-interpolation core of CSS Transitions and the Web
 * Animations API (CSS Animations §3, web-animations-1 §4 "Animation effects").
 *
 * A real engine animates a property by, every frame, computing a value at some
 * progress `t ∈ [0,1]` between a `from` and a `to` computed value, where `t` is
 * the fraction of the active duration warped through a TIMING FUNCTION (easing).
 * Two irreducible mechanisms make that real:
 *
 *   1. {@link sampleEasing} — the CSS `<easing-function>`: `linear`, the named
 *      cubic-béziers (`ease`/`ease-in`/`ease-out`/`ease-in-out`), an arbitrary
 *      `cubic-bezier(x1,y1,x2,y2)` solved by Newton–Raphson with a bisection
 *      fallback (exactly Blink's `UnitBezier`), and `steps(n, position)`.
 *   2. {@link interpolateValue} — per-property value interpolation DISPATCHED ON
 *      DATA: every property's {@link CssPropertyDef} already carries an
 *      `animationType` (`discrete` → 50% flip; `by-computed-value` → numeric
 *      interpolation) and a `tsType` (`Px`, `Color`, `Edges<Px>`, `number`,
 *      `LengthOrAuto`, …) that selects the component interpolation. No
 *      per-property branch is hand-written; the generated table is the source.
 *
 * {@link interpolateStyle} ties them together: given two {@link ComputedStyle}s,
 * a set of properties, and a raw progress, it produces the interpolated style —
 * the value an animation tick (driven by `requestAnimationFrame`) installs.
 *
 * Pure and deterministic: identical inputs yield identical output (no clock, no
 * randomness), so the whole animation model is testable on a virtual clock.
 */
import type { Color, ComputedStyle, Edges, Px } from "@browser-engine/ir";
import { automaticTextDecorationInset, evaluateCalc, IDENTITY_MATRIX, isSpecifiedCalc, isSpecifiedLength, linearLengthPercentage, px, splitCssAtTopLevel, type CalcNode } from "@browser-engine/ir";
import { CSS_PROPERTIES } from "@browser-engine/generator";
import type { CssPropertyDef, LengthPercentagePairOrAuto } from "@browser-engine/generator";

/** Clamp `x` into the inclusive `[lo, hi]` range. */
function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

/** Scalar linear interpolation: `a` at `t=0`, `b` at `t=1`. */
function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

// ---------------------------------------------------------------------------
// Timing functions (CSS <easing-function>)
// ---------------------------------------------------------------------------

/** A parsed CSS easing function. */
export type Easing =
  | { readonly kind: "linear" }
  | { readonly kind: "cubic-bezier"; readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number }
  | { readonly kind: "steps"; readonly count: number; readonly position: StepPosition };

/** Where the jump happens for `steps()` (web-animations-1 §3.2). */
export type StepPosition = "start" | "end" | "jump-start" | "jump-end" | "jump-none" | "jump-both";

/** The named cubic-bézier keywords (CSS easing-1 §2). */
const NAMED_BEZIER: Record<string, readonly [number, number, number, number]> = {
  ease: [0.25, 0.1, 0.25, 1],
  "ease-in": [0.42, 0, 1, 1],
  "ease-out": [0, 0, 0.58, 1],
  "ease-in-out": [0.42, 0, 0.58, 1],
};

/**
 * Parse a CSS `<easing-function>`. Unknown / unsupported syntaxes are NOT
 * silently coerced — they throw, so a typo never quietly becomes `linear`.
 */
export function parseEasing(spec: string): Easing {
  const s = spec.trim().toLowerCase();
  if (s === "linear") return { kind: "linear" };
  if (s === "step-start") return { kind: "steps", count: 1, position: "start" };
  if (s === "step-end") return { kind: "steps", count: 1, position: "end" };
  const named = NAMED_BEZIER[s];
  if (named !== undefined) {
    return { kind: "cubic-bezier", x1: named[0], y1: named[1], x2: named[2], y2: named[3] };
  }
  const bezier = /^cubic-bezier\(\s*([^,]+),\s*([^,]+),\s*([^,]+),\s*([^)]+)\)$/.exec(s);
  if (bezier !== null) {
    const x1 = Number(bezier[1]);
    const y1 = Number(bezier[2]);
    const x2 = Number(bezier[3]);
    const y2 = Number(bezier[4]);
    if ([x1, y1, x2, y2].some((n) => !Number.isFinite(n))) {
      throw new Error(`invalid cubic-bezier arguments: ${spec}`);
    }
    // x must stay in [0,1] (a function of time); y is unconstrained (overshoot).
    if (x1 < 0 || x1 > 1 || x2 < 0 || x2 > 1) {
      throw new Error(`cubic-bezier x coordinates must be in [0,1]: ${spec}`);
    }
    return { kind: "cubic-bezier", x1, y1, x2, y2 };
  }
  const steps = /^steps\(\s*(\d+)\s*(?:,\s*([a-z-]+)\s*)?\)$/.exec(s);
  if (steps !== null) {
    const count = Number(steps[1]);
    const position = (steps[2] ?? "end") as StepPosition;
    if (!Number.isInteger(count) || count < 1) throw new Error(`steps() needs a positive integer: ${spec}`);
    const allowed: readonly StepPosition[] = ["start", "end", "jump-start", "jump-end", "jump-none", "jump-both"];
    if (!allowed.includes(position)) throw new Error(`invalid steps position: ${spec}`);
    if (position === "jump-none" && count < 2) throw new Error(`steps(n, jump-none) requires n ≥ 2: ${spec}`);
    return { kind: "steps", count, position };
  }
  throw new Error(`unsupported easing function: ${spec}`);
}

/**
 * Solve `bezier_x(s) = x` for the parameter `s`, then return `bezier_y(s)`.
 * Newton–Raphson (8 iters) with a bisection fallback — the algorithm Blink's
 * `UnitBezier::solve` uses. `p0=(0,0)`, `p3=(1,1)` are fixed.
 */
function solveCubicBezier(x1: number, y1: number, x2: number, y2: number, x: number): number {
  // Polynomial coefficients for the parametric bézier with fixed endpoints.
  const cx = 3 * x1;
  const bx = 3 * (x2 - x1) - cx;
  const ax = 1 - cx - bx;
  const cy = 3 * y1;
  const by = 3 * (y2 - y1) - cy;
  const ay = 1 - cy - by;
  const sampleX = (s: number): number => ((ax * s + bx) * s + cx) * s;
  const sampleY = (s: number): number => ((ay * s + by) * s + cy) * s;
  const sampleDX = (s: number): number => (3 * ax * s + 2 * bx) * s + cx;

  // Newton–Raphson from the identity guess.
  let s = x;
  for (let i = 0; i < 8; i++) {
    const xs = sampleX(s) - x;
    if (Math.abs(xs) < 1e-7) return sampleY(s);
    const d = sampleDX(s);
    if (Math.abs(d) < 1e-7) break;
    s -= xs / d;
  }
  // Bisection fallback (guaranteed convergence on the monotone-in-x domain).
  let lo = 0;
  let hi = 1;
  s = x;
  if (s < lo) return sampleY(lo);
  if (s > hi) return sampleY(hi);
  for (let i = 0; i < 32; i++) {
    const xs = sampleX(s);
    if (Math.abs(xs - x) < 1e-7) break;
    if (x > xs) lo = s;
    else hi = s;
    s = (lo + hi) / 2;
  }
  return sampleY(s);
}

/**
 * Warp a linear progress `t ∈ [0,1]` through `easing`, returning the eased
 * output progress (which a cubic-bézier may push outside `[0,1]`).
 */
export function sampleEasing(easing: Easing, t: number): number {
  const x = clamp(t, 0, 1);
  switch (easing.kind) {
    case "linear":
      return x;
    case "cubic-bezier":
      return solveCubicBezier(easing.x1, easing.y1, easing.x2, easing.y2, x);
    case "steps": {
      const { count, position } = easing;
      // The number of "jumps" and the floor/ceil rounding follow §3.2.
      let step = Math.floor(x * count);
      const before = position === "start" || position === "jump-start" || position === "jump-both";
      if (before) step += 1;
      // Exactly at t=1, never exceed the available steps.
      if (x === 1) step = position === "jump-none" ? count - 1 : count;
      const denom = position === "jump-none" ? count - 1 : position === "jump-both" ? count + 1 : count;
      return clamp(step / denom, 0, 1);
    }
  }
}

// ---------------------------------------------------------------------------
// Per-property value interpolation (dispatched on the data table's tsType)
// ---------------------------------------------------------------------------

function interpolateColor(a: Color, b: Color, t: number): Color {
  const alpha = clamp(lerp(a.a, b.a, t), 0, 1);
  if (alpha === 0) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: clamp(lerp(a.r * a.a, b.r * b.a, t) / alpha, 0, 255),
    g: clamp(lerp(a.g * a.a, b.g * b.a, t) / alpha, 0, 255),
    b: clamp(lerp(a.b * a.a, b.b * b.a, t) / alpha, 0, 255),
    a: alpha,
  };
}

/** Interpolate an `Edges<Px>` quad component-wise. */
function interpolateEdges(a: Edges<Px>, b: Edges<Px>, t: number): Edges<Px> {
  return {
    top: px(lerp(a.top, b.top, t)),
    right: px(lerp(a.right, b.right, t)),
    bottom: px(lerp(a.bottom, b.bottom, t)),
    left: px(lerp(a.left, b.left, t)),
  };
}

/** A property value is interpolable if both endpoints share an interpolable shape. */
function isColor(v: unknown): v is Color {
  return typeof v === "object" && v !== null && "r" in v && "g" in v && "b" in v && "a" in v;
}

function isEdges(v: unknown): v is Edges<Px> {
  return typeof v === "object" && v !== null && "top" in v && "right" in v && "bottom" in v && "left" in v;
}

/**
 * The discrete-flip rule (web-animations-1 §4.4): the `from` value holds for
 * `t < 0.5`, the `to` value from `t ≥ 0.5`.
 */
function discreteFlip<T>(from: T, to: T, t: number): T {
  return t < 0.5 ? from : to;
}

function lengthValue(value: unknown): CalcNode | null {
  if (typeof value === "number") return { type: "px", value };
  if (isSpecifiedLength(value)) return { type: "len", value: value.value, unit: value.unit };
  if (isSpecifiedCalc(value)) return value.ast;
  return null;
}

type LengthPair = Exclude<LengthPercentagePairOrAuto, "auto">;

function isLengthPair(value: unknown): value is LengthPair {
  return typeof value === "object" && value !== null && "horizontal" in value && "vertical" in value &&
    lengthValue(value.horizontal) !== null && lengthValue(value.vertical) !== null;
}

function lengthPair(value: unknown, fontSize: number): LengthPair | null {
  if (value === "auto") {
    const inset = px(automaticTextDecorationInset(fontSize));
    return { horizontal: inset, vertical: inset };
  }
  return isLengthPair(value) ? value : null;
}

function scaleLengthNode(node: CalcNode, factor: number): CalcNode {
  if (node.type === "px" || node.type === "len" || node.type === "num") {
    return { ...node, value: Number((node.value * factor).toPrecision(9)) };
  }
  if (node.type === "add" || node.type === "sub") {
    return { ...node, left: scaleLengthNode(node.left, factor), right: scaleLengthNode(node.right, factor) };
  }
  return factor === 1 ? node : { type: "mul", left: node, right: { type: "num", value: factor } };
}

function combineLengthPairComponent(from: LengthPair["horizontal"], to: LengthPair["horizontal"],
  a: number, b: number): LengthPair["horizontal"] {
  const left = scaleLengthNode(lengthValue(from)!, a);
  const right = scaleLengthNode(lengthValue(to)!, b);
  const result = (value: number): number => Number(value.toPrecision(9));
  if (left.type === "len" && right.type === "len" && left.unit === right.unit) {
    return { kind: "specified-length", value: result(left.value + right.value), unit: left.unit };
  }
  if (left.type === "px" && left.value === 0 && right.type === "len" ||
      right.type === "px" && right.value === 0 && left.type === "len") {
    const length = left.type === "len" ? left : right as Extract<CalcNode, { type: "len" }>;
    return { kind: "specified-length", value: length.value, unit: length.unit };
  }
  const ast: CalcNode = { type: "add", left, right };
  const terms = linearLengthPercentage(ast);
  if (terms !== null && terms.hasPercentage) {
    if (terms.pixels === 0) return { kind: "specified-length", value: result(terms.percentage), unit: "%" };
    return { kind: "specified-calc", ast: {
      type: "add", left: { type: "len", value: result(terms.percentage), unit: "%" },
      right: { type: "px", value: result(terms.pixels) },
    } };
  }
  const numeric = evaluateCalc(ast, () => null);
  return numeric === null ? { kind: "specified-calc", ast } : px(result(numeric));
}

function combineLengthPairs(from: unknown, to: unknown, a: number, b: number, fontSize: number): unknown {
  if (from === "auto" && to === "auto") return "auto";
  const first = lengthPair(from, fontSize);
  const last = lengthPair(to, fontSize);
  if (first === null || last === null) return null;
  return {
    horizontal: combineLengthPairComponent(first.horizontal, last.horizontal, a, b),
    vertical: combineLengthPairComponent(first.vertical, last.vertical, a, b),
  };
}

function isTransform(value: unknown): value is "none" | readonly number[] {
  return value === "none" || Array.isArray(value) && (value.length === 6 || value.length === 10) && value.every(Number.isFinite);
}

interface ScalarFilter {
  readonly name: string;
  readonly value: number;
  readonly unit: string;
  readonly identity: number;
}

function scalarFilters(text: unknown): ScalarFilter[] | null {
  if (typeof text !== "string") return null;
  if (text === "none") return [];
  const filters: ScalarFilter[] = [];
  for (const part of splitCssAtTopLevel(text, /\s/).filter(Boolean)) {
    const match = /^(blur|hue-rotate|brightness|contrast|grayscale|invert|opacity|saturate|sepia)\(\s*([+-]?(?:\d*\.\d+|\d+))([a-z%]*)\s*\)$/i.exec(part);
    if (match === null) return null;
    const name = match[1]!.toLowerCase();
    let value = Number(match[2]);
    let unit = match[3]!.toLowerCase();
    if (name === "blur") {
      if (unit !== "px" && (unit !== "" || value !== 0)) return null;
      unit = "px";
    } else if (name === "hue-rotate") {
      if (unit === "rad") value *= 180 / Math.PI;
      else if (unit === "turn") value *= 360;
      else if (unit === "grad") value *= 0.9;
      else if (unit !== "deg" && (unit !== "" || value !== 0)) return null;
      unit = "deg";
    } else {
      if (unit === "%") value /= 100;
      else if (unit !== "") return null;
      unit = "";
    }
    filters.push({ name, value, unit, identity: ["brightness", "contrast", "opacity", "saturate"].includes(name) ? 1 : 0 });
  }
  return filters;
}

function combineScalarFilters(from: unknown, to: unknown, combine: (a: ScalarFilter, b: ScalarFilter) => number): string | null {
  const first = scalarFilters(from);
  const last = scalarFilters(to);
  if (first === null || last === null) return null;
  const values: string[] = [];
  for (let index = 0; index < Math.max(first.length, last.length); index++) {
    const shape = first[index] ?? last[index]!;
    const identity = { ...shape, value: shape.identity };
    const a = first[index] ?? identity;
    const b = last[index] ?? identity;
    if (a.name !== b.name) return null;
    values.push(`${shape.name}(${Number(combine(a, b).toPrecision(8))}${shape.unit})`);
  }
  return values.join(" ") || "none";
}

export function composeAnimationValue(def: CssPropertyDef, underlying: unknown, value: unknown, operation: "add" | "accumulate", fontSize = 16): unknown {
  if (def.name === "filter" && typeof underlying === "string" && typeof value === "string") {
    if (underlying === "none") return value;
    if (value === "none") return underlying;
    return operation === "add" ? `${underlying} ${value}` :
      combineScalarFilters(underlying, value, (a, b) => a.value + b.value - a.identity) ?? value;
  }
  if (def.animationType !== "by-computed-value") return value;
  if (def.tsType === "LengthPercentagePairOrAuto") return combineLengthPairs(underlying, value, 1, 1, fontSize) ?? value;
  if (typeof underlying === "number" && typeof value === "number") return underlying + value;
  if (["Px", "LengthOrAuto", "LengthSizing", "DecorationThickness", 'Px | "normal"'].includes(def.tsType)) {
    const left = lengthValue(underlying);
    const right = lengthValue(value);
    if (left !== null && right !== null) return { kind: "specified-calc", ast: { type: "add", left, right } };
  }
  if (def.tsType === "Edges<Px>" && isEdges(underlying) && isEdges(value)) {
    return { top: px(underlying.top + value.top), right: px(underlying.right + value.right),
      bottom: px(underlying.bottom + value.bottom), left: px(underlying.left + value.left) };
  }
  return value;
}

function decompose(matrix: readonly number[]): readonly [number, number, number, number] | null {
  const [a, b, c, d] = matrix as readonly [number, number, number, number];
  const sx = Math.hypot(a, b);
  if (sx === 0) return null;
  const sy = (a * d - b * c) / sx;
  if (sy === 0) return null;
  return [sx, sy, (a * c + b * d) / (sx * sy), Math.atan2(b, a)];
}

function interpolateTransform(from: "none" | readonly number[], to: "none" | readonly number[], t: number): readonly number[] {
  const start = from === "none" ? IDENTITY_MATRIX : from;
  const end = to === "none" ? IDENTITY_MATRIX : to;
  const values = Array.from({ length: Math.max(start.length, end.length) }, (_, i) => lerp(start[i] ?? 0, end[i] ?? 0, t));
  if (start[1] === 0 && start[2] === 0 && end[1] === 0 && end[2] === 0) return values;
  const a = decompose(start);
  const b = decompose(end);
  if (a === null || b === null) return values;
  const angle = b[3] - a[3];
  const rotation = a[3] + (angle > Math.PI ? angle - 2 * Math.PI : angle < -Math.PI ? angle + 2 * Math.PI : angle) * t;
  const sx = lerp(a[0], b[0], t);
  const sy = lerp(a[1], b[1], t);
  const skew = lerp(a[2], b[2], t);
  const cos = Math.cos(rotation);
  const sin = Math.sin(rotation);
  return [cos * sx, sin * sx, (cos * skew - sin) * sy, (sin * skew + cos) * sy, ...values.slice(4)];
}

export function canInterpolateValue(def: CssPropertyDef, from: unknown, to: unknown): boolean {
  if (def.animationType !== "by-computed-value") return false;
  if (def.name === "filter") return combineScalarFilters(from, to, a => a.value) !== null;
  switch (def.tsType) {
    case "number": return typeof from === "number" && typeof to === "number";
    case "Px":
    case 'Px | "normal"':
    case "LengthOrAuto":
    case "DecorationThickness":
    case "LengthSizing": return lengthValue(from) !== null && lengthValue(to) !== null;
    case "LengthPercentagePairOrAuto": return (from === "auto" || isLengthPair(from)) && (to === "auto" || isLengthPair(to));
    case "Color": return isColor(from) && isColor(to);
    case "Edges<Px>": return isEdges(from) && isEdges(to);
    case "TransformValue": return isTransform(from) && isTransform(to);
    default: return false;
  }
}

function interpolateTranslate(from: string, to: string, progress: number): string {
  const first = from === "none" ? [] : from.trim().split(/\s+/);
  const last = to === "none" ? [] : to.trim().split(/\s+/);
  const count = Math.max(first.length, last.length);
  if (count === 0) return "none";
  const components: string[] = [];
  for (let axis = 0; axis < count; axis += 1) {
    const a = /^([+-]?(?:\d*\.\d+|\d+))([a-z%]*)$/i.exec(first[axis] ?? "0");
    const b = /^([+-]?(?:\d*\.\d+|\d+))([a-z%]*)$/i.exec(last[axis] ?? "0");
    if (a === null || b === null) return discreteFlip(from, to, progress);
    const start = Number(a[1]);
    const end = Number(b[1]);
    if (a[2] !== b[2] && start !== 0 && end !== 0) return discreteFlip(from, to, progress);
    const unit = start === 0 ? b[2] || a[2] : a[2];
    const value = Number(lerp(start, end, progress).toPrecision(6));
    components.push(`${value}${unit || "px"}`);
  }
  return components.join(" ");
}

/**
 * Interpolate one property's value at progress `t`, using its data-table row to
 * decide HOW: `discrete`/`none` properties flip at 50%; `by-computed-value`
 * properties interpolate numerically by their `tsType` shape. Endpoints whose
 * runtime shape is not numerically interpolable (e.g. a `LengthOrAuto` that is
 * the keyword `"auto"`) fall back to the spec-mandated discrete flip rather than
 * producing a nonsense value.
 */
export function interpolateValue(def: CssPropertyDef, from: unknown, to: unknown, t: number, fontSize = 16): unknown {
  if (def.name === "display" && from !== to) {
    if (from === "none") return t <= 0 ? from : to;
    if (to === "none") return t < 1 ? from : to;
  }
  if (def.name === "visibility" && (from === "visible" || to === "visible")) {
    return t <= 0 ? from : t >= 1 ? to : "visible";
  }
  if (def.animationType !== "by-computed-value") return discreteFlip(from, to, t);
  if (def.tsType === "LengthPercentagePairOrAuto") return combineLengthPairs(from, to, 1 - t, t, fontSize) ?? discreteFlip(from, to, t);
  if (t === 0) return from;
  if (t === 1) return to;
  if (def.name === "filter") return combineScalarFilters(from, to, (a, b) => lerp(a.value, b.value, t)) ?? discreteFlip(from, to, t);
  if (def.syntax.kind === "integer" && typeof from === "number" && typeof to === "number") return Math.round(lerp(from, to, t));
  if (def.name === "translate" && typeof from === "string" && typeof to === "string") return interpolateTranslate(from, to, t);

  switch (def.tsType) {
    case "number": {
      if (typeof from !== "number" || typeof to !== "number") return discreteFlip(from, to, t);
      const value = lerp(from, to, t);
      return def.name === "zoom" && value <= 0 ? 1 : value;
    }
    case "Color":
      if (isColor(from) && isColor(to)) return interpolateColor(from, to, t);
      return discreteFlip(from, to, t);
    case "Edges<Px>":
      if (isEdges(from) && isEdges(to)) return interpolateEdges(from, to, t);
      return discreteFlip(from, to, t);
    case "TransformValue":
      return isTransform(from) && isTransform(to) ? interpolateTransform(from, to, t) : discreteFlip(from, to, t);
    case "Px":
    case 'Px | "normal"':
    case "LengthOrAuto":
    case "DecorationThickness":
    case "LengthSizing": {
      const nonnegative = (def.syntax.kind === "length" || def.syntax.kind === "length-or-keyword") && def.syntax.nonnegative === true;
      if (typeof from === "number" && typeof to === "number") {
        const length = lerp(from, to, t);
        return px(nonnegative ? Math.max(0, length) : length);
      }
      if (isSpecifiedLength(from) && isSpecifiedLength(to) && from.unit === to.unit) {
        const length = lerp(from.value, to.value, t);
        return { ...from, value: nonnegative ? Math.max(0, length) : length };
      }
      const a = lengthValue(from);
      const b = lengthValue(to);
      if (a === null || b === null) return discreteFlip(from, to, t);
      return {
        kind: "specified-calc", ast: {
          type: "add", left: { type: "mul", left: a, right: { type: "num", value: 1 - t } },
          right: { type: "mul", left: b, right: { type: "num", value: t } },
        },
      };
    }
    default:
      return discreteFlip(from, to, t);
  }
}

// ---------------------------------------------------------------------------
// Whole-style interpolation (the per-frame animation sample)
// ---------------------------------------------------------------------------

/** Index the property data table by its camelCase `ComputedStyle` field. */
const PROPS_BY_FIELD: ReadonlyMap<string, CssPropertyDef> = new Map(
  CSS_PROPERTIES.map((p) => [p.field, p]),
);

/**
 * Produce the {@link ComputedStyle} at progress `t` between `from` and `to`,
 * interpolating ONLY the named `fields` (the animated properties) and copying
 * everything else from `from`. `t` is the RAW progress; pass it pre-eased
 * (via {@link sampleEasing}) for a timing-function-warped sample. Unknown field
 * names throw — an animation cannot target a property the engine does not know.
 */
export function interpolateStyle(
  from: ComputedStyle,
  to: ComputedStyle,
  fields: readonly string[],
  t: number,
): ComputedStyle {
  const result: Record<string, unknown> = { ...(from as unknown as Record<string, unknown>) };
  const fromRec = from as unknown as Record<string, unknown>;
  const toRec = to as unknown as Record<string, unknown>;
  for (const field of fields) {
    const def = PROPS_BY_FIELD.get(field);
    if (def === undefined) throw new Error(`cannot animate unknown property field: ${field}`);
    result[field] = interpolateValue(def, fromRec[field], toRec[field], t, from.fontSize);
  }
  return result as unknown as ComputedStyle;
}

/**
 * Compute the active progress of a single-interval animation/transition at
 * `elapsedMs` into a run of `durationMs` (after `delayMs`), warped through
 * `easing`. Before the delay the progress is 0; at/after the end it is 1. A
 * zero (or negative) duration snaps to 1 once started (an instantaneous change).
 */
export function animationProgress(
  elapsedMs: number,
  durationMs: number,
  delayMs: number,
  easing: Easing,
): number {
  const active = elapsedMs - delayMs;
  if (active <= 0) return 0;
  if (durationMs <= 0) return 1;
  return sampleEasing(easing, clamp(active / durationMs, 0, 1));
}
