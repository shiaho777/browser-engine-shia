/**
 * pipeline.ts — the GPU render-pipeline model + its core rasterizer.
 *
 * A real GPU pipeline, expressed the way GPUs work:
 *   - a serializable **command buffer** — clear / quad / clip — the thing a host
 *     records and submits to a device;
 *   - **fragment shaders as DATA** ({@link Fragment}): solid, linear-gradient,
 *     `coverage` (an alpha mask × colour — how text glyphs shade) and `image`
 *     (a sampled RGBA source) — programs, not host closures, so they cross a
 *     `worker_threads` (or device) boundary exactly as real shaders do;
 *   - **tiled scan-conversion** + fixed-function source-over blend, with a clip
 *     stack — the programmable-shade / fixed-blend split of a GPU.
 *
 * {@link renderBand} rasterizes a horizontal BAND `[y0, y1)`; bands are disjoint
 * and self-contained, so the SAME function drives the serial device and the
 * multi-core (`worker_threads`) device — one band per core — with identical
 * output. {@link applyCommand} is the per-command kernel both share.
 */

import { createGradientSampler, type GradientCommand, type ImageSampling, type ImageTileCommand } from "@browser-engine/ir";

const byteCoverage = Float64Array.from({ length: 256 }, (_, index) => index / 255);

/** A straight-alpha colour: 8-bit RGB, `a` in 0..1. */
export interface GpuColor {
  readonly r: number;
  readonly g: number;
  readonly b: number;
  readonly a: number;
}

/** A fragment-shader program, expressed as serializable DATA (not a closure). */
interface ImageFragment {
  readonly kind: "image";
  readonly width: number;
  readonly height: number;
  readonly rgba: Uint8ClampedArray;
  readonly opacity?: number;
  readonly sampling?: ImageSampling;
}

interface ImageTileFragment {
  readonly kind: "image-tile";
  readonly image: ImageFragment;
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly stepX: number;
  readonly stepY: number;
  readonly repeatX: boolean;
  readonly repeatY: boolean;
}

export type Fragment =
  | { readonly kind: "solid"; readonly color: GpuColor }
  | { readonly kind: "clear" }
  | {
      readonly kind: "linear-gradient";
      readonly from: GpuColor;
      readonly to: GpuColor;
      readonly axis: "x" | "y";
    }
  | { readonly kind: "css-gradient"; readonly command: GradientCommand }
  | {
      /** A coverage mask (e.g. a rasterized glyph) modulated by `color`. */
      readonly kind: "coverage";
      readonly width: number;
      readonly height: number;
      readonly mask: Float64Array | Uint8Array;
      readonly color: GpuColor;
    }
  | ImageFragment
  | ImageTileFragment;

/** Clear the whole target to a colour. */
export interface ClearCommand {
  readonly op: "clear";
  readonly color: GpuColor;
}

/** Draw an axis-aligned quad, shaded per fragment, blended source-over, clipped. */
export interface QuadCommand {
  readonly op: "quad";
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly fragment: Fragment;
  readonly radius?: number;
  readonly radiusY?: number;
}

/** Intersect the clip rect with this rectangle for subsequent draws. */
export interface PushClipCommand {
  readonly op: "push-clip";
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly radius?: number;
  readonly radiusY?: number;
  readonly ex?: number;
  readonly ey?: number;
  readonly ew?: number;
  readonly eh?: number;
}

/** Restore the clip to before the matching push-clip. */
export interface PopClipCommand {
  readonly op: "pop-clip";
}

export type GpuCommand = ClearCommand | QuadCommand | PushClipCommand | PopClipCommand;

/** A recorded, submittable command buffer (fully serializable). */
export interface CommandBuffer {
  readonly width: number;
  readonly height: number;
  readonly commands: readonly GpuCommand[];
}

