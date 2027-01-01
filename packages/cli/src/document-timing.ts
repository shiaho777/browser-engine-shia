import { coerceGuestString } from "@browser-engine/guest";

export interface TimelineEntry {
  readonly name: string;
  readonly entryType: string;
  readonly startTime: number;
  readonly duration: number;
}

type Stage = "requestStart" | "responseStart" | "responseEnd" | "domInteractive" | "domContentLoadedEventStart" |
  "domContentLoadedEventEnd" | "domComplete" | "loadEventStart" | "loadEventEnd";

const documents = new WeakMap<object, DocumentTiming>();
const fields = ["unloadEventStart", "unloadEventEnd", "redirectStart", "redirectEnd", "fetchStart", "domainLookupStart",
  "domainLookupEnd", "connectStart", "connectEnd", "secureConnectionStart", "requestStart", "responseStart",
  "responseEnd", "domInteractive", "domContentLoadedEventStart", "domContentLoadedEventEnd", "domComplete",
  "loadEventStart", "loadEventEnd"];

export function recordDocumentTime(document: object, stage: Stage): void {
  documents.get(document)?.record(stage);
}

export class DocumentTiming {
  readonly #stages = new Map<string, number>();
  readonly #entries: TimelineEntry[] = [];
  readonly #observers = new Set<(entry: TimelineEntry) => void>();
  #navigation: TimelineEntry | undefined;
  #painted = false;
  #contentful = false;

  constructor(private readonly clock: { now(): number; timeOrigin: number }) {}

  record(stage: Stage): void {
    if (this.#stages.has(stage)) return;
    this.#stages.set(stage, this.clock.now());
    if (stage === "loadEventEnd" && this.#navigation) this.#notify(this.#navigation);
  }

  paint(contentful: boolean): void {
    if (this.#contentful || (this.#painted && !contentful)) return;
    const startTime = this.clock.now();
    const push = (name: string) => this.#append(Object.freeze({
      name, startTime, entryType: "paint", duration: 0, toJSON() { return { name, startTime, entryType: "paint", duration: 0 }; },
    }));
    if (!this.#painted) push("first-paint");
    if (contentful) push("first-contentful-paint");
    this.#painted = true;
    this.#contentful = contentful;
  }

  #notify(entry: TimelineEntry): void {
    for (const notify of this.#observers) notify(entry);
  }

  #append<T extends TimelineEntry>(entry: T): T {
    this.#entries.push(entry);
    this.#notify(entry);
    return entry;
  }

