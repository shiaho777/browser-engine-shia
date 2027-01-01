import { Worker } from "node:worker_threads";
import { portableAudioMetadata, type PortableAudioMetadata } from "./media-audio-metadata.js";
import type { AudioWorkerMessage, AudioWorkerReply } from "./media-audio-worker.js";
import type { DecodedAudio, MediaDecoder } from "./media.js";

const maxPcmBytes = 64 * 1024 * 1024;

interface PendingAudio {
  readonly resource: number;
  readonly metadata: PortableAudioMetadata;
  readonly resolve: (value: DecodedAudio | null) => void;
}

class AudioWorker {
  #worker: Worker | null = null;
  #sources = new WeakMap<Uint8Array, number>();
  readonly #resources = new Set<number>();
  readonly #pending = new Map<number, PendingAudio>();
  #next = 0;

  #open(): Worker {
    if (this.#worker !== null) return this.#worker;
    const worker = new Worker(new URL("./media-audio-worker.js", import.meta.url));
    const close = (): void => { if (this.#worker === worker) this.#close(); };
    worker.on("error", close);
    worker.on("exit", close);
    worker.on("message", (reply: AudioWorkerReply) => {
      const request = this.#pending.get(reply.request);
      if (request === undefined) return;
      this.#pending.delete(reply.request);
      if (this.#pending.size === 0) worker.unref();
      const { sampleRate, channels } = request.metadata;
      request.resolve(reply.pcm === null ? null : { samples: reply.pcm, sampleRate, channels });
    });
    this.#worker = worker;
    return worker;
  }

  read(bytes: Uint8Array, metadata: PortableAudioMetadata, first: number, frames: number): Promise<DecodedAudio | null> {
    if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(frames) || frames <= 0 ||
      frames * metadata.channels * Float32Array.BYTES_PER_ELEMENT > maxPcmBytes || first >= metadata.frames) return Promise.resolve(null);
    try {
      const worker = this.#open();
      let resource = this.#sources.get(bytes);
      const initial = resource === undefined;
      if (resource === undefined) {
        resource = ++this.#next;
        this.#sources.set(bytes, resource);
        this.#resources.add(resource);
      }
      const request = ++this.#next;
      const message: AudioWorkerMessage = { type: "read", request, resource, start: first, frames,
        ...(initial ? { source: { bytes, metadata } } : {}) };
      worker.ref();
      return new Promise((resolve) => {
        this.#pending.set(request, { resource, metadata, resolve });
        try { worker.postMessage(message); } catch { this.#close(); }
      });
    } catch {
      this.#close();
      return Promise.resolve(null);
    }
  }

  release(bytes: Uint8Array): void {
    const resource = this.#sources.get(bytes);
    if (resource === undefined) return;
    this.#sources.delete(bytes);
    this.#resources.delete(resource);
    if (this.#resources.size === 0) { this.#close(); return; }
    for (const [id, pending] of this.#pending) if (pending.resource === resource) {
      this.#pending.delete(id);
      pending.resolve(null);
    }
    const message: AudioWorkerMessage = { type: "release", resource };
    try { this.#worker?.postMessage(message); } catch { this.#close(); }
    if (this.#pending.size === 0) this.#worker?.unref();
  }

  #close(): void {
    const worker = this.#worker;
    this.#worker = null;
    for (const pending of this.#pending.values()) pending.resolve(null);
    this.#pending.clear();
    this.#resources.clear();
    this.#sources = new WeakMap();
    void worker?.terminate().catch(() => undefined);
  }
}

export function portableAudioDecoder(): MediaDecoder {
  const worker = new AudioWorker();
  const metadata = new WeakMap<Uint8Array, PortableAudioMetadata | null>();
  const inspect = (bytes: Uint8Array): PortableAudioMetadata | null => {
    const cached = metadata.get(bytes);
    if (cached !== undefined) return cached;
    const value = portableAudioMetadata(bytes);
    metadata.set(bytes, value);
    return value;
  };
  return {
    name: "portable-audio",
    probe(bytes) {
      const info = inspect(bytes);
      return Promise.resolve(info === null ? null : { durationSec: info.frames / info.sampleRate,
        audio: { sampleRate: info.sampleRate, channels: info.channels }, mime: info.mime });
    },
    decodeAudio(bytes) {
      const info = inspect(bytes);
      return info === null ? Promise.resolve(null) : worker.read(bytes, info, 0, info.frames);
    },
    decodeAudioWindow(bytes, start, duration) {
      const info = inspect(bytes);
      return info === null ? Promise.resolve(null) : worker.read(bytes, info, Math.round(start * info.sampleRate), Math.round(duration * info.sampleRate));
    },
    release(bytes) { worker.release(bytes); },
  };
}

export function portableAudioSupports(mime: string): boolean {
  const [base, parameter] = mime.trim().toLowerCase().split(";", 2);
  const type = base?.trim();
  const allowed = type === "audio/mpeg" || type === "audio/mp3" ? ["mp3"]
    : type === "audio/flac" || type === "audio/x-flac" ? ["flac"] : type === "audio/ogg" ? ["opus", "vorbis"] : [];
  if (allowed.length === 0) return false;
  if (parameter === undefined) return true;
  const codecs = /^\s*codecs\s*=\s*(?:"([^"]+)"|([^"\s]+))\s*$/.exec(parameter);
  return codecs !== null && (codecs[1] ?? codecs[2]!).split(",").every((codec) => allowed.includes(codec.trim()));
}
