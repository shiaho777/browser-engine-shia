/**
 * Text shaping seam (design.md §8.2; Requirements 15.3, 8.1, 8.3).
 *
 * ## Why this module exists — the reuse boundary, made physical
 *
 * The reuse-vs-build boundary (Requirement 8.1 / 8.3) says text shaping is a
 * piece of "irreducible dirty work" the engine **reuses** rather than
 * reimplements: design.md §11 names **HarfBuzz**. Inline layout (Requirement
 * 15.3) must "perform text shaping and line breaking through the reused
 * text-shaping library". This module is that boundary, expressed as a single
 * narrow interface — {@link TextShaper} — so the layout engine depends ONLY on
 * the abstract shaper and never on a concrete shaping implementation.
 *
 *   - **(a) This is the integration seam for HarfBuzz (Req 8.3).** A production
 *     HarfBuzz / harfbuzz-wasm binding implements `TextShaper.shapeLine` (font +
 *     text → glyph advances/positions) and is injected via
 *     `layout(..., { shaper })`. Dropping in the real library changes NOTHING in
 *     the layout algorithm: line breaking already consumes only the abstract
 *     {@link ShapedRun} (advances), so the dependency points the right way
 *     (layout → shaper interface ← HarfBuzz adapter), never the wrong way.
 *
 *   - **(b) Phase 1's "no real shaping" is gone.** The Phase 1 text box was a
 *     single crude line with an advance *estimate* and no break logic
 *     (`packages/layout` task 3.7). Inline layout now runs a real shape-then-
 *     break ALGORITHM (see `index.ts` `layoutInline`) that consumes this
 *     shaper's output to measure runs and wrap lines.
 *
 *   - **(c) The default shaper is a PLACEHOLDER for the native library, not a
 *     reimplementation of it.** {@link metricsShaper} computes advances from a
 *     fixed per-em ratio (a monospace-style metric) so the engine has a
 *     dependency-light, deterministic stand-in until the HarfBuzz adapter is
 *     wired in. It deliberately does NOT attempt HarfBuzz's actual intelligence
 *     (real font metrics, kerning, ligatures, complex-script reordering, bidi);
 *     reimplementing that would VIOLATE the reuse boundary. It is honest scaffold
 *     at the seam, clearly labelled, swappable in one line.
 *
 * The interface returns per-glyph advances (and a total) so that, once a real
 * shaper lands, paint can carry the actual {@link Glyph} run; this phase uses
 * only the advances to drive inline width + line breaking.
 *
 * This module is part of the *layout* stage and imports ONLY the frozen IR
 * (`@browser-engine/ir`) — the single sanctioned inter-stage channel.
 */
import { px } from "@browser-engine/ir";
import type { Px } from "@browser-engine/ir";

/**
 * The font parameters a shaper needs. `fontSize` and `fontWeight` come from
 * computed style; `direction`/`script`/`language` are the run's itemization
 * properties (layout derives them with `bidiRuns`/`scriptRuns` — RFC 0002) —
 * a real shaper feeds them to `hb_buffer_set_*`; the placeholders ignore them.
 */
/**
 * The raw computed font properties a CSS-aware shaper interprets (RFC 0005).
 * Strings cross this seam VERBATIM — parsing `font-family` lists, feature
 * syntax, and variation axes is the font package's job, not layout's. A
 * shaper may ignore the whole bag (the placeholders do).
 */
export interface CssFontSelection {
  readonly standardFamily?: true;
  /** Computed `font-family` list syntax (`"Georgia, 'Times New Roman', serif"`). */
  readonly family?: string;
  /** Computed `font-style` keyword (`normal`/`italic`/`oblique`). */
  readonly style?: string;
  /** Computed `font-stretch` (keyword or percentage). */
  readonly stretch?: string;
  /** Computed `font-kerning` (`auto`/`normal`/`none`). */
  readonly kerning?: string;
  /** Computed `font-variant-ligatures` keyword list (RFC 0006). */
  readonly variantLigatures?: string;
  /** Computed `font-variant-caps` keyword (RFC 0006). */
  readonly variantCaps?: string;
  /** Computed `font-variant-position` keyword (RFC 0006). */
  readonly variantPosition?: string;
  /** Computed `font-variant-east-asian` keyword list (RFC 0006). */
  readonly variantEastAsian?: string;
  /** Computed `font-variant-alternates` (functional notations, RFC 0006). */
  readonly variantAlternates?: string;
  /** Computed `font-variant-numeric` keyword list. */
  readonly variantNumeric?: string;
  /** Computed `font-feature-settings` (`"kern" 0, "liga" 1` …). */
  readonly featureSettings?: string;
  /** Computed `font-variation-settings` (`"wght" 700` …). */
  readonly variationSettings?: string;
  /** Computed `font-optical-sizing` (`auto`/`none`). */
  readonly opticalSizing?: string;
  /** Computed `font-synthesis` (`weight style`/`none` …). */
  readonly synthesis?: string;
}

