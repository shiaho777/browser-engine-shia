import type { AudioPlayback, AudioReply } from "@browser-engine/ipc";

import type { FrameInfo, TabInfo } from "./shell-protocol.js";

const configurePacket = 5;
const pcmPacket = 6;
const removePacket = 7;
const pollPacket = 8;
const finishPacket = 21;
const empty = new Uint8Array();
const initialQueueSeconds = 0.35;
const steadyQueueSeconds = 1.25;
const pollInterval = 50;
const requestLimit = 4;
const maxPacketBytes = 1024 * 1024;
const prefetchLimit = 2 * 1024 * 1024;

type Send = (kind: number, bytes: Uint8Array, rate?: number, channels?: number, token?: number) => void;
type RecordEvent = (event: string, fields: Record<string, unknown>) => void;
type ReadPcm = (tab: number, key: string, start: number, revision: number) => Promise<AudioReply>;

interface Pcm {
  readonly bytes: Uint8Array;
  readonly rate: number;
  readonly channels: number;
  readonly frames: number;
}

interface Track {
  readonly identity: string;
  readonly id: number;
  readonly tab: number;
  readonly url: string;
  readonly windows: Map<number, Pcm>;
  readonly fetching: Set<number>;
  readonly retryAt: Map<number, number>;
  playback: AudioPlayback;
  rate: number;
  channels: number;
  volume: number;
  first: number;
  sent: number;
  consumed: number;
  reportedAt: number;
  advancedAt: number;
  presented: number;
  queued: number;
  shortReads: number;
  failed: boolean;
  finishedInput: boolean;
}

function pcmOf(reply: AudioReply): Pcm | null {
  const { samples, sampleRate, channels } = reply;
  if (samples === null || !Number.isInteger(sampleRate) || sampleRate < 1 || sampleRate > 384000
      || !Number.isInteger(channels) || channels < 1 || channels > 8) return null;
  const frames = samples.byteLength / (channels * Float32Array.BYTES_PER_ELEMENT);
  if (!Number.isInteger(frames) || frames < 1 || frames > sampleRate) return null;
  return { bytes: samples, rate: sampleRate, channels, frames };
}

export class NativeAudio {
  readonly #tracks = new Map<string, Track>();
  readonly #ids = new Map<number, Track>();
  #nextId = 1;
  #requests = 0;
  #timer: ReturnType<typeof setInterval> | null = null;
  #deviceReady = false;
  #deviceRetryAt = 0;
  #outputQueueSeconds = 0;
  #outputLatencySeconds = 0;
  #pollPending = false;
  #pollToken = 0;
  #sentAt = 0;
  #clock?: { readonly offset: number; readonly error: number; readonly at: number } | undefined;
  #closed = false;

  constructor(private readonly send: Send, private readonly readPcm: ReadPcm, private readonly record: RecordEvent) {}

