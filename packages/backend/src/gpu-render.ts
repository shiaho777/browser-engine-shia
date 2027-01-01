/**
 * gpu-render.ts — render a paint {@link DisplayList} entirely through the GPU
 * pipeline (`@browser-engine/gpu`). EVERY paint op becomes a GPU command +
 * fragment shader:
 *   - `rect`   → a solid quad;
 *   - `border` → four solid edge quads;
 *   - `text`   → one `coverage`-shaded quad per glyph (the glyph's rasterized
 *     alpha mask × the fill colour) — text on the GPU;
 *   - `image`  → an `image`-sampled quad;
 *   - `push/pop-clip`  → GPU clip-stack ops;
 *   - `push/pop-layer` → GPU compositing layers (opacity + affine transform +
 *     CSS filter passes), origin already baked into the matrix by paint.
 *
 * The result is validated byte-for-pixel against the CPU {@link ScreenshotBackend}
 * reference (the differential oracle) within tolerance. This is the path real
 * screenshots take: the whole DisplayList rasterized by the GPU compositor.
 */
import type { Color, DisplayList, PaintCmd, Rect } from "@browser-engine/ir";
import { IDENTITY_MATRIX, invertMatrix, paintCmdBounds, projectRect, px } from "@browser-engine/ir";
import {
  filterSpread,
  renderBand,
  renderProgram,
  roundedCover,
  tileImageFragment,
  type DisplayCommand,
  type GpuColor,
  type GpuCommand,
  type GpuSurface,
  type RetainedLayerSurface,
} from "@browser-engine/gpu/raster";
import type { GlyphRaster, GlyphRasterSource } from "@browser-engine/font";

import { builtinFont, faceTableRasterSource } from "@browser-engine/font";
import { needsSyntheticBold, needsSyntheticItalic, syntheticItalicShift } from "./embolden.js";
import { rotateGlyphRaster, rotatedGlyphOrigin } from "./glyph-rotation.js";
import { borderTriangles, triangleCoverage } from "./border-triangle.js";
import { cropDecoded, minifyImage } from "./image-crop.js";
import { rasterImageLayerMask } from "./image-mask.js";
import { scanStroke } from "./line-stroke.js";

const DEFAULT_SOURCE: GlyphRasterSource = faceTableRasterSource([builtinFont()]);
const WHITE: GpuColor = { r: 255, g: 255, b: 255, a: 1 };
type TextCommand = Extract<PaintCmd, { op: "text" }>;
const rasterTextBounds = new WeakMap<TextCommand, {
  readonly source: GlyphRasterSource;
  readonly pixelRatio: number;
  readonly bounds: Rect;
}>();

function cachedTextBounds(cmd: TextCommand, source: GlyphRasterSource, pixelRatio: number): Rect | undefined {
  const cached = rasterTextBounds.get(cmd);
  return cached?.source === source && cached.pixelRatio === pixelRatio ? cached.bounds : undefined;
}

function rasterBoundsForCulling(cmd: PaintCmd, source: GlyphRasterSource, pixelRatio: number): Rect | null {
  const known = cmd.op === "text" ? cachedTextBounds(cmd, source, pixelRatio) : undefined;
  if (known !== undefined) return known;
  const bounds = paintCmdBounds(cmd);
  if (cmd.op !== "text" || bounds === null || bounds.width === 0) return bounds;
  const expansion = Number(cmd.fontSize);
  return { x: px(bounds.x - expansion), y: px(bounds.y - expansion),
    width: px(bounds.width + expansion * 2), height: px(bounds.height + expansion * 2) };
}

export function paintCmdRasterBounds(cmd: PaintCmd, source: GlyphRasterSource, pixelRatio: number): Rect | null {
  if (cmd.op !== "text") return paintCmdBounds(cmd);
  return cachedTextBounds(cmd, source, pixelRatio) ?? visitTextRaster(cmd, source, pixelRatio);
}

interface ClipBounds {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
}

