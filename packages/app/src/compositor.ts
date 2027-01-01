import { setImmediate as yieldTurn } from "node:timers/promises";
import { readBandParts, readBands, saveBands, type SceneBands } from "./scene-bands.js";
import { releaseRasterStorage } from "./renderer-memory.js";
import { Worker, parentPort, workerData } from "node:worker_threads";
import { applySurfacePatch, markScroll, scrollOffset, copySurfaceRows, fullWidthPatchRows, overlayChanges, patchRowsMatch, packSurface, patchPixelBytes } from "./surface-patch.js";

interface Submission {
  readonly ownedPacket?: boolean;
  readonly scrollRows?: number;
  readonly width: number;
  readonly height: number;
  readonly generation: string;
  readonly pixels: Uint8Array;
  readonly patch: boolean;
  readonly base: string | null;
  readonly token: number;
}

type Recovery = Pick<Submission, "width" | "height" | "generation">;

interface Composition {
  readonly scroll?: boolean;
  readonly patch: boolean;
  readonly pixels: Uint8Array;
}

type Layer = SceneBands | RasterLayer;

interface RasterLayer extends Recovery {
  readonly row?: number;
  readonly blocks: readonly Uint8Array[];
}

interface Output {
  readonly frame: Composition;
  readonly layer?: Layer;
}

const MAX_RETAINED = 32 * 1024 * 1024;
const BLOCK_SIZE = 256 * 1024;

function scrollingFrame(raw: Buffer, old: RasterLayer, delta: number, token: number): Buffer | undefined {
  const { width, height } = old;
  if (!Number.isInteger(delta) || !delta || Math.abs(delta) * 2 > height) return;
  const stride = width * 4;
  const rows = Math.max(1, Math.floor(BLOCK_SIZE / stride));
  const regions: [number, number, number, number][] = [];
  let changed = 0;
  for (let y = 0; y < height;) {
    const end = Math.min(y + 8, height);
    let same = y + delta >= 0 && end + delta <= height;
    for (let i = y; same && i < end;) {
      const at = (i + delta + (old.row ?? 0)) % height;
      const index = Math.floor(at / rows);
      const n = Math.min(end - i, rows - at % rows, height - at);
      const offset = at % rows * stride;
      if (raw.compare(old.blocks[index]!, offset, offset + n * stride, i * stride, (i + n) * stride)) same = false;
      i += n;
    }
    if (!same) {
      changed += end - y;
      if (changed * 2 > height) return;
      const prior = regions.at(-1);
      if (prior && prior[1] + prior[3] === y) prior[3] += end - y;
      else if (regions.length >= 8) return;
      else regions.push([0, y, width, end - y]);
    }
    y = end;
  }
  if (changed * stride + 24 + 16 * regions.length >= raw.length) return;
  const packet = packSurface(raw, width, regions, changed * stride, token);
  markScroll(packet, delta);
  return packet;
}

function rotatedUpdate(old: RasterLayer, generation: string, delta: number, raw: Buffer,
  changes: ReturnType<typeof applySurfacePatch>): RasterLayer {
  const { width, height } = old;
  const row = ((old.row ?? 0) + delta + height) % height;
  const blocks = old.blocks.slice();
  const stride = width * 4;
  let top = -row;
  for (let i = 0; i < blocks.length; ++i) {
    const source = blocks[i]!;
    const bottom = top + source.byteLength / stride;
    if (changes.some(([, y, , h]) => y < bottom && y + h > top || y < bottom + height && y + h > top + height)) {
      const block = Buffer.from(new SharedArrayBuffer(source.byteLength));
      block.set(source);
      copySurfaceRows(raw, changes, width, top, bottom, block);
      if (top < 0) copySurfaceRows(raw, changes, width, top + height, bottom + height, block);
      blocks[i] = block;
    }
    top = bottom;
  }
  return { generation, row, width, height, blocks };
}

function logicalBlocks(layer: RasterLayer): readonly Uint8Array[] {
  if (!layer.row) return layer.blocks;
  const offset = layer.row * layer.width * 4;
  const blockSize = layer.blocks[0]!.byteLength;
  const index = Math.floor(offset / blockSize);
  const block = layer.blocks[index]!;
  const within = offset % blockSize;
  return [block.subarray(within), ...layer.blocks.slice(index + 1), ...layer.blocks.slice(0, index),
    ...(within ? [block.subarray(0, within)] : [])];
}

