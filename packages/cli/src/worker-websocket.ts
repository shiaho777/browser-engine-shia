import { websocketHttpUrl, type CookieJar, type RawSocket, type WsTransport } from "@browser-engine/guest";

export interface WorkerWebSocketOptions {
  readonly transport?: WsTransport;
  readonly jar?: CookieJar;
  readonly initiator: string;
  readonly opaqueInitiator?: boolean;
}

export type WorkerSocketRequest =
  | { readonly t: "socketOpen"; readonly id: number; readonly url: string }
  | { readonly t: "socketWrite"; readonly id: number; readonly bytes: Uint8Array }
  | { readonly t: "socketCookies"; readonly id: number; readonly values: readonly string[] }
  | { readonly t: "socketClose" | "socketAbort"; readonly id: number };

export type WorkerSocketReply =
  | { readonly t: "socketOpened"; readonly id: number; readonly cookies: string }
  | { readonly t: "socketData"; readonly id: number; readonly bytes: Uint8Array }
  | { readonly t: "socketClosed" | "socketFailed"; readonly id: number }
  | { readonly t: "socketHistory" };

interface BrokerSocket {
  readonly url: URL;
  readonly controller: AbortController;
  socket?: RawSocket;
}

export class WorkerSocketBroker {
  readonly #sockets = new Map<number, BrokerSocket>();
  #disposed = false;

  constructor(readonly options: WorkerWebSocketOptions, readonly reply: (frame: WorkerSocketReply) => void) {}

  #release(id: number, abort: boolean): void {
    const entry = this.#sockets.get(id);
    if (entry === undefined) return;
    this.#sockets.delete(id);
    entry.controller.abort();
    try {
      if (abort && entry.socket?.abort !== undefined) entry.socket.abort();
      else entry.socket?.close();
    } catch { return; }
  }

  async #open(frame: Extract<WorkerSocketRequest, { t: "socketOpen" }>): Promise<void> {
    if (this.#disposed || this.#sockets.has(frame.id)) return;
    let url: URL;
    try { url = new URL(frame.url); } catch { this.reply({ t: "socketFailed", id: frame.id }); return; }
    if ((url.protocol !== "ws:" && url.protocol !== "wss:") || url.username !== "" || url.password !== "" || url.href.includes("#") ||
        this.options.transport === undefined) {
      this.reply({ t: "socketFailed", id: frame.id });
      return;
    }
    const entry: BrokerSocket = { url, controller: new AbortController() };
    this.#sockets.set(frame.id, entry);
    try {
      const socket = await this.options.transport.connect(url, undefined, entry.controller.signal);
      if (this.#sockets.get(frame.id) !== entry) {
        if (socket.abort !== undefined) socket.abort();
        else socket.close();
        return;
      }
      entry.socket = socket;
      const fail = (t: "socketClosed" | "socketFailed"): void => {
        if (this.#sockets.get(frame.id) !== entry) return;
        this.#release(frame.id, t === "socketFailed");
        this.reply({ t, id: frame.id });
      };
      const initiator = this.options.opaqueInitiator === true ? "about:blank" : this.options.initiator;
      const cookies = this.options.jar?.cookieHeader(websocketHttpUrl(url), { initiator }) ?? "";
      this.reply({ t: "socketOpened", id: frame.id, cookies });
      socket.onData(bytes => {
        if (this.#sockets.get(frame.id) === entry) this.reply({ t: "socketData", id: frame.id, bytes });
      });
      socket.onClose(() => fail("socketClosed"));
      socket.onError(() => fail("socketFailed"));
    } catch {
      if (this.#sockets.get(frame.id) !== entry) return;
      this.#release(frame.id, true);
      this.reply({ t: "socketFailed", id: frame.id });
    }
  }

  accept(frame: WorkerSocketRequest): void {
    if (this.#disposed) return;
    if (frame.t === "socketOpen") { void this.#open(frame); return; }
    const entry = this.#sockets.get(frame.id);
    if (entry === undefined) return;
    if (frame.t === "socketWrite") {
      try { entry.socket?.write(frame.bytes); } catch {
        this.#release(frame.id, true);
        this.reply({ t: "socketFailed", id: frame.id });
      }
    } else if (frame.t === "socketCookies") {
      if (entry.socket !== undefined) this.options.jar?.storeFromSetCookie(websocketHttpUrl(entry.url), frame.values);
    } else this.#release(frame.id, frame.t === "socketAbort");
  }

  disconnectForHistory(): void {
    if (!this.#disposed) this.reply({ t: "socketHistory" });
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const id of this.#sockets.keys()) this.#release(id, true);
  }
}

interface ClientSocket {
  readonly opened: (cookies: string) => void;
  readonly failed: () => void;
  readonly closed: () => void;
  readonly data: (bytes: Uint8Array) => void;
  readonly abort: () => void;
}

export class WorkerSocketClient implements WsTransport {
  readonly #sockets = new Map<number, ClientSocket>();
  #nextId = 0;
  #disposed = false;

  constructor(readonly send: (frame: WorkerSocketRequest) => void) {}

  connect(url: URL, _peer?: Parameters<WsTransport["connect"]>[1], signal?: AbortSignal): Promise<RawSocket> {
    if (this.#disposed || signal?.aborted === true) return Promise.reject(new Error("Worker socket closed"));
    const id = ++this.#nextId;
    return new Promise((resolve, reject) => {
      let opened = false;
      let onData: ((bytes: Uint8Array) => void) | undefined;
      let onClose: (() => void) | undefined;
      let onError: ((error: Error) => void) | undefined;
      const error = new Error("Worker WebSocket connection failed");
      const release = (t: "socketAbort" | "socketClose"): void => {
        if (!this.#sockets.delete(id)) return;
        signal?.removeEventListener("abort", abort);
        this.send({ t, id });
        if (!opened) reject(error);
      };
      const abort = (): void => release("socketAbort");
      const socket: ClientSocket = {
        opened: cookies => {
          opened = true;
          signal?.removeEventListener("abort", abort);
          resolve({ cookieHeader: cookies,
            write: bytes => this.send({ t: "socketWrite", id, bytes }),
            storeCookies: values => this.send({ t: "socketCookies", id, values }),
            close: () => release("socketClose"), abort,
            onData: callback => { onData = callback; },
            onClose: callback => { onClose = callback; },
            onError: callback => { onError = callback; } });
        },
        failed: () => {
          this.#sockets.delete(id);
          signal?.removeEventListener("abort", abort);
          if (opened) onError?.(error);
          else reject(error);
        },
        closed: () => {
          this.#sockets.delete(id);
          signal?.removeEventListener("abort", abort);
          if (opened) onClose?.();
          else reject(error);
        },
        data: bytes => onData?.(bytes),
        abort,
      };
      this.#sockets.set(id, socket);
      signal?.addEventListener("abort", abort, { once: true });
      this.send({ t: "socketOpen", id, url: url.href });
    });
  }

  accept(frame: Exclude<WorkerSocketReply, { t: "socketHistory" }>): void {
    const socket = this.#sockets.get(frame.id);
    if (frame.t === "socketOpened") socket?.opened(frame.cookies);
    else if (frame.t === "socketData") socket?.data(frame.bytes);
    else if (frame.t === "socketClosed") socket?.closed();
    else socket?.failed();
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    for (const socket of this.#sockets.values()) socket.abort();
  }
}
