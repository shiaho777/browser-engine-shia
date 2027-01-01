import { rasterizeOutline } from "./raster.js";
import { outlineFromHarfBuzz } from "./cff.js";
import { rasterizeColorGlyph } from "./color-glyph.js";
import { hasSystemGlyphRaster, rasterizeSystemGlyph, rasterizeSystemMask } from "./system-fallback.js";
import { hbFontInstance, variationItalic, variationKey, variationWeight } from "./variations.js";
import type { FontFace, GlyphCoverageSource, GlyphRaster, GlyphRasterOptions, GlyphRasterSource } from "./types.js";

const EMPTY_RASTER: GlyphRaster = {
  width: 0,
  height: 0,
  coverage: new Float64Array(0),
  left: 0,
  top: 0,
};

export function fallbackCoverageSource(faces: readonly FontFace[]): GlyphCoverageSource {
  if (faces.length === 0) {
    throw new Error("font: fallbackCoverageSource requires at least one FontFace");
  }
  type Slot = { face: FontFace; gid: number };
  const slots: Slot[] = [];
  const byCodePoint = new Map<number, number>();
  const primary = faces[0]!;

  const resolve = (codePoint: number): number => {
    const cached = byCodePoint.get(codePoint);
    if (cached !== undefined) return cached;
    for (const face of faces) {
      const gid = face.glyphIdForCodePoint(codePoint);
      if (gid !== 0) {
        const sid = slots.length + 1;
        slots.push({ face, gid });
        byCodePoint.set(codePoint, sid);
        return sid;
      }
    }
    byCodePoint.set(codePoint, 0);
    return 0;
  };

  return {
    glyphId: resolve,
    advanceEm: (syntheticId: number): number => {
      if (syntheticId <= 0) return 0;
      const slot = slots[syntheticId - 1];
      if (slot === undefined) return 0;
      return slot.face.metricsOf(slot.gid).advanceWidth / slot.face.unitsPerEm;
    },
    ascentEm: primary.ascent / primary.unitsPerEm,
    raster: (syntheticId: number, fontSizePx: number): GlyphRaster => {
      if (syntheticId <= 0) return EMPTY_RASTER;
      const slot = slots[syntheticId - 1];
      if (slot === undefined) return EMPTY_RASTER;
      return rasterizeOutline(slot.face.outlineOf(slot.gid), fontSizePx / slot.face.unitsPerEm);
    },
  };
}

/**
 * The post-shaping raster source (RFC 0002): a {@link GlyphRasterSource} over
 * a face TABLE — the same ordered list the pipeline shaper resolves
 * `faceIndex` against. A text command's `(faceIndex, glyphId)` pair goes
 * straight to `faces[faceIndex].outlineOf(glyphId)`; no code-point resolution
 * happens at raster time (that is the shaper's job now).
 */
