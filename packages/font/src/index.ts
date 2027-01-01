export const PACKAGE_NAME = "@browser-engine/font" as const;

export type {
  FontFace,
  GlyphMetrics,
  GlyphOutline,
  GlyphPoint,
  GlyphRaster,
  Contour,
  GlyphCoverageSource,
  GlyphRasterSource,
} from "./types.js";
export { includesCodePoint } from "./types.js";

export { parseSfnt, parseTrueType } from "./truetype.js";
export {
  compileTrueType,
  compileTrueTypeCollection,
  type CompileFont,
  type CompileGlyph,
} from "./compile.js";
export { rasterizeOutline } from "./raster.js";
export {
  loadTrueTypeFontFromBytes,
  loadTrueTypeFontFromUrl,
  loadTrueTypeFontFromPath,
  loadPreferredSystemFont,
  loadPreferredSystemBoldFont,
  preferredSystemTrueTypePaths,
  preferredSystemTrueTypePath,
  preferredSystemBoldPath,
  discoverSystemFontDirs,
} from "./font-loader.js";
export {
  builtinFont,
  builtinFontBytes,
  builtinCompileFont,
} from "./builtin.js";
export {
  GLYPH_WIDTH,
  GLYPH_HEIGHT,
  GLYPH_ART_BY_CODEPOINT,
} from "./glyph-art.js";
export {
  fallbackCoverageSource,
  advanceEmForCodePoint,
  faceTableRasterSource,
} from "./fallback.js";
export {
  HarfBuzzShaper,
  type HarfBuzzApi,
  type HarfBuzzGlyph,
  type ShapeOptions,
} from "./harfbuzz.js";
export {
  readSfntFaceInfo,
  readSfntFaceInfoFromFile,
  type SfntFaceInfo,
} from "./names.js";
export {
  cssFontFeatures,
  fontStretchWidthClass,
  fontStretchPercent,
  isGenericFamily,
  parseFontFamilyList,
  parseFontFeatureSettings,
  parseVariationSettings,
  type CssFeatureInput,
  type FontFeatureSpec,
  type FontVariation,
} from "./features.js";
export { hbFontInstance, resolveFontVariations, variationMetrics, variationKey, variationItalic, variationWeight, type FontVariationRequest } from "./variations.js";
export { FontRegistry, type FontRegistrationInfo, type FontSelect, type WebFontDefinition } from "./registry.js";
export {
  collectFontFaceDescriptors,
  fontFaceFormatSupported,
  parseFontFaceRule,
  type FontDisplay,
  type FontFaceDescriptor,
  type FontFaceSource,
} from "./fontface.js";
export { faceFromSourceBytes } from "./font-source.js";
export { isWoff, unwrapWoff } from "./woff.js";
export { isWoff2, unwrapWoff2 } from "./woff2.js";

import type { FontFace, GlyphCoverageSource, GlyphRaster } from "./types.js";
import { rasterizeOutline } from "./raster.js";

export function coverageSource(font: FontFace): GlyphCoverageSource {
  return {
    glyphId: (cp: number): number => font.glyphIdForCodePoint(cp),
    advanceEm: (glyphId: number): number => font.metricsOf(glyphId).advanceWidth / font.unitsPerEm,
    ascentEm: font.ascent / font.unitsPerEm,
    raster: (glyphId: number, fontSizePx: number): GlyphRaster =>
      rasterizeOutline(font.outlineOf(glyphId), fontSizePx / font.unitsPerEm),
  };
}
export { systemFontMatch } from "./system-fallback.js";