export interface ShapingFont {
  /** The computed `font-size`, in CSS pixels — the per-em the metric scales by. */
  readonly fontSize: Px;
  /** Computed font-weight (100–900); absent ⇒ 400. */
  readonly fontWeight?: number;
  /** The font's ascent in em units (for baseline placement). Optional: shapers
   * that don't provide it default to 0.8 × fontSize. */
  readonly ascentEm?: number;
  /** The font's x-height in em units (OS/2 sxHeight). Absent ⇒ `vertical-align:
   * middle` uses 0.5em, so the rise stays 0.25em. */
  readonly xHeightEm?: number;
  /** The element's base writing direction (`direction` property) — used as the
   * UAX #9 itemization override. Per-run level parity still decides the buffer
   * direction handed to a real shaper; a bare `shapeLine` call without
   * itemization falls back to HarfBuzz's own detection when this is absent. */
  readonly direction?: "ltr" | "rtl";
  readonly textOrientation?: "upright" | "mixed" | "sideways";
  readonly vertical?: "standard" | "alternate";
  /** ISO 15924 script tag for the run ("Latn", "Hebr", "Arab", "Hani", …). */
  readonly script?: string;
  /** BCP 47 language tag for language-sensitive shaping. */
  readonly language?: string;
  /** The CSS font-selection block (RFC 0005) — family list, feature and
   * variation settings — carried verbatim for the shaper to interpret. */
  readonly css?: CssFontSelection;
}

/**
 * One shaped glyph (RFC 0002). `advance` is the pen movement in CSS pixels;
 * `xOffset`/`yOffset` are the draw offset from the pen position (`yOffset`
 * positive = DOWN, CSS-pixel space — a real shaper's font-units `y_offset`,
 * positive up, is negated at the seam). `glyphId` is the REAL font-local glyph
 * index the shaper selected on `faceIndex` (the pipeline face-table slot);
 * `cluster` is the UTF-16 offset of the glyph's cluster within the shaped run.
 *
 * The placeholder shapers emit `glyphId = codePoint, faceIndex = 0, offsets 0`
 * — honest scaffold, documented as such; only the HarfBuzz adapter produces
 * true font-local ids.
 */
export interface ShapedGlyph {
  readonly invisible?: true;
  readonly sizeScale?: number;
  readonly variations?: readonly import("@browser-engine/ir").FontAxisValue[];
  /** Horizontal advance contributed by this glyph, in CSS pixels. */
  readonly advance: Px;
  readonly glyphId: number;
  readonly faceIndex: number;
  readonly xOffset: Px;
  readonly yOffset: Px;
  readonly cluster: number;
  readonly verticalOrigin?: { readonly x: Px; readonly y: Px };
}

/**
 * The result of shaping a single run of text: the per-glyph advances and their
 * exact sum. `advance` is the run's total inline extent — the number inline
 * layout measures against the available width when breaking lines.
 */
export interface ShapedRun {
  /** Total inline advance of the run (the exact sum of `glyphs[*].advance`). */
  readonly advance: Px;
  /** Per-glyph advances, in run order. */
  readonly glyphs: readonly ShapedGlyph[];
}

export interface FontLineMetrics {
  readonly ascentEm?: number;
  readonly descentEm?: number;
  readonly lineGapEm?: number;
  readonly roundLineMetrics?: boolean;
  readonly ascentAdjustment?: number;
  readonly underlineOffsetEm?: number;
  readonly underlineThicknessEm?: number;
  readonly strikeoutOffsetEm?: number;
  readonly strikeoutThicknessEm?: number;
}

