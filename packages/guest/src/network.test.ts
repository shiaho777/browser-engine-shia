import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";

import { createBrowserNetworkStack, nodeFetchNetworkStack, responseBlocks } from "./network.js";

type HeaderBag = Record<string, string>;

async function captureRequest(req: {
  url: string;
  destination?: string;
  mode?: string;
  headers?: HeaderBag;
}): Promise<{ url: string | undefined; headers: HeaderBag }> {
  let captured: { url: string | undefined; headers: HeaderBag } = { url: undefined, headers: {} };
  const origFetch = globalThis.fetch;
  globalThis.fetch = ((input: string, init?: { headers?: HeaderBag }) => {
    captured = { url: input, headers: { ...(init?.headers ?? {}) } };
    return Promise.resolve(new Response("<html></html>", { status: 200 }));
  }) as typeof fetch;
  try {
    await nodeFetchNetworkStack.request(req);
    return captured;
  } finally {
    globalThis.fetch = origFetch;
  }
}

void test("curl header dumps drop the proxy CONNECT prelude", () => {
  const raw =
    "HTTP/1.1 200 Connection established\r\n\r\n" +
    "HTTP/2 301 \r\nserver: Tengine\r\nlocation: https://www.example.test/\r\n\r\n";
  const blocks = responseBlocks(raw);
  assert.equal(blocks.length, 1);
  assert.match(blocks[0] ?? "", /^HTTP\/2 301/);
  assert.match(blocks[0] ?? "", /location: https:\/\/www\.example\.test\//);
});

void test("curl streaming waits for final headers and rejects an incomplete body without replaying the POST", async (t) => {
  if (spawnSync("curl", ["--version"]).status !== 0) {
    t.skip("curl is unavailable");
    return;
  }
  const requests: { method: string | undefined; url: string | undefined }[] = [];
  const server = createServer((req, res) => {
    requests.push({ method: req.method, url: req.url });
    res.writeEarlyHints({ link: "</style.css>; rel=preload; as=style" });
    setTimeout(() => {
      res.writeHead(200, { "content-length": "12" });
      res.write("short", () => res.socket?.end());
    }, 50);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
  }));
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const original = process.env["BROWSER_ENGINE_USE_CURL"];
  process.env["BROWSER_ENGINE_USE_CURL"] = "1";
  try {
    const network = createBrowserNetworkStack();
    const response = await network.requestStream({
      url: `http://127.0.0.1:${address.port}/submit?context[ts]=1`,
      method: "POST",
    });
    assert.equal(response.status, 200);
    await assert.rejects(response.collect(), /network:curl exited 18 mid-body/);
    await assert.rejects(network.request({
      url: `http://127.0.0.1:${address.port}/buffered`,
      method: "POST",
    }), /network:curl exited 18/);
    assert.deepEqual(requests, [
      { method: "POST", url: "/submit?context[ts]=1" },
      { method: "POST", url: "/buffered" },
    ]);
  } finally {
    if (original === undefined) delete process.env["BROWSER_ENGINE_USE_CURL"];
    else process.env["BROWSER_ENGINE_USE_CURL"] = original;
  }
});

