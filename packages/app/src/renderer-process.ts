import { consumePatch, releasePatch, type MappedPatch } from "./patch-exchange.js";
import { AsyncLocalStorage } from "node:async_hooks";
import { rendererFontPayload } from "@browser-engine/cli/transport";
import { SurfaceReader } from "./surface-channel.js";
import { attachAudio, attachMedia, type MappedAudio } from "./media-exchange.js";
import { RendererVideo } from "./renderer-video.js";
import type { MediaOutputUpdate } from "./media-scene.js";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MessageChannel, MessagePort, workerData } from "node:worker_threads";
import { RendererChannel, type RendererPacket } from "./renderer-channel.js";
import { PageSlot } from "./renderer-group.js";
import { sandboxCommand } from "./renderer-sandbox.js";
import type { StoragePortConnector } from "./local-storage.js";

const localFontCatalog = process.platform === "darwin" ? Object.freeze({ systemFonts: "system-index" }) : undefined;

interface RendererOptions {
  slot?: PageSlot;
  scratch?: string;
  profile?: string;
  origin?: string;
  connect?: StoragePortConnector;
  family?: { count: number };
  depth?: number;
}

class FrameProxy extends EventEmitter {
  readonly #port: MessagePort;
  readonly #done: Promise<void>;
  pid: number | undefined;

  constructor(broker: MessagePort) {
    super();
    const { port1, port2 } = new MessageChannel();
    this.#port = port1;
    this.#done = new Promise(resolve => port1.once("close", () => {
      this.emit("exit");
      resolve();
    }));
    port1.on("message", (message: unknown) => {
      const start = message as { type?: unknown; pid?: unknown } | null;
      if (start?.type === "frame-started" && typeof start.pid === "number") this.pid = start.pid;
      else this.emit("message", message);
    });
    broker.postMessage(port2, [port2]);
  }

  postMessage(value: unknown, transfer?: readonly MessagePort[]): void {
    this.#port.postMessage(value, transfer ? [...transfer] : []);
  }

  unref(): void { this.#port.unref(); }

  terminate(): Promise<void> {
    this.#port.close();
    return this.#done;
  }
}

export type FrameRenderer = FrameProxy | RendererProcess;

function startFrame(options: RendererOptions, entry?: string): RendererProcess {
  const storage = options.connect ? new MessageChannel() : undefined;
  try {
    if (storage) options.connect?.(storage.port1);
    return new RendererProcess("frame", {
      ...(entry ? { entry } : {}),
      ...(storage ? { storagePort: storage.port2 } : {}),
    }, options);
  } catch (error) {
    storage?.port1.close();
    storage?.port2.close();
    throw error;
  }
}

export const pageFrameBroker = new AsyncLocalStorage<MessagePort>();

export function spawnFrame(entry: string, connect?: StoragePortConnector): FrameRenderer {
  const data = workerData as { sandboxed?: boolean; frameBroker?: unknown } | null;
  if (!data?.sandboxed && process.env["SHIA_RENDERER_CHILD"] !== "1") return startFrame(connect ? { connect } : {}, entry);
  const broker = pageFrameBroker.getStore() ?? data?.frameBroker;
  if (!(broker instanceof MessagePort)) throw new Error("Frame broker unavailable");
  return new FrameProxy(broker);
}

export class RendererProcess extends EventEmitter {
  readonly #child: ChildProcess | PageSlot;
  readonly #channel: RendererChannel;
  readonly #done: Promise<void>;
  #dead = false;
  readonly windowReads = new Set<number>();
  readonly scratch: string;
  #passive = false;
  #committed = false;
  #background = false;
  #hidden = false;
  #playing = false;
  #scheduleIdle: (() => void) | undefined;
  #painted: (() => void) | undefined;
  #connect: StoragePortConnector | undefined;
  readonly #origin: string | undefined;

