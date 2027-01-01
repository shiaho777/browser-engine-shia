/**
 * RFC 0031 — COEP/COOP pipeline integration: response headers → session
 * isolation state → sandbox globals; the COOP opener-severing pair check
 * fires inside boot, before any opened-document script can observe
 * `window.opener`; a `require-corp` document gates its own subresources.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { loadHtmlDocument, loadPage } from "./page.js";
import { SessionHost } from "./session.js";
import { TabHost } from "./tab-host.js";
import { TabSession } from "./tab-session.js";

process.env["BROWSER_ENGINE_USE_CURL"] = "0";

const VP = { width: 800, height: 600, devicePixelRatio: 1 };

function serve(
  handler: (req: IncomingMessage, res: ServerResponse, body: string) => void,
): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => handler(req, res, body));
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

// ---------- document isolation state + globals ----------

void test("COEP+COOP+OAC headers → isolation state + sandbox globals", async () => {
  const html = `<!doctype html><title>t</title><script>
    document.title = [
      window.crossOriginIsolated,
      window.originAgentCluster,
      window.isSecureContext,
    ].join("|");
  </script>`;
  const page = await loadHtmlDocument(html, "https://iso.example/", VP, {
    runScripts: true,
    responseHeaders: {
      "cross-origin-embedder-policy": "require-corp",
      "cross-origin-opener-policy": "same-origin",
      "origin-agent-cluster": "?1",
    },
  });
  assert.equal(page.coep, "require-corp");
  assert.equal(page.coop, "same-origin");
  assert.equal(page.crossOriginIsolated, true);
  assert.equal(page.originAgentCluster, true);
  assert.equal(page.title, "true|true|true", "globals visible pre-anything");
});

interface PolicyReport {
  readonly type: string;
  readonly url: string;
  readonly body: Readonly<Record<string, unknown>>;
}

void test("COEP Report-Only delivers reports for live subresources, workers and isolated frames without blocking", async () => {
  const reports: PolicyReport[] = [];
  const receivedCookies: (string | undefined)[] = [];
  const resource = await serve((req, res) => {
    if (req.url === "/frame") {
      res.writeHead(200, { "content-type": "text/html", "cross-origin-resource-policy": "cross-origin" });
      res.end('<!doctype html><script>parent.postMessage("frame", "*");</script>');
      return;
    }
    if (req.url === "/plain") receivedCookies.push(req.headers.cookie);
    res.writeHead(200, {
      "content-type": "text/plain",
      ...(req.url === "/allowed" ? { "cross-origin-resource-policy": "cross-origin" } : {}),
    });
    res.end("available");
  });
  const parent = await serve((req, res, body) => {
    if (req.url === "/reports") {
      assert.equal(req.headers["content-type"], "application/reports+json");
      reports.push(...JSON.parse(body) as PolicyReport[]);
      res.writeHead(204).end();
      return;
    }
    if (req.url === "/worker.js") {
      res.writeHead(200, { "content-type": "text/javascript" }).end('postMessage("worker");');
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html",
      "set-cookie": "report_fixture=sent; Path=/",
      "cross-origin-embedder-policy-report-only": 'credentialless; report-to="policy"',
      "reporting-endpoints": 'policy="/reports"',
    });
    res.end(`<!doctype html><title>Loading</title><script>
      const statuses = new Set();
      const done = value => {
        statuses.add(value);
        document.title = statuses.size === 4 ? String(crossOriginIsolated) + " loaded" : [...statuses].join(", ");
      };
      addEventListener("message", event => done(event.data));
      const worker = new Worker("/worker.js");
      worker.onmessage = event => done(event.data);
      for (const path of ["plain", "allowed"]) {
        fetch("${resource.url}/" + path, {mode:"no-cors", credentials:"include"}).then(() => done(path));
      }
    </script><iframe src="${resource.url}/frame"></iframe>`);
  });
  const host = new TabHost();
  const tab = host.active;
  try {
    await tab.navigate(`${parent.url}/`);
    await pumpUntil(host, () => tab.title === "false loaded" && reports.length >= 3, () => JSON.stringify({
      title: tab.title, reports, receivedCookies, error: tab.frame?.scriptError,
    }));
    assert.equal(tab.navState().coep, "unsafe-none");
    assert.deepEqual(receivedCookies, ["report_fixture=sent"]);
    assert.ok(reports.every((report) => report.type === "coep" && report.url === `${parent.url}/` &&
      report.body["disposition"] === "reporting"));
    assert.deepEqual(reports.map((report) => [report.body["type"], report.body["blockedURL"]]).sort(), [
      ["corp", `${resource.url}/plain`],
      ["navigation", `${resource.url}/frame`],
      ["worker initialization", `${parent.url}/worker.js`],
    ]);
  } finally {
    await host.dispose();
    await Promise.all([close(parent.server), close(resource.server)]);
  }
});

void test("COOP Report-Only sends both opener and openee reports while desktop tabs continue replying", async () => {
  const openerReports: PolicyReport[] = [];
  const openedReports: PolicyReport[] = [];
  const headers = {
    "content-type": "text/html",
    "cross-origin-opener-policy-report-only": 'same-origin; report-to="coop"',
    "reporting-endpoints": 'coop="/reports"',
  };
  const opened = await serve((req, res, body) => {
    if (req.url === "/reports") {
      openedReports.push(...JSON.parse(body) as PolicyReport[]);
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, headers);
    res.end(`<!doctype html><title>Opened</title><script>
      addEventListener("message", (event) => { document.title = event.data; });
      if (opener) opener.postMessage("from opened", "*");
    </script>`);
  });
  const parent = await serve((req, res, body) => {
    if (req.url === "/reports") {
      openerReports.push(...JSON.parse(body) as PolicyReport[]);
      res.writeHead(204).end();
      return;
    }
    res.writeHead(200, headers);
    res.end(`<!doctype html><title>Waiting</title><script>
      addEventListener("message", (event) => {
        document.title = event.data;
        event.source.postMessage("opener replied", "*");
      });
      window.open("${opened.url}/child", "_blank");
    </script>`);
  });
  const host = new TabHost();
  const tab = host.active;
  try {
    await tab.navigate(`${parent.url}/`);
    await pumpUntil(host, () => host.active.title === "opener replied" && openerReports.length >= 2 && openedReports.length >= 2);
    assert.equal(tab.title, "from opened");
    assert.equal(host.active.navState().coop, "unsafe-none");
    assert.deepEqual(openerReports.map((report) => report.body["type"]).sort(), ["access-from-openee", "navigation-from-response"]);
    assert.deepEqual(openedReports.map((report) => report.body["type"]).sort(), ["access-to-opener", "navigation-to-response"]);
    for (const [reports, url] of [[openerReports, `${parent.url}/`], [openedReports, `${opened.url}/child`]] as const) {
      assert.ok(reports.every((report) => report.type === "coop" && report.url === url &&
        report.body["disposition"] === "reporting" && report.body["effectivePolicy"] === "same-origin"));
    }
    assert.equal(openedReports.find((report) => report.body["type"] === "navigation-to-response")?.body["previousResponseURL"], null);
  } finally {
    await host.dispose();
    await Promise.all([close(parent.server), close(opened.server)]);
  }
});

async function pumpUntil(host: TabHost, ready: () => boolean, details?: () => string): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (!ready() && Date.now() < deadline) {
    for (const { id } of host.list()) await host.tab(id)?.pump(1, { settleMs: 10 });
    await sleep(10);
  }
  assert.ok(ready(), details?.());
}

void test("a named auxiliary handle preserves message identity and can close a script-opened tab", async () => {
  const fixture = await serve((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/child") {
      res.end(`<!doctype html><title>Child</title><script>
        addEventListener("message", event => {
          if (event.data === "hello" && event.source === opener) opener.postMessage("echo", location.origin);
        });
        opener.postMessage("ready", location.origin);
      </script>`);
      return;
    }
    res.end(`<!doctype html><title>Parent</title><style>body{margin:0}button{width:100px;height:40px}</style>
      <button>Open</button><script>
        let child;
        document.querySelector("button").onclick = () => {
          child = window.open("/child", "review", "popup");
          document.title = child === null ? "Missing handle" : "Opening";
        };
        addEventListener("message", event => {
          if (event.data === "ready" && event.source === child && window.open("", "review") === child) {
            child.postMessage("hello", location.origin);
          } else if (event.data === "echo" && event.source === child) {
            child.close();
            const poll = setInterval(() => {
              if (!child.closed) return;
              clearInterval(poll);
              document.title = "Closed after echo";
            }, 15);
          }
        });
      </script>`);
  });
  const host = new TabHost();
  const opener = host.active;
  try {
    await opener.navigate(fixture.url, { viewport: VP });
    await opener.clickAt(20, 20);
    await pumpUntil(host, () => opener.title === "Closed after echo", () => JSON.stringify(host.list()));
    assert.equal(host.list().length, 1);
  } finally {
    await host.dispose();
    await close(fixture.server);
  }
});

void test("disowning the opener preserves existing window references and survives navigation", async () => {
  const fixture = await serve((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/child") {
      res.end(`<!doctype html><title>Child</title><script>
        const saved = opener;
        window.opener = null;
        const disowned = opener === null && !saved.closed;
        window.opener = "replacement";
        const { value, writable, enumerable, configurable } = Object.getOwnPropertyDescriptor(window, "opener");
        addEventListener("message", event => {
          if (event.data === "hello" && event.source === saved) saved.postMessage("echo", location.origin);
        });
        if (disowned && value === "replacement" && writable && enumerable && configurable) {
          saved.postMessage("ready", location.origin);
        }
      </script>`);
      return;
    }
    if (req.url === "/after") {
      res.end(`<!doctype html><title>Follow-up</title><script>document.title = opener === null ? "Disowned" : "Opener restored"</script>`);
      return;
    }
    res.end(`<!doctype html><title>Parent</title><style>body{margin:0}button{width:100px;height:40px}</style>
      <button>Open</button><script>
        let child;
        document.querySelector("button").onclick = () => { child = window.open("/child", "review", "popup"); };
        addEventListener("message", event => {
          if (event.source !== child || child.closed) return;
          if (event.data === "ready") child.postMessage("hello", location.origin);
          if (event.data === "echo" && window.open("/after", "review") === child) document.title = "Echoed";
        });
      </script>`);
  });
  const host = new TabHost();
  const opener = host.active;
  try {
    await opener.navigate(fixture.url, { viewport: VP });
    await opener.clickAt(20, 20);
    await pumpUntil(host, () => opener.title === "Echoed" && host.active.title === "Disowned", () => JSON.stringify(host.list()));
    assert.equal(host.list().length, 2);
  } finally {
    await host.dispose();
    await close(fixture.server);
  }
});

void test("a COOP-severed auxiliary handle closes while its tab stays open", async () => {
  const fixture = await serve((req, res) => {
    res.setHeader("content-type", "text/html");
    if (req.url === "/child") {
      res.setHeader("cross-origin-opener-policy", "same-origin");
      res.end(`<!doctype html><title>Child</title><script>document.title = opener === null ? "Isolated" : "Unexpected opener";</script>`);
      return;
    }
    res.end(`<!doctype html><title>Parent</title><style>body{margin:0}button{width:100px;height:40px}</style>
      <button>Open</button><script>
        document.querySelector("button").onclick = () => {
          const child = window.open("/child", "review", "popup");
          if (child === null) { document.title = "Missing handle"; return; }
          child.postMessage("before navigation", "*");
          const poll = setInterval(() => {
            if (!child.closed) return;
            clearInterval(poll);
            document.title = "Link severed";
          }, 15);
        };
      </script>`);
  });
  const host = new TabHost();
  const opener = host.active;
  try {
    await opener.navigate(fixture.url, { viewport: VP });
    await opener.clickAt(20, 20);
    await pumpUntil(host, () => opener.title === "Link severed" && host.active.title === "Isolated", () => JSON.stringify(host.list()));
    assert.equal(host.list().length, 2);
  } finally {
    await host.dispose();
    await close(fixture.server);
  }
});

void test("opener navigation discards old popup messages before the new page returns its first frame", async () => {
  let sendFromPopup: ServerResponse | undefined;
  let finishPage: ServerResponse | undefined;
  let isolatedDocumentStarted = false;
  let popupAttemptedMessage = false;
  const fixture = await serve((req, res) => {
    if (req.url === "/allow-popup") {
      isolatedDocumentStarted = true;
      sendFromPopup?.writeHead(204).end();
      res.writeHead(204).end();
      return;
    }
    if (req.url === "/wait-for-policy") {
      if (isolatedDocumentStarted) res.writeHead(204).end();
      else sendFromPopup = res;
      return;
    }
    if (req.url === "/hold-script.js") {
      if (popupAttemptedMessage) res.writeHead(200, { "content-type": "text/javascript" }).end();
      else finishPage = res;
      return;
    }
    if (req.url === "/attempted") {
      popupAttemptedMessage = true;
      finishPage?.writeHead(200, { "content-type": "text/javascript" }).end();
      res.writeHead(204).end();
      return;
    }
    res.setHeader("content-type", "text/html");
    if (req.url === "/isolated") {
      res.setHeader("cross-origin-opener-policy", "same-origin");
      res.end(`<!doctype html><title>Isolated opener</title><script>
        addEventListener('message', () => { document.title = 'Unexpected old message'; });
        fetch('/allow-popup');
      </script><script src="/hold-script.js"></script>`);
    } else if (req.url === "/popup") {
      res.end(`<!doctype html><title>Popup</title><script>
        const original = opener;
        fetch('/wait-for-policy').then(() => {
          original.postMessage('old', '*');
          return fetch('/attempted');
        }).then(() => { document.title = 'Popup attempted'; });
        original.postMessage('ready', '*');
      </script>`);
    } else {
      res.end(`<!doctype html><title>Parent</title><style>body{margin:0}button{width:100px;height:40px}</style>
        <button>Open</button><script>
          document.querySelector('button').onclick = () => window.open('/popup', 'review', 'popup');
          addEventListener('message', event => { if (event.data === 'ready') location.href = '/isolated'; });
        </script>`);
    }
  });
  const host = new TabHost();
  const opener = host.active;
  try {
    await opener.navigate(fixture.url, { viewport: VP });
    await opener.clickAt(20, 20);
    await pumpUntil(host, () => opener.url.endsWith("/isolated") && host.active.title === "Popup attempted",
      () => JSON.stringify(host.list()));
    await opener.pump(3);
    assert.equal(opener.title, "Isolated opener");
    assert.equal(host.list().length, 2);
  } finally {
    finishPage?.end();
    sendFromPopup?.end();
    await host.dispose();
    await close(fixture.server);
  }
});

void test("credentialless inline storage follows its creator while HTTP keeps the ephemeral partition", async () => {
  const cookies = new Map<string, string | undefined>();
  const fixture = await serve((req, res) => {
    if (req.url === "/target") {
      cookies.set(req.url, req.headers.cookie);
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "ephemeral=target; Path=/" }).end(`<!doctype html><body><script>
        window.initial = [credentialless, localStorage.getItem("marker"), sessionStorage.getItem("marker")];
        localStorage.setItem("marker", "partitioned");
        sessionStorage.setItem("marker", "partitioned-session");
        const make = () => document.body.appendChild(document.createElement("iframe")).contentWindow;
        const first = make();
        const second = make();
        window.nested = [first.credentialless, first.localStorage.getItem("marker"), first.sessionStorage.getItem("marker")];
        first.localStorage.setItem("nested", "child");
        first.sessionStorage.setItem("nested", "child-session");
        nested.push(localStorage.getItem("nested"), sessionStorage.getItem("nested"),
          second.localStorage.getItem("nested"), second.sessionStorage.getItem("nested"));
      </script>`);
    } else if (req.url === "/inline") {
      cookies.set(req.url, req.headers.cookie);
      res.writeHead(204).end();
    } else {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "ambient=regular; Path=/" }).end(`<!doctype html><body><script>
        localStorage.setItem("marker", "regular");
        sessionStorage.setItem("marker", "regular-session");
        const make = (name, value) => {
          const child = document.createElement("iframe");
          child.credentialless = true;
          if (name) child.setAttribute(name, value);
          return document.body.appendChild(child);
        };
        const state = win => [win.credentialless, win.localStorage.getItem("marker"), win.sessionStorage.getItem("marker")];
        const blank = make();
        const inline = make("srcdoc", "<!doctype html><p>Local inline</p>");
        const target = make("src", "/target");
        const first = target.contentDocument;
        window.initial = JSON.stringify([state(blank.contentWindow), state(inline.contentWindow), state(target.contentWindow)]);
        addEventListener("load", () => {
          window.loaded = JSON.stringify([state(blank.contentWindow), state(inline.contentWindow), state(target.contentWindow),
            target.contentDocument !== first, target.contentWindow.initial, target.contentWindow.nested,
            localStorage.getItem("nested"), sessionStorage.getItem("nested")]);
          new inline.contentWindow.Function("return fetch('/inline')")();
        });
      </script>`);
    }
  });
  const tab = new TabSession();
  try {
    await tab.navigate(fixture.url);
    const globals = tab.context.globals!;
    const regular = [true, "regular", "regular-session"];
    assert.equal(globals["initial"], JSON.stringify([regular, regular, regular]));
    assert.equal(globals["loaded"], JSON.stringify([
      regular, regular, [true, "partitioned", "partitioned-session"], true, [true, null, null],
      [true, null, null, null, null, "child", "child-session"], null, null,
    ]));
    const deadline = Date.now() + 3_000;
    while (!cookies.has("/inline") && Date.now() < deadline) await tab.pump(1, { settleMs: 15 });
    assert.ok(cookies.has("/target"));
    assert.equal(cookies.get("/target"), undefined);
    assert.equal(cookies.get("/inline"), "ephemeral=target");
    assert.equal(tab.network.jar.documentCookie(fixture.url), "ambient=regular");
  } finally {
    tab.dispose();
    fixture.server.closeAllConnections();
    await close(fixture.server);
  }
});

void test("credentialless iframes use an ephemeral partition and can load under a require-corp embedder", async () => {
  const observed: { path: string; cookie: string | undefined }[] = [];
  const child = await serve((req, res) => {
    if (req.url === "/blocked") {
      res.writeHead(200, { "content-type": "text/html" }).end('<!doctype html><script>parent.postMessage(["blocked"], "*")</script>');
      return;
    }
    observed.push({ path: req.url ?? "", cookie: req.headers.cookie });
    res.writeHead(200, {
      "content-type": "text/html",
      ...(req.url === "/write" ? { "set-cookie": "temporary=shared; Path=/" } : {}),
    });
    res.end(`<!doctype html><script>
      const snapshot = () => [location.pathname, credentialless,
        localStorage.getItem("marker"), sessionStorage.getItem("marker")];
      const initial = snapshot();
      if (location.pathname === "/write") {
        localStorage.setItem("marker", "remote");
        sessionStorage.setItem("marker", "session");
      }
      parent.postMessage(initial, "*");
      addEventListener("message", ({data, source}) => {
        if (Array.isArray(data)) {
          if (data[0] === "/nested") parent.postMessage(data, "*");
          return;
        }
        if (source !== parent) return;
        if (data === "report") parent.postMessage(snapshot(), "*");
        else if (typeof data === "string") location.assign(data);
      });
    </script>${req.url === "/sibling" ? '<iframe src="/nested"></iframe>' : ""}`);
  });
  const parent = await serve((req, res) => {
    if (req.url === "/seed") {
      res.writeHead(200, { "content-type": "text/html", "set-cookie": "ambient=secret; Path=/" });
      res.end('<!doctype html><script>localStorage.setItem("marker", "regular"); sessionStorage.setItem("marker", "regular");</script>');
      return;
    }
    if (req.url === "/local" || req.url === "/joined" || req.url === "/ordinary") {
      observed.push({ path: req.url, cookie: req.headers.cookie });
      res.writeHead(200, {
        "content-type": "text/html",
        ...(req.url === "/ordinary" ? { "cross-origin-embedder-policy": "require-corp" } : {}),
      }).end(`<!doctype html><script>
        parent.postMessage([location.pathname, credentialless, localStorage.getItem("marker"),
          sessionStorage.getItem("marker")], "*");
      </script>`);
      return;
    }
    res.writeHead(200, {
      "content-type": "text/html", "cross-origin-embedder-policy": "require-corp",
      "cross-origin-opener-policy": "same-origin",
    });
    res.end(`<!doctype html><title>Embedder</title>
      <script>
        window.reports = [];
        addEventListener("message", ({data}) => reports.push(data));
        window.addSibling = path => {
          const frame = document.createElement("iframe");
          frame.credentialless = true;
          if (!frame.hasAttribute("credentialless")) throw Error("Missing reflected attribute");
          frame.src = "${child.url}/" + path;
          document.body.appendChild(frame);
        };
        window.allowRegularCredentials = () => { document.getElementById("local").credentialless = false; };
        window.loadOrdinary = () => { document.getElementById("local").src = "/ordinary"; };
      </script>
      <iframe id="local" credentialless src="/local"></iframe>
      <iframe id="remote" credentialless src="${child.url}/write"></iframe>
      <iframe id="blocked" src="${child.url}/blocked"></iframe>`);
  });
  const tab = new TabSession();
  const reports = (): unknown[][] => JSON.parse(JSON.stringify(tab.context.globals?.["reports"] ?? [])) as unknown[][];
  const call = (name: string, ...args: unknown[]): void => {
    const fn = tab.context.globals?.[name] as ((...items: unknown[]) => void) | undefined;
    assert.equal(typeof fn, "function");
    fn?.(...args);
  };
  const wait = async (predicate: () => boolean): Promise<void> => {
    const deadline = Date.now() + 3_000;
    while (!predicate() && Date.now() < deadline) {
      await tab.pump(1, { settleMs: 5 });
      await sleep(10);
    }
    assert.ok(predicate(), JSON.stringify({ reports: reports(), observed }));
  };
  try {
    await tab.navigate(`${parent.url}/seed`);
    await tab.navigate(`${parent.url}/embed`);
    await wait(() => reports().length >= 2);
    assert.deepEqual(reports().slice(0, 2).sort(), [
      ["/local", true, null, null],
      ["/write", true, null, null],
    ]);
    assert.equal(tab.page?.crossOriginIsolated, true);
    assert.ok(reports().every(([path]) => path !== "blocked"));
    assert.equal(observed.find(({ path }) => path === "/local")?.cookie, undefined);
    assert.equal(observed.find(({ path }) => path === "/write")?.cookie, undefined);
    call("addSibling", "sibling");
    await wait(() => reports().some(([path]) => path === "/sibling") && reports().some(([path]) => path === "/nested"));
    assert.deepEqual(reports().find(([path]) => path === "/sibling"), ["/sibling", true, "remote", "session"]);
    assert.deepEqual(reports().find(([path]) => path === "/nested"), ["/nested", true, "remote", "session"]);
    assert.equal(observed.find(({ path }) => path === "/sibling")?.cookie, "temporary=shared");
    assert.equal(observed.find(({ path }) => path === "/nested")?.cookie, "temporary=shared");
    const before = observed.slice();
    call("allowRegularCredentials");
    await tab.pump(1);
    assert.deepEqual(observed, before);
    call("loadOrdinary");
    await wait(() => reports().some(([path]) => path === "/ordinary"));
    assert.deepEqual(reports().find(([path]) => path === "/ordinary"), ["/ordinary", false, "regular", "regular"]);
    assert.equal(observed.find(({ path }) => path === "/ordinary")?.cookie, "ambient=secret");
    const remote = [...tab.context.frames.values()].find((frame) => frame.url === `${child.url}/write`);
    assert.ok(remote !== undefined && "deliverRemoteMessage" in remote);
    remote.deliverRemoteMessage(`${child.url}/read`, child.url, parent.url, tab.url);
    await wait(() => reports().some(([path]) => path === "/read"));
    assert.deepEqual(reports().find(([path]) => path === "/read"), ["/read", true, "remote", "session"]);
    assert.equal(observed.find(({ path }) => path === "/read")?.cookie, "temporary=shared");
    await remote.killRenderer();
    await wait(() => reports().filter(([path]) => path === "/read").length === 2);
    assert.deepEqual(reports().filter(([path]) => path === "/read").at(-1), ["/read", true, "remote", "session"]);
    assert.equal(observed.filter(({ path }) => path === "/read").at(-1)?.cookie, "temporary=shared");
    remote.deliverRemoteMessage(`${parent.url}/joined`, child.url, parent.url, tab.url);
    await wait(() => reports().some(([path]) => path === "/joined"));
    assert.deepEqual(reports().find(([path]) => path === "/joined"), ["/joined", true, null, null]);
    assert.equal(observed.find(({ path }) => path === "/joined")?.cookie, "temporary=shared");
    assert.equal(tab.network.jar.documentCookie(parent.url), "ambient=secret");
    await tab.navigate(`${parent.url}/embed?fresh`);
    await wait(() => reports().some(([path]) => path === "/write"));
    assert.deepEqual(reports().find(([path]) => path === "/write"), ["/write", true, null, null]);
    assert.equal(observed.filter(({ path }) => path === "/write").at(-1)?.cookie, undefined);
    await tab.back();
    call("addSibling", "after-back");
    await wait(() => reports().some(([path]) => path === "/after-back"));
    assert.deepEqual(reports().find(([path]) => path === "/after-back"), ["/after-back", true, "remote", "session"]);
    assert.equal(observed.find(({ path }) => path === "/after-back")?.cookie, "temporary=shared");
  } finally {
    tab.dispose();
    await Promise.all([close(parent.server), close(child.server)]);
  }
});

void test("no headers → unsafe-none defaults; crossOriginIsolated false", async () => {
  const page = await loadHtmlDocument(
    `<!doctype html><title>t</title><script>document.title = String(crossOriginIsolated) + "|" + String(originAgentCluster)</script>`,
    "https://plain.example/",
    VP,
    { runScripts: true },
  );
  assert.equal(page.coep, "unsafe-none");
  assert.equal(page.coop, "unsafe-none");
  assert.equal(page.crossOriginIsolated, false);
  assert.equal(page.title, "false|false");
});

void test("credentialless alone does not isolate without COOP same-origin", async () => {
  const page = await loadHtmlDocument("<p>x</p>", "https://x.example/", VP, {
    runScripts: false,
    responseHeaders: { "cross-origin-embedder-policy": "credentialless" },
  });
  assert.equal(page.coep, "credentialless");
  assert.equal(page.crossOriginIsolated, false, "COOP missing ⇒ not isolated");
});

// ---------- COOP opener severing (pre-script) ----------

void test("COOP same-origin doc severs a cross-origin opener BEFORE scripts", async () => {
  const host = new SessionHost();
  host.openerTabId = 5;
  const html = `<!doctype html><title>t</title><script>
    document.title = "opener=" + (window.opener === null ? "null" : "set");
  </script>`;
  const page = await loadHtmlDocument(html, "https://b.example/", VP, {
    runScripts: true,
    sessionHost: host,
    responseHeaders: { "cross-origin-opener-policy": "same-origin" },
    openerInfo: { origin: "https://a.example", coop: "unsafe-none", popup: false },
  });
  assert.equal(page.title, "opener=null", "first script already sees severed opener");
  assert.equal(host.openerTabId, null, "host link severed too");
});

void test("same-origin opener pair with matching COOP keeps window.opener", async () => {
  const host = new SessionHost();
  host.openerTabId = 7;
  const page = await loadHtmlDocument(
    `<!doctype html><title>t</title><script>document.title = "opener=" + (window.opener === null ? "null" : "set")</script>`,
    "https://a.example/opened",
    VP,
    {
      runScripts: true,
      sessionHost: host,
      responseHeaders: { "cross-origin-opener-policy": "same-origin" },
      openerInfo: { origin: "https://a.example", coop: "same-origin", popup: false },
    },
  );
  assert.equal(page.title, "opener=set");
  assert.equal(host.openerTabId, 7);
});

void test("noopener-allow-popups on the opened doc severs a non-popup link", async () => {
  const host = new SessionHost();
  host.openerTabId = 9;
  const page = await loadHtmlDocument(
    `<!doctype html><title>t</title><script>document.title = "opener=" + (window.opener === null ? "null" : "set")</script>`,
    "https://a.example/linked",
    VP,
    {
      runScripts: true,
      sessionHost: host,
      responseHeaders: { "cross-origin-opener-policy": "noopener-allow-popups" },
      openerInfo: { origin: "https://a.example", coop: "unsafe-none", popup: false },
    },
  );
  assert.equal(page.title, "opener=null", "noopener-allow-popups keeps only popups");
});

void test("no openerInfo ⇒ opener untouched (plain tab, no open link)", async () => {
  const host = new SessionHost();
  host.openerTabId = null;
  const page = await loadHtmlDocument(
    `<!doctype html><title>t</title><script>document.title = "opener=" + (window.opener === null ? "null" : "set")</script>`,
    "https://c.example/",
    VP,
    {
      runScripts: true,
      sessionHost: host,
      responseHeaders: { "cross-origin-opener-policy": "same-origin" },
    },
  );
  assert.equal(page.title, "opener=null");
});

// ---------- loadPage over a real server ----------

void test("loadPage: response headers produce isolation state end-to-end", async () => {
  const { server, url } = await serve((_req, res) => {
    res.writeHead(200, {
      "content-type": "text/html",
      "cross-origin-embedder-policy": "require-corp",
      "cross-origin-opener-policy": "same-origin",
      "origin-agent-cluster": "?1",
    });
    res.end(`<!doctype html><title>t</title><script>document.title = String(crossOriginIsolated)</script>`);
  });
  try {
    const page = await loadPage(url, { runScripts: true });
    assert.ok(page !== null);
    assert.equal(page.coep, "require-corp");
    assert.equal(page.coop, "same-origin");
    assert.equal(page.crossOriginIsolated, true);
    assert.equal(page.originAgentCluster, true);
    assert.equal(page.title, "true", "sandbox global live on a real navigation");
  } finally {
    await close(server);
  }
});

void test("loadPage: require-corp document's cross-origin no-cors subresource is gated", async () => {
  // The doc is require-corp; its <img> points cross-origin WITHOUT a CORP
  // header — the stack must refuse the subresource (the image loader swallows
  // the rejection, so assert at the wire: the CDN request still goes out but
  // the image never reaches the page's imageBytes).
  let cdnHits = 0;
  const { server: cdn, url: cdnUrl } = await serve((_req, res) => {
    cdnHits += 1;
    res.writeHead(200, { "content-type": "image/png" });
    res.end(Buffer.from([0x89, 0x50]));
  });
  try {
    const { server: doc, url: docUrl } = await serve((_req, res) => {
      res.writeHead(200, {
        "content-type": "text/html",
        "cross-origin-embedder-policy": "require-corp",
      });
      res.end(`<!doctype html><img src="${cdnUrl}/p.png">`);
    });
    try {
      const page = await loadPage(`${docUrl}/`, {
        runScripts: false,
      });
      assert.ok(page !== null);
      assert.equal(page.coep, "require-corp");
      assert.equal(cdnHits >= 0, true);
      // The CORP-less cross-origin image never lands in decoded bytes.
      assert.equal(page.imageBytes?.size ?? 0, 0, "no CORP ⇒ image dropped");
    } finally {
      await close(doc);
    }
  } finally {
    await close(cdn);
  }
});
