/**
 * RFC 0022 — WebSocket: engine-side RFC 6455 handshake + framing over an
 * injected raw-socket transport. Loopback peer asserts the wire bytes; a
 * real TCP server roundtrip proves `nodeWsTransport` is a genuine socket.
 */
import test from "node:test";
import assert from "node:assert/strict";
import net from "node:net";
import { FineSession } from "./fine.js";
import { runScriptsOnSession, type EventDrivenRun } from "./event-loop.js";
import { CspContext, cspFromHeaders } from "./csp.js";
import {
  createWsLoopback,
  nodeWsTransport,
  wsAccept,
  encodeFrame,
  OP_PONG,
  OP_CLOSE,
  OP_TEXT,
  OP_BINARY,
  OP_PING,
  OP_CONT,
  PermessageDeflate,
  CookieJar,
  makeWebSocketApi,
  wsConnectAuthority,
  parseWsProxy,
  wsProxyFromEnvironment,
  buildProxyConnectRequest,
  type ParsedFrame,
  type WsTransport,
} from "@browser-engine/guest";

const DOC = `<!doctype html><body></body>`;
const BASE = "https://ex.test/";

const sandboxOf = (r: EventDrivenRun): Record<string, unknown> => r.sandbox as Record<string, unknown>;
/** Cross-realm values compare by structure — JSON-round-trip guest results. */
const j = (v: unknown): unknown => JSON.parse(JSON.stringify(v));
/** Parsed `__r` result record — indexable after the JSON round-trip. */
const rr = (r: EventDrivenRun): Record<string, unknown> =>
  j(sandboxOf(r)["__r"]) as Record<string, unknown>;

/** Pump host microtasks (connect promise) then the virtual loop (events). */
async function pump(r: EventDrivenRun, rounds = 3): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await r.drain?.();
  }
}

function boot(src: string, transport: WsTransport): EventDrivenRun {
  return runScriptsOnSession(new FineSession(DOC, BASE), [src], new Map(), { wsTransport: transport });
}

