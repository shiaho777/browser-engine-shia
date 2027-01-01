/**
 * wpt-suite.ts — the OFFICIAL Web Platform Tests importer + runner.
 *
 * This ingests real WPT test files — the `.html` testharness format and the
 * `.window.js` / `.any.js` script formats — exactly as they ship in the
 * web-platform-tests repository, and runs them against this engine on real V8,
 * scoring per-subtest PASS/FAIL the way wptrunner does. Point {@link
 * runWptDirectory} at a real `wpt/` checkout and it walks the tree, resolving
 * each test's `<script src>` includes against the checkout (the shared
 * `/resources/testharness.js` is satisfied by our own harness; other includes
 * are read from disk), and aggregates the results.
 *
 * Honesty: the engine is NOT a full browser, so tests exercising APIs it does
 * not implement (e.g. `document.createElement`, events) report ERROR — exactly
 * as a partial implementation scores against WPT. The runner is the real thing;
 * the pass rate is whatever the engine genuinely earns. We do not vendor the
 * multi-gigabyte suite; we vendor a few real-format fixtures to prove the
 * importer and let it run any checkout you provide.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import vm from "node:vm";

import { DEFAULT_MEDIA_ENVIRONMENT } from "@browser-engine/css-parser";
import { FineSession } from "./fine.js";
import { buildDocumentApi } from "./script.js";
import { registerPromiseRealm } from "./event-loop.js";
import { CSS } from "./css-supports.js";
import { createMatchMedia } from "./match-media.js";
import { createMediaPreferences } from "./preferences.js";
import { installConstructableStylesheets } from "./constructable-sheet.js";
import { createStageTraceCollector, type StageTrace } from "./stage-trace.js";
import { createAssertions, WptAssertionError } from "./testharness.js";
import {
  AbortController,
  AbortSignal,
  CompositionEvent,
  CustomEvent,
  DOMException,
  Event,
  EventTarget,
  FocusEvent,
  InputEvent,
  KeyboardEvent,
  MouseEvent,
  UIEvent,
  WheelEvent,
} from "@browser-engine/guest";
import type { WptReport, WptSubtest } from "./wpt.js";

/** Aggregate result of running a directory of WPT tests. */
export interface WptSuiteReport {
  readonly files: number;
  readonly subtests: number;
  readonly passed: number;
  readonly failed: number;
  readonly errored: number;
  readonly harnessErrors: number;
  /** Per-file reports, keyed by the test's path relative to the suite root. */
  readonly byFile: ReadonlyMap<string, WptReport>;
  /** Optional aggregate query trace across every WPT file in this suite run. */
  readonly trace?: StageTrace;
}

/** Options for WPT suite execution. */
export interface WptSuiteOptions {
  /**
   * Attach query-stage trace evidence. The trace observes the fine-grained
   * session WPT actually uses, and performs one final render per file so
   * qFinePaint/qFineLayout evidence is present even for pure DOM assertions.
   */
  readonly trace?: boolean;
  /** Document URL used for URL/base resolution inside the engine. */
  readonly documentUrl?: string;
  readonly officialHarness?: string;
  readonly resourceRoot?: string;
  readonly runPage?: WptPageRunner;
  readonly pageFiles?: ReadonlySet<string>;
}

export type WptPageRunner = (file: string, resourceRoot: string) => Promise<WptReport>;

/** How to resolve a support resource include to its source text (or `undefined`). */
export type ResourceResolver = (src: string) => string | undefined;
const encodeResource = (s: string): Uint8Array => new TextEncoder().encode(s);

