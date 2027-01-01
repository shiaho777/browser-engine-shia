import { coerceGuestString, defaultsToPassive, ErrorEvent, Event, withPassiveListener } from "@browser-engine/guest";
import type { EventTarget } from "@browser-engine/guest";
import { documentExecuting, runInDocument } from "./document-execution.js";
import type { NavigationDocument } from "./event-loop.js";
import { mutedScriptErrors, withMutedScriptErrors } from "./promise-events.js";

type Listener = ((event: unknown) => unknown) | { handleEvent: (event: unknown) => unknown };
type Entry = { readonly listener: Listener; readonly capture: boolean; readonly once: boolean; readonly passive: boolean;
  readonly document: NavigationDocument | undefined; readonly muted: boolean };

const windowEvents = new WeakMap<object, {
  dispatch: (event: unknown, capture?: boolean) => boolean;
  reset: () => void;
}>();
const currentEvents = new WeakMap<object, unknown>();
const documentExceptionReporters = new WeakMap<NavigationDocument, (error: unknown, muted?: boolean) => void>();

export function reportDocumentException(document: NavigationDocument | undefined, error: unknown, muted?: boolean): boolean {
  const reporter = document === undefined ? undefined : documentExceptionReporters.get(document);
  if (reporter === undefined) return false;
  reporter(error, muted);
  return true;
}

export function installWindowCurrentEvent(window: object): void {
  Object.defineProperty(window, "event", {
    configurable: true,
    enumerable: true,
    get: () => currentEvents.get(window),
    set(value: unknown): void {
      Object.defineProperty(window, "event", { value, writable: true, enumerable: true, configurable: true });
    },
  });
}

export function replaceCurrentEvent(window: object, event: unknown): unknown {
  const previous = currentEvents.get(window);
  if (event === undefined) currentEvents.delete(window);
  else currentEvents.set(window, event);
  return previous;
}

export function resetWindowListeners(sandbox: object): void {
  windowEvents.get(sandbox)?.reset();
}

export function dispatchWindowListeners(sandbox: object, event: unknown, capture: boolean): void {
  windowEvents.get(sandbox)?.dispatch(event, capture);
}

