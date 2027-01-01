import * as hb from "harfbuzzjs";
import { localRendererIndex, systemFontIndex } from "./font-index.js";
import { rendererGroupOrigin, suppliedFonts } from "./renderer-fonts.js";
import { readdirSync } from "node:fs";
import { join } from "node:path";

import { px, segmentGraphemes, type ComputedStyle } from "@browser-engine/ir";
import type { SvgFontSource } from "@browser-engine/backend";
import {
  builtinFont,
  cssFontFeatures,
  discoverSystemFontDirs,
  faceTableRasterSource,
  fontStretchWidthClass,
  fontStretchPercent,
  FontRegistry,
  HarfBuzzShaper,
  includesCodePoint,
  loadPreferredSystemBoldFont,
  loadPreferredSystemFont,
  parseFontFamilyList,
  readSfntFaceInfo,
  readSfntFaceInfoFromFile,
  preferredSystemTrueTypePath,
  preferredSystemBoldPath,
  parseVariationSettings,
  resolveFontVariations,
  systemFontMatch,
  variationKey,
  variationMetrics,
  type FontFace,
  type GlyphRasterSource,
  type HarfBuzzGlyph,
  type FontVariationRequest,
  type ShapeOptions,
} from "@browser-engine/font";
import { clearShapingCache, trimShapingCache, fontLineBounds, fontSelection, type ShapingFont, type ShapedRun, type TextShaper } from "@browser-engine/layout";

import { webFontRevision } from "./webfont-state.js";
import { BROWSER_LANGUAGES } from "./preferences.js";

// ---------------------------------------------------------------------------
// The pipeline font registry (RFC 0005): eager default chain + lazily probed
// system font files. `registry.faces` is the master table — append-only, the
// same array the shaper's faceIndex and the backends' raster sources index.
// ---------------------------------------------------------------------------
if (process.platform === "darwin" && suppliedFonts && !suppliedFonts.systemFonts) {
  suppliedFonts.systemFonts = localRendererIndex(readSfntFaceInfoFromFile);
}
const uiMatch = suppliedFonts?.systemUiFont;
const registry = new FontRegistry(uiMatch && systemFontMatch ? (base, text, language) =>
  !base && !text && !language ? uiMatch : systemFontMatch?.(base, text, language) : systemFontMatch);

const legacySansFamily = (() => {
  const path = preferredSystemTrueTypePath();
  if (path && /(?:Arial Unicode\.ttf|arialuni\.ttf|NotoSansCJK-Regular\.ttc)$/i.test(path)) {
    try {
      const info = suppliedFonts?.systemFonts?.get(path)?.faces[0] ?? readSfntFaceInfoFromFile(path)[0];
      if (info?.family && /^(?:ArialUnicodeMS|NotoSansCJK[a-z]+-Regular)$/i.test(info.postscriptName ?? "")) {
        registry.registerDeferredDefault({ ...info, weightClass: 400 }, () => loadPreferredSystemFont() ?? builtinFont());
        return info.family;
      }
    } catch (error) {
      if (process.env["SHIA_RENDER_TRACE"] === "1") console.error("[shia-default-font]", error);
    }
  }
  const face = loadPreferredSystemFont();
  if (face === null) return null;
  registry.register(face, { weightClass: 400 });
  if (!face.data) return null;
  try {
    return readSfntFaceInfo(face.data)[face.collectionIndex ?? 0]?.family ?? null;
  } catch {
    return null;
  }
})();
const boldIndex = (() => {
  const path = suppliedFonts?.systemFonts && preferredSystemBoldPath();
  const info = path && suppliedFonts?.systemFonts?.get(path)?.faces[0];
  if (info && info.faceIndex === 0 && /^(?:Arial-BoldMT|DejaVuSans-Bold|NotoSans-Bold)$/.test(info.postscriptName ?? "")) {
    return registry.registerDeferredDefault({ ...info, weightClass: 700 }, () => loadPreferredSystemBoldFont() ?? builtinFont());
  }
  const face = loadPreferredSystemBoldFont();
  return face === null ? -1 : registry.register(face, { weightClass: 700 });
})();
registry.register(builtinFont(), {
  family: "browser-engine-builtin",
  weightClass: 400,
});

// Probe the platform font directories: `name`/`OS/2` tables only — glyph data
// materializes lazily on first selection (registry.registerFile).
{
  const fontIndex = suppliedFonts?.systemFonts ??
    (process.platform === "linux" || process.platform === "darwin" ? systemFontIndex() : undefined);
  for (const dir of discoverSystemFontDirs()) {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (!/\.(ttf|ttc|otf)$/i.test(name)) continue;
      const path = join(dir, name);
      registry.registerFile(path, fontIndex?.get(path)?.faces);
    }
  }

  if (process.platform === "linux" && fontIndex) {
    for (const [path, metadata] of fontIndex) registry.registerFile(path, metadata.faces);
  }

  if (suppliedFonts?.systemFonts) delete suppliedFonts.systemFonts;
}

