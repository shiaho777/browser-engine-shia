/**
 * RFC 0034 — Service Workers end-to-end: `navigator.serviceWorker.register`
 * spawns the real sw-realm worker, drives install → activate through
 * waitUntil, then `fetch` events intercept navigations AND subresources on
 * the shared session network stack — with `respondWith`, `caches`, and the
 * `fetch` loopback all live.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CacheDirectory, ServiceWorkerRegistry } from "@browser-engine/cli";
import { decodePng } from "@browser-engine/test-harness";

import { loadPage } from "./page.js";
import { createPageNetwork } from "./engine-runtime.js";
import { TabSession } from "./tab-session.js";

process.env["BROWSER_ENGINE_USE_CURL"] = "0";

const VP = { width: 800, height: 600, devicePixelRatio: 1 };

function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    req.on("end", () => handler(req, res));
    req.resume();
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

/** Pump the page's runtime until `predicate` holds in the sandbox or we give up. */
async function until(
  page: { runtime?: { globals: Record<string, unknown> | null; drainClassic: () => void } | null },
  key: string,
  ms = 15_000,
): Promise<unknown> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    page.runtime?.drainClassic();
    const v = page.runtime?.globals?.[key];
    if (v !== undefined && v !== null) return v;
    await new Promise((r) => setTimeout(r, 15));
  }
  return undefined;
}

