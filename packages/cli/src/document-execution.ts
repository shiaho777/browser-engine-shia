import { AsyncLocalStorage } from "node:async_hooks";
import type { NavigationDocument, NavigationHost } from "./event-loop.js";

const activeDocument = new AsyncLocalStorage<NavigationDocument>();
const functionDocuments = new WeakMap<object, NavigationDocument>();

export function bindDocumentFunctionPrototype(prototype: object, document: NavigationDocument): void {
  functionDocuments.set(prototype, document);
}

export function documentForCallback(callback: object): NavigationDocument | undefined {
  try {
    const seen = new Set<object>();
    let prototype: object | null = Object.getPrototypeOf(callback);
    while (prototype !== null && !seen.has(prototype)) {
      const document = functionDocuments.get(prototype);
      if (document !== undefined) return document;
      seen.add(prototype);
      prototype = Object.getPrototypeOf(prototype);
    }
    return undefined;
  } catch {
    return undefined;
  }
}

export function documentExecuting(): NavigationDocument | undefined {
  return activeDocument.getStore();
}

export function runInDocument<T>(document: NavigationDocument | undefined, callback: () => T): T {
  return document === undefined || activeDocument.getStore() === document ? callback() : activeDocument.run(document, callback);
}

export function viewForDocument(document: NavigationDocument, host: NavigationHost | undefined, window: object): object | null {
  if (host?.hasDocumentView?.(document) === false) return null;
  const requester = documentExecuting();
  if (requester === undefined || requester === document || host?.windowViewFor === undefined) return window;
  return host.windowViewFor(requester);
}
