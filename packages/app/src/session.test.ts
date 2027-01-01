/**
 * RFC 0010 evidence: structured session history, the guest↔host navigation
 * bridge, storage lifetimes, fragment navigation, scroll restoration — end
 * to end over a real local `node:http` server.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";

import { decodePng, encodePng } from "@browser-engine/test-harness";
import { TabSession } from "./tab-session.js";
import { IsolatedFrame } from "./isolated-frame.js";
import { BrowsingContext } from "./browsing-context.js";
import {
  LocalStorageRegistry,
  SessionHistory,
  SessionHost,
  sameDocumentUrl,
  fragmentOf,
} from "./session.js";

process.env["BROWSER_ENGINE_USE_CURL"] = "0";

interface Seen {
  readonly url: string;
  readonly headers: Record<string, string | string[] | undefined>;
}

function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const server = createServer((req, res) => {
    seen.push({ url: req.url ?? "", headers: { ...req.headers } });
    handler(req, res);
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

// ---------------------------------------------------------------------------
// SessionHistory unit semantics
// ---------------------------------------------------------------------------

void test("history: push truncates forward entries, traverse restores in order", () => {
  const h = new SessionHistory();
  h.push("https://a/1", "one");
  h.push("https://a/2", "two");
  h.push("https://a/3", "three");
  assert.equal(h.length, 3);
  assert.equal(h.traverse(-2)?.url, "https://a/1");
  h.push("https://a/4", "four");
  assert.equal(h.length, 2, "forward branch truncated on new commit");
  assert.equal(h.current?.url, "https://a/4");
});

void test("history: scroll positions ride entries; pushState hops share the document", () => {
  const h = new SessionHistory();
  const doc = h.push("https://a/", "doc");
  h.recordScroll(400);
  h.pushStateEntry("https://a/#s2", { tab: 2 });
  assert.equal(h.length, 2);
  assert.equal(h.traverse(-1)?.documentKey, doc.documentKey, "same-doc traversal keeps the key");
  assert.equal(h.current?.scrollY, 400, "scroll restored from the entry");
});

void test("host: pushState updates URL synchronously, rejects cross-origin", () => {
  const host = new SessionHost();
  host.commit("https://a.example/path");
  host.pushState({ x: 1 }, "next?q=1");
  assert.equal(host.currentUrl, "https://a.example/next?q=1", "sync URL update (spec)");
  assert.equal(host.currentState && (host.currentState as { x: number }).x, 1);
  assert.throws(
    () => host.pushState({}, "https://evil.example/"),
    /different origin/,
  );
  assert.equal(host.drainIntents().length, 1);
});

void test("urls: sameDocumentUrl ignores only the fragment", () => {
  assert.ok(sameDocumentUrl("https://a/p#x", "https://a/p#y"));
  assert.ok(!sameDocumentUrl("https://a/p#x", "https://a/q#x"));
  assert.equal(fragmentOf("https://a/p#frag"), "frag");
  assert.equal(fragmentOf("https://a/p#"), "");
  assert.equal(fragmentOf("https://a/p"), null);
});

// ---------------------------------------------------------------------------
// TabSession end-to-end over a real HTTP server
// ---------------------------------------------------------------------------

void test("session: cookie jar + HTTP cache SURVIVE navigation (one stack per tab)", async () => {
  let pageHits = 0;
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/set") {
      res.writeHead(200, { "set-cookie": "sess=42; Path=/", "content-type": "text/html" });
      res.end("<html><body><a href='/other'>go</a></body></html>");
      return;
    }
    if (req.url === "/other") {
      pageHits += 1;
      res.writeHead(200, {
        "content-type": "text/html",
        "cache-control": "max-age=60",
      });
      res.end("<html><body>other</body></html>");
      return;
    }
    res.writeHead(404);
    res.end();
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/set`);
    // The SAME session stack means /set's Set-Cookie rides the next nav…
    await tab.navigate(`${url}/other`);
    const otherReq = seen.filter((s) => s.url === "/other")[0]!;
    assert.equal(otherReq.headers["cookie"], "sess=42", "cookie persisted across navigation");
    // …and traversal reuses its HTTP cache instead of reloading blindly.
    await tab.back();
    await tab.forward();
    assert.equal(pageHits, 1, "cached page re-served without a second hit");
  } finally {
    await close(server);
  }
});

void test("session: committed URL is the post-redirect landing URL", async () => {
  const { server, url } = await serve((req, res) => {
    if (req.url === "/redir") {
      res.writeHead(302, { location: "/landing" });
      res.end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><title>landed</title><body>hi</body></html>");
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/redir`);
    assert.equal(tab.url, `${url}/landing`, "history commits where the browser landed");
    assert.equal(tab.title, "landed");
  } finally {
    await close(server);
  }
});

void test("session: link navigation sends Referer of the previous document", async () => {
  const { server, url, seen } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<html><body>page</body></html>");
  });
  try {
    // Flip transport per-test: unset env so a session constructed here prefers
    // curl (verbatim headers) when available — undici clamps navigate→cors.
    const prevCurl = process.env["BROWSER_ENGINE_USE_CURL"];
    delete process.env["BROWSER_ENGINE_USE_CURL"];
    const curlAvailable = spawnSync("curl", ["--version"]).status === 0;
    const tab = new TabSession(1);
    await tab.navigate(`${url}/first`);
    await tab.navigate(`${url}/second`);
    if (prevCurl !== undefined) process.env["BROWSER_ENGINE_USE_CURL"] = prevCurl;
    const secondReq = seen.filter((s) => s.url === "/second")[0]!;
    assert.equal(
      secondReq.headers["referer"],
      `${url}/first`,
      "navigation carries the referring document as Referer (same-origin ⇒ full URL)",
    );
    assert.equal(secondReq.headers["sec-fetch-dest"], "document");
    assert.equal(secondReq.headers["sec-fetch-user"], "?1");
    // Honest transport boundary: undici's fetch() forbids Request.mode
    // "navigate" and clamps Sec-Fetch-Mode to the request's internal mode
    // (cors). The curl transport sends it verbatim.
    assert.equal(
      secondReq.headers["sec-fetch-mode"],
      curlAvailable ? "navigate" : "cors",
    );
  } finally {
    await close(server);
  }
});

void test("session: fragment hop is same-document — no reload, hashchange fires", async () => {
  let hits = 0;
  const { server, url } = await serve((_req, res) => {
    hits += 1;
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<!doctype html><html><body style="margin:0">` +
        `<div style="height:2000.625px">tall</div>` +
        `<h2 id="target" style="margin:0">anchored</h2><div style="height:2000px"></div>` +
        `<script>sessionStorage.setItem('hc','0');` +
        `sessionStorage.setItem('hc_supported',String('onhashchange' in window && window.onhashchange===null));` +
        `window.onhashchange=()=>sessionStorage.setItem('hc_hash',document.location.hash);` +
        `window.addEventListener('hashchange',(e)=>{` +
        `sessionStorage.setItem('hc',String(Number(sessionStorage.getItem('hc'))+1));` +
        `sessionStorage.setItem('hc_new',e.newURL);` +
        `sessionStorage.setItem('hc_scroll',String(scrollY));` +
        `})</script>` +
        `</body></html>`,
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url, { keepAlive: true });
    const hitsAfterLoad = hits;
    await tab.navigate(`${url}/#target`);
    assert.equal(hits, hitsAfterLoad, "fragment navigation did NOT reload the document");
    assert.equal(tab.url, `${url}/#target`);
    assert.ok(tab.canGoBack());
    // The live page heard hashchange — guest code wrote into session storage,
    // which the session owns (observable, no sandbox poking).
    assert.equal(tab.sessionStorage.getItem("hc"), "1", "hashchange fired once");
    assert.equal(tab.sessionStorage.getItem("hc_new"), `${url}/#target`);
    assert.equal(tab.sessionStorage.getItem("hc_supported"), "true");
    assert.equal(tab.sessionStorage.getItem("hc_hash"), "#target");
    // …and the fragment scrolled the page to the anchor (tall div pushed it down).
    assert.equal(tab.scrollY, 2001);
    assert.equal(tab.sessionStorage.getItem("hc_scroll"), "2001");
    assert.equal(tab.hitTestAt(5, 6).tag, "text");
    await tab.back();
    assert.equal(tab.scrollY, 0);
    await tab.forward();
    assert.equal(tab.scrollY, 2001);
    assert.equal(hits, hitsAfterLoad);
    const snapshot = tab.exportSessionHistory();
    assert.equal(snapshot.entries[snapshot.index]?.scrollY, 2001);
    const restarted = new TabSession(2);
    try {
      await restarted.importSessionHistory(snapshot);
      assert.equal(restarted.scrollY, 2001);
    } finally {
      restarted.dispose();
      tab.dispose();
    }
  } finally {
    await close(server);
  }
});

const fragmentDocument = `<!doctype html><style>
  body { margin: 0 }
  div, a { display: block; height: 200px }
  section { min-height: 1700px }
  #scroller { height: 80px; width: 80px; overflow: scroll }
</style>
<div>Start</div><a name="notes">Old anchor</a>
<div id="notes">Preferred ID</div>
<div id="%E7%AB%A0">Literal ID</div>
<div id="章">Decoded ID</div>
<a name="legacy">Legacy anchor</a>
<section id="end"><div id="scroller"><section></section></div></section>`;

void test("session: initial fragments follow redirect locations and HTML target precedence", async () => {
  const { server, url, seen } = await serve((req, res) => {
    const redirects: Record<string, string> = {
      "/inherit": "/doc",
      "/clear": "/doc#",
      "/override": "/doc#legacy",
    };
    const location = redirects[req.url ?? ""];
    if (location !== undefined) {
      res.writeHead(302, { location });
      res.end();
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(`${fragmentDocument}<script>
      addEventListener('pageshow', () => sessionStorage.setItem('shown', String(scrollY)));
    </script>`);
  });
  const viewport = { width: 390, height: 844 };
  try {
    for (const [requested, landed, expected] of [
      ["/doc#notes", "/doc#notes", 400],
      ["/inherit#notes", "/doc#notes", 400],
      ["/clear#notes", "/doc#", 0],
      ["/override#notes", "/doc#legacy", 1000],
      ["/doc#%E7%AB%A0", "/doc#%E7%AB%A0", 600],
      ["/doc#%e7%ab%a0", "/doc#%e7%ab%a0", 800],
      ["/doc#TOP", "/doc#TOP", 0],
    ] as const) {
      const tab = new TabSession();
      try {
        await tab.navigate(url + requested, { viewport, keepAlive: true });
        assert.equal(tab.url, url + landed, requested);
        assert.equal(tab.scrollY, expected, requested);
        assert.equal(tab.sessionStorage.getItem("shown"), String(expected), requested);
      } finally {
        tab.dispose();
      }
    }
    assert.ok(seen.every((request) => !request.url.includes("#")));
  } finally {
    await close(server);
  }
});

void test("session: file fragments, unknown targets, empty fragments and history use the live position", async () => {
  const directory = await mkdtemp(join(tmpdir(), "shia-fragment-"));
  const file = join(directory, "chapter space.html");
  const url = pathToFileURL(file).href;
  const tab = new TabSession();
  try {
    await writeFile(file, fragmentDocument);
    await tab.navigate(url + "?copy=1#legacy", { viewport: { width: 390, height: 844 }, keepAlive: true });
    assert.equal(tab.url, url + "?copy=1#legacy");
    assert.equal(tab.scrollY, 1000);
    await tab.navigate(url + "?copy=1#missing");
    assert.equal(tab.scrollY, 1000);
    await tab.navigate(url + "?copy=1#");
    assert.equal(tab.scrollY, 0);
    await tab.back();
    assert.equal(tab.scrollY, 1000);
    await tab.forward();
    assert.equal(tab.scrollY, 0);
  } finally {
    tab.dispose();
    await rm(directory, { recursive: true, force: true });
  }
});

void test("session: repeated fragment, plain URL and reload apply distinct scroll and history behavior", async () => {
  const { server, url, seen } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(fragmentDocument + '<style>html { scroll-padding-top: 10px } #notes { scroll-margin-top: 20px }</style>');
  });
  const tab = new TabSession();
  const viewport = { width: 390, height: 844 };
  try {
    await tab.navigate(url + "/doc#notes", { viewport, keepAlive: true });
    assert.equal(tab.scrollY, 370);
    const length = tab.exportSessionHistory().entries.length;
    const hits = seen.filter((request) => request.url === "/doc").length;
    await tab.scrollBy(0, 180 - tab.scrollY, { settle: true });
    await tab.navigate(url + "/doc#notes");
    assert.equal(tab.scrollY, 370);
    assert.equal(tab.exportSessionHistory().entries.length, length);
    assert.equal(seen.filter((request) => request.url === "/doc").length, hits);
    await tab.scrollBy(0, 180 - tab.scrollY, { settle: true });
    await tab.reload();
    assert.equal(tab.scrollY, 180);
    assert.equal(tab.exportSessionHistory().entries.length, length);
    const history = tab.context.globals?.["history"] as { scrollRestoration: string };
    history.scrollRestoration = "manual";
    await tab.reload();
    assert.equal(tab.scrollY, 0);
    await tab.scrollBy(0, 180 - tab.scrollY, { settle: true });
    await tab.navigate(url + "/doc");
    assert.equal(tab.scrollY, 0);
    assert.equal(tab.exportSessionHistory().entries.length, length + 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("session: fragment target styles apply before scrolling and follow history traversal", async () => {
  const { server, url, seen } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    res.end(`${fragmentDocument}<style>
      html { scroll-padding-top: 10px; --menu-height: 50px }
      :target { font-size: 20px; scroll-margin-top: calc(var(--menu-height) + .5em) }
      body:has(:target) { color: rgb(1, 2, 3) }
    </style><script>
      window.targetSnapshot = () => [
        document.querySelector(':target')?.textContent ?? null,
        scrollY,
        getComputedStyle(document.getElementById('notes')).scrollMarginTop,
        getComputedStyle(document.body).color
      ];
      window.addEventListener('hashchange', () => {
        sessionStorage.setItem('hashTarget', JSON.stringify(window.targetSnapshot()));
      });
      window.changeHistoryUrl = () => history.pushState({ test: true }, '', '#legacy');
    </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url + "/doc#notes", { viewport: { width: 390, height: 844 }, keepAlive: true });
    const read = tab.context.globals!["targetSnapshot"] as () => unknown;
    const snapshot = () => JSON.parse(JSON.stringify(read())) as unknown;
    assert.deepEqual(snapshot(), ["Preferred ID", 330, "60px", "rgb(1, 2, 3)"]);
    (tab.context.globals!["changeHistoryUrl"] as () => void)();
    assert.deepEqual(snapshot(), ["Preferred ID", 330, "60px", "rgb(1, 2, 3)"]);
    await tab.pump();
    await tab.back();
    assert.deepEqual(snapshot(), ["Preferred ID", 330, "60px", "rgb(1, 2, 3)"]);
    await tab.forward();
    assert.deepEqual(snapshot(), ["Legacy anchor", 330, "0px", "rgb(1, 2, 3)"]);
    await tab.navigate(url + "/doc#notes");
    assert.deepEqual(snapshot(), ["Preferred ID", 330, "60px", "rgb(1, 2, 3)"]);
    assert.deepEqual(JSON.parse(tab.sessionStorage.getItem("hashTarget")!), snapshot());
    await tab.navigate(url + "/doc#missing");
    assert.deepEqual(snapshot(), [null, 330, "0px", "rgb(0, 0, 0)"]);
    assert.equal(seen.filter((request) => request.url === "/doc").length, 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("session: deep links and scripted links both scroll nested ports and focus the fragment", async () => {
  const { server, url } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html><style>
      html { scroll-padding-top: 20px }
      body { margin: 0 }
      nav { height: 300px }
      #port { height: 100px; overflow: auto; scroll-padding-top: 10% }
      #target { display: block; box-sizing: border-box; height: 20px; margin: 0 }
      :target { scroll-margin-top: 10px }
    </style>
    <nav><a id="jump" href="#target">Jump</a></nav>
    <div id="port"><div style="height:400px"></div><button id="target">Target</button><div style="height:300px"></div></div>
    <div style="height:1100px"></div>
    <script>
      const read = () => JSON.stringify([
        location.hash, document.querySelector(':target')?.id, scrollY,
        document.getElementById('port').scrollTop, document.getElementById('target').getBoundingClientRect().top,
        document.activeElement.id,
      ]);
      window.snapshot = read;
      window.jumpToTarget = () => { document.getElementById('jump').click(); return read(); };
      window.addEventListener('hashchange', e => {
        sessionStorage.setItem('hashEvent', JSON.stringify([e.target === window, e.bubbles, e.cancelable]));
      });
    </script>`);
  });
  const view = { width: 390, height: 600 };
  const expected = ["#target", "target", 290, 380, 30, "target"];
  try {
    for (const initial of [true, false]) {
      const tab = new TabSession();
      try {
        await tab.navigate(url + "/doc" + (initial ? "#target" : ""), { viewport: view, keepAlive: true });
        const read = tab.context.globals![initial ? "snapshot" : "jumpToTarget"] as () => string;
        assert.deepEqual(JSON.parse(read()), expected);
        await tab.pump();
        assert.equal(tab.scrollY, 290);
        if (!initial) assert.deepEqual(JSON.parse(tab.sessionStorage.getItem("hashEvent")!), [true, false, false]);
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await close(server);
  }
});

void test("session: child fragments scroll the same-origin viewport chain using the frame content box", async () => {
  const child = '<!doctype html><style>body{margin:0}.space{height:1200px}#t{height:30px}</style>' +
    '<div class="space"></div><div id="t">target</div><div class="space"></div>';
  const remote = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(child);
  });
  const local = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/child") { res.end(child); return; }
    const source = req.url === "/remote" ? remote.url + "/child#t" : "/child#t";
    res.end(`<!doctype html><style>body{margin:0} .pagepad{height:1800px}
      section{width:480px;height:300px;overflow:auto;border:5px solid}
      .innerpad{height:950px} iframe{display:block;width:380px;height:190px;border:7px solid}
    </style><div class="pagepad"></div><section><div class="innerpad"></div>
      <iframe id="frame" src="${source}"></iframe><div class="innerpad"></div></section>
    <div class="pagepad"></div><script>
      window.readFrameScroll = () => {
        const frame = document.getElementById("frame");
        const parent = [scrollY,document.querySelector("section").scrollTop,frame.getBoundingClientRect().y];
        try {
          return [...parent,frame.contentWindow.scrollY,frame.contentWindow.pageYOffset,
            frame.contentDocument.getElementById("t").getBoundingClientRect().y];
        } catch (error) {
          return [...parent,error.name];
        }
      };
    </script>`);
  });
  try {
    for (const route of ["/local", "/remote"]) {
      const tab = new TabSession();
      try {
        await tab.navigate(local.url + route, { viewport: { width: 800, height: 600 } });
        const read = tab.context.globals!["readFrameScroll"] as () => unknown[];
        const expected = route === "/local" ? [1805, 957, -7, 1200, 1200, 0] : [0, 0, 2755, "SecurityError"];
        assert.deepEqual(Array.from(read()), expected, route);
        assert.equal(tab.scrollY, expected[0], route);
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await close(local.server);
    await close(remote.server);
  }
});

void test("session: SVG navigations preserve XML identity and paint without scrolling to the fragment", async () => {
  const svgNamespace = "http://www.w3.org/2000/svg";
  const { server, url, seen } = await serve((req, res) => {
    if (req.url === "/diagram") {
      res.writeHead(200, { "Content-Type": "image/svg+xml; charset=utf-8" }).end(
        `<?xml version="1.0"?><svg xmlns="${svgNamespace}" xmlns:paint="${svgNamespace}" id="drawing" width="300" height="1000">
          <defs><paint:linearGradient id="gradient" /></defs>
          <rect width="300" height="1000" fill="#123456"/>
        </svg>`,
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" }).end(
      `<!doctype html><style>body{margin:0}iframe{display:block;border:0;width:400px;height:300px}</style>
      <div style="height:1500px"></div><iframe id="viewer" src="/diagram#drawing"></iframe>
      <div style="height:800px"></div><script>
        window.inspectDrawing = () => {
          const frame = document.getElementById("viewer");
          const drawing = frame.contentDocument;
          const root = drawing.documentElement;
          const gradient = drawing.getElementById("gradient");
          const gradients = drawing.getElementsByTagNameNS(root.namespaceURI, "linearGradient");
          return [drawing.contentType, root.tagName, root.namespaceURI, root.getBoundingClientRect().height,
            gradient.tagName, gradient.localName, gradient.prefix, gradient.namespaceURI,
            gradients[0] === gradient, drawing.getElementsByTagName("paint:linearGradient")[0] === gradient,
            drawing.getElementsByTagNameNS(null, "linearGradient").length,
            drawing.querySelector(":target")?.id, frame.contentWindow.scrollY, scrollY];
        };
      </script>`,
    );
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 800, height: 600 } });
    const inspectDrawing = tab.context.globals!["inspectDrawing"] as () => unknown[];
    assert.deepEqual(Array.from(inspectDrawing()), [
      "image/svg+xml", "svg", svgNamespace, 1000, "paint:linearGradient", "linearGradient", "paint", svgNamespace,
      true, true, 0, "drawing", 0, 0,
    ]);
    assert.equal(tab.scrollY, 0);
    assert.equal(seen.filter((request) => request.url === "/diagram").length, 1);

    await tab.navigate(url + "/diagram#drawing", { viewport: { width: 800, height: 600, devicePixelRatio: 2 } });
    const pixel = decodePng(tab.pngBytes!);
    const offset = (20 * pixel.width + 20) * 4;
    assert.deepEqual(Array.from(pixel.data.subarray(offset, offset + 4)), [0x12, 0x34, 0x56, 0xff]);
    assert.equal(tab.scrollY, 0);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("session: foreignObject projects the HTML viewport into SVG and scrolls only same-origin ancestors", async () => {
  const inner = '<!doctype html><style>body{margin:0}.pad{height:1200px}#target{height:30px;background:teal}</style>' +
    '<div class="pad"></div><div id="target">target</div><div class="pad"></div>';
  const foreign = await serve((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }).end(inner);
  });
  const local = await serve((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname === "/child") {
      res.writeHead(200, { "Content-Type": "text/html" }).end(inner);
      return;
    }
    if (url.pathname === "/svg") {
      const scale = url.searchParams.has("scaled");
      const source = url.searchParams.has("cross") ? foreign.url + "/child" : "/child";
      const border = url.searchParams.has("border") ? "7px solid black" : "0";
      res.writeHead(200, { "Content-Type": "image/svg+xml" }).end(
        `<svg xmlns="http://www.w3.org/2000/svg" width="400" height="3000"${scale ? ' viewBox="0 0 200 1500"' : ""}>
          <rect width="400" height="3000" fill="#eef"/>
          <foreignObject id="embedder" x="5" y="${scale ? 1000 : 2000}" width="300" height="300">
            <iframe xmlns="http://www.w3.org/1999/xhtml" id="inner" width="270" height="200"
              style="border:${border}" src="${source}#target"></iframe>
          </foreignObject>
        </svg>`,
      );
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html" }).end(
      `<!doctype html><style>body{margin:0}.pad{height:2000px}iframe{display:block;border:0;width:400px;height:300px}</style>
      <div class="pad"></div><iframe id="outer" src="/svg${url.search}"></iframe><div class="pad"></div>
      <script>
        const outer = document.getElementById("outer");
        window.inspect = () => {
          const svg = outer.contentDocument;
          const fo = svg.getElementById("embedder");
          const frame = svg.getElementById("inner");
          const box = frame.getBoundingClientRect();
          const measurement = [scrollY, outer.contentWindow.scrollX, outer.contentWindow.scrollY,
            fo.y.baseVal.value, box.x, box.y, box.width, box.height, frame.clientWidth];
          try {
            return [...measurement,frame.contentWindow.scrollY,frame.contentDocument.getElementById("target").clientWidth];
          } catch (error) { return [...measurement, error.name]; }
        };
      </script>`,
    );
  });
  const cases: ReadonlyArray<readonly [string, readonly (number | string)[]]> = [
    ["", [2000, 0, 2000, 2000, 5, 0, 270, 200, 270, 1200, 270]],
    ["?border", [2000, 0, 2007, 2000, 5, -7, 284, 214, 270, 1200, 270]],
    ["?scaled", [2000, 0, 2000, 1000, 10, 0, 540, 400, 270, 1200, 270]],
    ["?cross", [0, 0, 0, 2000, 5, 2000, 270, 200, 270, "SecurityError"]],
  ];
  try {
    for (const [query, expected] of cases) {
      const tab = new TabSession();
      try {
        await tab.navigate(local.url + "/" + query, { viewport: { width: 800, height: 600 } });
        const inspect = tab.context.globals!["inspect"] as () => unknown[];
        assert.deepEqual(Array.from(inspect()), expected, query);
        assert.equal(tab.scrollY, expected[0], query);
        if (query === "?scaled") {
          const frame = decodePng(tab.pngBytes!);
          const pixel = (20 * frame.width + 100) * 4;
          assert.deepEqual(Array.from(frame.data.subarray(pixel, pixel + 4)), [0, 128, 128, 255]);
        }
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await close(local.server);
    await close(foreign.server);
  }
});

void test("session: CSS transforms share projected client geometry, pixels and clipped pointer targets", async () => {
  const local = await serve((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html><style>
      body{margin:0;min-height:100vh}
      #clip{position:absolute;left:80px;top:60px;width:140px;height:100px;overflow:hidden;background:#24354a}
      #target{position:absolute;left:-1250px;top:-760px;width:90px;height:70px;
        transform-origin:0 0;transform:matrix(0,-1.5,2,0,1270,900);
        padding:0;border:0;appearance:none;background:#1d7561}
      </style><output id="state">ready</output><section id="clip"><button id="target" aria-label="Apply"></button></section>
      <script>
        const button = document.getElementById("target");
        const output = document.getElementById("state");
        window.measure = () => {
          const read = r => [r.x, r.y, r.width, r.height];
          return [...read(button.getBoundingClientRect()), ...read(button.getClientRects()[0]),
            button.offsetLeft, button.offsetTop, button.offsetWidth, button.offsetHeight, output.textContent];
        };
        document.documentElement.addEventListener("click", event => {
          if (event.target !== button) { output.textContent = "clipped"; return; }
          button.style.transform = "matrix(0,-1.5,2,0,1280,900)";
          button.style.backgroundColor = "#804828";
          output.textContent = "activated";
        });
      </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(local.url, { viewport: { width: 320, height: 240 } });
    const measure = tab.context.globals!["measure"] as () => unknown[];
    const pixel = (x: number, y: number): number[] => {
      const frame = decodePng(tab.pngBytes!);
      const start = (y * frame.width + x) * 4;
      return Array.from(frame.data.subarray(start, start + 4));
    };
    assert.deepEqual(Array.from(measure()), [100, 65, 140, 135, 100, 65, 140, 135, -1250, -760, 90, 70, "ready"]);
    assert.deepEqual(pixel(120, 90), [29, 117, 97, 255]);
    assert.deepEqual(pixel(230, 90), [255, 255, 255, 255]);
    assert.notEqual((await tab.clickAt(230, 90)).hit.tag, "button");
    assert.equal(Array.from(measure()).at(-1), "clipped");
    assert.equal((await tab.clickAt(120, 90)).hit.tag, "button");
    assert.deepEqual(Array.from(measure()), [110, 65, 140, 135, 110, 65, 140, 135, -1250, -760, 90, 70, "activated"]);
    await tab.pump(1);
    assert.deepEqual(pixel(120, 90), [128, 72, 40, 255]);
  } finally {
    tab.dispose();
    await close(local.server);
  }
});

void test("session: a scroll-driven transformed box paints and receives input above later flow content", async () => {
  const fixture = await serve((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
    <style>
      html{min-height:100%;padding-bottom:100px}
      body{margin:0}
      section,div{width:100px;height:100px}
      section{background:green;animation:move 1s linear both;animation-timeline:scroll()}
      div{background:red}
      @keyframes move{from{transform:translateY(0px)}to{transform:translateY(200px)}}
    </style>
    <section id="moving"></section><div id="covered"></div>
    <script>
      addEventListener("click", event => {window.clicked = [event.target.id, event.isTrusted]});
      window.position = () => document.getElementById("moving").getBoundingClientRect().top;
    </script>`));
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 240 } });
    await tab.pump(1);
    await tab.scrollBy(0, 50, { settle: true });
    const deadline = performance.now() + 1000;
    do {
      await delay(20);
      await tab.pump(1);
    } while (tab.page?.pumpPaintPending === true && performance.now() < deadline);
    assert.equal(tab.scrollY, 50);
    assert.equal((tab.context.globals!["position"] as () => number)(), 50);
    const image = decodePng(tab.pngBytes!);
    const offset = (75 * image.width + 25) * 4;
    assert.deepEqual([...image.data.subarray(offset, offset + 4)], [0, 128, 0, 255]);
    assert.equal(tab.hitTestAt(25, 75).tag, "section");
    await tab.clickAt(25, 75);
    assert.deepEqual(JSON.parse(JSON.stringify(tab.context.globals?.["clicked"])), ["moving", true]);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: a script scroll timeline uses typed attachment ranges and reopens its finished promise", async () => {
  const fixture = await serve((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
    <style>#port{overflow:auto;width:100px;height:100px}#target{height:200px;background:green}</style>
    <div id="port"><div id="target"></div></div><script>
    const port = document.getElementById("port"), target = document.getElementById("target");
    const timeline = new ScrollTimeline({source:port});
    const view = new ViewTimeline({subject:target});
    const animation = target.animate({opacity:[0,1]}, {
      timeline, rangeStart:CSS.px(10), rangeEnd:CSS.px(80), fill:"both"
    });
    const finished = animation.finished;
    animation.ready.then(() => {window.timelineReady=true});
    finished.then(() => {window.timelineFinished=true});
    window.advanceTimeline = offset => {port.scrollTop=offset};
    window.inspectTimeline = () => JSON.stringify({
      ready:window.timelineReady === true, finished:window.timelineFinished === true,
      timeline:animation.timeline===timeline, source:timeline.source===port, viewSubject:view.subject===target,
      viewSource:view.source===port, target:animation.effect.target===target, effect:animation.effect instanceof KeyframeEffect,
      time:animation.currentTime.value, start:animation.startTime.value, duration:animation.effect.getComputedTiming().duration.value,
      progress:animation.effect.getComputedTiming().progress, opacity:getComputedStyle(target).opacity,
      range:[animation.rangeStart.offset.value,animation.rangeStart.offset.unit,animation.rangeEnd.offset.value],
      state:animation.playState, finishedIdentity:finished===animation.finished,
      units:[CSS.percent(25).unit,CSS.cm(2.54).to("px").value]
    });
    </script>`));
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 240 } });
    const advance = tab.context.globals!["advanceTimeline"] as (offset: number) => void;
    const inspect = tab.context.globals!["inspectTimeline"] as () => string;
    const step = async (offset: number): Promise<Record<string, unknown>> => {
      advance(offset);
      for (let frame = 0; frame < 3; frame += 1) {
        await delay(20);
        await tab.pump(1, { settleMs: 25 });
      }
      return JSON.parse(inspect()) as Record<string, unknown>;
    };
    const middle = await step(45);
    assert.deepEqual(middle, {
      ready: true, finished: false, timeline: true, source: true, viewSubject: true, viewSource: true, target: true, effect: true,
      time: 35, start: 10, duration: 70, progress: 0.5, opacity: "0.5", range: [10, "px", 80], state: "running",
      finishedIdentity: true, units: ["percent", 96],
    });
    const end = await step(80);
    assert.equal(end["finished"], true);
    assert.equal(end["state"], "finished");
    assert.equal(end["time"], 70);
    const reverse = await step(20);
    assert.equal(reverse["state"], "running");
    assert.equal(reverse["time"], 10);
    assert.equal(reverse["finishedIdentity"], false);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: paint-only animation retains layout and updates descendants before mixed layout changes", async () => {
  const fixture = await serve((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
    <style>body{margin:0;background:white}#panel{width:100px;height:80px;background:green}#child{opacity:inherit;width:40px;height:30px}</style>
    <div id="panel"><div id="child"></div></div><script>
    const panel=document.getElementById("panel"), child=document.getElementById("child");
    const animation=panel.animate({opacity:[.2,.8]},1000);animation.pause();animation.currentTime=0;
    window.setPanel=(time,width)=>{animation.currentTime=time;if(width!==undefined)panel.style.width=width+"px"};
    window.cancelPanel=()=>animation.cancel();
    window.readPanel=()=>JSON.stringify([getComputedStyle(panel).opacity,getComputedStyle(child).opacity,panel.offsetWidth]);
    </script>`));
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 240 } });
    await tab.pump(1);
    const setPanel = tab.context.globals!["setPanel"] as (time: number, width?: number) => void;
    const readPanel = tab.context.globals!["readPanel"] as () => string;
    const initial = tab.page!.fragmentTree;
    const initialCommands = tab.page!.displayList.commands;
    setPanel(500);
    await tab.pump(1);
    assert.equal(tab.page!.fragmentTree, initial);
    assert.deepEqual(JSON.parse(readPanel()), ["0.5", "0.5", 100]);
    const nextCommands = tab.page!.displayList.commands;
    assert.equal(nextCommands.length, initialCommands.length);
    const changed = nextCommands.filter((command, index) => command !== initialCommands[index]);
    assert.ok(changed.length > 0);
    assert.ok(changed.every(command => command.op === "push-layer"));
    const image = decodePng(tab.pngBytes!);
    const offset = (50 * image.width + 60) * 4;
    assert.deepEqual([...image.data.subarray(offset, offset + 4)], [128, 192, 128, 255]);
    (tab.context.globals!["cancelPanel"] as () => void)();
    await tab.pump(1);
    assert.equal(tab.page!.fragmentTree, initial);
    assert.deepEqual(JSON.parse(readPanel()), ["1", "1", 100]);
    assert.ok(tab.page!.displayList.commands.length < nextCommands.length);
    const opaque = decodePng(tab.pngBytes!);
    assert.deepEqual([...opaque.data.subarray(offset, offset + 4)], [0, 128, 0, 255]);
    setPanel(750, 140);
    const deadline = performance.now() + 1000;
    do { await delay(20); await tab.pump(1); } while (tab.page?.pumpPaintPending === true && performance.now() < deadline);
    assert.notEqual(tab.page!.fragmentTree, initial);
    assert.deepEqual(JSON.parse(readPanel()), ["0.65", "0.65", 140]);
    assert.equal(tab.hitTestAt(130, 50).tag, "div");
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: output has inline line fragments matching its wrapped text ranges", async () => {
  const fixture = await serve((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
    <style>section{width:120px;font:16px monospace}</style>
    <section><output id="result">alpha beta gamma delta</output></section>
    <script>
      const result=document.getElementById("result"), range=document.createRange();range.selectNodeContents(result);
      const rects=source=>Array.from(source.getClientRects(),rect=>[rect.x,rect.y,rect.width,rect.height]);
      window.readOutput=()=>JSON.stringify([getComputedStyle(result).display,rects(result),rects(range),result.getBoundingClientRect().width]);
    </script>`));
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 240 } });
    const read = tab.context.globals!["readOutput"] as () => string;
    const [display, boxes, ranges, width] = JSON.parse(read()) as [string, number[][], number[][], number];
    assert.equal(display, "inline");
    assert.ok(boxes.length > 1);
    assert.deepEqual(boxes, ranges);
    assert.ok(width < 120);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: CSS transitions update rendered geometry and events without rewriting inline style", async () => {
  const fixture = await serve((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
    <style>body{margin:0} #trigger{position:absolute;top:80px;left:10px;width:70px;height:30px}
    #box{width:16px;height:16px;background:#800080;transform:translateX(80px);transition:transform .4s linear -.2s}</style>
    <button id="trigger">Go</button><div id="box"></div><script>
    const box = document.getElementById('box');
    const events = [];
    let inlineChanges = 0;
    let first;
    let seek;
    let handle;
    new MutationObserver(records => inlineChanges += records.length).observe(box, {attributes:true});
    for (const name of ['transitionrun','transitionstart','transitionend']) {
      box.addEventListener(name, event => events.push([event.type, event.propertyName, event.elapsedTime,
        event.isTrusted, event instanceof TransitionEvent, event.animation === handle]));
    }
    document.getElementById('trigger').addEventListener('click', () => {
      box.style.transform = 'translateX(0px)';
      first = box.getBoundingClientRect().x;
      handle = box.getAnimations()[0];
      handle.currentTime = 50;
      seek = [box.getBoundingClientRect().x, handle.effect.target === box, handle.effect.getTiming().duration];
      handle.currentTime = 0;
    });
    window.readTransition = () => JSON.stringify({first, seek, x:box.getBoundingClientRect().x, events, inlineChanges,
      inline:box.style.transform, current:box.getAnimations().length});
    </script>`));
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 240 } });
    const read = tab.context.globals!["readTransition"] as () => string;
    const readTransition = () => JSON.parse(read()) as { first: number; x: number; events: unknown[] };
    await tab.clickAt(20, 90);
    assert.equal(readTransition().first, 40);
    let moved = false;
    let result = readTransition();
    for (let frame = 0; frame < 30 && result.events.length < 3; frame += 1) {
      await delay(20);
      await tab.pump(1);
      result = readTransition();
      if (!(result.x > 1 && result.x <= 40)) continue;
      const png = decodePng(tab.pngBytes!);
      const x = Math.round(result.x + 8);
      const offset = (8 * png.width + x) * 4;
      if (png.data[offset] === 128 && png.data[offset + 1] === 0 && png.data[offset + 2] === 128) {
        assert.equal(tab.hitTestAt(x, 8).tag, "div");
        moved = true;
      }
    }
    assert.equal(moved, true);
    assert.deepEqual(result, {
      first: 40, seek: [30, true, 400], x: 0, inlineChanges: 1, inline: "translateX(0px)", current: 0,
      events: [
        ["transitionrun", "transform", 0.2, true, true, true],
        ["transitionstart", "transform", 0.2, true, true, true],
        ["transitionend", "transform", 0.4, true, true, true],
      ],
    });
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: animated inherited values update a cached descendant box, paint and hit target", async () => {
  const fixture = await serve((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
    <style>
    body{margin:0;background:white}
    #parent{position:absolute;left:50px;top:40px;height:20px;color:red;
      transition:height 10000s steps(4,start),color 10000s steps(4,start)}
    #parent.active{height:60px;color:lime}
    #middle,#leaf{display:flow-root;height:inherit}
    #leaf{width:70px;background:currentcolor}
    #leaf::before{content:"";display:block;width:12px;height:8px;background:currentcolor}
    #fixed{position:absolute;left:160px;top:40px;width:16px;height:16px;color:lime;background:currentcolor}
    </style>
    <div id="parent"><section id="middle"><article id="leaf"></article></section></div><div id="fixed"></div>
    <script>
    const host = document.getElementById("parent");
    const leaf = document.getElementById("leaf");
    const fixed = document.getElementById("fixed");
    window.readInheritance = () => JSON.stringify([
      leaf.getBoundingClientRect().height, getComputedStyle(leaf).backgroundColor,
      getComputedStyle(leaf,"::before").backgroundColor, getComputedStyle(fixed).backgroundColor,
    ]);
    window.seekInheritance = () => {
      host.className = "active";
      for (const active of host.getAnimations()) active.currentTime = 5_000_000;
    };
    </script>`));
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 240 } });
    const read = tab.context.globals!["readInheritance"] as () => string;
    assert.deepEqual(JSON.parse(read()), [20, "rgb(255, 0, 0)", "rgb(255, 0, 0)", "rgb(0, 255, 0)"]);
    assert.notEqual(tab.hitTestAt(82, 85).tag, "article");
    (tab.context.globals!["seekInheritance"] as () => void)();
    assert.deepEqual(JSON.parse(read()), [50, "rgb(64, 191, 0)", "rgb(64, 191, 0)", "rgb(0, 255, 0)"]);
    await tab.pump(1);
    const png = decodePng(tab.pngBytes!);
    const offset = (85 * png.width + 82) * 4;
    assert.deepEqual([...png.data.subarray(offset, offset + 4)], [64, 191, 0, 255]);
    assert.equal(tab.hitTestAt(82, 85).tag, "article");
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: a sampled root font updates relative lengths below a fixed font size", async () => {
  const fixture = await serve((_req, res) => res.writeHead(200, { "Content-Type": "text/html" }).end(`<!doctype html>
    <style>
    html{font-size:10px;transition:font-size 1000s steps(4,start)}
    html.active{font-size:30px}
    body{margin:0;background:white;font-size:12px}
    #box{position:absolute;left:40px;top:60px;width:5rem;height:40px;background:#985500}
    #box::before{content:"";display:block;font-size:1.5rem;width:2em;height:1rem;background:#1d7561}
    </style>
    <div id="box"></div><script>
    const root = document.documentElement;
    const box = document.getElementById("box");
    const pseudo = getComputedStyle(box,"::before");
    window.readFontBasis = () => JSON.stringify([
      getComputedStyle(root).fontSize, getComputedStyle(box).fontSize,
      box.getBoundingClientRect().width, pseudo.width, pseudo.height,
    ]);
    window.seekFontBasis = () => {
      root.className = "active";
      root.getAnimations()[0].currentTime = 600_000;
    };
    </script>`));
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 240 } });
    const read = tab.context.globals!["readFontBasis"] as () => string;
    assert.deepEqual(JSON.parse(read()), ["10px", "12px", 50, "30px", "10px"]);
    assert.notEqual(tab.hitTestAt(135, 91).tag, "div");
    (tab.context.globals!["seekFontBasis"] as () => void)();
    assert.deepEqual(JSON.parse(read()), ["25px", "12px", 125, "75px", "25px"]);
    await tab.pump(1);
    const png = decodePng(tab.pngBytes!);
    const offset = (91 * png.width + 135) * 4;
    assert.deepEqual([...png.data.subarray(offset, offset + 4)], [152, 85, 0, 255]);
    assert.equal(tab.hitTestAt(135, 91).tag, "div");
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: srcdoc keeps its address, inherited origin and original base after reload and nested history traversal", async () => {
  const srcdoc = `<!doctype html><title>Inline document</title><a href="linked">Linked</a><script>
    window.identity = JSON.stringify([document.URL, location.origin, window.origin, document.baseURI,
      document.referrer, document.querySelector("a").href, localStorage.getItem("marker"), document.cookie]);
    fetch("asset", { cache: "no-store" });
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "xhr");
    xhr.send();
  </script>`;
  const fixture = await serve((req, res) => {
    if (req.url === "/catalog/owner") {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "creator=1; Path=/" }).end(`<!doctype html><base href="/assets/">
        <script>localStorage.setItem("marker", "creator");</script>
        <iframe srcdoc="${srcdoc.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>
        <script>
          const frame = document.querySelector("iframe");
          window.changeBase = () => { document.querySelector("base").href = "/changed/"; };
          window.changeInline = title => { frame.srcdoc = "<!doctype html><title>" + title + "</title>"; };
          window.readInline = () => frame.contentDocument;
        </script>`);
    } else if (req.url?.startsWith("/child/")) {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>${req.url}</title>`);
    } else res.writeHead(204).end();
  });
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url + "/catalog/owner");
    const [child] = tab.context.frames.values();
    assert.ok(child instanceof BrowsingContext);
    const check = (address = "about:srcdoc"): void => {
      assert.equal(child.title, "Inline document");
      assert.equal(child.globals?.["identity"], JSON.stringify([address, "null", fixture.url, fixture.url + "/assets/",
        fixture.url + "/", fixture.url + "/assets/linked", "creator", "creator=1"]));
    };
    check();
    (tab.context.globals?.["changeBase"] as () => void)();
    await child.reload();
    check();
    const oldRealm = child.globals;
    await child.navigate(fixture.url + "/child/first");
    await tab.back();
    check();
    assert.notEqual(child.globals, oldRealm);
    for (let index = 0; index < 5; index++) await child.navigate(fixture.url + "/child/" + index);
    for (let index = 0; index < 5; index++) await tab.back();
    check();
    const deadline = Date.now() + 3_000;
    const assets = () => fixture.seen.filter(({ url }) => url === "/assets/asset");
    while (assets().length < 4 && Date.now() < deadline) await tab.pump(1, { settleMs: 15 });
    assert.equal(assets().length, 4);
    assert.ok(assets().every(({ headers }) => headers["referer"] === fixture.url + "/catalog/owner"));
    assert.ok(fixture.seen.some(({ url }) => url === "/assets/xhr"));
    assert.ok(!fixture.seen.some(({ url }) => url === "/changed/asset"));
    const update = tab.context.globals?.["changeInline"] as (title: string) => void;
    await child.navigate("about:srcdoc#section");
    const afterFragment = child.sessionHost.historyLength;
    update("Replacement");
    await tab.pump(1);
    assert.equal(child.url, "about:srcdoc");
    assert.equal(child.title, "Replacement");
    assert.equal(child.sessionHost.historyLength, afterFragment + 1);
    await tab.back();
    assert.equal(child.url, "about:srcdoc#section");
    check("about:srcdoc#section");
    await tab.forward();
    update("New source at the same address");
    await tab.pump(1);
    assert.equal(child.title, "New source at the same address");
    assert.equal(child.sessionHost.historyLength, afterFragment + 1);
    await child.navigate("about:srcdoc?direct");
    assert.equal(child.serializedOrigin, "null");
    assert.equal((tab.context.globals?.["readInline"] as () => unknown)(), null);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: a click presents same-origin iframe writes in the same frame as the parent update", async () => {
  const fixture = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/preview") {
      res.end("<!doctype html><title>Old preview</title><style>html{background:white}</style>");
      return;
    }
    res.end(`<!doctype html><title>Waiting</title>
      <style>body{margin:0}button{display:block;width:100px;height:40px}
        iframe{display:block;width:120px;height:70px;border:0}</style>
      <button>Update</button><iframe src="/preview"></iframe>
      <script>
        document.querySelector("button").onclick = () => {
          const preview = document.querySelector("iframe").contentDocument;
          preview.open();
          preview.write("<!doctype html><title>New preview</title><style>html{background:#f1f6fb}</style>");
          preview.close();
          document.title = "Updated";
        };
      </script>`);
  });
  const tab = new TabSession(1, undefined, undefined, undefined, undefined, undefined, true);
  const pixel = (): number[] => {
    const frame = decodePng(tab.pngBytes!);
    const offset = (100 * frame.width + 40) * 4;
    return [...frame.data.subarray(offset, offset + 4)];
  };
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 180, devicePixelRatio: 2 } });
    assert.deepEqual(pixel(), [255, 255, 255, 255]);
    const click = await tab.clickAt(20, 20);
    assert.equal(click.frame.title, "Updated");
    assert.deepEqual(pixel(), [241, 246, 251, 255]);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: assigning the same iframe source reloads its document while retaining its window and history position", async () => {
  let loads = 0;
  const fixture = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    if (req.url === "/frame") {
      res.end(`<!doctype html><title>Frame ${++loads}</title><script>parent.postMessage(${loads}, location.origin);</script>`);
      return;
    }
    res.end(`<!doctype html><title>Parent</title>
      <style>body{margin:0}button{display:block;width:100px;height:40px}</style>
      <button>Reload</button><iframe src="/frame"></iframe>
      <script>
        const frame = document.querySelector("iframe");
        const saved = frame.contentWindow;
        let step = 0;
        window.loaded = [];
        window.sent = [];
        frame.onload = () => loaded.push([frame.contentDocument.title, frame.contentWindow === saved]);
        addEventListener("message", event => sent.push([event.data, event.source === saved]));
        document.querySelector("button").onclick = () => {
          if (++step === 1) frame.src = "/frame";
          else frame.setAttribute("src", "/frame");
        };
      </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url);
    const position = tab.context.sessionHost.historyLength;
    const globals = tab.context.globals!;
    for (let step = 0; step < 2; step++) {
      await tab.clickAt(20, 20);
      for (let poll = 0; (globals["sent"] as unknown[]).length < step + 2 && poll < 40; poll++) {
        await tab.pump(1, { settleMs: 10 });
      }
    }
    assert.equal(loads, 3);
    assert.equal(JSON.stringify(globals["loaded"]), '[["Frame 1",true],["Frame 2",true],["Frame 3",true]]');
    assert.equal(JSON.stringify(globals["sent"]), '[[1,true],[2,true],[3,true]]');
    assert.equal(tab.context.sessionHost.historyLength, position);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: iframe sandbox assignment reflects a token list and isolates the child origin", async () => {
  const fixture = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><body><script>
      const frame = document.createElement("iframe");
      frame.sandbox = "allow-scripts";
      const sandbox = frame.sandbox;
      sandbox.add("allow-forms");
      window.tokens = JSON.stringify([sandbox === frame.sandbox, String(sandbox), sandbox.contains("allow-forms"),
        frame.getAttribute("sandbox")]);
      frame.srcdoc = "<scr" + "ipt>parent.postMessage('started', '*')</scr" + "ipt>";
      addEventListener("message", event => {
        window.started = JSON.stringify([event.origin, event.data, event.source === frame.contentWindow,
          frame.contentDocument === null]);
      });
      document.body.appendChild(frame);
    </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url);
    await tab.pump(1);
    const globals = tab.context.globals;
    assert.equal(globals?.["tokens"], JSON.stringify([true, "allow-scripts allow-forms", true, "allow-scripts allow-forms"]));
    assert.equal(globals?.["started"], JSON.stringify(["null", "started", true, true]));
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: zero-axis SVG images keep natural sizes and update layout when a density source changes ratio", async () => {
  const fixture = await serve((req, res) => {
    if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <style>body{margin:0}img{display:block}</style>
        <img srcset="/square.svg 2x"><div id="following"></div><canvas width="2" height="2"></canvas>
        <script>
          const image = document.querySelector("img");
          const ctx = document.querySelector("canvas").getContext("2d");
          window.loads = [];
          image.addEventListener("error", () => loads.push("error"));
          image.addEventListener("load", () => {
            const box = image.getBoundingClientRect();
            ctx.drawImage(image, 0, 0, 2, 2);
            loads.push([image.naturalWidth, image.naturalHeight, box.width, box.height,
              document.getElementById("following").getBoundingClientRect().top,
              Array.from(ctx.getImageData(0, 0, 1, 1).data)]);
          });
          window.replaceImage = () => { image.srcset = "/wide.svg 2x"; };
        </script>`);
      return;
    }
    const width = req.url === "/square.svg" ? 20 : 40;
    res.writeHead(200, { "content-type": "image/svg+xml" }).end(
      `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="0" viewBox="0 0 ${width} 20"><rect width="100%" height="100%" fill="red"/></svg>`,
    );
  });
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 240, devicePixelRatio: 2 } });
    const globals = tab.context.globals!;
    const loads = globals["loads"] as unknown[];
    assert.equal(JSON.stringify(loads), JSON.stringify([[50, 0, 50, 50, 50, [0, 0, 0, 0]]]));
    (globals["replaceImage"] as () => void)();
    const deadline = Date.now() + 3_000;
    while (loads.length < 2 && Date.now() < deadline) await tab.pump(1, { settleMs: 15 });
    assert.equal(JSON.stringify(loads), JSON.stringify([
      [50, 0, 50, 50, 50, [0, 0, 0, 0]],
      [50, 0, 50, 25, 25, [0, 0, 0, 0]],
    ]));
    assert.deepEqual(fixture.seen.filter(({ url }) => url.endsWith(".svg")).map(({ url }) => url), ["/square.svg", "/wide.svg"]);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: cached image insertion, rendered dimensions and broken alternative text share layout state", async () => {
  const fixture = await serve((req, res) => {
    if (req.url === "/image.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="20"><rect width="40" height="20" fill="red"/></svg>',
      );
    } else if (req.url === "/missing.png") {
      res.writeHead(404).end();
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <img id="original" src="/image.svg" width="8" height="9" style="width:30px;height:20px;border:3px solid">
        <img id="broken" src="/missing.png" alt="alternative" width="200" height="100">
        <img id="empty" src="/missing.png" alt="">
        <script>
          const original = document.querySelector("#original");
          window.probe = () => {
            const copy = document.createElement("img");
            copy.src = original.currentSrc;
            document.body.appendChild(copy);
            const broken = document.querySelector("#broken");
            const empty = document.querySelector("#empty");
            const result = [original.width,original.height,copy.width,copy.height,copy.naturalWidth,
              broken.naturalWidth,broken.width > 16 && broken.width < 200,broken.height < 100,empty.width];
            original.style.display = "none";
            result.push(original.width,original.height);
            return JSON.stringify(result);
          };
        </script>`);
    }
  });
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url, { viewport: { width: 320, height: 240 }, keepAlive: true });
    const probe = tab.context.globals?.["probe"] as () => string;
    assert.equal(probe(), JSON.stringify([30, 20, 40, 20, 40, 0, true, true, 0, 8, 9]));
    await tab.pump(1);
    assert.equal(fixture.seen.filter(({ url }) => url === "/image.svg").length, 1);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: SVG object and isolated embed expose natural sizes before window load", async () => {
  const isolated = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "image/svg+xml" }).end(
      '<svg xmlns="http://www.w3.org/2000/svg" width="120" height="100%" viewBox="0 0 240 120"><rect width="240" height="120" fill="#b20f40"/></svg>',
    );
  });
  const parent = await serve((req, res) => {
    if (req.url === "/local.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" width="100%" height="100%" viewBox="0 0 80 80"><rect width="80" height="80" fill="#146532"/></svg>',
      );
      return;
    }
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <style>body{margin:0}section{display:flex;align-items:start}</style>
      <section><object data="/local.svg"></object></section>
      <section><embed src="${isolated.url}/foreign.svg" type="image/svg+xml"></section>
      <script>
        const local = document.querySelector("object");
        const remote = document.querySelector("embed");
        const rect = element => {
          const { width, height } = element.getBoundingClientRect();
          return [width, height];
        };
        window.measure = () => JSON.stringify([
          rect(local), rect(remote), local.contentDocument?.contentType,
          local.contentWindow?.innerWidth, local.contentWindow?.innerHeight,
        ]);
        addEventListener("load", () => { window.atLoad = measure(); });
        window.resizeEmbedded = () => { local.style.width = "140px"; remote.style.height = "100px"; };
      </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(parent.url, { viewport: { width: 260, height: 400 } });
    const globals = tab.context.globals!;
    assert.equal(globals["atLoad"], JSON.stringify([[260, 260], [120, 60], "image/svg+xml", 260, 260]));
    assert.ok([...tab.context.frames.values()].some(frame => frame instanceof IsolatedFrame));
    (globals["resizeEmbedded"] as () => void)();
    assert.equal((globals["measure"] as () => string)(), JSON.stringify([[140, 140], [200, 100], "image/svg+xml", 140, 140]));
    await tab.pump(3);
    const png = decodePng(tab.pngBytes!);
    const pixel = (x: number, y: number) => Array.from(png.data.subarray((y * png.width + x) * 4, (y * png.width + x) * 4 + 4));
    assert.deepEqual(pixel(30, 30), [20, 101, 50, 255]);
    assert.deepEqual(pixel(50, 160), [178, 15, 64, 255]);
    assert.deepEqual(pixel(210, 160), [255, 255, 255, 255]);
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(isolated.server)]);
  }
});

void test("session: hidden object images start on reveal and a named object keeps its browsing context", async () => {
  const png = encodePng({ width: 32, height: 16, data: new Uint8Array(32 * 16 * 4).fill(255) });
  const fixture = await serve((req, res) => {
    if (req.url?.endsWith(".png")) {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(png);
    } else if (req.url === "/named" || req.url === "/next") {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>${req.url}</title>`);
    } else {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <style>.hidden{display:none}object{display:block}.invisible{visibility:hidden}</style>
        <object id="direct" class="hidden" data="/direct.png"></object>
        <div id="parent" class="hidden"><object data="/nested.png"></object></div>
        <object class="invisible" data="/invisible.png"></object>
        <object id="named" name="preview" data="/named"></object>
        <script>
          const object = document.getElementById("named");
          const direct = document.getElementById("direct");
          const ancestor = document.getElementById("parent");
          window.loadedTitles = [];
          object.addEventListener("load", () => window.loadedTitles.push(object.contentDocument.title));
          window.visibility = visible => [direct, ancestor].forEach(element => { element.className = visible ? "" : "hidden"; });
          window.rename = () => {
            const child = object.contentWindow;
            const initial = child.name;
            object.name = "new-attribute";
            const afterAttribute = child.name;
            child.name = "new-window-name";
            return JSON.stringify([initial, afterAttribute, child.name, window.open("/next", "new-window-name") === child]);
          };
        </script>`);
    }
  });
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url);
    const images = () => fixture.seen.filter(({ url }) => url.endsWith(".png")).map(({ url }) => url).sort();
    assert.deepEqual(images(), ["/invisible.png"]);
    const globals = tab.context.globals!;
    const show = globals["visibility"] as (visible: boolean) => void;
    show(true);
    assert.equal((globals["rename"] as () => string)(), JSON.stringify(["preview", "preview", "new-window-name", true]));
    const until = Date.now() + 3_000;
    while ((images().length < 3 || [...tab.context.frames.values()][0]?.title !== "/next") && Date.now() < until) {
      await tab.pump(1, { settleMs: 15 });
    }
    const [frame] = tab.context.frames.values();
    assert.equal(frame?.title, "/next");
    assert.deepEqual(Array.from(globals["loadedTitles"] as readonly string[]), ["/named", "/next"]);
    assert.equal(tab.url, fixture.url + "/");
    show(false);
    await tab.pump(1);
    show(true);
    await tab.pump(1);
    assert.deepEqual(images(), ["/direct.png", "/invisible.png", "/nested.png"]);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: window indices follow live document child contexts before their load events", async () => {
  const fixture = await serve((_req, res) => {
    const inline = '<iframe id="nested" srcdoc="&lt;title&gt;inner&lt;/title&gt;&lt;script&gt;top.postMessage(\'nested\',\'*\')&lt;/script&gt;"></iframe>';
    res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
      <iframe id="first" srcdoc="${inline.replaceAll("&", "&amp;").replaceAll('"', "&quot;")}"></iframe>
      <template><iframe srcdoc="<title>inert</title>"></iframe></template>
      <script>
        const first = document.getElementById("first");
        window.initialFrames = JSON.stringify([frames === window, window.length, window[0] === first.contentWindow,
          window[0].frameElement === first, window instanceof Window, Object.getPrototypeOf(window) === Window.prototype,
          Object.prototype.toString.call(window)]);
        addEventListener("message", event => {
          const outer = window[0];
          const inner = outer[0];
          window.nestedFrames = JSON.stringify([event.data, outer === outer.frames, outer.length,
            inner === event.source, inner.frameElement === outer.document.getElementById("nested"), inner.document.title]);
        });
        window.editFrames = () => {
          const next = document.createElement("iframe");
          document.body.prepend(next);
          const remember = next.contentWindow;
          const inserted = [window.length, window[0] === first.contentWindow, window[1] === remember];
          first.remove();
          return JSON.stringify([inserted, window.length, window[0] === remember, window[1] === undefined]);
        };
      </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url);
    const globals = tab.context.globals!;
    assert.equal(globals["initialFrames"], JSON.stringify([true, 1, true, true, true, true, "[object Window]"]));
    for (let index = 0; index < 3 && globals["nestedFrames"] === undefined; index++) await tab.pump(1);
    assert.equal(globals["nestedFrames"], JSON.stringify(["nested", true, 1, true, true, "inner"]));
    assert.equal((globals["editFrames"] as () => string)(), JSON.stringify([[2, true, true], 1, true, true]));
    await tab.pump(1);
    assert.equal(tab.context.frames.size, 1);
  } finally {
    tab.dispose();
    await close(fixture.server);
  }
});

void test("session: unlabelled object documents render and binary downloads preserve existing files", async () => {
  const dir = await mkdtemp(join(tmpdir(), "shia-object-downloads-"));
  const png = encodePng({ width: 2, height: 1, data: Uint8Array.of(60, 100, 140, 255, 60, 100, 140, 255) });
  const markup = '<!doctype html><title>Binary markup</title><script>fetch("/binary-executed");</script>';
  const fixture = await serve((req, res) => {
    if (req.url === "/payload.bin") {
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(markup);
    } else if (req.url === "/no-header") {
      res.writeHead(200).end('<!doctype html><title>Unlabelled</title><script>fetch("/html-executed");</script>');
    } else if (req.url === "/image.png") {
      res.writeHead(200, { "content-type": "application/octet-stream" }).end(png);
    } else if (req.url === "/") {
      res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html>
        <style>object{display:block}</style>
        <object id="binary" data="/payload.bin"><div id="fallback">Fallback</div></object>
        <object id="unlabelled" data="/no-header"></object><object id="image" data="/image.png"></object>
        <script>
          const binary = document.getElementById("binary");
          const unlabelled = document.getElementById("unlabelled");
          const image = document.getElementById("image");
          const events = [];
          for (const event of ["load", "error"]) binary.addEventListener(event, () => events.push(event));
          addEventListener("load", () => {
            const rect = image.getBoundingClientRect();
            window.state = JSON.stringify([binary.contentDocument.URL, events,
              document.getElementById("fallback").getClientRects().length, unlabelled.contentDocument.title,
              image.contentDocument, rect.width, rect.height]);
          });
        </script>`);
    } else res.writeHead(204).end();
  });
  const tab = new TabSession();
  tab.downloadsDir = dir;
  try {
    await writeFile(join(dir, "payload.bin"), "existing content");
    await tab.navigate(fixture.url);
    assert.equal(tab.context.globals?.["state"], JSON.stringify(["about:blank", [], 0, "Unlabelled", null, 2, 1]));
    assert.deepEqual((await readdir(dir)).sort(), ["payload (1).bin", "payload.bin"]);
    assert.equal(await readFile(join(dir, "payload.bin"), "utf8"), "existing content");
    assert.equal(await readFile(join(dir, "payload (1).bin"), "utf8"), markup);
    const deadline = Date.now() + 3_000;
    while (!fixture.seen.some(({ url }) => url === "/html-executed") && Date.now() < deadline) {
      await tab.pump(1, { settleMs: 15 });
    }
    assert.ok(fixture.seen.some(({ url }) => url === "/html-executed"));
    assert.ok(!fixture.seen.some(({ url }) => url === "/binary-executed"));
    assert.equal(fixture.seen.find(({ url }) => url === "/image.png")?.headers["sec-fetch-mode"], "no-cors");
  } finally {
    tab.dispose();
    await close(fixture.server);
    await rm(dir, { recursive: true, force: true });
  }
});

void test("session: object and embed choose document, image and fallback from the effective response", async () => {
  const tint = [15, 72, 112, 255];
  const image = encodePng({ width: 40, height: 30, data: Uint8Array.from(
    Array.from({ length: 1200 }, () => tint).flat(),
  ) });
  const foreign = await serve((_req, res) => {
    res.writeHead(200, { "Content-Type": "text/html" }).end("<!doctype html><title>Foreign document</title>");
  });
  const body = `<!doctype html><style>body{margin:0}object,embed{display:block}#fallback{width:65px;height:27px}</style>
    <object id="preview" data="/diagram#root"><div id="fallback">Fallback</div></object><embed id="other" src="/diagram#root">
    <script>
      const preview = document.getElementById("preview");
      const other = document.getElementById("other");
      window.events = [];
      preview.addEventListener("load", () => events.push("load"));
      preview.addEventListener("error", () => events.push("error"));
      window.choose = (source, type) => {
        preview.data = source;
        if (type === undefined) preview.removeAttribute("type");
        else preview.type = type;
      };
      window.describe = () => {
        const box = preview.getBoundingClientRect();
        const doc = preview.contentDocument;
        return [doc?.contentType ?? null, box.width, box.height,
          document.getElementById("fallback").getClientRects().length > 0,
          doc?.body?.textContent ?? null, doc?.querySelector("script") === null,
          other.getSVGDocument()?.documentElement.id ?? null, preview.data, preview.contentWindow];
      };
    </script>`;
  const local = await serve((req, res) => {
    const cache = { "Cache-Control": "no-store" };
    if (req.url === "/diagram") {
      res.writeHead(200, { ...cache, "Content-Type": "image/svg+xml" }).end(
        '<svg xmlns="http://www.w3.org/2000/svg" id="root" width="40" height="30"><rect width="40" height="30" fill="#0f4870"/></svg>',
      );
    } else if (req.url === "/figure") {
      res.writeHead(200, { ...cache, "Content-Type": "image/png" }).end(image);
    } else if (req.url === "/literal") {
      res.writeHead(200, { ...cache, "Content-Type": "text/plain; charset=utf-8" })
        .end("<script>globalThis.executed=true</script>");
    } else if (req.url === "/denied") {
      res.writeHead(200, { ...cache, "Content-Type": "text/html", "X-Frame-Options": "DENY" }).end("<b>Denied</b>");
    } else if (req.url === "/redirect") {
      res.writeHead(302, { ...cache, Location: foreign.url + "/blocked" }).end();
    } else {
      res.writeHead(200, { ...cache, "Content-Type": "text/html",
        "Content-Security-Policy": `object-src 'self'${req.url === "/cross" ? " " + foreign.url : ""}${req.url === "/policy" ? "; frame-src 'none'" : ""}`,
      }).end(body);
    }
  });
  const tab = new TabSession();
  try {
    await tab.navigate(local.url, { viewport: { width: 800, height: 600 } });
    const session = tab.context.globals!;
    const describe = session["describe"] as () => unknown[];
    const choose = session["choose"] as (url: string, type?: string) => void;
    const first = describe();
    assert.deepEqual(Array.from(first).slice(0, 4), ["image/svg+xml", 40, 30, false]);
    assert.equal(first[6], "root");
    assert.equal(first[7], local.url + "/diagram#root");
    assert.ok(first[8] !== null);

    choose("/figure", "image/png");
    await tab.pump(3);
    assert.deepEqual(Array.from(describe()).slice(0, 4), [null, 40, 30, false]);
    assert.equal((first[8] as { document: unknown }).document, null);
    const raster = decodePng(tab.pngBytes!);
    const pixel = (10 * raster.width + 10) * 4;
    assert.deepEqual(Array.from(raster.data.subarray(pixel, pixel + 4)), tint);

    choose("/figure");
    await tab.pump(3);
    assert.deepEqual(Array.from(describe()).slice(0, 4), ["image/png", 300, 150, false]);
    assert.deepEqual(local.seen.filter((entry) => entry.url === "/figure").map(({ headers }) => headers["sec-fetch-dest"]),
      ["object", "object"]);

    choose("/literal");
    await tab.pump(3);
    assert.deepEqual(Array.from(describe()).slice(0, 6),
      ["text/plain", 300, 150, false, "<script>globalThis.executed=true</script>", true]);
    assert.equal(describe()[8] === null, false);

    for (const route of ["/denied", "/redirect"]) {
      choose(route);
      await tab.pump(3);
      assert.deepEqual(Array.from(describe()).slice(0, 4), [null, 800, 27, true]);
    }
    assert.deepEqual(Array.from(session["events"] as string[]), ["load", "load", "load", "load", "error", "error"]);
    assert.equal(foreign.seen.length, 0);
    assert.deepEqual(local.seen.filter((entry) => entry.url === "/diagram").map(({ headers }) => headers["sec-fetch-dest"]).sort(),
      ["embed", "object"]);

    await tab.navigate(local.url + "/cross");
    const cross = tab.context.globals!;
    const switchSource = cross["choose"] as (url: string) => void;
    const crossDescribe = cross["describe"] as () => unknown[];
    const window = crossDescribe()[8];
    switchSource(foreign.url + "/visible");
    await tab.pump(3);
    const node = [...tab.page!.dom.nodes.values()].find((value) => value.attrs?.get("id") === "preview")!;
    assert.ok(tab.context.frameFor(node.id) instanceof IsolatedFrame);
    assert.equal(crossDescribe()[0], null);
    assert.equal(crossDescribe()[8], window);
    assert.throws(() => (window as { document: unknown }).document, { name: "SecurityError" });
    switchSource("/diagram#root");
    await tab.pump(3);
    assert.equal(crossDescribe()[8], window);
    assert.deepEqual(Array.from(crossDescribe()).slice(0, 4), ["image/svg+xml", 40, 30, false]);
    assert.deepEqual(Array.from(cross["events"] as string[]), ["load", "load", "load"]);

    const diagrams = local.seen.filter(({ url }) => url === "/diagram").length;
    await tab.navigate(local.url + "/policy");
    const policySession = tab.context.globals!;
    const policyDescribe = policySession["describe"] as () => unknown[];
    assert.deepEqual(Array.from(policyDescribe()).slice(0, 4), [null, 800, 27, true]);
    assert.equal(local.seen.filter(({ url }) => url === "/diagram").length, diagrams);
    const policyChoose = policySession["choose"] as (url: string, type: string) => void;
    policyChoose("/figure", "image/png");
    await tab.pump(3);
    assert.deepEqual(Array.from(policyDescribe()).slice(0, 4), [null, 40, 30, false]);
  } finally {
    tab.dispose();
    await close(local.server);
    await close(foreign.server);
  }
});

void test("session: frame reload dispatches load and restores the live scroll for ASCII and Unicode fragments", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
    if (req.url?.startsWith("/child?case=") === true) {
      res.end(`<!doctype html><style>body{margin:0}.space{height:1200px}</style>
        <div class="space"></div><div id="ascii">ASCII</div><div class="space"></div>
        <div id="中文">Unicode</div><div class="space"></div>`);
      return;
    }
    res.end(`<!doctype html><style>body{margin:0}iframe{display:block;border:0}</style>
      <iframe id="child"></iframe><script>
        const child = document.getElementById("child");
        window.loads = 0;
        child.addEventListener("load", () => window.loads++);
        window.next = (fragment) => { child.src = "/child?case=" + fragment + "#" + fragment; };
        window.reloadChild = (y) => {
          child.contentWindow.scrollTo(0, y);
          child.style.height = y === 0 ? "300px" : "330px";
          child.contentWindow.location.reload();
        };
        window.childScroll = () => child.contentWindow.scrollY;
      </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url, { viewport: { width: 800, height: 600 } });
    const globals = tab.context.globals!;
    const next = globals["next"] as (fragment: string) => void;
    const reloadChild = globals["reloadChild"] as (y: number) => void;
    const childScroll = globals["childScroll"] as () => number;
    for (const [fragment, position] of [["ascii", 0], [encodeURIComponent("中文"), 321]] as const) {
      const loads = Number(globals["loads"]);
      next(fragment);
      await tab.pump(3);
      assert.equal(globals["loads"], loads + 1);
      assert.ok(childScroll() >= 1200);
      reloadChild(position);
      await tab.pump(3);
      assert.equal(globals["loads"], loads + 2);
      assert.equal(childScroll(), position);
    }
    assert.equal(seen.filter((request) => request.url.startsWith("/child?case=")).length, 4);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("session: same-origin frame navigation stays live and retained helpers recheck the origin", async () => {
  const foreign = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" }).end("<!doctype html><title>Other origin</title>");
  });
  const local = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    if (req.url === "/child") {
      res.end('<!doctype html><div style="height:1200px"></div><a id="target" href="#">Anchor</a>');
      return;
    }
    res.end(`<!doctype html><iframe id="frame" src="/child"></iframe><script>
      const frame = document.getElementById("frame");
      let locationHelper, historyBack;
      window.navigateChild = () => {
        locationHelper = frame.contentWindow.location;
        historyBack = frame.contentWindow.history.back;
        locationHelper.hash = "target";
        return locationHelper.href;
      };
      window.replaceChild = () => { frame.src = ${JSON.stringify(foreign.url + "/child")}; };
      window.testSavedHelpers = () => JSON.stringify([
        () => locationHelper.hash,
        () => historyBack(),
        () => frame.contentWindow.history
      ].map(read => {
        try { read(); return null; }
        catch (error) { return error.name; }
      }));
    </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(local.url + "/parent", { keepAlive: true });
    const runtime = tab.context.globals!;
    assert.equal((runtime["navigateChild"] as () => string)(), local.url + "/child#target");
    await tab.pump();
    (runtime["replaceChild"] as () => void)();
    await tab.pump();
    assert.deepEqual(JSON.parse((runtime["testSavedHelpers"] as () => string)()),
      ["SecurityError", "SecurityError", "SecurityError"]);
  } finally {
    tab.dispose();
    await close(local.server);
    await close(foreign.server);
  }
});

void test("session: classic and module scripts read scroll offsets updated by the window and element aliases", async (t) => {
  const script = `
    window.scroll({top:101.55});
    const box = document.getElementById('scroller');
    box.scroll(0, 20.6);
    sessionStorage.setItem('afterScroll', [scrollY, pageYOffset, box.scrollTop].join('/'));
    window.scrollTo({top:202.75});
    box.scrollTo({top:31.8});
    sessionStorage.setItem('afterScrollTo', [scrollY, pageYOffset, box.scrollTop].join('/'));
  `;
  const { server, url } = await serve((req, res) => {
    if (req.url === "/scroll.mjs") {
      res.setHeader("content-type", "text/javascript");
      res.end(script);
      return;
    }
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.end(fragmentDocument + (req.url === "/module"
      ? '<script type="module" src="/scroll.mjs"></script>'
      : `<script>${script}</script>`));
  });
  try {
    for (const route of ["/classic", "/module"]) {
      await t.test(route, async () => {
        const tab = new TabSession();
        try {
          await tab.navigate(url + route, { viewport: { width: 390, height: 844 }, keepAlive: true });
          assert.equal(tab.sessionStorage.getItem("afterScroll"), "102/102/21");
          assert.equal(tab.sessionStorage.getItem("afterScrollTo"), "203/203/32");
          assert.equal(tab.scrollY, 203);
        } finally {
          tab.dispose();
        }
      });
    }
  } finally {
    await close(server);
  }
});

void test("session: guest location/history queue REAL navigation intents", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    // Only /src carries the assign script — the target is a quiet document
    // (otherwise each landing would re-queue a navigation forever).
    res.end(
      req.url === "/src"
        ? `<html><body><script>location.assign('/target');</script><p>src</p></body></html>`
        : req.url === "/assignment"
          ? `<html><body><script>window.location = '/target-assigned';</script><p>src</p></body></html>`
          : `<html><body><p>target</p></body></html>`,
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/src`);
    // The script's location.assign ran during boot → the session drained the
    // intent and actually navigated (real browsers do this post-task).
    assert.equal(tab.url, `${url}/target`, "guest location.assign navigated for real");
    assert.ok(
      seen.some((s) => s.url === "/target"),
      "the target request hit the wire",
    );
    await tab.navigate(`${url}/assignment`);
    assert.equal(tab.url, `${url}/target-assigned`);
    assert.ok(seen.some((s) => s.url === "/target-assigned"));
  } finally {
    await close(server);
  }
});

void test("session: history.pushState rewrites the URL without fetching", async () => {
  const { server, url, seen } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      `<html><body><script>` +
        `history.pushState({s:1}, '', '/spa/state-1');` +
        `history.pushState({s:2}, '', '/spa/state-2');` +
        `</script><p>spa</p></body></html>`,
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    assert.equal(tab.url, `${url}/spa/state-2`, "pushState URL is committed");
    assert.equal((tab.context.globals?.["document"] as { URL: string }).URL, tab.url);
    assert.equal(tab.historyList.length, 3, "two same-document entries pushed");
    const hits = seen.length;
    // Same-document traversal back across pushState entries: NO reload.
    await tab.back();
    assert.equal(tab.url, `${url}/spa/state-1`);
    assert.equal(seen.length, hits, "pushState traversal never touched the network");
    await tab.back();
    assert.equal(tab.url, `${url}/`, "back across the pushState boundary lands on the doc entry");
  } finally {
    await close(server);
  }
});

void test("session: document addresses follow same-document entries and survive a retained page restore", async () => {
  const { server, url, seen } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/other" ? "<p>Other document</p>" : `<!doctype html>
      <base href="./assets/"><a id="relative" href="chapter.html">Chapter</a>
      <script>
        window.readAddress = () => [
          document.URL, document.documentURI, document.baseURI, location.href,
          document.querySelector("a").href
        ];
        window.editAddress = () => {
          history.pushState({ edit: true }, "", "edited.html?draft");
          window.pushed = readAddress();
          history.replaceState({ edit: false }, "", "/reading/entry.html#end");
          history.replaceState({ edit: true }, "", "");
          return readAddress();
        };
        window.events = [];
        for (const name of ["popstate", "hashchange"]) {
          window.addEventListener(name, () => events.push([name, document.URL]));
        }
      </script>`);
  });
  const tab = new TabSession(1);
  try {
    const initial = `${url}/docs/index.html`;
    const edited = `${url}/reading/entry.html#end`;
    await tab.navigate(initial);
    const globals = tab.context.globals!;
    const document = globals["document"] as { URL: string };
    const readAddress = globals["readAddress"] as () => string[];
    const editAddress = globals["editAddress"] as () => string[];
    const addresses = (current: string) => [
      current, current, `${url}/docs/assets/`, current, `${url}/docs/assets/chapter.html`,
    ];
    assert.deepEqual(Array.from(readAddress()), addresses(initial));
    assert.deepEqual(Array.from(editAddress()), addresses(edited));
    assert.deepEqual(Array.from(globals["pushed"] as string[]), addresses(`${url}/docs/assets/edited.html?draft`));
    await tab.pump(1);
    assert.equal(tab.url, edited);
    const hits = seen.length;
    await tab.back();
    assert.deepEqual(Array.from(readAddress()), addresses(initial));
    await tab.forward();
    assert.deepEqual(Array.from(readAddress()), addresses(edited));
    assert.equal(seen.length, hits);
    const events = globals["events"] as string[][];
    assert.deepEqual(Array.from(events, (event) => Array.from(event)), [
      ["popstate", initial], ["hashchange", initial],
      ["popstate", edited], ["hashchange", edited],
    ]);
    await tab.navigate(`${url}/other`);
    assert.equal(document.URL, edited);
    await tab.back();
    assert.equal(tab.context.globals?.["document"], document);
    assert.deepEqual(Array.from(readAddress()), addresses(edited));
    assert.equal(seen.length, hits + 1);
    const location = globals["location"] as { hash: string };
    location.hash = "new heading";
    const hashed = `${url}/reading/entry.html#new%20heading`;
    assert.equal(location.hash, "#new%20heading");
    assert.deepEqual(Array.from(readAddress()), addresses(hashed));
    const history = globals["history"] as { replaceState(state: unknown, unused: string, url: string): void };
    history.replaceState({ edit: false }, "", "");
    await tab.pump(1);
    assert.equal(tab.url, hashed);
    assert.equal(seen.length, hits + 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("session: scroll restoration on traverse", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/tall"
        ? `<html><body><div style="height:5000px">tall</div></body></html>`
        : `<html><body><p>short</p></body></html>`,
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(`${url}/tall`);
    await tab.scrollBy(0, 800, { settle: true });
    const scrolled = tab.scrollY;
    assert.ok(scrolled > 100, `scrolled to ${scrolled}`);
    await tab.navigate(`${url}/short`);
    await tab.back();
    assert.equal(tab.scrollY, scrolled, "back() restored the tall page's scroll position");
  } finally {
    await close(server);
  }
});

void test("registry: same origin shares storage; different origins isolate", () => {
  const reg = new LocalStorageRegistry();
  const a1 = reg.forOrigin("https://a.example/x");
  const a2 = reg.forOrigin("https://a.example/y");
  const b = reg.forOrigin("https://b.example/");
  a1.setItem("k", "v");
  assert.equal(a2.getItem("k"), "v", "same origin ⇒ same store");
  assert.equal(b.getItem("k"), null, "other origin ⇒ isolated");
});


