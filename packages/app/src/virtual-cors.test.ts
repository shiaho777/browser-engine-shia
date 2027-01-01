import assert from "node:assert/strict";
import { test } from "node:test";
import { virtualNetworkTransport, type VirtualResource } from "@browser-engine/cli";
import { createBrowserNetworkStack } from "@browser-engine/guest";
import { loadPage } from "./page.js";

void test("a rendered page uses the same CORS gates on a virtual transport and its HTTP cache", async () => {
  const site = "https://page.example";
  const api = "https://api.example";
  const resources = new Map<string, VirtualResource>([
    [`${site}/`, `<!doctype html><title>waiting</title><script type="module">
      const read = (url, init) => fetch(url, init).then(async r => [r.status, r.headers.get('x-result'), await r.text()], e => e.name);
      const put = {method: 'PUT', headers: {'x-write':'1'}, body: 'field=value'};
      const results = await Promise.all([
        read('${api}/cached'), read('${api}/approved', put), read('${api}/unapproved', put), read('${api}/redirect')
      ]);
      document.title = JSON.stringify(results);
    </script>`],
    [`${api}/cached`, { headers: { "Cache-Control": "max-age=3600" }, body: "cached" }],
    [`OPTIONS ${api}/approved`, {
      status: 204,
      headers: { "Access-Control-Allow-Origin": site, "Access-Control-Allow-Methods": "PUT", "Access-Control-Allow-Headers": "x-write" },
    }],
    [`PUT ${api}/approved`, {
      status: 201,
      headers: { "Access-Control-Allow-Origin": site, "Access-Control-Expose-Headers": "X-Result", "X-Result": "visible" },
      body: "created",
    }],
    [`${api}/redirect`, { status: 302, headers: { Location: "/no-approval", "Access-Control-Allow-Origin": site } }],
    [`${api}/no-approval`, "hidden"],
  ]);
  const requests: { url: string; method: string; origin: string | undefined; body: string }[] = [];
  const serve = virtualNetworkTransport(resources);
  const network = createBrowserNetworkStack({
    transport: (request) => {
      requests.push({
        url: request.url, method: request.method, origin: request.headers["origin"],
        body: request.body === undefined ? "" : new TextDecoder().decode(request.body),
      });
      return serve(request);
    },
  });
  await network.request({ url: `${api}/cached`, initiator: api, mode: "cors", credentials: "same-origin" });
  const page = await loadPage(`${site}/`, { network, keepAlive: true });
  try {
    assert.ok(page);
    assert.deepEqual(JSON.parse(page.title), ["TypeError", [201, "visible", "created"], "TypeError", "TypeError"]);
    assert.deepEqual(requests.filter((r) => r.method === "PUT"), [
      { url: `${api}/approved`, method: "PUT", origin: site, body: "field=value" },
    ]);
    assert.equal(requests.filter((r) => r.url === `${api}/cached`).length, 1);
    assert.deepEqual(requests.filter((r) => r.method === "OPTIONS").map((r) => r.url).sort(), [
      `${api}/approved`, `${api}/unapproved`,
    ]);
  } finally {
    page?.runtime?.disposeWorkers?.();
    page?.media?.dispose();
  }
});
