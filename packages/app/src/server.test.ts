import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, get } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { decodePng } from "@browser-engine/test-harness";

import { createAppShell, resolveAddressInput, startAppServer } from "./server.js";
import { HOME_URL, LIVE_URL } from "./home.js";
import type { HealthResponse, OpResponse, ShellSnapshot } from "./shell-protocol.js";

async function post<T>(base: string, path: string, body: unknown = {}): Promise<{ status: number; body: T }> {
  const res = await fetch(new URL(path, base), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as T };
}

void test("a desktop address change cancels the provisional document and its image preload", { timeout: 12_000 }, async (t) => {
  let assetRequested!: () => void;
  let bodyCancelled!: () => void;
  let assetCancelled!: () => void;
  const awaitingAsset = new Promise<void>(resolve => { assetRequested = resolve; });
  const cancelledBody = new Promise<void>(resolve => { bodyCancelled = resolve; });
  const cancelledAsset = new Promise<void>(resolve => { assetCancelled = resolve; });
  const requests: string[] = [];
  const origin = createServer((request, response) => {
    const path = request.url ?? "/";
    requests.push(path);
    if (path === "/delayed") {
      response.once("close", () => { if (!response.writableEnded) bodyCancelled(); });
      response.writeHead(200, {
        "content-type": "text/html", "cache-control": "no-store", link: "</old.svg>; rel=preload; as=image",
      }).flushHeaders();
      return;
    }
    if (path === "/old.svg") {
      response.once("close", () => { if (!response.writableEnded) assetCancelled(); });
      assetRequested();
      return;
    }
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    response.end(`<!doctype html><title>${path}</title><style>html{background:rgb(15,60,105)}</style>`);
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  t.after(() => { origin.closeAllConnections(); origin.close(); });
  const address = origin.address();
  assert.ok(address !== null && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const shell = createAppShell();
  t.after(() => shell.close());
  const { tabs } = await shell.resize({ width: 360, height: 240, devicePixelRatio: 1 });
  const tab = tabs.find(entry => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "navigate", { url: url + "/seed" });
  const first = shell.act(tab.id, "navigate", { url: url + "/delayed" });
  await awaitingAsset;
  const next = await shell.act(tab.id, "navigate", { url: url + "/next" });
  await Promise.all([first, cancelledBody, cancelledAsset]);
  assert.equal(next.tabs.find(entry => entry.active)?.url, url + "/next");
  assert.equal(next.tabs.find(entry => entry.active)?.loading, false);
  const surface = await shell.surface(tab.id);
  assert.deepEqual(Array.from(surface.pixels?.subarray(-4) ?? []), [15, 60, 105, 255]);
  const restored = await shell.act(tab.id, "back");
  assert.equal(restored.tabs.find(entry => entry.active)?.url, url + "/seed");
  assert.deepEqual(requests, ["/seed", "/delayed", "/old.svg", "/next"]);
});

for (const kind of ["classic script", "module top-level await", "cross-origin iframe"] as const) {
  void test(`address change cancels a committed document's ${kind} and Back reloads it`, { timeout: 15_000 }, async (t) => {
    let requested!: () => void;
    let cancelled!: () => void;
    const requestedResource = new Promise<void>(resolve => { requested = resolve; });
    const cancelledResource = new Promise<void>(resolve => { cancelled = resolve; });
    let reloading = false;
    let oldDocuments = 0;
    let restoredResources = 0;
    let obsoleteScriptCalls = 0;
    const hold = (response: import("node:http").ServerResponse, mime: string, restoredBody: string): void => {
      if (reloading) {
        restoredResources++;
        response.writeHead(200, { "content-type": mime, "cache-control": "no-store" }).end(restoredBody);
        return;
      }
      response.once("close", () => { if (!response.writableEnded) cancelled(); });
      requested();
    };
    const child = createServer((request, response) => {
      if (request.url === "/blocked") hold(response, "text/html", "<!doctype html><title>Restored child</title>");
      else response.writeHead(404).end();
    });
    child.listen(0, "127.0.0.1");
    await once(child, "listening");
    t.after(() => { child.closeAllConnections(); child.close(); });
    const childAddress = child.address();
    assert.ok(childAddress !== null && typeof childAddress !== "string");
    const iframeUrl = `http://127.0.0.1:${childAddress.port}/blocked`;
    const origin = createServer((request, response) => {
      const path = request.url ?? "/";
      if (path === "/slow.js") {
        hold(response, "text/javascript", "window.restored = true;");
        return;
      }
      if (path === "/module-input") {
        hold(response, "text/plain", "restored");
        return;
      }
      if (path === "/obsolete-ran") obsoleteScriptCalls++;
      response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
      if (path !== "/previous") {
        response.end(`<!doctype html><title>${path}</title><h1>${path}</h1>`);
        return;
      }
      oldDocuments++;
      const content = {
        "classic script": '<script src="/slow.js"></script>',
        "module top-level await": `<script type="module">
          const response = await fetch("/module-input");
          if ((await response.text()) !== "restored") await fetch("/obsolete-ran");
        </script>`,
        "cross-origin iframe": `<iframe src="${iframeUrl}"></iframe>`,
      }[kind];
      response.end(`<!doctype html><title>Previous</title>${content}`);
    });
    origin.listen(0, "127.0.0.1");
    await once(origin, "listening");
    t.after(() => { origin.closeAllConnections(); origin.close(); });
    const address = origin.address();
    assert.ok(address !== null && typeof address !== "string");
    const url = `http://127.0.0.1:${address.port}`;
    const shell = createAppShell();
    t.after(() => shell.close());
    const { tabs } = await shell.resize({ width: 360, height: 240, devicePixelRatio: 1 });
    const tab = tabs.find(entry => entry.active);
    assert.ok(tab);
    await shell.act(tab.id, "navigate", { url: url + "/seed" });
    const previous = shell.act(tab.id, "navigate", { url: url + "/previous" });
    await requestedResource;
    const result = await shell.act(tab.id, "navigate", { url: url + "/next" });
    await Promise.all([previous, cancelledResource]);
    assert.equal(result.tabs.find(entry => entry.active)?.url, url + "/next");
    assert.equal(oldDocuments, 1);
    reloading = true;
    const back = await shell.act(tab.id, "back");
    assert.equal(back.tabs.find(entry => entry.active)?.url, url + "/previous");
    assert.equal(oldDocuments, 2);
    assert.equal(restoredResources, 1);
    assert.equal(obsoleteScriptCalls, 0);
  });
}

void test("an attachment leaves the committed document and its pending script loading", { timeout: 12_000 }, async (t) => {
  let started!: (response: import("node:http").ServerResponse) => void;
  let executed!: () => void;
  const script = new Promise<import("node:http").ServerResponse>(resolve => { started = resolve; });
  const ranScript = new Promise<void>(resolve => { executed = resolve; });
  const origin = createServer((request, response) => {
    if (request.url === "/script.js") {
      started(response);
      return;
    }
    if (request.url === "/file") {
      response.writeHead(200, {
        "content-type": "text/plain", "content-disposition": 'attachment; filename="fixture.txt"',
      }).end("downloaded fixture");
      return;
    }
    if (request.url === "/ran") {
      executed();
      response.writeHead(204).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    response.end(request.url === "/active"
      ? '<!doctype html><title>Active</title><script src="/script.js"></script>' : '<!doctype html><title>Seed</title>');
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  t.after(() => { origin.closeAllConnections(); origin.close(); });
  const address = origin.address();
  assert.ok(address !== null && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const downloadsDir = await mkdtemp(join(tmpdir(), "shia-disposition-"));
  const shell = createAppShell({ downloadsDir });
  t.after(async () => {
    await shell.close();
    await rm(downloadsDir, { recursive: true, force: true });
  });
  const { tabs } = await shell.resize({ width: 360, height: 240, devicePixelRatio: 1 });
  const tab = tabs.find(entry => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "navigate", { url: url + "/seed" });
  const active = shell.act(tab.id, "navigate", { url: url + "/active" });
  const pending = await script;
  await shell.act(tab.id, "navigate", { url: url + "/file" });
  assert.equal(pending.destroyed, false);
  assert.equal(await readFile(join(downloadsDir, "fixture.txt"), "utf8"), "downloaded fixture");
  pending.writeHead(200, { "content-type": "text/javascript" }).end('fetch("/ran");');
  const [result] = await Promise.all([active, ranScript]);
  assert.equal(result.tabs.find(entry => entry.active)?.url, url + "/active");
  const back = await shell.act(tab.id, "back");
  assert.equal(back.tabs.find(entry => entry.active)?.url, url + "/seed");
});

void test("desktop shell presents the renderer's HiDPI pixels and maps clicks in CSS coordinates", async (t) => {
  const shell = createAppShell();
  t.after(() => shell.close());
  const resized = await shell.resize({ width: 320, height: 240, devicePixelRatio: 2 });
  const tab = resized.tabs.find((t) => t.active);
  assert.ok(tab);
  const loaded = await shell.act(tab.id, "html", {
    html: `<!doctype html><style>body{margin:0;background:#123456}body.changed{background:#654321}
        button{width:100px;height:50px}</style>
      <button id="button">Change</button>
      <script>document.getElementById("button").addEventListener("click",
        () => document.body.setAttribute("class", "changed"))</script>`,
  });
  const initial = await shell.surface(tab.id);
  assert.equal(initial.frameRev, loaded.frame?.frameRev);
  assert.equal(initial.width, 640);
  assert.equal(initial.height, 480);
  assert.equal(initial.pixels?.byteLength, 640 * 480 * 4);
  assert.deepEqual(Array.from(initial.pixels?.subarray(-4) ?? []), [18, 52, 86, 255]);
  const clicked = await shell.act(tab.id, "click", { x: 40, y: 25 });
  assert.ok("hit" in clicked);
  assert.equal(clicked.hit.tag, "button");
  const updated = await shell.act(tab.id, "pump");
  const changed = await shell.surface(tab.id);
  assert.equal(changed.frameRev, updated.frame?.frameRev);
  assert.deepEqual(Array.from(changed.pixels?.subarray(-4) ?? []), [101, 67, 33, 255]);
});

void test("desktop frames paint live field values, hints, masks and multiline text", async (t) => {
  const shell = createAppShell();
  t.after(() => shell.close());
  const { tabs } = await shell.resize({ width: 400, height: 300, devicePixelRatio: 2 });
  const tab = tabs.find((entry) => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "html", {
    html: `<!doctype html><style>
      body{margin:0;background:white;color:black}
      input,textarea{position:absolute;left:16px;width:112px;margin:0;box-sizing:border-box;
        border:1px solid #777;padding:4px;background:white;font:18px/24px sans-serif;color:black}
      input{height:34px} textarea{height:72px;top:176px}
      #entry{top:12px} #first{top:56px} #second{top:100px}
      button{position:absolute;left:180px;top:12px;width:80px;height:36px}
      </style><form><input id="entry" placeholder="Hint">
      <input id="first" type="password" value="jjjj"><input id="second" type="password" value="WWWW">
      <textarea>First
Second</textarea><button type="reset">Reset</button></form>`,
  });
  const pixels = async (x: number, y: number, width: number, height: number): Promise<Uint8Array> => {
    const surface = await shell.surface(tab.id);
    assert.ok(surface.pixels);
    assert.equal(surface.width, 800);
    const crop = new Uint8Array(width * height * 16);
    for (let row = 0; row < height * 2; row += 1) {
      const from = ((y * 2 + row) * surface.width + x * 2) * 4;
      crop.set(surface.pixels.subarray(from, from + width * 8), row * width * 8);
    }
    return crop;
  };
  const hasInk = (crop: Uint8Array): boolean => crop.some((value, index) => index % 4 === 0 && value < 210);
  const hint = await pixels(22, 18, 100, 22);
  assert.ok(hasInk(hint));
  const first = await pixels(22, 62, 100, 22);
  assert.ok(hasInk(first));
  assert.deepEqual(first, await pixels(22, 106, 100, 22));
  assert.ok(hasInk(await pixels(22, 184, 100, 18)));
  assert.ok(hasInk(await pixels(22, 208, 100, 18)));

  const clicked = await shell.act(tab.id, "click", { x: 30, y: 28 });
  assert.ok("hit" in clicked && clicked.hit.editable);
  assert.equal(clicked.hit.editable.value, "");
  const text = "Long enough to clip 中文";
  await shell.act(tab.id, "text", { nodeId: clicked.hit.editable.nodeId, text });
  const updated = await pixels(22, 18, 100, 22);
  assert.ok(hasInk(updated));
  assert.notDeepEqual(updated, hint);
  assert.ok((await pixels(130, 18, 30, 22)).every((value) => value === 255));
  const current = await shell.act(tab.id, "click", { x: 30, y: 28 });
  assert.ok("hit" in current && current.hit.editable);
  assert.equal(current.hit.editable.value, text);

  await shell.act(tab.id, "click", { x: 212, y: 30 });
  await shell.act(tab.id, "pump");
  assert.deepEqual(await pixels(22, 18, 100, 22), hint);
  const password = await shell.act(tab.id, "click", { x: 30, y: 72 });
  assert.ok("hit" in password && password.hit.editable?.password);
});

void test("resolveAddressInput maps address-bar text to URLs", () => {
  assert.equal(resolveAddressInput(""), HOME_URL);
  assert.equal(resolveAddressInput("  engine://form "), "engine://form");
  assert.equal(resolveAddressInput("example.com"), "https://example.com");
  assert.equal(resolveAddressInput("example.com/a?b=1"), "https://example.com/a?b=1");
  assert.equal(resolveAddressInput("localhost:3000/x"), "http://localhost:3000/x");
  assert.equal(resolveAddressInput("127.0.0.1"), "http://127.0.0.1");
  assert.equal(resolveAddressInput("https://a.test/"), "https://a.test/");
  assert.match(resolveAddressInput("中文 搜索"), /^https:\/\/html\.duckduckgo\.com\/html\/\?q=/);
});

void test("desktop key presses reach the focused shadow input and return its current value", async (t) => {
  const shell = createAppShell();
  t.after(() => shell.close());
  const { tabs } = await shell.resize({ width: 320, height: 240, devicePixelRatio: 1 });
  const tab = tabs.find((entry) => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "html", {
    html: `<!doctype html><title>ready</title><style>body{margin:0}</style><div id="host"></div>
      <script>
      const root = document.getElementById("host").attachShadow({mode:"open"});
      root.innerHTML = '<input style="width:130px;height:30px;transform:translate(60px,16px) scale(1.1);transform-origin:0 0">';
      const entry = root.querySelector("input");
      const events = [];
      for (const type of ["keydown", "keypress", "keyup"]) {
        entry.addEventListener(type, event => {
          events.push([type, event.key, event.code, event.location, event.which, event.isTrusted].join(":"));
          if (type === "keydown" && entry.value === "cancel") event.preventDefault();
          if (type === "keyup") {
            document.title = events.splice(0).join(",") + "=" + entry.value;
            entry.value = "";
          }
        });
      }
      </script>`,
  });
  const click = await shell.act(tab.id, "click", { x: 80, y: 28 });
  assert.ok("hit" in click && click.hit.editable);
  const nodeId = click.hit.editable.nodeId;
  assert.ok("editor" in click && click.editor?.area);
  assert.equal(click.editor.nodeId, nodeId);
  assert.ok(click.editor.area.x >= 60 && click.editor.area.y >= 16);
  assert.ok(click.editor.area.width < 2);
  await shell.act(tab.id, "text", { nodeId, text: "第一条" });
  const added = await shell.act(tab.id, "key", { key: "Enter", code: "NumpadEnter" });
  assert.equal(added.frame?.title, [
    "keydown:Enter:NumpadEnter:3:13:true",
    "keypress:Enter:NumpadEnter:3:13:true",
    "keyup:Enter:NumpadEnter:3:13:true=第一条",
  ].join(","));
  assert.ok("editor" in added);
  assert.equal(added.editor?.nodeId, nodeId);
  assert.equal(added.editor.value, "");
  assert.equal(added.editor.multiline, false);
  assert.ok(added.editor.area && added.editor.area.width > 0);
  assert.deepEqual(added.editor.area, click.editor.area);

  await shell.act(tab.id, "text", { nodeId, text: "cancel" });
  const cancelled = await shell.act(tab.id, "key", { key: "Enter", code: "Enter" });
  assert.equal(cancelled.frame?.title, "keydown:Enter:Enter:0:13:true,keyup:Enter:Enter:0:13:true=cancel");
});

void test("desktop Enter honors a canceled beforeinput and replaces the textarea selection", async (t) => {
  const shell = createAppShell();
  t.after(() => shell.close());
  const { tabs } = await shell.resize({ width: 320, height: 240, devicePixelRatio: 1 });
  const tab = tabs.find((entry) => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "html", {
    html: `<!doctype html><title>ready</title><style>body{margin:0}textarea{width:150px;height:70px}</style>
      <textarea id="entry">A😀BC</textarea>
      <script>
      const entry = document.getElementById("entry");
      entry.onfocus = () => entry.setSelectionRange(3, 4);
      let blocked = true;
      entry.onbeforeinput = event => {
        document.title = event.inputType + ":" + event.data;
        if (blocked) event.preventDefault();
        blocked = false;
      };
      entry.oninput = () => { document.title += ":" + entry.selectionStart; };
      </script>`,
  });
  const click = await shell.act(tab.id, "click", { x: 20, y: 12 });
  assert.ok("hit" in click && click.hit.editable);
  const first = await shell.act(tab.id, "key", { key: "Enter", code: "Enter" });
  assert.ok("editor" in first);
  assert.equal(first.editor?.value, "A😀BC");
  assert.equal(first.frame?.title, "insertLineBreak:null");
  const second = await shell.act(tab.id, "key", { key: "Enter", code: "Enter" });
  assert.ok("editor" in second);
  assert.equal(second.editor?.value, "A😀\nC");
  assert.equal(second.frame?.title, "insertLineBreak:null:4");
});

void test("desktop keyup follows due keydown tasks and the current keyboard focus", async (t) => {
  const shell = createAppShell();
  t.after(() => shell.close());
  const { tabs } = await shell.resize({ width: 320, height: 240, devicePixelRatio: 1 });
  const tab = tabs.find((entry) => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "html", {
    html: `<!doctype html><title>ready</title><style>
      body{margin:0} input{display:block;width:130px;height:30px}
      </style>
      <input id="first" value="一"><input id="second" value="二">
      <script>
      const first = document.getElementById("first"), second = document.getElementById("second");
      let prepared = "", late = false;
      first.addEventListener("keydown", event => {
        if (event.key !== "Enter") return;
        document.title = "down:" + event.code + ":" + event.repeat + ":" + event.shiftKey;
        setTimeout(() => { prepared = first.value; }, 0);
        setTimeout(() => { late = true; }, 60000);
      });
      first.addEventListener("keyup", event => {
        if (event.key === "Enter") document.title = prepared + ":" + late + ":" + event.repeat;
        if (event.key === "Tab") document.title = "first:" + event.shiftKey + ":" + event.which;
      });
      second.addEventListener("keyup", event => {
        if (event.key === "Tab") document.title = "second:" + event.shiftKey + ":" + event.which;
      });
      </script>`,
  });
  const click = await shell.act(tab.id, "click", { x: 20, y: 12 });
  assert.ok("hit" in click && click.hit.editable);
  const down = await shell.act(tab.id, "key", { key: "Enter", code: "NumpadEnter", phase: "down", repeat: true, shiftKey: true });
  assert.equal(down.frame?.title, "down:NumpadEnter:true:true");
  const up = await shell.act(tab.id, "key", { key: "Enter", code: "NumpadEnter", phase: "up", repeat: true });
  assert.equal(up.frame?.title, "一:false:false");
  const forward = await shell.act(tab.id, "key", { key: "Tab", code: "Tab", phase: "down" });
  assert.ok("editor" in forward);
  assert.equal(forward.editor?.value, "二");
  const release = await shell.act(tab.id, "key", { key: "Tab", code: "Tab", phase: "up" });
  assert.equal(release.frame?.title, "second:false:9");
  const backward = await shell.act(tab.id, "key", { key: "Tab", code: "Tab", shiftKey: true });
  assert.equal(backward.frame?.title, "first:true:9");
});

void test("desktop Enter activates the form's first submitter without moving focus", async (t) => {
  const shell = createAppShell();
  t.after(() => shell.close());
  const { tabs } = await shell.resize({ width: 320, height: 240, devicePixelRatio: 1 });
  const tab = tabs.find((entry) => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "html", {
    html: `<!doctype html><title>ready</title><style>body{margin:0}input{width:120px;height:30px}</style>
      <button id="first" form="search" type="unrecognized" disabled>Go</button>
      <form id="search"><input id="input" value="query"><button>Other</button></form>
      <script>
      const first = document.getElementById("first");
      const entry = document.getElementById("input");
      entry.onkeyup = () => { first.disabled = false; };
      first.onclick = event => {
        document.title = "click:" + event.detail + ":" + (document.activeElement === entry);
      };
      document.getElementById("search").onsubmit = event => {
        event.preventDefault();
        document.title += ":submit";
      };
      </script>`,
  });
  const click = await shell.act(tab.id, "click", { x: 20, y: 36 });
  assert.ok("hit" in click && click.hit.editable);
  const disabled = await shell.act(tab.id, "key", { key: "Enter", code: "Enter" });
  assert.doesNotMatch(disabled.frame?.title ?? "", /click|submit/);
  const submitted = await shell.act(tab.id, "key", { key: "Enter", code: "Enter" });
  assert.equal(submitted.frame?.title, "click:0:true:submit");
  assert.ok("editor" in submitted);
  assert.equal(submitted.editor?.value, "query");
});

void test("desktop keyboard works after navigating to a built-in document", async (t) => {
  const shell = createAppShell();
  t.after(() => shell.close());
  const { tabs } = await shell.resize({ width: 720, height: 640, devicePixelRatio: 1 });
  const tab = tabs.find((entry) => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "navigate", { url: "engine://form" });
  const first = await shell.act(tab.id, "key", { key: "Tab", code: "Tab" });
  assert.ok("editor" in first);
  assert.equal(first.editor?.value, "browser-engine-shia");
  const second = await shell.act(tab.id, "key", { key: "Tab", code: "Tab" });
  assert.ok("editor" in second);
  assert.equal(second.editor?.multiline, true);
  const line = await shell.act(tab.id, "key", { key: "Enter", code: "Enter" });
  assert.ok("editor" in line);
  assert.equal(line.editor?.value, second.editor?.value + "\n");
});

void test("desktop composition replaces the selected range, commits once and removes canceled preedit", async (t) => {
  const shell = createAppShell();
  t.after(() => shell.close());
  const { tabs } = await shell.resize({ width: 400, height: 260, devicePixelRatio: 2 });
  const tab = tabs.find((entry) => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "html", {
    html: `<!doctype html><title>ready</title><style>body{margin:0} input{width:140px;height:32px}</style>
      <input id="entry" value="甲😀X乙">
      <script>
      const field = document.getElementById("entry");
      field.onfocus = () => field.setSelectionRange(3, 4);
      const events = [];
      for (const type of ["compositionstart", "compositionupdate", "beforeinput", "input", "compositionend"]) {
        field.addEventListener(type, event => {
          events.push([type, event.data ?? "null", event.isTrusted, event.isComposing ?? "", event.inputType ?? "",
            field.selectionStart, field.selectionEnd].join(":"));
          document.title = events.join("|");
        });
      }
      </script>`,
  });
  const hit = await shell.act(tab.id, "click", { x: 28, y: 15 });
  assert.ok("hit" in hit && hit.hit.editable);
  const nodeId = hit.hit.editable.nodeId;
  const compose = (phase: string, text: string, start = -1, length = -1) =>
    shell.act(tab.id, "composition", { phase, nodeId, text, start, length });

  const first = await compose("start", "中😀", 1, 1);
  assert.ok("editor" in first && first.editor);
  assert.equal(first.editor.value, "甲😀中😀乙");
  assert.ok(first.editor.area && first.editor.area.height > 0);
  assert.match(first.frame?.title ?? "", /compositionstart:X:true:::3:4/);
  assert.match(first.frame?.title ?? "", /input:中😀:true:true:insertCompositionText:4:6$/);

  const committed = await compose("commit", "你");
  assert.ok("editor" in committed && committed.editor);
  assert.equal(committed.editor.value, "甲😀你乙");
  assert.match(committed.frame?.title ?? "", /compositionend:你:true:::4:4$/);
  const stale = await compose("commit", "不能重复");
  assert.ok("editor" in stale);
  assert.equal(stale.editor?.value, "甲😀你乙");
  assert.equal(stale.frame?.frameRev, committed.frame?.frameRev);

  await compose("start", "hao");
  const canceled = await compose("cancel", "");
  assert.ok("editor" in canceled && canceled.editor);
  assert.equal(canceled.editor.value, "甲😀你乙");
  assert.match(canceled.frame?.title ?? "", /input:null:true:true:insertCompositionText:4:4\|compositionend::true:::4:4$/);
});

void test("desktop fragment navigation presents the hashchange result under the committed address", async (t) => {
  const shell = createAppShell();
  t.after(() => shell.close());
  const { tabs } = await shell.resize({ width: 320, height: 240, devicePixelRatio: 1 });
  const tab = tabs.find((entry) => entry.active);
  assert.ok(tab);
  await shell.act(tab.id, "html", {
    html: `<!doctype html><title>All</title><style>
      body{margin:0;background:white}
      a{display:block;width:90px;height:30px}
      #inactive{width:100px;height:80px;background:#aabbcc}
      </style>
      <a href="#completed">Completed</a><div id="inactive"></div>
      <script>window.addEventListener("hashchange", () => {
        document.title = location.hash;
        document.getElementById("inactive").style.display = "none";
      })</script>`,
  });
  const initial = await shell.surface(tab.id);
  const offset = (50 * initial.width + 15) * 4;
  assert.deepEqual(Array.from(initial.pixels?.subarray(offset, offset + 4) ?? []), [170, 187, 204, 255]);
  const clicked = await shell.act(tab.id, "click", { x: 20, y: 12 });
  const active = clicked.tabs.find((entry) => entry.active);
  assert.match(active?.url ?? "", /#completed$/);
  assert.equal(clicked.frame?.url, active?.url);
  assert.equal(clicked.frame?.title, "#completed");
  const updated = await shell.surface(tab.id);
  assert.equal(updated.frameRev, clicked.frame?.frameRev);
  assert.deepEqual(Array.from(updated.pixels?.subarray(offset, offset + 4) ?? []), [255, 255, 255, 255]);
});

void test("shell server: health, client page, navigate, live scripts, viewport", async () => {
  const server = await startAppServer({ host: "127.0.0.1", port: 0 });
  try {
    const health = await fetch(new URL("/api/health", server.url));
    assert.equal(health.status, 200);
    const healthBody = (await health.json()) as HealthResponse;
    assert.equal(healthBody.ok, true);
    assert.equal(healthBody.engine, "fine");

    const page = await fetch(server.url);
    assert.equal(page.status, 200);
    assert.match(page.headers.get("content-type") ?? "", /text\/html/);
    assert.match(await page.text(), /browser-engine-shia/);
    const script = await fetch(new URL("/app.js", server.url));
    assert.equal(script.status, 200);
    assert.match(script.headers.get("content-type") ?? "", /javascript/);

    const resize = await post<OpResponse>(server.url, "/api/viewport", { width: 1000, height: 700 });
    assert.equal(resize.status, 200);
    assert.equal(resize.body.ok, true);

    const nav = await post<OpResponse>(server.url, "/api/tabs/active/navigate", { url: HOME_URL });
    assert.equal(nav.status, 200);
    assert.equal(nav.body.ok, true);
    const frame = nav.body.frame;
    assert.ok(frame !== null);
    assert.equal(frame.url, HOME_URL);
    assert.ok(frame.width >= 1000);
    assert.ok(frame.bytes > 100);
    assert.ok(frame.scriptsRun >= 1);

    const png = await fetch(new URL(`/api/tabs/${frame.tabId}/frame.png`, server.url));
    assert.equal(png.status, 200);
    assert.match(png.headers.get("content-type") ?? "", /image\/png/);
    const bytes = new Uint8Array(await png.arrayBuffer());
    assert.equal(bytes[0], 0x89);
    assert.equal(bytes[1], 0x50);

    const live = await post<OpResponse>(server.url, "/api/tabs/active/navigate", { url: LIVE_URL });
    assert.equal(live.status, 200);
    assert.ok(live.body.frame !== null);
    assert.ok(live.body.frame.scriptsRun >= 1);
    assert.ok(live.body.frame.mutations >= 1);
    assert.equal(live.body.frame.scriptError, null);

    const wider = await post<OpResponse>(server.url, "/api/viewport", { width: 1280, height: 800 });
    assert.equal(wider.status, 200);
    assert.ok(wider.body.frame !== null);
    assert.ok(wider.body.frame.width >= 1280);

    const missing = await fetch(new URL("/api/tabs/active/navigate", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    assert.equal(missing.status, 400);
    const unknown = await fetch(new URL("/api/nope", server.url));
    assert.equal(unknown.status, 404);
  } finally {
    await server.close();
  }
});

void test("shell server: tab lifecycle over the API", async () => {
  const server = await startAppServer({ host: "127.0.0.1", port: 0 });
  try {
    const created = await post<OpResponse>(server.url, "/api/tabs", { url: "engine://form" });
    assert.equal(created.status, 200);
    assert.equal(created.body.tabs.length, 2);
    const active = created.body.tabs.find((t) => t.active);
    assert.ok(active !== undefined);
    assert.equal(active.url, "engine://form");

    const state = await fetch(new URL("/api/state", server.url));
    const snapshot = (await state.json()) as ShellSnapshot & { ok: boolean };
    assert.equal(snapshot.ok, true);
    assert.equal(snapshot.tabs.length, 2);

    const first = created.body.tabs.find((t) => !t.active);
    assert.ok(first !== undefined);
    const activated = await post<OpResponse>(server.url, `/api/tabs/${first.id}/activate`);
    assert.equal(activated.body.tabs.find((t) => t.active)?.id, first.id);

    const closed = await fetch(new URL(`/api/tabs/${active.id}`, server.url), { method: "DELETE" });
    assert.equal(closed.status, 200);
    const closedBody = (await closed.json()) as OpResponse;
    assert.equal(closedBody.tabs.length, 1);
    assert.equal(closedBody.tabs[0]?.id, first.id);
  } finally {
    await server.close();
  }
});

void test("pointer motion through the shell reaches the page and paints hover at the hit target", async () => {
  const server = await startAppServer({ host: "127.0.0.1", port: 0 });
  try {
    const base = "/api/tabs/active/";
    await post<OpResponse>(server.url, base + "html", { html: `<!doctype html><title>idle</title>
      <style>body{margin:0}a{display:block;width:120px;height:72px;background:#123456}a:hover{background:#654321}</style>
      <a id="link" href="#stay">Open</a><div id="stay">Destination</div><script>
      const link = document.getElementById('link');
      link.addEventListener('pointermove', event => {
        if (document.querySelector('#link:hover') === link) document.title = 'move:' + event.clientX + ',' + event.clientY;
      });
      link.addEventListener('pointerleave', () => { document.title = 'left'; });
      link.addEventListener('click', event => { event.preventDefault(); document.title = 'click:' + event.clientX + ',' + event.clientY; });
      </script>` });
    const hover = await post<import("./shell-protocol.js").HoverResponse>(server.url, base + "hover", { x: 20, y: 24 });
    assert.equal(hover.body.hit.href, "#stay");
    const state = async (): Promise<ShellSnapshot> => {
      const response = await fetch(new URL("/api/state", server.url));
      return await response.json() as ShellSnapshot;
    };
    assert.equal((await state()).frames[0]?.title, "move:20,24");
    const pixel = async (): Promise<number[]> => {
      const response = await fetch(new URL(base + "frame.png", server.url));
      assert.equal(response.status, 200);
      const { data, width } = decodePng(new Uint8Array(await response.arrayBuffer()));
      const offset = (40 * width + 80) * 4;
      return Array.from(data.subarray(offset, offset + 4));
    };
    assert.deepEqual(await pixel(), [101, 67, 33, 255]);
    const click = await post<import("./shell-protocol.js").ClickResponse>(server.url, base + "click", { x: 28, y: 25 });
    assert.equal(click.body.navigated, false);
    assert.equal((await state()).frames[0]?.title, "click:28,25");
    await post(server.url, base + "hover", { leave: true });
    assert.equal((await state()).frames[0]?.title, "left");
    assert.deepEqual(await pixel(), [18, 52, 86, 255]);
  } finally {
    await server.close();
  }
});

void test("shell selects an enabled option and sends ordered input and change events", async () => {
  const server = await startAppServer({ host: "127.0.0.1", port: 0 });
  try {
    const html = `<!doctype html><html><head><title>choose</title><style>body{margin:0}.wrap{margin:40px 0 0 100px;display:inline-block}select{width:160px;height:32px}</style></head><body>
      <div class="wrap"><select id="menu"><option value="a">First</option><optgroup label="Disabled" disabled><option value="b">Second</option></optgroup><option value="c" label="Last option">Third</option></select></div>
      <script>
      const menu = document.querySelector('#menu');
      const events = [];
      document.body.addEventListener('input', () => events.push('input:' + menu.value));
      document.body.addEventListener('change', () => { events.push('change:' + menu.value); document.title = events.join(','); });
      </script></body></html>`;
    const opened = await post<OpResponse>(server.url, "/api/tabs/active/html", { html });
    assert.equal(opened.body.frame?.title, "choose");
    const hit = await post<import("./shell-protocol.js").ClickResponse>(server.url, "/api/tabs/active/click", { x: 140, y: 55 });
    const select = hit.body.hit.editable;
    assert.ok(select !== null && select.choices !== null);
    assert.deepEqual(select.choices.map(({ label, disabled, selected }) => [label, disabled, selected]), [
      ["First", false, true], ["Second", true, false], ["Last option", false, false],
    ]);
    const disabled = await post<OpResponse>(server.url, "/api/tabs/active/select", { nodeId: select.nodeId, optionId: select.choices[1]!.id });
    assert.equal(disabled.body.frame?.title, "choose");
    const selected = await post<OpResponse>(server.url, "/api/tabs/active/select", { nodeId: select.nodeId, optionId: select.choices[2]!.id });
    assert.equal(selected.body.frame?.title, "input:c,change:c");
    const current = await post<import("./shell-protocol.js").HoverResponse>(server.url, "/api/tabs/active/hover", { x: 140, y: 55 });
    assert.equal(current.body.hit.editable?.choices?.[2]?.selected, true);
  } finally {
    await server.close();
  }
});

void test("profile bookmarks and recent tabs retain navigation without leaking to other profiles", async t => {
  const profileDir = await mkdtemp(join(tmpdir(), "shia-saved-"));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const shell = createAppShell({ profileDir });
  t.after(() => shell.close());
  const view = { width: 580, height: 320, devicePixelRatio: 1 };
  const { tabs } = await shell.resize(view);
  const id = tabs[0]!.id;
  await shell.act(id, "navigate", { url: LIVE_URL });
  const saved = await shell.act(id, "bookmark", { url: LIVE_URL, saved: true });
  assert.equal(saved.tabs[0]?.bookmarked, true);
  await assert.rejects(shell.act(id, "bookmark", { url: HOME_URL, saved: true }), /changed/);
  await shell.closeTab(id);
  const home = await shell.resize(view);
  assert.equal(home.frame?.url, HOME_URL);
  const restored = await shell.act(home.tabs[0]!.id, "reopen");
  assert.equal(restored.frame?.url, LIVE_URL);
  assert.equal(restored.tabs.find(tab => tab.active)?.canGoBack, true);
  await shell.close();
  const server = await startAppServer({ profileDir, port: 0 });
  t.after(() => server.close());
  const path = new URL("/api/bookmarks", server.url);
  const list = await (await fetch(path)).json() as { bookmarks: { url: string }[] };
  assert.deepEqual(list.bookmarks.map(item => item.url), [LIVE_URL]);
  assert.equal((await fetch(path, { headers: { origin: "https://example.org" } })).status, 403);
  const removed = await post<OpResponse>(server.url, "/api/tabs/active/bookmark", { url: LIVE_URL, saved: false });
  assert.equal(removed.status, 200);
  assert.deepEqual(JSON.parse(await readFile(join(profileDir, "bookmarks.json"), "utf8")), []);
  const temporary = createAppShell();
  t.after(() => temporary.close());
  await temporary.resize(view);
  assert.deepEqual(temporary.bookmarks(), []);
});

void test("desktop shell rejects a foreign host even without an origin", async (t) => {
  const server = await startAppServer({ host: "127.0.0.1", port: 0 });
  t.after(() => server.close());
  const status = await new Promise<number | undefined>((resolve, reject) => {
    get(new URL("/api/bookmarks", server.url), { headers: { host: "foreign.invalid" } }, response => {
      response.resume();
      resolve(response.statusCode);
    }).once("error", reject);
  });
  assert.equal(status, 403);
  const home = await fetch(server.url);
  assert.equal(home.status, 200);
  assert.match(home.headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});

void test("startup keeps background history dormant through save and imports it once on selection", { timeout: 15000 }, async t => {
  const profileDir = await mkdtemp(join(tmpdir(), "shia-start-"));
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url!);
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    res.end("<title>" + req.url + "</title><h1>" + req.url + "</h1>");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    server.close();
    server.closeAllConnections();
    await rm(profileDir, { recursive: true, force: true });
  });
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const origin = "http://127.0.0.1:" + address.port;
  const entry = (title: string, docKey = 1) => ({ url: origin + title, title, docKey, stateJson: null, scrollY: 0 });
  const background = { index: 1, entries: [entry("/back"), entry("/background", 2), entry("/next", 3)] };
  const file = join(profileDir, "session.json");
  await writeFile(file, JSON.stringify({ activeIndex: 1, tabs: [
    { history: background }, { history: { index: 0, entries: [entry("/front")] } },
  ] }));
  const view = { width: 640, height: 480, devicePixelRatio: 1 };
  const first = createAppShell({ profileDir, waitForViewport: true });
  try {
    const restored = await first.resize(view);
    assert.equal(restored.frame?.url, origin + "/front");
    assert.equal(restored.frame?.width, view.width);
    assert.equal(restored.tabs[0]?.canGoBack, true);
    assert.equal(restored.tabs[0]?.canGoForward, true);
    assert.equal(restored.tabs[1]?.active, true);
    assert.ok((await first.surface(restored.tabs[1]!.id)).pixels);
  } finally {
    await first.close();
  }
  assert.deepEqual(hits, ["/front"]);
  assert.deepEqual(JSON.parse(await readFile(file, "utf8")).tabs[0].history, background);
  const second = createAppShell({ profileDir, waitForViewport: true });
  try {
    const resizing = second.resize(view);
    const submitted = second.act(1, "navigate", { url: origin + "/typed" });
    await resizing;
    const result = await submitted;
    assert.equal(result.frame?.url, origin + "/typed");
    assert.equal(result.tabs[1]?.canGoBack, true);
    assert.deepEqual(hits, ["/front", "/typed"]);
    const id = result.tabs[0]!.id;
    const [selected] = await Promise.all([second.act(id, "activate"), second.act(id, "activate")]);
    assert.equal(selected.frame?.url, origin + "/background");
    assert.deepEqual(hits, ["/front", "/typed", "/background"]);
    assert.equal((await second.act(id, "forward")).frame?.url, origin + "/next");
  } finally {
    await second.close();
  }
});

void test("startup hands the compiled home to live search and preserves history on direct navigation", { timeout: 15000 }, async () => {
  const shell = createAppShell({ waitForViewport: true });
  const view = { width: 960, height: 682, devicePixelRatio: 1 };
  try {
    const home = await shell.resize(view);
    const id = home.tabs[0]!.id;
    const surface = await shell.surface(id);
    assert.ok(surface.pixels);
    assert.equal(surface.pixels.length, 960 * 682 * 4);
    const clicked = await shell.act(id, "click", { x: 300, y: 186 });
    assert.ok("editor" in clicked && clicked.editor);
    const fresh = await shell.createTab();
    const other = fresh.tabs.find(tab => tab.active)!.id;
    const loaded = await shell.act(other, "navigate", { url: LIVE_URL });
    assert.equal(loaded.frame?.url, LIVE_URL);
    assert.equal(loaded.tabs.find(tab => tab.active)?.canGoBack, true);
    assert.equal((await shell.act(other, "back")).frame?.url, HOME_URL);
    const resized = await shell.resize({ ...view, width: 779 });
    assert.equal(resized.frame?.width, 779);
  } finally {
    await shell.close();
  }
});

void test("startup compiles hover without starting a renderer and transfers search to the live page", { timeout: 15000 }, async t => {
  const { RemoteTab } = await import("./tab-host.js");
  const imports = t.mock.method(RemoteTab.prototype, "importSessionHistory");
  const moves = t.mock.method(RemoteTab.prototype, "movePointer");
  const shell = createAppShell({ waitForViewport: true });
  const frames: string[] = [];
  const disconnect = shell.connect(event => {
    if (event.type === "frame" && event.frame.homeReference) frames.push(event.frame.homeReference);
  });
  try {
    for (const scale of [1, 2]) {
      const page = await shell.resize({ width: 960, height: 682, devicePixelRatio: scale });
      const id = page.tabs[0]!.id;
      assert.ok(page.frame?.compiledHome);
      const base = (await shell.surface(id)).pixels;
      const count = frames.length;
      await shell.act(id, "hover", { x: 20, y: 30 });
      assert.equal(frames.length, count);
      for (const [x, y, name] of [[390, 330, "form"], [710, 330, "fonts"], [390, 420, "live"], [710, 420, "demo"]] as const) {
        const result = await shell.act(id, "hover", { x, y });
        assert.ok("hit" in result && result.hit?.href === "engine://" + name && result.hit.cursor === "pointer");
        const hash = frames.at(-1);
        assert.equal((await shell.surface(id)).generation, "home-" + hash);
        assert.notEqual(hash, page.frame.homeReference);
        await shell.act(id, "hover", { x: x + 1, y });
      }
      await shell.act(id, "hover", { leave: true });
      assert.equal(frames.length, count + 5);
      assert.deepEqual((await shell.surface(id)).pixels, base);
      const over = await shell.act(id, "hover", { x: 300, y: 186 });
      assert.ok("hit" in over && over.hit?.cursor === "text");
    }
    assert.equal(imports.mock.callCount(), 0);
    assert.equal(moves.mock.callCount(), 0);
    const home = await shell.resize({ width: 960, height: 682, devicePixelRatio: 2 });
    const click = await shell.act(home.tabs[0]!.id, "click", { x: 300, y: 186 });
    assert.ok("editor" in click && click.editor);
    assert.equal(imports.mock.callCount(), 1);
  } finally {
    disconnect();
    await shell.close();
  }
});
