import { connect, constants, type ClientHttp2Session, type ClientHttp2Stream, type IncomingHttpHeaders, type OutgoingHttpHeaders } from "node:http2";
import { isIP } from "node:net";
import { Readable } from "node:stream";
import { connect as connectTls } from "node:tls";
import { createBrotliDecompress, createGunzip, createInflate } from "node:zlib";
import { nodeCertificateReason } from "./certificate-error.js";
import { pinnedAddressLookup, type NetworkPeer } from "./private-network.js";

export interface Http2Head {
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly setCookies: readonly string[];
  readonly chunks: AsyncIterable<Uint8Array>;
  readonly cancel: () => void;
  readonly fromPush?: true;
}

type HeaderMap = Readonly<Record<string, string>>;

interface PushedResponse {
  readonly expires: number;
  readonly headers: Record<string, string>;
  readonly vary: ReadonlyMap<string, string>;
  readonly body: Uint8Array;
}

const hopHeaders = new Set(["host", "connection", "proxy-connection", "transfer-encoding", "upgrade", "keep-alive", "te"]);
const unsafePushHeaders = new Set(["cookie", "authorization", "proxy-authorization", "range", "if-range",
  "if-match", "if-none-match", "if-modified-since", "if-unmodified-since", "access-control-request-method"]);
const maxPushBytes = 1024 * 1024;
const maxPushEntries = 16;
const maxConnections = 32;

function canSharePush(headers: Readonly<Record<string, unknown>>): boolean {
  return !Object.keys(headers).some((name) => unsafePushHeaders.has(name));
}

function wireHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const result: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [name, value] of Object.entries(headers)) {
    if (!name.startsWith(":") && value !== undefined) result[name] = Array.isArray(value) ? value.join(", ") : String(value);
  }
  return result;
}

function responseBody(stream: ClientHttp2Stream, encoding: string | undefined): Readable {
  const decoder = encoding === "br" ? createBrotliDecompress() : encoding === "gzip" ? createGunzip()
    : encoding === "deflate" ? createInflate() : undefined;
  if (decoder === undefined) return stream;
  stream.on("error", (error: Error) => { decoder.destroy(error); });
  return stream.pipe(decoder);
}

function makeHead(stream: ClientHttp2Stream, method: string, headers: IncomingHttpHeaders): Http2Head {
  const status = Number(headers[":status"]);
  const outHeaders = wireHeaders(headers);
  const setCookies = headers["set-cookie"] ?? [];
  const reader = method === "HEAD" || status === 204 || status === 304 ? stream
    : responseBody(stream, outHeaders["content-encoding"]?.trim().toLowerCase());
  if (reader !== stream) reader.on("error", () => undefined);
  const cancel = (): void => {
    if (reader !== stream) reader.destroy();
    if (!stream.closed) stream.close(constants.NGHTTP2_CANCEL);
  };
  return {
    status, headers: outHeaders, setCookies, cancel,
    chunks: (async function* (): AsyncGenerator<Uint8Array> {
      try {
        for await (const value of reader as AsyncIterable<Buffer>) {
          yield new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
        }
      } finally { cancel(); }
    })(),
  };
}

function peerKey(url: URL, peer: NetworkPeer): string {
  return `${url.origin}|${peer.addressSpace}|${peer.addresses.map((entry) => entry.address).join(",")}`;
}

function requestPath(url: URL): string { return `${url.pathname}${url.search}`; }

export class Http2Transport {
  readonly #connections = new Map<string, Promise<ClientHttp2Session | null>>();
  readonly #ready = new Map<string, ClientHttp2Session>();
  readonly #unavailable = new Map<string, number>();
  readonly #pushed = new Map<string, PushedResponse>();
  #pendingPushes = 0;

  constructor(private readonly timeout: number, private readonly push: boolean) {}

