/**
 * Documents for XHR `responseXML` (XHR §3.6.5).
 *
 * XML is parsed here (case-sensitive, self-closing, entities). A failed parse
 * returns null — XHR surfaces that as `responseXML === null`, not an exception.
 * `text/html` with `responseType "document"` uses the HTML parser.
 */
import { decodeXmlDocument, parseHtml } from "@browser-engine/html-parser";
import { deepFreeze, nodeId } from "@browser-engine/ir";
import type { DocumentTypeData, DomAttributeName, DomNode, DomTree, NodeId } from "@browser-engine/ir";
import { qualifiedAttributeName, XML_NAMESPACE, XMLNS_NAMESPACE } from "./dom-attributes.js";

type NavigationXmlContentType = "application/xhtml+xml" | "image/svg+xml";
export type XmlParserContentType = NavigationXmlContentType | "text/xml" | "application/xml";
const nameStart = "A-Z_a-z\\u00C0-\\u00D6\\u00D8-\\u00F6\\u00F8-\\u02FF\\u0370-\\u037D\\u037F-\\u1FFF" +
  "\\u200C-\\u200D\\u2070-\\u218F\\u2C00-\\u2FEF\\u3001-\\uD7FF\\uF900-\\uFDCF\\uFDF0-\\uFFFD\\u{10000}-\\u{EFFFF}";
const nameContinuation = "0-9.\\-\\u00B7\\u203F-\\u2040";
const combiningNameCharacters = "[\\u0300-\\u036F]";
const xmlName = new RegExp(`[:${nameStart}](?:[:${nameStart}${nameContinuation}]|${combiningNameCharacters})*`, "uy");
const unprefixedName = new RegExp(`^[${nameStart}](?:[${nameStart}${nameContinuation}]|${combiningNameCharacters})*$`, "u");
const invalidCharacter = /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u;

export interface XmlNode {
  readonly nodeType: number;
  readonly nodeName: string;
  readonly textContent: string;
  readonly parentNode: XmlNode | null;
  readonly childNodes: readonly XmlNode[];
  readonly firstChild: XmlNode | null;
  readonly nextSibling: XmlNode | null;
  readonly documentType?: DocumentTypeData;
}

export interface XmlElement extends XmlNode {
  readonly nodeType: 1;
  readonly tagName: string;
  readonly children: readonly XmlElement[];
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  getElementsByTagName(name: string): XmlElement[];
  querySelector(selector: string): XmlElement | null;
  querySelectorAll(selector: string): XmlElement[];
}

export interface XmlDocument extends XmlNode {
  readonly nodeType: 9;
  readonly characterSet: string;
  readonly charset: string;
  readonly inputEncoding: string;
  readonly contentType: string;
  readonly xmlDeclaration?: string;
  readonly parseError?: true;
  readonly documentElement: XmlElement | null;
  getElementsByTagName(name: string): XmlElement[];
  querySelector(selector: string): XmlElement | null;
  querySelectorAll(selector: string): XmlElement[];
}

interface MutableEl {
  nodeType: 1;
  nodeName: string;
  tagName: string;
  parentNode: XmlNode | null;
  childNodes: XmlNode[];
  children: XmlElement[];
  firstChild: XmlNode | null;
  nextSibling: XmlNode | null;
  textContent: string;
  attrs: Map<string, string>;
  getAttribute(name: string): string | null;
  hasAttribute(name: string): boolean;
  getElementsByTagName(name: string): XmlElement[];
  querySelector(selector: string): XmlElement | null;
  querySelectorAll(selector: string): XmlElement[];
}

function element(tag: string, attrs: Map<string, string>): MutableEl {
  const el: MutableEl = {
    nodeType: 1,
    nodeName: tag,
    tagName: tag,
    parentNode: null,
    childNodes: [],
    children: [],
    firstChild: null,
    nextSibling: null,
    textContent: "",
    attrs,
    getAttribute(name: string): string | null {
      return this.attrs.get(name) ?? null;
    },
    hasAttribute(name: string): boolean {
      return this.attrs.has(name);
    },
    getElementsByTagName(name: string): XmlElement[] {
      return collectByTag(this, name);
    },
    querySelector(selector: string): XmlElement | null {
      return queryAll(this, selector, false)[0] ?? null;
    },
    querySelectorAll(selector: string): XmlElement[] {
      return queryAll(this, selector, false);
    },
  };
  return el;
}

