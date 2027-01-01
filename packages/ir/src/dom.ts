/**
 * Stage 1 IR: DomTree (design.md §6).
 *
 * Output of the HTML parser. Immutable, branded `"DomTree"`. Downstream stages
 * may read it but can never mutate it (Requirement 3.1/3.2).
 */
import type { Branded, NodeId } from "./brand.js";
import { strongTextDirection } from "./bidi-class.js";

/** Kind discriminant for a DOM node. */
export type DomNodeKind = "element" | "text" | "comment" | "doctype" | "document";
export interface DocumentTypeData {
  readonly name: string;
  readonly publicId: string;
  readonly systemId: string;
}
export interface DomAttributeName {
  readonly namespace: string | null;
  readonly prefix: string | null;
  readonly localName: string;
}
export type DocumentMode = "no-quirks" | "quirks" | "limited-quirks";
export type DocumentContentType = "text/html" | "text/xml" | "application/xml" | "application/xhtml+xml" |
  "text/plain" | "application/json" | `image/${string}`;
export interface EmbeddedSvgSizing {
  readonly kind: "svg";
  readonly width?: number;
  readonly height?: number;
  readonly aspectRatio?: number;
}
export const HTML_NAMESPACE = "http://www.w3.org/1999/xhtml";
export const SVG_NAMESPACE = "http://www.w3.org/2000/svg";
export const MATHML_NAMESPACE = "http://www.w3.org/1998/Math/MathML";

export interface StyleElementSheet {
  readonly baseUrl: string;
  readonly text: string;
}

export interface InlineStyleSource {
  readonly baseUrl: string;
  readonly declarationBases?: ReadonlyMap<string, string>;
}

/** A single DOM node. Fields are populated according to `kind`. */
export interface DomNode {
  readonly id: NodeId;
  readonly kind: DomNodeKind;
  /** element only, lowercased */
  readonly tag?: string;
  readonly namespaceURI?: string | null;
  readonly prefix?: string;
  /** element only */
  readonly attrs?: ReadonlyMap<string, string>;
  readonly attributeNames?: ReadonlyMap<string, DomAttributeName>;
  readonly styleSheet?: StyleElementSheet | undefined;
  readonly adoptedStyleSheets?: readonly StyleElementSheet[];
  readonly inlineStyleSource?: InlineStyleSource | undefined;
  /** text / comment only */
  readonly text?: string;
  readonly children: readonly NodeId[];
  readonly parent: NodeId | null;
  readonly templateContent?: NodeId;
  /** element only — the host's shadow root id (HTML §4.13.6). The shadow root
   * is a SIDE-ATTACHED node (never listed in `children`), modeled as an
   * element with tag `"#shadow-root"` whose `parent` is the host, so ancestor
   * walks and style inheritance cross the boundary naturally. */
  readonly shadow?: NodeId;
  readonly slotAssignment?: "named" | "manual";
  readonly manuallyAssigned?: readonly NodeId[];
  readonly customElementDefined?: boolean;
  readonly customElementIs?: string;
  readonly processingInstructionTarget?: string;
  readonly cdataSection?: true;
  readonly documentType?: DocumentTypeData;
  readonly documentMode?: DocumentMode;
  readonly documentContentType?: DocumentContentType;
  readonly documentEncoding?: string;
  readonly xmlDeclaration?: string;
  readonly embeddedContent?: "document" | Readonly<{ width: number; height: number }> | EmbeddedSvgSizing | undefined;
}

/** The parsed document tree. Nominally branded so it cannot be confused with
 * any other stage's IR. */
