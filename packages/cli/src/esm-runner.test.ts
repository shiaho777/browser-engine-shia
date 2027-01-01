import test from "node:test";
import assert from "node:assert/strict";

import { FineSession } from "./fine.js";
import { isEsmSupported, runModuleScripts } from "./esm-runner.js";

void test("ESM runner evaluates a simple module graph when SourceTextModule is available", async () => {
  if (!isEsmSupported()) {
    const result = await runModuleScripts(
      new FineSession("<html><body></body></html>", "https://example.test/"),
      [{ url: "https://example.test/a.js", source: "export const n = 1;" }],
    );
    assert.equal(result.supported, false);
    assert.match(result.errors[0] ?? "", /experimental-vm-modules/);
    return;
  }

  const sources = new Map<string, string>([
    [
      "https://example.test/entry.js",
      `import { value } from "./dep.js";
globalThis.__esmValue = value;
export const ok = true;`,
    ],
    ["https://example.test/dep.js", "export const value = 42;"],
  ]);

  const fetchFn = (url: string) => {
    const body = sources.get(url);
    return Promise.resolve(body === undefined ? undefined : new TextEncoder().encode(body));
  };

  const session = new FineSession("<html><body><div id='x'></div></body></html>", "https://example.test/");
  const result = await runModuleScripts(
    session,
    [{ url: "https://example.test/entry.js", source: sources.get("https://example.test/entry.js")! }],
    fetchFn,
  );
  assert.equal(result.supported, true);
  assert.equal(result.evaluated, 1);
  assert.ok(result.linked >= 2);
  assert.equal(result.failed, 0, result.errors.join(" | "));
});


void test("classic and ESM share the same window sandbox", async () => {
  if (!isEsmSupported()) return;

  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession(
    "<html><body><div id='app'></div></body></html>",
    "https://example.test/",
  );
  const classic = await runScriptsOnSessionReal(session, [
    "window.__HOME_PAGE_PERFORMANCE__ = { fromClassic: true }; window.__sharedMarker = 7;",
  ]);
  assert.ok(classic.sandbox);
  assert.ok(classic.context);

  const result = await runModuleScripts(
    session,
    [
      {
        url: "https://example.test/entry.js",
        source: `
          if (!globalThis.__HOME_PAGE_PERFORMANCE__) throw new Error("missing home perf");
          globalThis.__HOME_PAGE_PERFORMANCE__.client_entry = 1;
          globalThis.__esmSawMarker = globalThis.__sharedMarker;
          export const ok = true;
        `,
      },
    ],
    () => Promise.resolve(undefined),
    { sandbox: classic.sandbox, context: classic.context },
  );
  assert.equal(result.failed, 0, result.errors.join(" | "));
  assert.equal(result.evaluated, 1);
  assert.equal(classic.sandbox?.["__esmSawMarker"], 7);
  assert.equal(
    (classic.sandbox?.["__HOME_PAGE_PERFORMANCE__"] as { client_entry?: number } | undefined)?.client_entry,
    1,
  );
});

void test("linker failures surface in errors, not just the failed count", async () => {
  if (!isEsmSupported()) return;

  const session = new FineSession("<html><body></body></html>", "https://example.test/");
  const result = await runModuleScripts(
    session,
    [
      {
        url: "https://example.test/entry.js",
        source: `const mod = await import("_");
globalThis.__never = mod;`,
      },
    ],
    () => Promise.resolve(undefined),
  );
  assert.equal(result.supported, true);
  assert.ok(result.failed >= 1);
  assert.ok(result.errors.length > 0, "failed linker call must record an error message");
  assert.match(result.errors[0] ?? "", /unsupported module specifier/);
});

