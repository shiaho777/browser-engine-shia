import { AsyncLocalStorage } from "node:async_hooks";
import { MessageChannel, Worker, type MessagePort } from "node:worker_threads";
import { NetworkCertificateError } from "./certificate-error.js";
import type { NetworkPeer } from "./private-network.js";
import type { WireCapabilities, WireHeadData, WireMessage, WireRequest } from "./network-wire-protocol.js";

export interface WireHead extends WireHeadData {
  readonly chunks: AsyncIterable<Uint8Array>;
  readonly cancel: () => void;
}

let activeWorker: Worker | undefined;
interface NetworkBinding {
  port: MessagePort | undefined;
  capabilities: WireCapabilities | undefined;
}

const bindings = new AsyncLocalStorage<NetworkBinding>();
const fallback: NetworkBinding = { port: undefined, capabilities: undefined };
let serviceRequired = false;

function currentBinding(): NetworkBinding {
  return bindings.getStore() ?? fallback;
}

export function withNetworkWirePort<T>(port: MessagePort, run: () => T): T {
  serviceRequired = true;
  const binding: NetworkBinding = { port, capabilities: undefined };
  port.once("close", () => { binding.port = undefined; });
  port.unref();
  return bindings.run(binding, run);
}

export function releaseIdleNetwork(source: "static" | "inline" = "static"): void {
  if (serviceRequired) currentBinding().port?.postMessage({ type: "document-ready", source });
}

export function networkCapabilities(): WireCapabilities | undefined { return currentBinding().capabilities; }

export function hasNetworkService(): boolean { return serviceRequired; }

export function serviceSocketTransport(local: import("./websocket.js").WsTransport): import("./websocket.js").WsTransport {
  const binding = currentBinding();
  return {
    async connect(url, peer, signal) {
      if (!serviceRequired) return local.connect(url, peer, signal);
      const sharedPort = binding.port;
      if (!sharedPort || !peer) throw new Error("Authorized network service required");
      const { remoteSocket } = await import("./network-socket.js");
      return remoteSocket(sharedPort, url, peer, signal);
    },
  };
}

let nextScope = 1;
const activeRequests = new Set<MessagePort>();

function transportWorker(): Worker {
  if (activeWorker !== undefined) return activeWorker;
  const fromEval = process.execArgv.some(arg => arg === "--input-type" || arg.startsWith("--input-type="));
  const worker = new Worker(new URL("./network-wire-worker.js", import.meta.url), fromEval ? { execArgv: [] } : {});
  const retired = (): void => {
    if (activeWorker === worker) activeWorker = undefined;
  };
  worker.on("error", error => {
    if (process.env["SHIA_NETWORK_WIRE_TRACE"] === "1") console.error("[shia-wire-worker-error]", error.stack ?? error.message);
    retired();
  });
  worker.on("exit", code => {
    if (process.env["SHIA_NETWORK_WIRE_TRACE"] === "1") console.error("[shia-wire-worker-exit]", code);
    retired();
  });
  worker.unref();
  activeWorker = worker;
  return worker;
}

export function createNetworkWirePort(): MessagePort {
  const { port1, port2 } = new MessageChannel();
  try {
    const sharedPort = currentBinding().port;
    if (!sharedPort && serviceRequired) throw new Error("Network service disconnected");
    (sharedPort ?? transportWorker()).postMessage({ type: "attach", port: port2 }, [port2]);
    return port1;
  } catch (error) {
    port1.close();
    port2.close();
    throw error;
  }
}

export function bindNetworkWirePort(port: MessagePort, required = false): void {
  serviceRequired = required;
  fallback.capabilities = undefined;
  fallback.port?.close();
  fallback.port = port;
  port.once("close", () => {
    if (fallback.port === port) fallback.port = undefined;
  });
  port.unref();
}

interface TransportScope { binding: NetworkBinding; scope: number }

function releaseTransportScope({ binding, scope }: TransportScope): void {
  try {
    (binding.port ?? (serviceRequired ? undefined : activeWorker))?.postMessage({ type: "release", scope });
  } catch {
    return;
  }
}

