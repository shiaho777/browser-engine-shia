import { createInterface } from "node:readline";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

function digest(frame, viewport) {
  const { width, height, pixels, patch } = frame;
  if (patch || width !== viewport.width || height !== viewport.height || pixels?.length !== width * height * 4) {
    throw new Error("Unexpected frame geometry");
  }
  const rgba = new Uint32Array(pixels.buffer, pixels.byteOffset, pixels.byteLength / 4);
  if (!rgba.some(pixel => pixel !== rgba[0])) throw new Error("Blank frame");
  return createHash("sha256").update(pixels).digest("hex");
}

async function inspect(mode) {
  const restore = mode === "restore";
  const viewport = { width: restore ? 1024 : 960, height: restore ? 720 : 682, devicePixelRatio: 1 };
  const profileDir = await mkdtemp(join(tmpdir(), "shia-boot-"));
  const delayMs = 850;
  const events = [];
  let start;
  const now = () => Math.round((performance.now() - start) * 1000) / 1000;
  const server = createServer((req, res) => {
    const path = req.url;
    events.push({ event: "request", path, at: now() });
    const reply = () => {
      events.push({ event: "response", path, at: now() });
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store" });
      res.end("<!doctype html><title>" + path + "</title><h1>" + path + "</h1>");
    };
    if (path === "/background") setTimeout(reply, delayMs);
    else reply();
  });
  let app, disconnect, early;
  try {
    if (restore) {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const base = "http://127.0.0.1:" + server.address().port;
      const tabs = ["/active", "/background"].map(title => ({ history: { index: 0,
        entries: [{ url: base + title, title, scrollY: 0, stateJson: null, docKey: 1 }] } }));
      await writeFile(join(profileDir, "session.json"), JSON.stringify({ activeIndex: 0, tabs }));
    }
    start = performance.now();
    await import("../packages/app/dist/launch.js");
    const { createAppShell } = await import("../packages/app/dist/server.js");
    const { RemoteTab } = await import("../packages/app/dist/tab-host.js");
    const importsMs = now();
    for (const name of ["navigate", "applyViewport", "importSessionHistory"]) {
      const original = RemoteTab.prototype[name];
      RemoteTab.prototype[name] = async function (...args) {
        const from = now();
        const frame = await original.apply(this, args);
        events.push({ event: name, id: this.id, from, at: now(), width: frame?.width, height: frame?.height });
        if (restore && name === "importSessionHistory" && this.url.endsWith("/active") && frame) {
          const surface = await this.surface();
          early = { at: now(), digest: digest(surface, viewport) };
        }
        return frame;
      };
    }
    app = createAppShell({ profileDir, waitForViewport: true }, mode === "explicit" ? "engine://home" : undefined);
    disconnect = app.connect(() => {});
    const connectedMs = now();
    const response = await app.resize(viewport);
    const resizedMs = now();
    const active = response.tabs.find(t => t.active);
    if (!active || active.crashed || (restore ? active.title !== "/active" : active.url !== "engine://home")) {
      throw new Error("Unexpected active tab");
    }
    const surface = await app.surface(active.id);
    const surfaceMs = now();
    const hash = digest(surface, viewport);
    if (restore && (early?.digest !== hash || events.some(e => e.path === "/background"))) {
      throw new Error("Restore check failed");
    }
    return { mode, viewport, compiledHome: !!response.frame?.compiledHome, importsMs, connectedMs, resizedMs, surfaceMs, hash, events,
      ...(restore ? { delayMs, early, gapMs: +(surfaceMs - early.at).toFixed(3) } : {}) };
  } finally {
    disconnect?.();
    await app?.close();
    server.close();
    server.closeAllConnections();
    await rm(profileDir, { recursive: true, force: true });
  }
}

async function inspectNative() {
  const profile = await mkdtemp(join(tmpdir(), "shia-native-boot-"));
  const events = [];
  const start = performance.now();
  const child = spawn(process.execPath, ["--experimental-vm-modules",
    fileURLToPath(new URL("../packages/app/dist/launch.js", import.meta.url)), "--native", "--profile", profile],
    { env: { ...process.env, SHIA_RENDER_TRACE: "1", SHIA_NATIVE_JOURNEY: "0",
      SDL_VIDEO_DRIVER: "dummy", SDL_RENDER_DRIVER: "software", SDL_AUDIO_DRIVER: "dummy" } });
  const timeout = setTimeout(() => child.kill("SIGKILL"), 12000);
  try {
    const lines = createInterface({ input: child.stderr });
    lines.on("line", line => {
      if (!line.startsWith("[shia-desktop] {")) {
        if (!line.includes("ExperimentalWarning") && !line.startsWith("(Use ")) console.error(line);
        return;
      }
      const event = JSON.parse(line.slice(line.indexOf("{")));
      if (!["window-renderer", "window-drawn", "window-input-ready", "surface-composition", "presented", "window-exit"].includes(event.event)) return;
      events.push({ ...event, receivedMs: +(performance.now() - start).toFixed(3) });
      if (event.event === "presented") child.kill();
    });
    const [code] = await once(child, "close");
    if (code !== 0 || !["window-drawn", "window-input-ready", "presented"].every(name => events.some(e => e.event === name))) {
      throw new Error("Incomplete desktop launch " + JSON.stringify(events));
    }
    return { driver: "dummy", renderer: "software", events };
  } finally {
    clearTimeout(timeout);
    await rm(profile, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--inspect") {
  console.log(JSON.stringify(await inspect(process.argv[3])));
} else {
  const output = process.argv[2];
  if (!output) throw new Error("Expected report path");
  const report = { platform: process.platform, arch: process.arch, node: process.version, load: loadavg(), cases: [] };
  for (const mode of ["default", "explicit", "restore"]) {
    const { stdout } = await promisify(execFile)(process.execPath,
      ["--experimental-vm-modules", fileURLToPath(import.meta.url), "--inspect", mode], { timeout: 20000 });
    report.cases.push(JSON.parse(stdout.trim().split("\n").at(-1)));
  }
  report.matchingHome = report.cases[0].hash === report.cases[1].hash;
  if (!report.matchingHome) throw new Error("Default and explicit home differ");
  if (process.argv.includes("--native")) report.native = await inspectNative();
  await writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report));
}
