/**
 * `registry.ts` — the font database `font-family` resolves against
 * (RFC 0005). A {@link FontRegistry} owns:
 *
 * - `faces` — the append-only MASTER TABLE a shaped glyph's `faceIndex`
 *   resolves against (the same array backends index per glyph — late appends
 *   are legal because lookups are per-glyph, never snapshot).
 * - named entries — faces registered eagerly (`register`) or probed lazily
 *   from font files (`registerFile`: only the `name`/`OS/2` tables are read
 *   up front; the `FontFace` materializes on first selection).
 * - generic aliases — CSS generic families (`sans-serif`, `monospace`, …)
 *   mapped onto real registered families.
 *
 * `resolve(families, opts)` returns ordered master-table indices — the exact
 * `faceOrder` list `HarfBuzzShaper.shape` consumes: requested families first
 * (each mapped to its best weight/style member), then generic-alias targets,
 * then the registry's default fallback chain for uncovered glyphs.
 */
import { segmentGraphemes } from "@browser-engine/ir";
import { readFontFile } from "./font-file.js";

import { readSfntFaceInfo, readSfntFaceInfoFromFile, type SfntFaceInfo } from "./names.js";
import { isGenericFamily, type FontVariation } from "./features.js";
import { fontMatchScore, matchWebFontDefinitions, normalizeFontFamily as normalize, sameFontStyle, type FontSelect } from "./font-matching.js";
import { readCollectionMember } from "./collection.js";
import { parseSfnt } from "./truetype.js";
import { includesCodePoint, type FontAxisLimits, type FontFace, type UnicodeRange } from "./types.js";
import type { SystemFontMatch, SystemFontMatcher } from "./system-fallback.js";

export type { FontSelect };

export interface FontRegistrationInfo extends Partial<SfntFaceInfo> {
  readonly unicodeRanges?: readonly UnicodeRange[];
  readonly sourceOrder?: number;
  readonly variationLimits?: FontAxisLimits;
  readonly variationDefaults?: readonly FontVariation[];
}

export interface WebFontDefinition {
  readonly info: FontRegistrationInfo;
  readonly face: FontFace | undefined;
  readonly failed: boolean;
  readonly blocked?: boolean;
  request(): void;
}

/** What a `font-family` name resolves to before materialization. */
interface RegistryEntry {
  readonly info: SfntFaceInfo;
  readonly sourceOrder?: number;
  readonly definition?: WebFontDefinition;
  /** Font file to read on first selection (lazy registrations). */
  readonly path?: string;
  /**
   * Page scope (RFC 0006): a face registered by an `@font-face` rule is
   * visible ONLY when `resolve`/`findLocal` is called with the same scope —
   * page-registered families never leak across pages/tabs, and scoped entries
   * never enter the default fallback chain (CSS Fonts §4: a webfont applies
   * only when its declared family is explicitly named).
   */
  readonly scope?: unknown;
  /** Position in the master table once materialized (-1 while pending). */
  tableIndex: number;
  extracted?: true;
}

const ignorable = /^\p{Default_Ignorable_Code_Point}$/u;

function coversText(face: FontFace, text: string): boolean {
  for (const character of text) {
    if (!ignorable.test(character) && face.glyphIdForCodePoint(character.codePointAt(0)!) === 0) return false;
  }
  return true;
}

function coversFrom(faces: readonly FontFace[], order: readonly number[], start: number, text: string): boolean {
  for (let i = start; i < order.length; i++) {
    if (coversText(faces[order[i]!]!, text)) return true;
  }
  return false;
}

function bestFontEntry(candidates: readonly RegistryEntry[], want: Required<FontSelect>, scope: unknown): RegistryEntry | undefined {
  let best: RegistryEntry | undefined;
  let bestScore = Infinity;
  for (const entry of candidates) {
    if (entry.scope !== undefined && entry.scope !== scope) continue;
    if (best?.scope !== undefined && entry.scope === undefined) continue;
    const score = fontMatchScore(entry.info, want);
    if (score < bestScore || best?.scope === undefined && entry.scope !== undefined) {
      bestScore = score;
      best = entry;
    }
  }
  return best;
}

