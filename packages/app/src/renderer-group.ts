import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { rasterMemory } from "./renderer-memory.js";
import { closeSync, mkdtempSync, rmSync } from "node:fs";
import { rm } from "node:fs/promises";
import { Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { listenVideo, sendVideo } from "./video-pipe.js";
import type { Feedback } from "./renderer-video.js";
import { SurfaceReader } from "./surface-channel.js";
import { activeRendererPages, maxRendererPages, type RendererPacket } from "./renderer-channel.js";
import { sandboxCommand } from "./renderer-sandbox.js";

interface PageScope {
  readonly origin: string;
  readonly profile: string | undefined;
  readonly downloads: string | undefined;
  readonly storage: object;
  readonly cookies: object;
}

export type HostMessage =
  | { slot: number; packet: RendererPacket }
  | { slot: number; close: true }
  | { slot: number; status: number }
  | { slot: number; rss: number; playing: boolean };

const groups = new Set<PageGroup>();
let windowExchange = false;

export function enableWindowExchange(): void {
  windowExchange = true;
}

class PageGroup {
  readonly root = mkdtempSync(join(tmpdir(), "shia-origin-"));
  readonly child: ChildProcess;
  readonly video: Socket;
  readonly exchange = rasterMemory()?.createExchange?.();
  readonly patches = this.exchange === undefined ? undefined : rasterMemory()?.mapPatches?.(this.exchange);
  readonly slots = new Map<number, PageSlot>();
  fontCatalog?: object;
  rss = 0;
  next = 0;
  closing = false;

  constructor(readonly scope: PageScope) {
    try {
      const { command, args, options } = sandboxCommand(this.root, scope.profile, scope.origin);
      if (this.exchange !== undefined) options.env["SHIA_MEDIA_EXCHANGE"] = "1";
      if (this.patches) options.env["SHIA_PATCH_EXCHANGE"] = "1";
      if (this.patches && windowExchange) options.env["SHIA_WINDOW_EXCHANGE"] = "1";
      options.env["SHIA_GROUP_ENGINE"] = "1";
      args.splice(args.length - 1, 0, process.platform === "darwin" ? "--max-semi-space-size=2" : "--max-semi-space-size=4");
      this.child = spawn(command, args, { ...options, serialization: "advanced",
        stdio: ["ignore", "ignore", "inherit", "ipc", "pipe", "pipe", this.exchange ?? "ignore"] });
    } catch (error) {
      if (this.exchange !== undefined) closeSync(this.exchange);
      rmSync(this.root, { recursive: true, force: true });
      throw error;
    }
    const pipe = this.child.stdio.at(5);
    if (!(pipe instanceof Socket)) {
      this.child.kill();
      if (this.exchange !== undefined) closeSync(this.exchange);
      throw new Error("Missing video transport");
    }
    this.video = pipe;
    this.video.unref();
    listenVideo(this.video, true, (slot, packet) => this.slots.get(slot)?.emit("video-frame", packet), () => this.stop());
    const input = this.child.stdio[4];
    if (input instanceof Socket) {
      input.unref();
      const reader = new SurfaceReader((frame, id) => this.slots.get(id)?.emit("surface", frame), true);
      input.on("data", (chunk: Buffer) => {
        try { reader.push(chunk); }
        catch { this.stop(); }
      });
      input.once("error", () => this.stop());
      input.once("end", () => this.stop());
    }
    this.child.on("message", (message: HostMessage) => {
      const slot = this.slots.get(message?.slot);
      if (!slot) return;
      if ("rss" in message) {
        this.rss = message.rss;
        slot.playing = message.playing;
        slot.ready = true;
      } else if ("packet" in message) slot.emit("message", message.packet);
      else if ("status" in message) this.release(slot, message.status);
    });
    this.child.once("error", () => this.child.pid ? this.stop() : this.finish());
    this.child.once("exit", () => this.finish());
    groups.add(this);
  }

  matches(other: PageScope): boolean {
    const { cookies, storage, origin, profile, downloads } = this.scope;
    if (this.closing || !this.child.connected || this.slots.size >= maxRendererPages || this.next >= 0xffffffff ||
        cookies !== other.cookies || storage !== other.storage || profile !== other.profile ||
        downloads !== other.downloads || origin !== other.origin || this.rss >= 384 * 1024 * 1024) return false;
    let foreground = 0;
    for (const slot of this.slots.values()) {
      if (slot.playing || this.slots.size >= 4 && !slot.ready) return false;
      if (this.slots.size < activeRendererPages) continue;
      if (!slot.checkpointed || slot.timer) return false;
      if (!slot.reduced && ++foreground > 1) return false;
    }
    return true;
  }

  release(slot: PageSlot, code: number): void {
    if (!this.slots.delete(slot.id)) return;
    clearTimeout(slot.timer);
    slot.exitCode = code;
    slot.emit("exit", code);
    if (!this.slots.size) this.stop();
  }

  stop(): void {
    if (this.closing) return;
    this.closing = true;
    groups.delete(this);
    this.child.ref();
    this.child.kill("SIGKILL");
  }

  finish(): void {
    if (this.exchange !== undefined) closeSync(this.exchange);
    this.closing = true;
    groups.delete(this);
    for (const slot of this.slots.values()) this.release(slot, this.child.exitCode ?? (this.child.pid ? 1 : 126));
    void rm(this.root, { recursive: true, force: true, maxRetries: 3 }).catch(error => console.error("Renderer cleanup failed", error));
  }
}

export class PageSlot extends EventEmitter {
  readonly scratch: string;
  readonly id: number;
  timer?: NodeJS.Timeout;
  exitCode: number | null = null;
  ready = false;
  checkpointed = false;
  reduced = false;
  playing = false;

  constructor(private readonly group: PageGroup) {
    super();
    this.scratch = mkdtempSync(join(group.root, "page-"));
    this.id = ++group.next;
    group.slots.set(this.id, this);
  }

  catalogUpdate(catalog: object): object {
    if (this.group.fontCatalog === catalog) return {};
    this.group.fontCatalog = catalog;
    return catalog;
  }

  get patches(): SharedArrayBuffer | undefined { return this.group.patches; }
  get exchange(): number | undefined { return this.group.exchange; }
  get connected(): boolean { return !this.timer && this.exitCode === null && this.group.child.connected; }
  get pid(): number | undefined { return this.group.child.pid; }
  unref(): void { this.group.child.unref(); }

  feedback(message: Feedback): void {
    if (this.connected) sendVideo(this.group.video, this.id, message);
  }

  send(packet: RendererPacket, callback: (error: Error | null) => void): void {
    this.group.child.send({ slot: this.id, packet } satisfies HostMessage, callback);
  }

  terminate(): void {
    if (this.timer || this.exitCode !== null || this.group.closing) return;
    if (this.group.slots.size === 1 || !this.group.child.connected) return this.group.stop();
    this.timer = setTimeout(() => this.group.stop(), 3000);
    this.group.child.send({ slot: this.id, close: true } satisfies HostMessage, error => {
      if (error) this.group.stop();
    });
  }
}

export function acquirePageSlot(scope: PageScope): PageSlot {
  for (const group of groups) {
    if (group.matches(scope)) return new PageSlot(group);
  }
  const group = new PageGroup(scope);
  try {
    return new PageSlot(group);
  } catch (error) {
    if (!group.slots.size) group.stop();
    throw error;
  }
}
