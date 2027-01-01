import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { HstsStore } from "@browser-engine/guest";
import { LocalStorageRegistry } from "./local-storage.js";
import { Bookmarks, clearProfileData, ProfileHsts, SessionFile } from "./profile-files.js";
import { TabHost } from "./tab-host.js";

void test("profile cookie lifetime, HttpOnly, deletion and separation survive renderer restart", async t => {
  const profileDir = await mkdtemp(join(tmpdir(), "shia-profile-"));
  const server = createServer((req, res) => {
    if (req.url === "/store") res.setHeader("Set-Cookie", ["temp=1", "saved=2; Max-Age=600; HttpOnly", "old=3; Max-Age=0"]);
    if (req.url === "/forget") res.setHeader("Set-Cookie", "saved=; Max-Age=0; HttpOnly");
    res.writeHead(200, {"content-type": "text/html"}).end(
      '<title>' + (req.headers.cookie || "empty") + '</title><script>document.title += "|" + document.cookie</script>');
  });
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(profileDir, { recursive: true, force: true });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const visit = async (path: string, dir?: string): Promise<string> => {
    const host = new TabHost(dir ? { profileDir: dir } : {});
    try {
      await host.active.navigate("http://127.0.0.1:" + address.port + path);
      return host.active.title;
    } finally {
      await host.dispose();
    }
  };
  await visit("/store", profileDir);
  const path = join(profileDir, "cookies.json");
  assert.equal((await stat(path)).mode & 0o777, 0o600);
  assert.doesNotMatch(await readFile(path, "utf8"), /temp|old/);
  assert.equal(await visit("/"), "empty|");
  assert.equal(await visit("/", join(profileDir, "other")), "empty|");
  assert.equal(await visit("/forget", profileDir), "saved=2|");
  assert.equal(await visit("/", profileDir), "empty|");
});

void test("profile restores a damaged checkpoint and round trips Netscape bookmarks", async t => {
  const dir = await mkdtemp(join(tmpdir(), "shia-session-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "session.json");
  const file = new SessionFile(path);
  const snapshot = (url: string) => ({ activeIndex: 0, tabs: [{ history: {
    entries: [{ url, title: "Doc", stateJson: null, docKey: 1, scrollY: 42 }], index: 0,
  } }] });
  assert.equal(await file.save({ activeIndex: 0, tabs: [] }), false);
  assert.equal(await file.save(snapshot("engine://home")), true);
  assert.equal(await file.save(snapshot("engine://home")), true);
  await file.save(snapshot("engine://live"));
  await writeFile(path, '{"tabs":[{}],"activeIndex":0}');
  assert.deepEqual(await new SessionFile(path).load(), snapshot("engine://home"));
  assert.deepEqual(JSON.parse(await readFile(path, "utf8")), snapshot("engine://home"));
  const marks = new Bookmarks(dir);
  const html = join(dir, "links.html");
  await writeFile(html, '<a href="https://site.test/?a=1&amp;b=2"><b>树</b> &amp; &lt;1&gt;</a><a href="javascript:alert()">bad</a>');
  assert.equal(await marks.transfer("import", html), 1);
  assert.equal(await marks.transfer("import", html), 0);
  assert.equal(await marks.transfer("export", html + ".out"), 1);
  const second = new Bookmarks(join(dir, "second"));
  await second.transfer("import", html + ".out");
  assert.deepEqual(second.list(), [{ title: "树 & <1>", url: "https://site.test/?a=1&b=2" }]);
});

void test("profile HSTS merges renderer changes without extending expiry after restart", async t => {
  const dir = await mkdtemp(join(tmpdir(), "shia-transport-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const profile = new ProfileHsts(dir);
  const one = new HstsStore(change => profile.update(change));
  const two = new HstsStore(change => profile.update(change));
  const start = Date.now();
  one.observe("first.test", "max-age=60; includeSubDomains", start);
  two.observe("second.test", "max-age=300", start);
  await profile.flush();
  const reopened = new ProfileHsts(dir);
  assert.equal(reopened.shouldUpgrade("sub.first.test", start + 59999), true);
  assert.equal(reopened.shouldUpgrade("sub.first.test", start + 60000), false);
  assert.equal(reopened.shouldUpgrade("second.test", start + 60000), true);
  two.observe("first.test", "max-age=0");
  await profile.flush();
  assert.equal(new ProfileHsts(dir).shouldUpgrade("first.test"), false);
  assert.equal(new ProfileHsts().shouldUpgrade("second.test"), false);
});

void test("storage quota rejects growth atomically and returns space on deletion", () => {
  const registry = new LocalStorageRegistry();
  const a = registry.forOrigin("https://a.test");
  const b = registry.forOrigin("https://b.test");
  a.setItem("k", "x".repeat(5 * 1024 * 1024 - 1));
  assert.throws(() => a.setItem("k", "y".repeat(5 * 1024 * 1024)), { name: "QuotaExceededError" });
  assert.equal(a.getItem("k")?.charAt(0), "x");
  b.setItem("k", "other");
  a.removeItem("k");
  a.setItem("k", "new");
  assert.equal(b.getItem("k"), "other");
  assert.equal(a.getItem("k"), "new");
});

void test("profile clearing separates site data from saved sessions and preserves bookmarks and HSTS", async t => {
  const dir = await mkdtemp(join(tmpdir(), "shia-clean-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const name of ["cookies.json", "local-storage.json", "session.json", "session.json.bak", "bookmarks.json", "hsts.json"]) {
    await writeFile(join(dir, name), "[]");
  }
  assert.deepEqual((await clearProfileData(dir, true, false)).sort(), ["cookies.json", "local-storage.json"]);
  assert.deepEqual((await clearProfileData(dir, false, true)).sort(), ["session.json", "session.json.bak"]);
  for (const name of ["bookmarks.json", "hsts.json"]) assert.equal(await readFile(join(dir, name), "utf8"), "[]");
});
