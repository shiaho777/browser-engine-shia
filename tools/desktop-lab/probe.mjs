import { spawn, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, symlink, copyFile, readFile, writeFile } from "node:fs/promises";
import { tmpdir, loadavg } from "node:os";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { loadHomeScene } from "../../packages/app/dist/home-scene.js";

const lab = fileURLToPath(new URL(".", import.meta.url));
const dist = resolve(lab, "../../packages/app/dist");
const native = resolve(dist, "../native");
const build = join(dist, "native");
const dest = process.argv[2];
if (!dest || process.platform !== "darwin" || process.arch !== "arm64") {
  throw new Error("Expected a JSON destination on macOS arm64 with the native build available");
}
const scene = await loadHomeScene({ width: 960, height: 682, devicePixelRatio: 1 });
if (!scene) throw new Error("Missing or outdated compiled home");
const { pixels, width, height } = scene.surface();
const root = await mkdtemp(join(tmpdir(), "shia-first-frame-"));
const executable = join(root, "shia-window");

function encode() {
  const rows = new Map();
  const ops = [], offsets = [];
  for (let y = 0; y < height; y++) {
    const line = pixels.subarray(y * width * 4, (y + 1) * width * 4);
    const key = Buffer.from(line).toString("base64");
    if (rows.has(key)) {
      offsets.push(rows.get(key));
      continue;
    }
    rows.set(key, ops.length);
    offsets.push(ops.length);
    const words = new Uint32Array(line.buffer, line.byteOffset, width);
    let start = 0;
    const flush = end => {
      if (end > start) ops.push((end - start) * 2, ...words.subarray(start, end));
    };
    for (let x = 0; x < width;) {
      let end = x + 1;
      while (end < width && words[x] === words[end]) end++;
      if (end - x >= 4) {
        flush(x);
        ops.push((end - x) * 2 + 1, words[x]);
        start = end;
      }
      x = end;
    }
    flush(width);
  }
  const data = values => values.map((v, i) => (i % 32 ? "" : "\n") + v + "u").join(",");
  return {
    uniqueRows: rows.size,
    bytes: (ops.length + offsets.length) * 4 + 32,
    source: `enum { HOME_W = ${width}, HOME_H = ${height} };
static const Uint8 home_hash[] = {${data(Array.from(Buffer.from(scene.hash, "hex")))}};
static const Uint32 offsets[] = {${data(offsets)}};
static const Uint32 ops[] = {${data(ops)}};
`,
  };
}

async function prepare(encoded) {
  await writeFile(join(root, "scene.h"), encoded.source);
  let code = await readFile(join(native, "window.c"), "utf8");
  function insert(anchor, replacement) {
    if (code.split(anchor).length !== 2) throw new Error("Unexpected window definition at " + anchor);
    code = code.replace(anchor, replacement);
  }
  insert("} Desktop;", '} Desktop;\n#include "first-frame.h"');
  insert("} else if (kind == PACKET_BOOKMARK) {", `} else if (kind == 27) {
      if (!local_scene || width != HOME_W || height != HOME_H || length != 32) break;
    } else if (kind == PACKET_BOOKMARK) {`);
  insert("if (packet->kind == PACKET_LOCATION) {", `if (packet->kind == 27) {
        if (!verified || desktop.surface_token || !desktop.surface || !packet->token ||
            SDL_memcmp(home_hash, packet->bytes, 32) || !local_scene) exit(76);
        desktop.last_frame = desktop.surface_token = packet->token;
        mark_start(&desktop, "packet", packet->length + 20);
      } else if (packet->kind == PACKET_LOCATION) {`);
  insert("if (!upload_frame(&desktop, packet)) {", `if (packet->kind == PACKET_SURFACE) mark_start(&desktop, "packet", packet->length + 20);
        if (!upload_frame(&desktop, packet)) {`);
  insert("const bool presented = rendered && SDL_RenderPresent(renderer);", `check_draw(desktop);
  const bool presented = rendered && SDL_RenderPresent(renderer);
  if (presented) after_draw(desktop);`);
  insert("const bool initial_draw = draw(&desktop, 0);", `local_scene = SDL_getenv("SHIA_LAB_HOME") != NULL;
  if (local_scene && !preload(&desktop)) return 77;
  const bool initial_draw = draw(&desktop, 0);`);
  insert("while (running && next_event(&desktop, &event)) {", `probe_input(&desktop);
  while (running && next_event(&desktop, &event)) {`);
  const src = join(root, "window.c");
  await writeFile(src, code);
  const frameworks = ["AppKit", "CoreAudio", "CoreMedia", "CoreVideo", "Cocoa", "UniformTypeIdentifiers",
    "IOKit", "ForceFeedback", "Carbon", "AudioToolbox", "AVFoundation", "Foundation", "GameController",
    "Metal", "QuartzCore", "CoreHaptics"];
  execFileSync("/usr/bin/clang", ["-O3", "-DNDEBUG", "-std=gnu17", "-Wno-deprecated-declarations",
    "-I" + root, "-I" + lab, "-I" + native, "-I_deps/sdl3-build/include-revision", "-I_deps/sdl3-src/include",
    src, "CMakeFiles/shia-window.dir/audio.c.o", "CMakeFiles/shia-window.dir/pointer-macos.m.o",
    "_deps/sdl3-build/libSDL3.a", ...frameworks.flatMap(f => ["-framework", f]), "-o", executable],
    { cwd: build, stdio: "inherit" });
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  for (const mode of ["control", "local"]) {
    const dir = join(root, mode);
    await mkdir(dir);
    await copyFile(join(dist, "launch.js"), join(dir, "launch.js"));
    for (const name of ["build-cache.js", "desktop-engine.js", "native-desktop.js"]) {
      await symlink(join(dist, name), join(dir, name));
    }
    const window = mode === "control" ? join(dist, "window-process.js") : join(lab, "attached-window.mjs");
    await copyFile(window, join(dir, "window-process.js"));
    const location = join(dir, "shia-window.app/Contents/MacOS");
    await mkdir(location, { recursive: true });
    await symlink(executable, join(location, "shia-window"));
  }
}

