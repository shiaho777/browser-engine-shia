import { invertMatrix, mulMatrix, projectRect, px, type Matrix } from "@browser-engine/ir";

export interface RasterSpace {
  readonly width: number;
  readonly height: number;
  readonly origin: { readonly x: number; readonly y: number };
  readonly scale: { readonly x: number; readonly y: number };
}

export function planLayerRaster(
  parent: RasterSpace,
  matrix: Matrix,
  viewportWidth: number,
  viewportHeight: number,
  halo: number,
): { space: RasterSpace; transform: Matrix } | null {
  const forward = mulMatrix(
    [parent.scale.x, 0, 0, parent.scale.y, parent.origin.x, parent.origin.y],
    matrix,
  );
  const inverse = invertMatrix(forward);
  if (inverse === null) return null;
  const visible = projectRect({ x: px(0), y: px(0), width: px(parent.width), height: px(parent.height) }, 0, 0, inverse);
  const [a, b, c, d, e, f] = forward;
  const densityX = Math.hypot(a, b);
  const densityY = Math.hypot(c, d);
  const spanX = (visible.width + 2 * halo) * densityX;
  const spanY = (visible.height + 2 * halo) * densityY;
  if (!(spanX > 0 && spanY > 0 && Number.isFinite(spanX) && Number.isFinite(spanY))) return null;
  const longestEdge = 2 * Math.max(viewportWidth, viewportHeight);
  const budgetScale = Math.min(
    1, longestEdge / spanX, longestEdge / spanY,
    Math.sqrt((2 * viewportWidth * viewportHeight / spanX) / spanY),
  );
  const sx = densityX * budgetScale;
  const sy = densityY * budgetScale;
  if (!(sx > 0 && sy > 0)) return null;
  const x = 2 - Math.floor((visible.x - halo) * sx);
  const y = 2 - Math.floor((visible.y - halo) * sy);
  const width = Math.ceil((visible.x + visible.width + halo) * sx) + x + 2;
  const height = Math.ceil((visible.y + visible.height + halo) * sy) + y + 2;
  if (!(width > 0 && height > 0 && width <= longestEdge + 5 && height <= longestEdge + 5)) return null;
  const transform: Matrix = [a / sx, b / sx, c / sy, d / sy, e - a / sx * x - c / sy * y, f - b / sx * x - d / sy * y];
  if (!transform.every(Number.isFinite)) return null;
  return { space: { width, height, origin: { x, y }, scale: { x: sx, y: sy } }, transform };
}