function textNode(text: string, parent: XmlNode, cdataSection = false): XmlNode {
  return {
    nodeType: cdataSection ? 4 : 3,
    nodeName: cdataSection ? "#cdata-section" : "#text",
    textContent: text,
    parentNode: parent,
    childNodes: [],
    firstChild: null,
    nextSibling: null,
  };
}

function miscellaneousNode(nodeType: 7 | 8 | 10, nodeName: string, textContent: string, documentType?: DocumentTypeData): XmlNode {
  return {
    nodeType, nodeName, textContent, parentNode: null, childNodes: [], firstChild: null, nextSibling: null,
    ...(documentType === undefined ? {} : { documentType }),
  };
}

function linkChildren(parent: MutableEl, kids: XmlNode[]): void {
  parent.childNodes = kids;
  parent.children = kids.filter((k): k is XmlElement => k.nodeType === 1);
  parent.firstChild = kids[0] ?? null;
  for (let i = 0; i < kids.length; i += 1) {
    const kid = kids[i]!;
    (kid as { parentNode: XmlNode | null }).parentNode = parent;
    (kid as { nextSibling: XmlNode | null }).nextSibling = kids[i + 1] ?? null;
  }
  parent.textContent = kids.filter((child) => child.nodeType === 1 || child.nodeType === 3 || child.nodeType === 4)
    .map((child) => child.textContent).join("");
}

function collectByTag(root: XmlElement, name: string): XmlElement[] {
  const out: XmlElement[] = [];
  const wantAll = name === "*";
  const visit = (el: XmlElement): void => {
    for (const child of el.children) {
      if (wantAll || child.tagName === name) out.push(child);
      visit(child);
    }
  };
  visit(root);
  if (root.nodeType === 1 && (wantAll || root.tagName === name) && root.nodeName !== "#document") {
    // getElementsByTagName on an element does not include the element itself.
  }
  return out;
}

interface Sel {
  tag: string | null;
  id: string | null;
  classes: string[];
  attr: [string, string] | null;
}

