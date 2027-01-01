import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { videoRingLayout as L } from "@browser-engine/ir";
import { CacheDirectory, readVideoFrame, setVideoFrameClock } from "@browser-engine/cli";
import { RendererChannel } from "./renderer-channel.js";
import { RendererVideo } from "./renderer-video.js";
import { rendererMemoryPath } from "./renderer-memory.js";
import { sandboxCommand } from "./renderer-sandbox.js";
import { RendererHistory } from "./renderer-navigation.js";
import { WebContentClient } from "./webcontent-client.js";
import type { MediaOutputUpdate } from "./media-scene.js";

void test("renderer sandbox restricts files and execution", () => {
  const base = mkdtempSync(join(tmpdir(), "shia-boundary-"));
  try {
    const inside = join(base, "inside");
    const outside = join(base, "sentinel");
    mkdirSync(inside);
    writeFileSync(outside, "private");
    const origin = "https://a.example.test";
    const caches = join(base, "service-worker-caches");
    const own = join(CacheDirectory.originPath(caches, origin), "entry");
    const other = CacheDirectory.originPath(caches, "https://b.example.test");
    mkdirSync(other, { recursive: true });
    writeFileSync(join(other, "entry"), "private");
    const { command, args, options } = sandboxCommand(inside, base, origin);
    const code = `
      const fs = require("node:fs");
      const assert = require("node:assert/strict");
      if (process.env.NODE_COMPILE_CACHE) {
        const stamp = require("node:path").join(process.env.NODE_COMPILE_CACHE, process.version + "-" + process.arch + ".ready");
        assert.equal(fs.readFileSync(stamp, "utf8"), process.version);
        assert.throws(() => fs.openSync(stamp, "r+"), /EPERM|EACCES|EROFS/);
      }
      if (fs.existsSync(process.argv[4])) {
        const memory = require(process.argv[4]);
        memory.background(true);
        memory.trim();
        memory.background(false);
      }
      if (process.platform === "darwin") {
        const socket = require("node:net").connect(443, "192.0.2.1");
        socket.on("error", error => assert.match(error.code, /EPERM|EACCES/));
        socket.on("connect", () => assert.fail("Unexpected direct network access"));
      }
      if (process.platform === "linux") {
        const transport = process.env.SHIA_MEDIA_TRANSPORT;
        assert.match(transport, /^(private|file)$/);
        const targets = transport === "file" ? ["::1", "127.0.0.1"] : ["::1", "192.0.2.1"];
        for (const target of targets) {
          const socket = require("node:net").connect(443, target);
          socket.on("error", error => assert.match(error.code, /EPERM|EACCES|ENETUNREACH|EHOSTUNREACH/));
          socket.on("connect", () => assert.fail("Unexpected direct network access"));
          socket.setTimeout(2000, () => assert.fail("Unrestricted socket timeout"));
        }
      }
      fs.writeFileSync("ok", "allowed");
      fs.writeFileSync(process.argv[2], "allowed");
      assert.equal(fs.readFileSync(process.argv[2], "utf8"), "allowed");
      assert.throws(() => fs.readFileSync(process.argv[3]), /EPERM|EACCES/);
      assert.throws(() => fs.writeFileSync(process.argv[3], "blocked"), /EPERM|EACCES/);
      assert.throws(() => fs.readFileSync(process.argv[1]), /EPERM|EACCES/);
      assert.throws(() => fs.writeFileSync(process.argv[1], "blocked"), /EPERM|EACCES/);
      assert.match(require("node:child_process").spawnSync("/bin/sh", ["-c","exit 0"]).error.code, /EPERM|EACCES/);
    `;
    const result = spawnSync(command, [...args.slice(0, -1), "-e", code, outside, own, join(other, "entry"), rendererMemoryPath], { ...options, encoding: "utf8", timeout: 8000 });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(readFileSync(outside, "utf8"), "private");
    assert.equal(readFileSync(join(inside, "ok"), "utf8"), "allowed");
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

void test("video relay transports frames and reports consumption", async (t) => {
  const buffer = new SharedArrayBuffer(L.HEADER_BYTES + 16);
  const header = new Int32Array(buffer, 0, L.HEADER_FIELDS);
  const input = { kind: "media-output", url: "about:blank", audio: [], presentation: {
    ring: { streamId: "sample", width: 2, height: 1, slots: 2, history: 0, frameRate: 24, start: 0, buffer },
  } } as unknown as MediaOutputUpdate;
  const left: RendererChannel = new RendererChannel(false, packet => right.receive(packet, value => consumer.accept(value)));
  const right: RendererChannel = new RendererChannel(true, packet => left.receive(packet, value => producer.accept(value)));
  const producer = new RendererVideo(true, frame => left.post(frame));
  const consumer = new RendererVideo(false, frame => right.post(frame));
  t.after(() => { producer.close(); consumer.close(); left.close(); right.close(); });
  const output = consumer.update(producer.update(input)).presentation!.ring;
  assert.notEqual(output.buffer, buffer);
  new Uint8Array(buffer, L.HEADER_BYTES, 8).fill(27);
  Atomics.store(header, L.WRITE, 1);
  for (let n = 0; n < 50 && !Atomics.load(header, L.READ); n++) {
    await delay(10);
    const frame = readVideoFrame(output, 0);
    if (frame) assert.deepEqual(frame.pixels, new Uint8Array(8).fill(27));
  }
  assert.equal(Atomics.load(header, L.READ), 1);
  setVideoFrameClock(input.presentation!.ring, 2 / 24);
  new Uint8Array(buffer, L.HEADER_BYTES + 8, 8).fill(51);
  new Uint8Array(buffer, L.HEADER_BYTES, 8).fill(79);
  Atomics.store(header, L.WRITE, 3);
  Atomics.notify(header, L.WRITE);
  const received = new Int32Array(output.buffer, 0, L.HEADER_FIELDS);
  for (let n = 0; n < 50 && Atomics.load(received, L.WRITE) < 3; n++) await delay(10);
  assert.equal(Atomics.load(received, L.FIRST), 2);
  assert.equal(readVideoFrame(output, 1 / 24), undefined);
  assert.deepEqual(readVideoFrame(output, 2 / 24)?.pixels, new Uint8Array(8).fill(79));
});

void test("cross-origin address navigation switches processes only on commit", { timeout: 30000 }, async t => {
  const downloads = mkdtempSync(join(tmpdir(), "shia-downloads-"));
  t.after(() => rmSync(downloads, { recursive: true, force: true }));
  const client = new WebContentClient(undefined, downloads);
  const urls: string[] = [];
  for (const name of ["one", "two"]) {
    const server = createServer((request, response) => {
      if (request.url === "/file") response.setHeader("Content-Disposition", "attachment; filename=sample.txt");
      response.setHeader("Content-Type", "text/html");
      response.end("<title>" + name + "</title><p>" + name + "</p>");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    urls.push("http://127.0.0.1:" + address.port);
  }
  t.after(() => client.terminate());
  const vp = { width: 400, height: 220, devicePixelRatio: 1 };
  const start = await client.navigate(urls[0]!, vp);
  assert.equal(start.nav.title, "one", start.nav.url);
  const first = client.rendererPid;
  assert.ok(first && first !== process.pid);
  writeFileSync(join(downloads, "sample.txt"), "existing");
  const download = await client.navigate(urls[1] + "/file", vp);
  assert.equal(download.nav.title, "one", download.nav.url);
  assert.equal(download.nav.pendingDownloads.at(-1)?.state, "completed");
  assert.equal(readFileSync(join(downloads, "sample.txt"), "utf8"), "existing");
  assert.equal(download.nav.pendingDownloads.at(-1)?.path, join(downloads, "sample (1).txt"));
  assert.match(readFileSync(join(downloads, "sample (1).txt"), "utf8"), /two/);
  assert.equal(client.rendererPid, first);
  const next = await client.navigate(urls[1]!, vp);
  assert.notEqual(client.rendererPid, first);
  assert.equal(next.nav.title, "two");
  assert.equal(next.nav.canGoBack, true);
  const second = client.rendererPid;
  assert.equal((await client.back()).nav.title, "one");
  assert.notEqual(client.rendererPid, second);
  const restored = client.rendererPid;
  assert.equal((await client.forward()).nav.title, "two");
  assert.notEqual(client.rendererPid, restored);
});

void test("top-level script, link and POST redirects migrate once before executing the new origin", { timeout: 30000 }, async t => {
  const urls: string[] = [];
  const requests: string[] = [];
  for (let i = 0; i < 3; i++) {
    const server = createServer((req, res) => {
      let body = "";
      req.on("data", bytes => { body += String(bytes); });
      req.once("end", () => {
        requests.push(i + " " + req.method + " " + req.url + " " + body);
        res.setHeader("Content-Type", "text/html");
        if (req.url === "/post") {
          res.writeHead(307, { location: urls[2] + "/received" });
          res.end();
        } else if (req.url === "/start") {
          res.writeHead(302, { location: urls[1] + "/link" });
          res.end();
        } else if (req.url === "/link") {
          res.end('<title>link</title><a style="display:block;height:80px" href="' + urls[2] + '/target">open</a>');
        } else if (req.url === "/target") {
          res.end('<title>target</title><button style="width:160px;height:80px" onclick="history.back()">back</button>');
        } else if (req.url === "/script") {
          res.end('<title>script</title><script>location.href="' + urls[0] + '/done"</script>');
        } else res.end("<title>site" + i + "</title><p>ok</p>");
      });
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    t.after(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    urls.push("http://127.0.0.1:" + address.port);
  }
  const client = new WebContentClient();
  t.after(() => client.terminate());
  const viewport = { width: 460, height: 300, devicePixelRatio: 1 };
  await client.ping();
  const original = client.rendererPid;
  assert.equal((await client.navigate(urls[0] + "/start", viewport)).nav.title, "link");
  assert.notEqual(client.rendererPid, original);
  const first = client.rendererPid;
  const clicked = await client.click(21, 20, viewport);
  assert.equal(clicked.nav.url, urls[2] + "/target");
  assert.notEqual(client.rendererPid, first);
  const second = client.rendererPid;
  const prior = await client.exportSessionHistory();
  const projection = new RendererHistory();
  const projected = projection.project(prior, urls[2]!);
  assert.ok(!JSON.stringify(projected).includes("/link"));
  assert.deepEqual(projection.restore(projected), prior);
  const back = await client.click(21, 20, viewport);
  assert.equal(back.nav.url, urls[1] + "/link");
  assert.equal(back.nav.canGoForward, true);
  assert.notEqual(client.rendererPid, second);
  assert.deepEqual((await client.exportSessionHistory()).entries.map(entry => entry.url), prior.entries.map(entry => entry.url));
  assert.equal((await client.forward()).nav.url, urls[2] + "/target");
  const result = await client.navigate(urls[2] + "/script", viewport);
  assert.equal(result.nav.url, urls[0] + "/done");
  assert.notEqual(client.rendererPid, second);
  const posted = await client.navigate(urls[0] + "/post", viewport, {
    navigationFromDocument: true, method: "POST", body: "name=hello", contentType: "application/x-www-form-urlencoded",
  });
  assert.equal(posted.nav.url, urls[2] + "/received");
  assert.deepEqual(requests.filter(line => line.includes("POST")), ["0 POST /post name=hello", "2 POST /received name=hello"]);
});

void test("video relay bounds the next segment until presentation clock feedback arrives", async t => {
  const buffer = new SharedArrayBuffer(L.HEADER_BYTES + 40);
  const ring = { streamId: "upcoming", width: 1, height: 1, slots: 10, history: 3, frameRate: 10, start: 5, buffer };
  const input = { kind: "media-output", url: "about:blank", audio: [], presentation: { ring } } as unknown as MediaOutputUpdate;
  const indices: number[] = [];
  const consumer = new RendererVideo(false, message => { producer.accept(message); });
  const producer = new RendererVideo(true, message => {
    if (message.kind === "ring-frame") indices.push(message.index);
    consumer.accept(message);
  });
  t.after(() => { producer.close(); consumer.close(); });
  Atomics.store(new Int32Array(buffer), L.WRITE, 10);
  const receiver = consumer.update(producer.update(input)).presentation!.ring;
  setVideoFrameClock(receiver, 3);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(indices, [0]);
  setVideoFrameClock(receiver, 5.4);
  for (let i = 0; i < 30 && indices.length < 4; i++) await delay(5);
  assert.deepEqual(indices, [0, 4, 5, 6]);
  assert.equal(readVideoFrame(receiver, 5.4)?.index, 4);
});
