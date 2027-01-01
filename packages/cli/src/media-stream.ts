import { randomUUID } from "node:crypto";
import { coerceGuestString, DOMException, Event, EventTarget, type EventInit } from "@browser-engine/guest";
import type { DecodedImage } from "@browser-engine/ir";
import type { AudioPlayback, DecodedAudio } from "./media.js";

type Handler = ((event: Event) => void) | null;
type TrackKind = "audio" | "video";
type TrackSettings = Readonly<Record<string, number>>;
const token = Symbol();

export type CaptureFeed = {
  readonly kind: "audio";
  readonly identity: string | number;
  playback(): AudioPlayback | null;
  pcm(start: number): Promise<DecodedAudio | null>;
  settings(): TrackSettings;
} | {
  readonly kind: "video";
  readonly identity: string | number;
  frame(): DecodedImage | null;
  settings(): TrackSettings;
};

interface TrackSource {
  readonly feed: CaptureFeed;
  readonly tracks: Set<WeakRef<MediaStreamTrack>>;
  ended: boolean;
  muted: boolean;
}

const trackState = new WeakMap<MediaStreamTrack, { readonly source: TrackSource; readonly observers: Set<() => void>; stopped: boolean }>();
const streamState = new WeakMap<MediaStream, { readonly observers: Set<() => void>; readonly tracks: Map<MediaStreamTrack, () => void> }>();

function dispatch(target: EventTarget, event: Event, handler: Handler): void {
  event._setTrusted(true);
  target.dispatchEvent(event);
  try { handler?.call(target, event); } catch { return; }
}

function notifyTrack(track: MediaStreamTrack, state: NonNullable<ReturnType<typeof trackState.get>>, type?: "mute" | "unmute" | "ended"): void {
  if (type !== undefined) dispatch(track, new Event(type), track[`on${type}`]);
  for (const observer of [...state.observers]) observer();
}

export class MediaStreamTrack extends EventTarget {
  readonly #id = randomUUID();
  readonly #source: TrackSource;
  #enabled = true;
  #hint = "";
  #constraints: Readonly<Record<string, unknown>> = {};
  onmute: Handler = null;
  onunmute: Handler = null;
  onended: Handler = null;

  constructor(key: symbol, source: TrackSource) {
    super();
    if (key !== token) throw new TypeError("Illegal constructor");
    this.#source = source;
    source.tracks.add(new WeakRef(this));
    trackState.set(this, { source, observers: new Set(), stopped: false });
  }

