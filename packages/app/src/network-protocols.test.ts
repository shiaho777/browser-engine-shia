import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { constants, createSecureServer, type Http2SecureServer, type ServerHttp2Stream, type ServerHttp2Session } from "node:http2";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import { setTimeout as delay } from "node:timers/promises";
import { TabSession } from "./tab-session.js";

const execute = promisify(execFile);

void test("a warm HTTP request reaches an independent server during an author task", async () => {
  const server = new Worker(`
    const { parentPort } = require("node:worker_threads");
    const { createServer } = require("node:http");
    const server = createServer((req, res) => {
      if (req.url === "/") {
        res.writeHead(200, { "content-type": "text/html", "cache-control": "no-store" });
        res.end('<!doctype html><script>window.run=async()=>{await fetch("/warm");const start=Date.now();const pending=fetch("/segment");while(Date.now()-start<800){}const end=Date.now();window.result={start,end,received:Number(await (await pending).text())}};</script>');
      } else {
        res.writeHead(200, { "cache-control": "no-store" }).end(String(Date.now()));
      }
    });
    server.listen(0, "127.0.0.1", () => parentPort.postMessage(server.address().port));
  `, { eval: true });
  const tab = new TabSession();
  const previous = process.env["BROWSER_ENGINE_USE_CURL"];
  process.env["BROWSER_ENGINE_USE_CURL"] = "0";
  try {
    const [port] = await once(server, "message") as [number];
    await tab.navigate(`http://127.0.0.1:${port}/`, { keepAlive: true });
    const globals = tab.context.globals!;
    void (globals["run"] as () => Promise<void>)();
    const deadline = Date.now() + 5_000;
    while (globals["result"] === undefined && Date.now() < deadline) {
      await tab.pump(1, { settleMs: 20 });
      await delay(10);
    }
    const result = globals["result"] as { start: number; end: number; received: number } | undefined;
    assert.ok(result);
    assert.ok(result.received >= result.start && result.received < result.end, JSON.stringify(result));
  } finally {
    tab.dispose();
    if (previous === undefined) delete process.env["BROWSER_ENGINE_USE_CURL"];
    else process.env["BROWSER_ENGINE_USE_CURL"] = previous;
    await server.terminate();
  }
});

