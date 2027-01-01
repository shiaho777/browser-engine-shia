import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { getHeapStatistics } from "node:v8";

export const rendererMemoryPath = fileURLToPath(new URL(
  `./renderer-memory-${process.arch}-${process.versions.modules}.node`, import.meta.url));

export function rendererMemoryFlags(): string[] {
  return process.versions.v8.startsWith("13.6.") && !existsSync(rendererMemoryPath)
    ? ["--gc-memory-reducer-start-delay-ms=1500", "--memory-saver-mode"] : [];
}

interface MemoryHooks {
  sendPatchFd?(socket: number, fd: number): boolean;
  mapPatches?(fd: number): SharedArrayBuffer | undefined;
  createExchange?(): number | undefined;
  mapExchange?(fd: number, size: number, video: boolean, slot?: number, version?: number): [SharedArrayBuffer, number, number] | undefined;
  background(reduced: boolean, saveMemory: boolean): void;
  trim(): void;
  pressure?(): void;
  releaseCodec?(relieve?: boolean): void;
  allocateRaster?(size: number): ArrayBuffer | undefined;
  snapshotRaster?: (source: ArrayBuffer) => ArrayBuffer | undefined;
  encodeBand?(source: Uint8ClampedArray, offset: number, total: number): Uint8Array | true | undefined;
  encodeRaster?(source: Uint8ClampedArray): Uint8Array | null | undefined;
  decodeRaster?(source: Uint8Array, size: number, target?: ArrayBuffer): ArrayBuffer | undefined;
}

type MemoryRole = "renderer" | "shell" | "host";

function loadHooks(role: MemoryRole): MemoryHooks | null {
  if (role !== "shell" && process.env["SHIA_RENDERER_CHILD"] !== "1") return null;
  try {
    return createRequire(import.meta.url)(rendererMemoryPath) as MemoryHooks;
  } catch (error) {
    if (process.env["SHIA_RENDER_TRACE"] === "1") console.error("[shia-memory-unavailable]", error);
    return null;
  }
}

let rasterHooks: MemoryHooks | null | undefined;

export function rasterMemory(): MemoryHooks | null {
  if (rasterHooks === undefined) rasterHooks = loadHooks("shell");
  return rasterHooks;
}

export function releaseRasterStorage(buffer: ArrayBuffer): void {
  (buffer as ArrayBuffer & { transfer?(size: number): ArrayBuffer }).transfer?.(0);
}

export function decodeRaster(source: Uint8Array, size: number, target?: ArrayBuffer): Uint8Array | undefined {
  if (size < 128 * 1024 || size > 16 * 1024 * 1024 || source.byteLength > 256 * 1024) return;
  const buffer = rasterMemory()?.decodeRaster?.(source, size, target);
  return buffer ? new Uint8Array(buffer) : undefined;
}

export class RendererMemory {
  #hooks: MemoryHooks | null | undefined;
  #pending: NodeJS.Timeout | undefined;
  #lastRelease = -Infinity;
  #lastSurface: number | undefined;
  #switchedAt = -Infinity;
  #switches = 0;
  #nextPressure = 0;
  #checkPressure = 0;
  #checkSurface = 0;
  #nextSample = 0;
  #retained = 0;
  #backgroundRss = 0;
  #background = false;
  #saving = false;
  #largeWindow = false;
  #lowPriority = false;
  #deferredMode: NodeJS.Timeout | undefined;
  #waitingForIdle = false;
  #unpresented: Set<object> | undefined;
  #foregroundDeadline: NodeJS.Timeout | undefined;
  #foregroundCheck: NodeJS.Immediate | undefined;

  constructor(private readonly busy: () => boolean, private readonly index = 0,
    private readonly role: MemoryRole = "renderer", private readonly beforeTrim?: () => void) {}

  #applyMode(lowPriority: boolean, saving: boolean): void {
    if (this.#saving === saving && this.#lowPriority === lowPriority) return;
    this.#hooks?.background(lowPriority, saving);
    this.#saving = saving;
    this.#lowPriority = lowPriority;
  }

