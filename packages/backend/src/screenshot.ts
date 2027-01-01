/**
 * The Phase 1 software-raster screenshot backend (task 3.11; design.md §8.6).
 *
 * A {@link PaintBackend}'s single entry point consumes the {@link DisplayList}
 * and a {@link Surface}, and paints pixels. It receives NO upstream IR handle
 * (no FragmentTree/ComputedStyle), so v0-style cross-stage reverse reads are
 * structurally impossible (Requirement 3.5): `render(list, surface)` is the
 * whole contract.
 */
import type {
  BorderSide,
  Color,
  DecodedImage,
  DisplayList,
  Edges,
  ImageSampling,
  Matrix,
  PaintCmd,
  Px,
  Rect,
} from "@browser-engine/ir";
import {
  applyImageLayerMask, applyLayerFilter, clipPixelCover, filterSpread, nearestTexelIndex,
  planLayerRaster, roundedCover, sampleLinearImage, type ImageLayerMask, type RasterSpace,
} from "@browser-engine/gpu/raster";

import { clampAlpha, type Surface } from "./surface.js";
import { needsSyntheticBold, needsSyntheticItalic, syntheticItalicShift } from "./embolden.js";
import { rotatedGlyphOrigin } from "./glyph-rotation.js";
import { IDENTITY_MATRIX, createGradientSampler, invertMatrix, px, type GradientCommand } from "@browser-engine/ir";
import { borderTriangles, triangleCoverage } from "./border-triangle.js";
import { cropDecoded, minifyImage } from "./image-crop.js";
import { imageTileSampler } from "./image-tile.js";
import { rasterImageLayerMask } from "./image-mask.js";
import { scanStroke } from "./line-stroke.js";
import { builtinFont, faceTableRasterSource, type GlyphRasterSource } from "@browser-engine/font";

/** The default glyph source: the real built-in TrueType font (outline-rasterized). */
const DEFAULT_RASTER_SOURCE: GlyphRasterSource = faceTableRasterSource([builtinFont()]);

/** Every paint-command op the abstract DisplayList can carry. */
type PaintOp = PaintCmd["op"];

/** The ops the {@link ScreenshotBackend} can render by default. */
const DEFAULT_SUPPORTED_OPS: ReadonlySet<PaintOp> = new Set<PaintOp>([
  "rect",
  "border",
  "text",
  "line",
  "image",
  "tile",
  "linear-gradient",
  "radial-gradient",
  "conic-gradient",
  "push-clip",
  "pop-clip",
  "push-layer",
  "pop-layer",
]);

/**
 * Raised when a {@link PaintBackend} receives a {@link PaintCmd} it does not
 * support (design.md §12 "后端缺失命令"; Requirement 13.3). The error EXPLICITLY
 * identifies the offending command's `op` (and, when relevant, the specific
 * unsupported feature), so a developer can either switch backends or implement
 * the command — never a silent wrong render.
 */
export class UnsupportedPaintCommandError extends Error {
  /** The op of the command the backend could not render. */
  readonly op: PaintOp;
  /** Optional detail about the specific unsupported aspect (e.g. a transform). */
  readonly detail?: string;

  constructor(op: PaintOp, detail?: string) {
    super(
      `Paint_Backend received an unsupported PaintCmd: "${op}"` +
        (detail === undefined ? "" : ` — ${detail}`),
    );
    this.name = "UnsupportedPaintCommandError";
    this.op = op;
    if (detail !== undefined) {
      this.detail = detail;
    }
  }
}

/** Options controlling how a {@link ScreenshotBackend} treats commands. */
export interface ScreenshotBackendOptions {
  /**
   * The set of ops this backend is allowed to render. A command whose op is NOT
   * in this set raises {@link UnsupportedPaintCommandError} identifying it
   * (Requirement 13.3). Defaults to {@link DEFAULT_SUPPORTED_OPS} (all ops).
   * Restrict it to model a limited backend (e.g. one that cannot composite).
   */
  readonly supportedOps?: ReadonlySet<PaintOp>;
  readonly strictTransforms?: boolean;
  /**
   * The REAL-FONT glyph raster source (from `@browser-engine/font` — RFC 0002).
   * `text` commands carry REAL shaped `(faceIndex, glyphId)` pairs; the source
   * rasterizes `faces[faceIndex].outlineOf(glyphId)` to anti-aliased coverage.
   * Defaults to the built-in TrueType font table (`faceIndex 0`); inject the
   * pipeline's face table to render with the same fonts shaping used. No
   * code-point resolution happens here — that was the shaper's job.
   */
  readonly rasterSource?: GlyphRasterSource;
}

