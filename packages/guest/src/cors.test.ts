/**
 * RFC 0028 — CORS machinery: safelists, preflight+cache, per-hop ACAO,
 * credentials modes, response filtering, `crossorigin` attribute mapping.
 */
import test from "node:test";
import assert from "node:assert/strict";

import {
  CORS_SAFELISTED_METHODS,
  CorsCache,
  acaoAllows,
  crossoriginSettings,
  exposedHeaderNames,
  filterCorsResponseHeaders,
  isCorsSafelistedRequestHeader,
  needsCorsPreflight,
  nonSafelistedHeaderNames,
  validatePreflight,
  createBrowserNetworkStack,
  networkStackToBrowserFetch,
} from "./index.js";

const PAGE = "https://page.example/app";
const resolveAddresses = () => Promise.resolve([{ address: "192.0.2.1", family: 4 as const }]);
const API = "https://api.example/data";

// ---------- unit: safelist + preflight need ----------

void test("safelist: methods GET/HEAD/POST; headers accept/content-type-limited", () => {
  assert.ok(CORS_SAFELISTED_METHODS.has("GET"));
  assert.ok(isCorsSafelistedRequestHeader("accept", "*/*"));
  assert.ok(isCorsSafelistedRequestHeader("Content-Type", "text/plain; charset=utf-8"));
  assert.ok(!isCorsSafelistedRequestHeader("Content-Type", "application/json"));
  assert.ok(!isCorsSafelistedRequestHeader("X-Requested-With", "fetch"));
  assert.ok(isCorsSafelistedRequestHeader("range", "bytes=0-100"));
  assert.ok(!isCorsSafelistedRequestHeader("range", "bytes=0-100,200-300"));
});

void test("needsPreflight: unsafe method or non-safelisted header", () => {
  assert.equal(needsCorsPreflight("GET", {}), false);
  assert.equal(needsCorsPreflight("PUT", {}), true);
  assert.equal(needsCorsPreflight("POST", { "content-type": "application/json" }), true);
  assert.equal(needsCorsPreflight("POST", { "content-type": "text/plain" }), false);
  assert.deepEqual(nonSafelistedHeaderNames({ "X-B": "1", "content-type": "text/plain", "x-a": "2" }), ["x-a", "x-b"]);
});

void test("acaoAllows: '*', exact origin, credentials require ACC:true", () => {
  assert.equal(acaoAllows({ "access-control-allow-origin": "*" }, "https://a.example", false), true);
  assert.equal(acaoAllows({ "access-control-allow-origin": "*" }, "https://a.example", true), false);
  assert.equal(
    acaoAllows(
      { "access-control-allow-origin": "https://a.example", "access-control-allow-credentials": "true" },
      "https://a.example",
      true,
    ),
    true,
  );
  assert.equal(acaoAllows({ "access-control-allow-origin": "https://b.example" }, "https://a.example", false), false);
  assert.equal(acaoAllows({}, "https://a.example", false), false);
});

void test("validatePreflight: status, method, headers, authorization carve-out", () => {
  const req = { origin: "https://a.example", method: "PUT", headerNames: ["x-api-key"], withCredentials: false };
  const ok = validatePreflight(
    { status: 200, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "*", "access-control-allow-headers": "*" } },
    req,
  );
  assert.equal(ok.ok, true);
  assert.equal(validatePreflight({ status: 404, headers: { "access-control-allow-origin": "*" } }, req).ok, false);
  assert.equal(
    validatePreflight({ status: 200, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET" } }, req).ok,
    false,
  );
  assert.equal(
    validatePreflight({ status: 200, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "*", "access-control-allow-headers": "x-other" } }, req).ok,
    false,
  );
  // `*` does not cover `authorization` (spec carve-out).
  const authReq = { ...req, headerNames: ["authorization"] };
  assert.equal(
    validatePreflight(
      { status: 200, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "*", "access-control-allow-headers": "*" } },
      authReq,
    ).ok,
    false,
  );
});

void test("filterCorsResponseHeaders: safelist ∪ Expose-Headers; '*' covers all", () => {
  const headers = {
    "content-type": "application/json",
    "x-secret": "hidden",
    "x-public": "shown",
    "access-control-expose-headers": "x-public",
  };
  const filtered = filterCorsResponseHeaders(headers);
  assert.equal(filtered["content-type"], "application/json");
  assert.equal(filtered["x-public"], "shown");
  assert.equal(filtered["x-secret"], undefined);
  const all = exposedHeaderNames({ ...headers, "access-control-expose-headers": "*" });
  assert.ok(all.has("x-secret"));
});