/** Resource paths that OUR harness supplies, so a real include of them is a no-op. */
function isHarnessResource(src: string, official = false): boolean {
  return official ? /(?:^|\/)testharness(?:report)?\.js(?:$|[?#])/.test(src)
    : /testharness(report)?\.js|testdriver|\/common\/|idlharness/.test(src);
}

// ---------------------------------------------------------------------------
// Async harness — full testharness `test` / `async_test` / `promise_test`.
// ---------------------------------------------------------------------------

interface AsyncHarness {
  readonly globals: Record<string, unknown>;
  readonly subtests: WptSubtest[];
  /** Resolves once every async/promise subtest has settled (or timed out). */
  settle(timeoutMs: number): Promise<void>;
}

function buildAsyncHarness(): AsyncHarness {
  const subtests: WptSubtest[] = [];
  const pending: Promise<void>[] = [];

  const push = (name: string, status: WptSubtest["status"], message: string | null): void => {
    subtests.push({ name, status, message });
  };
  const classify = (error: unknown): WptSubtest => ({
    name: "",
    status: error instanceof WptAssertionError ? "FAIL" : "ERROR",
    message: error instanceof Error ? error.message : String(error),
  });

  /** The per-test tool object (`t`): the real harness binds it as `this` AND
   * passes it as the first test argument. */
  interface TestTools {
    step(f: unknown, ...args: unknown[]): unknown;
    step_func(f: unknown): (...args: unknown[]) => unknown;
    step_func_done(f: unknown): (...args: unknown[]) => void;
    unreached_func(msg?: unknown): () => void;
    timeout(): void;
    set_timeout(f: unknown, ms?: unknown): void;
    step_timeout(f: unknown, ms?: unknown): number | undefined;
    done(): void;
    add_cleanup(f: unknown): void;
  }

  const makeTools = (finish: (status: WptSubtest["status"], message: string | null) => void): TestTools => {
    // Cleanup functions run once, when the test settles (real testharness
    // semantics — without them, tests that mutate the document pollute every
    // later test in the same file).
    const cleanups: Array<() => void> = [];
    let settled = false;
    const settle = (status: WptSubtest["status"], message: string | null): void => {
      if (settled) return;
      settled = true;
      const list = cleanups.splice(0);
      for (const cleanup of list) {
        try {
          cleanup();
        } catch {
          // Cleanup errors must not mask the test result.
        }
      }
      finish(status, message);
    };
    const tools: TestTools = {
      step(f, ...args) {
        try {
          return typeof f === "function" ? (f as (...a: unknown[]) => unknown)(...args) : undefined;
        } catch (e) {
          const c = classify(e);
          settle(c.status, c.message);
          return undefined;
        }
      },
      step_func(f) {
        return (...args: unknown[]) => tools.step(f, ...args);
      },
      step_func_done(f) {
        return (...args: unknown[]) => {
          tools.step(f, ...args);
          settle("PASS", null);
        };
      },
      unreached_func(msg) {
        return () =>
          settle("FAIL", `unreached: ${String(msg)}`);
      },
      timeout() {
        settle("FAIL", "Test timed out");
      },
      set_timeout(f, ms) {
        if (typeof f === "function") setTimeout(() => tools.step(f), Number(ms) || 0);
      },
      step_timeout(f, ms) {
        if (typeof f !== "function") return undefined;
        return setTimeout(() => {
          tools.step(f);
        }, Number(ms) || 0) as unknown as number;
      },
      done() {
        settle("PASS", null);
      },
      add_cleanup(f) {
        if (typeof f === "function") cleanups.push(f as () => void);
      },
    };
    return tools;
  };

  // Tests in one file share document state. Run them in source order, one at a
  // time, so a later promise_test cannot mutate state under an earlier one.
  const jobs: Array<() => Promise<void>> = [];
  let draining: Promise<void> | null = null;
  const enqueue = (job: () => Promise<void>): void => {
    jobs.push(job);
  };
  const startDrain = async (): Promise<void> => {
    if (draining !== null) return draining;
    draining = (async () => {
      while (jobs.length > 0) {
        const job = jobs.shift();
        if (job !== undefined) await job();
      }
    })();
    try {
      await draining;
    } finally {
      draining = null;
    }
    return undefined;
  };

  // testharness `test()` runs the body immediately, so script statements between
  // calls observe and change the document the same way a browser does.
  const test = (func: unknown, name: unknown): void => {
    if (typeof func !== "function") return;
    const n = typeof name === "string" ? name : "(unnamed test)";
    const outcome: { status?: WptSubtest["status"]; message?: string | null } = {};
    const tools = makeTools((status, message) => {
      outcome.status ??= status;
      outcome.message ??= message;
    });
    try {
      (func as (this: TestTools, t: TestTools) => void).call(tools, tools);
    } catch (e) {
      const c = classify(e);
      push(n, c.status, c.message);
      return;
    }
    if (outcome.status !== undefined) push(n, outcome.status, outcome.message ?? null);
    else push(n, "PASS", null);
  };

  const asyncTest = (func: unknown, name: unknown): object => {
    const n = typeof name === "string" ? name : (typeof func === "string" ? func : "(unnamed async_test)");
    let settled = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    pending.push(done);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: WptSubtest["status"], message: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      push(n, status, message);
      resolveDone();
    };
    const t = makeTools(finish);
    enqueue(() => {
      timer = setTimeout(() => finish("ERROR", "Test timed out"), 5000);
      if (typeof func === "function") t.step(func, t);
      return done;
    });
    return t;
  };

  const promiseTest = (func: unknown, name: unknown): void => {
    const n = typeof name === "string" ? name : "(unnamed promise_test)";
    if (typeof func !== "function") return;
    let settled = false;
    let resolveDone!: () => void;
    const done = new Promise<void>((r) => (resolveDone = r));
    pending.push(done);
    let timer: ReturnType<typeof setTimeout> | undefined;
    const finish = (status: WptSubtest["status"], message: string | null): void => {
      if (settled) return;
      settled = true;
      if (timer !== undefined) clearTimeout(timer);
      push(n, status, message);
      resolveDone();
    };
    enqueue(() => {
      timer = setTimeout(() => finish("ERROR", "Test timed out"), 5000);
      const tools = makeTools(finish);
      void Promise.resolve()
        .then(() => (func as (this: TestTools, t: TestTools) => unknown).call(tools, tools))
        .then(
          () => finish("PASS", null),
          (e: unknown) => {
            const c = classify(e);
            finish(c.status, c.message);
          },
        );
      return done;
    });
  };

  const globals: Record<string, unknown> = {
    ...createAssertions(),
    test,
    async_test: asyncTest,
    promise_test: promiseTest,
    setup: () => undefined,
    done: () => undefined,
    add_completion_callback: () => undefined,
    step_timeout: (f: unknown, ms: unknown) =>
      typeof f === "function" ? setTimeout(f as () => void, Number(ms) || 0) : 0,
    setTimeout: (f: unknown, ms: unknown) =>
      typeof f === "function" ? setTimeout(f as () => void, Number(ms) || 0) : 0,
    clearTimeout: (id: unknown) => clearTimeout(id as ReturnType<typeof setTimeout>),
    queueMicrotask: (f: unknown) => {
      if (typeof f === "function") queueMicrotask(f as () => void);
    },
  };

  const settle = async (timeoutMs: number): Promise<void> => {
    const timeout = new Promise<void>((r) => setTimeout(r, timeoutMs));
    const done = (async () => {
      while (jobs.length > 0 || draining !== null) await startDrain();
    })();
    await Promise.race([done, timeout]);
  };

  return { globals, subtests, settle };
}

// ---------------------------------------------------------------------------
// Running one test file.
// ---------------------------------------------------------------------------

/** Extract `<script>` blocks (inline content and `src` references) in order. */
export function extractScripts(html: string): { src?: string; content: string }[] {
  const scripts: { src?: string; content: string }[] = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script>/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(html)) !== null) {
    const attrs = m[1] ?? "";
    const srcMatch = /\bsrc\s*=\s*(?:"([^"]+)"|'([^']+)'|([^\s>]+))/i.exec(attrs);
    const src = srcMatch?.[1] ?? srcMatch?.[2] ?? srcMatch?.[3];
    if (src !== undefined) {
      scripts.push({ src, content: "" });
    } else {
      scripts.push({ content: m[2] ?? "" });
    }
  }
  return scripts;
}

