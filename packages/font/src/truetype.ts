/**
 * `truetype.ts` — a real TrueType/OpenType (`glyf`-flavoured `sfnt`) PARSER.
 *
 * Parses the tables the engine needs to lay out and rasterize text:
 *   - `head`  — units-per-em + loca format;
 *   - `maxp`  — glyph count;
 *   - `hhea`/`hmtx` — ascent/descent + per-glyph advance & left side bearing;
 *   - `cmap`  — Unicode → glyph-id (format 4, the BMP workhorse; format 0 too);
 *   - `loca`/`glyf` — scalable glyph OUTLINES (simple + composite glyphs, with
 *     the full TrueType flag/delta/repeat coordinate encoding).
 *
 * Output is the read-only {@link FontFace}. Glyph outlines are decoded lazily +
 * memoized. This is genuine font technology (the FreeType-parsing analog), not a
 * placeholder; it reads the same `.ttf` files browsers and the OS ship.
 */
import { Reader } from "./sfnt.js";
import { cffOutlineReader } from "./cff.js";
import { nominalGlyphReader, readFontAxes } from "./variations.js";
import type { Contour, FontFace, GlyphMetrics, GlyphOutline, GlyphPoint } from "./types.js";

interface TableRec {
  readonly offset: number;
  readonly length: number;
}

/**
 * Parse an sfnt byte buffer into a {@link FontFace}. Throws on malformed input.
 * `faceIndex` selects a member of a `ttcf` collection (0/default = standalone
 * or first member); each member is a self-contained sfnt directory.
 */
