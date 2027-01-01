import { normalizedSvgPath } from "./svg-style.js";
import type { DomNode } from "@browser-engine/ir";

export const geometryTags = new Set(["path", "line", "rect", "circle", "ellipse", "polygon", "polyline"]);

export function svgShapePath(node: DomNode, attributes: ReadonlyMap<string, string>, read: (key: string) => number): string {
  switch (node.tag) {
    case "path": return attributes.get("d") ?? normalizedSvgPath(node.attrs?.get("d") ?? "");
    case "line": return `M${read("x1")} ${read("y1")}L${read("x2")} ${read("y2")}`;
    case "polygon":
    case "polyline": {
      const points = node.attrs?.get("points")?.trim();
      if (!points || /[^0-9eE+,\s.-]/.test(points)) return "";
      return "M" + points + (node.tag === "polygon" ? "Z" : "");
    }
    case "circle":
    case "ellipse": {
      const x = read("cx"), y = read("cy");
      const rx = read(node.tag === "circle" ? "r" : "rx");
      const ry = read(node.tag === "circle" ? "r" : "ry");
      if (rx <= 0 || ry <= 0) return "";
      const arc = `A${rx} ${ry} 0 0 1 `;
      return `M${x + rx} ${y}${arc}${x} ${y + ry}${arc}${x - rx} ${y}${arc}${x} ${y - ry}${arc}${x + rx} ${y}Z`;
    }
    case "rect": {
      const x = read("x"), y = read("y"), w = read("width"), h = read("height");
      if (w <= 0 || h <= 0) return "";
      const rx = Math.min(read("rx"), w / 2), ry = Math.min(read("ry"), h / 2);
      if (rx <= 0 || ry <= 0) return `M${x} ${y}h${w}v${h}H${x}Z`;
      const arc = `A${rx} ${ry} 0 0 1 `;
      return `M${x + rx} ${y}H${x + w - rx}${arc}${x + w} ${y + ry}V${y + h - ry}${arc}${x + w - rx} ${y + h}` +
        `H${x + rx}${arc}${x} ${y + h - ry}V${y + ry}${arc}${x + rx} ${y}Z`;
    }
    default: return "";
  }
}

interface PointInit {
  x?: number;
  y?: number;
  z?: number;
  w?: number;
}

export class DOMPointReadOnly {
  protected values: [number, number, number, number];

  constructor(x = 0, y = 0, z = 0, w = 1) {
    Object.defineProperty(this, "values", { enumerable: false });
    this.values = [+x, +y, +z, +w];
  }

  get x(): number { return this.values[0]; }
  get y(): number { return this.values[1]; }
  get z(): number { return this.values[2]; }
  get w(): number { return this.values[3]; }
  get [Symbol.toStringTag](): string { return "DOMPointReadOnly"; }

  static fromPoint(point?: PointInit): DOMPointReadOnly {
    return new DOMPointReadOnly(point?.x, point?.y, point?.z, point?.w);
  }

  toJSON(): Required<PointInit> {
    const { x, y, z, w } = this;
    return { x, y, z, w };
  }
}

export class DOMPoint extends DOMPointReadOnly {
  override get x(): number { return super.x; }
  override get y(): number { return super.y; }
  override get z(): number { return super.z; }
  override get w(): number { return super.w; }
  override set x(v: number) { this.values[0] = +v; }
  override set y(v: number) { this.values[1] = +v; }
  override set z(v: number) { this.values[2] = +v; }
  override set w(v: number) { this.values[3] = +v; }
  override get [Symbol.toStringTag](): string { return "DOMPoint"; }

  static override fromPoint(point?: PointInit): DOMPoint {
    return new DOMPoint(point?.x, point?.y, point?.z, point?.w);
  }
}
