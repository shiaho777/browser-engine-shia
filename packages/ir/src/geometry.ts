/**
 * Geometry value types (design.md §6).
 *
 * IMPORTANT: every type in this file is geometry. By construction these types
 * appear ONLY inside `FragmentTree` (via `BoxGeometry`) and inside abstract
 * paint commands. They MUST NOT be referenced by `ComputedStyle`
 * (Requirement 3.3): the FragmentTree is the single source of truth for
 * geometry, so `getBoundingClientRect` has exactly one legal field to read.
 */
import type { Px } from "./brand.js";
import { px } from "./brand.js";
import type { Matrix } from "./display-list.js";

/** An axis-aligned rectangle, in CSS pixels, relative to its containing block. */
export interface Rect {
  readonly x: Px;
  readonly y: Px;
  readonly width: Px;
  readonly height: Px;
}

/** A 2D point in CSS pixels. */
export interface Point {
  readonly x: Px;
  readonly y: Px;
}

/**
 * The fully resolved geometry of a single fragment. This is the ONLY place
 * geometry exists in the entire IR; `getBoundingClientRect` derives its result
 * from `borderBox` here (Requirement 3.4).
 */
export interface BoxGeometry {
  readonly x: Px;
  readonly y: Px;
  readonly width: Px;
  readonly height: Px;
  readonly contentBox: Rect;
  readonly paddingBox: Rect;
  readonly borderBox: Rect;
  readonly marginBox: Rect;
}

export const IDENTITY_MATRIX: Matrix = Object.freeze([1, 0, 0, 1, 0, 0]);

export function originRelativeMatrix(matrix: Matrix, origin: { readonly x: number; readonly y: number }): Matrix {
  const [a, b, c, d, e, f] = matrix;
  const { x, y } = origin;
  return [a, b, c, d, e + x - (a * x + c * y), f + y - (b * x + d * y)];
}

export function mulMatrix(left: Matrix, right: Matrix): Matrix {
  const [a, b, c, d, e, f] = left;
  const [g, h, i, j, k, l] = right;
  return [a * g + c * h, b * g + d * h, a * i + c * j, b * i + d * j, a * k + c * l + e, b * k + d * l + f];
}

export function projectRect(rect: Rect, ox: number, oy: number, matrix = IDENTITY_MATRIX): Rect {
  const x = ox + rect.x;
  const y = oy + rect.y;
  if (matrix === IDENTITY_MATRIX) return { ...rect, x: px(x), y: px(y) };
  const [a, b, c, d, e, f] = matrix;
  return {
    x: px(a * x + c * y + e + Math.min(0, a * rect.width) + Math.min(0, c * rect.height)),
    y: px(b * x + d * y + f + Math.min(0, b * rect.width) + Math.min(0, d * rect.height)),
    width: px(Math.abs(a * rect.width) + Math.abs(c * rect.height)),
    height: px(Math.abs(b * rect.width) + Math.abs(d * rect.height)),
  };
}

export function invertMatrix(matrix: Matrix): Matrix | null {
  const [a, b, c, d, e, f] = matrix;
  const determinant = a * d - b * c;
  if (determinant === 0 || !Number.isFinite(determinant)) return null;
  return [d / determinant, -b / determinant, -c / determinant, a / determinant,
    (c * f - d * e) / determinant, (b * e - a * f) / determinant];
}