/** A half-open integer clip rectangle. */
export interface ClipRect {
  readonly x0: number;
  readonly y0: number;
  readonly x1: number;
  readonly y1: number;
  readonly radius?: number;
  readonly radiusY?: number;
  readonly rx?: number;
  readonly ry?: number;
  readonly rw?: number;
  readonly rh?: number;
  readonly ex?: number;
  readonly ey?: number;
  readonly ew?: number;
  readonly eh?: number;
}

export function sampleLinearImage(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  u: number,
  v: number,
): GpuColor {
  const x = Math.max(0, Math.min(width - 1, u * width - 0.5));
  const y = Math.max(0, Math.min(height - 1, v * height - 0.5));
  const left = Math.floor(x);
  const top = Math.floor(y);
  const fx = x - left;
  const fy = y - top;
  const a = (top * width + left) * 4;
  const b = left + 1 < width ? a + 4 : a;
  const c = top + 1 < height ? a + width * 4 : a;
  const d = c + b - a;
  const wx0 = 1 - fx;
  const wy0 = 1 - fy;
  const w0 = wx0 * wy0;
  const w1 = fx * wy0;
  const w2 = wx0 * fy;
  const w3 = fx * fy;
  const a0 = rgba[a + 3] ?? 0;
  const a1 = rgba[b + 3] ?? 0;
  const a2 = rgba[c + 3] ?? 0;
  const a3 = rgba[d + 3] ?? 0;
  if (a0 === 255 && a1 === 255 && a2 === 255 && a3 === 255) {
    return {
      r: rgba[a]! * w0 + rgba[b]! * w1 + rgba[c]! * w2 + rgba[d]! * w3,
      g: rgba[a + 1]! * w0 + rgba[b + 1]! * w1 + rgba[c + 1]! * w2 + rgba[d + 1]! * w3,
      b: rgba[a + 2]! * w0 + rgba[b + 2]! * w1 + rgba[c + 2]! * w2 + rgba[d + 2]! * w3,
      a: 1,
    };
  }
  const p0 = a0 * w0;
  const p1 = a1 * w1;
  const p2 = a2 * w2;
  const p3 = a3 * w3;
  const alpha = p0 + p1 + p2 + p3;
  if (!(alpha > 0)) return { r: 0, g: 0, b: 0, a: 0 };
  return {
    r: (rgba[a]! * p0 + rgba[b]! * p1 + rgba[c]! * p2 + rgba[d]! * p3) / alpha,
    g: (rgba[a + 1]! * p0 + rgba[b + 1]! * p1 + rgba[c + 1]! * p2 + rgba[d + 1]! * p3) / alpha,
    b: (rgba[a + 2]! * p0 + rgba[b + 2]! * p1 + rgba[c + 2]! * p2 + rgba[d + 2]! * p3) / alpha,
    a: alpha / 255,
  };
}

export function nearestTexelIndex(pixel: number, size: number, tieToPrevious: boolean): number {
  const index = tieToPrevious ? Math.ceil(pixel) - 1 : Math.floor(pixel);
  return Math.min(size - 1, Math.max(0, index));
}

const TRANSPARENT: GpuColor = { r: 0, g: 0, b: 0, a: 0 };

export function tileImageFragment(command: ImageTileCommand, ratio = 1): ImageTileFragment {
  const { area, origin, step, tile, repeatX, repeatY, src, sampling } = command;
  return {
    kind: "image-tile",
    image: { kind: "image", width: src.width, height: src.height, rgba: src.pixels, ...(sampling === undefined ? {} : { sampling }) },
    left: (area.x - origin.x) * ratio, top: (area.y - origin.y) * ratio,
    width: area.width * ratio, height: area.height * ratio,
    tileWidth: tile.width * ratio, tileHeight: tile.height * ratio,
    stepX: Math.max(1, step.x * ratio), stepY: Math.max(1, step.y * ratio), repeatX, repeatY,
  };
}