void test("caught imports preserve successful module evaluation and concurrent imports share it", { skip: !isEsmSupported() }, async () => {
  const url = "https://example.test/";
  const session = new FineSession("<main></main>", url);
  let requests = 0;
  const result = await runModuleScripts(session, [{
    url: url + "entry.js",
    source: `await import("_").catch(() => null);
      const [a, b] = await Promise.all([import("./child.js"), import("./child.js")]);
      if (a !== b || a.value !== 3) throw new Error("Module identity or evaluation failed");
      document.querySelector("main").textContent = a.value;`,
  }], () => {
    requests += 1;
    return Promise.resolve(new TextEncoder().encode("export const value = 3;"));
  });
  assert.equal(result.failed, 0, result.errors.join(" | "));
  assert.equal(result.evaluated, 1);
  assert.equal(requests, 1);
});

void test("a live module can fetch after its initialization budget expires", { skip: !isEsmSupported() }, async (t) => {
  const session = new FineSession("<button id='refresh'>Refresh</button>", "https://example.test/");
  const fetches: string[] = [];
  const result = await runModuleScripts(
    session,
    [{
      url: "https://example.test/entry.js",
      source: `document.getElementById("refresh").addEventListener("click", async (event) => {
        const button = event.currentTarget;
        button.textContent = await (await fetch("/feed")).text();
      });`,
    }],
    (url) => {
      fetches.push(url);
      return Promise.resolve(new TextEncoder().encode("Updated"));
    },
    { keepAlive: true, budgetMs: 1_000 },
  );
  try {
    assert.equal(result.failed, 0, result.errors.join(" | "));
    const button = [...session.dom.nodes.values()].find((node) => node.tag === "button");
    assert.ok(button);
    const now = Date.now.bind(Date);
    t.mock.method(Date, "now", () => now() + 2_000);
    assert.ok(result.clickElement);
    result.clickElement(button.id);
    await result.settle?.();
    assert.deepEqual(fetches, ["https://example.test/feed"]);
    const updated = session.dom.nodes.get(button.id);
    assert.equal(updated?.children.map((id) => session.dom.nodes.get(id)?.text).join(""), "Updated");
  } finally {
    result.dispose?.();
  }
});

void test("classic dynamic import and an inserted module script share a document module graph", async t => {
  if (!isEsmSupported()) return t.skip();
  const { runScriptsOnSessionReal } = await import("./event-loop.js");
  const session = new FineSession("<body></body>", "https://example.test/doc");
  const calls: string[] = [];
  const run = await runScriptsOnSessionReal(session, [`
    Promise.all([import('./child.js'),import('./child.js')]).then(([a,b]) => globalThis.pair = a === b && a.answer);
    import('node:fs').catch(e => globalThis.blocked = e instanceof TypeError);
    const wrap = document.createElement('div');
    const entry = document.createElement('script');
    entry.type = 'module';
    entry.src = '/entry.js';
    entry.onload = () => globalThis.ready = globalThis.total;
    wrap.appendChild(entry);
    document.body.appendChild(wrap);
    document.body.appendChild(wrap);
    const duplicate = document.createElement('script');
    duplicate.type = 'module';
    duplicate.onload = () => globalThis.loadedAgain = true;
    document.body.appendChild(duplicate);
    duplicate.src = entry.src;
    const inline = document.createElement('script');
    inline.type = 'module';
    inline.text = "import {answer} from './child.js'; globalThis.inlineValue = answer;";
    document.body.appendChild(inline);
  `], async url => {
    calls.push(url);
    return new TextEncoder().encode(url.endsWith("/entry.js")
      ? "import {answer} from './child.js'; globalThis.total = answer + 1;"
      : "globalThis.executions = (globalThis.executions || 0) + 1; export const answer = 41;");
  });
  await run.flushAsync?.(100);
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["blocked"], true);
  assert.equal(run.sandbox?.["pair"], 41);
  assert.equal(run.sandbox?.["ready"], 42);
  assert.equal(run.sandbox?.["loadedAgain"], true);
  assert.equal(run.sandbox?.["inlineValue"], 41);
  assert.equal(run.sandbox?.["executions"], 1);
  assert.deepEqual(calls.sort(), ["https://example.test/child.js", "https://example.test/entry.js"]);
  run.disposeWorkers?.();
});
