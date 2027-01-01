import { PaintExtend, type Color, type ColorLine } from "harfbuzzjs";
import type { PremultipliedColor } from "./color-composite.js";

const TRANSPARENT: PremultipliedColor = [0, 0, 0, 0];

export function premultiplied(color: Color): PremultipliedColor {
  const alpha = color.alpha / 255;
  return [color.red / 255 * alpha, color.green / 255 * alpha, color.blue / 255 * alpha, alpha];
}

export function colorLineSampler(line: ColorLine): (position: number) => PremultipliedColor {
  const stops = line.colorStops.map((stop) => ({ offset: stop.offset, rgba: premultiplied(stop.color) }))
    .filter((stop) => Number.isFinite(stop.offset)).sort((a, b) => a.offset - b.offset);
  if (stops.length === 0) return () => TRANSPARENT;
  const first = stops[0]!;
  const last = stops[stops.length - 1]!;
  const range = last.offset - first.offset;
  if (stops.length === 1) return () => first.rgba;
  return (position) => {
    if (Number.isNaN(position)) return TRANSPARENT;
    let t = position;
    if (line.extend !== PaintExtend.PAD && (t < first.offset || t > last.offset)) {
      if (range === 0 || !Number.isFinite(t)) return TRANSPARENT;
      const interval = (t - first.offset) / range;
      const index = Math.floor(interval);
      const along = interval - index;
      t = first.offset + (line.extend === PaintExtend.REFLECT && Math.abs(index % 2) === 1 ? 1 - along : along) * range;
    }
    if (t < first.offset) return first.rgba;
    if (t >= last.offset) return last.rgba;
    let lo = 0;
    let hi = stops.length - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >>> 1;
      if (stops[mid]!.offset <= t) lo = mid;
      else hi = mid;
    }
    const a = stops[lo]!;
    const b = stops[hi]!;
    const fraction = (t - a.offset) / (b.offset - a.offset);
    return [a.rgba[0] + (b.rgba[0] - a.rgba[0]) * fraction, a.rgba[1] + (b.rgba[1] - a.rgba[1]) * fraction,
      a.rgba[2] + (b.rgba[2] - a.rgba[2]) * fraction, a.rgba[3] + (b.rgba[3] - a.rgba[3]) * fraction];
  };
}

export type GradientPosition = (x: number, y: number) => number;

export function linearPosition(x0: number, y0: number, x1: number, y1: number, x2: number, y2: number): GradientPosition {
  const tx = x2 - x0;
  const ty = y2 - y0;
  const cross = (x1 - x0) * ty - (y1 - y0) * tx;
  return cross === 0 ? () => NaN : (x, y) => ((x - x0) * ty - (y - y0) * tx) / cross;
}

export function radialPosition(x0: number, y0: number, r0: number, x1: number, y1: number, r1: number): GradientPosition {
  const dx = x1 - x0;
  const dy = y1 - y0;
  const dr = r1 - r0;
  if ((dx === 0 && dy === 0 && dr === 0) || (r0 <= 0 && dr === 0)) return () => NaN;
  const a = dx * dx + dy * dy - dr * dr;
  return (x, y) => {
    const ux = x - x0;
    const uy = y - y0;
    const b = -2 * (ux * dx + uy * dy + r0 * dr);
    const c = ux * ux + uy * uy - r0 * r0;
    if (a === 0) {
      const t = -c / b;
      return Number.isFinite(t) && r0 + dr * t > 0 ? t : NaN;
    }
    const discriminant = b * b - 4 * a * c;
    if (discriminant < 0) return NaN;
    const root = Math.sqrt(discriminant);
    const first = (-b - root) / (2 * a);
    const second = (-b + root) / (2 * a);
    const high = Math.max(first, second);
    if (r0 + dr * high > 0) return high;
    const low = Math.min(first, second);
    return r0 + dr * low > 0 ? low : NaN;
  };
}

export function sweepPosition(x0: number, y0: number, start: number, end: number, extend: PaintExtend): GradientPosition {
  if (start === end && extend !== PaintExtend.PAD) return () => NaN;
  return (x, y) => {
    const theta = Math.atan2(y - y0, x - x0);
    const angle = theta < 0 ? theta + 2 * Math.PI : theta;
    if (start === end) return angle < start ? -Infinity : Infinity;
    return (angle - start) / (end - start);
  };
}
