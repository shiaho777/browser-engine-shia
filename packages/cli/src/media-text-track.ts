import { parseCssText } from "@browser-engine/css-parser";
import { parseColor } from "@browser-engine/generator";
import { coerceGuestString, DOMException, Event, EventTarget } from "@browser-engine/guest";
import type { Color, Declaration, DomTree, NodeId, StyleRule } from "@browser-engine/ir";

const kinds = ["subtitles", "captions", "descriptions", "chapters", "metadata"] as const;
type TrackKind = (typeof kinds)[number];
type TrackMode = "disabled" | "hidden" | "showing";
type EventHandler = ((event: Event) => void) | null;

const showingCaptions = (track: TextTrack): boolean =>
  track.mode === "showing" && (track.kind === "subtitles" || track.kind === "captions");

interface TrackProperties {
  readonly kind: TrackKind;
  readonly label: string;
  readonly language: string;
  readonly id: string;
}

interface CueNode {
  appendChild(node: unknown): unknown;
}

interface CueDocument {
  createDocumentFragment(): CueNode;
  createTextNode(text: string): unknown;
  createElement(tag: string): CueNode & { setAttribute(name: string, value: string): void };
}

const trackEvent = (target: EventTarget, event: Event, handler: EventHandler): void => {
  target.dispatchEvent(event);
  try { handler?.call(target, event); } catch { return; }
};

const cueEntities: Readonly<Record<string, string>> = {
  amp: "&", lt: "<", gt: ">", lrm: "\u200e", rlm: "\u200f", nbsp: "\u00a0",
};

function decodeCueText(text: string): string {
  return text.replace(/&(amp|lt|gt|lrm|rlm|nbsp);/g, (_entity, name: string) => cueEntities[name] ?? "");
}

export class VTTRegion {
  id = "";
  width = 100;
  lines = 3;
  regionAnchorX = 0;
  regionAnchorY = 100;
  viewportAnchorX = 0;
  viewportAnchorY = 100;
  scroll: "" | "up" = "";
}

export abstract class TextTrackCue extends EventTarget {
  #id = "";
  #pauseOnExit = false;
  onenter: EventHandler = null;
  onexit: EventHandler = null;
  #start: number;
  #end: number;
  #track: TextTrack | null = null;

  constructor(startTime: number, endTime: number) {
    super();
    if (new.target === TextTrackCue) throw new TypeError("Illegal constructor");
    this.#start = cueTime(startTime);
    this.#end = cueTime(endTime);
  }