// ---- generic family aliases ------------------------------------------------
// `sans-serif`/`system-ui` anchor on the pipeline's preferred face's own
// family name; the others pick the first probed candidate that exists.
const known = new Set(registry.families());
function firstFamily(candidates: readonly string[]): string | null {
  for (const c of candidates) {
    if (known.has(c.toLowerCase())) return c;
  }
  return null;
}

const SERIF_FAMILY = firstFamily([
  ...(process.platform === "darwin" ? ["times"] : []),
  "times new roman",
  "times",
  "liberation serif",
  "georgia",
  "new york",
  "noto serif",
  "dejavu serif",
  "songti sc",
  "simsun",
]);
const UI_MONO_FAMILY = firstFamily([
  "menlo",
  "courier new",
  "courier",
  "monaco",
  "dejavu sans mono",
  "noto sans mono",
  "sf mono",
]);
const MONO_FAMILY = firstFamily(process.platform === "darwin" ? ["courier"] : ["liberation mono"]) ?? UI_MONO_FAMILY;
const CURSIVE_FAMILY = firstFamily([
  "comic sans ms",
  "apple chancery",
  "snell roundhand",
  "caveat",
]);
const FANTASY_FAMILY = firstFamily(["papyrus", "impact", "copperplate"]);
const MATH_FAMILY = firstFamily(["stix two math", "cambria math", "latin modern math"]);
const SANS_FAMILY = (systemFontMatch === undefined ? null : firstFamily(["helvetica", "arial"])) ?? legacySansFamily;
export const browserFontPreferences = Object.freeze({
  initialFontFamily: process.platform === "darwin" && SERIF_FAMILY === "times" ? "Times" : "serif",
  fixedFontSize: 13,
  minimumLogicalFontSize: process.platform === "darwin" ? 12 : 0,
});

registry.alias("sans-serif", SANS_FAMILY ?? "sans-serif");
let resolvedUiFamily: string | null | undefined;
function uiFamily(): string | null {
  if (resolvedUiFamily === undefined) resolvedUiFamily = registry.systemUiFamily() ?? SANS_FAMILY;
  return resolvedUiFamily;
}
registry.alias("system-ui", uiFamily);
registry.alias("ui-sans-serif", uiFamily);
if (process.platform === "darwin") registry.alias("blinkmacsystemfont", uiFamily);
if (SERIF_FAMILY !== null) {
  registry.alias("serif", SERIF_FAMILY);
  registry.alias("ui-serif", SERIF_FAMILY);
}
if (MONO_FAMILY !== null) {
  registry.alias("monospace", MONO_FAMILY);
  registry.alias("ui-monospace", UI_MONO_FAMILY ?? MONO_FAMILY);
}
if (CURSIVE_FAMILY !== null) registry.alias("cursive", CURSIVE_FAMILY);
if (FANTASY_FAMILY !== null) registry.alias("fantasy", FANTASY_FAMILY);
if (MATH_FAMILY !== null) registry.alias("math", MATH_FAMILY);
registry.alias("ui-rounded", CURSIVE_FAMILY ?? SANS_FAMILY ?? "sans-serif");
registry.alias(
  "emoji",
  firstFamily(["apple color emoji", "noto color emoji", "segoe ui emoji"]) ?? "sans-serif",
);
registry.alias("fangsong", firstFamily(["fangsong", "stfangsong", "songti sc"]) ?? "serif");

/** The pipeline's live font registry — exported for tests and tooling. */
export const pipelineFontRegistry: FontRegistry = registry;

function faceList(indices: number[]): readonly FontFace[] {
  const result: FontFace[] = [];
  indices.forEach((index, i) => Object.defineProperty(result, i, { enumerable: true, get: () => registry.faces[index] }));
  return result;
}

const defaultIndices = Array.from({ length: registry.faces.length }, (_, index) => index);
export const pipelineFaces = faceList(defaultIndices);
export const pipelineBoldFaces = boldIndex < 0 ? pipelineFaces : faceList([boldIndex, ...defaultIndices.filter(index => index !== boldIndex)]);

/**
 * The MASTER FACE TABLE — the registry's live append-only array: a shaped
 * glyph's `faceIndex` resolves against it on BOTH sides of the DisplayList
 * boundary (shaper emits, backends consume). Late `registerFile`
 * materializations append here — index stability is guaranteed because the
 * table only ever grows.
 */
export const pipelineFaceTable: readonly FontFace[] = registry.faces;

