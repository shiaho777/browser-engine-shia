import assert from "node:assert/strict";
import { brotliCompressSync, deflateRawSync, gzipSync } from "node:zlib";
import { HttpStreamPool } from "./http-stream.js";
import { createServer } from "node:http";
import { once } from "node:events";
import { test } from "node:test";
import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import { createNetworkWirePort, NetworkWireScope, withNetworkWirePort } from "./network-wire.js";

void test("separate renderer owners reuse a network thread with separate connection pools", async () => {
  const connections = new Set<number | undefined>();
  const server = createServer((req, res) => {
    connections.add(req.socket.remotePort);
    res.writeHead(200, { "content-type": "text/plain", "cache-control": "no-store" }).end("received");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}/`;
  const workers: Worker[] = [];
  try {
    const results = await Promise.all(Array.from({ length: 2 }, async () => {
      const networkPort = createNetworkWirePort();
      const worker = new Worker(`
        const { workerData, parentPort } = require("node:worker_threads");
        (async () => {
          const { bindNetworkWirePort, NetworkWireScope } = await import(workerData.module);
          bindNetworkWirePort(workerData.networkPort);
          const scope = new NetworkWireScope(5000, true);
          const head = await scope.request("http1", new URL(workerData.url), "GET", {}, undefined,
            { addressSpace: "local", addresses: [] }, false);
          if (!head) throw new Error("No response");
          const chunks = [];
          for await (const chunk of head.chunks) chunks.push(chunk);
          parentPort.postMessage({ thread: head.threadId, body: Buffer.concat(chunks).toString() });
        })().catch(error => { throw error; });
      `, {
        eval: true,
        workerData: { networkPort, url, module: new URL("./network-wire.js", import.meta.url).href },
        transferList: [networkPort],
      });
      workers.push(worker);
      const [result] = await once(worker, "message") as [{ thread: number; body: string }];
      return result;
    }));
    assert.equal(results[0]?.body, "received");
    assert.equal(results[1]?.body, "received");
    assert.equal(results[0]?.thread, results[1]?.thread);
    assert.ok((results[0]?.thread ?? 0) > 0);
    assert.equal(connections.size, 2);
  } finally {
    await Promise.all(workers.map(worker => worker.terminate()));
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

void test("wire stream terminal delivery retains the complete body across concurrent requests", async () => {
  const body = Buffer.alloc(198420);
  for (let i = 0; i < body.length; i += 1) body[i] = i % 251;
  const server = createServer((req, res) => {
    const data = req.url === "/large" ? body : Buffer.from("small");
    res.writeHead(200, { "content-length": data.length, "connection": "close" }).end(data);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address === "object");
  const origin = `http://127.0.0.1:${address.port}`;
  try {
    for (let round = 0; round < 16; round += 1) {
      const scope = new NetworkWireScope(5000, true);
      try {
        const results = await Promise.all(["/large", "/small"].map(async (path) => {
          const head = await scope.request("http1", new URL(path, origin), "GET", {}, undefined,
            { addressSpace: "local", addresses: [] }, false);
          assert.ok(head);
          const chunks: Uint8Array[] = [];
          for await (const chunk of head.chunks) chunks.push(chunk);
          return Buffer.concat(chunks);
        }));
        assert.deepEqual(results, [body, Buffer.from("small")]);
      } finally {
        scope.close();
      }
    }
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

void test("grouped network lookups keep their original broker and closing one owner interrupts only its own requests", async t => {
  const channels = [new MessageChannel(), new MessageChannel()];
  const scopes = channels.map(({ port1 }) => withNetworkWirePort(port1, () => new NetworkWireScope(2000, false)));
  t.after(() => {
    for (const scope of scopes) scope.close();
    for (const { port1, port2 } of channels) { port1.close(); port2.close(); }
  });
  const requests = channels.map(({ port2 }) => once(port2, "message"));
  const url = new URL("https://example.org/path");
  const cancelled = assert.rejects(scopes[0]!.resolve(url), /interrupted/);
  const live = scopes[1]!.resolve(url);
  const messages = await Promise.all(requests) as [{ port: MessagePort; url: string }][];
  assert.deepEqual(messages.map(([m]) => m.url), [url.origin, url.origin]);
  scopes[0]!.close();
  await cancelled;
  const peer = { addressSpace: "public", addresses: [] };
  messages[1]![0].port.postMessage({ peer });
  assert.deepEqual(await live, peer);
  for (const [message] of messages) message.port.close();
});

void test("streamed HTTP pins connections, preserves cookies and decodes layered bodies", async t => {
  const pool = new HttpStreamPool();
  const server = createServer((req, res) => {
    const raw = req.url === "/raw";
    res.writeHead(200, {
      "content-encoding": raw ? "deflate" : "gzip, br",
      "set-cookie": ["a=1", "b=2"],
      "x-mode": req.headers["sec-fetch-mode"] ?? "",
    });
    if (req.url === "/pause") res.flushHeaders();
    else res.end(raw ? deflateRawSync("text") : brotliCompressSync(gzipSync("text")));
  });
  t.after(() => {
    pool.close();
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const peer = { addressSpace: "local", addresses: [{ address: "127.0.0.1", family: 4 }] } as const;
  const controller = new AbortController();
  const open = (path: string, method = "GET") => pool.open(new URL(path, `http://pinned.invalid:${address.port}/`),
    method, { "sec-fetch-mode": "navigate" }, peer, controller.signal, 3000);
  assert.equal(open("http://pinned.invalid:25/"), undefined);
  assert.equal(open("/", "POST"), undefined);
  for (const [path, method] of [["/", "GET"], ["/raw", "GET"], ["/", "HEAD"]] as const) {
    const head = await open(path, method);
    assert.ok(head);
    assert.deepEqual(head.setCookies, ["a=1", "b=2"]);
    assert.equal(head.headers["x-mode"], "navigate");
    const chunks = [];
    for await (const chunk of head.chunks) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), method === "HEAD" ? "" : "text");
    head.cancel();
  }
  const paused = await open("/pause");
  assert.ok(paused);
  const read = paused.chunks[Symbol.asyncIterator]().next();
  controller.abort();
  await assert.rejects(read);
});
