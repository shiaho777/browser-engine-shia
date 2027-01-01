/**
 * @browser-engine/css-parser
 *
 * Parses a source byte stream into the {@link StyleSheet} IR, exposed (by the
 * cli wiring layer) as the memoized pure query `qSheets`. See design.md §4.1,
 * §6, §7.2.
 *
 * Task 3.3 (Phase 1 — 端到端竖线) implemented a *minimal* parser: just enough CSS
 * to drive the Phase 1 vertical slice — qualified rules (a selector list + a
 * `{ … }` declaration block), the Phase 1 selector subset (type, class, id,
 * with descendant/child combinators handled for specificity), and `property:
 * value` declarations with optional `!important`. Task 5.5 (Phase 2-4 — 逼近 A
 * 档) hardens that parser for the A-tier subset and adds the Pretty_Printer /
 * serializer. What this parser guarantees for the supported subset:
 *
 *   - Requirement 18.2 — a valid CSS byte stream parses into a Stylesheet IR.
 *   - Requirement 18.3 — {@link serializeStylesheet} turns a {@link StyleSheet}
 *     IR back into valid CSS text (the Pretty_Printer).
 *   - Requirement 18.5 — round-trip equivalence (see "Round-trip equivalence"
 *     below): re-parsing the serializer's output reproduces the same IR.
 *   - Requirement 2.7 — `parseCss` is a *pure* function of its input bytes, so
 *     it is safe as the memoized `qSheets` query: no side effects, no shared
 *     mutable state, deterministic output. The result is `deepFreeze`-d so a
 *     downstream stage can never mutate upstream IR (Requirement 3.2).
 *   - Requirement 18.6 / 13.1 — malformed input is recovered, not fatal: a bad
 *     declaration or rule is skipped and parsing continues. Capabilities the
 *     parser does not implement (at-rules) still fail loudly with
 *     `NotImplemented` rather than being silently dropped (Requirement 5.1).
 *
 * ## A-tier robustness (task 5.5)
 *
 * Beyond the Phase 1 minimal scanner, the rule scanner is now *string- and
 * nesting-aware*: the rule's `{`/`}` delimiters and the declaration `;`/`,`
 * separators are located at the top level only, so a `{`, `}`, `;`, or `,` that
 * appears inside a string literal (`content: "}"`) or inside `(…)`/`[…]`
 * (a functional value or an attribute selector) no longer truncates a rule or
 * a declaration. The Phase 1 minimal `indexOf`-based scan would mis-cut on
 * those; the A-tier scan handles them while staying byte-for-byte compatible on
 * the Phase 1 inputs. Extending the *property* set itself (more typed values)
 * is the generator's job (Platform-as-Data), so this task keeps consuming the
 * generated `PROPERTY_PARSERS` for known properties and preserves unknown
 * properties verbatim.
 *
 * ## Declaration value handling (design choice — documented per task 3.3)
 *
 * The {@link Declaration} IR stores `property`/`value` as *strings*. This parser
 * keeps the raw (trimmed) value string in the IR, and additionally runs the
 * GENERATED per-property value parsers (`parsePropertyValue` / `PROPERTY_PARSERS`
 * from `@browser-engine/generator`) at parse time to VALIDATE the values of the
 * Phase 1 known properties. A known property whose value the generated parser
 * rejects is treated as a malformed declaration and skipped (error recovery);
 * the typed value itself is re-derived by the cascade in task 3.4, which is the
 * stage that consumes the typed parse. Unknown properties (no generated parser)
 * are kept verbatim — forward-compatible CSS recovery — so the cascade can
 * ignore them without the stylesheet failing to parse.
 *
 * Because the generator is *infrastructure* (not a pipeline stage), importing
 * its artifacts is allowed by `local/no-cross-stage-import`; the css-parser
 * never reaches across a stage boundary to the cascade (the two cannot import
 * each other — they share only through the generator and the frozen IR).
 *
 * ## Round-trip equivalence (Requirement 18.5 — documented per task 5.5)
 *
 * The serializer ({@link serializeStylesheet}) and {@link parseCss} form a
 * round trip. The equivalence contract this package guarantees is:
 *
 *     parse(print(parse(css)))  ≡  parse(css)
 *
 * i.e. printing a parsed stylesheet and re-parsing it reproduces a
 * *structurally equal* {@link StyleSheet}. "Structurally equal" is defined
 * field-by-field over the IR:
 *
 *   - `rules` — same length, compared pairwise in order;
 *   - per rule: same `selector` list (same `Selector.text` strings, in order),
 *     same `specificity` `[a, b, c]` triple, same `order` number, and the same
 *     `declarations` list (same `property`, `value`, and `important`, in order).
 *
 * This is the natural fixed point of the pair: `parseCss` already *canonicalises*
 * as it parses — it lowercases property names and selector type/identifier
 * shape via specificity, collapses selector whitespace to single spaces,
 * trims declaration values, and strips `!important` into the boolean flag.
 * {@link serializeStylesheet} prints in exactly that canonical shape
 * (`selector { prop: value !important; … }`), so the *first* `parse(css)` may
 * differ textually from `print(...)`, but `parse(print(parse(css)))` lands back
 * on the identical IR — which is what Requirement 18.5 ("parsing then printing
 * then parsing produces an equivalent Stylesheet") asks for. The CSS round-trip
 * property test (task 5.6) asserts this fixed point with fast-check; this module
 * exports {@link stylesheetsEquivalent} as the shared structural-equality oracle
 * so the parser and the property test agree on one definition of "equivalent".
 */
import { deepFreeze, readCssIdentifier, readCssString, readCssUrl, serializeCssString, splitCssAtTopLevel } from "@browser-engine/ir";
import type {
  Declaration,
  FontFaceRule,
  KeyframeBlock,
  KeyframeOffset,
  KeyframesRule,
  Selector,
  Specificity,
  StyleImport,
  PropertyRegistration,
  StyleRule,
  StyleSheet,
} from "@browser-engine/ir";
import { PROPERTY_PARSERS, defineCustomProperty, parsePropertySyntax, shorthandLonghands, supportsCssDeclaration } from "@browser-engine/generator";
import { DEFAULT_MEDIA_ENVIRONMENT, mediaQueryListMatches, serializeMediaQueryList } from "./media-query.js";
import type { MediaEnvironment } from "./media-query.js";
export type { MediaEnvironment };
export { DEFAULT_MEDIA_ENVIRONMENT, mediaQueryListMatches, serializeMediaQueryList };

export const PACKAGE_NAME = "@browser-engine/css-parser" as const;

/**
 * Parse a source byte stream into the {@link StyleSheet} IR (design.md §4.1, §6).
 *
 * The returned stylesheet is a flat, source-ordered list of {@link StyleRule}s.
 * A comma-separated selector list (`h1, .lead { … }`) is expanded into one rule
 * per selector so that each rule carries the single, unambiguous
 * {@link Specificity} the cascade reads directly (design.md §8.1 uses
 * `rule.specificity` with no per-selector disambiguation). The whole graph is
 * deep-frozen for runtime immutability (Requirement 3.2).
 *
 * @param source raw CSS bytes, decoded as UTF-8.
 * @returns a frozen, branded {@link StyleSheet}.
 */
export function parseCss(source: Uint8Array, env: MediaEnvironment = DEFAULT_MEDIA_ENVIRONMENT): StyleSheet {
  return parseDecodedCss(new TextDecoder("utf-8").decode(source), env);
}