const hbShaper = new HarfBuzzShaper(hb, pipelineFaceTable, { legacyKerning: true });
const macFontDefaults = {
  simplifiedChinese: { "sans-serif": "PingFangSC-Regular" },
  traditionalChinese: { "sans-serif": "PingFangTC-Regular", serif: "STSongti-TC-Regular" },
  japanese: { "sans-serif": "HiraKakuProN-W3", serif: "HiraMinProN-W3", monospace: "Osaka-Mono" },
  korean: { "sans-serif": "AppleSDGothicNeo-Regular", serif: "AppleMyungjo" },
} as const;
const localizedMacFamilies = new Map<keyof typeof macFontDefaults, ReadonlyMap<string, string>>();
let defaultFontLocale: string | undefined;

function macFontLanguage(language: string): keyof typeof macFontDefaults | undefined {
  if (/^zh(?:-|$)/.test(language)) return /^zh-(?:hant|tw|hk|mo)(?:-|$)/.test(language) ? "traditionalChinese" : "simplifiedChinese";
  if (/^ja(?:-|$)/.test(language)) return "japanese";
  if (/^ko(?:-|$)/.test(language)) return "korean";
  return undefined;
}

const familyLists = new Map<string, readonly string[]>();

function parsedFamilies(value: string): readonly string[] {
  const cached = familyLists.get(value);
  if (cached) return cached;
  const families = parseFontFamilyList(value);
  if (value.length <= 1024) {
    if (familyLists.size >= 256) familyLists.delete(familyLists.keys().next().value!);
    familyLists.set(value, families);
  }
  return families;
}

interface FontFamilies {
  readonly families: readonly string[];
  readonly language: string;
  readonly fallback?: string | undefined;
}

interface FamilySelection {
  readonly family: string;
  readonly language: string | undefined;
  readonly standard: boolean;
  readonly result: FontFamilies;
}

let recentSelection: FamilySelection | undefined;
let previousSelection: FamilySelection | undefined;

function fontFamilies(font: ShapingFont): FontFamilies {
  const family = font.css?.family ?? "sans-serif";
  const language = font.language;
  const standard = font.css?.standardFamily === true;
  const last = recentSelection;
  if (last?.family === family && last.language === language && last.standard === standard) return last.result;
  const prev = previousSelection;
  if (prev?.family === family && prev.language === language && prev.standard === standard) {
    previousSelection = last;
    recentSelection = prev;
    return prev.result;
  }
  const result = resolveFamilies(font);
  if (family.length <= 1024 && (language?.length ?? 0) <= 128) {
    previousSelection = last;
    recentSelection = { family, language, standard, result };
  }
  return result;
}

function resolveFamilies(font: ShapingFont): FontFamilies {
  const css = font.css;
  const families = parsedFamilies(css?.family ?? "sans-serif");
  const language = font.language || BROWSER_LANGUAGES[0];
  if (process.platform !== "darwin") return { families, language: font.language ?? "" };
  const familyLanguage = font.language || (defaultFontLocale ??= globalThis.navigator?.language || new Intl.DateTimeFormat().resolvedOptions().locale);
  const locale = macFontLanguage(familyLanguage.toLowerCase());
  if (locale === undefined) return { families, language, fallback: browserFontPreferences.initialFontFamily };
  let localized = localizedMacFamilies.get(locale);
  if (localized === undefined) {
    const found = new Map<string, string>();
    for (const [generic, name] of Object.entries(macFontDefaults[locale])) {
      const family = registry.systemNamedFamily(name, familyLanguage);
      if (family !== undefined) found.set(generic, family);
    }
    localizedMacFamilies.set(locale, found);
    localized = found;
  }
  const standard = localized.get("sans-serif");
  const selected = css?.standardFamily === true && standard !== undefined
    ? [standard] : families.map(family => localized.get(family.toLowerCase()) ?? family);
  return { families: selected, language, fallback: standard ?? browserFontPreferences.initialFontFamily };
}

const svgFontSources = new WeakMap<FontFace, SvgFontSource>();

export function svgTextFonts(scope: unknown, style: ComputedStyle, text: string, language?: string): SvgFontSource[] {
  const font: ShapingFont = { fontSize: style.fontSize, fontWeight: Number(style["fontWeight"]) || 400,
    css: fontSelection(style), ...(language === undefined ? {} : { language }) };
  const selected = fontFamilies(font);
  const fontStyle = font.css?.style ?? "normal";
  const match = {
    weight: font.fontWeight ?? 400, italic: fontStyle === "italic" || fontStyle.startsWith("oblique"),
    widthClass: fontStretchWidthClass(font.css?.stretch ?? "normal") ?? 5,
  };
  const missing = new Set(Array.from(text, (char) => char.codePointAt(0)!));
  const first = registry.primaryFace(selected.families, match, scope);
  const primary = first === undefined ? undefined : pipelineFaceTable[first];
  const order = first !== undefined && primary && [...missing].every(code =>
    includesCodePoint(primary.unicodeRanges, code) && primary.glyphIdForCodePoint(code) !== 0)
    ? [first] : registry.resolve(selected.families, match, scope, text, false, undefined, selected.language, selected.fallback);
  const fonts: SvgFontSource[] = [];
  for (const index of order) {
    const face = pipelineFaceTable[index];
    if (face?.data === undefined) continue;
    const covered = [...missing].filter((codePoint) => includesCodePoint(face.unicodeRanges, codePoint) && face.glyphIdForCodePoint(codePoint) !== 0);
    if (fonts.length > 0 && covered.length === 0) continue;
    let source = svgFontSources.get(face);
    if (source === undefined) {
      source = { family: `shia-svg-face-${index}`, bytes: face.data, index: face.collectionIndex ?? 0 };
      svgFontSources.set(face, source);
    }
    fonts.push(source);
    for (const codePoint of covered) missing.delete(codePoint);
    if (missing.size === 0) break;
  }
  return fonts;
}

