import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, loadavg } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";

const dest = process.argv[2];
if (!dest) throw new Error("Missing report path");
const root = fileURLToPath(new URL("../../", import.meta.url));
const report = { platform: process.platform, arch: process.arch, node: process.version, load: loadavg(),
  driver: "SDL dummy software", events: [] };
const profile = await mkdtemp(join(tmpdir(), "shia-startup-"));
try {
  const start = performance.now();
  const child = spawn("./packages/app/dist/shia-start", ["packages/app/dist", process.execPath, "--profile", profile], {
    cwd: root, stdio: ["ignore", "ignore", "pipe"], env: { ...process.env,
      SDL_VIDEO_DRIVER: "dummy", SDL_RENDER_DRIVER: "software", SDL_AUDIO_DRIVER: "dummy",
      SHIA_RENDER_TRACE: "1", SHIA_NATIVE_JOURNEY: "0" },
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 12000);
  try {
    createInterface({ input: child.stderr }).on("line", line => {
      if (!line.startsWith("[shia-desktop] {")) return console.error(line.slice(0, 300));
      const item = JSON.parse(line.slice(line.indexOf("{")));
      if (["launcher-window", "native-first-submit", "native-ready", "surface-composition", "presented", "window-exit"].includes(item.event)) {
        report.events.push({ ...item, parentMs: +(performance.now() - start).toFixed(3) });
      }
      if (item.event === "presented") child.kill("SIGTERM");
    });
    const [code, signal] = await once(child, "close");
    console.log(report.events);
    assert.equal(code, 0, String(signal));
    const event = name => report.events.find(e => e.event === name);
    assert.equal(event("native-first-submit")?.home, true);
    assert.ok(event("native-ready") && event("presented"));
    assert.equal(event("surface-composition")?.reference, true);
    assert.equal(event("surface-composition")?.windowBytes, 32);
    assert.equal(event("window-exit")?.forced, false);
  } finally {
    clearTimeout(deadline);
  }
  const { createAppShell } = await import("../../packages/app/dist/server.js");
  const { RemoteTab } = await import("../../packages/app/dist/tab-host.js");
  const { TabHost } = await import("../../packages/app/dist/tab-host.js");
  const original = RemoteTab.prototype.importSessionHistory;
  let imports = 0;
  RemoteTab.prototype.importSessionHistory = function (...args) {
    imports++;
    return original.apply(this, args);
  };
  const view = { width: 960, height: 682, devicePixelRatio: 1 };
  const app = createAppShell({ profileDir: profile, waitForViewport: true });
  const disconnect = app.connect(() => {});
  const reference = new TabHost({ nativeSurface: true });
  const timeout = setTimeout(() => { throw new Error("Hover timed out"); }, 15000);
  try {
    const home = await app.resize(view);
    assert.equal(home.frame?.compiledHome, true);
    const id = home.tabs.find(tab => tab.active).id;
    const frames = [];
    for (const [x, y] of [[20, 30], [405, 435], [405, 345], [725, 435], [725, 345], [20, 30]]) {
      const started = performance.now();
      const { hit } = await app.act(id, "hover", { x, y });
      const actionMs = +(performance.now() - started).toFixed(4);
      const surface = await app.surface(id);
      frames.push({ x, y, actionMs, href: hit.href, cursor: hit.cursor, pixels: surface.pixels });
    }
    report.homeImports = imports;
    assert.equal(imports, 0);
    await reference.active.navigate("engine://home", { viewport: view, push: true, keepAlive: true });
    report.hover = [];
    for (const { pixels, ...sample } of frames) {
      const hit = await reference.active.movePointer(sample.x, sample.y, false);
      assert.equal(hit.href, sample.href);
      assert.equal(hit.cursor, sample.cursor);
      const live = await reference.active.surface();
      assert.ok(Buffer.from(live.pixels).equals(pixels));
      report.hover.push({ ...sample, samePixels: true });
    }
    console.log(report.hover);
  } finally {
    disconnect();
    RemoteTab.prototype.importSessionHistory = original;
    await Promise.all([app.close(), reference.dispose()]);
    clearTimeout(timeout);
  }
  await writeFile(dest, JSON.stringify(report, null, 2) + "\n");
} finally {
  await rm(profile, { recursive: true, force: true });
}
