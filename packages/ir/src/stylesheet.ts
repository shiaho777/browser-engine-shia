/**
 * Stage 2 IR: StyleSheet (design.md §6).
 *
 * Output of the CSS parser. Immutable, branded `"StyleSheet"`.
 *
 * `SelectorList`, `Declaration`, and `Specificity` are defined here as the
 * minimal, fully-`readonly` shapes the boundary needs in Phase 0. Richer
 * grammar (combinators, pseudo-classes, typed values) is layered on by the CSS
 * parser / generator in later phases without changing this nominal boundary.
 */
import type { Branded } from "./brand.js";

export interface PropertySyntaxComponent {
  readonly name: string;
  readonly type: boolean;
  readonly multiplier: "" | "+" | "#";
}

export interface PropertyRegistration {
  readonly name: string;
  readonly syntax: string;
  readonly components: readonly PropertySyntaxComponent[] | null;
  readonly inherits: boolean;
  readonly initialValue?: string | undefined;
}

/**
 * CSS specificity as the `[a, b, c]` triple used for cascade tie-breaking
 * (a = id, b = class/attr/pseudo-class, c = type/pseudo-element).
 */
export type Specificity = readonly [a: number, b: number, c: number];

/** A single simple/compound selector in its serialized form. */
export interface Selector {
  readonly text: string;
  readonly namespaces?: ReadonlyMap<string, string | null>;
}

/** One or more comma-separated selectors that share a declaration block. */
export type SelectorList = readonly Selector[];

/** A single `property: value` declaration. */
export interface Declaration {
  readonly property: string;
  readonly value: string;
  readonly important: boolean;
}

/** A single style rule: selectors + declarations + cascade metadata. */
export interface StyleRule {
  readonly selector: SelectorList;
  readonly declarations: readonly Declaration[];
  readonly specificity: Specificity;
  /** source order, for tie-break */
  readonly order: number;
  /**
   * The cascade layer path this rule belongs to (e.g. `["theme", "buttons"]`
   * for a rule inside `@layer theme { @layer buttons { ... } }`). `undefined`
   * means the rule is UNLAYERED (higher cascade precedence than any layered
   * rule). CSS Cascading 5 §7.
   */
  readonly layer?: readonly string[] | undefined;
}

/**
 * One `@font-face` rule (RFC 0006): the descriptor block in declaration form
 * — `font-family`, `src` (`local()`/`url()` sources), `font-weight`,
 * `font-style`, `font-stretch`, … The font stage interprets the descriptors;
 * the parser only preserves them.
 */
export interface FontFaceRule {
  readonly declarations: readonly Declaration[];
  /** source order, for same-descriptor-set tie-breaks (later wins). */
  readonly order: number;
}

export type KeyframeOffset = number | { readonly range: string; readonly offset: number };

export interface KeyframeBlock {
  readonly offsets: readonly KeyframeOffset[];
  readonly declarations: readonly Declaration[];
}

export interface KeyframesRule {
  readonly name: string;
  readonly frames: readonly KeyframeBlock[];
  readonly layer?: readonly string[];
}

export interface StyleImport {
  readonly href: string;
  readonly media: string;
  readonly supports: string | null;
  readonly layer: string | null;
}

/** The parsed stylesheet. Nominally branded. */
export type StyleSheet = Branded<
  {
    readonly rules: readonly StyleRule[];
    readonly sourceUrl?: string;
    readonly imports?: readonly StyleImport[];
    readonly namespaces?: ReadonlyMap<string, string | null>;
    readonly propertyRegistrations?: readonly PropertyRegistration[];
    readonly keyframes?: readonly KeyframesRule[];
    /**
     * The sheet's `@font-face` rules in source order (RFC 0006). `undefined`
     * when the sheet declares none.
     */
    readonly fontFaces?: readonly FontFaceRule[] | undefined;
    /**
     * The cascade layer declaration order for this sheet — an array of layer
     * paths. Layers declared earlier have LOWER cascade precedence (CSS
     * Cascading 5 §7.3). `undefined` when no `@layer` declarations are present.
     */
    readonly layerOrder?: readonly (readonly string[])[] | undefined;
  },
  "StyleSheet"
>;