export function parseCssText(source: string, env: MediaEnvironment = DEFAULT_MEDIA_ENVIRONMENT): StyleSheet {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  return parseDecodedCss(text.replace(/[\ud800-\udfff]/gu, "\ufffd"), env);
}

function parseDecodedCss(css: string, env: MediaEnvironment): StyleSheet {
  const { rules, layerOrder, fontFaces, imports, namespaces, propertyRegistrations, keyframes } = parseRulesWithLayers(stripComments(css), env);
  const sheet = {
    rules,
    ...(layerOrder.length > 0 ? { layerOrder } : {}),
    ...(fontFaces.length > 0 ? { fontFaces } : {}),
    ...(imports.length > 0 ? { imports } : {}),
    ...(namespaces.size > 0 ? { namespaces } : {}),
    ...(propertyRegistrations.length > 0 ? { propertyRegistrations } : {}),
    ...(keyframes.length > 0 ? { keyframes } : {}),
  } as unknown as StyleSheet;
  return deepFreeze(sheet);
}

// ---------------------------------------------------------------------------
// Serializer / Pretty_Printer (Requirement 18.3).
//
// Turns a StyleSheet IR back into valid CSS text in the canonical shape the
// parser produces, so that re-parsing the output reproduces the same IR
// (Requirement 18.5 round-trip — see the module header for the equivalence
// definition). The canonical shape is, per rule:
//
//     <selectors joined by ", "> { <prop>: <value>[ !important]; … }
//
// and rules are joined by a blank line. An empty stylesheet serializes to the
// empty string; a rule with no declarations serializes to `selector {}` (which
// re-parses to the same empty-declaration rule).
// ---------------------------------------------------------------------------

/**
 * Serialize a single {@link Declaration} to `property: value` text, appending
 * ` !important` when the declaration is important. The value is emitted
 * verbatim — `parseCss` already stored it trimmed and `!important`-stripped, so
 * it re-parses unchanged.
 */
export function serializeDeclaration(decl: Declaration): string {
  const base = `${decl.property}: ${decl.value}`;
  return decl.important ? `${base} !important` : base;
}

/**
 * Serialize a {@link StyleRule} to `selector { declarations }` text. The
 * selector list is joined with `, ` (re-parsed by the comma split); each
 * declaration is terminated with `;` so the block re-parses declaration-for-
 * declaration. A declaration-less rule becomes `selector {}`.
 */
export function serializeRule(rule: StyleRule): string {
  const prelude = rule.selector.map((s) => s.text).join(", ");
  if (rule.declarations.length === 0) {
    return `${prelude} {}`;
  }
  const body = rule.declarations.map((d) => `  ${serializeDeclaration(d)};`).join("\n");
  return `${prelude} {\n${body}\n}`;
}

/**
 * Pretty_Printer (Requirement 18.3): serialize a whole {@link StyleSheet} IR
 * back into CSS text. Rules are emitted in `rule.order`-respecting source order
 * (the IR list is already source-ordered) and separated by a blank line.
 *
 * The output is canonical CSS that {@link parseCss} maps back to a structurally
 * equal stylesheet (Requirement 18.5); see {@link stylesheetsEquivalent} for
 * the equality oracle and the module header for the equivalence contract.
 *
 * @param sheet the stylesheet IR to serialize.
 * @returns valid CSS text; the empty string for a stylesheet with no rules.
 */
export function serializeStylesheet(sheet: StyleSheet): string {
  const namespaces = [...(sheet.namespaces ?? [])].map(([prefix, uri]) =>
    `@namespace ${prefix === "" ? "" : prefix + " "}${serializeCssString(uri ?? "")};`);
  return [...(sheet.imports?.map(serializeStyleImport) ?? []), ...namespaces,
    ...(sheet.propertyRegistrations?.map(serializePropertyRegistration) ?? []),
    ...(sheet.keyframes?.map(serializeKeyframes) ?? []), ...sheet.rules.map(serializeRule)].join("\n\n");
}

function serializeKeyframes(rule: KeyframesRule): string {
  const frames = rule.frames.map(frame => `${serializeKeyframeSelectors(frame.offsets)} { ${
    frame.declarations.map(declaration => `${serializeDeclaration(declaration)};`).join(" ")} }`);
  const keyframes = `@keyframes ${serializeCssString(rule.name)} { ${frames.join(" ")} }`;
  return rule.layer === undefined ? keyframes : `@layer ${rule.layer.join(".")} { ${keyframes} }`;
}

export function serializePropertyRegistration(registration: PropertyRegistration): string {
  const name = [...registration.name].map((character) => /[a-z0-9_-]/i.test(character)
    ? character : `\\${character.codePointAt(0)!.toString(16)} `).join("");
  const initial = registration.initialValue === undefined ? "" : ` initial-value: ${registration.initialValue};`;
  return `@property ${name} { syntax: ${serializeCssString(registration.syntax)}; inherits: ${registration.inherits};${initial} }`;
}

export function serializeStyleImport(rule: StyleImport): string {
  const layer = rule.layer === null ? "" : rule.layer === "" ? " layer" : " layer(" + rule.layer + ")";
  const supports = rule.supports === null ? "" : " supports(" + rule.supports + ")";
  return "@import url(" + serializeCssString(rule.href) + ")" + layer + supports + (rule.media ? " " + rule.media : "") + ";";
}

// ---------------------------------------------------------------------------
// Structural-equality oracle (Requirement 18.5).
//
// The single shared definition of "equivalent Stylesheet" used by both this
// package and the CSS round-trip property test (task 5.6). Two stylesheets are
// equivalent iff they have the same rules, pairwise in order, where two rules
// are equal iff their selector lists, specificity triples, source order, and
// declaration lists (property/value/important, in order) are all equal.
// ---------------------------------------------------------------------------

/** Structural equality of two {@link Declaration}s. */
function declarationsEqual(a: Declaration, b: Declaration): boolean {
  return a.property === b.property && a.value === b.value && a.important === b.important;
}

/** Structural equality of two {@link StyleRule}s (selectors + cascade meta). */
function rulesEqual(a: StyleRule, b: StyleRule): boolean {
  if (a.order !== b.order) return false;
  if (a.specificity[0] !== b.specificity[0]) return false;
  if (a.specificity[1] !== b.specificity[1]) return false;
  if (a.specificity[2] !== b.specificity[2]) return false;
  if (a.selector.length !== b.selector.length) return false;
  for (let i = 0; i < a.selector.length; i += 1) {
    if (a.selector[i]?.text !== b.selector[i]?.text) return false;
  }
  if (a.declarations.length !== b.declarations.length) return false;
  for (let i = 0; i < a.declarations.length; i += 1) {
    const da = a.declarations[i];
    const db = b.declarations[i];
    if (da === undefined || db === undefined || !declarationsEqual(da, db)) {
      return false;
    }
  }
  return true;
}

/**
 * The "equivalent Stylesheet" oracle for Requirement 18.5: returns `true` iff
 * `a` and `b` are structurally equal (see the section comment above). This is
 * the contract the parse→print→parse round trip must satisfy, and is exported
 * so the property test in task 5.6 asserts the exact same definition.
 */
