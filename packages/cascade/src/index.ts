/**
 * @browser-engine/cascade
 *
 * Cascade / computed-style engine (design.md §8.1; Requirement 11). A
 * deterministic, PURE query `cascade` that resolves EVERY CSS property in the
 * data table to a computed value for one node:
 *
 *   1. collect the declarations of all rules whose selector matches the node,
 *      via the {@link RuleIndex} as the SOLE matching entry point (design.md
 *      §8.3; Req 4.1, 4.2 — no bypass path),
 *   2. pick the winning declaration per property by
 *      (origin/importance → specificity → source order) (Req 11.2),
 *   3. for every property in the generated data table produce a computed value:
 *      - a winner's parsed value run through the property's `computeValue`
 *        (Req 11.1), else
 *      - the parent's computed value if the property inherits (Req 11.3), else
 *      - the property's initial value (Req 11.4).
 *
 * The result is a geometry-free {@link ComputedStyle} (Requirement 3.3),
 * deep-frozen for runtime immutability (Requirement 3.2), and deterministic for
 * identical inputs (Req 11.5).
 *
 * ## Platform-as-Data
 *
 * The per-property knowledge — which properties exist, whether each inherits,
 * its initial value, how its value parses, and its `computeValue` — is consumed
 * from the GENERATED data table (`@browser-engine/generator`: `CSS_PROPERTIES`
 * with its `inherited`/`initial`/`computeValue`, and `PROPERTY_PARSERS`). These
 * are the same rows the generator emits the `INHERITED_PROPERTIES` /
 * `INITIAL_VALUES` tables from, so the cascade hand-writes no per-property
 * branch (Requirement 6.5). The generator is *infrastructure*, not a pipeline
 * stage, so importing its artifacts is allowed by `local/no-cross-stage-import`;
 * the cascade never reaches across a stage boundary (it cannot import
 * html-parser / css-parser / layout / paint — they share only via the frozen IR
 * and the generator).
 *
 * ## Inheritance & the existing signature (design choice — documented)
 *
 * design.md §8.1 resolves the parent's computed value recursively
 * (`parent ← cascade(db, dom.nodes[node].parent)`), which needs the parent's
 * `ComputedStyle`. The Phase-1 signature `cascade(dom, sheets, node)` does not
 * receive a parent style, so this implementation RESOLVES THE PARENT INTERNALLY
 * by recursing up the DOM (option (a)): a node's parent style is `cascade` of
 * its parent, and the document root (parent `null`) bottoms out at the
 * all-initial baseline. This keeps the `qComputed` wiring in `cli/pipeline.ts`
 * unchanged and the function pure and deterministic. The recursion terminates
 * because a DomTree is acyclic. (When the true incremental kernel lands, the
 * design's `db`-keyed recursion memoizes each node's style; the naive Phase-1
 * recompute here is observationally identical — Requirement 9.1.)
 */
import { isDeepStrictEqual } from "node:util";
import { contentLanguageOf, countSiblingElements, deepFreeze, DEFAULT_MARKER_TEXT_STYLE, domTreeRootOf, serializeCssCalc, effectiveZoom, evaluateCalc, htmlAutoDirection, inputButtonLabelOf, isHtmlElement, lineHeightInPixels, MATHML_NAMESPACE, NATIVE_BUTTON_APPEARANCE, px, readCssIdentifier, readCssString, resolveCssUrls, splitCssAtTopLevel, STANDARD_FONT_FAMILY, SVG_NAMESPACE, type TreeCountingFunction } from "@browser-engine/ir";
import type {
  Color,
  ComputedStyle,
  Declaration,
  DomNode,
  DomTree,
  KeyframesRule,
  NativeButtonAppearance,
  NodeId,
  Px,
  Specificity,
  StyleSheet,
} from "@browser-engine/ir";
import { CSS_PROPERTIES, FONT_SIZE_KEYWORDS, PROPERTY_PARSERS, computeRegisteredValue, isSpecifiedLength, isSpecifiedCalc, expandDeclarations, expandShorthand, parseAnimationRangeList, parseCssColor, parseLength, selectCssColor, serializeTextWrap, serializeWhiteSpace, shorthandLonghands, supportsCssDeclaration, toCamelCase, usedColorScheme } from "@browser-engine/generator";
import type { ComputeCtx, CssColor, CssPropertyDef, SpecifiedLength, SpecifiedCalc, CalcNode } from "@browser-engine/generator";

import { buildRuleIndex, compileHeightSwitch, hasPseudoCandidates, matchProjectedChild, staticSubjectKey, isSelfOrAncestorOf, matchPseudoRules, matchRulesForIndexed, matchesByAncestry, siblingMatchPattern } from "./rule-index.js";
import { serializeCssString, isSvgForeignObject, SVG_PRESENTATION_PROPERTIES, svgGeometryField, svgGeometryProperties } from "@browser-engine/ir";
import { controlDisabled } from "./form-state.js";
import { applyEffectiveZoom, computedZoom } from "./zoom.js";
import type { RuleIndex, CascadeOrigin, IndexedKeyframes, IndexedPropertyRegistration, IndexedPseudoElement, IndexedRule } from "./rule-index.js";
import { collectCustomProperties, collectRegisteredCustomProperties, emptyCustomProperties, rollbackKeyword, substituteVars as substituteVarInValue } from "./var-substitution.js";
import type { CustomPropertyCandidate, CustomPropertyMap, RegisteredCustomProperties, RollbackKeyword } from "./var-substitution.js";

/**
 * A Symbol key used to store the resolved custom property map on a
 * ComputedStyle object. Using a Symbol (not a string key) ensures it does NOT
 * appear in `Object.keys()` — the cascade's field-set invariant (every key is
 * a data-table field) is preserved. The value is inherited by child nodes.
 */
const CUSTOM_PROPS: unique symbol = Symbol("__custom__");
const SAMPLED_CUSTOM_PROPS: unique symbol = Symbol("sampled-custom-properties");

type CustomSamples = ReadonlyMap<string, string | null>;
type CustomCascadeRecipe = (parent: ComputedStyle | undefined, samples: CustomSamples, rootFontSize: number | undefined) => ComputedStyle;
const customCascadeRecipes = new WeakMap<ComputedStyle, CustomCascadeRecipe>();
const customRegistrationSets = new WeakMap<ComputedStyle, ReadonlyMap<string, IndexedPropertyRegistration>>();

function customProperties(style: ComputedStyle | undefined): CustomPropertyMap {
  return (style as unknown as Record<symbol, unknown> | undefined)?.[CUSTOM_PROPS] as CustomPropertyMap | undefined ?? emptyCustomProperties;
}

export function computedCustomRegistration(style: ComputedStyle, name: string): IndexedPropertyRegistration | undefined {
  return customRegistrationSets.get(style)?.get(name);
}

export function computedCustomNames(style: ComputedStyle): string[] {
  return [...customProperties(style).keys()];
}

export function computedCustomValue(style: ComputedStyle | undefined, name: string): string | null {
  return customProperties(style).get(name) ?? null;
}

export function computedCustomProperty(style: ComputedStyle, name: string): string {
  return computedCustomValue(style, name) ?? "";
}

function copyCustomStyleMetadata(source: ComputedStyle, target: ComputedStyle): void {
  const recipe = customCascadeRecipes.get(source);
  if (recipe !== undefined) customCascadeRecipes.set(target, recipe);
  const registrations = customRegistrationSets.get(source);
  if (registrations !== undefined) customRegistrationSets.set(target, registrations);
}

function sampleCustomProperties(base: ComputedStyle, parent: ComputedStyle | undefined,
  overrides: ReadonlyMap<string, unknown> | undefined, rootFontSize: number | undefined): ComputedStyle {
  const inherited = (parent as unknown as Record<symbol, unknown> | undefined)?.[SAMPLED_CUSTOM_PROPS] as CustomSamples | undefined;
  let local: Map<string, string | null> | undefined;
  for (const [field, value] of overrides ?? []) {
    if (field.startsWith("--")) (local ??= new Map()).set(field, typeof value === "string" ? value : null);
  }
  if (inherited === undefined && local === undefined) return base;
  const original = customProperties(base);
  const recipe = customCascadeRecipes.get(base);
  let result: ComputedStyle;
  if (recipe !== undefined) result = recipe(parent, local ?? new Map(), rootFontSize);
  else {
    const custom = new Map(original);
    for (const [name, value] of inherited ?? []) {
      if (computedCustomRegistration(base, name)?.definition.inherits === false) continue;
      if (value === null) custom.delete(name);
      else custom.set(name, value);
    }
    for (const [name, value] of local ?? []) {
      if (value === null) custom.delete(name);
      else custom.set(name, value);
    }
    result = { ...base, [CUSTOM_PROPS]: custom };
  }
  const current = customProperties(result);
  const changed = new Map<string, string | null>();
  for (const name of new Set([...original.keys(), ...current.keys()])) {
    if (original.get(name) !== current.get(name)) changed.set(name, current.get(name) ?? null);
  }
  if (changed.size === 0) return base;
  const sampled = new Map(sampledStyleValues(base));
  for (const { field } of CSS_PROPERTIES) {
    if (!Object.is(base[field], result[field]) && !isDeepStrictEqual(base[field], result[field])) sampled.set(field, result[field]);
  }
  const next = { ...result, [SAMPLED_CUSTOM_PROPS]: changed, ...(sampled.size === 0 ? {} : { [SAMPLED_VALUES]: sampled }) } as ComputedStyle;
  copyCustomStyleMetadata(base, next);
  return next;
}

export function sampledCustomValues(style: ComputedStyle | undefined): CustomSamples | undefined {
  return (style as unknown as Record<symbol, unknown> | undefined)?.[SAMPLED_CUSTOM_PROPS] as CustomSamples | undefined;
}

export function resolveKeyframeVariables(style: ComputedStyle, value: string, overrides: CustomSamples): string | null {
  const inherited = customProperties(style);
  if (overrides.size === 0) return substituteVarInValue(value, inherited);
  const custom = new Map(inherited);
  for (const [name, sampled] of overrides) {
    if (sampled === null) custom.delete(name);
    else custom.set(name, sampled);
  }
  return substituteVarInValue(value, custom);
}

export function computeCustomAnimationValue(name: string, raw: string, base: ComputedStyle, parent: ComputedStyle | undefined,
  viewport: Viewport, rootFontSize: number | undefined, overrides: CustomSamples, baseUrl?: string): string | null {
  const registration = computedCustomRegistration(base, name)?.definition;
  const resolved = resolveKeyframeVariables(base, raw, overrides);
  const keyword = resolved?.trim().toLowerCase();
  const inherited = computedCustomValue(parent, name);
  const compute = (value: string): string | null => registration === undefined ? value : computeRegisteredValue(registration, value, {
    baseUrl,
    length(length, original) {
      const computed = maybeResolve(length, base.fontSize, rootFontSize ?? ROOT_FONT_SIZE, viewport);
      if (typeof computed === "number") return `${computed}px`;
      if (isSpecifiedLength(computed)) return `${computed.value}${computed.unit}`;
      if (isSpecifiedCalc(computed)) return serializeCssCalc(computed.ast);
      return original;
    },
  });
  const initial = registration?.initialValue === undefined ? null : compute(registration.initialValue);
  if (keyword === "inherit" || keyword === "unset" && registration?.inherits !== false) return inherited ?? initial;
  if (keyword === "initial" || keyword === "unset") return initial;
  if (keyword === "revert" || keyword === "revert-layer") return computedCustomValue(base, name);
  const computed = resolved === null ? null : compute(resolved);
  return computed ?? (registration?.inherits === false ? initial : inherited ?? initial);
}

export function computedPseudoStyle(style: ComputedStyle, pseudo: "before" | "after" | "marker" | "placeholder"): ComputedStyle {
  const generated = style[`${pseudo}Box`] ?? style[`${pseudo}Style`];
  if (generated !== undefined) {
    const resolved = generated as ComputedStyle;
    const content = resolved["content"];
    if (typeof content !== "string" || !/counters?\(/i.test(content)) return resolved;
    const components = splitCssAtTopLevel(content, /[\t\n\f\r ]/).filter((part) => part !== "");
    const serialized = components.map((part) => {
      const counter = /^(counters?)\(([\s\S]*)\)$/i.exec(part);
      if (counter === null) return part;
      const argumentsText = splitCssAtTopLevel(counter[2]!, ",").map((argument) => argument.trim()).join(", ");
      return `${counter[1]!.toLowerCase()}(${argumentsText})`;
    }).join(" ");
    return serialized === content ? resolved : deepFreeze({ ...resolved, content: serialized });
  }
  const result = { ...INITIAL_STYLE, [CUSTOM_PROPS]: (style as unknown as Record<symbol, unknown>)[CUSTOM_PROPS] } as Record<string, unknown>;
  for (const property of CSS_PROPERTIES) {
    if (property.inherited) result[property.field] = style[property.field];
    if (property.initialUsesCurrentColor) result[property.field] = style.color;
  }
  if (pseudo === "placeholder") result["color"] = { ...style.color, a: style.color.a * 0.54 };
  else if (pseudo === "marker") Object.assign(result, DEFAULT_MARKER_TEXT_STYLE, markerPlacementStyle(style["listStylePosition"]));
  else if (laysOutFlexOrGridItems(style.display)) result["display"] = "block";
  return result as ComputedStyle;
}

function markerPlacementStyle(position: unknown): Readonly<Record<string, string>> {
  return position === "inside" ? { display: "inline" } :
    { display: "inline-block", whiteSpace: "pre", whiteSpaceCollapse: "preserve", textWrapMode: "nowrap" };
}

function laysOutFlexOrGridItems(display: string): boolean {
  return display === "flex" || display === "inline-flex" || display === "grid" || display === "inline-grid";
}

const CURRENT_COLOR_FIELDS: unique symbol = Symbol("__current_color_fields__");
const INHERITANCE_OVERRIDES: unique symbol = Symbol("inheritance-overrides");
const SAMPLED_VALUES: unique symbol = Symbol("sampled-values");
const IMPORTANT_FIELDS: unique symbol = Symbol("important-fields");
const TREE_COUNTING_STYLE: unique symbol = Symbol("tree-counting-style");
const KEYFRAME_ANIMATIONS: unique symbol = Symbol("keyframe-animations");
const TIMELINE_TREE_SCOPES: unique symbol = Symbol("timeline-tree-scopes");
const TIMELINE_NAME_PROPERTIES = ["animation-timeline", "scroll-timeline-name", "view-timeline-name", "timeline-scope"] as const;
type TimelineNameProperty = typeof TIMELINE_NAME_PROPERTIES[number];
const FONT_RELATIVE_VALUES: unique symbol = Symbol("font-relative-values");
const DOCUMENT_ELEMENT: unique symbol = Symbol("document-element");
const INHERITED_FIELDS = new Set(CSS_PROPERTIES.filter(property => property.inherited).map(property => property.field));
const PROPERTIES_BY_FIELD = new Map(CSS_PROPERTIES.map(property => [property.field, property]));
const GRID_TRACK_PROPERTIES = new Set(["grid-template", "grid-template-columns", "grid-template-rows", "grid-auto-columns", "grid-auto-rows"]);
const EDGES = ["top", "right", "bottom", "left"] as const;
const PADDING_SIDES = EDGES.map(edge => ({ edge, field: toCamelCase(`padding-${edge}`), property: `padding-${edge}` }));
interface FontLengthMetrics {
  readonly chRatio?: number | undefined;
  readonly lineHeight?: number | undefined;
  readonly rootLineHeight?: number | undefined;
  readonly treeCount?: ((name: TreeCountingFunction) => number) | undefined;
}
interface FontRelativeValue {
  readonly specified: unknown;
  readonly em: boolean;
  readonly rem: boolean;
  readonly ch: boolean;
  readonly lineRelative: boolean;
  readonly treeCount?: FontLengthMetrics["treeCount"];
}
interface FontRelativeValues {
  readonly parentFont: number;
  readonly elementFont: number;
  readonly rootFont: number;
  readonly parentMetrics: FontLengthMetrics | undefined;
  readonly elementMetrics: FontLengthMetrics | undefined;
  readonly fontSizeScale: number;
  readonly logicalMinimum: number;
  readonly viewport: Viewport;
  readonly declarations: ReadonlyMap<string, FontRelativeValue>;
}
const FONT_SIZE_STATE: unique symbol = Symbol("font-size-state");
const SVG_DECLARED_PROPERTIES: unique symbol = Symbol("svg-declared-properties");
type FontSizeKeyword = (typeof FONT_SIZE_KEYWORDS)[number];
interface FontSizeState {
  readonly specified: number;
  readonly absolute: boolean;
  readonly keyword: FontSizeKeyword | undefined;
  readonly scale: number;
}
type CascadeStyle = ComputedStyle & {
  readonly [CURRENT_COLOR_FIELDS]?: readonly string[];
  readonly [INHERITANCE_OVERRIDES]?: ReadonlySet<string>;
  readonly [SAMPLED_VALUES]?: ReadonlyMap<string, unknown>;
  readonly [IMPORTANT_FIELDS]?: ReadonlySet<string>;
  readonly [TREE_COUNTING_STYLE]?: true;
  readonly [KEYFRAME_ANIMATIONS]?: readonly KeyframeAnimationBinding[];
  readonly [TIMELINE_TREE_SCOPES]?: ReadonlyMap<TimelineNameProperty, NodeId>;
  readonly [FONT_RELATIVE_VALUES]?: FontRelativeValues;
  readonly [FONT_SIZE_STATE]?: FontSizeState;
  readonly [DOCUMENT_ELEMENT]?: true;
  readonly [SVG_DECLARED_PROPERTIES]?: ReadonlySet<string>;
};

export function svgDeclaredProperty(style: ComputedStyle, name: string): boolean {
  return (style as CascadeStyle)[SVG_DECLARED_PROPERTIES]?.has(name) === true || sampledStyleValues(style)?.has(toCamelCase(svgGeometryField(name))) === true;
}

export interface KeyframeAnimationBinding {
  readonly index: number;
  readonly frames: KeyframesRule;
  readonly sourceUrl: string | undefined;
}

export function keyframeAnimations(style: ComputedStyle): readonly KeyframeAnimationBinding[] | undefined {
  return (style as CascadeStyle)[KEYFRAME_ANIMATIONS];
}

export function timelineTreeScope(style: ComputedStyle, property: TimelineNameProperty): NodeId | undefined {
  return (style as CascadeStyle)[TIMELINE_TREE_SCOPES]?.get(property);
}

function bindKeyframes(value: unknown, index: RuleIndex, layers: readonly (readonly string[])[]): KeyframeAnimationBinding[] {
  if (typeof value !== "string" || value === "none" || index.keyframes === undefined) return [];
  const bindings: KeyframeAnimationBinding[] = [];
  for (const [position, text] of splitCssAtTopLevel(value, ",").entries()) {
    const token = text.trim();
    const quoted = readCssString(token, 0);
    if (quoted === null && token.toLowerCase() === "none") continue;
    const name = quoted ?? readCssIdentifier(token, 0);
    if (name === null || name.end !== token.length) continue;
    let best: IndexedKeyframes | undefined;
    for (const candidate of index.keyframes.get(name.text) ?? []) {
      if (best === undefined) best = candidate;
      else {
        const origin = cascadeRank(candidate.origin, false) - cascadeRank(best.origin, false);
        if (origin > 0 || origin === 0 && compareLayers(candidate.rule.layer, best.rule.layer, layers) >= 0) best = candidate;
      }
    }
    if (best !== undefined) bindings.push({ index: position, frames: best.rule, sourceUrl: best.sourceUrl });
  }
  return bindings;
}

export function referencesStyleColor(style: ComputedStyle, field: string): boolean {
  return (style as CascadeStyle)[CURRENT_COLOR_FIELDS]?.includes(field) === true;
}

export function inheritsStyleField(style: ComputedStyle, field: string): boolean {
  return INHERITED_FIELDS.has(field) !== ((style as CascadeStyle)[INHERITANCE_OVERRIDES]?.has(field) === true);
}

export function sampledStyleValues(style?: ComputedStyle): ReadonlyMap<string, unknown> | undefined {
  return (style as CascadeStyle | undefined)?.[SAMPLED_VALUES];
}

export function sampledRootFontSize(style: ComputedStyle): number | undefined {
  return (style as CascadeStyle)[DOCUMENT_ELEMENT] === true && sampledStyleValues(style)?.has("fontSize") === true
    ? style.fontSize : undefined;
}

export function overridesAnimation(style: ComputedStyle, field: string): boolean {
  return (style as CascadeStyle)[IMPORTANT_FIELDS]?.has(field) === true;
}

export function computedStyleChangesOnly(before: ComputedStyle, after: ComputedStyle, fields: ReadonlySet<string>): boolean {
  if (before === after) return true;
  for (const key of new Set([...Reflect.ownKeys(before), ...Reflect.ownKeys(after)])) {
    if (typeof key === "string" && fields.has(key)) continue;
    const a = Reflect.get(before, key) as unknown;
    const b = Reflect.get(after, key) as unknown;
    if (a === b) continue;
    if (key === CURRENT_COLOR_FIELDS || key === INHERITANCE_OVERRIDES || key === IMPORTANT_FIELDS) {
      const unrelated = (value: unknown): string[] =>
        Array.from((value as Iterable<string> | undefined) ?? []).filter(field => !fields.has(field)).sort();
      if (!isDeepStrictEqual(unrelated(a), unrelated(b))) return false;
    } else if (!isDeepStrictEqual(a, b)) return false;
  }
  return true;
}

export function usesSiblingGeometry(style: ComputedStyle | undefined): boolean {
  return (style as CascadeStyle | undefined)?.[TREE_COUNTING_STYLE] === true;
}

export function computeAnimationValue(
  property: CssPropertyDef,
  specified: unknown,
  base: ComputedStyle,
  parent: ComputedStyle | undefined,
  viewport: Viewport,
  rootFontSize = ROOT_FONT_SIZE,
  treeCount?: (name: TreeCountingFunction) => number,
): unknown {
  if (specified === "initial" || specified === "unset" && !property.inherited) {
    return property.initialUsesCurrentColor === true ? base.color : property.initial;
  }
  if (specified === "inherit" || specified === "unset") {
    return parent === undefined ? property.initial : parent[property.field];
  }
  if (property.syntax.kind === "color") {
    const color = selectCssColor(specified as CssColor, usedColorScheme(String(base["colorScheme"]), "light"));
    return color === "currentcolor" ? (property.name === "color" ? parent?.color ?? base.color : base.color) : color;
  }
  const em = property.name === "font-size" ? parent?.fontSize ?? ROOT_FONT_SIZE : base.fontSize;
  return computeLengthValue(property, specified, parent, em, { rootFontSize, treeCount }, viewport);
}

export function sampleComputedStyle(
  base: ComputedStyle,
  parent?: ComputedStyle,
  overrides?: ReadonlyMap<string, unknown>,
  sampledRoot?: number,
): ComputedStyle {
  if (overrides === undefined && sampledRoot === undefined && effectiveZoom(base) === 1 && effectiveZoom(parent) === 1 &&
      sampledStyleValues(parent) === undefined && sampledCustomValues(parent) === undefined) return base;
  base = sampleCustomProperties(base, parent, overrides, sampledRoot);
  const source = base as CascadeStyle;
  const inherited = sampledStyleValues(parent);
  const baseZoom = effectiveZoom(base);
  const inheritedZoom = effectiveZoom(parent);
  const inheritsNewZoom = parent !== undefined && (baseZoom !== 1 || inheritedZoom !== 1) &&
    computedZoom(base["zoom"], inheritedZoom) !== baseZoom;
  if (!inheritsNewZoom && inherited === undefined && (overrides === undefined || overrides.size === 0) &&
      (sampledRoot === undefined || source[FONT_RELATIVE_VALUES] === undefined)) return base;
  const previousSamples = sampledStyleValues(base);
  const values = new Map(previousSamples);
  let result: Record<string | symbol, unknown> | undefined;
  const assign = (field: string, value: unknown): void => {
    if (Object.is(result === undefined ? base[field] : result[field], value)) return;
    (result ??= { ...base })[field] = value;
    if (Object.is(base[field], value) && !previousSamples?.has(field)) values.delete(field);
    else values.set(field, value);
  };
  for (const [field, value] of inherited ?? []) {
    if (inheritsStyleField(base, field)) {
      const fontScale = field === "fontSize" ? source[FONT_RELATIVE_VALUES]?.fontSizeScale ?? 1 : 1;
      assign(field, field === "fontSize" && typeof value === "number" && fontScale !== 1
        ? px(usedFontSize(value * fontScale, source[FONT_RELATIVE_VALUES]?.logicalMinimum ?? 0)) : value);
    }
  }
  for (const [field, value] of overrides ?? []) if (!field.startsWith("--")) assign(field, value);
  if (source[STANDARD_FONT_FAMILY] === true &&
      (overrides?.has("fontFamily") || inherited?.has("fontFamily") && inheritsStyleField(base, "fontFamily"))) {
    delete (result ??= { ...base })[STANDARD_FONT_FAMILY];
  }
  const dependencies = source[FONT_RELATIVE_VALUES];
  if (dependencies !== undefined) {
    const { viewport, declarations, parentFont, elementFont, rootFont, parentMetrics, elementMetrics, fontSizeScale, logicalMinimum } = dependencies;
    const fontSize = declarations.get("fontSize");
    const parentBasis = parent?.fontSize ?? parentFont;
    const baseFontRem = source[DOCUMENT_ELEMENT] === true ? ROOT_FONT_SIZE : rootFont;
    const fontRem = source[DOCUMENT_ELEMENT] === true ? baseFontRem : sampledRoot ?? rootFont;
    if (fontSize !== undefined && !overrides?.has("fontSize") &&
        ((fontSize.em && parentBasis !== parentFont) || (fontSize.rem && fontRem !== baseFontRem))) {
      const next = computeLengthValue(PROPERTIES_BY_FIELD.get("fontSize")!, fontSize.specified,
        parent, parentBasis, { rootFontSize: fontRem, ...parentMetrics, treeCount: fontSize.treeCount }, viewport);
      if (typeof next === "number") assign("fontSize", px(usedFontSize(next * fontSizeScale, logicalMinimum)));
    }
    const em = (result?.["fontSize"] as number | undefined) ?? base.fontSize;
    const rem = source[DOCUMENT_ELEMENT] === true ? em : sampledRoot ?? rootFont;
    const context = { rootFontSize: rem, ...elementMetrics };
    for (const [field, recipe] of declarations) {
      if (field === "fontSize" || overrides?.has(field)) continue;
      if ((recipe.em && em !== elementFont) || (recipe.rem && rem !== rootFont)) {
        assign(field, computeLengthValue(PROPERTIES_BY_FIELD.get(field)!, recipe.specified, parent, em,
          recipe.treeCount === undefined ? context : { ...context, treeCount: recipe.treeCount }, viewport));
      }
    }
  }
  if (values.has("color")) {
    for (const field of source[CURRENT_COLOR_FIELDS] ?? []) {
      if (!overrides?.has(field)) assign(field, result!["color"]);
    }
  }
  if (result === undefined && inheritsNewZoom) result = { ...base };
  if (result === undefined) return base;
  for (const group of ["margin", "padding"]) {
    let quad: Record<string, unknown> | undefined;
    for (const edge of EDGES) {
      const field = `${group}${edge[0]!.toUpperCase()}${edge.slice(1)}`;
      if (values.has(field)) (quad ??= { ...result[group] as Record<string, unknown> })[edge] = result[field];
    }
    if (quad !== undefined) assign(group, quad);
  }
  if (values.size === 0 && !inheritsNewZoom) return base;
  const parentZoom = parent === undefined ? baseZoom / (Number(base["zoom"]) || 1) : inheritedZoom;
  applyEffectiveZoom(result, computedZoom(result["zoom"], parentZoom));
  if (values.size > 0) result[SAMPLED_VALUES] = values;
  const sampled = result as ComputedStyle;
  copyCustomStyleMetadata(base, sampled);
  return sampled;
}

const CASCADE_PROPERTIES = [...CSS_PROPERTIES].sort((a, b) => Number(b.name === "color-scheme") - Number(a.name === "color-scheme"));
const initialEntries: [string | symbol, unknown][] = CASCADE_PROPERTIES.map(prop => [prop.field, prop.initial]);
const DEFAULT_FIELDS = deepFreeze(Object.fromEntries(initialEntries));
const styleTemplates = new Array<Record<string | symbol, unknown> | undefined>(8);
function newStyle(documentElement: boolean, standard: boolean, fixed: boolean): Record<string | symbol, unknown> {
  const slot = +documentElement * 4 + +standard * 2 + +fixed;
  let template = styleTemplates[slot];
  if (!template) {
    const entries = initialEntries.slice();
    if (documentElement) entries.push([DOCUMENT_ELEMENT, true]);
    if (standard) entries.push([STANDARD_FONT_FAMILY, true]);
    if (fixed) entries.push([FONT_SIZE_STATE, undefined]);
    entries.push([CUSTOM_PROPS, undefined], [CURRENT_COLOR_FIELDS, undefined],
      [INHERITANCE_OVERRIDES, undefined], [FONT_RELATIVE_VALUES, undefined], [IMPORTANT_FIELDS, undefined]);
    styleTemplates[slot] = template = Object.fromEntries(entries);
  }
  return { ...template };
}

const propertySlots = new Map<string, number>();
const importantOverlay = Object.freeze(new Set(["overlay"]));
const inheritedSlots = new Uint32Array(Math.ceil(CASCADE_PROPERTIES.length / 32));
for (const [slot, prop] of CASCADE_PROPERTIES.entries()) {
  if (prop.inherited || prop.initialUsesCurrentColor || prop.name === "writing-mode" || prop.name === "color-scheme" ||
      prop.name === "font-family" || prop.name === "font-size") {
    inheritedSlots[slot >>> 5]! |= 1 << (slot & 31);
  } else propertySlots.set(prop.name, slot);
}

function freezeStyle(result: Record<string | symbol, unknown>, slots: Uint32Array): ComputedStyle {
  Object.freeze(result);
  for (let block = 0; block < slots.length; block++) {
    for (let bits = slots[block]!; bits; bits &= bits - 1) {
      const field = CASCADE_PROPERTIES[block * 32 + 31 - Math.clz32(bits & -bits)]!.field;
      const value = result[field];
      if (typeof value === "object") deepFreeze(value);
    }
  }
  deepFreeze(result["margin"]);
  deepFreeze(result["padding"]);
  for (const key of Object.getOwnPropertySymbols(result)) deepFreeze(result[key]);
  return result as ComputedStyle;
}

function cascadeSlots(winners: ReadonlyMap<string, Candidate>): Uint32Array {
  let slots = inheritedSlots;
  for (const name of winners.keys()) {
    const index = propertySlots.get(name);
    if (index === undefined) continue;
    if (slots === inheritedSlots) slots = inheritedSlots.slice();
    slots[index >>> 5]! |= 1 << (index & 31);
  }
  return slots;
}

const CSS_WIDE_VALUES = new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);
const WIDGET_BACKGROUND_PROPERTIES = new Set([
  "background", "background-color", "background-image", "background-attachment",
  "background-position", "background-position-x", "background-position-y",
  "background-clip", "background-origin", "background-size",
]);