function clipInLayer(clip: ClipBounds, command: Extract<PaintCmd, { op: "push-layer" }>, ratio: number): ClipBounds {
  const filter = command.filter;
  const halo = filter === undefined || filter === "none" ? 0 : filterSpread(filter, ratio);
  if (command.transform === undefined && halo === 0) return clip;
  const [a, b, c, d, e, f] = command.transform ?? IDENTITY_MATRIX;
  const inverse = invertMatrix([a, b, c, d, e * ratio, f * ratio]);
  if (inverse === null) return { left: 0, top: 0, right: 0, bottom: 0 };
  const source = projectRect({
    x: px(clip.left - 1), y: px(clip.top - 1),
    width: px(clip.right - clip.left + 2), height: px(clip.bottom - clip.top + 2),
  }, 0, 0, inverse);
  return {
    left: source.x - halo, top: source.y - halo,
    right: source.x + source.width + halo, bottom: source.y + source.height + halo,
  };
}

function toGpu(c: Color): GpuColor {
  return { r: c.r, g: c.g, b: c.b, a: c.a };
}

/** Render a DisplayList through the GPU compositor into an RGBA surface. */
export function renderDisplayListOnGpu(
  list: DisplayList,
  width: number,
  height: number,
  rasterSource: GlyphRasterSource = DEFAULT_SOURCE,
  options?: {
    readonly clipMaxY?: number;
    readonly clipMaxX?: number;
    readonly pixelRatio?: number;
    /**
     * RFC 0039 partial repaint: a CSS-px damage rect produced by
     * `diffCommands`. Commands whose bounds don't intersect it are skipped at
     * translate time; remaining draws are scissored to it in the executor.
     * Only honoured together with `into` — and dropped to a full render when
     * the list contains a transformed/filtered layer (those resample or write
     * outside their own content bounds).
     */
    readonly damage?: Rect;
    /** Previous frame's pixel buffer to repair in place (device px). */
    readonly into?: Uint8ClampedArray;
    readonly scratch?: Uint8ClampedArray;
    /** Per-push-layer reuse flags from the display-list differ. */
    readonly reuseLayers?: readonly boolean[];
    /** Retained layer surfaces from the previous frame. */
    readonly layerSurfaces?: readonly (RetainedLayerSurface | null)[];
    readonly cutout?: Extract<PaintCmd, { op: "image" }>;
  },
): GpuSurface {
  const prRaw = options?.pixelRatio ?? 1;
  const pr = Number.isFinite(prRaw) ? Math.max(1, Math.min(3, prRaw)) : 1;
  const outW = Math.max(1, Math.round(width * pr));
  const outH = Math.max(1, Math.round(height * pr));
  const into = options?.into;
  let damage = options?.damage;
  if (damage !== undefined && (into === undefined || into.length !== outW * outH * 4)) {
    damage = undefined;
  }
  // Translate-level culling below is DESTRUCTIVE: if the executor later drops
  // the damage hint (a transformed/filtered layer is not reusable), a culled
  // list would render an incomplete full frame. Decide up front whether the
  // hint survives; if not, translate every command.
  if (damage !== undefined) {
    let ordinal = 0;
    for (const cmd of list.commands) {
      if (cmd.op !== "push-layer") continue;
      if (cmd.opacity <= 0) {
        ordinal += 1;
        continue;
      }
      const t = cmd.transform;
      const transformed =
        t !== undefined &&
        !(t[0] === 1 && t[1] === 0 && t[2] === 0 && t[3] === 1 && t[4] === 0 && t[5] === 0);
      const filtered = cmd.filter !== undefined && cmd.filter !== "none";
      if (transformed || filtered) {
        const cached = options?.layerSurfaces?.[ordinal];
        const reusable =
          options?.reuseLayers?.[ordinal] === true &&
          cached !== undefined &&
          cached !== null &&
          cached.viewportWidth === outW &&
          cached.viewportHeight === outH;
        if (!reusable) {
          damage = undefined;
          break;
        }
      }
      ordinal += 1;
    }
  }
  const commands: DisplayCommand[] = [];
  const viewport = {
    left: 0, top: 0,
    right: (options?.clipMaxX ?? width) * pr,
    bottom: (options?.clipMaxY ?? height) * pr,
  };
  let clip: ClipBounds = viewport;
  const layerClips: ClipBounds[] = [];
  for (const cmd of list.commands) {
    if (cmd.op === "push-layer") {
      layerClips.push(clip);
      clip = clipInLayer(clip, cmd, pr);
    } else if (cmd.op === "pop-layer") {
      clip = layerClips.pop() ?? viewport;
    } else if (damage !== undefined && clip === viewport && cmd.op !== "push-clip" && cmd.op !== "pop-clip") {
      const bounds = rasterBoundsForCulling(cmd, rasterSource, pr);
      // Envelope commands are never skipped — a clip's bound is not the bound
      // of the content it gates. Draw ops whose bounds miss the damage rect
      // cannot produce changed pixels inside it.
      if (
        bounds !== null &&
        (Number(bounds.x) + Number(bounds.width) <= Number(damage.x) ||
          Number(bounds.y) + Number(bounds.height) <= Number(damage.y) ||
          Number(bounds.x) >= Number(damage.x) + Number(damage.width) ||
          Number(bounds.y) >= Number(damage.y) + Number(damage.height))
      ) {
        continue;
      }
    }
    if (options?.cutout === cmd && cmd.op === "image") {
      commands.push({ op: "quad", x: cmd.rect.x * pr, y: cmd.rect.y * pr, w: cmd.rect.width * pr, h: cmd.rect.height * pr,
        ...(cmd.radius === undefined ? {} : { radius: cmd.radius * pr }), fragment: { kind: "clear" } });
    } else {
      translate(cmd, commands, rasterSource, clip, pr, layerClips.length === 0);
    }
  }
  const deviceDamage =
    damage === undefined
      ? undefined
      : {
          x0: Math.max(0, Math.floor(Number(damage.x) * pr)),
          y0: Math.max(0, Math.floor(Number(damage.y) * pr)),
          x1: Math.min(outW, Math.ceil((Number(damage.x) + Number(damage.width)) * pr)),
          y1: Math.min(outH, Math.ceil((Number(damage.y) + Number(damage.height)) * pr)),
        };
  const reuseLayers = options?.reuseLayers;
  const layerSurfaces = options?.layerSurfaces;
  const reuse =
    reuseLayers !== undefined || layerSurfaces !== undefined
      ? {
          ...(reuseLayers !== undefined ? { reuseLayers } : {}),
          ...(layerSurfaces !== undefined ? { layerSurfaces } : {}),
        }
      : {};
  return renderProgram(
    { width: outW, height: outH, background: WHITE, commands },
    deviceDamage === undefined || into === undefined
      ? options?.scratch ? { ...reuse, scratch: options.scratch } : Object.keys(reuse).length > 0 ? reuse : undefined
      : { damage: deviceDamage, into, ...reuse },
  );
}

