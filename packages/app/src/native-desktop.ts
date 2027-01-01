import { enableWindowExchange } from "./renderer-group.js";
import { SurfaceCompositor } from "./compositor.js";
import { releasePatch, windowPatch } from "./patch-exchange.js";
import { rasterMemory, releaseRasterStorage } from "./renderer-memory.js";
import { isMarkedAsUntransferable } from "node:worker_threads";
import { openWindow } from "./window-process.js";
import { createInterface } from "node:readline";
import { Readable, Writable } from "node:stream";
import { markVideoFramePresented, readVideoFrame, setVideoFrameClock } from "@browser-engine/cli/transport";
import type { VideoFrameRing, VideoPresentation } from "@browser-engine/cli";
import type { JourneySnapshot, TextInputArea } from "@browser-engine/ipc";

import type { EngineViewport } from "./host-api.js";
import { NativeAudio } from "./native-audio.js";
import { videoScenePatch, type VideoScene } from "./media-scene.js";
import { createAppShell, type AppServerOptions } from "./server.js";
import type { FrameInfo, TabInfo } from "./shell-protocol.js";

const SURFACE = 1;
const HOME = 27;
const RETAIN = 28;
const RECALL = 29;
const SCROLL = 30;
const MAPPED = 31;
const SURFACE_PATCH = 23;
const JOURNEY_RESET = 24;
const RECOVER = 25;
const LOCATION = 2;
const ERROR = 3;
const INPUT_AREA = 4;
const VIDEO_SCENE = 9;
const VIDEO_FRAME = 10;
const JOURNEY_CLICK = 11;
const JOURNEY_CAPTURE = 12;
const JOURNEY_KEY = 13;
const VIDEO_SCENE_PATCH = 14;
const CURSOR = 15;
const JOURNEY_POINTER = 16;
const JOURNEY_BUTTON = 17;
const CLIPBOARD = 18;
const JOURNEY_CLIPBOARD = 19;
const JOURNEY_VISIBILITY = 20;
const JOURNEY_TOUCH = 21;
const BOOKMARK = 22;
const MAX_CLIPBOARD_BYTES = 8 * 1024 * 1024;
const POINTER_PHASES = ["down", "up", "cancel"] as const;
const TOUCH_PHASES = ["down", "move", "up", "cancel"] as const;
const CURSORS = ["default", "pointer", "text"];
const PAGE_KEYS = [
  "Enter", "NumpadEnter", "Tab", "ArrowUp", "ArrowDown", "Home", "End", "Backspace",
  "ArrowLeft", "ArrowRight", "Delete", "KeyZ", "KeyY", "KeyA",
  "PageUp", "PageDown", "Space",
];
const NATIVE_STOP_GRACE_MS = 1000;

interface PresentedFrame {
  readonly scrollY?: number;
  readonly generation?: string;
  readonly token: number;
  readonly tab: number;
  readonly seq: number;
  readonly url: string;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
  readonly sentAt: number;
  readonly inspection?: { readonly frameRev: number; readonly state: JourneySnapshot };
}

interface DesktopEditor {
  readonly tab: number;
  readonly url: string;
  readonly nodeId: string;
}

interface VideoSample {
  readonly time: number;
  readonly index: number;
  readonly pixels: Uint8Array;
  readonly width: number;
  readonly height: number;
  readonly ring?: VideoFrameRing;
}

interface VideoPlane {
  readonly scene: VideoScene;
  readonly key: string;
  readonly revision: number;
  readonly base: PresentedFrame;
  time: number;
  confirmed: VideoSample | undefined;
  confirmedToken?: number;
  pending: { readonly token: number; readonly mediaTime: number; readonly audioTime?: number; readonly sentAt: number;
    readonly sample: VideoSample } | null;
}

function frameForVideo(presentation: VideoPresentation, audioTime: number | undefined, after: number) {
  const { ring, nextRing, track, mediaTime, clockAt } = presentation;
  const clock = track.playing ? mediaTime + Math.max(0, performance.timeOrigin + performance.now() - clockAt) * track.rate / 1000 : mediaTime;
  const time = Math.min(track.bufferedEnd - 0.001, track.playing ? audioTime ?? clock : clock);
  if (track.playing && Number.isFinite(time)) {
    setVideoFrameClock(ring, time);
    if (nextRing !== undefined) setVideoFrameClock(nextRing, time);
  }
  if (nextRing !== undefined && time >= nextRing.start) {
    const next = readVideoFrame(nextRing, time, after);
    if (next !== undefined) return { ...next, width: nextRing.width, height: nextRing.height, ring: nextRing };
  }
  const frame = readVideoFrame(ring, time, after);
  return frame === undefined ? undefined : { ...frame, width: ring.width, height: ring.height, ring };
}

function littleEndianPacket(kind: number, length: number, width = 0, height = 0, token = 0): Buffer {
  const header = Buffer.alloc(20);
  header.writeUInt32LE(kind, 0);
  header.writeUInt32LE(width, 4);
  header.writeUInt32LE(height, 8);
  header.writeUInt32LE(token, 12);
  header.writeUInt32LE(length, 16);
  return header;
}

function cleanString(text: string): string {
  return text.replaceAll("\0", "").slice(0, 2048);
}

function readJourneySelectors(): readonly string[] | null {
  const input = process.env["SHIA_NATIVE_JOURNEY_SELECTORS"];
  if (input === undefined) return null;
  const selectors: unknown = JSON.parse(input);
  if (!Array.isArray(selectors) || selectors.length > 100 ||
      !selectors.every((selector: unknown) => typeof selector === "string" && selector.length > 0 && selector.length <= 512)) {
    throw new Error("Invalid native journey selectors");
  }
  return selectors as string[];
}