export const PACKAGE_NAME = "@browser-engine/cascade" as const;

// Re-export the index-backed selector matcher (design.md §8.3): the cascade's
// SOLE path to matching rules, plus the brute-force reference matcher the
// equivalence property (task 5.4 / Req 4.3) asserts against. Exported here so
// the package surface advertises the index as the single entry point.
export {
  buildRuleIndex,
  userAgentRulePlan,
  prepareUserAgentRules,
  matchRulesFor,
  matchRulesForIndexed,
  matchPseudoRules,
  matchRulesByScan,
  candidateRulesFor,
  ruleMatches,
  selectorListMatcher,
  bindClassProbe,
  selectorTargetsHost,
  slottedRulesFor,
  slottedShadowRoots,
  partRulesFor,
  partExposures,
  isValidCustomElementName,
} from "./rule-index.js";
export type { RuleIndex, IndexedRule, IndexedPropertyRegistration, SupportedPseudoClass, CascadeOrigin } from "./rule-index.js";

// Form-control semantics shared by the state pseudo-classes AND the
// script bridge's validation API — one pure source of truth (RFC 0021).
export {
  computeValidity,
  controlChecked,
  controlDisabled,
  controlSelected,
  controlValueOf,
  inputType,
  isFormControl,
  isListedFormControl,
  ownerFormOf,
  radioGroupPeers,
  selectOptions,
  valueAsNumber,
  willValidate,
} from "./form-state.js";
export type { ValidityFlags } from "./form-state.js";

// The CSS Transitions / Web Animations value-interpolation core (timing
// functions + data-driven per-property interpolation), consuming the same
// `animationType`/`tsType` data rows the cascade resolves from.
export {
  parseEasing,
  canInterpolateValue,
  sampleEasing,
  interpolateValue,
  composeAnimationValue,
  interpolateStyle,
  animationProgress,
} from "./interpolate.js";
export type { Easing, StepPosition } from "./interpolate.js";
export {
  applyAnimationRange,
  parseAnimationTimeline,
  scrollTimelineProgress,
  timelineProgress,
  viewTimelineProgress,
} from "./scroll-timeline.js";
export type {
  AnimationTimeline,
  Scrollport,
  ScrollSource,
  TimelineAxis,
  ViewRange,
} from "./scroll-timeline.js";

/**
 * The document root font size in px used to build the `computeValue` context.
 * The Phase 1 `<length>` grammar resolves only `px`/`0` (no relative units), so
 * no Phase 1 property actually reads `rootFontSize`; it is carried as the
 * property table's initial font size so the context shape is already final and
 * deterministic (later phases thread the true root size without changing this
 * signature).
 */
const ROOT_FONT_SIZE = 16;

/** The viewport (initial containing block) size in px, the basis for `vw`/`vh`. */
export interface Viewport {
  readonly width: number;
  readonly height: number;
  readonly vertical?: boolean | undefined;
}

/**
 * The default viewport (initial containing block) for `vw`/`vh`/`vmin`/`vmax`
 * resolution when a caller does not supply one. Matches the layout engine's
 * 800px default viewport width (see cli `render.ts` `DEFAULT_CANVAS_WIDTH`); the
 * 600px height is the conventional companion. A caller that lays out at a
 * different viewport should pass the SAME size here so viewport units agree
 * with layout.
 */
const DEFAULT_VIEWPORT: Viewport = { width: 800, height: 600 };

/**
 * Compute the {@link ComputedStyle} for one node from the upstream DOM and
 * stylesheets (design.md §8.1). Reads ONLY frozen upstream IR.
 *
 * @param dom the frozen DomTree IR.
 * @param sheets the frozen StyleSheet IR list matched against the node.
 * @param node the node whose computed style is requested.
 * @param viewport the viewport size for `vw`/`vh`/`vmin`/`vmax` (defaults to
 *   {@link DEFAULT_VIEWPORT}); pass the layout viewport to keep units in sync.
 * @param origins optional per-sheet cascade origin labels (default: all
 *   `"author"`). When provided, must be the same length as `sheets`. The first
 *   sheet should typically be `"ua"` (the UA default stylesheet) so author
 *   rules always override UA rules regardless of specificity.
 * @returns the node's frozen, geometry-free ComputedStyle (Requirements 3.3, 11.1).
 */
export function cascade(
  dom: DomTree,
  sheets: readonly StyleSheet[],
  node: NodeId,
  viewport: Viewport = DEFAULT_VIEWPORT,
  origins?: readonly CascadeOrigin[],
  layerOrder?: readonly (readonly string[])[],
  options?: CascadeOptions,
): ComputedStyle {
  const index = buildRuleIndex(sheets, origins, layerOrder);
  return cascadeWithIndex(dom, index, node, viewport, layerOrder, undefined, undefined, options);
}

export function createComputedStyleResolver(
  dom: DomTree,
  sheets: readonly StyleSheet[],
  viewport: Viewport = DEFAULT_VIEWPORT,
  origins?: readonly CascadeOrigin[],
  layerOrder?: readonly (readonly string[])[],
  options?: CascadeOptions,
  /** Optional caller-owned memo (RFC 0038 style reuse across renders). */
  cache?: Map<NodeId, ComputedStyle>,
): (node: NodeId) => ComputedStyle {
  const index = buildRuleIndex(sheets, origins, layerOrder);
  const memo = cache ?? new Map<NodeId, ComputedStyle>();
  if (options?.styleEpoch) {
    const read = compileStyleReader(dom, index, viewport, layerOrder, memo, options);
    return node => read(node);
  }
  return (node: NodeId): ComputedStyle => cascadeWithIndex(dom, index, node, viewport, layerOrder, memo, undefined, options);
}

interface StyleLookup {
  get(id: NodeId): ComputedStyle | undefined;
  set(id: NodeId, style: ComputedStyle): void;
}

interface RowChildStyle {
  source: ComputedStyle;
  style: ComputedStyle;
  reusable?: boolean;
}

interface SiblingStyles {
  epoch: number;
  layers: readonly (readonly string[])[] | undefined;
  viewport: Viewport;
  options: CascadeOptions;
  index: RuleIndex;
  parent: NodeId;
  siblings: readonly NodeId[];
  inherited: ComputedStyle;
  tag: string;
  heights?: Map<string, ComputedStyle>;
  classPair?: {
    base: NonNullable<DomNode["attrs"]>;
    changed: NonNullable<DomNode["attrs"]>;
    baseClass: string;
    changedClass: string;
    baseVariant: RowVariant;
    changedVariant: RowVariant;
  };
  variants: Map<string | number | undefined, RowVariant>;
}

interface RowVariant {
  pattern: ReturnType<typeof siblingMatchPattern>;
  styles: (ComputedStyle | undefined)[];
  children?: Map<string, RowChildStyle>;
  items?: Map<string, MeasuredFlexItem>;
  change?: { target: RowVariant; height: Px; rule: IndexedRule } | null;
  columns?: {
    cells: { tag: string; classes: string; index: number }[];
    length: number;
    changed: FlexColumns;
    base?: FlexColumns;
  };
}

interface FlexColumns {
  items: MeasuredFlexItem[];
  offsets: number[];
  width: number;
}

function projectFlexColumn(columns: FlexColumns, variant: RowVariant, group: SiblingStyles, dom: DomTree,
  row: DomNode, child: DomNode, key: string, source: ComputedStyle): boolean {
  let item = variant.items?.get(key);
  if (item && (!item.reusable || item.source !== source)) return false;
  if (!item) {
    const rules = matchProjectedChild(group.index, dom, row, child);
    item = rules && compileFlexItem(rules, source, group.layers);
    if (!item) return false;
    item.reusable = true;
    (variant.items ??= new Map()).set(key, item);
  }
  columns.items.push(item);
  columns.offsets.push(columns.width);
  columns.width += item.width;
  return true;
}

function planRowChange(group: SiblingStyles, variant: RowVariant, dom: DomTree, node: DomNode, style: ComputedStyle) {
  if (group.variants.size >= 12) return null;
  const change = compileHeightSwitch(group.index, dom, node);
  if (!change || group.variants.has(change.key)) return null;
  const declaration = change.rule.rule.declarations[0]!;
  if (declaration.important || !fixedLength.test(declaration.value)) return null;
  const target: RowVariant = { pattern: variant.pattern, styles: [] };
  group.variants.set(change.key, target);
  group.classPair ??= { base: node.attrs!, changed: change.row.attrs!,
    baseClass: node.attrs!.get("class")!, changedClass: change.row.attrs!.get("class")!,
    baseVariant: variant, changedVariant: target };
  if (style.display === "flex" && node.children.length && node.children.length <= 8) {
    const cells: NonNullable<RowVariant["columns"]>["cells"] = [];
    const changed: FlexColumns = { items: [], offsets: [], width: 0 };
    let base: FlexColumns | undefined = { items: [], offsets: [], width: 0 };
    const source = childStyleSources.get(style) ?? style;
    let gaps = 0;
    for (let index = 0; index < node.children.length; index++) {
      const child = dom.nodes.get(node.children[index]!);
      if (child?.kind === "comment" || child?.kind === "text" && !/[^\t\n\f\r ]/.test(child.text ?? "")) {
        gaps++;
        continue;
      }
      const classes = child?.attrs?.get("class");
      if (!child || !classes || classes.length > 128 || child.attrs?.size !== 1 || child.shadow !== undefined ||
          !isHtmlElement(child) || !child.tag || !flexItemTag.test(child.tag)) continue;
      const key = child.tag + " " + classes;
      if (!projectFlexColumn(changed, target, group, dom, change.row, child, key, source)) break;
      if (base && !projectFlexColumn(base, variant, group, dom, node, child, key, source)) base = undefined;
      cells.push({ tag: child.tag, classes, index });
    }
    if (cells.length && cells.length + gaps === node.children.length) {
      target.columns = { cells, length: node.children.length, changed, ...(base ? { base } : {}) };
    }
  }
  return { target, height: px(Number(declaration.value.slice(0, -2))), rule: change.rule };
}

const siblingStyles = new WeakMap<StyleLookup, SiblingStyles>();
const shareableStyles = new WeakSet<ComputedStyle>();
const styleLanguages = new WeakMap<ComputedStyle, string | null>();

export function compileSiblingReader(cache: StyleLookup, siblings: readonly NodeId[]) {
  let previous: SiblingStyles | undefined;
  let attributes: DomNode["attrs"];
  let selected: ReturnType<SiblingStyles["variants"]["get"]>;
  let epoch: number | undefined;
  let projection: {
    group: SiblingStyles;
    epoch: number;
    pair: NonNullable<SiblingStyles["classPair"]>;
    columns: NonNullable<RowVariant["columns"]>;
    parents: ComputedStyle[];
    containers: WeakSet<ComputedStyle>;
  } | undefined;
  const groupOf = (current: DomNode) => {
    const group = siblingStyles.get(cache);
    if (!group || group.siblings !== siblings || group.parent !== current.parent || current.tag !== group.tag ||
        current.shadow !== undefined || !isHtmlElement(current) ||
        group.epoch !== group.options.styleEpoch?.(group.parent) || group.inherited !== cache.get(group.parent) ||
        hasPseudoCandidates(group.index, current)) return;
    return group;
  };
  const read = (current: DomNode, position: number): ComputedStyle | undefined => {
    const group = groupOf(current);
    if (!group) return;
    if (previous !== group || epoch !== group.epoch || !selected || current.attrs !== attributes) {
      const pair = group.classPair;
      const simple = pair && current.attrs?.size === 1 ? current.attrs.get("class") : undefined;
      if (pair && simple === pair.baseClass) selected = pair.baseVariant;
      else if (pair && simple === pair.changedClass) selected = pair.changedVariant;
      else {
        const key = group.index.rowKey(current);
        if (key === null) return;
        selected = group.variants.get(key);
      }
      attributes = current.attrs;
      previous = group;
      epoch = group.epoch;
    }
    if (!selected?.pattern) return;
    return selected.styles[selected.pattern(current, position)];
  };
  read.run = (dom: DomTree, seed: DomNode, start: number, stride: number, accepts: (style: ComputedStyle) => boolean,
    prepare?: (styles: readonly ComputedStyle[]) => ((id: NodeId, style: ComputedStyle) => boolean) | undefined) => {
    const group = groupOf(seed);
    if (!group || stride > 2 || dom.nodes.get(group.parent)?.children !== siblings) return start;
    const attrs = seed.attrs;
    const classes = attrs?.get("class");
    if (attrs && attrs.size !== (classes === undefined ? 0 : 1)) return start;
    const key = group.index.rowKey(seed);
    const variant = key === null ? undefined : group.variants.get(key);
    if (!variant?.pattern) return start;
    const { styles, pattern } = variant;
    const ready: ComputedStyle[] = [];
    for (const style of styles) {
      if (!style) continue;
      if (!accepts(style)) return start;
      ready.push(style);
    }
    if (!ready.length) return start;
    const write = prepare?.(ready);
    if (prepare && !write) return start;
    let last = start;
    for (let i = start + stride; i < siblings.length; i += stride) {
      if (stride === 2) {
        const gap = dom.nodes.get(siblings[i - 1]!);
        if (gap?.kind !== "comment" && (gap?.kind !== "text" || /[^\t\n\f\r ]/.test(gap.text ?? ""))) break;
      }
      const id = siblings[i]!;
      const node = dom.nodes.get(id);
      if (!node || node.parent !== group.parent || node.tag !== group.tag || node.shadow !== undefined ||
          !isHtmlElement(node) || node.attrs !== attrs && ((node.attrs?.size ?? 0) !== (attrs?.size ?? 0) ||
          node.attrs?.get("class") !== classes) || cache.get(id)) break;
      const style = styles[pattern(node, i)];
      if (!style || write && !write(id, style)) break;
      last = i;
    }
    return last;
  };
  read.classPair = () => {
    const group = siblingStyles.get(cache);
    const pair = group?.siblings === siblings ? group.classPair : undefined;
    const columns = pair?.changedVariant.columns;
    const styles = columns && repeatedStyles.get(cache);
    projection = undefined;
    if (group && pair && columns && styles && styles.index === group.index && !group.index.byPseudo.size &&
        styles.options === group.options && styles.layers === group.layers) {
      const source = columns.changed.items[0]!.source;
      if (styles.plainContainers.has(source)) {
        const parents: ComputedStyle[] = [];
        for (const style of pair.changedVariant.styles) {
          if (style && (childStyleSources.get(style) ?? style) === source && heightTemplates.has(style)) parents.push(style);
        }
        if (columns.base) {
          for (const style of pair.baseVariant.styles) {
            if (style && (childStyleSources.get(style) ?? style) === source && heightTemplates.has(style)) parents.push(style);
          }
        }
        if (parents.length) projection = { group, epoch: group.epoch, pair, columns, parents, containers: styles.plainContainers };
      }
    }
    return pair;
  };
  read.projectedStyles = () => projection?.parents;
  read.width = (dom: DomTree, current: DomNode, parent: ComputedStyle, target: DomNode, available: Px,
    sampled?: StyleLookup, remember?: (id: NodeId, item: MeasuredFlexItem) => boolean,
    gap = 0, position?: { offset: number }): Px | undefined => {
    if (!projection) return;
    const { group, columns, parents, pair } = projection;
    const classes = current.attrs?.size === 1 ? current.attrs.get("class") : undefined;
    const plan = classes === pair.changedClass ? columns.changed : classes === pair.baseClass ? columns.base : undefined;
    if (!plan || groupOf(current) !== group || !parents.includes(parent) || !(plan.width + gap * (columns.cells.length - 1) <= available) ||
        current.children.length !== columns.length || cache.get(current.id) !== parent ||
        group.epoch !== projection.epoch || repeatedStyles.get(cache)?.plainContainers !== projection.containers ||
        dom.nodes.get(group.parent)?.children !== siblings) return;
    const cells = columns.cells;
    if (columns.length !== cells.length && !validColumnGaps(dom, current, parent, cells)) return;
    let width: Px | undefined;
    for (let i = 0; i < cells.length; i++) {
      const id = current.children[cells[i]!.index]!;
      const child = id === target.id ? target : dom.nodes.get(id);
      const cell = cells[i]!;
      if (!child || child.parent !== current.id || child.tag !== cell.tag || !isHtmlElement(child) ||
          child.shadow !== undefined || child.attrs?.size !== 1 || child.attrs.get("class") !== cell.classes ||
          cache.get(id) || sampled?.get(id)) return;
      if (child === target) {
        width = plan.items[i]!.width;
        if (position) position.offset = plan.offsets[i]! + i * gap;
      }
    }
    if (remember && width !== undefined) {
      for (let i = 0; i < cells.length; i++) if (!remember(current.children[cells[i]!.index]!, plan.items[i]!)) return;
    }
    return width;
  };
  return read;
}

