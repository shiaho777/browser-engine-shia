import { indexedResourceIds } from "./loader.js";
import { runMediaTask } from "./media-task.js";
/**
 * media.ts — RFC 0035: `<video>`/`<audio>` — real decode + playback through a
 * platform codec bridge.
 *
 * ## Architecture
 *
 * Three layers, matching how the rest of the engine is organized:
 *
 *  1. {@link MediaDecoder}s turn compressed bytes into IR values —
 *     {@link MediaProbeResult} (metadata), {@link DecodedAudio} (interleaved
 *     float32 PCM), and {@link DecodedImage} (one video frame, RGBA — the
 *     same shape `<img>`/`<canvas>` already feed paint). Two decoders ship:
 *     a pure-TS RIFF/WAVE parser and an ffmpeg/ffprobe subprocess bridge
 *     (`ffmpegDecoder()` self-disables when the tools aren't on PATH).
 *
 *  2. {@link MediaEngine} owns per-element state (HTMLMediaElement state
 *     machine): resource selection (`src` then `<source>` children with
 *     type/media filtering), fetch through the host's network adapter,
 *     probe, the playback clock, event emission, and frame/poster
 *     materialization for paint. Timers ride the PAGE'S loop — the same
 *     virtual clock `setTimeout`/rAF use — so playback is deterministic in
 *     tests and advances only when the host pumps the loop.
 *
 *  3. {@link mediaDescriptors} builds the IDL surface (`play()`,
 *     `currentTime`, `readyState`, `videoWidth`, …) that `script.ts`
 *     installs onto `<video>`/`<audio>` wrappers.
 *
 * ## Honest boundaries
 *
 *  - Video frames decode on demand via ffmpeg (`frameAt`), cached per
 *    millisecond — each repaint shows the frame at `currentTime`; the engine
 *    does not autonomously repaint (the host's render pass paints live time).
 *  - `<audio>` without `controls` renders nothing (UA `display:none`);
 *    `audio[controls]` gets a 300×54 placeholder box with no widget toolkit.
 */

import { execFile, execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { mediaDirectory } from "./media-scratch.js";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { DecodedImage, DomNode, DomTree, NodeId } from "@browser-engine/ir";
import { coerceGuestString, DOMException, isPotentiallyTrustworthyUrl, type Event } from "@browser-engine/guest";
import { createMediaSourceApi, mediaRanges, sourceBufferResource, type MediaSourceHandle, type SourceResource } from "./media-source.js";
import { bufferedVideoFrames, presentedVideoFrame, startVideoFrameStream, type VideoFrameRing, type VideoFrameStream } from "./media-video.js";
import { startPcmStream, type PcmBatch, type PcmStream } from "./media-pcm.js";
import { MediaTextTracks } from "./media-text-track.js";
import { clearKeyForIds, createMediaKeysApi, MediaEncryptedEvent, MediaKeys, observeMediaKeys } from "./media-keys.js";
import { inspectMp4Encryption, type Mp4Encryption } from "./media-mp4.js";
import { portableAudioDecoder, portableAudioSupports } from "./media-audio.js";
import { captureFeed, ElementCapture, isMediaStream, MediaStream, MediaStreamTrack, MediaStreamTrackEvent, observeMediaStream } from "./media-stream.js";
import {
  MEDIA_INITIAL_RANGE, RangedMediaSource, rangedDecoderArgs, rangedDecoderEnvironment, rangedDecoderFormat,
  type MediaByteRange, type MediaFetchResult, type RangedDecoderInput,
} from "./media-range.js";
import {
  DEFAULT_MEDIA_ENVIRONMENT,
  mediaQueryListMatches,
  type MediaEnvironment,
} from "@browser-engine/css-parser";

// ---------------------------------------------------------------------------
// Decoder layer
// ---------------------------------------------------------------------------

/** What a decoder can tell us about a media resource. */
export interface MediaProbeResult {
  /** Seconds. NaN when the container doesn't carry a duration (streamed). */
  readonly durationSec: number;
  readonly video?: { readonly width: number; readonly height: number; readonly frameRate?: number; readonly opaque?: boolean; readonly codec?: string };
  readonly audio?: { readonly channels: number; readonly sampleRate: number };
  /** Best-guess container MIME (for `currentSrc` diagnostics). */
  readonly mime?: string | undefined;
}

/** Interleaved float32 PCM (the shape a WebAudio path would consume). */
export interface DecodedAudio {
  readonly samples: Float32Array;
  readonly sampleRate: number;
  readonly channels: number;
}

export interface AudioPlayback {
  readonly key: string;
  readonly revision: number;
  readonly time: number;
  readonly bufferedEnd: number;
  readonly rate: number;
  readonly volume: number;
  readonly playing: boolean;
  readonly video: boolean;
  readonly streamEnd: "unconfirmed" | "known" | "reached";
}

export interface AudioBatchOffer {
  readonly key: string;
  readonly revision: number;
  readonly batch: PcmBatch;
}

export interface VideoPresentation {
  readonly ring: VideoFrameRing;
  readonly nextRing?: VideoFrameRing;
  readonly track: AudioPlayback;
  readonly clockAt: number;
  readonly mediaTime: number;
}

interface VideoFrameMetadata {
  readonly presentationTime: number;
  readonly expectedDisplayTime: number;
  readonly width: number;
  readonly height: number;
  readonly mediaTime: number;
  readonly presentedFrames: number;
}

type VideoFrameCallback = (now: number, metadata: VideoFrameMetadata) => void;

interface VideoFrameActivity {
  readonly ringCounts: WeakMap<VideoFrameRing, { count: number; index: number }>;
  dropped: number;
  latest: (Pick<VideoFrameMetadata, "width" | "height" | "mediaTime" | "presentedFrames"> & { time: number }) | null;
  rasterImage: DecodedImage | null;
  native: boolean;
}

export interface MediaDecoder {
  readonly name: string;
  forClearKey?(key: Uint8Array): MediaDecoder;
  forMediaSource?(): MediaDecoder;
  supportsCodec?(codec: string): boolean;
  release?(bytes: Uint8Array): void;
  forRangedSource?(source: RangedMediaSource, initial: Uint8Array): Promise<MediaDecoder | null>;
  bufferedRanges?(): readonly (readonly [number, number])[];
  /** Container metadata; `null` ⇒ "these bytes are not mine". */
  probe(bytes: Uint8Array, mimeHint?: string): Promise<MediaProbeResult | null>;
  /** Video frame nearest `timeSec` as RGBA; `null` ⇒ no video path. */
  frameAt?(
    bytes: Uint8Array,
    timeSec: number,
    meta: MediaProbeResult,
  ): Promise<DecodedImage | null>;
  streamVideoParts?(
    parts: readonly Uint8Array[],
    start: number,
    video: NonNullable<MediaProbeResult["video"]>,
    frameRate: number,
  ): VideoFrameStream | undefined;
  streamVideo?(
    bytes: Uint8Array,
    start: number,
    video: NonNullable<MediaProbeResult["video"]>,
    frameRate: number,
  ): VideoFrameStream | undefined;
  /** Whole-track audio decode to interleaved float32; `null` ⇒ unsupported. */
  decodeAudio?(bytes: Uint8Array): Promise<DecodedAudio | null>;
  decodeAudioWindow?(
    bytes: Uint8Array,
    start: number,
    duration: number,
    audio: NonNullable<MediaProbeResult["audio"]>,
  ): Promise<DecodedAudio | null>;
  streamAudioWindows?(
    bytes: Uint8Array,
    start: number,
    duration: number,
    audio: NonNullable<MediaProbeResult["audio"]>,
    signal: AbortSignal,
  ): PcmStream;
}

// ---- RIFF/WAVE (pure TS — always available) --------------------------------

const u16 = (b: Uint8Array, o: number): number => b[o]! | (b[o + 1]! << 8);
const u32 = (b: Uint8Array, o: number): number =>
  (b[o]! | (b[o + 1]! << 8) | (b[o + 2]! << 16) | (b[o + 3]! << 24)) >>> 0;

interface WavInfo {
  format: number; // 1=PCM int, 3=IEEE float
  channels: number;
  sampleRate: number;
  byteRate: number;
  bitsPerSample: number;
  dataOffset: number;
  dataSize: number;
}

function parseWav(bytes: Uint8Array, totalLength = bytes.byteLength): WavInfo | null {
  if (bytes.length < 44) return null;
  const tag = (o: number): string =>
    String.fromCharCode(bytes[o]!, bytes[o + 1]!, bytes[o + 2]!, bytes[o + 3]!);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let fmt: { format: number; channels: number; sampleRate: number; byteRate: number; bits: number } | null = null;
  let data: { offset: number; size: number } | null = null;
  let o = 12;
  while (o + 8 <= bytes.length) {
    const id = tag(o);
    const size = u32(bytes, o + 4);
    const body = o + 8;
    if (id === "fmt " && body + 16 <= bytes.length) {
      fmt = {
        format: u16(bytes, body),
        channels: u16(bytes, body + 2),
        sampleRate: u32(bytes, body + 4),
        byteRate: u32(bytes, body + 8),
        bits: u16(bytes, body + 14),
      };
    } else if (id === "data") {
      data = { offset: body, size: Math.min(size, totalLength - body) };
      break; // data is last meaningful chunk
    }
    o = body + size + (size % 2); // chunks are 2-byte aligned
  }
  if (fmt === null || data === null || fmt.byteRate <= 0) return null;
  return {
    format: fmt.format,
    channels: fmt.channels,
    sampleRate: fmt.sampleRate,
    byteRate: fmt.byteRate,
    bitsPerSample: fmt.bits,
    dataOffset: data.offset,
    dataSize: data.size,
  };
}

export function wavDecoder(): MediaDecoder {
  return {
    name: "wav",
    forRangedSource(source, initial) {
      const wav = parseWav(initial, source.length);
      if (wav === null || wav.channels <= 0 || wav.sampleRate <= 0 ||
        !(wav.format === 3 && wav.bitsPerSample === 32 || wav.format === 1 && [8, 16, 24].includes(wav.bitsPerSample))) return Promise.resolve(null);
      const frameBytes = (wav.bitsPerSample / 8) * wav.channels;
      const frames = Math.floor(wav.dataSize / frameBytes);
      const probe: MediaProbeResult = {
        durationSec: frames / wav.sampleRate, audio: { channels: wav.channels, sampleRate: wav.sampleRate }, mime: "audio/wav",
      };
      const decode = async (first: number, count: number): Promise<DecodedAudio | null> => {
        const bytes = await source.read(wav.dataOffset + first * frameBytes, count * frameBytes);
        return decodeWavAudio(bytes, { ...wav, dataOffset: 0, dataSize: bytes.byteLength });
      };
      return Promise.resolve({
        name: "wav",
        probe: () => Promise.resolve(probe),
        decodeAudio: () => decode(0, frames),
        decodeAudioWindow: (_bytes, start, duration) => {
          const first = Math.min(frames, Math.max(0, Math.floor(start * wav.sampleRate)));
          const last = Math.min(frames, Math.max(first, Math.round((start + duration) * wav.sampleRate)));
          return decode(first, last - first);
        },
        bufferedRanges() {
          const ranges: [number, number][] = [];
          for (const [start, end] of source.bufferedByteRanges()) {
            const first = Math.max(0, Math.ceil((start - wav.dataOffset) / frameBytes));
            const last = Math.min(frames, Math.floor((end - wav.dataOffset) / frameBytes));
            if (last > first) ranges.push([first / wav.sampleRate, last / wav.sampleRate]);
          }
          return ranges;
        },
      } satisfies MediaDecoder);
    },
    probe(bytes: Uint8Array): Promise<MediaProbeResult | null> {
      const w = parseWav(bytes);
      if (w === null) return Promise.resolve(null);
      return Promise.resolve({
        durationSec: w.dataSize / w.byteRate,
        audio: { channels: w.channels, sampleRate: w.sampleRate },
        mime: "audio/wav",
      });
    },
    decodeAudio(bytes: Uint8Array): Promise<DecodedAudio | null> {
      const w = parseWav(bytes);
      return Promise.resolve(w === null ? null : decodeWavAudio(bytes, w));
    },
  };
}

function decodeWavAudio(bytes: Uint8Array, w: WavInfo): DecodedAudio | null {
  const frames = Math.floor(w.dataSize / Math.max(1, (w.bitsPerSample / 8) * w.channels));
  const total = frames * w.channels;
  const out = new Float32Array(total);
  const d = w.dataOffset;
  if (w.format === 3 && w.bitsPerSample === 32) {
    for (let i = 0; i < total; i++) {
      const o = d + i * 4;
      if (o + 4 > bytes.length) break;
      out[i] = new DataView(bytes.buffer, bytes.byteOffset + o, 4).getFloat32(0, true);
    }
  } else if (w.format === 1 && w.bitsPerSample === 16) {
    for (let i = 0; i < total; i++) {
      const o = d + i * 2;
      if (o + 2 > bytes.length) break;
      const v = u16(bytes, o);
      out[i] = ((v >= 0x8000 ? v - 0x10000 : v) / 0x8000);
    }
  } else if (w.format === 1 && w.bitsPerSample === 8) {
    for (let i = 0; i < total; i++) {
      if (d + i >= bytes.length) break;
      out[i] = (bytes[d + i]! - 128) / 128;
    }
  } else if (w.format === 1 && w.bitsPerSample === 24) {
    for (let i = 0; i < total; i++) {
      const o = d + i * 3;
      if (o + 3 > bytes.length) break;
      let v = bytes[o]! | (bytes[o + 1]! << 8) | (bytes[o + 2]! << 16);
      if (v >= 0x800000) v -= 0x1000000;
      out[i] = v / 0x800000;
    }
  } else {
    return null;
  }
  return { samples: out, sampleRate: w.sampleRate, channels: w.channels };
}

// ---- ffmpeg / ffprobe subprocess bridge -------------------------------------

const verifiedTools = new Set<string>();

/** One sync probe of PATH — resolved once at construction (spawnSync, ~ms). */
function toolExists(bin: string): boolean {
  const key = JSON.stringify([bin, process.env["PATH"], process.cwd()]);
  if (verifiedTools.has(key)) return true;
  try {
    execFileSync(bin, ["-version"], { stdio: "ignore", timeout: 5000 });
    if (verifiedTools.size >= 16) verifiedTools.delete(verifiedTools.values().next().value!);
    verifiedTools.add(key);
    return true;
  } catch {
    return false;
  }
}

const codecLists = new Map<string, ReadonlySet<string>>();

function availableCodecs(binary: string): ReadonlySet<string> {
  let codecs = codecLists.get(binary);
  if (codecs !== undefined) return codecs;
  try {
    const list = execFileSync(binary, ["-hide_banner", "-decoders"], { encoding: "utf8", timeout: 3000, maxBuffer: 1 << 20 });
    codecs = new Set([...list.matchAll(/^\s[VAS][A-Z.]{5}\s+([a-zA-Z0-9_-]+)\s+/gm)].map((line) => line[1]!));
  } catch {
    codecs = new Set();
  }
  codecLists.set(binary, codecs);
  return codecs;
}

interface FfprobeStream {
  readonly codec_type?: string;
  readonly start_time?: string;
  readonly duration?: string;
  readonly width?: number;
  readonly height?: number;
  readonly channels?: number;
  readonly sample_rate?: string;
  readonly avg_frame_rate?: string;
  readonly codec_name?: string;
  readonly pix_fmt?: string;
  readonly tags?: { readonly alpha_mode?: string };
}

interface FfprobeOut {
  readonly format?: { readonly duration?: string; readonly start_time?: string; readonly format_name?: string };
  readonly streams?: readonly FfprobeStream[];
}

function ffprobeDuration(out: FfprobeOut, readTrackDuration: boolean): number {
  const duration = Number(out.format?.duration);
  if (Number.isFinite(duration) || !readTrackDuration) return duration;
  let first = Infinity;
  let last = -Infinity;
  for (const stream of out.streams ?? []) {
    if (stream.codec_type !== "video" && stream.codec_type !== "audio") continue;
    const start = Number(stream.start_time ?? 0);
    const length = Number(stream.duration);
    if (!Number.isFinite(start) || !Number.isFinite(length) || length <= 0) continue;
    first = Math.min(first, start);
    last = Math.max(last, start + length);
  }
  const start = Number(out.format?.start_time);
  const span = last - (Number.isFinite(start) ? start : first);
  return Number.isFinite(span) && span > 0 ? span : NaN;
}

function ffmpegMime(formatName: string | undefined, hasVideo: boolean): string | undefined {
  if (formatName === undefined) return undefined;
  const f = formatName.toLowerCase();
  if (f.includes("mp4") || f.includes("mov")) return hasVideo ? "video/mp4" : "audio/mp4";
  if (f.includes("webm") || f.includes("matroska")) return hasVideo ? "video/webm" : "audio/webm";
  if (f === "wav") return "audio/wav";
  if (f.includes("mp3")) return "audio/mpeg";
  if (f.includes("ogg")) return hasVideo ? "video/ogg" : "audio/ogg";
  if (f.includes("flac")) return "audio/flac";
  return undefined;
}

const execFileP = (
  bin: string,
  args: readonly string[],
  maxBuffer: number,
  timeout?: number,
  env?: NodeJS.ProcessEnv,
): Promise<{ stdout: Buffer; stderr: Buffer }> =>
  new Promise((resolve, reject) => {
    execFile(bin, args as string[], {
      maxBuffer, encoding: "buffer", ...(timeout === undefined ? {} : { timeout }), ...(env === undefined ? {} : { env }),
    }, (err, stdout, stderr) => {
      if (err !== null) {
        reject(new Error(`${bin} failed: ${err.message} ${String(stderr)}`));
        return;
      }
      resolve({ stdout: stdout as unknown as Buffer, stderr: stderr as unknown as Buffer });
    });
  });

/**
 * The platform codec bridge. `ffmpeg`/`ffprobe` must be on PATH (or pass
 * explicit paths); without them `probe` returns null and the decoder is a
 * no-op — the WAV decoder remains as the always-available floor.
 */
export function ffmpegDecoder(
  paths: { ffmpeg?: string; ffprobe?: string } = {},
): MediaDecoder | null {
  const ffmpeg = paths.ffmpeg ?? "ffmpeg";
  const ffprobe = paths.ffprobe ?? "ffprobe";
  if (!toolExists(ffprobe) || !toolExists(ffmpeg)) return null;
  const writeTmp = async (bytes: Uint8Array): Promise<string> => {
    const directory = await mkdtemp(join(mediaDirectory(), "engine-media-"));
    const p = join(directory, "source");
    try {
      await writeFile(p, bytes);
    } catch (error) {
      await rm(directory, { recursive: true, force: true });
      throw error;
    }
    return p;
  };
  const cleanup = (p: string): void => {
    void rm(dirname(p), { recursive: true, force: true }).catch(() => undefined);
  };
  const make = (input?: RangedDecoderInput, key?: Uint8Array, absoluteTimestamps = false): MediaDecoder => {
    const env = input === undefined ? undefined : rangedDecoderEnvironment();
    const keyArgs = (): string[] => key === undefined ? [] : ["-decryption_key", Buffer.from(key).toString("hex")];
    const seekArgs = absoluteTimestamps ? ["-seek_timestamp", "1", "-enable_drefs", "0"] : [];
    const av1Decoder = (): string | undefined => ["libdav1d", "libaom-av1"].find((name) => availableCodecs(ffmpeg).has(name));
    const videoArgs = (codec: string | undefined): string[] => {
      const name = codec === "av1" ? av1Decoder() : undefined;
      return name === undefined ? [] : ["-c:v", name];
    };
    const fileArgs = (path: string, bounded = false): string[] => [
      ...keyArgs(), ...(input === undefined ? ["-i", path] : rangedDecoderArgs(input, bounded)),
    ];
    const disposeInput = (path: string): void => { if (input === undefined) cleanup(path); };
    const audioWindowArgs = (path: string, start: number, duration: number, audio: NonNullable<MediaProbeResult["audio"]>): string[] => {
      const frames = Math.round(duration * audio.sampleRate);
      return [
        "-nostdin", "-v", "error", "-threads", "1", "-ss", String(start), ...seekArgs, ...fileArgs(path), "-map", "0:a:0",
        "-af", `aformat=sample_rates=${audio.sampleRate},atrim=end_sample=${frames}`,
        "-ac", String(audio.channels), "-ar", String(audio.sampleRate), "-f", "f32le", "-acodec", "pcm_f32le",
      ];
    };
    return {
      name: "ffmpeg",
      supportsCodec: (codec) => codec === "av1" ? av1Decoder() !== undefined : availableCodecs(ffmpeg).has(codec),
      forClearKey: (license) => make(input, license, absoluteTimestamps),
      forMediaSource: () => make(input, key, true),
      async forRangedSource(source, initial) {
        const format = rangedDecoderFormat(initial);
        return format === null ? null : make({ url: await source.decoderUrl(), format }, key, absoluteTimestamps);
      },
      async probe(bytes: Uint8Array, mimeHint?: string): Promise<MediaProbeResult | null> {
        void mimeHint;
        const p = input?.url ?? await writeTmp(bytes);
        try {
          const { stdout } = await execFileP(
            ffprobe,
            [
              "-v", "error", "-print_format", "json", "-show_format", "-show_streams",
              ...(input?.format === "mov" || input?.format === "matroska" ? ["-nofind_stream_info"] : []),
              ...fileArgs(p, true),
            ],
            8 << 20,
            input === undefined ? undefined : 8_000,
            env,
          );
          const out = JSON.parse(stdout.toString("utf8")) as FfprobeOut;
          if (out.streams === undefined || out.streams.length === 0) return null;
          const vs = out.streams.find((s) => s.codec_type === "video");
          const as = out.streams.find((s) => s.codec_type === "audio");
          if (vs === undefined && as === undefined) return null;
          const durationSec = ffprobeDuration(out, input?.format === "mov");
          const [frames, seconds] = (vs?.avg_frame_rate ?? "").split("/").map(Number);
          const frameRate = Number(frames) / Number(seconds);
          const opaque = vs?.tags?.alpha_mode !== "1" && (vs?.codec_name === "h264"
            || /^yuvj?(?:420|422|444|440|411|410)p(?:(?:9|10|12|14|16)(?:le|be))?$/.test(vs?.pix_fmt ?? ""));
          return {
            durationSec: Number.isFinite(durationSec) ? durationSec : NaN,
            ...(vs !== undefined && vs.width !== undefined && vs.height !== undefined
              ? { video: { width: vs.width, height: vs.height, ...(Number.isFinite(frameRate) && frameRate > 0 ? { frameRate } : {}),
                ...(vs.codec_name === undefined ? {} : { codec: vs.codec_name }), ...(opaque ? { opaque: true } : {}) } }
              : {}),
            ...(as !== undefined
              ? {
                  audio: {
                    channels: as.channels ?? 2,
                    sampleRate: Number(as.sample_rate) || 0,
                  },
                }
              : {}),
            ...(ffmpegMime(out.format?.format_name, vs !== undefined) !== undefined
              ? { mime: ffmpegMime(out.format?.format_name, vs !== undefined) }
              : {}),
          };
        } catch {
          return null;
        } finally {
          disposeInput(p);
        }
      },
      async frameAt(
        bytes: Uint8Array,
        timeSec: number,
        meta: MediaProbeResult,
      ): Promise<DecodedImage | null> {
        const v = meta.video;
        if (v === undefined || v.width <= 0 || v.height <= 0) return null;
        const tail = Number.isFinite(meta.durationSec)
          ? Math.max(0, meta.durationSec - 2 / (v.frameRate ?? 25))
          : Number.POSITIVE_INFINITY;
        const position = Math.max(0, Math.min(timeSec, tail));
        const p = input?.url ?? await writeTmp(bytes);
        try {
          const { stdout } = await execFileP(
            ffmpeg,
            [
              "-nostdin", "-v", "error", "-threads", "2",
              "-ss", String(position),
              ...seekArgs,
              ...videoArgs(v.codec),
              ...fileArgs(p, true),
              "-frames:v", "1", "-threads", "1",
              "-f", "rawvideo",
              "-pix_fmt", "rgba",
              "-",
            ],
            v.width * v.height * 4 + (1 << 20),
            2500,
            env,
          );
          if (stdout.length < v.width * v.height * 4) return null;
          return {
            width: v.width,
            height: v.height,
            pixels: new Uint8ClampedArray(stdout.subarray(0, v.width * v.height * 4)),
            format: "raw",
          };
        } catch {
          return null;
        } finally {
          disposeInput(p);
        }
      },
      streamVideoParts(parts, start, video, frameRate) {
        return startVideoFrameStream(ffmpeg, { parts }, start, video.width, video.height, frameRate,
          key === undefined && seekArgs.length === 0 && video.codec !== "av1" ? undefined : [...keyArgs(), ...seekArgs, ...videoArgs(video.codec)]);
      },
      streamVideo(bytes, start, video, frameRate) {
        return startVideoFrameStream(ffmpeg, input ?? bytes, start, video.width, video.height, frameRate,
          key === undefined && seekArgs.length === 0 && video.codec !== "av1" ? undefined : [...keyArgs(), ...seekArgs, ...videoArgs(video.codec)]);
      },
      async decodeAudio(bytes: Uint8Array): Promise<DecodedAudio | null> {
        const meta = await this.probe(bytes);
        if (meta === null || meta.audio === undefined) return null;
        const p = input?.url ?? await writeTmp(bytes);
        try {
          const { stdout } = await execFileP(
            ffmpeg,
            ["-v", "error", ...fileArgs(p), "-vn", "-f", "f32le", "-acodec", "pcm_f32le", "-"],
            512 << 20,
            undefined,
            env,
          );
          const samples = new Float32Array(
            stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + (stdout.length & ~3)),
          );
          return { samples, sampleRate: meta.audio.sampleRate, channels: meta.audio.channels };
        } catch {
          return null;
        } finally {
          disposeInput(p);
        }
      },
      async decodeAudioWindow(bytes, start, duration, audio): Promise<DecodedAudio | null> {
        const p = input?.url ?? await writeTmp(bytes);
        try {
          const { stdout } = await execFileP(ffmpeg, [...audioWindowArgs(p, start, duration, audio), "-"],
            8 << 20, input === undefined ? undefined : 8_000, env);
          const frameBytes = audio.channels * Float32Array.BYTES_PER_ELEMENT;
          const length = Math.min(stdout.length - (stdout.length % frameBytes), Math.round(duration * audio.sampleRate) * frameBytes);
          if (length === 0) return null;
          const samples = new Float32Array(stdout.buffer.slice(stdout.byteOffset, stdout.byteOffset + length));
          return { samples, ...audio };
        } catch {
          return null;
        } finally {
          disposeInput(p);
        }
      },
      streamAudioWindows(bytes, start, duration, audio, signal) {
        const args = audioWindowArgs(input?.url ?? "", start, duration, audio);
        const argument = args.indexOf("-i");
        return startPcmStream({
          binary: ffmpeg,
          input: input?.url ?? bytes,
          beforeInput: args.slice(0, argument),
          afterInput: [...args.slice(argument + 2), "-flush_packets", "1", "pipe:1"],
          ...(env === undefined ? {} : { env, timeout: 8_000 }),
        }, start, duration, audio, signal);
      },
    };
  };
  return make();
}

