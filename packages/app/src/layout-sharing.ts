import { isDeepStrictEqual } from "node:util";
import type { DomTree, FragmentTree } from "@browser-engine/ir";
import { passiveDocument } from "./static-page.js";

interface Entry {
  key: string;
  owner: WeakRef<{ readonly geometryEpoch: number }>;
  epoch: number;
  dom: WeakRef<DomTree>;
  tree?: WeakRef<FragmentTree>;
  pending?: Promise<FragmentTree | undefined>;
}

const entries: Entry[] = [];

function sameInputs(a: DomTree, b: DomTree): boolean {
  if (a.root !== b.root || a.nodes.size !== b.nodes.size || !isDeepStrictEqual(a.uiState, b.uiState)) return false;
  for (const [id, node] of a.nodes) {
    const other = b.nodes.get(id);
    if (!other || other.tag !== node.tag || other.kind !== node.kind || node.text !== other.text ||
        node.parent !== other.parent || node.customElementDefined !== other.customElementDefined || node.children.length !== other.children.length ||
        node.styleSheet?.text !== other.styleSheet?.text || node.styleSheet?.baseUrl !== other.styleSheet?.baseUrl ||
        node.inlineStyleSource?.baseUrl !== other.inlineStyleSource?.baseUrl || node.namespaceURI !== other.namespaceURI || node.documentMode !== other.documentMode ||
        node.documentContentType !== other.documentContentType || node.attrs?.size !== other.attrs?.size) return false;
    if (node.children !== other.children) {
      for (let i = 0; i < node.children.length; i++) if (node.children[i] !== other.children[i]) return false;
    }
    if ((node.attributeNames || other.attributeNames) && !isDeepStrictEqual(node.attributeNames, other.attributeNames)) return false;
    if (node.attrs) for (const [name, value] of node.attrs) if (other.attrs?.get(name) !== value) return false;
  }
  return true;
}

export function shareableLayout(dom: DomTree, url: string): boolean {
  return dom.nodes.size >= 32 && dom.nodes.size <= 32768 && !dom.control?.size && !dom.textSelection?.size &&
    !dom.defined?.size && !dom.customElements?.size && passiveDocument(dom, url, true);
}

export async function sharedLayout(key: string, dom: DomTree, owner: { readonly geometryEpoch: number }, current: () => boolean,
    compute: () => Promise<FragmentTree>, hit: () => void): Promise<FragmentTree> {
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    const source = entry.dom.deref();
    const tree = entry.tree?.deref();
    if (!source || entry.owner.deref()?.geometryEpoch !== entry.epoch || !tree && !entry.pending) {
      entries.splice(i, 1);
      continue;
    }
    if (entry.key !== key || !sameInputs(dom, source)) continue;
    const ready = tree ?? await entry.pending;
    if (ready && entry.owner.deref()?.geometryEpoch === entry.epoch && current()) {
      entry.owner = new WeakRef(owner);
      entry.epoch = owner.geometryEpoch;
      entry.dom = new WeakRef(dom);
      const position = entries.indexOf(entry);
      if (position >= 0 && position !== entries.length - 1) {
        entries.splice(position, 1);
        entries.push(entry);
      }
      hit();
      return ready;
    }
    return compute();
  }
  const entry: Entry = { key, dom: new WeakRef(dom), owner: new WeakRef(owner), epoch: owner.geometryEpoch };
  if (entries.length >= 4) entries.shift();
  entries.push(entry);
  const task = compute();
  entry.pending = task.then(tree => {
    if (!current()) return;
    entry.tree = new WeakRef(tree);
    return tree;
  }, () => undefined).finally(() => { delete entry.pending; });
  return task;
}
