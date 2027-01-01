/**
 * executor.ts — the full GPU compositor: it runs a {@link DisplayProgram} (the
 * flat command set PLUS compositing layers) on the GPU pipeline. Layers are
 * offscreen render targets; `pop-layer` applies the layer's CSS `filter` (real
 * separable box-blur + colour-matrix passes) and composites it onto the parent
 * with opacity and an affine transform (inverse-mapped bilinear sampling). This
 * is the self-developed software-GPU compositor — the same fixed-function +
 * programmable model a hardware GPU runs, in our own code.
 */
import { IDENTITY_MATRIX, invertMatrix, projectRect, px, type Matrix } from "@browser-engine/ir";
import {
  applyCommand,
  blendInto,
  clamp01,
  clipPixelCover,
  fillPixelRect,
  sampleLinearImage,
  type ClipRect,
  type GpuColor,
  type GpuCommand,
} from "./pipeline.js";
import { planLayerRaster, type RasterSpace } from "./layer-raster.js";
import type { GpuSurface, RetainedLayerSurface } from "./device.js";
import { applyImageLayerMask, type ImageLayerMask } from "./image-mask.js";

/** A 2D affine transform `[a,b,c,d,e,f]` (device-absolute). */
export type Matrix6 = Matrix;

export interface PushLayerCommand {
  readonly op: "push-layer";
  readonly opacity: number;
  readonly transform?: Matrix6;
  readonly filter?: string;
  readonly mask?: ImageLayerMask;
}
export interface PopLayerCommand {
  readonly op: "pop-layer";
}

/** A display command: a flat pipeline command or a compositing-layer command. */
export type DisplayCommand = GpuCommand | PushLayerCommand | PopLayerCommand;

/** A full display program (flat draws + clips + nested compositing layers). */
export interface DisplayProgram {
  readonly width: number;
  readonly height: number;
  readonly background: GpuColor;
  readonly commands: readonly DisplayCommand[];
}

interface RenderTarget extends RasterSpace {
  readonly buf: Uint8ClampedArray;
}

interface LayerFrame {
  readonly target: RenderTarget;
  readonly opacity: number;
  readonly transform: Matrix6 | null;
  readonly ownSpace: boolean;
  readonly filter: string | undefined;
  readonly mask: ImageLayerMask | undefined;
  readonly clipDepth: number;
  readonly ordinal: number;
  /** Union of every pixel rect written into `buf` so far. */
  readonly bounds: MutableRect;
}

/**
 * Run a full display program serially on the GPU pipeline; returns the surface.
 *
 * RFC 0039 partial repaint: `options.into` reuses a previous frame's pixel
 * buffer and `options.damage` restricts writes to that rect — every draw is
 * scissored through `clipStack[0]`, so pixels outside the damage rect retain
 * their previous content. Preconditions the caller must honour (the function
 * self-enforces them by falling back to a full clear):
 *  - `into` must be `w*h*4` bytes of the PREVIOUS program's output.
 *  - `damage` must cover every pixel that differs — the differ's union.
 * Layers carrying a `transform` or `filter` resample/write outside their own
 * content bounds, so their presence expands the damage rect to the full frame
 * UNLESS the layer was retained and its content/params are unchanged
 * (`reuseLayers` + `layerSurfaces`).
 */
