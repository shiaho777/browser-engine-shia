/**
 * RuleIndex — the SOLE entry point for selector matching (design.md §8.3;
 * Requirement 4, Requirement 15.2). Roots out v0 bug#3 ("索引只做一半:
 * `S_TAG_MAP` 定义了却从不用,选择器匹配 O(规则×元素)"): here the index is the
 * ONLY path by which the cascade discovers matching rules — there is no
 * "bypass the index" code path (Req 4.1, 4.2).
 *
 * ## Structure (design.md §8.3)
 *
 * Rules are bucketed by the *rightmost* compound selector (the "subject") of
 * each of their selector-list entries:
 *
 *   - `byId[id]`        — rightmost compound carries `#id`,
 *   - `byClass[class]`  — rightmost compound carries `.class`,
 *   - `byTag[tag]`      — rightmost compound carries a type selector,
 *   - `universal`       — rightmost compound has no id/class/tag key (the
 *                         universal `*`, or a compound that is only
 *                         pseudo-classes such as `:root`).
 *
 * Each rule is filed into exactly ONE bucket *per selector* it owns, chosen
 * from that selector's rightmost compound by the preference **id > class >
 * tag > universal**. The chosen bucket key is always a NECESSARY condition for
 * the rightmost compound to match the node, so the union of a node's candidate
 * buckets is a SUPERSET of every rule that could possibly match it. Verifying
 * each candidate against the node then yields EXACTLY the brute-force match set
 * (Req 4.3) — the property task 5.4 asserts — while only candidate-bucket rules
 * are ever evaluated, so candidate evaluations scale below
 * total-rules × total-elements (Req 4.4).
 *
 * ## Enrichment over the design sketch (documented)
 *
 * design.md §8.3 sketches the buckets as `readonly StyleRule[]`. The cascade
 * concatenates MULTIPLE stylesheets, but `StyleRule.order` is only the source
 * order *within one sheet*; a global document order across sheets is needed so
 * the source-order cascade tie-break (Req 11.2) is deterministic and so
 * index-based matching returns rules in the SAME order an exhaustive scan does.
 * Each bucket therefore holds {@link IndexedRule} (the rule plus its global
 * document-order index) rather than the bare rule. The four-bucket structure is
 * otherwise exactly the design's.
 *
 * ## Supported selectors (Requirement 15.2)
 *
 * type (`div`), class (`.c`), id (`#i`), the universal `*`, the descendant
 * (` `) and child (`>`) combinators, and a configured subset of structural
 * pseudo-classes that are unambiguously decidable from the `DomTree`:
 *
 *   - `:root`        — an element whose parent is the `document` node,
 *   - `:first-child` — the first *element* child of its parent,
 *   - `:last-child`  — the last *element* child of its parent.
 *
 * Attribute selectors are also parsed and matched here (`[a]`, `[a=v]`,
 * `[a~=v]`, `[a|=v]`, `[a^=v]`, `[a$=v]`, `[a*=v]`, and the `i` flag), along
 * with the later-maintained sibling combinators and DOM-decidable pseudos below.
 * Selector features outside the supported subset (unsupported pseudo-elements
 * and unsupported pseudo-classes) safely fail to match rather than match the
 * wrong nodes. `::before`, `::after`, `::first-letter`, and `::first-line`
 * (one or two colons) parse and are indexed, but they never match the element
 * itself — {@link matchPseudoRules} is the only path that returns them, so
 * their declarations cannot restyle the whole element.
 *
 * This module lives inside the *cascade* stage package and imports ONLY the
 * frozen IR (`@browser-engine/ir`), so it never crosses a stage boundary
 * (`local/no-cross-stage-import`).
 */
import type { DomNode, DomTree, KeyframesRule, NodeId, PropertyRegistration, StyleRule, StyleSheet } from "@browser-engine/ir";
import { contentLanguageOf, directlyAssignedSlot, elementNamespaceOf, elementRanks, HTML_NAMESPACE, readCssEscape, readCssIdentifier, readCssString, splitCssAtTopLevel } from "@browser-engine/ir";
import {
  controlDisabled,
  isFormControl,
  matchesChecked,
  matchesDefault,
  matchesIndeterminate,
  matchesInvalid,
  matchesPlaceholderShown,
  matchesRange,
  matchesReadWrite,
  matchesUserValidity,
  matchesValid,
} from "./form-state.js";

/** The structural / state pseudo-classes decidable purely from the `DomTree`. */
export type SupportedPseudoClass =
  | "root"
  | "first-child"
  | "last-child"
  | "only-child"
  | "first-of-type"
  | "last-of-type"
  | "only-of-type"
  | "empty"
  | "checked"
  | "disabled"
  | "enabled"
  | "required"
  | "optional"
  | "read-only"
  | "read-write"
  | "link"
  | "any-link"
  | "defined"
  | "focus"
  | "focus-within"
  | "focus-visible"
  | "target"
  | "active"
  | "hover"
  | "valid"
  | "invalid"
  | "in-range"
  | "out-of-range"
  | "default"
  | "indeterminate"
  | "placeholder-shown"
  | "user-valid"
  | "user-invalid";

/** The argument-less pseudo-class subset (Requirement 15.2). */
const SUPPORTED_PSEUDO_CLASSES: ReadonlySet<string> = new Set<SupportedPseudoClass>([
  "root",
  "first-child",
  "last-child",
  "only-child",
  "first-of-type",
  "last-of-type",
  "only-of-type",
  "empty",
  "checked",
  "disabled",
  "enabled",
  "required",
  "optional",
  "read-only",
  "read-write",
  "link",
  "any-link",
  "defined",
  "focus",
  "focus-within",
  "focus-visible",
  "target",
  "active",
  "hover",
  "valid",
  "invalid",
  "in-range",
  "out-of-range",
  "default",
  "indeterminate",
  "placeholder-shown",
  "user-valid",
  "user-invalid",
]);

/** An attribute-selector operator (`[a]`, `[a=v]`, `[a~=v]`, …). */
type AttrOp = "exists" | "=" | "~=" | "|=" | "^=" | "$=" | "*=";

/** One `[attr op value]` constraint within a compound selector. */
interface AttrConstraint {
  readonly name: string;
  readonly op: AttrOp;
  readonly value: string;
  /** `[a=v i]` case-insensitive flag. */
  readonly ci: boolean;
}

/** An `:nth-*(An+B)` constraint: matches when index ≡ B (mod A) on its axis. */
interface NthConstraint {
  /** Which 1-based index to test (element index, or same-type index). */
  readonly axis: "child" | "last-child" | "of-type" | "last-of-type";
  readonly a: number;
  readonly b: number;
}

/**
 * A rule paired with its global document-order index (across all sheets), so
 * the index can merge candidates from several buckets back into document order.
 */
export interface IndexedRule {
  readonly rule: StyleRule;
  readonly sourceUrl?: string | undefined;
  readonly treeScope?: NodeId | undefined;
  /** Global document order: ascending across sheets, then rules within a sheet. */
  readonly order: number;
  /** The cascade origin of the sheet this rule came from. */
  readonly origin: CascadeOrigin;
  /** The cascade layer path this rule belongs to (`undefined` = unlayered). */
  readonly layer?: readonly string[] | undefined;
}

/**
 * CSS cascade origins (CSS Cascade 4 §6.3). The numeric rank encodes the
 * cascade precedence for NORMAL declarations (lower = lower precedence):
 * UA < User < Author. IMPORTANT declarations have a different, partially
 * reversed order (see {@link cascadeRank} in index.ts).
 */
export type CascadeOrigin = "ua" | "shadow-host" | "user" | "author" | "part";

/**
 * The selector-matching index (design.md §8.3). Rules are bucketed by the key
 * of their rightmost compound; `universal` collects rules whose rightmost
 * compound has no id/class/tag key.
 */
interface RuleBuckets {
  readonly byId: ReadonlyMap<string, readonly IndexedRule[]>;
  readonly byClass: ReadonlyMap<string, readonly IndexedRule[]>;
  readonly byTag: ReadonlyMap<string, readonly IndexedRule[]>;
  readonly byAttribute: ReadonlyMap<string, readonly IndexedRule[]>;
  readonly universal: readonly IndexedRule[];
}

export interface RuleIndex extends RuleBuckets {
  readonly byPseudo: ReadonlyMap<IndexedPseudoElement, RuleBuckets>;
  readonly propertyRegistrations?: ReadonlyMap<string, IndexedPropertyRegistration> | undefined;
  readonly keyframes?: ReadonlyMap<string, readonly IndexedKeyframes[]> | undefined;
  readonly rowKey: (node: DomNode) => string | number | undefined | null;
  readonly classImpact: (before: string | null, after: string | null) => "remote" | "local" | "none";
  readonly attributeReferenced: (name: string, oldValue: string | null, newValue: string | null) => boolean;
  readonly attributeChangesRemoteMatch: (name: string, oldValue: string | null, newValue: string | null) => boolean;
  readonly styleAttributeChangesMatch: (oldValue: string | null, newValue: string | null) => boolean;
  readonly childChangesRemoteMatch: (dom: DomTree, parent: NodeId) => boolean;
}

export interface IndexedKeyframes {
  readonly rule: KeyframesRule;
  readonly origin: CascadeOrigin;
  readonly sourceUrl: string | undefined;
}

export interface IndexedPropertyRegistration {
  readonly definition: PropertyRegistration;
  readonly sourceUrl?: string | undefined;
}

// ---------------------------------------------------------------------------
// Index construction.
// ---------------------------------------------------------------------------

/** Mutable working shape while building, frozen-by-convention on return. */
interface MutableIndex {
  readonly byId: Map<string, IndexedRule[]>;
  readonly byClass: Map<string, IndexedRule[]>;
  readonly byTag: Map<string, IndexedRule[]>;
  readonly byAttribute: Map<string, IndexedRule[]>;
  readonly universal: IndexedRule[];
}

function emptyBuckets(): MutableIndex {
  return { byId: new Map(), byClass: new Map(), byTag: new Map(), byAttribute: new Map(), universal: [] };
}

const compiledRules = new WeakMap<StyleRule, readonly (ComplexSelector | null)[]>();

function compiledSelectors(rule: StyleRule): readonly (ComplexSelector | null)[] {
  let selectors = compiledRules.get(rule);
  if (selectors === undefined) {
    selectors = rule.selector.map((selector) => parseComplexSelector(selector.text, selector.namespaces));
    compiledRules.set(rule, selectors);
  }
  return selectors;
}

/**
 * Build a {@link RuleIndex} from the cascade's stylesheets (design.md §8.3).
 * Pure: depends only on the rules' selectors. Each rule is filed into one
 * bucket per selector-list entry, keyed on that entry's rightmost compound.
 *
 * @param sheets the frozen StyleSheet IR list, in cascade (document) order.
 * @param origins optional per-sheet origin labels (default: all `"author"`).
 *   When provided, must be the same length as `sheets`.
 * @returns the bucketed rule index.
 */
export function buildRuleIndex(
  sheets: readonly StyleSheet[],
  origins?: readonly CascadeOrigin[],
  _layerOrder?: readonly (readonly string[])[],
): RuleIndex {
  return compileIndex(sheets, origins);
}

type RuleGroups = readonly (readonly [string, readonly number[]])[];

export interface UserAgentRulePlan {
  readonly count: number;
  readonly byTag: RuleGroups;
  readonly byClass: RuleGroups;
  readonly byId: RuleGroups;
  readonly byAttribute: RuleGroups;
  readonly universal: readonly number[];
  readonly classes: readonly string[];
  readonly attributes: readonly string[];
}

const uaIndices = new WeakMap<StyleSheet, { plan: UserAgentRulePlan; buckets: MutableIndex }>();

export function userAgentRulePlan(sheet: StyleSheet): UserAgentRulePlan | undefined {
  const references = { attributes: new Set<string>(), classes: new Set<string>() };
  const index = compileIndex([sheet], ["ua"], references);
  if (!index) return;
  const order = (entry: IndexedRule) => entry.order;
  const groups = (map: RuleBuckets["byTag"]): RuleGroups =>
    Array.from(map, ([key, rules]) => [key, rules.map(order)] as const);
  return {
    count: sheet.rules.length, byTag: groups(index.byTag), byClass: groups(index.byClass),
    byId: groups(index.byId), byAttribute: groups(index.byAttribute), universal: index.universal.map(order),
    classes: [...references.classes], attributes: [...references.attributes],
  };
}

export function prepareUserAgentRules(sheet: StyleSheet, plan: UserAgentRulePlan | null): void {
  if (!plan || sheet.rules.length !== plan.count || !Object.isFrozen(sheet)) return;
  const rules = sheet.rules.map((rule, order): IndexedRule => Object.freeze({
    rule, sourceUrl: sheet.sourceUrl, order, origin: "ua", layer: rule.layer,
  }));
  const lookup = (order: number) => rules[order]!;
  const load = (groups: RuleGroups) => {
    const map = new Map<string, IndexedRule[]>();
    for (const [key, orders] of groups) {
      const bucket = orders.map(lookup);
      Object.freeze(bucket);
      map.set(key, bucket);
    }
    return map;
  };
  uaIndices.set(sheet, { plan, buckets: {
    byTag: load(plan.byTag), byId: load(plan.byId), byClass: load(plan.byClass),
    byAttribute: load(plan.byAttribute), universal: plan.universal.map(lookup),
  } });
}

