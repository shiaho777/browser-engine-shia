import { renderDisplayListBands, renderDisplayListOnGpu } from "@browser-engine/backend";
import { packLivePatch, packLiveSurface, unpackLivePatch, unpackStaticPixels } from "./static-page.js";
import * as zlib from "node:zlib";
import { readBandParts, readBands, saveBands } from "./scene-bands.js";
import { px, type DisplayList, type PaintCmd } from "@browser-engine/ir";
import { videoSceneCommand } from "./media-scene.js";
import { applySurfacePatch, fullWidthPatchRows, overlayChanges, patchRowsMatch, packRepeatedRows, packSurface, rowCompression, solidRectCompression, unpackRepeatedRows } from "./surface-patch.js";
import { CookieJar } from "@browser-engine/guest";
import { BrowserLocalStorage } from "./local-storage.js";
import { encodeReply, RpcClient } from "@browser-engine/ipc";
import { isSurfacePacket, SurfaceReader } from "./surface-channel.js";
import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { SurfaceCompositor } from "./compositor.js";
import { decodeRaster, rasterMemory } from "./renderer-memory.js";
import { networkProcessId } from "./renderer-process.js";
import { WebContentClient } from "./webcontent-client.js";

void test("band rendering preserves rounded clips across a partial final band and emits one frame", async t => {
  const rect = (x: number, y: number, w: number, h: number) => ({ x: px(x), y: px(y), width: px(w), height: px(h) });
  const commands: PaintCmd[] = [
    { op: "rect", rect: rect(0, 0, 960, 640), fill: { r: 27, g: 50, b: 190, a: 1 } },
    { op: "push-clip", rect: rect(37.25, 34.25, 500, 578), radius: px(84) },
    { op: "rect", rect: rect(4, 17, 890, 590.5), fill: { r: 228, g: 182, b: 8, a: 0.6 }, radius: px(120) },
    { op: "image", rect: rect(100, 70, 60, 40), sampling: "linear", src: {
      width: 2, height: 1, pixels: new Uint8ClampedArray([255, 0, 0, 199, 21, 88, 111, 240]) } },
    { op: "pop-clip" },
    { op: "rect", rect: rect(180, 615, 450, 30), fill: { r: 88, g: 0, b: 222, a: 1 } },
  ];
  for (let i = 0; i < 150; i++) {
    commands.push({ op: "rect", rect: rect(7 * (i % 97), 4.17 * i, 80, 8), fill: { r: 98, g: 14, b: 8, a: 0.8 } });
  }
  const list = { commands } as unknown as DisplayList;
  const reference = renderDisplayListOnGpu(list, 960, 640, undefined, { pixelRatio: 1.25 }).pixels;
  const encode = rasterMemory()?.encodeBand;
  const render = (write: Parameters<typeof renderDisplayListBands>[5]) =>
    renderDisplayListBands(list, 960, 640, undefined, 1.25, write);
  let offset = 0;
  let encoded: Uint8Array | undefined;
  let scratch: ArrayBufferLike | undefined;
  assert.ok(render((band, at, size) => {
    assert.equal(size, reference.length);
    assert.equal(at, offset);
    assert.ok(band.length <= 256 * 1024);
    assert.equal(scratch ??= band.buffer, band.buffer);
    assert.equal(Buffer.compare(Buffer.from(band), Buffer.from(reference.subarray(at, at + band.length))), 0);
    const part = encode?.(band, at, size);
    if (part instanceof Uint8Array) encoded = part;
    offset += band.length;
    return true;
  }));
  assert.equal(offset, reference.length);
  if (encode && typeof zlib.zstdDecompressSync === "function") {
    assert.ok(encoded);
    assert.equal(Buffer.compare(zlib.zstdDecompressSync(encoded), Buffer.from(reference)), 0);
    assert.equal(Buffer.compare(await unpackStaticPixels(encoded, 2, reference.length), Buffer.from(reference)), 0);
    const band = reference.subarray(0, 65536);
    assert.equal(encode(band, 0, reference.length), true);
    assert.equal(encode(band, 1, reference.length), undefined);
    assert.equal(encode(band, band.length, reference.length), undefined);
  } else t.diagnostic("native encoder unavailable");
  assert.equal(render(() => false), false);
  commands.push({ op: "push-layer", opacity: 0.5, transform: [1, 0, 0, 1, 0, 0] }, { op: "pop-layer" });
  assert.equal(render(() => assert.fail("layered frame entered band writer")), false);
});

void test("the raster decoder reuses only an independent destination of the exact size", async t => {
  const hooks = rasterMemory();
  if (!hooks?.decodeRaster || !hooks.allocateRaster || typeof zlib.zstdCompressSync !== "function") return t.skip();
  const size = 1024 * 1024;
  const target = hooks.allocateRaster(size);
  assert.ok(target);
  const input = Buffer.alloc(size, 75);
  input[size - 1] = 9;
  const compressed = zlib.zstdCompressSync(input);
  if (!decodeRaster(compressed, size)) return t.skip();
  const first = decodeRaster(compressed, size, target);
  assert.ok(first && first.buffer === target);
  assert.equal(Buffer.compare(first, input), 0);
  const snapshot = hooks.snapshotRaster?.(target);
  assert.equal(decodeRaster(compressed, size, new ArrayBuffer(size - 1)), undefined);
  first.set(compressed);
  assert.equal(decodeRaster(first.subarray(0, compressed.byteLength), size, target), undefined);
  input.fill(27);
  const second = await unpackStaticPixels(zlib.zstdCompressSync(input), 2, size, target);
  assert.ok(second && second.buffer === target);
  assert.equal(Buffer.compare(second, input), 0);
  if (snapshot) {
    assert.equal(new Uint8Array(snapshot)[0], 75);
    assert.equal(new Uint8Array(snapshot)[size - 1], 9);
  }
});

