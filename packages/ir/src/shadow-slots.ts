import type { NodeId } from "./brand.js";
import type { DomNode, DomTree } from "./dom.js";

export function enclosingShadowRoot(dom: DomTree, id: NodeId): NodeId | undefined {
  let parent = dom.nodes.get(id)?.parent ?? null;
  while (parent !== null) {
    const node = dom.nodes.get(parent);
    if (node?.tag === "#shadow-root") return parent;
    parent = node?.parent ?? null;
  }
  return undefined;
}

export function* shadowSlots(dom: DomTree, root: NodeId): Generator<DomNode> {
  const node = dom.nodes.get(root);
  if (node?.tag === "slot") yield node;
  for (const child of node?.children ?? []) yield* shadowSlots(dom, child);
}

function slotName(node: DomNode): string | undefined {
  if (node.kind === "text") return "";
  return node.kind === "element" ? node.attrs?.get("slot") ?? "" : undefined;
}

export function directlyAssignedSlot(dom: DomTree, id: NodeId): NodeId | undefined {
  const node = dom.nodes.get(id);
  if (node === undefined || node.parent === null) return undefined;
  const root = dom.nodes.get(node.parent)?.shadow;
  const name = slotName(node);
  if (root === undefined || name === undefined) return undefined;
  const manual = dom.nodes.get(root)?.slotAssignment === "manual";
  for (const slot of shadowSlots(dom, root)) {
    if (manual ? slot.manuallyAssigned?.includes(id) === true : name === (slot.attrs?.get("name") ?? "")) return slot.id;
  }
  return undefined;
}

export function directlyAssignedNodes(dom: DomTree, slotId: NodeId): readonly NodeId[] {
  const slot = dom.nodes.get(slotId);
  if (slot?.tag !== "slot") return [];
  const rootId = enclosingShadowRoot(dom, slotId);
  const root = rootId === undefined ? undefined : dom.nodes.get(rootId);
  const host = root?.parent === null || root?.parent === undefined ? undefined : dom.nodes.get(root.parent);
  if (root === undefined || host === undefined) return [];
  if (root.slotAssignment === "manual") {
    return (slot.manuallyAssigned ?? []).filter((id) => dom.nodes.get(id)?.parent === host.id);
  }
  const name = slot.attrs?.get("name") ?? "";
  for (const other of shadowSlots(dom, root.id)) {
    if (other.id === slotId) break;
    if ((other.attrs?.get("name") ?? "") === name) return [];
  }
  return host.children.filter((id) => {
    const node = dom.nodes.get(id);
    return node !== undefined && slotName(node) === name;
  });
}
