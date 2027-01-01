import { PaintCompositeMode as Mode, type PaintCompositeMode } from "harfbuzzjs";

export type PremultipliedColor = readonly [number, number, number, number];
type Rgb = readonly [number, number, number];

export function sourceOver(target: Float32Array, index: number, color: PremultipliedColor, coverage: number): void {
  const alpha = color[3] * coverage;
  const destination = 1 - alpha;
  for (let channel = 0; channel < 4; channel += 1) {
    target[index + channel] = color[channel]! * coverage + target[index + channel]! * destination;
  }
}

export function compositeColor(target: Float32Array, source: Float32Array, index: number, mode: PaintCompositeMode, coverage: number): void {
  const alpha = source[index + 3]!;
  const backdrop = target[index + 3]!;
  if (mode === Mode.DEST || coverage <= 0) return;
  if (mode <= Mode.PLUS) {
    const [src, dst] = porterDuff(mode, alpha, backdrop);
    for (let channel = 0; channel < 4; channel += 1) {
      const offset = index + channel;
      const value = Math.min(1, source[offset]! * src + target[offset]! * dst);
      target[offset] = value * coverage + target[offset]! * (1 - coverage);
    }
    return;
  }
  if (alpha <= 0) return;
  const rgb: Rgb = [source[index]! / alpha, source[index + 1]! / alpha, source[index + 2]! / alpha];
  const below: Rgb = backdrop <= 0 ? [0, 0, 0]
    : [target[index]! / backdrop, target[index + 1]! / backdrop, target[index + 2]! / backdrop];
  const blend = blendRgb(mode, rgb, below);
  for (let channel = 0; channel < 3; channel += 1) {
    const offset = index + channel;
    const value = source[offset]! * (1 - backdrop) + target[offset]! * (1 - alpha) + alpha * backdrop * blend[channel]!;
    target[offset] = value * coverage + target[offset]! * (1 - coverage);
  }
  target[index + 3] = backdrop + alpha * (1 - backdrop) * coverage;
}

function porterDuff(mode: PaintCompositeMode, source: number, destination: number): readonly [number, number] {
  switch (mode) {
    case Mode.CLEAR: return [0, 0];
    case Mode.SRC: return [1, 0];
    case Mode.SRC_OVER: return [1, 1 - source];
    case Mode.DEST_OVER: return [1 - destination, 1];
    case Mode.SRC_IN: return [destination, 0];
    case Mode.DEST_IN: return [0, source];
    case Mode.SRC_OUT: return [1 - destination, 0];
    case Mode.DEST_OUT: return [0, 1 - source];
    case Mode.SRC_ATOP: return [destination, 1 - source];
    case Mode.DEST_ATOP: return [1 - destination, source];
    case Mode.XOR: return [1 - destination, 1 - source];
    case Mode.PLUS: return [1, 1];
    default: return [0, 1];
  }
}

function blendRgb(mode: PaintCompositeMode, source: Rgb, destination: Rgb): Rgb {
  const channel = (s: number, d: number): number => {
    switch (mode) {
      case Mode.SCREEN: return s + d - s * d;
      case Mode.OVERLAY: return d <= 0.5 ? 2 * s * d : 1 - 2 * (1 - s) * (1 - d);
      case Mode.DARKEN: return Math.min(s, d);
      case Mode.LIGHTEN: return Math.max(s, d);
      case Mode.COLOR_DODGE: return d === 0 ? 0 : s === 1 ? 1 : Math.min(1, d / (1 - s));
      case Mode.COLOR_BURN: return d === 1 ? 1 : s === 0 ? 0 : 1 - Math.min(1, (1 - d) / s);
      case Mode.HARD_LIGHT: return s <= 0.5 ? 2 * s * d : 1 - 2 * (1 - s) * (1 - d);
      case Mode.SOFT_LIGHT: return s <= 0.5 ? d - (1 - 2 * s) * d * (1 - d)
        : d + (2 * s - 1) * ((d <= 0.25 ? ((16 * d - 12) * d + 4) * d : Math.sqrt(d)) - d);
      case Mode.DIFFERENCE: return Math.abs(d - s);
      case Mode.EXCLUSION: return s + d - 2 * s * d;
      case Mode.MULTIPLY: return s * d;
      default: return s;
    }
  };
  switch (mode) {
    case Mode.HSL_HUE: return setLuminance(setSaturation(source, saturation(destination)), luminance(destination));
    case Mode.HSL_SATURATION: return setLuminance(setSaturation(destination, saturation(source)), luminance(destination));
    case Mode.HSL_COLOR: return setLuminance(source, luminance(destination));
    case Mode.HSL_LUMINOSITY: return setLuminance(destination, luminance(source));
    default: return [channel(source[0], destination[0]), channel(source[1], destination[1]), channel(source[2], destination[2])];
  }
}

function luminance(rgb: Rgb): number {
  return 0.3 * rgb[0] + 0.59 * rgb[1] + 0.11 * rgb[2];
}

function saturation(rgb: Rgb): number {
  return Math.max(...rgb) - Math.min(...rgb);
}

function setSaturation(rgb: Rgb, value: number): Rgb {
  const min = Math.min(...rgb);
  const range = Math.max(...rgb) - min;
  return range === 0 ? [0, 0, 0] : [(rgb[0] - min) / range * value, (rgb[1] - min) / range * value, (rgb[2] - min) / range * value];
}

function setLuminance(rgb: Rgb, target: number): Rgb {
  const delta = target - luminance(rgb);
  const adjusted: Rgb = [rgb[0] + delta, rgb[1] + delta, rgb[2] + delta];
  const min = Math.min(...adjusted);
  const max = Math.max(...adjusted);
  const scale = Math.min(min < 0 ? target / (target - min) : 1, max > 1 ? (1 - target) / (max - target) : 1);
  return [target + (adjusted[0] - target) * scale, target + (adjusted[1] - target) * scale, target + (adjusted[2] - target) * scale];
}
