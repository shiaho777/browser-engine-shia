/**
 * Stage 3 IR: ComputedStyle (design.md §6, Requirement 3.3).
 *
 * Output of the cascade engine, one per element, every field already a
 * *computed value*. Nominally branded `"ComputedStyle"`.
 *
 * ╔══════════════════════════════════════════════════════════════════════╗
 * ║  THIS TYPE CONTAINS NO GEOMETRY FIELDS. (Requirement 3.3)              ║
 * ║  No `x`, `y`, `width`, `height`, `*Box`, `Rect`, `Point`, or          ║
 * ║  `BoxGeometry`. Geometry lives ONLY in `FragmentTree`. This module     ║
 * ║  deliberately does not import from `./geometry.js`, so a stray         ║
 * ║  geometry field cannot even be typed here — the v0 "getBoundingClient  ║
 * ║  Rect reads the wrong field" bug becomes a compile error.              ║
 * ╚══════════════════════════════════════════════════════════════════════╝
 *
 * Note: `margin` here is the *style* property (an `Edges<Px>` of computed
 * lengths), not a resolved geometric margin box. The resolved geometry of the
 * margin box lives in `BoxGeometry.marginBox` (FragmentTree).
 */
import type { Branded } from "./brand.js";
import type { Color, Edges, Px } from "./values.js";

export const NATIVE_BUTTON_APPEARANCE: unique symbol = Symbol("native-button-appearance");
export const STANDARD_FONT_FAMILY: unique symbol = Symbol("standard-font-family");
export const EFFECTIVE_ZOOM: unique symbol = Symbol("effective-zoom");
export const ZOOMED_LENGTHS: unique symbol = Symbol("zoomed-lengths");
export const DEFAULT_MARKER_TEXT_STYLE = Object.freeze({ fontVariantNumeric: "tabular-nums", unicodeBidi: "isolate" });

export interface NativeButtonAppearance {
  readonly scheme: "light" | "dark";
  readonly state: "normal" | "hovered" | "pressed" | "disabled";
}

/** The cascade product for one element. Nominally branded.
 *
 * The Phase 1 property subset is spelled out explicitly; the open index
 * signature is where the `generator` injects the remaining typed properties.
 * Crucially, the index signature's value type is `unknown` (never a geometry
 * type), so it cannot be used to smuggle geometry past Requirement 3.3.
 */
export type ComputedStyle = Branded<
  {
    // `display` is a `string` (not the narrower DisplayValue union) so legacy /
    // vendor display keywords (`-webkit-box`, `inline-flex`, …) that the parser
    // accepts can be carried here and normalized by the layout engine.
    readonly display: string;
    readonly color: Color;
    readonly fontSize: Px;
    readonly margin: Edges<Px>;
    readonly [NATIVE_BUTTON_APPEARANCE]?: NativeButtonAppearance;
    readonly [STANDARD_FONT_FAMILY]?: true;
    readonly [EFFECTIVE_ZOOM]?: number;
    readonly [ZOOMED_LENGTHS]?: Readonly<Record<string, unknown>>;
    // ... remaining properties injected by the generator
    readonly [k: string]: unknown;
  },
  "ComputedStyle"
>;

const stylesWithZoom = new WeakMap<ComputedStyle, ComputedStyle>();

export function containsPaint(style: ComputedStyle): boolean {
  const value = style["contain"];
  return style["contentVisibility"] === "auto" || value === "strict" || value === "content" || value === "paint" ||
    typeof value === "string" && value !== "none" && /(?:^|\s)paint(?:\s|$)/.test(value);
}

export function effectiveZoom(style: ComputedStyle | null | undefined): number {
  return style?.[EFFECTIVE_ZOOM] ?? 1;
}

export function styleWithZoom(style: ComputedStyle): ComputedStyle {
  const lengths = style[ZOOMED_LENGTHS];
  if (lengths === undefined) return style;
  let zoomed = stylesWithZoom.get(style);
  if (zoomed === undefined) {
    const { [ZOOMED_LENGTHS]: _, ...rest } = style;
    zoomed = Object.freeze({ ...rest, ...lengths });
    stylesWithZoom.set(style, zoomed);
  }
  return zoomed;
}
