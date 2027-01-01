import type { ComputedStyle, DecodedImage, DomNode, DomTree, FragmentTree, NodeId } from "@browser-engine/ir";
import { projectRect, SVG_NAMESPACE } from "@browser-engine/ir";
import { mayHaveInlineSvg, serializeSvgImage, warmDecodeImageBytes, type ImageLoader } from "@browser-engine/cli/runtime";
import { walkFragmentPositions } from "@browser-engine/layout";

export async function collectSvgIcons(
  dom: DomTree,
  tree: FragmentTree,
  styleOf: (id: NodeId) => ComputedStyle,
  viewport: { width: number; height: number; scrollX: number; scrollY: number; dpr: number },
  images: Map<NodeId, DecodedImage>,
  loadImage: ImageLoader,
  fontScope: unknown,
): Promise<void> {
  if (!mayHaveInlineSvg(dom)) return;
  const visited = new Set<NodeId>();
  const visibleNodes: { node: DomNode; width: number; height: number; scale: number }[] = [];
  walkFragmentPositions(tree, (fragment, originX, originY, _id, matrix) => {
    const node = dom.nodes.get(fragment.node);
    if (node?.tag !== "svg" || node.namespaceURI !== SVG_NAMESPACE || visited.has(node.id) || node.children.length === 0) return;
    const box = fragment.box.contentBox;
    const visible = projectRect(box, originX, originY, matrix);
    const x = visible.x - viewport.scrollX;
    const y = visible.y - viewport.scrollY;
    if (box.width <= 0 || box.height <= 0 ||
        x + visible.width < 0 || x > viewport.width || y + visible.height < -100 || y > viewport.height + 240) return;
    visited.add(node.id);
    const zoom = fragment.effectiveZoom ?? 1;
    visibleNodes.push({ node, width: box.width / zoom, height: box.height / zoom, scale: viewport.dpr * zoom });
  });
  for (let from = 0; from < visibleNodes.length; from += 16) {
    await Promise.all(visibleNodes.slice(from, from + 16).map(async ({ node, width, height, scale }) => {
      const { bytes, fonts } = serializeSvgImage(dom, node, width, height, scale, styleOf, loadImage, fontScope);
      const image = await warmDecodeImageBytes(bytes, 1, fonts);
      if (image !== undefined) images.set(node.id, image);
    }));
  }
}
