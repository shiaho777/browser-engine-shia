import { StyleCache } from "./style-cache.js";
import { fixedRowTemplate, materializeFlexItem, type MeasuredFlexItem, customAnimationProperty, canInterpolateCustomValue, computedCustomRegistration, computedCustomValue, interpolateCustomValue } from "@browser-engine/cascade";
import { canInterpolateValue, inheritsStyleField, interpolateValue, parseEasing, referencesStyleColor, sampleComputedStyle, sampledStyleValues, sampleEasing, type Easing } from "@browser-engine/cascade";
import { CSS_PROPERTIES, parseCssTime, shorthandLonghands, type CssPropertyDef } from "@browser-engine/generator";
import { DOMException } from "@browser-engine/guest";
import { splitCssAtTopLevel, type ComputedStyle, type NodeId, type PropertyRegistration } from "@browser-engine/ir";

export interface TransitionNotice {
  readonly node: NodeId;
  readonly type: "transitionrun" | "transitionstart" | "transitionend" | "transitioncancel";
  readonly propertyName: string;
  readonly elapsedTime: number;
  readonly animation: CSSTransition;
  readonly pseudoElement: string;
}

interface Timing {
  readonly duration: number;
  readonly delay: number;
  readonly easing: Easing;
  readonly discrete: boolean;
}

interface Track extends Timing {
  readonly property: CssPropertyDef;
  readonly registration?: PropertyRegistration | undefined;
  readonly from: unknown;
  readonly to: unknown;
  readonly reversingStart: unknown;
  readonly factor: number;
  fontSize: number;
  paused: boolean;
  created: number | null;
  holdTime?: number;
  ready?: { start(): void; cancel(): void };
  phase: "pending" | "before" | "active" | "finished" | "cancelled";
  value: unknown;
}

interface ElementState {
  base: ComputedStyle;
  tracks?: Map<string, Track>;
  sampled?: ReadonlyMap<string, unknown>;
  beforeValues?: ReadonlyMap<string, unknown> | undefined;
}

const edges = ["top", "right", "bottom", "left"] as const;
function transitionLonghands(name: string): readonly string[] | null {
  if (name === "margin" || name === "padding") return edges.map(edge => `${name}-${edge}`);
  return shorthandLonghands(name);
}

const properties = CSS_PROPERTIES.filter(def => def.animationType !== "none" &&
  !def.name.startsWith("transition") && !def.name.startsWith("animation") && transitionLonghands(def.name) === null);
const byName = new Map(properties.map(def => [def.name, def]));
const linear = parseEasing("linear");
const noTiming: ReadonlyMap<string, Timing> = new Map();
const propertyNames = properties.map(def => def.name);
const authority = Symbol("CSS transition");

interface TransitionEffect {
  readonly target: object;
  readonly pseudoElement: string | null;
  getTiming(): {
    delay: number;
    duration: number;
    endDelay: number;
    fill: "backwards";
    iterations: number;
    iterationStart: number;
    direction: "normal";
    easing: "linear";
  };
}

export class CSSTransition {
  readonly #track: Track;
  readonly #now: () => number;
  readonly #effect: TransitionEffect;
  readonly #seek: (time: number) => void;
  readonly #setPaused: (paused: boolean) => void;
  #ready: Promise<CSSTransition> | undefined;

