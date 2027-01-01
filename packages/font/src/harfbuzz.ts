/**
 * harfbuzz.ts — real text shaping via HarfBuzz WASM (RFC 0002; design.md §11's
 * named reuse: "HarfBuzz"). `harfbuzzjs` is the official WASM build maintained
 * by the HarfBuzz project itself; the engine does NOT reimplement shaping —
 * glyph selection, ligatures, kerning, mark positioning, Arabic joining, and
 * in-run bidirectional reordering are HarfBuzz's, reused behind this adapter.
 *
 * ## What this module owns vs reuses
 *
 * HarfBuzz shapes ONE run on ONE face; it deliberately does not do font
 * fallback. The engine-owned half here is therefore exactly the
 * `fallbackCoverageSource` job re-expressed at the right layer: shape a run on
 * the first candidate face, detect `.notdef` (gid 0) clusters, regroup the
 * contiguous missing spans, and re-shape those spans on the next face — so a
 * glyph stream can draw on several faces while staying in visual order.
 *
 * The product is a stream of REAL per-face glyph ids + positions + source
 * clusters (see {@link HarfBuzzGlyph}) in *em* units; callers scale by their
 * own pixel font-size. The module imports only `./types.js` — it is
 * infrastructure, consumed by stages through injected seams.
 *
 * The WASM module itself is loaded by the CALLER (`await import("harfbuzzjs")`
 * — the package self-initializes under a top-level await) and injected into
 * {@link HarfBuzzShaper}'s constructor, so this file stays synchronously
 * importable and testable.
 */
import { includesCodePoint, type FontFace } from "./types.js";
import type { FontFeatureSpec, FontVariation } from "./features.js";
import { localizedCase, segmentGraphemes } from "@browser-engine/ir";
import { capsPlan, matchesCapsCase, SMALL_CAPS_SCALE, type CapsPlan } from "./caps.js";
import { readFontTracking, trackAtSize } from "./tracking.js";
import { readLegacyKerning } from "./legacy-kerning.js";
import { bitmapGlyphAdvance } from "./system-fallback.js";
import { copyFontData, horizontalTables, horizontalFontData } from "./font-file.js";

/**
 * The `harfbuzzjs` module namespace — the shape the package's public export
 * takes once its top-level WASM init resolves.
 */
export type HarfBuzzApi = typeof import("harfbuzzjs");

/** Options for shaping one homogeneous run. */
export interface ShapeOptions {
  readonly fontSizePx?: number;
  readonly caps?: { readonly variant: string; readonly synthesize: boolean };
  /** Resolved bidi direction of the run; default `"ltr"`. */
  readonly direction?: "ltr" | "rtl" | "ttb";
  readonly verticalAlternates?: boolean;
  /** ISO 15924 / OpenType script tag ("Latn", "Hebr", "Arab", "Hani", …). */
  readonly script?: string;
  /** BCP 47 language tag for language-sensitive shaping, if known. */
  readonly language?: string;
  /**
   * OpenType feature requests (RFC 0005 — `font-kerning`/`font-variant*`/
   * `font-feature-settings` folded into one ordered list by
   * {@link cssFontFeatures}); each becomes an `hb_feature_t` applied for the
   * whole buffer.
   */
  readonly features?: readonly FontFeatureSpec[];
  /**
   * Variation-axis settings (`font-variation-settings` + `font-optical-sizing`
   * → `opsz`). Each distinct set gets its own `hb_font` cache slot so a
   * variation never leaks into another run on the same face.
   */
  readonly variations?: readonly FontVariation[];
  readonly variationsForFace?: (faceIndex: number) => readonly FontVariation[];
}

/**
 * One shaped glyph, in FONT units normalized to em fractions (positions divided
 * by the face's `unitsPerEm`): the caller multiplies by the pixel font-size.
 *
 * `glyphId` is the REAL font-local glyph index HarfBuzz selected on
 * `faceIndex` — an index into the face table handed to the constructor. `gid 0`
 * is the font's `.notdef` glyph and is emitted (not dropped) when the whole
 * face table fails to cover a span: missing coverage paints visibly.
 */
export interface HarfBuzzGlyph {
  readonly sizeScale?: number;
  readonly variations?: readonly FontVariation[];
  readonly glyphId: number;
  readonly faceIndex: number;
  /** UTF-16 offset of the cluster's first code unit within the shaped text. */
  readonly cluster: number;
  /** Pen advance in ems. */
  readonly advanceEm: number;
  /** Draw offset from the pen position in ems (positive = up). */
  readonly xOffsetEm: number;
  readonly yOffsetEm: number;
}

