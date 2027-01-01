import { contentLanguageOf, type DomNode, type DomTree, type NodeId } from "@browser-engine/ir";
import { transformTextFor } from "@browser-engine/layout";

const blockDisplays = new Set(["block", "flow-root", "flex", "grid", "list-item", "table", "table-caption"]);
const atomicInlineDisplays = new Set(["inline-block", "inline-flex", "inline-grid", "inline-table"]);
const itemContainers = new Set(["flex", "grid", "inline-flex", "inline-grid"]);
const replacedElements = new Set(["audio", "canvas", "embed", "iframe", "img", "input", "object", "textarea", "video"]);
const selectElements = new Set(["select", "optgroup", "option"]);

export function collectRenderedText(
  dom: DomTree,
  nodeId: NodeId,
  hasBox: (id: NodeId) => boolean,
  styleOf: (id: NodeId) => Record<string, unknown> | null,
  range?: { readonly includes: (node: DomNode) => boolean; readonly text: (node: DomNode) => string },
): string | null {
  const node = dom.nodes.get(nodeId);
  if (node === undefined || range === undefined && (!hasBox(nodeId) || styleOf(nodeId)?.["display"] === "contents")) return null;
  if (range !== undefined && !hasBox(nodeId) && node.kind !== "document" && node.tag !== "#shadow-root" &&
      styleOf(nodeId)?.["display"] !== "contents") return "";
  const output: string[] = [];
  let requiredBreaks = 0;
  let pendingSpace = false;
  let lineStart = true;

  const emit = (text: string): void => {
    if (text.length === 0) return;
    if (requiredBreaks > 0 && output.length > 0) output.push("\n".repeat(requiredBreaks));
    else if (pendingSpace && !lineStart) output.push(" ");
    requiredBreaks = 0;
    pendingSpace = false;
    output.push(text);
    lineStart = text.endsWith("\n");
  };
  const requireBreaks = (count: number): void => {
    requiredBreaks = Math.max(requiredBreaks, count);
    pendingSpace = false;
  };
  const separator = (text: "\n" | "\t"): void => {
    pendingSpace = false;
    emit(text);
    lineStart = true;
  };
  const appendText = (value: string, style: Record<string, unknown>): void => {
    const text = value.replace(/\r\n?/g, "\n");
    const collapse = style["whiteSpaceCollapse"];
    const whiteSpace = style["whiteSpace"];
    if (collapse === "preserve" || collapse === "break-spaces" ||
        (collapse === undefined && (whiteSpace === "pre" || whiteSpace === "pre-wrap" || whiteSpace === "break-spaces"))) {
      emit(text);
      return;
    }
    if (collapse === "preserve-spaces") {
      emit(text.replace(/[\n\t]/g, " "));
      return;
    }
    const preserveLines = collapse === "preserve-breaks" || whiteSpace === "pre-line";
    const tokens = text.match(/[\t\f ]+|\n|[^\t\f \n]+/g) ?? [];
    for (const token of tokens) {
      if (token === "\n" && preserveLines) separator("\n");
      else if (/^[\t\f \n]/.test(token)) pendingSpace = collapse !== "discard" && requiredBreaks === 0 && !lineStart;
      else emit(token);
    }
  };
  const lastBoxes = new Map<NodeId, NodeId | undefined>();
  const hasFollowingBox = (current: DomNode, kind: string, container: string): boolean => {
    let parent = current.parent === null ? undefined : dom.nodes.get(current.parent);
    while (parent !== undefined) {
      const display = styleOf(parent.id)?.["display"];
      if (display === container || container === "table" && display === "inline-table") break;
      parent = parent.parent === null ? undefined : dom.nodes.get(parent.parent);
    }
    if (parent === undefined) return false;
    if (!lastBoxes.has(parent.id)) {
      const findLast = (children: readonly NodeId[]): NodeId | undefined => {
        for (let index = children.length - 1; index >= 0; index -= 1) {
          const id = children[index]!;
          const child = dom.nodes.get(id);
          if (child?.kind !== "element") continue;
          const display = styleOf(id)?.["display"];
          if (display === "none" || display === "table" || display === "inline-table") continue;
          if (display === kind && hasBox(id)) return id;
          const descendant = findLast(child.children);
          if (descendant !== undefined) return descendant;
        }
        return undefined;
      };
      lastBoxes.set(parent.id, findLast(parent.children));
    }
    const last = lastBoxes.get(parent.id);
    return last !== undefined && last !== current.id;
  };
  const visit = (id: NodeId, inherited: Record<string, unknown>, inSelect: boolean): void => {
    const child = dom.nodes.get(id);
    if (child === undefined || child.kind === "comment" || range?.includes(child) === false) return;
    const style = styleOf(id) ?? inherited;
    const visible = style["visibility"] !== "hidden" && style["visibility"] !== "collapse";
    if (child.kind === "text") {
      if (visible) appendText(transformTextFor(range?.text(child) ?? child.text ?? "", style, contentLanguageOf(dom, child)), style);
      return;
    }
    const display = style["display"];
    const tag = child.tag ?? "";
    if (display === "none") return;
    const rendered = hasBox(id) || tag === "br" || (inSelect && selectElements.has(tag));
    const parentDisplay = inherited["display"];
    const block = typeof display === "string" && blockDisplays.has(display) ||
      typeof parentDisplay === "string" && itemContainers.has(parentDisplay) ||
      style["float"] === "left" || style["float"] === "right" ||
      style["position"] === "absolute" || style["position"] === "fixed";
    const atomicInline = visible && rendered && !block &&
      (replacedElements.has(tag) || typeof display === "string" && atomicInlineDisplays.has(display));
    const breaks = visible && rendered
      ? tag === "p" ? 2 : block || tag === "optgroup" || tag === "option" ? 1 : 0
      : 0;
    if (breaks > 0) requireBreaks(breaks);
    if (atomicInline) {
      if (pendingSpace) {
        pendingSpace = false;
        emit(" ");
      }
      lineStart = true;
    }
    if (visible && tag === "br") separator("\n");
    else if (!replacedElements.has(tag) && tag !== "template" && style["contentVisibility"] !== "hidden") {
      const select = inSelect || tag === "select";
      for (const entry of child.children) visit(entry, style, select);
    }
    if (visible && rendered) {
      if (display === "table-cell" && hasFollowingBox(child, "table-cell", "table-row")) separator("\t");
      if (display === "table-row" && hasFollowingBox(child, "table-row", "table")) separator("\n");
    }
    if (atomicInline) {
      pendingSpace = false;
      lineStart = false;
    }
    if (breaks > 0) requireBreaks(breaks);
  };

  const style = styleOf(nodeId) ?? {};
  if (node.kind === "text" && range !== undefined) visit(nodeId, style, false);
  else if (!replacedElements.has(node.tag ?? "") && node.tag !== "template" && style["contentVisibility"] !== "hidden") {
    for (const child of node.children) visit(child, style, node.tag === "select");
  }
  return output.join("");
}