  update(
    tabs: readonly TabInfo[],
    frames: ReadonlyMap<number, FrameInfo>,
    playbackOf?: (tab: number) => readonly AudioPlayback[] | undefined,
  ): void {
    if (this.#closed) return;
    const keep = new Set<string>();
    for (const tab of tabs) {
      const frame = frames.get(tab.id);
      if (tab.crashed || tab.loading || frame?.url !== tab.url) continue;
      for (const playback of playbackOf?.(tab.id) ?? frame.audio) {
        const identity = tab.id + ":" + playback.key;
        const previous = this.#tracks.get(identity);
        const current = previous !== undefined && previous.url === frame.url && previous.playback.revision === playback.revision
          && previous.playback.rate === playback.rate;
        if (current && !previous.failed && previous.finishedInput && playback.volume > 0 &&
            (playback.streamEnd === "reached" || playback.playing && playback.time >= playback.bufferedEnd)) {
          keep.add(identity);
          previous.playback = playback;
          continue;
        }
        if (!playback.playing || !(playback.volume > 0 && playback.volume <= 1)
            || !(playback.rate >= 0.01 && playback.rate <= 100)
            || !(playback.time >= 0 && playback.time < playback.bufferedEnd)) continue;
        keep.add(identity);
        if (current) {
          previous.playback = playback;
          continue;
        }
        if (previous !== undefined) this.#remove(previous);
        this.#start(identity, tab.id, frame.url, playback);
      }
    }
    for (const track of this.#tracks.values()) if (!keep.has(track.identity)) this.#remove(track);
    this.#pump();
    this.#updateTimer();
  }

  position(tab: number, key: string, revision: number): { mediaTime: number; reported: boolean } | undefined {
    const track = this.#tracks.get(tab + ":" + key);
    if (track === undefined || track.failed || track.playback.revision !== revision) return undefined;
    if (track.reportedAt === 0) {
      return { mediaTime: track.rate === 0 ? track.playback.time : track.first / track.rate, reported: false };
    }
    const outputDelay = this.#outputQueueSeconds + this.#outputLatencySeconds;
    if (outputDelay > 0) {
      const elapsed = (performance.now() - track.advancedAt) / 1000;
      const sourceFramesPerSecond = track.rate * track.playback.rate;
      const prediction = track.consumed + (elapsed - outputDelay) * sourceFramesPerSecond;
      track.presented = Math.max(track.presented, Math.min(track.consumed, prediction));
      return { mediaTime: (track.first + track.presented) / track.rate, reported: true };
    }
    const elapsed = (performance.now() - track.reportedAt) / 1000;
    const advance = Math.min(track.queued, elapsed * track.playback.rate * track.rate);
    return { mediaTime: (track.first + track.consumed + advance) / track.rate, reported: true };
  }

  line(verb: string, parts: readonly string[]): boolean {
    switch (verb) {
      case "audio-state": {
        const id = Number(parts[0]);
        const submitted = Number(parts[1]);
        const queued = Number(parts[2]);
        const shortReads = Number(parts[3]);
        const mixAgeUs = Number(parts[4] ?? 0);
        const sdlTicksNS = parts[5];
        if (parts[6] !== undefined && Number(parts[6]) !== this.#pollToken) return true;
        const track = this.#ids.get(id);
        if (track === undefined || track.failed || track.rate <= 0 || !Number.isSafeInteger(submitted)
            || !Number.isSafeInteger(queued) || queued < 0 || submitted < queued) return true;
        const consumed = Math.max(track.consumed, Math.min(track.sent, submitted - queued));
        const received = performance.now();
        const ticks = Number(sdlTicksNS) / 1e6;
        const estimate = this.#clock && Number.isFinite(ticks) ? ticks + this.#clock.offset : received;
        track.reportedAt = Math.max(track.reportedAt, this.#sentAt, Math.min(estimate, received));
        if (track.advancedAt === 0 || consumed > track.consumed) {
          track.advancedAt = track.reportedAt - (Number.isFinite(mixAgeUs) && mixAgeUs >= 0 ? mixAgeUs / 1000 : 0);
        }
        track.consumed = consumed;
        track.queued = queued;
        if (Number.isSafeInteger(shortReads) && shortReads > track.shortReads) {
          this.record("audio-short-read", {
            id, tab: track.tab, count: shortReads - track.shortReads, queued, submitted, sdlTicksNS,
            fetching: track.fetching.size, readyWindows: track.windows.size,
            availableSeconds: track.playback.bufferedEnd - (track.first + track.sent) / track.rate,
          });
          track.shortReads = shortReads;
        }
        this.record(verb, { id, tab: track.tab, key: track.playback.key, revision: track.playback.revision,
          sdlTicksNS, reportTimeMs: track.reportedAt, deliveryMs: received - track.reportedAt,
          rate: track.rate, submitted, queued, shortReads, mixAgeUs, consumed: track.consumed,
          mediaTime: (track.first + track.consumed) / track.rate });
        if (track.finishedInput && track.playback.streamEnd === "reached" && queued === 0 &&
            track.reportedAt - track.advancedAt >= (this.#outputQueueSeconds + this.#outputLatencySeconds) * 1000) {
          this.record("audio-drained", { id, tab: track.tab, submitted, consumed });
          this.#remove(track);
          this.#updateTimer();
        } else {
          this.#fill(track);
        }
        return true;
      }
      case "audio-queue-depth": {
        const frames = Number(parts[0]);
        const rate = Number(parts[1]);
        if (!Number.isSafeInteger(frames) || frames < 0 || !Number.isSafeInteger(rate) || rate <= 0) return true;
        this.#outputQueueSeconds = frames / rate;
        this.record(verb, { frames, rate, seconds: this.#outputQueueSeconds });
        return true;
      }
      case "audio-device-latency": {
        const seconds = Number(parts[0]);
        if (Number.isFinite(seconds) && seconds >= 0) {
          this.#outputLatencySeconds = seconds;
          this.record(verb, { seconds });
        }
        return true;
      }
      case "audio-device": {
        const [driver, rate, channels, period, initUs, openUs, ...name] = parts;
        this.record(verb, { driver, rate: Number(rate), channels: Number(channels), period: Number(period),
          initUs: Number(initUs), openUs: Number(openUs), name: name.join(" ") });
        this.#deviceReady = true;
        this.#pollPending = false;
        this.#pump();
        return true;
      }
      case "audio-idle":
        this.record(verb, { sdlTicksNS: parts[0] });
        return true;
      case "audio-output": {
        if (parts[6] !== undefined && Number(parts[6]) !== this.#pollToken) return true;
        const now = performance.now();
        const ticks = Number(parts[5]) / 1e6;
        if (this.#pollPending && parts[6] !== undefined && Number.isFinite(ticks)) {
          const error = (now - this.#sentAt) / 2;
          if (!this.#clock || now - this.#clock.at > 5000 || this.#clock.error > error) {
            const offset = this.#sentAt + error - ticks;
            this.#clock = { offset, error, at: now };
            this.record("audio-clock", { sdlTicksNS: parts[5], offsetMs: offset, uncertaintyMs: error,
              timeOriginMs: performance.timeOrigin, sentMs: this.#sentAt, receivedMs: now });
          }
        }
        this.#pollPending = false;
        const [blocks, nonSilentBlocks, frames, peak, maxIntervalUs, sdlTicksNS] = parts;
        this.record(verb, { blocks: Number(blocks), nonSilentBlocks: Number(nonSilentBlocks), frames: Number(frames),
          peak: Number(peak) / 1_000_000, maxIntervalUs: Number(maxIntervalUs), sdlTicksNS });
        return true;
      }
      case "audio-error": {
        const id = Number(parts[0]);
        this.record(verb, { id, error: parts.slice(1).join(" ") });
        if (id === 0) {
          this.#deviceReady = false;
          this.#outputQueueSeconds = 0;
          this.#outputLatencySeconds = 0;
          this.#clock = undefined;
          for (const current of [...this.#tracks.values()]) {
            if (current.rate === 0) continue;
            const time = Math.max(current.playback.time, (current.first + current.consumed) / current.rate);
            this.#remove(current);
            if (time >= current.playback.bufferedEnd) continue;
            this.#start(current.identity, current.tab, current.url, { ...current.playback, time });
          }
          this.#pollPending = false;
          this.#deviceRetryAt = performance.now() + 1000;
          this.#updateTimer();
        } else {
          const track = this.#ids.get(id);
          if (track !== undefined) track.failed = true;
          this.#updateTimer();
        }
        return true;
      }
      default:
        return false;
    }
  }

  close(): void {
    this.#closed = true;
    for (const track of this.#tracks.values()) this.#remove(track);
    this.#updateTimer();
  }

  #start(identity: string, tab: number, url: string, playback: AudioPlayback): void {
    const track: Track = {
      identity, id: this.#nextId++, tab, url, playback,
      windows: new Map(), fetching: new Set(), retryAt: new Map(),
      rate: 0, channels: 0, volume: 0, first: 0, sent: 0, consumed: 0,
      reportedAt: 0, advancedAt: 0, presented: 0, queued: 0, shortReads: 0, failed: false, finishedInput: false,
    };
    this.#tracks.set(identity, track);
    this.#ids.set(track.id, track);
  }

  #remove(track: Track): void {
    this.#tracks.delete(track.identity);
    this.#ids.delete(track.id);
    this.#requests -= track.fetching.size;
    track.fetching.clear();
    track.windows.clear();
    track.retryAt.clear();
    if (track.volume !== 0) {
      this.send(removePacket, empty, 0, 0, track.id);
      this.record("audio-remove", { id: track.id, tab: track.tab, sent: track.sent, consumed: track.consumed });
    }
  }

  #updateTimer(): void {
    if (Array.from(this.#tracks.values()).some((track) => !track.failed)) {
      this.#timer ??= setInterval(() => {
        const canPoll = this.#deviceReady
          ? Array.from(this.#tracks.values()).some((track) => track.volume !== 0 && !track.failed)
          : performance.now() >= this.#deviceRetryAt;
        const now = performance.now();
        if (this.#pollPending && now - this.#sentAt >= 1000) {
          this.record("audio-poll-timeout", { token: this.#pollToken, elapsedMs: now - this.#sentAt });
          this.#pollPending = false;
          this.#clock = undefined;
        }
        if (!this.#pollPending && canPoll) {
          this.#pollPending = true;
          this.#sentAt = now;
          this.#pollToken = (this.#pollToken + 1) >>> 0;
          this.send(pollPacket, empty, 0, 0, this.#pollToken);
        }
        this.#pump();
      }, pollInterval);
    } else if (this.#timer !== null) {
      clearInterval(this.#timer);
      this.#timer = null;
      this.#pollPending = false;
    }
  }

  #pump(): void {
    for (const track of this.#tracks.values()) if (!track.failed) this.#fill(track);
  }

  #configure(track: Track): void {
    const parameters = Buffer.alloc(8);
    parameters.writeFloatLE(track.playback.rate, 0);
    parameters.writeFloatLE(track.playback.volume, 4);
    this.send(configurePacket, parameters, track.rate, track.channels, track.id);
    track.volume = track.playback.volume;
  }

  #request(track: Track, second: number): void {
    if (this.#requests >= requestLimit || track.fetching.has(second) || (track.retryAt.get(second) ?? 0) > performance.now()) return;
    this.#requests++;
    track.fetching.add(second);
    const requestedAt = performance.now();
    void this.readPcm(track.tab, track.playback.key, second, track.playback.revision).then(pcmOf).then((pcm) => {
      if (this.#ids.get(track.id) !== track || track.failed) return;
      if (pcm !== null) track.windows.set(second, pcm);
      this.record("audio-window", { id: track.id, second, frames: pcm?.frames ?? 0, durationMs: performance.now() - requestedAt,
        shared: pcm?.bytes.buffer instanceof SharedArrayBuffer });
      track.retryAt.set(second, performance.now() + 150);
    }).catch((error: unknown) => {
      if (this.#ids.get(track.id) !== track) return;
      track.retryAt.set(second, performance.now() + 150);
      this.record("audio-read-error", { id: track.id, second, error: String(error) });
    }).finally(() => {
      if (track.fetching.delete(second)) this.#requests--;
      if (this.#ids.get(track.id) === track && !track.failed) this.#fill(track);
    });
  }

  #fill(track: Track): void {
    if (track.rate === 0) {
      const second = Math.floor(track.playback.time);
      const pcm = track.windows.get(second);
      if (pcm === undefined || track.playback.time - second >= pcm.frames / pcm.rate) {
        this.#request(track, second);
        return;
      }
      if (!this.#deviceReady) {
        for (const cached of track.windows.keys()) if (cached < second) track.windows.delete(cached);
        for (const cached of track.retryAt.keys()) if (cached < second) track.retryAt.delete(cached);
        const ahead = this.#lead(pcm.rate, pcm.channels);
        for (let next = second + 1; next <= second + ahead && next < track.playback.bufferedEnd; next++) {
          if (!track.windows.has(next)) this.#request(track, next);
        }
        return;
      }
      track.rate = pcm.rate;
      track.channels = pcm.channels;
      track.first = Math.floor(track.playback.time * pcm.rate);
    }
    if (track.volume !== track.playback.volume) this.#configure(track);
    if (track.finishedInput) return;
    const stride = track.channels * Float32Array.BYTES_PER_ELEMENT;
    const seconds = track.reportedAt === 0 ? initialQueueSeconds : steadyQueueSeconds;
    const target = Math.min(Math.floor(prefetchLimit / stride), Math.ceil(track.rate * track.playback.rate * seconds));
    const buffered = Math.round(track.playback.bufferedEnd * track.rate);
    while (track.sent - track.consumed < target && track.first + track.sent < buffered) {
      const position = track.first + track.sent;
      const second = Math.floor(position / track.rate);
      const offset = position % track.rate;
      const pcm = track.windows.get(second);
      if (pcm === undefined || offset >= pcm.frames) {
        this.#request(track, second);
        break;
      }
      if (pcm.rate !== track.rate || pcm.channels !== track.channels) {
        this.record("audio-format-change", { id: track.id, second, rate: pcm.rate, channels: pcm.channels });
        this.send(removePacket, empty, 0, 0, track.id);
        track.failed = true;
        this.#updateTimer();
        return;
      }
      const frames = Math.min(target - track.sent + track.consumed, buffered - position,
        pcm.frames - offset, Math.floor(maxPacketBytes / stride));
      this.send(pcmPacket, pcm.bytes.subarray(offset * stride, (offset + frames) * stride), 0, 0, track.id);
      track.sent += frames;
    }
    if (track.first + track.sent >= buffered && track.playback.streamEnd !== "unconfirmed") {
      track.finishedInput = true;
      this.send(finishPacket, empty, 0, 0, track.id);
      this.record("audio-finish-input", { id: track.id, tab: track.tab, sent: track.sent });
      return;
    }
    const next = Math.floor((track.first + track.sent) / track.rate);
    for (const second of track.windows.keys()) if (second < next) track.windows.delete(second);
    for (const second of track.retryAt.keys()) if (second < next) track.retryAt.delete(second);
    const ahead = this.#lead(track.rate, track.channels);
    for (let second = next; second <= next + ahead && second * track.rate < buffered; second++) {
      const pcm = track.windows.get(second);
      if (pcm === undefined || pcm.frames < Math.min(track.rate, buffered - second * track.rate)) {
        this.#request(track, second);
      }
    }
  }

  #lead(rate: number, channels: number): number {
    return Math.max(0, Math.min(4, Math.floor(prefetchLimit / (rate * channels * Float32Array.BYTES_PER_ELEMENT)) - 1));
  }
}