/** The always-on WAV decoder plus the platform bridge when ffmpeg exists. */
export function defaultMediaDecoders(paths?: { ffmpeg?: string; ffprobe?: string }): MediaDecoder[] {
  const out: MediaDecoder[] = [wavDecoder()];
  const ff = ffmpegDecoder(paths);
  if (ff !== null) out.push(ff);
  out.push(portableAudioDecoder());
  return out;
}

// ---------------------------------------------------------------------------
// MIME playability (canPlayType / <source type> selection)
// ---------------------------------------------------------------------------

const MIME_FAMILIES: ReadonlyArray<readonly [RegExp, "audio" | "video", "wav" | "ffmpeg"]> = [
  [/^audio\/(x-?)?(wav|wave|vnd\.wave)$/i, "audio", "wav"],
  [/^audio\/(mpeg|mp3)$/i, "audio", "ffmpeg"],
  [/^audio\/(mp4|m4a|aac|ogg|flac|webm|x-m4a)$/i, "audio", "ffmpeg"],
  [/^video\/(mp4|webm|ogg|quicktime|x-matroska|3gpp2?)$/i, "video", "ffmpeg"],
];

function codecsKnown(mime: string): boolean {
  const m = /codecs\s*=\s*"([^"]+)"/i.exec(mime);
  if (m === null) return true; // bare mime
  return m[1]!.split(",").every((c) => {
    const t = c.trim().toLowerCase();
    return /^(avc1|av01|vp8|vp9|vp09|hvc1|hev1|mp4a|mp3|opus|vorbis|flac|aac|pcm|theora|h264|h265)/.test(t);
  });
}

/** HTMLMediaElement.canPlayType semantics over the live decoder set. */
export function canPlayMime(mime: string, decoders: readonly MediaDecoder[]): "" | "maybe" | "probably" {
  const base = mime.split(";")[0]!.trim();
  if (base === "") return "";
  if (decoders.some((decoder) => decoder.name === "portable-audio") && portableAudioSupports(mime)) {
    return /codecs\s*=/.test(mime) ? "probably" : "maybe";
  }
  const fam = MIME_FAMILIES.find(([re]) => re.test(base));
  if (fam === undefined) return "";
  const need = fam[2];
  const have = decoders.some((d) => (need === "wav" ? d.name === "wav" : d.name === "ffmpeg"));
  if (!have) return "";
  return codecsKnown(mime) ? (/codecs\s*=/.test(mime) ? "probably" : "maybe") : "";
}

// ---------------------------------------------------------------------------
// MediaEngine — per-document HTMLMediaElement state machines
// ---------------------------------------------------------------------------

export const NETWORK_EMPTY = 0;
export const NETWORK_IDLE = 1;
export const NETWORK_LOADING = 2;
export const NETWORK_NO_SOURCE = 3;
export const HAVE_NOTHING = 0;
export const HAVE_METADATA = 1;
export const HAVE_CURRENT_DATA = 2;
export const HAVE_FUTURE_DATA = 3;
export const HAVE_ENOUGH_DATA = 4;
export const MEDIA_ERR_ABORTED = 1;
export const MEDIA_ERR_NETWORK = 2;
export const MEDIA_ERR_DECODE = 3;
export const MEDIA_ERR_SRC_NOT_SUPPORTED = 4;

export interface MediaClock {
  now(): number; // ms — the page loop's clock (virtual or real)
  setTimeout(fn: () => void, ms: number): number;
  clearTimeout(id: number): void;
}

/**
 * A {@link MediaClock} backed by the host's real timers — used where no
 * virtual event loop exists (module-script runner, detached `Audio()`).
 * Numeric ids wrap Node's opaque Timeout handles so callers stay typed.
 */
export function nodeMediaClock(): MediaClock {
  const handles = new Map<number, ReturnType<typeof setTimeout>>();
  let next = 0;
  return {
    now: () => performance.now(),
    setTimeout: (fn, ms) => {
      const id = ++next;
      handles.set(id, setTimeout(() => {
        handles.delete(id);
        fn();
      }, ms));
      return id;
    },
    clearTimeout: (id) => {
      const h = handles.get(id);
      handles.delete(id);
      if (h !== undefined) clearTimeout(h);
    },
  };
}

export interface MediaFetchInit {
  readonly destination: "video" | "audio";
  /** Present ⇒ mode:"cors" fetch (the element's `crossorigin` mapping). */
  readonly cors?: { readonly credentials: "same-origin" | "include" } | undefined;
  readonly range?: MediaByteRange;
  readonly acceptFullResponse?: boolean;
}

export interface MediaEngineDeps {
  dom(): DomTree;
  baseUrl(): string;
  setAttribute(id: NodeId, name: string, value: string): void;
  removeAttribute(id: NodeId, name: string): void;
  /**
   * The document's media fetch channel — `destination:"video"|"audio"`,
   * `mode` per `crossorigin`, COEP/COOP/CSP already enforced by the host
   * adapter. `null` ⇒ fetch failed; `undefined` deps ⇒ never fetch.
   */
  fetchMedia?(
    url: string,
    init: MediaFetchInit,
  ): Promise<MediaFetchResult | null>;
  fetchTrack?(url: string, cors: MediaFetchInit["cors"], signal: AbortSignal): Promise<Uint8Array | null>;
  /** `media-src` CSP gate on the RESOLVED url — false ⇒ refuse like a network failure. */
  mediaAllowed?(url: string): boolean;
  /** `img-src` channel for `poster` — poster fetches are image fetches (Fetch §images). */
  fetchPoster?(url: string): Promise<DecodedImage | undefined>;
  mediaEnv?: MediaEnvironment;
  autoplayAllowed?: boolean;
  encryptedMediaPermitted?: boolean;
  decoders?: MediaDecoder[];
}

interface MediaResource {
  readonly src: string;
  readonly bytes: Uint8Array;
  readonly mime?: string;
  readonly probe: MediaProbeResult;
  readonly decoder: MediaDecoder;
  readonly range?: RangedMediaSource;
  readonly originClean?: boolean;
  readonly segmentResource?: SourceResource;
}

interface StreamInput {
  readonly stream: MediaStream;
  readonly unsubscribe: () => void;
}

interface EncryptedLoad {
  readonly encryption: Mp4Encryption;
  response: MediaFetchResult;
  range: RangedMediaSource | null;
  activeKey: Buffer | null;
  waiting: boolean;
}

interface PendingPlay {
  resolve(): void;
  reject(err: unknown): void;
}