function compileIndex(sheets: readonly StyleSheet[], origins?: readonly CascadeOrigin[]): RuleIndex;
function compileIndex(sheets: readonly StyleSheet[], origins: readonly CascadeOrigin[], capture: SelectorReferences): RuleIndex | undefined;
function compileIndex(sheets: readonly StyleSheet[], origins?: readonly CascadeOrigin[], capture?: SelectorReferences): RuleIndex | undefined {
  const ua = !capture && origins?.[0] === "ua" && sheets[0] ? uaIndices.get(sheets[0]) : undefined;
  const index = ua ? {
    byId: new Map(ua.buckets.byId), byTag: new Map(ua.buckets.byTag), byAttribute: new Map(ua.buckets.byAttribute),
    byClass: new Map(ua.buckets.byClass), universal: ua.buckets.universal.slice(),
  } : emptyBuckets();
  const byPseudo = new Map<IndexedPseudoElement, MutableIndex>();
  const remoteAttributes = new Map<string, Map<string, AttrConstraint>>();
  const styleAttributes = new Map<string, AttrConstraint>();
  let styleValueDependency = false;
  let readsAttribute = false;
  const references: SelectorReferences = capture ?? {
    attributes: new Set(ua?.plan.attributes), classes: new Set(ua?.plan.classes),
  };
  const remoteClasses = new Set<string>();
  const descendantKeys = new Set<string>();
  const siblingDescendantKeys = new Set<string>();
  let scopedDescendantDependency = false;
  let propertyRegistrations: Map<string, IndexedPropertyRegistration> | undefined;
  let keyframes: Map<string, IndexedKeyframes[]> | undefined;

  let order = ua?.plan.count ?? 0;
  for (let s = ua ? 1 : 0; s < sheets.length; s += 1) {
    const sheet = sheets[s];
    if (sheet === undefined) continue;
    const origin = origins?.[s] ?? "author";
    for (const definition of sheet.propertyRegistrations ?? []) {
      (propertyRegistrations ??= new Map()).set(definition.name, { definition, sourceUrl: sheet.sourceUrl });
    }
    for (const rule of sheet.keyframes ?? []) {
      readsAttribute ||= rule.frames.some(frame => frame.declarations.some(d => /attr\s*\(/i.test(d.value)));
      styleValueDependency ||= rule.frames.some(frame => frame.declarations.some(declaration => /\battr\(\s*(?:style\b|\\)/i.test(declaration.value)));
      const named = (keyframes ??= new Map<string, IndexedKeyframes[]>()).get(rule.name) ?? [];
      named.push({ rule, origin, sourceUrl: sheet.sourceUrl });
      keyframes.set(rule.name, named);
    }
    for (const rule of sheet.rules) {
      readsAttribute ||= rule.declarations.some(d => /attr\s*\(/i.test(d.value));
      styleValueDependency ||= rule.declarations.some(declaration => /\battr\(\s*(?:style\b|\\)/i.test(declaration.value));
      const indexed: IndexedRule = {
        rule,
        sourceUrl: sheet.sourceUrl,
        order: order++,
        origin,
        layer: rule.layer,
      };
      const compiled = compiledSelectors(rule);
      const subject = compiled.length === 1 && compiled[0]?.compounds.length === 1 ? compiled[0].compounds[0] : undefined;
      if (subject?.simple && !subject.slotted && !subject.part && !subject.pseudoElement) {
        if (subject.id !== null) references.attributes.add("id");
        for (const cls of subject.classes) references.classes.add(cls);
        pushToBucket(index, bucketKeyOf(subject), indexed);
        continue;
      }
      for (const selector of compiled) {
        if (selector === null) continue;
        collectRemoteAttributes(selector, false, remoteAttributes, remoteClasses, styleAttributes, references);
        for (const compound of selector.compounds) {
          if (!observesDescendant(compound)) continue;
          const relational = relationalSelectors(compound);
          if (observesScopedDescendant(compound) || relational.some((relative) => relative.compounds.some(observesDescendant) ||
                (relative.compounds.length > 2 && relative.combinators.some(isSiblingCombinator)))) {
            scopedDescendantDependency = true;
          }
          const key = bucketKeyOf(compound);
          const name = key.kind === "universal" ? "*" : `${key.kind}:${key.value}`;
          if (relational.some((relative) => relative.combinators.some(isSiblingCombinator))) {
            siblingDescendantKeys.add(name);
          }
          if (relational.some((relative) => !relative.combinators.some(isSiblingCombinator))) {
            descendantKeys.add(name);
          }
        }
      }
      fileRule(index, indexed, byPseudo);
    }
  }

  if (capture && (byPseudo.size || propertyRegistrations || keyframes || readsAttribute || styleValueDependency ||
      styleAttributes.size || remoteClasses.size || remoteAttributes.size || scopedDescendantDependency ||
      descendantKeys.size || siblingDescendantKeys.size)) return undefined;
  const classChanges = changedClasses(remoteClasses, references.classes);
  const attributeChangesRemoteMatch = (name: string, oldValue: string | null, newValue: string | null): boolean => {
    const checks = remoteAttributes.get(name);
    if (checks !== undefined) {
      for (const attr of checks.values()) {
        if (matchesAttributeValue(attr, oldValue) !== matchesAttributeValue(attr, newValue)) return true;
      }
    }
    if (name !== "class" || remoteClasses.size === 0) return false;
    return (classChanges(oldValue, newValue) & 1) !== 0;
  };
  const childChangesRemoteMatch = (dom: DomTree, parent: NodeId): boolean => {
    if (scopedDescendantDependency || descendantKeys.has("*") || siblingDescendantKeys.has("*")) return true;
    if (descendantKeys.size === 0 && siblingDescendantKeys.size === 0) return false;
    const couldMatch = (node: DomNode, keys: ReadonlySet<string>): boolean => {
      const id = node.attrs?.get("id");
      return (id !== undefined && keys.has(`id:${id}`)) ||
        (node.tag !== undefined && keys.has(`tag:${node.tag}`)) ||
        (node.attrs?.get("class")?.split(/[\t\n\f\r ]+/).some((token) => keys.has(`class:${token}`)) ?? false);
    };
    let node = dom.nodes.get(parent);
    while (node !== undefined) {
      if (couldMatch(node, descendantKeys) || couldMatch(node, siblingDescendantKeys)) return true;
      const above = node.parent === null ? undefined : dom.nodes.get(node.parent);
      if (siblingDescendantKeys.size !== 0 && above !== undefined) {
        for (const id of above.children) {
          const sibling = dom.nodes.get(id);
          if (sibling !== undefined && sibling !== node && couldMatch(sibling, siblingDescendantKeys)) return true;
        }
      }
      node = above;
    }
    return false;
  };
  const styleAttributeChangesMatch = (oldValue: string | null, newValue: string | null): boolean => styleValueDependency ||
    [...styleAttributes.values()].some(attribute => matchesAttributeValue(attribute, oldValue) !== matchesAttributeValue(attribute, newValue));
  const attributeReferenced = (name: string, oldValue: string | null, newValue: string | null): boolean => {
    if (readsAttribute || references.attributes.has(name)) return true;
    if (name !== "class" || !references.classes.size) return false;
    return (classChanges(oldValue, newValue) & 2) !== 0;
  };
  const classImpact = (before: string | null, after: string | null) => {
    if (remoteAttributes.has("class") && attributeChangesRemoteMatch("class", before, after)) return "remote";
    const changed = classChanges(before, after);
    if (changed & 1) return "remote";
    return changed & 2 || readsAttribute || references.attributes.has("class") ? "local" : "none";
  };
  const rowKey = compileRowKey(references, readsAttribute);
  return { ...index, byPseudo, propertyRegistrations, keyframes, rowKey, classImpact, attributeReferenced, attributeChangesRemoteMatch, styleAttributeChangesMatch, childChangesRemoteMatch };
}

function compileRowKey({ attributes, classes }: SelectorReferences, readsAttribute: boolean): RuleIndex["rowKey"] {
  const raw = readsAttribute || attributes.has("class");
  let codes: Map<string, number> | undefined;
  let recent: Map<string, number | string> | undefined;
  return node => {
    const attrs = node.attrs;
    const value = attrs?.get("class");
    if (attrs && attrs.size > (value === undefined ? 0 : 1)) {
      if (readsAttribute || attrs.size > 12) return null;
      for (const name of attrs.keys()) {
        if (name === "class") continue;
        if (attributes.has(name) || name !== "id" && !name.startsWith("data-") && !name.startsWith("aria-")) return null;
      }
    }
    if (raw || !value) return value;
    if (value.length > 256) return null;
    if (!/[\t\n\f\r ]/.test(value)) return classes.has(value) ? value : undefined;
    const prior = recent?.get(value);
    if (prior !== undefined) return prior;
    let code: string | number;
    if (classes.size <= 30) {
      if (!codes) {
        codes = new Map();
        for (const token of classes) codes.set(token, 1 << codes.size);
      }
      let mask = 0;
      for (const token of value.split(/[\t\n\f\r ]+/)) mask |= codes.get(token) ?? 0;
      code = mask;
    } else {
      code = value.split(/[\t\n\f\r ]+/).filter(token => classes.has(token)).sort().join(" ");
    }
    if ((recent?.size ?? 0) < 128) (recent ??= new Map()).set(value, code);
    return code;
  };
}

/**
 * File a rule into a bucket per selector-list entry. A rule with selectors
 * targeting different keys (e.g. `div, .foo`) is filed into several buckets so
 * the candidate set remains a superset of all rules that could match; the
 * per-bucket de-dup keeps it out of the same bucket twice (e.g. `.a, .a`).
 */
function fileRule(index: MutableIndex, indexed: IndexedRule, byPseudo: Map<IndexedPseudoElement, MutableIndex>): void {
  const seenBuckets = new Set<string>(); // bucket tags this rule already joined.
  for (const complex of compiledSelectors(indexed.rule)) {
    if (complex === null) continue;
    const subject = complex.compounds.at(-1);
    if (subject === undefined) continue;
    const pseudo = subject.pseudoElement;
    for (const key of subjectKeys(subject)) {
      const keyTag = key.kind === "universal" ? "u" : `${key.kind}:${key.value}`;
      if (!seenBuckets.has(keyTag)) {
        seenBuckets.add(keyTag);
        pushToBucket(index, key, indexed);
      }
      if (pseudo === undefined) continue;
      const dedupTag = `${pseudo}:${keyTag}`;
      if (seenBuckets.has(dedupTag)) continue;
      seenBuckets.add(dedupTag);
      const existing = byPseudo.get(pseudo);
      const buckets = existing ?? emptyBuckets();
      if (existing === undefined) byPseudo.set(pseudo, buckets);
      pushToBucket(buckets, key, indexed);
    }
  }
}

/** A bucket choice: the bucket kind plus its key (absent for `universal`). */
type BucketKey =
  | { readonly kind: "id"; readonly value: string }
  | { readonly kind: "class"; readonly value: string }
  | { readonly kind: "tag"; readonly value: string }
  | { readonly kind: "attribute"; readonly value: string }
  | { readonly kind: "universal" };

const UNIVERSAL_KEY: BucketKey = { kind: "universal" };

function subjectKeys(subject: CompoundSelector): readonly BucketKey[] {
  const key = bucketKeyOf(subject);
  if (key.kind !== "universal" || subject.slotted !== null || subject.part !== null) return [key];
  const attribute = subject.attributes[0];
  if (attribute) return [{ kind: "attribute", value: attribute.name }];
  for (const alternatives of subject.alternatives ?? []) {
    if (!alternatives.length || alternatives.length > 32) continue;
    const keys = alternatives.map(selector => bucketKeyOf(selector.compounds.at(-1)!));
    if (keys.every(candidate => candidate.kind !== "universal")) return keys;
  }
  return [key];
}

/**
 * Choose the single bucket for a rightmost compound: id > class > tag, else
 * universal. The chosen key is a NECESSARY condition for the compound to match
 * (an element lacking that id/class/tag cannot satisfy the compound), so the
 * candidate superset property — and hence brute-force equivalence — holds.
 */
function bucketKeyOf(compound: CompoundSelector): BucketKey {
  // `::slotted()` styles the assigned element, so the necessary key is the
  // argument, not the slot's type. `::part()` has no id/class/tag on the part.
  if (compound.slotted !== null) return bucketKeyOf(compound.slotted);
  if (compound.part !== null) return UNIVERSAL_KEY;
  if (compound.id !== null) {
    return { kind: "id", value: compound.id };
  }
  if (compound.classes.length > 0) {
    // Any class is a necessary condition; the first is a stable choice.
    return { kind: "class", value: compound.classes[0] as string };
  }
  if (compound.tag !== null) {
    return { kind: "tag", value: compound.tag.toLowerCase() };
  }
  // Universal `*` or a compound that is only pseudo-classes (e.g. `:root`):
  // no id/class/tag key is necessary, so it must be a universal candidate.
  return UNIVERSAL_KEY;
}

/** Append `indexed` to the bucket named by `key`. */
function pushToBucket(index: MutableIndex, key: BucketKey, indexed: IndexedRule): void {
  if (key.kind === "universal") {
    index.universal.push(indexed);
    return;
  }
  const map = key.kind === "id" ? index.byId : key.kind === "class" ? index.byClass :
    key.kind === "attribute" ? index.byAttribute : index.byTag;
  const bucket = map.get(key.value);
  if (bucket === undefined) {
    map.set(key.value, [indexed]);
  } else if (Object.isFrozen(bucket)) {
    map.set(key.value, [...bucket, indexed]);
  } else {
    bucket.push(indexed);
  }
}

// ---------------------------------------------------------------------------
// Matching — the SOLE entry point (design.md §8.3; Req 4.1, 4.2).
// ---------------------------------------------------------------------------

/**
 * Gather the candidate rules for `node` from the index buckets WITHOUT
 * verifying them: `byTag[tag] ∪ universal ∪ byId[id] ∪ byClass[each class]`,
 * de-duplicated and returned in document order. Exposed so the complexity
 * invariant (Req 4.4 — candidates are drawn only from a node's buckets, never
 * the whole rule table) is directly testable.
 */
export function candidateRulesFor(index: RuleIndex, dom: DomTree, node: NodeId): StyleRule[] {
  return collectCandidates(index, dom, node).map((c) => c.rule);
}

/**
 * Match the rules that apply to `node`, routed EXCLUSIVELY through the index
 * (design.md §8.3; Req 4.1, 4.2). Only candidate-bucket rules are verified
 * (Req 4.4); the returned set equals an exhaustive scan's (Req 4.3), in
 * document order.
 *
 * @param index the rule index built from the cascade's stylesheets.
 * @param dom the frozen DomTree IR.
 * @param node the node whose matching rules are requested.
 * @returns the matching rules, in global document order.
 */
export function matchRulesFor(index: RuleIndex, dom: DomTree, node: NodeId): StyleRule[] {
  return matchRulesForIndexed(index, dom, node).map((m) => m.rule);
}

/**
 * Like {@link matchRulesFor} but returns the full {@link IndexedRule} (with
 * origin) so the cascade can apply origin-aware sorting (CSS Cascade 4 §6.3).
 */
export function siblingMatchPattern(index: RuleIndex, dom: DomTree, element: DomNode):
    ((node: DomNode, position?: number) => number) | undefined {
  if (hasPseudoCandidates(index, element)) return;
  const candidates = collectCandidates(index, dom, element.id);
  if (candidates.length > 32) return;
  const tests: NthConstraint[] = [];
  for (const candidate of candidates) {
    for (const selector of compiledSelectors(candidate.rule)) {
      if (!selector) continue;
      const subject = selector.compounds.at(-1);
      const relation = selector.combinators.at(-1);
      if (!subject?.simple || subject.slotted || subject.part || subject.pseudoElement ||
          relation === "next-sibling" || relation === "subsequent-sibling") return;
      for (const nth of subject.nth) {
        if (tests.length >= 6) return;
        tests.push(nth);
      }
    }
  }
  if (!tests.length) return () => 0;
  if (element.parent !== null && tests.every(test => test.axis === "child" || test.axis === "last-child")) {
    const children = dom.nodes.get(element.parent)?.children;
    const ranks = children && siblingRanks(dom, children);
    if (ranks) {
      const count = ranks.elements.length;
      const single = tests.length === 1 ? tests[0] : undefined;
      let period = 1;
      for (const { a, b } of tests) {
        if (a <= 0 || b > a || period * a > 128) { period = 0; break; }
        period *= a;
      }
      const mask = (pos: number) => {
        let bits = 0;
        for (const test of tests) bits = (bits << 1) | Number(nthAt(test, test.axis === "last-child" ? count - pos : pos + 1));
        return bits;
      };
      const cycle = !single && period && count >= period * 2 ? Uint8Array.from({ length: period }, (_, pos) => mask(pos)) : undefined;
      return (node, position) => {
        const pos = position !== undefined && ranks.elements[position] === node.id ? position : ranks.position.get(node.id);
        if (pos === undefined) return 0;
        if (single) return Number(nthAt(single, single.axis === "last-child" ? count - pos : pos + 1));
        return cycle ? cycle[pos % period]! : mask(pos);
      };
    }
  }
  if (tests.length === 1) return node => Number(matchesNth(tests[0]!, node, dom));
  return node => {
    let bits = 0;
    for (const test of tests) bits = (bits << 1) | Number(matchesNth(test, node, dom));
    return bits;
  };
}

export function compileHeightSwitch(index: RuleIndex, dom: DomTree, element: DomNode) {
  const base = element.attrs?.get("class");
  if (!base || element.attrs?.size !== 1 || base.length > 64 || /[\t\n\f\r ]/.test(base)) return;
  let change: { key: string | number; rule: IndexedRule; row: DomNode } | undefined;
  const candidates = collectCandidates(index, dom, element.id);
  if (candidates.length > 32) return;
  for (const candidate of candidates) {
    const selectors = compiledSelectors(candidate.rule);
    for (const selector of selectors) {
      if (!selector) continue;
      const subject = selector.compounds.at(-1)!;
      if (selector.combinators.some(link => link !== "child" && link !== "descendant") ||
          selector.compounds.some(part => !part.simple || part.slotted || part.part || part.pseudoElement)) return;
      if (subject.classes.every(name => name === base)) continue;
      const extra = subject.classes[1];
      if (change || !extra || /[\t\n\f\r ]/.test(extra) || subject.classes.length !== 2 || subject.classes[0] !== base ||
          subject.nth.length || selectors.length !== 1 || index.byClass.has(extra) ||
          candidate.origin !== "author" || candidate.treeScope !== undefined || candidate.layer ||
          candidate.rule.declarations.length !== 1 || candidate.rule.declarations[0]!.property !== "height") return;
      const compounds = selector.compounds.slice();
      compounds[compounds.length - 1] = { ...subject, classes: [base] };
      if (!matchFrom({ ...selector, compounds }, compounds.length - 1, dom, element.id)) return;
      const classes = base + " " + extra;
      if (index.classImpact(base, classes) !== "local") return;
      const row = { ...element, attrs: new Map([["class", classes]]) };
      if (hasPseudoCandidates(index, row)) return;
      const key = index.rowKey(row);
      if (key == null || key === base) return;
      change = { key, rule: candidate, row };
    }
  }
  return change;
}

const rowSelectorSets = new WeakMap<readonly IndexedRule[], boolean>();

export function matchesByAncestry(index: RuleIndex, dom: DomTree, node: NodeId): boolean {
  const rules = collectCandidates(index, dom, node);
  if (rules.length > 32) return false;
  const known = rowSelectorSets.get(rules);
  if (known !== undefined) return known;
  const simple = rules.every(candidate => compiledSelectors(candidate.rule).every(selector => !selector ||
    selector.combinators.every(relation => relation === "child" || relation === "descendant") &&
    selector.compounds.every(part => part.simple && !part.nth.length && !part.slotted && !part.part && !part.pseudoElement)));
  rowSelectorSets.set(rules, simple);
  return simple;
}

const tagMatches = new WeakMap<RuleIndex, Map<string, readonly IndexedRule[] | null>>();

function subjectKey(element: DomNode): string | undefined {
  const tag = element.tag;
  if (!tag || tag.length > 64 || tag.includes(" ")) return;
  const attrs = element.attrs;
  if (!attrs?.size) return tag;
  const link = tag === "a" && attrs.has("href");
  const classes = attrs.get("class");
  if (attrs.size !== Number(link) + Number(classes !== undefined)) return;
  if (classes === undefined) return tag + " href";
  if (classes.length <= 128) return tag + (link ? " href." : " .") + classes;
  return;
}

export function hasPseudoCandidates(index: RuleIndex, element: DomNode): boolean {
  if (!index.byPseudo.size) return false;
  const attrs = element.attrs;
  for (const bucket of index.byPseudo.values()) {
    if (bucket.universal.length || element.tag && bucket.byTag.has(element.tag.toLowerCase())) return true;
    if (!attrs?.size) continue;
    if (bucket.byId.size) {
      const id = attrs.get("id");
      if (id !== undefined && bucket.byId.has(id)) return true;
    }
    if (bucket.byAttribute.size) {
      for (const key of attrs.keys()) if (bucket.byAttribute.has(key)) return true;
    }
    if (bucket.byClass.size) {
      const classes = attrs.get("class");
      if (classes && (bucket.byClass.has(classes) || /[\t\n\f\r ]/.test(classes))) return true;
    }
  }
  return false;
}

export function staticSubjectKey(index: RuleIndex, element: DomNode): string | undefined {
  const key = subjectKey(element);
  return key && tagMatches.get(index)?.get(key) && !hasPseudoCandidates(index, element) ? key : undefined;
}

function dependsOnlyOnElement(candidate: IndexedRule): boolean {
  for (const selector of compiledSelectors(candidate.rule)) {
    if (!selector) continue;
    const subject = selector.compounds[0];
    if (selector.compounds.length !== 1 || !subject || subject.nth.length ||
        subject.slotted || subject.part || subject.pseudoElement) return false;
    if (!subject.simple && (subject.attributes.length || subject.languages.length || subject.not.length ||
        subject.alternatives?.length || subject.has.length || subject.host.length || subject.hostContext.length ||
        subject.pseudoClasses.some(name => name !== "link" && name !== "any-link"))) return false;
  }
  return true;
}

export function matchRulesForIndexed(index: RuleIndex, dom: DomTree, node: NodeId): readonly IndexedRule[] {
  const element = dom.nodes.get(node);
  const tag = element?.kind === "element" && elementNamespaceOf(element) === HTML_NAMESPACE
    ? subjectKey(element) : undefined;
  let byTag = tag ? tagMatches.get(index) : undefined;
  const prior = tag && byTag?.get(tag);
  if (prior) return prior;
  const candidates = collectCandidates(index, dom, node);
  let matched: IndexedRule[] | undefined;
  const search: AncestorSearch | undefined = candidates.length >= 8 ? { scans: 0 } : undefined;
  for (let i = 0; i < candidates.length; i++) {
    const candidate = candidates[i]!;
    if (matchesIndexed(candidate.rule, dom, node, search)) matched?.push(candidate);
    else if (!matched) matched = candidates.slice(0, i);
  }
  const result = matched ?? candidates;
  if (tag && prior === undefined && (byTag?.size ?? 0) < 96) {
    if (!byTag) tagMatches.set(index, byTag = new Map<string, readonly IndexedRule[] | null>());
    byTag.set(tag, candidates.length <= 32 && candidates.every(dependsOnlyOnElement) ? result : null);
  }
  return result;
}

/** A pseudo-element the index can name without applying it to the element. */
export type IndexedPseudoElement = "first-letter" | "first-line" | "before" | "after" | "marker" | "placeholder";

/**
 * Rules whose subject is `::before` / `::after` / `::first-letter` /
 * `::first-line` (or the legacy single-colon form) and whose element compound
 * matches `node`. Element matching ({@link matchRulesFor}) never returns
 * these — a `p::before` declaration must not become the paragraph's own style.
 */
export function matchPseudoRules(
  index: RuleIndex,
  dom: DomTree,
  node: NodeId,
  pseudo: IndexedPseudoElement,
): readonly IndexedRule[] {
  const buckets = index.byPseudo.get(pseudo);
  if (buckets === undefined) return [];
  const candidates = collectCandidates(buckets, dom, node);
  const matched: IndexedRule[] = [];
  for (const candidate of candidates) {
    if (ruleMatchesPseudo(candidate.rule, dom, node, pseudo)) {
      matched.push(candidate);
    }
  }
  return matched;
}

/**
 * Reference matcher: an exhaustive scan of EVERY rule in document order (no
 * index). Used only by the equivalence property (task 5.4 / Req 4.3) and tests
 * to prove `matchRulesFor` returns the same set — never by the cascade itself.
 *
 * @param sheets the frozen StyleSheet IR list, in cascade (document) order.
 * @param dom the frozen DomTree IR.
 * @param node the node whose matching rules are requested.
 * @returns the matching rules, in global document order.
 */
export function matchRulesByScan(
  sheets: readonly StyleSheet[],
  dom: DomTree,
  node: NodeId,
): StyleRule[] {
  const matched: StyleRule[] = [];
  for (const sheet of sheets) {
    for (const rule of sheet.rules) {
      if (ruleMatches(rule, dom, node)) {
        matched.push(rule);
      }
    }
  }
  return matched;
}

type RuleBucket = readonly IndexedRule[];
const bucketPairs = new WeakMap<RuleBuckets, {
  readonly pairs: WeakMap<RuleBucket, WeakMap<RuleBucket, RuleBucket>>;
  cost: number;
}>();

function combinedBucket(index: RuleBuckets, left: RuleBucket, right: RuleBucket): RuleBucket | undefined {
  if (left.length + right.length > 128) return;
  let cache = bucketPairs.get(index);
  if (!cache) bucketPairs.set(index, cache = { pairs: new WeakMap(), cost: 0 });
  let pairs = cache.pairs.get(left);
  const hit = pairs?.get(right);
  if (hit) return hit;
  if (cache.cost >= 8192) return;
  const merged: IndexedRule[] = [];
  for (let i = 0, j = 0; i < left.length || j < right.length;) {
    const a = left[i], b = right[j];
    if (!b || a && a.order <= b.order) {
      merged.push(a!);
      if (a?.order === b?.order) j++;
      i++;
    } else merged.push(right[j++]!);
  }
  if (!pairs) cache.pairs.set(left, pairs = new WeakMap());
  pairs.set(right, merged);
  cache.cost += merged.length + 8;
  return merged;
}

/**
 * Collect a node's candidate rules from the index buckets, de-duplicated by
 * global order (a rule filed into several of the node's buckets appears once).
 * `universal` is always included; id/class/tag buckets are consulted only for
 * an element node.
 */
function collectCandidates(index: RuleBuckets, dom: DomTree, node: NodeId): readonly IndexedRule[] {
  const element = dom.nodes.get(node);
  if (element?.kind !== "element") return index.universal;
  const tag = element.tag;
  const raw = element.attrs?.get("class");
  if (!tag || !raw || raw.length > 128 || element.attrs?.size !== 1) return elementCandidates(index, dom, element);
  let byTag = classBuckets.get(index);
  const classes = byTag?.get(tag);
  const hit = classes?.get(raw);
  if (hit) return hit;
  let found: RuleBucket | undefined;
  if (classes) {
    const split = classPairSeparator(raw);
    if (split > 0) {
      const base = classes.get(raw.slice(0, split));
      if (base) {
        const extra = index.byClass.get(raw.slice(split + 1));
        found = !extra?.length ? base : !base.length ? extra : combinedBucket(index, base, extra);
      }
    }
  }
  found ??= elementCandidates(index, dom, element);
  if (found.length <= 64 && (classes?.size ?? 0) < 16 && (classes || (byTag?.size ?? 0) < 16)) {
    if (!byTag) classBuckets.set(index, byTag = new Map<string, Map<string, RuleBucket>>());
    if (classes) classes.set(raw, found);
    else byTag.set(tag, new Map([[raw, found]]));
  }
  return found;
}

const classBuckets = new WeakMap<RuleBuckets, Map<string, Map<string, RuleBucket>>>();

function classPairSeparator(raw: string): number {
  if (raw.length > 128) return -1;
  const at = raw.indexOf(" ");
  return at > 0 && at < raw.length - 1 && raw.indexOf(" ", at + 1) === -1 && !/[\t\n\f\r]/.test(raw) ? at : -1;
}

function elementCandidates(index: RuleBuckets, dom: DomTree, domNode: DomNode): RuleBucket {
  let single = index.universal;
  let byOrder: Map<number, IndexedRule> | undefined;
  const addBucket = (bucket: readonly IndexedRule[] | undefined): void => {
    if (!bucket?.length) return;
    if (!single.length) {
      single = bucket;
      return;
    }
    if (!byOrder) {
      const merged = combinedBucket(index, single, bucket);
      if (merged) {
        single = merged;
        return;
      }
      byOrder = new Map();
      for (const indexed of single) byOrder.set(indexed.order, indexed);
    }
    for (const indexed of bucket) byOrder.set(indexed.order, indexed);
  };

  if (domNode.tag !== undefined) addBucket(index.byTag.get(domNode.tag.toLowerCase()));
  const id = getAttr(domNode, "id");
  if (id !== null) addBucket(index.byId.get(id));
  const attrs = domNode.attrs;
  if (attrs?.size && index.byAttribute.size) {
    if (attrs.size < index.byAttribute.size) {
      for (const name of attrs.keys()) addBucket(index.byAttribute.get(name));
    } else {
      for (const [name, bucket] of index.byAttribute) if (attrs.has(name)) addBucket(bucket);
    }
  }
  const raw = getAttr(domNode, "class");
  if (raw) {
    if (!/[\t\n\f\r ]/.test(raw)) addBucket(index.byClass.get(raw));
    else {
      const split = classPairSeparator(raw);
      if (split < 0) {
        for (const cls of classListOf(domNode, dom)) addBucket(index.byClass.get(cls));
      } else {
        const first = raw.slice(0, split);
        const second = raw.slice(split + 1);
        addBucket(index.byClass.get(first));
        if (first !== second) addBucket(index.byClass.get(second));
      }
    }
  }

  return byOrder ? [...byOrder.values()].sort((a, b) => a.order - b.order) : single;
}

// ---------------------------------------------------------------------------
// Selector verification (the candidate-by-candidate check).
// ---------------------------------------------------------------------------

/** Does any selector in `rule`'s selector list match `node`? */
export function ruleMatches(rule: StyleRule, dom: DomTree, node: NodeId): boolean {
  return matchesIndexed(rule, dom, node);
}

interface AncestorSearch {
  scans: number;
  classes?: Set<string>;
  ids?: Set<string>;
}

interface SubjectSelectors {
  other: ComplexSelector[];
  tags: Map<string, ComplexSelector[]>;
}

const subjectsByRule = new WeakMap<StyleRule, SubjectSelectors>();

function subjectSelectors(rule: StyleRule, selectors: readonly (ComplexSelector | null)[]): SubjectSelectors {
  const existing = subjectsByRule.get(rule);
  if (existing) return existing;
  const result: SubjectSelectors = { other: [], tags: new Map() };
  for (const selector of selectors) {
    if (!selector) continue;
    const subject = selector.compounds.at(-1);
    if (!subject || subject.pseudoElement !== undefined) continue;
    if (subject.tag === null || subject.slotted !== null) {
      result.other.push(selector);
      continue;
    }
    const tag = subject.tag.toLowerCase();
    let list = result.tags.get(tag);
    if (!list) result.tags.set(tag, list = []);
    list.push(selector);
  }
  subjectsByRule.set(rule, result);
  return result;
}

function matchesClassChain(chain: readonly string[], dom: DomTree, id: NodeId, row?: DomNode): boolean {
  let current = dom.nodes.get(id);
  let next = chain.length - 1;
  while (current) {
    const token = chain[next]!;
    const value = current.kind === "element" && current.attrs?.get("class");
    if (value && (value === token || value.length > token.length && classListOf(current, dom).has(token))) {
      if (--next < 0) return true;
    } else if (next === chain.length - 1) return false;
    current = current.parent === null ? undefined : current.parent === row?.id ? row : dom.nodes.get(current.parent);
  }
  return false;
}

export function matchProjectedChild(index: RuleIndex, dom: DomTree, row: DomNode, child: DomNode) {
  const candidates = collectCandidates(index, dom, child.id);
  if (candidates.length > 16 || child.parent !== row.id) return;
  const matches: IndexedRule[] = [];
  for (const candidate of candidates) {
    let found = false;
    for (const selector of compiledSelectors(candidate.rule)) {
      if (!selector) continue;
      if (selector.classChain) {
        if (matchesClassChain(selector.classChain, dom, child.id, row)) found = true;
      } else {
        const subject = selector.compounds[0]!;
        if (selector.compounds.length !== 1 || !subject.simple || subject.nth.length ||
            subject.pseudoElement || subject.part || subject.slotted) return;
        if (matchesCompound(subject, child, dom)) found = true;
      }
    }
    if (found) matches.push(candidate);
  }
  return matches;
}

function matchesIndexed(rule: StyleRule, dom: DomTree, node: NodeId, search?: AncestorSearch): boolean {
  let selectors = compiledSelectors(rule);
  if (selectors.length === 1 && selectors[0]?.classChain) return matchesClassChain(selectors[0].classChain, dom, node);
  if (selectors.length >= 6) {
    const subjects = subjectSelectors(rule, selectors);
    const tag = dom.nodes.get(node)?.tag;
    const typed = tag && subjects.tags.get(tag.toLowerCase());
    if (typed) {
      for (const selector of typed) {
        if (matchFrom(selector, selector.compounds.length - 1, dom, node, undefined, undefined, search)) return true;
      }
    }
    selectors = subjects.other;
  }
  for (const selector of selectors) {
    if (selector !== null && matchFrom(selector, selector.compounds.length - 1, dom, node, undefined, undefined, search)) {
      return true;
    }
  }
  return false;
}

export function selectorListMatcher(text: string): (dom: DomTree, node: NodeId) => boolean {
  const rule: StyleRule = {
    selector: splitCssAtTopLevel(text, ",").map(selector => ({ text: selector.trim() })),
    declarations: [],
    specificity: [0, 0, 0],
    order: 0,
  };
  if (compiledSelectors(rule).some(selector => selector === null)) return () => false;
  return (dom, id) => ruleMatches(rule, dom, id);
}

/** Does any selector apply `pseudo` to `node` (the element compound matches, the pseudo does not restyle it)? */
function ruleMatchesPseudo(
  rule: StyleRule,
  dom: DomTree,
  node: NodeId,
  pseudo: IndexedPseudoElement,
): boolean {
  for (const complex of compiledSelectors(rule)) {
    if (complex === null) continue;
    const subject = complex.compounds[complex.compounds.length - 1];
    if (subject?.pseudoElement !== pseudo) continue;
    if (matchFrom(complex, complex.compounds.length - 1, dom, node, pseudo)) return true;
  }
  return false;
}

/** A compound selector: optional type plus id / class / pseudo / attribute constraints. */
interface CompoundSelector {
  readonly simple?: boolean;
  readonly htmlTag?: string;
  readonly tag: string | null;
  readonly namespace?: string | null;
  readonly id: string | null;
  readonly classes: readonly string[];
  readonly pseudoClasses: readonly SupportedPseudoClass[];
  readonly languages: readonly (readonly string[])[];
  readonly attributes: readonly AttrConstraint[];
  readonly nth: readonly NthConstraint[];
  /** `:not(...)` negations — each an inner compound that must NOT match. */
  readonly not: readonly ComplexSelector[];
  readonly alternatives?: readonly (readonly ComplexSelector[])[];
  readonly alternativeTags?: ReadonlySet<string> | undefined;
  /** `:has(...)` relative selectors — each an inner complex that MUST match a descendant. */
  readonly has: readonly (readonly ComplexSelector[])[];
  /** `:host` markers (CSS Scoping §4): each entry is `null` for bare `:host` or
   * the compound inside `:host(<compound>)`. Matches only shadow hosts. */
  readonly host: readonly (CompoundSelector | null)[];
  /** `:host-context(<compound>)` — the host, or one of its ancestors, matches. */
  readonly hostContext: readonly CompoundSelector[];
  /** Argument of `::slotted()`. The rest of this compound matches the slot. */
  readonly slotted: CompoundSelector | null;
  /** Ident of `::part()`. The rest of this compound matches the exposing host.
   * Applied from the parent scope, not by ordinary in-shadow matching. */
  readonly part: string | null;
  /**
   * A trailing `::first-letter` / `::first-line` (or the legacy one-colon form).
   * Present ⇒ this compound does not match an element; {@link matchPseudoRules}
   * is what accepts it.
   */
  readonly pseudoElement?: IndexedPseudoElement;
}

/** A parsed complex selector: compounds left→right, with the linking combinators. */
interface ComplexSelector {
  /** Compounds in DOM-ancestor order (index 0 is the leftmost). */
  readonly compounds: readonly CompoundSelector[];
  /** `combinators[k]` links `compounds[k]` to `compounds[k + 1]`. */
  readonly combinators: readonly Combinator[];
  readonly descendantChain?: boolean;
  readonly classChain?: readonly string[] | undefined;
}

function observesDescendant(compound: CompoundSelector): boolean {
  return compound.has.length > 0 || compound.not.some((selector) => selector.compounds.some(observesDescendant)) || observesScopedDescendant(compound);
}

function observesScopedDescendant(compound: CompoundSelector): boolean {
  return compound.not.some((selector) => selector.compounds.some(observesScopedDescendant)) || compound.host.some((host) => host !== null && observesDescendant(host)) ||
    compound.hostContext.some(observesDescendant) ||
    (compound.slotted !== null && observesDescendant(compound.slotted)) ||
    (compound.alternatives?.some((group) => group.some((selector) => selector.compounds.some(observesDescendant))) ?? false);
}

function relationalSelectors(compound: CompoundSelector): readonly ComplexSelector[] {
  return [...compound.has.flat(), ...compound.not.flatMap((selector) => selector.compounds.flatMap(relationalSelectors))];
}

interface SelectorReferences {
  attributes: Set<string>;
  classes: Set<string>;
}

function collectRemoteAttributes(
  selector: ComplexSelector,
  remote: boolean,
  attributes: Map<string, Map<string, AttrConstraint>>,
  classes: Set<string>,
  styleAttributes: Map<string, AttrConstraint>,
  references: SelectorReferences,
): void {
  let crossesSubtree = remote || selector.compounds.some((compound) => compound.slotted !== null || compound.part !== null);
  for (let i = selector.compounds.length - 1; i >= 0; i -= 1) {
    const combinator = selector.combinators[i];
    if (combinator === "next-sibling" || combinator === "subsequent-sibling") crossesSubtree = true;
    collectCompoundAttributes(selector.compounds[i]!, crossesSubtree, attributes, classes, styleAttributes, references);
  }
}

function collectCompoundAttributes(
  compound: CompoundSelector,
  remote: boolean,
  attributes: Map<string, Map<string, AttrConstraint>>,
  classes: Set<string>,
  styleAttributes: Map<string, AttrConstraint>,
  references: SelectorReferences,
): void {
  if (compound.id !== null || compound.pseudoClasses.includes("target")) references.attributes.add("id");
  for (const token of compound.classes) references.classes.add(token);
  for (const attr of compound.attributes) {
    const name = attr.name.toLowerCase();
    references.attributes.add(name);
    if (!remote && name !== "style") continue;
    const key = JSON.stringify([attr.op, attr.value, attr.ci]);
    if (name === "style") styleAttributes.set(key, attr);
    if (remote) {
      let checks = attributes.get(name);
      if (checks === undefined) {
        checks = new Map();
        attributes.set(name, checks);
      }
      checks.set(key, attr);
    }
  }
  if (remote) for (const token of compound.classes) classes.add(token);
  for (const inner of compound.not) collectRemoteAttributes(inner, remote, attributes, classes, styleAttributes, references);
  for (const group of compound.alternatives ?? []) {
    for (const selector of group) collectRemoteAttributes(selector, remote, attributes, classes, styleAttributes, references);
  }
  for (const group of compound.has) {
    for (const selector of group) collectRemoteAttributes(selector, true, attributes, classes, styleAttributes, references);
  }
  for (const inner of compound.host) {
    if (inner !== null) collectCompoundAttributes(inner, remote, attributes, classes, styleAttributes, references);
  }
  for (const inner of compound.hostContext) collectCompoundAttributes(inner, remote, attributes, classes, styleAttributes, references);
  if (compound.slotted !== null) collectCompoundAttributes(compound.slotted, true, attributes, classes, styleAttributes, references);
}

type Combinator = "descendant" | "child" | "next-sibling" | "subsequent-sibling";

function isSiblingCombinator(combinator: Combinator): boolean {
  return combinator === "next-sibling" || combinator === "subsequent-sibling";
}

/**
 * Backtracking right-to-left match: `compounds[index]` must match `node`, then
 * the combinator to its left constrains an ancestor (descendant: any ancestor;
 * child: the direct parent).
 */
function matchFrom(
  complex: ComplexSelector,
  index: number,
  dom: DomTree,
  node: NodeId,
  acceptPseudo?: IndexedPseudoElement,
  relativeScope?: NodeId,
  search?: AncestorSearch,
): boolean {
  const domNode = dom.nodes.get(node);
  const compound = complex.compounds[index];
  const accepting =
    acceptPseudo !== undefined && index === complex.compounds.length - 1 ? acceptPseudo : undefined;
  if (
    domNode === undefined ||
    compound === undefined ||
    !matchesCompound(compound, domNode, dom, accepting)
  ) {
    return false;
  }
  if (index === 0) {
    return relativeScope === undefined || node === relativeScope;
  }

  const combinator = complex.combinators[index - 1];
  // A shadow root is featureless: `:host > span` and `:host-context(.x) > span`
  // see the host as the parent of the shadow root's children (CSS Scoping).
  const parentId =
    combinator === "child" ? featurelessParent(dom, domNode) : domNode.parent;
  if (parentId === null) {
    return false; // nothing to the left to match the remaining compounds.
  }

  if (combinator === "child") {
    return matchFrom(complex, index - 1, dom, parentId, undefined, relativeScope);
  }

  if (combinator === "next-sibling" || combinator === "subsequent-sibling") {
    const siblings = dom.nodes.get(parentId)?.children;
    if (!siblings) return false;
    const ranks = siblingRanks(dom, siblings);
    const elements = ranks?.elements ?? siblings;
    const at = ranks ? ranks.position.get(node) ?? -1 : siblings.indexOf(node);
    for (let j = at - 1; j >= 0; j--) {
      const sibling = elements[j]!;
      if (!ranks && dom.nodes.get(sibling)?.kind !== "element") continue;
      if (matchFrom(complex, index - 1, dom, sibling, undefined, relativeScope)) return true;
      if (combinator === "next-sibling") break;
    }
    return false;
  }

  // Descendant: try every ancestor until one satisfies the remaining prefix.
  const required = complex.compounds[index - 1]!;
  if (search && !required.slotted && (required.id !== null || required.classes.length) && ++search.scans >= 4) {
    if (!search.classes) {
      search.classes = new Set();
      search.ids = new Set();
      let parent = dom.nodes.get(parentId);
      while (parent) {
        const id = getAttr(parent, "id");
        if (id !== null) search.ids.add(id);
        for (const cls of classListOf(parent, dom)) search.classes.add(cls);
        parent = parent.parent === null ? undefined : dom.nodes.get(parent.parent);
      }
    }
    if (required.id !== null && !search.ids!.has(required.id)) return false;
    for (const cls of required.classes) if (!search.classes.has(cls)) return false;
  }
  let ancestorId: NodeId | null = parentId;
  if (complex.descendantChain && relativeScope === undefined) {
    let remaining = index;
    while (ancestorId !== null) {
      const ancestor = dom.nodes.get(ancestorId);
      if (!ancestor) return false;
      if (matchesCompound(complex.compounds[remaining - 1]!, ancestor, dom) && --remaining === 0) return true;
      ancestorId = ancestor.parent;
    }
    return false;
  }
  const first = index === 1 ? complex.compounds[0] : undefined;
  while (ancestorId !== null) {
    const ancestor = dom.nodes.get(ancestorId);
    if (ancestor === undefined) return false;
    if (first !== undefined
      ? (relativeScope === undefined || ancestorId === relativeScope) && matchesCompound(first, ancestor, dom)
      : matchFrom(complex, index - 1, dom, ancestorId, undefined, relativeScope)) return true;
    ancestorId = ancestor.parent;
  }
  return false;
}

/** Parent for the child combinator: skip a featureless `#shadow-root`. */
function featurelessParent(dom: DomTree, node: DomNode): NodeId | null {
  const parentId = node.parent;
  if (parentId === null) return null;
  const parent = dom.nodes.get(parentId);
  if (parent?.tag === "#shadow-root") return parent.parent;
  return parentId;
}

/** The enclosing `#shadow-root`, if `id` is inside a shadow tree. */
function enclosingShadowId(dom: DomTree, id: NodeId): NodeId | undefined {
  let cur: NodeId | null = dom.nodes.get(id)?.parent ?? null;
  while (cur !== null) {
    const n = dom.nodes.get(cur);
    if (n === undefined) return undefined;
    if (n.tag === "#shadow-root") return cur;
    cur = n.parent;
  }
  return undefined;
}

/**
 * Slots whose flattened assigned nodes include `nodeId`: the direct slot,
 * then each outer slot that slot is itself assigned to.
 */
function slotsAssigning(dom: DomTree, nodeId: NodeId): NodeId[] {
  const out: NodeId[] = [];
  const seen = new Set<NodeId>();
  let current = directlyAssignedSlot(dom, nodeId);
  while (current !== undefined && !seen.has(current)) {
    seen.add(current);
    out.push(current);
    current = directlyAssignedSlot(dom, current);
  }
  return out;
}

/** A `part` token list (`part="a b"`). */
function partTokens(node: DomNode): string[] {
  return (node.attrs?.get("part") ?? "").trim().split(/\s+/).filter((t) => t.length > 0);
}

/** `exportparts="a:b, c"` forwards inner part names to the parent scope. */
function forwardPartNames(host: DomNode, names: ReadonlySet<string>): Set<string> {
  const next = new Set<string>();
  for (const item of (host.attrs?.get("exportparts") ?? "").split(",")) {
    const piece = item.trim();
    if (piece.length === 0) continue;
    const colon = piece.indexOf(":");
    const from = (colon === -1 ? piece : piece.slice(0, colon)).trim();
    const to = (colon === -1 ? piece : piece.slice(colon + 1)).trim();
    if (from.length === 0 || to.length === 0 || !names.has(from)) continue;
    next.add(to);
  }
  return next;
}

/**
 * Each shadow host that exposes `nodeId`'s parts, from the inside out.
 * `names` at the first host are the `part` tokens; further hosts see only
 * names forwarded by `exportparts`.
 */
export function partExposures(dom: DomTree, nodeId: NodeId): { hostId: NodeId; names: ReadonlySet<string> }[] {
  const node = dom.nodes.get(nodeId);
  if (node === undefined || node.kind !== "element") return [];
  let names = new Set(partTokens(node));
  if (names.size === 0) return [];
  const out: { hostId: NodeId; names: ReadonlySet<string> }[] = [];
  let cur: NodeId | null = nodeId;
  const seen = new Set<NodeId>();
  while (cur !== null && !seen.has(cur)) {
    seen.add(cur);
    const sr = enclosingShadowId(dom, cur);
    if (sr === undefined) break;
    const hostId = dom.nodes.get(sr)?.parent;
    if (hostId == null) break;
    const host = dom.nodes.get(hostId);
    if (host === undefined) break;
    out.push({ hostId, names });
    const forwarded = forwardPartNames(host, names);
    if (forwarded.size === 0) break;
    names = forwarded;
    cur = hostId;
  }
  return out;
}

type SiblingRanks = ReturnType<typeof elementRanks>;
const typedPositions = new WeakMap<SiblingRanks, Map<NodeId, { offset: number; group: { size: number } }>>();

function siblingRanks(dom: DomTree, children: readonly NodeId[]): SiblingRanks | undefined {
  return children.length < 24 ? undefined : elementRanks(dom, children);
}

type ClassProbe = (root: NodeId, direct: boolean, key: string, classes: readonly string[],
  matches: (node: DomNode) => boolean) => boolean | undefined;
const classProbes = new WeakMap<DomTree, ClassProbe>();
const relativePlans = new WeakMap<ComplexSelector, string | null>();

export function bindClassProbe(dom: DomTree, probe: ClassProbe): void {
  classProbes.set(dom, probe);
}

function relativeClassPlan(selector: ComplexSelector): string | null {
  let plan = relativePlans.get(selector);
  if (plan !== undefined) return plan;
  const part = selector.compounds[1]!;
  plan = part.simple && !part.nth.length && !part.pseudoElement && !part.slotted && !part.part &&
    part.id === null && part.namespace === undefined && part.classes.length > 0 && part.classes.length <= 8
    ? JSON.stringify([part.tag, ...part.classes]) : null;
  if (plan && plan.length > 256) plan = null;
  relativePlans.set(selector, plan);
  return plan;
}

/**
 * Check if `:has(relativeSelector)` matches: the host element has a descendant
 * (or sibling, for `+`/`~` combinators) that matches the relative selector.
 * The relative selector's leftmost compound is matched against descendants.
 */
function matchesHas(relative: ComplexSelector, host: DomNode, dom: DomTree): boolean {
  const firstCombinator = relative.combinators[0];
  const singleStep = relative.compounds.length === 2;
  if (firstCombinator === "child" || firstCombinator === "descendant") {
    if (singleStep && host.children.length >= 256) {
      const probe = classProbes.get(dom);
      const key = probe && relativeClassPlan(relative);
      if (probe && key) {
        const part = relative.compounds[1]!;
        const result = probe(host.id, firstCombinator === "child", key, part.classes, node => matchesCompound(part, node, dom));
        if (result !== undefined) return result;
      }
    }
    return matchesHasDescendant(relative, host, dom, host.id, firstCombinator === "child" && singleStep);
  }
  if (host.parent === null) return false;
  const parent = dom.nodes.get(host.parent);
  if (parent === undefined) return false;
  const ranks = siblingRanks(dom, parent.children);
  const siblings = ranks?.elements ?? parent.children;
  const at = ranks ? ranks.position.get(host.id) ?? -1 : siblings.indexOf(host.id);
  if (at < 0) return false;
  for (let i = at + 1; i < siblings.length; i++) {
    const sibId = siblings[i]!;
    const sib = dom.nodes.get(sibId);
    if (sib === undefined || sib.kind !== "element") continue;
    if (matchFrom(relative, relative.compounds.length - 1, dom, sibId, undefined, host.id)) return true;
    if (!singleStep && matchesHasDescendant(relative, sib, dom, host.id, false)) return true;
    if (firstCombinator === "next-sibling" && singleStep) break;
  }
  return false;
}

/** Check descendants for `:has(descendant-selector)` or `:has(> child-selector)`. */
function matchesHasDescendant(relative: ComplexSelector, host: DomNode, dom: DomTree, scope: NodeId, directChildOnly: boolean): boolean {
  for (const childId of host.children) {
    const child = dom.nodes.get(childId);
    if (child === undefined) continue;
    if (child.kind === "element" && matchFrom(relative, relative.compounds.length - 1, dom, childId, undefined, scope)) return true;
    if (!directChildOnly && matchesHasDescendant(relative, child, dom, scope, false)) return true;
  }
  return false;
}

/** Does a single compound selector match this DOM node? */
function matchesCompound(
  compound: CompoundSelector,
  domNode: DomNode,
  dom: DomTree,
  acceptPseudo?: IndexedPseudoElement,
): boolean {
  if (domNode.kind !== "element") {
    return false;
  }
  // `::slotted()` styles the assigned element. The compound's type, classes,
  // and attributes constrain the <slot>, not the element.
  if (compound.slotted !== null) {
    if (!matchesCompound(compound.slotted, domNode, dom)) return false;
    return slotsAssigning(dom, domNode.id).some((slotId) => {
      const slot = dom.nodes.get(slotId);
      return slot !== undefined && matchesCompound(slotSide(compound), slot, dom);
    });
  }
  // `::part()` is applied from the parent scope, not by in-tree matching.
  if (compound.part !== null) return false;
  if (acceptPseudo === undefined) {
    if (compound.pseudoElement !== undefined) return false;
  } else if (compound.pseudoElement !== acceptPseudo) {
    return false;
  }
  if (compound.tag !== null || compound.namespace !== undefined) {
    const namespace = elementNamespaceOf(domNode);
    if (compound.namespace !== undefined && namespace !== compound.namespace) return false;
    if (compound.tag !== null && domNode.tag !== (namespace === HTML_NAMESPACE
      ? compound.htmlTag ?? compound.tag.toLowerCase() : compound.tag)) return false;
  }
  if (compound.id !== null && getAttr(domNode, "id") !== compound.id) {
    return false;
  }
  if (compound.classes.length > 0) {
    const raw = getAttr(domNode, "class");
    if (!raw) return false;
    if (/[\t\n\f\r ]/.test(raw)) {
      const split = classPairSeparator(raw);
      if (split < 0) {
        const classes = classListOf(domNode, dom);
        for (const cls of compound.classes) if (!classes.has(cls)) return false;
      } else {
        for (const cls of compound.classes) {
          if (cls.length === split && raw.startsWith(cls)) continue;
          if (cls.length !== raw.length - split - 1 || !raw.endsWith(cls)) return false;
        }
      }
    } else {
      for (const cls of compound.classes) if (raw !== cls) return false;
    }
  }
  if (compound.simple) {
    if (compound.nth.length === 0) return true;
    for (const nth of compound.nth) if (!matchesNth(nth, domNode, dom)) return false;
    return true;
  }
  for (const attr of compound.attributes) {
    if (!matchesAttribute(attr, domNode)) {
      return false;
    }
  }
  for (const pseudo of compound.pseudoClasses) {
    if (!matchesPseudoClass(pseudo, domNode, dom)) {
      return false;
    }
  }
  if (!matchesLanguages(compound.languages, domNode, dom)) return false;
  for (const nth of compound.nth) {
    if (!matchesNth(nth, domNode, dom)) {
      return false;
    }
  }
  for (const inner of compound.not) {
    if (matchFrom(inner, inner.compounds.length - 1, dom, domNode.id)) return false;
  }
  if (compound.alternativeTags && elementNamespaceOf(domNode) === HTML_NAMESPACE) {
    if (!compound.alternativeTags.has(domNode.tag ?? "")) return false;
  } else if (compound.alternatives) {
    for (const group of compound.alternatives) {
      if (!group.some((selector) => matchFrom(selector, selector.compounds.length - 1, dom, domNode.id))) return false;
    }
  }
  for (const group of compound.has) {
    if (!group.some((selector) => matchesHas(selector, domNode, dom))) return false;
  }
  for (const hostCond of compound.host) {
    // `:host` only ever matches an element that HAS a shadow root; the
    // functional form additionally requires the inner compound to match.
    if (domNode.shadow === undefined) return false;
    if (hostCond !== null && !matchesCompound(hostCond, domNode, dom)) return false;
  }
  for (const ctx of compound.hostContext) {
    // `:host-context()` matches the host when it, or an ancestor, matches.
    if (domNode.shadow === undefined) return false;
    if (!hostContextMatches(ctx, domNode, dom)) return false;
  }
  return true;
}

/** `:host-context` — host or any ancestor matches the inner compound. */
function hostContextMatches(inner: CompoundSelector, host: DomNode, dom: DomTree): boolean {
  let cur: NodeId | null = host.id;
  while (cur !== null) {
    const n = dom.nodes.get(cur);
    if (n?.kind === "element" && matchesCompound(inner, n, dom)) return true;
    cur = n?.parent ?? null;
  }
  return false;
}

/** Compound constraints that match the `<slot>`, ignoring the `::slotted` argument. */
function slotSide(compound: CompoundSelector): CompoundSelector {
  return { ...compound, slotted: null, part: null, host: [], hostContext: [], pseudoClasses: [], languages: [] };
}

/** Evaluate an `[attr op value]` constraint against an element. */
function matchesAttribute(attr: AttrConstraint, domNode: DomNode): boolean {
  return matchesAttributeValue(attr, getAttr(domNode, attr.name));
}

function matchesAttributeValue(attr: AttrConstraint, raw: string | null): boolean {
  if (raw === null) {
    return false; // the attribute must be present for every operator.
  }
  if (attr.op === "exists") {
    return true;
  }
  const actual = attr.ci ? raw.toLowerCase() : raw;
  const expected = attr.ci ? attr.value.toLowerCase() : attr.value;
  switch (attr.op) {
    case "=":
      return actual === expected;
    case "~=":
      return actual.split(/[\t\n\f\r ]+/).includes(expected) && expected.length > 0;
    case "|=":
      return actual === expected || actual.startsWith(`${expected}-`);
    case "^=":
      return expected.length > 0 && actual.startsWith(expected);
    case "$=":
      return expected.length > 0 && actual.endsWith(expected);
    case "*=":
      return expected.length > 0 && actual.includes(expected);
  }
}

/**
 * Evaluate a structural / state pseudo-class against an element — each
 * unambiguously decidable from the `DomTree` (Requirement 15.2). State pseudos
 * (`:checked`, `:disabled`, …) read the corresponding HTML attribute, which is
 * the static, document-derivable proxy for that state.
 */
function matchesPseudoClass(
  pseudo: SupportedPseudoClass,
  domNode: DomNode,
  dom: DomTree,
): boolean {
  switch (pseudo) {
    case "root":
      return isRootElement(domNode, dom);
    case "first-child":
      return isEdgeElementChild(domNode, dom, "first");
    case "last-child":
      return isEdgeElementChild(domNode, dom, "last");
    case "only-child":
      return isEdgeElementChild(domNode, dom, "first") && isEdgeElementChild(domNode, dom, "last");
    case "first-of-type":
      return ofTypeIndex(domNode, dom, "first") === 1;
    case "last-of-type":
      return ofTypeIndex(domNode, dom, "last") === 1;
    case "only-of-type":
      return ofTypeIndex(domNode, dom, "first") === 1 && ofTypeIndex(domNode, dom, "last") === 1;
    case "empty":
      return isEmptyElement(domNode, dom);
    case "checked":
      return matchesChecked(dom, domNode);
    case "disabled":
      return isFormControl(domNode) && controlDisabled(domNode, dom);
    case "enabled":
      return isFormControl(domNode) && !controlDisabled(domNode, dom);
    case "required":
      return isFormControl(domNode) && hasAttr(domNode, "required");
    case "optional":
      return isFormControl(domNode) && !hasAttr(domNode, "required");
    case "read-only":
      return !matchesReadWrite(dom, domNode);
    case "read-write":
      return matchesReadWrite(dom, domNode);
    case "valid":
      return matchesValid(dom, domNode);
    case "invalid":
      return matchesInvalid(dom, domNode);
    case "in-range":
      return matchesRange(dom, domNode, true);
    case "out-of-range":
      return matchesRange(dom, domNode, false);
    case "default":
      return matchesDefault(dom, domNode);
    case "indeterminate":
      return matchesIndeterminate(dom, domNode);
    case "placeholder-shown":
      return matchesPlaceholderShown(dom, domNode);
    case "user-valid":
      return matchesUserValidity(dom, domNode, true);
    case "user-invalid":
      return matchesUserValidity(dom, domNode, false);
    case "link":
    case "any-link":
      return isLinkElement(domNode);
    case "defined":
      return isDefinedElement(domNode, dom);
    case "focus":
      return dom.uiState?.focus === domNode.id;
    case "focus-within":
      return dom.uiState?.focus !== undefined && isSelfOrAncestorOf(dom, domNode.id, dom.uiState.focus);
    case "focus-visible":
      return dom.uiState?.focus === domNode.id && dom.uiState.focusVisible === true;
    case "target":
      return dom.uiState?.target === domNode.id;
    case "active":
      return dom.uiState?.active === domNode.id;
    case "hover":
      return dom.uiState?.hover !== undefined && isSelfOrAncestorOf(dom, domNode.id, dom.uiState.hover);
  }
}

/** Whether `maybeAncestor` contains `id` (inclusive) via the DOM parent chain. */
export function isSelfOrAncestorOf(dom: DomTree, maybeAncestor: NodeId, id: NodeId): boolean {
  let cur: NodeId | null | undefined = id;
  const seen = new Set<NodeId>();
  while (cur !== null && cur !== undefined) {
    if (cur === maybeAncestor) return true;
    if (!seen.add(cur)) return false;
    cur = dom.nodes.get(cur)?.parent;
  }
  return false;
}

const CE_RESERVED_NAMES: ReadonlySet<string> = new Set([
  "annotation-xml", "color-profile", "font-face", "font-face-src",
  "font-face-uri", "font-face-format", "font-face-name", "missing-glyph",
]);

function isAsciiUpperAlpha(cp: number): boolean {
  return cp >= 0x41 && cp <= 0x5a;
}

function isAsciiLowerAlpha(cp: number): boolean {
  return cp >= 0x61 && cp <= 0x7a;
}

/** HTML ASCII whitespace: TAB, LF, FF, CR, SPACE. Vertical tab is not included. */
function isAsciiWhitespace(cp: number): boolean {
  return cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d || cp === 0x20;
}

/**
 * HTML valid custom element name: a valid element local name whose first
 * code point is an ASCII lower alpha, which contains U+002D, contains no
 * ASCII upper alpha, and is not a hyphenated SVG/MathML name. Non-ASCII
 * code points, including non-BMP, are allowed. A name that starts with an
 * ASCII alpha is a valid element local name unless it contains NUL, ASCII
 * whitespace, U+002F, or U+003E.
 */
export function isValidCustomElementName(local: string): boolean {
  if (local.length === 0 || CE_RESERVED_NAMES.has(local)) return false;
  const first = local.codePointAt(0) ?? 0;
  if (!isAsciiLowerAlpha(first)) return false;
  let hasHyphen = false;
  for (let i = 0; i < local.length; ) {
    const cp = local.codePointAt(i) ?? 0;
    if (isAsciiUpperAlpha(cp)) return false;
    if (cp === 0x2d) hasHyphen = true;
    if (cp === 0 || cp === 0x2f || cp === 0x3e || isAsciiWhitespace(cp)) return false;
    i += cp > 0xffff ? 2 : 1;
  }
  return hasHyphen;
}

/**
 * `:defined` (HTML §4.13.5). A built-in with no valid-custom-element `is`
 * value is defined. An autonomous custom element is defined when its name
 * is registered. A customized built-in is defined only when `is` names a
 * definition whose `extends` is this tag — a definition for another tag
 * leaves the element undefined. Hyphenated strings that are not valid
 * custom element names (reserved SVG/MathML names, or names the DOM would
 * reject as element local names) stay defined.
 */
function isDefinedElement(domNode: DomNode, dom: DomTree): boolean {
  const tag = domNode.tag;
  if (tag === undefined) return false;
  const registry = dom.customElements;
  const names = dom.defined;
  const is = getAttr(domNode, "is");
  if (dom.hasCustomElementStates === true) {
    if (domNode.customElementDefined === true) return true;
    return !isValidCustomElementName(tag) && !isValidCustomElementName(domNode.customElementIs ?? "");
  }
  if (is !== null && isValidCustomElementName(is)) {
    const extendsTag = registry?.get(is);
    if (extendsTag === undefined && registry === undefined) {
      return names?.has(is) ?? false;
    }
    return extendsTag === tag;
  }
  if (isValidCustomElementName(tag)) {
    if (registry !== undefined) return registry.has(tag);
    return names?.has(tag) ?? false;
  }
  return true;
}

/** Whether the element is a link (`a`/`area`/`link` carrying `href`). */
function isLinkElement(domNode: DomNode): boolean {
  return (
    (domNode.tag === "a" || domNode.tag === "area" || domNode.tag === "link") &&
    getAttr(domNode, "href") !== null
  );
}

/** Whether an attribute is present (regardless of value). */
function hasAttr(domNode: DomNode, name: string): boolean {
  return domNode.attrs?.has(name) ?? false;
}

/** An element is `:empty` when it has no element or non-whitespace text children. */
function isEmptyElement(domNode: DomNode, dom: DomTree): boolean {
  for (const childId of domNode.children) {
    const child = dom.nodes.get(childId);
    if (child === undefined) continue;
    if (child.kind === "element") return false;
    if (child.kind === "text" && (child.text ?? "").trim().length > 0) return false;
  }
  return true;
}

function ofTypeIndex(domNode: DomNode, dom: DomTree, end: "first" | "last"): number {
  return childIndex(domNode, dom, end, true);
}

function childIndex(domNode: DomNode, dom: DomTree, end: "first" | "last", typed = false): number {
  const children = domNode.parent === null ? undefined : dom.nodes.get(domNode.parent)?.children;
  if (!children) return 0;
  const ranks = siblingRanks(dom, children);
  if (ranks) {
    if (!typed) {
      const i = ranks.position.get(domNode.id);
      return i === undefined ? 0 : end === "first" ? i + 1 : ranks.elements.length - i;
    }
    let byType = typedPositions.get(ranks);
    if (!byType) {
      byType = new Map();
      typedPositions.set(ranks, byType);
      const groups = new Map<string, { size: number }>();
      for (const id of ranks.elements) {
        const node = dom.nodes.get(id)!;
        const key = JSON.stringify([elementNamespaceOf(node), node.tag]);
        let group = groups.get(key);
        if (!group) groups.set(key, group = { size: 0 });
        byType.set(id, { offset: group.size++, group });
      }
    }
    const entry = byType.get(domNode.id);
    return !entry ? 0 : end === "first" ? entry.offset + 1 : entry.group.size - entry.offset;
  }
  let count = 0;
  const step = end === "first" ? 1 : -1;
  for (let i = step > 0 ? 0 : children.length - 1; i >= 0 && i < children.length; i += step) {
    const sib = dom.nodes.get(children[i]!);
    if (sib?.kind !== "element" || typed && (sib.tag !== domNode.tag ||
        elementNamespaceOf(sib) !== elementNamespaceOf(domNode))) continue;
    count++;
    if (sib.id === domNode.id) return count;
  }
  return 0;
}

/** Evaluate an `:nth-*(An+B)` constraint: index n satisfies `(n - b) / a` ≥ 0 integer. */
function matchesNth(nth: NthConstraint, domNode: DomNode, dom: DomTree): boolean {
  const idx =
    nth.axis === "child"
      ? childIndex(domNode, dom, "first")
      : nth.axis === "last-child"
        ? childIndex(domNode, dom, "last")
        : nth.axis === "of-type"
          ? ofTypeIndex(domNode, dom, "first")
          : ofTypeIndex(domNode, dom, "last");
  return idx !== 0 && nthAt(nth, idx);
}

function nthAt(nth: NthConstraint, idx: number): boolean {
  if (nth.a === 0) return idx === nth.b;
  const k = (idx - nth.b) / nth.a;
  return Number.isInteger(k) && k >= 0;
}

/** An element is `:root` when its parent node is the `document` node. */
function isRootElement(domNode: DomNode, dom: DomTree): boolean {
  if (domNode.parent === null) {
    return false; // a parentless node is not a document-rooted element.
  }
  const parent = dom.nodes.get(domNode.parent);
  return parent !== undefined && parent.kind === "document";
}

/**
 * Is `domNode` the first / last *element* child of its parent? Only element
 * siblings count (text / comment nodes are skipped), matching CSS `:first-child`
 * / `:last-child` semantics.
 */
function isEdgeElementChild(domNode: DomNode, dom: DomTree, edge: "first" | "last"): boolean {
  if (domNode.parent === null) {
    return false;
  }
  const parent = dom.nodes.get(domNode.parent);
  if (parent === undefined) {
    return false;
  }
  const step = edge === "first" ? 1 : -1;
  for (let i = step > 0 ? 0 : parent.children.length - 1; i >= 0 && i < parent.children.length; i += step) {
    const sibling = dom.nodes.get(parent.children[i]!);
    if (sibling === undefined || sibling.kind !== "element") {
      continue;
    }
    return sibling.id === domNode.id;
  }
  return false;
}

/** Read an attribute value, or `null` when absent. */
function getAttr(domNode: DomNode, name: string): string | null {
  return domNode.attrs?.get(name) ?? null;
}

function changedClasses(remote: ReadonlySet<string>, referenced: ReadonlySet<string>) {
  let a: string | null | undefined;
  let b: string | null | undefined;
  let result = 0;
  const flags = (token: string) => (remote.has(token) ? 1 : 0) | (referenced.has(token) ? 2 : 0);
  return (before: string | null, after: string | null): number => {
    if (before === after) return 0;
    if (before === a && after === b || before === b && after === a) return result;
    const oldValue = before ?? "";
    const newValue = after ?? "";
    const small = oldValue.length < newValue.length ? oldValue : newValue;
    const large = oldValue.length < newValue.length ? newValue : oldValue;
    const token = !small ? large : large[small.length] === " " && large.startsWith(small) ? large.slice(small.length + 1) : "";
    const value = token && !/[\t\n\f\r ]/.test(token) && !small.includes(token)
      ? flags(token) : classMatchChanges(flags, oldValue, newValue);
    if (large.length <= 256) {
      a = before;
      b = after;
      result = value;
    }
    return value;
  };
}

function classMatchChanges(flags: (token: string) => number, oldValue: string, newValue: string): number {
  const before = oldValue.split(/[\t\n\f\r ]+/);
  const after = newValue.split(/[\t\n\f\r ]+/);
  let changed = 0;
  if (before.length + after.length <= 16) {
    for (const token of before) if (!after.includes(token)) changed |= flags(token);
    for (const token of after) if (!before.includes(token)) changed |= flags(token);
  } else {
    const oldTokens = new Set(before);
    const newTokens = new Set(after);
    for (const token of oldTokens) if (!newTokens.has(token)) changed |= flags(token);
    for (const token of newTokens) if (!oldTokens.has(token)) changed |= flags(token);
  }
  return changed;
}

/** The element's class list as a set (whitespace-separated `class` attribute). */
function classListOf(domNode: DomNode, dom: DomTree): ReadonlySet<string> {
  const raw = getAttr(domNode, "class");
  if (raw === null) {
    return EMPTY_CLASS_SET;
  }
  const cached = classLists.get(domNode);
  if (cached?.raw === raw) return cached.classes;
  let shared = sharedClassLists.get(dom);
  if (!shared && raw.length <= 192) sharedClassLists.set(dom, shared = new Map<string, ReadonlySet<string>>());
  let classes = shared?.get(raw);
  if (!classes) {
    classes = new Set(raw.split(/[\t\n\f\r ]+/).filter((name) => name.length > 0));
    if (shared && shared.size < 128 && raw.length <= 192) shared.set(raw, classes);
  }
  classLists.set(domNode, { raw, classes });
  return classes;
}

const EMPTY_CLASS_SET: ReadonlySet<string> = new Set<string>();
const sharedClassLists = new WeakMap<DomTree, Map<string, ReadonlySet<string>>>();
const classLists = new WeakMap<DomNode, { readonly raw: string; readonly classes: ReadonlySet<string> }>();

// ---------------------------------------------------------------------------
// Selector parsing (the supported subset).
// ---------------------------------------------------------------------------

/**
 * Parse selector `text` into a {@link ComplexSelector}. Returns `null` when the
 * selector is empty or uses a feature outside the supported subset (pseudo-
 * elements, `:has()`, unknown functional pseudo-classes), so an unsupported
 * rule safely fails to match rather than matching wrong nodes. Supports the
 * descendant/child/`+`/`~` combinators with a bracket- and paren-aware
 * tokenizer (so `[a~="x y"]` and `:nth-child(2n+1)` are not split on spaces).
 */
type SelectorNamespaces = ReadonlyMap<string, string | null>;

const emptyConstraints: readonly never[] = Object.freeze([]);

function parseComplexSelector(text: string, namespaces?: SelectorNamespaces, useDefaultOnSubject = true): ComplexSelector | null {
  if (/^(?:[.#]?[a-zA-Z_][a-zA-Z0-9_-]*|\*)$/.test(text)) {
    const typed = text[0] !== "." && text[0] !== "#";
    const tag = typed && text !== "*" ? text : null;
    const namespace = typed || useDefaultOnSubject ? namespaces?.get("") : undefined;
    const compound: CompoundSelector = {
      simple: true, tag, ...(tag ? { htmlTag: tag.toLowerCase() } : {}),
      ...(namespace === undefined ? {} : { namespace }),
      id: text[0] === "#" ? text.slice(1) : null, classes: text[0] === "." ? [text.slice(1)] : emptyConstraints,
      pseudoClasses: emptyConstraints, languages: emptyConstraints, attributes: emptyConstraints, nth: emptyConstraints,
      not: emptyConstraints, has: emptyConstraints, host: emptyConstraints, hostContext: emptyConstraints, slotted: null, part: null,
    };
    return { compounds: [compound], combinators: emptyConstraints, descendantChain: false };
  }
  const items = tokenizeComplex(text);
  if (items === null) {
    return null;
  }
  const compounds: CompoundSelector[] = [];
  const combinators: Combinator[] = [];
  let pending: Combinator = "descendant";
  let expectCompound = true;

  for (let index = 0; index < items.length; index++) {
    const item = items[index]!;
    if (item.kind === "comb") {
      if (expectCompound) {
        return null; // a combinator with no left-hand compound: malformed.
      }
      pending = item.combinator;
      expectCompound = true;
      continue;
    }
    const compound = parseCompound(item.text, namespaces, useDefaultOnSubject || index !== items.length - 1);
    if (compound === null) {
      return null; // out-of-subset compound.
    }
    if (compounds.length > 0) {
      combinators.push(pending);
    }
    compounds.push(compound);
    pending = "descendant";
    expectCompound = false;
  }

  if (expectCompound || compounds.length === 0) {
    return null; // trailing combinator or empty selector.
  }
  const descendants = combinators.every(link => link === "descendant");
  const classChain = descendants && compounds.every(part => part.simple && part.tag === null && part.id === null &&
    part.namespace === undefined && part.classes.length === 1 && !/[\t\n\f\r ]/.test(part.classes[0]!) &&
    !part.nth.length && !part.slotted && !part.part &&
    !part.pseudoElement) ? compounds.map(part => part.classes[0]!) : undefined;
  return { compounds, combinators, classChain, descendantChain: combinators.length > 1 && descendants };
}

type SelectorItem =
  | { readonly kind: "compound"; readonly text: string }
  | { readonly kind: "comb"; readonly combinator: Combinator };

/**
 * Split a complex selector into compound tokens and explicit combinators,
 * respecting `[...]`, `(...)`, and quotes so whitespace inside them is not a
 * boundary. Returns `null` on bracket imbalance.
 */
function tokenizeComplex(text: string): SelectorItem[] | null {
  const items: SelectorItem[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  const flush = (): void => {
    if (cur.length > 0) {
      items.push({ kind: "compound", text: cur });
      cur = "";
    }
  };
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i] as string;
    if (ch === "\\") {
      const escaped = readCssEscape(text, i + 1);
      if (quote === null && escaped.text === "") return null;
      cur += text.slice(i, escaped.end);
      i = escaped.end - 1;
      continue;
    }
    if (quote !== null) {
      cur += ch;
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === "[" || ch === "(") {
      depth += 1;
      cur += ch;
      continue;
    }
    if (ch === "]" || ch === ")") {
      depth -= 1;
      cur += ch;
      continue;
    }
    if (depth > 0) {
      cur += ch;
      continue;
    }
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      flush();
      continue;
    }
    if (ch === ">" || ch === "+" || ch === "~") {
      flush();
      items.push({
        kind: "comb",
        combinator: ch === ">" ? "child" : ch === "+" ? "next-sibling" : "subsequent-sibling",
      });
      continue;
    }
    cur += ch;
  }
  if (depth !== 0 || quote !== null) {
    return null; // unbalanced brackets / quotes.
  }
  flush();
  return items;
}

function compileAlternativeTags(groups: CompoundSelector["alternatives"]): ReadonlySet<string> | undefined {
  if (groups?.length !== 1 || groups[0]!.length > 64) return;
  const tags = new Set<string>();
  for (const selector of groups[0]!) {
    const part = selector.compounds[0]!;
    if (selector.compounds.length !== 1 || !part.simple || !part.htmlTag || part.nth.length ||
        part.classes.length || part.id !== null || part.part || part.slotted || part.pseudoElement ||
        part.namespace !== undefined && part.namespace !== HTML_NAMESPACE) return;
    tags.add(part.htmlTag);
  }
  return tags;
}

/**
 * Parse one compound selector token (`div`, `.a`, `#id`, `div.a#id`, `*`,
 * `div:first-child`, `[type="text"]`, `:nth-child(2n+1)`, `:not(.x)`, …).
 * Returns `null` for any feature outside the supported subset.
 */
function parseCompound(token: string, namespaces?: SelectorNamespaces, useDefault = true): CompoundSelector | null {
  let tag: string | null = null;
  let id: string | null = null;
  const classes: string[] = [];
  const pseudoClasses: SupportedPseudoClass[] = [];
  const languages: string[][] = [];
  const attributes: AttrConstraint[] = [];
  const nth: NthConstraint[] = [];
  const not: ComplexSelector[] = [];
  let alternatives: ComplexSelector[][] | undefined;
  const has: ComplexSelector[][] = [];
  const host: (CompoundSelector | null)[] = [];
  const hostContext: CompoundSelector[] = [];
  let slotted: CompoundSelector | null = null;
  let part: string | null = null;
  let pseudoElement: IndexedPseudoElement | null = null;

  const qualifier = token[0] === "*" ? { text: "*", end: 1 } : readCssIdentifier(token, 0);
  const prefixEnd = qualifier?.end ?? 0;
  let namespace = useDefault ? namespaces?.get("") : undefined;
  let i = 0;
  if (token[prefixEnd] === "|") {
    const prefix = qualifier?.text ?? "";
    i = prefixEnd + 1;
    if (token[i] !== "*" && readCssIdentifier(token, i) === null) return null;
    if (token[0] === "*") namespace = undefined;
    else if (prefix === "") namespace = null;
    else {
      namespace = namespaces?.get(prefix);
      if (namespace === undefined) return null;
    }
  } else if (!useDefault && qualifier !== null) {
    namespace = namespaces?.get("");
  }
  const len = token.length;
  while (i < len) {
    const ch = token[i];
    if (ch === "*") {
      if (tag !== null) return null;
      i += 1;
      continue;
    }
    if (ch === "#") {
      const name = readCssIdentifier(token, i + 1);
      if (name === null) return null;
      id = name.text;
      i = name.end;
      continue;
    }
    if (ch === ".") {
      const name = readCssIdentifier(token, i + 1);
      if (name === null) return null;
      classes.push(name.text);
      i = name.end;
      continue;
    }
    if (ch === "[") {
      const close = selectorArgumentEnd(token, i + 1, "[", "]");
      if (close === -1) return null;
      const attr = parseAttribute(token.slice(i + 1, close));
      if (attr === null) return null;
      attributes.push(attr);
      i = close + 1;
      continue;
    }
    if (ch === ":") {
      if (token[i + 1] === ":") {
        const ident = readCssIdentifier(token, i + 2);
        if (ident === null) return null;
        const identName = ident.text.toLowerCase();
        const name = identName === "-webkit-input-placeholder" ? "placeholder" : identName;
        const next = ident.end;
        if ((name === "slotted" || name === "part") && token[next] === "(") {
          const close = selectorArgumentEnd(token, next + 1, "(", ")");
          if (close === -1 || pseudoElement !== null) return null;
          const arg = token.slice(next + 1, close).trim();
          if (name === "slotted") {
            if (slotted !== null || part !== null) return null;
            const inner = parseCompound(arg, namespaces, false);
            if (
              inner === null ||
              inner.pseudoElement !== undefined ||
              inner.slotted !== null ||
              inner.part !== null
            ) {
              return null;
            }
            slotted = inner;
          } else {
            if (part !== null || slotted !== null) return null;
            if (!/^[A-Za-z_][\w-]*$/.test(arg)) return null;
            part = arg;
          }
          i = close + 1;
          continue;
        }
        // Indexed pseudo-elements are a suffix only. They never match the
        // element itself; `matchPseudoRules` is what returns them.
        if (!isIndexedPseudo(name) || next !== len || pseudoElement !== null) return null;
        pseudoElement = name;
        i = next;
        continue;
      }
      const ident = readCssIdentifier(token, i + 1);
      if (ident === null) return null;
      const name = ident.text.toLowerCase();
      let after = ident.end;
      const pseudoName = name.toLowerCase();
      if (token[after] !== "(" && pseudoName !== "marker" && pseudoName !== "placeholder" && isIndexedPseudo(pseudoName)) {
        if (after !== len || pseudoElement !== null) return null;
        pseudoElement = pseudoName;
        i = after;
        continue;
      }
      if (token[after] === "(") {
        // Find the matching close paren (handle nested parens).
        const last = selectorArgumentEnd(token, after + 1, "(", ")");
        if (last === -1) return null;
        const close = last + 1;
        const arg = token.slice(after + 1, close - 1);
        if (name === "not") {
          for (const option of splitCssAtTopLevel(arg, ",")) {
            const inner = parseComplexSelector(option.trim(), namespaces, false);
            if (inner === null || inner.compounds.some((entry) =>
              entry.pseudoElement !== undefined || entry.part !== null || entry.slotted !== null)) return null;
            not.push(inner);
          }
        } else if (pseudoName === "is" || pseudoName === "where") {
          const options = splitCssAtTopLevel(arg, ",")
            .map((selector) => parseComplexSelector(selector.trim(), namespaces, false))
            .filter((selector): selector is ComplexSelector => selector !== null && selector.compounds.every((entry) =>
              entry.pseudoElement === undefined && entry.part === null && entry.slotted === null));
          (alternatives ??= []).push(options);
        } else if (name === "host") {
          const inner = parseCompound(arg.trim(), namespaces, false);
          if (inner === null || inner.pseudoElement !== undefined) return null;
          host.push(inner);
        } else if (pseudoName === "host-context") {
          const inner = parseCompound(arg.trim(), namespaces, false);
          if (inner === null || inner.pseudoElement !== undefined || inner.part !== null || inner.slotted !== null) {
            return null;
          }
          hostContext.push(inner);
        } else if (pseudoName === "has") {
          const options: ComplexSelector[] = [];
          for (const option of splitCssAtTopLevel(arg, ",")) {
            const inner = parseHasArgument(option.trim(), namespaces);
            if (inner === null) return null;
            options.push(inner);
          }
          has.push(options);
        } else if (pseudoName === "lang") {
          const parsed = parseLanguageRanges(arg);
          if (parsed === null) return null;
          languages.push(parsed);
        } else {
          const axis = NTH_AXES[name];
          if (axis === undefined) return null;
          const parsed = parseNth(arg.trim());
          if (parsed === null) return null;
          nth.push({ axis, a: parsed.a, b: parsed.b });
        }
        after = close;
      } else {
        if (name === "host") {
          host.push(null); // bare `:host`
        } else if (!SUPPORTED_PSEUDO_CLASSES.has(name)) {
          return null;
        } else {
          pseudoClasses.push(name as SupportedPseudoClass);
        }
      }
      i = after;
      continue;
    }
    const name = readCssIdentifier(token, i);
    if (name !== null) {
      if (tag !== null) return null;
      tag = name.text;
      i = name.end;
      continue;
    }
    return null; // unsupported character.
  }

  if (slotted !== null && (pseudoClasses.length > 0 || languages.length > 0 || pseudoElement !== null || part !== null)) return null;
  const parsed = {
    simple: !attributes.length && !pseudoClasses.length && !languages.length && !not.length &&
      !alternatives?.length && !has.length && !host.length && !hostContext.length,
    ...(tag === null ? {} : { htmlTag: tag.toLowerCase() }),
    tag, id, ...(namespace === undefined ? {} : { namespace }), classes, pseudoClasses, languages, attributes, nth, not, has, host, hostContext, slotted, part,
    ...(alternatives === undefined ? {} : { alternatives, alternativeTags: compileAlternativeTags(alternatives) }),
  };
  return pseudoElement === null ? parsed : { ...parsed, pseudoElement };
}

function parseLanguageRanges(argument: string): string[] | null {
  const ranges: string[] = [];
  for (const raw of argument.split(",")) {
    const token = raw.trim();
    const quoted = /^("|')([\s\S]*)\1$/.exec(token);
    const source = quoted?.[2] ?? token;
    const decoded = source.replace(/\\(?:([\da-f]{1,6})(?:\r\n|[\t\n\f\r ])?|([^\n\r\f]))/gi, (_, hex: string | undefined, literal: string | undefined) => {
      if (hex === undefined) return literal ?? "";
      const cp = Number.parseInt(hex, 16);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : "\ufffd";
    });
    if (quoted === null && (!/^(?:[a-z]|\*)[a-z\d*-]*$/i.test(decoded) || token.includes("*") && !token.includes("\\"))) return null;
    ranges.push(decoded.toLowerCase());
  }
  return ranges;
}

function matchesLanguages(groups: CompoundSelector["languages"], node: DomNode, dom: DomTree): boolean {
  if (groups.length === 0) return true;
  const language = contentLanguageOf(dom, node)?.toLowerCase();
  if (language === undefined) return groups.every((ranges) => ranges.includes(""));
  const tags = language.split("-");
  return groups.every((ranges) => ranges.some((range) => {
    if (range === "") return false;
    const [first, ...rest] = range.split("-");
    if (first !== "*" && first !== tags[0]) return false;
    let index = 1;
    for (const subtag of rest) {
      if (subtag === "*") continue;
      while (tags[index] !== undefined && tags[index] !== subtag && tags[index]!.length !== 1) index += 1;
      if (tags[index] !== subtag) return false;
      index += 1;
    }
    return true;
  }));
}

function isIndexedPseudo(name: string): name is IndexedPseudoElement {
  return name === "first-letter" || name === "first-line" || name === "before" || name === "after" || name === "marker" || name === "placeholder";
}

/**
 * Whether `selectorText`'s subject (rightmost compound) carries a `:host`
 * marker — used to extract the shadow-sheet rules allowed to style the host
 * element (CSS Scoping §4.1). NOT exported for general matching.
 */
export function selectorTargetsHost(selectorText: string): boolean {
  const complex = parseComplexSelector(selectorText);
  const subject = complex?.compounds[complex.compounds.length - 1];
  return subject !== undefined && (subject.host.length > 0 || subject.hostContext.length > 0);
}

/**
 * `::slotted` rules from `index` (a shadow tree's sheets) that style `node`.
 * Callers rank them at `shadow-host` origin: normal document rules win,
 * shadow `!important` wins (CSS Cascade shadow context).
 */
/** Shadow roots that contain a slot distributing `nodeId` (inner, then outer). */
export function slottedShadowRoots(dom: DomTree, nodeId: NodeId): NodeId[] {
  const roots: NodeId[] = [];
  for (const slot of slotsAssigning(dom, nodeId)) {
    const sr = enclosingShadowId(dom, slot);
    if (sr !== undefined && !roots.includes(sr)) roots.push(sr);
  }
  return roots;
}

export function slottedRulesFor(index: RuleIndex, dom: DomTree, node: NodeId): IndexedRule[] {
  const nodeObj = dom.nodes.get(node);
  if (nodeObj === undefined || nodeObj.kind !== "element") return [];
  const out: IndexedRule[] = [];
  for (const indexed of collectCandidates(index, dom, node)) {
    const hit = indexed.rule.selector.some((sel) => {
      const complex = parseComplexSelector(sel.text, sel.namespaces);
      const subject = complex?.compounds[complex.compounds.length - 1];
      return complex !== null && subject?.slotted != null && matchFrom(complex, complex.compounds.length - 1, dom, node);
    });
    if (hit) out.push(indexed);
  }
  return out;
}

/**
 * Whether one selector is a `::part(name)` that exposes `element` through
 * `host` under `names` (the part tokens visible on that host).
 */
export function partSelectorMatches(
  text: string,
  dom: DomTree,
  element: DomNode,
  host: DomNode,
  names: ReadonlySet<string>,
): boolean {
  const complex = parseComplexSelector(text);
  if (complex === null || complex.compounds.length !== 1) return false;
  const compound = complex.compounds[0];
  if (compound === undefined || compound.part === null || !names.has(compound.part)) return false;
  if (!matchesCompound(slotSide(compound), host, dom)) return false;
  for (const pseudo of compound.pseudoClasses) {
    if (!matchesPseudoClass(pseudo, element, dom)) return false;
  }
  return matchesLanguages(compound.languages, element, dom);
}

/** `::part` rules in `index` that style `elementId` as exposed by `hostId`. */
export function partRulesFor(
  index: RuleIndex,
  dom: DomTree,
  elementId: NodeId,
  hostId: NodeId,
  names: ReadonlySet<string>,
): IndexedRule[] {
  const element = dom.nodes.get(elementId);
  const host = dom.nodes.get(hostId);
  if (element === undefined || host === undefined) return [];
  const out: IndexedRule[] = [];
  for (const indexed of index.universal) {
    const hit = indexed.rule.selector.some((sel) =>
      partSelectorMatches(sel.text, dom, element, host, names),
    );
    if (hit) out.push(indexed);
  }
  return out;
}

/**
 * Parse the argument of `:has(...)` — a relative selector that may start with
 * a combinator (`>`, `+`, `~`, or whitespace for descendant). The `:scope`
 * pseudo-class refers to the host element. Returns a {@link ComplexSelector}
 * with the relative prefix resolved to a descendant/child/etc. match.
 */
function parseHasArgument(arg: string, namespaces?: SelectorNamespaces): ComplexSelector | null {
  const trimmed = arg.trim();
  return trimmed === "" ? null : parseComplexSelector("* " + trimmed, namespaces, false);
}

/** The `:nth-*` functional pseudo-classes mapped to the index axis they test. */
const NTH_AXES: Readonly<Record<string, NthConstraint["axis"]>> = {
  "nth-child": "child",
  "nth-last-child": "last-child",
  "nth-of-type": "of-type",
  "nth-last-of-type": "last-of-type",
};

/** Parse an attribute selector body (`name`, `name=v`, `name~="v" i`, …). */
function parseAttribute(body: string): AttrConstraint | null {
  const trimmed = body.trim();
  const m = /^([A-Za-z_][\w-]*)\s*(?:([~|^$*]?=)\s*(.+?))?\s*$/.exec(trimmed);
  if (m === null) return null;
  const name = (m[1] as string).toLowerCase();
  if (m[2] === undefined) {
    return { name, op: "exists", value: "", ci: false };
  }
  let rest = (m[3] ?? "").trim();
  let ci = false;
  // Optional case-insensitivity flag: `[a=v i]` / `[a=v s]`.
  const flagMatch = /\s+([iIsS])$/.exec(rest);
  if (flagMatch !== null) {
    ci = (flagMatch[1] as string).toLowerCase() === "i";
    rest = rest.slice(0, flagMatch.index).trim();
  }
  const parsed = readCssString(rest, 0) ?? readCssIdentifier(rest, 0);
  const value = parsed?.end === rest.length ? parsed.text : rest;
  return { name, op: m[2] as AttrOp, value, ci };
}

/** Parse an `An+B` micro-syntax (`odd`, `even`, `3`, `2n`, `2n+1`, `-n+3`). */
function parseNth(text: string): { readonly a: number; readonly b: number } | null {
  const s = text.replace(/\s+/g, "").toLowerCase();
  if (s === "odd") return { a: 2, b: 1 };
  if (s === "even") return { a: 2, b: 0 };
  if (/^[+-]?\d+$/.test(s)) return { a: 0, b: Number(s) };
  // [+-]?(\d+)?n([+-]\d+)?
  const m = /^([+-]?\d*)n([+-]\d+)?$/.exec(s);
  if (m === null) return null;
  const aRaw = m[1];
  const a = aRaw === "" || aRaw === "+" ? 1 : aRaw === "-" ? -1 : Number(aRaw);
  const b = m[2] === undefined ? 0 : Number(m[2]);
  return { a, b };
}

function selectorArgumentEnd(source: string, start: number, open: string, close: string): number {
  let depth = 1;
  for (let i = start; i < source.length; i += 1) {
    const char = source[i];
    if (char === "\\") {
      i = readCssEscape(source, i + 1).end - 1;
    } else if (char === '"' || char === "'") {
      const quoted = readCssString(source, i);
      if (quoted === null) return -1;
      i = quoted.end - 1;
    } else if (char === open) {
      depth += 1;
    } else if (char === close && --depth === 0) {
      return i;
    }
  }
  return -1;
}
