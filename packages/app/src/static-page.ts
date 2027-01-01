import * as zlib from "node:zlib";
import { decodeRaster, rasterMemory } from "./renderer-memory.js";
import { promisify } from "node:util";
import type { NetworkResponse } from "@browser-engine/guest";
import type { PageState } from "./page.js";
import type { RendererCheckpoint } from "./renderer-recovery.js";
import { siteIsolationKey } from "./site-isolation.js";

const documents = new WeakMap<object, NetworkResponse>();
const passive = new Set("html head meta title style body article aside header footer main nav section h1 h2 h3 h4 h5 h6 p div span a b em i strong s small u sub sup mark blockquote br hr pre code kbd samp var time ul ol li dl dt dd table thead tbody tfoot tr th td caption col colgroup figure figcaption wbr".split(" "));
const dynamicStyle = /@|\\|\/\*|(?:url|image|image-set|paint|cross-fade)\s*\(|animation|transition|timeline|scroll-behavior|:hover|:active|:focus/i;
const limit = 512 * 1024;

function reusable(response: NetworkResponse): boolean {
  const h = response.headers;
  if (!h || typeof h !== "object") return false;
  let size = 0;
  for (const [key, value] of Object.entries(h)) {
    if (typeof value !== "string" || (size += key.length + value.length) > 32768) return false;
  }
  return response.ok && response.status === 200 && response.body instanceof Uint8Array && response.body.length <= limit &&
    /^text\/html(?:\s*;|$)/i.test(h["content-type"] ?? "") && !response.setCookieHeaders?.length &&
    !["set-cookie", "link", "refresh", "clear-site-data", "content-disposition"].some(name => name in h) &&
    !/no-store|private/i.test(h["cache-control"] ?? "");
}

export function passiveDocument(dom: PageState["dom"], address: string, layout = false): boolean {
  for (const node of dom.nodes.values()) {
    if (layout && (node.shadow !== undefined || (node.styleSheet && node.tag !== "style") || node.customElementIs ||
        node.adoptedStyleSheets?.length || node.inlineStyleSource?.declarationBases?.size ||
        node.templateContent !== undefined || node.embeddedContent || node.prefix)) return false;
    if (node.kind !== "element") continue;
    if (!node.tag || !passive.has(node.tag)) return false;
    if (node.tag === "style" && dynamicStyle.test(node.children.map(id => dom.nodes.get(id)?.text).join(""))) return false;
    for (const [name, value] of node.attrs ?? []) {
      if (/^(?:on|contenteditable$|tabindex$|autofocus$|http-equiv$|popover$|draggable$|background$)/i.test(name) ||
          name === "style" && dynamicStyle.test(value) || name === "href" && !/^https?:$/.test(URL.parse(value, address)?.protocol ?? "")) return false;
    }
  }
  return true;
}

export function rememberStaticDocument(page: PageState, response: NetworkResponse): void {
  if (!page.nativePixels || page.url !== response.url || !reusable(response) || !siteIsolationKey(page.url)) return;
  const { scripts, modulesEvaluated, scriptsLoaded, scriptsFailed, mutations, error } = page.scripts;
  if (scripts || modulesEvaluated || scriptsLoaded || scriptsFailed || mutations || error) return;
  const url = new URL(page.url);
  if (url.username || url.password || url.hash) return;
  if (!passiveDocument(page.dom, page.url)) return;
  documents.set(page.runtime ?? page.dom, response);
}

export function staticDocument(page: PageState): NetworkResponse | undefined {
  return page.scrollX || page.videoScene || page.frame.audio?.length ? undefined : documents.get(page.runtime ?? page.dom);
}

export interface StaticSnapshot {
  readonly kind: "static-snapshot";
  readonly ticket: number;
  readonly reusableProcess: boolean;
  readonly response: NetworkResponse;
  readonly width: number;
  readonly height: number;
  readonly generation: string;
  readonly frameRev: number;
  readonly pixels: Uint8Array;
  readonly compression: number;
}

export const maxRasterBytes = 16 * 1024 * 1024;

export function validSnapshot(data: StaticSnapshot, checkpoint: RendererCheckpoint, origin?: string): boolean {
  const { history, viewport } = checkpoint;
  const { response, width, height } = data;
  return !!origin && !!viewport && history?.entries.length === 1 && history.index === 0 && !checkpoint.uploads?.length &&
    !checkpoint.nestedHistory && !checkpoint.drafts?.length && !!response && history.entries[0]?.url === response.url &&
    siteIsolationKey(response.url) === origin && reusable(response) && Number.isSafeInteger(width) && width > 0 &&
    Number.isSafeInteger(height) && height > 0 && width * height * 4 <= maxRasterBytes &&
    width === Math.round(viewport.width * (viewport.devicePixelRatio ?? 1)) && height === Math.round(viewport.height * (viewport.devicePixelRatio ?? 1)) &&
    data.pixels instanceof Uint8Array && data.pixels.length > 0 && data.pixels.length <= limit &&
    (data.compression === 1 || data.compression === 2 && !!unzstd) &&
    Number.isSafeInteger(data.frameRev) && typeof data.generation === "string" && data.generation.length <= 128;
}

const packed = new WeakMap<Uint8ClampedArray, Pick<StaticSnapshot, "pixels" | "compression">>();
const inflate = promisify(zlib.inflateRaw);
const unzstd = typeof zlib.zstdDecompress === "function" ? promisify(zlib.zstdDecompress) : undefined;

function compressRaster(raster: Uint8ClampedArray, live: boolean): Pick<StaticSnapshot, "pixels" | "compression"> | undefined {
  if (live && unzstd) {
    const encoded = rasterMemory()?.encodeRaster?.(raster);
    if (encoded === null) return;
    if (encoded) return { pixels: encoded, compression: 2 };
  }
  const bytes = Buffer.from(raster.buffer, raster.byteOffset, raster.byteLength);
  const compression = unzstd ? 2 : 1;
  const pixels = unzstd ? zlib.zstdCompressSync(bytes, {
    chunkSize: live ? 65536 : 16384,
    params: { [zlib.constants.ZSTD_c_compressionLevel]: live ? -2 : 1 },
  }) : zlib.deflateRawSync(bytes, { level: 1 });
  if (pixels.length > limit || pixels.length * 2 > bytes.length) return;
  return { pixels, compression };
}

export function packStaticPixels(raster: Uint8ClampedArray, cache = true): Pick<StaticSnapshot, "pixels" | "compression"> | undefined {
  if (!raster.byteLength || raster.byteLength > maxRasterBytes) return;
  const found = cache && packed.get(raster);
  if (found) return found;
  const result = compressRaster(raster, false);
  if (cache && result) packed.set(raster, result);
  return result;
}

function lowVariation(raster: Uint8ClampedArray | Uint8Array): boolean {
  if (raster.byteOffset % 4 || raster.byteLength % 4) return false;
  const words = new Uint32Array(raster.buffer, raster.byteOffset, raster.byteLength / 4);
  const step = Math.max(2, Math.floor((words.length - 1) / 128));
  let varied = 0;
  for (let i = 0; i < 128; i++) {
    if (words[i * step] !== words[i * step + 1] && ++varied > 32) return false;
  }
  return true;
}

export function packLiveSurface(raster: Uint8ClampedArray): Pick<StaticSnapshot, "pixels" | "compression"> | undefined {
  if (!unzstd || raster.byteLength < 512 * 1024 || raster.byteLength > 16 * 1024 * 1024 || !lowVariation(raster)) return;
  return compressRaster(raster, true);
}

export function packLivePatch(packet: Buffer): Uint8Array | undefined {
  if (!unzstd || packet.length < 128 * 1024 || packet.length > 4 * 1024 * 1024 || !lowVariation(packet)) return;
  const packed = compressRaster(new Uint8ClampedArray(packet.buffer, packet.byteOffset, packet.length), true);
  if (!packed) return;
  const bytes = Buffer.allocUnsafeSlow(packed.pixels.length + 4);
  bytes.writeUInt32LE(packet.length, 0);
  bytes.set(packed.pixels, 4);
  return bytes;
}

export function unpackLivePatch(bytes: Uint8Array, size: number): Promise<Uint8Array> {
  if (bytes.length < 5) throw new Error("Incomplete compressed surface update");
  const length = new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0, true);
  if (length < 128 * 1024 || length > 4 * 1024 * 1024 || length >= size || length % 4) {
    throw new Error("Invalid compressed surface update");
  }
  return unpackStaticPixels(bytes.subarray(4), 2, length);
}

export async function unpackStaticPixels(bytes: Uint8Array, compression: number, size: number, target?: ArrayBuffer): Promise<Uint8Array> {
  if (!Number.isSafeInteger(size) || size <= 0 || size > maxRasterBytes || !bytes.length || bytes.length > limit) {
    throw new RangeError("Invalid static raster size");
  }
  if (compression === 2 && unzstd && size <= 4 * 1024 * 1024) {
    const mapped = decodeRaster(bytes, size, target);
    if (mapped) return mapped;
  }
  const options = { chunkSize: Math.max(64, size + 1), maxOutputLength: size };
  const pixels = compression === 2 && unzstd
    ? await unzstd(bytes, { ...options, params: { [zlib.constants.ZSTD_d_windowLogMax]: 24 } })
    : compression === 1 ? await inflate(bytes, options) : null;
  if (!pixels || pixels.length !== size) throw new Error("Invalid static raster");
  return pixels;
}
