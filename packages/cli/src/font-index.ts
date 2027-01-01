import { readdirSync, lstatSync, readFileSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import { createRequire } from "node:module";
import type { systemFontMatch, SfntFaceInfo } from "@browser-engine/font/catalog";

let reader: typeof import("@browser-engine/font/catalog") | undefined;
function fontReader(): typeof import("@browser-engine/font/catalog") {
  return reader ??= createRequire(import.meta.url)("@browser-engine/font/catalog") as typeof import("@browser-engine/font/catalog");
}

interface FontInfo {
  readonly modified: number;
  readonly size: number;
  readonly faces: readonly SfntFaceInfo[];
}

export type SystemFontEntry = [string, FontInfo];
export type SystemFontIndex = Map<string, FontInfo>;
const entries: SystemFontIndex = new Map();
let checked = -Infinity;
type UiFont = NonNullable<ReturnType<NonNullable<typeof systemFontMatch>>>;
let catalog: { systemFonts: SystemFontIndex; systemUiFont?: UiFont } | undefined;
let payload: { systemFonts: string; systemUiFont?: UiFont } | undefined;

function preloadIndex(): SystemFontIndex | undefined {
  if (process.platform !== "darwin") return;
  try {
    const url = new URL("../../app/dist/renderer-cache/system-fonts-v1.json", import.meta.url);
    const cached = JSON.parse(readFileSync(url, "utf8")) as { release: string; fonts: SystemFontEntry[] };
    if (cached.release === release() && Array.isArray(cached.fonts) && cached.fonts.length <= 4096) {
      const seed = new Map(cached.fonts);
      for (const [path, info] of seed) {
        if (!Array.isArray(info.faces) || info.faces.some((face: SfntFaceInfo) => !face || !Number.isSafeInteger(face.faceIndex) ||
            face.family !== null && typeof face.family !== "string")) seed.delete(path);
      }
      return seed;
    }
  } catch { return; }
  return;
}

export function systemFontIndex(fresh = false): SystemFontIndex {
  const now = performance.now();
  if (!fresh && now - checked < 30000) return entries;
  const seed = !fresh && checked === -Infinity ? preloadIndex() : undefined;
  checked = now;
  if (scanIndex(entries, fresh, seed)) {
    catalog = undefined;
    payload = undefined;
  }
  return entries;
}

export function localRendererIndex(readFaces: typeof import("@browser-engine/font/catalog").readSfntFaceInfoFromFile): SystemFontIndex {
  const index: SystemFontIndex = new Map();
  scanIndex(index, false, preloadIndex(), readFaces);
  return index;
}

function scanIndex(entries: SystemFontIndex, fresh: boolean, seed?: SystemFontIndex,
    readFaces?: typeof import("@browser-engine/font/catalog").readSfntFaceInfoFromFile): boolean {
  let changed = false;
  const seen = new Set<string>();
  const roots = process.platform === "darwin" ? ["/System/Library/Fonts", "/System/Library/Fonts/Supplemental"]
    : process.platform === "linux" ? ["/usr/share/fonts", "/usr/local/share/fonts"] : [];
  const trusted = (path: string) => {
    try {
      const stat = lstatSync(path);
      if (stat.uid === 0 && (stat.mode & 0o022) === 0) return stat;
    } catch { return; }
    return;
  };
  let remaining = 16384;
  const scratch = new Uint8Array(16 * 1024);
  const scan = (root: string, depth: number) => {
    if (remaining <= 0 || seen.size >= 4096 || !trusted(root)?.isDirectory()) return;
    let names: string[];
    try { names = readdirSync(root); } catch { return; }
    const children: string[] = [];
    for (const name of names) {
      if (--remaining < 0 || seen.size >= 4096) break;
      const path = join(root, name);
      if (!/\.(ttf|ttc|otf)$/i.test(name)) {
        if (depth > 0) children.push(path);
        continue;
      }
      const file = trusted(path);
      if (!file?.isFile()) continue;
      try {
        const old = fresh ? undefined : entries.get(path) ?? seed?.get(path);
        if (old?.modified !== file.mtimeMs || old.size !== file.size || !Array.isArray(old.faces)) {
          entries.set(path, { modified: file.mtimeMs, size: file.size, faces: (readFaces ?? fontReader().readSfntFaceInfoFromFile)(path, scratch) });
          changed = true;
        } else if (seed) {
          entries.set(path, old);
        }
        seen.add(path);
      } catch { continue; }
    }
    for (const path of children) scan(path, depth - 1);
  };
  for (const root of roots) scan(root, process.platform === "linux" ? 6 : 0);
  for (const path of entries.keys()) if (!seen.has(path)) {
    entries.delete(path);
    changed = true;
  }
  return changed;
}

export function rendererFontCatalog() {
  const systemFonts = systemFontIndex();
  if (!catalog) {
    const systemUiFont = fontReader().systemFontMatch?.("", "", "");
    catalog = { systemFonts, ...(systemUiFont ? { systemUiFont } : {}) };
  }
  return catalog;
}

export function rendererFontPayload() {
  const { systemFonts, systemUiFont } = rendererFontCatalog();
  return payload ??= { systemFonts: JSON.stringify([...systemFonts]), ...(systemUiFont ? { systemUiFont } : {}) };
}
