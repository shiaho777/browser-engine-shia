import vm from "node:vm";
import { StorageEvent } from "@browser-engine/guest";
import { dispatchWindowListeners } from "./window-events.js";

export interface StorageChange {
  readonly key: string | null;
  readonly oldValue: string | null;
  readonly newValue: string | null;
  readonly url: string;
}

export interface StorageAreaLike {
  readonly length: number;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  clear(): void;
  key(index: number): string | null;
  keys?(): Iterable<string>;
  bindDocument?(url: () => string, notify: (change: StorageChange) => void): {
    readonly storage: StorageAreaLike;
    readonly disconnect: () => void;
  };
}

const bindings = new WeakMap<object, (() => void)[]>();
const realms = new WeakMap<object, {
  readonly window: object;
  readonly event: typeof StorageEvent;
  readonly areas: WeakMap<StorageAreaLike, () => object>;
}>();

let storageScript: vm.Script | undefined;

export function bindStorageRealm(sandbox: Record<string, unknown>, context: vm.Context, window: object): void {
  storageScript ??= new vm.Script(`(function (Implementation) {
    const implementations = new WeakMap();
    const lookup = implementations.get.bind(implementations);
    const register = implementations.set.bind(implementations);
    const createObject = Object.create;
    const StorageProxy = Proxy;
    const { construct, defineProperty, deleteProperty, get, getOwnPropertyDescriptor, has, ownKeys, set } = Reflect;
    const { hasOwn } = Object;
    const arrayFrom = Array.from;
    const DOMTypeError = TypeError;
    const toString = String;
    const backend = receiver => {
      const area = lookup(receiver);
      if (area === undefined) throw new DOMTypeError("Illegal invocation");
      return area;
    };
    const requireArguments = (actual, count) => {
      if (actual < count) throw new DOMTypeError("Storage method received too few arguments");
    };
    const string = value => {
      if (typeof value === "symbol") throw new DOMTypeError("Cannot convert a Symbol value to a string");
      return toString(value);
    };
    const property = value => ({ value, configurable: true, enumerable: true, writable: true });
    function Storage() { throw new DOMTypeError("Illegal constructor"); }
    Object.defineProperties(Storage.prototype, {
      length: { get() { return backend(this).length; }, enumerable: true, configurable: true },
      key: property(function key(index) {
        requireArguments(arguments.length, 1);
        return backend(this).key(+index >>> 0);
      }),
      getItem: property(function getItem(name) {
        requireArguments(arguments.length, 1);
        return backend(this).getItem(string(name));
      }),
      setItem: property(function setItem(name, value) {
        requireArguments(arguments.length, 2);
        backend(this).setItem(string(name), string(value));
      }),
      removeItem: property(function removeItem(name) {
        requireArguments(arguments.length, 1);
        backend(this).removeItem(string(name));
      }),
      clear: property(function clear() { backend(this).clear(); }),
      [Symbol.toStringTag]: { value: "Storage", configurable: true },
    });
    const storagePrototype = Storage.prototype;
    function expose(area) {
      const target = createObject(storagePrototype);
      const stored = key => typeof key === "string" && !has(target, key) ? area.getItem(key) : null;
      const storage = new StorageProxy(target, {
        get(object, key, receiver) {
          return stored(key) ?? get(object, key, receiver);
        },
        has(object, key) {
          return has(object, key) || stored(key) !== null;
        },
        set(object, key, value, receiver) {
          if (typeof key !== "string" || receiver !== storage) return set(object, key, value, receiver);
          area.setItem(key, string(value));
          return true;
        },
        deleteProperty(object, key) {
          if (stored(key) === null) return deleteProperty(object, key);
          area.removeItem(key);
          return true;
        },
        defineProperty(object, key, descriptor) {
          if (typeof key !== "string") return defineProperty(object, key, descriptor);
          if (descriptor.configurable === false || !hasOwn(descriptor, "value")) return false;
          area.setItem(key, string(descriptor.value));
          return true;
        },
        getOwnPropertyDescriptor(object, key) {
          const value = stored(key);
          return value === null ? getOwnPropertyDescriptor(object, key) : property(value);
        },
        ownKeys(object) {
          const keys = area.keys === undefined ? arrayFrom({ length: area.length }, (_, index) => area.key(index)) : [...area.keys()];
          return keys.filter(key => key !== null && !has(target, key)).concat(ownKeys(object));
        },
        preventExtensions() { return false; },
      });
      register(storage, area);
      return storage;
    }
    function StorageEvent(type, options = undefined) {
      if (!new.target || arguments.length === 0) throw new DOMTypeError("StorageEvent requires an event type and new");
      return construct(Implementation, [type, options], new.target);
    }
    const descriptors = Object.getOwnPropertyDescriptors(Implementation.prototype);
    delete descriptors.constructor;
    const initializer = descriptors.initStorageEvent.value;
    descriptors.initStorageEvent.value = function initStorageEvent(type, ...args) {
      if (arguments.length === 0) throw new DOMTypeError("initStorageEvent requires an event type");
      return initializer.call(this, type, ...args);
    };
    Object.setPrototypeOf(StorageEvent, Object.getPrototypeOf(Implementation));
    Object.setPrototypeOf(StorageEvent.prototype, Object.getPrototypeOf(Implementation.prototype));
    Object.defineProperties(StorageEvent.prototype, descriptors);
    return { Storage, StorageEvent, expose };
  })`);
  const create = storageScript.runInContext(context) as (implementation: typeof StorageEvent) => {
    Storage: object;
    StorageEvent: typeof StorageEvent;
    expose: (area: StorageAreaLike) => object;
  };
  const { Storage, StorageEvent: event, expose } = create(StorageEvent);
  const areas = new WeakMap<StorageAreaLike, () => object>();
  for (const property of ["localStorage", "sessionStorage"]) {
    const area = sandbox[property] as StorageAreaLike;
    let storage: object | undefined;
    const get = () => storage ??= expose(area);
    areas.set(area, get);
    Object.defineProperty(sandbox, property, { get, configurable: true, enumerable: true });
  }
  realms.set(sandbox, { window, event, areas });
  sandbox["Storage"] = Storage;
  sandbox["StorageEvent"] = event;
}

export function documentStorage(
  sandbox: Record<string, unknown>,
  area: StorageAreaLike,
  url: () => string,
): StorageAreaLike {
  const setTimeout = sandbox["setTimeout"] as ((task: () => void, delay: number) => unknown) | undefined;
  if (area.bindDocument === undefined || setTimeout === undefined) return area;
  let connected = true;
  const { storage, disconnect } = area.bindDocument(url, change => {
    setTimeout(() => {
      if (!connected) return;
      const realm = realms.get(sandbox);
      if (realm === undefined) return;
      const { event: StorageEvent, window } = realm;
      const event = new StorageEvent("storage", { ...change, storageArea: realm.areas.get(storage)?.() ?? null });
      event._setTrusted(true);
      event._setTarget(window);
      event._setCurrentTarget(window);
      event._setPhase(2);
      dispatchWindowListeners(sandbox, event, true);
      dispatchWindowListeners(sandbox, event, false);
      event._setPhase(0);
      event._setCurrentTarget(null);
    }, 0);
  });
  const cleanup = bindings.get(sandbox) ?? [];
  cleanup.push(() => {
    connected = false;
    disconnect();
  });
  bindings.set(sandbox, cleanup);
  return storage;
}

export function disconnectDocumentStorage(sandbox: object): void {
  for (const disconnect of bindings.get(sandbox) ?? []) disconnect();
  bindings.delete(sandbox);
  realms.delete(sandbox);
}