export function parseSfnt(bytes: Uint8Array, faceIndex = 0): FontFace {
  const r = new Reader(bytes);
  let sfntVersion = r.uint32();
  if (sfntVersion === 0x74746366) {
    // "ttcf" header: version(4), numFonts(4), faceOffsets[numFonts].
    r.skip(4);
    const numFonts = r.uint32();
    if (faceIndex < 0 || faceIndex >= numFonts) {
      throw new Error(`font: ttcf face index ${faceIndex} out of range (${numFonts} faces)`);
    }
    r.seek(12 + faceIndex * 4);
    r.seek(r.uint32());
    sfntVersion = r.uint32();
  }
  const numTables = r.uint16();
  r.skip(6); // searchRange, entrySelector, rangeShift.
  const tables = new Map<string, TableRec>();
  for (let i = 0; i < numTables; i += 1) {
    const tag = r.tag();
    r.uint32(); // checksum (not verified — parsers may ignore).
    const offset = r.uint32();
    const length = r.uint32();
    tables.set(tag, { offset, length });
  }

  const need = (tag: string): TableRec => {
    const t = tables.get(tag);
    if (t === undefined) throw new Error(`font: required table '${tag}' is missing`);
    return t;
  };

  // ---- head: unitsPerEm + indexToLocFormat ---------------------------------
  const head = need("head");
  r.seek(head.offset + 18);
  const unitsPerEm = r.uint16();
  r.seek(head.offset + 50);
  const indexToLocFormat = r.int16();

  // ---- maxp: glyph count ---------------------------------------------------
  const maxp = need("maxp");
  r.seek(maxp.offset + 4);
  const numGlyphs = r.uint16();

  // ---- hhea: ascent/descent + numberOfHMetrics -----------------------------
  const hhea = need("hhea");
  r.seek(hhea.offset + 4);
  const ascent = r.int16();
  const descent = r.int16();
  const lineGap = r.int16();
  r.seek(hhea.offset + 34);
  const numberOfHMetrics = r.uint16();

  // ---- hmtx: advance widths + left side bearings ---------------------------
  const hmtx = need("hmtx");
  const fullMetrics = Math.min(numGlyphs, numberOfHMetrics);
  const metricBytes = (fullMetrics + numGlyphs) * 2;
  if (hmtx.length < metricBytes) throw new Error("font: truncated hmtx");
  const metrics = new DataView(bytes.buffer, bytes.byteOffset + hmtx.offset, metricBytes);
  const metricsOf = (glyphId: number): GlyphMetrics => {
    const id = Math.min(glyphId, numGlyphs - 1);
    if (!Number.isInteger(id) || id < 0) return { advanceWidth: 0, leftSideBearing: 0 };
    return {
      advanceWidth: fullMetrics ? metrics.getUint16(Math.min(id, fullMetrics - 1) * 4) : 0,
      leftSideBearing: metrics.getInt16(id < fullMetrics ? id * 4 + 2 : (fullMetrics + id) * 2),
    };
  };

  let decodeOutline: (glyphId: number) => GlyphOutline;
  if (sfntVersion === 0x4f54544f) {
    const cff = tables.get("CFF ") ?? tables.get("CFF2");
    if (cff === undefined || cff.length === 0 || cff.offset + cff.length > bytes.length) {
      throw new Error("font: invalid CFF outline table");
    }
    decodeOutline = cffOutlineReader(bytes, faceIndex, unitsPerEm);
  } else {
    const loca = need("loca");
    const shortOffsets = indexToLocFormat === 0;
    const size = (numGlyphs + 1) * (shortOffsets ? 2 : 4);
    if (loca.length < size) throw new Error("font: truncated loca");
    const locations = new DataView(bytes.buffer, bytes.byteOffset + loca.offset, size);
    const glyfOffsets = (id: number) => id > numGlyphs ? 0 :
      shortOffsets ? locations.getUint16(id * 2) * 2 : locations.getUint32(id * 4);
    const glyf = need("glyf");
    decodeOutline = (glyphId) => decodeGlyph(r, glyf.offset, glyfOffsets, glyphId, 0);
  }
  need("cmap");
  const fvar = tables.get("fvar");
  const variationAxes = fvar === undefined ? undefined : readFontAxes(bytes, fvar.offset, fvar.length);

  // ---- OS/2: usWeightClass (optional — some minimal fonts omit OS/2) -------
  const os2 = tables.get("OS/2");
  let weight: number | undefined;
  let xHeight: number | undefined;
  let italic = false;
  let subscriptOffset: number | undefined;
  let superscriptOffset: number | undefined;
  let strikeoutPosition: number | undefined;
  let strikeoutThickness: number | undefined;
  if (os2 !== undefined && os2.length >= 6) {
    r.seek(os2.offset);
    const version = r.uint16();
    r.seek(os2.offset + 4);
    weight = r.uint16();
    if (os2.length >= 26) {
      r.seek(os2.offset + 16);
      subscriptOffset = r.int16();
      r.seek(os2.offset + 24);
      superscriptOffset = r.int16();
    }
    if (os2.length >= 30) {
      r.seek(os2.offset + 26);
      strikeoutThickness = r.int16();
      strikeoutPosition = r.int16();
    }
    if (os2.length >= 64) {
      r.seek(os2.offset + 62);
      italic = (r.uint16() & 0x1) !== 0;
    }
    if (version >= 2 && os2.length >= 88) {
      r.seek(os2.offset + 86);
      xHeight = r.int16();
    }
  }
  const post = tables.get("post");
  let underlinePosition: number | undefined;
  let underlineThickness: number | undefined;
  if (post !== undefined && post.length >= 12) {
    r.seek(post.offset + 8);
    underlinePosition = r.int16();
    underlineThickness = r.int16();
  }

  const outlineCache = new Map<number, GlyphOutline>();
  const readOutline = (glyphId: number): GlyphOutline => {
    const cached = outlineCache.get(glyphId);
    if (cached !== undefined) return cached;
    const out = decodeOutline(glyphId);
    outlineCache.set(glyphId, out);
    return out;
  };

  return {
    unitsPerEm,
    numGlyphs,
    ascent,
    descent,
    lineGap,
    data: bytes,
    ...(variationAxes === undefined ? {} : { variationAxes }),
    ...(tables.has("COLR") && tables.has("CPAL") ? { hasColorGlyphs: true } : {}),
    ...(tables.has("sbix") ? { bitmapStrikes: true } : {}),
    ...(faceIndex > 0 ? { collectionIndex: faceIndex } : {}),
    ...(weight !== undefined ? { weight } : {}),
    ...(xHeight !== undefined ? { xHeight } : {}),
    ...(italic ? { italic: true } : {}),
    ...(subscriptOffset !== undefined && subscriptOffset !== 0 ? { subscriptOffset } : {}),
    ...(superscriptOffset !== undefined && superscriptOffset !== 0 ? { superscriptOffset } : {}),
    ...(underlinePosition === undefined ? {} : { underlinePosition }),
    ...(underlineThickness === undefined ? {} : { underlineThickness }),
    ...(strikeoutPosition === undefined ? {} : { strikeoutPosition }),
    ...(strikeoutThickness === undefined ? {} : { strikeoutThickness }),
    glyphIdForCodePoint: nominalGlyphReader(bytes, faceIndex),
    metricsOf,
    outlineOf: (glyphId: number): GlyphOutline =>
      glyphId < 0 || glyphId >= numGlyphs ? EMPTY_OUTLINE : readOutline(glyphId),
  };
}