function submit({ width, height, pixels, patch, base, generation, token, scrollRows }: Submission, previous?: Layer): Output {
  const raw = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  const size = width * height * 4;
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || !Number.isSafeInteger(size) ||
      width <= 0 || height <= 0 || !patch && raw.length !== size) throw new Error("Invalid frame dimensions");
  const old = previous && token && previous.width === width && previous.height === height &&
    previous.generation === base ? previous : undefined;
  let frame: Composition = { pixels, patch };
  let changes: ReturnType<typeof applySurfacePatch> | undefined;
  if (patch) {
    if (!token || !base) throw new Error("Surface patch without a presented base");
    changes = applySurfacePatch(raw, width, height);
    raw.writeUInt32LE(token, 0);
    const delta = scrollOffset(raw, height);
    if (delta) frame = { pixels, patch, scroll: true };
    if (old && "blocks" in old && (delta || old.row)) {
      return { frame, layer: rotatedUpdate(old, generation, delta, raw, changes) };
    }
    if (delta) return { frame };
    if (!old) return { frame };
  }
  if (!generation) return { frame };
  if (size > MAX_RETAINED) {
    const layer = saveBands(width, height, generation, raw, MAX_RETAINED, changes, old && "bands" in old ? old : undefined);
    return layer ? { frame, layer } : { frame };
  }
  if (old && "bands" in old) return { frame };
  const shifted = !patch && old && scrollRows ? scrollingFrame(raw, old, scrollRows, token) : undefined;
  if (shifted && old) {
    frame = { pixels: shifted, patch: true, scroll: true };
    return { frame, layer: rotatedUpdate(old, generation, scrollRows!, shifted, applySurfacePatch(shifted, width, height)) };
  }
  if (!patch && old && !old.row) {
    const rects = overlayChanges(raw, old.blocks, width, height);
    const bytes = patchPixelBytes(rects, width, height);
    if (bytes !== undefined) {
      frame = { pixels: packSurface(raw, width, rects, bytes, token), patch: true };
      changes = rects;
    }
  }
  const stride = width * 4;
  const rows = Math.max(1, Math.floor(BLOCK_SIZE / stride));
  const blocks: Uint8Array[] = [];
  for (let top = 0; top < height; top += rows) {
    const bottom = Math.min(height, top + rows);
    const prior = old?.blocks[blocks.length];
    if (prior && changes && !changes.some(([, y, , h]) => y < bottom && y + h > top)) {
      blocks.push(prior);
      continue;
    }
    const source = patch && changes ? fullWidthPatchRows(raw, changes, width, top, bottom)
      : raw.subarray(top * stride, bottom * stride);
    const adjacent = blocks[blocks.length - 1];
    if (source && adjacent?.byteLength === source.byteLength && source.equals(adjacent)) {
      blocks.push(adjacent);
      continue;
    }
    if (prior && (source ? source.equals(prior) : changes && patchRowsMatch(raw, changes, width, top, bottom, prior))) {
      blocks.push(prior);
      continue;
    }
    const block = Buffer.from(new SharedArrayBuffer((bottom - top) * stride));
    if (source) block.set(source);
    else if (prior && changes) {
      if (!changes.some(([x, y, w, h]) => x === 0 && w === width && y <= top && y + h >= bottom)) block.set(prior);
      copySurfaceRows(raw, changes, width, top, bottom, block);
    } else throw new Error("Missing composition base");
    blocks.push(block);
  }
  return { frame, layer: { width, height, generation, blocks } };
}

if (parentPort && (workerData as { surfaceCompositor?: boolean } | null)?.surfaceCompositor) {
  const channel = parentPort;
  channel.on("message", ({ job, previous }: { job: Submission; previous?: Layer }) => {
    try {
      const result = submit(job, previous);
      if (result.frame.pixels.buffer !== job.pixels.buffer && job.pixels.buffer instanceof ArrayBuffer) {
        releaseRasterStorage(job.pixels.buffer);
      }
      channel.postMessage(result, [result.frame.pixels.buffer as ArrayBuffer]);
    } catch (error) {
      channel.postMessage({ error: String(error) });
    }
  });
}

export class SurfaceCompositor {
  #worker: Worker | undefined;
  #layer: Layer | undefined;
  #unretained: Recovery | undefined;
  #revision = 0;
  #occluded = false;
  #timer: NodeJS.Timeout | undefined;
  #pending: { request: Recovery; current: () => boolean; resolve: (frame: Composition) => void; reject: (error: Error) => void } | undefined;

