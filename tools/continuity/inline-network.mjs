import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { setTimeout as pause } from "node:timers/promises";
import { networkProcessId } from "../../packages/app/dist/renderer-process.js";
import { WebContentClient } from "../../packages/app/dist/webcontent-client.js";

const requests = [];
const server = createServer((req, res) => {
  requests.push(req.url);
  res.setHeader("Cache-Control", "no-store");
  if (req.url === "/value") return res.end("resumed");
  res.setHeader("Content-Type", "text/html");
  res.end(`<!doctype html><title>ready</title><button>read</button>
    <script>let n = 7; document.addEventListener("click", () => {
      fetch("/value").then(r => r.text()).then(v => document.title = v + n);
    })</script>`);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const client = new WebContentClient(undefined, undefined, undefined, undefined, true);
const viewport = { width: 480, height: 360, devicePixelRatio: 1 };
try {
  const page = await client.navigate("http://127.0.0.1:" + server.address().port + "/", viewport, { keepAlive: true });
  assert.equal(page.nav.title, "ready");
  const renderer = client.rendererPid;
  assert(renderer);
  for (let i = 0; i < 50 && networkProcessId(); i++) await pause(10);
  assert.equal(networkProcessId(), undefined);
  let title = (await client.click(15, 15, viewport)).nav.title;
  for (let i = 0; i < 60 && title !== "resumed7"; i++) {
    await pause(25);
    title = (await client.pump(1, { settleMs: 20 })).nav.title;
  }
  assert.equal(title, "resumed7");
  assert.equal(client.rendererPid, renderer);
  assert(networkProcessId());
  assert.deepEqual(requests, ["/", "/value"]);
  console.log("Idle network released and reconnected with the same document");
} finally {
  await client.terminate();
  server.closeAllConnections();
  server.close();
}
