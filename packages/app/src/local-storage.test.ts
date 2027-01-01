import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { MessageChannel } from "node:worker_threads";
import { CookieJar } from "@browser-engine/guest";
import { BrowserLocalStorage, connectStoragePort, storagePortLinks, StorageAreaState, type StorageUpdate } from "./local-storage.js";
import { TabHost } from "./tab-host.js";

void test("browser storage orders writes and only publishes changes to subscribers of the same origin", () => {
  const storage = new BrowserLocalStorage();
  const first: StorageUpdate[] = [];
  const second: StorageUpdate[] = [];
  const unrelated: StorageUpdate[] = [];
  const writer = storage.connect(message => first.push(message));
  const peer = storage.connect(message => second.push(message));
  const isolated = storage.connect(message => unrelated.push(message));
  const origin = "https://example.test";
  const url = origin + "/page";
  writer.receive({ kind: "storage-observe", origin });
  peer.receive({ kind: "storage-observe", origin });
  isolated.receive({ kind: "storage-observe", origin: "https://another.test" });
  writer.receive({ kind: "storage-write", origin, id: 1, change: { key: "key", newValue: "first", url } });
  peer.receive({ kind: "storage-write", origin, id: 1, change: { key: "key", newValue: "second", url } });
  writer.receive({ kind: "storage-write", origin, id: 2, change: { key: "key", newValue: "second", url } });
  isolated.receive({ kind: "storage-write", origin, id: 1, change: { key: "key", newValue: "wrong area", url } });
  assert.deepEqual(first.slice(1), [
    { kind: "storage-update", origin, id: 1, change: { key: "key", oldValue: null, newValue: "first", url } },
    { kind: "storage-update", origin, change: { key: "key", oldValue: "first", newValue: "second", url } },
    { kind: "storage-update", origin, id: 2, change: null },
  ]);
  assert.deepEqual(second.slice(1), [
    { kind: "storage-update", origin, change: { key: "key", oldValue: null, newValue: "first", url } },
    { kind: "storage-update", origin, id: 1, change: { key: "key", oldValue: "first", newValue: "second", url } },
  ]);
  assert.equal(unrelated.length, 1);
  peer.close();
  writer.receive({ kind: "storage-write", origin, id: 3, change: { key: null, newValue: null, url } });
  assert.deepEqual(first.at(-1), { kind: "storage-update", origin, id: 3,
    change: { key: null, oldValue: null, newValue: null, url } });
  assert.equal(second.length, 3);
});