  constructor(token: symbol, track: Track, timeline: CssTransitions, node: NodeId) {
    if (token !== authority) throw new TypeError("Illegal constructor");
    this.#track = track;
    this.#now = timeline.now;
    this.#seek = time => timeline.seek(node, track, time);
    this.#setPaused = paused => timeline.setPaused(node, track, paused);
    this.#effect = {
      get target() { return timeline.target(node); },
      pseudoElement: timeline.pseudoElement || null,
      getTiming: () => ({
        delay: track.delay, duration: track.duration, endDelay: 0, fill: "backwards",
        iterations: 1, iterationStart: 0, direction: "normal", easing: "linear",
      }),
    };
  }

  get effect(): TransitionEffect { return this.#effect; }
  get ready(): Promise<CSSTransition> {
    if (this.#track.phase !== "pending") return this.#ready ??= Promise.resolve(this);
    return this.#ready ??= new Promise((resolve, reject) => {
      this.#track.ready = {
        start: () => resolve(this),
        cancel: () => {
          this.#ready = undefined;
          reject(new DOMException("Transition cancelled", "AbortError"));
        },
      };
    });
  }
  get transitionProperty(): string { return this.#track.property.name; }
  get startTime(): number | null { return this.#track.paused ? null : this.#track.created; }
  get pending(): boolean { return this.#track.phase === "pending"; }
  get playState(): "idle" | "running" | "finished" | "paused" {
    return this.#track.phase === "cancelled" ? "idle" : this.#track.paused ? "paused" : this.#track.phase === "finished" ? "finished" : "running";
  }
  pause(): void { this.#setPaused(true); }
  play(): void { this.#setPaused(false); }
  get currentTime(): number | null {
    const { phase } = this.#track;
    return phase === "cancelled" ? null : localTime(this.#track, this.#now());
  }
  set currentTime(value: number | null) {
    if (value === null) {
      if (this.currentTime !== null) throw new TypeError("Cannot clear a resolved animation time");
      return;
    }
    const time = Number(value);
    if (!Number.isFinite(time)) throw new TypeError("Expected a finite animation time");
    this.#seek(time);
  }
}

function sameValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (typeof a !== "object" || typeof b !== "object" || a === null || b === null) return false;
  const left = Object.entries(a);
  return left.length === Object.keys(b).length && left.every(([key, value]) =>
    Object.hasOwn(b, key) && sameValue(value, (b as Record<string, unknown>)[key]));
}

function timings(style: ComputedStyle, keepDeclared: boolean): ReadonlyMap<string, Timing> {
  if (!keepDeclared && style["transitionDuration"] === "0s" && style["transitionDelay"] === "0s") return noTiming;
  const result = new Map<string, Timing>();
  const duration = String(style["transitionDuration"]).split(",").map(part => parseCssTime(part) ?? 0);
  const delay = String(style["transitionDelay"]).split(",").map(part => parseCssTime(part) ?? 0);
  const names = splitCssAtTopLevel(String(style["transitionProperty"]), ",").map(part => part.trim());
  if (!keepDeclared && duration.every(value => value === 0) && delay.every(value => value <= 0)) return result;
  const easing = splitCssAtTopLevel(String(style["transitionTimingFunction"]), ",");
  const behavior = String(style["transitionBehavior"]).split(",").map(part => part.trim());
  for (const [index, name] of names.entries()) {
    const ms = duration[index % duration.length]!;
    const delayMs = delay[index % delay.length]!;
    let timing: Easing;
    try {
      timing = parseEasing(easing[index % easing.length] ?? "ease");
    } catch {
      timing = linear;
    }
    const descriptor: Timing = { duration: ms, delay: delayMs, easing: timing, discrete: behavior[index % behavior.length] === "allow-discrete" };
    const longhands = name === "all" ? propertyNames : transitionLonghands(name) ?? [name];
    for (const property of longhands) if (byName.has(property) || property.startsWith("--")) result.set(property, descriptor);
  }
  return result;
}

function localTime(track: Track, now: number): number {
  return track.holdTime ?? (track.created === null ? 0 : now - track.created);
}

function elapsed(track: Track, now: number): number {
  return Math.max(0, Math.min(track.duration, localTime(track, now) - track.delay));
}

function progress(track: Track, now: number): number {
  if (localTime(track, now) < track.delay) return 0;
  return track.duration === 0 ? 1 : sampleEasing(track.easing, elapsed(track, now) / track.duration);
}

function sample(track: Track, now: number): unknown {
  if (track.property.name.startsWith("--")) return interpolateCustomValue(track.registration,
    track.from as string | null, track.to as string | null, progress(track, now));
  return interpolateValue(track.property, track.from, track.to, progress(track, now), track.fontSize);
}

export class CssTransitions {
  readonly #bases = new StyleCache();
  #measured: Map<NodeId, MeasuredFlexItem> | undefined;
  readonly #elements = new Map<NodeId, ElementState>();
  readonly #running = new Set<NodeId>();
  readonly #events: TransitionNotice[] = [];
  readonly #handles = new WeakMap<Track, CSSTransition>();

  constructor(
    readonly now: () => number,
    readonly target: (node: NodeId) => object,
    readonly changed: (node: NodeId, paintOnly: boolean) => void,
    readonly pseudoElement = "",
  ) {}

  #handle(node: NodeId, track: Track): CSSTransition {
    let handle = this.#handles.get(track);
    if (handle === undefined) {
      handle = new CSSTransition(authority, track, this, node);
      this.#handles.set(track, handle);
    }
    return handle;
  }

  animations(node: NodeId): readonly CSSTransition[] {
    return [...this.#elements.get(node)?.tracks?.values() ?? []].map(track => this.#handle(node, track));
  }

  get active(): boolean {
    return this.#running.size > 0 || this.#events.length > 0;
  }

  get running(): ReadonlySet<NodeId> {
    return this.#running;
  }

  get empty(): boolean {
    return !this.#bases.size && !this.#elements.size && !this.#measured?.size;
  }

  rememberMeasured(node: NodeId, item: MeasuredFlexItem): boolean {
    if (this.#elements.size || this.#bases.has(node)) return false;
    (this.#measured ??= new Map<NodeId, MeasuredFlexItem>()).set(node, item);
    return true;
  }

  initialWriter(): ((node: NodeId, style: ComputedStyle) => boolean) | undefined {
    if (this.#elements.size || this.#measured?.size) return;
    const bases = this.#bases;
    return (node, style) => {
      if (bases.has(node)) return false;
      bases.set(node, style);
      return true;
    };
  }

  rememberInitial(node: NodeId, style: ComputedStyle): boolean {
    if (this.#elements.size || this.#measured?.has(node)) return false;
    const previous = this.#bases.get(node);
    if (previous) {
      const template = fixedRowTemplate(style);
      if (!template || template !== fixedRowTemplate(previous) || style["transitionDuration"] !== "0s" ||
          style["transitionDelay"] !== "0s" || style["beforeStyle"] || style["afterStyle"] ||
          style["beforeBox"] || style["afterBox"]) return false;
    }
    this.#bases.set(node, style);
    return true;
  }

  resolve(node: NodeId, base: ComputedStyle, parent?: ComputedStyle, rootFontSize?: number,
    animation?: ReadonlyMap<string, unknown>): ComputedStyle {
    let state = this.#elements.get(node);
    if (state === undefined) {
      const measured = this.#measured?.get(node);
      if (measured) this.#measured!.delete(node);
      const instant = base["transitionDuration"] === "0s" && base["transitionDelay"] === "0s";
      const previous = measured && !instant ? materializeFlexItem(measured) : this.#bases.get(node);
      if (!previous || previous === base || instant) {
        const style = sampleComputedStyle(base, parent, animation, rootFontSize);
        const beforeValues = sampledStyleValues(style);
        if (beforeValues === undefined) {
          if (previous !== base) this.#bases.set(node, base);
        } else {
          this.#bases.delete(node);
          this.#elements.set(node, { base, beforeValues });
        }
        return style;
      }
      this.#bases.delete(node);
      state = { base: previous };
      this.#elements.set(node, state);
    }
    if (state.base !== base) {
      this.#retarget(node, state, base, animation);
      state.base = base;
      for (const track of state.tracks?.values() ?? []) {
        if (track.property.tsType === "LengthPercentagePairOrAuto" && track.fontSize !== base.fontSize) {
          track.fontSize = base.fontSize;
          track.value = sample(track, this.now());
        }
      }
      delete state.sampled;
    }
    if (state.tracks !== undefined && state.tracks.size > 0 && state.sampled === undefined) {
      state.sampled = new Map([...state.tracks.values()].map(track => [track.property.field, track.value]));
    }
    const overrides = animation === undefined ? state.sampled : state.sampled === undefined ? animation
      : new Map([...animation, ...state.sampled]);
    const style = sampleComputedStyle(base, parent, overrides, rootFontSize);
    state.beforeValues = sampledStyleValues(style);
    return style;
  }

  #retarget(node: NodeId, state: ElementState, base: ComputedStyle, animation?: ReadonlyMap<string, unknown>): void {
    const declared = timings(base, (state.tracks?.size ?? 0) > 0);
    if (declared.size === 0 && (state.tracks?.size ?? 0) === 0) return;
    const tracks = state.tracks ??= new Map();
    const now = this.now();
    const displayTiming = declared.get("display");
    const displayTrack = tracks.get("display");
    const beforeDisplayed = state.base.display !== "none" || displayTrack?.value !== undefined && displayTrack.value !== "none";
    const exiting = beforeDisplayed && base.display === "none" && displayTiming?.discrete === true &&
      displayTiming.duration + displayTiming.delay > 0;
    const displayed = base.display !== "none" || exiting;
    for (const [name, track] of tracks) {
      if (declared.has(name) && displayed) continue;
      this.#cancel(node, track, now);
      tracks.delete(name);
    }
    if (beforeDisplayed && displayed) {
      for (const [name, timing] of [...declared].sort(([a], [b]) => a.localeCompare(b))) {
        const custom = name.startsWith("--");
        const property = custom ? customAnimationProperty(name) : byName.get(name)!;
        const registration = custom ? computedCustomRegistration(base, name)?.definition : undefined;
        const field = property.field;
        const to = custom ? computedCustomValue(base, field) : base[field];
        const old = custom ? computedCustomValue(state.base, field) : state.base[field];
        const prior = tracks.get(name);
        if (prior === undefined && animation?.has(field) === true) continue;
        if (prior === undefined && referencesStyleColor(state.base, field) && referencesStyleColor(base, field)) continue;
        const before = state.beforeValues;
        const replacedInheritance = prior === undefined && before?.has(field) === true &&
          inheritsStyleField(state.base, field) && !inheritsStyleField(base, field);
        if (!replacedInheritance && sameValue(prior === undefined ? old : prior.to, to)) continue;
        const from = prior !== undefined ? sample(prior, now) : before?.has(field) ? before.get(field) : old;
        const reversing = prior !== undefined && sameValue(prior.reversingStart, to);
        if (prior !== undefined) {
          this.#cancel(node, prior, now);
          tracks.delete(name);
        }
        if (sameValue(from, to)) continue;
        if (!timing.discrete && !(custom ? canInterpolateCustomValue(registration, from as string | null, to as string | null)
          : canInterpolateValue(property, from, to))) continue;
        const factor = reversing ? Math.min(1, Math.abs(progress(prior, now) * prior.factor + 1 - prior.factor)) : 1;
        const duration = factor * timing.duration;
        const delay = timing.delay < 0 ? factor * timing.delay : timing.delay;
        if (duration + delay <= 0) continue;
        const track: Track = {
          ...timing, property, registration, from, to, duration, delay, factor, created: null,
          fontSize: base.fontSize, paused: false,
          reversingStart: reversing ? prior.to : from, phase: "pending", value: from,
        };
        track.value = sample(track, now);
        tracks.set(name, track);
      }
    }
    if ([...tracks.values()].some(track => !track.paused || track.phase === "pending")) this.#running.add(node);
    else this.#running.delete(node);
  }

  forget(node: NodeId, now?: number): void {
    if (this.#measured?.delete(node) || this.#bases.size && this.#bases.delete(node)) return;
    if (!this.#elements.size) return;
    const state = this.#elements.get(node);
    if (state === undefined) return;
    if (state.tracks !== undefined && state.tracks.size > 0) {
      const timestamp = now ?? this.now();
      for (const track of state.tracks.values()) this.#cancel(node, track, timestamp);
    }
    this.#elements.delete(node);
    this.#running.delete(node);
  }

  seek(node: NodeId, track: Track, time: number): void {
    const state = this.#elements.get(node);
    if (state?.tracks?.get(track.property.name) !== track) return;
    const now = this.now();
    if (track.paused || track.created === null || time >= track.duration + track.delay) track.holdTime = time;
    else {
      track.created = now - time;
      delete track.holdTime;
    }
    const value = sample(track, now);
    if (sameValue(track.value, value)) return;
    track.value = value;
    delete state.sampled;
    this.changed(node, track.property.name === "opacity" && this.pseudoElement === "");
  }

  setPaused(node: NodeId, track: Track, paused: boolean): void {
    const state = this.#elements.get(node);
    if (state?.tracks?.get(track.property.name) !== track || track.paused === paused) return;
    const now = this.now();
    const time = localTime(track, now);
    track.paused = paused;
    if (paused) {
      track.holdTime = time;
      if (![...state.tracks.values()].some(candidate => !candidate.paused || candidate.phase === "pending")) this.#running.delete(node);
    } else {
      if (track.created !== null) {
        track.created = now - time;
        delete track.holdTime;
      }
      this.#running.add(node);
    }
    const value = sample(track, now);
    if (sameValue(track.value, value)) return;
    track.value = value;
    delete state.sampled;
    this.changed(node, track.property.name === "opacity" && this.pseudoElement === "");
  }

  tick(now: number): readonly { node: NodeId; paintOnly: boolean }[] {
    const changed: { node: NodeId; paintOnly: boolean }[] = [];
    for (const node of this.#running) {
      const state = this.#elements.get(node)!;
      const tracks = state.tracks!;
      let updated = false;
      let paintOnly = this.pseudoElement === "";
      for (const [name, track] of tracks) {
        const time = localTime(track, now);
        const initial = Math.max(0, -track.delay);
        if (track.phase === "pending") {
          track.created = now - time;
          if (!track.paused && time < track.delay + track.duration) delete track.holdTime;
          track.ready?.start();
          delete track.ready;
          this.#event(node, track, "transitionrun", initial);
          track.phase = "before";
        }
        if (time < track.delay) {
          if (track.phase === "active") this.#event(node, track, "transitionend", initial);
          track.phase = "before";
        } else if (track.phase === "before") {
          this.#event(node, track, "transitionstart", initial);
          track.phase = "active";
        }
        if (time >= track.delay + track.duration && !track.paused) {
          track.holdTime ??= track.delay + track.duration;
          track.phase = "finished";
          this.#event(node, track, "transitionend", track.duration);
          tracks.delete(name);
          updated = true;
          paintOnly &&= name === "opacity";
        } else {
          const value = sample(track, now);
          if (!sameValue(track.value, value)) {
            track.value = value;
            updated = true;
            paintOnly &&= name === "opacity";
          }
        }
      }
      if (updated) {
        delete state.sampled;
        changed.push({ node, paintOnly });
      }
      if (![...tracks.values()].some(track => !track.paused || track.phase === "pending")) this.#running.delete(node);
    }
    return changed;
  }

  takeEvents(): readonly TransitionNotice[] {
    return this.#events.splice(0);
  }

  #event(node: NodeId, track: Track, type: TransitionNotice["type"], ms: number): void {
    this.#events.push({
      node, type, propertyName: track.property.name, elapsedTime: ms / 1000,
      animation: this.#handle(node, track), pseudoElement: this.pseudoElement,
    });
  }

  #cancel(node: NodeId, track: Track, now: number): void {
    if (track.phase !== "pending") this.#event(node, track, "transitioncancel", elapsed(track, now));
    track.phase = "cancelled";
    track.ready?.cancel();
    delete track.ready;
  }
}