void test("CorsCache: covers method+headers, expires, per-credentials key", () => {
  const cache = new CorsCache();
  cache.store("https://a.example", "https://api.example/x", false, {
    "access-control-allow-methods": "PUT, DELETE",
    "access-control-allow-headers": "x-a",
    "access-control-max-age": "60",
  });
  assert.equal(cache.lookup("https://a.example", "https://api.example/x", false, "PUT", ["x-a"]), true);
  assert.equal(cache.lookup("https://a.example", "https://api.example/x", false, "PATCH", []), false);
  assert.equal(cache.lookup("https://a.example", "https://api.example/x", false, "PUT", ["x-b"]), false);
  // Credentialed entries key separately.
  assert.equal(cache.lookup("https://a.example", "https://api.example/x", true, "PUT", ["x-a"]), false);
  // Expired entries miss.
  const stale = new CorsCache();
  stale.store("https://a.example", "https://api.example/x", false, {}, 0);
  assert.equal(stale.lookup("https://a.example", "https://api.example/x", false, "GET", [], Date.now() + 600_000), false);
});

void test("credentialed preflight cache entries require exact grants and honor zero max-age", () => {
  const cache = new CorsCache();
  const origin = "https://page.example";
  const url = "https://api.example/data";
  cache.store(origin, url, true, {
    "access-control-allow-methods": "PUT, *",
    "access-control-allow-headers": "x-granted, *",
  }, 10);
  assert.equal(cache.lookup(origin, url, true, "PUT", ["x-granted"], 11), true);
  assert.equal(cache.lookup(origin, url, true, "DELETE", ["x-granted"], 11), false);
  assert.equal(cache.lookup(origin, url, true, "PUT", ["x-other"], 11), false);
  cache.store(origin, url, true, {
    "access-control-allow-methods": "PUT", "access-control-allow-headers": "x-granted",
    "access-control-max-age": "0",
  }, 20);
  assert.equal(cache.lookup(origin, url, true, "PUT", ["x-granted"], 20), false);
});

void test("crossoriginSettings: absent→null, anonymous→same-origin, use-credentials→include", () => {
  assert.equal(crossoriginSettings(null), null);
  assert.equal(crossoriginSettings(undefined), null);
  assert.deepEqual(crossoriginSettings(""), { mode: "cors", credentials: "same-origin" });
  assert.deepEqual(crossoriginSettings("anonymous"), { mode: "cors", credentials: "same-origin" });
  assert.deepEqual(crossoriginSettings("bogus"), { mode: "cors", credentials: "same-origin" });
  assert.deepEqual(crossoriginSettings("use-credentials"), { mode: "cors", credentials: "include" });
});

// ---------- stack-level integration (stubbed transport) ----------

interface CapturedReq {
  url: string;
  method: string;
  headers: Record<string, string>;
}

/** Install a stub `fetch` driven by a per-URL responder map; returns the request log. */
async function withStubbedFetch<T>(
  responders: ReadonlyMap<string, (req: CapturedReq) => { status: number; headers?: Record<string, string>; body?: string }>,
  run: () => Promise<T>,
): Promise<{ result: T; requests: CapturedReq[] }> {
  const requests: CapturedReq[] = [];
  const orig = globalThis.fetch;
  const origEnv = process.env["BROWSER_ENGINE_USE_CURL"];
  process.env["BROWSER_ENGINE_USE_CURL"] = "0";
  globalThis.fetch = ((input: unknown, init?: { method?: string; headers?: Record<string, string> }) => {
    const url = typeof input === "string" ? input : (input as URL).href;
    const captured: CapturedReq = {
      url,
      method: (init?.method ?? "GET").toUpperCase(),
      headers: { ...(init?.headers ?? {}) },
    };
    requests.push(captured);
    const responder = responders.get(url);
    if (responder === undefined) return Promise.resolve(new Response("nf", { status: 404 }));
    const r = responder(captured);
    return Promise.resolve(
      new Response(r.body ?? "", {
        status: r.status,
        ...(r.headers !== undefined ? { headers: r.headers } : {}),
      }),
    );
  }) as typeof fetch;
  try {
    return { result: await run(), requests };
  } finally {
    globalThis.fetch = orig;
    if (origEnv === undefined) delete process.env["BROWSER_ENGINE_USE_CURL"];
    else process.env["BROWSER_ENGINE_USE_CURL"] = origEnv;
  }
}

