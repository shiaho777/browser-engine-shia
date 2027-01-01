/**
 * RFC 0011/0012/0013 evidence: activation behavior (links, forms, targets),
 * bounded bfcache retention with pagehide/pageshow, and nested browsing
 * contexts (iframe loading, bitmap compositing, WindowProxy, postMessage,
 * sandbox isolation) — end to end over real local `node:http` servers.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { TabSession } from "./tab-session.js";
import { TabHost } from "./tab-host.js";
import { LocalStorageRegistry, parseWindowFeatures } from "./session.js";
import { existsSync, readFileSync } from "node:fs";
import { isEsmSupported } from "@browser-engine/cli";
import { decodePng, encodePng } from "@browser-engine/test-harness";

process.env["BROWSER_ENGINE_USE_CURL"] = "0";

interface Seen {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string | string[] | undefined>;
  body: string;
}

function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    const rec: Seen = {
      url: req.url ?? "",
      method: req.method ?? "",
      headers: { ...req.headers },
      body: "",
    };
    seen.push(rec);
    req.on("data", (chunk: Buffer) => {
      rec.body += chunk.toString("utf8");
    });
    req.on("end", () => handler(req, res));
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}`, seen });
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

const HTML = (body: string): string =>
  `<!doctype html><html><body>${body}</body></html>`;

void test("display contents promotes used geometry without changing hit, focus or inherited style", async () => {
  const { server, url } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(`
      <style>
        body { margin:0 }
        #port { position:relative; width:100px; height:50px; overflow:hidden; background:green }
        #wrapper { display:contents; position:relative; left:18px; width:48px; height:30px; overflow:hidden;
          color:blue; background:yellow }
        #wrapper::after { content:""; position:absolute; top:35px; left:10px; width:28px; height:10px; background:blue }
        #child { width:150px; height:30px; margin-right:20px; background:red }
        #hidden { display:contents }
      </style>
      <main id="port"><div id="wrapper" tabindex="-1"><div id="child"></div></div></main>
      <input id="hidden"><button id="fallback">Focus</button>
      <script>
        const port = document.getElementById("port");
        const wrapper = document.getElementById("wrapper");
        const child = document.getElementById("child");
        const hidden = document.getElementById("hidden");
        const fallback = document.getElementById("fallback");
        wrapper.onclick = e => { window.clicked = e.target.id; };
        window.inspect = () => JSON.stringify([
          getComputedStyle(wrapper).display, wrapper.getClientRects().length, wrapper.offsetParent?.id ?? null,
          child.offsetParent?.id, child.parentElement.id, getComputedStyle(child).color,
          port.scrollWidth, port.scrollLeft
        ]);
        window.setDisplayAndScroll = display => { wrapper.style.display = display; port.scrollLeft = 500; };
        window.checkFocus = () => {
          fallback.focus();
          hidden.focus();
          const before = document.activeElement.id;
          wrapper.focus();
          return JSON.stringify([getComputedStyle(hidden).display, before, document.activeElement.id]);
        };
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 160, height: 140, devicePixelRatio: 2 } });
    const globals = tab.context.globals!;
    const inspect = () => JSON.parse((globals["inspect"] as () => string)()) as unknown;
    const setDisplayAndScroll = globals["setDisplayAndScroll"] as (display: string) => void;
    const pixel = (x: number, y: number): number[] => {
      const frame = decodePng(tab.pngBytes!);
      const index = (y * 2 * frame.width + x * 2) * 4;
      return [...frame.data.subarray(index, index + 4)];
    };
    assert.deepEqual(inspect(), ["contents", 0, null, "port", "wrapper", "rgb(0, 0, 255)", 170, 0]);
    assert.equal((globals["checkFocus"] as () => string)(), '["none","fallback","wrapper"]');
    assert.deepEqual(pixel(90, 10), [255, 0, 0, 255]);
    assert.deepEqual(pixel(20, 40), [0, 0, 255, 255]);
    await tab.clickAt(20, 40);
    assert.equal(globals["clicked"], "wrapper");

    setDisplayAndScroll("contents");
    await tab.pump(1, { settleMs: 0 });
    assert.deepEqual(inspect(), ["contents", 0, null, "port", "wrapper", "rgb(0, 0, 255)", 170, 70]);
    assert.deepEqual(pixel(90, 10), [0, 128, 0, 255]);

    setDisplayAndScroll("block");
    await tab.pump(1, { settleMs: 0 });
    assert.deepEqual(inspect(), ["block", 1, "port", "wrapper", "wrapper", "rgb(0, 0, 255)", 100, 0]);
    setDisplayAndScroll("contents");
    await tab.pump(1, { settleMs: 0 });
    assert.deepEqual(inspect(), ["contents", 0, null, "port", "wrapper", "rgb(0, 0, 255)", 170, 70]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("HTTP responsive images select before fetching and settle before window load", async () => {
  const color = [32, 150, 66, 255];
  const png = encodePng({ width: 16, height: 8,
    data: Uint8Array.from({ length: 16 * 8 * 4 }, (_, index) => color[index % color.length]!) });
  const { server, url, seen } = await serve((request, response) => {
    if (request.url === "/cover.png") {
      setTimeout(() => response.writeHead(200, { "content-type": "image/png" }).end(png), 25);
      return;
    }
    if (request.url !== "/") {
      response.writeHead(404).end();
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(HTML(`<style>body{margin:0}img{display:block}</style>
      <img id="cover" src="/unused.png" srcset="/cover.png 2x">
      <div style="height:3000px"></div><img loading="lazy" srcset="/lazy.png 2x">
      <script>
        window.events = [];
        document.addEventListener('DOMContentLoaded', () => events.push('dom'));
        document.getElementById('cover').addEventListener('load', () => events.push('image'));
        window.addEventListener('load', () => {
          const cover = document.images[0];
          events.push([cover.currentSrc, cover.complete, cover.naturalWidth, cover.naturalHeight,
            cover.getBoundingClientRect().width, document.images[1].complete]);
        });
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 150, height: 100, devicePixelRatio: 2 } });
    const events: unknown = JSON.parse(JSON.stringify(tab.context.globals?.["events"]));
    assert.deepEqual(events, ["dom", "image", [url + "/cover.png", true, 8, 4, 8, false]]);
    assert.deepEqual(seen.map((request) => request.url), ["/", "/cover.png"]);
    const frame = decodePng(tab.pngBytes!);
    assert.deepEqual([...frame.data.subarray(0, 4)], color);
    const image = tab.page?.decodedImages?.values().next().value;
    assert.ok(image);
    await tab.pump(1, { settleMs: 0 });
    assert.equal(tab.page?.decodedImages?.values().next().value, image);
    assert.equal(tab.page?.paintDamage?.identical, true);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("every visible CSS background is requested and painted beyond the first batch", async () => {
  const color = [34, 73, 142, 255];
  const png = encodePng({ width: 1, height: 1, data: Uint8Array.from(color) });
  const covers = Array.from({ length: 48 }, (_, index) => `/cover-${index}.png`);
  const { server, url, seen } = await serve((request, response) => {
    if (covers.includes(request.url ?? "")) {
      response.writeHead(200, { "content-type": "image/png" }).end(png);
      return;
    }
    const items = covers.map((src) => `<i style="background-image:url(${src})"></i>`).join("");
    response.writeHead(200, { "content-type": "text/html" }).end(HTML(`<style>
      body{margin:0}main{display:grid;grid-template-columns:repeat(8,16px)}i{width:16px;height:16px}
      </style><main>${items}</main>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 150, height: 100, devicePixelRatio: 2 } });
    const frame = decodePng(tab.pngBytes!);
    for (let index = 0; index < covers.length; index += 1) {
      const x = index % 8 * 32 + 16;
      const y = Math.floor(index / 8) * 32 + 16;
      const offset = (y * frame.width + x) * 4;
      assert.deepEqual([...frame.data.subarray(offset, offset + 4)], color, covers[index]);
    }
    assert.deepEqual(seen.filter(({ url }) => url.endsWith(".png")).map(({ url }) => url).sort(), [...covers].sort());
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("an HTTP document stream preserves identity and resumes after a written blocking script", { timeout: 15000 }, async () => {
  let releaseScript: (() => void) | undefined;
  let requested: () => void = () => {};
  const scriptRequested = new Promise<void>((resolve) => { requested = resolve; });
  const { server, url, seen } = await serve((request, response) => {
    if (request.url === "/part.js") {
      releaseScript = () => {
        response.writeHead(200, { "content-type": "text/javascript" }).end(
          'document.write("<strong id=external>External</strong>");' +
          'document.getElementById("external").setAttribute("data-script", document.currentScript.tagName);',
        );
      };
      requested();
      return;
    }
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/legacy") {
      response.end('<title>Old title</title><p id="old">Old text</p>');
      return;
    }
    response.end(HTML(`<iframe id="viewer" src="/legacy"></iframe><script>
      window.onload = () => {
        const frame = document.getElementById('viewer');
        const target = frame.contentDocument;
        const old = target.getElementById('old');
        let calls = 0;
        old.addEventListener('archive', () => calls++);
        const mode = target.compatMode;
        const identity = target.open() === target && target === frame.contentDocument;
        old.dispatchEvent(new Event('archive'));
        const reset = [target.documentElement, target.readyState, target.compatMode, old.isConnected, calls];
        const states = [];
        target.addEventListener('readystatechange', () => states.push(target.readyState));
        target.addEventListener('DOMContentLoaded', () => states.push('DOMContentLoaded'));
        target.write('<!doctype html><title>New title</title><style>#status{width:160px}</style><m');
        const partial = target.querySelector('m') === null;
        target.write('ain id="status">Ready &am');
        const status = target.getElementById('status');
        const beforeEntity = status.textContent;
        status.className = 'kept';
        target.write('p; ');
        target.write('<script>document.write("<b id=inline>Inline</b>")<' + '/script>');
        const inline = target.getElementById('inline').textContent;
        target.write('<script src="/part.js"><' + '/script><em id="after">After</em>');
        target.writeln('</main>');
        const blocked = target.getElementById('after') === null;
        target.close();
        window.before = JSON.stringify([mode, identity, reset, partial, beforeEntity, inline, blocked, target.readyState]);
        window.after = () => JSON.stringify([
          target.readyState, states, target.title, status === target.getElementById('status'), status.className,
          status.firstChild.data, status.getBoundingClientRect().width,
          [...status.children].map(node => node.id), target.getElementById('external').getAttribute('data-script'),
        ]);
      };
    </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { keepAlive: true, viewport: { width: 640, height: 480 } });
    await scriptRequested;
    const globals = tab.context.globals!;
    assert.equal(globals["before"], JSON.stringify([
      "BackCompat", true, [null, "loading", "CSS1Compat", false, 0], true, "Ready ", "Inline", true, "loading",
    ]));
    releaseScript?.();
    await tab.pump(4, { settleMs: 300 });
    const after = globals["after"] as () => string;
    assert.equal(after(), JSON.stringify([
      "complete", ["interactive", "DOMContentLoaded", "complete"], "New title", true, "kept",
      "Ready & ", 160, ["", "inline", "", "external", "after"], "SCRIPT",
    ]));
    assert.equal(seen.filter(({ url }) => url === "/part.js").length, 1);
  } finally {
    tab.dispose();
    server.closeAllConnections();
    await close(server);
  }
});

void test("scripts written into a replacement document obey its response script policy", async () => {
  const { server, url, seen } = await serve((request, response) => {
    if (request.url === "/untrusted.js") {
      response.writeHead(200, { "content-type": "text/javascript" }).end("window.externalRan = true");
      return;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy": "script-src 'nonce-seed' 'strict-dynamic'",
    }).end(HTML(`<script nonce="seed">
      window.replace = () => {
        document.open();
        document.write('<!doctype html><script>window.inlineRan = true<' + '/script>');
        document.write('<script src="/untrusted.js"><' + '/script>');
        document.write('<script nonce="seed">window.approvedRan = true<' + '/script>');
        document.close();
      };
    </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { keepAlive: true });
    const globals = tab.context.globals!;
    (globals["replace"] as () => void)();
    await tab.pump(2, { settleMs: 100 });
    assert.equal(globals["inlineRan"], undefined);
    assert.equal(globals["externalRan"], undefined);
    assert.equal(globals["approvedRan"], true);
    assert.ok(seen.every(({ url }) => url !== "/untrusted.js"));
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("a published parent edit includes the same-origin document replaced by its click", async (t) => {
  const { server, url } = await serve((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/preview") {
      response.end(HTML('<style>html{background:rgb(190,20,20)}</style>Old preview'));
      return;
    }
    response.end(HTML(`
      <style>
        body { margin: 0; }
        button { display: block; width: 100px; height: 30px; }
        iframe { display: block; width: 160px; height: 100px; border: 0; }
      </style>
      <button id="replace">Replace</button><iframe id="preview" src="/preview"></iframe>
      <script>
        document.getElementById("replace").onclick = event => {
          const target = document.getElementById("preview").contentDocument;
          target.open();
          target.write('<!doctype html><style>html{background:rgb(20,140,40)}</style>New preview');
          target.close();
          event.currentTarget.textContent = "Replaced";
        };
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { keepAlive: true, viewport: { width: 320, height: 240, devicePixelRatio: 2 } });
    const now = performance.now();
    t.mock.method(performance, "now", () => now);
    await tab.pump(1, { settleMs: 0 });
    tab.context.setRenderedPage({ ...tab.page!, lastPumpPaintAt: now - 150 });
    const sample = () => {
      const { data, width } = decodePng(tab.pngBytes!);
      const offset = (100 * width + 280) * 4;
      return [...data.slice(offset, offset + 4)];
    };
    assert.deepEqual(sample(), [190, 20, 20, 255]);
    assert.equal((await tab.clickAt(15, 15)).navigated, false);
    await tab.pump(1, { settleMs: 0 });
    const state = tab.context.globals!["document"] as { getElementById(id: string): { textContent: string } };
    assert.equal(state.getElementById("replace").textContent, "Replaced");
    assert.deepEqual(sample(), [20, 140, 40, 255]);
  } finally {
    t.mock.restoreAll();
    tab.dispose();
    await close(server);
  }
});

void test("static redirected stylesheets retain their request identity and load images from the response directory", async () => {
  const resources = new Map<string, readonly [string, number]>([
    ["/styles/actual/art.svg", ["#13579b", 40]],
    ["/styles/actual/large.svg", ["#b97531", 40]],
    ["/styles/actual/frame.svg", ["#008060", 40]],
    ["/styles/actual/mask.svg", ["white", 20]],
    ["/document-base/inline.svg", ["#901278", 40]],
  ]);
  const { server, url, seen } = await serve((req, res) => {
    switch (req.url) {
      case "/article/index.html":
        res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><html><head>
          <base href="/document-base/">
          <style>body { margin: 0 } .sample { width: 40px; height: 24px }</style>
          <script>
            const events = [];
            function sheetLoaded() { events.push("stylesheet"); }
            window.addEventListener("load", () => events.push("window"));
          </script>
          <link rel="stylesheet" href="/tokens/colors.css">
          <link id="theme" rel="stylesheet" href="/theme.css" onload="sheetLoaded()">
          </head><body>
          <div class="sample" id="art"></div><div class="sample" id="set"></div>
          <div class="sample" id="border"></div><div class="sample" id="mask"></div>
          <div class="sample" id="inline" style="background: url(inline.svg) no-repeat"></div>
          <script>
            const theme = document.getElementById("theme");
            const original = theme.sheet;
            window.readTheme = () => JSON.stringify({
              href: original.href,
              association: original === theme.sheet && original.ownerNode === theme &&
                original === document.styleSheets[document.styleSheets.length - 1],
              events,
              ruleCount: original.cssRules.length,
              art: getComputedStyle(document.getElementById("art")).backgroundImage,
              imageSet: getComputedStyle(document.getElementById("set")).backgroundImage,
              mask: getComputedStyle(document.getElementById("mask")).maskImage,
              inline: getComputedStyle(document.getElementById("inline")).backgroundImage
            });
            window.editTheme = () => {
              original.insertRule("#art { background-image: url(frame.svg) }", original.cssRules.length);
              return JSON.stringify([original === theme.sheet, original.cssRules.length,
                getComputedStyle(document.getElementById("art")).backgroundImage]);
            };
          </script></body></html>`);
        return;
      case "/tokens/colors.css":
        res.writeHead(200, { "content-type": "text/css" }).end(":root { --art: url(art.svg) no-repeat }");
        return;
      case "/theme.css":
        res.writeHead(302, { location: "/styles/actual/main.css" }).end();
        return;
      case "/styles/actual/main.css":
        res.writeHead(200, { "content-type": "text/css" }).end(`
          #art { background: var(--art) }
          #set { background: no-repeat image-set("small.svg" 1x, url(large.svg) 2x) }
          #border { box-sizing: border-box; border: 4px solid red; border-image: url(frame.svg) 4 stretch }
          #mask { background-color: blue; mask: url(mask.svg) left / 40px 24px no-repeat }
        `);
        return;
    }
    const asset = resources.get(req.url ?? "");
    if (asset === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "image/svg+xml" }).end(
      `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="24"><rect width="${asset[1]}" height="24" fill="${asset[0]}"/></svg>`,
    );
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url + "/article/index.html", { keepAlive: true, viewport: { width: 180, height: 160, devicePixelRatio: 2 } });
    const result: unknown = JSON.parse((tab.context.globals!["readTheme"] as () => string)());
    assert.deepEqual(result, {
      href: url + "/theme.css",
      association: true,
      events: ["stylesheet", "window"],
      ruleCount: 4,
      art: `url("${url}/styles/actual/art.svg")`,
      imageSet: `image-set(url("${url}/styles/actual/small.svg") 1dppx, url("${url}/styles/actual/large.svg") 2dppx)`,
      mask: `url("${url}/styles/actual/mask.svg")`,
      inline: `url("${url}/document-base/inline.svg")`,
    });
    const images = seen.filter((request) => request.url.endsWith(".svg"));
    assert.deepEqual(images.map((request) => request.url).sort(), [
      "/document-base/inline.svg", "/styles/actual/art.svg", "/styles/actual/frame.svg",
      "/styles/actual/large.svg", "/styles/actual/mask.svg",
    ]);
    assert.ok(images.every((request) => request.headers["sec-fetch-dest"] === "image"));
    let png = decodePng(tab.pngBytes!);
    const pixel = (x: number, y: number): number[] => {
      const offset = (y * 2 * png.width + x * 2) * 4;
      return [...png.data.slice(offset, offset + 4)];
    };
    assert.deepEqual(pixel(3, 3), [19, 87, 155, 255]);
    assert.deepEqual(pixel(3, 27), [185, 117, 49, 255]);
    assert.deepEqual(pixel(1, 54), [0, 128, 96, 255]);
    assert.deepEqual(pixel(3, 75), [0, 0, 255, 255]);
    assert.deepEqual(pixel(32, 75), [255, 255, 255, 255]);
    assert.deepEqual(pixel(3, 99), [144, 18, 120, 255]);
    assert.deepEqual(JSON.parse((tab.context.globals!["editTheme"] as () => string)()),
      [true, 5, `url("${url}/styles/actual/frame.svg")`]);
    await tab.pump(1, { settleMs: 0 });
    png = decodePng(tab.pngBytes!);
    assert.deepEqual(pixel(3, 3), [0, 128, 96, 255]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("CSS resource requests and pixels follow the lifetime of each parsed declaration", async () => {
  const colors = new Map<string, readonly [number, number, number]>([
    ["/article/early.png", [180, 30, 30]],
    ["/assets/late.png", [25, 110, 60]],
    ["/assets/kept.png", [40, 80, 180]],
    ["/assets/update.png", [75, 110, 140]],
    ["/assets/token.png", [120, 50, 170]],
    ["/assets/insert.png", [30, 125, 145]],
    ["/next/update.png", [170, 110, 35]],
    ["/next/new.png", [120, 135, 30]],
    ["/next/image.png", [35, 45, 155]],
  ]);
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/article/index.html") {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <style>
          body { margin: 0 }
          main > div { width: 32px; height: 20px }
          button { position: absolute; left: 48px; top: 0 }
          #early { background-image: url(early.png) }
        </style>
        <base href="/assets/">
        <style id="late-sheet">#late { background-image: url(late.png) }</style>
        <link rel="stylesheet" href="/tokens/theme.css">
        <main>
          <div id="early"></div><div id="late"></div>
          <div id="kept" style="background-image: url(kept.png)"></div>
          <div id="update" style="background-image: url(update.png)"></div>
          <div id="token" style="background: var(--ART)"></div>
          <div id="insert"></div><div id="new"></div><div id="image"></div>
        </main>
        <button id="change">Change</button>
        <script>
          const byId = id => document.getElementById(id);
          const late = byId("late-sheet");
          const sheet = late.sheet;
          byId("change").onclick = () => {
            document.querySelector("base").href = "/next/";
            sheet.insertRule("#insert { background-image: url(insert.png) }", 1);
            byId("kept").style.color = "red";
            byId("update").style.backgroundImage = "url(update.png)";
            byId("image").style.cssText = 'background-image: image-set("image.png" 1x); color: red';
            const created = document.createElement("style");
            created.textContent = "#new { background-image: url(new.png) }";
            document.head.appendChild(created);
          };
          window.inspect = () => JSON.stringify({
            identity: late.sheet === sheet, text: late.textContent,
            urls: ["early","late","kept","update","token","insert","new","image"].map(
              id => getComputedStyle(byId(id)).backgroundImage)
          });
        </script>`);
      return;
    }
    if (req.url === "/tokens/theme.css") {
      res.writeHead(200, { "content-type": "text/css" }).end(":root { --ART: url(token.png) }");
      return;
    }
    const color = colors.get(req.url ?? "");
    if (color === undefined) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "image/png" }).end(encodePng({ width: 1, height: 1, data: Uint8Array.of(...color, 255) }));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url + "/article/index.html", { keepAlive: true, viewport: { width: 160, height: 175 } });
    const initial = ["/article/early.png", "/assets/late.png", "/assets/kept.png", "/assets/update.png", "/assets/token.png"];
    const changed = [...initial.slice(0, 3), "/next/update.png", "/assets/token.png", "/assets/insert.png", "/next/new.png", "/next/image.png"];
    const sample = (paths: readonly string[]): number[][] => {
      const { data, width } = decodePng(tab.pngBytes!);
      return paths.map((_path, index) => {
        const offset = ((index * 20 + 3) * width + 3) * 4;
        return [...data.slice(offset, offset + 4)];
      });
    };
    assert.deepEqual(sample(initial), initial.map(path => [...colors.get(path)!, 255]));
    assert.equal((await tab.clickAt(75, 10)).navigated, false);
    const expectedPixels = changed.map(path => [...colors.get(path)!, 255]);
    let pixels = sample(changed);
    const deadline = performance.now() + 3000;
    while (pixels.some((pixel, index) => pixel.some((channel, part) => channel !== expectedPixels[index]![part])) &&
        performance.now() < deadline) {
      await tab.pump(1, { settleMs: 0 });
      await delay(10);
      pixels = sample(changed);
    }
    for (const [index, path] of changed.entries()) assert.deepEqual(pixels[index], expectedPixels[index], path);
    const computed = changed.map(path => `url("${url}${path}")`);
    computed[7] = `image-set(${computed[7]} 1dppx)`;
    assert.deepEqual(JSON.parse((tab.context.globals!["inspect"] as () => string)()), {
      identity: true, text: "#late { background-image: url(late.png) }", urls: computed,
    });
    const requests = seen.filter(request => request.url.endsWith(".png"));
    assert.deepEqual([...new Set(requests.map(request => request.url))].sort(), [...colors.keys()].sort());
    assert.ok(requests.every(request => request.headers["sec-fetch-dest"] === "image"));
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("nested stylesheet imports are ready for scripts and retain response bases across CSSOM and viewport changes", async () => {
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/article/index.html") {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <script>const events = [];</script>
        <style id="inline" onload="events.push('inline')">
          @import "/wide.css" (min-width: 520px);
          @import "/unsupported.css" supports(display: invalid-display);
          body { margin: 0 }
          #art { width: 32px; height: 20px }
        </style>
        <link id="linked" rel="stylesheet" href="/main.css" onload="events.push('link')">
        <div id="art"></div>
        <div id="wide"></div>
        <script>
          const art = document.getElementById("art");
          const wide = document.getElementById("wide");
          const parent = document.getElementById("linked").sheet;
          const edge = parent.cssRules[1];
          const nested = edge.styleSheet.cssRules[0];
          events.push(getComputedStyle(art).color);
          addEventListener("load", () => events.push("window"));
          window.inspect = () => JSON.stringify({
            color: getComputedStyle(art).color,
            picture: getComputedStyle(art).backgroundImage,
            fill: getComputedStyle(art).backgroundColor,
            border: getComputedStyle(art).borderTopColor,
            wide: getComputedStyle(wide).color,
            events,
            href: edge.href,
            childHref: edge.styleSheet.href,
            layer: edge.layerName,
            type: edge instanceof CSSImportRule,
            root: edge.styleSheet.parentStyleSheet === parent && edge.styleSheet.ownerRule === edge && edge.styleSheet.ownerNode === null,
            nested: nested.styleSheet.parentStyleSheet === edge.styleSheet && nested === edge.styleSheet.cssRules[0],
            blocked: document.getElementById("inline").sheet.cssRules[1].styleSheet === null,
          });
          window.editNested = () => nested.styleSheet.insertRule("#art { background-color: #003399 }", 1);
          window.add = () => {
            const style = document.createElement("style");
            document.head.appendChild(style);
            style.sheet.insertRule('@import "/late.css";');
            window.late = style.sheet.cssRules[0];
            return window.late.styleSheet === null;
          };
        </script>`);
      return;
    }
    if (req.url === "/main.css") {
      res.writeHead(302, { location: "/styles/current.css" }).end();
      return;
    }
    if (req.url === "/styles/branch.css") {
      res.writeHead(302, { location: "/vendor/branch.css" }).end();
      return;
    }
    if (req.url === "/vendor/assets/cover.png") {
      res.writeHead(200, { "content-type": "image/png" }).end(encodePng({ width: 1, height: 1, data: Uint8Array.of(30, 90, 50, 255) }));
      return;
    }
    const sheets: Record<string, string> = {
      "/styles/current.css": '@layer library, site; @import "branch.css" layer(library); @layer site { #art { color: red; border-top-color: red !important; } }',
      "/vendor/branch.css": '@import "assets/art.css"; #art { border-top-color: green !important; }',
      "/vendor/assets/art.css": "#art { color: blue; background-image: url(cover.png); }",
      "/wide.css": "#wide { color: purple }",
      "/late.css": "#art { color: teal !important }",
    };
    const sheet = sheets[req.url ?? ""];
    if (sheet !== undefined) {
      if (req.url === "/vendor/assets/art.css") {
        setTimeout(() => res.writeHead(200, { "content-type": "text/css" }).end(sheet), 60);
        return;
      }
      res.writeHead(200, { "content-type": "text/css" }).end(sheet);
      return;
    }
    res.writeHead(404).end();
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url + "/article/index.html", { keepAlive: true, viewport: { width: 400, height: 140 } });
    const api = tab.context.globals! as Record<string, () => string>;
    const inspect = () => JSON.parse(api["inspect"]!()) as Record<string, unknown>;
    const state = inspect();
    assert.deepEqual(state, {
      color: "rgb(255, 0, 0)", picture: `url("${url}/vendor/assets/cover.png")`, fill: "rgba(0, 0, 0, 0)", border: "rgb(0, 128, 0)",
      wide: "rgb(0, 0, 0)", events: ["rgb(255, 0, 0)", "inline", "link", "window"],
      href: "branch.css", childHref: url + "/styles/branch.css", layer: "library", type: true, root: true, nested: true, blocked: true,
    });
    const { data } = decodePng(tab.pngBytes!);
    assert.deepEqual([...data.slice(0, 4)], [30, 90, 50, 255]);
    const importRequests = seen.filter(request => ["/styles/branch.css", "/vendor/assets/art.css", "/wide.css"].includes(request.url));
    assert.deepEqual(importRequests.map(request => [request.url, request.headers["referer"], request.headers["sec-fetch-dest"]]).sort(), [
      ["/styles/branch.css", url + "/styles/current.css", "style"],
      ["/vendor/assets/art.css", url + "/vendor/branch.css", "style"],
      ["/wide.css", url + "/article/index.html", "style"],
    ]);
    assert.equal(seen.some(request => request.url === "/unsupported.css"), false);
    await tab.applyViewport({ width: 600 });
    assert.equal(inspect()["wide"], "rgb(128, 0, 128)");
    assert.equal(seen.filter(request => request.url === "/wide.css").length, 1);
    api["editNested"]!();
    assert.equal(inspect()["fill"], "rgb(0, 51, 153)");
    assert.equal((tab.context.globals!["add"] as () => boolean)(), true);
    const deadline = performance.now() + 3000;
    while (inspect()["color"] !== "rgb(0, 128, 128)" && performance.now() < deadline) {
      await delay(15);
      await tab.pump(1, { settleMs: 0 });
    }
    assert.equal(inspect()["color"], "rgb(0, 128, 128)");
    assert.equal(seen.filter(request => request.url === "/late.css").length, 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("stylesheet imports terminate cycles and stop following a removed rule's delayed response", async () => {
  let wakeSlow!: (response: ServerResponse) => void;
  const slowRequest = new Promise<ServerResponse>(resolve => { wakeSlow = resolve; });
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <script>const events = [];</script>
        <style id="root" onload="events.push('load')" onerror="events.push('error')">@import "/first.css";</style>
        <style id="missing" onerror="events.push('missing')">@import "/not-found.css";</style>
        <style id="editable">#target { color: green }</style>
        <div id="target"></div>
        <script>
          const editable = document.getElementById("editable").sheet;
          window.add = () => editable.insertRule('@import "/slow.css";', 0);
          window.drop = () => editable.deleteRule(0);
          window.state = () => JSON.stringify({
            cycle: document.getElementById("root").sheet.cssRules[0].styleSheet.cssRules[0].styleSheet.cssRules[0].styleSheet,
            missing: document.getElementById("missing").sheet.cssRules[0].styleSheet.cssRules.length,
            color: getComputedStyle(document.getElementById("target")).color,
            events: [...events].sort(),
          });
        </script>`);
      return;
    }
    if (req.url === "/first.css" || req.url === "/second.css") {
      res.writeHead(200, { "content-type": "text/css" }).end(req.url === "/first.css" ? '@import "/second.css";' : '@import "/first.css";');
      return;
    }
    if (req.url === "/slow.css") {
      wakeSlow(res);
      return;
    }
    res.writeHead(404).end();
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { keepAlive: true });
    const call = (name: string): unknown => (tab.context.globals![name] as () => unknown)();
    const expected = { cycle: null, missing: 0, color: "rgb(0, 128, 0)", events: ["load", "missing"] };
    assert.deepEqual(JSON.parse(String(call("state"))), expected);
    call("add");
    const timeout = AbortSignal.timeout(3000);
    const response = await Promise.race([slowRequest, new Promise<never>((_, reject) => {
      timeout.addEventListener("abort", () => reject(new Error("Timed out waiting for the inserted rule's request")), { once: true });
    })]);
    call("drop");
    response.writeHead(200, { "content-type": "text/css" }).end('@import "/late-child.css"; #target { color: red !important }');
    await delay(50);
    await tab.pump(2, { settleMs: 100 });
    assert.deepEqual(JSON.parse(String(call("state"))), expected);
    assert.equal(seen.filter(entry => entry.url === "/first.css").length, 1);
    assert.equal(seen.some(entry => entry.url === "/late-child.css"), false);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("a static stylesheet can apply cross-origin while only authorized rules are readable", async () => {
  const assets = await serve((req, res) => {
    if (req.url === "/plain.css") {
      res.writeHead(200, { "content-type": "text/plain" }).end("p { width: 150px }");
    } else if (req.url === "/private.css") {
      res.writeHead(200, { "content-type": "text/css" }).end("#private { width: 36px }");
    } else {
      res.writeHead(200, { "content-type": "text/css", "access-control-allow-origin": "*" })
        .end("#public { width: 48px }");
    }
  });
  const page = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <link id="privateSheet" rel="stylesheet" href="${assets.url}/private.css">
      <link id="publicSheet" rel="stylesheet" crossorigin href="${assets.url}/public.css">
      <link id="wrong" rel="stylesheet" href="${assets.url}/plain.css">
      <p id="private"></p><p id="public"></p>
      <script>
        const sheet = id => document.getElementById(id).sheet;
        const width = id => getComputedStyle(document.getElementById(id)).width;
        window.read = () => {
          let denied = "";
          try { sheet("privateSheet").cssRules; } catch (error) { denied = error.name; }
          return JSON.stringify([width("private"), width("public"), denied,
            sheet("publicSheet").cssRules.length, sheet("wrong") === null]);
        };
      </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(page.url, { keepAlive: true });
    assert.deepEqual(JSON.parse((tab.context.globals!["read"] as () => string)()),
      ["36px", "48px", "SecurityError", 1, true]);
    assert.deepEqual(assets.seen.map(({ url, headers }) => [url, headers["sec-fetch-mode"]])
      .sort(([a], [b]) => String(a).localeCompare(String(b))), [
      ["/plain.css", "no-cors"], ["/private.css", "no-cors"], ["/public.css", "cors"],
    ]);
  } finally {
    tab.dispose();
    await Promise.all([close(page.server), close(assets.server)]);
  }
});

void test("late linked stylesheets preserve the applied result until the latest response commits", { timeout: 15000 }, async () => {
  const held = new Map<string, ServerResponse>();
  const { server, url, seen } = await serve((request, response) => {
    if (request.url === "/first.css" || request.url === "/slow.css" || request.url === "/removed.css") {
      held.set(request.url, response);
      return;
    }
    if (request.url === "/redirect.css") {
      response.writeHead(302, { location: "/styles/ready.css" }).end();
      return;
    }
    if (request.url === "/styles/ready.css") {
      response.writeHead(200, { "content-type": "text/css" }).end("#sample { width: 72px; background: rgb(9, 64, 96) }");
      return;
    }
    if (request.url === "/wrong.css") {
      response.writeHead(200, { "content-type": "text/plain" }).end("#sample { width: 200px }");
      return;
    }
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(HTML(`
      <style>body { margin: 0; width: 300px } #sample { height: 80px }</style>
      <div id="sample"></div>
      <script>
        const sample = document.getElementById("sample");
        const savedStyle = getComputedStyle(sample);
        const results = [];
        const link = document.createElement("link");
        link.rel = "stylesheet";
        link.referrerPolicy = "no-referrer";
        const note = event => results.push([event.type, new URL(link.href).pathname, savedStyle.width]);
        link.onload = note;
        link.onerror = note;
        window.loadSheet = href => { link.href = href; if (!link.isConnected) document.head.appendChild(link); };
        window.removeSheet = () => link.remove();
        window.moveSheet = () => document.body.appendChild(link);
        window.disabledSheet = value => { link.disabled = value; };
        window.inspectSheet = () => JSON.stringify({
          width: savedStyle.width, color: savedStyle.backgroundColor, rect: sample.getBoundingClientRect().width, results
        });
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { keepAlive: true, viewport: { width: 400, height: 320 } });
    const globals = tab.context.globals!;
    const loadSheet = globals["loadSheet"] as (url: string) => void;
    const removeSheet = globals["removeSheet"] as () => void;
    const moveSheet = globals["moveSheet"] as () => void;
    const disabledSheet = globals["disabledSheet"] as (value: boolean) => void;
    const inspect = (): { width: string; color: string; rect: number; results: string[][] } =>
      JSON.parse((globals["inspectSheet"] as () => string)()) as {
        width: string; color: string; rect: number; results: string[][];
      };
    const waitFor = async (condition: () => boolean): Promise<void> => {
      const until = performance.now() + 3000;
      while (!condition() && performance.now() < until) {
        await tab.pump(1, { settleMs: 0 });
        await delay(10);
      }
      assert.ok(condition(), JSON.stringify(inspect()));
    };
    const sendCss = (path: string, css: string): void => {
      held.get(path)!.writeHead(200, { "content-type": "text/css" }).end(css);
    };
    loadSheet("/first.css");
    await waitFor(() => held.has("/first.css"));
    assert.equal(inspect().width, "300px");
    sendCss("/first.css", "#sample { width: 64px; background: rgb(0, 128, 255) }");
    await waitFor(() => inspect().results.length === 1);
    loadSheet("/slow.css");
    await waitFor(() => held.has("/slow.css"));
    assert.equal(inspect().width, "64px");
    loadSheet("/redirect.css");
    await waitFor(() => inspect().results.length === 2);
    assert.deepEqual(inspect(), {
      width: "72px", color: "rgb(9, 64, 96)", rect: 72,
      results: [["load", "/first.css", "64px"], ["load", "/redirect.css", "72px"]],
    });
    sendCss("/slow.css", "#sample { width: 180px; background: red }");
    await waitFor(() => tab.network.events.some((event) => event.url.endsWith("/slow.css") && event.status === 200));
    await tab.pump(1, { settleMs: 0 });
    assert.equal(inspect().width, "72px");
    assert.equal(inspect().results.length, 2);
    const png = decodePng(tab.pngBytes!);
    assert.deepEqual([...png.data.slice((20 * png.width + 20) * 4, (20 * png.width + 20) * 4 + 4)], [9, 64, 96, 255],
      JSON.stringify({
        applied: tab.page?.stylesheetRevision, live: tab.page?.runtime?.linkedStylesheets?.revision(),
        pending: tab.page?.pumpPaintPending, damage: tab.page?.paintDamage, list: tab.page?.displayList.commands,
      }));
    moveSheet();
    assert.equal(inspect().width, "72px");
    disabledSheet(true);
    assert.equal(inspect().width, "300px");
    disabledSheet(false);
    assert.equal(inspect().width, "72px");
    loadSheet("/wrong.css");
    await waitFor(() => inspect().results.length === 3);
    assert.deepEqual(inspect().results[2], ["error", "/wrong.css", "300px"]);
    loadSheet("/removed.css");
    await waitFor(() => held.has("/removed.css"));
    removeSheet();
    sendCss("/removed.css", "#sample { width: 240px }");
    await waitFor(() => tab.network.events.some((event) => event.url.endsWith("/removed.css") && event.status === 200));
    await tab.pump(1, { settleMs: 0 });
    assert.equal(inspect().width, "300px");
    assert.equal(inspect().results.length, 3);
    assert.deepEqual(seen.slice(1).map(({ url }) => url), [
      "/first.css", "/slow.css", "/redirect.css", "/styles/ready.css", "/wrong.css", "/removed.css",
    ]);
    assert.ok(seen.slice(1).every(({ headers }) => headers["sec-fetch-dest"] === "style" && headers["referer"] === undefined));
  } finally {
    tab.dispose();
    server.closeAllConnections();
    await close(server);
  }
});

void test("an HTTP SVG image mask covers the element and its descendants at both device scales", async () => {
  const { server, url, seen } = await serve((request, response) => {
    if (request.url === "/coverage.svg") {
      response.writeHead(200, { "content-type": "image/svg+xml" }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 16 16"><path d="M2 2h12v12H2z"/></svg>',
      );
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(HTML(`
      <style>
        body { margin: 0; background: white; }
        #badge { margin: 8px; width: 48px; height: 42px; background: #243f30;
          mask: url("/coverage.svg") center / 24px 24px no-repeat; }
        #badge span { display: block; height: 20px; background: #d96a11; }
      </style>
      <div id="badge"><span></span></div>
      <script>
        window.maskClicks = 0;
        document.getElementById("badge").addEventListener("click", () => { window.maskClicks += 1; });
      </script>`));
  });
  try {
    for (const dpr of [1, 2]) {
      const before = seen.length;
      const tab = new TabSession();
      try {
        await tab.navigate(url, { viewport: { width: 800, height: 600, devicePixelRatio: dpr }, keepAlive: true });
        assert.ok(tab.pngBytes);
        const image = decodePng(tab.pngBytes);
        assert.equal(image.width, 800 * dpr);
        assert.equal(image.height, 600 * dpr);
        const sample = (x: number, y: number): number[] => {
          const index = (y * dpr * image.width + x * dpr) * 4;
          return [...image.data.subarray(index, index + 4)];
        };
        assert.deepEqual(sample(10, 10), [255, 255, 255, 255]);
        assert.deepEqual(sample(32, 23), [217, 106, 17, 255]);
        assert.deepEqual(sample(32, 35), [36, 63, 48, 255]);
        assert.equal(seen.slice(before).filter((request) => request.url === "/coverage.svg").length, 1);
        await tab.clickAt(10, 10);
        assert.equal(tab.context.globals?.["maskClicks"], 1);
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await close(server);
  }
});

void test("selector alternatives preserve cascade specificity and respond to sibling attributes", async () => {
  const { server, url } = await serve((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(HTML(`
      <style>
        :where(#sample, [data-mode]:not([data-mode=base])) { color: red; width: 90px; }
        main { color: green; }
        :is(#unused, .detail) { color: red; }
        .detail.active { color: blue; }
        #source:not([data-ready]) + :where(.marker, .notice) { display: none; }
      </style>
      <main id="sample" data-mode="available"><div id="source"></div>
      <p class="marker detail active">Ready</p></main>
      <script>
        window.inspectAlternatives = () => {
          const sample = document.getElementById("sample");
          const marker = document.querySelector(".marker");
          const before = getComputedStyle(marker).display;
          document.getElementById("source").setAttribute("data-ready", "");
          return [getComputedStyle(sample).color, getComputedStyle(sample).width,
            getComputedStyle(marker).color, before, getComputedStyle(marker).display].join("|");
        };
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { keepAlive: true });
    const inspect = tab.context.globals?.["inspectAlternatives"] as () => string;
    assert.equal(inspect(), "rgb(0, 128, 0)|90px|rgb(255, 0, 0)|none|block");
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("shared worker imports and fetch use the owning document HTTP session", async () => {
  const { server, url, seen } = await serve((request, response) => {
    switch (request.url) {
      case "/":
        response.writeHead(200, {
          "content-type": "text/html; charset=utf-8",
          "set-cookie": "worker_session=ready; Path=/; SameSite=Lax",
          "content-security-policy": "connect-src 'self'",
        }).end(HTML(`<script>
          const worker = new SharedWorker("/worker.js");
          worker.onerror = event => { window.workerResult = event.message; };
          worker.port.onmessage = event => { window.workerResult = event.data; };
        </script>`));
        return;
      case "/worker.js":
        response.writeHead(200, { "content-type": "text/javascript" }).end(
          `importScripts("/dependency.js");
           addEventListener("connect", async event => {
             const response = await fetch("./state.txt");
             event.source.postMessage(self.workerDependency + ":" + await response.text());
           });`,
        );
        return;
      case "/dependency.js":
        if (request.headers.cookie === "worker_session=ready") {
          response.writeHead(200, { "content-type": "text/javascript" }).end('self.workerDependency = "loaded";');
        } else response.writeHead(403).end();
        return;
      case "/state.txt":
        if (request.headers.cookie === "worker_session=ready") {
          response.writeHead(200, { "content-type": "text/plain" }).end("session");
        } else response.writeHead(403).end();
        return;
      default:
        response.writeHead(404).end();
    }
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { keepAlive: true });
    const deadline = performance.now() + 3000;
    while (tab.context.globals?.["workerResult"] === undefined && performance.now() < deadline) {
      await tab.pump(1, { settleMs: 10 });
    }
    assert.equal(tab.context.globals?.["workerResult"], "loaded:session");
    assert.deepEqual(seen.filter((request) => request.url === "/dependency.js").map((request) => request.headers["cookie"]),
      ["worker_session=ready"]);
    assert.deepEqual(seen.filter((request) => request.url === "/state.txt").map((request) => request.headers["cookie"]),
      ["worker_session=ready"]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("CSS string escapes reach generated glyphs and list shorthand resets inherited markers", async () => {
  const { server, url } = await serve((_request, response) => {
    response.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end(HTML(String.raw`
      <style>
        body { margin: 0; background: white; }
        .sample { position: absolute; top: 20px; width: 280px; font: 24px/30px system-ui; white-space: pre; }
        #escaped { left: 20px; }
        #literal { left: 340px; }
        #escaped::before { content: "\2605\20 \42 \"" "\1f642 " "\110000" "\d800" "X\
Y"; }
        ol { margin: 0; padding: 0; position: absolute; top: 85px; left: 45px; }
        #inventory { list-style-type: square; list-style-position: inside; list-style: none; }
        #check { list-style: none square; }
      </style>
      <div class="sample" id="escaped"></div><div class="sample" id="literal">★ B"🙂��XY</div>
      <ol id="inventory"><li id="entry">Stocked</li><li id="check">Reserved</li></ol>
      <script>
        const entry = document.getElementById("entry");
        const check = document.getElementById("check");
        const inventory = document.getElementById("inventory");
        const current = getComputedStyle(entry);
        const before = [current.listStyleType, current.listStylePosition];
        inventory.style.listStyle = "inside square";
        window.markerResult = JSON.stringify([
          ...before,
          inventory.style.listStyle, inventory.style.listStyleImage,
          current.listStyleType, current.listStylePosition,
          getComputedStyle(check).listStyleType, getComputedStyle(check).listStylePosition
        ]);
      </script>
    `));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 800, height: 600 }, keepAlive: true });
    assert.deepEqual(JSON.parse(String(tab.context.globals?.["markerResult"])),
      ["none", "outside", "inside square", "none", "square", "inside", "square", "outside"]);
    const page = tab.page;
    assert.ok(page !== null);
    const escaped = [...page.dom.nodes.values()].find((node) => node.attrs?.get("id") === "escaped");
    assert.ok(escaped !== undefined);
    assert.equal(page.paintStyleOf?.(escaped.id)["beforeContent"], '★ B"🙂��XY');
    const { data, width } = decodePng(tab.pngBytes!);
    let darkPixels = 0;
    for (let y = 20; y < 50; y += 1) {
      const left = (y * width + 20) * 4;
      const right = (y * width + 340) * 4;
      assert.deepEqual(data.subarray(left, left + 280 * 4), data.subarray(right, right + 280 * 4));
      for (let index = left; index < left + 280 * 4; index += 4) {
        if (data[index]! < 128) darkPixels += 1;
      }
    }
    assert.ok(darkPixels > 100);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("contextual colors resolve through CSSOM, inheritance and HTTP page painting", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`<style>
      body { margin: 0; }
      #theme { color: light-dark(red, #123456); color-scheme: dark; background-color: light-dark(white, currentColor); }
      #sample { width: 30px; height: 30px; color: #27613a; background-color: inherit; }
      #button { color: currentColor; color-scheme: only light; }
    </style><section id="theme"><div id="sample"></div><button id="button">Apply</button></section>
    <script>
      const theme = document.getElementById("theme");
      const sample = document.getElementById("sample");
      const button = document.getElementById("button");
      button.style.setProperty("--stroke", "currentColor");
      button.style.border = "2px outset light-dark(var(--stroke), white)";
      const style = getComputedStyle(button);
      const before = [style.color, style.borderTopColor, style.borderTopStyle, style.borderTopWidth, style.backgroundColor];
      button.style.setProperty("--stroke", "blue");
      button.style.backgroundColor = "light-dark(#ddeeff, black)";
      button.style.backgroundColor = "light-dark(red, invalid-color)";
      window.colors = JSON.stringify({
        theme: getComputedStyle(theme).color,
        sample: getComputedStyle(sample).backgroundColor,
        before,
        after: [style.borderTopColor, style.backgroundColor],
        supports: [CSS.supports("color", "light-dark(currentColor, white)"), CSS.supports("(color: light-dark(red, invalid-color))")]
      });
    </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 320, height: 240 }, keepAlive: true });
    assert.deepEqual(JSON.parse(String(tab.context.globals?.["colors"])), {
      theme: "rgb(18, 52, 86)",
      sample: "rgb(39, 97, 58)",
      before: ["rgb(18, 52, 86)", "rgb(18, 52, 86)", "outset", "2px", "rgb(239, 239, 239)"],
      after: ["rgb(0, 0, 255)", "rgb(221, 238, 255)"],
      supports: [true, false],
    });
    const image = decodePng(tab.pngBytes!);
    const offset = (10 * image.width + 10) * 4;
    assert.deepEqual([...image.data.subarray(offset, offset + 4)], [39, 97, 58, 255]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("button theme preserves CSSOM and yields to live author decoration", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`<style>
      body { margin: 0; background: #e0f2ff; }
      button { display: block; width: 100px; height: 40px; color: red; }
      #dark { color-scheme: dark; }
      #custom { border: 2px solid #009900; background: #ffddca; }
      #none { appearance: none; border: 2px solid blue; }
    </style>
    <button id="normal" type="button"><span>Label</span></button>
    <button id="dark" type="button">Dark</button>
    <button id="disabled" type="button" disabled>Disabled</button>
    <button id="custom" type="button">Custom</button>
    <button id="none" type="button">None</button>
    <script>
      const button = document.getElementById("normal");
      const style = getComputedStyle(button);
      window.buttonStyle = () => JSON.stringify([
        style.appearance, style.borderTopWidth, style.borderTopStyle,
        style.borderTopColor, style.backgroundColor,
      ]);
      window.applyBackground = () => button.style.backgroundColor = "#efefef";
      window.removeBackground = () => button.style.removeProperty("background-color");
      button.addEventListener("click", () => window.clicked = true);
    </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 180, height: 240, devicePixelRatio: 2 }, keepAlive: true });
    const globals = tab.context.globals!;
    const style = globals["buttonStyle"] as () => string;
    const originalStyle = ["auto", "2px", "outset", "rgb(0, 0, 0)", "rgb(239, 239, 239)"];
    assert.deepEqual(JSON.parse(style()), originalStyle);
    const pixel = (x: number, y: number): number[] => {
      const image = decodePng(tab.pngBytes!);
      const offset = (y * 2 * image.width + x * 2) * 4;
      return [...image.data.subarray(offset, offset + 3)];
    };
    assert.deepEqual(pixel(30, 0), [118, 118, 118]);
    assert.deepEqual(pixel(30, 1), [239, 239, 239]);
    assert.deepEqual(pixel(30, 40), [107, 107, 107]);
    assert.deepEqual(pixel(30, 83), [221, 231, 238]);
    assert.deepEqual(pixel(30, 120), [0, 153, 0]);
    assert.deepEqual(pixel(30, 123), [255, 221, 202]);
    assert.deepEqual(pixel(30, 160), [0, 0, 255]);

    (globals["applyBackground"] as () => void)();
    await tab.relayout();
    assert.deepEqual(JSON.parse(style()), originalStyle);
    assert.deepEqual(pixel(30, 1), [168, 168, 168]);
    assert.deepEqual(pixel(30, 39), [84, 84, 84]);
    (globals["removeBackground"] as () => void)();
    await tab.relayout();
    assert.deepEqual(pixel(30, 0), [118, 118, 118]);

    await tab.clickAt(50, 20);
    await tab.relayout();
    assert.equal(globals["clicked"], true);
    assert.deepEqual(pixel(30, 0), [79, 79, 79]);
    assert.deepEqual(pixel(30, 1), [229, 229, 229]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("line-height inherits lengths and multipliers through CSSOM and rendered lines", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`
      <style>
        html { font-size: 18px; }
        section { font-size: 20px; }
        section > div { font-size: 10px; }
        #lengths { line-height: 150%; }
        #numbers { line-height: 1.5; }
        #math { font: 16px/calc(125% + 2px) Arial; }
        #ratio { font-size: 20px; line-height: calc(1em / 10px); }
        #root-relative { line-height: 2rem; }
        #zero { line-height: calc(2px - 10px); }
        #fallback-rule { line-height: 24px; line-height: -1em; }
        #fractional-number { font-size: 30.1px; line-height: 1.3; }
        #fractional-number > small { font-size: 65%; line-height: 1; }
        #fractional-relative { font-size: 30.1px; line-height: 130%; }
        #fractional-length { font-size: 30.1px; line-height: 39.137px; }
        #fractional-basis { font-size: 30.12px; line-height: 1.8; }
        #repeating-height { font-size: 14px; line-height: 1.428571429; }
        #large-height { line-height: 1e50; }
      </style>
      <section id="lengths"><div id="length">字<span>Latin</span></div></section>
      <section id="numbers"><div id="number">Text</div></section>
      <div id="math">Text</div>
      <div id="ratio">Text</div>
      <div id="root-relative">Text</div>
      <div id="zero">Text</div>
      <div id="fallback-rule">Text</div>
      <div id="fractional-number">Text <small>Inline text</small></div>
      <div id="fractional-relative">Text</div>
      <div id="fractional-length">Text</div>
      <div id="fractional-basis">Text <span>Inline text</span></div>
      <div id="repeating-height">Text</div>
      <div id="large-height">Text</div>
      <script>
        window.measure = id => {
          const element = document.getElementById(id);
          return [getComputedStyle(element).lineHeight, element.getBoundingClientRect().height].join(",");
        };
        window.update = () => {
          const element = document.getElementById("length");
          const resolved = getComputedStyle(element);
          element.style.lineHeight = "2em";
          return resolved.getPropertyValue("line-height");
        };
        window.supportsHeight = value => CSS.supports("line-height", value);
        window.animateHeight = (id, value) => document.getElementById(id).animate(
          [{ lineHeight: "0" }, { lineHeight: value }], { duration: 0, fill: "forwards" }
        );
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 480, height: 320 }, keepAlive: true });
    const globals = tab.context.globals!;
    const measure = globals["measure"] as (id: string) => string;
    assert.deepEqual(["length", "number", "math", "ratio", "root-relative", "zero", "fallback-rule"].map(measure),
      ["30px,30", "15px,15", "22px,22", "40px,40", "36px,36", "0px,0", "24px,24"]);
    assert.deepEqual(["fractional-number", "fractional-relative", "fractional-length", "fractional-basis", "repeating-height"].map(measure),
      ["39.13px,39.109375", "39.13px,39.125", "39.137px,39.140625", "54.216px,54.21875", "20px,20"]);
    const largeHeight = Number(measure("large-height").split(",")[1]);
    assert.ok(Number.isFinite(largeHeight) && largeHeight > 0);
    const supports = globals["supportsHeight"] as (value: string) => boolean;
    assert.equal(supports("calc(1px + 2)"), false);
    assert.equal(supports("calc(1em / 10px)"), true);
    const update = globals["update"] as () => string;
    assert.equal(update(), "20px");
    assert.equal(measure("length"), "20px,20");
    const animateHeight = globals["animateHeight"] as (id: string, value: string) => unknown;
    animateHeight("length", "28px");
    animateHeight("math", "calc(2em + 4px)");
    await tab.pump(2, { settleMs: 80 });
    assert.equal(measure("length"), "28px,28");
    assert.equal(measure("math"), "36px,36");
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("forced HTML breaks shape line boxes and intrinsic sizing in all three document modes", async () => {
  const modes = new Map([
    ["/standard", "<!doctype html>"],
    ["/quirks", ""],
    ["/limited", '<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" "loose.dtd">'],
  ]);
  const { server, url } = await serve((request, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end((modes.get(request.url ?? "") ?? "<!doctype html>") + `
      <style>
        body { margin: 0; font: 20px/100px monospace; }
        span { line-height: 20px; }
        b { display: inline-block; height: 10px; }
      </style>
      <section id="short"><br style="line-height: 5px"></section>
      <section id="tall"><br style="line-height: 144px"><span>X</span></section>
      <section id="trailing"><span>X</span><br style="line-height: 144px"></section>
      <section id="between"><span>X</span><br><span style="line-height:40px">Y</span></section>
      <section id="preserved"><span style="white-space:pre-line">&#10;</span></section>
      <section><b id="fit"><b style="width:30px"></b><span><br></span><b style="width:45px"></b></b></section>
      <iframe id="blank"></iframe><iframe id="srcdoc" srcdoc="<p>Embedded</p>"></iframe>
      <script>
        const rect = id => document.getElementById(id).getBoundingClientRect();
        window.measure = () => JSON.stringify([
          document.compatMode,
          document.getElementById("blank").contentDocument.compatMode,
          document.getElementById("srcdoc").contentDocument.compatMode,
          ...["short", "tall", "trailing", "between", "preserved"].map(id => rect(id).height),
          rect("fit").width,
        ]);
        window.moveBreak = () => document.querySelector("#short br").style.lineHeight = "12px";
      </script>`);
  });
  const tab = new TabSession();
  try {
    for (const path of modes.keys()) {
      await tab.navigate(new URL(path, url).href, { viewport: { width: 640, height: 480 }, keepAlive: true });
      const globals = tab.context.globals!;
      const measure = () => JSON.parse((globals["measure"] as () => string)()) as (string | number)[];
      const mode = path === "/quirks" ? "BackCompat" : "CSS1Compat";
      const heights = path === "/standard" ? [100, 200, 100, 200, 100] : [5, 164, 20, 60, 20];
      assert.deepEqual(measure(), [mode, "BackCompat", "CSS1Compat", ...heights, 45]);
      (globals["moveBreak"] as () => void)();
      await tab.relayout();
      assert.equal(measure()[3], path === "/standard" ? 100 : 12);
    }
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("window named properties follow document mutations and yield to script globals", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`
      <h1 id="headingAlias">Heading</h1>
      <div id="declaredAlias"></div><div id="Array"></div><div id="toString"></div>
      <form name="formAlias"><input name="ignoredField"></form>
      <div id="sharedAlias" data-order="first"></div><img name="sharedAlias" data-order="second">
      <template><div id="templateAlias"></div></template>
      <div id="shadowHost"></div>
      <script>
        window.namedBeforeVar = declaredAlias.id;
        onload = () => {
          try {
            const heading = document.getElementById("headingAlias");
            let layer = window;
            while (layer && !Object.hasOwn(layer, "headingAlias")) layer = Object.getPrototypeOf(layer);
            const descriptor = Object.getOwnPropertyDescriptor(layer, "headingAlias");
            const nodes = sharedAlias;
            const order = () => Array.from(nodes, node => node.getAttribute("data-order")).join(",");
            const [first, second] = nodes;
            const checks = {
              heading: headingAlias === heading && window.headingAlias === heading &&
                "headingAlias" in window && !Object.hasOwn(window, "headingAlias"),
              descriptor: descriptor.value === heading && descriptor.writable && descriptor.configurable &&
                !descriptor.enumerable && !Reflect.ownKeys(layer).includes("headingAlias"),
              builtins: typeof Array === "function" && typeof window.toString === "function",
              form: formAlias === document.querySelector("form") && typeof ignoredField === "undefined",
              template: typeof templateAlias === "undefined",
              variable: declaredAlias === 17 && Object.hasOwn(window, "declaredAlias"),
              order: order() === "first,second",
            };
            window.headingAlias = 42;
            checks.assigned = headingAlias === 42 && Object.hasOwn(window, "headingAlias");
            delete window.headingAlias;
            checks.revealed = headingAlias === heading;
            document.body.insertBefore(second, first);
            checks.reordered = order() === "second,first";
            second.setAttribute("name", "renamedImage");
            checks.renamed = renamedImage === second && sharedAlias === first && order() === "first";
            first.remove();
            checks.removed = !("sharedAlias" in window) && nodes.length === 0;
            const late = document.createElement("div");
            late.id = "lateAlias";
            checks.detached = typeof lateAlias === "undefined";
            document.body.appendChild(late);
            checks.inserted = lateAlias === late;
            late.id = "updatedAlias";
            checks.updated = typeof lateAlias === "undefined" && updatedAlias === late;
            shadowHost.attachShadow({mode:"open"}).innerHTML = '<i id="hiddenAlias"></i>';
            checks.shadow = typeof hiddenAlias === "undefined";
            try { missingWindowIdentifier; } catch (error) { checks.missing = error instanceof ReferenceError; }
            window.namedResults = JSON.stringify(checks);
          } catch (error) {
            window.namedError = error.stack;
          }
        };
      </script>
      <script>var declaredAlias = 17;</script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 480, height: 320 }, keepAlive: true });
    assert.equal(tab.context.globals?.["namedBeforeVar"], "declaredAlias");
    assert.equal(tab.context.globals?.["namedError"], undefined);
    assert.deepEqual(JSON.parse(String(tab.context.globals?.["namedResults"])), {
      heading: true, descriptor: true, builtins: true, form: true, template: true, variable: true,
      order: true, assigned: true, revealed: true, reordered: true, renamed: true,
      removed: true, detached: true, inserted: true, updated: true, shadow: true, missing: true,
    });
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("innerText and outerText read rendered text and replace document nodes", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`
      <style>.hidden { display: none; } .upper { text-transform: uppercase; }</style>
      <div id="sample"><p>  Alpha <span> beta </span> <span class="hidden">ignored</span><span class="upper">gamma</span></p>
      <div>Delta<br>epsilon</div><pre>zeta  eta\n\ntheta</pre></div>
      <div id="hidden" class="hidden">   raw <span> text </span> </div>
      <table id="matrix"><tr><td>one</td><td>two</td></tr><tr><td>three</td><td>four</td></tr></table>
      <div id="replacement"><strong>old</strong></div>
      <div id="surround">before <span>old</span> after</div>
      <script>
        window.checkRenderedText = () => {
          const read = id => document.getElementById(id).innerText;
          const detached = document.createElement("div");
          detached.textContent = "  detached  ";
          const target = document.getElementById("replacement");
          const observer = new MutationObserver(() => {});
          observer.observe(target, { childList: true });
          target.innerText = "A\\r\\nB\\r\\n\\n<em>";
          const mutations = observer.takeRecords().map(record => [record.addedNodes.length, record.removedNodes.length]);
          const result = {
            rendered: read("sample"), hidden: read("hidden"), detached: detached.innerText, table: read("matrix"),
            html: target.innerHTML, text: target.innerText, mutations,
            nodes: Array.from(target.childNodes, node => node.nodeName),
          };
          const surround = document.getElementById("surround");
          result.outer = surround.outerText;
          surround.firstElementChild.outerText = "X\\rY";
          result.replaced = Array.from(surround.childNodes, node => node.nodeValue ?? node.nodeName);
          try { detached.outerText = "X"; } catch (error) { result.detachedError = error.name; }
          target.innerText = null;
          result.cleared = target.childNodes.length;
          target.innerText = undefined;
          result.undefinedText = target.textContent;
          return JSON.stringify(result);
        };
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 480, height: 320 }, keepAlive: true });
    const check = tab.context.globals?.["checkRenderedText"] as () => string;
    assert.deepEqual(JSON.parse(check()), {
      rendered: "Alpha beta GAMMA\n\nDelta\nepsilon\nzeta  eta\n\ntheta",
      hidden: "   raw  text  ", detached: "  detached  ", table: "one\ttwo\nthree\tfour",
      html: "A<br>B<br><br>&lt;em&gt;", text: "A\nB\n\n<em>", mutations: [[6, 1]],
      nodes: ["#text", "BR", "#text", "BR", "BR", "#text"], cleared: 0, undefinedText: "undefined",
      outer: "before old after", replaced: ["before X", "BR", "Y after"], detachedError: "NoModificationAllowedError",
    });
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("nested responsive calc resolves through positioned, block, and flex sizing", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`
      <style>
        body { margin: 0; }
        #fill { position: absolute; height: CALC(CaLc(100%)); }
        #empty { height: 0; }
        #empty > div { height: calc(100% + 4px); }
        #row { display: flex; flex-wrap: wrap; width: 401px; font-size: 15px; }
        #row > b { flex-basis: calc((100% - 4.5em) / 4); height: 50px; }
        #row > b:nth-child(odd) { flex-basis: auto; width: calc((100% - 4.5em) / 4); }
        #row > b:not(:last-child) { margin-right: 1.5em; }
      </style>
      <div id="fill"></div><div id="empty"><div>Content</div></div>
      <div id="row"><b></b><b></b><b></b><b></b></div>
      <script>
        const row = document.getElementById("row");
        const rect = element => element.getBoundingClientRect();
        window.measureCalc = () => JSON.stringify([
          rect(document.getElementById("fill")).height,
          rect(document.getElementById("empty").firstElementChild).height,
          rect(row).height,
          Array.from(row.children, child => rect(child).width),
        ]);
        window.changeFont = () => { row.style.fontSize = "20px"; };
        window.changeWidth = () => {
          const fill = document.getElementById("fill");
          fill.style.width = "calc((1em + 10px) * 2)";
          return JSON.stringify([fill.style.width, rect(fill).width]);
        };
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 800, height: 320 }, keepAlive: true });
    const globals = tab.context.globals!;
    const measure = globals["measureCalc"] as () => string;
    assert.deepEqual(JSON.parse(measure()), [320, 4, 50, Array(4).fill(83.375)]);
    (globals["changeFont"] as () => void)();
    await tab.pump(1);
    assert.deepEqual(JSON.parse(measure()), [320, 4, 50, Array(4).fill(77.75)]);
    const changeWidth = globals["changeWidth"] as () => string;
    assert.deepEqual(JSON.parse(changeWidth()), ["calc((1em + 10px) * 2)", 52]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("inline boxes share their painted baselines and export the last visible line", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(req.url === "/next" ? HTML("<h1>Next</h1>") : HTML(`
      <style>
        body { margin: 0; font: 20px/30px Arial, sans-serif; }
        .atom, .mark { display: inline-block; }
        .multi { white-space: pre; }
        .clip { overflow: hidden; }
        .small { font: 10px/40px Arial, sans-serif; }
        .large { font: 40px/40px Arial, sans-serif; }
      </style>
      <div id="plain"><span class="atom" id="plain-atom">Home</span><b class="mark" id="plain-mark"></b></div>
      <div id="wrapped"><span class="atom" id="wrapped-atom"><a id="link" href="/next">Home</a></span><b class="mark" id="wrapped-mark"></b></div>
      <div id="multi"><span class="atom multi" id="multi-atom"><span>Home\nHome</span></span><b class="mark" id="multi-mark"></b></div>
      <div id="clip"><span class="atom multi clip" id="clip-atom"><span>Home\nHome</span></span><b class="mark" id="clip-mark"></b></div>
      <div id="small" class="small">Home<b class="mark" id="small-mark"></b></div>
      <div id="large" class="large">Home<b class="mark" id="large-mark"></b></div>
      <div id="mix"><span class="small" id="small-text">Home</span><span class="large">Home</span><b class="mark" id="mix-mark"></b></div>
      <script>
        window.measure = id => {
          const { x, y, width, height } = document.getElementById(id).getBoundingClientRect();
          return JSON.stringify({ x, y, width, height });
        };
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 480, height: 400 }, keepAlive: true });
    const measure = tab.context.globals?.["measure"] as (id: string) => string;
    const rect = (id: string) => JSON.parse(measure(id)) as { x: number; y: number; width: number; height: number };
    const baseline = (id: string): number => rect(id + "-mark").y - rect(id).y;
    const near = (actual: number, expected: number): void => {
      assert.ok(Math.abs(actual - expected) < 1e-6, `expected ${expected}, got ${actual}`);
    };
    near(rect("plain").height, 30);
    near(rect("wrapped").height, 30);
    near(rect("wrapped-atom").y, rect("wrapped").y);
    near(baseline("wrapped"), baseline("plain"));

    near(rect("multi").height, 60);
    near(baseline("multi"), 30 + baseline("plain"));
    near(rect("clip-mark").y, rect("clip-atom").y + rect("clip-atom").height);
    near(rect("clip").height, 90 - baseline("plain"));

    const below = (id: string): number => rect(id).height - baseline(id);
    near(baseline("mix"), Math.max(baseline("plain"), baseline("small"), baseline("large")));
    near(below("mix"), Math.max(below("plain"), below("small"), below("large")));
    assert.ok(rect("small-text").height < rect("mix").height);

    const link = rect("link");
    const result = await tab.clickAt(link.x + link.width / 2, link.y + link.height / 2);
    assert.equal(result.hit.href, "/next");
    assert.equal(result.navigated, true);
    assert.equal(seen.filter((request) => request.url === "/next").length, 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("page scripts and media queries follow the same live viewport as the raster", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`
      <style>#sample { width: 30px } @media (resolution: 2dppx) { #sample { width: 60px } }</style>
      <div id="sample">sample</div>
      <script>
        window.readViewport = () => JSON.stringify([
          innerWidth, innerHeight, devicePixelRatio,
          matchMedia("(resolution: 2dppx)").matches,
          document.getElementById("sample").getBoundingClientRect().width
        ]);
        window.bootViewport = window.readViewport();
      </script>
      <script type="module">window.moduleViewport = window.readViewport();</script>
    `));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 320, height: 240, devicePixelRatio: 2 }, keepAlive: true });
    const window = tab.context.globals!;
    const initial = "[320,240,2,true,60]";
    assert.equal(window["bootViewport"], initial);
    if (isEsmSupported()) assert.equal(window["moduleViewport"], initial);
    assert.equal(decodePng(tab.pngBytes!).width, 640);
    await tab.applyViewport({ width: 320, height: 240, devicePixelRatio: 1 });
    assert.equal((window["readViewport"] as () => string)(), "[320,240,1,false,30]");
    assert.equal(decodePng(tab.pngBytes!).width, 320);
    await tab.applyViewport({ width: 321, height: 241 });
    assert.equal((window["readViewport"] as () => string)(), "[321,241,1,false,30]");
    assert.equal(decodePng(tab.pngBytes!).width, 321);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("collapsed table borders share layout and painted edges across spans and mutations", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(req.url === "/next" ? HTML("<p>Next</p>") : HTML(`
      <style>
        body { margin: 0; background: white; }
        table { width: 140px; table-layout: fixed; border-collapse: collapse; }
        th, td { border: 1px solid black; padding: 3px; }
        #left { border-right: 6px solid red; font-weight: normal; }
        #right { border-left: 2px solid blue; }
        a, i { display: block; width: 12px; height: 16px; }
      </style>
      <table id="table">
        <tr><th id="left"><a id="link" href="/next"></a></th><td id="right"><i id="marker"></i></td></tr>
        <tr id="second"><td colspan="2"><i></i></td></tr>
      </table>
      <script>
        window.rect = id => JSON.stringify(document.getElementById(id).getBoundingClientRect());
        window.weight = () => getComputedStyle(document.getElementById("left")).fontWeight;
        window.changeColor = () => document.getElementById("left").style.borderRightColor = "green";
        window.hideShared = () => document.getElementById("right").style.borderLeftStyle = "hidden";
        window.hideRow = () => document.getElementById("second").style.display = "none";
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 240, height: 180, devicePixelRatio: 2 }, keepAlive: true });
    const globals = tab.context.globals!;
    const measure = globals["rect"] as (id: string) => string;
    const rect = (id: string) => JSON.parse(measure(id)) as { x: number; y: number; width: number; height: number };
    const pixel = (x: number, y: number): number[] => {
      const image = decodePng(tab.pngBytes!);
      const offset = (y * 2 * image.width + x * 2) * 4;
      return [...image.data.subarray(offset, offset + 4)];
    };
    assert.equal(rect("table").height, 47);
    assert.equal((globals["weight"] as () => string)(), "400");
    assert.equal(rect("left").x + rect("left").width, rect("right").x);
    assert.equal(rect("marker").x - rect("right").x, 6);
    assert.deepEqual(pixel(70, 10), [255, 0, 0, 255]);
    assert.deepEqual(pixel(70, 34), [255, 255, 255, 255]);

    (globals["changeColor"] as () => void)();
    await tab.relayout();
    assert.deepEqual(pixel(70, 10), [0, 128, 0, 255]);
    (globals["hideShared"] as () => void)();
    await tab.relayout();
    assert.equal(rect("marker").x - rect("right").x, 3);
    assert.deepEqual(pixel(70, 10), [255, 255, 255, 255]);
    (globals["hideRow"] as () => void)();
    await tab.relayout();
    assert.equal(rect("table").height, 24);
    assert.deepEqual(pixel(70, 46), [255, 255, 255, 255]);

    const link = rect("link");
    const clicked = await tab.clickAt(link.x + 1, link.y + 1);
    assert.equal(clicked.hit.href, "/next");
    assert.equal(clicked.navigated, true);
    assert.equal(seen.filter((request) => request.url === "/next").length, 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("generated boxes clear floats, retain their styles and route hits to their element", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(req.url === "/travel" ? HTML("<h1>Travel</h1>") : HTML(`
      <style>
        body { margin: 0; }
        #row { width: 160px; --space: " "; }
        .clearfix::before, .clearfix::after { display: table; content: var(--space); }
        .clearfix::after { clear: both; }
        #category { display: block; position: relative; float: left; width: 50px; height: 40px; }
        #category::after { content: ""; position: absolute; top: 5px; left: 110px; width: 28px; height: 20px; background: red; }
        #category::before { content: ""; position: absolute; top: 30px; left: 110px; width: 28px; height: 20px; background: orange; pointer-events: none; }
        #side { float: right; width: 40px; height: 72px; background: blue; }
        #tail { height: 12px; background: green; }
      </style>
      <div id="row" class="clearfix"><a id="category" href="/travel">Travel</a><div id="side"></div></div>
      <div id="tail"></div>
      <script>
        window.geometry = () => [
          document.getElementById("row").getBoundingClientRect().height,
          document.getElementById("tail").getBoundingClientRect().y,
          document.getElementById("category").getBoundingClientRect().width,
          document.getElementById("row").children.length,
        ].join(",");
        window.useClear = enabled => {
          document.getElementById("row").classList.toggle("clearfix", enabled);
          return window.geometry();
        };
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 240, height: 180 }, keepAlive: true });
    const globals = tab.context.globals!;
    const geometry = globals["geometry"] as () => string;
    const useClear = globals["useClear"] as (enabled: boolean) => string;
    assert.equal(geometry(), "72,72,50,2");
    assert.equal(useClear(false), "0,0,50,2");
    assert.equal(useClear(true), "72,72,50,2");
    const image = decodePng(tab.pngBytes!);
    const sample = (10 * image.width + 125) * 4;
    assert.deepEqual([...image.data.subarray(sample, sample + 4)], [255, 0, 0, 255]);
    const passthrough = (35 * image.width + 125) * 4;
    assert.deepEqual([...image.data.subarray(passthrough, passthrough + 4)], [255, 165, 0, 255]);
    assert.equal(tab.hitTestAt(125, 35).href, null);
    const result = await tab.clickAt(125, 10);
    assert.equal(result.hit.tag, "a");
    assert.equal(result.hit.href, "/travel");
    assert.equal(result.navigated, true);
    assert.equal(seen.filter((request) => request.url === "/travel").length, 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("percentage floats size against their containing block and preserve link activation", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(req.url === "/travel" ? HTML("<h1>Travel</h1>") : HTML(`
      <style>
        body { margin: 0; }
        #columns { width: 400px; height: 80px; }
        aside, main { float: left; height: 60px; }
        aside { width: 25%; }
        main { width: calc(75% - 12px); }
        a { display: block; height: 28px; }
      </style>
      <div id="columns"><aside><a href="/travel">Travel</a></aside><main>Books</main></div>
      <script>
        window.widths = () => [document.querySelector("aside"), document.querySelector("main")]
          .flatMap(element => { const { x, width } = element.getBoundingClientRect(); return [x, width]; }).join(",");
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 480, height: 320 }, keepAlive: true });
    const widths = tab.context.globals?.["widths"] as () => string;
    assert.equal(widths(), "0,100,100,288");
    const result = await tab.clickAt(45, 10);
    assert.equal(result.hit.href, "/travel");
    assert.equal(result.navigated, true);
    assert.equal(new URL(tab.url).pathname, "/travel");
    assert.equal(seen.filter((request) => request.url === "/travel").length, 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("inline shadow hosts wrap atomic controls in the parent line and keep their hit targets", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`<title>Controls</title><style>body { width: 112px; margin: 20px; }</style>
      <control-pair id="host"></control-pair>
      <script>
        const host = document.getElementById("host");
        const root = host.attachShadow({ mode: "open" });
        const style = "width:72px;height:24px;border:0;padding:0";
        root.innerHTML = '<span id="wrapper"><button id="first" style="' + style + '"></button><button id="second" style="' + style + '"></button></span>';
        window.measure = () => JSON.stringify([host, ...root.querySelectorAll("[id]")].map(element => {
          const { x, y, width, height } = element.getBoundingClientRect();
          return { x, y, width, height };
        }));
        root.addEventListener("click", event => { window.clicked = event.target.id; });
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 320, height: 240 }, keepAlive: true });
    const measure = tab.context.globals?.["measure"] as () => string;
    type Rect = { x: number; y: number; width: number; height: number };
    const [host, wrapper, first, second] = JSON.parse(measure()) as [Rect, Rect, Rect, Rect];
    assert.equal(first.x, 20);
    assert.equal(second.x, first.x);
    assert.ok(second.y >= first.y + first.height);
    assert.equal(first.width, 72);
    assert.equal(second.width, 72);
    assert.deepEqual(host, wrapper);
    assert.equal(host.width, first.width);
    assert.ok(host.height > first.height);
    const page = tab.page!;
    for (const id of ["host", "wrapper"]) {
      const node = [...page.dom.nodes.values()].find((node) => node.attrs?.get("id") === id)!;
      assert.equal([...page.fragmentTree.fragments.values()].filter((fragment) => fragment.node === node.id).length, 1);
    }
    assert.equal((await tab.clickAt(21, first.y + 1)).hit.tag, "button");
    assert.equal(tab.context.globals?.["clicked"], "first");
    assert.equal((await tab.clickAt(21, second.y + 1)).hit.tag, "button");
    assert.equal(tab.context.globals?.["clicked"], "second");
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("inline continuations share viewport geometry, painted borders and click targets", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`<style>
      body { margin: 0; }
      #lines { margin: 16px; width: 180px; font: 20px/48px monospace; background: white; transform: translate(4px, 5px); }
      #link { border: 2px solid red; padding: 2px 4px; background: gold; color: black; text-decoration: none; }
    </style><div id="lines">X <a id="link" href="/target">A B C D E F G H I J K L</a></div>
    <script>
      const link = document.getElementById("link");
      const selected = document.createRange();
      selected.selectNode(link);
      const coords = r => [r.x, r.y, r.width, r.height];
      window.measure = () => JSON.stringify({
        bounds: coords(link.getBoundingClientRect()), pieces: Array.from(link.getClientRects(), coords),
        selected: Array.from(selected.getClientRects(), coords),
      });
      window.hits = [];
      document.addEventListener("click", event => {
        event.preventDefault();
        window.hits.push([event.target.id, event.isTrusted]);
      });
    </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 320, height: 240 }, keepAlive: true });
    const globals = tab.context.globals!;
    const measure = globals["measure"] as () => string;
    type Box = [x: number, y: number, width: number, height: number];
    const { bounds, pieces, selected } = JSON.parse(measure()) as { bounds: Box; pieces: Box[]; selected: Box[] };
    assert.ok(pieces.length >= 2);
    assert.deepEqual(selected.slice(0, pieces.length), pieces);
    const x = Math.min(...pieces.map(rect => rect[0]));
    const y = pieces[0]![1];
    const right = Math.max(...pieces.map(rect => rect[0] + rect[2]));
    const last = pieces.at(-1)!;
    assert.deepEqual(bounds, [x, y, right - x, last[1] + last[3] - y]);
    const [first, second] = pieces;
    const xFirst = Math.floor(first![0] + first![2] / 2);
    const xSecond = Math.floor(second![0] + second![2] / 2);
    const gap = Math.floor((first![1] + first![3] + second![1]) / 2);
    const image = decodePng(tab.pngBytes!);
    const pixel = (px: number, py: number) => Array.from(image.data.slice((py * image.width + px) * 4, (py * image.width + px) * 4 + 4));
    assert.deepEqual(pixel(xFirst, Math.ceil(first![1])), [255, 0, 0, 255]);
    assert.deepEqual(pixel(xSecond, Math.ceil(second![1])), [255, 0, 0, 255]);
    assert.deepEqual(pixel(xSecond, gap), [255, 255, 255, 255]);
    await tab.clickAt(xFirst, first![1] + first![3] / 2);
    await tab.clickAt(xSecond, gap);
    await tab.clickAt(xSecond, second![1] + second![3] / 2);
    assert.equal(JSON.stringify(globals["hits"]), '[["link",true],["lines",true],["link",true]]');
    assert.equal(tab.url, new URL(url).href);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("a block inside an inline splits its borders and preserves decorated empty lines", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`<style>
      body { margin: 0; }
      main { width: 300px; font: 16px/28px Arial; background: white; }
      #frame { border: 2px solid red; padding-inline: 4px; background: gold; }
      #block { width: 120px; height: 50px; background: skyblue; }
      p { margin: 0; }
    </style><main><span id="frame" title="Details"><div id="block"></div></span><p id="below">Below</p></main>
    <script>
      const frame = document.getElementById("frame");
      window.startsWithTitle = frame.title;
      frame.title = "Changed";
      const measure = rect => [rect.x, rect.y, rect.width, rect.height];
      window.measure = () => JSON.stringify({ title: frame.getAttribute("title"),
        pieces: Array.from(frame.getClientRects(), measure),
        block: measure(document.getElementById("block").getBoundingClientRect()),
        below: measure(document.getElementById("below").getBoundingClientRect()),
      });
      window.hits = [];
      document.addEventListener("click", e => window.hits.push([e.target.id, e.isTrusted]));
    </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 340, height: 160 }, keepAlive: true });
    const globals = tab.context.globals!;
    const measure = globals["measure"] as () => string;
    const result = JSON.parse(measure()) as { title: string; pieces: number[][]; block: number[]; below: number[] };
    assert.equal(globals["startsWithTitle"], "Details");
    assert.equal(result.title, "Changed");
    assert.equal(result.pieces.length, 3);
    assert.deepEqual(result.pieces.map(piece => piece[2]), [6, 300, 6]);
    assert.deepEqual(result.pieces[1], [0, 28, 300, 50]);
    assert.deepEqual(result.block, [0, 28, 120, 50]);
    assert.deepEqual(result.below, [0, 106, 300, 28]);
    const image = decodePng(tab.pngBytes!);
    const pixel = (x: number, y: number) => Array.from(image.data.slice((y * image.width + x) * 4, (y * image.width + x) * 4 + 4));
    assert.deepEqual(pixel(200, 48), [255, 255, 255, 255]);
    await tab.clickAt(20, 48);
    await tab.clickAt(200, 48);
    assert.equal(JSON.stringify(globals["hits"]), '[["block",true],["frame",true]]');
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("live computed style and delegated document events match the rendered controls", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`<title>before</title><style>
      body { margin: 0; }
      button { display: block; width: 100px; height: 60px; font-size: 24px; }
      button.changed { font-size: 30px; }
    </style><button type="button">Apply</button>
    <script>
      const button = document.querySelector("button");
      const style = getComputedStyle(button);
      const before = style.getPropertyValue("font-size");
      document.addEventListener("click", (event) => {
        event.target.className = "changed";
        document.title = [before, style.getPropertyValue("font-size"), event.target.tagName].join("/");
      }, { once: true });
    </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 320, height: 240 }, keepAlive: true });
    await tab.clickAt(50, 30);
    await tab.pump(1);
    assert.equal(tab.title, "24px/30px/BUTTON");
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("missing and invalid HTTP images each fire one error and finish loading", async () => {
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/missing.png") {
      res.writeHead(404).end();
      return;
    }
    if (req.url === "/invalid.png") {
      res.writeHead(200, { "content-type": "image/png" }).end("invalid image");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(`<title>waiting</title>
      <img id="missing" src="/missing.png" width="50" height="50">
      <img id="invalid" src="/invalid.png" width="50" height="50">
      <script>
        const errors = [];
        for (const img of document.querySelectorAll("img")) img.addEventListener("error", () => {
          errors.push([img.id, img.complete, img.naturalWidth].join(":"));
          document.title = errors.sort().join(",");
        });
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 320, height: 240 }, keepAlive: true });
    await tab.pump(1);
    await tab.relayout();
    await tab.pump(1);
    assert.equal(tab.title, "invalid:true:0,missing:true:0");
    assert.ok(seen.some((entry) => entry.url === "/missing.png"));
    assert.ok(seen.some((entry) => entry.url === "/invalid.png"));
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("HTTP XHTML paints packed PNGs with CSS sizing, relative placement and live image metrics", async () => {
  const indexed = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAMAAAACAQMAAACnuvRZAAAABlBMVEUAAP//pQAWisN/AAAAAnRSTlP/AOW3MEoAAAAMSURBVHicY3BgWAAAAWQA4ZE63ywAAAAASUVORK5CYII=", "base64");
  const { server, url } = await serve((req, res) => {
    if (req.url === "/indexed.png") {
      res.writeHead(200, { "content-type": "image/png" }).end(indexed);
      return;
    }
    res.writeHead(200, { "content-type": "application/xhtml+xml; charset=utf-8" }).end(
      `<html xmlns="http://www.w3.org/1999/xhtml"><head><title>pending</title>
      <style><![CDATA[
        body { margin: 0; background: white }
        #sample { width: 30px; height: auto; position: relative; left: 10%; top: 4px; vertical-align: top; image-rendering: pixelated }
        #intrinsic { width: auto; height: auto }
      ]]></style></head><body>
      <div><img id="sample" width="40" height="20" src="/indexed.png" /></div>
      <div><img id="intrinsic" width="80" height="80" src="/indexed.png" /></div>
      <script><![CDATA[
        const sample = document.getElementById("sample");
        const intrinsic = document.getElementById("intrinsic");
        if (1 < 2 && document.contentType === "application/xhtml+xml") {
          sample.addEventListener("click", () => {
            const rect = sample.getBoundingClientRect();
            const raw = intrinsic.getBoundingClientRect();
            document.title = [sample.naturalWidth, sample.naturalHeight, rect.x, rect.y,
              rect.width, rect.height, raw.width, raw.height].join(":");
          });
        }
      ]]></script></body></html>`,
    );
  });
  try {
    for (const dpr of [1, 2]) {
      const tab = new TabSession();
      try {
        await tab.navigate(url, { viewport: { width: 240, height: 200, devicePixelRatio: dpr }, keepAlive: true });
        await tab.pump(1);
        assert.ok(tab.page !== null);
        const { data, width } = decodePng(tab.page.pngBytes);
        const pixel = (x: number, y: number): number[] => {
          const offset = (y * dpr * width + x * dpr) * 4;
          return [...data.subarray(offset, offset + 4)];
        };
        assert.deepEqual(pixel(25, 5), [0, 0, 255, 255]);
        assert.deepEqual(pixel(39, 5), [255, 255, 255, 255]);
        assert.deepEqual(pixel(3, 5), [255, 255, 255, 255]);
        const click = await tab.clickAt(25, 5);
        assert.equal(click.hit.tag, "img");
        await tab.relayout();
        assert.equal(tab.title, "3:2:24:4:30:20:3:2");
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await close(server);
  }
});

void test("XHTML body load handlers run on the window and mutate a collapsed border", async () => {
  const { server, url } = await serve((req, res) => {
    res.setHeader("content-type", "application/xhtml+xml; charset=utf-8");
    res.end(`<html xmlns="http://www.w3.org/1999/xhtml"><head>
      <style><![CDATA[
        table { border-collapse: collapse; }
        td { border-width: 4.95px 0.6px 0.2rem 4px; border-style: solid dashed dotted double; border-color: green; }
      ]]></style></head><body onload="update.call(this, event, 'attribute')">
      <table><tr><td id="cell">Text</td></tr></table>
      <script><![CDATA[
        function update(event, source) {
          const cell = document.getElementById("cell");
          const style = getComputedStyle(cell);
          const sides = [style.borderTopStyle, style.borderRightStyle, style.borderBottomStyle, style.borderLeftStyle];
          const widths = [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth];
          cell.style.borderColor = "yellow";
          window.loadResult = JSON.stringify({source, sides, widths, color: getComputedStyle(cell).borderTopColor,
            reflected: window.onload === document.body.onload,
            dispatched: this === window && event instanceof Event && event.isTrusted && event.target === document &&
              event.currentTarget === window && event.eventPhase === Event.AT_TARGET});
        }
        ${req.url === "/property" ? "window.onload = event => update.call(window, event, 'property');" : ""}
        document.body.addEventListener("load", () => { window.bodyListenerCount = (window.bodyListenerCount || 0) + 1; });
      ]]></script></body></html>`);
  });
  try {
    for (const [path, source] of [["/", "attribute"], ["/property", "property"]] as const) {
      const tab = new TabSession();
      try {
        await tab.navigate(new URL(path, url).href, { viewport: { width: 240, height: 180 }, keepAlive: true });
        const globals = tab.context.globals!;
        assert.deepEqual(JSON.parse(String(globals["loadResult"])), {
          source, sides: ["solid", "dashed", "dotted", "double"], widths: ["4px", "1px", "3px", "4px"],
          color: "rgb(255, 255, 0)",
          reflected: true, dispatched: true,
        });
        assert.equal(globals["bodyListenerCount"], undefined);
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await close(server);
  }
});

void test("adjacent CSS table cells share an anonymous row without changing the document", async () => {
  const { server, url } = await serve((_req, res) => {
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`
      <style>
        body { margin: 0; }
        .cell { display: table-cell; padding: 0; }
        .inside { width: 36px; height: 22px; }
        .following { width: 54px; height: 30px; position: relative; }
        .marker { position: absolute; left: 4px; top: 7px; width: 5px; height: 5px; }
      </style>
      <main id="host"><div id="first" class="cell"><div class="inside"></div></div>
      <div style="display:none"></div><div id="second" class="cell"><div class="following"><span class="marker"></span></div></div></main>
      <div id="after"></div>
      <script>
        window.measureAnonymousTable = () => JSON.stringify({
          boxes: ["#first", "#second", ".marker", "#after"].map(selector => {
            const {x,y,width,height} = document.querySelector(selector).getBoundingClientRect();
            return [x,y,width,height];
          }),
          children: Array.from(document.getElementById("host").children, node => node.id),
        });
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 240, height: 180 }, keepAlive: true });
    const measure = tab.context.globals?.["measureAnonymousTable"] as () => string;
    assert.deepEqual(JSON.parse(measure()), {
      boxes: [[0, 0, 36, 30], [36, 0, 54, 30], [40, 7, 5, 5], [0, 30, 240, 0]],
      children: ["first", "", "second"],
    });
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("fractional image boxes use linear sampling and repaint inherited pixelation at both DPRs", async () => {
  const png = encodePng({ width: 2, height: 1, data: new Uint8Array([255, 0, 0, 255, 0, 0, 255, 255]) });
  const { server, url } = await serve((req, res) => {
    if (req.url === "/stripes.png") {
      res.writeHead(200, { "content-type": "image/png" }).end(png);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(`
      <title>auto</title><style>
        img { position:absolute; left:6.375px; top:8.375px; width:8.625px; height:10px }
        .sharp { image-rendering: pixelated }
      </style>
      <div id="box"><img id="photo" src="/stripes.png"></div>
      <script>
        const photo = document.getElementById("photo");
        photo.addEventListener("click", () => {
          document.getElementById("box").className = "sharp";
          const rect = photo.getBoundingClientRect();
          document.title = rect.x + ":" + rect.width + ":" + getComputedStyle(photo).imageRendering;
        });
      </script>`));
  });
  try {
    for (const dpr of [1, 2]) {
      const tab = new TabSession();
      try {
        await tab.navigate(url, { viewport: { width: 240, height: 200, devicePixelRatio: dpr }, keepAlive: true });
        await tab.pump(1);
        const pixel = (x: number, y: number): number[] => {
          assert.ok(tab.page !== null);
          const { data, width } = decodePng(tab.page.pngBytes);
          const offset = (y * dpr * width + x * dpr) * 4;
          return [...data.subarray(offset, offset + 4)];
        };
        assert.deepEqual(pixel(5, 9), [255, 255, 255, 255]);
        assert.deepEqual(pixel(6, 9), [255, 0, 0, 255]);
        const blended = dpr === 1 ? [128, 0, 128, 255] : [141, 0, 114, 255];
        assert.ok(pixel(10, 9).every((channel, index) => Math.abs(channel - blended[index]!) <= 1));
        assert.equal((await tab.clickAt(7, 9)).hit.tag, "img");
        await tab.relayout();
        assert.equal(tab.title, "6.375:8.625:pixelated");
        assert.deepEqual(pixel(10, 9), [255, 0, 0, 255]);
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await close(server);
  }
});

void test("HTTP border-image loads its source and applies widths and outset without changing layout", async () => {
  const pixels = new Uint8Array(6 * 6 * 4);
  for (let y = 0; y < 6; y += 1) {
    for (let x = 0; x < 6; x += 1) {
      pixels.set(x < 2 && y < 2 ? [255, 0, 0, 255] : [0, 0, 255, 255], (y * 6 + x) * 4);
    }
  }
  const png = encodePng({ width: 6, height: 6, data: pixels });
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/border.png") {
      res.writeHead(200, { "content-type": "image/png" }).end(png);
      return;
    }
    if (req.url === "/blocked") res.setHeader("content-security-policy", "img-src 'none'");
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(`
      <title>valid</title><style>
        #frame { position: absolute; left: 40px; top: 40px; width: 20px; height: 20px;
          border: 2px solid black; border-image: url("/border.png") 2 / 10px / 1 }
      </style>
      <div id="frame"></div>
      <script>
        const rect = document.getElementById("frame").getBoundingClientRect();
        document.title = [rect.x, rect.y, rect.width, rect.height].join(":");
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 240, height: 200 }, keepAlive: true });
    await tab.pump(1);
    const pixel = (x: number, y: number): number[] => {
      assert.ok(tab.page !== null);
      const { data, width } = decodePng(tab.page.pngBytes);
      const offset = (y * width + x) * 4;
      return [...data.subarray(offset, offset + 4)];
    };
    assert.equal(tab.title, "40:40:24:24");
    assert.deepEqual(pixel(38, 38), [255, 0, 0, 255]);
    assert.deepEqual(pixel(45, 45), [255, 0, 0, 255]);
    assert.deepEqual(pixel(50, 50), [255, 255, 255, 255]);
    const served = seen.filter(({ url }) => url === "/border.png").length;
    assert.ok(served > 0);
    await tab.navigate(url + "/blocked", { keepAlive: true });
    await tab.pump(1);
    assert.deepEqual(pixel(40, 40), [0, 0, 0, 255]);
    assert.equal(seen.filter(({ url }) => url === "/border.png").length, served);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("HTTP APNG advances visible frames through the page render loop", async () => {
  const apng = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAACAAAAAQAAAAAAAAAAAAoAZAAAzLBhQgAAAA5JREFUeJxj+M/A8B+EARH3A/3jxfXvAAAAGmZjVEwAAAABAAAAAgAAAAEAAAAAAAAAAAAZAGQAAHCDZsQAAAASZmRBVAAAAAJ4nGNgYPj/H4QBDfsD/a6UELEAAAAASUVORK5CYII=", "base64");
  const { server, url } = await serve((req, res) => {
    if (req.url === "/animated.png") {
      res.writeHead(200, { "content-type": "image/png" }).end(apng);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(
      '<style>body { margin: 0 }</style><img width="32" height="16" src="/animated.png"><script>document.title="running"</script>',
    ));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 240, height: 200 }, keepAlive: true });
    await tab.pump(1);
    assert.ok(tab.page?.frame.imageFrameAt !== undefined);
    const geometry = tab.page.fragmentTree;
    const colors = new Set<string>();
    const deadline = performance.now() + 2_000;
    while (performance.now() < deadline && colors.size < 2) {
      await tab.pump(1);
      assert.ok(tab.page !== null);
      assert.equal(tab.page.fragmentTree, geometry);
      const { data, width } = decodePng(tab.page.pngBytes);
      const offset = (8 * width + 16) * 4;
      const color = [...data.subarray(offset, offset + 4)].join(",");
      if (color === "255,0,0,255" || color === "0,0,255,255") colors.add(color);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    assert.deepEqual([...colors].sort(), ["0,0,255,255", "255,0,0,255"]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("HTTP page paints image-set densities, conic color bands and inline generated boxes", async () => {
  const solid = (size: number, color: readonly number[]): Uint8Array => encodePng({
    width: size,
    height: size,
    data: Uint8Array.from({ length: size * size * 4 }, (_, index) => color[index % 4] ?? 0),
  });
  const low = solid(16, [0, 128, 0, 255]);
  const high = solid(32, [255, 0, 0, 255]);
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/one.png" || req.url === "/two.png") {
      res.setHeader("content-type", "image/png");
      res.end(req.url === "/one.png" ? low : high);
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(HTML(`<title>Image densities</title><style>
      html { color-scheme: light dark; background: light-dark(#eee, #222); }
      body { margin: 0; }
      #sample { width: 50px; height: 30px; background: no-repeat image-set(url("/one.png") 1x, "/two.png" 192dpi type("image/png")); }
      #conic { width: 60px; height: 60px; background: conic-gradient(red 0deg .5turn, blue 200grad 360deg); }
      #generated { font-size: 0; }
      #generated::before, #generated::after { content: ""; display: inline-block; width: 12px; height: 12px; }
      #generated::before { background: fuchsia; }
      #generated::after { background: aqua; }
    </style><div id="sample" lang="zh"></div><div id="conic"></div><div id="generated"></div>
    <script>
      const sample = document.getElementById('sample');
      document.title = sample.lang;
      sample.lang = 'zh-CN';
      document.title += ':' + sample.getAttribute('lang');
    </script>`));
  });
  try {
    for (const dpr of [1, 2]) {
      const tab = new TabSession();
      try {
        await tab.navigate(url, { viewport: { width: 120, height: 120, devicePixelRatio: dpr, prefersColorScheme: "light" } });
        assert.equal(tab.page?.title, "zh:zh-CN");
        assert.ok(tab.page !== null);
        const { data, width } = decodePng(tab.page.pngBytes);
        const pixel = (x: number, y: number): number[] => {
          const offset = (y * dpr * width + x * dpr) * 4;
          return [...data.subarray(offset, offset + 4)];
        };
        assert.deepEqual(pixel(6, 6), dpr === 1 ? [0, 128, 0, 255] : [255, 0, 0, 255]);
        assert.deepEqual(pixel(17, 6), [238, 238, 238, 255]);
        assert.deepEqual(pixel(45, 45), [255, 0, 0, 255]);
        assert.deepEqual(pixel(15, 45), [0, 0, 255, 255]);
        assert.deepEqual(pixel(6, 95), [255, 0, 255, 255]);
        assert.deepEqual(pixel(18, 95), [0, 255, 255, 255]);
      } finally {
        tab.dispose();
      }
    }
    assert.deepEqual(seen.filter(({ url }) => url.endsWith(".png")).map(({ url }) => url), ["/one.png", "/two.png"]);
  } finally {
    await close(server);
  }
});

void test("classic scripts run in document order and can adopt content from an inert HTML document", async () => {
  const { server, url } = await serve((req, res) => {
    if (req.url === "/boot.js") {
      res.writeHead(200, { "content-type": "application/javascript" });
      res.end('window.bootId = document.currentScript.id;');
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`
      <style>body { width: 321px }</style>
      <script id="bootstrap" src="/boot.js"></script>
      <script>
        const foreign = new DOMParser().parseFromString('<main id="player"><strong>Ready</strong></main>', 'text/html');
        const element = foreign.body.firstChild;
        if (element.ownerDocument !== foreign || !(foreign instanceof Document)) throw new Error("Wrong owner");
        document.body.appendChild(document.adoptNode(element));
        element.setAttribute("data-script", bootId);
        element.setAttribute("data-width", String(document.body.clientWidth));
      </script>`));
  });
  const tab = new TabSession();
  try {
    const frame = await tab.navigate(url, { keepAlive: true });
    assert.equal(frame.scriptError, null);
    const player = [...tab.page!.dom.nodes.values()].find((node) => node.attrs?.get("id") === "player");
    assert.equal(player?.attrs?.get("data-script"), "bootstrap");
    assert.equal(player?.attrs?.get("data-width"), "321");
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("document cookies share the network jar while HttpOnly values stay private", async () => {
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/api/check") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": ["server=1; Path=/", "private=1; Path=/; HttpOnly"],
    });
    res.end(HTML(`<script>
      document.body.setAttribute("data-first", document.cookie);
      document.cookie = "private=bad; Path=/";
      document.cookie = "page=2; Path=/api";
      window.complete = fetch("/api/check").then(response => response.text());
    </script>`));
  });
  const tab = new TabSession();
  try {
    assert.equal((await tab.navigate(url)).scriptError, null);
    assert.equal(await tab.page?.runtime?.globals?.["complete"], "ok");
    const body = [...tab.page!.dom.nodes.values()].find((node) => node.tag === "body");
    assert.equal(body?.attrs?.get("data-first"), "server=1");
    assert.equal(seen.find((request) => request.url === "/api/check")?.headers["cookie"], "page=2; server=1; private=1");
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("a live click reaches classic and module listeners on the same element", { skip: !isEsmSupported() }, async () => {
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/feed") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ title: "updated" }));
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`
      <a id="refresh" href="/unexpected" style="display:block;width:120px;height:40px">Refresh</a>
      <output id="feed">initial</output>
      <script>
        const control = document.getElementById("refresh");
        control.addEventListener("click", () => control.setAttribute("data-clicked", "yes"));
      </script>
      <script type="module">
        await new Promise(resolve => setTimeout(resolve, 20));
        control.addEventListener("click", async (event) => {
          event.preventDefault();
          const data = await (await fetch("/feed")).json();
          document.getElementById("feed").textContent = data.title;
        });
      </script>`));
  });
  const tab = new TabSession();
  try {
    const frame = await tab.navigate(url, { keepAlive: true });
    assert.equal(frame.modulesEvaluated, 1);
    assert.equal((await tab.clickAt(20, 17)).navigated, false);
    await tab.pump(2);
    const nodes = tab.page!.dom.nodes;
    const control = [...nodes.values()].find((node) => node.attrs?.get("id") === "refresh");
    const feed = [...nodes.values()].find((node) => node.attrs?.get("id") === "feed");
    assert.equal(control?.attrs?.get("data-clicked"), "yes");
    assert.equal(feed?.children.map((id) => nodes.get(id)?.text).join(""), "updated");
    assert.deepEqual(seen.filter((request) => request.url === "/feed" || request.url === "/unexpected").map((request) => request.url), ["/feed"]);
    assert.equal(tab.network.events.filter((event) => event.url === `${url}/feed` && event.status === 200).length, 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("a lazy image entering a clipped viewport through a transform loads", async () => {
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jf4sAAAAASUVORK5CYII=", "base64");
  const { server, url, seen } = await serve((req, res) => {
    if (req.url?.endsWith(".png")) {
      res.writeHead(200, { "content-type": "image/png" });
      res.end(png);
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<style>
      body{margin:0}.viewport{width:120px;height:80px;background:red;overflow:hidden}
      .track{width:120px;height:80px;transform:translateX(-500%)}
      img{position:absolute;width:120px;height:80px}
      #hidden{left:0}#shown{left:600px}
    </style><div class="viewport"><div class="track">
      <img id="hidden" src="/hidden.png" loading="lazy"><img id="shown" src="/shown.png" loading="lazy">
    </div></div>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 480, height: 300 } });
    const shown = [...tab.page!.dom.nodes.values()].find((node) => node.attrs?.get("id") === "shown");
    assert.ok(shown);
    const decoded = tab.page?.decodedImages?.get(shown.id);
    assert.ok(decoded);
    const raster = tab.page?.raster;
    assert.ok(raster);
    const sample = (20 * raster.w + 20) * 4;
    assert.deepEqual(raster.pixels.slice(sample, sample + 4), decoded.pixels.slice(0, 4));
    assert.ok(seen.some((request) => request.url === "/shown.png"));
    assert.equal(seen.some((request) => request.url === "/hidden.png"), false);
  } finally {
    tab.dispose();
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// RFC 0011 — activation behavior
// ---------------------------------------------------------------------------

void test("activation: clicking a link navigates for real (guest event path)", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/"
        ? HTML(`<a href="/target" style="display:block;width:300px;height:60px">go</a>`)
        : HTML(`<p>target-landed</p>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/`);
    const result = await tab.clickAt(10, 10);
    assert.ok(result.navigated, "clickAt reports the navigation");
    assert.equal(tab.url, `${url}/target`, "link activation navigated the tab");
    const targetReq = seen.find((s) => s.url === "/target")!;
    assert.equal(targetReq.headers["sec-fetch-dest"], "document");
    assert.equal(targetReq.method, "GET");
  } finally {
    await close(server);
  }
});

void test("activation: preventDefault on a click listener cancels navigation", async () => {
  const { server, url, seen } = await serve((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(
        `<a id="x" href="/target" style="display:block;width:300px;height:60px">go</a>` +
          `<script>document.getElementById('x').addEventListener('click',(e)=>e.preventDefault());</script>`,
      ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    const result = await tab.clickAt(10, 10);
    assert.equal(tab.url, `${url}/`, "preventDefault stopped the navigation");
    assert.equal(result.navigated, false);
    assert.ok(
      seen.every((s) => s.url === "/"),
      "no request left the origin document",
    );
  } finally {
    await close(server);
  }
});

void test("activation: target=_blank hands the URL to the tab owner", async () => {
  const { server, url } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(`<a href="/popped" target="_blank" style="display:block;width:300px;height:60px">x</a>`),
    );
  });
  try {
    const tab = new TabSession(1);
    const opened: string[] = [];
    tab.onNewTab = (u) => opened.push(u);
    await tab.navigate(url);
    await tab.clickAt(10, 10);
    assert.deepEqual(opened, [`${url}/popped`], "_blank routed to onNewTab");
    assert.equal(tab.url, `${url}/`, "the opener did not navigate");
  } finally {
    await close(server);
  }
});

void test("activation: GET form submission appends urlencoded data", async () => {
  const { server, url, seen } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(
        `<form action="/search">` +
          `<input name="q" value="hello world">` +
          `<input type="checkbox" name="flag" value="yes" checked>` +
          `<input type="checkbox" name="off" value="no">` +
          // RFC 0021: inputs now carry real intrinsic size — the button
          // shares their line unless it establishes a block box.
          `<button name="go" value="1" style="display:block;width:200px;height:40px">Search</button>` +
          `</form>`,
      ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    await tab.clickAt(20, 40); // the submit button, below the inputs' line
    assert.ok(tab.url.startsWith(`${url}/search?`), `GET query URL: ${tab.url}`);
    const query = tab.url.split("?")[1]!;
    const params = new URLSearchParams(query);
    assert.equal(params.get("q"), "hello world");
    assert.equal(params.get("flag"), "yes");
    assert.equal(params.get("off"), null, "unchecked control is not successful");
    assert.equal(params.get("go"), "1", "the activating submitter contributes");
    assert.ok(seen.some((s) => s.url.startsWith("/search?")), "request hit the wire");
  } finally {
    await close(server);
  }
});

void test("activation: controls reassociate in tree order and submit selected options over HTTP", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/" ? HTML(`
      <style>body{margin:0} button{display:block;width:160px;height:35px}</style>
      <button id="go" form="target" name="action" value="search">Search</button>
      <label for="query">Query</label><input id="query" form="target" name="q" value="雪">
      <select id="mode" form="target" name="mode">
        <option value="basic">Basic</option>
      </select>
      <select id="empty" form="target" name="empty"><option>Empty</option></select>
      <select id="disabled" form="target" name="disabled">
        <optgroup disabled><option selected>Unavailable</option></optgroup>
      </select>
      <div id="target"></div>
      <form id="target" action="/search"></form>
      <script>
        const form = document.querySelector('form');
        const query = document.querySelector('input');
        const mode = document.getElementById('mode');
        const controls = form.elements;
        const labels = query.labels;
        const before = controls.length;
        document.querySelector('div').id = 'other';
        query.type = 'hidden';
        const hidden = query.labels === null && labels.length === 0;
        query.type = 'text';
        mode.add(new Option('Advanced', 'advanced'));
        mode.options.selectedIndex = 1;
        document.getElementById('empty').selectedIndex = -1;
        window.formState = JSON.stringify({
          before, hidden, label: labels[0].textContent,
          sameList: form.elements === controls,
          order: Array.from(controls, control => control.id),
          selected: mode.value
        });
      </script>
    `) : HTML("<p>Submitted</p>"));
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    assert.equal(tab.context.globals?.["formState"], JSON.stringify({
      before: 0,
      hidden: true,
      label: "Query",
      sameList: true,
      order: ["go", "query", "mode", "empty", "disabled"],
      selected: "advanced",
    }));
    await tab.clickAt(20, 15);
    assert.equal(tab.url, `${url}/search?action=search&q=%E9%9B%AA&mode=advanced`);
    assert.deepEqual(seen.map((request) => request.url), ["/", "/search?action=search&q=%E9%9B%AA&mode=advanced"]);
  } finally {
    await close(server);
  }
});

void test("select input from a pointer or keyboard shares change events and submits the visible value", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/" ? HTML(`
      <style>body{margin:0} select,button{display:block;width:160px;height:35px}</style>
      <form action="/picked">
        <select id="mode" name="mode">
          <option value="first">First</option>
          <optgroup disabled><option value="blocked">Blocked</option></optgroup>
          <option value="next">Next</option>
        </select>
        <button>Submit</button>
      </form>
      <output id="result"></output>
      <script>
        const mode = document.getElementById("mode");
        const result = document.getElementById("result");
        for (const type of ["input", "change"]) {
          mode.addEventListener(type, event => result.textContent += event.type + ":" + event.isTrusted + ":" + mode.value + "|");
        }
        mode.addEventListener("keydown", event => {
          if (event.shiftKey) event.preventDefault();
        });
        window.readSelect = () => [mode.value, result.textContent, document.activeElement.id].join(";");
      </script>
    `) : HTML("<p>Submitted</p>"));
  });
  const tab = new TabSession(1);
  try {
    await tab.navigate(url);
    const click = await tab.clickAt(20, 15);
    assert.equal(click.hit.tag, "select");
    const select = click.hit.editable;
    assert.ok(select?.choices);
    const read = tab.context.globals?.["readSelect"] as () => string;
    await tab.pressKey("ArrowDown", "ArrowDown", { shiftKey: true });
    assert.equal(read(), "first;;mode");
    await tab.pressKey("ArrowDown", "ArrowDown");
    assert.equal(read(), "next;input:true:next|change:true:next|;mode");
    const first = select.choices.find((choice) => choice.label === "First")!;
    await tab.commitSelect(select.nodeId, first.id);
    assert.equal(read(), "first;input:true:next|change:true:next|input:true:first|change:true:first|;mode");
    await tab.pressKey("End", "End");
    await tab.clickAt(30, 50);
    assert.equal(tab.url, `${url}/picked?mode=next`);
    assert.deepEqual(seen.map((request) => request.url), ["/", "/picked?mode=next"]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("inline search controls keep independent dimensions and submit the edited value", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/" ? HTML(`
      <style>
        body { margin: 0 }
        form { font: 18px/32px Arial }
        form input { display: inline; font-family: Arial; font-size: smaller; border: 1px solid }
        #query { width: 110px }
        #send { min-width: 60px }
      </style>
      <form action="/find">
        <input type="search" id="query" name="q" placeholder="Find">
        <input type="submit" id="send" name="action" value="Go">
        <input type="search" id="wide" style="width: 170px">
      </form>
      <textarea cols="9">Two words</textarea><textarea cols="9"></textarea>
      <script>
        const [query, send, wide] = document.querySelectorAll('input');
        window.controls = () => JSON.stringify({
          display: getComputedStyle(query).display, size: getComputedStyle(query).fontSize,
          supports: CSS.supports("font-size", "smaller"), value: send.getAttribute("value"),
          textareaWidths: Array.from(document.querySelectorAll('textarea'), area => area.getBoundingClientRect().width),
          boxes: [query, send, wide].map(control => {
            const rect = control.getBoundingClientRect();
            return [rect.x, rect.y, rect.width, rect.height];
          }),
        });
        send.value = "Find";
      </script>
    `) : HTML("<p>Found</p>"));
  });
  const tab = new TabSession(1);
  try {
    await tab.navigate(url);
    const read = tab.context.globals?.["controls"] as () => string;
    const state = JSON.parse(read()) as {
      display: string; size: string; supports: boolean; value: string; textareaWidths: number[];
      boxes: [number, number, number, number][];
    };
    assert.equal(state.display, "inline-block");
    assert.equal(state.size, "15px");
    assert.equal(state.supports, true);
    assert.equal(state.value, "Find");
    assert.equal(state.textareaWidths.length, 2);
    assert.equal(state.textareaWidths[0], state.textareaWidths[1]);
    const [query, send, wide] = state.boxes;
    assert.ok(query && send && wide);
    assert.equal(query[2], 110);
    assert.equal(wide[2], 170);
    assert.equal(send[2], 60);
    assert.equal(query[3], wide[3]);
    assert.equal(query[3], send[3]);
    assert.equal(query[1], send[1]);
    const click = await tab.clickAt(query[0] + 10, query[1] + query[3] / 2);
    assert.ok(click.hit.editable);
    await tab.commitText(click.hit.editable.nodeId, "Path test");
    const submit = await tab.clickAt(send[0] + 10, send[1] + send[3] / 2);
    assert.equal(submit.hit.tag, "input");
    assert.equal(tab.url, `${url}/find?q=Path+test&action=Find`);
    assert.deepEqual(seen.map((request) => request.url), ["/", "/find?q=Path+test&action=Find"]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("live attribute nodes update painted form controls without applying foreign rules to HTML", async () => {
  const { server, url, seen } = await serve((request, response) => {
    response.writeHead(200, { "content-type": "text/html" });
    response.end(request.url === "/" ? HTML(`
      <style>body { margin: 0 } input { width: 70px; height: 30px } input[mode=go] { width: 120px }</style>
      <style>@namespace url("urn:preview"); input { width: 180px } input:not([mode=hidden], [mode=gone]) { display: block }</style>
      <form action="/receipt"><input id="submit" type="submit" name="action" value="Old" mode="draft"></form>
      <div id="preview"></div>
      <script>
        const button = document.getElementById('submit');
        const namespace = 'urn:preview';
        const preview = document.createElementNS(namespace, 'input');
        for (const item of button.attributes) preview.setAttributeNS(item.namespaceURI, item.name, item.value);
        preview.removeAttribute('id');
        document.getElementById('preview').append(preview);
        const map = button.attributes;
        const value = map.getNamedItem('value');
        const observer = new MutationObserver(() => {});
        observer.observe(button, { attributes: true, attributeOldValue: true });
        const mode = document.createAttribute('mode');
        mode.value = 'go';
        const old = map.setNamedItem(mode);
        value.nodeValue = 'Ship';
        const foreignValue = document.createAttributeNS(namespace, 'value');
        foreignValue.value = 'Shadow';
        map.setNamedItemNS(foreignValue);
        const records = observer.takeRecords();
        window.attributeState = () => JSON.stringify({
          identity: map === button.attributes && button.getAttributeNode('value') === value && map.mode === mode,
          detached: old.ownerElement === null && old.value === 'draft',
          value: button.value,
          foreignValue: map.getNamedItemNS(namespace, 'value').value,
          names: [...map].map(item => item.name),
          records: records.map(record => [record.attributeName, record.attributeNamespace, record.oldValue]),
          boxes: [button, preview].map(element => {
            const { x, y, width, height } = element.getBoundingClientRect();
            return [x, y, width, height, getComputedStyle(element).display];
          }),
        });
      </script>
    `) : HTML("<p>Receipt</p>"));
  });
  const tab = new TabSession(1);
  try {
    await tab.navigate(url);
    const read = tab.context.globals?.["attributeState"] as () => string;
    const state = JSON.parse(read()) as {
      identity: boolean; detached: boolean; value: string; foreignValue: string; names: string[];
      records: unknown[][]; boxes: [number, number, number, number, string][];
    };
    assert.equal(state.identity && state.detached, true);
    assert.equal(state.value, "Ship");
    assert.equal(state.foreignValue, "Shadow");
    assert.deepEqual(state.names, ["id", "type", "name", "value", "mode", "value"]);
    assert.deepEqual(state.records, [
      ["mode", null, "draft"], ["value", null, "Old"], ["value", "urn:preview", null],
    ]);
    const [button, clone] = state.boxes;
    assert.ok(button && clone);
    assert.deepEqual(button.slice(2), [120, 30, "inline-block"]);
    assert.deepEqual(clone.slice(2), [180, 30, "block"]);
    const result = await tab.clickAt(button[0] + 100, button[1] + 15);
    assert.equal(result.hit.tag, "input");
    assert.equal(tab.url, `${url}/receipt?action=Ship`);
    assert.deepEqual(seen.map((request) => request.url), ["/", "/receipt?action=Ship"]);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("activation: POST form carries method+body+content-type on the wire", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/"
        ? HTML(
            `<form action="/submit" method="post">` +
              // Submit first in DOM order → clickAt hits it unambiguously;
              // successful-control collection is order-independent anyway.
              `<input type="submit" value="Send" style="display:block;width:200px;height:40px">` +
              `<input name="a" value="1"><input name="b" value="two">` +
              `</form>`,
          )
        : HTML(`<p>posted</p>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/`);
    await tab.clickAt(20, 20);
    assert.equal(tab.url, `${url}/submit`);
    const post = seen.find((s) => s.url === "/submit")!;
    assert.equal(post.method, "POST");
    assert.equal(post.body, "a=1&b=two");
    assert.equal(
      post.headers["content-type"],
      "application/x-www-form-urlencoded",
    );
  } finally {
    await close(server);
  }
});

void test("activation: form.submit() skips the submit event; requestSubmit fires it", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/"
        ? HTML(
            `<form id="f" action="/via-submit">` +
              `<input name="k" value="v">` +
              `</form>` +
              `<script>` +
              `const f=document.getElementById('f');` +
              `f.addEventListener('submit',(e)=>{` +
              `e.preventDefault();sessionStorage.setItem('ev','1');` +
              `});` +
              `f.submit();` + // spec: skips the submit event → intent queued
              `f.requestSubmit();` + // fires submit → preventDefault → suppressed
              `</script>`,
          )
        : HTML(`<p>landed</p>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/`);
    // submit() bypassed the cancelable listener → the tab navigated.
    assert.equal(tab.url, `${url}/via-submit?k=v`);
    assert.ok(seen.some((s) => s.url === "/via-submit?k=v"));
    // …and requestSubmit's event DID fire before that navigation — the marker
    // survives it because sessionStorage is per-(tab,origin), not per-page.
    assert.equal(
      tab.sessionStorage.getItem("ev"),
      "1",
      "requestSubmit dispatched the cancelable submit event",
    );
  } finally {
    await close(server);
  }
});

void test("activation: reset restores control state end-to-end via re-submit", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/"
        ? HTML(
            `<form action="/r" id="f">` +
              `<input type="reset" value="R">` +
              `<input type="checkbox" name="c" checked>` +
              `<input type="submit" name="s" value="1">` +
              `</form>` +
              `<script>` +
              `document.getElementById('f').addEventListener('reset',()=>{` +
              `sessionStorage.setItem('rs','1');});` +
              `</script>`,
          )
        : HTML(`<p>${req.url}</p>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/`);
    const dom = tab.context.page!.dom;
    const inputOf = (type: string) =>
      [...dom.nodes.entries()].find(
        ([, n]) => n.kind === "element" && n.tag === "input" && n.attrs?.get("type") === type,
      )![0];
    const click = (id: number): void => {
      tab.context.page!.runtime!.clickElement!(id as never);
    };
    click(inputOf("checkbox")); // toggle off — nodeState now overrides the attr
    click(inputOf("reset")); // resets: markup default (checked) returns
    click(inputOf("submit"));
    await tab.context.drainIntents();
    // The reset event marker survives the submit navigation (sessionStorage
    // is tab×origin scoped, not page scoped).
    assert.equal(tab.sessionStorage.getItem("rs"), "1", "reset event fired");
    assert.equal(tab.url, `${url}/r?c=on&s=1`, "reset restored checked ⇒ successful control");
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// RFC 0012 — bounded bfcache
// ---------------------------------------------------------------------------

void test("bfcache: traversal restores the retained page — no refetch, events fire", async () => {
  let hitsA = 0;
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/a") {
      hitsA += 1;
      res.end(
        HTML(
          `<script>` +
            `window.__log=[];` +
            `window.addEventListener('pagehide',(e)=>__log.push('hide:'+e.persisted));` +
            `window.addEventListener('pageshow',(e)=>__log.push('show:'+e.persisted));` +
            `</script><div style="height:3000px">A</div>`,
        ),
      );
      return;
    }
    res.end(HTML(`<p>B</p>`));
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/a`);
    await tab.scrollBy(0, 400, { settle: true });
    const y = tab.scrollY;
    assert.ok(y > 0);
    await tab.navigate(`${url}/b`);
    assert.equal(tab.url, `${url}/b`);
    const hitsBeforeBack = hitsA;
    await tab.back();
    assert.equal(tab.url, `${url}/a`);
    assert.equal(hitsA, hitsBeforeBack, "bfcache restore did NOT refetch /a");
    assert.equal(tab.scrollY, y, "scroll position restored from the entry");
    const log = tab.context.globals?.["__log"] as string[];
    // `log` is a VM-realm Array — join to a primitive before asserting.
    assert.equal(log.join(","), "show:false,hide:true,show:true", "lifecycle order");
  } finally {
    await close(server);
  }
});

void test("bfcache: retention cap evicts — distant entries refetch", async () => {
  const hits = new Map<string, number>();
  const { server, url } = await serve((req, res) => {
    hits.set(req.url ?? "", (hits.get(req.url ?? "") ?? 0) + 1);
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<p>${req.url}</p>`));
  });
  try {
    const tab = new TabSession(1);
    for (const p of ["/p0", "/p1", "/p2", "/p3", "/p4"]) {
      await tab.navigate(`${url}${p}`);
    }
    // Retention cap is 3 → /p0's page was evicted when /p3 was stashed.
    await tab.back(); // p4 → p3 (retained)
    assert.equal(hits.get("/p3"), 1, "p3 restored from retention");
    // Drain back to p0 — cap eviction means it must reload.
    await tab.back(); // p3 → p2 (retained)
    await tab.back(); // p2 → p1 (retained)
    await tab.back(); // p1 → p0 — EVICTED, refetches
    assert.equal(tab.url, `${url}/p0`);
    assert.equal(hits.get("/p0"), 2, "evicted entry reloaded over the wire");
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// RFC 0013 — nested browsing contexts
// ---------------------------------------------------------------------------

void test("frames: iframe src loads a child context and composites its bitmap", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/child"
        ? HTML(`<div style="background:#f00;width:100%;height:100%">child</div>`)
        : HTML(
            `<iframe src="/child" style="width:200px;height:100px;border:0"></iframe>`,
          ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    const frames = tab.context.frames;
    assert.equal(frames.size, 1, "one child context discovered");
    const child = [...frames.values()][0]!;
    assert.equal(child.url, `${url}/child`, "child history committed its URL");
    assert.ok(child.page !== null && child.page.pngBytes !== undefined);
    const images = tab.page?.frameImages;
    assert.ok(images !== undefined && images.size === 1, "child bitmap composited");
    const img = [...images.values()][0]!;
    assert.ok(img.width >= 199 && img.width <= 201, `bitmap at iframe size: ${img.width}`);
    assert.ok(img.height >= 99 && img.height <= 101, `bitmap height: ${img.height}`);
  } finally {
    await close(server);
  }
});

void test("frames: srcdoc renders without touching the network", async () => {
  let childHits = 0;
  const { server, url } = await serve((req, res) => {
    if (req.url !== "/") childHits += 1;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(
        `<iframe srcdoc="<p>srcdoc-content</p>" style="width:200px;height:100px"></iframe>`,
      ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    assert.equal(childHits, 0, "srcdoc never fetched");
    const child = [...tab.context.frames.values()][0]!;
    assert.ok(child.page !== null, "child page exists");
    assert.equal(childHits, 0);
  } finally {
    await close(server);
  }
});

void test("frames: postMessage crosses contexts with source identity", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/child"
        ? HTML(
            `<script>` +
              `window.addEventListener('message',(e)=>{` +
              `window.__cgot=e.data;` +
              `e.source.postMessage('ack:'+e.data,'*');` +
              `});` +
              `</script><p>child</p>`,
          )
        : HTML(
            `<iframe id="f" src="/child" style="width:200px;height:100px"></iframe>` +
              `<script>` +
              `document.getElementById('f').addEventListener('load',()=>{` +
              `window.__len=window.length;` +
              `frames[0].postMessage('blocked','https://unrelated.test');` +
              `frames[0].postMessage('hello');` +
              `});` +
              `window.addEventListener('message',(e)=>{` +
              `window.__pm=e.data;` +
              `window.__srcOk=(e.source===frames[0]);` +
              `});` +
              `</script>`,
          ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    await tab.pump(1);
    await tab.pump(1);
    const g = tab.context.globals!;
    assert.equal(g["__len"], 1, "window.length reflects the live child frame");
    assert.equal(g["__pm"], "ack:hello", "child replied through its source proxy");
    assert.equal(g["__srcOk"], true, "event.source is the same WindowProxy as frames[0]");
    const child = [...tab.context.frames.values()][0]!;
    assert.equal(child.globals?.["__cgot"], "hello", "child received the message");
  } finally {
    await close(server);
  }
});

void test("frames: sandbox without allow-scripts runs the child scriptless", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/child"
        ? HTML(`<script>window.__evil=1;</script><p>sandboxed</p>`)
        : HTML(`<iframe sandbox src="/child" style="width:200px;height:100px"></iframe>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    const child = [...tab.context.frames.values()][0]!;
    assert.ok(child.page !== null, "sandboxed child still renders");
    assert.equal(
      child.globals?.["__evil"],
      undefined,
      "sandbox blocked the child's script",
    );
  } finally {
    await close(server);
  }
});

void test("frames: target=_top inside an iframe navigates the root context", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/child"
        ? HTML(`<a href="/popped-top" target="_top" id="x">esc</a>`)
        : req.url === "/popped-top"
          ? HTML(`<p>escaped</p>`)
          : HTML(`<iframe src="/child" style="width:200px;height:100px"></iframe>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    const child = [...tab.context.frames.values()][0]!;
    // Click the link inside the CHILD's live runtime (a guest path, same as
    // a real click routed through the child's event dispatch).
    const aId = [...child.page!.dom.nodes.entries()].find(
      ([, n]) => n.kind === "element" && n.tag === "a",
    )![0];
    child.page!.runtime!.clickElement!(aId);
    await child.drainIntents();
    // The parent's _top dispatch is async (queued like a real task) — pump.
    await tab.pump(2);
    assert.equal(tab.url, `${url}/popped-top`, "_top escaped to the root context");
  } finally {
    await close(server);
  }
});

void test("frames: named target navigates the same-named child frame", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/slot-target"
        ? HTML(`<p>into-named-frame</p>`)
        : req.url === "/child"
          ? HTML(`<p>child</p>`)
          : HTML(
              `<a href="/slot-target" target="slot" id="x">into frame</a>` +
                `<iframe name="slot" src="/child" style="width:200px;height:100px"></iframe>`,
            ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    const child = [...tab.context.frames.values()][0]!;
    assert.equal(child.url, `${url}/child`);
    const aId = [...tab.context.page!.dom.nodes.entries()].find(
      ([, n]) => n.kind === "element" && n.tag === "a",
    )![0];
    tab.context.page!.runtime!.clickElement!(aId);
    await tab.context.drainIntents();
    await tab.pump(2); // named dispatch queues the child's own drain
    assert.equal(tab.url, `${url}/`, "the opener stayed put");
    assert.equal(child.url, `${url}/slot-target`, "named target navigated THAT frame");
  } finally {
    await close(server);
  }
});

void test("frames: iframe load event fires on the element after boot", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/child"
        ? HTML(`<p>child</p>`)
        : HTML(
            `<iframe id="f" src="/child" style="width:200px;height:100px"></iframe>` +
              `<script>` +
              `document.getElementById('f').addEventListener('load',()=>{window.__fload=1;});` +
              `</script>`,
          ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    assert.equal(tab.context.globals?.["__fload"], 1, "iframe load event fired");
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// Frame-tree reconciliation: src/srcdoc mutation, insertion, removal
// ---------------------------------------------------------------------------

void test("frames: iframe.setAttribute('src') re-navigates the child context", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/a" || req.url === "/b"
        ? HTML(`<p>${req.url}</p>`)
        : HTML(
            // Click-driven so the drift happens AFTER the initial child load.
            `<button id="x" style="display:block;width:200px;height:40px">mutate</button>` +
              `<iframe id="f" src="/a" style="width:200px;height:100px"></iframe>` +
              `<script>` +
              `document.getElementById('x').addEventListener('click',()=>{` +
              `document.getElementById('f').setAttribute('src','/b');});` +
              `</script>`,
          ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    const child = [...tab.context.frames.values()][0]!;
    assert.equal(child.url, `${url}/a`);
    await tab.clickAt(50, 20); // hit the button → setAttribute('src','/b')
    assert.equal(child.url, `${url}/b`, "src drift navigated the child");
    assert.ok(seen.some((s) => s.url === "/b"), "the child reload hit the wire");
    assert.ok(child.canGoBack(), "the mutation pushed a child history entry");
  } finally {
    await close(server);
  }
});

void test("frames: script-inserted iframe loads; detached iframe drops context", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/c"
        ? HTML(`<p>inserted</p>`)
        : HTML(
            `<iframe id="gone" src="/c" style="width:120px;height:60px"></iframe>` +
              `<script>` +
              `setTimeout(()=>{` +
              `const f=document.createElement('iframe');` +
              `f.setAttribute('src','/c');` +
              `f.setAttribute('style','width:100px;height:50px');` +
              `document.body.appendChild(f);` +
              `document.getElementById('gone').remove();` +
              `},0);` +
              `</script>`,
          ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    assert.equal(tab.context.frames.size, 1);
    await tab.pump(3);
    assert.equal(tab.context.frames.size, 1, "one removed, one inserted — net 1");
    const child = [...tab.context.frames.values()][0]!;
    // The LIVE child is the inserted one (same URL, different node identity).
    assert.equal(child.url, `${url}/c`);
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// beforeunload → chrome prompt hook
// ---------------------------------------------------------------------------

void test("beforeunload: canceled event consults confirmBeforeLeave; decline aborts", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/guard"
        ? HTML(
            `<script>` +
              `window.addEventListener('beforeunload',(e)=>{e.preventDefault();});` +
              `</script><p>guarded</p>`,
          )
        : HTML(`<p>free</p>`),
    );
  });
  try {
    const tab = new TabSession(1);
    tab.confirmBeforeLeave = () => false; // user clicks "stay"
    await tab.navigate(`${url}/guard`);
    await tab.navigate(`${url}/free`);
    assert.equal(tab.url, `${url}/guard`, "declined prompt aborted the navigation");
    // No phantom entry was written either.
    assert.equal(tab.historyList.length, 1);
    tab.confirmBeforeLeave = () => true; // user clicks "leave"
    await tab.navigate(`${url}/free`);
    assert.equal(tab.url, `${url}/free`, "accepted prompt let the navigation through");
  } finally {
    await close(server);
  }
});

void test("beforeunload: legacy returnValue string also triggers the prompt gate", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/guard"
        ? HTML(
            `<script>window.onbeforeunload=()=>"leave?";</script><p>guarded</p>`,
          )
        : HTML(`<p>free</p>`),
    );
  });
  try {
    const tab = new TabSession(1);
    let prompts = 0;
    tab.confirmBeforeLeave = () => {
      prompts += 1;
      return false;
    };
    await tab.navigate(`${url}/guard`);
    await tab.navigate(`${url}/free`);
    assert.equal(tab.url, `${url}/guard`, "returnValue string prompted, decline aborted");
    assert.equal(prompts, 1, "the chrome hook was consulted exactly once");
    // Traversal gating is checked on the GUARDED document: seed a forward
    // entry (/free), go back (leaving quiet /free needs no prompt), then
    // forward() away from /guard — declined prompt must block the traverse.
    tab.confirmBeforeLeave = () => true;
    await tab.navigate(`${url}/free`);
    await tab.back(); // /free's outgoing doc has no handler — traverses fine
    assert.equal(tab.url, `${url}/guard`);
    tab.confirmBeforeLeave = () => false;
    await tab.forward();
    assert.equal(tab.url, `${url}/guard`, "declined prompt blocked traversal");
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// sessionStorage cloning + _blank → real tab (remote shell path)
// ---------------------------------------------------------------------------

void test("sessionStorage clone: snapshot→restore starts equal, then diverges", async () => {
  const { server, url } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<script>sessionStorage.setItem('k','v');</script><p>x</p>`));
  });
  try {
    const a = new TabSession(1);
    await a.navigate(url);
    const b = new TabSession(2);
    b.importSessionStorage(a.exportSessionStorage());
    await b.navigate(url); // same origin → the cloned store is live
    assert.equal(b.sessionStorage.getItem("k"), "v", "clone inherited the entry");
    // …then they diverge (spec: the copy is a snapshot, not a link).
    b.sessionStorage.setItem("k", "changed");
    b.sessionStorage.setItem("only-b", "1");
    assert.equal(a.sessionStorage.getItem("k"), "v", "opener unaffected");
    assert.equal(a.sessionStorage.getItem("only-b"), null);
  } finally {
    await close(server);
  }
});

void test("_blank shares browser cookies and clones sessionStorage over IPC", async () => {
  const { server, url, seen } = await serve((req, res) => {
    const headers: Record<string, string> = { "content-type": "text/html" };
    if (req.url === "/") headers["set-cookie"] = "session=abc; Path=/; HttpOnly";
    if (req.url === "/pop") headers["set-cookie"] = "session=; Path=/; HttpOnly; Max-Age=0";
    res.writeHead(200, headers);
    res.end(
      req.url === "/pop"
        ? HTML(
            // Readback channel: hash-navigation reflects in the tab's URL.
            `<script>location.hash=sessionStorage.getItem('k')??'none';</script><p>pop</p>`,
          )
        : HTML(
            `<script>sessionStorage.setItem('k','v'); document.cookie = "page=1; Path=/";</script>` +
              `<a href="/pop" target="_blank" style="display:block;width:300px;height:60px">x</a>`,
          ),
    );
  });
  try {
    const host = new TabHost();
    try {
      await host.active.navigate(url);
      await host.active.clickAt(10, 10);
      // onNewTabRequest → openInNewTab is async (export → spawn → import → nav);
      // poll until the new tab both exists AND has landed on the target.
      for (
        let i = 0;
        i < 200 && (host.list().length < 2 || !host.active.url.includes("#"));
        i += 1
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(host.list().length, 2, "_blank spawned a real second tab");
      assert.equal(
        host.active.url,
        `${url}/pop#v`,
        "new tab navigated to the target AND inherited the cloned sessionStorage",
      );
      const popup = seen.find((entry) => entry.url === "/pop");
      assert.equal(popup?.headers["cookie"], "session=abc; page=1");
      assert.equal(popup?.headers["referer"], `${url}/`);
      const original = host.list().find((entry) => entry.url === `${url}/`);
      assert.ok(original !== undefined);
      await host.tab(original.id)!.navigate(`${url}/check`);
      assert.equal(seen.find((entry) => entry.url === "/check")?.headers["cookie"], "page=1");
    } finally {
      await host.dispose();
    }
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// Joint session history (HTML §7.4.1): the tab's back/forward walks ONE log
// spanning every frame — an iframe's own navigation rewinds the frame.
// ---------------------------------------------------------------------------

void test("joint history: child iframe navigation rewinds the FRAME on back()", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    const u = req.url ?? "";
    res.end(
      u === "/first"
        ? HTML(`<p>first</p>`)
        : u === "/a"
          ? HTML(`<p>frame a</p>`)
          : u === "/b"
            ? HTML(`<p>frame b</p>`)
            : HTML(`<iframe src="/a" style="width:200px;height:100px"></iframe>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/first`);
    await tab.navigate(`${url}/shell`);
    const child = [...tab.context.frames.values()][0]!;
    assert.equal(child.url, `${url}/a`);
    // The child navigates itself (a link click inside the frame would do the
    // same — the intent joins the joint log either way).
    await child.navigate(`${url}/b`);
    assert.equal(child.url, `${url}/b`);
    assert.equal(tab.url, `${url}/shell`, "child nav doesn't move the parent");
    // back(): the LAST joint step was the child's → the frame rewinds.
    await tab.back();
    assert.equal(child.url, `${url}/a`, "back() rewound the child frame");
    assert.equal(tab.url, `${url}/shell`, "parent stayed put on frame rewind");
    // forward(): the frame re-advances.
    await tab.forward();
    assert.equal(child.url, `${url}/b`, "forward() re-advanced the frame");
    // back, back: first unwinds the frame again, then the parent entry.
    await tab.back();
    await tab.back();
    assert.equal(tab.url, `${url}/first`, "then the parent's own entry wins");
  } finally {
    await close(server);
  }
});

void test("joint history: bfcache keeps a restored parent's children live", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    const u = req.url ?? "";
    res.end(
      u === "/a"
        ? HTML(`<p>a</p>`)
        : u === "/other"
          ? HTML(`<p>other</p>`)
          : HTML(`<iframe src="/a" style="width:200px;height:100px"></iframe>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/shell`);
    const child = [...tab.context.frames.values()][0]!;
    await child.navigate(`${url}/a`); // push a second child entry (same url)
    await tab.navigate(`${url}/other`);
    await tab.back(); // restores the retained parent page WITH its child
    assert.equal(tab.url, `${url}/shell`);
    assert.equal(tab.context.frames.size, 1, "the child context was retained");
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// localStorage persistence: one profile file, cold-start reload
// ---------------------------------------------------------------------------

void test("localStorage persists to a profile file across cold starts", async () => {
  const dir = mkdtempSync(join(tmpdir(), "be-profile-"));
  const file = join(dir, "local-storage.json");
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/read"
        ? HTML(`<script>location.hash=localStorage.getItem('k')??'none';</script><p>r</p>`)
        : HTML(`<script>localStorage.setItem('k','v');</script><p>w</p>`),
    );
  });
  try {
    // Process 1 writes through the persisting registry.
    const a = new TabSession(1, new LocalStorageRegistry(file));
    await a.navigate(`${url}/write`);
    // Process 2: a brand-new registry on the same file (cold start).
    const b = new TabSession(2, new LocalStorageRegistry(file));
    await b.navigate(`${url}/read`);
    assert.ok(
      b.url.endsWith("#v"),
      `cold-started profile reloaded localStorage (url=${b.url})`,
    );
  } finally {
    await close(server);
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// contentDocument: same-origin DOM bridge across VM contexts
// ---------------------------------------------------------------------------

void test("contentDocument: same-origin parent reaches into the child DOM", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/kid"
        ? HTML(`<p id="t">hi</p>`)
        : HTML(
            `<iframe id="f" src="/kid" style="width:200px;height:100px"></iframe>` +
              `<script>` +
              `document.getElementById('f').addEventListener('load',()=>{` +
              `const d=document.getElementById('f').contentDocument;` +
              `window.__read = d===null ? 'null' : d.getElementById('t').textContent;` +
              `d.getElementById('t').textContent='mutated-from-parent';` +
              `});` +
              `</script>`,
          ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/shell`);
    assert.equal(
      tab.context.globals?.["__read"],
      "hi",
      "same-origin contentDocument read the child's DOM",
    );
    // The mutation landed on the CHILD's live session DOM.
    const child = [...tab.context.frames.values()][0]!;
    let mutated = "";
    for (const [, n] of child.page!.dom.nodes) {
      if (n.kind === "element" && n.tag === "p") {
        // text lives in child text nodes
      }
      if (n.kind === "text" && n.text !== undefined) mutated = n.text;
    }
    assert.equal(mutated, "mutated-from-parent", "writes flow to the child session");
  } finally {
    await close(server);
  }
});

void test("contentDocument: cross-origin and opaque-sandboxed children stay sealed", async () => {
  const { server: inner, url: innerUrl, seen: childRequests } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<p>other-origin</p><script>
      addEventListener('message', event => {
        if (event.data !== 'probe-parent') return;
        let verdict = 'open';
        try { void parent.document.body; } catch (error) { verdict = error.name; }
        event.source.postMessage(verdict, event.origin);
      });
    </script>`));
  });
  const { server, url } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(_req.url === "/local" ? HTML("<p>Opaque child</p>") :
      HTML(
        `<iframe id="xo" src="${innerUrl}/kid" style="width:200px;height:60px"></iframe>` +
          `<iframe id="sb" sandbox="allow-scripts" src="/local" style="width:200px;height:60px"></iframe>` +
          `<script>` +
          `document.getElementById('xo').addEventListener('load',()=>{` +
          `const frame = document.getElementById('xo');
            window.__xo = frame.contentDocument === null ? 'sealed' : 'open';
            try { void frame.contentWindow.document.body; window.childAccess = 'open'; }
            catch (error) { window.childAccess = error.name; }
            frame.contentWindow.postMessage('probe-parent', ${JSON.stringify(innerUrl)});
          });` +
          `addEventListener('message', event => {
            if (event.origin === ${JSON.stringify(innerUrl)} &&
                event.source === document.getElementById('xo').contentWindow) window.parentAccess = event.data;
          });` +
          `document.getElementById('sb').addEventListener('load',()=>{` +
          `window.__sb = document.getElementById('sb').contentDocument===null ? 'sealed' : 'open';});` +
          `</script>`,
      ),
    );
  });
  const tab = new TabSession(1);
  try {
    await tab.navigate(`${url}/shell`);
    assert.equal(tab.context.globals?.["__xo"], "sealed", "cross-origin sealed");
    assert.equal(tab.context.globals?.["__sb"], "sealed", "opaque origin sealed");
    assert.equal(tab.context.globals?.["childAccess"], "SecurityError");
    const deadline = performance.now() + 3000;
    while (tab.context.globals?.["parentAccess"] === undefined && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 10));
      await tab.pump(1);
    }
    assert.equal(tab.context.globals?.["parentAccess"], "SecurityError");
    assert.equal(childRequests.some((request) => request.url === "/kid"), true);
  } finally {
    tab.dispose();
    await close(server);
    await close(inner);
  }
});

// ---------------------------------------------------------------------------
// window.open (HTML §7.2.2): feature strings, synchronous proxy returns,
// noopener/noreferrer plumbing through SessionHost → BrowsingContext → TabHost.
// ---------------------------------------------------------------------------

void test("window.open features: parse popup/geometry/noopener/noreferrer", () => {
  const f = parseWindowFeatures("width=400,height=300,left=10,popup");
  assert.deepEqual(
    { popup: f.popup, width: f.width, height: f.height, left: f.left, noopener: f.noopener, noreferrer: f.noreferrer },
    { popup: true, width: 400, height: 300, left: 10, noopener: false, noreferrer: false },
  );
  // Spec: noreferrer implies noopener (one flag opens detached).
  const nr = parseWindowFeatures("noreferrer");
  assert.equal(nr.noreferrer, true);
  assert.equal(nr.noopener, true, "noreferrer implies noopener");
  assert.equal(nr.popup, false, "no geometry ⇒ not popup-shaped");
  assert.equal(parseWindowFeatures("noopener=yes").noopener, true);
  assert.equal(parseWindowFeatures("").popup, false);
});

void test("window.open: _self returns own proxy; noopener _blank queues a tab", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      (req.url ?? "") === "/two"
        ? HTML(`<p>two</p>`)
        : HTML(
            `<script>` +
              `sessionStorage.setItem('sp', String(window.open('/two','_self')===window));` +
              `sessionStorage.setItem('n', String(window.open('/x','_blank','noopener')===null));` +
              `</script>`,
          ),
    );
  });
  try {
    const tab = new TabSession(1);
    // The _self intent drains inside navigate — flags ride sessionStorage.
    await tab.navigate(`${url}/shell`);
    assert.equal(tab.url, `${url}/two`, "_self navigated this context");
    assert.equal(tab.sessionStorage.getItem("sp"), "true", "_self returns THE window proxy");
    assert.equal(tab.sessionStorage.getItem("n"), "true", "noopener returns null");
    // The noopener _blank call queued a real new-tab request for the shell.
    const reqs = tab.takeNewTabRequests();
    assert.equal(reqs.length, 1);
    assert.equal(reqs[0]!.url, `${url}/x`);
  } finally {
    await close(server);
  }
});

void test("window.open: named target lands in the matching iframe", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      (req.url ?? "") === "/kid"
        ? HTML(`<p>kid</p>`)
        : HTML(
            `<iframe id="fr" name="fr" src="about:blank" style="width:100px;height:50px"></iframe>` +
              // open() at boot precedes frame creation — gate on the iframe's
              // load event so the named context exists (spec: unknown names
              // would create a new named traversable).
              `<script>document.getElementById('fr').addEventListener('load',` +
              `()=>sessionStorage.setItem('pr', String(window.open('/kid','fr')!==null)));</script>`,
          ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/shell`);
    assert.equal(tab.sessionStorage.getItem("pr"), "true", "named target returns a proxy");
    // The open() fired during the child's load event — its drain races the
    // parent's frame setup; pump until the queued child nav lands.
    for (let i = 0; i < 50; i += 1) {
      await tab.context.drainIntents();
      const c = [...tab.context.frames.values()][0];
      if (c !== undefined && c.url === `${url}/kid`) break;
      await new Promise((r) => setTimeout(r, 5)); // real-time hop for the fetch
    }
    const child = [...tab.context.frames.values()][0]!;
    assert.equal(child.url, `${url}/kid`, "named target navigated the iframe");
  } finally {
    await close(server);
  }
});

void test("window.open noreferrer: _blank new tab navigation sends no Referer", async () => {
  const { server, url, seen } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      (_req.url ?? "") === "/dest"
        ? HTML(`<p>dest</p>`)
        : HTML(`<script>window.open('/dest','_blank','noreferrer');</script>`),
    );
  });
  try {
    const host = new TabHost();
    try {
      await host.active.navigate(`${url}/shell`);
      for (
        let i = 0;
        i < 200 && (host.list().length < 2 || host.active.url !== `${url}/dest`);
        i += 1
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(host.list().length, 2, "window.open spawned a real second tab");
      assert.equal(host.active.url, `${url}/dest`);
      const destReq = seen.find((r) => r.url === "/dest" && r.headers["referer"] !== undefined);
      assert.equal(destReq, undefined, "noreferrer suppressed Referer on the new tab's navigation");
      assert.ok(seen.some((r) => r.url === "/dest"), "destination was fetched");
    } finally {
      await host.dispose();
    }
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// Downloads: a[download] same-origin save + Content-Disposition: attachment
// consumes the navigation without committing a document.
// ---------------------------------------------------------------------------

void test("downloads: a[download] saves same-origin, attachment consumes nav", async () => {
  const dir = mkdtempSync(join(tmpdir(), "be-dl-"));
  const { server, url } = await serve((req, res) => {
    const u = req.url ?? "";
    if (u === "/file.txt") {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("file-bytes-123");
      return;
    }
    if (u === "/report") {
      res.writeHead(200, {
        "content-type": "text/csv",
        "content-disposition": 'attachment; filename="report.csv"',
      });
      res.end("a,b\n1,2\n");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(
        `<a id="dl" href="/file.txt" download="saved.txt">dl</a>` +
          `<a id="go" href="/report">go</a>`,
      ),
    );
  });
  try {
    const tab = new TabSession(1);
    tab.downloadsDir = dir;
    // Lifecycle events: started → (progress) → completed, with byte totals.
    const events: { filename: string; bytes: number; total: number | null; state: string }[] = [];
    tab.onDownload = (f) =>
      events.push({ filename: f.filename, bytes: f.bytes, total: f.totalBytes, state: f.state });
    await tab.navigate(`${url}/home`);
    const aId = [...tab.context.page!.dom.nodes.entries()].find(
      ([, n]) => n.kind === "element" && n.tag === "a" && n.attrs?.get("id") === "dl",
    )![0];
    tab.context.page!.runtime!.clickElement!(aId);
    await tab.context.drainIntents();
    const dl = events.filter((e) => e.filename === "saved.txt");
    assert.deepEqual(
      dl.map((e) => e.state),
      ["started", "completed"],
      "a[download] lifecycle: started → completed (small body ⇒ no progress)",
    );
    assert.equal(dl[1]!.bytes, 14);
    assert.equal(dl[1]!.total, 14, "Content-Length flowed into totalBytes");
    assert.equal(readFileSync(join(dir, "saved.txt"), "utf8"), "file-bytes-123");
    assert.equal(tab.url, `${url}/home`, "download did not navigate");
    // Content-Disposition: attachment on a top-level navigation is consumed.
    await tab.navigate(`${url}/report`);
    assert.equal(tab.url, `${url}/home`, "attachment response committed no document");
    const rep = events.filter((e) => e.filename === "report.csv" && e.state === "completed");
    assert.equal(rep.length, 1);
    assert.equal(rep[0]!.bytes, 8, "Content-Disposition filename honored");
    assert.equal(readFileSync(join(dir, "report.csv"), "utf8"), "a,b\n1,2\n");
    // No phantom history entry for the consumed download.
    assert.equal(tab.canGoBack(), false, "no phantom history entry for downloads");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await close(server);
  }
});

void test("downloads: cross-origin a[download] falls through to navigation", async () => {
  const { server: other, url: otherUrl } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<p>other site</p>`));
  });
  const { server, url } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<a id="x" href="${otherUrl}/p" download="s.bin">x</a>`));
  });
  const dir = mkdtempSync(join(tmpdir(), "be-dl-xo-"));
  try {
    const tab = new TabSession(1);
    tab.downloadsDir = dir;
    await tab.navigate(`${url}/home`);
    const aId = [...tab.context.page!.dom.nodes.entries()].find(
      ([, n]) => n.kind === "element" && n.tag === "a" && n.attrs?.get("id") === "x",
    )![0];
    tab.context.page!.runtime!.clickElement!(aId);
    await tab.context.drainIntents();
    assert.equal(tab.url, `${otherUrl}/p`, "cross-origin download attr ignored ⇒ navigated");
    assert.equal(existsSync(join(dir, "s.bin")), false, "no file for cross-origin");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await close(server);
    await close(other);
  }
});

// ---------------------------------------------------------------------------
// Joint history.length: every context observes the traversable-wide count.
// ---------------------------------------------------------------------------

void test("history.length is the JOINT traversable count in parent and child", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    const u = req.url ?? "";
    res.end(
      u === "/a" || u === "/b"
        ? HTML(`<p>frame</p>`)
        : HTML(`<iframe src="/a" style="width:100px;height:50px"></iframe>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/first`);
    await tab.navigate(`${url}/shell`);
    const child = [...tab.context.frames.values()][0]!;
    const parentLen = () =>
      (tab.context.globals?.["history"] as { length: number }).length;
    const childLen = () =>
      (child.globals?.["history"] as { length: number }).length;
    // Two committed steps: /first, /shell (the iframe's first load joins the
    // parent's step — no extra stop).
    assert.equal(parentLen(), 2);
    assert.equal(childLen(), 2, "child sees the same joint length");
    await child.navigate(`${url}/b`);
    assert.equal(parentLen(), 3, "child nav extended the joint log");
    assert.equal(childLen(), 3);
    await tab.back();
    assert.equal(child.url, `${url}/a`, "back() rewound the child");
    assert.equal(parentLen(), 3, "traversal never changes the log length");
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// Session history persistence: snapshot → cold restore → reload + traversal.
// ---------------------------------------------------------------------------

void test("session history: export/import restores entries and traverses", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<p>${req.url ?? ""}</p>`));
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/a`);
    await tab.navigate(`${url}/b`);
    const snap = tab.exportSessionHistory();
    assert.equal(snap.entries.length, 2);
    assert.equal(snap.index, 1);
    assert.equal(snap.entries[0]!.url, `${url}/a`);

    // Cold start: a fresh session imports the snapshot — the current entry
    // reloads (documents come back fresh, live state never serializes).
    const cold = new TabSession(2);
    const hitsBefore = seen.length;
    await cold.importSessionHistory(snap);
    assert.equal(cold.url, `${url}/b`, "restore landed on the current entry");
    assert.ok(seen.length > hitsBefore, "restored entry refetched over the network");
    assert.ok(cold.canGoBack(), "restored history is traversable");
    await cold.back();
    assert.equal(cold.url, `${url}/a`, "back() after restart reaches /a");
    await cold.forward();
    assert.equal(cold.url, `${url}/b`);
  } finally {
    await close(server);
  }
});

void test("session history: TabHost export/restore round-trips over IPC", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<p>${req.url ?? ""}</p>`));
  });
  const host = new TabHost();
  const host2 = new TabHost();
  try {
    await host.active.navigate(`${url}/a`);
    await host.active.navigate(`${url}/b`);
    const saved = await host.exportSession();
    assert.equal(saved.tabs.length, 1);
    assert.equal(saved.tabs[0]!.history.entries.length, 2);
    await host2.restoreSession(saved);
    await host2.active.pump(1);
    for (let i = 0; i < 100 && host2.active.url !== `${url}/b`; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(host2.active.url, `${url}/b`, "restored tab reloaded its current entry");
    assert.equal(host2.list().length, 1);
    assert.equal(host2.active.navState().canGoBack, true, "restored entries traverse");
  } finally {
    await host.dispose();
    await host2.dispose();
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// window.close / window.opener / named traversables / download lifecycle
// ---------------------------------------------------------------------------

void test("window.close: script-opened tab closes itself; a plain tab is ignored", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/victim"
        ? HTML(`<script>window.close()</script>`)
        : // The parent's own close() is ignored (not script-closable); its
          // open() spawns a victim whose own close() IS honored.
          HTML(`<script>window.close();window.open('/victim','pop')</script>`),
    );
  });
  const host = new TabHost();
  try {
    await host.active.navigate(`${url}/home`);
    for (let i = 0; i < 200 && host.list().length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(host.list().length, 2, "window.open spawned a real tab");
    // The victim may already be gone (self-close races the poll) — assert on
    // the parent tab handle, which must not have moved or closed.
    assert.equal(host.tab(1) !== undefined, true, "parent's window.close() was ignored");
    assert.equal(host.tab(1)!.url, `${url}/home`);
    for (let i = 0; i < 200 && host.list().length > 1; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(host.list().length, 1, "script-opened tab self-closed");
    assert.equal(host.active.url, `${url}/home`, "parent tab survived");
  } finally {
    await host.dispose();
    await close(server);
  }
});

void test("window.opener.postMessage routes tab→tab over IPC, and e.source replies", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/child"
        ? HTML(
            `<script>` +
              `window.addEventListener('message',e=>sessionStorage.setItem('ack',String(e.data)));` +
              `if(window.opener)window.opener.postMessage({hi:1},'*');` +
              `</script>`,
          )
        : HTML(
            `<script>` +
              `window.addEventListener('message',e=>{` +
              `sessionStorage.setItem('from',JSON.stringify(e.data)+':'+e.origin);` +
              `e.source.postMessage('ack','*');});` +
              `window.open('/child','pop');` +
              `</script>`,
          ),
    );
  });
  const host = new TabHost();
  try {
    await host.active.navigate(`${url}/home`);
    const parent = host.tab(1)!;
    for (let i = 0; i < 200 && host.list().length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const child = host.list().find((t) => t.id !== parent.id)!;
    const childTab = host.tab(child.id)!;
    const storeOf = async (t: typeof parent, key: string): Promise<string | null> => {
      const areas = await t.exportSessionStorage();
      const area = areas.find((a) => a.origin === url);
      const idx = area?.keys.indexOf(key) ?? -1;
      return idx >= 0 ? (area!.values[idx] ?? null) : null;
    };
    // Child → parent: the opener proxy's postMessage crossed the wire.
    let from: string | null = null;
    for (let i = 0; i < 200 && from === null; i += 1) {
      from = await storeOf(parent, "from");
      if (from === null) await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(from, `{"hi":1}:${url}`, "parent saw child's message + origin");
    // Parent → child via e.source: the reply proxy routes back the same way.
    let ack: string | null = null;
    for (let i = 0; i < 200 && ack === null; i += 1) {
      ack = await storeOf(childTab, "ack");
      if (ack === null) await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(ack, "ack", "child received the e.source reply");
  } finally {
    await host.dispose();
    await close(server);
  }
});

void test("named traversable: a second open('u','w1') navigates the SAME tab", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    const u = req.url ?? "";
    res.end(
      u === "/a" || u === "/b"
        ? HTML(`<p>${u}</p>`)
        : u === "/p2"
          ? HTML(`<script>window.open('/b','w1')</script>`)
          : HTML(`<script>window.open('/a','w1')</script>`),
    );
  });
  const host = new TabHost();
  try {
    await host.active.navigate(`${url}/p1`);
    for (let i = 0; i < 200 && host.list().length < 2; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(host.list().length, 2, "'w1' registered a named tab");
    const w1 = host.list().find((t) => t.id !== 1)!;
    for (let i = 0; i < 200 && host.tab(w1.id)!.url !== `${url}/a`; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    // Second open with the same name REUSES the tab (no third tab).
    await host.tab(1)!.navigate(`${url}/p2`);
    for (let i = 0; i < 200 && host.tab(w1.id)!.url !== `${url}/b`; i += 1) {
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(host.list().length, 2, "named reuse spawned no extra tab");
    assert.equal(host.tab(w1.id)!.url, `${url}/b`, "the named tab navigated");
  } finally {
    await host.dispose();
    await close(server);
  }
});

void test("download lifecycle: chunked progress events + a failed download reports", async () => {
  const dir = mkdtempSync(join(tmpdir(), "be-dl-prog-"));
  const big = Buffer.alloc(200 * 1024, 0x61); // > 64KB ⇒ progress events
  const { server, url } = await serve((req, res) => {
    const u = req.url ?? "";
    if (u === "/big.bin") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end(big);
      return;
    }
    if (u === "/die") {
      req.socket.destroy(); // connection reset — the fetch throws
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(
        `<a id="big" href="/big.bin" download="big.bin">b</a>` +
          `<a id="die" href="/die" download="die.bin">d</a>`,
      ),
    );
  });
  try {
    const tab = new TabSession(1);
    tab.downloadsDir = dir;
    const events: { filename: string; state: string; bytes: number; error: string | null }[] = [];
    tab.onDownload = (f) =>
      events.push({ filename: f.filename, state: f.state, bytes: f.bytes, error: f.error });
    await tab.navigate(`${url}/home`);
    const click = async (id: string): Promise<void> => {
      const nid = [...tab.context.page!.dom.nodes.entries()].find(
        ([, n]) => n.kind === "element" && n.tag === "a" && n.attrs?.get("id") === id,
      )![0];
      tab.context.page!.runtime!.clickElement!(nid);
      await tab.context.drainIntents();
    };
    await click("big");
    const bigEvents = events.filter((e) => e.filename === "big.bin");
    assert.equal(bigEvents[0]!.state, "started");
    assert.equal(bigEvents[bigEvents.length - 1]!.state, "completed");
    const progresses = bigEvents.filter((e) => e.state === "progress");
    assert.ok(progresses.length >= 2, "200KB ⇒ multiple 64KB-chunk progress events");
    for (let i = 1; i < progresses.length; i += 1) {
      assert.ok(progresses[i]!.bytes > progresses[i - 1]!.bytes, "progress bytes increase");
    }
    const done = bigEvents[bigEvents.length - 1]!;
    assert.equal(done.bytes, 200 * 1024);
    assert.equal(readFileSync(join(dir, "big.bin")).byteLength, 200 * 1024);
    // A dead fetch reports 'failed' instead of vanishing silently.
    await click("die");
    const failed = events.filter((e) => e.state === "failed");
    assert.equal(failed.length, 1, "one failed-download event");
    assert.equal(failed[0]!.filename, "die.bin", "failed event carries the hint");
    assert.ok(failed[0]!.error !== null && failed[0]!.error !== "", "error message present");
    assert.equal(existsSync(join(dir, "die.bin")), false, "no file on failure");
  } finally {
    rmSync(dir, { recursive: true, force: true });
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// Referrer-Policy: element-level attrs override the document policy, which is
// itself set by the Referrer-Policy RESPONSE HEADER (header > meta > default).
// ---------------------------------------------------------------------------

void test("referrer-policy: element attrs + response header document policy", async () => {
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/p/home") {
      res.writeHead(200, {
        "content-type": "text/html",
        "referrer-policy": "no-referrer",
      });
      res.end(
        HTML(
          `<a id="o" href="/a1" referrerpolicy="unsafe-url" style="display:block;width:200px;height:40px">o</a>` +
            `<a id="d" href="/a2" style="display:block;width:200px;height:40px">d</a>` +
            `<form action="/f" referrerpolicy="origin">` +
              `<input id="s" type="submit" value="s">` +
            `</form>`,
        ),
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<p>land</p>`));
  });
  try {
    const tab = new TabSession(1);
    const click = async (id: string): Promise<void> => {
      const nid = [...tab.context.page!.dom.nodes.entries()].find(
        ([, n]) => n.kind === "element" && n.attrs?.get("id") === id,
      )![0];
      tab.context.page!.runtime!.clickElement!(nid);
      await tab.context.drainIntents();
      await tab.pump(2);
    };
    await tab.navigate(`${url}/p/home`);
    await click("o");
    assert.equal(
      seen.find((r) => r.url === "/a1")?.headers["referer"],
      `${url}/p/home`,
      "element referrerpolicy=unsafe-url beats the document's no-referrer",
    );
    await tab.navigate(`${url}/p/home`);
    await click("d");
    assert.equal(
      seen.find((r) => r.url === "/a2")?.headers["referer"],
      undefined,
      "no element attr ⇒ document header policy (no-referrer) applies",
    );
    await tab.navigate(`${url}/p/home`);
    await click("s");
    const fReq = seen.find((r) => r.url.startsWith("/f"));
    assert.equal(
      fReq?.headers["referer"],
      `${url}/`,
      "form referrerpolicy=origin sends the bare origin",
    );
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// Cross-tab focus: window.focus() / opener.focus() ride focusRequests through
// NavState → browser process → tab-strip activation (spec: focus a browsing
// context asks the OS window/chrome to bring it forward).
// ---------------------------------------------------------------------------

void test("focus: opener.focus() routes through chrome and re-activates the opener tab", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/popup"
        ? HTML(`<script>window.opener.focus();</script><p>pop</p>`)
        : HTML(`<script>window.open('/popup','_blank');</script>`),
    );
  });
  try {
    const host = new TabHost();
    try {
      await host.active.navigate(`${url}/shell`);
      // Popup opens (active = new tab), its boot script asks chrome to focus
      // the opener → the tab strip re-selects tab 1.
      for (
        let i = 0;
        i < 200 && !(host.list().length === 2 && host.list()[0]!.active);
        i += 1
      ) {
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(host.list().length, 2, "window.open spawned the popup tab");
      assert.equal(
        host.list().findIndex((t) => t.active),
        0,
        "opener.focus() re-selected the opener tab",
      );
    } finally {
      await host.dispose();
    }
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// Same-origin SCRIPTLESS child: iframe sandbox="allow-same-origin" keeps the
// origin but runs no runtime — contentDocument answers a read facade over
// the committed DomTree instead of null.
// ---------------------------------------------------------------------------

void test("frames: scriptless same-origin child answers contentDocument facade", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/child"
        ? `<html><body><p id="hi">facade-text</p><div class="x"><span>deep</span></div></body></html>`
        : HTML(
            `<iframe id="f" sandbox="allow-same-origin" src="/child" style="width:200px;height:60px"></iframe>` +
              `<script>` +
                `document.getElementById('f').addEventListener('load',function(){` +
                `var d=document.getElementById('f').contentDocument;` +
                `window.__fac=d===null?{t:'NULL'}:{` +
                `t:d.getElementById('hi').textContent.trim(),` +
                `tag:d.querySelector('.x span').tagName,` +
                `u:d.URL,` +
                `mode:d.compatMode,` +
                `eq:d.getElementById('hi')===d.querySelector('#hi'),` +
                `body:d.body.textContent.indexOf('facade-text')>=0` +
                `};` +
                `});` +
              `</script>`,
          ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    for (
      let i = 0;
      i < 100 && tab.context.page!.runtime!.globals?.["__fac"] === undefined;
      i += 1
    ) {
      await new Promise((r) => setTimeout(r, 20));
      await tab.pump(1);
    }
    const fac = tab.context.page!.runtime!.globals?.["__fac"] as
      | Record<string, unknown>
      | undefined;
    assert.ok(fac !== undefined && fac["t"] !== "NULL", "facade answered a document");
    assert.equal(fac["t"], "facade-text", "getElementById+textContent work");
    assert.equal(fac["tag"], "SPAN", "querySelector with descendant+class works");
    assert.equal(fac["eq"], true, "node identity is stable inside the facade");
    assert.equal(fac["body"], true, "document.body reads the child DOM");
    assert.equal(fac["mode"], "BackCompat");
    assert.ok(String(fac["u"]).endsWith("/child"), "document.URL is the child's");
  } finally {
    await close(server);
  }
});

// ---------------------------------------------------------------------------
// HTTP shell: GET /api/downloads surfaces the lifecycle event log to chrome
// that isn't Electron (spec boundary — chrome owns UI, content owns bytes).
// ---------------------------------------------------------------------------

void test("shell: GET /api/downloads exposes the download event log", async () => {
  const dir = mkdtempSync(join(tmpdir(), "be-dl-http-"));
  const { server, url } = await serve((req, res) => {
    if (req.url === "/f.txt") {
      res.writeHead(200, { "content-type": "application/octet-stream" });
      res.end("payload");
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(
        `<a id="g" href="/f.txt" download="g.txt" style="display:block;width:400px;height:200px">g</a>`,
      ),
    );
  });
  const { startAppServer } = await import("./server.js");
  const app = await startAppServer({ port: 0, downloadsDir: dir });
  try {
    await fetch(`${app.url}api/tabs/active/navigate`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url }),
    });
    // The link fills the viewport — a real coordinate click drives it.
    await fetch(`${app.url}api/tabs/active/click`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ x: 60, y: 60 }),
    });
    let downloads: { state: string; filename: string }[] = [];
    for (let i = 0; i < 100; i += 1) {
      const res = await fetch(`${app.url}api/downloads`);
      const body = (await res.json()) as {
        downloads: { state: string; filename: string }[];
      };
      downloads = body.downloads;
      if (downloads.some((d) => d.state === "completed")) break;
      await fetch(`${app.url}api/tabs/active/pump`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      });
      await new Promise((r) => setTimeout(r, 20));
    }
    // One row per file: started → progress → completed update the same record.
    const rows = downloads.filter((d) => d.filename === "g.txt");
    assert.equal(rows.length, 1, "lifecycle events collapse into a single download row");
    const done = downloads.find((d) => d.state === "completed");
    assert.equal(done?.filename, "g.txt", "completed event reached chrome");
    assert.equal(readFileSync(join(dir, "g.txt"), "utf8"), "payload", "bytes landed");
  } finally {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
    await close(server);
  }
});