void test("default local HTTP bounds and reuses connections for buffered and streamed responses", async (t) => {
  const connections = new Set<IncomingMessage["socket"]>();
  const requests: string[] = [];
  const server = createServer((req, res) => {
    connections.add(req.socket);
    requests.push(req.url ?? "");
    res.writeHead(200, { "cache-control": "no-store", "content-length": "4" }).end("page");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const original = process.env["BROWSER_ENGINE_USE_CURL"];
  delete process.env["BROWSER_ENGINE_USE_CURL"];
  try {
    const network = createBrowserNetworkStack();
    const read = async (index: number): Promise<void> => {
      const url: string = `http://127.0.0.1:${address.port}/${index}`;
      const body: Uint8Array = index % 2 === 0
        ? (await network.request({ url })).body
        : await (await network.requestStream({ url })).collect();
      assert.equal(Buffer.from(body).toString(), "page");
    };
    await Promise.all(Array.from({ length: 16 }, (_, index) => read(index)));
    await Promise.all(Array.from({ length: 16 }, (_, index) => read(index + 16)));
    assert.deepEqual(requests.map(url => Number(url.slice(1))).sort((a, b) => a - b),
      Array.from({ length: 32 }, (_, index) => index));
    assert.ok(connections.size <= 6, `opened ${connections.size} sockets for one origin`);
  } finally {
    if (original !== undefined) process.env["BROWSER_ENGINE_USE_CURL"] = original;
  }
});

void test("cancelling local HTTP releases an active body reader", { timeout: 3000 }, async (t) => {
  let responseClosed = (): void => {};
  const closed = new Promise<void>((resolve) => { responseClosed = resolve; });
  const server = createServer((_req, res) => {
    res.once("close", responseClosed);
    res.writeHead(200, { "content-length": "8" });
    res.write("part");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const original = process.env["BROWSER_ENGINE_USE_CURL"];
  process.env["BROWSER_ENGINE_USE_CURL"] = "0";
  try {
    const network = createBrowserNetworkStack();
    const response = await network.requestStream({ url: `http://127.0.0.1:${address.port}/held` });
    const iterator = response.bodyStream[Symbol.asyncIterator]();
    const first = await iterator.next();
    assert.equal(Buffer.from(first.value as Uint8Array).toString(), "part");
    const pending = iterator.next();
    assert.ok(typeof response.cancel === "function");
    response.cancel();
    assert.equal((await pending).done, true);
    await closed;
    assert.equal(network.events.length, 0);
  } finally {
    if (original === undefined) delete process.env["BROWSER_ENGINE_USE_CURL"];
    else process.env["BROWSER_ENGINE_USE_CURL"] = original;
  }
});

void test("disposing one network owner releases its active response and connection pool", { timeout: 6000 }, async () => {
  let noteClosed = (): void => {};
  const closed = new Promise<void>(resolve => { noteClosed = resolve; });
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(req.url ?? "");
    if (req.url === "/held") {
      res.once("close", noteClosed);
      res.writeHead(200, { "content-length": "8" });
      res.write("part");
      return;
    }
    res.writeHead(200, { "cache-control": "no-store", "content-length": "2" }).end("ok");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;
  const first = createBrowserNetworkStack();
  const second = createBrowserNetworkStack();
  try {
    const response = await first.requestStream({ url: origin + "/held" });
    const iterator = response.bodyStream[Symbol.asyncIterator]();
    assert.equal(Buffer.from((await iterator.next()).value as Uint8Array).toString(), "part");
    const pending = assert.rejects(iterator.next(), /Network stack disposed/);
    assert.equal(Buffer.from((await second.request({ url: origin + "/before" })).body).toString(), "ok");
    first.dispose?.();
    await Promise.all([pending, closed]);
    await assert.rejects(first.request({ url: origin + "/blocked" }), /Network stack disposed/);
    assert.equal(Buffer.from((await second.request({ url: origin + "/after" })).body).toString(), "ok");
    assert.deepEqual(requests, ["/held", "/before", "/after"]);
    assert.equal(first.events.length, 0);
  } finally {
    first.dispose?.();
    second.dispose?.();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

void test("raw stack requests carry UA, Accept, and Fetch Metadata defaults", async () => {
  const { headers } = await captureRequest({ url: "https://example.test/x" });
  assert.match(headers["user-agent"] ?? "", /Chrome/);
  assert.ok(headers["sec-ch-ua"] !== undefined, "UA-CH hint present");
  assert.equal(headers["sec-fetch-dest"], "empty");
  assert.equal(headers["sec-fetch-mode"], "cors");
  assert.ok(headers["sec-fetch-site"] !== undefined);
  assert.ok((headers["accept"] ?? "").length > 0);
});

void test("navigations get sec-fetch-dest document + sec-fetch-user ?1", async () => {
  const { headers } = await captureRequest({
    url: "https://example.test/",
    destination: "document",
    mode: "navigate",
  });
  assert.equal(headers["sec-fetch-dest"], "document");
  assert.equal(headers["sec-fetch-mode"], "navigate");
  assert.equal(headers["sec-fetch-user"], "?1");
  assert.equal(headers["upgrade-insecure-requests"], "1");
});

void test("explicit request headers win over defaults", async () => {
  const { headers } = await captureRequest({
    url: "https://example.test/x",
    headers: { "x-requested-with": "fetch" },
  });
  assert.equal(headers["x-requested-with"], "fetch");
  assert.ok(headers["user-agent"] !== undefined, "defaults still present");
});
