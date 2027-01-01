/**
 * skia.ts — the production raster backend (RFC 0001): real Skia behind the
 * {@link PaintBackend} seam, via `canvaskit-wasm` (the official Skia WASM
 * build). This is the Requirement 8.1 reuse boundary made real: the engine's
 * own pixel loops stop being the production rasterizer and become the
 * differential oracle.
 *
 * ## Contract
 *
 * {@link SkiaBackend.render} consumes ONLY the {@link DisplayList} + a
 * {@link Surface} — identical to {@link ScreenshotBackend}; no upstream IR
 * handle exists here (`local/no-cross-stage-import` keeps it physical).
 *
 * WASM objects (`Paint`/`Font`/`Image`/`ImageFilter`/offscreen `Surface`s) are
 * `.delete()`d after use.
 */
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import { dirname } from "node:path";
import { runInNewContext } from "node:vm";

import type {
  Canvas,
  CanvasKit,
  CanvasKitInitOptions,
  ColorFilter,
  Font,
  Image as SkImage,
  ImageFilter,
  Paint,
  Typeface,
} from "canvaskit-wasm";

import type { BorderSide, Color, DecodedImage, DisplayList, Edges, Glyph, ImageMaskCommand, Matrix, PaintCmd, Rect } from "@browser-engine/ir";
import { createGradientSampler, invertMatrix, projectRect, px, type GradientCommand } from "@browser-engine/ir";
import { builtinFont, faceTableRasterSource, hbFontInstance, variationItalic, variationWeight } from "@browser-engine/font";
import type { FontFace, GlyphRasterSource } from "@browser-engine/font";

import type { PaintBackend } from "./screenshot.js";
import { needsSyntheticBold, needsSyntheticItalic } from "./embolden.js";
import { rotateGlyphRaster, rotatedGlyphOrigin } from "./glyph-rotation.js";
import { borderTriangles } from "./border-triangle.js";
import { cropDecoded, minifyImage } from "./image-crop.js";
import { imageTileSampler } from "./image-tile.js";
import { clampAlpha, type Surface } from "./surface.js";

/** Locate the packaged `canvaskit.wasm` binary for Emscripten's loader. */
const require_ = createRequire(import.meta.url);
let initPromise: Promise<CanvasKit> | undefined;
let resolvedCk: CanvasKit | undefined;
let onDemand = false;

export function deferCanvasKitInitialization(): boolean {
  if (initPromise === undefined) onDemand = true;
  return onDemand;
}

export function canvasKitDeferred(): boolean {
  return onDemand && resolvedCk === undefined;
}

function initializeForDrawing(): CanvasKit {
  const entry = require_.resolve("canvaskit-wasm");
  const wasm = require_.resolve("canvaskit-wasm/bin/canvaskit.wasm");
  const result: { kit?: CanvasKit; failure?: unknown } = {};
  const scope = {
    __dirname: dirname(entry), __filename: entry,
    process: { versions: { node: process.versions.node }, argv: [] },
    require(name: string) {
      if (name === "fs") return { readFileSync: () => readFileSync(wasm) };
      if (name === "path") return require_("node:path");
      throw new Error("Unexpected CanvasKit dependency " + name);
    },
    result, console, performance, URL, TextEncoder, TextDecoder, setTimeout, clearTimeout,
    ArrayBuffer, DataView, Float32Array, Float64Array, Int8Array, Int16Array, Int32Array,
    Uint8Array, Uint8ClampedArray, Uint16Array, Uint32Array,
  };
  runInNewContext(`
    WebAssembly.instantiate = (bytes, imports) => {
      const module = new WebAssembly.Module(bytes);
      return { module, instance: new WebAssembly.Instance(module, imports) };
    };
    ${readFileSync(entry, "utf8")}
    CanvasKitInit().then(kit => result.kit = kit, error => result.failure = error);
  `, scope, { filename: entry, microtaskMode: "afterEvaluate" });
  if (!result.kit) throw result.failure ?? new Error("CanvasKit initialization did not finish");
  return result.kit;
}

export function canvasKitForDrawing(): CanvasKit | undefined {
  if (onDemand && !initPromise) {
    resolvedCk = initializeForDrawing();
    initPromise = Promise.resolve(resolvedCk);
  }
  return resolvedCk;
}

/**
 * Load + instantiate the CanvasKit WASM module once per process. Shared by the
 * paint backend and the image-codec surface (`codecs.ts`).
 */
export function loadCanvasKit(): Promise<CanvasKit> {
  if (onDemand && !initPromise) {
    try { canvasKitForDrawing(); }
    catch { onDemand = false; }
  }
  if (initPromise === undefined) {
    const WASM_PATH = require_.resolve("canvaskit-wasm/bin/canvaskit.wasm");
    const CanvasKitInit = require_("canvaskit-wasm") as (options?: CanvasKitInitOptions) => Promise<CanvasKit>;
    initPromise = CanvasKitInit({
      locateFile: (file: string) => (file === "canvaskit.wasm" ? WASM_PATH : file),
    }).then((ck) => {
      resolvedCk = ck;
      return ck;
    });
  }
  return initPromise;
}