/** Internal per-element state — the DOM interface reflects over this. */
export interface MediaElementState {
  readonly id: NodeId;
  readonly kind: "video" | "audio";
  networkState: 0 | 1 | 2 | 3;
  readyState: 0 | 1 | 2 | 3 | 4;
  error: { readonly code: number; readonly message: string } | null;
  currentSrc: string;
  resource: MediaResource | null;
  mediaSource: MediaSourceHandle | null;
  audioResource: SourceResource | null;
  bufferedEnd: number;
  buffering: boolean;
  playbackStarted: boolean;
  /** In-flight resource selection/generation — `load()` bumps to cancel. */
  generation: number;
  loading: Promise<void> | null;
  // playback clock
  paused: boolean;
  ended: boolean;
  seeking: boolean;
  baseTimeSec: number;
  clockStartMs: number | null;
  playbackRate: number;
  defaultPlaybackRate: number;
  volume: number;
  muted: boolean;
  audioKey: string;
  audioRevision: number;
  readonly audioWindows: Map<number, Promise<DecodedAudio | null>>;
  readonly bufferedAudio: Map<number, number>;
  pendingSeek: number | null;
  readonly pendingPlays: PendingPlay[];
  endTimer: number | null;
  timeupdateTimer: number | null;
  trackTimer: number | null;
  /** ms-quantized playback-time → decoded frame (null cached = decode failed). */
  readonly frameCache: Map<number, DecodedImage | null>;
  poster: DecodedImage | null | undefined; // undefined = not attempted
  paintFrame: DecodedImage | null; // what `frames()` hands paint right now
  paintTime: number | null;
}

const emptyRanges = { length: 0, start: (_i: number): number => 0, end: (_i: number): number => 0 };
const PCM_PREFETCH_SECONDS = 6;

interface VideoStream {
  readonly resource: WeakRef<SourceResource | Uint8Array>;
  readonly end: number;
  readonly revision: number;
  readonly sourceGeneration: number;
  readonly decoder: VideoFrameStream;
  waited?: boolean;
  next?: VideoStream;
}

const timeRanges = (pairs: readonly (readonly [number, number])[]): {
  readonly length: number;
  start(i: number): number;
  end(i: number): number;
} => ({
  length: pairs.length,
  start: (i: number): number => {
    if (!Number.isInteger(i) || i < 0 || i >= pairs.length) throw new DOMException("Invalid time range index", "IndexSizeError");
    return pairs[i]![0];
  },
  end: (i: number): number => {
    if (!Number.isInteger(i) || i < 0 || i >= pairs.length) throw new DOMException("Invalid time range index", "IndexSizeError");
    return pairs[i]![1];
  },
});

type TimeInterval = readonly [number, number];