function validColumnGaps(dom: DomTree, row: DomNode, parent: ComputedStyle,
  cells: NonNullable<RowVariant["columns"]>["cells"]): boolean {
  for (let index = 0, i = 0; index < row.children.length; index++) {
    if (cells[i]?.index === index) { i++; continue; }
    const node = dom.nodes.get(row.children[index]!);
    if (node?.kind === "comment") continue;
    if (node?.kind !== "text" || /[^\t\n\f\r ]/.test(node.text ?? "") ||
        (parent["whiteSpaceCollapse"] ?? "collapse") !== "collapse" ||
        (parent["whiteSpace"] ?? "normal") !== "normal") return false;
  }
  return true;
}

function resizeRow(template: ComputedStyle, height: Px): ComputedStyle {
  if (template["height"] === height) return template;
  const row = Object.freeze({ ...template, height });
  heightTemplates.set(row, template);
  childStyleSources.set(row, childStyleSources.get(template) ?? template);
  if (shareableStyles.has(template)) shareableStyles.add(row);
  return row;
}

export function compileStyleReader(dom: DomTree, index: RuleIndex, viewport: Viewport,
  layers: readonly (readonly string[])[] | undefined, cache: StyleLookup, options: CascadeOptions) {
  if (options.documentUrl && !index.propertyRegistrations?.size && !options.registeredProperties?.size) {
    attachStyleProgram(dom, viewport, options, cache);
  }
  const epoch = options.styleEpoch?.(dom.root);
  const root = documentElementNode(dom)?.id;
  const staticElements = root !== undefined && epoch !== undefined;
  return (id: NodeId, node?: DomNode): ComputedStyle => {
    const known = cache.get(id);
    if (known) return known;
    node ??= dom.nodes.get(id);
    if (node?.parent != null) {
      const parent = cache.get(node.parent);
      if (parent && node.kind === "text") {
        const style = inheritedPlainStyles.get(parent);
        if (style) {
          cache.set(id, style);
          return style;
        }
      }
      if (parent && staticElements && node.parent !== dom.root && node.shadow === undefined && isHtmlElement(node)) {
        const rows = siblingStyles.get(cache);
        if (rows && rows.parent === node.parent && rows.tag === node.tag && rows.inherited === parent &&
            rows.index === index && rows.options === options && rows.layers === layers && rows.viewport === viewport &&
            rows.epoch === options.styleEpoch?.(node.parent) && rows.siblings === dom.nodes.get(node.parent)?.children &&
            !hasPseudoCandidates(index, node)) {
          const key = index.rowKey(node);
          const variant = key !== null && rows.variants.get(key);
          if (variant && variant.pattern) {
            const hit = variant.styles[variant.pattern(node)];
            if (hit) {
              cache.set(id, hit);
              return hit;
            }
          }
        }
        const group = repeatedStyles.get(cache);
        if (group && group.index === index && group.options === options && group.layers === layers &&
            group.width === viewport.width && group.height === viewport.height &&
            group.root === cache.get(root) && epoch === options.styleEpoch?.(dom.root)) {
          const children = group.children.get(parent);
          if (children) {
            const key = staticSubjectKey(index, node);
            const entry = key && children.get(key);
            if (entry) {
              const inherited = styleLanguages.get(parent);
              const language = inherited === undefined ? contentLanguageOf(dom, node) : inherited ?? undefined;
              if (entry.language === language) {
                cache.set(id, entry.style);
                return entry.style;
              }
            }
          }
        }
      }
    }
    return cascadeWithRuleIndex(dom, index, id, viewport, layers, cache, undefined, options);
  };
}

export function cascadeWithRuleIndex(
  dom: DomTree,
  index: RuleIndex,
  node: NodeId,
  viewport: Viewport = DEFAULT_VIEWPORT,
  layerOrder?: readonly (readonly string[])[],
  cache?: StyleLookup,
  /** Shadow DOM: `:host` rules from the element's own shadow root, applied to
   * `extras.node` only (the host) at `shadow-host` origin — below every
   * document rule for normal declarations (CSS Scoping §2.4). */
  extras?: { readonly node: NodeId; readonly rules: readonly IndexedRule[] },
  options?: CascadeOptions,
): ComputedStyle {
  if (cache) {
    const known = cache.get(node);
    if (known) return known;
    const current = dom.nodes.get(node);
    const siblings = current?.kind === "element" && current.parent !== null && options?.styleEpoch ?
      dom.nodes.get(current.parent)?.children : undefined;
    if (options?.styleEpoch && !extras && current?.kind === "element" && current.parent !== null &&
        current.tag && current.shadow === undefined && isHtmlElement(current) &&
        siblings && siblings.length >= 24 && !hasPseudoCandidates(index, current)) {
      const inherited = cache.get(current.parent);
      const classes = index.rowKey(current);
      if (inherited && classes !== null) {
        let group = siblingStyles.get(cache);
        const epoch = options.styleEpoch(current.parent);
        if (!group || group.siblings !== siblings || group.parent !== current.parent || group.inherited !== inherited || group.tag !== current.tag ||
            group.index !== index || group.options !== options || group.layers !== layerOrder || group.viewport !== viewport) {
          group = { parent: current.parent, siblings, inherited, tag: current.tag, index, options, epoch,
            layers: layerOrder, viewport, variants: new Map() };
          siblingStyles.set(cache, group);
        } else if (group.epoch !== epoch) {
          group.epoch = epoch;
          group.variants.clear();
          delete group.classPair;
          group.heights?.clear();
        }
        let variant = group.variants.get(classes);
        if (!variant && group.variants.size < 12 && (typeof classes !== "string" || classes.length <= 128)) {
          variant = { pattern: siblingMatchPattern(index, dom, current), styles: [] };
          group.variants.set(classes, variant);
        }
        if (variant?.pattern) {
          const slot = variant.pattern(current);
          const hit = variant.styles[slot];
          if (hit) {
            cache.set(node, hit);
            return hit;
          }
          const winners = selectWinners(dom, index, node, current, layerOrder, undefined, options);
          const signature = styleSignatures.get(winners);
          const size = signature?.tag === current.tag ? signature.dimensions : undefined;
          const base = size?.height !== undefined && group.heights?.get(size.base);
          if (base && size?.height !== undefined && (size.width === undefined || size.width === base["width"]) &&
              signature?.language === contentLanguageOf(dom, current)) {
            const style = resizeRow(base, size.height);
            variant.styles[slot] = style;
            cache.set(node, style);
            return style;
          }
          const style = cascadeWithIndex(dom, index, node, viewport, layerOrder, cache, extras, options, undefined, undefined, winners);
          if (shareableStyles.has(style)) {
            variant.styles[slot] = style;
            if (heightTemplates.has(style) && (group.heights?.size ?? 0) < 8) {
              const dimensions = styleSignatures.get(winners)?.dimensions;
              if (dimensions?.height !== undefined) {
                (group.heights ??= new Map()).set(dimensions.base, style);
                if (variant.change === undefined) variant.change = planRowChange(group, variant, dom, current, style);
                const base = winners.get("height");
                const change = variant.change;
                if (change && base && !base.important && !base.logicalSource && base.origin === "author" &&
                    !base.layer && base.treeScope === undefined && style["height"] === dimensions.height &&
                    slot < 4 && beats({ ...base, specificity: change.rule.rule.specificity, seq: -1 }, base, [])) {
                  change.target.styles[slot] ??= resizeRow(style, change.height);
                }
              }
            }
          }
          return style;
        }
      }
    }
    if (siblings && siblings.length < 24 && current?.parent != null && options?.styleEpoch &&
        current.tag && current.attrs?.has("class") && !extras && !index.byPseudo.size &&
        current.shadow === undefined && isHtmlElement(current)) {
      const group = siblingStyles.get(cache);
      const row = dom.nodes.get(current.parent);
      const classes = current.attrs.get("class")!;
      if (group && row && row.parent === group.parent && row.tag === group.tag && row.shadow === undefined && isHtmlElement(row) &&
          group.index === index &&
          group.options === options && group.viewport === viewport && group.layers === layerOrder && classes.length <= 128 &&
          (current.attrs.size === 1 || index.rowKey(current) !== null) &&
          group.siblings === dom.nodes.get(group.parent)?.children && group.inherited === cache.get(group.parent) &&
          group.epoch === options.styleEpoch(group.parent) && /^[a-z]+$/.test(current.tag)) {
        const rowKey = index.rowKey(row);
        const variant = rowKey === null ? undefined : group.variants.get(rowKey);
        const parent = cache.get(current.parent);
        if (variant?.pattern && parent && heightTemplates.has(parent)) {
          const children = variant.children ??= new Map<string, RowChildStyle>();
          const key = current.tag + " " + classes;
          const entry = children.get(key);
          if (entry) {
            const source = fixedFlexWidths.has(entry.style) ? childStyleSources.get(parent) ?? parent : parent;
            if (source === entry.source && (entry.reusable ??= matchesByAncestry(index, dom, node))) {
              cache.set(node, entry.style);
              return entry.style;
            }
          } else if (children.size < 16) {
            const style = cascadeWithIndex(dom, index, node, viewport, layerOrder, cache, extras, options);
            if (shareableStyles.has(style)) {
              const source = fixedFlexWidths.has(style) ? childStyleSources.get(parent) ?? parent : parent;
              children.set(key, { source, style });
            }
            return style;
          }
        }
      }
    }
    if (siblings && current?.parent != null && current.parent !== dom.root &&
        current.tag && current.shadow === undefined && !extras && isHtmlElement(current)) {
      const key = staticSubjectKey(index, current);
      const parent = cache.get(current.parent);
      const group = repeatedStyles.get(cache);
      if (key && parent && group && group.index === index && group.options === options && group.layers === layerOrder &&
          group.width === viewport.width && group.height === viewport.height &&
          group.root === rootComputedStyle(dom, index, node, viewport, layerOrder, cache, options)) {
        const existing = group.children.get(parent);
        const hit = existing?.get(key);
        const language = contentLanguageOf(dom, current);
        if (hit && hit.language === language) {
          cache.set(node, hit.style);
          return hit.style;
        }
        const style = cascadeWithIndex(dom, index, node, viewport, layerOrder, cache, extras, options);
        if (shareableStyles.has(style) && (existing?.size ?? 0) < 8 && repeatedStyles.get(cache) === group) {
          const children = existing ?? new Map<string, ChildStyle>();
          children.set(key, { language, style });
          if (!existing) group.children.set(parent, children);
        }
        return style;
      }
    }
    if (current?.kind === "text" && current.parent !== null) {
      const parent = cache.get(current.parent);
      const inherited = parent && inheritedPlainStyles.get(parent);
      if (inherited) {
        cache.set(node, inherited);
        return inherited;
      }
    }
  }
  return cascadeWithIndex(dom, index, node, viewport, layerOrder, cache, extras, options);
}

const UNBOXED_HTML_HIDDEN = new Set([
  "br", "wbr", "meter", "progress", "canvas", "embed", "object", "audio", "iframe",
  "img", "video", "frame", "frameset", "input", "textarea", "select",
]);

const inheritedPlainStyles = new WeakMap<ComputedStyle, ComputedStyle>();
type ChildStyle = { language: string | undefined; style: ComputedStyle };
const repeatedStyles = new WeakMap<StyleLookup, {
  index: RuleIndex;
  root: ComputedStyle | undefined;
  options: CascadeOptions | undefined;
  layers: readonly (readonly string[])[] | undefined;
  width: number;
  height: number;
  byParent: WeakMap<ComputedStyle, Map<string, ComputedStyle>>;
  plainContainers: WeakSet<ComputedStyle>;
  children: WeakMap<ComputedStyle, Map<string, ChildStyle>>;
}>();

interface DeclarationSet {
  winners: ReadonlyMap<string, Candidate>;
  next: number;
}

const declarationSets = new WeakMap<RuleIndex, {
  layers: readonly (readonly string[])[] | undefined;
  byRules: Map<string, DeclarationSet>;
  byIdentity: WeakMap<readonly IndexedRule[], ReadonlyMap<string, Candidate>>;
}>();
interface StaticStyleKey {
  tag: string | undefined;
  language: string | undefined;
  key: string;
  dimensions?: { base: string; width?: Px; height?: Px; color?: Color; plain?: "item" | "container" };
}

const styleSignatures = new WeakMap<ReadonlyMap<string, Candidate>, StaticStyleKey | null>();
const sizeTemplates = new WeakMap<Map<string, ComputedStyle>, Map<string, ComputedStyle>>();
const childStyleSources = new WeakMap<ComputedStyle, ComputedStyle>();
const fixedFlexWidths = new WeakMap<ComputedStyle, Px>();
const heightTemplates = new WeakMap<ComputedStyle, ComputedStyle>();

export function fixedRowTemplate(style: ComputedStyle): ComputedStyle | undefined {
  return heightTemplates.get(style);
}

export function fixedFlexWidth(style: ComputedStyle): Px | undefined {
  return fixedFlexWidths.get(style);
}

export interface MeasuredFlexItem {
  readonly source: ComputedStyle;
  readonly width: Px;
  readonly color: string | undefined;
  reusable?: boolean;
}

function applyBoxColor(style: Record<string | symbol, unknown>, base: ComputedStyle, color: Color, inherited: boolean): void {
  style["color"] = color;
  for (const field of (base as CascadeStyle)[CURRENT_COLOR_FIELDS] ?? []) style[field] = color;
  const overrides = new Set((base as CascadeStyle)[INHERITANCE_OVERRIDES]);
  if (inherited) overrides.delete("color");
  else overrides.add("color");
  style[INHERITANCE_OVERRIDES] = overrides.size ? Object.freeze(overrides) : undefined;
}

export function materializeFlexItem(item: MeasuredFlexItem): ComputedStyle {
  const style = { ...item.source, display: "block", width: item.width, height: "auto" };
  if (item.color) {
    const parsed = parseSpecified("color", item.color);
    if (parsed.ok && typeof parsed.value === "object" && parsed.value && "r" in parsed.value) {
      applyBoxColor(style, item.source, deepFreeze(parsed.value as Color), false);
    }
  }
  return Object.freeze(style);
}

const flexItemTag = /^(?:span|div|section|article|aside|header|footer|nav)$/;

export function measureFlexItem(dom: DomTree, cache: StyleLookup, child: DomNode, parent: ComputedStyle): MeasuredFlexItem | undefined {
  if (child.parent === null || !child.attrs?.has("class") ||
      !child.tag || !flexItemTag.test(child.tag) ||
      child.shadow !== undefined || !isHtmlElement(child) || cache.get(child.id) || cache.get(child.parent) !== parent) return;
  const source = childStyleSources.get(parent) ?? parent;
  const styles = repeatedStyles.get(cache);
  if (!styles?.plainContainers.has(source) || source.display !== "flex" || !heightTemplates.has(parent)) return;
  const group = siblingStyles.get(cache);
  const row = dom.nodes.get(child.parent);
  if (!group || !row || row.parent !== group.parent || row.tag !== group.tag || !isHtmlElement(row) ||
      row.shadow !== undefined ||
      group.epoch !== group.options.styleEpoch?.(group.parent) || group.inherited !== cache.get(group.parent) ||
      group.siblings !== dom.nodes.get(group.parent)?.children || group.index !== styles.index ||
      group.options !== styles.options || group.layers !== styles.layers || group.index.byPseudo.size) return;
  const rowKey = group.index.rowKey(row);
  const variant = rowKey === null ? undefined : group.variants.get(rowKey);
  const classes = child.attrs.get("class")!;
  if (!variant?.pattern || classes.length > 128 || child.attrs.size !== 1 && group.index.rowKey(child) === null) return;
  const key = child.tag + " " + classes;
  const items = variant.items ??= new Map<string, MeasuredFlexItem>();
  const prior = items.get(key);
  if (prior) {
    return prior.source === source && (prior.reusable ??= matchesByAncestry(group.index, dom, child.id)) ? prior : undefined;
  }
  return measureUncompiledItem(items, key, group, dom, child.id, source);
}

function measureUncompiledItem(items: Map<string, MeasuredFlexItem>, key: string, group: SiblingStyles,
  dom: DomTree, id: NodeId, source: ComputedStyle): MeasuredFlexItem | undefined {
  if (items.size >= 16) return;
  const item = compileFlexItem(matchRulesForIndexed(group.index, dom, id), source, group.layers);
  if (!item) return;
  items.set(key, item);
  return item;
}