/**
 * The resolved CanvasKit instance, or `undefined` until {@link loadCanvasKit}
 * has settled — lets synchronous callers (the image decode fast path) use
 * Skia exactly when it is already warm.
 */
export function canvasKitIfReady(): CanvasKit | undefined {
  return resolvedCk;
}

/** Options for {@link createSkiaBackend}. */
export interface SkiaBackendOptions {
  /**
   * The pipeline's master FACE TABLE — the same ordered `FontFace` list the
   * shaper resolved `faceIndex` against (regular + bold faces, deduped). Each
   * face's {@link FontFace.data} bytes become a Skia typeface, and a `text`
   * command's `(faceIndex, glyphId)` pair draws through that face — glyph and
   * font selection already happened upstream in the shaper. Faces without
   * `data` (programmatically constructed) cannot be scaled by Skia — their
   * glyphs are skipped loudly (the face cannot produce pixels here).
   */
  readonly faces?: readonly FontFace[];
  /**
   * Baseline ascent in ems — defaults to the primary face's own ascent; pass
   * the pipeline raster source's `ascentEm` to guarantee identical baselines
   * across backends.
   */
  readonly ascentEm?: number;
}

interface ClipEntry {
  readonly kind: "clip";
  readonly saveCount: number;
}

interface LayerEntry {
  readonly kind: "layer";
  readonly saveCount: number;
  readonly maskedFilter: boolean;
  readonly mask?: ImageMaskCommand;
}

type StackEntry = ClipEntry | LayerEntry;

function inverseCanvasMatrix(canvas: Canvas): Matrix | null {
  const [a, c, e, b, d, f] = canvas.getTotalMatrix();
  return invertMatrix([a!, b!, c!, d!, e!, f!]);
}

function localClipBounds(canvas: Canvas): Rect | null {
  const inverse = inverseCanvasMatrix(canvas);
  const [left, top, right, bottom] = canvas.getDeviceClipBounds();
  if (inverse === null || right! <= left! || bottom! <= top!) return null;
  return projectRect({ x: px(left!), y: px(top!), width: px(right! - left!), height: px(bottom! - top!) }, 0, 0, inverse);
}

/** Our `[a,b,c,d,e,f]` affine → Skia's row-major 3×3 `Matrix`. */
function toSkiaMatrix(m: Matrix): number[] {
  return [m[0], m[2], m[4], m[1], m[3], m[5], 0, 0, 1];
}

function blendMode(ck: CanvasKit, mode: string | undefined): Parameters<Paint["setBlendMode"]>[0] | undefined {
  switch (mode) {
    case "multiply": return ck.BlendMode.Multiply;
    case "screen": return ck.BlendMode.Screen;
    case "overlay": return ck.BlendMode.Overlay;
    case "darken": return ck.BlendMode.Darken;
    case "lighten": return ck.BlendMode.Lighten;
    case "difference": return ck.BlendMode.Difference;
    default: return undefined;
  }
}

function toColor4f(ck: CanvasKit, c: Color): Float32Array {
  return ck.Color4f(c.r / 255, c.g / 255, c.b / 255, clampAlpha(c.a));
}

function toRect(r: Rect): number[] {
  return [Number(r.x), Number(r.y), Number(r.x) + Number(r.width), Number(r.y) + Number(r.height)];
}

function toRRect(ck: CanvasKit, r: Rect, radius: number): Float32Array {
  return ck.RRectXY(toRect(r), radius, radius);
}

/**
 * The Skia paint backend. Created by {@link createSkiaBackend} (async init);
 * `render` itself is synchronous per the {@link PaintBackend} contract.
 */
export class SkiaBackend implements PaintBackend {
  readonly #ck: CanvasKit;
  /** The master face table — `text` `faceIndex` indexes into this list. */
  readonly #faces: readonly FontFace[];
  /** Baseline ascent in ems (mirrors the raster source's `ascentEm`). */
  readonly #ascentEm: number;
  readonly #glyphSource: GlyphRasterSource | undefined;
  /** Lazily-built Skia typeface per face (`null` = undecodable for Skia). */
  readonly #typefaces = new Map<FontFace, Typeface | null>();

  constructor(
    ck: CanvasKit,
    faces: readonly FontFace[],
    ascentEm: number,
  ) {
    this.#ck = ck;
    this.#faces = faces;
    this.#ascentEm = ascentEm;
    this.#glyphSource = faces.length === 0 ? undefined : faceTableRasterSource(faces);
  }

