import { DocumentImageCache } from "./document-image-cache.js";
import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { fragmentBorderBox } from "@browser-engine/layout";
import { encodePng } from "@browser-engine/test-harness";
import { TabSession } from "./tab-session.js";

async function serve(t: test.TestContext, handler: (request: IncomingMessage, response: ServerResponse) => void): Promise<string> {
  const server = createServer(handler);
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function until(tab: TabSession, predicate: () => boolean, label: string): Promise<void> {
  const deadline = performance.now() + 3200;
  while (!predicate() && performance.now() < deadline) {
    await tab.pump(1, { settleMs: 10 });
    await delay(10);
  }
  assert.ok(predicate(), label);
}

function within<T>(task: Promise<T>, label: string): Promise<T> {
  return Promise.race([task, delay(2800, undefined, { ref: false }).then(() => { throw new Error(label); })]);
}

function sendImage(response: ServerResponse, width: number, height = 32): void {
  response.setHeader("content-type", "image/svg+xml");
  response.setHeader("cache-control", "no-store");
  response.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="blue"/></svg>`);
}

void test("streamed PNG dimensions participate in layout before pixels and cancel with the old image source", async (t) => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  const png = encodePng({ width: 96, height: 48, data: new Uint8Array(96 * 48 * 4).fill(255) });
  const transfers = new Map<string, ServerResponse>();
  const canceled = new Set<string>();
  const url = await serve(t, (request, response) => {
    const path = request.url ?? "/";
    if (path.endsWith(".png")) {
      transfers.set(path, response);
      response.once("close", () => { if (!response.writableEnded) canceled.add(path); });
      response.writeHead(200, { "content-type": "image/png", "content-length": png.length, "cache-control": "no-store" });
      response.write(png.subarray(0, 12));
      setTimeout(() => { if (!response.destroyed) response.write(png.subarray(12, 43)); }, 15);
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <style>body,p{margin:0}img{display:block}</style><p id="after">After</p>
      <script>
        const image = new Image();
        const events = [];
        image.onload = () => events.push('load');
        image.onerror = () => events.push('error');
        window.selectImage = path => { document.body.prepend(image); image.srcset = path + ' 2x'; };
        window.imageStatus = () => JSON.stringify([image.naturalWidth, image.naturalHeight, image.complete,
          new URL(image.currentSrc || location.href).pathname, events]);
      </script>`);
  });
  await tab.navigate(url);
  const globals = tab.context.globals as { selectImage(path: string): void; imageStatus(): string };
  const expected = (path: string, complete: boolean) => JSON.stringify([48, 24, complete, path, complete ? ["load"] : []]);
  globals.selectImage("/old.png");
  await until(tab, () => globals.imageStatus() === expected("/old.png", false), "PNG size should be known with the tail withheld");
  const paragraph = [...tab.page!.dom.nodes.values()].find(node => node.attrs?.get("id") === "after")!;
  assert.equal(fragmentBorderBox(tab.page!.fragmentTree, paragraph.id)?.y, 24);
  assert.equal(transfers.get("/old.png")?.writableEnded, false);
  globals.selectImage("/current.png");
  await until(tab, () => globals.imageStatus() === expected("/current.png", false) && canceled.has("/old.png"), "source change should discard the old transfer and publish the new size");
  transfers.get("/current.png")!.end(png.subarray(43));
  await until(tab, () => globals.imageStatus() === expected("/current.png", true), "only the complete current image should fire load");
});

