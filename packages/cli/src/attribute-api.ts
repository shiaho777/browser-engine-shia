import type { NodeId } from "@browser-engine/ir";
import { DOMException } from "@browser-engine/guest";
import {
  asciiLowercase, ElementAttribute, normalizeNamespace, plainAttributeName, qualifiedAttributeName, validateAttributeName,
} from "./dom-attributes.js";
import type { FineSession } from "./fine.js";

interface AttributeApiOptions {
  readonly nodePrototype: object;
  readonly wrapper: (id: NodeId) => object;
  readonly document: (id: NodeId) => object | null;
  readonly foldNames: (id: NodeId) => boolean;
  readonly typeError: (message: string) => Error;
  readonly write: <T>(action: () => T, id: NodeId | null, attribute: ElementAttribute) => T;
}

export function createAttributeApi(session: FineSession, options: AttributeApiOptions) {
  const wrappers = new WeakMap<ElementAttribute, Attr>();
  const records = new WeakMap<object, ElementAttribute>();
  const documents = new WeakMap<ElementAttribute, object | null>();
  const maps = new Map<NodeId, NamedNodeMap>();
  const mapOwners = new WeakMap<NamedNodeMap, NodeId>();

  const fromNode = (node: unknown): ElementAttribute | undefined =>
    node !== null && typeof node === "object" ? records.get(node) : undefined;
  const requireAttribute = (value: unknown): ElementAttribute => {
    const attribute = fromNode(value);
    if (attribute === undefined) throw options.typeError("Expected an Attr");
    return attribute;
  };
  const ownerOfMap = (map: NamedNodeMap): NodeId => {
    const owner = mapOwners.get(map);
    if (owner === undefined) throw options.typeError("Expected a NamedNodeMap");
    return owner;
  };
  const lookupName = (node: NodeId, name: unknown): string =>
    options.foldNames(node) ? asciiLowercase(String(name)) : String(name);
  const byName = (node: NodeId, name: unknown): ElementAttribute | undefined => {
    const qualified = lookupName(node, name);
    return session.attributes(node).find((attribute) => attribute.name === qualified);
  };
  const byNamespace = (node: NodeId, namespace: unknown, name: unknown): ElementAttribute | undefined =>
    session.attributeByNamespace(node, normalizeNamespace(namespace), String(name));
  const doc = (attribute: ElementAttribute): object | null =>
    attribute.owner === null ? documents.get(attribute) ?? null : options.document(attribute.owner);

  class Attr {
    constructor() { throw options.typeError("Illegal constructor"); }
    get name(): string { return requireAttribute(this).name; }
    get localName(): string { return requireAttribute(this).identifier.localName; }
    get namespaceURI(): string | null { return requireAttribute(this).identifier.namespace; }
    get prefix(): string | null { return requireAttribute(this).identifier.prefix; }
    get ownerElement(): object | null {
      const owner = requireAttribute(this).owner;
      return owner === null ? null : options.wrapper(owner);
    }
    get value(): string { return requireAttribute(this).value; }
    set value(value: string) {
      const attribute = requireAttribute(this);
      options.write(() => session.setAttributeValue(attribute, String(value)), attribute.owner, attribute);
    }
    get nodeType(): number { return 2; }
    get nodeName(): string { return this.name; }
    get nodeValue(): string { return this.value; }
    set nodeValue(value: string | null) { this.value = value ?? ""; }
    get textContent(): string { return this.value; }
    set textContent(value: string | null) { this.value = value ?? ""; }
    get ownerDocument(): object | null { return doc(requireAttribute(this)); }
    get baseURI(): string {
      return (this.ownerDocument as { baseURI?: string } | null)?.baseURI ?? session.baseUrl;
    }
    get specified(): boolean { return true; }
    get parentNode(): null { return null; }
    get parentElement(): null { return null; }
    get firstChild(): null { return null; }
    get lastChild(): null { return null; }
    get previousSibling(): null { return null; }
    get nextSibling(): null { return null; }
    get isConnected(): boolean { return false; }
    getRootNode(): Attr { return this; }
    hasChildNodes(): boolean { return false; }
    contains(other: unknown): boolean { return other === this; }
    isSameNode(other: unknown): boolean { return other === this; }
    isEqualNode(other: unknown): boolean {
      const attribute = fromNode(other);
      return attribute !== undefined && attribute.name === this.name &&
        attribute.identifier.namespace === this.namespaceURI && attribute.value === this.value;
    }
    cloneNode(): Attr {
      const attribute = requireAttribute(this);
      return wrap(new ElementAttribute(attribute.identifier, attribute.value), doc(attribute));
    }
  }
  Object.setPrototypeOf(Attr.prototype, options.nodePrototype);
  Object.defineProperty(Attr.prototype, Symbol.toStringTag, { value: "Attr", configurable: true });

  function wrap(attribute: ElementAttribute, document = doc(attribute)): Attr {
    const cached = wrappers.get(attribute);
    if (cached !== undefined) return cached;
    const wrapper = Object.create(Attr.prototype) as Attr;
    wrappers.set(attribute, wrapper);
    records.set(wrapper, attribute);
    documents.set(attribute, document);
    return wrapper;
  }

  const wrapOrNull = (attribute: ElementAttribute | undefined): Attr | null =>
    attribute === undefined ? null : wrap(attribute);

  function attach(id: NodeId, value: unknown): Attr | null {
    const attribute = requireAttribute(value);
    return options.write(() => {
      const old = session.attachAttribute(id, attribute);
      documents.set(attribute, options.document(id));
      return old === null ? null : wrap(old, options.document(id));
    }, id, attribute);
  }

  function remove(id: NodeId, attribute: ElementAttribute | undefined): Attr {
    if (attribute?.owner !== id) throw new DOMException("The element does not own the attribute", "NotFoundError");
    const wrapper = wrap(attribute);
    documents.set(attribute, options.document(id));
    options.write(() => session.detachAttribute(attribute), id, attribute);
    return wrapper;
  }

  class NamedNodeMap {
    constructor() { throw options.typeError("Illegal constructor"); }
    get length(): number { return session.attributes(ownerOfMap(this)).length; }
    item(index: unknown): Attr | null {
      return wrapOrNull(session.attributes(ownerOfMap(this))[Number(index) >>> 0]);
    }
    getNamedItem(name: unknown): Attr | null { return wrapOrNull(byName(ownerOfMap(this), name)); }
    getNamedItemNS(namespace: unknown, name: unknown): Attr | null {
      return wrapOrNull(byNamespace(ownerOfMap(this), namespace, name));
    }
    setNamedItem(attribute: unknown): Attr | null { return attach(ownerOfMap(this), attribute); }
    setNamedItemNS(attribute: unknown): Attr | null { return attach(ownerOfMap(this), attribute); }
    removeNamedItem(name: unknown): Attr {
      const id = ownerOfMap(this);
      return remove(id, byName(id, name));
    }
    removeNamedItemNS(namespace: unknown, name: unknown): Attr {
      const id = ownerOfMap(this);
      return remove(id, byNamespace(id, namespace, name));
    }
    *[Symbol.iterator](): IterableIterator<Attr> {
      for (const attribute of session.attributes(ownerOfMap(this))) yield wrap(attribute);
    }
  }
  Object.defineProperty(NamedNodeMap.prototype, Symbol.toStringTag, { value: "NamedNodeMap", configurable: true });

  function mapOf(id: NodeId): NamedNodeMap {
    const cached = maps.get(id);
    if (cached !== undefined) return cached;
    const target = Object.create(NamedNodeMap.prototype) as NamedNodeMap;
    const attributes = () => session.attributes(id);
    const supportedName = (key: string) =>
      !Reflect.has(target, key) && (!options.foldNames(id) || key === asciiLowercase(key));
    const attributeProperty = (key: PropertyKey): { attribute: ElementAttribute; indexed: boolean } | undefined => {
      if (typeof key !== "string") return undefined;
      const index = Number(key) >>> 0;
      const indexed = index < 4294967295 && String(index) === key;
      const attribute = indexed ? attributes()[index] :
        supportedName(key) ? attributes().find((entry) => entry.name === key) : undefined;
      return attribute === undefined ? undefined : { attribute, indexed };
    };
    const proxy = new Proxy(target, {
      get(object, key, receiver) {
        const property = attributeProperty(key);
        return property === undefined ? Reflect.get(object, key, receiver) as unknown : wrap(property.attribute);
      },
      has(object, key) { return attributeProperty(key) !== undefined || Reflect.has(object, key); },
      ownKeys(object) {
        const list = attributes();
        return [...new Set([...list.map((_, i) => String(i)),
          ...list.map(({ name }) => name).filter(supportedName), ...Reflect.ownKeys(object)])];
      },
      getOwnPropertyDescriptor(object, key) {
        const property = attributeProperty(key);
        return property === undefined ? Reflect.getOwnPropertyDescriptor(object, key) :
          { value: wrap(property.attribute), writable: false, enumerable: property.indexed, configurable: true };
      },
      defineProperty(object, key, descriptor) {
        return attributeProperty(key) === undefined && Reflect.defineProperty(object, key, descriptor);
      },
      deleteProperty(object, key) {
        return attributeProperty(key) === undefined && Reflect.deleteProperty(object, key);
      },
      preventExtensions() { return false; },
    });
    mapOwners.set(proxy, id);
    maps.set(id, proxy);
    return proxy;
  }

  return {
    Attr, NamedNodeMap, mapOf, fromNode, attach,
    create(document: object | null, name: unknown, lowercase: boolean): Attr {
      const localName = validateAttributeName(String(name));
      return wrap(new ElementAttribute(plainAttributeName(lowercase ? asciiLowercase(localName) : localName), ""), document);
    },
    createNS(document: object | null, namespace: unknown, name: unknown): Attr {
      return wrap(new ElementAttribute(qualifiedAttributeName(namespace, String(name)), ""), document);
    },
    get(id: NodeId, name: unknown): Attr | null { return wrapOrNull(byName(id, name)); },
    getNS(id: NodeId, namespace: unknown, name: unknown): Attr | null { return wrapOrNull(byNamespace(id, namespace, name)); },
    remove(id: NodeId, value: unknown): Attr { return remove(id, requireAttribute(value)); },
    adopt(attribute: ElementAttribute, document: object | null): Attr {
      if (attribute.owner !== null) remove(attribute.owner, attribute);
      documents.set(attribute, document);
      return wrap(attribute, document);
    },
    import(attribute: ElementAttribute, document: object | null): Attr {
      return wrap(new ElementAttribute(attribute.identifier, attribute.value), document);
    },
    onElementAdopted(id: NodeId, document: object | null): void {
      for (const attribute of session.materializedAttributes(id)) {
        if (wrappers.has(attribute)) documents.set(attribute, document);
      }
    },
  };
}