export function characterWidthRatioFor(scope: unknown): (style: ComputedStyle, language?: string) => number | undefined {
  return (style, language) => {
    if (style.fontSize <= 0) return undefined;
    const upright = style["textOrientation"] === "upright" &&
      (style["writingMode"] === "vertical-rl" || style["writingMode"] === "vertical-lr");
    const weight = Number(style["fontWeight"]) || 400;
    const font: ShapingFont = { fontSize: style.fontSize, fontWeight: weight, css: fontSelection(style),
      ...(language === undefined ? {} : { language }) };
    const fontStyle = font.css?.style ?? "normal";
    const selected = fontFamilies(font);
    const match = {
      weight, italic: fontStyle === "italic" || fontStyle.startsWith("oblique"),
      widthClass: fontStretchWidthClass(font.css?.stretch ?? "normal") ?? 5,
    };
    const first = registry.primaryFace(selected.families, match, scope);
    const order = first !== undefined && pipelineFaceTable[first]!.glyphIdForCodePoint(0x30) !== 0 ? [first]
      : registry.resolve(selected.families, match, scope, "0", "character", undefined, selected.language, selected.fallback);
    for (const index of order) {
      const face = pipelineFaceTable[index]!;
      const glyph = face.glyphIdForCodePoint(0x30);
      if (glyph === 0) continue;
      const advance = hbShaper.glyphAdvanceEm(index, glyph, upright, resolveFontVariations(face, fontVariationRequest(font)));
      return advance ?? (upright ? 1 : face.metricsOf(glyph).advanceWidth / face.unitsPerEm);
    }
    return upright ? 1 : 0.5;
  };
}
type GlyphLineMetrics = NonNullable<ReturnType<NonNullable<TextShaper["glyphLineMetrics"]>>>;
const glyphMetrics = new Map<string, GlyphLineMetrics>();
const roundSystemLineMetrics = process.platform === "darwin";
const adjustedMacFamilies = new Set(["Times", "Helvetica", "Courier"]);

function lineMetricsForFace(
  face: FontFace, metrics: Pick<FontFace, "ascent" | "descent" | "lineGap">, roundLineMetrics: boolean,
): GlyphLineMetrics {
  const name = face.systemFont?.postscriptName.split("-", 1)[0];
  return {
    ascentEm: metrics.ascent / face.unitsPerEm,
    descentEm: Math.abs(metrics.descent) / face.unitsPerEm,
    lineGapEm: Math.max(0, metrics.lineGap ?? 0) / face.unitsPerEm,
    roundLineMetrics,
    ...(roundLineMetrics && name !== undefined && adjustedMacFamilies.has(name) ? { ascentAdjustment: 0.15 } : {}),
  };
}

const glyphLineMetrics: NonNullable<TextShaper["glyphLineMetrics"]> = (index, variations) => {
  const face = pipelineFaceTable[index];
  if (face === undefined || face.unitsPerEm <= 0) return undefined;
  const key = `${index}/${variationKey(variations)}`;
  const cached = glyphMetrics.get(key);
  if (cached !== undefined) return cached;
  const metrics = face.variationAxes === undefined ? face : variationMetrics(face, variations);
  const value = lineMetricsForFace(face, metrics, roundSystemLineMetrics);
  if (glyphMetrics.size >= 2048) glyphMetrics.delete(glyphMetrics.keys().next().value!);
  glyphMetrics.set(key, value);
  return value;
};

type DisplayGlyph = HarfBuzzGlyph & { readonly invisible?: true };

function fontVariationRequest(font: ShapingFont): FontVariationRequest {
  const css = font.css;
  return {
    weight: font.fontWeight ?? 400,
    width: fontStretchPercent(css?.stretch ?? "normal") ?? 100,
    style: css?.style ?? "normal",
    ...((css?.opticalSizing ?? "auto") === "auto" ? { opticalSize: Number(font.fontSize) } : {}),
    explicit: parseVariationSettings(css?.variationSettings ?? ""),
  };
}

