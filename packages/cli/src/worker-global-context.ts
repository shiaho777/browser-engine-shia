import vm from "node:vm";
import { EventTarget } from "@browser-engine/guest";

type WorkerScopeName = "DedicatedWorkerGlobalScope" | "SharedWorkerGlobalScope" | "ServiceWorkerGlobalScope";

export function createWorkerGlobalContext(name: WorkerScopeName): vm.Context {
  const direct = vm.constants?.DONT_CONTEXTIFY;
  const context = direct === undefined ? vm.createContext({}) : vm.createContext(direct);
  Object.assign(context, { EventTarget, URL, URLSearchParams, TextEncoder, TextDecoder });
  vm.runInContext(`(() => {
    const scope = globalThis;
    const WorkerGlobalScope = class WorkerGlobalScope extends EventTarget {
      constructor() { throw new TypeError("Illegal constructor"); }
    };
    const ${name} = class ${name} extends WorkerGlobalScope {};
    const self = {
      get() {
        if (this !== scope) throw new TypeError("Illegal invocation");
        return scope;
      },
      enumerable: true,
      configurable: true,
    };
    Object.defineProperty(WorkerGlobalScope.prototype, "self", self);
    Object.assign(scope, { WorkerGlobalScope, ${name} });
    Object.setPrototypeOf(scope, ${name}.prototype);
    ${direct === undefined ? 'Object.defineProperty(scope, "self", self);' : ""}
  })()`, context);
  return context;
}
