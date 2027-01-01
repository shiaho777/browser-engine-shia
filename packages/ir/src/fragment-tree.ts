/**
 * Stage 4 IR: FragmentTree (design.md §6, Requirement 3.4).
 *
 * Output of the layout engine and the SINGLE source of truth for geometry.
 * Nominally branded `"FragmentTree"`. `getBoundingClientRect` derives its
 * rectangle from `Fragment.box.borderBox` and nowhere else.
 */
import { nodeId, px, type Branded, type FragmentId, type NodeId } from "./brand.js";
import type { Px } from "./brand.js";
import type { ComputedStyle } from "./computed-style.js";
import type { BoxGeometry, Rect } from "./geometry.js";
import type { BorderSide, Matrix } from "./display-list.js";
import type { Color } from "./values.js";

export function pseudoElementNodeId(owner: NodeId, pseudo: "before" | "after" | "marker"): NodeId {
  const offset = pseudo === "marker" ? 4 : pseudo === "after" ? 2 : 0;
  return nodeId(-1 - owner * 6 - offset);
}

/**
 * One laid-out glyph in a text fragment (RFC 0002): a REAL font-local glyph id
 * produced by the text shaper, the `faceIndex` naming which face of the
 * pipeline font table it belongs to, its position RELATIVE to the fragment's
 * content-box origin (pen position already folded with the shaper's draw
 * offsets), and the horizontal advance the pen moved. This is the layout
 * product of text shaping; paint copies it into a `text` paint command and the
 * backend rasterizes `faces[faceIndex].outlineOf(glyphId)` — no code-point
 * reinterpretation survives past the shaper.
 */
export interface LaidGlyph {
  readonly invisible?: true;
  readonly sizeScale?: number;
  readonly variations?: readonly import("./display-list.js").FontAxisValue[];
  readonly glyphId: number;
  readonly faceIndex: number;
  readonly x: Px;
  readonly y: Px;
  readonly advance: Px;
  /**
   * Vertical-text orientation (RFC 0025): `true` when the glyph is rendered
   * rotated 90° clockwise under `text-orientation` (`sideways`, or `mixed`
   * for non-upright scripts). Absent ⇒ upright.
   */
  readonly rotate90?: boolean;
  readonly verticalOrigin?: { readonly x: Px; readonly y: Px };
  readonly atBaseline?: boolean;
  /**
   * This glyph's own `font-size` when it differs from the run (`::first-letter`
   * / `::first-line`). Absent ⇒ paint uses `TextRun.fontSize`.
   */
  readonly fontSize?: Px;
  /**
   * This glyph's own fill (`::first-letter` / `::first-line` `color`). Absent ⇒
   * paint uses the element's `color`.
   */
  readonly color?: Color;
  /**
   * This glyph's own `font-weight` (100–900) when a pseudo sets one. Absent ⇒
   * paint uses the run's weight.
   */
  readonly fontWeight?: number;
  /**
   * This glyph's own `font-style` when a pseudo sets one. Absent ⇒ paint uses
   * the element's style (the face selection), and does not add a shear.
   */
  readonly fontStyle?: "normal" | "italic" | "oblique";
}

export interface TextRangeBox {
  readonly start: number;
  readonly end: number;
  readonly line: number;
  readonly reverse: boolean;
  readonly rect: Rect;
}

const textRangeStride = 8;

export class TextRangeGeometry implements Iterable<TextRangeBox> {
  readonly #cells: Float64Array;
  readonly #orderedEnds: boolean;

  readonly #lineTop: number | undefined;
  readonly #lineHeight: number | undefined;

