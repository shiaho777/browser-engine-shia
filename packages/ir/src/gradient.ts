import type { GradientCommand } from "./display-list.js";
import type { Color } from "./values.js";

interface GradientStop {
  readonly color: Color;
  readonly offset: number;
}

function gradientColor(stops: readonly GradientStop[], t: number): Color {
  if (stops.length === 0) return { r: 0, g: 0, b: 0, a: 0 };
  const clamped = Math.max(0, Math.min(1, t));
  let prev = stops[0]!;
  if (clamped <= prev.offset) return prev.color;
  for (let i = 1; i < stops.length; i += 1) {
    const stop = stops[i]!;
    if (clamped <= stop.offset) {
      const span = stop.offset - prev.offset;
      const u = span <= 0 ? 0 : (clamped - prev.offset) / span;
      return mixColor(prev.color, stop.color, u);
    }
    prev = stop;
  }
  return prev.color;
}

function radialT(
  x: number,
  y: number,
  rectX: number,
  rectY: number,
  width: number,
  height: number,
  cx?: number,
  cy?: number,
  rx?: number,
  ry?: number,
): number {
  const centerX = cx ?? rectX + width / 2;
  const centerY = cy ?? rectY + height / 2;
  const radiusX = rx ?? width / 2;
  const radiusY = ry ?? height / 2;
  if (!(radiusX > 0) || !(radiusY > 0)) return 0;
  const nx = (x - centerX) / radiusX;
  const ny = (y - centerY) / radiusY;
  const scale = rx === undefined && ry === undefined ? Math.SQRT2 : 1;
  return Math.sqrt(nx * nx + ny * ny) / scale;
}

function conicT(x: number, y: number, cx: number, cy: number, fromDeg: number): number {
  const deg = Math.atan2(x - cx, -(y - cy)) * (180 / Math.PI);
  const turned = deg < 0 ? deg + 360 : deg;
  return turned / 360 - fromDeg / 360 - Math.floor(turned / 360 - fromDeg / 360);
}

function mixColor(a: Color, b: Color, u: number): Color {
  return {
    r: Math.round(a.r + (b.r - a.r) * u),
    g: Math.round(a.g + (b.g - a.g) * u),
    b: Math.round(a.b + (b.b - a.b) * u),
    a: a.a + (b.a - a.a) * u,
  };
}

const TRANSPARENT: Color = { r: 0, g: 0, b: 0, a: 0 };

export function createGradientSampler(command: GradientCommand): (x: number, y: number) => Color {
  const { x, y, width, height } = command.rect;
  if (width <= 0 || height <= 0 || command.stops.length === 0) return () => TRANSPARENT;
  let position: (sampleX: number, sampleY: number) => number;
  switch (command.op) {
    case "linear-gradient": {
      const angle = command.angle * Math.PI / 180;
      const dx = Math.sin(angle);
      const dy = -Math.cos(angle);
      const length = Math.abs(width * dx) + Math.abs(height * dy);
      const cx = x + width / 2;
      const cy = y + height / 2;
      position = (sampleX, sampleY) => 0.5 + ((sampleX - cx) * dx + (sampleY - cy) * dy) / length;
      break;
    }
    case "radial-gradient":
      position = (sampleX, sampleY) =>
        radialT(sampleX, sampleY, x, y, width, height, command.cx, command.cy, command.rx, command.ry);
      break;
    case "conic-gradient":
      position = (sampleX, sampleY) => conicT(sampleX, sampleY, command.cx, command.cy, command.from);
      break;
  }
  const { pattern, stops } = command;
  if (pattern === undefined) return (sampleX, sampleY) => gradientColor(stops, position(sampleX, sampleY));
  return (sampleX, sampleY) => {
    const dx = sampleX - x;
    const dy = sampleY - y;
    const tileX = pattern.repeatX ? dx - Math.floor(dx / pattern.step.x) * pattern.step.x : dx;
    const tileY = pattern.repeatY ? dy - Math.floor(dy / pattern.step.y) * pattern.step.y : dy;
    if (tileX < 0 || tileX >= width || tileY < 0 || tileY >= height) return TRANSPARENT;
    return gradientColor(stops, position(x + tileX, y + tileY));
  };
}
