import { runMediaTask } from "./media-task.js";
import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { DOMException, Event, EventTarget, globalObjectUrls } from "@browser-engine/guest";
import type { MediaDecoder, MediaProbeResult } from "./media.js";
import { fragmentSamples, intersectTimelines, mergeTimeline, movieBoxes, movieTracks, relocatableVideoFragment, shiftFragment, shiftSegmentIndex,
  type FragmentSample, type MediaInterval, type MovieBox, type MovieTracks } from "./media-fragments.js";
import { inspectMp4Encryption, type Mp4Encryption } from "./media-mp4.js";

const MAX_BUFFER_BYTES = 48 * 1024 * 1024;

interface MediaTimeRanges {
  readonly length: number;
  start(index: number): number;
  end(index: number): number;
}

interface MediaSourceApi {
  readonly globals: {
    readonly MediaSource: {
      new (): MediaSourceHandle;
      isTypeSupported(mime: string): boolean;
    };
    readonly SourceBuffer: typeof MediaSourceBuffer;
    readonly URL: typeof URL;
  };
  resolve(url: string): MediaSourceHandle | undefined;
  dispose(): void;
}

interface MediaSourceBinding {
  readonly changed: () => void;
  readonly encrypted: (info: Mp4Encryption) => void;
  readonly keyFor: (ids: readonly string[]) => Uint8Array | null;
}

export interface SourceResource {
  readonly bytes: Uint8Array;
  readonly mime: string;
  readonly probe: MediaProbeResult;
  readonly decoder: MediaDecoder;
  readonly videoEnd?: number;
  readonly videoParts?: readonly Uint8Array[];
  readonly videoPartsFrom?: (time: number) => readonly Uint8Array[];
  readonly videoRanges?: readonly MediaInterval[];
  readonly removalRevision?: number;
  readonly trim?: { from: WeakRef<SourceResource>; through: number };
  readonly releaseJoinedBytes?: () => void;
}

const bufferResources = new WeakMap<MediaSourceBuffer, SourceResource>();

export function sourceBufferResource(buffer: MediaSourceBuffer | undefined): SourceResource | null {
  return buffer === undefined ? null : bufferResources.get(buffer) ?? null;
}

export function mediaRanges(ranges: readonly MediaInterval[]): MediaTimeRanges {
  const value = (i: number, index: 0 | 1): number => {
    const range = ranges[i];
    if (!Number.isInteger(i) || range === undefined) throw new DOMException("Invalid time range index", "IndexSizeError");
    return range[index];
  };
  return { length: ranges.length, start: (i) => value(i, 0), end: (i) => value(i, 1) };
}

function signal(target: EventTarget, type: string): void {
  if (type === "sourceopen" || type === "updateend") runMediaTask(() => dispatchSignal(target, type));
  else dispatchSignal(target, type);
}

function dispatchSignal(target: EventTarget, type: string): void {
  const event = new Event(type);
  target.dispatchEvent(event);
  const handler = (target as unknown as Record<string, unknown>)[`on${type}`];
  if (typeof handler === "function") {
    try { handler.call(target, event); } catch { void 0; }
  }
}

interface MediaFragment {
  readonly independent: boolean;
  readonly bytes: Buffer;
  readonly samples: readonly FragmentSample[];
  readonly ranges: ReadonlyMap<number, readonly MediaInterval[]>;
  readonly end: number;
}

const emptyBytes = Buffer.alloc(0);
const timelineEnd = (ranges: readonly MediaInterval[]): number => ranges.at(-1)?.[1] ?? 0;

function mediaFragment(bytes: Buffer, samples: readonly FragmentSample[], independent = false): MediaFragment {
  const intervals = new Map<number, MediaInterval[]>();
  let end = 0;
  for (const sample of samples) {
    let ranges = intervals.get(sample.track);
    if (ranges === undefined) { ranges = []; intervals.set(sample.track, ranges); }
    ranges.push([sample.start, sample.end]);
    end = Math.max(end, sample.end);
  }
  for (const [track, ranges] of intervals) intervals.set(track, mergeTimeline(ranges, true));
  return { bytes, samples, ranges: intervals, end, independent };
}

