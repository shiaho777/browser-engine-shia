import type { MediaEnvironment } from "@browser-engine/css-parser";
import type { ComputedStyle, Fragment, FragmentId, FragmentTree, NodeId, Rect } from "@browser-engine/ir";
import { walkPaintBounds, walkViewportBounds } from "@browser-engine/paint";

import type { FineSession } from "./fine.js";

const defaultWindowMedia: MediaEnvironment = { type: "screen", widthPx: 1280, heightPx: 800, resolutionDppx: 1 };

export function clampScrollOffset(offset: number, minimum: number, maximum: number): number {
  const position = Number.isFinite(offset) ? Math.round(offset) : 0;
  return Math.max(Math.ceil(minimum), Math.min(Math.round(maximum), position)) || 0;
}

export function scrollsTowardLeft(style: Readonly<Record<string, unknown>> | null | undefined): boolean {
  const mode = style?.["writingMode"];
  return mode === "vertical-rl" || mode === "sideways-rl" ||
    (mode !== "vertical-lr" && mode !== "sideways-lr" && style?.["direction"] === "rtl");
}

type ScrollStyle = Readonly<Record<string, unknown>> | null | undefined;
export type ScrollAlignment = "start" | "center" | "end" | "nearest";
export type ScrollBehavior = "auto" | "instant" | "smooth";
type ScrollRect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

export interface ScrollIntoViewRequest {
  readonly rect: ScrollRect;
  readonly style: ScrollStyle;
  readonly behavior: ScrollBehavior;
  readonly block: ScrollAlignment;
  readonly inline: ScrollAlignment;
}

export function scrollsTowardTop(style: ScrollStyle): boolean {
  const mode = style?.["writingMode"];
  if (mode === "sideways-lr") return style?.["direction"] !== "rtl";
  if (mode === "sideways-rl") return style?.["direction"] === "rtl";
  return (mode === "vertical-rl" || mode === "vertical-lr") && style?.["direction"] === "rtl" &&
    style?.["textOrientation"] !== "upright";
}

export function scrollInset(value: unknown, basis: number): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value !== "object" || value === null) return 0;
  const length = value as { readonly kind?: unknown; readonly unit?: unknown; readonly value?: unknown };
  return length.kind === "specified-length" && length.unit === "%" && typeof length.value === "number"
    ? basis * length.value / 100 : 0;
}

function alignmentDelta(start: number, end: number, portStart: number, portEnd: number,
  alignment: ScrollAlignment, reverse: boolean): number {
  const before = start - portStart;
  const after = end - portEnd;
  if (alignment === "center") return (before + after) / 2;
  if (alignment === "start") return reverse ? after : before;
  if (alignment === "end") return reverse ? before : after;
  if (before < 0 && after > 0) return 0;
  const fits = end - start <= portEnd - portStart;
  if (before < 0) return fits ? before : after;
  if (after > 0) return fits ? after : before;
  return 0;
}

export function scrollIntoViewDelta(
  target: ScrollRect, port: ScrollRect, targetStyle: ScrollStyle, portStyle: ScrollStyle,
  block: ScrollAlignment, inline: ScrollAlignment,
): { x: number; y: number } {
  const writingMode = portStyle?.["writingMode"];
  const vertical = typeof writingMode === "string" && /^(vertical|sideways)-/.test(writingMode);
  const x = alignmentDelta(
    target.x - scrollInset(targetStyle?.["scrollMarginLeft"], 0),
    target.x + target.width + scrollInset(targetStyle?.["scrollMarginRight"], 0),
    port.x + scrollInset(portStyle?.["scrollPaddingLeft"], port.width),
    port.x + port.width - scrollInset(portStyle?.["scrollPaddingRight"], port.width),
    vertical ? block : inline, scrollsTowardLeft(portStyle),
  );
  const y = alignmentDelta(
    target.y - scrollInset(targetStyle?.["scrollMarginTop"], 0),
    target.y + target.height + scrollInset(targetStyle?.["scrollMarginBottom"], 0),
    port.y + scrollInset(portStyle?.["scrollPaddingTop"], port.height),
    port.y + port.height - scrollInset(portStyle?.["scrollPaddingBottom"], port.height),
    vertical ? inline : block, scrollsTowardTop(portStyle),
  );
  return { x, y };
}