  get id(): string { return this.#id; }
  get kind(): TrackKind { return this.#source.feed.kind; }
  get label(): string { return this.kind === "video" ? "Captured video" : "Captured audio"; }
  get enabled(): boolean { return this.#enabled; }
  set enabled(value: boolean) {
    const enabled = Boolean(value);
    if (enabled === this.#enabled) return;
    this.#enabled = enabled;
    notifyTrack(this, trackState.get(this)!);
  }
  get muted(): boolean { return this.#source.muted; }
  get readyState(): "live" | "ended" { return this.#source.ended || trackState.get(this)!.stopped ? "ended" : "live"; }
  get contentHint(): string { return this.#hint; }
  set contentHint(value: string) {
    const hint = coerceGuestString(value);
    if ((this.kind === "video" ? ["", "motion", "detail", "text"] : ["", "speech", "speech-recognition", "music"]).includes(hint)) this.#hint = hint;
  }

  clone(): MediaStreamTrack {
    const copy = new MediaStreamTrack(token, this.#source);
    copy.#enabled = this.#enabled;
    copy.#hint = this.#hint;
    copy.#constraints = this.#constraints;
    if (this.readyState === "ended") trackState.get(copy)!.stopped = true;
    return copy;
  }

  stop(): void {
    const state = trackState.get(this)!;
    if (this.readyState === "ended") return;
    state.stopped = true;
    notifyTrack(this, state);
  }

  getSettings(): TrackSettings { return { ...this.#source.feed.settings() }; }
  getCapabilities(): Readonly<Record<string, { min: number; max: number }>> {
    return Object.fromEntries(Object.entries(this.getSettings()).map(([name, value]) => [name, { min: value, max: value }]));
  }
  getConstraints(): Readonly<Record<string, unknown>> { return structuredClone(this.#constraints); }
  applyConstraints(constraints: Record<string, unknown> = {}): Promise<void> {
    return Promise.resolve().then(() => {
      const settings = this.#source.feed.settings();
      const accepted: Record<string, unknown> = {};
      for (const [name, value] of Object.entries(constraints)) {
        if (settings[name] === undefined) continue;
        if (typeof value === "number") accepted[name] = value;
        else if (typeof value === "object" && value !== null) {
          const range = value as Record<string, unknown>;
          const current = settings[name];
          if ((typeof range["exact"] === "number" && range["exact"] !== current) ||
            (typeof range["min"] === "number" && range["min"] > current) ||
            (typeof range["max"] === "number" && range["max"] < current)) {
            throw Object.assign(new DOMException("The captured track has fixed settings", "OverconstrainedError"), { constraint: name });
          }
          accepted[name] = Object.fromEntries(Object.entries(range).filter(([property, bound]) =>
            ["exact", "ideal", "min", "max"].includes(property) && typeof bound === "number"));
        }
      }
      this.#constraints = accepted;
    });
  }
}

export class MediaStreamTrackEvent extends Event {
  readonly track: MediaStreamTrack;
  constructor(type: string, init: EventInit & { readonly track: MediaStreamTrack }) {
    super(type, init);
    if (!trackState.has(init?.track)) throw new TypeError("Expected a MediaStreamTrack");
    this.track = init.track;
  }
}

function streamChanged(stream: MediaStream): void {
  for (const observer of [...streamState.get(stream)!.observers]) observer();
}

export class MediaStream extends EventTarget {
  readonly #id = randomUUID();
  onaddtrack: Handler = null;
  onremovetrack: Handler = null;

  constructor(input: MediaStream | Iterable<MediaStreamTrack> = []) {
    super();
    streamState.set(this, { observers: new Set(), tracks: new Map() });
    const tracks = streamState.has(input as MediaStream) ? (input as MediaStream).getTracks() : input as Iterable<MediaStreamTrack>;
    for (const track of tracks) this.#add(track);
  }

  #add(track: MediaStreamTrack): boolean {
    const state = trackState.get(track);
    if (state === undefined) throw new TypeError("Expected a MediaStreamTrack");
    const tracks = streamState.get(this)!.tracks;
    if (tracks.has(track)) return false;
    const stream = new WeakRef(this);
    const observe = (): void => {
      const owner = stream.deref();
      if (owner === undefined) state.observers.delete(observe);
      else streamChanged(owner);
    };
    state.observers.add(observe);
    tracks.set(track, () => state.observers.delete(observe));
    return true;
  }

  get id(): string { return this.#id; }
  get active(): boolean { return this.getTracks().some((track) => track.readyState === "live"); }
  getTracks(): MediaStreamTrack[] { return [...streamState.get(this)!.tracks.keys()]; }
  getAudioTracks(): MediaStreamTrack[] { return this.getTracks().filter((track) => track.kind === "audio"); }
  getVideoTracks(): MediaStreamTrack[] { return this.getTracks().filter((track) => track.kind === "video"); }
  getTrackById(id: string): MediaStreamTrack | null { return this.getTracks().find((track) => track.id === coerceGuestString(id)) ?? null; }
  addTrack(track: MediaStreamTrack): void { if (this.#add(track)) streamChanged(this); }
  removeTrack(track: MediaStreamTrack): void {
    if (!trackState.has(track)) throw new TypeError("Expected a MediaStreamTrack");
    const tracks = streamState.get(this)!.tracks;
    tracks.get(track)?.();
    if (tracks.delete(track)) streamChanged(this);
  }
  clone(): MediaStream { return new MediaStream(this.getTracks().map((track) => track.clone())); }
}

export const isMediaStream = (value: unknown): value is MediaStream => typeof value === "object" && value !== null && streamState.has(value as MediaStream);

export function observeMediaStream(stream: MediaStream, callback: () => void): () => void {
  const observers = streamState.get(stream)!.observers;
  observers.add(callback);
  return () => { observers.delete(callback); };
}

export function captureFeed(track: MediaStreamTrack): CaptureFeed | null {
  return track.readyState === "live" && track.enabled && !track.muted ? trackState.get(track)!.source.feed : null;
}

function changeSource(source: TrackSource, muted: boolean, ended = false): void {
  if (source.ended || (!ended && source.muted === muted)) return;
  source.ended = ended;
  source.muted = muted;
  for (const reference of source.tracks) {
    const track = reference.deref();
    if (track === undefined) source.tracks.delete(reference);
    else {
      const state = trackState.get(track)!;
      if (!state.stopped) notifyTrack(track, state, ended ? "ended" : muted ? "mute" : "unmute");
    }
  }
}

export class ElementCapture {
  readonly #streams = new Set<WeakRef<MediaStream>>();
  readonly #sources = new Map<TrackKind, TrackSource>();

  stream(): MediaStream {
    const stream = new MediaStream([...this.#sources.values()].map((source) => new MediaStreamTrack(token, source)));
    this.#streams.add(new WeakRef(stream));
    return stream;
  }

  update(kind: TrackKind, feed: CaptureFeed | null, muted: boolean): void {
    const previous = this.#sources.get(kind);
    if (feed !== null && previous !== undefined && previous.feed.identity !== feed.identity) {
      this.update(kind, null, true);
      this.update(kind, feed, muted);
      return;
    }
    if (feed === null) {
      if (previous === undefined) return;
      this.#sources.delete(kind);
      changeSource(previous, true, true);
    } else if (previous !== undefined) {
      changeSource(previous, muted);
      return;
    }
    const source = feed === null ? undefined : { feed, tracks: new Set<WeakRef<MediaStreamTrack>>(), ended: false, muted };
    if (source !== undefined) this.#sources.set(kind, source);
    for (const reference of this.#streams) {
      const stream = reference.deref();
      if (stream === undefined) {
        this.#streams.delete(reference);
        continue;
      }
      if (previous !== undefined) {
        for (const track of stream.getTracks()) if (trackState.get(track)?.source === previous) {
          stream.removeTrack(track);
          dispatch(stream, new MediaStreamTrackEvent("removetrack", { track }), stream.onremovetrack);
        }
      } else if (source !== undefined) {
        const track = new MediaStreamTrack(token, source);
        stream.addTrack(track);
        dispatch(stream, new MediaStreamTrackEvent("addtrack", { track }), stream.onaddtrack);
      }
    }
  }

  end(): void {
    this.update("video", null, true);
    this.update("audio", null, true);
  }
}