type FontMetrics = ReturnType<NonNullable<TextShaper["fontMetrics"]>>;
interface MetricsCache {
  registry: number;
  web: number;
  readonly entries: Map<string, FontMetrics>;
  readonly recent: { font: ShapingFont; metrics: FontMetrics }[];
}

const metricsByDocument = new WeakMap<object, MetricsCache>();
const defaultMetricsScope = {};

function fontMetricsFor(scope: unknown, font: ShapingFont): FontMetrics {
  const owner = scope === undefined ? defaultMetricsScope : scope;
  if (typeof owner !== "object" || owner === null) return resolveMetrics(scope, font);
  const web = webFontRevision(registry, scope);
  const revision = registry.selectionRevisionFor(scope);
  let cache = metricsByDocument.get(owner);
  if (!cache || cache.registry !== revision || cache.web !== web) {
    cache = { registry: revision, web, entries: new Map(), recent: [] };
    metricsByDocument.set(owner, cache);
  }
  const recent = cache.recent;
  for (let i = 0; i < recent.length; i++) {
    const item = recent[i]!;
    const known = item.font;
    if (known.css !== font.css || known.fontSize !== font.fontSize || known.fontWeight !== font.fontWeight ||
        known.language !== font.language || known.vertical !== font.vertical) continue;
    if (i > 0) {
      recent[i] = recent[0]!;
      recent[0] = item;
    }
    return item.metrics;
  }
  const css = font.css;
  const key = JSON.stringify([font.fontSize, font.fontWeight, font.language, font.vertical !== undefined, css?.family, css?.standardFamily,
    css?.style, css?.stretch, css?.opticalSizing, css?.variationSettings]);
  const previous = cache.entries.get(key);
  const metrics = previous ?? resolveMetrics(scope, font);
  if (metrics && key.length <= 2048 && revision === registry.selectionRevisionFor(scope) && web === webFontRevision(registry, scope)) {
    if (!previous) {
      if (cache.entries.size >= 256) cache.entries.delete(cache.entries.keys().next().value!);
      cache.entries.set(key, Object.freeze(metrics));
    }
    if (!css || Object.isFrozen(css)) {
      if (recent.length === 4) recent.pop();
      recent.unshift({ font: { ...font }, metrics });
    }
  }
  return metrics;
}

function resolveMetrics(scope: unknown, font: ShapingFont): FontMetrics {
  const css = font.css;
  const weight = font.fontWeight ?? 400;
  const style = (css?.style ?? "normal").toLowerCase();
  const selected = fontFamilies(font);
  const match = { weight, italic: style === "italic" || style.startsWith("oblique"),
    widthClass: fontStretchWidthClass(css?.stretch ?? "normal") ?? 5 };
  const first = registry.primaryFace(selected.families, match, scope);
  const spaceFace = first !== undefined && includesCodePoint(pipelineFaceTable[first]?.unicodeRanges, 0x20) ? first :
    registry.resolve(selected.families, match, scope, " ", true, undefined, selected.language, selected.fallback)
      .find((index) => includesCodePoint(pipelineFaceTable[index]?.unicodeRanges, 0x20));
  const face = pipelineFaceTable[spaceFace ?? 0];
  if (face === undefined || face.unitsPerEm <= 0) return undefined;
  const metrics = face.variationAxes === undefined ? face : variationMetrics(face, resolveFontVariations(face, fontVariationRequest(font)));
  return {
    ...(metrics.xHeight !== undefined ? { xHeightEm: metrics.xHeight / face.unitsPerEm } : {}),
    ...(metrics.subscriptOffset !== undefined ? { subscriptEm: -metrics.subscriptOffset / face.unitsPerEm } : {}),
    ...(metrics.superscriptOffset !== undefined ? { superscriptEm: metrics.superscriptOffset / face.unitsPerEm } : {}),
    ...(metrics.underlinePosition !== undefined ? { underlineOffsetEm: -metrics.underlinePosition / face.unitsPerEm } : {}),
    ...(metrics.underlineThickness !== undefined ? { underlineThicknessEm: metrics.underlineThickness / face.unitsPerEm } : {}),
    ...(metrics.strikeoutPosition !== undefined ? { strikeoutOffsetEm: metrics.strikeoutPosition / face.unitsPerEm } : {}),
    ...(metrics.strikeoutThickness !== undefined ? { strikeoutThicknessEm: metrics.strikeoutThickness / face.unitsPerEm } : {}),
    ...lineMetricsForFace(face, metrics, roundSystemLineMetrics && font.vertical === undefined),
  };
}

export function normalLineHeightFor(scope: unknown): (style: ComputedStyle, language?: string) => number | undefined {
  return (style, language) => {
    const font: ShapingFont = {
      fontSize: style.fontSize, fontWeight: Number(style["fontWeight"]) || 400, css: fontSelection(style),
      ...(language === undefined ? {} : { language }),
    };
    const bounds = fontLineBounds(fontMetricsFor(scope, font), font.fontSize);
    return bounds === undefined ? undefined : bounds.above + bounds.below;
  };
}

