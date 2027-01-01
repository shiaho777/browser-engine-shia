import test from "node:test";
import assert from "node:assert/strict";

import { createBrowserNetworkStack, HstsStore } from "@browser-engine/guest";

import { TabSession } from "./tab-session.js";
import { loadPage } from "./page.js";

void test("TabSession shares the injected HSTS store with its network stack", () => {
  const store = new HstsStore();
  store.observe("example.test", "max-age=3600; includeSubDomains");
  const tab = new TabSession(1, undefined, undefined, store);
  assert.equal(tab.network.hsts, store, "the profile's store is the stack's store");
  assert.equal(tab.network.hsts.shouldUpgrade("example.test"), true);
  assert.equal(tab.network.hsts.shouldUpgrade("sub.example.test"), true);
});

void test("preload upgrades a document's same-origin Fetch before mixed-content and CSP checks", async () => {
  const site = "https://shia-hsts-demo.app";
  const requests: string[] = [];
  const encoder = new TextEncoder();
  for (const scriptKind of ["", ' type="module"']) {
    const network = createBrowserNetworkStack({
      transport: ({ url }) => {
        requests.push(url);
        if (url === `${site}/`) {
          return Promise.resolve({
            status: 200,
            headers: { "content-type": "text/html", "content-security-policy": "connect-src 'self'" },
            body: encoder.encode(`<!doctype html><title>pending</title><script${scriptKind}>
              fetch("http://shia-hsts-demo.app/value", {mode:"same-origin"})
                .then(r => r.text()).then(text => { document.title = text; })
                .catch(e => { document.title = e.name; });
            </script>`),
          });
        }
        return Promise.resolve({ status: 200, headers: { "content-type": "text/plain" }, body: encoder.encode("upgraded") });
      },
    });
    const page = await loadPage(`${site}/`, { network, keepAlive: true });
    assert.ok(page);
    assert.equal(page.title, "upgraded");
    page.runtime?.disposeWorkers?.();
    page.media?.dispose();
  }
  assert.deepEqual(requests, [`${site}/`, `${site}/value`, `${site}/`, `${site}/value`]);
});
