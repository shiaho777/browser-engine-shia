interface TrackingPoint {
  readonly size: number;
  readonly adjustment: number;
}

interface FontTracking {
  readonly horizontal: readonly TrackingPoint[];
  readonly vertical: readonly TrackingPoint[];
}

const fixedScale = 65536;

function readTrack(view: DataView, offset: number): readonly TrackingPoint[] {
  if (offset < 12 || offset + 8 > view.byteLength) return [];
  const tracks = view.getUint16(offset);
  const sizes = view.getUint16(offset + 2);
  const sizesOffset = view.getUint32(offset + 4);
  if (tracks === 0 || sizes === 0 || offset + 8 + tracks * 8 > view.byteLength ||
    sizesOffset < 12 || sizesOffset + sizes * 4 > view.byteLength) return [];

  let lower: { track: number; values: number } | undefined;
  let upper: { track: number; values: number } | undefined;
  let lastTrack = -Infinity;
  for (let i = 0; i < tracks; i += 1) {
    const record = offset + 8 + i * 8;
    const track = view.getInt32(record) / fixedScale;
    const values = view.getUint16(record + 6);
    if (track <= lastTrack || values < 12 || values + sizes * 2 > view.byteLength) return [];
    lastTrack = track;
    if (track <= 0) lower = { track, values };
    if (track >= 0 && upper === undefined) upper = { track, values };
  }
  lower ??= upper;
  upper ??= lower;
  if (lower === undefined || upper === undefined) return [];
  const mix = lower.track === upper.track ? 0 : -lower.track / (upper.track - lower.track);
  const points: TrackingPoint[] = [];
  let lastSize = 0;
  for (let i = 0; i < sizes; i += 1) {
    const size = view.getInt32(sizesOffset + i * 4) / fixedScale;
    if (size <= lastSize) return [];
    lastSize = size;
    const first = view.getInt16(lower.values + i * 2);
    const second = view.getInt16(upper.values + i * 2);
    points.push({ size, adjustment: first + (second - first) * mix });
  }
  return points;
}

export function readFontTracking(bytes: Uint8Array): FontTracking | null {
  if (bytes.length < 12) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0) !== 0x00010000 || view.getUint16(4) !== 0) return null;
  const horizontal = readTrack(view, view.getUint16(6));
  const vertical = readTrack(view, view.getUint16(8));
  return horizontal.length === 0 && vertical.length === 0 ? null : { horizontal, vertical };
}

export function trackAtSize(points: readonly TrackingPoint[], size: number): number {
  const index = points.findIndex((point) => size <= point.size);
  if (index < 0) return points.at(-1)?.adjustment ?? 0;
  const upper = points[index]!;
  if (index === 0 || size === upper.size) return upper.adjustment;
  const lower = points[index - 1]!;
  return lower.adjustment + (upper.adjustment - lower.adjustment) * ((size - lower.size) / (upper.size - lower.size));
}