/**
 * The replaceable paint backend (design.md §8.6). Its single method consumes a
 * frozen {@link DisplayList} and renders into a {@link Surface}. The signature
 * is the entire contract: the backend never receives an upstream IR handle, so
 * reverse reads are impossible by construction (Requirement 3.5).
 */
export interface PaintBackend {
  render(list: DisplayList, surface: Surface): void;
}

type ClipBounds = Parameters<typeof clipPixelCover>[0];

interface RasterSurface extends Surface, RasterSpace {}

function surfaceBounds(surface: Surface): ClipBounds {
  return { x0: 0, y0: 0, x1: surface.width, y1: surface.height };
}

function rasterRect(space: RasterSpace, rect: Rect): Rect {
  return {
    x: px(rect.x * space.scale.x + space.origin.x),
    y: px(rect.y * space.scale.y + space.origin.y),
    width: px(rect.width * space.scale.x),
    height: px(rect.height * space.scale.y),
  };
}

/**
 * A minimal software-raster {@link PaintBackend}. Stateless across `render`
 * calls; all rasterization state lives in locals, so a single instance can
 * render many DisplayLists.
 */
export class ScreenshotBackend implements PaintBackend {
  /** The ops this backend will render; others raise an explicit error (Req 13.3). */
  readonly #supportedOps: ReadonlySet<PaintOp>;
  readonly #strictTransforms: boolean;
  /** The real-font glyph raster source (defaults to the built-in face table). */
  readonly #rasterSource: GlyphRasterSource;

  constructor(options: ScreenshotBackendOptions = {}) {
    this.#supportedOps = options.supportedOps ?? DEFAULT_SUPPORTED_OPS;
    this.#strictTransforms = options.strictTransforms ?? false;
    this.#rasterSource = options.rasterSource ?? DEFAULT_RASTER_SOURCE;
  }

