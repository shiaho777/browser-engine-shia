import { parentPort } from "node:worker_threads";
import type { PortableAudioCodec, PortableAudioMetadata } from "./media-audio-metadata.js";

interface AudioChunk {
  readonly channelData: readonly Float32Array[];
  readonly samplesDecoded: number;
  readonly sampleRate: number;
}

interface StreamDecoder {
  readonly ready: Promise<void>;
  decode(bytes: Uint8Array): AudioChunk | Promise<AudioChunk>;
  flush?(): AudioChunk | Promise<AudioChunk>;
  reset(): Promise<void>;
  free(): void;
}

export type AudioWorkerMessage = {
  readonly type: "read";
  readonly resource: number;
  readonly request: number;
  readonly start: number;
  readonly frames: number;
  readonly source?: { readonly bytes: Uint8Array; readonly metadata: PortableAudioMetadata };
} | { readonly type: "release"; readonly resource: number };

export interface AudioWorkerReply {
  readonly request: number;
  readonly pcm: Float32Array<ArrayBuffer> | null;
}

async function openDecoder(codec: PortableAudioCodec): Promise<StreamDecoder> {
  switch (codec) {
    case "mp3": return new (await import("mpg123-decoder")).MPEGDecoder();
    case "flac": return new (await import("@wasm-audio-decoders/flac")).FLACDecoder();
    case "opus": return new (await import("ogg-opus-decoder")).OggOpusDecoder();
    case "vorbis": return new (await import("@wasm-audio-decoders/ogg-vorbis")).OggVorbisDecoder();
  }
}

const inputChunkBytes = 16 * 1024;

interface PcmBlock {
  readonly start: number;
  readonly end: number;
  readonly channels: readonly Float32Array[];
}

class AudioFile {
  readonly #decoder: Promise<StreamDecoder>;
  #offset: number;
  #position = 0;
  #finished = false;
  #blocks: PcmBlock[] = [];

  constructor(private readonly bytes: Uint8Array, private readonly meta: PortableAudioMetadata) {
    this.#decoder = openDecoder(meta.codec);
    this.#offset = meta.dataStart;
  }

  async read(start: number, frames: number): Promise<Float32Array<ArrayBuffer> | null> {
    const decoder = await this.#decoder;
    await decoder.ready;
    if (start < (this.#blocks[0]?.start ?? this.#position)) {
      await decoder.reset();
      this.#offset = this.meta.dataStart;
      this.#position = 0;
      this.#finished = false;
      this.#blocks = [];
    }
    const end = Math.min(start + frames, this.meta.frames);
    if (end <= start) return null;
    const keep = Math.max(0, start - this.meta.sampleRate * 2);
    this.#blocks = this.#blocks.filter((block) => block.end > keep);
    while (this.#position < end && !this.#finished) {
      let chunk: AudioChunk | undefined;
      if (this.#offset < this.bytes.byteLength) {
        const bytes = this.bytes.subarray(this.#offset, this.#offset + inputChunkBytes);
        this.#offset += bytes.byteLength;
        chunk = await decoder.decode(bytes);
      } else {
        this.#finished = true;
        chunk = await decoder.flush?.();
      }
      if (chunk === undefined || chunk.samplesDecoded === 0) continue;
      if (chunk.channelData.length !== this.meta.channels || chunk.sampleRate !== this.meta.sampleRate ||
        chunk.channelData.some((channel) => channel.length < chunk.samplesDecoded)) throw new Error("The decoded audio format changed");
      const last = Math.min(this.meta.frames, this.#position + chunk.samplesDecoded);
      if (last > keep) this.#blocks.push({ start: this.#position, end: last, channels: chunk.channelData });
      this.#position = last;
    }
    const settledEnd = Math.min(end, this.#position);
    if (settledEnd <= start) return null;
    const pcm = new Float32Array((settledEnd - start) * this.meta.channels);
    for (const block of this.#blocks) {
      const first = Math.max(start, block.start);
      const last = Math.min(settledEnd, block.end);
      for (let index = first; index < last; index += 1) {
        for (let channel = 0; channel < this.meta.channels; channel += 1) {
          pcm[(index - start) * this.meta.channels + channel] = block.channels[channel]![index - block.start]!;
        }
      }
    }
    return pcm;
  }

  async dispose(): Promise<void> {
    const decoder = await this.#decoder;
    await decoder.ready;
    decoder.free();
  }
}

const port = parentPort;
if (port !== null) {
  const files = new Map<number, AudioFile>();
  let queued: Promise<void> = Promise.resolve();
  port.on("message", (message: AudioWorkerMessage) => {
    queued = queued.then(async () => {
      if (message.type === "release") {
        const file = files.get(message.resource);
        files.delete(message.resource);
        await file?.dispose().catch(() => undefined);
        return;
      }
      let pcm: Float32Array<ArrayBuffer> | null = null;
      try {
        let file = files.get(message.resource);
        if (file === undefined && message.source !== undefined) {
          file = new AudioFile(message.source.bytes, message.source.metadata);
          files.set(message.resource, file);
        }
        pcm = await file?.read(message.start, message.frames) ?? null;
      } catch {
        const file = files.get(message.resource);
        files.delete(message.resource);
        await file?.dispose().catch(() => undefined);
      }
      const reply: AudioWorkerReply = { request: message.request, pcm };
      port.postMessage(reply, pcm === null ? [] : [pcm.buffer]);
    });
  });
}