export async function runDesktop(options: AppServerOptions, initialUrl?: string, window = openWindow()): Promise<number> {
  const journey = process.env["SHIA_NATIVE_JOURNEY"] === "1";
  const journeySelectors = journey ? readJourneySelectors() : null;
  const { child } = window;
  const surfacePipe = child.stdin;
  const audioPipe = child.stdio[3];
  if (surfacePipe === null || child.stdout === null || !(audioPipe instanceof Writable)) throw new Error("Shia window transport is missing.");
  const surfaceBlocked = () => surfacePipe.writableNeedDrain || surfacePipe.destroyed;
  const windowSocket = () => (child.stdout as { _handle?: { fd?: number } } | null)?._handle?.fd;
  const submitted = new Map<number, Uint8Array>();
  let mappedWindow = false;
  if ((windowSocket() ?? -1) >= 3 && !journeySelectors && rasterMemory()?.sendPatchFd) enableWindowExchange();
  const windowEvents = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const journeyCommands = journey ? createInterface({ input: process.stdin, crlfDelay: Infinity }) : null;
  const captures = child.stdio[4];
  if (journey && captures instanceof Readable) captures.pipe(process.stdout, { end: false });
  const shell = createAppShell({ ...options, waitForViewport: true }, initialUrl);
  const trace = process.env["SHIA_RENDER_TRACE"] === "1";
  const frames = new Map<number, FrameInfo>();
  const pendingCuts = new Map<number, { readonly tab: TabInfo; readonly cutId: string }>();
  let tabs: readonly TabInfo[] = [];
  let markIndex = 0;
  let marked = false;
  let viewport: EngineViewport | null = null;
  let requestedViewport: EngineViewport | null = null;
  let viewportQueued = false;
  let input: Promise<void> = Promise.resolve();
  let pendingPointer: { verb: string; parts: string[]; tab: TabInfo } | null = null;
  let cursor = 0;
  let readingSurface: number | undefined;
  const surfaceRequests = new Map<number, ReturnType<typeof shell.surface>>();
  let inspectionTimer: ReturnType<typeof setTimeout> | undefined;
  let location = "";
  let waiting: PresentedFrame | null = null;
  let spare: PresentedFrame | undefined;
  let departing: PresentedFrame | undefined;
  let spareTimeout: NodeJS.Timeout | undefined;
  const compositor = new SurfaceCompositor();
  let retryCompositorAt = 0;
  let displayEpoch = 0;
  let watchdog: NodeJS.Timeout | undefined;
  let retryDisplay: NodeJS.Timeout | undefined;
  let surfaceRetry: NodeJS.Timeout | undefined;
  let surfaceDelay = 0;
  let missedReceipts = 0;
  let queriedToken = 0;
  let backpressured = false;
  let videoInterval = 0;
  let presented: PresentedFrame | null = null;
  let plane: VideoPlane | null = null;
  let replay: { base: PresentedFrame; key: string; revision: number; sample: VideoSample } | undefined;
  let windowVisible = true;
  let rendererReady = true;
  let availabilityProbe: NodeJS.Timeout | undefined;
  let videoTimer: ReturnType<typeof setInterval> | null = null;
  let nextToken = 0;
  const issueToken = () => nextToken = ((nextToken + 1) >>> 0) || 1;
  let stopping = false;
  let stopTimer: ReturnType<typeof setTimeout> | undefined;
  let forcedWindowExit = false;
  let regularClose = false;
  let interrupted = false;
  let homeProgram = false;
  let editor: DesktopEditor | null = null;
  let composing: DesktopEditor | null = null;
  let pressTab: TabInfo | null = null;
  const touchTabs = new Map<number, TabInfo>();
  let inputArea = "";

  const active = (): TabInfo | undefined => tabs.find((tab) => tab.active);
  const record = (event: string, fields: Record<string, unknown>): void => {
    if (trace) console.error("[shia-desktop]", JSON.stringify({ event, ...fields }));
  };
  if (journey) record("journey-window", { pid: child.pid });

  const discardSurface = (pixels: Uint8Array | null) => {
    const storage = pixels?.buffer;
    if (storage instanceof ArrayBuffer && storage.byteLength >= 65536 && !isMarkedAsUntransferable(storage)) {
      releaseRasterStorage(storage);
    }
  };

  const sendTo = (pipe: Writable, kind: number, bytes: Uint8Array | readonly Uint8Array[], width = 0, height = 0, token = 0): void => {
    if (stopping || pipe.destroyed) return;
    const parts = bytes instanceof Uint8Array ? [bytes] : bytes;
    pipe.cork();
    pipe.write(littleEndianPacket(kind, parts.reduce((length, part) => length + part.byteLength, 0), width, height, token));
    for (const part of parts) {
      const storage = part.buffer;
      if ((kind === SURFACE || kind === SURFACE_PATCH || kind === SCROLL) && part.byteLength >= 65536 &&
          storage instanceof ArrayBuffer && !isMarkedAsUntransferable(storage)) {
        pipe.write(part, () => releaseRasterStorage(storage));
      } else pipe.write(part);
    }
    pipe.uncork();
  };
  const send = sendTo.bind(null, surfacePipe);
  function evictSpare(): void {
    clearTimeout(spareTimeout);
    if (spare) send(RETAIN, [], 0, 0, 0);
    spare = departing = undefined;
  }
  function retainDeparting(): void {
    const prior = departing;
    departing = undefined;
    if (!prior || prior.tab === active()?.id || frames.get(prior.tab)?.seq !== prior.seq ||
        prior.width !== viewport?.width || prior.height !== viewport.height || prior.dpr !== (viewport.devicePixelRatio ?? 1)) return;
    send(RETAIN, [], 0, 0, prior.token);
    spare = prior;
    clearTimeout(spareTimeout);
    spareTimeout = setTimeout(evictSpare, 12000).unref();
  }
  const audio = new NativeAudio(sendTo.bind(null, audioPipe), (tab, key, start, revision) => shell.audio(tab, key, start, revision), record);

  journeyCommands?.on("line", (line) => {
    const [action, value, ...coordinates] = line.split(" ");
    const token = Number(value);
    if (!Number.isSafeInteger(token) || token <= 0 || token > 0xffffffff) return;
    if (action === "reset" && coordinates.length === 1) {
      const kind = ["targets", "device", "lost"].indexOf(coordinates[0]!);
      if (kind >= 0) send(JOURNEY_RESET, Buffer.alloc(0), kind, 0, token);
    } else if (action === "capture" && coordinates.length === 0) {
      send(JOURNEY_CAPTURE, Buffer.alloc(0), 0, 0, token);
    } else if ((action === "hide" || action === "show") && coordinates.length === 0) {
      send(JOURNEY_VISIBILITY, Buffer.alloc(0), Number(action === "show"), 0, token);
    } else if (action === "copy" || action === "cut" || action === "paste") {
      const data = coordinates[0];
      if (coordinates.length > (action === "paste" ? 1 : 0) ||
          (data !== undefined && (data.length > 2 * MAX_CLIPBOARD_BYTES || !/^(?:[a-f\d]{2})*$/i.test(data)))) return;
      const source = action === "copy" ? 0 : action === "cut" ? 3 : data === undefined ? 1 : 2;
      send(JOURNEY_CLIPBOARD, Buffer.from(data ?? "", "hex"), source, process.platform === "darwin" ? 2 : 1, token);
    } else if (action === "key" && coordinates.length <= 2 && coordinates[0] !== undefined) {
      const index = PAGE_KEYS.indexOf(coordinates[0]);
      const modifiers = Number(coordinates[1] ?? 0);
      if (index >= 0 && Number.isSafeInteger(modifiers) && modifiers >= 0 && modifiers <= 15) {
        send(JOURNEY_KEY, Uint8Array.of(index), modifiers, 0, token);
      }
    } else if (action === "touch" && (coordinates.length === 4 || coordinates.length === 5) && viewport !== null) {
      const [phase, rawX, rawY, rawPressure, rawPointerId] = coordinates;
      const index = TOUCH_PHASES.findIndex(value => value === phase);
      const x = Number(rawX);
      const y = Number(rawY);
      const pressure = Number(rawPressure);
      const pointerId = Number(rawPointerId ?? 3);
      if (index < 0 || ![x, y, pressure].every(Number.isFinite) || pressure < 0 || pressure > 1 ||
          !Number.isSafeInteger(pointerId) || pointerId < 3 || pointerId > 0x7fffffff ||
          (phase === "down" && (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height))) return;
      const payload = Buffer.alloc(12);
      payload.writeFloatLE(x, 0);
      payload.writeFloatLE(y, 4);
      payload.writeFloatLE(pressure, 8);
      send(JOURNEY_TOUCH, payload, index, pointerId, token);
    } else if (viewport !== null) {
      const phase = POINTER_PHASES.findIndex((value) => value === action);
      if (action !== "click" && action !== "move" && action !== "leave" && phase < 0) return;
      const leave = action === "leave" || action === "cancel";
      const buttonArgument = (action === "down" || action === "up") && coordinates.length === 3;
      if (!buttonArgument && coordinates.length !== (leave ? 0 : 2)) return;
      const button = Number(coordinates[2] ?? 0);
      if (button !== 0 && button !== 1 && button !== 2) return;
      const x = leave ? -1 : Number(coordinates[0]);
      const y = leave ? -1 : Number(coordinates[1]);
      if (!leave && (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height)) return;
      const payload = Buffer.alloc(action === "click" ? 8 : 9);
      payload.writeFloatLE(x, 0);
      payload.writeFloatLE(y, 4);
      if (payload.length > 8) payload[8] = phase >= 0 ? phase : Number(leave);
      const kind = phase >= 0 ? JOURNEY_BUTTON : action === "click" ? JOURNEY_CLICK : JOURNEY_POINTER;
      send(kind, payload, button, 0, token);
    }
  });

  function setInputArea(area: TextInputArea | null): void {
    if (area === null || viewport === null) {
      inputArea = "";
      return;
    }
    const x = Math.max(0, Math.min(viewport.width - 1, Math.floor(area.x)));
    const y = Math.max(0, Math.min(viewport.height - 1, Math.floor(area.y)));
    const width = Math.max(1, Math.min(viewport.width - x, Math.ceil(area.width)));
    const height = Math.max(1, Math.min(viewport.height - y, Math.ceil(area.height)));
    const coordinates = [x, y, width, height];
    const next = coordinates.join(" ");
    if (next === inputArea) return;
    inputArea = next;
    const payload = Buffer.alloc(16);
    coordinates.forEach((coordinate, i) => payload.writeUInt32LE(coordinate, i * 4));
    send(INPUT_AREA, payload);
    if (journey) record("input-area", { x, y, width, height });
  }

  function setEditor(tab: TabInfo, field: { nodeId: string } | null, area: TextInputArea | null): void {
    const current = active();
    editor = field === null || current?.id !== tab.id ? null
      : { tab: current.id, url: current.url, nodeId: field.nodeId };
    setInputArea(editor === null ? null : area);
  }

  async function finishCut(tab: TabInfo, id: string, written: boolean): Promise<void> {
    if (!tabs.some((candidate) => candidate.id === tab.id && candidate.url === tab.url)) return;
    const target = active();
    const stillActive = target?.id === tab.id && target.url === tab.url;
    const response = await shell.act(tab.id, "finish-cut", { cutId: id, written: written && stillActive });
    if (stillActive) {
      const field = "editor" in response ? response.editor : null;
      setEditor(tab, field, field?.area ?? null);
    }
  }

  const reportError = (error: unknown): void => {
    if (stopping) return;
    const message = error instanceof Error ? error.message : String(error);
    console.error(message);
    send(ERROR, Buffer.from(cleanString(message)));
  };

  function scheduleVideo(rate: number): void {
    const interval = rate > 0 && windowVisible ? Math.max(8, Math.floor(1000 / Math.min(120, rate * 1.5))) : 0;
    if (interval === videoInterval) return;
    videoInterval = interval;
    if (videoTimer !== null) clearInterval(videoTimer);
    videoTimer = interval ? setInterval(paintVideo, interval) : null;
  }

  function invalidateDisplay(reason: string, redraw = true, keepCompositor = false): void {
    clearTimeout(surfaceRetry);
    surfaceRetry = undefined;
    surfaceDelay = 0;
    if (reason !== "active-document-change") evictSpare();
    displayEpoch++;
    readingSurface = undefined;
    clearTimeout(retryDisplay);
    retryDisplay = undefined;
    clearTimeout(watchdog);
    watchdog = undefined;
    record("display-invalidated", { reason, epoch: displayEpoch, token: waiting?.token ?? presented?.token });
    waiting = null;
    presented = null;
    stopVideo();
    replay = undefined;
    if (!keepCompositor) compositor.close();
    if (redraw && windowVisible && !stopping) updateWindow();
  }

  function recoverDisplay(reason: string): void {
    if (!rendererReady) return;
    const prior = waiting ?? presented;
    const tab = active();
    const frame = tab && frames.get(tab.id);
    if (plane && !stopping && windowVisible && tab && !tab.loading && !tab.crashed && frame) {
      const { base, key, revision, pending, confirmed } = plane;
      const sample = pending?.sample ?? confirmed;
      const output = shell.video(tab.id);
      const sameScene = output?.scene.id === plane.scene.id && output.presentation.track.key === key &&
        output.presentation.track.revision === revision;
      if (sample && sameScene && base.tab === tab.id && base.url === tab.url && base.url === frame.url && frame.width === base.width && frame.height === base.height &&
          base.width === viewport?.width && base.height === viewport.height && base.dpr === (viewport.devicePixelRatio ?? 1)) {
        invalidateDisplay(reason, false);
        replay = { base: { ...base, seq: frame.seq }, key, revision, sample };
        updateWindow();
        return;
      }
    }
    if (!prior?.generation || !tab || tab.loading || tab.crashed || !frame || plane ||
        stopping || !windowVisible || prior.tab !== tab.id || prior.url !== tab.url || prior.url !== frame.url ||
        prior.seq !== frame.seq || viewport?.width !== prior.width || viewport.height !== prior.height ||
        (viewport.devicePixelRatio ?? 1) !== prior.dpr) return invalidateDisplay(reason);
    const interrupted = readingSurface !== undefined;
    invalidateDisplay(reason, false, true);
    if (interrupted) compositor.suspend();
    const epoch = displayEpoch;
    readingSurface = epoch;
    const width = Math.round(prior.width * prior.dpr);
    const height = Math.round(prior.height * prior.dpr);
    void compositor.restoreParts({ generation: prior.generation, width, height }).then(output => {
      const current = active();
      if (!output || epoch !== displayEpoch || stopping || !windowVisible || waiting ||
          current?.id !== prior.tab || current.url !== prior.url || current.loading || current.crashed ||
          frames.get(prior.tab) !== frame || !surfacePipe || surfacePipe.destroyed || surfacePipe.writableNeedDrain ||
          output.reduce((size, part) => size + part.byteLength, 0) !== width * height * 4 || shell.video(prior.tab)) {
        if (output) for (const part of output) discardSurface(part);
        return;
      }
      waiting = { ...prior, token: issueToken(), sentAt: performance.now() };
      record("compositor-restored", { token: waiting.token, previous: prior.token, reason });
      send(SURFACE, output, width, height, waiting.token);
      watchPresentation();
    }).catch(error => {
      if (displayEpoch === epoch) reportError(error);
    }).finally(() => {
      if (epoch !== readingSurface) return;
      readingSurface = undefined;
      if (!waiting) updateWindow();
    });
  }

  function checkAvailability(delay = 1500): void {
    clearTimeout(availabilityProbe);
    availabilityProbe = undefined;
    if (rendererReady || !windowVisible || stopping) return;
    availabilityProbe = setTimeout(() => {
      if (rendererReady || !windowVisible || stopping) return;
      if (!surfaceBlocked()) send(RECOVER, Buffer.alloc(0));
      checkAvailability(Math.min(10000, delay * 2));
    }, delay).unref();
  }

  function watchPresentation(): void {
    if (watchdog || !rendererReady || !windowVisible || stopping) return;
    const oldest = Math.min(waiting?.sentAt ?? Infinity, plane?.pending?.sentAt ?? Infinity);
    if (!Number.isFinite(oldest)) return;
    watchdog = setTimeout(() => {
      watchdog = undefined;
      if (stopping || !windowVisible) return;
      const sent = Math.min(waiting?.sentAt ?? Infinity, plane?.pending?.sentAt ?? Infinity);
      if (sent + 2500 > performance.now()) return watchPresentation();
      const token = plane?.pending?.token ?? waiting?.token;
      if (token && token !== queriedToken && !surfaceBlocked()) {
        queriedToken = token;
        record("renderer-recovery-request", { token });
        send(RECOVER, Buffer.alloc(0), 0, 0, token);
        watchdog = setTimeout(() => {
          watchdog = undefined;
          watchPresentation();
        }, 250).unref();
        return;
      }
      missedReceipts++;
      if (missedReceipts <= 2) recoverDisplay("presentation-timeout");
      else {
        invalidateDisplay("presentation-timeout", false);
        if (missedReceipts === 3) reportError(new Error("Window did not acknowledge presentation"));
        retryDisplay = setTimeout(() => {
          retryDisplay = undefined;
          if (!stopping && windowVisible) updateWindow();
        }, Math.min(8000, 500 * 2 ** Math.min(missedReceipts - 3, 4))).unref();
      }
    }, Math.max(1, oldest + 2500 - performance.now())).unref();
  }

  function stopVideo(): void {
    plane = null;
    scheduleVideo(0);
  }

  function paintVideo(): void {
    if (!windowVisible || !rendererReady || retryDisplay || surfaceBlocked()) return;
    const current = plane;
    const tab = active();
    if (current === null || tab?.id !== current.base.tab || tab.url !== current.base.url || tab.loading || tab.crashed
        || current.base.width !== viewport?.width || current.base.height !== viewport.height) return;
    const output = shell.video(tab.id);
    if (output?.scene.id !== current.scene.id || output.presentation.track.key !== current.key || output.presentation.track.revision !== current.revision) {
      updateWindow();
      return;
    }
    if (current.pending !== null || waiting !== null) return;
    const audioPosition = audio.position(tab.id, current.key, current.revision);
    const frame = frameForVideo(output.presentation, audioPosition?.mediaTime, current.time);
    if (frame === undefined) return;
    const prefix = Buffer.alloc(4);
    prefix.writeUInt32LE(current.base.token);
    current.time = frame.time;
    current.pending = { token: issueToken(), mediaTime: frame.time, sentAt: performance.now(),
      sample: frame,
      ...(audioPosition?.reported === true ? { audioTime: audioPosition.mediaTime } : {}) };
    send(VIDEO_FRAME, [prefix, frame.pixels], frame.width, frame.height, current.pending.token);
    watchPresentation();
  }

  const updateWindow = (): void => {
    const tab = active();
    if (stopping || !rendererReady || !windowVisible || retryDisplay || surfacePipe.destroyed || viewport === null || tab === undefined) return;
    if (surfacePipe.writableNeedDrain) {
      backpressured = true;
      return;
    }
    const title = cleanString(tab.title);
    const address = cleanString(tab.url);
    const label = "Shia — " + title + "\0" + address;
    if (label !== location || marked !== tab.bookmarked) {
      location = label;
      marked = tab.bookmarked;
      send(LOCATION, Buffer.from(label), Number(marked));
    }
    const frame = frames.get(tab.id);
    if (readingSurface !== undefined || waiting !== null || frame === undefined || frame.url !== tab.url
        || frame.width !== viewport.width || frame.height !== viewport.height) return;
    clearTimeout(surfaceRetry);
    surfaceRetry = undefined;
    const output = tab.loading || tab.crashed ? null : shell.video(tab.id);
    const scale = viewport.devicePixelRatio ?? 1;
    const recovery = replay;
    replay = undefined;
    const width = Math.round(frame.width * scale);
    const height = Math.round(frame.height * scale);
    if (output !== null && output.scene.overlay.width === width && output.scene.overlay.height === height) {
      const { scene, presentation } = output;
      const { key, revision } = presentation.track;
      const current = plane;
      const reuse = current !== null && current.key === key && current.revision === revision
        && current.base.tab === tab.id && current.base.url === tab.url && current.base.dpr === scale
        && current.base.width === frame.width && current.base.height === frame.height;
      if (reuse && (current.scene.id === scene.id || current.pending !== null)) {
        if (current.scene.id === scene.id && current.base.seq !== frame.seq) {
          const base = { ...current.base, seq: frame.seq };
          plane = { ...current, base };
          if (presented?.token === base.token) presented = base;
        }
        scheduleVideo(presentation.track.playing ? presentation.ring.frameRate : 0);
        return;
      }
      const audioPosition = audio.position(tab.id, key, revision);
      const fallback = recovery && recovery.key === key && recovery.revision === revision &&
        recovery.base.tab === tab.id && recovery.base.url === tab.url && recovery.base.seq === frame.seq &&
        recovery.base.width === frame.width && recovery.base.height === frame.height && recovery.base.dpr === scale
        ? recovery.sample : undefined;
      const first: VideoSample | undefined = reuse ? undefined :
        frameForVideo(presentation, audioPosition?.mediaTime, fallback?.time ?? -Infinity) ?? fallback;
      if (first && first === fallback) record("video-replay", { tab: tab.id, time: first.time, revision });
      if (first !== undefined || reuse) {
        const base = { token: issueToken(), tab: tab.id, seq: frame.seq, url: frame.url,
          width: frame.width, height: frame.height, dpr: scale, sentAt: performance.now() };
        const pending = first === undefined ? null : { token: issueToken(), mediaTime: first.time, sentAt: performance.now(),
          sample: first,
          ...(audioPosition?.reported === true ? { audioTime: audioPosition.mediaTime } : {}) };
        const patchBase = reuse && current.base.dpr === scale && presented?.token === current.base.token ? current : null;
        const patchStarted = trace && patchBase !== null ? performance.now() : 0;
        const patch = patchBase === null ? undefined
          : videoScenePatch(scene, patchBase.scene.id, patchBase.base.token, patchBase.scene.overlay);
        const overlayPreparationMs = patchStarted === 0 ? undefined : performance.now() - patchStarted;
        waiting = base;
        plane = { scene, key, revision, base, time: first?.time ?? current!.time, pending,
          confirmed: reuse ? current.confirmed : undefined,
          ...(reuse && current.confirmedToken ? { confirmedToken: current.confirmedToken } : {}) };
        if (patch !== undefined) {
          send(VIDEO_SCENE_PATCH, patch.bytes, width, height, base.token);
        } else {
          const prefix = Buffer.alloc(28);
          if (first !== undefined && pending !== null) {
            prefix.writeUInt32LE(first.width, 0);
            prefix.writeUInt32LE(first.height, 4);
            prefix.writeUInt32LE(pending.token, 8);
          }
          scene.rect.forEach((value, index) => prefix.writeFloatLE(value, 12 + index * 4));
          const { buffer, byteOffset, byteLength } = scene.overlay.pixels;
          const overlay = new Uint8Array(buffer, byteOffset, byteLength);
          send(VIDEO_SCENE, first === undefined ? [prefix, overlay] : [prefix, overlay, first.pixels], width, height, base.token);
        }
        record("video-scene", { tab: tab.id, token: base.token, rect: scene.rect, width, height, reusedFrame: reuse, mapped: !!output.presentation.ring.region,
          overlayBytes: patch?.pixelBytes ?? scene.overlay.pixels.byteLength,
          ...(overlayPreparationMs === undefined ? {} : { overlayPreparationMs }),
          ...(patch === undefined ? {} : { baseToken: patchBase!.base.token, overlayRects: patch.bytes.readUInt32LE(4),
            overlayPatchSource: patch.source }) });
        watchPresentation();
        scheduleVideo(presentation.track.playing ? presentation.ring.frameRate : 0);
        return;
      }
    }
    if (plane?.base.tab === tab.id && plane.base.url === tab.url && plane.base.seq === frame.seq &&
        plane.base.dpr === scale && !tab.loading && !tab.crashed) return;
    const alreadyPresented = plane === null && presented?.tab === tab.id && presented.seq === frame.seq && presented.dpr === scale;
    const needsInspection = journeySelectors !== null && !tab.loading && /^https?:/.test(frame.url) && presented?.inspection === undefined;
    if (alreadyPresented && !needsInspection) return;

    if (spare && !tab.loading && !tab.crashed && !output && !journey && spare.tab === tab.id &&
        spare.url === tab.url && frame.seq === spare.seq && spare.width === frame.width && spare.height === frame.height && spare.dpr === scale) {
      const prior = spare;
      spare = undefined;
      clearTimeout(spareTimeout);
      stopVideo();
      retainDeparting();
      waiting = { ...prior, token: issueToken(), sentAt: performance.now() };
      const payload = Buffer.allocUnsafe(4);
      payload.writeUInt32LE(prior.token);
      send(RECALL, payload, width, height, waiting.token);
      record("texture-recall", { tab: tab.id, token: waiting.token, previous: prior.token });
      watchPresentation();
      return;
    }
    if (homeProgram && frame.compiledHome && frame.homeReference && !tab.loading && !tab.crashed) {
      stopVideo();
      surfaceDelay = 0;
      waiting = { token: issueToken(), tab: tab.id, seq: frame.seq, url: frame.url,
        width: frame.width, height: frame.height, dpr: scale, sentAt: performance.now() };
      record("surface-composition", { token: waiting.token, compiledHome: true, reference: true,
        rendererBytes: 0, windowBytes: 32, fullBytes: width * height * 4, patch: false });
      retainDeparting();
      send(HOME, Buffer.from(frame.homeReference, "hex"), width, height, waiting.token);
      watchPresentation();
      return;
    }
    const epoch = displayEpoch;
    readingSurface = epoch;
    const useCompositor = !frame.compiledHome && performance.now() >= retryCompositorAt;
    let retryFull = false;
    const base = useCompositor && plane === null && presented?.tab === tab.id && presented.url === frame.url && presented.generation &&
      presented.width === frame.width && presented.height === frame.height && presented.dpr === scale &&
      !compositor.needsFullFrame({ generation: presented.generation, width: Math.round(frame.width * scale),
        height: Math.round(frame.height * scale) }) ? presented : null;
    const previous = surfaceRequests.get(tab.id);
    const request = previous ?? shell.surface(tab.id, frame.compiledHome ? null : journeySelectors, base?.generation ?? null,
      mappedWindow && useCompositor && submitted.size < 4);
    let leased: Uint8Array | undefined;
    surfaceRequests.set(tab.id, request);
    void request.then(async (surface) => {
      if (previous) {
        retryFull = true;
        return;
      }
      if (surface.pixels?.buffer instanceof SharedArrayBuffer) leased = surface.pixels;
      if (epoch !== displayEpoch || stopping || !windowVisible || surface.pixels === null || active()?.id !== tab.id || frames.get(tab.id) !== frame
          || viewport?.width !== frame.width || viewport.height !== frame.height
          || surface.width !== Math.round(frame.width * (viewport.devicePixelRatio ?? 1))
          || surface.height !== Math.round(frame.height * (viewport.devicePixelRatio ?? 1))) {
        discardSurface(surface.pixels);
        return;
      }
      if (!surface.patch && surface.pixels.byteLength !== surface.width * surface.height * 4) throw new Error("Invalid renderer surface.");
      const inspection = surface.journey?.url === frame.url ? { frameRev: surface.frameRev, state: surface.journey } : undefined;
      if (alreadyPresented && inspection === undefined) {
        discardSurface(surface.pixels);
        inspectionTimer ??= setTimeout(() => {
          inspectionTimer = undefined;
          updateWindow();
        }, 50);
        inspectionTimer.unref();
        return;
      }
      clearTimeout(inspectionTimer);
      inspectionTimer = undefined;
      const bytes = surface.pixels.byteLength;
      const current = () => epoch === displayEpoch && !stopping && windowVisible && active()?.id === tab.id &&
        frames.get(tab.id) === frame && !waiting && viewport?.width === frame.width && viewport.height === frame.height &&
        (viewport.devicePixelRatio ?? 1) === scale && (!base || presented === base);
      if (leased && (!surface.patch || base) && current() && mappedWindow && !surfaceBlocked()) {
        const fd = windowSocket();
        const patch = windowPatch(leased, base?.token ?? 0, surface.width, surface.height);
        if (patch && fd !== undefined && fd >= 3 && rasterMemory()?.sendPatchFd?.(fd, patch.fd)) {
          stopVideo();
          surfaceDelay = 0;
          const token = issueToken();
          waiting = { generation: surface.generation, scrollY: frame.scrollY, token, tab: tab.id, seq: frame.seq,
            url: frame.url, width: frame.width, height: frame.height, dpr: scale, sentAt: performance.now() };
          compositor.presentedByWindow({ generation: surface.generation, width: surface.width, height: surface.height });
          if (!surface.patch) retainDeparting();
          submitted.set(token, leased);
          leased = undefined;
          send(MAPPED, patch.control, surface.width, surface.height, token);
          record("surface-composition", { token, rendererBytes: bytes, windowBytes: patch.control.length,
            fullBytes: surface.width * surface.height * 4, patch: surface.patch, mapped: true, scroll: patch.scroll });
          watchPresentation();
          return;
        }
        if (patch) mappedWindow = false;
      }
      const output = useCompositor ? await compositor.compose({ ownedPacket: true, width: surface.width, height: surface.height, pixels: surface.pixels,
        scrollRows: base?.scrollY === undefined ? 0 : (frame.scrollY - base.scrollY) * scale,
        generation: surface.generation, patch: surface.patch, base: base?.generation ?? null, token: base?.token ?? 0 }, current).catch(error => {
          if (epoch !== displayEpoch || stopping) return null;
          compositor.suspend();
          retryCompositorAt = performance.now() + 5000;
          retryFull = true;
          presented = null;
          throw error;
        }) : { pixels: surface.pixels, patch: false };
      if (!output) return;
      if (!current()) {
        discardSurface(output.pixels);
        return;
      }
      stopVideo();
      surfaceDelay = 0;
      waiting = { generation: surface.generation, scrollY: frame.scrollY, token: issueToken(), tab: tab.id, seq: frame.seq, url: frame.url,
        width: frame.width, height: frame.height, dpr: scale, sentAt: performance.now(),
        ...(inspection === undefined ? {} : { inspection }) };
      record("surface-composition", { token: waiting.token, compiledHome: !!frame.compiledHome, rendererBytes: bytes, windowBytes: output.pixels.byteLength,
        fullBytes: surface.width * surface.height * 4, patch: output.patch, scroll: "scroll" in output && !!output.scroll });
      if (!output.patch) retainDeparting();
      send("scroll" in output && output.scroll ? SCROLL : output.patch ? SURFACE_PATCH : SURFACE, output.pixels, surface.width, surface.height, waiting.token);
      watchPresentation();
    }).catch(error => {
      if (epoch === displayEpoch) reportError(error);
    }).finally(() => {
      if (leased) releasePatch(leased);
      if (surfaceRequests.get(tab.id) === request) surfaceRequests.delete(tab.id);
      if (epoch !== readingSurface) return;
      readingSurface = undefined;
      if (retryFull || active()?.id !== tab.id || frames.get(tab.id) !== frame) updateWindow();
      else if (!waiting && !alreadyPresented && !stopping && windowVisible && rendererReady && !tab.crashed && !tab.loading) {
        surfaceDelay = Math.min(2000, surfaceDelay ? surfaceDelay * 2 : 32);
        surfaceRetry = setTimeout(updateWindow, surfaceDelay).unref();
      }
    });
  };

  const disconnect = shell.connect((event) => {
    const previous = active();
    switch (event.type) {
      case "snapshot":
        for (const frame of event.frames) frames.set(frame.tabId, frame);
        tabs = event.tabs;
        break;
      case "tabs":
        tabs = event.tabs;
        if (frames.size) {
          const live = new Set(tabs.map(tab => tab.id));
          for (const id of frames.keys()) if (!live.has(id)) frames.delete(id);
        }
        break;
      case "frame":
        frames.set(event.frame.tabId, event.frame);
        break;
      case "media":
        audio.update(tabs, frames, shell.playback);
        if (active()?.id === event.tabId) {
          updateWindow();
          paintVideo();
        }
        return;
      case "download":
        return;
    }
    const current = active();
    if (spare && (frames.get(spare.tab)?.seq !== spare.seq ||
        !tabs.some(tab => tab.id === spare!.tab && tab.url === spare!.url && !tab.crashed && !tab.loading))) evictSpare();
    if (previous && (previous.id !== current?.id || previous.url !== current.url || current.crashed && !previous.crashed)) {
      departing = !journey && windowVisible && current && current.id !== previous.id && !previous.crashed &&
        !previous.loading && !plane && !waiting && presented?.generation && presented.tab === previous.id &&
        presented.width * presented.height * presented.dpr ** 2 * 4 <= 8 * 1024 * 1024 &&
        frames.get(previous.id)?.seq === presented.seq ? presented : undefined;
      invalidateDisplay("active-document-change", false);
    }
    if (editor !== null && (current?.id !== editor.tab || current.url !== editor.url)) {
      editor = null;
      setInputArea(null);
    }
    if (composing !== null && (current?.id !== composing.tab || current.url !== composing.url)) composing = null;
    audio.update(tabs, frames, shell.playback);
    updateWindow();
  });

  const enqueue = (task: () => Promise<void>): void => {
    input = input.then(async () => {
      if (!stopping) await task();
    }).catch(reportError);
  };

  function enqueueWindowInput(verb: string, parts: string[]): void {
    if (verb === "navigate") {
      pendingPointer = null;
      if (!stopping) void perform(verb, parts).catch(reportError);
      return;
    }
    const tab = ["pointer", "button", "clipboard", "wheel", "touch"].includes(verb) ? active() : undefined;
    const accepted = tab !== undefined && isPresented(tab, Number(parts[0])) ? tab : undefined;
    const coalesce = verb === "pointer" || verb === "touch" && parts[1] === "move";
    if (!coalesce || accepted === undefined) {
      pendingPointer = null;
      enqueue(() => perform(verb, parts, accepted));
    } else if (pendingPointer !== null && pendingPointer.verb === verb && pendingPointer.parts[1] === parts[1] &&
        (verb !== "touch" || (pendingPointer.parts[5] ?? "3") === (parts[5] ?? "3")) &&
        pendingPointer.tab.id === accepted.id && pendingPointer.tab.url === accepted.url) {
      pendingPointer.parts = parts;
      pendingPointer.tab = accepted;
    } else {
      const pending = { verb, parts, tab: accepted };
      pendingPointer = pending;
      enqueue(async () => {
        if (pendingPointer === pending) pendingPointer = null;
        await perform(verb, pending.parts, pending.tab);
      });
    }
  }

  function isPresented(tab: TabInfo, token: number): boolean {
    return rendererReady && windowVisible && presented?.token === token && presented.tab === tab.id && presented.url === tab.url &&
      presented.width === viewport?.width && presented.height === viewport.height;
  }

  function setCursor(index: number): void {
    if (index === cursor) return;
    cursor = index;
    send(CURSOR, Uint8Array.of(index));
  }

  function onViewport(width: number, height: number, scale: number): void {
    if (!Number.isSafeInteger(width) || width < 200 || !Number.isSafeInteger(height) || height < 200
        || !Number.isFinite(scale) || scale < 1 || scale > 3) return;
    requestedViewport = { width, height, devicePixelRatio: scale };
    if (viewportQueued) return;
    viewportQueued = true;
    enqueue(async () => {
      viewportQueued = false;
      if (requestedViewport === null) return;
      const dimensions = requestedViewport;
      if (viewport?.width === dimensions.width && viewport.height === dimensions.height
          && viewport.devicePixelRatio === dimensions.devicePixelRatio) return;
      if (viewport) invalidateDisplay("viewport-change", false);
      viewport = dimensions;
      await shell.resize(dimensions);
      updateWindow();
    });
  }

  async function perform(verb: string, parts: string[], inputTab?: TabInfo): Promise<void> {
    const tab = active();
    if (verb === "new") {
      await shell.createTab();
      return;
    }
    if (tab === undefined) return;

    switch (verb) {
      case "button": {
        const [token, phase, rawX, rawY, rawButton = "0"] = parts;
        const x = Number(rawX);
        const y = Number(rawY);
        const button = Number(rawButton);
        if ((phase !== "down" && phase !== "up" && phase !== "cancel") || !Number.isFinite(x) || !Number.isFinite(y)) return;
        if (button !== 0 && button !== 1 && button !== 2) return;
        if (phase === "down") {
          if (inputTab?.id !== tab.id || inputTab.url !== tab.url) {
            if (journey) record("button-rejected", { token: Number(token), presented: presented?.token });
            return;
          }
          pressTab = tab;
        } else {
          const pressed = pressTab;
          pressTab = null;
          if (pressed === null) return;
          if (pressed.id !== tab.id || pressed.url !== tab.url) {
            if (tabs.some((candidate) => candidate.id === pressed.id && candidate.url === pressed.url)) {
              await shell.act(pressed.id, "pointer-button", { x, y, phase: "cancel" });
            }
            return;
          }
        }
        const response = await shell.act(tab.id, "pointer-button", { x, y, phase, button });
        const field = "editor" in response ? response.editor : null;
        setEditor(tab, field, field?.area ?? null);
        if (journey) record("button", { token: Number(token), tab: tab.id, phase, x, y, button });
        return;
      }
      case "touch": {
        const [token, phase, rawX, rawY, rawPressure, rawPointerId] = parts;
        if (phase !== "down" && phase !== "move" && phase !== "up" && phase !== "cancel") return;
        const x = Number(rawX);
        const y = Number(rawY);
        const pressure = Number(rawPressure);
        const pointerId = Number(rawPointerId ?? 3);
        if (![x, y, pressure].every(Number.isFinite) || pressure < 0 || pressure > 1 ||
            !Number.isSafeInteger(pointerId) || pointerId < 3 || pointerId > 0x7fffffff) return;
        if (phase === "down") {
          if (inputTab?.id !== tab.id || inputTab.url !== tab.url) {
            if (journey) record("touch-rejected", { token: Number(token), presented: presented?.token });
            return;
          }
          touchTabs.set(pointerId, tab);
        } else {
          const pressed = touchTabs.get(pointerId);
          if (phase !== "move") touchTabs.delete(pointerId);
          if (pressed === undefined) return;
          if (pressed.id !== tab.id || pressed.url !== tab.url) {
            touchTabs.delete(pointerId);
            if (tabs.some(candidate => candidate.id === pressed.id && candidate.url === pressed.url)) {
              await shell.act(pressed.id, "touch", { phase: "cancel", x, y, pressure: 0, pointerId });
            }
            return;
          }
        }
        const response = await shell.act(tab.id, "touch", { phase, x, y, pressure, pointerId });
        if (phase !== "move") {
          const field = "editor" in response ? response.editor : null;
          setEditor(tab, field, field?.area ?? null);
        }
        if (journey) record("touch", { token: Number(token), tab: tab.id, phase, x, y, pressure, pointerId });
        return;
      }
      case "pointer": {
        const [token = 0, flag, x, y] = parts.map(Number);
        const leave = flag === 1;
        if (leave) cursor = 0;
        if (inputTab?.id !== tab.id || inputTab.url !== tab.url || (flag !== 0 && !leave) || x === undefined || y === undefined ||
            !Number.isFinite(x) || !Number.isFinite(y)) {
          if (journey) record("pointer-rejected", { token, presented: presented?.token });
          return;
        }
        const response = await shell.act(tab.id, "hover", { x, y, leave });
        const hit = "hit" in response ? response.hit : null;
        const current = active();
        if (current?.id === tab.id && current.url === tab.url) setCursor(Math.max(0, CURSORS.indexOf(hit?.cursor ?? "default")));
        if (journey) record("pointer", { token, tab: tab.id, leave, x, y, tag: hit?.tag ?? null, href: hit?.href ?? null });
        return;
      }
      case "click": {
        const [token = 0, x, y] = parts.map(Number);
        if (!isPresented(tab, token)
            || x === undefined || y === undefined || !Number.isFinite(x) || !Number.isFinite(y)) {
          if (journey) record("click-rejected", { token, presented: presented?.token });
          return;
        }
        const response = await shell.act(tab.id, "click", { x, y });
        const field = "hit" in response ? response.hit.editable : null;
        const text = "editor" in response ? response.editor : null;
        record("click", { token, tab: tab.id, x, y, tag: "hit" in response ? response.hit.tag : null, editable: field !== null });
        if (text !== null) setEditor(tab, text, text.area);
        else {
          const fallback = field?.choices === null && field.tag !== "input" && field.tag !== "textarea" ? field : null;
          setEditor(tab, fallback, fallback);
        }
        return;
      }
      case "wheel": {
        const [token, x, y, dx, dy, modifiers] = parts.map(Number);
        if (inputTab?.id !== tab.id || inputTab.url !== tab.url ||
            !Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(dx) || !Number.isFinite(dy)) return;
        await shell.act(tab.id, "wheel", { x, y, dx, dy, modifiers });
        if (journey) record("wheel", { token, tab: tab.id, x, y, dx, dy, modifiers });
        return;
      }
      case "key": {
        const [phase, code, repeat, shiftKey, ctrlKey, altKey, metaKey] = parts;
        if ((phase !== "down" && phase !== "up") || code === undefined || !PAGE_KEYS.includes(code)) return;
        if (code === "Space" && editor?.tab === tab.id && editor.url === tab.url) return;
        const key = code === "Space" ? " " : code === "NumpadEnter" ? "Enter" : code.startsWith("Key") ?
          shiftKey === "1" ? code.slice(3) : code.slice(3).toLowerCase() : code;
        record("key", { tab: tab.id, phase, code, repeat: repeat === "1" });
        const response = await shell.act(tab.id, "key", {
          key, code, phase, repeat: repeat === "1", shiftKey: shiftKey === "1", ctrlKey: ctrlKey === "1",
          altKey: altKey === "1", metaKey: metaKey === "1",
        });
        const field = "editor" in response ? response.editor : null;
        setEditor(tab, field, field?.area ?? null);
        return;
      }
      case "composition": {
        const [phase, start, length, data] = parts;
        if (phase !== "start" && phase !== "update" && phase !== "commit" && phase !== "cancel") return;
        if (phase === "start") composing = editor;
        const target = composing;
        if (phase === "commit" || phase === "cancel") composing = null;
        if (target === null || target.tab !== tab.id || target.url !== tab.url) return;
        const text = Buffer.from(data ?? "", "hex").toString("utf8");
        record("composition", { tab: tab.id, phase, characters: Array.from(text).length });
        const response = await shell.act(tab.id, "composition", {
          phase, nodeId: target.nodeId, text, start: Number(start), length: Number(length),
        });
        const field = "editor" in response ? response.editor : null;
        setEditor(tab, field, field?.area ?? null);
        return;
      }
      case "text": {
        if (editor === null || editor.tab !== tab.id || editor.url !== tab.url) return;
        const text = Buffer.from(parts[0] ?? "", "hex").toString("utf8");
        const response = await shell.act(tab.id, "insert-text", { nodeId: editor.nodeId, text });
        const field = "editor" in response ? response.editor : null;
        setEditor(tab, field, field?.area ?? null);
        return;
      }
      case "clipboard": {
        const [rawToken, command, rawModifiers, data = ""] = parts;
        const token = Number(rawToken);
        const modifiers = Number(rawModifiers);
        if ((command !== "copy" && command !== "cut" && command !== "paste") ||
            !Number.isInteger(modifiers) || modifiers < 1 || modifiers > 15 || (modifiers & 3) === 0 ||
            data.length > 2 * MAX_CLIPBOARD_BYTES || inputTab?.id !== tab.id || inputTab.url !== tab.url || !isPresented(tab, token)) return;
        const text = command === "paste" ? Buffer.from(data, "hex").toString("utf8") : "";
        const response = await shell.act(tab.id, "clipboard", { command, modifiers, text });
        const field = "editor" in response ? response.editor : null;
        setEditor(tab, field, field?.area ?? null);
        if ("clipboardText" in response && response.clipboardText !== null) {
          const bytes = Buffer.from(response.clipboardText.replaceAll("\0", ""));
          const cutId = response.cutId;
          if (bytes.length <= MAX_CLIPBOARD_BYTES && (cutId === null || bytes.toString() === response.clipboardText)) {
            const writeToken = cutId === null ? token : issueToken();
            if (cutId !== null) pendingCuts.set(writeToken, { tab, cutId });
            send(CLIPBOARD, bytes, 0, 0, writeToken);
          } else if (cutId !== null) await finishCut(tab, cutId, false);
        }
        if (journey) record("clipboard", { command, tab: tab.id, token });
        return;
      }
      case "bookmark":
        if (tab.bookmarkable) await shell.act(tab.id, "bookmark", { url: tab.url, saved: !tab.bookmarked });
        return;
      case "bookmarks": {
        await shell.bookmarksReady();
        const list = shell.bookmarks();
        if (!list.length) {
          send(ERROR, Buffer.from("No bookmarks yet. Use Ctrl+D or Cmd+D to save a page."));
          return;
        }
        const step = Number(parts[0]);
        markIndex = step === 1 || step === -1 ? (markIndex + step + list.length) % list.length : 0;
        send(BOOKMARK, Buffer.from(list[markIndex]!.url), markIndex + 1, list.length);
        return;
      }
      case "reopen":
        await shell.act(tab.id, verb);
        return;
      case "navigate":
        editor = null;
        await shell.act(tab.id, verb, { url: Buffer.from(parts[0] ?? "", "hex").toString("utf8") });
        return;
      case "next":
      case "previous": {
        if (tabs.length < 2) return;
        const i = tabs.indexOf(tab) + (verb === "next" ? 1 : -1) + tabs.length;
        const target = tabs[i % tabs.length];
        if (target !== undefined) await shell.act(target.id, "activate");
        return;
      }
      case "back":
      case "forward":
      case "reload":
        editor = null;
        await shell.act(tab.id, verb);
        return;
      case "close":
        await shell.closeTab(tab.id);
        return;
    }
  }

  windowEvents.on("line", (line) => {
    const [verb, ...parts] = line.split(" ");
    if (verb === "patch-read" || verb === "patch-miss") {
      const token = Number(parts[0]);
      const pixels = submitted.get(token);
      if (!pixels) return;
      submitted.delete(token);
      releasePatch(pixels);
      if (verb === "patch-miss") {
        mappedWindow = false;
        if (waiting?.token === token) invalidateDisplay(verb);
      }
      record(verb, { token });
    } else if (verb === "window-result") {
      window.windowResult?.(Number(parts[0]));
    } else if (verb === "home-program") {
      homeProgram = parts[0] === "1";
    } else if (verb === "texture-miss") {
      if (waiting?.token === Number(parts[0])) invalidateDisplay(verb);
    } else if (verb === "home-miss") {
      if (waiting?.token !== Number(parts[0])) return;
      homeProgram = false;
      invalidateDisplay(verb);
    } else if (verb === "window-drawn" || verb === "window-input-ready" || verb === "window-home") {
      if (verb === "window-input-ready" && parts[2] === "mapped-v2") {
        mappedWindow = (windowSocket() ?? -1) >= 3 && !!rasterMemory()?.sendPatchFd;
      }
      record(verb, { sdlTicksNS: parts[0], nativeMs: Number(parts[1]) / 1e6, receivedSinceSpawnMs: performance.now() - window.started });
    } else if (verb === "viewport") {
      onViewport(Number(parts[0]), Number(parts[1]), Number(parts[2]));
    } else if (verb === "renderer-unavailable") {
      rendererReady = false;
      checkAvailability(1200 + Math.min(8000, Math.max(250, Number(parts[0]) || 250)));
      clearTimeout(surfaceRetry);
      displayEpoch++;
      readingSurface = undefined;
      compositor.suspend();
      scheduleVideo(0);
      clearTimeout(watchdog);
      watchdog = undefined;
      clearTimeout(retryDisplay);
      retryDisplay = undefined;
      record(verb, { delayMs: Number(parts[0]) });
    } else if (verb === "renderer-restored") {
      const resuming = !rendererReady;
      rendererReady = true;
      checkAvailability();
      const token = Number(parts[0]);
      const video = Number(parts[1]);
      const matchingBase = token === (waiting ?? presented)?.token;
      const matchingVideo = plane?.base.token === token
        ? video === (plane.pending?.token ?? plane.confirmedToken ?? 0)
        : video === 0;
      if (matchingBase && matchingVideo) {
        missedReceipts = 0;
        record(verb, { token, video: Number(parts[1]), renderer: parts[2], attempts: Number(parts[3]), storage: parts[4] });
        updateWindow();
        watchPresentation();
        paintVideo();
      } else if (resuming || !plane?.pending && (matchingBase || !waiting) ||
          queriedToken === (plane?.pending?.token ?? waiting?.token)) recoverDisplay("renderer-stale");
    } else if (verb === "renderer-reset") {
      rendererReady = true;
      checkAvailability();
      missedReceipts = 0;
      record(verb, { renderer: parts[0], attempts: Number(parts[1]) });
      recoverDisplay(verb);
    } else if (verb === "presented") {
      if (waiting === null || waiting.token !== Number(parts[0])) return;
      missedReceipts = 0;
      presented = waiting;
      waiting = null;
      record("presented", { sinceSpawnMs: performance.now() - window.started,
        tab: presented.tab, seq: presented.seq, token: presented.token,
        ...(journey ? { url: presented.url, width: presented.width, height: presented.height, dpr: presented.dpr,
          inspection: presented.inspection } : {}),
        sdlTicksNS: parts[1], surfaceToAcknowledgementMs: performance.now() - presented.sentAt,
      });
      updateWindow();
    } else if (verb === "video-scene-resync" || verb === "surface-resync" || verb === "surface-skipped") {
      if (waiting === null || waiting.token !== Number(parts[0])) return;
      record(verb, { token: waiting.token });
      if (rendererReady && (verb === "surface-resync" || verb === "video-scene-resync")) recoverDisplay(verb);
      else invalidateDisplay(verb);
    } else if ((verb === "journey-capture-rejected" || verb === "journey-reset-rejected") && journey) {
      record(verb, { token: Number(parts[0]) });
    } else if ((verb === "journey-key-rejected" || verb === "journey-button-rejected" || verb === "journey-touch-rejected" ||
        verb === "journey-clipboard-rejected" || verb === "journey-visibility-rejected") && journey) {
      record(verb, { token: Number(parts[0]), presented: Number(parts[1]) });
    } else if (verb === "clipboard-written") {
      const token = Number(parts[0]);
      const success = parts[1] === "1";
      record(verb, { token, success });
      const pending = pendingCuts.get(token);
      if (pending !== undefined) {
        pendingCuts.delete(token);
        enqueue(() => finishCut(pending.tab, pending.cutId, success));
      }
    } else if (verb === "window-exit-request") {
      regularClose = !stopping && parts[0] === "close";
      record(verb, { reason: parts[0] });
    } else if (verb === "window-renderer") {
      record(verb, { renderer: parts[0] });
    } else if (verb === "window-clock") {
      const [beforeNs, hostTicks, afterNs, numerator, denominator] = parts;
      record(verb, { beforeNs, hostTicks, afterNs, numerator: Number(numerator), denominator: Number(denominator) });
    } else if (verb === "window-visibility") {
      windowVisible = parts[0] === "1";
      if (!windowVisible) evictSpare();
      compositor.setOccluded(!windowVisible);
      checkAvailability();
      shell.setWindowVisible(windowVisible);
      record(verb, { visible: windowVisible, ...(parts.length < 4 ? {} : {
        hidden: parts[1] === "1",
        minimized: parts[2] === "1",
        occluded: parts[3] === "1",
      }), ...(parts[4] === undefined ? {} : { sdlTicksNS: parts[4] }) });
      if (windowVisible) {
        missedReceipts = 0;
        updateWindow();
        watchPresentation();
        paintVideo();
      } else {
        if (parts[1] === "1" || parts[2] === "1") invalidateDisplay("window-evicted");
        scheduleVideo(0);
        clearTimeout(retryDisplay);
        retryDisplay = undefined;
        clearTimeout(watchdog);
        watchdog = undefined;
      }
    } else if (verb === "video-frame-skipped") {
      if (plane === null || plane.base.token !== Number(parts[0]) || plane.pending?.token !== Number(parts[1])) return;
      record(verb, { token: plane.pending.token });
      if (rendererReady) recoverDisplay(verb);
      else invalidateDisplay(verb, false);
    } else if (verb === "video-presented") {
      const pending = plane?.pending;
      if (plane === null || pending == null || plane.base.token !== Number(parts[0]) || pending.token !== Number(parts[1])) return;
      missedReceipts = 0;
      plane.pending = null;
      plane.confirmedToken = pending.token;
      const { sentAt, sample, ...frame } = pending;
      const { ring, ...bitmap } = sample;
      plane.confirmed = bitmap.pixels.byteLength <= 32 * 1024 * 1024 ? bitmap : undefined;
      if (!ring) {
        record("video-replayed", { token: pending.token, time: sample.time });
        paintVideo();
        return;
      }
      const acknowledgedAt = performance.now();
      markVideoFramePresented(ring, sample.index);
      const [finished, reading, received, handled, drawing, presenting, submitting] = parts.length >= 8 ? parts.slice(2).map(Number) : [];
      const native = finished !== undefined && reading !== undefined && received !== undefined && handled !== undefined
        && drawing !== undefined && presenting !== undefined ? {
          nativeReadMs: (received - reading) / 1e6,
          nativeQueueMs: (handled - received) / 1e6,
          nativeUploadMs: (drawing - handled) / 1e6,
          nativeDrawMs: (presenting - drawing) / 1e6,
          nativePresentMs: (finished - presenting) / 1e6,
          ...(submitting === undefined ? {} : {
            nativeRenderFlushMs: (submitting - presenting) / 1e6,
            nativeRenderSubmitMs: (finished - submitting) / 1e6,
          }),
        } : {};
      record(verb, { tab: plane.base.tab, key: plane.key, revision: plane.revision, sdlTicksNS: parts[2], ...frame,
        acknowledgedAt: performance.timeOrigin + acknowledgedAt, frameToAcknowledgementMs: acknowledgedAt - sentAt, ...native });
      paintVideo();
    } else if (verb !== undefined) {
      if (!audio.line(verb, parts)) enqueueWindowInput(verb, parts);
      else if (verb === "audio-state") paintVideo();
    }
  });

  const stop = (): void => {
    if (stopping) return;
    audio.close();
    stopVideo();
    pendingCuts.clear();
    stopping = true;
    clearTimeout(availabilityProbe);
    clearTimeout(surfaceRetry);
    clearTimeout(retryDisplay);
    clearTimeout(watchdog);
    clearTimeout(spareTimeout);
    compositor.close();
    clearTimeout(inspectionTimer);
    journeyCommands?.close();
    if (journey) process.stdin.pause();
    audioPipe.end();
    surfacePipe.end();
    if (child.exitCode === null && child.signalCode === null) {
      stopTimer = setTimeout(() => {
        forcedWindowExit = child.kill("SIGKILL");
        if (forcedWindowExit) record("window-shutdown-timeout", { graceMs: NATIVE_STOP_GRACE_MS });
      }, NATIVE_STOP_GRACE_MS);
      stopTimer.unref();
    }
  };
  audioPipe.on("error", (error: Error) => {
    audio.close();
    record("audio-pipe-error", { error: error.message });
  });
  surfacePipe.on("drain", () => {
    if (!backpressured) return;
    backpressured = false;
    updateWindow();
  });
  surfacePipe.on("error", reportError);
  const interrupt = () => {
    interrupted = true;
    stop();
  };
  process.on("SIGINT", interrupt);
  process.on("SIGTERM", interrupt);
  try {
    const { code, signal } = await window.exited;
    record("window-exit", { code, signal, forced: forcedWindowExit });
    return code ?? (forcedWindowExit && signal === "SIGKILL" ? 0 : 1);
  } finally {
    stop();
    clearTimeout(stopTimer);
    disconnect();
    windowEvents.close();
    for (const pixels of submitted.values()) releasePatch(pixels);
    submitted.clear();
    try {
      const home = active()?.url === "engine://home";
      await shell.close();
      if (regularClose && !journey && !interrupted && !forcedWindowExit && shell.checkpointSaved) window.allowStandby?.(home);
    } finally {
      process.off("SIGINT", interrupt);
      process.off("SIGTERM", interrupt);
    }
  }
}