  /**
   * Rasterize `list` into `surface`. The DisplayList is the ONLY rendering input
   * — no upstream IR is consulted (Requirement 3.5). Commands paint in list
   * order (the paint engine already emitted them in paint order).
   *
   * If the list carries a command whose op this backend does not support, it
   * raises {@link UnsupportedPaintCommandError} identifying the command
   * (Requirement 13.3) rather than rendering it wrong or skipping it silently.
   */
  render(list: DisplayList, surface: Surface): void {
    const base: RasterSurface = { ...surface, origin: { x: 0, y: 0 }, scale: { x: 1, y: 1 } };
    const clipStack: ClipBounds[] = [surfaceBounds(base)];
    const frames: LayerFrame[] = [];
    const currentTarget = (): RasterSurface => frames.at(-1)?.surface ?? base;
    const currentClip = (): ClipBounds => clipStack.at(-1)!;
    const closeLayer = (): void => {
      const frame = frames.pop();
      if (frame === undefined) return;
      clipStack.length = frame.clipDepth;
      const { surface: layer, filter, mask } = frame;
      const { scale, origin } = layer;
      const region = surfaceBounds(layer);
      if (filter !== undefined) applyLayerFilter(layer.pixels, layer.width, filter, region, scale.x, scale.y);
      if (mask !== undefined) applyImageLayerMask(layer.pixels, layer.width, region, mask, origin.x, origin.y, scale.x, scale.y);
      compositeLayer(currentTarget(), layer, currentClip(), frame.opacity, frame.transform, frame.blend);
    };

    let skip = 0;
    for (const cmd of list.commands) {
      if (!this.#supportedOps.has(cmd.op)) throw new UnsupportedPaintCommandError(cmd.op);
      const nonIdentity = cmd.op === "push-layer" &&
        !cmd.transform.every((value, i) => Math.abs(value - IDENTITY_MATRIX[i]!) <= 1e-9);
      if (nonIdentity && this.#strictTransforms) {
        throw new UnsupportedPaintCommandError("push-layer", "non-identity layer transform is not supported by this backend");
      }
      if (skip > 0) {
        if (cmd.op === "push-layer") skip += 1;
        if (cmd.op === "pop-layer") skip -= 1;
        continue;
      }
      const target = currentTarget();
      switch (cmd.op) {
        case "push-clip": {
          const rect = rasterRect(target, cmd.rect);
          const next = intersect(currentClip(), rectToBounds(rect));
          const radius = Number(cmd.radius ?? 0);
          const hole = cmd.exclude === undefined ? undefined : rasterRect(target, cmd.exclude);
          clipStack.push({
            ...next,
            ...(hole === undefined ? {} : { ex: hole.x, ey: hole.y, ew: hole.width, eh: hole.height }),
            ...(radius <= 0 ? {} : {
              radius: radius * target.scale.x, radiusY: radius * target.scale.y,
              rx: rect.x, ry: rect.y, rw: rect.width, rh: rect.height,
            }),
          });
          break;
        }
        case "pop-clip":
          if (clipStack.length > (frames.at(-1)?.clipDepth ?? 0) + 1) clipStack.pop();
          break;
        case "push-layer": {
          const opacity = clampAlpha(cmd.opacity);
          const filter = cmd.filter !== undefined && cmd.filter !== "none" ? cmd.filter : undefined;
          const raster = nonIdentity || filter !== undefined
            ? planLayerRaster(target, nonIdentity ? cmd.transform : IDENTITY_MATRIX, base.width, base.height,
              filter === undefined ? 0 : filterSpread(filter, 1))
            : { space: target, transform: null };
          if (opacity === 0 || raster === null) {
            skip = 1;
            break;
          }
          const { space, transform } = raster;
          const layer: RasterSurface = { ...space, pixels: new Uint8ClampedArray(space.width * space.height * 4) };
          frames.push({
            surface: layer, opacity, transform, filter, blend: cmd.blend,
            mask: cmd.mask === undefined ? undefined : rasterImageLayerMask(cmd.mask),
            clipDepth: clipStack.length,
          });
          clipStack.push(surfaceBounds(layer));
          break;
        }
        case "pop-layer":
          closeLayer();
          break;
        default:
          this.execute(cmd, target, currentClip());
      }
    }
    while (frames.length > 0) closeLayer();
  }

  /** Dispatch a non-layer paint command into `target`, clipped to `clip`. */
  private execute(cmd: PaintCmd, target: RasterSurface, clip: ClipBounds): void {
    const { scale } = target;
    switch (cmd.op) {
      case "rect":
        fillRect(target, rasterRect(target, cmd.rect), cmd.fill, clip, 1,
          Number(cmd.radius ?? 0) * scale.x, Number(cmd.radius ?? 0) * scale.y);
        return;
      case "border":
        fillBorder(target, cmd.rect, cmd.edges, clip, 1, Number(cmd.radius ?? 0));
        return;
      case "text":
        renderText(target, cmd, clip, 1, this.#rasterSource);
        return;
      case "line":
        scanStroke(cmd, 1, { left: clip.x0, top: clip.y0, right: clip.x1, bottom: clip.y1 }, (start, y, coverage) => {
          for (let offset = 0; offset < coverage.length; offset += 1) {
            const x = start + offset;
            const alpha = coverage[offset]! * clipPixelCover(clip, x, y);
            if (alpha > 0) blendPixel(target, x, y, cmd.fill, alpha);
          }
        }, target);
        return;
      case "image":
        blitImage(target, rasterRect(target, cmd.rect), cmd.src, clip, 1, Number(cmd.radius ?? 0) * scale.x,
          cmd.srcRect, cmd.sampling, Number(cmd.radius ?? 0) * scale.y);
        return;
      case "tile":
        blitTiled(target, cmd, clip, 1);
        return;
      case "linear-gradient":
      case "radial-gradient":
      case "conic-gradient":
        fillGradient(target, cmd, clip);
        return;
      case "push-clip":
      case "pop-clip":
      case "push-layer":
      case "pop-layer":
        return;
    }
  }
}

interface LayerFrame {
  readonly surface: RasterSurface;
  readonly opacity: number;
  readonly transform: Matrix | null;
  readonly filter: string | undefined;
  readonly mask: ImageLayerMask | undefined;
  readonly blend: string | undefined;
  readonly clipDepth: number;
}

function compositeLayer(
  dest: Surface,
  layer: Surface,
  clip: ClipBounds,
  opacity: number,
  transform: Matrix | null,
  blend?: string,
): void {
  const inverse = transform === null ? IDENTITY_MATRIX : invertMatrix(transform);
  if (inverse === null) return;
  const [a, b, c, d, e, f] = inverse;
  const { width, height, pixels } = layer;
  const direct = a === 1 && b === 0 && c === 0 && d === 1 && Number.isInteger(e) && Number.isInteger(f);
  const region = direct ? intersect(clip, { x0: -e, y0: -f, x1: width - e, y1: height - f }) : clip;
  const blendWithBackdrop = blend !== undefined && blend !== "normal";
  for (let y = region.y0; y < region.y1; y += 1) {
    const py = y + 0.5;
    for (let x = region.x0; x < region.x1; x += 1) {
      const coverage = clipPixelCover(clip, x, y);
      if (coverage <= 0) continue;
      let sample: Color;
      if (direct) {
        const i = ((y + f) * width + x + e) * 4;
        if (pixels[i + 3] === 0) continue;
        sample = { r: pixels[i]!, g: pixels[i + 1]!, b: pixels[i + 2]!, a: pixels[i + 3]! / 255 };
      } else {
        const px = x + 0.5;
        const sx = a * px + c * py + e;
        const sy = b * px + d * py + f;
        if (sx < 0 || sy < 0 || sx >= width || sy >= height) continue;
        sample = sampleLinearImage(pixels, width, height, sx / width, sy / height);
      }
      if (sample.a <= 0) continue;
      let { r, g, b: blue } = sample;
      if (blendWithBackdrop) {
        const i = (y * dest.width + x) * 4;
        const backdrop = dest.pixels[i + 3]! / 255;
        const [br, bg, bb] = blendRgb(blend, r, g, blue, dest.pixels[i]!, dest.pixels[i + 1]!, dest.pixels[i + 2]!);
        r += (br - r) * backdrop;
        g += (bg - g) * backdrop;
        blue += (bb - blue) * backdrop;
      }
      compositeStraight(dest, x, y, r, g, blue, sample.a * opacity * coverage);
    }
  }
}

/** Convert a CSS-pixel {@link Rect} to half-open integer device bounds. */
function rectToBounds(rect: Rect): ClipBounds {
  const x0 = Math.round(rect.x);
  const y0 = Math.round(rect.y);
  const x1 = Math.round(rect.x + rect.width);
  const y1 = Math.round(rect.y + rect.height);
  return { x0, y0, x1, y1 };
}

/** Intersect two half-open bounds (the smaller, overlapping region). */
function intersect(a: ClipBounds, b: ClipBounds): ClipBounds {
  return {
    x0: Math.max(a.x0, b.x0),
    y0: Math.max(a.y0, b.y0),
    x1: Math.min(a.x1, b.x1),
    y1: Math.min(a.y1, b.y1),
  };
}

function fillGradient(surface: RasterSurface, command: GradientCommand, clip: ClipBounds): void {
  const area = rasterRect(surface, command.pattern?.area ?? command.rect);
  const region = intersect(rectToBounds(area), clip);
  const sample = createGradientSampler(command);
  const radius = command.pattern?.radius ?? 0;
  const { origin, scale } = surface;
  for (let y = region.y0; y < region.y1; y += 1) {
    for (let x = region.x0; x < region.x1; x += 1) {
      const coverage = clipPixelCover(clip, x, y) *
        roundedCover(x + 0.5, y + 0.5, area.x, area.y, area.width, area.height, radius * scale.x, radius * scale.y);
      if (coverage > 0) blendPixel(surface, x, y, sample((x + 0.5 - origin.x) / scale.x, (y + 0.5 - origin.y) / scale.y), coverage);
    }
  }
}

function fillRect(
  surface: Surface,
  rect: Rect,
  fill: Color,
  clip: ClipBounds,
  opacity: number,
  radius = 0,
  radiusY = radius,
): void {
  const region = intersect(rectToBounds(rect), clip);
  const clipRounded = (clip.radius ?? 0) > 0 || (clip.ew !== undefined && clip.ew > 0);
  if (!(radius > 0) && !clipRounded) {
    blendRegion(surface, region, fill, opacity);
    return;
  }
  const bx = Number(rect.x);
  const by = Number(rect.y);
  const bw = Number(rect.width);
  const bh = Number(rect.height);
  for (let y = region.y0; y < region.y1; y += 1) {
    for (let x = region.x0; x < region.x1; x += 1) {
      let cover = 1;
      if (clipRounded) {
        cover = clipPixelCover(clip, x, y);
        if (cover <= 0) continue;
      }
      if (radius > 0) {
        cover *= roundedCover(x + 0.5, y + 0.5, bx, by, bw, bh, radius, radiusY);
        if (cover <= 0) continue;
      }
      blendPixel(surface, x, y, fill, opacity * cover);
    }
  }
}

/** Fill the four border edges that are not `none`, within `rect`. */
function fillBorder(
  surface: RasterSurface,
  source: Rect,
  sides: Edges<BorderSide>,
  clip: ClipBounds,
  opacity: number,
  radius = 0,
): void {
  const { scale } = surface;
  const rect = rasterRect(surface, source);
  const edges = scale.x === 1 && scale.y === 1 ? sides : {
    top: { ...sides.top, width: px(sides.top.width * scale.y) },
    right: { ...sides.right, width: px(sides.right.width * scale.x) },
    bottom: { ...sides.bottom, width: px(sides.bottom.width * scale.y) },
    left: { ...sides.left, width: px(sides.left.width * scale.x) },
  };
  const b = rectToBounds(rect);
  const bx = Number(rect.x);
  const by = Number(rect.y);
  const bw = Number(rect.width);
  const bh = Number(rect.height);
  const triangles = radius === 0 ? borderTriangles(bx, by, bx + bw, by + bh, edges) : undefined;
  if (triangles !== undefined) {
    const region = intersect(clip, { x0: Math.floor(bx), y0: Math.floor(by), x1: Math.ceil(bx + bw), y1: Math.ceil(by + bh) });
    for (const triangle of triangles) {
      for (let y = region.y0; y < region.y1; y += 1) {
        for (let x = region.x0; x < region.x1; x += 1) {
          const cover = triangleCoverage(triangle, x, y) * clipPixelCover(clip, x, y);
          if (cover > 0) blendPixel(surface, x, y, triangle.side.color, opacity * cover);
        }
      }
    }
    return;
  }
  const draw = (edge: BorderSide, region: ClipBounds): void => {
    if (edge.style === "none" || edge.width <= 0) return;
    const r = intersect(region, clip);
    if (radius > 0 || (clip.radius ?? 0) > 0 || (clip.ew ?? 0) > 0) {
      // Rounded border ring: outer rounded-rect coverage minus the inner
      // (padding-box) rounded rect, so corners follow border-radius.
      const t = Number(edges.top.width);
      const ri = Number(edges.right.width);
      const bo = Number(edges.bottom.width);
      const le = Number(edges.left.width);
      const innerR = Math.max(0, radius - Math.max(sides.top.width, sides.right.width, sides.bottom.width, sides.left.width));
      for (let y = r.y0; y < r.y1; y += 1) {
        for (let x = r.x0; x < r.x1; x += 1) {
          let cover = clipPixelCover(clip, x, y) * roundedCover(x + 0.5, y + 0.5, bx, by, bw, bh, radius * scale.x, radius * scale.y);
          if (innerR > 0) {
            cover *= 1 - roundedCover(x + 0.5, y + 0.5, bx + le, by + t, bw - le - ri, bh - t - bo,
              innerR * scale.x, innerR * scale.y);
          }
          if (cover <= 0) continue;
          blendPixel(surface, x, y, edge.color, opacity * cover);
        }
      }
      return;
    }
    blendRegion(surface, r, edge.color, opacity);
  };
  const top = Math.round(edges.top.width);
  const right = Math.round(edges.right.width);
  const bottom = Math.round(edges.bottom.width);
  const left = Math.round(edges.left.width);
  draw(edges.top, { x0: b.x0, y0: b.y0, x1: b.x1, y1: b.y0 + top });
  draw(edges.bottom, { x0: b.x0, y0: b.y1 - bottom, x1: b.x1, y1: b.y1 });
  draw(edges.left, { x0: b.x0, y0: b.y0, x1: b.x0 + left, y1: b.y1 });
  draw(edges.right, { x0: b.x1 - right, y0: b.y0, x1: b.x1, y1: b.y1 });
}

/**
 * Rasterize a `text` paint command with ANTI-ALIASING: each glyph's built-in
 * bitmap is mapped into its cell `[at + offset, advance × fontSize]`, and every
 * device pixel is blended in `fill` weighted by the FRACTIONAL COVERAGE of the
 * inked design cells it overlaps (a box-filter / area-coverage AA — the standard
 * rasterizer mechanism, not per-glyph tuning). Clipped + opacity-scaled. An
 * uncovered glyph id is skipped (a missing glyph), never a fabricated block.
 *
 * This replaces the earlier nearest-cell block fill: glyph GEOMETRY is unchanged
 * (the cell is still `[offset, advance]×fontSize`, so layout/paint contracts and
 * every geometry test are untouched), only edge pixels gain partial coverage —
 * the fidelity a real glyph rasterizer (FreeType) provides, behind this same
 * DisplayList boundary.
 */
/**
 * Rasterize a `text` command using REAL FONT outlines via the
 * {@link GlyphRasterSource}. Each IR glyph carries its REAL `(faceIndex,
 * glyphId)` pair — produced by the shaper (RFC 0002); the source rasterizes
 * the face's own outline to anti-aliased coverage at `fontSize` and blits it
 * at the pen position with baseline placement (`em-box top + ascent −
 * glyph-top`). Clipped + opacity-scaled. A gid the face lacks (outline 0 /
 * empty) or a blank glyph (space) paints nothing — the face's own `.notdef`
 * outline still paints when the shaper emitted it.
 */
function renderText(
  surface: RasterSurface,
  cmd: Extract<PaintCmd, { readonly op: "text" }>,
  clip: ClipBounds,
  opacity: number,
  source: GlyphRasterSource,
): void {
  const { scale, origin: offset } = surface;
  const resolution = Math.max(scale.x, scale.y);
  const sx = scale.x / resolution;
  const sy = scale.y / resolution;
  const fontSize = cmd.fontSize * resolution;
  if (fontSize <= 0) return;
  const ascentPx = (cmd.ascentEm ?? source.ascentEm) * fontSize;
  const weight = cmd.fontWeight !== undefined ? Number(cmd.fontWeight) : 400;
  // Synthetic bold (RFC 0006): only when `font-synthesis` allows it AND the
  // selected face genuinely lacks the requested weight.
  for (const glyph of cmd.glyphs) {
    const r = source.raster(glyph.faceIndex, glyph.glyphId, fontSize, { variations: glyph.variations, foreground: cmd.fill, palette: cmd.fontPalette });
    if (r.width === 0 || r.height === 0) continue;
    const italic = r.rgba === undefined && needsSyntheticItalic(
      cmd.fontStyle,
      cmd.synthesizeStyle !== false,
      source.faceItalic?.(glyph.faceIndex, glyph.variations) === true,
    );
    const boldOffset = r.rgba === undefined && needsSyntheticBold(weight, source.faceWeight?.(glyph.faceIndex, glyph.variations), cmd.synthesizeBold !== false) ? 1 : 0;
    const stamps = boldOffset > 0 ? [0, boldOffset] : [0];
    const cellX = (cmd.at.x + glyph.offset.x) * resolution + offset.x / sx;
    const cellY = (cmd.at.y + glyph.offset.y) * resolution + offset.y / sy;
    const rotation = glyph.rotation;
    const origin = rotation === undefined ? undefined
      : rotatedGlyphOrigin(cellX, cellY, fontSize, ascentPx, glyph.advance * resolution, rotation);
    for (const dx of stamps) {
      const gridLeft = Math.round((origin?.x ?? cellX) + (origin === undefined ? r.left + dx : 0));
      const gridTop = Math.round(origin?.y ?? cellY + ascentPx - r.top);
      for (let ry = 0; ry < r.height; ry += 1) {
        const rowY = gridTop + ry;
        if (origin === undefined && (Math.round((rowY + 1) * sy) <= clip.y0 || Math.round(rowY * sy) >= clip.y1)) continue;
        const rowBase = ry * r.width;
        const skew = italic ? syntheticItalicShift(ry) : 0;
        for (let rx = 0; rx < r.width; rx += 1) {
          const glyphX = rotation === 90 ? gridLeft + r.top - ry - 1
            : rotation === -90 ? gridLeft + ry - r.top : gridLeft + rx + skew;
          const glyphY = rotation === 90 ? gridTop + r.left + dx + rx + skew
            : rotation === -90 ? gridTop - r.left - dx - rx - skew - 1 : rowY;
          const cov = r.coverage[rowBase + rx] ?? 0;
          if (cov <= 0) continue;
          const bounds = intersect(clip, {
            x0: Math.round(glyphX * sx), y0: Math.round(glyphY * sy),
            x1: Math.round((glyphX + 1) * sx), y1: Math.round((glyphY + 1) * sy),
          });
          for (let y = bounds.y0; y < bounds.y1; y += 1) {
            for (let x = bounds.x0; x < bounds.x1; x += 1) {
              const coverage = cov * opacity * clipPixelCover(clip, x, y);
              if (coverage <= 0) continue;
              if (r.rgba === undefined) blendPixel(surface, x, y, cmd.fill, coverage);
              else {
                const index = (rowBase + rx) * 4;
                compositeStraight(surface, x, y, r.rgba[index]!, r.rgba[index + 1]!, r.rgba[index + 2]!, clampAlpha(cmd.fill.a) * coverage);
              }
            }
          }
        }
      }
    }
  }
}

function blitImage(
  surface: Surface,
  rect: Rect,
  src: DecodedImage,
  clip: ClipBounds,
  opacity: number,
  radius = 0,
  srcRect?: Rect,
  sampling?: ImageSampling,
  radiusY = radius,
): void {
  const bounds = rectToBounds(rect);
  const dst = intersect(bounds, clip);
  const destW = bounds.x1 - bounds.x0;
  const destH = bounds.y1 - bounds.y0;
  if (destW <= 0 || destH <= 0 || src.width <= 0 || src.height <= 0) return;
  const originX = bounds.x0;
  const originY = bounds.y0;
  const cropX = srcRect !== undefined ? Number(srcRect.x) : 0;
  const cropY = srcRect !== undefined ? Number(srcRect.y) : 0;
  const cropW = srcRect !== undefined ? Number(srcRect.width) : src.width;
  const cropH = srcRect !== undefined ? Number(srcRect.height) : src.height;
  const clipRounded = (clip.radius ?? 0) > 0 || (clip.ew ?? 0) > 0;
  const bx = Number(rect.x);
  const by = Number(rect.y);
  const bw = Number(rect.width);
  const bh = Number(rect.height);
  const linearSrc = sampling === "linear" ? minifyImage(cropDecoded(src, srcRect), bw, bh) : undefined;
  const explicitNearest = sampling === "nearest";
  for (let y = dst.y0; y < dst.y1; y += 1) {
    const v = (y + 0.5 - by) / bh;
    const sampleY = explicitNearest ? v : (y - originY) / destH;
    const sy = nearestTexelIndex(cropY + sampleY * cropH, src.height, explicitNearest);
    for (let x = dst.x0; x < dst.x1; x += 1) {
      let cover = 1;
      if (clipRounded) {
        cover = clipPixelCover(clip, x, y);
        if (cover <= 0) continue;
      }
      if (radius > 0) {
        cover *= roundedCover(x + 0.5, y + 0.5, bx, by, bw, bh, radius, radiusY);
        if (cover <= 0) continue;
      }
      const u = (x + 0.5 - bx) / bw;
      if (linearSrc !== undefined) {
        const color = sampleLinearImage(linearSrc.pixels, linearSrc.width, linearSrc.height,
          u, v);
        blendPixel(surface, x, y, color, opacity * cover);
        continue;
      }
      const sampleX = explicitNearest ? u : (x - originX) / destW;
      const sx = nearestTexelIndex(cropX + sampleX * cropW, src.width, explicitNearest);
      const si = (sy * src.width + sx) * 4;
      const color: Color = {
        r: src.pixels[si] as number,
        g: src.pixels[si + 1] as number,
        b: src.pixels[si + 2] as number,
        a: (src.pixels[si + 3] as number) / 255,
      };
      blendPixel(surface, x, y, color, opacity * cover);
    }
  }
}

/**
 * Blit a `tile` command (RFC 0008): the source is drawn at `tile` size,
 * repeating per axis across the `area` clip from `origin` stepping by `step`.
 * `repeatX`/`repeatY` off means a single tile on that axis — the area clip
 * still applies.
 */
function blitTiled(
  surface: RasterSurface,
  cmd: Extract<PaintCmd, { readonly op: "tile" }>,
  clip: ClipBounds,
  opacity: number,
): void {
  const rect = rasterRect(surface, cmd.area);
  const area = rectToBounds(rect);
  let eff = { ...clip, ...intersect(area, clip) };
  if (eff.x1 <= eff.x0 || eff.y1 <= eff.y0) return;
  // `radius` rounds the AREA (the element's border box), not each tile — the
  // rounded clip names the area bounds explicitly so partial outer clips keep
  // corner geometry correct.
  const radius = cmd.radius !== undefined ? Number(cmd.radius) : 0;
  const { scale, origin } = surface;
  if (radius > 0) {
    eff = {
      ...eff,
      radius: radius * scale.x,
      radiusY: radius * scale.y,
      rx: rect.x,
      ry: rect.y,
      rw: rect.width,
      rh: rect.height,
    };
  }
  if (scale.x !== 1 || scale.y !== 1) {
    const sample = imageTileSampler(cmd, scale.x, scale.y);
    for (let y = eff.y0; y < eff.y1; y += 1) {
      for (let x = eff.x0; x < eff.x1; x += 1) {
        const coverage = clipPixelCover(eff, x, y);
        if (coverage > 0) blendPixel(surface, x, y, sample((x + 0.5 - origin.x) / scale.x, (y + 0.5 - origin.y) / scale.y), opacity * coverage);
      }
    }
    return;
  }
  const tw = Number(cmd.tile.width);
  const th = Number(cmd.tile.height);
  const stepX = Math.max(1, Number(cmd.step.x));
  const stepY = Math.max(1, Number(cmd.step.y));
  if (tw <= 0 || th <= 0 || cmd.src.width <= 0 || cmd.src.height <= 0) return;
  const reduced = cmd.sampling === "linear" ? minifyImage(cmd.src, tw, th) : cmd.src;
  const ox = Number(cmd.origin.x) + origin.x;
  const oy = Number(cmd.origin.y) + origin.y;
  // First tile index covering the clip: floor((clipStart - origin)/step) may be
  // negative (tiles extend left/up of the origin too).
  const ix0 = cmd.repeatX ? Math.floor((eff.x0 - ox) / stepX) : 0;
  const ix1 = cmd.repeatX ? Math.floor((eff.x1 - 1 - ox) / stepX) : 0;
  const iy0 = cmd.repeatY ? Math.floor((eff.y0 - oy) / stepY) : 0;
  const iy1 = cmd.repeatY ? Math.floor((eff.y1 - 1 - oy) / stepY) : 0;
  for (let iy = iy0; iy <= iy1; iy += 1) {
    for (let ix = ix0; ix <= ix1; ix += 1) {
      const rect: Rect = {
        x: (ox + ix * stepX) as Px,
        y: (oy + iy * stepY) as Px,
        width: cmd.tile.width,
        height: cmd.tile.height,
      };
      blitImage(surface, rect, reduced, eff, opacity, 0, undefined, cmd.sampling);
    }
  }
}

/** Alpha-blend a solid colour across every pixel of a half-open `region`. */
function blendRegion(surface: Surface, region: ClipBounds, color: Color, opacity: number): void {
  const x0 = Math.max(0, region.x0);
  const y0 = Math.max(0, region.y0);
  const x1 = Math.min(surface.width, region.x1);
  const y1 = Math.min(surface.height, region.y1);
  for (let y = y0; y < y1; y += 1) {
    for (let x = x0; x < x1; x += 1) {
      blendPixel(surface, x, y, color, opacity);
    }
  }
}

/** Source-over blend of one straight-alpha `color` onto pixel `(x, y)`. */
/** Separable blend of two 0–255 channels. Unknown modes stay source-over. */
function blendRgb(
  mode: string,
  sr: number,
  sg: number,
  sb: number,
  dr: number,
  dg: number,
  db: number,
): [number, number, number] {
  const s = [sr / 255, sg / 255, sb / 255];
  const d = [dr / 255, dg / 255, db / 255];
  const channel = (index: number): number => {
    const sv = s[index]!;
    const dv = d[index]!;
    switch (mode) {
      case "multiply":
        return sv * dv;
      case "screen":
        return 1 - (1 - sv) * (1 - dv);
      case "overlay":
        return dv < 0.5 ? 2 * sv * dv : 1 - 2 * (1 - sv) * (1 - dv);
      case "darken":
        return Math.min(sv, dv);
      case "lighten":
        return Math.max(sv, dv);
      case "difference":
        return Math.abs(sv - dv);
      default:
        return sv;
    }
  };
  return [
    Math.round(Math.min(1, Math.max(0, channel(0))) * 255),
    Math.round(Math.min(1, Math.max(0, channel(1))) * 255),
    Math.round(Math.min(1, Math.max(0, channel(2))) * 255),
  ];
}

function blendPixel(surface: Surface, x: number, y: number, color: Color, opacity: number): void {
  if (x < 0 || y < 0 || x >= surface.width || y >= surface.height) return;
  const sa = clampAlpha(color.a) * clampAlpha(opacity);
  if (sa <= 0) return;
  compositeStraight(surface, x, y, color.r, color.g, color.b, sa);
}

/**
 * Alpha-correct source-over of a straight-alpha source `(r,g,b,sa)` onto pixel
 * `(x,y)`. Tracks the destination alpha so OFFSCREEN layer buffers (which start
 * transparent) accumulate coverage correctly; on the opaque base surface
 * (`dstA = 1`) it reduces to the classic `src·a + dst·(1−a)` with alpha staying
 * 255 — so the base render path is unchanged.
 */
function compositeStraight(
  surface: Surface,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  sa: number,
): void {
  const i = (y * surface.width + x) * 4;
  const px = surface.pixels;
  const dstA = (px[i + 3] as number) / 255;
  const outA = sa + dstA * (1 - sa);
  if (outA <= 0) {
    px[i] = 0;
    px[i + 1] = 0;
    px[i + 2] = 0;
    px[i + 3] = 0;
    return;
  }
  const k = dstA * (1 - sa);
  px[i] = (r * sa + (px[i] as number) * k) / outA;
  px[i + 1] = (g * sa + (px[i + 1] as number) * k) / outA;
  px[i + 2] = (b * sa + (px[i + 2] as number) * k) / outA;
  px[i + 3] = outA * 255;
}