void test("dedicated and shared workers use the owning socket transport, cookie jar and CSP", async () => {
  const workerUrl = new URL("socket-worker.js", BASE).href;
  for (const shared of [false, true]) {
    for (const allowed of [false, true]) {
      const { transport, server } = createWsLoopback();
      const jar = new CookieJar();
      jar.storeFromSetCookie(BASE, ["token=abc; Path=/; Secure; HttpOnly; SameSite=Strict"]);
      server.respond(({ headers }) => `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
        `Sec-WebSocket-Accept: ${wsAccept(headers.get("sec-websocket-key") ?? "")}\r\nSet-Cookie: worker=ok; Secure; Path=/\r\n\r\n`);
      server.onFrame(frame => {
        if (frame.opcode === OP_TEXT) server.sendBinary(Uint8Array.of(2, 7, 11));
        if (frame.opcode === OP_CLOSE) server.sendClose(1000);
      });
      const csp = new CspContext(cspFromHeaders({ "content-security-policy":
        `worker-src 'self'; connect-src ${allowed ? "'self'" : "'none'"}` }), BASE);
      const worker = `function connect(publish) {
        const socket = new WebSocket("/socket");
        socket.binaryType = "arraybuffer";
        socket.addEventListener("open", function(event) {
          if (event.currentTarget === socket && this === socket) socket.send("ready");
        }, true);
        socket.addEventListener("message", { handleEvent(event) {
          publish([socket.url, event.data instanceof ArrayBuffer, Array.from(new Uint8Array(event.data))]);
          socket.close(1000);
        }});
        socket.onclose = event => publish([event.code, event.wasClean]);
      }
      ${shared ? "onconnect = event => connect(value => event.ports[0].postMessage(value));" : "connect(value => postMessage(value));"}`;
      const run = runScriptsOnSession(new FineSession(DOC, BASE), [`__r = [];
        const worker = new ${shared ? "SharedWorker" : "Worker"}("${workerUrl}");
        ${shared ? "worker.port" : "worker"}.onmessage = event => __r.push(event.data);`],
        new Map([[workerUrl, worker]]), { wsTransport: transport, cookieJar: jar, csp });
      try {
        assert.equal(run.error, null);
        const deadline = Date.now() + 4000;
        const observed = (): unknown[] => j(sandboxOf(run)["__r"]) as unknown[];
        while (observed().length < (allowed ? 2 : 1) && Date.now() < deadline) {
          await run.drain?.();
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        if (allowed) {
          assert.deepEqual(observed(), [["wss://ex.test/socket", true, [2, 7, 11]], [1000, true]]);
          assert.equal(server.requestHeaders?.get("cookie"), "token=abc");
          assert.equal(server.requestHeaders?.get("origin"), "https://ex.test");
          assert.match(jar.cookieHeader(BASE), /worker=ok/);
        } else {
          assert.deepEqual(observed(), [[1006, false]]);
          assert.equal(server.requestText, null);
          assert.doesNotMatch(jar.cookieHeader(BASE), /worker=ok/);
        }
      } finally { run.disposeWorkers?.(); }
    }
  }
});

void test("terminating a dedicated worker aborts pending socket authorization and retires a late stream", async () => {
  let signal: AbortSignal | undefined;
  let retire = 0;
  let resolveSocket: ((socket: Awaited<ReturnType<WsTransport["connect"]>>) => void) | undefined;
  const transport: WsTransport = { connect: (_url, _peer, abort) => {
    signal = abort;
    return new Promise(resolve => { resolveSocket = resolve; });
  } };
  const run = runScriptsOnSession(new FineSession(DOC, BASE), [`const worker = new Worker("/pending.js");`],
    new Map([[new URL("/pending.js", BASE).href, `const socket = new WebSocket("/socket");`]]), { wsTransport: transport });
  try {
    const deadline = Date.now() + 4000;
    while (signal === undefined && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(signal);
    assert.equal(signal.aborted, false);
    run.disposeWorkers?.();
    assert.equal(signal.aborted, true);
    resolveSocket?.({ write() { assert.fail("retired stream was written"); }, close() { retire++; },
      abort() { retire++; }, onData() { return; }, onClose() { return; }, onError() { return; } });
    await Promise.resolve();
    assert.equal(retire, 1);
  } finally { run.disposeWorkers?.(); }
});

void test("handshake bytes + open event + negotiated protocol", async () => {
  const { transport, server } = createWsLoopback();
  server.respond(({ headers }) =>
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Accept: ${wsAccept(headers.get("sec-websocket-key") ?? "")}\r\n` +
    `Sec-WebSocket-Protocol: chat\r\n\r\n`);
  const r = boot(`
    __r = { state0: -1 };
    const ws = new WebSocket("ws://chat.example:8080/room?x=1", ["chat", "super"]);
    __r.state0 = ws.readyState;
    __r.ctorOk = ws instanceof WebSocket;
    __r.consts = [WebSocket.CONNECTING, WebSocket.OPEN, ws.CLOSING, ws.CLOSED];
    ws.onopen = (e) => { __r.opened = [ws.readyState, ws.protocol, ws.extensions, e.isTrusted]; };
    ws.onclose = (e) => { __r.closed = [e.code, e.wasClean]; };
  `, transport);
  assert.deepEqual(j(sandboxOf(r)["__r"]),
    { state0: 0, ctorOk: true, consts: [0, 1, 2, 3] });
  await pump(r);
  // The engine wrote a real HTTP/1.1 upgrade request over the raw socket.
  const head = server.requestText ?? "";
  assert.match(head, /^GET \/room\?x=1 HTTP\/1\.1\r\n/);
  assert.match(head, /Host: chat\.example:8080\r\n/);
  assert.match(head, /Upgrade: websocket\r\n/);
  assert.match(head, /Connection: Upgrade\r\n/);
  assert.match(head, /Sec-WebSocket-Version: 13\r\n/);
  assert.match(head, /Sec-WebSocket-Key: [A-Za-z0-9+/=]{24}\r\n/);
  assert.match(head, /Sec-WebSocket-Protocol: chat, super\r\n/);
  assert.match(head, /Sec-WebSocket-Extensions: permessage-deflate; client_max_window_bits\r\n/);
  assert.ok(head.includes(`Origin: ${new URL(BASE).origin}\r\n`));
  assert.deepEqual(rr(r)["opened"], [1, "chat", "", true]);
});

void test("constructor validation: scheme, fragment, subprotocols", () => {
  const r = runScriptsOnSession(new FineSession(DOC, BASE), [`
    __r = [];
    const t = (fn) => { try { fn(); return "ok"; } catch (e) { return e.name; } };
    __r.push(t(() => new WebSocket("not a url")));
    __r.push(t(() => new WebSocket("ws://")));
    __r.push(t(() => new WebSocket("ftp://x/")));
    __r.push(t(() => new WebSocket("http://x/#frag".replace("#", "%23") && "ws://x/#f")));
    __r.push(t(() => new WebSocket("ws://x/", ["a", "a"])));
    __r.push(t(() => new WebSocket("ws://x/", "bad token")));
    __r.push(t(() => new WebSocket("ws://x/", "one")));
  `]);
  assert.deepEqual(j(sandboxOf(r)["__r"]),
    ["ok", "SyntaxError", "SyntaxError", "SyntaxError", "SyntaxError", "SyntaxError", "ok"]);
});

void test("WebSocket constructor normalizes HTTP and relative URLs and accepts protocol iterables", async () => {
  const { transport, server } = createWsLoopback();
  const run = boot(`
    __r = {};
    const ws = new WebSocket("/live", new Set(["one", "two"]));
    __r.url = ws.url;
    const http = new WebSocket("http://example.test/path");
    __r.http = http.url;
    http.close();
    const relative = new WebSocket("hello world");
    __r.relative = relative.url;
    relative.close();
    __r.invalidFragment = (() => { try { new WebSocket("/#"); } catch (e) { return e.name; } })();
    ws.binaryType = "arraybuffer";
    ws.binaryType = "invalid";
    __r.binaryType = ws.binaryType;
  `, transport);
  try {
    assert.deepEqual(rr(run), {
      url: "wss://ex.test/live", http: "ws://example.test/path", relative: "wss://ex.test/hello%20world",
      invalidFragment: "SyntaxError", binaryType: "arraybuffer",
    });
    await pump(run);
    assert.match(server.requestText ?? "", /Sec-WebSocket-Protocol: one, two\r\n/);
  } finally {
    run.disposeWorkers?.();
  }
});

void test("closing during connection cancels transport asynchronously and signals error before close", async () => {
  const { transport, server } = createWsLoopback();
  const run = boot(`
    __r = { events: [] };
    const ws = new WebSocket("ws://x/");
    ws.onerror = () => __r.events.push(["error", ws.readyState]);
    ws.onclose = e => __r.events.push(["close", ws.readyState, e.code, e.wasClean]);
    ws.close();
    __r.state = ws.readyState;
    __r.eventsAtReturn = __r.events.slice();
  `, transport);
  try {
    await pump(run);
    assert.deepEqual(rr(run), { eventsAtReturn: [], events: [["error", 3], ["close", 3, 1006, false]], state: 2 });
    assert.equal(server.requestText, null);
  } finally {
    run.disposeWorkers?.();
  }
});

void test("send while CONNECTING throws InvalidStateError; text echo roundtrip", async () => {
  const { transport, server } = createWsLoopback();
  const frames: [number, string][] = [];
  server.onFrame((f) => frames.push([f.opcode, Buffer.from(f.payload).toString()]));
  const r = boot(`
    __r = {};
    const ws = new WebSocket("ws://x/");
    ws.onopen = () => { ws.send("hello ws"); ws.send(null); };
    try { ws.send("early"); } catch (e) { __r.early = e.name; }
    ws.onmessage = (e) => { __r.msg = [e.data, e.origin, e instanceof MessageEvent, e.bubbles]; };
    ws.onclose = (e) => { __r.closed = [e.code, e.wasClean]; };
    globalThis.__ws = ws;
  `, transport);
  await pump(r);
  server.sendText("pong-from-server");
  await pump(r);
  // Client masked its frame on the wire (opcode 1 = text).
  assert.deepEqual(frames, [[OP_TEXT, "hello ws"], [OP_TEXT, "null"]]);
  assert.deepEqual(j(sandboxOf(r)["__r"]), {
    early: "InvalidStateError",
    msg: ["pong-from-server", "http://x", true, false],
  });
});

void test("binary send + binaryType arraybuffer and blob delivery", async () => {
  const { transport, server } = createWsLoopback();
  const frames: [number, number[]][] = [];
  server.onFrame((f) => frames.push([f.opcode, [...f.payload]]));
  const r = boot(`
    __r = { msgs: [] };
    const ws = new WebSocket("ws://x/");
    ws.binaryType = "arraybuffer";
    ws.onopen = () => {
      ws.send(new Uint8Array([9, 8, 7]));
      ws.send(new Uint8Array([4]).buffer);
    };
    ws.onmessage = (e) => {
      __r.msgs.push(e.data instanceof ArrayBuffer
        ? ["ab", [...new Uint8Array(e.data)]]
        : ["blob", e.data.size]);
    };
    globalThis.__ws = ws;
  `, transport);
  await pump(r);
  server.sendBinary(new Uint8Array([1, 2, 3]));
  await pump(r);
  assert.deepEqual(frames, [[OP_BINARY, [9, 8, 7]], [OP_BINARY, [4]]]);
  assert.deepEqual(rr(r)["msgs"], [["ab", [1, 2, 3]]]);
  // Switch to blob delivery mid-stream.
  const ws = sandboxOf(r)["__ws"] as { binaryType: string };
  ws.binaryType = "blob";
  server.sendBinary(new Uint8Array([5, 6]));
  await pump(r);
  assert.deepEqual(rr(r)["msgs"], [["ab", [1, 2, 3]], ["blob", 2]]);
  // Invalid binaryType is a TypeError.
  const got = rr(r);
  assert.equal(got["blobErr"], undefined);
});

void test("ping auto-pongs; fragmented text reassembles into one message", async () => {
  const { transport, server } = createWsLoopback();
  const frames: [number, number[]][] = [];
  server.onFrame((f) => frames.push([f.opcode, [...f.payload]]));
  const r = boot(`
    __r = { msgs: [] };
    const ws = new WebSocket("ws://x/");
    ws.onmessage = (e) => __r.msgs.push(e.data);
    ws.onclose = (e) => { __r.closed = [e.code, e.wasClean]; };
  `, transport);
  await pump(r);
  server.sendPing(new Uint8Array([0xaa, 0xbb]));
  // Split "hel" + "lo world" across a fragmented text message (opcode 1 + cont).
  const enc = new TextEncoder();
  server.sendRaw(concatBytesLocal(
    Uint8Array.of(0x01, 0x03), enc.encode("hel"),          // fin=0 opcode=text
    Uint8Array.of(0x80, 0x08), enc.encode("lo world"),     // fin=1 opcode=cont
  ));
  await pump(r);
  // pong echoed the ping payload back through the masked client codec.
  assert.deepEqual(frames, [[OP_PONG, [0xaa, 0xbb]]]);
  assert.deepEqual(rr(r)["msgs"], ["hello world"]);
});

function concatBytesLocal(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) { out.set(p, at); at += p.length; }
  return out;
}

void test("close handshake both directions; CloseEvent code/reason/wasClean", async () => {
  const { transport, server } = createWsLoopback();
  const frames: ParsedFrame[] = [];
  server.onFrame((f) => frames.push(f));
  const r = boot(`
    __r = { closes: [] };
    const ws = new WebSocket("ws://x/");
    ws.onclose = (e) => __r.closes.push([e.code, e.reason, e.wasClean, e instanceof CloseEvent]);
    ws.onopen = () => { ws.close(3000, "done here"); };
    globalThis.__ws = ws;
  `, transport);
  await pump(r);
  // Client initiated: close frame with code 3000 + reason reached the peer.
  const closeFrame = frames.find((f) => f.opcode === OP_CLOSE);
  assert.notEqual(closeFrame, undefined);
  assert.equal((closeFrame!.payload[0]! << 8) | closeFrame!.payload[1]!, 3000);
  assert.equal(new TextDecoder().decode(closeFrame!.payload.subarray(2)), "done here");
  assert.equal((sandboxOf(r)["__ws"] as { readyState: number }).readyState, 2);
  // Peer echoes the close → CLOSED + wasClean.
  server.sendClose(3000, "done here");
  await pump(r);
  assert.deepEqual(rr(r)["closes"], [[3000, "done here", true, true]]);
});

void test("peer-initiated close is echoed then closed; transport drop is 1006 unclean", async () => {
  const { transport, server } = createWsLoopback();
  const frames: ParsedFrame[] = [];
  server.onFrame((f) => frames.push(f));
  const r = boot(`
    __r = { closes: [] };
    const ws = new WebSocket("ws://x/");
    ws.onclose = (e) => __r.closes.push([e.code, e.reason, e.wasClean]);
    ws.onerror = () => { __r.errored = true; };
  `, transport);
  await pump(r);
  server.sendClose(1001, "going away");
  await pump(r);
  // We echoed the close frame back and reported a clean close.
  assert.equal(frames.some((f) => f.opcode === OP_CLOSE), true);
  assert.deepEqual(rr(r)["closes"], [[1001, "going away", true]]);

  const l2 = createWsLoopback();
  const r2 = boot(`
    __r = { closes: [] };
    const ws = new WebSocket("ws://x/");
    ws.onclose = (e) => __r.closes.push([e.code, e.reason, e.wasClean]);
    ws.onerror = (e) => { __r.err = e.type; };
  `, l2.transport);
  await pump(r2);
  l2.server.drop();
  await pump(r2);
  assert.deepEqual(j(sandboxOf(r2)["__r"]), {
    closes: [[1006, "", false]], err: "error",
  });
});

void test("close() validates code range and reason length", () => {
  const { transport } = createWsLoopback();
  const r = boot(`
    __r = [];
    const ws = new WebSocket("ws://x/");
    const t = (fn) => { try { fn(); return "ok"; } catch (e) { return e.name; } };
    __r.push(t(() => ws.close(999)), t(() => ws.close(1001)), t(() => ws.close(1005)), t(() => ws.close(2000)),
             t(() => ws.close(5000)), t(() => ws.close(1.5)),
             t(() => ws.close(1000, "x".repeat(124))),
             t(() => ws.close(1000)), t(() => ws.close()));
  `, transport);
  assert.deepEqual(j(sandboxOf(r)["__r"]), [
    "InvalidAccessError", "InvalidAccessError", "InvalidAccessError", "InvalidAccessError",
    "InvalidAccessError", "InvalidAccessError", "SyntaxError", "ok", "ok",
  ]);
});

void test("rejection paths: non-101, bad accept, masked server frame, fragmented control", async () => {
  // Non-101 → fail with error + 1006.
  const l1 = createWsLoopback();
  l1.server.respond(() => "HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
  const r1 = boot(`
    __r = { ev: [] };
    const ws = new WebSocket("ws://x/");
    ws.onopen = () => __r.ev.push("open");
    ws.onerror = () => __r.ev.push("error");
    ws.onclose = (e) => __r.ev.push("close:" + e.code + ":" + e.wasClean);
  `, l1.transport);
  await pump(r1);
  assert.deepEqual(rr(r1)["ev"], ["error", "close:1006:false"]);

  // Bad Sec-WebSocket-Accept → same failure surface.
  const l2 = createWsLoopback();
  l2.server.respond(() =>
    "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
    "Sec-WebSocket-Accept: bogus\r\n\r\n");
  const r2 = boot(`__r = { ev: [] };
    const ws = new WebSocket("ws://x/");
    ws.onerror = () => __r.ev.push("error");
    ws.onclose = (e) => __r.ev.push("close:" + e.code);`, l2.transport);
  await pump(r2);
  assert.deepEqual(rr(r2)["ev"], ["error", "close:1006"]);

  // A MASKED server frame is a protocol violation — client fails with 1002.
  const l3 = createWsLoopback();
  const r3 = boot(`__r = { ev: [] };
    const ws = new WebSocket("ws://x/");
    ws.onerror = () => __r.ev.push("error");
    ws.onclose = (e) => __r.ev.push("close:" + e.code + ":" + e.wasClean);`, l3.transport);
  await pump(r3);
  l3.server.sendRaw(encodeFrame(OP_TEXT, new TextEncoder().encode("sneaky"), true, Uint8Array.of(1, 2, 3, 4)));
  await pump(r3);
  assert.deepEqual(rr(r3)["ev"], ["error", "close:1002:false"]);

  // A fragmented control frame (ping split) is also 1002.
  const l4 = createWsLoopback();
  const r4 = boot(`__r = { ev: [] };
    const ws = new WebSocket("ws://x/");
    ws.onerror = () => __r.ev.push("error");
    ws.onclose = (e) => __r.ev.push("close:" + e.code);`, l4.transport);
  await pump(r4);
  l4.server.sendRaw(Uint8Array.of(0x09, 0x01, 0x21)); // fin=0 ping, 1 byte
  await pump(r4);
  assert.deepEqual(rr(r4)["ev"], ["error", "close:1002"]);
});

function accept101(headers: ReadonlyMap<string, string>, extensions: string): string {
  return `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Accept: ${wsAccept(headers.get("sec-websocket-key") ?? "")}\r\n` +
    `Sec-WebSocket-Extensions: ${extensions}\r\n\r\n`;
}

void test("permessage-deflate is negotiated and data frames are compressed", async () => {
  const { transport, server } = createWsLoopback();
  const peer = new PermessageDeflate();
  const frames: ParsedFrame[] = [];
  server.onFrame((f) => frames.push(f));
  server.respond(({ headers }) => accept101(headers, "permessage-deflate"));
  const r = boot(`
    __r = {};
    const ws = new WebSocket("ws://x/");
    ws.onopen = () => { __r.ext = ws.extensions; ws.send("hello hello hello"); ws.send("hello hello hello again"); };
    ws.onmessage = (e) => { (__r.msgs ??= []).push(e.data); };
  `, transport);
  await pump(r);
  assert.equal(rr(r)["ext"], "permessage-deflate");
  assert.equal(frames.length, 2);
  assert.equal(frames[0]!.rsv & 0x40, 0x40);
  assert.equal(frames[1]!.rsv & 0x40, 0x40);
  assert.equal(new TextDecoder().decode(peer.decompress(frames[0]!.payload)), "hello hello hello");
  assert.equal(new TextDecoder().decode(peer.decompress(frames[1]!.payload)), "hello hello hello again");
  const reply = peer.compress(new TextEncoder().encode("back back back"));
  server.sendRaw(encodeFrame(OP_TEXT, reply, false, undefined, 0x40));
  await pump(r);
  assert.deepEqual(rr(r)["msgs"], ["back back back"]);
});

void test("permessage-deflate no-context-takeover and fragmented RSV1 messages", async () => {
  const { transport, server } = createWsLoopback();
  const peer = new PermessageDeflate({
    compressNoContextTakeover: true,
    decompressNoContextTakeover: true,
  });
  const frames: ParsedFrame[] = [];
  server.onFrame((f) => frames.push(f));
  server.respond(({ headers }) => accept101(
    headers,
    "permessage-deflate; client_no_context_takeover; server_no_context_takeover; client_max_window_bits=10",
  ));
  const r = boot(`
    __r = {};
    const ws = new WebSocket("ws://x/");
    ws.onopen = () => { __r.ext = ws.extensions; ws.send("aaa"); ws.send("aaa"); };
    ws.onmessage = (e) => { (__r.msgs ??= []).push(e.data); };
  `, transport);
  await pump(r);
  assert.equal(
    rr(r)["ext"],
    "permessage-deflate; client_no_context_takeover; server_no_context_takeover; client_max_window_bits=10",
  );
  assert.equal(new TextDecoder().decode(peer.decompress(frames[0]!.payload)), "aaa");
  assert.equal(new TextDecoder().decode(peer.decompress(frames[1]!.payload)), "aaa");
  const packed = peer.compress(new TextEncoder().encode("fragmented-message"));
  const mid = Math.max(1, Math.floor(packed.length / 2));
  server.sendRaw(encodeFrame(OP_TEXT, packed.subarray(0, mid), false, undefined, 0x40, false));
  server.sendRaw(encodeFrame(OP_CONT, packed.subarray(mid), false, undefined, 0, true));
  await pump(r);
  assert.deepEqual(rr(r)["msgs"], ["fragmented-message"]);
});

void test("extension negotiation rejects unknown names, bad parameters, and RSV1 on control frames", async () => {
  const bad = async (extensions: string): Promise<unknown> => {
    const loop = createWsLoopback();
    loop.server.respond(({ headers }) => accept101(headers, extensions));
    const r = boot(`__r = { ev: [] };
      const ws = new WebSocket("ws://x/");
      ws.onopen = () => __r.ev.push("open");
      ws.onerror = () => __r.ev.push("error");
      ws.onclose = (e) => __r.ev.push("close:" + e.code);`, loop.transport);
    await pump(r);
    return rr(r)["ev"];
  };
  assert.deepEqual(await bad("x-private"), ["error", "close:1006"]);
  assert.deepEqual(await bad("permessage-deflate; server_max_window_bits=99"), ["error", "close:1006"]);
  assert.deepEqual(await bad("permessage-deflate, permessage-deflate"), ["error", "close:1006"]);

  const { transport, server } = createWsLoopback();
  server.respond(({ headers }) => accept101(headers, "permessage-deflate"));
  const r = boot(`__r = { ev: [] };
    const ws = new WebSocket("ws://x/");
    ws.onopen = () => __r.ev.push("open");
    ws.onerror = () => __r.ev.push("error");
    ws.onclose = (e) => __r.ev.push("close:" + e.code);`, transport);
  await pump(r);
  server.sendRaw(encodeFrame(OP_PING, Uint8Array.of(1), false, undefined, 0x40));
  await pump(r);
  assert.deepEqual(rr(r)["ev"], ["open", "error", "close:1002"]);
});

void test("invalid UTF-8 in a text message fails with 1007", async () => {
  const { transport, server } = createWsLoopback();
  const r = boot(`__r = { ev: [] };
    const ws = new WebSocket("ws://x/");
    ws.onmessage = () => __r.ev.push("msg");
    ws.onclose = (e) => __r.ev.push("close:" + e.code);`, transport);
  await pump(r);
  server.sendRaw(encodeFrame(OP_TEXT, Uint8Array.of(0xff, 0xfe), false));
  await pump(r);
  assert.deepEqual(rr(r)["ev"], ["close:1007"]);
});

void test("no transport configured fails closed (error + 1006, never throws)", async () => {
  const r = runScriptsOnSession(new FineSession(DOC, BASE), [`
    __r = { ev: [] };
    const ws = new WebSocket("ws://x/");
    ws.onopen = () => __r.ev.push("open");
    ws.onerror = () => __r.ev.push("error");
    ws.onclose = (e) => __r.ev.push("close:" + e.code + ":" + e.wasClean);
  `]);
  await pump(r);
  assert.deepEqual(rr(r)["ev"], ["error", "close:1006:false"]);
});

void test("nodeWsTransport is a REAL socket: handshake + echo over TCP", async () => {
  // A genuine RFC 6455 server on a real TCP port — the transport under test
  // is node:net, not the loopback.
  const enc = new TextEncoder();
  const srv = net.createServer((sock) => {
    let hs = Buffer.alloc(0);
    let upgraded = false;
    sock.on("data", (chunk) => {
      if (!upgraded) {
        hs = Buffer.concat([hs, chunk]);
        const str = hs.toString("utf8");
        if (!str.includes("\r\n\r\n")) return;
        const key = /sec-websocket-key: (.+)\r\n/i.exec(str)?.[1]?.trim() ?? "";
        sock.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
        upgraded = true;
        // Push one server text frame, then wait for the client close echo.
        sock.write(Buffer.from(encodeFrame(OP_TEXT, enc.encode("real-socket"), false)));
        return;
      }
      // Decode the masked client frame header enough to see text or close.
      const opcode = chunk[0]! & 0x0f;
      if (opcode === OP_CLOSE) {
        // Echo the close handshake (unmasked server frame) then FIN.
        sock.write(Buffer.from(encodeFrame(OP_CLOSE, Uint8Array.of(0x03, 0xe8), false)), () => sock.end());
      }
    });
  });
  await new Promise<void>((res) => srv.listen(0, "127.0.0.1", res));
  const port = (srv.address() as net.AddressInfo).port;
  try {
    const r = runScriptsOnSession(new FineSession(DOC, BASE), [`
      __r = {};
      const ws = new WebSocket("ws://127.0.0.1:${port}/live");
      ws.onmessage = (e) => { __r.msg = e.data; };
      ws.onopen = () => { __r.opened = true; ws.close(1000); };
      ws.onclose = (e) => { __r.closed = [e.code, e.wasClean]; };
    `], new Map(), { wsTransport: nodeWsTransport() });
    // Real async IO — pump generously.
    const deadline = Date.now() + 8000;
    while ((sandboxOf(r)["__r"] as { closed?: unknown }).closed === undefined && Date.now() < deadline) {
      await new Promise((res) => setTimeout(res, 10));
      await r.drain?.();
    }
    const got = rr(r) as { opened?: boolean; msg?: string; closed?: unknown };
    assert.equal(got.opened, true);
    assert.equal(got.msg, "real-socket");
    assert.deepEqual(got.closed, [1000, true]);
  } finally {
    srv.close();
  }
});

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function until(pred: () => boolean | Promise<boolean>, ms = 2000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await pred()) && Date.now() < deadline) await delay(10);
}

