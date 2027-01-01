import { parentPort, threadId, workerData, MessagePort } from "node:worker_threads";
import { NetworkCertificateError, nodeCertificateReason } from "./certificate-error.js";
import { Http1Transport, httpClient } from "./http1.js";
import { HttpStreamPool, prepareHttpStream } from "./http-stream.js";
import type { Http2Transport } from "./http2.js";
import type { WireCommand, WireMessage, WireRequest } from "./network-wire-protocol.js";

import { resolveNetworkAddresses, resolveNetworkPeer, type NetworkPeer } from "./private-network.js";

type Scope = { stream?: HttpStreamPool; http1?: Http1Transport; http2?: Http2Transport };
const activeRequests = new Set<MessagePort>();

function handleRequest(request: WireRequest, scopes: Map<number, Scope>): void {
  const port = request.port;
  activeRequests.add(port);
  const controller = new AbortController();
  let live: { chunks: AsyncIterable<Uint8Array>; cancel: () => void } | undefined;
  let iterator: AsyncIterator<Uint8Array> | undefined;
  let closed = false;
  let terminal = false;
  let pulling = false;
  let credits = 0;
  let remainder: Uint8Array | undefined;
  let sentBytes = 0;
  const started = performance.now();
  const debug = process.env["SHIA_NETWORK_WIRE_TRACE"] === "1";
  let terminalTimer: ReturnType<typeof setTimeout> | undefined;
  const send = (message: WireMessage, transfer?: ArrayBuffer[]): void => {
    if (!closed) port.postMessage(message, transfer ?? []);
  };
  const release = (): void => {
    if (terminal) return;
    terminal = true;
    clearTimeout(deadline);
    controller.abort();
    live?.cancel();
    void iterator?.return?.().catch(() => undefined);
  };
  const close = (): void => {
    if (closed) return;
    closed = true;
    clearTimeout(terminalTimer);
    release();
    activeRequests.delete(port);
    port.close();
  };
  const finish = (message: Exclude<WireMessage, ArrayBuffer>): void => {
    if (closed || terminal) return;
    send(message);
    release();
    if (debug) console.error("[shia-wire-end]", JSON.stringify({ threadId, scope: request.scope, url: request.url.split(/[?#]/, 1)[0], kind: message.type,
      sentBytes, elapsed: performance.now() - started }));
    terminalTimer = setTimeout(close, request.timeout + 3_000);
    terminalTimer.unref();
    port.unref();
  };
  const fail = (error: unknown): void => {
    const certificate = error instanceof NetworkCertificateError ? error.reason : nodeCertificateReason(error);
    finish({ type: "error", message: error instanceof Error ? error.message : String(error),
      ...(certificate !== undefined ? { certificate } : {}) });
  };
  const deadline = setTimeout(() => fail(new Error("Network transport timed out")), request.timeout + 2_000);
  deadline.unref();
  port.on("close", () => {
    if (!terminal && debug) console.error("[shia-wire-peer-close]", JSON.stringify({ scope: request.scope, url: request.url.split(/[?#]/, 1)[0],
      sentBytes, elapsed: performance.now() - started }));
    close();
  });
  const drain = async (): Promise<void> => {
    if (pulling || !iterator) return;
    pulling = true;
    try {
      while (credits > 0 && !closed && !terminal) {
        let bytes = remainder;
        if (!bytes) {
          const result = await iterator.next();
          if (terminal || closed) return;
          if (result.done) return finish({ type: "done" });
          bytes = result.value;
        }
        const length = Math.min(bytes.byteLength, 65536);
        remainder = length < bytes.byteLength ? bytes.subarray(length) : undefined;
        const packet = Uint8Array.from(bytes.subarray(0, length)).buffer;
        credits--;
        sentBytes += length;
        send(packet, [packet]);
      }
    } finally {
      pulling = false;
    }
  };
  port.on("message", (command: unknown) => {
    if (command === "cancel") return close();
    if (iterator === undefined || closed || terminal || (command !== 1 && command !== 3)) return;
    credits = Math.min(3, credits + command);
    void drain().catch(fail);
  });
  let scope = scopes.get(request.scope);
  if (scope === undefined) {
    scope = {};
    scopes.set(request.scope, scope);
  }
  const url = new URL(request.url);
  const activeScope = scope;
  void (async () => {
    if (request.protocol === "http2" && !activeScope.http2) {
      const { Http2Transport } = await import("./http2.js");
      if (closed || terminal || scopes.get(request.scope) !== activeScope) return close();
      activeScope.http2 ??= new Http2Transport(request.timeout, request.push);
    }
    const stream = request.protocol === "http1" && request.body === undefined && url.protocol === "http:"
      ? (activeScope.stream ??= new HttpStreamPool()).open(url, request.method, request.headers, request.peer,
        controller.signal, request.timeout) : undefined;
    const head = stream ? await stream : request.protocol === "curl"
      ? await (await import("./network.js")).openCurlStream(request.timeout, request.userAgent ?? "", false, url,
        request.method, request.headers, request.body, request.peer, request.http3Port, controller.signal,
        request.earlyHints ? headers => send({ type: "hints", headers }) : undefined)
      : request.protocol === "http2"
      ? await activeScope.http2!.request(url, request.method, request.headers, request.body, request.peer,
        request.usePush, controller.signal, request.earlyHints ? headers => send({ type: "hints", headers }) : undefined)
      : await (activeScope.http1 ??= new Http1Transport(request.timeout)).request(url, request.method, request.headers, request.body, request.peer, controller.signal);
    if (head === null) {
      finish({ type: "unavailable", remember: request.protocol === "http2" && !activeScope.http2!.canAttempt(url, request.peer) });
      return;
    }
    if (closed || terminal) {
      head.cancel();
      return;
    }
    live = head;
    iterator = head.chunks[Symbol.asyncIterator]();
    const protocol = request.protocol === "curl" && "nextHopProtocol" in head
      ? head.nextHopProtocol : request.protocol === "http2" ? "h2" : "http/1.1";
    send({ type: "head", head: {
      url: "url" in head ? head.url : url.href,
      status: head.status, headers: head.headers, setCookies: head.setCookies,
      nextHopProtocol: protocol,
      ...("fromPush" in head && head.fromPush === true ? { fromPush: true } : {}),
      receivedAt: performance.timeOrigin + performance.now(),
      threadId,
    } });
  })().catch(fail);
}

function checkRequest(request: WireRequest): void {
  if (!Number.isSafeInteger(request.scope) || request.scope < 1 || !Number.isFinite(request.timeout) ||
      request.timeout <= 0 || request.timeout > 300000 || !["http1", "http2", "curl"].includes(request.protocol) ||
      typeof request.method !== "string" || !/^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/.test(request.method) ||
      (request.body !== undefined && !(request.body instanceof Uint8Array)) ||
      (request.http3Port !== undefined && (!Number.isInteger(request.http3Port) || request.http3Port < 1 || request.http3Port > 65535)) ||
      (request.userAgent !== undefined && (typeof request.userAgent !== "string" || /[\0\r\n]/.test(request.userAgent)))) {
    throw new Error("Invalid network request");
  }
  for (const [name, value] of Object.entries(request.headers)) {
    if (!/^[a-zA-Z0-9!#$%&'*+.^_`|~-]+$/.test(name) || typeof value !== "string" || /[\0\r\n]/.test(value)) {
      throw new Error("Invalid network header");
    }
  }
}

function connectOwner(port: MessagePort, service: boolean): void {
  let closed = false;
  const peers = new Map<string, { until: number; lookup: Promise<NetworkPeer> }>();
  const active = new Set<MessagePort>();
  let issued = 0;
  const resolve = (url: URL): Promise<NetworkPeer> => {
    const saved = peers.get(url.hostname);
    if (saved && saved.until > performance.now()) return saved.lookup;
    const lookup = Promise.resolve(resolveNetworkPeer(url, resolveNetworkAddresses));
    if (peers.size >= 256) peers.delete(peers.keys().next().value!);
    peers.set(url.hostname, { until: performance.now() + 30000, lookup });
    void lookup.catch(() => { if (peers.get(url.hostname)?.lookup === lookup) peers.delete(url.hostname); });
    return lookup;
  };
  const scopes = new Map<number, Scope>();
  const release = (id: number): void => {
    const scope = scopes.get(id);
    if (scope === undefined) return;
    scopes.delete(id);
    scope.stream?.close();
    scope.http1?.close();
    scope.http2?.close();
  };
  const run = async (command: Extract<WireCommand, { type: "resolve" | "request" | "websocket" }>): Promise<void> => {
    const reply = command.port;
    if (!(reply instanceof MessagePort)) return;
    issued++;
    if (active.size >= 512) return reply.close();
    active.add(reply);
    reply.once("close", () => {
      active.delete(reply);
      if (service && !closed && !active.size && port !== parentPort) port.postMessage({ idleThrough: issued });
    });
    try {
      const url = new URL(command.url);
      if (command.type === "websocket") {
        if (!service || !["ws:", "wss:"].includes(url.protocol) || url.username || url.password || url.hash) {
          throw new Error("Invalid socket target");
        }
        const target = new URL(url);
        target.protocol = url.protocol === "wss:" ? "https:" : "http:";
        const peer = await resolve(target);
        if (peer.addressSpace !== command.space) throw new Error("Socket address space changed");
        const { openServiceSocket } = await import("./network-socket.js");
        if (!closed && active.has(reply)) await openServiceSocket(reply, url, peer);
        return;
      }
      if (!["https:", "http:"].includes(url.protocol) || url.username || url.password) throw new Error("Invalid network destination");
      if (command.type === "resolve") {
        const peer = await resolve(url);
        const capabilities = peer.addressSpace === "public" || process.env["BROWSER_ENGINE_USE_CURL"] === "1"
          ? (await import("./network.js")).transportCapabilities() : undefined;
        reply.postMessage({ peer, capabilities });
        return reply.close();
      }
      if (service) {
        checkRequest(command);
        const peer = await resolve(url);
        if (peer.addressSpace !== command.peer.addressSpace) throw new Error("Destination address space changed");
        if (closed || !active.has(reply)) return;
        if (!scopes.has(command.scope) && scopes.size >= 256) throw new Error("Network scope limit exceeded");
        handleRequest({ ...command, peer }, scopes);
      } else handleRequest(command, scopes);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Network request failed";
      reply.postMessage(command.type === "resolve" ? { error: message } : { type: "error", message });
      reply.close();
    }
  };
  port.on("message", (command: WireCommand) => {
    if (command?.type === "attach" && command.port instanceof MessagePort) {
      if (!service || port === parentPort) connectOwner(command.port, service);
      else command.port.close();
    } else if (command?.type === "release") release(command.scope);
    else if (command?.type === "request" || command?.type === "resolve" || command?.type === "websocket") void run(command);
  });
  port.once("close", () => {
    closed = true;
    for (const reply of active) reply.close();
    active.clear();
    peers.clear();
    for (const id of scopes.keys()) release(id);
  });
}

export function prepareHttpClient(full = false): void {
  prepareHttpStream();
  if (full) httpClient();
}

export function attachNetworkClient(port: MessagePort): void {
  connectOwner(port, true);
}

if (parentPort !== null) connectOwner(parentPort, (workerData as { networkService?: boolean } | null)?.networkService === true);