void test("eager images outside the paint budget settle before window load without starting lazy or inert images", async (t) => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  const downloaded = new Map<string, number>();
  const png = encodePng({ width: 12, height: 6, data: new Uint8Array(12 * 6 * 4).fill(255) });
  const count = 225;
  const images = Array.from({ length: count }, (_, id) => `<img src="/images/${id}.png" width="12" height="6">`).join("");
  const url = await serve(t, (request, response) => {
    const path = request.url ?? "/";
    if (path.startsWith("/images/")) {
      downloaded.set(path, (downloaded.get(path) ?? 0) + 1);
      response.writeHead(200, { "content-type": "image/png", "content-length": png.length, "cache-control": "no-store" }).end(png);
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <style>img{display:block;margin-bottom:32px}</style>
      <template><img src="/images/inert.png"></template>
      <img src="/images/hidden.png" style="display:none">${images}
      <img id="lazy" loading="lazy" src="/images/lazy.png"><script>
        const eager = Array.from(document.querySelectorAll('img:not(#lazy)'));
        let loads = 0;
        for (const image of eager) image.addEventListener('load', () => loads++);
        addEventListener('load', () => {
          window.atLoad = JSON.stringify([loads, eager.filter(image => image.complete && image.naturalWidth === 12).length]);
        });
      </script>`);
  });
  await tab.navigate(url, { viewport: { width: 560, height: 430 } });
  assert.equal(tab.context.globals?.["atLoad"], JSON.stringify([count + 1, count + 1]));
  assert.equal(downloaded.size, count + 1);
  assert.equal(downloaded.get("/images/hidden.png"), 1);
  assert.ok([...downloaded.values()].every(hits => hits === 1));
  assert.ok((tab.page?.decodedImages?.size ?? 0) < count);
});

void test("image preloads select early, release withdrawn requests and hand a held transfer to an image", async (t) => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  const requested = new Map<string, ServerResponse[]>();
  const abandoned = new Set<string>();
  const url = await serve(t, (request, response) => {
    const path = request.url ?? "/";
    if (path.endsWith(".svg")) {
      const matches = requested.get(path) ?? [];
      requested.set(path, matches);
      matches.push(response);
      if (path.endsWith("cover.svg") || path.endsWith("drop.svg")) {
        response.on("close", () => { if (!response.writableEnded) abandoned.add(path); });
      } else if (path.endsWith("failure.svg")) {
        response.writeHead(404, { "cache-control": "no-store" }).end();
      } else {
        sendImage(response, 90);
      }
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><head>
      <base href="/gallery/">
      <link id="cover" rel="preload" as="image" href="cover.svg">
      <link id="responsive" rel="preload" as="image" href="fallback.svg"
        imagesrcset="low.svg 80w, high.svg 160w, extra.svg 320w" imagesizes="80px">
      <link rel="preload" as="image" href="wide.svg" media="(min-width: 700px)">
      <link rel="preload" as="image" href="unknown.svg" type="application/octet-stream">
      <style>body { margin: 0 } button { width: 100px; height: 40px }</style></head><body>
      <div id="group"><link rel="preload" as="image" href="drop.svg"></div>
      <button id="attach">Attach</button><button id="dynamic">Dynamic</button>
      <script>
        window.events = [];
        window.addEventListener("load", () => events.push("window"));
        document.getElementById("responsive").onload = () => events.push("responsive");
        document.getElementById("cover").onload = () => events.push("removed");
        window.resourcePreload = () => {
          const timing = performance.getEntriesByName(location.origin + "/gallery/high.svg", "resource")[0];
          return timing instanceof PerformanceResourceTiming && timing.initiatorType === "link" && timing.transferSize > 0;
        };
        const img = new Image();
        img.onload = () => events.push("image");
        window.widthOfImage = () => img.naturalWidth;
        document.getElementById("attach").onclick = () => {
          document.getElementById("cover").remove();
          document.getElementById("group").remove();
          img.src = "cover.svg";
          document.body.append(img);
        };
        document.getElementById("dynamic").onclick = () => {
          for (const name of ["success", "failure"]) {
            const link = document.createElement("link");
            link.rel = "preload";
            link.as = "image";
            link.href = name + ".svg";
            link.onload = () => events.push(name + ":load");
            link.onerror = () => events.push(name + ":error");
            document.head.append(link);
          }
        };
      </script>`);
  });
  await within(tab.navigate(url, { viewport: { width: 400, height: 260, devicePixelRatio: 2 } }), "preloads delayed document load");
  const globals = tab.context.globals as { events: string[]; resourcePreload: () => boolean; widthOfImage: () => number };
  const cover = "/gallery/cover.svg";
  const drop = "/gallery/drop.svg";
  await until(tab, () => requested.has(cover) && requested.has(drop) && globals.events.includes("responsive"), "the three eligible preloads should start before an image is attached");
  assert.deepEqual([...requested.keys()].sort(), [cover, drop, "/gallery/high.svg"].sort());
  assert.ok(globals.events.includes("window"));
  assert.equal(globals.resourcePreload(), true);

  await within(tab.clickAt(27, 20), "inserting an image waited for its existing preload");
  await until(tab, () => abandoned.has(drop), "removing the last preload owner closes the pending transfer");
  assert.equal(abandoned.has(cover), false);
  assert.equal(requested.get(cover)?.length, 1);
  sendImage(requested.get(cover)![0]!, 64);
  await until(tab, () => globals.widthOfImage() === 64 && globals.events.includes("image"), "the attached image receives the original response");
  assert.equal(globals.events.includes("removed"), false);

  await tab.clickAt(145, 20);
  await until(tab, () => globals.events.includes("success:load") && globals.events.includes("failure:error"), "both dynamic link events should be delivered");
  assert.equal(requested.get("/gallery/success.svg")?.length, 1);
  assert.equal(requested.get("/gallery/failure.svg")?.length, 1);
  assert.equal(requested.get(cover)?.length, 1);
});

