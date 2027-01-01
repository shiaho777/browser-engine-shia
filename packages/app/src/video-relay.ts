import { Socket } from "node:net";
import { parentPort, workerData } from "node:worker_threads";
import type { VideoFrameRing } from "@browser-engine/cli";
import { RendererVideo, type Feedback, type Frame } from "./renderer-video.js";
import { listenVideo, sendVideo } from "./video-pipe.js";
import { maxRendererPages } from "./renderer-channel.js";

const socket = new Socket({ fd: workerData.fd, readable: true, writable: true });
const slots = new Map<number, RendererVideo>();
const waiting = new Map<string, Frame>();
const connected = new Set<string>();
const ready = new Set<string>();
const early = new Map<string, Feedback>();

function key(slot: number, stream: string): string { return slot + "/" + stream; }

listenVideo(socket, false, (slot, packet) => {
  if (packet.kind !== "ring-feedback") return;
  const id = key(slot, packet.stream);
  if (!connected.has(id)) {
    if (packet.received === 0) {
      if (early.size >= maxRendererPages * 4) early.delete(early.keys().next().value!);
      early.set(id, packet);
    }
    return;
  }
  ready.add(id);
  slots.get(slot)?.accept(packet);
  const first = waiting.get(id);
  if (first) {
    waiting.delete(id);
    sendVideo(socket, slot, first);
  }
}, () => process.exit(1));

parentPort!.on("message", ({ slot, rings }: { slot: number; rings: VideoFrameRing[] }) => {
  let sender = slots.get(slot);
  for (const id of connected) {
    if (id.startsWith(slot + "/") && !rings.some(r => key(slot, r.streamId!) === id)) {
      connected.delete(id);
      ready.delete(id);
      waiting.delete(id);
      early.delete(id);
    }
  }
  if (!rings.length) {
    sender?.bind(null);
    slots.delete(slot);
    return;
  }
  if (!sender) {
    sender = new RendererVideo(true, packet => {
      if (packet.kind !== "ring-frame") return;
      const id = key(slot, packet.stream);
      if (ready.has(id)) sendVideo(socket, slot, packet);
      else waiting.set(id, packet);
    });
    slots.set(slot, sender);
  }
  sender.bind({ ring: rings[0]!, ...(rings[1] ? { nextRing: rings[1] } : {}) });
  for (const ring of rings) {
    const id = key(slot, ring.streamId!);
    if (!connected.has(id)) {
      connected.add(id);
      const receipt = early.get(id);
      if (receipt) {
        ready.add(id);
        early.delete(id);
        sender.accept(receipt);
      }
    }
  }
});