function parseCompound(text: string): Sel | null {
  const sel: Sel = { tag: null, id: null, classes: [], attr: null };
  let i = 0;
  if (text.startsWith("*")) {
    i = 1;
  } else if (/^[A-Za-z_:]/.test(text)) {
    const m = /^[A-Za-z_:][\w:.-]*/.exec(text);
    if (m === null) return null;
    sel.tag = m[0];
    i = m[0].length;
  }
  while (i < text.length) {
    const ch = text[i];
    if (ch === "#") {
      const m = /^#[A-Za-z_:][\w:.-]*/.exec(text.slice(i));
      if (m === null) return null;
      sel.id = m[0].slice(1);
      i += m[0].length;
    } else if (ch === ".") {
      const m = /^\.[A-Za-z_:][\w:.-]*/.exec(text.slice(i));
      if (m === null) return null;
      sel.classes.push(m[0].slice(1));
      i += m[0].length;
    } else if (ch === "[") {
      const m = /^\[([A-Za-z_:][\w:.-]*)(?:=(?:"([^"]*)"|'([^']*)'|([^\]]+)))?\]/.exec(text.slice(i));
      if (m === null) return null;
      sel.attr = [m[1]!, m[2] ?? m[3] ?? m[4] ?? ""];
      if (m[0].includes("=") === false) sel.attr = [m[1]!, "\u0000exists"];
      i += m[0].length;
    } else {
      return null;
    }
  }
  return sel;
}

function matchesSel(el: XmlElement, sel: Sel): boolean {
  if (sel.tag !== null && el.tagName !== sel.tag) return false;
  if (sel.id !== null && el.getAttribute("id") !== sel.id) return false;
  if (sel.classes.length > 0) {
    const classes = new Set((el.getAttribute("class") ?? "").split(/\s+/).filter(Boolean));
    if (sel.classes.some((c) => !classes.has(c))) return false;
  }
  if (sel.attr !== null) {
    const [name, value] = sel.attr;
    if (value === "\u0000exists") {
      if (!el.hasAttribute(name)) return false;
    } else if (el.getAttribute(name) !== value) {
      return false;
    }
  }
  return true;
}

function queryAll(root: XmlElement, selector: string, includeSelf: boolean): XmlElement[] {
  const tokens = selector.trim().split(/\s+/);
  if (tokens.length === 0) return [];
  const compounds: { sel: Sel; child: boolean }[] = [];
  let child = false;
  for (const token of tokens) {
    if (token === ">") {
      child = true;
      continue;
    }
    const sel = parseCompound(token);
    if (sel === null) return [];
    compounds.push({ sel, child });
    child = false;
  }
  if (compounds.length === 0) return [];
  let current: XmlElement[] = [root];
  for (let i = 0; i < compounds.length; i += 1) {
    const step = compounds[i]!;
    const next: XmlElement[] = [];
    const pool = i === 0 ? descendants(root, includeSelf) : current.flatMap((el) => descendants(el, false));
    const scope = step.child && i > 0
      ? current.flatMap((el) => el.children)
      : pool;
    for (const el of scope) {
      if (matchesSel(el, step.sel)) next.push(el);
    }
    current = next;
  }
  return current;
}

function descendants(el: XmlElement, includeSelf: boolean): XmlElement[] {
  const out: XmlElement[] = [];
  if (includeSelf) out.push(el);
  const visit = (node: XmlElement): void => {
    for (const child of node.children) {
      out.push(child);
      visit(child);
    }
  };
  visit(el);
  return out;
}

function finishDocument(children: XmlNode[], encoding: string, contentType: string, declaration?: string, parseError = false): XmlDocument {
  const element = children.find((child): child is XmlElement => child.nodeType === 1) ?? null;
  const doc: XmlDocument = {
    nodeType: 9,
    nodeName: "#document",
    characterSet: encoding,
    charset: encoding,
    inputEncoding: encoding,
    contentType,
    ...(declaration === undefined ? {} : { xmlDeclaration: declaration }),
    ...(parseError ? { parseError: true } : {}),
    textContent: element?.textContent ?? "",
    parentNode: null,
    childNodes: children,
    firstChild: children[0] ?? null,
    nextSibling: null,
    documentElement: element,
    getElementsByTagName(name: string): XmlElement[] {
      const el = this.documentElement;
      if (el === null) return [];
      const found = el.getElementsByTagName(name);
      if (name === "*" || el.tagName === name) return [el, ...found];
      return found;
    },
    querySelector(selector: string): XmlElement | null {
      return this.querySelectorAll(selector)[0] ?? null;
    },
    querySelectorAll(selector: string): XmlElement[] {
      const el = this.documentElement;
      if (el === null) return [];
      return queryAll(el, selector, true);
    },
  };
  for (const [i, child] of children.entries()) {
    const current = child as { parentNode: XmlNode | null; nextSibling: XmlNode | null };
    current.parentNode = doc;
    current.nextSibling = children[i + 1] ?? null;
  }
  return doc;
}

function decodeEntities(text: string, lookup: (name: string) => string): string {
  return text.replace(/&(?:([^;&<> \t\n\r]+);)?/g, (_all, body: string | undefined) => {
    if (body === undefined) throw new Error("entity reference");
    if (body === "lt") return "<";
    if (body === "gt") return ">";
    if (body === "amp") return "&";
    if (body === "quot") return "\"";
    if (body === "apos") return "'";
    if (/^#(?:x[0-9a-fA-F]+|[0-9]+)$/.test(body)) {
      const digit = body.startsWith("#x") ? 2 : 1;
      const value = String.fromCodePoint(Number.parseInt(body.slice(digit), digit === 2 ? 16 : 10));
      if (invalidCharacter.test(value)) throw new Error("invalid character reference");
      return value;
    }
    return lookup(body);
  });
}

/** Parse XML. Returns null when the input is not a single well-formed element. */
export function parseXmlDocument(source: string, encoding = "UTF-8", contentType = "application/xml", recover = false): XmlDocument | null {
  const children: XmlNode[] = [];
  let declaration: string | undefined;
  try {
    let i = 0;
    const s = source.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n");
    const len = s.length;
    if (invalidCharacter.test(s)) return null;
    const generalEntities = new Map<string, string>();
    let expansionBudget = Math.min(8 << 20, Math.max(65536, s.length * 16));
    const expand = (text: string, depth = 0): string => decodeEntities(text, (name) => {
      const value = generalEntities.get(name);
      if (value === undefined || value.includes("<") || depth >= 16 || (expansionBudget -= value.length) < 0) {
        throw new Error("entity replacement");
      }
      return expand(value, depth + 1);
    });

    const skipWs = (): void => {
      while (i < len && /[ \t\n]/.test(s[i] ?? "")) i += 1;
    };
    const readName = (): string => {
      xmlName.lastIndex = i;
      const match = xmlName.exec(s);
      if (match === null) throw new Error("name");
      i = xmlName.lastIndex;
      return match[0];
    };

    const readComment = (): XmlNode => {
      const end = s.indexOf("-->", i + 4);
      const data = s.slice(i + 4, end);
      if (end < 0 || data.includes("--") || data.endsWith("-")) throw new Error("comment");
      i = end + 3;
      return miscellaneousNode(8, "#comment", data);
    };
    const readProcessingInstruction = (): XmlNode => {
      i += 2;
      const target = readName();
      if (target.toLowerCase() === "xml" || !s.startsWith("?>", i) && !/[ \t\n]/.test(s[i] ?? "")) {
        throw new Error("processing instruction");
      }
      skipWs();
      const end = s.indexOf("?>", i);
      if (end < 0) throw new Error("processing instruction");
      const data = s.slice(i, end);
      i = end + 2;
      return miscellaneousNode(7, target, data);
    };
    const quoted = (): string => {
      const quote = s[i++];
      if (quote !== '"' && quote !== "'") throw new Error("quote");
      const end = s.indexOf(quote, i);
      if (end < 0) throw new Error("unclosed quote");
      const value = s.slice(i, end);
      i = end + 1;
      return value;
    };
    const readGeneralEntity = (): void => {
      i += 8;
      skipWs();
      if (s[i] === "%") return;
      const name = readName();
      skipWs();
      if (s[i] !== '"' && s[i] !== "'") return;
      const value = quoted();
      skipWs();
      if (s[i++] !== ">") throw new Error("entity declaration");
      if (!generalEntities.has(name)) generalEntities.set(name, value);
    };
    const readDoctype = (): XmlNode => {
      i += 9;
      if (!/[ \t\n]/.test(s[i] ?? "")) throw new Error("doctype");
      skipWs();
      const name = readName();
      skipWs();
      let publicId = "";
      let systemId = "";
      if (s.startsWith("PUBLIC", i)) {
        i += 6;
        skipWs();
        publicId = quoted();
        skipWs();
        systemId = quoted();
      } else if (s.startsWith("SYSTEM", i)) {
        i += 6;
        skipWs();
        systemId = quoted();
      }
      skipWs();
      if (s[i] === "[") {
        for (i++; i < len && s[i] !== "]";) {
          if (s.startsWith("<!--", i)) readComment();
          else if (s.startsWith("<!ENTITY", i) && /[ \t\n]/.test(s[i + 8] ?? "")) readGeneralEntity();
          else if (s[i] === '"' || s[i] === "'") quoted();
          else i++;
        }
        if (s[i] !== "]") throw new Error("doctype subset");
        i++;
        skipWs();
      }
      if (s[i++] !== ">") throw new Error("doctype");
      return miscellaneousNode(10, name, "", { name, publicId, systemId });
    };
    const readMisc = (children: XmlNode[]): void => {
      for (;;) {
        skipWs();
        if (s.startsWith("<!--", i)) children.push(readComment());
        else if (s.startsWith("<?", i)) children.push(readProcessingInstruction());
        else return;
      }
    };

    const readAttrs = (): Map<string, string> => {
      const attrs = new Map<string, string>();
      for (;;) {
        const beforeSpace = i;
        skipWs();
        const ch = s[i] ?? "";
        if (ch === ">" || ch === "/" || ch === "") return attrs;
        if (i === beforeSpace) throw new Error("attribute separator");
        const name = readName();
        skipWs();
        if (s[i] !== "=") throw new Error("attr");
        i += 1;
        skipWs();
        const value = quoted();
        if (attrs.has(name) || value.includes("<")) throw new Error("attribute");
        attrs.set(name, expand(value.replace(/[\t\n]/g, " ")));
      }
    };

    const readElement = (siblings: XmlNode[]): void => {
      if (s[i] !== "<") throw new Error("element");
      i += 1;
      const tag = readName();
      const attrs = readAttrs();
      skipWs();
      const el = element(tag, attrs);
      if (s.startsWith("/>", i)) {
        i += 2;
        siblings.push(el);
        return;
      }
      if (s[i] !== ">") throw new Error("gt");
      i += 1;
      const kids: XmlNode[] = [];
      siblings.push(el);
      try {
        while (i < len) {
          if (s.startsWith("</", i)) {
            i += 2;
            const close = readName();
            skipWs();
            if (s[i++] !== ">" || close !== tag) throw new Error("mismatched closing tag");
            return;
          }
          if (s.startsWith("<![CDATA[", i)) {
            const end = s.indexOf("]]>", i + 9);
            if (end < 0) throw new Error("cdata");
            kids.push(textNode(s.slice(i + 9, end), el, true));
            i = end + 3;
          } else if (s.startsWith("<!--", i)) {
            kids.push(readComment());
          } else if (s.startsWith("<?", i)) {
            kids.push(readProcessingInstruction());
          } else if (s[i] === "<") {
            readElement(kids);
          } else {
            const start = i;
            while (i < len && s[i] !== "<") i += 1;
            const data = s.slice(start, i);
            if (data.includes("]]>")) throw new Error("character data");
            kids.push(textNode(expand(data), el));
          }
        }
        throw new Error("eof");
      } finally {
        linkChildren(el, kids);
      }
    };

    if (/^<\?xml[ \t\n]/.test(s)) {
      const match = /^<\?xml\s+version\s*=\s*(["'])(1\.[01])\1(?:\s+encoding\s*=\s*(["'])([A-Za-z][A-Za-z0-9_.-]*)\3)?(?:\s+standalone\s*=\s*(["'])(yes|no)\5)?\s*\?>/.exec(s);
      if (match === null) throw new Error("XML declaration");
      declaration = `<?xml version="${match[2]}"${match[4] === undefined ? "" : ` encoding="${match[4]}"`}${match[6] === undefined ?
        "" : ` standalone="${match[6]}"`}?>`;
      i = match[0].length;
    }
    readMisc(children);
    if (s.startsWith("<!DOCTYPE", i)) children.push(readDoctype());
    readMisc(children);
    if (s[i] !== "<") throw new Error("root");
    readElement(children);
    readMisc(children);
    if (i < len) throw new Error("trailing");
    return finishDocument(children, encoding, contentType, declaration);
  } catch {
    return recover ? finishDocument(children, encoding, contentType, declaration, true) : null;
  }
}

