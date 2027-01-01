/**
 * `fontface.ts` — `@font-face` descriptor parsing (RFC 0006).
 *
 * The css-parser preserves `@font-face` blocks as raw declaration lists on
 * `StyleSheet.fontFaces`; THIS module turns a declaration list into a typed
 * {@link FontFaceDescriptor}: the declared family, the ordered `src` source
 * list (`local()`/`url()` + `format()`/`tech()` hints), and the face
 * descriptors (`font-weight` incl. ranges, `font-style`, `font-stretch`) that
 * OVERRIDE the face's own name-table metadata when matching (CSS Fonts §4.3:
 * the descriptor describes the downloaded face — a Regular file declared as
 * `font-weight: 700` IS the family's bold member).
 *
 * Everything here is pure string parsing — no I/O. Fetching `url()` bytes and
 * resolving `local()` names belongs to the wiring layer (cli's webfonts.ts).
 */

import type { FontAxisLimits, UnicodeRange } from "./types.js";
import { decodeFontName, splitTopLevelCommas, fontObliqueAngle, fontStretchPercent, fontStretchWidthClass, parseVariationSettings, type FontVariation } from "./features.js";
export { fontStretchWidthClass } from "./features.js";

/** One `src` item, in descriptor order. */
export type FontFaceSource =
  | { readonly kind: "local"; readonly name: string }
  | {
      readonly kind: "url";
      readonly url: string;
      /** Lowercased `format()` hint (`"truetype"`, `"woff"`, `"woff2"`, …). */
      readonly format?: string | undefined;
    };

export type FontDisplay = "auto" | "block" | "swap" | "fallback" | "optional";

/** The parsed `@font-face` block. */
export interface FontFaceDescriptor {
  /** The declared family name (required — a face with no family matches nothing). */
  readonly family: string;
  readonly familyName?: string;
  /** Ordered `src` candidates — first usable wins. */
  readonly sources: readonly FontFaceSource[];
  /** Declared weight: a single class, or an inclusive `[lo, hi]` range. */
  readonly weight: { readonly lo: number; readonly hi: number };
  /** Declared style: true ⇔ italic/oblique (angle unimplemented — oblique counts as italic). */
  readonly italic: boolean;
  /** Declared stretch as an OS/2 width class 1..9 (5 = normal). */
  readonly widthClass: number;
  readonly unicodeRanges?: readonly UnicodeRange[];
  readonly display?: FontDisplay;
  readonly variationLimits: FontAxisLimits;
  readonly variationDefaults?: readonly FontVariation[];
}

/** Minimal declaration shape — structurally satisfied by the IR `Declaration`. */
interface Decl {
  readonly property: string;
  readonly value: string;
  readonly important?: boolean;
}

function unquote(s: string): string {
  const t = s.trim();
  const m = /^(['"])(.*)\1$/s.exec(t);
  const inner = m !== null ? (m[2] ?? "") : t;
  return decodeFontName(inner, false);
}

/** Parse one `src` item into a source, or `null` when unparseable. */
function parseSource(item: string): FontFaceSource | null {
  let m = /^local\(\s*(.*?)\s*\)\s*(.*)$/is.exec(item);
  if (m !== null) {
    const name = unquote(m[1] ?? "");
    if (name === "") return null;
    // Trailing `format()`/`tech()` after local() is malformed; accept anyway.
    return { kind: "local", name };
  }
  m = /^url\(\s*(.*?)\s*\)\s*(.*)$/is.exec(item);
  if (m === null) return null;
  const url = unquote(m[1] ?? "");
  if (url === "") return null;
  const rest = (m[2] ?? "").trim();
  const fm = /^format\(\s*(.*?)\s*\)/is.exec(rest);
  const tm = /^tech\(\s*(.*?)\s*\)/is.exec(rest);
  const format = fm !== null ? unquote(fm[1] ?? "").toLowerCase() : undefined;
  if (tm !== null) {
    // `tech()` we don't implement (variations/color/palettes negotiated
    // elsewhere) — any declared tech we can't satisfy disqualifies the source.
    const techs = unquote(tm[1] ?? "").toLowerCase();
    const known = new Set(["variations", "color-cbdt", "color-colrv0", "color-colrv1", "color-sbix", "color-svg", "palettes", "incremental"]);
    if (techs.split(/\s+/).some((t) => !known.has(t))) return null;
  }
  return format === undefined
    ? { kind: "url", url }
    : { kind: "url", url, format };
}

function parseUnicodeRanges(value: string): readonly UnicodeRange[] | undefined {
  const ranges: UnicodeRange[] = [];
  for (const item of value.split(",")) {
    const range = /^u\+([0-9a-f]{1,6})(?:-([0-9a-f]{1,6}))?$|^u\+([0-9a-f]*\?+)$/i.exec(item.trim());
    if (range === null) return undefined;
    const [, lower, upper, wildcard] = range;
    if (wildcard !== undefined && wildcard.length > 6) return undefined;
    const start = Number.parseInt(lower ?? wildcard!.replace(/\?/g, "0"), 16);
    const end = Number.parseInt(upper ?? lower ?? wildcard!.replace(/\?/g, "f"), 16);
    if (start > end || end > 0x10ffff) return undefined;
    ranges.push([start, end]);
  }
  ranges.sort((a, b) => a[0] - b[0]);
  const merged: UnicodeRange[] = [];
  for (const [start, end] of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1] + 1) {
      merged[merged.length - 1] = [last[0], Math.max(last[1], end)];
    } else {
      merged.push([start, end]);
    }
  }
  return merged;
}