export function roundedFontAscent(ascent: number, descent: number, adjustment = 0): number {
  const rounded = Math.round(ascent);
  return rounded + Math.round((rounded + Math.round(descent)) * adjustment);
}

export function fontLineBounds(
  metrics: FontLineMetrics | undefined, fontSize: number,
): { readonly above: number; readonly below: number } | undefined {
  if (metrics?.ascentEm === undefined || metrics.descentEm === undefined) return undefined;
  const ascent = metrics.ascentEm * fontSize;
  const descent = metrics.descentEm * fontSize;
  const gap = Math.max(0, metrics.lineGapEm ?? 0) * fontSize;
  if (metrics.roundLineMetrics !== true) return { above: ascent + gap / 2, below: descent + gap / 2 };
  const roundedGap = Math.round(gap);
  const before = Math.floor(roundedGap / 2);
  return { above: roundedFontAscent(ascent, descent, metrics.ascentAdjustment) + before,
    below: Math.round(descent) + roundedGap - before };
}

/**
 * The text-shaping boundary (design.md §8.2 "layoutInline 内部调 HarfBuzz").
 *
 * A shaper turns a run of text plus a font into positioned glyph advances. This
 * is the ONLY surface the layout engine knows about; the concrete shaper —
 * the {@link metricsShaper} placeholder today, a HarfBuzz adapter tomorrow — is
 * injected, so reuse happens at this seam (Req 8.1 / 8.3).
 */
export interface TextShaper {
  /**
   * Shape a single run of text (no line breaking — that is layout's job, fed by
   * the returned advances) into glyph advances under `font`.
   */
  shapeLine(text: string, font: ShapingFont): ShapedRun;
  measureLine?(text: string, font: ShapingFont): MeasuredRun;
  /**
   * Font metrics the shaper resolved for `font`. Absent, or an absent
   * `xHeightEm`, keeps the 0.5em x-height approximation.
   */
  fontMetrics?(font: ShapingFont): FontLineMetrics & {
    readonly xHeightEm?: number;
    /** Positive: how far `vertical-align: sub` drops the baseline, in em. */
    readonly subscriptEm?: number;
    /** Positive: how far `vertical-align: super` raises the baseline, in em. */
    readonly superscriptEm?: number;
  } | undefined;
  glyphLineMetrics?(faceIndex: number, variations?: ShapedGlyph["variations"]): FontLineMetrics | undefined;
}

/**
 * Shaping cache (#83). Re-shaping the same word under the same font on every
 * layout pass is the hot path: a page's text repeats, and `getBoundingClientRect`
 * can force several layouts in one turn. Cache `shapeLine` results per shaper,
 * keyed by run text + every font property that affects glyph selection. The
 * cache is a WeakMap, so a discarded shaper (and its fonts) is collected; each
 * shaper's FIFO is bounded.
 */
const SHAPING_CACHE_LIMIT = 4096;
type MeasuredRun = Pick<ShapedRun, "advance"> & Partial<Pick<ShapedRun, "glyphs">>;
interface RunGroup {
  readonly key: string;
  readonly font: ShapingFont;
  runs: Map<string, MeasuredRun>;
}

interface ShapingCache {
  readonly groups: Map<string, RunGroup>;
  fifo: ({ group: RunGroup; text: string; cost: number } | undefined)[];
  size: number;
  oldest: number;
  cost: number;
  last?: RunGroup | undefined;
  previous?: RunGroup | undefined;
  third?: RunGroup | undefined;
  fourth?: RunGroup | undefined;
}

const shapingCaches = new WeakMap<TextShaper, ShapingCache>();

const selectionKeys = new WeakMap<CssFontSelection, string>();

function selectionKey(css: CssFontSelection | undefined): string {
  if (!css) return "";
  const known = selectionKeys.get(css);
  if (known !== undefined) return known;
  const key = JSON.stringify([
    css?.family ?? "",
    css?.standardFamily === true ? "standard" : "",
    css?.style ?? "",
    css?.stretch ?? "",
    css?.kerning ?? "",
    css?.variantLigatures ?? "",
    css?.variantCaps ?? "",
    css?.variantPosition ?? "",
    css?.variantEastAsian ?? "",
    css?.variantAlternates ?? "",
    css?.variantNumeric ?? "",
    css?.featureSettings ?? "",
    css?.variationSettings ?? "",
    css?.opticalSizing ?? "",
    css?.synthesis ?? "",
  ]);
  if (Object.isFrozen(css)) selectionKeys.set(css, key);
  return key;
}

