import { createHash } from "node:crypto";
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync, rmSync } from "node:fs";
import { release } from "node:os";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { zstdCompressSync } from "node:zlib";

const dist = resolve(process.argv[2], "app/dist");
const load = name => import(pathToFileURL(resolve(dist, name)).href);
const { TabHost } = await load("tab-host.js");
const { TabSession } = await load("tab-session.js");
const { HOME_HTML, HOME_URL } = await load("home.js");
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const directory = resolve(dist, "renderer-cache");
mkdirSync(directory, { recursive: true });
const deadline = setTimeout(() => { throw new Error("Home compilation timed out"); }, 30000);
const ops = [], offsets = [], records = [], rows = new Map();
const data = values => values.map((v, i) => (i % 24 ? "" : "\n") + v + "u").join(",");
try {
  for (const scale of [1, 2]) await compile(scale);
  publish("home-program.h", [
    '#define SHIA_HOME_RELEASE ' + JSON.stringify(release()),
    'static const Uint32 home_ops[] = {' + data(ops) + '};',
    'static const Uint32 home_rows[] = {' + data(offsets) + '};',
    'static const HomeFrame home_frames[] = {', ...records, '};', '',
  ].join("\n"));
} finally {
  clearTimeout(deadline);
}

function publish(name, contents) {
  const file = resolve(directory, name);
  if (name === "home-program.h" && existsSync(file) && readFileSync(file, "utf8") === contents) return;
  const temporary = file + "." + process.pid + ".tmp";
  try {
    writeFileSync(temporary, contents);
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function encode(bytes, w, h, hash, base) {
  records.push(`{ ${w}, ${h}, ${offsets.length}, ${base}, { ${data([...Buffer.from(hash, "hex")])} } },`);
  for (let y = 0; y < h; y++) {
    const row = bytes.subarray(y * w * 4, (y + 1) * w * 4);
    const key = digest(row);
    if (rows.has(key)) {
      offsets.push(rows.get(key));
      continue;
    }
    rows.set(key, ops.length);
    offsets.push(ops.length);
    const words = new Uint32Array(row.buffer, row.byteOffset, w);
    let start = 0;
    const flush = end => {
      if (end > start) ops.push((end - start) * 2, ...words.subarray(start, end));
    };
    for (let x = 0; x < w;) {
      let end = x + 1;
      while (end < w && words[end] === words[x]) end++;
      if (end - x >= 4) {
        flush(x);
        ops.push((end - x) * 2 + 1, words[x]);
        start = end;
      }
      x = end;
    }
    flush(w);
  }
}

async function compile(scale) {
  const viewport = { width: 960, height: 682, devicePixelRatio: scale };
  const host = new TabHost({ nativeSurface: true });
  const tab = host.active;
  const layout = new TabSession();
  const w = viewport.width * scale, h = viewport.height * scale;
  const regions = [], frames = [], images = [];
  async function capture() {
    const surface = await tab.surface();
    const pixels = surface.pixels;
    if (surface.patch || !pixels || surface.width !== w || surface.height !== h ||
        pixels.length !== w * h * 4 || !pixels.some(value => value !== pixels[0])) throw new Error("Invalid home frame");
    const hash = digest(pixels);
    if (frames.length && hash === frames[0].hash) throw new Error("Missing card hover");
    encode(pixels, w, h, hash, frames.length === 0 ? 1 : 0);
    const image = zstdCompressSync(pixels);
    images.push(image);
    frames.push({ hash, length: image.length });
    return frames.length - 1;
  }
  try {
    const opts = { viewport, push: true, keepAlive: true };
    const frame = await tab.navigate(HOME_URL, opts);
    if (frame.url !== HOME_URL || frame.scriptError || frame.scriptsFailed) throw new Error("Invalid compiled home");
    await capture();
    await layout.navigate(HOME_URL, opts);
    const document = layout.context.globals.document;
    for (const el of document.querySelectorAll("a, input, button")) {
      const { x, y, width, height } = el.getBoundingClientRect();
      const hit = await tab.movePointer(x + width / 2, y + height / 2, false);
      const href = el.getAttribute("href");
      if (hit.href !== href || width <= 0 || height <= 0 || (el.tagName === "INPUT" && hit.cursor !== "text")) {
        throw new Error("Home layout and renderer disagree");
      }
      const state = el.className === "card" ? await capture() : 0;
      regions.push({ x, y, width, height, state, href, cursor: hit.cursor, tag: el.tagName.toLowerCase() });
    }
    if (frames.length !== 5 || regions.length !== 8) throw new Error("Review new home interactions");
    await tab.movePointer(-1, -1, true);
    if (digest((await tab.surface()).pixels) !== frames[0].hash) throw new Error("Home did not revert");
    const header = { version: 2, platform: process.platform, release: release(), source: digest(HOME_HTML),
      w, h, title: frame.title, contentHeight: frame.contentHeight ?? viewport.height, regions, frames };
    const body = Buffer.concat([Buffer.from(JSON.stringify(header) + "\n"), ...images]);
    publish("home-" + scale + ".bin", Buffer.concat([Buffer.from(digest(body), "hex"), body]));
  } finally {
    layout.dispose();
    await host.dispose();
  }
}
