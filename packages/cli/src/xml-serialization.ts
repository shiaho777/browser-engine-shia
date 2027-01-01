import { serializeDocumentType } from "@browser-engine/html-parser";
import { HTML_NAMESPACE, type NodeId } from "@browser-engine/ir";

import { ElementAttribute, plainAttributeName, XML_NAMESPACE, XMLNS_NAMESPACE } from "./dom-attributes.js";
import type { FineSession } from "./fine.js";

interface XmlTreeSource {
  readonly session: FineSession;
  prefix(id: NodeId): string | undefined;
  template(id: NodeId): NodeId | undefined;
}

function escapeXmlText(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function escapeXmlAttribute(value: string): string {
  return escapeXmlText(value).replaceAll('"', "&quot;").replaceAll("\t", "&#x9;")
    .replaceAll("\n", "&#xA;").replaceAll("\r", "&#xD;");
}

export function serializeXml(source: XmlTreeSource, root: NodeId, voidHtmlElements: ReadonlySet<string>,
  plainOverrides?: (id: NodeId) => ReadonlyMap<string, string> | undefined): string {
  const nodes = source.session.dom.nodes;
  let nextPrefix = 1;
  const visit = (id: NodeId, inherited: ReadonlyMap<string, string>): string => {
    const node = nodes.get(id);
    if (node === undefined) return "";
    const data = node.text ?? "";
    if (node.kind === "text") return node.cdataSection ? `<![CDATA[${data}]]>` : escapeXmlText(data);
    if (node.kind === "comment") {
      return node.processingInstructionTarget === undefined ? `<!--${data}-->` : `<?${node.processingInstructionTarget} ${data}?>`;
    }
    if (node.documentType !== undefined) return serializeDocumentType(node.documentType);
    if (node.kind !== "element" || node.tag === "#document-fragment" || node.tag === "#shadow-root") {
      return (node.xmlDeclaration ?? "") + node.children.map((child) => visit(child, inherited)).join("");
    }

    const scope = new Map(inherited);
    const declarations = new Map<string, string>();
    const bind = (prefix: string, uri: string): void => {
      if (scope.get(prefix) === uri) return;
      scope.set(prefix, uri);
      declarations.set(prefix, uri);
    };
    const original = source.session.attributes(id);
    const overrides = plainOverrides?.(id);
    const attrs = overrides === undefined ? original : [
      ...original.filter(attribute => attribute.identifier.namespace !== null || !overrides.has(attribute.identifier.localName)),
      ...Array.from(overrides, ([name, value]) => new ElementAttribute(plainAttributeName(name), value)),
    ];
    for (const { identifier, value } of attrs) {
      if (identifier.namespace === XMLNS_NAMESPACE) {
        bind(identifier.prefix === null ? "" : identifier.localName, value);
      }
    }
    const boundPrefix = (uri: string, preferred: string | undefined): string => {
      if (preferred !== undefined && (scope.get(preferred) === undefined || scope.get(preferred) === uri)) {
        bind(preferred, uri);
        return preferred;
      }
      for (const [prefix, bound] of scope) {
        if (prefix !== "" && bound === uri) return prefix;
      }
      let generated: string;
      do { generated = `ns${nextPrefix++}`; } while (scope.has(generated));
      bind(generated, uri);
      return generated;
    };

    const tag = node.tag ?? "";
    const namespace = source.session.elementNamespace(id) ?? "";
    const preferred = source.prefix(id);
    let prefix = "";
    if (namespace === XML_NAMESPACE) {
      prefix = "xml";
    } else if (namespace !== "" && (preferred !== undefined ||
        (declarations.has("") && scope.get("") !== namespace))) {
      prefix = boundPrefix(namespace, preferred);
    } else {
      bind("", namespace);
    }
    const name = prefix === "" ? tag : `${prefix}:${tag}`;
    const attributes = attrs.filter((entry) => entry.identifier.namespace !== XMLNS_NAMESPACE).map((attribute) => {
      const { namespace, prefix, localName } = attribute.identifier;
      const qualified = namespace === null ? localName : `${boundPrefix(namespace, prefix ?? undefined)}:${localName}`;
      return ` ${qualified}="${escapeXmlAttribute(attribute.value)}"`;
    }).join("");
    const namespaces = [...declarations].map(([prefix, uri]) =>
      ` xmlns${prefix === "" ? "" : `:${prefix}`}="${escapeXmlAttribute(uri)}"`).join("");
    const open = `<${name}${namespaces}${attributes}`;
    const content = source.template(id);
    const children = content === undefined ? node.children : nodes.get(content)?.children ?? [];
    if (children.length === 0) {
      if (namespace !== HTML_NAMESPACE) return open + "/>";
      if (voidHtmlElements.has(tag)) return open + " />";
    }
    return open + ">" + children.map((child) => visit(child, scope)).join("") + `</${name}>`;
  };
  return visit(root, new Map([["", ""], ["xml", XML_NAMESPACE]]));
}