  setBackground(reduced: boolean, crowded = false): void {
    const largeWindow = this.role === "shell" && reduced && crowded;
    if (this.#background === reduced && this.#largeWindow === largeWindow &&
        (reduced || !crowded && !this.#saving)) return;
    if (this.#hooks === undefined) this.#hooks = loadHooks(this.role);
    clearTimeout(this.#deferredMode);
    this.#deferredMode = undefined;
    const rss = reduced || crowded ? process.memoryUsage.rss() : 0;
    const recovering = this.#saving && (!this.#background || this.#largeWindow);
    const threshold = reduced ? 320 : this.role === "shell" ? recovering ? 72 : 84
      : this.role === "renderer" && crowded ? recovering ? 112 : 128 : recovering ? 136 : 160;
    const busyProcess = rss >= threshold * 1024 * 1024;
    const grouped = crowded && this.role === "renderer" && rss >= 128 * 1024 * 1024;
    if (reduced && this.role !== "shell" && !busyProcess && !grouped && this.#hooks) {
      this.#deferredMode = setTimeout(() => {
        this.#deferredMode = undefined;
        this.#applyMode(this.role === "renderer", true);
      }, 96).unref();
    } else {
      this.#applyMode(this.role === "renderer" && reduced, reduced ? this.role !== "shell" || largeWindow : crowded && busyProcess);
    }
    if (!reduced && crowded && busyProcess && this.role === "renderer" &&
        this.#hooks?.pressure) this.afterPageLoad(false, rss);
    if (this.#background === reduced && this.#largeWindow === largeWindow) return;
    this.#largeWindow = largeWindow;
    this.#background = reduced;
    this.#waitingForIdle = false;
    if (reduced) {
      this.#cancelForeground();
      this.#lastSurface = undefined;
      this.#switches = 0;
      this.#checkSurface = 0;
    }
    this.#backgroundRss = reduced ? rss : 0;
    clearTimeout(this.#pending);
    this.#pending = undefined;
    if (!reduced || !this.#hooks) return;
    const grace = this.role === "host" ? 950 : this.role === "shell" ? largeWindow ? 80 : 450
      : busyProcess || grouped ? 65 + (this.index % 4) * 20
      : crowded ? 160 + (this.index % 4) * 25 : 260 + (this.index % 8) * 45;
    this.#pending = setTimeout(() => this.#release(), grace).unref();
  }

  #cancelForeground(): void {
    clearTimeout(this.#foregroundDeadline);
    clearImmediate(this.#foregroundCheck);
    this.#unpresented?.clear();
    this.#foregroundDeadline = this.#foregroundCheck = undefined;
  }

  deferUntilSurface(page: object): void {
    if (this.#background || this.role !== "renderer" || this.#hooks === null) return;
    clearImmediate(this.#foregroundCheck);
    this.#foregroundCheck = undefined;
    (this.#unpresented ??= new Set()).add(page);
    if (this.#foregroundDeadline) return;
    this.#foregroundDeadline = setTimeout(() => {
      this.#cancelForeground();
      this.afterPageLoad(true);
    }, 180).unref();
  }

  surfaceReady(page: object): void {
    if (!this.#unpresented?.delete(page) || this.#unpresented.size) return;
    this.#foregroundCheck = setImmediate(() => {
      this.#cancelForeground();
      this.afterPageLoad(true);
    }).unref();
  }

  abandonSurface(page: object): void {
    if (this.#unpresented?.delete(page) && !this.#unpresented.size) this.#cancelForeground();
  }

  afterPageLoad(foreground = false, measuredRss?: number): void {
    if (this.#background || this.role !== "renderer" || this.#hooks === null) return;
    const now = performance.now();
    if (now < this.#nextPressure || now < this.#checkPressure || this.busy()) return;
    this.#checkPressure = now + 80;
    const mb = 1024 * 1024;
    if ((measuredRss ?? process.memoryUsage.rss()) < (foreground ? 144 : 128) * mb) return;
    const heap = getHeapStatistics();
    const unused = heap.total_heap_size - heap.used_heap_size;
    if (foreground ? unused < 16 * mb && (unused < 8 * mb || heap.external_memory < 24 * mb)
        : unused < 8 * mb && heap.external_memory < 12 * mb) return;
    if (this.#hooks === undefined) this.#hooks = loadHooks(this.role);
    if (!this.#hooks?.pressure) return;
    this.#nextPressure = now + 3000;
    this.#hooks.releaseCodec?.(true);
    this.#hooks.pressure();
  }

  beforeSurface(tab: number): void {
    if (this.#background || this.role !== "shell") return;
    const now = performance.now();
    if (this.#lastSurface === undefined) this.#checkSurface = now + 400;
    if (tab !== this.#lastSurface) {
      this.#lastSurface = tab;
      this.#switches = now - this.#switchedAt <= 500 ? this.#switches + 1 : 1;
      this.#switchedAt = now;
    } else if (now - this.#switchedAt > 500) this.#switches = 0;
    const switching = this.#switches >= 3;
    if (now < this.#nextPressure || !switching && now < this.#checkSurface) return;
    this.#checkSurface = now + 400;
    if (this.#hooks === undefined) this.#hooks = rasterMemory();
    if (!this.#hooks?.pressure) return;
    const usage = process.memoryUsage();
    if (usage.external < (switching ? 10 : 24) * 1024 * 1024 || usage.rss < 80 * 1024 * 1024) return;
    this.#switches = 0;
    this.#nextPressure = now + (switching ? 500 : 1500);
    this.#hooks.pressure();
    if (process.env["SHIA_MEMORY_TRACE"] === "1") {
      console.error("[shia-surface-pressure]", JSON.stringify({ rss: usage.rss, external: usage.external }));
    }
  }

  afterBackgroundWork(): void {
    if (!this.#background || !this.#hooks) return;
    if (this.#waitingForIdle) {
      if (this.busy()) return;
      clearTimeout(this.#pending);
      this.#waitingForIdle = false;
      this.#pending = setTimeout(() => this.#release(), 50).unref();
      return;
    }
    if (this.#pending || performance.now() < this.#nextSample) return;
    if (this.busy()) return;
    this.#nextSample = performance.now() + 5000;
    const heap = getHeapStatistics();
    if (heap.used_heap_size + heap.external_memory < this.#retained + 24 * 1024 * 1024) return;
    this.#pending = setTimeout(() => this.#release(), 80 + (this.index % 8) * 40).unref();
  }

  #release(retry = 0): void {
    this.#pending = undefined;
    if (!this.#background || !this.#hooks) return;
    if (this.busy()) {
      this.#waitingForIdle = true;
      if (retry < 5) this.#pending = setTimeout(() => this.#release(retry + 1), 750 * 2 ** retry).unref();
      return;
    }
    this.#waitingForIdle = false;
    const before = performance.now();
    this.beforeTrim?.();
    const current = process.memoryUsage();
    const rss = current.rss;
    const reclaimed = this.#backgroundRss - rss;
    this.#backgroundRss = 0;
    const mb = 1024 * 1024;
    const reclaimShell = this.#largeWindow && (current.external >= 8 * mb || current.heapTotal - current.heapUsed >= 4 * mb);
    const small = rss < 80 * mb && !reclaimShell ||
      this.role === "host" && current.heapTotal < 12 * mb && current.external < 6 * mb ||
      this.role === "shell" && !this.#largeWindow && rss < 112 * mb && current.external < 12 * mb && current.heapUsed < 48 * mb ||
      this.role === "renderer" && rss <= 128 * mb && reclaimed >= 16 * mb && current.heapTotal + current.external <= 144 * mb;
    const cooldown = this.#lastRelease + 15000 - before;
    const trim = !small && cooldown <= 0;
    if (trim) {
      this.#hooks.trim();
      this.#lastRelease = performance.now();
    } else {
      this.#hooks.releaseCodec?.(this.#largeWindow || rss >= 128 * mb);
      if (!small && current.heapUsed + current.external >= this.#retained + 8 * mb) {
        this.#pending = setTimeout(() => this.#release(), cooldown).unref();
      }
    }
    const finished = performance.now();
    this.#nextSample = Math.max(this.#lastRelease + 15000, finished + 5000);
    const usage = trim ? process.memoryUsage() : current;
    if (cooldown <= 0) this.#retained = usage.heapUsed + usage.external;
    if (process.env["SHIA_RENDER_TRACE"] === "1" || process.env["SHIA_MEMORY_TRACE"] === "1") {
      console.error("[shia-memory]", JSON.stringify({ role: this.role, pid: process.pid, rss, trim, after: process.memoryUsage.rss(),
        durationMs: finished - before, usage }));
    }
  }
}
