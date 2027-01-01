import { HTML_NAMESPACE, type DomAttributeName, type NodeId } from "@browser-engine/ir";
import { coerceGuestString, DOMException } from "@browser-engine/guest";
export const XML_NAMESPACE = "http://www.w3.org/XML/1998/namespace";
export const XMLNS_NAMESPACE = "http://www.w3.org/2000/xmlns/";
const XLINK_NAMESPACE = "http://www.w3.org/1999/xlink";

export type AttributeName = DomAttributeName;

export class ElementAttribute {
  readonly name: string;
  owner: NodeId | null = null;

  constructor(readonly identifier: AttributeName, public value: string) {
    this.name = identifier.prefix === null ? identifier.localName : `${identifier.prefix}:${identifier.localName}`;
  }
}

export function asciiLowercase(value: string): string {
  return value.replace(/[A-Z]/g, (letter) => letter.toLowerCase());
}

export function normalizeNamespace(namespace: unknown): string | null {
  return namespace == null ? null : coerceGuestString(namespace) || null;
}

export function plainAttributeName(localName: string): AttributeName {
  return { namespace: null, prefix: null, localName };
}

function validAttributePart(name: string): boolean {
  return name !== "" && !name.includes("\0") && !/[\t\n\f\r />=]/u.test(name);
}

export function validateAttributeName(name: string): string {
  if (!validAttributePart(name)) throw new DOMException("Invalid attribute name", "InvalidCharacterError");
  return name;
}

export function qualifiedAttributeName(namespace: unknown, name: string): AttributeName {
  validateAttributeName(name);
  const separator = name.indexOf(":");
  const prefix = separator < 0 ? null : name.slice(0, separator);
  const localName = name.slice(separator + 1);
  validateAttributeName(localName);
  const uri = normalizeNamespace(namespace);
  if (prefix === "" || localName.includes(":") || (prefix !== null && uri === null) ||
    (prefix === "xml" && uri !== XML_NAMESPACE) ||
    ((name === "xmlns" || prefix === "xmlns") !== (uri === XMLNS_NAMESPACE))) {
    throw new DOMException("Invalid attribute namespace", "NamespaceError");
  }
  return { namespace: uri, prefix, localName };
}

export function parsedAttributeName(namespace: string | null, name: string): AttributeName {
  if (namespace !== null && namespace !== HTML_NAMESPACE) {
    if (/^xlink:(actuate|arcrole|href|role|show|title|type)$/.test(name)) {
      return { namespace: XLINK_NAMESPACE, prefix: "xlink", localName: name.slice(6) };
    }
    if (/^xml:(base|lang|space)$/.test(name)) return { namespace: XML_NAMESPACE, prefix: "xml", localName: name.slice(4) };
    if (name === "xmlns") return { namespace: XMLNS_NAMESPACE, prefix: null, localName: name };
    if (name === "xmlns:xlink") return { namespace: XMLNS_NAMESPACE, prefix: "xmlns", localName: "xlink" };
  }
  return plainAttributeName(name);
}

export function projectedAttributeName(attribute: ElementAttribute): string | null {
  const { namespace, localName } = attribute.identifier;
  if (namespace === null) return attribute.name;
  if (namespace === XML_NAMESPACE) return `xml:${localName}`;
  if (namespace === XLINK_NAMESPACE) return `xlink:${localName}`;
  if (namespace === XMLNS_NAMESPACE) return attribute.name;
  return null;
}