export function renderProgram(
  program: DisplayProgram,
  options?: {
    readonly damage?: ClipRect;
    readonly into?: Uint8ClampedArray;
    readonly scratch?: Uint8ClampedArray;
    /** Per-push-layer reuse flags (from the display-list differ). */
    readonly reuseLayers?: readonly boolean[];
    /** Retained layer surfaces from the previous frame. */
    readonly layerSurfaces?: readonly (RetainedLayerSurface | null)[];
  },
): GpuSurface {
  const w = program.width;
  const h = program.height;
  const target = options?.into;
  const retainedArea = options?.damage && target?.length === w * h * 4 ? options.damage : undefined;
  const area = retainedArea ?? { x0: 0, y0: 0, x1: w, y1: h };
  let flat = true;
  let first = 0;
  let depth = 0;
  let background = program.background;
  for (let i = 0; i < program.commands.length; i++) {
    const command = program.commands[i]!;
    if (command.op === "push-layer" || command.op === "pop-layer") {
      flat = false;
      break;
    }
    if (command.op === "push-clip") depth++;
    else if (command.op === "pop-clip") depth = Math.max(0, depth - 1);
    else if (depth === 0 && command.op === "quad" && command.fragment.kind === "solid" &&
        command.fragment.color.a === 1 && !command.radius && !area.radius && !area.ew &&
        command.x <= area.x0 && command.y <= area.y0 &&
        command.x + command.w >= area.x1 && command.y + command.h >= area.y1) {
      background = command.fragment.color;
      first = i + 1;
    }
  }
  if (flat) {
    const pixels = retainedArea ? target! : !options?.damage && options?.scratch?.length === w * h * 4
      ? options.scratch : new Uint8ClampedArray(w * h * 4);
    fillRect(pixels, w, area, background);
    if (first < program.commands.length) {
      const clips = [area];
      for (let i = first; i < program.commands.length; i++) {
        applyCommand(pixels, w, 0, h, clips, program.commands[i] as GpuCommand);
      }
    }
    return { width: w, height: h, pixels, layers: [] };
  }
  let damage = options?.damage;
  if (damage !== undefined) {
    let ordinal = 0;
    for (const command of program.commands) {
      if (command.op !== "push-layer") continue;
      if (command.opacity <= 0) {
        ordinal += 1;
        continue;
      }
      const transformed =
        command.transform !== undefined && !isIdentity(command.transform);
      const filtered = command.filter !== undefined && command.filter !== "none";
      const cached = options?.layerSurfaces?.[ordinal];
      const reusable =
        options?.reuseLayers?.[ordinal] === true &&
        cached !== undefined &&
        cached !== null &&
        cached.viewportWidth === w &&
        cached.viewportHeight === h;
      if ((transformed || filtered) && !reusable) {
        damage = undefined;
        break;
      }
      ordinal += 1;
    }
  }
  const base =
    damage !== undefined &&
    options?.into !== undefined &&
    options.into.length === w * h * 4
      ? options.into
      : damage === undefined && options?.scratch?.length === w * h * 4
        ? options.scratch : new Uint8ClampedArray(w * h * 4);
  // Initialise the base target to the (opaque) background — inside the damage
  // rect only when retaining, everywhere on a fresh buffer.
  if (damage !== undefined && base === options?.into) {
    fillRect(base, w, damage, program.background);
  } else {
    fillPixelRect(base, w, 0, 0, 0, w, h, program.background);
  }

  const baseTarget: RenderTarget = {
    buf: base, width: w, height: h, origin: { x: 0, y: 0 }, scale: { x: 1, y: 1 },
  };
  const frames: LayerFrame[] = [];
  let available: Uint8ClampedArray | undefined;
  const clipStack: ClipRect[] = [
    damage !== undefined && base === options?.into
      ? damage
      : { x0: 0, y0: 0, x1: w, y1: h },
  ];
  const damageActive = base === options?.into && damage !== undefined;
  const current = (): RenderTarget => frames[frames.length - 1]?.target ?? baseTarget;
  const retained: (RetainedLayerSurface | null)[] = [];
  const contentBounds = layerContentBounds(program.commands);

  const composite = (
    source: RenderTarget,
    opacity: number,
    transform: Matrix6 | null,
    ownSpace: boolean,
    region: Rect,
  ): void => {
    const out = compositeLayer(
      current(),
      source,
      opacity,
      transform,
      region,
      ownSpace ? clipStack[clipStack.length - 1] : frames.length === 0 && damageActive ? damage : undefined,
    );
    const parent = frames[frames.length - 1];
    if (parent !== undefined && out !== null) includeRect(parent.bounds, out);
  };

  const popLayer = (): void => {
    const frame = frames.pop();
    if (frame === undefined) return;
    clipStack.length = frame.clipDepth;
    const { target, filter } = frame;
    const { buf, width, height, origin, scale } = target;
    const drawn = clampRect(frame.bounds, width, height);
    if (drawn !== null) {
      const region = filter === undefined
        ? drawn
        : growRect(
          drawn, filterSpread(filter, scale.x), filterSpread(filter, scale.y), width, height,
        );
      if (filter !== undefined) applyLayerFilter(buf, width, filter, region, scale.x, scale.y);
      if (frame.mask !== undefined) applyImageLayerMask(buf, width, region, frame.mask, origin.x, origin.y, scale.x, scale.y);
      if (frame.ownSpace || filter !== undefined) {
        retained[frame.ordinal] = {
          width, height, origin, scale, viewportWidth: w, viewportHeight: h,
          pixels: buf, region,
        };
      }
      composite(target, frame.opacity, frame.transform, frame.ownSpace, region);
      if (retained[frame.ordinal] !== undefined) return;
      clearRect(buf, width, region);
    }
    available = buf;
  };

  let layerOrdinal = 0;
  let skipDepth = 0;
  let reuseComposite: {
    surface: RetainedLayerSurface;
    opacity: number;
    transform: Matrix6 | null;
    ownSpace: boolean;
  } | null = null;

  for (const command of program.commands) {
    if (skipDepth > 0) {
      if (command.op === "push-layer") {
        skipDepth += 1;
        if (reuseComposite !== null && options?.reuseLayers?.[layerOrdinal] === true) {
          const cached = options.layerSurfaces?.[layerOrdinal];
          if (cached !== undefined && cached !== null) retained[layerOrdinal] = cached;
        }
        layerOrdinal += 1;
      } else if (command.op === "pop-layer") {
        skipDepth -= 1;
        if (skipDepth === 0 && reuseComposite !== null) {
          const { surface, opacity, transform, ownSpace } = reuseComposite;
          composite({ ...surface, buf: surface.pixels }, opacity, transform, ownSpace, surface.region);
          reuseComposite = null;
        }
      }
      continue;
    }
    if (command.op === "push-layer") {
      const ordinal = layerOrdinal;
      layerOrdinal += 1;
      if (command.opacity <= 0) {
        skipDepth = 1;
        continue;
      }
      const parent = current();
      const filter = command.filter !== undefined && command.filter !== "none" ? command.filter : undefined;
      const matrix = command.transform !== undefined && !isIdentity(command.transform) ? command.transform : null;
      const ownSpace = matrix !== null || filter !== undefined;
      const fullRaster = ownSpace
        ? planLayerRaster(parent, matrix ?? IDENTITY_MATRIX, w, h, filter === undefined ? 0 : filterSpread(filter, 1))
        : null;
      const raster = ownSpace
        ? compactLayerRaster(fullRaster, contentBounds[ordinal], filter)
        : { space: parent, transform: null };
      if (raster === null) {
        skipDepth = 1;
        continue;
      }
      const { space, transform } = raster;
      const { width, height, origin, scale } = space;
      const cached = options?.layerSurfaces?.[ordinal];
      const opacity = clamp01(command.opacity);
      if (
        options?.reuseLayers?.[ordinal] === true &&
        cached !== undefined &&
        cached !== null &&
        cached.viewportWidth === w &&
        cached.viewportHeight === h &&
        cached.width === width &&
        cached.height === height &&
        cached.origin.x === origin.x &&
        cached.origin.y === origin.y &&
        cached.scale.x === scale.x &&
        cached.scale.y === scale.y
      ) {
        retained[ordinal] = cached;
        reuseComposite = { surface: cached, opacity, transform, ownSpace };
        skipDepth = 1;
        continue;
      }
      const length = width * height * 4;
      const buf = available?.length === length ? available : new Uint8ClampedArray(length);
      if (buf === available) available = undefined;
      frames.push({
        target: { buf, width, height, origin, scale },
        opacity,
        transform,
        ownSpace,
        filter,
        mask: command.mask,
        clipDepth: clipStack.length,
        ordinal,
        bounds: { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity },
      });
      if (ownSpace) clipStack.push({ x0: 0, y0: 0, x1: width, y1: height });
    } else if (command.op === "pop-layer") {
      popLayer();
    } else {
      const top = frames[frames.length - 1];
      const target = current();
      const draw = top === undefined ? command : mapCommand(command, target);
      if (top !== undefined) {
        const touched = drawRect(draw, clipStack[clipStack.length - 1] as ClipRect);
        if (touched !== null) includeRect(top.bounds, touched);
      }
      applyCommand(target.buf, target.width, 0, target.height, clipStack, draw);
    }
  }
  while (frames.length > 0) popLayer();

  return { width: w, height: h, pixels: base, layers: retained };
}

