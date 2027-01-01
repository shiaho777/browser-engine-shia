/**
 * a11y.ts — RFC 0037: the accessibility tree.
 *
 * Browsers ship a parallel object model to assistive technology: DOM+style+
 * layout → an AX tree of roles/names/states/geometry → a platform bridge
 * (AT-SPI/NSAccessibility/UIA). This module builds the tree honestly from the
 * same computed style + fragment geometry paint uses:
 *
 *  - **Roles**: implicit HTML→ARIA mappings (a[href]→link, h1–h6→heading+level,
 *    nav→navigation, input[type]→checkbox/textbox/…, table family, landmark
 *    elements) with `role=` override honored.
 *  - **Names**: the accName order — `aria-labelledby` (IDREF → labelled text) →
 *    `aria-label` → element semantics (`alt`, `<label for>`/wrapping, `value`
 *    on button inputs) → text subtree.
 *  - **States**: focused/checked/selected/disabled/required/readonly/expanded/
 *    pressed/invalid/busy/level/multiline…, plus `value` for range/text-like
 *    controls.
 *  - **Pruning**: `display:none`/`visibility:hidden|collapse`/`hidden`/
 *    `aria-hidden="true"` and non-rendered subtrees (head/script/style/…)
 *    never enter the tree; whitespace-only text nodes are dropped.
 *  - **Geometry**: each AX node carries its border-box rect in absolute
 *    page coordinates — the same walk paint uses for images.
 *  - **Text**: rendered text nodes appear as `StaticText` children so the
 *    reading order of the tree mirrors the reading order of the page.
 *
 * Platform bridges (AT-SPI over D-Bus, NSAccessibility, UIA) require native
 * IPC — a documented boundary. What ships here is the real tree plus a
 * serializable snapshot + an `AXBridge` seam; {@link jsonAxBridge} is the
 * reference consumer (tree diffs/dumps for automation + tests).
 */
import type { DomNode, DomTree, FragmentTree, NodeId } from "@browser-engine/ir";
import { directlyAssignedNodes, projectRect } from "@browser-engine/ir";
import { controlValueOf } from "@browser-engine/cascade";
import { walkFragmentPositions } from "@browser-engine/layout";

import type { EditFocus } from "./focus-overlay.js";

type StyleOf = (id: NodeId) => Record<string, unknown>;

// ---------------------------------------------------------------------------
// AX node model
// ---------------------------------------------------------------------------

