/**
 * `no-cors` produces an opaque filtered response (Fetch): status 0, empty
 * URL, immutable empty headers, null body. The internal payload is not
 * readable even when the transport core hands it back.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { adaptResponseLike, makeFetchApi } from "./fetch-api.js";
import { createGuestFetch } from "./fetch.js";
import type { NetworkRequest, NetworkResponse, NetworkStack } from "./network.js";

const SECRET = new TextEncoder().encode("SECRET");

void test("no-cors fetch is an opaque filtered response and hides the internal payload", async () => {
  const api = makeFetchApi("https://page.example/");
  let hits = 0;
  const fetch = api.makeFetch(async (req) => {
    hits += 1;
    return {
      status: 201,
      statusText: "Created",
      url: req.url,
      headers: { "x-secret": "leak", "content-type": "text/plain" },
      body: SECRET,
      redirected: true,
      type: "basic",
    };
  });

  const res = await fetch("https://cdn.example/lib.js", { mode: "no-cors" });
  assert.equal(res.type, "opaque");
  assert.equal(res.status, 0);
  assert.equal(res.statusText, "");
  assert.equal(res.ok, false);
  assert.equal(res.url, "");
  assert.equal(res.redirected, false);
  assert.equal(res.body, null);
  assert.equal(res.headers.get("x-secret"), null);
  assert.equal(res.headers.get("content-type"), null);
  assert.equal(await res.text(), "");
  assert.equal(res.bodyUsed, false, "null body is not disturbed");
  assert.equal(await res.text(), "");
  assert.throws(() => res.headers.set("x", "1"), TypeError);
  assert.throws(() => res.headers.append("x", "1"), TypeError);
  assert.throws(() => res.headers.delete("x"), TypeError);
  await assert.rejects(res.json(), SyntaxError);

  const clone = res.clone();
  assert.equal(clone.type, "opaque");
  assert.equal(clone.status, 0);
  assert.equal(clone.statusText, "");
  assert.equal(clone.url, "");
  assert.equal(clone.body, null);
  assert.equal(await clone.text(), "");
  assert.throws(() => clone.headers.set("x", "1"), TypeError);

  const same = await fetch("https://page.example/local.txt", { mode: "no-cors" });
  assert.equal(same.type, "basic");
  assert.equal(same.status, 201);
  assert.equal(await same.text(), "SECRET");
  assert.equal(same.headers.get("x-secret"), "leak");

  const cors = await fetch("https://cdn.example/lib.js", { mode: "cors" });
  assert.equal(cors.status, 201);
  assert.equal(cors.url, "https://cdn.example/lib.js");
  assert.equal(cors.headers.get("x-secret"), "leak");
  assert.equal(await cors.text(), "SECRET");
  assert.equal(hits, 3);
});

void test("no-cors with a non-follow redirect is a network error and does not hit the wire", async () => {
  const api = makeFetchApi("https://page.example/");
  let hits = 0;
  const fetch = api.makeFetch(async () => {
    hits += 1;
    return { status: 200, url: "https://cdn.example/x", headers: {}, body: SECRET };
  });
  await assert.rejects(fetch("https://cdn.example/x", { mode: "no-cors", redirect: "manual" }), TypeError);
  await assert.rejects(fetch("https://cdn.example/x", { mode: "no-cors", redirect: "error" }), TypeError);
  assert.equal(hits, 0);
  const followed = await fetch("https://cdn.example/x", { mode: "no-cors", redirect: "follow" });
  assert.equal(followed.type, "opaque");
  assert.equal(hits, 1);
});

void test("Request constructor rejects a no-cors method that is not CORS-safelisted", () => {
  const { Request } = makeFetchApi("https://page.example/");
  assert.throws(
    () => new Request("https://page.example/a", { mode: "no-cors", method: "DELETE" }),
    TypeError,
  );
  assert.throws(
    () => new Request("https://page.example/a", { mode: "no-cors", method: "PUT" }),
    TypeError,
  );
  const post = new Request("https://page.example/a", { mode: "no-cors", method: "POST", body: "a=1" });
  assert.equal(post.mode, "no-cors");
  assert.equal(post.method, "POST");
  const manual = new Request("https://page.example/a", { mode: "no-cors", redirect: "manual" });
  assert.equal(manual.redirect, "manual");
});

void test("adaptResponseLike does not reattach a URL or body onto an opaque response", async () => {
  const raw = await adaptResponseLike(
    {
      type: "opaque",
      status: 0,
      statusText: "",
      url: "",
      redirected: false,
      headers: { entries: () => [["x-secret", "leak"]] as [string, string][] },
      arrayBuffer: () => Promise.resolve(SECRET.buffer),
      text: () => Promise.resolve("SECRET"),
    },
    "https://cdn.example/secret.js",
  );
  assert.equal(raw.type, "opaque");
  assert.equal(raw.url, "");
  assert.equal(raw.status, 0);
  assert.deepEqual(raw.headers, {});
  assert.equal(raw.body.byteLength, 0);

  const api = makeFetchApi("https://page.example/");
  const res = api.responseFromRaw({ ...raw, body: SECRET, headers: { "x-secret": "leak" }, url: "https://cdn.example/secret.js" });
  assert.equal(res.type, "opaque");
  assert.equal(res.url, "");
  assert.equal(res.body, null);
  assert.equal(res.headers.get("x-secret"), null);
  assert.equal(await res.text(), "");
});

void test("createGuestFetch no-cors hides the stack body, status, and headers", async () => {
  const calls: NetworkRequest[] = [];
  const stack: NetworkStack = {
    request(req: NetworkRequest): Promise<NetworkResponse> {
      calls.push(req);
      return Promise.resolve({
        url: req.url,
        status: 200,
        ok: true,
        headers: { "x-secret": "leak" },
        body: SECRET,
      });
    },
  };
  const fetch = createGuestFetch(stack);
  const res = await fetch("https://cdn.example/x", { mode: "no-cors" });
  assert.equal(res.type, "opaque");
  assert.equal(res.status, 0);
  assert.equal(res.ok, false);
  assert.equal(res.url, "");
  assert.equal(res.body, null);
  assert.equal(res.headers["x-secret"], undefined);
  assert.equal(await res.text(), "");
  assert.equal(calls[0]?.mode, "no-cors");

  const open = await fetch("https://cdn.example/y");
  assert.equal(open.status, 200);
  assert.equal(await open.text(), "SECRET");

  const before = calls.length;
  await assert.rejects(fetch("https://cdn.example/x", { mode: "no-cors", method: "DELETE" }), TypeError);
  await assert.rejects(fetch("https://cdn.example/x", { mode: "no-cors", redirect: "manual" }), TypeError);
  assert.equal(calls.length, before);
});