function layerContentBounds(commands: readonly DisplayCommand[]): (Rect | null | undefined)[] {
  const bounds: (Rect | null | undefined)[] = [];
  const stack: { readonly index: number; readonly command: PushLayerCommand; readonly bounds: MutableRect; uncertain: boolean }[] = [];
  for (const command of commands) {
    if (command.op === "push-layer") {
      const index = bounds.length;
      bounds.push(undefined);
      stack.push({ index, command, bounds: { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity }, uncertain: false });
    } else if (command.op === "pop-layer") {
      const layer = stack.pop();
      if (layer === undefined) continue;
      const rect = layer.bounds;
      const empty = !(rect.x1 > rect.x0 && rect.y1 > rect.y0);
      bounds[layer.index] = layer.uncertain ? undefined : empty ? null : rect;
      const parent = stack.at(-1);
      if (parent === undefined || layer.command.opacity <= 0) continue;
      const transform = layer.command.transform;
      const filter = layer.command.filter;
      const ownSpace = transform !== undefined && !isIdentity(transform) || filter !== undefined && filter !== "none";
      if (layer.uncertain || ownSpace && !empty) parent.uncertain = true;
      else if (!empty) includeRect(parent.bounds, rect);
    } else {
      const layer = stack.at(-1);
      if (layer === undefined) continue;
      if (command.op === "clear") layer.uncertain = true;
      else if (command.op === "quad" && command.w > 0 && command.h > 0) {
        const rect = { x0: command.x, y0: command.y, x1: command.x + command.w, y1: command.y + command.h };
        if (Number.isFinite(rect.x0) && Number.isFinite(rect.y0) && Number.isFinite(rect.x1) && Number.isFinite(rect.y1)) includeRect(layer.bounds, rect);
        else layer.uncertain = true;
      }
    }
  }
  return bounds;
}