/** A positioned glyph as returned by HarfBuzz (informal shape of the API). */
interface HbShapedGlyph {
  readonly sizeScale?: number;
  readonly codepoint: number; // the glyph id after shaping
  readonly cluster: number;
  xAdvance?: number;
  yAdvance?: number;
  xOffset?: number;
  yOffset?: number;
}

/**
 * A HarfBuzz-backed run shaper over a fixed face table. One `hb_font` per face
 * is created lazily (scaled to `unitsPerEm` so positions come back in design
 * units); `shape` tries candidate faces in order and splices fallback results
 * in at the exact output position of the missing span.
 */
/** HarfBuzz's `Font` instance type, resolved off the injected module namespace. */
type HbFont = InstanceType<HarfBuzzApi["Font"]>;
type HbFace = InstanceType<HarfBuzzApi["Face"]>;
type HbFeature = InstanceType<HarfBuzzApi["Feature"]>;

interface HbFontSource {
  readonly blob: InstanceType<HarfBuzzApi["Blob"]>;
  readonly faces: Map<number, HbFace>;
}

const hbFaces = new WeakMap<HarfBuzzApi, WeakMap<Uint8Array, HbFontSource>>();

const horizontalFaces = new WeakMap<HarfBuzzApi, WeakMap<Uint8Array, HbFace>>();

export function harfBuzzFaceFor(hb: HarfBuzzApi, bytes: Uint8Array, index: number, horizontal = false): HbFace {
  let sources = hbFaces.get(hb);
  if (sources === undefined) {
    sources = new WeakMap();
    hbFaces.set(hb, sources);
  }
  let collection = sources.get(bytes);
  if (collection === undefined && horizontal && !index) {
    const range = horizontalTables(bytes);
    if (range) {
      let cache = horizontalFaces.get(hb);
      if (!cache) horizontalFaces.set(hb, cache = new WeakMap());
      let face = cache.get(bytes);
      if (face) return face;
      face = copyFontData(bytes, input => input === bytes ? undefined :
        new hb.Face(new hb.Blob(horizontalFontData(input, range)), 0));
      if (face) {
        if (process.env["SHIA_RENDER_TRACE"] === "1") console.error("[shia-font-tables]", bytes.length, range.end - range.at);
        cache.set(bytes, face);
        return face;
      }
    }
  }
  if (collection === undefined) {
    collection = { blob: copyFontData(bytes, input => new hb.Blob(input)), faces: new Map() };
    sources.set(bytes, collection);
  }
  const existing = collection.faces.get(index);
  if (existing !== undefined) return existing;
  const face = new hb.Face(collection.blob, index);
  collection.faces.set(index, face);
  return face;
}

interface ShapingFace {
  readonly index: number;
  readonly font: HbFont;
  readonly unrestrictedFont: HbFont;
  readonly face: HbFace;
  readonly upem: number;
  readonly variations?: readonly FontVariation[];
  readonly bitmapFace?: FontFace;
  readonly variationKey: string;
  readonly stableVariations: boolean;
  readonly horizontal: boolean;
  substitutions?: readonly string[];
  verticalFont?: HbFont;
  unrestrictedVerticalFont?: HbFont;
}

function horizontalRun(text: string, options?: ShapeOptions): boolean {
  return options?.direction !== "ttb" && !options?.caps && !options?.verticalAlternates &&
    (!options?.script || /^(Latn|Zyyy|Zinh)$/i.test(options.script)) &&
    !/[^\x09-\x7e\xa0-\xff\u2000-\u206f\u20ac\u2122\u2500-\u257f]/.test(text);
}

function restrictFont(hb: HarfBuzzApi, parent: HbFont, ranges: NonNullable<FontFace["unicodeRanges"]>): HbFont {
  const font = parent.subFont();
  const functions = new hb.FontFuncs();
  functions.setNominalGlyphFunc((_font, codePoint) =>
    includesCodePoint(ranges, codePoint) ? parent.nominalGlyph(codePoint) : undefined);
  functions.setVariationGlyphFunc((_font, codePoint, selector) =>
    includesCodePoint(ranges, codePoint) ? parent.variationGlyph(codePoint, selector) : undefined);
  font.setFuncs(functions);
  return font;
}