function sameFont(group: RunGroup | undefined, font: ShapingFont, direction: ShapingFont["direction"],
  script: ShapingFont["script"]): group is RunGroup {
  if (!group) return false;
  const last = group.font;
  return last.fontSize === font.fontSize && last.fontWeight === font.fontWeight &&
    last.direction === direction && last.textOrientation === font.textOrientation &&
    last.vertical === font.vertical && last.script === script && last.language === font.language &&
    (last.css === font.css || selectionKey(last.css) === selectionKey(font.css));
}

function runFont(font: ShapingFont, direction: ShapingFont["direction"], script: ShapingFont["script"]): ShapingFont {
  if (direction !== undefined && script !== undefined) return { ...font, direction, script };
  return { ...font, ...(direction === undefined ? {} : { direction }), ...(script === undefined ? {} : { script }) };
}

function forgetGroup(cache: ShapingCache, group: RunGroup): void {
  cache.groups.delete(group.key);
  if (cache.last === group) cache.last = undefined;
  if (cache.previous === group) cache.previous = undefined;
  if (cache.third === group) cache.third = undefined;
  if (cache.fourth === group) cache.fourth = undefined;
}

/**
 * {@link TextShaper.shapeLine} through the per-shaper cache. Invalidate with
 * {@link clearShapingCache} when a font is registered/changed after shaping
 * has begun (FOUT-style late font loads).
 */
export function shapeLineCached(shaper: TextShaper, text: string, font: ShapingFont,
  direction?: ShapingFont["direction"], script?: ShapingFont["script"]): ShapedRun;
export function shapeLineCached(shaper: TextShaper, text: string, font: ShapingFont,
  direction: ShapingFont["direction"], script: ShapingFont["script"], measureOnly: true): MeasuredRun;
export function shapeLineCached(
  shaper: TextShaper,
  text: string,
  font: ShapingFont,
  direction = font.direction,
  script = font.script,
  measureOnly = false,
): MeasuredRun {
  const override = direction !== font.direction || script !== font.script;
  if (text.length > 512) return shaper.shapeLine(text, override ? runFont(font, direction, script) : font);
  let cache = shapingCaches.get(shaper);
  if (cache === undefined) {
    cache = { groups: new Map(), fifo: [], size: 0, oldest: 0, cost: 0 };
    shapingCaches.set(shaper, cache);
  }
  const reusable = !font.css || Object.isFrozen(font.css);
  let group = reusable && sameFont(cache.last, font, direction, script) ? cache.last
    : reusable && sameFont(cache.previous, font, direction, script) ? cache.previous
    : reusable && sameFont(cache.third, font, direction, script) ? cache.third
    : reusable && sameFont(cache.fourth, font, direction, script) ? cache.fourth : undefined;
  if (!group) {
    if (override) font = runFont(font, direction, script);
    const key = JSON.stringify([font.fontSize, font.fontWeight ?? 400, direction, font.textOrientation,
      font.vertical, script, font.language, selectionKey(font.css)]);
    if (key.length > 2048) return shaper.shapeLine(text, font);
    group = cache.groups.get(key);
    if (!group) {
      group = { key, font: reusable ? Object.freeze({ ...font }) : { ...font, css: { ...font.css } }, runs: new Map() };
      cache.groups.set(key, group);
    }
  }
  if (reusable && group !== cache.last) {
    if (group !== cache.previous) {
      if (group !== cache.third) cache.fourth = cache.third;
      cache.third = cache.previous;
    }
    cache.previous = cache.last;
    cache.last = group;
  }
  const hit = group.runs.get(text);
  if (hit && (measureOnly || hit.glyphs)) return hit;
  const prior = group.font;
  const request = direction === font.direction && script === font.script ? font
    : reusable && prior.css === font.css && prior.fontWeight === font.fontWeight &&
        prior.ascentEm === font.ascentEm && prior.xHeightEm === font.xHeightEm ? prior : runFont(font, direction, script);
  const shaped = measureOnly && shaper.measureLine ? shaper.measureLine(text, request) : shaper.shapeLine(text, request);
  const cost = Math.max(text.length, shaped.glyphs?.length ?? 0, 1);
  if (hit) {
    if (cost <= Math.max(1, text.length)) group.runs.set(text, shaped);
    return shaped;
  }
  if (cost > 65536) {
    if (!group.runs.size) forgetGroup(cache, group);
    return shaped;
  }
  let slot: ShapingCache["fifo"][number];
  while (cache.size === SHAPING_CACHE_LIMIT || cache.cost + cost > 65536) slot = dropOldestRun(cache, group);
  if (slot) {
    slot.text = text;
    slot.group = group;
    slot.cost = cost;
  } else slot = { group, text, cost };
  group.runs.set(text, shaped);
  cache.fifo[(cache.oldest + cache.size) % SHAPING_CACHE_LIMIT] = slot;
  cache.size++;
  cache.cost += cost;
  return shaped;
}