function compileFlexItem(rules: readonly IndexedRule[], source: ComputedStyle,
  layers: SiblingStyles["layers"]): MeasuredFlexItem | undefined {
  let width: Candidate | undefined;
  let color: Candidate | undefined;
  let overlay = false;
  let seq = 0;
  for (const rule of rules) {
    for (const declaration of rule.rule.declarations) {
      const { property, value, important } = declaration;
      if (property === "overlay" && value === "none" && important) {
        overlay = true;
        continue;
      }
      if (important || rule.treeScope !== undefined || (property !== "width" && property !== "color")) return;
      const next = { value, important, origin: rule.origin, specificity: rule.rule.specificity, layer: rule.layer, seq: seq++ };
      if (property === "width") {
        if (!fixedLength.test(value)) return;
        if (!width || beats(next, width, layers ?? [])) width = next;
      } else {
        if (!/^(?:#[a-f0-9]{3,8}|[a-z]{1,24})$/i.test(value) ||
            /^(?:currentcolor|inherit|initial|unset|revert)$/i.test(value)) return;
        if (!color || beats(next, color, layers ?? [])) color = next;
      }
    }
  }
  if (overlay && width) return { source, width: px(Number(width.value.slice(0, -2))), color: color?.value };
  return;
}

const rowParents = new WeakMap<Map<string, ComputedStyle>, { key: StaticStyleKey; style: ComputedStyle }>();

const fixedLength = /^\d{1,6}(?:\.\d{1,6})?px$/i;

function dimensionKey(size: NonNullable<StaticStyleKey["dimensions"]>, color = ""): string {
  return size.base + ":" + (size.width ?? "") + "," + (size.height ?? "") + (size.plain ? ":" + color : "");
}

function plainBoxSignature(tag: string | undefined, language: string | undefined,
  winners: ReadonlyMap<string, Candidate>): StaticStyleKey | undefined {
  const overlay = winners.get("overlay");
  if (overlay?.value !== "none" || !overlay.important || (language?.length ?? 0) > 128) return;
  const dimensions: NonNullable<StaticStyleKey["dimensions"]> = { base: "", plain: "item" };
  let display = "";
  let color = "";
  for (const [name, rule] of winners) {
    if (name === "overlay") continue;
    if (rule.important || rule.logicalSource) return;
    if (name === "width" || name === "height") {
      if (!fixedLength.test(rule.value)) return;
      dimensions[name] = px(Number(rule.value.slice(0, -2)));
    } else if (name === "display") {
      display = rule.value;
      if (display === "flex" || display === "grid") dimensions.plain = "container";
      else if (display !== "block" && display !== "inline") return;
    } else if (name === "color") {
      color = rule.value;
    } else return;
  }
  if (winners.has("color")) {
    if (dimensions.plain === "container" || !/^(?:#[a-f0-9]{3,8}|[a-z]{1,24})$/i.test(color) ||
        /^(?:currentcolor|inherit|initial|unset|revert)$/i.test(color)) return;
    const parsed = parseSpecified("color", color);
    if (!parsed.ok || typeof parsed.value !== "object" || parsed.value === null || !("r" in parsed.value)) return;
    dimensions.color = parsed.value as Color;
  }
  dimensions.base = "box:" + JSON.stringify([tag, language, display, dimensions.width !== undefined, dimensions.height !== undefined]);
  const key = dimensionKey(dimensions, color);
  return { key, language, tag, dimensions };
}

function staticStyleKey(dom: DomTree, node: DomNode, winners: ReadonlyMap<string, Candidate>): StaticStyleKey | undefined {
  if (!/^(div|section|article|span|p|b|strong|em|li|ul|ol|main|header|footer|nav|aside|a|code|pre|h[1-6]|small|i|s|u|kbd|samp|blockquote|dl|dd|dt|figure|figcaption|time|table|thead|tbody|tfoot|tr|th|td|caption|colgroup|col)$/.test(node.tag ?? "") ||
      winners.size > 48 || node.attrs?.has("dir") || node.attrs?.has("lang")) return undefined;
  const saved = styleSignatures.get(winners);
  if (saved === null) return undefined;
  const language = contentLanguageOf(dom, node);
  if (saved && saved.tag === node.tag && saved.language === language) return saved;
  const signature = declarationSignature(node.tag, language, winners);
  styleSignatures.set(winners, signature);
  return signature ?? undefined;
}

function declarationSignature(tag: string | undefined, language: string | undefined,
  winners: ReadonlyMap<string, Candidate>): StaticStyleKey | null {
  const sized = winners.has("width") || winners.has("height");
  if (sized && winners.size <= 5) {
    const box = plainBoxSignature(tag, language, winners);
    if (box) return box;
  }
  const fields: unknown[] = [tag, language];
  let dimensions: StaticStyleKey["dimensions"];
  const fixed = sized && !winners.has("block-size") && !winners.has("inline-size") && !winners.has("all") && !winners.has("zoom");
  for (const [name, rule] of winners) {
    if (name.startsWith("--") || /(?:animation|transition|timeline|content|counter|anchor|container)/.test(name) ||
        rule.value.length > 128 || /[()\\]|(?:^|[0-9.])(?:ch|lh|ex|cap|ic)\b/i.test(rule.value)) return null;
    if ((rule.sourceUrl?.length ?? 0) > 512) return null;
    if (fixed && (name === "width" || name === "height") && !rule.logicalSource && fixedLength.test(rule.value)) {
      (dimensions ??= { base: "" })[name] = px(Number(rule.value.slice(0, -2)));
      fields.push(name, rule.important);
    } else if (!rule.logicalSource && !winners.has("all") && (name === "display" || name === "overlay" ||
        name === "color" || name.startsWith("background-"))) {
      fields.push(name, [rule.value, rule.important, rule.origin, rule.treeScope]);
    } else fields.push(name, rule);
  }
  const key = JSON.stringify(fields);
  if (key.length > 8192) return null;
  if (!dimensions) return { key, language, tag };
  dimensions.base = key;
  return { key: dimensionKey(dimensions), language, tag, dimensions };
}

interface StyleProgram {
  count: number;
  branches: Map<ComputedStyle, Map<string, ComputedStyle>>;
}

const programs = new Map<string, StyleProgram>();
const readerPrograms = new WeakMap<StyleLookup, { options: CascadeOptions; program: StyleProgram }>();
const reusableDeclarations = new WeakMap<ReadonlyMap<string, Candidate>, string | null>();

export function trimStylePrograms(limit = 1): void {
  for (const [key, program] of programs) {
    if (programs.size <= limit) break;
    program.branches.clear();
    programs.delete(key);
  }
}

function attachStyleProgram(dom: DomTree, viewport: Viewport, options: CascadeOptions, cache: StyleLookup): void {
  if (!options.documentUrl) return;
  const url = URL.parse(options.documentUrl);
  if (!url || url.protocol !== "https:" && url.protocol !== "http:" || url.origin === "null") return;
  const key = JSON.stringify([url.origin, dom.nodes.get(dom.root)?.documentMode, viewport.width, viewport.height,
    !!viewport.vertical, options.prefersColorScheme, options.initialFontFamily, options.fixedFontSize, options.minimumLogicalFontSize]);
  let program = programs.get(key);
  if (program) programs.delete(key);
  else {
    trimStylePrograms(3);
    program = { count: 0, branches: new Map([[INITIAL_STYLE, new Map()]]) };
  }
  programs.set(key, program);
  readerPrograms.set(cache, { options, program });
}

function portableDeclarations(winners: ReadonlyMap<string, Candidate>): string | null {
  if (winners.size > 48) return null;
  const prior = reusableDeclarations.get(winners);
  if (prior !== undefined) return prior;
  const fields: unknown[] = [];
  for (const [name, rule] of winners) {
    if (rule.origin === "inline" || rule.origin === "hint" || rule.treeScope !== undefined ||
        name.startsWith("--") || /animation|transition|timeline|content|counter|anchor|container|^all$/.test(name) ||
        rule.value.length > 128 || /[()\\]|[0-9.](?:r?(?:ch|lh|ex|cap|ic))\b/i.test(rule.value)) {
      reusableDeclarations.set(winners, null);
      return null;
    }
    fields.push(name, rule.value, rule.important, rule.origin, rule.logicalSource, rule.layer, rule.specificity, rule.seq);
  }
  const key = JSON.stringify(fields);
  const result = key.length <= 4096 ? key : null;
  reusableDeclarations.set(winners, result);
  return result;
}

function reusableBranch(cache: StyleLookup, options: CascadeOptions, parent: ComputedStyle,
  node: DomNode, signature: StaticStyleKey | undefined, documentElement: boolean, winners: ReadonlyMap<string, Candidate>) {
  const reader = readerPrograms.get(cache);
  if (!reader || reader.options !== options) return;
  const { program } = reader;
  const branch = program.branches.get(parent);
  if (!branch) return;
  const document = node.kind === "document";
  if (!document && !signature && !(isHtmlElement(node) && /^(?:html|head|body|script|style)$/.test(node.tag ?? ""))) return;
  if (!document && node.parent === null) return;
  const declarations = portableDeclarations(winners);
  if (declarations === null) return;
  const key = JSON.stringify([document ? "#document" : node.tag, documentElement, signature?.language]) + declarations;
  return { program, branch, key };
}

function registerTemplate(pool: Map<string, ComputedStyle>, signature: StaticStyleKey, frozen: ComputedStyle,
  winners: ReadonlyMap<string, Candidate>, containers: WeakSet<ComputedStyle> | undefined, track: boolean, plain: boolean, reused = false) {
  if (pool.size < 8 && !usesSiblingGeometry(frozen)) {
    pool.set(signature.key, frozen);
    if (track) styleLanguages.set(frozen, signature.language ?? null);
    const dimensions = signature.dimensions;
    if (dimensions && effectiveZoom(frozen) === 1 &&
        (dimensions.width === undefined || dimensions.width === frozen["width"]) &&
        (dimensions.height === undefined || dimensions.height === frozen["height"])) {
      let templates = sizeTemplates.get(pool);
      if (!templates) sizeTemplates.set(pool, templates = new Map<string, ComputedStyle>());
      templates.set(dimensions.base, frozen);
      if (frozen.display === "flex" || frozen.display === "grid") {
        if (plain && dimensions.plain === "container") containers?.add(frozen);
        let compatible = true;
        for (const name of winners.keys()) {
          if (!/^(?:width|height|display|overlay|align-items|background(?:-.*)?)$/.test(name)) {
            compatible = false;
            break;
          }
        }
        if (compatible) {
          if (dimensions.height !== undefined) heightTemplates.set(frozen, frozen);
          const row = rowParents.get(pool);
          if (!row) rowParents.set(pool, { key: signature, style: frozen });
          else if (!reused && row.style !== frozen && row.key.tag === signature.tag && row.key.language === signature.language &&
              row.style.display === frozen.display) childStyleSources.set(frozen, row.style);
        }
      }
    }
    if (track) shareableStyles.add(frozen);
  }
}

function cascadeWithIndex(
  dom: DomTree,
  index: RuleIndex,
  node: NodeId,
  viewport: Viewport,
  layerOrder?: readonly (readonly string[])[],
  cache?: StyleLookup,
  extras?: { readonly node: NodeId; readonly rules: readonly IndexedRule[] },
  options?: CascadeOptions,
  generated?: {
    readonly parent: ComputedStyle;
    readonly winners: ReadonlyMap<string, Candidate>;
    readonly pseudo?: true;
    readonly rootFontSize?: number;
    readonly rootStyle?: ComputedStyle | undefined;
  },
  resampled?: {
    readonly parent: ComputedStyle;
    readonly winners: ReadonlyMap<string, Candidate>;
    readonly samples: CustomSamples;
    readonly rootFontSize: number | undefined;
    readonly rootStyle: ComputedStyle | undefined;
  },
  selected?: ReadonlyMap<string, Candidate>,
): ComputedStyle {
  if (cache !== undefined) {
    const hit = cache.get(node);
    if (hit !== undefined) return hit;
  }
  const domNode = dom.nodes.get(node);
  const parentStyle = resampled?.parent ?? generated?.parent ?? resolveParentStyle(dom, index, domNode, viewport, layerOrder, cache, options);
  const isText = generated === undefined && domNode?.kind === "text";
  if (isText && resampled === undefined) {
    const inherited = inheritedPlainStyles.get(parentStyle);
    if (inherited !== undefined) {
      cache?.set(node, inherited);
      return inherited;
    }
  }

  // 1) Collect the declarations of every rule matching this node, in document
  //    order (a stable per-declaration sequence drives the source-order
  //    tie-break across all sheets — design.md §8.1).
  let winners = resampled?.winners ?? generated?.winners ?? selected ?? selectWinners(dom, index, node, domNode, layerOrder, node === extras?.node ? extras.rules : undefined, options);
  if (resampled === undefined && generated === undefined && domNode?.kind === "element" && !winners.has("direction")) {
    const direction = htmlAutoDirection(dom, domNode);
    if (direction !== undefined) {
      const withDirection = new Map(winners);
      withDirection.set("direction", { value: direction, important: false, origin: "ua", specificity: [0, 0, 0], seq: -1 });
      winners = withDirection;
    }
  }
  if (resampled !== undefined && resampled.samples.size > 0) {
    const animated = new Map(winners);
    for (const [name, value] of resampled.samples) animated.set(name, { value: value ?? "initial", important: false,
      origin: "author", specificity: [0, 0, 0], seq: -1 });
    winners = animated;
  }
  const pseudo = generated === undefined && domNode?.kind === "element" && hasPseudoCandidates(index, domNode)
    ? pseudoWinnersFor(dom, index, node, layerOrder) : undefined;
  const matchedPseudo = pseudo !== undefined && [...index.byPseudo.keys()].some((kind) => pseudo(kind).size > 0)
    ? pseudo : undefined;
  const defaultOverlayOnly = winners.size === 0 || (winners.size === 1 && winners.get("overlay")?.value === "none");
  const plainElement = generated === undefined && defaultOverlayOnly && isHtmlElement(domNode) &&
    domNode.parent !== null && domNode.parent !== dom.root && domNode.tag !== "button" &&
    !UNBOXED_HTML_HIDDEN.has(domNode.tag ?? "") &&
    parentStyle.display !== "contents" && !laysOutFlexOrGridItems(parentStyle.display) && matchedPseudo === undefined;
  if (plainElement && resampled === undefined) {
    const inherited = inheritedPlainStyles.get(parentStyle);
    if (inherited !== undefined) {
      cache?.set(node, inherited);
      return inherited;
    }
  }
  // Collect custom properties (--foo) for var() substitution. Custom properties
  // inherit, so merge the parent's resolved custom properties with this node's
  // own declarations.
  const parentCustom = (parentStyle as unknown as Record<symbol, unknown>)[CUSTOM_PROPS] as CustomPropertyMap | undefined;
  const registrations = options?.registeredProperties ?? index.propertyRegistrations;
  const documentElement = generated === undefined && domNode?.kind === "element" && domNode.parent === dom.root &&
    dom.nodes.get(dom.root)?.kind === "document";
  const rootStyle = resampled?.rootStyle ?? generated?.rootStyle ?? rootComputedStyle(dom, index, node, viewport, layerOrder, cache, options);
  let pool: Map<string, ComputedStyle> | undefined;
  let containers: WeakSet<ComputedStyle> | undefined;
  let signature: StaticStyleKey | undefined;
  if (cache && !documentElement && !plainElement && !generated && !resampled && !extras && !matchedPseudo &&
      !registrations?.size && isHtmlElement(domNode) && domNode.parent !== null &&
      parentStyle.display !== "contents" && !parentStyle.display.startsWith("ruby")) {
    signature = staticStyleKey(dom, domNode, winners);
    if (signature) {
      let group = repeatedStyles.get(cache);
      if (!group || group.index !== index || group.root !== rootStyle || group.options !== options ||
          group.layers !== layerOrder || group.width !== viewport.width || group.height !== viewport.height) {
        group = { index, root: rootStyle, options, layers: layerOrder, width: viewport.width, height: viewport.height,
          byParent: new WeakMap(), plainContainers: new WeakSet(), children: new WeakMap() };
        repeatedStyles.set(cache, group);
      }
      containers = group.plainContainers;
      const origin = childStyleSources.get(parentStyle);
      const parent = origin && !/inherit/i.test(signature.key) ? origin : parentStyle;
      pool = group.byParent.get(parent);
      if (!pool) {
        pool = new Map<string, ComputedStyle>();
        group.byParent.set(parent, pool);
      }
      let shared = pool.get(signature.key);
      const dimensions = signature.dimensions;
      if (!shared && dimensions && pool.size < 8) {
        const template = sizeTemplates.get(pool)?.get(dimensions.base);
        const base = template ?? (dimensions.plain === "item" && containers.has(parent) ? parent : undefined);
        if (base) {
          if (template && dimensions.height !== undefined && heightTemplates.has(template) &&
              (dimensions.width === undefined || dimensions.width === template["width"])) {
            const row = resizeRow(template, dimensions.height);
            pool.set(signature.key, row);
            cache.set(node, row);
            return row;
          }
          const style: Record<string | symbol, unknown> = { ...base };
          if (!template) {
            style["display"] = "block";
            style["width"] = style["height"] = "auto";
          }
          if (dimensions.width !== undefined) style["width"] = dimensions.width;
          if (dimensions.height !== undefined) style["height"] = dimensions.height;
          const inherited = dimensions.color === undefined;
          const recolor = inherited ? !winners.has("color") && !inheritsStyleField(base, "color")
            : inheritsStyleField(base, "color") || dimensions.color !== base.color;
          if (recolor) {
            const color = dimensions.color ? deepFreeze(dimensions.color) : parentStyle.color;
            applyBoxColor(style, base, color, inherited);
          }
          shared = Object.freeze(style) as ComputedStyle;
          if (dimensions.plain === "item" && dimensions.width !== undefined && dimensions.height === undefined &&
              shared.display === "block" && (shared["writingMode"] ?? "horizontal-tb") === "horizontal-tb" &&
              (template ? fixedFlexWidths.has(template) : containers.has(parent))) {
            fixedFlexWidths.set(shared, dimensions.width);
          }
          pool.set(signature.key, shared);
          if (!recolor && template) childStyleSources.set(shared, childStyleSources.get(base) ?? base);
          if (options?.styleEpoch) shareableStyles.add(shared);
        }
      }
      if (shared) {
        cache.set(node, shared);
        return shared;
      }
    }
  }
  const reuse = options?.documentUrl && cache && domNode && !generated && !resampled && !extras && !matchedPseudo &&
    !registrations?.size && !parentCustom?.size && domNode.shadow === undefined && !plainElement &&
    (signature || domNode.kind === "document" || documentElement || domNode.tag === "head" || domNode.tag === "body" ||
      domNode.tag === "script" || domNode.tag === "style")
    ? reusableBranch(cache, options, parentStyle, domNode, signature, documentElement, winners) : undefined;
  if (reuse && cache) {
    const hit = reuse.branch.get(reuse.key);
    if (hit) {
      if (pool && signature) registerTemplate(pool, signature, hit, winners, containers, !!options?.styleEpoch,
        !(hit as CascadeStyle)[FONT_RELATIVE_VALUES], true);
      cache.set(node, hit);
      return hit;
    }
  }
  const inheritedRem = resampled?.rootFontSize ?? generated?.rootFontSize ?? rootStyle?.fontSize ?? ROOT_FONT_SIZE;
  const parentFontSizePx = typeof parentStyle.fontSize === "number" ? parentStyle.fontSize : ROOT_FONT_SIZE;
  const rootMode = documentElement ? winners.get("writing-mode")?.value.trim().toLowerCase()
    : (rootStyle ?? generated?.parent)?.["writingMode"];
  const vertical = typeof rootMode === "string" && /^(vertical|sideways)-/.test(rootMode);
  if (vertical !== (viewport.vertical === true)) viewport = { ...viewport, vertical };
  const custom = registrations === undefined || registrations.size === 0
    ? collectCustomProperties(winners, parentCustom ?? emptyCustomProperties)
    : collectStylesheetCustomProperties(winners, registrations, parentCustom ?? emptyCustomProperties,
      parentFontSizePx, inheritedRem, documentElement, viewport, options?.documentBaseUrl);
  let forcedWritingMode: string | undefined;
  if (generated === undefined && (parentStyle.display === "ruby" || parentStyle.display === "ruby-text-container")) {
    const displayed = winners.get("display");
    const display = displayed === undefined ? undefined : substituteVarInValue(displayed.value, custom)?.trim().toLowerCase();
    if (display === "ruby-text") {
      const positionWinner = winners.get("ruby-position");
      const declaredPosition = positionWinner === undefined ? undefined
        : substituteVarInValue(positionWinner.value, custom)?.trim().toLowerCase();
      const position = declaredPosition === undefined || declaredPosition === "inherit" ||
          declaredPosition === "unset" || declaredPosition === "revert"
        ? parentStyle["rubyPosition"] : declaredPosition;
      if (position === "inter-character") {
        const enclosing = parentStyle.display === "ruby" || domNode?.parent === null || domNode?.parent === undefined
          ? parentStyle : resolveParentStyle(dom, index, dom.nodes.get(domNode.parent), viewport, layerOrder, cache, options);
        if (enclosing.display === "ruby" && enclosing["writingMode"] === "horizontal-tb") forcedWritingMode = "vertical-rl";
      }
    }
  }
  let expandedWinners: Map<string, Candidate> | undefined;
  let needsRecipe = matchedPseudo !== undefined;
  let importantFields: Set<string> | undefined;
  let overlayImportant = false;
  for (const [name, candidate] of winners) {
    if (name.startsWith("--")) {
      needsRecipe = true;
      if (candidate.important) (importantFields ??= new Set()).add(name);
    }
    if (!/var\(/i.test(candidate.value)) continue;
    needsRecipe = true;
    const longhands = shorthandLonghands(name);
    if (longhands === null) continue;
    const value = resourceValue(candidate, custom, options?.documentBaseUrl);
    const declarations = value === null ? null : expandShorthand(name, value);
    expandedWinners ??= new Map(winners);
    for (const property of longhands) {
      const current = expandedWinners.get(property);
      if (current === undefined || beats(candidate, current, layerOrder ?? [])) {
        expandedWinners.set(property, { ...candidate, value: declarations?.find((decl) => decl.property === property)?.value ?? "unset" });
      }
    }
  }
  const winnersForProps = mapLogicalWinners(expandedWinners ?? winners, parentStyle, custom, layerOrder, forcedWritingMode);
  let siblings: ReturnType<typeof countSiblingElements> | undefined;
  const siblingValue = (name: TreeCountingFunction): number => {
    const count = siblings ??= countSiblingElements(dom, domNode);
    return name === "sibling-index" ? count.index : count.count;
  };
  const treeCountingFor = (value: string | null, winner: Candidate | undefined): FontLengthMetrics["treeCount"] =>
    value !== null && /sibling-(?:index|count)\(/i.test(value) ? winner?.origin === "part" ? () => 1 : siblingValue : undefined;

  const familyWinner = winnersForProps.get("font-family");
  const familyValue = familyWinner === undefined ? null : resourceValue(familyWinner, custom, options?.documentBaseUrl);
  const familyInitial = familyValue?.trim().toLowerCase() === "initial";
  const specifiedFamily = parseFontDeclaration("font-family", familyValue);
  const standardFamily = options?.initialFontFamily !== undefined && specifiedFamily?.ok !== true &&
    (familyInitial || parentStyle === INITIAL_STYLE || parentStyle[STANDARD_FONT_FAMILY] === true);
  const initialFamily = options?.initialFontFamily ?? INITIAL_STYLE["fontFamily"];
  const fontFamily = specifiedFamily?.ok === true ? specifiedFamily.value :
    familyInitial || standardFamily ? initialFamily : parentStyle["fontFamily"];

  // 2 & 3) Resolve every property in the data table to a computed value.
  // CSS Values 4 §6.1: `rem` is relative to the ROOT element's COMPUTED
  // font-size, not the initial 16px. A site that sets `html{font-size:62.5%}`
  // (10px) or a media-driven 75% (12px) must shrink every rem accordingly.
  // `font-size` must resolve FIRST: it is the `em` basis for every other length
  // on this element, while its OWN `em` is relative to the PARENT font size
  // (CSS Values 4 §6.1). Resolve it once up front, then reuse as the em basis.
  const fsWinner = winnersForProps.get("font-size");
  const fontValue = fsWinner === undefined ? null : resourceValue(fsWinner, custom, options?.documentBaseUrl);
  const specifiedFontSize = parseFontDeclaration("font-size", fontValue);
  const parentNode = generated !== undefined || domNode?.parent == null ? domNode : dom.nodes.get(domNode.parent);
  const fontTreeCount = treeCountingFor(fontValue, fsWinner);
  let parentMetrics: FontLengthMetrics | undefined = fontTreeCount === undefined ? undefined : { treeCount: fontTreeCount };
  if (fontValue !== null && /\dch\b/i.test(fontValue)) {
    parentMetrics = { ...parentMetrics, chRatio: options?.characterWidthRatio?.(parentStyle, contentLanguageOf(dom, parentNode)) };
  }
  if (fontValue !== null && usesLineRelativeLength(fontValue)) {
    parentMetrics = { ...parentMetrics, ...lineLengthMetrics(dom, parentNode, parentStyle, rootStyle, options) };
  }
  const parentFontState = (parentStyle as CascadeStyle)[FONT_SIZE_STATE];
  const fixedSize = options?.fixedFontSize ?? ROOT_FONT_SIZE;
  const fontSize = fontSizing(specifiedFontSize, fontValue?.trim().toLowerCase() === "initial", fontFamily, parentStyle,
    parentFontState, parentFontSizePx, inheritedRem, fixedSize, viewport, parentMetrics,
    dom.nodes.get(dom.root)?.documentMode === "quirks");
  const logicalMinimum = fontSize.absolute ? 0 : options?.minimumLogicalFontSize ?? 0;
  const fontSizePx = px(usedFontSize(fontSize.specified, logicalMinimum));
  const remBasis = documentElement ? fontSizePx : inheritedRem;
  const context = { rootFontSize: remBasis };

  const result = newStyle(documentElement, standardFamily, options?.fixedFontSize !== undefined);
  if (domNode?.namespaceURI === SVG_NAMESPACE) {
    const names = [...svgGeometryProperties(domNode.tag ?? ""), ...SVG_PRESENTATION_PROPERTIES].filter(name => winnersForProps.has(name));
    if (names.length > 0) result[SVG_DECLARED_PROPERTIES] = new Set(names);
  }
  if (options?.fixedFontSize !== undefined) result[FONT_SIZE_STATE] = fontSize;
  // Store the resolved custom properties via Symbol for inheritance.
  (result as unknown as Record<symbol, unknown>)[CUSTOM_PROPS] = custom;

  const currentColorFields: string[] = [];
  const parentCurrentColor = (parentStyle as CascadeStyle)[CURRENT_COLOR_FIELDS];
  let inheritanceOverrides: Set<string> | undefined;
  let fontRelative: Map<string, FontRelativeValue> | undefined;
  const preference = options?.prefersColorScheme ?? "light";
  let scheme: "light" | "dark" = "light";
  const slots = cascadeSlots(winnersForProps);
  let block = 0;
  let pending = slots[block]!;
  while (true) {
    if (!pending) {
      if (++block === slots.length) break;
      pending = slots[block]!;
      continue;
    }
    const prop = CASCADE_PROPERTIES[block * 32 + 31 - Math.clz32(pending & -pending)]!;
    pending &= pending - 1;
    if (prop.name === "writing-mode" && forcedWritingMode !== undefined) {
      result[prop.field] = forcedWritingMode;
      if (prop.inherited) (inheritanceOverrides ??= new Set()).add(prop.field);
      continue;
    }
    const winner = winnersForProps.get(prop.name);
    if (winner === undefined && prop.name !== "font-size" && prop.name !== "font-family" && prop.name !== "color-scheme") {
      const field = prop.field;
      if (prop.inherited ? parentCurrentColor?.includes(field) : prop.initialUsesCurrentColor) {
        result[field] = result["color"];
        currentColorFields.push(field);
        if (prop.inherited) (inheritanceOverrides ??= new Set()).add(field);
      } else {
        result[field] = prop.inherited ? parentStyle[field] : prop.initial;
      }
      continue;
    }
    if (winner?.important === true && prop.animationType !== "none") {
      if (prop.field === "overlay") overlayImportant = true;
      else (importantFields ??= new Set()).add(prop.field);
    }
    const value = prop.name === "font-size" ? fontValue : prop.name === "font-family" ? familyValue :
      winner === undefined ? null : resourceValue(winner, custom, options?.documentBaseUrl);
    const keyword = value?.trim().toLowerCase() ?? "";
    const specified = prop.name === "font-size" ? specifiedFontSize : prop.name === "font-family" ? specifiedFamily :
      value !== null && !CSS_WIDE_VALUES.has(keyword) ? parseSpecified(prop.name, value) : undefined;
    let computed: unknown;
    let referencesCurrentColor = false;
    let fromParent = false;
    if (specified?.ok === true) {
      if (prop.syntax.kind === "color") {
        const color = selectCssColor(specified.value as CssColor, scheme);
        referencesCurrentColor = color === "currentcolor" && prop.name !== "color";
        fromParent = color === "currentcolor" && prop.name === "color";
        computed = color === "currentcolor" ? (prop.name === "color" ? parentStyle.color : result["color"]) : color;
      } else {
        const treeCount = treeCountingFor(value, winner);
        if (treeCount === siblingValue) result[TREE_COUNTING_STYLE] = true;
        computed = prop.name === "font-size" ? fontSizePx : computeLengthValue(prop, specified.value, parentStyle, fontSizePx,
          treeCount === undefined ? context : { ...context, treeCount }, viewport);
        const recipe = fontRelativeValue(prop.name, specified.value, value!);
        if (recipe !== undefined) {
          (fontRelative ??= new Map()).set(prop.field, treeCount === undefined ? recipe : { ...recipe, treeCount });
        }
      }
    } else {
      const inherits = keyword === "inherit" || (prop.inherited && keyword !== "initial");
      const inheritedField = inherits && winner?.logicalSource !== undefined
        ? toCamelCase(physicalCssPropertyName(winner.logicalSource, parentStyle)) : prop.field;
      referencesCurrentColor = inherits ? parentCurrentColor?.includes(inheritedField) === true : prop.initialUsesCurrentColor === true;
      fromParent = inherits && !referencesCurrentColor;
      computed = referencesCurrentColor ? result["color"] : inherits ? parentStyle[inheritedField] : prop.initial;
    }
    if (prop.name === "font-size") computed = fontSizePx;
    else if (prop.name === "font-family") computed = fontFamily;
    if (fromParent !== prop.inherited) (inheritanceOverrides ??= new Set()).add(prop.field);
    result[prop.field] = computed;
    if (referencesCurrentColor) currentColorFields.push(prop.field);
    if (prop.name === "color-scheme" && typeof computed === "string") {
      scheme = usedColorScheme(computed, preference);
    }
  }
  let elementMetrics: FontLengthMetrics | undefined;
  if (fontRelative !== undefined) {
    const elementStyle = result as unknown as ComputedStyle;
    const lineHeight = fontRelative.get("lineHeight");
    if (lineHeight?.ch || lineHeight?.lineRelative) {
      const chRatio = lineHeight.ch ? options?.characterWidthRatio?.(elementStyle, contentLanguageOf(dom, domNode)) : undefined;
      if (chRatio !== undefined) elementMetrics = { chRatio };
      if (lineHeight.lineRelative && parentMetrics?.lineHeight === undefined) {
        parentMetrics = { ...parentMetrics, ...lineLengthMetrics(dom, parentNode, parentStyle, rootStyle, options) };
      }
      result["lineHeight"] = computeLengthValue(PROPERTIES_BY_FIELD.get("lineHeight")!, lineHeight.specified,
        parentStyle, fontSizePx, { ...context, ...parentMetrics, chRatio, treeCount: lineHeight.treeCount }, viewport);
    }
    for (const [field, recipe] of fontRelative) {
      if (field === "fontSize" || field === "lineHeight" || (!recipe.ch && !recipe.lineRelative)) continue;
      if (recipe.ch && elementMetrics?.chRatio === undefined && options?.characterWidthRatio !== undefined) {
        elementMetrics = { ...elementMetrics, chRatio: options.characterWidthRatio(elementStyle, contentLanguageOf(dom, domNode)) };
      }
      if (recipe.lineRelative && elementMetrics?.lineHeight === undefined) {
        elementMetrics = { ...elementMetrics, ...lineLengthMetrics(dom, domNode, elementStyle,
          documentElement ? elementStyle : rootStyle, options) };
      }
      const property = PROPERTIES_BY_FIELD.get(field)!;
      result[field] = computeLengthValue(property, recipe.specified, parentStyle, fontSizePx,
        { ...context, ...elementMetrics, treeCount: recipe.treeCount }, viewport);
    }
  }
  const outOfFlow = result["position"] === "absolute" || result["position"] === "fixed";
  if (generated === undefined && domNode?.kind === "element" && result["display"] === "contents") {
    if (domNode.namespaceURI === MATHML_NAMESPACE ||
        (isHtmlElement(domNode) && UNBOXED_HTML_HIDDEN.has(domNode.tag ?? "")) ||
        (domNode.namespaceURI === SVG_NAMESPACE && domNode.tag === "svg" &&
          dom.nodes.get(domNode.parent ?? dom.root)?.namespaceURI !== SVG_NAMESPACE)) {
      result["display"] = "none";
    } else if (domNode.parent === dom.root || domNode.id === dom.root) {
      result["display"] = "block";
    }
  }
  if (generated === undefined && isHtmlElement(domNode) && result["display"] === "inline" &&
      (domNode?.tag === "input" || domNode?.tag === "textarea" || domNode?.tag === "select" || domNode?.tag === "button")) {
    result["display"] = "inline-block";
  }
  if (outOfFlow) result["float"] = "none";
  let boxParentDisplay = parentStyle.display;
  if (generated === undefined && domNode?.kind === "element" && boxParentDisplay === "contents") {
    let parent = domNode.parent === null ? undefined : dom.nodes.get(domNode.parent);
    while (boxParentDisplay === "contents" && parent !== undefined) {
      boxParentDisplay = resolveParentStyle(dom, index, parent, viewport, layerOrder, cache, options).display;
      parent = parent.parent === null ? undefined : dom.nodes.get(parent.parent);
    }
  }
  const flexOrGridItem = (generated?.pseudo === true || (generated === undefined && domNode?.kind === "element")) &&
    laysOutFlexOrGridItems(boxParentDisplay);
  if (outOfFlow || result["float"] === "left" || result["float"] === "right" || flexOrGridItem) {
    switch (result["display"]) {
      case "inline":
      case "inline-block":
      case "table-row-group":
      case "table-header-group":
      case "table-footer-group":
      case "table-row":
      case "table-cell":
      case "table-column-group":
      case "table-column":
      case "table-caption":
        result["display"] = "block";
        break;
      case "inline-flex": result["display"] = "flex"; break;
      case "inline-grid": result["display"] = "grid"; break;
      case "inline-table": result["display"] = "table"; break;
    }
  }
  if (currentColorFields.length > 0) (result as unknown as Record<symbol, unknown>)[CURRENT_COLOR_FIELDS] = Object.freeze(currentColorFields);
  if (overlayImportant) result[IMPORTANT_FIELDS] = importantFields?.add("overlay") ?? importantOverlay;
  else if (importantFields) result[IMPORTANT_FIELDS] = importantFields;
  if (generated === undefined && isHtmlElement(domNode) && (domNode.tag === "button" || inputButtonLabelOf(domNode) !== undefined) &&
      (result["appearance"] === "auto" || result["appearance"] === "button") &&
      !hasAuthorWidgetDecoration(winnersForProps, custom)) {
    result[NATIVE_BUTTON_APPEARANCE] = { scheme, state: nativeButtonState(dom, domNode) };
  }

  // `margin: 1px 2px` expands into longhands, so the shorthand field would
  // otherwise stay at its initial zero quad. A non-zero longhand wins that
  // side. A zero longhand leaves the shorthand side alone, which keeps
  // `calc()` margins that the expander does not claim.
  const marginBase = result["margin"] as { top?: unknown; right?: unknown; bottom?: unknown; left?: unknown };
  const marginSide = (key: "top" | "right" | "bottom" | "left", longhand: unknown): number => {
    if (typeof longhand === "number" && Number.isFinite(longhand) && longhand !== 0) return longhand;
    const prev = marginBase[key];
    return typeof prev === "number" && Number.isFinite(prev) ? prev : 0;
  };
  const top = marginSide("top", result["marginTop"]);
  const right = marginSide("right", result["marginRight"]);
  const bottom = marginSide("bottom", result["marginBottom"]);
  const left = marginSide("left", result["marginLeft"]);
  if (!Object.is(top, marginBase.top) || !Object.is(right, marginBase.right) ||
      !Object.is(bottom, marginBase.bottom) || !Object.is(left, marginBase.left)) {
    result["margin"] = { top, right, bottom, left };
  }

  const shorthand = winnersForProps.get("padding");
  const padding = result["padding"] as Readonly<Record<string, unknown>>;
  let paddingEdges: Record<string, unknown> | undefined;
  for (const { edge, field, property } of PADDING_SIDES) {
    const side = winnersForProps.get(property);
    const longhandWins = side !== undefined && (shorthand === undefined || beats(side, shorthand, layerOrder ?? []));
    const value = longhandWins ? result[field] : padding[edge];
    if (!longhandWins) {
      if (inheritanceOverrides?.has("padding")) inheritanceOverrides.add(field);
      else inheritanceOverrides?.delete(field);
      fontRelative?.delete(field);
      const relativePadding = fontRelative?.get("padding");
      if (relativePadding !== undefined) {
        const values = relativePadding.specified as Readonly<Record<string, unknown>>;
        fontRelative!.set(field, { ...relativePadding, specified: values[edge] });
      }
    }
    result[field] = value;
    if (!Object.is(value, padding[edge])) (paddingEdges ??= { ...padding })[edge] = value;
  }
  fontRelative?.delete("padding");
  if (paddingEdges !== undefined) result["padding"] = paddingEdges;
  result["whiteSpace"] = serializeWhiteSpace(
    result["whiteSpaceCollapse"] as string,
    result["textWrapMode"] as string,
    result["whiteSpaceTrim"] as string,
  );
  result["textWrap"] = serializeTextWrap(result["textWrapMode"] as string, result["textWrapStyle"] as string);

  // `::first-letter` / `::first-line` `font-size` rides on the element style
  // as data layout can read. Neither is a generated field, so each is omitted
  // when no such rule matches — the data-table key set stays exact. `em`/`%`
  // resolve against THIS element's font-size (the pseudo's parent).
  if (matchedPseudo !== undefined) {
    const lookup = matchedPseudo;
    const generatedRootStyle = documentElement ? result as unknown as ComputedStyle : rootStyle;
    if (domNode?.tag === "input" || domNode?.tag === "textarea") {
      const placeholder = lookup("placeholder");
      if (placeholder.size > 0) {
        const resolved = cascadeWithIndex(dom, index, node, viewport, layerOrder, undefined, undefined, options,
          { parent: result as unknown as ComputedStyle, winners: placeholder, pseudo: true, rootFontSize: remBasis, rootStyle: generatedRootStyle });
        const base = result["color"] as Color;
        result["placeholderStyle"] = placeholder.has("color") ? resolved :
          { ...resolved, color: { ...base, a: base.a * 0.54 } };
      }
    }
    if (lookup("first-letter").size || lookup("first-line").size) {
      const letterPx = pseudoFontSizeOf(
        lookup, fontSizePx, remBasis, viewport, custom, "first-letter",
      );
      const linePx = pseudoFontSizeOf(
        lookup, fontSizePx, remBasis, viewport, custom, "first-line",
      );
      if (letterPx !== undefined) result["firstLetterFontSize"] = letterPx;
      if (linePx !== undefined) result["firstLineFontSize"] = linePx;
      const foreground = result["color"] as Color;
      const lineColor = pseudoColorOf(lookup, custom, "first-line", foreground, scheme);
      const letterColor = pseudoColorOf(lookup, custom, "first-letter", lineColor ?? foreground, scheme);
      if (letterColor !== undefined) result["firstLetterColor"] = letterColor;
      if (lineColor !== undefined) result["firstLineColor"] = lineColor;
      const letterFloat = pseudoFloatOf(lookup, custom);
      if (letterFloat !== undefined) result["firstLetterFloat"] = letterFloat;
      const letterWeight = pseudoFontWeightOf(lookup, custom, "first-letter");
      const lineWeight = pseudoFontWeightOf(lookup, custom, "first-line");
      if (letterWeight !== undefined) result["firstLetterFontWeight"] = letterWeight;
      if (lineWeight !== undefined) result["firstLineFontWeight"] = lineWeight;
      const letterStyle = pseudoFontStyleOf(lookup, custom, "first-letter");
      const lineStyle = pseudoFontStyleOf(lookup, custom, "first-line");
      if (letterStyle !== undefined) result["firstLetterFontStyle"] = letterStyle;
      if (lineStyle !== undefined) result["firstLineFontStyle"] = lineStyle;
      for (const [pseudo, prefix] of [["first-letter", "firstLetter"], ["first-line", "firstLine"]] as const) {
        for (const [property, field, initial] of [
          ["font-variant-caps", "FontVariantCaps", "normal"], ["font-synthesis-small-caps", "FontSynthesisSmallCaps", "auto"],
        ] as const) {
          const raw = lookup(pseudo).get(property)?.value;
          const value = raw === undefined ? undefined : substituteVarInValue(raw, custom)?.trim().toLowerCase();
          if (value === undefined || /^(inherit|unset|revert|revert-layer)$/.test(value)) continue;
          const specified = value === "initial" ? initial : value;
          if (parseSpecified(property, specified).ok) result[`${prefix}${field}`] = specified;
        }
      }
      const letterTransform = pseudoTextTransformOf(lookup, custom, "first-letter");
      const lineTransform = pseudoTextTransformOf(lookup, custom, "first-line");
      if (letterTransform !== undefined) result["firstLetterTextTransform"] = letterTransform;
      if (lineTransform !== undefined) result["firstLineTextTransform"] = lineTransform;
      const letterWord = pseudoWordSpacingOf(
        lookup, letterPx ?? fontSizePx, remBasis, viewport, custom, "first-letter",
      );
      const lineWord = pseudoWordSpacingOf(
        lookup, linePx ?? fontSizePx, remBasis, viewport, custom, "first-line",
      );
      if (letterWord !== undefined) result["firstLetterWordSpacing"] = letterWord;
      if (lineWord !== undefined) result["firstLineWordSpacing"] = lineWord;
      const letterLeading = pseudoLineHeightOf(
        lookup, letterPx ?? fontSizePx, remBasis, viewport, custom, "first-letter",
      );
      const lineLeading = pseudoLineHeightOf(
        lookup, linePx ?? fontSizePx, remBasis, viewport, custom, "first-line",
      );
      if (letterLeading !== undefined) result["firstLetterLineHeight"] = letterLeading;
      if (lineLeading !== undefined) result["firstLineLineHeight"] = lineLeading;
      const letterAlign = pseudoVerticalAlignOf(
        lookup, letterPx ?? fontSizePx, remBasis, viewport, custom,
      );
      if (letterAlign !== undefined) result["firstLetterVerticalAlign"] = letterAlign;
      const letterDeco = pseudoDecorationOf(dom, index, node, custom, layerOrder, "first-letter", letterColor ?? lineColor ?? foreground, scheme);
      const lineDeco = pseudoDecorationOf(dom, index, node, custom, layerOrder, "first-line", lineColor ?? foreground, scheme);
      if (letterDeco !== undefined) result["firstLetterTextDecoration"] = letterDeco;
      if (lineDeco !== undefined) result["firstLineTextDecoration"] = lineDeco;
      // `em` in letter-spacing uses the pseudo's own font-size when that rule
      // sets one, otherwise the element's font-size.
      const letterTrack = pseudoLetterSpacingOf(
        lookup, letterPx ?? fontSizePx, remBasis, viewport, custom, "first-letter",
      );
      const lineTrack = pseudoLetterSpacingOf(
        lookup, linePx ?? fontSizePx, remBasis, viewport, custom, "first-line",
      );
      if (letterTrack !== undefined) result["firstLetterLetterSpacing"] = letterTrack;
      if (lineTrack !== undefined) result["firstLineLetterSpacing"] = lineTrack;
      const letterMargin = pseudoBoxEdgesOf(
        dom, index, node, letterPx ?? fontSizePx, remBasis, viewport, custom, layerOrder, "margin",
      );
      const letterPadding = pseudoBoxEdgesOf(
        dom, index, node, letterPx ?? fontSizePx, remBasis, viewport, custom, layerOrder, "padding",
      );
      if (letterMargin !== undefined) result["firstLetterMargin"] = letterMargin;
      if (letterPadding !== undefined) result["firstLetterPadding"] = letterPadding;
      const letterBorder = pseudoLetterBorderOf(
        dom, index, node, letterPx ?? fontSizePx, remBasis, viewport, custom, layerOrder,
        letterColor ?? lineColor ?? foreground, scheme,
      );
      if (letterBorder !== undefined) result["firstLetterBorder"] = letterBorder;
      const letterBackground = pseudoBackgroundColorOf(lookup, custom, "first-letter", letterColor ?? lineColor ?? foreground, scheme);
      const lineBackground = pseudoBackgroundColorOf(lookup, custom, "first-line", lineColor ?? foreground, scheme);
      if (letterBackground !== undefined) result["firstLetterBackgroundColor"] = letterBackground;
      if (lineBackground !== undefined) result["firstLineBackgroundColor"] = lineBackground;
      const letterImage = pseudoLetterImageOf(dom, index, node, custom, layerOrder, "first-letter", options?.documentBaseUrl);
      const lineImage = pseudoLetterImageOf(dom, index, node, custom, layerOrder, "first-line", options?.documentBaseUrl);
      if (letterImage !== undefined) result["firstLetterBackgroundImage"] = letterImage;
      if (lineImage !== undefined) result["firstLineBackgroundImage"] = lineImage;
    }
    const markerWinners = lookup("marker");
    if (markerWinners.size > 0) {
      const marker = cascadeWithIndex(dom, index, node, viewport, layerOrder, undefined, undefined, options,
        { parent: result as unknown as ComputedStyle, winners: markerWinners, pseudo: true, rootFontSize: remBasis, rootStyle: generatedRootStyle });
      if (usesSiblingGeometry(marker)) result[TREE_COUNTING_STYLE] = true;
      result["markerStyle"] = {
        ...marker, ...markerPlacementStyle(result["listStylePosition"]),
        fontVariantNumeric: markerWinners.has("font-variant-numeric") ? marker["fontVariantNumeric"] : DEFAULT_MARKER_TEXT_STYLE.fontVariantNumeric,
        unicodeBidi: markerWinners.has("unicode-bidi") ? marker["unicodeBidi"] : DEFAULT_MARKER_TEXT_STYLE.unicodeBidi,
      };
    }
    for (const name of ["before", "after"] as const) {
      const winners = lookup(name);
      if (winners.size === 0) continue;
      const raw = winners.get("content")?.value;
      const parent = result as unknown as ComputedStyle;
      const pseudo = cascadeWithIndex(dom, index, node, viewport, layerOrder, undefined, undefined, options,
        { parent, winners, pseudo: true, rootFontSize: remBasis, rootStyle: generatedRootStyle });
      if (usesSiblingGeometry(pseudo)) result[TREE_COUNTING_STYLE] = true;
      const pseudoCustom = (pseudo as unknown as Record<symbol, unknown>)[CUSTOM_PROPS] as CustomPropertyMap;
      const content = raw === undefined ? undefined : pseudoContentOf(substituteVarInValue(raw, pseudoCustom));
      if (content === undefined || pseudo.display === "none" || (winners.size === 1 && pseudo.display === "inline")) {
        result[`${name}Style`] = pseudo;
      } else {
        result[`${name}Box`] = pseudo;
      }
      if (content === undefined || pseudo.display === "none") continue;
      result[`${name}Content`] = content;
      if (content !== "") result[`${name}TextStyle`] = cascadeWithIndex(
        dom, index, node, viewport, layerOrder, undefined, undefined, options,
        { parent: pseudo, winners: new Map(), rootFontSize: remBasis, rootStyle: generatedRootStyle },
      );
    }
  }

  if (inheritanceOverrides !== undefined && inheritanceOverrides.size > 0) result[INHERITANCE_OVERRIDES] = inheritanceOverrides;
  if (result["animationName"] !== "none" && index.keyframes !== undefined && result["display"] !== "none") {
    const bindings = bindKeyframes(result["animationName"], index, layerOrder ?? []);
    if (bindings.length > 0) result[KEYFRAME_ANIMATIONS] = bindings;
  }
  let timelineScopes: Map<TimelineNameProperty, NodeId> | undefined;
  for (const property of TIMELINE_NAME_PROPERTIES) {
    const candidate = winnersForProps.get(property);
    if (candidate === undefined) continue;
    const scope = candidate.value === "inherit" ? timelineTreeScope(parentStyle, property) : candidate.treeScope;
    if (scope !== undefined) (timelineScopes ??= new Map()).set(property, scope);
    else if (domNode !== undefined) (timelineScopes ??= new Map()).set(property, domTreeRootOf(dom, node));
  }
  if (timelineScopes !== undefined) result[TIMELINE_TREE_SCOPES] = timelineScopes;
  if (fontRelative !== undefined || fontSize.scale !== 1) result[FONT_RELATIVE_VALUES] = {
    declarations: fontRelative ?? new Map(), parentFont: parentFontSizePx, elementFont: fontSizePx, rootFont: remBasis,
    parentMetrics, elementMetrics, fontSizeScale: fontSize.scale, logicalMinimum,
    viewport: { width: viewport.width, height: viewport.height },
  } satisfies FontRelativeValues;
  applyEffectiveZoom(result, computedZoom(result["zoom"], effectiveZoom(parentStyle)));
  const frozen = matchedPseudo === undefined ? freezeStyle(result, slots) : deepFreeze(result as unknown as ComputedStyle);
  if (registrations !== undefined && registrations.size > 0) customRegistrationSets.set(frozen, registrations);
  if (resampled === undefined && needsRecipe) {
    customCascadeRecipes.set(frozen, (parent, samples, rootFontSize) => cascadeWithIndex(dom, index, node, viewport, layerOrder,
      undefined, undefined, options, generated, { parent: parent ?? parentStyle, winners, samples, rootFontSize, rootStyle }));
  }
  if (pool && signature) registerTemplate(pool, signature, frozen, winners, containers, !!options?.styleEpoch,
    !parentCustom?.size && !forcedWritingMode && !fontRelative && fontSize.scale === 1);
  if (reuse && reuse.program.count < 96 && !needsRecipe && !parentMetrics && !elementMetrics &&
      !usesSiblingGeometry(frozen) && !childStyleSources.has(frozen)) {
    reuse.branch.set(reuse.key, frozen);
    reuse.program.branches.set(frozen, new Map());
    reuse.program.count++;
  }
  if (resampled === undefined && (isText || plainElement)) inheritedPlainStyles.set(parentStyle, frozen);
  if (cache !== undefined) cache.set(node, frozen);
  return frozen;
}

function hasAuthorWidgetDecoration(winners: ReadonlyMap<string, Candidate>, custom: CustomPropertyMap): boolean {
  for (const [property, winner] of winners) {
    if (winner.origin === "ua" || winner.origin === "user" || winner.origin === "hint") continue;
    const border = property === "border" ||
      (property.startsWith("border-") && property !== "border-collapse" && property !== "border-spacing");
    if (!border && !WIDGET_BACKGROUND_PROPERTIES.has(property)) continue;
    const value = substituteVarInValue(winner.value, custom)?.trim().toLowerCase();
    if (value !== "revert" && value !== "revert-layer") return true;
  }
  return false;
}

function nativeButtonState(dom: DomTree, button: DomNode): NativeButtonAppearance["state"] {
  if (controlDisabled(button, dom)) return "disabled";
  const { active, hover } = dom.uiState ?? {};
  if (active !== undefined && isSelfOrAncestorOf(dom, button.id, active)) return "pressed";
  if (hover !== undefined && isSelfOrAncestorOf(dom, button.id, hover)) return "hovered";
  return "normal";
}

function resourceValue(winner: Candidate, custom: CustomPropertyMap, documentBaseUrl: string | undefined): string | null {
  const value = substituteVarInValue(winner.value, custom);
  if (value === null || !/(?:url\(|image-set\(|\\)/i.test(value)) return value;
  const source = winner.sourceUrl;
  const base = source !== undefined && URL.canParse(source, documentBaseUrl)
    ? new URL(source, documentBaseUrl).href : documentBaseUrl;
  return resolveCssUrls(value, base !== undefined && /^(?:https?|file|data|blob):/i.test(base) ? base : undefined);
}

/**
 * Resolve any font-relative {@link SpecifiedLength} in a specified value to an
 * absolute {@link Px}, given the `em` basis (a font size in px) and the `rem`
 * basis (the root font size). Handles a bare length, an `Edges` quad of lengths
 * (e.g. `margin`/`padding`), and passes through every other shape (keywords,
 * colors, numbers, already-resolved `Px`) untouched. Absolute lengths were
 * already resolved to `Px` at parse time, so they arrive as plain numbers.
 */
function fontRelativeValue(name: string, specified: unknown, text: string): FontRelativeValue | undefined {
  const fontSize = name === "font-size";
  const typedLength = typeof specified === "object" && specified !== null;
  if (!typedLength && !GRID_TRACK_PROPERTIES.has(name) && !fontSize) return undefined;
  const em = /\d(?:em|ex|ch|ic)\b/i.test(text) ||
    ((fontSize || name === "line-height") && /\d%/.test(text)) ||
    (fontSize && (specified === "smaller" || specified === "larger"));
  const rem = /\drem\b/i.test(text);
  const lineRelative = usesLineRelativeLength(text);
  return em || rem || lineRelative ? { specified, em, rem, ch: /\dch\b/i.test(text), lineRelative } : undefined;
}

function usesLineRelativeLength(text: string): boolean {
  return /\dr?lh\b/i.test(text);
}

function lineLengthMetrics(
  dom: DomTree, node: DomNode | undefined, style: ComputedStyle,
  rootStyle: ComputedStyle | undefined, options: CascadeOptions | undefined,
): FontLengthMetrics {
  const height = (value: ComputedStyle | undefined, owner: DomNode | undefined): number => {
    const initialFamily = options?.initialFontFamily;
    const source = value ?? (initialFamily === undefined ? INITIAL_STYLE :
      { ...INITIAL_STYLE, fontFamily: initialFamily, [STANDARD_FONT_FAMILY]: true as const });
    return lineHeightInPixels(source["lineHeight"], source.fontSize) ??
      options?.normalLineHeight?.(source, contentLanguageOf(dom, owner)) ?? source.fontSize * 1.2;
  };
  const lineHeight = height(style, node);
  const rootLineHeight = style === rootStyle ? lineHeight : height(rootStyle, documentElementNode(dom));
  return { lineHeight, rootLineHeight };
}

function computedFontSize(value: string | null, inherited: number, root: number, viewport: Viewport, fontMetrics?: FontLengthMetrics): number {
  if (value === null) return inherited;
  if (value.trim().toLowerCase() === "initial") return ROOT_FONT_SIZE;
  const specified = parseSpecified("font-size", value);
  if (!specified.ok) return inherited;
  const computed = resolveFontSizeLength(specified.value, inherited, root, viewport, fontMetrics);
  return typeof computed === "number" ? computed : inherited;
}

const proportionalFontSizes = [9, 10, 13, 16, 18, 24, 32, 48] as const;
const fixedFontSizes = [9, 10, 12, 13, 16, 20, 26, 39] as const;
const fixedQuirksFontSizes = [9, 9, 10, 13, 16, 20, 26, 40] as const;
const relativeFontSizes = [0.6, 0.75, 0.89, 1, 1.2, 1.5, 2, 3] as const;
const relativeFontSizeUnits = new Set<SpecifiedLength["unit"]>(["%", "em", "ex", "ch", "ic"]);

function monospaceFontFamily(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "monospace";
}

function parseFontDeclaration(name: "font-size" | "font-family", value: string | null): Specified | undefined {
  return value === null || CSS_WIDE_VALUES.has(value.trim().toLowerCase()) ? undefined : parseSpecified(name, value);
}

function sizeKeyword(value: unknown): FontSizeKeyword | undefined {
  return typeof value === "string" ? FONT_SIZE_KEYWORDS.find(keyword => keyword === value) : undefined;
}

function keywordFontSize(keyword: FontSizeKeyword, medium: number, quirks: boolean): Px {
  const index = FONT_SIZE_KEYWORDS.indexOf(keyword);
  return px(medium === 16 ? proportionalFontSizes[index]! : medium === 13
    ? (quirks ? fixedQuirksFontSizes : fixedFontSizes)[index]! : medium * relativeFontSizes[index]!);
}

function usedFontSize(specified: number, minimum: number): number {
  return specified <= 0 ? 0 : Math.max(specified, minimum);
}

function fontSizing(
  parsed: Specified | undefined, initial: boolean, family: unknown, parent: ComputedStyle,
  parentState: FontSizeState | undefined, parentSize: number, rootSize: number, fixedSize: number,
  viewport: Viewport, fontMetrics: FontLengthMetrics | undefined, quirks: boolean,
): FontSizeState {
  const value = parsed?.ok === true ? parsed.value : undefined;
  const inherits = value === undefined && !initial;
  if (inherits && parentState?.scale === 1 && family === parent["fontFamily"]) return parentState;
  const keyword = initial ? "medium" : inherits ? parentState?.keyword ?? (parent === INITIAL_STYLE ? "medium" : undefined) : sizeKeyword(value);
  const relative = inherits || value === "smaller" || value === "larger" ||
    isSpecifiedLength(value) && relativeFontSizeUnits.has(value.unit);
  const absolute = keyword === undefined && (parentState?.absolute === true || !relative);
  const fixed = monospaceFontFamily(family);
  const wasFixed = monospaceFontFamily(parent["fontFamily"]);
  const scale = absolute || fixed === wasFixed ? 1 : fixed ? fixedSize / ROOT_FONT_SIZE : ROOT_FONT_SIZE / fixedSize;
  if (keyword !== undefined) return { specified: keywordFontSize(keyword, fixed ? fixedSize : ROOT_FONT_SIZE, quirks), absolute, keyword, scale };
  const inherited = parentState?.specified ?? parentSize;
  const resolved = value === undefined ? inherited : resolveFontSizeLength(value, inherited, rootSize, viewport, fontMetrics);
  return { specified: (typeof resolved === "number" ? resolved : inherited) * scale, absolute, keyword, scale };
}

const registeredInitialValues = new WeakMap<ReadonlyMap<string, IndexedPropertyRegistration>, {
  readonly viewport: Viewport;
  readonly baseUrl: string | undefined;
  readonly definitions: RegisteredCustomProperties["definitions"];
}>();

function collectStylesheetCustomProperties(
  winners: ReadonlyMap<string, Candidate>, registrations: ReadonlyMap<string, IndexedPropertyRegistration>,
  parent: CustomPropertyMap, parentFont: number, rootFont: number, documentElement: boolean, viewport: Viewport, baseUrl?: string,
): CustomPropertyMap {
  const isFontRelative = (unit: SpecifiedLength["unit"]): boolean =>
    unit === "em" || unit === "ex" || unit === "ch" || unit === "ic" || (unit === "rem" && documentElement);
  const compute = (definition: IndexedPropertyRegistration, value: string, sourceUrl: string | undefined, fontSize: number | undefined) => {
    let needsFontSize = false;
    const computed = computeRegisteredValue(definition.definition, value, {
      baseUrl: sourceUrl ?? baseUrl,
      length(length, raw) {
        if (fontSize === undefined) {
          if (isSpecifiedLength(length)) needsFontSize ||= isFontRelative(length.unit);
          else evaluateCalc(length.ast, (amount, unit) => {
            needsFontSize ||= isFontRelative(unit);
            return amount;
          });
        }
        const font = fontSize ?? parentFont;
        const resolved = maybeResolve(length, font, documentElement ? font : rootFont, viewport);
        return typeof resolved === "number" ? `${resolved}px` : raw;
      },
    });
    return { value: computed, needsFontSize: needsFontSize && computed !== null };
  };
  let cached = registeredInitialValues.get(registrations);
  if (cached === undefined || cached.baseUrl !== baseUrl || cached.viewport.width !== viewport.width ||
      cached.viewport.height !== viewport.height || cached.viewport.vertical !== viewport.vertical) {
    const definitions = new Map<string, { inherits: boolean; universal: boolean; initialValue: string | null }>();
    for (const [name, registration] of registrations) {
      const initial = registration.definition.initialValue;
      definitions.set(name, {
        inherits: registration.definition.inherits,
        universal: registration.definition.components === null,
        initialValue: initial === undefined ? null : compute(registration, initial, registration.sourceUrl, undefined).value,
      });
    }
    cached = { viewport, baseUrl, definitions };
    registeredInitialValues.set(registrations, cached);
  }
  return collectRegisteredCustomProperties(winners, parent, {
    definitions: cached.definitions,
    compute(name, value, fontSize, sourceUrl) {
      return compute(registrations.get(name)!, value, sourceUrl, fontSize);
    },
    resolveFontSize: (value) => computedFontSize(value, parentFont, rootFont, viewport),
  });
}

function computeLengthValue(
  property: CssPropertyDef,
  specified: unknown,
  parent: ComputedStyle | undefined,
  em: number,
  context: ComputeCtx & FontLengthMetrics,
  viewport: Viewport,
): unknown {
  const { name } = property;
  const rem = context.rootFontSize;
  const resolved = name === "font-size" ? resolveFontSizeLength(specified, em, rem, viewport, context)
    : name === "line-height" ? resolveLineHeightValue(specified, em, rem, viewport, context)
    : resolveLengths(specified, em, rem, viewport, context);
  const computed = property.computeValue(resolved, parent ?? INITIAL_STYLE, context);
  if (typeof computed !== "string") return computed;
  if (GRID_TRACK_PROPERTIES.has(name)) return resolveTrackLengths(computed, em, rem, viewport, context);
  if (name === "animation-timeline") {
    return splitCssAtTopLevel(computed, ",").map(value => {
      const timeline = value.trim();
      return timeline.startsWith("view(") ? resolveFontRelativeLengthsInText(timeline, em, rem, viewport, context) : timeline;
    }).join(", ");
  }
  if (name === "animation-range-start" || name === "animation-range-end" || name === "view-timeline-inset") {
    const lengths = splitCssAtTopLevel(computed, ",").map(part => splitCssAtTopLevel(part.trim(), /\s/).filter(Boolean).map(token => {
      const parsed = parseLength(token);
      if (parsed.ok) {
        const resolved = maybeResolve(parsed.value, em, rem, viewport, context);
        if (typeof resolved === "number") return `${resolved}px`;
        if (isSpecifiedCalc(resolved)) return serializeCssCalc(resolved.ast);
      }
      return resolveFontRelativeLengthsInText(token, em, rem, viewport, context);
    }).join(" ")).join(", ");
    if (name === "view-timeline-inset") return lengths;
    const range = parseAnimationRangeList(lengths, name === "animation-range-end", true);
    return range.ok ? range.value : lengths;
  }
  return computed;
}

function resolveFontRelativeLengthsInText(value: string, emBasis: number, remBasis: number, viewport: Viewport,
  fontMetrics?: FontLengthMetrics): string {
  return value.replace(
    /([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?)(rem|em|ch|lh|rlh)\b/gi,
    (match: string, n: string, unit: string) => {
      const length = { kind: "specified-length", value: Number(n), unit: unit.toLowerCase() as SpecifiedLength["unit"] } as const;
      const resolved = resolveOne(length, emBasis, remBasis, viewport, fontMetrics);
      return typeof resolved === "number" ? `${resolved}px` : match;
    },
  );
}

function resolveTrackLengths(value: string, emBasis: number, remBasis: number, viewport: Viewport, fontMetrics?: FontLengthMetrics): string {
  const lengths = resolveFontRelativeLengthsInText(value, emBasis, remBasis, viewport, fontMetrics);
  if (!/calc\(/i.test(lengths)) return lengths;
  const resolveTrack = (part: string): string => {
    if (/^calc\(/i.test(part)) {
      const parsed = parseLength(part);
      const resolved = parsed.ok ? maybeResolve(parsed.value, emBasis, remBasis, viewport, fontMetrics) : null;
      return typeof resolved === "number" ? `${Math.max(0, resolved)}px` : part;
    }
    const trackFunction = /^(minmax|fit-content|repeat)\((.*)\)$/is.exec(part);
    if (trackFunction === null) return part;
    const args = splitCssAtTopLevel(trackFunction[2]!, ",").map((arg) =>
      splitCssAtTopLevel(arg.trim(), /\s/u).map(resolveTrack).join(" "),
    );
    return `${trackFunction[1]}(${args.join(", ")})`;
  };
  return splitCssAtTopLevel(lengths, /\s/u).map(resolveTrack).join(" ");
}

function resolveColorText(value: string, foreground: Color, scheme: "light" | "dark"): Color | undefined {
  const parsed = parseCssColor(value);
  if (!parsed.ok) return undefined;
  const color = selectCssColor(parsed.value, scheme);
  return color === "currentcolor" ? foreground : color;
}

function resolveLengths(value: unknown, emBasis: number, remBasis: number, viewport: Viewport, fontMetrics?: FontLengthMetrics): unknown {
  if (typeof value === "object" && value !== null && "box" in value && "offset" in value) {
    const offset = maybeResolve(value.offset, emBasis, remBasis, viewport, fontMetrics);
    return { box: value.box, offset: px(typeof offset === "number" ? offset : 0) };
  }
  if (typeof value === "object" && value !== null && "horizontal" in value && "vertical" in value) {
    return {
      horizontal: maybeResolve(value.horizontal, emBasis, remBasis, viewport, fontMetrics),
      vertical: maybeResolve(value.vertical, emBasis, remBasis, viewport, fontMetrics),
    };
  }
  if (
    typeof value === "object" &&
    value !== null &&
    "top" in value &&
    "right" in value &&
    "bottom" in value &&
    "left" in value
  ) {
    const e = value as Record<"top" | "right" | "bottom" | "left", unknown>;
    return {
      top: maybeResolve(e.top, emBasis, remBasis, viewport, fontMetrics),
      right: maybeResolve(e.right, emBasis, remBasis, viewport, fontMetrics),
      bottom: maybeResolve(e.bottom, emBasis, remBasis, viewport, fontMetrics),
      left: maybeResolve(e.left, emBasis, remBasis, viewport, fontMetrics),
    };
  }
  return maybeResolve(value, emBasis, remBasis, viewport, fontMetrics);
}

/**
 * The winning `font-size` of `::first-letter` or `::first-line` rules that
 * match `node`, in px. Absent when no such declaration wins. Color and the
 * other pseudo longhands are not applied here — layout only consumes the size.
 */
/** Quoted `content` of `::before` / `::after`. `none` and `normal` generate no box. */
function pseudoContentOf(raw: string | null): string | undefined {
  if (raw === null) return undefined;
  const source = raw.trim();
  const first = readCssString(source, 0);
  if (first === null) return undefined;
  let text = first.text;
  let cursor = first.end;
  while (cursor < source.length) {
    while (/^[\t\n\r\f ]$/.test(source[cursor] ?? "")) cursor += 1;
    const token = readCssString(source, cursor);
    if (token === null) break;
    text += token.text;
    cursor = token.end;
  }
  return text;
}

function pseudoFontSizeOf(
  lookup: PseudoWinnerLookup,
  elementFontSizePx: number,
  remBasis: number,
  viewport: Viewport,
  custom: CustomPropertyMap,
  pseudo: IndexedPseudoElement,
): number | undefined {
  const raw = lookup(pseudo).get("font-size")?.value;
  if (raw === undefined) return undefined;
  const fsValue = substituteVarInValue(raw, custom);
  if (fsValue === null) return undefined;
  const fsSpec = parseSpecified("font-size", fsValue);
  if (!fsSpec.ok) return undefined;
  const resolved = resolveFontSizeLength(fsSpec.value, elementFontSizePx, remBasis, viewport);
  return typeof resolved === "number" && Number.isFinite(resolved) && resolved > 0 ? resolved : undefined;
}

/**
 * The winning `color` of a `::first-letter` or `::first-line` rule, as a
 * concrete sRGB color. Absent when the pseudo sets no color (the element's
 * own color is used). `inherit` is the same outcome, so it stores nothing.
 */
function pseudoColorOf(
  lookup: PseudoWinnerLookup,
  custom: CustomPropertyMap,
  pseudo: IndexedPseudoElement,
  foreground: Color,
  scheme: "light" | "dark",
): Color | undefined {
  const raw = lookup(pseudo).get("color")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const keyword = value.trim().toLowerCase();
  if (keyword === "inherit" || keyword === "unset" || keyword === "revert") return undefined;
  return resolveColorText(keyword === "initial" ? "black" : value, foreground, scheme);
}

/**
 * The winning `font-weight` of a `::first-letter` or `::first-line` rule, as a
 * number (100–900). `bold` is 700 and `normal` is 400. `inherit` stores
 * nothing, so the element's own weight is used.
 */
function pseudoFontWeightOf(
  lookup: PseudoWinnerLookup,
  custom: CustomPropertyMap,
  pseudo: IndexedPseudoElement,
): number | undefined {
  const raw = lookup(pseudo).get("font-weight")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const keyword = value.trim().toLowerCase();
  if (keyword === "inherit" || keyword === "unset" || keyword === "revert") return undefined;
  if (keyword === "bold" || keyword === "bolder") return 700;
  if (keyword === "normal" || keyword === "lighter" || keyword === "initial") return 400;
  const specified = parseSpecified("font-weight", value);
  if (!specified.ok || typeof specified.value !== "number" || !Number.isFinite(specified.value)) {
    return undefined;
  }
  return specified.value;
}

/**
 * The winning `font-style` of a `::first-letter` or `::first-line` rule.
 * `italic` and `oblique` are stored as those keywords. `normal` is stored too,
 * so it can override the other pseudo. `inherit` stores nothing.
 */
function pseudoFontStyleOf(
  lookup: PseudoWinnerLookup,
  custom: CustomPropertyMap,
  pseudo: IndexedPseudoElement,
): "normal" | "italic" | "oblique" | undefined {
  const raw = lookup(pseudo).get("font-style")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const keyword = value.trim().toLowerCase();
  if (keyword === "inherit" || keyword === "unset" || keyword === "revert") return undefined;
  if (keyword === "normal" || keyword === "initial") return "normal";
  if (keyword === "italic" || keyword === "oblique") return keyword;
  const specified = parseSpecified("font-style", value);
  if (!specified.ok) return undefined;
  if (specified.value === "normal" || specified.value === "italic" || specified.value === "oblique") {
    return specified.value;
  }
  return undefined;
}

/**
 * The winning `letter-spacing` of a pseudo, in px. `normal` is 0, which
 * overrides an inherited spacing. `em` resolves against `emBasis` (the
 * pseudo's font-size, or the element's when the pseudo does not set one).
 */
function pseudoLetterSpacingOf(
  lookup: PseudoWinnerLookup,
  emBasis: number,
  remBasis: number,
  viewport: Viewport,
  custom: CustomPropertyMap,
  pseudo: IndexedPseudoElement,
): number | undefined {
  const raw = lookup(pseudo).get("letter-spacing")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const keyword = value.trim().toLowerCase();
  if (keyword === "inherit" || keyword === "unset" || keyword === "revert") return undefined;
  if (keyword === "normal" || keyword === "initial") return 0;
  const specified = parseSpecified("letter-spacing", value);
  if (!specified.ok) return undefined;
  const resolved = resolveLengths(specified.value, emBasis, remBasis, viewport);
  return typeof resolved === "number" && Number.isFinite(resolved) ? resolved : undefined;
}

/** Same resolution as `letter-spacing`, for `word-spacing`. */
function pseudoWordSpacingOf(
  lookup: PseudoWinnerLookup,
  emBasis: number,
  remBasis: number,
  viewport: Viewport,
  custom: CustomPropertyMap,
  pseudo: IndexedPseudoElement,
): number | undefined {
  const raw = lookup(pseudo).get("word-spacing")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const keyword = value.trim().toLowerCase();
  if (keyword === "inherit" || keyword === "unset" || keyword === "revert") return undefined;
  if (keyword === "normal" || keyword === "initial") return 0;
  const specified = parseSpecified("word-spacing", value);
  if (!specified.ok) return undefined;
  const resolved = resolveLengths(specified.value, emBasis, remBasis, viewport);
  return typeof resolved === "number" && Number.isFinite(resolved) ? resolved : undefined;
}

type TextTransformKeyword = "uppercase" | "lowercase" | "capitalize";

function pseudoTextTransformOf(
  lookup: PseudoWinnerLookup,
  custom: CustomPropertyMap,
  pseudo: IndexedPseudoElement,
): TextTransformKeyword | undefined {
  const raw = lookup(pseudo).get("text-transform")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const keyword = value.trim().toLowerCase();
  if (keyword === "inherit" || keyword === "unset" || keyword === "revert" || keyword === "none" || keyword === "initial") {
    return undefined;
  }
  if (keyword === "uppercase" || keyword === "lowercase" || keyword === "capitalize") return keyword;
  return undefined;
}

/** Used line-box height in px. A unitless number multiplies the pseudo's font-size. */
function pseudoLineHeightOf(
  lookup: PseudoWinnerLookup,
  emBasis: number,
  remBasis: number,
  viewport: Viewport,
  custom: CustomPropertyMap,
  pseudo: IndexedPseudoElement,
): number | undefined {
  const raw = lookup(pseudo).get("line-height")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const specified = parseSpecified("line-height", value);
  if (!specified.ok) return undefined;
  const resolved = resolveLineHeightValue(specified.value, emBasis, remBasis, viewport);
  return typeof resolved === "number" ? resolved : lineHeightInPixels(resolved, emBasis);
}

function pseudoVerticalAlignOf(
  lookup: PseudoWinnerLookup,
  emBasis: number,
  remBasis: number,
  viewport: Viewport,
  custom: CustomPropertyMap,
): string | undefined {
  const raw = lookup("first-letter").get("vertical-align")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const keyword = value.trim().toLowerCase();
  if (keyword === "inherit" || keyword === "unset" || keyword === "revert" || keyword === "baseline" || keyword === "initial") {
    return undefined;
  }
  if (
    keyword === "sub" || keyword === "super" || keyword === "middle" ||
    keyword === "top" || keyword === "bottom" || keyword === "text-top" || keyword === "text-bottom"
  ) {
    return keyword;
  }
  const specified = parseSpecified("letter-spacing", value);
  if (!specified.ok) return undefined;
  const resolved = resolveLengths(specified.value, emBasis, remBasis, viewport);
  return typeof resolved === "number" && Number.isFinite(resolved) ? `${resolved}px` : undefined;
}

function pseudoDecorationOf(
  dom: DomTree,
  index: RuleIndex,
  node: NodeId,
  custom: CustomPropertyMap,
  layerOrder: readonly (readonly string[])[] | undefined,
  pseudo: IndexedPseudoElement,
  foreground: Color,
  scheme: "light" | "dark",
): { line: "underline" | "overline" | "line-through"; color?: Color } | undefined {
  const rules = matchPseudoRules(index, dom, node, pseudo);
  if (rules.length === 0) return undefined;
  let line: "underline" | "overline" | "line-through" | undefined;
  let color: Color | undefined;
  let seq = 0;
  let lineWinner: Candidate | undefined;
  let colorWinner: Candidate | undefined;
  for (const indexed of rules) {
    for (const decl of ruleDeclarations(indexed)) {
      const property = decl.property;
      const rawLine = property === "text-decoration-line" || property === "text-decoration";
      const rawColor = property === "text-decoration-color" || property === "text-decoration";
      if (!rawLine && !rawColor) continue;
      const candidate: Candidate = {
        value: decl.value,
        important: decl.important,
        origin: indexed.origin,
        sourceUrl: indexed.sourceUrl,
        layer: indexed.layer,
        specificity: indexed.rule.specificity,
        seq: seq++,
      };
      if (rawLine && (lineWinner === undefined || beats(candidate, lineWinner, layerOrder ?? []))) lineWinner = candidate;
      if (rawColor && (colorWinner === undefined || beats(candidate, colorWinner, layerOrder ?? []))) {
        colorWinner = candidate;
      }
    }
  }
  if (lineWinner !== undefined) {
    const value = (substituteVarInValue(lineWinner.value, custom) ?? "").toLowerCase();
    if (value.includes("line-through")) line = "line-through";
    else if (value.includes("overline")) line = "overline";
    else if (value.includes("underline")) line = "underline";
  }
  if (colorWinner !== undefined) {
    const value = substituteVarInValue(colorWinner.value, custom);
    if (value !== null) {
      color = resolveColorText(value, foreground, scheme);
    }
  }
  if (line === undefined) return undefined;
  return color === undefined ? { line } : { line, color };
}

/**
 * The winning `margin` or `padding` of `::first-letter`, in px per edge. A
 * later longhand overrides that edge of an earlier shorthand. `em` uses the
 * pseudo's font-size when that rule sets one. Absent when the pseudo sets none.
 */
function pseudoBoxEdgesOf(
  dom: DomTree,
  index: RuleIndex,
  node: NodeId,
  emBasis: number,
  remBasis: number,
  viewport: Viewport,
  custom: CustomPropertyMap,
  layerOrder: readonly (readonly string[])[] | undefined,
  kind: "margin" | "padding",
): { top: number; right: number; bottom: number; left: number } | undefined {
  const rules = matchPseudoRules(index, dom, node, "first-letter");
  if (rules.length === 0) return undefined;
  const edges = ["top", "right", "bottom", "left"] as const;
  const winners = new Map<(typeof edges)[number], Candidate & { property: string }>();
  let seq = 0;
  const considerEdge = (
    edge: (typeof edges)[number],
    property: string,
    indexed: IndexedRule,
    value: string,
    important: boolean,
  ): void => {
    const candidate = {
      value,
      important,
      origin: indexed.origin,
      sourceUrl: indexed.sourceUrl,
      layer: indexed.layer,
      specificity: indexed.rule.specificity,
      seq: seq++,
      property,
    };
    const current = winners.get(edge);
    if (current === undefined || beats(candidate, current, layerOrder ?? [])) {
      winners.set(edge, candidate);
    }
  };
  for (const indexed of rules) {
    for (const decl of ruleDeclarations(indexed)) {
      if (decl.property === kind) {
        for (const edge of edges) considerEdge(edge, kind, indexed, decl.value, decl.important);
      } else if (decl.property.startsWith(`${kind}-`)) {
        const edge = decl.property.slice(kind.length + 1);
        if (edge === "top" || edge === "right" || edge === "bottom" || edge === "left") {
          considerEdge(edge, decl.property, indexed, decl.value, decl.important);
        }
      }
    }
  }
  if (winners.size === 0) return undefined;
  const resolved = { top: 0, right: 0, bottom: 0, left: 0 };
  for (const edge of edges) {
    const winner = winners.get(edge);
    if (winner === undefined) continue;
    const value = substituteVarInValue(winner.value, custom);
    if (value === null) continue;
    if (winner.property === kind) {
      const specified = parseSpecified(kind, value);
      if (!specified.ok) continue;
      const quad = resolveLengths(specified.value, emBasis, remBasis, viewport);
      const picked = edgeOf(quad, edge);
      if (picked !== undefined) resolved[edge] = picked;
    } else {
      const specified = parseSpecified(winner.property, value);
      if (!specified.ok) continue;
      const one = resolveLengths(specified.value, emBasis, remBasis, viewport);
      if (typeof one === "number" && Number.isFinite(one)) resolved[edge] = one;
    }
  }
  return resolved;
}

type LetterBorderSide = {
  width: number;
  style: "none" | "solid" | "dashed" | "dotted" | "double";
  color: Color;
};

/**
 * The winning `border` of `::first-letter`. Shorthand `border` expands to the
 * per-edge longhands; a later longhand overrides that edge. `em` on a width
 * uses the pseudo's font-size. A `none`/`hidden` style takes no space.
 * Absent when the pseudo sets no border. Missing color falls back to the
 * element's color.
 */
function pseudoLetterBorderOf(
  dom: DomTree,
  index: RuleIndex,
  node: NodeId,
  emBasis: number,
  remBasis: number,
  viewport: Viewport,
  custom: CustomPropertyMap,
  layerOrder: readonly (readonly string[])[] | undefined,
  fallbackColor: Color,
  scheme: "light" | "dark",
): { top: LetterBorderSide; right: LetterBorderSide; bottom: LetterBorderSide; left: LetterBorderSide } | undefined {
  const rules = matchPseudoRules(index, dom, node, "first-letter");
  if (rules.length === 0) return undefined;
  const winners = new Map<string, Candidate>();
  let seq = 0;
  let saw = false;
  for (const indexed of rules) {
    for (const decl of ruleDeclarations(indexed)) {
      const match = /^border-(top|right|bottom|left)-(width|style|color)$/.exec(decl.property);
      if (match === null) continue;
      saw = true;
      const key = `${match[1]}:${match[2]}`;
      const candidate: Candidate = {
        value: decl.value,
        important: decl.important,
        origin: indexed.origin,
        sourceUrl: indexed.sourceUrl,
        layer: indexed.layer,
        specificity: indexed.rule.specificity,
        seq: seq++,
      };
      const current = winners.get(key);
      if (current === undefined || beats(candidate, current, layerOrder ?? [])) {
        winners.set(key, candidate);
      }
    }
  }
  if (!saw) return undefined;
  const side = (edge: "top" | "right" | "bottom" | "left"): LetterBorderSide => {
    const widthRaw = winners.get(`${edge}:width`);
    const styleRaw = winners.get(`${edge}:style`);
    const colorRaw = winners.get(`${edge}:color`);
    const style = borderStyleOf(styleRaw === undefined ? "none" : resolvedText(styleRaw, custom));
    let width = widthRaw === undefined ? (style === "none" ? 0 : 3) : borderWidthOf(widthRaw, custom, emBasis, remBasis, viewport);
    if (style === "none" || !(width > 0)) width = 0;
    const color = colorRaw === undefined ? fallbackColor : (resolveColorText(resolvedText(colorRaw, custom), fallbackColor, scheme) ?? fallbackColor);
    return { width, style, color };
  };
  return { top: side("top"), right: side("right"), bottom: side("bottom"), left: side("left") };
}

function resolvedText(winner: Candidate, custom: CustomPropertyMap): string {
  return substituteVarInValue(winner.value, custom) ?? winner.value;
}

function borderStyleOf(value: string): LetterBorderSide["style"] {
  const keyword = value.trim().toLowerCase();
  if (keyword === "solid" || keyword === "dashed" || keyword === "dotted" || keyword === "double") return keyword;
  return "none";
}

function borderWidthOf(
  winner: Candidate,
  custom: CustomPropertyMap,
  emBasis: number,
  remBasis: number,
  viewport: Viewport,
): number {
  const value = resolvedText(winner, custom).trim().toLowerCase();
  if (value === "thin") return 1;
  if (value === "medium") return 3;
  if (value === "thick") return 5;
  const specified = parseSpecified("border-top-width", value);
  if (!specified.ok) return 0;
  const resolved = resolveLengths(specified.value, emBasis, remBasis, viewport);
  return typeof resolved === "number" && Number.isFinite(resolved) ? resolved : 0;
}

function edgeOf(value: unknown, edge: "top" | "right" | "bottom" | "left"): number | undefined {
  if (typeof value !== "object" || value === null || !(edge in value)) return undefined;
  const n = (value as Record<string, unknown>)[edge];
  return typeof n === "number" && Number.isFinite(n) ? n : undefined;
}

/**
 * The winning `background-color` of `::first-letter` or `::first-line`.
 * `background` shorthand expands, and a later `background-color` overrides it.
 * Transparent and the initial value store nothing. The element's own background
 * stays untouched.
 */
function pseudoBackgroundColorOf(
  lookup: PseudoWinnerLookup,
  custom: CustomPropertyMap,
  pseudo: IndexedPseudoElement,
  foreground: Color,
  scheme: "light" | "dark",
): Color | undefined {
  const raw = lookup(pseudo).get("background-color")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const keyword = value.trim().toLowerCase();
  if (
    keyword === "inherit" ||
    keyword === "unset" ||
    keyword === "revert" ||
    keyword === "initial" ||
    keyword === "transparent"
  ) {
    return undefined;
  }
  const color = resolveColorText(value, foreground, scheme);
  if (color === undefined || !(color.a > 0)) return undefined;
  return color;
}

/**
 * The winning background image of `::first-letter` or `::first-line`. The
 * shorthand expands to image, repeat, size, and position; a later
 * `background-image` overrides only the url. A value with no `url()` stores
 * nothing. The element's own image stays initial.
 */
function isPaintedBackgroundImage(image: string): boolean {
  const trimmed = image.trim();
  return (
    image.toLowerCase().includes("url(") ||
    /^linear-gradient\(/i.test(trimmed) ||
    /^radial-gradient\(/i.test(trimmed)
  );
}

function pseudoLetterImageOf(
  dom: DomTree,
  index: RuleIndex,
  node: NodeId,
  custom: CustomPropertyMap,
  layerOrder: readonly (readonly string[])[] | undefined,
  pseudo: IndexedPseudoElement,
  documentBaseUrl: string | undefined,
): { image: string; repeat: string; size: string; position: string } | undefined {
  const rules = matchPseudoRules(index, dom, node, pseudo);
  if (rules.length === 0) return undefined;
  const winners = new Map<string, Candidate>();
  let seq = 0;
  for (const indexed of rules) {
    for (const decl of ruleDeclarations(indexed)) {
      if (
        decl.property !== "background-image" &&
        decl.property !== "background-repeat" &&
        decl.property !== "background-size" &&
        decl.property !== "background-position"
      ) {
        continue;
      }
      const candidate: Candidate = {
        value: decl.value,
        important: decl.important,
        origin: indexed.origin,
        sourceUrl: indexed.sourceUrl,
        layer: indexed.layer,
        specificity: indexed.rule.specificity,
        seq: seq++,
      };
      const current = winners.get(decl.property);
      if (current === undefined || beats(candidate, current, layerOrder ?? [])) {
        winners.set(decl.property, candidate);
      }
    }
  }
  const imageWinner = winners.get("background-image");
  if (imageWinner === undefined) return undefined;
  const image = resourceValue(imageWinner, custom, documentBaseUrl);
  if (image === null || !isPaintedBackgroundImage(image)) {
    return undefined;
  }
  const textOf = (property: string, fallback: string): string => {
    const winner = winners.get(property);
    if (winner === undefined) return fallback;
    return substituteVarInValue(winner.value, custom) ?? fallback;
  };
  return {
    image,
    repeat: textOf("background-repeat", "repeat"),
    size: textOf("background-size", "auto"),
    position: textOf("background-position", "0% 0%"),
  };
}

/** `::first-letter { float: left | right }`. `none` stores nothing. */
function pseudoFloatOf(
  lookup: PseudoWinnerLookup,
  custom: CustomPropertyMap,
): "left" | "right" | undefined {
  const raw = lookup("first-letter").get("float")?.value;
  if (raw === undefined) return undefined;
  const value = substituteVarInValue(raw, custom);
  if (value === null) return undefined;
  const keyword = value.trim().toLowerCase();
  if (keyword === "left" || keyword === "right") return keyword;
  return undefined;
}

type PseudoWinnerLookup = (pseudo: IndexedPseudoElement) => ReadonlyMap<string, Candidate>;
const emptyWinners: ReadonlyMap<string, Candidate> = new Map();

function pseudoWinnersFor(
  dom: DomTree,
  index: RuleIndex,
  node: NodeId,
  layerOrder: readonly (readonly string[])[] | undefined,
): PseudoWinnerLookup {
  const byPseudo = new Map<IndexedPseudoElement, ReadonlyMap<string, Candidate>>();
  return (pseudo) => {
    if (!index.byPseudo.has(pseudo)) return emptyWinners;
    const hit = byPseudo.get(pseudo);
    if (hit !== undefined) return hit;
    const rules = matchPseudoRules(index, dom, node, pseudo);
    const best = rules.length === 0 ? emptyWinners : chooseDeclarationWinners(new Map(), layerOrder ?? [], accept => {
      emitRuleCandidates(rules, 0, accept);
    });
    byPseudo.set(pseudo, best);
    return best;
  };
}

/**
 * `font-size` is the one property whose `<percentage>` resolves at cascade
 * time — against the PARENT's font size (CSS Fonts 4 §4.1), which `resolveOne`
 * receives as its em basis. Everywhere else a `%` survives into used-value
 * resolution (against the containing block), so this wrapper is
 * font-size-only.
 */
function resolveFontSizeLength(value: unknown, emBasis: number, remBasis: number, viewport: Viewport, fontMetrics?: FontLengthMetrics): unknown {
  if (value === "smaller") return px(emBasis / 1.2);
  if (value === "larger") return px(emBasis * 1.2);
  const keyword = sizeKeyword(value);
  if (keyword !== undefined) return keywordFontSize(keyword, ROOT_FONT_SIZE, false);
  if (isSpecifiedCalc(value)) return resolveCalc(value, emBasis, remBasis, viewport, emBasis, fontMetrics);
  if (isSpecifiedLength(value) && value.unit === "%") {
    return px((value.value * emBasis) / 100);
  }
  return resolveLengths(value, emBasis, remBasis, viewport, fontMetrics);
}

function resolveLineHeightValue(value: unknown, emBasis: number, remBasis: number, viewport: Viewport, fontMetrics?: FontLengthMetrics): unknown {
  if (isSpecifiedCalc(value)) {
    const result = Math.max(0, resolveCalc(value, emBasis, remBasis, viewport, emBasis, fontMetrics));
    return value.resultType === "number" ? String(result) : px(result);
  }
  return resolveFontSizeLength(value, emBasis, remBasis, viewport, fontMetrics);
}

/** Resolve a single value that may or may not be a relative length or calc(). */
function maybeResolve(value: unknown, emBasis: number, remBasis: number, viewport: Viewport, fontMetrics?: FontLengthMetrics): unknown {
  if (isSpecifiedLength(value)) return resolveOne(value, emBasis, remBasis, viewport, fontMetrics);
  if (isSpecifiedCalc(value)) {
    if (!calcKeepsPercentage(value)) return resolveCalc(value, emBasis, remBasis, viewport, undefined, fontMetrics);
    const resolveNode = (node: CalcNode): CalcNode => {
      switch (node.type) {
        case "len": {
          if (node.unit === "%") return node;
          const length = resolveOne({ kind: "specified-length", value: node.value, unit: node.unit }, emBasis, remBasis, viewport, fontMetrics);
          return typeof length === "number" ? { type: "px", value: length } : node;
        }
        case "px":
        case "num":
          return node;
        case "tree-count":
          return { type: "num", value: fontMetrics?.treeCount?.(node.name) ?? 0 };
        case "sign": {
          const operand = resolveNode(node.value);
          const value = evaluateCalc(operand, () => null);
          return value === null ? { ...node, value: operand } : { type: "num", value: Math.sign(value) };
        }
        case "abs": {
          const operand = resolveNode(node.value);
          return operand.type === "len" || operand.type === "px" || operand.type === "num"
            ? { ...operand, value: Math.abs(operand.value) } : { ...node, value: operand };
        }
        case "round":
          return { ...node, value: resolveNode(node.value), step: resolveNode(node.step) };
        case "min":
        case "max":
          return { ...node, values: node.values.map(resolveNode) };
        case "clamp":
          return { ...node, lower: resolveNode(node.lower), value: resolveNode(node.value), upper: resolveNode(node.upper) };
        default: {
          const left = resolveNode(node.left);
          const right = resolveNode(node.right);
          if (node.type === "mul") {
            if (left.type === "num" && (right.type === "len" || right.type === "px" || right.type === "num")) return { ...right, value: left.value * right.value };
            if (right.type === "num" && (left.type === "len" || left.type === "px")) return { ...left, value: left.value * right.value };
          }
          return { ...node, left, right };
        }
      }
    };
    return { ...value, ast: resolveNode(value.ast) };
  }
  return value;
}

/** A calc that still contains a percentage cannot resolve without the containing block. */
function calcKeepsPercentage(value: SpecifiedCalc): boolean {
  const walk = (node: CalcNode): boolean => {
    switch (node.type) {
      case "len":
        return node.unit === "%";
      case "px":
      case "num":
      case "tree-count":
        return false;
      case "sign":
      case "abs":
        return walk(node.value);
      case "round":
        return walk(node.value) || walk(node.step);
      case "min":
      case "max":
        return node.values.some(walk);
      case "clamp":
        return walk(node.lower) || walk(node.value) || walk(node.upper);
      default:
        return walk(node.left) || walk(node.right);
    }
  };
  return walk(value.ast);
}

/** Resolve one {@link SpecifiedLength} to `px` against its unit's basis. */
function resolveOne(len: SpecifiedLength, emBasis: number, remBasis: number, viewport: Viewport, fontMetrics?: FontLengthMetrics): Px | SpecifiedLength {
  switch (len.unit) {
    case "%":
      return len;
    case "rem":
      return px(len.value * remBasis);
    case "em":
      return px(len.value * emBasis);
    case "ex":
      // Initial-font fallback when the face has no x-height or "0" width: 0.5em.
      return px(len.value * emBasis * 0.5);
    case "ch":
      return px(len.value * emBasis * (fontMetrics?.chRatio ?? 0.5));
    case "ic":
      return px(len.value * emBasis);
    case "lh":
      return px(len.value * (fontMetrics?.lineHeight ?? emBasis * 1.2));
    case "rlh":
      return px(len.value * (fontMetrics?.rootLineHeight ?? remBasis * 1.2));
    case "vw":
      return px((len.value * viewport.width) / 100);
    case "vh":
      return px((len.value * viewport.height) / 100);
    case "vi":
      return px((len.value * (viewport.vertical === true ? viewport.height : viewport.width)) / 100);
    case "vb":
      return px((len.value * (viewport.vertical === true ? viewport.width : viewport.height)) / 100);
    case "vmin":
      return px((len.value * Math.min(viewport.width, viewport.height)) / 100);
    case "vmax":
      return px((len.value * Math.max(viewport.width, viewport.height)) / 100);
  }
}

/**
 * Resolve a {@link SpecifiedCalc} (a `calc()` AST) to `px` by evaluating each
 * leaf length against the em/rem/viewport context, then folding the arithmetic.
 * Division by zero yields 0 (defensive — the spec says the declaration is
 * invalid, but we already validated at parse time; a runtime zero divisor from
 * a calc like `100px / (1 - 1)` is clamped to avoid NaN).
 */
function resolveCalc(calc: SpecifiedCalc, emBasis: number, remBasis: number, viewport: Viewport, percentageBasis?: number, fontMetrics?: FontLengthMetrics): Px {
  const result = evaluateCalc(calc.ast, (value, unit) => {
    if (unit === "%" && percentageBasis !== undefined) return value * percentageBasis / 100;
    const resolved = resolveOne({ kind: "specified-length", value, unit }, emBasis, remBasis, viewport, fontMetrics);
    return typeof resolved === "number" ? resolved : null;
  }, fontMetrics?.treeCount);
  if (calc.resultType === "integer" && result !== null) {
    const min = calc.bounds?.min ?? -Infinity;
    const max = calc.bounds?.max ?? Infinity;
    return px(Math.min(max, Math.max(min, Math.round(result))));
  }
  return px(result ?? 0);
}

// ---------------------------------------------------------------------------
// Parent resolution + the all-initial baseline.
// ---------------------------------------------------------------------------

/**
 * The all-initial {@link ComputedStyle}: every property at its initial value.
 * Used as the parent of the document root, so an inherited property with no
 * ancestor declaration resolves to its initial value (Req 11.3 bottoming out at
 * Req 11.4). Built once from the data table; frozen so it can serve as a shared
 * immutable parent.
 */
const INITIAL_STYLE = DEFAULT_FIELDS as unknown as ComputedStyle;

function documentElementNode(dom: DomTree): DomNode | undefined {
  const root = dom.nodes.get(dom.root);
  if (root?.kind === "element") return root;
  if (root?.kind !== "document") return undefined;
  for (const id of root.children) {
    const node = dom.nodes.get(id);
    if (node?.kind === "element") return node;
  }
  return undefined;
}

function rootComputedStyle(
  dom: DomTree,
  index: RuleIndex,
  node: NodeId,
  viewport: Viewport,
  layerOrder?: readonly (readonly string[])[],
  cache?: StyleLookup,
  options?: CascadeOptions,
): ComputedStyle | undefined {
  // The CSS root element is the documentElement (`<html>`), not the document
  // node that `dom.root` points at.
  if (node === dom.root && dom.nodes.get(node)?.kind === "document") return undefined;
  const rootEl = documentElementNode(dom)?.id;
  if (rootEl === undefined || node === rootEl) return undefined;
  // While the root element itself is being cascaded (its parent chain walks
  // back through it), fall back to the initial size: the root's own font-size
  // resolves against the initial value, never against itself.
  if (computingRootElement) return undefined;
  const root = cache?.get(rootEl);
  if (root) return root;
  computingRootElement = true;
  try {
    return cascadeWithIndex(dom, index, rootEl, viewport, layerOrder, cache, undefined, options);
  } finally {
    computingRootElement = false;
  }
}
let computingRootElement = false;

/** Resolve the parent node's computed style, or the initial baseline at the root. */
function resolveParentStyle(
  dom: DomTree,
  index: RuleIndex,
  domNode: DomNode | undefined,
  viewport: Viewport,
  layerOrder?: readonly (readonly string[])[],
  cache?: StyleLookup,
  options?: CascadeOptions,
): ComputedStyle {
  if (domNode === undefined || domNode.parent === null) {
    return INITIAL_STYLE;
  }
  return cache?.get(domNode.parent) ?? cascadeWithIndex(dom, index, domNode.parent, viewport, layerOrder, cache, undefined, options);
}

// ---------------------------------------------------------------------------
// Cascade sort — winning declaration per property.
// ---------------------------------------------------------------------------

/** A candidate declaration with the metadata the cascade order compares. */
type CandidateOrigin = CascadeOrigin | "hint" | "inline";

interface Candidate extends CustomPropertyCandidate {
  readonly treeScope?: NodeId | undefined;
  readonly logicalSource?: string;
  readonly important: boolean;
  /** The cascade origin of this declaration (ua/user/author/inline). */
  readonly origin: CandidateOrigin;
  /** The cascade layer path this declaration belongs to (`undefined` = unlayered). */
  readonly layer?: readonly string[] | undefined;
  readonly specificity: Specificity;
  /** Global document-order sequence for the source-order tie-break (Req 11.2). */
  readonly seq: number;
}

type CandidateConsumer = (property: string, candidate: Candidate) => void;

type RuleDeclarations = IndexedRule["rule"]["declarations"];
const expandedRules = new WeakMap<RuleDeclarations, RuleDeclarations>();

function ruleDeclarations(indexed: IndexedRule): RuleDeclarations {
  const source = indexed.rule.declarations;
  const known = expandedRules.get(source);
  if (known) return known;
  const expanded = expandDeclarations(source);
  if (Object.isFrozen(source) && source.every(Object.isFrozen)) expandedRules.set(source, expanded);
  return expanded;
}

function emitRuleCandidates(rules: readonly IndexedRule[], sequence: number, accept: CandidateConsumer, start = 0): number {
  for (let i = start; i < rules.length; i++) {
    const indexed = rules[i]!;
    for (const declaration of ruleDeclarations(indexed)) {
      accept(declaration.property, {
        value: declaration.value,
        important: declaration.important,
        origin: indexed.origin,
        sourceUrl: indexed.sourceUrl,
        treeScope: indexed.treeScope,
        layer: indexed.layer,
        specificity: indexed.rule.specificity,
        seq: sequence++,
      });
    }
  }
  return sequence;
}

function canSubstituteRollback(value: string): boolean {
  return value.includes("\\") || /var\(/i.test(value) && /\brevert(?:-layer)?\b/i.test(value);
}

function chooseDeclarationWinners(
  winners: Map<string, Candidate>,
  layerOrder: readonly (readonly string[])[],
  collect: (accept: CandidateConsumer) => void,
): ReadonlyMap<string, Candidate> {
  collect((property, candidate) => {
    const current = winners.get(property);
    if (current === undefined || beats(candidate, current, layerOrder)) winners.set(property, candidate);
  });
  let rollbacks: Map<string, Candidate[]> | undefined;
  for (const [property, candidate] of winners) {
    if (property.startsWith("--") && (rollbackKeyword(candidate.value) !== undefined || canSubstituteRollback(candidate.value))) {
      (rollbacks ??= new Map()).set(property, []);
    }
  }
  if (rollbacks !== undefined) {
    const retained = rollbacks;
    collect((property, candidate) => { retained.get(property)?.push(candidate); });
    for (const [property, candidates] of retained) {
      const winner = resolveRollback(candidates, layerOrder);
      if (winner === undefined) winners.delete(property);
      else winners.set(property, winner);
    }
  }
  return winners;
}

// ---------------------------------------------------------------------------
// CSS Logical (RFC 0025): flow-relative property names map onto physical
// property names using the element's own `writing-mode` + `direction`. The
// mapping happens at cascade level — `margin-block-start` and `margin-top`
// compete for the SAME slot in horizontal-tb, so the mapped candidate
// re-enters cascade ordering against any physical winner via `beats`.
// ---------------------------------------------------------------------------

type AxisEdge = "top" | "right" | "bottom" | "left";

interface FlowEdges {
  readonly blockStart: AxisEdge;
  readonly blockEnd: AxisEdge;
  readonly inlineStart: AxisEdge;
  readonly inlineEnd: AxisEdge;
  /** true when the block axis is vertical (writing-mode is vertical-*). */
  readonly vertical: boolean;
}

/**
 * The flow axes for (writing-mode, direction) — CSS Writing Modes §5.1/§7.
 * `sideways-*` share their `vertical-*` partner's edge map (the text
 * orientation difference is a paint concern, not a mapping concern).
 */
function flowEdges(wm: string, dir: "ltr" | "rtl"): FlowEdges {
  // `sideways-*` rotate a horizontal box 90°: `sideways-rl` CW keeps the
  // ltr inline flow top→bottom; `sideways-lr` CCW sends ltr text
  // bottom→top (and rtl top→bottom) — the inline axis INVERTS vs the
  // `vertical-*` partners.
  switch (wm) {
    case "vertical-rl":
    case "sideways-rl":
      return {
        blockStart: "right", blockEnd: "left",
        inlineStart: dir === "ltr" ? "top" : "bottom",
        inlineEnd: dir === "ltr" ? "bottom" : "top",
        vertical: true,
      };
    case "vertical-lr":
      return {
        blockStart: "left", blockEnd: "right",
        inlineStart: dir === "ltr" ? "top" : "bottom",
        inlineEnd: dir === "ltr" ? "bottom" : "top",
        vertical: true,
      };
    case "sideways-lr":
      return {
        blockStart: "left", blockEnd: "right",
        inlineStart: dir === "ltr" ? "bottom" : "top",
        inlineEnd: dir === "ltr" ? "top" : "bottom",
        vertical: true,
      };
    default: // horizontal-tb and anything unrecognized
      return {
        blockStart: "top", blockEnd: "bottom",
        inlineStart: dir === "ltr" ? "left" : "right",
        inlineEnd: dir === "ltr" ? "right" : "left",
        vertical: false,
      };
  }
}

/**
 * Resolve the element's `writing-mode`/`direction` BEFORE the main property
 * loop — logical declarations need the final axes to map against. Honors the
 * cascade-wide keywords and inheritance from the parent's computed style.
 */
function resolveFlowAxes(
  winners: ReadonlyMap<string, Candidate>,
  parentStyle: ComputedStyle,
  custom: CustomPropertyMap,
  forcedWritingMode?: string,
): FlowEdges {
  const kw = (name: string, field: string, fallback: string): string => {
    const winner = winners.get(name);
    const value = winner === undefined ? undefined : substituteVarInValue(winner.value, custom)?.trim().toLowerCase();
    if (value === "initial") return fallback;
    if (value !== undefined && parseSpecified(name, value).ok) return value;
    const inherited = parentStyle[field];
    return typeof inherited === "string" ? inherited : fallback;
  };
  const wm = forcedWritingMode ?? kw("writing-mode", "writingMode", "horizontal-tb");
  const dir = kw("direction", "direction", "ltr");
  return flowEdges(wm, dir === "rtl" ? "rtl" : "ltr");
}

/**
 * Logical longhand name → physical property name under `edges`, or undefined
 * for a name that needs no remap (horizontal-tb `ltr` still maps — e.g.
 * `margin-inline-start` → `margin-left` — the map is produced for every
 * mode so logical declarations always land on their physical slot).
 */
const logicalTargetsByFlow = new Map<string, ReadonlyMap<string, string>>();

function logicalPropTargets(edges: FlowEdges): ReadonlyMap<string, string> {
  const key = `${edges.blockStart}/${edges.inlineStart}/${edges.vertical}`;
  const cached = logicalTargetsByFlow.get(key);
  if (cached !== undefined) return cached;
  const m = new Map<string, string>();
  const edge = {
    "block-start": edges.blockStart,
    "block-end": edges.blockEnd,
    "inline-start": edges.inlineStart,
    "inline-end": edges.inlineEnd,
  } as const;
  for (const stem of ["margin", "padding"] as const) {
    for (const [logical, phys] of Object.entries(edge)) {
      m.set(`${stem}-${logical}`, `${stem}-${phys}`);
    }
  }
  // `inset-*` longhands map to the bare `top`/`right`/`bottom`/`left`.
  for (const [logical, phys] of Object.entries(edge)) {
    m.set(`inset-${logical}`, phys);
  }
  for (const [logical, phys] of Object.entries(edge)) {
    for (const suffix of ["width", "color", "style"] as const) {
      m.set(`border-${logical}-${suffix}`, `border-${phys}-${suffix}`);
    }
  }
  // Corner radii: a physical corner name is `<vertical>-<horizontal>`.
  const corner = (blockE: AxisEdge, inlineE: AxisEdge): string => {
    const vEdge = blockE === "top" || blockE === "bottom" ? blockE : inlineE;
    const hEdge = blockE === "top" || blockE === "bottom" ? inlineE : blockE;
    return `${vEdge}-${hEdge}`;
  };
  m.set("border-start-start-radius", `border-${corner(edges.blockStart, edges.inlineStart)}-radius`);
  m.set("border-start-end-radius", `border-${corner(edges.blockStart, edges.inlineEnd)}-radius`);
  m.set("border-end-start-radius", `border-${corner(edges.blockEnd, edges.inlineStart)}-radius`);
  m.set("border-end-end-radius", `border-${corner(edges.blockEnd, edges.inlineEnd)}-radius`);
  // Sizing: the block axis maps to physical height horizontally, width in
  // vertical writing modes; the inline axis is the opposite.
  m.set("block-size", edges.vertical ? "width" : "height");
  m.set("inline-size", edges.vertical ? "height" : "width");
  m.set("min-block-size", edges.vertical ? "min-width" : "min-height");
  m.set("min-inline-size", edges.vertical ? "min-height" : "min-width");
  m.set("max-block-size", edges.vertical ? "max-width" : "max-height");
  m.set("max-inline-size", edges.vertical ? "max-height" : "max-width");
  m.set("overscroll-behavior-block", edges.vertical ? "overscroll-behavior-x" : "overscroll-behavior-y");
  m.set("overscroll-behavior-inline", edges.vertical ? "overscroll-behavior-y" : "overscroll-behavior-x");
  logicalTargetsByFlow.set(key, m);
  return m;
}

const defaultLogicalTargets = logicalPropTargets(flowEdges("horizontal-tb", "ltr"));

export function physicalCssPropertyName(name: string, style: ComputedStyle | null): string {
  if (style === null || !defaultLogicalTargets.has(name)) return name;
  const writingMode = style["writingMode"];
  const edges = flowEdges(typeof writingMode === "string" ? writingMode : "horizontal-tb",
    style["direction"] === "rtl" ? "rtl" : "ltr");
  return logicalPropTargets(edges).get(name) ?? name;
}

/**
 * Merge logical winners into their physical slots: a logical declaration and
 * a physical declaration compete under the normal cascade order (origin →
 * layer → specificity → source order), exactly as if the logical name had
 * been written as the physical one. The logical fields themselves still
 * compute (harmless — nothing reads them).
 */
function mapLogicalWinners(
  winners: ReadonlyMap<string, Candidate>,
  parentStyle: ComputedStyle,
  custom: CustomPropertyMap,
  layerOrder: readonly (readonly string[])[] | undefined,
  forcedWritingMode?: string,
): ReadonlyMap<string, Candidate> {
  let targets: ReadonlyMap<string, string> | undefined;
  let out: Map<string, Candidate> | undefined;
  for (const [name, cand] of winners) {
    if (!defaultLogicalTargets.has(name)) continue;
    targets ??= logicalPropTargets(resolveFlowAxes(winners, parentStyle, custom, forcedWritingMode));
    const phys = targets.get(name);
    if (phys === undefined) continue;
    const cur = (out ?? winners).get(phys);
    if (cur === undefined || beats(cand, cur, layerOrder ?? [])) {
      out ??= new Map(winners);
      out.set(phys, { ...cand, logicalSource: name });
    }
  }
  return out ?? winners;
}

/**
 * Walk every matching rule's declarations and keep, per property, the winning
 * candidate under the cascade order (origin/importance → specificity → source
 * order). Phase 1 has a single origin (author), so importance (`!important`)
 * is the first discriminator (Req 11.2).
 */
/**
 * Optional gates a host can attach to the cascade (RFC 0027): CSP
 * `style-src`/`style-src-attr` decides whether an element's `style`
 * attribute contributes declarations — a blocked attribute keeps its DOM
 * text but is ignored for styling (exactly the spec's "blocked by CSP"
 * outcome).
 */
export interface CascadeOptions {
  readonly documentUrl?: string;
  readonly styleEpoch?: (parent: NodeId) => number;
  readonly documentBaseUrl?: string;
  readonly inlineStyleAllowed?: (node: DomNode) => boolean;
  readonly registeredProperties?: ReadonlyMap<string, IndexedPropertyRegistration> | undefined;
  readonly initialFontFamily?: string;
  readonly fixedFontSize?: number;
  readonly minimumLogicalFontSize?: number;
  readonly characterWidthRatio?: (style: ComputedStyle, language?: string) => number | undefined;
  readonly normalLineHeight?: (style: ComputedStyle, language?: string) => number | undefined;
  /** The document's preferred color scheme (viewport / user agent). Drives
   * `light-dark()` resolution together with the element's `color-scheme`.
   * Absent ⇒ `"light"`. */
  readonly prefersColorScheme?: "light" | "dark";
}

function selectWinners(
  dom: DomTree,
  index: RuleIndex,
  node: NodeId,
  domNode: DomNode | undefined,
  layerOrder?: readonly (readonly string[])[],
  extraRules?: readonly IndexedRule[],
  options?: CascadeOptions,
): ReadonlyMap<string, Candidate> {
  let winners: Map<string, Candidate> | undefined;
  if (domNode === undefined || domNode.kind !== "element") {
    // Only elements match selectors; non-elements declare nothing.
    return emptyWinners;
  }

  let seq = 0;
  const setHint = (property: string, value: string): void => {
    (winners ??= new Map()).set(property, { value, important: false, origin: "hint", specificity: [0, 0, 0], seq: seq++ });
  };
  if (domNode.tag === "img" && domNode.attrs !== undefined) {
    const width = imageDimensionHint(domNode.attrs.get("width"));
    const height = imageDimensionHint(domNode.attrs.get("height"));
    if (width !== null) setHint("width", width.value + width.unit);
    if (height !== null) setHint("height", height.value + height.unit);
    if (width?.unit === "px" && height?.unit === "px") {
      setHint("aspect-ratio", `auto ${width.value} / ${height.value}`);
    }
  }
  if (domNode.namespaceURI === SVG_NAMESPACE) {
    const parent = domNode.parent === null ? undefined : dom.nodes.get(domNode.parent);
    const nestedSvg = domNode.tag === "svg" && parent?.namespaceURI === SVG_NAMESPACE && !isSvgForeignObject(parent);
    for (const property of [...svgGeometryProperties(domNode.tag ?? ""), "stroke-width", "stroke-dashoffset", "font-size"]) {
      if (nestedSvg && (property === "width" || property === "height")) continue;
      const raw = domNode.attrs?.get(property)?.trim();
      if (!raw) continue;
      const number = /^([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?)([a-z%]*)$/i.exec(raw);
      const negativeSize = property === "width" || property === "height" || property === "r" || property === "rx" || property === "ry";
      const negative = negativeSize && number !== null && Number(number[1]) < 0;
      if (negative && domNode.tag !== "svg") continue;
      const value = number === null ? raw : negative ? "0px" : number[2] === "" ? `${Number(number[1])}px` : raw;
      if (parseSpecified(property, value).ok) setHint(property, value);
    }
    for (const property of SVG_PRESENTATION_PROPERTIES) {
      if (property === "stroke-width" || property === "stroke-dashoffset" || property === "font-size") continue;
      const value = domNode.attrs?.get(property)?.trim();
      if (property === "d") {
        if (value && domNode.tag === "path") setHint(property, `path(${serializeCssString(value)})`);
      } else if (value && supportsCssDeclaration(property, value)) setHint(property, value);
    }
  }
  if (domNode.tag === "font" && isHtmlElement(domNode)) {
    const size = legacyFontSizeHint(domNode.attrs?.get("size"));
    if (size !== undefined) setHint("font-size", size);
  }
  const marker = listTypeHint(domNode);
  if (marker !== undefined) setHint("list-style-type", marker);
  const rules = matchRulesForIndexed(index, dom, node);
  const rawInline = domNode.attrs?.get("style");
  const inlineAttr = rawInline && (!options?.inlineStyleAllowed || options.inlineStyleAllowed(domNode)) ? rawInline : "";
  let group: Map<string, DeclarationSet> | undefined;
  let identities: WeakMap<readonly IndexedRule[], ReadonlyMap<string, Candidate>> | undefined;
  let key = "";
  let next = 0;
  if (seq === 0 && !inlineAttr && !extraRules && rules.length <= 32) {
    let sets = declarationSets.get(index);
    if (!sets || sets.layers !== layerOrder) {
      sets = { layers: layerOrder, byRules: new Map(), byIdentity: new WeakMap() };
      declarationSets.set(index, sets);
    }
    identities = sets.byIdentity;
    const previous = identities.get(rules);
    if (previous) return previous;
    group = sets.byRules;
    let prefix = "";
    for (const rule of rules) {
      prefix = key;
      key += rule.order + ",";
    }
    const shared = group.get(key);
    if (shared) {
      identities.set(rules, shared.winners);
      return shared.winners;
    }
    const start = rules.length - 1;
    const base = start > 0 ? group.get(prefix) : undefined;
    const extra = base && ruleDeclarations(rules[start]!);
    if (base && extra && !extra.some(d => d.property.startsWith("--"))) {
      let merged: Map<string, Candidate> | undefined;
      next = emitRuleCandidates(rules, base.next, (property, candidate) => {
        const current = (merged ?? base.winners).get(property);
        if (!current || beats(candidate, current, layerOrder ?? [])) {
          (merged ??= new Map(base.winners)).set(property, candidate);
        }
      }, start);
      const result = merged ?? base.winners;
      const name = extra.length === 1 && extra[0]!.property;
      if (merged && (name === "width" || name === "height")) {
        const prior = styleSignatures.get(base.winners);
        const value = result.get(name)!;
        if (prior?.dimensions?.[name] !== undefined && base.winners.get(name)?.important === value.important &&
            !value.logicalSource && fixedLength.test(value.value)) {
          const dimensions = { ...prior.dimensions, [name]: px(Number(value.value.slice(0, -2))) };
          const signature = dimensionKey(dimensions, result.get("color")?.value);
          styleSignatures.set(result, { tag: prior.tag, language: prior.language, key: signature, dimensions });
        }
      }
      if (group.size < 512 && result.size <= 64) {
        group.set(key, { winners: result, next });
        identities.set(rules, result);
      }
      return result;
    }
  }
  const inline = inlineAttr ? inlineDeclarations(inlineAttr) : [];
  const selected = chooseDeclarationWinners(winners ?? new Map<string, Candidate>(), layerOrder ?? [], accept => {
    let sequence = next = emitRuleCandidates(rules, seq, accept);
    if (extraRules !== undefined) sequence = emitRuleCandidates(extraRules, sequence, accept);
    for (const specified of inline) {
      const source = domNode.inlineStyleSource;
      const sourceUrl = source?.declarationBases?.get(specified.property) ?? source?.baseUrl;
      for (const declaration of expandDeclarations([specified])) {
        accept(declaration.property, {
          value: declaration.value,
          important: declaration.important,
          origin: "inline",
          sourceUrl,
          specificity: [1, 0, 0],
          seq: sequence++,
        });
      }
    }
  });
  if (group && group.size < 512 && selected.size <= 64) {
    group.set(key, { winners: selected, next });
    identities?.set(rules, selected);
  }
  return selected;
}

function legacyFontSizeHint(raw: string | undefined): FontSizeKeyword | undefined {
  if (raw === undefined) return undefined;
  const match = /^[\t\n\f\r ]*([+-]?)([0-9]+)/.exec(raw);
  if (match === null) return undefined;
  const size = Number(match[2]);
  const absolute = match[1] === "" ? size : 3 + (match[1] === "+" ? size : -size);
  return FONT_SIZE_KEYWORDS[Math.max(1, Math.min(7, absolute))];
}

function imageDimensionHint(raw: string | undefined): { value: string; unit: "px" | "%" } | null {
  if (raw === undefined) return null;
  const match = /^[\t\n\f\r ]*(\d+(?:\.\d*)?)(%?)/.exec(raw);
  if (match === null || !Number.isFinite(Number(match[1]))) return null;
  return { value: match[1]!.replace(/\.$/, ""), unit: match[2] === "%" ? "%" : "px" };
}

const NUMBERED_LIST_TYPES: ReadonlyMap<string, string> = new Map([
  ["1", "decimal"], ["a", "lower-alpha"], ["A", "upper-alpha"], ["i", "lower-roman"], ["I", "upper-roman"],
]);

function listTypeHint(node: DomNode): string | undefined {
  const type = node.attrs?.get("type");
  if (type === undefined) return undefined;
  if (node.tag === "li" || node.tag === "ol") {
    const numbered = NUMBERED_LIST_TYPES.get(type);
    if (numbered !== undefined) return numbered;
  }
  if (node.tag !== "li" && node.tag !== "ul") return undefined;
  const lower = type.toLowerCase();
  return lower === "none" || lower === "disc" || lower === "circle" || lower === "square" ? lower : undefined;
}

/**
 * Compute the cascade precedence rank for a declaration (CSS Cascade 4 §6.3).
 * Higher rank wins. The order is (low to high):
 *
 *   0. UA normal
 *   1. User normal
 *   2. Author normal
 *   3. Inline normal (inline style attribute)
 *   4. Author important
 *   5. User important
 *   6. UA important
 *   7. Inline important
 *
 * Note: important declarations are partially REVERSED — UA important beats
 * author important, unlike normal where author beats UA. Inline always wins
 * within its importance class.
 */
function cascadeRank(origin: CandidateOrigin, important: boolean): number {
  if (important) {
    switch (origin) {
      // `::part` is an outer-tree rule styling an inner element: !important
      // loses to the shadow's own important author rules.
      case "part": return 6;
      case "author": return 7;
      case "hint": return 7;
      case "user": return 8;
      case "ua": return 9;
      // Shadow DOM (CSS Scoping §2.4): for the HOST element, inner-tree
      // declarations lose — but for !important the encapsulation-context
      // order REVERSES, so shadow-host important beats outer important.
      case "shadow-host": return 10;
      case "inline": return 11;
    }
  }
  switch (origin) {
    case "ua": return 0;
    case "shadow-host": return 1;
    case "user": return 2;
    case "hint": return 2.5;
    case "author": return 3;
    // `::part` normal declarations beat the shadow tree's own author rules.
    case "part": return 4;
    case "inline": return 5;
  }
}

function compareLayers(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
  layerOrder: readonly (readonly string[])[],
): number {
  if (a === b) return 0;
  let depth = 0;
  const left = a ?? [];
  const right = b ?? [];
  while (depth < left.length && depth < right.length && left[depth] === right[depth]) depth += 1;
  if (depth === left.length || depth === right.length) {
    if (left.length === right.length) return 0;
    return depth === left.length ? 1 : -1;
  }
  const firstAtPrefix = (path: readonly string[]): number => {
    const index = layerOrder.findIndex((entry) => {
      if (entry.length <= depth) return false;
      for (let i = 0; i <= depth; i += 1) if (entry[i] !== path[i]) return false;
      return true;
    });
    return index === -1 ? layerOrder.length : index;
  };
  return firstAtPrefix(left) - firstAtPrefix(right);
}

function cascadeOriginLevel(origin: CandidateOrigin): number {
  if (origin === "ua") return 0;
  if (origin === "user") return 1;
  return 2;
}

function resolveRollback(
  candidates: Candidate[], layerOrder: readonly (readonly string[])[],
): Candidate | undefined {
  candidates.sort((a, b) => a === b ? 0 : beats(a, b, layerOrder) ? -1 : 1);
  const from = (start: number, ceiling: number, excludeInline: boolean, skippedLayers: readonly Candidate[]): Candidate | undefined => {
    for (let position = start; position < candidates.length; position += 1) {
      const candidate = candidates[position]!;
      if (cascadeOriginLevel(candidate.origin) >= ceiling || (excludeInline && candidate.origin === "inline")) continue;
      const rank = cascadeRank(candidate.origin, candidate.important);
      if (skippedLayers.some(layer => {
        const floor = cascadeRank(layer.origin, false);
        return rank > floor || (rank === floor && compareLayers(candidate.layer, layer.layer, layerOrder) >= 0);
      })) continue;
      const keyword = rollbackKeyword(candidate.value);
      if (keyword === undefined) {
        if (!canSubstituteRollback(candidate.value)) return candidate;
        const rollback = (selected: RollbackKeyword): Candidate | undefined => from(position + 1,
          selected === "revert" ? cascadeOriginLevel(candidate.origin) : ceiling,
          excludeInline || selected === "revert-layer" && candidate.origin === "inline",
          selected === "revert-layer" && candidate.origin !== "inline" ? [...skippedLayers, candidate] : skippedLayers);
        return { ...candidate, rollback };
      }
      if (keyword === "revert") ceiling = cascadeOriginLevel(candidate.origin);
      else if (candidate.origin === "inline") excludeInline = true;
      else skippedLayers = [...skippedLayers, candidate];
    }
    return undefined;
  };
  return from(0, Infinity, false, []);
}

/** Does `candidate` win over `current` under the cascade order (Req 11.2)? */
function beats(
  candidate: Candidate,
  current: Candidate,
  layerOrder: readonly (readonly string[])[],
): boolean {
  const candidateRank = cascadeRank(candidate.origin, candidate.important);
  const currentRank = cascadeRank(current.origin, current.important);
  if (candidateRank !== currentRank) {
    return candidateRank > currentRank;
  }
  if (candidate.layer !== current.layer) {
    const layers = compareLayers(candidate.layer, current.layer, layerOrder);
    if (layers !== 0) return candidate.important ? layers < 0 : layers > 0;
  }
  const a = candidate.specificity, b = current.specificity;
  const cmp = a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
  if (cmp !== 0) return cmp > 0;
  // Same importance, origin, layer, and specificity: the later declaration in
  // document order wins. `candidate` is processed after `current`.
  return candidate.seq >= current.seq;
}

/** Parse an element's inline `style` attribute into declaration candidates. */
function inlineDeclarations(style: string): Declaration[] {
  const decls: Declaration[] = [];
  for (const piece of splitInlineDeclarations(style)) {
    const idx = piece.indexOf(":");
    if (idx <= 0) continue;
    const rawProperty = piece.slice(0, idx).trim();
    const property = rawProperty.startsWith("--") ? rawProperty : rawProperty.toLowerCase();
    let value = piece.slice(idx + 1).trim();
    if (property.length === 0 || value.length === 0) continue;

    let important = false;
    const bang = /!\s*important\s*$/i.exec(value);
    if (bang !== null) {
      important = true;
      value = value.slice(0, bang.index).trim();
      if (value.length === 0) continue;
    }
    // CSS-wide keywords are not in the property grammar. Keep them so the
    // cascade can resolve initial / inherit / unset / revert.
    const wide = value.toLowerCase();
    const cssWide =
      wide === "inherit" ||
      wide === "initial" ||
      wide === "unset" ||
      wide === "revert" ||
      wide === "revert-layer";
    if (!supportsCssDeclaration(property, value)) continue;
    decls.push({ property, value: cssWide ? wide : value, important });
  }
  return decls;
}

export function inlineVisualStyleChange(before: string | null, after: string | null): "paint" | "projection" | null {
  const left = inlineDeclarations(before ?? "");
  const right = inlineDeclarations(after ?? "");
  const projection = new Set(["transform", "transform-origin", "translate", "rotate", "scale"]);
  const nonvisual = (declaration: Declaration): boolean => declaration.property !== "opacity" && !projection.has(declaration.property);
  const equal = (a: readonly Declaration[], b: readonly Declaration[]): boolean => a.length === b.length && a.every((declaration, index) =>
    declaration.property === b[index]!.property && declaration.value === b[index]!.value && declaration.important === b[index]!.important);
  if (!equal(left.filter(nonvisual), right.filter(nonvisual)) ||
      [...left, ...right].some(declaration => /\battr\(\s*(?:style\b|\\)/i.test(declaration.value))) return null;
  return equal(left.filter(declaration => projection.has(declaration.property)), right.filter(declaration => projection.has(declaration.property)))
    ? "paint" : "projection";
}

/** Split inline style declarations on top-level semicolons. */
function splitInlineDeclarations(input: string): string[] {
  const parts: string[] = [];
  let start = 0;
  let quote: string | null = null;
  let depth = 0;
  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i];
    const prev = i > 0 ? input[i - 1] : "";
    if (quote !== null) {
      if (ch === quote && prev !== "\\") quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[") {
      depth += 1;
      continue;
    }
    if (ch === ")" || ch === "]") {
      depth = Math.max(0, depth - 1);
      continue;
    }
    if (ch === ";" && depth === 0) {
      parts.push(input.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(input.slice(start).trim());
  return parts.filter((p) => p.length > 0);
}

// ---------------------------------------------------------------------------
// Value parsing — delegate to the generated per-property parser.
// ---------------------------------------------------------------------------

/** A parsed specified value, or a failure. */
type Specified = { readonly ok: true; readonly value: unknown } | { readonly ok: false };

/**
 * Parse a winner's raw value string with the GENERATED per-property parser.
 * Every property iterated here comes from `CSS_PROPERTIES`, so a parser always
 * exists; the `undefined` guard keeps the access type-safe and future-proof.
 */
function parseSpecified(property: string, value: string): Specified {
  const parser = PROPERTY_PARSERS[property];
  if (parser === undefined) {
    return { ok: false };
  }
  const result = parser(value);
  return result.ok ? { ok: true, value: result.value } : { ok: false };
}

export { canInterpolateCustomValue, composeCustomValue, customAnimationProperty, interpolateCustomValue } from "./custom-animation.js";