function compactLayerRaster(raster: ReturnType<typeof planLayerRaster>, content: Rect | null | undefined,
  filter: string | undefined): ReturnType<typeof planLayerRaster> {
  if (raster === null || content === null) return null;
  if (content === undefined) return raster;
  const { space, transform } = raster;
  const haloX = 2 + (filter === undefined ? 0 : filterSpread(filter, space.scale.x));
  const haloY = 2 + (filter === undefined ? 0 : filterSpread(filter, space.scale.y));
  const x0 = Math.max(0, Math.floor(content.x0 * space.scale.x + space.origin.x) - haloX);
  const y0 = Math.max(0, Math.floor(content.y0 * space.scale.y + space.origin.y) - haloY);
  const x1 = Math.min(space.width, Math.ceil(content.x1 * space.scale.x + space.origin.x) + haloX);
  const y1 = Math.min(space.height, Math.ceil(content.y1 * space.scale.y + space.origin.y) + haloY);
  if (x1 <= x0 || y1 <= y0) return null;
  if (x0 === 0 && y0 === 0 && x1 === space.width && y1 === space.height) return raster;
  const [a, b, c, d, e, f] = transform;
  return {
    space: { width: x1 - x0, height: y1 - y0, origin: { x: space.origin.x - x0, y: space.origin.y - y0 }, scale: space.scale },
    transform: [a, b, c, d, e + a * x0 + c * y0, f + b * x0 + d * y0],
  };
}

function mapCommand(command: GpuCommand, space: RasterSpace): GpuCommand {
  const { origin, scale } = space;
  if (command.op !== "quad" && command.op !== "push-clip") return command;
  if (origin.x === 0 && origin.y === 0 && scale.x === 1 && scale.y === 1) return command;
  const snapEdge = (value: number): number => {
    const exact = Math.round(value);
    return Math.abs(value - exact) < 1e-7 ? exact : value;
  };
  const x = snapEdge(command.x * scale.x + origin.x);
  const y = snapEdge(command.y * scale.y + origin.y);
  const right = snapEdge((command.x + command.w) * scale.x + origin.x);
  const bottom = snapEdge((command.y + command.h) * scale.y + origin.y);
  return {
    ...command,
    x,
    y,
    w: right - x,
    h: bottom - y,
    ...(command.radius === undefined ? {} : {
      radius: command.radius * scale.x,
      radiusY: (command.radiusY ?? command.radius) * scale.y,
    }),
    ...(command.op !== "push-clip" || command.ex === undefined ? {} : { ex: command.ex * scale.x + origin.x }),
    ...(command.op !== "push-clip" || command.ey === undefined ? {} : { ey: command.ey * scale.y + origin.y }),
    ...(command.op !== "push-clip" || command.ew === undefined ? {} : { ew: command.ew * scale.x }),
    ...(command.op !== "push-clip" || command.eh === undefined ? {} : { eh: command.eh * scale.y }),
  };
}

interface Rect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
}

interface MutableRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
}