void test("service worker registration rejects a startup error and allows a retry", async () => {
  const { server, url } = await serve((request, response) => {
    if (request.url === "/broken.js") {
      response.writeHead(200, { "content-type": "text/javascript" }).end('throw new Error("Worker did not initialize");');
      return;
    }
    if (request.url === "/ready.js") {
      response.writeHead(200, { "content-type": "text/javascript" }).end(
        `const origin = new URL(self.location.href).origin;
         if (origin !== self.location.origin) throw new Error("Unexpected worker origin");
         self.addEventListener("activate", event => event.waitUntil(self.clients.claim()));`,
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script>
      navigator.serviceWorker.register("/broken.js").then(
        () => { window.startupResult = "unexpected activation"; },
        error => {
          window.startupError = error.message;
          return navigator.serviceWorker.register("/ready.js").then(() => navigator.serviceWorker.ready).then(registration => {
            window.startupResult = registration.active.state;
          });
        }
      ).catch(error => { window.startupResult = error.message; });
    </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: VP, keepAlive: true });
    assert.ok(tab.page);
    assert.equal(await until(tab.page, "startupResult", 3000), "activated");
    assert.equal(tab.context.globals?.["startupError"], "Worker did not initialize");
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("service worker updatefound and script imports use the registration network and policy", async () => {
  const requests: string[] = [];
  const { server, url } = await serve((request, response) => {
    const path = request.url ?? "/";
    requests.push(path);
    if (path === "/sw.js") {
      response.writeHead(200, { "content-type": "text/javascript", "content-security-policy": "script-src 'self'; connect-src 'self'" }).end(`
        importScripts("/library.js");
        let blocked = 0;
        for (const url of ["data:text/javascript,self.leaked=true", "/invalid.txt"]) {
          try { importScripts(url); } catch { blocked++; }
        }
        addEventListener("message", event => event.source.postMessage([self.library, blocked, self.leaked === undefined]));
      `);
      return;
    }
    if (path === "/library.js" || path === "/invalid.txt") {
      response.writeHead(200, { "content-type": path.endsWith(".js") ? "text/javascript" : "text/plain" }).end(
        path.endsWith(".js") ? "self.library = 42;" : "self.leaked = true;",
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><script>
      navigator.serviceWorker.addEventListener("message", event => { window.importResult = JSON.stringify(event.data); });
      navigator.serviceWorker.register("/sw.js").then(registration => {
        registration.addEventListener("updatefound", event => {
          const worker = registration.installing;
          window.updateFound = event.isTrusted && worker instanceof ServiceWorker;
          worker.postMessage("read");
        }, { once: true });
      }).catch(error => { window.importResult = String(error); });
    </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: VP, keepAlive: true });
    assert.ok(tab.page);
    assert.equal(await until(tab.page, "importResult", 5000), JSON.stringify([42, 2, true]));
    assert.equal(tab.context.globals?.["updateFound"], true);
    assert.deepEqual(requests.filter(path => path === "/library.js" || path === "/invalid.txt"), ["/library.js", "/invalid.txt"]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("serviceWorker: register → install → activate, fetch intercepted via respondWith", async () => {
  const swSource = `
    self.addEventListener("install", (e) => { self.__installed = true; e.waitUntil(Promise.resolve()); });
    self.addEventListener("activate", (e) => { self.__activated = true; e.waitUntil(Promise.resolve()); });
    self.addEventListener("fetch", (e) => {
      if (e.request.url.endsWith("/data.txt")) {
        e.respondWith(new Response("sw-synthetic", { status: 200, headers: { "content-type": "text/plain" } }));
      }
    });
  `;
  const { server, url } = await serve((req, res) => {
    if (req.url === "/sw.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(swSource);
      return;
    }
    if (req.url === "/data.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("real-network-body");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>sw</title><script>
      window.__swFace = typeof navigator.serviceWorker;
      navigator.serviceWorker.register("/sw.js").then(async (reg) => {
        window.__scope = reg.scope;
        window.__registerState = reg.installing?.state;
        window.__states = [];
        reg.installing.addEventListener("statechange", event => {
          window.__states.push(event.target.state);
        });
        const ready = navigator.serviceWorker.ready;
        window.__sameReady = ready === navigator.serviceWorker.ready && (await ready) === reg;
        window.__ctl = navigator.serviceWorker.controller !== null;
        return fetch("/data.txt");
      }).then((r) => r.text()).then((t) => { window.__data = t; window.__done = true; })
        .catch((e) => { window.__err = String(e); window.__done = true; });
    </script>`);
  });
  try {
    // A shared stack keeps the registration across this page's requests.
    const network = createPageNetwork(url);
    const page = await loadPage(url, { runScripts: true, keepAlive: true, network, viewport: VP });
    assert.ok(page !== null);
    assert.equal(await until(page, "__swFace"), "object", "navigator.serviceWorker exists");
    assert.equal(await until(page, "__done"), true, "register → fetch chain settled");
    const g = page.runtime?.globals;
    assert.equal(g?.["__scope"], `${url}/`, "default scope = script directory");
    assert.equal(g?.["__registerState"], "installing");
    assert.deepEqual(Array.from(g?.["__states"] as string[]), ["installed", "activating", "activated"]);
    assert.equal(g?.["__sameReady"], true);
    assert.equal(g?.["__ctl"], true, "page is controlled after activation");
    assert.equal(
      g?.["__data"],
      "sw-synthetic",
      "fetch() was intercepted by the SW, never reaching the wire body",
    );
    assert.equal(g?.["__err"], undefined);
  } finally {
    await close(server);
  }
});

void test("serviceWorker: navigation interception + caches offline path", async () => {
  let dataServeCount = 0;
  const swSource = `
    self.addEventListener("install", (e) => {
      e.waitUntil(caches.open("v1").then((c) => c.put("/asset.txt", new Response("cached-asset"))));
    });
    self.addEventListener("fetch", (e) => {
      if (e.request.url.endsWith("/asset.txt")) {
        e.respondWith(caches.match("/asset.txt").then((r) => r || fetch(e.request)));
      }
      if (e.request.url.endsWith("/nav2.html")) {
        e.respondWith(new Response("<!doctype html><title>sw-nav</title>intercepted-nav", { headers: { "content-type": "text/html" } }));
      }
    });
  `;
  const { server, url } = await serve((req, res) => {
    if (req.url === "/sw.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(swSource);
      return;
    }
    if (req.url === "/asset.txt") {
      dataServeCount += 1;
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("wire-asset");
      return;
    }
    if (req.url === "/nav2.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end("<!doctype html><title>wire-nav</title>real-nav");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>sw</title><script>
      navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready)
        .then(() => { window.__reg = true; });
    </script>`);
  });
  try {
    const network = createPageNetwork(url);
    const page = await loadPage(url, { runScripts: true, keepAlive: true, network, viewport: VP });
    assert.ok(page !== null);
    assert.equal(await until(page, "__reg"), true, "registration completed (install+activate settled)");

    // Navigation to an in-scope URL — the SW answers with synthetic HTML.
    const page2 = await loadPage(`${url}/nav2.html`, { runScripts: true, keepAlive: true, network, viewport: VP });
    assert.ok(page2 !== null);
    assert.equal(page2.title, "sw-nav", "SW respondWith served the navigation, not the wire");

    // Cache hit: the install-populated cache answers /asset.txt — the wire
    // counter must not move (fetch is the guest realm's own callable).
    const g = page.runtime?.globals;
    assert.ok(g !== null && g !== undefined);
    const guestFetch = g["fetch"] as (u: string) => Promise<{ text(): Promise<string> }>;
    let cached: string | undefined;
    void guestFetch(`${url}/asset.txt`)
      .then((r) => r.text())
      .then((t) => {
        cached = t;
      });
    const deadline = Date.now() + 10_000;
    while (cached === undefined && Date.now() < deadline) {
      page.runtime?.drainClassic();
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(cached, "cached-asset", "install-time caches.put answered the fetch");
    assert.equal(dataServeCount, 0, "cache hit never touched the wire");
  } finally {
    await close(server);
  }
});

void test("serviceWorker precaches atomically and serves a navigation and resources after the server closes", async () => {
  const swSource = `
    self.addEventListener("install", (event) => {
      event.waitUntil((async () => {
        const cache = await caches.open("app-v1");
        await cache.addAll(["/offline.html", "/offline.css", "/state.json"]);
        await cache.add("/extra.txt");
        const rollback = await caches.open("rollback");
        let rejected = false;
        try { await rollback.addAll(["/staged.txt", "/missing.txt"]); }
        catch (error) { rejected = error instanceof TypeError; }
        if (!rejected || (await rollback.keys()).length !== 0) throw new Error("Cache batch committed on failure");
      })());
    });
    self.addEventListener("fetch", (event) => {
      const request = event.request;
      if (request.mode === "navigate" && request.destination === "document") {
        event.respondWith(fetch(request).catch(() => caches.match("/offline.html")));
      } else {
        event.respondWith(caches.match(request).then(cached => cached ?? fetch(request)));
      }
    });
  `;
  const files = new Map<string, readonly [string, string]>([
    ["/sw.js", ["text/javascript", swSource]],
    ["/offline.css", ["text/css", "body{margin:0}#offline{width:100px;height:80px;background:rgb(0,128,0)}"]],
    ["/state.json", ["application/json", '{"version":1}']],
    ["/extra.txt", ["text/plain", "extra"]],
    ["/staged.txt", ["text/plain", "discard this on failure"]],
    ["/offline.html", ["text/html", `<!doctype html><title>Offline</title><link rel="stylesheet" href="/offline.css">
      <div id="offline"></div><script>
      Promise.all([fetch("/state.json").then(r => r.json()), fetch("/extra.txt").then(r => r.text())])
        .then(([state, extra]) => { document.title = "Offline " + state.version + " " + extra; });
      </script>`]],
    ["/start", ["text/html", `<!doctype html><title>Installing</title><script>
      navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(reg => {
        window.installState = reg.active?.state;
      }, error => { window.installState = error.message; });
      </script>`]],
  ]);
  const paths: string[] = [];
  const { server, url } = await serve((request, response) => {
    const path = request.url ?? "";
    paths.push(path);
    const entry = files.get(path);
    if (entry === undefined) {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": entry[0], "cache-control": "no-store" }).end(entry[1]);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(`${url}/start`, { viewport: VP });
    assert.ok(tab.page);
    assert.equal(await until(tab.page, "installState"), "activated");
    assert.deepEqual(paths.slice().sort(), [
      "/extra.txt", "/missing.txt", "/offline.css", "/offline.html", "/staged.txt", "/start", "/state.json", "/sw.js",
    ]);
    server.closeAllConnections();
    await close(server);

    await tab.navigate(`${url}/dashboard`);
    const deadline = performance.now() + 5_000;
    while (tab.title !== "Offline 1 extra" && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await tab.pump(1);
    }
    assert.equal(tab.url, `${url}/dashboard`);
    assert.equal(tab.title, "Offline 1 extra", tab.page?.scripts.error ?? undefined);
    assert.ok(tab.pngBytes);
    const image = decodePng(tab.pngBytes);
    const offset = (20 * image.width + 20) * 4;
    assert.deepEqual([...image.data.subarray(offset, offset + 4)], [0, 128, 0, 255]);
  } finally {
    tab.dispose();
    if (server.listening) await close(server);
  }
});

void test("serviceWorker: out-of-scope clients stay uncontrolled (no interception)", async () => {
  const swSource = `
    self.addEventListener("install", (e) => e.waitUntil(Promise.resolve()));
    self.addEventListener("fetch", (e) => { e.respondWith(new Response("sw-body")); });
  `;
  const { server, url } = await serve((req, res) => {
    if (req.url === "/sw.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(swSource);
      return;
    }
    if (req.url === "/data.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("wire-body");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>sw</title><script>
      // Scope narrowed to /scoped/ — THIS page sits outside it.
      navigator.serviceWorker.register("/sw.js", { scope: "/scoped/" })
        .then(() => fetch("/data.txt"))
        .then((r) => r.text())
        .then((t) => { window.__data = t; window.__ctl = navigator.serviceWorker.controller; window.__done = true; })
        .catch((e) => { window.__err = String(e); window.__done = true; });
    </script>`);
  });
  try {
    const network = createPageNetwork(url);
    const page = await loadPage(url, { runScripts: true, keepAlive: true, network, viewport: VP });
    assert.ok(page !== null);
    assert.equal(await until(page, "__done"), true, "register → fetch chain settled");
    const g = page.runtime?.globals;
    assert.equal(g?.["__ctl"], null, "page outside the scope is not controlled");
    assert.equal(
      g?.["__data"],
      "wire-body",
      "uncontrolled client's fetch hit the wire — no SW interception",
    );
    assert.equal(g?.["__err"], undefined);
  } finally {
    await close(server);
  }
});

void test("serviceWorker: a changed script waits; skipWaiting promotes it", async () => {
  let swRequests = 0;
  const sources = [
    `self.addEventListener("fetch", (e) => {
       if (e.request.url.endsWith("/data")) e.respondWith(new Response("v1"));
     });`,
    `self.addEventListener("fetch", (e) => {
       if (e.request.url.endsWith("/data")) e.respondWith(new Response("v2"));
     });`,
    `self.addEventListener("install", () => self.skipWaiting());
     self.addEventListener("fetch", (e) => {
       if (e.request.url.endsWith("/data")) e.respondWith(new Response("v3"));
     });`,
  ];
  const { server, url } = await serve((req, res) => {
    if (req.url === "/sw.js") {
      const body = sources[Math.min(swRequests, sources.length - 1)]!;
      swRequests += 1;
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(body);
      return;
    }
    if (req.url === "/data") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("network");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>sw-update</title><script>
      navigator.serviceWorker.register("/sw.js").then(async (r) => {
        const worker = r.installing;
        if (worker) await new Promise(resolve => {
          worker.addEventListener("statechange", () => {
            if (worker.state === "activated" || (worker.state === "installed" && r.waiting === worker)) resolve();
          });
        });
        window.__activeState = r.active ? r.active.state : null;
        window.__waitingState = r.waiting ? r.waiting.state : null;
        return fetch("/data");
      }).then((r) => r.text()).then((t) => {
        window.__data = t;
        window.__done = true;
      }).catch((e) => { window.__err = String(e); window.__done = true; });
    </script>`);
  });
  const network = createPageNetwork(url);
  try {
    const p1 = await loadPage(url, { runScripts: true, keepAlive: true, network, viewport: VP });
    assert.ok(p1 !== null);
    assert.equal(await until(p1, "__done"), true);
    assert.equal(p1.runtime?.globals?.["__data"], "v1");
    p1.runtime?.disposeWorkers?.();

    const p2 = await loadPage(url, { runScripts: true, keepAlive: true, network, viewport: VP });
    assert.ok(p2 !== null);
    assert.equal(await until(p2, "__done"), true);
    assert.equal(p2.runtime?.globals?.["__waitingState"], "installed", "v2 waits");
    assert.equal(p2.runtime?.globals?.["__data"], "v1", "the v1 worker still controls");
    p2.runtime?.disposeWorkers?.();

    const p3 = await loadPage(url, { runScripts: true, keepAlive: true, network, viewport: VP });
    assert.ok(p3 !== null);
    assert.equal(await until(p3, "__done"), true);
    assert.equal(p3.runtime?.globals?.["__waitingState"], null, "skipWaiting promoted v3");
    assert.equal(p3.runtime?.globals?.["__data"], "v3");
    p3.runtime?.disposeWorkers?.();
  } finally {
    await close(server);
  }
});


async function waitForCache(
  dir: string,
  url: string,
  cacheName: string,
  predicate: (entries: Map<string, { body: Uint8Array }>) => boolean,
  ms = 8000,
): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate(new CacheDirectory(dir, url).read(cacheName))) return true;
    await new Promise((r) => setTimeout(r, 15));
  }
  return false;
}

function testRegistry(dir: string): ServiceWorkerRegistry {
  return new ServiceWorkerRegistry({
    cachesDir: dir,
    fetchScript: async (scriptUrl) => {
      const res = await fetch(scriptUrl);
      return new Uint8Array(await res.arrayBuffer());
    },
  });
}

void test("serviceWorker: push subscription + host-injected push event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-push-"));
  const swSource = `
    self.addEventListener("install", (e) => { e.waitUntil(Promise.resolve()); });
    self.addEventListener("push", (e) => {
      e.waitUntil(
        e.data.text().then((text) => caches.open("push").then((c) => c.put("/p", new Response(text)))),
      );
    });
  `;
  const { server, url } = await serve((req, res) => {
    if (req.url === "/sw.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(swSource);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>push</title><script>
      navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then(async (reg) => {
        window.__perm = await reg.pushManager.permissionState();
        const sub = await reg.pushManager.subscribe({ userVisibleOnly: true });
        window.__endpoint = sub.endpoint;
        window.__sub2 = (await reg.pushManager.getSubscription()).endpoint === sub.endpoint;
        window.__reg = reg;
        window.__done = true;
      }).catch((e) => { window.__err = String(e); window.__done = true; });
    </script>`);
  });
  try {
    const registry = testRegistry(dir);
    const page = await loadPage(url, {
      runScripts: true,
      keepAlive: true,
      network: createPageNetwork(url, registry),
      viewport: VP,
    });
    assert.ok(page !== null);
    assert.equal(await until(page, "__done"), true);
    const g = page.runtime?.globals;
    assert.equal(g?.["__err"], undefined);
    assert.equal(g?.["__perm"], "granted");
    assert.match(String(g?.["__endpoint"]), /^https:\/\/push\.invalid\//u);
    assert.equal(g?.["__sub2"], true);

    assert.equal(await registry.deliverPush(`${url}/`, "hello push"), true);
    assert.equal(
      await waitForCache(dir, url, "push", (entries) => {
        const entry = [...entries.values()][0];
        return entry !== undefined && new TextDecoder().decode(entry.body) === "hello push";
      }),
      true,
      "push event stored the payload through waitUntil",
    );
    // Without a subscription, delivery refuses.
    const reg = await (g?.["__reg"] as { pushManager: { getSubscription(): Promise<{ unsubscribe(): Promise<boolean> }> } }).pushManager.getSubscription();
    assert.equal(await reg.unsubscribe(), true);
    assert.equal(await registry.deliverPush(`${url}/`, "again"), false);
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("serviceWorker: Background Sync queues offline and flushes online", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-sync-"));
  const swSource = `
    self.addEventListener("install", (e) => { e.waitUntil(Promise.resolve()); });
    self.addEventListener("sync", (e) => {
      e.waitUntil(caches.open("sync").then((c) => c.put("/" + e.tag, new Response(e.tag + ":" + e.lastChance))));
    });
  `;
  const { server, url } = await serve((req, res) => {
    if (req.url === "/sw.js") {
      res.writeHead(200, { "content-type": "text/javascript" });
      res.end(swSource);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><title>sync</title><script>
      navigator.serviceWorker.register("/sw.js").then(() => navigator.serviceWorker.ready).then((reg) => {
        window.__sync = (tag) => reg.sync.register(tag);
        window.__tags = () => reg.sync.getTags();
        window.__done = true;
      }).catch((e) => { window.__err = String(e); window.__done = true; });
    </script>`);
  });
  try {
    const registry = testRegistry(dir);
    const page = await loadPage(url, {
      runScripts: true,
      keepAlive: true,
      network: createPageNetwork(url, registry),
      viewport: VP,
    });
    assert.ok(page !== null);
    assert.equal(await until(page, "__done"), true);
    const g = page.runtime?.globals as Record<string, unknown>;
    assert.equal(g["__err"], undefined);

    registry.setOnline(false);
    await (g["__sync"] as (tag: string) => Promise<void>)("queued");
    const tags = await (g["__tags"] as () => Promise<string[]>)();
    assert.deepEqual(tags, ["queued"], "offline tag is queued");
    assert.equal(
      await waitForCache(dir, url, "sync", (entries) => entries.size > 0, 300),
      false,
      "no sync event while offline",
    );

    registry.setOnline(true);
    assert.equal(
      await waitForCache(dir, url, "sync", (entries) => {
        const entry = [...entries.values()][0];
        return entry !== undefined && new TextDecoder().decode(entry.body) === "queued:false";
      }),
      true,
      "online transition flushed the queued tag",
    );
    const after = await (g["__tags"] as () => Promise<string[]> )();
    assert.deepEqual(after, [], "fired tags are removed");
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});