export function renderDisplayRows(list: DisplayList, w: number, h: number, source: GlyphRasterSource,
    pr: number, ranges: readonly (readonly [number, number, number, number])[], target: Uint8ClampedArray): void {
  const commands: GpuCommand[] = [{ op: "clear", color: WHITE }];
  const viewport = { left: 0, top: 0, right: w, bottom: h };
  for (const cmd of list.commands) {
    if (cmd.op === "push-layer" || cmd.op === "pop-layer") throw new Error("Layer requires full composition");
    if (cmd.op !== "push-clip" && cmd.op !== "pop-clip") {
      const box = rasterBoundsForCulling(cmd, source, pr);
      if (box && !ranges.some(([, y, , rows]) => box.y * pr < y + rows && (box.y + box.height) * pr > y)) continue;
    }
    translate(cmd, commands, source, viewport, pr, true);
  }
  const program = { width: w, height: h, commands };
  let offset = 0;
  for (const [x, y, width, rows] of ranges) {
    const length = w * rows * 4;
    if (x || width !== w || y < 0 || rows < 1 || y + rows > h || offset + length > target.length) throw new Error("Invalid raster rows");
    renderBand(program, y, y + rows, target.subarray(offset, offset + length));
    offset += length;
  }
  if (offset !== target.length) throw new Error("Incomplete raster rows");
}

