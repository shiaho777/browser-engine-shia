import * as hb from "harfbuzzjs";
import type { Color, Matrix } from "@browser-engine/ir";
import { compositeColor, sourceOver, type PremultipliedColor } from "./color-composite.js";
import { colorLineSampler, linearPosition, premultiplied, radialPosition, sweepPosition, type GradientPosition } from "./color-gradients.js";
import { outlineFromHarfBuzz } from "./cff.js";
import { rasterizeOutline } from "./raster.js";
import type { FontFace, GlyphOutline, GlyphRaster } from "./types.js";
import type { FontVariation } from "./features.js";
import { hbFontInstance } from "./variations.js";

type Bounds = Pick<GlyphOutline, "xMin" | "xMax" | "yMin" | "yMax">;
type SampleColor = (x: number, y: number) => PremultipliedColor;

type Clip = {
  readonly outline: GlyphOutline;
  readonly region: Bounds;
  readonly parent: Clip | undefined;
};

type PaintNode =
  | { readonly kind: "fill"; readonly clip: Clip; readonly color: SampleColor }
  | { readonly kind: "group"; readonly clip: Clip | undefined; readonly layers: readonly PaintNode[]; readonly mode: hb.PaintCompositeMode };

const IDENTITY: Matrix = [1, 0, 0, 1, 0, 0];
const GLYPH_PIXEL_LIMIT = 1_048_576;
const EMPTY: GlyphRaster = { width: 0, height: 0, left: 0, top: 0, coverage: new Float64Array(0), rgba: new Uint8ClampedArray(0) };

function multiply(a: Matrix, b: Matrix): Matrix {
  return [a[0] * b[0] + a[2] * b[1], a[1] * b[0] + a[3] * b[1], a[0] * b[2] + a[2] * b[3],
    a[1] * b[2] + a[3] * b[3], a[0] * b[4] + a[2] * b[5] + a[4], a[1] * b[4] + a[3] * b[5] + a[5]];
}

function inverse([a, b, c, d, e, f]: Matrix): Matrix | undefined {
  const determinant = a * d - b * c;
  if (determinant === 0 || !Number.isFinite(determinant)) return undefined;
  return [d / determinant, -b / determinant, -c / determinant, a / determinant,
    (c * f - d * e) / determinant, (b * e - a * f) / determinant];
}

function transformedOutline(outline: GlyphOutline, [a, b, c, d, e, f]: Matrix): GlyphOutline {
  let xMin = Infinity;
  let yMin = Infinity;
  let xMax = -Infinity;
  let yMax = -Infinity;
  const contours = outline.contours.map((contour) => contour.map((point) => {
    const x = a * point.x + c * point.y + e;
    const y = b * point.x + d * point.y + f;
    xMin = Math.min(xMin, x);
    xMax = Math.max(xMax, x);
    yMin = Math.min(yMin, y);
    yMax = Math.max(yMax, y);
    return { ...point, x, y };
  }));
  return { contours, xMin, xMax, yMin, yMax };
}

function rectangle(xMin: number, yMin: number, xMax: number, yMax: number): GlyphOutline {
  const corners = [[xMin, yMin], [xMax, yMin], [xMax, yMax], [xMin, yMax]] as const;
  return { xMin, xMax, yMin, yMax, contours: [corners.map(([x, y]) => ({ x, y, onCurve: true }))] };
}

function intersect(a: Bounds, b: Bounds): Bounds {
  return { xMin: Math.max(a.xMin, b.xMin), xMax: Math.min(a.xMax, b.xMax),
    yMin: Math.max(a.yMin, b.yMin), yMax: Math.min(a.yMax, b.yMax) };
}

function unite(a: Bounds, b: Bounds): Bounds {
  return { xMin: Math.min(a.xMin, b.xMin), xMax: Math.max(a.xMax, b.xMax),
    yMin: Math.min(a.yMin, b.yMin), yMax: Math.max(a.yMax, b.yMax) };
}

class GlyphPaint {
  readonly layers: PaintNode[] = [];
  readonly #groups: { clip: Clip | undefined; layers: PaintNode[] }[] = [];
  readonly #transforms: Matrix[] = [IDENTITY];
  readonly #clips: Clip[] = [];
  readonly #defaultClip: Clip | undefined;
  bounds: Bounds | undefined;
  invalid = false;
  #cost = 0;

  constructor(extents: ReturnType<hb.Font["glyphExtents"]>) {
    if (extents === undefined) return;
    const x = extents.xBearing;
    const y = extents.yBearing;
    const xEnd = x + extents.width;
    const yEnd = y + extents.height;
    const outline = rectangle(Math.min(x, xEnd), Math.min(y, yEnd), Math.max(x, xEnd), Math.max(y, yEnd));
    this.#defaultClip = { outline, region: outline, parent: undefined };
  }