export type DomTree = Branded<
  {
    readonly root: NodeId;
    readonly nodes: ReadonlyMap<NodeId, DomNode>;
    /** Custom-element local names defined in this document (HTML §4.13;
     * feeds the `:defined` pseudo-class). Undefined ⇒ registry absent. */
    readonly defined?: ReadonlySet<string>;
    /**
     * Defined custom element name → the `extends` local name, or `null` when
     * the element is autonomous. `:defined` uses this so `is=` matches only
     * when that definition extends the host tag.
     */
    readonly customElements?: ReadonlyMap<string, string | null>;
    readonly hasCustomElementStates?: true;
    /** Live UI interaction state (UI Events §focus, CSS Selectors §13):
     * feeds `:focus`, `:focus-within`, `:focus-visible`, `:active`,
     * `:hover`. Undefined ⇒ no UI state tracked. */
    readonly uiState?: {
      /** The document's focused element (`:focus`). */
      readonly focus?: NodeId;
      /** `:focus-visible` applies to the focused element. */
      readonly focusVisible?: boolean;
      /** Element currently being pressed (`:active`). */
      readonly active?: NodeId;
      /** Element under the pointer (`:hover` — ancestors match too). */
      readonly hover?: NodeId;
      readonly target?: NodeId | undefined;
    };
    /** Live form-control state (HTML §4.10): per-control values that script
     * or user interaction changed WITHOUT touching attributes — feeds
     * `:checked`, `:indeterminate`, `:placeholder-shown`, `:valid`,
     * `:invalid`, `:in-range`, `:out-of-range`, `:user-valid`,
     * `:user-invalid`. Undefined ⇒ no control state tracked (attrs govern). */
    readonly control?: ReadonlyMap<NodeId, DomControlState>;
    readonly textSelection?: ReadonlyMap<NodeId, { readonly start: number; readonly end: number }> | undefined;
  },
  "DomTree"
>;

export function elementNamespaceOf(node: DomNode): string | null {
  return node.namespaceURI === undefined ? HTML_NAMESPACE : node.namespaceURI;
}

export function isHtmlElement(node: DomNode | undefined): node is DomNode & { kind: "element" } {
  return node?.kind === "element" && elementNamespaceOf(node) === HTML_NAMESPACE;
}

export function isSvgForeignObject(node: DomNode | undefined): node is DomNode & { kind: "element" } {
  return node?.kind === "element" && node.namespaceURI === SVG_NAMESPACE &&
    (node.tag === "foreignObject" || node.tag === "foreignobject");
}

const SVG_GEOMETRY_PROPERTIES = new Map<string, readonly string[]>([
  ["svg", ["x", "y", "width", "height"]],
  ["rect", ["x", "y", "width", "height", "rx", "ry"]],
  ["image", ["x", "y", "width", "height"]],
  ["foreignObject", ["x", "y", "width", "height"]],
  ["foreignobject", ["x", "y", "width", "height"]],
  ["use", ["x", "y", "width", "height"]],
  ["circle", ["cx", "cy", "r"]],
  ["ellipse", ["cx", "cy", "rx", "ry"]],
]);

export const SVG_PRESENTATION_PROPERTIES = ["d", "color", "fill", "stroke", "stroke-width", "fill-opacity", "stroke-opacity",
  "stroke-linecap", "stroke-linejoin", "stroke-miterlimit", "stroke-dasharray", "stroke-dashoffset", "paint-order", "fill-rule",
  "clip-rule", "stop-color", "stop-opacity", "flood-color", "flood-opacity", "lighting-color", "text-anchor", "opacity",
  "display", "visibility", "font-size", "font-family", "font-style", "font-weight", "font-stretch", "letter-spacing", "word-spacing",
  "dominant-baseline", "text-rendering", "shape-rendering", "vector-effect", "marker-start", "marker-mid", "marker-end"] as const;

export function svgGeometryProperties(tag: string): readonly string[] {
  return SVG_GEOMETRY_PROPERTIES.get(tag) ?? [];
}

export function svgGeometryField(name: string): string {
  return name === "x" ? "svgX" : name === "y" ? "svgY" : name;
}

export function domTreeRootOf(dom: DomTree, id: NodeId): NodeId {
  let root = id;
  for (;;) {
    const node = dom.nodes.get(root);
    if (node?.parent == null || node.tag === "#shadow-root") return root;
    root = node.parent;
  }
}

export function* elementsInDomTree(dom: DomTree, root: NodeId): Generator<DomNode> {
  const node = dom.nodes.get(root);
  if (node?.kind === "element") yield node;
  for (const child of node?.children ?? []) yield* elementsInDomTree(dom, child);
}