/**
 * Parse an `@font-face` declaration list into a descriptor. Returns `null`
 * when the block lacks the two REQUIRED descriptors (`font-family` or a usable
 * `src`) — per CSS Fonts §4.4 the rule is then invalid and dropped.
 */
export function parseFontFaceRule(decls: readonly Decl[], binary = false): FontFaceDescriptor | null {
  let family: string | null = null;
  const sources: FontFaceSource[] = [];
  let weight: { lo: number; hi: number } = { lo: 400, hi: 400 };
  let italic = false;
  let widthClass = 5;
  let unicodeRanges: readonly UnicodeRange[] | undefined;
  let display: FontDisplay | undefined;
  const variationLimits: Record<string, readonly [number, number]> = { wght: [400, 400], wdth: [100, 100], ital: [0, 0], slnt: [0, 0] };
  let variationDefaults: readonly FontVariation[] | undefined;

  for (const decl of decls) {
    const prop = decl.property.trim().toLowerCase();
    const value = decl.value.trim();
    switch (prop) {
      case "font-family": {
        family = unquote(value);
        break;
      }
      case "src": {
        for (const item of splitTopLevelCommas(value)) {
          const src = parseSource(item);
          if (src !== null) sources.push(src);
        }
        break;
      }
      case "font-weight": {
        const keyword = value.toLowerCase();
        const values = (keyword === "normal" ? "400" : keyword === "bold" ? "700" : keyword).split(/\s+/).map(Number);
        if (keyword === "auto") {
          delete variationLimits["wght"];
          weight = { lo: 400, hi: 400 };
        } else if (values.length <= 2 && values.every((number) => number >= 1 && number <= 1000)) {
          weight = { lo: Math.min(...values), hi: Math.max(...values) };
          variationLimits["wght"] = [weight.lo, weight.hi];
        }
        break;
      }
      case "font-style": {
        const [keyword, ...args] = value.toLowerCase().split(/\s+/);
        if (keyword === "auto") {
          delete variationLimits["ital"];
          delete variationLimits["slnt"];
          italic = false;
        } else if (keyword === "normal" || keyword === "italic") {
          italic = keyword === "italic";
          variationLimits["ital"] = italic ? [1, 1] : [0, 0];
          variationLimits["slnt"] = italic ? [-14, -14] : [0, 0];
        } else if (keyword === "oblique" && args.length <= 2) {
          const angles = args.length === 0 ? [14] : args.map(fontObliqueAngle);
          if (angles.every((angle): angle is number => angle !== undefined)) {
            italic = true;
            variationLimits["ital"] = [0, 0];
            variationLimits["slnt"] = [-Math.max(...angles), -Math.min(...angles)];
          }
        }
        break;
      }
      case "font-stretch":
      case "font-width": {
        const keyword = value.toLowerCase();
        const tokens = keyword.split(/\s+/);
        const percents = tokens.map(fontStretchPercent);
        if (keyword === "auto") {
          delete variationLimits["wdth"];
          widthClass = 5;
        } else if (tokens.length <= 2 && percents.every((percent): percent is number => percent !== undefined)) {
          variationLimits["wdth"] = [Math.min(...percents), Math.max(...percents)];
          const approximate = Math.max(Math.min(100, variationLimits["wdth"][1]), variationLimits["wdth"][0]);
          widthClass = fontStretchWidthClass(`${approximate}%`) ?? 5;
        }
        break;
      }
      case "unicode-range": {
        if (!decl.important) unicodeRanges = parseUnicodeRanges(value) ?? unicodeRanges;
        break;
      }
      case "font-display": {
        const keyword = value.toLowerCase();
        if (!decl.important && (keyword === "auto" || keyword === "block" || keyword === "swap" ||
          keyword === "fallback" || keyword === "optional")) display = keyword;
        break;
      }
      case "font-variation-settings": {
        const parsed = parseVariationSettings(value);
        if (!decl.important && (parsed.length > 0 || value.toLowerCase() === "normal")) variationDefaults = parsed;
        break;
      }
      default:
        break;
    }
  }

  if (family === null || family === "" || (!binary && sources.length === 0)) return null;
  return {
    family: family.toLowerCase(), familyName: family, sources, weight, italic, widthClass, variationLimits,
    ...(unicodeRanges === undefined ? {} : { unicodeRanges }),
    ...(display === undefined ? {} : { display }),
    ...(variationDefaults === undefined ? {} : { variationDefaults }),
  };
}

/** Extract the descriptors of every `fontFaces` rule on a sheet list. */
export function collectFontFaceDescriptors(
  sheets: readonly { readonly fontFaces?: readonly { readonly declarations: readonly Decl[] }[] | undefined }[],
): FontFaceDescriptor[] {
  const out: FontFaceDescriptor[] = [];
  for (const sheet of sheets) {
    for (const rule of sheet.fontFaces ?? []) {
      const d = parseFontFaceRule(rule.declarations);
      if (d !== null) out.push(d);
    }
  }
  return out;
}

/**
 * Whether a declared `format()` hint names a container we can decode. An
 * unsupported format disqualifies only that `src` item (CSS Fonts §4.3 walks
 * the list). `undefined` (no hint) is optimistic — the byte sniff decides.
 */
export function fontFaceFormatSupported(format: string | undefined): boolean {
  if (format === undefined) return true;
  return new Set([
    "truetype",
    "opentype",
    "truetype-variations",
    "opentype-variations",
    "woff",
    "woff2",
    "woff2-variations",
    "collection",
  ]).has(format);
}
