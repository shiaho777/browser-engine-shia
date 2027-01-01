import { mediaRegion, mediaStorage, type MediaRegion } from "./media-storage.js";
import { decoderEnvironment } from "./media-scratch.js";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { DecodedImage } from "@browser-engine/ir";
import { rangedDecoderArgs, rangedDecoderEnvironment, type RangedDecoderInput } from "./media-range.js";

import { videoRingLayout } from "@browser-engine/ir/video-ring";
import { randomUUID } from "node:crypto";

const { READ, WRITE, DONE, CLOSED, CLOCK_FRAME, CLOCK_UNTIL, PRESENTED_VERSION, PRESENTED_FRAME, PRESENTED_TIME, FIRST, HEADER_FIELDS, HEADER_BYTES, BUFFER_BYTES } = videoRingLayout;

type VideoInput = Uint8Array | RangedDecoderInput | { readonly parts: readonly Uint8Array[] };

interface DecodeJob {
  readonly ffmpeg: string;
  readonly mapped: boolean;
  readonly releaseBefore: Int32Array;
  input: VideoInput;
  readonly start: number;
  readonly width: number;
  readonly height: number;
  readonly frameRate: number;
  readonly slots: number;
  readonly buffer: SharedArrayBuffer;
  readonly inputOptions?: readonly string[];
}

export interface VideoFrameStream {
  readonly ring: VideoFrameRing;
  readonly firstFrame?: Promise<boolean>;
  readonly finished: boolean;
  readonly drained: boolean;
  readonly nextTime: number;
  takeThrough(time: number, usePresentationClock?: boolean): { readonly time: number; readonly image: DecodedImage } | undefined;
  close(): void;
}

export interface VideoFrameRing extends Pick<DecodeJob, "start" | "width" | "height" | "frameRate" | "slots" | "buffer"> {
  readonly history: number;
  readonly streamId?: string;
  readonly region?: MediaRegion;
}

function clockMilliseconds(): number {
  return Math.floor(performance.timeOrigin + performance.now());
}

export function setVideoFrameClock(ring: VideoFrameRing, time: number): void {
  if (!Number.isFinite(time)) return;
  const positions = new Int32Array(ring.buffer, 0, HEADER_FIELDS);
  const index = Math.floor((time - ring.start) * ring.frameRate + 1e-6);
  Atomics.store(positions, CLOCK_FRAME, index);
  Atomics.store(positions, CLOCK_UNTIL, clockMilliseconds() + 300);
  Atomics.notify(positions, READ);
}

export function markVideoFramePresented(ring: VideoFrameRing, index: number): void {
  const positions = new Int32Array(ring.buffer, 0, HEADER_FIELDS);
  if (Atomics.load(positions, CLOSED) !== 0) return;
  Atomics.add(positions, PRESENTED_VERSION, 1);
  Atomics.store(positions, PRESENTED_FRAME, index);
  Atomics.store(positions, PRESENTED_TIME, clockMilliseconds());
  Atomics.add(positions, PRESENTED_VERSION, 1);
  Atomics.notify(positions, READ);
}

export function presentedVideoFrame(ring: VideoFrameRing): { count: number; time: number; millisecondsAgo: number } | undefined {
  const positions = new Int32Array(ring.buffer, 0, HEADER_FIELDS);
  const version = Atomics.load(positions, PRESENTED_VERSION) >>> 0;
  if (version === 0 || version % 2 !== 0) return undefined;
  const index = Atomics.load(positions, PRESENTED_FRAME);
  const ago = (clockMilliseconds() - Atomics.load(positions, PRESENTED_TIME)) | 0;
  if ((Atomics.load(positions, PRESENTED_VERSION) >>> 0) !== version) return undefined;
  return { count: version / 2, time: ring.start + index / ring.frameRate, millisecondsAgo: Math.max(0, ago) };
}

function oldestVideoFrame(positions: Int32Array, slots: number, written: number): number {
  const first = written - slots;
  return Math.max(Atomics.load(positions, FIRST), first + (Atomics.load(positions, READ) > first ? 1 : 0));
}

export function bufferedVideoFrames(ring: VideoFrameRing): readonly [number, number] | null {
  const positions = new Int32Array(ring.buffer, 0, HEADER_FIELDS);
  const count = Atomics.load(positions, WRITE);
  if (count === 0 || Atomics.load(positions, CLOSED) !== 0) return null;
  return [ring.start + oldestVideoFrame(positions, ring.slots, count) / ring.frameRate, ring.start + count / ring.frameRate];
}

