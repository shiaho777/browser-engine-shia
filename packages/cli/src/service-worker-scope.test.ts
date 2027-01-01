import test from "node:test";
import assert from "node:assert/strict";

import { serviceWorkerScopeMatches } from "./service-worker.js";

void test("service worker scope matches on path-segment boundaries", () => {
  const scope = "https://example.test/app/";
  assert.equal(serviceWorkerScopeMatches(scope, "https://example.test/app/"), true);
  assert.equal(serviceWorkerScopeMatches(scope, "https://example.test/app/page"), true);
  assert.equal(serviceWorkerScopeMatches(scope, "https://example.test/application"), false);
  assert.equal(serviceWorkerScopeMatches(scope, "https://example.test/app"), false);
});

void test("a scope without a trailing slash covers its exact path and children only", () => {
  const scope = "https://example.test/app";
  assert.equal(serviceWorkerScopeMatches(scope, "https://example.test/app"), true);
  assert.equal(serviceWorkerScopeMatches(scope, "https://example.test/app/page"), true);
  assert.equal(serviceWorkerScopeMatches(scope, "https://example.test/application"), false);
});

void test("scopes never cross origins", () => {
  assert.equal(
    serviceWorkerScopeMatches("https://example.test/", "https://other.test/page"),
    false,
  );
});