function shapeForDisplay(text: string, order: readonly number[], options: ShapeOptions, hidden?: ReadonlySet<number>): DisplayGlyph[] {
  if (hidden === undefined) return hbShaper.shape(text, order, options);
  const runs: { start: number; end: number; invisible: boolean }[] = [];
  for (const { segment, index } of segmentGraphemes(text)) {
    const invisible = [...segment].some((char) => hidden.has(char.codePointAt(0)!));
    const end = index + segment.length;
    const previous = runs.at(-1);
    if (previous?.invisible === invisible) previous.end = end;
    else runs.push({ start: index, end, invisible });
  }
  if (options.direction === "rtl") runs.reverse();
  return runs.flatMap(({ start, end, invisible }) =>
    hbShaper.shape(text.slice(start, end), order, options).map((glyph) => ({
      ...glyph, cluster: glyph.cluster + start, ...(invisible ? { invisible: true as const } : {}),
    })));
}

type DocumentShaper = TextShaper & { trimGlyphs(): void };
const documentShapers = new WeakMap<object, { registry: number; web: number; shaper: DocumentShaper }>();

export function releaseDocumentFonts(scope: unknown): void {
  if (scope === null || typeof scope !== "object") return;
  const saved = documentShapers.get(scope);
  if (saved) clearShapingCache(saved.shaper);
  documentShapers.delete(scope);
  metricsByDocument.delete(scope);
}

/**
 * The pipeline's real shaper (RFC 0002 + RFC 0005): HarfBuzz WASM behind the
 * `TextShaper` seam. `font.css` carries the computed font-selection strings —
 * `font-family` resolves against the registry (requested family → best
 * weight/style member → generic alias → default chain); `font-kerning`,
 * `font-variant*`, and `font-feature-settings` fold into hb feature specs;
 * `font-variation-settings` + `font-optical-sizing` become hb variations.
 */
/**
 * Build a `TextShaper` bound to a font scope (RFC 0006): `scope` is the page
 * identity a `@font-face` registration is tagged with — the resolver sees the
 * page's webfonts only when its scope matches. `pipelineShaperFor(undefined)`
 * sees global faces only.
 */
export function pipelineShaperFor(scope?: unknown): TextShaper {
  if (!scope || typeof scope !== "object") return createShaper(scope);
  const revision = registry.selectionRevisionFor(scope);
  const web = webFontRevision(registry, scope);
  const saved = documentShapers.get(scope);
  if (saved && saved.registry === revision && saved.web === web) return saved.shaper;
  const shaper = createShaper(scope);
  documentShapers.set(scope, { registry: revision, web, shaper });
  return shaper;
}

interface RunOptions extends ShapeOptions {
  shortFace?: number;
  shortRuns?: ShortRuns | undefined;
}

function prepareShaping(font: ShapingFont) {
  const css = font.css;
  const style = (css?.style ?? "normal").toLowerCase();
  const synthesis = css?.synthesis?.trim().toLowerCase() ?? "auto";
  const request = fontVariationRequest(font);
  const variations = new Map<number, ReturnType<typeof resolveFontVariations>>();
  return {
    css, weight: font.fontWeight, size: font.fontSize, language: font.language,
    registryRevision: -1, primary: undefined as readonly number[] | undefined,
    horizontal: undefined as RunOptions | undefined,
    alternate: undefined as RunOptions | undefined,
    selected: fontFamilies(font),
    match: {
      weight: font.fontWeight ?? 400,
      italic: style === "italic" || style.startsWith("oblique"),
      widthClass: fontStretchWidthClass(css?.stretch ?? "normal") ?? 5,
    },
    caps: css?.variantCaps?.trim().toLowerCase() ?? "normal",
    synthesize: synthesis === "auto" || synthesis.split(/\s+/).includes("small-caps"),
    features: cssFontFeatures(css ?? {}),
    variationsForFace(this: void, index: number) {
      const cached = variations.get(index);
      if (cached) return cached;
      const face = pipelineFaceTable[index];
      if (!face) return [];
      const resolved = resolveFontVariations(face, request);
      if (resolved.length) {
        for (const axis of resolved) Object.freeze(axis);
        Object.freeze(resolved);
      }
      if (variations.size < 16) variations.set(index, resolved);
      return resolved;
    },
  };
}

interface ShortRuns {
  entries: Map<string, WeakRef<ShapedRun>> | undefined;
}
const shortRunCaches = rendererGroupOrigin ? new Map<string, ShortRuns>() : undefined;