function certificate(t: TestContext): { key: string; cert: string } | undefined {
  if (spawnSync("openssl", ["version"]).status !== 0) {
    t.skip("OpenSSL is unavailable");
    return undefined;
  }
  const dir = mkdtempSync(join(tmpdir(), "shia-protocol-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const key = join(dir, "key.pem");
  const cert = join(dir, "cert.pem");
  const result = spawnSync("openssl", [
    "req", "-new", "-x509", "-newkey", "rsa:2048", "-nodes",
    "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost",
    "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1",
  ], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return { key, cert };
}

async function secureOrigin(t: TestContext, cert: { key: string; cert: string }): Promise<{ url: string; server: Http2SecureServer }> {
  const server = createSecureServer({ key: readFileSync(cert.key), cert: readFileSync(cert.cert) });
  const sessions = new Set<ServerHttp2Session>();
  server.on("session", (session) => {
    sessions.add(session);
    session.on("error", () => undefined);
    session.once("close", () => { sessions.delete(session); });
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  t.after(async () => {
    for (const session of sessions) session.destroy();
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
  });
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  return { url: `https://127.0.0.1:${address.port}`, server };
}

async function runShia(cert: string, source: string): Promise<void> {
  await execute(process.execPath, ["--input-type=module", "-e", source], {
    timeout: 15_000,
    env: { ...process.env, NODE_EXTRA_CA_CERTS: cert, CURL_CA_BUNDLE: cert, BROWSER_ENGINE_USE_CURL: "1", BROWSER_ENGINE_HTTP2_PUSH: "1" },
  });
}

void test("Shia renders HTTP/2 pushed CSS and isolates pushed representations", async (t) => {
  const cert = certificate(t);
  if (cert === undefined) return;
  const { url, server } = await secureOrigin(t, cert);
  const requested: string[] = [];
  let credentialSessionAcceptsPush = true;
  server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    const path = String(headers[":path"]);
    requested.push(path);
    if (path === "/") {
      const push = (pathname: string, payload: string, response: Record<string, string>, request: Record<string, string> = {}): Promise<void> =>
        new Promise((resolve, reject) => {
          stream.pushStream({ ":path": pathname, ...request }, (error, child) => {
            if (error) { reject(error); return; }
            child.on("error", () => undefined);
            child.respond({ ":status": 200, "cache-control": "public, max-age=60", ...response });
            child.end(payload, resolve);
          });
        });
      void Promise.all([
        push("/page.css", "body{margin:0}#sample{background:#008000;width:60px;height:60px}", { "content-type": "text/css" }),
        push("/variant", "pushed-zh", { vary: "x-language" }, { "x-language": "zh" }),
        push("/private", "pushed-private", { "set-cookie": "ignored=1" }),
        push("/credential", "pushed-anonymous", {}),
      ]).then(() => {
        stream.respond({ ":status": 200, "content-type": "text/html" });
        stream.end('<!doctype html><title>HTTP/2 push</title><link rel="stylesheet" href="/page.css"><div id="sample"></div>');
      }, (error: unknown) => { stream.destroy(new Error("Fixture push failed", { cause: error })); });
      return;
    }
    if (path === "/credential") credentialSessionAcceptsPush = stream.pushAllowed;
    stream.respond({ ":status": 200, "cache-control": "no-store", "content-type": "text/plain" });
    stream.end(path === "/variant" ? `wire-${String(headers["x-language"])}` : `wire${path}`);
  });
  await runShia(cert.cert, `
    import assert from "node:assert/strict";
    import { createBrowserNetworkStack } from "@browser-engine/guest";
    import { decodePng } from "@browser-engine/test-harness";
    import { loadPage } from ${JSON.stringify(new URL("./page.js", import.meta.url).href)};
    const origin = ${JSON.stringify(url)};
    const network = createBrowserNetworkStack({ baseUrl: origin });
    const page = await loadPage(origin + "/", { network, runScripts: true });
    assert.equal(page?.title, "HTTP/2 push");
    assert.deepEqual([...decodePng(page.pngBytes).data.subarray(0, 4)], [0, 128, 0, 255]);
    const get = async (path, headers = {}) => {
      const response = await network.requestStream({ url: origin + path, headers });
      return new TextDecoder().decode(await response.collect());
    };
    assert.equal(await get("/variant", { "x-language": "en" }), "wire-en");
    assert.equal(await get("/variant", { "x-language": "zh" }), "pushed-zh");
    assert.equal(await get("/private"), "wire/private");
    assert.equal(await get("/credential", { authorization: "Bearer fixture" }), "wire/credential");
  `);
  assert.deepEqual(requested, ["/", "/variant", "/private", "/credential"]);
  assert.equal(credentialSessionAcceptsPush, false);
});

void test("aborting an HTTP/2 response closes its stream and keeps the connection usable", { timeout: 20_000 }, async (t) => {
  const cert = certificate(t);
  if (cert === undefined) return;
  const { url, server } = await secureOrigin(t, cert);
  let unfinished: ServerHttp2Stream | undefined;
  let original: ServerHttp2Stream["session"];
  let other: ServerHttp2Stream["session"];
  let reset: Promise<unknown> | undefined;
  server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    stream.respond({ ":status": 200, "cache-control": "no-store" });
    if (headers[":path"] === "/pending") {
      unfinished = stream;
      original = stream.session;
      reset = once(stream, "aborted");
      stream.write("partial");
    } else {
      other = stream.session;
      stream.end("still here");
    }
  });
  await runShia(cert.cert, `
    import assert from "node:assert/strict";
    import { createBrowserNetworkStack } from "@browser-engine/guest";
    const origin = ${JSON.stringify(url)};
    const network = createBrowserNetworkStack({ baseUrl: origin });
    const controller = new AbortController();
    const response = await network.requestStream({ url: origin + "/pending", signal: controller.signal });
    assert.equal(response.status, 200);
    const body = response.collect();
    controller.abort();
    await assert.rejects(body, { name: "AbortError" });
    const next = await network.request({ url: origin + "/next" });
    assert.equal(new TextDecoder().decode(next.body), "still here");
  `);
  assert.ok(reset && unfinished && original && other);
  await reset;
  assert.equal(unfinished.rstCode, constants.NGHTTP2_CANCEL);
  assert.equal(original, other);
});

function sendHintImage(stream: ServerHttp2Stream, width: number): void {
  stream.respond({ ":status": 200, "content-type": "image/svg+xml", "cache-control": "no-store" });
  stream.end(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="24"><rect width="100%" height="100%" fill="blue"/></svg>`);
}

void test("HTTP/2 early image hints survive a same-origin redirect and share the final Link transfer", { timeout: 20_000 }, async (t) => {
  const cert = certificate(t);
  if (cert === undefined) return;
  const { url, server } = await secureOrigin(t, cert);
  const requested: string[] = [];
  let redirect: ServerHttp2Stream | undefined;
  let document: ServerHttp2Stream | undefined;
  let sharedImage: ServerHttp2Stream | undefined;
  server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    const path = String(headers[":path"]);
    requested.push(path);
    if (path === "/start/redirect") {
      redirect = stream;
      stream.additionalHeaders({ ":status": 103, link: "<poster.svg>; rel=preload; as=image" });
      stream.additionalHeaders({ ":status": 103, link: "</ignored.svg>; rel=preload; as=image" });
    } else if (path === "/start/poster.svg" && redirect !== undefined && sharedImage === undefined) {
      sharedImage = stream;
      redirect.respond({ ":status": 302, location: "/arrival/page", "content-length": "0" }, { endStream: true });
    } else if (path === "/arrival/page") {
      document = stream;
      stream.additionalHeaders({ ":status": 103, link: "</ignored-after-redirect.svg>; rel=preload; as=image" });
      stream.respond({ ":status": 200, "content-type": "text/html",
        link: ["</start/poster.svg>; rel=preload; as=image", "<cover.svg>; rel=preload; as=image"] });
    } else if (path === "/arrival/cover.svg" && document !== undefined && sharedImage !== undefined) {
      sendHintImage(stream, 72);
      sendHintImage(sharedImage, 64);
      document.end(`<!doctype html><title>Preloaded gallery</title><base href="/different/">
        <img id="poster" src="/start/poster.svg"><img id="cover" src="/arrival/cover.svg">`);
    } else {
      stream.respond({ ":status": 404 }, { endStream: true });
    }
  });
  await runShia(cert.cert, `
    import assert from "node:assert/strict";
    import { TabSession } from ${JSON.stringify(new URL("./tab-session.js", import.meta.url).href)};
    const origin = ${JSON.stringify(url)};
    const tab = new TabSession();
    try {
      await tab.navigate(origin + "/start/redirect");
      assert.equal(tab.url, origin + "/arrival/page");
      const globals = tab.context.globals;
      assert.deepEqual(["poster", "cover"].map(id => globals.document.getElementById(id).naturalWidth), [64,72]);
      const timing = path => Array.from(globals.performance.getEntriesByName(origin + path), entry => entry.initiatorType);
      assert.deepEqual(timing("/start/poster.svg"), ["early-hint"]);
      assert.deepEqual(timing("/arrival/cover.svg"), ["link"]);
    } finally { tab.dispose(); }
  `);
  assert.deepEqual(requested, ["/start/redirect", "/start/poster.svg", "/arrival/page", "/arrival/cover.svg"]);
});

void test("a cross-origin HTTP/2 redirect discards early image hints and accepts the next origin's hints", { timeout: 20_000 }, async (t) => {
  const cert = certificate(t);
  if (cert === undefined) return;
  const first = await secureOrigin(t, cert);
  const second = await secureOrigin(t, cert);
  let leaving: ServerHttp2Stream | undefined;
  let abandoned: ServerHttp2Stream | undefined;
  let arrival: ServerHttp2Stream | undefined;
  const paths: string[] = [];
  first.server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    const path = String(headers[":path"]);
    paths.push(path);
    if (path === "/start") {
      leaving = stream;
      stream.additionalHeaders({ ":status": 103, link: "</abandoned.svg>; rel=preload; as=image" });
    } else if (path === "/abandoned.svg" && leaving !== undefined) {
      abandoned = stream;
      leaving.respond({ ":status": 302, location: second.url + "/arrival", "content-length": "0" }, { endStream: true });
    }
  });
  second.server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    const path = String(headers[":path"]);
    paths.push(path);
    if (path === "/arrival") {
      arrival = stream;
      stream.additionalHeaders({ ":status": 103, link: "</arrival.svg>; rel=preload; as=image" });
    } else if (path === "/arrival.svg" && arrival !== undefined) {
      sendHintImage(stream, 88);
      arrival.respond({ ":status": 200, "content-type": "text/html" });
      arrival.end('<!doctype html><title>Arrival</title><img id="cover" src="/arrival.svg">');
    }
  });
  await runShia(cert.cert, `
    import assert from "node:assert/strict";
    import { TabSession } from ${JSON.stringify(new URL("./tab-session.js", import.meta.url).href)};
    const tab = new TabSession();
    try {
      await tab.navigate(${JSON.stringify(first.url + "/start")});
      assert.equal(tab.url, ${JSON.stringify(second.url + "/arrival")});
      const globals = tab.context.globals;
      assert.equal(globals.document.getElementById("cover").naturalWidth, 88);
      const entries = globals.performance.getEntriesByType("resource");
      assert.equal(entries.length, 1);
      assert.equal(entries[0].name, ${JSON.stringify(second.url + "/arrival.svg")});
      assert.equal(entries[0].initiatorType, "early-hint");
    } finally { tab.dispose(); }
  `);
  assert.deepEqual(paths, ["/start", "/abandoned.svg", "/arrival", "/arrival.svg"]);
  assert.equal(abandoned?.rstCode, constants.NGHTTP2_CANCEL);
});

void test("HTTP/2 early image hints honor interim CSP and the committed document's CSP and COEP", { timeout: 20_000 }, async (t) => {
  const cert = certificate(t);
  if (cert === undefined) return;
  const owner = await secureOrigin(t, cert);
  const assets = await secureOrigin(t, cert);
  const imageRequests: string[] = [];
  let cspPage: ServerHttp2Stream | undefined;
  let coepPage: ServerHttp2Stream | undefined;
  let cancelled: ServerHttp2Stream | undefined;
  owner.server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    switch (headers[":path"]) {
      case "/csp":
        cspPage = stream;
        stream.additionalHeaders({ ":status": 103, "content-security-policy": "img-src 'self'",
          link: [`<${assets.url}/blocked.svg>; rel=preload; as=image`, "</held.svg>; rel=preload; as=image"] });
        break;
      case "/held.svg":
        imageRequests.push("/held.svg");
        cancelled = stream;
        cspPage?.respond({ ":status": 200, "content-type": "text/html", "content-security-policy": "img-src 'none'" });
        cspPage?.end('<!doctype html><title>CSP</title><img id="cover" src="/held.svg" onerror="window.rejected = true">');
        break;
      case "/coep":
        coepPage = stream;
        stream.additionalHeaders({ ":status": 103, link: `<${assets.url}/no-corp.svg>; rel=preload; as=image` });
        break;
      default:
        stream.respond({ ":status": 404 }, { endStream: true });
    }
  });
  assets.server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    const path = String(headers[":path"]);
    imageRequests.push(path);
    sendHintImage(stream, 64);
    if (path === "/no-corp.svg" && coepPage?.headersSent === false) {
      coepPage.respond({ ":status": 200, "content-type": "text/html", "cross-origin-embedder-policy": "require-corp" });
      coepPage.end(`<!doctype html><title>COEP</title><img id="cover" src="${assets.url}/no-corp.svg" onerror="window.rejected = true">`);
    }
  });
  await runShia(cert.cert, `
    import assert from "node:assert/strict";
    import { setTimeout as delay } from "node:timers/promises";
    import { TabSession } from ${JSON.stringify(new URL("./tab-session.js", import.meta.url).href)};
    const tab = new TabSession();
    const doc = ${JSON.stringify(owner.url)};
    try {
      for (const name of ["csp", "coep"]) {
        await tab.navigate(doc + "/" + name);
        assert.equal(tab.url, doc + "/" + name);
        const globals = tab.context.globals;
        for (let i = 0; i < 60 && globals.rejected !== true; i++) {
          await tab.pump(1, { settleMs: 10 });
          await delay(10);
        }
        assert.equal(globals.rejected, true);
        assert.equal(globals.document.getElementById("cover").naturalWidth, 0);
        assert.equal(globals.performance.getEntriesByType("resource").some(entry => entry.initiatorType === "early-hint"), false);
      }
    } finally { tab.dispose(); }
  `);
  assert.deepEqual(imageRequests, ["/held.svg", "/no-corp.svg", "/no-corp.svg"]);
  assert.equal(cancelled?.rstCode, constants.NGHTTP2_CANCEL);
});

void test("closing a tab cancels its provisional HTTP/2 document and early image streams", { timeout: 20_000 }, async (t) => {
  const cert = certificate(t);
  if (cert === undefined) return;
  const { url, server } = await secureOrigin(t, cert);
  let document: ServerHttp2Stream | undefined;
  let image: ServerHttp2Stream | undefined;
  let signal: ServerHttp2Stream | undefined;
  const acknowledge = () => {
    if (image === undefined || signal === undefined) return;
    signal.respond({ ":status": 200 }, { endStream: true });
  };
  server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    if (headers[":path"] === "/page") {
      document = stream;
      stream.additionalHeaders({ ":status": 103, link: "</held.svg>; rel=preload; as=image" });
    } else if (headers[":path"] === "/held.svg") {
      image = stream;
      acknowledge();
    } else if (headers[":path"] === "/preload-started") {
      signal = stream;
      acknowledge();
    } else {
      stream.respond({ ":status": 404 }, { endStream: true });
    }
  });
  await runShia(cert.cert, `
    import assert from "node:assert/strict";
    import { TabSession } from ${JSON.stringify(new URL("./tab-session.js", import.meta.url).href)};
    const tab = new TabSession();
    const origin = ${JSON.stringify(url)};
    const navigation = tab.navigate(origin + "/page");
    const settled = assert.rejects(navigation, { name: "AbortError" });
    const started = await tab.network.request({ url: origin + "/preload-started" });
    assert.equal(started.status, 200);
    tab.dispose();
    await settled;
    assert.equal(tab.context.page, null);
  `);
  assert.equal(document?.rstCode, constants.NGHTTP2_CANCEL);
  assert.equal(image?.rstCode, constants.NGHTTP2_CANCEL);
});

const quicServer = `
import asyncio
import sys
from aioquic.asyncio import QuicConnectionProtocol, serve
from aioquic.h3.connection import H3_ALPN, H3Connection, FrameType, encode_frame
from aioquic.h3.events import HeadersReceived
from aioquic.quic.configuration import QuicConfiguration

class Fixture(QuicConnectionProtocol):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, **kwargs)
        self.http = H3Connection(self._quic)

    def quic_event_received(self, event):
        for request in self.http.handle_event(event):
            if isinstance(request, HeadersReceived):
                asyncio.create_task(self.respond(request.stream_id, dict(request.headers)[b":path"]))

    async def respond(self, stream, path):
        if path == b"/early-page":
            hint = self.http._encode_headers(stream, [(b":status", b"103"),
                (b"link", b"</early-cover.svg>; rel=preload; as=image")])
            self._quic.send_stream_data(stream, encode_frame(FrameType.HEADERS, hint))
            self.transmit()
            await early.wait()
            self.http.send_headers(stream, [(b":status", b"200"),
                (b"content-type", b"text/html"), (b"cache-control", b"no-store")])
            self.http.send_data(stream, b'<title>HTTP/3 hints</title><img id="cover" src="/early-cover.svg">', end_stream=True)
            self.transmit()
            return
        if path == b"/early-cover.svg":
            self.http.send_headers(stream, [(b":status", b"200"),
                (b"content-type", b"image/svg+xml"), (b"cache-control", b"no-store")])
            self.http.send_data(stream, b'<svg xmlns="http://www.w3.org/2000/svg" width="68" height="24"><rect width="100%" height="100%"/></svg>', end_stream=True)
            self.transmit()
            early.set()
            return
        self.http.send_headers(stream, [(b":status", b"200"), (b"cache-control", b"no-store"),
            (b"content-type", b"text/plain"), (b"x-fixture-protocol", b"h3")])
        if path == b"/abort":
            self.http.send_data(stream, b"will cancel", end_stream=False)
            self.transmit()
            return
        if path == b"/chunks":
            self.http.send_data(stream, b"first", end_stream=False)
            self.transmit()
            await release.wait()
            payload = b"last"
        elif path == b"/release":
            release.set()
            payload = b"released"
        else:
            payload = b"quic"
        self.http.send_data(stream, payload, end_stream=True)
        self.transmit()

async def main():
    global release, early
    release = asyncio.Event()
    early = asyncio.Event()
    config = QuicConfiguration(is_client=False, alpn_protocols=H3_ALPN)
    config.load_cert_chain(sys.argv[1], sys.argv[2])
    server = await serve("127.0.0.1", 0, configuration=config, create_protocol=Fixture)
    print(server._transport.get_extra_info("sockname")[1], flush=True)
    await asyncio.Future()

asyncio.run(main())
`;

async function launchQuic(t: TestContext, python: string, cert: { key: string; cert: string }): Promise<number> {
  const child = spawn(python, ["-c", quicServer, cert.cert, cert.key], { stdio: ["ignore", "pipe", "pipe"] });
  t.after(() => { child.kill(); });
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout });
  try {
    const port = await new Promise<number>((resolve, reject) => {
      lines.once("line", (line) => { resolve(Number(line)); });
      child.once("close", () => { reject(new Error(stderr || "QUIC fixture exited")); });
      child.once("error", reject);
    });
    assert.ok(port > 0);
    return port;
  } finally {
    lines.close();
  }
}

function advertise(stream: ServerHttp2Stream, port: number): void {
  stream.respond({
    ":status": 200, "content-type": "text/plain", "cache-control": "no-store",
    "alt-svc": `h3=":${port}"; ma=60`,
  });
  stream.end("tcp");
}

void test("Shia upgrades a verified HTTPS origin to live HTTP/3 and falls back when QUIC is unreachable", { timeout: 20_000 }, async (t) => {
  const python = process.env["SHIA_HTTP3_TEST_PYTHON"];
  const curl = spawnSync("curl", ["--version"], { encoding: "utf8" });
  if (python === undefined || !/^Features:.*\bHTTP3\b/m.test(curl.stdout ?? "")) {
    t.skip("Requires SHIA_HTTP3_TEST_PYTHON with aioquic and curl built with HTTP/3");
    return;
  }
  const cert = certificate(t);
  if (cert === undefined) return;
  const quicPort = await launchQuic(t, python, cert);
  const { url, server } = await secureOrigin(t, cert);
  const received: string[] = [];
  server.on("stream", (stream, headers) => {
    stream.on("error", () => undefined);
    const path = String(headers[":path"]);
    received.push(path);
    advertise(stream, path === "/unreachable" ? Number(new URL(url).port) : quicPort);
  });
  await runShia(cert.cert, `
    import assert from "node:assert/strict";
    import { createBrowserNetworkStack } from "@browser-engine/guest";
    const origin = ${JSON.stringify(url.replace("127.0.0.1", "localhost"))};
    import { loadPage } from ${JSON.stringify(new URL("./page.js", import.meta.url).href)};
    const network = createBrowserNetworkStack({ baseUrl: origin, timeoutMs: 7_000 });
    const protocols = [];
    const request = (path) => network.requestStream({
      url: origin + path, cache: "no-store", resourceTiming: timing => protocols.push(timing.nextHopProtocol),
    });
    const text = new TextDecoder();
    const initial = await request("/advertise");
    assert.equal(text.decode(await initial.collect()), "tcp");
    const chunks = await request("/chunks");
    assert.equal(chunks.headers["x-fixture-protocol"], "h3");
    const reader = chunks.bodyStream[Symbol.asyncIterator]();
    assert.equal(text.decode((await reader.next()).value), "first");
    const release = await request("/release");
    assert.equal(text.decode(await release.collect()), "released");
    assert.equal(text.decode((await reader.next()).value), "last");
    assert.equal((await reader.next()).done, true);
    assert.deepEqual(protocols, ["h2", "h3", "h3"]);
    const controller = new AbortController();
    const pending = await network.requestStream({ url: origin + "/abort", signal: controller.signal, cache: "no-store" });
    assert.equal(pending.headers["x-fixture-protocol"], "h3");
    const abortReader = pending.bodyStream[Symbol.asyncIterator]();
    assert.equal(text.decode((await abortReader.next()).value), "will cancel");
    controller.abort();
    await assert.rejects(abortReader.next(), { name: "AbortError" });
    assert.equal(text.decode(await (await request("/after-abort")).collect()), "quic");
    const page = await loadPage(origin + "/early-page", { network, keepAlive: true });
    assert.equal(page.title, "HTTP/3 hints");
    assert.equal(page.runtime.globals.document.getElementById("cover").naturalWidth, 68);
    const entries = page.runtime.globals.performance.getEntriesByName(origin + "/early-cover.svg");
    assert.equal(entries.length, 1);
    assert.equal(entries[0].initiatorType, "early-hint");
    assert.equal(entries[0].nextHopProtocol, "h3");
    const unreachable = createBrowserNetworkStack({ baseUrl: origin, timeoutMs: 7_000 });
    await (await unreachable.requestStream({ url: origin + "/unreachable", cache: "no-store" })).collect();
    const fallback = await unreachable.requestStream({ url: origin + "/fallback", cache: "no-store" });
    assert.equal(text.decode(await fallback.collect()), "tcp");
  `);
  assert.deepEqual(received, ["/advertise", "/unreachable", "/fallback"]);
});
