import * as hb from "harfbuzzjs";
import { harfBuzzFaceFor } from "./harfbuzz.js";
import type { FontAxis, FontFace } from "./types.js";
import { fontObliqueAngle, type FontVariation } from "./features.js";

export function readFontAxes(bytes: Uint8Array, offset: number, length: number): Readonly<Record<string, FontAxis>> | undefined {
  if (length < 16 || offset + length > bytes.length) return undefined;
  const table = new DataView(bytes.buffer, bytes.byteOffset + offset, length);
  if (table.getUint32(0) !== 0x00010000) return undefined;
  const axisOffset = table.getUint16(4);
  const axisCount = table.getUint16(8);
  const axisSize = table.getUint16(10);
  if (axisOffset < 16 || axisSize < 20 || axisCount === 0 || axisOffset + axisCount * axisSize > length) return undefined;
  const axes: Record<string, FontAxis> = {};
  for (let index = 0; index < axisCount; index += 1) {
    const record = axisOffset + index * axisSize;
    const tag = String.fromCharCode(table.getUint8(record), table.getUint8(record + 1),
      table.getUint8(record + 2), table.getUint8(record + 3));
    const min = table.getInt32(record + 4) / 65536;
    const defaultValue = table.getInt32(record + 8) / 65536;
    const max = table.getInt32(record + 12) / 65536;
    if (/^[\x20-\x7e]{4}$/.test(tag) && min <= defaultValue && defaultValue <= max) axes[tag] = { min, default: defaultValue, max };
  }
  return Object.keys(axes).length === 0 ? undefined : axes;
}

const variationKeys = new WeakMap<readonly FontVariation[], string>();

export function variationKey(variations: readonly FontVariation[] | undefined): string {
  if (!variations?.length) return "";
  const known = variationKeys.get(variations);
  if (known !== undefined) return known;
  const key = variations.map(({ tag, value }) => `${tag.length}:${tag}:${value}`).join(";");
  if (Object.isFrozen(variations) && variations.every(axis => Object.isFrozen(axis))) variationKeys.set(variations, key);
  return key;
}

export function clampVariations(face: FontFace, requested: readonly FontVariation[]): readonly FontVariation[] {
  const axes = face.variationAxes;
  if (axes === undefined || requested.length === 0) return [];
  const effective = new Map<string, number>();
  for (const { tag, value } of requested) {
    const axis = axes[tag];
    if (axis === undefined || !Number.isFinite(value)) continue;
    const selected = Math.fround(Math.max(axis.min, Math.min(axis.max, value)));
    if (selected === axis.default) effective.delete(tag);
    else effective.set(tag, selected);
  }
  return [...effective].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0).map(([tag, value]) => ({ tag, value }));
}

export interface FontVariationRequest {
  readonly weight: number;
  readonly width: number;
  readonly style: string;
  readonly opticalSize?: number;
  readonly explicit: readonly FontVariation[];
}

export function resolveFontVariations(face: FontFace, request: FontVariationRequest): readonly FontVariation[] {
  const axes = face.variationAxes;
  if (axes === undefined) return [];
  const constrain = (tag: string, value: number): FontVariation => {
    const range = face.variationLimits?.[tag];
    return { tag, value: range === undefined ? value : Math.max(range[0], Math.min(range[1], value)) };
  };
  const style = request.style.trim().toLowerCase();
  const [keyword, angle] = style.split(/\s+/);
  const preferred = keyword === "italic" && axes["ital"] !== undefined || axes["slnt"] === undefined ? "ital" : "slnt";
  const slant = keyword === "normal" ? 0 : -(fontObliqueAngle(angle ?? "") ?? 14);
  return clampVariations(face, [
    constrain("wght", request.weight), constrain("wdth", request.width),
    constrain(preferred, preferred === "ital" ? keyword === "normal" ? 0 : 1 : slant),
    ...(face.variationDefaults ?? []),
    ...(request.opticalSize === undefined ? [] : [{ tag: "opsz", value: request.opticalSize }]),
    ...request.explicit,
  ]);
}

type HarfBuzzFont = InstanceType<typeof hb.Font>;
const instances = new WeakMap<Uint8Array, Map<string, HarfBuzzFont>>();

