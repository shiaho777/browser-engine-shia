import type { ComputedStyle, DomTree, FragmentTree, NodeId, Rect } from "@browser-engine/ir";
import { projectRect, px, textControlValueOf } from "@browser-engine/ir";
import { advanceEmForCodePoint, type FontFace } from "@browser-engine/font";
import { pipelineFaces } from "@browser-engine/cli/runtime";
import { fragmentBorderBox, walkFragmentPositions } from "@browser-engine/layout";
import type { EditFocus } from "@browser-engine/paint";

export type { EditFocus } from "@browser-engine/paint";

export interface RgbaSurface {
  readonly width: number;
  readonly height: number;
  readonly pixels: Uint8ClampedArray;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function fillRect(
  surface: RgbaSurface,
  x0: number,
  y0: number,
  w: number,
  h: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  const x1 = clamp(Math.floor(x0 + w), 0, surface.width);
  const y1 = clamp(Math.floor(y0 + h), 0, surface.height);
  const xs = clamp(Math.floor(x0), 0, surface.width);
  const ys = clamp(Math.floor(y0), 0, surface.height);
  if (x1 <= xs || y1 <= ys || a <= 0) return;
  for (let y = ys; y < y1; y += 1) {
    let i = (y * surface.width + xs) * 4;
    for (let x = xs; x < x1; x += 1) {
      const inv = 1 - a;
      surface.pixels[i] = r * a + (surface.pixels[i] as number) * inv;
      surface.pixels[i + 1] = g * a + (surface.pixels[i + 1] as number) * inv;
      surface.pixels[i + 2] = b * a + (surface.pixels[i + 2] as number) * inv;
      surface.pixels[i + 3] = 255;
      i += 4;
    }
  }
}

function strokeRect(
  surface: RgbaSurface,
  box: Box,
  thickness: number,
  r: number,
  g: number,
  b: number,
  a: number,
): void {
  const t = Math.max(1, Math.floor(thickness));
  fillRect(surface, box.x, box.y, box.width, t, r, g, b, a);
  fillRect(surface, box.x, box.y + box.height - t, box.width, t, r, g, b, a);
  fillRect(surface, box.x, box.y, t, box.height, r, g, b, a);
  fillRect(surface, box.x + box.width - t, box.y, t, box.height, r, g, b, a);
}

function elementText(dom: DomTree, element: NodeId): string {
  const node = dom.nodes.get(element);
  if (node === undefined) return "";
  if (node.tag === "input" || node.tag === "textarea") return textControlValueOf(dom, node);
  const value = dom.control?.get(element)?.value;
  if (value !== undefined) return value;
  const parts: string[] = [];
  const visit = (id: NodeId): void => {
    const n = dom.nodes.get(id);
    if (n === undefined) return;
    if (n.kind === "text" && n.text !== undefined) {
      parts.push(n.text);
      return;
    }
    for (const child of n.children) visit(child);
  };
  visit(element);
  return parts.join("");
}

function isDescendantOrSelf(dom: DomTree, node: NodeId, ancestor: NodeId): boolean {
  let cur: NodeId | null = node;
  while (cur !== null) {
    if (cur === ancestor) return true;
    const item = dom.nodes.get(cur);
    if (item === undefined) return false;
    cur = item.parent;
  }
  return false;
}

function borderBoxOf(tree: FragmentTree, dom: DomTree, element: NodeId): Box | null {
  const exact = fragmentBorderBox(tree, element);
  if (exact !== null) return exact;
  let fallback: Box | null = null;
  walkFragmentPositions(tree, (fragment, originX, originY, _id, matrix) => {
    if (!isDescendantOrSelf(dom, fragment.node, element)) return;
    const b = projectRect(fragment.box.borderBox, originX, originY, matrix);
    fallback = {
      x: b.x,
      y: b.y,
      width: Math.max(40, Number(b.width)),
      height: Math.max(24, Number(b.height)),
    };
    return true;
  });
  return fallback;
}

interface FocusOrigin {
  readonly x: number;
  readonly y: number;
  readonly fontSize: number;
}

function contentOrigin(tree: FragmentTree, dom: DomTree, element: NodeId, box: Box): FocusOrigin {
  let origin: FocusOrigin | undefined;
  walkFragmentPositions(tree, (fragment, originX, originY, _id, matrix) => {
    const c = fragment.box.contentBox;
    const fontScale = matrix === undefined ? 1 : Math.hypot(matrix[2], matrix[3]);
    if (fragment.text === undefined || fragment.text.glyphs.length === 0 || !isDescendantOrSelf(dom, fragment.node, element)) return;
    const { x, y } = projectRect(c, originX, originY, matrix);
    if (origin === undefined || y < origin.y || (y === origin.y && x < origin.x)) {
      origin = { x, y, fontSize: Math.max(12, Number(fragment.text.fontSize) * fontScale) };
    }
    return undefined;
  });
  return origin ?? { x: box.x + 8, y: box.y + 6, fontSize: 16 };
}

function measurePrefix(
  text: string,
  caret: number,
  fontSize: number,
  faces: readonly FontFace[],
): { x: number; line: number } {
  const safeCaret = clamp(caret, 0, text.length);
  const prefix = text.slice(0, safeCaret);
  const lines = prefix.split("\n");
  const lineText = lines[lines.length - 1] ?? "";
  let x = 0;
  for (const ch of lineText) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    x += fontSize * advanceEmForCodePoint(faces, cp);
  }
  return { x, line: Math.max(0, lines.length - 1) };
}