export function stylesheetsEquivalent(a: StyleSheet, b: StyleSheet): boolean {
  if (JSON.stringify(a.imports ?? []) !== JSON.stringify(b.imports ?? [])) return false;
  if (JSON.stringify([...(a.namespaces ?? [])]) !== JSON.stringify([...(b.namespaces ?? [])])) return false;
  if (JSON.stringify(a.propertyRegistrations ?? []) !== JSON.stringify(b.propertyRegistrations ?? [])) return false;
  if (JSON.stringify(a.keyframes ?? []) !== JSON.stringify(b.keyframes ?? [])) return false;
  if (a.rules.length !== b.rules.length) return false;
  for (let i = 0; i < a.rules.length; i += 1) {
    const ra = a.rules[i];
    const rb = b.rules[i];
    if (ra === undefined || rb === undefined || !rulesEqual(ra, rb)) {
      return false;
    }
  }
  return true;
}

// ---------------------------------------------------------------------------
// Top-level rule scanning. A single left-to-right pass over the comment-free
// source, alternating between a selector prelude and a `{ … }` block.
// ---------------------------------------------------------------------------

/** Parse result: rules + declared layer order + @font-face descriptor blocks. */
interface ParseResult {
  readonly rules: StyleRule[];
  readonly layerOrder: (readonly string[])[];
  readonly fontFaces: FontFaceRule[];
  readonly imports: StyleImport[];
  readonly namespaces: Map<string, string | null>;
  readonly propertyRegistrations: PropertyRegistration[];
  readonly keyframes: KeyframesRule[];
}

/** Inner per-block parse result: rules plus any nested @font-face rules. */
interface InnerParseResult {
  readonly rules: StyleRule[];
  readonly fontFaces: FontFaceRule[];
}

/**
 * Top-level parse: collects rules and @layer declarations. Layer declarations
 * (`@layer a, b;`) populate `layerOrder`; layer blocks (`@layer a { ... }`)
 * annotate their inner rules with the layer path.
 */
