import { readHtmlInput } from "@browser-engine/html-parser";
import type { DomNode, DomTree, NodeId } from "@browser-engine/ir";
import { HTML_NAMESPACE } from "@browser-engine/ir";
import { parsedAttributeName } from "./dom-attributes.js";
import type { FineSession } from "./fine.js";

type InstalledNode = { id: NodeId; source: DomNode; parent: NodeId };

interface InputTarget {
  parent: NodeId;
  before: NodeId | null;
  fragment: boolean;
}

interface InputHooks {
  script(node: NodeId, active: () => boolean, execute: (task: () => void) => void): void | Promise<void>;
  changed(): void;
  closed(): void;
}

export class DocumentInput {
  #source = "";
  #scriptEnd = 0;
  #insertionPoint: { offset: number } | null = null;
  #waiting: Promise<void> | null = null;
  #final = false;
  #cancelled = false;
  #installed = new Map<string, InstalledNode>();

  constructor(
    private readonly session: FineSession,
    private readonly target: InputTarget,
    private readonly hooks: InputHooks,
  ) {}

  get inScript(): boolean {
    return this.#insertionPoint !== null;
  }

  write(text: string): void {
    if (this.#cancelled) return;
    const point = this.#insertionPoint;
    const at = point?.offset ?? this.#source.length;
    const previousLength = this.#source.length;
    this.#source = this.#source.slice(0, at) + text + this.#source.slice(at);
    if (point !== null) point.offset += text.length;
    this.#advance(at + text.length);
    if (point !== null) point.offset = at + this.#source.length - previousLength;
  }

  close(): void {
    if (this.#cancelled || this.#final) return;
    this.#final = true;
    if (!this.inScript) this.#advance(this.#source.length);
  }

  cancel(): void {
    this.#cancelled = true;
    this.#source = "";
    this.#installed.clear();
  }

  #advance(initialLimit: number): void {
    let limit = initialLimit;
    while (!this.#cancelled && this.#waiting === null) {
      const final = this.#final && !this.inScript && limit === this.#source.length;
      const result = readHtmlInput(this.#source.slice(0, limit), { fragment: this.target.fragment }, final, this.#scriptEnd);
      const script = result.tree === null ? undefined : this.#install(result.tree, result.script?.node);
      if (result.script === null) {
        if (final) {
          this.cancel();
          this.hooks.closed();
        }
        return;
      }
      this.#scriptEnd = result.script.end;
      if (script === undefined) continue;
      const length = this.#source.length;
      const evaluation: { pending?: Promise<void> } = {};
      const offset = result.script.end;
      const pending = this.hooks.script(script, () => !this.#cancelled, (task) => {
        if (this.#cancelled) return;
        if (this.#waiting === evaluation.pending) this.#waiting = null;
        const resume = this.#insertionPoint;
        this.#insertionPoint = { offset };
        try {
          task();
        } finally {
          this.#insertionPoint = resume;
        }
      });
      limit += this.#source.length - length;
      if (pending !== undefined) {
        evaluation.pending = pending;
        this.#waiting = pending;
        const next = (): void => {
          if (this.#waiting === pending) this.#waiting = null;
          this.#advance(this.#source.length);
        };
        void pending.then(next, next);
      }
    }
  }

  #install(tree: DomTree, pendingScript: NodeId | undefined): NodeId | undefined {
    const root = tree.nodes.get(tree.root)!;
    if (root.documentMode !== undefined) this.session.setDocumentMode(root.documentMode);
    const next = new Map<string, InstalledNode>();
    let script: NodeId | undefined;
    const install = (parsed: NodeId, parent: NodeId, before: NodeId | null, outline: string | undefined, inTemplate = false): void => {
      const node = tree.nodes.get(parsed);
      if (node === undefined) return;
      const key = outline ?? `${parsed}/${node.kind}/${node.tag ?? ""}`;
      const previous = this.#installed.get(key);
      let id = previous?.id;
      const namespace = node.namespaceURI === undefined ? HTML_NAMESPACE : node.namespaceURI;
      if (id === undefined) {
        if (node.tag === "#shadow-root") {
          id = this.session.attachShadow(parent, node.attrs?.get("mode") === "closed" ? "closed" : "open") ?? undefined;
          if (id === undefined) return;
        } else if (node.kind === "element") {
          id = this.session.createElement(node.tag ?? "", node.attrs?.get("is"), namespace);
        } else if (node.kind === "comment") {
          id = this.session.createComment(node.text ?? "");
        } else if (node.documentType !== undefined) {
          id = this.session.createDocumentType(node.documentType);
        } else {
          id = this.session.createTextNode(node.text ?? "");
        }
      }
      for (const [name, value] of node.attrs ?? []) {
        if (previous?.source.attrs?.get(name) !== value) this.session.setNamespacedAttribute(id, parsedAttributeName(namespace, name), value);
      }
      if (previous !== undefined && node.text !== undefined && node.text !== previous.source.text) {
        const oldText = previous.source.text ?? "";
        const liveText = this.session.dom.nodes.get(id)?.text ?? "";
        this.session.setText(id, node.text.startsWith(oldText) ? liveText + node.text.slice(oldText.length) : node.text);
      }
      next.set(key, { id, source: node, parent });
      if (parsed === pendingScript && !inTemplate) script = id;
      if (node.tag !== "#shadow-root" && (previous === undefined ||
          (previous.parent !== parent && this.session.dom.nodes.get(id)?.parent === previous.parent))) {
        this.session.insertBefore(parent, id, before);
      }
      const content = this.session.dom.nodes.get(id)?.templateContent;
      for (const child of node.children) {
        const childTag = tree.nodes.get(child)?.tag;
        const childOutline = outline === "html" && (childTag === "head" || childTag === "body" || childTag === "frameset")
          ? childTag : undefined;
        install(child, content ?? id, null, childOutline, inTemplate || content !== undefined);
      }
      if (node.shadow !== undefined) install(node.shadow, id, null, undefined, inTemplate);
    };
    for (const child of root.children) {
      const outline = !this.target.fragment && tree.nodes.get(child)?.tag === "html" ? "html" : undefined;
      install(child, this.target.parent, this.target.before, outline);
    }
    for (const [key, previous] of this.#installed) {
      if (!next.has(key) && this.session.dom.nodes.get(previous.id)?.parent === previous.parent) {
        this.session.removeChild(previous.parent, previous.id);
      }
    }
    this.#installed = next;
    this.hooks.changed();
    return script;
  }
}
