/**
 * RFC 0030 — site isolation: cross-origin iframes run in their own worker
 * (OOPIF). The Phase-4 done-when fixture: a cross-origin iframe proves NO
 * DOM reach across the process boundary, and postMessage still routes.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { nodeId } from "@browser-engine/ir";
import { decodePng } from "@browser-engine/test-harness";

import { TabSession } from "./tab-session.js";
import { TabHost } from "./tab-host.js";
import { BrowsingContext } from "./browsing-context.js";
import { IsolatedFrame } from "./isolated-frame.js";
import { siteIsolationKey, shouldIsolateFrame } from "./site-isolation.js";

process.env["BROWSER_ENGINE_USE_CURL"] = "0";

function serve(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    req.on("end", () => handler(req, res));
    req.resume();
  });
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

const sleep = (ms: number): Promise<void> =>
  new Promise((r) => setTimeout(r, ms));



const HTML = (body: string): string =>
  `<!doctype html><html><body>${body}</body></html>`;

async function settleUntil(tab: TabSession, ready: () => boolean, details?: () => string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!ready() && Date.now() < deadline) {
    await tab.pump(1, { settleMs: 15 });
    await sleep(5);
  }
  assert.ok(ready(), details?.());
}

void test("positioned wheel input and focused keys reach local and isolated frames without parent events", async () => {
  const child = HTML(`<style>body{margin:0;height:1000px}</style><main>Scroll inside the frame</main><script>
    addEventListener("wheel", event => {
      if (event.deltaY < 0) event.preventDefault();
      parent.postMessage(["wheel", event.isTrusted, event.defaultPrevented, event.clientX, event.clientY], "*");
    }, { passive: false });
    addEventListener("message", event => {
      if (event.data === "state") event.source.postMessage(["state", scrollY], "*");
    });
    addEventListener("keydown", event => {
      if (event.key === "ArrowUp") event.preventDefault();
      parent.postMessage(["key", event.key, event.isTrusted, event.defaultPrevented, event.target.tagName], "*");
    });
  </script>`);
  const reply = (res: ServerResponse, content: string): void => {
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" }).end(content);
  };
  const remote = await serve((_req, res) => reply(res, child));
  const local = await serve((req, res) => reply(res, req.url === "/child" ? child : HTML(`
    <style>body{margin:0;height:1000px}iframe{border:4px solid;transform:scale(1.25);transform-origin:0 0}</style>
    <iframe src="${req.url === "/remote" ? remote.url : ""}/child"></iframe><script>
      const frame = document.querySelector("iframe");
      const wheels = [];
      const keys = [];
      let parentEvents = 0;
      addEventListener("wheel", () => parentEvents++);
      addEventListener("keydown", () => parentEvents++);
      addEventListener("message", event => {
        if (event.source !== frame.contentWindow) return;
        if (event.data[0] === "wheel") wheels.push(event.data.slice(1));
        if (event.data[0] === "key") keys.push(event.data.slice(1));
        if (event.data[0] === "state") window.result = JSON.stringify([event.data[1], wheels, keys, parentEvents, scrollY]);
      });
      window.ask = () => frame.contentWindow.postMessage("state", "*");
    </script>`)));
  try {
    for (const isolated of [false, true]) {
      const tab = new TabSession();
      try {
        await tab.navigate(local.url + (isolated ? "/remote" : "/local"));
        await settleUntil(tab, () => tab.context.frames.size === 1);
        const frame = tab.context.frames.values().next().value;
        assert.equal(frame instanceof IsolatedFrame, isolated);
        await tab.wheelAt(65, 55, 0, 64);
        await tab.wheelAt(65, 55, 0, -32);
        await tab.clickAt(65, 55);
        await tab.pressKey("ArrowDown", "ArrowDown");
        await tab.pressKey("ArrowUp", "ArrowUp");
        const ask = tab.context.globals?.["ask"];
        assert.ok(typeof ask === "function");
        ask();
        await settleUntil(tab, () => typeof tab.context.globals?.["result"] === "string");
        assert.equal(tab.context.globals?.["result"], JSON.stringify([
          104, [[true, false, 48, 40], [true, true, 48, 40]], [["ArrowDown", true, false, "BODY"], ["ArrowUp", true, true, "BODY"]], 0, 0,
        ]));
      } finally {
        tab.dispose();
      }
    }
  } finally {
    await Promise.all([close(local.server), close(remote.server)]);
  }
});

void test("same-origin frame properties follow navigation and imported nodes belong to the receiving document", async () => {
  const parent = HTML(`<script>
    const frame = document.createElement("iframe");
    const results = [];
    let first;
    frame.onload = () => {
      const child = frame.contentWindow;
      if (child.location.href.endsWith("/first")) {
        first = child;
        child.valueFromParent = 11;
        results.push([child.increment(), child.valueFromParent, window.answerFromChild]);
        const template = child.document.getElementById("template");
        const imported = document.importNode(template, true);
        const leaf = imported.content.firstChild;
        results.push([imported.ownerDocument === document, leaf.prefix, leaf.getAttributeNS("urn:data", "id"),
          leaf.textContent, template.content.firstChild !== leaf, template.ownerDocument === child.document]);
        frame.src = "/second";
      } else if (child.location.href.endsWith("/second")) {
        results.push([first === child, typeof child.valueFromParent, child.increment()]);
        child.valueFromParent = 2;
        results.push([child.increment(), child.valueFromParent, window.answerFromChild]);
        window.result = JSON.stringify(results);
      }
    };
    frame.src = "/first";
    document.body.appendChild(frame);
  </script>`);
  const child = HTML(`<template id="template"></template><script>
    const template = document.getElementById("template");
    const leaf = document.createElementNS("urn:sample", "ex:leaf");
    leaf.setAttributeNS("urn:data", "data:id", "42");
    leaf.append("sample");
    template.content.appendChild(leaf);
    function increment() {
      if (typeof window.valueFromParent !== "number") return typeof window.valueFromParent;
      parent.answerFromChild = ++window.valueFromParent;
      return window.valueFromParent;
    }
  </script>`);
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
    res.end(req.url === "/owner" ? parent : child);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(url + "/owner");
    await settleUntil(tab, () => typeof tab.context.globals?.["result"] === "string");
    assert.equal(tab.context.globals?.["result"], JSON.stringify([
      [12, 12, 12], [true, "ex", "42", "sample", true, true],
      [true, "undefined", "undefined"], [3, 3, 3],
    ]));
  } finally {
    tab.dispose();
    await close(server);
  }
});

for (const mode of ["local-src", "isolated-src", "isolated-to-srcdoc", "committed-to-local"] as const) {
  void test(`iframe source replacement cancels pending work and retains the WindowProxy (${mode})`, { timeout: 12_000 }, async () => {
    const events: string[] = [];
    const referrers: (string | undefined)[] = [];
    let pending: ServerResponse | undefined;
    let gate: ServerResponse | undefined;
    const latest = HTML('<title>Latest frame</title><script>fetch("/latest-ran");</script>');
    const committed = mode === "committed-to-local";
    const local = mode === "local-src";
    const frameResponse = (req: IncomingMessage, res: ServerResponse): void => {
      if (req.url === "/assets/slow") {
        pending = res;
        referrers.push(req.headers.referer);
        res.on("close", () => events.push("cancelled"));
        res.writeHead(200, { "content-type": "text/html" }).flushHeaders();
      } else if (req.url === "/assets/latest" || req.url === "/present") {
        referrers.push(req.headers.referer);
        res.writeHead(200, { "content-type": "text/html" }).end(req.url === "/present"
          ? HTML("<title>Present frame</title>") : latest);
      } else {
        events.push(req.url ?? "");
        res.writeHead(204).end();
      }
    };
    const isolated = await serve(frameResponse);
    const parent = await serve((req, res) => {
      if (req.url === "/permit") {
        gate = res;
        return;
      }
      if (req.url !== "/owner") {
        frameResponse(req, res);
        return;
      }
      const start = local ? "slow" : isolated.url + (committed ? "/present" : "/assets/slow");
      const replacement = mode === "isolated-to-srcdoc"
        ? `frame.srcdoc = ${JSON.stringify(latest).replaceAll("<", "\\u003c")}; frame.src = "/ignored";`
        : `frame.src = ${JSON.stringify(mode === "isolated-src" ? isolated.url + "/assets/latest" : "latest")};`;
      res.writeHead(200, { "content-type": "text/html" }).end(HTML(`
        <base href="/assets/"><iframe src="${start}" referrerpolicy="no-referrer"></iframe>
        <script>
          const frame = document.querySelector("iframe");
          const captured = frame.contentWindow;
          window.loads = [];
          frame.addEventListener("load", () => loads.push([
            captured === frame.contentWindow, captured.closed, frame.contentDocument?.title ?? null,
          ]));
          const replace = () => fetch("/permit").then(() => { ${replacement} });
          window.startSlow = () => { frame.src = "${isolated.url}/assets/slow"; replace(); };
          ${committed ? "" : "replace();"}
        </script>`));
    });
    const tab = new TabSession();
    try {
      const opened = tab.navigate(parent.url + "/owner");
      let loading: Promise<unknown> = opened;
      if (committed) {
        await opened;
        (tab.context.globals?.["startSlow"] as () => void)();
        loading = tab.pump(1);
      }
      await Promise.all([
        loading,
        (async () => {
          const deadline = Date.now() + 4_000;
          while ((pending === undefined || gate === undefined) && Date.now() < deadline) await sleep(10);
          assert.ok(pending && gate);
          gate.writeHead(204).end();
        })(),
      ]);
      await settleUntil(tab, () => events.includes("cancelled") && events.includes("/latest-ran"));
      await tab.pump(2);
      assert.equal(pending?.destroyed, true);
      assert.ok(!events.includes("/ignored"));
      assert.ok(referrers.length >= (committed ? 3 : mode === "isolated-to-srcdoc" ? 1 : 2));
      assert.ok(referrers.every(referrer => referrer === undefined));
      const loads = tab.context.globals?.["loads"];
      assert.equal(JSON.stringify(loads), JSON.stringify([
        ...(committed ? [[true, false, null]] : []),
        [true, false, mode === "isolated-src" ? null : "Latest frame"],
      ]));
      const [frame] = tab.context.frames.values();
      assert.ok(frame instanceof (mode === "isolated-src" ? IsolatedFrame : BrowsingContext));
      assert.equal(frame.title, "Latest frame");
      if (committed) {
        await tab.back();
        assert.equal(tab.url, parent.url + "/owner");
        const [restored] = tab.context.frames.values();
        assert.ok(restored instanceof IsolatedFrame);
        assert.equal(restored.url, isolated.url + "/present");
      }
    } finally {
      tab.dispose();
      parent.server.closeAllConnections();
      isolated.server.closeAllConnections();
      await Promise.all([close(parent.server), close(isolated.server)]);
    }
  });
}

for (const outcome of ["document", "fallback"] as const) {
  void test(`independent frame loads keep object fallback behind its own response (${outcome})`, { timeout: 12_000 }, async () => {
    let slow: ServerResponse | undefined;
    let object: ServerResponse | undefined;
    const requests: string[] = [];
    const remote = await serve((req, res) => {
      requests.push(req.url ?? "");
      if (req.url === "/slow") {
        slow = res;
        res.writeHead(200, { "content-type": "text/html" }).flushHeaders();
      } else {
        res.writeHead(200, { "content-type": "text/html" }).end(HTML("<title>Remote sibling</title>"));
      }
    });
    const markup = `<iframe src="${remote.url}/slow"></iframe>
      <iframe src="/local" onload="fetch('/local-loaded')"></iframe>
      <object data="/object"><iframe src="/fallback"></iframe></object>
      <iframe src="${remote.url}/remote" onload="fetch('/remote-loaded')"></iframe>`;
    const parent = await serve((req, res) => {
      requests.push(req.url ?? "");
      if (req.url === "/object") object = res;
      else if (req.url === "/owner") {
        const body = outcome === "document" ? markup : "";
        res.writeHead(200, { "content-type": "text/html" }).end(HTML(`${body}<script>
          addEventListener("load", () => fetch("/parent-loaded"));
          window.insertFrames = () => { document.body.insertAdjacentHTML("beforeend", ${JSON.stringify(markup)}); };
        </script>`));
      } else if (req.url === "/local" || req.url === "/fallback") {
        res.writeHead(200, { "content-type": "text/html" }).end(HTML("<title>Local sibling</title>"));
      } else res.writeHead(204).end();
    });
    const tab = new TabSession();
    const waitFor = async (ready: () => boolean): Promise<void> => {
      const deadline = Date.now() + 3_000;
      while (!ready() && Date.now() < deadline) await sleep(10);
      assert.ok(ready(), JSON.stringify(requests));
    };
    try {
      const opened = tab.navigate(parent.url + "/owner");
      let loading: Promise<unknown> = opened;
      if (outcome === "fallback") {
        await opened;
        (tab.context.globals?.["insertFrames"] as () => void)();
        loading = tab.pump(1);
      }
      await Promise.all([
        loading,
        (async () => {
          await waitFor(() => slow !== undefined && object !== undefined &&
            requests.includes("/local-loaded") && requests.includes("/remote-loaded"));
          assert.ok(!requests.includes("/fallback"));
          if (outcome === "document") assert.ok(!requests.includes("/parent-loaded"));
          slow!.end(HTML("<title>Released frame</title>"));
          object!.writeHead(outcome === "document" ? 200 : 404, { "content-type": "text/html" }).end(HTML("<title>Object</title>"));
        })(),
      ]);
      await waitFor(() => requests.includes("/parent-loaded"));
      assert.equal(requests.filter(path => path === "/fallback").length, outcome === "fallback" ? 1 : 0);
      assert.equal(tab.context.frames.size, 4);
    } finally {
      tab.dispose();
      parent.server.closeAllConnections();
      remote.server.closeAllConnections();
      await Promise.all([close(parent.server), close(remote.server)]);
    }
  });
}

void test("a queued isolated-frame message neither stalls a replacement nor reaches the next document", { timeout: 12_000 }, async () => {
  const requests: string[] = [];
  let held: ServerResponse | undefined;
  const child = await serve((req, res) => {
    requests.push(req.url ?? "");
    if (req.url === "/held.js") {
      held = res;
      res.writeHead(200, { "content-type": "application/javascript" }).flushHeaders();
      res.on("close", () => { if (!res.writableEnded) requests.push("cancelled"); });
      return;
    }
    const pages: Record<string, string> = {
      "/present": '<title>Present</title><script>fetch("/present-history?" + history.length);</script>',
      "/middle": '<title>Middle</title><script>fetch("/middle-history?" + history.length);</script><script src="/held.js"></script>',
      "/latest": `<title>Latest</title><script>
        fetch("/latest-history?" + history.length);
        addEventListener("message", event => fetch(event.data === "current" ? "/current" : "/wrong-recipient"));
        </script>`,
    };
    const body = pages[req.url ?? ""];
    if (body === undefined) res.writeHead(204).end();
    else res.writeHead(200, { "content-type": "text/html" }).end(HTML(body));
  });
  const owner = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(`
      <iframe src="${child.url}/present"></iframe><script>
        const frame = document.querySelector("iframe");
        window.loads = [];
        window.historySizes = [];
        frame.addEventListener("load", () => {
          loads.push(frame.src);
          historySizes.push(history.length);
          if (loads.length === 2) frame.contentWindow.postMessage("current", "*");
        });
        window.begin = () => { frame.src = "${child.url}/middle"; };
        window.replace = () => {
          const channel = new MessageChannel();
          frame.contentWindow.postMessage("old", "*", [channel.port2]);
          channel.port1.close();
          frame.src = "${child.url}/latest";
        };
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(owner.url);
    const globals = tab.context.globals!;
    (globals["begin"] as () => void)();
    await Promise.all([
      tab.pump(1),
      (async () => {
        const deadline = Date.now() + 3_000;
        while ((held === undefined || !requests.includes("/middle-history?2")) && Date.now() < deadline) await sleep(10);
        assert.ok(held && requests.includes("/middle-history?2"), JSON.stringify(requests));
        (globals["replace"] as () => void)();
      })(),
    ]);
    await settleUntil(tab, () => requests.includes("cancelled") && requests.includes("/current"));
    assert.ok(!requests.includes("/wrong-recipient"));
    assert.ok(requests.includes("/present-history?1"));
    assert.ok(requests.includes("/latest-history?2"));
    assert.equal(JSON.stringify(globals["loads"]), JSON.stringify([child.url + "/present", child.url + "/latest"]));
    assert.equal(JSON.stringify(globals["historySizes"]), JSON.stringify([1, 2]));
    const [frame] = tab.context.frames.values();
    assert.ok(frame instanceof IsolatedFrame);
    assert.equal(frame.title, "Latest");
    await tab.back();
    assert.equal(frame.url, child.url + "/present");
    await tab.forward();
    assert.equal(frame.url, child.url + "/latest");
  } finally {
    tab.dispose();
    owner.server.closeAllConnections();
    child.server.closeAllConnections();
    await Promise.all([close(owner.server), close(child.server)]);
  }
});

void test("frame viewports preserve CSS content size and device scale across local and isolated resizing", async () => {
  const childPage = HTML(`
    <style>
      body { margin: 0; background: #be0000 }
      @media (resolution: 2dppx) { body { background: #009900 } }
    </style>
    <script>
      let resizes = 0;
      addEventListener("resize", () => resizes++);
      const report = phase => parent.postMessage({ id: location.pathname, phase,
        values: [innerWidth, innerHeight, devicePixelRatio, matchMedia("(resolution: 2dppx)").matches, resizes]
      }, "*");
      addEventListener("message", event => report(event.data));
      report("boot");
    </script>`);
  let localLoads = 0;
  let remoteLoads = 0;
  const outerFrame = await serve((_req, res) => {
    remoteLoads++;
    res.writeHead(200, { "content-type": "text/html" }).end(childPage);
  });
  const parent = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/local") {
      localLoads++;
      res.end(childPage);
      return;
    }
    if (req.url === "/away") {
      res.end(HTML("<title>Away</title>"));
      return;
    }
    res.end(HTML(`
      <style>
        body { margin: 0 }
        iframe { position: absolute; left: 10px; width: 40vw; height: 90px; border: 4px solid black; padding: 6px }
        #local { top: 10px } #remote { top: 140px }
      </style>
      <script>
        window.replies = {};
        addEventListener("message", ({data}) => { replies[data.phase + data.id] = JSON.stringify(data.values); });
        window.probe = phase => {
          document.getElementById("local").contentWindow.postMessage(phase, "*");
          document.getElementById("remote").contentWindow.postMessage(phase, "*");
        };
      </script>
      <iframe id="local" src="/local"></iframe>
      <iframe id="remote" src="${outerFrame.url}/remote"></iframe>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(parent.url, { viewport: { width: 500, height: 320, devicePixelRatio: 2 }, keepAlive: true });
    const frames = [...tab.context.frames.values()];
    assert.ok(frames[0] instanceof BrowsingContext);
    assert.ok(frames[1] instanceof IsolatedFrame);
    const globals = tab.context.globals!;
    const replies = globals["replies"] as Record<string, string | undefined>;
    const probe = globals["probe"] as (phase: string) => void;
    const check = async (phase: string, values: readonly unknown[], rgb: readonly number[]): Promise<void> => {
      if (phase !== "boot") probe(phase);
      await settleUntil(tab, () => replies[phase + "/local"] !== undefined && replies[phase + "/remote"] !== undefined);
      for (const id of ["/local", "/remote"]) {
        assert.equal(replies[phase + id], JSON.stringify(values), `${phase} ${id}`);
      }
      const bitmap = decodePng(tab.pngBytes!);
      const dpr = tab.viewport.devicePixelRatio!;
      for (const y of [30, 160]) {
        const offset = 4 * (y * dpr * bitmap.width + 30 * dpr);
        assert.deepEqual([...bitmap.data.subarray(offset, offset + 3)], rgb);
      }
      assert.deepEqual([...tab.context.frames.values()], frames);
      assert.deepEqual([localLoads, remoteLoads], [1, 1]);
    };
    await check("boot", [200, 90, 2, true, 0], [0, 153, 0]);
    await tab.applyViewport({ width: 500, height: 320, devicePixelRatio: 1 });
    await check("scale", [200, 90, 1, false, 0], [190, 0, 0]);
    await tab.applyViewport({ width: 450, height: 320 });
    await check("resize", [180, 90, 1, false, 1], [190, 0, 0]);
    await tab.navigate(parent.url + "/away");
    await tab.applyViewport({ width: 500, height: 320, devicePixelRatio: 2 });
    await tab.back();
    await check("restored", [200, 90, 2, true, 2], [0, 153, 0]);
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(outerFrame.server)]);
  }
});

void test("retained cross-origin frame trees release shared image transfers until restored", async () => {
  const svg = (width: number, height: number, fill: string): string =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><rect width="100%" height="100%" fill="${fill}"/></svg>`;
  const initial = svg(40, 30, "blue");
  const replacement = svg(80, 48, "red");
  let leafLoads = 0;
  let middleLoads = 0;
  let slowRequests = 0;
  let cancelled = false;
  const leaf = await serve((req, res) => {
    if (req.url === "/held.svg") {
      slowRequests++;
      res.writeHead(200, { "content-type": "image/svg+xml", "cache-control": "no-store" });
      if (slowRequests === 1) {
        res.on("close", () => { cancelled = !res.writableEnded; });
        res.write(replacement.slice(0, 24));
      } else {
        res.end(replacement);
      }
      return;
    }
    if (req.url === "/initial.svg") {
      res.writeHead(200, { "content-type": "image/svg+xml" }).end(initial);
      return;
    }
    leafLoads++;
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(`
      <style>body { margin: 0 } img { display: block } #box { position: absolute; top: 64px; width: 100px; height: 50px }</style>
      <img id="image" src="/initial.svg"><div id="box"></div>
      <script>
        const image = document.getElementById("image");
        let loads = 0;
        let errors = 0;
        const report = () => parent.postMessage([image.naturalWidth, image.naturalHeight, loads, errors].join(","), "*");
        image.addEventListener("load", () => { loads++; report(); });
        image.addEventListener("error", () => { errors++; report(); });
        addEventListener("message", ({data}) => {
          if (data === "start") {
            image.src = "/held.svg";
            document.getElementById("box").style.backgroundImage = "url('/held.svg')";
          } else if (data === "report") report();
        });
      </script>`));
  });
  const frameMarkup = (url: string): string => `<style>body { margin: 0 } iframe { display: block; border: 0 }</style>
    <iframe id="child" width="240" height="140" src="${url}"></iframe>`;
  const middle = await serve((_req, res) => {
    middleLoads++;
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(`${frameMarkup(leaf.url)}
      <script>
        const child = document.getElementById("child");
        addEventListener("message", ({data, origin}) => {
          if (origin === "${leaf.url}") parent.postMessage(data, "*");
          else child.contentWindow.postMessage(data, "*");
        });
      </script>`));
  });
  const parent = await serve((req, res) => {
    const away = req.url === "/away";
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(away ? "<p>Away</p>" : `${frameMarkup(middle.url)}
      <script>
        addEventListener("message", ({data}) => { window.imageState = data; });
        addEventListener("beforeunload", event => event.preventDefault());
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(`${parent.url}/host`, { viewport: { width: 300, height: 200, devicePixelRatio: 1 } });
    const frame = [...tab.context.frames.values()][0];
    assert.ok(frame instanceof IsolatedFrame);
    const globals = tab.context.globals!;
    const send = (command: string) => frame.deliverRemoteMessage(command, middle.url, parent.url, tab.url);
    send("report");
    await settleUntil(tab, () => globals["imageState"] === "40,30,1,0", () => JSON.stringify({
      stage: "initial image", imageState: globals["imageState"], middleLoads, leafLoads, slowRequests,
    }));
    send("start");
    await settleUntil(tab, () => slowRequests === 1);
    await tab.navigate(`${parent.url}/host#same`);
    assert.equal(tab.context.globals, globals);
    assert.equal(cancelled, false);

    tab.confirmBeforeLeave = () => false;
    await tab.navigate(`${parent.url}/away`);
    assert.equal(tab.url, `${parent.url}/host#same`);
    assert.equal(cancelled, false);
    tab.confirmBeforeLeave = () => true;

    await tab.navigate(`${parent.url}/away`);
    await settleUntil(tab, () => cancelled);
    assert.equal(slowRequests, 1);
    assert.equal(frame.closed, false);
    await tab.back();
    assert.equal(tab.url, `${parent.url}/host#same`);
    assert.equal(tab.context.globals, globals);
    assert.equal([...tab.context.frames.values()][0], frame);
    const showsBothImages = (): boolean => {
      const bitmap = decodePng(tab.pngBytes!);
      return [16, 80].every(y => {
        const offset = 4 * (y * bitmap.width + 16);
        return bitmap.data[offset] === 255 && bitmap.data[offset + 1] === 0 && bitmap.data[offset + 2] === 0;
      });
    };
    await settleUntil(tab, () => globals["imageState"] === "80,48,2,0" && showsBothImages());
    assert.deepEqual([middleLoads, leafLoads, slowRequests], [1, 1, 2]);
  } finally {
    tab.dispose();
    leaf.server.closeAllConnections();
    await Promise.all([close(parent.server), close(middle.server), close(leaf.server)]);
  }
});

void test("joint back and forward restore a live OOPIF without granting DOM access", async () => {
  const child = await serve((req, res) => {
    const marked = req.url === "/second";
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>${marked ? "Second" : "First"}</title>
      <p style="background:${marked ? "#0020ff" : "#c00000"}">Remote page</p>
      <script>
        const report = () => parent.postMessage({path:location.pathname, hash:location.hash,
          state:history.state, length:history.length}, "*");
        addEventListener("popstate", report);
        addEventListener("message", ({data}) => {
          if (data === "next") setTimeout(() => location.assign("/second"), 100);
          if (data === "push") history.pushState({step:1}, "", "#state");
          if (data === "replace") history.replaceState({step:2}, "", "#replace");
          if (data === "back") history.back();
          if (data === "report") report();
        });
      </script>`));
  });
  const parent = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(req.url === "/away" ? "<p>Away</p>" :
      `<script>addEventListener("message", ({data}) => { window.lastRemote = data; });</script>
       <iframe id="remote" src="${child.url}/first" width="240" height="140"></iframe>
       <button id="detach" onclick="document.getElementById('remote').remove()">Detach frame</button>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(`${parent.url}/host`);
    const frame = [...tab.context.frames.values()][0];
    assert.ok(frame instanceof IsolatedFrame);
    assert.equal(tab.canGoBack(), false);
    const originalPixels = frame.framePngBytes;
    const fire = (command: string) => frame.deliverRemoteMessage(command, child.url, parent.url, tab.url);
    fire("push");
    await settleUntil(tab, () => frame.url.endsWith("/first#state") && tab.canGoBack());
    fire("replace");
    await settleUntil(tab, () => frame.url.endsWith("/first#replace"));
    fire("next");
    await settleUntil(tab, () => frame.title === "Second");
    assert.notDeepEqual(frame.framePngBytes, originalPixels);

    await tab.back();
    assert.equal(tab.url, `${parent.url}/host`);
    assert.equal(frame.url, `${child.url}/first#replace`);
    assert.equal(frame.title, "First");
    assert.deepEqual(frame.framePngBytes, originalPixels);
    fire("report");
    const state = () => tab.context.globals?.["lastRemote"] as { state?: { step?: number } } | undefined;
    await settleUntil(tab, () => state()?.state?.step === 2);
    assert.deepEqual(JSON.parse(JSON.stringify(state())), {
      path: "/first", hash: "#replace", state: { step: 2 }, length: 3,
    });

    fire("back");
    await settleUntil(tab, () => frame.url === `${child.url}/first`);
    assert.equal(tab.canGoBack(), false);
    assert.equal(tab.canGoForward(), true);
    await tab.forward();
    await tab.forward();
    assert.equal(frame.url, `${child.url}/second`);
    assert.equal(tab.canGoForward(), false);

    await tab.navigate(`${parent.url}/away`);
    await tab.back();
    assert.equal(tab.url, `${parent.url}/host`);
    assert.equal([...tab.context.frames.values()][0], frame);
    assert.equal(frame.url, `${child.url}/second`);
    assert.equal(frame.documentFor(), null);
    assert.throws(() => frame.proxyFor(tab.context)["document"], { name: "SecurityError" });
    const page = tab.page;
    assert.ok(page);
    const button = [...page.dom.nodes.values()].find((node) => node.attrs?.get("id") === "detach");
    assert.ok(button);
    page.runtime?.clickElement?.(button.id);
    await settleUntil(tab, () => frame.closed);
    assert.equal(tab.canGoBack(), false);
    assert.equal(tab.canGoForward(), true);
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(child.server)]);
  }
});

void test("joint history restores nested remote state after the embedding page is evicted", async () => {
  const leaf = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>Leaf</title><p>Leaf document</p><script>
      addEventListener("message", ({data}) => {
        if (data === "push") history.pushState({count:9}, "", "#remembered");
        if (data === "report") parent.postMessage({hash:location.hash, state:history.state, length:history.length}, "*");
      });
    </script>`));
  });
  const middle = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>Middle</title><iframe id="leaf" src="${leaf.url}/leaf"></iframe><script>
      addEventListener("message", ({data}) => {
        if (typeof data === "string") document.getElementById("leaf").contentWindow.postMessage(data, "*");
        else parent.postMessage(data, "*");
      });
    </script>`));
  });
  const parent = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(req.url === "/host" ? `<iframe src="${middle.url}/middle"></iframe><script>
      addEventListener("message", ({data}) => { window.leafReport = data; });
    </script>` : "<p>Outside the frame tree</p>"));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(`${parent.url}/host`);
    const frame = () => {
      const value = [...tab.context.frames.values()][0];
      assert.ok(value instanceof IsolatedFrame);
      return value;
    };
    const first = frame();
    const send = (command: string) => frame().deliverRemoteMessage(command, middle.url, parent.url, tab.url);
    const report = () => tab.context.globals?.["leafReport"] as { hash: string; state: { count: number } | null } | undefined;
    send("push");
    await settleUntil(tab, () => tab.canGoBack());
    send("report");
    await settleUntil(tab, () => report()?.state?.count === 9);

    for (let step = 0; step < 4; step++) await tab.navigate(`${parent.url}/away-${step}`);
    assert.equal(first.closed, true);
    for (let step = 0; step < 4; step++) await tab.back();
    assert.equal(tab.url, `${parent.url}/host`);
    assert.notEqual(frame(), first);
    send("report");
    await settleUntil(tab, () => report()?.state?.count === 9);
    assert.deepEqual(JSON.parse(JSON.stringify(report())), {
      hash: "#remembered", state: { count: 9 }, length: 6,
    });
    await tab.back();
    assert.equal(tab.canGoBack(), false);
    send("report");
    await settleUntil(tab, () => report()?.hash === "" && report()?.state === null);
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(middle.server), close(leaf.server)]);
  }
});

void test("a cross-origin iframe rejoins the embedder after a same-origin redirect", async () => {
  let parentUrl = "";
  const child = await serve((req, res) => {
    if (req.url === "/redirect") {
      res.writeHead(307, { location: `${parentUrl}/local` }).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>Remote</title><script>
      addEventListener("message", ({data}) => { if (data === "navigate") location.assign("/redirect"); });
    </script>`));
  });
  let localLoads = 0;
  const redirectedMethods: (string | undefined)[] = [];
  const parent = await serve((req, res) => {
    if (req.url === "/local") {
      localLoads += 1;
      redirectedMethods.push(req.method);
      res.writeHead(req.headers.cookie?.includes("migration-auth=ready") === true ? 200 : 401, {
        "content-type": "text/html",
        "set-cookie": ["handoff=ready; Path=/", "private=1; HttpOnly; Path=/"],
      });
      res.end(HTML(`<title>Loading</title><p id="rejoined">Local frame</p><script>
        document.title = localStorage.getItem("embedder") + ":" + document.cookie;
      </script>`));
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": "migration-auth=ready; Path=/; HttpOnly",
    });
    if (req.url?.startsWith("/away-") === true) {
      res.end(HTML("<p>Outside</p>"));
      return;
    }
    res.end(HTML(`<script>localStorage.setItem("embedder", "Shared storage");</script>
      <iframe id="remote" src="${child.url}/remote"></iframe>`));
  });
  parentUrl = parent.url;
  const tab = new TabSession();
  try {
    await tab.navigate(`${parent.url}/host`);
    const frame = () => [...tab.context.frames.values()][0];
    const isolated = frame();
    assert.ok(isolated instanceof IsolatedFrame);
    const windowProxy = tab.context.frameLookup(isolated.ownerElement);
    assert.ok(windowProxy);
    assert.throws(() => windowProxy["document"], { name: "SecurityError" });
    await isolated.navigate(`${child.url}/redirect`, {
      method: "POST", body: "step=join", contentType: "application/x-www-form-urlencoded",
    });
    await settleUntil(tab, () => frame() instanceof BrowsingContext);
    const local = frame();
    assert.ok(local instanceof BrowsingContext);
    assert.equal(local.url, `${parent.url}/local`);
    assert.equal(local.title, "Shared storage:handoff=ready");
    assert.ok(local.documentFor(tab.context));
    assert.equal(tab.context.frameLookup(isolated.ownerElement), windowProxy);
    assert.ok(windowProxy["document"]);
    assert.equal(localLoads, 1);
    assert.deepEqual(redirectedMethods, ["POST"]);
    assert.equal(tab.canGoBack(), true);
    await tab.back();
    assert.equal(frame(), isolated);
    assert.equal(isolated.documentFor(), null);
    assert.throws(() => windowProxy["document"], { name: "SecurityError" });
    await tab.forward();
    assert.equal(frame(), local);
    assert.equal(localLoads, 1);
    local.sessionHost.assign(`${child.url}/outward`);
    await settleUntil(tab, () => {
      const active = frame();
      return active instanceof IsolatedFrame && active.url === `${child.url}/outward`;
    });
    const outward = frame();
    assert.ok(outward instanceof IsolatedFrame);
    assert.equal(outward.documentFor(), null);
    await tab.back();
    assert.equal(frame(), local);
    await tab.back();
    assert.equal(frame(), isolated);
    await tab.forward();
    assert.equal(frame(), local);
    await tab.forward();
    assert.equal(frame(), outward);
    assert.equal(localLoads, 1);
    await tab.back();
    local.sessionHost.pushState({ migrated: true }, "#retained");
    await tab.pump(1);
    for (let index = 0; index < 4; index++) await tab.navigate(`${parent.url}/away-${index}`);
    assert.equal(isolated.closed, true);
    for (let index = 0; index < 4; index++) await tab.back();
    const restored = frame();
    assert.ok(restored instanceof BrowsingContext);
    assert.notEqual(restored, local);
    assert.equal(restored.url, `${parent.url}/local#retained`);
    assert.deepEqual(JSON.parse(JSON.stringify(restored.sessionHost.currentState)), { migrated: true });
    assert.ok(restored.documentFor(tab.context));
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(child.server)]);
  }
});

void test("direct same-origin frame loads use the embedder's cookies and keep opaque documents remote", async () => {
  let parentUrl = "";
  const child = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>Remote</title><script>
      addEventListener("message", ({data}) => location.assign(${JSON.stringify(parentUrl)} + data));
    </script>`));
  });
  const requests: ReadonlyArray<string | undefined>[] = [];
  const parent = await serve((req, res) => {
    if (req.url === "/host") {
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "session=present; Path=/; HttpOnly",
      });
      res.end(HTML(`<iframe src="${child.url}/start"></iframe>`));
      return;
    }
    requests.push([req.url, req.headers.cookie]);
    if (req.url === "/reroute") {
      res.writeHead(302, { location: `${child.url}/elsewhere` }).end();
      return;
    }
    res.writeHead(req.headers.cookie?.includes("session=present") === true ? 200 : 401, {
      "content-type": "text/html",
      ...(req.url === "/opaque" ? { "content-security-policy": "sandbox allow-scripts" } : {}),
    });
    res.end(HTML(`<title>${req.url === "/opaque" ? "Opaque" : "Authorized"}</title>`));
  });
  parentUrl = parent.url;
  try {
    for (const path of ["/allowed", "/opaque", "/reroute"]) {
      const tab = new TabSession();
      try {
        await tab.navigate(`${parent.url}/host`);
        const frame = () => [...tab.context.frames.values()][0];
        const isolated = frame();
        assert.ok(isolated instanceof IsolatedFrame);
        isolated.deliverRemoteMessage(path, child.url, parent.url, tab.url);
        const destination = path === "/reroute" ? `${child.url}/elsewhere` : parent.url + path;
        await settleUntil(tab, () => frame()?.url === destination);
        const active = frame();
        if (path === "/allowed") {
          assert.ok(active instanceof BrowsingContext);
          assert.equal(active.title, "Authorized");
          assert.ok(active.documentFor(tab.context));
        } else {
          assert.equal(active, isolated);
          assert.equal(isolated.documentFor(), null);
          if (path === "/opaque") assert.equal(isolated.title, "Opaque");
        }
      } finally {
        tab.dispose();
      }
    }
    assert.deepEqual(requests, [
      ["/allowed", "session=present"],
      ["/opaque", "session=present"],
      ["/reroute", "session=present"],
    ]);
  } finally {
    await Promise.all([close(parent.server), close(child.server)]);
  }
});

void test("window.open routes through nested workers to the direct parent or the top-level frame", async () => {
  const requests: Array<{ url: string; referer?: string }> = [];
  const leaf = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>Leaf</title><script>
      addEventListener("message", ({data}) => {
        const expected = data.target === "_parent" ? parent : top;
        const returned = window.open("", data.target, "noopener");
        parent.postMessage({checked:true, same:returned===expected, blocked:returned===null}, "*");
        if (returned!==null) window.open(new URL(data.url), data.target, "noreferrer");
      });
    </script>`));
  });
  const middle = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/destination") {
      requests.push({ url: req.url, ...(req.headers.referer !== undefined ? { referer: req.headers.referer } : {}) });
      res.end(HTML("<title>Parent destination</title>"));
      return;
    }
    const sandbox = req.url === "/sandboxed" ? ' sandbox="allow-scripts allow-top-navigation"' : "";
    res.end(HTML(`<title>Intermediate</title><iframe id="nested" src="${leaf.url}/leaf"${sandbox}></iframe>
       <script>addEventListener("message", ({data}) => {
         if (data.checked) parent.postMessage(data, "*");
         else document.getElementById("nested").contentWindow.postMessage(data, "*");
       });</script>`));
  });
  const outer = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/top-destination") {
      requests.push({ url: req.url, ...(req.headers.referer !== undefined ? { referer: req.headers.referer } : {}) });
      res.end(HTML("<title>Top destination</title>"));
      return;
    }
    const path = req.url === "/sandbox-test" ? "/sandboxed" : "/middle";
    res.end(HTML(`<title>Outer</title><iframe src="${middle.url}${path}"></iframe>
      <script>addEventListener("message", ({data}) => { window.openReport = data; });</script>`));
  });
  try {
    const cases = [
      { target: "_parent", host: "/host", url: `${middle.url}/destination`, blocked: false },
      { target: "_top", host: "/host", url: `${outer.url}/top-destination`, blocked: false },
      { target: "_parent", host: "/sandbox-test", url: `${middle.url}/destination`, blocked: true },
    ];
    for (const scenario of cases) {
      const tab = new TabSession();
      try {
        const top = outer.url + scenario.host;
        await tab.navigate(top);
        const frame = [...tab.context.frames.values()][0];
        assert.ok(frame instanceof IsolatedFrame);
        const initiatorCount = requests.length;
        frame.deliverRemoteMessage({ target: scenario.target, url: scenario.url }, middle.url, outer.url, top);
        if (scenario.target === "_top") {
          await settleUntil(tab, () => tab.url === scenario.url);
          assert.equal(tab.title, "Top destination");
        } else {
          const report = () => tab.context.globals?.["openReport"] as { same?: boolean; blocked?: boolean } | undefined;
          await settleUntil(tab, () => report() !== undefined);
          assert.equal(report()?.blocked, scenario.blocked);
          assert.equal(report()?.same, !scenario.blocked);
          if (scenario.blocked) {
            assert.equal(frame.title, "Intermediate");
            assert.equal(requests.length, initiatorCount);
          } else {
            await settleUntil(tab, () => frame.url === scenario.url);
            assert.equal(frame.title, "Parent destination");
          }
          assert.equal(tab.url, top);
        }
      } finally {
        tab.dispose();
      }
    }
    assert.deepEqual(requests, [{ url: "/destination" }, { url: "/top-destination" }]);
  } finally {
    await Promise.all([close(outer.server), close(middle.server), close(leaf.server)]);
  }
});

void test("cross-origin iframe messaging transfers typed data and ports in both directions", async () => {
  const child = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>Remote</title><script>
      addEventListener("message", (event) => {
        const remote = new MessageChannel();
        remote.port1.onmessage = ({data}) => event.ports[0].postMessage("received:" + data);
        const data = event.data;
        event.source.postMessage({port:remote.port2, result:[
          event instanceof MessageEvent, data.loop===data, data.map instanceof Map, data.map.get("big")===8n,
          data.bytes instanceof Uint16Array, data.port===event.ports[0], event.ports[0] instanceof MessagePort,
          Array.from(data.bytes)
        ]}, {targetOrigin:event.origin, transfer:[remote.port2]});
      });
    </script>`));
  });
  const parent = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>Awaiting transfer</title><iframe id="child" src="${child.url}/child"></iframe>
      <script>
        const child = document.getElementById("child");
        addEventListener("message", (event) => {
          const data = event.data;
          globalThis.result = [event.source===child.contentWindow, event.origin, data.port===event.ports[0], ...data.result];
          event.ports[0].postMessage("ack");
        });
        child.addEventListener("load", () => {
          const {port1,port2} = new MessageChannel();
          const bytes=new Uint16Array([33, 1010]);
          const message={bytes, map:new Map([["big",8n]]), port:port2}; message.loop=message;
          port1.onmessage = ({data}) => { document.title = data; };
          child.contentWindow.postMessage(message, "${child.url}", [bytes.buffer, port2]);
          globalThis.detached = bytes.byteLength;
        });
      </script>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(parent.url);
    await settleUntil(tab, () => tab.title === "received:ack");
    assert.equal(tab.context.globals?.["detached"], 0);
    assert.deepEqual(JSON.parse(JSON.stringify(tab.context.globals?.["result"])), [
      true, child.url, true, true, true, true, true, true, true, true, [33, 1010],
    ]);
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(child.server)]);
  }
});

void test("the desktop tab router transfers a live MessagePort to an opener", async () => {
  const child = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>Sending</title><script>
      const channel = new MessageChannel();
      channel.port1.onmessage = ({data}) => { document.title = data; };
      const bytes = new Uint8Array([42]);
      const packet = {bytes, port:channel.port2, set:new Set([99n])}; packet.loop = packet;
      opener.postMessage(packet, "*", [bytes.buffer, channel.port2]);
      document.title = bytes.byteLength===0 ? "Detached" : "Not detached";
    </script>`));
  });
  const parent = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<title>Waiting for port</title><script>
      addEventListener("message", (event) => {
        const {data, ports} = event;
        const checks = [event instanceof MessageEvent, event.origin === "${child.url}", data.loop === data,
          data.set instanceof Set, data.set.has(99n), data.bytes instanceof Uint8Array,
          data.port === ports[0], ports[0] instanceof MessagePort];
        if (checks.every(Boolean)) {
          ports[0].postMessage("Reply " + data.bytes[0]);
          document.title = "Port received";
        } else document.title = "Invalid transfer " + JSON.stringify(checks);
      });
      window.open("${child.url}/child", "_blank");
    </script>`));
  });
  const host = new TabHost();
  const opener = host.active;
  try {
    await opener.navigate(parent.url);
    const deadline = Date.now() + 5_000;
    while (host.list().length < 2 || host.active.title !== "Reply 42" || opener.title !== "Port received") {
      if (Date.now() >= deadline) break;
      await opener.pump(1, { settleMs: 10 });
      if (host.active !== opener) await host.active.pump(1, { settleMs: 10 });
      await sleep(5);
    }
    assert.equal(opener.title, "Port received");
    assert.equal(host.active.title, "Reply 42");
  } finally {
    await host.dispose();
    await Promise.all([close(parent.server), close(child.server)]);
  }
});

void test("a killed remote iframe renderer restores its document, session and history in the same WindowProxy", async () => {
  const requests: { url: string; cookie: string | undefined }[] = [];
  const child = await serve((req, res) => {
    requests.push({ url: req.url ?? "", cookie: req.headers.cookie });
    res.writeHead(200, {
      "content-type": "text/html",
      ...(req.url === "/first" ? { "set-cookie": "remote=stored; Path=/" } : {}),
    });
    res.end(HTML(`<title>Remote</title><p>Remote frame</p><script>
      const visit = Number(sessionStorage.getItem("visits")) + 1;
      sessionStorage.setItem("visits", visit);
      document.title = location.pathname + ":" + visit;
      addEventListener("message", ({data}) => {
        if (data === "next") location.assign("/second");
        if (data === "mark") history.replaceState({ saved: 42 }, "", "#saved");
        if (data === "report") parent.postMessage([location.pathname, location.hash, history.state, history.length, visit], "*");
      });
    </script>`));
  });
  const parent = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<script>addEventListener("message", ({data}) => { window.remoteState = data; });</script>
      <iframe src="${child.url}/first" width="240" height="140"></iframe>`));
  });
  const tab = new TabSession();
  try {
    await tab.navigate(parent.url);
    const [entry] = tab.context.frames;
    assert.ok(entry !== undefined);
    const [owner, frame] = entry;
    assert.ok(frame instanceof IsolatedFrame);
    const proxy = tab.context.frameLookup(owner);
    const send = (data: string): void => frame.deliverRemoteMessage(data, child.url, parent.url, tab.url);
    send("next");
    await settleUntil(tab, () => frame.title === "/second:2");
    send("mark");
    await settleUntil(tab, () => frame.url.endsWith("#saved"));
    const previousFrame = frame.framePngBytes;
    await frame.killRenderer();
    send("report");
    const deadline = Date.now() + 4_000;
    while (frame.title !== "/second:3" && Date.now() < deadline) await sleep(10);
    assert.equal(frame.title, "/second:3");
    assert.notEqual(frame.framePngBytes, previousFrame);
    assert.equal(tab.context.frameLookup(owner), proxy);
    assert.throws(() => proxy?.["document"], { name: "SecurityError" });
    assert.equal(requests.filter((req) => req.url === "/second").length, 2);
    assert.equal(requests.filter((req) => req.url === "/second").at(-1)?.cookie, "remote=stored");
    await settleUntil(tab, () => tab.context.globals?.["remoteState"] !== undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(tab.context.globals?.["remoteState"])), [
      "/second", "#saved", { saved: 42 }, 2, 3,
    ]);
    await tab.back();
    assert.equal(frame.url, `${child.url}/first`);
    await tab.forward();
    assert.equal(frame.url, `${child.url}/second#saved`);
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(child.server)]);
  }
});

void test("remote iframe startup messages see the navigation checkpoint before renderer recovery", async () => {
  const visits: string[] = [];
  let releaseResponse!: () => void;
  const canRespond = new Promise<void>((resolve) => { releaseResponse = resolve; });
  const child = await serve((req, res) => {
    const path = req.url ?? "";
    visits.push(path);
    const script = path === "/first" ? `
      addEventListener("message", ({data}) => {
        if (data !== "next") return;
        parent.postMessage("leaving", "*");
        location.assign("/second");
      });
    ` : `
      const count = Number(sessionStorage.getItem("visits")) + 1;
      sessionStorage.setItem("visits", String(count));
      parent.postMessage(count, "*");
    `;
    const respond = () => {
      res.writeHead(200, { "content-type": "text/html" }).end(HTML(`<title>${path}</title><script>${script}</script>`));
    };
    if (path === "/first") respond();
    else void canRespond.then(respond);
  });
  const reports: { count: unknown; origin: string; url: string; checkpoint: string | undefined }[] = [];
  const frame = new IsolatedFrame({
    ownerElement: nodeId(1),
    onMessageOut(source, message, origin) {
      if (message.packet.data === "leaving") {
        releaseResponse();
        return;
      }
      reports.push({ count: message.packet.data, origin, url: source.url, checkpoint: source.historyStep?.snapshot.entry.url });
    },
  });
  const parentUrl = "http://localhost/parent";
  const second = `${child.url}/second`;
  const waitForReport = async (count: number): Promise<void> => {
    const deadline = performance.now() + 5_000;
    while (reports.length < count && performance.now() < deadline) await sleep(5);
    assert.equal(reports.length, count);
  };
  try {
    assert.equal(await frame.load({
      url: `${child.url}/first`, viewport: { width: 240, height: 140, devicePixelRatio: 1 },
      ancestorOrigins: [new URL(parentUrl).origin], parentUrl, parentIsTopLevel: true,
    }), true);
    frame.deliverRemoteMessage("next", child.url, new URL(parentUrl).origin, parentUrl);
    await waitForReport(1);
    assert.deepEqual(reports[0], { count: 1, origin: child.url, url: second, checkpoint: second });
    await frame.killRenderer();
    await waitForReport(2);
    assert.deepEqual(reports[1], { count: 2, origin: child.url, url: second, checkpoint: second });
    assert.deepEqual(visits, ["/first", "/second", "/second"]);
  } finally {
    releaseResponse();
    frame.dispose();
    await close(child.server);
  }
});

void test("iframe window identity is synchronous on insertion and follows navigation until removal", async () => {
  const remote = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(`<script>
      addEventListener("message", event => event.source.postMessage("remote:" + event.data, event.origin));
    </script>`));
  });
  const parent = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/local") {
      res.end(HTML(`<p id="local">Local child</p><script>
        addEventListener("message", event => event.source.postMessage("local:" + event.data, event.origin));
      </script>`));
      return;
    }
    res.end(HTML(`
      <div id="container"><iframe id="static" src="/local"></iframe></div>
      <script>
        const staticFrame = document.getElementById("static");
        const staticWindow = staticFrame.contentWindow;
        window.staticIdentity = !!staticWindow;
        staticFrame.addEventListener("load", () => { staticIdentity = !!staticWindow && staticWindow === staticFrame.contentWindow; });
        const frame = document.createElement("iframe");
        frame.src = "${remote.url}/child";
        window.beforeAttach = frame.contentWindow === null;
        document.body.append(frame);
        let captured = frame.contentWindow;
        window.attachState = [!!captured, captured?.closed === false];
        window.reports = [];
        frame.addEventListener("load", () => {
          const origin = new URL(frame.src).origin;
          if (captured === frame.contentWindow) captured?.postMessage("probe", origin);
        });
        addEventListener("message", event => {
          reports.push([event.data, event.source === captured, event.origin]);
        });
        window.rejoin = () => { frame.src = location.origin + "/local"; };
        window.replaceFrame = () => {
          const old = captured;
          frame.remove();
          const detached = frame.contentWindow === null;
          document.body.append(frame);
          captured = frame.contentWindow;
          window.replaced = [detached, !!captured, captured !== old, old?.closed === true];
        };
        window.removeStatic = () => {
          document.getElementById("container").replaceChildren(staticFrame);
          window.staticReplaced = staticWindow?.closed === true && staticFrame.contentWindow !== staticWindow;
        };
      </script>`));
  });
  const tab = new TabSession();
  const read = (name: string): unknown => JSON.parse(JSON.stringify(tab.context.globals?.[name] ?? null));
  const call = (name: string): void => {
    const callback = tab.context.globals?.[name];
    assert.equal(typeof callback, "function");
    (callback as () => void)();
  };
  try {
    await tab.navigate(parent.url);
    assert.equal(read("beforeAttach"), true);
    assert.equal(read("staticIdentity"), true);
    assert.deepEqual(read("attachState"), [true, true]);
    await settleUntil(tab, () => (read("reports") as unknown[]).length === 1);
    assert.deepEqual(read("reports"), [["remote:probe", true, remote.url]]);
    call("rejoin");
    await settleUntil(tab, () => (read("reports") as unknown[]).length === 2);
    assert.deepEqual((read("reports") as unknown[]).at(-1), ["local:probe", true, parent.url]);
    call("replaceFrame");
    assert.deepEqual(read("replaced"), [true, true, true, true]);
    await settleUntil(tab, () => (read("reports") as unknown[]).length === 3);
    assert.deepEqual((read("reports") as unknown[]).at(-1), ["local:probe", true, parent.url]);
    call("removeStatic");
    assert.equal(read("staticReplaced"), true);
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(remote.server)]);
  }
});

void test("initial iframe documents are live, preserve writes and inherit the correct origin and partition", async () => {
  const parent = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(HTML(`<base href="/assets/">
      <script>
        localStorage.setItem("blank-marker", "regular");
        const frame = document.createElement("iframe");
        document.body.append(frame);
        const child = frame.contentWindow;
        const doc = frame.contentDocument;
        window.initial = [doc.URL, doc.baseURI, child.origin, child.localStorage.getItem("blank-marker")];
        doc.body.innerHTML = '<p id="note">Written before load</p>';
        doc.title = "Initial edits";
        frame.addEventListener("load", () => {
          window.retained = [doc === frame.contentDocument, child === frame.contentWindow, doc.title,
            doc.getElementById("note").textContent];
        });
        addEventListener("message", event => {
          window.reply = [event.data, event.source === child, event.origin];
        });
        child.addEventListener("message", new child.Function("event", 'event.source.postMessage("ack:" + event.data, event.origin)'));
        child.postMessage("initial", location.origin);
        const credentiallessBlank = () => {
          const frame = document.createElement("iframe");
          frame.credentialless = true;
          document.body.append(frame);
          return frame.contentWindow;
        };
        const initialCredentialless = credentiallessBlank();
        const before = initialCredentialless.localStorage.getItem("blank-marker");
        initialCredentialless.localStorage.setItem("blank-marker", "temporary");
        window.partition = [before, credentiallessBlank().localStorage.getItem("blank-marker"), localStorage.getItem("blank-marker")];
        const opaque = document.createElement("iframe");
        opaque.setAttribute("sandbox", "allow-scripts");
        document.body.append(opaque);
        window.opaque = opaque.contentDocument === null;
        try { void opaque.contentWindow.document; }
        catch (error) { window.opaqueError = error.name; }
      </script>`));
  });
  const tab = new TabSession();
  const read = (name: string): unknown => JSON.parse(JSON.stringify(tab.context.globals?.[name] ?? null));
  try {
    await tab.navigate(parent.url);
    assert.deepEqual(read("initial"), ["about:blank", `${parent.url}/assets/`, parent.url, "regular"]);
    assert.deepEqual(read("retained"), [true, true, "Initial edits", "Written before load"]);
    assert.deepEqual(read("partition"), ["regular", "temporary", "temporary"]);
    assert.equal(read("opaque"), true);
    assert.equal(read("opaqueError"), "SecurityError");
    await settleUntil(tab, () => read("reply") !== null);
    assert.deepEqual(read("reply"), ["ack:initial", true, parent.url]);
    await tab.navigate(`${parent.url}/?fresh`);
    assert.deepEqual(read("partition"), ["regular", "temporary", "temporary"]);
  } finally {
    tab.dispose();
    await close(parent.server);
  }
});

void test("real documents resolve their window in the calling realm through frame navigation", async () => {
  const remote = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" }).end(HTML("<main>Remote document</main>"));
  });
  const parent = await serve((req, res) => {
    if (req.url === "/views.mjs") {
      res.writeHead(200, { "content-type": "text/javascript" }).end(`
        const frame = parent.document.getElementById("frame");
        window.inspect = () => [document.defaultView === window, parent.document.defaultView === parent];
        window.ownView = () => document.defaultView;
        document.body.addEventListener("view-check", () => {
          window.moduleEvent = [frame.contentDocument.defaultView === window, document.defaultView === window];
        });
        parent.postMessage("module-ready", location.origin);
      `);
      return;
    }
    res.setHeader("content-type", "text/html");
    if (req.url === "/local") {
      res.end(HTML('<script type="module" src="/views.mjs"></script>'));
      return;
    }
    if (req.url === "/return") {
      res.end(HTML('<main id="returned">New document</main>'));
      return;
    }
    res.end(HTML(`
      <style>#verify{position:fixed;left:12px;top:12px;width:160px;height:44px}</style>
      <button id="verify">Verify window</button><iframe id="frame" src="/local"></iframe>
      <script>
        const frame = document.getElementById("frame");
        const results = window.results = {};
        addEventListener("message", event => {
          if (event.data === "module-ready") results.source = event.source === frame.contentWindow;
        });
        document.getElementById("verify").addEventListener("click", event => {
          const view = frame.contentWindow;
          const doc = frame.contentDocument;
          const defaultView = Object.getOwnPropertyDescriptor(Document.prototype, "defaultView").get;
          results.click = [event.isTrusted, defaultView.call(doc) === view, doc.body.ownerDocument.defaultView === view];
          results.module = [...view.inspect(), view.ownView() === view, view.inspect === view.inspect];
          doc.body.addEventListener("view-check", () => { results.event = doc.defaultView === view; });
          doc.body.dispatchEvent(new Event("view-check"));
          results.childEvent = view.moduleEvent;
          Promise.resolve().then(() => { results.promise = doc.defaultView === view; });
          setTimeout(() => { results.timer = doc.defaultView === view; }, 0);
          let atRemote = false;
          frame.addEventListener("load", () => {
            if (atRemote) {
              const returned = frame.contentDocument;
              if (returned?.getElementById("returned") === null || returned === null) return;
              results.returned = [frame.contentWindow === view, returned.defaultView === view, doc.defaultView === null];
              frame.remove();
              results.removed = returned.defaultView === null;
              return;
            }
            if (frame.contentDocument !== null) return;
            atRemote = true;
            let denied = false;
            try { void view.document; } catch (error) { denied = error.name === "SecurityError"; }
            results.remote = [view === frame.contentWindow, doc.defaultView === null, denied];
            frame.src = "/return";
          });
          setTimeout(() => { frame.src = ${JSON.stringify(remote.url)}; }, 30);
        });
      </script>`));
  });
  const viewport = { width: 800, height: 600 };
  const tab = new TabSession();
  const results = (): Record<string, unknown> => JSON.parse(JSON.stringify(tab.context.globals?.["results"] ?? {})) as Record<string, unknown>;
  try {
    const page = await tab.navigate(parent.url, { viewport, keepAlive: true });
    assert.ok(page !== null);
    await settleUntil(tab, () => results()["source"] !== undefined);
    await tab.clickAt(80, 32);
    await settleUntil(tab, () => results()["removed"] !== undefined).catch(() => assert.fail(JSON.stringify(results())));
    assert.deepEqual(results(), {
      source: true,
      click: [true, true, true],
      module: [true, true, true, true],
      event: true,
      childEvent: [true, true],
      promise: true,
      timer: true,
      remote: [true, true, true],
      returned: [true, true, true],
      removed: true,
    });
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(remote.server)]);
  }
});

void test("an iframe publishes its document and runs earlier tasks while a parser script is pending", async () => {
  let notifyRequested!: () => void;
  let notifyTimer!: () => void;
  let releaseScript!: () => void;
  const requested = new Promise<void>((resolve) => { notifyRequested = resolve; });
  const timerRequest = new Promise<void>((resolve) => { notifyTimer = resolve; });
  const gate = new Promise<void>((resolve) => { releaseScript = resolve; });
  const parent = await serve((req, res) => {
    res.setHeader("cache-control", "no-store");
    if (req.url === "/slow.js") {
      notifyRequested();
      void gate.then(() => res.writeHead(200, { "content-type": "text/javascript" }).end(`window.order.push("external");`));
      return;
    }
    if (req.url === "/timer") {
      notifyTimer();
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(req.url === "/child" ? `<!doctype html><title>Loading child</title>
      <script>
        window.order = ["initial"];
        addEventListener("DOMContentLoaded", () => order.push("document"));
        setTimeout(() => {
          order.push("timer");
          document.title = "Waiting for script";
          fetch("/timer");
        }, 0);
      </script><script src="/slow.js" onload="order.push('script-load')"></script><script>order.push("following");</script>` :
      HTML(`<iframe src="/child"></iframe><script>
        const frame = document.querySelector("iframe");
        const child = frame.contentWindow;
        window.inspectChild = () => ({ url: frame.contentDocument?.URL, title: frame.contentDocument?.title,
          state: frame.contentDocument?.readyState, order: child.order, sameWindow: child === frame.contentWindow });
      </script>`));
  });
  const tab = new TabSession();
  const navigation = tab.navigate(parent.url);
  const inspect = (): unknown => {
    const callback = tab.context.globals?.["inspectChild"];
    assert.equal(typeof callback, "function");
    return JSON.parse(JSON.stringify((callback as () => unknown)()));
  };
  const receive = (event: Promise<void>): Promise<void> => Promise.race([
    event,
    sleep(4_000).then(() => { throw new Error("Expected request did not arrive while the script was pending"); }),
  ]);
  try {
    await receive(requested);
    assert.equal((inspect() as { url?: string }).url, `${parent.url}/child`);
    await receive(timerRequest);
    assert.deepEqual(inspect(), { url: `${parent.url}/child`, title: "Waiting for script", state: "loading",
      order: ["initial", "timer"], sameWindow: true });
    releaseScript();
    await navigation;
    assert.deepEqual(inspect(), { url: `${parent.url}/child`, title: "Waiting for script", state: "complete",
      order: ["initial", "timer", "external", "script-load", "following", "document"], sameWindow: true });
  } finally {
    releaseScript();
    await navigation.catch(() => undefined);
    tab.dispose();
    await close(parent.server);
  }
});

void test("same-origin iframe APIs use its own realm and transferred ports survive its removal", async () => {
  const parent = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    if (req.url === "/child") {
      res.end(HTML(`<script>window.childValue = 42;</script>`));
      return;
    }
    res.end(HTML(`
      <iframe id="child" src="/child"></iframe><script>
        const frame = document.getElementById("child");
        window.results = [];
        addEventListener("message", event => {
          if (event.data !== "transfer") return;
          const port = event.ports[0];
          results.push(["transferred", port instanceof MessagePort]);
          port.onmessage = message => results.push(message.data);
        });
        frame.addEventListener("load", () => {
          const child = frame.contentWindow;
          const ChildChannel = child.MessageChannel;
          const ChildPort = child.MessagePort;
          window.portRealm = [child.childValue, ChildChannel !== MessageChannel, ChildPort !== MessagePort];
          if (typeof ChildChannel !== "function") return;
          const channel = new ChildChannel();
          channel.port2.onmessage = event => {
            results.push(["received", channel.port1 instanceof ChildPort,
              channel.port1 instanceof MessagePort, Object.getPrototypeOf(event.data) === child.Array.prototype]);
            channel.port1.close();
            channel.port2.close();
          };
          channel.port1.postMessage([1]);
          window.detachChild = () => {
            const abandoned = new ChildChannel();
            abandoned.port2.onmessage = () => results.push("abandoned");
            abandoned.port1.postMessage("before");
            const transferred = new ChildChannel();
            const survivor = new MessageChannel();
            window.postMessage("transfer", "*", [transferred.port2]);
            transferred.port1.postMessage("queued before removal");
            ChildPort.prototype.close = () => results.push("guest close invoked");
            frame.remove();
            const detached = new ChildChannel();
            detached.port2.onmessage = () => results.push("detached");
            detached.port1.postMessage("after");
            survivor.port2.onmessage = () => {
              results.push("parent alive");
              survivor.port1.close();
              survivor.port2.close();
            };
            survivor.port1.postMessage("continue");
          };
        });
      </script>`));
  });
  const tab = new TabSession();
  const read = (name: string): unknown => JSON.parse(JSON.stringify(tab.context.globals?.[name] ?? null));
  try {
    await tab.navigate(parent.url);
    assert.deepEqual(read("portRealm"), [42, true, true]);
    await settleUntil(tab, () => (read("results") as unknown[]).length === 1);
    assert.deepEqual(read("results"), [["received", true, false, true]]);
    const detach = tab.context.globals?.["detachChild"];
    assert.equal(typeof detach, "function");
    (detach as () => void)();
    await settleUntil(tab, () => (read("results") as unknown[]).length >= 4);
    await tab.pump(3, { settleMs: 10 });
    const results = read("results") as unknown[];
    assert.equal(results.length, 4);
    assert.deepEqual(results.find((result) => Array.isArray(result) && result[0] === "transferred"), ["transferred", true]);
    assert.ok(results.includes("queued before removal"));
    assert.ok(results.includes("parent alive"));
  } finally {
    tab.dispose();
    await close(parent.server);
  }
});

// ---------- unit ----------

void test("siteIsolationKey: origin-keyed; non-http(s) never isolates", () => {
  assert.equal(siteIsolationKey("https://a.example/x"), "https://a.example");
  assert.equal(siteIsolationKey("https://a.example:8443/x"), "https://a.example:8443");
  assert.equal(siteIsolationKey("about:blank"), null);
  assert.equal(siteIsolationKey("data:text/html,x"), null);
  assert.equal(siteIsolationKey("file:///tmp/a"), null);
  assert.equal(
    shouldIsolateFrame("https://a.example/", "https://b.example/f"),
    true,
  );
  assert.equal(
    shouldIsolateFrame("https://a.example/", "https://a.example/sub"),
    false,
    "same-origin stays in-process",
  );
  assert.equal(
    shouldIsolateFrame("http://127.0.0.1:1/", "http://127.0.0.1:2/f"),
    true,
    "different ports = different origins = isolated",
  );
});

// ---------- integration: real OOPIF over real loopback http ----------

void test("cross-origin iframe runs in an isolated worker; no DOM reach; bitmap composites", async () => {
  const { server: childSrv, url: childUrl } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(HTML(`<p style="background:#f00;height:50px">REMOTE</p>`));
  });
  const { server: parentSrv, url: parentUrl } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(
        `<iframe id="f" src="${childUrl}/child" style="width:200px;height:100px"></iframe>` +
          `<script>` +
          `const f=document.getElementById('f');` +
          `f.addEventListener('load',()=>{` +
          `window.__win=typeof f.contentWindow.postMessage==='function';` +
          `try { void f.contentWindow.document; } catch (error) { window.__doc=error.name; }` +
          `window.__cd=f.contentDocument;` +
          `});` +
          `</script>`,
      ),
    );
  });
  const tab = new TabSession(1);
  try {
    await tab.navigate(parentUrl);
    await settleUntil(tab, () => tab.context.globals?.["__cd"] === null);
    const child = [...tab.context.frames.values()][0]!;
    assert.ok(child instanceof IsolatedFrame, "cross-origin child is an OOPIF");
    assert.equal(child.url, `${childUrl}/child`, "remote frame committed its URL");
    assert.equal(child.page, null, "no in-process page — the document lives in the worker");
    assert.equal(child.globals, null);
    assert.ok(
      (child.framePngBytes?.byteLength ?? 0) > 0,
      "the remote frame produced a composited bitmap",
    );
    assert.equal(tab.context.globals?.["__win"], true, "WindowProxy.postMessage exists");
    assert.equal(tab.context.globals?.["__doc"], "SecurityError");
    assert.equal(
      tab.context.globals?.["__cd"],
      null,
      "contentDocument is null across the boundary",
    );
  } finally {
    tab.dispose();
    await close(parentSrv);
    await close(childSrv);
  }
});

void test("same-origin iframe stays in-process (DOM reach intact)", async () => {
  const { server, url } = await serve((req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      req.url === "/kid"
        ? HTML(`<p>kid</p>`)
        : HTML(`<iframe id="f" src="/kid" style="width:200px;height:100px"></iframe>`),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(url);
    const child = [...tab.context.frames.values()][0]!;
    assert.ok(child instanceof BrowsingContext, "same-origin child is in-process");
    assert.notEqual(child.page, null);
  } finally {
    await close(server);
  }
});

void test("a blocked child without a document does not abort the parent render loop", async () => {
  const { server, url } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html", "content-security-policy": "frame-src 'none'" });
    res.end(HTML(`<iframe src="/kid"></iframe><p>parent stays live</p>`));
  });
  const tab = new TabSession(1);
  try {
    await tab.navigate(url, { keepAlive: true });
    const child = [...tab.context.frames.values()][0];
    assert.ok(child instanceof BrowsingContext);
    assert.equal(child.page, null);
    assert.ok((await tab.pump(2)).frames >= 1);
  } finally {
    tab.dispose();
    await close(server);
  }
});

void test("OOPIF postMessage: parent→child and child→parent route over the port", async () => {
  const { server: childSrv, url: childUrl } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(
        `<script>` +
          `window.addEventListener('message',(e)=>{` +
          `if(e.data&&e.data.ping===1){` +
          `e.source.postMessage({pong:1,origin:e.origin,parentOk:window.parent!==window},'*');` +
          `}` +
          `});` +
          `</script>`,
      ),
    );
  });
  const { server: parentSrv, url: parentUrl } = await serve((_req, res) => {
    res.writeHead(200, { "content-type": "text/html" });
    res.end(
      HTML(
        `<iframe id="f" src="${childUrl}/kid" style="width:200px;height:100px"></iframe>` +
          `<script>` +
          `const f=document.getElementById('f');` +
          `window.addEventListener('message',(e)=>{` +
          `if(e.data&&e.data.pong===1){window.__pong=e.data;}` +
          `});` +
          `f.addEventListener('load',()=>{` +
          `f.contentWindow.postMessage({ping:1},'*');` +
          `});` +
          `</script>`,
      ),
    );
  });
  try {
    const tab = new TabSession(1);
    await tab.navigate(parentUrl);
    await tab.pump(2);
    // Port round-trips are async — pump + wall-clock settle.
    for (let i = 0; i < 8; i += 1) {
      await sleep(100);
      await tab.pump(1);
      if (tab.context.globals?.["__pong"] !== undefined) break;
    }
    const pong = tab.context.globals?.["__pong"] as
      | { pong: number; origin: string; parentOk: boolean }
      | undefined;
    assert.equal(pong?.pong, 1, "parent→child deliver + child reply over the port");
    assert.equal(pong?.origin, parentUrl, "event.origin names the sender (the embedder)");
    assert.equal(
      pong?.parentOk,
      true,
      "the remote frame's window.parent is the remote embedder, not self",
    );
    tab.dispose(); // terminate OOPIF workers
  } finally {
    await close(parentSrv);
    await close(childSrv);
  }
});

void test("remote navigation moves between origin processes and preserves browser cookies and joint history", async () => {
  const received: string[] = [];
  const second = await serve((req, res) => {
    received.push(req.headers.cookie ?? "");
    res.setHeader("Content-Type", "text/html");
    res.end(HTML("<title>Second</title><script>document.cookie='second=2; Path=/'</script>"));
  });
  const redirect = await serve((_req, res) => {
    res.writeHead(302, { location: second.url + "/" }).end();
  });
  const first = await serve((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.setHeader("Set-Cookie", "first=1; Path=/; HttpOnly");
    res.end(HTML("<title>First</title>"));
  });
  const parent = await serve((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(HTML(`<iframe src="${first.url}/"></iframe><script>
      window.go = () => document.querySelector("iframe").src = "${redirect.url}/";
    </script>`));
  });
  const tab = new TabSession();
  const active = () => tab.context.frames.values().next().value;
  try {
    await tab.navigate(parent.url + "/");
    await settleUntil(tab, () => active()?.title === "First");
    const original = active();
    assert.ok(original instanceof IsolatedFrame && original.rendererPid);
    const go = tab.context.globals?.["go"];
    assert.ok(typeof go === "function");
    go();
    await settleUntil(tab, () => active()?.title === "Second");
    const current = active();
    assert.ok(current instanceof IsolatedFrame && current.rendererPid);
    assert.notEqual(current.rendererPid, original.rendererPid);
    assert.deepEqual(received, ["first=1"]);
    await settleUntil(tab, () => tab.network.jar.cookieHeader(parent.url + "/").includes("second=2"));
    await tab.back();
    assert.equal(active()?.title, "First");
    await tab.forward();
    assert.equal(active()?.title, "Second");
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(first.server), close(redirect.server), close(second.server)]);
  }
});
