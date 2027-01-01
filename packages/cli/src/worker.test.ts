/**
 * RFC 0032 — dedicated `Worker`: real worker_threads realms. Under test:
 * postMessage round-trips (both directions), pre-spawn message queueing,
 * `importScripts`, `terminate`, `onerror`, CSP `worker-src` gating, and
 * async work inside the worker (its own timers).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { compileTrueType } from "@browser-engine/font";
import { FineSession } from "./fine.js";
import { runScriptsOnSession } from "./event-loop.js";
import { CspContext, cspFromHeaders } from "./csp.js";

const PAGE = "https://example.com/app.html";
const WORKER = "https://example.com/w.js";

/** Wait until `pred` holds — the worker runs on a real thread, so each poll
 *  also drains the virtual loop (inbound worker messages are loop tasks). */
async function until(pred: () => boolean, drain?: () => void, ms = 4000): Promise<void> {
  const start = Date.now();
  while (!pred()) {
    if (Date.now() - start > ms) throw new Error("timed out waiting for worker");
    drain?.();
    await new Promise((r) => setTimeout(r, 10));
  }
}

function session(html = "<!doctype html><title>t</title>"): FineSession {
  return new FineSession(html, PAGE);
}

void test("dedicated worker fonts use the font resource policy and stay outside document.fonts", async () => {
  const fontBytes = compileTrueType({
    unitsPerEm: 1000, ascent: 800, descent: -200,
    glyphs: [{ contours: [], advanceWidth: 1000 }, { contours: [], advanceWidth: 1000 }],
    cmap: new Map([[65, 1]]), names: { family: "Worker" },
  });
  for (const allowed of [true, false]) {
    const requested: string[] = [];
    const s = new FineSession("<!doctype html><title>Worker font</title>", PAGE, {
      fontScope: {},
      webFontOptions: { fetchBytes: (url) => {
        requested.push(url);
        return Promise.resolve(fontBytes);
      } },
    });
    const csp = new CspContext(cspFromHeaders({
      "content-security-policy": "worker-src 'self'; connect-src 'none'; font-src " + (allowed ? "'self'" : "'none'"),
    }), PAGE);
    const run = runScriptsOnSession(s, [`
      __result = null;
      const worker = new Worker(${JSON.stringify(WORKER)});
      worker.onmessage = (event) => {
        __result = [event.data, document.fonts.size];
        worker.terminate();
      };`], new Map([[WORKER, `
      const face = new FontFace("Worker", "url(font.ttf)");
      fonts.add(face);
      face.load().then(async loaded => {
        await fonts.ready;
        self.postMessage(loaded === face && fonts.has(face) && fonts.check("20px Worker"));
      }, error => self.postMessage(error.name));`]]), { csp });
    try {
      assert.equal(run.error, null);
      const box = run.sandbox as Record<string, unknown>;
      await until(() => box["__result"] !== null, () => { void run.drain?.(); });
      assert.deepEqual(Array.from(box["__result"] as unknown[]), [allowed ? true : "NetworkError", 0]);
      assert.deepEqual(requested, allowed ? ["https://example.com/font.ttf"] : []);
    } finally {
      run.disposeWorkers?.();
    }
  }
});

void test("blob worker snapshots its source and clones DOMException into the receiving realm", async () => {
  const source = "const error = new DOMException('font', 'SyntaxError'); postMessage([error, error, location.href]);";
  const run = runScriptsOnSession(session(), [`
    __result = undefined;
    __revoked = undefined;
    const address = URL.createObjectURL(new Blob([${JSON.stringify(source)}], { type: "text/javascript" }));
    const worker = new Worker(address);
    URL.revokeObjectURL(address);
    worker.onmessage = ({ data: [error, duplicate, workerAddress] }) => {
      __result = [error instanceof DOMException, error === duplicate, error.name, error.message, error.code,
        address === workerAddress, new URL(address).origin];
      worker.terminate();
    };
    const replay = new Worker(address);
    replay.onerror = () => { __revoked = true; };
    replay.onmessage = () => { __revoked = false; };
  `]);
  try {
    assert.equal(run.error, null);
    const box = run.sandbox as Record<string, unknown>;
    await until(() => box["__result"] !== undefined && box["__revoked"] !== undefined, () => { void run.drain?.(); });
    assert.deepEqual(Array.from(box["__result"] as unknown[]), [true, true, "SyntaxError", "font", 12, true, "https://example.com"]);
    assert.equal(box["__revoked"], true);
  } finally {
    run.disposeWorkers?.();
  }
});