function parseRulesWithLayers(input: string, env: MediaEnvironment): ParseResult {
  const layerOrder: (readonly string[])[] = [];
  const imports: StyleImport[] = [];
  const namespaces = new Map<string, string | null>();
  const propertyRegistrations: PropertyRegistration[] = [];
  const keyframes: KeyframesRule[] = [];
  let anonymousLayer = 0;
  let order = 0;

  const parse = (
    text: string, env2: MediaEnvironment, layerPath: readonly string[], depth: number, scope?: readonly ParsedSelector[],
    registrationsAllowed = true,
  ): InnerParseResult => {
    const rules: StyleRule[] = [];
    const fontFaces: FontFaceRule[] = [];
    if (depth >= 128) return { rules, fontFaces };
    const len = text.length;
    let i = 0;
    let acceptsImport = depth === 0;
    let acceptsNamespace = depth === 0;

    const emit = (selectors: readonly ParsedSelector[], declarations: readonly Declaration[]): void => {
      for (const { selector, specificity } of selectors) {
        rules.push({ selector: [selector], declarations, specificity, order: order++,
          layer: layerPath.length > 0 ? layerPath : undefined });
      }
    };
    let pendingDeclarations: Declaration[] = [];
    const flushDeclarations = (): void => {
      if (scope !== undefined && pendingDeclarations.length > 0) emit(scope, pendingDeclarations);
      pendingDeclarations = [];
    };

    while (i < len) {
      const ch = text[i];
      if (ch === undefined) break;
      if (isSpace(ch) || ch === ";") {
        i += 1;
        continue;
      }

      if (scope !== undefined && ch !== "@") {
        const end = findNestedStyleItemEnd(text, i);
        if (end === -1 || text[end] !== "{") {
          const limit = end === -1 ? len : end;
          pendingDeclarations.push(...parseDeclarations(text.slice(i, limit)));
          i = limit + 1;
          continue;
        }
      }
      if (pendingDeclarations.length > 0) flushDeclarations();

      if (ch === "@") {
        let j = i + 1;
        while (j < len && isIdentChar(text[j])) j += 1;
        const atRule = text.slice(i + 1, j).toLowerCase();
        const name = scope !== undefined && atRule !== "media" && atRule !== "supports" && atRule !== "layer" ? "" : atRule;
        if (name !== "import" && name !== "layer" && !(name === "charset" && i === 0)) acceptsImport = false;
        if (name !== "namespace" && name !== "import" && name !== "layer" && !(name === "charset" && i === 0)) acceptsNamespace = false;

        if (name === "media") {
          const braceOpen = findBlockStart(text, j);
          if (braceOpen === -1) break;
          const condition = text.slice(j, braceOpen).trim();
          const braceClose = findBlockEnd(text, braceOpen + 1);
          const blockEnd = braceClose === -1 ? len : braceClose;
          const block = text.slice(braceOpen + 1, blockEnd);
          i = braceClose === -1 ? len : braceClose + 1;
          if (scope === undefined && depth >= 2) continue;
          if (mediaQueryListMatches(condition, env2)) {
            const innerResult = parse(block, env2, layerPath, depth + 1, scope, registrationsAllowed);
            fontFaces.push(...innerResult.fontFaces);
            for (const inner of innerResult.rules) {
              rules.push({
                selector: inner.selector,
                declarations: inner.declarations,
                specificity: inner.specificity,
                order: order++,
                layer: inner.layer,
              });
            }
          }
          continue;
        }

        if (name === "layer") {
          // Two forms: @layer name { ... } (block) or @layer a, b; (declaration).
          // First check if there's a block.
          const braceOpen = findBlockStart(text, j);
          const semiIdx = findTopLevelSemicolon(text, j);

          if (braceOpen !== -1 && (semiIdx === -1 || braceOpen < semiIdx)) {
            acceptsImport = false;
            // @layer <name> { <rules> }
            const layerName = text.slice(j, braceOpen).trim();
            const braceClose = findBlockEnd(text, braceOpen + 1);
            const blockEnd = braceClose === -1 ? len : braceClose;
            const block = text.slice(braceOpen + 1, blockEnd);
            i = braceClose === -1 ? len : braceClose + 1;

            // Parse the layer name (may be dotted: "outer.inner").
            const innerLayerPath = layerName.length > 0
              ? [...layerPath, ...layerName.split(".").map((s) => s.trim()).filter((s) => s.length > 0)]
              : [...layerPath, "\u0000layer:" + anonymousLayer++];

            // Register the layer in the order list.
            if (innerLayerPath.length > 0 && !layerOrder.some((lp) => lp.join(".") === innerLayerPath.join("."))) {
              layerOrder.push(innerLayerPath);
            }

            const innerResult = parse(block, env2, innerLayerPath, depth + 1, scope, registrationsAllowed);
            fontFaces.push(...innerResult.fontFaces);
            for (const inner of innerResult.rules) {
              rules.push({
                selector: inner.selector,
                declarations: inner.declarations,
                specificity: inner.specificity,
                order: order++,
                layer: inner.layer,
              });
            }
            continue;
          }

          // @layer a, b, c; — declaration (no block). Register layer order.
          if (semiIdx !== -1) {
            const names = text.slice(j, semiIdx).trim();
            i = semiIdx + 1;
            if (scope !== undefined) continue;
            if (names.length > 0) {
              for (const part of names.split(",")) {
                const trimmed = part.trim();
                if (trimmed.length > 0) {
                  const lp = [...layerPath, ...trimmed.split(".").map((s) => s.trim()).filter((s) => s.length > 0)];
                  if (!layerOrder.some((existing) => existing.join(".") === lp.join("."))) {
                    layerOrder.push(lp);
                  }
                }
              }
            }
            continue;
          }

          // Malformed @layer — skip.
          i = len;
          continue;
        }

        if (name === "supports") {
          // @supports <condition> { <rules> }
          // We evaluate a simplified supports-condition: (prop: value) and
          // not/and/or combinations. Unknown features evaluate to false.
          const braceOpen = findBlockStart(text, j);
          if (braceOpen === -1) break;
          const condition = text.slice(j, braceOpen).trim();
          const braceClose = findBlockEnd(text, braceOpen + 1);
          const blockEnd = braceClose === -1 ? len : braceClose;
          const block = text.slice(braceOpen + 1, blockEnd);
          i = braceClose === -1 ? len : braceClose + 1;
          if (scope === undefined && depth >= 2) continue;
          if (supportsConditionMatches(condition)) {
            const innerResult = parse(block, env2, layerPath, depth + 1, scope, registrationsAllowed);
            fontFaces.push(...innerResult.fontFaces);
            for (const inner of innerResult.rules) {
              rules.push({
                selector: inner.selector,
                declarations: inner.declarations,
                specificity: inner.specificity,
                order: order++,
                layer: inner.layer,
              });
            }
          }
          continue;
        }

        if (name === "import") {
          const semiIdx = findTopLevelSemicolon(text, j);
          const braceOpen = findBlockStart(text, j);
          if (braceOpen !== -1 && (semiIdx === -1 || braceOpen < semiIdx)) {
            i = (findBlockEnd(text, braceOpen + 1) + 1) || len;
            continue;
          }
          if (acceptsImport) {
            const directive = parseStyleImport(text.slice(i, semiIdx === -1 ? len : semiIdx + 1));
            if (directive !== null) {
              layerOrder.push(["\u0000import-slot:" + imports.length]);
              imports.push(directive);
            }
          }
          i = semiIdx === -1 ? len : semiIdx + 1;
          continue;
        }

        if (name === "keyframes" || name === "-webkit-keyframes") {
          const braceOpen = findBlockStart(text, j);
          if (braceOpen === -1) break;
          const braceClose = findBlockEnd(text, braceOpen + 1);
          i = braceClose === -1 ? len : braceClose + 1;
          const rule = parseKeyframes(text.slice(j, braceOpen).trim(), text.slice(braceOpen + 1, braceClose === -1 ? len : braceClose));
          if (rule !== null) keyframes.push(layerPath.length === 0 ? rule : { ...rule, layer: layerPath });
          continue;
        }

        if (name === "font-face") {
          // @font-face { <descriptors> } — RFC 0006. The block is a DESCRIPTOR
          // declaration list (`font-family`, `src`, `font-weight`, …), not
          // style declarations: parse without generated-property validation
          // (descriptor grammars differ — e.g. `font-weight: 400 700` ranges).
          const braceOpen = findBlockStart(text, j);
          if (braceOpen === -1) break;
          const braceClose = findBlockEnd(text, braceOpen + 1);
          const blockEnd = braceClose === -1 ? len : braceClose;
          const block = text.slice(braceOpen + 1, blockEnd);
          i = braceClose === -1 ? len : braceClose + 1;
          fontFaces.push({ declarations: parseDeclarations(block, false), order: order++ });
          continue;
        }

        if (name === "page") {
          // @page [<name>][:<pseudo>] { <declarations> }
          // Store page-level declarations for print media. Skip for now.
          const braceOpen = findBlockStart(text, j);
          if (braceOpen === -1) break;
          const braceClose = findBlockEnd(text, braceOpen + 1);
          i = braceClose === -1 ? len : braceClose + 1;
          continue;
        }

        if (name === "charset") {
          // @charset "UTF-8"; — encoding declaration, skip.
          const semiIdx = findTopLevelSemicolon(text, j);
          i = semiIdx === -1 ? len : semiIdx + 1;
          continue;
        }

        if (name === "namespace") {
          const semiIdx = findTopLevelSemicolon(text, j);
          const braceIdx = findBlockStart(text, j);
          if (braceIdx !== -1 && (semiIdx === -1 || braceIdx < semiIdx)) {
            const close = findBlockEnd(text, braceIdx + 1);
            i = close === -1 ? len : close + 1;
            continue;
          }
          if (acceptsNamespace) {
            const prelude = text.slice(j, semiIdx === -1 ? len : semiIdx).trim();
            const prefix = /^([_a-zA-Z-][\w-]*)\s+/.exec(prelude);
            const value = prefix === null || /^url\s*\(/i.test(prelude) ? prelude : prelude.slice(prefix[0].length);
            const url = readCssUrl(value, 0) ?? readCssString(value, 0);
            if (url !== null && value.slice(url.end).trim() === "") {
              namespaces.set(value === prelude ? "" : prefix?.[1] ?? "", url.text || null);
            }
          }
          i = semiIdx === -1 ? len : semiIdx + 1;
          continue;
        }

        if (name === "viewport" || name === "-ms-viewport") {
          // @viewport { <declarations> } — mobile viewport config, skip.
          const braceOpen = findBlockStart(text, j);
          if (braceOpen === -1) { i = len; continue; }
          const braceClose = findBlockEnd(text, braceOpen + 1);
          i = braceClose === -1 ? len : braceClose + 1;
          continue;
        }

        if (name === "counter-style") {
          // @counter-style <name> { <declarations> } — custom counter, skip.
          const braceOpen = findBlockStart(text, j);
          if (braceOpen === -1) { i = len; continue; }
          const braceClose = findBlockEnd(text, braceOpen + 1);
          i = braceClose === -1 ? len : braceClose + 1;
          continue;
        }

        if (name === "property") {
          const braceOpen = findBlockStart(text, j);
          const semiIdx = findTopLevelSemicolon(text, j);
          if (braceOpen === -1 || (semiIdx !== -1 && semiIdx < braceOpen)) {
            i = semiIdx === -1 ? len : semiIdx + 1;
            continue;
          }
          const braceClose = findBlockEnd(text, braceOpen + 1);
          if (registrationsAllowed) {
            const registration = parsePropertyRegistration(text.slice(j, braceOpen).trim(),
              text.slice(braceOpen + 1, braceClose === -1 ? len : braceClose));
            if (registration !== null) propertyRegistrations.push(registration);
          }
          i = braceClose === -1 ? len : braceClose + 1;
          continue;
        }

        if (name === "container") {
          // @container [<name>] (<condition>) { <rules> } — container queries.
          // Evaluate a simplified condition (inline-size / block-size comparisons)
          // and include rules if it matches. For now, always include (no
          // container dimension tracking yet).
          const braceOpen = findBlockStart(text, j);
          if (braceOpen === -1) break;
          const braceClose = findBlockEnd(text, braceOpen + 1);
          const blockEnd = braceClose === -1 ? len : braceClose;
          const block = text.slice(braceOpen + 1, blockEnd);
          i = braceClose === -1 ? len : braceClose + 1;
          if (depth >= 2) continue;
          // Container queries: include rules (no container dimension tracking).
          const innerResult = parse(block, env2, layerPath, depth + 1, undefined, false);
          fontFaces.push(...innerResult.fontFaces);
          for (const inner of innerResult.rules) {
            rules.push({
              selector: inner.selector,
              declarations: inner.declarations,
              specificity: inner.specificity,
              order: order++,
              layer: inner.layer,
            });
          }
          continue;
        }

        // Unknown at-rules: skip blocks, skip declarations.
        {
          const braceOpen = findBlockStart(text, j);
          const semiIdx = findTopLevelSemicolon(text, j);
          if (braceOpen !== -1 && (semiIdx === -1 || braceOpen < semiIdx)) {
            // Block form: @unknown <prelude> { ... } — skip.
            const braceClose = findBlockEnd(text, braceOpen + 1);
            i = braceClose === -1 ? len : braceClose + 1;
          } else if (semiIdx !== -1) {
            // Declaration form: @unknown ...; — skip.
            i = semiIdx + 1;
          } else {
            i = len;
          }
          continue;
        }
      }

      // A qualified rule.
      acceptsImport = false;
      acceptsNamespace = false;
      const braceOpen = findBlockStart(text, i);
      if (braceOpen === -1) {
        break;
      }
      const prelude = text.slice(i, braceOpen);
      const braceClose = findBlockEnd(text, braceOpen + 1);
      const blockEnd = braceClose === -1 ? len : braceClose;
      const block = text.slice(braceOpen + 1, blockEnd);
      i = braceClose === -1 ? len : braceClose + 1;

      const selectors = scope === undefined ? parseSelectorList(prelude, namespaces) : parseNestedSelectors(prelude, scope, namespaces);
      if (selectors.length === 0) continue;
      if (block.includes("{")) {
        const nested = parse(block, env2, layerPath, depth + 1, selectors, registrationsAllowed);
        rules.push(...nested.rules);
        fontFaces.push(...nested.fontFaces);
      } else {
        emit(selectors, parseDeclarations(block));
      }
    }

    if (pendingDeclarations.length > 0) flushDeclarations();
    return { rules, fontFaces };
  };

  const { rules, fontFaces } = parse(input, env, [], 0);
  return { rules, layerOrder, fontFaces, imports, namespaces, propertyRegistrations, keyframes };
}

function parseKeyframes(prelude: string, block: string): KeyframesRule | null {
  const quoted = readCssString(prelude, 0);
  const name = quoted ?? readCssIdentifier(prelude, 0);
  if (name === null || name.text === "" || name.end !== prelude.length ||
      quoted === null && /^(?:none|initial|inherit|unset|revert|revert-layer|default)$/i.test(name.text)) return null;
  const frames: KeyframeBlock[] = [];
  for (let index = 0; index < block.length;) {
    const open = findBlockStart(block, index);
    if (open === -1) break;
    const close = findBlockEnd(block, open + 1);
    const end = close === -1 ? block.length : close;
    const offsets = parseKeyframeSelectors(block.slice(index, open));
    if (offsets !== null) {
      const declarations = parseDeclarations(block.slice(open + 1, end)).filter(declaration => !declaration.important);
      frames.push({ offsets, declarations });
    }
    index = Math.min(end + 1, block.length);
  }
  return { name: name.text, frames };
}

export function parseKeyframeSelectors(source: string): KeyframeOffset[] | null {
  const selectors = splitCssAtTopLevel(source, ",");
  const offsets: KeyframeOffset[] = [];
  for (const selector of selectors) {
    const token = selector.trim().toLowerCase();
    if (token === "from" || token === "to") {
      offsets.push(token === "from" ? 0 : 1);
      continue;
    }
    const position = /^(?:(cover|contain|entry(?:-crossing)?|exit(?:-crossing)?|scroll)\s+)?([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)%$/.exec(token);
    if (position === null) return null;
    const offset = Number(position[2]) / 100;
    if (offset < 0 || offset > 1) return null;
    offsets.push(position[1] === undefined ? offset : { range: position[1], offset });
  }
  return offsets.length === 0 ? null : offsets;
}

export function serializeKeyframeSelectors(offsets: readonly KeyframeOffset[]): string {
  const percentage = (offset: number): string => `${Number((offset * 100).toPrecision(15))}%`;
  return offsets.map(offset => typeof offset === "number" ? percentage(offset) : `${offset.range} ${percentage(offset.offset)}`).join(", ");
}

export function parseKeyframeBlock(source: string): KeyframeBlock | null {
  source = stripComments(source);
  const open = findBlockStart(source, 0);
  if (open === -1) return null;
  const close = findBlockEnd(source, open + 1);
  if (close === -1 || source.slice(close + 1).trim() !== "") return null;
  const offsets = parseKeyframeSelectors(source.slice(0, open));
  if (offsets === null) return null;
  return { offsets, declarations: parseDeclarations(source.slice(open + 1, close)).filter(declaration => !declaration.important) };
}

function parsePropertyRegistration(prelude: string, block: string): PropertyRegistration | null {
  const name = readCssIdentifier(prelude, 0);
  if (name === null || name.end !== prelude.length) return null;
  let syntax = "*";
  let inherits = true;
  let initialValue: string | undefined;
  for (const part of splitCssAtTopLevel(block, ";")) {
    const colon = part.indexOf(":");
    if (colon < 0) continue;
    const value = part.slice(colon + 1).trim();
    if (/!\s*important$/i.test(value)) continue;
    switch (part.slice(0, colon).trim().toLowerCase()) {
      case "syntax": {
        const token = readCssString(value, 0);
        if (token !== null && token.end === value.length && value.length > 1 && value.at(-1) === value[0] &&
            parsePropertySyntax(token.text) !== undefined) syntax = token.text;
        break;
      }
      case "inherits": {
        const keyword = value.toLowerCase();
        if (keyword === "true" || keyword === "false") inherits = keyword === "true";
        break;
      }
      case "initial-value":
        initialValue = value;
        break;
    }
  }
  return defineCustomProperty(name.text, syntax, inherits, initialValue);
}

export function styleImportLayer(rule: StyleImport, index: number): readonly string[] | undefined {
  return rule.layer === null ? undefined : rule.layer === "" ? ["\u0000import-layer:" + index] : rule.layer.split(".");
}

export function styleImportSlot(layer: readonly string[]): number | undefined {
  const slot = layer[0];
  if (layer.length === 1 && slot?.startsWith("\u0000import-slot:")) return Number(slot.slice("\u0000import-slot:".length));
  return undefined;
}

export function importSupports(rule: StyleImport): boolean {
  if (rule.supports === null) return true;
  return supportsConditionMatches(rule.supports) || supportsConditionMatches("(" + rule.supports + ")");
}

export function parseStyleImport(rule: string): StyleImport | null {
  const header = /^@import(?=\s|["'])\s*/i.exec(rule);
  if (header === null) return null;
  const start = header[0].length;
  const source = readCssString(rule, start) ?? readCssUrl(rule, start);
  if (source === null) return null;
  let tail = rule.slice(source.end).trim().replace(/;$/, "").trim();
  let layer: string | null = null;
  const named = /^layer\(\s*([-_a-z][-\w]*(?:\s*\.\s*[-_a-z][-\w]*)*)\s*\)/i.exec(tail);
  if (named !== null) {
    layer = named[1]!.replace(/\s/g, "");
    tail = tail.slice(named[0].length).trimStart();
  } else if (/^layer(?:\s|$)/i.test(tail)) {
    layer = "";
    tail = tail.slice(5).trimStart();
  } else if (/^layer\(/i.test(tail)) {
    const [, ...rest] = splitCssAtTopLevel(tail, ",");
    return { href: source.text, layer: null, supports: null, media: ["not all", ...rest.map(query => query.trim())].join(", ") };
  }
  let supports: string | null = null;
  if (/^supports\(/i.test(tail)) {
    const parenthesized = readImportCondition(tail);
    if (parenthesized === null) return null;
    supports = parenthesized.text;
    tail = tail.slice(parenthesized.end).trimStart();
  }
  if (/[;{}]/.test(tail)) return null;
  return { href: source.text, media: tail, supports, layer };
}

function readImportCondition(input: string): { text: string; end: number } | null {
  const start = input.indexOf("(") + 1;
  let depth = 1;
  for (let i = start; i < input.length; i += 1) {
    const character = input[i];
    if (character === '"' || character === "'") {
      const quoted = readCssString(input, i);
      if (quoted === null) return null;
      i = quoted.end - 1;
    } else if (character === "\\") i += 1;
    else if (character === "(") depth += 1;
    else if (character === ")" && --depth === 0) return { text: input.slice(start, i).trim(), end: i + 1 };
  }
  return null;
}

export function splitCssRules(source: string): string[] {
  const text = stripComments(source);
  const rules: string[] = [];
  const stack: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const character = text[i];
    if (character === '"' || character === "'") {
      const quoted = readCssString(text, i);
      if (quoted !== null) i = quoted.end - 1;
      continue;
    }
    if (character === "\\") { i += 1; continue; }
    if (character === "(" || character === "[" || character === "{") stack.push(character);
    const opening = character === ")" ? "(" : character === "]" ? "[" : character === "}" ? "{" : null;
    if (opening !== null && stack.at(-1) === opening) stack.pop();
    if (stack.length === 0 && (character === ";" || character === "}")) {
      const rule = text.slice(start, i + 1).trim();
      if (rule !== "" && rule !== ";") rules.push(rule);
      start = i + 1;
    }
  }
  const tail = text.slice(start).trim();
  if (tail !== "") rules.push(tail);
  return rules;
}

/** Find the next top-level semicolon at or after `from`, or -1 if none. */
function findTopLevelSemicolon(text: string, from: number): number {
  const len = text.length;
  let depth = 0;
  let quote: string | null = null;
  for (let i = from; i < len; i += 1) {
    const ch = text[i];
    if (ch === undefined) break;
    if (ch === "\\" && i + 1 < len) { i += 1; continue; }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") { quote = ch; continue; }
    if (ch === "(" || ch === "[") { depth += 1; continue; }
    if (ch === ")" || ch === "]") { if (depth > 0) depth -= 1; continue; }
    if (ch === ";" && depth === 0) return i;
  }
  return -1;
}

// ---------------------------------------------------------------------------
// @supports condition evaluation (CSS Conditional Rules 3).
// ---------------------------------------------------------------------------

/**
 * Evaluate a simplified `@supports` condition. Supports:
 *   - `(property: value)` — true if the property is known to the engine.
 *   - `(property)` — feature query for custom properties (always true if it
 *     starts with `--`).
 *   - `not <condition>` — negation.
 *   - `<cond> and <cond>` — conjunction.
 *   - `<cond> or <cond>` — disjunction.
 *   - `selector(<selector>)` — always true (selector matching is supported).
 *   - `font-tech(...)`, `font-format(...)` — always false (no font system).
 *
 * Unknown properties evaluate to false (the engine doesn't support them).
 */
export function supportsConditionMatches(condition: string): boolean {
  return evalSupports(condition.trim());
}

/** Recursive supports-condition evaluator. */
function evalSupports(cond: string): boolean {
  // Strip outer parens (but not function-like parens).
  const stripped = stripOuterParens(cond);
  if (stripped !== cond) return evalSupports(stripped);

  // Check for top-level `or` (lowest precedence).
  const orParts = splitTopLevelKeyword(stripped, "or");
  if (orParts.length > 1) {
    return orParts.some((p) => evalSupports(p));
  }

  // Check for top-level `and`.
  const andParts = splitTopLevelKeyword(stripped, "and");
  if (andParts.length > 1) {
    return andParts.every((p) => evalSupports(p));
  }

  // Check for `not`.
  if (stripped.toLowerCase().startsWith("not ")) {
    return !evalSupports(stripped.slice(4).trim());
  }

  // A single condition: `(prop: value)`, `(prop)`, `selector(...)`, etc.
  return evalSupportsFeature(stripped);
}

/** Evaluate a single supports feature. */
function evalSupportsFeature(feature: string): boolean {
  const trimmed = feature.trim();

  // selector(<compound>) — always true (we support selector matching).
  if (/^selector\(/i.test(trimmed)) {
    return true;
  }
  const atRule = /^at-rule\(\s*@([-\w]+)\s*\)$/i.exec(trimmed)?.[1]?.toLowerCase();
  if (atRule !== undefined) return atRule === "import" || atRule === "media" ||
    atRule === "layer" || atRule === "supports" || atRule === "font-face";

  // font-tech(...), font-format(...) — false (no font system).
  if (/^font-tech\(/i.test(trimmed) || /^font-format\(/i.test(trimmed)) {
    return false;
  }

  // (property: value) or (property) — parenthesized declaration.
  let inner = trimmed;
  if (inner.startsWith("(") && inner.endsWith(")")) {
    inner = inner.slice(1, -1).trim();
  }
  const colonIdx = inner.indexOf(":");
  if (colonIdx === -1) {
    // (property) — only custom properties are valid feature queries.
    return inner.startsWith("--");
  }
  const prop = inner.slice(0, colonIdx).trim().toLowerCase();
  return supportsCssDeclaration(vendorPrefixToStandard(prop) ?? prop, inner.slice(colonIdx + 1).replace(/!\s*important\s*$/i, ""));
}

/** Remove one layer of surrounding parentheses if they wrap the entire string. */
function stripOuterParens(s: string): string {
  if (!s.startsWith("(") || !s.endsWith(")")) return s;
  let depth = 0;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "(") depth += 1;
    else if (ch === ")") {
      depth -= 1;
      if (depth === 0 && i < s.length - 1) return s; // Not outer.
    }
  }
  return s.slice(1, -1).trim();
}

/** Split a string on a top-level keyword (case-insensitive, word-boundary). */
function splitTopLevelKeyword(s: string, keyword: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let last = 0;
  const lower = s.toLowerCase();
  const kw = ` ${keyword} `;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === "(" || ch === "[") depth += 1;
    else if (ch === ")" || ch === "]") { if (depth > 0) depth -= 1; }
    else if (depth === 0 && i > 0) {
      // Check if this position starts ` keyword ` at word boundary.
      const remaining = lower.slice(i - 1);
      if (remaining.startsWith(kw)) {
        parts.push(s.slice(last, i - 1).trim());
        last = i - 1 + kw.length;
        i = last - 1;
      }
    }
  }
  if (last < s.length) {
    parts.push(s.slice(last).trim());
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Selectors + specificity.
// ---------------------------------------------------------------------------

interface ParsedSelector {
  readonly selector: Selector;
  readonly specificity: Specificity;
}

/**
 * Split a selector prelude on top-level commas and parse each into a
 * {@link ParsedSelector}. Empty entries (e.g. a trailing comma) are dropped as
 * a recovery step.
 */
function parseSelectorList(prelude: string, namespaces: ReadonlyMap<string, string | null>): ParsedSelector[] {
  const out: ParsedSelector[] = [];
  for (const piece of splitCssAtTopLevel(prelude, ",")) {
    let text = collapseWhitespace(piece);
    if (text.length === 0) {
      continue;
    }
    if (text.includes("&")) {
      const rewritten = rewriteNestingSelector(text, ":where(:root)");
      if (rewritten === undefined) continue;
      text = rewritten.text;
    }
    out.push({ selector: { text, ...(namespaces.size > 0 ? { namespaces } : {}) }, specificity: computeSpecificity(text) });
  }
  return out;
}

const maxExpandedSelectorLength = 65_536;

function rewriteNestingSelector(text: string, anchor: string): { text: string; replaced: boolean } | undefined {
  let start = 0;
  let resolved = "";
  for (let cursor = 0; cursor < text.length; cursor += 1) {
    const char = text[cursor];
    if (char === "\\") {
      cursor += 1;
      continue;
    }
    const quoted = readCssString(text, cursor);
    if (quoted !== null) {
      cursor = quoted.end - 1;
      continue;
    }
    if (char !== "&") continue;
    if (resolved.length + cursor - start + anchor.length > maxExpandedSelectorLength ||
        readCssIdentifier(text, cursor + 1) !== null) return undefined;
    resolved += text.slice(start, cursor) + anchor;
    start = cursor + 1;
  }
  return { text: resolved + text.slice(start), replaced: start > 0 };
}

function parseNestedSelectors(
  prelude: string, scope: readonly ParsedSelector[], namespaces: ReadonlyMap<string, string | null>,
): ParsedSelector[] {
  if (scope.reduce((length, { selector }) => length + selector.text.length + 2, 5) > maxExpandedSelectorLength) return [];
  const anchor = `:is(${scope.map(({ selector }) => selector.text).join(", ")})`;
  const selectors: ParsedSelector[] = [];
  for (const item of splitCssAtTopLevel(prelude, ",")) {
    const text = item.trim();
    if (text === "") continue;
    const rewritten = rewriteNestingSelector(text, anchor);
    if (rewritten === undefined) continue;
    const selector = !rewritten.replaced || /^(?:[+>~]|\|\|)/.test(text) ? `${anchor} ${rewritten.text}` : rewritten.text;
    if (selector.length <= maxExpandedSelectorLength) selectors.push(...parseSelectorList(selector, namespaces));
  }
  return selectors;
}

/**
 * Compute CSS specificity `[a, b, c]` for the supported selector subset
 * (a = id, b = class/attribute/pseudo-class, c = type/pseudo-element). Combinators
 * (descendant whitespace, `>`, `+`, `~`) and the universal selector `*`
 * contribute nothing, per the CSS cascade spec. Kept minimal but correct for
 * Phase 1.
 */
function computeSpecificity(selector: string): Specificity {
  let a = 0;
  let b = 0;
  let c = 0;
  let i = 0;
  const len = selector.length;

  const consumeIdent = (): string => {
    const ident = readCssIdentifier(selector, i);
    if (ident === null) return "";
    i = ident.end;
    return ident.text;
  };

  while (i < len) {
    const ch = selector[i];
    if (ch === undefined) break;

    if (ch === "#") {
      a += 1;
      i += 1;
      consumeIdent();
    } else if (ch === ".") {
      b += 1;
      i += 1;
      consumeIdent();
    } else if (ch === "[") {
      // Attribute selector: count once, skip to the matching ']'.
      b += 1;
      i += 1;
      while (i < len && selector[i] !== "]") i += 1;
      if (i < len) i += 1;
    } else if (ch === ":") {
      if (selector[i + 1] === ":") {
        // Pseudo-element (`::before`): contributes to c. `::slotted()` also
        // adds its argument; `::part(name)` does not (the name is not a type).
        c += 1;
        i += 2;
        const name = consumeIdent().toLowerCase();
        if (selector[i] === "(") {
          let depth = 1;
          const argStart = i + 1;
          i += 1;
          while (i < len && depth > 0) {
            const cc = selector[i];
            if (cc === "(") depth += 1;
            else if (cc === ")") depth -= 1;
            i += 1;
          }
          if (name === "slotted") {
            const innerSpec = computeSpecificity(selector.slice(argStart, i - 1));
            a += innerSpec[0];
            b += innerSpec[1];
            c += innerSpec[2];
          }
        }
      } else {
        // Pseudo-class (`:hover`): contributes to b.
        b += 1;
        i += 1;
        const name = consumeIdent().toLowerCase();
        // Skip any functional argument list, e.g. `:nth-child(2n + 1)`. For
        // `:not()` and `:is()`, the CSS Selectors 4 spec says the specificity
        // is the maximum of the argument's specificities. We compute that here.
        if (selector[i] === "(") {
          let depth = 1;
          const argStart = i + 1;
          i += 1;
          while (i < len && depth > 0) {
            const cc = selector[i];
            if (cc === "(") depth += 1;
            else if (cc === ")") depth -= 1;
            i += 1;
          }
          if (name === "where" || name === "not" || name === "is" || name === "has") b -= 1;
          if (name === "not" || name === "is" || name === "has" || name === "host" || name === "host-context") {
            let strongest: Specificity = [0, 0, 0];
            for (const argument of splitCssAtTopLevel(selector.slice(argStart, i - 1), ",")) {
              const current = computeSpecificity(argument);
              if (current[0] > strongest[0] ||
                  current[0] === strongest[0] && current[1] > strongest[1] ||
                  current[0] === strongest[0] && current[1] === strongest[1] && current[2] > strongest[2]) {
                strongest = current;
              }
            }
            a += strongest[0];
            b += strongest[1];
            c += strongest[2];
          }
        }
      }
    } else if (ch === "*") {
      // Universal selector: zero contribution.
      i += 1;
    } else if (consumeIdent() !== "") {
      // Type selector (element name) or pseudo-element written without colons
      // (legacy): contributes to c.
      if (selector[i] !== "|") c += 1;
    } else {
      // Whitespace, combinators (`>`, `+`, `~`): no contribution.
      i += 1;
    }
  }

  return [a, b, c];
}

// ---------------------------------------------------------------------------
// Declarations.
// ---------------------------------------------------------------------------

/**
 * Parse a declaration block body (the text between `{` and `}`) into a list of
 * {@link Declaration}s. Malformed declarations (no colon, empty property, empty
 * value) are skipped; the value of a *known* Phase 1 property is validated by
 * the generated parser and the declaration is skipped if that validation fails.
 *
 * `validate = false` is for descriptor blocks (`@font-face`), whose value
 * grammars differ from the same-named properties (range descriptors like
 * `font-weight: 400 700`, `src` source lists) — the font stage validates them.
 */
function parseDeclarations(block: string, validate = true): Declaration[] {
  const decls: Declaration[] = [];

  for (const piece of splitCssAtTopLevel(block, ";")) {
    const text = piece.trim();
    if (text.length === 0) {
      continue;
    }

    const colon = text.indexOf(":");
    if (colon === -1) {
      // No `property: value` shape — recover by skipping this declaration.
      continue;
    }

    const rawProperty = text.slice(0, colon).trim();
    const lowerProp = rawProperty.toLowerCase();
    let value = text.slice(colon + 1).trim();
    if (lowerProp.length === 0 || value.length === 0) {
      continue;
    }

    // Vendor-prefix normalization: a prefixed property whose unprefixed core is a
    // KNOWN engine property is treated as that property (`-webkit-box-shadow` →
    // `box-shadow`, `-moz-appearance` → `appearance`). This lets real-world
    // stylesheets that lead with vendor-prefixed copies actually take effect
    // instead of being silently dropped by the cascade. Custom properties
    // (`--foo`) and genuinely unknown prefixed properties are left untouched.
    const property = rawProperty.startsWith("--")
      ? rawProperty
      : vendorPrefixToStandard(lowerProp) ?? lowerProp;

    // Detect a trailing `!important` (case-insensitive, optional whitespace).
    let important = false;
    const bang = /!\s*important\s*$/i.exec(value);
    if (bang !== null) {
      important = true;
      value = value.slice(0, bang.index).trim();
      if (value.length === 0) {
        // `color: !important` — no actual value; skip as malformed.
        continue;
      }
    }

    // Validate KNOWN Phase 1 property values through the GENERATED parser
    // (Req 18.2 "用生成的解析器"). Unknown properties have no generated parser
    // and are kept verbatim (forward-compatible recovery); calling the
    // generated parser for them would (by design) throw NotImplemented.
    //
    // A value containing `var()` is deferred to the cascade, which resolves
    // the custom property reference first, then re-parses the substituted
    // value. We skip parse-time validation for such values (they cannot be
    // validated until var() is resolved at computed-value time).
    const lowerValue = value.toLowerCase();
    const isCssWideKeyword =
      lowerValue === "inherit" ||
      lowerValue === "initial" ||
      lowerValue === "unset" ||
      lowerValue === "revert" ||
      lowerValue === "revert-layer";
    if (
      validate &&
      (Object.hasOwn(PROPERTY_PARSERS, property) || shorthandLonghands(property) !== null) &&
      !lowerValue.includes("var(") &&
      !isCssWideKeyword
    ) {
      if (!supportsCssDeclaration(property, value)) {
        continue;
      }
    }

    decls.push({ property, value, important });
  }

  return decls;
}

// ---------------------------------------------------------------------------
// Lexical helpers.
// ---------------------------------------------------------------------------

/** CSS whitespace (Syntax §3): space, tab, LF, CR, FF. */
function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/**
 * Map a vendor-prefixed property name to its standard equivalent when the
 * unprefixed core is a KNOWN engine property, otherwise `null`. Recognized
 * prefixes: `-webkit-`, `-moz-`, `-ms-`, `-o-`. This implements the common
 * "the prefixed copy and the standard property mean the same thing" recovery
 * that lets real-world stylesheets take effect.
 *
 * Returns `null` for non-prefixed names and for prefixed names whose core is
 * not a known property (those are left untouched for forward compatibility).
 */
function vendorPrefixToStandard(name: string): string | null {
  if (!name.startsWith("-")) {
    return null;
  }
  const match = /^-(?:webkit|moz|ms|o)-(.+)$/.exec(name);
  if (match === null || match[1] === undefined) {
    return null;
  }
  const core = match[1];
  return Object.prototype.hasOwnProperty.call(PROPERTY_PARSERS, core) ? core : null;
}

/** An identifier may start with an ASCII letter, `_`, an escape, or non-ASCII. */
function isIdentStart(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return (
    (ch >= "a" && ch <= "z") ||
    (ch >= "A" && ch <= "Z") ||
    ch === "_" ||
    ch === "\\" ||
    ch.charCodeAt(0) > 0x7f
  );
}

/** Identifier continuation: name-start chars plus digits and `-`. */
function isIdentChar(ch: string | undefined): boolean {
  if (ch === undefined) return false;
  return isIdentStart(ch) || (ch >= "0" && ch <= "9") || ch === "-";
}

/** Trim and collapse internal whitespace runs to a single space. */
function collapseWhitespace(input: string): string {
  return input.trim().replace(/\s+/g, " ");
}

/**
 * Strip `/* … *\/` comments, replacing each with a single space so adjacent
 * tokens never fuse. String literals (`"…"` / `'…'`) are respected so a `/*`
 * inside a quoted value is not mistaken for a comment.
 */
function stripComments(input: string): string {
  const len = input.length;
  let out = "";
  let i = 0;
  let quote: string | null = null;

  while (i < len) {
    const ch = input[i];
    if (ch === undefined) break;

    if (ch === "\\" && i + 1 < len) {
      out += input.slice(i, i + 2);
      i += 2;
      continue;
    }
    if (quote !== null) {
      out += ch;
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      i += 1;
      continue;
    }

    if (ch === "/" && input[i + 1] === "*") {
      const end = input.indexOf("*/", i + 2);
      i = end === -1 ? len : end + 2;
      out += " ";
      continue;
    }

    out += ch;
    i += 1;
  }

  return out;
}

/**
 * Find the index of the top-level `{` that opens a rule's declaration block,
 * starting the scan at `from`. `{` characters inside a string literal
 * (`"…"`/`'…'`) or nested inside `(…)`/`[…]` are skipped, so a brace embedded
 * in a functional value or an attribute selector does not open a rule early.
 * Returns `-1` if no top-level `{` exists in the remainder of the input.
 */
function findBlockStart(input: string, from: number): number {
  const len = input.length;
  let depth = 0;
  let quote: string | null = null;

  for (let i = from; i < len; i += 1) {
    const ch = input[i];
    if (ch === undefined) break;

    if (ch === "\\" && i + 1 < len) {
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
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
      if (depth > 0) depth -= 1;
      continue;
    }
    if (ch === "{" && depth === 0) {
      return i;
    }
  }

  return -1;
}

function findNestedStyleItemEnd(input: string, from: number): number {
  const prefix = readCssIdentifier(input, from);
  let nameEnd = prefix?.end ?? from;
  while (nameEnd < input.length && isSpace(input[nameEnd]!)) nameEnd += 1;
  const customDeclaration = prefix?.text.startsWith("--") === true && input[nameEnd] === ":";
  let depth = 0;
  for (let cursor = from; cursor < input.length; cursor += 1) {
    const char = input[cursor];
    if (char === "\\") {
      cursor += 1;
      continue;
    }
    const quoted = readCssString(input, cursor);
    if (quoted !== null) {
      cursor = quoted.end - 1;
      continue;
    }
    if (depth === 0 && (char === ";" || (char === "{" && !customDeclaration))) return cursor;
    if (char === "(" || char === "[" || char === "{") depth += 1;
    if (char === ")" || char === "]" || char === "}") depth = Math.max(0, depth - 1);
  }
  return -1;
}

/**
 * Find the index of the top-level `}` that closes a declaration block whose
 * body begins at `from`. The scan is string- and nesting-aware so a `}` inside
 * a string literal (`content: "}"`) or inside `(…)`/`[…]` does not close the
 * block early; a nested `{` (defensive — the declaration grammar has none)
 * raises the depth so its matching `}` is not mistaken for the block's end.
 * Returns `-1` if the block is never closed (recovered as a trailing rule).
 */
function findBlockEnd(input: string, from: number): number {
  const len = input.length;
  let depth = 0;
  let quote: string | null = null;

  for (let i = from; i < len; i += 1) {
    const ch = input[i];
    if (ch === undefined) break;

    if (ch === "\\" && i + 1 < len) {
      i += 1;
      continue;
    }
    if (quote !== null) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      continue;
    }
    if (ch === ")" || ch === "]") {
      if (depth > 0) depth -= 1;
      continue;
    }
    if (ch === "}") {
      if (depth === 0) return i;
      depth -= 1;
    }
  }

  return -1;
}
