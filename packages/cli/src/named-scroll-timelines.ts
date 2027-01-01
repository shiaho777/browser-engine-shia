import type { ComputedStyle, DomTree, NodeId } from "@browser-engine/ir";
import { directlyAssignedNodes, domTreeRootOf, readCssIdentifier, splitCssAtTopLevel } from "@browser-engine/ir";
import { parseCssAnimationTimeline, type CssAnimationTimeline } from "@browser-engine/generator";
import { timelineTreeScope } from "@browser-engine/cascade";

export interface NamedTimelineBinding {
  readonly name: string;
  readonly node: NodeId;
  readonly treeScope: NodeId;
  readonly timeline: Extract<CssAnimationTimeline, { kind: "scroll" | "view" }>;
}

interface Scope {
  readonly treeScope: NodeId;
  readonly names: ReadonlySet<string>;
  readonly all: boolean;
}

const list = (value: unknown, fallback: string): string[] =>
  splitCssAtTopLevel(typeof value === "string" ? value : fallback, ",").map(text => text.trim());

const identifier = (value: string): string => readCssIdentifier(value, 0)?.text ?? value;

export function namedScrollTimelines(dom: DomTree, styleOf: (node: NodeId) => ComputedStyle | null):
  (node: NodeId, name: string, referenceScope: NodeId) => NamedTimelineBinding | undefined {
  const root = dom.nodes.get(dom.root)?.children.find(id => dom.nodes.get(id)?.kind === "element") ?? dom.root;
  const parents = new Map<NodeId, NodeId>();
  const scopes = new Map<NodeId, Scope>();
  const definitions = new Map<NodeId, NamedTimelineBinding[]>();
  const byName = new Map<string, NamedTimelineBinding[]>();
  const visited = new Set<NodeId>();
  const remaining = [{ node: root, parent: undefined as NodeId | undefined }];
  while (remaining.length > 0) {
    const { node, parent } = remaining.pop()!;
    if (visited.has(node)) continue;
    visited.add(node);
    const element = dom.nodes.get(node);
    if (element?.kind !== "element") continue;
    if (parent !== undefined) parents.set(node, parent);
    let children = element.children;
    if (element.shadow !== undefined) children = dom.nodes.get(element.shadow)?.children ?? [];
    else if (element.tag === "slot") {
      const assigned = directlyAssignedNodes(dom, node);
      if (assigned.length > 0) children = assigned;
    }
    for (let index = children.length - 1; index >= 0; index -= 1) remaining.push({ node: children[index]!, parent: node });
    const style = styleOf(node);
    if (style === null) continue;
    const scopeNames = list(style["timelineScope"], "none");
    if (!(scopeNames.length === 1 && scopeNames[0] === "none")) {
      scopes.set(node, {
        treeScope: timelineTreeScope(style, "timeline-scope") ?? domTreeRootOf(dom, node),
        names: new Set(scopeNames.map(identifier)), all: scopeNames[0] === "all",
      });
    }
    let bindings: NamedTimelineBinding[] | undefined;
    for (const kind of ["view", "scroll"] as const) {
      const names = list(style[`${kind}TimelineName`], "none");
      if (names.every(name => name === "none")) continue;
      const axes = list(style[`${kind}TimelineAxis`], "block");
      const insets = list(style["viewTimelineInset"], "auto");
      const property = kind === "scroll" ? "scroll-timeline-name" : "view-timeline-name";
      const treeScope = timelineTreeScope(style, property) ?? domTreeRootOf(dom, node);
      for (const [index, rawName] of names.entries()) {
        if (rawName === "none") continue;
        const name = identifier(rawName);
        const axis = axes[index % axes.length] ?? "block";
        const timeline = kind === "scroll" ? parseCssAnimationTimeline(`scroll(self ${axis})`) :
          parseCssAnimationTimeline(`view(${axis} ${insets[index % insets.length] ?? "auto"})`);
        if (timeline?.kind !== "scroll" && timeline?.kind !== "view") continue;
        bindings ??= [];
        const existing = bindings.findIndex(binding => binding.name === name && binding.treeScope === treeScope);
        const definition = { name, node, treeScope, timeline };
        if (existing < 0) bindings.push(definition);
        else bindings[existing] = definition;
      }
    }
    if (bindings === undefined) continue;
    definitions.set(node, bindings);
    for (const binding of bindings) {
      const candidates = byName.get(binding.name) ?? [];
      candidates.push(binding);
      byName.set(binding.name, candidates);
    }
  }
  const memo = new Map<string, NamedTimelineBinding | null>();
  return (node, rawName, referenceScope) => {
    const name = identifier(rawName);
    const key = `${node}/${referenceScope}/${name}`;
    const cached = memo.get(key);
    if (cached !== undefined) return cached ?? undefined;
    const visible = new Map<NodeId, number>();
    let treeScope = referenceScope;
    while (!visible.has(treeScope)) {
      visible.set(treeScope, visible.size);
      const host = dom.nodes.get(treeScope)?.parent;
      if (host === undefined || host === null) break;
      treeScope = domTreeRootOf(dom, host);
    }
    const scoping = (id: NodeId): boolean => {
      const scope = scopes.get(id);
      return scope !== undefined && visible.has(scope.treeScope) && (scope.all || scope.names.has(name));
    };
    const scopeOf = (id: NodeId): NodeId => {
      for (let ancestor: NodeId | undefined = id; ancestor !== undefined; ancestor = parents.get(ancestor)) {
        if (ancestor === root || scoping(ancestor)) return ancestor;
      }
      return root;
    };
    const choose = (candidates: readonly NamedTimelineBinding[]): NamedTimelineBinding | undefined => {
      let best: NamedTimelineBinding | undefined;
      for (const definition of candidates) {
        const rank = visible.get(definition.treeScope);
        if (definition.name === name && rank !== undefined && (best === undefined || rank < visible.get(best.treeScope)!)) best = definition;
      }
      return best;
    };
    let result: NamedTimelineBinding | undefined;
    for (let ancestor: NodeId | undefined = node; ancestor !== undefined; ancestor = parents.get(ancestor)) {
      result = choose(definitions.get(ancestor) ?? []);
      if (result !== undefined) break;
      if (ancestor !== root && !scoping(ancestor)) continue;
      const candidates = byName.get(name) ?? [];
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const definition = candidates[index]!;
        if (!visible.has(definition.treeScope) || scopeOf(definition.node) !== ancestor) continue;
        result = choose(definitions.get(definition.node) ?? []);
        break;
      }
      break;
    }
    memo.set(key, result ?? null);
    return result;
  };
}
