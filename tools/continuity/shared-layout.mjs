import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { applySurfacePatch } from "../../packages/app/dist/surface-patch.js";
import { createAppShell } from "../../packages/app/dist/server.js";

let changed = false;
const server = createServer((req, res) => {
  res.setHeader("Content-Type", "text/html");
  res.setHeader("Cache-Control", "no-cache");
  res.end(`<!doctype html><title>Catalog</title><style>section{height:40px;content-visibility:auto;padding:4px;background:#def}</style><main>${
    Array.from({length: 360}, (_, i) => `<section>Row ${changed && !i ? "B" : i}</section>`).join("")
  }</main>`);
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const url = `http://127.0.0.1:${server.address().port}/catalog`;
const app = createAppShell({}, url);
const leave = app.connect(() => {});
const hashes = [];
try {
  for (let i = 0; i < 3; i++) {
    changed = i === 2;
    const response = i ? await app.createTab(url) : await app.resize({ width: 800, height: 600, devicePixelRatio: 1 });
    const tab = response.tabs.find(t => t.active);
    assert(tab && !tab.crashed && tab.title === "Catalog");
    const frame = await app.surface(tab.id, null);
    assert(frame.pixels && !frame.patch);
    hashes.push(createHash("sha256").update(frame.pixels).digest("hex"));
    {
      const pixels = Buffer.from(frame.pixels);
      let base = frame.generation;
      for (const dy of i < 2 ? [360, 210, -210, -360] : [40, 74, -45]) {
        await app.act(tab.id, "scroll", { dy, settle: true });
        const delta = await app.surface(tab.id, null, base);
        const full = await app.surface(tab.id, null, "expired");
        assert(delta.patch && delta.pixels && full.pixels && !full.patch);
        applySurfacePatch(Buffer.from(delta.pixels), frame.width, frame.height, pixels);
        assert(pixels.equals(full.pixels));
        assert.equal(full.generation, delta.generation);
        base = delta.generation;
        console.log("surface-patch", tab.id, dy, delta.pixels.length);
      }
      if (i < 2) assert.equal(createHash("sha256").update(pixels).digest("hex"), hashes[0]);
    }
  }
  assert.equal(hashes[0], hashes[1]);
  assert.notEqual(hashes[0], hashes[2]);
  console.log({ hashes });
} finally {
  leave();
  await app.close();
  server.close();
}
