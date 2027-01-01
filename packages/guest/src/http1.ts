import { createRequire } from "node:module";
import type { Agent, Dispatcher } from "undici";
import { pinnedAddressLookup, type NetworkPeer } from "./private-network.js";

const requireModule = createRequire(import.meta.url);
type HttpClient = Pick<typeof import("undici"), "Agent" | "fetch">;
let transport: HttpClient | undefined;
export function httpClient(): HttpClient {
  if (transport) return transport;
  try {
    const Agent = requireModule("undici/lib/dispatcher/agent.js") as HttpClient["Agent"];
    const { fetch } = requireModule("undici/lib/web/fetch/index.js") as Pick<HttpClient, "fetch">;
    if (typeof Agent === "function" && typeof fetch === "function") return transport = { Agent, fetch };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ERR_PACKAGE_PATH_NOT_EXPORTED" && code !== "MODULE_NOT_FOUND") throw error;
  }
  return transport = requireModule("undici") as HttpClient;
}

export interface Http1Head {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly setCookies: readonly string[];
  readonly url: string;
  readonly nextHopProtocol?: string;
  readonly chunks: AsyncIterable<Uint8Array>;
  readonly cancel: () => void;
}

function navigationDispatcher(agent: Agent): Pick<Dispatcher, "dispatch"> {
  return {
    dispatch(options, handler) {
      const headers = options.headers;
      if (Array.isArray(headers)) {
        const outgoing = [...headers];
        for (let index = 0; index < outgoing.length; index += 2) {
          if (outgoing[index]?.toLowerCase() === "sec-fetch-mode") outgoing[index + 1] = "navigate";
        }
        return agent.dispatch({ ...options, headers: outgoing }, handler);
      }
      if (headers != null && Symbol.iterator in headers) {
        const outgoing = new Map(headers);
        outgoing.set("sec-fetch-mode", "navigate");
        return agent.dispatch({ ...options, headers: outgoing }, handler);
      }
      return agent.dispatch({ ...options, headers: { ...headers, "sec-fetch-mode": "navigate" } }, handler);
    },
  };
}

export class Http1Transport {
  readonly #peerDispatchers = new Map<string, Agent>();
  #verified: Agent | undefined;

  constructor(private readonly timeoutMs: number) {}

  #dispatcher(url: URL, peer: NetworkPeer): Agent {
    const lookup = pinnedAddressLookup(peer);
    const directPrivate = peer.addressSpace !== "public";
    if (lookup === undefined && !directPrivate) {
      return this.#verified ??= new (httpClient().Agent)({ connect: { rejectUnauthorized: true } });
    }
    const key = `${url.origin}|${peer.addresses.map(entry => entry.address).join(",")}`;
    const known = this.#peerDispatchers.get(key);
    if (known !== undefined) {
      this.#peerDispatchers.delete(key);
      this.#peerDispatchers.set(key, known);
      return known;
    }
    const dispatcher = new (httpClient().Agent)({
      autoSelectFamily: true,
      ...(directPrivate ? { connections: 6 } : {}),
      connect: { rejectUnauthorized: true, ...(lookup !== undefined ? { lookup } : {}) },
    });
    this.#peerDispatchers.set(key, dispatcher);
    if (this.#peerDispatchers.size > 96) {
      const oldest = this.#peerDispatchers.keys().next().value!;
      const retired = this.#peerDispatchers.get(oldest)!;
      this.#peerDispatchers.delete(oldest);
      void retired.close().catch(() => undefined);
    }
    return dispatcher;
  }

  close(): void {
    for (const dispatcher of this.#peerDispatchers.values()) void dispatcher.destroy().catch(() => undefined);
    this.#peerDispatchers.clear();
    void this.#verified?.destroy().catch(() => undefined);
  }

  async request(url: URL, method: string, headers: Record<string, string>, body: Uint8Array | undefined,
    peer: NetworkPeer, signal?: AbortSignal, fetchFn: typeof fetch = httpClient().fetch as unknown as typeof fetch): Promise<Http1Head> {
    signal?.throwIfAborted();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const dispatcher = this.#dispatcher(url, peer);
      const mode = headers["sec-fetch-mode"];
      const wireDispatcher = peer.addressSpace !== "public" && mode === "navigate"
        ? navigationDispatcher(dispatcher) : dispatcher;
      const init: RequestInit = {
        method,
        headers: Object.assign(Object.create(null) as Record<string, string>, headers),
        ...(mode === "no-cors" || mode === "same-origin" ? { mode } : {}),
        redirect: "manual",
        signal: signal === undefined ? controller.signal : AbortSignal.any([controller.signal, signal]),
        dispatcher: wireDispatcher as unknown as NonNullable<RequestInit["dispatcher"]>,
      };
      if (body !== undefined) init.body = body.slice();
      const response = await fetchFn(url.href, init);
      const cookie = response.headers.get("set-cookie");
      const setCookies = typeof response.headers.getSetCookie === "function"
        ? response.headers.getSetCookie() : cookie === null ? [] : [cookie];
      const outHeaders: Record<string, string> = {};
      response.headers.forEach((value, key) => { outHeaders[key.toLowerCase()] = value; });
      const stream = response.body;
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let finished = false;
      const cancel = (): void => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        void (reader === undefined ? stream?.cancel() : reader.cancel())?.catch(() => undefined);
      };
      const chunks = (async function* (): AsyncGenerator<Uint8Array> {
        try {
          if (stream === null) return;
          reader = stream.getReader();
          for (;;) {
            const chunk = await reader.read();
            if (chunk.done) break;
            if (chunk.value !== undefined) yield chunk.value;
          }
        } finally {
          cancel();
          reader?.releaseLock();
          reader = undefined;
        }
      })();
      return { status: response.status, url: response.url || url.href, headers: outHeaders, setCookies, chunks, cancel,
        ...(url.protocol === "http:" ? { nextHopProtocol: "http/1.1" } : {}) };
    } catch (error) {
      clearTimeout(timer);
      throw error;
    }
  }
}