export function firstElementWithId(dom: DomTree, root: NodeId, id: string): DomNode | undefined {
  if (id === "") return undefined;
  for (const node of elementsInDomTree(dom, root)) if (node.attrs?.get("id") === id) return node;
  return undefined;
}

export type FragmentTarget = NodeId | "top" | null;

const fragmentDecoder = new TextDecoder("utf-8", { ignoreBOM: true });

export function fragmentTarget(dom: DomTree, fragment: string | null): FragmentTarget {
  if (fragment === null) return null;
  if (fragment === "") return "top";
  const decoded = fragment.replace(/(?:%[\da-f]{2})+/gi, (encoded) => {
    const bytes = Uint8Array.from(encoded.slice(1).split("%"), (byte) => Number.parseInt(byte, 16));
    return fragmentDecoder.decode(bytes);
  });
  let rawName: NodeId | undefined;
  let decodedId: NodeId | undefined;
  let decodedName: NodeId | undefined;
  for (const element of elementsInDomTree(dom, dom.root)) {
    const id = element.attrs?.get("id");
    if (id === fragment) return element.id;
    if (id === decoded) decodedId ??= element.id;
    if (isHtmlElement(element) && element.tag === "a") {
      const name = element.attrs?.get("name");
      if (name === fragment) rawName ??= element.id;
      if (name === decoded) decodedName ??= element.id;
    }
  }
  return rawName ?? decodedId ?? decodedName ?? (/^top$/i.test(decoded) ? "top" : null);
}

/** The non-attribute live state of one form control. Every field is
 * optional; an absent field falls back to the markup attribute. */
export interface DomControlState {
  /** `input.checked` / `option.selected` live state (`:checked`). */
  readonly checked?: boolean;
  /** `option.selected` live state (kept separate so an option's `:checked`
   * reflects selectedness while a checkbox's reflects checkedness). */
  readonly selected?: boolean;
  /** `input.indeterminate` (visual-only tri-state, `:indeterminate`). */
  readonly indeterminate?: boolean;
  /** `input.value` / `textarea.value` / `select` live value (validation +
   * `:placeholder-shown`). */
  readonly value?: string;
  readonly selectionStart?: number;
  readonly selectionEnd?: number;
  /** `setCustomValidity(msg)` message — non-empty ⇒ `customError`. */
  readonly customError?: string;
  /** The control has been user-committed (`:user-valid`/`:user-invalid`). */
  readonly touched?: boolean;
}

export function selectOptions(dom: DomTree, root: DomNode, children = root.children): DomNode[] {
  const out: DomNode[] = [];
  const datalist = root.tag === "datalist";
  let inGroup = false;
  if (!datalist && root.tag !== "select") {
    let node: DomNode | undefined = root;
    while (node !== undefined && node.tag !== "select") {
      if (node.tag === "optgroup") inGroup = true;
      node = node.parent === null ? undefined : dom.nodes.get(node.parent);
    }
  }
  const walk = (id: NodeId, grouped: boolean): void => {
    const n = dom.nodes.get(id);
    if (n === undefined) return;
    if (n.tag === "option") {
      out.push(n);
      return;
    }
    if (!datalist && (n.tag === "select" || n.tag === "datalist" || n.tag === "hr" ||
      (grouped && n.tag === "optgroup"))) return;
    for (const c of n.children) walk(c, grouped || n.tag === "optgroup");
  };
  for (const c of children) walk(c, inGroup);
  return out;
}

const inputTypes = new Set([
  "hidden", "text", "search", "tel", "url", "email", "password",
  "date", "month", "week", "time", "datetime-local", "number", "range",
  "color", "file", "checkbox", "radio", "submit", "image", "reset", "button",
]);

export function inputTypeOf(node: DomNode): string {
  const type = (node.attrs?.get("type") ?? "text").toLowerCase().trim();
  return inputTypes.has(type) ? type : "text";
}