void test("same-URL image preloads share only matching request modes and credentials", async (t) => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  const requests: { origin: string | undefined; cookie: string | undefined }[] = [];
  const images = await serve(t, (request, response) => {
    const { origin, cookie } = request.headers;
    requests.push({ origin, cookie });
    response.setHeader("Access-Control-Allow-Origin", owner);
    response.setHeader("Access-Control-Allow-Credentials", "true");
    sendImage(response, origin === undefined ? 61 : cookie === undefined ? 62 : 63);
  });
  const owner = await serve(t, (_request, response) => {
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <link id="hint" rel="preload" as="image" crossorigin="anonymous" href="${images}/same.svg">
      <style>body { margin: 0 }button { width: 100px; height: 40px }</style>
      <button>Attach</button><canvas width="1" height="1"></canvas><script>
        document.getElementById("hint").onload = () => window.hintLoaded = true;
        const imageElements = [];
        document.querySelector("button").onclick = () => {
          for (const mode of ["anonymous", "use-credentials", null]) {
            const image = document.createElement("img");
            if (mode !== null) image.crossOrigin = mode;
            image.src = "${images}/same.svg";
            document.body.append(image);
            imageElements.push(image);
          }
        };
        window.widths = () => JSON.stringify(imageElements.map(image => image.naturalWidth));
        window.readPixel = index => {
          const canvas = document.querySelector("canvas");
          canvas.width = 1;
          const ctx = canvas.getContext("2d");
          ctx.drawImage(imageElements[index], 0, 0);
          try { return ctx.getImageData(0, 0, 1, 1).data[2]; }
          catch (error) { return error.name; }
        };
      </script>`);
  });
  tab.network.jar.storeFromSetCookie(images, ["probe=1; Path=/"]);
  await tab.navigate(owner);
  const globals = tab.context.globals as { hintLoaded?: boolean; widths: () => string; readPixel: (index: number) => unknown };
  await until(tab, () => globals.hintLoaded === true, "a preloaded anonymous body completes before insertion");
  assert.deepEqual(requests, [{ origin: owner, cookie: undefined }]);
  await tab.clickAt(25, 17);
  await until(tab, () => globals.widths() === "[62,63,61]", "three credential modes select their own response");
  assert.deepEqual(requests.map(({ origin, cookie }) => [origin ?? "", cookie ?? ""].join(" ")).sort(),
    [`${owner} `, `${owner} probe=1`, " probe=1"].sort());
  assert.deepEqual([0, 1, 2].map(index => globals.readPixel(index)), [255, 255, "SecurityError"]);
});

void test("an integrity failure for an image preload does not supply an unverified body", async (t) => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  let requests = 0;
  const owner = await serve(t, (request, response) => {
    if (request.url === "/photo.svg") {
      requests++;
      sendImage(response, 80);
      return;
    }
    response.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <link id="hint" rel="preload" as="image" href="/photo.svg" integrity="sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=">
      <style>body { margin: 0 } button { width: 100px; height: 40px }</style>
      <button>Attach</button><script>
        document.getElementById("hint").onerror = () => window.hintFailed = true;
        const image = document.createElement("img");
        document.querySelector("button").onclick = () => {
          image.src = "/photo.svg";
          document.body.append(image);
        };
        window.widthOfImage = () => image.naturalWidth;
      </script>`);
  });
  await tab.navigate(owner);
  const globals = tab.context.globals as { hintFailed?: boolean; widthOfImage: () => number };
  await until(tab, () => globals.hintFailed === true, "the preload rejects the incorrect digest");
  assert.equal(requests, 1);
  await tab.clickAt(30, 20);
  await until(tab, () => globals.widthOfImage() === 80, "the request with no integrity metadata loads independently");
  assert.equal(requests, 2);
});

