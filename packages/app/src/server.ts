/**
 * Shell server — the browser process's HTTP face. It owns the tab list
 * (`TabHost`), serializes every engine operation per tab, and streams tab /
 * frame / download changes to the UI over server-sent events. The UI itself
 * lives in `packages/app/client` and only speaks the contract in
 * `shell-protocol.ts`.
 */
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { basename, dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import type { DownloadEvent, HitInfo, HistorySnapshot } from "@browser-engine/ipc";
import { readVideoFrame } from "@browser-engine/cli/transport";

import { Bookmarks, bookmarkable, SessionFile, type Bookmark } from "./profile-files.js";
import { homeScale, loadHomeScene, type HomeScene } from "./home-scene.js";
import { HOME_URL } from "./home.js";
import { RendererMemory } from "./renderer-memory.js";
import { viewportChanged, type EngineViewport } from "./host-api.js";
import { videoScenePng } from "./media-scene.js";
import type { PageFrame } from "./page.js";
import type {
  ClickResponse,
  KeyResponse,
  ClipboardResponse,
  DownloadInfo,
  ErrorResponse,
  FrameInfo,
  HealthResponse,
  HitResult,
  HoverResponse,
  OpResponse,
  ShellEvent,
  ShellSnapshot,
  TabInfo,
} from "./shell-protocol.js";
import { TabHost, type RemoteTab } from "./tab-host.js";
import { RendererDeadError } from "./webcontent-client.js";
import { isSupersededNavigation } from "./session.js";

export interface AppServerOptions {
  readonly waitForViewport?: boolean;
  readonly host?: string;
  /** Preferred port; the next free one is taken when busy. `0` = any. */
  readonly port?: number;
  /** Where `a[download]`/attachment payloads land. */
  readonly downloadsDir?: string;
  /** Persistent profile (cookies, storage, open tabs). Omit for an in-memory session. */
  readonly profileDir?: string;
}

export interface AppServer {
  readonly url: string;
  readonly port: number;
  readonly host: string;
  close(): Promise<void>;
}

interface AppShell {
  readonly checkpointSaved: boolean;
  setWindowVisible(visible: boolean): void;
  connect(onEvent: (event: ShellEvent) => void): () => void;
  resize(viewport: EngineViewport): Promise<OpResponse>;
  createTab(url?: string): Promise<OpResponse>;
  act(id: number, action: string, body?: Record<string, unknown>): Promise<ClickResponse | ClipboardResponse | KeyResponse | OpResponse>;
  bookmarks(): readonly Bookmark[];
  bookmarksReady(): Promise<void>;
  closeTab(id: number): Promise<void>;
  surface(id: number, journeySelectors?: readonly string[] | null, base?: string | null, windowRead?: boolean): ReturnType<RemoteTab["surface"]>;
  audio(id: number, key: string, start: number, revision: number): ReturnType<RemoteTab["audio"]>;
  video(id: number): RemoteTab["videoOutput"];
  playback(this: void, id: number): ReturnType<RemoteTab["playback"]>;
  close(): Promise<void>;
}

const CLIENT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../client");
const SEARCH_URL = "https://html.duckduckgo.com/html/?q=";
const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_DOWNLOADS = 100;

const DEFAULT_VIEWPORT: EngineViewport = {
  width: 1280,
  height: 800,
  devicePixelRatio: 1,
  prefersColorScheme: "light",
  prefersReducedMotion: false,
};

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

interface TabState {
  /** Bumps only when the pixels or the frame's geometry actually changed. */
  seq: number;
  engineRev: number;
  surfaceId: string | null;
  png: Uint8Array | null;
  frame: FrameInfo | null;
  loading: number;
  navigationRevision: number;
  crashed: boolean;
  resizing: boolean;
  queue: Promise<unknown>;
  addressFence: Promise<unknown>;
}

interface DownloadRecord {
  info: DownloadInfo;
  key: string;
}

/**
 * Address-bar text → navigable URL: explicit schemes pass through, things that
 * look like hosts get a scheme, everything else becomes a search.
 */
export function resolveAddressInput(input: string): string {
  const text = input.trim();
  if (text === "") return HOME_URL;
  const local = /^(localhost|127(?:\.\d{1,3}){3}|\[[0-9a-f:]+\])(:\d+)?(\/.*)?$/i;
  if (local.test(text)) return `http://${text}`;
  const hostPort = /^[^\s/:?#]+:\d+(?:[/?#].*)?$/;
  if (hostPort.test(text)) return `http://${text}`;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  if (!/\s/.test(text) && /^[^/?#]+\.[a-z]{2,}(?::\d+)?(?:[/?#].*)?$/i.test(text)) {
    return `https://${text}`;
  }
  return SEARCH_URL + encodeURIComponent(text);
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.round(Math.min(max, Math.max(min, n)));
}

function parseViewport(raw: unknown, fallback: EngineViewport): EngineViewport {
  if (raw === null || typeof raw !== "object") return fallback;
  const v = raw as Record<string, unknown>;
  const dpr = Number(v["devicePixelRatio"]);
  return {
    width: clampInt(v["width"], 200, 8192, fallback.width),
    height: clampInt(v["height"], 150, 8192, fallback.height),
    devicePixelRatio: Number.isFinite(dpr) ? Math.min(3, Math.max(1, dpr)) : (fallback.devicePixelRatio ?? 1),
    prefersColorScheme: v["prefersColorScheme"] === "dark" ? "dark" : "light",
    prefersReducedMotion: v["prefersReducedMotion"] === true,
  };
}

function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a === b) return true;
  if (a.byteLength !== b.byteLength) return false;
  return Buffer.from(a.buffer, a.byteOffset, a.byteLength).equals(
    Buffer.from(b.buffer, b.byteOffset, b.byteLength),
  );
}

function frameInfo(tabId: number, seq: number, f: PageFrame): FrameInfo {
  return {
    tabId,
    seq,
    url: f.url,
    title: f.title,
    width: f.width,
    height: f.height,
    scrollY: f.scrollY ?? 0,
    contentHeight: f.contentHeight ?? f.height,
    bytes: f.bytes,
    durationMs: f.durationMs,
    frameRev: f.frameRev,
    scriptsRun: f.scriptsRun,
    scriptsLoaded: f.scriptsLoaded,
    scriptsFailed: f.scriptsFailed,
    moduleUrls: f.moduleUrls,
    modulesLinked: f.modulesLinked,
    esmSupported: f.esmSupported,
    mutations: f.mutations,
    scriptError: f.scriptError,
    audio: f.audio ?? [],
  };
}

function geometryChanged(prev: FrameInfo | null, f: PageFrame): boolean {
  return (
    prev === null ||
    prev.url !== f.url ||
    prev.title !== f.title ||
    prev.width !== f.width ||
    prev.height !== f.height ||
    prev.scrollY !== (f.scrollY ?? 0) ||
    prev.contentHeight !== (f.contentHeight ?? f.height) ||
    prev.scriptError !== f.scriptError ||
    (prev.audio.length !== (f.audio?.length ?? 0) || prev.audio.length > 0 && prev.audio !== f.audio &&
      JSON.stringify(prev.audio) !== JSON.stringify(f.audio))
  );
}

function hitResult(hit: HitInfo): HitResult {
  return {
    cursor: hit.cursor,
    href: hit.href,
    tag: hit.tag,
    editable:
      hit.editable === null
        ? null
        : {
            nodeId: hit.editable.nodeId,
            tag: hit.editable.tag,
            value: hit.editable.value,
            x: hit.editable.x,
            y: hit.editable.y,
            width: hit.editable.width,
            height: hit.editable.height,
            multiline: hit.editable.multiline,
            password: hit.editable.password,
            dir: hit.editable.dir,
            choices: hit.editable.choices,
          },
  };
}

function readBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolveBody, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size > MAX_BODY_BYTES) {
        reject(new HttpError(413, "request body too large"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => {
      const text = Buffer.concat(chunks).toString("utf8").trim();
      if (text === "") {
        resolveBody({});
        return;
      }
      try {
        const parsed: unknown = JSON.parse(text);
        if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
          reject(new HttpError(400, "request body must be a JSON object"));
          return;
        }
        resolveBody(parsed as Record<string, unknown>);
      } catch {
        reject(new HttpError(400, "request body is not valid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(text),
    "cache-control": "no-store",
  });
  res.end(text);
}

function requireString(body: Record<string, unknown>, key: string): string {
  const value = body[key];
  if (typeof value !== "string") throw new HttpError(400, `"${key}" must be a string`);
  return value;
}

function requireNumber(body: Record<string, unknown>, key: string): number {
  const value = Number(body[key]);
  if (!Number.isFinite(value)) throw new HttpError(400, `"${key}" must be a number`);
  return value;
}

function optionalInt(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `"${key}" must be a non-negative integer`);
  return n;
}

function listen(server: Server, host: string, preferred: number): Promise<number> {
  const attempt = (port: number, triesLeft: number): Promise<number> =>
    new Promise<number>((resolvePort, reject) => {
      const onError = (error: NodeJS.ErrnoException): void => {
        server.off("listening", onListening);
        if (error.code === "EADDRINUSE" && port !== 0 && triesLeft > 0) {
          resolvePort(attempt(port + 1, triesLeft - 1));
        } else {
          reject(error);
        }
      };
      const onListening = (): void => {
        server.off("error", onError);
        const address = server.address();
        if (address === null || typeof address === "string") {
          reject(new Error("failed to bind shell server"));
          return;
        }
        resolvePort(address.port);
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(port, host);
    });
  return attempt(preferred, 20);
}

function prepareAppShell(options: AppServerOptions, splitVideo = false, launchUrl?: string): { server: Server; shell: AppShell } {
  const downloadsDir = options.downloadsDir ?? join(tmpdir(), "browser-engine-shia", "downloads");
  const profileDir = options.profileDir;
  const bookmarks = new Bookmarks(profileDir);
  const recent: HistorySnapshot[] = [];
  const sessionFile = profileDir === undefined ? null : new SessionFile(join(profileDir, "session.json"));
  const tabs = new TabHost({ downloadsDir, nativeSurface: splitVideo, ...(profileDir !== undefined ? { profileDir } : {}) });

  const states = new Map<number, TabState>();
  const downloads: DownloadRecord[] = [];
  let nextDownloadId = 1;
  let viewport: EngineViewport = DEFAULT_VIEWPORT;
  let beginViewport: (() => void) | undefined;
  const initialViewport = splitVideo && options.waitForViewport ? new Promise<void>(resolve => { beginViewport = resolve; }) : undefined;
  let closing = false;
  let addressSubmitted = false;
  const scenes = new WeakMap<RemoteTab, HomeScene>();
  const hovered = new WeakMap<RemoteTab, number>();
  const imports = new WeakMap<RemoteTab, Promise<void>>();
  let lastTabs: readonly TabInfo[] = [];
  let closed = false;

  const clients = new Set<ServerResponse>();
  const listeners = new Set<(event: ShellEvent) => void>();
  const hasConsumers = (): boolean => clients.size > 0 || listeners.size > 0;

  const stateOf = (id: number): TabState => {
    let st = states.get(id);
    if (st === undefined) {
      st = {
        seq: 0,
        engineRev: -1,
        surfaceId: null,
        png: null,
        frame: null,
        loading: 0,
        navigationRevision: 0,
        crashed: false,
        resizing: false,
        queue: Promise.resolve(),
        addressFence: Promise.resolve(),
      };
      states.set(id, st);
    }
    return st;
  };

  const tabOf = (raw: string): RemoteTab => {
    const tab = raw === "active" ? tabs.active : tabs.tab(Number(raw));
    if (tab === undefined) throw new HttpError(404, `no tab ${raw}`);
    return tab;
  };

  const enqueue = <T>(tab: RemoteTab, op: () => Promise<T>, address = false): Promise<T> => {
    const st = stateOf(tab.id);
    const run = (address ? st.addressFence : st.queue).then(op, op);
    const settled = run.then(
      () => {
        st.crashed = false;
      },
      (error: unknown) => {
        if (error instanceof RendererDeadError) st.crashed = true;
      },
    );
    if (address) st.queue = Promise.all([st.queue, settled]);
    else st.addressFence = st.queue = settled;
    return run;
  };

  const broadcast = (event: ShellEvent): void => {
    for (const listener of listeners) listener(event);
    if (clients.size === 0) return;
    const chunk = `data: ${JSON.stringify(event)}\n\n`;
    for (const client of clients) client.write(chunk);
  };

  const infoCache = new WeakMap<RemoteTab, TabInfo>();
  const tabInfo = (tab: RemoteTab): TabInfo => {
    const st = stateOf(tab.id);
    const prev = infoCache.get(tab);
    const { id, url, title } = tab;
    const active = tab === tabs.active;
    const loading = st.loading > 0;
    const bookmarked = bookmarks.has(url);
    const canGoBack = tab.canGoBack();
    const canGoForward = tab.canGoForward();
    const crossOriginIsolated = tab.navState().crossOriginIsolated;
    if (prev && prev.url === url && prev.title === title && prev.active === active &&
        prev.loading === loading && prev.crashed === st.crashed && prev.bookmarked === bookmarked &&
        prev.canGoBack === canGoBack && prev.canGoForward === canGoForward &&
        prev.crossOriginIsolated === crossOriginIsolated) return prev;
    const current = Object.freeze({
      id, title, url, active, loading, crashed: st.crashed, bookmarked, canGoBack, canGoForward,
      crossOriginIsolated, bookmarkable: prev?.url === url ? prev.bookmarkable : bookmarkable(url),
    });
    infoCache.set(tab, current);
    return current;
  };
  const tabInfos = (): TabInfo[] => tabs.openTabs.map(tabInfo);

  let saveTimer: NodeJS.Timeout | null = null;
  let saving = Promise.resolve(false);
  let restoring = true;
  const saveSession = async (): Promise<boolean> => {
    if (sessionFile === null) return false;
    saving = saving.catch(() => {}).then(async () => {
      const session = await tabs.exportSession();
      return sessionFile.save(session);
    });
    return saving;
  };
  const scheduleSave = (): void => {
    if (sessionFile === null || closed || restoring || saveTimer !== null) return;
    saveTimer = setTimeout(() => {
      saveTimer = null;
      void saveSession().catch(() => console.error("Session write failed"));
    }, 1000);
  };

  const ensureViewport = (tab: RemoteTab): void => {
    const st = stateOf(tab.id);
    if (st.resizing || st.loading || !tab.navState().hasPage || !viewportChanged(tab.viewport, viewport)) return;
    st.resizing = true;
    void enqueue(tab, () => tab.applyViewport(viewport))
      .catch(() => {})
      .finally(() => {
        st.resizing = false;
        sync();
      });
  };

  /** Diff the engine's cached state against what the UI has seen and push the changes. */
  let windowVisible = true;
  const idleSince = new WeakMap<RemoteTab, number>();
  let pressureCheck = -Infinity;
  let memoryLow = false;
  const reduced = new WeakSet<RemoteTab>();
  const hiddenTabs = new WeakSet<RemoteTab>();
  const lastPump = new WeakMap<RemoteTab, number>();
  const resuming = new WeakSet<RemoteTab>();
  const playingAudio = (tab: RemoteTab) => tab.presentation?.audio?.some(track => track.playing) === true;

  const shellMemory = new RendererMemory(() => closed || windowVisible ||
    tabs.openTabs.some(tab => stateOf(tab.id).loading > 0 || playingAudio(tab) || tab.videoOutput?.presentation.track.playing), 0, "shell");
  const seenFrames = new WeakMap<TabState, PageFrame>();
  let syncedTabs: readonly RemoteTab[] = [];
  let syncedIds = new Set<number>();
  let backgroundSync: NodeJS.Timeout | undefined;
  function sync(): void {
    if (backgroundSync) {
      clearTimeout(backgroundSync);
      backgroundSync = undefined;
    }
    if (closed) return;
    const open = tabs.openTabs;
    if (open.length !== syncedTabs.length || open.some((tab, i) => tab !== syncedTabs[i])) {
      syncedTabs = open.slice();
      syncedIds = new Set(syncedTabs.map(tab => tab.id));
      if (windowVisible) shellMemory.setBackground(false, open.length >= 6);
    }
    const list = syncedTabs;
    const now = performance.now();
    if (now - pressureCheck >= 1000) {
      pressureCheck = now;
      const free = process.availableMemory?.() ?? 0;
      memoryLow = free > 0 && free < (memoryLow ? 1024 : 512) * 1024 * 1024;
    }
    const idleLimit = list.length >= 2 ? 3000 : 15000;
    for (const id of states.keys()) if (!syncedIds.has(id)) states.delete(id);
    for (const tab of list) {
      const st = stateOf(tab.id);
      const hidden = !windowVisible || tab !== tabs.active;
      if (hidden && !hiddenTabs.has(tab)) {
        hiddenTabs.add(tab);
        lastPump.set(tab, now);
      }
      const frame = tab.presentation;
      if (!hidden || st.loading || playingAudio(tab)) {
        idleSince.delete(tab);
        reduced.delete(tab);
      } else if (!reduced.has(tab)) {
        const since = idleSince.get(tab);
        if (since === undefined) idleSince.set(tab, now);
        if (memoryLow || list.length >= 3 || tab !== tabs.active && tab.passive || since !== undefined && now - since >= idleLimit) {
          reduced.add(tab);
        }
      }
      tab.setActivity(hidden, reduced.has(tab));
      if (!hidden && !resuming.has(tab) && hiddenTabs.delete(tab) && !st.loading && (frame?.scriptsRun || frame?.modulesEvaluated)) {
        resuming.add(tab);
        const revision = st.navigationRevision;
        void enqueue(tab, async () => {
          if (closed || !windowVisible || tab !== tabs.active || revision !== st.navigationRevision || st.loading) return;
          await tab.pump(1, { settleMs: 8, splitVideo });
        }).catch(() => wake()).finally(() => {
          resuming.delete(tab);
          if (!closed && tab === tabs.active) {
            sync();
            schedulePump(Math.min(40, scheduledPumpDelay(tab)));
          }
        });
      }
      if (frame === null || seenFrames.get(st) === frame) continue;
      seenFrames.set(st, frame);
      const changed = geometryChanged(st.frame, frame);
      if (splitVideo) {
        const surfaceId = frame.surfaceId ?? null;
        if (st.surfaceId === surfaceId && !changed) continue;
        st.surfaceId = surfaceId;
      } else {
        const png = tab.pngBytes;
        if (png === null) continue;
        if (!changed && tab.frameRev === st.engineRev && png === st.png) continue;
        st.engineRev = tab.frameRev;
        const same = st.png !== null && sameBytes(st.png, png);
        st.png = png;
        if (!changed && same) continue;
      }
      if (st.frame?.scrollY !== frame.scrollY) scheduleSave();
      st.seq += 1;
      st.frame = frameInfo(tab.id, st.seq, frame);
      broadcast({ type: "frame", frame: st.frame });
    }
    if (!restoring) ensureViewport(tabs.active);
    if (!windowVisible) {
      shellMemory.setBackground(true, list.length >= 4 || memoryLow);
      shellMemory.afterBackgroundWork();
    }
    const current = tabs.openTabs;
    let infos: TabInfo[] | undefined;
    for (let i = 0; i < current.length; i++) {
      const info = tabInfo(current[i]!);
      if (infos || info !== lastTabs[i]) (infos ??= lastTabs.slice(0, i)).push(info);
    }
    if (infos || current.length !== lastTabs.length) {
      infos ??= lastTabs.slice(0, current.length);
      lastTabs = infos;
      broadcast({ type: "tabs", tabs: infos });
      scheduleSave();
    }
  }

  /** Run a navigation-class op with the tab marked as loading for its whole duration. */
  const loadingOp = async <T>(tab: RemoteTab, op: () => Promise<T>, delayMs = 0, address = false): Promise<T> => {
    const st = stateOf(tab.id);
    let marked = false;
    const mark = (): void => {
      marked = true;
      st.loading++;
      sync();
    };
    const timer = delayMs > 0 ? setTimeout(mark, delayMs) : null;
    if (timer === null) mark();
    try {
      return await enqueue(tab, op, address);
    } finally {
      if (timer !== null) clearTimeout(timer);
      if (marked) st.loading--;
      sync();
    }
  };

  const navigateTab = (tab: RemoteTab, url: string): Promise<void> => {
    const st = stateOf(tab.id);
    const revision = ++st.navigationRevision;
    tab.cancelPendingNavigation();
    return loadingOp(tab, async () => {
      if (revision !== st.navigationRevision) return;
      try {
        await tab.navigate(url, { push: true, keepAlive: true, viewport });
        scenes.delete(tab);
      } catch (error: unknown) {
        if (!isSupersededNavigation(error) || revision === st.navigationRevision) throw error;
      }
    }, 0, true);
  };

  const opResponse = (tab: RemoteTab): OpResponse => ({
    ok: true,
    tabs: tabInfos(),
    frame: stateOf(tab.id).frame,
  });

  const snapshot = (): ShellSnapshot => ({
    tabs: tabInfos(),
    frames: [...states.values()].flatMap((st) => (st.frame === null ? [] : [st.frame])),
    downloads: downloads.map((d) => d.info),
  });

  tabs.onDownload = (event: DownloadEvent) => {
    const key = event.path !== "" ? event.path : `${event.url}|${event.filename}`;
    let record = downloads.find((d) => d.key === key && d.info.state !== "completed" && d.info.state !== "failed");
    const info: Omit<DownloadInfo, "id"> = {
      url: event.url,
      filename: event.filename,
      path: event.path,
      bytes: event.bytes,
      totalBytes: event.totalBytes,
      state: event.state,
      error: event.error,
      updatedAt: Date.now(),
    };
    if (record === undefined) {
      record = { key, info: { id: nextDownloadId, ...info } };
      nextDownloadId += 1;
      downloads.unshift(record);
      if (downloads.length > MAX_DOWNLOADS) downloads.length = MAX_DOWNLOADS;
    } else {
      record.info = { id: record.info.id, ...info };
    }
    broadcast({ type: "download", download: record.info });
  };
  tabs.onTabClosed = () => {
    sync();
    void activatePage(tabs.active).catch(error => console.error("Tab restore failed", error));
  };
  if (splitVideo) {
    tabs.onMediaOutput = (tabId) => {
      if (closed || !states.has(tabId) || stateOf(tabId).loading) return;
      for (const listener of listeners) listener({ type: "media", tabId });
    };
  }

  // ---- background work: let live pages run their timers / rAF / fetches ----

  let pumpTimer: NodeJS.Timeout | null = null;
  let pumpDeadline = Infinity;
  let idleTicks = 0;
  let backgroundCursor = 0;
  const foregroundPumps = new WeakSet<RemoteTab>();
  const framePressure = new WeakMap<RemoteTab, number>();
  const lastCatchUp = new WeakMap<RemoteTab, number>();
  const audioPumps = new WeakSet<RemoteTab>();
  const backgroundPumps = new Set<RemoteTab>();
  const scheduledPumpDelay = (tab: RemoteTab): number => {
    const state = stateOf(tab.id);
    if (state.loading || state.crashed) return Infinity;
    const deadline = Math.min(tab.presentation?.imageFrameAt ?? Infinity, tab.taskAt ?? Infinity);
    const remaining = deadline - (performance.timeOrigin + performance.now());
    return remaining > 0 ? Math.ceil(remaining) : 4;
  };
  const dormant = (tab: RemoteTab): boolean => tab.parked || scenes.has(tab) ||
    tab.passive && scheduledPumpDelay(tab) === Infinity && !playingAudio(tab) && !tab.videoOutput?.presentation.track.playing;
  const pumpTab = async (tab: RemoteTab): Promise<boolean> => {
    const st = stateOf(tab.id);
    if (st.loading || st.crashed || !tab.navState().hasPage) return false;
    const revision = st.navigationRevision;
    const result = await enqueue(tab, () => {
      if (revision !== st.navigationRevision || st.loading || st.crashed || tab.parked || !syncedIds.has(tab.id)) return Promise.resolve(undefined);
      return tab.pump(1, { settleMs: 8, idleStop: true, splitVideo });
    });
    if (!result) return false;
    return result.mutations > 0 || playingAudio(tab) || windowVisible && tab === tabs.active && tab.videoOutput?.presentation.track.playing === true;
  };
  const pumpBackground = (active: RemoteTab, list: readonly RemoteTab[], started: number, pressure: number): void => {
    if (list.length < 2) return;
    const pid = active.rendererPid;
    const busy = windowVisible && (pressure > 0 || playingAudio(active) || active.videoOutput?.presentation.track.playing ||
      stateOf(active.id).loading || scheduledPumpDelay(active) <= 6);
    const limit = busy ? 1 : 2;
    const foregroundBusy = windowVisible && foregroundPumps.has(active);
    let cursor = backgroundCursor;
    for (let i = 0; list.length > 1 && i < list.length && backgroundPumps.size < limit; i++) {
      cursor = (cursor + 1) % list.length;
      const tab = list[cursor]!;
      if (tab === tabs.active || dormant(tab) || resuming.has(tab) || playingAudio(tab) || foregroundPumps.has(tab) || backgroundPumps.has(tab) || audioPumps.has(tab)) continue;
      const sameRenderer = pid !== undefined && tab.rendererPid === pid;
      if (tab.rendererPid !== undefined && backgroundPumps.size &&
          backgroundPumps.values().next().value?.rendererPid === tab.rendererPid) continue;
      if (sameRenderer && foregroundBusy) continue;
      const elapsed = started - (lastPump.get(tab) ?? -Infinity);
      if (elapsed < 1000) continue;
      const frame = tab.presentation;
      if (windowVisible && (pressure > 0 || stateOf(active.id).loading) && elapsed < 2000 &&
          (tab.taskAt ?? Infinity) > performance.timeOrigin + started) continue;
      if (reduced.has(tab)) {
        const due = scheduledPumpDelay(tab);
        if (due === Infinity && elapsed < (frame && !frame.scriptsRun && !frame.modulesEvaluated && !frame.audio?.length ? 15000 : 4000)) continue;
        if (due > 1000 && elapsed < 4000) continue;
      }
      if (sameRenderer && busy && elapsed < 2000 && (tab.taskAt ?? Infinity) > performance.timeOrigin + started) continue;
      backgroundCursor = cursor;
      lastPump.set(tab, started);
      backgroundPumps.add(tab);
      void pumpTab(tab).catch(() => false).finally(() => {
        backgroundPumps.delete(tab);
        if (!closed && tabs.active === active && hasConsumers() && (!windowVisible || dormant(active)) &&
            performance.now() - started < 1000) pumpBackground(active, tabs.openTabs, started, 0);
        if (!closed && !backgroundSync && syncedIds.has(tab.id)) {
          backgroundSync = setTimeout(() => {
            backgroundSync = undefined;
            sync();
          }, windowVisible ? 4 : 16);
        }
      });
    }
  };
  const tick = async (): Promise<void> => {
    pumpTimer = null;
    pumpDeadline = Infinity;
    if (closed || !hasConsumers()) return;
    const started = performance.now();
    const active = tabs.active;
    const hiddenDelay = !windowVisible && !playingAudio(active) ? 1000 - (started - (lastPump.get(active) ?? -Infinity)) : 0;
    if (scenes.has(active) && tabs.openTabs.every(tab => !tab.navState().hasPage)) return;
    const beforePump = active.frameRev;
    const resting = dormant(active);
    const foreground = resting || hiddenDelay > 0 || resuming.has(active) || foregroundPumps.has(active) || audioPumps.has(active) || backgroundPumps.has(active)
      ? undefined : pumpTab(active).catch(() => false);
    if (foreground) {
      foregroundPumps.add(active);
      if (!windowVisible) lastPump.set(active, started);
    }
    const list = tabs.openTabs;
    const pressure = framePressure.get(active) ?? 0;
    let backgroundAudio = false;
    for (const tab of list) {
      if (tab === tabs.active || !playingAudio(tab)) continue;
      backgroundAudio = true;
      if (resuming.has(tab) || foregroundPumps.has(tab) || audioPumps.has(tab) || backgroundPumps.has(tab)) continue;
      audioPumps.add(tab);
      void pumpTab(tab).catch(() => false).finally(() => audioPumps.delete(tab));
    }
    if (backgroundAudio) schedulePump(40);
    if (!windowVisible) pumpBackground(active, list, started, 0);
    if (!foreground) {
      if (resting) {
        if (windowVisible) pumpBackground(active, list, started, 0);
        if (!backgroundAudio) {
          let next = Infinity;
          for (const tab of list) {
            if (tab !== active && !dormant(tab)) next = Math.min(next, 1000);
            if ((tab !== active || !windowVisible) && !reduced.has(tab)) {
              const since = idleSince.get(tab);
              if (since !== undefined) next = Math.min(next, since + (list.length >= 2 ? 3000 : 15000) - started);
            }
          }
          if (next <= 0) {
            sync();
            if (list.some(tab => tab !== active && !dormant(tab))) schedulePump(1000);
          } else if (Number.isFinite(next)) schedulePump(Math.ceil(next));
        }
        return;
      }
      if (!foregroundPumps.has(active)) schedulePump(hiddenDelay > 0 ? Math.ceil(hiddenDelay) : 40);
      return;
    }
    const independent = windowVisible && list.length > 1 && list.some(tab => tab !== active && tab.rendererPid !== active.rendererPid);
    const fallback = independent ? setTimeout(() => {
      if (!closed && windowVisible && hasConsumers() && tabs.active === active) {
        pumpBackground(active, tabs.openTabs, performance.now(), pressure);
      }
    }, 40) : undefined;
    const changed = await foreground;
    if (fallback) clearTimeout(fallback);
    foregroundPumps.delete(active);
    if (windowVisible && performance.now() - started > 16) framePressure.set(active, Math.min(6, pressure + 2));
    else if (pressure > 0) framePressure.set(active, pressure - 1);
    if (closed || !hasConsumers()) return;
    sync();
    if (active !== tabs.active) return wake();
    if (windowVisible) pumpBackground(active, tabs.openTabs, performance.now(), framePressure.get(active) ?? 0);
    idleTicks = changed ? 0 : idleTicks + 1;
    const playing = playingAudio(active) || windowVisible && active.videoOutput?.presentation.track.playing === true;
    const elapsed = performance.now() - started;
    const presented = active.frameRev !== beforePump;
    if (windowVisible && !playing && !backgroundAudio && elapsed >= (presented ? 2 : 5) &&
        (active.taskAt ?? Infinity) <= performance.timeOrigin + started + elapsed && lastCatchUp.get(active) !== active.frameRev) {
      lastCatchUp.set(active, active.frameRev);
      schedulePump(0);
      return;
    }
    const delay = playing || backgroundAudio ? Math.max(0, 40 - elapsed) :
      changed ? 33 : Math.min(1000, 100 * 2 ** Math.min(idleTicks, 4));
    schedulePump(!windowVisible && !playing && !backgroundAudio ? 1000 : Math.min(delay, scheduledPumpDelay(active)));
  };
  const schedulePump = (delayMs: number): void => {
    if (closed || !hasConsumers()) return;
    const deadline = performance.now() + delayMs;
    if (pumpTimer !== null && pumpDeadline <= deadline) return;
    if (pumpTimer !== null) clearTimeout(pumpTimer);
    pumpDeadline = deadline;
    pumpTimer = setTimeout(() => void tick(), delayMs);
  };
  /** User input usually wakes the page up; poll eagerly for a moment. */
  const wake = (): void => {
    idleTicks = 0;
    schedulePump(Math.min(50, scheduledPumpDelay(tabs.active)));
  };

  // ---- boot: restore the last session or open the home page ----

  const bookmarksReady = bookmarks.load().then(sync);

  async function showHome(tab: RemoteTab): Promise<boolean> {
    if (!splitVideo || tab.navState().hasPage || imports.has(tab)) return false;
    const pending = tab.pendingHistory;
    const entry = pending?.entries[pending.index];
    if (entry && (entry.url !== HOME_URL || entry.scrollY !== 0 || entry.stateJson !== null)) return false;
    const started = performance.now();
    const revision = stateOf(tab.id).navigationRevision;
    const scene = await loadHomeScene(viewport);
    if (!scene || scene.scale !== homeScale(viewport) || imports.has(tab) || tab.navState().hasPage ||
        pending !== tab.pendingHistory || closed || closing || tabs.tab(tab.id) !== tab ||
        stateOf(tab.id).navigationRevision !== revision || (restoring && addressSubmitted)) return false;
    if (!pending) tab.stageHistory({ index: 0, entries: [
      { url: HOME_URL, title: scene.title, scrollY: 0, stateJson: null, docKey: 1 },
    ] });
    scenes.set(tab, scene);
    hovered.delete(tab);
    const st = stateOf(tab.id);
    st.frame = {
      tabId: tab.id, seq: ++st.seq, url: HOME_URL, title: scene.title, width: viewport.width, height: viewport.height,
      scrollY: 0, contentHeight: scene.contentHeight, bytes: scene.bytes, durationMs: performance.now() - started,
      compiledHome: true, homeReference: scene.hash, frameRev: 0, scriptsRun: 0, scriptsLoaded: 0, scriptsFailed: 0, moduleUrls: 0, modulesLinked: 0,
      esmSupported: true, mutations: 0, scriptError: null, audio: [],
    };
    sync();
    broadcast({ type: "frame", frame: st.frame });
    return true;
  }

  function restoreTab(tab: RemoteTab, deferLoad = false): Promise<void> {
    const running = imports.get(tab);
    if (running) return running;
    const pending = tab.pendingHistory;
    if (!pending) return Promise.resolve();
    const work = loadingOp(tab, async () => {
      if (closed || tabs.tab(tab.id) !== tab || tab.pendingHistory !== pending) return;
      const frame = await tab.importSessionHistory(pending, viewport, deferLoad);
      if (frame || deferLoad) scenes.delete(tab);
    }).finally(() => imports.delete(tab));
    imports.set(tab, work);
    return work;
  }

  async function activatePage(tab: RemoteTab): Promise<void> {
    if (tab.navState().hasPage || closing || (stateOf(tab.id).loading && !imports.has(tab))) return;
    const scene = scenes.get(tab);
    if (scene && scene.scale === homeScale(viewport)) return;
    if (tab.url === HOME_URL && await showHome(tab)) return;
    if (restoring && addressSubmitted) return;
    if (tab.pendingHistory) await restoreTab(tab);
    if (!tab.navState().hasPage && !stateOf(tab.id).loading && tabs.tab(tab.id) === tab) await navigateTab(tab, HOME_URL);
  }

  const boot = (async (): Promise<void> => {
    const saved = await sessionFile?.load();
    if (saved) await tabs.stageSession(saved);
    if (initialViewport) await initialViewport;
    if (!addressSubmitted && launchUrl === undefined && !closing) await activatePage(tabs.active);
  })()
    .catch(error => console.error("Startup failed", error))
    .finally(() => { restoring = false; sync(); });

  // ---- static client ----

  const serveStatic = async (res: ServerResponse, pathname: string): Promise<boolean> => {
    const rel = pathname === "/" ? "index.html" : decodeURIComponent(pathname.slice(1));
    const file = resolve(CLIENT_ROOT, rel);
    if (!file.startsWith(CLIENT_ROOT + sep)) return false;
    const type = MIME[extname(file)];
    if (type === undefined) return false;
    try {
      const bytes = await readFile(file);
      res.writeHead(200, { "content-type": type, "content-length": bytes.byteLength, "cache-control": "no-cache" });
      res.end(bytes);
      return true;
    } catch {
      return false;
    }
  };

  const openEvents = (req: IncomingMessage, res: ServerResponse): void => {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ type: "snapshot", ...snapshot() } satisfies ShellEvent)}\n\n`);
    clients.add(res);
    const heartbeat = setInterval(() => res.write(": keep-alive\n\n"), 15_000);
    req.on("close", () => {
      clearInterval(heartbeat);
      clients.delete(res);
    });
    wake();
  };

  // ---- per-tab operations ----

  const tabAction = async (
    tab: RemoteTab,
    action: string,
    method: string,
    body: Record<string, unknown>,
  ): Promise<{ status: number; body: unknown } | "png" | null> => {
    if (method === "GET" && action === "frame.png") return "png";
    if (method === "DELETE" && action === "") {
      const history = tab.historyCheckpoint();
      const current = history?.entries[history.index];
      if (history !== undefined && current !== undefined && bookmarkable(current.url)) {
        recent.push(history);
        if (recent.length > 12) recent.shift();
      }
      tabs.close(tab.id);
      sync();
      await activatePage(tabs.active);
      return { status: 200, body: opResponse(tabs.active) };
    }
    if (method !== "POST") return null;
    if (action === "hover" && tab.pendingHistory && !imports.has(tab)) {
      const scene = scenes.get(tab);
      const st = stateOf(tab.id);
      if (scene && st.frame?.compiledHome && !st.loading && scene.scale === homeScale(viewport)) {
        const leave = body["leave"] === true;
        const hit = leave ? undefined : scene.hit(requireNumber(body, "x"), requireNumber(body, "y"));
        const state = hit?.state ?? 0;
        if (state !== (hovered.get(tab) ?? 0)) {
          hovered.set(tab, state);
          st.frame = { ...st.frame, seq: ++st.seq, homeReference: scene.reference(state) };
          broadcast({ type: "frame", frame: st.frame });
        }
        return { status: 200, body: { ok: true, hit: {
          cursor: hit?.cursor ?? "default", href: hit?.href ?? null, tag: hit?.tag ?? null, editable: null,
        } } satisfies HoverResponse };
      }
    }
    if (action !== "activate" && action !== "bookmark" && action !== "reopen" && action !== "navigate" && tab.pendingHistory) {
      const scene = scenes.get(tab);
      await restoreTab(tab, action === "html");
      if (scene && (action === "pointer-button" || action === "touch" || action === "click")) {
        const live = await enqueue(tab, () => tab.surface());
        if (tab.url !== HOME_URL || !scene.matches(live.pixels)) throw new HttpError(409, "Home layout changed");
      }
    }
    switch (action) {
      case "activate": {
        tabs.select(tab.id);
        sync();
        await activatePage(tab);
        wake();
        return { status: 200, body: opResponse(tab) };
      }
      case "bookmark": {
        await bookmarksReady;
        const url = requireString(body, "url");
        if (typeof body["saved"] !== "boolean" || !bookmarkable(url)) throw new HttpError(400, "Invalid bookmark");
        if (body["saved"] && url !== tab.url) throw new HttpError(409, "Page changed");
        await bookmarks.set(url, tab.title, body["saved"]);
        sync();
        return { status: 200, body: opResponse(tab) };
      }
      case "reopen": {
        const history = recent.pop();
        if (history === undefined) throw new HttpError(404, "No recently closed tab");
        tabs.create();
        const restored = tabs.active;
        try {
          await loadingOp(restored, async () => {
            if (await restored.importSessionHistory(history, viewport) === null) throw new Error("Cannot restore this tab");
          });
        } catch (error) {
          if (tabs.tab(restored.id) === restored) tabs.close(restored.id);
          recent.push(history);
          sync();
          throw error;
        }
        wake();
        return { status: 200, body: opResponse(restored) };
      }
      case "duplicate": {
        await tabs.duplicate(tab.id);
        sync();
        return { status: 200, body: opResponse(tabs.active) };
      }
      case "navigate": {
        const url = resolveAddressInput(requireString(body, "url"));
        await navigateTab(tab, url);
        wake();
        return { status: 200, body: opResponse(tab) };
      }
      case "html": {
        const html = requireString(body, "html");
        const title = typeof body["title"] === "string" ? basename(body["title"]) : "upload.html";
        await loadingOp(tab, () => tab.loadHtml(html, title, viewport));
        wake();
        return { status: 200, body: opResponse(tab) };
      }
      case "back":
        await loadingOp(tab, () => tab.back(viewport));
        wake();
        return { status: 200, body: opResponse(tab) };
      case "forward":
        await loadingOp(tab, () => tab.forward(viewport));
        wake();
        return { status: 200, body: opResponse(tab) };
      case "reload":
        await loadingOp(tab, () => tab.reload(viewport));
        wake();
        return { status: 200, body: opResponse(tab) };
      case "scroll": {
        const dx = Number(body["dx"] ?? 0) || 0;
        const dy = Number(body["dy"] ?? 0) || 0;
        const settle = body["settle"] === true;
        await enqueue(tab, () => tab.scrollBy(dx, dy, { settle, viewport }));
        sync();
        return { status: 200, body: opResponse(tab) };
      }
      case "hover": {
        const leave = body["leave"] === true;
        const x = leave && body["x"] === undefined ? -1 : requireNumber(body, "x");
        const y = leave && body["y"] === undefined ? -1 : requireNumber(body, "y");
        const hit = await enqueue(tab, () => tab.movePointer(x, y, leave));
        sync();
        wake();
        return { status: 200, body: { ok: true, hit: hitResult(hit) } satisfies HoverResponse };
      }
      case "wheel": {
        const x = requireNumber(body, "x");
        const y = requireNumber(body, "y");
        const dx = requireNumber(body, "dx");
        const dy = requireNumber(body, "dy");
        const modifiers = Number(body["modifiers"] ?? 0);
        if (!Number.isInteger(modifiers) || modifiers < 0 || modifiers > 15) throw new HttpError(400, "invalid wheel modifiers");
        await enqueue(tab, () => tab.wheelAt(x, y, dx, dy, modifiers));
        sync();
        wake();
        return { status: 200, body: opResponse(tab) };
      }
      case "pointer-button": {
        const phase = body["phase"];
        if (phase !== "down" && phase !== "up" && phase !== "cancel") throw new HttpError(400, "invalid pointer phase");
        const button = body["button"] ?? 0;
        if (button !== 0 && button !== 1 && button !== 2) throw new HttpError(400, "invalid pointer button");
        const x = requireNumber(body, "x");
        const y = requireNumber(body, "y");
        const editor = await loadingOp(tab, () => tab.pointerButtonAt(x, y, phase, button), 200);
        wake();
        return { status: 200, body: { ...opResponse(tab), editor } satisfies KeyResponse };
      }
      case "touch": {
        const phase = body["phase"];
        if (phase !== "down" && phase !== "move" && phase !== "up" && phase !== "cancel") {
          throw new HttpError(400, "invalid touch phase");
        }
        const x = requireNumber(body, "x");
        const y = requireNumber(body, "y");
        const pressure = requireNumber(body, "pressure");
        if (pressure < 0 || pressure > 1) throw new HttpError(400, "invalid touch pressure");
        const pointerId = body["pointerId"] === undefined ? 3 : requireNumber(body, "pointerId");
        if (!Number.isSafeInteger(pointerId) || pointerId < 3 || pointerId > 0x7fffffff) throw new HttpError(400, "invalid touch pointer ID");
        const editor = await loadingOp(tab, () => tab.touchAt(x, y, phase, pressure, pointerId), 200);
        wake();
        return { status: 200, body: { ...opResponse(tab), editor } satisfies KeyResponse };
      }
      case "click": {
        const x = requireNumber(body, "x");
        const y = requireNumber(body, "y");
        const result = await loadingOp(tab, () => tab.clickAt(x, y, viewport), 200);
        wake();
        const response: ClickResponse = {
          ...opResponse(tab),
          hit: hitResult(result.hit),
          navigated: result.navigated,
          editor: result.editor ?? null,
        };
        return { status: 200, body: response };
      }
      case "select": {
        const nodeId = requireString(body, "nodeId");
        const optionId = requireString(body, "optionId");
        await loadingOp(tab, () => tab.commitSelect(nodeId, optionId), 200);
        wake();
        return { status: 200, body: opResponse(tab) };
      }
      case "key": {
        const key = requireString(body, "key");
        const code = requireString(body, "code");
        const phase = body["phase"] ?? "press";
        if (phase !== "press" && phase !== "down" && phase !== "up") {
          throw new HttpError(400, "invalid key phase");
        }
        const editor = await loadingOp(tab, () => tab.pressKey(key, code, {
          phase, repeat: body["repeat"] === true, shiftKey: body["shiftKey"] === true,
          ctrlKey: body["ctrlKey"] === true, altKey: body["altKey"] === true, metaKey: body["metaKey"] === true,
        }), 200);
        wake();
        return { status: 200, body: { ...opResponse(tab), editor } satisfies KeyResponse };
      }
      case "insert-text": {
        const nodeId = requireString(body, "nodeId");
        const text = requireString(body, "text");
        const editor = await enqueue(tab, () => tab.insertText(nodeId, text));
        sync();
        wake();
        return { status: 200, body: { ...opResponse(tab), editor } satisfies KeyResponse };
      }
      case "clipboard": {
        const command = body["command"];
        if (command !== "copy" && command !== "cut" && command !== "paste") throw new HttpError(400, "invalid clipboard command");
        const text = command === "paste" ? requireString(body, "text") : "";
        const modifiers = Number(body["modifiers"] ?? 0);
        if (!Number.isInteger(modifiers) || modifiers < 0 || modifiers > 15 || (modifiers !== 0 && (modifiers & 3) === 0)) {
          throw new HttpError(400, "invalid clipboard modifiers");
        }
        const result = await enqueue(tab, () => tab.clipboard(command, text, modifiers));
        sync();
        wake();
        return { status: 200, body: {
          ...opResponse(tab), editor: result.editor, clipboardText: result.text, cutId: result.cutId,
        } satisfies ClipboardResponse };
      }
      case "finish-cut": {
        const id = requireString(body, "cutId");
        const editor = await enqueue(tab, () => tab.finishCut(id, body["written"] === true));
        sync();
        wake();
        return { status: 200, body: { ...opResponse(tab), editor } satisfies KeyResponse };
      }
      case "composition": {
        const phase = body["phase"];
        if (phase !== "start" && phase !== "update" && phase !== "commit" && phase !== "cancel") {
          throw new HttpError(400, "invalid composition phase");
        }
        const nodeId = requireString(body, "nodeId");
        const text = requireString(body, "text");
        const start = clampInt(body["start"], -1, 0x7fffffff, -1);
        const length = clampInt(body["length"], -1, 0x7fffffff, -1);
        const editor = await enqueue(tab, () => tab.editComposition({ phase, nodeId, text, start, length }));
        sync();
        wake();
        return { status: 200, body: { ...opResponse(tab), editor } satisfies KeyResponse };
      }
      case "text": {
        const nodeId = requireString(body, "nodeId");
        const text = requireString(body, "text");
        const caret = optionalInt(body, "caret");
        const selStart = optionalInt(body, "selStart");
        const selEnd = optionalInt(body, "selEnd");
        await enqueue(tab, () =>
          tab.commitText(nodeId, text, {
            ...(caret !== undefined ? { caret } : {}),
            ...(selStart !== undefined ? { selStart } : {}),
            ...(selEnd !== undefined ? { selEnd } : {}),
            preview: body["preview"] === true,
          }),
        );
        sync();
        if (body["preview"] !== true) wake();
        return { status: 200, body: opResponse(tab) };
      }
      case "pump": {
        const count = clampInt(body["count"], 1, 60, 1);
        await enqueue(tab, () => tab.pump(count, { settleMs: 16 }));
        sync();
        return { status: 200, body: opResponse(tab) };
      }
      default:
        return null;
    }
  };

  const resize = async (raw: unknown): Promise<OpResponse> => {
    const first = restoring;
    viewport = parseViewport(raw, viewport);
    beginViewport?.();
    beginViewport = undefined;
    await boot;
    const tab = tabs.active;
    if (first && addressSubmitted) return opResponse(tab);
    if (launchUrl !== undefined) {
      const target = resolveAddressInput(launchUrl);
      launchUrl = undefined;
      try {
        if (target === HOME_URL && !tab.pendingHistory && await showHome(tab)) return opResponse(tab);
        await navigateTab(tab, target);
      } catch (error) {
        if (!tab.navState().hasPage && tabs.active === tab) await navigateTab(tab, HOME_URL);
        throw error;
      }
      wake();
      return opResponse(tab);
    }
    if (scenes.has(tab) || tab.pendingHistory) await activatePage(tab);
    if (!scenes.has(tab) && !stateOf(tab.id).loading && viewportChanged(tab.viewport, viewport)) {
      await enqueue(tab, () => tab.applyViewport(viewport));
    }
    sync();
    return opResponse(tab);
  };

  const createTab = async (url?: string): Promise<OpResponse> => {
    await boot;
    const target = url === undefined ? HOME_URL : resolveAddressInput(url);
    const previous = tabs.active;
    tabs.create();
    const tab = tabs.active;
    if (target === HOME_URL && await showHome(tab)) return opResponse(tab);
    if (closed || tabs.tab(tab.id) !== tab) throw new HttpError(409, "Tab closed");
    const handoff = previous.offerTo(tab, target);
    if (handoff) {
      sync();
      await handoff;
    }
    if (closed || !tabs.openTabs.includes(tab)) throw new HttpError(409, "Tab closed");
    if (!stateOf(tab.id).navigationRevision) await navigateTab(tab, target);
    wake();
    return opResponse(tab);
  };

  const handleApi = async (req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> => {
    const method = req.method ?? "GET";
    const path = url.pathname;

    if (method === "GET" && path === "/api/events") {
      openEvents(req, res);
      return;
    }
    if (method === "GET" && path === "/api/health") {
      const ping = await tabs.active.ping();
      const health: HealthResponse = { ok: true, engine: "fine", tabs: tabs.openTabs.length, fonts: ping.fonts };
      sendJson(res, 200, health);
      return;
    }

    await boot;
    await bookmarksReady;

    if (method === "GET" && path === "/api/state") {
      sendJson(res, 200, { ok: true, ...snapshot() });
      return;
    }
    if (method === "POST" && path === "/api/viewport") {
      const body = await readBody(req);
      sendJson(res, 200, await resize(body["viewport"] ?? body));
      return;
    }
    if (method === "POST" && path === "/api/tabs") {
      const body = await readBody(req);
      sendJson(res, 200, await createTab(typeof body["url"] === "string" ? body["url"] : undefined));
      return;
    }
    if (method === "GET" && path === "/api/bookmarks") {
      sendJson(res, 200, { ok: true, bookmarks: bookmarks.list() });
      return;
    }
    if (method === "GET" && path === "/api/downloads") {
      sendJson(res, 200, { ok: true, downloads: downloads.map((d) => d.info) });
      return;
    }
    const download = /^\/api\/downloads\/(\d+)\/file$/.exec(path);
    if (method === "GET" && download !== null) {
      const record = downloads.find((d) => d.info.id === Number(download[1]));
      if (record === undefined || record.info.state !== "completed") throw new HttpError(404, "no such download");
      const info = await stat(record.info.path).catch(() => null);
      if (info === null || !info.isFile()) throw new HttpError(410, "download file is gone");
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "content-length": info.size,
        "content-disposition": `attachment; filename*=UTF-8''${encodeURIComponent(record.info.filename)}`,
      });
      createReadStream(record.info.path).pipe(res);
      return;
    }

    const tabRoute = /^\/api\/tabs\/(active|\d+)(?:\/([a-z.]+))?$/.exec(path);
    if (tabRoute !== null) {
      const tab = tabOf(tabRoute[1]!);
      if (method === "GET" && (tabRoute[2] === "video.scene.png" || tabRoute[2] === "video.rgba")) {
        const output = stateOf(tab.id).loading ? null : tab.videoOutput;
        if (output === null) {
          res.writeHead(204, { "cache-control": "no-store" }).end();
          return;
        }
        if (tabRoute[2] === "video.scene.png") {
          if (url.searchParams.get("scene") !== output.scene.id) {
            res.writeHead(204, { "cache-control": "no-store" }).end();
            return;
          }
          const png = videoScenePng(output.scene);
          res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store",
            "content-length": png.byteLength, "x-video-rect": JSON.stringify(output.scene.rect),
            "x-video-track": output.scene.track });
          res.end(png);
          return;
        }
        const { track, mediaTime, clockAt, ring, nextRing } = output.presentation;
        const now = performance.timeOrigin + performance.now();
        const clock = mediaTime + Math.max(0, now - clockAt) * track.rate / 1000;
        const sameRevision = url.searchParams.get("revision") === String(track.revision);
        const at = url.searchParams.get("at");
        const audible = sameRevision && at !== null && Number.isFinite(Number(at)) ? Number(at) : clock;
        const time = Math.min(track.bufferedEnd - 0.001, Math.max(clock - 0.3, Math.min(clock + 0.3, audible)));
        const preferNext = nextRing !== undefined && time >= nextRing.start;
        const matched = url.searchParams.get("track") === track.key;
        const future = matched && preferNext ? readVideoFrame(nextRing, time) : undefined;
        const frame = !matched ? undefined : future ?? readVideoFrame(ring, time) ?? readVideoFrame(ring, Math.min(clock, track.bufferedEnd - 0.001));
        const after = url.searchParams.get("after");
        const alreadyPresented = frame !== undefined && after !== null &&
          sameRevision && frame.time <= Number(after);
        if (frame === undefined || alreadyPresented) {
          res.writeHead(204, { "cache-control": "no-store" }).end();
          return;
        }
        const dimensions = future === undefined ? ring : nextRing!;
        res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store",
          "content-length": frame.pixels.byteLength, "x-video-width": String(dimensions.width), "x-video-height": String(dimensions.height),
          "x-video-clock": String(Math.min(clock, track.bufferedEnd)),
          "x-media-playback": JSON.stringify([{ ...track, time: frame.time }]) });
        res.end(frame.pixels);
        return;
      }
      if (method === "GET" && tabRoute[2] === "audio.pcm") {
        const key = url.searchParams.get("key") ?? "";
        const start = url.searchParams.get("start");
        if (key.length !== 36 || start === null || !/^\d{1,9}$/.test(start)) {
          throw new HttpError(400, "invalid audio window");
        }
        const pcm = await tab.audio(key, Number(start));
        if (pcm.samples === null) {
          res.writeHead(204, { "cache-control": "no-store" }).end();
          return;
        }
        res.writeHead(200, {
          "content-type": "application/octet-stream",
          "cache-control": "no-store",
          "content-length": pcm.samples.byteLength,
          "x-sample-rate": String(pcm.sampleRate),
          "x-channels": String(pcm.channels),
        });
        res.end(pcm.samples);
        return;
      }
      const body = method === "POST" ? await readBody(req) : {};
      const outcome = await tabAction(tab, tabRoute[2] ?? "", method, body);
      if (outcome === "png") {
        const png = stateOf(tab.id).png ?? tab.pngBytes;
        if (png === null) throw new HttpError(404, "tab has no frame yet");
        res.writeHead(200, {
          "content-type": "image/png",
          "content-length": png.byteLength,
          "cache-control": "no-store",
          "x-frame-seq": String(stateOf(tab.id).seq),
          "x-media-playback": JSON.stringify(stateOf(tab.id).frame?.audio ?? []),
          ...(tab.videoOutput === null || stateOf(tab.id).loading ? {} : { "x-video-scene": tab.videoOutput.scene.id }),
        });
        res.end(png);
        return;
      }
      if (outcome !== null) {
        sendJson(res, outcome.status, outcome.body);
        return;
      }
    }
    throw new HttpError(404, `no route ${method} ${path}`);
  };

  let listener: Server | undefined;
  const createListener = (): Server => process.getBuiltinModule("node:http").createServer((req, res) => {
    res.setHeader("x-content-type-options", "nosniff");
    res.setHeader("cross-origin-resource-policy", "same-origin");
    res.setHeader("referrer-policy", "no-referrer");
    res.setHeader("content-security-policy", "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; object-src 'none'; img-src 'self' blob: data:; style-src 'self' 'unsafe-inline'");
    const handle = async (): Promise<void> => {
      const address = listener?.address();
      if (!address || typeof address === "string") throw new HttpError(400, "Missing listener");
      const host = options.host ?? "127.0.0.1";
      const authority = (name: string) => (name.includes(":") ? "[" + name + "]" : name).toLowerCase() +
        (address.port === 80 ? "" : ":" + address.port);
      const allowed = new Set([authority(host), authority(req.socket.localAddress ?? address.address)]);
      if (["127.0.0.1", "::1", "localhost"].includes(host)) allowed.add(authority("localhost"));
      const requestHost = req.headers.host?.toLowerCase();
      if (!requestHost || !allowed.has(requestHost)) throw new HttpError(403, "Unrecognized shell host");
      const target = req.url ?? "/";
      if (!target.startsWith("/") || target.startsWith("//") || target.includes("\\")) throw new HttpError(400, "Invalid request path");
      const url = new URL(target, "http://shell.local");
      if (url.pathname.startsWith("/api/")) {
        const origin = req.headers.origin;
        const site = req.headers["sec-fetch-site"];
        if ((origin !== undefined && origin !== "http://" + req.headers.host) ||
            (site !== undefined && site !== "same-origin" && site !== "none")) {
          throw new HttpError(403, "Shell requests must be same-origin");
        }
        await handleApi(req, res, url);
        return;
      }
      if ((req.method === "GET" || req.method === "HEAD") && (await serveStatic(res, url.pathname))) return;
      throw new HttpError(404, "not found");
    };
    handle().catch((error: unknown) => {
      if (res.headersSent) {
        res.end();
        return;
      }
      const crashed = error instanceof RendererDeadError;
      const status = error instanceof HttpError ? error.status : crashed ? 502 : 500;
      const body: ErrorResponse = {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
        ...(crashed ? { crashed: true } : {}),
      };
      sync();
      sendJson(res, status, body);
    });
  });

  let checkpointSaved = false;
  const shell: AppShell = {
    get checkpointSaved() { return checkpointSaved; },
    setWindowVisible(visible) {
      if (windowVisible === visible || closed) return;
      windowVisible = visible;
      if (visible) shellMemory.setBackground(false, tabs.openTabs.length >= 6);
      sync();
      wake();
    },
    connect(listener) {
      listeners.add(listener);
      listener({ type: "snapshot", ...snapshot() });
      wake();
      return () => { listeners.delete(listener); };
    },
    resize,
    createTab,
    async act(id, action, body = {}) {
      const initial = restoring && action === "navigate" && tabs.activeId === id && typeof body["url"] === "string";
      if (initial) {
        addressSubmitted = true;
        launchUrl = undefined;
      }
      await boot;
      const outcome = await tabAction(initial ? tabs.active : tabOf(String(id)), action, "POST", body);
      if (outcome === null || outcome === "png") throw new Error(`unknown shell action ${action}`);
      return outcome.body as ClickResponse | ClipboardResponse | KeyResponse | OpResponse;
    },
    bookmarks: () => bookmarks.list(),
    bookmarksReady: () => bookmarksReady,
    async closeTab(id) {
      await boot;
      await tabAction(tabOf(String(id)), "", "DELETE", {});
    },
    async surface(id, journeySelectors = null, base = null, windowRead = false) {
      await boot;
      const tab = tabOf(String(id));
      const scene = scenes.get(tab);
      if (scene && journeySelectors === null) return scene.surface(hovered.get(tab));
      if (tab.pendingHistory) await restoreTab(tab);
      return enqueue(tab, () => {
        const request = tab.surface(journeySelectors, base, windowRead);
        if (windowVisible && !base) shellMemory.beforeSurface(id);
        return request;
      });
    },
    async audio(id, key, start, revision) {
      await boot;
      return tabOf(String(id)).audio(key, start, revision);
    },
    video(id) {
      return stateOf(id).loading ? null : tabs.tab(id)?.videoOutput ?? null;
    },
    playback(id) {
      return stateOf(id).loading ? [] : tabs.tab(id)?.playback() ?? [];
    },
    async close() {
      if (closed) return;
      closing = true;
      beginViewport?.();
      await boot;
      await bookmarksReady;
      if (saveTimer !== null) {
        clearTimeout(saveTimer);
        saveTimer = null;
      }
      closed = true;
      shellMemory.setBackground(false);
      await bookmarks.settled();
      try {
        checkpointSaved = await saveSession();
      } catch {
        console.error("Session write failed");
      }
      if (pumpTimer !== null) clearTimeout(pumpTimer);
      for (const client of clients) client.end();
      clients.clear();
      listeners.clear();
      const server = listener;
      if (server?.listening) {
        await new Promise<void>((resolveClose) => {
          server.close(() => resolveClose());
          server.closeAllConnections();
        });
      }
      await tabs.dispose();
    },
  };
  return { shell, get server() { return listener ??= createListener(); } };
}

export function createAppShell(options: AppServerOptions = {}, launchUrl?: string): AppShell {
  return prepareAppShell(options, true, launchUrl).shell;
}

export async function startAppServer(options: AppServerOptions = {}): Promise<AppServer> {
  const host = options.host ?? "127.0.0.1";
  const { server, shell } = prepareAppShell(options);
  try {
    const port = await listen(server, host, options.port ?? 7788);
    const url = `http://${host.includes(":") ? `[${host}]` : host}:${port}/`;
    return { url, port, host, close: () => shell.close() };
  } catch (error) {
    await shell.close();
    throw error;
  }
}
