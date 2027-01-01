import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import type { Duplex } from "node:stream";
import { getBoundingClientRect } from "@browser-engine/layout";
import { wsAccept } from "@browser-engine/guest";
import { TabSession } from "./tab-session.js";

async function listen(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
  upgrade?: (req: IncomingMessage, socket: Duplex) => void,
) {
  const server = createServer(handler);
  const upgraded = new Set<Duplex>();
  if (upgrade !== undefined) server.on("upgrade", (req, socket) => {
    upgraded.add(socket);
    socket.once("close", () => { upgraded.delete(socket); });
    upgrade(req, socket);
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  return {
    port: address.port,
    close: () => new Promise<void>((resolve) => {
      for (const socket of upgraded) socket.destroy();
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

void test("a secure document classified as public negotiates PNA on each real local HTTP route", async () => {
  const requests: { path: string; method: string; privateRequest: string | undefined }[] = [];
  let source = "";
  const api = await listen((req, res) => {
    const path = req.url ?? "/";
    requests.push({ path, method: req.method ?? "", privateRequest: req.headers["access-control-request-private-network"] as string | undefined });
    res.setHeader("Access-Control-Allow-Origin", source);
    res.setHeader("Cache-Control", "no-store");
    if (req.method === "OPTIONS") {
      if (path !== "/denied" && path !== "/socket-denied") res.setHeader("Access-Control-Allow-Private-Network", "true");
      if (path.startsWith("/socket-")) res.setHeader("Access-Control-Allow-Credentials", "true");
      if (path === "/write") {
        res.setHeader("Access-Control-Allow-Methods", "PUT");
        res.setHeader("Access-Control-Allow-Headers", "x-revision");
      }
      res.writeHead(204).end();
      return;
    }
    if (path === "/redirect") {
      res.writeHead(302, { Location: "/denied" }).end();
      return;
    }
    res.end(path.slice(1));
  }, (req, socket) => {
    requests.push({ path: req.url ?? "/", method: "UPGRADE", privateRequest: undefined });
    const key = req.headers["sec-websocket-key"];
    assert.ok(typeof key === "string");
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${wsAccept(key)}\r\n\r\n`);
    socket.once("data", () => socket.end(Buffer.from([0x88, 0x02, 0x03, 0xe8])));
  });
  const site = await listen((req, res) => {
    const target = `http://device.localhost:${api.port}`;
    if (req.url === "/worker.js") {
      if (req.method === "OPTIONS") {
        res.writeHead(204, { "Access-Control-Allow-Origin": source, "Access-Control-Allow-Private-Network": "true" }).end();
      } else {
        res.writeHead(200, { "Content-Type": "application/javascript" }).end(`
          fetch('${target}/denied').then(() => postMessage('ran'), error => postMessage(error.name));
        `);
      }
      return;
    }
    res.writeHead(200, { "Content-Type": "text/html", "Content-Security-Policy": "treat-as-public-address" }).end(`
      <!doctype html><title>waiting</title><script>
      const issues = [];
      const text = (url, init) => fetch(url, init).then(r => r.text(), e => { issues.push(e.message); return e.name; });
      const socketResult = path => new Promise(resolve => {
        const ws = new WebSocket('ws://device.localhost:${api.port}' + path);
        ws.onerror = () => resolve('socket-blocked');
        ws.onopen = () => { ws.close(); resolve('socket-open'); };
      });
      const workerResult = new Promise(resolve => {
        const worker = new Worker('/worker.js');
        worker.onerror = () => resolve('worker-error');
        worker.onmessage = e => { worker.terminate(); resolve(e.data); };
      });
      Promise.all([
        text('${target}/allowed'), text('${target}/denied'),
        text('${target}/write', { method: 'PUT', headers: {'x-revision':'2'} }), text('${target}/redirect'),
        socketResult('/socket-denied'), socketResult('/socket-allowed'), workerResult, text('${target}/opaque', { mode: 'no-cors' })
      ]).then(results => { window.issues = JSON.stringify(issues); document.title = results.join(','); });
      </script><a id="private-link" href="${target}/denied">Device</a>`);
  });
  source = `http://client.localhost:${site.port}`;
  const tab = new TabSession();
  try {
    await tab.navigate(`${source}/`);
    for (let i = 0; i < 100 && tab.title === "waiting"; i += 1) {
      await delay(20);
      await tab.pump(1);
    }
    assert.equal(tab.page?.addressSpace, "public");
    assert.equal(tab.title, "allowed,TypeError,write,TypeError,socket-blocked,socket-open,TypeError,", `${String(tab.context.globals?.["issues"])} ${JSON.stringify(requests)}`);
    assert.deepEqual(requests.filter((r) => r.method !== "OPTIONS").map((r) => [r.method, r.path]).sort(), [
      ["GET", "/allowed"], ["GET", "/opaque"], ["GET", "/redirect"], ["PUT", "/write"], ["UPGRADE", "/socket-allowed"],
    ]);
    assert.ok(requests.filter((r) => r.method === "OPTIONS").every((r) => r.privateRequest === "true"));
    assert.equal(requests.filter((r) => r.path === "/denied" && r.method === "OPTIONS").length, 3);
    assert.equal(requests.filter((r) => r.path === "/socket-denied" && r.method === "OPTIONS").length, 1);
    const page = tab.page;
    assert.ok(page);
    const link = [...page.dom.nodes.values()].find((node) => node.attrs?.get("id") === "private-link")!;
    const rect = getBoundingClientRect(page.fragmentTree, link.id);
    await tab.clickAt(rect.x + rect.width / 2, rect.y + rect.height / 2);
    assert.equal(requests.filter((r) => r.path === "/denied" && r.method === "OPTIONS").length, 4);
    assert.equal(requests.filter((r) => r.path === "/denied" && r.method === "GET").length, 0);
    await tab.navigate(`http://device.localhost:${api.port}/denied`);
    assert.equal(requests.filter((r) => r.path === "/denied" && r.method === "GET").length, 1);
  } finally {
    tab.dispose();
    await site.close();
    await api.close();
  }
});