void test("live surface compression preserves offsets and never reuses stale pixels", async () => {
  const bytes = new Uint8ClampedArray(4 + 640 * 360 * 4);
  const raster = bytes.subarray(4);
  for (const value of [37, 164]) {
    raster.fill(value);
    raster[0] = 1;
    raster[raster.length - 1] = 255;
    const frame = packLiveSurface(raster);
    if (typeof zlib.zstdDecompress !== "function") {
      assert.equal(frame, undefined);
      return;
    }
    assert.ok(frame);
    const pixels = await unpackStaticPixels(frame.pixels, frame.compression, raster.length);
    assert.equal(Buffer.compare(pixels, Buffer.from(raster.buffer, raster.byteOffset, raster.byteLength)), 0);
  }
});

void test("compressed repaint lengths are checked before decompression", async t => {
  if (typeof zlib.zstdCompressSync !== "function") return t.skip();
  const packet = Buffer.alloc(256 * 1024, 33);
  const packed = packLivePatch(packet);
  assert.ok(packed);
  assert.equal(Buffer.compare(await unpackLivePatch(packed, packet.length * 2), packet), 0);
  assert.throws(() => unpackLivePatch(packed, packet.length), /Invalid compressed/);
  assert.throws(() => unpackLivePatch(packed.subarray(0, 4), packet.length * 2), /Incomplete/);
});

void test("continuous surface reads isolate snapshots and keep explicit updates composable", async () => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><style>body{margin:0}#box{width:800px;height:128px;background:red}</style>
      <div id="box" onclick="this.style.backgroundColor='blue'"></div>`);
  });
  const client = new WebContentClient(undefined, undefined, undefined, undefined, true);
  const viewport = { width: 800, height: 480, devicePixelRatio: 1 };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await client.navigate(`http://127.0.0.1:${address.port}/`, viewport, { keepAlive: true });
    const first = await client.surface();
    const second = await client.surface();
    assert.ok(first.pixels && second.pixels && first.generation);
    const last = second.pixels.length - 1;
    second.pixels[last] = 47;
    await client.click(20, 18, viewport);
    const full = await client.surface();
    const delta = await client.surface(null, first.generation);
    assert.ok(full.pixels && !full.patch && delta.patch && delta.pixels);
    const rebuilt = Buffer.from(first.pixels);
    applySurfacePatch(Buffer.from(delta.pixels), full.width, full.height, rebuilt);
    assert.equal(Buffer.compare(full.pixels, rebuilt), 0);
    assert.equal(second.pixels[0], 255);
    assert.equal(second.pixels[last], 47);
    assert.equal(full.pixels[0], 0);
    const repeat = await client.surface(null, full.generation);
    assert.ok(repeat.patch && repeat.pixels && repeat.pixels.length < 64);
    const same = Buffer.from(full.pixels);
    applySurfacePatch(Buffer.from(repeat.pixels), full.width, full.height, same);
    assert.equal(Buffer.compare(full.pixels, same), 0);
  } finally {
    await client.terminate();
    server.closeAllConnections();
    server.close();
  }
});

