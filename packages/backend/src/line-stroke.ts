import type { PaintCmd } from "@browser-engine/ir";
import type { RasterSpace } from "@browser-engine/gpu";

type Line = Extract<PaintCmd, { op: "line" }>;

export function scanStroke(
  line: Line,
  scale: number,
  bounds: { left: number; top: number; right: number; bottom: number },
  emit: (x: number, y: number, coverage: Float64Array) => void,
  space?: RasterSpace,
): void {
  const sx = space?.scale.x ?? scale;
  const sy = space?.scale.y ?? scale;
  const startX = line.from.x * sx + (space?.origin.x ?? 0);
  const startY = line.from.y * sy + (space?.origin.y ?? 0);
  const sourceX = line.to.x - line.from.x;
  const sourceY = line.to.y - line.from.y;
  const dx = sourceX * sx;
  const dy = sourceY * sy;
  const length = Math.hypot(sourceX, sourceY);
  const halfWidth = line.width / 2;
  if (!(length > 0) || !(halfWidth > 0) || line.fill.a <= 0) return;
  const alongX = sourceX / length;
  const alongY = sourceY / length;
  const spreadX = Math.abs(alongY) * halfWidth * sx;
  const spreadY = Math.abs(alongX) * halfWidth * sy;
  const top = Math.max(Math.floor(bounds.top), Math.floor(Math.min(startY, startY + dy) - spreadY));
  const bottom = Math.min(Math.ceil(bounds.bottom), Math.ceil(Math.max(startY, startY + dy) + spreadY));
  for (let y = top; y < bottom; y += 1) {
    const t0 = dy === 0 ? 0 : (y - spreadY - startY) / dy;
    const t1 = dy === 0 ? 1 : (y + 1 + spreadY - startY) / dy;
    const low = Math.max(0, Math.min(t0, t1));
    const high = Math.min(1, Math.max(t0, t1));
    const a = startX + low * dx;
    const b = startX + high * dx;
    const left = Math.max(Math.floor(bounds.left), Math.floor(Math.min(a, b) - spreadX));
    const right = Math.min(Math.ceil(bounds.right), Math.ceil(Math.max(a, b) + spreadX));
    if (right <= left) continue;
    const coverage = new Float64Array(right - left);
    for (let x = left; x < right; x += 1) {
      let samples = 0;
      for (let row = 0; row < 4; row += 1) {
        const offsetY = (y + (row + 0.5) / 4 - startY) / sy;
        for (let column = 0; column < 4; column += 1) {
          const offsetX = (x + (column + 0.5) / 4 - startX) / sx;
          const parallel = offsetX * alongX + offsetY * alongY;
          const perpendicular = offsetY * alongX - offsetX * alongY;
          if (parallel >= 0 && parallel <= length && Math.abs(perpendicular) <= halfWidth) samples += 1;
        }
      }
      coverage[x - left] = samples / 16;
    }
    emit(left, y, coverage);
  }
}