export function parseXhtmlTree(source: string, documentEncoding?: string): DomTree | null {
  return parseNavigationXmlTree(source, "application/xhtml+xml", documentEncoding);
}

export function navigationXmlContentType(mime: string | undefined): NavigationXmlContentType | undefined {
  const type = mime?.split(";", 1)[0]?.trim().toLowerCase();
  return type === "application/xhtml+xml" || type === "image/svg+xml" ? type : undefined;
}

export function parseNavigationXmlTree(
  source: string,
  documentContentType: XmlParserContentType,
  documentEncoding?: string,
  recover = false,
): DomTree | null {
  const document = parseXmlDocument(source, documentEncoding, documentContentType, recover);
  if (document === null) return null;
  const nodes = new Map<NodeId, DomNode>();
  let nextId = 1;
  const root = nodeId(0);
  const children: NodeId[] = [];
  nodes.set(root, {
    id: root, kind: "document", parent: null, children, documentContentType,
    ...(documentEncoding === undefined || documentEncoding === "UTF-8" ? {} : { documentEncoding }),
    ...(document.xmlDeclaration === undefined ? {} : { xmlDeclaration: document.xmlDeclaration }),
  });
  const visit = (xml: XmlNode, parent: NodeId, inherited: ReadonlyMap<string, string>): NodeId => {
    const id = nodeId(nextId++);
    if (xml.nodeType === 1) {
      const el = xml as unknown as MutableEl;
      let scope: Map<string, string> | undefined;
      for (const [name, value] of el.attrs) {
        if (name === "xmlns" || name.startsWith("xmlns:")) {
          scope ??= new Map(inherited);
          const key = name === "xmlns" ? "" : name.slice(6);
          if ((name !== "xmlns" && (!unprefixedName.test(key) || value === "")) || key === "xmlns" ||
              value === XMLNS_NAMESPACE || (key === "xml") !== (value === XML_NAMESPACE)) {
            throw new Error("invalid namespace declaration");
          }
          scope.set(key, value);
        }
      }
      const namespaces = scope ?? inherited;
      const separator = el.tagName.indexOf(":");
      const prefix = separator === -1 ? undefined : el.tagName.slice(0, separator);
      const tag = el.tagName.slice(separator + 1);
      const namespaceURI = namespaces.get(prefix ?? "") || null;
      if (!unprefixedName.test(tag) || (prefix !== undefined && (!unprefixedName.test(prefix) || namespaceURI === null))) {
        throw new Error("Unbound XML element name");
      }
      const attributeNames = new Map<string, DomAttributeName>();
      const expanded = new Set<string>();
      for (const name of el.attrs.keys()) {
        const separator = name.indexOf(":");
        const prefix = separator === -1 ? undefined : name.slice(0, separator);
        const uri = name === "xmlns" || prefix === "xmlns" ? XMLNS_NAMESPACE : prefix === undefined ? null : namespaces.get(prefix) ?? null;
        const attr = qualifiedAttributeName(uri, name);
        if (!unprefixedName.test(attr.localName) || attr.prefix !== null && !unprefixedName.test(attr.prefix)) throw new Error("invalid attribute name");
        const key = `${attr.namespace ?? ""}\0${attr.localName}`;
        if (expanded.has(key)) throw new Error("duplicate attribute");
        expanded.add(key);
        if (attr.namespace !== null) attributeNames.set(name, attr);
      }
      const children: NodeId[] = [];
      nodes.set(id, { id, kind: "element", tag, namespaceURI, ...(prefix === undefined ? {} : { prefix }),
        attrs: el.attrs, parent, children, ...(attributeNames.size === 0 ? {} : { attributeNames }) });
      for (const child of xml.childNodes) children.push(visit(child, id, namespaces));
    } else if (xml.nodeType === 10 && xml.documentType !== undefined) {
      nodes.set(id, { id, kind: "doctype", documentType: xml.documentType, parent, children: [] });
    } else if (xml.nodeType === 7 || xml.nodeType === 8) {
      nodes.set(id, { id, kind: "comment", text: xml.textContent, parent, children: [],
        ...(xml.nodeType === 7 ? { processingInstructionTarget: xml.nodeName } : {}) });
    } else {
      nodes.set(id, { id, kind: "text", text: xml.textContent, parent, children: [],
        ...(xml.nodeType === 4 ? { cdataSection: true } : {}) });
    }
    return id;
  };
  try {
    const namespaces = new Map([["xml", XML_NAMESPACE]]);
    for (const child of document.childNodes) children.push(visit(child, root, namespaces));
    if (document.parseError) {
      const element = children.map((id) => nodes.get(id)).find((node) => node?.kind === "element");
      const errorId = nodeId(nextId++);
      const textId = nodeId(nextId++);
      nodes.set(errorId, { id: errorId, kind: "element", tag: "parsererror",
        namespaceURI: "http://www.mozilla.org/newlayout/xml/parsererror.xml", parent: element?.id ?? root, children: [textId] });
      nodes.set(textId, { id: textId, kind: "text", text: "The XML document is not well-formed.", parent: errorId, children: [] });
      if (element === undefined) children.push(errorId);
      else nodes.set(element.id, { ...element, children: [errorId, ...element.children] });
    }
  } catch {
    return null;
  }
  return deepFreeze({ root, nodes } as unknown as DomTree);
}

