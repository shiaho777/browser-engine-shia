import assert from "node:assert/strict";
import { createServer, type RequestListener } from "node:http";
import { test } from "node:test";
import { TabSession } from "./tab-session.js";

async function serve(handle: RequestListener) {
  const server = createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  return {
    url: `http://127.0.0.1:${address.port}`,
    close: () => new Promise<void>((resolve, reject) =>
      server.close((error) => error === undefined ? resolve() : reject(error))),
  };
}

for (const preferCurl of [false, true]) {
  void test(`resource timing and manual redirects through a real document (${preferCurl ? "curl" : "undici"})`, async (t) => {
    const previousTransport = process.env["BROWSER_ENGINE_USE_CURL"];
    process.env["BROWSER_ENGINE_USE_CURL"] = preferCurl ? "1" : "0";
    t.after(() => {
      if (previousTransport === undefined) delete process.env["BROWSER_ENGINE_USE_CURL"];
      else process.env["BROWSER_ENGINE_USE_CURL"] = previousTransport;
    });
    const requests: string[] = [];
    let origin = "";
    const cross = await serve((req, res) => {
      const path = req.url ?? "/";
      requests.push(`cross${path}`);
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Cache-Control", "no-store");
      if (["/granted", "/all-granted", "/manual"].includes(path)) {
        res.setHeader("Timing-Allow-Origin", ["https://elsewhere.example", origin]);
      } else if (path === "/wildcard") {
        res.setHeader("Timing-Allow-Origin", "*");
      } else if (path === "/no-grant") {
        res.setHeader("Timing-Allow-Origin", "https://wrong.example");
      }
      if (path === "/manual") {
        res.writeHead(302, { Location: "/unexpected", "X-Secret": "hidden" }).end("secret");
      } else if (path === "/all-granted" || path === "/one-missing") {
        res.writeHead(302, { Location: "/granted" }).end();
      } else {
        res.setHeader("Content-Type", "text/plain");
        setTimeout(() => res.end("resource-bytes"), 10);
      }
    });
    const same = await serve((req, res) => {
      const path = req.url ?? "/";
      requests.push(path);
      if (path === "/") {
        res.setHeader("Content-Type", "text/html");
        res.end(`<!doctype html><title>waiting</title><link rel="stylesheet" href="/style.css">
          <script type="module">
            const api = ${JSON.stringify(cross.url)};
            const samples = [];
            for (const path of ["/no-grant", "/granted", "/wildcard", "/one-missing", "/all-granted"]) {
              const name = api + path;
              const response = await fetch(name);
              const body = await response.text();
              const entry = performance.getEntriesByName(name, "resource").at(-1);
              samples.push([body, entry.startTime >= 0, entry.responseStart > 0, entry.redirectStart > 0,
                entry.transferSize, entry.decodedBodySize, entry.responseEnd >= entry.fetchStart]);
            }
            const inspect = async (r) => {
              const c = r.clone();
              let locked = false;
              try { c.headers.set("x", "value"); } catch (e) { locked = e instanceof TypeError; }
              return [r.type, r.status, r.url, r.redirected, r.body === null, r.headers.get("location"), await c.text(), locked];
            };
            const followed = await fetch("/permanent");
            const landing = [followed.redirected, followed.url, await followed.text()];
            const manual = await inspect(await fetch("/permanent#fragment", {mode:"no-cors", redirect:"manual"}));
            const crossManual = await inspect(await fetch(api+"/manual", {redirect:"manual"}));
            const errorMode = await fetch("/permanent", {redirect:"error"}).then(() => "resolved", e => e.name);
            const xhr = await new Promise((resolve) => {
              const request = new XMLHttpRequest();
              request.open("GET", "/xhr");
              request.onload = () => resolve(request.responseText);
              request.send();
            });
            const entry = performance.getEntriesByName("/xhr", "resource");
            const all = performance.getEntriesByType("resource");
            const xhrEntry = all.find(e => e.name.endsWith("/xhr"));
            const style = all.some(e => e.name.endsWith("/style.css") && e.initiatorType === "link");
            const observed = await new Promise((resolve) => {
              const observer = new PerformanceObserver((list, self) => {
                self.disconnect();
                resolve(list.getEntriesByType("resource").some(e => e.name === xhrEntry.name));
              });
              observer.observe({type:"resource", buffered:true});
            });
            const times = xhrEntry.toJSON();
            performance.clearResourceTimings();
            performance.setResourceTimingBufferSize(1);
            await (await fetch("/first-buffered")).text();
            const overflow = new Promise(resolve => {
              performance.onresourcetimingbufferfull = () => {
                performance.setResourceTimingBufferSize(2);
                resolve(true);
              };
            });
            await (await fetch("/overflow")).text();
            const full = await overflow;
            const retained = performance.getEntriesByType("resource").length;
            performance.clearResourceTimings();
            document.title = JSON.stringify({samples, manual, crossManual, landing, errorMode, xhr, style, observed,
              xhrType: times.initiatorType, relative: times.responseEnd <= performance.now(), full, retained,
              exactName: entry.length, cleared: performance.getEntriesByType("resource").length});
          </script>`);
      } else if (path === "/permanent") {
        res.writeHead(301, { Location: "/landed", "Cache-Control": "max-age=120", "Content-Length": "0" }).end();
      } else if (path === "/style.css") {
        res.setHeader("Content-Type", "text/css");
        res.end("body { color: navy }");
      } else if (path === "/fresh") {
        res.setHeader("Content-Type", "text/html");
        res.end(`<!doctype html><title>fresh</title><script>document.title = String(performance.getEntriesByType("resource").length)</script>`);
      } else {
        res.end(path.slice(1));
      }
    });
    origin = same.url;
    const tab = new TabSession();
    try {
      await tab.navigate(`${origin}/`);
      for (let attempt = 0; tab.title === "waiting" && attempt < 20; attempt++) {
        await tab.pump(1, { settleMs: 25 });
      }
      assert.notEqual(tab.title, "waiting");
      const result: unknown = JSON.parse(tab.title);
      const timing = (headers: boolean, redirects: boolean, size: number) =>
        ["resource-bytes", true, headers, redirects, size, size === 0 ? 0 : 14, true];
      const filtered = (url: string) => ["opaqueredirect", 0, url, false, true, null, "", true];
      assert.deepEqual(result, {
        samples: [timing(false, false, 0), timing(true, false, 314), timing(true, false, 314),
          timing(false, false, 0), timing(true, true, 314)],
        manual: filtered(`${origin}/permanent`),
        crossManual: filtered(`${cross.url}/manual`),
        landing: [true, `${origin}/landed`, "landed"],
        errorMode: "TypeError",
        xhr: "xhr",
        xhrType: "xmlhttprequest",
        style: true,
        observed: true,
        relative: true,
        full: true,
        retained: 2,
        exactName: 0,
        cleared: 0,
      });
      assert.equal(requests.filter((path) => path === "/permanent").length, 1);
      assert.equal(requests.filter((path) => path === "/landed").length, 1);
      assert.ok(!requests.includes("cross/unexpected"));
      await tab.navigate(`${origin}/fresh`);
      assert.equal(tab.title, "0");
    } finally {
      tab.dispose();
      await Promise.all([same.close(), cross.close()]);
    }
  });
}