export class MediaSourceBuffer extends EventTarget {
  readonly #source: MediaSourceHandle;
  readonly #decoder: MediaDecoder;
  readonly #mime: string;
  #pending: Buffer = emptyBytes;
  #initialization: Buffer | undefined;
  #tracks: MovieTracks = new Map();
  #fragments: readonly MediaFragment[] = [];
  #ranges: MediaInterval[] = [];
  #trackRanges: readonly MediaInterval[][] = [];
  #probe: MediaProbeResult | undefined;
  #probeHeader: Promise<MediaProbeResult | null> | undefined;
  #bytesHeld = 0;
  #updating = false;
  #revision = 0;
  #timestampOffset = 0;
  #appendWindowStart = 0;
  #appendWindowEnd = Infinity;
  #mode: "segments" | "sequence" = "segments";
  #sequenceStart: number | undefined;
  #removalRevision = 0;
  #needsRandomAccess = new Set<number>();
  #encryption: Mp4Encryption | undefined;
  #license: Buffer | null = null;
  #licensedDecoder: MediaDecoder | undefined;
  #licenseRevision = 0;
  #licenseJob: Promise<void> | null = null;
  readonly #resolveKey: MediaSourceBinding["keyFor"];
  readonly #signalEncryption: MediaSourceBinding["encrypted"];

  constructor(source: MediaSourceHandle, decoder: MediaDecoder, mime: string,
    resolveKey: MediaSourceBinding["keyFor"] = () => null, signalEncryption: MediaSourceBinding["encrypted"] = () => undefined) {
    super();
    this.#source = source;
    this.#decoder = decoder.forMediaSource?.() ?? decoder;
    this.#mime = mime;
    this.#resolveKey = resolveKey;
    this.#signalEncryption = signalEncryption;
  }