export function viewportScrollRange(
  tree: FragmentTree,
  styleOf: (node: NodeId) => ComputedStyle,
  rootStyle: ScrollStyle,
  { width, height }: { readonly width: number; readonly height: number },
  visit?: (id: FragmentId, fragment: Fragment, bounds: Rect, clip: Rect | undefined, style: ComputedStyle) => void,
  track?: (id: FragmentId, style: ComputedStyle, top: number) => void,
): { minX: number; maxX: number; minY: number; maxY: number } {
  const flow = tree.fragments.get(tree.root)?.box.marginBox;
  const extent = { left: 0, right: width, top: 0, bottom: Math.max(height, flow?.height ?? 0) };
  const collect: Parameters<typeof walkViewportBounds>[2] = (id, _fragment, style, x, y, w, h, clip, fixed) => {
    track?.(id, style, y);
    if (fixed) return;
    const left = clip === undefined ? x : Math.max(x, clip.x);
    const right = clip === undefined ? x + w : Math.min(x + w, clip.x + clip.width);
    const top = clip === undefined ? y : Math.max(y, clip.y);
    const bottom = clip === undefined ? y + h : Math.min(y + h, clip.y + clip.height);
    if (right < left || bottom < top) return;
    extent.left = Math.min(extent.left, left);
    extent.right = Math.max(extent.right, right);
    extent.top = Math.min(extent.top, top);
    extent.bottom = Math.max(extent.bottom, bottom);
  };
  if (visit) {
    walkPaintBounds(tree, styleOf, (id, fragment, box, clip, fixed, style) => {
      visit(id, fragment, box, clip, style);
      collect(id, fragment, style, box.x, box.y, box.width, box.height, clip, fixed);
    });
  } else walkViewportBounds(tree, styleOf, collect);
  const leftward = scrollsTowardLeft(rootStyle);
  const upward = scrollsTowardTop(rootStyle);
  return {
    minX: leftward ? extent.left : 0,
    maxX: leftward ? 0 : extent.right - width,
    minY: upward ? extent.top : 0,
    maxY: upward ? 0 : extent.bottom - height,
  };
}

export function installWindowScrollOffsets(target: Record<string, unknown>, globals: Record<string, unknown>): void {
  const x = { configurable: true, enumerable: true, get: () => globals["scrollX"] };
  const y = { configurable: true, enumerable: true, get: () => globals["scrollY"] };
  Object.defineProperties(target, { scrollX: x, pageXOffset: x, scrollY: y, pageYOffset: y });
}

export function installWindowViewport(
  target: Record<string, unknown>,
  session: FineSession,
  viewport?: () => { readonly width: number; readonly height: number },
): () => MediaEnvironment {
  const readMedia = (): MediaEnvironment => {
    session.refreshEmbeddingViewport();
    const media = session.mediaEnvironment ?? defaultWindowMedia;
    const dimensions = viewport?.();
    return dimensions === undefined ? media : { ...media, widthPx: dimensions.width, heightPx: dimensions.height };
  };
  const getters = {
    innerWidth: () => readMedia().widthPx,
    innerHeight: () => readMedia().heightPx,
    devicePixelRatio: () => readMedia().resolutionDppx ?? 1,
  };
  for (const [name, get] of Object.entries(getters)) {
    Object.defineProperty(target, name, {
      configurable: true, enumerable: true, get,
      set(value: unknown) {
        Object.defineProperty(target, name, { configurable: true, enumerable: true, writable: true, value });
      },
    });
  }
  return readMedia;
}
