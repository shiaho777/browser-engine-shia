/**
 * @browser-engine/layout
 *
 * Layout engine (design.md §4.1, §8.2). The query `qLayout` consumes the frozen
 * DomTree + per-node ComputedStyle and produces the {@link FragmentTree} IR —
 * the SINGLE source of truth for geometry (`BoxGeometry`). `getBoundingClient
 * Rect` (task 3.8) reads ONLY a fragment's `borderBox`.
 *
 * ## Phase 1 minimal scope (task 3.7; Requirement 14.1)
 *
 * This is the *minimal block-level* engine that makes the end-to-end vertical
 * slice (`<div>hello</div>` → DOM → cascade → layout → paint → PNG) lay out. It
 * deliberately implements only what Phase 1 needs:
 *
 *   - **Block flow (the default).** Every box that produces a fragment and is
 *     not dispatched to an advanced branch (below) is stacked as a block:
 *     children are laid out top-to-bottom, `cursorY` accumulating each child's
 *     *margin-box* height. `inline` / `inline-block` elements use this same
 *     block algorithm so the slice still produces geometry.
 *   - **`display:none` produces no fragment** (and its subtree is skipped).
 *
 * ## Phase 5-7 advanced layout BRANCHES (task 7.1; Requirement 16.1)
 *
 * `flex` / `grid` / `table` / `float` / positioned layout are added as NEW
 * layout-query BRANCHES dispatched off the element's computed `display` (and
 * `position` / `float`), WITHOUT changing the FragmentTree IR boundary
 * (design.md §8.2 note — "flex/grid/table/float/position 在 Phase 5-7 作为新的
 * layout query 分支加入,不改 IR 边界"). Each branch still produces ordinary
 * {@link Fragment}s carrying {@link BoxGeometry}, so `getBoundingClientRect`,
 * paint, and the geometry single-source property are untouched:
 *
 *   - **`display:flex`** → {@link layout}'s `layoutFlex`: a single-line flex
 *     pass. In the default `row` direction, items are laid along the main axis;
 *     items with a declared width keep it and the remaining main-axis space is
 *     shared EQUALLY among the auto-width items (a genuine, flex-grow-less
 *     distribution), aligned to the cross-start edge. `column` stacks items.
 *   - **`display:grid`** → `layoutGrid`: a basic fixed-column grid that places
 *     children row-major into equal-width cells (`grid-template-columns` modelled
 *     as a positive integer track count), each row as tall as its tallest cell.
 *   - **`display:table`** → `layoutTable`: a basic table laying out
 *     table → rows → cells, columns aligned to a shared cell width and each row
 *     as tall as its tallest cell.
 *   - **`float:left` / `float:right`** (handled inside block flow) → the floated
 *     box is shifted to the container's left/right edge and taken out of the
 *     vertical flow, so following content flows beside it (its `cursorY` is not
 *     advanced by the float).
 *   - **`position:relative` / `position:absolute`** (handled inside block flow)
 *     → a relative box is laid out in normal flow then visually offset by its
 *     insets (the space it occupied is preserved); an absolute box is removed
 *     from flow and positioned at its insets relative to the container.
 *
 * The default block/inline path (no `flex`/`grid`/`table`, no `float`, static
 * position) is byte-for-byte unchanged, so all Phase 1-4 tests stay green and
 * the block-flow y-monotonic invariant still holds for that path.
 *
 * ### Reading layout properties defensively (the pending generator extension)
 *
 * The cascade `generator` does NOT yet emit the properties these branches
 * consult — `position`, `top`/`right`/`bottom`/`left`, `float`,
 * `flex-direction`, `grid-template-columns` — nor even `display:table`: its
 * property table currently carries only color / display / width / height /
 * margin / background-color / font-size. So **real cascade output never triggers
 * an advanced branch**, and a plain document exercises only the block/inline
 * path. Exactly as task 5.8 did for `border`, each extra property is read
 * DEFENSIVELY off `ComputedStyle`'s open `[k: string]: unknown` index signature,
 * narrowed to the expected shape only when present and well-formed (else a sane
 * fallback). The branches + dispatch are genuinely implemented and tested with a
 * synthetic `ComputedStyle` that carries those properties, proving the
 * Layout_Engine SUPPORTS these modes (Req 16.1). Wiring them as real generated
 * CSS properties (so the cascade emits them) is a PENDING generator
 * property-table extension; once it lands, these same branches consume the typed
 * fields with no IR-boundary change.
 *   - **Text** is laid out by `layoutInline` (task 5.7): the injected
 *     {@link TextShaper} shapes the run into glyph advances, and a real
 *     shape-then-break algorithm wraps the advances into LINE BOXES against the
 *     containing inline width, breaking at whitespace. See `layoutInline` below
 *     for the wrapped-text fragment representation.
 *   - **Width/height/margin** resolve from `ComputedStyle` (Requirement 14.2):
 *     `width:auto` fills the containing block minus horizontal margins;
 *     `height:auto` is the content height (the accumulated child margin-box
 *     heights). Phase 1 has no padding or border, so contentBox = paddingBox =
 *     borderBox in size, and the margin box is the border box grown by margins.
 *
 * ## Key invariant (design.md §8.2)
 *
 * Within any block container, the laid-out children's `marginBox.y` is
 * **monotonically non-decreasing** in the block-flow direction, and the
 * container's content height equals the last in-flow child's **border-box
 * bottom** — under margin collapsing (RFC 0003) adjoining vertical margins
 * fold into one gap, so the raw sum of margin-box heights overcounts. The
 * collapse follows CSS 2.1 §8.3.1 (sibling adjacency, parent/first-and-last-
 * child edges, empty-block self-collapse) gated on the spec's barriers
 * (borders, padding, clearance, BFC boundaries via the shared
 * {@link BlockFormattingContext} registry).
 *
 * ## Coordinate system
 *
 * Each fragment's `BoxGeometry` is expressed **relative to its containing block**
 * (the parent's content origin), matching design.md §6 ("相对包含块"). Because
 * Phase 1 has no padding/border, a parent's content origin coincides with its
 * border-box origin, so absolute coordinates (task 3.8) are a simple ancestor
 * accumulation. Offsetting a child shifts only that child's own box; its
 * descendants stay relative to it.
 *
 * ## Purity & the existing signature (Requirement 2.7)
 *
 * `layout(dom, computedStyleOf)` is a PURE, deterministic function of its inputs
 * (no shared mutable state; all scaffolding is local), so it is safe as the
 * memoized `qLayout` query — memoization/invalidation are the kernel's job, not
 * layout's. The result is `deepFreeze`-d (Requirement 3.2). The root containing
 * width defaults to {@link DEFAULT_VIEWPORT_WIDTH} (a documented constant) and
 * can be overridden via the optional `options.viewportWidth`, keeping the
 * `cli/pipeline.ts` call site (`layout(dom, styleOf)`) compiling unchanged. The
 * {@link TextShaper} used for inline text defaults to `defaultShaper` (the
 * metrics placeholder) and can be overridden via `options.shaper` so a HarfBuzz
 * adapter is injected WITHOUT changing the call site (Req 8.1 / 8.3).
 *
 * This module imports ONLY the frozen IR (`@browser-engine/ir`) — the single
 * sanctioned inter-stage channel — so it never reaches across a stage boundary
 * (`local/no-cross-stage-import`). It receives `ComputedStyle` through the
 * injected `computedStyleOf` callback rather than importing the cascade.
 */
import { contentLanguageOf, deepFreeze, DEFAULT_MARKER_TEXT_STYLE, directlyAssignedNodes, containsPaint, effectiveZoom, evaluateCalc, fragmentId, IDENTITY_MATRIX, inputButtonLabelOf, inputTypeOf, isHtmlElement, isSpecifiedCalc, isSvgForeignObject, lineHeightInPixels, localizedCase, mulMatrix, nodeId, nodePositions, optionLabel, projectRect, pseudoElementNodeId, px, readCssString, resolveLengthPercentage, selectDisplayOption, selectOptionGroup, selectOptions, STANDARD_FONT_FAMILY, styleWithZoom, textControlKind, textControlValueOf, textDecorationInsets, TextRangeGeometry, unionRect, SVG_NAMESPACE } from "@browser-engine/ir";
import { finishFragments, freezeGlyphs, flowMiss, FlowFragments, PackedFragments, ProjectedFragments, RetainedFlow, ViewportFragments } from "./retained-flow.js";
export { RetainedFlow, retainedFragmentIndex, fragmentIndexSource, indexForTree } from "./retained-flow.js";
import { svgGeometryField } from "@browser-engine/ir";
import type {
  BoxGeometry,
  ComputedStyle,
  DomNode,
  DomTree,
  Edges,
  Fragment,
  FragmentId,
  FragmentTree,
  ImageIntrinsicSize,
  Color,
  LaidGlyph,
  ListMarker,
  Matrix,
  NodeId,
  Px,
  Rect,
  TextRangeBox,
  TextRun,
  TextDecorationMark,
} from "@browser-engine/ir";

import { defaultShaper, fontLineBounds, roundedFontAscent, shapeLineCached } from "./text-shaper.js";
import { resolveTableBorders, type TableBorderArea } from "./table-borders.js";
import type { CssFontSelection, FontLineMetrics, ShapedGlyph, ShapedRun, ShapingFont, TextShaper } from "./text-shaper.js";
import { walkFragmentPositions } from "./hit-test.js";
import { svgLength, svgTransform, svgViewBox, svgViewport } from "./svg-embedded.js";
export { svgLength, svgTransform, svgViewBox, svgViewport } from "./svg-embedded.js";
export { fragmentBorderBox, hitTest, walkFragmentPositions } from "./hit-test.js";

export const PACKAGE_NAME = "@browser-engine/layout" as const;

// The text-shaping seam (design.md §8.2; Requirements 15.3, 8.1, 8.3). Inline
// layout shapes + breaks text through the abstract {@link TextShaper}; the
// concrete shaper (the metrics placeholder today, a HarfBuzz adapter tomorrow)
// is injected via `layout(..., { shaper })`. Re-exported here so consumers
// import the seam alongside `layout`.
export {
  defaultShaper,
  fontLineBounds,
  metricsShaper,
  proportionalShaper,
  proportionalAdvanceEm,
  METRICS_ADVANCE_RATIO,
  shapeLineCached,
  clearShapingCache,
  trimShapingCache,
} from "./text-shaper.js";
export type {
  CssFontSelection,
  ShapedGlyph,
  ShapedRun,
  ShapingFont,
  TextShaper,
} from "./text-shaper.js";

// getBoundingClientRect (task 3.8) — reads geometry ONLY from the FragmentTree's
// borderBox (design.md §8.4; Requirement 3.4). Lives in its own module; re-
// exported here so consumers (e.g. the generated DOM surface) import it from the
// layout package alongside `layout`.
export { getBoundingClientRect } from "./bounding-rect.js";

// Bidi text ordering + complex-script itemization (task 9.1; Requirement 17.1).
// The engine-owned half of international text: UAX #9 base direction, embedding
// levels, visual reordering, directional runs, and script itemization that a
// reused complex-script shaper (HarfBuzz) is invoked per run on.
export {
  BIDI_CTRL,
  baseDirection,
  bidiClass,
  bidiRuns,
  bidiVisualRuns,
  reorderVisual,
  resolveLevels,
  runScriptTag,
  scriptOf,
  scriptRuns,
  visualOrderParts,
  type BidiClass,
  type BidiPiece,
  type BidiRun,
  type Direction,
  type Script,
  type ScriptRun,
  type VisualPart,
} from "./bidi.js";
export { breakUnits, lbClass, pairBreak } from "./linebreak.js";
export type { BreakOptions, BreakUnit, LBClass } from "./linebreak.js";

import {
  BIDI_CTRL,
  bidiVisualRuns,
  logicalOrderParts,
  simpleLtrText,
  reorderLine,
  runScriptTag,
  type BidiPiece,
  type LogicalPart,
} from "./bidi.js";
import {
  breakUnits,
  dictionaryBreakPositions,
  dictionaryWords,
  graphemeBreakPositions,
  graphemeSegments,
  hasContextualBreaks,
  hasDictionaryText,
  type BreakOptions,
  type BreakUnit,
  type DictionaryBreakContext,
} from "./linebreak.js";
import { VERTICAL_ORIENTATION_RANGES } from "./generated/vertical-orientation.js";
import { BlockFormattingContext } from "./bfc.js";

/**
 * The default root containing width, in CSS pixels — the viewport width an
 * `auto`-width block fills when nothing overrides it. 800px is a conventional
 * minimal viewport; Phase 1 needs only *a* stable, documented choice so layout
 * is deterministic. Override per call via {@link LayoutOptions.viewportWidth}.
 */
export const DEFAULT_VIEWPORT_WIDTH: Px = px(800);

/**
 * The default viewport height, in CSS pixels — the height the quirks-mode
 * full-canvas root (see {@link LayoutOptions.quirksMode}) stretches an
 * auto-height root to. 600px pairs with the 800px default width (a conventional
 * minimal viewport). Override per call via {@link LayoutOptions.viewportHeight}.
 */
export const DEFAULT_VIEWPORT_HEIGHT: Px = px(600);

export function isReplacedElement(node: DomNode): boolean {
  const tag = node.tag;
  if (!isHtmlElement(node)) return node.namespaceURI === SVG_NAMESPACE && tag === "svg";
  if (tag === "img" || tag === "svg" || tag === "iframe" || tag === "canvas" || tag === "video") return true;
  if (tag === "embed" || tag === "object" && node.embeddedContent !== undefined) return true;
  if (tag === "audio") return node.attrs?.has("controls") === true;
  if (tag === "textarea" || tag === "select") return true;
  return tag === "input" && inputTypeOf(node) !== "hidden";
}

/** Options for {@link layout}. All optional, so `layout(dom, styleOf)` is valid. */
export interface LayoutOptions {
  readonly viewportFirst?: boolean;
  readonly previousScrollY?: number;
  readonly deferGlyphs?: boolean;
  readonly textRangeGeometry?: boolean;
  readonly clipMaxY?: number;
  /** Decoded intrinsic dimensions for replaced elements (post-decode relayout).
   *  When present, an `<img>`'s decoded size outranks its width/height attrs. */
  readonly imageOf?: (node: NodeId) => { width: number; height: number; broken?: true; intrinsicSize?: ImageIntrinsicSize } | undefined;
  /** The root containing-block width. Defaults to {@link DEFAULT_VIEWPORT_WIDTH}. */
  readonly viewportWidth?: Px;
  /**
   * The text-shaping library used by inline layout (Req 15.3 / 8.1 / 8.3).
   * Defaults to {@link defaultShaper} (the metrics placeholder); inject a
   * HarfBuzz adapter here to swap in real shaping without touching the call
   * site or the line-breaking algorithm.
   */
  readonly shaper?: TextShaper;
  readonly quirksMode?: boolean;
  /**
   * The viewport height the quirks-mode full-canvas root stretches to (used only
   * when {@link quirksMode} is `true`). Defaults to {@link DEFAULT_VIEWPORT_HEIGHT}.
   */
  readonly viewportHeight?: Px;
  readonly scrollX?: number;
  readonly scrollY?: number;
  readonly scrollOffsets?: FragmentTree["scrollOffsets"];
  /**
   * RFC 0038 incremental layout: a caller-owned subtree-reuse cache that
   * survives across `layout()` calls. When supplied, layoutNode checks each
   * element that establishes an independent formatting context (BFC root,
   * flex/grid/table/multicol/ruby container, replaced element, or a flex/grid
   * ITEM — all layout boundaries whose internal geometry depends only on
   * their own subtree plus the incoming containing-block size) against the
   * cache; a clean hit replays the recorded fragment subtree under FRESH
   * fragment ids, so the emitted tree keeps unique ids and stays frozen.
   *
   * Correctness contract — the caller MUST keep this honest:
   *  - `clean(id)` answers "this node's subtree content and every ancestor's
   *    style-affecting inputs are unchanged since the damage snapshot"; a
   *    conservative `false` is always safe.
   *  - `epoch` is bumped by the caller on ANY global input change: viewport
   *    size, scrollY, stylesheet set, writing-mode plumbing.
   *  - A subtree that pushed out-of-flow requests to an enclosing containing
   *    block is NEVER cached (its static-position inputs live outside).
   * Nodes that are not boundaries — plain in-flow blocks — always re-lay out:
   * their contents observe sibling floats and margin collapse from outside.
   */
  readonly incremental?: IncrementalLayout;
}

/**
 * RFC 0038: one cached layout boundary — the fragments a single `layoutNode`
 * call emitted for an isolated subtree, together with the external inputs the
 * layout consumed. Fragment objects are shared verbatim with older trees
 * (they are frozen); on reuse they are re-registered under fresh ids.
 */
export interface CachedSubtree {
  /**
   * The subtree's root fragment AS RETURNED by the producing dispatch —
   * unregistered (the parent's placement pass offsets and registers it). It
   * replays by cloning under the caller's own placement, so positions in the
   * parent can change freely.
   */
  readonly root: Fragment;
  /**
   * Every fragment created while laying the subtree out — the descendants
   * `root.children` links reach into. The root itself is NOT here.
   */
  readonly descendants: ReadonlyMap<FragmentId, Fragment>;
  /** External inputs the internal layout consumed. */
  readonly width: number;
  readonly containingHeight: number; // -1 when absent
  readonly forceContentHeight: number;
  readonly forcedContentWidth: number;
  readonly textRangeGeometry?: true;
  readonly insideMarkerTexts?: ReadonlyMap<NodeId, string>;
  readonly postLayout?: number;
  /** The {@link IncrementalLayout.epoch} the entry was produced under. */
  readonly epoch: number;
}

const stickyPass = 1;
const markerPass = 2;
const listPass = 4;
const emptyDescendants: ReadonlyMap<FragmentId, Fragment> = new Map();

function subtreeValid(items: CachedSubtree["descendants"], root: Fragment): boolean {
  for (const id of root.children) {
    const child = items.get(id);
    if (!child || child.children.length && !subtreeValid(items, child)) return false;
  }
  return true;
}

const blockPlacements = new WeakMap<CachedSubtree, {
  style: ComputedStyle;
  fragment: Fragment;
  z: number;
}>();

export class LayoutFragmentCache extends Map<NodeId, CachedSubtree> {
  #cost = 0;
  #packed: { live: WeakRef<FragmentTree["fragments"]>; cost: number } | undefined;
  #background = false;
  constructor(readonly capacity = 65536) { super(); }

  get limit(): number { return this.#background ? Math.min(this.capacity, 2048) : this.capacity; }
  get background(): boolean { return this.#background; }

  setBackground(background: boolean): void {
    this.#background = background;
    if (!background) this.#packed = undefined;
    if (background) this.trimBackground(this.limit);
  }

  trimBackground(budget: number, live?: FragmentTree["fragments"]): void {
    if (!this.#background) return;
    const limit = Math.min(this.limit, Math.max(0, Math.floor(budget)));
    if (this.#cost <= limit) return;
    if (live instanceof Map && this.#cost <= this.limit) {
      if (this.#packed && this.#packed.cost <= limit && this.#packed.live.deref() === live) return;
      const slots = 16;
      let remaining = limit * slots;
      for (const [id, entry] of this) {
        if (remaining < slots / 2) {
          this.delete(id);
          continue;
        }
        const items = entry.descendants;
        let shared = items.size <= PackedFragments.limit;
        if (items instanceof PackedFragments) shared = shared && items.matches(live);
        else if (shared) for (const [key, fragment] of items) {
          if (live.get(key) !== fragment) {
            shared = false;
            break;
          }
        }
        const packedItems = shared && items.size && !(items instanceof PackedFragments) ? new PackedFragments(items) : items;
        const cost = shared ? packedItems instanceof PackedFragments && packedItems.dense ? slots / 2 + items.size : slots
          : (items.size + 1) * slots;
        if (cost > remaining || !shared && items.size + 1 > limit / 4) {
          this.delete(id);
          continue;
        }
        remaining -= cost;
        if (packedItems !== items) {
          const packed = { ...entry, descendants: packedItems };
          const placement = blockPlacements.get(entry);
          if (placement) blockPlacements.set(packed, placement);
          super.set(id, packed);
        }
      }
      this.#packed = { live: new WeakRef(live), cost: limit - remaining / slots };
      return;
    }
    for (const [id, entry] of this) {
      if (entry.descendants.size >= limit / 4) this.delete(id);
      if (this.#cost <= limit) return;
    }
    this.#trim(limit);
  }

  #trim(limit: number): void {
    for (const key of this.keys()) {
      if (this.#cost <= limit) break;
      this.delete(key);
    }
  }

  override delete(key: NodeId): boolean {
    const previous = super.get(key);
    if (!previous) return false;
    this.#cost -= 1 + previous.descendants.size;
    return super.delete(key);
  }

  override clear(): void {
    super.clear();
    this.#packed = undefined;
    this.#cost = 0;
  }

  override set(key: NodeId, value: CachedSubtree): this {
    this.#packed = undefined;
    this.delete(key);
    const cost = 1 + value.descendants.size;
    if (cost > this.limit) return this;
    if (this.#cost + cost > this.limit) {
      const room = this.limit - cost;
      this.#trim(room >= 4096 ? room - Math.min(1024, room >>> 5) : room);
    }
    this.#cost += cost;
    return super.set(key, value);
  }
}

/**
 * RFC 0038: caller-owned damage + reuse store for incremental layout. One
 * instance lives on the session and is passed into every `layout()` call.
 */
export interface IncrementalLayout {
  readonly flow?: RetainedFlow;
  /**
   * "The subtree rooted at `id` is byte-for-byte what the producing run
   * saw" — no attribute/style/content mutations inside it and no
   * content-dirty ancestor (inherited styles can change a clean subtree).
   * Structural dirt on an ANCESTOR (a sibling insert above) does NOT taint
   * the node — its internal layout only depends on itself and the incoming
   * containing size; it simply lands at a new position.
   */
  readonly clean: (id: NodeId) => boolean;
  /** NodeId → last producing run's subtree. Callers may pre-seed or clear. */
  readonly entries: Map<NodeId, CachedSubtree>;
  readonly intrinsic?: Map<NodeId, { epoch: number; minOuter?: number; maxOuter?: number; minInner?: number;
    maxInner?: number; minRoot?: number; maxRoot?: number }>;
  /**
   * Global-invalidations stamp: bump whenever anything outside the tracked
   * damage set can change layout (viewport, scrollY, stylesheet set, shaper
   * config). Entries produced under another epoch are ignored.
   */
  epoch: number;
  /**
   * Fragment-id high-water mark across layout calls. Replayed subtrees keep
   * their cached ids, so new ids must start above every live cached id.
   * The layout pass maintains this; callers only need to keep the field.
   */
  nextId?: number;
  /**
   * Optional counters — hit/miss/tainted stores for benchmark evidence. The
   * engine never reads them.
   */
  readonly stats?: { hits: number; misses: number; stores: number; bypassed: number };
}

/** A box with no margins on any edge (text/leaf boxes carry no margin in Phase 1). */
const ZERO_MARGIN: Edges<Px> = {
  top: px(0),
  right: px(0),
  bottom: px(0),
  left: px(0),
};

/**
 * Lay the document out into a {@link FragmentTree} (design.md §8.2).
 *
 * @param dom the frozen DomTree IR.
 * @param computedStyleOf accessor for a node's frozen, geometry-free ComputedStyle.
 * @param options optional layout parameters (e.g. the root containing width).
 * @returns the deep-frozen FragmentTree — the sole source of geometry.
 */
export function layout(
  dom: DomTree,
  computedStyleOf: (node: NodeId) => ComputedStyle,
  options?: LayoutOptions,
): FragmentTree {
  return finishSteps(layoutSegments(dom, computedStyleOf, options, false));
}

type LayoutSteps<T> = Generator<void, T, void>;

function finishSteps<T>(steps: LayoutSteps<T>): T {
  let step = steps.next();
  while (!step.done) step = steps.next();
  return step.value;
}

export function* layoutSegments(dom: DomTree, computedStyleOf: (node: NodeId) => ComputedStyle,
  options?: LayoutOptions, segmented = true): LayoutSteps<FragmentTree> {
  try {
    return yield* layoutPass(dom, computedStyleOf, options, segmented);
  } catch (error) {
    if (error !== flowMiss || !options?.incremental?.flow) throw error;
    const incremental = options.incremental;
    options.incremental.flow.clear();
    incremental.entries.clear();
    return yield* layoutPass(dom, computedStyleOf, options, segmented);
  }
}

function placeHorizontalGlyph(g: ShapedGlyph, x: number, y: number): LaidGlyph {
  const glyph = { glyphId: g.glyphId, faceIndex: g.faceIndex, x: px(x), y: px(y), advance: g.advance };
  if (!g.invisible && g.sizeScale === undefined && !g.variations && !g.verticalOrigin) return glyph;
  return { ...glyph, ...(g.invisible ? { invisible: true } : {}),
    ...(g.sizeScale === undefined ? {} : { sizeScale: g.sizeScale }),
    ...(g.variations ? { variations: g.variations } : {}),
    ...(g.verticalOrigin ? { verticalOrigin: g.verticalOrigin } : {}) };
}

interface LinePrefix {
  text: string;
  runs: readonly ShapedRun[];
  advance: number;
  above: number;
  below: number;
}

const placedPrefixes = new WeakMap<readonly ShapedRun[], null | {
  shift: number;
  glyphs: readonly LaidGlyph[];
  pairs: readonly number[] | undefined;
  advance: number;
}>();

function positionShortLine(runs: readonly ShapedRun[], gap: number, leading: number, shift: number,
  pairs: number[] | undefined, tail: ShapedRun | undefined, deferred = false): LaidGlyph[] {
  const previous = tail && deferred ? placedPrefixes.get(runs) : undefined;
  const saved = previous && previous.shift === shift && (!pairs || previous.pairs) ? previous : undefined;
  const glyphs: LaidGlyph[] = saved ? saved.glyphs.slice() : [];
  if (pairs && saved?.pairs) pairs.push(...saved.pairs);
  let x = saved?.advance ?? 0;
  const count = runs.length + (tail ? 1 : 0);
  for (let index = saved ? runs.length : 0; index < count; index++) {
    if (!saved && index && gap) {
      pairs?.push(x, gap);
      x += gap;
    }
    const last = index === runs.length;
    if (last && previous === null) {
      placedPrefixes.set(runs, { shift, glyphs: glyphs.slice(), pairs: pairs?.slice(), advance: x });
    }
    const run = last ? tail! : runs[index]!;
    let pen = 0;
    for (const g of run.glyphs) {
      const next = pen + g.advance;
      pairs?.push(x + pen, Math.max(0, next - pen));
      glyphs.push(placeHorizontalGlyph(g, x + (pen + g.xOffset), leading + g.yOffset + shift));
      pen = next;
    }
    x += run.advance;
  }
  return glyphs;
}

function readWritingMode(style: ComputedStyle): string {
  const v =
    typeof style["writingMode"] === "string"
      ? style["writingMode"].trim().toLowerCase()
      : "horizontal-tb";
  return v === "vertical-rl" || v === "vertical-lr" ||
    v === "sideways-rl" || v === "sideways-lr"
    ? v
    : "horizontal-tb";
}

function zeroEdges(edges: Edges<Px>): boolean {
  return edges.left === 0 && edges.right === 0 && edges.top === 0 && edges.bottom === 0;
}

function zeroMargins(style: ComputedStyle): boolean {
  return (style["marginLeft"] ?? 0) === 0 && (style["marginRight"] ?? 0) === 0 &&
    (style["marginTop"] ?? 0) === 0 && (style["marginBottom"] ?? 0) === 0 && zeroEdges(style.margin);
}

function checkedFlexWidth(style: ComputedStyle, available: Px): number | undefined {
  const cached = fixedItemWidths.get(style);
  if (cached?.available === available) return cached.width;
  const width = style["width"];
  const align = readAlignSelf(style);
  if (typeof width !== "number" || !Number.isFinite(width) || width < 0 || style.display !== "block" ||
      readOrder(style) !== 0 || readFlexGrow(style) !== 0 || readPosition(style) !== "static" ||
      readFloat(style) !== "none" || readWritingMode(style) !== "horizontal-tb" || establishesMulticol(style) ||
      (style["flexBasis"] ?? "auto") !== "auto" || (style["height"] ?? "auto") !== "auto" ||
      ((style["minHeight"] ?? "auto") !== "auto" && style["minHeight"] !== 0) ||
      ((style["minWidth"] ?? "auto") !== "auto" && style["minWidth"] !== 0) ||
      (style["maxWidth"] ?? "none") !== "none" || (style["maxHeight"] ?? "none") !== "none" ||
      (align !== "auto" && align !== "stretch") || aspectRatioOf(style) !== null || effectiveZoom(style) !== 1 ||
      !zeroMargins(style) || !zeroEdges(resolvePadding(style, available)) ||
      !zeroEdges(resolveBorder(style))) return;
  if (Object.isFrozen(style)) fixedItemWidths.set(style, { available, width });
  return width;
}

type ItemWidthReader = (child: DomNode, parent: ComputedStyle) => Px | undefined;

function fixedRowWidth(children: readonly NodeId[], available: Px, gap: number,
  nodes: DomTree["nodes"] | ((id: NodeId) => DomNode | undefined), activeStyleOf: StyleReader,
  target?: DomNode, knownWidth?: (style: ComputedStyle) => Px | undefined, position?: { offset: number },
  itemWidth?: ItemWidthReader, parent?: ComputedStyle): Px | undefined {
  let selected = target ? undefined : available;
  let used = 0;
  let count = 0;
  for (let i = 0; i < children.length; i++) {
    const id = children[i]!;
    const node = target?.id === id ? target : typeof nodes === "function" ? nodes(id) : nodes.get(id);
    if (parent && (node?.kind === "comment" ||
        node?.kind === "text" && readWhiteSpace(parent) === "normal" && !/[^\t\n\f\r ]/.test(node.text ?? ""))) continue;
    if (node?.kind !== "element" || isReplacedElement(node) || isSvgForeignObject(node)) return;
    let width: number | undefined = itemWidth && parent ? itemWidth(node, parent) : undefined;
    if (width === undefined) {
      const style = activeStyleOf(id);
      if (parent && style.display === "none" && node !== target) continue;
      width = knownWidth?.(style) ?? checkedFlexWidth(style, available);
      if (width === undefined || node === target && !untransformed(style)) return;
    }
    if (node === target) {
      if (position) position.offset = used + count * gap;
      selected = px(width);
    }
    used += width;
    count++;
  }
  return used + gap * (count - 1) <= available ? selected : undefined;
}

function untransformed(style: ComputedStyle): boolean {
  return (style["transform"] ?? "none") === "none" && (style["translate"] ?? "none") === "none" &&
    (style["scale"] ?? "none") === "none" && (style["rotate"] ?? "none") === "none";
}

function measurableBlock(style: ComputedStyle): boolean {
  return effectiveZoom(style) === 1 && readWritingMode(style) === "horizontal-tb" && readDirection(style) !== "rtl" &&
    readPosition(style) === "static" && style["position"] !== "sticky" && readFloat(style) === "none" &&
    readClear(style) === "none" && !establishesMulticol(style) && !isScrollContainer(style) &&
    !isIntrinsicSize(style["width"]) && !isIntrinsicSize(style["minWidth"]) && !isIntrinsicSize(style["maxWidth"]) &&
    !isIntrinsicSize(style["minHeight"]) && !isIntrinsicSize(style["maxHeight"]) && aspectRatioOf(style) === null &&
    style["beforeContent"] === undefined && style["afterContent"] === undefined && untransformed(style) &&
    zeroMargins(style);
}

function measurableElement(node: DomNode | undefined): node is DomNode {
  return isHtmlElement(node) && node.shadow === undefined && node.tag !== "slot" && node.tag !== "button" &&
    !isReplacedElement(node);
}

type StyleReader = (id: NodeId) => ComputedStyle;

const flowBlockSize = 32;
const noLineChildren: readonly FragmentId[] = Object.freeze([]);
const collapsedSpaceBox = deepFreeze(buildBoxAtOrigin(ZERO_MARGIN, px(0), px(0)));

function fixedRowGap(style: ComputedStyle, width: Px): number | undefined {
  if (style.display !== "flex" || (style["flexDirection"] ?? "row") !== "row" ||
      (style["flexWrap"] ?? "nowrap") !== "nowrap" || (style["alignItems"] ?? "stretch") !== "stretch") return;
  const justify = style["justifyContent"] ?? "normal";
  if (justify !== "normal" && justify !== "start" && justify !== "flex-start") return;
  return style["columnGap"] === "normal" ? 0 : columnGap(style, width);
}

export class FlowMeasurements {
  readonly #rows: ReturnType<typeof nodePositions>;
  readonly #sizes = new WeakMap<ComputedStyle, BoxGeometry>();
  #variants: WeakMap<ComputedStyle, { box: BoxGeometry; gap: number }> | undefined;
  #lastIndex = -1;
  #firstRow = 0;
  #lastRow = -1;
  #stride = 1;
  #firstDirty = -1;
  #secondDirty = -1;
  #additionalDirty: Set<number> | undefined;
  #base: BoxGeometry | undefined;
  #exception: BoxGeometry | undefined;
  #exceptionRow = -1;
  #overrides: Map<number, BoxGeometry> | undefined;
  #boxes: (BoxGeometry | undefined)[] | undefined;
  #sums: Float64Array | undefined;
  #ownerBox: BoxGeometry | undefined;
  #itemBox: BoxGeometry | undefined;
  #positioned: BoxGeometry | undefined;
  #positionedRow = -1;
  readonly #itemPosition = { offset: 0 };
  #total = 0;
  #valid = true;

  private constructor(readonly owner: NodeId, readonly children: readonly NodeId[],
    readonly x: number, readonly y: number, readonly width: Px,
    readonly padding: Edges<Px>, readonly border: Edges<Px>,
    private readonly template?: (style: ComputedStyle) => ComputedStyle | undefined) {
    this.#rows = nodePositions(children);
  }

  static create(dom: DomTree, owner: DomNode, styleOf: StyleReader, viewportWidth: Px,
    reuse?: (node: DomNode, position: number) => ComputedStyle | undefined,
    template?: (style: ComputedStyle) => ComputedStyle | undefined,
    run?: (seed: DomNode, start: number, stride: number, accepts: (style: ComputedStyle) => boolean) => number
  ): FlowMeasurements | undefined {
    if (owner.tag === "html" || owner.tag === "body" || dom.nodes.get(dom.root)?.documentMode === "quirks") return;
    const path: DomNode[] = [];
    let node: DomNode | undefined = owner;
    while (node && node.id !== dom.root) {
      if (!measurableElement(node) || node.parent === null) return;
      path.push(node);
      node = dom.nodes.get(node.parent);
    }
    if (!node || node.kind !== "document") return;
    let x = 0, y = 0, width = viewportWidth;
    for (let i = path.length - 1; i >= 0; i--) {
      const block = path[i]!;
      const style = styleOf(block.id);
      if (style.display !== "block" || !measurableBlock(style) || readAlignContent(style) !== "stretch" ||
          readWhiteSpace(style) !== "normal" || (style["height"] ?? "auto") !== "auto" ||
          (style["minHeight"] ?? "auto") !== "auto" && style["minHeight"] !== 0 ||
          (style["maxHeight"] ?? "none") !== "none") return;
      for (const id of node.children) {
        if (id === block.id) continue;
        const sibling = dom.nodes.get(id);
        if (sibling?.kind === "text" && /[^\t\n\f\r ]/.test(sibling.text ?? "")) return;
        if (sibling?.kind === "element" && styleOf(id).display !== "none") return;
      }
      const padding = resolvePadding(style, width);
      const border = resolveBorder(style);
      width = resolveWidth(style, width, ZERO_MARGIN, padding, border);
      if (block === owner) {
        const flow = new FlowMeasurements(owner.id, owner.children, x, y, width, padding, border, template);
        let retry = 0;
        const accepts = (style: ComputedStyle) => (style.display === "flex" || style.display === "grid") &&
          flow.#sizes.get(style) === flow.#base;
        for (let row = 0; row < owner.children.length; row++) {
          const child = dom.nodes.get(owner.children[row]!);
          if (child?.kind === "comment" || child?.kind === "text" && !/[^\t\n\f\r ]/.test(child.text ?? "")) {
            continue;
          }
          if (!flow.#boxes) {
            if (flow.#lastRow < 0) flow.#firstRow = row;
            else if (flow.#lastRow === flow.#firstRow) flow.#stride = row - flow.#lastRow;
            else if (row - flow.#lastRow !== flow.#stride) flow.#materialize(row);
            flow.#lastRow = row;
          }
          if (!flow.#measureRow(row, dom, styleOf, reuse, child)) return;
          if (run && child && flow.#base && !flow.#boxes && row > flow.#firstRow && row >= retry &&
              row + 12 < owner.children.length) {
            const end = run(child, row, flow.#stride, accepts);
            if (end > row) {
              flow.#total += (end - row) / flow.#stride * flow.#base.borderBox.height;
              flow.#lastRow = row = end;
            }
            retry = row + 8;
          }
        }
        if (!Number.isSafeInteger(flow.#total * 64)) return;
        if (flow.#boxes) flow.#indexBlocks(flow.#boxes);
        return flow;
      }
      x += padding.left + border.left;
      y += padding.top + border.top;
      node = block;
    }
    return;
  }

  #materialize(count: number): (BoxGeometry | undefined)[] {
    if (this.#boxes) return this.#boxes;
    const boxes = new Array<BoxGeometry | undefined>(this.children.length);
    const end = Math.min(count, this.#lastRow + 1);
    if (this.#stride === 1) boxes.fill(this.#base, this.#firstRow, end);
    else for (let i = this.#firstRow; i < end; i += this.#stride) boxes[i] = this.#base;
    if (this.#exception) boxes[this.#exceptionRow] = this.#exception;
    this.#exception = undefined;
    this.#exceptionRow = -1;
    this.#boxes = boxes;
    return boxes;
  }

  #indexBlocks(boxes: readonly (BoxGeometry | undefined)[]): void {
    if (boxes.length <= flowBlockSize) return;
    const sums = this.#sums = new Float64Array(Math.ceil(boxes.length / flowBlockSize));
    let total = 0;
    for (let k = 1, row = 0; k < sums.length; k++) {
      while (row < k * flowBlockSize) total += boxes[row++]?.borderBox.height ?? 0;
      sums[k] = total;
    }
    for (let k = sums.length - 1; k > 0; k--) sums[k] = sums[k]! - sums[k & (k - 1)]!;
  }

  #setException(row: number, box: BoxGeometry, count: number): void {
    if (box === this.#base) {
      if (this.#exceptionRow === row) {
        this.#exceptionRow = -1;
        this.#exception = undefined;
      }
    } else if (!this.#exception || this.#exceptionRow === row) {
      this.#exceptionRow = row;
      this.#exception = box;
    } else if (row === 2 && count === 2 && this.#exceptionRow === 1 && this.#exception === box) {
      this.#exception = this.#base;
      this.#exceptionRow = 0;
      this.#base = box;
    } else {
      const boxes = this.#materialize(count);
      if (count === boxes.length) this.#indexBlocks(boxes);
      boxes[row] = box;
    }
  }

  #at(index: number): BoxGeometry | undefined {
    if (this.#boxes) return this.#boxes[index];
    if (index < this.#firstRow || index > this.#lastRow || (index - this.#firstRow) % this.#stride) return;
    return index === this.#exceptionRow ? this.#exception : this.#overrides?.get(index) ?? this.#base;
  }

  #rowOffset(index: number): number {
    if (!this.#boxes) {
      const height = this.#base!.borderBox.height;
      let offset = (index - this.#firstRow) / this.#stride * height;
      if (this.#exception && index > this.#exceptionRow) offset += this.#exception.borderBox.height - height;
      if (this.#overrides) {
        for (const [row, box] of this.#overrides) if (row < index) offset += box.borderBox.height - height;
      }
      return offset;
    }
    const block = Math.floor(index / flowBlockSize);
    const sums = this.#sums;
    let offset = 0;
    if (sums) for (let k = block; k > 0; k &= k - 1) offset += sums[k]!;
    for (let k = block * flowBlockSize; k < index; k++) offset += this.#boxes[k]?.borderBox.height ?? 0;
    return offset;
  }

  prepareFlexVariants(styles: readonly (ComputedStyle | undefined)[]): void {
    if (!this.template || !this.#base) return;
    for (const style of styles) {
      if (!style || !Object.isFrozen(style) || this.#variants?.has(style)) continue;
      const template = this.template(style);
      const base = template && this.#sizes.get(template);
      const height = style["height"];
      if (!base || base.contentBox !== base.borderBox || typeof height !== "number" ||
          height <= 0 || !Number.isSafeInteger(height * 64)) continue;
      const gap = fixedRowGap(style, base.width);
      if (gap === undefined) continue;
      const box = this.#sizes.get(style) ?? (base.height === height ? base : plainBoxAt(px(0), px(0), base.width, px(height)));
      this.#sizes.set(style, box);
      (this.#variants ??= new WeakMap()).set(style, { box, gap });
    }
  }

  #rowBox(dom: DomTree, node: DomNode, style: ComputedStyle): BoxGeometry | undefined {
    if (style.display === "none") return collapsedSpaceBox;
    if (style.display === "block" && !establishesBfc(style)) {
      if (!/^(?:div|section|article|aside|header|footer|nav|p)$/.test(node.tag ?? "")) return;
      for (const id of node.children) {
        const kind = dom.nodes.get(id)?.kind;
        if (kind !== "text" && kind !== "comment") return;
      }
    }
    const cached = this.#sizes.get(style);
    if (cached) return cached;
    const original = this.#base && this.template?.(style);
    if (original && original !== style && typeof style["height"] === "number") {
      const measured = this.#sizes.get(original);
      const height = style["height"];
      if (measured && measured.contentBox === measured.borderBox && height > 0 && Number.isSafeInteger(height * 64)) {
        const box = measured.height === height ? measured : plainBoxAt(px(0), px(0), measured.width, px(height));
        this.#sizes.set(style, box);
        return box;
      }
    }
    if (style.display !== "flex" && style.display !== "grid" && style.display !== "block" ||
        !measurableBlock(style) || typeof style["height"] !== "number") return;
    const padding = resolvePadding(style, this.width);
    const border = resolveBorder(style);
    const width = resolveWidth(style, this.width, ZERO_MARGIN, padding, border);
    const height = resolveHeight(style, px(0), padding, border);
    const base = this.#base;
    const box = base && base.width === width && base.height === height && base.contentBox === base.borderBox &&
      zeroEdges(padding) && zeroEdges(border) ? base : buildBoxAtOrigin(ZERO_MARGIN, width, height, padding, border);
    if (!Number.isSafeInteger(box.borderBox.height * 64) || box.borderBox.height <= 0) return;
    if (Object.isFrozen(style)) this.#sizes.set(style, box);
    return box;
  }

  isHidden(box: BoxGeometry): boolean {
    return box === collapsedSpaceBox;
  }

  matches(owner: DomNode): boolean {
    return this.#valid && owner.id === this.owner && owner.children === this.children;
  }

  invalidate(dom: DomTree, id: NodeId): void {
    if (!this.#valid) return;
    let node = dom.nodes.get(id);
    while (node && node.parent !== null && node.parent !== this.owner) node = dom.nodes.get(node.parent);
    if (node?.parent === this.owner) this.invalidateRow(node.id);
    else if (node?.id === dom.root || id === this.owner) this.#valid = false;
  }

  #position(id: NodeId): number | undefined {
    if (this.#lastIndex >= 0 && this.children[this.#lastIndex] === id) return this.#lastIndex;
    const index = this.#rows.get(id);
    if (index !== undefined) this.#lastIndex = index;
    return index;
  }

  invalidateRow(id: NodeId): void {
    const index = this.#position(id);
    if (index !== undefined && index <= this.#positionedRow) this.#positionedRow = -1;
    if (index === undefined || this.#boxes && !this.#boxes[index]) this.#valid = false;
    else if (this.#firstDirty < 0) this.#firstDirty = index;
    else if (index !== this.#firstDirty && index !== this.#secondDirty) this.#queueDirtyRow(index);
  }

  #queueDirtyRow(index: number): void {
    if (this.#secondDirty >= 0) (this.#additionalDirty ??= new Set()).add(index);
    else if (index === this.#exceptionRow) {
      this.#secondDirty = this.#firstDirty;
      this.#firstDirty = index;
    } else this.#secondDirty = index;
  }

  #measureRow(row: number, dom: DomTree, styleOf: StyleReader,
    reuse?: (node: DomNode, position: number) => ComputedStyle | undefined, initial?: DomNode): ComputedStyle | undefined {
    const node = initial ?? dom.nodes.get(this.children[row]!);
    if (!measurableElement(node)) return;
    const style = reuse?.(node, row) ?? styleOf(node.id);
    const box = this.#variants?.get(style)?.box ?? this.#rowBox(dom, node, style);
    if (!box) return;
    if (initial) {
      if (row === this.#firstRow) this.#base = box;
      if (this.#boxes) this.#boxes[row] = box;
      else if (box !== this.#base) this.#setException(row, box, row);
      this.#total += box.borderBox.height;
      return style;
    }
    const uniform = !this.#boxes && !this.#overrides && !this.#exception;
    const before = uniform ? this.#base! : this.#at(row)!;
    if (box === before) return style;
    const delta = box.borderBox.height - before.borderBox.height;
    if (this.#boxes) this.#boxes[row] = box;
    else if (uniform || this.#exceptionRow === row) {
      this.#exception = box === this.#base ? undefined : box;
      this.#exceptionRow = this.#exception ? row : -1;
    } else this.#setOverride(row, box);
    if (delta) {
      this.#total += delta;
      if (!Number.isSafeInteger(this.#total * 64)) return;
      const sums = this.#sums;
      if (sums) for (let k = Math.floor(row / flowBlockSize) + 1; k < sums.length; k += k & -k) sums[k] = sums[k]! + delta;
    }
    return style;
  }

  #setOverride(row: number, box: BoxGeometry): void {
    if (box === this.#base) {
      this.#overrides?.delete(row);
      if (!this.#overrides?.size) this.#overrides = undefined;
    } else if (this.children.length >= 128 && ((this.#overrides?.size ?? 0) < 16 || this.#overrides?.has(row))) {
      (this.#overrides ??= new Map()).set(row, box);
    } else {
      const boxes = this.#materialize(this.children.length);
      if (this.#overrides) {
        for (const [position, entry] of this.#overrides) boxes[position] = entry;
        this.#overrides = undefined;
      }
      this.#indexBlocks(boxes);
      boxes[row] = box;
    }
  }

  read(dom: DomTree, target: DomNode, styleOf: StyleReader, sizeOnly = false,
    knownWidth?: (style: ComputedStyle) => Px | undefined, itemWidth?: ItemWidthReader,
    reuse?: (node: DomNode, position: number) => ComputedStyle | undefined,
    compiledWidth?: (row: DomNode, parent: ComputedStyle, target: DomNode, available: Px, gap: number,
      position?: { offset: number }) => Px | undefined): BoxGeometry | undefined {
    if (!this.#valid || dom.nodes.get(this.owner)?.children !== this.children) return;
    let refreshed: ComputedStyle | undefined;
    let refreshedIndex: number | undefined;
    if (this.#firstDirty >= 0) {
      const first = this.#measureRow(this.#firstDirty, dom, styleOf, reuse);
      if (!first) return;
      if (this.children[this.#firstDirty] === target.parent) {
        refreshed = first;
        refreshedIndex = this.#firstDirty;
      }
      if (this.#secondDirty >= 0) {
        const second = this.#measureRow(this.#secondDirty, dom, styleOf, reuse);
        if (!second) return;
        if (this.children[this.#secondDirty] === target.parent) {
          refreshed = second;
          refreshedIndex = this.#secondDirty;
        }
      }
      if (this.#additionalDirty?.size) {
        for (const row of this.#additionalDirty) if (!this.#measureRow(row, dom, styleOf, reuse)) return;
        this.#additionalDirty.clear();
      }
      this.#firstDirty = this.#secondDirty = -1;
    }
    if (target.id === this.owner) {
      if (this.#ownerBox?.height !== this.#total) {
        this.#ownerBox = zeroEdges(this.padding) && zeroEdges(this.border)
          ? plainBoxAt(px(this.x), px(this.y), this.width, px(this.#total))
          : offsetBox(buildBoxAtOrigin(ZERO_MARGIN, this.width, px(this.#total), this.padding, this.border), this.x, this.y);
      }
      return this.#ownerBox;
    }
    const row = target.parent === this.owner ? target : target.parent !== null ? dom.nodes.get(target.parent) : undefined;
    if (!row) return;
    const index = refreshedIndex ?? this.#position(row.id);
    if (index === undefined) return;
    if (index === this.#positionedRow && target === row && !sizeOnly) return this.#positioned;
    const box = index === this.#exceptionRow ? this.#exception : this.#at(index);
    if (!box) return;
    if (box === collapsedSpaceBox || sizeOnly && target === row) return box;
    const offset = sizeOnly ? 0 : !this.#boxes && !this.#overrides && (!this.#exception || index <= this.#exceptionRow)
      ? (index - this.#firstRow) / this.#stride * this.#base!.borderBox.height : this.#rowOffset(index);
    const y = sizeOnly ? 0 : this.y + this.border.top + this.padding.top + offset;
    const x = this.x + this.border.left + this.padding.left;
    if (target === row) {
      this.#positionedRow = index;
      return this.#positioned = box.contentBox === box.marginBox
        ? plainBoxAt(px(x), px(y), box.width, box.height) : offsetBox(box, x, y);
    }
    const style = refreshed ?? styleOf(row.id);
    const gap = this.#variants?.get(style)?.gap ?? fixedRowGap(style, box.width);
    if (gap === undefined) return;
    const measured = compiledWidth?.(row, style, target, box.width, gap, sizeOnly ? undefined : this.#itemPosition);
    const width = measured ?? fixedRowWidth(row.children, box.width, gap, dom.nodes, styleOf, target, knownWidth,
      sizeOnly ? undefined : this.#itemPosition, itemWidth, style);
    if (width === undefined) return;
    if (!sizeOnly) return plainBoxAt(px(x + box.contentBox.x + this.#itemPosition.offset), px(y + box.contentBox.y), width, box.height);
    if (this.#itemBox?.width !== width || this.#itemBox.height !== box.height) {
      this.#itemBox = plainBoxAt(px(0), px(0), width, box.height);
    }
    return this.#itemBox;
  }
}

type ResolvedLine = { glyphs: readonly LaidGlyph[]; ranges: TextRangeGeometry | undefined };
interface WrappedWord {
  x: number;
  width: number;
  run: ShapedRun | undefined;
  source: TextSourceSpan | undefined;
}

interface WrappedLine {
  index?: number;
  delta: number;
  words: WrappedWord[];
  y: number;
  shift: number;
  top: number;
}

interface WrappedText {
  lines: WrappedLine[];
  boxX: number;
  height: number;
  collect: boolean;
}

function positionWrappedText(text: WrappedText): ResolvedLine {
  const glyphs: LaidGlyph[] = [];
  const ranges: TextRangeBox[] | undefined = text.collect ? [] : undefined;
  for (let line = 0; line < text.lines.length; line++) {
    const row = text.lines[line]!;
    const delta = row.delta;
    const number = row.index ?? line;
    for (const { x, width, run, source } of row.words) {
      if (!run) {
        if (ranges && source && width > 0) ranges.push({ start: source.start, end: source.end, line: number, reverse: false,
          rect: makeRect(px(row.index === undefined ? x + delta - text.boxX : x - text.boxX + delta), px(row.top), px(width), px(text.height)) });
        continue;
      }
      let pen = 0;
      for (let i = 0; i < run.glyphs.length; i++) {
        const glyph = run.glyphs[i]!;
        const origin = x + (pen + glyph.xOffset);
        glyphs.push(placeHorizontalGlyph(glyph, row.index === undefined ? origin + delta - text.boxX : origin - text.boxX + delta,
          row.y + glyph.yOffset + row.shift));
        const next = pen + glyph.advance;
        if (ranges && source) ranges.push({ start: source.start + i, end: source.start + i + 1, line: number, reverse: false,
          rect: makeRect(px(row.index === undefined ? x + pen + delta - text.boxX : x + pen - text.boxX + delta), px(row.top), px(Math.max(0, next - pen)), px(text.height)) });
        pen = next;
      }
    }
  }
  const geometry = ranges ? new TextRangeGeometry(ranges) : undefined;
  if (geometry) Object.freeze(geometry);
  return { glyphs: freezeGlyphs(glyphs), ranges: geometry };
}

class LayoutSlots<T> {
  readonly #pages: (T[] | undefined)[] = [];
  #sparse?: Map<NodeId, T>;

  get(id: NodeId): T | undefined {
    return (id >>> 0) === id && id < 524288 ? this.#pages[id >>> 7]?.[id & 127] : this.#sparse?.get(id);
  }

  set(id: NodeId, value: T): void {
    if ((id >>> 0) !== id || id >= 524288) {
      (this.#sparse ??= new Map()).set(id, value);
      return;
    }
    const page = this.#pages[id >>> 7] ??= new Array<T>(128);
    page[id & 127] = value;
  }
}

const packedSelectionFields = 9;
const advanceScale = 1024;
const glyphRadix = 0x100000000;

function packedAdvance(key: number): number {
  return Math.floor(key / glyphRadix) / advanceScale;
}

interface PackedLine {
  data: Float64Array;
  start: number;
  end: number;
  y: number | undefined;
  face: number | undefined;
  selection?: { height: number; anchor: number; limit: number };
}

class GlyphPages {
  #data = new Float64Array(0);
  #cursor = 0;

  pack(lines: readonly WrappedLine[], anchor: number, height: number | undefined): PackedLine | undefined {
    let count = 0;
    let spans = 0;
    let flat = lines.length === 1;
    let single = flat;
    let face: number | undefined;
    for (const line of lines) {
      for (const word of line.words) {
        if (height !== undefined && word.source && ++spans > 256) return;
        if (!word.run) continue;
        count += word.run.glyphs.length;
        if (count > 2048) return;
        if (flat) for (const g of word.run.glyphs) {
          if (g.yOffset !== 0) { flat = false; break; }
          if (!single) continue;
          face ??= g.faceIndex;
          const advance = g.advance * advanceScale;
          if (g.faceIndex !== face || advance >= 0x200000 || (advance >>> 0) !== advance ||
              Object.is(advance, -0)) single = false;
        }
      }
    }
    if (!count) return;
    const y = flat ? lines[0]!.y + lines[0]!.shift : undefined;
    if (!flat || !single) face = undefined;
    const stride = face !== undefined ? 2 : flat ? 3 : 4;
    const length = count * stride + spans * packedSelectionFields;
    if (this.#cursor + length > this.#data.length) {
      this.#data = new Float64Array(Math.max(128, Math.min(4096, this.#data.length * 2), length));
      this.#cursor = 0;
    }
    const data = this.#data;
    const start = this.#cursor;
    let end = start;
    let limit = start + count * stride;
    for (const line of lines) {
      for (const word of line.words) {
        if (height !== undefined && word.source) {
          data[limit++] = end;
          data[limit++] = word.run ? word.run.glyphs.length : -1;
          data[limit++] = word.source.start;
          data[limit++] = word.source.end;
          data[limit++] = word.x;
          data[limit++] = word.width;
          data[limit++] = line.index!;
          data[limit++] = line.delta;
          data[limit++] = line.top;
        }
        if (!word.run) continue;
        let pen = 0;
        for (const g of word.run.glyphs) {
          const id = g.glyphId;
          if (g.invisible || g.sizeScale !== undefined || g.variations || g.verticalOrigin ||
              (id >>> 0) !== id || (g.faceIndex >>> 0) !== g.faceIndex || g.faceIndex >= 0x200000) return;
          data[end++] = (face === undefined ? g.faceIndex : g.advance * advanceScale) * glyphRadix + id;
          data[end++] = word.x + (pen + g.xOffset) - anchor + line.delta;
          if (!flat) data[end++] = line.y + g.yOffset + line.shift;
          if (face === undefined) data[end++] = g.advance;
          pen += g.advance;
        }
      }
    }
    this.#cursor = limit;
    return height === undefined ? { data, start, end, y, face } : { data, start, end, y, face, selection: { height, anchor, limit } };
  }
}

function unpackRanges({ data, end, selection }: PackedLine, stride: number): TextRangeGeometry | undefined {
  if (!selection) return;
  const { anchor, height, limit } = selection;
  const ranges: TextRangeBox[] = [];
  for (let i = end; i < limit;) {
    const offset = data[i++]!, count = data[i++]!, start = data[i++]!, finish = data[i++]!;
    const x = data[i++]!, width = data[i++]!, line = data[i++]!, delta = data[i++]!, top = data[i++]!;
    if (count === -1 && width > 0) ranges.push({ start, end: finish, line, reverse: false,
      rect: makeRect(px(x - anchor + delta), px(top), px(width), px(height)) });
    let pen = 0;
    for (let j = 0; j < count; j++) {
      const next = pen + (stride === 2 ? packedAdvance(data[offset + j * stride]!) : data[offset + (j + 1) * stride - 1]!);
      ranges.push({ start: start + j, end: start + j + 1, line, reverse: false,
        rect: makeRect(px(x + pen - anchor + delta), px(top), px(Math.max(0, next - pen)), px(height)) });
      pen = next;
    }
  }
  const result = new TextRangeGeometry(ranges);
  Object.freeze(result);
  return result;
}

function unpackLine(line: PackedLine): ResolvedLine {
  const { data, start, end, y, face } = line;
  const stride = face !== undefined ? 2 : y === undefined ? 4 : 3;
  const glyphs = new Array<LaidGlyph>((end - start) / stride);
  for (let i = start, j = 0; i < end; i += stride) {
    const key = data[i]!;
    glyphs[j++] = { glyphId: key >>> 0, faceIndex: face ?? Math.floor(key / glyphRadix),
      x: px(data[i + 1]!), y: px(y ?? data[i + 2]!), advance: px(face === undefined ? data[i + stride - 1]! : packedAdvance(key)) };
  }
  return { glyphs: freezeGlyphs(glyphs), ranges: unpackRanges(line, stride) };
}

const deferredLines = new WeakMap<TextRun, {
  source: readonly ShapedRun[];
  tail: ShapedRun | undefined;
  gap: number;
  leading: number;
  shift: number;
  top: number | undefined;
  height: number;
} | WrappedText | PackedLine | ResolvedLine>();
const shortLines = new WeakMap<ShapedRun, TextRun>();

function materializeLine(run: TextRun): ResolvedLine {
  const line = deferredLines.get(run)!;
  if ("glyphs" in line) return line;
  if ("lines" in line || "data" in line) {
    const result = "data" in line ? unpackLine(line) : positionWrappedText(line);
    deferredLines.set(run, result);
    return result;
  }
  const key = shortLineKey(line.source, line.tail);
  if (key && shortLines.get(key) === run) shortLines.delete(key);
  const pairs = line.top === undefined ? undefined : [] as number[];
  const glyphs = freezeGlyphs(positionShortLine(line.source, line.gap, line.leading, line.shift, pairs, line.tail, true));
  const ranges = pairs ? new TextRangeGeometry({
    horizontalPairs: pairs, top: line.top!, height: line.height,
  }) : undefined;
  if (ranges) Object.freeze(ranges);
  const result = { glyphs, ranges };
  deferredLines.set(run, result);
  return result;
}

const deferredGlyphs: PropertyDescriptor = {
  enumerable: true,
  get(this: TextRun) { return materializeLine(this).glyphs; },
};
const deferredRanges: PropertyDescriptor = {
  enumerable: true,
  get(this: TextRun) { return materializeLine(this).ranges; },
};

function shortLineKey(source: readonly ShapedRun[], tail: ShapedRun | undefined): ShapedRun | undefined {
  if (tail) return source.length === 1 ? tail : undefined;
  return source.length <= 2 ? source.at(-1) : undefined;
}

function deferredText(fields: Pick<TextRun, "fontSize" | "fontWeight" | "ascentEm" | "synthesizeBold">,
  source: readonly ShapedRun[], tail: ShapedRun | undefined, gap: number,
  leading: number, shift: number, top: number | undefined, height: number): TextRun {
  const key = shortLineKey(source, tail);
  const existing = key && shortLines.get(key);
  if (existing && existing.fontSize === fields.fontSize && existing.fontWeight === fields.fontWeight &&
      existing.ascentEm === fields.ascentEm && existing.synthesizeBold === fields.synthesizeBold) {
    const saved = deferredLines.get(existing);
    if (saved && "source" in saved && saved.tail === tail && saved.source.length === source.length && saved.source[0] === source[0] &&
        saved.gap === gap && saved.leading === leading && saved.shift === shift && saved.top === top &&
        saved.height === height) return existing;
  }
  const run = Object.defineProperty({ ...fields }, "glyphs", deferredGlyphs) as TextRun;
  if (top !== undefined) Object.defineProperty(run, "ranges", deferredRanges);
  deferredLines.set(run, { source, tail, gap, leading, shift, top, height });
  if (key) shortLines.set(key, run);
  return Object.freeze(run);
}

interface DeferredRow {
  node: NodeId;
  top: number;
  bottom: number;
  width: Px;
  height: number | undefined;
  id?: FragmentId;
}

interface ViewportPlan {
  base: FragmentTree;
  rows: DeferredRow[];
  views: Map<string, WeakRef<FragmentTree>>;
}

interface RowWindow {
  plan: ViewportPlan;
  tree: FragmentTree;
  first: number;
  end: number;
  nextId: number;
}

const rowWindows = new WeakMap<FragmentTree["fragments"], RowWindow>();
const resumeMiss = Symbol();

export function resumeViewport(tree: FragmentTree, dom: DomTree, styleOf: (id: NodeId) => ComputedStyle,
    options: LayoutOptions, share = false, hit?: () => void): FragmentTree | undefined {
  const state = rowWindows.get(tree.fragments);
  if (!state || tree.viewport?.width !== options.viewportWidth || tree.viewport?.height !== options.viewportHeight ||
      tree.viewportPinned || tree.scrollOffsets?.size || options.scrollOffsets?.size || !options.viewportHeight) return;
  const { plan } = state;
  const y = options.scrollY ?? 0, h = options.viewportHeight;
  const direction = Math.sign(y - (options.previousScrollY ?? y));
  const step = Math.abs(y - (options.previousScrollY ?? y));
  const ahead = Math.max(256, Math.min(h * 2.5, h + step)), behind = Math.max(256, h * 0.75);
  const low = y - (direction < 0 ? ahead : behind), high = y + h + (direction >= 0 ? ahead : behind);
  const find = (below: (row: DeferredRow) => boolean) => {
    let l = 0, r = plan.rows.length;
    while (l < r) {
      const middle = (l + r) >>> 1;
      if (below(plan.rows[middle]!)) l = middle + 1;
      else r = middle;
    }
    return l;
  };
  const first = find(row => row.bottom < low);
  const end = find(row => row.top <= high);
  if (end - first > 512) return;
  const key = first + "/" + end;
  let source = state;
  if (share) {
    let overlap = Math.max(0, Math.min(end, state.end) - Math.max(first, state.first));
    for (const [range, ref] of plan.views) {
      const candidate = ref.deref();
      const view = candidate && rowWindows.get(candidate.fragments);
      if (!view || view.plan !== plan) {
        plan.views.delete(range);
        continue;
      }
      if (view.first <= first && view.end >= end) {
        plan.views.delete(range);
        plan.views.set(range, ref);
        hit?.();
        return view.tree;
      }
      const covered = Math.min(end, view.end) - Math.max(first, view.first);
      if (covered > overlap) {
        overlap = covered;
        source = view;
      }
    }
  }
  const window = { plan, first, end, tree: source.tree, nextId: source.nextId };
  try {
    const result = finishSteps(layoutPass(dom, styleOf, options, false, window));
    if (share) {
      if (plan.views.size >= 8) plan.views.delete(plan.views.keys().next().value!);
      plan.views.set(key, new WeakRef(result));
    }
    return result;
  } catch (error) {
    if (error !== resumeMiss) throw error;
    return;
  }
}

function* layoutPass(dom: DomTree, computedStyleOf: (node: NodeId) => ComputedStyle,
  options: LayoutOptions | undefined, segmented: boolean, resume?: RowWindow): LayoutSteps<FragmentTree> {
  let remaining = 8;
  const viewportWidth = options?.viewportWidth ?? DEFAULT_VIEWPORT_WIDTH;
  const shaper: TextShaper = options?.shaper ?? defaultShaper;
  const quirksMode = options?.quirksMode ?? false;
  const documentMode = dom.nodes.get(dom.root)?.documentMode;
  const svgDocument = dom.nodes.get(dom.root)?.documentContentType === "image/svg+xml";
  const lineHeightQuirks = options?.quirksMode ?? (documentMode === "quirks" || documentMode === "limited-quirks");
  const viewportHeight = options?.viewportHeight ?? DEFAULT_VIEWPORT_HEIGHT;
  const imageOf = options?.imageOf;
  const textRangeGeometry = options?.textRangeGeometry === true;
  const physicalStyles = new LayoutSlots<ComputedStyle>();
  const generatedNodes = new Map<NodeId, { node: DomNode; style: ComputedStyle; owner: DomNode }>();
  const generatedChildren = new Map<NodeId, readonly NodeId[]>();
  const boxChildren = new LayoutSlots<readonly NodeId[]>();
  const insideListOrdinals = new Map<NodeId, number>();
  const numberedListParents = new Set<NodeId>();
  const insideMarkerOwners = new Map<NodeId, { owner: NodeId; text: string }>();
  const anonymousTables = new LayoutSlots<readonly NodeId[]>();
  const anonymousTableRows = new Map<NodeId, readonly NodeId[]>();
  let nextAnonymousId = Number.MIN_SAFE_INTEGER;
  let postLayout = 0;
  let replayedSticky = 0;
  let replayedMarkers = 0;
  let replayedLists = 0;

  function passesFor(style: ComputedStyle | undefined): number {
    const sticky = style?.["position"] === "sticky" ? stickyPass : 0;
    if (style?.display !== "list-item") return sticky;
    const type = style["listStyleType"];
    const marker = style["markerStyle"] as ComputedStyle | undefined;
    const content = marker?.["content"];
    if (style["listStylePosition"] === "inside" ||
        (content === undefined || content === "normal") &&
        (typeof type !== "string" || type === "none" || type === "disc" || type === "circle" || type === "square")) {
      return sticky | listPass;
    }
    return sticky | markerPass;
  }

  function layoutNodeOf(id: NodeId): DomNode | undefined {
    return id < 0 ? generatedNodes.get(id)?.node : dom.nodes.get(id);
  }

  let glyphPages: GlyphPages | undefined;
  const languageOwners: DomNode[] = [];
  const languages: (string | undefined)[] = [];
  const languagePath: DomNode[] = [];

  function languageOf(node: DomNode | undefined): string | undefined {
    let current = node === undefined || node.id >= 0 ? node : generatedNodes.get(node.id)?.owner;
    let language: string | undefined;
    while (current) {
      const slot = current.id & 1023;
      if (languageOwners[slot] === current) {
        language = languages[slot];
        break;
      }
      languagePath.push(current);
      const declared = current.attrs?.get("lang") ?? current.attrs?.get("xml:lang");
      if (declared !== undefined) {
        language = declared.trim() || undefined;
        break;
      }
      current = current.parent === null ? undefined : dom.nodes.get(current.parent);
    }
    while (languagePath.length) {
      const item = languagePath.pop()!;
      const slot = item.id & 1023;
      languageOwners[slot] = item;
      languages[slot] = language;
    }
    return language;
  }

  function physicalStyleOf(node: NodeId): ComputedStyle {
    const cached = physicalStyles.get(node);
    if (cached !== undefined) return cached;
    const style = styleWithZoom((node < 0 ? generatedNodes.get(node)?.style : undefined) ?? computedStyleOf(node));
    if (resume) {
      const element = dom.nodes.get(node);
      if (!element || isReplacedElement(element) || typeof style["backgroundImage"] === "string" &&
          /(?:url|image-set)\(/i.test(style["backgroundImage"])) throw resumeMiss;
    }
    physicalStyles.set(node, style);
    postLayout |= passesFor(style);
    return style;
  }

  // Local mutable scaffolding — never escapes this call, so `layout` stays pure.
  const fragments = new Map<FragmentId, Fragment>();
  let nextId = 0;
  // A block's `::first-letter` / `::first-line` applies to the first letter of
  // its first line, which may sit inside a `display: inline` descendant. While
  // that descendant lays out, this points at the block's style. `inline-block`
  // is not carried into: it is its own block.
  let ancestorPseudo: ComputedStyle | undefined;
  let inlineDropCap: { cap?: { side: "left" | "right"; width: number; height: number } } = {};
  const scrollX = options?.scrollX ?? 0;
  const scrollY = options?.scrollY ?? 0;
  let deferredRows: DeferredRow[] | undefined;
  let deferredTop = Infinity;
  let deferredBottom = -Infinity;
  const direction = Math.sign(scrollY - (options?.previousScrollY ?? scrollY));
  const ahead = Math.max(256, viewportHeight * 2.5);
  const behind = Math.max(256, viewportHeight * 0.75);
  const prelayoutStart = scrollY - (direction < 0 ? ahead : direction > 0 ? behind : Math.max(256, viewportHeight * 1.5));
  const prelayoutEnd = scrollY + viewportHeight + (direction > 0 ? ahead : direction < 0 || !scrollY ? behind : Math.max(256, viewportHeight * 2));
  const incr = options?.incremental;
  const cache = incr?.entries instanceof LayoutFragmentCache ? incr.entries : undefined;
  const collected = cache ? [] as FragmentId[] : undefined;
  let visited: Uint8Array | undefined;
  const flow = incr?.flow?.forPaint === textRangeGeometry &&
    !(incr.entries instanceof LayoutFragmentCache && incr.entries.background) ? incr.flow : undefined;
  if (incr?.flow?.sequence && (!flow || flow.sequence?.epoch !== incr.epoch)) incr.flow.clear();
  const retained = flow?.sequence;
  let deferred: FlowFragments | undefined;
  let matchedStyle: ComputedStyle | undefined;
  function sameFlowStyle(style: ComputedStyle): boolean {
    if (!retained) return false;
    if (style === retained.style || style === matchedStyle) return true;
    const keys = Object.getOwnPropertyNames(style);
    if (keys.length !== Object.getOwnPropertyNames(retained.style).length) return false;
    for (const key of keys) {
      if (!Object.hasOwn(retained.style, key) || style[key] !== retained.style[key]) return false;
    }
    matchedStyle = style;
    return true;
  }
  nextId = incr?.nextId ?? 0;
  // Pre-seeded stores may not carry the high-water mark — derive it.
  if (incr !== undefined && incr.nextId === undefined) {
    for (const entry of incr.entries.values()) {
      for (const id of entry.descendants.keys()) {
        nextId = Math.max(nextId, Number(id) + 1);
      }
    }
  }

  /**
   * The stack of pending out-of-flow (absolutely-positioned) children. A block
   * that is a containing-block owner for `position:absolute` descendants
   * (`position ≠ static`, or a `transform` — Transforms §4 makes ANY
   * transformed element a CB) pushes a frame before laying out its children
   * and drains it against its own padding box after its height resolves.
   * Children of non-CB blocks forward into the stack top — which is exactly
   * "the nearest positioned ancestor" (CSS 2.1 §10.1). Frame 0 is the initial
   * containing block (the viewport): it also catches every `position:fixed`
   * box unless an intermediate frame `capturesFixed` (a transformed ancestor
   * captures fixed descendants per Transforms §4).
   */
  interface AbsReq {
    readonly childNodeId: NodeId;
    readonly fixed: boolean;
    /** The BFC instance active where the box was encountered (frame check). */
    readonly bfc: BlockFormattingContext;
    /** The box's would-be static position, in that BFC's coordinates. */
    staticBfcX: number;
    staticBfcY: number;
    readonly staticParentPosition?: {
      readonly parent: NodeId;
      readonly inline: number;
      block: number;
      readonly space: SpaceMap | null;
      readonly fromRight?: boolean;
    };
    readonly slot?: {
      readonly id: FragmentId;
      originX: number;
      originY: number;
      readonly nested: boolean;
    };
  }
  const absStack: { items: AbsReq[]; capturesFixed: boolean; bfc?: BlockFormattingContext }[] = [
    { items: [], capturesFixed: false },
  ];
  const staticPositions: AbsReq[] = [];

  // -------------------------------------------------------------------------
  // Shadow DOM / composed-tree flattening (RFC 0018)
  //
  // Layout consumes the FLAT tree: a shadow host's renderable children are its
  // shadow root's children, and each `<slot>` inside a shadow tree renders the
  // host's light-DOM children assigned to it (name match on `slot=`; unnamed
  // slots take unslotted children + text). With no assignment the slot's own
  // children render as fallback. Anything else uses the light-DOM `children`.
  // -------------------------------------------------------------------------

  /**
   * The children layout actually renders: shadow-host → shadow tree kids;
   * `<slot>` in a shadow tree → its assigned light children (else fallback);
   * anything else → light-DOM children.
   */
  const composedChildrenWithPseudo = (node: DomNode): readonly NodeId[] => {
    let children = node.children;
    if (node.shadow !== undefined) {
      children = layoutNodeOf(node.shadow)?.children ?? [];
    } else if (node.tag === "slot") {
      const assigned = directlyAssignedNodes(dom, node.id);
      if (assigned.length > 0) children = assigned;
    }
    if (node.id < 0 || node.kind !== "element" || isReplacedElement(node)) return children;
    const saved = generatedChildren.get(node.id);
    if (saved !== undefined) return saved;
    const style = physicalStyleOf(node.id);
    if (style["beforeContent"] === undefined && style["afterContent"] === undefined) return children;

    const create = (name: "before" | "after"): NodeId | undefined => {
      const content = style[`${name}Content`];
      if (typeof content !== "string") return undefined;
      const box = style[`${name}Box`] as ComputedStyle | undefined;
      if (content === "" && box === undefined) return undefined;
      const boxId = pseudoElementNodeId(node.id, name);
      const textId = nodeId(boxId - 1);
      if (content !== "") {
        generatedNodes.set(textId, {
          node: { id: textId, kind: "text", text: content, children: [], parent: box === undefined ? node.id : boxId },
          style: (style[`${name}TextStyle`] as ComputedStyle | undefined) ?? box ?? style,
          owner: node,
        });
      }
      if (box === undefined) return textId;
      generatedNodes.set(boxId, {
        node: { id: boxId, kind: "element", tag: `::${name}`, children: content === "" ? [] : [textId], parent: node.id },
        style: box,
        owner: node,
      });
      return boxId;
    };
    const before = create("before");
    const after = create("after");
    const combined = [...(before === undefined ? [] : [before]), ...children, ...(after === undefined ? [] : [after])];
    generatedChildren.set(node.id, combined);
    return combined;
  };

  function appendBoxChildren(node: DomNode, result: NodeId[]): void {
    for (const id of composedChildrenWithPseudo(node)) {
      const child = layoutNodeOf(id);
      const display = child?.kind === "element" ? physicalStyleOf(id).display : undefined;
      if (display === "contents" && child !== undefined) {
        appendBoxChildren(child, result);
      } else if (display !== "none") {
        result.push(id);
      }
    }
  }

  function contentChildren(node: DomNode): readonly NodeId[] {
    if (retained?.owner === node.id && retained.children === node.children && sameFlowStyle(physicalStyleOf(node.id))) {
      return node.children;
    }
    const saved = boxChildren.get(node.id);
    if (saved !== undefined) return saved;
    const children = composedChildrenWithPseudo(node);
    let flattened: NodeId[] | undefined;
    let tableParts = false;
    for (let i = 0; i < children.length; i += 1) {
      const id = children[i]!;
      const child = layoutNodeOf(id);
      const display = child?.kind === "element" ? physicalStyleOf(id).display : undefined;
      if (display === "contents" && child !== undefined) {
        flattened ??= children.slice(0, i);
        appendBoxChildren(child, flattened);
      } else if (display === "none") {
        flattened ??= children.slice(0, i);
      } else {
        if (display && TABLE_INTERNAL_DISPLAYS.has(display)) tableParts = true;
        flattened?.push(id);
      }
    }
    const result = flattened ?? children;
    boxChildren.set(node.id, result);
    if (node.kind === "element") {
      const style = physicalStyleOf(node.id);
      if (style.display === "list-item" && style["listStylePosition"] === "inside") {
        const marker = insideMarkerChild(node, style);
        if (marker !== undefined) {
          const withMarker = [marker, ...result];
          boxChildren.set(node.id, withMarker);
          return withMarker;
        }
      }
    }
    if (!tableParts && !flattened && activeSpace === null) anonymousTables.set(node.id, result);
    return result;
  }

  function insideOrdinal(item: DomNode): number {
    const parent = item.parent === null ? undefined : layoutNodeOf(item.parent);
    if (parent === undefined) return 1;
    if (!numberedListParents.has(parent.id)) {
      numberedListParents.add(parent.id);
      const siblings: { node: DomNode; style: ComputedStyle }[] = [];
      for (const id of contentChildren(parent)) {
        const node = layoutNodeOf(id);
        if (node?.kind !== "element") continue;
        const style = physicalStyleOf(id);
        if (style.display === "list-item") siblings.push({ node, style });
      }
      const direction = listCounterDirection(parent);
      let ordinal = startListItemCounter(parent, direction, siblings.length);
      for (const sibling of siblings) {
        ordinal = advanceListItemCounter(ordinal, direction, sibling.node, sibling.style);
        insideListOrdinals.set(sibling.node.id, ordinal);
      }
    }
    return insideListOrdinals.get(item.id) ?? 1;
  }

  function insideMarkerChild(item: DomNode, style: ComputedStyle): NodeId | undefined {
    const pseudo = style["markerStyle"] as ComputedStyle | undefined;
    const content = pseudo?.["content"];
    const ancestors: number[] = [];
    if (typeof content === "string" && /counters\(/i.test(content)) {
      for (let id = item.parent; id !== null;) {
        const node = layoutNodeOf(id);
        if (node === undefined) break;
        if (node.kind === "element" && physicalStyleOf(id).display === "list-item") ancestors.unshift(insideOrdinal(node));
        id = node.parent;
      }
    }
    const type = style["listStyleType"];
    const label = listMarkerText(type, content, insideOrdinal(item), ancestors) ?? insideBulletText(type);
    if (label === undefined || label === "") return undefined;
    const textStyle = pseudo ?? { ...style, ...DEFAULT_MARKER_TEXT_STYLE };
    const text = textStyle["whiteSpaceCollapse"] === "collapse" ? label.replace(/[\t\n\f\r ]+/g, " ") : label;
    const id = pseudoElementNodeId(item.id, "marker");
    generatedNodes.set(id, {
      node: { id, kind: "text", text, children: [], parent: item.id },
      style: { ...textStyle, display: "inline", whiteSpace: "pre", whiteSpaceCollapse: "preserve", textWrapMode: "nowrap" },
      owner: item,
    });
    insideMarkerOwners.set(id, { owner: item.id, text });
    return id;
  }

  function insideMarkersMatch(texts: ReadonlyMap<NodeId, string>): boolean {
    for (const [id, text] of texts) {
      const item = layoutNodeOf(id);
      if (item === undefined) return false;
      const style = physicalStyleOf(id);
      if (style.display !== "list-item" || style["listStylePosition"] !== "inside") return false;
      const marker = insideMarkerChild(item, style);
      if (marker === undefined || insideMarkerOwners.get(marker)?.text !== text) return false;
    }
    return true;
  }

  function tableFormattingChildren(parent: DomNode, wrapper: "table" | "table-row"): readonly NodeId[] {
    const cache = wrapper === "table" ? anonymousTables : anonymousTableRows;
    const cached = cache.get(parent.id);
    if (cached !== undefined) return cached;
    const children = contentChildren(parent);
    if (cache.get(parent.id) === children) return children;
    const accepts = (node: DomNode, style: ComputedStyle): boolean => {
      const display = readDisplay(style);
      if (display === "none") return false;
      if (wrapper === "table-row") return display === "table-cell" || node.tag === "td" || node.tag === "th";
      const position = readPosition(style);
      return TABLE_INTERNAL_DISPLAYS.has(display) && position !== "absolute" && position !== "fixed" && readFloat(style) === "none";
    };
    let result: NodeId[] | undefined;
    for (let i = 0; i < children.length;) {
      const id = children[i]!;
      const child = layoutNodeOf(id);
      if (child?.kind !== "element" || !accepts(child, activeStyleOf(id))) {
        result?.push(id);
        i += 1;
        continue;
      }
      result ??= children.slice(0, i);
      const members = [id];
      let end = i + 1;
      for (let j = i + 1; j < children.length; j += 1) {
        const next = layoutNodeOf(children[j]!);
        if (next === undefined || next.kind === "comment" || next.kind === "doctype" || (next.kind === "text" && /^[\t\n\f\r ]*$/.test(next.text ?? ""))) continue;
        if (next.kind !== "element") break;
        const style = activeStyleOf(next.id);
        if (readDisplay(style) === "none") continue;
        if (!accepts(next, style)) break;
        members.push(next.id);
        end = j + 1;
      }
      const anonymousId = nodeId(nextAnonymousId++);
      const inherited = physicalStyleOf(parent.id);
      const style = {
        display: wrapper, color: inherited.color, fontSize: inherited.fontSize, margin: ZERO_MARGIN,
        direction: inherited["direction"], writingMode: inherited["writingMode"], visibility: inherited["visibility"],
        borderCollapse: inherited["borderCollapse"], borderSpacing: inherited["borderSpacing"],
      } as unknown as ComputedStyle;
      generatedNodes.set(anonymousId, {
        node: { id: anonymousId, kind: "element", tag: wrapper, children: members, parent: parent.id },
        style,
        owner: parent.id < 0 ? generatedNodes.get(parent.id)?.owner ?? parent : parent,
      });
      result.push(anonymousId);
      i = end;
    }
    if (result === undefined) return children;
    cache.set(parent.id, result);
    return result;
  }

  function withGeneratedStyle(fragment: Fragment): Fragment {
    const generated = fragment.node < 0 ? generatedNodes.get(fragment.node) : undefined;
    const zoom = effectiveZoom(physicalStyles.get(fragment.node) ?? generated?.style);
    if (generated === undefined && zoom === 1) return fragment;
    return { ...fragment, ...(zoom === 1 ? {} : { effectiveZoom: zoom }),
      ...(generated === undefined ? {} : { paintStyle: styleWithZoom(generated.style), pseudoOwner: generated.owner.id }) };
  }

  /** Register a built fragment in the flat map and hand back its fresh id. */
  function register(input: Fragment): FragmentId {
    const fragment = withGeneratedStyle(input);
    if (fragment.paintStyle) postLayout |= passesFor(fragment.paintStyle);
    const id = fragmentId(nextId);
    nextId += 1;
    fragments.set(id, fragment);
    const row = deferredRows?.at(-1);
    if (row && row.node === fragment.node && row.id === undefined) row.id = id;
    if (probeDepth > 0) probeIds.push(id);
    return id;
  }

  // Measurement passes (flex column auto-base, grid cell probe, stretch
  // re-layout) call layoutNode purely to read a size — the fragment subtree
  // they produce must NOT leak into the tree (a node would appear twice and
  // getBoundingClientRect would return the stale probe). `layoutProbe` wraps
  // such calls and rolls back every registration made inside.
  let probeDepth = 0;
  const probeIds: FragmentId[] = [];

  function reuseSubtree(entry: CachedSubtree, placed?: Fragment): Fragment | null {
    // Cached descendants are FROZEN fragments registered in an earlier call.
    // Re-register them under their existing ids (no object cloning); the id
    // high-water mark guarantees new ids cannot collide. Reject the replay if
    // any id is already live in THIS tree (multi-use would create a DAG).
    const packed = entry.descendants instanceof PackedFragments ? entry.descendants : undefined;
    if (packed) {
      if (packed.occupied(fragments)) return null;
    } else for (const id of entry.descendants.keys()) {
      if (fragments.has(id)) return null;
    }
    if (!subtreeValid(entry.descendants, entry.root)) return null;
    const passes = entry.postLayout ?? (stickyPass | markerPass);
    postLayout |= passes;
    if (passes & stickyPass) replayedSticky++;
    if (passes & markerPass) replayedMarkers++;
    if (passes & listPass) replayedLists++;
    if (packed) packed.restore(fragments);
    else for (const [id, f] of entry.descendants) fragments.set(id, f);
    if (placed) return placed;
    // The root replay is NOT registered — the parent's placement pass applies
    // the offset and registers it, exactly like a freshly produced fragment.
    return { ...entry.root, children: [...entry.root.children] };
  }

  function layoutProbe<T>(fn: () => T): T {
    const mark = probeIds.length;
    const absMarks = absStack.map((frame) => frame.items.length);
    const staticPositionMark = staticPositions.length;
    probeDepth += 1;
    try {
      return fn();
    } finally {
      for (let i = probeIds.length - 1; i >= mark; i -= 1) {
        fragments.delete(probeIds[i]!);
      }
      probeIds.length = mark;
      for (let i = 0; i < absMarks.length; i += 1) absStack[i]!.items.length = absMarks[i]!;
      staticPositions.length = staticPositionMark;
      probeDepth -= 1;
    }
  }

  /**
   * Remove every descendant fragment of `frag` from the flat map. `frag`
   * itself was never registered (callers register placed fragments), so only
   * its `children` subtree needs dropping — used when an item is re-laid out
   * (stretch re-layout) and the earlier pass's descendants become stale.
   */
  function dropFragmentTree(frag: Fragment): void {
    const stack = [...frag.children];
    while (stack.length > 0) {
      const id = stack.pop()!;
      const child = fragments.get(id);
      if (child === undefined) continue;
      stack.push(...child.children);
      fragments.delete(id);
    }
  }

  /**
   * The ComputedStyle of a child *element*, or `null` for non-elements (text /
   * comment / document) which carry no `float`/`position`/flex-item style.
   * `layoutBlock` uses this to decide float / positioning of in-flow children
   * without assuming every child id has a meaningful style.
   */
  function childStyleOf(id: NodeId): ComputedStyle | null {
    const node = layoutNodeOf(id);
    if (node === undefined || node.kind !== "element") {
      return null;
    }
    return activeStyleOf(id);
  }

  function orderModifiedChildren(children: readonly NodeId[]): readonly NodeId[] {
    const orderOf = (id: NodeId): number => {
      const style = childStyleOf(id);
      if (style === null) return 0;
      const position = readPosition(style);
      return position === "absolute" || position === "fixed" ? 0 : readOrder(style);
    };
    if (!children.some((id) => orderOf(id) !== 0)) return children;
    return children.map((node) => ({ node, order: orderOf(node) }))
      .sort((a, b) => a.order - b.order).map(({ node }) => node);
  }

  function orderModifiedPaintChildren(
    children: readonly FragmentId[],
    originalOrder: readonly NodeId[],
    modifiedOrder: readonly NodeId[],
  ): readonly FragmentId[] | undefined {
    if (originalOrder === modifiedOrder) return undefined;
    const ranks = new Map(modifiedOrder.map((id, rank) => [id, rank]));
    const rankOf = (id: FragmentId): number => ranks.get(fragments.get(id)!.node) ?? ranks.size;
    return [...children].sort((a, b) => rankOf(a) - rankOf(b));
  }

  // ---- vertical writing modes (RFC 0025) -----------------------------------
  //
  // A vertical-mode subtree is laid out in a VIRTUAL horizontal space: the
  // CSS inline axis is virtual-x and the block axis virtual-y, so the entire
  // horizontal pipeline (block flow, inline runs, floats, alignment) runs
  // unmodified; a post-pass then transposes the emitted fragment subtree into
  // physical coordinates. Styles inside the space are viewed through
  // `activeStyleOf`, which permutes the physical edges back into virtual
  // order — the cascade already mapped logical→physical, so the physical
  // fields carry correct values and only need re-axis-ing.
  //
  // `writing-mode` itself remaps to `horizontal-tb` inside the space, so a
  // descendant's own mode cannot re-enter the virtual branch — nested
  // writing-mode switches inside vertical content are a documented bound.
  interface SpaceMap {
    /** The writing-mode keyword this space transposes (`vertical-rl` …). */
    readonly wm: string;
    /** block-start sits at the physical RIGHT (vertical-rl) when true. */
    readonly blockFlip: boolean;
    /** inline-start sits at the physical BOTTOM (direction:rtl) when true. */
    readonly inlineFlip: boolean;
    /** virtual edge → physical edge it sources. */
    readonly src: { top: AxisEdge; right: AxisEdge; bottom: AxisEdge; left: AxisEdge };
  }

  function spaceMapFor(wm: string, dir: "ltr" | "rtl"): SpaceMap {
    const blockFlip = wm === "vertical-rl" || wm === "sideways-rl";
    // `sideways-*` rotate a horizontal box: CW (rl) keeps ltr inline flow
    // top→bottom; CCW (lr) flips it to bottom→top for ltr — the inline axis
    // direction is inverted vs the `vertical-*` partners.
    const inlineFlip =
      wm === "sideways-lr" ? dir === "ltr" : dir === "rtl";
    return {
      wm,
      blockFlip,
      inlineFlip,
      src: {
        top: blockFlip ? "right" : "left",
        bottom: blockFlip ? "left" : "right",
        left: inlineFlip ? "bottom" : "top",
        right: inlineFlip ? "top" : "bottom",
      },
    };
  }

  type AxisEdge = "top" | "right" | "bottom" | "left";
  const EDGE_CAP: Record<AxisEdge, string> = {
    top: "Top", right: "Right", bottom: "Bottom", left: "Left",
  };

  let activeSpace: SpaceMap | null = null;
  const virtualStyleCache = new Map<NodeId, ComputedStyle>();
  const orthogonalSpacingStyles = new Map<NodeId, { space: SpaceMap | null; style: ComputedStyle }>();
  const tableCellBorders = new Map<NodeId, Edges<Px>>();

  /**
   * Permute a computed style's physical edges into the active virtual space:
   * virtual-top ← physical(src.top), etc. Widths/heights swap (the inline
   * extent is the physical height), `writing-mode` reads `horizontal-tb`, and
   * `text-orientation`/`direction` pass through unchanged (direction is
   * already the virtual-inline direction).
   */
  function remapStyleForSpace(style: ComputedStyle, space: SpaceMap): ComputedStyle {
    const s = style as unknown as Record<string, unknown>;
    const out: Record<string, unknown> = { ...s };
    const edges: readonly AxisEdge[] = ["top", "right", "bottom", "left"];
    for (const stem of ["margin", "padding"] as const) {
      for (const e of edges) {
        out[`${stem}${EDGE_CAP[e]}`] = s[`${stem}${EDGE_CAP[space.src[e]]}`];
      }
    }
    out["margin"] = Object.fromEntries(edges.map((edge) => [edge, style.margin[space.src[edge]]]));
    const padding = style["padding"];
    if (typeof padding === "object" && padding !== null && "top" in padding) {
      const quad = padding as Record<AxisEdge, unknown>;
      out["padding"] = Object.fromEntries(edges.map((edge) => [edge, quad[space.src[edge]]]));
    }
    for (const e of edges) {
      for (const suffix of ["Width", "Style", "Color"] as const) {
        out[`border${EDGE_CAP[e]}${suffix}`] =
          s[`border${EDGE_CAP[space.src[e]]}${suffix}`];
      }
    }
    for (const e of edges) {
      out[e] = s[space.src[e]]; // insets: top/right/bottom/left
    }
    // Border radii: a virtual corner's physical source is the corner at
    // (src.blockEdge, src.inlineEdge).
    out["borderTopLeftRadius"] = s[`border${EDGE_CAP[space.src.top]}${EDGE_CAP[space.src.left]}Radius`];
    out["borderTopRightRadius"] = s[`border${EDGE_CAP[space.src.top]}${EDGE_CAP[space.src.right]}Radius`];
    out["borderBottomRightRadius"] = s[`border${EDGE_CAP[space.src.bottom]}${EDGE_CAP[space.src.right]}Radius`];
    out["borderBottomLeftRadius"] = s[`border${EDGE_CAP[space.src.bottom]}${EDGE_CAP[space.src.left]}Radius`];
    // The inline extent is the physical height; the block extent the width.
    out["width"] = s["height"];
    out["height"] = s["width"];
    out["minWidth"] = s["minHeight"];
    out["minHeight"] = s["minWidth"];
    out["maxWidth"] = s["maxHeight"];
    out["maxHeight"] = s["maxWidth"];
    const ratio = s["aspectRatio"];
    if (typeof ratio === "string" && aspectRatioOf(style) !== null) {
      const auto = /^auto\s+/i.exec(ratio.trim())?.[0] ?? "";
      const [width, height = "1"] = ratio.trim().slice(auto.length).split("/");
      out["aspectRatio"] = `${auto}${height.trim()} / ${width!.trim()}`;
    }
    out["overflowX"] = s["overflowY"];
    out["overflowY"] = s["overflowX"];
    out["writingMode"] = "horizontal-tb";
    if (space.wm.startsWith("vertical") && textOrientationOf(style) === "upright") out["direction"] = "ltr";
    return Object.freeze(out) as unknown as ComputedStyle;
  }

  const blockDecorationOrigins = new LayoutSlots<readonly NodeId[]>();
  function decorationOrigins(id: NodeId): readonly NodeId[] {
    const cached = blockDecorationOrigins.get(id);
    if (cached !== undefined) return cached;
    const style = physicalStyleOf(id);
    const node = layoutNodeOf(id);
    const parent = node?.parent;
    const boundary = ["inline-block", "inline-flex", "inline-grid", "table-cell", "inline-table", "flex", "grid"].includes(String(style.display)) ||
      style["position"] === "absolute" || style["position"] === "fixed" || style["float"] === "left" || style["float"] === "right";
    const ancestors = parent == null || boundary ? [] : decorationOrigins(parent);
    const result = style["textDecorationLine"] !== undefined && style["textDecorationLine"] !== "none" ? [...ancestors, id] : ancestors;
    blockDecorationOrigins.set(id, result);
    return result;
  }

  function activeStyleOf(id: NodeId): ComputedStyle {
    const spacing = orthogonalSpacingStyles.get(id);
    if (spacing !== undefined && spacing.space === activeSpace) return spacing.style;
    const s = physicalStyleOf(id);
    if (activeSpace === null) return s;
    let hit = virtualStyleCache.get(id);
    if (hit === undefined) {
      hit = remapStyleForSpace(s, activeSpace);
      virtualStyleCache.set(id, hit);
    }
    return hit;
  }

  /** `text-orientation` keyword (inherited; initial `mixed`). */
  function textOrientationOf(style: ComputedStyle): NonNullable<ShapingFont["textOrientation"]> {
    const v =
      typeof style["textOrientation"] === "string"
        ? style["textOrientation"].trim().toLowerCase()
        : "mixed";
    return v === "upright" || v === "sideways" || v === "mixed" ? v : "mixed";
  }

  function usesCentralBaseline(style: ComputedStyle): boolean {
    return activeSpace?.wm.startsWith("vertical") === true && textOrientationOf(style) !== "sideways";
  }

  function lineBaselineForFlow(baseline: number, start: number, end: number, central: boolean): number {
    if (central) return (start + end) / 2;
    return activeSpace?.wm === "vertical-lr" ? start + end - baseline : baseline;
  }

  function shapingDirectionProperties(style: ComputedStyle): Pick<ShapingFont, "direction" | "textOrientation"> {
    const textOrientation = activeSpace === null ? undefined
      : activeSpace.wm.startsWith("sideways") ? "sideways" : textOrientationOf(style);
    const direction = textOrientation === "upright" ? "ltr" : readDirection(style);
    return {
      ...(direction === undefined ? {} : { direction }),
      ...(textOrientation === undefined ? {} : { textOrientation }),
    };
  }

  /**
   * Lay out one DOM node, returning an UNREGISTERED fragment positioned at the
   * origin (its margin-box top-left at `(0, 0)`); the caller offsets it into
   * place and registers it. Descendants are registered during recursion.
   * Returns `null` when the node produces no box (comment, or `display:none`).
   */

  /**
   * A form control's intrinsic size (documented approximation of the UA's
   * control-part metrics — no real widget toolkit exists to measure):
   * character-cell types derive width from `size`/`cols` × approximate char
   * width and height from `rows` × line-height; push-buttons derive width
   * from label text; checkbox/radio/range/color/file carry fixed defaults.
   */
  const fontsByStyle = new WeakMap<ComputedStyle, ShapingFont>();

  function shapingFont(style: ComputedStyle, language: string | undefined): ShapingFont {
    const cached = activeSpace === null ? fontsByStyle.get(style) : undefined;
    if (cached && cached.language === language) return cached;
    const font: ShapingFont = { fontSize: style.fontSize, fontWeight: readFontWeight(style), css: fontSelection(style),
      ...shapingLanguage(language), ...shapingDirectionProperties(style) };
    if (activeSpace === null && Object.isFrozen(style)) fontsByStyle.set(style, font);
    return font;
  }

  function fontForNode(style: ComputedStyle, node: DomNode | undefined): ShapingFont {
    return shapingFont(style, languageOf(node));
  }

  function controlTextBounds(style: ComputedStyle, node: DomNode | undefined, forceNormal = false): LineBounds {
    const font = fontForNode(style, node);
    const normal = fontLineBounds(shaper.fontMetrics?.(font), font.fontSize) ??
      { above: font.fontSize * 0.9, below: font.fontSize * 0.3 };
    if (forceNormal || usesNormalLineHeight(style)) return normal;
    const leading = Math.max(0, readLineHeight(style) - normal.above - normal.below) / 2;
    return { above: normal.above + leading, below: normal.below + leading };
  }

  function controlIntrinsicSize(node: DomNode, style: ComputedStyle): { width: number; height: number } | undefined {
    const fontSize = style.fontSize;
    const lineH = 19.2;
    const charW = 8;
    const numAttr = (name: string, dflt: number): number => {
      const n = Number(node.attrs?.get(name));
      return Number.isFinite(n) && n > 0 ? n : dflt;
    };
    switch (node.tag) {
      case "textarea": {
        const bounds = controlTextBounds(style, node);
        const sample = wordAdvance(shaper, "x", fontForNode(style, node), 0);
        const scroll = style["overflowY"] === "auto" || style["overflowY"] === "scroll" ||
          style["overflow"] === "auto" || style["overflow"] === "scroll";
        return {
          width: Math.ceil(Math.max(sample, Math.round(sample)) * numAttr("cols", 20)) + (scroll ? 15 : 0),
          height: numAttr("rows", 2) * (bounds.above + bounds.below),
        };
      }
      case "select": {
        const font = fontForNode(style, node);
        const spacing = readSpacing(style["letterSpacing"]);
        const rows = numAttr("size", node.attrs?.has("multiple") === true ? 4 : 1);
        const menulist = rows === 1 && node.attrs?.has("multiple") !== true && style["appearance"] !== "none";
        const widest = selectOptions(dom, node).reduce((width, option) => {
          const language = contentLanguageOf(dom, option);
          const text = transformTextFor(optionLabel(dom, option), style, language);
          const label = menulist && selectOptionGroup(dom, option) !== undefined ? "    " + text : text;
          return Math.max(width, wordAdvance(shaper, label, { ...font, ...shapingLanguage(language) }, spacing));
        }, 0);
        const bounds = controlTextBounds(style, node, menulist);
        const height = bounds.above + bounds.below;
        return { width: Math.ceil(widest) + (menulist ? 16 : 0), height: rows * height + (menulist ? 2 : 0) };
      }
      case "input": {
        const t = inputTypeOf(node);
        switch (t) {
          case "checkbox":
          case "radio":
            return { width: 13, height: 13 };
          case "range":
            return { width: 129, height: Math.max(15, lineH) };
          case "color":
            return { width: 44, height: Math.max(23, lineH) };
          case "file":
            return { width: 238, height: lineH + 4 };
          case "image":
            return { width: Math.max(40, (node.attrs?.get("value")?.length ?? 0) * charW + 16), height: lineH + 6 };
          case "submit":
          case "reset":
          case "button": {
            const text = transformTextFor(inputButtonLabelOf(node) ?? "", style, contentLanguageOf(dom, node));
            const width = wordAdvance(shaper, text, fontForNode(style, node), readSpacing(style["letterSpacing"]));
            const bounds = controlTextBounds(style, node);
            return { width: Math.ceil(width * 64) / 64, height: bounds.above + bounds.below };
          }
          default: {
            const kind = textControlKind(node);
            if (kind !== undefined) {
              const font = fontForNode(style, node);
              const bounds = controlTextBounds(style, node);
              if (style["fieldSizing"] === "content") {
                const value = textControlValueOf(dom, node);
                const shown = value === "" ? node.attrs?.get("placeholder") ?? "" : kind === "password" ? value.replace(/[\s\S]/gu, "\u2022") : value;
                const text = transformTextFor(shown, style, contentLanguageOf(dom, node));
                const width = wordAdvance(shaper, text, font, readSpacing(style["letterSpacing"]));
                return { width: Math.max(1, Math.floor(width * 64) / 64), height: bounds.above + bounds.below };
              }
              const sample = wordAdvance(shaper, "x", font, 0);
              const metrics = shaper.fontMetrics?.(font);
              const average = Math.max(sample, Math.round(sample));
              const widest = Math.round((metrics?.ascentEm ?? 0.9) * fontSize);
              const width = Math.ceil(average * numAttr("size", 20) + Math.max(0, widest - average));
              return { width, height: bounds.above + bounds.below };
            }
            return { width: numAttr("size", 20) * charW + 2, height: lineH + 3 };
          }
        }
      }
      default:
        return undefined;
    }
  }

  function resolveIntrinsicSize(node: DomNode, style: ComputedStyle): ImageIntrinsicSize | undefined {
    const alternative = imageFallbackAlternative(node);
    if (alternative !== undefined) return imageFallbackSize(node, style, alternative);
    const control = controlIntrinsicSize(node, style);
    const unscaled: ImageIntrinsicSize | undefined = control ?? physicalIntrinsicSize(node);
    if (unscaled === undefined) return undefined;
    const zoom = control === undefined ? effectiveZoom(style) : 1;
    const size = zoom === 1 ? unscaled : {
      ...unscaled, width: unscaled.width * zoom, height: unscaled.height * zoom,
    };
    const vertical = activeSpace !== null;
    const intrinsicIsLogical = control !== undefined && readWritingMode(physicalStyleOf(node.id)) !== "horizontal-tb";
    return vertical === intrinsicIsLogical ? size : {
      width: size.height,
      height: size.width,
      ...(size.aspectRatio === undefined ? {} : { aspectRatio: 1 / size.aspectRatio }),
      ...(size.relativeHeight === true ? { relativeWidth: true as const } : {}),
      ...(size.relativeWidth === true ? { relativeHeight: true as const } : {}),
    };
  }

  function embeddedSvgSizingOf(node: DomNode) {
    const content = node.embeddedContent;
    return typeof content === "object" && "kind" in content ? content : undefined;
  }

  function physicalIntrinsicSize(node: DomNode): ImageIntrinsicSize | undefined {
    if (node.tag === "img" && imageOf !== undefined) {
      const dec = imageOf(node.id);
      if (dec?.intrinsicSize !== undefined) return dec.intrinsicSize;
      if (dec !== undefined && dec.width > 0 && dec.height > 0) return dec;
    }
    const attrs = node.attrs;
    if (node.tag === "object" || node.tag === "embed") {
      const content = node.embeddedContent;
      if (typeof content !== "object") return { width: 300, height: 150 };
      if (!("kind" in content)) return content;
      const { width, height, aspectRatio } = content;
      return {
        width: width ?? (aspectRatio !== undefined && height !== undefined ? height * aspectRatio : 300),
        height: height ?? (aspectRatio !== undefined && width !== undefined ? width / aspectRatio : 150),
      };
    }
    if (node.tag === "canvas") {
      const bitmapDimension = (attribute: "width" | "height", fallback: number): number => {
        const digits = /^[\t\n\f\r ]*\+?(\d+)/.exec(attrs?.get(attribute) ?? "")?.[1];
        const value = Number(digits);
        return Number.isSafeInteger(value) ? value : fallback;
      };
      return { width: bitmapDimension("width", 300), height: bitmapDimension("height", 150) };
    }
    if (node.tag === "svg" && node.namespaceURI === SVG_NAMESPACE) {
      const w = svgLength(attrs?.get("width"));
      const h = svgLength(attrs?.get("height"));
      const width = w === undefined || w.unit === "%" ? undefined : Math.max(0, w.value);
      const height = h === undefined || h.unit === "%" ? undefined : Math.max(0, h.value);
      const viewBox = svgViewBox(node);
      const ratio = width !== undefined && height !== undefined && width > 0 && height > 0 ? width / height
        : viewBox !== undefined && viewBox[2] > 0 && viewBox[3] > 0 ? viewBox[2] / viewBox[3] : undefined;
      return {
        width: width ?? (height !== undefined && ratio !== undefined ? height * ratio : 300),
        height: height ?? (width !== undefined && ratio !== undefined ? width / ratio : 150),
        ...(ratio === undefined ? {} : { aspectRatio: ratio }),
        ...(width === undefined ? { relativeWidth: true as const } : {}),
        ...(height === undefined ? { relativeHeight: true as const } : {}),
      };
    }
    if (attrs !== undefined) {
      const aw = Number(attrs.get("width"));
      const ah = Number(attrs.get("height"));
      if (node.tag !== "img" && Number.isFinite(aw) && Number.isFinite(ah) && aw > 0 && ah > 0) {
        return { width: aw, height: ah };
      }
      const src = attrs.get("src") ?? attrs.get("data-src") ?? "";
      const m = /@(\d+)w_(\d+)h/i.exec(src);
      if (m !== null) {
        const width = Number(m[1]);
        const height = Number(m[2]);
        if (width > 0 && height > 0) return { width, height };
      }
      // RFC 0013: iframe intrinsic size per HTML (300×150 default object size).
      if (node.tag === "iframe") {
        return { width: 300, height: 150 };
      }
      // RFC 0035: `<video>` uses the same default-object-size rule (HTML
      // §4.8.11's 300×150 before metadata; intrinsic-dimensions-reflow is a
      // documented boundary — metadata arrives async through the resource
      // pass, so `width`/`height` attrs remain the declared-size path).
      if (node.tag === "video") {
        return { width: 300, height: 150 };
      }
      // RFC 0035: `audio[controls]` paints a 300×54 controls box (no widget
      // toolkit — a replaced placeholder).
      if (node.tag === "audio" && node.attrs?.has("controls") === true) {
        return { width: 300, height: 54 };
      }
    } else if (node.tag === "iframe" || node.tag === "video") {
      return { width: 300, height: 150 };
    }
    return undefined;
  }

  function imageFallbackAlternative(node: DomNode): string | null | undefined {
    if (node.tag !== "img" || imageOf === undefined) return undefined;
    const image = imageOf(node.id);
    if (image?.broken === true) return node.attrs?.get("alt") ?? null;
    if (image !== undefined || node.attrs?.get("src")?.trim() || node.attrs?.get("srcset")?.trim()) return undefined;
    const parent = node.parent === null ? undefined : layoutNodeOf(node.parent);
    if (parent?.tag === "picture" && parent.children.some(id => layoutNodeOf(id)?.tag === "source")) return undefined;
    return node.attrs?.get("alt") ?? "";
  }

  function imageFallbackSize(node: DomNode, style: ComputedStyle, alternative: string | null): ImageIntrinsicSize {
    if (alternative === "") return { width: 0, height: 0 };
    const icon = 16 * effectiveZoom(style);
    if (alternative === null) return { width: icon, height: icon };
    const text = transformTextFor(trimCollapsibleText(alternative.replace(/[\t\r\n\f ]+/g, " ")), style, contentLanguageOf(dom, node));
    const width = wordAdvance(shaper, text, fontForNode(style, node), readSpacing(style["letterSpacing"]));
    const bounds = controlTextBounds(style, node);
    return { width: icon + width, height: Math.max(icon, bounds.above + bounds.below) };
  }

  function layoutEmbeddedSvgHtml(root: DomNode, box: BoxGeometry): FragmentId[] {
    const viewport = svgViewport(root, {
      ...box.contentBox,
      x: px(box.contentBox.x - box.marginBox.x),
      y: px(box.contentBox.y - box.marginBox.y),
    });
    const result: FragmentId[] = [];
    const visit = (id: NodeId, projection: Matrix, viewport: ReturnType<typeof svgViewport>): void => {
      const node = layoutNodeOf(id);
      if (node?.namespaceURI !== SVG_NAMESPACE) return;
      const isEmbedder = isSvgForeignObject(node);
      if (!isEmbedder && node.tag !== "g" && node.tag !== "a" && node.tag !== "svg" && node.tag !== "switch") return;
      const style = activeStyleOf(id);
      if (readDisplay(style) === "none") return;
      const transform = svgTransform(node);
      const matrix = transform === IDENTITY_MATRIX ? projection : mulMatrix(projection, transform);
      const length = (key: string, basis: number): number => {
        const value = style[svgGeometryField(key)];
        if (typeof value === "number" && Number.isFinite(value)) return value;
        const percentage = percentOf(value);
        const computed = percentage === null ? evalSizingCalc(value, basis) : percentage * basis / 100;
        if (computed !== null && Number.isFinite(computed)) return computed;
        const raw = svgLength(node.attrs?.get(key));
        return raw === undefined ? 0 : raw.unit === "%" ? raw.value * basis / 100 : raw.value;
      };
      if (node.tag === "svg") {
        const width = resolveSizingLength(style["width"], viewport.width) ??
          (node.attrs?.has("width") ? length("width", viewport.width) : viewport.width);
        const height = resolveSizingLength(style["height"], viewport.height) ??
          (node.attrs?.has("height") ? length("height", viewport.height) : viewport.height);
        if (!(width > 0 && height > 0)) return;
        const nested = svgViewport(node, { x: px(length("x", viewport.width)), y: px(length("y", viewport.height)), width: px(width), height: px(height) });
        for (const child of node.children) visit(child, mulMatrix(matrix, nested.transform), nested);
        return;
      }
      if (!isEmbedder) {
        for (const child of node.children) visit(child, matrix, viewport);
        return;
      }
      const width = resolveSizingLength(style["width"], viewport.width) ?? length("width", viewport.width);
      const height = resolveSizingLength(style["height"], viewport.height) ?? length("height", viewport.height);
      if (!(width > 0 && height > 0)) return;
      const fragment = layoutBlock(node, px(width), height, height, undefined, undefined, px(width));
      const placed = offsetFragment(fragment, length("x", viewport.width), length("y", viewport.height));
      const coordinateTransform = matrix.some((value, i) => value !== IDENTITY_MATRIX[i]) ? matrix : undefined;
      result.push(register({ ...placed, svgViewport: { width: viewport.width, height: viewport.height },
        ...(coordinateTransform === undefined ? {} : { coordinateTransform }) }));
    };
    for (const child of root.children) visit(child, viewport.transform, viewport);
    return result;
  }

  function layoutReplaced(
    node: DomNode,
    containingWidth: Px,
    containingHeight?: number,
    forcedContentWidth?: Px,
    forcedContentHeight?: number,
    orthogonalInlineBasis?: number | null,
  ): Fragment {
    const style = activeStyleOf(node.id);
    const margin = resolveMargin(style);
    const padding = resolvePadding(style, containingWidth);
    const border = resolveBorder(style);
    const intrinsic = resolveIntrinsicSize(node, style);
    const preferred = aspectRatioOf(style);
    const control = node.tag === "select" || node.tag === "textarea" || (node.tag === "input" && inputTypeOf(node) !== "image");
    const svgSizing = embeddedSvgSizingOf(node);
    const relativeImage = intrinsic?.relativeWidth === true || intrinsic?.relativeHeight === true;
    const rawRatio = style["aspectRatio"];
    const embeddedRatio = svgSizing?.aspectRatio;
    const intrinsicRatio = intrinsic?.aspectRatio !== undefined ? 1 / intrinsic.aspectRatio
      : embeddedRatio !== undefined ? activeSpace === null ? 1 / embeddedRatio : embeddedRatio
      : svgSizing === undefined && !relativeImage && !control && intrinsic !== undefined && intrinsic.width > 0 && intrinsic.height > 0
        ? intrinsic.height / intrinsic.width : null;
    const zeroImage = node.tag === "img" && (intrinsic?.width === 0 || intrinsic?.height === 0);
    const independent = intrinsic !== undefined && preferred === null && (control || intrinsicRatio === null && (svgSizing !== undefined || zeroImage || relativeImage));
    const retainIntrinsicHeight = preferred === null && (intrinsicRatio === null || svgSizing !== undefined && intrinsic?.width === 0);
    const ratio = preferred !== null && !(intrinsicRatio !== null && typeof rawRatio === "string" && /^auto\s/i.test(rawRatio.trim()))
      ? 1 / preferred : intrinsicRatio ?? (activeSpace === null ? 9 / 16 : 16 / 9);
    const insetX = padding.left + padding.right + border.left + border.right;
    const insetY = padding.top + padding.bottom + border.top + border.bottom;
    const boxSizing = readBoxSizing(style);
    const toContent = (length: number | null, inset: number): number | null =>
      length === null ? null : Math.max(0, length - (boxSizing === "border-box" ? inset : 0));
    const inlineBasis = orthogonalInlineBasis === undefined ? containingWidth : orthogonalInlineBasis ?? undefined;
    const svgRoot = svgDocument && node.parent === dom.root && node.namespaceURI === SVG_NAMESPACE && node.tag === "svg";
    const blockBasis = svgRoot ? Number(viewportHeight) : containingHeight;
    const svgDimension = (name: string, basis: number): number => {
      const attribute = node.attrs?.get(name)?.trim();
      if (attribute === undefined || attribute === "") return basis;
      const size = Number(attribute.replace(/px$/i, ""));
      return resolveSizingLength(Number.isFinite(size) ? size : attribute, basis) ?? basis;
    };
    const embed = node.tag === "object" || node.tag === "embed";
    const embedWidth = embed ? htmlDimension("width") : null;
    const embedHeight = embed ? htmlDimension("height") : null;
    function htmlDimension(name: string): number | null {
      const raw = node.attrs?.get(name);
      if (raw === undefined || !/^\s*\d+(?:\.\d+)?\s*$/.test(raw)) return null;
      return resolveSizingLength(Number(raw));
    }
    const fixedWidth = forcedContentWidth ?? toContent(resolveSizingLength(style["width"], inlineBasis), insetX);
    const fixedHeight = forcedContentHeight ?? toContent(resolveSizingLength(style["height"], blockBasis), insetY);
    const ratioTransfers = !independent && (preferred !== null || intrinsicRatio !== null) && ratio > 0;
    const sizingWidth = (value: unknown): number | null => {
      if (isIntrinsicSize(value) && ratioTransfers && fixedHeight !== null) {
        return fixedHeight / ratio + (boxSizing === "border-box" ? insetX : 0);
      }
      return inlineSizingLength(node, value, inlineBasis, insetX, margin.left + margin.right, boxSizing);
    };
    const sizingHeight = (value: unknown): number | null => {
      const length = resolveSizingLength(value, blockBasis);
      if (length !== null) return length;
      const stretch = isStretchSize(value);
      if (stretch && blockBasis === undefined) return null;
      const size = stretch ? Math.max(0, blockBasis! - insetY - margin.top - margin.bottom)
        : isIntrinsicSize(value) ? ratioTransfers && fixedWidth !== null ? fixedWidth * ratio : intrinsic?.height ?? 0 : null;
      return size === null ? null : size + (boxSizing === "border-box" ? insetY : 0);
    };
    const declaredW = forcedContentWidth ?? toContent(sizingWidth(style["width"]), insetX) ??
      (svgRoot ? svgDimension("width", Number(viewportWidth)) : embedWidth);
    const declaredH = forcedContentHeight ?? toContent(sizingHeight(style["height"]), insetY) ??
      (svgRoot ? svgDimension("height", Number(viewportHeight)) : embedHeight);
    const minWidth = sizingWidth(style["minWidth"]);
    const maxWidth = sizingWidth(style["maxWidth"]);
    const minHeight = sizingHeight(style["minHeight"]);
    const maxHeight = sizingHeight(style["maxHeight"]);
    const widthLimit = (w: number): number => clampSize(px(w), minWidth, maxWidth, insetX, boxSizing);
    const heightLimit = (h: number): number => clampSize(px(h), minHeight, maxHeight, insetY, boxSizing);
    const alternative = imageFallbackAlternative(node);
    const emptyImage = alternative === "";
    if (alternative !== undefined && !emptyImage) {
      const size = imageFallbackSize(node, style, alternative);
      const display = readDisplay(style);
      const replacementSize = declaredW !== null && declaredH !== null && (alternative === null || documentMode === "quirks");
      const inlineText = display === "inline" && !replacementSize;
      const width = widthLimit(inlineText ? size.width : declaredW ?? (display === "block"
        ? resolveWidth(style, containingWidth, margin, padding, border) : size.width));
      const icon = 16 * effectiveZoom(style);
      const labelStyle = inlineText ? { ...style, whiteSpace: "nowrap", textWrapMode: "nowrap" } as ComputedStyle : style;
      const label = alternative === null ? undefined : layoutInline(
        { id: node.id, kind: "text", parent: node.id, children: [], text: alternative },
        px(Math.max(0, width - icon)), labelStyle, undefined, labelStyle, false,
      );
      const rect = label?.box.contentBox;
      const height = heightLimit(inlineText ? size.height : declaredH ?? Math.max(size.height, rect?.height ?? 0));
      const box = buildBoxAtOrigin(margin, px(width), px(height), padding, border);
      const rtl = readDirection(style) === "rtl";
      const iconRect = makeRect(px(rtl ? Math.max(0, width - icon) : 0), px(Math.max(0, (size.height - icon) / 2)), px(icon), px(icon));
      const baseline = px(box.contentBox.y + controlTextBounds(style, node).above);
      return {
        node: node.id, box, children: [],
        ...(width >= icon && height >= icon ? { imageFallbackIcon: iconRect } : {}),
        ...(alternative === null ? {} : { firstBaseline: baseline, lastBaseline: baseline }),
        ...(label?.text === undefined || rect === undefined ? {} : { controlText: {
          run: label.text, rect: shiftRect(rect, rtl ? 0 : icon, 0), placeholder: false,
        } }),
      };
    }
    let contentW: number;
    let contentH: number;
    if (emptyImage) {
      const emptyInline = readDisplay(style) === "inline" && (declaredW === null || declaredH === null);
      contentW = emptyInline ? 0 : widthLimit(declaredW ?? resolveWidth(style, containingWidth, margin, padding, border));
      contentH = emptyInline ? 0 : heightLimit(declaredH ?? (preferred === null ? 0 : contentW / preferred));
    } else if (declaredW !== null) {
      contentW = widthLimit(declaredW);
      contentH = heightLimit(declaredH ?? (independent ? intrinsic.height : contentW * ratio));
    } else if (declaredH !== null) {
      contentH = heightLimit(declaredH);
      contentW = widthLimit(independent ? intrinsic.width : ratio > 0 ? contentH / ratio : 0);
    } else if (node.tag === "svg") {
      const fluid = intrinsicRatio !== null && intrinsic?.relativeWidth === true && intrinsic.relativeHeight === true;
      contentW = fluid ? Number(resolveWidth(style, containingWidth, margin, padding, border)) : intrinsic?.width ?? 300;
      contentH = fluid ? contentW * ratio : intrinsic?.height ?? 150;
    } else if (intrinsicRatio !== null && (
      svgSizing !== undefined && svgSizing.width === undefined && svgSizing.height === undefined ||
      intrinsic?.relativeWidth === true && intrinsic.relativeHeight === true
    )) {
      contentW = Math.max(0, Number(resolveWidth(style, containingWidth, margin, padding, border)));
      contentH = contentW * ratio;
    } else if (intrinsic !== undefined) {
      contentW = activeSpace === null && orthogonalInlineBasis === undefined
        ? Math.min(Number(containingWidth), intrinsic.width) : intrinsic.width;
      contentH = retainIntrinsicHeight ? intrinsic.height : contentW * ratio;
    } else {
      contentW = Math.max(0, Number(resolveWidth(style, containingWidth, margin, padding, border)));
      contentH = contentW * ratio;
    }
    if (!emptyImage && declaredW === null && declaredH === null && intrinsic !== undefined && retainIntrinsicHeight) {
      contentW = widthLimit(contentW);
      contentH = heightLimit(contentH);
    } else if (!emptyImage && declaredW === null && declaredH === null && ratio > 0) {
      const widthBounded = widthLimit(contentW);
      contentH = heightLimit(widthBounded * ratio);
      contentW = widthLimit(contentH / ratio);
    }
    const box = buildBoxAtOrigin(margin, px(contentW), px(contentH), padding, border);
    if (node.namespaceURI === SVG_NAMESPACE && node.tag === "svg") {
      const children = layoutEmbeddedSvgHtml(node, box);
      return { node: node.id, box, children, ...(svgRoot && children.length !== 0 ? { clipToContentBox: true } : {}) };
    }
    const kind = textControlKind(node);
    const button = inputButtonLabelOf(node);
    if (kind !== undefined || button !== undefined) {
      const multiline = kind === "textarea";
      const value = textControlValueOf(dom, node);
      const source = button ?? (value === "" ? node.attrs?.get("placeholder") ?? "" : value);
      const text = multiline ? source : source.replace(/[\r\n]/g, "");
      const displayed = kind === "password" && value !== "" ? text.replace(/[\s\S]/gu, "\u2022") : text;
      const placeholder = button === undefined && value === "";
      const textStyle = placeholder && style["placeholderStyle"] !== undefined
        ? styleWithZoom(style["placeholderStyle"] as ComputedStyle) : style;
      const bounds = multiline ? undefined : controlTextBounds(textStyle, node);
      const fieldStyle = bounds === undefined ? textStyle : {
        ...textStyle, lineHeight: `${bounds.above + bounds.below}px`,
        whiteSpace: "pre", whiteSpaceCollapse: "preserve", textWrapMode: "nowrap",
      } as ComputedStyle;
      const baseline = bounds === undefined ? undefined : px(box.contentBox.y + bounds.above +
        Math.max(0, (contentH - bounds.above - bounds.below) / 2));
      const baselines = baseline === undefined ? {} : { firstBaseline: baseline, lastBaseline: baseline };
      const label = layoutInline(
        { id: node.id, kind: "text", parent: node.id, children: [], text: displayed },
        box.contentBox.width, fieldStyle, undefined, fieldStyle, kind !== undefined && value !== "",
      );
      if (label.text !== undefined) {
        const rect = label.box.contentBox;
        const trailing = kind !== undefined && value !== "" && !multiline && dom.uiState?.focus === node.id &&
          (dom.control?.get(node.id)?.selectionEnd ?? value.length) === value.length;
        const rtl = readDirection(style) === "rtl";
        const overhang = Math.max(0, rect.width - box.contentBox.width);
        const x = rect.x - (kind !== undefined && trailing !== rtl && value !== "" ? overhang : 0);
        const y = multiline ? rect.y : rect.y + Math.max(0, (contentH - rect.height) / 2);
        return {
          node: node.id, box, children: [],
          ...baselines,
          controlText: { run: label.text, rect: { ...rect, x: px(x), y: px(y) }, placeholder },
        };
      }
      return { node: node.id, box, children: [], ...baselines };
    }
    if (node.tag === "select" && node.attrs?.has("multiple") !== true && !(Number(node.attrs?.get("size")) > 1)) {
      const menulist = style["appearance"] !== "none";
      const bounds = controlTextBounds(style, node, menulist);
      const lineHeight = bounds.above + bounds.below;
      const inset = Math.max(0, (contentH - lineHeight) / 2);
      const baseline = px(box.contentBox.y + bounds.above + inset);
      const selected = selectDisplayOption(dom, node);
      const fragment = { node: node.id, box, children: [], firstBaseline: baseline, lastBaseline: baseline };
      if (selected === undefined) return fragment;
      const indentation = menulist && selectOptionGroup(dom, selected) !== undefined ? "    " : "";
      const labelStyle = { ...style, lineHeight: `${lineHeight}px` } as ComputedStyle;
      const line = layoutInline(
        { id: node.id, kind: "text", parent: node.id, children: [], text: indentation + optionLabel(dom, selected) },
        px(Math.max(0, contentW - (menulist ? 16 : 0))), labelStyle, undefined, labelStyle,
      );
      if (line.text === undefined) return fragment;
      const rect = line.box.contentBox;
      const start = menulist ? (readDirection(style) === "rtl" ? 14 : 2) : 0;
      return { ...fragment, controlText: { run: line.text, rect: { ...rect, x: px(rect.x + start), y: px(rect.y + inset) }, placeholder: false } };
    }
    return { node: node.id, box, children: [] };
  }

  /**
   * Does this subtree contain a float that would escape into the shared BFC?
   * A replayed plain block skips layout, so its floats would never register —
   * such subtrees are excluded from being boundaries.
   */
  const floatScanCache = new LayoutSlots<boolean>();
  const subtreeHasFloat = (node: DomNode): boolean => {
    const hit = floatScanCache.get(node.id);
    if (hit !== undefined) return hit;
    let found = false;
    for (const cid of contentChildren(node)) {
      const c = layoutNodeOf(cid);
      if (c === undefined || c.kind !== "element") continue;
      const st = activeStyleOf(cid);
      if (readDisplay(st) === "none") continue;
      const pos = readPosition(st);
      if (pos === "absolute" || pos === "fixed") continue;
      if (readFloat(st) !== "none" || subtreeHasFloat(c)) {
        found = true;
        break;
      }
    }
    floatScanCache.set(node.id, found);
    return found;
  };

  function layoutNode(
    id: NodeId,
    containingWidth: Px,
    containingHeight?: number,
    forceContentHeight?: number,
    fc?: FlowCtx,
    forcedContentWidth?: Px,
    orthogonalInlineBasis?: number | null,
  ): Fragment | null {
    const value = beginNode(id, containingWidth, containingHeight, forceContentHeight, fc, forcedContentWidth, orthogonalInlineBasis);
    return value && "next" in value ? finishSteps(value) : value;
  }

  function* commitBlock(steps: LayoutSteps<Fragment>, commit: (frag: Fragment) => Fragment | null): LayoutSteps<Fragment | null> {
    return commit(yield* steps);
  }

  function beginNode(
    id: NodeId,
    containingWidth: Px,
    containingHeight?: number,
    forceContentHeight?: number,
    fc?: FlowCtx,
    forcedContentWidth?: Px,
    orthogonalInlineBasis?: number | null,
  ): Fragment | null | LayoutSteps<Fragment | null> {
    const node = layoutNodeOf(id);
    if (node === undefined || node.kind === "comment" || node.kind === "doctype") {
      return null;
    }
    if (node.kind === "text") {
      // The parent element IS the paragraph container: its `direction`/
      // `unicode-bidi`/`dir` drive the text's bidi context (RFC 0023), and its
      // `text-indent` was already meant to reach the run (CSS inheritance made
      // that a no-op before — now the container is explicit).
      const parentId = node.parent;
      const parentStyle = parentId !== null ? activeStyleOf(parentId) : undefined;
      return layoutInline(node, containingWidth, parentStyle);
    }
    // element or document.
    if (node.kind === "element") {
      const realWm = readWritingMode(physicalStyleOf(id));
      if (activeSpace === null) {
        if (realWm !== "horizontal-tb") {
          return layoutVertical(node, containingWidth, containingHeight, realWm, false, forcedContentWidth, forceContentHeight);
        }
      } else if (realWm !== activeSpace.wm) {
        return layoutWritingModeChange(node, containingWidth, containingHeight, realWm, forceContentHeight, forcedContentWidth);
      }
      // Dispatch off the element's computed `display` into the advanced layout
      // BRANCHES (task 7.1; Req 16.1) WITHOUT changing the IR boundary
      // (design.md §8.2 note). `display` is read as a *string* so the `table`
      // keyword — not in the `DisplayValue` union because the generator's
      // property table does not yet emit it — can be matched defensively.
      const elStyle = activeStyleOf(id);
      const display = readDisplay(elStyle);
      if (display === "none") {
        return null; // skip the element and its entire subtree.
      }
      const produce = (split = false): Fragment | null | LayoutSteps<Fragment> => {
        if (isReplacedElement(node)) {
          // Replaced elements (RFC 0013 iframe; RFC 0021 form controls): their
          // children are fallback/content-model internals and MUST NOT lay out
          // — the frame's own document / the control part owns that surface.
          return layoutReplaced(node, containingWidth, containingHeight, forcedContentWidth, forceContentHeight, orthogonalInlineBasis);
        }
        if (display === "flex") {
          return clampScrollBaselines(layoutFlex(node, containingWidth, containingHeight, forceContentHeight, forcedContentWidth), elStyle);
        }
        if (display === "grid") {
          return clampScrollBaselines(layoutGrid(node, containingWidth, containingHeight, forcedContentWidth,
            forceContentHeight === undefined ? undefined : px(forceContentHeight)), elStyle);
        }
        if (display === "table") {
          return layoutTable(
            node,
            containingWidth,
            containingHeight,
            forceContentHeight === undefined ? undefined : px(forceContentHeight),
            forcedContentWidth,
          );
        }
        if (display === "ruby") {
          return layoutRuby(node, containingWidth);
        }
        if (establishesMulticol(elStyle)) {
          return layoutMulticol(node, containingWidth);
        }
        return (split ? blockSteps : layoutBlock)(node, containingWidth, containingHeight, forceContentHeight, undefined, fc, forcedContentWidth);
      };
      // ---- RFC 0038: subtree reuse at formatting-context boundaries --------
      // A boundary's internal layout is a pure function of its subtree plus
      // the incoming containing sizes — floats and margins cannot cross a
      // BFC/flex/grid edge — so a clean entry replays verbatim. Anything else
      // (plain in-flow blocks) participates in the surrounding flow and must
      // re-lay out: outside floats rewrap its lines, sibling margins merge.
      // Layout probes are excluded: inside `layoutProbe` the produced ids get
      // rolled back — a cached subtree replayed there would keep its stale
      // registrations. Virtual writing-mode spaces transpose after layout;
      // skip reuse there too.
      if (incr !== undefined && id >= 0 && activeSpace === null && probeDepth === 0 && orthogonalInlineBasis === undefined &&
          !orthogonalSpacingStyles.has(id) && !tableCellBorders.has(id)) {
        const parentId = node.parent;
        const parentDisplay =
          parentId !== null ? readDisplay(activeStyleOf(parentId)) : "";
        // Ordinary in-flow blocks are boundaries too when their internal
        // layout cannot see outside state: no floats in the shared BFC, no
        // escaping floats in the subtree, and top AND bottom border/padding
        // barriers that stop margin collapse crossing the box. Their own
        // margins are then just `margin`, and the cache key (containing
        // sizes) captures everything else.
        let plainBlockBoundary = false;
        const independentItem = parentDisplay === "flex" || parentDisplay === "grid";
        if (independentItem && flow && options?.deferGlyphs && !textRangeGeometry && display === "block" &&
            forcedContentWidth !== undefined && forceContentHeight !== undefined && node.children.length === 1 &&
            layoutNodeOf(node.children[0]!)?.kind === "text" && !incr.entries.has(id)) return produce();
        if (
          !independentItem && display === "block" &&
          !establishesBfc(elStyle) &&
          readFloat(elStyle) === "none" &&
          readPosition(elStyle) === "static" &&
          (fc === undefined || !fc.bfc.hasFloats())
        ) {
          const barrierBorder = resolveBorder(elStyle);
          const barrierPadding = resolvePadding(elStyle, Number(containingWidth));
          plainBlockBoundary =
            Number(barrierBorder.top) + Number(barrierPadding.top) > 0 &&
            Number(barrierBorder.bottom) + Number(barrierPadding.bottom) > 0 && !subtreeHasFloat(node);
        }
        const boundary =
          plainBlockBoundary ||
          isReplacedElement(node) ||
          display === "flex" ||
          display === "grid" ||
          display === "table" ||
          display === "ruby" ||
          establishesMulticol(elStyle) ||
          establishesBfc(elStyle) ||
          // Flexbox §4 / Grid §3.4: flex and grid ITEMS are independent
          // formatting contexts — outside floats and margins never reach in.
          independentItem;
        if (boundary) {
          const widthIn = Number(containingWidth);
          const heightIn = containingHeight ?? -1;
          const forceHIn = forceContentHeight ?? -1;
          const forcedWIn = forcedContentWidth === undefined ? -1 : Number(forcedContentWidth);
          const hit = incr.entries.get(id);
          if (
            hit !== undefined &&
            hit.epoch === incr.epoch &&
            (!textRangeGeometry || hit.textRangeGeometry === true) &&
            incr.clean(id) &&
            hit.width === widthIn &&
            hit.containingHeight === heightIn &&
            hit.forceContentHeight === forceHIn &&
            hit.forcedContentWidth === forcedWIn &&
            (hit.insideMarkerTexts === undefined || insideMarkersMatch(hit.insideMarkerTexts))
          ) {
            if (incr.stats !== undefined) incr.stats.hits += 1;
            const replayed = reuseSubtree(hit);
            if (replayed !== null) return replayed;
          }
          if (incr.stats !== undefined) incr.stats.misses += 1;
          const leakMark =
            absStack.length > 0 ? absStack[absStack.length - 1]!.items.length : 0;
          const stickyMark = replayedSticky;
          const markerMark = replayedMarkers;
          const listMark = replayedLists;
          const registered = fragments.size;
          const startId = nextId;
          const deferredMark = deferredRows?.length;
          const produced = produce(segmented);
          const commit = (frag: Fragment | null): Fragment | null => {
            if (deferredRows?.length !== deferredMark) {
              incr.entries.delete(id);
              return frag;
            }
            const leak =
              absStack.length > 0
                ? absStack[absStack.length - 1]!.items.length - leakMark
                : 0;
            // Outgoing out-of-flow requests anchor against a containing-block
            // ancestor OUTSIDE this subtree — their static positions are inputs
            // the replay cannot reproduce, so such subtrees are never cached.
            if (frag !== null && leak === 0) {
              // Collect the produced subtree by WALKING it: a nested replay
              // contributes cached ids below `fragMark`, so the id range alone
              // is no longer the complete descendant set.
              const budget = cache?.limit ?? Infinity;
              const count = fragments.size - registered;
              if (count >= budget) {
                incr.entries.delete(id);
                if (incr.stats) incr.stats.bypassed++;
                return frag;
              }
              let created: Map<FragmentId, Fragment> | undefined;
              if (collected) collected.length = 0;
              const span = nextId - startId;
              let seen: Uint8Array | undefined;
              if (collected && count >= 32 && span === count && span <= 65536) {
                if (!visited || visited.length < span) visited = new Uint8Array(Math.max(256, span));
                else visited.fill(0, 0, span);
                seen = visited;
              }
              let markerTexts: Map<NodeId, string> | undefined;
              let complete = true;
              let passes = (replayedSticky !== stickyMark ? stickyPass : 0) | (replayedMarkers !== markerMark ? markerPass : 0);
              if (replayedLists !== listMark) passes |= listPass;
              const collect = (f: Fragment): void => {
                passes |= passesFor(f.paintStyle ?? physicalStyles.get(f.node));
                const marker = insideMarkerOwners.get(f.node);
                if (marker !== undefined) (markerTexts ??= new Map()).set(marker.owner, marker.text);
                for (const cid of f.children) {
                  const slot = cid - startId;
                  if (seen && (slot < 0 || slot >= span)) seen = undefined;
                  if (!created && (!collected || !seen && collected.length >= PackedFragments.limit)) {
                    created = new Map();
                    if (collected) for (const key of collected) created.set(key, fragments.get(key)!);
                  }
                  if (created ? created.has(cid) : seen ? seen[slot] : collected!.includes(cid)) continue;
                  const cf = fragments.get(cid);
                  if (cf === undefined || (created?.size ?? collected!.length) + 1 >= budget) {
                    complete = false;
                    return;
                  }
                  if (created) created.set(cid, cf);
                  else {
                    if (seen) seen[slot] = 1;
                    collected!.push(cid);
                  }
                  collect(cf);
                  if (!complete) return;
                }
              };
              collect(frag);
              if (!complete) {
                incr.entries.delete(id);
                if (incr.stats) incr.stats.bypassed++;
                return frag;
              }
              if (!created && collected && collected.length > PackedFragments.limit && collected.length !== span) {
                created = new Map();
                for (const key of collected) created.set(key, fragments.get(key)!);
              }
              incr.entries.set(id, {
                root: frag,
                descendants: created ?? (collected?.length ? new PackedFragments(fragments, collected) : emptyDescendants),
                postLayout: passes,
                width: widthIn,
                containingHeight: heightIn,
                forceContentHeight: forceHIn,
                forcedContentWidth: forcedWIn,
                ...(textRangeGeometry ? { textRangeGeometry: true } : {}),
                ...(markerTexts === undefined ? {} : { insideMarkerTexts: markerTexts }),
                epoch: incr.epoch,
              });
              if (incr.stats !== undefined) incr.stats.stores += 1;
            } else if (leak !== 0) {
              incr.entries.delete(id);
              if (incr.stats !== undefined) incr.stats.bypassed += 1;
            }
            return frag;
          };
          if (produced && "next" in produced) return commitBlock(produced, commit);
          return commit(produced);
        }
      }
      return produce(segmented);
    }
    return (segmented ? blockSteps : layoutBlock)(node, containingWidth, containingHeight, forceContentHeight, undefined, fc, forcedContentWidth);
  }

  function changesWritingMode(id: NodeId): boolean {
    return readWritingMode(physicalStyleOf(id)) !== (activeSpace?.wm ?? "horizontal-tb");
  }

  function isOrthogonalToActiveFlow(id: NodeId): boolean {
    return (readWritingMode(physicalStyleOf(id)) !== "horizontal-tb") !== (activeSpace !== null);
  }

  function withOrthogonalSpacing<T>(id: NodeId, inlineBasis: number, layoutRoot: () => T): T {
    const style = activeStyleOf(id);
    const edges = ["top", "right", "bottom", "left"] as const;
    if (!edges.some((edge) => percentOf(style[`margin${EDGE_CAP[edge]}`]) !== null ||
      percentOf(style[`padding${EDGE_CAP[edge]}`]) !== null)) return layoutRoot();
    const spacing: Record<string, unknown> = {};
    const padding = { ...resolvePadding(style, inlineBasis) };
    const margin = { ...resolveMargin(style) };
    for (const edge of edges) {
      const marginField = `margin${EDGE_CAP[edge]}`;
      const paddingField = `padding${EDGE_CAP[edge]}`;
      const percent = percentOf(style[marginField]);
      if (percent !== null) {
        margin[edge] = px(percent * inlineBasis / 100);
        spacing[marginField] = margin[edge];
      }
      if (percentOf(style[paddingField]) !== null) {
        spacing[paddingField] = padding[edge];
      }
    }
    const previous = orthogonalSpacingStyles.get(id);
    orthogonalSpacingStyles.set(id, { space: activeSpace, style: { ...style, ...spacing, margin, padding } });
    try {
      return layoutRoot();
    } finally {
      if (previous === undefined) orthogonalSpacingStyles.delete(id);
      else orthogonalSpacingStyles.set(id, previous);
    }
  }

  function layoutVertical(
    node: DomNode,
    containingWidth: number | undefined,
    containingHeight: number | undefined,
    wm: string,
    parallel: boolean,
    forcedPhysicalWidth?: Px,
    forcedPhysicalHeight?: number,
  ): Fragment | null {
    const style = activeStyleOf(node.id);
    const upright = wm.startsWith("vertical") && textOrientationOf(style) === "upright";
    const space = spaceMapFor(
      wm,
      upright ? "ltr" : readDirection(style) ?? "ltr",
    );
    const prevSpace = activeSpace;
    activeSpace = space;
    virtualStyleCache.clear();
    try {
      const inlineOffer = px(containingHeight ?? orthogonalFallbackInlineSize(node, "height"));
      const fit = !parallel && node.parent !== null && layoutNodeOf(node.parent)?.kind === "element";
      const layoutRoot = (): Fragment | null => {
        const inlineSize = forcedPhysicalHeight === undefined
          ? fit ? orthogonalInlineSize(node, inlineOffer, containingHeight) : undefined
          : px(forcedPhysicalHeight);
        return layoutNode(node.id, inlineOffer, containingWidth, forcedPhysicalWidth, undefined, inlineSize,
          fit ? containingHeight ?? null : undefined);
      };
      const frag = fit ? withOrthogonalSpacing(node.id, containingWidth ?? 0, layoutRoot) : layoutRoot();
      return frag === null ? null : remapSubtree(frag, space, true);
    } finally {
      activeSpace = prevSpace;
      virtualStyleCache.clear();
    }
  }

  function layoutWritingModeChange(
    node: DomNode,
    containingWidth: Px,
    containingHeight: number | undefined,
    writingMode: string,
    forcedPhysicalWidth?: number,
    forcedPhysicalHeight?: Px,
  ): Fragment | null {
    const space = activeSpace;
    if (space === null) return null;
    const prevSpace = activeSpace;
    activeSpace = null;
    try {
      let frag: Fragment | null;
      if (writingMode === "horizontal-tb") {
        const inlineOffer = px(containingHeight ?? orthogonalFallbackInlineSize(node, "width"));
        frag = withOrthogonalSpacing(node.id, containingWidth, () => {
          const inlineSize = forcedPhysicalWidth === undefined
            ? orthogonalInlineSize(node, inlineOffer, containingHeight) : px(forcedPhysicalWidth);
          return layoutNode(node.id, inlineOffer, containingWidth, forcedPhysicalHeight, undefined, inlineSize, containingHeight ?? null);
        });
      } else {
        frag = layoutVertical(node, containingHeight, containingWidth, writingMode, true,
          forcedPhysicalWidth === undefined ? undefined : px(forcedPhysicalWidth), forcedPhysicalHeight);
      }
      return frag === null ? null : remapSubtree(frag, space, false);
    } finally {
      activeSpace = prevSpace;
    }
  }

  function orthogonalFallbackInlineSize(node: DomNode, axis: "height" | "width"): number {
    const minKey = axis === "height" ? "minHeight" : "minWidth";
    const maxKey = axis === "height" ? "maxHeight" : "maxWidth";
    const bound = (style: ComputedStyle, useDeclaredSize: boolean): number => {
      const limit = resolveSizingLength(style[maxKey]) ?? Number.POSITIVE_INFINITY;
      const minimum = resolveSizingLength(style[minKey]) ?? 0;
      const preferred = useDeclaredSize ? resolveSizingLength(style[axis]) ?? limit : limit;
      const size = Math.max(minimum, Math.min(limit, preferred));
      if (readBoxSizing(style) !== "border-box") return size;
      const padding = resolvePadding(style);
      const border = resolveBorder(style);
      const inset = axis === "height"
        ? padding.top + padding.bottom + border.top + border.bottom
        : padding.left + padding.right + border.left + border.right;
      return Math.max(0, size - inset);
    };

    let available = Number(axis === "height" ? viewportHeight : viewportWidth);
    let ancestor = node.parent === null ? undefined : layoutNodeOf(node.parent);
    if (ancestor !== undefined) available = Math.min(available, bound(physicalStyleOf(ancestor.id), false));
    while (ancestor !== undefined) {
      const style = physicalStyleOf(ancestor.id);
      if (isScrollContainer(style)) return Math.min(available, bound(style, true));
      ancestor = ancestor.parent === null ? undefined : layoutNodeOf(ancestor.parent);
    }
    return available;
  }

  function intrinsicInlineWidth(node: DomNode, value: unknown, available: number, formattingRoot = false): number | null {
    if (isStretchSize(value)) return Math.max(0, available);
    if (!isIntrinsicSize(value)) return null;
    if (isReplacedElement(node)) {
      const style = activeStyleOf(node.id);
      return resolveIntrinsicSize(node, style)?.width ?? 0;
    }
    const style = activeStyleOf(node.id);
    if (readDisplay(style) === "table") {
      const widths = measureTableWidths(node, true);
      const margin = resolveMargin(style);
      const padding = resolvePadding(style, 0);
      const border = resolveBorder(style);
      const edges = margin.left + margin.right + padding.left + padding.right + border.left + border.right;
      if (value === "min-content") return Math.max(0, widths.min - edges);
      if (value === "max-content") return Math.max(0, widths.max - edges);
      return Math.max(0, Math.min(widths.max - edges, Math.max(widths.min - edges, available)));
    }
    const ratio = aspectRatioOf(style);
    const height = resolveSizingLength(style["height"]);
    if (ratio !== null && height !== null) {
      const padding = resolvePadding(style, 0);
      const border = resolveBorder(style);
      const inset = readBoxSizing(style) === "border-box" ? padding.left + padding.right + border.left + border.right : 0;
      return Math.max(0, height * ratio - inset);
    }
    if (value === "min-content") return minContentInner(node, formattingRoot);
    const max = maxContentInner(node, formattingRoot);
    if (value === "max-content" || available >= max) return max;
    return Math.min(max, Math.max(minContentInner(node, formattingRoot), available));
  }

  function inlineSizingLength(node: DomNode, value: unknown, available: number | undefined,
    inset: number, margin: number, sizing: "content-box" | "border-box"): number | null {
    const length = resolveSizingLength(value, available);
    if (length !== null) return length;
    if (available === undefined && isStretchSize(value)) return null;
    const content = intrinsicInlineWidth(node, value, (available ?? Number.POSITIVE_INFINITY) - inset - margin);
    return content === null ? null : content + (sizing === "border-box" ? inset : 0);
  }

  function resolveNodeWidth(node: DomNode, style: ComputedStyle, containingWidth: Px, margin: Edges<Px>,
    padding: Edges<Px> = ZERO_MARGIN, border: Edges<Px> = ZERO_MARGIN): Px {
    return resolveWidth(style, containingWidth, margin, padding, border, (value, available) =>
      intrinsicInlineWidth(node, value, available));
  }

  function orthogonalInlineSize(node: DomNode, offer: Px, percentageBasis: number | undefined): Px | undefined {
    if (isReplacedElement(node)) return undefined;
    const style = activeStyleOf(node.id);
    const padding = resolvePadding(style, offer);
    const border = resolveBorder(style);
    const margin = resolveMargin(style);
    const inset = padding.left + padding.right + border.left + border.right;
    const sizing = readBoxSizing(style);
    const requested = style["width"];
    const margins = margin.left + margin.right;
    const available = Math.max(0, offer - inset - margins);
    const specified = resolveSizingLength(requested, percentageBasis);
    const size = specified !== null ? specified - (sizing === "border-box" ? inset : 0)
      : intrinsicInlineWidth(node, requested === "auto" || requested === undefined ? "fit-content" : requested, available, true)
        ?? intrinsicInlineWidth(node, "fit-content", available, true) ?? 0;
    return clampSize(px(Math.max(0, size)), inlineSizingLength(node, style["minWidth"], percentageBasis, inset, margins, sizing),
      inlineSizingLength(node, style["maxWidth"], percentageBasis, inset, margins, sizing), inset, sizing);
  }

  function layoutPositionedNode(id: NodeId, width: Px, height?: number, forcedHeight?: number,
    stretchInline?: boolean, inlineBasis = width): Fragment | null {
    const orthogonal = isOrthogonalToActiveFlow(id);
    const node = layoutNodeOf(id);
    if ((orthogonal || activeSpace !== null) && node !== undefined && isReplacedElement(node)) {
      return layoutNode(id, inlineBasis, height);
    }
    if (!orthogonal && forcedHeight === undefined) return layoutNode(id, width, height);
    const style = activeStyleOf(id);
    const margin = resolveMargin(style);
    const padding = resolvePadding(style, inlineBasis);
    const border = resolveBorder(style);
    const inset = (edge: AxisEdge): number => marginOnEdge(style, margin, edge, inlineBasis) + padding[edge] + border[edge];
    const forcedWidth = stretchInline ? px(Math.max(0, width - inset("left") - inset("right"))) : undefined;
    const usedHeight = forcedHeight === undefined ? undefined : clampSize(
      px(Math.max(0, forcedHeight - inset("top") - inset("bottom"))),
      resolveSizingLength(style["minHeight"], height),
      resolveSizingLength(style["maxHeight"], height),
      padding.top + padding.bottom + border.top + border.bottom,
      readBoxSizing(style),
    );
    return layoutNode(id, orthogonal ? inlineBasis : width, height, usedHeight, undefined, orthogonal ? forcedWidth : undefined);
  }

  function marginOnEdge(style: ComputedStyle, margin: Edges<Px>, edge: AxisEdge, inlineBasis: number): Px {
    const percent = percentOf(style[`margin${EDGE_CAP[edge]}`]);
    return percent === null ? margin[edge] : px(percent * inlineBasis / 100);
  }

  /**
   * Re-map a fragment subtree between a frag's virtual (inline↔x, block↔y)
   * coordinate space and its physical one — in both directions. Vertical
   * subtrees are laid out in the virtual space and transposed OUT
   * (`toPhys: true`); perpendicular children — a `horizontal-tb` element or a
   * different vertical mode inside a vertical context — are laid out
   * physically and transposed IN (`toPhys: false`) so the outer pass lands
   * them with the right physical geometry.
   *
   * Coordinate model (matches `offsetFragment`/paint): a fragment's stored
   * rects live in the space whose origin is that fragment's margin-box TL;
   * children are positioned relative to their PARENT's margin-box origin.
   * `frame` therefore anchors a frag space at its margin box: `ax,ay` is the
   * space origin in the input's stored coords (always the owner's margin-box
   * pos — `(0,0)` at rest), `bx..bh` the OUTPUT-space margin-box rect the
   * space maps onto, with `bw`/`bh` read as the block/inline extents of that
   * output rect.
   */
  interface TransFrame {
    readonly ax: number;
    readonly ay: number;
    readonly bx: number;
    readonly by: number;
    readonly bw: number;
    readonly bh: number;
  }

  function remapSubtree(root: Fragment, space: SpaceMap, toPhys: boolean): Fragment {
    const remapBaseline = (point: Px | undefined, extent: Px, reflected: boolean): Px | undefined =>
      point === undefined || !reflected ? point : px(extent - point);
    const remapRect = (r: Rect, f: TransFrame): Rect => {
      const relX = Number(r.x) - f.ax;
      const relY = Number(r.y) - f.ay;
      const rw = Number(r.width);
      const rh = Number(r.height);
      // Block-axis rel → output x (toPhys) / input-x → output y (toVirtual).
      const ox = toPhys
        ? f.bx + (space.blockFlip ? f.bw - (relY + rh) : relY)
        : f.bx + (space.inlineFlip ? f.bw - (relY + rh) : relY);
      const oy = toPhys
        ? f.by + (space.inlineFlip ? f.bh - (relX + rw) : relX)
        : f.by + (space.blockFlip ? f.bh - (relX + rw) : relX);
      return makeRect(px(ox), px(oy), r.height, r.width);
    };

    const remapFrag = (f: Fragment, frame: TransFrame): Fragment => {
      const b = f.box;
      const outMb = remapRect(b.marginBox, frame);
      const borderBox = remapRect(b.borderBox, frame);
      const contentBox = remapRect(b.contentBox, frame);
      const remapBox = (box: BoxGeometry): BoxGeometry => {
        const border = remapRect(box.borderBox, frame);
        return {
          ...border, borderBox: border, contentBox: remapRect(box.contentBox, frame),
          paddingBox: remapRect(box.paddingBox, frame), marginBox: remapRect(box.marginBox, frame),
        };
      };
      const control = f.controlText;
      const controlRect = control === undefined ? undefined : shiftRect(control.rect, b.contentBox.x, b.contentBox.y);
      const remappedControl = controlRect === undefined ? undefined : remapRect(controlRect, frame);
      const fallbackIcon = f.imageFallbackIcon === undefined ? undefined :
        remapRect(shiftRect(f.imageFallbackIcon, b.contentBox.x, b.contentBox.y), frame);
      const reflectX = toPhys ? space.blockFlip : space.inlineFlip;
      const reflectY = toPhys ? space.inlineFlip : space.blockFlip;
      const childFrame: TransFrame = { ax: 0, ay: 0, bx: 0, by: 0, bw: outMb.width, bh: outMb.height };
      const firstBaselineX = remapBaseline(f.firstBaseline, b.marginBox.height, reflectX);
      const lastBaselineX = remapBaseline(f.lastBaseline, b.marginBox.height, reflectX);
      const firstBaseline = remapBaseline(f.firstBaselineX, b.marginBox.width, reflectY);
      const lastBaseline = remapBaseline(f.lastBaselineX, b.marginBox.width, reflectY);
      const out: Fragment = {
        node: f.node,
        box: {
          x: borderBox.x,
          y: borderBox.y,
          width: borderBox.width,
          height: borderBox.height,
          contentBox,
          paddingBox: remapRect(b.paddingBox, frame),
          borderBox,
          marginBox: outMb,
        },
        ...(f.inlineBoxes === undefined ? {} : {
          inlineBoxes: f.inlineBoxes.map(row => ({ ...row, box: remapBox(row.box) })),
        }),
        children: f.children,
        ...(f.paintChildren === undefined ? {} : { paintChildren: f.paintChildren }),
        ...(f.scrollFlowBounds === undefined ? {} : { scrollFlowBounds: remapRect(f.scrollFlowBounds, childFrame) }),
        ...(firstBaselineX === undefined ? {} : { firstBaselineX }),
        ...(lastBaselineX === undefined ? {} : { lastBaselineX }),
        ...(firstBaseline === undefined ? {} : { firstBaseline }),
        ...(lastBaseline === undefined ? {} : { lastBaseline }),
        ...(f.collapsedTableBorder === undefined ? {} : {
          collapsedTableBorder: f.collapsedTableBorder.map((stroke) => ({
            rect: remapRect(stroke.rect, { ax: 0, ay: 0, bx: 0, by: 0, bw: outMb.width, bh: outMb.height }),
            side: stroke.side,
            vertical: !stroke.vertical,
          })),
        }),
        ...(f.text === undefined ? {} : { text: remapText(f.text, contentBox) }),
        ...(fallbackIcon === undefined ? {} : {
          imageFallbackIcon: shiftRect(fallbackIcon, -Number(contentBox.x), -Number(contentBox.y)),
        }),
        ...(control === undefined || remappedControl === undefined ? {} : {
          controlText: {
            ...control,
            rect: shiftRect(remappedControl, -Number(contentBox.x), -Number(contentBox.y)),
            run: remapText(control.run, remappedControl),
          },
        }),
      };
      const children = f.paintChildren === undefined ? f.children : new Set([...f.children, ...f.paintChildren]);
      for (const cid of children) {
        const child = fragments.get(cid);
        if (child === undefined) continue;
        fragments.set(cid, remapFrag(child, childFrame));
      }
      return out;
    };

    /** Glyphs are content-box-relative; remap them inside that box only. */
    const remapText = (t: TextRun, outContent: Rect): TextRun => {
      const cw = Number(outContent.width);
      const ch = Number(outContent.height);
      // A run stamped with a writingMode already carries its final axis —
      // perpendicular/nested subtrees pass through untransformed.
      const foreign = t.writingMode !== undefined;
      return {
        ...t,
        advanceAxis: foreign ? (t.advanceAxis ?? "x") : toPhys ? "y" : "x",
        writingMode: foreign ? t.writingMode : toPhys ? space.wm : "horizontal-tb",
        ...(t.decorations === undefined ? {} : {
          decorations: t.decorations.map(mark => {
            const vertical = mark.vertical !== true;
            const x = Number(mark.x);
            const y = Number(mark.y);
            const left = mark.vertical === true ? 0 : Number(mark.width);
            const top = mark.vertical === true ? Number(mark.width) : 0;
            return {
              ...mark,
              vertical,
              x: px((toPhys ? space.blockFlip : space.inlineFlip) ? cw - y - top : y),
              y: px((toPhys ? space.inlineFlip : space.blockFlip) ? ch - x - left : x),
            };
          }),
        }),
        ...(t.ranges === undefined ? {} : {
          ranges: new TextRangeGeometry(Array.from(t.ranges, ({ rect, ...range }) => toPhys ? {
            ...range,
            reverse: range.reverse !== space.inlineFlip,
            rect: {
              x: px(space.blockFlip ? cw - rect.y - rect.height : rect.y),
              y: px(space.inlineFlip ? ch - rect.x - rect.width : rect.x),
              width: rect.height, height: rect.width,
            },
          } : {
            ...range,
            reverse: range.reverse !== space.inlineFlip,
            rect: {
              x: px(space.inlineFlip ? cw - rect.y - rect.height : rect.y),
              y: px(space.blockFlip ? ch - rect.x - rect.width : rect.x),
              width: rect.height, height: rect.width,
            },
          })),
        }),
        glyphs: t.glyphs.map((g) => {
          const gx = Number(g.x);
          const gy = Number(g.y);
          const adv = Number(g.advance);
          const fs = Number(g.fontSize ?? t.fontSize);
          const verticalOrigin = toPhys && !foreign ? g.verticalOrigin : undefined;
          const x = toPhys
            ? (space.blockFlip ? cw - (gy + fs) : gy)
            : (space.inlineFlip ? cw - (gy + adv) : gy);
          const y = toPhys
            ? (space.inlineFlip ? ch - (gx + adv) : gx)
            : (space.blockFlip ? ch - (gx + fs) : gx);
          return {
            ...g,
            x: px(x + Number(verticalOrigin?.x ?? 0)),
            y: px(y + Number(verticalOrigin?.y ?? 0)),
            ...(verticalOrigin === undefined ? {} : { atBaseline: true }),
          };
        }),
      };
    };

    const mb = root.box.marginBox;
    return remapFrag(root, {
      ax: 0,
      ay: 0,
      bx: Number(mb.x),
      by: Number(mb.y),
      bw: Number(mb.height),
      bh: Number(mb.width),
    });
  }

  /**
   * Ruby layout (RFC 0026): a `display:ruby` box is a shrink-wrapped atomic
   * whose children partition by their COMPUTED `display` — `ruby-text` /
   * `ruby-text-container` become annotations, `ruby-base` /
   * `ruby-base-container` unwrap into base items, `none` (`<rp>`) drops,
   * and everything else (bare text, ordinary inline elements) is base
   * content. Each item keeps its own element id / style, so `<rt>`'s UA
   * `font-size: 50%` and per-span color survive.
   *
   * Geometry: content width = max(base extent, widest annotation); the
   * narrower run is centred inside it (`ruby-align: start` flushes to the
   * inline start edge — which transposes correctly inside vertical writing
   * since the ruby lays out in the space's virtual x). Annotations on the
   * `ruby-position: over` side stack above the base line, `under` below;
   * they grow the box's block size so the annotation always has room —
   * real engines let annotations overhang into the line gap instead, an
   * approximation documented in the RFC. `inter-character` maps to `over`.
   *
   * The base run is emitted as the LAST text-bearing child so
   * {@link rubyBaselineOff} can find it by scanning from the end: its
   * baseline (contentTop + its own ascent) is what the atomic member feeds
   * `vertical-align`, not the box's bottom margin edge.
   */
  function layoutRuby(node: DomNode, containingWidth: Px): Fragment {
    const style = activeStyleOf(node.id);
    const margin = resolveMargin(style);
    const padding = resolvePadding(style, containingWidth);
    const border = resolveBorder(style);

    interface RubyTextItem {
      readonly nodeId: NodeId;
      readonly text: string;
      readonly font: ShapingFont;
      readonly letterSpacing: number;
      readonly fontSize: number;
      readonly ascent: number;
      readonly lineHeight: number;
      readonly fragment?: Fragment;
    }
    const baseItems: RubyTextItem[] = [];
    interface RubyAnn {
      readonly item: RubyTextItem;
      readonly position: "over" | "under" | "inter-character";
      readonly sideChildren?: readonly NodeId[];
    }
    /**
     * One ruby segment: a base with the annotations that follow it. HTML's
     * pairing model assigns each `rt` to the FIRST unannotated base; extra
     * annotations with no free base stack on the last segment.
     */
    interface RubySegment {
      readonly base: RubyTextItem | null;
      readonly anns: RubyAnn[];
    }
    const segments: RubySegment[] = [];
    const pendingBases: RubyTextItem[] = [];
    const rtlRuby = activeSpace === null && readDirection(style) === "rtl";
    const addBase = (item: RubyTextItem): void => {
      baseItems.push(item);
      pendingBases.push(item);
    };
    const addAnn = (ann: RubyAnn): void => {
      if (pendingBases.length > 0) {
        segments.push({ base: pendingBases.shift()!, anns: [ann] });
        return;
      }
      const last = segments[segments.length - 1];
      if (last !== undefined) last.anns.push(ann);
      else segments.push({ base: null, anns: [ann] });
    };

    const rubyFontSize = Number(style.fontSize);
    const itemOf = (nodeId: NodeId, styleId: NodeId, text: string, fragment?: Fragment): RubyTextItem => {
      const st = activeStyleOf(styleId);
      const fs = Number(st.fontSize);
      return {
        nodeId,
        text,
        font: {
          fontSize: st.fontSize,
          fontWeight: readFontWeight(st),
          css: fontSelection(st),
          ...shapingLanguage(languageOf(layoutNodeOf(nodeId))),
          ...shapingDirectionProperties(st),
        },
        letterSpacing: readSpacing(st["letterSpacing"]),
        fontSize: fs,
        ascent: fragment === undefined ? 0.8 * fs : rubyBaselineOff(fragment),
        lineHeight: fragment?.box.marginBox.height ?? readLineHeight(st, fs),
        ...(fragment === undefined ? {} : { fragment }),
      };
    };
    const foldText = (raw: string): string => raw.replace(/\s+/g, " ");

    /** Flattened descendant text (nested elements fold into their parent's run). */
    const textOf = (id: NodeId): string => {
      const n = layoutNodeOf(id);
      if (n === undefined) return "";
      if (n.kind === "text") return n.text ?? "";
      let acc = "";
      for (const cid of contentChildren(n)) acc += textOf(cid);
      return acc;
    };

    const rawDisplay = (id: NodeId): string => {
      const st = childStyleOf(id);
      const v = st?.["display"];
      return typeof v === "string" ? v.trim().toLowerCase() : "inline";
    };
    const rubyPosition = (id: NodeId): string => {
      const st = childStyleOf(id);
      const v = st?.["rubyPosition"];
      return typeof v === "string" ? v.trim().toLowerCase() : "over";
    };

    const inlineBox = (id: NodeId, children: readonly NodeId[], inlineOffer: Px, minimumInline?: number): Fragment => {
      const st = activeStyleOf(id);
      const savedPseudo = ancestorPseudo;
      const savedDropCap = inlineDropCap;
      ancestorPseudo = undefined;
      inlineDropCap = {};
      try {
        const mode = minimumInline === undefined ? "no-wrap" : "ruby-annotation";
        const line = layoutInlineRun(children, inlineOffer, st, undefined, id, undefined, mode);
        const width = line.inlineSize ?? line.fragments.reduce((extent, child) =>
          Math.max(extent, child.box.marginBox.x + child.box.marginBox.width), 0);
        const padding = resolvePadding(st, inlineOffer);
        const border = resolveBorder(st);
        const size = readBoxSizing(st);
        const inlineInsets = padding.left + padding.right + border.left + border.right;
        const blockInsets = padding.top + padding.bottom + border.top + border.bottom;
        const side = minimumInline !== undefined;
        const declaredInline = side ? resolveSizingLength(st["width"]) : null;
        const declaredBlock = side ? resolveSizingLength(st["height"]) : null;
        const usedInline = declaredInline === null ? Math.max(width, minimumInline ?? 0)
          : Math.max(0, declaredInline - (size === "border-box" ? inlineInsets : 0));
        const usedBlock = declaredBlock === null ? line.height
          : Math.max(0, declaredBlock - (size === "border-box" ? blockInsets : 0));
        const box = buildBoxAtOrigin(resolveMargin(st), px(usedInline), px(usedBlock), padding, border);
        const alignment = side && st["rubyAlign"] !== "start" ? Math.max(0, usedInline - width) / 2 : 0;
        const placed = line.fragments.map((child) => register(offsetFragment(child, box.contentBox.x + alignment, box.contentBox.y)));
        return {
          node: id, box, children: placed,
          lastBaseline: px(box.contentBox.y + (line.baseline ?? 0.8 * st.fontSize)),
        };
      } finally {
        ancestorPseudo = savedPseudo;
        inlineDropCap = savedDropCap;
      }
    };

    const itemForContainer = (element: DomNode, children = contentChildren(element)): RubyTextItem => {
      return children.some(containsInlineRuby)
        ? itemOf(element.id, element.id, "", inlineBox(element.id, children, containingWidth))
        : itemOf(element.id, element.id, foldText(children.map(textOf).join("")));
    };

    const annotationFor = (element: DomNode, children = contentChildren(element)): RubyAnn => {
      const value = rubyPosition(element.id);
      if (value === "inter-character" && activeSpace === null) {
        return { position: "inter-character", item: itemOf(element.id, element.id, ""), sideChildren: children };
      }
      return { position: value === "under" ? "under" : "over", item: itemForContainer(element, children) };
    };

    const collect = (kidId: NodeId): void => {
      const kid = layoutNodeOf(kidId);
      if (kid === undefined) return;
      if (kid.kind === "text") {
        const t = foldText(kid.text ?? "");
        if (t.length > 0 && t !== " ") {
          addBase(itemOf(kidId, kid.parent ?? node.id, t));
        }
        return;
      }
      if (kid.kind !== "element") return;
      const kd = rawDisplay(kidId);
      if (kd === "none") return; // <rp> — its parens never paint.
      if (kd === "ruby") {
        const fragment = layoutNode(kidId, containingWidth);
        if (fragment !== null) addBase(itemOf(kidId, kidId, "", fragment));
        return;
      }
      if (kd === "ruby-text") {
        addAnn(annotationFor(kid));
        return;
      }
      if (kd === "ruby-text-container") {
        const implicit: NodeId[] = [];
        for (const g of contentChildren(kid)) {
          const gn = layoutNodeOf(g);
          if (gn === undefined) continue;
          if (gn.kind === "element" && rawDisplay(g) === "ruby-text") {
            addAnn(annotationFor(gn));
          } else {
            implicit.push(g);
          }
        }
        if (implicit.length > 0) {
          const annotation = annotationFor(kid, implicit);
          if (annotation.sideChildren !== undefined || annotation.item.fragment !== undefined || annotation.item.text.trim().length > 0) {
            if (annotation.position === "inter-character" && pendingBases.length > 1) {
              const bases = pendingBases.splice(0);
              const anchor = rtlRuby ? 0 : bases.length - 1;
              segments.push(...bases.map((base, index) => ({ base, anns: index === anchor ? [annotation] : [] })));
            } else {
              addAnn(annotation);
            }
          }
        }
        return;
      }
      if (kd !== "ruby-base-container" && contentChildren(kid).some(containsInlineRuby)) {
        addBase(itemForContainer(kid));
        return;
      }
      if (kd === "ruby-base" || kd === "ruby-base-container") {
        for (const g of contentChildren(kid)) collect(g);
        return;
      }
      const t = foldText(textOf(kidId));
      if (t.length > 0 && t !== " ") {
        addBase(itemOf(kidId, kidId, t));
      }
    };
    for (const kidId of contentChildren(node)) collect(kidId);

    // Bases that never received an annotation still occupy their own segment.
    for (const base of pendingBases) segments.push({ base, anns: [] });

    // Shape every item once; a segment's width is max(base, its annotations).
    const shaped = (item: RubyTextItem): { glyphs: LaidGlyph[]; advance: number } => {
      if (item.fragment !== undefined) return { glyphs: [], advance: item.fragment.box.marginBox.width };
      const out = shapeWordUnits(shaper, item.text, item.font, item.letterSpacing);
      return {
        glyphs: out.glyphs.map((g) => ({
          glyphId: g.glyphId,
          faceIndex: g.faceIndex,
          x: px(g.dx),
          y: px(g.dy),
          advance: px(g.advance),
          ...glyphPlacement(g),
        })),
        advance: out.advance,
      };
    };
    const baseAsc = Math.max(0.8 * rubyFontSize, ...baseItems.map((i) => i.ascent));
    const baseH = baseItems.some((item) => item.fragment !== undefined)
      ? baseAsc + Math.max(0.2 * rubyFontSize, ...baseItems.map((item) => item.lineHeight - item.ascent))
      : Math.max(rubyFontSize, ...baseItems.map((item) => item.lineHeight));
    const sideAnnotation = (annotation: RubyAnn, baseHeight: number) => {
      const id = annotation.item.nodeId;
      const computed = physicalStyleOf(id);
      const upright = textOrientationOf(computed) === "upright";
      const space = spaceMapFor("vertical-rl", upright ? "ltr" : readDirection(computed) ?? "ltr");
      const previous = activeSpace;
      activeSpace = space;
      virtualStyleCache.clear();
      try {
        const fragment = remapSubtree(inlineBox(id, annotation.sideChildren ?? [], px(baseHeight), baseHeight), space, true);
        const content = fragment.box.contentBox;
        const desiredTop = computed["rubyAlign"] === "start" ? 0 : (baseHeight - content.height) / 2;
        return { fragment, y: desiredTop - content.y };
      } finally {
        activeSpace = previous;
        virtualStyleCache.clear();
      }
    };
    const orderedSegments = rtlRuby && segments.some((seg) => seg.anns.some((ann) => ann.position === "inter-character"))
      ? [...segments].reverse() : segments;
    const segLayout = orderedSegments.map((seg) => {
      const base = seg.base === null ? null : { it: seg.base, s: shaped(seg.base) };
      const anns = seg.anns.filter((a) => a.position !== "inter-character").map((a) => ({ a, s: shaped(a.item) }));
      const over = anns.filter((r) => r.a.position === "over");
      const under = anns.filter((r) => r.a.position === "under");
      const sides = seg.anns.filter((a) => a.position === "inter-character").map((a) => sideAnnotation(a, baseH));
      const width = Math.max(
        base?.s.advance ?? 0,
        ...over.map((r) => r.s.advance),
        ...under.map((r) => r.s.advance),
      );
      const overH = over.reduce((acc, r) => acc + r.a.item.lineHeight, 0);
      const underH = under.reduce((acc, r) => acc + r.a.item.lineHeight, 0);
      const sideW = sides.reduce((sum, entry) => sum + entry.fragment.box.marginBox.width, 0);
      return { base, over, under, sides, width, sideW, overH, underH };
    });

    // The box covers every segment; over/under stacks are per segment, so the
    // block extent is the TALLEST stack, not the sum over segments.
    const align = typeof style["rubyAlign"] === "string" ? style["rubyAlign"].trim().toLowerCase() : "space-around";
    const centerish = align !== "start";
    // `space-between` justifies each annotation across its segment; the base
    // itself stays centred under the (possibly stretched) annotation.
    const spread = align === "space-between";
    const sideTop = segLayout.reduce((m, r) => Math.max(m, ...r.sides.map((s) => -s.y)), 0);
    const sideBottom = segLayout.reduce((m, r) => Math.max(m, ...r.sides.map((s) => s.y + s.fragment.box.marginBox.height - baseH)), 0);
    const overH = sideTop + segLayout.reduce((m, r) => Math.max(m, r.overH), 0);
    const underH = sideBottom + segLayout.reduce((m, r) => Math.max(m, r.underH), 0);
    const contentW = segLayout.reduce((acc, r) => acc + r.width + r.sideW, 0);
    const contentH = overH + baseH + underH;
    const box = buildBoxAtOrigin(margin, px(contentW), px(contentH), padding, border);
    const contentLeft = Number(box.contentBox.x);
    const contentTop = Number(box.contentBox.y);

    const alignX = (segW: number, runW: number): number =>
      centerish ? Math.max(0, (segW - runW) / 2) : 0;
    const annotationCaps = new Map<NodeId, number>();
    const edgeOverhang = (segment: (typeof segLayout)[number] | undefined) => {
      const base = segment?.base;
      if (segment === undefined || base === undefined || base === null) return { left: 0, right: 0, fontSize: 0 };
      let left = alignX(segment.width, base.s.advance);
      let right = Math.max(0, segment.width - base.s.advance - left);
      let limit = 0;
      let fontSize = 0;
      for (const annotation of [...segment.over, ...segment.under]) {
        const item = annotation.a.item;
        if (activeStyleOf(item.nodeId)["rubyOverhang"] === "none") {
          const used = spread && annotation.s.glyphs.length >= 2 ? segment.width : annotation.s.advance;
          const start = alignX(segment.width, used);
          left = Math.min(left, start);
          right = Math.min(right, Math.max(0, segment.width - used - start));
        } else if (annotation.s.advance > base.s.advance) {
          let cap = annotationCaps.get(item.nodeId);
          if (cap === undefined) {
            const ideograph = wordAdvance(shaper, "水", item.font, 0);
            cap = (ideograph > 0 ? ideograph : item.fontSize) / 2;
            annotationCaps.set(item.nodeId, cap);
          }
          limit = Math.max(limit, cap);
          fontSize = Math.max(fontSize, item.fontSize);
        }
      }
      return { left: Math.min(left, limit), right: Math.min(right, limit), fontSize };
    };
    const startOverhang = edgeOverhang(segLayout[0]);
    const lastSegment = segLayout.at(-1);
    const endOverhang = edgeOverhang(lastSegment?.sideW === 0 ? lastSegment : undefined);
    /** `space-between`: shift glyphs apart so the annotation fills `segW`. */
    const spreadGlyphs = (glyphs: readonly LaidGlyph[], segW: number, runW: number): readonly LaidGlyph[] => {
      if (!spread || glyphs.length < 2 || runW >= segW) return glyphs;
      const gap = (segW - runW) / (glyphs.length - 1);
      return glyphs.map((g, i) => ({ ...g, x: px(Number(g.x) + i * gap) }));
    };

    const childIds: FragmentId[] = [];
    // Bases first (all share the base line's baseline), then annotations.
    let segX = contentLeft;
    for (const r of segLayout) {
      if (r.base !== null) {
        const it = r.base.it;
        const dy = baseAsc - it.ascent;
        const glyphs: LaidGlyph[] = r.base.s.glyphs.map((g) => ({ ...g, y: px(Number(g.y) + dy) }));
        const frag: Fragment = it.fragment ?? {
          node: it.nodeId,
          box: buildBoxAtOrigin(ZERO_MARGIN, px(r.base.s.advance), px(baseH)),
          children: [],
          text: {
            fontSize: it.font.fontSize,
            fontWeight: it.font.fontWeight ?? 400,
            ...(synthesizeBoldAllowed(it.font.css) ? {} : { synthesizeBold: false }),
            glyphs,
          },
        };
        childIds.push(
          register(offsetFragment(frag, segX + alignX(r.width, r.base.s.advance), contentTop + overH + (it.fragment === undefined ? 0 : dy))),
        );
      }
      let sideX = segX + r.width;
      for (const side of r.sides) {
        childIds.push(register(offsetFragment(side.fragment, sideX, contentTop + overH + side.y)));
        sideX += side.fragment.box.marginBox.width;
      }
      segX = sideX;
    }
    // Over annotations stack upward from the base top, per segment.
    segX = contentLeft;
    for (const r of segLayout) {
      let y = contentTop + overH - sideTop;
      for (const ann of r.over) {
        y -= ann.a.item.lineHeight;
        const grow = spread && ann.s.glyphs.length >= 2 && ann.s.advance < r.width;
        const frag: Fragment = ann.a.item.fragment ?? {
          node: ann.a.item.nodeId,
          box: buildBoxAtOrigin(ZERO_MARGIN, px(grow ? r.width : ann.s.advance), px(ann.a.item.lineHeight)),
          children: [],
          text: {
            fontSize: ann.a.item.font.fontSize,
            fontWeight: ann.a.item.font.fontWeight ?? 400,
            ...(synthesizeBoldAllowed(ann.a.item.font.css) ? {} : { synthesizeBold: false }),
            glyphs: grow
              ? spreadGlyphs(ann.s.glyphs, r.width, ann.s.advance).map((g) => ({ ...g }))
              : ann.s.glyphs.map((g) => ({ ...g })),
          },
        };
        childIds.push(
          register(offsetFragment(frag, segX + (grow ? 0 : alignX(r.width, ann.s.advance)), y)),
        );
      }
      segX += r.width + r.sideW;
    }
    // Under annotations stack downward from the base bottom.
    segX = contentLeft;
    for (const r of segLayout) {
      let y = contentTop + overH + baseH + sideBottom;
      for (const ann of r.under) {
        const grow = spread && ann.s.glyphs.length >= 2 && ann.s.advance < r.width;
        const frag: Fragment = ann.a.item.fragment ?? {
          node: ann.a.item.nodeId,
          box: buildBoxAtOrigin(ZERO_MARGIN, px(grow ? r.width : ann.s.advance), px(ann.a.item.lineHeight)),
          children: [],
          text: {
            fontSize: ann.a.item.font.fontSize,
            fontWeight: ann.a.item.font.fontWeight ?? 400,
            ...(synthesizeBoldAllowed(ann.a.item.font.css) ? {} : { synthesizeBold: false }),
            glyphs: grow
              ? spreadGlyphs(ann.s.glyphs, r.width, ann.s.advance).map((g) => ({ ...g }))
              : ann.s.glyphs.map((g) => ({ ...g })),
          },
        };
        childIds.push(
          register(offsetFragment(frag, segX + (grow ? 0 : alignX(r.width, ann.s.advance)), y)),
        );
        y += ann.a.item.lineHeight;
      }
      segX += r.width + r.sideW;
    }

    return {
      node: node.id, box, children: childIds,
      ...(baseItems.length > 0 ? { lastBaseline: px(contentTop + overH + baseAsc) } : {}),
      ...(startOverhang.left > 0 || endOverhang.right > 0 ? { rubyOverhang: {
        left: { cap: startOverhang.left, fontSize: startOverhang.fontSize },
        right: { cap: endOverhang.right, fontSize: endOverhang.fontSize },
      } } : {}),
    };
  }

  /**
   * A `display:ruby` atomic's baseline: the BASE run's baseline, found by
   * scanning the box's children for the first text run that is not an
   * annotation (`rt`/`rtc` node). Falls back to the bottom margin edge when
   * the ruby degenerated to annotation-only content.
   */
  function rubyBaselineOff(frag: Fragment): number {
    if (frag.lastBaseline !== undefined) return frag.lastBaseline;
    for (const cid of frag.children) {
      const cf = fragments.get(cid);
      if (cf === undefined || cf.text === undefined) continue;
      const tag = layoutNodeOf(cf.node)?.tag;
      if (tag === "rt" || tag === "rtc") continue;
      return Number(cf.box.contentBox.y) + 0.8 * Number(cf.text.fontSize);
    }
    return Number(frag.box.marginBox.height);
  }

  function firstAdjoiningBlock(children: readonly NodeId[]): NodeId | undefined {
    for (const id of children) {
      const child = layoutNodeOf(id);
      if (child === undefined || child.kind === "comment" || child.kind === "doctype") continue;
      if (child.kind === "text" && visualWords(child.text ?? "", undefined).length === 0) continue;
      const style = childStyleOf(id);
      if (child.kind !== "element" || style === null || isInlineLevelChild(child, style)) break;
      const position = readPosition(style);
      if (position === "absolute" || position === "fixed" || readFloat(style) !== "none" || readDisplay(style) === "none") continue;
      if (readClear(style) === "none") return id;
      break;
    }
    return undefined;
  }

  function adjoiningTopMargin(nodeId: NodeId, containingWidth: Px): number {
    let id: NodeId | undefined = nodeId;
    let width = containingWidth;
    let positive = 0;
    let negative = 0;
    while (id !== undefined) {
      const node = layoutNodeOf(id);
      if (node === undefined) break;
      const style = activeStyleOf(id);
      const margin = resolveMargin(style);
      const orthogonal = isOrthogonalToActiveFlow(node.id);
      const top = orthogonal ? marginOnEdge(style, margin, "top", width) : margin.top;
      positive = Math.max(positive, top);
      negative = Math.min(negative, top);
      const display = readDisplay(style);
      if ((display !== "block" && display !== "list-item") || establishesBfc(style) ||
        isReplacedElement(node) || orthogonal) break;
      const padding = resolvePadding(style, width);
      const border = resolveBorder(style);
      if (padding.top !== 0 || border.top !== 0) break;
      id = firstAdjoiningBlock(contentChildren(node));
      if (id !== undefined) width = resolveNodeWidth(node, style, width, margin, padding, border);
    }
    return positive + negative;
  }

  type InlineBoxes = NonNullable<Fragment["inlineBoxes"]>;
  type BlockInlineFlow = {
    readonly children: readonly NodeId[];
    readonly owners: ReadonlyMap<NodeId, readonly NodeId[]>;
    readonly splits: ReadonlyMap<NodeId, { first: number; last: number }>;
    readonly emptyRuns: ReadonlySet<NodeId>;
  };
  type InlineFlowSlice = Pick<BlockInlineFlow, "owners" | "splits" | "emptyRuns"> & {
    readonly start: number;
    readonly end: number;
    readonly firstLine: number;
  };

  function splitBlockInlineFlow(children: readonly NodeId[], containingWidth: Px): BlockInlineFlow | undefined {
    const inline = (node: DomNode, style: ComputedStyle): boolean => style.display === "inline" &&
      isInlineLevelChild(node, style) && !isReplacedElement(node) && !changesWritingMode(node.id) && node.tag !== "br" && node.tag !== "wbr";
    const containsBlock = (node: DomNode): boolean => {
      for (const id of contentChildren(node)) {
        const child = layoutNodeOf(id);
        if (child?.kind !== "element") continue;
        const style = activeStyleOf(id);
        const position = readPosition(style);
        if (position === "absolute" || position === "fixed" || readFloat(style) !== "none") continue;
        if (!isInlineLevelChild(child, style) || inline(child, style) && containsBlock(child)) return true;
      }
      return false;
    };
    type Builder = {
      children: NodeId[];
      owners: Map<NodeId, readonly NodeId[]>;
      splits: Map<NodeId, { first: number; last: number }>;
      ranges: { chain: readonly NodeId[]; start: number; end: number }[];
    };
    let result: Builder | undefined;
    const append = (node: DomNode, inherited: readonly NodeId[], flow: Builder): void => {
      const chain = [...inherited, node.id];
      const start = flow.children.length;
      for (const id of contentChildren(node)) {
        const child = layoutNodeOf(id);
        if (child === undefined || child.kind === "comment" || child.kind === "doctype") continue;
        const style = child.kind === "element" ? activeStyleOf(id) : null;
        if (style !== null && inline(child, style) && contentChildren(child).length > 0) {
          append(child, chain, flow);
          continue;
        }
        flow.owners.set(id, chain);
        const position = style === null ? "static" : readPosition(style);
        if (style !== null && !isInlineLevelChild(child, style) && readFloat(style) === "none" &&
            position !== "absolute" && position !== "fixed") {
          for (const owner of chain) {
            const prior = flow.splits.get(owner);
            if (prior === undefined) flow.splits.set(owner, { first: flow.children.length, last: flow.children.length });
            else prior.last = flow.children.length;
          }
        }
        flow.children.push(id);
      }
      if (flow.splits.has(node.id)) flow.ranges.push({ chain, start, end: flow.children.length });
    };
    for (const [index, id] of children.entries()) {
      const node = layoutNodeOf(id);
      if (node?.kind !== "element" || !inline(node, activeStyleOf(id)) || !containsBlock(node)) {
        result?.children.push(id);
        continue;
      }
      result ??= { children: children.slice(0, index), owners: new Map(), splits: new Map(), ranges: [] };
      append(node, [], result);
    }
    if (result === undefined) return undefined;
    const flow = result;
    const markers = new Map<number, readonly NodeId[]>();
    const hasContent = (start: number, end: number): boolean => {
      for (let index = start; index < end; index += 1) {
        const child = layoutNodeOf(flow.children[index]!)!;
        const style = activeStyleOf(child.id);
        if (child.kind === "text") {
          const text = child.text ?? "";
          const space = readWhiteSpace(style);
          if (/[^\t\n\f\r ]/u.test(text) || (space === "pre-line" ? /[\r\n]/u.test(text) :
            text.length > 0 && space !== "normal" && space !== "discard")) return true;
        } else if (isInlineLevelChild(child, style)) return true;
      }
      return false;
    };
    const addMarker = (index: number, chain: readonly NodeId[]): void => {
      const prior = markers.get(index);
      if (prior === undefined || prior.every((owner, i) => chain[i] === owner)) markers.set(index, chain);
    };
    for (const { chain, start, end } of flow.ranges) {
      const owner = chain.at(-1)!;
      const style = activeStyleOf(owner);
      const { first, last } = flow.splits.get(owner)!;
      const border = resolveBorder(style);
      const padding = resolvePadding(style, containingWidth);
      const margin = resolveMargin(style);
      const blockEdges = border.top !== 0 || border.bottom !== 0 || padding.top !== 0 || padding.bottom !== 0;
      const hasEdge = (edge: "left" | "right"): boolean => blockEdges || border[edge] !== 0 || padding[edge] !== 0 ||
        marginOnEdge(style, margin, edge, containingWidth) !== 0;
      const reversed = readDirection(style) === "rtl";
      if (hasEdge(reversed ? "right" : "left") && !hasContent(start, first)) addMarker(first, chain);
      if (hasEdge(reversed ? "left" : "right") && !hasContent(last + 1, end)) addMarker(last + 1, chain);
    }
    const emptyRuns = new Set<NodeId>();
    if (markers.size === 0) return { ...flow, emptyRuns };
    const expanded: NodeId[] = [];
    const newPositions: number[] = [];
    for (let index = 0; index <= flow.children.length; index += 1) {
      const chain = markers.get(index);
      if (chain !== undefined) {
        const id = nodeId(nextAnonymousId++);
        const owner = layoutNodeOf(chain.at(-1)!)!;
        const style = activeStyleOf(owner.id);
        generatedNodes.set(id, { owner,
          node: { id, kind: "element", tag: "span", children: [], parent: owner.id },
          style: { display: "inline", color: style.color, fontSize: style.fontSize } as unknown as ComputedStyle,
        });
        emptyRuns.add(id);
        flow.owners.set(id, chain);
        expanded.push(id);
      }
      newPositions.push(expanded.length);
      if (index < flow.children.length) expanded.push(flow.children[index]!);
    }
    for (const position of flow.splits.values()) {
      position.first = newPositions[position.first]!;
      position.last = newPositions[position.last]!;
    }
    return { children: expanded, owners: flow.owners, splits: flow.splits, emptyRuns };
  }

  const unionBox = (left: BoxGeometry, right: BoxGeometry): BoxGeometry => {
    const borderBox = unionRect(left.borderBox, right.borderBox)!;
    const contentBox = unionRect(left.contentBox, right.contentBox)!;
    return {
      x: borderBox.x, y: borderBox.y, width: contentBox.width, height: contentBox.height,
      borderBox, contentBox, paddingBox: unionRect(left.paddingBox, right.paddingBox)!,
      marginBox: unionRect(left.marginBox, right.marginBox)!,
    };
  };
  function mergeInlineFragments(parts: readonly Fragment[]): Fragment[] {
    const groups = new Map<NodeId, Fragment[]>();
    for (const part of parts) {
      if (part.children.length === 0 || part.inlineBoxes === undefined) continue;
      const group = groups.get(part.node);
      if (group === undefined) groups.set(part.node, [part]);
      else group.push(part);
    }
    const merged: Fragment[] = [];
    for (const part of parts) {
      const group = part.children.length === 0 || part.inlineBoxes === undefined ? undefined : groups.get(part.node);
      if (group === undefined || group.length === 1) {
        merged.push(part);
        continue;
      }
      if (group[0] !== part) continue;
      const rows = new Map<number, InlineBoxes[number]>();
      for (const frag of group) {
        for (const row of frag.inlineBoxes!) {
          const before = rows.get(row.line);
          rows.set(row.line, before === undefined ? row : { ...row, box: unionBox(before.box, row.box) });
        }
      }
      const inlineBoxes = [...rows.values()].sort((a, b) => a.line - b.line);
      const box = inlineBoxes.map(row => row.box).reduce(unionBox);
      const children: Fragment[] = [];
      for (const frag of group) {
        const dx = Number(frag.box.marginBox.x) - box.marginBox.x;
        const dy = Number(frag.box.marginBox.y) - box.marginBox.y;
        for (const childId of frag.children) {
          const child = fragments.get(childId);
          if (child === undefined) continue;
          fragments.delete(childId);
          children.push(dx === 0 && dy === 0 ? child : offsetFragment(child, dx, dy));
        }
      }
      merged.push({ node: part.node, box, inlineBoxes, children: mergeInlineFragments(children).map(register) });
    }
    return merged;
  }

  /**
   * Block layout (design.md §8.2 `layoutBlock`): resolve this box's width, stack
   * its children top-to-bottom (cursorY += child margin-box height), then
   * resolve its height from style or the accumulated content height.
   *
   * Two Phase 5-7 BRANCHES (task 7.1; Req 16.1) ride inside this default flow,
   * keyed off properties read defensively off the open ComputedStyle index
   * signature (the generator does not yet emit them, so they never fire for a
   * real-cascade document — see the module doc):
   *
   *   - **float** (`float:left|right`): the child is shifted to the container's
   *     left/right content edge and TAKEN OUT of the vertical flow, so `cursorY`
   *     is not advanced and the following in-flow content flows beside it.
   *   - **positioned** (`position:relative|absolute`): a `relative` child is
   *     laid out in normal flow then visually offset by its insets (its in-flow
   *     space is preserved, so `cursorY` advances by its margin box); an
   *     `absolute` child is removed from flow (no `cursorY` advance) and placed
   *     at its insets relative to the container's content origin.
   */
  function ordinaryFlow(node: DomNode): boolean {
    let current: DomNode | undefined = node;
    while (current && current.kind !== "document") {
      const style = activeStyleOf(current.id);
      if (style.display !== "block" || readPosition(style) !== "static" || style["position"] === "sticky" ||
          readFloat(style) !== "none" || readWritingMode(style) !== "horizontal-tb" || establishesMulticol(style) ||
          isSvgForeignObject(current) || effectiveZoom(style) !== 1) return false;
      current = current.parent === null ? undefined : dom.nodes.get(current.parent);
    }
    return current?.id === dom.root;
  }

  function independentRow(style: ComputedStyle): boolean {
    return style.display === "flex" || style.display === "grid" || style.display === "block" && establishesBfc(style);
  }

  function simpleRow(entry: CachedSubtree, style: ComputedStyle, width: number): boolean {
    const box = entry.root.box;
    return entry.postLayout === 0 && entry.insideMarkerTexts === undefined && entry.forceContentHeight === -1 &&
      entry.forcedContentWidth === -1 && entry.width === width && independentRow(style) &&
      readPosition(style) === "static" && style["position"] !== "sticky" && readFloat(style) === "none" &&
      readClear(style) === "none" && readZIndex(style) === 0 && readWritingMode(style) === "horizontal-tb" &&
      effectiveZoom(style) === 1 && box.marginBox.x === 0 && box.marginBox.y === 0 && box.borderBox.y === 0 &&
      box.borderBox.height > 0 && Number.isSafeInteger(box.borderBox.height * 64) &&
      box.marginBox.height === box.borderBox.height && blockMarginShift(style, width - box.marginBox.width, false) === 0;
  }

  function layoutBlock(node: DomNode, containingWidth: Px, containingHeight?: number, forceContentHeight?: number, maxHeight?: number, fc?: FlowCtx, forcedContentWidth?: Px, checkedLine?: NodeId): Fragment {
    return finishSteps(blockSteps(node, containingWidth, containingHeight, forceContentHeight, maxHeight, fc, forcedContentWidth, checkedLine));
  }

  function* blockSteps(node: DomNode, containingWidth: Px, containingHeight?: number, forceContentHeight?: number, maxHeight?: number, fc?: FlowCtx, forcedContentWidth?: Px, checkedLine?: NodeId): LayoutSteps<Fragment> {
    const style = activeStyleOf(node.id);
    const scrollContainer = isScrollContainer(style);
    let scrollFlowBounds: Rect | null = null;
    const svgContainingBlock = isSvgForeignObject(node);
    const margin = svgContainingBlock ? ZERO_MARGIN : resolveMargin(style);
    const padding = svgContainingBlock ? ZERO_MARGIN : resolvePadding(style, containingWidth);
    const border = svgContainingBlock ? ZERO_MARGIN : tableCellBorders.get(node.id) ?? resolveBorder(style);
    // `forcedContentWidth` is the flex algorithm's resolved MAIN size: a flex
    // item's used size is the flexed target, not its declared `width` (which
    // only seeds `flex-basis:auto`). Other callers leave it undefined.
    const contentWidth = forcedContentWidth ?? resolveNodeWidth(node, style, containingWidth, margin, padding, border);

    if (options?.viewportFirst && fc?.viewportTop !== undefined && !probeDepth && activeSpace === null &&
        forceContentHeight === undefined && maxHeight === undefined && forcedContentWidth === undefined &&
        node.kind === "element" && node.children.length && style.display === "block" &&
        containsPaint(style) && !svgContainingBlock && !scrollContainer && !establishesMulticol(style) &&
        (style["position"] ?? "static") === "static" && readWritingMode(style) === "horizontal-tb" &&
        readFloat(style) === "none" && !establishesTransformContainingBlock(style) && effectiveZoom(style) === 1) {
      const top = fc.viewportTop + margin.top;
      const h = top > prelayoutEnd || top < prelayoutStart ? definiteHeightOf(style, padding, border, containingHeight) : undefined;
      if (h !== undefined && h > 0 && Number.isFinite(h)) {
        const box = buildBoxAtOrigin(margin, contentWidth, px(h), padding, border);
        const bottom = top + box.borderBox.height;
        if (top > prelayoutEnd || bottom < prelayoutStart) {
          if (top > prelayoutEnd) deferredTop = Math.min(deferredTop, top);
          else deferredBottom = Math.max(deferredBottom, bottom);
          (deferredRows ??= []).push({ node: node.id, top, bottom, width: containingWidth, height: containingHeight });
          return { node: node.id, box, children: [] };
        }
      }
    }

    if (checkedLine === undefined && forceContentHeight !== undefined && forcedContentWidth !== undefined && fc === undefined &&
        maxHeight === undefined && activeSpace === null && !scrollContainer && !svgContainingBlock &&
        node.kind === "element" && node.id >= 0 && node.tag !== "button" && style.display === "block" &&
        node.children.length === 1 && readAlignContent(style) === "stretch" &&
        !hasFirstPseudo(ancestorPseudo ?? style) && !decorationOrigins(node.id).length) {
      const children = contentChildren(node);
      const child = children.length === 1 ? layoutNodeOf(children[0]!) : undefined;
      if (child?.kind === "text") {
        checkedLine = child.id;
        const line = shortLine(child, style, contentWidth);
        if (line && line.firstBaseline !== undefined && line.lastBaseline !== undefined) {
          const box = buildBoxAtOrigin(margin, contentWidth, px(Math.max(0, forceContentHeight)), padding, border);
          const { x, y } = box.contentBox;
          return {
            node: node.id, box, children: [register(offsetFragment(line, x, y))],
            firstBaseline: px(y + line.firstBaseline), lastBaseline: px(y + line.lastBaseline),
          };
        }
      }
    }

    let preparedFlat: PreText[] | undefined;
    if (options?.deferGlyphs && activeSpace === null && node.id >= 0 && node.kind === "element" &&
        (style.display === "block" || style.display === "list-item") &&
        node.children.length > 0 && node.children.length <= 12 && !scrollContainer && !svgContainingBlock &&
        node.tag !== "button" && node.tag !== "html" && node.tag !== "body" && retained?.owner !== node.id &&
        forceContentHeight === undefined && maxHeight === undefined && !fc?.bfc.hasFloats() &&
        !usesCentralBaseline(style) && readAlignContent(style) === "stretch" && aspectRatioOf(style) === null) {
      const children = contentChildren(node);
      const single = children.length === 1 ? layoutNodeOf(children[0]!) : undefined;
      if (single?.kind === "text" && single.id >= 0 && single.parent === node.id && single.text &&
          /\S/.test(single.text) && !hasFirstPseudo(ancestorPseudo ?? style) && !decorationOrigins(node.id).length &&
          readDirection(style) === "ltr" && containerBidiWrap(style, unicodeBidiKeyword(style)) === null) {
        const textStyle = activeStyleOf(single.id);
        if (textStyle.display !== "none" && readWhiteSpace(textStyle) === "normal" &&
            readPosition(textStyle) === "static" && simpleLtrText(textForBidi(single.text, "normal"))) {
          const line = shortLine(single, style, contentWidth) ?? layoutInline(single, contentWidth, style, undefined, textStyle);
          const height = resolveHeight(style, px(Math.max(0, line.box.marginBox.height)), padding, border, containingHeight);
          const box = buildBoxAtOrigin(margin, contentWidth, height, padding, border);
          const { x, y } = box.contentBox;
          return { node: node.id, box, children: [register(offsetFragment(line, x, y))],
            ...(line.firstBaseline === undefined ? {} : { firstBaseline: px(y + line.firstBaseline) }),
            ...(line.lastBaseline === undefined ? {} : { lastBaseline: px(y + line.lastBaseline) }) };
        }
      } else if (children.length > 1 || single?.kind === "element") {
        const members = flatMembers(node.id, children, style, false);
        preparedFlat = members;
        const run = members && fitFlatLine(members, style, node.id, contentWidth,
          !lineHeightQuirks || style.display === "list-item");
        if (run) {
          const height = resolveHeight(style, px(Math.max(0, run.height)), padding, border, containingHeight);
          const box = buildBoxAtOrigin(margin, contentWidth, height, padding, border);
          const { x, y } = box.contentBox;
          const ids = new Array<FragmentId>(run.fragments.length);
          for (let i = 0; i < ids.length; i++) ids[i] = register(offsetFragment(run.fragments[i]!, x, y));
          return { node: node.id, box, children: ids,
            firstBaseline: px(y + run.firstBaseline!), lastBaseline: px(y + run.baseline!) };
        }
      }
    }

    // Containing-block ownership (CSS 2.1 §10.1 + Transforms §4): a box whose
    // `position` is non-static — OR that carries a transform — is the CB for
    // its `absolute` descendants, and a TRANSFORMED box additionally captures
    // `fixed` descendants. Owning means opening an abs frame so descendants
    // queue here instead of bubbling to an outer ancestor.
    const selfPosition = typeof style["position"] === "string" ? style["position"] : "static";
    const selfTransform = svgContainingBlock || containsPaint(style) || establishesTransformContainingBlock(style);
    const isCbOwner =
      (selfPosition !== "static" && selfPosition !== "") || selfTransform;
    // ---- block formatting context (RFC 0003) --------------------------------
    // `shared` is non-null when this block PARTICIPATES in its parent's BFC —
    // i.e. it does not establish a fresh one. A BFC root gets its own float
    // registry and margin chains cannot cross its edges.
    const shared: FlowCtx | undefined =
      fc !== undefined && !(node.parent === dom.root && node.tag === "html") && !establishesBfc(style) ? fc : undefined;
    const bfc = shared?.bfc ?? new BlockFormattingContext();
    if (isCbOwner) {
      absStack.push({ items: [], capturesFixed: selfTransform, bfc });
    }

    // ---- parent/first-child top-margin collapse (CSS 2.1 §8.3.1) ------------
    // Peek at the first in-flow child: when this block has no top border or
    // padding and is not itself a BFC root, its top margin collapses with the
    // first in-flow child's. Out-of-flow children (floats, positioned) are
    // skipped; an inline-level or cleared first child blocks the collapse (the
    // anonymous block around an inline run has zero margins — and it still
    // consumes the first-in-flow slot).
    const resume = retained?.owner === node.id && probeDepth === 0 ? retained : undefined;
    if (resume && (!sameFlowStyle(style) || resume.children !== node.children || resume.width !== contentWidth ||
        deferred || activeSpace !== null || bfc.hasFloats() || !ordinaryFlow(node))) throw flowMiss;
    const tableChildren = resume ? [] : tableFormattingChildren(node, "table");
    const inlineFlow = splitBlockInlineFlow(tableChildren, contentWidth);
    const flatChildren = inlineFlow?.children ?? tableChildren;
    const firstCollapseId = shared !== undefined && border.top === 0 && padding.top === 0
      ? firstAdjoiningBlock(flatChildren)
      : undefined;
    const marginTopEff = firstCollapseId === undefined
      ? margin.top
      : px(adjoiningTopMargin(node.id, containingWidth));

    // Children register in this box's LOCAL frame — the fragment is still at the
    // origin here and only the box itself is offset by the grandparent later — so
    // the content origin runs from the MARGIN-box origin: +margin → border box,
    // +border+padding → content box. Zero margins ⇒ the historical values.
    const contentLeft = margin.left + border.left + padding.left;
    const contentTop = marginTopEff + border.top + padding.top;
    const viewportOrigin = options?.viewportFirst && !selfTransform && selfPosition === "static" &&
      (!scrollContainer || node.tag === "html" || node.tag === "body") && activeSpace === null &&
      readAlignContent(style) === "stretch" && effectiveZoom(style) === 1
      ? node.kind === "document" ? 0 : fc?.viewportTop : undefined;

    // This block's content-box origin in the shared BFC's coordinates (a BFC
    // root anchors its own BFC at its content box — (0, 0)).
    const contentOriginBfcX = shared === undefined ? 0 : shared.originX + contentLeft;
    const contentOriginBfcY = shared === undefined ? 0 : shared.originY + contentTop;

    // The DEFINITE content height this block offers its percentage-height
    // children and its relatively positioned descendants. A length, a
    // percentage or calc against a definite containing height, or `stretch`
    // against that same height, is definite. `auto` stays indefinite even
    // when an ancestor's height is known — a percentage does not skip an
    // auto-height box (CSS 2.1 §10.5).
    const declaredHeight = style["height"];
    const ratio = aspectRatioOf(style);
    // `height: auto` with a preferred aspect ratio and a definite width takes
    // that ratio's block size (CSS Sizing 4). Percentage insets of children
    // then resolve against it.
    const aspectHeight =
      forceContentHeight === undefined &&
      !isDefiniteBlockSize(declaredHeight, containingHeight) &&
      ratio !== null &&
      Number(contentWidth) > 0
        ? Number(contentWidth) / ratio
        : undefined;
    const definiteChildHeight = node.id === dom.root && node.kind === "document"
      ? Number(viewportHeight)
      : forceContentHeight !== undefined
        ? Math.max(0, forceContentHeight)
        : isDefiniteBlockSize(declaredHeight, containingHeight)
          ? Number(resolveHeight(style, px(0), padding, border, containingHeight))
          : aspectHeight;

    // `penY` is the border-bottom edge of the last in-flow content (in THIS
    // block's content coordinates); `pending` is the trailing collapsed-margin
    // chain — the value the next in-flow child's top margin collapses into.
    // Floats and positioned boxes touch neither (they are out of flow); the
    // chain also survives across a float (adjoining-ness is unaffected by
    // out-of-flow siblings, per spec).
    let penY = 0;
    let pending: number | null = null;
    const staticPositionStart = staticPositions.length;
    // The first in-flow child whose top margin folded into this block's own
    // top margin (null when the slot is taken by an inline run / cleared
    // child / nothing). Compared by id — out-of-flow and boxless children
    // between it and its turn never match, so it can only fire once.
    const collapseWithParent = firstCollapseId;
    // Paint groups for the stacking pass (CSS2.1 Appendix E + z-index): 0 =
    // positioned children with negative z (paint under in-flow content), 1 =
    // normal flow + floats, 2 = positioned children with z ≥ 0 / auto.
    type ChildSlot = { kind: "frag"; id: FragmentId; group: 0 | 1 | 2; z: number; only?: "paint" | "layout" };
    const inFlow: FragmentId[] = [];
    let stacked: ChildSlot[] | undefined;
    function stacking(): ChildSlot[] {
      return stacked ??= inFlow.map(id => ({ kind: "frag", group: 1, z: 0, id }));
    }
    function appendChild(id: FragmentId, positioned: boolean, z: number): void {
      if (!stacked && !positioned && z === 0) inFlow.push(id);
      else stacking().push({ kind: "frag", group: positioned ? (z < 0 ? 0 : 2) : 1, z, id });
    }
    const flowRight = contentOriginBfcX + contentWidth;
    const appendFloat = (fragment: Fragment, minY: number, requireCurrentLine = false): boolean => {
      const childStyle = activeStyleOf(fragment.node);
      const width = Number(fragment.box.marginBox.width);
      const height = Number(fragment.box.marginBox.height);
      const top = bfc.floatTop(minY, width, contentOriginBfcX, flowRight, readClear(childStyle));
      if (requireCurrentLine && top !== minY) return false;
      const side = readFloat(childStyle) === "left" ? "left" : "right";
      const spot = bfc.placeFloat(side, width, height, top, contentOriginBfcX, flowRight);
      const x = contentLeft + spot.x - contentOriginBfcX;
      const y = contentTop + spot.y - contentOriginBfcY;
      if (scrollContainer) scrollFlowBounds = unionRect(scrollFlowBounds, shiftRect(fragment.box.marginBox, x, y));
      const position = childStyle["position"] === "sticky" ? "sticky" : readPosition(childStyle);
      const insets = position === "relative" ? readInsets(childStyle, contentWidth, definiteChildHeight ?? null) : null;
      const z = readZIndex(childStyle);
      stacking().push({
        kind: "frag",
        group: position === "static" ? 1 : z < 0 ? 0 : 2,
        z: position === "static" ? 0 : z,
        id: register(offsetFragment(
          fragment,
          x + (insets?.left ?? 0),
          y + (insets?.top ?? 0),
        )),
      });
      return true;
    };
    let firstBaseline: number | undefined;
    let lastBaseline: number | undefined;
    if (resume && flow && incr) {
      if (resume.height !== definiteChildHeight) throw flowMiss;
      const dirtyRows = flow.dirty.size;
      const updated = flow.update(resume, id => {
        const childStyle = childStyleOf(id);
        if (!childStyle || !independentRow(childStyle)) throw flowMiss;
        const before = fragments.size;
        incr.entries.delete(id);
        const raw = layoutNode(id, contentWidth, definiteChildHeight);
        const entry = incr.entries.get(id);
        if (!entry || entry.root !== raw || !simpleRow(entry, childStyle, contentWidth) ||
            entry.descendants.size !== fragments.size - before) throw flowMiss;
        for (const key of entry.descendants.keys()) fragments.delete(key);
        return entry;
      });
      if (flow.forPaint) flow.emit(updated, fragments, contentLeft, contentTop, offsetFragment);
      else deferred = new FlowFragments(fragments, updated, contentLeft, contentTop, offsetFragment);
      if (incr.stats) incr.stats.hits += resume.ids.length - dirtyRows;
      penY = updated.range.height;
      pending = 0;
      if (updated.range.first !== undefined) firstBaseline = contentTop + updated.range.first;
      if (updated.range.last !== undefined) lastBaseline = contentTop + updated.range.last;
    }
    let nextInlineLine = 0;
    const shellOrigin = viewportOrigin !== undefined && !probeDepth && !inlineFlow && flatChildren.length >= 8 &&
      style["direction"] !== "rtl" && !scrollContainer ? viewportOrigin + contentTop : undefined;
    let shells: Map<ComputedStyle, BoxGeometry | null> | undefined;
    const reuseBlocks = incr && activeSpace === null && probeDepth === 0 && inlineFlow === undefined &&
      !scrollContainer && style["direction"] !== "rtl" && flatChildren.length >= 8 ? incr : undefined;
    for (let ci = 0; ci < flatChildren.length; ci += 1) {
      if (segmented && --remaining === 0) {
        remaining = 8;
        yield;
      }
      const childNodeId = flatChildren[ci]!;
      const childNode = layoutNodeOf(childNodeId);
      if (childNode === undefined || childNode.kind === "comment" || childNode.kind === "doctype") {
        continue;
      }
      const childStyle = childStyleOf(childNodeId);
      if (shellOrigin !== undefined && childStyle && childNodeId >= 0 && childNode.children.length &&
          !pending && !bfc.hasFloats() && shellOrigin + penY > prelayoutEnd && childStyle.display === "block" &&
          isHtmlElement(childNode) && !isReplacedElement(childNode) && !tableCellBorders.has(childNodeId) &&
          !orthogonalSpacingStyles.has(childNodeId)) {
        let template = shells?.get(childStyle);
        if (template === undefined) {
          template = null;
          const margin = resolveMargin(childStyle);
          if (containsPaint(childStyle) && !margin.top && !margin.bottom && !margin.left && !margin.right &&
              !isScrollContainer(childStyle) && !establishesMulticol(childStyle) && (childStyle["position"] ?? "static") === "static" &&
              readWritingMode(childStyle) === "horizontal-tb" && readFloat(childStyle) === "none" &&
              !establishesTransformContainingBlock(childStyle) && effectiveZoom(childStyle) === 1 &&
              !isIntrinsicSize(childStyle["width"]) && !isIntrinsicSize(childStyle["minWidth"]) && !isIntrinsicSize(childStyle["maxWidth"])) {
            const padding = resolvePadding(childStyle, contentWidth);
            const border = resolveBorder(childStyle);
            const h = definiteHeightOf(childStyle, padding, border, definiteChildHeight);
            if (h !== undefined && h > 0 && Number.isFinite(h)) {
              const w = resolveNodeWidth(childNode, childStyle, contentWidth, margin, padding, border);
              const box = buildBoxAtOrigin(margin, w, px(h), padding, border);
              if (box.marginBox.width === contentWidth) template = box;
            }
          }
          if ((shells?.size ?? 0) < 32) (shells ??= new Map()).set(childStyle, template);
        }
        if (template) {
          const top = shellOrigin + penY;
          const box = offsetBox(template, contentLeft, contentTop + penY);
          deferredTop = Math.min(deferredTop, top);
          (deferredRows ??= []).push({ node: childNodeId, top, bottom: top + box.borderBox.height,
            width: px(contentWidth), height: definiteChildHeight });
          appendChild(register({ node: childNodeId, box, children: [] }), false, readZIndex(childStyle));
          penY += box.borderBox.height;
          pending = 0;
          continue;
        }
      }
      if (reuseBlocks && childStyle && !pending && !bfc.hasFloats()) {
        const hit = reuseBlocks.entries.get(childNodeId);
        const saved = hit && blockPlacements.get(hit);
        if (hit && saved && childStyle === saved.style && hit.epoch === reuseBlocks.epoch &&
            hit.width === contentWidth && hit.containingHeight === (definiteChildHeight ?? -1) &&
            (!textRangeGeometry || hit.textRangeGeometry) && reuseBlocks.clean(childNodeId) &&
            !tableCellBorders.has(childNodeId) && !orthogonalSpacingStyles.has(childNodeId) &&
            reuseSubtree(hit, saved.fragment)) {
          if (reuseBlocks.stats) reuseBlocks.stats.hits++;
          const raw = hit.root;
          const y = contentTop + penY;
          if (raw.firstBaseline !== undefined) firstBaseline ??= y + raw.firstBaseline;
          if (raw.lastBaseline !== undefined) lastBaseline = y + raw.lastBaseline;
          const last = saved.fragment.box.marginBox;
          if (last.x !== contentLeft || last.y !== y) saved.fragment = offsetFragment(raw, contentLeft, y);
          appendChild(register(saved.fragment), false, saved.z);
          penY += raw.box.borderBox.height;
          pending = 0;
          continue;
        }
      }

      // ---- inline formatting context -------------------------------------
      if (isInlineLevelChild(childNode, childStyle)) {
        const firstChild = ci;
        const runIds: NodeId[] = [];
        while (ci < flatChildren.length) {
          const mId = flatChildren[ci]!;
          const mNode = layoutNodeOf(mId);
          if (mNode === undefined || mNode.kind === "comment" || mNode.kind === "doctype") {
            ci += 1;
            continue;
          }
          const mStyle = childStyleOf(mId);
          if (mStyle?.display === "none") {
            ci += 1;
            continue;
          }
          if (!isInlineLevelChild(mNode, mStyle) && (mStyle === null || readFloat(mStyle) === "none")) {
            break;
          }
          runIds.push(mId);
          ci += 1;
        }
        ci -= 1; // the for-loop's ++ re-advances past the last run member.

        // The anonymous block wrapping the run has zero margins, so the chain
        // collapses to `pending` itself — the run's top edge lands at
        // `penY + pending` (≡ the previous margin-box bottom).
        const runTop = penY + (pending ?? 0);
        const runTopBfc = contentOriginBfcY + runTop;
        if (runIds.length === 1 && childNode.kind === "text" && childNodeId >= 0 && !inlineFlow &&
            activeSpace === null && !hasFirstPseudo(ancestorPseudo ?? style) && !/[^\t\n\f\r ]/.test(childNode.text ?? "")) {
          const textStyle = activeStyleOf(childNodeId);
          if (readWhiteSpace(textStyle) === "normal" && (textStyle["textTransform"] ?? "none") === "none" &&
              readPosition(textStyle) === "static") {
            const placed = offsetFragment({ node: childNodeId, box: collapsedSpaceBox, children: noLineChildren },
              contentLeft, contentTop + runTop);
            if (scrollContainer) scrollFlowBounds = unionRect(scrollFlowBounds, placed.box.marginBox);
            appendChild(register(placed), false, 0);
            continue;
          }
        }
        // Each line box shortens and shifts against the floats spanning its
        // own y (CSS 2.1 §9.5 line-box rule) — this is what "text wraps around
        // floats" means, including floats floated by ancestor siblings (the
        // registry is shared through non-BFC blocks).
        const narrowLine = (localY: number): { x0: number; x1: number } => {
          const r = bfc.intrusion(
            runTopBfc + localY,
            contentOriginBfcX,
            contentOriginBfcX + contentWidth,
          );
          return { x0: r.x0 - contentOriginBfcX, x1: r.x1 - contentOriginBfcX };
        };
        const dropSlot: { cap?: { side: "left" | "right"; width: number; height: number } } = {};
        inlineDropCap = dropSlot;
        const run = layoutInlineRun(runIds, px(contentWidth), style, narrowLine, node.id, definiteChildHeight, "normal", {
          hasObstacles: bfc.hasFloats(), checkedLine,
          measure: (id) => {
            const floated = layoutNodeOf(id);
            if (floated?.kind !== "element") return null;
            try {
              return layoutShrinkToFit(floated, activeStyleOf(id), contentWidth, definiteChildHeight);
            } finally {
              inlineDropCap = dropSlot;
            }
          },
          place: (fragment, top, requireCurrentLine) => appendFloat(fragment, runTopBfc + top, requireCurrentLine),
          fitLineTop: (top, width) =>
            bfc.fitY(runTopBfc + top, Math.min(contentWidth, width), contentOriginBfcX, flowRight) - runTopBfc,
        }, inlineFlow === undefined ? undefined : {
          owners: inlineFlow.owners, splits: inlineFlow.splits, emptyRuns: inlineFlow.emptyRuns,
          start: firstChild, end: ci, firstLine: nextInlineLine,
        }, !inlineFlow && firstChild === 0 && ci + 1 === flatChildren.length && preparedFlat?.length === runIds.length
          ? preparedFlat : undefined);
        nextInlineLine += run.lineCount ?? 0;
        if (dropSlot.cap !== undefined) {
          bfc.placeFloat(
            dropSlot.cap.side,
            dropSlot.cap.width,
            dropSlot.cap.height,
            runTopBfc,
            contentOriginBfcX,
            contentOriginBfcX + contentWidth,
          );
        }
        for (const frag of run.fragments) {
          const inlineStyle = activeStyleOf(frag.node);
          const positioned = readPosition(inlineStyle) === "relative";
          const z = positioned ? readZIndex(inlineStyle) : 0;
          const placed = offsetFragment(frag, contentLeft, contentTop + runTop);
          if (scrollContainer) scrollFlowBounds = unionRect(scrollFlowBounds, placed.box.marginBox);
          appendChild(register(placed), positioned, z);
        }
        if (run.height === 0 && run.firstBaseline === undefined) continue;
        if (run.firstBaseline !== undefined) firstBaseline ??= contentTop + runTop + run.firstBaseline;
        if (run.baseline !== undefined) lastBaseline = contentTop + runTop + run.baseline;
        penY = runTop + run.height;
        pending = null; // the anonymous block's zero margins add nothing.
        continue;
      }

      const float = childStyle === null ? "none" : readFloat(childStyle);
      const rawPosition = childStyle === null ? "static" : readPosition(childStyle);
      const stickySelf = childStyle !== null && childStyle["position"] === "sticky";
      const position = stickySelf ? "sticky" : rawPosition;

      // Out-of-flow children (§10.1): `absolute` queues on the nearest
      // containing-block frame (the stack top); `fixed` queues on the nearest
      // TRANSFORMED ancestor's frame, else the initial containing block
      // (frame 0 — the viewport). Neither advances `penY`/`pending`.
      if (position === "absolute" || position === "fixed") {
        let frame = absStack[absStack.length - 1]!;
        if (position === "fixed") {
          for (let fi = absStack.length - 1; fi >= 0; fi -= 1) {
            if (absStack[fi]!.capturesFixed) {
              frame = absStack[fi]!;
              break;
            }
            if (fi === 0) frame = absStack[0]!; // viewport
          }
          if (!frame.capturesFixed) frame = absStack[0]!;
        }
        const z = readZIndex(childStyle);
        const preserveSlot =
          position === "absolute" && frame.bfc === bfc &&
          (isCbOwner || typeof childStyle?.["zIndex"] !== "number");
        const slot = preserveSlot
          ? {
              id: register({
                node: childNodeId,
                box: buildBoxAtOrigin(ZERO_MARGIN, px(0), px(0)),
                children: [],
              }),
              originX: contentOriginBfcX - contentLeft,
              originY: contentOriginBfcY - contentTop,
              nested: !isCbOwner,
            }
          : undefined;
        if (slot !== undefined) {
          stacking().push({
            kind: "frag", group: z < 0 ? 0 : 2, z, id: slot.id,
            ...(slot.nested ? { only: "paint" as const } : {}),
          });
        }
        const staticBlock = penY + (pending ?? 0);
        const staticInline = readInsetValue(childStyle, "left", activeSpace === null ? viewportWidth : viewportHeight) === null &&
          readInsetValue(childStyle, "right", activeSpace === null ? viewportWidth : viewportHeight) === null;
        const staticBlockAxis = readInsetValue(childStyle, "top", activeSpace === null ? viewportHeight : viewportWidth) === null &&
          readInsetValue(childStyle, "bottom", activeSpace === null ? viewportHeight : viewportWidth) === null;
        const fromRight = activeSpace === null && readDirection(style) === "rtl";
        const staticParentPosition = frame === absStack[0] && (staticInline || staticBlockAxis) && node.kind === "element"
          ? { parent: node.id, inline: contentLeft + (fromRight ? contentWidth : 0), block: contentTop + staticBlock, space: activeSpace, fromRight }
          : undefined;
        const request: AbsReq = {
          childNodeId,
          fixed: position === "fixed",
          bfc,
          staticBfcX: contentOriginBfcX,
          staticBfcY: contentOriginBfcY + staticBlock,
          ...(staticParentPosition === undefined ? {} : { staticParentPosition }),
          ...(slot === undefined ? {} : { slot }),
        };
        frame.items.push(request);
        staticPositions.push(request);
        continue;
      }

      if (float === "left" || float === "right") {
        const childFrag = layoutShrinkToFit(childNode, childStyle!, contentWidth, definiteChildHeight);
        if (childFrag !== null) appendFloat(childFrag, contentOriginBfcY + penY + (pending ?? 0));
        continue; // out of flow: neither penY nor pending changes.
      }

      const orthogonal = isOrthogonalToActiveFlow(childNodeId);
      const childMargin = childStyle === null ? ZERO_MARGIN : resolveMargin(childStyle);
      const marginTop = orthogonal && childStyle !== null
        ? marginOnEdge(childStyle, childMargin, "top", contentWidth) : childMargin.top;

      // The gap between the last in-flow border-bottom and this border top.
      // With no live chain the child's own top margin applies in full — unless
      // this is the first in-flow child collapsing through the parent's top
      // edge, in which case the joint margin already sits above the parent.
      let gap: number;
      if (pending === null) {
        gap = collapseWithParent === childNodeId ? 0 : marginTop;
      } else {
        gap = collapsedMargin(pending, marginTop);
      }
      let borderTop = penY + gap;

      // `clear` (§8.3.1 clearance): the border top is pushed below the matching
      // floats' bottoms; the collapsed margin above is kept.
      const clear = childStyle === null ? "none" : readClear(childStyle);
      const clearLocal = clear === "none" ? borderTop : bfc.clearanceY(clear) - contentOriginBfcY;
      const hasClearance = clearLocal > borderTop;
      if (hasClearance) borderTop = clearLocal;
      let marginBoxTop = borderTop - marginTop;

      // Border-box narrowing (§9.5): a BFC-establishing or block-level-replaced
      // child's border box must not overlap floats — it shrinks to the free
      // interval and drops below them when nothing fits. A NORMAL block keeps
      // its full border box; only its line boxes shorten (inside its own
      // layout, via the shared BFC).
      const isReplaced = isReplacedElement(childNode);
      const childBfc = childStyle !== null && (establishesBfc(childStyle) || orthogonal);
      let childWidth = contentWidth;
      let marginBoxX = 0;
      if (childBfc || isReplaced) {
        let topBfc = contentOriginBfcY + borderTop;
        let free = bfc.intrusion(topBfc, contentOriginBfcX, contentOriginBfcX + contentWidth);
        if (free.x1 - free.x0 <= 0) {
          topBfc = bfc.fitY(
            contentOriginBfcY + borderTop,
            1,
            contentOriginBfcX,
            contentOriginBfcX + contentWidth,
          );
          free = bfc.intrusion(topBfc, contentOriginBfcX, contentOriginBfcX + contentWidth);
          borderTop = topBfc - contentOriginBfcY;
          marginBoxTop = borderTop - marginTop;
        }
        childWidth = px(Math.max(0, free.x1 - free.x0));
        marginBoxX = free.x0 - contentOriginBfcX;
      }

      const staticPositionMark = staticPositions.length;
      const provisionalTop = marginBoxTop;
      const pendingChild = beginNode(
        childNodeId,
        px(childWidth),
        definiteChildHeight,
        undefined,
        { bfc, originX: contentOriginBfcX + marginBoxX, originY: contentOriginBfcY + marginBoxTop,
          viewportTop: viewportOrigin === undefined ? undefined : viewportOrigin + contentTop + marginBoxTop },
      );
      const childFrag = pendingChild && "next" in pendingChild ? yield* pendingChild : pendingChild;
      if (childFrag === null) {
        continue;
      }
      const childBorderBoxH = Number(childFrag.box.borderBox.height);
      const usedTop = childFrag.box.borderBox.y - childFrag.box.marginBox.y;
      if (usedTop !== marginTop) {
        const usedGap = pending === null
          ? (collapseWithParent === childNodeId ? 0 : usedTop)
          : collapsedMargin(pending, usedTop);
        borderTop = clear === "none" ? borderTop + usedGap - gap : Math.max(borderTop, penY + usedGap);
        marginBoxTop = borderTop - usedTop;
      }
      if (childFrag.firstBaseline !== undefined) firstBaseline ??= contentTop + marginBoxTop + childFrag.firstBaseline;
      if (childFrag.lastBaseline !== undefined) lastBaseline = contentTop + marginBoxTop + childFrag.lastBaseline;
      const inlineReversed = activeSpace?.wm === "sideways-lr" ? style["direction"] !== "rtl" : style["direction"] === "rtl";
      const rightAlignedRoot = node.kind === "document" &&
        (childStyle?.["writingMode"] === "vertical-rl" || childStyle?.["writingMode"] === "sideways-rl");
      const shiftX = blockMarginShift(childStyle, childWidth - Number(childFrag.box.marginBox.width),
        rightAlignedRoot || inlineReversed !== (activeSpace?.inlineFlip ?? false));
      const shiftY = marginBoxTop - provisionalTop;
      marginBoxX += shiftX;
      if (shiftX !== 0 || shiftY !== 0) {
        for (let i = staticPositionMark; i < staticPositions.length; i += 1) {
          const request = staticPositions[i]!;
          if (request.bfc !== bfc) continue;
          request.staticBfcX += shiftX;
          request.staticBfcY += shiftY;
          if (request.slot !== undefined) {
            request.slot.originX += shiftX;
            request.slot.originY += shiftY;
          }
        }
      }

      let positioned = offsetFragment(childFrag, contentLeft + marginBoxX, contentTop + marginBoxTop);
      if (scrollContainer) scrollFlowBounds = unionRect(scrollFlowBounds, positioned.box.marginBox);
      if (position === "relative") {
        // Percentage insets resolve against THIS box's content box (the
        // child's containing block), and only when that height is definite.
        const insets = readInsets(childStyle, contentWidth, definiteChildHeight ?? null);
        positioned = offsetFragment(positioned, insets.left, insets.top);
      }
      const inlineOwners = inlineFlow?.owners.get(childNodeId);
      if (inlineOwners !== undefined) {
        const block = offsetBox(buildBoxAtOrigin(ZERO_MARGIN, contentWidth, px(childBorderBoxH)), contentLeft, contentTop + borderTop);
        const line = nextInlineLine++;
        for (let index = inlineOwners.length - 1; index >= 0; index -= 1) {
          const owner = inlineOwners[index]!;
          const inlineStyle = activeStyleOf(owner);
          const child = register(offsetFragment(positioned, -Number(block.marginBox.x), -Number(block.marginBox.y)));
          positioned = { node: owner, box: block, inlineBoxes: [{ line, box: block, block: true }], children: [child] };
          if (readPosition(inlineStyle) === "relative") {
            const inset = readInsets(inlineStyle, contentWidth, definiteChildHeight);
            positioned = offsetFragment(positioned, inset.left, inset.top);
          }
        }
      }
      const placedStyle = inlineOwners === undefined ? childStyle : activeStyleOf(positioned.node);
      const childZ = placedStyle === null ? 0 : readZIndex(placedStyle);
      if (reuseBlocks && childStyle && position === "static" && !orthogonal && clear === "none" &&
          independentRow(childStyle) &&
          !bfc.hasFloats() && marginTop === 0 && usedTop === 0 && childBorderBoxH > 0 &&
          childFrag.box.marginBox.height === childBorderBoxH && marginBoxX === 0 &&
          childFrag.box.marginBox.x === 0 && childFrag.box.marginBox.y === 0 && effectiveZoom(childStyle) === 1) {
        const entry = reuseBlocks.entries.get(childNodeId);
        if (entry?.root === childFrag && entry.insideMarkerTexts === undefined &&
            entry.forceContentHeight === -1 && entry.forcedContentWidth === -1) {
          blockPlacements.set(entry, { style: childStyle, fragment: positioned, z: childZ });
        }
      }
      const childPos = inlineOwners === undefined ? position !== "static" :
        placedStyle !== null && readPosition(placedStyle) !== "static";
      appendChild(register(positioned), childPos, childZ);
      // Margin-chain advance. An EMPTY in-flow block (zero border-box height —
      // auto height, no in-flow content, no border/padding) collapses its own
      // top and bottom margins into the chain WITHOUT consuming flow height:
      // it joins `pending` and `penY` stays at its border-top edge.
      const clearsMargin = clear !== "none" && pending !== null && pending !== 0 &&
        bfc.hasFloatAfter(clear, contentOriginBfcY);
      const selfEmpty = !hasClearance && !clearsMargin && !childBfc && !isReplaced &&
        childBorderBoxH === 0 && childFrag.firstBaseline === undefined;
      if (selfEmpty) {
        pending =
          pending === null
            ? collapsedMargin(childMargin.top, childMargin.bottom)
            : collapsedMargin(collapsedMargin(pending, childMargin.top), childMargin.bottom);
      } else {
        penY = borderTop + childBorderBoxH;
        pending = childFrag.box.marginBox.height - usedTop - childBorderBoxH;
      }
    }

    // In-flow content height: the last in-flow border-bottom — plus, for a BFC
    // root, the bottoms of the floats it CONTAINS (the "clearfix" behaviour:
    // a BFC grows to enclose its floats, CSS 2.1 §10.6.7). Float bottoms in a
    // shared BFC belong to the root's space and do not extend this block.
    const heightIsAuto =
      forceContentHeight === undefined &&
      aspectHeight === undefined &&
      !isDefiniteBlockSize(style["height"], containingHeight) &&
      maxHeight === undefined;
    const minContentHeight = clampSize(px(0), resolveSizingLength(style["minHeight"], containingHeight), undefined,
      padding.top + padding.bottom + border.top + border.bottom, readBoxSizing(style));
    const collapseBottom = shared !== undefined && heightIsAuto && border.bottom === 0 && padding.bottom === 0 &&
      Math.max(0, penY) >= minContentHeight;
    const contentFlowHeight = Math.max(
      0, penY + (collapseBottom ? 0 : pending ?? 0), shared === undefined ? bfc.floatsBottom() : 0,
    );

    let contentHeight =
      forceContentHeight !== undefined
        ? px(Math.max(0, forceContentHeight))
        : aspectHeight !== undefined
          ? px(aspectHeight)
          : resolveHeight(style, px(contentFlowHeight), padding, border, containingHeight);
    if (maxHeight !== undefined) {
      const maxH = Math.max(0, maxHeight);
      if (Number(contentHeight) > maxH) {
        contentHeight = px(maxH);
      }
    }
    const alignment = style["alignContent"];
    const centerContent = alignment === "center" || alignment === "space-around" || alignment === "space-evenly" ||
      (alignment === "normal" || alignment === undefined) && node.tag === "button" && isHtmlElement(node);
    const endContent = alignment === "end" || alignment === "flex-end";
    const extra = Math.max(0, contentHeight - contentFlowHeight);
    const contentOffset = style.display === "table-cell" ? 0 : centerContent ? extra / 2 : endContent ? extra : 0;
    if (contentOffset !== 0) {
      if (resume) throw flowMiss;
      for (const slot of stacking()) {
        const child = fragments.get(slot.id);
        if (child === undefined) continue;
        const position = readPosition(activeStyleOf(child.node));
        if (position !== "absolute" && position !== "fixed") {
          fragments.set(slot.id, offsetFragment(child, 0, contentOffset));
        }
      }
      if (firstBaseline !== undefined) firstBaseline += contentOffset;
      if (lastBaseline !== undefined) lastBaseline += contentOffset;
      for (let j = staticPositionStart; j < staticPositions.length; j += 1) {
        const request = staticPositions[j]!;
        if (request.bfc === bfc) request.staticBfcY += contentOffset;
        if (request.staticParentPosition?.parent === node.id) request.staticParentPosition.block += contentOffset;
      }
    }

    // ---- containing-block drain (CSS 2.1 §10.1) ----------------------------
    // If this block OWNS a containing-block frame, the absolute children that
    // queued during the walk now resolve against this (final) padding box.
    // Their static position is expressed in the BFC they were encountered in —
    // identical to this block's frame unless an inner BFC root intervened.
    if (isCbOwner) {
      const mine = absStack.pop()!;
      const padCbW = contentWidth + padding.left + padding.right;
      const padCbH = Number(contentHeight) + padding.top + padding.bottom;
      for (const item of mine.items) {
        if (item.slot !== undefined && !fragments.has(item.slot.id)) continue;
        const childStyle = childStyleOf(item.childNodeId);
        const sameBfc = item.bfc === bfc;
        const staticLeft = sameBfc
          ? item.staticBfcX - contentOriginBfcX + contentLeft
          : contentLeft;
        const staticTop = sameBfc
          ? item.staticBfcY - contentOriginBfcY + contentTop
          : contentTop + Number(contentHeight);
        const placed = placeAbsoluteFragment(
          layoutPositionedNode,
          item.childNodeId,
          childStyle,
          padCbW,
          padCbH,
          margin.left + border.left,
          marginTopEff + border.top,
          { x: staticLeft, y: staticTop },
          (fid) => fragments.get(fid),
          maxContentMarginBox,
          minContentMarginBox,
        );
        const z = readZIndex(childStyle);
        const slot = item.slot;
        if (slot !== undefined) {
          if (placed !== null) {
            fragments.set(slot.id, withGeneratedStyle(slot.nested ? {
              ...placed,
              paintOffset: {
                x: contentOriginBfcX - contentLeft - slot.originX,
                y: contentOriginBfcY - contentTop - slot.originY,
              },
            } : placed));
          }
          if (slot.nested) stacking().push({ kind: "frag", group: 2, z, id: slot.id, only: "layout" });
          continue;
        }
        stacking().push({
          kind: "frag",
          group: z < 0 ? 0 : 2,
          z,
          id: register(
            placed ?? {
              node: item.childNodeId,
              box: buildBoxAtOrigin(ZERO_MARGIN, px(0), px(0)),
              children: [],
            },
          ),
        });
      }
    }

    // Stacking order (CSS2.1 App. E): negative-z positioned descendants first
    // (under in-flow content), normal flow next, z≥0 positioned last — sorted
    // by z ascending inside each group, stably (DOM order preserved within a
    // level). Fragment `children` order IS the paint order.
    let activeSlots = stacked;
    if (inlineFlow !== undefined) {
      activeSlots = stacking();
      const continuedSlots = new Set<FragmentId>();
      const groups = new Map<NodeId, ChildSlot[]>();
      for (const slot of stacking()) {
        const part = fragments.get(slot.id);
        if (slot.only !== undefined || part === undefined || !inlineFlow.splits.has(part.node)) continue;
        const group = groups.get(part.node);
        if (group === undefined) groups.set(part.node, [slot]);
        else group.push(slot);
      }
      const addEmptyEndpoints = (fragment: Fragment): Fragment => {
        if (!inlineFlow.splits.has(fragment.node) || fragment.inlineBoxes === undefined) return fragment;
        for (const childId of fragment.children) {
          const child = fragments.get(childId);
          if (child !== undefined && inlineFlow.splits.has(child.node)) fragments.set(childId, addEmptyEndpoints(child));
        }
        const lines = fragment.inlineBoxes;
        const first = lines[0]!;
        const last = lines[lines.length - 1]!;
        if (first.block !== true && last.block !== true) return fragment;
        const empty = buildBoxAtOrigin(ZERO_MARGIN, px(0), px(0));
        const head = first.block === true ? [{ line: first.line - 0.5, block: true as const,
          box: offsetBox(empty, first.box.borderBox.x, first.box.borderBox.y) }] : [];
        const tail = last.block === true ? [{ line: last.line + 0.5, block: true as const,
          box: offsetBox(empty, last.box.borderBox.x, last.box.borderBox.y + last.box.borderBox.height) }] : [];
        return { ...fragment, inlineBoxes: [...head, ...lines, ...tail] };
      };
      for (const slots of groups.values()) {
        const part = mergeInlineFragments(slots.map(slot => fragments.get(slot.id)!))[0]!;
        fragments.set(slots[0]!.id, withGeneratedStyle(addEmptyEndpoints(part)));
        for (const slot of slots.slice(1)) {
          continuedSlots.add(slot.id);
          fragments.delete(slot.id);
        }
      }
      if (continuedSlots.size > 0) activeSlots = activeSlots.filter(slot => !continuedSlots.has(slot.id));
    }
    let childIds: readonly FragmentId[] = resume?.ids ?? inFlow;
    let paintChildren: FragmentId[] | undefined;
    if (activeSlots) {
      activeSlots.sort((a, b) => a.group - b.group || a.z - b.z);
      const ordered: FragmentId[] = [];
      for (const slot of activeSlots) {
        if (slot.only && !paintChildren) paintChildren = ordered.slice();
        if (slot.only !== "paint") ordered.push(slot.id);
        if (slot.only !== "layout") paintChildren?.push(slot.id);
      }
      childIds = resume?.ids ?? ordered;
    }

    if (reuseBlocks && flow && !retained && !paintChildren && !centerContent && !endContent &&
        !bfc.hasFloats() && childIds.length >= 32 && childIds.length > (flow.sequence?.ids.length ?? 0) &&
        flatChildren === node.children && ordinaryFlow(node)) {
      const rows: Pick<CachedSubtree, "root" | "descendants">[] = [];
      const empty = new Map<FragmentId, Fragment>();
      let y = contentTop;
      let blocks = 0;
      for (const key of childIds) {
        const placed = fragments.get(key);
        if (!placed || placed.box.marginBox.x !== contentLeft || placed.box.marginBox.y !== y) break;
        if (placed.box.marginBox.height === 0 && !placed.text && !placed.children.length &&
            placed.firstBaseline === undefined && placed.lastBaseline === undefined &&
            dom.nodes.get(placed.node)?.kind === "text") {
          rows.push({ root: offsetFragment(placed, -contentLeft, -y), descendants: empty });
          continue;
        }
        const entry = reuseBlocks.entries.get(placed.node);
        const saved = entry && blockPlacements.get(entry);
        if (!entry || !saved || saved.fragment !== placed || !simpleRow(entry, saved.style, contentWidth)) break;
        rows.push(entry);
        blocks++;
        y += entry.root.box.borderBox.height;
      }
      if (blocks >= 16 && rows.length === childIds.length && y === contentTop + penY) {
        flow.seed(node, style, reuseBlocks.epoch, contentWidth, definiteChildHeight, childIds, rows, fragments);
      }
    }

    // ---- parent/last-child bottom-margin collapse (CSS 2.1 §8.3.1) ---------
    // With auto height and no bottom border/padding (and not a BFC root), the
    // trailing margin chain folds into this block's own bottom margin. The
    // children's geometry is untouched — the child's margin simply rides
    // inside this block's enlarged bottom margin.
    const marginBottomEff = collapseBottom && pending !== null
      ? px(collapsedMargin(margin.bottom, pending))
      : margin.bottom;

    const box = buildBoxAtOrigin(
      { top: marginTopEff, right: margin.right, bottom: marginBottomEff, left: margin.left },
      contentWidth,
      contentHeight,
      padding,
      border,
    );
    return {
      node: node.id, box, children: childIds,
      ...(scrollFlowBounds === null ? {} : { scrollFlowBounds }),
      ...(paintChildren !== undefined ? { paintChildren } : {}),
      ...(firstBaseline === undefined ? {} : { firstBaseline: px(firstBaseline) }),
      ...(lastBaseline === undefined ? {} : { lastBaseline: px(lastBaseline) }),
      ...(style["display"] === "table-cell" ? { contentFlowHeight: px(contentFlowHeight) } : {}),
    };
  }

  /**
   * The INLINE FORMATTING CONTEXT (task: line boxes). Lays a run of consecutive
   * inline-level children (text nodes + display:inline / inline-block elements)
   * into LINE BOXES flowing left-to-right, wrapping greedily at the containing
   * width. Each member becomes its own fragment (a shaped single-line text run
   * for text members, a laid-out box for atomic members), positioned at its
   * (x, y) inside the run; the caller offsets them into the block's content
   * origin. Line height per line = max of that line's members; text-align
   * distributes each line's slack across ALL its members (row-level, unlike the
   * single-run alignment in {@link layoutInline}).
   *
   * A run with a single text member is behaviorally identical to `layoutInline`
   * (one line, or word-wrapped lines), so the existing per-text-node path is
   * byte-for-byte unchanged.
   */
  function scriptAt(fontSize: number, font?: ShapingFont): { sub?: number; super?: number } {
    const metrics = shaper.fontMetrics?.(font ?? { fontSize: px(fontSize) });
    const out: { sub?: number; super?: number } = {};
    if (metrics?.subscriptEm !== undefined) out.sub = metrics.subscriptEm * fontSize;
    if (metrics?.superscriptEm !== undefined) out.super = metrics.superscriptEm * fontSize;
    return out;
  }

  function reportedXHeight(style: ComputedStyle, node: DomNode | undefined): number | undefined {
    const em = shaper.fontMetrics?.(fontForNode(style, node))?.xHeightEm;
    return em === undefined ? undefined : em * Number(style.fontSize);
  }

  interface LineBounds {
    readonly above: number;
    readonly below: number;
  }

  function verticalFontMetrics(font: ShapingFont, metrics: FontLineMetrics | undefined) {
    const size = Number(font.fontSize);
    const rawAscentEm = font.ascentEm ?? metrics?.ascentEm;
    const round = metrics?.roundLineMetrics === true && font.vertical === undefined;
    const rawAscent = (rawAscentEm ?? 0.8) * size;
    const rawDescent = metrics?.ascentEm !== undefined && metrics.descentEm !== undefined
      ? metrics.descentEm * size : undefined;
    const ascent = round ? roundedFontAscent(rawAscent, rawDescent ?? 0, metrics?.ascentAdjustment) : rawAscent;
    const descent = round && rawDescent !== undefined ? Math.round(rawDescent) : rawDescent;
    return {
      ascent,
      ascentEm: round && rawAscentEm !== undefined && size !== 0 ? ascent / size : rawAscentEm,
      descent,
      round,
    };
  }

  const faceBounds = new Map<number, { size: number; bounds: LineBounds | undefined }>();
  function glyphBoundsFor(face: number, variations: ShapedGlyph["variations"], size: number): LineBounds | undefined {
    const hit = variations === undefined ? faceBounds.get(face) : undefined;
    if (hit?.size === size) return hit.bounds;
    const bounds = fontLineBounds(shaper.glyphLineMetrics?.(face, variations), size);
    if (variations === undefined && (hit || faceBounds.size < 64)) faceBounds.set(face, { size, bounds });
    return bounds;
  }

  function wordLineBounds(font: ShapingFont, primary: LineBounds, words: readonly WrappedWord[]): LineBounds {
    if (!shaper.glyphLineMetrics) return primary;
    let { above, below } = primary;
    let previous: ShapedGlyph | undefined;
    for (const word of words) {
      if (!word.run) continue;
      for (const glyph of word.run.glyphs) {
        if (previous?.faceIndex === glyph.faceIndex && previous.variations === glyph.variations) continue;
        previous = glyph;
        const bounds = glyphBoundsFor(glyph.faceIndex, glyph.variations, font.fontSize);
        if (bounds) {
          above = Math.max(above, bounds.above);
          below = Math.max(below, bounds.below);
        }
      }
    }
    return { above, below };
  }

  function naturalLineBounds(
    font: ShapingFont,
    primary: LineBounds,
    glyphs: readonly LaidGlyph[],
    start = 0,
    end = glyphs.length,
  ): LineBounds {
    let { above, below } = primary;
    if (shaper.glyphLineMetrics !== undefined) {
      let previous: LaidGlyph | undefined;
      for (let index = start; index < end; index += 1) {
        const glyph = glyphs[index]!;
        if (glyph.faceIndex === undefined) continue;
        if (previous?.faceIndex === glyph.faceIndex && previous.variations === glyph.variations &&
            previous.fontSize === glyph.fontSize) continue;
        previous = glyph;
        const glyphBounds = glyphBoundsFor(glyph.faceIndex, glyph.variations, glyph.fontSize ?? font.fontSize);
        if (glyphBounds === undefined) continue;
        above = Math.max(above, glyphBounds.above);
        below = Math.max(below, glyphBounds.below);
      }
    }
    return { above, below };
  }

  /** CSS 2.1 §10.8.1 half-leading: the glyph content area (ascent+descent)
   * centred in the line box. 0 when metrics are absent (legacy placement). */
  function halfLeadingOf(lineHeight: number, ascent: number, descent: number | undefined, round: boolean): number {
    if (descent === undefined) return 0;
    const leading = (lineHeight - (ascent + descent)) / 2;
    return round ? Math.floor(leading) : leading;
  }

  function xHeightSpread(xHeight: number | undefined): { xHeight?: number } {
    return xHeight === undefined ? {} : { xHeight };
  }

  function layoutShrinkToFit(
    node: DomNode,
    style: ComputedStyle,
    containingWidth: Px,
    containingHeight?: number,
  ): Fragment | null {
    if (isReplacedElement(node) || isOrthogonalToActiveFlow(node.id) ||
        (style["width"] !== "auto" && style["width"] !== undefined)) {
      return layoutNode(node.id, containingWidth, containingHeight);
    }
    const margin = resolveMargin(style);
    const padding = resolvePadding(style, containingWidth);
    const border = resolveBorder(style);
    const insets = padding.left + padding.right + border.left + border.right;
    const available = containingWidth - marginOnEdge(style, margin, "left", containingWidth) -
      marginOnEdge(style, margin, "right", containingWidth) - insets;
    const maximum = maxContentInner(node);
    const fit = available >= maximum ? maximum : Math.max(minContentInner(node), available);
    const sizing = readBoxSizing(style);
    const margins = containingWidth - available - insets;
    const width = clampSize(px(Math.max(0, fit)),
      inlineSizingLength(node, style["minWidth"], containingWidth, insets, margins, sizing),
      inlineSizingLength(node, style["maxWidth"], containingWidth, insets, margins, sizing), insets, sizing);
    return layoutNode(node.id, containingWidth, containingHeight, undefined, undefined, width);
  }

  function prepareLine(style: ComputedStyle, language: string | undefined) {
    const font = shapingFont(style, language);
    const metrics = shaper.fontMetrics?.(font);
    const natural = usesNormalLineHeight(style) ? fontLineBounds(metrics, font.fontSize) : undefined;
    const height = natural ? natural.above + natural.below : readLineHeight(style);
    const { ascent, descent, ascentEm, round } = verticalFontMetrics(font, metrics);
    const leading = halfLeadingOf(height, ascent, descent, round);
    const latin: ShapingFont = { ...font, direction: "ltr", script: "Latn" };
    const common: ShapingFont = { ...font, direction: "ltr", script: "Zyyy" };
    const han: ShapingFont = { ...font, direction: "ltr", script: "Hani" };
    const fields = {
      fontSize: font.fontSize, fontWeight: font.fontWeight ?? 400,
      ...(ascentEm === undefined ? {} : { ascentEm }),
      ...(synthesizeBoldAllowed(font.css) ? {} : { synthesizeBold: false }),
    };
    return { language, font, latin, common, han, natural, height, ascent, leading, fields,
      inkHeight: ascent + (descent ?? font.fontSize * 0.2), space: undefined as number | undefined,
      boxes: new Map<number, BoxGeometry>(),
      prefix: undefined as LinePrefix | undefined,
      lastText: undefined as string | undefined, lastLine: undefined as Fragment | undefined,
      lastGlyph: undefined as ShapedGlyph | undefined, lastBounds: undefined as LineBounds | undefined };
  }

  const lineSettings = new Map<ComputedStyle, ReturnType<typeof prepareLine>>();
  function shortLine(node: DomNode, container: ComputedStyle, width: Px): Fragment | undefined {
    const text = node.text;
    if (activeSpace !== null || !text || text.length > 192 || node.id < 0 ||
        readTextIndent(container, width) !== 0 || readDirection(container) === "rtl" ||
        containerBidiWrap(container, unicodeBidiKeyword(container)) !== null) return;
    const ideographs = text.charCodeAt(0) >= 0x3400;
    if (ideographs ? !/^[\u3400-\u9fff]+$/.test(text) : !/^[a-zA-Z0-9_]+(?: (?:[a-zA-Z0-9_]+|[+/:|=]))*$/.test(text)) return;
    const style = activeStyleOf(node.id);
    if (ideographs && style["wordBreak"] === "keep-all") return;
    if (readDirection(style) === "rtl" || readWhiteSpace(style) !== "normal" ||
        readSpacing(style["letterSpacing"]) !== 0 || style["wordBreak"] === "break-all" ||
        style["overflowWrap"] === "anywhere" || style["lineBreak"] === "anywhere" ||
        style["hyphens"] === "auto" || (style["textTransform"] ?? "none") !== "none") return;
    const align = readTextAlign(style);
    if (align !== "start" && align !== "left" && align !== "justify") return;
    const language = languageOf(node);
    let plan = lineSettings.get(style);
    if (!plan || plan.language !== language) {
      plan = prepareLine(style, language);
      if (lineSettings.size < 256) lineSettings.set(style, plan);
    }
    if (plan.lastText === text && plan.lastLine && plan.lastLine.box.width <= width) {
      return { ...plan.lastLine, node: node.id };
    }
    const { font, natural, ascent, leading, fields } = plan;
    const saved = plan.prefix;
    const prefix = saved && !ideographs && text.startsWith(saved.text) &&
      text.indexOf(" ", saved.text.length) < 0 ? saved : undefined;
    let words: ShapedRun[] | undefined;
    let tail: ShapedRun | undefined;
    let x = prefix?.advance ?? 0;
    if (x > width) return;
    let gap = prefix ? plan.space! : 0;
    let above = prefix?.above ?? natural?.above ?? ascent + leading;
    let below = prefix?.below ?? natural?.below ?? 0;
    let previous: ShapedGlyph | undefined;
    for (let start = prefix?.text.length ?? 0; start < text.length;) {
      const space = ideographs ? -1 : text.indexOf(" ", start);
      const end = ideographs ? start + 1 : space < 0 ? text.length : space;
      const word = text.slice(start, end);
      const run = shapeLineCached(shaper, word, ideographs ? plan.han : /[a-zA-Z]/.test(word) ? plan.latin : plan.common);
      if (x + run.advance > width || run.advance < 0 || (textRangeGeometry && run.glyphs.length !== word.length)) return;
      if (start && !ideographs && space < 0) {
        tail = run;
        if (!prefix) {
          plan.prefix = { text: text.slice(0, start), runs: words!.slice(), advance: x, above, below };
        } else if (options?.deferGlyphs && !placedPrefixes.has(prefix.runs)) placedPrefixes.set(prefix.runs, null);
      } else (words ??= []).push(run);
      if (textRangeGeometry || natural && shaper.glyphLineMetrics) {
        for (let i = 0; i < run.glyphs.length; i++) {
          const g = run.glyphs[i]!;
          if (textRangeGeometry && g.cluster !== i) return;
          if (!natural || !shaper.glyphLineMetrics ||
              previous?.faceIndex === g.faceIndex && previous.variations === g.variations) continue;
          previous = g;
          if (plan.lastGlyph?.faceIndex !== g.faceIndex || plan.lastGlyph.variations !== g.variations) {
            plan.lastGlyph = g;
            plan.lastBounds = glyphBoundsFor(g.faceIndex, g.variations, font.fontSize);
          }
          if (plan.lastBounds) {
            above = Math.max(above, plan.lastBounds.above);
            below = Math.max(below, plan.lastBounds.below);
          }
        }
      }
      x += run.advance;
      if (ideographs) {
        start = end;
        continue;
      }
      if (space < 0) break;
      gap = plan.space ??= wordAdvance(shaper, " ", font, 0) + readSpacing(style["wordSpacing"]);
      if (gap <= 0) return;
      x += gap;
      start = end + 1;
    }
    const baseline = px(above);
    const shift = baseline - ascent - leading;
    const height = px(natural ? above + below : plan.height);
    let box = plan.boxes.get(x);
    if (!box || box.height !== height) {
      box = buildBoxAtOrigin(ZERO_MARGIN, px(x), height);
      if (plan.boxes.size < 32) plan.boxes.set(x, box);
    }
    let run: TextRun;
    const runs = tail ? plan.prefix!.runs : words!;
    if (options?.deferGlyphs) {
      const source = !tail && runs.length < 12 ? runs.slice() : runs;
      run = deferredText(fields, source, tail, gap, leading, shift, textRangeGeometry ? baseline - ascent : undefined, plan.inkHeight);
    } else {
      const pairs = textRangeGeometry ? [] as number[] : undefined;
      const glyphs = positionShortLine(runs, gap, leading, shift, pairs, tail);
      run = { ...fields, glyphs, ...(pairs ? {
        ranges: new TextRangeGeometry({ horizontalPairs: pairs, top: baseline - ascent, height: plan.inkHeight }),
      } : {}) };
    }
    const line = { node: node.id, box, children: noLineChildren, text: run, firstBaseline: baseline, lastBaseline: baseline };
    if (options?.deferGlyphs) {
      plan.lastText = text;
      plan.lastLine = line;
    }
    return line;
  }

  type InlineMetricMode = "normal" | "pseudo" | "ruby";

  function inlineFontMetrics(style: ComputedStyle, font: ShapingFont, mode: InlineMetricMode) {
    const metrics = shaper.fontMetrics?.(font);
    const { ascent, ascentEm, descent, round } = verticalFontMetrics(font, metrics);
    const normalBounds = mode === "normal" && usesNormalLineHeight(style)
      ? fontLineBounds(metrics, font.fontSize) : undefined;
    const lineHeight = mode === "ruby"
      ? ascent + (descent ?? 0.2 * font.fontSize)
      : normalBounds === undefined ? readLineHeight(style, font.fontSize) : normalBounds.above + normalBounds.below;
    return {
      lineHeight, ascent, ascentEm, leading: halfLeadingOf(lineHeight, ascent, descent, round),
      ...xHeightSpread(metrics?.xHeightEm === undefined ? undefined : metrics.xHeightEm * style.fontSize),
      ...(descent === undefined ? {} : { descent }),
      ...(normalBounds === undefined ? {} : { normalBounds }),
    };
  }

  const inlinePlans = new WeakMap<ComputedStyle, { language: string | undefined; mode: InlineMetricMode;
    fields: ReturnType<typeof prepareInline> }>();

  function prepareInline(style: ComputedStyle, language: string | undefined, mode: InlineMetricMode) {
    const font = shapingFont(style, language);
    return {
      font,
      letterSpacing: readSpacing(style["letterSpacing"]),
      spaceAdvance: wordAdvance(shaper, " ", font, 0) + readSpacing(style["wordSpacing"]),
      ...inlineFontMetrics(style, font, mode),
      wraps: whiteSpaceWraps(style),
      canBreakWord: style["overflowWrap"] === "break-word" || style["overflowWrap"] === "anywhere",
      breakOpts: breakOptionsOf(style, language),
      whiteSpace: readWhiteSpace(style),
    };
  }

  function inlineFields(style: ComputedStyle, language: string | undefined, mode: InlineMetricMode) {
    if (activeSpace !== null || !Object.isFrozen(style)) return prepareInline(style, language, mode);
    const hit = inlinePlans.get(style);
    if (hit && hit.language === language && hit.mode === mode) return hit.fields;
    const fields = prepareInline(style, language, mode);
    inlinePlans.set(style, { language, mode, fields });
    return fields;
  }

  interface PreText {
    normalized?: string;
    probeUnits?: BreakUnit[];
    probeWords?: WrappedWord[];
    readonly kind: "preText";
    readonly nodeId: NodeId;
    readonly wrapperNodeIds?: readonly NodeId[];
    readonly text: string;
    readonly font: ShapingFont;
    readonly letterSpacing: number;
    readonly spaceAdvance: number;
    readonly lineHeight: number;
    readonly wraps: boolean;
    readonly canBreakWord: boolean;
    /** CSS Text break keywords for {@link breakUnits} (`word-break` /
     *  `line-break` / `overflow-wrap` / `hyphens`). */
    readonly breakOpts: BreakOptions;
    readonly whiteSpace: string;
    readonly ascent: number;
    readonly ascentEm: number | undefined;
    readonly leading: number;
    readonly descent?: number;
    readonly normalBounds?: LineBounds;
    readonly valign?: VerticalAlign;
    readonly xHeight?: number;
  }

  interface WrapperFontMetrics {
    readonly ascent: number;
    readonly descent: number;
    readonly underlineOffset: number | undefined;
    readonly underlineThickness: number | undefined;
    readonly strikeoutOffset: number | undefined;
    readonly strikeoutThickness: number | undefined;
  }
  const wrapperFontMetrics = new WeakMap<ShapingFont, WrapperFontMetrics>();
  const wrapperMetrics = (id: NodeId): WrapperFontMetrics => {
    const style = activeStyleOf(id);
    const font = fontForNode(style, layoutNodeOf(id));
    const cached = wrapperFontMetrics.get(font);
    if (cached) return cached;
    const metrics = shaper.fontMetrics?.(font);
    const { ascent, descent } = verticalFontMetrics(font, metrics);
    const scaled = (em: number | undefined) => em === undefined ? undefined : em * font.fontSize;
    const measured = {
      ascent, descent: descent ?? 0.2 * font.fontSize,
      underlineOffset: scaled(metrics?.underlineOffsetEm), underlineThickness: scaled(metrics?.underlineThicknessEm),
      strikeoutOffset: scaled(metrics?.strikeoutOffsetEm), strikeoutThickness: scaled(metrics?.strikeoutThicknessEm),
    };
    wrapperFontMetrics.set(font, measured);
    return measured;
  };

  function appendMarks(marks: TextDecorationMark[], origin: NodeId, style: ComputedStyle,
    x: number, baseline: number, extent: number): void {
    const size = Number(style.fontSize);
    const declaredThickness = resolveLengthPercentage(style["textDecorationThickness"], size);
    const offset = resolveLengthPercentage(style["textUnderlineOffset"], size);
    const underline = style["textUnderlinePosition"];
    const position = typeof underline === "string" ? underline.split(/\s+/) : ["auto"];
    const lineNames = String(style["textDecorationLine"]).split(/\s+/u);
    const colorValue = style["textDecorationColor"];
    const color = typeof colorValue === "object" && colorValue !== null && "a" in colorValue ? colorValue as Color : style.color;
    const { ascent, descent, underlineOffset, underlineThickness, strikeoutOffset, strikeoutThickness } = wrapperMetrics(origin);
    for (const line of ["underline", "overline", "line-through"] as const) {
      if (!lineNames.includes(line)) continue;
      const fontThickness = line === "line-through" ? strikeoutThickness : underlineThickness;
      const thickness = Math.max(0, declaredThickness ?? (fontThickness !== undefined && fontThickness > 0 ? fontThickness : size / 16));
      let y = line === "line-through" ? baseline - (strikeoutOffset ?? size * 0.25) : baseline - ascent - thickness / 2;
      if (line === "underline") {
        const under = position.includes("under");
        const opposite = activeSpace !== null && (activeSpace.blockFlip ? position.includes("right") : position.includes("left"));
        y = opposite ? baseline - ascent - (offset ?? thickness / 2) :
          baseline + (under ? descent : 0) +
            (offset ?? (under ? 0 : Math.max(1, underlineOffset ?? size * 0.07))) + thickness / 2;
      }
      marks.push({ x: px(x), y: px(y), width: px(extent), thickness: px(thickness),
        ...(origin < 0 ? {} : { origin }), color, line });
    }
  }

  const struts = new WeakMap<ShapingFont, ReturnType<typeof inlineFontMetrics>>();
  function lineStrut(style: ComputedStyle, id: NodeId, mode: InlineMetricMode) {
    const font = fontForNode(style, layoutNodeOf(id));
    if (mode !== "normal" || activeSpace !== null) return inlineFontMetrics(style, font, mode);
    let result = struts.get(font);
    if (!result) struts.set(font, result = inlineFontMetrics(style, font, mode));
    return result;
  }

  function storeWrappedLine(run: Omit<TextRun, "glyphs">, spans: WrappedLine[], anchor: number, inkHeight: number): TextRun {
    Object.defineProperty(run, "glyphs", deferredGlyphs);
    if (textRangeGeometry) Object.defineProperty(run, "ranges", deferredRanges);
    if (run.decorations) deepFreeze(run.decorations);
    const packed = (glyphPages ??= new GlyphPages()).pack(spans, anchor, textRangeGeometry ? inkHeight : undefined);
    const text = Object.freeze(run) as TextRun;
    deferredLines.set(text, packed ?? { lines: spans, boxX: anchor, collect: textRangeGeometry, height: inkHeight });
    return text;
  }

  let lineBoxes: BoxGeometry[] | undefined;
  const lineSlots = dom.nodes.size > 1024 ? 2048 : 64;
  function textBox(x: Px, y: Px, width: Px, height: Px, shifted = false): BoxGeometry {
    if (x !== 0 || width < 0 || height < 0) return plainBoxAt(x, y, width, height);
    const slot = (((width * 64) ^ (height * 128) ^ (y * 32)) & (lineSlots - 1)) + (shifted && y === 0 ? lineSlots : 0);
    const cache = lineBoxes ??= new Array<BoxGeometry>(lineSlots * 2);
    const hit = cache[slot];
    if (hit && hit.width === width && hit.height === height && hit.y === y) return hit;
    if (!shifted || y !== 0) return cache[slot] = plainBoxAt(x, y, width, height);
    const rect = makeRect(x, y, width, height);
    return cache[slot] = { x, y, width, height, borderBox: rect, paddingBox: rect, contentBox: rect, marginBox: rect };
  }

  interface FlatText {
    item: PreText;
    words: WrappedWord[];
    x: number;
    left: number;
    right: number;
    wrapper: NodeId | undefined;
    padding: Edges<Px> | undefined;
  }

  function plainIntrinsicAdvance(pre: readonly (PreText | { kind: "empty" | "break" | "atomic" })[],
    containerNodeId: NodeId, containingWidth: Px): number | undefined {
    let width = 0;
    let carried: number | undefined;
    for (const item of pre) {
      if (item.kind !== "preText" || item.whiteSpace !== "normal" || item.letterSpacing || item.spaceAdvance < 0 ||
          item.font.textOrientation !== undefined || item.font.direction === "rtl" ||
          item.breakOpts.hyphens === "auto" || !/^[\n\f\r\x20-\x7e]*$/.test(item.text)) return;
      if (!item.wrapperNodeIds && layoutNodeOf(item.nodeId)?.parent !== containerNodeId) return;
      if (item.wrapperNodeIds) for (const id of item.wrapperNodeIds) {
        const style = activeStyleOf(id);
        if (inlineBidiWrap(style) || !zeroMargins(style) || !zeroEdges(resolvePadding(style, containingWidth)) ||
            !zeroEdges(resolveBorder(style))) return;
      }
      const text = textForBidi(item.text, item.whiteSpace);
      const units = breakUnits(text, item.breakOpts);
      for (const unit of units) {
        if (unit.autoHyphen || unit.hardBreaksBefore || unit.shyAfter) return;
        if (width > 0 && (carried !== undefined || unit.spaceBefore)) width += carried ?? item.spaceAdvance;
        const run = shapeLineCached(shaper, unit.text, item.font, "ltr", runScriptTag(unit.text));
        if (run.advance < 0) return;
        width += run.advance;
        carried = undefined;
      }
      if (/[ \t]$/.test(text)) carried ??= item.spaceAdvance;
    }
    return width;
  }

  function flatMembers(owner: NodeId, children: readonly NodeId[], container: ComputedStyle, intrinsic: boolean): PreText[] | undefined {
    if (!children.length || children.length > 12 || activeSpace !== null ||
        hasFirstPseudo(ancestorPseudo ?? container) || readDirection(container) !== "ltr") return;
    const bidi = unicodeBidiKeyword(container);
    if (bidi === "plaintext" || containerBidiWrap(container, bidi)) return;
    if (intrinsic && !children.some(id => {
      const node = layoutNodeOf(id);
      return node?.kind === "text" && /^[\t\r\n ]|[\t\r\n ]$/.test(node.text ?? "");
    })) return;
    const members: PreText[] = [];
    for (const id of children) {
      let node = layoutNodeOf(id);
      if (!node || id < 0 || node.parent !== owner) return;
      if (node.kind === "element") {
        const style = activeStyleOf(id);
        if (style.display !== "inline" || isReplacedElement(node) || changesWritingMode(id) ||
            readFloat(style) !== "none" || readPosition(style) !== "static" ||
            (intrinsic ? resolvePadding(style, 0) !== ZERO_MARGIN : readVerticalAlign(style).kind !== "baseline")) return;
        const kids = contentChildren(node);
        if (kids.length !== 1) return;
        node = layoutNodeOf(kids[0]!);
        if (!node || node.id < 0 || node.parent !== id) return;
      }
      if (node.kind !== "text" || !intrinsic && (node.text?.length ?? 0) > 384) return;
      const style = activeStyleOf(node.id);
      const language = languageOf(node);
      const text = transformTextFor(node.text ?? "", style, language);
      const plan = inlineFields(style, language, "normal");
      members.push(node.id === id ? { kind: "preText", nodeId: id, text, ...plan }
        : { kind: "preText", nodeId: node.id, text, wrapperNodeIds: [id], ...plan });
    }
    return members;
  }

  function fitFlatLine(pre: readonly (PreText | { kind: "empty" | "break" | "atomic" })[], container: ComputedStyle, owner: NodeId,
    width: Px, usesStrut: boolean): ReturnType<typeof layoutInlineRun> | undefined {
    if (pre.length === 1 && pre[0]?.kind === "preText" && !pre[0].wrapperNodeIds?.length) return;
    const align = readTextAlign(container);
    if (align !== "start" && align !== "left" || readTextIndent(container, width) !== 0 ||
        readLineClamp(container) || decorationOrigins(owner).length) return;
    const spans: FlatText[] = [];
    const out: Fragment[] = [];
    let above = -Infinity, below = -Infinity, pen = 0;
    let pending: number | undefined;
    for (const member of pre) {
      if (member.kind !== "preText") return;
      const t = member;
      if (t.nodeId < 0 || !t.text || t.text.length > 384 || t.whiteSpace !== "normal" || t.canBreakWord ||
          t.letterSpacing || t.spaceAdvance < 0 || t.breakOpts.hyphens === "auto" ||
          t.font.direction === "rtl" || t.font.textOrientation !== undefined ||
          (t.wrapperNodeIds?.length ?? 0) > 1 || !/^[\t\n\r\f\x20-\x7e]+$/.test(t.text) ||
          (t.valign ?? readVerticalAlign(activeStyleOf(t.nodeId))).kind !== "baseline") return;
      const wrapper = t.wrapperNodeIds?.[0];
      let padding: Edges<Px> | undefined;
      const node = layoutNodeOf(t.nodeId);
      if (node?.parent !== (wrapper ?? owner)) return;
      if (wrapper !== undefined) {
        const element = layoutNodeOf(wrapper);
        const style = activeStyleOf(wrapper);
        if (wrapper < 0 || element?.parent !== owner || element.children.length !== 1 ||
            readPosition(style) !== "static" || inlineBidiWrap(style) || readDirection(style) === "rtl" ||
            !zeroMargins(style) || !zeroEdges(resolveBorder(style))) return;
        const insets = resolvePadding(style, width);
        if (!zeroEdges(insets)) padding = insets;
      }
      const text = /[\n\r\f]/.test(t.text) ? textForBidi(t.text, t.whiteSpace) : t.text;
      const units = breakUnits(text, t.breakOpts);
      t.normalized = text;
      t.probeUnits = units;
      const carried = pending;
      pending = !units.length && carried !== undefined ? carried : /[ \t]$/.test(text) ? t.spaceAdvance : undefined;
      if (!units.length) {
        if (wrapper !== undefined) return;
        out.push({ node: t.nodeId, box: collapsedSpaceBox, children: noLineChildren });
        continue;
      }
      const track = textRangeGeometry && node.text?.length === t.text.length;
      let cursor = 0;
      const words: WrappedWord[] = [];
      t.probeWords = words;
      let start = pen, left = Infinity, right = -Infinity;
      for (let j = 0; j < units.length; j++) {
        const unit = units[j]!;
        if (unit.shyAfter || unit.autoHyphen || unit.hardBreaksBefore) return;
        const run = shapeLineCached(shaper, unit.text, t.font, "ltr", runScriptTag(unit.text));
        const space = unit.spaceBefore || j === 0 && carried !== undefined;
        const gap = space && pen > 0 ? (j === 0 ? carried : undefined) ?? t.spaceAdvance : 0;
        let source: TextUnitSource | undefined;
        if (track) {
          const start = text.indexOf(unit.text, cursor);
          if (start < 0) return;
          const end = start + unit.text.length;
          source = space && start > cursor ? { start, end, space: { start: cursor, end: start } } : { start, end };
          cursor = end;
        }
        if (gap && source?.space) words.push({ x: pen, width: gap, run: undefined, source: source.space });
        const before = !j && padding ? padding.left : 0;
        const after = j === units.length - 1 && padding ? padding.right : 0;
        const origin = pen + gap + before;
        pen = pen + gap + run.advance + (before + after);
        if (!j) start = origin;
        if (run.advance < 0 || pen > width ||
            textRangeGeometry && run.glyphs.length !== unit.text.length) return;
        words.push({ x: origin, width: run.advance, run, source });
        let offset = 0;
        for (let k = 0; k < run.glyphs.length; k++) {
          const glyph = run.glyphs[k]!;
          if (textRangeGeometry && glyph.cluster !== k) return;
          const x = origin + (offset + glyph.xOffset);
          left = Math.min(left, x);
          right = Math.max(right, x + glyph.advance);
          offset += glyph.advance;
        }
      }
      const nominal = t.leading + t.ascent;
      const natural = t.normalBounds && wordLineBounds(t.font, t.normalBounds, words);
      above = Math.max(above, nominal, natural?.above ?? nominal);
      below = Math.max(below, t.lineHeight - nominal, natural?.below ?? -Infinity);
      spans.push({ item: t, words, x: start, left, right, wrapper, padding });
    }
    if (!spans.length) return;
    if (usesStrut) {
      const strut = lineStrut(container, owner, "normal");
      const baseline = strut.ascent + strut.leading;
      above = Math.max(above, baseline);
      below = Math.max(below, strut.lineHeight - baseline);
    }
    const height = above + below;
    for (const { item: t, words, x, left, right, wrapper, padding } of spans) {
      const shift = above - (t.leading + t.ascent);
      const top = t.leading + shift;
      const inkHeight = t.ascent + (t.descent ?? t.font.fontSize * 0.2);
      const extent = px(Math.max(0, right - x));
      let marks: TextDecorationMark[] | undefined;
      if (wrapper !== undefined && right > left) {
        const style = activeStyleOf(wrapper);
        if (typeof style["textDecorationLine"] === "string" && style["textDecorationLine"] !== "none") {
          const [lo, inset] = textDecorationInsets(style["textDecorationInset"], right - left, style.fontSize, effectiveZoom(style));
          const hi = right - left - inset;
          if (hi > lo) appendMarks(marks = [], wrapper, style, left + lo - x, above, hi - lo);
        }
      }
      const text = storeWrappedLine({
        fontSize: t.font.fontSize, ...(t.ascentEm === undefined ? {} : { ascentEm: t.ascentEm }),
        fontWeight: t.font.fontWeight ?? 400,
        ...(synthesizeBoldAllowed(t.font.css) ? {} : { synthesizeBold: false }),
        ...(synthesizeStyleAllowed(t.font.css) ? {} : { synthesizeStyle: false }),
        ...(marks?.length ? { decorations: marks } : {}),
      }, [{ index: 0, delta: 0, words, y: t.leading, shift, top }], x, inkHeight);
      if (wrapper === undefined) {
        out.push({ node: t.nodeId, box: textBox(px(x), px(0), extent, px(height)), children: noLineChildren, text });
      } else {
        const h = t.descent === undefined ? t.lineHeight : inkHeight;
        if (padding) {
          const base = buildBoxAtOrigin(ZERO_MARGIN, extent, px(h), padding, ZERO_MARGIN);
          const outer = offsetBox(base, x - base.contentBox.x, top - base.contentBox.y);
          const box = plainBoxAt(px(x), px(0), extent, px(height));
          const inlineBoxes = [{ line: 0, box: plainBoxAt(px(x), px(top), extent, px(h)) }];
          const child = offsetFragment({ node: t.nodeId, box, children: noLineChildren, text, inlineBoxes },
            -outer.marginBox.x, -outer.marginBox.y);
          out.push({ node: wrapper, box: outer, inlineBoxes: [{ line: 0, box: outer }], children: [register(child)] });
          continue;
        }
        const outer = textBox(px(x), px(top), extent, px(h));
        const inlineBoxes = [{ line: 0, box: outer }];
        const moved = x !== 0 || top !== 0;
        const box = textBox(px(0), px(0 - top), extent, px(height), moved);
        const inner = moved ? [{ line: 0, box: textBox(px(0), px(0), extent, px(h), true) }] : inlineBoxes;
        const leaf = { node: t.nodeId, box, children: noLineChildren, text, inlineBoxes: inner };
        out.push({ node: wrapper, box: outer, inlineBoxes, children: [register(leaf)] });
      }
    }
    return { fragments: out, height, firstBaseline: above, baseline: above };
  }

  function layoutInlineRun(
    runIds: readonly NodeId[],
    containingWidth: Px,
    containerStyle: ComputedStyle,
    narrowLine: ((localY: number) => { x0: number; x1: number }) | undefined,
    containerNodeId: NodeId,
    containingHeight?: number,
    inlineMode: "normal" | "min-content" | "max-content" | "no-wrap" | "ruby-annotation" = "normal",
    floatFlow?: InlineFloatFlow,
    flow?: InlineFlowSlice,
    prepared?: PreText[],
  ): { fragments: Fragment[]; height: number; firstBaseline?: number; baseline?: number; inlineSize?: number; lineCount?: number } {
    const pseudoSource = ancestorPseudo ?? containerStyle;
    const singleText = (node: DomNode) => {
      const fragment = (floatFlow && !floatFlow.hasObstacles && floatFlow.checkedLine !== node.id
        ? shortLine(node, containerStyle, containingWidth) : undefined)
        ?? layoutInline(node, containingWidth, containerStyle, narrowLine);
      return {
        fragments: [fragment], height: fragment.box.marginBox.height,
        ...(fragment.firstBaseline === undefined ? {} : { firstBaseline: fragment.firstBaseline }),
        ...(fragment.lastBaseline === undefined ? {} : { baseline: fragment.lastBaseline }),
      };
    };
    if (inlineMode === "normal" && runIds.length === 1 && flow === undefined && !floatFlow?.hasObstacles &&
        activeSpace === null && containerStyle["direction"] !== "rtl") {
      const only = layoutNodeOf(runIds[0]!);
      const text = only?.text;
      if (only?.kind === "text" && text && (simpleLtrText(text) ||
          readWhiteSpace(activeStyleOf(only.id)) === "normal" && /[\r\n\f]/.test(text) && simpleLtrText(textForBidi(text, "normal"))) &&
          /\S/.test(text) && !hasFirstPseudo(pseudoSource) && !decorationOrigins(containerNodeId).length &&
          containerBidiWrap(containerStyle, unicodeBidiKeyword(containerStyle)) === null) return singleText(only);
    }
    const usesStrut = !lineHeightQuirks || containerStyle["display"] === "list-item";
    const centralBaseline = usesCentralBaseline(containerStyle);
    const firstPseudo = hasFirstPseudo(pseudoSource);
    const metricMode = inlineMode === "ruby-annotation" ? "ruby" : firstPseudo ? "pseudo" : "normal";
    if (runIds.length === 0) {
      return { fragments: [], height: 0 };
    }

    // A member is either a TEXT run (shaped word by word) or an ATOMIC box
    // (inline-block / inline element laid out via layoutNode, an indivisible
    // unit that flows within the line).
    interface TextMember {
      readonly kind: "text";
      readonly sourceText: string | undefined;
      readonly nodeId: NodeId;
      /** Outer-to-inner `display: inline` elements whose text this run is. */
      readonly wrapperNodeIds?: readonly NodeId[];
      readonly units: readonly BidiBreakUnit[];
      readonly shaped?: readonly (ShapedRun | undefined)[];
      readonly font: ShapingFont;
      readonly letterSpacing: number;
      readonly spaceAdvance: number; // one inter-word space (incl. word-spacing).
      readonly leadingSpaceAdvance?: number;
      readonly wordWidths: readonly number[];
      readonly lineHeight: number; // px of one line box for this member's font.
      readonly wraps: boolean;
      readonly canBreakWord: boolean;
      readonly leadingBreaks: number;
      trailingBreaks: number;
      /** Em ascent in px for baseline alignment (`ascentEm` × fontSize). */
      readonly ascent: number;
      readonly ascentEm: number | undefined;
      readonly leading: number;
      /** Real face descent in px (positive down). Absent ⇒ legacy placement
       * (no half-leading) — test shapers without metrics stay byte-identical. */
      readonly descent?: number;
      readonly normalBounds?: LineBounds;
      readonly perCharWidths?: readonly number[];
      /** `vertical-align` of this text run. Baseline (the initial) does not shift it. */
      readonly valign: VerticalAlign;
      /** Full x-height in px when the shaper reported one. */
      readonly xHeight?: number;
    }
    interface AtomicMember {
      readonly kind: "atomic";
      readonly nodeId: NodeId;
      readonly wrapperNodeIds?: readonly NodeId[];
      readonly frag: Fragment; // laid out box (width is definite).
      readonly valign: VerticalAlign;
      readonly fontSize: number; // for middle/sub/super offsets.
      /** Margin-box-top → the box's BASELINE (§10.8.1): an inline-block /
       *  replaced box with no in-flow text uses its bottom margin edge; a
       *  box WITH text (or a plain `inline` element's strut) sits its
       *  baseline at content-top + ascent — which keeps ordinary inline
       *  content on the parent baseline unchanged. */
      readonly baselineOff: number;
      /** Full x-height in px when the shaper reported one. */
      readonly xHeight?: number;
    }
    interface EmptyMember {
      readonly kind: "empty";
      readonly nodeId: NodeId; // whitespace-only text: contributes a zero box.
    }
    interface BreakMember {
      readonly kind: "break";
      readonly nodeId: NodeId;
      readonly wrapperNodeIds?: readonly NodeId[];
      readonly baseLevel?: number;
    }
    interface BoundaryMember {
      readonly kind: "boundary";
      readonly isolate: "open" | "close";
      readonly level: number;
      readonly baseLevel: number;
    }
    interface FloatMember {
      readonly kind: "float";
      readonly nodeId: NodeId;
    }
    type Member = TextMember | AtomicMember | EmptyMember | BoundaryMember | BreakMember | FloatMember;

    // ---- prepare members ---------------------------------------------------
    // Text members defer word emission: bidi ordering is resolved ONCE over the
    // whole run (the paragraph), because runs span sibling text nodes and flow
    // AROUND atomic inline boxes (each atomic feeds a U+FFFC object character).
    type PreMember = PreText | AtomicMember | EmptyMember | BreakMember;
    const pre: PreMember[] = prepared ?? [];
    const floats: { before: number; member: FloatMember }[] = [];
    const noteFloat = (id: NodeId): void => {
      floats.push({ before: pre.length, member: { kind: "float", nodeId: id } });
    };
    // Collapsible whitespace ahead of the first box is not content, so
    // `::first-letter` still reaches the next inline. A preserved newline is
    // an empty first line and does block it.
    const inlineChainAlign = (wrappers: readonly NodeId[]): VerticalAlign => {
      for (let i = wrappers.length - 1; i >= 0; i -= 1) {
        const align = readVerticalAlign(activeStyleOf(wrappers[i]!));
        if (align.kind !== "baseline") return align;
      }
      return { kind: "baseline" };
    };
    const flattenInline = (
      elementId: NodeId,
    ): { textId: NodeId; text: string; wrappers: NodeId[] } | undefined => {
      const el = layoutNodeOf(elementId);
      if (el === undefined || el.kind !== "element") return undefined;
      const st = activeStyleOf(elementId);
      if (st["display"] !== "inline" || isReplacedElement(el) || changesWritingMode(elementId)) return undefined;
      const kids = contentChildren(el);
      if (kids.length !== 1) return undefined;
      const child = layoutNodeOf(kids[0]!);
      if (child === undefined) return undefined;
      if (child.kind === "text") {
        return { textId: child.id, text: child.text ?? "", wrappers: [elementId] };
      }
      if (child.kind !== "element") return undefined;
      const inner = flattenInline(child.id);
      if (inner === undefined) return undefined;
      return { textId: inner.textId, text: inner.text, wrappers: [elementId, ...inner.wrappers] };
    };
    const pushInlineText = (textId: NodeId, text: string, wrappers: readonly NodeId[]): void => {
      const textStyle = activeStyleOf(textId);
      const language = languageOf(layoutNodeOf(textId));
      const align = inlineChainAlign(wrappers);
      pre.push({
        kind: "preText",
        nodeId: textId,
        wrapperNodeIds: wrappers,
        text: transformTextFor(text, textStyle, language),
        ...inlineFields(textStyle, language, metricMode),
        ...(align.kind === "baseline" ? {} : { valign: align }),
      });
    };
    const isEmptyInlineBox = (node: DomNode, style: ComputedStyle): boolean =>
      (node.tag === "a" || node.tag === "span") && style["display"] === "inline" &&
      style["beforeContent"] === undefined && style["afterContent"] === undefined &&
      contentChildren(node).length === 0 &&
      [resolveMargin(style), resolvePadding(style, containingWidth), resolveBorder(style)]
        .every(edge => edge.top === 0 && edge.right === 0 && edge.bottom === 0 && edge.left === 0);
    type InlineContent = { node: DomNode; wrappers: readonly NodeId[] };
    const inlineContents = (elementId: NodeId, wrappers: readonly NodeId[], result: InlineContent[]): boolean => {
      const el = layoutNodeOf(elementId);
      if (el === undefined || el.kind !== "element") return false;
      const st = activeStyleOf(elementId);
      if (st["display"] !== "inline" || isReplacedElement(el) || changesWritingMode(elementId)) return false;
      const chain = [...wrappers, elementId];
      for (const kidId of contentChildren(el)) {
        const child = layoutNodeOf(kidId);
        if (child === undefined || child.kind === "comment" || child.kind === "doctype") continue;
        if (child.kind === "text") {
          result.push({ node: child, wrappers: chain });
          continue;
        }
        if (child.kind !== "element") return false;
        const childStyle = activeStyleOf(child.id);
        if (childStyle["display"] === "none") continue;
        if (floatFlow !== undefined && readFloat(childStyle) !== "none") {
          result.push({ node: child, wrappers: chain });
          continue;
        }
        if (!isInlineLevelChild(child, childStyle)) return false;
        if (childStyle["display"] === "inline" && !isReplacedElement(child) && !changesWritingMode(child.id) &&
            child.tag !== "br" && child.tag !== "wbr") {
          const first = result.length;
          if (!inlineContents(child.id, chain, result)) return false;
          if (result.length === first) result.push({ node: child, wrappers: chain });
        } else {
          result.push({ node: child, wrappers: chain });
        }
      }
      return true;
    };
    const appendInlineContents = (contents: readonly InlineContent[]): void => {
      for (const { node: child, wrappers } of contents) {
        if (child.kind === "text") {
          pushInlineText(child.id, child.text ?? "", wrappers);
          continue;
        }
        if (child.tag === "br") {
          pre.push({ kind: "break", nodeId: child.id, wrapperNodeIds: wrappers });
          continue;
        }
        if (child.tag === "wbr") {
          pre.push({ kind: "empty", nodeId: child.id });
          continue;
        }
        const childStyle = activeStyleOf(child.id);
        if (floatFlow !== undefined && readFloat(childStyle) !== "none") {
          noteFloat(child.id);
          continue;
        }
        if (isEmptyInlineBox(child, childStyle)) {
          pre.push({ kind: "empty", nodeId: child.id });
          continue;
        }
        const frag = isInlineContainer(childStyle["display"]) && !isReplacedElement(child) && !changesWritingMode(child.id)
          ? layoutShrinkToFit(child, childStyle, containingWidth, containingHeight)
          : layoutNode(child.id, containingWidth, containingHeight);
        if (frag === null) continue;
        pre.push({
          kind: "atomic",
          nodeId: child.id,
          wrapperNodeIds: wrappers,
          frag,
          valign: readVerticalAlign(childStyle),
          fontSize: Number(childStyle.fontSize),
          baselineOff: childStyle["display"] === "ruby"
            ? rubyBaselineOff(frag)
            : atomicBaselineOff(frag, childStyle, false, centralBaseline),
          ...xHeightSpread(reportedXHeight(childStyle, child)),
        });
      }
    };
    const expandInline = (elementId: NodeId): boolean => {
      const contents: InlineContent[] = [];
      if (!inlineContents(elementId, [], contents) || contents.length === 0) return false;
      appendInlineContents(contents);
      return true;
    };
    const letterStillOpen = (): boolean => {
      for (const item of pre) {
        if (item.kind !== "preText") return false;
        if (whiteSpaceKeepsNewlines(item.whiteSpace)) return false;
        if (item.text.trim().length > 0) return false;
      }
      return true;
    };
    const wrapsInMode = inlineMode === "normal" || inlineMode === "min-content";
    let runWraps = wrapsInMode && whiteSpaceWraps(containerStyle);
    let runWrapsSeen = false;
    if (prepared) {
      for (const member of prepared) {
        if (member.wrapperNodeIds) continue;
        runWraps = (runWrapsSeen ? runWraps : wrapsInMode) && member.wraps;
        runWrapsSeen = true;
      }
    } else for (const memberId of runIds) {
      const node = layoutNodeOf(memberId);
      if (node === undefined || node.kind === "comment" || node.kind === "doctype") {
        continue;
      }
      if (floatFlow !== undefined && node.kind === "element" && readFloat(activeStyleOf(memberId)) !== "none") {
        noteFloat(memberId);
        continue;
      }
      const forwardedOwners = flow?.owners.get(memberId);
      if (forwardedOwners !== undefined) {
        if (flow?.emptyRuns.has(memberId) === true) {
          const box = buildBoxAtOrigin(ZERO_MARGIN, px(0), px(0));
          pre.push({ kind: "atomic", nodeId: memberId, wrapperNodeIds: forwardedOwners,
            frag: { node: memberId, box, children: [] }, valign: inlineChainAlign(forwardedOwners),
            baselineOff: 0, fontSize: activeStyleOf(memberId).fontSize });
        } else appendInlineContents([{ node, wrappers: forwardedOwners }]);
        continue;
      }
      if (node.kind === "text") {
        const content = node.text ?? "";
        const style = activeStyleOf(node.id);
        const language = languageOf(node);
        const fields = inlineFields(style, language, metricMode);
        const wraps = fields.wraps;
        if (!runWrapsSeen) {
          runWraps = wrapsInMode && wraps;
          runWrapsSeen = true;
        } else {
          runWraps = runWraps && wraps; // any nowrap member tightens the run.
        }
        pre.push({ kind: "preText", nodeId: memberId, text: transformTextFor(content, style, language), ...fields });
      } else {
        // inline / inline-block element: an atomic box. The box SHRINK-WRAPS:
        // an auto width would otherwise fill the containing width (block
        // behaviour) and blow the line. A box whose content is a single text
        // node (the common `<span>text</span>` case) is measured directly and
        // laid out once against that width — a two-pass probe would orphan the
        // first pass's registered fragments. Everything else (declared width,
        // images, nested boxes) lays out once as-is; a declared width is already
        // respected by resolveWidth, and block-content atoms keep the fill width.
        const node = layoutNodeOf(memberId);
        const memberKids = node !== undefined ? contentChildren(node) : [];
        const memberStyle = activeStyleOf(memberId);
        if (node?.kind === "element" && changesWritingMode(memberId)) {
          const frag = layoutNode(memberId, containingWidth, containingHeight);
          if (frag !== null) {
            pre.push({
              kind: "atomic", nodeId: memberId, frag,
              valign: readVerticalAlign(memberStyle),
              fontSize: Number(memberStyle.fontSize),
              baselineOff: atomicBaselineOff(frag, memberStyle, false, centralBaseline),
              ...xHeightSpread(reportedXHeight(memberStyle, node)),
            });
          }
          continue;
        }
        if (node?.kind === "element" && isEmptyInlineBox(node, memberStyle)) {
          pre.push({ kind: "empty", nodeId: memberId });
          continue;
        }
        const textChild =
          node !== undefined && node.kind === "element" && memberKids.length === 1
            ? layoutNodeOf(memberKids[0]!)
            : undefined;
        const flat = flattenInline(memberId);
        if (flat === undefined && expandInline(memberId)) continue;
        if (flat !== undefined) {
          pushInlineText(flat.textId, flat.text, flat.wrappers);
          continue;
        }
        if (node?.kind === "element" && node.tag === "br") {
          pre.push({ kind: "break", nodeId: memberId });
          continue;
        }
        if (node?.kind === "element" && node.tag === "wbr") {
          pre.push({ kind: "empty", nodeId: memberId });
          continue;
        }
        if (textChild?.kind === "text" && node !== undefined && !isReplacedElement(node)) {
          const st = activeStyleOf(memberId);
          const fontSize = st.fontSize;
          const language = languageOf(textChild);
          const font: ShapingFont = {
            fontSize,
            fontWeight: readFontWeight(st),
            css: fontSelection(st),
            ...shapingLanguage(language),
            ...shapingDirectionProperties(st),
          };
          const whiteSpace = readWhiteSpace(st);
          const units = logicalTokens(
            textForBidi(textChild.text ?? "", whiteSpace),
            font.direction,
            whiteSpace,
            null,
            breakOptionsOf(st, language),
          ).units;
          const letterSpacing = readSpacing(st["letterSpacing"]);
          const from = ancestorPseudo ?? containerStyle;
          const carry =
            letterStillOpen() &&
            st["display"] === "inline" &&
            node !== undefined &&
            !isReplacedElement(node) &&
            hasFirstPseudo(from);
          let w = 0;
          let firstUnit = true;
          let letterPending = carry;
          const letterPx = carry ? readFirstLetterSize(from) : undefined;
          const linePx = carry ? readFirstLineSize(from) : undefined;
          const letterTrack = carry ? readSpacingField(from, "firstLetterLetterSpacing") : undefined;
          const lineTrack = carry ? readSpacingField(from, "firstLineLetterSpacing") : undefined;
          for (const u of units) {
            if (!firstUnit && u.spaceBefore) {
              const spaceFont = linePx !== undefined ? { ...font, fontSize: px(linePx) } : font;
              w += wordAdvance(shaper, " ", spaceFont, 0);
            }
            let word = u.text;
            if (letterPending) {
              const end = firstLetterUnits(word);
              const head = word.slice(0, end);
              word = word.slice(end);
              if (head.length > 0) {
                const headSize = letterPx ?? linePx;
                const headFont = headSize !== undefined ? { ...font, fontSize: px(headSize) } : font;
                const headMargin = carry ? readBoxEdges(from, "firstLetterMargin") : undefined;
                const headPad = carry ? readBoxEdges(from, "firstLetterPadding") : undefined;
                const headBorder = carry ? readLetterBorder(from) : undefined;
                w += (headMargin?.left ?? 0) + (headMargin?.right ?? 0);
                w += (headPad?.left ?? 0) + (headPad?.right ?? 0);
                w += drawnBorderWidth(headBorder?.left) + drawnBorderWidth(headBorder?.right);
                w += wordAdvance(shaper, head, headFont, letterTrack ?? lineTrack ?? letterSpacing);
              }
              letterPending = false;
            }
            if (word.length > 0) {
              const use = linePx !== undefined ? { ...font, fontSize: px(linePx) } : font;
              w += wordAdvance(shaper, word, use, lineTrack ?? letterSpacing);
            }
            firstUnit = false;
          }
          // `w` is the TEXT advance; the atomic's border box must also carry
          // its own padding+border, or resolveWidth subtracts them from the
          // content width and the single line wraps inside the shrink-wrap.
          const atomPad = resolvePadding(st, px(w));
          const atomBorder = resolveBorder(st);
          w += atomPad.left + atomPad.right + atomBorder.left + atomBorder.right;
          // `margin: auto` on a shrink-to-fit box computes to 0 (CSS 2.1
          // §10.3.3); only DECLARED horizontal margins join the fit width.
          const atomMargin = resolveMargin(st);
          if (st["marginLeft"] !== "auto") w += atomMargin.left;
          if (st["marginRight"] !== "auto") w += atomMargin.right;
          const owned = carry && ancestorPseudo === undefined;
          if (owned) ancestorPseudo = from;
          let frag: Fragment | null;
          try {
            frag = isInlineContainer(st["display"]) && node !== undefined && !isReplacedElement(node)
              ? layoutShrinkToFit(node, st, containingWidth, containingHeight)
              : layoutNode(memberId, px(Math.max(1, w)), containingHeight);
          } finally {
            if (owned) ancestorPseudo = undefined;
          }
          if (frag === null) {
            continue;
          }
          const atomFont = fontForNode(st, node);
          const atomMetrics = inlineFontMetrics(st, atomFont, metricMode);
          const atomBaseline = atomMetrics.ascent + atomMetrics.leading;
          pre.push({
            kind: "atomic", nodeId: memberId, frag,
            valign: readVerticalAlign(st),
            fontSize: Number(st.fontSize),
            baselineOff: st["display"] === "ruby" ? rubyBaselineOff(frag) : atomicBaselineOff(frag, st, true, centralBaseline, atomBaseline),
            ...xHeightSpread(atomMetrics.xHeight),
          });
        } else {
          const stForCarry = activeStyleOf(memberId);
          const from = ancestorPseudo ?? containerStyle;
          const carry =
            letterStillOpen() &&
            stForCarry["display"] === "inline" &&
            node !== undefined &&
            !isReplacedElement(node) &&
            hasFirstPseudo(from);
          const owned = carry && ancestorPseudo === undefined;
          if (owned) ancestorPseudo = from;
          let frag: Fragment | null;
          try {
            const generatedInline = memberId < 0 && stForCarry["display"] === "inline";
            frag = (generatedInline || isInlineContainer(stForCarry["display"])) && node !== undefined && !isReplacedElement(node)
              ? layoutShrinkToFit(node, stForCarry, containingWidth, containingHeight)
              : layoutNode(memberId, containingWidth, containingHeight);
          } finally {
            if (owned) ancestorPseudo = undefined;
          }
          if (frag === null) {
            continue;
          }
          const st = activeStyleOf(memberId);
          const specAtomic =
            isInlineContainer(st["display"]) ||
            (node !== undefined && node !== null && isReplacedElement(node));
          const atomFont2 = fontForNode(st, node);
          const atomMetrics = inlineFontMetrics(st, atomFont2, metricMode);
          const atomBaseline2 = atomMetrics.ascent + atomMetrics.leading;
          pre.push({
            kind: "atomic", nodeId: memberId, frag,
            valign: readVerticalAlign(st),
            fontSize: Number(st.fontSize),
            baselineOff: st["display"] === "ruby"
              ? rubyBaselineOff(frag)
              : atomicBaselineOff(frag, st, !specAtomic || (node?.tag === "select" && frag.text !== undefined), centralBaseline, atomBaseline2),
            ...xHeightSpread(atomMetrics.xHeight),
          });
        }
      }
    }
    if (pre.length === 0 && floats.length === 0) {
      return { fragments: [], height: 0 };
    }

    // ---- paragraph-level bidi resolution ------------------------------------
    // The run's text members + atomic boxes are ONE paragraph: the combined
    // stream resolves direction once (text pieces carry their owner's index;
    // atomics contribute a U+FFFC object character; the container's own
    // `unicode-bidi` injects explicit-format codes at the edges — UAX #9 X
    // rules / CSS `bidi-override`/`isolate-override`). Paragraph direction is
    // the container's computed `direction`.
    const ubidi = unicodeBidiKeyword(containerStyle);
    const baseOverride: "ltr" | "rtl" | undefined =
      ubidi === "plaintext"
        ? undefined
        : readDirection(containerStyle);
    const wrap = containerBidiWrap(containerStyle, ubidi);
    if (inlineMode === "normal" && options?.deferGlyphs && pre.length <= 12 && !flow && !firstPseudo && !prepared &&
        activeSpace === null && !centralBaseline && !floats.length && !floatFlow?.hasObstacles &&
        wrap === null && baseOverride === "ltr" && (!narrowLine || floatFlow)) {
      const flat = fitFlatLine(pre, containerStyle, containerNodeId, containingWidth, usesStrut);
      if (flat) return flat;
    }
    if (inlineMode === "max-content" && activeSpace === null && !firstPseudo && !flow && !floats.length &&
        wrap === null && baseOverride !== "rtl" && ubidi !== "plaintext" && readTextIndent(containerStyle, 0) === 0) {
      const width = plainIntrinsicAdvance(pre, containerNodeId, containingWidth);
      if (width !== undefined) return { fragments: [], height: 0, inlineSize: width };
    }
    const pieces: BidiPiece[] = [];
    const ownerOf: (number | undefined)[] = [];
    const activeScopes: { id: NodeId; open: string; close: string }[] = [];
    const inlineScopes = (id: NodeId, wrappers?: readonly NodeId[]): typeof activeScopes => {
      if (wrappers !== undefined) {
        return wrappers.flatMap((id) => {
          const scope = inlineBidiWrap(activeStyleOf(id));
          return scope === null ? [] : [{ id, ...scope }];
        });
      }
      const scopes: typeof activeScopes = [];
      let parent = layoutNodeOf(id)?.parent;
      while (parent !== undefined && parent !== null && parent !== containerNodeId) {
        const node = layoutNodeOf(parent);
        const style = activeStyleOf(parent);
        if (style["display"] !== "inline") break;
        const scope = inlineBidiWrap(style);
        if (scope !== null) scopes.push({ id: parent, ...scope });
        parent = node?.parent;
      }
      return scopes.reverse();
    };
    const addPiece = (text: string, owner?: number): void => {
      if (text === "") return;
      ownerOf.push(owner);
      pieces.push({ text });
    };
    const setScopes = (scopes: typeof activeScopes): void => {
      let shared = 0;
      while (activeScopes[shared] !== undefined && activeScopes[shared]!.id === scopes[shared]?.id) shared += 1;
      while (activeScopes.length > shared) addPiece(activeScopes.pop()!.close);
      for (let i = shared; i < scopes.length; i += 1) {
        const scope = scopes[i]!;
        addPiece(scope.open);
        activeScopes.push(scope);
      }
    };
    if (wrap !== null) addPiece(wrap.open);
    for (const [owner, member] of pre.entries()) {
      const tag = layoutNodeOf(member.nodeId)?.tag;
      if (member.kind === "empty" && tag !== "wbr") continue;
      const wrappers = member.kind === "empty" ? undefined : member.wrapperNodeIds;
      const scopes = member.nodeId === containerNodeId ? [] : inlineScopes(member.nodeId, wrappers);
      setScopes(scopes);
      const text = member.kind === "preText"
        ? (member.normalized ??= textForBidi(member.text, member.whiteSpace))
        : member.kind === "break" ? "\n" : tag === "wbr" ? "\u200b" : "\ufffc";
      if (!bidiParagraphSeparators.test(text)) {
        addPiece(text, owner);
        continue;
      }
      for (const segment of splitBidiParagraphs(text)) {
        if (segment.break) {
          setScopes([]);
          if (wrap !== null) addPiece(wrap.close);
          addPiece(segment.text, owner);
          if (wrap !== null) addPiece(wrap.open);
          setScopes(scopes);
        } else {
          addPiece(segment.text, owner);
        }
      }
    }
    setScopes([]);
    if (wrap !== null) addPiece(wrap.close);
    const parts = logicalOrderParts(pieces, baseOverride, ubidi === "plaintext" ? readDirection(containerStyle) : undefined);
    const textBreaks = parts.length > 1 && parts.some(({ text }) => hasContextualBreaks(text))
      ? textBreakContexts(parts, (part) => {
          const member = pre[ownerOf[part.owner] ?? -1];
          return member?.kind === "preText" ? member.breakOpts : undefined;
        })
      : undefined;
    const hasRubyOverhang = pre.some((member) => member.kind === "atomic" && member.frag.rubyOverhang !== undefined);
    const needsBidiPlacement = hasRubyOverhang || parts.some(({ level }) => level !== 0) ||
      pre.some((member) => member.kind === "preText" && member.whiteSpace === "pre-wrap");
    const atomLevels = new Map<AtomicMember, Omit<BidiLineItem, "width"> & { gap: number; gapLevel: number }>();
    const members: Member[] = [];
    let pendingBreaks = 0;
    let pendingCarrier: PreText | null = null;
    let lastText: TextMember | undefined;
    let pendingSpaceLevel: number | undefined;
    let previousSpaceAdvance = 0;
    const emitTextChunk = (
      t: PreText,
      units: readonly BidiBreakUnit[],
      leadingBreaks: number,
      leadingSpaceAdvance?: number,
      probe?: readonly WrappedWord[],
    ): void => {
      // `units` are maximal unbreakable spans — `break-all`/`anywhere` already
      // produced one unit per character inside `breakUnits`.
      const widths = new Array<number>(units.length);
      const shaped = t.letterSpacing === 0 && t.font.textOrientation === undefined && units.length
        ? new Array<ShapedRun | undefined>(units.length) : undefined;
      let placedWord = 0;
      for (let ui = 0; ui < units.length; ui++) {
        const u = units[ui]!;
        if (u.whitespace) widths[ui] = t.spaceAdvance;
        else if (shaped && u.level % 2 === 0) {
          if (probe && !probe[placedWord]?.run) placedWord++;
          const run = probe?.[placedWord++]?.run ?? shapeLineCached(shaper, u.text, t.font, "ltr", runScriptTag(u.text));
          shaped[ui] = run;
          widths[ui] = run.advance;
        } else widths[ui] = wordAdvance(shaper, u.text, t.font, t.letterSpacing, u.level);
      }
      lastText = {
        kind: "text",
        sourceText: textRangeGeometry && t.nodeId >= 0 && layoutNodeOf(t.nodeId)?.text?.length === t.text.length
          ? t.normalized : undefined,
        nodeId: t.nodeId,
        ...(t.wrapperNodeIds !== undefined ? { wrapperNodeIds: t.wrapperNodeIds } : {}),
        units,
        ...(shaped ? { shaped } : {}),
        font: t.font,
        letterSpacing: t.letterSpacing,
        spaceAdvance: t.spaceAdvance,
        ...(leadingSpaceAdvance === undefined ? {} : { leadingSpaceAdvance }),
        wordWidths: widths,
        lineHeight: t.lineHeight,
        wraps: t.wraps,
        canBreakWord: t.canBreakWord,
        leadingBreaks, trailingBreaks: 0,
        ascent: t.ascent,
        ascentEm: t.ascentEm,
        leading: t.leading,
        ...(t.descent === undefined ? {} : { descent: t.descent }),
        ...(t.normalBounds === undefined ? {} : { normalBounds: t.normalBounds }),
        valign: t.valign ?? readVerticalAlign(activeStyleOf(t.nodeId)),
        ...xHeightSpread(t.xHeight),
      };
      members.push(lastText);
    };
    let floatIndex = 0;
    const appendFloatsBefore = (owner: number): void => {
      while (floatIndex < floats.length && floats[floatIndex]!.before <= owner) {
        if (pendingBreaks > 0 && pendingCarrier !== null) {
          emitTextChunk(pendingCarrier, [], pendingBreaks);
          pendingBreaks = 0;
        }
        members.push(floats[floatIndex]!.member);
        floatIndex += 1;
      }
    };
    for (const part of parts) {
      const owner = ownerOf[part.owner];
      if (owner !== undefined) appendFloatsBefore(owner);
      const p = owner === undefined ? undefined : pre[owner];
      if (part.hardBreak) {
        if (p?.kind === "break") {
          if (pendingBreaks > 0 && pendingCarrier !== null) {
            emitTextChunk(pendingCarrier, [], pendingBreaks);
            pendingBreaks = 0;
          }
          members.push({ ...p, baseLevel: part.baseLevel });
          pendingSpaceLevel = undefined;
          continue;
        }
        pendingBreaks += 1;
        pendingSpaceLevel = undefined;
        if (p?.kind === "preText") pendingCarrier = p;
        continue;
      }
      if (part.isolate !== undefined) {
        members.push({ kind: "boundary", isolate: part.isolate, level: part.level, baseLevel: part.baseLevel });
        continue;
      }
      if (p === undefined || p.kind === "empty" || p.kind === "break") continue;
      if (p.kind === "atomic") {
        if (pendingBreaks > 0) {
          const carrier = pendingCarrier ?? pre.find((q): q is PreText => q.kind === "preText");
          if (carrier !== undefined) {
            emitTextChunk(carrier, [], pendingBreaks);
            pendingBreaks = 0;
          }
        }
        atomLevels.set(p, {
          level: part.level,
          baseLevel: part.baseLevel,
          gap: pendingSpaceLevel === undefined ? 0 : previousSpaceAdvance,
          gapLevel: pendingSpaceLevel ?? part.baseLevel,
        });
        members.push(p);
        pendingSpaceLevel = undefined;
        continue;
      }

      const context = textBreaks?.get(part);
      const probe = !context && !part.level && !part.baseLevel && p.normalized === part.text ? p.probeUnits : undefined;
      const tokens = breakBidiPart(
        part.text, part.level, part.baseLevel, p.whiteSpace, p.breakOpts, pendingSpaceLevel, context, probe,
      );
      const carried = pendingSpaceLevel === undefined ? undefined : previousSpaceAdvance;
      pendingSpaceLevel = tokens.trailingSpaceLevel;
      if (tokens.units.length || carried === undefined) previousSpaceAdvance = p.spaceAdvance;
      if (tokens.units.length > 0) {
        emitTextChunk(p, tokens.units, pendingBreaks, carried, probe && p.probeWords);
        pendingBreaks = 0;
      }
    }
    // Trailing hard breaks produce extra empty lines on the last text chunk.
    if (pendingBreaks > 0) {
      if (pendingCarrier !== null) emitTextChunk(pendingCarrier, [], pendingBreaks);
      else if (lastText) lastText.trailingBreaks += pendingBreaks;
      pendingBreaks = 0;
    }
    appendFloatsBefore(Number.POSITIVE_INFINITY);
    // Text pre-members that produced no words (whitespace-only) contribute
    // their zero boxes, in document order.
    const emittedOwners = new Set<NodeId>();
    for (const m of members) {
      if (m.kind === "text" || m.kind === "break") emittedOwners.add(m.nodeId);
    }
    for (const p of pre) {
      if (p.kind !== "atomic" && !emittedOwners.has(p.nodeId)) {
        members.push({ kind: "empty", nodeId: p.nodeId });
      }
    }
    if (members.length === 0) {
      return { fragments: [], height: 0 };
    }
    type InlineItem = TextMember | AtomicMember;
    interface InlineDecoration {
      readonly first: InlineItem;
      last: InlineItem;
      readonly margin: Edges<Px>;
      readonly padding: Edges<Px>;
      readonly border: Edges<Px>;
      readonly reversed: boolean;
    }
    const inlineDecorations = new Map<NodeId, InlineDecoration>();
    const checkedInlineDecorations = new Set<NodeId>();
    for (const member of members) {
      if (member.kind !== "atomic" && (member.kind !== "text" || member.units.length === 0)) continue;
      for (const id of member.wrapperNodeIds ?? []) {
        const decoration = inlineDecorations.get(id);
        if (decoration !== undefined) {
          decoration.last = member;
          continue;
        }
        if (checkedInlineDecorations.has(id)) continue;
        checkedInlineDecorations.add(id);
        const style = activeStyleOf(id);
        const reversed = readDirection(style) === "rtl";
        const resolvedMargin = resolveMargin(style);
        const splits = flow?.splits.get(id);
        const trim = (edges: Edges<Px>): Edges<Px> => {
          if (splits === undefined || flow === undefined) return edges;
          const openStart = splits.first < flow.start;
          const openEnd = splits.last > flow.end;
          return { ...edges, left: (reversed ? openEnd : openStart) ? px(0) : edges.left,
            right: (reversed ? openStart : openEnd) ? px(0) : edges.right };
        };
        const margin = trim({ ...ZERO_MARGIN,
          left: px(marginOnEdge(style, resolvedMargin, "left", containingWidth)),
          right: px(marginOnEdge(style, resolvedMargin, "right", containingWidth)),
        });
        const padding = trim(resolvePadding(style, containingWidth));
        const border = trim(resolveBorder(style));
        if ([margin, padding, border].every(edges => edges.left === 0 && edges.right === 0 && edges.top === 0 && edges.bottom === 0)) continue;
        inlineDecorations.set(id, { first: member, last: member, margin, padding, border, reversed });
      }
    }
    const inlineAdvance = new Map<InlineItem, { before: number; after: number }>();
    for (const { first, last, margin, padding, border, reversed } of inlineDecorations.values()) {
      const left = margin.left + padding.left + border.left;
      const right = margin.right + padding.right + border.right;
      const start = inlineAdvance.get(first) ?? { before: 0, after: 0 };
      start.before += reversed ? right : left;
      inlineAdvance.set(first, start);
      const end = inlineAdvance.get(last) ?? { before: 0, after: 0 };
      end.after += reversed ? left : right;
      inlineAdvance.set(last, end);
    }
    const joinedUnitWidths = new Map<BidiBreakUnit, number>();
    if ((textBreaks?.size ?? 0) > 0) {
      let followingWidth = 0;
      for (let i = members.length - 1; i >= 0; i -= 1) {
        const member = members[i]!;
        if (member.kind !== "text") {
          if (member.kind === "atomic" || member.kind === "break") followingWidth = 0;
          continue;
        }
        for (let j = member.units.length - 1; j >= 0; j -= 1) {
          const unit = member.units[j]!;
          if (unit.continuesTextUnit) {
            const edges = inlineAdvance.get(member);
            followingWidth += member.wordWidths[j]! + (j === 0 ? edges?.before ?? 0 : 0) +
              (j === member.units.length - 1 ? edges?.after ?? 0 : 0);
          } else if (followingWidth !== 0) {
            joinedUnitWidths.set(unit, followingWidth);
            followingWidth = 0;
          }
        }
      }
    }

    // ---- single-member fast paths (zero-regression) --------------------------
    // A run of ONE text member lays out exactly as `layoutInline` does: all lines
    // share one fragment whose height = lines × line-height (the historical
    // behaviour). A run of ONLY empty members yields their zero boxes.
    const textMembers = members.filter((m): m is TextMember => m.kind === "text");
    const containerDecorations = decorationOrigins(containerNodeId);
    // `::first-letter` / `::first-line` stay on this packer: `layoutInline` has
    // one font-size for the whole run, so it cannot size the first code point
    // or the first line on their own. Every other single-text run keeps the
    // historical path.
    if (
      inlineMode === "normal" &&
      floatFlow?.hasObstacles !== true &&
      textMembers.length === 1 &&
      members.every((m) => m.kind === "text" || m.kind === "boundary") &&
      (textMembers[0]!.wrapperNodeIds?.length ?? 0) === 0 &&
      containerDecorations.length === 0 &&
      !firstPseudo
    ) {
      const node = layoutNodeOf(textMembers[0]!.nodeId);
      if (node?.kind === "text") return singleText(node);
    }
    if (members.every((m) => m.kind === "empty")) {
      const box = buildBoxAtOrigin(ZERO_MARGIN, px(0), px(0));
      return { fragments: members.map(({ nodeId }) => ({ node: nodeId, box, children: [] })), height: 0 };
    }

    // ---- greedy line boxing ------------------------------------------------
    // Each placed item knows its line index and in-line x so the line-level
    // text-align pass can shift whole lines uniformly.
    interface Placed {
      readonly member: Member;
      readonly x: number; // in-line x BEFORE the align shift.
      readonly line: number;
      readonly inlineInset?: number;
      readonly glyphs?: LaidGlyph[]; // for text members (built during placement).
      readonly ranges?: readonly TextRangeBox[];
      readonly words?: WrappedWord[];
      readonly textBounds?: LineBounds;
      readonly naturalBounds?: LineBounds;
      readonly bidi?: BidiLineItem & { readonly gap: number; readonly gapLevel: number; readonly letter?: true };
    }
    const overhangInto = (edge: NonNullable<Fragment["rubyOverhang"]>["left"], neighbor: Member | undefined, width: number): number =>
      neighbor?.kind === "text" && neighbor.font.fontSize >= edge.fontSize ? Math.min(edge.cap, width / 2) : 0;
    const fitRubyInLine = (fragment: Fragment, left: number, right: number): Fragment => {
      if (left + right === 0) return fragment;
      if (left > 0) {
        for (const id of fragment.children) {
          const child = fragments.get(id);
          if (child !== undefined) fragments.set(id, offsetFragment(child, -left, 0));
        }
      }
      return setFragmentContentWidth(fragment, Math.max(0, fragment.box.contentBox.width - left - right));
    };
    const clamp = readLineClamp(containerStyle);
    const deferSpans = options?.deferGlyphs && !clamp && !needsBidiPlacement && metricMode === "normal" &&
      activeSpace === null && members.every(m => {
        if (m.kind !== "text") return m.kind === "empty" || m.kind === "break";
        if (m.canBreakWord || !m.shaped) return false;
        for (let i = 0; i < m.units.length; i++) {
          const u = m.units[i]!, run = m.shaped[i];
          if (!run || u.whitespace || u.autoHyphen || u.shyAfter || u.isolate || u.level || u.baseLevel) return false;
          if (textRangeGeometry && (run.glyphs.length !== u.text.length || run.glyphs.some((g, j) => g.cluster !== j))) return false;
        }
        return true;
      });
    const textSourceOffsets = textRangeGeometry ? new Map<NodeId, number>() : undefined;
    const placed: Placed[] = [];
    const lineWidths: number[] = [0];
    const lineHeights: number[] = [0];
    const lineTextBounds: (LineBounds | undefined)[] = [undefined];
    const strutFontSize = Number(containerStyle.fontSize ?? 16);
    const strut = lineStrut(containerStyle, containerNodeId, metricMode);
    let lineIndex = 0;
    let lastHardBreakLine = -1;
    // `curLineTop` is the run-local y of the CURRENT line's top edge — final
    // line heights accumulate as lines close, so the current line's top is
    // always known while it fills. The current line's free interval comes
    // from the BFC float registry via `narrowLine` (absent ⇒ the whole
    // containing width, byte-for-byte the old behaviour). `text-indent`
    // (CSS Text §3.6) shrinks ONLY the first line's start edge.
    const intrinsic = inlineMode === "min-content" || inlineMode === "max-content";
    const textIndent = readDisplay(containerStyle) === "inline" && floatFlow === undefined ? 0 : readTextIndent(containerStyle, intrinsic ? 0 : Number(containingWidth));
    const indentRtl = !intrinsic && containerStyle["direction"] === "rtl";
    const managesFloatLines = floatFlow !== undefined && (floatFlow.hasObstacles || floats.length > 0);
    let curLineTop = 0;
    const lineTops = [0];
    let lineStart = 0;
    const deferredFloats: Fragment[] = [];
    // A floated `::first-letter` is removed from the line and shortens every
    // line it still covers. It is local to this run: following blocks do not
    // wrap around it, and it is not carried into an atomic inline.
    let dropCap: { side: "left" | "right"; width: number; height: number } | undefined;
    let letterFrame: LetterFrame | undefined;
    let letterFill: LetterFill | undefined;
    let letterImageFrame: LetterImageFrame | undefined;
    const letterDecorations: LetterDecoration[] = [];
    let letterLine = -1;
    const shiftLetter = (shift: number): void => {
      if (letterFrame !== undefined) letterFrame = { ...letterFrame, x: letterFrame.x + shift };
      if (letterFill !== undefined) letterFill = { ...letterFill, x: letterFill.x + shift };
      if (letterImageFrame !== undefined) {
        letterImageFrame = { ...letterImageFrame, x: letterImageFrame.x + shift, originX: letterImageFrame.originX + shift };
      }
      for (let d = 0; d < letterDecorations.length; d += 1) {
        const decoration = letterDecorations[d]!;
        letterDecorations[d] = { ...decoration, x: decoration.x + shift };
      }
    };
    const curSpan = (): { x0: number; x1: number } => {
      const span =
        narrowLine === undefined
          ? { x0: 0, x1: Number(containingWidth) }
          : narrowLine(curLineTop);
      let x0 = span.x0;
      let x1 = span.x1;
      if (lineIndex === 0 && textIndent !== 0) {
        if (indentRtl) x1 -= textIndent;
        else x0 += textIndent;
      }
      if (dropCap !== undefined && curLineTop < dropCap.height - 0.001) {
        if (dropCap.side === "left") x0 += dropCap.width;
        else x1 -= dropCap.width;
      }
      return { x0, x1 };
    };
    let penX = curSpan().x0;
    let lineHasAny = false;
    const pendingBoundaries: BoundaryMember[] = [];
    const placeBoundary = (member: BoundaryMember, x: number, gap: number, gapLevel: number): void => {
      if (!needsBidiPlacement) return;
      placed.push({ member, x, line: lineIndex, bidi: {
        level: member.level, baseLevel: member.baseLevel, width: 0, gap, gapLevel, whitespace: true,
      } });
    };
    const flushBoundaries = (x: number, gap: number, gapLevel: number): number => {
      for (const boundary of pendingBoundaries) {
        placeBoundary(boundary, x, gap, gapLevel);
        gap = 0;
      }
      pendingBoundaries.length = 0;
      return gap;
    };
    // `::first-letter` sizes, colors, and may float the first letter.
    // `::first-line` sizes and colors line 0. A left/right float shortens the
    // lines it covers; it does not grow those line boxes.
    const firstLetterPx = firstPseudo ? readFirstLetterSize(pseudoSource) : undefined;
    const firstLinePx = firstPseudo ? readFirstLineSize(pseudoSource) : undefined;
    const firstLetterColor = firstPseudo ? readPaintColor(pseudoSource, "firstLetterColor") : undefined;
    const firstLineColor = firstPseudo ? readPaintColor(pseudoSource, "firstLineColor") : undefined;
    const firstLetterFloat =
      firstPseudo && ancestorPseudo === undefined ? readFirstLetterFloat(pseudoSource) : undefined;
    const firstLetterWeight = firstPseudo ? readWeightField(pseudoSource, "firstLetterFontWeight") : undefined;
    const firstLineWeight = firstPseudo ? readWeightField(pseudoSource, "firstLineFontWeight") : undefined;
    const firstLetterStyle = firstPseudo ? readStyleField(pseudoSource, "firstLetterFontStyle") : undefined;
    const firstLineStyle = firstPseudo ? readStyleField(pseudoSource, "firstLineFontStyle") : undefined;
    const firstLetterCaps = firstPseudo ? pseudoCapsOf(pseudoSource, "firstLetter") : undefined;
    const firstLineCaps = firstPseudo ? pseudoCapsOf(pseudoSource, "firstLine") : undefined;
    const firstLetterTransform = firstPseudo ? readTransformField(pseudoSource, "firstLetterTextTransform") : undefined;
    const firstLineTransform = firstPseudo ? readTransformField(pseudoSource, "firstLineTextTransform") : undefined;
    const firstLetterWordSpacing = firstPseudo ? readSpacingField(pseudoSource, "firstLetterWordSpacing") : undefined;
    const firstLineWordSpacing = firstPseudo ? readSpacingField(pseudoSource, "firstLineWordSpacing") : undefined;
    const firstLetterLineHeight = firstPseudo ? readSpacingField(pseudoSource, "firstLetterLineHeight") : undefined;
    const firstLineLineHeight = firstPseudo ? readSpacingField(pseudoSource, "firstLineLineHeight") : undefined;
    const firstLetterValign = firstPseudo ? readAlignField(pseudoSource) : undefined;
    const firstLetterDecoration = firstPseudo ? readDecorationField(pseudoSource, "firstLetterTextDecoration") : undefined;
    const firstLineDecoration = firstPseudo ? readDecorationField(pseudoSource, "firstLineTextDecoration") : undefined;
    const firstLetterSpacing = firstPseudo ? readSpacingField(pseudoSource, "firstLetterLetterSpacing") : undefined;
    const firstLineSpacing = firstPseudo ? readSpacingField(pseudoSource, "firstLineLetterSpacing") : undefined;
    const firstLetterMargin = firstPseudo ? readBoxEdges(pseudoSource, "firstLetterMargin") : undefined;
    const firstLetterPadding = firstPseudo ? readBoxEdges(pseudoSource, "firstLetterPadding") : undefined;
    const firstLetterBorder = firstPseudo ? readLetterBorder(pseudoSource) : undefined;
    const firstLetterBackground = firstPseudo ? readPaintColor(pseudoSource, "firstLetterBackgroundColor") : undefined;
    const firstLineBackground = firstPseudo ? readPaintColor(pseudoSource, "firstLineBackgroundColor") : undefined;
    const firstLetterImage = firstPseudo ? readLetterImage(pseudoSource, "firstLetterBackgroundImage") : undefined;
    const firstLineImage = firstPseudo ? readLetterImage(pseudoSource, "firstLineBackgroundImage") : undefined;
    let letterConsumed = false;
    let letterRestY = 0;

    const placeWord = (
      _member: TextMember,
      word: string,
      startX: number,
      glyphY: number,
      font: ShapingFont,
      markSize: boolean,
      color: Color | undefined,
      fontWeight: number | undefined,
      spacing: number,
      fontStyle?: "normal" | "italic" | "oblique",
      level?: number,
      capture?: (advances: readonly TextAdvance[]) => void,
    ): LaidGlyph[] => {
      const positioned = shapeWordUnits(shaper, word, font, spacing, level, capture !== undefined);
      if (positioned.textAdvances !== undefined) capture?.(positioned.textAdvances);
      return positioned.glyphs.map((g) => ({
        glyphId: g.glyphId,
        faceIndex: g.faceIndex,
        x: px(startX + g.dx),
        y: px(glyphY + g.dy),
        advance: px(g.advance),
        ...glyphPlacement(g),
        ...(markSize ? { fontSize: font.fontSize } : {}),
        ...(color !== undefined ? { color } : {}),
        ...(fontWeight !== undefined ? { fontWeight } : {}),
        ...(fontStyle !== undefined ? { fontStyle } : {}),
      }));
    };
    const strutXHeight = strut.xHeight ?? strutFontSize * 0.5;
    const strutBaseline = strut.ascent + strut.leading;
    const atomicAlignedY = new Map<Placed, number>();
    const textAlignedY = new Map<Placed, number>();
    const glyphBaselineShifts = new Map<Placed, number>();
    const resolveLineVertical = (li: number, top: number, items: readonly Placed[], record: boolean) => {
      const bounds = lineTextBounds[li];
      const strutBelow = strut.lineHeight - strutBaseline;
      const baselineDelta = usesStrut ? Math.max(bounds?.above ?? strutBaseline, strutBaseline) : bounds?.above ?? 0;
      // §10.8 floor is the TEXT-metrics line box (strut on an atomic-only
      // line). `lineHeights` absorbs atomic heights pre-alignment assuming a
      // top-anchored box — that slack must not double-count here, so aligned
      // atomic edges (`t`/`t+h`) are the only atomic contribution.
      const below = usesStrut ? Math.max(bounds?.below ?? strutBelow, strutBelow) : bounds?.below ?? 0;
      const bottom0 = top + baselineDelta + below;
      const hasTextFloor = usesStrut || bounds !== undefined;
      let grownBottom = hasTextFloor ? bottom0 : Number.NEGATIVE_INFINITY;
      let grownTop = hasTextFloor ? top : Number.POSITIVE_INFINITY;
      // Two passes (§10.8.1): `top`/`bottom` resolve against the line box's
      // edges as grown by every OTHER box — aligning them against the bare
      // text floor under-shoots whenever a baseline/length atomic extends the
      // box. Pass A resolves baseline-relative members; pass B puts edge-
      // aligned boxes on the grown edges and extends them further if taller.
      const lineAtomics: { item: Placed; t: number; h: number }[] = [];
      const lineTexts: { item: Placed; t: number; h: number }[] = [];
      const deferred: { item: Placed; h: number; va: VerticalAlign }[] = [];
      for (const item of items) {
        if (item.member.kind === "text") {
          if (item.textBounds === undefined) continue;
          const { above, below } = item.naturalBounds ?? item.textBounds;
          const nominalBaseline = item.textBounds.above;
          if (item.member.valign.kind === "baseline") {
            if (record) glyphBaselineShifts.set(item, baselineDelta - nominalBaseline);
            continue;
          }
          const h = above + below;
          const t = verticalAlignTop(
            item.member.valign,
            h,
            above,
            Number(item.member.font.fontSize),
            top,
            bottom0,
            baselineDelta,
            bottom0 - top,
            strutXHeight,
            scriptAt(Number(item.member.font.fontSize), item.member.font),
          );
          if (record) glyphBaselineShifts.set(item, above - nominalBaseline);
          lineTexts.push({ item, t, h });
          grownBottom = Math.max(grownBottom, t + h);
          grownTop = Math.min(grownTop, t);
          continue;
        }
        if (item.member.kind !== "atomic") continue;
        const h = Number(item.member.frag.box.marginBox.height);
        if (item.member.valign.kind === "top" || item.member.valign.kind === "bottom") {
          deferred.push({ item, h, va: item.member.valign });
          continue;
        }
        const t = verticalAlignTop(
          item.member.valign,
          h,
          item.member.baselineOff,
          item.member.fontSize,
          top,
          bottom0,
          baselineDelta,
          bottom0 - top,
          strutXHeight,
          scriptAt(item.member.fontSize),
        );
        lineAtomics.push({ item, t, h });
        grownBottom = Math.max(grownBottom, t + h);
        grownTop = Math.min(grownTop, t);
      }
      if (grownTop === Number.POSITIVE_INFINITY) {
        grownTop = top;
        grownBottom = top;
      }
      for (const { item, h, va } of deferred) {
        const t = va.kind === "top" ? grownTop : grownBottom - h;
        lineAtomics.push({ item, t, h });
        grownBottom = Math.max(grownBottom, t + h);
        grownTop = Math.min(grownTop, t);
      }
      const lift = top - grownTop;
      if (record) {
        for (const { item, t } of lineAtomics) atomicAlignedY.set(item, t + lift);
        for (const { item, t } of lineTexts) textAlignedY.set(item, t + lift);
      }
      return { lift, baseline: top + lift + baselineDelta, height: grownBottom - top + lift };
    };
    const flushDeferredFloats = (top: number): void => {
      for (const fragment of deferredFloats) floatFlow!.place(fragment, top, false);
      deferredFloats.length = 0;
    };
    const exactLineHeight = (): number => resolveLineVertical(lineIndex, 0, placed.slice(lineStart), false).height;
    const closeLine = (): void => {
      curLineTop += managesFloatLines
        ? exactLineHeight()
        : Math.max(lineHeights[lineIndex]!, usesStrut ? strut.lineHeight : 0);
      if (deferredFloats.length > 0) flushDeferredFloats(curLineTop);
      lineTops.push(curLineTop);
      lineWidths.push(0);
      lineHeights.push(0);
      lineTextBounds.push(undefined);
      lineIndex += 1;
      lineStart = placed.length;
      if (managesFloatLines) lineHasAny = false;
      penX = curSpan().x0;
    };
    const fitFirstItem = (width: number): void => {
      if (!managesFloatLines || lineHasAny) return;
      const span = curSpan();
      if (!exceedsLineExtent(width, span.x1 - span.x0)) return;
      const indent = lineIndex === 0 ? textIndent : 0;
      const cap = dropCap !== undefined && curLineTop < dropCap.height - 0.001 ? dropCap.width : 0;
      const top = floatFlow.fitLineTop(curLineTop, Math.max(0, width + indent + cap));
      if (top <= curLineTop) return;
      curLineTop = top;
      lineTops[lineIndex] = top;
      penX = curSpan().x0;
    };
    const recordTextBounds = (bounds: LineBounds, valign: VerticalAlign): void => {
      let { above, below } = bounds;
      if (valign.kind === "baseline") {
        const current = lineTextBounds[lineIndex];
        if (current !== undefined) {
          above = Math.max(current.above, above);
          below = Math.max(current.below, below);
        }
        lineTextBounds[lineIndex] = { above, below };
      }
      lineHeights[lineIndex] = Math.max(lineHeights[lineIndex]!, above + below);
    };
    const startNewLineIfNeeded = (nextWidth: number): boolean => {
      // Wrap when the next unit would overflow AND the line already has content.
      if (runWraps && lineHasAny && exceedsLineExtent(penX + nextWidth, curSpan().x1)) {
        closeLine();
        fitFirstItem(nextWidth);
        return true;
      }
      fitFirstItem(nextWidth);
      return false;
    };

    // A soft hyphen at the END of one inline member is a break opportunity that
    // survives the member boundary: the next member's first word wraps there.
    // The rendered `-` belongs to the PREVIOUS member (its font and its line),
    // so remember both the flag and the member that owns it.
    let prevShy = false;
    let prevShyMember: TextMember | null = null;

    for (const [memberIndex, member] of members.entries()) {
      if (member.kind === "float") {
        const fragment = floatFlow!.measure(member.nodeId);
        if (fragment === null) continue;
        const span = curSpan();
        const width = fragment.box.marginBox.height > 0 ? fragment.box.marginBox.width : 0;
        if (deferredFloats.length > 0 || (lineHasAny && exceedsLineExtent(penX + width, span.x1)) ||
            !floatFlow!.place(fragment, curLineTop, lineHasAny)) {
          deferredFloats.push(fragment);
          continue;
        }
        const shift = curSpan().x0 - span.x0;
        if (shift === 0) continue;
        penX += shift;
        if (lineHasAny) lineWidths[lineIndex]! += shift;
        for (let i = lineStart; i < placed.length; i += 1) {
          const item = placed[i]!;
          placed[i] = {
            ...item,
            x: item.x + shift,
            ...(item.glyphs === undefined ? {} : { glyphs: item.glyphs.map(glyph => ({ ...glyph, x: px(glyph.x + shift) })) }),
          };
        }
        if (letterLine === lineIndex) shiftLetter(shift);
      } else if (member.kind === "boundary") {
        if (member.isolate === "open" || pendingBoundaries.length > 0) pendingBoundaries.push(member);
        else placeBoundary(member, penX, 0, member.level);
      } else if (member.kind === "break") {
        const parent = member.wrapperNodeIds?.at(-1) ?? layoutNodeOf(member.nodeId)?.parent ?? containerNodeId;
        const parentStyle = parent === containerNodeId ? containerStyle : activeStyleOf(parent);
        const inlineParent = parent !== containerNodeId && parentStyle["display"] === "inline";
        let hasContentInParent = !inlineParent && lineHasAny;
        let hasTextInParent = false;
        for (let index = placed.length - 1; lineHeightQuirks && index >= 0 && placed[index]!.line === lineIndex; index -= 1) {
          const previous = placed[index]!.member;
          if (previous.kind !== "text" && previous.kind !== "atomic") continue;
          const owner = previous.wrapperNodeIds?.at(-1) ?? layoutNodeOf(previous.nodeId)?.parent;
          if (owner === parent && previous.kind === "text") hasTextInParent = true;
          if (owner === parent || previous.wrapperNodeIds?.includes(parent)) hasContentInParent = true;
        }
        const usesBreakHeight = lineHeightQuirks && !hasContentInParent && (!usesStrut || inlineParent);
        const contributes = usesBreakHeight || (!lineHeightQuirks && inlineParent);
        let naturalBounds: LineBounds | undefined;
        if (usesStrut || contributes || hasTextInParent) {
          const breakFont = fontForNode(parentStyle, layoutNodeOf(parent));
          const breakStyle = usesBreakHeight ? activeStyleOf(member.nodeId) : parentStyle;
          const metrics = inlineFontMetrics(breakStyle, breakFont, metricMode);
          const above = metrics.ascent + metrics.leading;
          if (contributes) recordTextBounds({ above, below: metrics.lineHeight - above }, { kind: "baseline" });
          naturalBounds = { above: metrics.ascent, below: metrics.descent ?? 0.2 * breakFont.fontSize };
        }
        const level = member.baseLevel ?? 0;
        flushBoundaries(penX, 0, level);
        placed.push({ member, x: penX, line: lineIndex, ...(naturalBounds === undefined ? {} : { naturalBounds }),
          ...(needsBidiPlacement ? { bidi: { level, baseLevel: level, width: 0, gap: 0, gapLevel: level } } : {}),
        });
        lastHardBreakLine = lineIndex;
        closeLine();
        lineHasAny = false;
        prevShy = false;
        prevShyMember = null;
      } else if (member.kind === "text") {
        // A text member contributes ONE placed item per line it occupies; the
        // item's glyphs are the line's words (positions relative to the text
        // fragment's content-box origin, so y is always 0 for the run's single
        // line — the fragment itself is offset to the line's y later).
        let lineWords: WrappedWord[] | undefined;
        let lineGlyphs: LaidGlyph[] = [];
        const sourceData = member.sourceText === undefined ? undefined
          : textUnitSources(member.sourceText, member.units, textSourceOffsets?.get(member.nodeId));
        if (sourceData !== undefined) textSourceOffsets?.set(member.nodeId, sourceData.cursor);
        const sources = sourceData?.sources;
        let lineRanges: TextRangeBox[] | undefined = !sources || deferSpans ? undefined : [];
        const textHeight = member.ascent + (member.descent ?? Number(member.font.fontSize) * 0.2);
        const recordRanges = (source: TextSourceSpan | undefined, startX: number, y: number) =>
          source === undefined || lineRanges === undefined ? undefined : (advances: readonly TextAdvance[]): void => {
            for (const part of advances) {
              lineRanges?.push({
                start: source.start + part.start, end: source.start + part.end, line: lineIndex, reverse: part.reverse,
                rect: { x: px(startX + part.x), y: px(y), width: px(part.width), height: px(textHeight) },
              });
            }
          };
        const spaceRange = (source: TextSourceSpan, x: number, y: number, width: number, level: number): TextRangeBox => ({
          ...source, line: lineIndex, reverse: level % 2 !== 0,
          rect: { x: px(x), y: px(y), width: px(width), height: px(textHeight) },
        });
        let lineStartX = 0;
        let lineInlineInset = 0;
        let lineHasGlyphs = false;
        let textBounds: LineBounds | undefined;
        const leading = member.leading;
        const edges = inlineAdvance.get(member);
        const flushLine = (bidi?: Placed["bidi"]): void => {
          if (!lineHasGlyphs) {
            return;
          }
          const naturalBounds = member.normalBounds === undefined ? undefined
            : lineWords ? wordLineBounds(member.font, member.normalBounds, lineWords)
            : naturalLineBounds(member.font, member.normalBounds, lineGlyphs);
          if (naturalBounds !== undefined) recordTextBounds(naturalBounds, member.valign);
          placed.push({
            member, x: lineStartX, line: lineIndex, ...(lineWords ? { words: lineWords } : { glyphs: lineGlyphs }),
            ...(lineInlineInset === 0 ? {} : { inlineInset: lineInlineInset }),
            ...(textBounds === undefined ? {} : { textBounds }),
            ...(naturalBounds === undefined ? {} : { naturalBounds }),
            ...(bidi === undefined ? {} : { bidi }),
            ...(lineRanges === undefined ? {} : { ranges: lineRanges }),
          });
          if (lineWords) lineWords = undefined;
          else lineGlyphs = [];
          if (lineRanges !== undefined) lineRanges = [];
          lineHasGlyphs = false;
          textBounds = undefined;
        };
        const fireHardBreaks = (count: number): void => {
          const above = member.ascent + leading;
          const bounds = { above, below: member.lineHeight - above };
          for (let b = 0; b < count; b += 1) {
            recordTextBounds(bounds, member.valign);
            flushLine();
            if (!lineHasAny) placed.push({ member, x: penX, line: lineIndex, textBounds: bounds });
            lastHardBreakLine = lineIndex;
            closeLine();
            lineHasAny = false; // the new line starts empty.
          }
        };
        let runUnits = member.units;
        let runWidths = member.wordWidths;
        let remainder: string | undefined;
        if (!letterConsumed && (firstLetterPx !== undefined || firstLetterColor !== undefined || firstLetterFloat !== undefined || firstLetterWeight !== undefined || firstLetterStyle !== undefined || firstLetterCaps !== undefined || firstLetterTransform !== undefined || firstLetterWordSpacing !== undefined || firstLetterLineHeight !== undefined || firstLetterValign !== undefined || firstLetterDecoration !== undefined || firstLetterSpacing !== undefined || firstLetterMargin !== undefined || firstLetterPadding !== undefined || firstLetterBorder !== undefined || firstLetterBackground !== undefined || firstLetterImage !== undefined)) {
          const word0 = runUnits[0]?.text;
          if (word0 !== undefined && !runUnits[0]?.whitespace && word0.length > 0 && !member.leadingBreaks && !runUnits[0]?.hardBreaksBefore) {
            letterConsumed = true;
            letterLine = lineIndex;
            // Punctuation that immediately precedes or follows the first letter
            // or digit is part of `::first-letter` (CSS Pseudo-Elements). A word
            // with no letter still peels one code point, so a symbol such as an
            // emoji keeps the previous behaviour.
            const end = firstLetterUnits(word0);
            const ch = applyTextTransform(word0.slice(0, end), firstLetterTransform ?? firstLineTransform, member.font.language);
            const rest = applyTextTransform(word0.slice(end), firstLineTransform, member.font.language);
            const lead =
              runUnits[0]?.spaceBefore === true && penX > curSpan().x0 ? member.leadingSpaceAdvance ?? member.spaceAdvance : 0;
            const originX = penX + lead;
            const bodySize = Number(member.font.fontSize);
            const letterSize = firstLetterPx ?? bodySize;
            const letterWeight = firstLetterWeight ?? firstLineWeight;
            const letterStyle = firstLetterStyle ?? firstLineStyle;
            const letterFont: ShapingFont = {
              ...withPseudoCaps(withPseudoCaps(member.font, firstLineCaps), firstLetterCaps),
              fontSize: px(letterSize),
              ...(letterWeight !== undefined ? { fontWeight: letterWeight } : {}),
            };
            const styledLetterFont = letterStyle === undefined ? letterFont : { ...letterFont, css: { ...letterFont.css, style: letterStyle } };
            const shaped = shapeWordUnits(
              shaper,
              ch,
              styledLetterFont,
              firstLetterSpacing ?? firstLineSpacing ?? member.letterSpacing,
              runUnits[0]?.level,
            );
            const bodyAscent = member.ascent;
            const ascentEm = bodySize > 0 ? bodyAscent / bodySize : 0.8;
            const letterAscent = ascentEm * letterSize;
            // The rest of line 0 is the first-line font when that rule exists,
            // otherwise the element's own font.
            const restPx = firstLinePx ?? bodySize;
            const restAscent = ascentEm * restPx;
            const baseline = Math.max(letterAscent, restAscent);
            let letterY = baseline - letterAscent;
            if (firstLetterFloat === undefined) letterY += leading;
            letterY += letterValignShift(firstLetterValign, letterSize, scriptAt(letterSize, styledLetterFont));
            const restShift = baseline - restAscent;
            const ratio = bodySize > 0 ? member.lineHeight / bodySize : 1;
            const margin = firstLetterMargin ?? { top: 0, right: 0, bottom: 0, left: 0 };
            const pad = firstLetterPadding ?? { top: 0, right: 0, bottom: 0, left: 0 };
            const bTop = drawnBorderWidth(firstLetterBorder?.top);
            const bRight = drawnBorderWidth(firstLetterBorder?.right);
            const bBottom = drawnBorderWidth(firstLetterBorder?.bottom);
            const bLeft = drawnBorderWidth(firstLetterBorder?.left);
            const insetLeft = margin.left + bLeft + pad.left;
            const insetRight = margin.right + bRight + pad.right;
            const insetTop = margin.top + bTop + pad.top;
            const insetBottom = margin.bottom + bBottom + pad.bottom;
            const noteBorder = (boxX: number, boxY: number): void => {
              if (firstLetterBorder === undefined || bTop + bRight + bBottom + bLeft <= 0) return;
              const edge = (raw: LetterBorderEdge | undefined, drawn: number): LetterBorderEdge => ({
                width: drawn,
                style: drawn > 0 && raw !== undefined ? raw.style : "none",
                color: raw?.color ?? { r: 0, g: 0, b: 0, a: 1 },
              });
              letterFrame = {
                nodeId: member.nodeId,
                x: boxX + margin.left,
                y: boxY + margin.top,
                width: bLeft + pad.left + shaped.advance + pad.right + bRight,
                height: bTop + pad.top + ratio * letterSize + pad.bottom + bBottom,
                top: edge(firstLetterBorder.top, bTop),
                right: edge(firstLetterBorder.right, bRight),
                bottom: edge(firstLetterBorder.bottom, bBottom),
                left: edge(firstLetterBorder.left, bLeft),
              };
            };
            const noteBackground = (boxX: number, boxY: number): void => {
              if (firstLetterBackground === undefined || !(firstLetterBackground.a > 0)) return;
              letterFill = {
                nodeId: member.nodeId,
                x: boxX + margin.left,
                y: boxY + margin.top,
                width: bLeft + pad.left + shaped.advance + pad.right + bRight,
                height: bTop + pad.top + ratio * letterSize + pad.bottom + bBottom,
                color: firstLetterBackground,
              };
            };
            const noteImage = (boxX: number, boxY: number): void => {
              if (firstLetterImage === undefined) return;
              letterImageFrame = {
                nodeId: member.nodeId,
                x: boxX + margin.left,
                y: boxY + margin.top,
                width: bLeft + pad.left + shaped.advance + pad.right + bRight,
                height: bTop + pad.top + ratio * letterSize + pad.bottom + bBottom,
                originX: boxX + margin.left + bLeft,
                originY: boxY + margin.top + bTop,
                originWidth: pad.left + shaped.advance + pad.right,
                originHeight: pad.top + ratio * letterSize + pad.bottom,
                image: firstLetterImage.image,
                repeat: firstLetterImage.repeat,
                size: firstLetterImage.size,
                position: firstLetterImage.position,
              };
            };
            const letterBox = Math.max(
              letterY + insetTop + ratio * letterSize + insetBottom,
              restShift + ratio * restPx,
              firstLetterLineHeight ?? 0,
              firstLineLineHeight ?? 0,
            );
            const letterPaint = firstLetterColor ?? firstLineColor;
            const letterMark = {
              ...(firstLetterPx !== undefined ? { fontSize: px(letterSize) } : {}),
              ...(letterPaint !== undefined ? { color: letterPaint } : {}),
              ...(letterWeight !== undefined ? { fontWeight: letterWeight } : {}),
              ...(letterStyle !== undefined ? { fontStyle: letterStyle } : {}),
            };
            if (firstLetterFloat !== undefined) {
              const host =
                narrowLine === undefined
                  ? { x0: 0, x1: Number(containingWidth) }
                  : narrowLine(curLineTop);
              const floatWidth = insetLeft + shaped.advance + insetRight;
              dropCap = {
                side: firstLetterFloat,
                width: floatWidth,
                height: insetTop + ratio * letterSize + insetBottom,
              };
              inlineDropCap.cap = dropCap;
              const floatX = firstLetterFloat === "left" ? host.x0 : host.x1 - floatWidth;
              noteBorder(floatX, 0);
              noteBackground(floatX, 0);
              noteImage(floatX, 0);
              lineGlyphs = shaped.glyphs.map((g) => ({
                glyphId: g.glyphId,
                faceIndex: g.faceIndex,
                x: px(floatX + insetLeft + g.dx),
                y: px(insetTop + g.dy),
                advance: px(g.advance),
                ...glyphPlacement(g),
                ...letterMark,
              }));
              lineHasGlyphs = true;
              lineStartX = floatX;
              penX = curSpan().x0;
              lineHasAny = true;
              lineWidths[lineIndex] = Math.max(lineWidths[lineIndex]!, floatX + floatWidth);
            } else {
              letterRestY = restShift;
              noteBorder(originX, letterY);
              noteBackground(originX, letterY);
              noteImage(originX, letterY);
              if (firstLetterDecoration !== undefined) {
                const decoY = decorationY(firstLetterDecoration.line, letterY + insetTop, letterSize);
                letterDecorations.push({
                  nodeId: member.nodeId,
                  x: originX + insetLeft,
                  y: decoY,
                  width: shaped.advance,
                  color: firstLetterDecoration.color ?? { r: 0, g: 0, b: 0, a: 1 },
                  line: firstLetterDecoration.line,
                });
              }
              lineGlyphs = shaped.glyphs.map((g) => ({
                glyphId: g.glyphId,
                faceIndex: g.faceIndex,
                x: px(originX + insetLeft + g.dx),
                y: px(letterY + insetTop + g.dy),
                advance: px(g.advance),
                ...glyphPlacement(g),
                ...letterMark,
              }));
              lineHasGlyphs = true;
              lineStartX = originX;
              penX = originX + insetLeft + shaped.advance + insetRight;
              lineHasAny = true;
              lineWidths[lineIndex] = Math.max(lineWidths[lineIndex]!, penX);
              const above = baseline + leading;
              textBounds = { above, below: letterBox - above };
              recordTextBounds(textBounds, member.valign);
            }
            if (needsBidiPlacement) {
              const unit = runUnits[0]!;
              const gap = flushBoundaries(originX, lead, unit.spaceLevel);
              flushLine(firstLetterFloat === undefined
                ? { level: unit.level, baseLevel: unit.baseLevel, gap, gapLevel: unit.spaceLevel,
                    width: insetLeft + shaped.advance + insetRight, letter: true }
                : undefined);
            }
            if (rest.length > 0) {
              const restWidth = wordAdvance(shaper, rest, member.font, member.letterSpacing, runUnits[0]?.level);
              remainder = rest;
              runWidths = [restWidth, ...runWidths.slice(1)];
            } else {
              runUnits = runUnits.slice(1);
              runWidths = runWidths.slice(1);
            }
          } else if (word0 !== undefined && word0.length > 0 && !runUnits[0]?.whitespace) {
            letterConsumed = true;
          }
        }
        const metricsAt = (
          word: string,
          fallbackWidth: number,
          line: number,
          level: number,
        ): {
          w: number;
          space: number;
          y: number;
          bounds: LineBounds;
          font?: ShapingFont;
        } => {
          const first = line === 0 && (firstLinePx !== undefined || firstLineCaps !== undefined);
          const font = first ? withPseudoCaps({ ...member.font, fontSize: px(firstLinePx ?? member.font.fontSize) }, firstLineCaps) : undefined;
          const use = font ?? member.font;
          const body = Number(member.font.fontSize);
          const ratio = body > 0 ? member.lineHeight / body : 1;
          const ascentEm = body > 0 ? member.ascent / body : 0.8;
          const bodySpace = first ? wordAdvance(shaper, " ", member.font, 0) : 0;
          const track = first || line === 0 && firstLineSpacing !== undefined;
          const spacing = line === 0 && firstLineSpacing !== undefined ? firstLineSpacing : member.letterSpacing;
          const y = leading + (line === 0 ? letterRestY : 0);
          const height = line === 0 && (firstLineLineHeight !== undefined || firstLetterLineHeight !== undefined)
            ? Math.max(ratio * use.fontSize, firstLineLineHeight ?? 0, firstLetterLineHeight ?? 0)
            : first ? ratio * use.fontSize : member.lineHeight;
          const above = y + (first ? ascentEm * use.fontSize : member.ascent);
          return {
            w: track
              ? wordAdvance(shaper, word, use, spacing, level)
              : fallbackWidth,
            space: (first
              ? wordAdvance(shaper, " ", use, 0) + (member.spaceAdvance - bodySpace)
              : member.spaceAdvance) + (line === 0 ? (firstLineWordSpacing ?? firstLetterWordSpacing ?? 0) : 0),
            y,
            bounds: { above, below: height - above },
            ...(font !== undefined ? { font } : {}),
          };
        };
        const sourceOffset = member.units.length - runUnits.length;
        for (let wi = 0, next = 0; wi < runUnits.length; wi = next) {
          next = wi + 1;
          const unit = runUnits[wi]!;
          const continued = wi === 0 && remainder !== undefined;
          let word = wi === 0 ? remainder ?? unit.text : unit.text;
          const spaceBefore = !continued && unit.spaceBefore;
          let width = runWidths[wi]!;
          let source = sources?.[sourceOffset + wi];
          const before = unit === member.units[0] ? edges?.before ?? 0 : 0;
          fireHardBreaks(unit.hardBreaksBefore + (wi === 0 ? member.leadingBreaks : 0));
          if (unit.autoHyphen) {
            const whole = unbrokenWord(runUnits, wi, word);
            const tail = runUnits[whole.last]!;
            const fullWidth = wordAdvance(shaper, whole.text, member.font, member.letterSpacing, unit.level);
            const metrics = metricsAt(whole.text, fullWidth, lineIndex, unit.level);
            const gap = spaceBefore && penX > curSpan().x0
              ? (unit === member.units[0] ? member.leadingSpaceAdvance : undefined) ?? metrics.space : 0;
            const end = tail === member.units.at(-1) ? edges?.after ?? 0 : 0;
            if (!runWraps || !exceedsLineExtent(penX + gap + before + metrics.w + end + (joinedUnitWidths.get(tail) ?? 0), curSpan().x1)) {
              word = whole.text;
              width = fullWidth;
              next = whole.last + 1;
              if (source) source = { ...source, end: sources?.[sourceOffset + whole.last]?.end ?? source.end };
            }
          }
          const finalUnit = runUnits[next - 1]!;
          const after = finalUnit === member.units.at(-1) ? edges?.after ?? 0 : 0;
          const adornment = before + after;
          const visualInset = unit.level % 2 === 0 ? before : after;
          let m = metricsAt(word, width, lineIndex, unit.level);
          if (!unit.continuesTextUnit) fitFirstItem(m.w + adornment + (joinedUnitWidths.get(finalUnit) ?? 0));
          if (unit.whitespace) {
            let advance = preservedSpaceAdvance(unit.text, m.space, penX - curSpan().x0);
            if (runWraps && !unit.hangs && lineHasAny && exceedsLineExtent(penX + advance + adornment, curSpan().x1)) {
              flushLine();
              closeLine();
              m = metricsAt(word, width, lineIndex, unit.level);
              advance = preservedSpaceAdvance(unit.text, m.space, 0);
            }
            flushLine();
            flushBoundaries(penX, 0, unit.level);
            placed.push({ member, x: penX, line: lineIndex, glyphs: [], textBounds: m.bounds,
              ...(source === undefined ? {} : { ranges: [spaceRange(source, penX + visualInset, m.y, advance, unit.level)] }), bidi: {
              level: unit.level, baseLevel: unit.baseLevel, width: advance + adornment,
              gap: 0, gapLevel: unit.level, whitespace: true,
              ...(unit.hangs ? { hangs: true } : {}),
            } });
            penX += advance + adornment;
            lineHasAny = true;
            lineWidths[lineIndex] = Math.max(lineWidths[lineIndex]!, penX);
            recordTextBounds(m.bounds, member.valign);
            continue;
          }
          const carried = unit === member.units[0] ? member.leadingSpaceAdvance : undefined;
          const gap0 = spaceBefore && penX > curSpan().x0 ? carried ?? m.space : 0;
          const joinedWidth = m.w + adornment + (joinedUnitWidths.get(finalUnit) ?? 0);
          const fits = unit.continuesTextUnit ||
            !(runWraps && lineHasAny && exceedsLineExtent(penX + gap0 + joinedWidth, curSpan().x1));
          if (!fits) {
            // Soft-hyphen break: the line ends with a visible `-`. Within a
            // member the previous unit carries the flag. At the first word of a
            // member the flag (and the hyphen's owner) come from the previous
            // member: the glyph is appended to that member's last item on THIS
            // line, so the line fragment keeps the hyphen and the next fragment
            // starts at the next line.
            const shyBreak = wi > 0 ? runUnits[wi - 1]!.shyAfter : prevShy;
            if (shyBreak) {
              if (wi > 0) {
                const hg = placeWord(
                  member, "-", penX, m.y, m.font ?? member.font, m.font !== undefined,
                  lineIndex === 0 ? firstLineColor : undefined,
                  lineIndex === 0 ? firstLineWeight : undefined,
                  lineIndex === 0 && firstLineSpacing !== undefined ? firstLineSpacing : member.letterSpacing,
                  lineIndex === 0 ? firstLineStyle : undefined,
                );
                const hw = shapeWordUnits(
                  shaper,
                  "-",
                  m.font ?? member.font,
                  lineIndex === 0 && firstLineSpacing !== undefined ? firstLineSpacing : member.letterSpacing,
                ).advance;
                if (needsBidiPlacement) {
                  const previous = runUnits[wi - 1]!;
                  placed.push({ member, x: penX, line: lineIndex, glyphs: hg, bidi: {
                    level: previous.level, baseLevel: previous.baseLevel, width: hw, gap: 0, gapLevel: previous.level,
                  } });
                } else {
                  for (const glyph of hg) lineGlyphs.push(glyph);
                }
                lineWidths[lineIndex] = Math.max(lineWidths[lineIndex]!, penX + hw);
              } else if (prevShyMember !== null) {
                let host: Placed | undefined;
                for (let pi = placed.length - 1; pi >= 0; pi -= 1) {
                  const item = placed[pi]!;
                  if (item.line === lineIndex && item.member === prevShyMember) {
                    host = item;
                    break;
                  }
                }
                if (host?.glyphs !== undefined) {
                  const hostGlyphs = host.glyphs;
                  const lastY = hostGlyphs.length > 0 ? Number(hostGlyphs[hostGlyphs.length - 1]!.y) : 0;
                  const hyFont = prevShyMember.font;
                  const hySpacing = prevShyMember.letterSpacing;
                  const hg = placeWord(prevShyMember, "-", penX, lastY, hyFont, false, undefined, undefined, hySpacing);
                  const hw = wordAdvance(shaper, "-", hyFont, hySpacing);
                  if (host.bidi !== undefined) {
                    placed.push({ member: prevShyMember, x: penX, line: lineIndex, glyphs: hg,
                      bidi: { ...host.bidi, width: hw, gap: 0 } });
                  } else {
                    hostGlyphs.push(...hg);
                  }
                  lineWidths[lineIndex] = Math.max(lineWidths[lineIndex]!, penX + hw);
                }
              }
            }
            flushLine();
            closeLine();
            m = metricsAt(word, width, lineIndex, unit.level);
            fitFirstItem(m.w + adornment + (joinedUnitWidths.get(finalUnit) ?? 0));
          }
          // A line-leading word that STILL overflows (overflow-wrap: break-word
          // / anywhere) is broken mid-word across lines.
          if (
            runWraps &&
            exceedsLineExtent(m.w + adornment, curSpan().x1 - curSpan().x0) &&
            !unit.continuesTextUnit &&
            member.canBreakWord &&
            word.length > 1
          ) {
            let x = curSpan().x0;
            let offset = source?.start;
            const characters = graphemeSegments(word);
            for (const [index, ch] of characters.entries()) {
              const leadingEdge = index === 0 ? before : 0;
              const trailingEdge = index === characters.length - 1 ? after : 0;
              const extra = leadingEdge + trailingEdge;
              const glyphX = unit.level % 2 === 0 ? leadingEdge : trailingEdge;
              const bodyCw = wordAdvance(shaper, ch, member.font, member.letterSpacing, unit.level);
              let cm = metricsAt(ch, bodyCw, lineIndex, unit.level);
              if (x > curSpan().x0 && exceedsLineExtent(x + cm.w + extra, curSpan().x1)) {
                flushLine();
                closeLine();
                x = curSpan().x0;
                cm = metricsAt(ch, bodyCw, lineIndex, unit.level);
              }
              const gl = placeWord(
                member,
                applyTextTransform(ch, lineIndex === 0 ? firstLineTransform : undefined, member.font.language),
                x + glyphX, cm.y, cm.font ?? member.font, cm.font !== undefined,
                lineIndex === 0 ? firstLineColor : undefined,
                lineIndex === 0 ? firstLineWeight : undefined,
                lineIndex === 0 && firstLineSpacing !== undefined ? firstLineSpacing : member.letterSpacing,
                lineIndex === 0 ? firstLineStyle : undefined,
                unit.level,
                recordRanges(offset === undefined ? undefined : { start: offset, end: offset + ch.length }, x + glyphX, cm.y),
              );
              if (offset !== undefined) offset += ch.length;
              for (const glyph of gl) lineGlyphs.push(glyph);
              lineWidths[lineIndex] = Math.max(lineWidths[lineIndex]!, x + cm.w + extra);
              textBounds = cm.bounds;
              recordTextBounds(textBounds, member.valign);
              if (!lineHasGlyphs) {
                lineStartX = x;
                lineInlineInset = glyphX;
                lineHasGlyphs = true;
              }
              if (needsBidiPlacement) {
                flushBoundaries(x, 0, unit.level);
                flushLine({ level: unit.level, baseLevel: unit.baseLevel, width: cm.w + extra, gap: 0, gapLevel: unit.level });
              }
              penX = x + cm.w + extra;
              lineHasAny = true;
              x = penX;
            }
            continue;
          }
          const gap = spaceBefore && penX > curSpan().x0 ? carried ?? m.space : 0;
          const startX = penX + gap;
          if (gap > 0 && source?.space !== undefined) lineRanges?.push(spaceRange(source.space, penX, m.y, gap, unit.spaceLevel));
          const shaped = member.shaped?.[wi];
          const origin = startX + visualInset;
          if (deferSpans) {
            lineWords ??= [];
            if (gap > 0 && source?.space) lineWords.push({ x: penX, width: gap, run: undefined, source: source.space });
            lineWords.push({ x: origin, width: m.w, run: shaped, source });
          } else if (shaped && unit === member.units[wi] && word === unit.text && !m.font &&
              (lineIndex !== 0 || firstLineTransform === undefined && firstLineColor === undefined &&
                firstLineWeight === undefined && firstLineSpacing === undefined && firstLineStyle === undefined) &&
              (!source || shaped.glyphs.length === word.length && shaped.glyphs.every((glyph, index) => glyph.cluster === index))) {
            let pen = 0;
            for (let i = 0; i < shaped.glyphs.length; i++) {
              const g = shaped.glyphs[i]!;
              lineGlyphs.push(placeHorizontalGlyph(g, origin + (pen + g.xOffset), m.y + g.yOffset));
              const nextPen = pen + g.advance;
              if (lineRanges && source) lineRanges.push({
                start: source.start + i, end: source.start + i + 1, line: lineIndex, reverse: false,
                rect: { x: px(origin + pen), y: px(m.y), width: px(Math.max(0, nextPen - pen)), height: px(textHeight) },
              });
              pen = nextPen;
            }
          } else {
            const gl = placeWord(
              member,
              applyTextTransform(word, lineIndex === 0 ? firstLineTransform : undefined, member.font.language),
              origin, m.y, m.font ?? member.font, m.font !== undefined,
              lineIndex === 0 ? firstLineColor : undefined,
              lineIndex === 0 ? firstLineWeight : undefined,
              lineIndex === 0 && firstLineSpacing !== undefined ? firstLineSpacing : member.letterSpacing,
              lineIndex === 0 ? firstLineStyle : undefined,
              unit.level,
              recordRanges(source, origin, m.y),
            );
            for (const glyph of gl) lineGlyphs.push(glyph);
          }
          lineWidths[lineIndex] = Math.max(lineWidths[lineIndex]!, startX + m.w + adornment);
          textBounds = m.bounds;
          recordTextBounds(textBounds, member.valign);
          if (!lineHasGlyphs) {
            lineStartX = startX;
            lineInlineInset = visualInset;
            lineHasGlyphs = true;
          }
          if (needsBidiPlacement) {
            const visualGap = flushBoundaries(startX, gap, unit.spaceLevel);
            flushLine({ level: unit.level, baseLevel: unit.baseLevel, width: m.w + adornment, gap: visualGap, gapLevel: unit.spaceLevel });
          }
          penX = startX + m.w + adornment;
          lineHasAny = true;
        }
        // Trailing `\n` markers (key == words.length): each yields one more
        // empty line at this member's metrics (CSS Text §4.1).
        fireHardBreaks(member.trailingBreaks + (runUnits.length ? 0 : member.leadingBreaks));
        flushLine();
        prevShy = runUnits.at(-1)?.shyAfter === true;
        prevShyMember = prevShy ? member : null;
      } else if (member.kind === "atomic") {
        // Atomic box: an indivisible unit.
        const originalWidth = Number(member.frag.box.marginBox.width);
        const levels = atomLevels.get(member);
        const edges = inlineAdvance.get(member);
        const adornment = (edges?.before ?? 0) + (edges?.after ?? 0);
        const inset = (levels?.level ?? 0) % 2 === 0 ? edges?.before ?? 0 : edges?.after ?? 0;
        const pendingGap = penX > curSpan().x0 ? levels?.gap ?? 0 : 0;
        const measure = (leadingGap: number): number => {
          const ruby = member.frag.rubyOverhang;
          if (ruby === undefined) return originalWidth + adornment;
          const reversed = ((levels?.level ?? 0) & 1) !== 0;
          let before = 0;
          for (let k = placed.length - 1; k >= 0; k -= 1) {
            const item = placed[k]!;
            if (item.line !== lineIndex) break;
            const width = item.bidi?.width ?? 0;
            if (width <= 0) continue;
            before = overhangInto(reversed ? ruby.right : ruby.left, item.member, width);
            break;
          }
          let after = 0;
          for (let k = memberIndex + 1; k < members.length; k += 1) {
            const next = members[k]!;
            if (next.kind === "boundary" || next.kind === "empty") continue;
            if (next.kind === "text" && !next.leadingBreaks && !next.units[0]?.hardBreaksBefore) {
              const width = next.wordWidths[0] ?? 0;
              const potential = overhangInto(reversed ? ruby.left : ruby.right, next, width);
              const gap = next.units[0]?.spaceBefore === true ? next.leadingSpaceAdvance ?? next.spaceAdvance : 0;
              if (!runWraps || !exceedsLineExtent(penX + leadingGap + originalWidth + adornment - before - potential + gap + width, curSpan().x1)) {
                after = potential;
              }
            }
            break;
          }
          return originalWidth + adornment - before - after;
        };
        let w = measure(pendingGap);
        const wrapped = startNewLineIfNeeded(w + pendingGap);
        const gap = wrapped ? 0 : pendingGap;
        if (wrapped) w = measure(0);
        const x = penX + gap;
        const visualGap = flushBoundaries(x, gap, levels?.gapLevel ?? 0);
        placed.push({ member, x, line: lineIndex, inlineInset: inset, ...(!needsBidiPlacement || levels === undefined ? {} : {
          bidi: { ...levels, width: w, gap: visualGap },
        }) });
        lineWidths[lineIndex] = Math.max(lineWidths[lineIndex]!, x + w);
        lineHeights[lineIndex] = Math.max(lineHeights[lineIndex]!, Number(member.frag.box.marginBox.height));
        penX = x + w;
        lineHasAny = true;
        prevShy = false; // an atomic box is not a soft-hyphen continuation.
        prevShyMember = null;
      }
      // "empty" members produce no line and no placed item; their zero boxes are
      // emitted at the end.
    }

    if (deferredFloats.length > 0) flushDeferredFloats(curLineTop + exactLineHeight());
    if (placed.length === 0 && floats.length > 0) {
      const box = buildBoxAtOrigin(ZERO_MARGIN, px(0), px(0));
      return {
        fragments: members.filter((m): m is EmptyMember => m.kind === "empty").map(({ nodeId }) => ({ node: nodeId, box, children: [] })),
        height: 0,
      };
    }

    if (lastHardBreakLine >= 0 && lastHardBreakLine === lineIndex - 1 && !lineHasAny) {
      lineWidths.pop();
      lineHeights.pop();
      lineTextBounds.pop();
      while (placed.at(-1)?.line === lineIndex) placed.pop();
    }

    if (needsBidiPlacement) {
      let start = 0;
      while (start < placed.length) {
        let end = start + 1;
        while (end < placed.length && placed[end]!.line === placed[start]!.line) end += 1;
        const indexedItems: number[] = [];
        const visual: (BidiLineItem & { readonly item?: Placed })[] = [];
        let x: number | undefined;
        for (let i = start; i < end; i += 1) {
          const item = placed[i]!;
          const bidi = item.bidi;
          if (bidi === undefined) continue;
          x ??= item.x - bidi.gap;
          indexedItems.push(i);
          if (bidi.gap !== 0) {
            visual.push({ level: bidi.gapLevel, baseLevel: bidi.baseLevel, whitespace: true, width: bidi.gap });
          }
          visual.push({ ...bidi, item });
        }
        const result = finishBidiLine(visual);
        lineWidths[placed[start]!.line]! -= result.hangingWidth;
        let pen = (x ?? 0) - result.startShift;
        let i = 0;
        for (let visualIndex = 0; visualIndex < visual.length; visualIndex += 1) {
          const { item, width } = visual[visualIndex]!;
          let advance = width;
          if (item !== undefined) {
            let member = item.member;
            if (member.kind === "atomic" && member.frag.rubyOverhang !== undefined) {
              const ruby = member.frag.rubyOverhang;
              const neighborOverhang = (direction: -1 | 1): number => {
                for (let k = visualIndex + direction; k >= 0 && k < visual.length; k += direction) {
                  const neighbor = visual[k]!;
                  if (neighbor.item === undefined || neighbor.width <= 0) continue;
                  return overhangInto(direction === -1 ? ruby.left : ruby.right, neighbor.item.member, neighbor.width);
                }
                return 0;
              };
              const left = neighborOverhang(-1);
              const right = neighborOverhang(1);
              const frag = fitRubyInLine(member.frag, left, right);
              const edges = inlineAdvance.get(member);
              advance = Number(frag.box.marginBox.width) + (edges?.before ?? 0) + (edges?.after ?? 0);
              lineWidths[item.line]! += advance - width;
              if (frag !== member.frag) member = { ...member, frag };
            }
            const shift = pen - item.x;
            if (shift !== 0 && item.bidi?.letter) shiftLetter(shift);
            placed[indexedItems[i]!] = shift === 0 && member === item.member ? item : {
              ...item,
              member,
              x: pen,
              ...(item.glyphs === undefined ? {} : { glyphs: item.glyphs.map((g) => ({ ...g, x: px(g.x + shift) })) }),
              ...(item.ranges === undefined ? {} : { ranges: item.ranges.map((range) => ({
                ...range, rect: { ...range.rect, x: px(range.rect.x + shift) },
              })) }),
            };
            i += 1;
          }
          pen += advance;
        }
        start = end;
      }
    }

    const inlineSize = inlineMode === "normal" ? undefined : lineWidths.reduce((max, width) => Math.max(max, width), 0);
    if (intrinsic) {
      return { fragments: [], height: 0, ...(inlineSize === undefined ? {} : { inlineSize }) };
    }

    if (clamp > 0 && lineWidths.length > clamp) {
      lineWidths.length = clamp;
      const overflowIndex = placed.findIndex((item) => item.line >= clamp);
      if (overflowIndex !== -1) placed.length = overflowIndex;
      let tailIndex = placed.length - 1;
      for (; tailIndex >= 0; tailIndex -= 1) {
        const item = placed[tailIndex]!;
        if (item.line < clamp - 1 || (item.member.kind === "text" && (item.glyphs?.length ?? 0) > 0)) break;
      }
      const tail = placed[tailIndex];
      if (tail?.line === clamp - 1 && tail.member.kind === "text" && tail.glyphs !== undefined) {
        const { member } = tail;
        const top = managesFloatLines ? lineTops[clamp - 1]! : lineHeights.slice(0, clamp - 1).reduce((sum, height) => sum + height, 0);
        const span = narrowLine?.(top) ?? { x0: 0, x1: Number(containingWidth) };
        const marker = shapeWordUnits(shaper, "\u2026", member.font, 0);
        const limit = Math.max(span.x0, span.x1 - marker.advance);
        const kept = tail.glyphs.filter((glyph) => glyph.x + glyph.advance <= limit);
        const x = Math.min(limit, kept.reduce((end, glyph) => Math.max(end, glyph.x + glyph.advance), tail.x));
        const y = tail.glyphs[0]?.y ?? 0;
        placed[tailIndex] = {
          ...tail,
          glyphs: [...kept, ...placeWord(member, "\u2026", x, y, member.font, false, undefined, undefined, 0)],
        };
        lineWidths[clamp - 1] = x + marker.advance;
      }
    }

    // ---- line-level text-align ---------------------------------------------
    const align = readTextAlign(containerStyle);
    // Each line aligns inside ITS OWN free interval (floats may narrow
    // different lines differently). `lineWidths` are absolute right edges
    // (penX counts from the line's narrowed x0).
    const spanForLine = (line: number): { x0: number; x1: number } =>
      narrowLine === undefined
        ? { x0: 0, x1: Number(containingWidth) }
        : narrowLine(managesFloatLines ? lineTops[line]! : lineY[line]!);
    const lineDirections = new Map<number, boolean>();
    if (ubidi === "plaintext") {
      for (const item of placed) {
        if (item.bidi !== undefined && !lineDirections.has(item.line)) lineDirections.set(item.line, item.bidi.baseLevel % 2 === 1);
      }
    }
    const alignDeltaFor = (line: number): number => {
      if (inlineMode !== "normal") return 0;
      const span = spanForLine(line);
      const used = Math.max(0, lineWidths[line]! - span.x0);
      const alignRtl = lineDirections.get(line) ?? readDirection(containerStyle) === "rtl";
      return textAlignOffset(align, px(span.x1 - span.x0), px(used), alignRtl);
    };

    // ---- vertical-align pass (CSS 2.1 §10.8.1) ------------------------------
    // Atomic boxes align per `vertical-align` against the line's baseline and
    // edges. The baseline is the deepest member ascent on the line (the strut
    // fallback is the container's own font: `ascentEm` × size, or the 0.8em
    // metrics-placeholder approximation). The line box grows BOTH ways per
    // §10.8: an aligned box's top extends `lineTop` upward and its bottom
    // extends `lineBottom` downward — a lone 300×150 <canvas>/<img> must be
    // fully inside its line, not clipped against the line's top edge. `lift`
    // shifts every member of the line down by the upward growth so intra-line
    // alignment (baseline deltas) is preserved unchanged.
    const placementsByLine: Placed[][] = lineWidths.map(() => []);
    for (const item of placed) placementsByLine[item.line]!.push(item);
    const lineY: number[] = [];
    const lineBaselines: number[] = [];
    let firstBaseline: number | undefined;
    let lastBaseline: number | undefined;
    let yAcc = 0;
    let baseline = 0;
    for (let li = 0; li < lineWidths.length; li += 1) {
      const top = managesFloatLines ? Math.max(yAcc, lineTops[li]!) : yAcc;
      const vertical = resolveLineVertical(li, top, placementsByLine[li]!, true);
      lineY.push(top + vertical.lift);
      baseline = vertical.baseline;
      lineBaselines.push(baseline);
      lineHeights[li] = vertical.height;
      yAcc = top + vertical.height;
      lastBaseline = lineBaselineForFlow(baseline, top, yAcc, centralBaseline);
      firstBaseline ??= lastBaseline;
    }

    // ---- emit fragments -----------------------------------------------------
    const out: Fragment[] = [];
    const offsetRelative = (fragment: Fragment): Fragment => {
      const style = activeStyleOf(fragment.node);
      if (readPosition(style) !== "relative") return fragment;
      const inset = readInsets(style, containingWidth, containingHeight);
      return offsetFragment(fragment, inset.left, inset.top);
    };
    const endpoints = new Map<Member, { first: number; last: number }>();
    if (inlineDecorations.size > 0) {
      for (const entry of placed) {
        if ((entry.member.kind !== "text" && entry.member.kind !== "atomic") || entry.member.wrapperNodeIds === undefined) continue;
        const previous = endpoints.get(entry.member);
        if (previous === undefined) endpoints.set(entry.member, { first: entry.line, last: entry.line });
        else previous.last = entry.line;
      }
    }
    function wrapInline(
      leaf: Fragment, wrappers: readonly NodeId[], occupant: Member, contents: readonly { line: number; rect: Rect }[],
    ): Fragment {
      let child = leaf;
      let rows = contents;
      for (let index = wrappers.length - 1; index >= 0; index -= 1) {
        const id = wrappers[index]!;
        const decoration = inlineDecorations.get(id);
        const start = decoration?.first === occupant ? endpoints.get(occupant)?.first : undefined;
        const end = decoration?.last === occupant ? endpoints.get(occupant)?.last : undefined;
        const metrics = index < wrappers.length - 1 && inlineChainAlign(wrappers.slice(0, index + 1)).kind === "baseline"
          ? wrapperMetrics(id) : undefined;
        const reuse = !decoration && !metrics && !flow?.firstLine && child === leaf && occupant.kind === "text";
        const inlineBoxes: InlineBoxes = reuse && leaf.inlineBoxes ? leaf.inlineBoxes : rows.map(({ line, rect }) => {
          const slice = (edges: Edges<Px>): Edges<Px> => ({
            ...edges,
            left: line === (decoration?.reversed ? end : start) ? edges.left : px(0),
            right: line === (decoration?.reversed ? start : end) ? edges.right : px(0),
          });
          const top = metrics === undefined ? rect.y : lineBaselines[line]! - metrics.ascent;
          const height = metrics === undefined ? rect.height : px(metrics.ascent + metrics.descent);
          const index = line + (flow?.firstLine ?? 0);
          if (!decoration) return { line: index, box: plainBoxAt(rect.x, px(top), rect.width, height) };
          const box = buildBoxAtOrigin(slice(decoration.margin), rect.width, height,
            slice(decoration.padding), slice(decoration.border));
          return { line: index, box: offsetBox(box, rect.x - box.contentBox.x, top - box.contentBox.y) };
        });
        const box = inlineBoxes.length === 1 ? inlineBoxes[0]!.box : inlineBoxes.map(row => row.box).reduce(unionBox);
        const nested = register(offsetFragment(child, -Number(box.marginBox.x), -Number(box.marginBox.y)));
        child = offsetRelative({ node: id, box, inlineBoxes, children: [nested] });
        if (index > 0) rows = inlineBoxes.map(({ box: row }, i) => ({
          line: rows[i]!.line, rect: { ...rows[i]!.rect, x: row.marginBox.x, width: row.marginBox.width },
        }));
      }
      return child;
    }
    // Whitespace-only members produce their zero boxes at their document order.
    for (const member of members) {
      if (member.kind === "empty") out.push(offsetRelative({ node: member.nodeId, box: collapsedSpaceBox, children: noLineChildren }));
    }
    // Group each text member's placed items by node so a member spanning several
    // lines emits ONE fragment (like `layoutInline`): the invariant is one
    // fragment per laid-out node (Req 3.4 / gBCR single-source), so multi-line
    // text cannot emit one fragment per line.
    const textGroups = new Map<NodeId, Placed[]>();
    for (const item of placed) {
      if (item.member.kind === "text") {
        const group = textGroups.get(item.member.nodeId);
        if (group) group.push(item);
        else textGroups.set(item.member.nodeId, [item]);
      }
    }
    interface DecorationRow {
      readonly line: number;
      readonly anchor: NodeId;
      left: number;
      right: number;
    }
    const rowsByOrigin = new Map<NodeId, Map<number, DecorationRow>>();
    const decorationStyles = new Map<NodeId, ComputedStyle | null>();
    const memberDecorations = new Map<TextMember, readonly NodeId[]>();
    for (const item of placed) {
      if (item.member.kind !== "text" || !item.glyphs?.length && !item.words?.length) continue;
      if (!containerDecorations.length && !item.member.wrapperNodeIds?.length) continue;
      let origins = memberDecorations.get(item.member);
      if (origins === undefined) {
        const wrappers = item.member.wrapperNodeIds ?? [];
        const candidates = !containerDecorations.length && wrappers.length === 1 ? wrappers :
          [...new Set([...containerDecorations, ...wrappers])];
        origins = candidates.filter(origin => {
          let style = decorationStyles.get(origin);
          if (style === undefined) {
            const computed = activeStyleOf(origin);
            style = typeof computed["textDecorationLine"] === "string" && computed["textDecorationLine"] !== "none" ? computed : null;
            decorationStyles.set(origin, style);
          }
          return style !== null;
        });
        memberDecorations.set(item.member, origins);
      }
      if (origins.length === 0) continue;
      let left = Infinity;
      let right = -Infinity;
      if (item.words) {
        for (const word of item.words) {
          if (!word.run) continue;
          let pen = 0;
          for (const glyph of word.run.glyphs) {
            const x = word.x + (pen + glyph.xOffset);
            left = Math.min(left, x);
            right = Math.max(right, x + glyph.advance);
            pen += glyph.advance;
          }
        }
      } else for (const glyph of item.glyphs!) {
        left = Math.min(left, Number(glyph.x));
        right = Math.max(right, Number(glyph.x) + Number(glyph.advance));
      }
      if (right <= left) continue;
      left += alignDeltaFor(item.line);
      right += alignDeltaFor(item.line);
      for (const origin of origins) {
        let rows = rowsByOrigin.get(origin);
        if (rows === undefined) {
          rows = new Map();
          rowsByOrigin.set(origin, rows);
        }
        const row = rows.get(item.line);
        if (row === undefined) rows.set(item.line, { line: item.line, anchor: item.member.nodeId, left, right });
        else {
          row.left = Math.min(row.left, left);
          row.right = Math.max(row.right, right);
        }
      }
    }
    const decorationMarks = new Map<NodeId, TextDecorationMark[]>();
    for (const [origin, lines] of rowsByOrigin) {
      const style = decorationStyles.get(origin)!;
      const rows = [...lines.values()].sort((a, b) => a.line - b.line);
      const width = rows.reduce((sum, row) => sum + row.right - row.left, 0);
      const box = inlineDecorations.get(origin);
      const padding = box === undefined ? 0 : Number(box.padding.left) + Number(box.padding.right) + Number(box.border.left) + Number(box.border.right);
      const size = Number(style.fontSize);
      const zoom = effectiveZoom(style);
      const inset = (basis: number) => textDecorationInsets(style["textDecorationInset"], basis, size, zoom);
      const clone = style["boxDecorationBreak"] === "clone";
      const [start, end] = inset(width + padding);
      const reversed = readDirection(style) === "rtl";
      let traversed = 0;
      for (const [index, row] of rows.entries()) {
        const rowWidth = row.right - row.left;
        const [cloneStart, cloneEnd] = clone ? inset(rowWidth + padding) : [0, 0];
        const lower = clone ? cloneStart : index === 0 ? start : Math.max(0, start - traversed);
        const upper = clone ? rowWidth - cloneEnd :
          rowWidth - (index === rows.length - 1 ? end : Math.max(0, end - (width - traversed - rowWidth)));
        traversed += rowWidth;
        if (upper <= lower) continue;
        const x = reversed ? row.right - upper : row.left + lower;
        const baseline = lineBaselines[row.line]!;
        const marks = decorationMarks.get(row.anchor) ?? [];
        appendMarks(marks, origin, style, x, baseline, upper - lower);
        decorationMarks.set(row.anchor, marks);
      }
    }
    for (const item of placed) {
      const lineYTop = lineY[item.line]!;
      if (item.member.kind === "text") {
        const group = textGroups.get(item.member.nodeId)!;
        if (group[0] !== item) continue;
        const first = group[0]!;
        const firstLineY = lineY[first.line]!;
        const last = group[group.length - 1]!;
        const lastLine = last.line;
        const wrappers = item.member.wrapperNodeIds ?? [];
        // Box: starts at the first item's in-line x (plus its line's align
        // shift); spans from the first line's top to the last line's bottom.
        const anchor = wrappers.length > 0 ? group.reduce((left, placement) => Math.min(left,
          placement.x + (placement.inlineInset ?? 0) + alignDeltaFor(placement.line) - alignDeltaFor(first.line)), Infinity) : first.x;
        const boxX = anchor + alignDeltaFor(first.line);
        const boxY = textAlignedY.get(first) ?? firstLineY;
        // Glyphs are relative to the box origin: each glyph's x is shifted back
        // by the first item's x (plus any per-line align delta difference), and
        // its y is shifted up to the first line's top.
        const glyphs: LaidGlyph[] | undefined = deferSpans ? undefined : [];
        const spans: WrappedLine[] | undefined = deferSpans ? [] : undefined;
        const ranges: TextRangeBox[] | undefined = textRangeGeometry && !deferSpans ? [] : undefined;
        const rows = wrappers.length === 0 ? undefined : new Map<number, Rect>();
        let maxRight = 0;
        let lineLeft = Number.POSITIVE_INFINITY;
        let lineRight = Number.NEGATIVE_INFINITY;
        let sawFirstLine = false;
        for (const gItem of group) {
          const dY = (textAlignedY.get(gItem) ?? lineY[gItem.line]!) - boxY + (glyphBaselineShifts.get(gItem) ?? 0);
          const dX = alignDeltaFor(gItem.line) - alignDeltaFor(first.line);
          if (gItem.ranges !== undefined && ranges !== undefined) {
            if (dX === anchor && dY === 0) {
              for (const range of gItem.ranges) ranges.push(range);
            } else {
              for (const range of gItem.ranges) ranges.push({
                start: range.start, end: range.end, line: range.line, reverse: range.reverse,
                rect: { x: px(range.rect.x - anchor + dX), y: px(range.rect.y + dY),
                  width: range.rect.width, height: range.rect.height },
              });
            }
          }
          let itemRight = gItem.x + dX + (gItem.bidi?.whitespace ? gItem.bidi.width : 0);
          if (gItem.words && spans) {
            const y = (gItem.member as TextMember).leading;
            spans.push({ index: gItem.line, delta: dX, words: gItem.words, y, shift: dY, top: y + dY });
            for (const word of gItem.words) {
              if (!word.run) continue;
              let pen = 0;
              for (const g of word.run.glyphs) {
                itemRight = Math.max(itemRight, word.x + (pen + g.xOffset) + dX + g.advance);
                pen += g.advance;
              }
            }
          } else if (glyphs) for (const g of gItem.glyphs ?? []) {
            const gx = Number(g.x) - anchor + dX;
            glyphs.push(gx === g.x && dY === 0 ? g : { ...g, x: px(gx), y: px(Number(g.y) + dY) });
            // The member's box spans ITS OWN ink, not the whole line's right
            // edge — an inline wrapper's background must not cover later
            // sibling text on the same line.
            itemRight = Math.max(itemRight, Number(g.x) + dX + Number(g.advance));
            if (gItem.line === 0) {
              sawFirstLine = true;
              lineLeft = Math.min(lineLeft, gx);
              lineRight = Math.max(lineRight, gx + Number(g.advance));
            }
          }
          maxRight = Math.max(maxRight, itemRight);
          if (rows !== undefined) {
            const member = gItem.member as TextMember;
            const start = gItem.x + (gItem.inlineInset ?? 0) + alignDeltaFor(gItem.line);
            const top = boxY + dY + member.leading;
            const height = member.descent === undefined ? member.lineHeight : member.ascent + member.descent;
            const rect = makeRect(px(start), px(top), px(Math.max(0, itemRight + alignDeltaFor(first.line) - start)), px(height));
            rows.set(gItem.line, unionRect(rows.get(gItem.line) ?? null, rect)!);
          }
        }
        const width = px(Math.max(0, maxRight - anchor));
        const height = px(lineY[lastLine]! + lineHeights[lastLine]! - firstLineY);
        const box = plainBoxAt(px(boxX), px(boxY), width, height);
        const firstText = first.member as TextMember;
        const ascentEm = firstText.ascentEm;
        const textRun = {
          fontSize: firstText.font.fontSize,
          ...(ascentEm === undefined ? {} : { ascentEm }),
          fontWeight: firstText.font.fontWeight ?? 400,
          ...(synthesizeBoldAllowed(firstText.font.css) ? {} : { synthesizeBold: false }),
          ...(synthesizeStyleAllowed(firstText.font.css) ? {} : { synthesizeStyle: false }),
          ...(glyphs ? { glyphs } : {}),
          ...(ranges === undefined ? {} : { ranges: new TextRangeGeometry(ranges) }),
          ...(letterFrame !== undefined && letterFrame.nodeId === firstText.nodeId
            ? {
                letterBorder: {
                  x: px(letterFrame.x - first.x),
                  y: px(letterFrame.y + (lineY[first.line]! - firstLineY)),
                  width: px(letterFrame.width),
                  height: px(letterFrame.height),
                  top: letterBorderSide(letterFrame.top),
                  right: letterBorderSide(letterFrame.right),
                  bottom: letterBorderSide(letterFrame.bottom),
                  left: letterBorderSide(letterFrame.left),
                },
              }
            : {}),
          ...(letterFill !== undefined && letterFill.nodeId === firstText.nodeId
            ? {
                letterBackground: {
                  x: px(letterFill.x - first.x),
                  y: px(letterFill.y + (lineY[first.line]! - firstLineY)),
                  width: px(letterFill.width),
                  height: px(letterFill.height),
                  color: letterFill.color,
                },
              }
            : {}),
          ...(letterImageFrame !== undefined && letterImageFrame.nodeId === firstText.nodeId
            ? {
                letterImage: {
                  x: px(letterImageFrame.x - first.x),
                  y: px(letterImageFrame.y + (lineY[first.line]! - firstLineY)),
                  width: px(letterImageFrame.width),
                  height: px(letterImageFrame.height),
                  originX: px(letterImageFrame.originX - first.x),
                  originY: px(letterImageFrame.originY + (lineY[first.line]! - firstLineY)),
                  originWidth: px(letterImageFrame.originWidth),
                  originHeight: px(letterImageFrame.originHeight),
                  image: letterImageFrame.image,
                  repeat: letterImageFrame.repeat,
                  size: letterImageFrame.size,
                  position: letterImageFrame.position,
                },
              }
            : {}),
          ...(firstLineBackground !== undefined &&
          firstLineBackground.a > 0 &&
          sawFirstLine &&
          lineRight > lineLeft
            ? {
                lineBackground: {
                  x: px(lineLeft),
                  y: px(lineY[0]! - firstLineY),
                  width: px(lineRight - lineLeft),
                  height: px(lineHeights[0]!),
                  color: firstLineBackground,
                },
              }
            : {}),
          ...(firstLineImage !== undefined && sawFirstLine && lineRight > lineLeft
            ? {
                lineImage: {
                  x: px(lineLeft),
                  y: px(lineY[0]! - firstLineY),
                  width: px(lineRight - lineLeft),
                  height: px(lineHeights[0]!),
                  originX: px(lineLeft),
                  originY: px(lineY[0]! - firstLineY),
                  originWidth: px(lineRight - lineLeft),
                  originHeight: px(lineHeights[0]!),
                  image: firstLineImage.image,
                  repeat: firstLineImage.repeat,
                  size: firstLineImage.size,
                  position: firstLineImage.position,
                },
              }
            : {}),
          ...(() => {
            const dy = lineY[first.line]! - firstLineY;
            const marks: TextDecorationMark[] = letterDecorations
              .filter((mark) => mark.nodeId === firstText.nodeId)
              .map((mark) => ({
                x: px(mark.x - first.x),
                y: px(mark.y + dy),
                width: px(mark.width),
                color: mark.color,
                line: mark.line,
              }));
            if (firstLineDecoration !== undefined && sawFirstLine && lineRight > lineLeft) {
              const size = Number(firstText.font.fontSize);
              marks.push({
                x: px(lineLeft),
                y: px(lineY[0]! - firstLineY + decorationY(firstLineDecoration.line, 0, size)),
                width: px(lineRight - lineLeft),
                color: firstLineDecoration.color ?? { r: 0, g: 0, b: 0, a: 1 },
                line: firstLineDecoration.line,
              });
            }
            for (const mark of decorationMarks.get(firstText.nodeId) ?? []) {
              marks.push(boxX || boxY ? { ...mark, x: px(mark.x - boxX), y: px(mark.y - boxY) } : mark);
            }
            return marks.length === 0 ? {} : { decorations: marks };
          })(),
        } as TextRun;
        if (spans) {
          storeWrappedLine(textRun, spans, anchor, firstText.ascent + (firstText.descent ?? firstText.font.fontSize * 0.2));
        }
        if (!rows?.size) {
          out.push({ node: firstText.nodeId, box, children: noLineChildren, text: textRun });
        } else {
          const contents: { line: number; rect: Rect }[] = new Array(rows.size);
          const inlineBoxes: { line: number; box: BoxGeometry }[] = new Array(rows.size);
          let index = 0;
          for (const [line, rect] of rows) {
            contents[index] = { line, rect };
            inlineBoxes[index++] = { line, box: rect.x === box.x && rect.y === box.y &&
              rect.width === box.width && rect.height === box.height ? box : plainBoxAt(rect.x, rect.y, rect.width, rect.height) };
          }
          const leaf = { node: firstText.nodeId, box, children: noLineChildren, text: textRun, inlineBoxes };
          out.push(wrapInline(leaf, wrappers, first.member, contents));
        }
      } else if (item.member.kind === "break") {
        const x = item.x + alignDeltaFor(item.line);
        const above = item.naturalBounds?.above ?? 0;
        const height = above + (item.naturalBounds?.below ?? 0);
        const box = buildBoxAtOrigin(ZERO_MARGIN, px(0), px(height));
        const y = lineBaselines[item.line]! - above;
        const fragment = offsetRelative(offsetFragment({ node: item.member.nodeId, box, children: [] }, x, y));
        const wrappers = item.member.wrapperNodeIds ?? [];
        out.push(wrapInline(fragment, wrappers, item.member, [{ line: item.line, rect: makeRect(px(x), px(y), px(0), px(height)) }]));
      } else if (item.member.kind === "atomic") {
        const dx = item.x + (item.inlineInset ?? 0) + alignDeltaFor(item.line);
        const frag = offsetRelative(offsetFragment(item.member.frag, dx, atomicAlignedY.get(item) ?? lineYTop));
        const wrappers = item.member.wrapperNodeIds ?? [];
        const innermost = wrappers.at(-1);
        if (innermost === undefined) out.push(frag);
        else {
          const { ascent, descent } = wrapperMetrics(innermost);
          const rect = makeRect(frag.box.marginBox.x, px(lineBaselines[item.line]! - ascent), frag.box.marginBox.width, px(ascent + descent));
          out.push(wrapInline(frag, wrappers, item.member, [{ line: item.line, rect }]));
        }
      }
      // "empty" members never reach `placed` (no line, no geometry).
    }
    return {
      fragments: mergeInlineFragments(out), height: yAcc,
      ...(flow === undefined ? {} : { lineCount: lineWidths.length }),
      ...(firstBaseline === undefined ? {} : { firstBaseline, baseline: lastBaseline! }),
      ...(inlineSize === undefined ? {} : { inlineSize }),
    };
  }

  function layoutInline(
    node: DomNode,
    containingWidth: Px,
    containerStyle?: ComputedStyle,
    narrowLine?: (localY: number) => { x0: number; x1: number },
    style = activeStyleOf(node.id),
    collectRanges = textRangeGeometry,
  ): Fragment {
    const fontSize = style.fontSize;
    const language = languageOf(node);
    const originalText = node.text ?? "";
    const content = transformTextFor(originalText, style, language);
    const font = shapingFont(style, language);

    const whiteSpace = readWhiteSpace(style);
    // Paragraph bidi context (RFC 0023): the container's `unicode-bidi` wraps
    // the text in explicit-format codes (bidi-override/isolate-override);
    const ubidi =
      containerStyle === undefined ? "normal" : unicodeBidiKeyword(containerStyle);
    const wrap =
      containerStyle === undefined ? null : containerBidiWrap(containerStyle, ubidi);
    const baseOverride: "ltr" | "rtl" | undefined =
      ubidi === "plaintext" ? undefined : font.direction;
    const normalized = textForBidi(content, whiteSpace);
    const { units, trailingBreaks } = logicalTokens(
      normalized,
      baseOverride,
      whiteSpace,
      wrap,
      breakOptionsOf(style, language),
      ubidi === "plaintext" ? font.direction : undefined,
    );
    const unitSources = collectRanges && node.id >= 0 && content.length === originalText.length
      ? textUnitSources(normalized, units).sources : undefined;
    if (!units.length && !trailingBreaks) return { node: node.id, box: collapsedSpaceBox, children: noLineChildren };

    const fontMetrics = shaper.fontMetrics?.(font);
    const natural = usesNormalLineHeight(style) ? fontLineBounds(fontMetrics, fontSize) : undefined;
    const lineHeight = natural === undefined ? readLineHeight(style, fontSize) : natural.above + natural.below;
    const lineTops = [0];
    const topOfLine = (line: number): number =>
      lineTops[line] ?? lineTops.at(-1)! + (line - lineTops.length + 1) * lineHeight;
    const letterSpacing = readSpacing(style["letterSpacing"]);
    const wordSpacing = readSpacing(style["wordSpacing"]);
    const spaceAdvance = units.length === 1 && !units[0]!.whitespace && !units[0]!.spaceBefore
      ? 0 : wordAdvance(shaper, " ", font, 0) + wordSpacing;

    // `overflow-wrap: break-word` splits a word mid-way ONLY when it cannot
    // fit on a line by itself (the `canBreakWord` path in the wrap loop).
    // `break-all` / `anywhere` arrived pre-split per character from
    // `breakUnits` — each char unit is already its own breakable word.
    const overflowWrap = typeof style["overflowWrap"] === "string" ? style["overflowWrap"] : "normal";
    const canBreakWord = overflowWrap === "break-word" || overflowWrap === "anywhere";
    const hyphenAdvance = units.some(unit => unit.shyAfter) ? wordAdvance(shaper, "-", font, letterSpacing) : 0;
    // Shape every break unit ONCE: the packer, the balance simulation and the
    // glyph placer all need the same advance.
    const clamp = readLineClamp(containerStyle ?? style);
    let measured = options?.deferGlyphs && !clamp && !canBreakWord && !letterSpacing &&
      font.textOrientation === undefined && whiteSpace === "normal" && readTextAlign(style) !== "justify" &&
      (containerStyle ?? style)["textOverflow"] !== "ellipsis" && dom.nodes.get(node.id)?.tag !== "textarea" &&
      units.every(unit => unit.level === 0 && unit.baseLevel === 0 && !unit.autoHyphen && !unit.shyAfter &&
        !unit.whitespace && !unit.isolate && unit.text.length > 0)
      ? new Array<ShapedRun>(units.length) : undefined;
    const wordAdvances = units.map((unit, index) => {
      if (!measured) return unit.isolate !== undefined ? 0
        : unit.whitespace ? spaceAdvance : wordAdvance(shaper, unit.text, font, letterSpacing, unit.level);
      const run = shapeLineCached(shaper, unit.text, font, "ltr", runScriptTag(unit.text));
      if (unitSources && (run.glyphs.length !== unit.text.length || run.glyphs.some((g, i) => g.cluster !== i))) measured = undefined;
      else measured[index] = run;
      return run.advance;
    });
    const wrapped: WrappedLine[] | undefined = measured ? [] : undefined;

    const textWrap = readTextWrap(style);
    const wraps = whiteSpaceWraps(style);

    // Greedy line breaking: accumulate the per-line advances AND position each
    // glyph. Glyph positions are relative to the fragment's content-box origin
    // (x from 0 per line, y = lineIndex × lineHeight); the fragment's own offset
    // — including any `text-align` delta below — carries them into place, so the
    // box geometry stays exactly as before (zero regression) while paint now has
    // real glyphs to draw.
    // RFC 0003: `narrowLine` gives each line's free interval after float
    // intrusion; pen positions are ABSOLUTE inside it (x0-aware).
    const spanFor = (li: number): { x0: number; x1: number } => {
      const span =
        narrowLine === undefined
          ? { x0: 0, x1: Number(containingWidth) }
          : narrowLine(topOfLine(li));
      // `text-indent` (CSS Text §3.6): the FIRST formatted line retreats from
      // the start edge (negative indents may push it before the box edge).
      if (li !== 0 || textIndent === 0) return span;
      return indentRtl
        ? { x0: span.x0, x1: span.x1 - textIndent }
        : { x0: span.x0 + textIndent, x1: span.x1 };
    };
    // `text-indent` is a block-container property (inherited): the enclosing
    // block's value wins over the text node's own, like `text-overflow`.
    const indentSource = containerStyle ?? style;
    const textIndent = readTextIndent(indentSource, Number(containingWidth));
    const indentRtl = indentSource["direction"] === "rtl";

    /**
     * Dry-run of the greedy packer: the same word units, spaces and soft-hyphen
     * breaks, without glyph placement. Returns each line's pen advance and word
     * count. Only `text-wrap: balance` / `pretty` use it — to search for a width
     * cap before the one real placement pass.
     */
    const simulateLines = (cap: number | null): { widths: number[]; words: number[] } => {
      const widths: number[] = [];
      const wordsPerLine: number[] = [];
      const spanAt = (li: number): { x0: number; x1: number } => {
        const span = spanFor(li);
        if (cap === null) return span;
        return { x0: span.x0, x1: Math.min(span.x1, span.x0 + cap) };
      };
      let current = 0;
      let hasContent = false;
      let li = 0;
      let onLine = 0;
      const closeLine = (advance: number): void => {
        widths.push(advance);
        wordsPerLine.push(onLine);
        onLine = 0;
      };
      for (let wi = 0; wi < units.length; wi += 1) {
        const adv = wordAdvances[wi]!;
        const span = spanAt(li);
        if (!hasContent) {
          current = span.x0 + adv;
          hasContent = true;
          onLine = 1;
          continue;
        }
        const gap = units[wi]!.spaceBefore ? spaceAdvance : 0;
        const tentative = current + gap + adv;
        if (wraps && exceedsLineExtent(tentative, span.x1)) {
          if (units[wi - 1]?.shyAfter) current += hyphenAdvance;
          closeLine(current);
          li += 1;
          current = spanAt(li).x0 + adv;
          onLine = 1;
        } else {
          current = tentative;
          onLine += 1;
        }
      }
      closeLine(current);
      return { widths, words: wordsPerLine };
    };

    // `text-wrap: balance` / `pretty` (CSS Text §5.2): pick a per-line width cap
    // that keeps the greedy line count while narrowing the widest line.
    // `pretty` only intervenes for a one-word last line (an orphan), and keeps
    // the new cap only when the last line gains a second word. Both styles are
    // bounded to short blocks, as UAs bound them.
    //
    // Honest bounds: this runs on the single-text-run packer (a block whose
    // inline content is one text node — the shape almost every heading uses).
    // Blocks with inline children keep the greedy run packer, and mid-word
    // breaking (`overflow-wrap: break-word`) is left greedy because the
    // simulation does not model character splitting. Float-narrowed intervals
    // ARE modelled (`spanFor` is the packer's own function).
    let wrapCap: number | null = null;
    let balanceAllowed =
      wraps &&
      (textWrap === "balance" || textWrap === "pretty") &&
      !trailingBreaks && units.length > 1 &&
      !units.some(unit => unit.hardBreaksBefore || unit.whitespace || unit.isolate !== undefined);
    if (balanceAllowed && canBreakWord) {
      // Mid-word breaking is the one behaviour the simulation does not mirror,
      // so leave greedy layout when a narrow line could trigger it.
      let narrowestSpan = Number(containingWidth);
      for (let li = 0; li < 16; li += 1) {
        const span = spanFor(li);
        narrowestSpan = Math.min(narrowestSpan, span.x1 - span.x0);
      }
      balanceAllowed = !wordAdvances.some((a) => a > narrowestSpan);
    }
    if (balanceAllowed) {
      const natural = simulateLines(null);
      const count = natural.widths.length;
      const limit = textWrap === "balance" ? 6 : 10;
      const orphan = natural.words[natural.words.length - 1] === 1;
      if (count >= 2 && count <= limit && (textWrap === "balance" || orphan)) {
        const widestWord = wordAdvances.reduce((max, a) => Math.max(max, a), 0);
        let lo = widestWord;
        let hi = Math.max(Number(containingWidth), widestWord);
        for (let iter = 0; iter < 18; iter += 1) {
          const mid = (lo + hi) / 2;
          if (simulateLines(mid).widths.length <= count) hi = mid;
          else lo = mid;
        }
        const balanced = simulateLines(hi);
        const balancedLast = balanced.words[balanced.words.length - 1] ?? 0;
        if (balanced.widths.length === count && (textWrap !== "pretty" || balancedLast >= 2)) {
          wrapCap = hi;
        }
      }
    }
    /** The line's free interval, narrowed by the chosen `text-wrap` cap. */
    const wrapSpan = (li: number): { x0: number; x1: number } => {
      const span = spanFor(li);
      return wrapCap === null ? span : { x0: span.x0, x1: Math.min(span.x1, span.x0 + wrapCap) };
    };

    const glyphs: LaidGlyph[] = [];
    type PositionedTextRange = TextRangeBox & { readonly firstGlyph: number };
    const rangeGeometry: PositionedTextRange[] | undefined = unitSources === undefined ? undefined : [];
    const textareaBreaks = rangeGeometry !== undefined && dom.nodes.get(node.id)?.tag === "textarea"
      ? Array.from(originalText.matchAll(/\n/g), (match) => match.index) : undefined;
    let textareaBreak = 0;
    let textareaLineStart = 0;
    const { ascent: simpleAscent, ascentEm, descent: simpleDescent, round } = verticalFontMetrics(font, fontMetrics);
    const simpleHalfLeading = halfLeadingOf(lineHeight, simpleAscent, simpleDescent, round);
    const placeWord = (word: string, startX: number, lineIndex: number, level?: number, collect = false) => {
      const shaped = shapeWordUnits(shaper, word, font, letterSpacing, level, collect);
      for (const g of shaped.glyphs) {
        glyphs.push({
          glyphId: g.glyphId,
          faceIndex: g.faceIndex,
          x: px(startX + g.dx),
          y: px(topOfLine(lineIndex) + simpleHalfLeading + g.dy),
          advance: px(g.advance),
          ...glyphPlacement(g),
        });
      }
      return shaped.textAdvances;
    };

    const lineWidths: number[] = [];
    // Track the glyph index range and word count per line so `text-align:
    // justify` can stretch inter-word gaps afterward.
    interface LineRange {
      readonly start: number; // first glyph index on the line.
      readonly end: number; // one-past the last glyph index on the line.
      readonly wordCount: number;
      readonly rtl: boolean;
      readonly baseline: number;
    }
    const lineRanges: LineRange[] = [];
    interface InlineWord extends BidiLineItem {
      readonly run?: ShapedRun;
      readonly text: string;
      readonly source?: TextSourceSpan;
    }
    const line: InlineWord[] = [];
    const pendingBoundaries: BidiBreakUnit[] = [];
    let current = wrapSpan(0).x0;
    let lineIndex = 0;
    let lineStartGlyph = 0;
    let lineWordCount = 0;
    let lineHasContent = false;
    const append = (text: string, width: number, item: Omit<BidiLineItem, "width">, source?: TextSourceSpan, run?: ShapedRun): void => {
      line.push({ level: item.level, baseLevel: item.baseLevel, text, width, ...(run ? { run } : {}),
        ...(item.whitespace ? { whitespace: true } : {}),
        ...(item.hangs ? { hangs: true } : {}), ...(source === undefined ? {} : { source }) });
      current += width;
    };
    const flushBoundaries = (): void => {
      for (const boundary of pendingBoundaries) append("", 0, boundary);
      pendingBoundaries.length = 0;
    };
    const closeLine = (): void => {
      const result = finishBidiLine(line);
      let x = wrapSpan(lineIndex).x0 - result.startShift;
      const height = simpleAscent + (simpleDescent ?? Number(fontSize) * 0.2);
      if (line.length === 0 && textareaBreaks !== undefined) {
        rangeGeometry?.push({ start: textareaLineStart, end: textareaLineStart, line: lineIndex,
          reverse: false, firstGlyph: glyphs.length, rect: { x: px(x), y: px(0), width: px(0), height: px(height) } });
      }
      const deferredWords: WrappedWord[] | undefined = wrapped ? [] : undefined;
      let previousGlyph: ShapedGlyph | undefined;
      let bounds = natural;
      for (const item of line) {
        if (deferredWords) {
          deferredWords.push({ x, width: item.width, run: item.run, source: item.source });
          if (bounds && item.run && shaper.glyphLineMetrics) {
            for (const g of item.run.glyphs) {
              if (previousGlyph?.faceIndex === g.faceIndex && previousGlyph.variations === g.variations) continue;
              previousGlyph = g;
              const actual = glyphBoundsFor(g.faceIndex, g.variations, fontSize);
              if (actual && (actual.above > bounds.above || actual.below > bounds.below)) {
                bounds = { above: Math.max(bounds.above, actual.above), below: Math.max(bounds.below, actual.below) };
              }
            }
          }
          x += item.width;
          continue;
        }
        const firstGlyph = glyphs.length;
        const source = item.source;
        const advances = item.text === "" ? undefined : placeWord(item.text, x, lineIndex, item.level, source !== undefined);
        if (source !== undefined && rangeGeometry !== undefined) {
          if (item.text === "" && item.width > 0) {
            rangeGeometry.push({
              ...source, line: lineIndex, reverse: item.level % 2 !== 0, firstGlyph,
              rect: { x: px(x), y: px(0), width: px(item.width), height: px(height) },
            });
          }
          for (const part of advances ?? []) {
            rangeGeometry.push({
              start: source.start + part.start, end: source.start + part.end, line: lineIndex, reverse: part.reverse, firstGlyph,
              rect: { x: px(x + part.x), y: px(0), width: px(part.width), height: px(height) },
            });
          }
        }
        x += item.width;
      }
      const lineTop = topOfLine(lineIndex);
      if (natural && !wrapped) bounds = naturalLineBounds(font, natural, glyphs, lineStartGlyph);
      const baselineOffset = bounds?.above ?? simpleAscent + simpleHalfLeading;
      const shift = baselineOffset - simpleAscent - simpleHalfLeading;
      if (deferredWords) wrapped!.push({ delta: 0, words: deferredWords, y: lineTop + simpleHalfLeading, shift,
        top: lineTop + baselineOffset - simpleAscent });
      if (shift !== 0) {
        for (let index = lineStartGlyph; index < glyphs.length; index += 1) {
          const glyph = glyphs[index]!;
          glyphs[index] = { ...glyph, y: px(glyph.y + shift) };
        }
      }
      lineTops.push(lineTop + (bounds === undefined ? lineHeight : bounds.above + bounds.below));
      lineWidths.push(line.length === 0 ? 0 : current - result.hangingWidth);
      lineRanges.push({
        start: lineStartGlyph, end: glyphs.length, wordCount: lineWordCount,
        rtl: ubidi === "plaintext" && line[0] !== undefined ? line[0].baseLevel % 2 === 1 : readDirection(style) === "rtl",
        baseline: lineTop + baselineOffset,
      });
      lineStartGlyph = glyphs.length;
      lineWordCount = 0;
      lineHasContent = false;
      line.length = 0;
      lineIndex += 1;
      current = wrapSpan(lineIndex).x0;
    };
    const closeHardLines = (count: number): void => {
      for (let index = 0; index < count; index += 1) {
        closeLine();
        const offset = textareaBreaks?.[textareaBreak++];
        if (offset !== undefined) textareaLineStart = offset + 1;
      }
    };
    for (let wi = 0; wi < units.length; wi++) {
      let unit = units[wi]!;
      let source = unitSources?.[wi];
      if (unit.hardBreaksBefore) closeHardLines(unit.hardBreaksBefore);
      if (unit.isolate !== undefined) {
        if (unit.isolate === "open" || pendingBoundaries.length > 0) pendingBoundaries.push(unit);
        else append("", 0, unit);
        continue;
      }
      if (unit.whitespace) {
        let advance = preservedSpaceAdvance(unit.text, spaceAdvance, current - wrapSpan(lineIndex).x0);
        if (wraps && !unit.hangs && lineHasContent && current + advance > wrapSpan(lineIndex).x1 + 0.01) {
          closeLine();
          advance = preservedSpaceAdvance(unit.text, spaceAdvance, 0);
        }
        flushBoundaries();
        append("", advance, unit, source);
        lineHasContent = true;
        continue;
      }

      let advance = wordAdvances[wi]!;
      let gap = unit.spaceBefore && lineHasContent ? spaceAdvance : 0;
      if (unit.autoHyphen) {
        const whole = unbrokenWord(units, wi, unit.text);
        const width = wordAdvance(shaper, whole.text, font, letterSpacing, unit.level);
        if (!wraps || current + gap + width <= wrapSpan(lineIndex).x1 + 0.01) {
          wi = whole.last;
          const tail = units[wi]!;
          if (source) source = { ...source, end: unitSources?.[wi]?.end ?? source.end };
          unit = { ...unit, text: whole.text, shyAfter: tail.shyAfter };
          advance = width;
        }
      }
      if (wraps && lineHasContent && current + gap + advance > wrapSpan(lineIndex).x1 + 0.01) {
        const previous = units[wi - 1];
        if (previous?.shyAfter === true) append("-", hyphenAdvance, previous);
        closeLine();
        gap = 0;
      }
      if (gap !== 0) {
        append("", gap, { level: unit.spaceLevel, baseLevel: unit.baseLevel, whitespace: true }, source?.space);
      }
      flushBoundaries();

      const span = wrapSpan(lineIndex);
      if (wraps && canBreakWord && !lineHasContent && advance > span.x1 - span.x0 + 0.01) {
        let offset = source?.start;
        for (const ch of graphemeSegments(unit.text)) {
          const width = wordAdvance(shaper, ch, font, letterSpacing, unit.level);
          if (lineHasContent && current + width > wrapSpan(lineIndex).x1 + 0.01) closeLine();
          append(ch, width, unit, offset === undefined ? undefined : { start: offset, end: offset + ch.length });
          if (offset !== undefined) offset += ch.length;
          lineWordCount += 1;
          lineHasContent = true;
        }
      } else {
        append(unit.text, advance, unit, source, measured?.[wi]);
        lineWordCount += 1;
        lineHasContent = true;
      }
    }
    closeHardLines(trailingBreaks);
    closeLine();

    if (clamp > 0 && lineWidths.length > clamp) {
      lineWidths.length = clamp;
      lineRanges.length = clamp;
      const last = lineRanges[clamp - 1]!;
      const span = wrapSpan(clamp - 1);
      const marker = shapeWordUnits(shaper, "\u2026", font, 0);
      const limit = Math.max(span.x0, span.x1 - marker.advance);
      const overflowIndex = glyphs.slice(last.start, last.end).findIndex((glyph) => glyph.x + glyph.advance > limit);
      glyphs.length = overflowIndex === -1 ? last.end : last.start + overflowIndex;
      const tail = glyphs[glyphs.length - 1];
      const x = Math.max(span.x0, Math.min(limit, glyphs.length > last.start && tail !== undefined ? tail.x + tail.advance : span.x0));
      const markerStart = glyphs.length;
      placeWord("\u2026", x, clamp - 1);
      const shift = last.baseline - topOfLine(clamp - 1) - simpleAscent - simpleHalfLeading;
      for (let index = markerStart; shift !== 0 && index < glyphs.length; index += 1) {
        const glyph = glyphs[index]!;
        glyphs[index] = { ...glyph, y: px(glyph.y + shift) };
      }
      lineRanges[clamp - 1] = { ...last, end: glyphs.length };
      lineWidths[clamp - 1] = x + marker.advance;
    }
    const lineCount = lineWidths.length; // ≥ 1 here.
    const contentHeight = px(topOfLine(lineCount));
    // `lineWidths` are ABSOLUTE right edges (pen positions include the line's
    // narrowed x0), so `widestLine` is the furthest right any line reached.
    const widestLine = lineWidths.reduce((max, w) => (w > max ? w : max), 0);
    // `text-align: justify` stretches the inter-word gaps of every line EXCEPT
    // the last so the line fills its own (possibly float-narrowed) free
    // interval. We keep the natural layout for the last line (and for
    // single-word lines, which have no gap to stretch).
    const justify = readTextAlign(style) === "justify" && wraps;
    const justification = rangeGeometry !== undefined && justify ? new Map<number, number>() : undefined;
    if (justify) {
      for (let li = 0; li < lineCount - 1; li += 1) {
        const range = lineRanges[li]!;
        if (range.wordCount < 2) {
          continue; // no inter-word gap to distribute.
        }
        const slack = Math.max(0, spanFor(li).x1 - lineWidths[li]!);
        if (slack <= 0) {
          continue; // already flush.
        }
        const extraPerGap = slack / (range.wordCount - 1);
        // The glyph stream placed words in DOM order; word boundaries are the
        // glyph positions where a new word began (a word's first glyph). We walk
        // the line's glyphs left to right and accumulate the cumulative stretch
        // at each detected word start.
        let wordOnLine = 0;
        for (let gi = range.start; gi < range.end; gi += 1) {
          const g = glyphs[gi]!;
          // A word starts at the line's x0 OR when the previous glyph's
          // right edge left a space-sized gap (the natural word boundary the
          // placer introduced). Detect the gap: previous glyph advance + its x
          // is less than this glyph's x by roughly spaceAdvance.
          if (gi > range.start) {
            const prev = glyphs[gi - 1]!;
            const gap = Number(g.x) - (Number(prev.x) + Number(prev.advance));
            if (gap >= spaceAdvance * 0.5) {
              wordOnLine += 1;
            }
          }
          const shift = extraPerGap * wordOnLine;
          glyphs[gi] = { ...g, x: px(Number(g.x) + shift) };
          justification?.set(gi, shift);
        }
      }
    }
    // `text-align` shifts each line's content inside ITS OWN free interval
    // (floats may narrow different lines differently): `right`/`end` take all
    // the interval's slack, `center` half, `start`/`left`/`justify` none. The
    // fragment box then spans from the first line's shifted left edge to the
    // widest shifted right edge — under no narrowing this is byte-for-byte the
    // historical single `alignDelta` box shift.
    const deltas: number[] = lineWidths.map((w, li) => {
      const span = spanFor(li);
      const used = Math.max(0, w - span.x0);
      const available = span.x1 - span.x0;
      const range = lineRanges[li]!;
      if (justify && li < lineCount - 1 && range.wordCount >= 2 && available > used) return 0;
      return textAlignOffset(
        readTextAlign(style),
        px(available),
        px(used),
        range.rtl,
      );
    });
    for (let li = 0; li < lineCount; li += 1) {
      const range = lineRanges[li]!;
      const shift = deltas[li]!;
      if (wrapped && li < wrapped.length) {
        wrapped[li]!.delta = shift;
        continue;
      }
      if (shift === 0) {
        continue;
      }
      for (let gi = range.start; gi < range.end; gi += 1) {
        const g = glyphs[gi]!;
        glyphs[gi] = { ...g, x: px(Number(g.x) + shift) };
      }
    }
    const boxX = spanFor(0).x0 + deltas[0]!;
    const maxRight = lineWidths.reduce((max, w, li) => Math.max(max, w + deltas[li]!), 0);
    // A wrapping run is clamped to the containing width (its lines fit by
    // construction); a non-wrapping (`nowrap`/`pre`) run keeps its full width,
    // which may OVERFLOW the container (the overflow is then clipped/visible per
    // `overflow`). Default `normal` wraps ⇒ the clamp is unchanged.
    const contentWidth = px(
      Math.max(0, (wraps ? Math.min(Number(containingWidth), maxRight) : maxRight) - boxX),
    );
    // `text-overflow: ellipsis` (with `overflow` clipping on the box): a SINGLE
    // line whose natural width exceeds the content width is truncated to fit and
    // an ellipsis glyph ("…" U+2026) is appended. Multi-line wrapping runs keep
    // their full content (ellipsis applies to the clipped overflow of a line box,
    // not to wrapping). The caller's box clips whatever remains.
    let ellipsisedGlyphs = glyphs;
    // `text-overflow: ellipsis` is a NON-inherited property of the BLOCK
    // container, so when this text run was reached via a block's inline run, the
    // container's value wins over the text node's own (inherited) value.
    const textOverflowSource = containerStyle ?? style;
    const textOverflow =
      typeof textOverflowSource["textOverflow"] === "string" ? textOverflowSource["textOverflow"] : "clip";
    if (
      !wraps &&
      widestLine > spanFor(0).x1 &&
      textOverflow === "ellipsis"
    ) {
      const ellipsisAdvance = wordAdvance(shaper, "\u2026", font, 0);
      const budget = Math.max(0, spanFor(0).x1 - ellipsisAdvance);
      const kept: LaidGlyph[] = [];
      for (const g of glyphs) {
        if (Number(g.x) + Number(g.advance) > budget) break;
        kept.push(g);
      }
      if (kept.length < glyphs.length) {
        for (const g of shapeWordUnits(shaper, "\u2026", font, 0).glyphs) {
          kept.push({
            glyphId: g.glyphId,
            faceIndex: g.faceIndex,
            x: px(budget + g.dx),
            y: px(lineRanges[0]!.baseline - simpleAscent + g.dy),
            advance: px(g.advance),
            ...glyphPlacement(g),
          });
        }
        ellipsisedGlyphs = kept;
      }
    }
    // Normalize glyph x into the fragment's content-box frame (absolute − boxX).
    const finalGlyphs =
      boxX === 0
        ? ellipsisedGlyphs
        : ellipsisedGlyphs.map((g) => ({ ...g, x: px(Number(g.x) - boxX) }));
    const box = buildBoxAtOrigin(ZERO_MARGIN, contentWidth, contentHeight);
    const fields = {
      fontSize,
      ...(ascentEm === undefined ? {} : { ascentEm }),
      fontWeight: font.fontWeight ?? 400,
      ...(synthesizeBoldAllowed(font.css) ? {} : { synthesizeBold: false as const }),
    };
    const textRun: TextRun = wrapped ? Object.defineProperty(fields, "glyphs", deferredGlyphs) as TextRun : {
      ...fields,
      glyphs: finalGlyphs,
      ...(rangeGeometry === undefined ? {} : {
        ranges: new TextRangeGeometry(rangeGeometry.filter(({ line }) => line < lineCount).map(({ firstGlyph, rect, ...range }) => ({
          ...range, rect: {
            ...rect,
            x: px(rect.x + deltas[range.line]! - boxX + (justification?.get(firstGlyph) ?? 0)),
            y: px(lineRanges[range.line]!.baseline - simpleAscent),
          },
        }))),
      }),
    };
    if (wrapped) {
      if (rangeGeometry) Object.defineProperty(textRun, "ranges", deferredRanges);
      deferredLines.set(textRun, { lines: wrapped, boxX, height: simpleAscent + (simpleDescent ?? Number(fontSize) * 0.2),
        collect: rangeGeometry !== undefined });
      Object.freeze(textRun);
    }
    const central = usesCentralBaseline(containerStyle ?? style);
    const firstBaseline = px(lineBaselineForFlow(lineRanges[0]!.baseline, topOfLine(0), topOfLine(1), central));
    const lastBaseline = px(lineBaselineForFlow(lineRanges[lineCount - 1]!.baseline, topOfLine(lineCount - 1), contentHeight, central));
    const base: Fragment = { node: node.id, box, children: [], text: textRun, firstBaseline, lastBaseline };
    return boxX === 0 ? base : offsetFragment(base, boxX, 0);
  }

  function textAdvance(node: DomNode, text: string, intrinsic = false): number {
    if (text.length === 0) return 0;
    const styleId = node.kind === "text" ? node.parent : node.id;
    if (styleId === null) return 0;
    const style = activeStyleOf(styleId);
    const font = fontForNode(style, node);
    const spacing = readSpacing(style["letterSpacing"]);
    if (intrinsic && shaper.measureLine && !spacing && font.textOrientation === undefined && font.direction !== "rtl" &&
        text.length <= 512 && text.includes(" ") && /^[\x20-\x7e]+$/.test(text)) {
      return shapeLineCached(shaper, text, font, font.direction ?? "ltr", runScriptTag(text), true).advance;
    }
    return wordAdvance(shaper, text, font, spacing);
  }

  function textMaxAdvance(node: DomNode): number {
    const raw = node.text ?? "";
    const text = /[\t\n\f\r]|^ | $| {2}/.test(raw) ? trimCollapsibleText(raw.replace(/[\t\n\f\r ]+/g, " ")) : raw;
    return textAdvance(node, text, true);
  }

  function trimCollapsibleText(text: string): string {
    return text.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "");
  }

  /** Longest unbreakable word — the text's min-content contribution. */
  function textMinAdvance(node: DomNode): number {
    const raw = trimCollapsibleText(node.text ?? "");
    if (raw.length === 0) return 0;
    const style = activeStyleOf(node.id);
    if (!whiteSpaceWraps(style)) return textMaxAdvance(node);
    let max = 0;
    for (const unit of breakUnits(raw, breakOptionsOf(style, languageOf(node)))) {
      max = Math.max(max, textAdvance(node, unit.shyAfter ? `${unit.text}-` : unit.text));
    }
    return max;
  }

  const intrinsicMeasurements = {
    minOuter: new LayoutSlots<number>(), maxOuter: new LayoutSlots<number>(),
    minInner: new LayoutSlots<number>(), maxInner: new LayoutSlots<number>(),
    minRoot: new LayoutSlots<number>(), maxRoot: new LayoutSlots<number>(),
  };

  let evictionOrder: IterableIterator<NodeId> | undefined;

  function intrinsicMeasurement(node: NodeId, kind: keyof typeof intrinsicMeasurements, compute: () => number): number {
    const reusable = node >= 0 && activeSpace === null && ancestorPseudo === undefined &&
      subgridOffer === null && orthogonalSpacingStyles.size === 0 && tableCellBorders.size === 0;
    if (!reusable) return compute();
    const values = intrinsicMeasurements[kind];
    const previous = values.get(node);
    if (previous !== undefined) return previous;
    const retained = incr?.intrinsic;
    let saved = retained?.get(node);
    if (saved && incr && saved.epoch === incr.epoch && saved[kind] !== undefined && incr.clean(node)) {
      const value = saved[kind];
      values.set(node, value);
      return value;
    }
    const value = compute();
    values.set(node, value);
    if (retained && incr && Number.isFinite(value)) {
      saved = retained.get(node);
      if (!saved || saved.epoch !== incr.epoch) {
        if (retained.size >= 4096) {
          const victim = (evictionOrder ??= retained.keys()).next();
          if (!victim.done) retained.delete(victim.value);
        }
        saved = { epoch: incr.epoch };
        retained.set(node, saved);
      }
      saved[kind] = value;
    }
    return value;
  }

  function maxContentMarginBox(nodeId: NodeId): number {
    return intrinsicMeasurement(nodeId, "maxOuter", () => computeMaxContentMarginBox(nodeId));
  }

  function computeMaxContentMarginBox(nodeId: NodeId): number {
    const node = layoutNodeOf(nodeId);
    if (node === undefined || node.kind === "comment" || node.kind === "doctype") return 0;
    if (node.kind === "text") return textMaxAdvance(node);
    if (node.kind !== "element") return 0;
    const style = activeStyleOf(nodeId);
    const display = readDisplay(style);
    if (display === "none") return 0;
    if (display === "table") {
      return measureTableWidths(node).max;
    }
    const margin = resolveMargin(style);
    const padding = resolvePadding(style, 0);
    const border = resolveBorder(style);
    const insets = padding.left + padding.right + border.left + border.right;
    // auto horizontal margins compute to 0 on a fit-content box (§10.3.3).
    const margins =
      (style["marginLeft"] === "auto" ? 0 : margin.left) +
      (style["marginRight"] === "auto" ? 0 : margin.right);
    return intrinsicMarginBox(node, style, insets, margins, "max-content");
  }

  function rubyIntrinsicWidth(node: DomNode): number {
    return Number(layoutProbe(() => layoutRuby(node, px(0))).box.marginBox.width);
  }

  function containsInlineRuby(id: NodeId): boolean {
    const node = layoutNodeOf(id);
    if (node?.kind !== "element") return false;
    const display = readDisplay(activeStyleOf(id));
    return display === "ruby" || (display === "inline" && contentChildren(node).some(containsInlineRuby));
  }

  function containsInlineBreak(id: NodeId): boolean {
    const node = layoutNodeOf(id);
    if (node?.kind === "text") {
      const whiteSpace = readWhiteSpace(activeStyleOf(id));
      return ["pre", "pre-wrap", "pre-line", "break-spaces"].includes(whiteSpace) && /[\r\n]/.test(node.text ?? "");
    }
    if (node?.kind !== "element") return false;
    const display = readDisplay(activeStyleOf(id));
    return display === "inline" && (node.tag === "br" || contentChildren(node).some(containsInlineBreak));
  }

  function containsCollapsibleInlineEdge(id: NodeId): boolean {
    const node = layoutNodeOf(id);
    if (node?.kind === "text") return /^[\t\r\n ]|[\t\r\n ]$/.test(node.text ?? "");
    if (node?.kind !== "element") return false;
    if (readDisplay(activeStyleOf(id)) !== "inline" || isReplacedElement(node)) return false;
    return contentChildren(node).some(containsCollapsibleInlineEdge);
  }

  function maxContentInner(node: DomNode, formattingRoot = false): number {
    return intrinsicMeasurement(node.id, formattingRoot ? "maxRoot" : "maxInner", () => computeMaxContentInner(node, formattingRoot));
  }

  function flexIntrinsicWidth(node: DomNode, style: ComputedStyle, mode: "min-content" | "max-content"): number {
    const row = readFlexDirection(style).startsWith("row");
    const sumItems = row && (mode === "max-content" || readFlexWrap(style) === "nowrap");
    const measure = mode === "max-content" ? maxContentMarginBox : minContentMarginBox;
    let width = 0;
    let count = 0;
    for (const id of contentChildren(node)) {
      const child = layoutNodeOf(id);
      if (child === undefined || child.kind === "comment" || child.kind === "doctype") continue;
      if (child.kind === "text" && (child.text ?? "").trim().length === 0) continue;
      const computed = childStyleOf(id);
      if (computed !== null && (readPosition(computed) === "absolute" || readPosition(computed) === "fixed")) continue;
      const outer = measure(id);
      width = sumItems ? width + outer : Math.max(width, outer);
      count += 1;
    }
    return sumItems ? width + Math.max(0, count - 1) * columnGap(style, 0) : width;
  }

  function computeMaxContentInner(node: DomNode, formattingRoot: boolean): number {
    const style = activeStyleOf(node.id);
    const display = readDisplay(style);
    if (display === "grid") return gridIntrinsicWidth(node, "max-content");
    if (display === "flex") return flexIntrinsicWidth(node, style, "max-content");
    const indent = display !== "inline" || formattingRoot ? readTextIndent(style, 0) : 0;
    const containerStyle = formattingRoot && display === "inline" ? { ...style, display: "block" } as ComputedStyle : style;
    const children = tableFormattingChildren(node, "table");
    if (indent === 0 && children.length > 1) {
      const members = flatMembers(node.id, children, containerStyle, true);
      const width = members && plainIntrinsicAdvance(members, node.id, px(0));
      if (width !== undefined) return width;
    }
    let line = 0;
    let max = 0;
    let floatWidth = 0;
    const run: NodeId[] = [];
    const flush = (): void => {
      let measured = line;
      if (run.length > 0 && (indent !== 0 || run.some((id) => containsInlineRuby(id) || containsInlineBreak(id) ||
          (run.length > 1 || layoutNodeOf(id)?.kind === "element") && containsCollapsibleInlineEdge(id)))) {
        const savedDropCap = inlineDropCap;
        inlineDropCap = {};
        try {
          measured = layoutProbe(() => layoutInlineRun(run, px(line), containerStyle, undefined, node.id, undefined, "max-content")).inlineSize ?? line;
        } finally {
          inlineDropCap = savedDropCap;
        }
      }
      max = Math.max(max, measured + floatWidth);
      floatWidth = 0;
      line = 0;
      run.length = 0;
    };
    for (const childId of children) {
      const child = layoutNodeOf(childId);
      if (child === undefined || child.kind === "comment" || child.kind === "doctype") continue;
      if (child.kind === "text") {
        line += textMaxAdvance(child);
        run.push(childId);
        continue;
      }
      const cs = childStyleOf(childId);
      if (cs !== null && readDisplay(cs) === "none") continue;
      const pos = cs === null ? "static" : readPosition(cs);
      if (pos === "absolute" || pos === "fixed") continue;
      const outer = maxContentMarginBox(childId);
      if (cs !== null && readFloat(cs) !== "none") {
        if (readClear(cs) !== "none") flush();
        floatWidth += outer;
        continue;
      }
      const childDisplay = cs === null ? "inline" : readDisplay(cs);
      const inlineLevel =
        childDisplay === "inline" ||
        childDisplay === "ruby" ||
        isInlineContainer(cs?.["display"]) ||
        childDisplay === "inline-grid";
      if (inlineLevel) {
        line += outer;
        run.push(childId);
      } else {
        flush();
        max = Math.max(max, outer);
      }
    }
    flush();
    return max;
  }

  function minContentMarginBox(nodeId: NodeId): number {
    return intrinsicMeasurement(nodeId, "minOuter", () => computeMinContentMarginBox(nodeId));
  }

  function computeMinContentMarginBox(nodeId: NodeId): number {
    const node = layoutNodeOf(nodeId);
    if (node === undefined || node.kind === "comment" || node.kind === "doctype") return 0;
    if (node.kind === "text") return textMinAdvance(node);
    if (node.kind !== "element") return 0;
    const style = activeStyleOf(nodeId);
    const display = readDisplay(style);
    if (display === "none") return 0;
    if (display === "table") {
      return measureTableWidths(node).min;
    }
    const margin = resolveMargin(style);
    const padding = resolvePadding(style, 0);
    const border = resolveBorder(style);
    const insets = padding.left + padding.right + border.left + border.right;
    const margins = margin.left + margin.right;
    return intrinsicMarginBox(node, style, insets, margins, "min-content");
  }

  function intrinsicMarginBox(node: DomNode, style: ComputedStyle, insets: number, margins: number,
    mode: "min-content" | "max-content"): number {
    const sizing = readBoxSizing(style);
    const declared = style["width"];
    const basis = mode === "min-content" ? 0 : Number.POSITIVE_INFINITY;
    const fromLength = (value: number): number => Math.max(0, value - (sizing === "border-box" ? insets : 0));
    let content: number;
    if (typeof declared === "number") content = fromLength(declared);
    else if (declared === "min-content" || declared === "max-content") content = intrinsicInlineWidth(node, declared, basis) ?? 0;
    else if (isReplacedElement(node)) content = resolveIntrinsicSize(node, style)?.width ?? 0;
    else {
      const orthogonal = orthogonalInlineContribution(node);
      if (orthogonal !== null) return orthogonal;
      if (readDisplay(style) === "ruby") return rubyIntrinsicWidth(node);
      content = intrinsicInlineWidth(node, mode, basis) ?? 0;
    }
    const bound = (value: unknown): number | null => {
      if (typeof value === "number") return value;
      if (!isIntrinsicSize(value)) return null;
      const size = intrinsicInlineWidth(node, value, basis);
      return size === null ? null : size + (sizing === "border-box" ? insets : 0);
    };
    return clampSize(px(content), bound(style["minWidth"]), bound(style["maxWidth"]), insets, sizing) + insets + margins;
  }

  function orthogonalInlineContribution(node: DomNode): number | null {
    if (!isOrthogonalToActiveFlow(node.id) || node.parent === null) return null;
    return orthogonalInlineFragment(node, node.parent)?.box.marginBox.width ?? 0;
  }

  function orthogonalInlineFragment(node: DomNode, parentId: NodeId): Fragment | null {
    const parent = activeStyleOf(parentId);
    const parentMargin = resolveMargin(parent);
    const parentBorder = resolveBorder(parent);
    const definiteInline = resolveSizingLength(parent["width"]);
    const parentPadding = resolvePadding(parent, definiteInline ?? 0);
    const inlineOffer = definiteInline === null
      ? px(0) : resolveWidth(parent, px(definiteInline), parentMargin, parentPadding, parentBorder);
    const blockOffer = definiteHeightOf(parent, parentPadding, parentBorder);
    return layoutProbe(() => layoutNode(node.id, inlineOffer, blockOffer));
  }

  function minContentInner(node: DomNode, formattingRoot = false): number {
    return intrinsicMeasurement(node.id, formattingRoot ? "minRoot" : "minInner", () => computeMinContentInner(node, formattingRoot));
  }

  function computeMinContentInner(node: DomNode, formattingRoot: boolean): number {
    const style = activeStyleOf(node.id);
    const display = readDisplay(style);
    if (display === "grid") return gridIntrinsicWidth(node, "min-content");
    if (display === "flex") return flexIntrinsicWidth(node, style, "min-content");
    let max = 0;
    if ((display !== "inline" || formattingRoot) && readTextIndent(style, 0) !== 0) {
      const containerStyle = formattingRoot && display === "inline" ? { ...style, display: "block" } as ComputedStyle : style;
      const run: NodeId[] = [];
      const flush = (): void => {
        if (run.length === 0) return;
        const saved = inlineDropCap;
        inlineDropCap = {};
        try {
          max = Math.max(max, layoutProbe(() => layoutInlineRun(run, px(0), containerStyle, undefined, node.id, undefined, "min-content")).inlineSize ?? 0);
        } finally {
          inlineDropCap = saved;
        }
        run.length = 0;
      };
      for (const childId of tableFormattingChildren(node, "table")) {
        const child = layoutNodeOf(childId);
        if (child === undefined || child.kind === "comment" || child.kind === "doctype") continue;
        const cs = childStyleOf(childId);
        if (cs !== null && (readDisplay(cs) === "none" || readPosition(cs) === "absolute" || readPosition(cs) === "fixed")) continue;
        if (isInlineLevelChild(child, cs)) run.push(childId);
        else {
          flush();
          max = Math.max(max, minContentMarginBox(childId));
        }
      }
      flush();
      return max;
    }
    for (const childId of tableFormattingChildren(node, "table")) {
      const child = layoutNodeOf(childId);
      if (child === undefined || child.kind === "comment" || child.kind === "doctype") continue;
      if (child.kind === "text") {
        max = Math.max(max, textMinAdvance(child));
        continue;
      }
      const cs = childStyleOf(childId);
      if (cs !== null && readDisplay(cs) === "none") continue;
      const pos = cs === null ? "static" : readPosition(cs);
      if (pos === "absolute" || pos === "fixed") continue;
      max = Math.max(max, minContentMarginBox(childId));
    }
    return max;
  }

  /**
   * Flex layout BRANCH (CSS Flexbox §9). Axis-generic: `order`-sorted items are
   * sized on the MAIN axis from `flex-basis` / the declared main size, then
   * grown by `flex-grow` or shrunk by `flex-shrink` (scaled flex factors,
   * frozen at 0) PER LINE. An item with neither basis nor declared main size
   * is AUTO. Column items measure their content height. Row items measure a
   * max-content width. Free space goes only to items with `flex-grow`.
   *
   * `flex-wrap` packs items into lines on their hypothetical outer main size,
   * including `column` when the container height is definite or a definite
   * `max-height` caps an auto height;
   * `justify-content` packs within each line; `align-items`/`align-self` align
   * on the cross (`stretch` re-lays the item at the line's cross size);
   * `align-content` distributes lines inside a definite container cross.
   * `*-reverse` directions mirror the packed coordinate. Children are offset by
   * the container's content origin (contentLeft/contentTop) — the container's
   * own margins/padding/border now genuinely inset the items.
   */
  function needsDefiniteHeightForChildren(id: NodeId): boolean {
    const owner = layoutNodeOf(id);
    if (owner?.kind !== "element" || isReplacedElement(owner)) return false;
    const style = activeStyleOf(id);
    const display = readDisplay(style);
    if (activeSpace !== null || readWritingMode(style) !== "horizontal-tb" ||
        (display !== "block" && display !== "flow-root" && display !== "inline-block" && display !== "list-item") ||
        establishesMulticol(style)) return true;

    const usesHeightBasis = (value: unknown): boolean =>
      isStretchSize(value) || percentOf(value) !== null || isSpecifiedCalc(value);
    const childNeedsHeight = (child: NodeId): boolean => {
      const childNode = layoutNodeOf(child);
      if (childNode?.kind !== "element") return false;
      const computed = activeStyleOf(child);
      const childDisplay = readDisplay(computed);
      if (childDisplay === "none") return false;
      if (readWritingMode(computed) !== "horizontal-tb" ||
          ["height", "minHeight", "maxHeight", "top", "bottom"].some(key => usesHeightBasis(computed[key]))) return true;
      if (isReplacedElement(childNode)) return false;
      if (childDisplay === "inline" || childDisplay === "contents") return contentChildren(childNode).some(childNeedsHeight);
      if (childDisplay === "flex") return readFlexDirection(computed).startsWith("column");
      return childDisplay !== "block" && childDisplay !== "flow-root" &&
        childDisplay !== "inline-block" && childDisplay !== "list-item";
    };
    return tableFormattingChildren(owner, "table").some(childNeedsHeight);
  }

  let textItemBoxes: (BoxGeometry | undefined)[] | undefined;

  function textItemBox(x: Px, y: Px, width: Px, height: Px): BoxGeometry {
    const slot = ((x * 31 + y * 17 + width * 13 + height * 7) | 0) & 63;
    const found = textItemBoxes?.[slot];
    if (found && found.x === x && found.y === y && found.width === width && found.height === height) return found;
    const rect = makeRect(x, y, width, height);
    const box = { x, y, width, height, contentBox: rect, paddingBox: rect, borderBox: rect, marginBox: rect };
    (textItemBoxes ??= new Array<BoxGeometry | undefined>(64))[slot] = box;
    return box;
  }

  function fixedTextItem(item: DomNode, style: ComputedStyle, x: Px, y: Px, width: Px, height: Px, available: Px): Fragment | undefined {
    if (item.id < 0 || item.children.length !== 1 || item.tag === "button" || item.tag === "slot" ||
        item.shadow !== undefined || style["beforeContent"] !== undefined || style["afterContent"] !== undefined ||
        isScrollContainer(style) || readAlignContent(style) !== "stretch" || hasFirstPseudo(ancestorPseudo ?? style) ||
        tableCellBorders.has(item.id) || orthogonalSpacingStyles.has(item.id) || incr?.entries.has(item.id)) return;
    const child = layoutNodeOf(item.children[0]!);
    if (child?.kind !== "text" || decorationOrigins(item.id).length) return;
    const line = shortLine(child, style, width);
    if (!line || line.firstBaseline === undefined || line.lastBaseline === undefined) {
      return offsetFragment(layoutBlock(item, available, height, height, undefined, undefined, width, child.id), x, y);
    }
    const box = textItemBox(x, y, width, height);
    return { node: item.id, box, children: [register(line)], firstBaseline: line.firstBaseline, lastBaseline: line.lastBaseline };
  }

  interface RowCell {
    available: Px;
    insets: number;
    width: number | undefined;
    padding: Edges<Px>;
    border: Edges<Px>;
    boxes: Map<number, { local: BoxGeometry; placed: BoxGeometry; line: BoxGeometry; dx: number; dy: number }>;
  }
  const rowCells = new WeakMap<ComputedStyle, RowCell>();

  function naturalTextRow(parent: DomNode, children: readonly NodeId[], available: Px, height: number,
    left: number, top: number, gap: number, alignment: string) {
    const pending: { id: NodeId; box: BoxGeometry; line: Fragment; baseline: Px; shift: number }[] = [];
    let used = 0;
    for (const id of children) {
      const item = layoutNodeOf(id);
      if (!measurableElement(item) || item.parent !== parent.id || id < 0 || item.children.length !== 1 ||
          incr?.entries.has(id) || tableCellBorders.has(id) || orthogonalSpacingStyles.has(id)) return;
      const text = layoutNodeOf(item.children[0]!);
      if (text?.kind !== "text") return;
      const style = activeStyleOf(id);
      if (hasFirstPseudo(ancestorPseudo ?? style) || decorationOrigins(id).length) return;
      let cell = rowCells.get(style);
      if (!cell || cell.available !== available) {
        if (style.display !== "block" || !measurableBlock(style) || readOrder(style) || readFlexGrow(style) ||
            readAlignSelf(style) !== "auto" || readAlignContent(style) !== "stretch" ||
            (style["flexBasis"] ?? "auto") !== "auto" || (style["height"] ?? "auto") !== "auto" ||
            (style["minHeight"] ?? "auto") !== "auto" && style["minHeight"] !== 0 ||
            (style["minWidth"] ?? "auto") !== "auto" && style["minWidth"] !== 0 ||
            (style["maxWidth"] ?? "none") !== "none" || (style["maxHeight"] ?? "none") !== "none") return;
        const padding = resolvePadding(style, available);
        const border = resolveBorder(style);
        const insets = padding.left + padding.right + border.left + border.right;
        const declared = style["width"] ?? "auto";
        if (declared !== "auto" && typeof declared !== "number") return;
        if (declared === "auto" && (insets || readTextIndent(style, available) || readSpacing(style["letterSpacing"]))) return;
        const width = declared === "auto" ? undefined : Math.max(0, declared - (readBoxSizing(style) === "border-box" ? insets : 0));
        cell = { available, padding, border, insets, width, boxes: new Map() };
        if (Object.isFrozen(style)) rowCells.set(style, cell);
      }
      const { padding, border, insets } = cell;
      const width = cell.width ?? textMaxAdvance(text);
      const start = used + (pending.length ? gap : 0);
      used = start + width + insets;
      if (!Number.isFinite(used) || used > available || width <= 0) return;
      const line = shortLine(text, style, px(width));
      if (!line || line.firstBaseline === undefined || line.lastBaseline !== line.firstBaseline) return;
      let saved = cell.boxes.get(width);
      const dx = left + start;
      const local = saved?.local.height === line.box.height ? saved.local :
        buildBoxAtOrigin(ZERO_MARGIN, px(width), line.box.height, padding, border);
      const shift = top + alignOffset(alignment, local.marginBox.height, height);
      const { x, y } = local.contentBox;
      if (!saved || saved.local !== local || saved.dx !== dx || saved.dy !== shift || saved.line.width !== line.box.width) {
        const placed = !dx && !shift ? local : local.marginBox === local.contentBox
          ? textItemBox(px(dx), px(shift), local.width, local.height) : offsetBox(local, dx, shift);
        saved = { local, placed, line: offsetBox(line.box, x, y), dx, dy: shift };
        if (cell.boxes.size < 16) cell.boxes.set(width, saved);
      }
      pending.push({ id, line: x || y ? { ...line, box: saved.line } : line, box: saved.placed,
        baseline: px(y + line.firstBaseline), shift });
    }
    const ids = new Array<FragmentId>(pending.length);
    for (let i = 0; i < pending.length; i++) ids[i] = register(pending[i]!.line);
    for (let i = 0; i < pending.length; i++) {
      const { id, box, baseline } = pending[i]!;
      ids[i] = register({ node: id, box, children: [ids[i]!], firstBaseline: baseline, lastBaseline: baseline });
    }
    const first = pending[0]!, last = pending[pending.length - 1]!;
    return { children: ids, firstBaseline: px(first.shift + first.baseline), lastBaseline: px(last.shift + last.baseline) };
  }

  function stretchRow(node: DomNode, sourceChildren: readonly NodeId[], box: BoxGeometry, definiteContentH: number,
    contentLeft: number, contentTop: number, mainGap: number): Fragment {
    const contentWidth = box.width;
    const placed: Fragment[] = [];
    let pen = 0;
    let first: number | undefined;
    let last: number | undefined;
    const directText = flow && options?.deferGlyphs && probeDepth === 0;
    for (const id of sourceChildren) {
      const itemStyle = activeStyleOf(id);
      const width = px(itemStyle["width"] as number);
      if (placed.length) pen += mainGap;
      const x = px(contentLeft + pen);
      const item = directText ? layoutNodeOf(id) : undefined;
      const textItem = item?.parent === node.id
        ? fixedTextItem(item, itemStyle, x, px(contentTop), width, px(definiteContentH), contentWidth) : undefined;
      const child = textItem ?? offsetFragment(layoutNode(id, contentWidth, definiteContentH, definiteContentH, undefined, width)!, x, contentTop);
      placed.push(child);
      first ??= child.firstBaseline;
      last = child.lastBaseline ?? last;
      pen += width;
    }
    return {
      node: node.id, box, children: placed.map(register),
      firstBaseline: px(contentTop + (first ?? definiteContentH)), lastBaseline: px(contentTop + (last ?? definiteContentH)),
    };
  }

  const naturalRows = new WeakMap<ComputedStyle, {
    available: Px; containingHeight: number | undefined; box: BoxGeometry; height: number;
    left: number; top: number; gap: number; alignment: string;
  }>();

  function layoutFlex(node: DomNode, containingWidth: Px, containingHeight?: number, forceContentHeight?: number, forcedContentWidth?: Px): Fragment {
    const style = activeStyleOf(node.id);
    const natural = options?.deferGlyphs && !probeDepth && activeSpace === null && forceContentHeight === undefined &&
      forcedContentWidth === undefined;
    const prior = natural ? naturalRows.get(style) : undefined;
    let attempted = false;
    if (prior?.available === containingWidth && prior.containingHeight === containingHeight) {
      const children = contentChildren(node);
      if (children.length && children.length <= 16) {
        attempted = true;
        if (prior.alignment === "stretch") {
          if (fixedRowWidth(children, prior.box.width, prior.gap, layoutNodeOf, activeStyleOf) !== undefined) {
            return stretchRow(node, children, prior.box, prior.height, prior.left, prior.top, prior.gap);
          }
        } else {
          const row = naturalTextRow(node, children, prior.box.width, prior.height, prior.left, prior.top, prior.gap, prior.alignment);
          if (row) return { node: node.id, box: prior.box, ...row };
        }
      }
    }
    const scrollContainer = isScrollContainer(style);
    let scrollFlowBounds: Rect | null = null;
    const margin = resolveMargin(style);
    const padding = resolvePadding(style, containingWidth);
    const border = resolveBorder(style);
    const contentWidth = forcedContentWidth ?? resolveNodeWidth(node, style, containingWidth, margin, padding, border);
    const contentLeft = margin.left + border.left + padding.left;
    const contentTop = margin.top + border.top + padding.top;

    const dir = readFlexDirection(style);
    const isRow = dir === "row" || dir === "row-reverse";
    const mainRev = dir === "row-reverse" || dir === "column-reverse";
    const wraps = readFlexWrap(style) !== "nowrap";
    const crossRev = readFlexWrap(style) === "wrap-reverse";
    const justify = readJustifyContent(style);
    const alignItems = readAlignItems(style);
    const alignContent = readAlignContent(style);
    const definiteContentH = forceContentHeight ?? definiteHeightOf(style, padding, border, containingHeight);
    const gaps = readGridGaps(style, contentWidth, definiteContentH ?? 0);
    const mainGap = isRow ? gaps.column : gaps.row;
    const crossGap = isRow ? gaps.row : gaps.column;

    // The container's definite content height: the column direction's main
    // size AND the row direction's definite cross size.
    const definiteMain = isRow ? contentWidth : definiteContentH;
    // An auto height is indefinite, so column wrap has nothing to break
    // against. A definite `max-height` is still a ceiling: columns pack until
    // the next item would pass it, then start a new column.
    const wrapMain = definiteMain ?? (isRow ? undefined : definiteMaxHeight(style, padding, border, containingHeight));
    const definiteCross = isRow ? definiteContentH : contentWidth;

    const sourceChildren = contentChildren(node);
    const directRow = dir === "row" && !wraps && definiteContentH !== undefined && definiteContentH >= 0 &&
      activeSpace === null && !scrollContainer && readDirection(style) !== "rtl" && sourceChildren.length > 0 &&
      (justify === "normal" || justify === "start" || justify === "flex-start");
    if (directRow && !attempted && options?.deferGlyphs && probeDepth === 0 && sourceChildren.length <= 16 &&
        (alignItems === "center" || alignItems === "start" || alignItems === "flex-start" || alignItems === "flex-end" || alignItems === "end")) {
      const row = naturalTextRow(node, sourceChildren, contentWidth, definiteContentH, contentLeft, contentTop, mainGap, alignItems);
      if (row) {
        const height = forceContentHeight === undefined
          ? resolveHeight(style, px(definiteContentH), padding, border, containingHeight) : px(definiteContentH);
        const box = buildBoxAtOrigin(margin, contentWidth, height, padding, border);
        if (natural && Object.isFrozen(style) && !isIntrinsicSize(style["width"]) &&
            !isIntrinsicSize(style["minWidth"]) && !isIntrinsicSize(style["maxWidth"])) {
          naturalRows.set(style, { available: containingWidth, containingHeight, box, height: definiteContentH,
            left: contentLeft, top: contentTop, gap: mainGap, alignment: alignItems });
        }
        return { node: node.id, box, ...row };
      }
    }
    if (directRow && !attempted && alignItems === "stretch" &&
        fixedRowWidth(sourceChildren, contentWidth, mainGap, layoutNodeOf, activeStyleOf) !== undefined) {
      const height = forceContentHeight === undefined
        ? resolveHeight(style, px(definiteContentH), padding, border, containingHeight) : px(definiteContentH);
      const box = buildBoxAtOrigin(margin, contentWidth, height, padding, border);
      if (natural && sourceChildren.length <= 16 && Object.isFrozen(style) && !isIntrinsicSize(style["width"]) &&
          !isIntrinsicSize(style["minWidth"]) && !isIntrinsicSize(style["maxWidth"])) {
        naturalRows.set(style, { available: containingWidth, containingHeight, box, height: definiteContentH,
          left: contentLeft, top: contentTop, gap: mainGap, alignment: alignItems });
      }
      return stretchRow(node, sourceChildren, box, definiteContentH, contentLeft, contentTop, mainGap);
    }

    interface FlexItem {
      initialStretch?: Px;
      readonly nodeId: NodeId;
      /** Outer (margin-box) main size before flexing; auto-row ⇒ 0. */
      readonly outerBase: number;
      readonly isAuto: boolean;
      readonly grow: number;
      readonly shrink: number;
      readonly marginsMain: number;
      readonly marginsCross: number;
      readonly autoMainStart: boolean;
      readonly autoMainEnd: boolean;
      readonly autoCrossStart: boolean;
      readonly autoCrossEnd: boolean;
      readonly minMain: unknown;
      readonly maxMain: unknown;
      readonly deferredMinimum: number | null;
      readonly minCross: number | null;
      readonly maxCross: number | null;
      readonly boxSizing: "content-box" | "border-box";
      readonly insetsMain: number;
      readonly insetsCross: number;
      readonly alignSelf: string;
      readonly declaredCross: number | null;
    }
    const items: FlexItem[] = [];
    const measuredOuter = new Map<NodeId, number>();
    const measuredMinimum = new Map<NodeId, number>();
    const automaticMinimum = (child: DomNode, insets: number, margins: number, borderBox: boolean,
      preferred: number | null, maximum: number | null, svgWidth?: number): number => {
      const intrinsic = svgWidth !== undefined
        ? Math.max(0, svgWidth - margins - insets)
        : isOrthogonalToActiveFlow(child.id)
          ? Math.max(0, minContentMarginBox(child.id) - margins - insets)
          : intrinsicInlineWidth(child, "min-content", 0, true) ?? 0;
      const borderInset = borderBox ? insets : 0;
      const maxContent = maximum === null ? Infinity : Math.max(0, maximum - borderInset);
      return Math.min(intrinsic, preferred ?? Infinity, maxContent) + borderInset;
    };
    const absIds: NodeId[] = [];
    const orderedChildren = orderModifiedChildren(sourceChildren);
    for (const childNodeId of orderedChildren) {
      const childNode = layoutNodeOf(childNodeId);
      if (childNode === undefined || childNode.kind === "comment" || childNode.kind === "doctype") continue;
      if (childNode.kind === "text" && (childNode.text ?? "").trim().length === 0) continue;
      const cs = childStyleOf(childNodeId);
      if (cs !== null) {
        const pos = readPosition(cs);
        if (pos === "absolute" || pos === "fixed") {
          absIds.push(childNodeId);
          continue;
        }
      }
      const edges = cs === null ? ZERO_MARGIN : resolveMargin(cs);
      const pad = cs === null ? ZERO_MARGIN : resolvePadding(cs, contentWidth);
      const bd = cs === null ? ZERO_MARGIN : resolveBorder(cs);
      // `box-sizing:border-box` makes the declared main size / flex-basis a
      // BORDER-box length; flex math works on content-box bases — convert.
      const bdBox = cs !== null && readBoxSizing(cs) === "border-box";
      const widthLength = (value: unknown, available: number | undefined): number | null =>
        inlineSizingLength(childNode, value, available, pad.left + pad.right + bd.left + bd.right,
          edges.left + edges.right, bdBox ? "border-box" : "content-box");
      const basisRaw = cs === null ? null : isRow ? widthLength(cs["flexBasis"], definiteMain) : readFlexBasis(cs, definiteMain);
      const declaredRaw = cs === null
        ? null
        : isRow
          ? widthLength(cs["width"], contentWidth)
          : declaredHeightOf(cs, definiteContentH);
      const declaredCross = cs === null
        ? null
        : isRow
          ? declaredHeightOf(cs, definiteContentH)
          : widthLength(cs["width"], contentWidth);
      const insetsMain = isRow ? pad.left + pad.right + bd.left + bd.right : pad.top + pad.bottom + bd.top + bd.bottom;
      const insetsCross = isRow ? pad.top + pad.bottom + bd.top + bd.bottom : pad.left + pad.right + bd.left + bd.right;
      const marginsMain = isRow ? edges.left + edges.right : edges.top + edges.bottom;
      const marginsCross = isRow ? edges.top + edges.bottom : edges.left + edges.right;
      // Declared main size / basis become CONTENT-box bases: border-box
      // declarations shed their own padding+border first.
      const toContentBase = (raw: number): number =>
        Math.max(0, raw - (bdBox ? insetsMain : 0));
      const basis = basisRaw === null ? null : toContentBase(basisRaw);
      const declaredMain = declaredRaw === null ? null : toContentBase(declaredRaw);
      const isAuto = basis === null && declaredMain === null;
      const outerBase = isAuto ? 0 : (basis ?? declaredMain ?? 0) + insetsMain + marginsMain;
      const svgMeasure = isRow && isAuto && embeddedSvgSizingOf(childNode) !== undefined
        ? layoutProbe(() => layoutNode(childNodeId, contentWidth, definiteContentH)) : null;
      if (svgMeasure !== null) measuredOuter.set(childNodeId, svgMeasure.box.marginBox.width);
      let minMain = cs?.[isRow ? "minWidth" : "minHeight"];
      const maxMain = isRow ? widthLength(cs?.["maxWidth"], definiteMain) : resolveSizingLength(cs?.["maxHeight"], definiteMain);
      let deferredMinimum: number | null = null;
      if (isRow && minMain === "auto" && cs !== null && !isScrollContainer(cs)) {
        if (declaredMain === null) {
          minMain = automaticMinimum(childNode, insetsMain, marginsMain, bdBox, null, maxMain, svgMeasure?.box.marginBox.width);
        } else {
          minMain = null;
          deferredMinimum = declaredMain;
        }
      }
      items.push({
        nodeId: childNodeId,
        outerBase,
        isAuto,
        grow: cs === null ? 0 : readFlexGrow(cs),
        shrink: cs === null ? 1 : readFlexShrink(cs),
        marginsMain,
        marginsCross,
        autoMainStart: cs?.[isRow ? (mainRev ? "marginRight" : "marginLeft") : (mainRev ? "marginBottom" : "marginTop")] === "auto",
        autoMainEnd: cs?.[isRow ? (mainRev ? "marginLeft" : "marginRight") : (mainRev ? "marginTop" : "marginBottom")] === "auto",
        autoCrossStart: cs?.[isRow ? "marginTop" : "marginLeft"] === "auto",
        autoCrossEnd: cs?.[isRow ? "marginBottom" : "marginRight"] === "auto",
        minMain: isRow ? widthLength(minMain, definiteMain) : resolveSizingLength(minMain, definiteMain),
        maxMain,
        deferredMinimum,
        minCross: isRow ? resolveSizingLength(cs?.["minHeight"], definiteCross) : widthLength(cs?.["minWidth"], definiteCross),
        maxCross: isRow ? resolveSizingLength(cs?.["maxHeight"], definiteCross) : widthLength(cs?.["maxWidth"], definiteCross),
        boxSizing: bdBox ? "border-box" : "content-box",
        insetsMain,
        insetsCross,
        alignSelf: cs === null ? "auto" : readAlignSelf(cs),
        declaredCross,
      });
    }

    // Column direction needs a MEASURE pass for auto items: height:auto is the
    // natural content height. Row auto items take a max-content width. The
    // column probe runs under `layoutProbe` so the throwaway fragment subtree
    // never reaches the tree.
    for (const item of items) {
      if (!item.isAuto || measuredOuter.has(item.nodeId)) continue;
      if (isRow) {
        measuredOuter.set(item.nodeId, maxContentMarginBox(item.nodeId));
        continue;
      }
      const probe = layoutProbe(() => layoutNode(item.nodeId, contentWidth, containingHeight));
      if (probe !== null) measuredOuter.set(item.nodeId, Number(probe.box.marginBox.height));
    }

    // ---- line formation -----------------------------------------------------
    // Wrap on the HYPOTHETICAL outer main size (definite base, or the measured
    // max-content / content height for auto items). With neither a definite
    // main size nor a definite `max-height`, a column container stays one line.
    const clampOuter = (item: FlexItem, outer: number): number => {
      const edges = item.marginsMain + item.insetsMain;
      const content = Math.max(0, outer - edges);
      let minimum = item.minMain;
      if (item.deferredMinimum !== null && content < item.deferredMinimum) {
        let measured = measuredMinimum.get(item.nodeId);
        if (measured === undefined) {
          measured = automaticMinimum(layoutNodeOf(item.nodeId)!, item.insetsMain, item.marginsMain,
            item.boxSizing === "border-box", item.deferredMinimum, typeof item.maxMain === "number" ? item.maxMain : null);
          measuredMinimum.set(item.nodeId, measured);
        }
        minimum = measured;
      }
      return clampSize(px(content), minimum, item.maxMain, item.insetsMain, item.boxSizing) + edges;
    };
    const hypoOuter = (item: FlexItem): number => clampOuter(
      item, item.isAuto ? (measuredOuter.get(item.nodeId) ?? item.marginsMain) : item.outerBase,
    );
    interface Line {
      items: FlexItem[];
      hypo: number; // sum of hypothetical outer sizes + main gaps
    }
    const lines: Line[] = [];
    let cur: Line = { items: [], hypo: 0 };
    for (const item of items) {
      const gap = cur.items.length > 0 ? mainGap : 0;
      const ho = hypoOuter(item);
      if (
        wraps &&
        wrapMain !== undefined &&
        cur.items.length > 0 &&
        cur.hypo + gap + ho > wrapMain + 0.001
      ) {
        lines.push(cur);
        cur = { items: [], hypo: 0 };
      }
      const g = cur.items.length > 0 ? mainGap : 0;
      cur.items.push(item);
      cur.hypo += g + ho;
    }
    if (cur.items.length > 0 || lines.length === 0) lines.push(cur);

    // ---- per-line flex + layout ---------------------------------------------
    interface Placed {
      item: FlexItem;
      frag: Fragment;
      mainPos: number;
    }
    const placedAll: Placed[] = [];
    type FlexBaseline = { before: number; after: number };
    const placedLines: { count: number; cross: number; first: FlexBaseline | undefined; last: FlexBaseline | undefined }[] = [];
    const centralBaseline = usesCentralBaseline(style);
    const effAlign = (item: FlexItem): string => item.alignSelf === "auto" ? alignItems : item.alignSelf;
    const stretchSize = (item: FlexItem, cross: number): Px =>
      clampSize(px(Math.max(0, cross - item.marginsCross - item.insetsCross)), item.minCross,
        item.maxCross, item.insetsCross, item.boxSizing);
    const itemBaseline = (frag: Fragment, last: boolean): number => {
      const { borderBox, marginBox } = frag.box;
      return (last ? frag.lastBaseline : frag.firstBaseline) ??
        (borderBox.y - marginBox.y + borderBox.height * (centralBaseline ? 0.5 : 1));
    };
    const rowBaseline = (itemsInLine: readonly { item: FlexItem; frag: Fragment }[], last: boolean): FlexBaseline | undefined => {
      if (!isRow) return undefined;
      let group: FlexBaseline | undefined;
      for (const { item, frag } of itemsInLine) {
        if (item.autoCrossStart || item.autoCrossEnd || effAlign(item) !== (last ? "last baseline" : "baseline")) continue;
        const before = itemBaseline(frag, last);
        const after = frag.box.marginBox.height - before;
        group = group === undefined ? { before, after }
          : { before: Math.max(group.before, before), after: Math.max(group.after, after) };
      }
      return group;
    };
    let accLines = 0; // Σ line cross sizes + cross gaps — the used cross extent.
    for (const line of lines) {
      const n = line.items.length;
      const gapsTotal = mainGap * Math.max(0, n - 1);
      // An auto item's base is its measured content size (max-content width on
      // a row, content height on a column).
      const growing = definiteMain !== undefined && line.hypo < definiteMain;
      const balanceEmpty = growing && line.items.every((item) => item.grow === 0);
      const sizes = line.items.map((item) => {
        const base = item.isAuto ? (measuredOuter.get(item.nodeId) ?? item.marginsMain) : item.outerBase;
        const hypothetical = clampOuter(item, base);
        const factor = growing ? (balanceEmpty && item.isAuto && base === 0 ? 1 : item.grow) : item.shrink;
        const weight = growing ? factor : factor * Math.max(0, base - item.insetsMain - item.marginsMain);
        const frozen = definiteMain === undefined || factor === 0 ||
          (growing ? base > hypothetical : base < hypothetical);
        return { item, base, factor, weight, frozen, target: frozen ? hypothetical : base, violation: 0 };
      });
      if (definiteMain !== undefined) {
        const available = definiteMain - gapsTotal;
        const remaining = (): number => sizes.reduce((space, size) => space - (size.frozen ? size.target : size.base), available);
        const initialFree = remaining();
        let active = sizes.filter((size) => !size.frozen);
        while (active.length > 0) {
          let free = remaining();
          const factorSum = active.reduce((sum, size) => sum + size.factor, 0);
          const weightSum = active.reduce((sum, size) => sum + size.weight, 0);
          if (factorSum < 1 && Math.abs(initialFree * factorSum) < Math.abs(free)) free = initialFree * factorSum;
          let totalViolation = 0;
          for (const size of active) {
            const target = size.base + (weightSum === 0 ? 0 : free * size.weight / weightSum);
            size.target = clampOuter(size.item, target);
            size.violation = size.target - target;
            totalViolation += size.violation;
          }
          if (Math.abs(totalViolation) < 1e-8) break;
          active = active.filter((size) => {
            size.frozen = Math.sign(size.violation) === Math.sign(totalViolation);
            return !size.frozen;
          });
        }
      }

      // Lay out each item at its target outer main size, then measure.
      const lineItems: { item: FlexItem; frag: Fragment }[] = [];
      for (const { item, target } of sizes) {
        const targetInner = px(target - item.marginsMain - item.insetsMain);
        if (!wraps && definiteCross !== undefined && item.declaredCross === null && effAlign(item) === "stretch" &&
            !item.autoCrossStart && !item.autoCrossEnd && activeSpace === null) {
          const child = layoutNodeOf(item.nodeId);
          const style = childStyleOf(item.nodeId);
          if (style && child && !isReplacedElement(child) && readWritingMode(style) === "horizontal-tb" &&
              !establishesMulticol(style) && (style.display === "block" || style.display === "flex" || style.display === "grid")) {
            item.initialStretch = stretchSize(item, definiteCross);
          }
        }
        const frag = isRow
          ? layoutNode(item.nodeId, contentWidth, definiteContentH, item.initialStretch, undefined, targetInner)
          : layoutNode(item.nodeId, contentWidth, definiteContentH, targetInner, undefined, item.initialStretch);
        if (frag === null) continue;
        lineItems.push({ item, frag });
      }

      const first = rowBaseline(lineItems, false);
      const last = rowBaseline(lineItems, true);
      const naturalCross = lineItems.reduce((m, li) => {
        const c = isRow ? li.frag.box.marginBox.height : li.frag.box.marginBox.width;
        return Math.max(m, Number(c));
      }, Math.max(first === undefined ? 0 : first.before + first.after,
        last === undefined ? 0 : last.before + last.after));

      // justify-content distributes the line's post-flex free space.
      const usedOuter =
        lineItems.reduce((s, li) => s + (isRow ? Number(li.frag.box.marginBox.width) : Number(li.frag.box.marginBox.height)), 0) +
        mainGap * Math.max(0, lineItems.length - 1);
      const freeJust = definiteMain === undefined ? 0 : Math.max(0, definiteMain - usedOuter);
      const autoMargins = lineItems.reduce((n, { item }) => n + Number(item.autoMainStart) + Number(item.autoMainEnd), 0);
      const marginShare = autoMargins === 0 ? 0 : freeJust / autoMargins;
      const { leading, between } = justifyOffsets(justify, autoMargins === 0 ? freeJust : 0, lineItems.length);

      let packed = 0;
      for (let i = 0; i < lineItems.length; i += 1) {
        const { item, frag } = lineItems[i]!;
        const outerMain = isRow ? Number(frag.box.marginBox.width) : Number(frag.box.marginBox.height);
        if (i > 0) packed += mainGap;
        if (item.autoMainStart) packed += marginShare;
        let mainPos = packed + leading + between * i;
        if (mainRev) {
          mainPos = (definiteMain ?? usedOuter) - mainPos - outerMain;
        }
        packed += outerMain;
        if (item.autoMainEnd) packed += marginShare;
        placedAll.push({ item, frag, mainPos });
      }
      placedLines.push({ count: lineItems.length, cross: naturalCross, first, last });
      accLines += naturalCross;
    }

    // ---- line placement (align-content + wrap-reverse + stretch) -------------
    const contentHeightAuto = accLines + crossGap * Math.max(0, lines.length - 1);
    const usedCross = definiteCross ?? contentHeightAuto;
    // align-content only distributes when there is definite cross free space.
    const acFree =
      definiteCross !== undefined && lines.length > 1
        ? Math.max(0, definiteCross - contentHeightAuto)
        : 0;
    // align-content:stretch (the initial) grows every line by an equal share of
    // the free cross space; other keywords distribute via justifyOffsets.
    const stretchShare = alignContent === "stretch" && lines.length > 1 && acFree > 0
      ? acFree / lines.length
      : 0;
    const { leading: acLeading, between: acBetween } =
      alignContent === "stretch" ? { leading: 0, between: 0 } : justifyOffsets(alignContent, acFree, lines.length);
    const childIds: FragmentId[] = [];
    let firstBaseline: Px | undefined;
    let lastBaseline: Px | undefined;
    let lineOrigin = 0;
    let placedIdx = 0;
    for (let li = 0; li < lines.length; li += 1) {
      const line = placedLines[li]!;
      const naturalCross = line.cross;
      // The EFFECTIVE line cross: nowrap single-line stretches to the
      // container's definite cross (§9.4); multi-line grows by the stretch
      // share; otherwise the natural cross.
      const effCross =
        !wraps && definiteCross !== undefined
          ? definiteCross
          : naturalCross + stretchShare;
      const origin = crossRev
        ? usedCross - acLeading - lineOrigin - effCross
        : acLeading + lineOrigin;
      let firstItem: { priority: number; position: number; baseline: number } | undefined;
      let lastItem: { priority: number; position: number; baseline: number } | undefined;
      for (let k = 0; k < line.count; k += 1) {
        const p = placedAll[placedIdx]!;
        placedIdx += 1;
        let frag = p.frag;
        // align-items:stretch re-lays a cross-auto item at the effective line
        // cross (§8.3); skip when it already fills the line.
        const hasAutoCross = p.item.autoCrossStart || p.item.autoCrossEnd;
        if (p.item.initialStretch === undefined && !hasAutoCross && effAlign(p.item) === "stretch" && p.item.declaredCross === null) {
          const target = stretchSize(p.item, effCross);
          const actual = isRow ? frag.box.contentBox.height : frag.box.contentBox.width;
          const needsLayout = target !== actual || (isRow && needsDefiniteHeightForChildren(p.item.nodeId));
          const re = !needsLayout ? null : isRow
            ? layoutNode(p.item.nodeId, contentWidth, definiteContentH, target, undefined, frag.box.contentBox.width)
            : layoutNode(p.item.nodeId, contentWidth, definiteContentH, frag.box.contentBox.height, undefined, target);
          if (re !== null) {
            dropFragmentTree(frag);
            frag = re;
          }
        }
        const crossOuter = isRow ? Number(frag.box.marginBox.height) : Number(frag.box.marginBox.width);
        const alignment = effAlign(p.item);
        const firstAligned = !hasAutoCross && line.first !== undefined && alignment === "baseline";
        const lastAligned = !hasAutoCross && line.last !== undefined && alignment === "last baseline";
        const crossPos = hasAutoCross
          ? p.item.autoCrossStart ? Math.max(0, effCross - crossOuter) / (p.item.autoCrossEnd ? 2 : 1) : 0
          : firstAligned ? line.first!.before - itemBaseline(frag, false)
            : lastAligned ? effCross - line.last!.after - itemBaseline(frag, true)
              : alignOffset(alignment, crossOuter, effCross);
        // The line origin lives on the CROSS axis: row adds it to Y, column
        // adds it to X.
        const fx = isRow ? p.mainPos : origin + crossPos;
        const fy = isRow ? origin + crossPos : p.mainPos;
        const placed = offsetFragment(frag, contentLeft + fx, contentTop + fy);
        if (scrollContainer) scrollFlowBounds = unionRect(scrollFlowBounds, placed.box.marginBox);
        childIds.push(register(placed));
        const firstPriority = firstAligned ? 3 : lastAligned ? 2 : frag.firstBaseline === undefined || !isRow ? 0 : 1;
        const lastPriority = lastAligned ? 3 : firstAligned ? 2 : frag.lastBaseline === undefined || !isRow ? 0 : 1;
        const before = p.mainPos;
        const after = before + (isRow ? frag.box.marginBox.width : frag.box.marginBox.height);
        if (firstItem === undefined || firstPriority > firstItem.priority ||
            firstPriority === firstItem.priority && before < firstItem.position) {
          firstItem = { priority: firstPriority, position: before, baseline: fy + itemBaseline(frag, lastAligned) };
        }
        if (lastItem === undefined || lastPriority > lastItem.priority ||
            lastPriority === lastItem.priority && after >= lastItem.position) {
          lastItem = { priority: lastPriority, position: after, baseline: fy + itemBaseline(frag, !firstAligned) };
        }
      }
      if (firstItem !== undefined && li === (crossRev ? lines.length - 1 : 0)) firstBaseline = px(contentTop + firstItem.baseline);
      if (lastItem !== undefined && li === (crossRev ? 0 : lines.length - 1)) lastBaseline = px(contentTop + lastItem.baseline);
      lineOrigin += effCross + (li < lines.length - 1 ? crossGap : 0) + (li < lines.length - 1 ? acBetween : 0);
    }

    const usedMainTotal = placedAll.reduce((m, p) => {
      const end = p.mainPos + (isRow ? Number(p.frag.box.marginBox.width) : Number(p.frag.box.marginBox.height));
      return Math.max(m, end);
    }, 0);
    const contentHeight = isRow
      ? forceContentHeight !== undefined
        ? px(Math.max(0, forceContentHeight))
        : resolveHeight(style, px(usedCross), padding, border, containingHeight)
      : forceContentHeight !== undefined
        ? px(Math.max(0, forceContentHeight))
        : resolveHeight(style, px(usedMainTotal), padding, border, containingHeight);

    for (const absId of absIds) {
      const placed = placeAbsoluteFragment(
        layoutPositionedNode,
        absId,
        childStyleOf(absId),
        contentWidth,
        Number(contentHeight),
        0,
        0,
        { x: 0, y: 0 },
        (fid) => fragments.get(fid),
        maxContentMarginBox,
        minContentMarginBox,
      );
      if (placed !== null) childIds.push(register(placed));
    }
    const box = buildBoxAtOrigin(margin, contentWidth, contentHeight, padding, border);
    const paintChildren = orderModifiedPaintChildren(childIds, sourceChildren, orderedChildren);
    return { node: node.id, box, children: childIds,
      ...(paintChildren === undefined ? {} : { paintChildren }),
      ...(scrollFlowBounds === null ? {} : { scrollFlowBounds }),
      ...(firstBaseline === undefined ? {} : { firstBaseline }),
      ...(lastBaseline === undefined ? {} : { lastBaseline }) };
  }

  /**
   * Tracks a parent grid lends to a subgrid item, for the axes it asked for.
   * Set only for the duration of that item's layout.
   */
  let subgridOffer: {
    readonly cols: readonly number[] | null;
    readonly rows: readonly number[] | null;
    readonly columnGap: number;
    readonly rowGap: number;
  } | null = null;
  function layoutAsSubgrid<T>(
    style: ComputedStyle | null,
    cols: readonly number[],
    rows: readonly number[],
    columnGap: number,
    rowGap: number,
    fn: () => T,
  ): T {
    if (style === null || readDisplay(style) !== "grid") return fn();
    const colSpec = style["gridTemplateColumns"];
    const rowSpec = style["gridTemplateRows"];
    const colSub = typeof colSpec === "string" && colSpec.trim() === "subgrid" && cols.length > 0;
    const rowSub = typeof rowSpec === "string" && rowSpec.trim() === "subgrid" && rows.length > 0;
    if (!colSub && !rowSub) return fn();
    const prev = subgridOffer;
    subgridOffer = {
      cols: colSub ? cols : null,
      rows: rowSub ? rows : null,
      columnGap,
      rowGap,
    };
    try {
      return fn();
    } finally {
      subgridOffer = prev;
    }
  }

  function gridIntrinsicWidth(node: DomNode, sizing: "min-content" | "max-content"): number {
    return layoutProbe(() => layoutGrid(node, px(0), undefined, undefined, undefined, sizing)).box.contentBox.width;
  }

  /**
   * Grid layout BRANCH (CSS Grid §7–§12). Track lists accept `px`, `%`,
   * `fr`, `auto`, and `minmax(min,max)` plus `repeat()`, including
   * `auto-fill` / `auto-fit`; `grid-template-columns`
   * AND `grid-template-rows` both resolve, with implicit rows sized by
   * `grid-auto-rows` (initial `auto` ⇒ content height). Placement honors
   * `grid-column`/`grid-row` line/span forms and `grid-auto-flow`
   * (row | column, optional `dense`); an occupancy grid keeps spanning cells
   * from colliding. A cell's own `justify-self`/`align-self` (else the
   * container's `justify-items`/`align-items`) positions a non-stretched item
   * inside its cell area; `justify-content`/`align-content` distribute free
   * container space across the track grid. Row-spanning cells feed their
   * overflow back into their spanned auto rows. `auto` column tracks share the
   * leftover width with `fr` (documented approximation — no intrinsic
   * max-content pass); `auto` ROWS genuinely size to content.
   */
  function layoutGrid(
    node: DomNode, containingWidth: Px, containingHeight?: number, forcedContentWidth?: Px, forceContentHeight?: Px,
    intrinsic?: "min-content" | "max-content",
  ): Fragment {
    const style = activeStyleOf(node.id);
    const margin = resolveMargin(style);
    const padding = resolvePadding(style, containingWidth);
    const border = resolveBorder(style);
    const contentWidth = forcedContentWidth ?? (intrinsic === undefined ? resolveNodeWidth(node, style, containingWidth, margin, padding, border) : px(0));
    const contentLeft = margin.left + border.left + padding.left;
    const contentTop = margin.top + border.top + padding.top;
    const definiteContentH = forceContentHeight ?? definiteHeightOf(style, padding, border, containingHeight);
    let gaps = readGridGaps(style, contentWidth);

    const colTemplate = parseGridTemplate(style["gridTemplateColumns"]);
    const expandedCols = expandAutoRepeats(colTemplate.tracks, Number(contentWidth), gaps.column);
    let colTracks = expandedCols.tracks;
    const autoFitColumns = expandedCols.fit;
    const rowTemplate = parseGridTemplate(style["gridTemplateRows"]);
    let rowTracks = rowTemplate.tracks;
    const autoColTrack = parseGridTracks(style["gridAutoColumns"])[0];
    // `grid-auto-rows` initial value is `auto`. An absent value must not become
    // the `1fr` fallback `parseGridTracks` uses for a missing template.
    const autoRowTrack: GridTrack =
      style["gridAutoRows"] === undefined
        ? { kind: "auto" }
        : (parseGridTracks(style["gridAutoRows"])[0] ?? { kind: "auto" });
    const templateAreas = parseTemplateAreas(style["gridTemplateAreas"]);
    const columnTemplateValue = style["gridTemplateColumns"];
    // The property table's initial "0" is a no-template placeholder (a real
    // `grid-template-columns: 0` is invalid CSS) — treat it like `none`.
    const columnsSpecified =
      columnTemplateValue !== undefined &&
      (typeof columnTemplateValue !== "string" ||
        (columnTemplateValue.trim() !== "none" && columnTemplateValue.trim() !== "0"));
    if (templateAreas !== null && !columnsSpecified && templateAreas.cols > 0) {
      colTracks = Array.from({ length: templateAreas.cols }, () => ({ kind: "fr" as const, fr: 1 }));
    }
    if (subgridOffer !== null) {
      const columnSubgrid =
        typeof style["gridTemplateColumns"] === "string" && style["gridTemplateColumns"].trim() === "subgrid";
      const rowSubgrid =
        typeof style["gridTemplateRows"] === "string" && style["gridTemplateRows"].trim() === "subgrid";
      if (columnSubgrid && subgridOffer.cols !== null && subgridOffer.cols.length > 0) {
        colTracks = subgridOffer.cols.map((size) => ({ kind: "px" as const, size }));
        gaps = { row: gaps.row, column: subgridOffer.columnGap };
      }
      if (rowSubgrid && subgridOffer.rows !== null && subgridOffer.rows.length > 0) {
        rowTracks = subgridOffer.rows.map((size) => ({ kind: "px" as const, size }));
        gaps = { row: subgridOffer.rowGap, column: gaps.column };
      }
    }
    const trackAt = (tracks: readonly GridTrack[], fallback: GridTrack | undefined, i: number): GridTrack =>
      tracks[i] ?? fallback ?? { kind: "auto" };
    const justifyContent = readJustifyContent(style);
    // Row flow scans within the explicit column count; column flow wraps at
    // the explicit row count (no `grid-template-rows` ⇒ one implicit row ⇒
    // items spread across implicit columns — the horizontal-strip pattern).
    const explicitCols = Math.max(1, colTracks.length);
    const flowRows = Math.max(1, rowTracks.length);
    const rowTemplateValue = style["gridTemplateRows"];
    const rowsSpecified =
      rowTemplateValue !== undefined &&
      !(typeof rowTemplateValue === "string" && (rowTemplateValue.trim() === "none" || rowTemplateValue.trim() === "0"));

    // ---- placement ----------------------------------------------------------
    const autoFlow = (() => {
      const v = typeof style["gridAutoFlow"] === "string" ? style["gridAutoFlow"].trim().toLowerCase() : "row";
      return {
        column: v.startsWith("column"),
        dense: v.includes("dense"),
      };
    })();
    type Placement = {
      itemStyle: ComputedStyle | null;
      nodeId: NodeId;
      col: number;
      row: number;
      colSpan: number;
      rowSpan: number;
    };
    const placements: Placement[] = [];
    const positioned: { nodeId: NodeId; style: ComputedStyle }[] = [];
    const capturesFixed = establishesTransformContainingBlock(style);
    const ownsPositioned = readPosition(style) !== "static" || capturesFixed;
    const occupied = new Set<string>();
    const key = (r: number, c: number) => `${r},${c}`;
    const mark = (r: number, c: number, rs: number, cs: number) => {
      for (let rr = r; rr < r + rs; rr += 1) {
        for (let cc = c; cc < c + cs; cc += 1) occupied.add(key(rr, cc));
      }
    };
    const free = (r: number, c: number, rs: number, cs: number): boolean => {
      if (c < 0 || (!autoFlow.column && c + cs > explicitCols)) return false;
      // Column flow packs down an explicit row list. A span that does not
      // fit in the rows still left in this column moves to the next column
      // instead of covering the leftover cell with an implicit row. Dense
      // packing can then put a smaller item in that hole.
      if (autoFlow.column && rowsSpecified && r + rs > flowRows) return false;
      for (let rr = r; rr < r + rs; rr += 1) {
        for (let cc = c; cc < c + cs; cc += 1) {
          if (occupied.has(key(rr, cc))) return false;
        }
      }
      return true;
    };
    // Auto-placement cursor position for linear index `n` — the primary axis
    // advances fastest (columns under row flow, rows under column flow).
    const scanPos = (
      n: number,
      span: number,
      fixedCol: number | null,
      fixedRow: number | null,
    ): { col: number; row: number } | null => {
      if (!autoFlow.column) {
        if (fixedCol !== null) return { col: fixedCol, row: n };
        if (fixedRow !== null) return n + span > explicitCols ? null : { col: n, row: fixedRow };
        return { col: n % explicitCols, row: Math.floor(n / explicitCols) };
      }
      if (fixedRow !== null) return { col: n, row: fixedRow };
      if (fixedCol !== null) return { col: fixedCol, row: n };
      return { row: n % flowRows, col: Math.floor(n / flowRows) };
    };
    const scan = (colSpan: number, rowSpan: number, fixedCol: number | null, fixedRow: number | null): { col: number; row: number } => {
      // Scan the occupancy grid in flow order until the span fits.
      for (let n = 0; n <= 200000; n += 1) {
        const pos = scanPos(n, colSpan, fixedCol, fixedRow);
        if (pos === null) break;
        if (free(pos.row, pos.col, rowSpan, colSpan)) return { col: pos.col, row: pos.row };
      }
      return { col: fixedCol ?? 0, row: fixedRow ?? 0 };
    };
    // `row` (non-dense) keeps a monotonic cursor — an auto item never scans
    // cells before the previously placed one. `dense` rescans from the origin.
    let cursor = 0; // linear index into the scan order
    const linearIndex = (r: number, c: number): number =>
      autoFlow.column ? c * flowRows + r : r * explicitCols + c;
    const sourceChildren = contentChildren(node);
    const orderedChildren = orderModifiedChildren(sourceChildren);
    for (const childNodeId of orderedChildren) {
      const childNode = layoutNodeOf(childNodeId);
      if (childNode === undefined || childNode.kind === "comment" || childNode.kind === "doctype") continue;
      if (childNode.kind === "text" && (childNode.text ?? "").trim().length === 0) continue;
      const childStyle = childStyleOf(childNodeId);
      if (childStyle !== null) {
        const pos = readPosition(childStyle);
        if (pos === "absolute" || pos === "fixed") {
          if (pos === "absolute" ? ownsPositioned : capturesFixed) positioned.push({ nodeId: childNodeId, style: childStyle });
          continue;
        }
      }
      // `grid-area: name` expands to the four line longhands (all = name);
      // the shorthand field stays `auto`, so read the longhand first.
      const rowStartRaw = childStyle !== null && typeof childStyle["gridRowStart"] === "string" ? childStyle["gridRowStart"].trim() : "";
      const colStartRaw = childStyle !== null && typeof childStyle["gridColumnStart"] === "string" ? childStyle["gridColumnStart"].trim() : "";
      const areaName =
        rowStartRaw.length > 0 && rowStartRaw === colStartRaw && !/^-?\d+$/.test(rowStartRaw) && rowStartRaw !== "auto" && !/^span\b/i.test(rowStartRaw)
          ? rowStartRaw
          : childStyle !== null && typeof childStyle["gridArea"] === "string" && childStyle["gridArea"].trim() !== "auto"
            ? childStyle["gridArea"].trim()
            : "";
      const area = areaName.length > 0 ? templateAreas?.names.get(areaName) : undefined;
      if (area !== undefined) {
        mark(area.row, area.col, area.rowSpan, area.colSpan);
        placements.push({
          itemStyle: childStyle,
          nodeId: childNodeId,
          col: area.col,
          row: area.row,
          colSpan: area.colSpan,
          rowSpan: area.rowSpan,
        });
        continue;
      }
      // Prefer the expanded `grid-column`/`grid-row` longhands (`start / end`)
      // over the shorthand fields, which stay at their initial `auto`.
      const placementOf = (shorthand: unknown, start: unknown, end: unknown): unknown => {
        const s = typeof start === "string" && start.trim() !== "" && start.trim() !== "auto" ? start.trim() : "";
        const e = typeof end === "string" && end.trim() !== "" && end.trim() !== "auto" ? end.trim() : "";
        if (s !== "" && e !== "" && e !== s) return `${s} / ${e}`;
        if (s !== "") return s;
        return shorthand;
      };
      const colPlace = parseGridPlacement(
        childStyle === null ? undefined : placementOf(childStyle["gridColumn"], childStyle["gridColumnStart"], childStyle["gridColumnEnd"]),
        colTemplate.lines,
        colTracks.length + 1,
      );
      const rowPlace = parseGridPlacement(
        childStyle === null ? undefined : placementOf(childStyle["gridRow"], childStyle["gridRowStart"], childStyle["gridRowEnd"]),
        rowTemplate.lines,
        rowTracks.length + 1,
      );
      const colSpan = autoFlow.column
        ? Math.max(1, colPlace.span)
        : Math.max(1, Math.min(explicitCols, colPlace.span));
      const rowSpan = Math.max(1, rowPlace.span);
      let col: number;
      let row: number;
      if (colPlace.start !== null && rowPlace.start !== null) {
        col = Math.max(0, autoFlow.column ? colPlace.start - 1 : Math.min(explicitCols - colSpan, colPlace.start - 1));
        row = Math.max(0, rowPlace.start - 1);
      } else if (colPlace.start !== null) {
        const fixedCol = Math.max(0, autoFlow.column ? colPlace.start - 1 : Math.min(explicitCols - colSpan, colPlace.start - 1));
        const found = scan(colSpan, rowSpan, fixedCol, null);
        col = found.col;
        row = found.row;
      } else if (rowPlace.start !== null) {
        row = Math.max(0, rowPlace.start - 1);
        const found = scan(colSpan, rowSpan, null, row);
        col = found.col;
      } else {
        // Auto item: dense flow rescans from the origin; sparse flow continues
        // from the cursor (CSS Grid §8.5's auto-placement algorithm).
        const start = autoFlow.dense ? 0 : cursor;
        let found = { col: 0, row: 0 };
        for (let n = start; n <= start + 200000; n += 1) {
          const pos = scanPos(n, colSpan, null, null);
          if (pos === null) break;
          if (free(pos.row, pos.col, rowSpan, colSpan)) {
            found = { col: pos.col, row: pos.row };
            break;
          }
        }
        col = found.col;
        row = found.row;
        cursor = linearIndex(row, col) + 1;
      }
      mark(row, col, rowSpan, colSpan);
      placements.push({ itemStyle: childStyle, nodeId: childNodeId, col, row, colSpan, rowSpan });
    }

    let sizedCols = explicitCols;
    if (autoFitColumns && placements.length > 0) {
      const used = new Set<number>();
      for (const p of placements) {
        for (let c = p.col; c < p.col + p.colSpan; c += 1) used.add(c);
      }
      if (used.size > 0 && used.size < colTracks.length) {
        const map = new Map<number, number>();
        const next: GridTrack[] = [];
        for (let i = 0; i < colTracks.length; i += 1) {
          if (!used.has(i)) continue;
          map.set(i, next.length);
          next.push(colTracks[i]!);
        }
        colTracks = next;
        for (let i = 0; i < placements.length; i += 1) {
          const p = placements[i]!;
          let start: number | null = null;
          let kept = 0;
          for (let c = p.col; c < p.col + p.colSpan; c += 1) {
            const mapped = map.get(c);
            if (mapped === undefined) continue;
            if (start === null) start = mapped;
            kept += 1;
          }
          if (start !== null) placements[i] = { ...p, col: start, colSpan: Math.max(1, kept) };
        }
        sizedCols = colTracks.length;
      }
    }

    // ---- column track sizing ------------------------------------------------
    // Placements can exceed the explicit grid (column flow / explicit
    // `grid-column` past the last track) — implicit columns size by
    // `grid-auto-columns`.
    const colCount = placements.reduce((m, p) => Math.max(m, p.col + p.colSpan), sizedCols);
    const colBudget = Math.max(0, contentWidth - gaps.column * Math.max(0, colCount - 1));
    const effectiveCols: GridTrack[] = [];
    for (let i = 0; i < colCount; i += 1) effectiveCols.push(trackAt(colTracks, autoColTrack, i));
    const columns = effectiveCols.map(track => prepareGridColumn(track, intrinsic === undefined ? contentWidth : undefined));
    const justifyItems = typeof style["justifyItems"] === "string" ? style["justifyItems"] : "normal";
    const justifyItem = (item: Placement): string => {
      const value = item.itemStyle?.["justifySelf"];
      return typeof value === "string" && value !== "auto" ? value : justifyItems;
    };
    const isIntrinsicColumn = (column: GridColumn): boolean =>
      column.minimum !== "fixed" || column.maximum !== "fixed" || column.flex > 0;
    type InlineBaseline = { last: boolean; end: boolean; group: number; lineUnderAtEnd: boolean; cyclic: boolean };
    const inlineBaselines = new Map<Placement, InlineBaseline>();
    const inlineCentral = usesCentralBaseline(style);
    const inlineFlip = activeSpace?.inlineFlip ?? false;
    const horizontalRtl = activeSpace === null && readDirection(style) === "rtl";
    for (const p of placements) {
      const justify = justifyItem(p);
      const last = justify === "last baseline";
      if (!last && justify !== "baseline" && justify !== "first baseline") continue;
      const cs = p.itemStyle;
      if (cs === null || cs["marginLeft"] === "auto" || cs["marginRight"] === "auto") continue;
      const writingMode = isOrthogonalToActiveFlow(p.nodeId) ? readWritingMode(physicalStyleOf(p.nodeId))
        : activeSpace !== null ? "horizontal-tb" : horizontalRtl ? "vertical-rl" : "vertical-lr";
      const blockReversed = writingMode === "vertical-rl" || writingMode === "sideways-rl";
      const end = last !== (blockReversed !== inlineFlip);
      const track = end !== horizontalRtl ? p.col + p.colSpan - 1 : p.col;
      const lineUnderAtEnd = (writingMode === "horizontal-tb" || writingMode === "sideways-lr") !== inlineFlip;
      const width = cs["width"];
      const cyclic = (isStretchSize(width) || percentOf(width) !== null || isSpecifiedCalc(width)) &&
        columns.slice(p.col, p.col + p.colSpan).some(isIntrinsicColumn);
      inlineBaselines.set(p, { last, end, group: end ? -1 - track : track, lineUnderAtEnd, cyclic });
    }
    const inlineBaselineDistance = (alignment: InlineBaseline, width: number, left: number, right: number,
      frag?: Fragment | null): number | undefined => {
      const natural = alignment.last ? frag?.lastBaselineX : frag?.firstBaselineX;
      if (natural === undefined && alignment.cyclic) return undefined;
      const offset = natural ?? (inlineCentral ? (left + width - right) / 2 : alignment.lineUnderAtEnd ? width - right : left);
      return alignment.end ? width - offset : offset;
    };
    const recordBaseline = (groups: Map<number, number>, group: number, distance: number): void => {
      groups.set(group, Math.max(groups.get(group) ?? distance, distance));
    };
    const contributions: GridColumnContribution[] = [];
    const itemWidths = new Map<NodeId, { min: number; max: number }>();
    const orthogonalProbes = new Map<NodeId, Fragment | null>();
    const orthogonalProbe = (p: Placement): Fragment | null => {
      const cached = orthogonalProbes.get(p.nodeId);
      if (cached !== undefined) return cached;
      const item = layoutNodeOf(p.nodeId);
      const frag = item?.parent === undefined || item.parent === null ? null : orthogonalInlineFragment(item, item.parent);
      orthogonalProbes.set(p.nodeId, frag);
      return frag;
    };
    const intrinsicWidths = (p: Placement) => {
      const cached = itemWidths.get(p.nodeId);
      if (cached !== undefined) return cached;
      const measured = inlineBaselines.has(p) && isOrthogonalToActiveFlow(p.nodeId)
        ? orthogonalProbe(p)?.box.marginBox.width : undefined;
      const min = measured ?? minContentMarginBox(p.nodeId);
      const max = measured ?? Math.max(min, maxContentMarginBox(p.nodeId));
      const widths = { min, max };
      itemWidths.set(p.nodeId, widths);
      return widths;
    };
    const itemWidthInset = (cs: ComputedStyle, available: number): { inset: number; margin: number } => {
      const padding = resolvePadding(cs, available);
      const border = resolveBorder(cs);
      const margin = resolveMargin(cs);
      return { inset: padding.left + padding.right + border.left + border.right, margin: margin.left + margin.right };
    };
    const widthBound = (value: unknown, widths: { min: number; max: number }, inset: number, margin: number, sizing: string,
      available?: number): number | null => {
      if (value === "min-content") return widths.min;
      if (value === "max-content") return widths.max;
      if (value === "fit-content" && available !== undefined) return Math.min(widths.max, Math.max(widths.min, available));
      if (isStretchSize(value) && available !== undefined) return Math.max(inset + margin, available);
      const fixed = resolveSizingLength(value, available);
      return fixed === null ? null : Math.max(inset, fixed + (sizing === "content-box" ? inset : 0)) + margin;
    };
    const intrinsicBaselineMembers = new Map<Placement, { min: number; max: number; group: number }>();
    const intrinsicMinGroups = new Map<number, number>();
    const intrinsicMaxGroups = new Map<number, number>();
    if (columns.some(isIntrinsicColumn)) {
      for (const [p, alignment] of inlineBaselines) {
        const widths = intrinsicWidths(p);
        const edges = resolveMargin(p.itemStyle!);
        const frag = orthogonalProbes.get(p.nodeId);
        const min = inlineBaselineDistance(alignment, widths.min, edges.left, edges.right, frag);
        const max = inlineBaselineDistance(alignment, widths.max, edges.left, edges.right, frag);
        if (min === undefined || max === undefined) continue;
        intrinsicBaselineMembers.set(p, { min, max, group: alignment.group });
        recordBaseline(intrinsicMinGroups, alignment.group, min);
        recordBaseline(intrinsicMaxGroups, alignment.group, max);
      }
    }
    for (const p of placements) {
      const spanned = columns.slice(p.col, p.col + p.colSpan);
      if (!spanned.some(isIntrinsicColumn)) continue;
      const widths = intrinsicWidths(p);
      const cs = p.itemStyle;
      const { inset, margin } = cs === null ? { inset: 0, margin: 0 } : itemWidthInset(cs, 0);
      const sizing = cs === null ? "content-box" : readBoxSizing(cs);
      const item = layoutNodeOf(p.nodeId);
      const replaced = item !== undefined && isReplacedElement(item);
      const minBasis = replaced ? 0 : undefined;
      const minimum = widthBound(cs?.["minWidth"], widths, inset, margin, sizing, 0);
      const maximum = widthBound(cs?.["maxWidth"], widths, inset, margin, sizing) ?? Number.POSITIVE_INFINITY;
      const preferred = widthBound(cs?.["width"], widths, inset, margin, sizing);
      const bound = (value: number): number => Math.max(minimum ?? 0, Math.min(maximum, value));
      const minMaximum = widthBound(cs?.["maxWidth"], widths, inset, margin, sizing, minBasis) ?? maximum;
      const minPreferred = widthBound(cs?.["width"], widths, inset, margin, sizing, minBasis) ?? preferred;
      const min = Math.max(minimum ?? 0, Math.min(minMaximum, minPreferred ?? widths.min));
      const max = Math.max(min, bound(preferred ?? widths.max));
      const usesAutoMinimum = (cs === null || !isScrollContainer(cs)) &&
        spanned.some(column => column.minimum === "auto") &&
        (p.colSpan === 1 || !spanned.some(column => column.flex > 0));
      const floor = preferred !== null ? min : minimum ?? (usesAutoMinimum ? min : bound(inset + margin));
      const gutters = gaps.column * (p.colSpan - 1);
      const baseline = intrinsicBaselineMembers.get(p);
      const minShim = baseline === undefined ? 0 : intrinsicMinGroups.get(baseline.group)! - baseline.min;
      const maxShim = baseline === undefined ? 0 : intrinsicMaxGroups.get(baseline.group)! - baseline.max;
      contributions.push({ start: p.col, count: p.colSpan,
        minimum: floor + minShim - gutters, min: min + minShim - gutters, max: max + maxShim - gutters });
    }
    const colWidths = sizeGridColumns(columns, colBudget, contributions, justifyContent === "normal" || justifyContent === "stretch", intrinsic);
    const colsUsedW = colWidths.reduce((a, w) => a + w, 0) + gaps.column * Math.max(0, colCount - 1);
    if (intrinsic !== undefined) {
      return { node: node.id, box: buildBoxAtOrigin(margin, px(colsUsedW), px(0), padding, border), children: [] };
    }
    const colOffsets: number[] = [];
    {
      let acc = 0;
      for (let i = 0; i < colCount; i += 1) {
        colOffsets.push(acc);
        acc += colWidths[i]! + (i < colCount - 1 ? gaps.column : 0);
      }
    }
    // ---- row track sizing ----------------------------------------------------
    const maxRow = placements.reduce((m, p) => Math.max(m, p.row + p.rowSpan), 0);
    const rowCount = Math.max(1, rowTracks.length, maxRow);
    // Definite row budget: the container's definite content height minus gaps.
    const rowBudget =
      definiteContentH !== undefined
        ? Math.max(0, definiteContentH - gaps.row * Math.max(0, rowCount - 1))
        : undefined;
    const rowSizes = new Array<number>(rowCount).fill(0);
    const rowIsAuto = new Array<boolean>(rowCount).fill(false);
    // Pass A: resolve px/%/fr rows (fr rows only split a DEFINITE budget;
    // in an indefinite container they size to content like `auto`).
    const rowIsMinContent = new Array<boolean>(rowCount).fill(false);
    for (let r = 0; r < rowCount; r += 1) {
      const t = trackAt(rowTracks, autoRowTrack, r);
      const fixed = resolveOneTrack(t, rowBudget ?? 0);
      if (fixed !== null) {
        rowSizes[r] = fixed;
      } else {
        rowIsAuto[r] = true;
        if (t.kind === "min-content") rowIsMinContent[r] = true;
      }
    }
    // Pass B: lay each item at its cell width and measure natural height —
    // auto (and indefinite-fr) rows take the tallest content; a spanning cell
    // shares its overflow equally across its spanned auto rows.
    const alignItemsG = readAlignItems(style);
    const syntheticBaselineFactor = usesCentralBaseline(style) ? 0.5 : 1;
    const firstBaselines = new Map<number, number>();
    const lastBaselines = new Map<number, number>();
    const inlineGroups = new Map<number, number>();
    const measured: {
      p: Placement; frag: Fragment; cellW: number; insetsY: number; edges: Edges<Px>;
      justify: string; align: string; baseline?: { group: Map<number, number>; row: number; distance: number };
      inlineBaseline?: { alignment: InlineBaseline; distance: number };
    }[] = [];
    for (const p of placements) {
      let cellW = 0;
      for (let c = p.col; c < p.col + p.colSpan && c < colCount; c += 1) cellW += colWidths[c]!;
      cellW += gaps.column * (p.colSpan - 1);
      const cs = p.itemStyle;
      const edges = cs === null ? ZERO_MARGIN : resolveMargin(cs);
      const padI = cs === null ? ZERO_MARGIN : resolvePadding(cs, cellW);
      const bdI = cs === null ? ZERO_MARGIN : resolveBorder(cs);
      const insetsY = padI.top + padI.bottom + bdI.top + bdI.bottom;
      const justify = justifyItem(p);
      const selfAlign = cs === null ? "auto" : readAlignSelf(cs);
      const align = selfAlign === "auto" ? alignItemsG : selfAlign;
      const offerW = px(Math.max(0, cellW));
      const item = layoutNodeOf(p.nodeId);
      let forcedW: Px | undefined;
      if (cs !== null && item?.kind === "element" && !isOrthogonalToActiveFlow(p.nodeId)) {
        const display = readDisplay(cs);
        const replaced = isReplacedElement(item);
        const width = cs["width"];
        const autoWidth = width === undefined || width === "auto";
        const stretch = justify === "stretch" || (justify === "normal" && aspectRatioOf(cs) === null &&
          (!replaced || textControlKind(item) !== undefined));
        if (autoWidth && stretch && (display === "table" || replaced)) {
          forcedW = resolveWidth(cs, offerW, edges, padI, bdI);
        } else if (!replaced && display !== "table" && ((autoWidth && !stretch) || isIntrinsicSize(width))) {
          const widths = intrinsicWidths(p);
          const { inset, margin } = itemWidthInset(cs, offerW);
          const sizing = readBoxSizing(cs);
          const minimum = widthBound(cs["minWidth"], widths, inset, margin, sizing) ?? 0;
          const maximum = widthBound(cs["maxWidth"], widths, inset, margin, sizing) ?? Number.POSITIVE_INFINITY;
          const fit = widthBound(width, widths, inset, margin, sizing, offerW) ?? Math.max(widths.min, Math.min(widths.max, offerW));
          forcedW = px(Math.max(0, Math.max(minimum, Math.min(maximum, fit)) - inset - margin));
        }
      }
      const spannedCols = colWidths.slice(p.col, Math.min(colCount, p.col + p.colSpan));
      const spannedRows: number[] = [];
      let rowsDefinite = true;
      for (let r = p.row; r < p.row + p.rowSpan && r < rowCount; r += 1) {
        if (rowIsAuto[r]) rowsDefinite = false;
        spannedRows.push(rowSizes[r]!);
      }
      if (!rowsDefinite || spannedRows.length !== p.rowSpan) spannedRows.length = 0;
      const definiteCellH = spannedRows.length === 0
        ? undefined
        : spannedRows.reduce((height, row) => height + row, gaps.row * (p.rowSpan - 1));
      const frag = layoutAsSubgrid(cs, spannedCols, spannedRows, gaps.column, gaps.row,
        () => layoutNode(p.nodeId, offerW, definiteCellH, undefined, undefined, forcedW));
      if (frag === null) continue;
      let baseline: (typeof measured)[number]["baseline"];
      if ((align === "baseline" || align === "last baseline") && cs !== null &&
          cs["marginTop"] !== "auto" && cs["marginBottom"] !== "auto") {
        const last = align === "last baseline";
        const group = last ? lastBaselines : firstBaselines;
        const row = last ? p.row + p.rowSpan - 1 : p.row;
        const height = Number(frag.box.marginBox.height);
        const offset = (last ? frag.lastBaseline : frag.firstBaseline) ?? height * syntheticBaselineFactor;
        const distance = last ? height - offset : offset;
        group.set(row, Math.max(group.get(row) ?? distance, distance));
        baseline = { group, row, distance };
      }
      const alignment = inlineBaselines.get(p);
      const distance = alignment === undefined ? undefined : inlineBaselineDistance(alignment, frag.box.marginBox.width,
        frag.box.borderBox.x, frag.box.marginBox.width - frag.box.borderBox.x - frag.box.borderBox.width, frag);
      const inlineBaseline = alignment === undefined || distance === undefined ? undefined : { alignment, distance };
      if (inlineBaseline !== undefined) recordBaseline(inlineGroups, inlineBaseline.alignment.group, inlineBaseline.distance);
      measured.push({ p, frag, cellW, insetsY, edges, justify, align, ...(baseline === undefined ? {} : { baseline }),
        ...(inlineBaseline === undefined ? {} : { inlineBaseline }) });
    }
    for (const { p, frag, baseline } of measured) {
      const shim = baseline === undefined ? 0 : baseline.group.get(baseline.row)! - baseline.distance;
      // The cell's margin box spans `rowSpan` rows plus the inner row gaps.
      const h = Number(frag.box.marginBox.height) + shim + gaps.row * (p.rowSpan - 1);
      const spanned = [...Array(p.rowSpan).keys()].map((k) => p.row + k).filter((r) => r < rowCount);
      const autoSpanned = spanned.filter((r) => rowIsAuto[r]);
      if (autoSpanned.length === 0) continue;
      const spannedFixed = spanned.reduce((s, r) => s + (rowIsAuto[r] ? 0 : rowSizes[r]!), 0);
      // Whatever the fixed rows can't cover is shared equally by the auto
      // rows in the span (a non-spanning cell just takes max of its row).
      // `min-content` rows keep their own content size: a spanning item's
      // overflow goes to the non-min-content rows first (CSS Grid §12.5).
      const growable = autoSpanned.filter((r) => !rowIsMinContent[r]);
      const minKept = autoSpanned.filter((r) => rowIsMinContent[r]).reduce((s, r) => s + rowSizes[r]!, 0);
      const targets = growable.length > 0 ? growable : autoSpanned;
      const perAuto = Math.max(0, h - spannedFixed - (growable.length > 0 ? minKept : 0)) / targets.length;
      for (const r of targets) rowSizes[r] = Math.max(rowSizes[r]!, perAuto);
    }
    // fr rows in a definite container split what remains after fixed rows.
    if (rowBudget !== undefined) {
      const frSum = [...Array(rowCount).keys()].reduce((s, r) => {
        const t = trackAt(rowTracks, autoRowTrack, r);
        return s + (t.kind === "fr" ? t.fr : 0);
      }, 0);
      if (frSum > 0) {
        // `1fr` means `minmax(auto, 1fr)`: the row's content min is its floor;
        // the flexed share is what remains after the NON-fr rows. Don't count
        // an fr row's own measured size as "fixed" space it must pay for.
        const fixedSum = rowSizes.reduce(
          (a, s, r) => a + (trackAt(rowTracks, autoRowTrack, r).kind === "fr" ? 0 : s),
          0,
        );
        const unit = Math.max(0, rowBudget - fixedSum) / frSum;
        for (let r = 0; r < rowCount; r += 1) {
          const t = trackAt(rowTracks, autoRowTrack, r);
          if (t.kind === "fr") {
            rowSizes[r] = Math.max(rowSizes[r]!, t.fr * unit);
            rowIsAuto[r] = false; // fr rows took their share — not auto-sized.
          }
        }
      }
    } else {
      // No definite block size: flexible rows still honor their ratio. The
      // flex base is the largest content-per-fr, so two `1fr` implicit rows
      // match the taller one and a `2fr` row is twice that.
      let flexBase = 0;
      for (let r = 0; r < rowCount; r += 1) {
        const t = trackAt(rowTracks, autoRowTrack, r);
        if (t.kind !== "fr" || !(t.fr > 0)) continue;
        flexBase = Math.max(flexBase, rowSizes[r]! / t.fr);
      }
      for (let r = 0; r < rowCount; r += 1) {
        const t = trackAt(rowTracks, autoRowTrack, r);
        if (t.kind !== "fr" || !(t.fr > 0)) continue;
        rowSizes[r] = Math.max(rowSizes[r]!, t.fr * flexBase);
        rowIsAuto[r] = false;
      }
    }
    // `align-content:stretch` (and `normal`, the initial value) grows AUTO rows
    // to consume leftover definite height (css-align §5.1: auto-sized tracks
    // stretch; fixed tracks are untouched).
    const alignContentForStretch =
      typeof style["alignContent"] === "string" ? style["alignContent"] : "stretch";
    if (rowBudget !== undefined && (alignContentForStretch === "stretch" || alignContentForStretch === "normal")) {
      const autoRows = rowSizes.map((_, r) => r).filter((r) => rowIsAuto[r]);
      if (autoRows.length > 0) {
        const freeH = rowBudget - rowSizes.reduce((a, s) => a + s, 0);
        if (freeH > 0) {
          const per = freeH / autoRows.length;
          for (const r of autoRows) rowSizes[r] = rowSizes[r]! + per;
        }
      }
    }
    const rowOffsets: number[] = [];
    {
      let acc = 0;
      for (let r = 0; r < rowCount; r += 1) {
        rowOffsets.push(acc);
        acc += rowSizes[r]! + (r < rowCount - 1 ? gaps.row : 0);
      }
    }
    const rowsUsedH = rowSizes.reduce((a, h) => a + h, 0) + gaps.row * Math.max(0, rowCount - 1);

    // ---- item placement inside cells -----------------------------------------
    const alignContentG = readAlignContent(style);
    // Container-level distribution: free space offsets the whole track grid.
    const jcFree = Math.max(0, contentWidth - colsUsedW);
    const { leading: jcLeading, between: jcBetween } = justifyOffsets(justifyContent, jcFree, colCount);
    const acFree = definiteContentH !== undefined ? Math.max(0, definiteContentH - rowsUsedH) : 0;
    const { leading: acLeading, between: acBetween } =
      alignContentG === "stretch" ? { leading: 0, between: 0 } : justifyOffsets(alignContentG, acFree, rowCount);

    const childIds: FragmentId[] = [];
    const baselineItems: { placement: Placement; fragment: Fragment; alignment: string | undefined }[] = [];
    for (const { p, frag: frag0, cellW, insetsY, edges, justify: ji, align: ai, baseline, inlineBaseline } of measured) {
      let cellH = 0;
      for (let r = p.row; r < p.row + p.rowSpan && r < rowCount; r += 1) cellH += rowSizes[r]!;
      cellH += gaps.row * (p.rowSpan - 1);
      const cs = p.itemStyle;
      let frag = frag0;
      // align stretch (the default): a height-auto item fills its cell area.
      const declaredH = cs === null ? null : declaredHeightOf(cs, cellH);
      if ((ai === "stretch" || ai === "normal") && declaredH === null && Number(frag.box.marginBox.height) < cellH) {
        const target = Math.max(0, cellH - edges.top - edges.bottom - insetsY);
        const spannedCols = colWidths.slice(p.col, Math.min(colCount, p.col + p.colSpan));
        const spannedRows: number[] = [];
        let rowsDefinite = true;
        for (let r = p.row; r < p.row + p.rowSpan && r < rowCount; r += 1) {
          if (rowIsAuto[r]) rowsDefinite = false;
          spannedRows.push(rowSizes[r]!);
        }
        if (!rowsDefinite || spannedRows.length !== p.rowSpan) spannedRows.length = 0;
        const re = layoutAsSubgrid(cs, spannedCols, spannedRows, gaps.column, gaps.row, () =>
          layoutNode(p.nodeId, px(cellW), cellH, px(target), undefined, frag.box.contentBox.width),
        );
        if (re !== null) {
          dropFragmentTree(frag);
          frag = re;
        }
      }
      const w = Number(frag.box.marginBox.width);
      const h = Number(frag.box.marginBox.height);
      let xOff = ji === "last baseline" ? Math.max(0, cellW - w) : alignOffset(ji, w, cellW);
      if (inlineBaseline !== undefined) {
        const { alignment, distance } = inlineBaseline;
        const shim = inlineGroups.get(alignment.group)! - distance;
        xOff = alignment.end ? cellW - w - shim : shim;
      }
      const shim = baseline === undefined ? 0 : baseline.group.get(baseline.row)! - baseline.distance;
      const yOff = ai === "last baseline" ? Math.max(0, cellH - h - shim) :
        ai === "baseline" ? shim : alignOffset(ai, h, cellH);
      const x = jcLeading + (colOffsets[p.col] ?? 0) + jcBetween * p.col + xOff;
      const y = acLeading + (rowOffsets[p.row] ?? 0) + acBetween * p.row + yOff;
      const placed = offsetFragment(frag, contentLeft + x, contentTop + y);
      childIds.push(register(placed));
      baselineItems.push({ placement: p, fragment: placed, alignment: baseline === undefined ? undefined : ai });
    }

    const trackBaseline = (last: boolean): Px | undefined => {
      const trackEdge = (p: Placement): number => last ? p.row + p.rowSpan - 1 : p.row;
      const track = baselineItems.reduce((edge, { placement }) =>
        last ? Math.max(edge, trackEdge(placement)) : Math.min(edge, trackEdge(placement)),
        last ? Number.NEGATIVE_INFINITY : Number.POSITIVE_INFINITY);
      let best: { priority: number; column: number; value: Px } | undefined;
      for (const { placement, fragment, alignment } of baselineItems) {
        const aligned = alignment !== undefined &&
          (alignment === "last baseline" ? placement.row + placement.rowSpan - 1 : placement.row) === track;
        if (!aligned && trackEdge(placement) !== track) continue;
        const useLast = aligned ? alignment === "last baseline" : last;
        const offset = useLast ? fragment.lastBaseline : fragment.firstBaseline;
        const priority = aligned ? (useLast === last ? 3 : 2) : offset === undefined ? 0 : 1;
        const column = last ? placement.col + placement.colSpan - 1 : placement.col;
        if (best !== undefined && (priority < best.priority || priority === best.priority &&
            (last ? column < best.column : column >= best.column))) continue;
        const { borderBox, marginBox } = fragment.box;
        const value = offset === undefined
          ? (aligned ? marginBox.y + marginBox.height * syntheticBaselineFactor
            : borderBox.y + borderBox.height * syntheticBaselineFactor)
          : marginBox.y + offset;
        best = { priority, column, value: px(value) };
      }
      return best?.value;
    };
    const firstBaseline = trackBaseline(false);
    const lastBaseline = trackBaseline(true);
    const usedH = acLeading + rowsUsedH + acBetween * Math.max(0, rowCount - 1);
    const contentHeight = resolveHeight(style, px(usedH), padding, border, containingHeight);
    const box = buildBoxAtOrigin(margin, contentWidth, contentHeight, padding, border);
    const scrollFlowBounds = isScrollContainer(style) ? makeRect(
      px(contentLeft + jcLeading), px(contentTop + acLeading),
      px(colsUsedW + jcBetween * Math.max(0, colCount - 1)),
      px(rowsUsedH + acBetween * Math.max(0, rowCount - 1)),
    ) : undefined;
    if (positioned.length > 0) {
      const colStarts = colOffsets.map((offset, index) => contentLeft + jcLeading + offset + jcBetween * index);
      const rowStarts = rowOffsets.map((offset, index) => contentTop + acLeading + offset + acBetween * index);
      const paddingRight = box.paddingBox.x + box.paddingBox.width;
      const paddingBottom = box.paddingBox.y + box.paddingBox.height;
      const negative: { id: FragmentId; z: number }[] = [];
      const positive: typeof negative = [];
      for (const { nodeId, style: cs } of positioned) {
        const [left, right] = positionedGridEdges(cs["gridColumnStart"], cs["gridColumnEnd"], colTemplate.lines,
          colTracks.length + 1, colStarts, colWidths, box.paddingBox.x, paddingRight);
        const [top, bottom] = positionedGridEdges(cs["gridRowStart"], cs["gridRowEnd"], rowTemplate.lines,
          rowTracks.length + 1, rowStarts, rowSizes, box.paddingBox.y, paddingBottom);
        const fragment = placeAbsoluteFragment(layoutPositionedNode, nodeId, cs,
          Math.max(0, right - left), Math.max(0, bottom - top), left, top,
          { x: left, y: top }, id => fragments.get(id), maxContentMarginBox, minContentMarginBox);
        if (fragment === null) continue;
        const z = readZIndex(cs);
        (z < 0 ? negative : positive).push({ id: register(fragment), z });
      }
      childIds.unshift(...negative.sort((a, b) => a.z - b.z).map(child => child.id));
      childIds.push(...positive.sort((a, b) => a.z - b.z).map(child => child.id));
    }
    const paintChildren = orderModifiedPaintChildren(childIds, sourceChildren, orderedChildren);
    return { node: node.id, box, children: childIds,
      ...(paintChildren === undefined ? {} : { paintChildren }),
      ...(scrollFlowBounds === undefined ? {} : { scrollFlowBounds }),
      ...(firstBaseline === undefined ? {} : { firstBaseline }),
      ...(lastBaseline === undefined ? {} : { lastBaseline }) };
  }

  function layoutMulticol(node: DomNode, containingWidth: Px): Fragment {
    const style = activeStyleOf(node.id);
    const margin = resolveMargin(style);
    const contentWidth = resolveNodeWidth(node, style, containingWidth, margin);
    const gap = readColumnGap(style, contentWidth);
    const count = resolveColumnCount(style, contentWidth, gap);
    const colWidth = px((contentWidth - gap * (count - 1)) / count);

    // Lay every child against the column width (those that produce a box).
    const frags: Fragment[] = [];
    for (const childNodeId of contentChildren(node)) {
      const frag = layoutNode(childNodeId, colWidth);
      if (frag !== null) frags.push(frag);
    }

    const perColumn = Math.max(1, Math.ceil(frags.length / count));
    const childIds: FragmentId[] = [];
    let maxColumnHeight = 0;
    for (let col = 0; col < count; col += 1) {
      const columnFrags = frags.slice(col * perColumn, (col + 1) * perColumn);
      const colX = col * (Number(colWidth) + gap);
      let cursorY = 0;
      for (const frag of columnFrags) {
        const placed = offsetFragment(frag, px(colX), px(cursorY));
        childIds.push(register(placed));
        cursorY += frag.box.marginBox.height;
      }
      maxColumnHeight = Math.max(maxColumnHeight, cursorY);
    }

    const contentHeight = resolveHeight(style, px(maxColumnHeight));
    const box = buildBoxAtOrigin(margin, contentWidth, contentHeight);
    return { node: node.id, box, children: childIds };
  }

  /**
   * Table layout BRANCH (task 7.1; Req 16.1). A basic table: the table's element
   * children are ROWS, and each row's element children are CELLS. Cells in a row
   * are laid left-to-right sharing a common column width (content width ÷ the
   * widest row's cell count); each row is as tall as its tallest cell, and rows
   * stack top-to-bottom. Row fragments are real {@link Fragment}s nested under
   * the table, so the FragmentTree shape mirrors table → row → cell.
   */
  /**
   * Table layout BRANCH (CSS 2.1 §17). Structural pass flattens the table into
   * row-groups → rows → cells (explicit `thead`/`tbody`/`tfoot` or
   * `display:table-*-group` produce group fragments; consecutive bare rows
   * share one anonymous group). Groups paint as header, then body, then
   * footer, so a `<tfoot>` that appears first in the DOM still sits under
   * the body. `colspan`/`rowspan` attributes place cells on
   * an occupancy grid. `border-collapse` positions cells adjacent (equal
   * shared borders overlap identically); `border-spacing` adds spacing
   * between cells AND around the table edge. Cells are relaid at
   * their full band height and `vertical-align:baseline` aligns first-line
   * baselines across the row. A rowspan cell joins the baseline of the
   * first row it spans. A cell with no line box baselines at its content
   * bottom.
   */
  interface TableIntrinsicWidths {
    readonly min: number;
    readonly max: number;
  }
  const measuredTableWidths = new Map<NodeId, TableIntrinsicWidths>();
  const measuredTableContentWidths = new Map<NodeId, TableIntrinsicWidths>();

  function measureTableWidths(node: DomNode, contentOnly = false): TableIntrinsicWidths {
    const measurements = contentOnly ? measuredTableContentWidths : measuredTableWidths;
    const reusable = activeSpace === null && subgridOffer === null && orthogonalSpacingStyles.size === 0 && tableCellBorders.size === 0;
    const cached = reusable ? measurements.get(node.id) : undefined;
    if (cached !== undefined) return cached;
    const measured = layoutTable(node, px(0), undefined, undefined, undefined, contentOnly ? "content" : true);
    if (reusable) measurements.set(node.id, measured);
    return measured;
  }

  function layoutTable(
    node: DomNode, containingWidth: Px, containingHeight?: number, forceContentHeight?: Px, forcedContentWidth?: Px,
  ): Fragment;
  function layoutTable(
    node: DomNode, containingWidth: Px, containingHeight: undefined, forceContentHeight: undefined,
    forcedContentWidth: undefined, intrinsic: true | "content",
  ): TableIntrinsicWidths;
  function layoutTable(
    node: DomNode,
    containingWidth: Px,
    containingHeight?: number,
    forceContentHeight?: Px,
    forcedContentWidth?: Px,
    intrinsic?: true | "content",
  ): Fragment | TableIntrinsicWidths {
    const style = activeStyleOf(node.id);
    const margin = resolveMargin(style);
    const collapse = readBorderCollapse(style);
    const padding = collapse ? ZERO_MARGIN : resolvePadding(style, containingWidth);
    let border = resolveBorder(style);
    let contentWidth = forcedContentWidth ?? (intrinsic === "content" ? px(0) : intrinsic === true ? resolveWidth(style, containingWidth, margin, padding, border)
      : resolveNodeWidth(node, style, containingWidth, margin, padding, border));
    const spacing = collapse ? { h: 0, v: 0 } : readBorderSpacing(style);
    const autoWidth = intrinsic === "content" || (forcedContentWidth === undefined && resolveSizingLength(style["width"], containingWidth) === null &&
      (intrinsic === true || (!isIntrinsicSize(style["width"]) && !isStretchSize(style["width"]))));
    const fixedLayout = readTableLayout(style) === "fixed" && !autoWidth &&
      (forcedContentWidth !== undefined || resolveSizingLength(style["width"], containingWidth) !== null);

    // ---- structural pass ---------------------------------------------------
    const displayOf = (id: NodeId): string => {
      const cs = childStyleOf(id);
      return cs === null ? "" : readDisplay(cs);
    };
    const isRow = (n: DomNode): boolean =>
      n.kind === "element" && displayOf(n.id) !== "none" && (displayOf(n.id) === "table-row" || n.tag === "tr");
    const isGroup = (n: DomNode): boolean =>
      n.kind === "element" &&
      (TABLE_GROUP_DISPLAYS.has(displayOf(n.id)) || n.tag === "thead" || n.tag === "tbody" || n.tag === "tfoot");
    const isCell = (n: DomNode): boolean =>
      n.kind === "element" && displayOf(n.id) !== "none" && (displayOf(n.id) === "table-cell" || n.tag === "td" || n.tag === "th");
    const isCaption = (n: DomNode): boolean =>
      n.kind === "element" && (n.tag === "caption" || displayOf(n.id) === "table-caption");

    type CellSpec = { id: NodeId; colspan: number; rowspan: number; cs: ComputedStyle | null };
    type RowSpec = { id: NodeId; group: DomNode | null; cells: CellSpec[] };
    const groups: { group: DomNode | null; rows: RowSpec[] }[] = [];
    const captionIds: NodeId[] = [];
    const columnSpecs: { id: NodeId; width: number | null; span: number; group: NodeId | null }[] = [];
    const pushColumn = (el: DomNode, group: NodeId | null): void => {
      const cs = childStyleOf(el.id);
      columnSpecs.push({
        id: el.id,
        width: cs === null ? null : declaredWidthOf(cs, contentWidth),
        span: clampSpan(el.attrs?.get("span")),
        group,
      });
    };
    const isColumn = (n: DomNode): boolean =>
      n.kind === "element" && (n.tag === "col" || displayOf(n.id) === "table-column");
    const isColumnGroup = (n: DomNode): boolean =>
      n.kind === "element" && (n.tag === "colgroup" || displayOf(n.id) === "table-column-group");
    const cellSpecOf = (cell: DomNode): CellSpec => ({
      id: cell.id,
      colspan: clampSpan(cell.attrs?.get("colspan")),
      rowspan: /^0+$/u.test(cell.attrs?.get("rowspan")?.trim() ?? "") ? 0 : clampSpan(cell.attrs?.get("rowspan")),
      cs: childStyleOf(cell.id),
    });
    for (const childId of tableFormattingChildren(node, "table-row")) {
      const child = layoutNodeOf(childId);
      if (child === undefined || child.kind !== "element" || displayOf(child.id) === "none") continue;
      if (isCaption(child)) {
        captionIds.push(child.id);
        continue;
      }
      if (isColumn(child)) {
        pushColumn(child, null);
        continue;
      }
      if (isColumnGroup(child)) {
        const cols = contentChildren(child)
          .map((id) => layoutNodeOf(id))
          .filter((n): n is DomNode => n !== undefined && isColumn(n));
        if (cols.length === 0) pushColumn(child, null);
        else for (const col of cols) pushColumn(col, child.id);
        continue;
      }
      if (isGroup(child)) {
        const rows: RowSpec[] = [];
        for (const rowId of tableFormattingChildren(child, "table-row")) {
          const row = layoutNodeOf(rowId);
          if (row === undefined || !isRow(row)) continue;
          const cells: CellSpec[] = [];
          for (const cellId of contentChildren(row)) {
            const cell = layoutNodeOf(cellId);
            if (cell === undefined || !isCell(cell)) continue;
            cells.push(cellSpecOf(cell));
          }
          rows.push({ id: rowId, group: child, cells });
        }
        groups.push({ group: child, rows });
      } else if (isRow(child)) {
        // Bare row → merge into the running anonymous group (spec wraps
        // consecutive bare rows in ONE anonymous table-row-group box).
        let bare = groups.length > 0 ? groups[groups.length - 1]! : undefined;
        if (bare === undefined || bare.group !== null) {
          bare = { group: null, rows: [] };
          groups.push(bare);
        }
        const cells: CellSpec[] = [];
        for (const cellId of contentChildren(child)) {
          const cell = layoutNodeOf(cellId);
          if (cell === undefined || !isCell(cell)) continue;
          cells.push(cellSpecOf(cell));
        }
        bare.rows.push({ id: childId, group: null, cells });
      } else if (displayOf(child.id) !== "none") {
        // CSS 2.1 §17.2.1: a non-internal child generates an anonymous row
        // and cell. The child element is that cell; the row reuses its id
        // only as a fragment anchor (the cell is registered first, so node
        // lookup finds the cell box).
        let bare = groups.length > 0 ? groups[groups.length - 1]! : undefined;
        if (bare === undefined || bare.group !== null) {
          bare = { group: null, rows: [] };
          groups.push(bare);
        }
        bare.rows.push({ id: childId, group: null, cells: [cellSpecOf(child)] });
      }
    }

    // CSS 2.1 §17.2: header groups, then body groups (including anonymous
    // row groups), then footer groups. Order inside each bucket stays the
    // document order. An author `display` wins over the HTML tag, so
    // `tfoot { display: table-row-group }` stays with the body.
    const rowGroupKind = (group: DomNode | null): "header" | "body" | "footer" => {
      if (group === null) return "body";
      const display = displayOf(group.id);
      if (display === "table-header-group") return "header";
      if (display === "table-footer-group") return "footer";
      if (display === "table-row-group") return "body";
      if (group.tag === "thead") return "header";
      if (group.tag === "tfoot") return "footer";
      return "body";
    };
    const headerGroups = groups.filter((g) => rowGroupKind(g.group) === "header");
    const bodyGroups = groups.filter((g) => rowGroupKind(g.group) === "body");
    const footerGroups = groups.filter((g) => rowGroupKind(g.group) === "footer");
    groups.length = 0;
    groups.push(...headerGroups, ...bodyGroups, ...footerGroups);

    // ---- occupancy placement (colspan/rowspan) ------------------------------
    type Placed = { spec: CellSpec; row: number; col: number; rowIndex: number };
    const allRows: { spec: RowSpec; groupEnd: number }[] = [];
    for (const g of groups) {
      const groupEnd = allRows.length + g.rows.length;
      for (const r of g.rows) allRows.push({ spec: r, groupEnd });
    }
    const occupied = new Map<string, number>();
    const okey = (r: number, c: number) => `${r},${c}`;
    const placedCells: Placed[] = [];
    let colCount = 0;
    for (let r = 0; r < allRows.length; r += 1) {
      let c = 0;
      const { spec, groupEnd } = allRows[r]!;
      for (const cell of spec.cells) {
        while (occupied.has(okey(r, c))) c += 1;
        const rowspan = cell.rowspan === 0 ? groupEnd - r : Math.min(cell.rowspan, groupEnd - r);
        for (let rr = r; rr < r + rowspan; rr += 1) {
          for (let cc = c; cc < c + cell.colspan; cc += 1) occupied.set(okey(rr, cc), placedCells.length);
        }
        placedCells.push({ spec: { ...cell, rowspan }, row: r, col: c, rowIndex: r });
        c += cell.colspan;
      }
    }
    for (const p of placedCells) colCount = Math.max(colCount, p.col + p.spec.colspan);
    const rowCount = allRows.length;
    const rtl = activeSpace === null && style["direction"] === "rtl";
    const area = (id: NodeId, row: number, col: number, rows: number, cols: number): TableBorderArea =>
      ({ node: id, row, col, rows, cols, style: childStyleOf(id) });
    let collapsed: ReturnType<typeof resolveTableBorders> | undefined;
    if (collapse && rowCount > 0 && colCount > 0) {
      const cells = placedCells.map(({ spec, row, col }) => area(spec.id, row, col, Math.min(rowCount - row, spec.rowspan), spec.colspan));
      const rows = allRows.map(({ spec }, r) => area(spec.id, r, 0, 1, colCount));
      const rowGroups: TableBorderArea[] = [];
      let row = 0;
      for (const g of groups) {
        if (g.group !== null && g.rows.length > 0) rowGroups.push(area(g.group.id, row, 0, g.rows.length, colCount));
        row += g.rows.length;
      }
      const cols: TableBorderArea[] = [];
      const colGroupRanges = new Map<NodeId, { start: number; count: number }>();
      let col = 0;
      for (const spec of columnSpecs) {
        const count = Math.min(spec.span, colCount - col);
        if (count <= 0) break;
        const target = area(spec.id, 0, col, rowCount, count);
        if (layoutNodeOf(spec.id)?.tag === "colgroup" || displayOf(spec.id) === "table-column-group") {
          colGroupRanges.set(spec.id, { start: col, count });
        } else {
          cols.push(target);
        }
        if (spec.group !== null) {
          const range = colGroupRanges.get(spec.group);
          if (range === undefined) colGroupRanges.set(spec.group, { start: col, count });
          else range.count += count;
        }
        col += count;
      }
      const colGroups = [...colGroupRanges].map(([id, { start, count }]) => area(id, 0, start, rowCount, count));
      collapsed = resolveTableBorders(cells, [...rows, ...rowGroups, ...cols, ...colGroups],
        { node: node.id, row: 0, col: 0, rows: rowCount, cols: colCount, style },
        (r, c) => occupied.get(okey(r, c)), rtl);
      border = collapsed.outer;
      contentWidth = forcedContentWidth ?? (intrinsic === "content" ? px(0) : intrinsic === true ? resolveWidth(style, containingWidth, margin, padding, border)
        : resolveNodeWidth(node, style, containingWidth, margin, padding, border));
    }
    const contentLeft = margin.left + border.left + padding.left;
    const contentTop = margin.top + border.top + padding.top;
    const collapsedPart = collapsed === undefined ? {} : { collapsedTableBorder: [] };
    const cellBorder = (p: Placed, i: number): Edges<Px> => collapsed?.insets[i] ?? (p.spec.cs === null ? ZERO_MARGIN : resolveBorder(p.spec.cs));
    const cellInsetsX = (p: Placed, i: number, w: number): number => {
      const inset = cellBorder(p, i);
      const pad = p.spec.cs === null ? ZERO_MARGIN : resolvePadding(p.spec.cs, w);
      return inset.left + inset.right + pad.left + pad.right;
    };

    // ---- column widths ------------------------------------------------------
    const colWidths = new Array<number>(colCount).fill(0);
    {
      let ci = 0;
      for (const spec of columnSpecs) {
        for (let s = 0; s < spec.span && ci < colCount; s += 1) {
          if (spec.width !== null && spec.width > colWidths[ci]!) {
            colWidths[ci] = spec.width;
          }
          ci += 1;
        }
      }
    }
    // Declared cell widths seed their columns (fixed layout reads only the
    // FIRST row per CSS 2.1 §17.5.2.1; spanning widths share across columns).
    for (const [i, p] of placedCells.entries()) {
      if (p.spec.cs === null) continue;
      if (fixedLayout && p.row !== 0) continue;
      const declaredWidth = declaredWidthOf(p.spec.cs, contentWidth);
      const minWidth = fixedLayout ? null : resolveSizingLength(p.spec.cs["minWidth"], contentWidth);
      if (declaredWidth === null && minWidth === null) continue;
      const w = Math.max(declaredWidth ?? 0, minWidth ?? 0) +
        (readBoxSizing(p.spec.cs) === "content-box" ? cellInsetsX(p, i, contentWidth) : 0);
      const per = Math.max(0, w - spacing.h * (p.spec.colspan - 1)) / p.spec.colspan;
      for (let c = p.col; c < p.col + p.spec.colspan && c < colCount; c += 1) {
        if (per > colWidths[c]!) colWidths[c] = per;
      }
    }

    const spacingTotalX = spacing.h * (colCount + 1);
    const outerWidth = (width: Px): number => buildBoxAtOrigin(margin, width, px(0), padding, border).marginBox.width;
    if (!fixedLayout) {
      const minimum = [...colWidths];
      const maximum = [...colWidths];
      for (const i of placedCells.map((_, index) => index).sort((a, b) => placedCells[a]!.spec.colspan - placedCells[b]!.spec.colspan)) {
        const p = placedCells[i]!;
        const cell = layoutNodeOf(p.spec.id);
        if (cell === undefined) continue;
        const end = p.col + p.spec.colspan;
        const inset = cellInsetsX(p, i, contentWidth);
        const spannedSpacing = spacing.h * (p.spec.colspan - 1);
        const min = Math.max(0, minContentInner(cell) + inset - spannedSpacing);
        const max = Math.max(min, maxContentInner(cell) + inset - spannedSpacing);
        const minDeficit = Math.max(0, min - minimum.slice(p.col, end).reduce((sum, n) => sum + n, 0)) / p.spec.colspan;
        const maxDeficit = Math.max(0, max - maximum.slice(p.col, end).reduce((sum, n) => sum + n, 0)) / p.spec.colspan;
        for (let c = p.col; c < end; c += 1) {
          minimum[c]! += minDeficit;
          maximum[c] = Math.max(minimum[c]!, maximum[c]! + maxDeficit);
        }
      }
      const minSum = minimum.reduce((sum, n) => sum + n, 0);
      const maxSum = maximum.reduce((sum, n) => sum + n, 0);
      const captionMinimum = captionIds.reduce((width, id) => Math.max(width, minContentMarginBox(id)), 0);
      const maxWidth = maxSum + spacingTotalX;
      const minimumWidth = Math.max(minSum + spacingTotalX, captionMinimum);
      const fitWidth = (offer: number): Px => px(Math.max(minimumWidth, intrinsic === "content" ? offer : autoWidth
        ? clampSize(px(offer), resolveSizingLength(style["minWidth"], containingWidth),
          resolveSizingLength(style["maxWidth"], containingWidth),
          padding.left + padding.right + border.left + border.right, readBoxSizing(style))
        : contentWidth));
      if (intrinsic !== undefined) {
        return { min: outerWidth(fitWidth(Math.min(contentWidth, maxWidth))), max: outerWidth(fitWidth(maxWidth)) };
      }
      contentWidth = fitWidth(Math.min(contentWidth, maxWidth));
      const trackWidth = contentWidth - spacingTotalX;
      if (maxSum > 0) {
        for (let c = 0; c < colCount; c += 1) {
          colWidths[c] = trackWidth >= maxSum ? maximum[c]! * (trackWidth / maxSum)
            : minimum[c]! + (maximum[c]! - minimum[c]!) * ((trackWidth - minSum) / (maxSum - minSum));
        }
      }
    }
    if (intrinsic !== undefined) {
      const width = outerWidth(contentWidth);
      return { min: width, max: width };
    }
    const availW = Math.max(0, contentWidth - spacingTotalX);
    const declaredSum = colWidths.reduce((a, w) => a + w, 0);
    const undecIdx = colWidths.map((w, i) => (w === 0 ? i : -1)).filter((i) => i >= 0);
    if (colCount > 0) {
      if (undecIdx.length > 0) {
        const per = Math.max(0, availW - declaredSum) / undecIdx.length;
        for (const i of undecIdx) colWidths[i] = per;
      } else if (declaredSum > 0 && declaredSum < availW) {
        const k = availW / declaredSum;
        for (let i = 0; i < colCount; i += 1) colWidths[i] = colWidths[i]! * k;
      }
    }
    const colX: number[] = [];
    {
      let acc = spacing.h;
      for (let i = 0; i < colCount; i += 1) {
        colX.push(acc);
        acc += colWidths[i]! + spacing.h;
      }
    }

    // ---- row heights: measure pass ------------------------------------------
    const naturalH: number[] = [];
    const cellFrags0: (Fragment | null)[] = [];
    const cellBandW = (p: Placed): number => {
      let w = 0;
      for (let c = p.col; c < p.col + p.spec.colspan && c < colCount; c += 1) w += colWidths[c]!;
      return w + spacing.h * (p.spec.colspan - 1);
    };
    const layoutCell = (p: Placed, i: number, w: number, h?: number): Fragment | null => {
      const borderOverride = collapsed?.insets[i];
      if (borderOverride !== undefined) tableCellBorders.set(p.spec.id, borderOverride);
      try {
        const cell = layoutNode(p.spec.id, px(w), undefined, h, undefined, px(Math.max(0, w - cellInsetsX(p, i, w))));
        return cell === null ? null : { ...cell, ...collapsedPart };
      } finally {
        if (borderOverride !== undefined) tableCellBorders.delete(p.spec.id);
      }
    };
    for (const [i, p] of placedCells.entries()) {
      const w = cellBandW(p);
      // Measure at the cell's column width — a cell's own `width` feeds the
      // COLUMN sizing above; the cell box itself is sized to its band (§17.5.2).
      const frag = layoutCell(p, i, w);
      cellFrags0.push(frag);
      if (frag === null) naturalH.push(0);
      else {
        const boxHeight = frag.box.marginBox.height;
        const flowHeight = frag.contentFlowHeight ?? frag.box.contentBox.height;
        naturalH.push(boxHeight + Math.max(0, flowHeight - frag.box.contentBox.height));
      }
    }
    const rowStyles = allRows.map(({ spec }) => childStyleOf(spec.id));
    const rowH = rowStyles.map((style) => resolveSizingLength(style?.["height"]) ?? 0);
    // Non-spanning cells set their row; spanning cells share any deficit over
    // their spanned rows equally (analogous to the grid row-span rule).
    const measuredCells = placedCells.map((p, i) => ({ row: p.row, rows: Math.min(p.spec.rowspan, rowCount - p.row), height: naturalH[i]! }));
    measuredCells.sort((a, b) => a.rows - b.rows);
    for (const { row, rows, height } of measuredCells) {
      if (rows === 1) {
        rowH[row] = Math.max(rowH[row]!, height);
        continue;
      }
      const bandHeight = rowH.slice(row, row + rows).reduce((a, h) => a + h, 0) + spacing.v * (rows - 1);
      const extra = Math.max(0, height - bandHeight) / rows;
      for (let r = row; r < row + rows; r += 1) rowH[r]! += extra;
    }
    // Row baseline (CSS 2.1 §17.5.3): the deepest first-line baseline among
    // baseline-aligned cells that originate in the row, including a rowspan
    // cell (its first line belongs to that row). Content shifts down to meet
    // it. Only a single-row cell grows the row by its own height plus the
    // shift; a span already covers later rows.
    const cellBaselineOff = placedCells.map((_cell, i) => {
      const frag = cellFrags0[i];
      if (frag === undefined || frag === null) return 0;
      return frag.firstBaseline ?? (frag.box.contentBox.y + frag.box.contentBox.height);
    });
    const rowBaseline = new Array<number | undefined>(rowCount);
    const rowsWithContentBaseline = new Set<number>();
    placedCells.forEach((p, i) => {
      if (readVerticalAlign(p.spec.cs).kind !== "baseline") return;
      if (cellFrags0[i]?.firstBaseline !== undefined) rowsWithContentBaseline.add(p.row);
      const offset = cellBaselineOff[i]!;
      rowBaseline[p.row] = Math.max(rowBaseline[p.row] ?? offset, offset);
    });
    placedCells.forEach((p, i) => {
      if (p.spec.rowspan !== 1) return;
      if (readVerticalAlign(p.spec.cs).kind !== "baseline") return;
      const extra = rowBaseline[p.row]! - cellBaselineOff[i]!;
      if (extra > 0) rowH[p.row] = Math.max(rowH[p.row]!, naturalH[i]! + extra);
    });
    const spacingTotalY = spacing.v * (rowCount + 1);
    const rowMinTotal = rowH.reduce((sum, h) => sum + h, 0);
    const gridMinimum = px(rowMinTotal + spacingTotalY);
    const gridTarget = forceContentHeight ?? resolveHeight(style, gridMinimum, padding, border, containingHeight);
    const rowTarget = gridTarget - spacingTotalY;
    if (rowCount > 0 && rowTarget > rowMinTotal) {
      const percentages = rowStyles.map((style) => percentOf(style?.["height"]) ?? 0);
      const fixed = rowStyles.map((style) => resolveSizingLength(style?.["height"]) !== null);
      const extraInsets = new Array<number>(rowCount).fill(0);
      for (const [index, { spec, row }] of placedCells.entries()) {
        if (spec.rowspan !== 1 || spec.cs === null) continue;
        const height = spec.cs["height"];
        const percentage = percentOf(height) ?? 0;
        if (percentage > percentages[row]!) {
          percentages[row] = percentage;
          const inset = cellBorder(placedCells[index]!, index);
          const pad = resolvePadding(spec.cs, cellBandW(placedCells[index]!));
          extraInsets[row] = readBoxSizing(spec.cs) === "content-box" ? inset.top + inset.bottom + pad.top + pad.bottom : 0;
        }
        fixed[row] ||= resolveSizingLength(height) !== null;
      }
      let percentRemaining = 100;
      const reference = rowH.map((height, row) => {
        const percent = Math.min(percentRemaining, percentages[row]!);
        percentRemaining -= percent;
        return Math.max(height, percent > 0 ? rowTarget * percent / 100 + extraInsets[row]! : 0);
      });
      const referenceTotal = reference.reduce((sum, h) => sum + h, 0);
      if (rowTarget <= referenceTotal) {
        const ratio = (rowTarget - rowMinTotal) / (referenceTotal - rowMinTotal);
        for (let i = 0; i < rowCount; i += 1) rowH[i]! += (reference[i]! - rowH[i]!) * ratio;
      } else {
        const indices = rowH.map((_, i) => i);
        const flexible = indices.filter((i) => percentages[i] === 0 && !fixed[i]);
        const percentRows = indices.filter((i) => percentages[i]! > 0);
        const recipients = new Set(flexible.length > 0 ? flexible : percentRows.length > 0 ? percentRows : indices);
        const preferred = [...recipients].reduce((sum, i) => sum + reference[i]!, 0);
        const remaining = rowTarget - referenceTotal;
        for (let i = 0; i < rowCount; i += 1) {
          rowH[i] = reference[i]! + (recipients.has(i)
            ? remaining * (preferred > 0 ? reference[i]! / preferred : 1 / recipients.size) : 0);
        }
      }
    }
    const rowY: number[] = [];
    {
      let acc = spacing.v;
      for (let r = 0; r < rowCount; r += 1) {
        rowY.push(acc);
        acc += rowH[r]! + spacing.v;
      }
    }
    const gridH = spacing.v * (rowCount + 1) + rowH.reduce((a, h) => a + h, 0);
    const columnX = (col: number, width: number): number => rtl ? contentWidth - colX[col]! - width : colX[col]!;

    const laidCaptions: { frag: Fragment; h: number; side: "top" | "bottom" }[] = [];
    for (const id of captionIds) {
      const frag = layoutNode(id, contentWidth);
      if (frag === null) continue;
      const cs = childStyleOf(id);
      const side = cs !== null && cs["captionSide"] === "bottom" ? "bottom" : "top";
      laidCaptions.push({ frag, h: Number(frag.box.marginBox.height), side });
    }
    const topH = laidCaptions.filter((c) => c.side === "top").reduce((sum, c) => sum + c.h, 0);
    const bottomH = laidCaptions.filter((c) => c.side === "bottom").reduce((sum, c) => sum + c.h, 0);

    // ---- second pass: cells fill their band; vertical-align shifts content ---
    const finalFrags: (Fragment | null)[] = [...cellFrags0];
    placedCells.forEach((p, i) => {
      const frag0 = cellFrags0[i];
      if (frag0 === undefined || frag0 === null) return;
      const w = cellBandW(p);
      let bandH = 0;
      for (let r = p.row; r < p.row + p.spec.rowspan && r < rowCount; r += 1) bandH += rowH[r]!;
      bandH += spacing.v * (p.spec.rowspan - 1);
      const cs = p.spec.cs;
      const pad = cs === null ? ZERO_MARGIN : resolvePadding(cs, w);
      const bd = cellBorder(p, i);
      const innerTop = pad.top + bd.top;
      const innerBot = pad.bottom + bd.bottom;
      // The cell box fills the whole band (§17.5.3: the cell's height IS the
      // row height); content aligns inside via vertical-align.
      let frag = frag0;
      if (bandH > frag0.box.marginBox.height) {
        const re = layoutCell(p, i, w, Math.max(0, bandH - innerTop - innerBot));
        if (re !== null) {
          dropFragmentTree(frag);
          frag = re;
        }
      }
      // vertical-align: shift the cell's CONTENT inside its band box. The
      // forced re-layout already made the box band-tall; children still sit at
      // the content top, so middle/bottom offsets move them down.
      const contentH = frag.contentFlowHeight ?? Math.max(0, naturalH[i]! - innerTop - innerBot);
      const innerH = Number(frag.box.contentBox.height);
      const va = readVerticalAlign(cs);
      let dy = 0;
      if (va.kind === "baseline") {
        dy = Math.max(0, rowBaseline[p.row]! - cellBaselineOff[i]!);
      } else if (va.kind === "middle") dy = Math.max(0, innerH - contentH) / 2;
      else if (va.kind === "bottom") dy = Math.max(0, innerH - contentH);
      else if (va.kind === "length") dy = va.len;
      else if (va.kind === "percent") dy = (va.pct / 100) * innerH;
      // sub/super/top/text-* stay at the top of the band.
      if (dy > 0) {
        for (const cid of frag.children) {
          const cfrag = fragments.get(cid);
          if (cfrag !== undefined) fragments.set(cid, offsetFragment(cfrag, 0, dy));
        }
      }
      finalFrags[i] = frag;
    });

    // ---- fragment assembly --------------------------------------------------
    // Column and column-group boxes span the columns they size and the full
    // row grid, and they are the table's first children so their backgrounds
    // paint under the cells. Rows carry their cells in row-local coordinates
    // (cell x = column offset, cell y = 0 at the band top). Explicit groups
    // wrap their rows in a group fragment; bare rows hang off the table
    // directly (anonymous group box elided — noted in the doc comment).
    const tableChildIds: FragmentId[] = [];
    {
      const spanBox = (start: number, span: number): { x: number; w: number } | null => {
        if (span <= 0 || start >= colCount) return null;
        const n = Math.min(span, colCount - start);
        let w = 0;
        for (let c = 0; c < n; c += 1) w += colWidths[start + c]!;
        w += spacing.h * (n - 1);
        return { x: columnX(start, w), w };
      };
      let ci = 0;
      const placedCols: { id: NodeId; start: number; span: number; group: NodeId | null }[] = [];
      for (const spec of columnSpecs) {
        let used = 0;
        for (let s = 0; s < spec.span && ci < colCount; s += 1) {
          used += 1;
          ci += 1;
        }
        placedCols.push({ id: spec.id, start: ci - used, span: used, group: spec.group });
      }
      const columnY = contentTop + topH + spacing.v;
      const columnHeight = Math.max(0, gridH - 2 * spacing.v);
      let index = 0;
      while (index < placedCols.length) {
        const spec = placedCols[index]!;
        if (spec.group !== null) {
          const groupId = spec.group;
          const cols: typeof placedCols = [];
          while (index < placedCols.length && placedCols[index]!.group === groupId) {
            cols.push(placedCols[index]!);
            index += 1;
          }
          const boxes = cols
            .map((col) => ({ col, box: spanBox(col.start, col.span) }))
            .filter((entry): entry is { col: (typeof cols)[number]; box: { x: number; w: number } } => entry.box !== null);
          if (boxes.length === 0) continue;
          const startX = boxes[rtl ? boxes.length - 1 : 0]!.box.x;
          const end = boxes[rtl ? 0 : boxes.length - 1]!.box;
          const groupW = end.x + end.w - startX;
          const colIds: FragmentId[] = [];
          for (const { col, box: area } of boxes) {
            const colBox = buildBoxAtOrigin(ZERO_MARGIN, px(area.w), px(columnHeight));
            colIds.push(register(offsetFragment({ node: col.id, box: colBox, children: [], ...collapsedPart }, area.x - startX, 0)));
          }
          const groupBox = buildBoxAtOrigin(ZERO_MARGIN, px(groupW), px(columnHeight));
          tableChildIds.push(
            register(offsetFragment({ node: groupId, box: groupBox, children: colIds, ...collapsedPart }, contentLeft + startX, columnY)),
          );
        } else {
          const area = spanBox(spec.start, spec.span);
          index += 1;
          if (area === null) continue;
          const colBox = buildBoxAtOrigin(ZERO_MARGIN, px(area.w), px(columnHeight));
          tableChildIds.push(
            register(offsetFragment({ node: spec.id, box: colBox, children: [], ...collapsedPart }, contentLeft + area.x, columnY)),
          );
        }
      }
    }
    {
      let ri = 0;
      const rowWidth = px(Math.max(0, contentWidth - 2 * spacing.h));
      for (const g of groups) {
        if (g.rows.length === 0) continue;
        const gTop = rowY[ri]!;
        const groupRowIds: FragmentId[] = [];
        for (const r of g.rows) {
          const cellIds: FragmentId[] = [];
          for (let i = 0; i < placedCells.length; i += 1) {
            const p = placedCells[i]!;
            if (p.row !== ri) continue;
            const frag = finalFrags[i];
            if (frag === undefined || frag === null) continue;
            cellIds.push(register(offsetFragment(frag, columnX(p.col, cellBandW(p)) - spacing.h, 0)));
          }
          const rowBox = buildBoxAtOrigin(ZERO_MARGIN, rowWidth, px(rowH[ri]!));
          const rowFrag = { node: r.id, box: rowBox, children: cellIds, ...collapsedPart };
          if (g.group === null) {
            tableChildIds.push(register(offsetFragment(rowFrag, contentLeft + spacing.h, contentTop + topH + rowY[ri]!)));
          } else {
            groupRowIds.push(register(offsetFragment(rowFrag, 0, rowY[ri]! - gTop)));
          }
          ri += 1;
        }
        if (g.group !== null) {
          const lastRi = ri - 1;
          const gBottom = rowY[lastRi]! + rowH[lastRi]!;
          const groupBox = buildBoxAtOrigin(ZERO_MARGIN, rowWidth, px(gBottom - gTop));
          tableChildIds.push(
            register(
              offsetFragment({ node: g.group.id, box: groupBox, children: groupRowIds, ...collapsedPart }, contentLeft + spacing.h, contentTop + topH + gTop),
            ),
          );
        }
      }
    }
    let topY = 0;
    let bottomY = topH + gridH;
    for (const cap of laidCaptions) {
      if (cap.side === "top") {
        tableChildIds.push(register(offsetFragment(cap.frag, contentLeft, contentTop + topY)));
        topY += cap.h;
      } else {
        tableChildIds.push(register(offsetFragment(cap.frag, contentLeft, contentTop + bottomY)));
        bottomY += cap.h;
      }
    }

    const contentHeight = px(topH + Math.max(gridTarget, gridH) + bottomH);
    const box = buildBoxAtOrigin(margin, contentWidth, contentHeight, padding, border);
    const rowContentEnd = new Map<number, number>();
    for (const [i, { row }] of placedCells.entries()) {
      if (rowsWithContentBaseline.has(row) || (row !== 0 && row !== rowCount - 1)) continue;
      const cell = finalFrags[i];
      if (cell != null) {
        const end = Number(cell.box.contentBox.y + cell.box.contentBox.height);
        rowContentEnd.set(row, Math.max(rowContentEnd.get(row) ?? end, end));
      }
    }
    const tableBaseline = (row: number): Px => {
      const baseline = rowContentEnd.get(row) ?? rowBaseline[row];
      return baseline === undefined ? box.marginBox.height : px(contentTop + topH + rowY[row]! + baseline);
    };
    const firstBaseline = tableBaseline(0);
    const lastBaseline = tableBaseline(rowCount - 1);
    if (collapsed === undefined) return { node: node.id, box, children: tableChildIds, firstBaseline, lastBaseline };
    const junctions = (tracks: typeof collapsed.horizontal): ReadonlyMap<string, number> => {
      const widths = new Map<string, number>();
      for (const { line, segment, side } of tracks) {
        for (const point of [segment, segment + 1]) {
          const key = okey(line, point);
          widths.set(key, Math.max(widths.get(key) ?? 0, side.width / 2));
        }
      }
      return widths;
    };
    const horizontalJunctions = junctions(collapsed.horizontal);
    const verticalJunctions = junctions(collapsed.vertical);
    const x = (column: number): number => {
      const offset = column === colCount ? contentWidth : colX[column]!;
      return contentLeft + (rtl ? contentWidth - offset : offset);
    };
    const y = (row: number): number => contentTop + topH + (row === rowCount ? gridH : rowY[row]!);
    const horizontal = collapsed.horizontal.map(({ line, segment, side, source, precedence }) => {
      const x1 = x(segment);
      const x2 = x(segment + 1);
      const first = verticalJunctions.get(okey(rtl ? segment + 1 : segment, line)) ?? 0;
      const last = verticalJunctions.get(okey(rtl ? segment : segment + 1, line)) ?? 0;
      return { rect: makeRect(px(Math.min(x1, x2) - first), px(y(line) - side.width / 2), px(Math.abs(x2 - x1) + first + last), side.width),
        side, source, precedence, vertical: false };
    });
    const vertical = collapsed.vertical.map(({ line, segment, side, source, precedence }) => {
      const top = horizontalJunctions.get(okey(segment, line)) ?? 0;
      const bottom = horizontalJunctions.get(okey(segment + 1, line)) ?? 0;
      return { rect: makeRect(px(x(line) - side.width / 2), px(y(segment) - top), side.width, px(y(segment + 1) - y(segment) + top + bottom)),
        side, source, precedence, vertical: true };
    });
    const strokes = [...horizontal, ...vertical]
      .sort((a, b) => a.side.width - b.side.width || a.precedence - b.precedence)
      .map(({ rect, side, source, vertical }) => ({ rect, side, ...(activeSpace === null ? { source } : {}), vertical }));
    return { node: node.id, box, children: tableChildIds, firstBaseline, lastBaseline, collapsedTableBorder: strokes };
  }

  if (resume) {
    const { plan, first, end, tree: previous } = resume;
    const { deferredTop: _top, deferredBottom: _bottom, ...base } = plan.base;
    const selected = new Map<FragmentId, Fragment>();
    const carry = (id: FragmentId) => {
      if (selected.has(id)) return;
      const fragment = previous.fragments.get(id);
      if (!fragment) throw resumeMiss;
      selected.set(id, fragment);
      for (const child of fragment.children) carry(child);
    };
    nextId = resume.nextId;
    for (let i = first; i < end; i++) {
      const row = plan.rows[i]!;
      const id = row.id!;
      const shell = base.fragments.get(id)!;
      const old = previous.fragments.get(id)!;
      if (old !== shell) {
        selected.set(id, old);
        for (const child of old.children) carry(child);
        continue;
      }
      const block = layoutNode(row.node, row.width, row.height);
      if (!block || postLayout || generatedNodes.size || absStack[0]!.items.length || block.inlineBoxes ||
          block.coordinateTransform || block.paintOffset || block.paintChildren || block.node !== shell.node) throw resumeMiss;
      const placed = offsetFragment(block, shell.box.x - block.box.x, shell.box.y - block.box.y);
      for (const part of ["marginBox", "borderBox", "paddingBox", "contentBox"] as const) {
        const a = placed.box[part], b = shell.box[part];
        if (a.x !== b.x || a.y !== b.y || a.width !== b.width || a.height !== b.height) throw resumeMiss;
      }
      fragments.set(id, placed);
    }
    finishFragments(fragments);
    for (const [id, fragment] of fragments) selected.set(id, fragment);
    const result = Object.freeze({ ...base, fragments: new ViewportFragments(base.fragments, Object.freeze(selected)),
      ...(first ? { deferredBottom: plan.rows[first - 1]!.bottom } : {}),
      ...(end < plan.rows.length ? { deferredTop: plan.rows[end]!.top } : {}) }) as FragmentTree;
    rowWindows.set(result.fragments, { plan, first, end, tree: result, nextId });
    return result;
  }

  // Lay out from the document root (its containing block is the viewport, at
  // origin). The root is never offset. A well-formed DomTree's root is the
  // `document`, which always produces a fragment; the fallback keeps `layout`
  // total for a degenerate (rootless) tree.
  const pendingRoot = beginNode(dom.root, viewportWidth);
  const rootFrag =
    (pendingRoot && "next" in pendingRoot ? yield* pendingRoot : pendingRoot) ??
    ({
      node: dom.root,
      box: buildBoxAtOrigin(ZERO_MARGIN, viewportWidth, px(0)),
      children: [],
    } satisfies Fragment);
  // Quirks-mode full-canvas root (task 9.4; Requirement 17.4): an auto-height
  // root stretches to fill at least the viewport height, so a short document
  // still paints a full-viewport canvas. Standards mode (the default) and a
  // root already taller than the viewport are left byte-for-byte unchanged.
  const root = register(quirksMode ? stretchRootToViewport(rootFrag, viewportHeight) : rootFrag);

  // ---- initial-containing-block drain --------------------------------------
  // Absolute boxes that found no positioned ancestor land here and resolve
  // against the ICB = the viewport box anchored at the DOCUMENT origin
  // (scroll-independent). `fixed` boxes anchor to the CURRENT viewport rect —
  // their offsets resolve from `scrollY`, which is what keeps them pinned
  // across scroll repaints (layout re-runs per repaint with a new scrollY).
  let fixed: Map<FragmentId, Fragment> | undefined;
  const icbItems = absStack[0]!.items;
  if (icbItems.length > 0) {
    const staticParents = new Set<NodeId>();
    for (const { staticParentPosition } of icbItems) {
      if (staticParentPosition !== undefined) staticParents.add(staticParentPosition.parent);
    }
    const staticParentBoxes = new Map<NodeId, Rect>();
    if (staticParents.size > 0) {
      walkFragmentPositions({ root, fragments } as unknown as FragmentTree, (fragment, x, y, _id, matrix) => {
        if (!staticParents.delete(fragment.node)) return undefined;
        const box = fragment.box.marginBox;
        staticParentBoxes.set(fragment.node, projectRect(box, x, y, matrix));
        return staticParents.size === 0 ? true : undefined;
      });
    }
    // Reorder with the same stacking rule as `layoutBlock`: negative-z
    // positioned boxes under in-flow root content, z ≥ 0 over it.
    const slots = (rootFrag.children as FragmentId[]).map((id) => ({
      id,
      group: 1,
      z: 0,
    }));
    for (const item of icbItems) {
      const childStyle = childStyleOf(item.childNodeId);
      const edgeLeft = item.fixed ? scrollX : 0;
      const edgeTop = item.fixed ? scrollY : 0;
      const origin = item.staticParentPosition;
      const parentBox = origin === undefined ? undefined : staticParentBoxes.get(origin.parent);
      const staticPosition = origin === undefined || parentBox === undefined
        ? { x: edgeLeft + Math.max(0, item.staticBfcX), y: edgeTop + Math.max(0, item.staticBfcY) }
        : origin.space === null ? {
          x: edgeLeft + parentBox.x + origin.inline,
          y: edgeTop + parentBox.y + origin.block,
          fromRight: origin.fromRight === true,
        } : {
          x: edgeLeft + parentBox.x + (origin.space.blockFlip ? parentBox.width - origin.block : origin.block),
          y: edgeTop + parentBox.y + (origin.space.inlineFlip ? parentBox.height - origin.inline : origin.inline),
          fromRight: origin.space.blockFlip,
          fromBottom: origin.space.inlineFlip,
        };
      const placed = placeAbsoluteFragment(
        layoutPositionedNode,
        item.childNodeId,
        childStyle,
        viewportWidth,
        viewportHeight,
        edgeLeft,
        edgeTop,
        staticPosition,
        (fid) => fragments.get(fid),
        maxContentMarginBox,
        minContentMarginBox,
      );
      if (placed !== null) {
        const z = readZIndex(childStyle);
        const id = register(placed);
        slots.push({ id, group: z < 0 ? 0 : 2, z });
        if (item.fixed) (fixed ??= new Map()).set(id, fragments.get(id)!);
      }
    }
    const ordered = slots.sort((a, b) => a.group - b.group || a.z - b.z).map((s) => s.id);
    const children = rootFrag.children as FragmentId[];
    children.length = 0;
    children.push(...ordered);
  }

  const html = dom.nodes.get(dom.root)?.children.find((id) => dom.nodes.get(id)?.tag === "html");
  const body = html === undefined ? undefined : dom.nodes.get(html)?.children.find((id) => dom.nodes.get(id)?.tag === "body");
  const htmlOverflow = html === undefined ? undefined : physicalStyleOf(html);
  const viewportOverflowSource = body !== undefined && htmlOverflow !== undefined &&
      [htmlOverflow["overflow"], htmlOverflow["overflowX"], htmlOverflow["overflowY"]].every((value) => value === undefined || value === "visible")
    ? body : html;
  const sticky = postLayout & stickyPass ? stickyBranch(root) : undefined;
  if (sticky) positionStickyFragments(sticky, fragments, viewportWidth, viewportHeight, scrollX, scrollY, options?.scrollOffsets);
  const listMarkers = postLayout & markerPass ? layoutTextMarkers(root) : undefined;
  const scrollOffsets = options?.scrollOffsets;
  if (Number.isFinite(deferredTop) || Number.isFinite(deferredBottom)) {
    incr?.entries.clear();
    incr?.flow?.clear();
  }
  const tree = {
    ...(Number.isFinite(deferredTop) ? { deferredTop } : {}),
    ...(Number.isFinite(deferredBottom) ? { deferredBottom } : {}),
    ...(options?.deferGlyphs ? { viewportPinned: !!(sticky || fixed) } : {}),
    root, fragments: deferred ?? fragments,
    viewport: makeRect(px(0), px(0), viewportWidth, viewportHeight),
    ...(viewportOverflowSource === undefined ? {} : { viewportOverflowSource }),
    ...(scrollOffsets !== undefined && scrollOffsets.size > 0 ? { scrollOffsets: new Map(scrollOffsets) } : {}),
    ...(listMarkers?.size ? { listMarkers } : {}),
  } as unknown as FragmentTree;
  if (incr !== undefined) incr.nextId = nextId;
  finishFragments(fragments, !retained && !flow?.forPaint ? flow?.sequence : undefined);
  Object.freeze(fragments);
  if (deferredRows && !deferred && !sticky && !fixed && !postLayout && !scrollOffsets?.size &&
      !generatedNodes.size && !icbItems.length && deferredRows.every((row, i) => {
        const shell = row.id === undefined ? undefined : fragments.get(row.id);
        return shell && shell.node === row.node && !shell.children.length && !shell.paintOffset &&
          !shell.coordinateTransform && !shell.inlineBoxes && (!i || deferredRows![i - 1]!.bottom <= row.top);
      })) {
    const plan = { base: tree, rows: deferredRows, views: new Map() };
    rowWindows.set(tree.fragments, { plan, tree, nextId, first: 0, end: 0 });
  }
  if (sticky || fixed) scrollConstraints.set(tree, { base: tree.fragments, x: scrollX, y: scrollY, fixed, sticky });
  return deepFreeze(tree);

  function layoutTextMarkers(root: FragmentId): NonNullable<FragmentTree["listMarkers"]> {
    const markers = new Map<FragmentId, ListMarker>();
    const listItemStyle = (fragment: Fragment): ComputedStyle | undefined => {
      const style = fragment.paintStyle ?? (layoutNodeOf(fragment.node)?.kind === "element"
        ? physicalStyleOf(fragment.node) : undefined);
      return style?.display === "list-item" ? style : undefined;
    };
    const ancestors: number[] = [];
    const visit = (id: FragmentId): void => {
      const parent = fragments.get(id);
      if (parent === undefined || (deferred && parent.node === retained?.owner)) return;
      const list = layoutNodeOf(parent.node);
      const direction = listCounterDirection(list);
      const count = direction === -1
        ? parent.children.reduce((count, child) => {
          const fragment = fragments.get(child);
          return fragment !== undefined && listItemStyle(fragment) !== undefined ? count + 1 : count;
        }, 0) : 0;
      let ordinal = startListItemCounter(list, direction, count);
      for (const child of parent.children) {
        const fragment = fragments.get(child);
        if (fragment === undefined) continue;
        const style = listItemStyle(fragment);
        if (style !== undefined) {
          const item = layoutNodeOf(fragment.node);
          ordinal = advanceListItemCounter(ordinal, direction, item, style);
          const markerStyle = style["markerStyle"] as ComputedStyle | undefined;
          const label = style["listStylePosition"] === "inside" ? undefined
            : listMarkerText(style["listStyleType"], markerStyle?.["content"], ordinal, ancestors);
          if (label !== undefined) {
            const textStyle = markerStyle ?? style;
            const font = { ...fontForNode(textStyle, item) };
            if (markerStyle === undefined) {
              font.css = { ...font.css, variantNumeric: DEFAULT_MARKER_TEXT_STYLE.fontVariantNumeric };
            }
            const shaped = shapeWordUnits(shaper, label, font, readSpacing(textStyle["letterSpacing"]));
            const { contentBox, marginBox } = fragment.box;
            const baseline = fragment.firstBaseline === undefined ? controlTextBounds(style, item).above
              : marginBox.y + fragment.firstBaseline - contentBox.y;
            const fontStyle = font.css?.style;
            markers.set(child, {
              offset: { x: px(readDirection(style) === "rtl" ? contentBox.width : -shaped.advance), y: px(baseline) },
              run: {
                fontSize: textStyle.fontSize, fontWeight: readFontWeight(textStyle),
                synthesizeBold: synthesizeBoldAllowed(font.css), synthesizeStyle: synthesizeStyleAllowed(font.css),
                glyphs: shaped.glyphs.map((glyph) => ({
                  glyphId: glyph.glyphId, faceIndex: glyph.faceIndex, advance: px(glyph.advance),
                  x: px(glyph.dx), y: px(glyph.dy), atBaseline: true,
                  ...(fontStyle === "italic" || fontStyle === "oblique" ? { fontStyle } : {}),
                  ...(glyph.invisible === undefined ? {} : { invisible: glyph.invisible }),
                  ...(glyph.sizeScale === undefined ? {} : { sizeScale: glyph.sizeScale }),
                  ...(glyph.variations === undefined ? {} : { variations: glyph.variations }),
                })),
              },
            });
          }
        }
        if (fragment.children.length > 0) {
          if (style !== undefined) ancestors.push(ordinal);
          visit(child);
          if (style !== undefined) ancestors.pop();
        }
      }
    };
    visit(root);
    return markers;
  }

  function stickyBranch(id: FragmentId, cbStyle?: ComputedStyle): StickyBranch | undefined {
    const fragment = fragments.get(id);
    if (!fragment || (deferred && fragment.node === retained?.owner)) return undefined;
    const node = layoutNodeOf(fragment.node);
    const style = fragment.paintStyle ?? (node?.kind === "element" ? physicalStyleOf(fragment.node) : undefined);
    let children: StickyBranch[] | undefined;
    for (const child of fragment.children) {
      const branch = stickyBranch(child, style);
      if (branch) (children ??= []).push(branch);
    }
    const sticky = style?.["position"] === "sticky";
    if (!sticky && !children) return undefined;
    return {
      id, children, style: sticky ? style : undefined, base: sticky ? fragment : undefined,
      mode: cbStyle === undefined ? "horizontal-tb" : readWritingMode(cbStyle),
      rtl: cbStyle !== undefined && readDirection(cbStyle) === "rtl",
      scrollContainer: style !== undefined && node?.tag !== "html" && fragment.node !== viewportOverflowSource && isScrollContainer(style),
    };
  }
}

interface StickyBranch {
  id: FragmentId;
  base: Fragment | undefined;
  style: ComputedStyle | undefined;
  mode: string;
  rtl: boolean;
  scrollContainer: boolean;
  children: StickyBranch[] | undefined;
}

interface ScrollConstraints {
  base: FragmentTree["fragments"];
  x: number;
  y: number;
  fixed: Map<FragmentId, Fragment> | undefined;
  sticky: StickyBranch | undefined;
}

const scrollConstraints = new WeakMap<FragmentTree, ScrollConstraints>();

export function projectScrollLayout(tree: FragmentTree, scrollX: number, scrollY: number,
  scrollOffsets?: FragmentTree["scrollOffsets"]): FragmentTree | undefined {
  const plan = scrollConstraints.get(tree);
  if (!plan || !tree.viewport) return undefined;
  const changes = new Map<FragmentId, Fragment>();
  if (plan.fixed) {
    const dx = scrollX - plan.x;
    const dy = scrollY - plan.y;
    for (const [id, base] of plan.fixed) {
      changes.set(id, dx || dy ? deepFreeze(offsetFragment(base, dx, dy)) : base);
    }
  }
  if (plan.sticky) positionStickyFragments(plan.sticky, {
    get: id => changes.get(id) ?? plan.base.get(id),
    set: (id, fragment) => changes.set(id, fragment),
  }, tree.viewport.width, tree.viewport.height, scrollX, scrollY, scrollOffsets);
  const fragments = new ProjectedFragments(plan.base, changes);
  const { scrollOffsets: _previous, ...rest } = tree;
  const next = Object.freeze({ ...rest, fragments,
    ...(scrollOffsets?.size ? { scrollOffsets: deepFreeze(new Map(scrollOffsets)) } : {}) }) as FragmentTree;
  scrollConstraints.set(next, plan);
  return next;
}

function positionStickyFragments(root: StickyBranch, fragments: Pick<Map<FragmentId, Fragment>, "get" | "set">,
  viewportWidth: number, viewportHeight: number, scrollX: number, scrollY: number,
  scrollOffsets: FragmentTree["scrollOffsets"]): void {
  type EdgesOfScrollport = { x: number; y: number; width: number; height: number };
  const absoluteBox = (r: Rect, x: number, y: number): EdgesOfScrollport => ({
    x: r.x + x, y: r.y + y, width: r.width, height: r.height,
  });
  const visit = (branch: StickyBranch, x: number, y: number, containing: EdgesOfScrollport,
    scrollport: EdgesOfScrollport): void => {
    let fragment = branch.base ?? fragments.get(branch.id);
    if (!fragment) return;
    const style = branch.style;
    if (style) {
      const border = absoluteBox(fragment.box.borderBox, x, y);
      const margin = absoluteBox(fragment.box.marginBox, x, y);
      const mode = branch.mode;
      const rtl = branch.rtl;
      const left = readInsetValue(style, "left", scrollport.width);
      const right = readInsetValue(style, "right", scrollport.width);
      const top = readInsetValue(style, "top", scrollport.height);
      const bottom = readInsetValue(style, "bottom", scrollport.height);
      const dx = stickyAxisOffset(border.x, border.width, margin.x, margin.width,
        containing.x, containing.width, scrollport.x, scrollport.width, left, right,
        mode === "horizontal-tb" ? rtl : mode.endsWith("-rl"));
      const dy = stickyAxisOffset(border.y, border.height, margin.y, margin.height,
        containing.y, containing.height, scrollport.y, scrollport.height, top, bottom,
        mode !== "horizontal-tb" && (mode === "sideways-lr") !== rtl);
      if (dx !== 0 || dy !== 0) {
        fragment = offsetFragment(fragment, dx, dy);
      }
      fragments.set(branch.id, deepFreeze(fragment));
    }
    if (!branch.children) return;
    const bounds = absoluteBox(fragment.box.contentBox, x, y);
    if (branch.scrollContainer) {
      const offset = scrollOffsets?.get(fragment.node);
      scrollport = absoluteBox(fragment.box.paddingBox, x + (offset?.x ?? 0), y + (offset?.y ?? 0));
      const endX = Math.max(bounds.x + bounds.width, scrollport.x + scrollport.width);
      const endY = Math.max(bounds.y + bounds.height, scrollport.y + scrollport.height);
      bounds.x = Math.min(bounds.x, scrollport.x);
      bounds.y = Math.min(bounds.y, scrollport.y);
      bounds.width = endX - bounds.x;
      bounds.height = endY - bounds.y;
    }
    const childX = x + fragment.box.marginBox.x;
    const childY = y + fragment.box.marginBox.y;
    for (const child of branch.children) visit(child, childX, childY, bounds, scrollport);
  };
  const viewport = { x: 0, y: 0, width: viewportWidth, height: viewportHeight };
  visit(root, 0, 0, viewport, { ...viewport, x: scrollX, y: scrollY });
}

function listInteger(value: string | undefined): number | undefined {
  const token = /^[\t\n\f\r ]*([+-]?\d+)/.exec(value ?? "")?.[1];
  const number = Number(token);
  return Number.isSafeInteger(number) ? number : undefined;
}

function listCounterDirection(list: DomNode | undefined): 1 | -1 {
  return list?.tag === "ol" && list.attrs?.has("reversed") === true ? -1 : 1;
}

function startListItemCounter(list: DomNode | undefined, direction: number, count: number): number {
  const start = list?.tag === "ol" ? listInteger(list.attrs?.get("start")) : undefined;
  return (start ?? (direction === -1 ? count : 1)) - direction;
}

function advanceListItemCounter(previous: number, direction: number, item: DomNode | undefined, style: ComputedStyle): number {
  const value = item?.tag === "li" ? listInteger(item.attrs?.get("value")) : undefined;
  const increment = listItemCounter(style["counterIncrement"], "increment");
  return listItemCounter(style["counterSet"], "set") ?? value ?? previous + (increment ?? direction);
}

function insideBulletText(type: unknown): string | undefined {
  if (type === "disc") return "• ";
  if (type === "circle") return "◦ ";
  if (type === "square") return "▪ ";
  return undefined;
}

const ROMAN_NUMERALS = [
  [1000, "M"], [900, "CM"], [500, "D"], [400, "CD"], [100, "C"], [90, "XC"], [50, "L"],
  [40, "XL"], [10, "X"], [9, "IX"], [5, "V"], [4, "IV"], [1, "I"],
] as const;

function listItemCounter(raw: unknown, operation: "set" | "increment"): number | undefined {
  if (typeof raw !== "string" || !raw.includes("list-item")) return undefined;
  const components = raw.trim().split(/\s+/);
  let value: number | undefined;
  for (let i = 0; i < components.length; i += 1) {
    if (components[i] !== "list-item") continue;
    const next = components[i + 1];
    const number = next !== undefined && /^[+-]?\d+$/.test(next) ? listInteger(next) : undefined;
    if (number !== undefined) i += 1;
    value = operation === "increment" ? (value ?? 0) + (number ?? 1) : number ?? 0;
  }
  return value;
}

function listMarkerText(rawType: unknown, rawContent: unknown, ordinal: number, ancestors: readonly number[]): string | undefined {
  const generated = typeof rawContent === "string" ? generatedMarkerText(rawContent.trim(), ordinal, ancestors) : undefined;
  if (generated !== undefined) return generated;
  if (typeof rawType !== "string") return undefined;
  const type = rawType.trim();
  const literal = readCssString(type, 0);
  if (literal?.end === type.length) return literal.text;
  const number = listCounterText(type.toLowerCase(), ordinal);
  return number === undefined ? undefined : `${number}. `;
}

function generatedMarkerText(content: string, ordinal: number, ancestors: readonly number[]): string | undefined {
  if (content.toLowerCase() === "none") return "";
  if (content === "") return undefined;
  let text = "";
  for (let at = 0; at < content.length;) {
    if (/^[\t\n\f\r ]$/.test(content[at] ?? "")) {
      at += 1;
      continue;
    }
    const literal = readCssString(content, at);
    if (literal !== null) {
      text += literal.text;
      at = literal.end;
      continue;
    }
    const counter = /^(counters?)\(\s*([-a-z]+)\s*/i.exec(content.slice(at));
    if (counter?.[2] !== "list-item") return undefined;
    at += counter[0].length;
    let separator = "";
    const nested = counter[1]?.toLowerCase() === "counters";
    if (nested) {
      const comma = /^,\s*/.exec(content.slice(at));
      const quote = comma === null ? null : readCssString(content, at + comma[0].length);
      if (quote === null) return undefined;
      separator = quote.text;
      at = quote.end;
    }
    const end = /^\s*(?:,\s*([-a-z]+)\s*)?\)/i.exec(content.slice(at));
    if (end === null) return undefined;
    const type = end[1]?.toLowerCase() ?? "decimal";
    const values = nested ? [...ancestors, ordinal] : [ordinal];
    text += values.map((value) => listCounterText(type, value) ?? String(value)).join(separator);
    at += end[0].length;
  }
  return text;
}

function listCounterText(type: string, ordinal: number): string | undefined {
  if (type === "decimal") return String(ordinal);
  if (type === "decimal-leading-zero") {
    return `${ordinal < 0 ? "-" : ""}${String(Math.abs(ordinal)).padStart(2, "0")}`;
  }
  switch (type) {
    case "lower-roman":
    case "upper-roman": {
      if (ordinal < 1 || ordinal > 3999) return String(ordinal);
      let value = "";
      for (const [amount, numeral] of ROMAN_NUMERALS) {
        value += numeral.repeat(Math.floor(ordinal / amount));
        ordinal %= amount;
      }
      return type === "lower-roman" ? value.toLowerCase() : value;
    }
    case "lower-latin":
    case "upper-latin":
    case "lower-alpha":
    case "upper-alpha": {
      if (ordinal < 1) return String(ordinal);
      const first = type === "upper-latin" || type === "upper-alpha" ? 65 : 97;
      let value = "";
      while (ordinal > 0) {
        ordinal -= 1;
        value = String.fromCharCode(first + ordinal % 26) + value;
        ordinal = Math.floor(ordinal / 26);
      }
      return value;
    }
    default: return undefined;
  }
}

function isScrollContainer(style: ComputedStyle): boolean {
  const scrollable = (value: unknown): boolean => value === "auto" || value === "scroll" || value === "hidden";
  return scrollable(style["overflow"]) || scrollable(style["overflowX"]) || scrollable(style["overflowY"]);
}

function clampScrollBaselines(fragment: Fragment, style: ComputedStyle): Fragment {
  if (!isScrollContainer(style)) return fragment;
  const { borderBox, marginBox } = fragment.box;
  const clamp = (baseline: Px | undefined, start: number, length: number): Px | undefined =>
    baseline === undefined ? undefined : px(Math.max(start, Math.min(start + length, baseline)));
  const top = borderBox.y - marginBox.y;
  const left = borderBox.x - marginBox.x;
  const firstBaseline = clamp(fragment.firstBaseline, top, borderBox.height);
  const lastBaseline = clamp(fragment.lastBaseline, top, borderBox.height);
  const firstBaselineX = clamp(fragment.firstBaselineX, left, borderBox.width);
  const lastBaselineX = clamp(fragment.lastBaselineX, left, borderBox.width);
  if (firstBaseline === fragment.firstBaseline && lastBaseline === fragment.lastBaseline &&
      firstBaselineX === fragment.firstBaselineX && lastBaselineX === fragment.lastBaselineX) return fragment;
  return {
    ...fragment,
    ...(firstBaseline === undefined ? {} : { firstBaseline }),
    ...(lastBaseline === undefined ? {} : { lastBaseline }),
    ...(firstBaselineX === undefined ? {} : { firstBaselineX }),
    ...(lastBaselineX === undefined ? {} : { lastBaselineX }),
  };
}

function stickyAxisOffset(position: number, size: number, marginStart: number, marginSize: number,
  cbStart: number, cbSize: number, portStart: number, portSize: number,
  startInset: number | null, endInset: number | null, reversed: boolean): number {
  if (startInset === null && endInset === null) return 0;
  let min = portStart + (startInset ?? 0);
  let max = portStart + portSize - (endInset ?? 0) - size;
  if (min > max) {
    if (reversed) min = max;
    else max = min;
  }
  if (startInset !== null && position < min) {
    return Math.min(min - position, Math.max(0, cbStart + cbSize - Math.max(position + size, marginStart + marginSize)));
  }
  if (endInset !== null && position > max) {
    return -Math.min(position - max, Math.max(0, Math.min(position, marginStart) - cbStart));
  }
  return 0;
}

// ---------------------------------------------------------------------------
// Style resolution (Phase 1 subset: width / height / margin).
// ---------------------------------------------------------------------------

/**
 * The node's computed margins. As with padding, the `margin` shorthand is not
 * expanded at cascade time, so the effective per-edge value is the declared
 * longhand (`margin-top`, …) when present, else the shorthand `margin` quad,
 * else 0. Margins may be NEGATIVE (unlike padding/border), so longhands are not
 * clamped here. Both `margin: 5px` (shorthand) and `margin-top: 5px` (longhand)
 * therefore resolve correctly, and absent everything ⇒ the initial 0 edges.
 */
function resolveMargin(style: ComputedStyle): Edges<Px> {
  const cached = boxEdges(style);
  return cached.margin ??= resolveMarginEdges(style);
}

type ResolvedEdges = { margin?: Edges<Px>; border?: Edges<Px>; padding?: Edges<Px>; paddingWidth?: number };
const edgesByStyle = new WeakMap<ComputedStyle, ResolvedEdges>();
const fixedItemWidths = new WeakMap<ComputedStyle, { available: number; width: number }>();

function boxEdges(style: ComputedStyle): ResolvedEdges {
  let edges = edgesByStyle.get(style);
  if (!edges) {
    edges = {};
    if (Object.isFrozen(style)) edgesByStyle.set(style, edges);
  }
  return edges;
}

function resolveMarginEdges(style: ComputedStyle): Edges<Px> {
  const sh = style.margin;
  const pick = (longhand: unknown, short: Px): Px => {
    if (longhand === "auto") return px(0);
    return typeof longhand === "number" && Number.isFinite(longhand) && longhand !== 0 ? px(longhand) : short;
  };
  return {
    top: pick(style["marginTop"], sh.top),
    right: pick(style["marginRight"], sh.right),
    bottom: pick(style["marginBottom"], sh.bottom),
    left: pick(style["marginLeft"], sh.left),
  };
}

function blockMarginShift(style: ComputedStyle | null, free: number, rightToLeft: boolean): number {
  if (free <= 0) return rightToLeft ? free : 0;
  const leftAuto = style?.["marginLeft"] === "auto";
  const rightAuto = style?.["marginRight"] === "auto";
  if (leftAuto) return rightAuto ? free / 2 : free;
  return rightToLeft && !rightAuto ? free : 0;
}

/**
 * The COLLAPSED value of two adjacent vertical margins (CSS 2.1 §8.3.1): the
 * largest positive margin plus the most-negative negative margin. For two
 * non-negative margins this is simply `max(a, b)`; the general form also handles
 * negative margins. Two zero margins collapse to zero, so a document with no
 * vertical margins between siblings is byte-for-byte unchanged.
 */
function collapsedMargin(a: number, b: number): number {
  return Math.max(0, a, b) + Math.min(0, a, b);
}

// ---------------------------------------------------------------------------
// Box-model inset resolution: padding + border-width + box-sizing (the cascade
// now emits these as real generated fields, so block layout can give them
// genuine space). Every reader is defensive (fields are `unknown` on the open
// ComputedStyle index signature) and bottoms out at ZERO, so a box that
// declares none of them produces byte-for-byte the Phase-1 geometry.
// ---------------------------------------------------------------------------

/** Narrow an `unknown` length field to a non-negative {@link Px} (absent ⇒ 0). */
function readPx(value: unknown): Px {
  return typeof value === "number" && Number.isFinite(value) ? px(Math.max(0, value)) : px(0);
}

/**
 * Detect a percentage specified-length value (shape: `{ kind: "specified-length",
 * unit: "%", value: <n> }`) WITHOUT importing the generator (cross-stage boundary).
 * Returns the numeric percentage (e.g. `50` for `50%`), or `null` when the value
 * is not a percentage. This lets {@link resolveWidth}/{@link resolveHeight} resolve
 * `width: 50%` / `height: 50%` against their containing block.
 */
function percentOf(value: unknown): number | null {
  if (typeof value !== "object" || value === null) return null;
  const v = value as { kind?: unknown; unit?: unknown; value?: unknown };
  if (v.kind === "specified-length" && v.unit === "%" && typeof v.value === "number" && Number.isFinite(v.value)) {
    return v.value;
  }
  return null;
}

/** Narrow an `unknown` value to a non-negative {@link Edges}<Px>, or `null`. */
function readEdgesPx(value: unknown): Edges<Px> | null {
  if (typeof value !== "object" || value === null) {
    return null;
  }
  const e = value as Record<string, unknown>;
  const t = e["top"], r = e["right"], b = e["bottom"], l = e["left"];
  if (
    typeof t === "number" && typeof r === "number" &&
    typeof b === "number" && typeof l === "number"
  ) {
    return { top: px(Math.max(0, t)), right: px(Math.max(0, r)), bottom: px(Math.max(0, b)), left: px(Math.max(0, l)) };
  }
  return null;
}

/**
 * The node's resolved padding on each edge. We do not expand the `padding`
 * shorthand at cascade time, so the effective per-edge value is the non-zero
 * longhand (`padding-top`, …) when present, else the shorthand `padding`
 * quad, else 0. Both `padding: 10px` (only the shorthand set) and
 * `padding-top: 5px` (only the longhand set) therefore resolve correctly.
 */
function readLengthAgainstWidth(value: unknown, containingWidth: number): Px {
  if (typeof value === "number" && Number.isFinite(value)) {
    return px(Math.max(0, value));
  }
  if (typeof value === "string") {
    const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(value.trim());
    if (pct !== null) {
      return px(Math.max(0, (Number(pct[1]) / 100) * containingWidth));
    }
    const pxm = /^(-?\d+(?:\.\d+)?)px$/i.exec(value.trim());
    if (pxm !== null) {
      return px(Math.max(0, Number(pxm[1])));
    }
  }
  if (typeof value === "object" && value !== null) {
    const v = value as { kind?: unknown; unit?: unknown; value?: unknown };
    if (v.unit === "%" && typeof v.value === "number" && Number.isFinite(v.value)) {
      return px(Math.max(0, (v.value / 100) * containingWidth));
    }
    if (typeof v.value === "number" && Number.isFinite(v.value) && (v.unit === "px" || v.unit === undefined) && v.kind !== "specified-length") {
      return px(Math.max(0, v.value));
    }
    if (v.kind === "specified-length" && typeof v.value === "number" && Number.isFinite(v.value)) {
      if (v.unit === "%") return px(Math.max(0, (v.value / 100) * containingWidth));
      if (v.unit === "px" || v.unit === undefined) return px(Math.max(0, v.value));
    }
  }
  return px(Math.max(0, evalSizingCalc(value, containingWidth) ?? 0));
}

function resolvePadding(style: ComputedStyle, containingWidth: number = 0): Edges<Px> {
  const cached = boxEdges(style);
  if (cached.paddingWidth === containingWidth && cached.padding) return cached.padding;
  const edges = resolvePaddingEdges(style, containingWidth);
  cached.paddingWidth = containingWidth;
  return cached.padding = edges;
}

function resolvePaddingEdges(style: ComputedStyle, containingWidth: number): Edges<Px> {
  const raw = style["padding"];
  if (style["paddingLeft"] === 0 && style["paddingRight"] === 0 && style["paddingTop"] === 0 &&
      style["paddingBottom"] === 0 && (raw === 0 || raw == null ||
        typeof raw === "object" && zeroEdges(raw as Edges<Px>))) return ZERO_MARGIN;
  const sh: Edges<Px> = {
    top: readLengthAgainstWidth(
      typeof raw === "object" && raw !== null && "top" in (raw) ? (raw).top : raw,
      containingWidth,
    ),
    right: readLengthAgainstWidth(
      typeof raw === "object" && raw !== null && "right" in (raw) ? (raw).right : raw,
      containingWidth,
    ),
    bottom: readLengthAgainstWidth(
      typeof raw === "object" && raw !== null && "bottom" in (raw) ? (raw).bottom : raw,
      containingWidth,
    ),
    left: readLengthAgainstWidth(
      typeof raw === "object" && raw !== null && "left" in (raw) ? (raw).left : raw,
      containingWidth,
    ),
  };
  const pick = (longhand: unknown, short: Px): Px => {
    const lv = readLengthAgainstWidth(longhand, containingWidth);
    return lv > 0 ? lv : short;
  };
  return {
    top: pick(style["paddingTop"], sh.top),
    right: pick(style["paddingRight"], sh.right),
    bottom: pick(style["paddingBottom"], sh.bottom),
    left: pick(style["paddingLeft"], sh.left),
  };
}

/** Whether a border-style keyword occupies layout space (`none`/`hidden` do not). */
function borderStyleDraws(keyword: string): boolean {
  return keyword !== "none" && keyword !== "hidden";
}

/**
 * The node's resolved border WIDTH on each edge — the space the border occupies
 * in the box model. A width contributes only when its edge's border-style is
 * something other than `none`/`hidden` (CSS: a styleless border takes no space).
 * Per-edge values use the non-zero longhand else the `border-width` shorthand;
 * the style is the non-`none` per-edge longhand else the `border-style`
 * shorthand. Absent everything ⇒ 0 on every edge (unchanged Phase-1 geometry).
 */
function resolveBorder(style: ComputedStyle): Edges<Px> {
  const cached = boxEdges(style);
  return cached.border ??= resolveBorderEdges(style);
}

function resolveBorderEdges(style: ComputedStyle): Edges<Px> {
  if ((style["borderStyle"] ?? "none") === "none" && style["borderTopStyle"] === "none" &&
      style["borderRightStyle"] === "none" && style["borderBottomStyle"] === "none" &&
      style["borderLeftStyle"] === "none") return ZERO_MARGIN;
  const shWidth = readEdgesPx(style["borderWidth"]) ?? ZERO_MARGIN;
  const shStyle = typeof style["borderStyle"] === "string" ? style["borderStyle"] : "none";
  const widthOf = (longhand: unknown, short: Px): Px => {
    const lv = readPx(longhand);
    return lv > 0 ? lv : short;
  };
  const styleOf = (longhand: unknown): string => {
    const lv = typeof longhand === "string" ? longhand : "none";
    return lv !== "none" ? lv : shStyle;
  };
  const gate = (width: Px, keyword: string): Px => (borderStyleDraws(keyword) ? width : px(0));
  return {
    top: gate(widthOf(style["borderTopWidth"], shWidth.top), styleOf(style["borderTopStyle"])),
    right: gate(widthOf(style["borderRightWidth"], shWidth.right), styleOf(style["borderRightStyle"])),
    bottom: gate(widthOf(style["borderBottomWidth"], shWidth.bottom), styleOf(style["borderBottomStyle"])),
    left: gate(widthOf(style["borderLeftWidth"], shWidth.left), styleOf(style["borderLeftStyle"])),
  };
}

/** The node's `box-sizing` (default `content-box`). */
function readBoxSizing(style: ComputedStyle): "content-box" | "border-box" {
  return style["boxSizing"] === "border-box" ? "border-box" : "content-box";
}

/**
 * `::first-letter` computed `font-size` in px, stored on the originating
 * element's style by the cascade. Absent ⇒ the first letter uses the run's font.
 */
/** A concrete sRGB color stored on the element for a pseudo (`firstLetterColor`). */
function readPaintColor(style: ComputedStyle | undefined, field: string): Color | undefined {
  if (style === undefined) return undefined;
  const value = style[field];
  if (typeof value !== "object" || value === null) return undefined;
  const c = value as Record<string, unknown>;
  if (
    typeof c["r"] !== "number" ||
    typeof c["g"] !== "number" ||
    typeof c["b"] !== "number" ||
    typeof c["a"] !== "number"
  ) {
    return undefined;
  }
  return { r: c["r"], g: c["g"], b: c["b"], a: c["a"] };
}

const PUNCTUATION = /^\p{P}$/u;
const LETTER_OR_NUMBER = /^[\p{L}\p{N}]$/u;

function codePointUnits(cp: number): number {
  return cp > 0xffff ? 2 : 1;
}

/**
 * UTF-16 length of the `::first-letter` prefix of `word`: the leading
 * punctuation, the first letter or digit, and the punctuation that follows
 * it immediately. A word with no letter or digit yields one code point.
 */
function firstLetterUnits(word: string): number {
  const first = word.codePointAt(0);
  if (first === undefined) return 0;
  let i = 0;
  while (i < word.length) {
    const cp = word.codePointAt(i)!;
    if (!PUNCTUATION.test(String.fromCodePoint(cp))) break;
    i += codePointUnits(cp);
  }
  const letter = i < word.length ? word.codePointAt(i) : undefined;
  if (letter === undefined || !LETTER_OR_NUMBER.test(String.fromCodePoint(letter))) {
    return codePointUnits(first);
  }
  i += codePointUnits(letter);
  while (i < word.length) {
    const cp = word.codePointAt(i)!;
    if (!PUNCTUATION.test(String.fromCodePoint(cp))) break;
    i += codePointUnits(cp);
  }
  return i;
}

const firstPseudoByStyle = new WeakMap<ComputedStyle, boolean>();

function hasFirstPseudo(style: ComputedStyle | undefined): boolean {
  if (!style) return false;
  const known = firstPseudoByStyle.get(style);
  if (known !== undefined) return known;
  const found = (
    readFirstLetterSize(style) !== undefined ||
    readFirstLineSize(style) !== undefined ||
    readPaintColor(style, "firstLetterColor") !== undefined ||
    readPaintColor(style, "firstLineColor") !== undefined ||
    readFirstLetterFloat(style) !== undefined ||
    readWeightField(style, "firstLetterFontWeight") !== undefined ||
    readWeightField(style, "firstLineFontWeight") !== undefined ||
    readStyleField(style, "firstLetterFontStyle") !== undefined ||
    readStyleField(style, "firstLineFontStyle") !== undefined ||
    pseudoCapsOf(style, "firstLetter") !== undefined ||
    pseudoCapsOf(style, "firstLine") !== undefined ||
    readTransformField(style, "firstLetterTextTransform") !== undefined ||
    readTransformField(style, "firstLineTextTransform") !== undefined ||
    readSpacingField(style, "firstLetterWordSpacing") !== undefined ||
    readSpacingField(style, "firstLineWordSpacing") !== undefined ||
    readSpacingField(style, "firstLetterLineHeight") !== undefined ||
    readSpacingField(style, "firstLineLineHeight") !== undefined ||
    readAlignField(style) !== undefined ||
    readDecorationField(style, "firstLetterTextDecoration") !== undefined ||
    readDecorationField(style, "firstLineTextDecoration") !== undefined ||
    readSpacingField(style, "firstLetterLetterSpacing") !== undefined ||
    readSpacingField(style, "firstLineLetterSpacing") !== undefined ||
    readBoxEdges(style, "firstLetterMargin") !== undefined ||
    readBoxEdges(style, "firstLetterPadding") !== undefined ||
    readLetterBorder(style) !== undefined ||
    readPaintColor(style, "firstLetterBackgroundColor") !== undefined ||
    readPaintColor(style, "firstLineBackgroundColor") !== undefined ||
    readLetterImage(style, "firstLetterBackgroundImage") !== undefined ||
    readLetterImage(style, "firstLineBackgroundImage") !== undefined
  );
  if (Object.isFrozen(style)) firstPseudoByStyle.set(style, found);
  return found;
}

interface LetterImageSpec {
  image: string;
  repeat: string;
  size: string;
  position: string;
}

interface LetterImageFrame extends LetterImageSpec {
  nodeId: NodeId;
  x: number;
  y: number;
  width: number;
  height: number;
  originX: number;
  originY: number;
  originWidth: number;
  originHeight: number;
}

function isPaintedBackgroundImage(image: string): boolean {
  const trimmed = image.trim();
  return (
    image.toLowerCase().includes("url(") ||
    /^linear-gradient\(/i.test(trimmed) ||
    /^radial-gradient\(/i.test(trimmed)
  );
}

function readLetterImage(style: ComputedStyle | undefined, field: string): LetterImageSpec | undefined {
  if (style === undefined) return undefined;
  const value = style[field];
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const image = raw["image"];
  if (
    typeof image !== "string" ||
    !isPaintedBackgroundImage(image)
  ) {
    return undefined;
  }
  const text = (key: string, fallback: string): string =>
    typeof raw[key] === "string" ? raw[key] : fallback;
  return {
    image,
    repeat: text("repeat", "repeat"),
    size: text("size", "auto"),
    position: text("position", "0% 0%"),
  };
}

interface LetterFill {
  nodeId: NodeId;
  x: number;
  y: number;
  width: number;
  height: number;
  color: Color;
}

interface LetterBorderEdge {
  width: number;
  style: "none" | "solid" | "dashed" | "dotted" | "double";
  color: Color;
}

interface LetterFrame {
  nodeId: NodeId;
  x: number;
  y: number;
  width: number;
  height: number;
  top: LetterBorderEdge;
  right: LetterBorderEdge;
  bottom: LetterBorderEdge;
  left: LetterBorderEdge;
}

function letterBorderSide(edge: LetterBorderEdge): {
  width: Px;
  style: LetterBorderEdge["style"];
  color: Color;
} {
  return { width: px(edge.width), style: edge.style, color: edge.color };
}

/** A drawn `::first-letter` border edge. `none` and a non-positive width take no space. */
function drawnBorderWidth(edge: LetterBorderEdge | undefined): number {
  if (edge === undefined || edge.style === "none" || !(edge.width > 0)) return 0;
  return edge.width;
}

function readLetterBorder(style: ComputedStyle | undefined): {
  top: LetterBorderEdge;
  right: LetterBorderEdge;
  bottom: LetterBorderEdge;
  left: LetterBorderEdge;
} | undefined {
  if (style === undefined) return undefined;
  const value = style["firstLetterBorder"];
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const edge = (key: string): LetterBorderEdge | undefined => {
    const side = raw[key];
    if (typeof side !== "object" || side === null) return undefined;
    const s = side as Record<string, unknown>;
    const width = s["width"];
    const styleName = s["style"];
    const color = s["color"];
    if (typeof width !== "number" || !Number.isFinite(width)) return undefined;
    if (
      styleName !== "none" &&
      styleName !== "solid" &&
      styleName !== "dashed" &&
      styleName !== "dotted" &&
      styleName !== "double"
    ) {
      return undefined;
    }
    if (!isColor(color)) return undefined;
    return { width, style: styleName, color };
  };
  const top = edge("top");
  const right = edge("right");
  const bottom = edge("bottom");
  const left = edge("left");
  if (top === undefined || right === undefined || bottom === undefined || left === undefined) return undefined;
  return { top, right, bottom, left };
}

function isColor(value: unknown): value is Color {
  if (typeof value !== "object" || value === null) return false;
  const c = value as Record<string, unknown>;
  return (
    typeof c["r"] === "number" &&
    typeof c["g"] === "number" &&
    typeof c["b"] === "number" &&
    typeof c["a"] === "number"
  );
}

function readBoxEdges(
  style: ComputedStyle | undefined,
  field: string,
): { top: number; right: number; bottom: number; left: number } | undefined {
  if (style === undefined) return undefined;
  const value = style[field];
  if (typeof value !== "object" || value === null) return undefined;
  const e = value as Record<string, unknown>;
  const n = (key: string): number =>
    typeof e[key] === "number" && Number.isFinite(e[key]) ? e[key] : 0;
  return { top: n("top"), right: n("right"), bottom: n("bottom"), left: n("left") };
}

/** A px `letter-spacing`, including 0 and negative. Absent when the pseudo does not set one. */
function readSpacingField(style: ComputedStyle | undefined, field: string): number | undefined {
  if (style === undefined) return undefined;
  const value = style[field];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

type TextTransformMode = "uppercase" | "lowercase" | "capitalize";

export function transformTextFor(text: string, style: Readonly<Record<string, unknown>>, language?: string): string {
  const raw = style["textTransform"];
  if (raw === "none" || raw === undefined) return text;
  const transform = typeof raw === "string" ? raw.trim().toLowerCase() : "none";
  switch (transform) {
    case "uppercase": return localizedCase(text, true, language);
    case "lowercase": return localizedCase(text, false, language);
    case "capitalize": return capitalizeWords(text, language);
    case "full-width": return text.replace(/[!-~]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 0xfee0));
    default: return text;
  }
}

function capitalizeWords(text: string, language: string | undefined): string {
  const primary = language?.split("-")[0]?.toLowerCase();
  const firstLetters = primary === "nl"
    ? /(^|[^\p{L}\p{M}\p{N}])([iI][jJ]|\p{L})/gu
    : /(^|[^\p{L}\p{M}\p{N}])(\p{L})/gu;
  return text.replace(firstLetters, (_match, boundary: string, letters: string) =>
    boundary + (primary === "el" ? letters.toUpperCase() : localizedCase(letters, true, language)));
}

function applyTextTransform(text: string, mode: TextTransformMode | undefined, language?: string): string {
  if (mode === undefined || text.length === 0) return text;
  if (mode === "uppercase") return localizedCase(text, true, language);
  if (mode === "lowercase") return localizedCase(text, false, language);
  const first = text.codePointAt(0)!;
  const rest = text.slice(codePointUnits(first));
  return localizedCase(String.fromCodePoint(first), true, language) + rest;
}

interface PseudoCaps {
  readonly variant: string | undefined;
  readonly synthesis: string | undefined;
}

function pseudoCapsOf(style: ComputedStyle | undefined, prefix: "firstLetter" | "firstLine"): PseudoCaps | undefined {
  const variant = style?.[`${prefix}FontVariantCaps`];
  const synthesis = style?.[`${prefix}FontSynthesisSmallCaps`];
  if (typeof variant !== "string" && typeof synthesis !== "string") return undefined;
  return { variant: typeof variant === "string" ? variant : undefined, synthesis: typeof synthesis === "string" ? synthesis : undefined };
}

function withPseudoCaps(font: ShapingFont, caps: PseudoCaps | undefined): ShapingFont {
  if (caps === undefined) return font;
  const css = { ...font.css };
  if (caps.variant !== undefined) css.variantCaps = caps.variant;
  if (caps.synthesis !== undefined) {
    const options = new Set((css.synthesis === undefined || css.synthesis === "auto"
      ? "weight style small-caps position" : css.synthesis === "none" ? "" : css.synthesis).split(/\s+/).filter(Boolean));
    if (caps.synthesis === "auto") options.add("small-caps");
    else options.delete("small-caps");
    css.synthesis = [...options].join(" ") || "none";
  }
  return { ...font, css };
}

function letterValignShift(
  align: string | undefined,
  fontSize: number,
  script?: { sub?: number; super?: number },
): number {
  if (align === "super") return -(script?.super ?? fontSize * 0.33);
  if (align === "sub") return script?.sub ?? fontSize * 0.2;
  if (align === "middle") return fontSize * 0.25;
  if (align !== undefined && align.endsWith("px")) {
    const n = Number(align.slice(0, -2));
    if (Number.isFinite(n)) return -n;
  }
  return 0;
}

function decorationY(line: "underline" | "overline" | "line-through", top: number, fontSize: number): number {
  if (line === "overline") return top;
  if (line === "line-through") return top + fontSize * 0.5;
  return top + fontSize * 0.9;
}

function readTransformField(style: ComputedStyle | undefined, field: string): TextTransformMode | undefined {
  if (style === undefined) return undefined;
  const value = style[field];
  if (value === "uppercase" || value === "lowercase" || value === "capitalize") return value;
  return undefined;
}

function readAlignField(style: ComputedStyle | undefined): string | undefined {
  if (style === undefined) return undefined;
  const value = style["firstLetterVerticalAlign"];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

interface LetterDecoration {
  nodeId: NodeId;
  x: number;
  y: number;
  width: number;
  color: Color;
  line: "underline" | "overline" | "line-through";
}

function readDecorationField(
  style: ComputedStyle | undefined,
  field: string,
): { line: "underline" | "overline" | "line-through"; color?: Color } | undefined {
  if (style === undefined) return undefined;
  const value = style[field];
  if (typeof value !== "object" || value === null) return undefined;
  const raw = value as Record<string, unknown>;
  const line = raw["line"];
  if (line !== "underline" && line !== "overline" && line !== "line-through") return undefined;
  const color = raw["color"];
  if (color === undefined) return { line };
  if (typeof color !== "object" || color === null) return { line };
  const c = color as Record<string, unknown>;
  if (typeof c["r"] !== "number" || typeof c["g"] !== "number" || typeof c["b"] !== "number" || typeof c["a"] !== "number") {
    return { line };
  }
  return { line, color: { r: c["r"], g: c["g"], b: c["b"], a: c["a"] } };
}

function readStyleField(
  style: ComputedStyle | undefined,
  field: string,
): "normal" | "italic" | "oblique" | undefined {
  if (style === undefined) return undefined;
  const value = style[field];
  if (value === "normal" || value === "italic" || value === "oblique") return value;
  return undefined;
}

function readWeightField(style: ComputedStyle | undefined, field: string): number | undefined {
  if (style === undefined) return undefined;
  const value = style[field];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function readFirstLetterFloat(style: ComputedStyle | undefined): "left" | "right" | undefined {
  if (style === undefined) return undefined;
  const value = style["firstLetterFloat"];
  if (value === "left" || value === "right") return value;
  return undefined;
}

function readFirstLetterSize(style: ComputedStyle | undefined): number | undefined {
  if (style === undefined) return undefined;
  const value = style["firstLetterFontSize"];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** `::first-line` computed `font-size` in px. Absent ⇒ line 0 uses the run's font. */
function readFirstLineSize(style: ComputedStyle | undefined): number | undefined {
  if (style === undefined) return undefined;
  const value = style["firstLineFontSize"];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function usesNormalLineHeight(style: ComputedStyle): boolean {
  return style["lineHeight"] === "normal" || style["lineHeight"] === undefined;
}

function readLineHeight(style: ComputedStyle, fontSize = Number(style.fontSize ?? 16)): number {
  const value = style["lineHeight"];
  const height = lineHeightInPixels(value, fontSize);
  if (height === undefined) return fontSize;
  const unitsPerPixel = 64;
  const maxLayoutUnits = 0x7fffffff;
  if (typeof value === "string" && value.trim().endsWith("px")) {
    const units = Math.round(Math.fround(height) * unitsPerPixel);
    return Math.min(units, maxLayoutUnits) / unitsPerPixel;
  }
  const fontSizeInLayoutUnits = Math.min(Math.round(Math.fround(fontSize) * unitsPerPixel), maxLayoutUnits);
  if (fontSizeInLayoutUnits === 0) return 0;
  const percentage = Math.fround(Number(value) * 100);
  const scaled = Math.fround(Math.fround(fontSizeInLayoutUnits * percentage) / 100);
  return Math.min(Math.floor(scaled), maxLayoutUnits) / unitsPerPixel;
}

/** A `<length>` spacing field (`letter-spacing`/`word-spacing`), may be negative; absent ⇒ 0. */
function readSpacing(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * The computed `font-weight` as a number (100–900). `bold`/`bolder` map to 700,
 * `lighter` to 400 (relative weights need the parent weight — a flattened
 * approximation until the cascade resolves them against the parent).
 */
function readFontWeight(style: ComputedStyle): number {
  const value = style["fontWeight"];
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const n = Number(value);
    if (Number.isFinite(n)) return n;
    if (value === "bold" || value === "bolder") return 700;
    if (value === "lighter") return 400;
  }
  return 400;
}

// ---------------------------------------------------------------------------
// Shaped-word plumbing (RFC 0002): a whitespace-free token is itemized into
// bidi level runs (engine-owned UAX #9 subset), the runs are L2-reordered into
// visual order, and each run is shaped once — direction + script passed to the
// injected {@link TextShaper} (the HarfBuzz adapter in the pipeline).
// ---------------------------------------------------------------------------

/**
 * One glyph of a shaped token: its draw position relative to the token start
 * (`dx` includes the shaper's `xOffset`; `dy` is the baseline-relative
 * `yOffset`, CSS down-positive), real `glyphId`/`faceIndex`, and pen advance
 * including this glyph's share of `letter-spacing`.
 */
interface ShapedWordGlyph {
  readonly invisible?: true;
  readonly sizeScale?: number;
  readonly variations?: LaidGlyph["variations"];
  readonly glyphId: number;
  readonly faceIndex: number;
  readonly dx: number;
  readonly dy: number;
  readonly advance: number;
  readonly rotate90?: true;
  readonly verticalOrigin?: LaidGlyph["verticalOrigin"];
}

function glyphPlacement(glyph: ShapedWordGlyph): Pick<LaidGlyph, "invisible" | "sizeScale" | "variations" | "rotate90" | "verticalOrigin"> {
  return {
    ...(glyph.invisible === true ? { invisible: true } : {}),
    ...(glyph.sizeScale === undefined ? {} : { sizeScale: glyph.sizeScale }),
    ...(glyph.variations === undefined ? {} : { variations: glyph.variations }),
    ...(glyph.rotate90 === undefined ? {} : { rotate90: glyph.rotate90 }),
    ...(glyph.verticalOrigin === undefined ? {} : { verticalOrigin: glyph.verticalOrigin }),
  };
}

/**
 * UTF-16 span length of each cluster in a shaped run — the spacing unit
 * `letter-spacing` distributes over. Cluster starts partition the run text;
 * a cluster's span is up to the next cluster start (or the run's end).
 */
function clusterSpanLengths(clusters: readonly number[], textLength: number): Map<number, number> {
  const starts = [...new Set(clusters)].sort((a, b) => a - b);
  const spans = new Map<number, number>();
  for (let i = 0; i < starts.length; i += 1) {
    const start = starts[i]!;
    const end = i + 1 < starts.length ? starts[i + 1]! : textLength;
    spans.set(start, end - start);
  }
  return spans;
}

/**
 * The element's base writing direction for bidi itemization (`direction`,
 * inherited). Undefined ⇒ the UAX #9 first-strong-character rule.
 */
function readDirection(style: ComputedStyle): "ltr" | "rtl" | undefined {
  const v = style["direction"];
  return v === "rtl" ? "rtl" : v === "ltr" ? "ltr" : undefined;
}

/**
 * The `unicode-bidi` keyword, normalized (`isolate override` →
 * `isolate-override`); absent/invalid ⇒ `normal` (CSS Writing Modes §2).
 */
function unicodeBidiKeyword(style: ComputedStyle): string {
  const v = style["unicodeBidi"];
  return typeof v === "string" ? v.trim().toLowerCase().replace(/\s+/g, "-") : "normal";
}

/**
 * The explicit-format codes a container's own `unicode-bidi` wraps its inline
 * content in (UAX #9 X rules): `bidi-override` ⇒ LRO/RLO…PDF,
 * `isolate-override` ⇒ LRI/RLI + LRO/RLO…PDF+PDI. `embed`/`isolate`/`normal`
 * need no interior wrap — their effect lives at the box's outer boundary.
 */
function containerBidiWrap(
  style: ComputedStyle,
  ubidi: string,
): { readonly open: string; readonly close: string } | null {
  const rtl = readDirection(style) === "rtl";
  const c = String.fromCodePoint;
  switch (ubidi) {
    case "bidi-override":
      return { open: c(rtl ? BIDI_CTRL.RLO : BIDI_CTRL.LRO), close: c(BIDI_CTRL.PDF) };
    case "isolate-override":
      return {
        open: c(rtl ? BIDI_CTRL.RLI : BIDI_CTRL.LRI) + c(rtl ? BIDI_CTRL.RLO : BIDI_CTRL.LRO),
        close: c(BIDI_CTRL.PDF) + c(BIDI_CTRL.PDI),
      };
    default:
      return null;
  }
}

function inlineBidiWrap(
  style: ComputedStyle,
): { readonly open: string; readonly close: string } | null {
  const keyword = unicodeBidiKeyword(style);
  const rtl = readDirection(style) === "rtl";
  const c = String.fromCodePoint;
  if (keyword === "embed") {
    return { open: c(rtl ? BIDI_CTRL.RLE : BIDI_CTRL.LRE), close: c(BIDI_CTRL.PDF) };
  }
  if (keyword === "isolate" || keyword === "plaintext") {
    const start = keyword === "plaintext"
      ? BIDI_CTRL.FSI
      : rtl ? BIDI_CTRL.RLI : BIDI_CTRL.LRI;
    return { open: c(start), close: c(BIDI_CTRL.PDI) };
  }
  return containerBidiWrap(style, keyword);
}

/**
 * The `ShapingFont.css` block (RFC 0005): the computed font-selection strings
 * carried verbatim — the font package parses/interprets them, layout only
 * relays. Omitted fields keep the property's initial value.
 */
const fontSelections = new WeakMap<ComputedStyle, CssFontSelection>();
const recentFontSelections: { size: number; weight: number; fields: number; css: CssFontSelection }[] = [];
let nextFontSelection = 0;

function sharedFontSelection(style: ComputedStyle, css: CssFontSelection): CssFontSelection {
  const fields = Object.keys(css) as (keyof CssFontSelection)[];
  const size = style.fontSize;
  const weight = readFontWeight(style);
  if (fields.length > 4) return Object.freeze(css);
  for (const key of fields) {
    const value = css[key];
    if (typeof value === "string" && value.length > 512) return Object.freeze(css);
  }
  match: for (const entry of recentFontSelections) {
    if (entry.size !== size || entry.weight !== weight || entry.fields !== fields.length) continue;
    for (const key of fields) if (css[key] !== entry.css[key]) continue match;
    return entry.css;
  }
  recentFontSelections[nextFontSelection] = { size, weight, fields: fields.length, css: Object.freeze(css) };
  nextFontSelection = (nextFontSelection + 1) % 8;
  return css;
}

export function fontSelection(style: ComputedStyle): CssFontSelection {
  const known = fontSelections.get(style);
  if (known) return known;
  const str = (key: string): string | undefined => {
    const v = style[key];
    return typeof v === "string" && v.trim() !== "" ? v : undefined;
  };
  const out: {
    standardFamily?: true;
    family?: string;
    style?: string;
    stretch?: string;
    kerning?: string;
    variantLigatures?: string;
    variantCaps?: string;
    variantPosition?: string;
    variantEastAsian?: string;
    variantAlternates?: string;
    variantNumeric?: string;
    featureSettings?: string;
    variationSettings?: string;
    opticalSizing?: string;
    synthesis?: string;
  } = {};
  if (style[STANDARD_FONT_FAMILY] === true) out.standardFamily = true;
  const family = str("fontFamily");
  if (family !== undefined && family.toLowerCase() !== "sans-serif") out.family = family;
  const fontStyle = str("fontStyle");
  if (fontStyle !== undefined && fontStyle !== "normal") out.style = fontStyle;
  const stretch = str("fontStretch");
  if (stretch !== undefined && stretch !== "normal") out.stretch = stretch;
  const kerning = str("fontKerning");
  if (kerning !== undefined && kerning !== "auto") out.kerning = kerning;
  const grabIfNotNormal = (key: string, field: Exclude<keyof typeof out, "standardFamily">): void => {
    const v = str(key);
    if (v !== undefined && v !== "normal") out[field] = v;
  };
  grabIfNotNormal("fontVariantLigatures", "variantLigatures");
  grabIfNotNormal("fontVariantCaps", "variantCaps");
  grabIfNotNormal("fontVariantPosition", "variantPosition");
  grabIfNotNormal("fontVariantEastAsian", "variantEastAsian");
  grabIfNotNormal("fontVariantAlternates", "variantAlternates");
  grabIfNotNormal("fontVariantNumeric", "variantNumeric");
  const featureSettings = str("fontFeatureSettings");
  if (featureSettings !== undefined && featureSettings !== "normal") {
    out.featureSettings = featureSettings;
  }
  const variationSettings = str("fontVariationSettings");
  if (variationSettings !== undefined && variationSettings !== "normal") {
    out.variationSettings = variationSettings;
  }
  const opticalSizing = str("fontOpticalSizing");
  if (opticalSizing !== undefined && opticalSizing !== "auto") {
    out.opticalSizing = opticalSizing;
  }
  const synthesis = str("fontSynthesis");
  if (synthesis !== undefined && synthesis !== "weight style small-caps position" && synthesis !== "weight style small-caps") {
    out.synthesis = synthesis;
  } else {
    const weight = str("fontSynthesisWeight") !== "none";
    const italic = str("fontSynthesisStyle") !== "none";
    const caps = str("fontSynthesisSmallCaps") !== "none";
    const position = str("fontSynthesisPosition") !== "none";
    if (!weight || !italic || !caps || !position) {
      out.synthesis = ((weight ? "weight " : "") + (italic ? "style " : "") +
        (caps ? "small-caps " : "") + (position ? "position" : "")).trimEnd() || "none";
    }
  }
  if (Object.isFrozen(style)) {
    const selection = sharedFontSelection(style, out);
    fontSelections.set(style, selection);
    return selection;
  }
  return out;
}

function shapingLanguage(language: string | undefined): Pick<ShapingFont, "language"> {
  return language === undefined ? {} : { language };
}

/**
 * `font-synthesis` → whether fake emboldening is allowed (RFC 0006).
 * `auto`/`""` ⇒ spec initial (`weight style small-caps`) ⇒ allowed; `none`
 * ⇒ none; otherwise the `weight` token decides.
 */
export function synthesizeBoldAllowed(css: CssFontSelection | undefined): boolean {
  const v = (css?.synthesis ?? "auto").trim().toLowerCase();
  if (v === "" || v === "auto") return true;
  if (v === "none") return false;
  return v.split(/\s+/).includes("weight");
}

/** `font-synthesis` allows a synthetic italic shear. Initial `auto` allows it. */
export function synthesizeStyleAllowed(css: CssFontSelection | undefined): boolean {
  const v = (css?.synthesis ?? "auto").trim().toLowerCase();
  if (v === "" || v === "auto") return true;
  if (v === "none") return false;
  return v.split(/\s+/).includes("style");
}

/**
 * Split `text` into whitespace-free tokens in VISUAL order: bidi-itemize the
 * whole string first (`bidiVisualRuns` applies UAX #9 L2 across the runs), then
 * split each run's text on whitespace — reversing the word order of odd-level
 * (RTL) runs. This is what makes multi-word RTL text come out right: "שלום
 * עולם" yields its words right-to-left, not merely each word internally
 * reversed. (The per-word shaping then re-itemizes each token for its own
 * internal run order.)
 */
function visualWords(text: string, direction: "ltr" | "rtl" | undefined): string[] {
  const words: string[] = [];
  for (const run of bidiVisualRuns(text, direction)) {
    const ws = run.text.split(/\s+/).filter((w) => w.length > 0);
    if (run.level % 2 === 1) ws.reverse();
    words.push(...ws);
  }
  return words;
}

/**
 * Shape one whitespace-free token: bidi-itemize → visual order → shape each
 * run once (`shapeLine` sees the whole run — kerning/ligatures/contextual
 * forms work). `letter-spacing` is distributed per SOURCE CLUSTER (its span
 * length × the value lands on the cluster's last output glyph), so the token
 * width stays `Σ advances + letterSpacing × word.length` — identical to the
 * pre-shaping accounting, now driven by real shaped positions.
 */
function verticalOrientationOf(text: string): "U" | "R" | "Tu" | "Tr" {
  const codePoint = text.codePointAt(0) ?? 0;
  let low = 0;
  let high = VERTICAL_ORIENTATION_RANGES.length - 1;
  while (low <= high) {
    const at = (low + high) >> 1;
    const [start, end, orientation] = VERTICAL_ORIENTATION_RANGES[at]!;
    if (codePoint < start) high = at - 1;
    else if (codePoint > end) low = at + 1;
    else return orientation;
  }
  return "R";
}

interface ShapingSegment {
  text: string;
  readonly rotate90?: true;
  readonly vertical?: "standard" | "alternate";
}

function wordShapingSegments(
  text: string,
  orientation: ShapingFont["textOrientation"],
  rtl: boolean,
): ShapingSegment[] {
  if (orientation === undefined) return [{ text }];
  if (orientation === "sideways") return [{ text, rotate90: true }];
  const segments: ShapingSegment[] = [];
  const clusters = graphemeSegments(text);
  for (const [index, cluster] of clusters.entries()) {
    const tone = /^[\u02c7\u02c9\u02ca\u02cb\u02d9]$/u.test(cluster) &&
      /\p{Script=Bopomofo}/u.test((clusters[index - 1] ?? "") + (clusters[index + 1] ?? ""));
    const property = tone ? "U" : verticalOrientationOf(cluster);
    const rotate = orientation === "mixed" && property === "R";
    const vertical = rotate ? undefined : property === "Tu" || property === "Tr" ? "alternate" : "standard";
    const isolated = orientation === "upright" && property === "R";
    const previous = segments.at(-1);
    if (!isolated && previous !== undefined && previous.vertical === vertical && previous.rotate90 === (rotate || undefined)) {
      previous.text += cluster;
    } else {
      segments.push({
        text: cluster,
        ...(vertical === undefined ? { rotate90: true } : { vertical }),
      });
    }
  }
  if (rtl && orientation !== "upright") segments.reverse();
  return segments;
}

interface TextAdvance {
  readonly start: number;
  readonly end: number;
  readonly x: number;
  readonly width: number;
  readonly reverse: boolean;
}

function utf16OffsetAtCodePoint(text: string, index: number): number {
  let offset = 0;
  let remaining = index;
  for (const character of text) {
    if (remaining === 0) break;
    remaining -= 1;
    offset += character.length;
  }
  return offset;
}

function appendTextAdvances(
  advances: TextAdvance[], text: string, sourceStart: number, left: number, right: number, reverse: boolean,
): void {
  if (text.length === 0) return;
  if (text.length === 1 || (text.length === 2 && (text.codePointAt(0) ?? 0) > 0xffff)) {
    advances.push({ start: sourceStart, end: sourceStart + text.length, x: left, width: Math.max(0, right - left), reverse });
    return;
  }
  const characters = graphemeSegments(text);
  const width = Math.max(0, right - left) / characters.length;
  let offset = sourceStart;
  for (const [index, character] of characters.entries()) {
    const end = offset + character.length;
    const visual = reverse ? characters.length - index - 1 : index;
    advances.push({ start: offset, end, x: left + visual * width, width, reverse });
    offset = end;
  }
}

function wordAdvance(shaper: TextShaper, word: string, font: ShapingFont, spacing: number, level?: number): number {
  if (spacing === 0 && font.textOrientation === undefined && (level !== undefined || word === " " ||
      word.length > 0 && font.direction !== "rtl" && /^[\x20-\x7e]+$/.test(word))) {
    const direction = level === undefined ? font.direction ?? "ltr" : level % 2 === 1 ? "rtl" : "ltr";
    return Number(shapeLineCached(shaper, word, font, direction, runScriptTag(word)).advance);
  }
  return shapeWordUnits(shaper, word, font, spacing, level).advance;
}

function unbrokenWord(units: readonly BidiBreakUnit[], start: number, head: string) {
  let last = start;
  let text = head;
  while (units[last]?.autoHyphen && last + 1 < units.length && text.length <= 128) {
    const next = units[last + 1]!;
    if (next.level !== units[start]!.level || next.spaceBefore || next.hardBreaksBefore) break;
    text += next.text;
    last++;
  }
  return { text, last };
}

type PositionedWord = {
  readonly glyphs: readonly ShapedWordGlyph[];
  readonly advance: number;
  readonly textAdvances?: readonly TextAdvance[];
};

const positionedWords = new WeakMap<object, { word: string; rtl: boolean; value: PositionedWord }>();

function shapeWordUnits(
  shaper: TextShaper,
  word: string,
  font: ShapingFont,
  letterSpacing: number,
  resolvedLevel?: number,
  collectTextAdvances = false,
): PositionedWord {
  const backwardRun = resolvedLevel !== undefined && resolvedLevel % 2 === 1;
  const horizontal = resolvedLevel !== undefined && letterSpacing === 0 &&
    font.textOrientation === undefined && word.length <= 32
    ? shapeLineCached(shaper, word, font, backwardRun ? "rtl" : "ltr", runScriptTag(word)) : undefined;
  if (horizontal) {
    const cached = positionedWords.get(horizontal);
    if (cached && cached.rtl === backwardRun && cached.word === word &&
        (!collectTextAdvances || cached.value.textAdvances !== undefined)) return cached.value;
  }
  let reusable: { key: object; rtl: boolean } | undefined;
  const glyphs: ShapedWordGlyph[] = [];
  let pen = 0;
  const textAdvances: TextAdvance[] | undefined = collectTextAdvances ? [] : undefined;
  const runs = resolvedLevel === undefined
    ? bidiVisualRuns(word, font.direction)
    : [{ text: word, level: resolvedLevel }];
  for (const run of runs) {
    const rtl = run.level % 2 === 1;
    const segments = wordShapingSegments(run.text, font.textOrientation, rtl);
    let segmentOffset = rtl && font.textOrientation !== "upright" ? run.text.length : 0;
    const runOffset = textAdvances !== undefined && "start" in run
      ? utf16OffsetAtCodePoint(word, (run as { start: number }).start) : 0;
    for (const segment of segments) {
      const backward = rtl && font.textOrientation !== "upright";
      if (backward) segmentOffset -= segment.text.length;
      const shaped = horizontal ?? shapeLineCached(shaper, segment.text, {
        ...font,
        direction: rtl ? "rtl" : "ltr",
        script: runScriptTag(segment.text),
        ...(segment.vertical === undefined ? {} : { vertical: segment.vertical }),
      });
      if (runs.length === 1 && letterSpacing === 0 && font.textOrientation === undefined && word.length <= 32 && shaped.glyphs.length <= 32) {
        const cached = horizontal ? undefined : positionedWords.get(shaped);
        if (cached && cached.rtl === rtl && cached.word === word && (!collectTextAdvances || cached.value.textAdvances !== undefined)) {
          return cached.value;
        }
        reusable = { key: shaped, rtl };
      }
      const needSpans = letterSpacing !== 0 || textAdvances !== undefined;
      const simple = needSpans && shaped.glyphs.length === segment.text.length &&
        shaped.glyphs.every((glyph, i) => glyph.cluster === (backward ? segment.text.length - i - 1 : i));
      const spans = !needSpans || simple ? undefined
        : clusterSpanLengths(shaped.glyphs.map((g) => g.cluster), segment.text.length);
      let clusterStart = pen;
      for (let i = 0; i < shaped.glyphs.length; i += 1) {
        const g = shaped.glyphs[i]!;
        const lastOfCluster =
          i + 1 === shaped.glyphs.length || shaped.glyphs[i + 1]!.cluster !== g.cluster;
        const span = simple ? 1 : spans?.get(g.cluster) ?? 0;
        const spacing = lastOfCluster ? letterSpacing * span : 0;
        const advance = Number(g.advance) + spacing;
        glyphs.push({
          glyphId: g.glyphId,
          faceIndex: g.faceIndex,
          dx: pen + Number(g.xOffset),
          dy: Number(g.yOffset),
          advance,
          ...(g.invisible === true ? { invisible: true } : {}),
          ...(g.sizeScale === undefined ? {} : { sizeScale: g.sizeScale }),
          ...(g.variations === undefined ? {} : { variations: g.variations }),
          ...(segment.rotate90 ? { rotate90: true } : {}),
          ...(g.verticalOrigin === undefined ? {} : { verticalOrigin: g.verticalOrigin }),
        });
        pen += advance;
        if (textAdvances !== undefined && lastOfCluster) {
          const clusterEnd = g.cluster + span;
          const offset = runOffset + segmentOffset + g.cluster;
          appendTextAdvances(textAdvances, segment.text.slice(g.cluster, clusterEnd), offset, clusterStart, pen, rtl);
          clusterStart = pen;
        }
      }
      if (!backward) segmentOffset += segment.text.length;
    }
  }
  const value = { glyphs, advance: pen, ...(textAdvances === undefined ? {} : { textAdvances }) };
  if (reusable) positionedWords.set(reusable.key, { word, rtl: reusable.rtl, value });
  return value;
}

function exceedsLineExtent(extent: number, limit: number): boolean {
  return extent > limit && extent - limit > Number.EPSILON * 8 * Math.max(1, Math.abs(limit));
}

function readWhiteSpace(style: ComputedStyle): string {
  switch (style["whiteSpaceCollapse"]) {
    case "preserve":
      return style["textWrapMode"] === "nowrap" ? "pre" : "pre-wrap";
    case "preserve-breaks":
      return "pre-line";
    case "preserve-spaces":
    case "break-spaces":
    case "discard":
      return style["whiteSpaceCollapse"];
  }
  const value = style["whiteSpace"];
  return value === "pre" || value === "pre-wrap" || value === "pre-line" || value === "break-spaces" ? value : "normal";
}

function whiteSpaceWraps(style: ComputedStyle): boolean {
  return style["textWrapMode"] !== "nowrap" && style["whiteSpace"] !== "nowrap" &&
    style["whiteSpace"] !== "pre" && style["textWrap"] !== "nowrap";
}

/**
 * Whether the `white-space` keyword preserves NEWLINES as hard breaks
 * (`pre`, `pre-wrap`, `pre-line`, `break-spaces`; CSS Text §4.1). `normal` /
 * `nowrap` collapse `\n` into a plain space (handled by the `\s+` tokenizer).
 */
function whiteSpaceKeepsNewlines(keyword: string): boolean {
  return keyword === "pre" || keyword === "pre-wrap" || keyword === "pre-line" || keyword === "break-spaces";
}

function textForBidi(text: string, whiteSpace: string): string {
  if (whiteSpace === "discard") return text.replace(/[ \t\r\n\f]+/g, "");
  if (whiteSpace === "preserve-spaces") return text.replace(/\r\n?|[\n\t\f]/g, " ");
  if (!/[\r\n\f]/.test(text)) return text;
  return whiteSpaceKeepsNewlines(whiteSpace)
    ? text.replace(/\r\n?/g, "\n")
    : text.replace(/\r\n?|[\n\f]/g, " ");
}

const bidiParagraphSeparators = new RegExp(`([${String.fromCodePoint(0x0a, 0x0d, 0x1c, 0x1d, 0x1e, 0x85, 0x2029)}])`, "u");

function splitBidiParagraphs(text: string): { text: string; break: boolean }[] {
  return text.split(bidiParagraphSeparators).map((text, index) => ({
    text,
    break: index % 2 === 1,
  }));
}

/**
 * The CSS Text break keywords of a text run as {@link BreakOptions} for
 * {@link breakUnits} — `word-break`/`line-break`/`overflow-wrap`/`hyphens`
 * (all inherited, all already on the computed style).
 */
function breakOptionsOf(style: ComputedStyle, lang?: string): BreakOptions {
  const wb = typeof style["wordBreak"] === "string" ? style["wordBreak"] : "normal";
  const lb = typeof style["lineBreak"] === "string" ? style["lineBreak"] : "auto";
  const ow = typeof style["overflowWrap"] === "string" ? style["overflowWrap"] : "normal";
  const hy = typeof style["hyphens"] === "string" ? style["hyphens"] : "manual";
  return {
    ...(wb === "break-all" ? { breakAll: true } : {}),
    ...(wb === "keep-all" ? { keepAll: true } : {}),
    lineBreak:
      lb === "loose" || lb === "normal" || lb === "strict" || lb === "anywhere"
        ? lb
        : "auto",
    ...(ow === "anywhere" ? { anywhere: true } : {}),
    hyphens: hy === "none" || hy === "auto" ? hy : "manual",
    ...(lang === undefined ? {} : { lang }),
  };
}

interface BidiBreakUnit extends BreakUnit {
  readonly level: number;
  readonly baseLevel: number;
  readonly spaceLevel: number;
  readonly whitespace?: true;
  readonly hangs?: true;
  readonly isolate?: "open" | "close";
  readonly continuesTextUnit?: true;
}

interface TextBreakPartContext {
  readonly dictionary?: DictionaryBreakContext;
  readonly continuesUnit: boolean;
}

function textBreakContexts(
  parts: readonly LogicalPart[],
  optionsFor: (part: LogicalPart) => BreakOptions | undefined,
): Map<LogicalPart, TextBreakPartContext> {
  const contexts = new Map<LogicalPart, TextBreakPartContext>();
  let group: { part: LogicalPart; offset: number; options: BreakOptions }[] = [];
  let text = "";
  const flush = (): void => {
    if (group.length > 0) {
      const words = dictionaryWords(text, group[0]!.options.lang);
      const positions = words.length > 0 ? dictionaryBreakPositions(words) : undefined;
      const graphemes = group.length > 1 ? graphemeBreakPositions(text) : undefined;
      let wordIndex = 0;
      for (const { part, offset, options } of group) {
        while (words[wordIndex] !== undefined && words[wordIndex]!.end <= offset) wordIndex += 1;
        const word = words[wordIndex];
        const insideGrapheme = graphemes !== undefined && !graphemes.has(offset);
        const insideWord = word !== undefined && word.start < offset &&
          !options.breakAll && options.lineBreak !== "anywhere";
        if (insideGrapheme || insideWord || positions !== undefined) {
          contexts.set(part, {
            continuesUnit: insideGrapheme || insideWord,
            ...(positions === undefined ? {} : { dictionary: { positions, offset } }),
          });
        }
      }
    }
    group = [];
    text = "";
  };
  for (const part of parts) {
    if (part.isolate !== undefined) continue;
    const options = part.hardBreak ? undefined : optionsFor(part);
    if (options === undefined) {
      flush();
    } else {
      group.push({ part, offset: text.length, options });
      text += part.text;
    }
  }
  flush();
  return contexts;
}

interface TextSourceSpan {
  readonly start: number;
  readonly end: number;
}

interface TextUnitSource extends TextSourceSpan {
  readonly space?: TextSourceSpan;
}

function textUnitSources(text: string, units: readonly BidiBreakUnit[], from = 0): {
  sources: readonly (TextUnitSource | undefined)[]; cursor: number;
} {
  const sources = new Array<TextUnitSource | undefined>(units.length);
  let cursor = from;
  for (let i = 0; i < units.length; i++) {
    const unit = units[i]!;
    if (!unit.text || unit.isolate !== undefined) continue;
    const start = text.indexOf(unit.text, cursor);
    if (start < 0) continue;
    const end = start + unit.text.length;
    let gap = unit.spaceBefore ? cursor : start;
    while (gap < start) {
      const code = text.charCodeAt(gap);
      if (code === 32 || code === 9 || code === 10 || code === 12 || code === 13) break;
      gap++;
    }
    sources[i] = gap < start ? { start, end, space: { start: gap, end: start } } : { start, end };
    cursor = end;
  }
  return { sources, cursor };
}

function logicalTokens(
  src: string,
  direction: "ltr" | "rtl" | undefined,
  whiteSpace: string,
  wrap?: { readonly open: string; readonly close: string } | null,
  breakOpts?: BreakOptions,
  plaintextFallback?: "ltr" | "rtl",
): { readonly units: readonly BidiBreakUnit[]; readonly trailingBreaks: number } {
  if (!wrap && src.length && direction !== "rtl" && (direction === "ltr" || plaintextFallback !== "rtl") && simpleLtrText(src)) {
    const { units } = breakBidiPart(src, 0, 0, whiteSpace, breakOpts ?? {}, undefined);
    return { units, trailingBreaks: 0 };
  }
  const pieces =
    wrap === undefined || wrap === null
      ? [{ text: src }]
      : splitBidiParagraphs(src).map(({ text, break: paragraphBreak }) => ({
          text: paragraphBreak ? text : wrap.open + text + wrap.close,
        }));
  const opts: BreakOptions = breakOpts ?? {};
  const out: BidiBreakUnit[] = [];
  let spaceLevel: number | undefined;
  let pendingHard = 0;
  const parts = logicalOrderParts(pieces, direction, plaintextFallback);
  const textBreaks = parts.length > 1 && hasContextualBreaks(src) ? textBreakContexts(parts, () => opts) : undefined;
  for (const part of parts) {
    if (part.hardBreak === true) {
      pendingHard += 1;
      spaceLevel = undefined;
      continue;
    }
    if (part.isolate !== undefined) {
      out.push({
        text: "", level: part.level, baseLevel: part.baseLevel, spaceLevel: part.level,
        spaceBefore: false, hardBreaksBefore: 0, shyAfter: false, whitespace: true, isolate: part.isolate,
      });
      continue;
    }
    const tokens = breakBidiPart(part.text, part.level, part.baseLevel, whiteSpace, opts, spaceLevel, textBreaks?.get(part));
    for (const unit of tokens.units) {
      out.push(pendingHard === 0 ? unit : { ...unit, hardBreaksBefore: unit.hardBreaksBefore + pendingHard });
      pendingHard = 0;
    }
    spaceLevel = tokens.trailingSpaceLevel;
  }
  return { units: out, trailingBreaks: pendingHard };
}

function breakBidiPart(
  text: string,
  level: number,
  baseLevel: number,
  whiteSpace: string,
  options: BreakOptions,
  previousSpaceLevel: number | undefined,
  context?: TextBreakPartContext,
  prepared?: BreakUnit[],
): { units: BidiBreakUnit[]; trailingSpaceLevel?: number } {
  const dictionary = context?.dictionary;
  const breakOptions = options.anywhere && (dictionary !== undefined || hasDictionaryText(text))
    ? { ...options, anywhere: false }
    : options;
  const collect = (content: string, offset: number): BreakUnit[] =>
    breakUnits(content, breakOptions, dictionary === undefined ? undefined : {
      positions: dictionary.positions, offset: dictionary.offset + offset,
    });
  if (whiteSpace === "pre" || whiteSpace === "pre-wrap" || whiteSpace === "break-spaces" || whiteSpace === "preserve-spaces") {
    const units: BidiBreakUnit[] = [];
    let offset = 0;
    for (const piece of text.split(/([ \t]+)/)) {
      if (/^[ \t]/.test(piece)) {
        for (const space of piece) {
          units.push({
            text: space, level, baseLevel, spaceLevel: level, whitespace: true,
            ...(whiteSpace === "pre-wrap" ? { hangs: true } : {}),
            spaceBefore: false, hardBreaksBefore: 0, shyAfter: false,
          });
        }
      } else {
        for (const unit of collect(piece, offset)) {
          units.push({ ...unit, level, baseLevel, spaceLevel: level,
            ...(units.length === 0 && context?.continuesUnit ? { continuesTextUnit: true } : {}) });
        }
      }
      offset += piece.length;
    }
    return { units };
  }

  const units = (prepared ?? collect(text, 0)) as { -readonly [K in keyof BidiBreakUnit]: BidiBreakUnit[K] }[];
  for (const unit of units) {
    unit.level = level;
    unit.baseLevel = baseLevel;
    unit.spaceLevel = level;
  }
  const first = units[0];
  if (first) {
    if (previousSpaceLevel !== undefined) {
      first.spaceBefore = true;
      first.spaceLevel = previousSpaceLevel;
    }
    if (context?.continuesUnit) first.continuesTextUnit = true;
  }
  const trailingSpaceLevel = /[ \t]$/.test(text)
    ? units.length === 0 ? previousSpaceLevel ?? level : level
    : units.length === 0 ? previousSpaceLevel : undefined;
  return { units, ...(trailingSpaceLevel === undefined ? {} : { trailingSpaceLevel }) };
}

interface BidiLineItem {
  level: number;
  readonly baseLevel: number;
  readonly width: number;
  readonly whitespace?: true;
  readonly hangs?: true;
}

function finishBidiLine<T extends BidiLineItem>(line: T[]): { hangingWidth: number; startShift: number } {
  let hangingWidth = 0;
  let startShift = 0;
  for (let i = line.length - 1; i >= 0 && line[i]!.whitespace === true; i -= 1) {
    const item = line[i]!;
    item.level = item.baseLevel;
    if (item.hangs) {
      hangingWidth += item.width;
      if (item.baseLevel % 2 === 1) startShift += item.width;
    }
  }
  reorderLine(line);
  return { hangingWidth, startShift };
}

function preservedSpaceAdvance(text: string, advance: number, offset: number): number {
  if (text !== "\t") return advance;
  const tabWidth = 8 * Math.max(0, advance);
  return tabWidth === 0 ? 0 : tabWidth - (offset % tabWidth);
}

/**
 * The `text-indent` shift for a block's FIRST formatted line, in px. Lengths
 * pass through; `<percent>` resolves against the containing block's inline
 * size (CSS Text §3.6). Negative values shift the line start left of the box
 * edge (allowed; the line may overflow leftward).
 */
function readTextIndent(style: ComputedStyle | null, containingWidth: number): number {
  if (style === null) return 0;
  const raw = style["textIndent"];
  const len = readLengthOr(raw);
  if (len !== null) return len;
  const pct = percentOf(raw);
  return pct !== null ? (pct / 100) * containingWidth : resolveLengthPercentage(raw, containingWidth) ?? 0;
}

/** A parsed `vertical-align` (CSS 2.1 §10.8.1): keyword, `<length>` raise, or
 * `<percent>` of the line box's own line-height. */
type VerticalAlign =
  | { readonly kind: "baseline" | "sub" | "super" | "top" | "text-top" | "middle" | "bottom" | "text-bottom" }
  | { readonly kind: "length"; readonly len: number }
  | { readonly kind: "percent"; readonly pct: number };

function readVerticalAlign(style: ComputedStyle | null): VerticalAlign {
  const raw = style === null ? undefined : style["verticalAlign"];
  if (typeof raw === "string") {
    const k = raw.trim().toLowerCase();
    switch (k) {
      case "baseline": case "sub": case "super": case "top":
      case "text-top": case "middle": case "bottom": case "text-bottom":
        return { kind: k };
      default: break;
    }
    const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(k);
    if (pct !== null) return { kind: "percent", pct: Number(pct[1]) };
  }
  const len = readLengthOr(raw);
  if (len !== null) return { kind: "length", len };
  const pctObj = percentOf(raw);
  if (pctObj !== null) return { kind: "percent", pct: pctObj };
  return { kind: "baseline" };
}

/** `display` values that form a table row GROUP (CSS 2.1 §17.2.1). */
const TABLE_GROUP_DISPLAYS: ReadonlySet<string> = new Set([
  "table-row-group",
  "table-header-group",
  "table-footer-group",
]);
const TABLE_INTERNAL_DISPLAYS = new Set([
  ...TABLE_GROUP_DISPLAYS, "table-row", "table-cell", "table-column", "table-column-group", "table-caption",
]);

/** An HTML `colspan`/`rowspan` attribute → a clamped positive integer. */
function clampSpan(raw: string | undefined): number {
  const n = raw === undefined ? 1 : Number(raw);
  return Number.isFinite(n) && n >= 1 ? Math.min(1000, Math.floor(n)) : 1;
}

/** `border-collapse` — `collapse` removes all inter-cell spacing. */
function readBorderCollapse(style: ComputedStyle): boolean {
  return typeof style["borderCollapse"] === "string" && style["borderCollapse"].trim() === "collapse";
}

/**
 * `border-spacing: <h> [<v>]` in px — spacing between cells AND between cells
 * and the table edge (CSS 2.1 §17.6.1); a single value sets both.
 */
function readBorderSpacing(style: ComputedStyle): { h: number; v: number } {
  const raw = style["borderSpacing"];
  const parts = typeof raw === "string" ? raw.trim().split(/\s+/).filter(Boolean) : [];
  const h = parts.length > 0 ? readGapLength(parts[0], 0) : readGapLength(raw, 0);
  const v = parts.length > 1 ? readGapLength(parts[1]!, 0) : h;
  return { h, v };
}

/** `table-layout` — `fixed` sizes columns from the first row only. */
function readTableLayout(style: ComputedStyle): string {
  const v = style["tableLayout"];
  return typeof v === "string" ? v.trim() : "auto";
}

/**
 * The atomic box's margin-box TOP for its `vertical-align` inside a line box
 * `[lineTop, lineBottom]` with `baseline` at `lineTop + ascent` (CSS 2.1
 * §10.8.1). An atomic's baseline is approximated by its bottom margin edge
 * (the spec rule for an inline-block with no text baseline inside). `middle`
 * uses the x-height/2 ≈ 0.25em approximation; `sub`/`super` shift the baseline
 * by 0.2em/0.33em. `<length>` and `<percent>` raise the box ABOVE baseline.
 */
/**
 * The atomic box's baseline offset from its own margin-box TOP (CSS 2.1
 * §10.8.1): `useTextBaseline` ⇒ `contentTop + 0.8em` (the strut/first-line
 * baseline approximation — a real `ascentEm` rides on the member when the
 * shaper supplies one); otherwise the bottom margin edge (the spec rule for
 * an inline-block / replaced box with no in-flow line box).
 */
function atomicBaselineOff(frag: Fragment, style: ComputedStyle, useTextBaseline: boolean, central: boolean, baselineOff?: number): number {
  const synthesized = frag.box.marginBox.height * (central ? 0.5 : 1);
  if (style["display"] === "inline-block") {
    return !isScrollContainer(style) && frag.lastBaseline !== undefined ? frag.lastBaseline : synthesized;
  }
  if (isInlineContainer(style["display"])) return frag.firstBaseline ?? synthesized;
  if (!useTextBaseline) {
    return synthesized;
  }
  const contentTop = Number(frag.box.contentBox.y) - Number(frag.box.marginBox.y);
  return contentTop + (baselineOff ?? 0.8 * Number(style.fontSize));
}

/**
 * The atomic box's margin-box TOP for its `vertical-align` inside a line box
 * `[lineTop, lineBottom]` with the text baseline at `baseline`. `baselineOff`
 * is the box's own baseline distance from its margin-box top (see
 * {@link atomicBaselineOff}); `middle` aligns the box's CENTRE to
 * baseline + x-height/2 (≈0.25em); `sub`/`super` shift the baseline by
 * 0.2em/0.33em; `<length>`/`<percent>` raise the box's baseline upward.
 */
function verticalAlignTop(
  va: VerticalAlign,
  atomicH: number,
  baselineOff: number,
  fontSize: number,
  lineTop: number,
  lineBottom: number,
  baselineDelta: number,
  lineHeight: number,
  xHeight?: number,
  script?: { sub?: number; super?: number },
): number {
  // baselineDelta is `baseline − lineTop` measured BEFORE the line-top addition
  // so `lineTop + (baselineDelta − baselineOff)` cancels exactly (baseline =
  // lineTop + 0.8em, baselineOff = contentTop + 0.8em → no float residue).
  const middleRise = xHeight !== undefined ? xHeight / 2 : fontSize * 0.25;
  switch (va.kind) {
    case "top":
      return lineTop;
    case "bottom":
      return lineBottom - atomicH;
    case "text-top":
      return lineTop + Math.max(0, (lineHeight - fontSize) / 2);
    case "text-bottom":
      return lineTop + (lineHeight + fontSize) / 2 - atomicH;
    case "middle":
      return lineTop + baselineDelta - middleRise - atomicH / 2;
    case "sub":
      return lineTop + (baselineDelta + (script?.sub ?? fontSize * 0.2) - baselineOff);
    case "super":
      return lineTop + (baselineDelta - (script?.super ?? fontSize * 0.33) - baselineOff);
    case "length":
      return lineTop + (baselineDelta - va.len - baselineOff);
    case "percent":
      return lineTop + (baselineDelta - (va.pct / 100) * lineHeight - baselineOff);
    case "baseline":
    default:
      return lineTop + (baselineDelta - baselineOff);
  }
}

/** The `text-align` keyword (inherited); absent/invalid ⇒ the initial `start`. */
function readTextAlign(style: ComputedStyle): string {
  const value = style["textAlign"];
  return typeof value === "string" ? value : "start";
}

/** The `text-wrap` keyword (inherited); absent/invalid ⇒ the initial `wrap`. */
function readTextWrap(style: ComputedStyle): string {
  const mode = style["textWrapStyle"];
  if (typeof mode === "string" && mode !== "auto") return mode;
  const value = style["textWrap"];
  return typeof value === "string" ? value : "wrap";
}

function textAlignOffset(
  align: string,
  containingWidth: Px,
  contentWidth: Px,
  rtl: boolean,
): number {
  const slack = containingWidth - contentWidth;
  if (slack < 0) return rtl ? slack : 0;
  switch (align) {
    case "right":
      return slack;
    case "left":
      return 0;
    case "end":
      return rtl ? 0 : slack;
    case "center":
      return slack / 2;
    default:
      return rtl ? slack : 0; // start / justify — the direction-aware start edge
  }
}

/**
 * Clamp a resolved CONTENT length against the node's `min-*`/`max-*` sizing
 * fields (`LengthSizing` = `Px | "auto" | "none"`). The min/max are expressed in
 * the same box as the content length here (we subtract this box's own
 * padding+border from a border-box-relative min/max so they constrain the
 * content consistently with `resolveWidth`/`resolveHeight`). The CSS rule is:
 * apply `max` first (a `<length>`; `none` ⇒ no upper bound), then `min` (a
 * `<length>`; `auto`/absent ⇒ 0), so `min` always wins a conflict. Absent both
 * ⇒ the value is returned unchanged (byte-for-byte Phase-1 behaviour).
 */
function clampSize(
  content: Px,
  minValue: unknown,
  maxValue: unknown,
  inset: number,
  boxSizing: "content-box" | "border-box",
): Px {
  let result = content;
  // `max-*`: a numeric length is an upper bound; "none"/absent imposes none.
  if (typeof maxValue === "number" && Number.isFinite(maxValue)) {
    const maxContent = boxSizing === "border-box" ? maxValue - inset : maxValue;
    result = px(Math.min(result, Math.max(0, maxContent)));
  }
  // `min-*`: a numeric length is a lower bound; "auto"/absent is 0.
  if (typeof minValue === "number" && Number.isFinite(minValue)) {
    const minContent = boxSizing === "border-box" ? minValue - inset : minValue;
    result = px(Math.max(result, Math.max(0, minContent)));
  }
  return result;
}

/**
 * Resolve the content width (design.md §8.2 `resolveWidth`). A declared length
 * wins; `auto` (the initial value) fills the containing block minus horizontal
 * margins, clamped to a non-negative width.
 */
function resolveWidth(
  style: ComputedStyle,
  containingWidth: Px,
  margin: Edges<Px>,
  padding: Edges<Px> = ZERO_MARGIN,
  border: Edges<Px> = ZERO_MARGIN,
  intrinsic?: (value: unknown, available: number) => number | null,
): Px {
  const insetX = padding.left + padding.right + border.left + border.right;
  const boxSizing = readBoxSizing(style);
  const available = containingWidth - margin.left - margin.right - insetX;
  const length = (value: unknown): number | null => {
    const declared = resolveSizingLength(value, containingWidth);
    if (declared !== null) return declared;
    const size = intrinsic?.(value, available);
    return size == null ? null : size + (boxSizing === "border-box" ? insetX : 0);
  };
  const declared = length(style["width"]);
  const content = declared === null ? available : boxSizing === "border-box" ? declared - insetX : declared;
  return clampSize(px(Math.max(0, content)), length(style["minWidth"]), length(style["maxWidth"]), insetX, boxSizing);
}

function evalSizingCalc(value: unknown, percentBasis: number | undefined): number | null {
  if (!isSpecifiedCalc(value)) return null;
  const basis = percentBasis !== undefined && Number.isFinite(percentBasis) && percentBasis >= 0 ? percentBasis : null;
  return evaluateCalc(value.ast, (length, unit) => unit === "%" && basis !== null ? length * basis / 100 : null);
}

function isIntrinsicSize(value: unknown): boolean {
  return value === "min-content" || value === "max-content" || value === "fit-content";
}

function isStretchSize(value: unknown): boolean {
  return value === "stretch" || value === "-webkit-fill-available";
}

function resolveSizingLength(value: unknown, basis?: number): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
  const percent = percentOf(value);
  const length = percent !== null
    ? (basis === undefined ? null : (percent * basis) / 100)
    : evalSizingCalc(value, basis);
  return length === null || !Number.isFinite(length) ? null : Math.max(0, length);
}

/**
 * Whether `height` resolves without looking at content: a length, `stretch`
 * against a definite containing height, or a percentage / percentage-calc
 * against that same height. `auto` is indefinite.
 */
/** Preferred width/height from `aspect-ratio`, or null for `auto` / unparsable. */
function aspectRatioOf(style: ComputedStyle): number | null {
  const raw = style["aspectRatio"];
  if (typeof raw !== "string") return null;
  const text = raw.trim().toLowerCase();
  if (text === "" || text === "auto") return null;
  const match = /^(?:auto\s+)?(\d+(?:\.\d+)?)(?:\s*\/\s*(\d+(?:\.\d+)?))?$/.exec(text);
  if (match === null) return null;
  const width = Number(match[1]);
  const height = match[2] === undefined ? 1 : Number(match[2]);
  if (!(width > 0) || !(height > 0)) return null;
  return width / height;
}

function isDefiniteBlockSize(declared: unknown, containingHeight: number | undefined): boolean {
  return isStretchSize(declared)
    ? containingHeight !== undefined && Number.isFinite(containingHeight) && containingHeight >= 0
    : resolveSizingLength(declared, containingHeight) !== null;
}

/**
 * Resolve the content height (design.md §8.2 `resolveHeight`). A declared length
 * wins; `auto` (the initial value) is the accumulated child content height.
 * Under `border-box` a declared height is reduced by this box's own vertical
 * padding+border (zero insets ⇒ unchanged). `stretch` sizes the margin box to
 * the containing block. A percentage `calc()` resolves against that same height.
 */
function resolveHeight(
  style: ComputedStyle,
  contentHeight: Px,
  padding: Edges<Px> = ZERO_MARGIN,
  border: Edges<Px> = ZERO_MARGIN,
  containingHeight?: number,
): Px {
  const insetY = padding.top + padding.bottom + border.top + border.bottom;
  const boxSizing = readBoxSizing(style);
  const declared = style["height"];
  const height = resolveSizingLength(declared, containingHeight);
  let content = height === null ? contentHeight : height - (boxSizing === "border-box" ? insetY : 0);
  if (isStretchSize(declared) && containingHeight !== undefined && Number.isFinite(containingHeight) && containingHeight >= 0) {
    const margin = resolveMargin(style);
    content = containingHeight - margin.top - margin.bottom - insetY;
  }
  // Clamp against min-height/max-height (absent ⇒ unchanged).
  const cell = readDisplay(style) === "table-cell";
  const bound = (value: unknown): number | null => {
    const length = resolveSizingLength(value, containingHeight);
    if (length !== null) return length;
    if (isIntrinsicSize(value)) return readDisplay(style) === "table" ? null : contentHeight + (boxSizing === "border-box" ? insetY : 0);
    if (!isStretchSize(value) || containingHeight === undefined) return null;
    const margin = resolveMargin(style);
    return Math.max(0, containingHeight - margin.top - margin.bottom - (boxSizing === "border-box" ? 0 : insetY));
  };
  return clampSize(px(Math.max(0, content)), cell ? null : bound(style["minHeight"]),
    cell ? null : bound(style["maxHeight"]), insetY, boxSizing);
}

// ---------------------------------------------------------------------------
// BoxGeometry construction + positioning.
// ---------------------------------------------------------------------------

/**
 * Build a fragment's {@link BoxGeometry} at the origin (margin-box top-left at
 * `(0, 0)`), nesting the four CSS boxes:
 *
 *     marginBox ⊇ borderBox ⊇ paddingBox ⊇ contentBox
 *
 * `width`/`height` are the CONTENT dimensions; the border box grows by padding
 * then border, and the margin box grows by margin. `getBoundingClientRect`
 * reads `borderBox`, so its size is `content + padding + border`. When padding
 * and border are zero (the overwhelming common case, and every Phase-1 test),
 * all four boxes coincide in size exactly as before — byte-for-byte unchanged.
 *
 * The content origin sits at `(margin.left + border.left + padding.left,
 * margin.top + border.top + padding.top)` from the margin-box origin, so a
 * child laid out at the parent's content origin is inset by the parent's
 * border+padding (the caller offsets children into content space).
 */
function buildBoxAtOrigin(
  margin: Edges<Px>,
  width: Px,
  height: Px,
  padding: Edges<Px> = ZERO_MARGIN,
  border: Edges<Px> = ZERO_MARGIN,
): BoxGeometry {
  const paddingW = width + padding.left + padding.right;
  const paddingH = height + padding.top + padding.bottom;
  const borderW = paddingW + border.left + border.right;
  const borderH = paddingH + border.top + border.bottom;

  // The border box is offset from the margin-box origin by the margins.
  const borderX = margin.left;
  const borderY = margin.top;
  const borderBox: Rect = makeRect(px(borderX), px(borderY), px(borderW), px(borderH));
  const paddingBox: Rect = !border.top && !border.bottom && !border.left && !border.right ? borderBox : makeRect(
    px(borderX + border.left),
    px(borderY + border.top),
    px(paddingW),
    px(paddingH),
  );
  const contentBox: Rect = !padding.top && !padding.bottom && !padding.left && !padding.right ? paddingBox : makeRect(
    px(borderX + border.left + padding.left),
    px(borderY + border.top + padding.top),
    width,
    height,
  );
  const marginBox: Rect = !margin.top && !margin.bottom && !margin.left && !margin.right ? borderBox : makeRect(
    px(0),
    px(0),
    px(margin.left + borderW + margin.right),
    px(margin.top + borderH + margin.bottom),
  );
  return {
    x: borderBox.x,
    y: borderBox.y,
    width,
    height,
    contentBox,
    paddingBox,
    borderBox,
    marginBox,
  };
}

/** Return a copy of `frag` with its own box translated by `(dx, dy)`. Descendant
 * fragments are relative to `frag`, so they are intentionally left untouched. */

function placeAbsoluteFragment(
  layoutNodeFn: (id: NodeId, w: Px, ch?: number, forceH?: number, stretchInline?: boolean, inlineBasis?: Px) => Fragment | null,
  childNodeId: NodeId,
  childStyle: ComputedStyle | null,
  padCbW: number,
  padCbH: number,
  padEdgeLeft: number,
  padEdgeTop: number,
  staticPosition: { readonly x: number; readonly y: number; readonly fromRight?: boolean; readonly fromBottom?: boolean },
  fragmentAt?: (id: FragmentId) => Fragment | undefined,
  measureMaxContent?: (id: NodeId) => number,
  measureMinContent?: (id: NodeId) => number,
): Fragment | null {
  const declaredTop = readInsetValue(childStyle, "top", padCbH);
  const declaredLeft = readInsetValue(childStyle, "left", padCbW);
  const declaredBottom = readInsetValue(childStyle, "bottom", padCbH);
  const declaredRight = readInsetValue(childStyle, "right", padCbW);
  // A non-stretch self-alignment (or a table) sizes the automatic axis to the
  // content instead of stretching between the insets. Auto margins then share
  // whatever space is left.
  const fitBlock = fitsContentOnAxis(childStyle, "alignSelf");
  const fitInline = fitsContentOnAxis(childStyle, "justifySelf");
  let usedW = padCbW;
  let forceH: number | undefined;
  let topOffset: number;
  let leftOffset: number;
  // css-position-3 §4.1: an automatic inline size is fit-content whenever the
  // box is NOT stretched between two declared insets — including the
  // one-inset (`right` only) and static-position cases.
  const declaredWidth = childStyle?.["width"];
  const autoWidth = declaredWidth === undefined || declaredWidth === "auto";
  const stretchInline = autoWidth && !fitInline && declaredLeft !== null && declaredRight !== null;
  if (autoWidth && !stretchInline && measureMaxContent !== undefined) {
    const fromStart = staticPosition.x - padEdgeLeft;
    const inset = declaredLeft === null && declaredRight === null
      ? staticPosition.fromRight === true ? padCbW - fromStart : fromStart
      : (declaredLeft ?? 0) + (declaredRight ?? 0);
    const available = Math.max(0, padCbW - inset);
    const max = measureMaxContent(childNodeId);
    usedW = max <= available ? max : Math.min(max, Math.max(available, measureMinContent?.(childNodeId) ?? 0));
  }
  if (stretchInline) usedW = Math.max(0, padCbW - declaredLeft - declaredRight);
  if (declaredLeft !== null) {
    leftOffset = padEdgeLeft + declaredLeft;
  } else if (declaredRight !== null) {
    leftOffset = padEdgeLeft;
  } else {
    leftOffset = staticPosition.x;
  }
  const declaredHeight = childStyle?.["height"];
  const autoHeight = declaredHeight === undefined || declaredHeight === "auto";
  if (declaredTop !== null && declaredBottom !== null && !fitBlock && autoHeight) {
    forceH = Math.max(0, padCbH - declaredTop - declaredBottom);
    topOffset = padEdgeTop + declaredTop;
  } else if (declaredTop !== null) {
    topOffset = padEdgeTop + declaredTop;
  } else if (declaredBottom !== null) {
    topOffset = padEdgeTop;
  } else {
    topOffset = staticPosition.y;
  }
  // The containing block's padding-box height is a definite percentage basis
  // for an abspos even when the CB's own height is content-sized (CSS 2.1
  // §10.5).
  const childFrag = layoutNodeFn(childNodeId, px(usedW), padCbH, forceH, stretchInline, px(padCbW));
  if (childFrag === null) return null;
  if (declaredLeft === null && declaredRight !== null) {
    leftOffset = padEdgeLeft + padCbW - declaredRight - Number(childFrag.box.marginBox.width);
  }
  if (declaredTop === null && declaredBottom !== null && forceH === undefined) {
    topOffset = padEdgeTop + padCbH - declaredBottom - Number(childFrag.box.marginBox.height);
  }
  if (forceH === undefined && declaredTop !== null && declaredBottom !== null) {
    const free = padCbH - declaredTop - declaredBottom - Number(childFrag.box.borderBox.height);
    const topAuto = childStyle?.["marginTop"] === "auto";
    const bottomAuto = childStyle?.["marginBottom"] === "auto";
    if (topAuto && bottomAuto) topOffset += free / 2;
    else if (topAuto && !bottomAuto) topOffset += free;
  }
  let sized = childFrag;
  if (autoWidth && fitInline && declaredLeft !== null && declaredRight !== null && fragmentAt !== undefined) {
    const contentW = Math.max(0, Number(sized.box.contentBox.x));
    let maxEdge = contentW;
    for (const childId of sized.children) {
      const child = fragmentAt(childId);
      if (child === undefined) continue;
      maxEdge = Math.max(maxEdge, Number(child.box.borderBox.x) + Number(child.box.borderBox.width));
    }
    const fitW = Math.max(0, maxEdge - contentW);
    if (fitW + 0.5 < Number(sized.box.borderBox.width)) {
      sized = setFragmentContentWidth(sized, fitW);
    }
  }
  if (!stretchInline && declaredLeft !== null && declaredRight !== null) {
    const free = padCbW - declaredLeft - declaredRight - Number(sized.box.borderBox.width);
    const leftAuto = childStyle?.["marginLeft"] === "auto";
    const rightAuto = childStyle?.["marginRight"] === "auto";
    if (leftAuto && rightAuto) leftOffset += Math.max(0, free) / 2;
    else if (leftAuto && !rightAuto) leftOffset += Math.max(0, free);
  }
  if (declaredLeft === null && declaredRight === null && staticPosition.fromRight === true) leftOffset -= sized.box.marginBox.width;
  if (declaredTop === null && declaredBottom === null && staticPosition.fromBottom === true) topOffset -= sized.box.marginBox.height;
  return offsetFragment(sized, leftOffset, topOffset);
}

function plainBoxAt(x: Px, y: Px, width: Px, height: Px): BoxGeometry {
  const rect = makeRect(x, y, width, height);
  if (x === 0 && y === 0) return { x, y, width, height, contentBox: rect, paddingBox: rect, borderBox: rect, marginBox: rect };
  return { x, y, width, height, borderBox: rect, paddingBox: rect, contentBox: rect, marginBox: rect };
}

/** Abspos `align-self` / `justify-self` other than the stretch defaults, or a table. */
function fitsContentOnAxis(style: ComputedStyle | null, key: "alignSelf" | "justifySelf"): boolean {
  if (style === null) return false;
  const value = style[key];
  const align = typeof value === "string" ? value.trim().toLowerCase() : "auto";
  // Explicit stretch always stretch-fits, including tables (css-position-3 §4.1).
  if (align === "stretch") return false;
  // `auto` / `normal` stretch a non-replaced non-table box. A table wrapper's
  // automatic size stays fit-content under those keywords.
  if (readDisplay(style) === "table") return true;
  return align !== "auto" && align !== "normal";
}

function setFragmentContentWidth(frag: Fragment, width: number): Fragment {
  const box = frag.box;
  const extra = Number(box.borderBox.width) - Number(box.width);
  const marginExtra = Number(box.marginBox.width) - Number(box.borderBox.width);
  const padExtra = Number(box.paddingBox.width) - Number(box.width);
  return {
    ...frag,
    box: {
      ...box,
      width: px(width),
      contentBox: { ...box.contentBox, width: px(width) },
      paddingBox: { ...box.paddingBox, width: px(width + padExtra) },
      borderBox: { ...box.borderBox, width: px(width + extra) },
      marginBox: { ...box.marginBox, width: px(width + extra + marginExtra) },
    },
  };
}

function offsetFragment(frag: Fragment, dx: number, dy: number): Fragment {
  if (dx === 0 && dy === 0) return frag;
  const box = offsetBox(frag.box, dx, dy);
  if (!frag.inlineBoxes) return { ...frag, box };
  const inlineBoxes = frag.inlineBoxes.map(row => {
    const shifted = row.box === frag.box ? box : offsetBox(row.box, dx, dy);
    return row.block === undefined ? { line: row.line, box: shifted } : { ...row, box: shifted };
  });
  return { ...frag, box, inlineBoxes };
}

function offsetBox(box: BoxGeometry, dx: number, dy: number): BoxGeometry {
  if (dx === 0 && dy === 0) return box;
  const borderBox = shiftRect(box.borderBox, dx, dy);
  const paddingBox = box.paddingBox === box.borderBox ? borderBox : shiftRect(box.paddingBox, dx, dy);
  return {
    x: px(box.x + dx), y: px(box.y + dy), width: box.width, height: box.height, borderBox, paddingBox,
    contentBox: box.contentBox === box.paddingBox ? paddingBox : shiftRect(box.contentBox, dx, dy),
    marginBox: box.marginBox === box.borderBox ? borderBox : shiftRect(box.marginBox, dx, dy),
  };
}

/** Translate a rectangle by `(dx, dy)`, preserving its size. */
function shiftRect(rect: Rect, dx: number, dy: number): Rect {
  return makeRect(px(rect.x + dx), px(rect.y + dy), rect.width, rect.height);
}

/**
 * Quirks-mode full-canvas root (task 9.4; Requirement 17.4): return a copy of
 * the root fragment whose box height is grown to at least `viewportHeight`
 * (its width/position and all descendants unchanged). When the root is already
 * at least that tall this is an exact copy, so a tall document is unaffected.
 * Only the box's own height-bearing rects (border/padding/content/margin) grow;
 * children keep their geometry (the canvas grows beneath them).
 */
function stretchRootToViewport(root: Fragment, viewportHeight: Px): Fragment {
  if (root.box.height >= viewportHeight) {
    return root;
  }
  const b = root.box;
  const grow = (rect: Rect): Rect => makeRect(rect.x, rect.y, rect.width, viewportHeight);
  return {
    node: root.node,
    box: {
      x: b.x,
      y: b.y,
      width: b.width,
      height: viewportHeight,
      contentBox: grow(b.contentBox),
      paddingBox: grow(b.paddingBox),
      borderBox: grow(b.borderBox),
      marginBox: grow(b.marginBox),
    },
    children: root.children,
  };
}

/** Construct a {@link Rect}. */
function makeRect(x: Px, y: Px, width: Px, height: Px): Rect {
  return { x, y, width, height };
}

// ---------------------------------------------------------------------------
// Phase 5-7 layout-property readers (task 7.1; Requirement 16.1).
//
// The cascade `generator` does NOT yet emit these properties into the
// ComputedStyle property table (it emits only color / display / width / height
// / margin / background-color / font-size — see the module doc), so they are
// read DEFENSIVELY off ComputedStyle's open `[k: string]: unknown` index
// signature, exactly as task 5.8 reads the `border` descriptor. Each reader
// narrows `unknown` to the expected shape only when present and well-formed,
// and otherwise returns the property's initial/fallback value — so a plain
// real-cascade document (which carries none of these) takes the unchanged
// block/inline path. Wiring these as real generated CSS properties is a PENDING
// generator property-table extension; once it lands, these readers consume the
// typed fields with no change to the layout BRANCHES or the IR boundary.
// ---------------------------------------------------------------------------

/**
 * The `display` keyword as a raw string (initial `"inline"`). Read off the
 * index signature rather than the typed `display` field so the `"table"`
 * keyword — which the `DisplayValue` union does not yet include because the
 * generator does not emit it — can still be matched by the layout dispatch.
 */
/**
 * The set of display values the layout dispatcher recognizes as real layout
 * branches. Legacy/vendor values are normalized INTO these by {@link readDisplay}.
 */
const LAYOUT_DISPLAYS: ReadonlySet<string> = new Set([
  ...TABLE_INTERNAL_DISPLAYS,
  "block",
  "inline",
  "inline-block",
  "flex",
  "grid",
  "table",
  "none",
  "ruby",
  "list-item",
]);

/**
 * Read the computed `display` and NORMALIZE legacy / vendor / inline-variant
 * values into a layout branch the engine actually implements:
 *
 *   - `-webkit-box` / `-webkit-inline-box` / `-ms-flexbox` / `-ms-inline-flexbox`
 *     / `-webkit-inline-flex` → `flex` (every modern browser maps old flexbox
 *     to standard flex).
 *   - `list-item` → `block` (list markers are not yet rendered).
 *
 * Unrecognized / absent values fall back to the initial `inline`.
 */
function readDisplay(style: ComputedStyle): string {
  const value = style["display"];
  if (typeof value !== "string") {
    return "inline";
  }
  switch (value) {
    case "-webkit-box":
      return readLineClamp(style) > 0 ? "block" : "flex";
    case "-webkit-inline-box":
    case "-ms-flexbox":
    case "-ms-inline-flexbox":
    case "-webkit-inline-flex":
      return "flex";
    case "inline-flex":
      return "flex";
    case "inline-grid":
      return "grid";
    case "inline-table":
      return "table";
    case "list-item":
      // Keep the keyword: layout treats it as block (LAYOUT_DISPLAYS) while
      // paint reads the raw value to emit the marker bullet/number.
      return "list-item";
    default:
      return LAYOUT_DISPLAYS.has(value) ? value : "inline";
  }
}

function readLineClamp(style: ComputedStyle): number {
  const value = style["lineClamp"];
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : 0;
}

function isInlineContainer(display: unknown): boolean {
  return display === "inline-block" || display === "inline-flex" || display === "inline-grid" || display === "inline-table" ||
    display === "-webkit-inline-flex" || display === "-ms-inline-flexbox" || display === "-webkit-inline-box";
}

function isInlineLevelChild(node: DomNode, style: ComputedStyle | null): boolean {
  if (node.kind === "text") {
    return true;
  }
  if (node.kind !== "element" || style === null) {
    return false;
  }
  const position = readPosition(style);
  if (position === "absolute" || position === "fixed") {
    return false;
  }
  if (readFloat(style) !== "none") {
    return false;
  }
  const display = style["display"];
  // `ruby` is an inline-level box (CSS Ruby §2.1: the outer role is inline);
  // the internal roles normalize to `inline` in readDisplay anyway.
  return display === "inline" || isInlineContainer(display) || display === "ruby";
}

/** The recognised `float` keywords; anything else (incl. absent) ⇒ `"none"`. */
const FLOAT_VALUES: ReadonlySet<string> = new Set(["left", "right", "none"]);

/**
 * The computed `float` (initial `"none"`). Narrowed from the open index
 * signature; an absent or unrecognised value is the initial `"none"`, so a
 * non-floated element takes the normal-flow path unchanged.
 */
function readFloat(style: ComputedStyle): "left" | "right" | "none" {
  const value = style["float"];
  if (typeof value === "string" && FLOAT_VALUES.has(value)) {
    return value as "left" | "right" | "none";
  }
  return "none";
}

/**
 * Read the `clear` keyword (initial `none`). Recognized values: `none`, `left`,
 * `right`, `both`, `inline-start`, `inline-end`. Anything else ⇒ `none`.
 */
function readClear(style: ComputedStyle): string {
  const value = style["clear"];
  if (
    typeof value === "string" &&
    (value === "none" ||
      value === "left" ||
      value === "right" ||
      value === "both" ||
      value === "inline-start" ||
      value === "inline-end")
  ) {
    return value;
  }
  return "none";
}

/**
 * How a laid-out node participates in a shared block formatting context
 * (RFC 0003): `bfc` is the registry its block box lives in, and `originX` /
 * `originY` give the node's MARGIN-BOX top-left in BFC coordinates — known to
 * the caller before layout, so descendants can query float intrusion at their
 * own position. A block that establishes its own BFC still receives `fc` (the
 * parent needs the coordinates for narrowing) but does not share the registry.
 */
interface FlowCtx {
  readonly viewportTop?: number | undefined;
  readonly bfc: BlockFormattingContext;
  readonly originX: number;
  readonly originY: number;
}

interface InlineFloatFlow {
  readonly hasObstacles: boolean;
  readonly checkedLine: NodeId | undefined;
  readonly measure: (id: NodeId) => Fragment | null;
  readonly place: (fragment: Fragment, top: number, requireCurrentLine: boolean) => boolean;
  readonly fitLineTop: (top: number, inlineSize: number) => number;
}

/**
 * Whether `style` establishes a NEW block formatting context (CSS 2.1 §9.4.1
 * subset, RFC 0003): floats, absolutely-positioned boxes, `overflow` ≠
 * `visible|clip`, and `display:inline-block`. Flex/grid/table/multicol
 * containers establish their own (non-block) formatting contexts and never
 * reach `layoutBlock`, so they are not listed here. A BFC root never shares
 * its parent's float registry or margin-collapse chain.
 */
function establishesBfc(style: ComputedStyle): boolean {
  if (containsPaint(style)) return true;
  if (readFloat(style) !== "none") return true;
  const position = readPosition(style);
  if (position === "absolute" || position === "fixed") return true;
  // CSS 2.1 §9.4.1: overflow non-visible on EITHER axis establishes a BFC.
  for (const key of ["overflow", "overflowX", "overflowY"] as const) {
    const v = style[key];
    if (typeof v === "string" && v !== "visible" && v !== "clip") {
      return true;
    }
  }
  return style["display"] === "inline-block";
}

/** The recognised `position` keywords; anything else (incl. absent) ⇒ `"static"`. */
const POSITION_VALUES: ReadonlySet<string> = new Set([
  "static",
  "relative",
  "absolute",
  "fixed",
  "sticky",
]);

/**
 * The computed `position` (initial `"static"`). Narrowed from the open index
 * signature; an absent or unrecognised value is the initial `"static"`, so a
 * statically positioned element takes the normal-flow path unchanged. (Only
 * `relative` / `absolute` are acted on by the block branch today; `fixed` /
 * `sticky` fall back to static flow.)
 */
function readPosition(style: ComputedStyle): "static" | "relative" | "absolute" | "fixed" {
  const value = style["position"];
  if (value === "relative") return "relative";
  if (value === "absolute") return "absolute";
  if (value === "fixed") return "fixed";
  if (typeof value === "string" && POSITION_VALUES.has(value)) return "static";
  return "static";
}

/**
 * The positioning insets (`top` / `left`) as offsets, in px, from the
 * containing block's content origin. Read defensively: a numeric `top`/`left`
 * is used; `bottom`/`right` are mapped to negative top/left offsets only when
 * the corresponding `top`/`left` is absent (a minimal but real inset
 * resolution); anything else contributes 0. Returns plain numbers so callers
 * can pass them straight to `offsetFragment`.
 */
function readInsets(
  style: ComputedStyle | null,
  cbWidth?: number,
  cbHeight?: number | null,
): { readonly top: number; readonly left: number } {
  if (style === null) {
    return { top: 0, left: 0 };
  }
  const top = readInsetValue(style, "top", cbHeight ?? null);
  const left = readInsetValue(style, "left", cbWidth ?? null);
  const bottom = readInsetValue(style, "bottom", cbHeight ?? null);
  const right = readInsetValue(style, "right", cbWidth ?? null);
  return {
    top: top !== null ? top : bottom !== null ? -bottom : 0,
    left: left !== null ? left : right !== null ? -right : 0,
  };
}

/**
 * One inset edge (`top`/`right`/`bottom`/`left`) resolved to px: numbers and
 * `px` strings pass through; `<percent>` resolves against `percentBase` (the
 * containing block's size in that axis — `null`/indefinite ⇒ the percentage
 * is unresolvable and treated as absent per spec for indefinite CB heights).
 */
function readInsetValue(
  style: ComputedStyle | null,
  key: "top" | "right" | "bottom" | "left",
  percentBase: number | null,
): number | null {
  if (style === null) return null;
  const raw = style[key];
  const n = readLengthOr(raw);
  if (n !== null) return n;
  const pct = percentOf(raw);
  if (pct !== null && percentBase !== null) return (pct / 100) * percentBase;
  return evalSizingCalc(raw, percentBase ?? undefined);
}

/** The computed `z-index` integer; `auto`/absent/non-integer ⇒ 0 (the
 * stacking level of an `auto` positioned box in sibling paint order). */
function readZIndex(style: ComputedStyle | null): number {
  if (style === null) return 0;
  const v = style["zIndex"];
  return typeof v === "number" && Number.isInteger(v) ? v : 0;
}

/** Whether the style carries a non-`none` transform — the `transform` matrix
 * (a live 6-tuple; `%`-translate is rejected by the value grammar) OR any of
 * the individual transform properties `translate`/`rotate`/`scale`
 * (Transforms L2). Transforms §4: any transformed element is a containing
 * block for `absolute` AND `fixed` descendants. */
export function establishesTransformContainingBlock(style: ComputedStyle | null): boolean {
  if (style === null) return false;
  const hints = style["willChange"];
  if (typeof hints === "string" && hints !== "auto" &&
      hints.split(",").some((hint) => /^(transform|translate|rotate|scale)$/i.test(hint.trim()))) return true;
  const v = style["transform"];
  if (Array.isArray(v) && (v.length === 6 || v.length === 10)) return true;
  for (const key of ["translate", "rotate", "scale"] as const) {
    const s = style[key];
    if (typeof s === "string" && s.trim() !== "" && s.trim() !== "none") return true;
  }
  return false;
}

/** Narrow an `unknown` ComputedStyle field to a finite number, else `null`. */
function readLengthOr(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (value && typeof value === "object" && "value" in (value)) {
    const v = value as { value?: unknown; unit?: unknown; kind?: unknown };
    if (typeof v.value === "number" && Number.isFinite(v.value)) {
      if (v.unit === "%" || v.unit === "percent") return null;
      return v.value;
    }
  }
  if (typeof value === "string") {
    const m = /^(-?\d+(?:\.\d+)?)(px)?$/.exec(value.trim());
    if (m) return Number(m[1]);
  }
  return null;
}

/**
 * The flex container's `flex-direction` (initial `"row"`). Narrowed from the
 * open index signature; only `"column"` switches the main axis, everything else
 * (incl. absent / `"row"` / unknown) is the initial `"row"`.
 */
function readFlexDirection(style: ComputedStyle): "row" | "row-reverse" | "column" | "column-reverse" {
  const v = style["flexDirection"];
  return v === "column" || v === "column-reverse" || v === "row-reverse" ? v : "row";
}

/**
 * A flex item's `flex-basis` in px (`auto`/`content`/absent ⇒ `null`). A
 * percentage basis resolves against the container's definite main size.
 */
function readFlexBasis(style: ComputedStyle, containerMain?: number): number | null {
  return resolveSizingLength(style["flexBasis"], containerMain);
}

/** `flex-shrink` factor (initial 1; clamped ≥ 0). */
function readFlexShrink(style: ComputedStyle): number {
  const v = style["flexShrink"];
  return typeof v === "number" && Number.isFinite(v) ? Math.max(0, v) : 1;
}

/** `align-self` (initial `auto` — defer to the container's align-items). */
function readAlignSelf(style: ComputedStyle): string {
  const v = style["alignSelf"];
  return typeof v === "string" ? v : "auto";
}

function readAlignContent(style: ComputedStyle): string {
  const value = style["alignContent"];
  return typeof value === "string" && value !== "normal" ? value : "stretch";
}

/**
 * The element's declared content `height` in px, or `null` when `auto`/absent
 * or a percentage against an indefinite containing height (which behaves as
 * `auto` — CSS 2.1 §10.5). Mirrors {@link declaredWidthOf}.
 */
function declaredHeightOf(style: ComputedStyle, containingHeight?: number): number | null {
  return resolveSizingLength(style["height"], containingHeight);
}

/**
 * The element's DEFINITE content height in px when `height` resolves to a
 * usable size (a length, or a percentage against a definite containing
 * height), else `undefined` (auto ⇒ content-driven).
 */
/** A definite `max-height`, as a content-box length. `none` and an unresolvable percentage are absent. */
function definiteMaxHeight(
  style: ComputedStyle,
  padding: Edges<Px>,
  border: Edges<Px>,
  containingHeight?: number,
): number | undefined {
  const raw = style["maxHeight"];
  const parsed = typeof raw === "string" ? /^(-?\d+(?:\.\d+)?)px$/i.exec(raw.trim()) : null;
  const value = parsed === null ? resolveSizingLength(raw, containingHeight) : Number(parsed[1]);
  if (value === null) return undefined;
  const inset = padding.top + padding.bottom + border.top + border.bottom;
  const content = readBoxSizing(style) === "border-box" ? value - inset : value;
  return Math.max(0, content);
}

function definiteHeightOf(
  style: ComputedStyle,
  padding: Edges<Px>,
  border: Edges<Px>,
  containingHeight?: number,
): number | undefined {
  if (!isDefiniteBlockSize(style["height"], containingHeight)) return undefined;
  const resolved = resolveHeight(style, px(0), padding, border, containingHeight);
  return Number(resolved);
}

/**
 * Read the flex container's `justify-content` (main-axis packing). Falls back to
 * `flex-start` (the initial value) for any unrecognized keyword.
 */
function readJustifyContent(style: ComputedStyle): string {
  const value = style["justifyContent"];
  return typeof value === "string" ? value : "normal";
}

/**
 * Read the flex container's `align-items` (cross-axis alignment). Falls back to
 * `stretch` (the initial value) for any unrecognized keyword.
 */
function readAlignItems(style: ComputedStyle): string {
  const value = style["alignItems"];
  return typeof value === "string" ? value : "stretch";
}

/**
 * Read the flex `gap` for the main axis (the column gap for a row, the row gap
 * for a column). Honors the `gap` shorthand, the `column-gap`/`row-gap`
 * longhands, and the legacy `grid-gap`/`grid-column-gap` aliases.
 */


/**
 * Read a flex item's `order` (initial 0). Items are sorted by ascending order;
 * equal orders keep document order (stable).
 */
function readOrder(style: ComputedStyle): number {
  const value = style["order"];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/**
 * Read a flex item's `flex-grow` factor (initial 0). A negative value is
 * clamped to 0. Non-numeric / absent ⇒ 0.
 */
function readFlexGrow(style: ComputedStyle): number {
  const value = style["flexGrow"];
  return typeof value === "number" && Number.isFinite(value) ? Math.max(0, value) : 0;
}

/**
 * Whether the flex container WRAPS its items onto multiple lines. `wrap` and
 * `wrap-reverse` both return true (the reverse axis is treated as plain wrap for
 * now); `nowrap` (the initial value) and anything else return false.
 */
function readFlexWrap(style: ComputedStyle): "nowrap" | "wrap" | "wrap-reverse" {
  const value = style["flexWrap"];
  return value === "wrap" || value === "wrap-reverse" ? value : "nowrap";
}

/**
 * Compute the main-axis (x) offset for each packed item given the total free
 * space and the `justify-content` keyword. Returns one leading offset per item
 * index (the item is additionally shifted by the cumulative inter-item spacing).
 *
 * `usedMain` is the sum of the items' outer main sizes; `contentMain` is the
 * container's content-box main size. `count` is the number of items.
 */
function justifyOffsets(
  justify: string,
  freeSpace: number,
  count: number,
): { readonly leading: number; readonly between: number } {
  if (count <= 0 || freeSpace <= 0) {
    return { leading: 0, between: 0 };
  }
  switch (justify) {
    case "flex-end":
    case "end":
      return { leading: freeSpace, between: 0 };
    case "center":
      return { leading: freeSpace / 2, between: 0 };
    case "space-between":
      return { leading: 0, between: count > 1 ? freeSpace / (count - 1) : 0 };
    case "space-around":
      return {
        leading: count > 0 ? freeSpace / count / 2 : 0,
        between: count > 1 ? freeSpace / count : 0,
      };
    case "space-evenly":
      return { leading: freeSpace / (count + 1), between: freeSpace / (count + 1) };
    case "flex-start":
    case "start":
    default:
      return { leading: 0, between: 0 };
  }
}

/**
 * Compute the cross-axis (y) offset for an item given its outer cross size, the
 * line's cross size, and the `align-items` keyword. `stretch` keeps the item at
 * cross-start (its size was already resolved against the container cross size by
 * the layout call), matching the existing behavior.
 */
function alignOffset(align: string, itemCross: number, lineCross: number): number {
  const slack = Math.max(0, lineCross - itemCross);
  switch (align) {
    case "flex-end":
    case "end":
      return slack;
    case "center":
      return slack / 2;
    case "flex-start":
    case "start":
    case "stretch":
    case "baseline":
    default:
      return 0;
  }
}

function readGapLength(value: unknown, containingWidth: number): number {
  if (value === "normal") return 0;
  if (isSpecifiedCalc(value)) return Math.max(0, evalSizingCalc(value, containingWidth) ?? 0);
  if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, value);
  if (typeof value === "string") {
    const pct = /^(-?\d+(?:\.\d+)?)%$/.exec(value.trim());
    if (pct !== null) return Math.max(0, (Number(pct[1]) / 100) * containingWidth);
    const pxm = /^(-?\d+(?:\.\d+)?)px$/i.exec(value.trim());
    if (pxm !== null) return Math.max(0, Number(pxm[1]));
    const n = Number(value);
    if (Number.isFinite(n)) return Math.max(0, n);
  }
  if (typeof value === "object" && value !== null) {
    const v = value as { unit?: unknown; value?: unknown };
    if (typeof v.value === "number" && Number.isFinite(v.value)) {
      if (v.unit === "%") return Math.max(0, (v.value / 100) * containingWidth);
      return Math.max(0, v.value);
    }
  }
  return 0;
}

function columnGap(style: ComputedStyle, width: number): number {
  const value = style["columnGap"];
  if (value === "normal" || value === 0) return 0;
  return value === undefined ? readGridGaps(style, width).column : readGapLength(value, width);
}

const noGridGaps = Object.freeze({ row: 0, column: 0 });

function readGridGaps(style: ComputedStyle, containingWidth: number, containingHeight = containingWidth): { row: number; column: number } {
  if (style["rowGap"] === "normal" && style["columnGap"] === "normal") return noGridGaps;
  const shorthand = style["gap"] ?? style["gridGap"];
  let row = 0;
  let column = 0;
  if (typeof shorthand === "string") {
    const parts = shorthand.trim().split(/\s+/).filter((p) => p.length > 0);
    if (parts.length === 1) {
      row = readGapLength(parts[0], containingHeight);
      column = readGapLength(parts[0], containingWidth);
    } else if (parts.length >= 2) {
      row = readGapLength(parts[0], containingHeight);
      column = readGapLength(parts[1], containingWidth);
    }
  } else if (typeof shorthand === "number") {
    row = Math.max(0, shorthand);
    column = row;
  }
  if (style["rowGap"] !== undefined) row = readGapLength(style["rowGap"], containingHeight);
  if (style["columnGap"] !== undefined) column = readGapLength(style["columnGap"], containingWidth);
  return { row, column };
}

type GridTrack =
  | { readonly kind: "px"; readonly size: number }
  | { readonly kind: "percent"; readonly pct: number }
  | { readonly kind: "fr"; readonly fr: number }
  | { readonly kind: "auto" }
  | { readonly kind: "min-content" }
  | { readonly kind: "max-content" }
  | { readonly kind: "minmax"; readonly min: GridTrack; readonly max: GridTrack }
  | { readonly kind: "fit-content"; readonly limit: GridTrack }
  | { readonly kind: "auto-repeat"; readonly mode: "fill" | "fit"; readonly tracks: readonly GridTrack[] };

function trackMinDefinite(track: GridTrack, width: number): number | null {
  if (track.kind === "px") return track.size;
  if (track.kind === "percent") return (track.pct / 100) * width;
  if (track.kind === "minmax") return trackMinDefinite(track.min, width);
  return null;
}

/**
 * Expand `repeat(auto-fill|auto-fit, …)` against a definite width. The count is
 * the largest number of copies whose minimum size fits; a track with no
 * definite minimum is repeated once. `fit` is reported so empty copies can
 * collapse after placement.
 */
function expandAutoRepeats(
  list: readonly GridTrack[],
  width: number,
  gap: number,
): { tracks: GridTrack[]; fit: boolean } {
  const idx = list.findIndex((track) => track.kind === "auto-repeat");
  if (idx < 0) return { tracks: [...list], fit: false };
  const rep = list[idx]!;
  if (rep.kind !== "auto-repeat") return { tracks: [...list], fit: false };
  const flatten = (tracks: readonly GridTrack[]): GridTrack[] =>
    tracks.flatMap((track) => (track.kind === "auto-repeat" ? [...track.tracks] : [track]));
  const fixed = flatten([...list.slice(0, idx), ...list.slice(idx + 1)]);
  const pattern = flatten(rep.tracks);
  const patternDefinite = pattern.length > 0 && pattern.every((track) => trackMinDefinite(track, width) !== null);
  const patternMin = pattern.reduce((sum, track) => sum + (trackMinDefinite(track, width) ?? 0), 0);
  const fixedSize = fixed.reduce((sum, track) => sum + (trackMinDefinite(track, width) ?? 0), 0);
  const inner = patternMin + gap * Math.max(0, pattern.length - 1);
  let count = 1;
  if (patternDefinite && inner > 0) {
    const available = Math.max(0, width - fixedSize - gap * Math.max(0, fixed.length - 1));
    count = Math.max(1, Math.floor((available + gap) / (inner + gap)));
  }
  const repeated: GridTrack[] = [];
  for (let n = 0; n < count; n += 1) repeated.push(...pattern);
  return {
    tracks: [...flatten(list.slice(0, idx)), ...repeated, ...flatten(list.slice(idx + 1))],
    fit: rep.mode === "fit",
  };
}

function parseOneTrackToken(token: string): GridTrack {
  const t = token.trim();
  if (t === "auto") {
    return { kind: "auto" };
  }
  if (t === "min-content") {
    return { kind: "min-content" };
  }
  if (t === "max-content") {
    return { kind: "max-content" };
  }
  const pxMatch = /^(-?\d+(?:\.\d+)?)px$/i.exec(t);
  if (pxMatch !== null) {
    return { kind: "px", size: Math.max(0, Number(pxMatch[1])) };
  }
  const pctMatch = /^(-?\d+(?:\.\d+)?)%$/.exec(t);
  if (pctMatch !== null) {
    return { kind: "percent", pct: Math.max(0, Number(pctMatch[1])) };
  }
  const frMatch = /^(-?\d+(?:\.\d+)?)fr$/i.exec(t);
  if (frMatch !== null) {
    return { kind: "fr", fr: Math.max(0, Number(frMatch[1])) };
  }
  const num = Number(t);
  if (Number.isFinite(num) && num >= 0) {
    return { kind: "px", size: num };
  }
  return { kind: "fr", fr: 1 };
}

/** Split a track list on top-level spaces (respecting `minmax()`/`repeat()` parens and `[line]` brackets). */
function splitTrackTokens(s: string): string[] {
  const tokens: string[] = [];
  let paren = 0;
  let bracket = 0;
  let cur = "";
  for (const ch of s) {
    if (ch === "(") paren += 1;
    else if (ch === ")") paren -= 1;
    else if (ch === "[") bracket += 1;
    else if (ch === "]") bracket -= 1;
    if (/\s/.test(ch) && paren === 0 && bracket === 0) {
      if (cur.length > 0) tokens.push(cur);
      cur = "";
    } else {
      cur += ch;
    }
  }
  if (cur.length > 0) tokens.push(cur);
  return tokens;
}

function parseTrackList(source: string, lines: Map<string, number[]> | null): GridTrack[] {
  const tracks: GridTrack[] = [];
  const noteLines = (token: string): void => {
    if (lines === null) return;
    const inner = token.slice(1, -1).trim();
    if (inner.length === 0) return;
    const line = tracks.length + 1;
    for (const name of inner.split(/\s+/)) {
      if (name.length === 0) continue;
      const at = lines.get(name) ?? [];
      at.push(line);
      lines.set(name, at);
    }
  };
  for (const token of splitTrackTokens(source)) {
    if (/^\[.*\]$/.test(token)) {
      noteLines(token);
      continue;
    }
    const rep = /^repeat\(\s*(\d+)\s*,(.*)\)$/is.exec(token);
    if (rep !== null) {
      const count = Math.max(0, Math.floor(Number(rep[1])));
      for (let n = 0; n < count; n += 1) {
        // Names inside the repeated list are a fresh set of lines each time.
        // Their numbers are relative to this repetition, then shifted onto
        // the tracks already emitted.
        const innerLines = new Map<string, number[]>();
        const repeated = parseTrackList(rep[2]!.trim(), innerLines);
        const base = tracks.length;
        if (lines !== null) {
          for (const [name, at] of innerLines) {
            const dest = lines.get(name) ?? [];
            for (const line of at) dest.push(line + base);
            lines.set(name, dest);
          }
        }
        tracks.push(...repeated);
      }
      continue;
    }
    const repAuto = /^repeat\(\s*(auto-fill|auto-fit)\s*,(.*)\)$/is.exec(token);
    if (repAuto !== null) {
      tracks.push({
        kind: "auto-repeat",
        mode: repAuto[1] === "auto-fit" ? "fit" : "fill",
        tracks: parseGridTracks(repAuto[2]!.trim()),
      });
      continue;
    }
    const fit = /^fit-content\(\s*(.*?)\s*\)$/i.exec(token);
    if (fit !== null) {
      tracks.push({ kind: "fit-content", limit: parseOneTrackToken(fit[1]!) });
      continue;
    }
    const mm = /^minmax\(\s*(.*?)\s*,\s*(.*?)\s*\)$/is.exec(token);
    if (mm !== null) {
      const minT = parseGridTracks(mm[1]!)[0] ?? { kind: "auto" as const };
      const maxT = parseGridTracks(mm[2]!)[0] ?? { kind: "auto" as const };
      tracks.push({ kind: "minmax", min: minT, max: maxT });
      continue;
    }
    tracks.push(parseOneTrackToken(token));
  }
  return tracks;
}

function parseGridTracks(value: unknown): GridTrack[] {
  if (typeof value === "number" && Number.isInteger(value) && value > 0) {
    return Array.from({ length: value }, () => ({ kind: "fr" as const, fr: 1 }));
  }
  if (Array.isArray(value) && value.length > 0) {
    return value.map((entry) => {
      if (typeof entry === "number" && Number.isFinite(entry)) {
        return { kind: "px" as const, size: Math.max(0, entry) };
      }
      if (typeof entry === "string") {
        const tracks = parseGridTracks(entry);
        return tracks.length === 1 ? tracks[0]! : { kind: "fr" as const, fr: 1 };
      }
      return { kind: "fr" as const, fr: 1 };
    });
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const s = value.trim();
    // A bare positive integer (e.g. `grid-template-columns: 2`) means "that many
    // equal 1fr columns" — the same meaning as the numeric form, which reaches
    // this branch as a STRING because the cascade stores grid-template-columns
    // as a string property.
    const bareCount = /^\d+$/.exec(s);
    if (bareCount !== null) {
      const n = Number(bareCount[0]);
      if (n === 0) return [{ kind: "px" as const, size: 0 }];
      if (Number.isInteger(n) && n > 0) {
        return Array.from({ length: n }, () => ({ kind: "fr" as const, fr: 1 }));
      }
    }
    const tracks = parseTrackList(s, null);
    return tracks.length > 0 ? tracks : [{ kind: "fr", fr: 1 }];
  }
  return [{ kind: "fr", fr: 1 }];
}

/**
 * Resolve one NON-flexible track (px/%/minmax-fixed) to a length in `budget`;
 * `fr` and content-driven `auto`/`minmax(auto,*)` return `null` — the caller
 * splits the remaining space among `fr`s or measures content.
 */
function resolveOneTrack(t: GridTrack, budget: number): number | null {
  switch (t.kind) {
    case "px":
      return Math.max(0, t.size);
    case "percent":
      return Math.max(0, (t.pct / 100) * budget);
    case "minmax": {
      const min = resolveOneTrack(t.min, budget);
      const max = resolveOneTrack(t.max, budget);
      if (min === null || max === null) return null; // flexible bound
      return Math.max(min, max); // minmax(a, b) ≥ a; clamped by the caller's max
    }
    default:
      return null;
  }
}

type GridSizingFunction = "fixed" | "auto" | "min-content" | "max-content";

type GridColumn = {
  minimum: GridSizingFunction;
  maximum: GridSizingFunction;
  fitLimit: number;
  flex: number;
  stretch: boolean;
  base: number;
  growth: number;
};

type GridColumnContribution = {
  start: number;
  count: number;
  minimum: number;
  min: number;
  max: number;
};

function gridSizingFunction(track: GridTrack): GridSizingFunction {
  if (track.kind === "auto" || track.kind === "min-content" || track.kind === "max-content") return track.kind;
  return "fixed";
}

function prepareGridColumn(track: GridTrack, width: number | undefined): GridColumn {
  const nonCyclic = (value: GridTrack): GridTrack => width === undefined &&
    (value.kind === "percent" || value.kind === "fit-content" && value.limit.kind === "percent") ? { kind: "auto" } : value;
  track = nonCyclic(track);
  const minimum = track.kind === "minmax" ? nonCyclic(track.min) : track.kind === "fr" || track.kind === "fit-content"
    ? { kind: "auto" as const } : track;
  const maximum = track.kind === "minmax" ? nonCyclic(track.max) : track.kind === "fit-content" ? { kind: "auto" as const } : track;
  const base = resolveOneTrack(minimum, width ?? 0) ?? 0;
  const limit = resolveOneTrack(maximum, width ?? 0);
  return {
    minimum: gridSizingFunction(minimum),
    maximum: gridSizingFunction(maximum),
    fitLimit: track.kind === "fit-content" ? resolveOneTrack(track.limit, width ?? 0) ?? Infinity : Infinity,
    flex: maximum.kind === "fr" ? maximum.fr : 0,
    stretch: track.kind !== "fit-content" && maximum.kind === "auto",
    base,
    growth: limit === null ? Infinity : Math.max(base, limit),
  };
}

function distributeGridSpace(
  sizes: number[], limits: readonly number[], tracks: readonly number[], space: number,
): number {
  if (space <= 0 || tracks.length === 0) return space;
  const room = (index: number): number => Math.max(0, limits[index]! - sizes[index]!);
  const ordered = [...tracks].sort((a, b) => room(a) - room(b));
  for (const [i, index] of ordered.entries()) {
    const increase = Math.min(room(index), space / (ordered.length - i));
    sizes[index]! += increase;
    space -= increase;
  }
  return space;
}

function sizeGridColumns(
  columns: GridColumn[], budget: number, items: readonly GridColumnContribution[], stretch: boolean,
  intrinsic?: "min-content" | "max-content",
): number[] {
  const groups = new Map<number, GridColumnContribution[]>();
  for (const item of items) {
    if (item.count === 1) {
      const column = columns[item.start]!;
      const minimum = column.minimum === "auto" ? (intrinsic === undefined ? item.minimum : Math.max(item.minimum, item.min)) :
        column.minimum === "min-content" ? item.min : column.minimum === "max-content" ? item.max : 0;
      column.base = Math.max(column.base, minimum);
      if (column.maximum !== "fixed") {
        const maximum = column.maximum === "min-content" ? item.min : item.max;
        const growth = Number.isFinite(column.growth) ? column.growth : 0;
        column.growth = Math.min(column.fitLimit, Math.max(growth, maximum));
      }
      column.growth = Math.max(column.growth, column.base);
      continue;
    }
    const flexible = columns.slice(item.start, item.start + item.count).some(column => column.flex > 0);
    const group = flexible ? Infinity : item.count;
    const entries = groups.get(group) ?? [];
    entries.push(item);
    groups.set(group, entries);
  }
  const distribute = (
    entries: readonly GridColumnContribution[], field: "base" | "growth", kind: "minimum" | "min" | "max",
    affected: (column: GridColumn) => boolean, flexible: boolean, infinitelyGrowable: ReadonlySet<number>,
  ): void => {
    const sizes = columns.map(column => Number.isFinite(column[field]) ? column[field] : column.base);
    const fitLimits = columns.map(column => column.fitLimit);
    const limits = columns.map((column, index) => {
      if (field === "base") return Math.min(column.growth, column.fitLimit);
      return infinitelyGrowable.has(index) ? column.fitLimit : Math.min(column.growth, column.fitLimit);
    });
    const planned = columns.map(() => 0);
    const touched = new Set<number>();
    for (const item of entries) {
      const spanned = Array.from({ length: item.count }, (_, i) => item.start + i);
      const eligible = spanned.filter(index => affected(columns[index]!) && (!flexible || columns[index]!.flex > 0));
      if (eligible.length === 0) continue;
      const space = Math.max(0, item[kind] - spanned.reduce((sum, index) => sum + sizes[index]!, 0));
      if (space === 0) {
        for (const index of eligible) touched.add(index);
        continue;
      }
      const next = eligible.map(index => sizes[index]!);
      const localIndices = eligible.map((_, index) => index);
      const remaining = distributeGridSpace(next, eligible.map(index => limits[index]!), localIndices, space);
      if (remaining > 0) {
        if (field === "base") {
          const intrinsic = localIndices.filter(index => columns[eligible[index]!]!.maximum !== "fixed");
          const beyond = intrinsic.length > 0 ? intrinsic : localIndices;
          for (const index of beyond) next[index]! += remaining / beyond.length;
        } else {
          distributeGridSpace(next, eligible.map(index => fitLimits[index]!), localIndices, remaining);
        }
      }
      for (const [offset, index] of eligible.entries()) {
        planned[index] = Math.max(planned[index]!, next[offset]! - sizes[index]!);
        touched.add(index);
      }
    }
    for (const index of touched) columns[index]![field] = sizes[index]! + planned[index]!;
  };
  const none = new Set<number>();
  for (const span of [...groups.keys()].sort((a, b) => a - b)) {
    const group = groups.get(span)!;
    const flexible = span === Infinity;
    distribute(group, "base", "minimum", column => column.minimum !== "fixed", flexible, none);
    distribute(group, "base", "min", column => column.minimum === "min-content" || column.minimum === "max-content", flexible, none);
    distribute(group, "base", "max", column => column.minimum === "max-content", flexible, none);
    const growable = new Set<number>();
    for (const [index, column] of columns.entries()) {
      column.growth = Math.max(column.base, column.growth);
      if (!Number.isFinite(column.growth)) growable.add(index);
    }
    if (!flexible) {
      distribute(group, "growth", "min", column => column.maximum !== "fixed", false, none);
      distribute(group, "growth", "max", column => column.maximum === "max-content" || column.maximum === "auto", false, growable);
    }
  }

  const sizes = columns.map(column => column.base);
  if (intrinsic === "min-content") return sizes;
  const limits = columns.map(column => Number.isFinite(column.growth) ? column.growth : column.base);
  const indices = columns.map((_, index) => index);
  if (intrinsic === "max-content") {
    let unit = columns.reduce((size, column) => column.flex === 0 ? size : Math.max(size, column.base / Math.max(1, column.flex)), 0);
    for (const item of items) {
      const spanned = columns.slice(item.start, item.start + item.count);
      const flex = spanned.reduce((sum, column) => sum + column.flex, 0);
      if (flex === 0) continue;
      const fixed = spanned.reduce((sum, column, offset) => sum + (column.flex > 0 ? 0 : limits[item.start + offset]!), 0);
      unit = Math.max(unit, (item.max - fixed) / Math.max(1, flex));
    }
    return columns.map((column, index) => column.flex > 0 ? Math.max(column.base, unit * column.flex) : limits[index]!);
  }
  const room = Math.max(0, budget - sizes.reduce((sum, size) => sum + size, 0));
  distributeGridSpace(sizes, limits, indices, room);
  let flexTracks = indices.filter(index => columns[index]!.flex > 0);
  let free = budget - indices.reduce((sum, index) => sum + (columns[index]!.flex > 0 ? 0 : sizes[index]!), 0);
  while (flexTracks.length > 0) {
    const factor = flexTracks.reduce((sum, index) => sum + columns[index]!.flex, 0);
    const unit = Math.max(0, free) / Math.max(1, factor);
    const frozen = flexTracks.filter(index => unit * columns[index]!.flex < sizes[index]!);
    if (frozen.length === 0) {
      for (const index of flexTracks) sizes[index] = unit * columns[index]!.flex;
      break;
    }
    for (const index of frozen) free -= sizes[index]!;
    flexTracks = flexTracks.filter(index => !frozen.includes(index));
  }
  if (stretch) {
    const auto = indices.filter(index => columns[index]!.stretch);
    const extra = Math.max(0, budget - sizes.reduce((sum, size) => sum + size, 0));
    if (extra > 0 && auto.length > 0) for (const index of auto) sizes[index]! += extra / auto.length;
  }
  return sizes;
}

interface GridAreaRect {
  readonly col: number;
  readonly row: number;
  readonly colSpan: number;
  readonly rowSpan: number;
}

/** `"a a" "b c"` → rectangular named areas. A non-rectangular name is dropped. */
function parseTemplateAreas(value: unknown): { cols: number; rows: number; names: Map<string, GridAreaRect> } | null {
  if (typeof value !== "string" || value.trim().length === 0 || value.trim() === "none") return null;
  const quoted = [...value.matchAll(/"([^"]*)"|'([^']*)'/g)].map((match) => (match[1] ?? match[2] ?? "").trim());
  const rows = (quoted.length > 0 ? quoted : value.split("/").map((part) => part.trim())).filter((row) => row.length > 0);
  const cells = rows.map((row) => row.split(/\s+/).filter((cell) => cell.length > 0));
  const cols = cells[0]?.length ?? 0;
  if (cols === 0 || cells.some((row) => row.length !== cols)) return null;
  const hits = new Map<string, { r: number; c: number }[]>();
  for (let r = 0; r < cells.length; r += 1) {
    for (let c = 0; c < cols; c += 1) {
      const name = cells[r]![c]!;
      if (name === ".") continue;
      const list = hits.get(name) ?? [];
      list.push({ r, c });
      hits.set(name, list);
    }
  }
  const names = new Map<string, GridAreaRect>();
  for (const [name, list] of hits) {
    const minR = Math.min(...list.map((cell) => cell.r));
    const maxR = Math.max(...list.map((cell) => cell.r));
    const minC = Math.min(...list.map((cell) => cell.c));
    const maxC = Math.max(...list.map((cell) => cell.c));
    if ((maxR - minR + 1) * (maxC - minC + 1) !== list.length) continue;
    names.set(name, { col: minC, row: minR, colSpan: maxC - minC + 1, rowSpan: maxR - minR + 1 });
  }
  return { cols, rows: cells.length, names };
}

function parseGridTemplate(value: unknown): { tracks: GridTrack[]; lines: Map<string, number[]> } {
  const lines = new Map<string, number[]>();
  if (value === undefined || value === 0 || value === "0" || value === "none") return { tracks: [], lines };
  if (typeof value === "string") {
    const s = value.trim();
    if (s.length > 0 && !/^\d+$/.test(s)) {
      const tracks = parseTrackList(s, lines);
      return { tracks: tracks.length > 0 ? tracks : [{ kind: "fr", fr: 1 }], lines };
    }
  }
  return { tracks: parseGridTracks(value), lines };
}

/**
 * Resolve one grid line to a 1-based line number.
 * `lineCount` is the explicit grid's line count (tracks + 1). A positive
 * number is that line. A negative number counts back from the end (`-1` is
 * the last explicit line). `0` is invalid. `name` is the first line with
 * that name; `name 2` is the second occurrence.
 */
function resolveGridLine(
  token: string,
  lines: ReadonlyMap<string, number[]>,
  lineCount: number,
): number | null {
  const named = /^([A-Za-z_][\w-]*)\s+(-?\d+)$/.exec(token);
  if (named !== null) {
    const list = lines.get(named[1]!) ?? [];
    const nth = Number(named[2]);
    if (nth === 0 || list.length === 0) return null;
    const line = nth > 0 ? list[nth - 1] : list[list.length + nth];
    return line ?? null;
  }
  if (/^-?\d+$/.test(token)) {
    const n = Number(token);
    if (n === 0) return null;
    if (n > 0) return n;
    if (lineCount <= 0) return null;
    const resolved = lineCount + n + 1;
    return resolved > 0 ? resolved : null;
  }
  return lines.get(token)?.[0] ?? null;
}

function positionedGridEdges(
  from: unknown, to: unknown, names: ReadonlyMap<string, number[]>, explicitLines: number,
  starts: readonly number[], sizes: readonly number[], paddingStart: number, paddingEnd: number,
): [number, number] {
  let start = typeof from === "string" ? resolveGridLine(from, names, explicitLines) : null;
  let end = typeof to === "string" ? resolveGridLine(to, names, explicitLines) : null;
  const spanFrom = typeof from === "string" ? /^span\s+(\d+)$/i.exec(from) : null;
  const spanTo = typeof to === "string" ? /^span\s+(\d+)$/i.exec(to) : null;
  if (spanFrom !== null && end !== null) start = end - Number(spanFrom[1]);
  if (spanTo !== null && start !== null) end = start + Number(spanTo[1]);
  if (start !== null && end !== null) {
    if (start === end) end = null;
    else if (start > end) [start, end] = [end, start];
  }
  const last = starts.length - 1;
  const initial = start === starts.length + 1 && last >= 0 ? starts[last]! + sizes[last]! :
    (start === null ? undefined : starts[start - 1]) ?? paddingStart;
  const final = end === 1 ? starts[0] ?? paddingEnd :
    end === null || end <= 0 || end > starts.length + 1 ? paddingEnd : starts[end - 2]! + sizes[end - 2]!;
  return [initial, final];
}

function parseGridPlacement(
  value: unknown,
  lines: ReadonlyMap<string, number[]> = new Map(),
  lineCount = 0,
): { start: number | null; span: number } {
  if (typeof value !== "string") {
    return { start: null, span: 1 };
  }
  const raw = value.trim();
  const line = (token: string): number | null => resolveGridLine(token, lines, lineCount);
  const spanOnly = /^span\s+(\d+)$/i.exec(raw);
  if (spanOnly !== null) {
    return { start: null, span: Math.max(1, Number(spanOnly[1])) };
  }
  const startSpan = /^(.+?)\s*\/\s*span\s+(\d+)$/i.exec(raw);
  if (startSpan !== null) {
    const start = line(startSpan[1]!.trim());
    if (start !== null) return { start, span: Math.max(1, Number(startSpan[2])) };
  }
  const pair = /^(.+?)\s*\/\s*(.+)$/.exec(raw);
  if (pair !== null && !/span/i.test(pair[2]!)) {
    const a = line(pair[1]!.trim());
    const b = line(pair[2]!.trim());
    if (a !== null && b !== null && a !== b) {
      const start = Math.min(a, b);
      return { start, span: Math.max(1, Math.abs(b - a)) };
    }
    if (a !== null && b === null) return { start: a, span: 1 };
    if (a === null && b !== null) return { start: Math.max(1, b - 1), span: 1 };
  }
  const single = line(raw);
  if (single !== null) return { start: single, span: 1 };
  return { start: null, span: 1 };
}


/** Whether the element establishes a multi-column container (Multi-column). */
function establishesMulticol(style: ComputedStyle): boolean {
  const count = style["columnCount"];
  const width = style["columnWidth"];
  return (
    (typeof count === "number" && Number.isInteger(count) && count > 1) ||
    (typeof width === "number" && Number.isFinite(width) && width > 0)
  );
}

function readColumnGap(style: ComputedStyle, contentWidth: number): number {
  const gap = style["columnGap"];
  return gap === "normal" ? Number(style.fontSize) : readGapLength(gap, contentWidth);
}

/**
 * Resolve the realised column count: an explicit `column-count` wins; otherwise
 * `column-width` fits as many whole columns as the content width allows
 * (accounting for the gaps), at least one. Clamped to ≥ 1.
 */
function resolveColumnCount(style: ComputedStyle, contentWidth: number, gap: number): number {
  const count = style["columnCount"];
  if (typeof count === "number" && Number.isInteger(count) && count > 0) {
    return Math.max(1, count);
  }
  const width = style["columnWidth"];
  if (typeof width === "number" && Number.isFinite(width) && width > 0) {
    return Math.max(1, Math.floor((contentWidth + gap) / (width + gap)));
  }
  return 1;
}

/**
 * The element's declared content `width` in px, or `null` when it is `auto` /
 * absent (a flexible main size). The cascade emits a `LengthOrAuto`
 * (`Px | "auto"`), narrowed here off the open index signature.
 */
function declaredWidthOf(style: ComputedStyle, containingWidth?: number): number | null {
  return resolveSizingLength(style["width"], containingWidth);
}