/** The `<body>` (or whole doc) HTML to parse as the test's DOM, scripts stripped. */
function documentHtml(html: string): string {
  return html.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "");
}

/**
 * Run one WPT testharness HTML test. Inline scripts run in order; `<script src>`
 * to shared harness files is a no-op (we provide the harness), other includes
 * are resolved via `resolveResource` (read from the checkout). Returns the
 * per-subtest report.
 */
export async function runWptHtml(
  html: string,
  resolveResource?: ResourceResolver,
  options: WptSuiteOptions = {},
): Promise<WptReport> {
  const collector = options.trace === true ? createStageTraceCollector() : undefined;
  // The guest vm context exists only after the sandbox is assembled below, so
  // the inline-handler compiler closes over a slot assigned right after.
  let guestContext: vm.Context | null = null;
  const windowTarget = new EventTarget();
  const reportError = (error: unknown): void => {
    const message = typeof error === "object" && error !== null && "message" in error && typeof error.message === "string"
      ? error.message : String(error);
    const onerror = guestContext?.["onerror"] as unknown;
    if (typeof onerror === "function" && (onerror as (...args: unknown[]) => unknown)(message, options.documentUrl, 0, 0, error) === true) return;
    windowTarget.dispatchEvent(Object.assign(new Event("error", { cancelable: true }), { error, message }));
  };
  const session = new FineSession(
    documentHtml(html),
    options.documentUrl ?? "wpt://doc",
    {
      ...(collector === undefined ? {} : { onQuery: collector.onQuery }),
      loadExternalSheet: (href) => {
        const source = resolveResource?.(href);
        return source === undefined ? undefined : encodeResource(source);
      },
    },
  );
  const frameSlot: { current: (cb: (time: number) => void) => void } = {
    current: (cb) => queueMicrotask(() => cb(performance.now())),
  };
  const { document, globals, installNamedProperties, bindWsRealm, disposeDocumentResources } = buildDocumentApi(session, {
    scheduleFrame: (cb) => frameSlot.current(cb),
    queueMicrotask,
    onListenerError: reportError,
    inlineHandlerCompiler: (body): unknown => vm.runInContext(`(function (event) {\n${body}\n})`, guestContext as vm.Context),
    // a/area activation navigates: update the sandbox location and fire a
    // hashchange at the window (only when the fragment actually changed).
    hashNavigator: (fragment) => {
      const oldURL = String(sandboxLocation["href"]);
      const base = oldURL.split("#")[0] ?? oldURL;
      const newURL = fragment === "" ? base : `${base}#${fragment}`;
      if (newURL === oldURL) return;
      sandboxLocation["href"] = newURL;
      const handler = sandbox["onhashchange"];
      if (typeof handler === "function") (handler as (e: unknown) => void)({ oldURL, newURL });
    },
  });
  const official = options.officialHarness !== undefined;
  const harness = official ? undefined : buildAsyncHarness();
  const sandbox: Record<string, unknown> = { document, ...globals, ...harness?.globals };
  const sandboxLocation: Record<string, unknown> = {
    href: options.documentUrl ?? "wpt://doc",
    get origin() { return new URL(String(this["href"])).origin; },
    get pathname() { return new URL(String(this["href"])).pathname; },
    get protocol() { return new URL(String(this["href"])).protocol; },
    get host() { return new URL(String(this["href"])).host; },
    get search() { return new URL(String(this["href"])).search; },
    get hash() {
      const href = String(this["href"]);
      const index = href.indexOf("#");
      return index === -1 ? "" : href.slice(index);
    },
    set hash(value) {
      const base = String(this["href"]).split("#")[0];
      this["href"] = value.startsWith("#") ? base + value : base + "#" + value;
    },
  };
  sandbox["location"] = sandboxLocation;
  sandbox["self"] = sandbox;
  sandbox["globalThis"] = sandbox;
  sandbox["window"] = sandbox;
  sandbox["parent"] = sandbox;
  sandbox["top"] = sandbox;
  // Real event-platform constructors: tests build targets and synthetic events
  // directly (`new EventTarget()`, `new Event("x")`), and abortable listener
  // options need the abort surface (DOM §3.2). The sandbox itself is the
  // `window` object and Window implements EventTarget, so the window-level
  // listener methods dispatch through an internal target.
  sandbox["EventTarget"] = EventTarget;
  sandbox["Event"] = Event;
  sandbox["CustomEvent"] = CustomEvent;
  sandbox["UIEvent"] = UIEvent;
  sandbox["MouseEvent"] = MouseEvent;
  sandbox["KeyboardEvent"] = KeyboardEvent;
  sandbox["FocusEvent"] = FocusEvent;
  sandbox["InputEvent"] = InputEvent;
  sandbox["AbortController"] = AbortController;
  sandbox["AbortSignal"] = AbortSignal;
  sandbox["DOMException"] = DOMException;
  sandbox["WheelEvent"] = WheelEvent;
  sandbox["CompositionEvent"] = CompositionEvent;
  sandbox["performance"] = { now: () => performance.now(), timeOrigin: 0 };
  const animationFrameQueue: Array<(time: number) => void> = [];
  let animationFrameScheduled = false;
  const requestAnimationFrame = (fn: unknown): number => {
    if (typeof fn !== "function") return 0;
    animationFrameQueue.push(fn as (time: number) => void);
    if (!animationFrameScheduled) {
      animationFrameScheduled = true;
      setTimeout(() => {
        animationFrameScheduled = false;
        const batch = animationFrameQueue.splice(0);
        const time = performance.now();
        for (const callback of batch) callback(time);
      }, 0);
    }
    return animationFrameQueue.length;
  };
  sandbox["requestAnimationFrame"] = requestAnimationFrame;
  frameSlot.current = (cb) => {
    requestAnimationFrame(cb);
  };
  const mediaPreferences = createMediaPreferences();
  sandbox["navigator"] = { preferences: mediaPreferences.api };
  sandbox["matchMedia"] = createMatchMedia(() => mediaPreferences.environment(DEFAULT_MEDIA_ENVIRONMENT));
  sandbox["CSS"] ??= CSS;
  installConstructableStylesheets(sandbox);
  sandbox["addEventListener"] = windowTarget.addEventListener.bind(windowTarget);
  sandbox["removeEventListener"] = windowTarget.removeEventListener.bind(windowTarget);
  sandbox["dispatchEvent"] = (event: Event | { type: string; reason?: unknown; promise?: unknown; cancelable?: boolean }) => {
    if (event instanceof Event) return windowTarget.dispatchEvent(event);
    const notification = Object.assign(new Event(event.type, { cancelable: event.cancelable === true }), {
      reason: event.reason, promise: event.promise,
    });
    return windowTarget.dispatchEvent(notification);
  };

  let harnessError: string | null = null;
  let subtests: readonly WptSubtest[] = harness?.subtests ?? [];
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const registerTimer = (fn: unknown, delay: unknown, ...args: unknown[]): ReturnType<typeof setTimeout> => {
    if (typeof fn !== "function") throw new TypeError("Timer callback must be a function");
    const callback = fn as (...values: unknown[]) => void;
    const timer = setTimeout(() => {
      timers.delete(timer);
      try { callback(...args); }
      catch (error) { reportError(error); }
    }, Number(delay) || 0);
    timers.add(timer);
    return timer;
  };
  if (official) {
    sandbox["setTimeout"] = registerTimer;
    sandbox["clearTimeout"] = (timer: ReturnType<typeof setTimeout>) => {
      clearTimeout(timer);
      timers.delete(timer);
    };
    sandbox["queueMicrotask"] = queueMicrotask;
  }
  vm.createContext(sandbox);
  guestContext = sandbox;
  const stopNamedProperties = installNamedProperties(sandbox);
  bindWsRealm(vm.runInContext("({TypeError, ArrayBuffer, Uint8ClampedArray})", sandbox) as Parameters<typeof bindWsRealm>[0]);
  const closePromises = registerPromiseRealm(sandbox, sandbox);
  try {
    let upstream: Promise<void> | undefined;
    if (options.officialHarness !== undefined) {
      vm.runInContext(options.officialHarness, sandbox, { filename: "/resources/testharness.js", timeout: 5000 });
      upstream = new Promise<void>((resolve) => {
        sandbox["__shiaWptComplete"] = (results: readonly { name: string; status: number; message: string | null }[],
          status: { status: number; message: string | null }): void => {
          subtests = results.map((result) => ({
            name: result.name, status: result.status === 0 ? "PASS" : result.status === 1 ? "FAIL" : "ERROR",
            message: result.message,
          }));
          if (status.status !== 0) harnessError = status.message ?? `WPT harness status ${status.status}`;
          resolve();
        };
      });
      vm.runInContext("setup({output:false, explicit_timeout:true});add_completion_callback(__shiaWptComplete);", sandbox, { timeout: 5000 });
      delete sandbox["__shiaWptComplete"];
    }
    for (const script of extractScripts(html)) {
      let source = script.content;
      if (script.src !== undefined) {
        if (isHarnessResource(script.src, official)) continue; // provided by our harness.
        const resolved = resolveResource?.(script.src);
        if (official && resolved === undefined) throw new Error(`Missing WPT support resource ${script.src}`);
        source = resolved ?? "";
      }
      if (source.trim() === "") continue;
      vm.runInContext(source, sandbox, { timeout: 5000 });
    }
    // `load` is a macrotask so a test can subscribe during its startup
    // microtask and still observe it. Parser-blocking scripts run first.
    registerTimer(() => {
      windowTarget.dispatchEvent(new Event("load"));
    }, 0);
    if (upstream === undefined) await harness?.settle(20000);
    else await Promise.race([
      upstream,
      new Promise<void>((resolve) => {
        registerTimer(() => {
          vm.runInContext("timeout()", sandbox, { timeout: 5000 });
          harnessError ??= "WPT harness timed out";
          resolve();
        }, 20000);
      }),
    ]);
  } catch (error) {
    harnessError = error instanceof Error ? error.message : String(error);
  } finally {
    for (const timer of timers) clearTimeout(timer);
    closePromises();
    stopNamedProperties();
  }
  let traceError: string | undefined;
  if (collector !== undefined) {
    try {
      session.render();
    } catch (error) {
      traceError = error instanceof Error ? error.message : String(error);
    }
  }

  disposeDocumentResources();
  const passed = subtests.filter((t) => t.status === "PASS").length;
  const failed = subtests.length - passed;
  return collector === undefined
    ? { subtests, passed, failed, harnessError }
    : traceError === undefined
      ? { subtests, passed, failed, harnessError, trace: collector.trace() }
      : { subtests, passed, failed, harnessError, trace: collector.trace(), traceError };
}