  constructor(input: readonly TextRangeBox[] | {
    readonly horizontalPairs: readonly number[]; readonly top: number; readonly height: number;
  }) {
    if ("horizontalPairs" in input) {
      if (input.horizontalPairs.length % 2 !== 0) throw new RangeError("Expected x and width for every character");
      this.#cells = new Float64Array(input.horizontalPairs);
      this.#orderedEnds = true;
      this.#lineTop = input.top;
      this.#lineHeight = input.height;
      return;
    }
    const first = input[0]?.rect;
    if (first && input.every((range, index) => range.line === 0 && !range.reverse &&
        range.start === index && range.end === index + 1 && range.rect.y === first.y && range.rect.height === first.height)) {
      const pairs = new Float64Array(input.length * 2);
      for (let i = 0; i < input.length; i++) {
        const rect = input[i]!.rect;
        pairs[i * 2] = rect.x;
        pairs[i * 2 + 1] = rect.width;
      }
      this.#cells = pairs;
      this.#orderedEnds = true;
      this.#lineTop = first.y;
      this.#lineHeight = first.height;
      return;
    }
    const ranges = input.some((range, index) => index > 0 && input[index - 1]!.start > range.start)
      ? input.slice().sort((left, right) => left.start - right.start) : input;
    let orderedEnds = true;
    let previous = -Infinity;
    const cells = new Float64Array(ranges.length * textRangeStride);
    for (let index = 0; index < ranges.length; index++) {
      const { start, end, line, reverse, rect } = ranges[index]!;
      orderedEnds &&= previous <= end;
      previous = end;
      let at = index * textRangeStride;
      cells[at++] = start;
      cells[at++] = end;
      cells[at++] = line;
      cells[at++] = +reverse;
      cells[at++] = rect.x;
      cells[at++] = rect.y;
      cells[at++] = rect.width;
      cells[at] = rect.height;
    }
    this.#cells = cells;
    this.#orderedEnds = orderedEnds;
  }

