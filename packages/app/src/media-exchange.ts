import type { AudioReply } from "@browser-engine/ipc";
import { rasterMemory } from "./renderer-memory.js";

export interface Region {
  readonly slot: number;
  readonly version: number;
  readonly bytes: number;
}

export interface MappedAudio {
  readonly kind: "mapped-audio";
  readonly id: number;
  readonly region: Region;
  readonly offset: number;
  readonly length: number;
  readonly sampleRate: number;
  readonly channels: number;
}

export function attachMedia(fd: number | undefined, region: Region, video: boolean): SharedArrayBuffer | undefined {
  if (fd === undefined || !region || !Number.isSafeInteger(region.bytes) || region.bytes < 1 ||
      region.bytes > (video ? (24 << 20) + 64 : 3 << 20) || !Number.isInteger(region.slot) ||
      !Number.isInteger(region.version)) return;
  return rasterMemory()?.mapExchange?.(fd, region.bytes, video, region.slot, region.version)?.[0];
}

export function attachAudio(fd: number | undefined, message: MappedAudio): AudioReply {
  const { id, region, offset, length, sampleRate, channels } = message;
  if (![id, offset, length, sampleRate, channels].every(Number.isSafeInteger) || id < 1 || id > 0xffffffff ||
      sampleRate < 1 || sampleRate > 384000 || channels < 1 || channels > 8 || offset < 0 || offset % 4 ||
      length <= 0 || length % (4 * channels) || length > 4 * channels * sampleRate || offset + length > region.bytes) {
    throw new Error("Invalid audio range");
  }
  const buffer = attachMedia(fd, region, false);
  if (!buffer) throw new Error("Expired audio mapping");
  return { kind: "audioReply", samples: new Uint8Array(buffer, offset, length), sampleRate, channels };
}
