/**
 * Scroll-driven animations (CSS Scroll-driven Animations).
 *
 * `animation-timeline` selects either the document clock (`auto`), no clock
 * (`none`), an anonymous `scroll()` / `view()` timeline, or a named timeline.
 * Progress is a pure function of a scrollport or a subject's position in it,
 * so a test can advance the animation without a frame clock.
 */

export type TimelineAxis = "block" | "inline" | "x" | "y";
export type ScrollSource = "nearest" | "root" | "self";

export type AnimationTimeline =
  | { readonly kind: "auto" }
  | { readonly kind: "none" }
  | { readonly kind: "scroll"; readonly source: ScrollSource; readonly axis: TimelineAxis }
  | {
      readonly kind: "view";
      readonly axis: TimelineAxis;
      readonly insetStart: number;
      readonly insetEnd: number;
    }
  | { readonly kind: "name"; readonly name: string };

export interface Scrollport {
  /** Current scroll offset along the timeline axis, in px. */
  readonly offset: number;
  /** Maximum scroll offset. `0` means the axis does not overflow. */
  readonly max: number;
}

export interface ViewRange {
  /** Subject's start and end along the axis, in the same space as the port. */
  readonly subjectStart: number;
  readonly subjectEnd: number;
  readonly portStart: number;
  readonly portEnd: number;
  /** Shrinks the scrollport from its start / end. Absent ⇒ 0. */
  readonly insetStart?: number;
  readonly insetEnd?: number;
}

const AXES = new Set<TimelineAxis>(["block", "inline", "x", "y"]);
const SOURCES = new Set<ScrollSource>(["nearest", "root", "self"]);

function clamp01(value: number): number {
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

function pxToken(token: string): number | undefined {
  if (token === "auto") return 0;
  const match = /^(-?[\d.]+)px$/i.exec(token);
  if (match === null) return undefined;
  const n = Number(match[1]);
  return Number.isFinite(n) ? n : undefined;
}

/** Parse one `animation-timeline` value. An empty string is `auto`. */
export function parseAnimationTimeline(value: string): AnimationTimeline {
  const raw = value.trim().toLowerCase();
  if (raw === "" || raw === "auto") return { kind: "auto" };
  if (raw === "none") return { kind: "none" };
  const scroll = /^scroll\(\s*([^)]*)\)$/.exec(raw);
  if (scroll !== null) {
    let source: ScrollSource = "nearest";
    let axis: TimelineAxis = "block";
    for (const token of scroll[1]!.trim().split(/\s+/).filter((part) => part.length > 0)) {
      if (SOURCES.has(token as ScrollSource)) source = token as ScrollSource;
      else if (AXES.has(token as TimelineAxis)) axis = token as TimelineAxis;
    }
    return { kind: "scroll", source, axis };
  }
  const view = /^view\(\s*([^)]*)\)$/.exec(raw);
  if (view !== null) {
    let axis: TimelineAxis = "block";
    const insets: number[] = [];
    for (const token of view[1]!.trim().split(/\s+/).filter((part) => part.length > 0)) {
      if (AXES.has(token as TimelineAxis)) {
        axis = token as TimelineAxis;
        continue;
      }
      const px = pxToken(token);
      if (px !== undefined) insets.push(px);
    }
    return {
      kind: "view",
      axis,
      insetStart: insets[0] ?? 0,
      insetEnd: insets[1] ?? insets[0] ?? 0,
    };
  }
  return { kind: "name", name: value.trim() };
}

/**
 * Progress of a scroll timeline. `0` is the start of the overflow, `1` is the
 * end. A zero-length range is already at the end (`1`), matching the spec
 * when the 0% and 100% offsets coincide.
 */
export function scrollTimelineProgress(port: Scrollport): number {
  if (!(port.max > 0)) return 1;
  return clamp01(port.offset / port.max);
}

/**
 * Progress of a view timeline over the `cover` range: `0` when the subject's
 * start edge meets the scrollport's end edge, `1` when its end edge meets the
 * scrollport's start edge.
 */
export function viewTimelineProgress(range: ViewRange): number {
  const start = range.portStart + (range.insetStart ?? 0);
  const end = range.portEnd - (range.insetEnd ?? 0);
  const span = end - start + (range.subjectEnd - range.subjectStart);
  if (!(span > 0)) return 1;
  return clamp01((end - range.subjectStart) / span);
}

/**
 * Map a timeline's `cover` progress into an `animation-range`. The endpoints
 * are fractions of that progress (`0` / `1` is the whole range).
 */
export function applyAnimationRange(progress: number, rangeStart: number, rangeEnd: number): number {
  if (!(rangeEnd > rangeStart)) return progress >= rangeEnd ? 1 : 0;
  return clamp01((progress - rangeStart) / (rangeEnd - rangeStart));
}

/**
 * Active progress of a scroll-driven animation. `null` when the timeline is
 * `none` or a named timeline that was not resolved — the animation does not
 * sample. `auto` is the document clock, so this returns `null` and the caller
 * keeps using {@link animationProgress}.
 */
export function timelineProgress(
  timeline: AnimationTimeline,
  clock: { readonly scroll?: Scrollport; readonly view?: ViewRange },
): number | null {
  if (timeline.kind === "none" || timeline.kind === "auto" || timeline.kind === "name") return null;
  if (timeline.kind === "scroll") {
    return clock.scroll === undefined ? null : scrollTimelineProgress(clock.scroll);
  }
  if (clock.view === undefined) return null;
  return viewTimelineProgress({
    ...clock.view,
    insetStart: timeline.insetStart,
    insetEnd: timeline.insetEnd,
  });
}
