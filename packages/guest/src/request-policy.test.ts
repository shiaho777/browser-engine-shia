/**
 * Fetch Request policy: mode / redirect / cache / integrity are executed,
 * not merely stored (docs/REMAINING.md item 34).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { makeFetchApi } from "./fetch-api.js";
import { HttpCache } from "./http-cache.js";
import { createBrowserNetworkStack, networkStackToBrowserFetch } from "./network.js";

process.env["BROWSER_ENGINE_USE_CURL"] = "0";

function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(req.url ?? "");
    handler(req, res);
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}`, seen });
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

void test("Request rejects invalid mode, redirect, and cache, and records the valid ones", () => {
  const { Request } = makeFetchApi("https://example.test/");
  const ok = new Request("https://example.test/a", {
    mode: "same-origin",
    redirect: "manual",
    cache: "reload",
    integrity: "sha256-abc",
  });
  assert.equal(ok.mode, "same-origin");
  assert.equal(ok.redirect, "manual");
  assert.equal(ok.cache, "reload");
  assert.equal(ok.integrity, "sha256-abc");
  const copied = ok.clone();
  assert.equal(copied.cache, "reload");
  assert.equal(copied.integrity, "sha256-abc");
  assert.throws(() => new Request("https://example.test/a", { mode: "navigate" }), TypeError);
  assert.throws(() => new Request("https://example.test/a", { mode: "nope" }), TypeError);
  assert.throws(() => new Request("https://example.test/a", { redirect: "sideways" }), TypeError);
  assert.throws(() => new Request("https://example.test/a", { cache: "sometimes" }), TypeError);
  assert.throws(
    () => new Request("https://example.test/a", { cache: "only-if-cached" }),
    TypeError,
  );
  const cached = new Request("https://example.test/a", { mode: "same-origin", cache: "only-if-cached" });
  assert.equal(cached.cache, "only-if-cached");
});

void test("per-request redirect error fails and manual returns the 3xx", async () => {
  const { server, url } = await serve((_req, res) => {
    res.writeHead(302, { location: "/next" });
    res.end();
  });
  try {
    const stack = createBrowserNetworkStack({ baseUrl: url });
    const fetch = networkStackToBrowserFetch(stack, url);
    await assert.rejects(fetch(`${url}/r`, { redirect: "error", mode: "same-origin" }), TypeError);
    const manual = await fetch(`${url}/r`, { redirect: "manual", mode: "same-origin" });
    // Fetch §4.4: manual redirects are an opaque-redirect filtered response.
    assert.equal(manual.status, 0);
    assert.equal((manual as unknown as { type: string }).type, "opaqueredirect");
    assert.equal(manual.headers.get("location"), null);
    assert.equal(manual.url, `${url}/r`);
    assert.equal((manual as unknown as { redirected: boolean }).redirected, false);
  } finally {
    await close(server);
  }
});

void test("cache modes: no-store, reload, no-cache, force-cache, only-if-cached", async () => {
  let n = 0;
  const { server, url, seen } = await serve((_req, res) => {
    n += 1;
    res.writeHead(200, {
      "cache-control": "max-age=60",
      etag: "v1",
      "content-type": "text/plain",
    });
    res.end(`body-${n}`);
  });
  try {
    const stack = createBrowserNetworkStack({ baseUrl: url });
    const target = `${url}/c`;
    await stack.request({ url: target, cache: "no-store" });
    await stack.request({ url: target, cache: "no-store" });
    assert.equal(seen.length, 2, "no-store never reuses a stored response");
    await stack.request({ url: target, cache: "default" });
    assert.equal(seen.length, 3, "nothing was stored, so default still hits the network");
    await stack.request({ url: target, cache: "default" });
    assert.equal(seen.length, 3, "default reuses the fresh max-age entry");
    await stack.request({ url: target, cache: "reload" });
    assert.equal(seen.length, 4, "reload bypasses a fresh entry");
    await stack.request({ url: target, cache: "no-cache" });
    assert.equal(seen.length, 5, "no-cache revalidates instead of serving fresh");
    const forced = await stack.request({ url: target, cache: "force-cache" });
    assert.equal(seen.length, 5, "force-cache serves the stored response");
    assert.equal(new TextDecoder().decode(forced.body).startsWith("body-"), true);
    const only = await stack.request({ url: target, cache: "only-if-cached", mode: "same-origin" });
    assert.equal(seen.length, 5);
    assert.equal(only.status, 200);
    await assert.rejects(
      stack.request({ url: `${url}/missing`, cache: "only-if-cached", mode: "same-origin" }),
      /only-if-cached/,
    );
  } finally {
    await close(server);
  }
});

void test("integrity accepts a matching sha256 and rejects a mismatch", async () => {
  const body = "hello-sri";
  const hash = createHash("sha256").update(body).digest("base64");
  const { server, url } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" });
    res.end(body);
  });
  try {
    const stack = createBrowserNetworkStack({ baseUrl: url });
    const fetch = networkStackToBrowserFetch(stack, url);
    const ok = await fetch(`${url}/i`, { integrity: `sha256-${hash}`, cache: "no-store" });
    assert.equal(await ok.text(), body);
    await assert.rejects(
      fetch(`${url}/i`, { integrity: "sha256-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa=", cache: "no-store" }),
      TypeError,
    );
  } finally {
    await close(server);
  }
});

void test("HTTP cache partitions by credentials mode and Authorization", () => {
  const cache = new HttpCache();
  const url = "https://api.example/private";
  const storable = {
    url,
    status: 200,
    ok: true,
    headers: { "cache-control": "max-age=60", date: new Date().toUTCString() },
    body: new TextEncoder().encode("private"),
  };
  const base = {
    url,
    credentials: "include",
    headers: { authorization: "Bearer alice" },
  } as const;
  cache.store(url, base, storable);
  assert.equal(cache.lookup(url, base).kind, "fresh");
  // A different Authorization header and an anonymous request must both miss.
  assert.equal(
    cache.lookup(url, { ...base, headers: { authorization: "Bearer bob" } }).kind,
    "miss",
  );
  assert.equal(cache.lookup(url, { ...base, headers: {} }).kind, "miss");
  assert.equal(cache.lookup(url, { ...base, credentials: "omit" }).kind, "miss");
});

void test("omit ignores response cookies on buffered and streaming requests and fetch hides cookie fields", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "set-cookie": "session=private; Path=/; HttpOnly", "set-cookie2": "legacy=value", "cache-control": "no-store" });
    res.end(req.headers.cookie ?? "anonymous");
  });
  try {
    const stack = createBrowserNetworkStack({ baseUrl: url });
    const fetch = networkStackToBrowserFetch(stack, url);
    await stack.request({ url, credentials: "omit" });
    assert.equal(stack.jar.cookieHeader(url), "");
    const streamed = await fetch(url, { credentials: "omit" });
    assert.equal(await streamed.text(), "anonymous");
    assert.equal(stack.jar.cookieHeader(url), "");
    const signed = await fetch(url, { credentials: "include" });
    assert.equal(signed.headers.has("set-cookie"), false);
    assert.equal(signed.headers.has("set-cookie2"), false);
    assert.equal(await signed.text(), "anonymous");
    assert.equal(stack.jar.cookieHeader(url), "session=private");
    assert.equal(await (await fetch(url, { credentials: "omit" })).text(), "anonymous");
  } finally {
    await close(server);
  }
});

void test("cache scopes representations to initiator and session and evicts least recently used bodies", () => {
  const cache = new HttpCache(6, 2);
  const url = "https://api.example/data";
  const a = { url, initiator: "https://a.example/article", headers: { Cookie: "id=a" } };
  const b = { ...a, initiator: "https://b.example/" };
  const c = { ...a, headers: { Cookie: "id=b" } };
  const response = { url, status: 200, ok: true, headers: { "cache-control": "max-age=60" }, body: new Uint8Array(3) };
  cache.store(url, a, response);
  assert.equal(cache.lookup(url, b).kind, "miss");
  assert.equal(cache.lookup(url, c).kind, "miss");
  cache.store(url, b, response);
  assert.equal(cache.lookup(url, { ...a, initiator: "https://a.example/" }).kind, "fresh");
  cache.store(url, c, response);
  assert.equal(cache.lookup(url, b).kind, "miss");
  assert.equal(cache.byteLength, 6);
  cache.invalidate(url);
  assert.equal(cache.size, 0);
  assert.equal(cache.byteLength, 0);
});