export function installWindowListeners(sandbox: Record<string, unknown>, document?: NavigationDocument,
  worker?: { readonly reportException: (error: unknown) => void },
  viewFor?: (requester: NavigationDocument) => object | null): void {
  const listeners = new Map<string, Entry[]>();
  let reportingError = false;
  const observed = new Set(["load", "error", "hashchange", "message", "storage", "beforeunload", "pagehide", "pageshow", "unload", "focus", "blur", "resize", "scroll", "unhandledrejection", "rejectionhandled"]);
  const reset = (): void => {
    listeners.clear();
    for (const type of observed) {
      const name = `on${type}`;
      if (Object.getOwnPropertyDescriptor(sandbox, name)?.writable === true) sandbox[name] = null;
    }
  };
  sandbox["addEventListener"] = (type: unknown, fn: unknown, options?: Parameters<EventTarget["addEventListener"]>[2]): void => {
    if (typeof fn !== "function" && !(fn !== null && typeof fn === "object" && "handleEvent" in fn &&
        typeof fn.handleEvent === "function")) return;
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const once = typeof options === "object" && options?.once === true;
    const signal = typeof options === "object" ? options?.signal : undefined;
    if (signal?.aborted) return;
    const key = String(type);
    const configuredPassive = typeof options === "object" ? options?.passive : undefined;
    const passive = configuredPassive === undefined ? defaultsToPassive(key) : Boolean(configuredPassive);
    observed.add(key);
    const list = listeners.get(key) ?? [];
    if (list.some((entry) => entry.listener === fn && entry.capture === capture)) return;
    const entry = { listener: fn as Listener, capture, once, passive, document: documentExecuting() ?? document, muted: mutedScriptErrors() };
    list.push(entry);
    listeners.set(key, list);
    signal?.addEventListener("abort", () => {
      const index = list.indexOf(entry);
      if (index >= 0) list.splice(index, 1);
    }, { once: true });
  };
  sandbox["removeEventListener"] = (type: unknown, fn: unknown, options?: boolean | EventListenerOptions): void => {
    const list = listeners.get(String(type));
    if (list === undefined) return;
    const capture = typeof options === "boolean" ? options : options?.capture === true;
    const index = list.findIndex((entry) => entry.listener === fn && entry.capture === capture);
    if (index >= 0) list.splice(index, 1);
  };
  const reportException = (error: unknown, muted = mutedScriptErrors()): void => {
    if (worker !== undefined) {
      worker.reportException(error);
      return;
    }
    const console = sandbox["console"] as { error?: (value: unknown) => void } | undefined;
    if (reportingError) {
      console?.error?.(error);
      return;
    }
    const value = error as { message?: unknown; stack?: unknown } | null;
    const message = typeof value?.message === "string" ? value.message : String(error);
    const frame = typeof value?.stack === "string" ? /((?:https?|file):\/\/[^\s)]+?):(\d+):(\d+)(?=[\s)]|$)/.exec(value.stack) : null;
    const event = new ErrorEvent("error", muted ? { cancelable: true, message: "Script error." }
      : { cancelable: true, message, error, filename: frame?.[1] ?? "", lineno: Number(frame?.[2] ?? 0), colno: Number(frame?.[3] ?? 0) });
    const target = sandbox["window"] ?? sandbox;
    event._setTrusted(true);
    event._setTarget(target);
    event._setCurrentTarget(target);
    event._setPhase(2);
    reportingError = true;
    try {
      if ((sandbox["dispatchEvent"] as (event: ErrorEvent) => boolean)(event)) console?.error?.(error);
    } finally {
      reportingError = false;
      event._setCurrentTarget(null);
      event._setPhase(0);
    }
  };
  if (document !== undefined) documentExceptionReporters.set(document, reportException);
  const dispatch = (event: unknown, phase?: boolean): boolean => {
    const type = event !== null && typeof event === "object" && "type" in event
      ? coerceGuestString(event.type) : coerceGuestString(event);
    const receiver = event !== null && typeof event === "object" && "currentTarget" in event
      ? event.currentTarget ?? sandbox : sandbox;
    const ev = event !== null && typeof event === "object" ? event as {
      preventDefault?: unknown;
      defaultPrevented?: boolean;
      cancelable?: boolean;
      returnValue?: unknown;
    } : undefined;
    if (ev !== undefined && typeof ev.preventDefault !== "function") {
      ev.preventDefault = (): void => { if (ev.cancelable === true) ev.defaultPrevented = true; };
    }
    const list = listeners.get(type) ?? [];
    const stopped = (): boolean => event instanceof Event && event._immediatePropagationStopped();
    const invoke = (capture: boolean): void => {
      for (const entry of [...list]) {
        if (stopped()) break;
        if (entry.capture !== capture || !list.includes(entry)) continue;
        if (entry.once) list.splice(list.indexOf(entry), 1);
        try {
          const { listener } = entry;
          runInDocument(entry.document, () => withMutedScriptErrors(entry.muted, () => withPassiveListener(event, entry.passive, () => {
            const view = entry.document === undefined || entry.document === document ? null : viewFor?.(entry.document) ?? null;
            const window = sandbox["window"] ?? sandbox;
            const projected = view !== null && event instanceof Event && (receiver === window || receiver === sandbox);
            const target = projected ? event.target : null;
            const current = projected ? event.currentTarget : null;
            const path = projected ? event.composedPath() : [];
            if (projected) {
              if (target === window || target === sandbox) event._setTarget(view);
              event._setCurrentTarget(view);
              event._setComposedPath(path.map(item => item === window || item === sandbox ? view : item));
            }
            try {
              if (typeof listener === "function") listener.call(projected ? view : receiver, event);
              else listener.handleEvent(event);
            } finally {
              if (projected) {
                event._setTarget(target);
                event._setCurrentTarget(current);
                event._setComposedPath(path);
              }
            }
          })));
        } catch (error) {
          reportException(error, entry.muted);
          continue;
        }
      }
    };
    let prevented = false;
    if (phase !== false) invoke(true);
    const property = sandbox[`on${type}`];
    if (phase !== true && !stopped() && typeof property === "function") {
      try {
        if (type === "error" && event instanceof ErrorEvent) {
          const handler = property as (...args: unknown[]) => unknown;
          prevented = runInDocument(document, () => handler.call(sandbox, event.message, event.filename, event.lineno, event.colno, event.error)) === true;
        } else {
          const value = runInDocument(document, () => (property as (event: unknown) => unknown).call(receiver, event));
          prevented = typeof value === "string" || value === false;
          if (value === false && phase === false && event instanceof Event) event.preventDefault();
        }
      } catch (error) {
        reportException(error);
        prevented = false;
      }
    }
    if (phase !== true) invoke(false);
    return !(prevented || ev?.defaultPrevented === true || ev?.returnValue === false || typeof ev?.returnValue === "string");
  };
  sandbox["dispatchEvent"] = (event: unknown) => {
    const previous = replaceCurrentEvent(sandbox, event);
    try { return dispatch(event); }
    finally { replaceCurrentEvent(sandbox, previous); }
  };
  sandbox["onerror"] = null;
  sandbox["onunhandledrejection"] = null;
  sandbox["onrejectionhandled"] = null;
  if (worker === undefined) {
    sandbox["onload"] = null;
    sandbox["onhashchange"] = null;
    sandbox["onstorage"] = null;
  }
  windowEvents.set(sandbox, { dispatch, reset });
}