const stack = () => createBrowserNetworkStack({ resolveAddresses, baseUrl: PAGE });

void test("same-origin GET: no preflight, no CORS gate, full headers visible", async () => {
  const { requests, result } = await withStubbedFetch(
    new Map([[`${PAGE}/self`, () => ({ status: 200, body: "ok", headers: { "x-anything": "1" } })]]),
    () => stack().request({ url: `${PAGE}/self`, mode: "cors", destination: "empty" }),
  );
  assert.equal(result.body.length > 0, true);
  assert.equal(requests.length, 1, "no OPTIONS issued for a same-origin request");
  assert.equal(requests[0]?.method, "GET");
});

void test("cors GET: Origin header sent; missing ACAO rejects; ACAO:* passes", async () => {
  const { requests: denyReqs } = await withStubbedFetch(new Map([[API, () => ({ status: 200, body: "x" })]]), async () => {
    await assert.rejects(() => stack().request({ url: API, mode: "cors", initiator: PAGE }), /cors/i);
  });
  assert.equal(denyReqs.length, 1);
  assert.equal(denyReqs[0]?.headers["origin"], "https://page.example", "Origin rides the cors request");

  const { result } = await withStubbedFetch(
    new Map([[API, () => ({ status: 200, body: "y", headers: { "access-control-allow-origin": "*" } })]]),
    () => stack().request({ url: API, mode: "cors", initiator: PAGE }),
  );
  assert.equal(new TextDecoder().decode(result.body), "y");
});

void test("cors PUT preflights with OPTIONS+ACRM/ACRH; failure rejects before actual request", async () => {
  let s: ReturnType<typeof stack>;
  const { requests } = await withStubbedFetch(
    new Map([
      [API, (req) =>
        req.method === "OPTIONS"
          ? {
              status: 200,
              headers: {
                "access-control-allow-origin": "https://page.example",
                "access-control-allow-methods": "PUT",
                "access-control-allow-headers": "content-type",
              },
            }
          : { status: 200, body: "done", headers: { "access-control-allow-origin": "https://page.example" } }],
    ]),
    async () => {
      s = stack();
      const res = await s.request({
        url: API,
        method: "PUT",
        mode: "cors",
        initiator: PAGE,
        headers: { "content-type": "application/json" },
      });
      return res.status;
    },
  );
  assert.equal(requests[0]?.method, "OPTIONS", "preflight issued first");
  assert.equal(requests[0]?.headers["access-control-request-method"], "PUT");
  assert.equal(requests[0]?.headers["access-control-request-headers"], "content-type");
  assert.equal(requests[1]?.method, "PUT", "actual request follows a passing preflight");
});

void test("failed preflight blocks the actual request entirely", async () => {
  const { requests } = await withStubbedFetch(
    new Map([[API, () => ({ status: 200, body: "x" })]]), // no ACAO anywhere
    async () => {
      await assert.rejects(
        () => stack().request({ url: API, method: "DELETE", mode: "cors", initiator: PAGE }),
        /preflight/i,
      );
    },
  );
  assert.equal(requests.length, 1, "only the OPTIONS hit the wire");
  assert.equal(requests[0]?.method, "OPTIONS");
});

void test("preflight cache: the second PUT sends no OPTIONS", async () => {
  let s: ReturnType<typeof stack>;
  const responders = new Map([
    [API, (req: CapturedReq) =>
      req.method === "OPTIONS"
        ? {
            status: 200,
            headers: {
              "access-control-allow-origin": "*",
              "access-control-allow-methods": "*",
              "access-control-allow-headers": "*",
              "access-control-max-age": "600",
            },
          }
        : { status: 200, body: "done", headers: { "access-control-allow-origin": "*" } }],
  ]);
  const { requests } = await withStubbedFetch(responders, async () => {
    s = stack();
    await s.request({ url: API, method: "PUT", mode: "cors", initiator: PAGE, headers: { "x-a": "1" } });
    await s.request({ url: API, method: "PUT", mode: "cors", initiator: PAGE, headers: { "x-a": "1" } });
  });
  assert.deepEqual(requests.map((r) => r.method), ["OPTIONS", "PUT", "PUT"]);
});