export function nominalGlyphReader(bytes: Uint8Array, collectionIndex: number): (codePoint: number) => number {
  let font: HarfBuzzFont | undefined;
  const cache = new Map<number, number>();
  return (codePoint) => {
    if (!Number.isInteger(codePoint) || codePoint < 0 || codePoint > 0x10ffff) return 0;
    const previous = cache.get(codePoint);
    if (previous !== undefined) return previous;
    font ??= new hb.Font(harfBuzzFaceFor(hb, bytes, collectionIndex, true));
    const glyph = font.nominalGlyph(codePoint) ?? 0;
    if (cache.size < 16_384) cache.set(codePoint, glyph);
    return glyph;
  };
}

export function hbFontInstance(face: FontFace, variations?: readonly FontVariation[]): HarfBuzzFont | undefined {
  return instance(face, variations, false);
}

function instance(face: FontFace, variations: readonly FontVariation[] | undefined, horizontal: boolean): HarfBuzzFont | undefined {
  if (face.data === undefined) return undefined;
  let cache = instances.get(face.data);
  if (cache === undefined) {
    cache = new Map();
    instances.set(face.data, cache);
  }
  const collectionIndex = face.collectionIndex ?? 0;
  const key = `${horizontal ? "h" : ""}${collectionIndex}/${variationKey(variations)}`;
  const existing = cache.get(key);
  if (existing !== undefined) {
    cache.delete(key);
    cache.set(key, existing);
    return existing;
  }
  const font = new hb.Font(harfBuzzFaceFor(hb, face.data, collectionIndex, horizontal));
  font.setScale(face.unitsPerEm, face.unitsPerEm);
  if (variations !== undefined && variations.length > 0) {
    font.setVariations(variations.map(({ tag, value }) => new hb.Variation(tag, value)));
  }
  if (cache.size >= 32) cache.delete(cache.keys().next().value!);
  cache.set(key, font);
  return font;
}

export function variationMetrics(face: FontFace, variations: readonly FontVariation[] | undefined): Pick<FontFace,
  "ascent" | "descent" | "lineGap" | "xHeight" | "subscriptOffset" | "superscriptOffset" |
  "underlinePosition" | "underlineThickness" | "strikeoutPosition" | "strikeoutThickness"> {
  const font = instance(face, variations, true);
  if (font === undefined) return face;
  const extents = font.hExtents();
  const xHeight = font.getMetricPosition(hb.MetricsTag.X_HEIGHT) ?? face.xHeight;
  const subscriptOffset = font.getMetricPosition(hb.MetricsTag.SUBSCRIPT_EM_Y_OFFSET) ?? face.subscriptOffset;
  const superscriptOffset = font.getMetricPosition(hb.MetricsTag.SUPERSCRIPT_EM_Y_OFFSET) ?? face.superscriptOffset;
  const underlinePosition = font.getMetricPosition(hb.MetricsTag.UNDERLINE_OFFSET) ?? face.underlinePosition;
  const underlineThickness = font.getMetricPosition(hb.MetricsTag.UNDERLINE_SIZE) ?? face.underlineThickness;
  const strikeoutPosition = font.getMetricPosition(hb.MetricsTag.STRIKEOUT_OFFSET) ?? face.strikeoutPosition;
  const strikeoutThickness = font.getMetricPosition(hb.MetricsTag.STRIKEOUT_SIZE) ?? face.strikeoutThickness;
  return {
    ascent: extents.ascender, descent: extents.descender, lineGap: extents.lineGap,
    ...(xHeight === undefined ? {} : { xHeight }),
    ...(subscriptOffset === undefined ? {} : { subscriptOffset }),
    ...(superscriptOffset === undefined ? {} : { superscriptOffset }),
    ...(underlinePosition === undefined ? {} : { underlinePosition }),
    ...(underlineThickness === undefined ? {} : { underlineThickness }),
    ...(strikeoutPosition === undefined ? {} : { strikeoutPosition }),
    ...(strikeoutThickness === undefined ? {} : { strikeoutThickness }),
  };
}

export function variationWeight(face: FontFace | undefined, variations?: readonly FontVariation[]): number | undefined {
  return variations?.find(({ tag }) => tag === "wght")?.value ?? face?.variationAxes?.["wght"]?.default ?? face?.weight;
}

export function variationItalic(face: FontFace | undefined, variations?: readonly FontVariation[]): boolean | undefined {
  const axis = (name: string): number => variations?.find(({ tag }) => tag === name)?.value ?? face?.variationAxes?.[name]?.default ?? 0;
  return face?.variationAxes?.["ital"] !== undefined || face?.variationAxes?.["slnt"] !== undefined
    ? axis("ital") >= 0.5 || axis("slnt") !== 0 : face?.italic;
}