async function run(mode, delay = 0) {
  const profile = await mkdtemp(join(root, "profile-"));
  const env = { ...process.env, SDL_VIDEO_DRIVER: "dummy", SDL_RENDER_DRIVER: "software", SDL_AUDIO_DRIVER: "dummy",
    SHIA_RENDER_TRACE: "1", SHIA_NATIVE_JOURNEY: "0" };
  delete env.SHIA_LAB_HOME;
  if (mode === "local") env.SHIA_LAB_HOME = scene.hash;
  const events = [], diagnostics = [], children = [];
  const start = performance.now();
  const elapsed = () => +(performance.now() - start).toFixed(3);
  let window, engine, compiled = false;
  function observe(child) {
    children.push(child);
    child.completion = once(child, "close");
    createInterface({ input: child.stderr }).on("line", line => {
      if (line.startsWith("@desktop ")) {
        const [, event, ns, bytes] = line.split(" ");
        events.push({ event, ms: elapsed(), nativeMs: +ns / 1e6, bytes: +bytes });
      } else if (line.startsWith("[shia-desktop] {")) {
        const item = JSON.parse(line.slice(line.indexOf("{")));
        if (item.event === "surface-composition") compiled = item.compiledHome;
        if (item.event === "presented") {
          events.push({ event: "shellAck", ms: elapsed() });
          engine.kill("SIGTERM");
        }
      } else diagnostics.push(line.slice(0, 300));
    });
    return child;
  }
  const timeout = setTimeout(() => children.forEach(c => c.kill("SIGKILL")), 12000);
  try {
    if (mode === "local") {
      window = observe(spawn(executable, ["--audio-pipe"], { env, stdio: ["pipe", "pipe", "pipe", "pipe"] }));
      if (delay) await new Promise(r => setTimeout(r, delay));
    }
    const engineStartMs = elapsed();
    engine = observe(spawn(process.execPath, ["--experimental-vm-modules", join(root, mode, "launch.js"),
      "--native", "--profile", profile], { env, stdio: ["ignore", "ignore", "pipe", "pipe", "pipe", "pipe"] }));
    if (window) {
      window.stdout.pipe(engine.stdio[4]);
      engine.stdio[5].pipe(window.stdin);
      engine.stdio[3].pipe(window.stdio[3]);
    }
    const exits = await Promise.all(children.map(c => c.completion));
    const marks = Object.fromEntries(events.map(e => [e.event, e.ms]));
    const packet = events.find(e => e.event === "packet");
    if (!compiled || exits.some(([code]) => code !== 0) || packet?.bytes !== (mode === "local" ? 52 : pixels.length + 20) ||
        !["home", "toolbar", "ready", "echo", "shellAck", "adopted"].every(name => marks[name] !== undefined) ||
        (delay && !(marks.echo < engineStartMs && marks.home < engineStartMs))) {
      throw new Error(JSON.stringify({ mode, compiled, events, exits, diagnostics: diagnostics.slice(-9) }));
    }
    return { mode, delay, engineStartMs, marks, packetBytes: packet.bytes, events };
  } finally {
    clearTimeout(timeout);
    for (const child of children) if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }
}

try {
  const encoded = encode();
  await prepare(encoded);
  const report = { platform: process.platform, arch: process.arch, node: process.version, load: loadavg(),
    driver: "SDL dummy software", width, height, hash: scene.hash, programBytes: encoded.bytes,
    uniqueRows: encoded.uniqueRows, script: createHash("sha256").update(await readFile(fileURLToPath(import.meta.url))).digest("hex"), runs: [] };
  for (const [mode, delay] of [["control", 0], ["local", 0], ["local", 0], ["control", 0], ["local", 2000]]) {
    const result = await run(mode, delay);
    console.log(mode, delay, result.marks);
    report.runs.push(result);
  }
  await writeFile(dest, JSON.stringify(report, null, 2) + "\n");
} finally {
  await rm(root, { recursive: true, force: true });
}