export interface AXGeometry {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface AXRelations {
  /** `aria-owns` targets (AX ids), in attribute order. */
  readonly owns: readonly number[];
  /** `aria-activedescendant` target (AX id). */
  readonly activeDescendant: number | null;
  /** `aria-flowto` targets (AX ids). */
  readonly flowTo: readonly number[];
  /** `aria-controls` targets (AX ids). */
  readonly controls: readonly number[];
  /** `aria-labelledby` targets (AX ids). */
  readonly labelledBy: readonly number[];
  /** `aria-describedby` targets (AX ids). */
  readonly describedBy: readonly number[];
}

/** ARIA live politeness (`aria-live` / role defaults). */
export type AXPoliteness = "off" | "polite" | "assertive";

/** One live-region announcement produced by diffing consecutive AX trees. */
export interface AXAnnouncement {
  /** DOM node that owns the live region. */
  readonly nodeId: NodeId;
  readonly politeness: "polite" | "assertive";
  readonly text: string;
  readonly atomic: boolean;
  readonly relevant: readonly string[];
}

export interface AXNode {
  /** Stable id within this snapshot (post-order serial). */
  readonly id: number;
  /** DOM node this AX node was built from (`null` for synthetic roots). */
  readonly nodeId: NodeId | null;
  readonly role: string;
  readonly name: string;
  readonly description: string;
  readonly value: string | null;
  readonly states: readonly string[];
  readonly geometry: AXGeometry | null;
  readonly children: readonly AXNode[];
  /** ARIA relation targets, resolved to AX ids in the same snapshot. */
  readonly relations: AXRelations;
  /** Supported `AXAction` names (`click`, `focus`, `setValue`). */
  readonly actions: readonly string[];
  /** Associated table header cells (AX ids) for `cell`/`gridcell` nodes. */
  readonly headers: readonly number[];
  /** Live-region politeness; `"off"` for ordinary nodes. */
  readonly live: AXPoliteness;
  readonly atomic: boolean;
  readonly relevant: readonly string[];
}

const NO_RELATIONS: AXRelations = {
  owns: [],
  activeDescendant: null,
  flowTo: [],
  controls: [],
  labelledBy: [],
  describedBy: [],
};
const NO_IDS: readonly number[] = [];
const EMPTY_STRINGS: readonly string[] = Object.freeze([]);
const NO_CHILDREN: readonly AXNode[] = Object.freeze([]);
const quietTrees = new WeakSet<AXNode>();
const relationAttributes = ["aria-activedescendant", "aria-owns", "aria-flowto", "aria-controls", "aria-labelledby", "aria-describedby"];
const DEFAULT_RELEVANT: readonly string[] = ["additions", "text"];

// ---------------------------------------------------------------------------
// Roles
// ---------------------------------------------------------------------------

/** Valid ARIA tokens for `role=` — unknown tokens fall through to implicit. */
const ARIA_ROLES = new Set([
  "alert", "alertdialog", "application", "article", "banner", "button",
  "cell", "checkbox", "columnheader", "combobox", "complementary",
  "contentinfo", "definition", "dialog", "directory", "document", "feed",
  "figure", "form", "grid", "gridcell", "group", "heading", "img", "link",
  "list", "listbox", "listitem", "log", "main", "marquee", "math", "menu",
  "menubar", "menuitem", "menuitemcheckbox", "menuitemradio", "navigation",
  "none", "note", "option", "presentation", "progressbar", "radio",
  "radiogroup", "region", "row", "rowgroup", "rowheader", "scrollbar",
  "search", "searchbox", "separator", "slider", "spinbutton", "status",
  "switch", "tab", "table", "tablist", "tabpanel", "term", "textbox",
  "timer", "toolbar", "tooltip", "tree", "treegrid", "treeitem",
]);

const INPUT_ROLES: Record<string, string> = {
  button: "button", checkbox: "checkbox", image: "button", radio: "radio",
  range: "slider", reset: "button", submit: "button",
  email: "textbox", number: "spinbutton", password: "textbox",
  search: "searchbox", tel: "textbox", text: "textbox", url: "textbox",
};

const TAG_ROLES: Record<string, string> = {
  article: "article", aside: "complementary", blockquote: "blockquote",
  button: "button", dd: "definition", details: "group", dialog: "dialog",
  dl: "list", dt: "term", fieldset: "group", figcaption: "caption",
  figure: "figure", footer: "contentinfo", form: "form", header: "banner",
  hr: "separator", img: "img", li: "listitem", main: "main", math: "math",
  meter: "meter", nav: "navigation", ol: "list", optgroup: "group",
  option: "option", output: "status", pre: "generic", progress: "progressbar",
  p: "paragraph", section: "generic", select: "listbox", summary: "button", table: "table",
  tbody: "rowgroup", td: "cell", textarea: "textbox", tfoot: "rowgroup",
  th: "columnheader", thead: "rowgroup", tr: "row", ul: "list",
};

/** Elements that never produce AX nodes (non-rendered machinery). */
const PRUNE_TAGS = new Set([
  "area", "base", "br", "col", "colgroup", "datalist", "embed", "head",
  "link", "map", "meta", "noscript", "param", "picture", "script",
  "source", "style", "template", "title", "track", "wbr",
]);

/** `role="none"/"presentation"` strips semantics but keeps descendants. */
const SEMANTIC_ERASERS = new Set(["none", "presentation"]);

function implicitRole(node: DomNode, dom: DomTree): string | null {
  const tag = node.tag ?? "";
  const attrs = node.attrs;
  switch (tag) {
    case "a":
    case "area":
      return attrs?.get("href") !== undefined ? "link" : "generic";
    case "input": {
      const t = (attrs?.get("type") ?? "text").toLowerCase();
      return INPUT_ROLES[t] ?? "textbox";
    }
    case "img":
      // Per ARIA-in-HTML: empty alt is presentation; absent/any alt is img.
      return attrs?.get("alt") === "" ? "none" : "img";
    case "select":
      return (Number(attrs?.get("size") ?? "1") > 1 || attrs?.has("multiple")) ? "listbox" : "combobox";
    case "header":
      // banner only at top level — inside article/section/etc it's generic.
      return isTopLevelBanner(node, dom) ? "banner" : "generic";
    case "footer":
      return isTopLevelBanner(node, dom) ? "contentinfo" : "generic";
    case "h1":
    case "h2":
    case "h3":
    case "h4":
    case "h5":
    case "h6":
      return "heading";
    default:
      return TAG_ROLES[tag] ?? null;
  }
}

function isTopLevelBanner(node: DomNode, dom: DomTree): boolean {
  let p = node.parent;
  while (p !== null && p !== undefined) {
    const n = dom.nodes.get(p);
    if (n === undefined) break;
    if (["article", "aside", "main", "nav", "section"].includes(n.tag ?? "")) return false;
    p = n.parent;
  }
  return true;
}

function roleOf(node: DomNode, dom: DomTree): string | null {
  const explicit = (node.attrs?.get("role") ?? "").trim().toLowerCase().split(/\s+/u)[0] ?? "";
  if (explicit !== "" && ARIA_ROLES.has(explicit)) return explicit;
  return implicitRole(node, dom);
}

// ---------------------------------------------------------------------------
// Name computation (accName-lite: IDREFs → aria-label → element → subtree)
// ---------------------------------------------------------------------------

/** ARIA "name from content" roles — only these take subtree text as name. */
const NAME_FROM_CONTENT = new Set([
  "button", "caption", "cell", "checkbox", "columnheader", "definition",
  "gridcell", "heading", "link", "listitem", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "paragraph", "radio", "rowheader", "switch",
  "tab", "term", "tooltip", "treeitem",
]);

function elementText(dom: DomTree, id: NodeId, styleOf: StyleOf | null): string {
  const out: string[] = [];
  const visit = (nid: NodeId): void => {
    const n = dom.nodes.get(nid);
    if (n === undefined) return;
    if (n.kind === "text") {
      out.push(n.text ?? "");
      return;
    }
    if (n.kind !== "element") return;
    if (!isRendered(n, styleOf)) return;
    // ACCNAME §2F: generated `::before`/`::after` content participates in the
    // name-from-content computation (it is rendered text, just not a DOM child).
    const st = styleOf?.(nid);
    const before = st?.["beforeContent"];
    if (typeof before === "string" && before !== "none" && before !== "normal") out.push(before);
    for (const c of contentChildren(dom, n)) visit(c);
    const after = st?.["afterContent"];
    if (typeof after === "string" && after !== "none" && after !== "normal") out.push(after);
  };
  visit(id);
  return out.join("").replace(/\s+/gu, " ").trim();
}

/**
 * Children in the FLATTENED tree (HTML §4.13.6): a shadow host exposes its
 * shadow tree; a `<slot>` exposes its assigned light children (fallback when
 * none). The AX tree must follow this order, not raw DOM order.
 */
function contentChildren(dom: DomTree, node: DomNode): readonly NodeId[] {
  if (node.shadow !== undefined) {
    return dom.nodes.get(node.shadow)?.children ?? [];
  }
  if (node.tag === "slot") {
    const assigned = directlyAssignedNodes(dom, node.id);
    if (assigned.length > 0) return assigned;
  }
  return node.children;
}

function labelledByText(dom: DomTree, ids: string, styleOf: StyleOf | null): string {
  const parts: string[] = [];
  for (const ref of ids.trim().split(/\s+/u)) {
    const target = findById(dom, ref);
    if (target !== undefined) parts.push(elementText(dom, target, styleOf));
  }
  return parts.join(" ").trim();
}

function findById(dom: DomTree, wanted: string): NodeId | undefined {
  for (const [id, n] of dom.nodes) {
    if (n.kind === "element" && n.attrs?.get("id") === wanted) return id;
  }
  return undefined;
}

/** `aria-describedby` → its referenced text, then `aria-description`/`title`. */
function descriptionOf(dom: DomTree, node: DomNode, styleOf: StyleOf | null): string {
  const attrs = node.attrs;
  const by = attrs?.get("aria-describedby");
  if (by !== undefined && by.trim() !== "") {
    const t = labelledByText(dom, by, styleOf);
    if (t !== "") return t;
  }
  return (attrs?.get("aria-description") ?? attrs?.get("title") ?? "").trim();
}

/** `<label for=id>` or an ancestor-wrapping label → its text. */
function labelTextFor(dom: DomTree, node: DomNode, id: NodeId, styleOf: StyleOf | null): string | null {
  const myId = node.attrs?.get("id");
  if (myId !== undefined) {
    for (const [lid, n] of dom.nodes) {
      if (n.kind === "element" && n.tag === "label" && n.attrs?.get("for") === myId) {
        return elementText(dom, lid, styleOf);
      }
    }
  }
  let p = node.parent;
  while (p !== null && p !== undefined) {
    const n = dom.nodes.get(p);
    if (n === undefined || n.kind !== "element") break;
    if (n.tag === "label") {
      const t = elementText(dom, p, styleOf);
      return t === "" ? null : t;
    }
    p = n.parent;
    void id;
  }
  return null;
}

function accessibleName(dom: DomTree, node: DomNode, id: NodeId, role: string | null, styleOf: StyleOf | null): string {
  const attrs = node.attrs;
  const by = attrs?.get("aria-labelledby");
  if (by !== undefined && by.trim() !== "") {
    const t = labelledByText(dom, by, styleOf);
    if (t !== "") return t;
  }
  const label = attrs?.get("aria-label");
  if (label !== undefined && label.trim() !== "") return label.trim();
  switch (node.tag) {
    case "img":
      return (attrs?.get("alt") ?? attrs?.get("title") ?? "").trim();
    case "input": {
      const type = (attrs?.get("type") ?? "text").toLowerCase();
      if (type === "submit" || type === "reset" || type === "button" || type === "image") {
        const v = (attrs?.get("value") ?? "").trim();
        if (v !== "") return v;
        return type === "submit" ? "Submit" : type === "reset" ? "Reset" : "";
      }
      return labelTextFor(dom, node, id, styleOf) ?? (attrs?.get("placeholder") ?? "").trim();
    }
    case "textarea":
      return labelTextFor(dom, node, id, styleOf) ?? (attrs?.get("placeholder") ?? "").trim();
    case "select":
      return labelTextFor(dom, node, id, styleOf) ?? "";
    case "fieldset": {
      // name = first <legend> child text.
      for (const c of node.children) {
        const cn = dom.nodes.get(c);
        if (cn?.kind === "element" && cn.tag === "legend") return elementText(dom, c, styleOf);
      }
      return elementText(dom, id, styleOf);
    }
    case "iframe":
      return (attrs?.get("title") ?? "").trim();
    default:
      break;
  }
  // Only name-from-content roles take subtree text (links, headings,
  // buttons, listitems, cells…); landmarks/forms/regions stay unnamed unless
  // explicitly labelled.
  if (role !== null && NAME_FROM_CONTENT.has(role)) {
    return elementText(dom, id, styleOf);
  }
  return "";
}

// ---------------------------------------------------------------------------
// States & value
// ---------------------------------------------------------------------------

function truthy(v: string | undefined): boolean {
  return v !== undefined && v !== "false";
}

function statesOf(dom: DomTree, node: DomNode, id: NodeId, role: string | null, focus: EditFocus | null): string[] {
  const attrs = node.attrs;
  const out: string[] = [];
  const aria = (k: string): string | undefined => attrs?.get(`aria-${k}`);
  const t = node.tag;
  void dom;
  if (focus !== null && focus.nodeId === id) out.push("focused");
  if (attrs?.has("disabled") || truthy(aria("disabled"))) out.push("disabled");
  if (t === "input" && ["checkbox", "radio"].includes((attrs?.get("type") ?? "").toLowerCase())) {
    out.push(attrs?.has("checked") || aria("checked") === "true" ? "checked" : "unchecked");
  } else if (aria("checked") !== undefined) {
    out.push(aria("checked") === "true" ? "checked" : "unchecked");
  }
  if (aria("expanded") !== undefined) out.push(aria("expanded") === "true" ? "expanded" : "collapsed");
  if (aria("pressed") !== undefined) out.push(aria("pressed") === "true" ? "pressed" : "not pressed");
  if (aria("selected") !== undefined) out.push(aria("selected") === "true" ? "selected" : "not selected");
  if (t === "option" && attrs?.has("selected")) out.push("selected");
  if (attrs?.has("required") || truthy(aria("required"))) out.push("required");
  if (attrs?.has("readonly") || truthy(aria("readonly"))) out.push("readonly");
  if (aria("invalid") !== undefined && aria("invalid") !== "false") out.push("invalid");
  if (truthy(aria("busy"))) out.push("busy");
  if (truthy(aria("modal"))) out.push("modal");
  if (aria("multiline") === "true" || t === "textarea") out.push("multiline");
  if (attrs?.has("multiple") || aria("multiselectable") === "true") out.push("multiselectable");
  const live = liveOf(node, role);
  if (live !== "off") out.push(`live:${live}`);
  if (aria("haspopup") !== undefined && aria("haspopup") !== "false") out.push("haspopup");
  if (role === "heading") {
    const lvl = (node.tag ?? "").match(/^h([1-6])$/u)?.[1] ?? aria("level") ?? "2";
    out.push(`level:${lvl}`);
  } else if (aria("level") !== undefined) {
    out.push(`level:${aria("level")}`);
  }
  if (aria("current") !== undefined && aria("current") !== "false") out.push("current");
  if (t === "details") out.push(attrs?.has("open") ? "expanded" : "collapsed");
  if (t === "a" && attrs?.has("href")) out.push("linked");
  if (t === "select") out.push("focusable");
  if (t === "input" || t === "textarea" || t === "button") out.push("focusable");
  return out.length < 2 ? out : [...new Set(out)];
}


function valueOf(dom: DomTree, node: DomNode, role: string | null): string | null {
  const attrs = node.attrs;
  if (attrs?.has("aria-valuetext")) return attrs.get("aria-valuetext") ?? null;
  if (attrs?.has("aria-valuenow")) return attrs.get("aria-valuenow") ?? null;
  if (node.tag === "input") {
    const t = (attrs?.get("type") ?? "text").toLowerCase();
    if (["checkbox", "radio", "submit", "reset", "button", "image"].includes(t)) return null;
    return controlValueOf(dom, node);
  }
  // The AX value is the LIVE control value — script edits and user typing
  // (the session's control-state override) must reach the tree, not the
  // attribute seed.
  if (node.tag === "textarea" || node.tag === "select") return controlValueOf(dom, node);
  if (node.tag === "progress" || node.tag === "meter") return attrs?.get("value") ?? null;
  if (role === "slider" || role === "spinbutton") return attrs?.get("value") ?? null;
  return null;
}

// ---------------------------------------------------------------------------
// Geometry
// ---------------------------------------------------------------------------

interface AxExtents {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

function fragmentExtents(tree: FragmentTree): ReadonlyMap<NodeId, AxExtents> {
  const byNode = new Map<NodeId, AxExtents>();
  walkFragmentPositions(tree, (fragment, originX, originY, _id, matrix) => {
    const box = matrix === undefined ? fragment.box.borderBox : projectRect(fragment.box.borderBox, originX, originY, matrix);
    const left = (matrix === undefined ? originX : 0) + box.x;
    const top = (matrix === undefined ? originY : 0) + box.y;
    const right = left + box.width;
    const bottom = top + box.height;
    const extent = byNode.get(fragment.node);
    if (extent === undefined) {
      byNode.set(fragment.node, { left, top, right, bottom });
      return;
    }
    extent.left = Math.min(extent.left, left);
    extent.top = Math.min(extent.top, top);
    extent.right = Math.max(extent.right, right);
    extent.bottom = Math.max(extent.bottom, bottom);
  }, { includeScrollOffsets: false });
  return byNode;
}

// ---------------------------------------------------------------------------
// Tree construction
// ---------------------------------------------------------------------------

export interface AxTreeOptions {
  readonly focus?: EditFocus | null;
}

/** Whether a node renders (has fragments or is a text in a rendered line). */
function isRendered(node: DomNode, styleOf: StyleOf | null): boolean {
  if (node.kind !== "element") return true;
  if (node.attrs?.has("hidden")) return false;
  if (node.attrs?.get("aria-hidden") === "true") return false;
  if (PRUNE_TAGS.has(node.tag ?? "")) return false;
  if (styleOf !== null) {
    const st = styleOf(node.id);
    const disp = typeof st["display"] === "string" ? st["display"] : "";
    if (disp === "none") return false;
    const vis = typeof st["visibility"] === "string" ? st["visibility"] : "";
    if (vis === "hidden" || vis === "collapse") return false;
  }
  return true;
}

const normalStyle = Object.freeze({});
const hiddenStyle = Object.freeze({ display: "none" });

function deferredTree(root: NodeId, nodes: DomNode[], control: DomTree["control"],
  styles: Map<NodeId, Record<string, unknown>>, focus: EditFocus | null) {
  const trees = new WeakMap<FragmentTree, AXNode | null>();
  return (fragments: FragmentTree) => {
    const cached = trees.get(fragments);
    if (cached !== undefined) return cached;
    const index = new Map<NodeId, DomNode>();
    for (const node of nodes) index.set(node.id, node);
    const dom = { root, nodes: index, ...(control ? { control } : {}) } as unknown as DomTree;
    const tree = buildAxTree(dom, id => styles.get(id) ?? normalStyle, fragments, { focus });
    trees.set(fragments, tree);
    return tree;
  };
}

function quietSnapshot(dom: DomTree, styleOf: StyleOf, focus: EditFocus | null) {
  if (dom.nodes.size < 64) return;
  const nodes: DomNode[] = [];
  for (const node of dom.nodes.values()) {
    if (node.kind === "element" && (node.shadow !== undefined || node.tag === "slot" || node.tag === "label" ||
        node.tag === "output" || node.attrs?.has("aria-live") || node.attrs?.has("aria-labelledby") ||
        node.attrs?.has("aria-describedby") || node.attrs?.has("role") && liveOf(node, roleOf(node, dom)) !== "off")) return;
    nodes.push(node);
  }
  const styles = new Map<NodeId, Record<string, unknown>>();
  const capture = (id: NodeId): void => {
    const node = dom.nodes.get(id);
    if (!node || node.kind !== "element" && node.kind !== "document") return;
    if (node.kind === "element") {
      if (!isRendered(node, null)) return;
      const style = styleOf(id);
      if (style["display"] === "none" || style["visibility"] === "hidden" || style["visibility"] === "collapse") {
        styles.set(id, hiddenStyle);
        return;
      }
      const beforeContent = style["beforeContent"], afterContent = style["afterContent"];
      if (beforeContent !== undefined || afterContent !== undefined) styles.set(id, { beforeContent, afterContent });
    }
    for (const child of node.children) capture(child);
  };
  capture(dom.root);
  return deferredTree(dom.root, nodes, dom.control, styles, focus);
}

export function frameAccessibility(dom: DomTree, styleOf: StyleOf, fragments: FragmentTree, focus: EditFocus | null,
  previous?: { readonly axTree?: AXNode | null }) {
  const deferred = quietSnapshot(dom, styleOf, focus);
  if (deferred) return { read: deferred, announcements: [] };
  const tree = buildAxTree(dom, styleOf, fragments, { focus });
  const announcements = tree && !quietTrees.has(tree) ? diffAxAnnouncements(previous?.axTree ?? null, tree) : [];
  return { read: () => tree, announcements };
}

let axSerial = 0;

// ---------------------------------------------------------------------------
// ARIA relations, live regions, table headers, actions (RFC 0037 §lifecycle)
// ---------------------------------------------------------------------------

type MutableAXNode = {
  -readonly [K in keyof AXNode]: AXNode[K] extends readonly AXNode[] ? AXNode[] : AXNode[K];
};

function idRefList(attrs: ReadonlyMap<string, string> | undefined, name: string): string[] {
  const raw = attrs?.get(name);
  if (raw === undefined) return [];
  return raw.trim().split(/\s+/u).filter((s) => s !== "");
}

const LIVE_ROLES: Record<string, AXPoliteness> = {
  alert: "assertive",
  status: "polite",
  log: "polite",
  marquee: "off",
  timer: "off",
};

function liveOf(node: DomNode, role: string | null): AXPoliteness {
  const explicit = node.attrs?.get("aria-live")?.trim().toLowerCase();
  if (explicit === "polite" || explicit === "assertive" || explicit === "off") return explicit;
  return role !== null ? (LIVE_ROLES[role] ?? "off") : "off";
}

function relevantOf(node: DomNode): readonly string[] {
  const raw = node.attrs?.get("aria-relevant");
  if (raw === undefined) return DEFAULT_RELEVANT;
  const tokens = raw.trim().toLowerCase().split(/\s+/u).filter((s) =>
    ["additions", "removals", "text", "all"].includes(s),
  );
  return tokens.length > 0 ? tokens : DEFAULT_RELEVANT;
}

const CLICK_ROLES = new Set([
  "button", "checkbox", "gridcell", "link", "menuitem", "menuitemcheckbox",
  "menuitemradio", "option", "radio", "switch", "tab", "treeitem",
]);
const VALUE_ROLES = new Set([
  "checkbox", "combobox", "radio", "searchbox", "slider", "spinbutton",
  "switch", "textbox",
]);

function actionsOf(node: DomNode, role: string | null, states: readonly string[]): readonly string[] {
  if (!states.length && (role === null || !CLICK_ROLES.has(role) && !VALUE_ROLES.has(role))) return EMPTY_STRINGS;
  const out: string[] = [];
  if (role !== null && (CLICK_ROLES.has(role) || (node.tag === "summary" && role === "button"))) {
    out.push("click");
  }
  if (states.includes("focusable")) out.push("focus");
  if (role !== null && VALUE_ROLES.has(role)) out.push("setValue");
  return out;
}

interface GridPlacement {
  readonly nodeId: NodeId;
  readonly row: number;
  readonly col: number;
  readonly rowSpan: number;
  readonly colSpan: number;
  readonly header: boolean;
  readonly scope: "row" | "col" | "both" | null;
}

/** Nearest `<table>` ancestor of `id` (inclusive). */
function tableAncestor(dom: DomTree, id: NodeId): NodeId | null {
  let cur: NodeId | null = id;
  while (cur !== null) {
    const n = dom.nodes.get(cur);
    if (n === undefined) return null;
    if (n.kind === "element" && n.tag === "table") return cur;
    cur = n.parent ?? null;
  }
  return null;
}

/**
 * Lay out a table's rows/cells into a row/col grid (rowSpan/colSpan
 * occupancy). Header association then reads this grid — no geometry needed,
 * so it works before layout too.
 */
function tableGrid(dom: DomTree, tableId: NodeId, cache: Map<NodeId, GridPlacement[]>): GridPlacement[] {
  const hit = cache.get(tableId);
  if (hit !== undefined) return hit;
  const rows: NodeId[] = [];
  const walkRows = (ids: readonly NodeId[]): void => {
    for (const id of ids) {
      const n = dom.nodes.get(id);
      if (n === undefined || n.kind !== "element") continue;
      if (n.tag === "tr") {
        rows.push(id);
        continue;
      }
      if (n.tag === "table") continue; // nested table owns its own grid
      walkRows(n.children);
    }
  };
  const table = dom.nodes.get(tableId);
  if (table !== undefined) walkRows(table.children);

  const out: GridPlacement[] = [];
  const occupied = new Set<string>();
  rows.forEach((rowId, r) => {
    const row = dom.nodes.get(rowId);
    if (row === undefined) return;
    let c = 0;
    for (const cellId of row.children) {
      const cell = dom.nodes.get(cellId);
      if (cell === undefined || cell.kind !== "element") continue;
      if (cell.tag !== "td" && cell.tag !== "th") continue;
      while (occupied.has(`${r},${c}`)) c += 1;
      const span = (k: string): number => {
        const v = Number(cell.attrs?.get(k) ?? "1");
        return Number.isFinite(v) ? Math.max(1, Math.min(1000, Math.trunc(v))) : 1;
      };
      const colSpan = span("colspan");
      const rowSpan = span("rowspan");
      for (let rr = r; rr < r + rowSpan; rr += 1) {
        for (let cc = c; cc < c + colSpan; cc += 1) occupied.add(`${rr},${cc}`);
      }
      const scopeRaw = cell.attrs?.get("scope")?.trim().toLowerCase();
      const scope =
        scopeRaw === "row" || scopeRaw === "col" || scopeRaw === "both" ? scopeRaw : null;
      out.push({
        nodeId: cellId,
        row: r,
        col: c,
        rowSpan,
        colSpan,
        header: cell.tag === "th",
        scope,
      });
      c += colSpan;
    }
  });
  cache.set(tableId, out);
  return out;
}

/** Header-cell DOM ids for a `td`/`th` (`headers=` wins over grid inference). */
function headerIdsFor(dom: DomTree, id: NodeId, cache: Map<NodeId, GridPlacement[]>): NodeId[] {
  const node = dom.nodes.get(id);
  if (node === undefined) return [];
  const explicit = idRefList(node.attrs, "headers");
  if (explicit.length > 0) {
    const out: NodeId[] = [];
    for (const ref of explicit) {
      const target = findById(dom, ref);
      if (target !== undefined) out.push(target);
    }
    return out;
  }
  const tableId = tableAncestor(dom, id);
  if (tableId === null) return [];
  const grid = tableGrid(dom, tableId, cache);
  const self = grid.find((g) => g.nodeId === id);
  if (self === undefined) return [];
  const out: NodeId[] = [];
  for (const h of grid) {
    if (!h.header || h.nodeId === id) continue;
    const colOverlap = h.col < self.col + self.colSpan && self.col < h.col + h.colSpan;
    const rowOverlap = h.row < self.row + self.rowSpan && self.row < h.row + h.rowSpan;
    const colHeader = h.scope === "col" || h.scope === "both" || (h.scope === null && h.row === 0);
    const rowHeader = h.scope === "row" || h.scope === "both" || (h.scope === null && h.col === 0);
    // A column header must be above (or the first row); a row header must
    // be to the left (or the first column).
    if (colHeader && colOverlap && h.row <= self.row) out.push(h.nodeId);
    else if (rowHeader && rowOverlap && h.col <= self.col) out.push(h.nodeId);
  }
  return [...new Set(out)];
}

/** Resolve IDREF relations to AX ids and apply `aria-owns` reparenting. */
function resolveRelations(
  dom: DomTree,
  root: AXNode,
  byDom: Map<NodeId, AXNode>,
  idToAx: Map<string, AXNode>,
  gridCache: Map<NodeId, GridPlacement[]>,
): void {
  const parentOf = new Map<AXNode, AXNode>();
  const collectParents = (n: AXNode, p: AXNode | null): void => {
    if (p !== null) parentOf.set(n, p);
    for (const c of n.children) collectParents(c, n);
  };
  collectParents(root, null);

  const axIds = (refs: readonly string[]): number[] => {
    const out: number[] = [];
    for (const ref of refs) {
      const target = idToAx.get(ref);
      if (target !== undefined) out.push(target.id);
    }
    return [...new Set(out)];
  };

  const nodes: AXNode[] = [];
  const walk = (n: AXNode): void => {
    nodes.push(n);
    for (const c of n.children) walk(c);
  };
  walk(root);

  for (const n of nodes) {
    if (n.nodeId === null) continue;
    const el = dom.nodes.get(n.nodeId);
    if (el === undefined || el.kind !== "element") continue;
    const attrs = el.attrs;
    if (attrs?.size && relationAttributes.some(key => attrs.has(key))) {
      const active = (attrs?.get("aria-activedescendant") ?? "").trim();
      const activeTarget = active !== "" ? idToAx.get(active) : undefined;
      const rel: AXRelations = {
        owns: axIds(idRefList(attrs, "aria-owns")),
        activeDescendant: activeTarget !== undefined ? activeTarget.id : null,
        flowTo: axIds(idRefList(attrs, "aria-flowto")),
        controls: axIds(idRefList(attrs, "aria-controls")),
        labelledBy: axIds(idRefList(attrs, "aria-labelledby")),
        describedBy: axIds(idRefList(attrs, "aria-describedby")),
      };
      (n as MutableAXNode).relations = rel;
    }

    // Table header association for data cells.
    const targetRole = n.role;
    if (targetRole === "cell" || targetRole === "gridcell") {
      const hIds: number[] = [];
      for (const hid of headerIdsFor(dom, n.nodeId, gridCache)) {
        const h = byDom.get(hid);
        if (h !== undefined) hIds.push(h.id);
      }
      (n as MutableAXNode).headers = [...new Set(hIds)];
    }

    // aria-owns — owned nodes become children of the owner (moving them out
    // of their natural parent). Cycles and already-parented targets are
    // ignored; duplicate ownership keeps the first owner.
    if (!n.relations.owns.length) continue;
    const owned = idRefList(attrs, "aria-owns");
    for (const ref of owned) {
      const target = idToAx.get(ref);
      if (target === undefined || target === n) continue;
      // Cycle guard: target is an ancestor of the owner?
      let p = parentOf.get(n);
      let cycle = false;
      while (p !== undefined) {
        if (p === target) {
          cycle = true;
          break;
        }
        p = parentOf.get(p);
      }
      if (cycle) continue;
      if (parentOf.get(target) === n) continue;
      const oldParent = parentOf.get(target);
      if (oldParent === undefined) continue; // root cannot be owned
      // First owner wins over a later aria-owns claim.
      const currentOwner = nodes.find((x) => x.relations.owns.includes(target.id));
      if (currentOwner !== undefined && currentOwner !== n) continue;
      const siblings = (oldParent as MutableAXNode).children;
      const idx = siblings.indexOf(target);
      if (idx >= 0) siblings.splice(idx, 1);
      (n as MutableAXNode).children.push(target);
      parentOf.set(target, n);
    }
  }
}

// ---------------------------------------------------------------------------
// Live-region announcements
// ---------------------------------------------------------------------------

function axText(node: AXNode): string {
  const parts: string[] = [];
  const walk = (n: AXNode): void => {
    if (n.role === "StaticText") {
      if (n.name !== "") parts.push(n.name);
      return;
    }
    if (n.value !== null && n.value !== "") parts.push(n.value);
    for (const c of n.children) walk(c);
  };
  walk(node);
  return parts.join(" ").trim();
}

/** Text of StaticText nodes that are new or changed versus `before`. */
function changedText(before: AXNode, after: AXNode): string {
  const prevByNode = new Map<NodeId, string>();
  const collect = (n: AXNode): void => {
    if (n.nodeId !== null && n.role === "StaticText") prevByNode.set(n.nodeId, n.name);
    for (const c of n.children) collect(c);
  };
  collect(before);
  const parts: string[] = [];
  const diff = (n: AXNode): void => {
    if (n.role === "StaticText" && n.nodeId !== null) {
      if (n.name !== "" && prevByNode.get(n.nodeId) !== n.name) parts.push(n.name);
      return;
    }
    for (const c of n.children) diff(c);
  };
  diff(after);
  return parts.join(" ").trim();
}

/**
 * Diff consecutive AX trees for live-region changes. `atomic` regions
 * announce their whole text; non-atomic regions announce only added/changed
 * StaticText runs (falling back to the whole text when structure changed
 * without a comparable text node). The queue is ordered by tree walk.
 */
export function diffAxAnnouncements(prev: AXNode | null, next: AXNode | null): AXAnnouncement[] {
  // First render (no previous tree) is not a live-region CHANGE — static
  // markup present at load is not an "addition" event.
  if (prev === null || next === null || quietTrees.has(next)) return [];
  const prevByNode = new Map<NodeId, AXNode>();
  const collect = (n: AXNode): void => {
    if (n.nodeId !== null) prevByNode.set(n.nodeId, n);
    for (const c of n.children) collect(c);
  };
  collect(prev);

  const out: AXAnnouncement[] = [];
  const walk = (n: AXNode): void => {
    if (n.live !== "off") {
      const before = n.nodeId !== null ? prevByNode.get(n.nodeId) : undefined;
      const afterText = axText(n);
      const beforeText = before !== undefined ? axText(before) : "";
      if (afterText !== "" && afterText !== beforeText) {
        const onlyChanged = before !== undefined && !n.atomic ? changedText(before, n) : "";
        out.push({
          nodeId: n.nodeId as NodeId,
          politeness: n.live,
          text: onlyChanged !== "" ? onlyChanged : afterText,
          atomic: n.atomic,
          relevant: n.relevant,
        });
      }
    }
    for (const c of n.children) walk(c);
  };
  walk(next);
  return out;
}

/**
 * Build the AX tree for a rendered document. `styleOf` may be null — in that
 * case visibility pruning falls back to attrs/fragments only.
 */
export function buildAxTree(
  dom: DomTree,
  styleOf: StyleOf | null,
  fragmentTree: FragmentTree,
  options: AxTreeOptions = {},
): AXNode | null {
  const extents = fragmentExtents(fragmentTree);
  const geometryOf = (id: NodeId): AXGeometry | null => {
    const bounds = extents.get(id);
    if (bounds === undefined || !Number.isFinite(bounds.left)) return null;
    return {
      x: bounds.left, y: bounds.top,
      width: bounds.right - bounds.left, height: bounds.bottom - bounds.top,
    };
  };
  const focus = options.focus ?? null;
  axSerial = 0;
  let hasLive = false;
  let needsRelations = false;

  const build = (id: NodeId): AXNode | null => {
    const node = dom.nodes.get(id);
    if (node === undefined) return null;
    if (node.kind === "text") {
      const t = (node.text ?? "").trim();
      if (t === "") return null;
      const self: AXNode = {
        id: axSerial++, nodeId: id, role: "StaticText", name: t,
        description: "", value: null, states: EMPTY_STRINGS,
        geometry: geometryOf(id), children: NO_CHILDREN,
        relations: NO_RELATIONS, actions: EMPTY_STRINGS, headers: NO_IDS,
        live: "off", atomic: false, relevant: DEFAULT_RELEVANT,
      };
      return self;
    }
    if (node.kind === "document") {
      // The document root anchors the tree: role=document, name=<title>.
      const kids: AXNode[] = [];
      for (const c of contentChildren(dom, node)) {
        const k = build(c);
        if (k !== null) kids.push(k);
      }
      const self: AXNode = {
        id: axSerial++, nodeId: id, role: "document", name: documentName(dom),
        description: "", value: null, states: EMPTY_STRINGS,
        geometry: null, children: kids,
        relations: NO_RELATIONS, actions: EMPTY_STRINGS, headers: NO_IDS,
        live: "off", atomic: false, relevant: DEFAULT_RELEVANT,
      };
      return self;
    }
    if (node.kind !== "element") return null;
    if (!isRendered(node, styleOf)) return null;

    const role = roleOf(node, dom);
    const kids: AXNode[] = [];
    for (const c of contentChildren(dom, node)) {
      const k = build(c);
      if (k !== null) kids.push(k);
    }

    // `role="none"/"presentation"` and unroled containers still appear as
    // `generic` (Chrome's genericContainer) — children are never promoted out
    // of order. The <html> root anchors the tree as `document` + page title.
    const effRole = role === null || SEMANTIC_ERASERS.has(role) ? "generic" : role;
    const states = statesOf(dom, node, id, effRole, focus);
    const live = liveOf(node, effRole);
    if (live !== "off") hasLive = true;
    if (!needsRelations && (effRole === "cell" || effRole === "gridcell" ||
        node.attrs?.size && relationAttributes.some(key => node.attrs!.has(key)))) needsRelations = true;
    const self: AXNode = {
      id: axSerial++, nodeId: id,
      role: effRole,
      name: accessibleName(dom, node, id, role, styleOf),
      description: descriptionOf(dom, node, styleOf),
      value: valueOf(dom, node, role),
      states: states.length ? states : EMPTY_STRINGS,
      geometry: geometryOf(id),
      children: kids,
      relations: NO_RELATIONS,
      actions: actionsOf(node, effRole, states),
      headers: NO_IDS,
      live,
      atomic: node.attrs?.get("aria-atomic") === "true",
      relevant: relevantOf(node),
    };
    return self;
  };

  const root = build(dom.root);
  if (root && !hasLive) quietTrees.add(root);
  if (root !== null && needsRelations) {
    const byDom = new Map<NodeId, AXNode>();
    const index = (n: AXNode): void => {
      for (const child of n.children) index(child);
      if (n.nodeId !== null) byDom.set(n.nodeId, n);
    };
    index(root);
    const idToAx = new Map<string, AXNode>();
    for (const [nid, ax] of byDom) {
      const elId = dom.nodes.get(nid)?.attrs?.get("id");
      if (elId !== undefined && !idToAx.has(elId)) idToAx.set(elId, ax);
    }
    resolveRelations(dom, root, byDom, idToAx, new Map());
  }
  return root;
}

// ---------------------------------------------------------------------------
// AXAction
// ---------------------------------------------------------------------------

/** Host callbacks an AX consumer supplies for `axPerform`. */
export interface AXActionContext {
  readonly click?: (nodeId: NodeId) => void;
  readonly focus?: (nodeId: NodeId) => void;
  readonly setValue?: (nodeId: NodeId, value: string) => void;
}

/**
 * Dispatch one AX action on a node. Returns false when the node does not
 * advertise the action or the host did not wire the callback. This is the
 * in-process seam — OS AT IPC (AT-SPI/NSAccessibility/UIA) stays a boundary.
 */
export function axPerform(
  node: AXNode,
  action: string,
  context: AXActionContext,
  value?: string,
): boolean {
  if (node.nodeId === null || !node.actions.includes(action)) return false;
  switch (action) {
    case "click":
      if (context.click === undefined) return false;
      context.click(node.nodeId);
      return true;
    case "focus":
      if (context.focus === undefined) return false;
      context.focus(node.nodeId);
      return true;
    case "setValue":
      if (context.setValue === undefined || value === undefined) return false;
      context.setValue(node.nodeId, value);
      return true;
    default:
      return false;
  }
}

function hasRelations(r: AXRelations): boolean {
  return (
    r.owns.length > 0 ||
    r.activeDescendant !== null ||
    r.flowTo.length > 0 ||
    r.controls.length > 0 ||
    r.labelledBy.length > 0 ||
    r.describedBy.length > 0
  );
}

function documentName(dom: DomTree): string {
  for (const [, n] of dom.nodes) {
    if (n.kind === "element" && n.tag === "title") {
      for (const c of n.children) {
        const t = dom.nodes.get(c);
        if (t?.kind === "text") return (t.text ?? "").trim();
      }
    }
  }
  return "";
}

// ---------------------------------------------------------------------------
// Bridge seam + serializable snapshot
// ---------------------------------------------------------------------------

/** Platform-AT bridge seam: the tree is pushed to whatever consumes it. */
export interface AXBridge {
  attach(root: AXNode | null): void;
  detach(): void;
}

/**
 * Deepest AX node whose geometry contains `(x, y)` in absolute page
 * coordinates. Used by automation (`axNodeAt(x,y)`) and hit-test mirrors.
 */
export function axNodeAt(root: AXNode | null, x: number, y: number): AXNode | null {
  if (root === null) return null;
  const g = root.geometry;
  if (g !== null) {
    const inside = x >= g.x && x < g.x + g.width && y >= g.y && y < g.y + g.height;
    if (!inside) return null;
  }
  for (const child of root.children) {
    const hit = axNodeAt(child, x, y);
    if (hit !== null) return hit;
  }
  return g === null ? null : root;
}

/** Serialize an AX tree into a plain JSON-able structure (automation shape). */export function axSnapshot(root: AXNode | null): unknown {
  if (root === null) return null;
  return {
    role: root.role,
    name: root.name,
    ...(root.description !== "" ? { description: root.description } : {}),
    ...(root.value !== null ? { value: root.value } : {}),
    ...(root.states.length > 0 ? { states: [...root.states] } : {}),
    ...(hasRelations(root.relations)
      ? {
          relations: {
            ...(root.relations.owns.length > 0 ? { owns: [...root.relations.owns] } : {}),
            ...(root.relations.activeDescendant !== null
              ? { activeDescendant: root.relations.activeDescendant }
              : {}),
            ...(root.relations.flowTo.length > 0 ? { flowTo: [...root.relations.flowTo] } : {}),
            ...(root.relations.controls.length > 0 ? { controls: [...root.relations.controls] } : {}),
            ...(root.relations.labelledBy.length > 0 ? { labelledBy: [...root.relations.labelledBy] } : {}),
            ...(root.relations.describedBy.length > 0
              ? { describedBy: [...root.relations.describedBy] }
              : {}),
          },
        }
      : {}),
    ...(root.actions.length > 0 ? { actions: [...root.actions] } : {}),
    ...(root.headers.length > 0 ? { headers: [...root.headers] } : {}),
    ...(root.live !== "off" ? { live: root.live, relevant: [...root.relevant] } : {}),
    ...(root.atomic ? { atomic: true } : {}),
    ...(root.geometry !== null ? { geometry: root.geometry } : {}),
    children: root.children.map(axSnapshot),
  };
}

/** `chrome --dump-accessibility-tree`-style text dump — human/testing form. */
export function axDump(root: AXNode | null, indent = 0): string {
  if (root === null) return "";
  const pad = "  ".repeat(indent);
  const geo = root.geometry !== null
    ? ` (${root.geometry.x},${root.geometry.y} ${root.geometry.width}×${root.geometry.height})`
    : "";
  const name = root.name !== "" ? ` name="${root.name}"` : "";
  const val = root.value !== null ? ` value="${root.value}"` : "";
  const st = root.states.length > 0 ? ` [${root.states.join(",")}]` : "";
  const lines = [`${pad}${root.role}${name}${val}${st}${geo}`];
  for (const c of root.children) lines.push(axDump(c, indent + 1));
  return lines.filter((l) => l !== "").join("\n");
}

/** Reference consumer: keeps the latest snapshot + history of attaches. */
export function jsonAxBridge(): AXBridge & { readonly current: unknown } {
  let cur: unknown = null;
  return {
    attach(root) {
      cur = axSnapshot(root);
    },
    detach() {
      cur = null;
    },
    get current() {
      return cur;
    },
  };
}