function selectionWidth(
  text: string,
  start: number,
  end: number,
  fontSize: number,
  faces: readonly FontFace[],
): number {
  const a = Math.min(start, end);
  const b = Math.max(start, end);
  let w = 0;
  for (const ch of text.slice(a, b)) {
    if (ch === "\n") break;
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    w += fontSize * advanceEmForCodePoint(faces, cp);
  }
  return w;
}

/**
 * RFC 0039: the rect the overlay may touch (ring outside the border box +
 * selection/caret inside). The retained-raster path unions the previous and
 * next overlay bounds into the damage rect so stale ring pixels repair.
 */
export function focusOverlayBounds(
  tree: FragmentTree,
  dom: DomTree,
  focus: EditFocus,
  scrollY = 0,
  scrollX = 0,
): Rect | null {
  const box = borderBoxOf(tree, dom, focus.nodeId);
  if (box === null) return null;
  return { x: px(box.x - scrollX - 3), y: px(box.y - scrollY - 3), width: px(box.width + 6), height: px(box.height + 6) };
}

export function paintFocusOverlay(
  surface: RgbaSurface,
  tree: FragmentTree,
  dom: DomTree,
  focus: EditFocus,
  scrollY = 0,
  pixelRatio = 1,
  faces: readonly FontFace[] = pipelineFaces,
  scrollX = 0,
  style?: ComputedStyle,
): void {
  const box = borderBoxOf(tree, dom, focus.nodeId);
  if (box === null) return;
  const screen = { x: (box.x - scrollX) * pixelRatio, y: (box.y - scrollY) * pixelRatio, width: box.width * pixelRatio, height: box.height * pixelRatio };
  strokeRect(surface, screen, 2 * pixelRatio, 56, 189, 248, 0.95);
  fillRect(surface, screen.x, screen.y, screen.width, screen.height, 56, 189, 248, 0.08);

  const origin = contentOrigin(tree, dom, focus.nodeId, box);
  const originX = (origin.x - scrollX) * pixelRatio;
  const originY = (origin.y - scrollY) * pixelRatio;
  const text = elementText(dom, focus.nodeId);
  const fontSize = origin.fontSize * pixelRatio;
  const lineHeight = fontSize * 1.25;
  const clip = screen;

  const selA = clamp(focus.selStart, 0, text.length);
  const selB = clamp(focus.selEnd, 0, text.length);
  if (selA !== selB) {
    const start = measurePrefix(text, Math.min(selA, selB), fontSize, faces);
    const width = selectionWidth(text, selA, selB, fontSize, faces);
    const fromX = originX + start.x;
    const fromY = originY + start.line * lineHeight;
    const x = Math.max(clip.x, fromX);
    const y = Math.max(clip.y, fromY);
    const right = Math.min(clip.x + clip.width, fromX + Math.max(2 * pixelRatio, width));
    const bottom = Math.min(clip.y + clip.height, fromY + lineHeight);
    fillRect(surface, x, y, right - x, bottom - y, 56, 189, 248, 0.35);
  }

  const caret = measurePrefix(text, focus.caret, fontSize, faces);
  const width = Math.min(2 * pixelRatio, clip.width);
  const caretX = clamp(originX + caret.x, clip.x, clip.x + clip.width - width);
  const startY = originY + caret.line * lineHeight;
  const caretY = Math.max(clip.y, startY);
  const height = Math.min(clip.y + clip.height, startY + lineHeight) - caretY;
  const color = style?.color ?? { r: 248, g: 250, b: 252, a: 0.98 };
  fillRect(surface, caretX, caretY, width, height, color.r, color.g, color.b, color.a);
}

export function normalizeFocus(
  focus: EditFocus,
  textLength: number,
): EditFocus {
  const caret = clamp(focus.caret, 0, textLength);
  const selStart = clamp(focus.selStart, 0, textLength);
  const selEnd = clamp(focus.selEnd, 0, textLength);
  return { nodeId: focus.nodeId, caret, selStart, selEnd };
}