void test("same-origin mode rejects cross-origin without touching the wire", async () => {
  const { requests } = await withStubbedFetch(new Map(), async () => {
    await assert.rejects(
      () => stack().request({ url: API, mode: "same-origin", initiator: PAGE }),
      /same-origin/i,
    );
  });
  assert.equal(requests.length, 0);
});

void test("no-cors strips non-safelisted headers; non-safelisted method rejects", async () => {
  const { requests } = await withStubbedFetch(
    new Map([[API, () => ({ status: 200, body: "ok" })]]),
    async () => {
      await stack().request({
        url: API,
        mode: "no-cors",
        initiator: PAGE,
        headers: { "x-custom": "gone", accept: "kept" },
      });
    },
  );
  assert.equal(requests[0]?.headers["x-custom"], undefined, "non-safelisted header stripped");
  assert.ok(requests[0]?.headers["accept"] !== undefined, "safelisted header survives");

  await withStubbedFetch(new Map(), async () => {
    await assert.rejects(
      () => stack().request({ url: API, method: "DELETE", mode: "no-cors", initiator: PAGE }),
      /no-cors/,
    );
  });
});

void test("credentials: omit suppresses Cookie, same-origin suppresses cross-origin", async () => {
  const responders = new Map<string, (req: CapturedReq) => { status: number; headers?: Record<string, string>; body?: string }>([
    [API, () => ({ status: 200, body: "x", headers: { "access-control-allow-origin": "*" } })],
    // Credentialed responses must echo the origin + ACC:true — `*` can't.
    [`${API}-cred`, (req) => ({
      status: 200,
      body: "x",
      headers: {
        "access-control-allow-origin": req.headers["origin"] ?? "",
        "access-control-allow-credentials": "true",
      },
    })],
  ]);
  const { requests: omitReqs } = await withStubbedFetch(responders, () =>
    stack().request({ url: API, mode: "cors", credentials: "omit", initiator: PAGE, headers: { cookie: "a=b" } }),
  );
  assert.equal(omitReqs[0]?.headers["cookie"], undefined, "omit strips caller cookie");

  const { requests: inclReqs } = await withStubbedFetch(responders, () =>
    stack().request({ url: `${API}-cred`, mode: "cors", credentials: "include", initiator: PAGE, headers: { cookie: "a=b" } }),
  );
  assert.equal(inclReqs[0]?.headers["cookie"], "a=b", "include keeps caller cookie");
});

void test("credentialed cors requires ACAO origin match + ACC:true", async () => {
  await withStubbedFetch(
    new Map([[API, () => ({ status: 200, headers: { "access-control-allow-origin": "*" }, body: "x" })]]),
    () =>
      assert.rejects(
        () => stack().request({ url: API, mode: "cors", credentials: "include", initiator: PAGE }),
        /cors/i,
      ),
  );
});

void test("redirect into a foreign origin without ACAO still fails (per-hop check)", async () => {
  const foreign = "https://evil.example/x";
  const { requests } = await withStubbedFetch(
    new Map<string, (req: CapturedReq) => { status: number; headers?: Record<string, string>; body?: string }>([
      [`${PAGE}/redir`, () => ({ status: 302, headers: { location: foreign } })],
      [foreign, () => ({ status: 200, body: "leak" })], // no ACAO on hop 2
    ]),
    async () => {
      await assert.rejects(() => stack().request({ url: `${PAGE}/redir`, mode: "cors", initiator: PAGE }), /cors/i);
    },
  );
  assert.deepEqual(requests.map((r) => r.url), [`${PAGE}/redir`, foreign]);
});

