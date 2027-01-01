import { DocumentTiming, type TimelineEntry } from "./document-timing.js";
import { Event, EventTarget, type NetworkResourceTiming, type ResourceTimingSink } from "@browser-engine/guest";

type ResourceEntryData = NetworkResourceTiming & {
  readonly entryType: "resource";
  readonly duration: number;
  readonly workerStart: number;
  readonly connectStart: number;
  readonly connectEnd: number;
  readonly secureConnectionStart: number;
  readonly firstInterimResponseStart: number;
  readonly finalResponseHeadersStart: number;
  readonly serverTiming: readonly unknown[];
  readonly renderBlockingStatus: "non-blocking";
};

const resourceTimingToken = Symbol("resource timing entry");

class ResourceTimingEntry {
  readonly #data: ResourceEntryData;

  constructor(token: symbol, data: ResourceEntryData) {
    if (token !== resourceTimingToken) throw new TypeError("Illegal constructor");
    this.#data = data;
    Object.assign(this, data);
    Object.freeze(this);
  }

  get [Symbol.toStringTag](): string { return "PerformanceResourceTiming"; }

  toJSON(): ResourceEntryData { return { ...this.#data }; }
}

type ResourceEntry = ResourceEntryData & ResourceTimingEntry;
type ResourceEntries = {
  readonly [Symbol.toStringTag]: string;
  getEntries(): TimelineEntry[];
  getEntriesByName(name: string, type?: string): TimelineEntry[];
  getEntriesByType(type: string): TimelineEntry[];
};

function entriesByStart<T extends TimelineEntry>(entries: readonly T[]): T[] {
  return entries.slice().sort((a, b) => a.startTime - b.startTime);
}

export class ResourceTimingTimeline {
  readonly entryInterface = class PerformanceResourceTiming extends ResourceTimingEntry {};
  readonly #monotonicStart = performance.now();
  readonly timeOrigin = performance.timeOrigin + this.#monotonicStart;
  readonly document = new DocumentTiming(this);
  readonly #entries: ResourceEntry[] = [];
  readonly #overflow: ResourceEntry[] = [];
  readonly #subscribers = new Set<(entry: ResourceEntry) => void>();
  readonly #longTasks = new Set<(startTime: number, duration: number) => void>();
  #capacity = 250;

  get watchingTasks(): boolean { return this.#longTasks.size > 0; }

  observeTasks(listener: (startTime: number, duration: number) => void): () => void {
    this.#longTasks.add(listener);
    return () => { this.#longTasks.delete(listener); };
  }

  reportTask(start: number, elapsed: number): void {
    if (elapsed < 50) return;
    for (const listener of this.#longTasks) listener(this.#relative(start), Math.floor(elapsed));
  }
  #schedule?: (task: () => void) => void;
  #onFull?: () => void;
  #pendingOverflow = false;

  #relative(time: number): number {
    if (time === 0) return 0;
    return Math.max(0, Math.floor((time - this.#monotonicStart) * 10) / 10);
  }

  now = (): number => this.#relative(performance.now());

  report: ResourceTimingSink = (sample) => {
    const startTime = this.#relative(sample.startTime);
    const responseEnd = this.#relative(sample.responseEnd);
    const responseStart = this.#relative(sample.responseStart);
    const data: ResourceEntryData = {
      ...sample,
      entryType: "resource",
      startTime,
      duration: responseEnd - startTime,
      redirectStart: this.#relative(sample.redirectStart),
      redirectEnd: this.#relative(sample.redirectEnd),
      fetchStart: this.#relative(sample.fetchStart),
      domainLookupStart: this.#relative(sample.domainLookupStart),
      domainLookupEnd: this.#relative(sample.domainLookupEnd),
      requestStart: this.#relative(sample.requestStart),
      responseStart,
      responseEnd,
      workerStart: 0,
      connectStart: 0,
      connectEnd: 0,
      secureConnectionStart: 0,
      firstInterimResponseStart: 0,
      finalResponseHeadersStart: responseStart,
      serverTiming: Object.freeze([]),
      renderBlockingStatus: "non-blocking",
    };
    const entry = new this.entryInterface(resourceTimingToken, data) as ResourceEntry;
    for (const subscribe of this.#subscribers) subscribe(entry);
    if (this.#entries.length < this.#capacity && !this.#pendingOverflow) {
      this.#entries.push(entry);
    } else if (this.#schedule !== undefined) {
      this.#overflow.push(entry);
      if (!this.#pendingOverflow) {
        this.#pendingOverflow = true;
        this.#schedule(() => this.#flushOverflow());
      }
    }
  };

  #flushOverflow(): void {
    while (this.#overflow.length > 0) {
      if (this.#entries.length >= this.#capacity) this.#onFull?.();
      const room = this.#capacity - this.#entries.length;
      if (room <= 0) {
        this.#overflow.length = 0;
        break;
      }
      this.#entries.push(...this.#overflow.splice(0, room));
    }
    this.#pendingOverflow = false;
  }

  entries(): ResourceEntry[] {
    return entriesByStart(this.#entries);
  }

  clear = (): void => { this.#entries.length = 0; };

  resize = (value: number): void => { this.#capacity = value >>> 0; };

  bindEvents(schedule: (task: () => void) => void, onFull: () => void): void {
    this.#schedule = schedule;
    this.#onFull = onFull;
  }

  subscribe(listener: (entry: ResourceEntry) => void): () => void {
    this.#subscribers.add(listener);
    return () => this.#subscribers.delete(listener);
  }
}

export function installResourceTiming(sandbox: Record<string, unknown>, timeline: ResourceTimingTimeline, url: string): void {
  sandbox["PerformanceResourceTiming"] = timeline.entryInterface;
  const perf = timeline.document.install(sandbox, url) as {
    getEntries: () => TimelineEntry[];
    getEntriesByType: (type: unknown) => TimelineEntry[];
    onresourcetimingbufferfull?: ((event: Event) => void) | null;
    [key: string]: unknown;
  };
  sandbox["performance"] = perf;
  const events = new EventTarget();
  const schedule = (fn: () => void): void => {
    const later = sandbox["setTimeout"] as typeof setTimeout | undefined;
    (later ?? setTimeout)(fn, 0);
  };
  perf["now"] = timeline.now;
  perf["timeOrigin"] = timeline.timeOrigin;
  perf.getEntries = () =>
    [...timeline.document.entries(), ...timeline.entries()].sort((a, b) => a.startTime - b.startTime);
  perf.getEntriesByType = (type) =>
    String(type) === "resource" ? timeline.entries() : entriesByStart(timeline.document.entries().filter(row => row.entryType === String(type)));
  perf["getEntriesByName"] = (name: unknown, type?: unknown) =>
    (type === undefined ? perf.getEntries() : perf.getEntriesByType(type)).filter((entry) => entry.name === String(name));
  perf["clearResourceTimings"] = timeline.clear;
  perf["setResourceTimingBufferSize"] = timeline.resize;
  perf["addEventListener"] = events.addEventListener.bind(events);
  perf["removeEventListener"] = events.removeEventListener.bind(events);
  perf["dispatchEvent"] = events.dispatchEvent.bind(events);
  perf.onresourcetimingbufferfull = null;
  events.addEventListener("resourcetimingbufferfull", (event: Event) => {
    if (typeof perf.onresourcetimingbufferfull === "function") perf.onresourcetimingbufferfull(event);
  });
  timeline.bindEvents(schedule, () => {
    events.dispatchEvent(new Event("resourcetimingbufferfull"));
  });

  const token = Symbol();
  class TaskAttributionTiming {
    constructor(key: symbol) {
      if (key !== token) throw new TypeError("Illegal constructor");
      Object.freeze(this);
    }
    readonly name = "unknown";
    readonly entryType = "taskattribution";
    readonly startTime = 0;
    readonly duration = 0;
    readonly containerType = "window";
    readonly containerSrc = "";
    readonly containerId = "";
    readonly containerName = "";
    get [Symbol.toStringTag]() { return "TaskAttributionTiming"; }
    toJSON() { return { ...this }; }
  }
  class PerformanceLongTaskTiming {
    readonly name = "self";
    readonly entryType = "longtask";
    readonly attribution = Object.freeze([new TaskAttributionTiming(token)]);
    constructor(key: symbol, readonly startTime: number, readonly duration: number) {
      if (key !== token) throw new TypeError("Illegal constructor");
      Object.freeze(this);
    }
    get [Symbol.toStringTag]() { return "PerformanceLongTaskTiming"; }
    toJSON() { return { ...this, attribution: this.attribution.map(item => item.toJSON()) }; }
  }
  class PerformanceObserverEntryList implements ResourceEntries {
    readonly #records: TimelineEntry[];
    constructor(key: symbol, records: TimelineEntry[]) {
      if (key !== token) throw new TypeError("Illegal constructor");
      this.#records = records;
    }
    get [Symbol.toStringTag]() { return "PerformanceObserverEntryList"; }
    getEntries() { return this.#records.slice(); }
    getEntriesByName(name: string, type?: string) {
      return this.#records.filter(entry => entry.name === String(name) && (type === undefined || entry.entryType === String(type)));
    }
    getEntriesByType(type: string) { return this.#records.filter(entry => entry.entryType === String(type)); }
  }
  sandbox["PerformanceLongTaskTiming"] = PerformanceLongTaskTiming;
  sandbox["TaskAttributionTiming"] = TaskAttributionTiming;
  sandbox["PerformanceObserverEntryList"] = PerformanceObserverEntryList;

  class PerformanceObserver {
    static readonly supportedEntryTypes = Object.freeze(["longtask", "mark", "measure", "navigation", "paint", "resource"]);
    readonly #callback: (entries: ResourceEntries, observer: PerformanceObserver) => void;
    #unsubscribe: (() => void) | undefined;
    #unsubscribeTasks: (() => void) | undefined;
    #pending: TimelineEntry[] = [];
    readonly #types = new Set<string>();
    #scheduled = false;
    #observeKind: "type" | "entryTypes" | undefined;

    constructor(callback: (entries: ResourceEntries, observer: PerformanceObserver) => void) {
      if (typeof callback !== "function") throw new TypeError("PerformanceObserver requires a callback");
      this.#callback = callback;
    }

    observe(options: { type?: string; entryTypes?: string[]; buffered?: boolean } = {}): void {
      const { type, entryTypes, buffered } = options;
      if (type === undefined && entryTypes === undefined) throw new TypeError("Missing entry type");
      if (entryTypes !== undefined && (type !== undefined || buffered !== undefined)) {
        throw new TypeError("entryTypes cannot be combined with type or buffered");
      }
      const kind = type === undefined ? "entryTypes" : "type";
      if (this.#observeKind !== undefined && this.#observeKind !== kind) {
        throw new DOMException("The observer has a different entry type mode", "InvalidModificationError");
      }
      this.#observeKind = kind;
      const accepted = (type === undefined ? Array.from(entryTypes!, String) : [String(type)])
        .filter(item => PerformanceObserver.supportedEntryTypes.includes(item));
      if (!accepted.length) return;
      if (kind === "entryTypes") this.#types.clear();
      for (const item of accepted) this.#types.add(item);
      if (!this.#unsubscribe) {
        const receive = (entry: TimelineEntry): void => {
          if (!this.#types.has(entry.entryType)) return;
          this.#pending.push(entry);
          this.#scheduleDelivery();
        };
        const release = timeline.subscribe(receive);
        const releaseDocument = timeline.document.subscribe(receive);
        this.#unsubscribe = () => { release(); releaseDocument(); };
      }
      if (this.#types.has("longtask")) {
        this.#unsubscribeTasks ??= timeline.observeTasks((start, duration) => {
          this.#pending.push(new PerformanceLongTaskTiming(token, start, duration));
          this.#scheduleDelivery();
        });
      } else {
        this.#unsubscribeTasks?.();
        this.#unsubscribeTasks = undefined;
      }
      if (buffered) {
        const rows = type === "resource" ? timeline.entries() : timeline.document.entries(true).filter(row => row.entryType === type);
        this.#pending.push(...rows);
        this.#scheduleDelivery();
      }
    }

    disconnect(): void {
      this.#unsubscribeTasks?.();
      this.#unsubscribeTasks = undefined;
      this.#unsubscribe?.();
      this.#unsubscribe = undefined;
      this.#types.clear();
      this.#pending.length = 0;
    }

    takeRecords(): TimelineEntry[] {
      return entriesByStart(this.#pending.splice(0));
    }

    #scheduleDelivery(): void {
      if (this.#scheduled || this.#pending.length === 0) return;
      this.#scheduled = true;
      schedule(() => {
        this.#scheduled = false;
        const records = this.takeRecords();
        if (records.length === 0) return;
        this.#callback(new PerformanceObserverEntryList(token, records), this);
      });
    }
  }
  sandbox["PerformanceObserver"] = PerformanceObserver;
}