export const parseTrueType = parseSfnt;

const EMPTY_OUTLINE: GlyphOutline = { contours: [], xMin: 0, yMin: 0, xMax: 0, yMax: 0 };

// ---------------------------------------------------------------------------
// glyf decoding
// ---------------------------------------------------------------------------

const ON_CURVE = 0x01;
const X_SHORT = 0x02;
const Y_SHORT = 0x04;
const REPEAT = 0x08;
const X_SAME_OR_POS = 0x10;
const Y_SAME_OR_POS = 0x20;

// composite component flags
const ARG_1_AND_2_ARE_WORDS = 0x0001;
const ARGS_ARE_XY_VALUES = 0x0002;
const WE_HAVE_A_SCALE = 0x0008;
const MORE_COMPONENTS = 0x0020;
const WE_HAVE_AN_X_AND_Y_SCALE = 0x0040;
const WE_HAVE_A_TWO_BY_TWO = 0x0080;

function decodeGlyph(
  r: Reader,
  glyfBase: number,
  offsets: (id: number) => number,
  glyphId: number,
  depth: number,
): GlyphOutline {
  const start = offsets(glyphId);
  const end = offsets(glyphId + 1);
  if (end <= start) return EMPTY_OUTLINE; // empty glyph (e.g. space).
  r.seek(glyfBase + start);
  const numberOfContours = r.int16();
  const xMin = r.int16();
  const yMin = r.int16();
  const xMax = r.int16();
  const yMax = r.int16();
  if (numberOfContours < 0) {
    return decodeComposite(r, glyfBase, offsets, depth, xMin, yMin, xMax, yMax);
  }
  return decodeSimple(r, numberOfContours, xMin, yMin, xMax, yMax);
}