/** The pixel rect a flat command can write to (before rounded-corner coverage). */
function drawRect(command: GpuCommand, clip: ClipRect): Rect | null {
  if (command.op === "clear") return { x0: clip.x0, y0: clip.y0, x1: clip.x1, y1: clip.y1 };
  if (command.op === "quad") {
    return {
      x0: Math.max(clip.x0, Math.floor(command.x)),
      y0: Math.max(clip.y0, Math.floor(command.y)),
      x1: Math.min(clip.x1, Math.ceil(command.x + command.w)),
      y1: Math.min(clip.y1, Math.ceil(command.y + command.h)),
    };
  }
  return null;
}

function includeRect(into: MutableRect, r: Rect): void {
  if (r.x1 <= r.x0 || r.y1 <= r.y0) return;
  into.x0 = Math.min(into.x0, r.x0);
  into.y0 = Math.min(into.y0, r.y0);
  into.x1 = Math.max(into.x1, r.x1);
  into.y1 = Math.max(into.y1, r.y1);
}

function clampRect(r: Rect, w: number, h: number): Rect | null {
  const x0 = Math.max(0, Math.floor(r.x0));
  const y0 = Math.max(0, Math.floor(r.y0));
  const x1 = Math.min(w, Math.ceil(r.x1));
  const y1 = Math.min(h, Math.ceil(r.y1));
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}

function growRect(r: Rect, spreadX: number, spreadY: number, w: number, h: number): Rect {
  return {
    x0: Math.max(0, r.x0 - spreadX),
    y0: Math.max(0, r.y0 - spreadY),
    x1: Math.min(w, r.x1 + spreadX),
    y1: Math.min(h, r.y1 + spreadY),
  };
}

function clearRect(buf: Uint8ClampedArray, w: number, r: Rect): void {
  for (let y = r.y0; y < r.y1; y += 1) buf.fill(0, (y * w + r.x0) * 4, (y * w + r.x1) * 4);
}

/**
 * How far a filter chain can spread content beyond what was drawn. Each
 * `blur(r)` is three box passes of radius `round(r)`, so it reaches `3r`; the
 * extra pixel keeps the region border transparent so edge clamping inside the
 * region matches clamping against the full canvas.
 */
export function filterSpread(filter: string, scale: number): number {
  const re = /blur\(([^)]*)\)/g;
  let spread = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(filter.toLowerCase())) !== null) {
    const r = Number.parseFloat((m[1] ?? "").trim().replace(/px$/, ""));
    if (Number.isFinite(r) && r > 0) spread += 3 * Math.round(r * scale) + 1;
  }
  return spread;
}

/** Clear `clip` to the opaque background (row-wise memset for a rect). */
function fillRect(buf: Uint8ClampedArray, w: number, clip: ClipRect, color: GpuColor): void {
  const x0 = Math.max(0, Math.floor(clip.x0));
  const y0 = Math.max(0, Math.floor(clip.y0));
  const x1 = Math.min(w, Math.ceil(clip.x1));
  const y1 = Math.min(buf.length / (w * 4), Math.ceil(clip.y1));
  fillPixelRect(buf, w, 0, x0, y0, x1, y1, color);
}

function isIdentity(m: Matrix6): boolean {
  return m[0] === 1 && m[1] === 0 && m[2] === 0 && m[3] === 1 && m[4] === 0 && m[5] === 0;
}

/**
 * Composite an offscreen layer onto `dest` (opacity + optional affine
 * transform), touching only `region`. Returns the rect actually written, so a
 * parent layer can extend its own drawn bounds to cover it. `damage`, when set,
 * further clips every write.
 */
