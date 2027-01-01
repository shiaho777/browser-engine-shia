interface RectInit {
  readonly x?: number;
  readonly y?: number;
  readonly width?: number;
  readonly height?: number;
}

type RectValues = { -readonly [K in keyof Required<RectInit>]: number };

const rectValues = new WeakMap<DOMRectReadOnly, RectValues>();

function rectValue(rect: DOMRectReadOnly): RectValues {
  const values = rectValues.get(rect);
  if (values === undefined) throw new TypeError("Illegal invocation");
  return values;
}

export class DOMRectReadOnly {
  constructor(x = 0, y = 0, width = 0, height = 0) {
    rectValues.set(this, { x: Number(x), y: Number(y), width: Number(width), height: Number(height) });
  }

  static fromRect(rect: RectInit | null = null): DOMRectReadOnly {
    return new DOMRectReadOnly(rect?.x, rect?.y, rect?.width, rect?.height);
  }

  get x(): number { return rectValue(this).x; }
  get y(): number { return rectValue(this).y; }
  get width(): number { return rectValue(this).width; }
  get height(): number { return rectValue(this).height; }

  get top(): number { return Math.min(this.y, this.y + this.height); }
  get right(): number { return Math.max(this.x, this.x + this.width); }
  get bottom(): number { return Math.max(this.y, this.y + this.height); }
  get left(): number { return Math.min(this.x, this.x + this.width); }

  toJSON(): Record<string, number> {
    return {
      x: this.x, y: this.y, width: this.width, height: this.height,
      top: this.top, right: this.right, bottom: this.bottom, left: this.left,
    };
  }
}

export class DOMRect extends DOMRectReadOnly {
  static override fromRect(rect: RectInit | null = null): DOMRect {
    return new DOMRect(rect?.x, rect?.y, rect?.width, rect?.height);
  }

  override get x(): number { return super.x; }
  override set x(value: number) { rectValue(this).x = Number(value); }
  override get y(): number { return super.y; }
  override set y(value: number) { rectValue(this).y = Number(value); }
  override get width(): number { return super.width; }
  override set width(value: number) { rectValue(this).width = Number(value); }
  override get height(): number { return super.height; }
  override set height(value: number) { rectValue(this).height = Number(value); }
}

for (const ctor of [DOMRectReadOnly, DOMRect]) {
  Object.defineProperty(ctor.prototype, Symbol.toStringTag, { value: ctor.name, configurable: true });
  for (const name of Object.getOwnPropertyNames(ctor.prototype)) {
    if (name !== "constructor") Object.defineProperty(ctor.prototype, name, { enumerable: true });
  }
}

export function rangeRectList(rects: readonly DOMRect[]): object {
  return Object.assign({
    length: rects.length,
    item: (index: number) => rects[Number(index) >>> 0] ?? null,
    [Symbol.iterator]: () => rects.values(),
  }, rects);
}

export function boundingRangeRect(rects: readonly DOMRect[]): DOMRect {
  const first = rects[0];
  if (first === undefined) return new DOMRect();
  if (rects.length === 1) return first;
  let x = Infinity;
  let y = Infinity;
  let right = -Infinity;
  let bottom = -Infinity;
  let hasArea = false;
  for (const rect of rects) {
    if (rect.width === 0 && rect.height === 0) continue;
    hasArea ||= rect.width !== 0 && rect.height !== 0;
    x = Math.min(x, rect.left);
    y = Math.min(y, rect.top);
    right = Math.max(right, rect.right);
    bottom = Math.max(bottom, rect.bottom);
  }
  return hasArea ? new DOMRect(x, y, right - x, bottom - y) : first;
}
