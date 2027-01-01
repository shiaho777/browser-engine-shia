import { mulMatrix, originRelativeMatrix, projectRect } from "@browser-engine/ir";
import type { Fragment, FragmentId, FragmentTree, Matrix, NodeId } from "@browser-engine/ir";

export interface HitTestResult {
  readonly node: NodeId;
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly caret?: number;
}

export function walkFragmentPositions(
  tree: FragmentTree,
  visitor: (fragment: Fragment, originX: number, originY: number, id: FragmentId, matrix?: Matrix) => true | void,
  options: { readonly includeScrollOffsets?: boolean } = {},
): void {
  const scrollOffsets = options.includeScrollOffsets === false ? undefined : tree.scrollOffsets;
  const visit = (id: FragmentId, originX: number, originY: number, inherited?: Matrix): true | void => {
    const fragment = tree.fragments.get(id);
    if (fragment === undefined) return;
    const scroll = fragment.paintStyle === undefined ? scrollOffsets?.get(fragment.node) : undefined;
    const childX = originX + fragment.box.marginBox.x - (scroll?.x ?? 0);
    const childY = originY + fragment.box.marginBox.y - (scroll?.y ?? 0);
    const local = fragment.coordinateTransform === undefined ? undefined :
      originRelativeMatrix(fragment.coordinateTransform, { x: originX, y: originY });
    const matrix = local === undefined ? inherited : inherited === undefined ? local : mulMatrix(inherited, local);
    for (let i = fragment.children.length - 1; i >= 0; i -= 1) {
      if (visit(fragment.children[i]!, childX, childY, matrix)) return true;
    }
    return visitor(fragment, originX, originY, id, matrix);
  };
  visit(tree.root, 0, 0);
}

export function fragmentBorderBox(tree: FragmentTree, node: NodeId): HitTestResult | null {
  let box: HitTestResult | null = null;
  let largest = -1;
  walkFragmentPositions(tree, (fragment, originX, originY, _id, matrix) => {
    if (fragment.node !== node) return;
    const { x, y, width, height } = projectRect(fragment.box.borderBox, originX, originY, matrix);
    if (width * height <= largest) return;
    largest = width * height;
    box = { node, x, y, width, height };
  });
  return box;
}

export function hitTest(tree: FragmentTree, x: number, y: number): HitTestResult | null {
  let best: HitTestResult | null = null;
  let bestArea = Number.POSITIVE_INFINITY;
  const hitSubtrees = new Set<FragmentId>();
  walkFragmentPositions(tree, (fragment, originX, originY, id, matrix) => {
    if (fragment.children.some((child) => hitSubtrees.has(child))) {
      hitSubtrees.add(id);
      return;
    }
    if (fragment.paintStyle !== undefined && fragment.pseudoOwner === undefined) return;
    const style = fragment.paintStyle;
    if (style?.["pointerEvents"] === "none" || style?.["visibility"] === "hidden" || style?.["visibility"] === "collapse") return;
    const contains = (box: Pick<HitTestResult, "x" | "y" | "width" | "height">): boolean =>
      box.width > 0 && box.height > 0 && x >= box.x && y >= box.y && x < box.x + box.width && y < box.y + box.height;
    let box = projectRect(fragment.box.borderBox, originX, originY, matrix);
    if (!contains(box)) return;
    if (fragment.inlineBoxes !== undefined) {
      const piece = fragment.inlineBoxes.find(({ box: area }) => contains(projectRect(area.borderBox, originX, originY, matrix)));
      if (piece === undefined) return;
      box = projectRect(piece.box.borderBox, originX, originY, matrix);
    }
    const left = box.x;
    const top = box.y;
    const width = Number(box.width);
    const height = Number(box.height);
    hitSubtrees.add(id);
    const area = width * height;
    if (area < bestArea) {
      best = {
        node: fragment.pseudoOwner ?? fragment.node,
        x: left,
        y: top,
        width,
        height,
      };
      bestArea = area;
    }
  });
  return best;
}
