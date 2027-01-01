import { mediaStorage } from "./media-storage.js";
import { decoderEnvironment } from "./media-scratch.js";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { DecodedAudio } from "./media.js";

const maxBytes = 8 << 20;

interface PcmRequest {
  readonly binary: string;
  readonly beforeInput: readonly string[];
  readonly input: string | Uint8Array;
  readonly afterInput: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly timeout?: number;
}

interface PcmJob extends PcmRequest {
  readonly windowFrames: number;
  readonly channels: number;
  readonly data: SharedArrayBuffer;
  readonly ready: SharedArrayBuffer;
}

export interface PcmBatch {
  readonly start: number;
  readonly sampleRate: number;
  readonly channels: number;
  readonly data: SharedArrayBuffer;
  readonly ready: SharedArrayBuffer;
}

export interface PcmStream extends AsyncIterable<DecodedAudio> {
  readonly batch?: PcmBatch;
}

export function pcmBatchWindow(batch: PcmBatch, second: number, completeOnly = false): DecodedAudio | null | undefined {
  const window = second - batch.start;
  const ready = new Int32Array(batch.ready);
  if (!Number.isInteger(window) || window < 0 || window >= ready.length - 1) return null;
  const status = Atomics.load(ready, ready.length - 1);
  if (status === -2) return null;
  const samplesPerSecond = batch.sampleRate * batch.channels;
  const first = window * samplesPerSecond;
  const frames = Atomics.load(ready, window);
  if (frames === 0) return status < 0 ? null : undefined;
  if (completeOnly && frames < batch.sampleRate) return null;
  return {
    samples: new Float32Array(batch.data, first * Float32Array.BYTES_PER_ELEMENT, frames * batch.channels),
    sampleRate: batch.sampleRate,
    channels: batch.channels,
  };
}

export async function waitForPcmBatchWindow(batch: PcmBatch, second: number): Promise<DecodedAudio | null> {
  const ready = new Int32Array(batch.ready);
  const latest = ready.length - 1;
  const end = performance.now() + 8_000;
  const atomics = Atomics as typeof Atomics & {
    waitAsync?: (cells: Int32Array, index: number, value: number, timeout: number) =>
      { async: false; value: string } | { async: true; value: Promise<string> };
  };
  for (;;) {
    const version = Atomics.load(ready, latest);
    const value = pcmBatchWindow(batch, second);
    if (value !== undefined) return value;
    const remaining = end - performance.now();
    if (remaining <= 0) return null;
    const pending = atomics.waitAsync?.(ready, latest, version, remaining);
    if (pending === undefined) await sleep(Math.min(remaining, 15));
    else if (pending.async) await pending.value;
  }
}

function finishBatch(ready: Int32Array, cancelled = false): void {
  const latest = ready.length - 1;
  if (cancelled) Atomics.store(ready, latest, -2);
  else for (;;) {
    const version = Atomics.load(ready, latest);
    if (version < 0 || Atomics.compareExchange(ready, latest, version, -1) === version) break;
  }
  Atomics.notify(ready, latest);
}

export function startPcmStream(
  request: PcmRequest, start: number, duration: number, audio: Pick<DecodedAudio, "sampleRate" | "channels">,
  signal: AbortSignal,
): PcmStream {
  const { sampleRate, channels } = audio;
  const frames = Math.round(duration * sampleRate);
  const bytes = frames * channels * Float32Array.BYTES_PER_ELEMENT;
  if (!Number.isSafeInteger(sampleRate) || sampleRate <= 0 || !Number.isSafeInteger(channels) || channels <= 0
      || !Number.isSafeInteger(bytes) || bytes <= 0 || bytes > maxBytes || signal.aborted) {
    return { async *[Symbol.asyncIterator]() {} };
  }
  const count = Math.ceil(frames / sampleRate);
  const data = mediaStorage(bytes, false);
  const ready = new SharedArrayBuffer((count + 1) * Int32Array.BYTES_PER_ELEMENT);
  const batch = { start, sampleRate, channels, data, ready };
  const job: PcmJob = { ...request, channels, windowFrames: sampleRate, data, ready };
  const worker = new Worker(new URL("./media-pcm.js", import.meta.url), { workerData: job, env: decoderEnvironment() });
  const finish = (): void => {
    finishBatch(new Int32Array(ready));
    signal.removeEventListener("abort", cancel);
  };
  const cancel = (): void => {
    if (worker.threadId !== -1) worker.postMessage(null);
    finishBatch(new Int32Array(ready), true);
  };
  worker.on("error", finish);
  worker.on("exit", finish);
  signal.addEventListener("abort", cancel, { once: true });
  return {
    batch,
    async *[Symbol.asyncIterator]() {
      for (let index = 0; index < count && !signal.aborted; index++) {
        const pcm = await waitForPcmBatchWindow(batch, start + index);
        if (pcm === null || signal.aborted) return;
        yield pcm;
      }
    },
  };
}

async function decode(job: PcmJob): Promise<void> {
  const port = parentPort!;
  const controller = new AbortController();
  const ready = new Int32Array(job.ready);
  const bytes = Buffer.from(job.data);
  const count = ready.length - 1;
  const bytesPerFrame = job.channels * Float32Array.BYTES_PER_ELEMENT;
  const windowBytes = job.windowFrames * bytesPerFrame;
  port.once("message", () => controller.abort());
  let directory: string | undefined;
  try {
    let path: string;
    if (typeof job.input === "string") path = job.input;
    else {
      directory = await mkdtemp(join(tmpdir(), "shia-audio-"));
      path = join(directory, "source");
      await writeFile(path, job.input, { signal: controller.signal });
    }
    if (controller.signal.aborted) return;
    const child = spawn(job.binary, [...job.beforeInput, "-i", path, ...job.afterInput],
      { stdio: ["ignore", "pipe", "ignore"], signal: controller.signal, ...(job.env === undefined ? {} : { env: job.env }) });
    child.on("error", () => child.stdout.destroy());
    const closed = new Promise<number | null>((resolve) => child.once("close", resolve));
    const timeout = job.timeout === undefined ? undefined : setTimeout(() => child.kill(), job.timeout).unref();
    let written = 0;
    let window = 0;
    const publish = (frames: number): void => {
      Atomics.store(ready, window, frames);
      Atomics.compareExchange(ready, count, window, window + 1);
      window++;
      Atomics.notify(ready, count);
    };
    try {
      for await (const chunk of child.stdout as AsyncIterable<Buffer>) {
        if (controller.signal.aborted || Atomics.load(ready, count) === -2) return;
        written += chunk.copy(bytes, written, 0, bytes.length - written);
        while (window < count && written >= Math.min(bytes.length, (window + 1) * windowBytes)) {
          publish(Math.min(job.windowFrames, (bytes.length - window * windowBytes) / bytesPerFrame));
        }
        if (written === bytes.length) return;
      }
      if (await closed === 0 && !controller.signal.aborted && written - window * windowBytes >= bytesPerFrame) {
        publish(Math.floor((written - window * windowBytes) / bytesPerFrame));
      }
    } finally {
      clearTimeout(timeout);
      if (child.exitCode === null && child.signalCode === null) child.kill();
      await closed;
    }
  } finally {
    finishBatch(ready);
    port.close();
    if (directory !== undefined) await rm(directory, { recursive: true, force: true });
  }
}

if (!isMainThread && parentPort !== null) {
  const job = workerData as PcmJob | undefined;
  if (job?.data instanceof SharedArrayBuffer && job.ready instanceof SharedArrayBuffer) void decode(job).catch(() => undefined);
}