  /** Skia typeface for `face`, built once from its raw bytes (or `null`). */
  #typefaceOf(face: FontFace): Typeface | null {
    const cached = this.#typefaces.get(face);
    if (cached !== undefined) return cached;
    const bytes = face.data;
    const typeface =
      bytes === undefined
        ? null
        : this.#ck.Typeface.MakeFreeTypeFaceFromData(new Uint8Array(bytes).buffer);
    this.#typefaces.set(face, typeface);
    return typeface;
  }

  /**
   * Rasterize `list` into `surface` via Skia. The DisplayList is the ONLY
   * rendering input (Requirement 3.5); commands draw in list order.
   */
  render(list: DisplayList, surface: Surface): void {
    const ck = this.#ck;
    const w = surface.width;
    const h = surface.height;
    const target = ck.MakeSurface(w, h);
    if (target === null) {
      throw new Error(`SkiaBackend: MakeSurface(${w}x${h}) returned null`);
    }
    try {
      const base = target.getCanvas();
      // Seed the raster target with the surface's existing contents (the opaque
      // background createSurface wrote, or any prior painted state).
      const pixels = new Uint8Array(surface.pixels.buffer, surface.pixels.byteOffset, surface.pixels.byteLength);
      const seeded = base.writePixels(
        pixels,
        w,
        h,
        0,
        0,
        ck.AlphaType.Unpremul,
        ck.ColorType.RGBA_8888,
        ck.ColorSpace.SRGB,
      );
      if (!seeded) {
        const seed = ck.MakeImage(
          { width: w, height: h, colorType: ck.ColorType.RGBA_8888, alphaType: ck.AlphaType.Unpremul, colorSpace: ck.ColorSpace.SRGB },
          pixels,
          w * 4,
        );
        if (seed === null) {
          throw new Error("SkiaBackend: failed to seed the raster surface from the input Surface");
        }
        base.drawImage(seed, 0, 0, null);
        seed.delete();
      }

      const stack: StackEntry[] = [];
      const closeEntry = (entry: StackEntry): void => {
        try {
          if (entry.kind === "layer" && entry.mask !== undefined) {
            if (entry.maskedFilter) base.restore();
            const mask = entry.mask;
            const area = mask.unclipped ? localClipBounds(base) : mask.area;
            if (area !== null) {
              const paint = new ck.Paint();
              try {
                paint.setBlendMode(ck.BlendMode.DstIn);
                base.saveLayer(paint);
                this.#drawTile(base, { ...mask, area });
              } finally {
                paint.delete();
              }
            }
          }
        } finally {
          base.restoreToCount(entry.saveCount);
        }
      };

      for (const cmd of list.commands) {
        switch (cmd.op) {
          case "push-clip": {
            stack.push({ kind: "clip", saveCount: base.save() });
            const radius = cmd.radius !== undefined ? Number(cmd.radius) : 0;
            if (radius > 0) {
              base.clipRRect(toRRect(ck, cmd.rect, radius), ck.ClipOp.Intersect, true);
            } else {
              base.clipRect(toRect(cmd.rect), ck.ClipOp.Intersect, true);
            }
            if (cmd.exclude !== undefined) {
              base.clipRect(toRect(cmd.exclude), ck.ClipOp.Difference, true);
            }
            break;
          }
          case "pop-clip": {
            const entry = stack.at(-1);
            if (entry?.kind === "clip") {
              stack.pop();
              closeEntry(entry);
            }
            break;
          }
          case "push-layer": {
            const saveCount = base.save();
            const opacity = clampAlpha(cmd.opacity);
            if (opacity === 0 || invertMatrix(cmd.transform) === null) {
              base.clipRect([0, 0, 0, 0], ck.ClipOp.Intersect, false);
              stack.push({ kind: "layer", saveCount, maskedFilter: false });
              break;
            }
            base.concat(toSkiaMatrix(cmd.transform));
            const paint = new ck.Paint();
            const filter = cmd.filter === undefined || cmd.filter === "none" ? null : this.#imageFilter(cmd.filter);
            const maskedFilter = filter !== null && cmd.mask !== undefined;
            try {
              paint.setAlphaf(opacity);
              const blend = blendMode(ck, cmd.blend);
              if (blend !== undefined) paint.setBlendMode(blend);
              if (filter !== null && !maskedFilter) paint.setImageFilter(filter);
              base.saveLayer(paint);
              if (maskedFilter) {
                paint.setAlphaf(1);
                paint.setBlendMode(ck.BlendMode.SrcOver);
                paint.setImageFilter(filter);
                base.saveLayer(paint);
              }
            } finally {
              paint.delete();
              filter?.delete();
            }
            stack.push({ kind: "layer", saveCount, maskedFilter, ...(cmd.mask === undefined ? {} : { mask: cmd.mask }) });
            break;
          }
          case "pop-layer": {
            if (!stack.some(entry => entry.kind === "layer")) break;
            while (stack.at(-1)?.kind === "clip") closeEntry(stack.pop()!);
            const entry = stack.pop();
            if (entry !== undefined) closeEntry(entry);
            break;
          }
          default:
            this.#draw(base, cmd);
        }
      }
      while (stack.length > 0) closeEntry(stack.pop()!);

      const out = base.readPixels(0, 0, {
        width: w,
        height: h,
        colorType: ck.ColorType.RGBA_8888,
        alphaType: ck.AlphaType.Unpremul,
        colorSpace: ck.ColorSpace.SRGB,
      });
      if (out === null || !(out instanceof Uint8Array)) {
        throw new Error("SkiaBackend: readPixels returned no RGBA data");
      }
      surface.pixels.set(out.subarray(0, surface.pixels.length));
    } finally {
      target.delete();
    }
  }

  /** Dispatch a non-stack paint command onto `cv`. */
  #draw(cv: Canvas, cmd: PaintCmd): void {
    switch (cmd.op) {
      case "rect":
        this.#fillRect(cv, cmd.rect, cmd.fill, cmd.radius !== undefined ? Number(cmd.radius) : 0);
        return;
      case "border":
        this.#fillBorder(cv, cmd.rect, cmd.edges, cmd.radius !== undefined ? Number(cmd.radius) : 0);
        return;
      case "text":
        this.#drawText(cv, cmd);
        return;
      case "line":
        this.#strokeLine(cv, cmd);
        return;
      case "image":
        this.#drawImage(cv, cmd);
        return;
      case "tile":
        this.#drawTile(cv, cmd);
        return;
      case "linear-gradient":
      case "radial-gradient":
      case "conic-gradient":
        this.#drawGradient(cv, cmd);
        return;
      case "push-clip":
      case "pop-clip":
      case "push-layer":
      case "pop-layer":
        return;
    }
  }

  #drawGradient(cv: Canvas, cmd: GradientCommand): void {
    const area = cmd.pattern?.area ?? cmd.rect;
    const radius = cmd.pattern?.radius ?? 0;
    this.#drawSampled(cv, area, radius, createGradientSampler(cmd));
  }

  #drawSampled(cv: Canvas, area: Rect, radius: number, sample: (x: number, y: number) => Color): void {
    const ck = this.#ck;
    const inverse = inverseCanvasMatrix(cv);
    if (inverse === null) return;
    const [a, b, c, d, e, f] = inverse;
    cv.save();
    try {
      if (radius > 0) cv.clipRRect(toRRect(ck, area, radius), ck.ClipOp.Intersect, true);
      else cv.clipRect(toRect(area), ck.ClipOp.Intersect, true);
      const [left = 0, top = 0, right = 0, bottom = 0] = cv.getDeviceClipBounds();
      const width = right - left;
      const height = bottom - top;
      if (width <= 0 || height <= 0) return;
      const pixels = new Uint8ClampedArray(width * height * 4);
      let offset = 0;
      for (let y = top; y < bottom; y += 1) {
        const rowX = c * (y + 0.5) + e;
        const rowY = d * (y + 0.5) + f;
        for (let x = left; x < right; x += 1) {
          const color = sample(a * (x + 0.5) + rowX, b * (x + 0.5) + rowY);
          pixels[offset++] = color.r;
          pixels[offset++] = color.g;
          pixels[offset++] = color.b;
          pixels[offset++] = color.a * 255;
        }
      }
      cv.concat(toSkiaMatrix(inverse));
      this.#drawImage(cv, {
        op: "image",
        rect: { x: px(left), y: px(top), width: px(width), height: px(height) },
        src: { width, height, pixels }, sampling: "nearest",
      });
    } finally {
      cv.restore();
    }
  }

  #fillRect(cv: Canvas, rect: Rect, fill: Color, radius: number): void {
    if (fill.a <= 0) return;
    const paint = new this.#ck.Paint();
    try {
      paint.setColor(toColor4f(this.#ck, fill));
      paint.setAntiAlias(true);
      if (radius > 0) {
        cv.drawRRect(toRRect(this.#ck, rect, radius), paint);
      } else {
        cv.drawRect(toRect(rect), paint);
      }
    } finally {
      paint.delete();
    }
  }

  /** Four solid edge fills — the oracle's border semantics. */
  #fillBorder(cv: Canvas, rect: Rect, edges: Edges<BorderSide>, radius = 0): void {
    const x0 = Number(rect.x);
    const y0 = Number(rect.y);
    const x1 = x0 + Number(rect.width);
    const y1 = y0 + Number(rect.height);
    const triangles = radius === 0 ? borderTriangles(x0, y0, x1, y1, edges) : undefined;
    if (triangles !== undefined) {
      for (const { ax, ay, bx, by, cx, cy, side } of triangles) {
        const paint = new this.#ck.Paint();
        const builder = new this.#ck.PathBuilder();
        builder.moveTo(ax, ay).lineTo(bx, by).lineTo(cx, cy).close();
        const path = builder.detach();
        try {
          paint.setColor(toColor4f(this.#ck, side.color));
          paint.setAntiAlias(true);
          cv.drawPath(path, paint);
        } finally {
          path.delete();
          builder.delete();
          paint.delete();
        }
      }
      return;
    }
    let clipped = false;
    if (radius > 0) {
      // Rounded border ring: clip to the outer rrect minus the inner one.
      const t = Number(edges.top.width);
      const r = Number(edges.right.width);
      const b = Number(edges.bottom.width);
      const l = Number(edges.left.width);
      cv.save();
      clipped = true;
      cv.clipRRect(toRRect(this.#ck, rect, radius), this.#ck.ClipOp.Intersect, true);
      const innerR = Math.max(0, radius - Math.max(t, r, b, l));
      if (innerR > 0) {
        const inner: Rect = {
          x: px(x0 + l),
          y: px(y0 + t),
          width: px(Math.max(0, x1 - x0 - l - r)),
          height: px(Math.max(0, y1 - y0 - t - b)),
        };
        cv.clipRRect(toRRect(this.#ck, inner, innerR), this.#ck.ClipOp.Difference, true);
      }
    }
    const edge = (
      side: BorderSide,
      ex0: number,
      ey0: number,
      ex1: number,
      ey1: number,
    ): void => {
      const w = Number(side.width);
      if (side.style === "none" || w <= 0 || side.color.a <= 0) return;
      const paint = new this.#ck.Paint();
      try {
        paint.setColor(toColor4f(this.#ck, side.color));
        paint.setAntiAlias(true);
        cv.drawRect([ex0, ey0, ex1, ey1], paint);
      } finally {
        paint.delete();
      }
    };
    const t = Number(edges.top.width);
    const b = Number(edges.bottom.width);
    const l = Number(edges.left.width);
    const r = Number(edges.right.width);
    edge(edges.top, x0, y0, x1, y0 + t);
    edge(edges.bottom, x0, y1 - b, x1, y1);
    edge(edges.left, x0, y0, x0 + l, y1);
    edge(edges.right, x1 - r, y0, x1, y1);
    if (clipped) cv.restore();
  }

  /**
   * Positioned glyphs through `drawGlyphs`: each DisplayList glyph carries its
   * REAL `(faceIndex, glyphId)` pair — the shaper's output (RFC 0002). Glyphs
   * are grouped into per-face runs (one `Font`/`Typeface` each) and drawn at
   * `at` + offset + ascent — `offset` is the pen position HarfBuzz produced,
   * already in CSS-pixel space.
   */
  #drawText(cv: Canvas, cmd: Extract<PaintCmd, { op: "text" }>): void {
    const fontSize = Number(cmd.fontSize);
    if (fontSize <= 0 || cmd.fill.a <= 0 || cmd.glyphs.length === 0) return;
    const ck = this.#ck;
    const paint = new ck.Paint();
    const weight = cmd.fontWeight !== undefined ? Number(cmd.fontWeight) : 400;
    // Synthetic bold (RFC 0006): embolden only when the run ALLOWS synthesis
    // (`font-synthesis` gate) AND the selected face genuinely lacks the
    // requested weight — a real bold face is never double-bolded.
    const synthAllowed = cmd.synthesizeBold !== false;
    try {
      paint.setColor(toColor4f(ck, cmd.fill));
      paint.setAntiAlias(true);
      const atX = Number(cmd.at.x);
      const atY = Number(cmd.at.y);
      const ascentPx = (cmd.ascentEm ?? this.#ascentEm) * fontSize;
      let runFace: FontFace | null = null;
      let runRotation: 90 | -90 | undefined;
      let gids: number[] = [];
      let positions: number[] = [];
      const flush = (): void => {
        if (runFace === null || gids.length === 0) return;
        const typeface = this.#typefaceOf(runFace);
        if (typeface !== null) {
          const font: Font = new ck.Font(typeface, fontSize);
          try {
            font.setSubpixel(true);
            if (needsSyntheticBold(weight, runFace.weight, synthAllowed)) {
              font.setEmbolden(true);
            }
            if (needsSyntheticItalic(cmd.fontStyle, cmd.synthesizeStyle !== false, runFace.italic === true)) {
              font.setSkewX(-0.2);
            }
            if (runRotation === undefined) {
              cv.drawGlyphs(gids, positions, 0, 0, font, paint);
            } else {
              cv.save();
              try {
                cv.rotate(runRotation, 0, 0);
                cv.drawGlyphs(gids, positions, 0, 0, font, paint);
              } finally {
                cv.restore();
              }
            }
          } finally {
            font.delete();
          }
        }
        gids = [];
        positions = [];
      };
      for (const glyph of cmd.glyphs) {
        const face = this.#faces[glyph.faceIndex];
        if (face === undefined) continue; // table slot missing — nothing to draw.
        const cellX = atX + Number(glyph.offset.x);
        const cellY = atY + Number(glyph.offset.y);
        if (face.hasColorGlyphs === true) {
          const raster = this.#glyphSource?.raster(glyph.faceIndex, glyph.glyphId, fontSize, {
            variations: glyph.variations, foreground: cmd.fill, palette: cmd.fontPalette,
          });
          if (raster?.rgba !== undefined) {
            flush();
            if (raster.width === 0 || raster.height === 0) continue;
            const origin = glyph.rotation === undefined ? { x: cellX, y: cellY + ascentPx }
              : rotatedGlyphOrigin(cellX, cellY, fontSize, ascentPx, glyph.advance, glyph.rotation);
            const bitmap = glyph.rotation === undefined ? raster : rotateGlyphRaster(raster, glyph.rotation);
            const { width, height, left, top } = bitmap;
            this.#drawImage(cv, {
              op: "image", src: { width, height, pixels: bitmap.rgba! },
              rect: { x: px(Math.round(origin.x + left)), y: px(Math.round(origin.y - top)), width: px(width), height: px(height) },
            }, cmd.fill.a);
            continue;
          }
        }
        if (glyph.variations !== undefined && glyph.variations.length > 0) {
          flush();
          const origin = glyph.rotation === undefined ? { x: cellX, y: cellY + ascentPx }
            : rotatedGlyphOrigin(cellX, cellY, fontSize, ascentPx, glyph.advance, glyph.rotation);
          this.#drawVariedGlyph(cv, paint, cmd, glyph, face, origin.x, origin.y);
          continue;
        }
        if (face !== runFace || glyph.rotation !== runRotation) {
          flush();
          runFace = face;
          runRotation = glyph.rotation;
        }
        gids.push(glyph.glyphId);
        if (glyph.rotation === undefined) {
          positions.push(cellX, cellY + ascentPx);
        } else {
          const origin = rotatedGlyphOrigin(cellX, cellY, fontSize, ascentPx, glyph.advance, glyph.rotation);
          if (glyph.rotation === 90) positions.push(origin.y, -origin.x);
          else positions.push(-origin.y, origin.x);
        }
      }
      flush();
    } finally {
      paint.delete();
    }
  }

  #drawVariedGlyph(
    cv: Canvas, paint: Paint, command: Extract<PaintCmd, { op: "text" }>, glyph: Glyph, face: FontFace, x: number, y: number,
  ): void {
    const font = hbFontInstance(face, glyph.variations);
    if (font === undefined) return;
    const builder = new this.#ck.PathBuilder();
    for (const { type, values } of font.glyphToJson(glyph.glyphId)) {
      if (type === "M") builder.moveTo(values[0]!, values[1]!);
      else if (type === "L") builder.lineTo(values[0]!, values[1]!);
      else if (type === "Q") builder.quadTo(values[0]!, values[1]!, values[2]!, values[3]!);
      else if (type === "C") builder.cubicTo(values[0]!, values[1]!, values[2]!, values[3]!, values[4]!, values[5]!);
      else if (type === "Z") builder.close();
    }
    const path = builder.detach();
    const scale = command.fontSize / face.unitsPerEm;
    cv.save();
    try {
      cv.translate(x, y);
      if (glyph.rotation !== undefined) cv.rotate(glyph.rotation, 0, 0);
      cv.scale(scale, -scale);
      if (needsSyntheticItalic(command.fontStyle, command.synthesizeStyle !== false, variationItalic(face, glyph.variations) === true)) {
        cv.concat([1, 0.2, 0, 0, 1, 0, 0, 0, 1]);
      }
      cv.drawPath(path, paint);
      if (needsSyntheticBold(command.fontWeight, variationWeight(face, glyph.variations), command.synthesizeBold !== false)) {
        cv.translate(1 / scale, 0);
        cv.drawPath(path, paint);
      }
    } finally {
      cv.restore();
      path.delete();
      builder.delete();
    }
  }

  #strokeLine(cv: Canvas, cmd: Extract<PaintCmd, { op: "line" }>): void {
    if (cmd.fill.a <= 0) return;
    const paint = new this.#ck.Paint();
    try {
      paint.setColor(toColor4f(this.#ck, cmd.fill));
      paint.setAntiAlias(true);
      paint.setStyle(this.#ck.PaintStyle.Stroke);
      paint.setStrokeWidth(Math.max(0.1, Number(cmd.width)));
      cv.drawLine(Number(cmd.from.x), Number(cmd.from.y), Number(cmd.to.x), Number(cmd.to.y), paint);
    } finally {
      paint.delete();
    }
  }

  #makeImage(src: DecodedImage, linear: boolean): SkImage | null {
    const ck = this.#ck;
    const rgba = new Uint8Array(src.pixels.buffer, src.pixels.byteOffset, src.pixels.byteLength);
    let pixels = rgba;
    if (linear) {
      for (let offset = 0; offset < rgba.length; offset += 4) {
        const alpha = rgba[offset + 3]!;
        if (alpha === 255) continue;
        if (pixels === rgba) pixels = rgba.slice();
        pixels[offset] = Math.round(rgba[offset]! * alpha / 255);
        pixels[offset + 1] = Math.round(rgba[offset + 1]! * alpha / 255);
        pixels[offset + 2] = Math.round(rgba[offset + 2]! * alpha / 255);
      }
    }
    return ck.MakeImage({
      width: src.width, height: src.height, colorType: ck.ColorType.RGBA_8888,
      alphaType: linear ? ck.AlphaType.Premul : ck.AlphaType.Unpremul, colorSpace: ck.ColorSpace.SRGB,
    }, pixels, src.width * 4);
  }

  #drawImage(cv: Canvas, cmd: Extract<PaintCmd, { op: "image" }>, opacity = 1): void {
    const linear = cmd.sampling === "linear";
    const crop = linear ? undefined : cmd.srcRect;
    const [a, c, , b, d] = cv.getTotalMatrix();
    const src = linear ? minifyImage(cropDecoded(cmd.src, cmd.srcRect),
      cmd.rect.width * Math.hypot(a!, b!), cmd.rect.height * Math.hypot(c!, d!)) : cmd.src;
    if (src.width <= 0 || src.height <= 0) return;
    const ck = this.#ck;
    const img = this.#makeImage(src, linear);
    if (img === null) {
      throw new Error(`SkiaBackend: MakeImage failed for ${src.width}x${src.height} image`);
    }
    const paint = new ck.Paint();
    try {
      paint.setAntiAlias(true);
      paint.setAlphaf(opacity);
      const radius = cmd.radius !== undefined ? Number(cmd.radius) : 0;
      if (radius > 0) {
        cv.save();
        cv.clipRRect(toRRect(ck, cmd.rect, radius), ck.ClipOp.Intersect, true);
      }
      const sx = crop !== undefined ? Number(crop.x) : 0;
      const sy = crop !== undefined ? Number(crop.y) : 0;
      const sw = crop !== undefined ? Number(crop.width) : src.width;
      const sh = crop !== undefined ? Number(crop.height) : src.height;
      cv.drawImageRectOptions(img, [sx, sy, sx + sw, sy + sh], toRect(cmd.rect),
        linear ? ck.FilterMode.Linear : ck.FilterMode.Nearest, ck.MipmapMode.None, paint);
      if (radius > 0) cv.restore();
    } finally {
      paint.delete();
      img.delete();
    }
  }

  /**
   * `tile` (RFC 0008): draw `src` scaled to `tile` size, repeating on each
   * enabled axis from `origin` by `step`, clipped to `area` (rounded when
   * `radius` is set). Same blit semantics as the coverage oracle's blitTiled.
   */
  #drawTile(cv: Canvas, cmd: Extract<PaintCmd, { op: "tile" }>): void {
    const tw = Number(cmd.tile.width);
    const th = Number(cmd.tile.height);
    const src = cmd.sampling === "linear" ? minifyImage(cmd.src, tw, th) : cmd.src;
    if (src.width <= 0 || src.height <= 0 || tw <= 0 || th <= 0) return;
    const radius = Number(cmd.radius ?? 0);
    const [a, c, e, b, d, f] = cv.getTotalMatrix();
    if (a !== 1 || b !== 0 || c !== 0 || d !== 1 || !Number.isInteger(e) || !Number.isInteger(f)) {
      this.#drawSampled(cv, cmd.area, radius, imageTileSampler(cmd));
      return;
    }
    const visible = localClipBounds(cv);
    if (visible === null) return;
    const ax = Math.max(cmd.area.x, visible.x);
    const ay = Math.max(cmd.area.y, visible.y);
    const ax1 = Math.min(cmd.area.x + cmd.area.width, visible.x + visible.width);
    const ay1 = Math.min(cmd.area.y + cmd.area.height, visible.y + visible.height);
    if (ax1 <= ax || ay1 <= ay) return;
    const ck = this.#ck;
    const linear = cmd.sampling === "linear";
    const img = this.#makeImage(src, linear);
    if (img === null) return;
    const paint = new ck.Paint();
    try {
      paint.setAntiAlias(true);
      cv.save();
      if (radius > 0) {
        cv.clipRRect(toRRect(ck, cmd.area, radius), ck.ClipOp.Intersect, true);
      } else {
        cv.clipRect(toRect(cmd.area), ck.ClipOp.Intersect, true);
      }
      const ox = Number(cmd.origin.x);
      const oy = Number(cmd.origin.y);
      const stepX = Math.max(1, Number(cmd.step.x));
      const stepY = Math.max(1, Number(cmd.step.y));
      const ix0 = cmd.repeatX ? Math.floor((ax - ox - tw) / stepX) + 1 : 0;
      const ix1 = cmd.repeatX ? Math.ceil((ax1 - ox) / stepX) - 1 : 0;
      const iy0 = cmd.repeatY ? Math.floor((ay - oy - th) / stepY) + 1 : 0;
      const iy1 = cmd.repeatY ? Math.ceil((ay1 - oy) / stepY) - 1 : 0;
      for (let iy = iy0; iy <= iy1; iy += 1) {
        for (let ix = ix0; ix <= ix1; ix += 1) {
          cv.drawImageRectOptions(
            img,
            [0, 0, src.width, src.height],
            ck.XYWHRect(ox + ix * stepX, oy + iy * stepY, tw, th),
            linear ? ck.FilterMode.Linear : ck.FilterMode.Nearest,
            ck.MipmapMode.None,
            paint,
          );
        }
      }
      cv.restore();
    } finally {
      paint.delete();
      img.delete();
    }
  }

  /**
   * Compile a CSS `filter` function string into a Skia ImageFilter chain:
   * `blur(r)` → Gaussian `MakeBlur` (the argument IS the std-deviation);
   * colour functions → the W3C filter-effects 4×5 matrices via
   * `ColorFilter.MakeMatrix` wrapped in `MakeColorFilter`. Unknown functions
   * are skipped (no fabricated effect), mirroring the oracle.
   */
  #imageFilter(filter: string): ImageFilter | null {
    const ck = this.#ck;
    const fnRe = /([a-z-]+)\(([^)]*)\)/g;
    let current: ImageFilter | null = null;
    let m: RegExpExecArray | null;
    while ((m = fnRe.exec(filter.toLowerCase())) !== null) {
      const fn = m[1] as string;
      const arg = (m[2] ?? "").trim();
      if (fn === "blur") {
        const sigma = Number.parseFloat(arg.replace(/px$/, ""));
        if (Number.isFinite(sigma) && sigma > 0) {
          const prev = current;
          current = ck.ImageFilter.MakeBlur(sigma, sigma, ck.TileMode.Clamp, current);
          prev?.delete();
        }
        continue;
      }
      const matrix = colorMatrix(fn, parseAmount(arg));
      if (matrix === null) continue;
      const cf: ColorFilter | null = ck.ColorFilter.MakeMatrix(matrix);
      if (cf === null) continue;
      const prev = current;
      current = ck.ImageFilter.MakeColorFilter(cf, current);
      cf.delete();
      prev?.delete();
    }
    return current;
  }
}

/** Parse a filter amount: a number or a `%` (→ 0..1+), default 1. */
function parseAmount(arg: string): number {
  if (arg === "") return 1;
  if (arg.endsWith("%")) return Number.parseFloat(arg) / 100;
  const n = Number.parseFloat(arg);
  return Number.isFinite(n) ? n : 1;
}

/** The W3C filter-effects 4×5 colour matrix for `fn`, or `null` if unknown. */
function colorMatrix(fn: string, t: number): number[] | null {
  const s = 1 - t;
  switch (fn) {
    case "grayscale":
      return [
        0.2126 + 0.7874 * s, 0.7152 - 0.7152 * s, 0.0722 - 0.0722 * s, 0, 0,
        0.2126 - 0.2126 * s, 0.7152 + 0.2848 * s, 0.0722 - 0.0722 * s, 0, 0,
        0.2126 - 0.2126 * s, 0.7152 - 0.7152 * s, 0.0722 + 0.9278 * s, 0, 0,
        0, 0, 0, 1, 0,
      ];
    case "sepia":
      return [
        0.393 + 0.607 * s, 0.769 - 0.769 * s, 0.189 - 0.189 * s, 0, 0,
        0.349 - 0.349 * s, 0.686 + 0.314 * s, 0.168 - 0.168 * s, 0, 0,
        0.272 - 0.272 * s, 0.534 - 0.534 * s, 0.131 + 0.869 * s, 0, 0,
        0, 0, 0, 1, 0,
      ];
    case "saturate":
      return [
        0.213 + 0.787 * t, 0.715 - 0.715 * t, 0.072 - 0.072 * t, 0, 0,
        0.213 - 0.213 * t, 0.715 + 0.285 * t, 0.072 - 0.072 * t, 0, 0,
        0.213 - 0.213 * t, 0.715 - 0.715 * t, 0.072 + 0.928 * t, 0, 0,
        0, 0, 0, 1, 0,
      ];
    case "invert":
      return [
        1 - 2 * t, 0, 0, 0, t,
        0, 1 - 2 * t, 0, 0, t,
        0, 0, 1 - 2 * t, 0, t,
        0, 0, 0, 1, 0,
      ];
    case "brightness":
      return [
        t, 0, 0, 0, 0,
        0, t, 0, 0, 0,
        0, 0, t, 0, 0,
        0, 0, 0, 1, 0,
      ];
    case "contrast": {
      const o = 0.5 * (1 - t);
      return [
        t, 0, 0, 0, o,
        0, t, 0, 0, o,
        0, 0, t, 0, o,
        0, 0, 0, 1, 0,
      ];
    }
    case "opacity":
      return [
        1, 0, 0, 0, 0,
        0, 1, 0, 0, 0,
        0, 0, 1, 0, 0,
        0, 0, 0, t, 0,
      ];
    default:
      return null;
  }
}

/**
 * Async factory: load the CanvasKit WASM module once and return a ready,
 * synchronously-rendering {@link SkiaBackend}. `faces` defaults to the in-repo
 * compiled TrueType face table; pass the pipeline's master face table +
 * `ascentEm` to render the same font stack the shaping stage resolved.
 */
export async function createSkiaBackend(options: SkiaBackendOptions = {}): Promise<SkiaBackend> {
  const ck = await loadCanvasKit();
  const faces = options.faces ?? [builtinFont()];
  const primary = faces[0];
  const ascentEm =
    options.ascentEm ?? (primary === undefined ? 1 : primary.ascent / primary.unitsPerEm);
  return new SkiaBackend(ck, faces, ascentEm);
}