void test("networkStackToBrowserFetch: no-cors → opaque; cors → filtered headers", async () => {
  let fetch!: ReturnType<typeof networkStackToBrowserFetch>;
  const same = `${PAGE}/mine`;
  const { result, requests } = await withStubbedFetch(
    new Map<string, (req: CapturedReq) => { status: number; headers?: Record<string, string>; body?: string }>([
      [API, () => ({ status: 200, body: "x", headers: { "access-control-allow-origin": "*", "x-secret": "s", "x-open": "o", "access-control-expose-headers": "x-open" } })],
      [same, () => ({ status: 200, body: "SECRET", headers: { "x-secret": "leak", "content-type": "text/plain" } })],
    ]),
    async () => {
      fetch = networkStackToBrowserFetch(stack(), PAGE);
      const corsRes = await fetch(API, { mode: "cors" });
      const opaqueRes = await fetch(API, { mode: "no-cors" });
      const sameRes = await fetch(same, { mode: "no-cors" });
      return { corsRes, opaqueRes, sameRes };
    },
  );
  assert.equal(result.corsRes.status, 200);
  assert.equal((result.corsRes.headers as { get(n: string): string | null }).get("x-secret"), null, "non-exposed header hidden");
  assert.equal((result.corsRes.headers as { get(n: string): string | null }).get("x-open"), "o", "exposed header visible");
  const opaque = result.opaqueRes as typeof result.opaqueRes & {
    type: string;
    url: string;
    statusText: string;
    redirected: boolean;
    body: unknown;
    bodyUsed: boolean;
    text: () => Promise<string>;
    headers: { get(n: string): string | null; set(n: string, v: string): void };
    clone: () => { type: string; status: number; url: string; body: unknown };
  };
  assert.equal(opaque.type, "opaque");
  assert.equal(opaque.status, 0, "opaque response status is 0");
  assert.equal(opaque.statusText, "");
  assert.equal(opaque.ok, false);
  assert.equal(opaque.url, "");
  assert.equal(opaque.redirected, false);
  assert.equal(opaque.body, null);
  assert.equal(opaque.headers.get("x-secret"), null);
  assert.equal(await opaque.text(), "");
  assert.equal(opaque.bodyUsed, false);
  assert.throws(() => opaque.headers.set("x", "1"), TypeError);
  const cloned = opaque.clone();
  assert.equal(cloned.type, "opaque");
  assert.equal(cloned.status, 0);
  assert.equal(cloned.url, "");
  assert.equal(cloned.body, null);
  const sameRes = result.sameRes as typeof opaque;
  assert.equal(sameRes.type, "basic");
  assert.equal(sameRes.status, 200);
  assert.equal(await sameRes.text(), "SECRET");
  assert.equal(sameRes.headers.get("x-secret"), "leak");
  const before = requests.length;
  await assert.rejects(fetch(API, { mode: "no-cors", redirect: "manual" }), TypeError);
  assert.equal(requests.length, before, "non-follow no-cors does not touch the wire");
});

void test("redirected preflight is followed and re-validated at the new target", async () => {
  const FINAL = "https://cdn.example/final";
  type Responder = (req: CapturedReq) => { status: number; headers?: Record<string, string>; body?: string };
  const responders = new Map<string, Responder>([
    [
      API,
      (req: CapturedReq) =>
        req.method === "OPTIONS"
          ? { status: 307, headers: { location: FINAL } }
          : { status: 200, body: "done", headers: { "access-control-allow-origin": "https://page.example" } },
    ],
    [
      FINAL,
      (req: CapturedReq) =>
        req.method === "OPTIONS"
          ? {
              status: 200,
              headers: {
                "access-control-allow-origin": "https://page.example",
                "access-control-allow-methods": "PUT",
              },
            }
          : { status: 500, body: "" },
    ],
  ]);
  const { requests, result } = await withStubbedFetch(responders, async () => {
    const s = stack();
    return s.request({ url: API, method: "PUT", mode: "cors", initiator: PAGE });
  });
  assert.equal(result.status, 200);
  assert.deepEqual(
    requests.map((r) => `${r.method} ${r.url}`),
    [`OPTIONS ${API}`, `OPTIONS ${FINAL}`, `PUT ${API}`],
    "the permission check moves to the redirect target; the actual request stays at the original URL",
  );
});

void test("redirected preflight still fails when the target refuses the method", async () => {
  const FINAL = "https://cdn.example/refuse";
  type Responder = (req: CapturedReq) => { status: number; headers?: Record<string, string>; body?: string };
  const responders = new Map<string, Responder>([
    [API, (req: CapturedReq) => (req.method === "OPTIONS" ? { status: 302, headers: { location: FINAL } } : { status: 200, body: "x" })],
    [FINAL, () => ({ status: 200, headers: { "access-control-allow-origin": "*", "access-control-allow-methods": "GET" } })],
  ]);
  const { requests } = await withStubbedFetch(responders, async () => {
    const s = stack();
    await assert.rejects(
      () => s.request({ url: API, method: "PUT", mode: "cors", initiator: PAGE }),
      /preflight/i,
    );
  });
  assert.deepEqual(requests.map((r) => r.method), ["OPTIONS", "OPTIONS"], "no actual PUT after the refusal");
});
