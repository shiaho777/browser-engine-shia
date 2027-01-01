import type { ComputedStyle, DomTree, FragmentTarget, FragmentTree, NodeId } from "@browser-engine/ir";
import { projectRect } from "@browser-engine/ir";
import { walkFragmentPositions } from "@browser-engine/layout";
import { scrollInset } from "@browser-engine/cli/runtime";

export function fragmentScrollY(
  dom: DomTree,
  tree: FragmentTree,
  target: FragmentTarget,
  viewportHeight: number,
  styleOf?: (node: NodeId) => ComputedStyle,
): number | null {
  if (dom.nodes.get(dom.root)?.documentContentType === "image/svg+xml") return null;
  if (target === null) return null;
  if (target === "top") return 0;
  const targetStyle = styleOf?.(target);
  if (targetStyle?.["position"] === "fixed") return null;
  let top: number | null = null;
  walkFragmentPositions(tree, (fragment, x, y, _id, matrix) => {
    if (fragment.node !== target) return;
    const edge = projectRect(fragment.box.borderBox, x, y, matrix).y;
    top = top === null ? edge : Math.min(top, edge);
  });
  if (top === null) return null;
  const html = dom.nodes.get(dom.root)?.children.find((id) => dom.nodes.get(id)?.tag === "html");
  const padding = html === undefined ? undefined : styleOf?.(html)["scrollPaddingTop"];
  const margin = targetStyle?.["scrollMarginTop"];
  return top - scrollInset(margin, 0) - scrollInset(padding, viewportHeight);
}