export function renderDisplayListBands(
  list: DisplayList, width: number, height: number, source: GlyphRasterSource | undefined,
  pixelRatio: number, write: (band: Uint8ClampedArray, offset: number, total: number) => boolean,
): boolean {
  const pr = Number.isFinite(pixelRatio) ? Math.max(1, Math.min(3, pixelRatio)) : 1;
  const w = Math.max(1, Math.round(width * pr));
  const h = Math.max(1, Math.round(height * pr));
  const stride = 4 * w;
  const total = stride * h;
  if (!Number.isSafeInteger(total) || total < 1024 * 1024 || total > 16 * 1024 * 1024 || w > 16384 ||
      list.commands.length > 6000) return false;
  let imageBudget = 32768;
  for (const cmd of list.commands) {
    if (cmd.op === "push-layer" || cmd.op === "pop-layer" || cmd.op === "tile") return false;
    if (cmd.op === "image" && !cmd.src.solidColor) {
      imageBudget -= Math.ceil(cmd.rect.width * pr) * Math.ceil(cmd.rect.height * pr);
      if (imageBudget < 0) return false;
    }
  }
  const commands: GpuCommand[] = [{ op: "clear", color: WHITE }];
  const viewport = { left: 0, top: 0, right: width * pr, bottom: height * pr };
  let depth = 0;
  for (const cmd of list.commands) {
    if (cmd.op === "push-clip") depth++;
    else if (cmd.op === "pop-clip") depth = Math.max(0, depth - 1);
    else if (!depth && cmd.op === "rect" && !cmd.radius && cmd.fill.a === 1 &&
        cmd.rect.x <= 0 && cmd.rect.y <= 0 && cmd.rect.x * pr + cmd.rect.width * pr >= w &&
        cmd.rect.y * pr + cmd.rect.height * pr >= h) {
      commands.length = 1;
      commands[0] = { op: "clear", color: toGpu(cmd.fill) };
      continue;
    }
    translate(cmd, commands, source ?? DEFAULT_SOURCE, viewport, pr, true);
  }
  const rows = Math.floor(256 * 1024 / stride);
  const scratch = new Uint8ClampedArray(rows * stride);
  const program = { width: w, height: h, commands };
  const batches = commands.length >= 128 ? bandCommands(commands, rows, Math.ceil(h / rows)) : undefined;
  for (let y = 0, i = 0; y < h; y += rows, i++) {
    if (batches) program.commands = batches[i]!;
    if (!write(renderBand(program, y, Math.min(h, y + rows), scratch), y * stride, total)) return false;
  }
  return true;
}

function bandCommands(commands: readonly GpuCommand[], rows: number, count: number): GpuCommand[][] | undefined {
  const batches = Array.from({ length: count }, (): GpuCommand[] => []);
  let remaining = 32768;
  for (const command of commands) {
    const first = command.op === "quad" ? Math.max(0, Math.floor(command.y / rows)) : 0;
    const end = command.op === "quad" ? Math.min(count, Math.ceil((command.y + command.h) / rows)) : count;
    if (first >= end) continue;
    if ((remaining -= end - first) < 0) return;
    for (let i = first; i < end; i++) batches[i]!.push(command);
  }
  return batches;
}

function inClip(x: number, y: number, w: number, h: number, clip: ClipBounds): boolean {
  if (!(w > 0) || !(h > 0)) return false;
  if (y >= clip.bottom || y + h <= clip.top) return false;
  if (x >= clip.right || x + w <= clip.left) return false;
  return true;
}

