import { installRendererCatalog } from "@browser-engine/cli/renderer-fonts";
import { Socket } from "node:net";
import { isSurfacePacket } from "./surface-channel.js";
import type { HostMessage } from "./renderer-group.js";
import type { MediaOutputUpdate } from "./media-scene.js";
import { RendererMemory } from "./renderer-memory.js";
import { RendererVideo } from "./renderer-video.js";
import { MessageChannel, type MessagePort, Worker } from "node:worker_threads";
import { maxRendererPages, RendererChannel, type RendererPacket } from "./renderer-channel.js";

if (!process.send || process.env["SHIA_RENDERER_CHILD"] !== "1") throw new Error("Missing browser channel");

const slots = new Map<number, ReturnType<typeof open>>();
let lastSlot = 0;
let relay: Worker | undefined;

function relayFrames(slot: number, rings: import("@browser-engine/cli").VideoFrameRing[]): void {
  if (!relay) {
    if (!rings.length) return;
    relay = new Worker(new URL("./video-relay.js", import.meta.url), { workerData: { fd: 5 },
      resourceLimits: { maxYoungGenerationSizeMb: 4 } });
    relay.once("error", error => { console.error(error); process.exit(1); });
    relay.once("exit", () => process.exit(1));
    relay.unref();
  }
  relay.postMessage({ slot, rings });
}
let surfaces: Socket | undefined;
let origin: string | undefined;
const grouped = process.env["SHIA_GROUP_ENGINE"] === "1";
type GroupEngine = Pick<typeof import("./webcontent-worker.js"), "startGroupPage">;
type LaunchData = Parameters<GroupEngine["startGroupPage"]>[0]["launch"];
let engine: Promise<GroupEngine> | undefined;
const hostMemory = grouped ? undefined : new RendererMemory(() => !!surfaces?.writableLength, 0, "host");

function updateMemory(): void {
  if (!hostMemory) return;
  for (const page of slots.values()) {
    if (!page.idle) {
      hostMemory.setBackground(false);
      return;
    }
  }
  hostMemory.setBackground(slots.size > 0);
}

function send(message: HostMessage | RendererPacket): void {
  if (process.connected) process.send!(message, (error: Error | null) => { if (error) process.exit(1); });
}

function open(slot: number) {
  const channel = new RendererChannel(false, packet => send(slot ? { slot, packet } : packet));
  const video = new RendererVideo(true, packet => channel.post(packet), slot ? rings => relayFrames(slot, rings) : undefined);
  let worker: Worker | MessagePort | undefined;
  const route = slot ? Buffer.alloc(4) : undefined;
  route?.writeUInt32LE(slot);
  let closing = false;
  let playing = false;
  let background = false;
  let sampledAt = -Infinity;
  const finish = (status: number) => {
    if (!slot) process.exit(status);
    if (!slots.delete(slot)) return;
    updateMemory();
    channel.close();
    video.close();
    send({ slot, status });
  };
  function close(): void {
    if (closing) return;
    closing = true;
    if (worker instanceof Worker) void worker.terminate();
    else if (worker) worker.postMessage({ kind: "close-page" });
    else finish(0);
  }
  function receive(packet: RendererPacket): void {
    if (closing) return;
    channel.receive(packet, (value, ports) => {
      if (video.accept(value)) return;
      if (worker) {
        if (!grouped && value && typeof value === "object" && "kind" in value &&
            (value.kind === "memory-budget" || value.kind === "new-page")) {
          background = value.kind === "memory-budget" && "background" in value && value.background === true;
          updateMemory();
        }
        worker.postMessage(value, value instanceof ArrayBuffer ? [value] : ports);
        return;
      }
      const { role, data } = value as { role: string; data: { entry?: string; originLock?: string; scratch?: string; systemFonts?: unknown; systemUiFont?: unknown } };
      if (!!slot !== grouped) throw new Error("Invalid renderer role");
      if (slot) {
        if (role !== "page" || !data.originLock || !data.scratch || origin && origin !== data.originLock) throw new Error("Invalid renderer scope");
        origin = data.originLock;
      }
      if (role !== "page" && role !== "frame") throw new Error("Invalid renderer role");
      const entry = role === "page" ? "./webcontent-worker.js" : data.entry ?? "./oopif-worker.js";
      if (role === "page" && !surfaces) {
        surfaces = new Socket({ fd: 4, readable: false, writable: true });
        surfaces.once("error", () => process.exit(1));
      }
      const url = new URL(entry, import.meta.url);
      const bundled = process.env["SHIA_RENDERER_BUNDLE"] === "1" && (role === "page" ||
        role === "frame" && url.href === new URL("./oopif-worker.js", import.meta.url).href);
      const script = bundled ? new URL("./renderer-engine.js", import.meta.url) : url;
      if (slot) {
        const { systemFonts, systemUiFont, ...launch } = data;
        if (!engine) {
          installRendererCatalog(origin!, systemFonts, systemUiFont);
          engine = import(script.href) as Promise<GroupEngine>;
        }
        const { port1, port2 } = new MessageChannel();
        worker = port1;
        port1.once("close", () => finish(closing ? 0 : 1));
        void engine.then(({ startGroupPage }) => {
          if (closing) {
            port2.close();
            return;
          }
          startGroupPage({ channel: port2, launch: launch as LaunchData });
        }).catch(error => {
          console.error(error);
          process.exit(1);
        });
      } else {
        worker = new Worker(script, {
          workerData: { ...data, sandboxed: true, frameRenderer: role === "frame" }, transferList: ports,
        });
        worker.once("error", error => { console.error(error); close(); });
        worker.once("exit", finish);
      }
      worker.on("message", (message: unknown) => {
        if (closing && (message as { kind?: string } | null)?.kind !== "mapped-patch") return;
        if (surfaces && isSurfacePacket(message) && !surfaces.writableNeedDrain) {
          const packet = message as ArrayBuffer & { transfer?: (size: number) => ArrayBuffer };
          if (route) {
            surfaces.cork();
            surfaces.write(route);
          }
          surfaces.write(Buffer.from(packet), () => {
            packet.transfer?.(0);
            hostMemory?.afterBackgroundWork();
          });
          if (route) surfaces.uncork();
          return;
        }
        const output = message as MediaOutputUpdate | null;
        if (slot) {
          const active = output?.kind === "media-output" ? output.audio.some(track => track.playing) ||
            output.presentation?.track.playing === true : playing;
          if (active !== playing || performance.now() - sampledAt >= 1000 ||
              (message as { kind?: string } | null)?.kind === "renderer-checkpoint") {
            sampledAt = performance.now();
            if (playing !== active) {
              playing = active;
              updateMemory();
            }
            send({ slot, rss: process.memoryUsage.rss(), playing });
          }
        }
        channel.post(output?.kind === "media-output" ? video.update(output) : message);
      });
    });
  }
  return { close, receive, get idle() { return background && !playing; } };
}

process.on("disconnect", () => process.exit(0));
process.on("message", (message: RendererPacket | HostMessage) => {
  const slot = "slot" in message ? message.slot : 0;
  if (!Number.isInteger(slot) || slot < 0 || slot > 0xffffffff) return;
  let target = slots.get(slot);
  if (!target) {
    if (slot && slot <= lastSlot) return;
    if (slots.size >= maxRendererPages || (slots.size && (!slot || slots.has(0)))) throw new Error("Invalid renderer group");
    lastSlot = slot;
    target = open(slot);
    slots.set(slot, target);
    updateMemory();
  }
  if ("close" in message) target.close();
  else if ("packet" in message) target.receive(message.packet);
  else if ("id" in message) target.receive(message);
});