void test("worker round-trip: page→worker→page over real threads", async () => {
  const s = session();
  const r = runScriptsOnSession(
    s,
    [
      `const w = new Worker("${WORKER}");
       __got = null;
       w.onmessage = (e) => {
         __sameRealm = Object.getPrototypeOf(e.data) === Object.prototype;
         __got = e.data;
       };
       w.postMessage({ ping: 21 });`,
    ],
    new Map([
      [WORKER, `const scope = self;
        self = null;
        self.onmessage = (e) => {
          self.postMessage({ pong: e.data.ping * 2, sameScope: self === scope && self === globalThis });
        };`],
    ]),
  );
  try {
    assert.equal(r.error, null);
    const box = r.sandbox as Record<string, unknown>;
    await until(() => box["__got"] !== null, r.drain);
    assert.equal(box["__sameRealm"], true);
    assert.deepEqual(structuredClone(box["__got"]), { pong: 42, sameScope: true });
  } finally {
    r.disposeWorkers?.();
  }
});

void test("postMessage before the worker spawns is queued, not dropped", async () => {
  const s = session();
  const r = runScriptsOnSession(
    s,
    [
      `const w = new Worker("${WORKER}");
       __msgs = [];
       w.postMessage("first");
       w.postMessage("second");
       w.onmessage = (e) => { __msgs.push(e.data); };`,
    ],
    new Map([
      [WORKER, `self.onmessage = (e) => { self.postMessage("saw:" + e.data); };`],
    ]),
  );
  await until(() => ((r.sandbox as Record<string, unknown>)["__msgs"] as unknown[]).length >= 2, r.drain);
  r.drain?.();
  // `__msgs` is a REALM array (vm context) — deepStrictEqual compares
  // prototypes across realms; compare the joined contents instead.
  const msgs = (r.sandbox as Record<string, unknown>)["__msgs"] as unknown[];
  assert.equal(msgs.join(","), "saw:first,saw:second", "FIFO order preserved");
  r.disposeWorkers?.();
});

void test("importScripts of a URL the worker can't reach fails honestly", async () => {
  const s = session();
  const r = runScriptsOnSession(
    s,
    [
      `const w = new Worker("${WORKER}");
       __err = null;
       w.onerror = (e) => { __err = e.message || "err"; };`,
    ],
    new Map([
      // The resource map is a PARENT-side channel — a worker thread can't
      // see it; importScripts must error, not silently succeed.
      [WORKER, `importScripts("https://nonexistent.invalid/lib.js");`],
    ]),
  );
  await until(() => (r.sandbox as Record<string, unknown>)["__err"] !== null, r.drain);
  r.drain?.();
  const err = String((r.sandbox as Record<string, unknown>)["__err"]);
  assert.match(err, /importScripts|fetch/i);
  r.disposeWorkers?.();
});

// importScripts over a data: URL — the channel the worker CAN read.
void test("importScripts over a data: URL works synchronously in-thread", async () => {
  const s = session();
  const lib = `data:text/javascript,${encodeURIComponent("self.libValue = 'lib-ok';")}`;
  const r = runScriptsOnSession(
    s,
    [
      `const w = new Worker("${WORKER}");
       __got = null;
       w.onmessage = (e) => { __got = e.data; };`,
    ],
    new Map([
      [WORKER, `importScripts(${JSON.stringify(lib)});
        self.postMessage(self.libValue);`],
    ]),
  );
  await until(() => (r.sandbox as Record<string, unknown>)["__got"] !== null, r.drain);
  r.drain?.();
  assert.equal((r.sandbox as Record<string, unknown>)["__got"], "lib-ok");
  r.disposeWorkers?.();
});

void test("worker error propagates to onerror", async () => {
  const s = session();
  const r = runScriptsOnSession(
    s,
    [
      `const w = new Worker("${WORKER}");
       __err = null;
       w.onerror = (e) => { __err = e.message || "err"; };`,
    ],
    new Map([[WORKER, `throw new Error("worker-boom");`]]),
  );
  try {
    await until(() => (r.sandbox as Record<string, unknown>)["__err"] !== null, r.drain);
    const err = (r.sandbox as Record<string, unknown>)["__err"];
    assert.match(String(err), /worker-boom/);
  } finally {
    r.disposeWorkers?.();
  }
});