function sampleImageTile(fragment: ImageTileFragment, u: number, v: number): GpuColor {
  const { image, tileWidth, tileHeight, stepX, stepY, repeatX, repeatY } = fragment;
  if (!(u >= 0 && u < 1 && v >= 0 && v < 1 && image.width > 0 && image.height > 0)) return TRANSPARENT;
  const dx = fragment.left + u * fragment.width;
  const dy = fragment.top + v * fragment.height;
  const x = repeatX ? dx - Math.floor(dx / stepX) * stepX : dx;
  const y = repeatY ? dy - Math.floor(dy / stepY) * stepY : dy;
  if (!(x >= 0 && x < tileWidth && y >= 0 && y < tileHeight)) return TRANSPARENT;
  const lastX = repeatX ? Math.ceil((tileWidth - x) / stepX) - 1 : 0;
  const lastY = repeatY ? Math.ceil((tileHeight - y) / stepY) - 1 : 0;
  if (lastX === 0 && lastY === 0) return shade(image, x / tileWidth, y / tileHeight);
  if (!Number.isSafeInteger(lastX) || !Number.isSafeInteger(lastY)) return TRANSPARENT;
  let r = 0;
  let g = 0;
  let b = 0;
  let alpha = 0;
  for (let j = lastY; j >= 0; j -= 1) {
    for (let i = lastX; i >= 0; i -= 1) {
      const sample = shade(image, (x + i * stepX) / tileWidth, (y + j * stepY) / tileHeight);
      const keep = 1 - sample.a;
      r = sample.r * sample.a + r * keep;
      g = sample.g * sample.a + g * keep;
      b = sample.b * sample.a + b * keep;
      alpha = sample.a + alpha * keep;
    }
  }
  return alpha > 0 ? { r: r / alpha, g: g / alpha, b: b / alpha, a: alpha } : TRANSPARENT;
}

/** Evaluate a fragment shader at local quad coordinates `(u, v)` in `[0,1]`. */
export function shade(fragment: Fragment, u: number, v: number): GpuColor {
  switch (fragment.kind) {
    case "clear":
      return { r: 0, g: 0, b: 0, a: 0 };
    case "solid":
      return fragment.color;
    case "linear-gradient": {
      const t = fragment.axis === "x" ? u : v;
      const { from, to } = fragment;
      return {
        r: from.r + (to.r - from.r) * t,
        g: from.g + (to.g - from.g) * t,
        b: from.b + (to.b - from.b) * t,
        a: from.a + (to.a - from.a) * t,
      };
    }
    case "css-gradient": {
      const rect = fragment.command.pattern?.area ?? fragment.command.rect;
      return createGradientSampler(fragment.command)(rect.x + u * rect.width, rect.y + v * rect.height);
    }
    case "coverage": {
      const cx = Math.min(fragment.width - 1, Math.max(0, Math.floor(u * fragment.width)));
      const cy = Math.min(fragment.height - 1, Math.max(0, Math.floor(v * fragment.height)));
      const sample = fragment.mask[cy * fragment.width + cx] ?? 0;
      const cov = fragment.mask.BYTES_PER_ELEMENT === 1 ? byteCoverage[sample]! : sample;
      const c = fragment.color;
      return { r: c.r, g: c.g, b: c.b, a: c.a * cov };
    }
    case "image-tile":
      return sampleImageTile(fragment, u, v);
    case "image": {
      if (fragment.sampling === "linear") {
        const color = sampleLinearImage(fragment.rgba, fragment.width, fragment.height, u, v);
        return fragment.opacity === undefined ? color : { ...color, a: color.a * fragment.opacity };
      }
      const tieToPrevious = fragment.sampling === "nearest";
      const ix = nearestTexelIndex(u * fragment.width, fragment.width, tieToPrevious);
      const iy = nearestTexelIndex(v * fragment.height, fragment.height, tieToPrevious);
      const i = (iy * fragment.width + ix) * 4;
      return {
        r: fragment.rgba[i] ?? 0,
        g: fragment.rgba[i + 1] ?? 0,
        b: fragment.rgba[i + 2] ?? 0,
        a: (fragment.rgba[i + 3] ?? 0) / 255 * (fragment.opacity ?? 1),
      };
    }
  }
}