  get length(): number { return this.#cells.length / (this.#lineTop === undefined ? textRangeStride : 2); }

  *[Symbol.iterator](): IterableIterator<TextRangeBox> {
    for (let index = 0; index < this.length; index += 1) yield this.#at(index);
  }

  rectangles(start: number, end: number, vertical: boolean): Rect[] {
    const point = start === end;
    let low = 0;
    let high = this.length;
    if (this.#lineTop !== undefined) {
      low = Math.max(0, Math.min(high, point ? Math.ceil(start) - 1 : Math.floor(start)));
    } else if (this.#orderedEnds) {
      while (low < high) {
        const mid = (low + high) >>> 1;
        const limit = this.#cells[mid * textRangeStride + 1]!;
        if (limit > start || point && limit === start) high = mid;
        else low = mid + 1;
      }
    } else {
      while (low < high) {
        const limit = this.#cells[low * textRangeStride + 1]!;
        if (limit > start || point && limit === start) break;
        low += 1;
      }
    }
    if (point) {
      if (this.length === 0) return [];
      const { start: origin, reverse, rect } = this.#at(Math.min(low, this.length - 1));
      const trailing = (start > origin) !== reverse;
      return vertical
        ? [{ ...rect, y: px(rect.y + (trailing ? rect.height : 0)), height: px(0) }]
        : [{ ...rect, x: px(rect.x + (trailing ? rect.width : 0)), width: px(0) }];
    }
    const rects: Rect[] = [];
    const cells = this.#cells;
    if (this.#lineTop !== undefined) {
      const limit = Math.min(Math.ceil(end), this.length);
      if (low >= limit) return rects;
      const y = px(this.#lineTop);
      const height = px(this.#lineHeight!);
      let x = cells[low * 2]!;
      let right = x + cells[low * 2 + 1]!;
      for (let i = low + 1; i < limit; i++) {
        const next = cells[i * 2]!;
        const edge = next + cells[i * 2 + 1]!;
        if (vertical && (next !== x || edge !== right)) {
          rects.push({ x: px(x), y, width: px(right - x), height });
          x = next;
          right = edge;
        } else {
          x = Math.min(x, next);
          right = Math.max(right, edge);
        }
      }
      rects.push({ x: px(x), y, width: px(right - x), height });
      return rects;
    }
    let left = 0, top = 0, right = 0, bottom = 0;
    let previousLine = -1;
    let previousDirection = -1;
    const flush = (): void => {
      if (previousLine !== -1) rects.push({ x: px(left), y: px(top), width: px(right - left), height: px(bottom - top) });
    };
    for (let index = low; index < this.length; index += 1) {
      const at = index * textRangeStride;
      if (cells[at]! >= end) break;
      if (cells[at + 1]! <= start) continue;
      const line = cells[at + 2]!;
      const direction = cells[at + 3]!;
      const x = cells[at + 4]!;
      const y = cells[at + 5]!;
      const x2 = x + cells[at + 6]!;
      const y2 = y + cells[at + 7]!;
      const same = line === previousLine && direction === previousDirection &&
        (vertical ? x === left && x2 === right : y === top && y2 === bottom);
      if (same) {
        left = Math.min(left, x);
        top = Math.min(top, y);
        right = Math.max(right, x2);
        bottom = Math.max(bottom, y2);
      } else {
        flush();
        left = x;
        top = y;
        right = x2;
        bottom = y2;
        previousLine = line;
        previousDirection = direction;
      }
    }
    flush();
    return rects;
  }

  #at(index: number): TextRangeBox {
    if (this.#lineTop !== undefined) {
      return { start: index, end: index + 1, line: 0, reverse: false,
        rect: { x: px(this.#cells[index * 2]!), y: px(this.#lineTop),
          width: px(this.#cells[index * 2 + 1]!), height: px(this.#lineHeight!) } };
    }
    const at = index * textRangeStride;
    const data = this.#cells;
    return {
      start: data[at]!, end: data[at + 1]!, line: data[at + 2]!, reverse: data[at + 3] === 1,
      rect: { x: px(data[at + 4]!), y: px(data[at + 5]!), width: px(data[at + 6]!), height: px(data[at + 7]!) },
    };
  }
}

/** The shaped, positioned glyph run a text fragment carries. */
export interface TextRun {
  readonly ranges?: TextRangeGeometry;
  readonly ascentEm?: number;
  /** The computed `font-size` (cell height) the glyphs are sized to. */
  readonly fontSize: Px;
  /** Computed font-weight (100–900); absent ⇒ 400. */
  readonly fontWeight?: number;
  /**
   * `font-synthesis` gate for fake bolding (RFC 0006): `false` when the
   * computed value lacks `weight` (`none`, `style`, …) — backends must not
   * embolden this run. Absent ⇒ synthesis allowed (spec initial).
   */
  readonly synthesizeBold?: boolean;
  /**
   * `font-synthesis` gate for a fake italic shear. `false` when the computed
   * value lacks `style`. Absent ⇒ synthesis allowed.
   */
  readonly synthesizeStyle?: boolean;
  /**
   * The pen axis the glyph advances step along (RFC 0025): `"y"` inside
   * vertical writing modes — `advance` then measures the VERTICAL pen step.
   * Absent ⇒ `"x"` (horizontal).
   */
  readonly advanceAxis?: "x" | "y";
  /**
   * The writing mode the run was laid out in — `"vertical-rl"` /
   * `"vertical-lr"` / `"sideways-*"` when the text is columnar. Absent ⇒
   * `"horizontal-tb"`.
   */
  readonly writingMode?: string;
  /** The positioned glyphs, relative to the fragment's content-box origin. */
  readonly glyphs: readonly LaidGlyph[];
  /**
   * Border around `::first-letter`, in the same content-box space as `glyphs`.
   * Absent when the pseudo has no drawn border.
   */
  readonly letterBorder?: LetterBorder;
  /**
   * Background of `::first-letter`, in the same content-box space as `glyphs`.
   * The rectangle is the border box. Absent when the pseudo paints no fill.
   */
  readonly letterBackground?: LetterBackground;
  /**
   * `background-image` of `::first-letter`. `x`/`y`/`width`/`height` is the
   * border box (the clip). The origin fields are the padding box. Absent when
   * the pseudo has no url image.
   */
  readonly letterImage?: LetterImage;
  /**
   * Background of `::first-line`, in the same content-box space as `glyphs`.
   * The rectangle covers the first line's glyph run. Absent when that pseudo
   * paints no fill.
   */
  readonly lineBackground?: LetterBackground;
  /**
   * `background-image` of `::first-line`. The clip and the position origin are
   * both the first line's glyph run. Absent when that pseudo has no url image.
   */
  readonly lineImage?: LetterImage;
  /** Underline, overline, or line-through segments for `::first-letter` / `::first-line`. */
  readonly decorations?: readonly TextDecorationMark[];
}

/** One decoration stroke in the text fragment's content-box space. */
export interface TextDecorationMark {
  readonly x: Px;
  readonly y: Px;
  readonly width: Px;
  readonly thickness?: Px;
  readonly vertical?: boolean;
  readonly origin?: NodeId;
  readonly color: Color;
  readonly line: "underline" | "overline" | "line-through";
}

/** A `::first-letter` background image, relative to the text fragment's content origin. */
export interface LetterImage {
  readonly x: Px;
  readonly y: Px;
  readonly width: Px;
  readonly height: Px;
  readonly originX: Px;
  readonly originY: Px;
  readonly originWidth: Px;
  readonly originHeight: Px;
  readonly image: string;
  readonly repeat: string;
  readonly size: string;
  readonly position: string;
}

/** The border-box fill of `::first-letter`, relative to the text fragment's content origin. */
export interface LetterBackground {
  readonly x: Px;
  readonly y: Px;
  readonly width: Px;
  readonly height: Px;
  readonly color: Color;
}

/** One edge of a `::first-letter` border. */
export interface LetterBorderSide {
  readonly width: Px;
  readonly style: "none" | "solid" | "dashed" | "dotted" | "double";
  readonly color: Color;
}

/** The border box of `::first-letter`, relative to the text fragment's content origin. */
export interface LetterBorder {
  readonly x: Px;
  readonly y: Px;
  readonly width: Px;
  readonly height: Px;
  readonly top: LetterBorderSide;
  readonly right: LetterBorderSide;
  readonly bottom: LetterBorderSide;
  readonly left: LetterBorderSide;
}

/** One laid-out box. `node` is a read-only back-reference into the DomTree. */
export interface Fragment {
  /** back-reference to the DOM node, read-only */
  readonly node: NodeId;
  /** the only legal source for getBoundingClientRect */
  readonly box: BoxGeometry;
  readonly effectiveZoom?: number;
  readonly inlineBoxes?: readonly { readonly line: number; readonly box: BoxGeometry; readonly block?: true }[];
  readonly children: readonly FragmentId[];
  readonly paintChildren?: readonly FragmentId[];
  readonly paintOffset?: { readonly x: number; readonly y: number };
  readonly coordinateTransform?: Matrix;
  readonly clipToContentBox?: true;
  readonly svgViewport?: { readonly width: number; readonly height: number };
  readonly collapsedTableBorder?: readonly {
    readonly rect: Rect;
    readonly side: BorderSide;
    readonly vertical: boolean;
    readonly source?: { readonly node: NodeId; readonly edge: "top" | "right" | "bottom" | "left" };
  }[];
  readonly lastBaseline?: Px;
  readonly firstBaseline?: Px;
  readonly lastBaselineX?: Px;
  readonly firstBaselineX?: Px;
  readonly contentFlowHeight?: Px;
  readonly scrollFlowBounds?: Rect;
  readonly rubyOverhang?: {
    readonly left: { readonly cap: number; readonly fontSize: number };
    readonly right: { readonly cap: number; readonly fontSize: number };
  };
  readonly paintStyle?: ComputedStyle;
  readonly pseudoOwner?: NodeId;
  readonly imageFallbackIcon?: Rect;
  readonly controlText?: {
    readonly run: TextRun;
    readonly rect: Rect;
    readonly placeholder: boolean;
  };
  /**
   * The shaped glyph run for a text-bearing leaf fragment (absent for boxes
   * that bear no text). Carrying it on the fragment is how the laid-out text
   * reaches paint, which has no access to the DomTree's text content. Glyph
   * positions are relative to this fragment's content-box origin, so they move
   * with the fragment under `offsetFragment` and need no re-positioning.
   */
  readonly text?: TextRun;
}

/** The laid-out fragment tree. Nominally branded. */
export interface ScrollOffset {
  readonly x: number;
  readonly y: number;
}

export interface ListMarker {
  readonly offset: { readonly x: Px; readonly y: Px };
  readonly run: TextRun;
}

export type FragmentTree = Branded<
  {
    readonly root: FragmentId;
    readonly deferredTop?: number;
    readonly deferredBottom?: number;
    readonly viewportPinned?: boolean;
    readonly fragments: ReadonlyMap<FragmentId, Fragment>;
    readonly viewport?: Rect;
    readonly viewportOverflowSource?: NodeId;
    readonly scrollOffsets?: ReadonlyMap<NodeId, ScrollOffset>;
    readonly listMarkers?: ReadonlyMap<FragmentId, ListMarker>;
  },
  "FragmentTree"
>;
