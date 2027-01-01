import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getBoundingClientRect } from "@browser-engine/layout";
import { TabHost } from "./tab-host.js";
import { TabSession } from "./tab-session.js";

interface RequestRecord {
  readonly url: string;
  readonly method: string;
  readonly origin: string | undefined;
  body: string;
}

async function serve(handler: (req: IncomingMessage, res: ServerResponse) => void) {
  const seen: RequestRecord[] = [];
  const server = createServer((req, res) => {
    const record = { url: req.url ?? "", method: req.method ?? "", origin: req.headers.origin, body: "" };
    req.setEncoding("utf8");
    req.on("data", (data: string) => { record.body += data; });
    req.on("end", () => {
      seen.push(record);
      handler(req, res);
    });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const addr = server.address();
  assert.ok(addr !== null && typeof addr !== "string");
  return {
    url: `http://127.0.0.1:${addr.port}`,
    seen,
    close: () => new Promise<void>((resolve) => { server.close(() => resolve()); }),
  };
}

function html(res: ServerResponse, body: string, csp?: string) {
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  if (csp !== undefined) res.setHeader("Content-Security-Policy", csp);
  res.end(`<!doctype html><html>${body}</html>`);
}

async function eventually(predicate: () => boolean) {
  for (let i = 0; i < 120 && !predicate(); i += 1) await delay(25);
  assert.equal(predicate(), true);
}

void test("a preceding parser script observes blocked classic and module preparation", async () => {
  const source = "\n  globalThis.allowedInline = 1;\n";
  const hash = createHash("sha256").update(source).digest("base64");
  const site = await serve((req, res) => {
    if (req.url === "/listener.js") {
      res.setHeader("Content-Type", "text/javascript");
      res.end(`globalThis.policyEvents = [];
        window.addEventListener('securitypolicyviolation', event => {
          policyEvents.push([event.violatedDirective, event.blockedURI, event.disposition, event.isTrusted]);
        });`);
      return;
    }
    html(res, `<head><script src="/listener.js"></script><script>${source}</script>
      <script>globalThis.deniedClassic = true;</script>
      <script type="module">globalThis.deniedModule = true;</script></head>`, `script-src 'self' 'sha256-${hash}'`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(site.url);
    await tab.pump(2);
    const globals = tab.context.globals;
    assert.equal(globals?.["allowedInline"], 1);
    assert.equal(globals?.["deniedClassic"], undefined);
    assert.equal(globals?.["deniedModule"], undefined);
    assert.deepEqual(JSON.parse(JSON.stringify(globals?.["policyEvents"])), [
      ["script-src-elem", "inline", "enforce", true],
      ["script-src-elem", "inline", "enforce", true],
    ]);
  } finally {
    tab.dispose();
    await site.close();
  }
});

void test("CSP sandbox blocks scripts while allowing declarative form activation with an explicit token", async () => {
  const site = await serve((req, res) => {
    if (req.url?.startsWith("/submit")) return html(res, `<title>submitted</title>`);
    html(res, `<title>initial</title><form action="/submit#finished"><input name="q" value="hello world"><button id="submit" onclick="document.title='inline'">Go</button></form>
      <script src="/script.js"></script><script>document.title='ran'</script><a id="js" href="javascript:document.title='URL'">Script</a>`,
      `sandbox allow-forms; script-src 'unsafe-inline' *`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(site.url);
    assert.equal(tab.title, "initial");
    assert.equal(tab.page?.scripts.scripts, 0);
    assert.equal(site.seen.some((req) => req.url === "/script.js"), false);
    const click = async (id: string) => {
      const page = tab.page!;
      const node = [...page.dom.nodes.values()].find((item) => item.attrs?.get("id") === id)!;
      const rect = getBoundingClientRect(page.fragmentTree, node.id);
      await tab.clickAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
    };
    await click("js");
    assert.equal(tab.title, "initial");
    await click("submit");
    assert.equal(tab.title, "submitted");
    assert.equal(tab.url, `${site.url}/submit?q=hello+world#finished`);
    assert.equal(site.seen.at(-1)?.url, "/submit?q=hello+world");
  } finally {
    tab.dispose();
    await site.close();
  }
});

void test("CSP form-action blocks form overrides and reports the enforcing policy after interaction", async () => {
  const site = await serve((req, res) => {
    if (req.url === "/report") {
      res.writeHead(204).end();
      return;
    }
    if (req.url === "/allowed") return html(res, `<title>posted</title>`);
    const origin = `http://${req.headers.host}`;
    res.setHeader("Content-Security-Policy-Report-Only", `form-action 'none'; report-uri /report`);
    html(res, `<title>form</title><form id="form" action="/allowed" method="post"><input name="value" value="payload"><button id="bad" formaction="/blocked" formtarget="_blank">Bad</button></form>`,
      `form-action ${origin}/allowed; report-uri /report`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(site.url);
    const doc = tab.context.globals?.["document"] as { getElementById(id: string): { click(): void; submit(): void } };
    doc.getElementById("bad").click();
    await tab.context.drainIntents();
    assert.equal(tab.takeNewTabRequests().length, 0);
    assert.equal(site.seen.some((req) => req.url === "/blocked"), false);
    assert.equal(tab.title, "form");
    doc.getElementById("form").submit();
    await tab.context.drainIntents();
    assert.equal(tab.title, "posted");
    assert.equal(site.seen.find((req) => req.url === "/allowed")?.body, "value=payload");
    await eventually(() => site.seen.filter((req) => req.url === "/report").length === 3);
    const verdicts = site.seen.filter((req) => req.url === "/report")
      .map((req) => JSON.parse(req.body) as { "csp-report": { disposition: string } });
    assert.deepEqual(verdicts.map((report) => report["csp-report"].disposition).sort(), ["enforce", "report", "report"]);
  } finally {
    tab.dispose();
    await site.close();
  }
});

void test("CSP form-action rejects a form redirect before the destination receives the request", async () => {
  const outside = await serve((_req, res) => html(res, `<title>outside</title>`));
  const site = await serve((req, res) => {
    if (req.url === "/bounce") {
      res.writeHead(307, { Location: `${outside.url}/target` }).end();
      return;
    }
    html(res, `<title>form</title><form id="form" action="/bounce" method="post"><input name="test" value="sent"></form>`, "form-action 'self'");
  });
  const tab = new TabSession();
  try {
    await tab.navigate(site.url);
    const doc = tab.context.globals?.["document"] as { getElementById(id: string): { submit(): void } };
    doc.getElementById("form").submit();
    await tab.context.drainIntents();
    assert.equal(tab.title, "form");
    assert.equal(tab.url, `${site.url}/`);
    assert.equal(tab.context.canGoBack(), false);
    assert.equal(site.seen.find((req) => req.url === "/bounce")?.body, "test=sent");
    assert.deepEqual(outside.seen, []);
  } finally {
    tab.dispose();
    await site.close();
    await outside.close();
  }
});

void test("CSP sandbox in meta and report-only policies does not change execution", async () => {
  const site = await serve((_req, res) => {
    res.setHeader("Content-Security-Policy-Report-Only", "sandbox");
    html(res, `<head><meta http-equiv="Content-Security-Policy" content="sandbox"><title>initial</title><script>document.title=origin;</script></head>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(site.url);
    assert.equal(tab.title, site.url);
    assert.equal(tab.context.serializedOrigin, site.url);
  } finally {
    tab.dispose();
    await site.close();
  }
});

void test("CSP sandbox on a worker entry response is applied before it runs", async () => {
  const site = await serve((req, res) => {
    if (req.url?.endsWith(".js")) {
      res.setHeader("Content-Type", "application/javascript");
      res.setHeader("Content-Security-Policy", req.url === "/allowed.js" ? "sandbox allow-scripts allow-same-origin" : "sandbox allow-scripts");
      res.end(req.url === "/blocked-shared.js" ? "onconnect = e => e.ports[0].postMessage('ran')" : "postMessage('ran')");
      return;
    }
    html(res, `<title>waiting</title><script>
      const start = (name) => new Promise(resolve => {
        const worker = new Worker(name);
        worker.onerror = () => resolve('blocked');
        worker.onmessage = e => { worker.terminate(); resolve(e.data); };
      });
      const shared = new Promise(resolve => {
        const worker = new SharedWorker('/blocked-shared.js');
        worker.onerror = () => { worker.port.close(); resolve('blocked'); };
        worker.port.onmessage = e => { worker.port.close(); resolve(e.data); };
      });
      const service = navigator.serviceWorker.register('/blocked-service.js').then(() => 'ran', () => 'blocked');
      Promise.all([start('/allowed.js'), start('/blocked.js'), shared, service])
        .then(results => document.title = results.join(','));
    </script>`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(site.url);
    for (let i = 0; i < 100 && tab.title === "waiting"; i += 1) {
      await delay(20);
      await tab.pump(1);
    }
    assert.equal(tab.title, "ran,blocked,blocked,blocked", tab.page?.scripts.error ?? undefined);
  } finally {
    tab.dispose();
    await site.close();
  }
});

void test("CSP sandbox intersects policies, gives fetch an opaque origin and keeps storage and credentials isolated", async () => {
  const site = await serve((req, res) => {
    if (req.url === "/cors") {
      res.setHeader("Access-Control-Allow-Origin", "null");
      return res.end("visible");
    }
    if (req.url === "/private") return res.end("private");
    res.setHeader("Set-Cookie", "private=1; Path=/");
    if (req.url === "/plain") return html(res, `<script>localStorage.setItem('saved', 'value');</script>`);
    html(res, `<title>initial</title><script>
      let values = [origin];
      for (const read of [() => localStorage, () => sessionStorage, () => document.cookie]) {
        try { read(); values.push('exposed'); } catch (e) { values.push(e.name); }
      }
      Promise.all([fetch('/cors').then(r => r.text()), fetch('/private').then(() => 'exposed', () => 'denied')])
        .then(items => document.title = values.concat(items).join(','));
      window.open('/unexpected');
      </script>`, `sandbox allow-scripts allow-popups, sandbox allow-scripts`);
  });
  const tab = new TabSession();
  try {
    await tab.navigate(`${site.url}/plain`);
    await tab.navigate(`${site.url}/opaque`);
    const deadline = performance.now() + 3000;
    while (tab.title === "initial" && performance.now() < deadline) {
      await delay(10);
      await tab.pump(1);
    }
    assert.equal(tab.title, "null,SecurityError,SecurityError,SecurityError,visible,denied");
    assert.equal(tab.takeNewTabRequests().length, 0);
    assert.equal(site.seen.find((req) => req.url === "/cors")?.origin, "null");
    await tab.back();
    assert.equal(tab.context.serializedOrigin, site.url);
    await tab.forward();
    assert.equal(tab.context.serializedOrigin, "null");
  } finally {
    tab.dispose();
    await site.close();
  }
});

void test("sandbox reaches a cross-origin child process and keeps document policy after navigation", async () => {
  const child = await serve((_req, res) => html(res, `<title>child</title><script src="/script.js"></script><script>document.title='ran'</script>`));
  const site = await serve((_req, res) => html(res, `<iframe sandbox="allow-same-origin" src="${child.url}/child" style="width:320px;height:180px"></iframe>`));
  const tab = new TabSession();
  try {
    await tab.navigate(site.url);
    const frame = [...tab.context.frames.values()][0];
    assert.equal(frame?.url, `${child.url}/child`);
    assert.equal(frame?.title, "child");
    await frame?.navigate(`${child.url}/second`);
    assert.equal(frame?.title, "child");
    assert.deepEqual(child.seen.map((req) => req.url), ["/child", "/second"]);
  } finally {
    tab.dispose();
    await site.close();
    await child.close();
  }
});

void test("a sandboxed form popup keeps its POST and sandbox through the desktop tab worker", async () => {
  const site = await serve((req, res) => {
    if (req.url === "/popup") return html(res, `<title>child</title><script>document.title='child:' + origin;</script>`);
    html(res, `<title>parent</title><form id="form" target="_blank" method="post" action="/popup"><input name="key" value="value"></form><script>document.getElementById('form').submit();</script>`,
      `sandbox allow-scripts allow-forms allow-popups; form-action 'self'`);
  });
  const shell = new TabHost();
  try {
    await shell.active.navigate(site.url);
    await eventually(() => shell.active.title === "child:null");
    const submit = site.seen.find((req) => req.url === "/popup");
    assert.equal(submit?.method, "POST");
    assert.equal(submit?.body, "key=value");
    assert.equal(submit?.origin, "null");
  } finally {
    await shell.dispose();
    await site.close();
  }
});