/** Run a `.window.js` / `.any.js` WPT test (JS body, implicit window/document). */
export async function runWptScriptFile(
  source: string,
  resolveResource?: ResourceResolver,
  options: WptSuiteOptions = {},
): Promise<WptReport> {
  // `// META: script=foo.js` headers pull in extra includes (resolved from disk).
  const metaIncludes = [...source.matchAll(/^\/\/\s*META:\s*script=(.+)$/gim)].map((m) => (m[1] ?? "").trim());
  const prelude = metaIncludes
    .filter((s) => !isHarnessResource(s, options.officialHarness !== undefined))
    .map((s) => {
      const content = resolveResource?.(s);
      if (options.officialHarness !== undefined && content === undefined) throw new Error(`Missing WPT support resource ${s}`);
      return content ?? "";
    })
    .join("\n");
  const html = "<html><head></head><body></body></html>";
  // Wrap as a single inline script so the HTML runner executes it.
  return runWptHtml(`${documentHtml(html)}<script>${prelude}\n${source}</script>`, resolveResource, options);
}

// ---------------------------------------------------------------------------
// Walking a real WPT checkout.
// ---------------------------------------------------------------------------

/** Recursively collect runnable WPT test files under `root`. */
export function collectWptTests(root: string): string[] {
  const out: string[] = [];
  const walk = (dir: string): void => {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        // Skip WPT's support/tooling directories that hold no runnable tests.
        if (entry === "resources" || entry === "tools" || entry === "common" || entry.startsWith(".")) continue;
        walk(full);
        continue;
      }
      if (isRunnableWptTest(full)) out.push(full);
    }
  };
  walk(root);
  return out.sort();
}

