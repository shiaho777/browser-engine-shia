import type { BorderSide, Edges } from "@browser-engine/ir";

export interface BorderTriangle {
  readonly ax: number;
  readonly ay: number;
  readonly bx: number;
  readonly by: number;
  readonly cx: number;
  readonly cy: number;
  readonly side: BorderSide;
}

export function borderTriangles(
  x0: number, y0: number, x1: number, y1: number, edges: Edges<BorderSide>, scale = 1,
): readonly BorderTriangle[] | undefined {
  const width = (side: BorderSide): number => side.style === "none" ? 0 : side.width * scale;
  const left = width(edges.left);
  const right = width(edges.right);
  const top = width(edges.top);
  const bottom = width(edges.bottom);
  if (left + right <= 0 || top + bottom <= 0 ||
      Math.abs(x1 - x0 - left - right) > 1e-8 || Math.abs(y1 - y0 - top - bottom) > 1e-8) {
    return undefined;
  }
  const cx = x0 + left;
  const cy = y0 + top;
  return [
    { ax: x0, ay: y0, bx: x1, by: y0, cx, cy, side: edges.top },
    { ax: x1, ay: y0, bx: x1, by: y1, cx, cy, side: edges.right },
    { ax: x1, ay: y1, bx: x0, by: y1, cx, cy, side: edges.bottom },
    { ax: x0, ay: y1, bx: x0, by: y0, cx, cy, side: edges.left },
  ].filter(({ side }) => side.style !== "none" && side.width > 0 && side.color.a > 0);
}

export function triangleCoverage({ ax, ay, bx, by, cx, cy }: BorderTriangle, x: number, y: number): number {
  let covered = 0;
  for (let row = 0; row < 4; row += 1) {
    const sy = y + (row + 0.5) / 4;
    for (let col = 0; col < 4; col += 1) {
      const sx = x + (col + 0.5) / 4;
      if ((bx - ax) * (sy - ay) >= (by - ay) * (sx - ax) &&
          (cx - bx) * (sy - by) >= (cy - by) * (sx - bx) &&
          (ax - cx) * (sy - cy) >= (ay - cy) * (sx - cx)) covered += 1;
    }
  }
  return covered / 16;
}
