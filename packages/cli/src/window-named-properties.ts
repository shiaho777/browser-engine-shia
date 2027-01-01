import vm from "node:vm";
import { domTreeRootOf, elementsInDomTree, type DomNode, type NodeId } from "@browser-engine/ir";
import type { FineSession } from "./fine.js";

const nameAttributeElements = new Set(["embed", "form", "img", "object"]);

let windowBindings: vm.Script | undefined;

export function installWindowNamedProperties(
  context: vm.Context,
  session: FineSession,
  wrapElement: (id: NodeId) => object,
  collectionFor: (ids: () => readonly NodeId[]) => object,
): () => void {
  windowBindings ??= new vm.Script(`({
    window: this,
    windowInterface: function Window() { throw new TypeError("Illegal constructor"); },
    eventTarget: typeof EventTarget === "function" ? EventTarget.prototype : null
  })`);
  const { window, windowInterface, eventTarget } = windowBindings.runInContext(context) as {
    window: object; windowInterface: { prototype: object }; eventTarget: object | null;
  };
  const previous = eventTarget ?? Object.getPrototypeOf(window) as object | null;
  const backing = Object.create(previous) as object;
  const namesByNode = new Map<NodeId, readonly string[]>();
  const nodesByName = new Map<string, Set<NodeId>>();
  const collections = new Map<string, object>();

  const read = (name: string): unknown => {
    const nodes = nodesByName.get(name);
    if (nodes === undefined) return undefined;
    if (nodes.size === 1) return wrapElement(nodes.values().next().value!);
    let collection = collections.get(name);
    if (collection === undefined) {
      collection = collectionFor(() => {
        const live = nodesByName.get(name);
        if (live === undefined) return [];
        if (live.size === 1) return [...live];
        const matches: NodeId[] = [];
        for (const element of elementsInDomTree(session.dom, session.dom.root)) {
          if (live.has(element.id)) matches.push(element.id);
        }
        return matches;
      });
      collections.set(name, collection);
    }
    return collection;
  };

  const layer = new Proxy(backing, {
    getOwnPropertyDescriptor(target, key) {
      if (typeof key !== "string" || Object.hasOwn(window, key) ||
          Reflect.getOwnPropertyDescriptor(target, key) === undefined) return undefined;
      return { value: read(key), writable: true, enumerable: false, configurable: true };
    },
    ownKeys: () => [],
    set(target, key, value, receiver) {
      if (receiver === layer) return false;
      if (!Object.hasOwn(target, key)) return Reflect.set(target, key, value, receiver);
      return Reflect.defineProperty(receiver as object, key, {
        value, writable: true, enumerable: true, configurable: true,
      });
    },
    defineProperty: () => false,
    deleteProperty: () => false,
    preventExtensions: () => false,
    setPrototypeOf: (_target, next) => next === previous,
  });
  Object.setPrototypeOf(windowInterface.prototype, layer);
  Object.defineProperty(windowInterface.prototype, Symbol.toStringTag, { value: "Window", configurable: true });
  Object.defineProperty(window, "Window", { value: windowInterface, writable: true, configurable: true });
  Object.setPrototypeOf(window, windowInterface.prototype);

  const update = (node: DomNode, attached: boolean): void => {
    const id = attached ? node.attrs?.get("id") : undefined;
    const name = attached && nameAttributeElements.has(node.tag ?? "") ? node.attrs?.get("name") : undefined;
    const prior = namesByNode.get(node.id) ?? [];
    if (!id && !name && prior.length === 0) return;
    const next: string[] = [];
    let inTemplate = false;
    for (let ancestor = node.parent; ancestor !== null && (id || name); ) {
      const parent = session.dom.nodes.get(ancestor);
      if (parent?.tag === "template") {
        inTemplate = true;
        break;
      }
      ancestor = parent?.parent ?? null;
    }
    if (!inTemplate) {
      for (const key of [name, name === id ? undefined : id]) {
        if (key && (previous === null || !Reflect.has(previous, key))) next.push(key);
      }
    }
    for (const key of prior) {
      if (next.includes(key)) continue;
      const nodes = nodesByName.get(key)!;
      nodes.delete(node.id);
      if (nodes.size === 0) {
        nodesByName.delete(key);
        collections.delete(key);
        Reflect.deleteProperty(backing, key);
      }
    }
    for (const key of next) {
      if (prior.includes(key)) continue;
      let nodes = nodesByName.get(key);
      if (nodes === undefined) {
        nodes = new Set();
        nodesByName.set(key, nodes);
        Object.defineProperty(backing, key, { configurable: true, get: () => read(key) });
      }
      nodes.add(node.id);
    }
    if (next.length !== 0) namesByNode.set(node.id, next);
    else namesByNode.delete(node.id);
  };

  const doc = session.dom;
  for (const element of elementsInDomTree(doc, doc.root)) update(element, true);
  return session.onMutation((mutation) => {
    if (mutation.kind === "attributes") {
      const attribute = mutation.attributeName;
      if (attribute !== "id" && attribute !== "name") return;
      const node = doc.nodes.get(mutation.target);
      if (node?.kind === "element") update(node, domTreeRootOf(doc, node.id) === doc.root);
    } else if (mutation.kind === "childList") {
      for (const id of [...mutation.removedNodes, ...mutation.addedNodes]) {
        const attached = domTreeRootOf(doc, id) === doc.root;
        for (const node of elementsInDomTree(doc, id)) update(node, attached);
      }
    }
  }, { ignoreClass: true });
}