function fontTable(face: HbFace, tag: string): DataView | undefined {
  const bytes = face.referenceTable(tag);
  if (bytes === undefined || bytes.length === 0) return undefined;
  return new DataView(bytes.slice().buffer);
}

function createVerticalFont(hb: HarfBuzzApi, entry: ShapingFace, parent = entry.font): HbFont {
  if (entry.variations !== undefined && (entry.face.referenceTable("VVAR")?.length ?? 0) !== 0) return parent;
  const header = fontTable(entry.face, "vhea");
  const metrics = fontTable(entry.face, "vmtx");
  const maximumProfile = fontTable(entry.face, "maxp");
  if (header === undefined || header.byteLength < 36 || metrics === undefined ||
    maximumProfile === undefined || maximumProfile.byteLength < 6) return parent;
  const count = header.getUint16(34);
  const glyphCount = maximumProfile.getUint16(4);
  if (count === 0 || count > glyphCount || metrics.byteLength < count * 4 + (glyphCount - count) * 2) {
    return parent;
  }

  const verticalOrigins = fontTable(entry.face, "VORG");
  const validOrigins = verticalOrigins !== undefined && verticalOrigins.byteLength >= 8 &&
    verticalOrigins.getUint16(0) === 1 &&
    verticalOrigins.byteLength >= 8 + verticalOrigins.getUint16(6) * 4
    ? verticalOrigins : undefined;
  const origins = new Map<number, number>();
  if (validOrigins !== undefined) {
    for (let i = 0; i < validOrigins.getUint16(6); i += 1) {
      const offset = 8 + i * 4;
      origins.set(validOrigins.getUint16(offset), validOrigins.getInt16(offset + 2));
    }
  }

  const upem = entry.upem;
  const verticalFont = parent.subFont();
  const functions = new hb.FontFuncs();
  functions.setGlyphVAdvanceFunc((_font, glyph) => {
    if (glyph >= glyphCount) return -upem;
    return -metrics.getUint16(Math.min(glyph, count - 1) * 4);
  });
  functions.setGlyphVOriginFunc((_font, glyph) => {
    if (glyph >= glyphCount) return parent.glyphVOrigin(glyph);
    const x = Math.round(parent.glyphHAdvance(glyph) / 2);
    if (validOrigins !== undefined) return [x, origins.get(glyph) ?? validOrigins.getInt16(4)];
    const extent = parent.glyphExtents(glyph);
    if (extent === undefined) return parent.glyphVOrigin(glyph);
    const offset = glyph < count ? glyph * 4 + 2 : count * 4 + (glyph - count) * 2;
    return [x, extent.yBearing + metrics.getInt16(offset)];
  });
  verticalFont.setFuncs(functions);
  return verticalFont;
}

export class HarfBuzzShaper {
  readonly #hb: HarfBuzzApi;
  readonly #faces: readonly FontFace[];
  /** `${faceIndex}` or `${faceIndex}|${variationKey}` → hb font. */
  readonly #hbFonts = new Map<string, ShapingFace | null>();
  readonly #tracking = new WeakMap<HbFace, ReturnType<typeof readFontTracking>>();
  readonly #legacyKerning = new WeakMap<HbFace, ReturnType<typeof readLegacyKerning>>();
  readonly #useLegacyKerning: boolean;
  readonly #emptyFeatures: HbFeature[] = [];
  #spare: InstanceType<HarfBuzzApi["Buffer"]> | undefined;
  #recent: { key: string; face: ShapingFace } | undefined;

  constructor(hb: HarfBuzzApi, faces: readonly FontFace[], options: { readonly legacyKerning?: boolean } = {}) {
    this.#hb = hb;
    this.#faces = faces;
    this.#useLegacyKerning = options.legacyKerning === true;
  }

  /** The faces this shaper resolves `faceIndex` against (the pipeline table). */
  get faces(): readonly FontFace[] {
    return this.#faces;
  }