/** Whether a path is a runnable testharness test (.html with the include, or .window/.any.js). */
function isRunnableWptTest(file: string): boolean {
  if (/\.(window|any)\.js$/.test(file)) return true;
  if (/\.x?html$/.test(file)) {
    try {
      return readFileSync(file, "utf8").includes("testharness.js");
    } catch {
      return false;
    }
  }
  return false;
}

/** Run one WPT file under `root`, resolving support resources against the same checkout. */
export async function runWptFile(
  root: string,
  file: string,
  options: WptSuiteOptions = {},
): Promise<readonly [string, WptReport]> {
  const full = path.isAbsolute(file) ? file : path.join(root, file);
  const resourceRoot = options.resourceRoot ?? root;
  const suitePath = path.relative(root, full).split(path.sep).join("/");
  if (options.runPage !== undefined && (options.pageFiles === undefined || options.pageFiles.has(suitePath))) {
    return [suitePath, await options.runPage(full, resourceRoot)];
  }
  const resolve: ResourceResolver = (src) => {
    const wptPath = pathFromWptDocumentUrl(src);
    const target = wptPath !== null
      ? path.join(resourceRoot, wptPath)
      : src.startsWith("/")
        ? path.join(resourceRoot, src)
        : path.join(path.dirname(full), src);
    try {
      return readFileSync(target, "utf8");
    } catch {
      return undefined;
    }
  };
  const source = readFileSync(full, "utf8");
  const relative = path.relative(resourceRoot, full).split(path.sep).join("/");
  const documentUrl = `wpt://doc/${relative}`;
  const report = /\.(window|any)\.js$/.test(full)
    ? await runWptScriptFile(source, resolve, { ...options, documentUrl })
    : await runWptHtml(source, resolve, { ...options, documentUrl });
  return [path.relative(root, full), report] as const;
}

