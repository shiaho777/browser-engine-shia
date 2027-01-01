/**
 * @browser-engine/generator
 *
 * Platform-as-Data code generator (design.md §4.2, §8.5). It produces, FROM the
 * declarative data tables and with zero hand-written per-property boilerplate:
 *   - the CSS value parser, initial-value table, inheritance table, and
 *     ComputedStyle field types (from `CSS_PROPERTIES`; Requirement 6.2), and
 *   - the guest-visible DOM surface (from `DOM_INTERFACES`; Requirement 6.3).
 *
 * DOM-surface generation is INDEPENDENT of CSS-parser generation: a failure in
 * one path does not block the other (Requirement 6.4 — see {@link generate}).
 * Adding a CSS property is one data-table row plus its `computeValue`; every
 * artifact is regenerated from the table with no other hand-written change
 * (Requirement 6.5).
 *
 * Generated output lives in `./generated/*` (committed, `@generated`-marked so
 * the Scoreboard excludes it from the compat-per-LOC denominator —
 * Requirement 1.2). Because the generator is *infrastructure* (not a pipeline
 * stage), downstream stages — both the css-parser (task 3.3) and the cascade
 * (task 3.4) — import these artifacts from here, the single sanctioned,
 * lint-clean surface, instead of from each other (which `no-cross-stage-import`
 * would forbid).
 */
export const PACKAGE_NAME = "@browser-engine/generator" as const;

// ---- data tables (the "data" half of Platform-as-Data) --------------------
export { CSS_PROPERTIES, FONT_SIZE_KEYWORDS } from "./css-properties.data.js";
export {
  DOM_INTERFACES,
  arg,
  attribute,
  iface,
  nullable,
  operation,
  sequence,
  promiseOf,
} from "./dom-interfaces.idl.js";
export { defineProperty, toCamelCase } from "./css-property-def.js";
export type {
  AnimationType,
  ComputeCtx,
  CssPropertyDef,
} from "./css-property-def.js";
export type {
  IdlArgument,
  IdlAttribute,
  IdlInterface,
  IdlInterfaceRef,
  IdlMember,
  IdlNullable,
  IdlOperation,
  IdlPrimitive,
  IdlSequence,
  IdlPromise,
  IdlType,
} from "./dom-interfaces.idl.js";

// ---- declarative value grammars + runtime parsing primitives --------------
export { color, edges, integer, keyword, length, lengthOr, number, string, transform } from "./value-grammar.js";
export type {
  ColorGrammar,
  DecorationThickness,
  EdgesGrammar,
  IntegerGrammar,
  KeywordGrammar,
  LengthGrammar,
  LengthOrAuto,
  LengthOrKeywordGrammar,
  LengthPercentagePairOrAuto,
  LengthSizing,
  NumberGrammar,
  StringGrammar,
  TransformGrammar,
  TransformValue,
  ValueGrammar,
} from "./value-grammar.js";
export {
  err,
  isSpecifiedCalc,
  isSpecifiedLength,
  ok,
  parseColor,
  parseCssTime,
  parseCssColor,
  selectCssColor,
  serializeCssColor,
  usedColorScheme,
  parseDisplay,
  parseEdgesLength,
  parseInteger,
  parseKeyword,
  parseLength,
  parseLengthOrKeyword,
  parseNumber,
  parseString,
  parseTransform,
} from "./value-runtime.js";
export type { CalcNode, CssColor, ParseResult, SpecifiedCalc, SpecifiedLength } from "./value-runtime.js";
export { parseAnimationRangeList, isAnimationRangeName, parseCssAnimationTimeline, serializeCssAnimationTimeline } from "./value-runtime.js";
export type { AnimationTimelineAxis, CssAnimationTimeline } from "./value-runtime.js";
export { serializeTextWrap, serializeWhiteSpace } from "./value-runtime.js";
export { computeRegisteredValue, defineCustomProperty, parsePropertySyntax } from "./custom-property.js";

// ---- CSS shorthand expansion (ROADMAP Phase 2) ----------------------------
export { BORDER_SHORTHAND_NAMES, LINE_SHORTHAND_NAMES, boxShorthandLonghands, expandShorthand, expandDeclarations, shorthandLonghands, serializeBorderShorthand, serializeBoxShorthand, serializeLineShorthand, serializeFlexFlow, serializeListStyle, serializeTextDecoration, FONT_SYNTHESIS_COMPONENTS } from "./shorthand-expansion.js";
export { canonicalGridAreas, canonicalGridLine, isGridLineProperty, serializeGrid, serializeGridArea, serializeGridPlacement, serializeGridTemplate } from "./grid-shorthand.js";
export { canonicalTrackList, resolveTrackList, trackListValid } from "./grid-tracks.js";
export type { TrackResolve } from "./grid-tracks.js";
export type { ExpandedDeclaration, ShorthandExpander } from "./shorthand-expansion.js";

// ---- the emitters (the "code generation" half) ----------------------------
export {
  COMPUTED_STYLE_FIELDS_FILE,
  CSS_INHERITANCE_FILE,
  CSS_INITIAL_VALUES_FILE,
  CSS_PARSER_FILE,
  emitComputedStyleFields,
  emitCssArtifacts,
  emitCssParser,
  emitInheritance,
  emitInitialValues,
  serializeValue,
} from "./emit/css-codegen.js";
export {
  DOM_SURFACE_FILE,
  emitDomArtifacts,
  emitDomSurface,
} from "./emit/dom-codegen.js";
export { banner } from "./emit/emit-support.js";
export type { GeneratedFile } from "./emit/emit-support.js";

// ---- the top-level isolated generation entry (Requirement 6.4) ------------
export { generate } from "./emit/generate.js";
export type {
  GenerateInput,
  GenerateResult,
  PathResult,
} from "./emit/generate.js";

// ---- re-export the committed generated artifacts -------------------------
// Downstream stages import the generated CSS parser, initial-value table,
// inheritance table, ComputedStyle field types, and DOM surface from here.
export {
  PROPERTY_PARSERS,
  parsePropertyValue,
  type PropertyValueParser,
} from "./generated/css-parsing.js";
export { INITIAL_VALUES } from "./generated/css-initial-values.js";
export {
  INHERITED_PROPERTIES,
  INHERITED_PROPERTY_NAMES,
} from "./generated/css-inheritance.js";
export {
  COMPUTED_STYLE_FIELD_NAMES,
  type GeneratedComputedStyleFields,
} from "./generated/computed-style-fields.js";
export {
  DOM_INTERFACE_NAMES,
  DOM_SURFACE,
  type AttributeDescriptor,
  type InterfaceDescriptor,
  type MemberDescriptor,
  type OperationDescriptor,
} from "./generated/dom-surface.js";
import { PROPERTY_PARSERS as generatedParsers } from "./generated/css-parsing.js";
import { expandShorthand as expandCssShorthand, shorthandLonghands as cssShorthandLonghands } from "./shorthand-expansion.js";

export function supportsCssDeclaration(property: string, value: string): boolean {
  const text = value.trim();
  if (text === "" || property === "") return false;
  if (property.startsWith("--")) return true;
  const parser = Object.hasOwn(generatedParsers, property) ? generatedParsers[property] : undefined;
  const shorthand = cssShorthandLonghands(property);
  if (parser === undefined && shorthand === null) return false;
  if (/^(inherit|initial|unset|revert|revert-layer)$/i.test(text) || /var\(\s*--[^,\s)]+\s*[,)]/i.test(text)) return true;
  return shorthand === null ? parser?.(text).ok === true : expandCssShorthand(property, text) !== null;
}