/**
 * Rasterize rows `[y0, y1)` of `cmd` into a fresh RGBA buffer of size
 * `width × (y1 - y0)` (band-local; buffer row 0 is `y0`). Pure + self-contained
 * — the parallel unit of work.
 */
export function renderBand(cmd: CommandBuffer, y0: number, y1: number, scratch?: Uint8ClampedArray): Uint8ClampedArray {
  const w = cmd.width;
  const rows = Math.max(0, y1 - y0);
  const length = w * rows * 4;
  const buf = scratch && scratch.length >= length
    ? scratch.length === length ? scratch : scratch.subarray(0, length)
    : new Uint8ClampedArray(length);
  if (scratch && cmd.commands[0]?.op !== "clear") buf.fill(0);
  const clipStack: ClipRect[] = [{ x0: 0, y0, x1: w, y1 }];
  for (const command of cmd.commands) {
    if (command.op === "quad" && (command.y >= y1 || command.y + command.h <= y0)) continue;
    applyCommand(buf, w, y0, y1, clipStack, command);
  }
  return buf;
}

/** Apply ONE command to a band buffer, honouring the clip stack. The kernel
 * shared by the serial device, the parallel workers, and the layer executor. */
export function roundedCover(
  px: number,
  py: number,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  radiusY = radius,
): number {
  if (!(radius > 0 && radiusY > 0 && w > 0 && h > 0)) return 1;
  const factor = Math.min(1, w / (2 * radius), h / (2 * radiusY));
  const rx = radius * factor;
  const ry = radiusY * factor;
  const lx = px - x;
  const ly = py - y;
  if (lx < 0 || ly < 0 || lx > w || ly > h) return 0;
  const dx = Math.max(rx - lx, lx - (w - rx));
  const dy = Math.max(ry - ly, ly - (h - ry));
  if (dx <= 0 || dy <= 0) return 1;
  if (rx === ry) return clamp01(rx + 0.5 - Math.sqrt(dx * dx + dy * dy));
  const nx = dx / rx;
  const ny = dy / ry;
  const distance = Math.hypot(nx, ny);
  return clamp01(0.5 + (1 - distance) * distance / Math.hypot(nx / rx, ny / ry));
}

export function clipPixelCover(clip: ClipRect, px: number, py: number): number {
  if (px < clip.x0 || px >= clip.x1 || py < clip.y0 || py >= clip.y1) return 0;
  if (clip.ew !== undefined && clip.ew > 0 && clip.eh !== undefined && clip.eh > 0) {
    const ex = clip.ex ?? 0;
    const ey = clip.ey ?? 0;
    if (px + 0.5 >= ex && px + 0.5 < ex + clip.ew && py + 0.5 >= ey && py + 0.5 < ey + clip.eh) return 0;
  }
  const r = clip.radius ?? 0;
  if (!(r > 0)) return 1;
  const rx = clip.rx ?? clip.x0;
  const ry = clip.ry ?? clip.y0;
  const rw = clip.rw ?? clip.x1 - clip.x0;
  const rh = clip.rh ?? clip.y1 - clip.y0;
  return roundedCover(px + 0.5, py + 0.5, rx, ry, rw, rh, r, clip.radiusY);
}

const colorBytes = new Uint8ClampedArray(4);
const colorWord = new Uint32Array(colorBytes.buffer);

function packedColor(r: number, g: number, b: number, alpha: number): number {
  colorBytes[0] = r;
  colorBytes[1] = g;
  colorBytes[2] = b;
  colorBytes[3] = alpha;
  return colorWord[0]!;
}