function compositeLayer(
  dest: RenderTarget,
  source: RenderTarget,
  opacity: number,
  transform: Matrix6 | null,
  region: Rect,
  clip?: ClipRect,
): Rect | null {
  if (opacity <= 0) return null;
  const { width, height, buf } = source;
  const shapedClip = clip !== undefined && ((clip.radius ?? 0) > 0 || (clip.ew ?? 0) > 0) ? clip : undefined;
  const translation = transform === null || (
    transform[0] === 1 && transform[1] === 0 && transform[2] === 0 && transform[3] === 1 &&
    Number.isInteger(transform[4]) && Number.isInteger(transform[5])
  );
  if (translation) {
    const tx = transform?.[4] ?? 0;
    const ty = transform?.[5] ?? 0;
    const area = intersectRect(clampRect({
      x0: region.x0 + tx, y0: region.y0 + ty, x1: region.x1 + tx, y1: region.y1 + ty,
    }, dest.width, dest.height), clip);
    if (area === null) return null;
    for (let y = area.y0; y < area.y1; y += 1) {
      const sourceRow = (y - ty) * width - tx;
      const destRow = y * dest.width;
      for (let x = area.x0; x < area.x1; x += 1) {
        const i = (sourceRow + x) * 4;
        const alpha = buf[i + 3]!;
        if (alpha === 0) continue;
        const cover = shapedClip === undefined ? 1 : clipPixelCover(shapedClip, x, y);
        if (cover === 0) continue;
        const j = (destRow + x) * 4;
        if (alpha === 255 && opacity === 1 && cover === 1) {
          dest.buf[j] = buf[i]!;
          dest.buf[j + 1] = buf[i + 1]!;
          dest.buf[j + 2] = buf[i + 2]!;
          dest.buf[j + 3] = 255;
        } else {
          blendInto(dest.buf, j, { r: buf[i]!, g: buf[i + 1]!, b: buf[i + 2]!, a: alpha / 255 * opacity * cover });
        }
      }
    }
    return area;
  }
  const inv = invertMatrix(transform);
  if (inv === null) return null;
  const mapped = projectRect({
    x: px(region.x0 - 1), y: px(region.y0 - 1),
    width: px(region.x1 - region.x0 + 2), height: px(region.y1 - region.y0 + 2),
  }, 0, 0, transform);
  const scope = intersectRect(clampRect({
    x0: mapped.x, y0: mapped.y, x1: mapped.x + mapped.width, y1: mapped.y + mapped.height,
  }, dest.width, dest.height), clip);
  if (scope === null) return null;
  const [ia, ib, ic, id, ie, iff] = inv;
  for (let y = scope.y0; y < scope.y1; y += 1) {
    const sy = y + 0.5;
    for (let x = scope.x0; x < scope.x1; x += 1) {
      const sx = x + 0.5;
      const u = ia * sx + ic * sy + ie;
      const v = ib * sx + id * sy + iff;
      if (u < 0 || v < 0 || u >= width || v >= height) continue;
      const cover = shapedClip === undefined ? 1 : clipPixelCover(shapedClip, x, y);
      if (cover === 0) continue;
      const sample = sampleLinearImage(buf, width, height, u / width, v / height);
      if (sample.a <= 0) continue;
      blendInto(dest.buf, (y * dest.width + x) * 4, { ...sample, a: sample.a * opacity * cover });
    }
  }
  return scope;
}

function intersectRect(a: Rect | null, b: Rect | undefined): Rect | null {
  if (a === null) return null;
  if (b === undefined) return a;
  const x0 = Math.max(a.x0, b.x0);
  const y0 = Math.max(a.y0, b.y0);
  const x1 = Math.min(a.x1, b.x1);
  const y1 = Math.min(a.y1, b.y1);
  return x1 > x0 && y1 > y0 ? { x0, y0, x1, y1 } : null;
}

// ---- filters (real software passes) ---------------------------------------

export function applyLayerFilter(buf: Uint8ClampedArray, w: number, filter: string, region: Rect, scaleX: number, scaleY: number): void {
  const re = /([a-z-]+)\(([^)]*)\)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(filter.toLowerCase())) !== null) {
    const fn = m[1] as string;
    const arg = (m[2] ?? "").trim();
    if (fn === "blur") {
      const r = Number.parseFloat(arg.replace(/px$/, ""));
      if (Number.isFinite(r) && r > 0) boxBlur(buf, w, Math.round(r * scaleX), Math.round(r * scaleY), region);
    } else {
      const amt = parseAmount(arg);
      const op = colorOp(fn, amt);
      if (op !== null) {
        for (let y = region.y0; y < region.y1; y += 1) {
          for (let x = region.x0; x < region.x1; x += 1) {
            const i = (y * w + x) * 4;
            if ((buf[i + 3] as number) === 0) continue;
            const [r, g, b, a] = op(buf[i] as number, buf[i + 1] as number, buf[i + 2] as number, (buf[i + 3] as number) / 255);
            buf[i] = r;
            buf[i + 1] = g;
            buf[i + 2] = b;
            buf[i + 3] = a * 255;
          }
        }
      }
    }
  }
}

function parseAmount(arg: string): number {
  if (arg === "") return 1;
  if (arg.endsWith("%")) return Number.parseFloat(arg) / 100;
  const n = Number.parseFloat(arg);
  return Number.isFinite(n) ? n : 1;
}

