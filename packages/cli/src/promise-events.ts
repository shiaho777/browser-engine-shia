import vm from "node:vm";
import { AsyncLocalStorage } from "node:async_hooks";
import { promiseHooks } from "node:v8";
import { PromiseRejectionEvent } from "@browser-engine/guest";

type RejectionReporter = (type: "unhandledrejection" | "rejectionhandled", reason: unknown, promise: Promise<unknown>) => void;
const promiseRealms = new WeakMap<object, RejectionReporter | null>();
const reportedRejections = new WeakMap<Promise<unknown>, { prototype: object; reason: unknown; dispatched: boolean }>();
let pendingCount = 0;
let stopTracker: (() => void) | undefined;
const collectedRejections = new FinalizationRegistry(() => releaseRejection());
const scriptErrorPolicy = new AsyncLocalStorage<boolean>();
let realmScript: vm.Script | undefined;

export function mutedScriptErrors(): boolean {
  return scriptErrorPolicy.getStore() === true;
}

export function withMutedScriptErrors<T>(muted: boolean, task: () => T): T {
  return muted === mutedScriptErrors() ? task() : scriptErrorPolicy.run(muted, task);
}

function releaseRejection(): void {
  pendingCount -= 1;
  if (pendingCount === 0) {
    stopTracker?.();
    stopTracker = undefined;
  }
}

function trackRejection(promise: Promise<unknown>): void {
  pendingCount += 1;
  collectedRejections.register(promise, null, promise);
  if (stopTracker === undefined) {
    stopTracker = promiseHooks.onInit((_child, parent) => {
      if (parent !== undefined) reportHandledRejection(parent);
    }) as () => void;
  }
}

function reportUnhandledRejection(reason: unknown, promise: Promise<unknown>): void {
  for (let prototype = Object.getPrototypeOf(promise) as object | null; prototype !== null; prototype = Object.getPrototypeOf(prototype) as object | null) {
    const report = promiseRealms.get(prototype);
    if (report === undefined) continue;
    if (mutedScriptErrors()) return;
    if (report !== null) {
      reportedRejections.set(promise, { prototype, reason, dispatched: false });
      trackRejection(promise);
      report("unhandledrejection", reason, promise);
    }
    return;
  }
  if (process.listenerCount("unhandledRejection") === 1) {
    queueMicrotask(() => { throw reason instanceof Error ? reason : new Error("Unhandled promise rejection", { cause: reason }); });
  }
}

function reportHandledRejection(promise: Promise<unknown>): void {
  const reported = reportedRejections.get(promise);
  if (reported === undefined) return;
  reportedRejections.delete(promise);
  collectedRejections.unregister(promise);
  releaseRejection();
  if (reported.dispatched) promiseRealms.get(reported.prototype)?.("rejectionhandled", reported.reason, promise);
}

export function registerPromiseRealm(context: vm.Context, sandbox: Record<string, unknown>,
  schedule: (task: () => void) => void = task => { setImmediate(task); }): () => void {
  realmScript ??= new vm.Script(`({ prototype: Promise.prototype, Constructor: (${Function.prototype.toString.call(PromiseRejectionEvent)}) })`);
  const { prototype, Constructor } = realmScript.runInContext(context) as {
    prototype: object;
    Constructor: typeof PromiseRejectionEvent;
  };
  const trace = process.env["SHIA_PROMISE_TRACE"] === "1";
  const promiseShape = (value: unknown): object => {
    const ctor = value as { name?: unknown; all?: unknown; allSettled?: unknown; resolve?: unknown } | undefined;
    return { type: typeof value, name: ctor?.name, all: typeof ctor?.all, allSettled: typeof ctor?.allSettled, resolve: typeof ctor?.resolve };
  };
  if (trace) console.error("[shia-promise]", JSON.stringify({ event: "initial", ...promiseShape(sandbox["Promise"]) }));
  sandbox["PromiseRejectionEvent"] = Constructor;
  let active = true;
  const dispatch = sandbox["dispatchEvent"] as ((event: object) => boolean) | undefined;
  const log = (sandbox["console"] as { error?: (value: unknown) => void } | undefined)?.error;
  promiseRealms.set(prototype, (type, reason, promise) => schedule(() => {
    if (!active) return;
    if (type === "unhandledrejection") {
      const record = reportedRejections.get(promise);
      if (record === undefined) return;
    }
    if (trace && String(reason).includes("Promise")) {
      console.error("[shia-promise]", JSON.stringify({ event: type, ...promiseShape(sandbox["Promise"]),
        message: String(reason).slice(0, 240) }));
    }
    const event = new Constructor(type, { cancelable: type === "unhandledrejection", reason, promise });
    event._setTrusted(true);
    const target = sandbox["window"] ?? sandbox["self"] ?? sandbox;
    event._setTarget(target);
    event._setCurrentTarget(target);
    event._setPhase(2);
    event._setComposedPath([target]);
    let accepted: boolean | undefined;
    try { accepted = dispatch?.(event); }
    finally {
      event._setCurrentTarget(null);
      event._setPhase(0);
      event._setComposedPath([]);
    }
    if (type === "unhandledrejection") {
      const record = reportedRejections.get(promise);
      if (record !== undefined) record.dispatched = true;
      if (accepted !== false) log?.(reason);
    }
  }));
  if (!process.listeners("unhandledRejection").includes(reportUnhandledRejection)) {
    process.on("unhandledRejection", reportUnhandledRejection);
  }
  if (!process.listeners("rejectionHandled").includes(reportHandledRejection)) {
    process.on("rejectionHandled", reportHandledRejection);
  }
  return () => { active = false; promiseRealms.set(prototype, null); };
}
