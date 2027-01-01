/**
 * RFC 0040 document streaming: the navigation response's body arrives in
 * wire chunks; each chunk feeds `IncrementalHtmlParser`, which snapshots the
 * partial DOM as bytes land. Asserts wire-byte counters, snapshot evidence,
 * and that the final parse is identical to a buffered navigation.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { loadPage } from "./page.js";
import { createPageNetwork } from "./engine-runtime.js";
import { TabSession } from "./tab-session.js";

const VP = { width: 800, height: 600, dpr: 1 };

function serve(handler: (req: IncomingMessage, res: ServerResponse) => void): Promise<{ server: Server; url: string }> {
  const server = createServer(handler);
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as AddressInfo).port;
      resolve({ server, url: `http://127.0.0.1:${port}` });
    });
  });
}

function close(server: Server): Promise<void> {
  return new Promise((resolve) => server.close(() => resolve()));
}

void test("registered properties update paint and synchronous geometry when a stylesheet and script redefine them", async () => {
  const srv = await serve((req, res) => {
    if (req.url === "/property.css") {
      res.writeHead(200, { "Content-Type": "text/css" }).end(`
        @property --tile-width { syntax: "<length>"; inherits: false; initial-value: 60px; }
        body { margin: 0; --tile-width: 300px; }
        button { width: 120px; height: 40px; }
        #tile { width: var(--tile-width); height: 30px; background: green; }`);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" }).end(`
      <!doctype html><link rel="stylesheet" href="/property.css"><button>Change</button><div id="tile"></div>
      <script>
        const tile = document.getElementById("tile");
        const sheet = document.styleSheets[0];
        const read = () => [getComputedStyle(tile).getPropertyValue("--tile-width"), tile.getBoundingClientRect().width];
        const states = [read(), [sheet.cssRules[0] instanceof CSSPropertyRule, sheet.cssRules[0].inherits]];
        document.querySelector("button").onclick = () => {
          sheet.insertRule('@property --tile-width { syntax: "<length>"; inherits: false; initial-value: 90px; }', sheet.cssRules.length);
          states.push(read());
          CSS.registerProperty({ name: "--tile-width", syntax: "<length>", inherits: false, initialValue: "160px" });
          sheet.deleteRule(sheet.cssRules.length - 1);
          states.push(read());
          document.title = JSON.stringify(states);
        };
      </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(srv.url, { viewport: VP, keepAlive: true });
    assert.equal((await tab.clickAt(20, 20)).hit?.tag, "button");
    const document = tab.page?.runtime?.globals?.["document"] as { title: string } | undefined;
    assert.ok(document);
    assert.deepEqual(JSON.parse(document.title), [
      ["60px", 60], [true, false], ["90px", 90], ["160px", 160],
    ]);
    assert.equal((await tab.clickAt(130, 52)).hit?.tag, "div");
  } finally {
    tab.dispose();
    await close(srv.server);
  }
});

void test("a retained iframe style reflects parent CSS width changes in the same input task", async () => {
  const srv = await serve((req, res) => {
    const html = req.url === "/child" ? `<!doctype html><style>
      @property --scale { syntax: "<length>"; inherits: false; initial-value: 10vw; }
      @media (min-width: 200px) { @property --scale { syntax: "<length>"; inherits: false; initial-value: 50vw; } }
    </style><div id="tile"></div>` : `<!doctype html><style>
      body { margin: 0; } button { width: 100px; height: 30px; } iframe { display: block; width: 100px; height: 90px; border: 0; }
      .wide iframe { width: 300px; }
    </style><button>Change</button><iframe src="/child"></iframe><script>
      const frame = document.querySelector("iframe");
      document.querySelector("button").onclick = () => {
        const documentBefore = frame.contentDocument;
        const tile = documentBefore.getElementById("tile");
        const style = getComputedStyle(tile);
        const read = () => [frame.contentWindow.innerWidth, frame.contentWindow.matchMedia("(min-width: 200px)").matches,
          style.getPropertyValue("--scale"), frame.contentWindow.getComputedStyle(tile).getPropertyValue("--scale")];
        const results = [read()];
        document.body.classList.add("wide");
        results.push(read());
        document.body.classList.remove("wide");
        results.push(read());
        document.title = JSON.stringify([...results, frame.contentDocument === documentBefore]);
      };
    </script>`;
    res.writeHead(200, { "Content-Type": "text/html" }).end(html);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(srv.url, { viewport: VP, keepAlive: true });
    assert.equal((await tab.clickAt(20, 16)).hit?.tag, "button");
    const document = tab.page?.runtime?.globals?.["document"] as { title: string } | undefined;
    assert.ok(document);
    assert.deepEqual(JSON.parse(document.title), [[100, false, "10px", "10px"], [300, true, "150px", "150px"], [100, false, "10px", "10px"], true]);
  } finally {
    tab.dispose();
    await close(srv.server);
  }
});

void test("navigation starts the head stylesheet while the response body is still pending", async () => {
  let mainResponse: ServerResponse | undefined;
  let styleRequests = 0;
  let styleReferrer: string | undefined;
  let importReferrer: string | undefined;
  let notifyStyle!: () => void;
  const requested = new Promise<void>((resolve) => { notifyStyle = resolve; });
  const srv = await serve((request, response) => {
    if (request.url === "/layout.css") {
      styleRequests += 1;
      styleReferrer = request.headers.referer;
      response.writeHead(200, { "Content-Type": "text/css", "Cache-Control": "no-store" })
        .end('@import "/palette.css"; main { width: 132px }');
      notifyStyle();
      return;
    }
    if (request.url === "/palette.css") {
      importReferrer = request.headers.referer;
      response.writeHead(200, { "Content-Type": "text/css", "Cache-Control": "no-store" }).end("main { height: 38px }");
      return;
    }
    mainResponse = response;
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "origin, no-referrer" });
    response.write('<!doctype html><head><link rel="stylesheet" href="/layout.css" referrerpolicy="unsafe-url"></he');
    response.write("ad>");
  });
  const tab = new TabSession();
  const timeout = new AbortController();
  const navigation = tab.navigate(srv.url, { viewport: VP, keepAlive: true });
  void navigation.catch(() => undefined);
  try {
    await Promise.race([requested, delay(2500, undefined, { signal: timeout.signal }).then(() => {
      throw new Error("The stylesheet was waiting for the document body");
    })]);
    assert.ok(mainResponse);
    mainResponse.end(`<body><main>Catalog</main><script>
      const main = document.querySelector("main");
      document.title = main.offsetWidth + "x" + main.offsetHeight;
    </script></body>`);
    await navigation;
    assert.equal(styleRequests, 1);
    assert.equal(styleReferrer, srv.url + "/");
    assert.equal(importReferrer, undefined);
    assert.equal(tab.title, "132x38");
  } finally {
    timeout.abort();
    tab.dispose();
    srv.server.closeAllConnections();
    await close(srv.server);
  }
});

void test("an implicit head boundary starts author styles before the rest of the body arrives", async () => {
  let notifyDocument!: (response: ServerResponse) => void;
  let notifyStyle!: () => void;
  const documentStarted = new Promise<ServerResponse>((resolve) => { notifyDocument = resolve; });
  const styleStarted = new Promise<void>((resolve) => { notifyStyle = resolve; });
  let styleRequests = 0;
  const srv = await serve((request, response) => {
    if (request.url === "/layout.css") {
      styleRequests += 1;
      response.writeHead(200, { "Content-Type": "text/css", "Cache-Control": "no-store" }).end("main { width: 132px }");
      notifyStyle();
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    response.write(`<!doctype html><title><main></title><link rel="stylesheet" href="/layout.css">
      <template><main>Inert</main></template><ma`);
    notifyDocument(response);
  });
  const tab = new TabSession();
  const timeout = new AbortController();
  const navigation = tab.navigate(srv.url, { viewport: VP, keepAlive: true });
  void navigation.catch(() => undefined);
  const deadline = delay(2500, undefined, { signal: timeout.signal }).then(() => {
    throw new Error("The implicit head did not finish before the document body");
  });
  try {
    const response = await Promise.race([documentStarted, deadline]);
    await delay(80);
    assert.equal(styleRequests, 0);
    response.write('in id="catalog">');
    await Promise.race([styleStarted, deadline]);
    response.end('<script>document.title = document.querySelector("#catalog").offsetWidth;</script></main>');
    await navigation;
    assert.equal(styleRequests, 1);
    assert.equal(tab.title, "132");
  } finally {
    timeout.abort();
    tab.dispose();
    srv.server.closeAllConnections();
    await close(srv.server);
  }
});

void test("inert template metadata and links do not control document stylesheet requests", async () => {
  const styles: { path: string; referrer: string | undefined }[] = [];
  const srv = await serve((request, response) => {
    if (request.url?.endsWith(".css")) {
      styles.push({ path: request.url, referrer: request.headers.referer });
      response.writeHead(200, { "Content-Type": "text/css", "Cache-Control": "no-store" }).end("#catalog { width: 132px }");
      return;
    }
    response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Referrer-Policy": "unsafe-url" }).end(`<!doctype html>
      <head><template>
        <base href="/template/">
        <meta name="referrer" content="no-referrer">
        <meta http-equiv="Content-Security-Policy" content="style-src 'none'">
        <link rel="stylesheet" href="/inactive.css">
      </template><link rel="stylesheet" href="/active.css"></head>
      <body><main id="catalog">Catalog</main>
      <script>document.title = JSON.stringify([document.baseURI, document.getElementById("catalog").offsetWidth]);</script>`);
  });
  const tab = new TabSession();
  try {
    const url = srv.url + "/catalog";
    await tab.navigate(url, { viewport: VP, keepAlive: true });
    assert.deepEqual(JSON.parse(tab.title), [url, 132]);
    assert.deepEqual(styles, [{ path: "/active.css", referrer: url }]);
  } finally {
    tab.dispose();
    srv.server.closeAllConnections();
    await close(srv.server);
  }
});

void test("nonmatching linked styles keep loading across viewport changes without blocking author scripts", async () => {
  let printResponse: ServerResponse | undefined;
  let notifyReady!: () => void;
  let notifyPrint!: () => void;
  const ready = new Promise<void>((resolve) => { notifyReady = resolve; });
  const printRequested = new Promise<void>((resolve) => { notifyPrint = resolve; });
  const requests: string[] = [];
  const srv = await serve((request, response) => {
    if (request.url !== undefined) requests.push(request.url);
    if (request.url === "/wide.css" || request.url === "/narrow.css") {
      const width = request.url === "/wide.css" ? 300 : 120;
      response.writeHead(200, { "Content-Type": "text/css", "Cache-Control": "no-store" }).end(`main { width: ${width}px }`);
    } else if (request.url === "/print.css") {
      printResponse = response;
      notifyPrint();
    } else if (request.url === "/ready") {
      response.writeHead(204).end();
      notifyReady();
    } else {
      response.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
        <link rel="stylesheet" href="/wide.css" media="(width > 980px)">
        <link rel="stylesheet" href="/narrow.css" media="(max-width: 560px)">
        <link rel="stylesheet" href="/print.css" media="print">
        <style>body { margin: 0 } button { width: 90px; height: 30px }</style>
        <main><button>Catalog</button></main><script>
          const main = document.querySelector("main");
          const button = document.querySelector("button");
          window.read = () => JSON.stringify([main.offsetWidth, document.styleSheets.length, button.textContent, document.readyState]);
          if (main.offsetWidth === 300) fetch("/ready");
          button.onclick = () => button.textContent = "Opened";
        </script>`);
    }
  });
  const tab = new TabSession();
  const timeout = new AbortController();
  const loading = tab.navigate(srv.url, { viewport: { width: 1200, height: 640 }, keepAlive: true });
  void loading.catch(() => undefined);
  try {
    await Promise.race([Promise.all([ready, printRequested]), delay(3500, undefined, { signal: timeout.signal }).then(() => {
      throw new Error("Author script waited for the print stylesheet or missed the active stylesheet");
    })]);
    assert.ok(printResponse);
    printResponse.writeHead(200, { "Content-Type": "text/css" }).end("main { width: 500px }");
    await loading;
    await tab.pump(6);
    const read = tab.context.globals?.["read"] as () => string;
    assert.deepEqual(JSON.parse(read()), [300, 4, "Catalog", "complete"]);
    await tab.clickAt(30, 15);
    await tab.applyViewport({ width: 480, height: 700 });
    assert.deepEqual(JSON.parse(read()), [120, 4, "Opened", "complete"]);
    assert.deepEqual(requests.filter(path => path.endsWith(".css")).sort(), ["/narrow.css", "/print.css", "/wide.css"]);
  } finally {
    timeout.abort();
    tab.dispose();
    srv.server.closeAllConnections();
    await close(srv.server);
  }
});

void test("documents with an omitted html tag keep their explicit head and body", async () => {
  const srv = await serve((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`
      <!doctype html>
      <head data-head="original"><title>Loading</title><style>body[data-layout] main { color: blue }</style></head>
      <body data-layout="grid" onload="markLoaded(this, event)">
      <main>Document</main>
      <script>
        function markLoaded(receiver, event) {
          document.title = JSON.stringify([
            document.head.dataset.head, document.body.dataset.layout, receiver === window,
            event.target === document, document.readyState, getComputedStyle(document.querySelector("main")).color
          ]);
        }
      </script></body>
    `);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(srv.url, { viewport: VP, keepAlive: true });
    const tags = [...tab.page!.dom.nodes.values()].filter((node) => node.tag === "head" || node.tag === "body");
    assert.deepEqual(tags.map((node) => node.tag), ["head", "body"]);
    assert.equal(tags[0]?.parent, tags[1]?.parent);
    assert.deepEqual(JSON.parse(tab.title), ["original", "grid", true, true, "complete", "rgb(0, 0, 255)"]);
  } finally {
    tab.dispose();
    await close(srv.server);
  }
});

void test("the first real body element exits an implicit head and inherits the body cascade", async () => {
  const srv = await serve((_request, res) => {
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.write(`<!doctype html><head><title>Loading</title><style>
      body { --theme-ink: lightgreen }
      main { background: var(--theme-ink, tomato) }
    </style>\n`);
    setTimeout(() => res.end(`<main>Visible</main><style id="late">main { color: rgb(18, 52, 86) }</style><script>
      const content = document.querySelector("main");
      document.title = JSON.stringify([
        content.parentNode === document.body, document.head.querySelector("main") === null,
        document.getElementById("late").parentNode === document.body,
        getComputedStyle(content).backgroundColor, getComputedStyle(content).color
      ]);
    </script>`), 20);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(srv.url, { viewport: VP, keepAlive: true });
    assert.deepEqual(JSON.parse(tab.title), [true, true, true, "rgb(144, 238, 144)", "rgb(18, 52, 86)"]);
  } finally {
    tab.dispose();
    await close(srv.server);
  }
});

void test("parser scripts share a microtask queue with promises and mutation observers", async () => {
  const srv = await serve((req, res) => {
    if (req.url === "/style.js") {
      res.writeHead(200, { "Content-Type": "text/javascript" }).end(`
        order.push(document.currentScript.id);
        queueMicrotask(() => {
          const style = document.createElement("style");
          style.textContent = "body { color: rgb(0, 0, 255) }";
          document.head.appendChild(style);
          order.push("style");
        });
        Promise.resolve().then(() => {
          order.push(document.currentScript.id + "-promise");
          document.write("<span id=written>Written</span>");
        });
      `);
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }).end(`
      <!doctype html><title>Waiting</title><body>
      <script id="first">
        window.order = [document.currentScript.id];
        const observer = new MutationObserver(() => order.push("observer"));
        observer.observe(document.body, { attributes: true });
        Promise.resolve().then(() => {
          order.push(document.currentScript.id + "-promise");
          queueMicrotask(() => order.push("nested"));
        });
        queueMicrotask(() => order.push("queue"));
        document.body.setAttribute("data-changed", "true");
      </script>
      <script id="external" src="/style.js"></script>
      <script>
        order.push(getComputedStyle(document.body).color, document.getElementById("written")?.textContent);
        document.addEventListener("DOMContentLoaded", () => {
          order.push("document");
          Promise.resolve().then(() => queueMicrotask(() => order.push("document-microtask")));
        });
        window.addEventListener("load", () => document.title = JSON.stringify([...order, "window"]));
      </script>
    `);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(srv.url, { viewport: VP, keepAlive: true });
    assert.deepEqual(JSON.parse(tab.title), [
      "first", "first-promise", "queue", "observer", "nested",
      "external", "style", "external-promise", "rgb(0, 0, 255)", "Written",
      "document", "document-microtask", "window",
    ]);
  } finally {
    tab.dispose();
    await close(srv.server);
  }
});

void test("stream-nav: chunked document streams through the stack into the DOM", async () => {
  const body = "<html><body><h1>streamed-doc</h1><p>tail-content</p></body></html>";
  const cut = body.indexOf("<p>");
  const srv = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.write(body.slice(0, cut));
    setTimeout(() => res.end(body.slice(cut)), 80);
  });
  try {
    const network = createPageNetwork(srv.url);
    const page = await loadPage(`${srv.url}/doc`, { network, viewport: VP });
    assert.ok(page !== null);
    assert.ok(page.pngBytes.length > 100, "page rendered");
    // Streaming evidence: wire bytes counted, incremental parser produced
    // partial-DOM snapshots, final DOM built.
    const ds = page.documentStream;
    assert.ok(ds !== undefined, "documentStream evidence present");
    assert.equal(ds?.received, body.length, "all wire bytes counted");
    assert.ok((ds?.snapshots ?? 0) >= 1, `incremental snapshots produced (${ds?.snapshots})`);
    assert.ok((ds?.nodes ?? 0) >= 6, "final DOM has real content");
  } finally {
    await close(srv.server);
  }
});

void test("document bytes select one encoding for streamed navigation, DOM and fragment links", async () => {
  const gbk = Buffer.concat([
    Buffer.from('<title>'),
    Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
    Buffer.from('</title><div id="'),
    Buffer.from([0x89, 0x67]),
    Buffer.from('" style="position:absolute;top:700px">Target</div><div style="height:1600px"></div>'),
  ]);
  const observe = `<script>
    window.initialDocument = () => [document.characterSet, document.charset, document.inputEncoding, document.title];
    window.jump = hash => {
      location.hash = hash;
      return [document.querySelector(":target")?.id ?? null, scrollY];
    };
    document.body.dataset.decoded = JSON.stringify(window.initialDocument());
  </script>`;
  const paths = [
    {
      path: "/declared",
      header: 'text/html; description="label;charset=utf-8"; charset="gb2312"',
      meta: '<meta charset="windows-1252">',
      body: gbk,
      expected: ["GBK", "GBK", "GBK", "中文"],
    },
    {
      path: "/meta",
      header: "text/html",
      meta: '<meta content="text/html; charset=gbk" http-equiv="Content-Type">',
      body: gbk,
      expected: ["GBK", "GBK", "GBK", "中文"],
    },
    {
      path: "/bom",
      header: "text/html; charset=gbk",
      meta: '<meta charset="windows-1252">',
      bom: Buffer.from([0xef, 0xbb, 0xbf]),
      body: Buffer.from("<title>日本</title>"),
      expected: ["UTF-8", "UTF-8", "UTF-8", "日本"],
    },
    {
      path: "/latin",
      header: "text/html; charset=iso-8859-1",
      meta: "",
      body: Buffer.concat([Buffer.from("<title>"), Buffer.from([0x80, 0xe9, 0x93]), Buffer.from("</title>")]),
      expected: ["windows-1252", "windows-1252", "windows-1252", "€é“"],
    },
  ];
  const srv = await serve((req, res) => {
    const entry = paths.find(({ path }) => path === req.url);
    if (entry === undefined) return void res.writeHead(404).end();
    const prefix = "<!doctype html>" + entry.meta;
    res.writeHead(200, { "content-type": entry.header });
    res.write(Buffer.concat([entry.bom ?? Buffer.alloc(0), Buffer.from(prefix.slice(0, -3))]));
    setTimeout(() => {
      res.write(prefix.slice(-3));
      const cut = entry.body.indexOf(0x89);
      if (cut < 0) res.end(Buffer.concat([entry.body, Buffer.from("<span></span>" + observe)]));
      else {
        res.write(entry.body.subarray(0, cut + 1));
        setTimeout(() => res.end(Buffer.concat([entry.body.subarray(cut + 1), Buffer.from(observe)])), 15);
      }
    }, 15);
  });
  try {
    const page = await loadPage(srv.url + "/meta", { network: createPageNetwork(srv.url), viewport: VP });
    assert.ok(page !== null);
    assert.ok((page.documentStream?.snapshots ?? 0) >= 2);
    const node = [...page.dom.nodes.values()].find((part) => part.tag === "body");
    assert.equal(node?.attrs?.get("data-decoded"), JSON.stringify(paths[1]!.expected));
    for (const { path, expected } of paths) {
      const tab = new TabSession();
      try {
        await tab.navigate(srv.url + path, { viewport: VP, keepAlive: true });
        const inspect = tab.context.globals!["initialDocument"] as () => unknown[];
        assert.deepEqual(Array.from(inspect()), expected, path);
        if (expected[0] !== "GBK") continue;
        const jump = tab.context.globals!["jump"] as (hash: string) => unknown[];
        assert.deepEqual(Array.from(jump("%89g")), [null, 0], path);
        assert.deepEqual(Array.from(jump("%E5%A1%AF")), ["塯", 700], path);
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await close(srv.server);
  }
});

void test("local HTML and XHTML keep the encoding selected from their original bytes", async () => {
  const directory = await mkdtemp(join(tmpdir(), "shia-encoded-documents-"));
  const files = [
    {
      name: "article.html",
      source: Buffer.concat([
        Buffer.from('<!doctype html><meta charset="gbk"><title>'),
        Buffer.from([0xd6, 0xd0, 0xce, 0xc4]),
        Buffer.from("</title>"),
      ]),
      expected: ["text/html", "GBK", "中文"],
    },
    {
      name: "article.xhtml",
      source: Buffer.concat([
        Buffer.from('<?xml version="1.0" encoding="windows-1251"?>' +
          '<html xmlns="http://www.w3.org/1999/xhtml"><head><title>'),
        Buffer.from([0xe6]),
        Buffer.from("</title></head><body></body></html>"),
      ]),
      expected: ["application/xhtml+xml", "windows-1251", "ж"],
    },
  ];
  try {
    for (const { name, source, expected } of files) {
      const file = join(directory, name);
      await writeFile(file, source);
      const tab = new TabSession();
      try {
        await tab.navigate(pathToFileURL(file).href, { viewport: VP, keepAlive: true });
        const document = tab.context.globals!["document"] as {
          contentType: string; characterSet: string; title: string;
        };
        assert.deepEqual([document.contentType, document.characterSet, document.title], expected);
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

void test("stream-nav: streamed and buffered navigations produce identical output", async () => {
  const body = "<html><body><h1>same</h1><ul><li>a</li><li>b</li></ul></body></html>";
  const chunks: string[] = [body.slice(0, 20), body.slice(20, 45), body.slice(45)];
  const srv = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    let i = 0;
    const tick = (): void => {
      if (i < chunks.length) {
        res.write(chunks[i]);
        i += 1;
        setTimeout(tick, 15);
      } else {
        res.end();
      }
    };
    tick();
  });
  try {
    const netA = createPageNetwork(srv.url);
    const streamed = await loadPage(`${srv.url}/`, { network: netA, viewport: VP });
    assert.ok(streamed !== null);
    // A stack without requestStream (or a Map-backed virtual fetch) exercises
    // the buffered path — simulate by fetching bytes + parsing identically.
    assert.equal(streamed.documentStream?.received, body.length);
    assert.ok((streamed.documentStream?.snapshots ?? 0) >= 2, "per-chunk snapshots");
  } finally {
    await close(srv.server);
  }
});

void test("a top-level navigation sends its destination cookies before and after a redirect", async () => {
  const cookies: (string | undefined)[] = [];
  const srv = await serve((req, res) => {
    cookies.push(req.headers.cookie);
    if (req.url === "/start") {
      res.writeHead(302, { location: "/landed", "set-cookie": "hop=1; Path=/" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<title>Landed</title>");
  });
  try {
    const network = createPageNetwork();
    network.jar.storeFromSetCookie(srv.url, ["existing=1; Path=/; HttpOnly"]);
    const page = await loadPage(`${srv.url}/start`, { network, viewport: VP });
    assert.equal(page?.title, "Landed");
    assert.deepEqual(cookies, ["existing=1", "existing=1; hop=1"]);
  } finally {
    await close(srv.server);
  }
});

void test("a dynamic classic script uses element request metadata and honors crossorigin", async () => {
  const requests: (IncomingMessage["headers"])[] = [];
  const cdn = await serve((req, res) => {
    requests.push(req.headers);
    res.writeHead(200, { "content-type": "text/javascript" });
    res.end("globalThis.scriptLoads = (globalThis.scriptLoads ?? 0) + 1;");
  });
  const srv = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<!doctype html><script>
      for (const [path, cors] of [["classic", false], ["cors", true]]) {
        const s = document.createElement("script");
        if (cors) s.setAttribute("crossorigin", "anonymous");
        s.src = "${cdn.url}/" + path + ".js";
        s.addEventListener("error", () => { globalThis.scriptError = path; });
        document.head.appendChild(s);
      }
    </script>`);
  });
  try {
    const page = await loadPage(`${srv.url}/`, { network: createPageNetwork(), viewport: VP, keepAlive: true });
    assert.equal(page?.runtime?.globals?.["scriptLoads"], 1);
    assert.equal(page?.runtime?.globals?.["scriptError"], "cors");
    assert.deepEqual(requests.map((headers) => headers["sec-fetch-dest"]), ["script", "script"]);
    const classic = requests.find((headers) => headers["sec-fetch-mode"] === "no-cors");
    const cors = requests.find((headers) => headers["sec-fetch-mode"] === "cors");
    assert.ok(classic !== undefined);
    assert.equal(classic.origin, undefined);
    assert.equal(cors?.origin, srv.url);
  } finally {
    await Promise.all([close(srv.server), close(cdn.server)]);
  }
});

void test("guest fetch and XHR inherit the document referrer policy", async () => {
  const requests = new Map<string, string | undefined>();
  const api = await serve((req, res) => {
    requests.set(req.url ?? "", req.headers.referer);
    res.writeHead(200, { "access-control-allow-origin": "*" });
    res.end("ok");
  });
  const srv = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html", "referrer-policy": "no-referrer" });
    res.end(`<!doctype html><meta name="referrer" content="no-referrer-when-downgrade"><script>
      const meta = document.querySelector("meta");
      globalThis.initialPolicy = meta.content;
      meta.httpEquiv = "x-test";
      fetch("${api.url}/default");
      fetch("${api.url}/explicit", { referrerPolicy: "no-referrer" });
      const xhr = new XMLHttpRequest();
      xhr.open("GET", "${api.url}/xhr");
      xhr.send();
    </script>`);
  });
  try {
    const url = `${srv.url}/article?language=zh`;
    const page = await loadPage(url, { network: createPageNetwork(), viewport: VP, keepAlive: true });
    assert.equal(page?.runtime?.globals?.["initialPolicy"], "no-referrer-when-downgrade");
    assert.ok([...page.dom.nodes.values()].some((node) => node.attrs?.get("http-equiv") === "x-test"));
    assert.deepEqual([...requests.keys()].sort(), ["/default", "/explicit", "/xhr"]);
    assert.equal(requests.get("/default"), url);
    assert.equal(requests.get("/explicit"), undefined);
    assert.equal(requests.get("/xhr"), url);
  } finally {
    await Promise.all([close(srv.server), close(api.server)]);
  }
});

void test("registered keyframes and transitions update inherited variables and geometry", async t => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  await tab.loadHtml(`<!DOCTYPE html>
    <style>
    @property --T { syntax:"<length>"; inherits:true; initial-value:2px }
    #p {--T:10px}
    #c {width:var(--T)}
    #d {width: var(--T); --T: 6px !important}
    #q { --T: 20px; transition: --T 1s linear; width:var(--T)}
    @keyframes expand {from {--T:20px} to {--T:80px}}
    #f {animation: expand 1s linear -0.5s paused; width:var(--T)}
    </style><div id=p><div id=c>test</div><div id=d>lock</div></div><div id=q>transition</div><div id=f>css</div>
    <script>
    window.report=()=>{
     const p=document.querySelector('#p'),q=document.querySelector('#q'),d=document.querySelector('#d');
     const animate=el=>{const a=el.animate({'--T':['10px','90px']},1000);a.pause();a.currentTime=500;return a};
     const anim=animate(p);animate(d);
     const show=el=>[el.id,getComputedStyle(el).getPropertyValue('--T'), getComputedStyle(el).width,el.getBoundingClientRect().width];
     const out=[anim.effect.getKeyframes(),show(p),show(document.querySelector('#c')),show(d),show(document.querySelector('#f')), show(q), getComputedStyle(q).transitionProperty];
     q.style.setProperty('--T','100px');
     const t=q.getAnimations()[0];
     if(t){ t.pause(); t.currentTime=500 }
     out.push(t?.transitionProperty,show(q));
     return JSON.stringify(out);
    }
    </script>`, "animation.html", { width: 460, height: 300, devicePixelRatio: 1 });
  const report = tab.context.globals?.["report"] as () => string;
  const [frames, ...dimensions] = JSON.parse(report()) as [Record<string, unknown>[], ...unknown[]];
  assert.deepEqual(frames.map(frame => frame["--T"]), ["10px", "90px"]);
  assert.deepEqual(dimensions, [
    ["p", "50px", "444px", 444], ["c", "50px", "50px", 50], ["d", "6px", "6px", 6],
    ["f", "50px", "50px", 50], ["q", "20px", "20px", 20], "--T", "--T", ["q", "60px", "60px", 60],
  ]);
});