/** Map the engine's synthetic WPT document URLs back to checkout-relative paths. */
function pathFromWptDocumentUrl(src: string): string | null {
  try {
    const url = new URL(src);
    if (url.protocol !== "wpt:" || url.hostname !== "doc") {
      return null;
    }
    return decodeURIComponent(url.pathname).replace(/^\/+/, "");
  } catch {
    return null;
  }
}

/** Run an explicit file list under `root`, scoring only those tests. */
export async function runWptFiles(
  root: string,
  files: readonly string[],
  options: WptSuiteOptions = {},
): Promise<WptSuiteReport> {
  const collector = options.trace === true ? createStageTraceCollector() : undefined;
  const byFile = new Map<string, WptReport>();
  let subtests = 0;
  let passed = 0;
  let failed = 0;
  let errored = 0;
  let harnessErrors = 0;

  for (const file of files) {
    const relative = path.relative(root, path.isAbsolute(file) ? file : path.join(root, file)).split(path.sep).join("/");
    let report: WptReport;
    try {
      [, report] = await runWptFile(
        root,
        file,
        options,
      );
    } catch (error) {
      // One file's escaped exception (e.g. a throw inside a timer callback the
      // harness cannot observe) must not kill the whole suite run.
      report = {
        subtests: [{ name: "(harness)", status: "ERROR", message: error instanceof Error ? error.message : String(error) }],
        passed: 0,
        failed: 0,
        harnessError: error instanceof Error ? error.message : String(error),
      };
    }
    byFile.set(relative, report);
    if (collector !== undefined) {
      replayTrace(report.trace, collector);
    }
    const assertions = report.harnessError === null ? report.subtests : report.subtests.filter((test) => test.name !== "(harness)");
    subtests += assertions.length;
    passed += report.passed;
    failed += assertions.filter((test) => test.status === "FAIL").length;
    errored += assertions.filter((test) => test.status === "ERROR").length;
    if (report.harnessError !== null) {
      harnessErrors += 1;
      errored += 1;
    }
  }

  return collector === undefined
    ? { files: files.length, subtests, passed, failed, errored, harnessErrors, byFile }
    : { files: files.length, subtests, passed, failed, errored, harnessErrors, byFile, trace: collector.trace() };
}

/**
 * Run every WPT test under `root` (a real web-platform-tests checkout), scoring
 * each against this engine. `<script src>` includes resolve against the
 * checkout. Returns the aggregate suite report. `limit` caps the number of
 * files (for sampling a huge tree).
 */
export async function runWptDirectory(
  root: string,
  limit = Infinity,
  options: WptSuiteOptions = {},
): Promise<WptSuiteReport> {
  const files = collectWptTests(root).slice(0, limit);
  return runWptFiles(root, files, options);
}

function replayTrace(trace: StageTrace | undefined, collector: ReturnType<typeof createStageTraceCollector>): void {
  if (trace === undefined) return;
  for (const event of trace.events) {
    collector.onQuery({
      query: { name: event.stage },
      queryName: event.stage,
      key: event.key,
      durationMs: event.durationMs,
      dependencyCount: event.dependencyCount,
      cacheStatus: event.cacheStatus,
    });
  }
}
