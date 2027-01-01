import { videoRingLayout as L } from "@browser-engine/ir/video-ring";
import type { VideoFrameRing } from "@browser-engine/cli";
import type { MediaOutputUpdate, VideoScene } from "./media-scene.js";
import { applySurfacePatch, packSurface, patchPixelBytes, videoPatches } from "./surface-patch.js";

interface MediaPacket extends MediaOutputUpdate {
  readonly delta?: Pick<VideoScene, "id" | "track" | "rect"> & { base: string; bytes: Uint8Array };
}

export interface Frame {
  kind: "ring-frame";
  stream: string;
  index: number;
  pixels: Uint8Array;
}

export interface Feedback {
  kind: "ring-feedback";
  stream: string;
  received: number;
  header: Int32Array;
}

interface Mirror {
  ring: VideoFrameRing;
  header: Int32Array;
  sent: number;
  received: number;
  previous?: Int32Array;
  watching?: boolean;
  wake?: NodeJS.Timeout;
  feedbackRetry?: NodeJS.Timeout;
  feedbackBackoff?: number;
}

type Message = Frame | Feedback | { kind: "ring-attached"; stream: string; version: number };

export class RendererVideo {
  readonly #leases = new Map<string, VideoFrameRing>();
  readonly #mirrors = new Map<string, Mirror>();
  readonly #wait = (Atomics as typeof Atomics & {
    waitAsync?: (header: Int32Array, field: number, value: number, timeout: number) =>
      { async: true; value: Promise<string> } | { async: false };
  }).waitAsync;
  #overlay: VideoScene | undefined;

  constructor(private readonly producer: boolean, private readonly post: (message: Message) => void,
    private readonly relay?: (rings: VideoFrameRing[]) => void,
    private readonly attach?: (region: NonNullable<VideoFrameRing["region"]>) => SharedArrayBuffer | undefined) {}

  #transferOverlay(message: MediaPacket): MediaPacket {
    const previous = this.#overlay;
    const { scene, delta, ...rest } = message;
    const overlay = delta ?? scene;
    if (overlay && (typeof overlay.id !== "string" || !overlay.id || overlay.id.length > 128 ||
        typeof overlay.track !== "string" || !overlay.track || overlay.track.length > 256 ||
        !Array.isArray(overlay.rect) || overlay.rect.length !== 4 || !overlay.rect.every(Number.isFinite) ||
        overlay.rect[2] <= 0 || overlay.rect[3] <= 0)) throw new Error("Invalid video scene");
    if (delta) {
      if (this.producer || !previous || scene !== undefined || delta.base !== previous.id || previous.track !== delta.track ||
          !(delta.bytes instanceof Uint8Array) || delta.id === previous.id) throw new Error("Invalid video overlay base");
      const { width, height } = previous.overlay;
      const pixels = previous.overlay.pixels.slice();
      const packet = Buffer.from(delta.bytes.buffer, delta.bytes.byteOffset, delta.bytes.byteLength);
      const rects = applySurfacePatch(packet, width, height, Buffer.from(pixels.buffer));
      const decoded: VideoScene = { id: delta.id, track: delta.track, rect: delta.rect,
        overlay: { width, height, pixels }, update: { base: previous.id, rects } };
      videoPatches.set(decoded, packet);
      this.#overlay = decoded;
      return { ...rest, scene: decoded };
    }
    if (scene === undefined) return message;
    if (!scene) {
      this.#overlay = undefined;
      return message;
    }
    const { width, height, pixels } = scene.overlay;
    if (!(pixels instanceof Uint8ClampedArray) || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
        width <= 0 || height <= 0 || pixels.byteLength !== width * height * 4) throw new Error("Invalid video overlay");
    this.#overlay = scene;
    if (!this.producer || !previous || scene.update?.base !== previous.id || scene.track !== previous.track ||
        previous.overlay.width !== width || previous.overlay.height !== height) return message;
    const size = patchPixelBytes(scene.update.rects, width, height);
    if (size === undefined || size > pixels.byteLength / 2) return message;
    const raw = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
    const bytes = packSurface(raw, width, scene.update.rects, size, 0, scene.rect);
    return { ...rest, delta: { id: scene.id, track: scene.track, rect: scene.rect, base: previous.id, bytes } };
  }

  update(message: MediaPacket): MediaPacket {
    return this.#transferOverlay({ ...message, presentation: this.bind(message.presentation) });
  }

  bind<T extends { ring: VideoFrameRing; nextRing?: VideoFrameRing } | null>(p: T): T {
    const keep = new Map<string, Mirror>();
    const mapRing = (source: VideoFrameRing): VideoFrameRing => {
      const { streamId, width, height, slots } = source;
      const bytes = width * height * slots * 4;
      if (typeof streamId !== "string" || !streamId || streamId.length > 128 || ![width, height, slots].every(v => Number.isSafeInteger(v) && v > 0) ||
          bytes > L.BUFFER_BYTES || slots < 2 || keep.has(streamId) || !Number.isSafeInteger(source.history) ||
          source.history < 0 || source.history >= slots || !Number.isFinite(source.start) || source.start < 0 ||
          !Number.isFinite(source.frameRate) || source.frameRate <= 0 || source.frameRate > 240) throw new Error("Invalid video ring");
      let mirror = this.#mirrors.get(streamId);
      if (mirror && (mirror.ring.width !== width || mirror.ring.height !== height || mirror.ring.slots !== slots ||
          mirror.ring.frameRate !== source.frameRate || mirror.ring.start !== source.start || mirror.ring.history !== source.history)) {
        throw new Error("Video stream dimensions changed");
      }
      if (!mirror) {
        if (source.region && source.region.bytes !== bytes + L.HEADER_BYTES) throw new Error("Invalid video mapping size");
        const buffer = this.producer ? source.buffer : source.region ? this.attach?.(source.region) : new SharedArrayBuffer(bytes + L.HEADER_BYTES);
        if (!(buffer instanceof SharedArrayBuffer) || buffer.byteLength !== bytes + L.HEADER_BYTES) throw new Error("Invalid video buffer");
        mirror = { ring: { ...source, buffer }, header: new Int32Array(buffer, 0, L.HEADER_FIELDS), sent: 0, received: 0 };
        if (source.region) {
          if (this.producer) this.#leases.set(streamId, mirror.ring);
          else this.post({ kind: "ring-attached", stream: streamId, version: source.region.version });
        }
      } else if (source.region?.slot !== mirror.ring.region?.slot || source.region?.version !== mirror.ring.region?.version) {
        throw new Error("Video mapping changed");
      }
      keep.set(streamId, mirror);
      if (!this.producer) return mirror.ring;
      const { buffer: _buffer, ...metadata } = source;
      return metadata as VideoFrameRing;
    };
    const presentation = p && { ...p, ring: mapRing(p.ring), ...(p.nextRing ? { nextRing: mapRing(p.nextRing) } : {}) };
    const changed = keep.size !== this.#mirrors.size || [...keep.keys()].some(key => !this.#mirrors.has(key));
    for (const [stream, mirror] of this.#mirrors) {
      if (keep.has(stream)) continue;
      if (!this.producer && !mirror.ring.region) Atomics.store(mirror.header, L.CLOSED, 1);
      clearTimeout(mirror.wake);
      clearTimeout(mirror.feedbackRetry);
      this.#mirrors.delete(stream);
      Atomics.notify(mirror.header, this.producer ? L.WRITE : L.READ);
    }
    for (const [stream, mirror] of keep) {
      this.#mirrors.set(stream, mirror);
      if (!this.relay && !mirror.ring.region) this.#schedule(stream, mirror);
    }
    if (changed && this.relay) this.relay(Array.from(keep.values(), m => m.ring).filter(ring => !ring.region));
    return presentation as T;
  }

  accept(value: unknown): boolean {
    const message = value as Message | null;
    if (message?.kind === "ring-attached") {
      if (this.producer && this.#leases.get(message.stream)?.region?.version === message.version) this.#leases.delete(message.stream);
      return true;
    }
    if (message?.kind !== "ring-frame" && message?.kind !== "ring-feedback") return false;
    const target = this.#mirrors.get(message.stream);
    if (!target || target.ring.region) return true;
    const { ring, header } = target;
    if (message.kind === "ring-feedback" && this.producer) {
      if (message.received > target.sent || message.received < target.received) return true;
      const input = message.header;
      if (!Number.isSafeInteger(message.received) || !(input instanceof Int32Array) || input.length !== L.HEADER_FIELDS ||
          input[L.READ]! < 0 || input[L.READ]! > message.received || input[L.WRITE] !== message.received ||
          (input[L.PRESENTED_VERSION]! & 1) !== 0) throw new Error("Invalid video receipt");
      target.received = message.received;
      const read = input[L.READ]!;
      const advanced = input[L.CLOCK_FRAME] !== Atomics.load(header, L.CLOCK_FRAME);
      for (const key of [L.CLOCK_FRAME, L.CLOCK_UNTIL]) Atomics.store(header, key, input[key]!);
      const previous = Atomics.load(header, L.READ);
      if (read > previous && read <= Atomics.load(header, L.WRITE)) Atomics.compareExchange(header, L.READ, previous, read);
      if (advanced || read > previous) Atomics.notify(header, L.READ);
      if (input[L.PRESENTED_VERSION]! !== Atomics.load(header, L.PRESENTED_VERSION)) {
        Atomics.store(header, L.PRESENTED_VERSION, input[L.PRESENTED_VERSION]! | 1);
        Atomics.store(header, L.PRESENTED_FRAME, input[L.PRESENTED_FRAME]!);
        Atomics.store(header, L.PRESENTED_TIME, input[L.PRESENTED_TIME]!);
        Atomics.store(header, L.PRESENTED_VERSION, input[L.PRESENTED_VERSION]!);
      }
    } else if (message.kind === "ring-frame" && !this.producer) {
      const size = ring.width * ring.height * 4;
      const { index, pixels } = message;
      if (!Number.isSafeInteger(index) || index < target.received || index >= 0x7fffffff ||
          !(pixels instanceof Uint8Array) || pixels.length !== size) throw new Error("Invalid video frame");
      if (index !== target.received) Atomics.store(header, L.FIRST, index);
      new Uint8Array(ring.buffer, L.HEADER_BYTES + index % ring.slots * size, size).set(pixels);
      target.received = index + 1;
      Atomics.store(header, L.WRITE, target.received);
      this.#feedback(message.stream, target);
    }
    this.#schedule(message.stream, target);
    return true;
  }

  #feedback(stream: string, mirror: Mirror): void {
    const previous = mirror.previous;
    if (previous && mirror.header.every((value, index) => value === previous[index])) return;
    const version = Atomics.load(mirror.header, L.PRESENTED_VERSION);
    const header = mirror.header.slice();
    if ((version & 1) || version !== Atomics.load(mirror.header, L.PRESENTED_VERSION)) {
      if (mirror.feedbackRetry || Atomics.load(mirror.header, L.CLOSED)) return;
      mirror.feedbackBackoff = Math.min(500, (mirror.feedbackBackoff ?? 4) * 2);
      mirror.feedbackRetry = setTimeout(() => {
        delete mirror.feedbackRetry;
        if (this.#mirrors.get(stream) === mirror) this.#feedback(stream, mirror);
      }, mirror.feedbackBackoff).unref();
      return;
    }
    delete mirror.feedbackBackoff;
    mirror.previous = header;
    this.post({ kind: "ring-feedback", stream, received: mirror.received, header });
  }

  #schedule(stream: string, mirror: Mirror): void {
    if (mirror.watching || (this.producer && mirror.sent > mirror.received)) return;
    mirror.watching = true;
    const resume = () => {
      mirror.watching = false;
      if (this.#mirrors.get(stream) === mirror) this.#drive(stream, mirror);
    };
    queueMicrotask(resume);
  }

  #drive(stream: string, mirror: Mirror): void {
    const { ring, header } = mirror;
    if (Atomics.load(header, L.CLOSED)) return;
    const field = this.producer ? L.WRITE : L.READ;
    const value = Atomics.load(header, field);
    if (!this.producer) this.#feedback(stream, mirror);
    else {
      if (mirror.sent > mirror.received) return;
      const expires = (Atomics.load(header, L.CLOCK_UNTIL) - Math.floor(performance.timeOrigin + performance.now())) | 0;
      const synchronized = expires > 0 && expires <= 300;
      const clock = synchronized ? Atomics.load(header, L.CLOCK_FRAME) : 0;
      const index = Math.max(mirror.sent, value - ring.slots, Atomics.load(header, L.READ), Math.min(value - 1, clock));
      if (index < value) {
        const lead = Math.min(4, Math.ceil(ring.frameRate * 0.12));
        if (synchronized && mirror.sent && index > Math.max(0, clock + lead)) {
          mirror.wake ??= setTimeout(() => {
            delete mirror.wake;
            if (this.#mirrors.get(stream) === mirror) this.#schedule(stream, mirror);
          }, expires + 1).unref();
          return;
        }
        const size = ring.width * ring.height * 4;
        const pixels = new Uint8Array(ring.buffer, L.HEADER_BYTES + index % ring.slots * size, size).slice();
        const oldest = Atomics.load(header, L.WRITE) - ring.slots;
        if (index < oldest || index === oldest && Atomics.load(header, L.READ) > index) return this.#schedule(stream, mirror);
        mirror.sent = index + 1;
        this.post({ kind: "ring-frame", stream, index, pixels });
        return;
      }
      if (Atomics.load(header, L.DONE) && value === Atomics.load(header, L.WRITE)) return;
    }
    mirror.watching = true;
    const resume = () => {
      mirror.watching = false;
      if (this.#mirrors.get(stream) === mirror) this.#schedule(stream, mirror);
    };
    const waiter = this.#wait?.(header, field, value, 1000);
    if (!waiter) setTimeout(resume, 16).unref();
    else if (waiter.async) void waiter.value.then(resume);
    else resume();
  }

  close(): void {
    this.#leases.clear();
    this.#overlay = undefined;
    if (this.#mirrors.size) this.relay?.([]);
    this.#clearRings();
  }

  #clearRings(): void {
    for (const mirror of this.#mirrors.values()) {
      clearTimeout(mirror.wake);
      clearTimeout(mirror.feedbackRetry);
      Atomics.store(mirror.header, L.CLOSED, 1);
      Atomics.notify(mirror.header, L.READ);
      Atomics.notify(mirror.header, L.WRITE);
    }
    this.#mirrors.clear();
  }
}