void test("terminate drops pending inbound messages", async () => {
  const s = session();
  const r = runScriptsOnSession(
    s,
    [
      `const w = new Worker("${WORKER}");
       __msgs = [];
       w.onmessage = (e) => { __msgs.push(e.data); };
       w.postMessage("go");
       w.terminate();`,
    ],
    new Map([[WORKER, `self.onmessage = () => { self.postMessage("late"); };`]]),
  );
  // Give the (now dead) worker a beat — nothing should arrive.
  await new Promise((r2) => setTimeout(r2, 300));
  r.drain?.();
  assert.equal(
    ((r.sandbox as Record<string, unknown>)["__msgs"] as unknown[]).length,
    0,
    "terminated worker's pending messages never dispatch",
  );
  r.disposeWorkers?.();
});

void test("worker timers run on the worker's own loop", async () => {
  const s = session();
  const r = runScriptsOnSession(
    s,
    [
      `const w = new Worker("${WORKER}");
       __got = null;
       w.onmessage = (e) => { __got = e.data; };`,
    ],
    new Map([
      [WORKER, `setTimeout(() => self.postMessage("fired"), 20);`],
    ]),
  );
  await until(() => (r.sandbox as Record<string, unknown>)["__got"] !== null, r.drain);
  r.drain?.();
  assert.equal((r.sandbox as Record<string, unknown>)["__got"], "fired");
  r.disposeWorkers?.();
});

void test("worker-src CSP: a refused spawn surfaces as an error event", async () => {
  const s = session();
  const policies = cspFromHeaders({ "content-security-policy": "worker-src 'none'" });
  const r = runScriptsOnSession(
    s,
    [
      `const w = new Worker("${WORKER}");
       __err = null;
       w.onerror = (e) => { __err = e.message || "err"; };`,
    ],
    new Map([[WORKER, `self.postMessage("never");`]]),
    { csp: new CspContext(policies, PAGE) },
  );
  await until(() => (r.sandbox as Record<string, unknown>)["__err"] !== null, r.drain);
  r.drain?.();
  const err = String((r.sandbox as Record<string, unknown>)["__err"]);
  assert.match(err, /worker-src/i);
  r.disposeWorkers?.();
});

void test("WorkerOptions.type: module is accepted; unknown values throw TypeError", async () => {
  const s = session();
  const r = runScriptsOnSession(
    s,
    [
      `let threw = false;
       try { new Worker("${WORKER}", { type: "worker" }); } catch (e) { threw = e && e.name === "TypeError"; }
       __threw = threw;
       const w = new Worker("${WORKER}", { type: "module" });
       __got = null;
       w.onmessage = (e) => { __got = e.data; };
       w.postMessage("go");`,
    ],
    new Map([[WORKER, `self.onmessage = () => self.postMessage("module-ok");`]]),
  );
  const box = r.sandbox as Record<string, unknown>;
  assert.equal(box["__threw"], true);
  await until(() => box["__got"] !== null, r.drain, 6000);
  assert.equal(box["__got"], "module-ok");
  r.drain?.();
  r.disposeWorkers?.();
});

void test("worker messages are MessageEvent instances on both sides", async () => {
  const s = session();
  const r = runScriptsOnSession(
    s,
    [
      `const w = new Worker("${WORKER}");
       w.onmessage = (e) => {
         __pageEvent = e instanceof MessageEvent;
         __pageType = e.type;
         __workerSaw = e.data;
       };
       w.postMessage("hi");`,
    ],
    new Map([
      [
        WORKER,
        `self.onmessage = (e) => {
           self.postMessage({
             isEvent: e instanceof MessageEvent,
             type: e.type,
             origin: e.origin,
             data: e.data,
           });
         };`,
      ],
    ]),
  );
  assert.equal(r.error, null);
  const box = r.sandbox as Record<string, unknown>;
  await until(() => box["__workerSaw"] !== undefined, r.drain);
  r.drain?.();
  r.disposeWorkers?.();
  assert.equal(box["__pageEvent"], true, "page side receives a MessageEvent");
  assert.equal(box["__pageType"], "message");
  assert.deepEqual(structuredClone(box["__workerSaw"]), {
    isEvent: true,
    type: "message",
    origin: "",
    data: "hi",
  });
});