void test("a local repaint crosses the network-backed renderer and compositor as a byte-exact patch", async (t) => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><style>body{margin:0}#box{width:60px;height:48px;background:red}</style>
      <div id="box" onclick="this.style.backgroundColor='blue'"></div>
      <svg style="position:absolute;left:90px;top:16px" width="32" height="32" viewBox="0 0 32 32">
        <polygon fill="#cb1209" points="0,32 32,32 32,0 0,0"></polygon>
      </svg>`);
  });
  const client = new WebContentClient(undefined, undefined, undefined, undefined, true);
  const compositor = new SurfaceCompositor();
  const viewport = { width: 480, height: 360, devicePixelRatio: 1 };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await client.navigate(`http://127.0.0.1:${address.port}/`, viewport, { keepAlive: true });
    const pid = networkProcessId();
    assert.ok(pid && pid !== process.pid && pid !== client.rendererPid);
    const first = await client.surface();
    assert.ok(first.pixels && first.generation && !first.patch);
    const initial = await compositor.compose({ ...first, ownedPacket: true, pixels: first.pixels, base: null, token: 0 });
    const expected = Buffer.from(initial.pixels);
    const icon = (32 * viewport.width + 106) * 4;
    assert.deepEqual([...expected.subarray(icon, icon + 4)], [203, 18, 9, 255]);
    await client.click(20, 18, viewport);
    const delta = await client.surface(null, first.generation);
    const full = await client.surface(null, "expired");
    assert.ok(full.pixels && !full.patch);
    assert.notEqual(Buffer.compare(expected, full.pixels), 0);
    assert.ok(delta.patch && delta.pixels && delta.pixels.length < expected.length);
    assert.equal(delta.generation, full.generation);
    compositor.suspend();
    const frame = await compositor.compose({ ...delta, pixels: delta.pixels, base: first.generation, token: 51 });
    assert.ok(frame.patch);
    const payload = Buffer.from(frame.pixels);
    assert.equal(payload.readUInt32LE(0), 51);
    const end = 24 + payload.readUInt32LE(4) * 16;
    let offset = end;
    for (let i = 24; i < end; i += 16) {
      const x = payload.readUInt32LE(i);
      const y = payload.readUInt32LE(i + 4);
      const bytes = payload.readUInt32LE(i + 8) * 4;
      const height = payload.readUInt32LE(i + 12);
      for (let row = 0; row < height; row++) {
        payload.copy(expected, ((row + y) * first.width + x) * 4, offset, offset + bytes);
        offset += bytes;
      }
    }
    assert.equal(offset, payload.length);
    assert.equal(Buffer.compare(expected, full.pixels), 0);
    assert.equal(await compositor.restore(first), null);
    assert.equal(await compositor.restoreParts(first), null);
    const parts = await compositor.restoreParts(delta);
    assert.ok(parts && parts.length > 1 && parts.every(part => part.buffer instanceof SharedArrayBuffer));
    assert.ok(expected.equals(Buffer.concat(parts)));
    assert.equal(await compositor.restore({ ...delta, width: delta.width + 1 }), null);
    const recovered = await compositor.restore({ width: delta.width, height: delta.height, generation: delta.generation });
    assert.ok(recovered && !recovered.patch);
    assert.equal(Buffer.compare(expected, recovered.pixels), 0);
    recovered.pixels.fill(0);
    compositor.suspend();
    const replay = await compositor.restore(delta);
    assert.ok(replay && !replay.patch);
    assert.equal(Buffer.compare(expected, replay.pixels), 0);
    const broken = Buffer.concat([payload, Buffer.of(1)]);
    await assert.rejects(compositor.compose({ ...delta, generation: "broken", pixels: broken, base: delta.generation, token: 52 }), /Trailing pixels/);
    assert.equal(Buffer.compare(expected, (await compositor.restore(delta))!.pixels), 0);
    compositor.close();
    assert.equal(await compositor.restore(delta), null);
    t.diagnostic(`patch ${payload.length} bytes, full ${expected.length} bytes`);
  } finally {
    compositor.close();
    await client.terminate();
    server.closeAllConnections();
    server.close();
  }
});