function decodeSimple(
  r: Reader,
  numberOfContours: number,
  xMin: number,
  yMin: number,
  xMax: number,
  yMax: number,
): GlyphOutline {
  const endPts: number[] = [];
  for (let i = 0; i < numberOfContours; i += 1) endPts.push(r.uint16());
  const numPoints = numberOfContours === 0 ? 0 : (endPts[numberOfContours - 1] ?? -1) + 1;
  const instructionLength = r.uint16();
  r.skip(instructionLength);

  // Flags (with run-length REPEAT compression).
  const flags = new Array<number>(numPoints);
  for (let i = 0; i < numPoints; ) {
    const f = r.uint8();
    flags[i] = f;
    i += 1;
    if ((f & REPEAT) !== 0) {
      let count = r.uint8();
      while (count > 0 && i < numPoints) {
        flags[i] = f;
        i += 1;
        count -= 1;
      }
    }
  }

  // X then Y coordinates, delta-encoded against the running position.
  const xs = readCoords(r, flags, numPoints, X_SHORT, X_SAME_OR_POS);
  const ys = readCoords(r, flags, numPoints, Y_SHORT, Y_SAME_OR_POS);

  const contours: Contour[] = [];
  let p = 0;
  for (let c = 0; c < numberOfContours; c += 1) {
    const last = endPts[c] ?? -1;
    const pts: GlyphPoint[] = [];
    for (; p <= last; p += 1) {
      pts.push({ x: xs[p] ?? 0, y: ys[p] ?? 0, onCurve: ((flags[p] ?? 0) & ON_CURVE) !== 0 });
    }
    if (pts.length > 0) contours.push(pts);
  }
  return { contours, xMin, yMin, xMax, yMax };
}

/** Decode the delta-encoded coordinate stream for one axis. */
function readCoords(
  r: Reader,
  flags: readonly number[],
  numPoints: number,
  shortBit: number,
  sameOrPosBit: number,
): number[] {
  const coords = new Array<number>(numPoints);
  let value = 0;
  for (let i = 0; i < numPoints; i += 1) {
    const f = flags[i] ?? 0;
    if ((f & shortBit) !== 0) {
      const delta = r.uint8();
      value += (f & sameOrPosBit) !== 0 ? delta : -delta;
    } else if ((f & sameOrPosBit) === 0) {
      value += r.int16();
    } // else: same as previous (delta 0).
    coords[i] = value;
  }
  return coords;
}

function decodeComposite(
  r: Reader,
  glyfBase: number,
  offsets: (id: number) => number,
  depth: number,
  xMin: number,
  yMin: number,
  xMax: number,
  yMax: number,
): GlyphOutline {
  if (depth > 5) return EMPTY_OUTLINE; // defensive recursion guard.
  const contours: Contour[] = [];
  let more = true;
  while (more) {
    const flags = r.uint16();
    const componentGlyph = r.uint16();
    let arg1: number;
    let arg2: number;
    if ((flags & ARG_1_AND_2_ARE_WORDS) !== 0) {
      arg1 = r.int16();
      arg2 = r.int16();
    } else {
      arg1 = r.int8();
      arg2 = r.int8();
    }
    let a = 1;
    let b = 0;
    let c = 0;
    let d = 1;
    if ((flags & WE_HAVE_A_SCALE) !== 0) {
      a = d = f2dot14(r.int16());
    } else if ((flags & WE_HAVE_AN_X_AND_Y_SCALE) !== 0) {
      a = f2dot14(r.int16());
      d = f2dot14(r.int16());
    } else if ((flags & WE_HAVE_A_TWO_BY_TWO) !== 0) {
      a = f2dot14(r.int16());
      b = f2dot14(r.int16());
      c = f2dot14(r.int16());
      d = f2dot14(r.int16());
    }
    const dx = (flags & ARGS_ARE_XY_VALUES) !== 0 ? arg1 : 0;
    const dy = (flags & ARGS_ARE_XY_VALUES) !== 0 ? arg2 : 0;

    const savedPos = r.pos;
    const sub = decodeGlyph(r, glyfBase, offsets, componentGlyph, depth + 1);
    r.seek(savedPos);
    for (const contour of sub.contours) {
      contours.push(
        contour.map((pt) => ({
          x: a * pt.x + c * pt.y + dx,
          y: b * pt.x + d * pt.y + dy,
          onCurve: pt.onCurve,
        })),
      );
    }
    more = (flags & MORE_COMPONENTS) !== 0;
  }
  return { contours, xMin, yMin, xMax, yMax };
}

/** Convert a TrueType F2Dot14 fixed-point value to a float. */
function f2dot14(v: number): number {
  return v / 16384;
}