export function faceTableRasterSource(faces: readonly FontFace[]): GlyphRasterSource {
  if (faces.length === 0) {
    throw new Error("font: faceTableRasterSource requires at least one FontFace");
  }
  const cache = new Map<number | string, { readonly face: FontFace; readonly raster: GlyphRaster<Float64Array | Uint8Array> }>();
  const limit = 8 << 20;
  let bytes = 0;
  const instances = new Map<string, number>();
  let lastInstance: { faceIndex: number; axes: string; slot: number } | undefined;
  const variableSlot = (faceIndex: number, axes: string): number | undefined => {
    if (lastInstance?.faceIndex === faceIndex && lastInstance.axes === axes) return lastInstance.slot;
    if (axes.length > 256) return;
    const key = faceIndex + "/" + axes;
    let slot = instances.get(key);
    if (slot === undefined) {
      if (instances.size >= 512) return;
      slot = 65536 + instances.size;
      instances.set(key, slot);
    }
    lastInstance = { faceIndex, axes, slot };
    return slot;
  };
  const lookup = (faceIndex: number, glyphId: number, fontSizePx: number, options: GlyphRasterOptions | undefined, compact: boolean) => {
    const face = faces[faceIndex];
    if (face === undefined || glyphId < 0) return EMPTY_RASTER;
    const { variations, foreground, palette, subpixelX } = options ?? {};
    const colorKey = face.hasColorGlyphs === true ? `/${foreground?.r ?? 0},${foreground?.g ?? 0},${foreground?.b ?? 0}/${palette ?? "normal"}` : "";
    const phase = hasSystemGlyphRaster && face.systemFont !== undefined && face.hasColorGlyphs !== true && subpixelX !== undefined
      ? Math.round(subpixelX * 4) / 4 : undefined;
    const axesKey = variations?.length ? variationKey(variations) : "";
    const subpixel = phase === undefined ? 7 : phase * 4 + 2;
    const size64 = fontSizePx * 64;
    const slot = faceIndex >= 0 && faceIndex < 65536 && Number.isInteger(faceIndex) && !colorKey
      ? axesKey ? variableSlot(faceIndex, axesKey) : faceIndex : undefined;
    const rawKey = slot !== undefined && Number.isInteger(glyphId) && glyphId < 65536 && Number.isInteger(size64) &&
      size64 >= 0 && size64 < 131072 && (phase === undefined || subpixel >= 0 && subpixel < 7)
      ? ((slot * 65536 + glyphId) * 131072 + size64) * 8 + subpixel
      : `${faceIndex}/${glyphId}/${fontSizePx}/${axesKey}${colorKey}${phase === undefined ? "" : `/${phase}`}`;
    const key = compact && phase !== undefined ? typeof rawKey === "number" ? -1 - rawKey : "b" + rawKey : rawKey;
    const cached = cache.get(key);
    if (cached !== undefined) {
      if (cached.face === face) {
        if (bytes >= limit * 0.75 || cache.size >= 3072) {
          cache.delete(key);
          cache.set(key, cached);
        }
        return cached.raster;
      }
      cache.delete(key);
      bytes -= rasterBytes(cached.raster);
    }
    const pixelsPerUnit = fontSizePx / face.unitsPerEm;
    let raster: GlyphRaster<Float64Array | Uint8Array> | undefined = rasterizeColorGlyph(face, glyphId, pixelsPerUnit, foreground, palette, variations);
    if (raster === undefined && phase !== undefined) {
      const system = compact ? rasterizeSystemMask : rasterizeSystemGlyph;
      raster = system(face, glyphId, fontSizePx, phase, variations, axesKey);
    }
    if (raster === undefined) {
      const font = variations === undefined || variations.length === 0 ? undefined : hbFontInstance(face, variations);
      const outline = font === undefined ? face.outlineOf(glyphId) : outlineFromHarfBuzz(font, glyphId);
      raster = rasterizeOutline(outline, pixelsPerUnit);
    }
    const size = rasterBytes(raster);
    if (size <= limit) {
      while (bytes + size > limit || cache.size >= 4096) {
        const [oldest, value] = cache.entries().next().value!;
        cache.delete(oldest);
        bytes -= rasterBytes(value.raster);
      }
      cache.set(key, { face, raster });
      bytes += size;
    }
    return raster;
  };
  return {
    trimCache(maxBytes) {
      if (bytes <= maxBytes) return;
      for (const [key, entry] of cache) {
        cache.delete(key);
        bytes -= rasterBytes(entry.raster);
        if (bytes <= maxBytes) break;
      }
    },
    get ascentEm() { const primary = faces[0]!; return primary.ascent / primary.unitsPerEm; },
    raster: (faceIndex, glyphId, size, options) => lookup(faceIndex, glyphId, size, options, false) as GlyphRaster,
    rasterMask: (faceIndex, glyphId, size, options) => lookup(faceIndex, glyphId, size, options, true),
    faceWeight: (faceIndex, variations) => variationWeight(faces[faceIndex], variations),
    faceItalic: (faceIndex, variations) => variationItalic(faces[faceIndex], variations),
  };
}

function rasterBytes(raster: GlyphRaster<Float64Array | Uint8Array>): number {
  return raster.coverage.byteLength + (raster.rgba?.byteLength ?? 0);
}

export function advanceEmForCodePoint(faces: readonly FontFace[], codePoint: number): number {
  for (const face of faces) {
    const gid = face.glyphIdForCodePoint(codePoint);
    if (gid !== 0) {
      return face.metricsOf(gid).advanceWidth / face.unitsPerEm;
    }
  }
  const face = faces[0];
  if (face === undefined) return 0;
  return face.metricsOf(0).advanceWidth / face.unitsPerEm;
}