export function inputButtonLabelOf(node: DomNode): string | undefined {
  if (!isHtmlElement(node) || node.tag !== "input") return undefined;
  const type = inputTypeOf(node);
  if (type !== "submit" && type !== "reset" && type !== "button") return undefined;
  return node.attrs?.get("value") ?? (type === "submit" ? "Submit" : type === "reset" ? "Reset" : "");
}

export function textControlKind(node: DomNode): "input" | "password" | "textarea" | undefined {
  if (!isHtmlElement(node)) return undefined;
  if (node.tag === "textarea") return "textarea";
  if (node.tag !== "input") return undefined;
  switch (inputTypeOf(node)) {
    case "text":
    case "search":
    case "tel":
    case "url":
    case "email":
    case "number":
      return "input";
    case "password":
      return "password";
    default:
      return undefined;
  }
}

export function textControlValueOf(dom: DomTree, node: DomNode): string {
  const value = dom.control?.get(node.id)?.value;
  if (value !== undefined) return value;
  if (node.tag === "textarea") {
    let text = "";
    for (const id of node.children) {
      const child = dom.nodes.get(id);
      if (child?.kind === "text") text += child.text ?? "";
    }
    return text;
  }
  return node.attrs?.get("value") ?? "";
}

export function optionLabel(dom: DomTree, option: DomNode): string {
  const label = option.attrs?.get("label");
  if (label !== undefined && label !== "") return label;
  const collect = (node: DomNode): string => node.kind === "text"
    ? node.text ?? ""
    : node.tag === "script" ? "" : node.children.map((id) => {
      const child = dom.nodes.get(id);
      return child === undefined ? "" : collect(child);
    }).join("");
  return collect(option).replace(/[\t\n\f\r ]+/g, " ").replace(/^ | $/g, "");
}

export function selectOptionGroup(dom: DomTree, option: DomNode): DomNode | undefined {
  for (let parent = option.parent; parent !== null;) {
    const node = dom.nodes.get(parent);
    if (node === undefined || node.tag === "select" || node.tag === "option" || node.tag === "datalist" || node.tag === "hr") return undefined;
    if (node.tag === "optgroup") return node;
    parent = node.parent;
  }
  return undefined;
}

export function selectOptionDisabled(dom: DomTree, option: DomNode): boolean {
  return option.attrs?.has("disabled") === true || selectOptionGroup(dom, option)?.attrs?.has("disabled") === true;
}

export function selectDisplayOption(dom: DomTree, select: DomNode, options = selectOptions(dom, select)): DomNode | undefined {
  for (let index = options.length - 1; index >= 0; index -= 1) {
    const option = options[index]!;
    if (dom.control?.get(option.id)?.selected ?? option.attrs?.has("selected")) return option;
  }
  if (select.attrs?.has("multiple") === true || Number(select.attrs?.get("size")) > 1) return undefined;
  if (options.some((option) => dom.control?.get(option.id)?.selected !== undefined)) return undefined;
  return options.find((option) => !selectOptionDisabled(dom, option));
}

export function contentLanguageOf(dom: DomTree, node: DomNode | undefined): string | undefined {
  let current = node;
  while (current !== undefined) {
    const language = current.attrs?.get("lang") ?? current.attrs?.get("xml:lang");
    if (language !== undefined) return language.trim() || undefined;
    current = current.parent === null ? undefined : dom.nodes.get(current.parent);
  }
  return undefined;
}

type Positions = { get(id: NodeId): number | undefined };

const positionsByList = new WeakMap<readonly NodeId[], Positions>();

function indexPositions(ids: readonly NodeId[]): Positions {
  const first = ids[0]!;
  const span = ids[ids.length - 1]! - first + 1;
  if (span >= ids.length && span <= ids.length * 8 && span <= 1 << 22 && Number.isSafeInteger(span)) {
    const offsets = ids.length <= 65535 ? new Uint16Array(span) : new Uint32Array(span);
    let i = 0;
    for (; i < ids.length; i++) {
      const offset = ids[i]! - first;
      if (offset < 0 || offset >= span || !Number.isInteger(offset)) break;
      offsets[offset] = i + 1;
    }
    if (i === ids.length) return {
      get(id) {
        const rank = offsets[id - first];
        return rank ? rank - 1 : undefined;
      },
    };
  }
  const table = new Map<NodeId, number>();
  for (let i = 0; i < ids.length; i++) table.set(ids[i]!, i);
  return table;
}

