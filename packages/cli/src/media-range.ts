import { createReadStream, createWriteStream } from "node:fs";
import { rm, statfs } from "node:fs/promises";
import { mediaDirectory } from "./media-scratch.js";
import { isAbsolute, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export interface MediaByteRange {
  readonly start: number;
  readonly end: number;
}

export interface MediaFetchResult {
  readonly bytes: Uint8Array;
  readonly mime?: string;
  readonly status?: number;
  readonly contentRange?: string;
  readonly validator?: string;
  readonly responseUrl?: string;
  readonly originClean?: boolean;
}

const BLOCK_SIZE = 256 * 1024;
const CACHE_BLOCKS = 48;
const PROBE_QUERY = "?probe";
export const MEDIA_INITIAL_RANGE: MediaByteRange = { start: 0, end: BLOCK_SIZE - 1 };

export interface RangedDecoderInput {
  readonly url: string;
  readonly format: "mov" | "matroska" | "ogg" | "flac" | "mp3" | "wav";
}

export function rangedDecoderFormat(bytes: Uint8Array): RangedDecoderInput["format"] | null {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, 12));
  if (data.length >= 8 && data.toString("ascii", 4, 8) === "ftyp") return "mov";
  if (data.length >= 4 && data.readUInt32BE() === 0x1a45dfa3) return "matroska";
  if (data.subarray(0, 4).toString("ascii") === "OggS") return "ogg";
  if (data.subarray(0, 4).toString("ascii") === "fLaC") return "flac";
  if (data.subarray(0, 3).toString("ascii") === "ID3" ||
    (data.length >= 2 && data[0] === 0xff && (data[1]! & 0xe6) === 0xe2)) return "mp3";
  if (data.length >= 12 && data.toString("ascii", 0, 4) === "RIFF" && data.toString("ascii", 8, 12) === "WAVE") return "wav";
  return null;
}

export function rangedDecoderArgs(input: RangedDecoderInput, bounded = false): string[] {
  if (isAbsolute(input.url)) {
    return ["-protocol_whitelist", "file", ...(input.format === "mov" ? ["-enable_drefs", "0"] : []),
      "-f", input.format, "-i", input.url];
  }
  return [
    "-protocol_whitelist", "http,tcp", "-reconnect", "1", "-reconnect_delay_max", "0",
    "-rw_timeout", "8000000", "-icy", "0", "-probesize", "262144", "-analyzeduration", "1000000",
    "-fpsprobesize", "0", ...(input.format === "mov" ? ["-enable_drefs", "0"] : []),
    "-f", input.format, "-i", bounded ? input.url + PROBE_QUERY : input.url,
  ];
}

export function rangedDecoderEnvironment(): NodeJS.ProcessEnv {
  return { ...process.env, http_proxy: "", HTTP_PROXY: "", no_proxy: "127.0.0.1", NO_PROXY: "127.0.0.1" };
}

interface ContentRange extends MediaByteRange {
  readonly total: number;
}

function contentRange(response: MediaFetchResult): ContentRange | null {
  if (response.status !== 206) return null;
  const match = /^bytes (\d+)-(\d+)\/(\d+)$/i.exec(response.contentRange ?? "");
  if (match === null) return null;
  const start = Number(match[1]);
  const end = Number(match[2]);
  const total = Number(match[3]);
  if (![start, end, total].every(Number.isSafeInteger) || start > end || end >= total ||
    end - start + 1 !== response.bytes.byteLength) return null;
  return { start, end, total };
}

const routes = new Map<string, WeakRef<RangedMediaSource>>();
const removeFile = (file: string) => { void rm(file, { force: true }).catch(() => undefined); };
const expiredRoutes = new FinalizationRegistry<string>((path) => routes.delete(path));
const expiredFiles = new FinalizationRegistry<string>(removeFile);
let reservedBytes = 0;
let listener: Promise<string> | undefined;

