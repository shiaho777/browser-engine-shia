import { DefaultDeserializer, DefaultSerializer } from "node:v8";
import { MessageChannel, MessagePort } from "node:worker_threads";

export const activeRendererPages = 6;
export const maxRendererPages = activeRendererPages * 2;

export interface RendererPacket {
  readonly id: number;
  readonly payload?: Uint8Array | ArrayBuffer;
  readonly frame?: { stream: string; index: number };
}

const hostWrite = Reflect.get(DefaultSerializer.prototype, "_writeHostObject") as (value: object) => void;
const hostRead = Reflect.get(DefaultDeserializer.prototype, "_readHostObject") as () => object;

class PacketWriter extends DefaultSerializer {
  constructor(private readonly attach: (port: MessagePort) => number) { super(); }
  _writeHostObject(value: object): void {
    this.writeUint32(value instanceof MessagePort ? 1 : 0);
    if (value instanceof MessagePort) this.writeUint32(this.attach(value));
    else hostWrite.call(this, value);
  }
}

class PacketReader extends DefaultDeserializer {
  constructor(bytes: Uint8Array, private readonly connect: (id: number) => MessagePort) { super(bytes); }
  _readHostObject(): object {
    const kind = this.readUint32();
    if (kind === 1) return this.connect(this.readUint32());
    if (kind !== 0) throw new Error("Unknown renderer object");
    return hostRead.call(this);
  }
}

export class RendererChannel {
  readonly #ports = new Map<number, MessagePort>();
  #next: number;
  #closed = false;

  constructor(private readonly parent: boolean, private readonly send: (packet: RendererPacket) => void) {
    this.#next = parent ? 1 : 2;
  }

  #attach(port: MessagePort, id: number): number {
    if (this.#ports.size >= 4096 || this.#ports.has(id) || id < 1 || id > 0xffffffff) {
      port.close();
      throw new Error("Invalid renderer port");
    }
    this.#ports.set(id, port);
    port.on("message", value => {
      try {
        this.post(value, id);
      } catch {
        port.close();
      }
    });
    port.once("close", () => {
      if (this.#ports.delete(id) && !this.#closed) this.send({ id });
    });
    port.unref();
    return id;
  }

  post(value: unknown, id = 0): void {
    if (this.#closed) return;
    if (value instanceof ArrayBuffer) {
      this.send({ id, payload: value });
      return;
    }
    if (id === 0 && !this.parent && value && typeof value === "object" && "kind" in value && value.kind === "ring-frame") {
      const { stream, index, pixels } = value as { kind: string; stream: string; index: number; pixels: Uint8Array };
      this.send({ id, frame: { stream, index }, payload: pixels });
      return;
    }
    const writer = new PacketWriter(port => {
      const key = this.#next;
      this.#next += 2;
      return this.#attach(port, key);
    });
    writer.writeHeader();
    writer.writeValue(value);
    this.send({ id, payload: writer.releaseBuffer() });
  }

  receive({ id, payload, frame }: RendererPacket, deliver: (value: unknown, ports: MessagePort[]) => void): void {
    if (this.#closed) return;
    if (!Number.isSafeInteger(id) || id < 0 || id > 0xffffffff) throw new Error("Invalid renderer channel");
    if (frame !== undefined) {
      if (!this.parent || id !== 0 || !(payload instanceof Uint8Array)) throw new Error("Invalid video packet");
      deliver({ kind: "ring-frame", stream: frame.stream, index: frame.index, pixels: payload }, []);
      return;
    }
    const port = this.#ports.get(id);
    if (id !== 0 && !port) return;
    if (payload === undefined) {
      this.#ports.delete(id);
      port?.close();
      return;
    }
    const ports: MessagePort[] = [];
    let value: unknown = payload;
    if (!(payload instanceof ArrayBuffer)) {
      if (!(payload instanceof Uint8Array)) throw new Error("Invalid renderer payload");
      const reader = new PacketReader(payload, key => {
        if (key % 2 !== (this.parent ? 0 : 1)) throw new Error("Invalid renderer port owner");
        const pair = new MessageChannel();
        this.#attach(pair.port1, key);
        ports.push(pair.port2);
        return pair.port2;
      });
      reader.readHeader();
      value = reader.readValue();
    }
    if (id === 0) deliver(value, ports);
    else if (port) port.postMessage(value, value instanceof ArrayBuffer ? [value] : ports);
    else for (const unused of ports) unused.close();
  }

  close(): void {
    this.#closed = true;
    for (const port of this.#ports.values()) port.close();
    this.#ports.clear();
  }
}