export function trimDocumentShaping(scopes: readonly unknown[]): void {
  const budget = Math.floor((scopes.length >= 5 ? 4096 : 8192) / Math.max(1, scopes.length));
  for (const scope of scopes) {
    if (!scope || typeof scope !== "object") continue;
    const document = documentShapers.get(scope);
    if (document) {
      trimShapingCache(document.shaper, budget);
      document.shaper.trimGlyphs();
    }
    const metrics = metricsByDocument.get(scope);
    if (metrics && metrics.entries.size > 32) metricsByDocument.delete(scope);
  }
}

export function trimIdleFonts(scopes: readonly unknown[] = []): void {
  trimDocumentShaping(scopes);
  pipelineRasterSource.trimCache?.(256 * 1024);
  hbShaper.trimCache();
  registry.trimSystemMatches();
  if (glyphMetrics.size > 128) glyphMetrics.clear();
  if (familyLists.size > 128) familyLists.clear();
  if (!shortRunCaches) return;
  for (const { entries } of shortRunCaches.values()) {
    if (!entries) continue;
    while (entries.size > 64) entries.delete(entries.keys().next().value!);
  }
}

function shortRuns(face: number, options: ShapeOptions): ShortRuns | undefined {
  if (!shortRunCaches) return;
  const key = JSON.stringify([face, options.fontSizePx, options.direction, options.script, options.language,
    options.features, options.variationsForFace?.(face)]);
  if (key.length > 512) return;
  const existing = shortRunCaches.get(key);
  if (existing) return existing;
  if (shortRunCaches.size >= 8) {
    const oldest = shortRunCaches.keys().next().value!;
    shortRunCaches.get(oldest)!.entries = undefined;
    shortRunCaches.delete(oldest);
  }
  const runs: ShortRuns = { entries: new Map() };
  shortRunCaches.set(key, runs);
  return runs;
}

