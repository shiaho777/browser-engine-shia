import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpCache } from "./http-cache.js";

void test("background HTTP budgets retain the hottest entries and recover on activation", () => {
  const cache = new HttpCache();
  const store = (url: string, size: number) => cache.store(url, { url }, {
    url, status: 200, ok: true, headers: { "cache-control": "max-age=600" }, body: new Uint8Array(size),
  });
  const base = "https://cache.example/";
  const mib = 1024 * 1024;
  for (let i = 0; i < 6; i++) store(base + i, mib);
  assert.equal(cache.lookup(base + 0, { url: base + 0 }).kind, "fresh");
  cache.setBackground(true);
  assert.equal(cache.byteLength, 4 * mib);
  assert.equal(cache.lookup(base + 0, { url: base + 0 }).kind, "fresh");
  assert.equal(cache.lookup(base + 1, { url: base + 1 }).kind, "miss");
  store(base, 5 * mib);
  assert.equal(cache.byteLength, 4 * mib);
  for (let i = 0; i < 110; i++) store(base + i, 1);
  assert.equal(cache.size, 96);
  cache.setBackground(false);
  store(base, 5 * mib);
  assert.equal(cache.byteLength, 5 * mib + 96);
});
