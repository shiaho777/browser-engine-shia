import { videoRingLayout as L } from "@browser-engine/ir/video-ring";
import type { Socket } from "node:net";
import type { Feedback, Frame } from "./renderer-video.js";

const PREFIX = 144;

export function sendVideo(socket: Socket, slot: number, packet: Feedback | Frame): void {
  if (socket.destroyed) return;
  const frame = packet.kind === "ring-frame";
  const body = frame ? packet.pixels : Buffer.from(packet.header.buffer, packet.header.byteOffset, L.HEADER_BYTES);
  const head = Buffer.alloc(PREFIX);
  head.writeUInt32LE(body.byteLength);
  head.writeUInt32LE(slot, 4);
  head.writeUInt32LE(frame ? packet.index : packet.received, 8);
  head.writeUInt32LE(head.write(packet.stream, 16, 128, "ascii"), 12);
  socket.cork();
  socket.write(head);
  socket.write(body);
  socket.uncork();
}

export function listenVideo(socket: Socket, frames: boolean, receive: (slot: number, message: Frame | Feedback) => void,
  fail: () => void): void {
  const head = Buffer.alloc(PREFIX);
  let body: Buffer | undefined, offset = 0, slot = 0, index = 0, stream = "";
  socket.on("data", (chunk: Buffer) => {
    try {
      for (let at = 0; at < chunk.length;) {
        const dst = body ?? head;
        const count = chunk.copy(dst, offset, at, at + dst.length - offset);
        at += count;
        offset += count;
        if (offset !== dst.length) continue;
        offset = 0;
        if (!body) {
          const size = head.readUInt32LE(), length = head.readUInt32LE(12);
          slot = head.readUInt32LE(4);
          index = head.readUInt32LE(8);
          if (!slot || !length || length > 128 || index >= 0x7fffffff ||
              (frames ? !size || size > L.BUFFER_BYTES / 2 || size % 4 : size !== L.HEADER_BYTES)) throw new Error("Invalid video header");
          stream = head.toString("ascii", 16, 16 + length);
          body = Buffer.allocUnsafeSlow(size);
        } else {
          receive(slot, frames ? { kind: "ring-frame", stream, index, pixels: body } :
            { kind: "ring-feedback", stream, received: index, header: new Int32Array(body.buffer, body.byteOffset, L.HEADER_FIELDS) });
          body = undefined;
        }
      }
    } catch {
      socket.destroy();
      fail();
    }
  });
  socket.once("error", fail);
  socket.once("end", fail);
}
