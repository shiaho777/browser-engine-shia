import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { release } from "node:os";
import { zstdDecompressSync } from "node:zlib";
import { currentArtifact } from "./build-cache.js";
import { HOME_HTML } from "./home.js";
import type { EngineViewport } from "./host-api.js";

const digest = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex");

interface Region {
  x: number;
  y: number;
  width: number;
  height: number;
  state: number;
  cursor: "default" | "pointer" | "text";
  href: string | null;
  tag: string;
}

async function readScene(scale: number) {
  const name = "./renderer-cache/home-" + scale + ".bin";
  if (!currentArtifact(name)) return null;
  const data = await readFile(new URL(name, import.meta.url));
  if (digest(data.subarray(32)) !== data.toString("hex", 0, 32)) return null;
  const start = data.indexOf(10, 32);
  if (start < 33 || start > 8192) return null;
  const meta = JSON.parse(data.toString("utf8", 32, start));
  const width = 960 * scale;
  const height = 682 * scale;
  const bytes = width * height * 4;
  if (meta.version !== 2 || meta.platform !== process.platform || meta.release !== release() ||
      meta.source !== digest(HOME_HTML) || meta.w !== width || meta.h !== height ||
      typeof meta.title !== "string" || !Number.isFinite(meta.contentHeight)) return null;
  if (!Array.isArray(meta.frames) || meta.frames.length !== 5 || !Array.isArray(meta.regions) || meta.regions.length !== 8) return null;
  let offset = start + 1;
  const frames: { hash: string; image: Buffer }[] = [];
  for (const { hash, length } of meta.frames) {
    if (!Number.isSafeInteger(length) || length <= 0 || length > bytes || !/^[0-9a-f]{64}$/.test(hash)) return null;
    frames.push({ hash, image: data.subarray(offset, offset + length) });
    offset += length;
  }
  const regions: Region[] = meta.regions;
  if (offset !== data.length || regions.some(r => ![r.x, r.y, r.width, r.height].every(Number.isFinite) ||
      r.width <= 0 || r.height <= 0 || !Number.isInteger(r.state) || !frames[r.state] ||
      !["default", "pointer", "text"].includes(r.cursor) || typeof r.tag !== "string" ||
      (r.href !== null && (typeof r.href !== "string" || !r.href.startsWith("engine://"))))) return null;
  const hash = frames[0]!.hash;
  return {
    scale, hash, bytes,
    hit: (x: number, y: number) => regions.find(r => x >= r.x && x < r.x + r.width && y >= r.y && y < r.y + r.height),
    reference: (state: number) => frames[state]!.hash,
    matches: (pixels: Uint8Array | null) => pixels?.byteLength === bytes && digest(pixels) === hash,
    title: String(meta.title), contentHeight: Number(meta.contentHeight),
    surface(state = 0) {
      const frame = frames[state]!;
      const rgba = zstdDecompressSync(frame.image, { maxOutputLength: bytes });
      if (rgba.length !== bytes || digest(rgba) !== frame.hash) throw new Error("Invalid home pixels");
      const pixels = rgba.byteOffset === 0 && rgba.byteLength === rgba.buffer.byteLength
        ? new Uint8Array(rgba.buffer) : Uint8Array.from(rgba);
      return {
        kind: "surfaceReply" as const, width, height, frameRev: 0, generation: "home-" + frame.hash,
        pixels, patch: false, compression: 0, journey: null,
      };
    },
  };
}

export type HomeScene = NonNullable<Awaited<ReturnType<typeof readScene>>>;
const scenes = new Map<number, Promise<HomeScene | null>>();

export function homeScale(viewport: EngineViewport): number {
  const scale = viewport.devicePixelRatio ?? 1;
  return viewport.width === 960 && viewport.height === 682 && (scale === 1 || scale === 2) &&
    viewport.prefersColorScheme !== "dark" && !viewport.prefersReducedMotion ? scale : 0;
}

export function loadHomeScene(viewport: EngineViewport): Promise<HomeScene | null> {
  const scale = homeScale(viewport);
  if (!scale) return Promise.resolve(null);
  const pending = scenes.get(scale) ?? readScene(scale).catch(() => null);
  scenes.set(scale, pending);
  return pending;
}