export class FontRegistry {
  /**
   * The master face table — append-only, shared live with the shaper and the
   * backends' raster sources (they index it per glyph).
   */
  readonly faces: FontFace[] = [];
  readonly #byFamily = new Map<string, RegistryEntry[]>();
  readonly #byFile = new Map<string, readonly RegistryEntry[]>();
  readonly #generics = new Map<string, string | (() => string | null)>();
  readonly #eager: RegistryEntry[] = []; // eager registrations, registration order
  readonly #web = new Map<unknown, ReadonlyMap<string, RegistryEntry[]>>();
  readonly #documentFonts = new WeakMap<object, ReadonlyMap<string, RegistryEntry[]>>();
  readonly #entries = new WeakMap<WebFontDefinition, RegistryEntry>();
  readonly #webIndices = new WeakMap<FontFace, Map<string, number>>();
  readonly #systemMatches = new Map<string, number>();
  readonly #systemFontMatch: SystemFontMatcher | undefined;
  #revision = 0;
  #systemRevision = 0;
  readonly #documentRevisions = new WeakMap<object, number>();
  readonly #orders = new Map<string, { order: readonly number[]; bases: readonly string[] }>();

  get selectionRevision(): number { return this.#revision; }

  trimSystemMatches(): void {
    if (this.#systemMatches.size > 128) this.#systemMatches.clear();
  }

  selectionRevisionFor(scope: unknown): number {
    if (typeof scope !== "object" || scope === null) return this.#revision;
    return Math.max(this.#systemRevision, this.#documentRevisions.get(scope) ?? 0);
  }

  constructor(systemFontMatch?: SystemFontMatcher) {
    this.#systemFontMatch = systemFontMatch;
  }

  useWebFonts(scope: unknown, definitions: readonly WebFontDefinition[]): void {
    const document = typeof scope === "object" && scope !== null ? scope : undefined;
    if (!definitions.length && !(document === undefined ? this.#web.has(scope) : this.#documentFonts.has(document))) return;
    if (document !== undefined) this.#documentRevisions.set(document, ++this.#revision);
    else this.#revision++;
    if (definitions.length === 0) {
      if (document === undefined) this.#web.delete(scope);
      else this.#documentFonts.delete(document);
      return;
    }
    const families = new Map<string, RegistryEntry[]>();
    for (const definition of definitions) {
      const family = definition.info.family;
      if (family === undefined || family === null) continue;
      let entry = this.#entries.get(definition);
      if (entry === undefined) {
        const info = definition.info;
        entry = {
          info: {
            faceIndex: 0, family, weightClass: info.weightClass ?? null, widthClass: info.widthClass ?? null,
            italic: info.italic ?? false, subfamily: null, fullName: null, postscriptName: null,
            ...(info.weightRange === undefined ? {} : { weightRange: info.weightRange }),
          },
          definition, scope, tableIndex: -1,
        };
        this.#entries.set(definition, entry);
      }
      const key = normalize(family);
      const existing = families.get(key);
      if (existing === undefined) families.set(key, [entry]);
      else existing.push(entry);
    }
    if (document === undefined) this.#web.set(scope, families);
    else this.#documentFonts.set(document, families);
  }

  matchingWebFonts(families: readonly string[], selection: FontSelect, scope: unknown, text: string): WebFontDefinition[] {
    const web = typeof scope === "object" && scope !== null ? this.#documentFonts.get(scope) : this.#web.get(scope);
    if (web === undefined) return [];
    return matchWebFontDefinitions(families, selection, text, (family) =>
      web.get(family)?.flatMap((entry) => entry.definition === undefined ? [] : [entry.definition]));
  }

  #store(face: FontFace, info: FontRegistrationInfo | undefined): number {
    const index = this.faces.length;
    const ranges = info?.unicodeRanges;
    const limits = face.variationAxes === undefined ? undefined : info?.variationLimits;
    const defaults = face.variationAxes === undefined ? undefined : info?.variationDefaults;
    this.faces.push(ranges === undefined && limits === undefined && defaults === undefined ? face : {
      ...face,
      ...(ranges === undefined ? {} : { unicodeRanges: ranges }),
      ...(limits === undefined ? {} : { variationLimits: limits }),
      ...(defaults === undefined ? {} : { variationDefaults: defaults }),
      glyphIdForCodePoint: (codePoint) => includesCodePoint(ranges, codePoint) ? face.glyphIdForCodePoint(codePoint) : 0,
      metricsOf: (glyphId) => face.metricsOf(glyphId),
      outlineOf: (glyphId) => face.outlineOf(glyphId),
    });
    return index;
  }

  /**
   * Register an already-parsed face. `info` overrides the metadata read from
   * `face.data`'s `name`/`OS/2` tables (or stands in when the face carries no
   * bytes, e.g. programmatic faces). `scope` tags the entry as page-local
   * (RFC 0006 — an `@font-face` registration). Returns the master-table index.
   */
  register(face: FontFace, info?: FontRegistrationInfo, scope?: unknown): number {
    this.#systemRevision = ++this.#revision;
    const tableIndex = this.#store(face, info);
    let meta: SfntFaceInfo | null = null;
    if (face.data !== undefined) {
      try {
        meta =
          readSfntFaceInfo(face.data).find(
            (f) => f.faceIndex === (face.collectionIndex ?? 0),
          ) ?? null;
      } catch {
        meta = null;
      }
    }
    const merged: SfntFaceInfo = {
      faceIndex: face.collectionIndex ?? 0,
      family: info?.family ?? meta?.family ?? null,
      subfamily: info?.subfamily ?? meta?.subfamily ?? null,
      fullName: info?.fullName ?? meta?.fullName ?? null,
      postscriptName: info?.postscriptName ?? meta?.postscriptName ?? null,
      weightClass: info?.weightClass ?? meta?.weightClass ?? null,
      widthClass: info?.widthClass ?? meta?.widthClass ?? null,
      italic: info?.italic ?? meta?.italic ?? false,
      ...(info?.weightRange !== undefined ? { weightRange: info.weightRange } : {}),
    };
    const entry: RegistryEntry = {
      info: merged, scope, tableIndex,
      ...(info?.sourceOrder === undefined ? {} : { sourceOrder: info.sourceOrder }),
    };
    if (merged.family !== null) {
      const list = this.#byFamily.get(normalize(merged.family)) ?? [];
      list.push(entry);
      this.#byFamily.set(normalize(merged.family), list);
    }
    this.#eager.push(entry);
    this.#orders.clear();
    return tableIndex;
  }

  registerDeferredDefault(info: SfntFaceInfo, load: () => FontFace): number {
    const tableIndex = this.faces.length;
    Object.defineProperty(this.faces, tableIndex, {
      configurable: true, enumerable: true,
      get: () => {
        const value = load();
        Object.defineProperty(this.faces, tableIndex, { value, writable: true, configurable: true, enumerable: true });
        return value;
      },
    });
    const entry = { info, tableIndex };
    this.#eager.push(entry);
    this.#orders.clear();
    if (info.family !== null) {
      const name = normalize(info.family);
      const list = this.#byFamily.get(name) ?? [];
      list.push(entry);
      this.#byFamily.set(name, list);
    }
    this.#systemRevision = ++this.#revision;
    return tableIndex;
  }

  /**
   * Probe a font FILE — read its `name`/`OS/2` tables only (never glyph
   * data), register every face (collection members included) as a lazy entry.
   * Returns how many named faces were registered. Unreadable/non-sfnt files
   * contribute 0.
   */
  registerFile(path: string, metadata?: readonly SfntFaceInfo[]): number {
    if (this.#byFile.has(path)) return 0;
    let infos: readonly SfntFaceInfo[];
    try {
      infos = metadata ?? readSfntFaceInfoFromFile(path);
    } catch {
      return 0;
    }
    const entries: RegistryEntry[] = [];
    for (const info of infos) {
      if (info.family === null) continue;
      const entry: RegistryEntry = { info, path, tableIndex: -1 };
      const family = normalize(info.family);
      const list = this.#byFamily.get(family);
      if (list) list.push(entry);
      else this.#byFamily.set(family, [entry]);
      entries.push(entry);
    }
    if (entries.length) this.#systemRevision = ++this.#revision;
    this.#byFile.set(path, entries);
    return entries.length;
  }

  #entryForSystemFont(matched: SystemFontMatch): RegistryEntry | undefined {
    this.registerFile(matched.path);
    return this.#byFile.get(matched.path)?.find((face) => face.info.postscriptName === matched.postscriptName);
  }

  systemUiFamily(): string | null {
    const matched = this.#systemFontMatch?.("", "", "");
    return matched === undefined ? null : this.#entryForSystemFont(matched)?.info.family ?? null;
  }

  systemNamedFamily(postscriptName: string, language: string): string | undefined {
    const matched = this.#systemFontMatch?.(postscriptName, "", language);
    if (matched?.postscriptName !== postscriptName) return undefined;
    return this.#entryForSystemFont(matched)?.info.family ?? undefined;
  }

  #matchSystemFont(base: string, text: string, language: string): number {
    const key = JSON.stringify([base, text, language]);
    const previous = this.#systemMatches.get(key);
    if (previous !== undefined) return previous;
    const matched = this.#systemFontMatch?.(base, text, language);
    let index = -1;
    if (matched !== undefined) {
      const entry = this.#entryForSystemFont(matched);
      if (entry !== undefined) index = this.#materialize(entry);
    }
    if (this.#systemMatches.size >= 4096) this.#systemMatches.delete(this.#systemMatches.keys().next().value!);
    this.#systemMatches.set(key, index);
    return index;
  }

  /** Map a CSS generic family keyword onto a registered family name. */
  alias(generic: string, family: string | (() => string | null)): void {
    this.#systemRevision = ++this.#revision;
    this.#generics.set(normalize(generic), typeof family === "string" ? normalize(family) : family);
  }

  #aliasFor(name: string): string {
    const target = this.#generics.get(name);
    if (typeof target !== "function") return target ?? name;
    const family = target();
    const resolved = family === null ? name : normalize(family);
    this.#generics.set(name, resolved);
    return resolved;
  }

  primaryFace(families: readonly string[], sel: FontSelect, scope: unknown): number | undefined {
    const web = typeof scope === "object" && scope !== null ? this.#documentFonts.get(scope) : this.#web.get(scope);
    const want = { weight: sel.weight ?? 400, italic: sel.italic ?? false, widthClass: sel.widthClass ?? 5 };
    for (const raw of families) {
      const name = normalize(raw);
      const alias = isGenericFamily(name) ? this.#aliasFor(name) : name;
      const key = this.#aliasFor(alias);
      if (web?.has(key)) return;
      const candidates = this.#byFamily.get(key);
      if (!candidates) continue;
      const best = bestFontEntry(candidates, want, scope);
      if (!best) continue;
      if (best.scope !== undefined || best.definition !== undefined) return;
      const index = this.#materialize(best);
      if (index < 0) continue;
      if (this.faces[index]?.data) return index;
      return;
    }
    return;
  }

  /** All registered family names (normalized, deduped) — diagnostics. */
  families(): string[] {
    return [...this.#byFamily.keys()].sort();
  }

  /** Materialize an entry into the master table (append-once). */
  #materialize(entry: RegistryEntry): number {
    if (entry.tableIndex !== -1) {
      // >= 0: already materialized. -2: known-bad (unreadable),
      // never retried — a retry would re-read a multi-MB file per shaping call.
      return entry.tableIndex >= 0 ? entry.tableIndex : -1;
    }
    if (entry.definition !== undefined) {
      const face = entry.definition.face;
      if (face === undefined) return -1;
      const info = entry.definition.info;
      const key = JSON.stringify([info.unicodeRanges, info.variationLimits, info.variationDefaults]);
      let indices = this.#webIndices.get(face);
      if (!indices) this.#webIndices.set(face, indices = new Map<string, number>());
      const index = indices.get(key);
      if (index !== undefined) return entry.tableIndex = index;
      entry.tableIndex = this.#store(face, info);
      if (indices.size < 64 && key.length <= 4096) indices.set(key, entry.tableIndex);
      return entry.tableIndex;
    }
    if (entry.path === undefined) return -1;
    let face: FontFace;
    try {
      const loaded = this.#byFile.get(entry.path)?.find(member => member.tableIndex >= 0 && !member.extracted);
      const shared = loaded === undefined ? undefined : this.faces[loaded.tableIndex]?.data;
      const member = shared === undefined ? readCollectionMember(entry.path, entry.info.faceIndex) : undefined;
      if (member) entry.extracted = true;
      face = member ? parseSfnt(member) : parseSfnt(shared ?? readFontFile(entry.path), entry.info.faceIndex);
      if (this.#systemFontMatch !== undefined && entry.info.postscriptName !== null) {
        face = { ...face, systemFont: { path: entry.path, postscriptName: entry.info.postscriptName } };
      }
    } catch {
      entry.tableIndex = -2;
      return -1;
    }
    entry.tableIndex = this.faces.length;
    this.faces.push(face);
    return entry.tableIndex;
  }

  /**
   * The default fallback chain: every eagerly-registered face, ordered by
   * weight distance from `sel.weight` (stable) — so a 700 run leads with the
   * registered bold face, exactly the pipeline's old bold-order rule.
   */
  defaultOrder(sel: FontSelect = {}): readonly number[] {
    const want: Required<FontSelect> = {
      weight: sel.weight ?? 400,
      italic: sel.italic ?? false,
      widthClass: sel.widthClass ?? 5,
    };
    return this.#defaults(want).order;
  }

  #defaults(want: Required<FontSelect>) {
    const key = `${want.weight}/${want.widthClass}/${+want.italic}`;
    const cached = this.#orders.get(key);
    if (cached) return cached;
    const entries = this.#eager.filter(e => e.scope === undefined)
      .sort((a, b) => fontMatchScore(a.info, want) - fontMatchScore(b.info, want));
    const order: number[] = [];
    const bases: string[] = [];
    for (const entry of entries) {
      if (entry.tableIndex >= 0) order.push(entry.tableIndex);
      if (entry.info.postscriptName !== null) bases.push(entry.info.postscriptName);
    }
    const defaults = { order: Object.freeze(order), bases };
    if (this.#orders.size >= 64) this.#orders.delete(this.#orders.keys().next().value!);
    this.#orders.set(key, defaults);
    return defaults;
  }

  /**
   * Resolve a `local()`/`@font-face src: local(...)` name (RFC 0006): match the
   * registered PostScript name, full name, or family (in that priority), then
   * materialize the winner. Scoped entries are considered only for the matching
   * `scope`. Returns a master-table index or `-1`.
   */
  findLocal(name: string, scope?: unknown): number {
    const want = normalize(name);
    if (want === "") return -1;
    const visible = (e: RegistryEntry): boolean =>
      e.scope === undefined || e.scope === scope;
    // Unique entries across both indexes (eager entries also sit in byFamily).
    const entries: RegistryEntry[] = [];
    const seen = new Set<RegistryEntry>();
    for (const pool of [this.#eager, ...this.#byFamily.values()]) {
      for (const entry of pool) {
        if (!seen.has(entry)) {
          seen.add(entry);
          entries.push(entry);
        }
      }
    }
    // Field priority per CSS Fonts §4.4: postscriptName > fullName > family.
    for (const field of ["postscriptName", "fullName", "family"] as const) {
      for (const entry of entries) {
        if (!visible(entry)) continue;
        const value = entry.info[field];
        if (value !== null && normalize(value) === want) {
          return this.#materialize(entry);
        }
      }
    }
    return -1;
  }

  /**
   * Resolve a `font-family` list to ordered master-table indices:
   * requested families (best weight/style member each), then generic-alias
   * targets, then the default chain — deduped, unknowns skipped.
   */
  resolve(
    families: readonly string[], sel: FontSelect = {}, scope?: unknown, text?: string, metrics: boolean | "character" = false,
    hide?: (codePoint: number) => void, language = "", standardFallbackFamily?: string,
  ): number[] {
    const want: Required<FontSelect> = {
      weight: sel.weight ?? 400,
      italic: sel.italic ?? false,
      widthClass: sel.widthClass ?? 5,
    };
    const order: number[] = [];
    let seen: Set<number> | undefined;
    const push = (idx: number): void => {
      if (idx < 0) return;
      if (!seen && order.length >= 8) seen = new Set(order);
      if (seen ? seen.has(idx) : order.includes(idx)) return;
      seen?.add(idx);
      order.push(idx);
    };
    const web = typeof scope === "object" && scope !== null ? this.#documentFonts.get(scope) : this.#web.get(scope);
    const needed = web === undefined || text === undefined || !families.some((family) => web.has(normalize(family)))
      ? undefined : new Set<number>();
    if (needed !== undefined) {
      for (const char of text!) needed.add(char.codePointAt(0)!);
    }
    const systemFallback = this.#systemFontMatch !== undefined && !metrics && !!text;
    let firstBase: string | undefined;
    let otherBases: Set<string> | undefined;
    const consider = (entry: RegistryEntry): void => {
      let index = this.#materialize(entry);
      const definition = entry.definition;
      if (needed !== undefined && needed.size > 0 && index < 0 && definition !== undefined && !definition.failed) {
        const ranges = definition.info.unicodeRanges;
        if ([...needed].some((codePoint) => includesCodePoint(ranges, codePoint))) {
          definition.request();
          index = this.#materialize(entry);
          if (index < 0 && !definition.failed) {
            for (const codePoint of needed) {
              if (!includesCodePoint(ranges, codePoint)) continue;
              if (definition.blocked === true) hide?.(codePoint);
              needed.delete(codePoint);
            }
          }
        }
      }
      if (systemFallback && index >= 0 && entry.info.postscriptName !== null) {
        const name = entry.info.postscriptName;
        if (firstBase === undefined) firstBase = name;
        else if (firstBase !== name) (otherBases ??= new Set([firstBase])).add(name);
      }
      push(index);
      if (needed !== undefined && index >= 0) {
        const face = this.faces[index]!;
        for (const codePoint of needed) {
          const supported = metrics === true ? includesCodePoint(face.unicodeRanges, codePoint) : face.glyphIdForCodePoint(codePoint) !== 0;
          if (supported) needed.delete(codePoint);
        }
      }
    };
    const bestEntry = (candidates: readonly RegistryEntry[]) => bestFontEntry(candidates, want, scope);
    const resolveName = (name: string): void => {
      const key = this.#aliasFor(name);
      const candidates = web?.get(key) ?? this.#byFamily.get(key);
      if (candidates === undefined || candidates.length === 0) return;
      const best = bestEntry(candidates);
      if (best === undefined) return;
      if (best.scope === undefined && best.definition === undefined) {
        consider(best);
        return;
      }
      const composite = candidates.filter((entry) => entry.scope === scope && sameFontStyle(entry.info, best.info));
      composite.reverse().sort((a, b) => (b.sourceOrder ?? 0) - (a.sourceOrder ?? 0));
      for (const entry of composite) consider(entry);
    };
    for (const raw of families) {
      const name = normalize(raw);
      if (isGenericFamily(name)) resolveName(this.#aliasFor(name));
      else resolveName(name);
    }
    const checked = order.length;
    const supported = !metrics && text !== undefined && (standardFallbackFamily !== undefined || systemFallback) &&
      coversFrom(this.faces, order, 0, text);
    if (standardFallbackFamily !== undefined && (checked === 0 || !metrics && text !== undefined && !supported)) {
      resolveName(normalize(standardFallbackFamily));
    }
    if (metrics === "character" && order.length > 0) return order;
    if (systemFallback && text && !supported && !coversFrom(this.faces, order, checked, text)) {
      const fallbackBases: Set<string> = otherBases ?? new Set([firstBase ?? ""]);
      const sans = bestEntry(this.#byFamily.get(this.#aliasFor("sans-serif")) ?? []);
      if (sans?.info.postscriptName) fallbackBases.add(sans.info.postscriptName);
      for (const base of this.#defaults(want).bases) fallbackBases.add(base);
      for (const { segment } of segmentGraphemes(text)) {
        if (order.some((index) => coversText(this.faces[index]!, segment))) continue;
        for (const base of fallbackBases) {
          const index = this.#matchSystemFont(base, segment, language);
          if (index >= 0 && coversText(this.faces[index]!, segment)) {
            push(index);
            break;
          }
        }
      }
    }
    for (const idx of this.#defaults(want).order) push(idx);
    return order;
  }
}