export function readVideoFrame(ring: VideoFrameRing, time: number, after = -Infinity): { time: number; pixels: Uint8Array; index: number } | undefined {
  if (!Number.isFinite(time)) return undefined;
  const positions = new Int32Array(ring.buffer, 0, HEADER_FIELDS);
  const written = Atomics.load(positions, WRITE);
  const frame = Math.min(written - 1, Math.floor((time - ring.start) * ring.frameRate + 1e-6));
  if (frame < 0 || frame < oldestVideoFrame(positions, ring.slots, written) || Atomics.load(positions, CLOSED) !== 0) return undefined;
  const timestamp = ring.start + frame / ring.frameRate;
  if (timestamp <= after) return undefined;
  const size = ring.width * ring.height * 4;
  const pixels = new Uint8Array(new Uint8Array(ring.buffer, HEADER_BYTES + (frame % ring.slots) * size, size));
  if (frame < oldestVideoFrame(positions, ring.slots, Atomics.load(positions, WRITE))) return undefined;
  const nextRead = Math.max(0, frame + 1 - ring.history);
  for (let read = Atomics.load(positions, READ), tries = 0; read < nextRead && tries++ < 8; read = Atomics.load(positions, READ)) {
    if (Atomics.compareExchange(positions, READ, read, nextRead) === read) {
      Atomics.notify(positions, READ);
      break;
    }
  }
  return { time: timestamp, pixels, index: frame };
}

export function startVideoFrameStream(
  ffmpeg: string, input: VideoInput, start: number, width: number, height: number, frameRate: number,
  inputOptions?: readonly string[],
): VideoFrameStream | undefined {
  const size = width * height * 4;
  if (!Number.isSafeInteger(size) || size <= 0 || size > BUFFER_BYTES || !Number.isFinite(frameRate) || frameRate <= 0) return undefined;
  const slots = Math.min(Math.max(2, Math.ceil(frameRate)), Math.floor(BUFFER_BYTES / size));
  if (slots < 2) return undefined;
  const buffer = mediaStorage(HEADER_BYTES + slots * size, true);
  const region = mediaRegion(buffer);
  const positions = new Int32Array(buffer, 0, HEADER_FIELDS);
  const releaseBefore = new Int32Array(new SharedArrayBuffer(4));
  const job: DecodeJob = { mapped: !!region, ffmpeg, input, start, width, height, frameRate, slots, buffer, releaseBefore,
    ...(inputOptions === undefined ? {} : { inputOptions }) };
  const worker = new Worker(new URL("./media-video.js", import.meta.url), { workerData: job, env: decoderEnvironment() });
  let report!: (available: boolean) => void;
  const firstFrame = new Promise<boolean>(resolve => { report = resolve; });
  worker.once("message", () => report(Atomics.load(positions, WRITE) > 0 && !Atomics.load(positions, CLOSED)));
  const finish = () => {
    report(Atomics.load(positions, WRITE) > 0 && !Atomics.load(positions, CLOSED));
    Atomics.store(positions, DONE, 1);
    Atomics.notify(positions, WRITE);
  };
  worker.once("error", finish);
  worker.once("exit", finish);
  worker.unref();
  let consumed = 0;
  const history = Math.min(Math.ceil(frameRate * 0.3) + 1, Math.floor(slots / 2));
  const ring = { ...(region && { region }), buffer, width, height, slots, start, frameRate, history, streamId: randomUUID() };
  return {
    ring,
    firstFrame,
    get finished() { return Atomics.load(positions, DONE) === 1; },
    get drained() {
      return Atomics.load(positions, DONE) === 1 && consumed === Atomics.load(positions, WRITE);
    },
    get nextTime() {
      return start + Atomics.load(positions, WRITE) / frameRate;
    },
    takeThrough(time, usePresentationClock = true) {
      const remaining = (Atomics.load(positions, CLOCK_UNTIL) - clockMilliseconds()) | 0;
      const frameClock = usePresentationClock && remaining > 0 && remaining <= 300
        ? Atomics.load(positions, CLOCK_FRAME) : Math.floor((time - start) * frameRate + 1e-6);
      if (!Number.isSafeInteger(frameClock) || frameClock < consumed || frameClock >= 0x7fffffff) return undefined;
      const written = Atomics.load(positions, WRITE);
      const index = Math.min(frameClock, written - 1);
      const frame = index < consumed ? undefined : readVideoFrame(ring, start + index / frameRate);
      if (usePresentationClock && frameClock >= written && frameClock > history) {
        Atomics.store(releaseBefore, 0, frameClock - history);
        Atomics.notify(positions, READ);
      }
      if (frame === undefined) return undefined;
      consumed = frame.index + 1;
      const { buffer, byteOffset, byteLength } = frame.pixels;
      return { time: frame.time, image: { width, height, pixels: new Uint8ClampedArray(buffer, byteOffset, byteLength), format: "raw" } };
    },
    close() {
      if (Atomics.exchange(positions, CLOSED, 1) === 1) return;
      report(false);
      Atomics.notify(positions, READ);
      Atomics.notify(positions, WRITE);
      if (Atomics.load(positions, DONE) === 0) worker.postMessage(null);
    },
  };
}