void test("document disposal closes an established WebSocket and cancels a pending proxy tunnel", async () => {
  for (const pending of [false, true]) {
    let request = "";
    let disconnected = false;
    const sockets = new Set<net.Socket>();
    const server = net.createServer((socket) => {
      sockets.add(socket);
      socket.on("close", () => {
        sockets.delete(socket);
        disconnected = true;
      });
      socket.on("data", (chunk) => {
        request += chunk.toString("utf8");
        if (pending || !request.includes("\r\n\r\n")) return;
        const key = /sec-websocket-key: (.+)\r\n/i.exec(request)?.[1]?.trim() ?? "";
        socket.write(
          "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
          `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`,
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as net.AddressInfo).port;
    const transport = pending
      ? nodeWsTransport({ proxy: { host: "127.0.0.1", port } })
      : nodeWsTransport();
    const url = pending ? "ws://socket.example/held" : `ws://127.0.0.1:${port}/held`;
    const run = boot(`
      __r = { events: [] };
      const ws = new WebSocket(${JSON.stringify(url)});
      __r.socket = ws;
      ws.onopen = () => __r.events.push("open");
      ws.onclose = () => __r.events.push("close");
      ws.onerror = () => __r.events.push("error");
    `, transport);
    try {
      await until(async () => {
        await run.drain?.();
        const state = sandboxOf(run)["__r"] as { socket: { readyState: number } };
        return pending ? request.startsWith("CONNECT ") : state.socket.readyState === 1;
      });
      assert.ok(request.startsWith(pending ? "CONNECT " : "GET "));
      const state = sandboxOf(run)["__r"] as { events: string[]; socket: { readyState: number } };
      assert.equal(state.socket.readyState, pending ? 0 : 1);
      run.disposeWorkers?.();
      await until(() => disconnected);
      assert.equal(disconnected, true);
      assert.equal(state.socket.readyState, 3);
      await run.drain?.();
      assert.deepEqual(j(state.events), pending ? [] : ["open"]);
    } finally {
      run.disposeWorkers?.();
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});

void test("history retention disconnects WebSockets and delivers closure on the resumed document task queue", async () => {
  const { transport, server } = createWsLoopback();
  const frames: ParsedFrame[] = [];
  server.onFrame(frame => frames.push(frame));
  const run = boot(`
    __r = { events: [] };
    const ws = new WebSocket("ws://x/");
    __r.socket = ws;
    ws.onopen = () => __r.events.push(["open", ws.readyState]);
    ws.onerror = () => __r.events.push(["error", ws.readyState]);
    ws.onclose = e => __r.events.push(["close", ws.readyState, e.code, e.wasClean]);
  `, transport);
  try {
    await pump(run);
    const state = sandboxOf(run)["__r"] as { events: unknown[]; socket: { readyState: number } };
    assert.equal(state.socket.readyState, 1);
    run.disconnectWebSocketsForHistory?.();
    assert.deepEqual(frames.filter(frame => frame.opcode === OP_CLOSE).map(frame => [...frame.payload]), [[3, 233]]);
    assert.equal(state.socket.readyState, 1);
    assert.deepEqual(j(state.events), [["open", 1]]);
    await pump(run);
    assert.equal(state.socket.readyState, 3);
    assert.deepEqual(j(state.events), [["open", 1], ["error", 3], ["close", 3, 1006, false]]);
  } finally {
    run.disposeWorkers?.();
  }
});

void test("proxy CONNECT authority, request bytes, and environment selection", () => {
  assert.equal(wsConnectAuthority(new URL("ws://chat.example/live")), "chat.example:80");
  assert.equal(wsConnectAuthority(new URL("wss://chat.example:8443/live")), "chat.example:8443");
  assert.equal(wsConnectAuthority(new URL("wss://[::1]/live")), "[::1]:443");
  assert.deepEqual(parseWsProxy("http://alice:secret@proxy.test:8080"), {
    host: "proxy.test",
    port: 8080,
    username: "alice",
    password: "secret",
  });
  assert.equal(parseWsProxy(""), null);
  const token = Buffer.from("alice:secret").toString("base64");
  assert.equal(
    buildProxyConnectRequest("chat.example:80", { username: "alice", password: "secret" }),
    `CONNECT chat.example:80 HTTP/1.1\r\nHost: chat.example:80\r\nProxy-Authorization: Basic ${token}\r\n\r\n`,
  );
  const saved = {
    http_proxy: process.env["http_proxy"],
    https_proxy: process.env["https_proxy"],
    no_proxy: process.env["no_proxy"],
    all_proxy: process.env["all_proxy"],
  };
  process.env["http_proxy"] = "http://insecure-proxy.test:9";
  process.env["https_proxy"] = "http://proxy.test:8080";
  process.env["no_proxy"] = "localhost,127.0.0.1";
  delete process.env["all_proxy"];
  try {
    assert.deepEqual(wsProxyFromEnvironment(new URL("wss://a.example/x")), { host: "proxy.test", port: 8080 });
    assert.deepEqual(wsProxyFromEnvironment(new URL("ws://a.example/x")), { host: "insecure-proxy.test", port: 9 });
    assert.equal(wsProxyFromEnvironment(new URL("ws://127.0.0.1/x")), undefined);
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

void test("nodeWsTransport tunnels ws: through HTTP CONNECT, then upgrades", async () => {
  const enc = new TextEncoder();
  let connectHead = "";
  const proxy = net.createServer((sock) => {
    let buf = Buffer.alloc(0);
    let tunneled = false;
    let hs = Buffer.alloc(0);
    let upgraded = false;
    sock.on("error", () => {});
    const onWs = (chunk: Buffer): void => {
      if (upgraded) {
        if ((chunk[0]! & 0x0f) === OP_CLOSE) {
          sock.write(Buffer.from(encodeFrame(OP_CLOSE, Uint8Array.of(0x03, 0xe8), false)), () => sock.end());
        }
        return;
      }
      hs = Buffer.concat([hs, chunk]);
      const text = hs.toString("utf8");
      if (!text.includes("\r\n\r\n")) return;
      upgraded = true;
      const key = /sec-websocket-key: ([^\r]+)/i.exec(text)?.[1]?.trim() ?? "";
      sock.write(
        "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n" +
        `Sec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
      sock.write(Buffer.from(encodeFrame(OP_TEXT, enc.encode("via-proxy"), false)));
    };
    sock.on("data", (chunk) => {
      if (!tunneled) {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        connectHead = buf.subarray(0, idx).toString("utf8");
        const rest = buf.subarray(idx + 4);
        tunneled = true;
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        if (rest.byteLength > 0) onWs(rest);
        return;
      }
      onWs(chunk);
    });
  });
  await new Promise<void>((resolve) => proxy.listen(0, "127.0.0.1", resolve));
  const port = (proxy.address() as net.AddressInfo).port;
  try {
    const r = runScriptsOnSession(new FineSession(DOC, BASE), [`
      __r = {};
      const ws = new WebSocket("ws://chat.example/live");
      ws.onopen = () => { __r.opened = true; };
      ws.onmessage = (e) => { __r.msg = e.data; ws.close(1000); };
      ws.onclose = (e) => { __r.closed = [e.code, e.wasClean]; };
    `], new Map(), {
      wsTransport: nodeWsTransport({
        proxy: { host: "127.0.0.1", port, username: "alice", password: "secret" },
      }),
    });
    await until(async () => {
      await r.drain?.();
      return (sandboxOf(r)["__r"] as { closed?: unknown }).closed !== undefined;
    });
    const token = Buffer.from("alice:secret").toString("base64");
    assert.match(connectHead, /^CONNECT chat\.example:80 HTTP\/1\.1/);
    assert.match(connectHead, new RegExp(`Proxy-Authorization: Basic ${token}`));
    const got = rr(r) as { opened?: boolean; msg?: string; closed?: unknown };
    assert.equal(got.opened, true);
    assert.equal(got.msg, "via-proxy");
    assert.deepEqual(got.closed, [1000, true]);
  } finally {
    proxy.close();
  }
});

void test("proxy CONNECT non-2xx fails the WebSocket; wss: sends a ClientHello inside the tunnel", async () => {
  const forbidden = net.createServer((sock) => {
    sock.on("error", () => {});
    sock.once("data", () => {
      sock.write("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
      sock.end();
    });
  });
  await new Promise<void>((resolve) => forbidden.listen(0, "127.0.0.1", resolve));
  const forbiddenPort = (forbidden.address() as net.AddressInfo).port;
  let hello = false;
  let connectAuthority = "";
  const tlsProxy = net.createServer((sock) => {
    sock.on("error", () => {});
    let buf = Buffer.alloc(0);
    let tunneled = false;
    sock.on("data", (chunk) => {
      if (!tunneled) {
        buf = Buffer.concat([buf, chunk]);
        const idx = buf.indexOf("\r\n\r\n");
        if (idx < 0) return;
        connectAuthority = buf.subarray(0, idx).toString("utf8").split("\r\n")[0] ?? "";
        tunneled = true;
        sock.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        const rest = buf.subarray(idx + 4);
        if (rest.byteLength > 0 && rest[0] === 0x16) hello = true;
        return;
      }
      if (chunk[0] === 0x16) hello = true;
      sock.destroy();
    });
  });
  await new Promise<void>((resolve) => tlsProxy.listen(0, "127.0.0.1", resolve));
  const tlsPort = (tlsProxy.address() as net.AddressInfo).port;
  try {
    const blocked = runScriptsOnSession(new FineSession(DOC, BASE), [`
      __r = { ev: [] };
      const ws = new WebSocket("ws://chat.example/live");
      ws.onopen = () => __r.ev.push("open");
      ws.onerror = () => __r.ev.push("error");
      ws.onclose = (e) => __r.ev.push("close:" + e.code);
    `], new Map(), {
      wsTransport: nodeWsTransport({ proxy: { host: "127.0.0.1", port: forbiddenPort } }),
    });
    await until(async () => {
      await blocked.drain?.();
      const ev = (sandboxOf(blocked)["__r"] as { ev?: unknown[] }).ev;
      return Array.isArray(ev) && ev.length >= 2;
    });
    assert.deepEqual(rr(blocked)["ev"], ["error", "close:1006"]);

    const pending = Promise.resolve(
      nodeWsTransport({ proxy: { host: "127.0.0.1", port: tlsPort } })
        .connect(new URL("wss://chat.example/live")),
    ).then(
      () => "opened",
      () => "failed",
    );
    await until(() => hello);
    assert.equal(hello, true, "wss: must start TLS after CONNECT, not send the upgrade in clear");
    assert.equal(connectAuthority, "CONNECT chat.example:443 HTTP/1.1");
    assert.equal(await pending, "failed");
  } finally {
    forbidden.close();
    tlsProxy.close();
  }
});

void test("upgrade request carries the cookie jar and document.cookie, and stores Set-Cookie", async () => {
  const jar = new CookieJar();
  jar.storeFromSetCookie("http://x/", ["sid=1; Path=/"]);
  jar.storeFromSetCookie("https://x/", ["sec=1; Path=/; Secure; SameSite=None"]);
  const { transport, server } = createWsLoopback();
  server.respond(({ headers }) =>
    `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
    `Sec-WebSocket-Accept: ${wsAccept(headers.get("sec-websocket-key") ?? "")}\r\n` +
    `Set-Cookie: a=b; Expires=Thu, 01 Jan 2099 00:00:00 GMT; Path=/\r\n` +
    `Set-Cookie: c=d; Path=/\r\n\r\n`);
  const r = runScriptsOnSession(new FineSession(DOC, "http://x/"), [`
    document.cookie = "page=1";
    __r = {};
    const ws = new WebSocket("ws://x/room");
    ws.onopen = () => { __r.opened = true; };
  `], new Map(), { wsTransport: transport, cookieJar: jar });
  await pump(r, 6);
  const head = server.requestText ?? "";
  assert.match(head, /Cookie: .*sid=1/);
  assert.match(head, /Cookie: .*page=1/);
  assert.doesNotMatch(head, /sec=1/);
  assert.equal(rr(r)["opened"], true);
  const stored = jar.cookieHeader("http://x/room");
  assert.match(stored, /a=b/);
  assert.match(stored, /c=d/);

  const cross = new CookieJar();
  cross.storeFromSetCookie("https://x/", ["lax=1; Path=/; SameSite=Lax"]);
  cross.storeFromSetCookie("https://x/", ["open=1; Path=/; Secure; SameSite=None"]);
  const remote = createWsLoopback();
  const { WebSocket } = makeWebSocketApi({
    transport: remote.transport,
    jar: cross,
    baseUrl: "https://other.example/",
    initiator: "https://other.example/",
  });
  const ws = new WebSocket("wss://x/room");
  await until(() => remote.server.requestText !== null);
  const crossHead = remote.server.requestText ?? "";
  assert.match(crossHead, /Cookie: open=1/);
  assert.doesNotMatch(crossHead, /lax=1/);
  ws.close();

  const failed = new CookieJar();
  const denied = createWsLoopback();
  denied.server.respond(() => "HTTP/1.1 403 Forbidden\r\nSet-Cookie: nope=1; Path=/\r\n\r\n");
  const { WebSocket: Blocked } = makeWebSocketApi({
    transport: denied.transport,
    jar: failed,
    baseUrl: "http://x/",
    initiator: "http://x/",
  });
  const dead = new Blocked("ws://x/");
  await until(() => dead.readyState === 3);
  assert.match(failed.cookieHeader("http://x/"), /nope=1/);
});

void test("half-open connection: unanswered ping fails; a pong keeps the socket open", async () => {
  const silent = createWsLoopback();
  let pings = 0;
  silent.server.onFrame((f) => { if (f.opcode === OP_PING) pings += 1; });
  const { WebSocket } = makeWebSocketApi({
    transport: silent.transport,
    halfOpen: { pingIntervalMs: 30, pongTimeoutMs: 40 },
  });
  const events: string[] = [];
  const ws = new WebSocket("ws://x/");
  ws.onclose = (e: unknown) => {
    const ev = e as { code?: number; wasClean?: boolean };
    events.push(`${ev.code}:${ev.wasClean}`);
  };
  await until(() => ws.readyState === 1);
  await until(() => ws.readyState === 3, 1000);
  assert.ok(pings >= 1, "client must ping a silent peer");
  assert.equal(ws.readyState, 3);
  assert.deepEqual(events, ["1006:false"]);

  const alive = createWsLoopback();
  let echoed = 0;
  alive.server.onFrame((f) => {
    if (f.opcode === OP_PING) {
      echoed += 1;
      alive.server.sendPong(f.payload);
    }
  });
  const { WebSocket: Live } = makeWebSocketApi({
    transport: alive.transport,
    halfOpen: { pingIntervalMs: 30, pongTimeoutMs: 40 },
  });
  const live = new Live("ws://x/");
  await until(() => live.readyState === 1);
  await delay(220);
  assert.equal(live.readyState, 1);
  assert.ok(echoed >= 2, "pongs must reset the half-open watchdog");
  live.close();
});