function translate(
  cmd: PaintCmd,
  out: DisplayCommand[],
  rasterSource: GlyphRasterSource,
  clip: ClipBounds,
  pr = 1,
  direct = false,
): void {
  switch (cmd.op) {
    case "rect": {
      const x = Number(cmd.rect.x) * pr;
      const y = Number(cmd.rect.y) * pr;
      const w = Number(cmd.rect.width) * pr;
      const h = Number(cmd.rect.height) * pr;
      if (!inClip(x, y, w, h, clip)) return;
      if (cmd.fill.a <= 0) return;
      const radius = cmd.radius !== undefined ? Number(cmd.radius) * pr : 0;
      out.push(
        radius > 0
          ? { op: "quad", x, y, w, h, fragment: { kind: "solid", color: toGpu(cmd.fill) }, radius }
          : { op: "quad", x, y, w, h, fragment: { kind: "solid", color: toGpu(cmd.fill) } },
      );
      return;
    }
    case "border":
      translateBorder(cmd, out, clip, pr);
      return;
    case "text":
      translateText(cmd, out, rasterSource, clip, pr);
      return;
    case "line": {
      const thickness = Number(cmd.width) * pr;
      const dx = Math.abs(Number(cmd.to.x) - Number(cmd.from.x)) * pr;
      const dy = Math.abs(Number(cmd.to.y) - Number(cmd.from.y)) * pr;
      if (thickness <= 0 || cmd.fill.a <= 0) return;
      if (dx !== 0 && dy !== 0) {
        const color = toGpu(cmd.fill);
        scanStroke(cmd, pr, clip, (x, y, mask) => {
          out.push({ op: "quad", x, y, w: mask.length, h: 1,
            fragment: { kind: "coverage", width: mask.length, height: 1, mask, color } });
        });
        return;
      }
      const w = dx || thickness;
      const h = dy || thickness;
      const x = Math.min(Number(cmd.from.x), Number(cmd.to.x)) * pr - (dx === 0 ? thickness / 2 : 0);
      const y = Math.min(Number(cmd.from.y), Number(cmd.to.y)) * pr - (dy === 0 ? thickness / 2 : 0);
      if (inClip(x, y, w, h, clip)) {
        out.push({ op: "quad", x, y, w, h, fragment: { kind: "solid", color: toGpu(cmd.fill) } });
      }
      return;
    }
    case "image": {
      const x = Number(cmd.rect.x) * pr;
      const y = Number(cmd.rect.y) * pr;
      const w = Number(cmd.rect.width) * pr;
      const h = Number(cmd.rect.height) * pr;
      if (!inClip(x, y, w, h, clip)) return;
      const radius = cmd.radius !== undefined ? Number(cmd.radius) * pr : 0;
      if (cmd.src.solidColor && !cmd.srcRect) {
        out.push({ op: "quad", x, y, w, h, fragment: { kind: "solid", color: toGpu(cmd.src.solidColor) },
          ...(radius > 0 ? { radius } : {}) });
        return;
      }
      if (direct && cmd.src.opaqueRects && !cmd.srcRect && !radius && Number.isInteger(x) && Number.isInteger(y) &&
          w === cmd.src.width && h === cmd.src.height) {
        for (const r of cmd.src.opaqueRects) {
          const left = x + r.left, top = y + r.top, width = r.right - r.left, height = r.bottom - r.top;
          if (inClip(left, top, width, height, clip)) out.push({
            op: "quad", x: left, y: top, w: width, h: height, fragment: { kind: "solid", color: toGpu(r.color) },
          });
        }
        return;
      }
      const crop = cropDecoded(cmd.src, cmd.srcRect);
      const cropped = cmd.sampling === "linear" ? minifyImage(crop, w, h) : crop;
      const fragment = {
        kind: "image" as const,
        width: cropped.width,
        height: cropped.height,
        rgba: cropped.pixels,
        ...(cmd.sampling === undefined ? {} : { sampling: cmd.sampling }),
      };
      out.push(radius > 0 ? { op: "quad", x, y, w, h, fragment, radius } : { op: "quad", x, y, w, h, fragment });
      return;
    }
    case "tile": {
      const ax = Number(cmd.area.x) * pr;
      const ay = Number(cmd.area.y) * pr;
      const aw = Number(cmd.area.width) * pr;
      const ah = Number(cmd.area.height) * pr;
      if (!inClip(ax, ay, aw, ah, clip)) return;
      const tw = Number(cmd.tile.width) * pr;
      const th = Number(cmd.tile.height) * pr;
      const stepX = Math.max(1, Number(cmd.step.x) * pr);
      const stepY = Math.max(1, Number(cmd.step.y) * pr);
      if (tw <= 0 || th <= 0) return;
      const ox = Number(cmd.origin.x) * pr;
      const oy = Number(cmd.origin.y) * pr;
      const x0 = Math.max(clip.left, ax);
      const y0 = Math.max(clip.top, ay);
      const x1 = Math.min(clip.right, ax + aw);
      const y1 = Math.min(clip.bottom, ay + ah);
      const ix0 = cmd.repeatX ? Math.floor((x0 - ox) / stepX) : 0;
      const ix1 = cmd.repeatX ? Math.floor((x1 - 1 - ox) / stepX) : 0;
      const iy0 = cmd.repeatY ? Math.floor((y0 - oy) / stepY) : 0;
      const iy1 = cmd.repeatY ? Math.floor((y1 - 1 - oy) / stepY) : 0;
      const radius = cmd.radius !== undefined ? Number(cmd.radius) * pr : 0;
      const src = cmd.sampling === "linear" ? minifyImage(cmd.src, tw, th) : cmd.src;
      const tileCount = (ix1 - ix0 + 1) * (iy1 - iy0 + 1);
      if (tileCount > 1024 || ![ix0, ix1, iy0, iy1].every(Number.isSafeInteger)) {
        out.push({
          op: "quad", x: ax, y: ay, w: aw, h: ah,
          fragment: tileImageFragment({ ...cmd, src }, pr),
          ...(radius > 0 ? { radius } : {}),
        });
        return;
      }
      const fragment = {
        kind: "image" as const,
        width: src.width,
        height: src.height,
        rgba: src.pixels,
        ...(cmd.sampling === undefined ? {} : { sampling: cmd.sampling }),
      };
      out.push(
        radius > 0
          ? { op: "push-clip", x: ax, y: ay, w: aw, h: ah, radius }
          : { op: "push-clip", x: ax, y: ay, w: aw, h: ah },
      );
      for (let iy = iy0; iy <= iy1; iy += 1) {
        for (let ix = ix0; ix <= ix1; ix += 1) {
          out.push({ op: "quad", x: ox + ix * stepX, y: oy + iy * stepY, w: tw, h: th, fragment });
        }
      }
      out.push({ op: "pop-clip" });
      return;
    }
    case "push-clip": {
      const radius = cmd.radius !== undefined ? Number(cmd.radius) * pr : 0;
      const base = {
        op: "push-clip" as const,
        x: Number(cmd.rect.x) * pr,
        y: Number(cmd.rect.y) * pr,
        w: Number(cmd.rect.width) * pr,
        h: Number(cmd.rect.height) * pr,
        ...(radius > 0 ? { radius } : {}),
      };
      if (cmd.exclude !== undefined) {
        out.push({
          ...base,
          ex: Number(cmd.exclude.x) * pr,
          ey: Number(cmd.exclude.y) * pr,
          ew: Number(cmd.exclude.width) * pr,
          eh: Number(cmd.exclude.height) * pr,
        });
      } else {
        out.push(base);
      }
      return;
    }
    case "pop-clip":
      out.push({ op: "pop-clip" });
      return;
    case "push-layer": {
      let transform = cmd.transform;
      if (transform !== undefined && pr !== 1) {
        const m = transform;
        transform = [m[0], m[1], m[2], m[3], m[4] * pr, m[5] * pr];
      }
      out.push({
        op: "push-layer",
        opacity: cmd.opacity,
        transform,
        ...(cmd.filter !== undefined ? { filter: pr === 1 ? cmd.filter : cmd.filter.replace(
          /\bblur\(\s*([\d.]+)px\s*\)/gi, (_, value: string) => "blur(" + Number(value) * pr + "px)",
        ) } : {}),
        ...(cmd.mask === undefined ? {} : { mask: rasterImageLayerMask(cmd.mask, pr) }),
      });
      return;
    }
    case "pop-layer":
      out.push({ op: "pop-layer" });
      return;
    case "linear-gradient":
    case "radial-gradient":
    case "conic-gradient": {
      const rect = cmd.pattern?.area ?? cmd.rect;
      const x = Number(rect.x) * pr;
      const y = Number(rect.y) * pr;
      const w = Number(rect.width) * pr;
      const h = Number(rect.height) * pr;
      if (!inClip(x, y, w, h, clip) || cmd.stops.length === 0) return;
      const radius = cmd.pattern?.radius;
      out.push({ op: "quad", x, y, w, h, fragment: { kind: "css-gradient", command: cmd },
        ...(radius === undefined ? {} : { radius: radius * pr }) });
      return;
    }
  }
}
function translateBorder(
  cmd: Extract<PaintCmd, { op: "border" }>,
  out: DisplayCommand[],
  clip: ClipBounds,
  pr = 1,
): void {
  const { x, y, width, height } = cmd.rect;
  const triangles = cmd.radius ? undefined : borderTriangles(x * pr, y * pr, (x + width) * pr, (y + height) * pr, cmd.edges, pr);
  if (triangles !== undefined) {
    for (const triangle of triangles) {
      const left = Math.max(Math.floor(clip.left), Math.floor(Math.min(triangle.ax, triangle.bx, triangle.cx)));
      const top = Math.max(Math.floor(clip.top), Math.floor(Math.min(triangle.ay, triangle.by, triangle.cy)));
      const right = Math.min(Math.ceil(clip.right), Math.ceil(Math.max(triangle.ax, triangle.bx, triangle.cx)));
      const bottom = Math.min(Math.ceil(clip.bottom), Math.ceil(Math.max(triangle.ay, triangle.by, triangle.cy)));
      const w = right - left;
      const h = bottom - top;
      if (w <= 0 || h <= 0) continue;
      const mask = new Float64Array(w * h);
      for (let yy = 0; yy < h; yy += 1) {
        for (let xx = 0; xx < w; xx += 1) mask[yy * w + xx] = triangleCoverage(triangle, left + xx, top + yy);
      }
      out.push({ op: "quad", x: left, y: top, w, h, fragment: { kind: "coverage", width: w, height: h, mask, color: toGpu(triangle.side.color) } });
    }
    return;
  }
  const x0 = Math.round(Number(cmd.rect.x) * pr);
  const y0 = Math.round(Number(cmd.rect.y) * pr);
  const x1 = Math.round((Number(cmd.rect.x) + Number(cmd.rect.width)) * pr);
  const y1 = Math.round((Number(cmd.rect.y) + Number(cmd.rect.height)) * pr);
  if (!inClip(x0, y0, x1 - x0, y1 - y0, clip)) return;
  const top = Math.round(Number(cmd.edges.top.width) * pr);
  const right = Math.round(Number(cmd.edges.right.width) * pr);
  const bottom = Math.round(Number(cmd.edges.bottom.width) * pr);
  const left = Math.round(Number(cmd.edges.left.width) * pr);
  const radius = cmd.radius !== undefined ? Number(cmd.radius) * pr : 0;
  const edge = (drawn: boolean, color: Color, x: number, y: number, w: number, h: number): void => {
    if (!drawn || w <= 0 || h <= 0) return;
    if (color.a <= 0) return;
    if (!inClip(x, y, w, h, clip)) return;
    if (radius > 0) {
      // Rounded border ring: per-edge coverage = outer rrect minus inner
      // (padding-box) rrect, shaded through the existing coverage mechanism.
      const innerR = Math.max(0, radius - Math.max(top, right, bottom, left));
      const mask = new Float64Array(w * h);
      for (let yy = 0; yy < h; yy += 1) {
        for (let xx = 0; xx < w; xx += 1) {
          const sx = x + xx + 0.5;
          const sy = y + yy + 0.5;
          let cov = roundedCover(sx, sy, x0, y0, x1 - x0, y1 - y0, radius);
          if (innerR > 0) {
            cov *= 1 - roundedCover(sx, sy, x0 + left, y0 + top, x1 - x0 - left - right, y1 - y0 - top - bottom, innerR);
          }
          mask[yy * w + xx] = cov;
        }
      }
      out.push({ op: "quad", x, y, w, h, fragment: { kind: "coverage", width: w, height: h, mask, color: toGpu(color) } });
      return;
    }
    out.push({ op: "quad", x, y, w, h, fragment: { kind: "solid", color: toGpu(color) } });
  };
  edge(cmd.edges.top.style !== "none" && top > 0, cmd.edges.top.color, x0, y0, x1 - x0, top);
  edge(cmd.edges.bottom.style !== "none" && bottom > 0, cmd.edges.bottom.color, x0, y1 - bottom, x1 - x0, bottom);
  edge(cmd.edges.left.style !== "none" && left > 0, cmd.edges.left.color, x0, y0, left, y1 - y0);
  edge(cmd.edges.right.style !== "none" && right > 0, cmd.edges.right.color, x1 - right, y0, right, y1 - y0);
}

