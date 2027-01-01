import { surfaceRegions, scrollOffset } from "./surface-patch.js";
import type { SurfaceReply } from "@browser-engine/ipc";

const stride = 1 << 20;
const header = 64;
const slots = 4;
const fullSize = 16 << 20;
const fullStart = stride * slots;

function slotOf(pixels: Uint8Array): number {
  return pixels.byteOffset === fullStart ? slots : (pixels.byteOffset - header) / stride;
}

export interface MappedPatch {
  readonly kind: "mapped-patch";
  readonly id: number;
  readonly slot: number;
  readonly full: boolean;
  readonly sequence: number;
  readonly length: number;
  readonly width: number;
  readonly height: number;
  readonly frameRev: number;
  readonly generation: string;
}

export class PatchWriter {
  readonly #status: Int32Array;
  #sequence = 0;
  readonly #owners: (object | undefined)[] = [];

  constructor(private readonly buffer: SharedArrayBuffer) {
    this.#status = new Int32Array(buffer, 0, slots + 1);
  }

  reserve(owner: object, length: number): Buffer | undefined {
    if (length < 1024 || length > fullSize - header) return;
    const wide = length > stride - header;
    if (wide && this.buffer.byteLength < fullStart + header + length) return;
    for (let i = wide ? slots : 0; i < (wide ? slots + 1 : slots); i++) {
      if (Atomics.compareExchange(this.#status, i, 0, -1) !== 0) continue;
      this.#owners[i] = owner;
      return Buffer.from(this.buffer, i * stride + header, length);
    }
    return;
  }

  reserveFrame(owner: object, length: number): Buffer | undefined {
    if (length < 32768 || length > fullSize || this.buffer.byteLength < fullStart + length ||
        Atomics.compareExchange(this.#status, slots, 0, -1) !== 0) return;
    this.#owners[slots] = owner;
    return Buffer.from(this.buffer, fullStart, length);
  }

  cancel(owner: object, pixels: Buffer): void {
    const slot = slotOf(pixels);
    if (pixels.buffer === this.buffer && this.#owners[slot] === owner) {
      Atomics.compareExchange(this.#status, slot, -1, 0);
    }
  }

  publish(owner: object, id: number, reply: SurfaceReply, send: (descriptor: MappedPatch) => void): boolean {
    const { pixels, width, height, frameRev, generation } = reply;
    if (!pixels || pixels.buffer !== this.buffer) return false;
    const slot = slotOf(pixels);
    const full = pixels.byteOffset === fullStart;
    if (!Number.isInteger(slot) || reply.patch === full || this.#owners[slot] !== owner || Atomics.load(this.#status, slot) !== -1) throw new Error("Invalid surface lease");
    const sequence = this.#sequence = this.#sequence % 0x7fffffff + 1;
    Atomics.store(this.#status, slot, sequence);
    try {
      send({ kind: "mapped-patch", id, slot, full, sequence, length: pixels.byteLength, width, height, frameRev, generation });
    } catch (error) {
      Atomics.compareExchange(this.#status, slot, sequence, 0);
      throw error;
    }
    return true;
  }

  release(owner: object): void {
    for (let i = 0; i <= slots; i++) {
      if (this.#owners[i] !== owner) continue;
      this.#owners[i] = undefined;
      Atomics.compareExchange(this.#status, i, -1, 0);
    }
  }
}

interface PatchLease {
  slot: number;
  sequence: number;
  status: Int32Array;
  exchange: () => number | undefined;
}

const leases = new WeakMap<Uint8Array, PatchLease>();

export function releasePatch(pixels: Uint8Array | null): void {
  if (!pixels) return;
  const lease = leases.get(pixels);
  if (!lease) return;
  leases.delete(pixels);
  Atomics.compareExchange(lease.status, lease.slot, lease.sequence, 0);
}

export function windowPatch(pixels: Uint8Array, token: number, width: number, height: number): { fd: number; control: Buffer; scroll: boolean } | undefined {
  const lease = leases.get(pixels);
  if (!lease) return;
  const fd = lease.exchange();
  if (fd === undefined || Atomics.load(lease.status, lease.slot) !== lease.sequence) return;
  if (pixels.byteOffset === fullStart) {
    if (pixels.byteLength !== width * height * 4) throw new Error("Invalid window surface");
    const control = Buffer.allocUnsafe(8);
    control.writeUInt32LE(lease.slot);
    control.writeUInt32LE(pixels.byteLength, 4);
    return { fd, control, scroll: false };
  }
  if (!token) return;
  const first = Buffer.from(pixels.subarray(0, 24));
  const count = first.readUInt32LE(4);
  if (!count || count > 8) throw new Error("Invalid patch rectangle count");
  const size = 24 + count * 16;
  const control = Buffer.allocUnsafe(8 + size);
  control.writeUInt32LE(lease.slot);
  control.writeUInt32LE(pixels.byteLength, 4);
  control.set(first, 8);
  control.set(pixels.subarray(24, size), 32);
  const metadata = control.subarray(8);
  metadata.writeUInt32LE(token, 0);
  surfaceRegions(metadata, width, height, pixels.byteLength);
  return { fd, control, scroll: scrollOffset(metadata, height) !== 0 };
}

export function consumePatch(buffer: SharedArrayBuffer, patch: MappedPatch, exchange?: () => number | undefined): SurfaceReply {
  const { id, slot, full, sequence, length, width, height, frameRev, generation } = patch;
  const offset = full ? fullStart : slot * stride + header;
  if (![id, slot, sequence, length, width, height, frameRev].every(Number.isSafeInteger) ||
      id < 1 || id > 0xffffffff || slot < 0 || slot > slots || sequence < 1 || sequence > 0x7fffffff ||
      typeof full !== "boolean" || offset + length > buffer.byteLength || width < 1 || height < 1 || width * height > 16 * 1024 * 1024 ||
      (full ? slot !== slots || length < 32768 || length > fullSize || length !== width * height * 4
        : length < 1024 || length > (slot === slots ? fullSize : stride) - header || length >= width * height * 4) ||
      frameRev < 0 || frameRev > 0xffffffff ||
      typeof generation !== "string" || !generation.length || generation.length > 128) throw new Error("Invalid patch descriptor");
  const status = new Int32Array(buffer, 0, slots + 1);
  if (Atomics.load(status, slot) !== sequence) throw new Error("Expired surface lease");
  const view = new Uint8Array(buffer, offset, length);
  const pixels = exchange ? view : new Uint8Array(view);
  if (exchange) leases.set(pixels, { status, slot, sequence, exchange });
  else if (Atomics.compareExchange(status, slot, sequence, 0) !== sequence) throw new Error("Surface lease changed");
  return { kind: "surfaceReply", pixels, width, height, frameRev, generation, patch: !full, compression: 0, journey: null };
}