void test("final Link headers preload during document streaming and share the committed image scope", async (t) => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  const requested: { path: string; destination?: string }[] = [];
  const held = new Map<string, ServerResponse>();
  let cancelled = false;
  const owner = await serve(t, (request, response) => {
    const path = request.url ?? "/";
    requested.push({ path, ...(request.headers["sec-fetch-dest"] === undefined ? {} : { destination: String(request.headers["sec-fetch-dest"]) }) });
    if (path === "/start") {
      response.writeHead(302, { Location: "/poster/page", Link: "</redirect-only.svg>; rel=preload; as=image" }).end();
    } else if (path === "/poster/page") {
      response.writeHead(200, {
        "content-type": "text/html",
        "cache-control": "no-store",
        link: [
          '<hero,art.svg>; rel="preload"; rel=alternate; as=image; title="one, two; \\"three\\""',
          '<fallback.svg>; rel=preload; as=image; imagesrcset="small.svg 80w, large.svg 160w"; imagesizes="80px"',
          '<wide.svg>; rel=preload; as=image; media="(min-width: 700px)"',
          '<other.svg>; rel=preload; as=image; anchor="/different"',
          '<unsupported.svg>; rel=preload; as=image; type="application/octet-stream"',
          '<idle.svg>; rel=preload; as=image',
        ],
      });
      response.flushHeaders();
      held.set(path, response);
    } else if (path === "/poster/idle.svg" && !held.has(path)) {
      held.set(path, response);
      response.on("close", () => { cancelled = !response.writableEnded; });
    } else if (path === "/away") {
      response.writeHead(200, { "content-type": "text/html" }).end("<!doctype html><title>Away</title>");
    } else if (path.endsWith(".svg")) {
      sendImage(response, path.endsWith("large.svg") ? 160 : 64);
    } else {
      response.writeHead(404).end();
    }
  });
  const page = "/poster/page";
  const hero = "/poster/hero,art.svg";
  const large = "/poster/large.svg";
  const idle = "/poster/idle.svg";
  const loading = tab.navigate(owner + "/start", { viewport: { width: 400, height: 260, devicePixelRatio: 2 } });
  const receivedAllHints = () => [hero, large, idle].every(path => requested.some(req => req.path === path));
  await until(tab, receivedAllHints, "final response hints reach the origin before the HTML body");
  assert.equal(held.get(page)?.writableEnded, false);
  assert.deepEqual(requested.filter(req => req.destination === "image").map(req => req.path).sort(), [hero, large, idle].sort());

  held.get(page)!.end(`<!doctype html><base href="/elsewhere/"><title>Poster</title>
    <img id="poster" src="${hero}"><img id="large" src="${large}">
    <script>
      window.inspect = () => JSON.stringify([document.getElementById("poster").naturalWidth, document.getElementById("large").naturalWidth]);
    </script>`);
  await within(loading, "finishing the document waited for an unconsumed Link hint");
  const globals = tab.context.globals as { inspect: () => string };
  await until(tab, () => globals.inspect() === "[64,160]", "the committed images share the header transfers");
  assert.equal(tab.url, owner + page);
  assert.equal(requested.filter(req => req.path === hero).length, 1);
  assert.equal(requested.filter(req => req.path === large).length, 1);

  await tab.navigate(owner + "/away");
  await until(tab, () => cancelled, "departing the document releases the unfinished header preload");
  assert.equal(requested.filter(req => req.path === idle).length, 1);
  await tab.back();
  await until(tab, () => requested.filter(req => req.path === idle).length === 2, "retained document reacquires its remaining header hint");
  assert.equal(tab.context.globals, globals);
  assert.equal(requested.filter(req => req.path === hero).length, 1);
  assert.equal(requested.filter(req => req.path === large).length, 1);
});

