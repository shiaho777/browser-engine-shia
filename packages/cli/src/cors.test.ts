/**
 * RFC 0028 — loop-level CORS semantics: `same-origin` rejects before the
 * wire on every transport; `no-cors` fetches resolve as opaque responses
 * on the virtual transport (the real stack adds ACAO/preflight machinery).
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { FineSession } from "./fine.js";
import { runScriptsOnSession, runScriptsOnSessionReal, type GuestBrowserFetch } from "./event-loop.js";
import type { VirtualResource } from "./virtual-fetch.js";

const DOC_URL = "https://example.com/page";

void test("virtual resources enforce CORS, preserve explicit responses and require a matching preflight", async () => {
  const api = "https://api.example/";
  const credentials = {
    "Access-Control-Allow-Origin": "https://example.com",
    "Access-Control-Allow-Credentials": "true",
  };
  const resources = new Map<string, VirtualResource>([
    [`${api}no-headers`, "hidden"],
    [`${api}anonymous`, {
      status: 201,
      headers: {
        "Access-Control-Allow-Origin": "*",
        "Access-Control-Expose-Headers": "*",
        "Set-Cookie": "secret=value",
        "X-Visible": "public",
      },
      body: "included",
    }],
    [`${api}credentialed`, {
      headers: { ...credentials, "Access-Control-Expose-Headers": "*", "X-Visible": "private" },
      body: "included",
    }],
    [`OPTIONS ${api}write`, {
      status: 204,
      headers: { ...credentials, "Access-Control-Allow-Methods": "PUT", "Access-Control-Allow-Headers": "x-write" },
    }],
    [`PUT ${api}write`, { status: 202, headers: credentials, body: "written" }],
    [`PUT ${api}unapproved`, { headers: credentials, body: "denied" }],
    [`https://example.com/local`, "local"],
  ]);
  const script = `
    const read = (url, init) => fetch(url, init).then(async r => [r.status, r.type, r.headers.get('x-visible'), r.headers.get('set-cookie'), await r.text()], e => e.name);
    const put = { method: 'PUT', credentials: 'include', headers: { 'x-write': '1' } };
    Promise.all([
      read('${api}no-headers'), read('${api}anonymous'), read('${api}anonymous', { credentials: 'include' }),
      read('${api}credentialed', { credentials: 'include' }), read('${api}write', put),
      read('${api}unapproved', put), read('/local')
    ]).then(results => globalThis.outcome = JSON.stringify(results));`;
  const result = runScriptsOnSession(new FineSession("<p>page</p>", DOC_URL), [script], resources);
  for (let i = 0; i < 8 && result.sandbox?.["outcome"] === undefined; i += 1) {
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    result.drain?.();
  }
  assert.deepEqual(JSON.parse(String(result.sandbox?.["outcome"])), [
    "TypeError",
    [201, "cors", "public", null, "included"],
    "TypeError",
    [200, "cors", null, null, "included"],
    [202, "cors", null, null, "written"],
    "TypeError",
    [200, "basic", null, null, "local"],
  ]);
});

void test("the async byte-only transport cannot authorize a cross-origin response", async () => {
  const result = await runScriptsOnSessionReal(new FineSession("<p>page</p>", DOC_URL), [
    `Promise.all([fetch('https://api.example/').then(() => 'exposed', e => e.name), fetch('/local').then(r => r.text())])
       .then(values => globalThis.outcome = values.join(','));`,
  ], () => Promise.resolve(new TextEncoder().encode("available")));
  assert.equal(result.sandbox?.["outcome"], "TypeError,available");
});

void test("same-origin mode: cross-origin fetch rejects before the wire", () => {
  const session = new FineSession(`<html><body></body></html>`, DOC_URL);
  const r = runScriptsOnSession(session, [
    `fetch("https://api.evil.example/x", { mode: "same-origin" })
       .then(() => { __r = "resolved"; })
       .catch((e) => { __r = e instanceof TypeError ? "typeerror" : "other"; });`,
    `fetch("https://example.com/ok", { mode: "same-origin" }).then((r2) => { __ok = r2.status; });`,
  ], new Map([["https://example.com/ok", "hi"]]));
  r.drain?.();
  const sandbox = r.sandbox as Record<string, unknown>;
  assert.equal(sandbox["__r"], "typeerror", "same-origin cross-origin rejects TypeError");
  assert.equal(sandbox["__ok"], 200, "same-origin fetch still served");
});

void test("no-cors fetch resolves as an opaque response", async () => {
  const session = new FineSession(`<html><body></body></html>`, DOC_URL);
  const r = runScriptsOnSession(session, [
    `fetch("https://cdn.evil.example/lib.js", { mode: "no-cors" })
       .then((res) => {
         __t = res.type; __s = res.status; __ok = res.ok; __url = res.url;
         __st = res.statusText; __body = res.body; __redir = res.redirected;
         __hdr = res.headers.get("content-type");
         let mut = "ok";
         try { res.headers.set("x", "1"); mut = "mutated"; }
         catch (e) { mut = e instanceof TypeError ? "locked" : "other"; }
         __mut = mut;
         const c = res.clone();
         __ct = c.type; __cs = c.status; __curl = c.url; __cbody = c.body;
         res.text().then((text) => { __text = text; });
       });
     fetch("https://example.com/local.txt", { mode: "no-cors" })
       .then((res) => { res.text().then((text) => { __same = res.type + "|" + res.status + "|" + text; }); });
     fetch("https://cdn.evil.example/lib.js", { mode: "no-cors", redirect: "manual" })
       .then(() => { __manual = "resolved"; })
       .catch((e) => { __manual = e instanceof TypeError ? "typeerror" : "other"; });
     try { new Request("https://example.com/a", { mode: "no-cors", method: "DELETE" }); __del = "ok"; }
     catch (e) { __del = e instanceof TypeError ? "typeerror" : "other"; }`,
  ], new Map([
    ["https://cdn.evil.example/lib.js", "alert(1)"],
    ["https://example.com/local.txt", "SAME"],
  ]));
  r.drain?.();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await new Promise<void>((resolve) => setImmediate(resolve));
  const sandbox = r.sandbox as Record<string, unknown>;
  assert.equal(sandbox["__t"], "opaque", "type is opaque");
  assert.equal(sandbox["__s"], 0, "opaque status is 0");
  assert.equal(sandbox["__ok"], false, "opaque is never ok");
  assert.equal(sandbox["__url"], "");
  assert.equal(sandbox["__st"], "");
  assert.equal(sandbox["__redir"], false);
  assert.equal(sandbox["__body"], null);
  assert.equal(sandbox["__hdr"], null);
  assert.equal(sandbox["__text"], "", "internal bytes are not readable");
  assert.equal(sandbox["__mut"], "locked");
  assert.equal(sandbox["__ct"], "opaque");
  assert.equal(sandbox["__cs"], 0);
  assert.equal(sandbox["__curl"], "");
  assert.equal(sandbox["__cbody"], null);
  assert.equal(sandbox["__same"], "basic|200|SAME");
  assert.equal(sandbox["__manual"], "typeerror");
  assert.equal(sandbox["__del"], "typeerror");
});

void test("page fetch no-cors hides an unfiltered transport payload", async () => {
  const session = new FineSession(`<html><body></body></html>`, DOC_URL);
  const browserFetch = (async () => ({
    ok: true,
    status: 200,
    url: "https://cdn.evil.example/lib.js",
    headers: {
      get: (name: unknown) => (String(name).toLowerCase() === "x-secret" ? "leak" : null),
      has: (name: unknown) => String(name).toLowerCase() === "x-secret",
      entries: () => [["x-secret", "leak"]] as Iterable<[string, string]>,
    },
    text: () => Promise.resolve("SECRET"),
    json: () => Promise.resolve({ secret: true }),
    arrayBuffer: () => Promise.resolve(new TextEncoder().encode("SECRET").buffer),
  })) as GuestBrowserFetch;
  const out = await runScriptsOnSessionReal(session, [
    `(async () => {
       const res = await fetch("https://cdn.evil.example/lib.js", { mode: "no-cors" });
       __t = res.type;
       __s = res.status;
       __url = res.url;
       __body = res.body;
       __hdr = res.headers.get("x-secret");
       __text = await res.text();
     })().catch((e) => { __err = String(e); });`,
  ], undefined, { browserFetch });
  for (let i = 0; i < 5 && (out.sandbox as Record<string, unknown>)["__text"] === undefined; i += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  const sandbox = out.sandbox as Record<string, unknown>;
  assert.equal(sandbox["__err"], undefined);
  assert.equal(sandbox["__t"], "opaque");
  assert.equal(sandbox["__s"], 0);
  assert.equal(sandbox["__url"], "");
  assert.equal(sandbox["__body"], null);
  assert.equal(sandbox["__hdr"], null);
  assert.equal(sandbox["__text"], "");
});