export function fillPixelRect(buf: Uint8ClampedArray, width: number, bandY0: number,
  x0: number, y0: number, x1: number, y1: number, color: GpuColor): void {
  if (x1 <= x0 || y1 <= y0) return;
  const alpha = clamp01(color.a) * 255;
  if ((x1 - x0) * (y1 - y0) >= 16 && buf.byteOffset % 4 === 0 && buf.byteLength % 4 === 0) {
    const word = packedColor(color.r, color.g, color.b, alpha);
    const pixels = new Uint32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
    if (x0 === 0 && x1 === width) {
      pixels.fill(word, (y0 - bandY0) * width, (y1 - bandY0) * width);
    } else {
      for (let y = y0; y < y1; y += 1) {
        const row = (y - bandY0) * width;
        pixels.fill(word, row + x0, row + x1);
      }
    }
    return;
  }
  for (let y = y0; y < y1; y += 1) {
    const row = (y - bandY0) * width;
    for (let x = x0; x < x1; x += 1) {
      const i = (row + x) * 4;
      buf[i] = color.r;
      buf[i + 1] = color.g;
      buf[i + 2] = color.b;
      buf[i + 3] = alpha;
    }
  }
}

function fillRoundedRect(buf: Uint8ClampedArray, width: number, bandY0: number,
  left: number, top: number, right: number, bottom: number, q: Extract<GpuCommand, { op: "quad" }>,
  color: GpuColor, radius: number, radiusY: number): void {
  if (left + 0.5 - q.x < 0) left++;
  if (right - 0.5 - q.x > q.w) right--;
  if (top + 0.5 - q.y < 0) top++;
  if (bottom - 0.5 - q.y > q.h) bottom--;
  if (right <= left || bottom <= top) return;
  const scale = Math.min(1, q.w / (2 * radius), q.h / (2 * radiusY));
  const rx = radius * scale, ry = radiusY * scale;
  const x0 = Math.min(right, Math.max(left, Math.ceil(q.x + rx)));
  const x1 = Math.max(x0, Math.min(right, Math.floor(q.x + q.w - rx)));
  const y0 = Math.min(bottom, Math.max(top, Math.ceil(q.y + ry)));
  const y1 = Math.max(y0, Math.min(bottom, Math.floor(q.y + q.h - ry)));
  fillPixelRect(buf, width, bandY0, left, y0, right, y1, color);
  fillPixelRect(buf, width, bandY0, x0, top, x1, y0, color);
  fillPixelRect(buf, width, bandY0, x0, y1, x1, bottom, color);
  for (let y = top; y < bottom; y++) {
    if (y === y0) y = y1;
    if (y === bottom) break;
    const row = (y - bandY0) * width;
    for (let x = left; x < right; x++) {
      if (x === x0) x = x1;
      if (x === right) break;
      const coverage = roundedCover(x + 0.5, y + 0.5, q.x, q.y, q.w, q.h, radius, radiusY);
      if (coverage > 0) blendComponents(buf, (row + x) * 4, color.r, color.g, color.b, coverage);
    }
  }
}

