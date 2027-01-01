import { MessageChannel, type MessagePort } from "node:worker_threads";
import type { NetworkPeer } from "./private-network.js";
import { buildHandshakeRequest, nodeWsTransport, parseHandshakeResponse, wsAccept, wsProxyFromEnvironment, type RawSocket } from "./websocket.js";

export function remoteSocket(owner: MessagePort, url: URL, peer: NetworkPeer, signal?: AbortSignal): Promise<RawSocket> {
  signal?.throwIfAborted();
  const { port1, port2 } = new MessageChannel();
  return new Promise((resolve, reject) => {
    let ready = false;
    let closed = false;
    const data = new Set<(chunk: Uint8Array) => void>();
    const errors = new Set<(error: Error) => void>();
    const closes = new Set<() => void>();
    const finish = (error?: Error) => {
      if (closed) return;
      closed = true;
      signal?.removeEventListener("abort", abort);
      port1.close();
      if (!ready) reject(error ?? new Error("Socket closed before connecting"));
      else {
        if (error) for (const cb of errors) cb(error);
        for (const cb of closes) cb();
      }
    };
    const abort = () => finish(new Error("Socket aborted"));
    port1.once("close", () => finish());
    signal?.addEventListener("abort", abort, { once: true });
    port1.on("message", (message: unknown) => {
      if (closed) return;
      if (message === "ready" && !ready) {
        ready = true;
        resolve({
          write(bytes) {
            if (closed) throw new Error("Socket closed");
            const payload = Uint8Array.from(bytes).buffer;
            port1.postMessage(payload, [payload]);
          },
          close: () => port1.postMessage("end"),
          abort,
          onData: cb => data.add(cb),
          onError: cb => errors.add(cb),
          onClose: cb => closes.add(cb),
        });
      } else if (message instanceof ArrayBuffer && ready) {
        const bytes = new Uint8Array(message);
        for (const cb of data) cb(bytes);
        port1.postMessage(bytes.length);
      } else if (message === "closed") finish();
      else finish(new Error("Network service socket failed"));
    });
    try {
      owner.postMessage({ type: "websocket", url: url.href, space: peer.addressSpace, port: port2 }, [port2]);
    } catch {
      port2.close();
      abort();
    }
  });
}

function handshake(url: URL, packet: Buffer): string {
  if (packet.length > 65536) throw new Error("Oversized handshake");
  const fields = new Map<string, string>();
  for (const line of packet.toString().split("\r\n").slice(1)) {
    const split = line.indexOf(": ");
    if (split > 0) fields.set(line.slice(0, split), line.slice(split + 2));
  }
  const key = fields.get("Sec-WebSocket-Key") ?? "";
  const protocols = fields.get("Sec-WebSocket-Protocol")?.split(", ") ?? [];
  const expected = buildHandshakeRequest(url, key, protocols, fields.get("Sec-WebSocket-Extensions") ?? "",
    fields.get("Cookie"), fields.get("Origin"));
  if (!/^[A-Za-z0-9+/]{22}==$/.test(key) || !packet.equals(expected)) throw new Error("Invalid handshake");
  return wsAccept(key);
}

export async function openServiceSocket(port: MessagePort, url: URL, peer: NetworkPeer): Promise<void> {
  const controller = new AbortController();
  let expected: string | undefined;
  let headers = Buffer.alloc(0);
  let upgraded = false;
  let outstanding = 0;
  const fail = () => {
    port.postMessage("failed");
    port.close();
    controller.abort();
  };
  const timeout = setTimeout(fail, 30000).unref();
  port.once("close", () => {
    clearTimeout(timeout);
    controller.abort();
  });
  const socket = await nodeWsTransport({ proxy: wsProxyFromEnvironment, tls: { rejectUnauthorized: true } })
    .connect(url, peer, controller.signal);
  if (controller.signal.aborted) return socket.abort?.();
  controller.signal.addEventListener("abort", () => socket.abort?.(), { once: true });
  socket.onError(fail);
  socket.onClose(() => {
    port.postMessage("closed");
    port.close();
  });
  socket.onData(bytes => {
    if (!upgraded) {
      if (!expected) return fail();
      headers = Buffer.concat([headers, bytes]);
      try {
        const response = parseHandshakeResponse(headers);
        if (response) {
          if (response.res.status !== 101 || response.res.headers.get("sec-websocket-accept") !== expected ||
              response.res.headers.get("upgrade")?.toLowerCase() !== "websocket" ||
              !response.res.headers.get("connection")?.toLowerCase().split(",").some(token => token.trim() === "upgrade")) return fail();
          upgraded = true;
          headers = Buffer.alloc(0);
          clearTimeout(timeout);
        } else if (headers.length > 65536) return fail();
      } catch {
        return fail();
      }
    }
    const payload = Uint8Array.from(bytes).buffer;
    outstanding += payload.byteLength;
    if (outstanding >= 262144) socket.pause?.();
    port.postMessage(payload, [payload]);
  });
  port.on("message", (message: unknown) => {
    if (message === "end") return socket.close();
    if (typeof message === "number" && Number.isSafeInteger(message) && message > 0 && message <= outstanding) {
      outstanding -= message;
      if (outstanding < 131072) socket.resume?.();
      return;
    }
    if (!(message instanceof ArrayBuffer)) return fail();
    try {
      const bytes = Buffer.from(message);
      if (expected === undefined) expected = handshake(url, bytes);
      else if (!upgraded) return fail();
      socket.write(bytes);
    } catch {
      fail();
    }
  });
  port.postMessage("ready");
}
