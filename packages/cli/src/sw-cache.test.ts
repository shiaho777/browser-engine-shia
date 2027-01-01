import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CacheDirectory } from "./sw-cache.js";

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "sw-cache-test-"));
}

void test("CacheDirectory round-trips entries through a second instance", () => {
  const dir = tempDir();
  try {
    const a = new CacheDirectory(dir);
    a.write(
      "app-v1",
      new Map([
        [
          "https://example.test/asset.js",
          {
            url: "https://example.test/asset.js",
            status: 200,
            headers: { "content-type": "application/javascript" },
            body: new TextEncoder().encode("console.log(1);"),
          },
        ],
      ]),
    );
    // A different worker/realm reading the same directory sees the entry.
    const b = new CacheDirectory(dir);
    assert.deepEqual(b.names(), ["app-v1"]);
    assert.equal(b.has("app-v1"), true);
    const entry = b.read("app-v1").get("https://example.test/asset.js");
    assert.ok(entry !== undefined);
    assert.equal(entry.status, 200);
    assert.equal(entry.headers["content-type"], "application/javascript");
    assert.equal(new TextDecoder().decode(entry.body), "console.log(1);");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("CacheDirectory deletes caches and ignores unrelated/corrupt files", () => {
  const dir = tempDir();
  try {
    const store = new CacheDirectory(dir);
    store.write("one", new Map());
    store.write("two", new Map());
    assert.equal(store.delete("one"), true);
    assert.equal(store.delete("one"), false);
    assert.deepEqual(store.names().sort(), ["two"]);
    // A non-cache JSON file is not reported as a cache name.
    writeFileSync(join(dir, "unrelated.json"), "{}");
    assert.deepEqual(store.names(), ["two"]);
    assert.ok(readdirSync(dir).some((f) => f.startsWith("cache-")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("CacheDirectory separates origins and never imports unscoped caches", () => {
  const dir = tempDir();
  try {
    new CacheDirectory(dir).write("legacy", new Map());
    const a = new CacheDirectory(dir, "https://example.test/a/sw.js");
    const b = new CacheDirectory(dir, "https://example.test:444/a/sw.js");
    a.write("images", new Map());
    assert.deepEqual(new CacheDirectory(dir, "https://example.test/b").names(), ["images"]);
    assert.deepEqual(b.names(), []);
    b.write("images", new Map());
    assert.equal(b.delete("images"), true);
    assert.equal(a.has("images"), true);
    assert.deepEqual(new CacheDirectory(dir, "http://example.test/").names(), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