export function applyCommand(
  buf: Uint8ClampedArray,
  w: number,
  bandY0: number,
  bandY1: number,
  clipStack: ClipRect[],
  command: GpuCommand,
): void {
  const clip = clipStack[clipStack.length - 1] as ClipRect;
  switch (command.op) {
    case "clear": {
      const cx0 = Math.max(clip.x0, 0);
      const cy0 = Math.max(clip.y0, bandY0);
      const cx1 = Math.min(clip.x1, w);
      const cy1 = Math.min(clip.y1, bandY1);
      fillPixelRect(buf, w, bandY0, cx0, cy0, cx1, cy1, command.color);
      return;
    }
    case "push-clip": {
      const next: ClipRect = {
        x0: Math.max(clip.x0, Math.floor(command.x)),
        y0: Math.max(clip.y0, Math.floor(command.y)),
        x1: Math.min(clip.x1, Math.ceil(command.x + command.w)),
        y1: Math.min(clip.y1, Math.ceil(command.y + command.h)),
      };
      const radius = command.radius ?? 0;
      const exclude =
        command.ew !== undefined && command.ew > 0 && command.eh !== undefined && command.eh > 0
          ? { ex: command.ex ?? 0, ey: command.ey ?? 0, ew: command.ew, eh: command.eh }
          : {};
      if (radius > 0) {
        clipStack.push({
          ...next,
          ...exclude,
          radius,
          ...(command.radiusY === undefined ? {} : { radiusY: command.radiusY }),
          rx: command.x,
          ry: command.y,
          rw: command.w,
          rh: command.h,
        });
      } else {
        clipStack.push({ ...next, ...exclude });
      }
      return;
    }
    case "pop-clip": {
      if (clipStack.length > 1) clipStack.pop();
      return;
    }
    case "quad": {
      const q = command;
      const x0 = Math.max(clip.x0, Math.floor(q.x));
      const x1 = Math.min(clip.x1, Math.ceil(q.x + q.w));
      const qy0 = Math.max(clip.y0, bandY0, Math.floor(q.y));
      const qy1 = Math.min(clip.y1, bandY1, Math.ceil(q.y + q.h));
      if (x1 <= x0 || qy1 <= qy0 || q.w <= 0 || q.h <= 0) return;
      const qr = q.radius ?? 0;
      const clipRounded = (clip.radius ?? 0) > 0 || (clip.ew !== undefined && clip.ew > 0);
      if (!clipRounded && qr > 0 && (q.radiusY ?? qr) > 0 && q.fragment.kind === "solid" &&
          q.fragment.color.a === 1 && Number.isFinite(qr) && Number.isFinite(q.radiusY ?? qr)) {
        fillRoundedRect(buf, w, bandY0, x0, qy0, x1, qy1, q, q.fragment.color, qr, q.radiusY ?? qr);
        return;
      }
      if (!clipRounded && qr <= 0 && q.fragment.kind === "solid") {
        const color = q.fragment.color;
        const alpha = clamp01(color.a);
        if (alpha === 1) fillPixelRect(buf, w, bandY0, x0, qy0, x1, qy1, color);
        else if (alpha !== 0) {
          for (let y = qy0; y < qy1; y += 1) {
            const row = (y - bandY0) * w;
            for (let x = x0; x < x1; x += 1) blendInto(buf, (row + x) * 4, color);
          }
        }
        return;
      }
      if (!clipRounded && qr <= 0 && q.fragment.kind === "coverage" &&
          q.w === q.fragment.width && q.h === q.fragment.height && Number.isInteger(q.x) && Number.isInteger(q.y)) {
        const { mask, width, color } = q.fragment;
        const compact = mask.BYTES_PER_ELEMENT === 1;
        for (let y = qy0; y < qy1; y += 1) {
          const sourceRow = (y - q.y) * width - q.x;
          const targetRow = (y - bandY0) * w;
          for (let x = x0; x < x1; x += 1) {
            const sample = mask[sourceRow + x] ?? 0;
            if (sample !== 0) blendComponents(buf, (targetRow + x) * 4, color.r, color.g, color.b,
              color.a * (compact ? byteCoverage[sample]! : sample));
          }
        }
        return;
      }
      const gradientCommand = q.fragment.kind === "css-gradient" ? q.fragment.command : undefined;
      const gradient = gradientCommand === undefined ? undefined : createGradientSampler(gradientCommand);
      const gradientArea = gradientCommand?.pattern?.area ?? gradientCommand?.rect;
      if (!clipRounded && qr <= 0 && q.fragment.kind === "image" && (q.fragment.opacity ?? 1) === 1 &&
          (q.fragment.sampling !== "linear" ||
            (q.w === q.fragment.width && q.h === q.fragment.height && Number.isInteger(q.x) && Number.isInteger(q.y)))) {
        const { rgba, width, height } = q.fragment;
        const tieToPrevious = q.fragment.sampling === "nearest";
        const columns = new Uint32Array(x1 - x0);
        for (let x = x0; x < x1; x += 1) {
          columns[x - x0] = 4 * nearestTexelIndex(((x + 0.5 - q.x) / q.w) * width, width, tieToPrevious);
        }
        for (let y = qy0; y < qy1; y += 1) {
          const sourceY = nearestTexelIndex(((y + 0.5 - q.y) / q.h) * height, height, tieToPrevious);
          const sourceRow = sourceY * width * 4;
          const targetRow = (y - bandY0) * w * 4;
          for (let x = x0; x < x1; x += 1) {
            const source = sourceRow + columns[x - x0]!;
            const alpha = rgba[source + 3] ?? 0;
            if (alpha === 0) continue;
            const target = targetRow + x * 4;
            if (alpha === 255) {
              buf[target] = rgba[source]!;
              buf[target + 1] = rgba[source + 1]!;
              buf[target + 2] = rgba[source + 2]!;
              buf[target + 3] = 255;
            } else {
              blendComponents(buf, target, rgba[source]!, rgba[source + 1]!, rgba[source + 2]!, alpha / 255);
            }
          }
        }
        return;
      }
      for (let y = qy0; y < qy1; y += 1) {
        const v = (y + 0.5 - q.y) / q.h;
        const rowBase = (y - bandY0) * w;
        for (let x = x0; x < x1; x += 1) {
          let cover = 1;
          if (clipRounded) {
            cover = clipPixelCover(clip, x, y);
            if (cover <= 0) continue;
          }
          if (qr > 0) {
            cover *= roundedCover(x + 0.5, y + 0.5, q.x, q.y, q.w, q.h, qr, q.radiusY);
            if (cover <= 0) continue;
          }
          if (q.fragment.kind === "clear") {
            const alpha = (rowBase + x) * 4 + 3;
            buf[alpha] = buf[alpha]! * (1 - cover);
            continue;
          }
          const u = (x + 0.5 - q.x) / q.w;
          const c = gradient === undefined || gradientArea === undefined
            ? shade(q.fragment, u, v)
            : gradient(gradientArea.x + u * gradientArea.width, gradientArea.y + v * gradientArea.height);
          if (cover < 1) {
            blendComponents(buf, (rowBase + x) * 4, c.r, c.g, c.b, c.a * cover);
          } else {
            blendInto(buf, (rowBase + x) * 4, c);
          }
        }
      }
      return;
    }
  }
}