const releaseScope = new FinalizationRegistry<TransportScope>(releaseTransportScope);

function peerKey(url: URL, peer: NetworkPeer): string {
  return `${url.origin}|${peer.addressSpace}|${peer.addresses.map(entry => entry.address).join(",")}`;
}

export class NetworkWireScope {
  readonly #scope = nextScope++;
  readonly #binding = currentBinding();
  readonly #unavailable = new Map<string, number>();
  readonly #requests = new Set<() => void>();
  #closed = false;

  constructor(private readonly timeout: number, private readonly push: boolean) {
    releaseScope.register(this, { binding: this.#binding, scope: this.#scope }, this);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const cancel of this.#requests) cancel();
    this.#requests.clear();
    this.#unavailable.clear();
    releaseScope.unregister(this);
    releaseTransportScope({ binding: this.#binding, scope: this.#scope });
  }

  resolve(url: URL): Promise<NetworkPeer> {
    return new Promise((resolve, reject) => {
      const service = this.#binding.port;
      if (this.#closed || !service) return reject(new Error("Network service disconnected"));
      const { port1, port2 } = new MessageChannel();
      const cancel = () => {
        reject(new Error("Network lookup interrupted"));
        port1.close();
      };
      this.#requests.add(cancel);
      const timer = setTimeout(cancel, Math.min(10000, this.timeout)).unref();
      port1.once("message", (result: { peer: NetworkPeer; capabilities?: WireCapabilities } | { error: string }) => {
        if (this.#closed || this.#binding.port !== service) return cancel();
        if ("error" in result) reject(new Error(result.error));
        else {
          if (result.capabilities) this.#binding.capabilities = result.capabilities;
          resolve(result.peer);
        }
        port1.close();
      });
      port1.once("close", () => {
        this.#requests.delete(cancel);
        clearTimeout(timer);
        reject(new Error("Network lookup interrupted"));
      });
      try {
        service.postMessage({ type: "resolve", url: url.origin, port: port2 }, [port2]);
      } catch (error) {
        port2.close();
        port1.close();
        reject(error instanceof Error ? error : new Error("Network lookup failed", { cause: error }));
      }
    });
  }

  canAttempt(url: URL, peer: NetworkPeer): boolean {
    return !this.#closed && (this.#unavailable.get(peerKey(url, peer)) ?? 0) <= Date.now();
  }

  request(protocol: WireRequest["protocol"], url: URL, method: string, headers: Record<string, string>,
    body: Uint8Array | undefined, peer: NetworkPeer, usePush: boolean, signal?: AbortSignal,
    onEarlyHints?: (headers: Readonly<Record<string, string>>) => void,
    curl?: { readonly http3Port?: number; readonly userAgent: string }): Promise<WireHead | null> {
    signal?.throwIfAborted();
    if (this.#closed) return Promise.reject(new Error("Network transport scope closed"));
    const sharedPort = this.#binding.port;
    if (serviceRequired && !sharedPort) return Promise.reject(new Error("Network service disconnected"));
    const worker = sharedPort ?? transportWorker();
    const { port1, port2 } = new MessageChannel();
    activeRequests.add(port1);
    return new Promise<WireHead | null>((resolve, reject) => {
      let headDelivered = false;
      let closed = false;
      let receivedBytes = 0;
      let windowSize = 1;
      let startedReading = false;
      const ready: Uint8Array[] = [];
      const started = performance.now();
      const debug = process.env["SHIA_NETWORK_WIRE_TRACE"] === "1";
      let failed: Error | undefined;
      let pending: { resolve: (result: IteratorResult<Uint8Array>) => void; reject: (error: Error) => void } | undefined;
      const cleanup = (): void => {
        if (closed) return;
        closed = true;
        clearTimeout(watchdog);
        signal?.removeEventListener("abort", abort);
        activeRequests.delete(port1);
        this.#requests.delete(closeRequest);
        port1.close();
      };
      const fail = (error: unknown): void => {
        if (closed) return;
        ready.length = 0;
        failed = error instanceof Error ? error : new Error(String(error));
        if (!headDelivered) reject(failed);
        pending?.reject(failed);
        pending = undefined;
        cleanup();
      };
      const cancel = (): void => {
        ready.length = 0;
        if (closed) return;
        port1.postMessage("cancel");
        if (!headDelivered) reject(new Error("Network request cancelled"));
        pending?.resolve({ done: true, value: undefined });
        pending = undefined;
        cleanup();
      };
      const abort = (): void => {
        port1.postMessage("cancel");
        fail(signal?.reason ?? new Error("Network request aborted"));
      };
      const closeRequest = (): void => {
        port1.postMessage("cancel");
        fail(new Error("Network transport scope closed"));
      };
      const watchdog = setTimeout(() => {
        if (!headDelivered) {
          if (!serviceRequired && this.#binding.port === worker) {
            this.#binding.port = undefined;
            worker.close();
          } else if (activeWorker === worker) {
            activeWorker = undefined;
            void worker.terminate();
          }
        }
        fail(new Error("Network transport did not respond"));
      }, this.timeout + 3_000);
      watchdog.unref();
      this.#requests.add(closeRequest);
      const pull = (): Promise<IteratorResult<Uint8Array>> => {
        if (failed !== undefined) return Promise.reject(failed);
        if (!closed) {
          port1.postMessage(startedReading ? 1 : windowSize);
          startedReading = true;
        }
        const value = ready.shift();
        if (value) return Promise.resolve({ done: false, value });
        if (closed) return Promise.resolve({ done: true, value: undefined });
        return new Promise((resolveChunk, rejectChunk) => {
          pending = { resolve: resolveChunk, reject: rejectChunk };
          port1.ref();
        });
      };
      const chunks = (async function* (): AsyncGenerator<Uint8Array> {
        try {
          for (;;) {
            const result = await pull();
            if (result.done === true) return;
            yield result.value;
          }
        } finally {
          cancel();
        }
      })();
      port1.on("message", (message: WireMessage) => {
        if (message instanceof ArrayBuffer) {
          if (closed) return;
          if (message.byteLength > 65536 || ready.length >= windowSize) return fail(new Error("Invalid network stream window"));
          receivedBytes += message.byteLength;
          port1.unref();
          const value = new Uint8Array(message);
          if (pending) pending.resolve({ done: false, value });
          else ready.push(value);
          pending = undefined;
          return;
        }
        switch (message.type) {
          case "head":
            headDelivered = true;
            if (Number(message.head.headers["content-length"] ?? Infinity) > 65536) windowSize = 3;
            port1.unref();
            resolve({ ...message.head, chunks, cancel });
            break;
          case "hints":
            try { onEarlyHints?.(message.headers); } catch (error) { port1.postMessage("cancel"); fail(error); }
            break;
          case "unavailable":
            if (message.remember) {
              if (this.#unavailable.size >= 32) this.#unavailable.delete(this.#unavailable.keys().next().value!);
              this.#unavailable.set(peerKey(url, peer), Date.now() + 60_000);
            }
            resolve(null);
            cleanup();
            break;
          case "done":
            pending?.resolve({ done: true, value: undefined });
            pending = undefined;
            cleanup();
            break;
          case "error":
            fail(message.certificate === undefined ? new Error(message.message)
              : new NetworkCertificateError(url.href, message.certificate, false));
            break;
        }
      });
      port1.on("close", () => {
        if (!closed && debug) console.error("[shia-wire-close]", JSON.stringify({ scope: this.#scope, url: url.origin + url.pathname,
          headDelivered, receivedBytes, pulling: pending !== undefined, elapsed: performance.now() - started }));
        fail(new Error("Network transport closed"));
      });
      signal?.addEventListener("abort", abort, { once: true });
      const data = body === undefined ? undefined : Uint8Array.from(body);
      const request: WireRequest = { type: "request", scope: this.#scope, timeout: this.timeout, push: this.push,
        protocol, ...curl, url: url.href, method, headers, body: data, peer, usePush, earlyHints: onEarlyHints !== undefined, port: port2 };
      try {
        worker.postMessage(request, data === undefined ? [port2] : [port2, data.buffer]);
      } catch (error) {
        port2.close();
        fail(error);
      }
    });
  }
}