  #start(): Worker {
    const worker = new Worker(new URL("./compositor.js", import.meta.url), { workerData: { surfaceCompositor: true } });
    this.#worker = worker;
    worker.on("message", (result: Output | { error: string }) => {
      if (worker !== this.#worker || !this.#pending) {
        if ("frame" in result && result.frame.pixels.buffer instanceof ArrayBuffer) releaseRasterStorage(result.frame.pixels.buffer);
        return;
      }
      const pending = this.#pending;
      this.#pending = undefined;
      worker.unref();
      this.#scheduleIdle();
      if ("error" in result) pending?.reject(new Error(result.error));
      else if (pending) {
        try {
          if (pending.current()) {
            this.#layer = result.layer;
            const request = pending.request;
            this.#unretained = !result.layer && (this.#unretained || request.width * request.height * 4 > MAX_RETAINED)
              ? request : undefined;
          }
          pending.resolve(result.frame);
        } catch (error) {
          pending.reject(error instanceof Error ? error : new Error(String(error)));
        }
      }
    });
    const fail = (error: Error) => {
      if (worker === this.#worker) this.suspend(error);
    };
    worker.once("error", fail);
    worker.once("exit", () => fail(new Error("Compositor stopped")));
    return worker;
  }

  async compose(job: Submission, current = () => true): Promise<Composition> {
    if (this.#pending) throw new Error("Presentation already in flight");
    const pixels = job.pixels;
    const owned = pixels.buffer instanceof ArrayBuffer && (job.ownedPacket || pixels.byteLength === pixels.buffer.byteLength) ? pixels : Uint8Array.from(pixels);
    clearTimeout(this.#timer);
    const worker = this.#worker ?? this.#start();
    return new Promise((resolve, reject) => {
      this.#revision++;
      this.#pending = { current, request: { generation: job.generation, width: job.width, height: job.height }, resolve, reject };
      worker.ref();
      this.#timer = setTimeout(() => {
        if (worker === this.#worker && this.#pending) this.suspend(new Error("Composition timed out"));
      }, 2500).unref();
      try {
        const previous = this.#layer?.generation === job.base ? this.#layer : undefined;
        worker.postMessage({ job: { ...job, pixels: owned }, previous }, [owned.buffer as ArrayBuffer]);
      } catch (error) {
        this.suspend(error instanceof Error ? error : new Error(String(error)));
      }
    });
  }

  presentedByWindow(request: Recovery): void {
    this.#revision++;
    this.#layer = undefined;
    this.#unretained = request;
  }

  needsFullFrame({ width, height, generation }: Recovery): boolean {
    const layer = this.#layer ?? this.#unretained;
    return !layer || !generation || layer.generation !== generation || layer.width !== width || layer.height !== height;
  }

  async restoreParts(request: Recovery): Promise<readonly Uint8Array[] | null> {
    const layer = this.#layer;
    if (!layer || this.#pending || request.width !== layer.width || request.height !== layer.height ||
        request.generation !== layer.generation) return null;
    if (!("bands" in layer)) return logicalBlocks(layer);
    const revision = this.#revision;
    const valid = () => this.#revision === revision && this.#layer === layer && !this.#pending;
    try {
      const parts = await readBandParts(layer, valid);
      return valid() ? parts : null;
    } catch {
      if (valid()) this.#layer = undefined;
      return null;
    }
  }

  async restore(request: Recovery): Promise<Composition | null> {
    const layer = this.#layer;
    if (!layer || this.#pending || request.width !== layer.width || request.height !== layer.height ||
        request.generation !== layer.generation) return null;
    const revision = ++this.#revision;
    const valid = () => this.#revision === revision && this.#layer === layer && !this.#pending;
    if (layer.width * layer.height >= 1024 * 1024) {
      await yieldTurn();
      if (!valid()) return null;
    }
    if ("bands" in layer) {
      try {
        const pixels = await readBands(layer, valid);
        if (pixels && valid()) return { pixels, patch: false };
      } catch {
        if (valid()) this.#layer = undefined;
      }
      return null;
    }
    const pixels = new Uint8Array(layer.width * layer.height * 4);
    let offset = 0;
    let nextYield = 4 * 1024 * 1024;
    for (const block of logicalBlocks(layer)) {
      if (offset >= nextYield) {
        await yieldTurn();
        if (!valid()) {
          releaseRasterStorage(pixels.buffer);
          return null;
        }
        nextYield = offset + 4 * 1024 * 1024;
      }
      pixels.set(block, offset);
      offset += block.byteLength;
    }
    return { pixels, patch: false };
  }

  setOccluded(value: boolean): void {
    if (value === this.#occluded) return;
    this.#occluded = value;
    this.#scheduleIdle();
  }

  #scheduleIdle(): void {
    if (this.#pending || !this.#worker) return;
    clearTimeout(this.#timer);
    this.#timer = setTimeout(() => this.suspend(), this.#occluded ? 500 : 15000).unref();
  }

  suspend(error = new Error("Composition cancelled")): void {
    clearTimeout(this.#timer);
    const worker = this.#worker;
    this.#worker = undefined;
    this.#revision++;
    this.#pending?.reject(error);
    this.#pending = undefined;
    void worker?.terminate();
  }

  close(error = new Error("Composition cancelled")): void {
    this.#layer = undefined;
    this.#unretained = undefined;
    this.suspend(error);
  }
}