void test("response image hints respect CSP and exclude attachment responses", async (t) => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  let externalRequests = 0;
  const external = await serve(t, (_request, response) => {
    externalRequests++;
    sendImage(response, 90);
  });
  const requested: string[] = [];
  const owner = await serve(t, (request, response) => {
    const path = request.url ?? "/";
    requested.push(path);
    if (path === "/attachment") {
      response.writeHead(200, { "content-type": "text/html", "content-disposition": 'attachment; filename="file.html"',
        link: '</attachment-image.svg>; rel=preload; as=image' }).end("<!doctype html><title>Attachment</title>");
    } else if (path === "/local-redirect.svg") {
      response.writeHead(302, { Location: external + "/cross-origin.svg" }).end();
    } else {
      response.writeHead(200, [
        "content-type", "text/html",
        "content-security-policy", "img-src 'self'",
        "content-security-policy", "default-src * 'unsafe-inline'",
        "link", `<${external}/blocked.svg>; rel=preload; as=image, </local-redirect.svg>; rel=preload; as=image`,
      ]).end(`<!doctype html><title>Allowed</title><script>
        const image = new Image();
        image.onerror = () => window.blocked = true;
        image.src = "/local-redirect.svg";
      </script>`);
    }
  });
  await tab.navigate(owner);
  const globals = tab.context.globals as { blocked?: boolean };
  await until(tab, () => globals.blocked === true, "the image receives the preloaded redirect failure");
  assert.equal(requested.filter(path => path === "/local-redirect.svg").length, 1);
  await tab.navigate(owner + "/attachment", { suppressAttachment: true });
  await tab.pump(1);
  assert.equal(externalRequests, 0);
  assert.equal(requested.includes("/attachment-image.svg"), false);
  assert.equal(tab.url, owner + "/");
});

void test("response and HTML image claims share matching CORS credentials only", async (t) => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  const method = new Map<string, string | undefined>();
  const requests: { origin: string | undefined; cookie: string | undefined }[] = [];
  const assetOrigin = await serve(t, (request, response) => {
    if (request.url === "/set-cookie") {
      response.writeHead(200, { "content-type": "text/html", "set-cookie": "probe=1; Path=/" })
        .end("<!doctype html><title>Seed</title>");
      return;
    }
    requests.push({ origin: request.headers.origin, cookie: request.headers.cookie });
    method.set(request.url ?? "", request.headers["sec-fetch-dest"]);
    response.setHeader("access-control-allow-origin", documentOrigin);
    response.setHeader("access-control-allow-credentials", "true");
    sendImage(response, request.headers.cookie === undefined ? 64 : 80);
  });
  const documentOrigin = await serve(t, (_request, response) => {
    response.writeHead(200, { "content-type": "text/html", "cache-control": "no-store",
      link: `<${assetOrigin}/cover.svg>; rel=preload; as=image; crossorigin`,
    }).end(`<!doctype html><style>body { margin: 0 } button { width: 100px; height: 40px }</style>
      <button>Attach</button><script>
        const images = [];
        document.querySelector("button").onclick = () => {
          for (const mode of ["anonymous", "use-credentials"]) {
            const image = new Image();
            image.crossOrigin = mode;
            image.src = "${assetOrigin}/cover.svg";
            images.push(image);
            document.body.append(image);
          }
        };
        window.widths = () => JSON.stringify(images.map(image => image.naturalWidth));
        window.hinted = () => performance.getEntriesByName("${assetOrigin}/cover.svg")[0]?.initiatorType === "link";
      </script>`);
  });
  await tab.navigate(assetOrigin + "/set-cookie");
  await tab.navigate(documentOrigin);
  const globals = tab.context.globals as { widths: () => string; hinted: () => boolean };
  await until(tab, globals.hinted, "the anonymous header preload is available before insertion");
  assert.deepEqual(requests, [{ origin: documentOrigin, cookie: undefined }]);
  assert.equal(method.get("/cover.svg"), "image");
  await tab.clickAt(20, 15);
  await until(tab, () => globals.widths() === "[64,80]", "the credentialed image has its own response");
  assert.deepEqual(requests, [
    { origin: documentOrigin, cookie: undefined },
    { origin: documentOrigin, cookie: "probe=1" },
  ]);
});

void test("background image budget keeps selected and document bytes while discarding superseded sources", () => {
  const image = new Uint8Array(1024 * 1024);
  const active = new Uint8Array(1024 * 1024);
  const cache = new DocumentImageCache(["document", image]);
  cache.set("active", active);
  for (let i = 0; i < 16; i++) cache.set("old" + i, new Uint8Array(512 * 1024));
  const revision = cache.revision;
  cache.setBackground(true);
  cache.trim(new Set(["active"]));
  assert.equal(cache.byteLength, 2 * 1024 * 1024);
  assert.equal(cache.size, 2);
  assert.equal(cache.get("active"), active);
  assert.equal(cache.get("document"), image);
  assert.equal(cache.revision, revision);
  cache.setBackground(false);
  cache.set("active", new Uint8Array(4));
  assert.equal(cache.byteLength, image.length + 4);
  assert.ok(cache.revision > revision);
});