void test("worker: ArrayBuffer transfer detaches the sender and round-trips", async () => {
  const r = runScriptsOnSession(
    session(),
    [
      `const w = new Worker("${WORKER}");
       const buf = new Uint8Array([1, 2, 3, 4]).buffer;
       __before = buf.byteLength;
       __buf = buf;
       __got = null;
       w.onmessage = (e) => {
         __got = { bytes: e.data.byteLength, first: new Uint8Array(e.data)[0] };
       };
       w.postMessage(buf, [buf]);
       __afterCall = buf.byteLength;`,
    ],
    new Map([
      [WORKER, `self.onmessage = (e) => { self.postMessage(e.data, [e.data]); };`],
    ]),
  );
  try {
    assert.equal(r.error, null);
    const box = r.sandbox as Record<string, unknown>;
    assert.equal(box["__before"], 4);
    assert.equal(box["__afterCall"], 0);
    await until(() => box["__got"] !== null, r.drain);
    const got = box["__got"] as { bytes: number; first: number };
    assert.equal(got.bytes, 4);
    assert.equal(got.first, 1);
    assert.equal((box["__buf"] as ArrayBuffer).byteLength, 0, "transfer detached the sender");
  } finally {
    r.disposeWorkers?.();
  }
});

void test("worker: a realm can spawn a nested Worker (brokered by the page)", async () => {
  const INNER = "https://example.com/inner-worker.js";
  const r = runScriptsOnSession(
    session(),
    [
      `const outer = new Worker("${WORKER}");
       __got = null;
       outer.onmessage = (e) => { __got = e.data; };
       outer.postMessage("go");`,
    ],
    new Map([
      [
        WORKER,
        `self.onmessage = (e) => {
           if (e.data === "go") {
             const inner = new Worker("${INNER}");
             inner.onmessage = (m) => { self.postMessage("outer:" + m.data); };
             inner.postMessage("hello");
           }
         };`,
      ],
      [INNER, `self.onmessage = (e) => { self.postMessage("inner:" + e.data); };`],
    ]),
  );
  assert.equal(r.error, null);
  const box = r.sandbox as Record<string, unknown>;
  await until(() => box["__got"] !== null, r.drain, 6000);
  assert.equal(box["__got"], "outer:inner:hello");
  r.drain?.();
  r.disposeWorkers?.();
});

void test("worker: nested worker load errors surface on the nested handle", async () => {
  const MISSING = "https://example.com/missing-worker.js";
  const r = runScriptsOnSession(
    session(),
    [
      `const outer = new Worker("${WORKER}");
       __got = null;
       outer.onmessage = (e) => { __got = e.data; };
       outer.postMessage("go");`,
    ],
    new Map([
      [
        WORKER,
        `self.onmessage = () => {
           const inner = new Worker("${MISSING}");
           inner.onerror = (e) => { self.postMessage("err:" + e.message); };
           inner.postMessage("x");
         };`,
      ],
    ]),
  );
  assert.equal(r.error, null);
  const box = r.sandbox as Record<string, unknown>;
  await until(() => typeof box["__got"] === "string", r.drain, 6000);
  assert.match(box["__got"] as string, /^err:Worker source '.*missing-worker\.js' failed to load/u);
  r.drain?.();
  r.disposeWorkers?.();
});

void test("module worker: static imports, dynamic import + top-level await", async () => {
  const MAIN = "https://example.com/mod/main.js";
  const DEP = "https://example.com/mod/dep.js";
  const DYN = "https://example.com/mod/dyn.js";
  const r = runScriptsOnSession(
    session(),
    [
      `const w = new Worker("${MAIN}", { type: "module" });
       __got = null;
       w.onmessage = (e) => { __got = e.data; };
       w.postMessage(21);`,
    ],
    new Map([
      [
        MAIN,
        `import { double } from "./dep.js";
         const { triple } = await import("./dyn.js");
         self.onmessage = (e) => { self.postMessage(double(e.data) + triple(1)); };`,
      ],
      [DEP, `export function double(x) { return x * 2; }`],
      [DYN, `export function triple(x) { return x * 3; }`],
    ]),
  );
  assert.equal(r.error, null);
  const box = r.sandbox as Record<string, unknown>;
  await until(() => box["__got"] !== null, r.drain, 6000);
  assert.equal(box["__got"], 45);
  r.drain?.();
  r.disposeWorkers?.();
});