  get transform(): Matrix { return this.#transforms.at(-1) ?? IDENTITY; }

  pushTransform(matrix: Matrix): void { this.#transforms.push(multiply(this.transform, matrix)); }
  popTransform(): void { this.#transforms.pop(); }

  pushClip(outline: GlyphOutline): void {
    if (this.invalid) return;
    if (this.#clips.length >= 64) {
      this.invalid = true;
      return;
    }
    const shape = this.transform === IDENTITY ? outline : transformedOutline(outline, this.transform);
    const parent = this.#clips.at(-1);
    this.#clips.push({ outline: shape, region: parent === undefined ? shape : intersect(shape, parent.region), parent });
  }

  popClip(): void { this.#clips.pop(); }

  pushGroup(): void {
    this.#groups.push({ clip: this.#clips.at(-1), layers: [] });
    if (this.#groups.length > 24) this.invalid = true;
  }

  popGroup(mode: hb.PaintCompositeMode): void {
    const group = this.#groups.pop();
    if (group !== undefined) this.#add({ kind: "group", ...group, mode });
  }

  fill(color: SampleColor): void {
    const clip = this.#clips.at(-1) ?? this.#defaultClip;
    if (clip === undefined || !(clip.region.xMin < clip.region.xMax && clip.region.yMin < clip.region.yMax)) return;
    this.bounds = this.bounds === undefined ? clip.region : unite(this.bounds, clip.region);
    this.#add({ kind: "fill", clip, color });
  }

  gradient(line: hb.ColorLine, position: GradientPosition): void {
    const matrix = inverse(this.transform);
    if (matrix === undefined) return;
    const color = colorLineSampler(line);
    this.fill((x, y) => color(position(matrix[0] * x + matrix[2] * y + matrix[4], matrix[1] * x + matrix[3] * y + matrix[5])));
  }

  #add(node: PaintNode): void {
    this.#cost += 1;
    if (this.#cost > 4096) this.invalid = true;
    if (!this.invalid) (this.#groups.at(-1)?.layers ?? this.layers).push(node);
  }
}

let functions: hb.PaintFuncs | undefined;

function colorPaintFunctions(): hb.PaintFuncs {
  if (functions !== undefined) return functions;
  const result = new hb.PaintFuncs();
  result.setPushTransformFunc((a, b, c, d, e, f, data) => (data as GlyphPaint).pushTransform([a, b, c, d, e, f]));
  result.setPopTransformFunc((data) => (data as GlyphPaint).popTransform());
  result.setPushClipGlyphFunc((glyph, font, data) => {
    const trace = data as GlyphPaint;
    if (!trace.invalid) trace.pushClip(outlineFromHarfBuzz(font, glyph));
  });
  result.setPushClipRectangleFunc((x0, y0, x1, y1, data) => (data as GlyphPaint).pushClip(rectangle(x0, y0, x1, y1)));
  result.setPopClipFunc((data) => (data as GlyphPaint).popClip());
  result.setColorFunc((_foreground, color, data) => {
    const sample = premultiplied(color);
    (data as GlyphPaint).fill(() => sample);
  });
  result.setLinearGradientFunc((line, x0, y0, x1, y1, x2, y2, data) =>
    (data as GlyphPaint).gradient(line, linearPosition(x0, y0, x1, y1, x2, y2)));
  result.setRadialGradientFunc((line, x0, y0, r0, x1, y1, r1, data) =>
    (data as GlyphPaint).gradient(line, radialPosition(x0, y0, r0, x1, y1, r1)));
  result.setSweepGradientFunc((line, x, y, start, end, data) =>
    (data as GlyphPaint).gradient(line, sweepPosition(x, y, start, end, line.extend)));
  result.setPushGroupFunc((data) => (data as GlyphPaint).pushGroup());
  result.setPopGroupFunc((mode, data) => (data as GlyphPaint).popGroup(mode));
  functions = result;
  return result;
}

const paletteIndexes = new WeakMap<hb.Face, readonly [number, number]>();

function paletteIndex(face: hb.Face, palette: string | undefined): number {
  if (palette !== "light" && palette !== "dark") return 0;
  let indexes = paletteIndexes.get(face);
  if (indexes === undefined) {
    const palettes = face.getColorPalettes();
    indexes = [Math.max(0, palettes.findIndex(({ flags }) => (flags & 1) !== 0)),
      Math.max(0, palettes.findIndex(({ flags }) => (flags & 2) !== 0))];
    paletteIndexes.set(face, indexes);
  }
  return indexes[palette === "light" ? 0 : 1];
}

export function rasterizeColorGlyph(
  face: FontFace, glyph: number, pixelsPerUnit: number, foreground: Color | undefined,
  palette: string | undefined, variations: readonly FontVariation[] | undefined,
): GlyphRaster | undefined {
  if (face.hasColorGlyphs !== true || !Number.isFinite(pixelsPerUnit) || pixelsPerUnit <= 0) return undefined;
  const font = hbFontInstance(face, variations);
  if (font === undefined || (!font.face.glyphHasColorPaint(glyph) && font.face.getGlyphColorLayers(glyph).length === 0)) return undefined;
  const trace = new GlyphPaint(font.glyphExtents(glyph));
  if (!font.paintGlyphOrFail(glyph, colorPaintFunctions(), trace, paletteIndex(font.face, palette), {
    red: foreground?.r ?? 0, green: foreground?.g ?? 0, blue: foreground?.b ?? 0, alpha: 255,
  }) || trace.invalid) return undefined;
  const bounds = trace.bounds;
  if (bounds === undefined) return EMPTY;
  const s = pixelsPerUnit;
  const area = { x0: Math.floor(bounds.xMin * s), x1: Math.ceil(bounds.xMax * s),
    y0: Math.floor(-bounds.yMax * s), y1: Math.ceil(-bounds.yMin * s) };
  const width = area.x1 - area.x0;
  const height = area.y1 - area.y0;
  if (!Number.isFinite(width * height) || width <= 0 || height <= 0 || width * height > GLYPH_PIXEL_LIMIT) return EMPTY;
  const packed = new Float32Array(width * height * 4);
  const masks = new Map<Clip, GlyphRaster>();
  let workRemaining = 8 * GLYPH_PIXEL_LIMIT;
  const charge = (pixels: number): boolean => (workRemaining -= pixels) >= 0;

  const maskFor = (clip: Clip): GlyphRaster => {
    const existing = masks.get(clip);
    if (existing !== undefined) return existing;
    const parent = clip.parent === undefined ? undefined : maskFor(clip.parent);
    const limit = parent === undefined ? area : {
      x0: parent.left, x1: parent.left + parent.width, y0: -parent.top, y1: -parent.top + parent.height,
    };
    const w = Math.max(0, Math.min(limit.x1, Math.ceil(clip.outline.xMax * s)) - Math.max(limit.x0, Math.floor(clip.outline.xMin * s)));
    const h = Math.max(0, Math.min(limit.y1, Math.ceil(-clip.outline.yMin * s)) - Math.max(limit.y0, Math.floor(-clip.outline.yMax * s)));
    if (!charge(w * h)) return EMPTY;
    const raster = rasterizeOutline(clip.outline, s, limit);
    if (parent !== undefined) {
      for (let y = 0; y < raster.height; y += 1) {
        const parentRow = (y - raster.top + parent.top) * parent.width + raster.left - parent.left;
        const row = y * raster.width;
        for (let x = 0; x < raster.width; x += 1) {
          raster.coverage[row + x] = raster.coverage[row + x]! * (parent.coverage[parentRow + x] ?? 0);
        }
      }
    }
    masks.set(clip, raster);
    return raster;
  };

  const draw = (destination: Float32Array, layers: readonly PaintNode[]): void => {
    for (const layer of layers) {
      if (layer.kind === "group") {
        if (!charge(width * height)) return;
        const group = new Float32Array(packed.length);
        draw(group, layer.layers);
        const clip = layer.clip === undefined ? undefined : maskFor(layer.clip);
        const left = clip?.left ?? area.x0;
        const top = clip === undefined ? area.y0 : -clip.top;
        const w = clip?.width ?? width;
        const h = clip?.height ?? height;
        for (let y = 0; y < h; y += 1) {
          let offset = ((top + y - area.y0) * width + left - area.x0) * 4;
          for (let x = 0; x < w; x += 1, offset += 4) {
            const coverage = clip?.coverage[y * w + x] ?? 1;
            if (coverage > 0) compositeColor(destination, group, offset, layer.mode, layer.mode === hb.PaintCompositeMode.SRC_OVER ? 1 : coverage);
          }
        }
        continue;
      }
      const mask = maskFor(layer.clip);
      if (!charge(mask.width * mask.height)) return;
      for (let y = 0; y < mask.height; y += 1) {
        const sourceY = (mask.top - y - 0.5) / s;
        let offset = ((-mask.top + y - area.y0) * width + mask.left - area.x0) * 4;
        for (let x = 0; x < mask.width; x += 1, offset += 4) {
          const coverage = mask.coverage[y * mask.width + x]!;
          if (coverage > 0) sourceOver(destination, offset, layer.color((mask.left + x + 0.5) / s, sourceY), coverage);
        }
      }
    }
  };
  draw(packed, trace.layers);
  if (workRemaining < 0) return undefined;

  const rgba = new Uint8ClampedArray(packed.length);
  const coverage = new Float64Array(width * height);
  for (let i = 0, pixel = 0; i < rgba.length; i += 4, pixel += 1) {
    const alpha = packed[i + 3]!;
    if (alpha <= 0) continue;
    const unpremultiply = 255 / alpha;
    rgba[i] = packed[i]! * unpremultiply;
    rgba[i + 1] = packed[i + 1]! * unpremultiply;
    rgba[i + 2] = packed[i + 2]! * unpremultiply;
    rgba[i + 3] = alpha * 255;
    coverage[pixel] = rgba[i + 3]! / 255;
  }
  return { width, height, left: area.x0, top: -area.y0, rgba, coverage };
}