function listen(): Promise<string> {
  return listener ??= new Promise<string>((resolve, reject) => {
    const server = process.getBuiltinModule("node:http").createServer((req, res) => {
      const url = req.url ?? "";
      const bounded = url.endsWith(PROBE_QUERY);
      const source = routes.get(bounded ? url.slice(0, -PROBE_QUERY.length) : url)?.deref();
      if (source === undefined) {
        res.writeHead(404).end();
        return;
      }
      void source.serve(req, res, bounded);
    });
    server.keepAliveTimeout = 1_000;
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.unref();
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}`);
    });
  }).catch((error: unknown) => {
    listener = undefined;
    throw error;
  });
}

export class RangedMediaSource {
  readonly length: number;
  readonly #validator: string | undefined;
  readonly #resourceUrl: string | undefined;
  readonly #blocks = new Map<number, Uint8Array>();
  readonly #pending = new Map<number, Promise<Uint8Array>>();
  readonly #path = `/${randomUUID()}`;
  #prefix: Uint8Array | undefined;
  #closed = false;
  #file: string | undefined;
  #materializing: Promise<string> | undefined;
  #cancel: AbortController | undefined;
  #limit = CACHE_BLOCKS;

  setBackground(background: boolean): void {
    this.#limit = background ? 4 : CACHE_BLOCKS;
    this.#trim();
  }

  #trim(): void {
    const limit = this.#cancel ? 2 : this.#limit;
    while (this.#blocks.size > limit) {
      const oldest = this.#blocks.keys().next().value;
      if (oldest === undefined) break;
      this.#blocks.delete(oldest);
    }
  }
  #mime: string | undefined;

  private constructor(
    initial: MediaFetchResult,
    total: number,
    private readonly fetchRange: (range: MediaByteRange) => Promise<MediaFetchResult | null>,
  ) {
    this.length = total;
    this.#validator = initial.validator;
    this.#resourceUrl = initial.responseUrl;
    this.#mime = initial.mime;
    if (initial.bytes.byteLength === Math.min(BLOCK_SIZE, total)) this.#blocks.set(0, initial.bytes);
    else this.#prefix = initial.bytes;
    expiredRoutes.register(this, this.#path, this);
  }

  static open(
    initial: MediaFetchResult,
    fetchRange: (range: MediaByteRange) => Promise<MediaFetchResult | null>,
  ): RangedMediaSource | null {
    const range = contentRange(initial);
    return range !== null && range.start === 0 && range.end < Math.min(BLOCK_SIZE, range.total)
      ? new RangedMediaSource(initial, range.total, fetchRange) : null;
  }

  get fullyBuffered(): boolean {
    return this.#file !== undefined || this.#blocks.size === Math.ceil(this.length / BLOCK_SIZE);
  }

  get fetching(): boolean {
    return this.#pending.size !== 0;
  }

  bufferedByteRanges(): readonly (readonly [number, number])[] {
    if (this.#file) return [[0, this.length]];
    const ranges: [number, number][] = this.#prefix === undefined ? [] : [[0, this.#prefix.byteLength]];
    for (const index of [...this.#blocks.keys()].sort((a, b) => a - b)) {
      const start = index * BLOCK_SIZE;
      const end = start + this.#blocks.get(index)!.byteLength;
      const last = ranges.at(-1);
      if (last !== undefined && last[1] === start) last[1] = end;
      else ranges.push([start, end]);
    }
    return ranges;
  }

  async decoderUrl(): Promise<string> {
    if (this.#closed) throw new Error("Media source closed");
    if (process.env["SHIA_MEDIA_TRANSPORT"] === "file") {
      return this.#materializing ??= this.#materialize();
    }
    const origin = await listen();
    if (this.#closed) throw new Error("Media source closed");
    routes.set(this.#path, new WeakRef(this));
    return origin + this.#path;
  }

  async #materialize(): Promise<string> {
    const dir = mediaDirectory();
    const { bavail, bsize } = await statfs(dir);
    if (this.#closed || this.length + reservedBytes + 64 * 1024 * 1024 > bavail * bsize) {
      throw new Error("Media storage unavailable");
    }
    const path = join(dir, "media-" + randomUUID());
    const controller = new AbortController();
    this.#cancel = controller;
    reservedBytes += this.length;
    try {
      await pipeline(Readable.from(this.chunks(0, this.length - 1), { objectMode: false }),
        createWriteStream(path, { flags: "wx", mode: 0o600 }), { signal: controller.signal });
      if (this.#closed) throw new Error("Media source closed");
      this.#blocks.clear();
      this.#prefix = undefined;
      this.#file = path;
      expiredFiles.register(this, path, this);
      return path;
    } catch (error) {
      removeFile(path);
      throw error;
    } finally {
      reservedBytes -= this.length;
      this.#cancel = undefined;
    }
  }

  async #block(index: number): Promise<Uint8Array> {
    if (this.#closed) throw new Error("Media source closed");
    const existing = this.#blocks.get(index);
    if (existing !== undefined) {
      this.#blocks.delete(index);
      this.#blocks.set(index, existing);
      return existing;
    }
    const inflight = this.#pending.get(index);
    if (inflight !== undefined) return inflight;
    const start = index * BLOCK_SIZE;
    const end = Math.min(this.length, start + BLOCK_SIZE) - 1;
    const pending = this.#fetchBlock(start, end).then((bytes) => {
      if (this.#closed) throw new Error("Media source closed");
      if (index === 0) this.#prefix = undefined;
      this.#blocks.set(index, bytes);
      this.#trim();
      return bytes;
    }).finally(() => this.#pending.delete(index));
    this.#pending.set(index, pending);
    return pending;
  }

  async #fetchBlock(start: number, end: number): Promise<Uint8Array> {
    const prefix = start === 0 ? this.#prefix : undefined;
    let at = start + (prefix?.byteLength ?? 0);
    let buffer: Uint8Array | undefined;
    for (let part = 0; at <= end && part < 32; part += 1) {
      const response = await this.fetchRange({ start: at, end });
      const range = response === null ? null : contentRange(response);
      if (this.#closed || response === null || range === null || range.total !== this.length ||
        range.start !== at || range.end > end ||
        (this.#validator !== undefined && this.#validator !== response.validator) ||
        (this.#resourceUrl !== undefined && this.#resourceUrl !== response.responseUrl)) {
        throw new Error("Invalid media range response");
      }
      this.#mime ??= response.mime;
      if (at === start && range.end === end) return response.bytes;
      if (buffer === undefined) {
        buffer = new Uint8Array(end - start + 1);
        if (prefix !== undefined) buffer.set(prefix);
      }
      buffer.set(response.bytes, at - start);
      at = range.end + 1;
    }
    if (buffer === undefined || at <= end) throw new Error("Incomplete media range");
    return buffer;
  }

  async *chunks(start: number, end: number): AsyncGenerator<Uint8Array> {
    let at = start;
    if (this.#file && start <= end) {
      const stream = createReadStream(this.#file, { start, end, highWaterMark: BLOCK_SIZE });
      for await (const data of stream) {
        if (this.#closed) throw new Error("Media source closed");
        const chunk = data as Buffer;
        at += chunk.length;
        yield chunk;
      }
      if (at !== end + 1) throw new Error("Incomplete media file");
      return;
    }
    while (at <= end) {
      const block = await this.#block(Math.floor(at / BLOCK_SIZE));
      const offset = at % BLOCK_SIZE;
      const bytes = block.subarray(offset, offset + end - at + 1);
      if (bytes.byteLength === 0) throw new Error("Empty media range");
      yield bytes;
      at += bytes.byteLength;
    }
  }

  async read(start: number, length: number): Promise<Uint8Array> {
    const bytes = new Uint8Array(Math.max(0, Math.min(length, this.length - start)));
    let offset = 0;
    for await (const chunk of this.chunks(start, start + bytes.byteLength - 1)) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return bytes;
  }

  async serve(req: IncomingMessage, res: ServerResponse, bounded = false): Promise<void> {
    if (this.#closed || (req.method !== "GET" && req.method !== "HEAD")) {
      res.writeHead(this.#closed ? 404 : 405).end();
      return;
    }
    const requested = req.headers.range;
    const match = requested === undefined ? null : /^bytes=(\d+)-(\d*)$/.exec(requested);
    const start = match === null ? 0 : Number(match[1]);
    const requestedEnd = match?.[2] ? Number(match[2]) : this.length - 1;
    const blockEnd = (Math.floor(start / BLOCK_SIZE) + 1) * BLOCK_SIZE - 1;
    const end = Math.min(this.length - 1, requestedEnd, bounded && match !== null ? blockEnd : Infinity);
    if ((requested !== undefined && match === null) || !Number.isSafeInteger(start) || start > end) {
      res.writeHead(416, { "content-range": `bytes */${this.length}` }).end();
      return;
    }
    res.writeHead(match === null ? 200 : 206, {
      connection: "close",
      "accept-ranges": "bytes",
      "content-length": end - start + 1,
      "content-type": this.#mime ?? "application/octet-stream",
      ...(match !== null ? { "content-range": `bytes ${start}-${end}/${this.length}` } : {}),
    });
    if (req.method === "HEAD") {
      res.end();
      return;
    }
    try {
      await pipeline(Readable.from(this.chunks(start, end), { objectMode: false }), res);
    } catch {
      res.destroy();
    }
  }

  close(): void {
    this.#closed = true;
    this.#cancel?.abort();
    if (this.#file) removeFile(this.#file);
    this.#file = undefined;
    expiredFiles.unregister(this);
    routes.delete(this.#path);
    expiredRoutes.unregister(this);
    this.#prefix = undefined;
    this.#blocks.clear();
  }
}