void test("desktop local storage propagates events, recovers a renderer, and keeps both tabs' writes after reopening", {
  timeout: 15_000,
}, async (t) => {
  const profileDir = await mkdtemp(join(tmpdir(), "shia-storage-test-"));
  const server = createServer((req, res) => {
    const listener = req.url === "/first" ? `
      addEventListener("storage", event => {
        if (event.key === "beta" && event.oldValue === null && event.newValue === "other" &&
          event.storageArea === localStorage && new URL(event.url).pathname === "/second") document.title = "Received second";
      });
      document.querySelector("button").onclick = () => {
        localStorage.alpha = "first";
        localStorage.setItem("alpha", "first");
        Object.defineProperty(localStorage, "alpha", { value: "second" });
      };
    ` : `
      const received = [];
      window.onstorage = event => {
        if (!(event instanceof StorageEvent) || event.key !== "alpha" ||
          event.storageArea !== localStorage || new URL(event.url).pathname !== "/first") return;
        received.push([event.oldValue, event.newValue]);
        document.title = JSON.stringify(received);
      };
      document.querySelector("button").onclick = () => { localStorage.setItem("beta", "other"); };
    `;
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Storage</title>
      <style>body{margin:0}button{width:100px;height:40px}</style><button>Write</button>
      <script>
        document.title = JSON.stringify([localStorage.getItem("alpha"), localStorage.getItem("beta")]);
        ${listener}
      </script>`);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const host = new TabHost({ profileDir });
  const first = host.active;
  host.create();
  const second = host.active;
  t.after(async () => {
    await host.dispose();
    await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
    await rm(profileDir, { recursive: true, force: true });
  });
  const until = async (condition: () => boolean): Promise<void> => {
    const deadline = Date.now() + 3500;
    while (!condition() && Date.now() < deadline) {
      await Promise.all([first.pump(1, { settleMs: 10 }), second.pump(1, { settleMs: 10 })]);
      await delay(10);
    }
    assert.ok(condition(), JSON.stringify(host.list()));
  };
  await Promise.all([first.navigate(url + "/first"), second.navigate(url + "/second")]);
  await first.clickAt(20, 20);
  await until(() => second.title === '[[null,"first"],["first","second"]]');
  await second.clickAt(20, 20);
  await until(() => first.title === "Received second");
  await first.killRenderer();
  await until(() => first.title === '["second","other"]');
  await host.dispose();
  const reopened = new TabHost({ profileDir });
  try {
    await reopened.active.navigate(url + "/second");
    assert.equal(reopened.active.title, '["second","other"]');
  } finally {
    await reopened.dispose();
  }
});

void test("session storage reaches a same-origin iframe body handler and stays scoped to its tab", {
  timeout: 15_000,
}, async (t) => {
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/frame") {
      res.end(`<!doctype html><body onstorage="store(event)"><script>
        function store(event) {
          if (event.target !== window || event.storageArea !== sessionStorage || event.key !== "draft" ||
            event.oldValue !== null || event.newValue !== "parent" || sessionStorage.draft !== "parent" ||
            new URL(event.url).pathname !== "/") return;
          sessionStorage.reply = "child";
        }
      </script>`);
    } else if (req.url === "/other") {
      res.end(`<!doctype html><title>Other tab</title><script>
        window.onstorage = () => { document.title = "Unexpected event"; };
        document.title = sessionStorage.draft === undefined ? "Other tab" : "Unexpected data";
      </script>`);
    } else {
      res.end(`<!doctype html><title>Session state</title>
        <style>body{margin:0}button{display:block;width:100px;height:40px}</style><button>Save</button><iframe src="/frame"></iframe>
        <script>
          addEventListener("storage", event => {
            if (event.storageArea === sessionStorage && event.key === "reply" && sessionStorage.reply === "child") {
              document.title = "Acknowledged";
            }
          });
          document.querySelector("button").onclick = () => { sessionStorage.draft = "parent"; };
        </script>`);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const host = new TabHost();
  const parent = host.active;
  host.create();
  const other = host.active;
  t.after(async () => {
    await host.dispose();
    await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
  });
  await Promise.all([parent.navigate(url), other.navigate(url + "/other")]);
  await parent.clickAt(20, 20);
  const deadline = Date.now() + 5000;
  while (parent.title !== "Acknowledged" && Date.now() < deadline) {
    await Promise.all([parent.pump(1, { settleMs: 10 }), other.pump(1, { settleMs: 10 })]);
    await delay(10);
  }
  assert.equal(parent.title, "Acknowledged");
  await other.reload();
  assert.equal(other.title, "Other tab");
});

void test("isolated frames share ordered storage events, clone session state and recover from renderer loss", {
  timeout: 20_000,
}, async (t) => {
  const profileDir = await mkdtemp(join(tmpdir(), "shia-frame-storage-"));
  const server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const childOrigin = `http://127.0.0.1:${address.port}`;
    if (req.url === "/one" || req.url === "/two") {
      res.end(`<!doctype html><script>
        const events = [];
        const name = location.pathname.slice(1);
        addEventListener("storage", event => {
          if (event.key === "entry") events.push([
            event.storageArea === sessionStorage ? "session" : event.storageArea === localStorage ? "local" : "unknown",
            event.oldValue, event.newValue, new URL(event.url).pathname
          ]);
        });
        addEventListener("message", event => {
          if (event.data === "write") {
            sessionStorage.setItem("entry", "session-one");
            localStorage.setItem("entry", "local-one");
            parent.postMessage({ type: "written" }, "*");
          }
          if (event.data === "read") parent.postMessage({
            type: "read", values: [sessionStorage.getItem("entry"), localStorage.getItem("entry"), events]
          }, "*");
        });
        parent.postMessage({ type: "ready", name }, "*");
      </script>`);
    } else if (req.url === "/top") {
      res.end(`<!doctype html><script>
        document.title = JSON.stringify([sessionStorage.getItem("entry"), localStorage.getItem("entry")]);
      </script>`);
    } else {
      res.end(`<!doctype html><title>Loading</title><style>body{margin:0}button{display:block;width:100px;height:40px}</style>
        <button id="open">Open</button><iframe id="one" src="${childOrigin}/one"></iframe><iframe id="two" src="${childOrigin}/two"></iframe>
        <script>
          const ready = new Set();
          addEventListener("message", event => {
            if (event.origin !== "${childOrigin}") return;
            const data = event.data;
            if (data.type === "ready") {
              ready.add(data.name);
              if (ready.size === 2) one.contentWindow.postMessage("write", "*");
            }
            if (data.type === "written") setTimeout(() => two.contentWindow.postMessage("read", "*"), 180);
            if (data.type === "read") document.title = JSON.stringify(data.values);
          });
          document.getElementById("open").onclick = () => window.open("${childOrigin}/top", "_blank");
        </script>`);
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const rootUrl = `http://localhost:${address.port}/root`;
  const childUrl = `http://127.0.0.1:${address.port}/top`;
  const host = new TabHost({ profileDir });
  const root = host.active;
  let reopened: TabHost | undefined;
  t.after(async () => {
    await host.dispose();
    await reopened?.dispose();
    await new Promise<void>(done => { server.close(() => done()); server.closeAllConnections(); });
    await rm(profileDir, { recursive: true, force: true });
  });
  const until = async (condition: () => boolean): Promise<void> => {
    const deadline = Date.now() + 4000;
    while (!condition() && Date.now() < deadline) {
      await root.pump(1, { settleMs: 10 }).catch(() => undefined);
      if (host.active !== root) await host.active.pump(1, { settleMs: 10 });
      await delay(10);
    }
    assert.ok(condition(), JSON.stringify(host.list()));
  };
  await root.navigate(rootUrl);
  const initial = JSON.stringify(["session-one", "local-one", [
    ["session", null, "session-one", "/one"], ["local", null, "local-one", "/one"],
  ]]);
  await until(() => root.title === initial);
  await root.clickAt(20, 20);
  await until(() => host.active !== root && host.active.title === '["session-one","local-one"]');
  await root.killRenderer();
  await until(() => root.title === '["session-one","local-one",[]]');
  host.create();
  await host.active.navigate(childUrl);
  assert.equal(host.active.title, '[null,"local-one"]');
  await host.dispose();
  reopened = new TabHost({ profileDir });
  await reopened.active.navigate(childUrl);
  assert.equal(reopened.active.title, '[null,"local-one"]');
});

void test("renderer storage ports filter cookies and reject a second document origin", { timeout: 4000 }, async () => {
  const jar = new CookieJar();
  const a = new URL("https://a.example.org/");
  const b = new URL("https://b.example.org/");
  jar.storeFromSetCookie(a.href, ["shared=1; Domain=example.org; Secure", "private=a; HttpOnly"]);
  jar.storeFromSetCookie(b.href, ["private=b; HttpOnly"]);
  const { port1, port2 } = new MessageChannel();
  connectStoragePort(port1, new BrowserLocalStorage(), new BrowserLocalStorage(), jar, undefined, a.origin);
  const links = storagePortLinks(port2);
  port2.ref();
  try {
    const pending = links.cookies.prepare(a);
    assert.equal(links.cookies.prepare(a), pending);
    await pending;
    assert.equal(links.cookies.prepare(a), undefined);
    assert.equal(links.cookies.snapshot().length, 2);
    assert.equal(links.cookies.documentCookie(a.href), "shared=1");
    assert.equal(links.cookies.cookieHeader(b.href), "shared=1");
    jar.storeFromSetCookie(b.href, ["other=2", "shared=; Domain=example.org; Secure; Max-Age=0"]);
    await links.local.link.load(a.origin);
    assert.equal(links.cookies.snapshot().length, 1);
    await assert.rejects(links.session.link.load(b.origin), /closed/);
  } finally { port1.close(); port2.close(); }
});

void test("storage rejects uncommitted writes and restores the last acknowledged state on disconnect", async () => {
  const { port1, port2 } = new MessageChannel();
  const origin = "https://example.org";
  const storage = new BrowserLocalStorage({
    snapshotArea: () => [["key", "saved"]],
    observeArea: () => () => {},
    applyArea: () => { throw new DOMException("full", "QuotaExceededError"); },
  });
  connectStoragePort(port1, storage, new BrowserLocalStorage(), undefined, undefined, origin);
  const { local } = storagePortLinks(port2);
  const store = new StorageAreaState(origin, undefined, local.link);
  local.bind(message => store.receive(message));
  port2.ref();
  try {
    store.hydrate(await local.link.load(origin));
    store.area.setItem("key", "new");
    await assert.rejects(local.link.flush!(), /quota/);
    assert.equal(store.area.getItem("key"), "saved");
    await local.link.flush!();
    const closed = once(port2, "close");
    port1.close();
    store.area.clear();
    store.area.setItem("x", "temporary");
    await closed;
    assert.equal(store.area.getItem("key"), "saved");
    assert.equal(store.area.getItem("x"), null);
    assert.throws(() => store.area.setItem("key", "late"), /closed/);
    assert.equal(store.area.getItem("key"), "saved");
  } finally {
    port1.close();
    port2.close();
  }
});

void test("concurrent origin snapshots straddle a committed write and reject a mismatched event URL", async () => {
  const { port1, port2 } = new MessageChannel();
  const origin = "https://a.example.org";
  const storage = new BrowserLocalStorage();
  connectStoragePort(port1, storage, new BrowserLocalStorage(), undefined, undefined, origin);
  const { local } = storagePortLinks(port2);
  port2.ref();
  try {
    const before = local.link.load(origin);
    local.link.write({ kind: "storage-write", origin, id: 1, change: { key: "k", newValue: "v", url: origin + "/path" } });
    const after = local.link.load(origin);
    assert.deepEqual(await Promise.all([before, after]), [[], [["k", "v"]]]);
    const closed = once(port2, "close");
    local.link.write({ kind: "storage-write", origin, id: 2, change: { key: "k", newValue: "x", url: "https://b.example.org/" } });
    await closed;
    assert.equal(local.link.disconnected?.aborted, true);
  } finally { port1.close(); port2.close(); }
});