  subscribe(fn: (entry: TimelineEntry) => void): () => void {
    this.#observers.add(fn);
    return () => { this.#observers.delete(fn); };
  }

  entries(buffered = false): TimelineEntry[] {
    if (!this.#navigation || (buffered && !this.#stages.has("loadEventEnd"))) return this.#entries.slice();
    return [this.#navigation, ...this.#entries];
  }

  install(sandbox: Record<string, unknown>, url: string): Record<string, unknown> {
    const document = sandbox["document"];
    if (document && typeof document === "object") documents.set(document, this);
    const origin = this.clock.timeOrigin;
    const now = () => this.clock.now();
    const stages = this.#stages;
    const timing = { navigationStart: Math.floor(origin) };
    const navigation = {
      name: url, entryType: "navigation", type: "navigate", startTime: 0, initiatorType: "navigation",
      nextHopProtocol: "", workerStart: 0, redirectCount: 0, transferSize: 0, encodedBodySize: 0,
      decodedBodySize: 0, serverTiming: Object.freeze([]),
      get duration() { return stages.get("loadEventEnd") ?? 0; },
    };
    for (const field of fields) {
      Object.defineProperty(navigation, field, { enumerable: true, get: () => stages.get(field) ?? 0 });
      Object.defineProperty(timing, field, { enumerable: true, get: () =>
        stages.has(field) ? Math.floor(origin + stages.get(field)!) : field === "fetchStart" ? Math.floor(origin) : 0 });
    }
    const loading = now();
    Object.defineProperty(timing, "domLoading", { enumerable: true, value: Math.floor(origin + loading) });
    Object.defineProperty(navigation, "toJSON", { value: () => ({ ...navigation }) });
    Object.defineProperty(timing, "toJSON", { value: () => ({ ...timing }) });
    this.#navigation = Object.freeze(navigation);
    const valid = (value: unknown): number => {
      const n = Number(value);
      if (!Number.isFinite(n) || n < 0) throw new TypeError("Expected a non-negative finite time");
      return n;
    };
    class PerformanceMark {
      readonly entryType = "mark";
      readonly duration = 0;
      readonly name: string;
      readonly startTime: number;
      readonly detail: unknown;
      constructor(name: string, options?: { startTime?: number; detail?: unknown }) {
        if (name === undefined && !arguments.length) throw new TypeError("Missing mark name");
        this.name = String(name);
        if (Object.hasOwn(timing, this.name) && this.name !== "toJSON") throw new DOMException("Reserved mark name", "SyntaxError");
        this.startTime = options?.startTime === undefined ? now() : valid(options.startTime);
        this.detail = structuredClone(options?.detail ?? null);
        Object.freeze(this);
      }
      get [Symbol.toStringTag](): string { return "PerformanceMark"; }
      toJSON(): object { return { ...this }; }
    }
    const token = Symbol();
    class PerformanceMeasure {
      readonly entryType = "measure";
      constructor(key: symbol, readonly name: string, readonly startTime: number, readonly duration: number, readonly detail: unknown) {
        if (key !== token) throw new TypeError("Illegal constructor");
        Object.freeze(this);
      }
      get [Symbol.toStringTag](): string { return "PerformanceMeasure"; }
      toJSON(): object { return { ...this }; }
    }
    sandbox["PerformanceMark"] = PerformanceMark;
    sandbox["PerformanceMeasure"] = PerformanceMeasure;
    const point = (value: unknown): number => {
      if (typeof value !== "string") return valid(value);
      if (value === "navigationStart" || value === "fetchStart") return 0;
      if (value === "domLoading") return loading;
      if (fields.includes(value)) {
        if (!stages.has(value)) throw new DOMException("Navigation milestone unavailable", "InvalidAccessError");
        return stages.get(value)!;
      }
      for (let index = this.#entries.length - 1; index >= 0; index--) {
        const row = this.#entries[index]!;
        if (row.entryType === "mark" && row.name === value) return row.startTime;
      }
      throw new DOMException("Unknown mark", "SyntaxError");
    };
    const clear = (type: string, name: unknown): void => {
      const key = name === undefined ? undefined : coerceGuestString(name);
      let write = 0;
      for (const row of this.#entries) {
        if (row.entryType !== type || (key !== undefined && row.name !== key)) this.#entries[write++] = row;
      }
      this.#entries.length = write;
    };
    type Measure = { start?: number | string; end?: number | string; duration?: number; detail?: unknown };
    return {
      timing: Object.freeze(timing),
      mark: (...args: ConstructorParameters<typeof PerformanceMark>) => this.#append(new PerformanceMark(...args)),
      measure: (...args: [string, (string | Measure)?, string?]) => {
        if (!args.length) throw new TypeError("Missing measure name");
        const [name, input, endMark] = args;
        const opts = input && typeof input === "object" ? input : undefined;
        const { start, end, duration, detail } = opts ?? {};
        if ((opts && endMark !== undefined && [start, end, duration, detail].some(v => v !== undefined)) ||
            (duration !== undefined && (start === undefined) === (end === undefined)) ||
            (detail !== undefined && start === undefined && end === undefined)) throw new TypeError("Invalid measure options");
        const span = duration === undefined ? undefined : valid(duration);
        const from = start !== undefined ? point(start) : typeof input === "string" ? point(input) : undefined;
        const to = endMark !== undefined ? point(String(endMark)) : end !== undefined ? point(end) :
          span !== undefined && from !== undefined ? from + span : now();
        const begin = from ?? (span === undefined ? 0 : to - span);
        return this.#append(new PerformanceMeasure(token, String(name), begin, to - begin, structuredClone(detail ?? null)));
      },
      clearMarks: (name?: unknown) => clear("mark", name),
      clearMeasures: (name?: unknown) => clear("measure", name),
    };
  }
}
