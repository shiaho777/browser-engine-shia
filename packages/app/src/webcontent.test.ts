/**
 * End-to-end RFC 0004 test: a real web-content worker behind the binary IPC
 * protocol — navigate, hit-test, click-to-focus, text edit, pump, frame pull,
 * and renderer kill → lazy respawn.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";
import { decodePng } from "@browser-engine/test-harness";

import { HOME_URL, FORM_URL } from "./home.js";
import { WebContentClient } from "./webcontent-client.js";
import { TabHost } from "./tab-host.js";

const VP = { width: 900, height: 700, devicePixelRatio: 1 };

void test("web-content worker round-trips the full engine surface", async (t) => {
  const client = new WebContentClient();
  t.after(async () => client.terminate());

  const pong = await client.ping();
  assert.equal(pong.ok, true);
  assert.ok(client.rendererPid && client.rendererPid !== process.pid);
  assert.ok(pong.fonts.length > 0, "renderer reports its own font stack");

  const nav = await client.navigate(HOME_URL, VP, { push: true });
  assert.equal(nav.frame?.url, "engine://home");
  assert.ok((nav.frame?.png?.byteLength ?? 0) > 100, "PNG bytes crossed the wire");
  assert.ok(nav.nav.hasPage);

  const hit = await client.hitTest(20, 20);
  assert.equal(typeof hit.cursor === "string", true);

  const bytes = await client.frameBytes();
  assert.ok((bytes.png?.byteLength ?? 0) > 100);
  assert.ok(bytes.frameRev >= 1);

  const navState = await client.navState();
  assert.equal(navState.url, "engine://home");
  assert.equal(navState.canGoForward, false);
});

void test("a positioned wheel honors page cancellation and scrolls the hit scrollport through IPC", async (t) => {
  const client = new WebContentClient();
  t.after(() => client.terminate());
  await client.loadHtml(`<!doctype html><style>
    html,body{margin:0}body{height:1200px}
    section{width:180px;height:120px;overflow:auto}
    a{display:block;height:72px}aside{height:360px}
  </style><section><a href="https://example.test/first">First</a>
  <a href="https://example.test/next">Next</a><aside></aside></section><script>
    document.querySelector("section").addEventListener("wheel", event => {
      if (event.isTrusted && event.shiftKey) event.preventDefault();
    }, { passive: false });
  </script>`, "wheel.html", VP);
  assert.equal((await client.hitTest(44, 25)).href, "https://example.test/first");
  await client.wheel(44, 25, 0, 72, 4);
  assert.equal((await client.hitTest(44, 25)).href, "https://example.test/first");
  const moved = await client.wheel(44, 25, 0, 72, 0);
  assert.equal(moved.frame?.scrollY, 0);
  assert.equal((await client.hitTest(44, 25)).href, "https://example.test/next");
});

void test("native frame metadata omits PNG and identifies new pixels across a same-URL reload", async (t) => {
  const client = new WebContentClient(undefined, undefined, undefined, undefined, true);
  t.after(() => client.terminate());
  let color = "red";
  const server = createServer((request, response) => {
    if (request.url === "/missing") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    response.end(`<!doctype html><title>Native surface</title><style>html { background: ${color} }</style>`);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const viewport = { width: 220, height: 240, devicePixelRatio: 2 };
  const first = (await client.navigate(url, viewport)).frame;
  assert.ok(first?.surfaceId);
  assert.equal(first.png, null);
  const raw = await client.surface();
  assert.ok(raw.pixels);
  assert.deepEqual([...raw.pixels.slice(0, 4)], [255, 0, 0, 255]);
  const snapshot = await client.frameBytes();
  assert.ok(snapshot.png);
  assert.equal(snapshot.frameRev, raw.frameRev);
  const decoded = decodePng(snapshot.png);
  assert.equal(decoded.width, viewport.width * 2);
  assert.equal(decoded.height, viewport.height * 2);
  assert.ok(Buffer.from(decoded.data).equals(raw.pixels));
  color = "blue";
  const second = (await client.reload()).frame;
  assert.ok(second?.surfaceId);
  assert.equal(second.frameRev, first.frameRev);
  assert.equal(second.png, null);
  assert.notEqual(second.surfaceId, first.surfaceId);
  const reloaded = await client.surface();
  assert.deepEqual([...reloaded.pixels!.slice(0, 4)], [0, 0, 255, 255]);
  const error = (await client.navigate(url + "missing", viewport)).frame;
  assert.ok(error?.surfaceId);
  assert.equal(error.png, null);
  assert.notEqual(error.surfaceId, second.surfaceId);
});

void test("click + commitText on a form page run inside the worker", async (t) => {
  const client = new WebContentClient();
  t.after(async () => client.terminate());
  await client.navigate(FORM_URL, VP, { push: true });

  // Find the editable node via the wire — the same scan the shell performs.
  let editableAt: { x: number; y: number } | null = null;
  for (let y = 0; y < VP.height && editableAt === null; y += 8) {
    for (let x = 0; x < VP.width; x += 8) {
      const hit = await client.hitTest(x, y);
      if (hit.editable !== null && hit.editable !== undefined) {
        editableAt = { x, y };
        break;
      }
    }
  }
  assert.ok(editableAt !== null, "expected an editable hit on the form page");

  const click = await client.click(editableAt.x, editableAt.y, VP);
  assert.equal(click.navigated, false);
  assert.ok(click.editable !== null);

  const typed = await client.commitText(click.editable.nodeId, "ipc hello 中文");
  assert.ok(typed.frame !== null);
  assert.ok((typed.frame?.frameRev ?? 0) >= 2, "edit produced a new frame rev");
});

void test("a killed renderer restores its last committed page without a request from the shell", async (t) => {
  const client = new WebContentClient();
  t.after(async () => client.terminate());
  await client.navigate(HOME_URL, VP, { push: true });
  const restored = new Promise<Parameters<NonNullable<WebContentClient["onRendererRestored"]>>[0]>((resolve) => {
    client.onRendererRestored = resolve;
  });
  await client.kill();
  const nav = await restored;
  assert.equal(nav.frame?.url, "engine://home");
  assert.ok((nav.frame?.png?.byteLength ?? 0) > 100);
});

void test("desktop renderer restores its last commit while an interrupted POST is never replayed", { timeout: 10_000 }, async (t) => {
  const host = new TabHost();
  const tab = host.active;
  const posts: string[] = [];
  let resumePost: (() => void) | undefined;
  const requestStarted = new Promise<void>((resolve) => { resumePost = resolve; });
  let savedVisits = 0;
  const server = createServer((req, res) => {
    if (req.method === "POST") {
      let body = "";
      req.setEncoding("utf8");
      req.on("data", (chunk: string) => { body += chunk; });
      req.on("end", () => {
        posts.push(body);
        resumePost?.();
      });
      return;
    }
    res.setHeader("content-type", "text/html");
    if (req.url === "/saved") {
      savedVisits += 1;
      if (savedVisits === 1) res.setHeader("set-cookie", "saved=1; Path=/");
      res.end(`<!doctype html><title>Saved</title><main style="height:2200px">Scroll target</main>
        <script>
          if (sessionStorage.getItem("visited") === "yes") {
            document.title = history.state?.revision === 7
              ? ${JSON.stringify(req.headers.cookie?.includes("saved=1") ? "Restored" : "Missing cookie")}
              : "Missing history state";
          } else {
            sessionStorage.setItem("visited", "yes");
            history.replaceState({ revision: 7 }, "", "#committed");
          }
        </script>`);
    } else res.end("<!doctype html><title>Start</title><p>Start</p>");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    await host.dispose();
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await tab.navigate(`${url}/start`, { viewport: { width: 740, height: 460 } });
  await tab.navigate(`${url}/saved`);
  await tab.scrollBy(0, 230, { settle: true });
  host.create();
  const other = host.active;
  await other.navigate(HOME_URL);
  const unaffected = other.frame;
  const interrupted = assert.rejects(tab.navigate(`${url}/submit`, {
    method: "POST", body: "value=once", contentType: "application/x-www-form-urlencoded",
  }), { name: "RendererDeadError" });
  await requestStarted;
  await tab.killRenderer();
  await interrupted;
  await waitUntil(() => tab.title === "Restored");
  assert.equal(tab.url, `${url}/saved#committed`);
  assert.equal(tab.frame?.scrollY, 230);
  assert.equal(tab.frame?.width, 740);
  assert.equal(tab.canGoBack(), true);
  assert.equal(host.active, other);
  assert.equal(other.frame, unaffected);
  assert.deepEqual(posts, ["value=once"]);
  assert.equal(savedVisits, 2);
  const saved = await tab.exportSessionHistory();
  assert.equal(saved.entries[saved.index]?.stateJson, '{"revision":7}');
  await tab.back();
  assert.equal(tab.title, "Start");
  await tab.forward();
  assert.equal(tab.title, "Restored");
});

void test("renderer recovery restores uploaded content and stops repeated crash loops", { timeout: 10_000 }, async (t) => {
  const host = new TabHost();
  t.after(async () => host.dispose());
  const tab = host.active;
  await tab.navigate(HOME_URL);
  await tab.loadHtml("<title>Uploaded</title><p>Recovered source</p>", "recovery.html");
  const firstFrame = tab.frame;
  await tab.killRenderer();
  await waitUntil(() => tab.frame !== firstFrame);
  assert.equal(tab.title, "Uploaded");
  assert.ok(tab.canGoBack());
  await tab.killRenderer();
  await waitUntil(() => tab.title === "Renderer stopped");
  assert.equal(tab.url, "engine://upload/recovery.html");
  assert.ok(tab.canGoBack());
  await tab.reload();
  assert.equal(tab.title, "Uploaded");
});

async function waitUntil(ready: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!ready() && Date.now() < deadline) await sleep(10);
  assert.ok(ready());
}

void test("serialized ops survive a long navigate racing a hit-test", async (t) => {
  const client = new WebContentClient();
  t.after(async () => client.terminate());
  const navigating = client.navigate(HOME_URL, VP, { push: true });
  const hit = client.hitTest(10, 10); // queued behind the navigate
  const [nav] = await Promise.all([navigating, hit]);
  assert.ok(nav.frame !== null);
});

void test("renderer loss restores ordinary drafts without replaying input or restoring credentials", { timeout: 12000 }, async t => {
  const host = new TabHost();
  t.after(() => host.dispose());
  const tab = host.active;
  await tab.loadHtml(`<!doctype html><title>Draft</title><style>input{display:block;width:200px;height:44px}</style>
    <input id="note"><input type="password"><input autocomplete="one-time-code">
    <script>document.addEventListener("input", () => document.title = "Edited")</script>`, "notes.html");
  for (const y of [24, 74, 124]) {
    const field = (await tab.clickAt(32, y)).editable;
    assert.ok(field);
    await tab.commitText(field.nodeId, "draft-" + y);
  }
  const last = tab.frame;
  await tab.killRenderer();
  await waitUntil(() => tab.frame !== last);
  assert.equal(tab.title, "Draft");
  assert.equal((await tab.clickAt(32, 24)).editable?.value, "draft-24");
  assert.equal((await tab.clickAt(32, 74)).editable?.value, "");
  assert.equal((await tab.clickAt(32, 124)).editable?.value, "");
});

void test("idle pumps omit unchanged frames and resume after document replacement", async (t) => {
  const client = new WebContentClient();
  t.after(() => client.terminate());
  const vp = { width: 320, height: 200, devicePixelRatio: 1 };
  const pump = () => client.pump(1, { settleMs: 0, skipUnchanged: true });
  await client.loadHtml("<title>A</title><p>first</p>", "first.html", vp);
  const first = await pump();
  assert.ok(first.frame?.png?.byteLength);
  const idle = await pump();
  assert.equal(idle.frame, null);
  assert.equal(idle.nav.title, first.nav.title);
  assert.equal(idle.frameRev, first.frameRev);
  await client.loadHtml("<title>B</title><p>second</p>", "second.html", vp);
  const next = await pump();
  assert.equal(next.frame?.title, "B");
  assert.ok(next.frame.png?.byteLength);
  assert.equal((await pump()).frame, null);
  assert.ok((await client.pump(1, { settleMs: 0 })).frame);
});

void test("a changing timer deadline crosses IPC without resending the same pixels", async t => {
  const client = new WebContentClient();
  t.after(() => client.terminate());
  await client.loadHtml('<p>still</p><script>setInterval(() => {}, 20)</script>', "clock.html",
    { width: 240, height: 160, devicePixelRatio: 1 });
  const pump = () => client.pump(1, { settleMs: 0, skipUnchanged: true });
  const first = await pump();
  assert.ok(first.frame?.png?.byteLength);
  assert.ok(first.taskAt !== null);
  await sleep(32);
  const next = await pump();
  assert.ok(next.taskAt !== null && next.taskAt > first.taskAt);
  assert.equal(next.frame, null);
  assert.equal(next.frameRev, first.frameRev);
});