function dropOldestRun(cache: ShapingCache, preserve?: RunGroup) {
  const slot = cache.fifo[cache.oldest]!;
  cache.fifo[cache.oldest] = undefined;
  cache.oldest = (cache.oldest + 1) % SHAPING_CACHE_LIMIT;
  cache.size--;
  cache.cost -= slot.cost;
  slot.group.runs.delete(slot.text);
  if (slot.group !== preserve && !slot.group.runs.size) forgetGroup(cache, slot.group);
  return slot;
}

export function trimShapingCache(shaper: TextShaper, budget: number): void {
  const cache = shapingCaches.get(shaper);
  if (!cache || cache.cost <= budget) return;
  if (!(budget > 0)) {
    shapingCaches.delete(shaper);
    return;
  }
  while (cache.size && cache.cost > budget) dropOldestRun(cache);
  if (!cache.size) {
    shapingCaches.delete(shaper);
    return;
  }
  const kept = cache.fifo.slice(cache.oldest, cache.oldest + cache.size);
  if (kept.length < cache.size) kept.push(...cache.fifo.slice(0, cache.size - kept.length));
  cache.fifo = kept;
  cache.oldest = 0;
  for (const group of cache.groups.values()) group.runs = new Map(group.runs);
}

/** Drop cached shaping for `shaper` (font registration invalidated it). */
export function clearShapingCache(shaper: TextShaper): void {
  shapingCaches.delete(shaper);
}

/**
 * The per-em advance ratio the placeholder metric uses: each code unit advances
 * `fontSize * RATIO`. 0.5 approximates a monospace half-em glyph and matches the
 * Phase 1 text box's crude estimate (`fontSize * 0.5`), so swapping the Phase 1
 * single-line box for real shape+break does not perturb the existing
 * `<div>hello</div>` geometry. This constant lives ONLY in the placeholder; a
 * real shaper reads true font metrics instead.
 */
export const METRICS_ADVANCE_RATIO = 0.5;

/**
 * The default, dependency-light shaper: a deterministic **metrics placeholder**
 * standing in for the native HarfBuzz integration (see the module doc, point c).
 * Every code unit is given the same advance (`fontSize * {@link
 * METRICS_ADVANCE_RATIO}`), so a run's total advance is
 * `text.length * fontSize * RATIO`.
 *
 * This is NOT a reimplementation of HarfBuzz — it has no font tables, kerning,
 * ligatures, clusters, or complex-script handling. It exists so inline layout
 * has real, deterministic advances to break lines with until the HarfBuzz
 * adapter is injected via `layout(..., { shaper })`.
 */
export const metricsShaper: TextShaper = {
  shapeLine(text: string, font: ShapingFont): ShapedRun {
    const perGlyph = font.fontSize * METRICS_ADVANCE_RATIO;
    const glyphs: ShapedGlyph[] = [];
    // One advance per UTF-16 code unit. Sufficient for a metric placeholder;
    // a real shaper clusters code points into glyphs.
    for (let i = 0; i < text.length; i += 1) {
      glyphs.push({
        advance: px(perGlyph),
        glyphId: text.codePointAt(i) ?? 0,
        faceIndex: 0,
        xOffset: px(0),
        yOffset: px(0),
        cluster: i,
      });
    }
    return { advance: px(text.length * perGlyph), glyphs };
  },
};

/** The shaper used when a caller does not inject one (the metrics placeholder). */
export const defaultShaper: TextShaper = metricsShaper;