function translateText(
  cmd: TextCommand,
  out: DisplayCommand[],
  source: GlyphRasterSource,
  clip: ClipBounds,
  pr = 1,
): void {
  const bounds = rasterBoundsForCulling(cmd, source, pr);
  if (bounds !== null && !inClip(bounds.x * pr, bounds.y * pr, bounds.width * pr, bounds.height * pr, clip)) return;
  const color = toGpu(cmd.fill);
  visitTextRaster(cmd, source, pr, (r, x, y) => {
    if (!inClip(x, y, r.width, r.height, clip)) return;
    out.push({
      op: "quad",
      x,
      y,
      w: r.width,
      h: r.height,
      fragment: r.rgba === undefined
        ? { kind: "coverage", width: r.width, height: r.height, mask: r.coverage, color }
        : { kind: "image", width: r.width, height: r.height, rgba: r.rgba, opacity: cmd.fill.a },
    });
  });
}

function styledGlyph(r: GlyphRaster<Float64Array | Uint8Array>, bold: boolean, shift: number): GlyphRaster<Float64Array | Uint8Array> {
  const width = r.width + Number(bold) - shift;
  const length = width * r.height;
  const coverage = r.coverage.BYTES_PER_ELEMENT === 1 ? new Uint8Array(length) : new Float64Array(length);
  for (let y = 0; y < r.height; y++) {
    const source = y * r.width;
    const target = y * width + (shift ? syntheticItalicShift(y) - shift : 0);
    if (!bold) {
      coverage.set(r.coverage.subarray(source, source + r.width), target);
      continue;
    }
    let prior = 0;
    for (let x = 0; x < r.width; x++) {
      const value = Math.max(0, r.coverage[source + x] ?? 0);
      coverage[target + x] = Math.max(prior, value);
      prior = value;
    }
    coverage[target + r.width] = prior;
  }
  return { width, height: r.height, coverage, left: r.left + shift, top: r.top };
}