type ColorOp = (r: number, g: number, b: number, a: number) => readonly [number, number, number, number];

function colorOp(fn: string, amt: number): ColorOp | null {
  switch (fn) {
    case "grayscale": {
      const t = Math.min(1, amt);
      return (r, g, b, a) => {
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return [r + (l - r) * t, g + (l - g) * t, b + (l - b) * t, a];
      };
    }
    case "invert": {
      const t = Math.min(1, amt);
      return (r, g, b, a) => [r + (255 - 2 * r) * t, g + (255 - 2 * g) * t, b + (255 - 2 * b) * t, a];
    }
    case "brightness":
      return (r, g, b, a) => [r * amt, g * amt, b * amt, a];
    case "contrast": {
      const off = 128 * (1 - amt);
      return (r, g, b, a) => [r * amt + off, g * amt + off, b * amt + off, a];
    }
    case "saturate":
      return (r, g, b, a) => {
        const l = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        return [l + (r - l) * amt, l + (g - l) * amt, l + (b - l) * amt, a];
      };
    case "opacity":
      return (r, g, b, a) => [r, g, b, a * Math.min(1, amt)];
    case "sepia": {
      const t = Math.min(1, amt);
      return (r, g, b, a) => {
        const sr = 0.393 * r + 0.769 * g + 0.189 * b;
        const sg = 0.349 * r + 0.686 * g + 0.168 * b;
        const sb = 0.272 * r + 0.534 * g + 0.131 * b;
        return [r + (sr - r) * t, g + (sg - g) * t, b + (sb - b) * t, a];
      };
    }
    default:
      return null;
  }
}

function blurAxis(length: number, start: number, end: number, radius: number): Float64Array {
  let line = new Float64Array(length);
  line.fill(1, start, end + 1);
  if (!radius) return line;
  let next = new Float64Array(length);
  const win = 2 * radius + 1;
  for (let pass = 0; pass < 3; pass += 1) {
    let sum = (radius + 1) * line[0]! + Math.max(0, radius - length + 1) * line[length - 1]!;
    for (let k = 1; k <= Math.min(radius, length - 1); k += 1) sum += line[k]!;
    for (let i = 0; i < length; i += 1) {
      next[i] = sum / win;
      sum += line[Math.min(length - 1, i + radius + 1)]! - line[Math.max(0, i - radius)]!;
    }
    [line, next] = [next, line];
  }
  return line;
}

function blurSolid(buf: Uint8ClampedArray, w: number, rx: number, ry: number, region: Rect): boolean {
  const width = region.x1 - region.x0;
  const height = region.y1 - region.y0;
  let left = width, right = -1, top = height, bottom = -1;
  let r = 0, g = 0, b = 0, opacity = 0, count = 0;
  let uniform = true;
  for (let y = 0; y < height; y += 1) {
    let p = ((region.y0 + y) * w + region.x0) * 4;
    for (let x = 0; x < width; x += 1, p += 4) {
      const a = buf[p + 3]!;
      if (!a) continue;
      if (!count) {
        r = buf[p]!;
        g = buf[p + 1]!;
        b = buf[p + 2]!;
        opacity = a;
        top = y;
      } else if (buf[p] !== r || buf[p + 1] !== g || buf[p + 2] !== b) return false;
      if (a !== opacity) uniform = false;
      left = Math.min(left, x);
      right = Math.max(right, x);
      bottom = y;
      count += 1;
    }
  }
  if (!count) {
    clearRect(buf, w, region);
    return true;
  }
  const rectangular = uniform && count === (right - left + 1) * (bottom - top + 1);
  const alpha = rectangular ? undefined : new Float64Array(width * height);
  let horizontal: Float64Array | undefined;
  let vertical: Float64Array | undefined;
  if (alpha) {
    const tmp = new Float64Array(alpha.length);
    const columns = new Float64Array(width);
    for (let y = 0; y < height; y += 1) {
      let p = ((region.y0 + y) * w + region.x0) * 4;
      for (let x = 0; x < width; x += 1, p += 4) alpha[y * width + x] = buf[p + 3]! / 255;
    }
    for (let pass = 0; pass < 3; pass += 1) blurPass(alpha, tmp, columns, width, height, rx, ry);
  } else {
    horizontal = blurAxis(width, left, right, rx);
    vertical = blurAxis(height, top, bottom, ry);
  }
  for (let y = 0; y < height; y += 1) {
    let p = ((region.y0 + y) * w + region.x0) * 4;
    const weight = vertical ? vertical[y]! * opacity : 0;
    for (let x = 0; x < width; x += 1, p += 4) {
      const a = alpha ? alpha[y * width + x]! * 255 : horizontal![x]! * weight;
      buf[p] = a > 0 ? r : 0;
      buf[p + 1] = a > 0 ? g : 0;
      buf[p + 2] = a > 0 ? b : 0;
      buf[p + 3] = a;
    }
  }
  return true;
}