void test("module worker: import failures surface on onerror; importScripts is absent", async () => {
  const MAIN = "https://example.com/mod/bad-main.js";
  const r = runScriptsOnSession(
    session(),
    [
      `const w = new Worker("${MAIN}", { type: "module" });
       __err = null;
       w.onerror = (e) => { __err = e.message; };`,
    ],
    new Map([[MAIN, `import "./missing-dep.js"; self.postMessage("unreachable");`]]),
  );
  assert.equal(r.error, null);
  const box = r.sandbox as Record<string, unknown>;
  await until(() => typeof box["__err"] === "string", r.drain, 6000);
  assert.match(box["__err"] as string, /missing-dep\.js/u);
  r.drain?.();
  r.disposeWorkers?.();
});

void test("module worker: importScripts is absent; invalid type throws TypeError", async () => {
  const MAIN = "https://example.com/mod/probe.js";
  const r = runScriptsOnSession(
    session(),
    [
      `const w = new Worker("${MAIN}", { type: "module" });
       __got = null;
       w.onmessage = (e) => { __got = e.data; };
       let threw = false;
       try { new Worker("${MAIN}", { type: "worker" }); } catch (e) { threw = e && e.name === "TypeError"; }
       __threw = threw;`,
    ],
    new Map([[MAIN, `self.postMessage(typeof importScripts);`]]),
  );
  assert.equal(r.error, null);
  const box = r.sandbox as Record<string, unknown>;
  assert.equal(box["__threw"], true);
  await until(() => box["__got"] !== null, r.drain, 6000);
  assert.equal(box["__got"], "undefined");
  r.drain?.();
  r.disposeWorkers?.();
});

void test("worker fetch runs on the page's stack (resource map + response shape)", async () => {
  const DATA = "https://example.com/worker-data.txt";
  const r = runScriptsOnSession(
    session(),
    [
      `const w = new Worker("${WORKER}");
       __got = null;
       w.onmessage = (e) => { __got = e.data; };
       w.onerror = (e) => { __got = "err:" + e.message; };
       w.postMessage("go");`,
    ],
    new Map([
      [
        WORKER,
        `self.onmessage = async () => {
           try {
             const res = await fetch("/worker-data.txt");
             const text = await res.text();
             self.postMessage(text + ":" + res.status + ":" + res.ok);
           } catch (e) { self.postMessage("err:" + e.message); }
         };`,
      ],
      [DATA, "hello from the page map"],
    ]),
  );
  assert.equal(r.error, null);
  const box = r.sandbox as Record<string, unknown>;
  await until(() => typeof box["__got"] === "string", r.drain, 6000);
  assert.equal(box["__got"], "hello from the page map:200:true");
  r.drain?.();
  r.disposeWorkers?.();
});

void test("importScripts fetches through the page's source channel", async () => {
  const LIB = "https://example.com/worker-lib.js";
  const r = runScriptsOnSession(
    session(),
    [
      `const w = new Worker("${WORKER}");
       __got = null;
       w.onmessage = (e) => { __got = e.data; };
       w.postMessage("go");`,
    ],
    new Map([
      [
        WORKER,
        `self.onmessage = () => {
           importScripts("/worker-lib.js");
           self.postMessage(self.__libValue);
         };`,
      ],
      [LIB, `self.__libValue = 7;`],
    ]),
  );
  assert.equal(r.error, null);
  const box = r.sandbox as Record<string, unknown>;
  await until(() => box["__got"] !== null, r.drain, 6000);
  assert.equal(box["__got"], 7);
  r.drain?.();
  r.disposeWorkers?.();
});

void test("nested worker fetch also uses the page's stack", async () => {
  const INNER = "https://example.com/inner-fetch-worker.js";
  const DATA = "https://example.com/nested-data.txt";
  const r = runScriptsOnSession(
    session(),
    [
      `const outer = new Worker("${WORKER}");
       __got = null;
       outer.onmessage = (e) => { __got = e.data; };
       outer.postMessage("go");`,
    ],
    new Map([
      [
        WORKER,
        `self.onmessage = () => {
           const inner = new Worker("${INNER}");
           inner.onmessage = (m) => self.postMessage(m.data);
           inner.postMessage("go");
         };`,
      ],
      [
        INNER,
        `self.onmessage = async () => {
           const res = await fetch("/nested-data.txt");
           self.postMessage(await res.text());
         };`,
      ],
      [DATA, "nested page bytes"],
    ]),
  );
  assert.equal(r.error, null);
  const box = r.sandbox as Record<string, unknown>;
  await until(() => typeof box["__got"] === "string", r.drain, 6000);
  assert.equal(box["__got"], "nested page bytes");
  r.drain?.();
  r.disposeWorkers?.();
});