export function nodePositions(ids: readonly NodeId[]): Positions {
  const cached = positionsByList.get(ids);
  if (cached) return cached;
  const first = ids[0] ?? 0;
  const step = ids.length > 1 ? ids[1]! - first : 1;
  let table: Positions | undefined;
  const positions = {
    get(id: NodeId) {
      if (table) return table.get(id);
      const at = (id - first) / step;
      if (Number.isInteger(at) && at >= 0 && at < ids.length && ids[at] === id) return at;
      if (ids.length < 24) {
        const actual = ids.indexOf(id);
        return actual < 0 ? undefined : actual;
      }
      table = indexPositions(ids);
      return table.get(id);
    },
  };
  positionsByList.set(ids, positions);
  return positions;
}

type ElementRanks = { readonly elements: readonly NodeId[]; readonly position: Positions };

const siblingElementIndices = new WeakMap<DomTree["nodes"], WeakMap<readonly NodeId[], ElementRanks>>();

export function elementRanks(dom: DomTree, children: readonly NodeId[]): ElementRanks {
  let indices = siblingElementIndices.get(dom.nodes);
  if (!indices) siblingElementIndices.set(dom.nodes, indices = new WeakMap());
  const cached = indices.get(children);
  if (cached) return cached;
  let filtered: NodeId[] | undefined;
  for (let i = 0; i < children.length; i++) {
    const child = children[i]!;
    if (dom.nodes.get(child)?.kind !== "element") filtered ??= children.slice(0, i);
    else filtered?.push(child);
  }
  const elements = filtered ?? children;
  const ranks = { elements, position: nodePositions(elements) };
  indices.set(children, ranks);
  return ranks;
}

export function countSiblingElements(dom: DomTree, node: DomNode | undefined): { readonly index: number; readonly count: number } {
  if (node?.kind !== "element") return { index: 0, count: 0 };
  if (node.parent === null) return { index: 1, count: 1 };
  const children = dom.nodes.get(node.parent)?.children;
  if (children === undefined) return { index: 0, count: 0 };
  const { elements, position } = elementRanks(dom, children);
  return { index: (position.get(node.id) ?? -1) + 1, count: elements.length };
}

export function htmlAutoDirection(dom: DomTree, node: DomNode): "ltr" | "rtl" | undefined {
  const dir = node.attrs?.get("dir")?.toLowerCase();
  if (dir !== "auto" && (node.tag !== "bdi" || dir === "ltr" || dir === "rtl")) return undefined;
  if (node.tag === "input") {
    return strongTextDirection(dom.control?.get(node.id)?.value ?? node.attrs?.get("value") ?? "") ?? "ltr";
  }
  if (node.tag === "textarea") {
    const value = dom.control?.get(node.id)?.value;
    if (value !== undefined) return strongTextDirection(value) ?? "ltr";
  }
  const stack = [...node.children].reverse();
  while (stack.length !== 0) {
    const child = dom.nodes.get(stack.pop()!);
    if (child === undefined) continue;
    if (child.kind === "text") {
      const found = strongTextDirection(child.text ?? "");
      if (found !== undefined) return found;
      continue;
    }
    if (child.kind !== "element" || child.tag === "bdi" || child.tag === "script" ||
      child.tag === "style" || child.tag === "textarea") continue;
    const childDir = child.attrs?.get("dir")?.toLowerCase();
    if (childDir === "ltr" || childDir === "rtl" || childDir === "auto") continue;
    for (let i = child.children.length - 1; i >= 0; i -= 1) stack.push(child.children[i]!);
  }
  return "ltr";
}

export function localizedCase(text: string, upper: boolean, language: string | undefined): string {
  try {
    return upper ? text.toLocaleUpperCase(language) : text.toLocaleLowerCase(language);
  } catch {
    return upper ? text.toUpperCase() : text.toLowerCase();
  }
}