  reuseForPage(origin: string, launch: object, connect: StoragePortConnector): void {
    if (!this.#passive || this.#dead || this.#origin !== origin) throw new Error("Invalid renderer handoff");
    this.#connect = connect;
    this.#passive = false;
    this.#committed = false;
    this.#hidden = false;
    this.#playing = false;
    this.#background = false;
    if (this.#child instanceof PageSlot) {
      this.#child.reduced = false;
      this.#child.checkpointed = false;
    }
    this.postMessage({ kind: "new-page", launch });
  }

  constructor(role: "page" | "frame" | "network", data: object, settings: RendererOptions = {}) {
    super();
    const { scratch, profile, origin, connect, family = { count: 0 }, depth = 0 } = settings;
    this.#connect = connect;
    this.#origin = origin;
    const temp = scratch ?? mkdtempSync(join(tmpdir(), "shia-frame-"));
    this.scratch = temp;
    try {
      if (settings.slot) this.#child = settings.slot;
      else {
        const { command, args, options } = sandboxCommand(temp, profile, origin, role === "network");
        this.#child = spawn(command, args, { ...options, stdio: ["ignore", "ignore", "inherit", "ipc", role === "page" ? "pipe" : "ignore"], serialization: "advanced" });
      }
    } catch (error) {
      if (!scratch) rmSync(temp, { recursive: true, force: true });
      throw error;
    }
    const child = this.#child;
    if (child instanceof PageSlot) {
      child.on("surface", (frame: ArrayBuffer) => {
        if (!this.#dead) this.emit("message", frame, []);
      });
    } else if (role === "page") {
      const input = child.stdio[4];
      if (input && "read" in input) {
        const reader = new SurfaceReader(frame => {
          if (!this.#dead) this.emit("message", frame, []);
        });
        input.on("data", (chunk: Buffer) => {
          try { reader.push(chunk); }
          catch { input.destroy(); this.#stop(); }
        });
        input.once("error", () => this.#stop());
        input.once("end", () => this.#stop());
      }
    }
    const broker = new MessageChannel();
    const descendants = new Set<RendererProcess>();
    broker.port1.on("message", (port: unknown) => {
      if (!(port instanceof MessagePort)) return;
      if (this.#dead || family.count >= 128 || depth >= 16) return port.close();
      let frame: RendererProcess;
      try {
        frame = startFrame({ family, depth: depth + 1, ...(this.#connect ? { connect: this.#connect } : {}) });
      } catch {
        port.close();
        return;
      }
      descendants.add(frame);
      family.count++;
      frame.unref();
      frame.once("exit", () => {
        descendants.delete(frame);
        family.count--;
        port.close();
      });
      port.postMessage({ type: "frame-started", pid: frame.pid });
      port.on("message", value => {
        try { frame.postMessage(value); }
        catch { void frame.terminate(); }
      });
      frame.on("message", (value: unknown, ports: MessagePort[]) => port.postMessage(value, ports));
      port.once("close", () => { void frame.terminate(); });
      port.unref();
    });
    broker.port1.unref();
    this.#channel = new RendererChannel(true, packet => {
      if (child.connected) child.send(packet, error => { if (error) this.#stop(); });
    });
    const video = new RendererVideo(false, frame => {
      if (child instanceof PageSlot && frame.kind === "ring-feedback") child.feedback(frame);
      else this.#channel.post(frame);
    }, undefined, child instanceof PageSlot ? region => attachMedia(child.exchange, region, true) : undefined);
    if (child instanceof PageSlot) child.on("video-frame", packet => {
      if (!this.#dead) video.accept(packet);
    });
    this.#done = new Promise<void>(resolve => {
      const stop = (): void => {
        if (this.#dead) return;
        this.#dead = true;
        if (role === "network" && service === this) service = undefined;
        broker.port1.close();
        const stopped = Array.from(descendants, frame => frame.terminate());
        video.close();
        this.#channel.close();
        if (!scratch) stopped.push(rm(temp, { recursive: true, force: true, maxRetries: 2 }).catch((error: unknown) => {
          console.error("Renderer scratch cleanup failed", error);
        }));
        void Promise.all(stopped).then(() => {
          resolve();
          this.emit("exit", child.exitCode ?? (child.pid ? 1 : 126));
        });
      };
      child.once("exit", stop);
      child.once("error", () => {
        if (child.pid) this.#stop();
        else stop();
      });
    });
    child.on("message", (packet: RendererPacket) => {
      try {
        this.#channel.receive(packet, (value, ports) => {
          if (video.accept(value)) return;
          if (child instanceof PageSlot && (value as MappedPatch | null)?.kind === "mapped-patch") {
            if (!child.patches) throw new Error("No patch exchange");
            const descriptor = value as MappedPatch;
            const reply = consumePatch(child.patches, descriptor, this.windowReads.delete(descriptor.id)
              ? () => child.connected ? child.exchange : undefined : undefined);
            if (process.env["SHIA_RENDER_TRACE"] === "1") console.error("[shia-mapped-patch]", descriptor.length);
            if (this.#committed && !this.#playing && reply.patch) this.#painted?.();
            if (!this.emit("mapped-patch", descriptor.id, reply)) releasePatch(reply.pixels);
            return;
          }
          if (child instanceof PageSlot && (value as MappedAudio | null)?.kind === "mapped-audio") {
            const descriptor = value as MappedAudio;
            const audio = attachAudio(child.exchange, descriptor);
            this.#channel.post({ kind: "audio-attached", id: descriptor.id });
            this.emit("mapped-audio", descriptor.id, audio);
            return;
          }
          if (role === "page" && value && typeof value === "object" && "kind" in value && value.kind === "renderer-checkpoint") {
            if (child instanceof PageSlot) child.checkpointed = true;
            const prior = this.#passive;
            this.#passive = (value as { checkpoint?: { passive?: boolean } }).checkpoint?.passive === true;
            const changed = !this.#committed || prior !== this.#passive;
            this.#committed = true;
            if (changed) this.#scheduleIdle?.();
          }
          const update = value as MediaOutputUpdate;
          if (update?.kind === "media-output") {
            const playing = update.presentation?.track.playing === true || update.audio.some(track => track.playing);
            if (playing !== this.#playing) {
              this.#playing = playing;
              this.#scheduleIdle?.();
            }
          }
          this.emit("message", update?.kind === "media-output" ? video.update(update) : value, ports);
        });
      } catch (error) {
        console.error("Renderer channel failed", error);
        this.#stop();
      }
    });
    if (role === "network") {
      broker.port2.close();
    } else {
      const network = openNetworkConnection(() => this.#playing ? 0 : this.#hidden && this.#background ? 80
        : this.#passive ? 900 : this.#committed || role === "frame" ? 2400 : 0,
        role === "page" && origin && /^https?:\/\//.test(origin) ? origin : undefined);
      this.#scheduleIdle = network.scheduleIdle;
      this.#painted = network.painted;
      const catalog = localFontCatalog ?? rendererFontPayload();
      this.#channel.post({ role, data: { ...data, ...(settings.slot ? { scratch: temp, ...settings.slot.catalogUpdate(catalog) } : catalog),
        frameBroker: broker.port2, networkPort: network.port } });
    }
  }

  get pid(): number | undefined { return this.#child.pid; }

  postMessage(value: unknown, _transfer?: readonly unknown[]): void {
    if (this.#dead) return;
    if (value && typeof value === "object" && "kind" in value &&
        (value.kind === "visibility" || value.kind === "memory-budget")) {
      const prior = this.#hidden && this.#background;
      if ("hidden" in value) this.#hidden = value.hidden === true;
      if (value.kind === "memory-budget") this.#background = "background" in value && value.background === true;
      const reduced = this.#hidden && this.#background;
      if (this.#child instanceof PageSlot) this.#child.reduced = reduced;
      if (prior !== reduced) this.#scheduleIdle?.();
    }
    this.#channel.post(value);
  }

  unref(): void {
    this.#child.unref();
    if (this.#child instanceof PageSlot) return;
    const input = this.#child.stdio[4];
    if (input instanceof Socket) input.unref();
  }

  #stop(): void {
    if (this.#dead) return;
    if (this.#child instanceof PageSlot) return this.#child.terminate();
    this.#child.ref();
    this.#child.kill("SIGKILL");
  }

  terminate(): Promise<void> {
    this.#stop();
    return this.#done;
  }
}

let service: RendererProcess | undefined;
let owners = 0;
let retirement: NodeJS.Timeout | undefined;
let lastEarlyRetirement = -Infinity;

export function networkProcessId(): number | undefined {
  return service?.pid;
}

function retireService(): void {
  process.off("beforeExit", retireService);
  clearTimeout(retirement);
  if (owners !== 0) return;
  void service?.terminate();
  service = undefined;
}

function networkService(): RendererProcess {
  if (service) return service;
  const worker = new RendererProcess("network", {});
  service = worker;
  worker.unref();
  return worker;
}

function openNetworkConnection(idleDelay: () => number, prepare: string | undefined) {
  const { port1, port2 } = new MessageChannel();
  let upstream: MessagePort | undefined;
  let starting = true;
  owners++;
  process.off("beforeExit", retireService);
  clearTimeout(retirement);
  if (prepare && !service) {
    try {
      const worker = networkService();
      if (prepare.startsWith("http://")) worker.postMessage({ type: "prepare-http" });
    } catch (error) {
      if (process.env["SHIA_RENDER_TRACE"] === "1") console.error("[shia-network-start]", error);
    }
  }
  let connected: RendererProcess | undefined;
  let serial = 0;
  let idleThrough = -1;
  let idleSince = performance.now();
  let documentReady = false;
  let inlineReady = false;
  let localFrames = 0;
  let lastIdleRelease = -Infinity;
  let keepUntil = 0;
  let idle: NodeJS.Timeout | undefined;
  const release = (quiescent = false) => {
    clearTimeout(idle);
    if (!upstream && !starting) return;
    starting = false;
    upstream?.close();
    upstream = undefined;
    connected = undefined;
    if (--owners !== 0 || !service) return;
    if (quiescent && (documentReady || localFrames >= 3 && serial <= 3) && performance.now() - lastEarlyRetirement > 5000) {
      lastEarlyRetirement = performance.now();
      retireService();
      return;
    }
    process.once("beforeExit", retireService);
    const delay = quiescent ? performance.now() - idleSince >= 80 ? 24 : 75 : 750;
    retirement = setTimeout(retireService, delay);
    retirement.unref();
  };
  const scheduleIdle = () => {
    if (!starting && (!upstream || idleThrough !== serial)) return;
    const grace = documentReady ? owners === 1 && performance.now() - lastEarlyRetirement > 5000 ? 1 : 32 : idleDelay();
    if (!grace && starting) return;
    clearTimeout(idle);
    if (!grace) return;
    const owner = upstream;
    const local = localFrames >= 3 && serial <= 3 && performance.now() - lastEarlyRetirement > 5000;
    const delay = local ? Math.min(grace, 180) : owners >= 4 && grace <= 900 ? Math.min(grace, 250) : grace;
    const deadline = Math.max(idleSince + delay, keepUntil, inlineReady ? idleSince + 32 : 0);
    idle = setTimeout(() => {
      if (upstream !== owner || !starting && idleThrough !== serial || !documentReady && !idleDelay()) return;
      if (inlineReady && (owners !== 1 || serial > 3 || performance.now() - lastEarlyRetirement <= 5000)) {
        inlineReady = documentReady = false;
        scheduleIdle();
        return;
      }
      if (owner) lastIdleRelease = performance.now();
      release(true);
    }, Math.max(0, deadline - performance.now())).unref();
  };
  idle = setTimeout(() => { if (starting) release(); }, 4000).unref();
  port1.on("message", (command: { type?: string; source?: string; port?: MessagePort }) => {
    const port = command?.port;
    if (command?.type === "document-ready" && !port) {
      if (upstream && !documentReady) {
        inlineReady = command.source === "inline";
        if (inlineReady && (owners !== 1 || serial > 3 || idleThrough !== serial || performance.now() < keepUntil)) {
          inlineReady = false;
          return;
        }
        documentReady = true;
        scheduleIdle();
      }
      return;
    }
    if (!command || !["resolve", "request", "release", "websocket"].includes(command.type ?? "") ||
        (command.type !== "release" && !(port instanceof MessagePort))) {
      if (port instanceof MessagePort) port.close();
      return;
    }
    try {
      if (!upstream || !service || connected !== service) {
        if (command.type === "release") return;
        release();
        connected = networkService();
        const now = performance.now();
        if (now - lastIdleRelease < 15000) keepUntil = now + 30000;
        const owner = new MessageChannel();
        process.off("beforeExit", retireService);
        clearTimeout(retirement);
        owners++;
        serial = 0;
        idleThrough = -1;
        upstream = owner.port1;
        owner.port1.on("message", (receipt: { idleThrough?: number }) => {
          if (upstream !== owner.port1 || receipt?.idleThrough !== serial) return;
          idleThrough = serial;
          idleSince = performance.now();
          scheduleIdle();
        });
        owner.port1.once("close", () => { if (upstream === owner.port1) release(); });
        owner.port1.unref();
        connected.postMessage({ type: "attach", port: owner.port2 });
      }
      if (command.type !== "release") {
        inlineReady = documentReady = false;
        localFrames = 0;
        clearTimeout(idle);
        serial++;
      }
      upstream.postMessage(command, port instanceof MessagePort ? [port] : []);
    } catch {
      if (port instanceof MessagePort) port.close();
      release();
    }
  });
  port1.once("close", () => release());
  port1.unref();
  const painted = () => {
    if (upstream && serial <= 3 && idleThrough === serial && localFrames < 3 && ++localFrames === 3) scheduleIdle();
  };
  return { port: port2, scheduleIdle, painted };
}