void test("a network service restart leaves live page state intact and accepts the next request", { timeout: 15000 }, async t => {
  const paths: string[] = [];
  const server = createServer((request, response) => {
    paths.push(request.url!);
    response.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
    response.end(`<title>${request.url}</title><button onclick="document.title='still live'">test</button>`);
  });
  const client = new WebContentClient(undefined, undefined, undefined, undefined, true);
  t.after(async () => {
    await client.terminate();
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const url = "http://127.0.0.1:" + addr.port;
  const viewport = { width: 512, height: 350, devicePixelRatio: 1 };
  await client.navigate(url + "/before", viewport, { keepAlive: true });
  const page = client.rendererPid;
  const service = networkProcessId();
  assert.ok(service && service !== process.pid && service !== page);
  process.kill(service, "SIGKILL");
  for (let i = 0; i < 100 && service === networkProcessId(); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.notEqual(networkProcessId(), service);
  assert.equal((await client.click(15, 15, viewport)).nav.title, "still live");
  assert.equal(client.rendererPid, page);
  assert.equal((await client.navigate(url + "/after", viewport, { keepAlive: true })).nav.title, "/after");
  assert.ok(networkProcessId() && networkProcessId() !== service);
  assert.equal(paths.filter(path => path === "/before").length, 1);
  assert.equal(paths.filter(path => path === "/after").length, 1);
});

void test("a cancelled composition cannot replace a recovered scene", async (t) => {
  const compositor = new SurfaceCompositor();
  t.after(() => compositor.close());
  const submit = (value: number) => compositor.compose({
    width: 40, height: 24, pixels: new Uint8Array(40 * 24 * 4).fill(value),
    generation: String(value), token: 0, base: null, patch: false,
  });
  const cancelled = submit(1);
  compositor.close();
  const current = submit(2);
  await assert.rejects(cancelled, /cancelled/);
  const result = await current;
  assert.equal(result.patch, false);
  assert.ok(result.pixels.every(value => value === 2));
});

void test("repeated rows preserve partial and full stride updates and reject truncated or out-of-bounds data", () => {
  const width = 320, height = 180;
  for (const rect of [[0, 15, width, 64], [17, 56, 160, 96]] as const) {
    const [x, y, w, h] = rect;
    const bitmap = Buffer.alloc(width * height * 4);
    for (let row = y; row < y + h; row++) {
      for (let i = x; i < x + w; i++) bitmap.writeUInt32LE(i * 71, (row * width + i) * 4);
    }
    const packed = packRepeatedRows(bitmap, width, rect)!;
    assert.equal(packed.length, 16 + w * 4);
    const base = new ArrayBuffer(bitmap.length);
    assert.throws(() => unpackRepeatedRows(packed.subarray(1), width, height, base));
    assert.throws(() => unpackRepeatedRows(packed, width, y + h - 1));
    assert.ok(Buffer.from(base).every(value => value === 0));
    assert.ok(bitmap.equals(unpackRepeatedRows(packed, width, height, base)));
    const expanded = unpackRepeatedRows(packed, width, height);
    assert.ok(packSurface(bitmap, width, [rect], w * h * 4, 0).equals(expanded));
    const fresh = Buffer.alloc(bitmap.length);
    applySurfacePatch(Buffer.from(expanded), width, height, fresh);
    assert.ok(bitmap.equals(fresh));
    bitmap[((y + 7) * width + x + 5) * 4 + 1] = 211;
    assert.equal(packRepeatedRows(bitmap, width, rect), undefined);
  }
});

void test("solid surface updates retain alpha and do not treat truncated rows as solid colors", () => {
  const width = 320, height = 180;
  for (const rect of [[0, 15, width, 64], [17, 56, 160, 96]] as const) {
    const [x, y, w, h] = rect;
    const bitmap = Buffer.alloc(width * height * 4, 22);
    const base = new ArrayBuffer(bitmap.length);
    new Uint8Array(base).fill(22);
    for (let row = y; row < y + h; row++) {
      bitmap.fill(Buffer.from([2, 50, 100, 201]), (row * width + x) * 4, (row * width + x + w) * 4);
    }
    const packed = packRepeatedRows(bitmap, width, rect)!;
    assert.equal(rowCompression(packed), solidRectCompression);
    assert.equal(packed.length, 20);
    assert.throws(() => unpackRepeatedRows(packed, width, height, base));
    assert.throws(() => unpackRepeatedRows(packed.subarray(0, 19), width, height, base, solidRectCompression));
    assert.throws(() => unpackRepeatedRows(packed, width, height, base, 15));
    assert.ok(new Uint8Array(base).every(value => value === 22));
    const unaligned = Buffer.concat([Buffer.from([0]), packed]).subarray(1);
    assert.ok(bitmap.equals(unpackRepeatedRows(unaligned, width, height, base, solidRectCompression)));
    const patch = unpackRepeatedRows(packed, width, height, undefined, solidRectCompression);
    assert.ok(packSurface(bitmap, width, [rect], w * h * 4, 0).equals(patch));
    for (let row = y; row < y + h; row++) bitmap[(row * width + x + 5) * 4] = 3;
    assert.notEqual(rowCompression(packRepeatedRows(bitmap, width, rect)!), solidRectCompression);
  }
});

void test("large surface transport handles split headers, merged replies and invalid lengths", () => {
  const bytes = encodeReply(12, { kind: "surfaceReply", width: 256, height: 128, frameRev: 4,
    pixels: new Uint8Array(256 * 128 * 4).fill(81), generation: "g", patch: false, compression: 0, journey: null });
  assert.ok(isSurfacePacket(bytes));
  const messages: ArrayBuffer[] = [];
  const pipe = new SurfaceReader(packet => messages.push(packet));
  const pair = Buffer.concat([Buffer.from(bytes), Buffer.from(bytes)]);
  for (let i = 0; i < pair.length; i += 293) pipe.push(pair.subarray(i, i + 293));
  assert.deepEqual(messages, [bytes, bytes]);
  const routes: number[] = [];
  const routed = new SurfaceReader((packet, slot) => {
    assert.deepEqual(packet, bytes);
    routes.push(slot);
  }, true);
  const stream = Buffer.concat([Buffer.from([1, 0, 0, 0]), Buffer.from(bytes), Buffer.from([0, 1, 0, 0]), Buffer.from(bytes)]);
  for (const part of [stream.subarray(0, 2), stream.subarray(2, 15), stream.subarray(15)]) routed.push(part);
  assert.deepEqual(routes, [1, 256]);
  pair.writeUInt32LE(0xffffffff, 0);
  assert.throws(() => pipe.push(pair.subarray(0, 14)), /Invalid surface/);
});

void test("static background tabs restore live scrolling from the original response without a reload", async () => {
  let requests = 0;
  const server = createServer((_req, res) => {
    requests++;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end('<style>body{margin:0;height:1400px}header{height:200px;background:red}</style><header>标题</header>');
  });
  const client = new WebContentClient(undefined, undefined, undefined, undefined, true);
  const viewport = { width: 480, height: 360, devicePixelRatio: 1 };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await client.navigate(`http://127.0.0.1:${address.port}/`, viewport, { keepAlive: true });
    const pid = client.rendererPid;
    await client.scroll(0, 90, { settle: true });
    const before = await client.surface();
    const storage = await client.exportSessionStorage();
    client.setMemoryPressure(true);
    await client.pump(1, { idleStop: true });
    for (let i = 0; i < 100 && !client.parked; i++) await new Promise(resolve => setTimeout(resolve, 20));
    assert.ok(client.parked);
    const history = await client.exportSessionHistory();
    assert.equal(history.entries[history.index]?.scrollY, 90);
    assert.deepEqual(await client.exportSessionStorage(), storage);
    assert.equal(client.rendererPid, undefined);
    client.setMemoryPressure(false);
    const cached = await client.surface();
    assert.ok(before.pixels && cached.pixels && Buffer.compare(before.pixels, cached.pixels) === 0);
    assert.equal(cached.generation, before.generation);
    const result = await client.scroll(0, 70, { settle: true });
    assert.equal(result.frame?.scrollY, 160);
    assert.ok(client.rendererPid && client.rendererPid !== pid);
    await client.scroll(0, -70, { settle: true });
    const after = await client.surface();
    assert.ok(after.pixels && Buffer.compare(before.pixels, after.pixels) === 0);
    assert.equal(requests, 1);
  } finally {
    await client.terminate();
    server.closeAllConnections();
    server.close();
  }
});

void test("a parked reader hands off only an idle same-origin process with a new tab history", async () => {
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<title>${req.url}</title><style>body{background:${req.url === "/a" ? "red" : "blue"}}</style>Reader`);
  });
  const profile = { cookies: new CookieJar() };
  const storage = new BrowserLocalStorage();
  const client = (tabId: number) => new WebContentClient(undefined, undefined, { tabId }, profile, true, storage);
  const first = client(1);
  const next = client(2);
  const viewport = { width: 480, height: 360, devicePixelRatio: 1 };
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const origin = `http://127.0.0.1:${address.port}`;
    await first.navigate(origin + "/a", viewport, { keepAlive: true });
    const pid = first.rendererPid;
    const pixels = (await first.surface()).pixels;
    assert.ok(pid && pixels);
    assert.equal(first.offerTo(next, "https://example.org/b"), undefined);
    const handoff = first.offerTo(next, origin + "/b");
    assert.ok(handoff);
    first.setHidden(true);
    first.setMemoryPressure(true);
    await handoff;
    assert.ok(first.parked);
    assert.equal(next.rendererPid, pid);
    assert.deepEqual((await first.surface()).pixels, pixels);
    await first.terminate();
    await next.navigate(origin + "/b", viewport, { keepAlive: true });
    assert.equal(next.rendererPid, pid);
    assert.deepEqual((await next.exportSessionHistory()).entries.map(entry => entry.url), [origin + "/b"]);
    assert.notDeepEqual((await next.surface()).pixels, pixels);
  } finally {
    await Promise.all([first.terminate(), next.terminate()]);
    server.closeAllConnections();
    server.close();
  }
});

void test("suspending a patch preserves the committed raster across block boundaries", async t => {
  const compositor = new SurfaceCompositor();
  t.after(() => compositor.close());
  const width = 512, height = 320;
  const base = { width, height, generation: "first" };
  const raw = Buffer.alloc(width * height * 4, 33);
  await compositor.compose({ ...base, pixels: Uint8Array.from(raw), patch: false, base: null, token: 0 });
  const next = { ...base, generation: "second" };
  const change = Buffer.from(raw);
  change.fill(93, 127 * width * 4, 129 * width * 4);
  const update = () => compositor.compose({ ...next, patch: true, base: base.generation, token: 1,
    pixels: packSurface(change, width, [[0, 127, width, 2]], width * 8, 1) });
  const cancelled = update();
  compositor.suspend();
  await assert.rejects(cancelled, /cancelled/);
  assert.ok(raw.equals((await compositor.restore(base))!.pixels));
  await compositor.compose({ ...next, patch: false, base: base.generation, token: 1, pixels: Uint8Array.from(change) }, () => false);
  assert.ok(raw.equals((await compositor.restore(base))!.pixels));
  await update();
  assert.ok(change.equals((await compositor.restore(next))!.pixels));
  const diff = await compositor.compose({ ...base, pixels: Uint8Array.from(raw), base: next.generation, token: 2, patch: false });
  assert.ok(diff.patch);
  assert.ok(raw.equals((await compositor.restore(base))!.pixels));
});

void test("oversized compositor recovery preserves cross-band updates and rejects interrupted readback", async t => {
  const compositor = new SurfaceCompositor();
  t.after(() => compositor.close());
  const width = 4096, height = 2060;
  const raw = Buffer.alloc(width * height * 4, 240);
  const first = { width, height, generation: "base" };
  await compositor.compose({ ...first, pixels: Uint8Array.from(raw), patch: false, token: 0, base: null });
  compositor.suspend();
  const request = { width, height, generation: "updated" };
  for (let y = 62; y < 66; y++) raw.fill(y, (y * width + 3) * 4, (y * width + 8) * 4);
  raw.fill(7, raw.length - 8);
  const pixels = packSurface(raw, width, [[3, 62, 5, 4], [width - 2, height - 1, 2, 1]], 88, 0);
  await compositor.compose({ ...request, pixels, patch: true, token: 4, base: first.generation });
  assert.equal(await compositor.restore(first), null);
  const restored = await compositor.restore(request);
  assert.ok(restored && raw.equals(restored.pixels));
  const parts = await compositor.restoreParts(request);
  assert.ok(parts && parts.length > 1);
  let cursor = 0;
  for (const part of parts) {
    assert.ok(raw.subarray(cursor, cursor + part.length).equals(part));
    cursor += part.length;
  }
  assert.equal(cursor, raw.length);
  const interrupted = compositor.restore(request);
  const cancelled = compositor.restoreParts(request);
  compositor.close();
  assert.equal(await interrupted, null);
  assert.equal(await cancelled, null);
});

void test("live tabs share only a matching origin and storage authority with independent surfaces and lifetime", { timeout: 18000 }, async () => {
  const host = () => createServer((req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><title>${req.url}</title><div style="width:140px;height:100px;background:${req.url === "/a" ? "red" : "blue"}"
      onclick="document.title='updated';this.style.backgroundColor='green'"></div>
      <script>sessionStorage.setItem("document", location.pathname)</script>`);
  });
  const servers = [host(), host()];
  const profile = { cookies: new CookieJar() };
  const storage = new BrowserLocalStorage();
  const clients = [1, 2, 3, 4].map(tabId => new WebContentClient(undefined, undefined, { tabId },
    profile, true, tabId === 4 ? new BrowserLocalStorage() : storage));
  const [first, next, cross, isolated] = clients;
  const viewport = { width: 512, height: 350, devicePixelRatio: 1 };
  try {
    const origins = await Promise.all(servers.map(async server => {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address === "object");
      return "http://127.0.0.1:" + address.port;
    }));
    await Promise.all(clients.map((client, i) => client.navigate(origins[i === 2 ? 1 : 0] + (i ? "/b" : "/a"), viewport, { keepAlive: true })));
    assert.ok(first!.rendererPid);
    assert.equal(next!.rendererPid, first!.rendererPid);
    assert.notEqual(cross!.rendererPid, first!.rendererPid);
    assert.notEqual(isolated!.rendererPid, first!.rendererPid);
    const storageValue = async (client: WebContentClient) => {
      const areas = await client.exportSessionStorage();
      const area = areas.find(row => row.origin === origins[0]);
      return area?.values[area.keys.indexOf("document")];
    };
    assert.deepEqual(await Promise.all([storageValue(first!), storageValue(next!)]), ["/a", "/b"]);
    const [a, b] = await Promise.all([first!.surface(), next!.surface()]);
    assert.ok(a.pixels && b.pixels);
    assert.notEqual(Buffer.compare(a.pixels, b.pixels), 0);
    await first!.terminate();
    for (let tabId = 5; tabId <= 7; tabId++) {
      const fresh = new WebContentClient(undefined, undefined, { tabId }, profile, true, storage);
      clients.push(fresh);
      await fresh.navigate(origins[0] + "/a", viewport, { keepAlive: true });
      assert.equal(fresh.rendererPid, next!.rendererPid);
      const surface = await fresh.surface();
      assert.ok(surface.pixels);
      assert.equal(Buffer.compare(surface.pixels, a.pixels), 0);
    }
    assert.equal(await storageValue(next!), "/b");
    await next!.navigate(origins[0] + "/survivor", viewport, { keepAlive: true });
    assert.equal(await storageValue(next!), "/survivor");
    await next!.click(30, 30, viewport);
    const after = await next!.surface();
    assert.ok(after.pixels);
    assert.notEqual(Buffer.compare(after.pixels, b.pixels), 0);
  } finally {
    await Promise.all(clients.map(client => client.terminate()));
    for (const server of servers) {
      server.closeAllConnections();
      server.close();
    }
  }
});

void test("nested video clips follow their own translations and leave sibling painting to the normal compositor", () => {
  const rect = (x: number, y: number) => ({ x: px(x), y: px(y), width: px(90), height: px(60) });
  const src = { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
  const layer = (x: number, y: number): PaintCmd => ({ op: "push-layer", opacity: 1, transform: [1, 0, 0, 1, x, y] });
  const commands: PaintCmd[] = [layer(12, 5),
    { op: "push-clip", rect: rect(0, 0), exclude: rect(40, 5) }, layer(-5, 3),
    { op: "push-clip", rect: rect(2, 2), radius: px(5) }, { op: "image", rect: rect(0, 0), src },
    { op: "pop-clip" }, { op: "pop-layer" }, { op: "pop-clip" }, { op: "pop-layer" }];
  const replacements = new Map<number, PaintCmd | null>();
  const list: Pick<DisplayList, "commands"> = { commands };
  const scene = () => videoSceneCommand(list as DisplayList, src, replacements);
  assert.deepEqual(scene()?.rect, rect(7, 8));
  assert.deepEqual(replacements.get(1), { op: "push-clip", rect: rect(12, 5), exclude: rect(52, 10) });
  assert.deepEqual(replacements.get(3), { op: "push-clip", rect: rect(9, 10), radius: 5 });
  commands.splice(5, 0, { op: "rect", rect: rect(1, 1), fill: { r: 0, g: 0, b: 0, a: 1 } });
  assert.equal(scene(), undefined);
});

void test("a full width update replaces whole scene bands and repairs its two boundary bands", async () => {
  const width = 1024, height = 800;
  const raw = Buffer.alloc(width * height * 4, 19);
  const layer = saveBands(width, height, "raw", raw, raw.length)!;
  const rects = [[0, 48, width, 540]] as const;
  raw.fill(72, 48 * width * 4, 588 * width * 4);
  const patch = packSurface(raw, width, rects, 540 * width * 4, 1);
  const next = saveBands(width, height, "later", patch, raw.length, rects, layer)!;
  assert.equal(next.bands[3], layer.bands[3]);
  assert.ok(raw.equals((await readBands(next, () => true))!));
  assert.ok((await readBands(layer, () => true))!.every(value => value === 19));
});

void test("opaque photographic bands fit the RGB budget and preserve translucent patch pixels", async () => {
  const width = 256, height = 256;
  const raw = Buffer.alloc(width * height * 4);
  let sequence = 1;
  for (let i = 0; i < raw.length; i++) {
    sequence = (Math.imul(sequence, 1664525) + 1013904223) >>> 0;
    raw[i] = (i & 3) === 3 ? 255 : sequence >>> 24;
  }
  const budget = width * height * 3;
  assert.equal(saveBands(width, height, "large", raw, budget - 1), undefined);
  const layer = saveBands(width, height, "rgb", raw, budget);
  assert.ok(layer && raw.equals((await readBands(layer, () => true))!));
  raw[3] = 72;
  const changes = [[0, 0, 1, 1]] as const;
  const patch = packSurface(raw, width, changes, 4, 1);
  const next = saveBands(width, height, "alpha", patch, raw.length + 256, changes, layer);
  assert.ok(next && raw.equals((await readBands(next, () => true))!));
  assert.equal((await readBands(layer, () => true))![3], 255);
});

void test("a self-contained document releases its idle connection and can navigate again", { timeout: 15000 }, async t => {
  const requests: string[] = [];
  const server = createServer((request, response) => {
    requests.push(request.url!);
    response.setHeader("Content-Type", "text/html");
    response.end(`<!doctype html><title>${request.url}</title><style>a:hover{color:red}</style>
      <svg><path d="M0 0L20 20"/></svg><a href="/next">next</a>`);
  });
  const client = new WebContentClient(undefined, undefined, undefined, undefined, true);
  t.after(async () => {
    await client.terminate();
    server.closeAllConnections();
    server.close();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = "http://127.0.0.1:" + address.port;
  const viewport = { width: 500, height: 400, devicePixelRatio: 1 };
  await client.navigate(url + "/first", viewport, { keepAlive: true });
  const page = client.rendererPid;
  for (let i = 0; i < 100 && networkProcessId(); i++) await new Promise(resolve => setTimeout(resolve, 30));
  assert.equal(networkProcessId(), undefined);
  assert.ok((await client.surface()).pixels);
  assert.equal(client.rendererPid, page);
  assert.equal((await client.navigate(url + "/next", viewport, { keepAlive: true })).nav.title, "/next");
  assert.deepEqual(requests, ["/first", "/next"]);
});

for (const hidden of [true, false]) {
  void test((hidden ? "hidden" : "visible") + " live documents release idle network service and reconnect on fetch without navigation", { timeout: 15000 }, async t => {
    const paths: string[] = [];
    const server = createServer((request, response) => {
      paths.push(request.url!);
      response.setHeader("Cache-Control", "no-store");
      if (request.url === "/value") { response.end("resumed"); return; }
      response.setHeader("Content-Type", "text/html");
      response.end(`<title>ready</title><button onclick="fetch('/value').then(r=>r.text()).then(v=>document.title=v+counter)">read</button>
        <script>let counter=7</script>`);
    });
    const client = new WebContentClient(undefined, undefined, undefined, undefined, true);
    t.after(async () => {
      await client.terminate();
      server.closeAllConnections();
      server.close();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const viewport = { width: 480, height: 360, devicePixelRatio: 1 };
    await client.navigate("http://127.0.0.1:" + address.port + "/", viewport, { keepAlive: true });
    const page = client.rendererPid;
    const service = networkProcessId();
    assert.ok(page && service);
    if (hidden) {
      client.setHidden(true);
      client.setMemoryPressure(true);
    }
    for (let i = 0; i < 130 && networkProcessId(); i++) await new Promise(resolve => setTimeout(resolve, 50));
    assert.equal(networkProcessId(), undefined);
    assert.equal(client.rendererPid, page);
    if (hidden) {
      client.setHidden(false);
      client.setMemoryPressure(false);
    }
    let title = (await client.click(15, 15, viewport)).nav.title;
    for (let i = 0; i < 40 && title !== "resumed7"; i++) {
      await new Promise(resolve => setTimeout(resolve, 25));
      title = (await client.pump(1, { settleMs: 20 })).nav.title;
    }
    assert.equal(title, "resumed7");
    assert.equal(client.rendererPid, page);
    assert.ok(networkProcessId() && networkProcessId() !== service);
    assert.equal(paths.filter(path => path === "/").length, 1);
    assert.equal(paths.filter(path => path === "/value").length, 1);
  });
}

void test("a pump can deliver one retained canvas update without a second round trip", async t => {
  const server = createServer((_req, res) => {
    res.setHeader("Content-Type", "text/html");
    res.end(`<!doctype html><style>body{margin:0}canvas{display:block}</style>
      <canvas width="800" height="128"></canvas><script>
      const ctx=document.querySelector("canvas").getContext("2d");
      let count=0;
      function draw() {
        ctx.fillStyle = ++count%2 ? "red" : "blue";
        ctx.fillRect(0,0,800,128);
        requestAnimationFrame(draw);
      }
      draw();
      </script>`);
  });
  const client = new WebContentClient(undefined, undefined, undefined, undefined, true);
  const calls = t.mock.method(RpcClient.prototype, "call");
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    await client.navigate(`http://127.0.0.1:${address.port}/`, { width: 800, height: 480, devicePixelRatio: 1 }, { keepAlive: true });
    const first = await client.surface(null, "unknown");
    assert.ok(first.pixels && !first.patch);
    await new Promise(resolve => setTimeout(resolve, 21));
    const pumped = await client.pump(1, { settleMs: 10, skipUnchanged: true });
    const before = calls.mock.callCount();
    const update = await client.surface(null, first.generation);
    assert.ok(update.patch && update.pixels);
    assert.equal(calls.mock.callCount(), before);
    assert.equal(update.generation, pumped.frame?.surfaceId);
    const restored = Buffer.from(first.pixels);
    applySurfacePatch(Buffer.from(update.pixels), update.width, update.height, restored);
    const current = await client.surface();
    assert.ok(current.pixels && !current.patch);
    assert.equal(Buffer.compare(current.pixels, restored), 0);
    assert.notEqual(first.pixels[0], current.pixels[0]);
    assert.ok(calls.mock.callCount() > before);
  } finally {
    await client.terminate();
    server.close();
  }
});

void test("identical scene blocks share storage until a patch changes one copy", async t => {
  const compositor = new SurfaceCompositor();
  t.after(() => compositor.close());
  const width = 512, height = 512;
  const pixels = new Uint8Array(width * height * 4).fill(53);
  const base = { width, height, generation: "base" };
  await compositor.compose({ ...base, pixels, patch: false, token: 0, base: null });
  const original = (await compositor.restoreParts(base))!;
  assert.equal(original.length, 4);
  assert.equal(new Set(original.map(part => part.buffer)).size, 1);
  const full = Buffer.alloc(width * height * 4, 53);
  full.fill(99, width * 129 * 4, width * 131 * 4);
  const patch = packSurface(full, width, [[0,129,width,2]], width * 8, 3);
  const next = { width, height, generation: "next" };
  await compositor.compose({ ...next, pixels: patch, patch: true, token: 3, base: base.generation });
  const changed = (await compositor.restoreParts(next))!;
  assert.equal(new Set(changed.map(part => part.buffer)).size, 2);
  assert.ok(Buffer.concat(original).every(b => b === 53));
  assert.ok(full.equals(Buffer.concat(changed)));
  const bytes = Buffer.alloc(4 * 1024 * 1024, 31);
  const bands = saveBands(width, 2048, "same", bytes, bytes.length)!;
  assert.equal(bands.bands[0], bands.bands[1]);
  const budget = bands.bands[0]!.bytes.length;
  assert.ok(saveBands(width, 2048, "unique", bytes, budget));
  assert.equal(saveBands(width, 2048, "too-large", bytes, budget - 1), undefined);
  const restored = (await readBandParts(bands, () => true))!;
  assert.ok(bytes.equals(Buffer.concat(restored)));
  assert.notEqual(restored[0]!.buffer, restored[1]!.buffer);
});

void test("surface comparisons skip unchanged blocks and preserve overlapping patch order", () => {
  const width = 65, height = 545, stride = width * 4;
  const raw = Buffer.alloc(height * stride, 29);
  const parts = Array.from({ length: Math.ceil(height / 87) }, (_, i) =>
    Buffer.from(raw.subarray(i * 87 * stride, (i + 1) * 87 * stride)));
  for (const row of [0, 63, 64, 86, 87, 177, 544]) raw[row * stride + row % width * 4] = 55;
  const rects = overlayChanges(raw, parts, width, height);
  const total = rects.reduce((sum, [, , w, h]) => sum + w * h * 4, 0);
  const prior = Buffer.concat(parts);
  applySurfacePatch(packSurface(raw, width, rects, total, 1), width, height, prior);
  assert.ok(prior.equals(raw));
  const changes = [[0, 0, 1, 2], [0, 50, width, 130], [0, 150, 1, 1]] as const;
  const packet = packSurface(raw, width, changes, stride * 130 + 12, 1);
  assert.ok(fullWidthPatchRows(packet, changes, width, 87, 150)!.equals(raw.subarray(87 * stride, 150 * stride)));
  assert.equal(fullWidthPatchRows(packet, changes, width, 87, 174), undefined);
  assert.ok(patchRowsMatch(packet, changes, width, 87, 174, prior.subarray(87 * stride, 174 * stride)));
  packet[packet.length - 1] = 88;
  assert.ok(!patchRowsMatch(packet, changes, width, 87, 174, prior.subarray(87 * stride, 174 * stride)));
  applySurfacePatch(packet, width, height, prior);
  assert.equal(prior[150 * stride + 3], 88);
});