void test("live documents expose navigation milestones and rasterized content on a shared clock", async t => {
  const tab = new TabSession();
  t.after(() => tab.dispose());
  await tab.loadHtml(`<!doctype html><body>timing<script>
    window.timings = () => {
      const nav = performance.getEntriesByType("navigation")[0];
      return JSON.stringify({
        names: performance.getEntriesByType("paint").map(e => e.name),
        stamps: [nav.domInteractive, nav.domContentLoadedEventStart, nav.domContentLoadedEventEnd,
          nav.domComplete, nav.loadEventStart, nav.loadEventEnd, performance.now()],
        origin: Math.floor(performance.timeOrigin) === performance.timing.navigationStart,
        end: nav.duration === nav.loadEventEnd,
        lcp: performance.getEntriesByType("largest-contentful-paint").length
      });
    };
  </script>`);
  await tab.pump(1);
  const read = tab.context.globals?.["timings"] as () => string;
  const data = JSON.parse(read()) as { names: string[]; stamps: number[]; origin: boolean; end: boolean; lcp: number };
  assert.deepEqual(data.names, ["first-paint", "first-contentful-paint"]);
  assert.ok(data.stamps[5]! > 0);
  assert.deepEqual(data.stamps, [...data.stamps].sort((a,b) => a-b));
  assert.ok(data.origin && data.end);
  assert.equal(data.lcp, 0);
});