function boxBlur(buf: Uint8ClampedArray, w: number, radiusX: number, radiusY: number, region: Rect): void {
  const rw = region.x1 - region.x0;
  const rh = region.y1 - region.y0;
  if (rw <= 0 || rh <= 0) return;
  if (blurSolid(buf, w, radiusX, radiusY, region)) return;
  const n = rw * rh;
  const alpha = new Float64Array(n);
  const channel = new Float64Array(n);
  const scratch = new Float64Array(n);
  const columns = new Float64Array(rw);
  for (let y = 0; y < rh; y += 1) {
    let pixel = ((region.y0 + y) * w + region.x0) * 4;
    for (let x = 0; x < rw; x += 1, pixel += 4) alpha[y * rw + x] = buf[pixel + 3]! / 255;
  }
  for (let pass = 0; pass < 3; pass += 1) blurPass(alpha, scratch, columns, rw, rh, radiusX, radiusY);
  for (let color = 0; color < 3; color += 1) {
    for (let y = 0; y < rh; y += 1) {
      let pixel = ((region.y0 + y) * w + region.x0) * 4;
      for (let x = 0; x < rw; x += 1, pixel += 4) channel[y * rw + x] = buf[pixel + color]! * (buf[pixel + 3]! / 255);
    }
    for (let pass = 0; pass < 3; pass += 1) blurPass(channel, scratch, columns, rw, rh, radiusX, radiusY);
    for (let y = 0; y < rh; y += 1) {
      let pixel = ((region.y0 + y) * w + region.x0) * 4;
      for (let x = 0; x < rw; x += 1, pixel += 4) {
        const i = y * rw + x;
        const a = alpha[i]!;
        buf[pixel + color] = a > 0 ? channel[i]! / a : 0;
      }
    }
  }
  for (let y = 0; y < rh; y += 1) {
    let pixel = ((region.y0 + y) * w + region.x0) * 4;
    for (let x = 0; x < rw; x += 1, pixel += 4) buf[pixel + 3] = alpha[y * rw + x]! * 255;
  }
}

function blurPass(chan: Float64Array, tmp: Float64Array, columns: Float64Array,
  w: number, h: number, radiusX: number, radiusY: number): void {
  const winX = 2 * radiusX + 1;
  const winY = 2 * radiusY + 1;
  const cl = (i: number, size: number): number => (i < 0 ? 0 : i >= size ? size - 1 : i);
  const initialX = Math.min(radiusX, w - 1);
  const initialY = Math.min(radiusY, h - 1);
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    let sum = (radiusX + 1) * chan[row]! + Math.max(0, radiusX - w + 1) * chan[row + w - 1]!;
    for (let k = 1; k <= initialX; k += 1) sum += chan[row + k]!;
    for (let x = 0; x < w; x += 1) {
      tmp[row + x] = sum / winX;
      sum += chan[row + cl(x + radiusX + 1, w)]! - chan[row + cl(x - radiusX, w)]!;
    }
  }
  const lastRow = (h - 1) * w;
  const tail = Math.max(0, radiusY - h + 1);
  for (let x = 0; x < w; x += 1) columns[x] = (radiusY + 1) * tmp[x]! + tail * tmp[lastRow + x]!;
  for (let k = 1; k <= initialY; k += 1) {
    const row = k * w;
    for (let x = 0; x < w; x += 1) columns[x] = columns[x]! + tmp[row + x]!;
  }
  for (let y = 0; y < h; y += 1) {
    const row = y * w;
    const added = cl(y + radiusY + 1, h) * w;
    const removed = cl(y - radiusY, h) * w;
    for (let x = 0; x < w; x += 1) {
      chan[row + x] = columns[x]! / winY;
      columns[x] = columns[x]! + (tmp[added + x]! - tmp[removed + x]!);
    }
  }
}
