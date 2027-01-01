import { MessageTag } from "@browser-engine/ipc";

const headerSize = 14;
const maxSize = 64 * 1024 * 1024;

function valid(view: DataView): boolean {
  const size = view.getUint32(0, true);
  return size >= headerSize && size <= maxSize && view.getUint16(12, true) === MessageTag.surfaceReply;
}

export function isSurfacePacket(value: unknown): value is ArrayBuffer {
  if (!(value instanceof ArrayBuffer) || value.byteLength < 65536 || value.byteLength > maxSize) return false;
  const view = new DataView(value);
  return valid(view) && view.getUint32(0, true) === value.byteLength;
}

export class SurfaceReader {
  readonly #prefix: Uint8Array<ArrayBuffer>;
  #bytes: Uint8Array<ArrayBuffer>;
  #used = 0;
  #slot = 0;

  constructor(private readonly deliver: (frame: ArrayBuffer, slot: number) => void, private readonly routed = false) {
    this.#prefix = this.#bytes = new Uint8Array(headerSize + (routed ? 4 : 0));
  }

  push(chunk: Uint8Array): void {
    let offset = 0;
    while (offset < chunk.length) {
      const take = Math.min(this.#bytes.length - this.#used, chunk.length - offset);
      this.#bytes.set(chunk.subarray(offset, offset + take), this.#used);
      offset += take;
      this.#used += take;
      if (this.#used !== this.#bytes.length) continue;
      if (this.#bytes === this.#prefix) {
        const offset = this.routed ? 4 : 0;
        if (this.routed) this.#slot = new DataView(this.#prefix.buffer).getUint32(0, true);
        const view = new DataView(this.#prefix.buffer, offset);
        if (!valid(view)) throw new Error("Invalid surface frame");
        this.#bytes = new Uint8Array(view.getUint32(0, true));
        this.#bytes.set(this.#prefix.subarray(offset));
        this.#used = headerSize;
        if (this.#used !== this.#bytes.length) continue;
      }
      const complete = this.#bytes.buffer;
      this.#bytes = this.#prefix;
      this.#used = 0;
      this.deliver(complete, this.#slot);
    }
  }
}