export function isXhtmlMimeType(mime: string | undefined): boolean {
  return navigationXmlContentType(mime) === "application/xhtml+xml";
}

function fromDomNode(tree: DomTree, id: NodeId): XmlNode | null {
  const node = tree.nodes.get(id);
  if (node === undefined) return null;
  if (node.kind === "text") {
    return {
      nodeType: node.cdataSection === true ? 4 : 3,
      nodeName: node.cdataSection === true ? "#cdata-section" : "#text",
      textContent: node.text ?? "",
      parentNode: null,
      childNodes: [],
      firstChild: null,
      nextSibling: null,
    };
  }
  if (node.kind !== "element") return null;
  const attrs = new Map(node.attrs ?? []);
  const el = element(node.tag ?? "", attrs);
  if (node.tag === "link" || node.tag === "a" || node.tag === "area" || node.tag === "form") {
    Object.defineProperty(el, "rel", {
      configurable: true,
      get: () => attrs.get("rel") ?? "",
      set: (value: unknown) => { attrs.set("rel", String(value)); },
    });
  }
  const kids: XmlNode[] = [];
  for (const childId of node.children) {
    const child = fromDomNode(tree, childId);
    if (child !== null) kids.push(child);
  }
  linkChildren(el, kids);
  return el;
}

/** An HTML document for `responseType = "document"`. */
export function parseHtmlDocument(source: string | Uint8Array, mime?: string): XmlDocument | null {
  const tree = typeof source === "string" ? parseHtml(new TextEncoder().encode(source)) :
    parseHtml(source, { documentBytes: { contentType: mime, fallback: "UTF-8" } });
  const root = tree.nodes.get(tree.root);
  if (root === undefined) return null;
  const kids: XmlElement[] = [];
  for (const childId of root.children) {
    const child = fromDomNode(tree, childId);
    if (child !== null && child.nodeType === 1) kids.push(child as XmlElement);
  }
  if (kids.length === 0) return null;
  return finishDocument(kids, root.documentEncoding ?? "UTF-8", "text/html");
}

/** MIME types for which XHR builds `responseXML` (XHR + RFC 7303). */
export function isXmlMimeType(mime: string): boolean {
  const type = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "text/xml" || type === "application/xml" || type.endsWith("+xml");
}

export function isHtmlMimeType(mime: string): boolean {
  const type = mime.split(";")[0]?.trim().toLowerCase() ?? "";
  return type === "text/html";
}

/** The document XHR should expose, or null when the body is not that kind. */
export function xhrResponseDocument(source: string | Uint8Array, mime: string, responseType: string): XmlDocument | null {
  if (responseType !== "" && responseType !== "document") return null;
  if (isXmlMimeType(mime)) {
    const doc = typeof source === "string" ? { text: source, encoding: "UTF-8" } : decodeXmlDocument(source, mime);
    return parseXmlDocument(doc.text, doc.encoding, mime.split(";", 1)[0]?.trim().toLowerCase() ?? "application/xml");
  }
  if (responseType === "document" && isHtmlMimeType(mime)) return parseHtmlDocument(source, mime);
  return null;
}