function mergeMediaIntervals(ranges: readonly TimeInterval[], duration: number): TimeInterval[] {
  const merged: [number, number][] = [];
  for (const [first, last] of [...ranges].sort((a, b) => a[0] - b[0])) {
    const start = Math.max(0, first);
    const end = Number.isFinite(duration) ? Math.min(last, duration) : last;
    if (!(end > start)) continue;
    const previous = merged.at(-1);
    if (previous !== undefined && start <= previous[1] + 1e-6) previous[1] = Math.max(previous[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export class MediaEngine {
  readonly deps: MediaEngineDeps;
  readonly textTracks: MediaTextTracks;
  #configuredDecoders: readonly MediaDecoder[] | undefined;
  readonly #states = new Map<NodeId, MediaElementState>();
  #background = false;
  #hiddenTrack: string | undefined;
  readonly #scriptVideo = new WeakSet<MediaElementState>();

  get videoSuspended(): boolean { return this.#hiddenTrack !== undefined; }

  useVideoPixels(id: NodeId): DecodedImage | undefined {
    const state = this.#states.get(id);
    if (!state || state.kind !== "video") return;
    this.#scriptVideo.add(state);
    if (this.#hiddenTrack === state.audioKey) this.setHiddenTrack(undefined);
    return state.paintFrame ?? undefined;
  }

  setHiddenTrack(key: string | undefined): void {
    if (this.#hiddenTrack === key) return;
    this.#hiddenTrack = undefined;
    if (key !== undefined) {
      for (const state of this.#states.values()) {
        if (state.audioKey !== key || this.#captures.has(state) || this.#streamInputs.has(state) || this.#scriptVideo.has(state)) continue;
        this.#hiddenTrack = key;
        this.#stopVideoStream(state);
        state.frameCache.clear();
        if (state.audioResource) state.resource?.segmentResource?.releaseJoinedBytes?.();
        break;
      }
    }
    this.#notifyPlayback();
  }

  setBackground(background: boolean): void {
    this.#background = background;
    for (const state of this.#states.values()) {
      state.resource?.range?.setBackground(background);
      this.#encrypted.get(state)?.range?.setBackground(background);
      if (background) this.#trimInactive(state);
    }
  }
  #trimInactive(st: MediaElementState): void {
    if (!st.paused || st.seeking || this.#captures.has(st) || this.#streamInputs.has(st)) return;
    this.#stopVideoStream(st);
    this.#clearAudioWindows(st);
    st.frameCache.clear();
    st.resource?.segmentResource?.releaseJoinedBytes?.();
    st.audioResource?.releaseJoinedBytes?.();
    const activity = this.#videoFrameActivity.get(st);
    if (activity && activity.rasterImage !== st.paintFrame) activity.rasterImage = null;
  }

  readonly #playingDecodes = new WeakMap<MediaElementState, Promise<void>>();
  readonly #rangePreparations = new WeakMap<MediaElementState, {
    readonly generation: number;
    readonly revision: number;
    readonly job: Promise<void>;
  }>();
  readonly #videoStreams = new Map<MediaElementState, VideoStream>();
  readonly #loadedSourceData = new WeakSet<MediaElementState>();
  readonly #played = new WeakMap<MediaElementState, TimeInterval[]>();
  readonly #videoFrameActivity = new WeakMap<MediaElementState, VideoFrameActivity>();
  readonly #videoFrameCallbacks = new Map<MediaElementState, Map<number, { after: number; callback: VideoFrameCallback }>>();
  #nextVideoFrameCallback = 0;
  #emit: ((id: NodeId, type: string, event?: Event) => void) | null = null;
  #clock: MediaClock | null = null;
  #disposed = false;
  #frameRevision = 0;
  #playbackListener: (() => void) | undefined;
  #playbackNotificationQueued = false;
  readonly #mediaSources: ReturnType<typeof createMediaSourceApi>;
  readonly #mediaKeysApi: ReturnType<typeof createMediaKeysApi>;
  readonly #encrypted = new WeakMap<MediaElementState, EncryptedLoad>();
  readonly #keyBindings = new WeakMap<MediaElementState, { readonly keys: MediaKeys; readonly unsubscribe: () => void }>();
  readonly #waitingSourceKeys = new WeakSet<MediaElementState>();
  readonly #captures = new WeakMap<MediaElementState, ElementCapture>();
  readonly #streamInputs = new WeakMap<MediaElementState, StreamInput>();
  readonly #audioJobs = new WeakMap<MediaElementState, Set<AbortController>>();
  readonly #audioBatches = new WeakMap<MediaElementState, PcmBatch[]>();

  constructor(deps: MediaEngineDeps) {
    this.deps = deps;
    this.#configuredDecoders = deps.decoders;
    this.textTracks = new MediaTextTracks({
      dom: () => deps.dom(),
      baseUrl: () => deps.baseUrl(),
      currentTime: (id) => this.currentTime(this.state(id)),
      pause: (id) => this.pause(this.state(id)),
      emit: (id, type) => this.#emit?.(id, type),
      changed: (id) => this.#armTrackTimer(this.state(id)),
      ...(deps.fetchTrack !== undefined ? { fetchTrack: (url, media, signal) => deps.fetchTrack!(url, this.#corsInit(media), signal) } : {}),
    });
    this.#mediaSources = createMediaSourceApi(() => deps.baseUrl(), () => this.decoders.find((decoder) => decoder.name === "ffmpeg"));
    this.#mediaKeysApi = createMediaKeysApi(() => this.decoders.some((decoder) => decoder.forClearKey !== undefined),
      deps.encryptedMediaPermitted !== false, (mime) => canPlayMime(mime, this.decoders) !== "");
  }

  get sourceGlobals() { return { ...this.#mediaSources.globals, MediaStream, MediaStreamTrack, MediaStreamTrackEvent }; }
  get frameRevision(): number { return this.#frameRevision; }

  observePlayback(listener: () => void): () => void {
    this.#playbackListener = listener;
    return () => {
      if (this.#playbackListener === listener) this.#playbackListener = undefined;
    };
  }

  #notifyPlayback(): void {
    if (this.#playbackListener === undefined || this.#playbackNotificationQueued) return;
    this.#playbackNotificationQueued = true;
    queueMicrotask(() => {
      this.#playbackNotificationQueued = false;
      this.#playbackListener?.();
    });
  }

  #publishFrame(st: MediaElementState, frame: DecodedImage | null, time: number | null): void {
    if (st.paintFrame !== frame) this.#frameRevision += 1;
    st.paintFrame = frame;
    st.paintTime = time;
  }

  #frameActivity(st: MediaElementState): VideoFrameActivity {
    let activity = this.#videoFrameActivity.get(st);
    if (activity === undefined) {
      activity = { ringCounts: new WeakMap(), dropped: 0, latest: null, rasterImage: null, native: false };
      this.#videoFrameActivity.set(st, activity);
    }
    return activity;
  }

  composeVideoFrames(nativeTrack?: string): void {
    for (const st of this.#states.values()) {
      if (st.kind !== "video" || st.paintFrame === null || st.paintTime === null) continue;
      const activity = this.#frameActivity(st);
      const { paintFrame, paintTime } = st;
      const oncePresented = activity.native && activity.latest?.mediaTime === paintTime;
      activity.native = nativeTrack === st.audioKey;
      if (activity.native || activity.rasterImage === paintFrame) continue;
      activity.rasterImage = paintFrame;
      if (oncePresented) continue;
      activity.latest = { time: performance.now(), mediaTime: paintTime, width: paintFrame.width, height: paintFrame.height,
        presentedFrames: (activity.latest?.presentedFrames ?? 0) + 1 };
    }
  }

  #observeVideoPresentation(st: MediaElementState): VideoFrameActivity {
    const activity = this.#frameActivity(st);
    if (!activity.native) return activity;
    const stream = this.#videoStreams.get(st);
    if (stream === undefined || stream.sourceGeneration !== st.generation || stream.revision !== st.audioRevision) return activity;
    for (const ring of [stream.decoder.ring, stream.next?.decoder.ring]) {
      if (ring === undefined) continue;
      const frame = presentedVideoFrame(ring);
      if (frame === undefined) continue;
      const prior = activity.ringCounts.get(ring);
      const last = prior?.count ?? 0;
      if (frame.count <= last) continue;
      const index = Math.round((frame.time - ring.start) * ring.frameRate);
      if (prior) activity.dropped += Math.max(0, index - prior.index - (frame.count - last));
      activity.ringCounts.set(ring, { count: frame.count, index });
      activity.latest = { time: performance.now() - frame.millisecondsAgo, mediaTime: frame.time,
        width: ring.width, height: ring.height, presentedFrames: (activity.latest?.presentedFrames ?? 0) + frame.count - last };
    }
    return activity;
  }

  playbackQuality(st: MediaElementState) {
    const activity = this.#observeVideoPresentation(st);
    return { totalVideoFrames: (activity.latest?.presentedFrames ?? 0) + activity.dropped,
      droppedVideoFrames: activity.dropped, corruptedVideoFrames: 0 };
  }

  requestVideoFrameCallback(st: MediaElementState, callback: VideoFrameCallback): number {
    const after = this.#observeVideoPresentation(st).latest?.presentedFrames ?? 0;
    const id = ++this.#nextVideoFrameCallback;
    const callbacks = this.#videoFrameCallbacks.get(st) ?? new Map<number, { after: number; callback: VideoFrameCallback }>();
    callbacks.set(id, { after, callback });
    this.#videoFrameCallbacks.set(st, callbacks);
    return id;
  }

  cancelVideoFrameCallback(st: MediaElementState, id: number): void {
    const callbacks = this.#videoFrameCallbacks.get(st);
    if (callbacks === undefined) return;
    callbacks.delete(id);
    if (callbacks.size === 0) this.#videoFrameCallbacks.delete(st);
  }

  hasVideoFrameCallbacks(): boolean {
    for (const [st, callbacks] of this.#videoFrameCallbacks) {
      const count = this.#observeVideoPresentation(st).latest?.presentedFrames ?? 0;
      if (!st.paused || st.seeking) return true;
      for (const entry of callbacks.values()) {
        if (entry.after < count) return true;
      }
    }
    return false;
  }

  runVideoFrameCallbacks(now: number, realTime: boolean, onError: (error: unknown) => void): void {
    for (const [st, callbacks] of this.#videoFrameCallbacks) {
      const latest = this.#observeVideoPresentation(st).latest;
      if (latest === null) continue;
      const { time, ...frame } = latest;
      const presentationTime = realTime ? Math.max(0, now - Math.max(0, performance.now() - time)) : now;
      for (const [id, entry] of [...callbacks]) {
        if (entry.after >= frame.presentedFrames || !callbacks.delete(id)) continue;
        try {
          entry.callback(now, { ...frame, presentationTime, expectedDisplayTime: now });
        } catch (error) {
          onError(error);
        }
      }
      if (callbacks.size === 0 && this.#videoFrameCallbacks.get(st) === callbacks) this.#videoFrameCallbacks.delete(st);
    }
  }

  installEncryptedMedia(sandbox: Record<string, unknown>, url: string): void {
    const navigator = sandbox["navigator"];
    if (!isPotentiallyTrustworthyUrl(url) || typeof navigator !== "object" || navigator === null) return;
    Object.assign(sandbox, this.#mediaKeysApi.globals);
    Object.defineProperty(navigator, "requestMediaKeySystemAccess", {
      configurable: true, enumerable: true, writable: true, value: this.#mediaKeysApi.request,
    });
  }

  /** The document API binds dispatch + the page clock once it exists. */
  readonly bindRuntime = (rt: { emit: (id: NodeId, type: string, event?: Event) => void; clock: MediaClock }): void => {
    this.#emit = rt.emit;
    this.#clock = rt.clock;
  };

  get decoders(): readonly MediaDecoder[] {
    return this.#configuredDecoders ??= defaultMediaDecoders();
  }

  state(id: NodeId): MediaElementState {
    let st = this.#states.get(id);
    if (st === undefined) {
      const tag = this.deps.dom().nodes.get(id)?.tag;
      st = {
        id,
        kind: tag === "video" ? "video" : "audio",
        networkState: NETWORK_EMPTY,
        readyState: HAVE_NOTHING,
        error: null,
        currentSrc: "",
        resource: null,
        mediaSource: null,
        audioResource: null,
        bufferedEnd: 0,
        buffering: true,
        playbackStarted: false,
        generation: 0,
        loading: null,
        paused: true,
        ended: false,
        seeking: false,
        baseTimeSec: 0,
        clockStartMs: null,
        playbackRate: 1,
        defaultPlaybackRate: 1,
        volume: 1,
        muted: this.#attr(id, "muted") !== undefined,
        audioKey: randomUUID(),
        audioRevision: 0,
        audioWindows: new Map(),
        bufferedAudio: new Map(),
        pendingSeek: null,
        pendingPlays: [],
        endTimer: null,
        timeupdateTimer: null,
        trackTimer: null,
        frameCache: new Map(),
        poster: undefined,
        paintFrame: null,
        paintTime: null,
      };
      this.#states.set(id, st);
    }
    return st;
  }

  #emitEvent(st: MediaElementState, type: string): void {
    this.#notifyPlayback();
    if (type === "timeupdate" || type === "seeked" || type === "playing" || type === "ended") {
      this.textTracks.update(st.id, type === "timeupdate" && st.clockStartMs !== null && !st.seeking ? "advance" : "reposition");
      this.#armTrackTimer(st);
    }
    if (this.#captures.has(st) && ["canplay", "loadedmetadata", "playing", "pause", "waiting", "waitingforkey", "seeking", "seeked", "ended", "emptied", "error", "ratechange"].includes(type)) {
      this.#refreshCapture(st);
    }
    if (type === "waiting" && st.mediaSource) runMediaTask(() => this.#emit?.(st.id, type));
    else this.#emit?.(st.id, type);
  }

  /** `video`/`audio` elements in tree order. */
  collect(): NodeId[] {
    const dom = this.deps.dom();
    const indexed = indexedResourceIds(dom, "mediaIds");
    if (indexed) return indexed.slice();
    const out: NodeId[] = [];
    const visit = (id: NodeId): void => {
      const n = dom.nodes.get(id);
      if (n === undefined) return;
      if (n.tag === "video" || n.tag === "audio") out.push(id);
      for (const c of n.children) visit(c);
      if (n.shadow !== undefined) visit(n.shadow);
    };
    visit(dom.root);
    return out;
  }

  *#connectedStates(): IterableIterator<MediaElementState> {
    for (const st of this.#states.values()) {
      if (this.#isConnected(st.id)) yield st;
    }
  }

  #isConnected(id: NodeId): boolean {
    const dom = this.deps.dom();
    let node = dom.nodes.get(id);
    while (node !== undefined && node.parent !== null) node = dom.nodes.get(node.parent);
    return node?.id === dom.root;
  }

  #attr(id: NodeId, name: string): string | undefined {
    return this.deps.dom().nodes.get(id)?.attrs?.get(name);
  }

  #boolAttr(id: NodeId, name: string): boolean {
    return this.#attr(id, name) !== undefined;
  }

  #resolveUrl(raw: string): string | null {
    try {
      return new URL(raw, this.deps.baseUrl()).href;
    } catch {
      return null;
    }
  }

  /** crossorigin → fetch init (HTML §media element crossorigin mapping). */
  #corsInit(id: NodeId): { readonly credentials: "same-origin" | "include" } | undefined {
    const raw = this.#attr(id, "crossorigin");
    if (raw === undefined) return undefined;
    return raw.trim().toLowerCase() === "use-credentials"
      ? { credentials: "include" }
      : { credentials: "same-origin" };
  }

  srcObject(st: MediaElementState): MediaStream | null { return this.#streamInputs.get(st)?.stream ?? null; }

  setSrcObject(st: MediaElementState, value: unknown): void {
    if (value !== null && !isMediaStream(value)) throw new TypeError("Expected a MediaStream or null");
    const old = this.#streamInputs.get(st);
    if ((old?.stream ?? null) === value) return;
    old?.unsubscribe();
    this.#streamInputs.delete(st);
    this.load(st, false);
    if (value !== null) this.#streamInputs.set(st, { stream: value, unsubscribe: observeMediaStream(value, () => this.#refreshStreamInput(st)) });
    void this.ensureLoaded(st);
  }

  #inputTrack(st: MediaElementState, kind: "video" | "audio"): MediaStreamTrack | undefined {
    return this.#streamInputs.get(st)?.stream.getTracks().find((track) => track.kind === kind && track.readyState === "live");
  }

  videoDimensions(st: MediaElementState): { readonly width: number; readonly height: number } | undefined {
    if (st.kind !== "video") return undefined;
    const track = this.#inputTrack(st, "video");
    const settings = track?.getSettings();
    return settings === undefined ? st.resource?.probe.video : { width: settings["width"] ?? 0, height: settings["height"] ?? 0 };
  }

  #sampleStreamVideo(st: MediaElementState): void {
    if (st.kind !== "video" || (st.paused && st.paintFrame !== null)) return;
    const track = this.#inputTrack(st, "video");
    if (track !== undefined && !track.enabled) {
      this.#publishFrame(st, null, null);
      return;
    }
    const captured = track === undefined ? null : captureFeed(track);
    const frame = captured?.kind === "video" ? captured.frame() : null;
    if (frame !== null) {
      this.#publishFrame(st, frame, this.currentTime(st));
    }
    if (this.#captures.has(st)) this.#refreshCapture(st);
  }

  #refreshStreamInput(st: MediaElementState): void {
    const input = this.#streamInputs.get(st);
    if (input === undefined || this.#disposed) return;
    const tracks = input.stream.getTracks().filter((track) => track.readyState === "live" && (track.kind === "audio" || st.kind === "video"));
    if (tracks.length === 0) {
      if (st.readyState !== HAVE_NOTHING && !st.ended) {
        st.baseTimeSec = this.#recordPlayback(st);
        st.clockStartMs = null;
        st.paused = true;
        st.ended = true;
        this.#clearTimers(st);
        this.#emitEvent(st, "timeupdate");
        this.#emitEvent(st, "ended");
        if (this.#streamInputs.get(st) === input) st.readyState = HAVE_NOTHING;
      }
      return;
    }
    st.ended = false;
    if (st.readyState === HAVE_NOTHING) {
      st.readyState = HAVE_METADATA;
      st.networkState = NETWORK_IDLE;
      this.#emitEvent(st, "durationchange");
      this.#emitEvent(st, "loadedmetadata");
      if (this.#streamInputs.get(st) !== input) return;
    }
    this.#sampleStreamVideo(st);
    if (st.readyState < HAVE_ENOUGH_DATA && tracks.some((track) => !track.muted)) {
      st.readyState = HAVE_CURRENT_DATA;
      this.#emitEvent(st, "loadeddata");
      if (this.#streamInputs.get(st) !== input) return;
      st.readyState = HAVE_ENOUGH_DATA;
      this.#emitEvent(st, "canplay");
      this.#emitEvent(st, "canplaythrough");
      if (this.#streamInputs.get(st) !== input) return;
      this.#flushPendingPlays(st);
      if (this.deps.autoplayAllowed !== false && this.#boolAttr(st.id, "autoplay")) void this.play(st);
    }
    if (this.#captures.has(st)) this.#refreshCapture(st);
  }

  captureStream(st: MediaElementState): MediaStream {
    if (this.#hiddenTrack === st.audioKey) this.setHiddenTrack(undefined);
    if (this.#encrypted.has(st) || st.mediaSource?.encrypted === true) throw new DOMException("Encrypted media cannot be captured", "NotSupportedError");
    let capture = this.#captures.get(st);
    if (capture === undefined) {
      capture = new ElementCapture();
      this.#captures.set(st, capture);
    }
    this.#refreshCapture(st);
    return capture.stream();
  }

  #captureAccessible(st: MediaElementState): boolean {
    return !this.#disposed && !this.#encrypted.has(st) && st.mediaSource?.encrypted !== true && st.resource?.originClean !== false && !st.paused &&
      !st.seeking && !st.ended && st.clockStartMs !== null && st.readyState >= HAVE_CURRENT_DATA && st.playbackRate > 0;
  }

  #refreshCapture(st: MediaElementState): void {
    const capture = this.#captures.get(st);
    if (capture === undefined) return;
    if (st.ended || this.#encrypted.has(st) || st.mediaSource?.encrypted === true || st.readyState < HAVE_METADATA) {
      capture.end();
      return;
    }
    const generation = st.generation;
    const accessible = (): boolean => st.generation === generation && this.#captureAccessible(st);
    const video = this.videoDimensions(st);
    const videoTrack = this.#inputTrack(st, "video");
    if (video === undefined) capture.update("video", null, true);
    else capture.update("video", {
      kind: "video",
      identity: videoTrack?.id ?? generation,
      settings: () => ({ ...video, frameRate: st.resource?.probe.video?.frameRate ?? videoTrack?.getSettings()["frameRate"] ?? 25 }),
      frame: () => accessible() && st.paintTime !== null && (videoTrack === undefined || captureFeed(videoTrack) !== null) ? st.paintFrame : null,
    }, !accessible() || st.paintTime === null || (videoTrack !== undefined && captureFeed(videoTrack) === null));
    const audio = (st.audioResource ?? st.resource)?.probe.audio;
    const inputTrack = this.#inputTrack(st, "audio");
    if (audio === undefined && inputTrack === undefined) capture.update("audio", null, true);
    else capture.update("audio", {
      kind: "audio",
      identity: inputTrack?.id ?? generation,
      settings: () => audio === undefined ? inputTrack?.getSettings() ?? {} : { channelCount: audio.channels, sampleRate: audio.sampleRate },
      playback: () => {
        if (!accessible()) return null;
        const feed = inputTrack === undefined ? null : captureFeed(inputTrack);
        return feed?.kind === "audio" ? feed.playback() : this.#playbackTrack(st, 1);
      },
      pcm: async (start) => {
        if (!accessible()) return null;
        const feed = inputTrack === undefined ? null : captureFeed(inputTrack);
        const resource = st.audioResource ?? st.resource;
        const pcm = feed?.kind === "audio" ? await feed.pcm(start) : resource === null ? null : await this.#audioWindows(st, resource, start);
        return accessible() && (inputTrack === undefined || captureFeed(inputTrack) === feed) ? pcm : null;
      },
    }, !accessible() || (inputTrack !== undefined && captureFeed(inputTrack) === null));
  }

  mediaKeys(st: MediaElementState): MediaKeys | null { return this.#keyBindings.get(st)?.keys ?? null; }

  async setMediaKeys(st: MediaElementState, value: unknown): Promise<void> {
    if (value !== null && !(value instanceof MediaKeys)) throw new TypeError("Expected MediaKeys or null");
    if (value !== null && !this.#mediaKeysApi.owns(value)) throw new DOMException("MediaKeys belongs to another document", "InvalidAccessError");
    const previous = this.#keyBindings.get(st);
    if ((previous?.keys ?? null) === value) return Promise.resolve();
    previous?.unsubscribe();
    if (value === null) this.#keyBindings.delete(st);
    else this.#keyBindings.set(st, { keys: value, unsubscribe: observeMediaKeys(value, () => this.#keysChanged(st)) });
    this.#keysChanged(st);
    return Promise.resolve();
  }

  #keyFor(st: MediaElementState, encrypted: EncryptedLoad): Buffer | null {
    const keys = this.mediaKeys(st);
    return keys === null ? null : clearKeyForIds(keys, encrypted.encryption.ids);
  }

  #waitForKey(st: MediaElementState, encrypted: EncryptedLoad): void {
    if (st.paused || encrypted.waiting) return;
    encrypted.waiting = true;
    this.#emitEvent(st, "waitingforkey");
  }

  #keysChanged(st: MediaElementState): void {
    if (st.mediaSource !== null) {
      st.mediaSource.refreshLicenses();
      return;
    }
    const encrypted = this.#encrypted.get(st);
    if (encrypted === undefined || this.#disposed) return;
    const key = this.#keyFor(st, encrypted);
    if (encrypted.activeKey !== null) {
      if (key !== null && key.equals(encrypted.activeKey)) return;
      encrypted.activeKey.fill(0);
      encrypted.activeKey = null;
      st.baseTimeSec = this.#recordPlayback(st);
      st.clockStartMs = null;
      this.#clearTimers(st);
      this.#stopVideoStream(st);
      st.audioRevision += 1;
      this.#clearAudioWindows(st);
      st.frameCache.clear();
      this.#publishFrame(st, null, null);
      st.resource = null;
      st.readyState = HAVE_NOTHING;
      st.networkState = NETWORK_IDLE;
    }
    if (key === null) {
      this.#waitForKey(st, encrypted);
      return;
    }
    const resume = (): void => {
      if (this.#encrypted.get(st) === encrypted && !this.#disposed && st.resource === null) void this.ensureLoaded(st);
    };
    if (st.loading === null) resume();
    else void st.loading.then(resume);
  }

  /**
   * Resource selection (HTML §4.8.12.3): `src` wins; else `<source>` children
   * in tree order filtered by `type` (canPlayType over live decoders) and
   * `media` (media-query match). Returns the resolved URL + candidate node.
   */
  selectSource(st: MediaElementState): { url: string; sourceNode: NodeId | null } | null {
    const src = this.#attr(st.id, "src");
    if (src !== undefined && src.trim() !== "") {
      const url = this.#resolveUrl(src.trim());
      return url === null ? null : { url, sourceNode: null };
    }
    const node = this.deps.dom().nodes.get(st.id);
    if (node === undefined) return null;
    const env = this.deps.mediaEnv ?? DEFAULT_MEDIA_ENVIRONMENT;
    for (const childId of node.children) {
      const child = this.deps.dom().nodes.get(childId);
      if (child === undefined || child.tag !== "source") continue;
      const s = child.attrs?.get("src");
      if (s === undefined || s.trim() === "") continue;
      const type = child.attrs?.get("type");
      if (type !== undefined && type.trim() !== "" && canPlayMime(type.trim(), this.decoders) === "") {
        continue;
      }
      const media = child.attrs?.get("media");
      if (media !== undefined && media.trim() !== "" && !mediaQueryListMatches(media.trim(), env)) {
        continue;
      }
      const url = this.#resolveUrl(s.trim());
      if (url !== null) return { url, sourceNode: childId };
    }
    return null;
  }

  /**
   * The resource-selection + decode step (`load()` and implicit triggers
   * funnel here). Cancellable per generation; events fire through the bound
   * emit channel (no-op on scriptless pages).
   */
  ensureLoaded(st: MediaElementState): Promise<void> {
    if (st.loading !== null) return st.loading;
    if (this.#streamInputs.has(st)) {
      this.#refreshStreamInput(st);
      return Promise.resolve();
    }
    if (st.mediaSource !== null) {
      this.#mediaSourceWaiting(st, st.mediaSource);
      return Promise.resolve();
    }
    let encrypted = this.#encrypted.get(st);
    if (encrypted !== undefined && this.#keyFor(st, encrypted) === null) {
      this.#waitForKey(st, encrypted);
      return Promise.resolve();
    }
    const generation = encrypted === undefined ? ++st.generation : st.generation;
    const alive = (): boolean => !this.#disposed && st.generation === generation;
    const job = (async (): Promise<void> => {
      st.error = null;
      st.ended = false;
      const picked = this.selectSource(st);
      if (picked === null) {
        st.networkState = NETWORK_NO_SOURCE;
        return;
      }
      st.networkState = NETWORK_LOADING;
      st.currentSrc = picked.url;
      if (encrypted === undefined) this.#emitEvent(st, "loadstart");
      if (this.deps.mediaAllowed !== undefined && !this.deps.mediaAllowed(picked.url)) {
        if (alive()) this.#fail(st, MEDIA_ERR_SRC_NOT_SUPPORTED, "blocked by Content Security Policy");
        return;
      }
      const mediaSource = this.#mediaSources.resolve(picked.url);
      if (mediaSource !== undefined) {
        if (mediaSource.attach({
          changed: () => { if (alive()) this.#refreshSource(st, mediaSource); },
          encrypted: (info) => {
            if (!alive() || info.initData === null) return;
            const event = new MediaEncryptedEvent("encrypted", { initDataType: "cenc", initData: info.initData.buffer });
            this.#emit?.(st.id, "encrypted", event);
          },
          keyFor: (ids) => {
            const keys = this.mediaKeys(st);
            return alive() && keys !== null ? clearKeyForIds(keys, ids) : null;
          },
        })) {
          st.mediaSource = mediaSource;
        } else {
          this.#fail(st, MEDIA_ERR_SRC_NOT_SUPPORTED, "media source is already attached");
        }
        return;
      }
      if (this.deps.fetchMedia === undefined) {
        if (alive()) this.#fail(st, MEDIA_ERR_SRC_NOT_SUPPORTED, "no media fetch channel");
        return;
      }
      const cors = this.#corsInit(st.id);
      const init: MediaFetchInit = { destination: st.kind, ...(cors !== undefined ? { cors } : {}) };
      const fetchMedia = (range?: MediaByteRange, acceptFullResponse = false): Promise<MediaFetchResult | null> => alive()
        ? this.deps.fetchMedia!(picked.url, { ...init, ...(range !== undefined ? { range, acceptFullResponse } : {}) }).catch(() => null)
        : Promise.resolve(null);
      const requestRange = this.decoders.some((decoder) => decoder.forRangedSource !== undefined);
      let res = encrypted?.response ?? await fetchMedia(requestRange ? MEDIA_INITIAL_RANGE : undefined, true);
      if (!alive()) return;
      if (res === null || res.bytes.length === 0) {
        this.#fail(st, MEDIA_ERR_NETWORK, "media fetch failed");
        return;
      }
      this.#emitEvent(st, "progress");
      let range = encrypted?.range ?? null;
      let probed: { probe: MediaProbeResult; decoder: MediaDecoder } | null = null;
      if (res.status === 206 && encrypted === undefined) {
        range = RangedMediaSource.open(res, (next) => fetchMedia(next));
        if (range === null) {
          this.#fail(st, MEDIA_ERR_NETWORK, "invalid media range");
          return;
        }
        range.setBackground(this.#background);
        if (range.fullyBuffered) {
          range.close();
          range = null;
        }
      }
      const encryption = encrypted?.encryption ?? await inspectMp4Encryption(res.bytes, range);
      if (!alive()) { range?.close(); return; }
      if (encryption !== null && encrypted === undefined) {
        if (encryption.ids.length > 0) {
          encrypted = { encryption, response: res, range, activeKey: null, waiting: false };
          this.#encrypted.set(st, encrypted);
        }
        if (encryption.initData !== null) {
          const event = res.originClean === false ? new MediaEncryptedEvent("encrypted")
            : new MediaEncryptedEvent("encrypted", { initDataType: "cenc", initData: encryption.initData.buffer });
          this.#emit?.(st.id, "encrypted", event);
        }
        if (!alive()) { range?.close(); return; }
        if (!encryption.supported || (encryption.ids.length > 0 && !this.decoders.some((decoder) => decoder.forClearKey !== undefined))) {
          range?.close();
          this.#encrypted.delete(st);
          this.#fail(st, MEDIA_ERR_SRC_NOT_SUPPORTED, "unsupported media encryption scheme");
          return;
        }
      }
      let decoders = this.decoders;
      let license: Buffer | null = null;
      if (encrypted !== undefined) {
        const key = this.#keyFor(st, encrypted);
        if (key === null) {
          st.networkState = NETWORK_IDLE;
          this.#waitForKey(st, encrypted);
          return;
        }
        license = Buffer.from(key);
        encrypted.activeKey = license;
        encrypted.waiting = false;
        decoders = this.decoders.flatMap((decoder) => decoder.forClearKey?.(license!) ?? []);
      }
      const stillLicensed = (): boolean => encrypted === undefined || encrypted.activeKey === license;
      if (range !== null) {
        for (const d of decoders) {
          const decoder = await d.forRangedSource?.(range, res.bytes).catch(() => null);
          if (!stillLicensed()) return;
          if (!alive()) { range.close(); return; }
          if (decoder == null) continue;
          const probe = await decoder.probe(res.bytes, res.mime).catch(() => null);
          if (!stillLicensed()) return;
          if (!alive()) {
            range.close();
            return;
          }
          if (probe !== null && Number.isFinite(probe.durationSec) && probe.durationSec > 0) {
            probed = { probe, decoder };
            break;
          }
        }
        if (probed === null) {
          if (process.env["SHIA_MEDIA_TRANSPORT"] === "file" && !range.fullyBuffered && rangedDecoderFormat(res.bytes) !== null) {
            range.close();
            this.#fail(st, MEDIA_ERR_NETWORK, "media file could not be prepared");
            return;
          }
          const full = range.fullyBuffered && range.length <= 16 * 1024 * 1024
            ? { ...res, status: 200, bytes: await range.read(0, range.length) }
            : await fetchMedia();
          if (!alive() || !stillLicensed()) { if (encrypted === undefined) range.close(); return; }
          range.close();
          range = null;
          if (full === null || full.bytes.byteLength === 0 || full.status === 206) {
            this.#fail(st, MEDIA_ERR_NETWORK, "media fetch failed");
            return;
          }
          res = full;
          if (encrypted !== undefined) {
            encrypted.range = null;
            encrypted.response = res;
          }
        }
      }
      for (const decoder of probed === null ? decoders : []) {
        const probe = await decoder.probe(res.bytes, res.mime).catch(() => null);
        if (!alive() || !stillLicensed()) return;
        if (probe !== null) {
          probed = { probe, decoder };
          break;
        }
      }
      if (probed === null) {
        this.#fail(st, MEDIA_ERR_DECODE, "no decoder claimed the resource");
        return;
      }
      st.resource = {
        src: picked.url,
        bytes: res.bytes,
        ...(res.mime !== undefined ? { mime: res.mime } : {}),
        probe: probed.probe,
        decoder: probed.decoder,
        ...(range !== null ? { range } : {}),
        ...(res.originClean === undefined ? {} : { originClean: res.originClean }),
      };
      st.readyState = HAVE_METADATA;
      st.networkState = NETWORK_IDLE;
      this.#emitEvent(st, "durationchange");
      this.#emitEvent(st, "loadedmetadata");
      if (range !== null) {
        if (st.pendingSeek !== null) {
          const t = Math.max(0, Math.min(st.pendingSeek, this.duration(st)));
          st.pendingSeek = null;
          this.#applySeek(st, t);
        }
        const autoplay = this.deps.autoplayAllowed !== false && this.#boolAttr(st.id, "autoplay");
        if (autoplay && st.paused) {
          st.paused = false;
          this.#emitEvent(st, "play");
        }
        if (!st.paused || (this.#attr(st.id, "preload") ?? "auto").trim().toLowerCase() !== "metadata") {
          await this.#prepareRangedData(st);
        }
        return;
      }
      if (st.pendingSeek !== null) {
        const t = Math.max(0, Math.min(st.pendingSeek, this.duration(st)));
        st.pendingSeek = null;
        this.#applySeek(st, t);
      }
      if (encrypted !== undefined) {
        await this.materialize(st);
        if (!alive() || !stillLicensed()) return;
        const audio = st.resource?.probe.audio === undefined ? undefined : await this.#audioWindows(st, st.resource, 0);
        if (!alive() || !stillLicensed()) return;
        if ((st.resource?.probe.video !== undefined && st.paintTime === null) || audio === null) {
          st.resource = null;
          this.#fail(st, MEDIA_ERR_DECODE, "encrypted media data could not be decoded");
          return;
        }
      }
      st.readyState = HAVE_CURRENT_DATA;
      this.#emitEvent(st, "loadeddata");
      st.readyState = HAVE_FUTURE_DATA;
      this.#emitEvent(st, "canplay");
      st.readyState = HAVE_ENOUGH_DATA;
      this.#emitEvent(st, "canplaythrough");
      // Poster + first frame materialize lazily for paint.
      await this.materialize(st);
      if (!alive() || !stillLicensed()) return;
      if (!st.paused || (this.deps.autoplayAllowed !== false && this.#boolAttr(st.id, "autoplay"))) void this.play(st);
      this.#flushPendingPlays(st);
    })().finally(() => {
      if (st.generation === generation) st.loading = null;
    });
    st.loading = job;
    return job;
  }

  #refreshSource(st: MediaElementState, source: MediaSourceHandle): void {
    if (source.failure !== undefined) {
      this.pause(st);
      this.#fail(st, source.failure === "network" ? MEDIA_ERR_NETWORK : MEDIA_ERR_DECODE, "media source ended with an error");
      return;
    }
    if (source.waitingForKey) {
      if (st.resource !== null || st.audioResource !== null) {
        st.baseTimeSec = this.#recordPlayback(st);
        st.clockStartMs = null;
        st.readyState = HAVE_NOTHING;
        st.resource = null;
        st.audioResource = null;
        this.#clearTimers(st);
        this.#invalidateMediaSamples(st);
      }
      this.#mediaSourceWaiting(st, source);
      return;
    }
    this.#waitingSourceKeys.delete(st);
    const buffers = source.activeSourceBuffers;
    const video = buffers.find((buffer) => buffer.mime.startsWith("video/"));
    const audio = buffers.find((buffer) => buffer.mime.startsWith("audio/"));
    const previousAudio = st.audioResource;
    st.audioResource = sourceBufferResource(audio);
    const playable = sourceBufferResource(st.kind === "video" ? video ?? audio : audio ?? video);
    if (playable == null) {
      if (st.resource !== null) {
        st.baseTimeSec = this.#recordPlayback(st);
        st.clockStartMs = null;
        st.bufferedEnd = st.baseTimeSec;
        st.readyState = HAVE_NOTHING;
        st.resource = null;
        this.#invalidateMediaSamples(st);
        this.#emitEvent(st, "emptied");
      }
      return;
    }
    const wasReady = st.readyState >= HAVE_METADATA;
    const hadData = st.readyState >= HAVE_CURRENT_DATA;
    const couldPlay = st.readyState >= HAVE_FUTURE_DATA;
    let time = this.currentTime(st);
    const previous = st.resource?.segmentResource;
    st.resource = { src: st.currentSrc, get bytes() { return playable.bytes; }, mime: playable.mime, decoder: playable.decoder,
      probe: playable.probe, segmentResource: playable, originClean: true };
    const ranges = source.bufferedRanges;
    const removal = previous !== undefined && previous.removalRevision !== playable.removalRevision ||
      previousAudio !== null && previousAudio.removalRevision !== st.audioResource?.removalRevision;
    if (removal) {
      const cutoff = Math.min(Math.floor(time), st.paintTime ?? time);
      const retained = (before: SourceResource | null | undefined, after: SourceResource | null) =>
        before === after || !!before && !!after?.trim && after.trim.from.deref() === before && after.trim.through <= cutoff;
      if (!st.seeking && st.pendingSeek === null && ranges.some(([from, to]) => from <= time && time < to) &&
          retained(previous, playable) && retained(previousAudio, st.audioResource)) {
        for (const second of st.audioWindows.keys()) {
          if (second >= cutoff) continue;
          st.audioWindows.delete(second);
          st.bufferedAudio.delete(second);
        }
        for (const ms of st.frameCache.keys()) if (ms < cutoff * 1000) st.frameCache.delete(ms);
      } else this.#invalidateMediaSamples(st);
    } else if (previous !== playable) st.frameCache.clear();
    if (!hadData && !st.seeking && st.pendingSeek === null && time === 0 && (ranges[0]?.[0] ?? 0) > 0) {
      time = ranges[0]![0];
      st.baseTimeSec = this.#recordPlayback(st, time);
    }
    st.bufferedEnd = this.#sourceEndAt(source, time);
    if (video !== undefined && (previous !== playable || previousAudio !== st.audioResource) &&
        process.env["SHIA_RENDER_TRACE"] === "1") {
      console.error("[shia-video-decode]", JSON.stringify({ event: "source", end: playable.probe.durationSec,
        audioEnd: st.audioResource?.probe.durationSec,
        bufferedEnd: st.bufferedEnd, position: time, time: performance.timeOrigin + performance.now() }));
    }
    st.readyState = HAVE_METADATA;
    st.networkState = NETWORK_IDLE;
    if (!wasReady) {
      this.#emitEvent(st, "durationchange");
      this.#emitEvent(st, "loadedmetadata");
      if (st.pendingSeek !== null) {
        time = st.pendingSeek;
        st.pendingSeek = null;
        this.#applySeek(st, time);
      }
    }
    const tail = st.bufferedEnd - time;
    const frameLength = 1 / Math.max(1, playable.probe.video?.frameRate ?? 25);
    const waitingForPair = video !== undefined && audio !== undefined && st.playbackStarted &&
      st.buffering && st.clockStartMs === null && !st.paused && !st.seeking && source.readyState === "open" &&
      tail > 1e-6 && tail + 1e-6 < Math.min(.12, frameLength) && st.bufferedEnd + 1e-6 < this.duration(st);
    const ready = !waitingForPair && tail > 1e-6;
    if (!ready && st.kind === "video" && !st.paused && !st.seeking && st.clockStartMs === null &&
        (st.pendingPlays.length > 0 || st.playbackStarted && st.buffering) && this.#isConnected(st.id) &&
        previous !== playable && playable.videoRanges?.some(([from, to]) => from <= time + 1e-6 && to >= time + frameLength)) {
      this.#advanceVideoStream(st);
    }
    const atBoundary = hadData && !st.seeking && !removal && ranges.some(([from, to]) => from <= time && Math.abs(time - to) <= 1e-6);
    st.readyState = ready ? HAVE_ENOUGH_DATA : atBoundary || waitingForPair ? HAVE_CURRENT_DATA : HAVE_METADATA;
    this.#emitEvent(st, "progress");
    if (ready) {
      if (!this.#loadedSourceData.has(st)) {
        this.#loadedSourceData.add(st);
        this.#emitEvent(st, "loadeddata");
      }
      if (st.seeking) {
        st.seeking = false;
        this.#emitEvent(st, "seeked");
        this.#emitEvent(st, "timeupdate");
      }
      if (!couldPlay) this.#emitEvent(st, "canplay");
      if (st.clockStartMs !== null && this.#clock !== null) {
        st.baseTimeSec = this.#recordPlayback(st, time);
        st.clockStartMs = this.#clock.now();
        this.#armEndTimer(st);
        this.#armTrackTimer(st);
        if (st.kind === "video" && previous !== playable) this.#advanceVideoStream(st);
      }
      if (this.#bufferReady(st)) {
        if (!st.paused || (this.deps.autoplayAllowed !== false && this.#boolAttr(st.id, "autoplay"))) void this.play(st);
        this.#flushPendingPlays(st);
      }
    } else if (st.clockStartMs !== null) {
      st.baseTimeSec = this.#recordPlayback(st, time);
      st.clockStartMs = null;
      st.buffering = true;
      this.#clearTimers(st);
      if (atBoundary && !st.paused && st.kind === "video" && this.#isConnected(st.id)) {
        this.#publishBufferedFrame(st);
        if (previous !== playable && playable.videoRanges?.some(([from, to]) =>
            from <= time + 1e-6 && to >= time + frameLength)) this.#advanceVideoStream(st);
      } else this.#stopVideoStream(st);
      this.#emitEvent(st, "timeupdate");
      this.#emitEvent(st, "waiting");
    }
    if (previousAudio !== st.audioResource || st.audioResource === null && previous !== playable) this.#primeAudio(st);
  }

  #sourceEndAt(source: MediaSourceHandle, time: number): number {
    return source.bufferedRanges.find(([start, end]) => start <= time + 1e-6 && end > time + 1e-6)?.[1] ?? time;
  }

  #mediaSourceWaiting(st: MediaElementState, source: MediaSourceHandle): void {
    if (st.paused || !source.waitingForKey || this.#waitingSourceKeys.has(st)) return;
    this.#waitingSourceKeys.add(st);
    this.#emitEvent(st, "waitingforkey");
  }

  #invalidateMediaSamples(st: MediaElementState): void {
    this.#stopVideoStream(st);
    st.audioRevision += 1;
    this.#clearAudioWindows(st);
    st.frameCache.clear();
    this.#publishFrame(st, null, null);
  }

  #fail(st: MediaElementState, code: number, message: string): void {
    st.error = { code, message };
    st.readyState = HAVE_NOTHING;
    st.networkState = st.currentSrc === "" ? NETWORK_NO_SOURCE : NETWORK_IDLE;
    this.#emitEvent(st, "error");
    const err = new Error(`MediaError: ${message}`);
    (err as { name?: string }).name = "NotSupportedError";
    for (const p of st.pendingPlays.splice(0)) p.reject(err);
  }

  duration(st: MediaElementState): number {
    if (this.#streamInputs.has(st)) return st.readyState >= HAVE_METADATA ? Infinity : NaN;
    if (st.mediaSource !== null) {
      if (!Number.isNaN(st.mediaSource.duration)) return st.mediaSource.duration;
      return st.resource === null ? NaN : Infinity;
    }
    return st.resource === null ? NaN : st.resource.probe.durationSec;
  }

  buffered(st: MediaElementState): ReturnType<typeof timeRanges> {
    if (st.mediaSource !== null) return mediaRanges(st.mediaSource.bufferedRanges);
    const resource = st.resource;
    if (resource === null) return timeRanges([]);
    const duration = resource.probe.durationSec;
    if ((resource.range === undefined || resource.range.fullyBuffered) && Number.isFinite(duration)) {
      return timeRanges(duration > 0 ? [[0, duration]] : []);
    }
    const precise = resource.decoder.bufferedRanges?.();
    if (precise !== undefined) return timeRanges(mergeMediaIntervals(precise, duration));
    const audio = mergeMediaIntervals([...st.bufferedAudio], duration);
    const video = resource.probe.video;
    if (video === undefined) return timeRanges(audio);
    const frameLength = 1 / (video.frameRate ?? 25);
    const available: TimeInterval[] = [...st.frameCache.keys()].map((time) => [time / 1000, time / 1000 + frameLength]);
    const stream = this.#videoStreams.get(st);
    for (const frames of [stream, stream?.next]) {
      const ready = frames === undefined ? null : bufferedVideoFrames(frames.decoder.ring);
      if (ready !== null) available.push(ready);
    }
    if (st.paintTime !== null && st.paintFrame !== null) available.push([st.paintTime, st.paintTime + frameLength]);
    const videoIntervals = mergeMediaIntervals(available, duration);
    if (resource.probe.audio === undefined) return timeRanges(videoIntervals);
    const combined: TimeInterval[] = [];
    for (const [videoStart, videoEnd] of videoIntervals) {
      for (const [audioStart, audioEnd] of audio) {
        const start = Math.max(videoStart, audioStart);
        const end = Math.min(videoEnd, audioEnd);
        if (end > start) combined.push([start, end]);
      }
    }
    return timeRanges(combined);
  }

  #playbackEnd(st: MediaElementState): number {
    const duration = this.duration(st);
    return st.mediaSource === null ? duration : Math.min(st.bufferedEnd, duration);
  }

  #bufferReady(st: MediaElementState): boolean {
    if (st.playbackStarted || !st.buffering || st.mediaSource?.readyState !== "open") return true;
    const duration = this.duration(st);
    if (!Number.isFinite(duration)) return true;
    const position = this.currentTime(st);
    const split = st.mediaSource.activeSourceBuffers.length > 1;
    const fragmented = st.resource?.segmentResource?.videoEnd !== undefined;
    const minimum = split || fragmented ? 1 / Math.max(1, st.resource?.probe.video?.frameRate ?? 25) : 8;
    return st.bufferedEnd - position + 1e-6 >= Math.min(minimum, Math.max(0, duration - position) / 2);
  }

  #recordPlayback(st: MediaElementState, end = this.currentTime(st)): number {
    if (st.clockStartMs !== null && end > st.baseTimeSec) {
      const intervals = this.#played.get(st) ?? [];
      this.#played.set(st, mergeMediaIntervals([...intervals, [st.baseTimeSec, end]], this.duration(st)));
    }
    return end;
  }

  played(st: MediaElementState) {
    const intervals = this.#played.get(st) ?? [];
    if (st.clockStartMs === null) return timeRanges(intervals);
    return timeRanges(mergeMediaIntervals([...intervals, [st.baseTimeSec, this.currentTime(st)]], this.duration(st)));
  }

  currentTime(st: MediaElementState): number {
    if (st.pendingSeek !== null && st.readyState === HAVE_NOTHING) return st.pendingSeek;
    if (st.clockStartMs === null || this.#clock === null) return st.baseTimeSec;
    const elapsed = ((this.#clock.now() - st.clockStartMs) / 1000) * st.playbackRate;
    const d = this.#playbackEnd(st);
    const t = st.baseTimeSec + elapsed;
    return Number.isFinite(d) ? Math.min(t, d) : t;
  }

  seek(st: MediaElementState, toSec: number): void {
    if (this.#streamInputs.has(st)) return;
    const d = this.duration(st);
    const t = Math.max(0, Number.isFinite(d) ? Math.min(toSec, d) : toSec);
    if (st.readyState === HAVE_NOTHING) {
      st.pendingSeek = t;
      return;
    }
    this.#applySeek(st, t);
  }

  #applySeek(st: MediaElementState, t: number): void {
    if (this.currentTime(st) === t && !st.seeking) return;
    this.#recordPlayback(st);
    st.seeking = true;
    st.audioRevision += 1;
    st.paintTime = null;
    this.#emitEvent(st, "seeking");
    st.baseTimeSec = t;
    if (st.mediaSource !== null) {
      st.bufferedEnd = this.#sourceEndAt(st.mediaSource, t);
      if (st.bufferedEnd <= t + 1e-6 && t < this.duration(st) - 1e-6) {
        st.clockStartMs = null;
        st.readyState = HAVE_METADATA;
        st.buffering = true;
        this.#clearTimers(st);
        this.#stopVideoStream(st);
        this.textTracks.update(st.id, "reposition");
        if (!st.paused) this.#emitEvent(st, "waiting");
        return;
      }
      st.readyState = HAVE_ENOUGH_DATA;
    }
    if (st.resource?.range !== undefined) {
      st.clockStartMs = null;
      st.ended = false;
      st.readyState = HAVE_METADATA;
      this.#clearTimers(st);
      this.textTracks.update(st.id, "reposition");
      this.#stopVideoStream(st);
      if (!st.paused) this.#emitEvent(st, "waiting");
      void this.#prepareRangedData(st);
      return;
    }
    if (st.clockStartMs !== null && this.#clock !== null) {
      st.clockStartMs = this.#clock.now();
      this.#armEndTimer(st);
    }
    if (t < this.duration(st)) st.ended = false;
    st.seeking = false;
    this.#emitEvent(st, "seeked");
    this.#emitEvent(st, "timeupdate");
    void this.materialize(st);
    if (st.mediaSource !== null && !st.paused && st.clockStartMs === null) void this.play(st);
  }

  #prepareRangedData(st: MediaElementState): Promise<void> {
    const resource = st.resource;
    if (resource?.range === undefined) return Promise.resolve();
    const generation = st.generation;
    const revision = st.audioRevision;
    const active = this.#rangePreparations.get(st);
    if (active?.generation === generation && active.revision === revision) return active.job;
    const position = Math.max(0, Math.min(this.currentTime(st), resource.probe.durationSec - 1e-5));
    st.networkState = NETWORK_LOADING;
    const job = Promise.all([
      this.materialize(st, true),
      resource.probe.audio === undefined ? null : this.#audioWindows(st, resource, Math.floor(position)),
    ]).then(([, pcm]) => {
      if (this.#disposed || st.generation !== generation || st.audioRevision !== revision) return;
      st.networkState = NETWORK_IDLE;
      if (resource.probe.video !== undefined && st.paintTime === null || resource.probe.audio !== undefined && pcm === null) {
        st.seeking = false;
        this.#fail(st, MEDIA_ERR_DECODE, "media data could not be decoded");
        return;
      }
      const firstData = st.readyState < HAVE_CURRENT_DATA && !st.seeking;
      st.readyState = HAVE_CURRENT_DATA;
      this.#emitEvent(st, "progress");
      if (firstData) this.#emitEvent(st, "loadeddata");
      if (st.seeking) {
        st.seeking = false;
        this.#emitEvent(st, "seeked");
        this.#emitEvent(st, "timeupdate");
      }
      st.readyState = HAVE_FUTURE_DATA;
      this.#emitEvent(st, "canplay");
      if (resource.range?.fullyBuffered === true) {
        st.readyState = HAVE_ENOUGH_DATA;
        this.#emitEvent(st, "canplaythrough");
      }
      if (st.pendingPlays.length !== 0) this.#flushPendingPlays(st);
      else if (!st.paused) void this.play(st);
    }).finally(() => {
      if (this.#rangePreparations.get(st)?.job === job) this.#rangePreparations.delete(st);
    });
    this.#rangePreparations.set(st, { generation, revision, job });
    return job;
  }

  #clearTimers(st: MediaElementState): void {
    const clock = this.#clock;
    if (clock === null) return;
    if (st.endTimer !== null) clock.clearTimeout(st.endTimer);
    if (st.timeupdateTimer !== null) clock.clearTimeout(st.timeupdateTimer);
    if (st.trackTimer !== null) clock.clearTimeout(st.trackTimer);
    st.endTimer = null;
    st.timeupdateTimer = null;
    st.trackTimer = null;
  }

  #armTrackTimer(st: MediaElementState): void {
    const clock = this.#clock;
    if (clock === null) return;
    if (st.trackTimer !== null) clock.clearTimeout(st.trackTimer);
    st.trackTimer = null;
    if (st.paused || st.clockStartMs === null || st.playbackRate <= 0) return;
    const boundary = this.textTracks.nextBoundary(st.id);
    const time = this.currentTime(st);
    if (!Number.isFinite(boundary) || boundary > this.duration(st)) return;
    st.trackTimer = clock.setTimeout(() => {
      st.trackTimer = null;
      this.textTracks.update(st.id, "advance");
      this.#armTrackTimer(st);
    }, Math.max(1, (boundary - time) * 1000 / st.playbackRate));
  }

  #armEndTimer(st: MediaElementState): void {
    const clock = this.#clock;
    if (clock === null || st.clockStartMs === null) return;
    if (st.endTimer !== null) clock.clearTimeout(st.endTimer);
    st.endTimer = null;
    const end = this.#playbackEnd(st);
    if (Number.isFinite(end) && end > 0 && st.playbackRate > 0) {
      const remaining = Math.max(1, (end - this.currentTime(st)) * 1000 / st.playbackRate);
      st.endTimer = clock.setTimeout(() => {
        st.endTimer = null;
        this.#onEnded(st);
      }, remaining);
    }
    this.#armTimeupdate(st);
  }

  #armTimeupdate(st: MediaElementState): void {
    const clock = this.#clock;
    if (clock === null || st.clockStartMs === null || st.timeupdateTimer !== null || st.playbackRate <= 0) return;
    const started = process.env["SHIA_RENDER_TRACE"] === "1" ? performance.now() : undefined;
    st.timeupdateTimer = clock.setTimeout(() => {
      st.timeupdateTimer = null;
      if (st.clockStartMs === null) return;
      if (started !== undefined && st.kind === "video") {
        const now = performance.now();
        console.error("[shia-video-decode]", JSON.stringify({ event: "clock-tick", delayMs: now - started,
          position: this.currentTime(st), bufferedEnd: st.bufferedEnd, generation: st.generation, time: performance.timeOrigin + now }));
      }
      this.#emitEvent(st, "timeupdate");
      this.#armTimeupdate(st);
    }, 250);
  }

  #publishBufferedFrame(st: MediaElementState): void {
    const stream = this.#videoStreams.get(st);
    if (stream !== undefined && stream.revision === st.audioRevision && stream.sourceGeneration === st.generation) {
      const last = stream.next?.decoder.takeThrough(st.baseTimeSec, false) ?? stream.decoder.takeThrough(st.baseTimeSec, false);
      if (last !== undefined && (st.paintTime === null || last.time >= st.paintTime)) this.#publishFrame(st, last.image, last.time);
    }
  }

  #onEnded(st: MediaElementState): void {
    if (st.clockStartMs === null) return;
    if (st.mediaSource !== null && st.bufferedEnd < this.duration(st) - 1e-6) {
      st.baseTimeSec = this.#recordPlayback(st, st.bufferedEnd);
      this.#publishBufferedFrame(st);
      st.clockStartMs = null;
      st.buffering = true;
      st.readyState = HAVE_CURRENT_DATA;
      this.#clearTimers(st);
      if (st.kind === "video" && process.env["SHIA_RENDER_TRACE"] === "1") {
        console.error("[shia-video-decode]", JSON.stringify({ event: "waiting", position: st.baseTimeSec,
          time: performance.timeOrigin + performance.now() }));
      }
      this.#emitEvent(st, "timeupdate");
      this.#emitEvent(st, "waiting");
      return;
    }
    const d = this.duration(st);
    st.baseTimeSec = Number.isFinite(d) ? this.#recordPlayback(st, d) : st.baseTimeSec;
    if (this.#boolAttr(st.id, "loop")) {
      // HTML: loop → seek to earliest possible position and keep playing.
      st.seeking = true;
      this.#emitEvent(st, "seeking");
      st.baseTimeSec = 0;
      st.audioRevision += 1;
      st.paintTime = null;
      if (this.#clock !== null) st.clockStartMs = this.#clock.now();
      st.seeking = false;
      this.#emitEvent(st, "seeked");
      this.#emitEvent(st, "timeupdate");
      this.#armEndTimer(st);
      return;
    }
    this.#publishBufferedFrame(st);
    st.clockStartMs = null;
    this.#clearTimers(st);
    st.paused = true;
    st.ended = true;
    this.#emitEvent(st, "timeupdate");
    this.#emitEvent(st, "ended");
  }

  play(st: MediaElementState): Promise<void> {
    if (this.#disposed) {
      const rejected = Promise.reject<void>(
        Object.assign(new Error("media disposed"), { name: "AbortError" }),
      );
      rejected.catch(() => undefined); // see pendingPlays note below
      return rejected;
    }
    // Spec: play() during/after end → seek to the start first.
    if (st.ended) this.seek(st, 0);
    const announce = st.paused;
    st.paused = false;
    if (announce) this.#emitEvent(st, "play");
    const playReady = st.resource?.range === undefined ? HAVE_ENOUGH_DATA : HAVE_FUTURE_DATA;
    if (st.readyState < playReady || !this.#bufferReady(st)) {
      const promise = new Promise<void>((resolve, reject) => {
        st.pendingPlays.push({ resolve, reject });
      });
      // A guest's bare `v.play()` shares this process: without a handler an
      // engine-side rejection is a HOST unhandled rejection (fatal under
      // node --test). Marking it handled here does NOT stop later guest
      // .then/.catch from observing the same rejection.
      promise.catch(() => undefined);
      if (announce) this.#emitEvent(st, "waiting");
      if (st.loading === null && st.readyState < HAVE_METADATA) void this.ensureLoaded(st);
      else if (st.resource?.range !== undefined) void this.#prepareRangedData(st);
      if (st.kind === "video" && st.mediaSource && !st.seeking && !this.#videoStreams.has(st) && this.#isConnected(st.id)) {
        const time = this.currentTime(st);
        const segment = st.resource?.segmentResource;
        if (segment?.videoRanges?.some(([from, to]) => from <= time + 1e-6 && time < to)) this.#advanceVideoStream(st);
      }
      this.#primeAudio(st);
      return promise;
    }
    if (st.clockStartMs === null) {
      const resumed = st.mediaSource !== null && st.buffering && st.playbackStarted;
      st.playbackStarted = true;
      if (this.#clock === null) {
        // Scriptless/no-clock run: mark playing honestly without a timeline.
        st.paused = false;
        this.#emitEvent(st, "playing");
        return Promise.resolve();
      }
      st.clockStartMs = this.#clock.now();
      st.buffering = false;
      st.ended = false;
      if (resumed && process.env["SHIA_RENDER_TRACE"] === "1") {
        console.error("[shia-video-decode]", JSON.stringify({ event: "resume", position: st.baseTimeSec,
          bufferedEnd: st.bufferedEnd, generation: st.generation, time: performance.timeOrigin + performance.now() }));
      }
      if (st.kind === "video") this.#advanceVideoStream(st);
      this.#emitEvent(st, "playing");
      if (this.#streamInputs.has(st)) this.#armTimeupdate(st);
      else this.#armEndTimer(st);
    }
    this.#primeAudio(st);
    return Promise.resolve();
  }

  #flushPendingPlays(st: MediaElementState): void {
    if (st.pendingPlays.length === 0) return;
    if (st.paused) {
      for (const p of st.pendingPlays.splice(0)) p.resolve();
      return;
    }
    const pending = st.pendingPlays.splice(0);
    void this.play(st).then(() => {
      for (const p of pending) p.resolve();
    }, error => {
      for (const p of pending) p.reject(error);
    });
  }

  pause(st: MediaElementState): void {
    this.#stopVideoStream(st);
    if (!st.paused || st.clockStartMs !== null) {
      st.baseTimeSec = this.#recordPlayback(st);
      st.clockStartMs = null;
      this.#clearTimers(st);
      for (const p of st.pendingPlays.splice(0)) {
        p.reject(Object.assign(new Error("play() interrupted by pause()"), { name: "AbortError" }));
      }
      this.#emitEvent(st, "timeupdate");
      this.#emitEvent(st, "pause");
    }
    st.paused = true;
    if (this.#background) this.#trimInactive(st);
  }

  /** `load()` — re-run resource selection (also invoked implicitly). */
  load(st: MediaElementState, selectSource = true): void {
    if (this.#hiddenTrack === st.audioKey) this.setHiddenTrack(undefined);
    const had = st.resource !== null || st.networkState !== NETWORK_EMPTY;
    this.pause(st);
    st.baseTimeSec = 0;
    st.pendingSeek = null;
    st.seeking = false;
    st.buffering = true;
    st.playbackStarted = false;
    this.#loadedSourceData.delete(st);
    this.#played.delete(st);
    this.#videoFrameActivity.delete(st);
    for (const entry of this.#videoFrameCallbacks.get(st)?.values() ?? []) entry.after = 0;
    st.generation += 1;
    st.audioKey = randomUUID();
    st.audioRevision = 0;
    this.#clearAudioWindows(st);
    st.loading = null;
    st.mediaSource?.detach();
    st.mediaSource = null;
    this.#waitingSourceKeys.delete(st);
    if (st.resource?.decoder.release !== undefined) st.resource.decoder.release(st.resource.bytes);
    st.audioResource = null;
    st.bufferedEnd = 0;
    this.#captures.get(st)?.end();
    const encrypted = this.#encrypted.get(st);
    encrypted?.activeKey?.fill(0);
    encrypted?.range?.close();
    this.#encrypted.delete(st);
    st.resource?.range?.close();
    st.resource = null;
    st.readyState = HAVE_NOTHING;
    st.networkState = NETWORK_EMPTY;
    st.error = null;
    st.currentSrc = "";
    st.ended = false;
    st.frameCache.clear();
    this.#publishFrame(st, null, null);
    st.poster = undefined;
    if (had) this.#emitEvent(st, "emptied");
    if (selectSource) void this.ensureLoaded(st);
  }

  /** A `src` attribute write re-triggers selection (spec: src setter → load). */
  srcChanged(id: NodeId): void {
    const st = this.state(id);
    if (!this.#streamInputs.has(st)) this.load(st);
  }

  /**
   * Decode a video frame at the element's current time and the poster —
   * whichever should paint. Sync callers read {@link frames}.
   */
  async materialize(st: MediaElementState, decodeRangedFrame = false): Promise<void> {
    if (this.#streamInputs.has(st)) {
      this.#sampleStreamVideo(st);
      return;
    }
    if (st.kind === "video") {
      if (this.#hiddenTrack === st.audioKey && !st.seeking && !st.paused) return;
      if (st.ended && st.paintFrame !== null) return;
      const poster = this.#attr(st.id, "poster");
      if (poster !== undefined && st.poster === undefined && this.deps.fetchPoster !== undefined) {
        const url = this.#resolveUrl(poster.trim());
        st.poster = url === null ? null : await this.deps.fetchPoster(url).catch(() => null);
      }
      if (st.resource === null || (st.resource.range !== undefined && st.readyState === HAVE_METADATA && !decodeRangedFrame)) {
        if (st.poster !== null && st.poster !== undefined) this.#publishFrame(st, st.poster, null);
        return;
      }
      if (st.mediaSource !== null && (st.readyState < HAVE_CURRENT_DATA ||
          st.readyState === HAVE_CURRENT_DATA && st.buffering && st.paintTime !== null && !st.seeking)) return;
      if (st.resource !== null && st.resource.probe.video !== undefined && st.resource.decoder.frameAt !== undefined) {
        const generation = st.generation;
        const revision = st.audioRevision;
        const qt = Math.round(this.currentTime(st) * 1000);
        let frame = st.frameCache.get(qt);
        if (frame === undefined) {
          frame = await st.resource.decoder
            .frameAt(st.resource.bytes, qt / 1000, st.resource.probe)
            .catch(() => null);
          if (generation !== st.generation || revision !== st.audioRevision) return;
          if (frame !== null) {
            const capacity = this.#background ? 1 : Math.max(1, Math.min(6, Math.floor((16 << 20) / (frame.width * frame.height * 4))));
            if (st.frameCache.size >= capacity) {
              const oldest = st.frameCache.keys().next().value;
              if (oldest !== undefined) st.frameCache.delete(oldest);
            }
            st.frameCache.set(qt, frame);
          }
        }
        if (frame !== null && (st.paintTime === null || qt / 1000 >= st.paintTime)) {
          this.#publishFrame(st, frame, qt / 1000);
          if (this.#captures.has(st)) this.#refreshCapture(st);
        }
      }
    }
  }

  /** PCM for a loaded audio resource (WebAudio-precursor surface + tests). */
  async decodeAudio(id: NodeId): Promise<DecodedAudio | null> {
    const st = this.#states.get(id);
    const resource = st?.audioResource ?? st?.resource;
    if (resource == null || resource.decoder.decodeAudio === undefined) return null;
    return resource.decoder.decodeAudio(resource.bytes).catch(() => null);
  }

  #playbackTrack(st: MediaElementState, volume: number, silentVideo = false): AudioPlayback | null {
    const resource = st.audioResource ?? st.resource;
    if (!resource || (resource.probe.audio === undefined) !== silentVideo) return null;
    const video = st.kind === "video" && st.resource?.probe.video !== undefined;
    const available = this.#playbackEnd(st);
    const duration = resource.probe.durationSec;
    const bufferedEnd = Number.isNaN(available) ? duration : Number.isNaN(duration) ? available : Math.min(available, duration);
    if (!Number.isFinite(bufferedEnd) || bufferedEnd <= 0) return null;
    return {
      key: st.audioKey, revision: st.audioRevision,
      time: video ? st.paintTime ?? this.currentTime(st) : this.currentTime(st), bufferedEnd,
      rate: st.playbackRate, volume,
      playing: !st.paused && st.clockStartMs !== null && st.playbackRate > 0 && (!video || st.paintTime !== null),
      video,
      streamEnd: st.ended ? "reached" : st.mediaSource === null ||
        (st.mediaSource.readyState === "ended" && bufferedEnd >= duration) ? "known" : "unconfirmed",
    };
  }

  audioPlayback(): AudioPlayback[] {
    const out: AudioPlayback[] = [];
    for (const st of this.#connectedStates()) {
      const volume = st.muted ? 0 : st.volume;
      const input = this.#streamInputs.get(st);
      if (input === undefined) {
        const audio = this.#playbackTrack(st, volume);
        if (audio !== null) out.push(audio);
        continue;
      }
      for (const track of input.stream.getAudioTracks()) {
        const feed = captureFeed(track);
        const audio = feed?.kind === "audio" ? feed.playback() : null;
        if (audio === null) continue;
        out.push({ ...audio, key: `${st.audioKey}:${track.id}`, revision: st.audioRevision + audio.revision,
          volume, playing: audio.playing && !st.paused && st.clockStartMs !== null, video: audio.video && st.kind === "video" });
      }
    }
    return out;
  }

  videoPresentation(audio = this.audioPlayback()): { readonly node: NodeId; readonly image: DecodedImage; readonly playback: VideoPresentation } | undefined {
    for (const st of this.#connectedStates()) {
      if (st.paused || st.paintFrame === null || st.resource?.probe.video?.opaque !== true) continue;
      const stream = this.#videoStreams.get(st);
      if (stream === undefined || stream.revision !== st.audioRevision || stream.sourceGeneration !== st.generation) continue;
      const track = audio.find(candidate => candidate.key === st.audioKey && candidate.revision === st.audioRevision)
        ?? this.#playbackTrack(st, 0, true);
      if (!track || !track.playing && !st.buffering) continue;
      return {
        node: st.id, image: st.paintFrame,
        playback: {
          ring: stream.decoder.ring, track, clockAt: performance.timeOrigin + performance.now(), mediaTime: this.currentTime(st),
          ...(stream.next === undefined ? {} : { nextRing: stream.next.decoder.ring }),
        },
      };
    }
    return undefined;
  }

  canReuseVideoScene(key: string, previous?: ReadonlyMap<NodeId, DecodedImage>): boolean {
    for (const state of this.#connectedStates()) {
      if (state.kind !== "video" || state.audioKey === key) continue;
      if (!previous || !state.paused || previous.get(state.id) !== (state.paintFrame ?? undefined)) return false;
    }
    return true;
  }

  async audioWindow(key: string, start: number): Promise<DecodedAudio | null> {
    if (!Number.isSafeInteger(start) || start < 0 || this.#disposed) return null;
    const [elementKey, trackKey] = key.split(":", 2);
    const st = [...this.#connectedStates()].find((state) => state.audioKey === elementKey);
    if (st !== undefined && trackKey !== undefined) {
      const input = this.#streamInputs.get(st);
      const track = input?.stream.getTrackById(trackKey);
      const feed = track == null ? null : captureFeed(track);
      if (feed?.kind !== "audio" || track == null) return null;
      const pcm = await feed.pcm(start);
      return !this.#disposed && st.audioKey === elementKey && this.#streamInputs.get(st) === input && captureFeed(track) === feed ? pcm : null;
    }
    if (st?.mediaSource != null && !st.mediaSource.bufferedRanges.some(([first, last]) => first < start + 1 && last > start)) return null;
    const resource = st?.audioResource ?? st?.resource;
    if (st === undefined || resource == null || resource.probe.audio === undefined) return null;
    const revision = st.audioRevision;
    const window = this.#audioWindows(st, resource, start);
    const pcm = await window;
    if (st.audioKey !== key || st.audioRevision !== revision || this.#disposed || !this.#isConnected(st.id)) return null;
    if (pcm === null || pcm.samples.length === 0) {
      if (st.audioWindows.get(start) === window) {
        st.audioWindows.delete(start);
        st.bufferedAudio.delete(start);
      }
      return null;
    }
    return pcm;
  }

  *audioBatches(): IterableIterator<AudioBatchOffer> {
    for (const st of this.#connectedStates()) {
      if (st.paused || st.volume === 0 || st.muted || this.#encrypted.has(st) || st.mediaSource?.encrypted === true) continue;
      for (const batch of this.#audioBatches.get(st) ?? []) {
        yield { key: st.audioKey, revision: st.audioRevision, batch };
      }
    }
  }

  #primeAudio(st: MediaElementState): void {
    const audio = st.audioResource ?? st.resource;
    if (st.paused || st.muted || st.volume === 0 || audio?.probe.audio === undefined ||
        (audio.decoder.decodeAudioWindow === undefined && audio.decoder.streamAudioWindows === undefined)) return;
    const start = Math.max(0, Math.floor(this.currentTime(st)));
    const limit = Math.min(start + PCM_PREFETCH_SECONDS, Math.floor(audio.probe.durationSec));
    for (let second = start; second < limit; second += 1) {
      if (!st.audioWindows.has(second)) {
        void this.#audioWindows(st, audio, second);
        return;
      }
    }
  }

  #clearAudioWindows(st: MediaElementState): void {
    for (const job of this.#audioJobs.get(st) ?? []) job.abort();
    this.#audioJobs.delete(st);
    this.#audioBatches.delete(st);
    st.audioWindows.clear();
    st.bufferedAudio.clear();
  }

  #streamAudioWindows(
    st: MediaElementState, count: number, stream: (signal: AbortSignal) => PcmStream,
  ): readonly Promise<DecodedAudio | null>[] {
    const controller = new AbortController();
    let jobs = this.#audioJobs.get(st);
    if (jobs === undefined) {
      jobs = new Set();
      this.#audioJobs.set(st, jobs);
    }
    jobs.add(controller);
    const resolvers: ((pcm: DecodedAudio | null) => void)[] = [];
    const windows = Array.from({ length: count }, () => new Promise<DecodedAudio | null>((resolve) => { resolvers.push(resolve); }));
    const deliver = async (): Promise<void> => {
      let next = 0;
      try {
        const source = stream(controller.signal);
        if (source.batch !== undefined) {
          const recent = this.#audioBatches.get(st) ?? [];
          this.#audioBatches.set(st, [...recent.slice(-2), source.batch]);
          this.#notifyPlayback();
        }
        for await (const pcm of source) {
          if (controller.signal.aborted || next === count) break;
          resolvers[next++]!(pcm);
        }
      } finally {
        for (; next < count; next++) resolvers[next]!(null);
        jobs.delete(controller);
      }
    };
    void deliver().catch(() => undefined);
    return windows;
  }

  #audioWindows(st: MediaElementState, resource: Pick<SourceResource, "bytes" | "decoder" | "probe">, start: number): Promise<DecodedAudio | null> {
    const cached = st.audioWindows.get(start);
    if (cached !== undefined) return cached;
    const { decoder, probe: { audio, durationSec } } = resource;
    if (audio === undefined || !(durationSec > start)) return Promise.resolve(null);
    const bytes = resource.bytes;
    const seeked = decoder.decodeAudioWindow !== undefined || decoder.streamAudioWindows !== undefined;
    let count = 1;
    if (seeked) {
      const maximum = Math.max(1, Math.min(PCM_PREFETCH_SECONDS, Math.floor((8 << 20) / (audio.channels * audio.sampleRate * 4))));
      while (count < maximum && start + count < durationSec && !st.audioWindows.has(start + count)) count += 1;
    }
    const length = Math.min(count, durationSec - start);
    const decoded = decoder.streamAudioWindows === undefined
      ? (decoder.decodeAudioWindow?.(bytes, start, length, audio) ??
        decoder.decodeAudio?.(bytes) ?? Promise.resolve(null)).catch(() => null) : null;
    const progressive = decoded === null
      ? this.#streamAudioWindows(st, count, (signal) => decoder.streamAudioWindows!(bytes, start, length, audio, signal))
      : undefined;
    let first: Promise<DecodedAudio | null> | undefined;
    for (let part = 0; part < count; part += 1) {
      const second = start + part;
      const result = progressive?.[part] ?? decoded!.then((pcm) => {
        if (pcm === null) return null;
        const stride = pcm.sampleRate * pcm.channels;
        const offset = (seeked ? part : second) * stride;
        return { ...pcm, samples: pcm.samples.subarray(offset, offset + stride) };
      });
      const window = result.then((pcm) => {
        const decodedWindow = pcm !== null && pcm.samples.length > 0 ? pcm : null;
        if (st.audioWindows.get(second) !== window) return decodedWindow;
        const stride = decodedWindow === null ? 0 : decodedWindow.sampleRate * decodedWindow.channels;
        const current = st.audioResource ?? st.resource;
        const grew = st.mediaSource !== null && current !== null && current.probe.durationSec > durationSec;
        if (decodedWindow !== null) {
          st.bufferedAudio.set(second, second + decodedWindow.samples.length / stride);
        }
        if (decodedWindow === null || (decodedWindow.samples.length < stride && (st.mediaSource?.readyState === "open" || grew))) {
          st.audioWindows.delete(second);
          if (grew) this.#primeAudio(st);
        }
        return decodedWindow;
      });
      first ??= window;
      if (second + 1 > durationSec && st.mediaSource?.readyState === "open") continue;
      if (st.audioWindows.size >= 3 * PCM_PREFETCH_SECONDS) {
        const oldest = st.audioWindows.keys().next().value;
        if (oldest !== undefined) {
          st.audioWindows.delete(oldest);
          st.bufferedAudio.delete(oldest);
        }
      }
      st.audioWindows.set(second, window);
    }
    return first!;
  }

  #backgroundPrime: Promise<void> | undefined;

  primeInBackground(): void {
    this.#backgroundPrime ??= this.prime(true).catch(() => undefined).finally(() => { this.#backgroundPrime = undefined; });
  }

  async prime(background = false): Promise<void> {
    const jobs: Promise<void>[] = [];
    const elements = this.collect();
    if (!elements.length) return;
    jobs.push(this.textTracks.prime(elements));
    for (const id of elements) {
      const st = this.state(id);
      if (background && (!st.paused || st.loading || st.readyState !== HAVE_NOTHING || st.mediaSource)) continue;
      const preload = (this.#attr(id, "preload") ?? "auto").trim().toLowerCase();
      const want = preload !== "none" || (this.deps.autoplayAllowed !== false && this.#boolAttr(id, "autoplay")) || !st.paused;
      if (st.loading !== null) {
        // A load is already in flight (script-initiated play()/load()) — the
        // paint pass materializes once it lands instead of racing a second load.
        jobs.push(st.loading.then(() => this.materialize(st)));
      } else if (want && st.readyState === HAVE_NOTHING && st.error === null) {
        jobs.push(this.ensureLoaded(st));
      } else {
        jobs.push(this.materialize(st));
      }
    }
    await Promise.all(jobs);
  }

  /** Paint's view: element → current frame (poster or decoded video frame). */
  frames(): ReadonlyMap<NodeId, DecodedImage> {
    const out = new Map<NodeId, DecodedImage>();
    this.applyFrames(out);
    return out;
  }

  frameOriginClean(id: NodeId): boolean {
    const state = this.#states.get(id);
    return state === undefined || state.resource?.originClean !== false && !this.#encrypted.has(state) && state.mediaSource?.encrypted !== true;
  }

  applyFrames(images: Map<NodeId, DecodedImage>): void {
    for (const st of this.#states.values()) {
      if (st.kind !== "video") continue;
      if (st.paintFrame === null) images.delete(st.id);
      else images.set(st.id, st.paintFrame);
    }
  }

  hasUnpresentedVideo(): boolean {
    for (const [st] of this.#videoStreams) {
      if (st.paused || st.seeking || !st.paintFrame || st.paintTime === null) continue;
      if (!this.#videoFrameActivity.get(st)?.latest && this.#isConnected(st.id)) return true;
    }
    return false;
  }

  async primeVideoFrame(): Promise<boolean> {
    const revision = this.#frameRevision;
    const waiting: Promise<boolean>[] = [];
    for (const [st, current] of this.#videoStreams) {
      if (this.#disposed || st.paused || st.seeking || st.audioKey === this.#hiddenTrack || !this.#isConnected(st.id)) continue;
      const target = this.currentTime(st) + 0.005;
      const stream = current.next && current.next.decoder.ring.start <= target ? current.next : current;
      if (stream.revision !== st.audioRevision || stream.sourceGeneration !== st.generation ||
          stream === current && st.paintTime !== null && st.paintTime >= stream.decoder.ring.start) continue;
      const { decoder } = stream;
      if (decoder.ring.start > target) continue;
      if (decoder.nextTime > decoder.ring.start) {
        this.#advanceVideoStream(st);
      } else if (!stream.waited && decoder.firstFrame && !decoder.finished) {
        stream.waited = true;
        waiting.push(decoder.firstFrame);
      }
    }
    if (waiting.length && this.#frameRevision === revision) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([...waiting, new Promise<void>(resolve => { timer = setTimeout(resolve, 48); })]);
      } finally {
        clearTimeout(timer);
      }
      if (!this.#disposed) {
        for (const [st, current] of this.#videoStreams) {
          if (st.paused || st.seeking || current.revision !== st.audioRevision || current.sourceGeneration !== st.generation ||
              !this.#isConnected(st.id)) continue;
          if (current.waited || current.next?.waited) this.#advanceVideoStream(st);
        }
      }
    }
    return this.#frameRevision !== revision;
  }

  async materializePlaying(): Promise<void> {
    for (const st of this.#videoStreams.keys()) {
      if (st.paused || !this.#isConnected(st.id) && !this.#videoFrameCallbacks.has(st)) this.#stopVideoStream(st);
    }
    const jobs: Promise<void>[] = [];
    const streams: MediaElementState[] = [];
    for (const st of this.#states.values()) {
      if (!this.#isConnected(st.id) && !this.#videoFrameCallbacks.has(st)) continue;
      this.textTracks.update(st.id, st.clockStartMs !== null && !st.seeking ? "advance" : "reposition");
      if (this.#streamInputs.has(st)) { streams.push(st); continue; }
      this.#primeAudio(st);
      if (st.paused) continue;
      const streaming = st.kind === "video" && this.#advanceVideoStream(st);
      if (this.#captures.has(st)) this.#refreshCapture(st);
      this.#superviseRangedPlayback(st);
      if (st.kind !== "video" || streaming || this.#rangePreparations.has(st)) continue;
      let job = this.#playingDecodes.get(st);
      if (job === undefined) {
        job = this.materialize(st).finally(() => this.#playingDecodes.delete(st));
        this.#playingDecodes.set(st, job);
      }
      jobs.push(job);
    }
    for (const st of streams) this.#sampleStreamVideo(st);
    await Promise.all(jobs);
  }

  #superviseRangedPlayback(st: MediaElementState): void {
    const range = st.resource?.range;
    if (range === undefined || st.clockStartMs === null || st.seeking) return;
    if (range.fullyBuffered) {
      if (st.readyState === HAVE_FUTURE_DATA) {
        st.readyState = HAVE_ENOUGH_DATA;
        this.#emitEvent(st, "canplaythrough");
      }
      return;
    }
    if (!range.fetching) return;
    const position = this.currentTime(st);
    const buffered = this.buffered(st);
    for (let i = 0; i < buffered.length; i += 1) {
      if (position >= buffered.start(i) - 0.05 && position < buffered.end(i) + 0.075) return;
    }
    st.baseTimeSec = this.#recordPlayback(st, position);
    st.clockStartMs = null;
    st.readyState = HAVE_CURRENT_DATA;
    st.buffering = true;
    this.#clearTimers(st);
    this.#emitEvent(st, "waiting");
    void this.#prepareRangedData(st);
  }

  #stopVideoStream(st: MediaElementState): void {
    const stream = this.#videoStreams.get(st);
    if (stream === undefined) return;
    this.#observeVideoPresentation(st);
    this.#videoStreams.delete(st);
    stream.decoder.close();
    stream.next?.decoder.close();
  }

  #advanceVideoStream(st: MediaElementState): boolean {
    if (this.#hiddenTrack === st.audioKey) return true;
    const resource = st.resource;
    const video = resource?.probe.video;
    if (resource === null || video === undefined || resource.decoder.streamVideo === undefined) return false;
    const frameRate = Math.min(30, Math.max(1, video.frameRate ?? 25));
    const time = this.currentTime(st);
    let stream = this.#videoStreams.get(st);
    if (stream !== undefined && (stream.revision !== st.audioRevision || stream.sourceGeneration !== st.generation)) {
      this.#stopVideoStream(st);
      stream = undefined;
    }
    const target = time + 0.005;
    const queued = stream?.next;
    const ahead = queued && target >= queued.decoder.ring.start ? queued.decoder.takeThrough(target) : undefined;
    if (stream && queued && (ahead || stream.decoder.drained)) {
      this.#observeVideoPresentation(st);
      stream.decoder.close();
      stream = queued;
      this.#videoStreams.set(st, stream);
      this.#notifyPlayback();
    }
    const newest = ahead ?? stream?.decoder.takeThrough(target);
    if (newest !== undefined && (st.paintTime === null || newest.time >= st.paintTime)) {
      this.#publishFrame(st, newest.image, newest.time);
    }
    const playing = stream !== undefined && !stream.decoder.drained;
    const identity = resource.segmentResource ?? resource.bytes;
    if (stream?.resource.deref() === identity || stream?.next !== undefined) return playing;
    if (stream === undefined && this.#videoStreams.size >= 2) return false;
    const end = resource.segmentResource?.videoEnd ?? resource.probe.durationSec;
    const videoTail = resource.segmentResource?.videoRanges?.find(([from, to]) => from <= time + 1e-6 && to > time)?.[1];
    const seam = resource.segmentResource !== undefined && stream !== undefined && stream.end > stream.decoder.ring.start
      && stream.end + 1 / frameRate <= Math.min(end, videoTail ?? st.bufferedEnd) ? stream.end : undefined;
    if (playing && seam === undefined && !stream!.decoder.finished) return true;
    const start = seam ?? Math.max(stream?.decoder.nextTime ?? 0, Math.floor(time * frameRate) / frameRate);
    if (Number.isFinite(end) && start + 1 / frameRate > end) return true;
    const parts = resource.segmentResource?.videoPartsFrom?.(start) ?? resource.segmentResource?.videoParts;
    const decoder = parts && resource.decoder.streamVideoParts
      ? resource.decoder.streamVideoParts(parts, start, video, frameRate)
      : resource.decoder.streamVideo(resource.bytes, start, video, frameRate);
    if (decoder === undefined) return false;
    if (process.env["SHIA_RENDER_TRACE"] === "1") {
      console.error("[shia-video-decode]", JSON.stringify({ event: "scheduled", start, end,
        time: performance.timeOrigin + performance.now(), next: playing, prefetch: playing && seam !== undefined,
        mediaSource: st.mediaSource !== null }));
    }
    const next: VideoStream = {
      resource: new WeakRef(identity), end, revision: st.audioRevision, sourceGeneration: st.generation,
      decoder,
    };
    if (playing) stream!.next = next;
    else this.#videoStreams.set(st, next);
    void decoder.firstFrame?.then(ready => {
      if (!ready || this.#disposed || st.paused || st.seeking || st.audioRevision !== next.revision ||
          st.generation !== next.sourceGeneration || !this.#isConnected(st.id)) return;
      const current = this.#videoStreams.get(st);
      if (current === next || current?.next === next) this.#notifyPlayback();
    });
    this.#notifyPlayback();
    return true;
  }

  hasDueVideoFrame(): boolean {
    for (const [st, stream] of this.#videoStreams) {
      if (st.paused || st.seeking || st.clockStartMs === null || this.#hiddenTrack === st.audioKey ||
          stream.revision !== st.audioRevision || stream.sourceGeneration !== st.generation || !this.#isConnected(st.id)) continue;
      const time = this.currentTime(st) + .005;
      for (const current of [stream.next, stream]) {
        if (!current || current.decoder.drained) continue;
        const { ring, nextTime } = current.decoder;
        const due = Math.max(ring.start, (st.paintTime ?? -Infinity) + 1 / ring.frameRate);
        if (time >= due && nextTime > due + 1e-6) return true;
      }
    }
    return false;
  }

  hasOpenVideoSource(): boolean {
    for (const st of this.#connectedStates()) {
      if (st.kind === "video" && st.mediaSource?.readyState === "open") return true;
    }
    return false;
  }

  waitingForSegment(): boolean {
    for (const st of this.#connectedStates()) {
      if (st.kind === "video" && st.mediaSource?.readyState === "open" && !st.paused && !st.seeking &&
          st.playbackStarted && st.buffering && st.clockStartMs === null) return true;
    }
    return false;
  }

  needsVideoData(leadMs: number): boolean {
    for (const st of this.#connectedStates()) {
      if (st.kind !== "video" || st.mediaSource?.readyState !== "open" || st.paused || st.seeking ||
          st.playbackRate <= 0 || !st.playbackStarted && !st.pendingPlays.length) continue;
      if (st.pendingPlays.length && st.readyState < HAVE_FUTURE_DATA) return true;
      const duration = this.duration(st);
      if (Number.isFinite(duration) && st.bufferedEnd >= duration - 1e-6) continue;
      if (st.bufferedEnd - this.currentTime(st) <= leadMs * st.playbackRate / 1000) return true;
    }
    return false;
  }

  isPlaying(): boolean {
    for (const st of this.#states.values()) {
      if (!st.paused && (this.#isConnected(st.id) || this.#videoFrameCallbacks.has(st))) return true;
    }
    return false;
  }

  /** Public event channel — the IDL setters fire through it (volumechange/ratechange). */
  emit(id: NodeId, type: string): void {
    this.#notifyPlayback();
    this.#emit?.(id, type);
  }

  /**
   * `playbackRate` write: re-anchor the clock base at the new rate and
   * re-arm the end timer (HTML §4.8.12.5 effective playback rate change).
   */
  setPlaybackRate(st: MediaElementState, rate: number): void {
    st.baseTimeSec = this.#recordPlayback(st);
    st.playbackRate = rate;
    st.audioRevision += 1;
    if (st.clockStartMs !== null && this.#clock !== null) {
      st.clockStartMs = this.#clock.now();
      this.#clearTimers(st);
      this.#armEndTimer(st);
      this.#armTrackTimer(st);
    }
    this.#emitEvent(st, "ratechange");
  }

  /** Page teardown — every pending timer and in-flight selection dies here. */
  dispose(): void {
    this.#disposed = true;
    this.#playbackListener = undefined;
    this.#videoFrameCallbacks.clear();
    this.#mediaSources.dispose();
    this.#mediaKeysApi.dispose();
    this.textTracks.dispose();
    for (const st of this.#states.values()) {
      this.#streamInputs.get(st)?.unsubscribe();
      this.#streamInputs.delete(st);
      this.#captures.get(st)?.end();
      this.#captures.delete(st);
      this.#keyBindings.get(st)?.unsubscribe();
      this.#keyBindings.delete(st);
      const encrypted = this.#encrypted.get(st);
      encrypted?.activeKey?.fill(0);
      encrypted?.range?.close();
      this.#encrypted.delete(st);
      this.#stopVideoStream(st);
      this.#clearAudioWindows(st);
      st.resource?.range?.close();
      if (st.resource?.decoder.release !== undefined) st.resource.decoder.release(st.resource.bytes);
      st.mediaSource?.detach();
      this.#clearTimers(st);
      for (const p of st.pendingPlays.splice(0)) {
        p.reject(Object.assign(new Error("media disposed"), { name: "AbortError" }));
      }
    }
    this.#states.clear();
  }
}

// ---------------------------------------------------------------------------
// IDL surface — PropertyDescriptorMap installed on video/audio wrappers
// ---------------------------------------------------------------------------

const coerceStr = coerceGuestString;

/**
 * The HTMLMediaElement/HTMLVideoElement/HTMLAudioElement IDL surface.
 * Returns descriptors so `Object.defineProperties` installs them as OWN
 * properties on the wrapper (they must shadow the generic wrapper's
 * same-named members — e.g. `width` on every element).
 */
export function mediaDescriptors(engine: MediaEngine, nodeId: NodeId): PropertyDescriptorMap {
  const st = (): MediaElementState => engine.state(nodeId);
  const node = (): DomNode | undefined => engine.deps.dom().nodes.get(nodeId);
  const attr = (name: string): string | undefined => node()?.attrs?.get(name);
  const hasAttr = (name: string): boolean => attr(name) !== undefined;
  const setBool = (name: string, v: unknown): void => {
    if (v) {
      if (!hasAttr(name)) engine.deps.setAttribute(nodeId, name, "");
    } else if (hasAttr(name)) engine.deps.removeAttribute(nodeId, name);
  };
  const desc = (d: PropertyDescriptor): PropertyDescriptor => ({ enumerable: true, configurable: true, ...d });
  const consts: Record<string, PropertyDescriptor> = {
    NETWORK_EMPTY: desc({ value: NETWORK_EMPTY }),
    NETWORK_IDLE: desc({ value: NETWORK_IDLE }),
    NETWORK_LOADING: desc({ value: NETWORK_LOADING }),
    NETWORK_NO_SOURCE: desc({ value: NETWORK_NO_SOURCE }),
    HAVE_NOTHING: desc({ value: HAVE_NOTHING }),
    HAVE_METADATA: desc({ value: HAVE_METADATA }),
    HAVE_CURRENT_DATA: desc({ value: HAVE_CURRENT_DATA }),
    HAVE_FUTURE_DATA: desc({ value: HAVE_FUTURE_DATA }),
    HAVE_ENOUGH_DATA: desc({ value: HAVE_ENOUGH_DATA }),
    MEDIA_ERR_ABORTED: desc({ value: MEDIA_ERR_ABORTED }),
    MEDIA_ERR_NETWORK: desc({ value: MEDIA_ERR_NETWORK }),
    MEDIA_ERR_DECODE: desc({ value: MEDIA_ERR_DECODE }),
    MEDIA_ERR_SRC_NOT_SUPPORTED: desc({ value: MEDIA_ERR_SRC_NOT_SUPPORTED }),
  };
  const isVideo = (): boolean => st().kind === "video";
  return {
    ...consts,
    srcObject: desc({ get: () => engine.srcObject(st()), set: (value: unknown) => engine.setSrcObject(st(), value) }),
    src: desc({
      get: () => {
        const raw = attr("src");
        if (raw === undefined) return "";
        try {
          return new URL(raw, engine.deps.baseUrl()).href;
        } catch {
          return raw;
        }
      },
      set: (v: unknown) => {
        engine.deps.setAttribute(nodeId, "src", coerceStr(v));
        engine.srcChanged(nodeId);
      },
    }),
    currentSrc: desc({ get: () => st().currentSrc }),
    crossOrigin: desc({
      get: () => {
        const raw = attr("crossorigin");
        if (raw === undefined) return null;
        const t = raw.trim().toLowerCase();
        return t === "use-credentials" ? "use-credentials" : "anonymous";
      },
      set: (v: unknown) => {
        if (v === null || v === undefined) {
          if (hasAttr("crossorigin")) engine.deps.removeAttribute(nodeId, "crossorigin");
        } else {
          const t = coerceStr(v).trim().toLowerCase();
          engine.deps.setAttribute(
            nodeId,
            "crossorigin",
            t === "use-credentials" ? "use-credentials" : "anonymous",
          );
        }
      },
    }),
    preload: desc({
      get: () => attr("preload") ?? "auto",
      set: (v: unknown) => engine.deps.setAttribute(nodeId, "preload", coerceStr(v)),
    }),
    autoplay: desc({
      get: () => hasAttr("autoplay"),
      set: (v: unknown) => setBool("autoplay", v),
    }),
    loop: desc({
      get: () => hasAttr("loop"),
      set: (v: unknown) => setBool("loop", v),
    }),
    controls: desc({
      get: () => hasAttr("controls"),
      set: (v: unknown) => setBool("controls", v),
    }),
    defaultMuted: desc({
      get: () => hasAttr("muted"),
      set: (v: unknown) => setBool("muted", v),
    }),
    muted: desc({
      get: () => st().muted,
      set: (v: unknown) => {
        const m = Boolean(v);
        const s = st();
        if (s.muted !== m) {
          s.muted = m;
          engine.emit(nodeId, "volumechange");
        }
      },
    }),
    volume: desc({
      get: () => st().volume,
      set: (v: unknown) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n < 0 || n > 1) {
          throw new RangeError("volume must be between 0 and 1");
        }
        const s = st();
        if (s.volume !== n) {
          s.volume = n;
          engine.emit(nodeId, "volumechange");
        }
      },
    }),
    playbackRate: desc({
      get: () => st().playbackRate,
      set: (v: unknown) => {
        const n = Number(v);
        if (!Number.isFinite(n) || n === 0) return;
        const s = st();
        if (s.playbackRate !== n) engine.setPlaybackRate(s, n);
      },
    }),
    defaultPlaybackRate: desc({
      get: () => st().defaultPlaybackRate,
      set: (v: unknown) => {
        const n = Number(v);
        if (Number.isFinite(n) && n !== 0) st().defaultPlaybackRate = n;
      },
    }),
    currentTime: desc({
      get: () => engine.currentTime(st()),
      set: (v: unknown) => {
        const n = Number(v);
        if (Number.isFinite(n)) engine.seek(st(), n);
      },
    }),
    fastSeek: desc({
      value: (v: unknown) => {
        const n = Number(v);
        if (Number.isFinite(n)) engine.seek(st(), n);
      },
    }),
    duration: desc({ get: () => engine.duration(st()) }),
    paused: desc({ get: () => st().paused }),
    ended: desc({ get: () => st().ended }),
    seeking: desc({ get: () => st().seeking }),
    readyState: desc({ get: () => st().readyState }),
    networkState: desc({ get: () => st().networkState }),
    error: desc({ get: () => st().error }),
    buffered: desc({ get: () => engine.buffered(st()) }),
    seekable: desc({
      get: () => {
        const d = engine.duration(st());
        return st().readyState >= HAVE_METADATA && Number.isFinite(d)
          ? timeRanges([[0, d]])
          : emptyRanges;
      },
    }),
    played: desc({ get: () => engine.played(st()) }),
    videoWidth: desc({ get: () => isVideo() ? engine.videoDimensions(st())?.width ?? 0 : 0 }),
    videoHeight: desc({ get: () => isVideo() ? engine.videoDimensions(st())?.height ?? 0 : 0 }),
    poster: desc({
      get: () => attr("poster") ?? "",
      set: (v: unknown) => {
        engine.deps.setAttribute(nodeId, "poster", coerceStr(v));
        st().poster = undefined;
        void engine.materialize(st());
      },
    }),
    load: desc({ value: () => engine.load(st()) }),
    play: desc({ value: () => engine.play(st()) }),
    pause: desc({ value: () => engine.pause(st()) }),
    captureStream: desc({ value: () => engine.captureStream(st()) }),
    canPlayType: desc({ value: (mime: unknown) => canPlayMime(coerceStr(mime), engine.decoders) }),
    addTextTrack: desc({
      value: (kind: unknown, label: unknown = "", language: unknown = "") =>
        engine.textTracks.add(nodeId, kind, coerceStr(label), coerceStr(language)),
    }),
    textTracks: desc({ get: () => engine.textTracks.list(nodeId) }),
    audioTracks: desc({ get: () => ({ length: 0 }) }),
    videoTracks: desc({ get: () => ({ length: 0 }) }),
    ...(isPotentiallyTrustworthyUrl(engine.deps.baseUrl()) ? {
      mediaKeys: desc({ get: () => engine.mediaKeys(st()) }),
      setMediaKeys: desc({ value: (keys: unknown) => engine.setMediaKeys(st(), keys) }),
    } : {}),
    disableRemotePlayback: desc({
      get: () => hasAttr("disableremoteplayback"),
      set: (v: unknown) => setBool("disableremoteplayback", v),
    }),
    preservesPitch: desc({ get: () => true, set: () => undefined }),
    ...(node()?.tag === "video" ? {
      playsInline: desc({ get: () => hasAttr("playsinline"), set: (v: unknown) => setBool("playsinline", v) }),
      disablePictureInPicture: desc({ get: () => hasAttr("disablepictureinpicture"), set: (v: unknown) => setBool("disablepictureinpicture", v) }),
    } : {}),
  };
}


