# RFC 0032 — Dedicated Workers

Status: implemented. A `new Worker(url)` in the page sandbox spawns a real
`worker_threads` worker running `packages/cli/src/dedicated-worker.ts` — a
fresh `vm` realm with the `DedicatedWorkerGlobalScope` surface. The page
side (`worker-global.ts`) is a factory installed into both runners'
sandboxes; its inbound messages arrive as tasks on the page's virtual
event loop.

## Decision

Two realms, three layers, one invariant: **worker↔page traffic never
bypasses the event loop on either side.**

### The worker realm (`dedicated-worker.ts`)

A `worker_threads` entry point. Inside the thread we build a `vm` context
exposing `self`/`globalThis` (aliased to the realm global), `postMessage`,
`close`, `onmessage`/`onerror`, `addEventListener`/`removeEventListener`,
`location.href`, `name`, `queueMicrotask`, real `setTimeout`/`setInterval`,
`fetch`, and (classic only) `importScripts`. Module workers are evaluated as
a real ESM graph with `vm.SourceTextModule` (`--experimental-vm-modules` is
enabled only for those threads): static imports, dynamic `import()`,
top-level `await`, and `import.meta.url` work. Import sources are fetched
through the PARENT over `moduleFetch`/`moduleSource` frames, so the
virtual resource map / page source channel still owns the bytes.

- **The thread's own Node loop IS the worker event loop.** `parentPort`
  messages dispatch to `onmessage` + message listeners as real tasks —
  the same FIFO ordering the spec mandates, with zero reimplementation.
- **`importScripts` is genuinely blocking** — legal inside a worker.
  `data:`/`file:` URLs resolve synchronously in-thread; `http(s)` asks the
  PAGE over a `SharedArrayBuffer`/`Atomics.wait` broker (8 MB per script,
  15 s timeout), so the page's source channel, cookies, and `script-src`
  policy apply. Failure surfaces as a worker `error` event parent-side.
- **Worker `fetch` runs on the page's stack.** The worker sends the
  normalized URL/method/headers/body to the parent; the page executes the
  request (`connect-src`, cookies, CORS, COEP, mixed content) and returns
  the raw response. The worker reconstructs a `Response` (streaming bodies
  are drained to bytes). Missing host wiring rejects like a network error.

### The parent-side `Worker` (`worker-global.ts`)

`makeWorkerCtor(deps)` returns the constructor installed on the page
sandbox.

- `new Worker(url)` resolves against the document URL, then fetches the
  script through a **dedicated channel** (`fetchWorkerSource` in
  `ScriptNetworkOptions`, built by `engine-runtime`): `destination:
  "worker"`, `mode: "same-origin"`, `credentials: "same-origin"` per
  Fetch §"fetch a classic worker script", with the document's
  `initiatorCoep` — so classic worker URLs are same-origin-restricted
  and respect the page's embedder policy.
- `csp.check("worker", url)` gates the spawn (`worker-src` → `child-src`
  → `script-src` → `default-src` — the fallback chain already lives in
  `csp.ts`). A refused spawn is an async `error` event, not a
  constructor throw (spec: "fire an event named error").
- `type: "module"` evaluates the script as an ES module graph. Relative
  specifiers resolve against the importing module's URL; bare specifiers
  (and import maps) are unsupported. Module-source frames are dispatched
  even before the graph finishes evaluating (they are link inputs), while
  user messages queue until `evaluate()` resolves — top-level await cannot
  race the first `postMessage`.
- `postMessage` before the thread exists queues parent-side and flushes
  on spawn (spec: messages queue as tasks on a not-yet-started loop —
  we hold the queue ourselves).
- **Inbound dispatch is a virtual-loop task**: `node.on("message")` →
  `loop.setTimeout(…, 0)` → `onmessage` + listeners. Messages surface
  only when the page pumps its loop — deterministic, and the same
  mechanism every other task uses.
- Payloads cross the port via **V8 structured clone** (worker_threads
  semantics) — real cloning, including `Map`/typed arrays. Transfer lists
  are forwarded on every hop; when the worker is still spawning, the
  detach happens at the queued frame's wire post.
- **Nested workers are brokered by the page process**: a worker realm's
  `new Worker(url)` posts `nestedOpen`; the parent resolves the URL against
  the worker's own location, applies the owning document's `worker-src`,
  fetches the script through the page channel, and spawns the child thread.
  `nestedPost`/`nestedClose`/`nestedMsg`/`nestedError` bridge the two, and
  terminating a parent tears down the whole nested subtree.

### Teardown (the hard-won bit)

`node --test` keeps running while any worker thread lives; `unref()`
alone is not sufficient under the test runner. So workers register at
**construction time** (a fetch-in-flight is still a live worker) into a
per-run registry: `EventDrivenRun.disposeWorkers`, exposed through
`PageRuntime`, and `BrowsingContext.dispose()` recurses through child
contexts — the same teardown discipline RFC 0030 established for OOPIF
workers. `terminate()` marks the worker dead; dead workers drop queued
inbound tasks and accept no new posts.

## Evidence

`packages/cli/src/worker.test.ts` — 19 tests: page↔worker round-trip over
real threads, postMessage-before-spawn ordering (FIFO), importScripts of
a `data:` URL, honest failure for unreachable importScripts URLs,
worker-side `error` propagation to `onerror`, terminate dropping pending
inbound messages, worker-side timers, `worker-src` refusal as an error
event, ArrayBuffer transfer, nested-worker round-trip, nested-worker load
errors, module-worker static imports + dynamic import + top-level await,
module import failures, absent `importScripts` in module workers,
`WorkerOptions.type` validation, worker `fetch` through the page resource
map, `importScripts` through the page source channel, and nested-worker
fetch through the same stack.

## Honest boundaries

1. **Module graph subset.** Relative/absolute specifiers work; bare
   specifiers (import maps), JSON/WASM import attributes, and per-import
   `destination:"script"` fetch semantics are not implemented. Module
   sources ride the page's worker channel, and the inherited `worker-src`
   gate is applied once at worker creation, not re-evaluated per import.
2. **Cross-thread request bodies are buffered.** Worker `fetch` drains a
   streaming response to bytes before returning (no `response.body`
   streaming), and request bodies are limited to strings/URLSearchParams/
   BufferSources (Blob/FormData/ReadableStream throw). `importScripts` has
   an 8 MB-per-script cap and a 15 s broker timeout. Both import paths use
   the page's worker-source channel, so `worker-src` is applied in addition
   to the script policy.
3. **No DOM nodes** — structured clone only. Transfer lists are real, but
   a pre-spawn queue detaches when the frame reaches the wire, not at the
   `postMessage` call.
4. `onmessage` on the page-side handle is a plain property read at
   dispatch time (no setter semantics). Inbound events are `MessageEvent`
   objects with `type`/`data`/`origin`; there are no `ports`/`source`.
5. Payload objects arrive in the *other* realm's prototype context
   (structured clone crosses realms — `instanceof` on a received array
   fails across the boundary; `Array.isArray` works). Same caveat as
   cross-frame `postMessage` (RFC 0030).
6. `importScripts` failure modes: unknown schemes fail; http(s) depends
   on `curl` availability.
7. Nested workers inherit the owning document's CSP (there is no
   worker-scoped policy store), and their source travels the page's
   `worker` fetch channel rather than a worker-owned network context.
8. No `SharedWorker`, no `ServiceWorker` — the fetch-interception
   boundary SW requires is its own RFC.