  get updating(): boolean { return this.#updating; }
  get ranges(): readonly MediaInterval[] {
    if (this.#source.readyState !== "ended" || this.#trackRanges.length === 0 || this.#trackRanges.some((ranges) => ranges.length === 0)) return this.#ranges;
    const end = Math.max(...this.#trackRanges.map(timelineEnd));
    const extended = this.#trackRanges.map((ranges) => [...ranges.slice(0, -1), [ranges.at(-1)![0], end] as const]);
    return extended.slice(1).reduce(intersectTimelines, extended[0] ?? []);
  }
  get buffered(): MediaTimeRanges { return mediaRanges(this.ranges); }
  get mime(): string { return this.#mime; }
  get encrypted(): boolean { return this.#encryption !== undefined && this.#encryption.ids.length > 0; }
  get waitingForKey(): boolean { return this.encrypted && this.#fragments.length > 0 && !bufferResources.has(this); }
  get timestampOffset(): number { return this.#timestampOffset; }
  set timestampOffset(value: number) {
    const time = Number(value);
    if (!Number.isFinite(time)) throw new TypeError("Invalid timestamp offset");
    this.#requireIdle();
    this.#timestampOffset = time;
    this.#needsRandomAccess = new Set(this.#tracks.keys());
    if (this.#mode === "sequence") this.#sequenceStart = time;
  }
  get mode(): "segments" | "sequence" { return this.#mode; }
  set mode(value: "segments" | "sequence") {
    if (value !== "segments" && value !== "sequence") throw new TypeError("Invalid append mode");
    this.#requireIdle();
    if (value === "sequence" && this.#mode !== value) this.#sequenceStart = timelineEnd(this.#ranges);
    this.#mode = value;
  }
  get appendWindowStart(): number { return this.#appendWindowStart; }
  set appendWindowStart(value: number) {
    const time = Number(value);
    if (!Number.isFinite(time) || time < 0 || time >= this.#appendWindowEnd) throw new TypeError("Invalid append window start");
    this.#requireIdle(false);
    this.#appendWindowStart = time;
  }
  get appendWindowEnd(): number { return this.#appendWindowEnd; }
  set appendWindowEnd(value: number) {
    const time = Number(value);
    if (Number.isNaN(time) || time <= this.#appendWindowStart) throw new TypeError("Invalid append window end");
    this.#requireIdle(false);
    this.#appendWindowEnd = time;
  }

  #requireIdle(reopen = true): void {
    if (this.#updating || !this.#source.sourceBuffers.includes(this) || this.#source.readyState === "closed") {
      throw new DOMException("The source buffer is unavailable or updating", "InvalidStateError");
    }
    if (reopen) this.#source.reopen();
  }

  #process(run: (revision: number) => Promise<boolean>): void {
    const revision = ++this.#revision;
    this.#updating = true;
    queueMicrotask(() => signal(this, "updatestart"));
    void Promise.resolve().then(async () => {
      if (revision !== this.#revision) return;
      const changed = await run(revision);
      if (revision !== this.#revision) return;
      this.#updating = false;
      if (changed) this.#source.changed();
      this.refreshProtection();
      signal(this, "update");
      signal(this, "updateend");
    }).catch(() => {
      if (revision !== this.#revision) return;
      this.#updating = false;
      signal(this, "error");
      signal(this, "updateend");
    });
  }

  appendBuffer(data: ArrayBuffer | ArrayBufferView): void {
    const incoming = ArrayBuffer.isView(data) && types.isArrayBuffer(data.buffer)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : types.isArrayBuffer(data) ? new Uint8Array(data) : null;
    if (incoming === null) throw new TypeError("Expected a BufferSource");
    this.#requireIdle();
    if (this.#bytesHeld + this.#pending.byteLength + incoming.byteLength > MAX_BUFFER_BYTES) {
      throw new DOMException("The source buffer is full", "QuotaExceededError");
    }
    const prefix = this.#pending;
    const length = prefix.length + incoming.length;
    const shared = this.#initialization !== undefined && this.#mime.startsWith("video/") && this.#decoder.streamVideoParts !== undefined;
    const capacity = prefix.length ? Math.min(MAX_BUFFER_BYTES - this.#bytesHeld, Math.max(length, prefix.length * 2)) : length;
    const reusable = prefix.length > 0 && prefix.byteOffset === 0 && prefix.buffer.byteLength >= length &&
      prefix.buffer instanceof SharedArrayBuffer && shared;
    const bytes = reusable ? Buffer.from(prefix.buffer, 0, length) :
      shared ? Buffer.from(new SharedArrayBuffer(capacity), 0, length) : Buffer.allocUnsafeSlow(length);
    if (!reusable) bytes.set(prefix);
    bytes.set(incoming, prefix.length);
    const enqueued = process.env["SHIA_RENDER_TRACE"] === "1" ? performance.now() : undefined;
    this.#process((revision) => this.#append(bytes, revision, enqueued));
  }

  async #append(bytes: Buffer, revision: number, enqueued?: number): Promise<boolean> {
    const started = enqueued === undefined ? undefined : performance.now();
    let inspectionMs: number | undefined;
    let probeMs: number | undefined;
    const trace = (event: string, byteLength: number): void => {
      if (enqueued === undefined || started === undefined) return;
      console.error("[shia-media-append]", JSON.stringify({ event, kind: this.#mime.split("/", 1)[0], revision,
        inputBytes: bytes.byteLength, enqueued: performance.timeOrigin + enqueued,
        start: performance.timeOrigin + started, end: performance.timeOrigin + performance.now(),
        bytes: byteLength, inspectionMs, probeMs, bufferedEnd: timelineEnd(this.#ranges) }));
    };
    const boxes: MovieBox[] = [];
    for (const box of movieBoxes(bytes)) {
      if (boxes.length >= 16_384) throw new DOMException("Too many media boxes in one append", "QuotaExceededError");
      boxes.push(box);
    }
    const movie = boxes.find((box) => box.type === "moov");
    const tracks = movie === undefined ? this.#tracks : movieTracks(bytes, movie);
    const hasFragments = tracks.size > 0 && (this.#initialization !== undefined || movie !== undefined &&
      [...movieBoxes(bytes, movie.body, movie.end)].some((box) => box.type === "mvex"));
    if (!hasFragments) {
      const hasMedia = movie !== undefined && boxes.some((box) => box.type === "mdat");
      const probeStart = started === undefined || !hasMedia ? undefined : performance.now();
      const probe = hasMedia ? await this.#decoder.probe(bytes, this.#mime) : null;
      if (probeStart !== undefined) probeMs = performance.now() - probeStart;
      if (revision !== this.#revision) return false;
      if (hasMedia && probe === null) {
        trace("probe-failed", 0);
        throw new DOMException("The media payload could not be decoded", "EncodingError");
      }
      this.#pending = bytes;
      if (probe === null) return false;
      this.#ranges = mergeTimeline([[0, probe.durationSec]]);
      bufferResources.set(this, { bytes, mime: this.#mime, probe, decoder: this.#decoder });
      trace("append", bytes.byteLength);
      return true;
    }
    if (movie !== undefined && this.#initialization !== undefined && this.#fragments.length > 0 &&
      !this.#initialization.equals(bytes.subarray(0, movie.end))) throw new DOMException("The initialization segment changed", "EncodingError");
    const initialization = movie === undefined ? this.#initialization! : Buffer.from(bytes.subarray(0, movie.end));
    const firstInitialization = this.#initialization === undefined ||
      movie !== undefined && !this.#initialization.equals(initialization);
    const inspectionStart = started === undefined || !firstInitialization ? undefined : performance.now();
    const protection = firstInitialization ? await inspectMp4Encryption(initialization, null) : this.#encryption;
    if (inspectionStart !== undefined) inspectionMs = performance.now() - inspectionStart;
    if (protection != null && (!protection.supported || protection.ids.length > 0 && this.#decoder.forClearKey === undefined)) {
      throw new DOMException("Unsupported media fragment encryption", "EncodingError");
    }
    const appended: MediaFragment[] = [];
    const known = new Map<number, MediaFragment>();
    for (const fragment of this.#fragments) known.set(fragment.samples[0]!.start, fragment);
    const needsRandomAccess = movie === undefined ? new Set(this.#needsRandomAccess) : new Set(tracks.keys());
    let pendingAt = movie?.end ?? 0;
    let fragment: MovieBox | undefined;
    let segmentStart: number | undefined;
    let sequenceStart = this.#sequenceStart;
    let timestampOffset = this.#timestampOffset;
    for (const box of boxes) {
      if (box.start < pendingAt) continue;
      if ((box.type === "styp" || box.type === "sidx") && fragment === undefined) {
        segmentStart ??= box.start;
      } else if (box.type === "moof") {
        if (fragment !== undefined) throw new DOMException("A media fragment is missing its data box", "EncodingError");
        fragment = box;
        segmentStart ??= box.start;
      } else if (box.type === "mdat" && fragment !== undefined) {
        if (this.#mode === "sequence" && sequenceStart !== undefined) {
          const original = fragmentSamples(bytes, fragment, tracks, 0);
          if (original.length > 0) timestampOffset = sequenceStart - original.reduce((first, sample) => Math.min(first, sample.start), Infinity);
        }
        const start = segmentStart ?? fragment.start;
        const share = this.#mime.startsWith("video/") && this.#decoder.streamVideoParts !== undefined;
        const whole = start === 0 && box.end === bytes.length && bytes.buffer.byteLength === bytes.length &&
          (!share || bytes.buffer instanceof SharedArrayBuffer) && bytes.buffer !== this.#pending.buffer;
        const segment = whole ? bytes : share ? Buffer.from(new SharedArrayBuffer(box.end - start)) : Buffer.allocUnsafeSlow(box.end - start);
        if (!whole) segment.set(bytes.subarray(start, box.end));
        const head = { ...fragment, start: fragment.start - start, body: fragment.body - start, end: fragment.end - start };
        if (!shiftFragment(segment, head, tracks, timestampOffset) ||
          [...movieBoxes(segment, 0, head.start)].some((entry) => entry.type === "sidx" && !shiftSegmentIndex(segment, entry, timestampOffset))) {
          throw new DOMException("Unsupported fragment timestamp offset", "EncodingError");
        }
        const decoded = fragmentSamples(segment, head, tracks, 0);
        const samples = decoded.filter((sample) => {
          if (sample.start < this.#appendWindowStart || sample.end > this.#appendWindowEnd) {
            needsRandomAccess.add(sample.track);
            return false;
          }
          if (sample.sync) needsRandomAccess.delete(sample.track);
          return !needsRandomAccess.has(sample.track);
        });
        if (samples.length > 0) {
          const first = samples[0]!.start;
          const item = known.get(first);
          if (!item || item.samples.length !== samples.length || !item.bytes.equals(segment) ||
              samples.some((sample, i) => sample.start !== item.samples[i]!.start || sample.track !== item.samples[i]!.track)) {
            const independent = samples.length === decoded.length && samples[0]!.sync &&
              tracks.size === 1 && tracks.get(samples[0]!.track)?.type === "video" &&
              head.start === 0 && relocatableVideoFragment(segment, head);
            const next = mediaFragment(segment, samples, independent);
            appended.push(next);
            known.set(first, next);
          }
          if (this.#mode === "sequence") sequenceStart = samples.reduce((end, sample) => Math.max(end, sample.end), 0);
        }
        fragment = undefined;
        segmentStart = undefined;
      }
      if (segmentStart === undefined) pendingAt = box.end;
    }
    if (segmentStart !== undefined) pendingAt = segmentStart;
    let probe = firstInitialization ? undefined : this.#probe;
    const clear = protection == null || protection.ids.length === 0;
    if (revision !== this.#revision) return false;
    if (firstInitialization) {
      this.#probeHeader = clear && appended.length === 0 && tracks.size === 1 && initialization.length <= 256 * 1024 &&
        this.#decoder.forMediaSource !== undefined ? this.#decoder.probe(initialization, this.#mime).catch(() => null) : undefined;
    }
    if (probe === undefined && appended.length > 0 && clear) {
      const probeStart = started === undefined ? undefined : performance.now();
      if (this.#probeHeader !== undefined) {
        const header = await this.#probeHeader;
        if (revision !== this.#revision) return false;
        this.#probeHeader = undefined;
        const samples = appended[0]!.samples;
        const kind = tracks.get(samples[0]!.track)?.type;
        if (kind === "audio" && header?.audio && header.audio.sampleRate > 0 && header.audio.channels > 0 && !header.video) {
          probe = header;
        } else if (kind === "video" && header?.video && !header.audio && header.video.width > 0 && header.video.height > 0 &&
            samples.length > 1 && samples[0]!.sync) {
          let duration = 0;
          for (const sample of samples) duration += sample.end - sample.start;
          const frameRate = samples.length / duration;
          if (Number.isFinite(frameRate) && frameRate >= 1 && frameRate <= 240) {
            probe = { ...header, video: { ...header.video, frameRate } };
          }
        }
      }
      probe ??= await this.#decoder.probe(Buffer.concat([initialization, appended[0]!.bytes]), this.#mime) ?? undefined;
      if (probeStart !== undefined) probeMs = performance.now() - probeStart;
      if (probe === undefined) {
        trace("probe-failed", 0);
        throw new DOMException("The media fragment could not be decoded", "EncodingError");
      }
    }
    if (revision !== this.#revision) return false;
    this.#initialization = initialization;
    this.#encryption = protection ?? undefined;
    this.#tracks = tracks;
    this.#pending = pendingAt === bytes.length ? emptyBytes : pendingAt === 0 ? bytes : Buffer.from(bytes.subarray(pendingAt));
    this.#sequenceStart = sequenceStart;
    this.#timestampOffset = timestampOffset;
    this.#needsRandomAccess = needsRandomAccess;
    this.#probe = probe;
    if (appended.length === 0) {
      if (this.#fragments.length === 0) this.#bytesHeld = initialization.byteLength;
      if (firstInitialization && protection != null) this.#signalEncryption(protection);
      trace(firstInitialization ? "initialization" : "pending", 0);
      return false;
    }
    this.#fragments = [...this.#fragments, ...appended];
    this.#rebuild();
    if (started !== undefined) trace("append", appended.reduce((sum, fragment) => sum + fragment.bytes.byteLength, 0));
    if (firstInitialization && protection != null) this.#signalEncryption(protection);
    return true;
  }

  #rebuild(trim?: SourceResource["trim"]): void {
    const initialization = this.#initialization;
    const probe = this.#probe;
    if (initialization === undefined) return;
    const intervals = new Map<number, MediaInterval[]>();
    let end = 0;
    for (const fragment of this.#fragments) {
      end = Math.max(end, fragment.end);
      for (const [track, ranges] of fragment.ranges) {
        let accumulated = intervals.get(track);
        if (accumulated === undefined) { accumulated = []; intervals.set(track, accumulated); }
        for (const interval of ranges) accumulated.push(interval);
      }
    }
    const tracks = [...this.#tracks.entries()].filter(([, track]) => track.type !== "other");
    const ranges = tracks.map(([id]) => mergeTimeline(intervals.get(id) ?? []));
    this.#trackRanges = ranges;
    this.#ranges = ranges.slice(1).reduce(intersectTimelines, ranges[0] ?? []);
    this.#bytesHeld = initialization.byteLength + this.#fragments.reduce((length, fragment) => length + fragment.bytes.byteLength, 0);
    if (probe === undefined || this.encrypted && this.#licensedDecoder === undefined) {
      bufferResources.delete(this);
      return;
    }
    const fragments = this.#fragments;
    const parts = [initialization, ...fragments.map((fragment) => fragment.bytes)];
    const video = ranges[tracks.findIndex(([, track]) => track.type === "video")];
    const canSeek = video && !this.encrypted && this.#decoder.forMediaSource && fragments.length >= 3 && video.length === 1 &&
      fragments.every((fragment, i) => fragment.independent && (!i || fragments[i - 1]!.end <= fragment.samples[0]!.start + 1e-6)) &&
      ![...movieBoxes(initialization)].some(box => box.type === "sidx");
    const videoPartsFrom = (time: number): readonly Uint8Array[] => {
      let first = fragments.length - 1;
      while (first > 0 && fragments[first]!.samples[0]!.start > time) first--;
      return first < 2 ? parts : [initialization, ...parts.slice(first)];
    };
    let bytes: Buffer | undefined;
    bufferResources.set(this, { get bytes() { return bytes ??= Buffer.concat(parts); },
      releaseJoinedBytes() { bytes = undefined; },
      ...(trim && { trim }),
      ...(canSeek ? { videoPartsFrom } : {}),
      mime: this.#mime, probe: { ...probe, durationSec: end }, decoder: this.#licensedDecoder ?? this.#decoder,
      ...(video === undefined ? {} : { videoEnd: timelineEnd(video), videoRanges: video, videoParts: parts }), removalRevision: this.#removalRevision });
  }

  refreshProtection(): void {
    const ids = this.#encryption?.ids;
    if (ids === undefined || ids.length === 0 || this.#initialization === undefined) return;
    const offered = this.#resolveKey(ids);
    const unchanged = this.#license !== null && offered !== null && this.#license.equals(offered);
    if (unchanged && (bufferResources.has(this) || this.#licenseJob !== null)) return;
    this.#license?.fill(0);
    this.#license = null;
    this.#licensedDecoder = undefined;
    const revision = ++this.#licenseRevision;
    this.#licenseJob = null;
    if (bufferResources.delete(this)) {
      this.#probe = undefined;
      this.#removalRevision += 1;
      this.#source.changed();
    }
    const first = this.#fragments[0];
    if (offered === null || first === undefined) return;
    const key = Buffer.from(offered);
    const decoder = this.#decoder.forClearKey?.(key);
    if (decoder === undefined) { key.fill(0); return; }
    this.#license = key;
    const bytes = Buffer.concat([this.#initialization, first.bytes]);
    const pending = (async (): Promise<void> => {
      const probe = await decoder.probe(bytes, this.#mime);
      if (revision !== this.#licenseRevision || probe === null) return;
      const position = Math.max(0, ...[...first.ranges.values()].map((ranges) => ranges[0]?.[0] ?? 0));
      const [frame, audio] = await Promise.all([
        probe.video === undefined ? undefined : decoder.frameAt?.(bytes, position, probe),
        probe.audio === undefined ? undefined : decoder.decodeAudioWindow?.(bytes, position, 0.12, probe.audio),
      ]);
      if (revision !== this.#licenseRevision || frame === null || audio === null) return;
      this.#probe = probe;
      this.#licensedDecoder = decoder;
      this.#rebuild();
      this.#source.changed();
    })().catch(() => undefined).finally(() => {
      if (this.#licenseJob === pending) this.#licenseJob = null;
    });
    this.#licenseJob = pending;
  }

  remove(startValue: number, endValue: number): void {
    const start = Number(startValue);
    const end = Number(endValue);
    const duration = this.#source.duration;
    this.#requireIdle(false);
    if (!Number.isFinite(start) || start < 0 || start > duration || Number.isNaN(duration) || !(end > start)) {
      throw new TypeError("Invalid media removal range");
    }
    this.#source.reopen();
    this.#process(() => Promise.resolve(this.#removeSamples(start, end)));
  }

  #removeSamples(start: number, end: number): boolean {
    if (this.#initialization === undefined) {
      if (!this.#ranges.some(([from, to]) => from < end && to > start)) return false;
      this.#removalRevision += 1;
      this.#ranges = this.#ranges.flatMap(([from, to]): MediaInterval[] => to <= start || from >= end ? [[from, to]]
        : [...(from < start ? [[from, start] as const] : []), ...(to > end ? [[end, to] as const] : [])]);
      const resource = bufferResources.get(this);
      if (resource !== undefined) bufferResources.set(this, { ...resource, removalRevision: this.#removalRevision,
        trim: { from: new WeakRef(resource), through: end } });
      return true;
    }
    const removalEnds = new Map<number, number>();
    const removed = new Set<number>();
    for (const { samples } of this.#fragments) for (const sample of samples) {
      if (sample.start >= start && sample.start < end) removed.add(sample.track);
      if (sample.sync && sample.start >= end) removalEnds.set(sample.track, Math.min(removalEnds.get(sample.track) ?? Infinity, sample.start));
    }
    if (!removed.size) return false;
    this.#removalRevision += 1;
    const previous = bufferResources.get(this);
    let through = end;
    this.#fragments = this.#fragments.flatMap((fragment) => {
      const samples = fragment.samples.filter((sample) => {
        if (!removed.has(sample.track) || sample.start < start || sample.start >= (removalEnds.get(sample.track) ?? Infinity)) return true;
        through = Math.max(through, sample.end);
        return false;
      });
      return samples.length === 0 ? [] : [samples.length === fragment.samples.length ? fragment : mediaFragment(fragment.bytes, samples)];
    });
    this.#rebuild(previous && { from: new WeakRef(previous), through });
    return true;
  }

  abort(): void {
    if (!this.#source.sourceBuffers.includes(this) || this.#source.readyState !== "open") {
      throw new DOMException("The source buffer is closed", "InvalidStateError");
    }
    this.cancel();
    if (this.#initialization !== undefined) this.#pending = emptyBytes;
    this.#appendWindowStart = 0;
    this.#appendWindowEnd = Infinity;
    this.#needsRandomAccess = new Set(this.#tracks.keys());
  }

  cancel(): void {
    if (!this.#updating) return;
    this.#revision += 1;
    this.#updating = false;
    queueMicrotask(() => {
      signal(this, "abort");
      signal(this, "updateend");
    });
  }

  detach(): void {
    this.cancel();
    this.#pending = emptyBytes;
    this.#initialization = undefined;
    this.#probeHeader = undefined;
    this.#tracks = new Map();
    this.#ranges = [];
    this.#trackRanges = [];
    this.#fragments = [];
    this.#bytesHeld = 0;
    bufferResources.delete(this);
    this.#probe = undefined;
    this.#licenseRevision += 1;
    this.#license?.fill(0);
    this.#license = null;
    this.#licenseJob = null;
    this.#licensedDecoder = undefined;
    this.#encryption = undefined;
  }
}

export class MediaSourceHandle extends EventTarget {
  readonly #decoder: MediaDecoder | undefined;
  readonly #buffers: MediaSourceBuffer[] = [];
  #binding: MediaSourceBinding | null = null;
  #readyState: "closed" | "open" | "ended" = "closed";
  #duration = NaN;
  #buffered: readonly MediaInterval[] | undefined;

  constructor(decoder: MediaDecoder | undefined) {
    super();
    this.#decoder = decoder;
  }

  get readyState(): "closed" | "open" | "ended" { return this.#readyState; }
  get sourceBuffers(): readonly MediaSourceBuffer[] { return this.#buffers.slice(); }
  get activeSourceBuffers(): readonly MediaSourceBuffer[] { return this.sourceBuffers; }
  get encrypted(): boolean { return this.#buffers.some((buffer) => buffer.encrypted); }
  get waitingForKey(): boolean { return this.#buffers.some((buffer) => buffer.waitingForKey); }
  get bufferedRanges(): readonly MediaInterval[] {
    return this.#buffered ??= this.#intersectBuffers();
  }
  #intersectBuffers(): readonly MediaInterval[] {
    if (this.#buffers.length === 0) return [];
    const ranges = this.#buffers.map((buffer) => [...buffer.ranges]);
    if (ranges.some((track) => track.length === 0)) return [];
    if (this.#readyState === "ended") {
      const end = Math.max(...ranges.map(timelineEnd));
      for (const list of ranges) list[list.length - 1] = [list.at(-1)![0], end];
    }
    return ranges.slice(1).reduce(intersectTimelines, ranges[0]!);
  }
  get duration(): number { return this.#duration; }
  set duration(value: number) {
    const duration = Number(value);
    if (Number.isNaN(duration) || duration < 0) throw new TypeError("Invalid media duration");
    this.#requireOpen();
    const pastEnd = Math.max(0, ...this.#buffers.map((buffer) => timelineEnd(buffer.ranges)));
    if (duration < pastEnd) throw new DOMException("Duration is below the highest buffered end time", "InvalidStateError");
    if (duration === this.#duration) return;
    this.#duration = duration;
    this.changed();
  }

  #requireOpen(): void {
    if (this.#readyState !== "open" || this.#buffers.some((buffer) => buffer.updating)) {
      throw new DOMException("The media source is closed or updating", "InvalidStateError");
    }
  }

  attach(binding: MediaSourceBinding): boolean {
    if (this.#readyState !== "closed") return false;
    this.#binding = binding;
    this.reopen();
    return true;
  }

  reopen(): void {
    if (this.#readyState === "open") return;
    this.#buffered = undefined;
    this.#readyState = "open";
    queueMicrotask(() => signal(this, "sourceopen"));
  }

  detach(): void {
    if (this.#readyState === "closed") return;
    this.#buffered = undefined;
    this.#readyState = "closed";
    this.#binding = null;
    for (const buffer of this.#buffers.splice(0)) buffer.detach();
    this.#duration = NaN;
    this.failure = undefined;
    queueMicrotask(() => signal(this, "sourceclose"));
  }

  changed(): void {
    this.#buffered = undefined;
    if (this.#readyState === "open" && this.#buffers.some((buffer) => bufferResources.has(buffer) || buffer.ranges.length > 0)) {
      this.#duration = Number.isNaN(this.#duration) ? Infinity : Math.max(this.#duration, ...this.#buffers.map((buffer) => timelineEnd(buffer.ranges)));
    }
    this.#binding?.changed();
  }

  refreshLicenses(): void {
    for (const buffer of this.#buffers) buffer.refreshProtection();
  }

  addSourceBuffer(type: string): MediaSourceBuffer {
    if (this.#readyState !== "open") throw new DOMException("The media source is closed", "InvalidStateError");
    const mime = String(type);
    if (!mime.trim()) throw new TypeError("A media type is required");
    if (this.#decoder === undefined || !supportedType(mime, this.#decoder)) {
      throw new DOMException("Unsupported source buffer type", "NotSupportedError");
    }
    if (this.#buffers.length >= 2) throw new DOMException("Too many source buffers", "QuotaExceededError");
    const buffer = new MediaSourceBuffer(this, this.#decoder, mime,
      (ids) => this.#binding?.keyFor(ids) ?? null, (info) => this.#binding?.encrypted(info));
    this.#buffered = undefined;
    this.#buffers.push(buffer);
    return buffer;
  }

  removeSourceBuffer(buffer: MediaSourceBuffer): void {
    const index = this.#buffers.indexOf(buffer);
    if (index < 0) throw new DOMException("Source buffer not found", "NotFoundError");
    this.#buffered = undefined;
    this.#buffers.splice(index, 1);
    buffer.detach();
    this.changed();
  }

  endOfStream(error?: string): void {
    this.#requireOpen();
    if (error !== undefined && error !== "network" && error !== "decode") throw new TypeError("Invalid end-of-stream error");
    this.#buffered = undefined;
    this.#readyState = "ended";
    this.failure = error;
    const ends = this.#buffers.map((buffer) => bufferResources.get(buffer)?.probe.durationSec ?? timelineEnd(buffer.ranges)).filter(Number.isFinite);
    if (error === undefined && ends.length > 0) this.#duration = Math.max(...ends);
    this.changed();
    queueMicrotask(() => signal(this, "sourceended"));
  }

  failure: string | undefined;
}

const mp4Codecs: readonly [RegExp, string, "video" | "audio"][] = [
  [/^avc[13]\.[a-f0-9]{6}$/, "h264", "video"],
  [/^(?:hev1|hvc1)\.[a-z0-9.-]+$/, "hevc", "video"],
  [/^vp09\.\d{2}\.\d{2}\.\d{2}(?:\.\d{2}){0,5}$/, "vp9", "video"],
  [/^av01\.[0-2]\.\d{2}[mh]\.\d{2}(?:\.\d+){0,6}$/, "av1", "video"],
  [/^mp4a\.40\.(?:2|5|29)$/, "aac", "audio"],
  [/^opus$/, "opus", "audio"],
];

function supportedType(type: string, decoder: MediaDecoder): boolean {
  const [mime, params] = type.toLowerCase().split(";", 2);
  const container = mime?.trim();
  if (container !== "video/mp4" && container !== "audio/mp4") return false;
  if (params === undefined) return true;
  const codecs = /^\s*codecs\s*=\s*(?:"([^"]+)"|([^"\s]+))\s*$/.exec(params);
  return codecs !== null && (codecs[1] ?? codecs[2]!).split(",").every((codec) => {
    const match = mp4Codecs.find(([pattern]) => pattern.test(codec.trim()));
    return match !== undefined && (container === "video/mp4" || match[2] === "audio") &&
      (decoder.supportsCodec?.(match[1]) ?? (match[1] === "h264" || match[1] === "aac"));
  });
}

export function createMediaSourceApi(pageUrl: () => string, source: MediaDecoder | undefined | (() => MediaDecoder | undefined)): MediaSourceApi {
  const resolveDecoder = typeof source === "function" ? source : () => source;
  const objects = new Map<string, MediaSourceHandle>();
  class MediaSource extends MediaSourceHandle {
    constructor() { super(resolveDecoder()); }
    static isTypeSupported(mime: string): boolean {
      const decoder = resolveDecoder();
      return decoder !== undefined && supportedType(String(mime), decoder);
    }
  }
  class DocumentURL extends URL {
    static override createObjectURL(object: Blob | MediaSource): string {
      if (!(object instanceof MediaSource)) return globalObjectUrls.createObjectURL(object);
      const origin = new URL(pageUrl()).origin;
      const url = `blob:${origin}/${randomUUID()}`;
      objects.set(url, object);
      return url;
    }
    static override revokeObjectURL(url: string): void {
      if (!objects.delete(url)) globalObjectUrls.revokeObjectURL(url);
    }
  }
  return {
    globals: { MediaSource, SourceBuffer: MediaSourceBuffer, URL: DocumentURL },
    resolve: (url: string) => objects.get(url),
    dispose: () => objects.clear(),
  };
}