  trimCache(): void {
    this.#spare = undefined;
    while (this.#hbFonts.size > 16) {
      const key = this.#hbFonts.keys().next().value!;
      this.#hbFonts.delete(key);
      if (this.#recent?.key === key) this.#recent = undefined;
    }
  }

  /**
   * The hb font for `faces[faceIndex]` under `variations`, or `null` when the
   * face has no byte data (programmatically constructed faces carry no sfnt —
   * they cannot be shaped, only rasterized through coverage).
   */
  #hbFont(
    faceIndex: number,
    variations?: readonly FontVariation[],
    horizontal = false,
  ): ShapingFace | null {
    const recent = this.#recent?.face;
    if (recent?.index === faceIndex && recent.stableVariations && (horizontal || !recent.horizontal) &&
        (recent.variations === variations || recent.variations === undefined && !variations?.length)) return recent;
    const face = this.#faces[faceIndex];
    horizontal = !!(horizontal && face?.data && horizontalTables(face.data));
    const key = (horizontal ? "h" : "") + (!variations?.length ? String(faceIndex) : `${faceIndex}|${JSON.stringify(variations)}`);
    if (this.#recent?.key === key) return this.#recent.face;
    const cached = this.#hbFonts.get(key);
    if (cached !== undefined) {
      this.#hbFonts.delete(key);
      this.#hbFonts.set(key, cached);
      if (cached) this.#recent = { key, face: cached };
      return cached;
    }
    let entry: ShapingFace | null = null;
    if (face !== undefined && face.data !== undefined) {
      const hbFace = harfBuzzFaceFor(this.#hb, face.data, face.collectionIndex ?? 0, horizontal);
      const font = new this.#hb.Font(hbFace);
      font.setScale(face.unitsPerEm, face.unitsPerEm);
      if (variations !== undefined && variations.length > 0) {
        font.setVariations(variations.map((v) => new this.#hb.Variation(v.tag, v.value)));
      }
      entry = {
        index: faceIndex, horizontal,
        stableVariations: !variations?.length || Object.isFrozen(variations) && variations.every(axis => Object.isFrozen(axis)),
        font: face.unicodeRanges === undefined ? font : restrictFont(this.#hb, font, face.unicodeRanges),
        unrestrictedFont: font,
        face: hbFace,
        upem: face.unitsPerEm,
        variationKey: key,
        ...(face.bitmapStrikes === true && face.systemFont !== undefined ? { bitmapFace: face } : {}),
        ...(variations === undefined || variations.length === 0 ? {} : { variations }),
      };
    }
    if (this.#hbFonts.size >= 256) {
      const oldest = this.#hbFonts.keys().next().value!;
      this.#hbFonts.delete(oldest);
      if (this.#recent?.key === oldest) this.#recent = undefined;
    }
    if (entry) this.#recent = { key, face: entry };
    this.#hbFonts.set(key, entry);
    return entry;
  }

  /**
   * Shape `text` with `faces[faceIndex]`. Returns the raw glyph stream in
   * hb-visual order, or `null` when the face cannot be shaped (no `data`).
   */
  #shapeRun(text: string, entry: ShapingFace, options?: ShapeOptions): HbShapedGlyph[] {
    const plan = options?.caps === undefined ? undefined : capsPlan(
      options.caps.variant, entry.substitutions ??= entry.face.getTableFeatureTags("GSUB"), options.caps.synthesize,
    );
    const explicit = options?.features ?? [];
    const vertical = options?.direction === "ttb";
    const features = !vertical && !plan?.features.length && !explicit.length ? this.#emptyFeatures : [];
    if (plan) {
      for (const tag of plan.features) {
        if (!explicit.some((item) => item.tag === tag)) features.push(new this.#hb.Feature(tag, 1));
      }
    }
    for (const f of explicit) features.push(new this.#hb.Feature(f.tag, f.value));
    if (vertical) {
      const explicitVert = explicit.find(({ tag }) => tag === "vert");
      const explicitVrt2 = explicit.find(({ tag }) => tag === "vrt2");
      if (explicitVrt2 !== undefined && explicitVrt2.value !== 0 && explicitVert === undefined) {
        features.push(new this.#hb.Feature("vert", 0));
      } else if (explicitVert === undefined && explicitVrt2 === undefined && options.verticalAlternates) {
        entry.substitutions ??= entry.face.getTableFeatureTags("GSUB");
        if (!entry.substitutions.includes("vert") && entry.substitutions.includes("vrt2")) {
          features.push(new this.#hb.Feature("vrt2", 1));
        }
      }
    }
    const font = vertical ? (entry.verticalFont ??= createVerticalFont(this.#hb, entry)) : entry.font;
    let glyphs: HbShapedGlyph[];
    if (plan?.transform === undefined || options === undefined) {
      glyphs = this.#shapeBuffer(text, font, features, options);
    } else {
      const unrestricted = entry.font === entry.unrestrictedFont ? font : vertical
        ? (entry.unrestrictedVerticalFont ??= createVerticalFont(this.#hb, entry, entry.unrestrictedFont))
        : entry.unrestrictedFont;
      glyphs = this.#shapeCaps(text, font, unrestricted, features, options, plan);
    }
    if (this.#useLegacyKerning && options?.direction === "ltr" &&
        (!explicit.length || explicit.reduce((enabled, { tag, value }) => tag === "kern" ? value !== 0 : enabled, true))) {
      this.#kernUnpositionedRun(entry.face, glyphs);
    }
    const size = options?.fontSizePx;
    if (size === undefined || !Number.isFinite(size) || size <= 0) return glyphs;
    if (!vertical && entry.bitmapFace !== undefined) {
      for (const glyph of glyphs) {
        if (glyph.codepoint === 0 || glyph.xAdvance === undefined || glyph.xAdvance <= 0) continue;
        const effectiveSize = size * (glyph.sizeScale ?? 1);
        const advance = bitmapGlyphAdvance(entry.bitmapFace, glyph.codepoint, effectiveSize, entry.variations, entry.variationKey);
        if (advance === undefined) continue;
        const adjustment = advance * entry.upem / effectiveSize - entry.font.glyphHAdvance(glyph.codepoint);
        glyph.xAdvance += adjustment;
      }
    }
    let tracking = this.#tracking.get(entry.face);
    if (tracking === undefined) {
      const trak = entry.face.referenceTable("trak");
      const decoded = trak === undefined ? null : readFontTracking(trak);
      tracking = decoded !== null && (entry.face.referenceTable("STAT")?.length ?? 0) > 0 ? decoded : null;
      this.#tracking.set(entry.face, tracking);
    }
    const track = vertical ? tracking?.vertical : tracking?.horizontal;
    if (track === undefined || track.length === 0) return glyphs;
    const adjustment = trackAtSize(track, size);
    let cluster: number | undefined;
    for (const glyph of glyphs) {
      const advance = (vertical ? glyph.yAdvance : glyph.xAdvance) ?? 0;
      if (glyph.cluster === cluster || advance === 0) continue;
      cluster = glyph.cluster;
      const delta = glyph.sizeScale === undefined ? adjustment : trackAtSize(track, size * glyph.sizeScale);
      if (delta === 0) continue;
      if (vertical) glyph.yAdvance = advance + delta;
      else glyph.xAdvance = advance + delta;
    }
    return glyphs;
  }

  #kernUnpositionedRun(face: HbFace, glyphs: HbShapedGlyph[]): void {
    if (glyphs.length < 2) return;
    let kerning = this.#legacyKerning.get(face);
    if (kerning === undefined) {
      const table = face.referenceTable("kern");
      kerning = table === undefined || face.referenceTable("GPOS") !== undefined || face.referenceTable("kerx") !== undefined
        ? null : readLegacyKerning(table);
      this.#legacyKerning.set(face, kerning);
    }
    if (kerning === null) return;
    let left: HbShapedGlyph | undefined;
    for (const glyph of glyphs) {
      if (glyph.xAdvance === undefined || glyph.xAdvance === 0) continue;
      if (left) {
        const adjustment = kerning(left.codepoint, glyph.codepoint);
        if (adjustment !== 0) {
          const leftDelta = Math.floor(adjustment / 2);
          const rightDelta = adjustment - leftDelta;
          left.xAdvance = (left.xAdvance ?? 0) + leftDelta;
          glyph.xAdvance += rightDelta;
          glyph.xOffset = (glyph.xOffset ?? 0) + rightDelta;
        }
      }
      left = glyph;
    }
  }

  #shapeBuffer(
    text: string, font: HbFont, features: HbFeature[], options: ShapeOptions | undefined,
    parts?: readonly { readonly index: number; readonly text: string }[],
  ): HbShapedGlyph[] {
    const buf = this.#spare ?? new this.#hb.Buffer();
    this.#spare = undefined;
    if (parts === undefined) buf.addText(text);
    else {
      for (const part of parts) {
        for (const character of part.text) buf.add(character.codePointAt(0)!, part.index);
      }
    }
    if (!options?.direction || !options.script || !options.language) buf.guessSegmentProperties();
    // Explicit properties beat the guess; absent ⇒ keep the guessed values
    // (HarfBuzz's own script/direction detection stays the default).
    if (options?.direction !== undefined) {
      buf.setDirection(
        options.direction === "ttb" ? this.#hb.Direction.TTB
          : options.direction === "rtl" ? this.#hb.Direction.RTL : this.#hb.Direction.LTR,
      );
    }
    if (options?.script !== undefined) buf.setScript(options.script);
    if (options?.language !== undefined) buf.setLanguage(options.language);
    this.#hb.shape(font, buf, features);
    const result: HbShapedGlyph[] = buf.getGlyphInfos();
    const positions = buf.getGlyphPositions();
    for (let i = 0; i < positions.length; i++) {
      const info = result[i]!;
      const position = positions[i]!;
      info.xAdvance = position.xAdvance;
      info.yAdvance = position.yAdvance;
      info.xOffset = position.xOffset;
      info.yOffset = position.yOffset;
    }
    if (text.length <= 1024 && result.length <= 2048) {
      buf.reset();
      this.#spare = buf;
    }
    return result;
  }

  #shapeCaps(
    text: string, font: HbFont, unrestricted: HbFont, features: HbFeature[], options: ShapeOptions,
    plan: CapsPlan,
  ): HbShapedGlyph[] {
    const transform = plan.transform!;
    const native = plan.nativeUppercaseFallback === true;
    if (native && options.features?.some(({ tag, value }) => tag === "smcp" && value === 0)) {
      return this.#shapeBuffer(text, font, features, options);
    }
    const runs: { start: number; end: number; transformed: boolean; parts: { index: number; text: string }[] }[] = [];
    for (const { segment, index } of segmentGraphemes(text)) {
      const candidate = matchesCapsCase(segment, transform) ? localizedCase(segment, !native, options.language) : undefined;
      const transformed = candidate !== undefined && (transform !== "lowercase" || candidate !== segment) &&
        mapsText(font, segment) && mapsText(unrestricted, candidate);
      const end = index + segment.length;
      let run = runs.at(-1);
      if (run === undefined || run.transformed !== transformed) {
        run = { start: index, end, transformed, parts: [] };
        runs.push(run);
      } else {
        run.end = end;
      }
      if (transformed) run.parts.push({ index, text: candidate });
    }
    if (options.direction === "rtl") runs.reverse();
    const nativeFeatures = native && !options.features?.some(({ tag }) => tag === "smcp")
      ? [...features, new this.#hb.Feature("smcp", 1)] : features;
    return runs.flatMap(({ start, end, transformed, parts }) => {
      const source = text.slice(start, end);
      if (!transformed) {
        return this.#shapeBuffer(source, font, features, options).map((glyph) => ({ ...glyph, cluster: glyph.cluster + start }));
      }
      const shaped = this.#shapeBuffer(source, unrestricted, nativeFeatures, options, parts);
      return native ? shaped : shaped.map((glyph) => ({ ...glyph, sizeScale: SMALL_CAPS_SCALE }));
    });
  }

  /**
   * Shape `text`, walking `faceOrder` for coverage. Emits a glyph stream in
   * VISUAL order (HarfBuzz output order — RTL runs already reversed) where
   * each glyph names the face that actually covers it.
   *
   * Glyphs the first face cannot map come back `gid === 0`; their contiguous
   * cluster spans are re-shaped on the next face and spliced in where the
   * missing glyphs sat, preserving the surrounding visual order. A span no
   * face covers keeps the primary face's `.notdef` output.
   */
  shape(text: string, faceOrder: readonly number[], options?: ShapeOptions): HarfBuzzGlyph[] {
    const out: HarfBuzzGlyph[] = [];
    this.#shapeInto(text, 0, faceOrder, options, out);
    return out;
  }

  shapeHorizontal(text: string, faceIndex: number, options: ShapeOptions) {
    if (options.direction === "ttb" || options.caps) return;
    const entry = this.#hbFont(faceIndex, options.variationsForFace?.(faceIndex) ?? options.variations, horizontalRun(text, options));
    if (!entry) return;
    const glyphs = this.#shapeRun(text, entry, options);
    if (!glyphs.length && text.length) return;
    for (const glyph of glyphs) if (!glyph.codepoint) return;
    return { glyphs, upem: entry.upem, variations: entry.variations };
  }

  glyphAdvanceEm(faceIndex: number, glyph: number, vertical: boolean, variations?: readonly FontVariation[]): number | undefined {
    const entry = this.#hbFont(faceIndex, variations, !vertical);
    if (entry === null) return undefined;
    if (!vertical) return entry.font.glyphHAdvance(glyph) / entry.upem;
    const font = entry.verticalFont ??= createVerticalFont(this.#hb, entry);
    return -font.glyphVAdvance(glyph) / entry.upem;
  }

  #shapeInto(
    text: string,
    clusterBase: number,
    faceOrder: readonly number[],
    options: ShapeOptions | undefined,
    out: HarfBuzzGlyph[],
  ): void {
    let entry: ShapingFace | null = null;
    let position = 0;
    for (; position < faceOrder.length; position += 1) {
      const index = faceOrder[position]!;
      entry = this.#hbFont(index, options?.variationsForFace?.(index) ?? options?.variations, horizontalRun(text, options));
      if (entry !== null) break;
    }
    if (entry === null) return;
    const faceIndex = faceOrder[position]!;
    const run = this.#shapeRun(text, entry, options);

    // Contiguous missing-cluster spans → the substrings to re-shape. Cluster
    // values are UTF-16 offsets into `text` (hb_buffer_add_utf16 semantics).
    const missing = position + 1 < faceOrder.length ? missingSpans(run, text.length) : undefined;
    const vertical = options?.direction === "ttb";
    if (!missing) {
      for (const g of run) out.push(this.#toGlyph(g, faceIndex, entry, clusterBase, vertical));
      return;
    }
    const rest = faceOrder.slice(position + 1);
    let cursor = 0;
    while (cursor < run.length) {
      const g = run[cursor]!;
      const span = missing.get(g.cluster);
      if (span === undefined) {
        out.push(this.#toGlyph(g, faceIndex, entry, clusterBase, vertical));
        cursor += 1;
        continue;
      }
      while (cursor < run.length && missing.get(run[cursor]!.cluster) === span) {
        cursor += 1;
      }
      this.#shapeInto(
        text.slice(span.start, span.end),
        clusterBase + span.start,
        rest,
        options,
        out,
      );
    }
  }

  #toGlyph(g: HbShapedGlyph, faceIndex: number, entry: ShapingFace, clusterBase: number, vertical: boolean): HarfBuzzGlyph {
    const scale = g.sizeScale ?? 1;
    const { upem, variations } = entry;
    return {
      glyphId: g.codepoint,
      faceIndex,
      cluster: g.cluster + clusterBase,
      advanceEm: (vertical ? -(g.yAdvance ?? 0) : g.xAdvance ?? 0) * scale / upem,
      xOffsetEm: (g.xOffset ?? 0) * scale / upem,
      yOffsetEm: (g.yOffset ?? 0) * scale / upem,
      ...(g.sizeScale === undefined ? {} : { sizeScale: g.sizeScale }),
      ...(variations === undefined ? {} : { variations }),
    };
  }
}

const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;

function mapsText(font: HbFont, text: string): boolean {
  const covered = (value: string): boolean => [...value].every((character) =>
    IGNORABLE.test(character) || (font.nominalGlyph(character.codePointAt(0)!) ?? 0) > 0);
  if (covered(text)) return true;
  const composed = text.normalize("NFC");
  return composed !== text && covered(composed);
}

interface ClusterSpan {
  readonly start: number;
  readonly end: number;
}

/**
 * The source-text spans that produced `.notdef` glyphs. A cluster start `c`
 * covers `text[c .. nextClusterStart)`; maximal adjacent missing ranges merge
 * into one span so the fallback face reshapes a contiguous substring.
 */
function missingSpans(run: readonly HbShapedGlyph[], textLength: number): ReadonlyMap<number, ClusterSpan> | undefined {
  let missing: Set<number> | undefined;
  for (const g of run) {
    if (g.codepoint === 0) (missing ??= new Set()).add(g.cluster);
  }
  if (!missing) return;
  const spans = new Map<number, ClusterSpan>();
  const bounds = [...new Set(run.map((g) => g.cluster))].sort((a, b) => a - b);
  bounds.push(textLength);
  let previous: { start: number; end: number } | undefined;
  for (let i = 0; i + 1 < bounds.length; i += 1) {
    const c = bounds[i]!;
    if (!missing.has(c)) continue;
    const end = bounds[i + 1]!;
    if (previous !== undefined && previous.end === c) previous.end = end;
    else previous = { start: c, end };
    spans.set(c, previous);
  }
  return spans;
}