  get track(): TextTrack | null { return this.#track; }
  get id(): string { return this.#id; }
  set id(value: string) { this.#id = coerceGuestString(value); this.#track?.refresh(); }
  get pauseOnExit(): boolean { return this.#pauseOnExit; }
  set pauseOnExit(value: boolean) { this.#pauseOnExit = Boolean(value); }
  get startTime(): number { return this.#start; }
  set startTime(value: number) {
    this.#start = cueTime(value);
    this.#track?.refresh();
  }
  get endTime(): number { return this.#end; }
  set endTime(value: number) {
    this.#end = cueTime(value);
    this.#track?.refresh();
  }

  associate(track: TextTrack | null): void { this.#track = track; }

  signal(type: "enter" | "exit"): void {
    trackEvent(this, new Event(type), type === "enter" ? this.onenter : this.onexit);
  }
}

const lineAlignments = ["start", "center", "end"] as const;
const positionAlignments = ["line-left", "center", "line-right", "auto"] as const;
const cueAlignments = ["start", "center", "end", "left", "right"] as const;
const verticalDirections = ["", "rl", "lr"] as const;

function option<T extends string>(values: readonly T[], value: unknown): T {
  const text = coerceGuestString(value);
  const match = values.find((candidate) => candidate === text);
  if (match === undefined) throw new TypeError(`Invalid value ${text}`);
  return match;
}

function cuePercentage(value: number): number {
  const number = cueTime(value);
  if (number < 0 || number > 100) throw new DOMException("Percentage is outside 0 to 100", "IndexSizeError");
  return number;
}

export class VTTCue extends TextTrackCue {
  #vertical: (typeof verticalDirections)[number] = "";
  #snapToLines = true;
  #line: number | "auto" = "auto";
  #lineAlign: (typeof lineAlignments)[number] = "start";
  #position: number | "auto" = "auto";
  #positionAlign: (typeof positionAlignments)[number] = "auto";
  #size = 100;
  #align: (typeof cueAlignments)[number] = "center";
  #region: VTTRegion | null = null;
  #text: string;
  #document: (() => CueDocument | undefined) | undefined;

  constructor(startTime: number, endTime: number, text: unknown) {
    super(startTime, endTime);
    this.#text = coerceGuestString(text);
  }

  get vertical(): (typeof verticalDirections)[number] { return this.#vertical; }
  set vertical(value: (typeof verticalDirections)[number]) { this.#vertical = option(verticalDirections, value); this.track?.refresh(); }
  get snapToLines(): boolean { return this.#snapToLines; }
  set snapToLines(value: boolean) { this.#snapToLines = Boolean(value); this.track?.refresh(); }
  get line(): number | "auto" { return this.#line; }
  set line(value: number | "auto") { this.#line = value === "auto" ? value : cueTime(value); this.track?.refresh(); }
  get lineAlign(): (typeof lineAlignments)[number] { return this.#lineAlign; }
  set lineAlign(value: (typeof lineAlignments)[number]) { this.#lineAlign = option(lineAlignments, value); this.track?.refresh(); }
  get position(): number | "auto" { return this.#position; }
  set position(value: number | "auto") { this.#position = value === "auto" ? value : cuePercentage(value); this.track?.refresh(); }
  get positionAlign(): (typeof positionAlignments)[number] { return this.#positionAlign; }
  set positionAlign(value: (typeof positionAlignments)[number]) { this.#positionAlign = option(positionAlignments, value); this.track?.refresh(); }
  get size(): number { return this.#size; }
  set size(value: number) { this.#size = cuePercentage(value); this.track?.refresh(); }
  get align(): (typeof cueAlignments)[number] { return this.#align; }
  set align(value: (typeof cueAlignments)[number]) { this.#align = option(cueAlignments, value); this.track?.refresh(); }
  get region(): VTTRegion | null { return this.#region; }
  set region(value: VTTRegion | null) {
    if (value !== null && !(value instanceof VTTRegion)) throw new TypeError("Expected a VTTRegion");
    this.#region = value;
    this.track?.refresh();
  }
  get text(): string { return this.#text; }
  set text(value: string) { this.#text = coerceGuestString(value); this.track?.refresh(); }

  setDocument(document: () => CueDocument | undefined): void { this.#document = document; }

  getCueAsHTML(): CueNode {
    const document = this.#document?.();
    if (document === undefined) throw new DOMException("No document is associated with this cue", "InvalidStateError");
    const fragment = document.createDocumentFragment();
    const stack: { tag: string; node: CueNode }[] = [{ tag: "", node: fragment }];
    for (const token of this.#text.matchAll(/<([^<>]+)>|([^<]+|<)/g)) {
      const current = stack.at(-1)!;
      if (token[2] !== undefined) {
        current.node.appendChild(document.createTextNode(decodeCueText(token[2])));
        continue;
      }
      const tag = /^\s*(\/?)(c|b|i|u|ruby|rt|v|lang)((?:\.[^ .\t]+)*)(?:\s+(.*))?$/u.exec(token[1] ?? "");
      if (tag === null) continue;
      const name = tag[2]!;
      if (tag[1] === "/") {
        if (stack.length > 1 && current.tag === name) stack.pop();
        continue;
      }
      const node = document.createElement(name === "c" || name === "v" || name === "lang" ? "span" : name);
      if (tag[3]) node.setAttribute("class", tag[3].slice(1).split(".").join(" "));
      if (name === "v" && tag[4]) node.setAttribute("title", decodeCueText(tag[4]));
      if (name === "lang" && tag[4]) node.setAttribute("lang", tag[4]);
      current.node.appendChild(node);
      stack.push({ tag: name, node });
    }
    return fragment;
  }
}

function cueTime(raw: number): number {
  const value = Number(raw);
  if (!Number.isFinite(value)) throw new TypeError("A cue time must be finite");
  return value;
}

export class TextTrackCueList {
  readonly [index: number]: VTTCue;
  #items: readonly VTTCue[] = [];
  get length(): number { return this.#items.length; }
  item(index: number): VTTCue | null { return this.#items[index] ?? null; }
  getCueById(id: unknown): VTTCue | null {
    const key = coerceGuestString(id);
    return this.#items.find((cue) => cue.id === key) ?? null;
  }
  [Symbol.iterator](): IterableIterator<VTTCue> { return this.#items.values(); }
  replace(cues: readonly VTTCue[]): void {
    for (let i = cues.length; i < this.#items.length; i += 1) Reflect.deleteProperty(this, i);
    for (let i = 0; i < cues.length; i += 1) {
      if (this.#items[i] !== cues[i]) Object.defineProperty(this, i, { value: cues[i], enumerable: true, configurable: true });
    }
    this.#items = [...cues];
  }
}

export class TrackEvent extends Event {
  readonly track: TextTrack | null;
  constructor(type: string, init?: { readonly track?: TextTrack | null }) {
    super(type);
    this.track = init?.track ?? null;
  }
}

export class TextTrackList extends EventTarget {
  readonly [index: number]: TextTrack;
  #items: readonly TextTrack[] = [];
  onchange: EventHandler = null;
  onaddtrack: EventHandler = null;
  onremovetrack: EventHandler = null;
  get length(): number { return this.#items.length; }
  item(index: number): TextTrack | null { return this.#items[index] ?? null; }
  getTrackById(id: unknown): TextTrack | null {
    const key = coerceGuestString(id);
    return this.#items.find((track) => track.id === key) ?? null;
  }
  [Symbol.iterator](): IterableIterator<TextTrack> { return this.#items.values(); }
  replace(tracks: readonly TextTrack[]): boolean {
    const previous = this.#items;
    if (previous.length === tracks.length && previous.every((track, i) => track === tracks[i])) return false;
    for (let i = tracks.length; i < previous.length; i += 1) Reflect.deleteProperty(this, i);
    for (let i = 0; i < tracks.length; i += 1) {
      if (previous[i] !== tracks[i]) Object.defineProperty(this, i, { value: tracks[i], enumerable: true, configurable: true });
    }
    this.#items = [...tracks];
    for (const track of previous) {
      if (!tracks.includes(track)) trackEvent(this, new TrackEvent("removetrack", { track }), this.onremovetrack);
    }
    for (const track of tracks) {
      if (!previous.includes(track)) trackEvent(this, new TrackEvent("addtrack", { track }), this.onaddtrack);
    }
    return true;
  }
  changed(): void { trackEvent(this, new Event("change"), this.onchange); }
}

export class TextTrack extends EventTarget {
  oncuechange: EventHandler = null;
  #mode: TrackMode = "disabled";
  #cueList = new TextTrackCueList();
  #activeList = new TextTrackCueList();
  #cues: VTTCue[] = [];
  #loaded: VTTCue[] = [];
  #binding: (() => void) | undefined;
  #changed: (() => void) | undefined;
  #properties: TrackProperties;
  #modeSet = false;

  constructor(properties: TrackProperties) {
    super();
    this.#properties = properties;
  }

  get kind(): TrackKind { return this.#properties.kind; }
  get label(): string { return this.#properties.label; }
  get language(): string { return this.#properties.language; }
  get id(): string { return this.#properties.id; }
  describe(properties: TrackProperties): void {
    const kindChanged = this.#properties.kind !== properties.kind;
    this.#properties = properties;
    if (kindChanged) this.refresh();
  }
  bind(refresh: () => void, changeMode: () => void): void {
    this.#binding = refresh;
    this.#changed = changeMode;
  }
  get mode(): TrackMode { return this.#mode; }
  set mode(value: TrackMode) {
    this.#setMode(value);
    this.#modeSet = true;
  }
  selectDefault(): void {
    if (!this.#modeSet) this.#setMode(this.kind === "captions" || this.kind === "subtitles" ? "showing" : "hidden");
  }
  #setMode(value: TrackMode): void {
    if (value !== "disabled" && value !== "hidden" && value !== "showing") throw new TypeError("Invalid text track mode");
    if (value === this.#mode) return;
    this.#mode = value;
    this.#changed?.();
    this.refresh();
  }
  get cues(): TextTrackCueList | null { return this.#mode === "disabled" ? null : this.#cueList; }
  get activeCues(): TextTrackCueList | null { return this.#mode === "disabled" ? null : this.#activeList; }

  addCue(cue: VTTCue): void {
    if (!(cue instanceof VTTCue)) throw new TypeError("Expected a TextTrackCue");
    if (cue.track === this) return;
    cue.track?.removeCue(cue);
    cue.associate(this);
    this.#cues.push(cue);
    this.refresh();
  }

  removeCue(cue: VTTCue): void {
    const index = this.#cues.indexOf(cue);
    if (index < 0) throw new DOMException("Cue was not found in this track", "NotFoundError");
    this.#cues.splice(index, 1);
    const loaded = this.#loaded.indexOf(cue);
    if (loaded >= 0) this.#loaded.splice(loaded, 1);
    cue.associate(null);
    this.refresh();
  }

  loadCues(cues: readonly VTTCue[]): void {
    const old = new Set(this.#loaded);
    for (const cue of old) cue.associate(null);
    this.#loaded = [...cues];
    this.#cues = [...this.#cues.filter((cue) => !old.has(cue)), ...cues];
    for (const cue of cues) cue.associate(this);
    this.refresh();
  }

  refresh(): void {
    this.#cues.sort((a, b) => a.startTime - b.startTime || b.endTime - a.endTime);
    this.#cueList.replace(this.#cues);
    this.#binding?.();
  }

  update(time: number): boolean {
    const active = this.#mode === "disabled" ? [] : this.#cues.filter((cue) => cue.startTime <= time && time < cue.endTime);
    const previous = [...this.#activeList];
    if (previous.length === active.length && previous.every((cue, i) => cue === active[i])) return false;
    this.#activeList.replace(active);
    for (const cue of previous) if (!active.includes(cue)) cue.signal("exit");
    for (const cue of active) if (!previous.includes(cue)) cue.signal("enter");
    trackEvent(this, new Event("cuechange"), this.oncuechange);
    return true;
  }

  nextBoundary(time: number): number {
    if (this.#mode === "disabled") return Infinity;
    let next = Infinity;
    for (const cue of this.#cues) {
      if (cue.startTime > time) next = Math.min(next, cue.startTime);
      if (cue.endTime > time) next = Math.min(next, cue.endTime);
      if (cue.startTime <= time && time < cue.endTime && cueStyles.has(cue)) {
        const { boundaries } = cueText(cue);
        next = Math.min(next, boundaries[cuePhase(boundaries, time)] ?? Infinity);
      }
    }
    return next;
  }

  shouldPause(before: number, position: number): boolean {
    return this.#mode !== "disabled" && this.#cues.some((cue) =>
      cue.pauseOnExit && cue.startTime < cue.endTime && before < cue.endTime && cue.endTime <= position);
  }
}

function timestamp(input: string): number | undefined {
  const parts = /^(?:(\d{2,}):)?([0-5]\d):([0-5]\d)\.(\d{3})$/.exec(input);
  if (parts === null) return undefined;
  const time = Number(parts[1] ?? "0") * 3600 + Number(parts[2]) * 60 + Number(parts[3]) + Number(parts[4]) / 1000;
  return Number.isFinite(time) ? time : undefined;
}

const percent = (input: string | undefined): number | undefined => {
  if (input === undefined || !/^\d+(?:\.\d+)?%$/.test(input)) return undefined;
  const value = Number(input.slice(0, -1));
  return value <= 100 ? value : undefined;
};

function parseRegion(text: string): VTTRegion {
  const region = new VTTRegion();
  for (const setting of text.trim().split(/[ \t\n]+/)) {
    const [name, value] = setting.split(":", 2);
    if (value === undefined || value === "") continue;
    if (name === "id" && !value.includes("-->")) region.id = value;
    if (name === "width") region.width = percent(value) ?? region.width;
    if (name === "lines" && /^\d+$/.test(value) && Number.isSafeInteger(Number(value))) region.lines = Number(value);
    if (name === "scroll" && value === "up") region.scroll = "up";
    if (name === "regionanchor" || name === "viewportanchor") {
      const [rawX, rawY] = value.split(",", 2);
      const x = percent(rawX);
      const y = percent(rawY);
      if (x === undefined || y === undefined) continue;
      if (name === "regionanchor") Object.assign(region, { regionAnchorX: x, regionAnchorY: y });
      else Object.assign(region, { viewportAnchorX: x, viewportAnchorY: y });
    }
  }
  return region;
}

export function parseWebVtt(bytes: Uint8Array): VTTCue[] | null {
  const input = new TextDecoder().decode(bytes).replaceAll("\0", "\ufffd").replace(/\r\n?/g, "\n");
  const blocks = input.split(/\n[ \t]*\n+/);
  const header = blocks.shift()?.split("\n")[0] ?? "";
  if (!/^WEBVTT(?:[ \t].*)?$/.test(header) || header.includes("-->")) return null;
  const cues: VTTCue[] = [];
  const regions = new Map<string, VTTRegion>();
  const styles: StyleRule[] = [];
  for (const block of blocks) {
    const lines = block.split("\n");
    const first = lines[0]?.trim() ?? "";
    if (first === "REGION" && cues.length === 0) {
      const region = parseRegion(lines.slice(1).join("\n"));
      if (region.id !== "") regions.set(region.id, region);
      continue;
    }
    if (first === "STYLE" && cues.length === 0 && !block.includes("-->")) {
      try {
        for (const rule of parseCssText(lines.slice(1).join("\n")).rules) styles.push(rule);
      } catch { continue; }
    }
    if (first === "" || /^NOTE(?:[ \t]|$)/.test(first) || first === "STYLE" || first === "REGION") continue;
    const cueId = first.includes("-->") ? "" : lines.shift() ?? "";
    const timing = /^\s*(\S+)[ \t]+-->[ \t]+(\S+)(?:[ \t]+(.*))?$/.exec(lines.shift() ?? "");
    if (timing === null) continue;
    const start = timestamp(timing[1]!);
    const end = timestamp(timing[2]!);
    if (start === undefined || end === undefined || end <= start) continue;
    const cue = new VTTCue(start, end, lines.join("\n").replace(/\n$/, ""));
    cue.id = cueId;
    for (const setting of (timing[3] ?? "").split(/[ \t]+/)) {
      const [name, raw] = setting.split(":", 2);
      const [value, align] = raw?.split(",", 2) ?? [];
      if (name === "vertical" && (value === "rl" || value === "lr")) cue.vertical = value;
      if (name === "region" && value !== undefined) cue.region = regions.get(value) ?? null;
      if (name === "size") cue.size = percent(value) ?? cue.size;
      if (name === "position") {
        cue.position = percent(value) ?? cue.position;
        if (align === "line-left" || align === "line-right" || align === "center") cue.positionAlign = align;
      }
      if (name === "line") {
        const offset = percent(value);
        if (offset !== undefined) {
          cue.snapToLines = false;
          cue.line = offset;
        } else if (value !== undefined && /^-?\d+$/.test(value)) cue.line = Number(value);
        if (align === "start" || align === "center" || align === "end") cue.lineAlign = align;
      }
      if (name === "align" && (value === "start" || value === "center" || value === "end" || value === "left" || value === "right")) {
        cue.align = value;
      }
    }
    if (cue.vertical !== "" || cue.line !== "auto" || cue.size !== 100) cue.region = null;
    if (styles.length > 0) cueStyles.set(cue, styles);
    cues.push(cue);
  }
  return cues;
}

const cueStyles = new WeakMap<VTTCue, readonly StyleRule[]>();

export interface CueFormat {
  readonly fill?: Color;
  readonly background?: Color;
  readonly fontFamily?: string;
  readonly bold: boolean;
  readonly italic: boolean;
  readonly underline: boolean;
}

interface CueElement {
  readonly name: string;
  readonly classes: readonly string[];
  readonly annotation: string;
}

interface CueText {
  readonly text: string;
  readonly elements: readonly CueElement[];
  readonly time: number;
}

interface CuePresentation {
  readonly text: string;
  readonly spans: readonly { readonly start: number; readonly end: number; readonly format: CueFormat }[];
}

const cueTextCache = new WeakMap<VTTCue, { source: string; start: number; end: number; pieces: CueText[]; boundaries: number[] }>();
const presentations = new WeakMap<VTTCue, { pieces: CueText[]; id: string; phase: number; presentation: CuePresentation }>();
const palette = new Set(["white", "lime", "cyan", "red", "yellow", "magenta", "blue", "black"]);

function cueText(cue: VTTCue) {
  const cached = cueTextCache.get(cue);
  if (cached?.source === cue.text && cached.start === cue.startTime && cached.end === cue.endTime) return cached;
  const pieces: CueText[] = [];
  const boundaries: number[] = [];
  const nesting: CueElement[] = [];
  let time = cue.startTime;
  for (const token of cue.text.matchAll(/<([^<>]+)>|([^<]+|<)/g)) {
    if (token[2] !== undefined) {
      pieces.push({ text: decodeCueText(token[2]), elements: [...nesting], time });
      continue;
    }
    const raw = token[1] ?? "";
    const offset = timestamp(raw);
    if (offset !== undefined) {
      if (offset > time && offset < cue.endTime) { boundaries.push(offset); time = offset; }
      continue;
    }
    const tag = /^(\/?)(c|b|i|u|ruby|rt|v|lang)((?:\.[^ .\t]+)*)(?:[ \t]+(.*))?$/.exec(raw);
    if (tag === null) continue;
    const name = tag[2]!;
    if (tag[1] === "/") {
      if (nesting.at(-1)?.name === name) nesting.pop();
    } else if (nesting.length < 128 && (name !== "rt" || nesting.at(-1)?.name === "ruby")) {
      nesting.push({ name, classes: tag[3]!.split(".").slice(1), annotation: decodeCueText(tag[4] ?? "") });
    }
  }
  const result = { source: cue.text, start: cue.startTime, end: cue.endTime, pieces, boundaries };
  cueTextCache.set(cue, result);
  return result;
}

function cueSelector(selector: string, cue: VTTCue, piece: CueText, position: number): number {
  if (selector === "::cue") return 0;
  const text = /^::cue\((.*?)\)$/s.exec(selector)?.[1]?.trim();
  if (text === undefined) return -1;
  const phase = /:(past|future)$/.exec(text)?.[1];
  if ((phase === "past" && piece.time > position) || (phase === "future" && piece.time <= position)) return -1;
  const compound = text.replace(/:(?:past|future)$/, "").trim();
  const phaseWeight = phase === undefined ? 0 : 100;
  if (compound === "" || compound === "*") return phaseWeight;
  if (compound.startsWith("#")) return compound.slice(1) === cue.id && cue.id !== "" ? 10_000 + phaseWeight : -1;
  const selectorParts = /^(\*|[a-z]+)?((?:\.[\w-]+)*)(?:\[(voice|lang)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s\]]+))\s*\])?$/.exec(compound);
  if (selectorParts === null) return -1;
  const [, name, classesText, attribute, value1, value2, value3] = selectorParts;
  const classes = classesText!.split(".").slice(1);
  const wanted = attribute === "voice" ? "v" : attribute;
  const annotation = value1 ?? value2 ?? value3;
  for (const element of piece.elements) {
    if (name !== undefined && name !== "*" && name !== element.name) continue;
    if (!classes.every((item) => element.classes.includes(item))) continue;
    if (attribute !== undefined && (element.name !== wanted || element.annotation !== annotation)) continue;
    return phaseWeight + (name === undefined || name === "*" ? 0 : 1) + classes.length * 100 + (attribute === undefined ? 0 : 100);
  }
  return -1;
}

function formatCue(cue: VTTCue, piece: CueText, position: number): CueFormat {
  const properties = new Map<string, Declaration>();
  const matched: { declaration: Declaration; specificity: number }[] = [];
  for (const rule of cueStyles.get(cue) ?? []) {
    let specificity = -1;
    for (const selector of rule.selector) specificity = Math.max(specificity, cueSelector(selector.text, cue, piece, position));
    if (specificity >= 0) for (const declaration of rule.declarations) matched.push({ declaration, specificity });
  }
  matched.sort((a, b) => Number(a.declaration.important) - Number(b.declaration.important) || a.specificity - b.specificity);
  for (const { declaration } of matched) properties.set(declaration.property, declaration);
  const classes = piece.elements.flatMap((tag) => tag.classes).reverse();
  const names = piece.elements.map((tag) => tag.name);
  const fill = parseColor(properties.get("color")?.value ?? classes.find((value) => palette.has(value)) ?? "");
  const defaultBackground = classes.find((value) => value.startsWith("bg_") && palette.has(value.slice(3)))?.slice(3);
  const background = parseColor(properties.get("background-color")?.value ?? properties.get("background")?.value ?? defaultBackground ?? "");
  const family = properties.get("font-family")?.value;
  const weight = properties.get("font-weight")?.value;
  return {
    ...(fill.ok ? { fill: fill.value } : {}),
    ...(background.ok ? { background: background.value } : {}),
    ...(family === undefined ? {} : { fontFamily: family }),
    bold: weight === undefined ? names.includes("b") : weight === "bold" || Number(weight) >= 600,
    italic: properties.get("font-style")?.value === undefined ? names.includes("i") : properties.get("font-style")?.value === "italic",
    underline: properties.get("text-decoration")?.value === undefined ? names.includes("u") : properties.get("text-decoration")!.value.split(" ").includes("underline"),
  };
}

function cuePhase(boundaries: readonly number[], position: number): number {
  let lo = 0;
  let hi = boundaries.length;
  while (lo < hi) {
    const index = Math.floor((lo + hi) / 2);
    if (boundaries[index]! <= position) lo = index + 1;
    else hi = index;
  }
  return lo;
}

export function cuePresentation(cue: VTTCue, position: number): CuePresentation {
  const { pieces, boundaries } = cueText(cue);
  const phase = cuePhase(boundaries, position);
  const cached = presentations.get(cue);
  if (cached?.pieces === pieces && cached.id === cue.id && phase === cached.phase) return cached.presentation;
  const texts: string[] = [];
  const spans: CuePresentation["spans"][number][] = [];
  let at = 0;
  for (const piece of pieces) {
    if (piece.text === "") continue;
    texts.push(piece.text);
    spans.push({ start: at, end: at + piece.text.length, format: formatCue(cue, piece, position) });
    at += piece.text.length;
  }
  const presentation = { text: texts.join(""), spans };
  presentations.set(cue, { pieces, id: cue.id, phase, presentation });
  return presentation;
}

export function textTrackKind(raw: unknown, fallback?: TrackKind): TrackKind {
  const value = coerceGuestString(raw);
  const kind = kinds.find((candidate) => candidate === value);
  if (kind !== undefined) return kind;
  if (fallback !== undefined) return fallback;
  throw new TypeError("Invalid text track kind");
}

interface TextTrackDependencies {
  dom(): DomTree;
  baseUrl(): string;
  fetchTrack?: (url: string, media: NodeId, signal: AbortSignal) => Promise<Uint8Array | null>;
  currentTime(media: NodeId): number;
  pause(media: NodeId): void;
  emit(id: NodeId, type: string): void;
  changed(media: NodeId): void;
}

interface TrackElementState {
  readonly track: TextTrack;
  media?: NodeId | undefined;
  src: string;
  readyState: number;
  generation: number;
  load?: Promise<void> | undefined;
  request?: AbortController | undefined;
}

interface MediaTracks {
  readonly list: TextTrackList;
  readonly dynamic: TextTrack[];
  readonly automatic: Map<TrackKind, TextTrack>;
  position: number;
  phases: Map<VTTCue, number>;
}

function trackProperties(attrs: ReadonlyMap<string, string> | undefined): TrackProperties {
  const kind = attrs?.get("kind");
  return {
    kind: kind === undefined ? "subtitles" : textTrackKind(kind.toLowerCase(), "metadata"),
    label: attrs?.get("label") ?? "",
    language: attrs?.get("srclang") ?? "",
    id: attrs?.get("id") ?? "",
  };
}

export class MediaTextTracks {
  readonly #elements = new Map<NodeId, TrackElementState>();
  readonly #tracks = new Map<NodeId, MediaTracks>();
  #documents: (() => CueDocument | undefined) | undefined;
  #disposed = false;
  #revision = 0;

  constructor(private readonly deps: TextTrackDependencies) {}

  get revision(): number { return this.#revision; }

  get hasShowingCaptions(): boolean {
    for (const { list } of this.#tracks.values()) {
      for (const track of list) if (showingCaptions(track)) return true;
    }
    return false;
  }

  globals(document: object): Record<string, unknown> {
    this.#documents = () => document as CueDocument;
    const getDocument = this.#documents;
    class RealmVTTCue extends VTTCue {
      constructor(start: number, end: number, text: unknown) {
        super(start, end, text);
        this.setDocument(getDocument);
      }
      static override [Symbol.hasInstance](value: unknown): boolean {
        return value instanceof VTTCue;
      }
    }
    return { VTTCue: RealmVTTCue, VTTRegion, TextTrack, TextTrackCue, TextTrackCueList, TextTrackList, TrackEvent };
  }

  #media(id: NodeId): MediaTracks {
    let state = this.#tracks.get(id);
    if (state === undefined) {
      state = { list: new TextTrackList(), dynamic: [], automatic: new Map(), position: this.deps.currentTime(id), phases: new Map() };
      this.#tracks.set(id, state);
    }
    return state;
  }

  #element(id: NodeId): TrackElementState {
    let state = this.#elements.get(id);
    const attrs = this.deps.dom().nodes.get(id)?.attrs;
    if (state === undefined) {
      const track = new TextTrack(trackProperties(attrs));
      state = { track, src: "", readyState: 0, generation: 0 };
      this.#elements.set(id, state);
    } else state.track.describe(trackProperties(attrs));
    const raw = attrs?.get("src")?.trim() ?? "";
    const src = raw !== "" && URL.canParse(raw, this.deps.baseUrl()) ? new URL(raw, this.deps.baseUrl()).href : "";
    if (src !== state.src) {
      state.src = src;
      this.#reset(state);
    }
    return state;
  }

  #trackChanged(id: NodeId): void {
    this.#revision += 1;
    this.deps.changed(id);
  }

  #reset(state: TrackElementState): void {
    state.generation += 1;
    state.readyState = 0;
    state.load = undefined;
    state.request?.abort();
    state.request = undefined;
    state.track.loadCues([]);
  }

  #load(trackId: NodeId, state: TrackElementState): Promise<void> | undefined {
    if (this.#disposed || state.media === undefined || state.track.mode === "disabled" || state.readyState >= 2) return;
    if (state.load !== undefined) return state.load;
    const src = state.src;
    const mediaId = state.media;
    const generation = state.generation;
    const request = new AbortController();
    state.request = request;
    state.readyState = 1;
    const task = Promise.resolve().then(async () => {
      if (request.signal.aborted) return;
      const result = src === "" ? null : await this.deps.fetchTrack?.(src, mediaId, request.signal);
      if (this.#disposed || generation !== state.generation) return;
      const cues = result == null ? null : parseWebVtt(result);
      state.readyState = cues === null ? 3 : 2;
      if (cues !== null) {
        if (this.#documents !== undefined) for (const cue of cues) cue.setDocument(this.#documents);
        state.track.loadCues(cues);
      }
      this.deps.emit(trackId, cues === null ? "error" : "load");
    }).catch(() => {
      if (this.#disposed || generation !== state.generation) return;
      state.readyState = 3;
      this.deps.emit(trackId, "error");
    }).finally(() => {
      if (state.load === task) {
        state.load = undefined;
        state.request = undefined;
      }
    });
    state.load = task;
    return task;
  }

  #bind(id: NodeId, track: TextTrack, list: TextTrackList, load?: () => void): void {
    track.bind(
      () => {
        this.update(id);
        this.#trackChanged(id);
      },
      () => {
        list.changed();
        load?.();
      },
    );
  }

  #sync(mediaId: NodeId): Promise<void>[] {
    const dom = this.deps.dom();
    const children = dom.nodes.get(mediaId)?.children ?? [];
    const media = this.#media(mediaId);
    const declared: TextTrack[] = [];
    const loads: Promise<void>[] = [];
    const live = new Set<NodeId>();
    for (const id of children) {
      const child = dom.nodes.get(id);
      if (child?.tag !== "track") continue;
      live.add(id);
      const state = this.#element(id);
      if (state.media !== mediaId) {
        state.media = mediaId;
        this.#bind(mediaId, state.track, media.list, () => { void this.#load(id, state); });
      }
      declared.push(state.track);
    }
    for (const [id, state] of this.#elements) {
      if (state.media === mediaId && !live.has(id)) {
        state.media = undefined;
        for (const [kind, track] of media.automatic) if (track === state.track) media.automatic.delete(kind);
        state.track.bind(() => undefined, () => undefined);
        this.#reset(state);
      }
    }
    if (media.list.replace([...declared, ...media.dynamic])) {
      this.update(mediaId);
      this.#trackChanged(mediaId);
    }
    for (const id of live) {
      const state = this.#elements.get(id)!;
      const kind = state.track.kind === "subtitles" ? "captions" : state.track.kind;
      if (!media.automatic.has(kind) && dom.nodes.get(id)?.attrs?.has("default") === true) {
        media.automatic.set(kind, state.track);
        state.track.selectDefault();
      }
      const load = this.#load(id, state);
      if (load !== undefined) loads.push(load);
    }
    return loads;
  }

  list(media: NodeId): TextTrackList {
    void this.#sync(media);
    return this.#media(media).list;
  }

  sync(media: NodeId): void { void this.#sync(media); }

  add(media: NodeId, kind: unknown, label: string, language: string): TextTrack {
    const state = this.#media(media);
    const track = new TextTrack({ kind: textTrackKind(kind), label, language, id: "" });
    this.#bind(media, track, state.list);
    track.mode = "hidden";
    state.dynamic.push(track);
    void this.#sync(media);
    return track;
  }

  async prime(media: readonly NodeId[]): Promise<void> {
    await Promise.all(media.flatMap((id) => this.#sync(id)));
  }

  update(media: NodeId, transition: "advance" | "reposition" | "refresh" = "refresh"): void {
    const state = this.#tracks.get(media);
    if (state === undefined) return;
    const position = this.deps.currentTime(media);
    const previous = state.position;
    if (transition !== "refresh") state.position = position;
    let changed = false;
    let pause = false;
    let phases: Map<VTTCue, number> | undefined;
    for (const track of state.list) {
      if (transition === "advance" && !pause && previous < position) pause = track.shouldPause(previous, position);
      if (track.update(position)) {
        changed = true;
        for (const [trackId, entry] of this.#elements) {
          if (entry.track === track) this.deps.emit(trackId, "cuechange");
        }
      }
      if (showingCaptions(track)) for (const cue of track.activeCues ?? []) {
        if (!cueStyles.has(cue)) continue;
        const { boundaries } = cueText(cue);
        if (boundaries.length === 0) continue;
        const phase = cuePhase(boundaries, position);
        phases ??= new Map();
        phases.set(cue, phase);
        if (state.phases.get(cue) !== phase) changed = true;
      }
    }
    if (state.phases.size !== (phases?.size ?? 0)) changed = true;
    if (phases === undefined) state.phases.clear();
    else state.phases = phases;
    if (changed) this.#trackChanged(media);
    if (pause) this.deps.pause(media);
  }

  nextBoundary(media: NodeId): number {
    const time = this.deps.currentTime(media);
    let next = Infinity;
    for (const track of this.#tracks.get(media)?.list ?? []) next = Math.min(next, track.nextBoundary(time));
    return next;
  }

  activeCaptions(media: NodeId): readonly VTTCue[] | undefined {
    let cues: VTTCue[] | undefined;
    for (const track of this.#tracks.get(media)?.list ?? []) {
      if (showingCaptions(track)) {
        cues ??= [];
        for (const cue of track.activeCues ?? []) cues.push(cue);
      }
    }
    return cues;
  }

  captionTime(media: NodeId): number { return this.deps.currentTime(media); }

  descriptors(id: NodeId, set: (name: string, value: string | null) => void): PropertyDescriptorMap {
    const attr = (name: string): string | undefined => this.deps.dom().nodes.get(id)?.attrs?.get(name);
    const desc = (item: PropertyDescriptor): PropertyDescriptor => ({ configurable: true, enumerable: true, ...item });
    const reflect = (name: string): PropertyDescriptor => desc({
      get: () => attr(name) ?? "",
      set: (value: unknown) => { set(name, coerceGuestString(value)); },
    });
    return {
      kind: desc({
        get: () => trackProperties(this.deps.dom().nodes.get(id)?.attrs).kind,
        set: (value: unknown) => set("kind", coerceGuestString(value)),
      }),
      label: reflect("label"),
      srclang: reflect("srclang"),
      src: desc({
        get: () => this.#element(id).src,
        set: (value: unknown) => set("src", coerceGuestString(value)),
      }),
      default: desc({
        get: () => attr("default") !== undefined,
        set: (value: unknown) => set("default", value ? "" : null),
      }),
      track: desc({
        get: () => {
          const owner = this.deps.dom().nodes.get(id)?.parent;
          if (owner != null) {
            const tag = this.deps.dom().nodes.get(owner)?.tag;
            if (tag === "audio" || tag === "video") void this.#sync(owner);
          }
          return this.#element(id).track;
        },
      }),
      readyState: desc({ get: () => this.#element(id).readyState }),
      NONE: desc({ value: 0 }),
      LOADING: desc({ value: 1 }),
      LOADED: desc({ value: 2 }),
      ERROR: desc({ value: 3 }),
    };
  }

  dispose(): void {
    this.#disposed = true;
    for (const state of this.#elements.values()) state.request?.abort();
    this.#tracks.clear();
    this.#elements.clear();
  }
}