function visitTextRaster(
  cmd: TextCommand, source: GlyphRasterSource, pr: number, visit?: (raster: GlyphRaster<Float64Array | Uint8Array>, x: number, y: number) => void,
): Rect {
  const empty = { x: cmd.at.x, y: cmd.at.y, width: px(0), height: px(0) };
  const fontSize = Number(cmd.fontSize) * pr;
  if (fontSize <= 0 || cmd.fill.a <= 0 || cmd.glyphs.length === 0) return empty;
  const baseY = Number(cmd.at.y) * pr;
  const ascentPx = (cmd.ascentEm ?? source.ascentEm) * fontSize;
  const weight = cmd.fontWeight !== undefined ? Number(cmd.fontWeight) : 400;
  const checkBold = needsSyntheticBold(weight, undefined, cmd.synthesizeBold !== false);
  const checkItalic = needsSyntheticItalic(cmd.fontStyle, cmd.synthesizeStyle !== false);
  let left = Infinity;
  let top = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  for (const glyph of cmd.glyphs) {
    const cellX = (Number(cmd.at.x) + Number(glyph.offset.x)) * pr;
    const cellY = baseY + Number(glyph.offset.y) * pr;
    const origin = glyph.rotation === undefined ? undefined
      : rotatedGlyphOrigin(cellX, cellY, fontSize, ascentPx, glyph.advance * pr, glyph.rotation);
    // Real shaped (faceIndex, glyphId) — gid 0 is the face's own .notdef box.
    const options = origin === undefined
      ? { variations: glyph.variations, foreground: cmd.fill, palette: cmd.fontPalette, subpixelX: cellX - Math.round(cellX) }
      : { variations: glyph.variations, foreground: cmd.fill, palette: cmd.fontPalette };
    let r = source.rasterMask ? source.rasterMask(glyph.faceIndex, glyph.glyphId, fontSize, options)
      : source.raster(glyph.faceIndex, glyph.glyphId, fontSize, options);
    if (r.width === 0 || r.height === 0) continue;
    // Synthetic bold (RFC 0006): only when allowed AND the face lacks the weight.
    const bold = checkBold && r.rgba === undefined &&
      needsSyntheticBold(weight, source.faceWeight?.(glyph.faceIndex, glyph.variations), true);
    const italic = checkItalic && r.rgba === undefined && r.height > 1 &&
      source.faceItalic?.(glyph.faceIndex, glyph.variations) !== true;
    const shift = italic ? syntheticItalicShift(r.height - 1) : 0;
    if (!visit && glyph.rotation === undefined) {
      const x = Math.round(cellX + r.left + shift);
      const y = Math.round(cellY + ascentPx - r.top);
      left = Math.min(left, x);
      top = Math.min(top, y);
      right = Math.max(right, x + r.width + Number(bold) - shift);
      bottom = Math.max(bottom, y + r.height);
      continue;
    }
    if (bold || shift) r = styledGlyph(r, bold, shift);
    if (glyph.rotation !== undefined) r = rotateGlyphRaster(r, glyph.rotation);
    const x = Math.round((origin?.x ?? cellX) + r.left);
    const y = Math.round((origin?.y ?? cellY + ascentPx) - r.top);
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + r.width);
    bottom = Math.max(bottom, y + r.height);
    visit?.(r, x, y);
  }
  const bounds = left === Infinity ? empty : {
    x: px(left / pr), y: px(top / pr), width: px((right - left) / pr), height: px((bottom - top) / pr),
  };
  rasterTextBounds.set(cmd, { source, pixelRatio: pr, bounds });
  return bounds;
}
