/**
 * RFC 0008: `loading`/`fetchpriority` gating on the app page path.
 * `loading=lazy` defers fetches for images outside the near-viewport window;
 * eager/default images are still requested; `fetchpriority` orders the queue.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type ServerResponse } from "node:http";
import { loadCanvasKit } from "@browser-engine/backend";
import { decodePng } from "@browser-engine/test-harness";
import { setTimeout as delay } from "node:timers/promises";

import { fastScrollPaint, loadPage, pumpFrame, repaintPage } from "./page.js";
import { TabSession } from "./tab-session.js";

const PNG_1X1 = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);

function spyFetch(calls: string[]) {
  return (url: string): Promise<Uint8Array | undefined> => {
    calls.push(url);
    return Promise.resolve(new Uint8Array(PNG_1X1));
  };
}

const VIEWPORT = { width: 800, height: 600, devicePixelRatio: 1 };

void test("the original native document accepts input before distant eager images complete", async (t) => {
  const tab = new TabSession(1, undefined, undefined, undefined, undefined, undefined, true);
  const pending = new Map<string, ServerResponse>();
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url ?? "");
    if (request.url === "/later.png" || request.url === "/missing.png") {
      pending.set(request.url, response);
      return;
    }
    if (request.url === "/lazy.png") {
      response.writeHead(200, { "content-type": "image/png" }).end(PNG_1X1);
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(`<!doctype html>
      <button style="width:100px;height:40px" onclick="window.inputReceived = true">Open</button>
      <div style="height:2200px"></div>
      <img id="late" src="/later.png" width="30" height="30">
      <img id="missing" src="/missing.png" width="30" height="30">
      <img src="/lazy.png" loading="lazy" width="30" height="30">
      <script>
        window.events = [];
        document.getElementById("late").onload = () => events.push("image");
        document.getElementById("missing").onerror = () => events.push("error");
        window.addEventListener("load", () => events.push("window"));
      </script>`);
  });
  t.after(() => {
    tab.dispose();
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const deadline = delay(2500, undefined, { ref: false }).then(() => { throw new Error("The held response blocked navigation or input"); });
  await Promise.race([tab.navigate(`http://127.0.0.1:${address.port}/`, { viewport: VIEWPORT, keepAlive: true }), deadline]);
  const { hit } = await Promise.race([tab.clickAt(20, 20), deadline]);
  const globals = tab.context.globals as { inputReceived?: boolean; events: string[] };
  assert.equal(hit.tag, "button");
  assert.equal(globals.inputReceived, true);
  assert.equal(globals.events.length, 0);
  const later = pending.get("/later.png");
  const missing = pending.get("/missing.png");
  assert.ok(later && missing);
  const pumpUntilEvents = async (count: number): Promise<void> => {
    const end = performance.now() + 3000;
    while (globals.events.length < count && performance.now() < end) {
      await tab.pump(1, { settleMs: 10 });
      await delay(10);
    }
  };
  later.writeHead(200, { "content-type": "image/png" }).end(PNG_1X1);
  await pumpUntilEvents(1);
  assert.deepEqual([...globals.events], ["image"]);
  missing.writeHead(404).end();
  await pumpUntilEvents(3);
  assert.deepEqual([...globals.events], ["image", "error", "window"]);
  assert.equal(paths.filter((path) => path === "/later.png").length, 1);
  assert.equal(paths.filter((path) => path === "/missing.png").length, 1);
  assert.equal(paths.includes("/lazy.png"), false);
});

void test("live CSS images release only the requests with no remaining consumer", async (t) => {
  const tab = new TabSession();
  const requests = new Map<string, ServerResponse[]>();
  const cancelled = new Set<string>();
  const sendImage = (response: ServerResponse, width: number, height: number, fill: string): void => {
    response.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
    response.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${fill}"/></svg>`);
  };
  const server = createServer((request, response) => {
    const url = request.url ?? "/";
    if (url === "/assets/initial.svg") {
      sendImage(response, 40, 24, "blue");
      return;
    }
    if (url.endsWith(".svg")) {
      const matches = requests.get(url) ?? [];
      requests.set(url, matches);
      matches.push(response);
      response.on("close", () => { if (!response.writableEnded) cancelled.add(url); });
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><base href="/assets/">
      <style>body { margin: 0 } button { width: 100px; height: 40px }
        #one, #two { width: 80px; height: 40px; background-color: white }
        #photo { display: block }
      </style>
      <button id="show">Show</button><button id="clear-one">Clear one</button><button id="clear-two">Clear two</button>
      <button id="reset-photo">Reset photo</button>
      <div id="one"></div><div id="two"></div><img id="photo" src="initial.svg">
      <script>
        const img = document.getElementById("photo");
        const one = document.getElementById("one");
        const two = document.getElementById("two");
        let round = 0;
        document.getElementById("show").onclick = () => {
          const name = ["solo", "img-keeps", "css-keeps"][round++];
          one.style.backgroundImage = "url('./" + name + ".svg')";
          if (name !== "solo") {
            two.style.backgroundImage = "url('/assets/" + name + ".svg')";
            img.src = name + ".svg";
          }
        };
        document.getElementById("clear-one").onclick = () => { one.style.backgroundImage = "none"; };
        document.getElementById("clear-two").onclick = () => { two.style.backgroundImage = "none"; };
        document.getElementById("reset-photo").onclick = () => { img.src = "initial.svg"; };
        window.photoWidth = () => img.naturalWidth;
      </script>`);
  });
  t.after(() => {
    tab.dispose();
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const until = async (predicate: () => boolean, label: string): Promise<void> => {
    const deadline = performance.now() + 3000;
    while (!predicate() && performance.now() < deadline) {
      await tab.pump(1, { settleMs: 10 });
      await delay(10);
    }
    assert.ok(predicate(), label);
  };
  const click = (x: number) => Promise.race([
    tab.clickAt(x, 20),
    delay(2500, undefined, { ref: false }).then(() => { throw new Error("click waited for a held image response"); }),
  ]);
  const pixel = (y: number): readonly number[] => {
    const bitmap = decodePng(tab.pngBytes!);
    const offset = (y * bitmap.width + 10) * 4;
    return [...bitmap.data.subarray(offset, offset + 3)];
  };
  await tab.navigate(`http://127.0.0.1:${address.port}/`, { viewport: VIEWPORT });
  const globals = tab.context.globals as { photoWidth: () => number };

  const solo = "/assets/solo.svg";
  await click(30);
  await until(() => requests.has(solo), "CSS starts receiving the slow image");
  assert.deepEqual(pixel(50), [255, 255, 255]);
  await click(150);
  await until(() => cancelled.has(solo), "removing the only CSS reference closes the socket");
  assert.equal(requests.get(solo)?.length, 1);
  assert.equal(requests.get(solo)?.[0]?.writableEnded, false);

  const imgKeeps = "/assets/img-keeps.svg";
  await click(30);
  await until(() => requests.has(imgKeeps), "CSS and the image select the same URL");
  await click(150);
  await click(250);
  assert.equal(cancelled.has(imgKeeps), false);
  assert.equal(requests.get(imgKeeps)?.length, 1);
  sendImage(requests.get(imgKeeps)![0]!, 80, 30, "red");
  await until(() => globals.photoWidth() === 80 && pixel(125)[1] === 0, "the image still presents the shared response");
  assert.deepEqual(pixel(125), [255, 0, 0]);
  assert.deepEqual(pixel(50), [255, 255, 255]);
  assert.deepEqual(pixel(90), [255, 255, 255]);

  const cssKeeps = "/assets/css-keeps.svg";
  await click(30);
  await until(() => requests.has(cssKeeps), "a new CSS and element transfer starts");
  await click(350);
  await click(150);
  assert.equal(cancelled.has(cssKeeps), false);
  assert.equal(requests.get(cssKeeps)?.length, 1);
  sendImage(requests.get(cssKeeps)![0]!, 80, 30, "lime");
  await until(() => pixel(90)[0] === 0, "the remaining CSS background repaints when bytes arrive");
  assert.deepEqual(pixel(90), [0, 255, 0]);
  assert.deepEqual(pixel(50), [255, 255, 255]);
  assert.deepEqual(pixel(125), [0, 0, 255]);
  assert.equal(globals.photoWidth(), 40);
});

void test("shared image downloads survive detachment and end when their document leaves", async (t) => {
  const tab = new TabSession();
  const waiting = new Map<string, ServerResponse[]>();
  const closed = new Set<string>();
  const svg = (response: ServerResponse, width: number, height: number, fill: string): void => {
    response.writeHead(200, { "Content-Type": "image/svg+xml", "Cache-Control": "no-store" });
    response.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="${fill}"/></svg>`);
  };
  const server = createServer((request, response) => {
    const path = request.url ?? "/";
    if (path === "/shared.svg" || path === "/outgoing.svg") {
      const requests = waiting.get(path) ?? [];
      requests.push(response);
      waiting.set(path, requests);
      response.on("close", () => { if (!response.writableEnded) closed.add(path); });
      if (path === "/outgoing.svg" && requests.length === 2) svg(response, 60, 36, "green");
      return;
    }
    if (path === "/initial.svg") {
      svg(response, 40, 20, "blue");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    response.end(path === "/left" ? "<!doctype html><title>Left</title>" : `<!doctype html><title>Images</title><base href="/assets/">
      <div id="group"><img src="/initial.svg" alt=""><img src="/initial.svg" alt=""></div>
      <img id="outgoing" src="/initial.svg" alt=""><canvas width="1" height="1"></canvas>
      <script>
        const group = document.querySelector("#group");
        const images = Array.from(group.querySelectorAll("img"));
        window.selectShared = () => { for (const image of images) image.src = "/shared.svg"; };
        window.detach = () => group.remove();
        window.readImages = () => JSON.stringify(images.map(image => [image.isConnected,image.complete,image.naturalWidth,image.naturalHeight]));
        window.pixel = () => {
          const pen = document.querySelector("canvas").getContext("2d");
          pen.drawImage(images[0],0,0);
          return Array.from(pen.getImageData(0,0,1,1).data).join(",");
        };
        window.selectOutgoing = () => { document.querySelector("#outgoing").src = "/outgoing.svg"; };
        window.outgoingWidth = () => document.querySelector("#outgoing").naturalWidth;
      </script>`);
  });
  t.after(() => {
    tab.dispose();
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const bound = server.address();
  assert.ok(bound !== null && typeof bound === "object");
  const base = `http://127.0.0.1:${bound.port}`;
  const until = async (predicate: () => boolean, label: string): Promise<void> => {
    const deadline = performance.now() + 4000;
    while (!predicate() && performance.now() < deadline) {
      await tab.pump(1);
      await delay(10);
    }
    assert.ok(predicate(), label);
  };
  await tab.navigate(base, { viewport: VIEWPORT });
  const globals = tab.context.globals as {
    selectShared: () => void; detach: () => void; readImages: () => string; pixel: () => string;
    selectOutgoing: () => void; outgoingWidth: () => number;
  };
  globals.selectShared();
  await until(() => waiting.has("/shared.svg"), "shared request reaches the server");
  globals.detach();
  await tab.pump(1);
  const shared = waiting.get("/shared.svg")!;
  assert.equal(shared.length, 1);
  assert.equal(closed.has("/shared.svg"), false);
  svg(shared[0]!, 80, 48, "red");
  await until(() => globals.readImages() === "[[false,true,80,48],[false,true,80,48]]", "both detached images complete");
  assert.equal(globals.pixel(), "255,0,0,255");
  globals.selectOutgoing();
  await until(() => waiting.has("/outgoing.svg"), "outgoing image reaches the server");
  await tab.navigate(base + "/left", { viewport: VIEWPORT });
  await until(() => closed.has("/outgoing.svg"), "navigation cancels the previous document's request");
  assert.ok(waiting.get("/outgoing.svg")?.every((response) => !response.writableEnded));
  assert.equal(tab.title, "Left");
  await tab.back();
  await until(() => globals.outgoingWidth() === 60, "restored document retries the cancelled image");
  assert.equal(waiting.get("/outgoing.svg")?.length, 2);
});

void test("loading=lazy defers an off-window image; eager still fetches", async () => {
  const html = `<html><body>
    <div style="height:3000px"></div>
    <img src="http://img.test/lazy.png" loading="lazy" width="60" height="60">
    <img src="http://img.test/eager.png" width="60" height="60">
  </body></html>`;
  const calls: string[] = [];
  await loadPage(html, { fetchFn: spyFetch(calls), viewport: VIEWPORT, runScripts: false });
  assert.ok(calls.some((u) => u.includes("eager.png")), "eager image was fetched despite being below the fold");
  assert.ok(!calls.some((u) => u.includes("lazy.png")), "lazy image below the fetch window is deferred");
});

void test("nearby lazy images load before scrolling while distant ones remain deferred", async () => {
  const calls: string[] = [];
  await loadPage(`<!doctype html><style>body{margin:0}</style>
    <div style="height:1100px"></div><img src="http://img.test/near-lazy.png" loading="lazy" width="40" height="40">
    <div style="height:2000px"></div><img src="http://img.test/far-lazy.png" loading="lazy" width="40" height="40">`,
    { fetchFn: spyFetch(calls), viewport: VIEWPORT, runScripts: false });
  assert.deepEqual(calls, ["http://img.test/near-lazy.png"]);
});

void test("a lazy image inside the window IS fetched", async () => {
  const html = `<html><body>
    <img src="http://img.test/near.png" loading="lazy" width="60" height="60">
  </body></html>`;
  const calls: string[] = [];
  await loadPage(html, { fetchFn: spyFetch(calls), viewport: VIEWPORT, runScripts: false });
  assert.ok(calls.some((u) => u.includes("near.png")), "lazy image in viewport loads");
});

void test("scrolling loads a shadow-root image using the component's scoped size and position", async () => {
  const calls: string[] = [];
  const page = await loadPage(`<!doctype html><style>body{margin:0} img{width:300px}</style>
    <div style="height:2200px"></div><image-panel><template shadowrootmode="open">
    <style>:host{display:block} img{display:block;width:32px;height:24px}</style>
    <img loading="lazy" src="http://img.test/shadow.png">
    </template></image-panel><div style="height:500px"></div>`, {
    fetchFn: spyFetch(calls),
    viewport: VIEWPORT,
    keepAlive: true,
  });
  assert.ok(page);
  const image = [...page.dom.nodes.values()].find((node) => node.tag === "img");
  assert.ok(image);
  assert.deepEqual(calls, []);
  const scrolled = await fastScrollPaint(page, VIEWPORT, 2000);
  const repainted = await repaintPage(scrolled, VIEWPORT);
  assert.deepEqual(calls, ["http://img.test/shadow.png"]);
  assert.ok(repainted.decodedImages?.has(image.id));
  const box = [...repainted.fragmentTree.fragments.values()].find((item) => item.node === image.id)?.box.borderBox;
  assert.equal(box?.width, 32);
  assert.equal(box?.height, 24);
});

void test("image load events reveal covers once per source and publish responsive image dimensions", async () => {
  const page = await loadPage(`<!doctype html><picture><source id="src" srcset="http://img.test/first.png">
    <img id="cover" width="60" height="60" src="http://img.test/fallback.png" style="opacity:0" onload="reveal(this)"></picture>
    <script>
      const cover = document.querySelector('#cover');
      window.loads = [];
      cover.addEventListener('load', function () {
        window.loads.push([this.currentSrc, this.naturalWidth, this.naturalHeight, this.complete]);
      });
      function reveal(image) {
        if (image instanceof HTMLImageElement) image.style.opacity = 1;
      }
    </script>`, { fetchFn: spyFetch([]), viewport: VIEWPORT, keepAlive: true });
  assert.ok(page?.runtime);
  await page.runtime.drainClassic();
  const repaint = await repaintPage(page, VIEWPORT);
  await page.runtime.drainClassic();
  const cover = [...page.dom.nodes.values()].find((node) => node.attrs?.get("id") === "cover");
  assert.ok(cover);
  assert.equal(repaint.paintStyleOf?.(cover.id)["opacity"], 1);
  const globals = page.runtime.globals;
  assert.equal(JSON.stringify(globals?.["loads"]), JSON.stringify([["http://img.test/first.png", 1, 1, true]]));
  const document = globals?.["document"] as { querySelector: (selector: string) => { setAttribute: (name: string, value: string) => void } };
  document.querySelector("#src").setAttribute("srcset", "http://img.test/second.png");
  await repaintPage(repaint, VIEWPORT);
  await page.runtime.drainClassic();
  assert.equal(JSON.stringify(globals?.["loads"]), JSON.stringify([
    ["http://img.test/first.png", 1, 1, true], ["http://img.test/second.png", 1, 1, true],
  ]));
});

void test("replacing a visible image keeps layout responsive and publishes only its latest source", async () => {
  const svg = (width: number, height: number) => Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="${width}" height="${height}" fill="green"/></svg>`);
  const calls: string[] = [];
  let release = (): void => {};
  const delayed = new Promise<Uint8Array>((resolve) => { release = () => resolve(svg(80, 60)); });
  const first = await loadPage(`<!doctype html><img alt="" style="display:block" src="http://img.test/first.svg">
    <script>
      const icon = document.querySelector('img');
      globalThis.imageEvents = [];
      for (const name of ['load', 'error']) icon.addEventListener(name, () => imageEvents.push([name, icon.currentSrc]));
      globalThis.choose = (url) => { icon.src = url; };
      globalThis.imageBox = () => { const box = icon.getBoundingClientRect(); return [box.width, box.height]; };
      globalThis.readBitmap = () => createImageBitmap(icon);
    </script>`, {
    viewport: VIEWPORT,
    keepAlive: true,
    fetchFn: (url) => {
      calls.push(url);
      if (url.endsWith("slow.svg")) return delayed;
      return Promise.resolve(url.endsWith("first.svg") ? svg(40, 30) : url.endsWith("next.svg") ? svg(75, 40) : undefined);
    },
  });
  assert.ok(first?.runtime);
  const { runtime } = first;
  const choose = runtime.globals?.["choose"] as (src: string) => void;
  const box = runtime.globals?.["imageBox"] as () => unknown;
  const readBitmap = runtime.globals?.["readBitmap"] as () => Promise<{ width: number; height: number }>;
  let page = first;
  const timer = new AbortController();
  const draw = () => pumpFrame(page, 0, true);
  const checkBox = (width: number, height: number) => assert.equal(JSON.stringify(box()), JSON.stringify([width, height]));
  try {
    await runtime.drainClassic();
    choose("http://img.test/slow.svg");
    page = await Promise.race([draw(), delay(1500, undefined, { signal: timer.signal }).then(() => {
      throw new Error("A pending replacement held the frame");
    })]);
    assert.equal(calls.filter((url) => url.endsWith("slow.svg")).length, 1);
    checkBox(40, 30);
    assert.equal(page.decodedImages?.values().next().value?.width, 40);
    choose("data:image/svg+xml," + encodeURIComponent(svg(75, 40).toString()));
    await assert.rejects(readBitmap());
    choose("http://img.test/next.svg");
    page = await draw();
    page = await draw();
    await runtime.drainClassic();
    checkBox(75, 40);
    release();
    await delayed;
    page = await draw();
    checkBox(75, 40);
    choose("http://img.test/failed.svg");
    checkBox(75, 40);
    page = await draw();
    page = await draw();
    await runtime.drainClassic();
    checkBox(784, 0);
    assert.equal(page.decodedImages?.size, 0);
    assert.equal(JSON.stringify(runtime.globals?.["imageEvents"]), JSON.stringify([
      ["load", "http://img.test/first.svg"], ["load", "http://img.test/next.svg"], ["error", "http://img.test/failed.svg"],
    ]));
  } finally {
    timer.abort();
    release();
    runtime.disposeWorkers?.();
  }
});

void test("two non-repeating background layers paint once at their own positions", async () => {
  const page = await loadPage(`<!doctype html><html><body style="margin:0">
    <div style="width:120px;height:60px;background:url(http://img.test/left.png) left bottom no-repeat,
      url(http://img.test/right.png) right bottom no-repeat white"></div></body></html>`, {
    fetchFn: spyFetch([]), viewport: VIEWPORT, runScripts: false,
  });
  assert.ok(page);
  const images = page.displayList.commands.filter((command) => command.op === "image");
  assert.equal(page.displayList.commands.some((command) => command.op === "tile"), false);
  assert.deepEqual(images.map(({ rect }) => [rect.x, rect.y]), [[119, 59], [0, 59]]);
});

void test("a detached Image loads and can be drawn into the avatar canvas", async () => {
  await loadCanvasKit();
  const png = `data:image/png;base64,${PNG_1X1.toString("base64")}`;
  const page = await loadPage(`<!doctype html><canvas width="1" height="1"></canvas><script>
    const avatar = new Image();
    avatar.onload = function () {
      const ctx = document.querySelector('canvas').getContext('2d');
      ctx.drawImage(this, 0, 0);
      window.avatarState = [this instanceof HTMLImageElement, this.complete, this.width,
        this.naturalHeight, document.querySelector('img') === null, ctx.getImageData(0, 0, 1, 1).data[3]];
    };
    avatar.src = ${JSON.stringify(png)};
    </script>`, { viewport: VIEWPORT, keepAlive: true });
  assert.ok(page?.runtime);
  await page.runtime.flushClassic(200);
  const state = page.runtime.globals?.["avatarState"];
  assert.equal(JSON.stringify(state), JSON.stringify([true, true, 1, 1, true, 127]));
});

void test("images without intrinsic dimensions can load before scrolling", async () => {
  const calls: string[] = [];
  const svg = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="128" height="64"><rect width="128" height="64"/></svg>');
  const page = await loadPage(`<!doctype html><div style="height:800px"></div>
    <div style="width:0"><img src="http://img.test/zero.svg" style="max-width:40px"></div>
    <img src="http://img.test/near.svg" style="max-width:40px">
    <div style="height:2000px"></div><img src="http://img.test/lazy.svg" style="max-width:40px" loading="lazy">`, {
    fetchFn: (url) => {
      calls.push(url);
      return Promise.resolve(svg);
    },
    viewport: VIEWPORT,
    runScripts: false,
  });
  assert.ok(page);
  assert.deepEqual(calls.sort(), ["http://img.test/near.svg", "http://img.test/zero.svg"]);
  const sizes = [...page.fragmentTree.fragments.values()]
    .filter((fragment) => page.dom.nodes.get(fragment.node)?.attrs?.get("src") === "http://img.test/near.svg")
    .map((fragment) => [fragment.box.borderBox.width, fragment.box.borderBox.height]);
  assert.deepEqual(sizes, [[40, 20]]);
});

void test("a visible inline SVG icon uses its inherited currentColor", async () => {
  const page = await loadPage(`<!doctype html><div style="color:#c83f10">
    <svg width="18" height="18" viewBox="0 0 18 18">
      <path fill="currentColor" d="M0 0h18v18H0z"/>
    </svg></div>`, { viewport: VIEWPORT, runScripts: false });
  const icon = [...(page?.decodedImages?.values() ?? [])].find((image) => image.format === "svg");
  assert.ok(icon);
  assert.deepEqual([...icon.pixels.subarray(0, 4)], [200, 63, 16, 255]);
});

void test("fetchpriority=high warms before an earlier auto image", async () => {
  const html = `<html><body>
    <img src="http://img.test/auto.png" width="60" height="60">
    <img src="http://img.test/hero.png" fetchpriority="high" width="60" height="60">
  </body></html>`;
  const calls: string[] = [];
  await loadPage(html, { fetchFn: spyFetch(calls), viewport: VIEWPORT, runScripts: false });
  const hi = calls.findIndex((u) => u.includes("hero.png"));
  const auto = calls.findIndex((u) => u.includes("auto.png"));
  assert.ok(hi >= 0 && auto >= 0, "both images were requested");
  assert.ok(hi < auto, "fetchpriority=high precedes the document-earlier auto image");
});
