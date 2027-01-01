import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { SessionFile } from "../../packages/app/dist/profile-files.js";

const dest = process.argv[2];
if (!dest) throw new Error("Missing report path");
const dist = fileURLToPath(new URL("../../packages/app/dist/", import.meta.url));
const profile = await mkdtemp(join(tmpdir(), "shia-restore-home-"));
const report = { platform: process.platform, arch: process.arch, node: process.version, load: loadavg(),
  driver: "SDL dummy software", tabs: 10, events: [] };
try {
  const session = new SessionFile(join(profile, "session.json"));
  await session.save({ activeIndex: 5, tabs: Array.from({ length: report.tabs }, (_, i) => ({
    history: { index: 0, entries: [{ url: i === 5 ? "engine://home" : "engine://demo",
      stateJson: null, title: String(i), docKey: 1, scrollY: 0 }] },
  })) });
  const start = performance.now();
  const child = spawn(join(dist, "shia-start"), [dist, process.execPath, "--profile", profile],
    { stdio: ["ignore", "ignore", "pipe"], env: { ...process.env, SDL_VIDEO_DRIVER: "dummy",
      SDL_RENDER_DRIVER: "software", SDL_AUDIO_DRIVER: "dummy", SHIA_RENDER_TRACE: "1", SHIA_NATIVE_JOURNEY: "0" } });
  const timer = setTimeout(() => child.kill("SIGKILL"), 12000);
  try {
    createInterface({ input: child.stderr }).on("line", line => {
      if (!line.startsWith("[shia-desktop] {")) return;
      const event = JSON.parse(line.slice(line.indexOf("{")));
      if (["launcher-window", "native-first-submit", "native-ready", "surface-composition", "presented"].includes(event.event)) {
        report.events.push({ ...event, parentMs: +(performance.now() - start).toFixed(3) });
      }
      if (event.event === "presented") child.kill("SIGTERM");
    });
    const [code] = await once(child, "close");
    assert.equal(code, 0);
  } finally {
    clearTimeout(timer);
  }
  assert.ok(report.events.find(e => e.event === "native-first-submit")?.home);
  assert.ok(report.events.find(e => e.event === "surface-composition")?.reference);
  assert.ok(report.events.find(e => e.event === "presented"));
  const restored = await session.load();
  assert.equal(restored.activeIndex, 5);
  assert.equal(restored.tabs.length, report.tabs);
  console.log(report);
  await writeFile(dest, JSON.stringify(report, null, 2) + "\n");
} finally {
  await rm(profile, { recursive: true, force: true });
}