async function decode(job: DecodeJob): Promise<void> {
  const positions = new Int32Array(job.buffer, 0, HEADER_FIELDS);
  const history = Math.min(Math.ceil(job.frameRate * 0.3) + 1, Math.floor(job.slots / 2));
  const port = parentPort!;
  const controller = new AbortController();
  port.once("message", () => controller.abort());
  let directory: string | undefined;
  try {
    let args: string[];
    let env: NodeJS.ProcessEnv | undefined;
    if (job.input instanceof Uint8Array || "parts" in job.input) {
      directory = await mkdtemp(join(tmpdir(), "shia-video-"));
      const path = join(directory, "source");
      await writeFile(path, job.input instanceof Uint8Array ? job.input : job.input.parts, { signal: controller.signal });
      job.input = new Uint8Array();
      args = ["-i", path];
    } else {
      args = rangedDecoderArgs(job.input);
      env = rangedDecoderEnvironment();
    }
    if (Atomics.load(positions, CLOSED) !== 0) return;
    const child = spawn(job.ffmpeg, [
      "-nostdin", "-loglevel", "error", "-threads", "2", "-ss", String(job.start), ...(job.inputOptions ?? []), ...args,
      "-map", "0:v:0", "-an", "-filter_threads", "1", "-vf", `fps=${job.frameRate}`,
      "-threads", "1", "-f", "rawvideo", "-pix_fmt", "rgba", "pipe:1",
    ], { stdio: ["ignore", "pipe", "ignore"], signal: controller.signal, ...(env !== undefined ? { env } : {}) });
    child.on("error", () => child.stdout.destroy());
    const size = job.width * job.height * 4;
    let written = 0;
    let filled = 0;
    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        let offset = 0;
        while (offset < chunk.length) {
          if (Atomics.load(positions, CLOSED) !== 0) return;
          const read = Atomics.load(positions, READ);
          if (written - read >= job.slots) {
            const remaining = (Atomics.load(positions, CLOCK_UNTIL) - clockMilliseconds()) | 0;
            const due = remaining > 0 && remaining <= 300 ? Atomics.load(positions, CLOCK_FRAME) - history : 0;
            const release = Math.min(written - 1, Math.max(due, Atomics.load(job.releaseBefore, 0)));
            if (release > read) {
              Atomics.compareExchange(positions, READ, read, release);
              continue;
            }
            Atomics.wait(positions, READ, read, job.mapped && remaining > 0 ? Math.max(4, Math.min(40, 500 / job.frameRate)) : 200);
            continue;
          }
          const slot = new Uint8Array(job.buffer, HEADER_BYTES + (written % job.slots) * size, size);
          const count = Math.min(size - filled, chunk.length - offset);
          slot.set(chunk.subarray(offset, offset + count), filled);
          offset += count;
          filled += count;
          if (filled === size) {
            Atomics.store(positions, WRITE, ++written);
            Atomics.notify(positions, WRITE);
            if (written === 1) port.postMessage(true);
            if (written === 1 && process.env["SHIA_RENDER_TRACE"] === "1") {
              console.error("[shia-video-decode]", JSON.stringify({ event: "first-frame", start: job.start,
                time: performance.timeOrigin + performance.now() }));
            }
            filled = 0;
          }
        }
      }
    } finally {
      if (child.exitCode === null && child.signalCode === null) child.kill();
    }
  } finally {
    Atomics.store(positions, DONE, 1);
    Atomics.notify(positions, WRITE);
    port.close();
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  }
}

if (!isMainThread && parentPort !== null) {
  const job = workerData as DecodeJob | undefined;
  if (job?.buffer instanceof SharedArrayBuffer) void decode(job).catch(() => undefined);
}