  canAttempt(url: URL, peer: NetworkPeer): boolean {
    return (this.#unavailable.get(peerKey(url, peer)) ?? 0) <= Date.now();
  }

  close(): void {
    for (const pending of this.#connections.values()) void pending.then(session => session?.destroy(), () => undefined);
    this.#connections.clear();
    this.#ready.clear();
    this.#unavailable.clear();
    this.#pushed.clear();
  }

  async request(url: URL, method: string, headers: HeaderMap, body: Uint8Array | undefined,
    peer: NetworkPeer, usePush: boolean, signal?: AbortSignal, onEarlyHints?: (headers: HeaderMap) => void): Promise<Http2Head | null> {
    signal?.throwIfAborted();
    const partition = peerKey(url, peer);
    const allowPush = this.push && usePush && canSharePush(headers);
    if (allowPush && method === "GET") {
      const key = `${partition}|${requestPath(url)}`;
      const prior = this.#pushed.get(key);
      if (prior !== undefined && prior.expires <= Date.now()) this.#pushed.delete(key);
      else if (prior !== undefined && [...prior.vary].every(([name, value]) => (headers[name] ?? "") === value)) {
        this.#pushed.delete(key);
        return { status: 200, headers: prior.headers, setCookies: [], chunks: Readable.from([prior.body]), fromPush: true, cancel: () => undefined };
      }
    }
    const key = `${partition}|${allowPush}`;
    const ready = this.#ready.get(key);
    const session = ready !== undefined && !ready.closed && !ready.destroyed
      ? ready : await this.#session(url, peer, partition, allowPush);
    signal?.throwIfAborted();
    if (session === null || session.closed || session.destroyed) return null;
    const outgoing: OutgoingHttpHeaders = {
      ":method": method, ":scheme": "https", ":authority": url.host, ":path": requestPath(url),
    };
    const connectionFields = new Set(headers["connection"]?.toLowerCase().split(",").map((name) => name.trim()));
    for (const [name, value] of Object.entries(headers)) {
      if (name.startsWith(":") || hopHeaders.has(name) || connectionFields.has(name)) continue;
      outgoing[name] = value;
    }
    outgoing["accept-encoding"] ??= "gzip, deflate, br";
    return new Promise<Http2Head>((resolve, reject) => {
      const stream = session.request(outgoing, { endStream: body === undefined, signal });
      const timeout = setTimeout(() => stream.destroy(new Error(`HTTP/2 request timed out for ${url.href}`)), this.timeout);
      stream.on("error", reject);
      stream.once("close", () => {
        clearTimeout(timeout);
        reject(new Error(`HTTP/2 stream closed for ${url.href}`));
      });
      if (onEarlyHints !== undefined) {
        stream.on("headers", (response: IncomingHttpHeaders) => {
          if (Number(response[":status"]) !== 103) return;
          try {
            onEarlyHints(wireHeaders(response));
          } catch (error) {
            stream.destroy(error instanceof Error ? error : new Error(String(error)));
          }
        });
      }
      stream.once("response", (response: IncomingHttpHeaders) => { resolve(makeHead(stream, method, response)); });
      if (body !== undefined) stream.end(body);
    });
  }

  async #session(url: URL, peer: NetworkPeer, partition: string, allowPush: boolean): Promise<ClientHttp2Session | null> {
    if ((this.#unavailable.get(partition) ?? 0) > Date.now()) return null;
    const key = `${partition}|${allowPush}`;
    const prior = this.#connections.get(key);
    if (prior !== undefined) {
      const session = await prior;
      if (session === null || (!session.closed && !session.destroyed)) return session;
      if (this.#connections.get(key) === prior) this.#connections.delete(key);
      return this.#session(url, peer, partition, allowPush);
    }
    const hostname = url.hostname.replace(/^\[|\]$/g, "");
    const lookup = pinnedAddressLookup(peer);
    const connecting = new Promise<ClientHttp2Session | null>((resolve, reject) => {
      const socket = connectTls({
        host: hostname, port: Number(url.port || 443), rejectUnauthorized: true, ALPNProtocols: ["h2", "http/1.1"],
        ...(isIP(hostname) === 0 ? { servername: hostname } : {}),
        ...(lookup !== undefined ? { lookup } : {}),
      });
      const timeout = setTimeout(() => socket.destroy(), Math.min(2000, this.timeout));
      timeout.unref();
      socket.once("error", (error: Error) => {
        if (nodeCertificateReason(error) !== undefined) reject(error);
        else resolve(null);
      });
      socket.once("close", () => { clearTimeout(timeout); resolve(null); });
      socket.once("secureConnect", () => {
        clearTimeout(timeout);
        if (socket.alpnProtocol !== "h2") {
          this.#unavailable.set(partition, Date.now() + 60_000);
          if (this.#unavailable.size > maxConnections) this.#unavailable.delete(this.#unavailable.keys().next().value!);
          socket.destroy();
          resolve(null);
          return;
        }
        const session = connect(url.origin, { createConnection: () => socket, settings: { enablePush: allowPush } });
        const retire = (): void => {
          if (this.#connections.get(key) === connecting) this.#connections.delete(key);
          if (this.#ready.get(key) === session) this.#ready.delete(key);
        };
        session.on("error", retire);
        session.once("close", retire);
        session.once("goaway", retire);
        session.setTimeout(30_000, () => session.close());
        session.unref();
        session.on("stream", (stream: ClientHttp2Stream, promised: IncomingHttpHeaders) => {
          this.#receivePush(stream, promised, url, partition, allowPush);
        });
        if (this.#connections.get(key) === connecting) this.#ready.set(key, session);
        resolve(session);
      });
    });
    this.#connections.set(key, connecting);
    if (this.#connections.size > maxConnections) {
      const oldest = this.#connections.keys().next().value!;
      const retired = this.#connections.get(oldest)!;
      this.#connections.delete(oldest);
      this.#ready.delete(oldest);
      void retired.then((session) => session?.close(), () => undefined);
    }
    let session: ClientHttp2Session | null = null;
    try {
      session = await connecting;
      return session;
    } finally {
      if (session === null && this.#connections.get(key) === connecting) this.#connections.delete(key);
    }
  }

  #receivePush(stream: ClientHttp2Stream, promised: IncomingHttpHeaders, origin: URL, partition: string, allowPush: boolean): void {
    stream.on("error", () => undefined);
    const path = promised[":path"];
    if (promised[":scheme"] !== "https" || promised[":authority"] !== origin.host ||
      typeof path !== "string" || !path.startsWith("/") || path.startsWith("//") || /[\\#]/.test(path)) {
      stream.close(constants.NGHTTP2_PROTOCOL_ERROR);
      return;
    }
    if (!allowPush || promised[":method"] !== "GET" || !canSharePush(promised) || this.#pendingPushes >= maxPushEntries) {
      stream.close(constants.NGHTTP2_CANCEL);
      return;
    }
    const key = `${partition}|${path}`;
    const promisedHeaders = wireHeaders(promised);
    this.#pendingPushes += 1;
    stream.setTimeout(this.timeout, () => stream.close(constants.NGHTTP2_CANCEL));
    stream.once("close", () => { this.#pendingPushes -= 1; });
    stream.once("push", (response: IncomingHttpHeaders) => {
      const headers = wireHeaders(response);
      const control = headers["cache-control"] ?? "";
      const age = Math.max(0, Number(headers["age"] ?? 0), (Date.now() - (Date.parse(headers["date"] ?? "") || Date.now())) / 1000);
      const maxAge = /(?:^|,)\s*max-age\s*=\s*"?([0-9]+)"?\s*(?:,|$)/i.exec(control)?.[1];
      const lifetime = Math.min(300, Number(maxAge) - age);
      const vary = (headers["vary"] ?? "").toLowerCase().split(",").map((name) => name.trim()).filter(Boolean);
      if (Number(response[":status"]) !== 200 || headers["set-cookie"] !== undefined || headers["content-encoding"] !== undefined ||
        !/(?:^|,)\s*public\s*(?:,|$)/i.test(control) || /(?:^|,)\s*(?:private|no-cache|no-store)\b/i.test(control) ||
        !(lifetime > 0) || vary.includes("*") || vary.some((name) => unsafePushHeaders.has(name)) ||
        Number(headers["content-length"] ?? 0) > maxPushBytes) {
        stream.close(constants.NGHTTP2_CANCEL);
        return;
      }
      let bytes = 0;
      const chunks: Buffer[] = [];
      stream.on("data", (chunk: Buffer) => {
        bytes += chunk.byteLength;
        if (bytes > maxPushBytes) stream.close(constants.NGHTTP2_CANCEL);
        else chunks.push(chunk);
      });
      stream.once("end", () => {
        if (stream.rstCode !== 0 || bytes > maxPushBytes) return;
        this.#pushed.set(key, {
          expires: Date.now() + lifetime * 1000,
          headers,
          vary: new Map(vary.map((name) => [name, promisedHeaders[name] ?? ""])),
          body: new Uint8Array(Buffer.concat(chunks, bytes)),
        });
        if (this.#pushed.size > maxPushEntries) this.#pushed.delete(this.#pushed.keys().next().value!);
      });
    });
  }
}