// ---------------------------------------------------------------------------
// Proportional metrics — a PLATFORM-AS-DATA upgrade to the monospace placeholder
// ---------------------------------------------------------------------------

/**
 * Per-glyph advance widths in EM units, expressed as DATA (one bucket per
 * width-class). This is the honest next step beyond {@link metricsShaper}'s one
 * monospace ratio: real fonts give `i` a far narrower advance than `m`, so text
 * width — and therefore line breaking — becomes PROPORTIONAL. These ratios are a
 * compact metrics table calibrated to a typical sans-serif; they are still a
 * METRIC PLACEHOLDER (no kerning, ligatures, clusters, or complex-script
 * shaping — that intelligence is HarfBuzz's, reused at the {@link TextShaper}
 * seam), but they are proportional rather than fixed-pitch.
 *
 * Adding/adjusting a glyph's advance is adding/editing ONE data row here; the
 * shaper, layout, paint, and rasterizer all consume the resulting advance with
 * no code change (Platform-as-Data).
 */
const ADVANCE_EM_BY_CLASS = {
  /** `i j l I . , ! ' : ; |` — the thinnest glyphs. */
  thin: 0.26,
  /** `f t r ( ) [ ] { } / \\ " space` — narrow glyphs. */
  narrow: 0.34,
  /** the default advance for an unlisted glyph (most lowercase + punctuation). */
  normal: 0.52,
  /** digits + most uppercase — a touch wider than lowercase. */
  wide: 0.62,
  /** `m w M W @` — the widest glyphs. */
  widest: 0.86,
} as const;

/** Membership lists driving {@link proportionalAdvanceEm} (DATA, one char per cell). */
const THIN_CHARS = "ijlI.,!':;|`";
const NARROW_CHARS = "ftr()[]{}/\\\" ";
const WIDE_CHARS = "0123456789ABCDEFGHIJKLNOPQRSTUVXYZ";
const WIDEST_CHARS = "mwMW@";

const ADVANCE_EM: ReadonlyMap<number, number> = (() => {
  const map = new Map<number, number>();
  const put = (chars: string, em: number): void => {
    for (const ch of chars) map.set(ch.codePointAt(0)!, em);
  };
  // Order matters least-to-most specific; later puts win for any overlap.
  put(WIDE_CHARS, ADVANCE_EM_BY_CLASS.wide);
  put(NARROW_CHARS, ADVANCE_EM_BY_CLASS.narrow);
  put(THIN_CHARS, ADVANCE_EM_BY_CLASS.thin);
  put(WIDEST_CHARS, ADVANCE_EM_BY_CLASS.widest);
  return map;
})();

/** The EM-advance of one code point under the proportional metrics table. */
export function proportionalAdvanceEm(codePoint: number): number {
  return ADVANCE_EM.get(codePoint) ?? ADVANCE_EM_BY_CLASS.normal;
}

/**
 * A PROPORTIONAL metrics shaper: each code unit advances `fontSize ×
 * proportionalAdvanceEm(cp)` rather than a single fixed ratio, so `"Wi"` and
 * `"il"` measure differently and line breaking honours real glyph widths. Still
 * a metrics placeholder at the HarfBuzz seam (no shaping intelligence), but
 * proportional — the honest fidelity step the pipeline injects via
 * `layout(..., { shaper: proportionalShaper })`.
 */
export const proportionalShaper: TextShaper = {
  shapeLine(text: string, font: ShapingFont): ShapedRun {
    const glyphs: ShapedGlyph[] = [];
    let total = 0;
    let i = 0;
    for (const ch of text) {
      // Iterating by code point (not UTF-16 unit) so astral glyphs measure once.
      const adv = font.fontSize * proportionalAdvanceEm(ch.codePointAt(0)!);
      for (let u = 0; u < ch.length; u += 1) {
        // Attribute the cluster advance to its first unit; trailing surrogate
        // halves contribute zero, keeping `glyphs.length === text.length`.
        glyphs.push({
          advance: px(u === 0 ? adv : 0),
          glyphId: ch.codePointAt(0)!,
          faceIndex: 0,
          xOffset: px(0),
          yOffset: px(0),
          cluster: i,
        });
      }
      total += adv;
      i += ch.length;
    }
    return { advance: px(total), glyphs };
  },
};