/** Source-over blend a straight-alpha fragment onto a band pixel (alpha-correct). */
export function blendInto(buf: Uint8ClampedArray, i: number, c: GpuColor): void {
  blendComponents(buf, i, c.r, c.g, c.b, c.a);
}

function blendComponents(buf: Uint8ClampedArray, i: number, r: number, g: number, b: number, a: number): void {
  const sa = clamp01(a);
  if (sa <= 0) return;
  if (sa === 1) {
    buf[i] = r;
    buf[i + 1] = g;
    buf[i + 2] = b;
    buf[i + 3] = 255;
    return;
  }
  const dstA = (buf[i + 3] as number) / 255;
  if (dstA === 1) {
    const k = 1 - sa;
    buf[i] = r * sa + buf[i]! * k;
    buf[i + 1] = g * sa + buf[i + 1]! * k;
    buf[i + 2] = b * sa + buf[i + 2]! * k;
    return;
  }
  const outA = sa + dstA * (1 - sa);
  if (outA <= 0) {
    buf[i] = 0;
    buf[i + 1] = 0;
    buf[i + 2] = 0;
    buf[i + 3] = 0;
    return;
  }
  const k = dstA * (1 - sa);
  buf[i] = (r * sa + (buf[i] as number) * k) / outA;
  buf[i + 1] = (g * sa + (buf[i + 1] as number) * k) / outA;
  buf[i + 2] = (b * sa + (buf[i + 2] as number) * k) / outA;
  buf[i + 3] = outA * 255;
}

export function clamp01(a: number): number {
  return a < 0 ? 0 : a > 1 ? 1 : a;
}
