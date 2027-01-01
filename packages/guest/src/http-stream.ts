import type { Agent, IncomingMessage } from "node:http";
import { createRequire } from "node:module";
import { isIP } from "node:net";
import { pipeline, type Readable, type Transform } from "node:stream";
import { constants, createBrotliDecompress, createGunzip } from "node:zlib";
import type { Http1Head } from "./http1.js";
import { networkHost, pinnedAddressLookup, type NetworkPeer } from "./private-network.js";

const requireModule = createRequire(import.meta.url);
let blocked: ReadonlySet<string> | null | undefined;

export function prepareHttpStream(): boolean {
  if (blocked === undefined) {
    try {
      const { badPortsSet } = requireModule("undici/lib/web/fetch/constants.js") as { badPortsSet?: ReadonlySet<string> };
      blocked = badPortsSet instanceof Set && badPortsSet.has("25") ? badPortsSet : null;
    } catch {
      blocked = null;
    }
  }
  return blocked !== null;
}

function decodeBody(response: IncomingMessage, encoding: string | undefined): Readable {
  if (!encoding) return response;
  const codings = encoding.toLowerCase().split(",").map(value => value.trim());
  if (codings.length > 5) throw new Error("Too many content encodings");
  if (codings.some(value => !["gzip", "x-gzip", "br", "deflate"].includes(value))) return response;
  const options = { flush: constants.Z_SYNC_FLUSH, finishFlush: constants.Z_SYNC_FLUSH };
  const decoders = codings.reverse().map((coding): Transform => {
    if (coding === "br") return createBrotliDecompress({
      flush: constants.BROTLI_OPERATION_FLUSH, finishFlush: constants.BROTLI_OPERATION_FLUSH,
    });
    if (coding === "deflate") {
      const { createInflate } = requireModule("undici/lib/web/fetch/util.js") as { createInflate: (init: typeof options) => Transform };
      return createInflate(options);
    }
    return createGunzip(options);
  });
  pipeline([response, ...decoders], () => {});
  return decoders[decoders.length - 1]!;
}

const reserved = /^(?:host|connection|content-length|transfer-encoding|upgrade|expect|keep-alive|te|trailer|proxy-.*|via)$/i;

export class HttpStreamPool {
  readonly #agents = new Map<string, Agent>();

  close(): void {
    for (const agent of this.#agents.values()) agent.destroy();
    this.#agents.clear();
  }

  open(url: URL, method: string, headers: Record<string, string>, peer: NetworkPeer,
    signal: AbortSignal, timeout: number): Promise<Http1Head> | undefined {
    if (url.protocol !== "http:" || url.username || url.password || method !== "GET" && method !== "HEAD" ||
        !prepareHttpStream() || blocked!.has(url.port) || !peer.addresses.length && !isIP(networkHost(url))) return;
    for (const key of Object.keys(headers)) {
      if (reserved.test(key) || key.toLowerCase() !== key || key === "__proto__") return;
    }
    const mode = headers["sec-fetch-mode"];
    const outgoing = {
      accept: "*/*", "accept-language": "*", "user-agent": "undici",
      "accept-encoding": headers["range"] === undefined ? "gzip, deflate" : "identity",
      ...headers, "sec-fetch-mode": mode === "no-cors" || mode === "same-origin" ||
        mode === "navigate" && peer.addressSpace !== "public" ? mode : "cors",
    };
    const { Agent, request } = process.getBuiltinModule("node:http");
    const key = url.origin + "|" + peer.addresses.map(entry => entry.address).join(",");
    let agent = this.#agents.get(key);
    if (!agent) {
      if (this.#agents.size >= 32) return;
      agent = new Agent({ keepAlive: true, maxSockets: 6, maxFreeSockets: 6, timeout: 4000 });
      this.#agents.set(key, agent);
    }
    const lookup = pinnedAddressLookup(peer);
    return new Promise<Http1Head>((resolve, reject) => {
      const options = { method, headers: outgoing, signal, agent, autoSelectFamily: true, ...(lookup ? { lookup } : {}) };
      const req = request(url, options);
      req.maxHeadersCount = 0;
      const timer = setTimeout(() => req.destroy(new Error("Network transport timed out")), timeout).unref();
      req.once("error", error => { clearTimeout(timer); reject(error); });
      req.once("upgrade", (_response, socket) => {
        clearTimeout(timer);
        socket.destroy();
        reject(new Error("Unexpected protocol upgrade"));
      });
      req.once("response", response => {
        try {
          const status = response.statusCode!;
          const out = Object.create(null) as Record<string, string>;
          const fields = response.headersDistinct;
          for (const [name, values] of Object.entries(fields)) if (values) out[name] = values.join(", ");
          const empty = method === "HEAD" || status === 204 || status === 205 || status === 304;
          const stream = empty ? response : decodeBody(response, out["content-encoding"]);
          stream.once("error", () => clearTimeout(timer));
          stream.once("end", () => clearTimeout(timer));
          const cancel = () => {
            clearTimeout(timer);
            if (!stream.readableEnded) stream.destroy();
            if (!response.complete) response.destroy();
          };
          if (empty) response.resume();
          resolve({ status, headers: out, setCookies: fields["set-cookie"] ?? [], url: url.href,
            nextHopProtocol: "http/1.1", chunks: empty ? noBody() : stream, cancel });
        } catch (error) {
          clearTimeout(timer);
          response.destroy();
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      req.end();
    });
  }
}

async function* noBody(): AsyncGenerator<Uint8Array> {}