function createShaper(scope: unknown): DocumentShaper {
  let count = 0;
  let common: ShapedRun["glyphs"][number][] | undefined;
  const plans = new WeakMap<NonNullable<ShapingFont["css"]>, ReturnType<typeof prepareShaping>>();
  let recent: ReturnType<typeof prepareShaping> | undefined;
  function shape(text: string, font: ShapingFont, measure: false): ShapedRun;
  function shape(text: string, font: ShapingFont, measure: true): Pick<ShapedRun, "advance">;
  function shape(text: string, font: ShapingFont, measure: boolean): ShapedRun | Pick<ShapedRun, "advance"> {
    const css = font.css;
    let plan = recent?.css === css ? recent : css && plans.get(css);
    if (!plan || plan.weight !== font.fontWeight || plan.size !== font.fontSize || plan.language !== font.language) {
      plan = prepareShaping(font);
      if (css && Object.isFrozen(css)) plans.set(css, plan);
    }
    if (plan !== recent && (!css || Object.isFrozen(css))) recent = plan;
    const { selected, caps, synthesize, features, variationsForFace } = plan;
    const revision = registry.selectionRevisionFor(scope);
    if (plan.registryRevision !== revision) {
      const first = registry.primaryFace(selected.families, plan.match, scope);
      plan.primary = first === undefined ? undefined : [first];
      plan.registryRevision = revision;
    }
    let options = plan.horizontal;
    if (font.vertical === undefined && plan.alternate && plan.alternate.direction === font.direction &&
        plan.alternate.script === font.script) {
      plan.horizontal = plan.alternate;
      plan.alternate = options;
      options = plan.horizontal;
    } else if (font.vertical !== undefined || !options || options.direction !== font.direction || options.script !== font.script) {
      options = {
        fontSizePx: font.fontSize,
        ...(font.vertical !== undefined
          ? { direction: "ttb" as const, verticalAlternates: font.vertical === "alternate" }
          : font.direction === undefined ? {} : { direction: font.direction }),
        ...(font.script === undefined ? {} : { script: font.script }),
        ...(font.language === undefined ? {} : { language: font.language }),
        ...(caps === "normal" ? {} : { caps: { variant: caps, synthesize } }),
        features, variationsForFace,
      };
      if (font.vertical === undefined) {
        plan.alternate = plan.horizontal;
        plan.horizontal = options;
      }
    }
    const first = plan.primary?.[0];
    const direct = first !== undefined && font.vertical === undefined && caps === "normal";
    if (direct) {
      let short: ShortRuns["entries"];
      if (shortRunCaches && text.length > 0 && text.length <= 12) {
        if (options.shortFace !== first || options.shortRuns && !options.shortRuns.entries) {
          options.shortFace = first;
          options.shortRuns = shortRuns(first, options);
        }
        short = options.shortRuns?.entries;
        const hit = short?.get(text)?.deref();
        if (hit) return hit;
      }
      const run = hbShaper.shapeHorizontal(text, first, options);
      if (run) {
        const { upem, variations } = run;
        if (measure) {
          let advance = 0;
          for (const glyph of run.glyphs) advance += (glyph.xAdvance ?? 0) / upem * font.fontSize;
          return { advance: px(advance) };
        }
        const glyphs = new Array<ShapedRun["glyphs"][number]>(run.glyphs.length);
        let total = 0;
        if (!common && !variations && (count += glyphs.length) >= 4096) common = new Array(2048);
        for (let i = 0; i < glyphs.length; i++) {
          const g = run.glyphs[i]!;
          const advance = px((g.xAdvance ?? 0) / upem * font.fontSize);
          const xOffset = px((g.xOffset ?? 0) / upem * font.fontSize);
          const yOffset = px(-(g.yOffset ?? 0) / upem * font.fontSize);
          if (variations) {
            glyphs[i] = { advance, glyphId: g.codepoint, faceIndex: first, xOffset, yOffset, cluster: g.cluster, variations };
          } else if (common && g.cluster < 16 && g.codepoint < 128 && !xOffset && !yOffset) {
            const slot = (g.cluster << 7) | g.codepoint;
            const old = common[slot];
            if (old && old.faceIndex === first && Object.is(old.advance, advance) &&
                Object.is(old.xOffset, xOffset) && Object.is(old.yOffset, yOffset)) glyphs[i] = old;
            else {
              const glyph = { advance, glyphId: g.codepoint, faceIndex: first, xOffset, yOffset, cluster: g.cluster };
              if (!old) common[slot] = Object.freeze(glyph);
              glyphs[i] = glyph;
            }
          } else glyphs[i] = { advance, glyphId: g.codepoint, faceIndex: first, xOffset, yOffset, cluster: g.cluster };
          total += advance;
        }
        const result = { advance: px(total), glyphs };
        if (short) {
          if (short.size >= 512 && !short.has(text)) short.delete(short.keys().next().value!);
          short.set(text, new WeakRef(result));
        }
        return result;
      }
    }
    let shaped: DisplayGlyph[] | undefined = !direct && plan.primary ? hbShaper.shape(text, plan.primary, options) : undefined;
    if (!shaped || !shaped.length && text.length > 0 || shaped.some(glyph => glyph.glyphId === 0)) {
      let hidden: Set<number> | undefined;
      const order = registry.resolve(selected.families, plan.match, scope, text, false,
        codePoint => (hidden ??= new Set()).add(codePoint), selected.language, selected.fallback);
      shaped = shapeForDisplay(text, order, options, hidden);
    }
    const size = font.fontSize;
    const glyphs: ShapedRun["glyphs"][number][] = [];
    let total = 0;
    for (const g of shaped) {
      const advance = px(g.advanceEm * size);
      glyphs.push({
        advance,
        glyphId: g.glyphId,
        faceIndex: g.faceIndex,
        xOffset: px(font.vertical === undefined ? g.xOffsetEm * size : 0),
        yOffset: px(font.vertical === undefined ? -g.yOffsetEm * size : 0),
        cluster: g.cluster,
        ...(g.invisible === true ? { invisible: true } : {}),
        ...(g.sizeScale === undefined ? {} : { sizeScale: g.sizeScale }),
        ...(g.variations === undefined ? {} : { variations: g.variations }),
        ...(font.vertical === undefined ? {} : {
          verticalOrigin: { x: px((0.5 + g.xOffsetEm) * size), y: px(-g.yOffsetEm * size) },
        }),
      });
      total += Number(advance);
    }
    return { advance: px(total), glyphs };
  }
  return {
    trimGlyphs() { common = undefined; count = 0; },
    shapeLine: (text, font) => shape(text, font, false),
    measureLine: (text, font) => shape(text, font, true),
    fontMetrics: font => fontMetricsFor(scope, font),
    glyphLineMetrics,
  };
}

/**
 * The pipeline's real shaper (RFC 0002 + RFC 0005): HarfBuzz WASM behind the
 * `TextShaper` seam. `font.css` carries the computed font-selection strings —
 * `font-family` resolves against the registry (requested family → best
 * weight/style member → generic alias → default chain); `font-kerning`,
 * `font-variant*`, and `font-feature-settings` fold into hb feature specs;
 * `font-variation-settings` + `font-optical-sizing` become hb variations.
 * The unscoped default — `@font-face` pages use {@link pipelineShaperFor}.
 */
export const pipelineShaper: TextShaper = pipelineShaperFor();

/**
 * The backend glyph raster source over the master face table (RFC 0002):
 * `raster(faceIndex, gid, sizePx)` draws the real shaped glyph. Replaces the
 * code-point-slot-id `pipelineGlyphSource` — resolution lives in the shaper.
 */
export const pipelineRasterSource: GlyphRasterSource = faceTableRasterSource(pipelineFaceTable);

export function pipelinePrimaryFontName(): string {
  const family = SANS_FAMILY;
  return family !== null ? family : "builtin";
}
