/**
 * The networking reuse boundary, made physical (tasks 7.7 / 7.8; design.md
 * §3.1.F, §11; Requirements 8.1, 16.5, 16.6).
 *
 * ## Why this module exists — the reuse boundary
 *
 * design.md §11 names the network stack / TLS as "irreducible dirty work" the
 * engine **reuses** rather than reimplements (Requirement 8.1). This module is
 * that boundary, expressed as a single narrow interface — {@link NetworkStack} —
 * so both consumers depend ONLY on the abstract stack, never on a concrete
 * networking implementation:
 *
 *   - guest `fetch` (task 7.7, Requirement 16.5) issues real requests through it;
 *   - `@font-face` web-font loading (task 7.8, Requirement 16.6) downloads font
 *     bytes through the SAME stack.
 *
 * ## No silent stubs (Requirement 5.1, 5.4; design.md §2 bug#4)
 *
 * This deliberately REPLACES the v0 "fetch hard-coded to 404" stub. There is no
 * placeholder response: the default adapter performs a genuine request, and any
 * unsupported path (a non-HTTP(S) scheme, a missing global `fetch`) throws
 * {@link NotImplemented} identifying the gap — never a fabricated success.
 */
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, watch, writeFileSync, type FSWatcher } from "node:fs";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Readable } from "node:stream";
import type { Agent } from "undici";
import {
  isMorePrivate, literalAddressSpace, networkHost, resolveNetworkAddresses, resolveNetworkPeer,
  type AddressSpace, type NetworkAddressResolver, type NetworkPeer,
} from "./private-network.js";
import { NotImplemented } from "@browser-engine/ir";
import { makeFetchApi, makeChannelStream } from "./fetch-api.js";
import { DOMException } from "./abort.js";
import { CookieJar } from "./cookie-jar.js";
import { HttpCache, type CacheEntry } from "./http-cache.js";
import { httpClient, Http1Transport } from "./http1.js";
import { NetworkWireScope, hasNetworkService, networkCapabilities } from "./network-wire.js";
import { Http3Alternatives } from "./http3.js";
import { resourceInitiatorType, timingAllowsOrigin, type ResourceTimingSink } from "./resource-timing.js";
import { curlCertificateReason, NetworkCertificateError, nodeCertificateReason } from "./certificate-error.js";
import {
  CorsCache,
  acaoAllows,
  needsCorsPreflight,
  nonSafelistedHeaderNames,
  validatePreflight,
  filterCorsResponseHeaders,
  CORS_SAFELISTED_METHODS,
  isCorsSafelistedRequestHeader,
} from "./cors.js";
import {
  HstsStore,
  isPotentiallyTrustworthyUrl,
  mixedContentVerdict,
  isEmbeddedDestination,
} from "./hsts.js";
import { sameSiteHost } from "./psl.js";
import {
  coepApplies,
  corpAllows,
  parseCorp,
  parseCoep,
  serializePolicyReportUrl,
  type Coep,
  type Coop,
  type ReportOnlyPolicy,
} from "./coep.js";

/** A minimal, transport-agnostic network request. */
export interface NetworkRequest {
  /** Absolute request URL (the adapter validates the scheme). */
  readonly url: string;
  /** HTTP method; defaults to `GET` when omitted. */
  readonly method?: string;
  /** Request headers as plain name→value pairs. */
  readonly headers?: Readonly<Record<string, string>>;
  /** Optional request body bytes. */
  readonly body?: Uint8Array;
  readonly signal?: AbortSignal;
  /**
   * Fetch Metadata destination (Fetch §4.3): "document", "script", "style",
   * "image", "empty", … — real browsers send Sec-Fetch-Dest on every request.
   */
  readonly destination?: string;
  /** Fetch Metadata request mode: "navigate" | "cors" | "no-cors" | "same-origin". */
  readonly mode?: string;
  /**
   * Fetch §4.2 credentials mode: "omit" | "same-origin" | "include".
   * "omit" suppresses Cookie/Authorization on every hop; "same-origin"
   * suppresses them when the target leaves the initiator's origin;
   * "include" attaches credentials even cross-origin (subject to the jar's
   * SameSite rules). Absent ⇒ "same-origin" (the fetch() default).
   */
  readonly credentials?: string;
  /**
   * The URL of the page/frame that caused this request (RFC 0009). Drives
   * Referer computation, SameSite cookie gating, and Sec-Fetch-Site; absent ⇒
   * the stack's `baseUrl` option, else the request is treated as initiatorless.
   */
  readonly initiator?: string;
  readonly referrer?: string;
  readonly opaqueInitiator?: boolean;
  readonly initiatorAddressSpace?: AddressSpace;
  readonly navigationFromDocument?: boolean;
  /** A Referrer-Policy token (e.g. `strict-origin-when-cross-origin`). */
  readonly referrerPolicy?: string;
  /**
   * RFC 0031: the initiator document's Cross-Origin-Embedder-Policy.
   * `require-corp` gates cross-origin `no-cors` subresources and iframe
   * navigations on `Cross-Origin-Resource-Policy`; `credentialless` strips
   * credentials on those same requests instead of requiring CORP.
   */
  readonly initiatorCoep?: Coep;
  readonly initiatorCoepReportOnly?: ReportOnlyPolicy<Coep>;
  readonly credentiallessIframe?: boolean;
  /**
   * RFC 0034 internal marker — set by the registry's `networkFetch` loopback
   * for requests a service worker itself initiated (`fetch(e.request)` inside
   * a `fetch` handler). Skips SW interception so `respondWith(fetch(...))`
   * cannot recurse into the same handler. Not a web-facing field.
   */
  readonly skipServiceWorker?: boolean;
  /**
   * Per-request redirect mode (Fetch `Request.redirect`). Absent ⇒ the
   * stack default (`follow`). `error` fails the request; `manual` returns
   * the 3xx; `follow` walks the chain.
   */
  readonly redirect?: string;
  readonly allowRedirect?: (url: string) => boolean;
  readonly handoffRedirect?: (redirect: NetworkRedirect) => boolean;
  readonly onEarlyHints?: (response: NetworkEarlyHints | null) => void;
  readonly redirectLimit?: number;
  /**
   * Fetch cache mode. Absent ⇒ `default` (HTTP cache freshness). `no-store`
   * and `reload` skip the lookup; `no-store` also refuses to store.
   */
  readonly cache?: string;
  /** SRI metadata. Non-empty ⇒ the body must match before it is returned. */
  readonly integrity?: string;
  readonly resourceTiming?: ResourceTimingSink;
  readonly initiatorType?: string;
}

type MediaNetworkTrace = (event: "request" | "dispatch" | "headers" | "end" | "cancel" | "error",
  detail?: Readonly<Record<string, string | number | null>>) => void;

let nextMediaRequest = 0;

function mediaRequestTrace(req: NetworkRequest): MediaNetworkTrace | undefined {
  if (process.env["SHIA_RENDER_TRACE"] !== "1") return undefined;
  const path = req.url.split(/[?#]/, 1)[0] ?? "";
  const manifest = /(?:\/playurl|\.(?:m3u8|mpd))$/i.test(path);
  if (!manifest && req.destination !== "audio" && req.destination !== "video" && !/\.(?:m4s|mp4|webm)$/i.test(path)) return undefined;
  const request = ++nextMediaRequest;
  const initiator = req.initiatorType ?? resourceInitiatorType(req.destination);
  const rangeHeader = Object.entries(req.headers ?? {}).find(([key]) => key.toLowerCase() === "range")?.[1];
  const range = rangeHeader !== undefined && /^bytes=(?:\d+-\d*|-\d+)$/i.test(rangeHeader) ? rangeHeader : null;
  const trace: MediaNetworkTrace = (event, detail) => {
    console.error("[shia-media-network]", JSON.stringify({ event, pid: process.pid, request, initiator, range,
      kind: manifest ? "manifest" : "media",
      time: performance.timeOrigin + performance.now(), ...detail }));
  };
  trace("request");
  return trace;
}

export class NetworkRedirectBlocked extends Error {}

export interface NetworkRedirect {
  readonly url: string;
  readonly method: string;
  readonly retainsBody: boolean;
  readonly referrer: string;
  readonly remaining: number;
}

export interface NetworkEarlyHints {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly addressSpace: AddressSpace;
}

export type NetworkTransport = (request: {
  readonly url: string;
  readonly method: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array | undefined;
}) => Promise<Pick<NetworkResponse, "status" | "headers" | "body">>;

const SRI_RANK: Readonly<Record<string, number>> = { sha256: 1, sha384: 2, sha512: 3 };

/** Fetch integrity metadata: the strongest listed algorithm must match. */
export function integrityMatches(body: Uint8Array, metadata: string | undefined): boolean {
  const tokens = (metadata ?? "").trim().split(/\s+/).filter((t) => t.length > 0);
  if (tokens.length === 0) return true;
  const parsed: { alg: string; value: string; rank: number }[] = [];
  for (const token of tokens) {
    const dash = token.indexOf("-");
    if (dash <= 0) continue;
    const alg = token.slice(0, dash).toLowerCase();
    const rank = SRI_RANK[alg];
    if (rank === undefined) continue;
    parsed.push({ alg, value: token.slice(dash + 1).replace(/=+$/, ""), rank });
  }
  if (parsed.length === 0) return false;
  const strongest = Math.max(...parsed.map((p) => p.rank));
  return parsed.some((p) => {
    if (p.rank !== strongest) return false;
    const digest = createHash(p.alg).update(body).digest("base64").replace(/=+$/, "");
    return digest === p.value;
  });
}

/**
 * RFC 0034: the seam between request-level gates and the wire. A handler
 * returns a synthesized {@link NetworkResponse} (from `respondWith`) or
 * `null` to fall through to the HTTP cache + wire. `networkFetch` is the
 * stack's own request path with interception disabled — what the SW realm's
 * `fetch()` resolves to.
 */
export interface ServiceWorkerInterceptor {
  handle(
    req: NetworkRequest,
    networkFetch: (req: NetworkRequest) => Promise<NetworkResponse>,
  ): NetworkResponse | null | Promise<NetworkResponse | null>;
}

/** A minimal network response: status, headers, and the raw body bytes. */
export interface NetworkResponse {
  /**
   * The URL that produced this response — the LAST hop under redirects
   * (RFC 0010: navigations commit this URL, not the requested one).
   */
  readonly url: string;
  /** HTTP status code (e.g. 200, 404). */
  readonly status: number;
  /** Whether the status is in the 2xx success range. */
  readonly ok: boolean;
  /** Response headers as plain name→value pairs (lowercased names). */
  readonly headers: Readonly<Record<string, string>>;
  /** The response body bytes (possibly empty). */
  readonly body: Uint8Array;
  readonly addressSpace?: AddressSpace;
  readonly crossOrigin?: boolean;
  readonly setCookieHeaders?: readonly string[];
}

/**
 * The networking boundary (design.md §11). A stack turns a {@link NetworkRequest}
 * into a {@link NetworkResponse}. This is the ONLY surface guest fetch and the
 * web-font loader know about; the concrete stack — the {@link nodeFetchNetworkStack}
 * over reused undici today — is injected, so reuse happens here (Req 8.1).
 */
export interface NetworkStack {
  /** Perform a request and resolve with the response (rejects on transport error). */
  request(req: NetworkRequest): Promise<NetworkResponse>;
}

/** The HTTP(S) schemes the default adapter supports. */
const SUPPORTED_SCHEMES: ReadonlySet<string> = new Set(["http:", "https:"]);
const MAX_HTTP_REDIRECTS = 20;

/**
 * Process-wide HSTS policy for the bare adapter. A browser process shares one
 * HSTS store across every network client; `nodeFetchNetworkStack` had no hook
 * for that, so requests made through it never upgraded. The browser stack uses
 * its own injected store (`BrowserNetworkOptions.hsts`).
 */
export const nodeFetchHsts = new HstsStore();

let verifiedTlsDispatcher: Agent | undefined;
const initialHostFetch = globalThis.fetch;

function networkFetch(): typeof fetch | undefined {
  const active = globalThis.fetch;
  return active !== undefined && active === initialHostFetch ? httpClient().fetch as unknown as typeof fetch : active;
}

async function fetchWithCertificateGate(
  fetchFn: typeof fetch,
  target: URL,
  init: RequestInit,
  hsts: HstsStore,
): Promise<Response> {
  try {
    return await fetchFn(target.href, init);
  } catch (error) {
    const reason = nodeCertificateReason(error);
    if (reason !== undefined) {
      throw new NetworkCertificateError(target.href, reason, hsts.shouldUpgrade(target.hostname), { cause: error });
    }
    throw error;
  }
}

export const nodeFetchNetworkStack: NetworkStack = {
  async request(req: NetworkRequest): Promise<NetworkResponse> {
    const fetchFn = networkFetch();
    if (typeof fetchFn !== "function") {
      throw new NotImplemented("network:fetch", {
        category: "other",
        detail: "the host provides no global fetch; a reused HTTP client is required",
      });
    }

    let parsed: URL;
    try {
      parsed = new URL(req.url);
    } catch {
      throw new NotImplemented("network:invalid-url", {
        category: "other",
        detail: `not an absolute URL: ${req.url}`,
      });
    }
    if (!SUPPORTED_SCHEMES.has(parsed.protocol)) {
      throw new NotImplemented(`network:scheme:${parsed.protocol}`, {
        category: "other",
        detail: `only http(s) is supported by the reused stack; got ${parsed.protocol}`,
      });
    }
    // RFC 0029: apply the process-wide HSTS policy before any bytes move.
    nodeFetchHsts.upgrade(parsed);

    let method = (req.method ?? "GET").toUpperCase();
    let body = req.body?.slice();
    // Browser-default request fingerprint (Fetch §4.3 + UA-CH hints): direct
    // stack users (resource loader, dynamic scripts) send what a real browser
    // sends — no bare requests that bot-walls reject on sight.
    const defaultHeaders: Record<string, string> = {
      "user-agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
      accept:
        req.destination === "script"
          ? "*/*"
          : req.destination === "style"
            ? "text/css,*/*;q=0.1"
            : req.destination === "image"
              ? "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8"
              : "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"macOS"',
      "sec-fetch-dest": req.destination ?? "empty",
      "sec-fetch-mode": req.mode ?? "cors",
      "sec-fetch-site": secFetchSite(parsed, undefined),
    };
    if (req.mode === "navigate" || req.destination === "document") {
      defaultHeaders["sec-fetch-user"] = "?1";
      defaultHeaders["upgrade-insecure-requests"] = "1";
    }
    const outgoing = { ...defaultHeaders, ...(req.headers ?? {}) };
    for (let hop = 0; hop <= MAX_HTTP_REDIRECTS; hop += 1) {
      const init: RequestInit = {
        method, headers: outgoing, redirect: "manual",
        ...(req.mode === "no-cors" || req.mode === "same-origin" ? { mode: req.mode } : {}),
      };
      if (body !== undefined) init.body = body;
      if (parsed.protocol === "https:") {
        verifiedTlsDispatcher ??= new (httpClient().Agent)({ connect: { rejectUnauthorized: true } });
        init.dispatcher = verifiedTlsDispatcher as unknown as NonNullable<RequestInit["dispatcher"]>;
      }
      const response = await fetchWithCertificateGate(fetchFn, parsed, init, nodeFetchHsts);
      const headers: Record<string, string> = {};
      response.headers.forEach((value, key) => {
        headers[key.toLowerCase()] = value;
      });
      if (parsed.protocol === "https:") {
        nodeFetchHsts.observe(parsed.hostname, headers["strict-transport-security"]);
      }
      const location = headers["location"];
      const isRedirect = isRedirectStatus(response.status);
      if (!isRedirect || req.redirect === "manual" || (req.redirect !== "error" && !location)) {
        return {
          url: parsed.href,
          status: response.status,
          ok: response.ok,
          headers,
          body: new Uint8Array(await response.arrayBuffer()),
        };
      }
      await response.body?.cancel().catch(() => undefined);
      if (req.redirect === "error" || hop === MAX_HTTP_REDIRECTS || location === undefined) {
        throw new Error("Network request could not follow the redirect");
      }
      const next = redirectTarget(location, parsed);
      if (!SUPPORTED_SCHEMES.has(next.protocol)) throw new TypeError("Redirect uses an unsupported scheme");
      nodeFetchHsts.upgrade(next);
      if (req.allowRedirect?.(next.href) === false) throw new NetworkRedirectBlocked();
      if (next.origin !== parsed.origin) {
        for (const name of Object.keys(outgoing)) {
          if (["authorization", "proxy-authorization", "cookie", "cookie2", "host"].includes(name.toLowerCase())) {
            delete outgoing[name];
          }
        }
      }
      const rewritten = redirectRewrite(response.status, method);
      method = rewritten.method;
      if (rewritten.dropBody) {
        body = undefined;
        for (const name of Object.keys(outgoing)) {
          if (["content-length", "content-type", "content-encoding", "content-language", "content-location"].includes(name.toLowerCase())) {
            delete outgoing[name];
          }
        }
      }
      parsed = next;
    }
    throw new Error("Network request exceeded the redirect limit");
  },
};


export const DEFAULT_BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface BrowserNetworkOptions {
  readonly baseUrl?: string;
  readonly jar?: CookieJar;
  readonly credentiallessPartition?: true;
  /** RFC 0029: injected HSTS store — a session/profile shares one across stacks. */
  readonly hsts?: HstsStore;
  readonly userAgent?: string;
  readonly timeoutMs?: number;
  readonly redirect?: "follow" | "error" | "manual";
  readonly transport?: NetworkTransport;
  readonly resolveAddresses?: NetworkAddressResolver;
  /**
   * RFC 0034: service-worker interception — consulted after the request-level
   * gates (HSTS/mixed-content/same-origin/COEP mode) and BEFORE the HTTP cache
   * consult, matching Fetch's "handle fetch" ordering (the handler may answer
   * from `caches` or synthesize; a null return falls through normally).
   */
  readonly serviceWorker?: ServiceWorkerInterceptor;
  /**
   * RFC 0042: opaque per-stack attachment for the shared-worker registry —
   * the stack itself never reads it; callers who share the stack (a
   * browsing context's documents + same-origin iframes) share its workers.
   */
  readonly sharedWorkers?: unknown;
}

export interface BrowserNetworkStack extends NetworkStack {
  dispose?(): void;
  readonly forkCredentiallessPartition?: (jar: CookieJar) => BrowserNetworkStack;
  readonly authorizeWebSocket?: (url: URL, client: {
    readonly initiator: string;
    readonly initiatorAddressSpace?: AddressSpace;
    readonly opaqueInitiator?: boolean;
  }) => Promise<NetworkPeer>;
  readonly jar: CookieJar;
  readonly events: readonly BrowserNetworkEvent[];
  /** RFC 0040: per-chunk wire-byte progress samples across requests. */
  readonly progress: readonly NetworkProgressEvent[];
  /**
   * RFC 0040: run the full gate pipeline (HSTS/mixed-content/same-origin/
   * CORS-preflight/COEP/redirects/cache/SW interception) but return a LIVE
   * body — `bodyStream` yields wire chunks as they land; `collect()` drains.
   * Cache-hit and SW-synthesized responses still arrive as a one-chunk
   * stream (they never touched the wire). Both transports stream for real:
   * curl runs unbuffered (`-N`, body on stdout, `-D` header file resolves
   * the head), undici keeps `response.body` live.
   */
  requestStream(req: NetworkRequest): Promise<StreamingNetworkResponse>;
  /** The per-stack shared HTTP cache (RFC 0009). */
  readonly cache: HttpCache;
  /** RFC 0029: the stack's HSTS policy store (serialize/restore for persistence). */
  readonly hsts: HstsStore;
  /** RFC 0034: the stack's service-worker interceptor, if one is attached. */
  readonly serviceWorker?: ServiceWorkerInterceptor;
  /** RFC 0042: opaque per-stack shared-worker registry attachment. */
  readonly sharedWorkers?: unknown;
}

export function sendIsolationReport(
  stack: NetworkStack,
  type: "coep" | "coop",
  policy: ReportOnlyPolicy<Coep | Coop>,
  body: Readonly<Record<string, unknown>>,
): void {
  if (policy.endpoint === undefined) return;
  void stack.request({
    url: policy.endpoint,
    method: "POST",
    headers: { "content-type": "application/reports+json" },
    body: new TextEncoder().encode(JSON.stringify([{
      type, age: 0, url: serializePolicyReportUrl(policy.documentUrl), user_agent: DEFAULT_BROWSER_UA,
      body: { ...body, disposition: "reporting" },
    }])),
    initiator: policy.documentUrl,
    credentials: "same-origin",
    mode: "cors",
    destination: "report",
    referrerPolicy: "no-referrer",
    skipServiceWorker: true,
    redirect: "error",
    cache: "no-store",
  }).catch(() => undefined);
}

export function withCoepReportOnly(stack: BrowserNetworkStack, policy: ReportOnlyPolicy<Coep> | undefined): BrowserNetworkStack {
  if (policy?.endpoint === undefined) return stack;
  const bind = (req: NetworkRequest): NetworkRequest =>
    req.destination === "report" || req.initiatorCoepReportOnly !== undefined
      ? req : { ...req, initiatorCoepReportOnly: policy };
  return {
    ...stack,
    request: (req) => stack.request(bind(req)),
    requestStream: (req) => stack.requestStream(bind(req)),
  };
}

export interface BrowserNetworkEvent {
  readonly url: string;
  readonly method: string;
  readonly status: number;
  readonly ok: boolean;
  readonly byteLength: number;
  readonly setCookie: number;
}

/**
 * RFC 0040: a wire-byte progress sample — appended per body chunk as it
 * lands, not after full-buffer collection. `total` is Content-Length when
 * the server declares it, else null (chunked/unknown).
 */
export interface NetworkProgressEvent {
  readonly url: string;
  readonly receivedBytes: number;
  readonly totalBytes: number | null;
}

/** A body that arrives progressively off the wire (RFC 0040). */
export interface StreamingNetworkResponse {
  readonly addressSpace?: AddressSpace;
  readonly crossOrigin?: boolean;
  readonly setCookieHeaders?: readonly string[];
  readonly url: string;
  readonly status: number;
  readonly ok: boolean;
  readonly headers: Record<string, string>;
  /** Body chunks in wire order — pull-driven; blocks until the next lands. */
  readonly bodyStream: AsyncIterable<Uint8Array> & { getReader?(): unknown };
  /** Bytes observed so far (monotonically increasing as chunks land). */
  bytesReceived(): number;
  /** Content-Length when declared, else null. */
  readonly totalBytes: number | null;
  /** Drain the remaining stream into a single buffer. */
  collect(onChunk?: (chunk: Uint8Array) => void): Promise<Uint8Array>;
  /** RFC 0040: abort the wire read — releases the transport (curl child or
   *  undici body) so a cancelled consumer never drains the rest. */
  cancel?(): void;
}

/**
 * Split a curl `-D` header dump into response blocks, dropping the proxy's
 * `200 Connection established` prelude that HTTPS-over-proxy requests emit
 * (curl only omits it with `--suppress-connect-headers`, which older builds
 * lack). Without this, the prelude's 200 reads as the response status and a
 * redirect is never followed.
 */
export function responseBlocks(raw: string): string[] {
  return raw
    .split(/\r?\n\r?\n/)
    .filter((b) => b.trim().length > 0)
    .filter((b) => !/^HTTP\/[\d.]+\s+200\s+Connection established/i.test(b.trimStart()));
}

function curlResponseHeaders(lines: readonly string[]): { outHeaders: Record<string, string>; setCookies: string[] } {
  const outHeaders: Record<string, string> = Object.create(null) as Record<string, string>;
  const setCookies: string[] = [];
  for (const line of lines) {
    const idx = line.indexOf(":");
    if (idx <= 0) continue;
    const name = line.slice(0, idx).trim().toLowerCase();
    const value = line.slice(idx + 1).trim();
    if (name === "set-cookie") setCookies.push(value);
    const previous = outHeaders[name];
    const isList = name === "set-cookie" || name === "link" || name === "timing-allow-origin" ||
      name === "content-security-policy" || name === "content-security-policy-report-only";
    outHeaders[name] = isList && previous !== undefined ? `${previous},${value}` : value;
  }
  return { outHeaders, setCookies };
}

const DOCUMENT_ACCEPT = "text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,image/apng,*/*;q=0.8";
const DESTINATION_ACCEPT: Readonly<Record<string, string>> = Object.freeze({
  document: DOCUMENT_ACCEPT,
  iframe: DOCUMENT_ACCEPT,
  image: "image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8",
  style: "text/css,*/*;q=0.1",
});

export function createBrowserNetworkStack(options: BrowserNetworkOptions = {}): BrowserNetworkStack {
  const jar = options.jar ?? new CookieJar();
  const userAgent = options.userAgent ?? DEFAULT_BROWSER_UA;
  const baseUrl = options.baseUrl;
  const resolveAddresses = options.resolveAddresses ?? (options.transport === undefined ? resolveNetworkAddresses : undefined);
  const resolvedPeers = new Map<string, { peer: NetworkPeer; expires: number }>();
  const privatePreflightCache = new CorsCache();
  const timeoutMs = options.timeoutMs ?? 15_000;
  const redirect = options.redirect ?? "follow";
  const traceJourney = process.env["SHIA_NATIVE_JOURNEY"] === "1";
  const record = <T>(list: T[], value: T): void => {
    if (list.length >= 4096) list.splice(0, 1024);
    list.push(value);
  };
  const events: BrowserNetworkEvent[] = [];
  const progress: NetworkProgressEvent[] = [];
  const cache = new HttpCache();
  const hsts = options.hsts ?? new HstsStore();
  const curlPreference = process.env["BROWSER_ENGINE_USE_CURL"];
  const wire = new NetworkWireScope(timeoutMs, process.env["BROWSER_ENGINE_HTTP2_PUSH"] !== "0");
  const lifetime = new AbortController();
  let localHttp1: Http1Transport | undefined;
  const http3 = new Http3Alternatives();

  const lookups = new Map<string, Promise<NetworkPeer>>();
  function networkPeer(target: URL): NetworkPeer | Promise<NetworkPeer> {
    const host = networkHost(target);
    const cached = resolvedPeers.get(host);
    const cacheable = resolveAddresses === resolveNetworkAddresses;
    if (cacheable && cached !== undefined && cached.expires > performance.now()) return cached.peer;
    const pending = cacheable ? lookups.get(host) : undefined;
    if (pending) return pending;
    const result = cacheable && hasNetworkService() ? wire.resolve(target) : resolveNetworkPeer(target, resolveAddresses);
    if (!cacheable || !(result instanceof Promise)) return result;
    const lookup = result.then(peer => {
      if (resolvedPeers.size >= 256) resolvedPeers.delete(resolvedPeers.keys().next().value!);
      if (!lifetime.signal.aborted) resolvedPeers.set(host, { peer, expires: performance.now() + 30_000 });
      return peer;
    }).finally(() => lookups.delete(host));
    lookups.set(host, lookup);
    return lookup;
  }

  function useCurl(url: URL, peer: NetworkPeer): boolean {
    return options.transport === undefined && curlPreference !== "0" &&
      (curlPreference === "1" || peer.addressSpace === "public" && (url.protocol === "https:" || url.protocol === "http:")) &&
      curlIsAvailable();
  }

  /**
   * Build headers for ONE hop. `hopUrl` is this hop's target; `refererFrom`
   * is the URL that caused the hop (the initiator page on hop 0, the previous
   * response URL on redirects); `credentialsAllowed` (credentials mode +
   * per-hop origin relation) removes caller-supplied Cookie/Authorization AND
   * suppresses the jar attach (Fetch §4.4.17 + credentials mode).
   * `stripNonCorsHeaders` (no-cors mode) drops every non-safelisted caller
   * header per Fetch §"CORS-safelisted request-header".
   */
  function buildHeaders(
    req: NetworkRequest,
    hopUrl: URL,
    refererFrom: string | undefined,
    credentialsAllowed: boolean,
    hopMethod?: string,
    stripNonCorsHeaders = false,
  ): Record<string, string> {
    const method = (hopMethod ?? req.method ?? "GET").toUpperCase();
    const initiator = req.initiator ?? baseUrl;
    const callerHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(req.headers ?? {})) {
      if (stripNonCorsHeaders && !isCorsSafelistedRequestHeader(k, v)) continue;
      callerHeaders[k.toLowerCase()] = v;
    }
    if (!credentialsAllowed) {
      for (const k of Object.keys(callerHeaders)) {
        const lk = k.toLowerCase();
        if (lk === "cookie" || lk === "cookie2" || lk === "authorization" || lk === "proxy-authorization") {
          delete callerHeaders[k];
        }
      }
    }
    const navigation = req.mode === "navigate" || (req.mode === undefined && method === "GET" && req.destination === undefined);
    const destination = req.destination ?? (navigation ? "document" : "empty");
    const headers: Record<string, string> = {
      accept: DESTINATION_ACCEPT[destination] ?? "*/*",
      "accept-language": "zh-CN,zh;q=0.9,en;q=0.8",
      "user-agent": userAgent,
      "sec-ch-ua": '"Google Chrome";v="131", "Chromium";v="131", "Not_A Brand";v="24"',
      "sec-ch-ua-mobile": "?0",
      "sec-ch-ua-platform": '"macOS"',
      // Fetch Metadata (Fetch §4.3): Chrome sends Sec-Fetch-* on every request
      // and server bot-walls gate on them. dest/mode come from the request
      // when known; navigations default to document/navigate.
      "sec-fetch-dest": destination,
      "sec-fetch-mode": req.mode ?? (req.destination === undefined && method === "GET" ? "navigate" : "cors"),
      "sec-fetch-site": req.opaqueInitiator === true ? "cross-site" : secFetchSite(hopUrl, initiator),
      ...callerHeaders,
    };
    if (headers["range"] !== undefined) headers["accept-encoding"] = "identity";
    // sec-fetch-user is sent ONLY on navigations (Fetch Metadata: user activation hint)
    if (req.mode === "navigate" || req.destination === "document") {
      headers["sec-fetch-user"] = "?1";
      headers["upgrade-insecure-requests"] = "1";
    }
    for (const key of Object.keys(headers)) {
      if (headers[key] === undefined) delete headers[key];
    }
    const lower = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
    if (!lower.has("user-agent")) headers["user-agent"] = userAgent;
    if (initiator !== undefined) {
      try {
        const base = new URL(initiator);
        if (!lower.has("referer")) {
          const referer = computeReferer(
            req.referrerPolicy ?? DEFAULT_REFERRER_POLICY,
            refererFrom,
            hopUrl,
          );
          if (referer !== null) headers["referer"] = referer;
        }
        // Origin rides every CORS-mode request (Fetch §3.2.3) and every
        // non-GET/HEAD request (same-origin POSTs already carried it).
        if (!lower.has("origin") && (req.mode === "cors" || (method !== "GET" && method !== "HEAD"))) {
          headers["origin"] = req.opaqueInitiator === true ? "null" : base.origin;
        }
      } catch {
        // Invalid URL input: keep the raw/fallback value.
      }
    }
    if (!lower.has("cookie") && credentialsAllowed) {
      const cookie = jar.cookieHeader(hopUrl.href, {
        initiator: req.opaqueInitiator === true ? "about:blank" : initiator,
        topLevelNavigate: navigation && destination === "document" && /^(GET|HEAD|OPTIONS|TRACE)$/.test(method),
      });
      if (cookie !== "") headers["cookie"] = cookie;
    }
    return headers;
  }

  function recordAndReturn(
    url: string,
    method: string,
    status: number,
    headers: Record<string, string>,
    body: Uint8Array,
    setCookies: readonly string[],
    addressSpace: AddressSpace,
  ): NetworkResponse {
    record(events, {
      url,
      method,
      status,
      ok: status >= 200 && status < 300,
      byteLength: body.byteLength,
      setCookie: setCookies.length,
    });
    return {
      url,
      status,
      ok: status >= 200 && status < 300,
      headers,
      body,
      addressSpace,
      ...(setCookies.length > 0 ? { setCookieHeaders: setCookies } : {}),
    };
  }

  async function requestViaCurl(
    parsed: URL,
    method: string,
    headers: Record<string, string>,
    body: Uint8Array | undefined,
    peer: NetworkPeer,
    signal?: AbortSignal,
    observe?: (timing: { responseStart: number; encodedBodySize: number; nextHopProtocol: string }) => void,
  ): Promise<NetworkResponse | null> {
    if (!useCurl(parsed, peer)) return null;
    if (hasNetworkService()) {
      const head = await requestHeadViaCurl(parsed, method, headers, body, peer, undefined, signal);
      if (!head) return null;
      return recordAndReturn(head.url, method, head.status, head.headers, await bufferBody(head), head.setCookies, head.addressSpace);
    }
    const dir = mkdtempSync(join(tmpdir(), "be-net-"));
    const headerPath = join(dir, "headers.txt");
    const bodyPath = join(dir, "body.bin");
    const bodyInPath = join(dir, "body-in.bin");
    try {
      const args: string[] = [
        "-sS",
        "--globoff",
        "--compressed",
        // A proxy's "200 Connection established" block must never be mistaken
        // for the response's own status line.
        "--suppress-connect-headers",
        "-D",
        headerPath,
        "-o",
        bodyPath,
        "-w",
        observe === undefined ? "%{http_code}\\n%{url_effective}"
          : "%{http_code}\\n%{url_effective}\\n%{time_starttransfer}\\n%{size_download}\\n%{http_version}",
        "--max-time",
        String(Math.max(1, Math.ceil(timeoutMs / 1000))),
        "-X",
        method,
        "-A",
        userAgent,
      ];
      // No `-L`: the stack owns the redirect loop so per-hop header/cookie
      // semantics are identical across transports (RFC 0009).
      for (const [key, value] of Object.entries(headers)) {
        if (key.toLowerCase() === "user-agent") continue;
        args.push("-H", `${key}: ${value}`);
      }
      if (body !== undefined && body.byteLength > 0) {
        writeFileSync(bodyInPath, body);
        args.push("--data-binary", `@${bodyInPath}`);
      }
      args.push(parsed.href);
      const curlArgs = curlTransportArgs([...curlPeerArgs(parsed, peer), ...args]);
      const start = observe === undefined ? 0 : performance.now();
      signal?.throwIfAborted();
      const result = await runCurl(curlArgs, timeoutMs + 2_000, signal);
      signal?.throwIfAborted();
      const certificateFailure = curlCertificateReason(result.code, result.stderr);
      if (certificateFailure !== undefined) {
        throw new NetworkCertificateError(parsed.href, certificateFailure, hsts.shouldUpgrade(parsed.hostname));
      }
      const lines = result.stdout.trim().split("\n");
      const [statusLine, effectiveUrl = parsed.href, firstByte, downloadBytes, version] = lines;
      const status = Number(statusLine) || 0;
      if (result.code !== 0 || status === 0) {
        if (status === 0 && ["GET", "HEAD", "OPTIONS"].includes(method)) return null;
        throw new Error(`network:curl exited ${result.code} before completing the response`);
      }
      if (observe !== undefined) {
        observe({
          responseStart: start + Number(firstByte) * 1000,
          encodedBodySize: Number(downloadBytes),
          nextHopProtocol: version === undefined ? "" : httpProtocol(version),
        });
      }
      const headerBlocks = responseBlocks(readFileSync(headerPath, "utf8"));
      const lastBlock = headerBlocks.at(-1);
      if (!lastBlock) throw new Error("network:curl returned no response headers");
      const { outHeaders, setCookies } = curlResponseHeaders(lastBlock.split(/\r?\n/).slice(1));
      const bytes = readFileSync(bodyPath);
      return recordAndReturn(effectiveUrl || parsed.href, method, status, outHeaders,
        new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), setCookies, peer.addressSpace);
    } finally {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Guest/page code may throw here; swallowed by design.
      }
    }
  }

  /**
   * RFC 0040: undici leg — resolve at headers, keep `response.body` live.
   * Buffered callers drain it via `bufferBody` below.
   */
  async function requestHeadViaFetch(
    parsed: URL,
    method: string,
    headers: Record<string, string>,
    body: Uint8Array | undefined,
    peer: NetworkPeer,
    signal?: AbortSignal,
  ): Promise<LiveHead> {
    signal?.throwIfAborted();
    if (options.transport !== undefined) {
      const result = await options.transport({ url: parsed.href, method, headers, body });
      signal?.throwIfAborted();
      const responseHeaders = Object.fromEntries(
        Object.entries(result.headers).map(([key, value]) => [key.toLowerCase(), value] as const),
      );
      const cookie = responseHeaders["set-cookie"];
      const chunks = Readable.from(result.body.byteLength === 0 ? [] : [result.body]);
      return {
        addressSpace: peer.addressSpace,
        url: parsed.href,
        status: result.status,
        headers: responseHeaders,
        setCookies: cookie === undefined ? [] : [cookie],
        chunks,
        cancel: () => { chunks.destroy(); },
      };
    }
    const fetchFn = globalThis.fetch;
    if (typeof fetchFn !== "function") {
      throw new NotImplemented("network:fetch", {
        category: "other",
        detail: "the host provides no global fetch; a reused HTTP client is required",
      });
    }
    try {
      const independent = hasNetworkService() || fetchFn === initialHostFetch;
      const head = independent
        ? await wire.request("http1", parsed, method, headers, body, peer, false, signal)
        : await (localHttp1 ??= new Http1Transport(timeoutMs)).request(parsed, method, headers, body, peer, signal, fetchFn);
      if (head === null) throw new Error(`network: HTTP transport unavailable for ${parsed.href}`);
      return { ...head, addressSpace: peer.addressSpace, url: parsed.href,
        transport: independent ? "http1-worker" : "host-fetch" };
    } catch (error) {
      signal?.throwIfAborted();
      const reason = error instanceof NetworkCertificateError ? error.reason : nodeCertificateReason(error);
      if (reason !== undefined) {
        throw new NetworkCertificateError(parsed.href, reason, hsts.shouldUpgrade(parsed.hostname), { cause: error });
      }
      throw error;
    }
  }

  async function requestHeadViaCurl(
    parsed: URL,
    method: string,
    headers: Record<string, string>,
    body: Uint8Array | undefined,
    peer: NetworkPeer,
    http3Port?: number,
    signal?: AbortSignal,
    onEarlyHints?: (headers: Readonly<Record<string, string>>) => void,
  ): Promise<LiveHead | null> {
    if (http3Port === undefined ? !useCurl(parsed, peer) : curlPreference === "0" || !curlIsAvailable()) return null;
    const strict = hsts.shouldUpgrade(parsed.hostname);
    if (!hasNetworkService()) {
      return openCurlStream(timeoutMs, userAgent, strict, parsed, method, headers, body, peer, http3Port, signal, onEarlyHints);
    }
    try {
      const head = await wire.request("curl", parsed, method, headers, body, peer, false, signal, onEarlyHints,
        { userAgent, ...(http3Port === undefined ? {} : { http3Port }) });
      return head && { ...head, addressSpace: peer.addressSpace, transport: http3Port ? "curl-http3-service" : "curl-service" };
    } catch (error) {
      if (error instanceof NetworkCertificateError) throw new NetworkCertificateError(parsed.href, error.reason, strict, { cause: error });
      throw error;
    }
  }

  function requestHeadViaModernTransport(parsed: URL, method: string, headers: Record<string, string>,
    body: Uint8Array | undefined, peer: NetworkPeer, usePush: boolean, signal?: AbortSignal,
    onEarlyHints?: (headers: Readonly<Record<string, string>>) => void): Promise<LiveHead | null> | null {
    if (traceJourney) console.error("[shia-journey-request]", JSON.stringify(parsed.origin + parsed.pathname));
    if (options.transport !== undefined || parsed.protocol !== "https:" ||
      (peer.addressSpace === "public" && (hasNetworkService() ? networkCapabilities()?.proxy : systemProxyUrl() !== null))) return null;
    const altPort = curlPreference !== "0" && curlSupportsHttp3() ? http3.port(parsed) : null;
    if (altPort === null && !wire.canAttempt(parsed, peer)) return null;
    return requestModern();
    async function requestModern(): Promise<LiveHead | null> {
      if (altPort !== null && (peer.addresses.length > 0 || isIP(parsed.hostname.replace(/^\[|\]$/g, "")) !== 0)) {
        const head = await requestHeadViaCurl(parsed, method, headers, body, peer, altPort, signal, onEarlyHints);
        if (head !== null) return head;
        http3.failed(parsed, altPort);
        if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
          throw new Error(`network:HTTP/3 request failed for ${parsed.href}`);
        }
      }
      const head = await wire.request("http2", parsed, method, headers, body, peer, usePush, signal, onEarlyHints).catch((error: unknown) => {
        signal?.throwIfAborted();
        const reason = error instanceof NetworkCertificateError ? error.reason : nodeCertificateReason(error);
        if (reason === undefined) throw error;
        throw new NetworkCertificateError(parsed.href, reason, hsts.shouldUpgrade(parsed.hostname), { cause: error });
      });
      if (head === null) return null;
      return { ...head, url: parsed.href, addressSpace: peer.addressSpace, nextHopProtocol: "h2", transport: "http2-worker" };
    }
  }

  /** Drain a response body into one buffer, emitting per-chunk progress. */
  async function bufferBody(head: LiveHead): Promise<Uint8Array> {
    const total = Number.parseInt(head.headers["content-length"] ?? "", 10);
    const totalBytes = Number.isFinite(total) ? total : null;
    let received = 0;
    const parts: Uint8Array[] = [];
    try {
      for await (const value of head.chunks) {
        parts.push(value);
        received += value.byteLength;
        record(progress, { url: head.url, receivedBytes: received, totalBytes });
      }
    } finally {
      head.cancel();
    }
    return joinChunks(parts, received);
  }

  function joinChunks(parts: Uint8Array[], received: number): Uint8Array {
    const first = parts[0];
    if (parts.length === 1 && first && first.byteLength === received && first.buffer.byteLength === received) return first;
    const out = new Uint8Array(received);
    let off = 0;
    for (const p of parts) {
      out.set(p, off);
      off += p.byteLength;
    }
    return out;
  }

  async function requestViaFetch(
    parsed: URL,
    method: string,
    headers: Record<string, string>,
    body: Uint8Array | undefined,
    peer: NetworkPeer,
    signal?: AbortSignal,
  ): Promise<NetworkResponse> {
    const head = await requestHeadViaFetch(parsed, method, headers, body, peer, signal);
    const buffer = await bufferBody(head);
    return recordAndReturn(
      head.url,
      method,
      head.status,
      head.headers,
      buffer,
      head.setCookies,
      head.addressSpace,
    );
  }

  /** RFC 0040: build the live-body response for a stream-mode final hop.
   *  The event record and HTTP-cache store happen when the stream completes
   *  inside `collect()` — a partially consumed body is never cached. */
  function streamingResult(
    head: LiveHead,
    req: NetworkRequest,
    landed: URL,
    crossOrigin: boolean,
    reportTiming?: (received: number) => void,
    mediaTrace?: MediaNetworkTrace,
  ): StreamingNetworkResponse {
    const total = Number.parseInt(head.headers["content-length"] ?? "", 10);
    const totalBytes = Number.isFinite(total) ? total : null;
    let received = 0;
    let recorded = false;
    let cancelled = false;
    let complete = false;
    const recordCompletion = (): void => {
      if (recorded) return;
      recorded = true;
      reportTiming?.(received);
      record(events, {
        url: head.url,
        method: req.method ?? "GET",
        status: head.status,
        ok: head.status >= 200 && head.status < 300,
        byteLength: received,
        setCookie: head.setCookies.length,
      });
    };
    const bodyStream = (async function* (): AsyncGenerator<Uint8Array> {
      try {
        for await (const value of head.chunks) {
          if (cancelled) return;
          received += value.byteLength;
          record(progress, { url: head.url, receivedBytes: received, totalBytes });
          yield value;
        }
        req.signal?.throwIfAborted();
        if (!cancelled) {
          complete = true;
          recordCompletion();
        }
      } catch (error) {
        if (!cancelled) mediaTrace?.("error", { bytes: received });
        throw error;
      } finally {
        head.cancel();
      }
    })() as AsyncIterable<Uint8Array> & { getReader?(): unknown };
    return {
      url: head.url,
      crossOrigin,
      ...(head.setCookies.length > 0 ? { setCookieHeaders: head.setCookies } : {}),
      addressSpace: head.addressSpace,
      status: head.status,
      ok: head.status >= 200 && head.status < 300,
      headers: head.headers,
      bodyStream,
      bytesReceived: () => received,
      totalBytes,
      cancel: () => {
        if (!cancelled && !complete) mediaTrace?.("cancel", { bytes: received });
        cancelled = true;
        head.cancel();
      },
      async collect(onChunk?: (chunk: Uint8Array) => void): Promise<Uint8Array> {
        const parts: Uint8Array[] = [];
        for await (const chunk of bodyStream) {
          parts.push(chunk);
          onChunk?.(chunk);
        }
        const out = joinChunks(parts, received);
        const live: NetworkResponse = {
          url: head.url,
          addressSpace: head.addressSpace,
          status: head.status,
          ok: head.status >= 200 && head.status < 300,
          headers: head.headers,
          body: out,
        };
        if (complete && head.fromPush !== true) cache.store(landed.href, req, live);
        return out;
      },
    };
  }

  /** RFC 0028: the CORS-preflight cache — one per stack (per user agent). */
  const corsCache = new CorsCache();

  /**
   * RFC 0028: an OPTIONS preflight rides the SAME transports (curl or undici)
   * so TLS/proxy behavior matches actual requests. A redirect (3xx) is
   * followed to the new target and re-validated there, up to five hops.
   */
  async function corsPreflight(
    target: URL,
    method: string,
    requestHeaders: Readonly<Record<string, string>>,
    origin: string,
    withCredentials: boolean,
    peer: NetworkPeer,
    privateNetwork: boolean,
    signal?: AbortSignal,
    redirects = 0,
  ): Promise<{ ok: boolean; reason?: string }> {
    signal?.throwIfAborted();
    const headerNames = nonSafelistedHeaderNames(requestHeaders);
    const headers: Record<string, string> = {
      origin,
      "access-control-request-method": method,
      accept: "*/*",
      "user-agent": userAgent,
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
    };
    if (privateNetwork) headers["access-control-request-private-network"] = "true";
    if (headerNames.length > 0) {
      headers["access-control-request-headers"] = headerNames.join(",");
    }
    const modern = await requestHeadViaModernTransport(target, "OPTIONS", headers, undefined, peer, false, signal);
    const res = modern === null
      ? (await requestViaCurl(target, "OPTIONS", headers, undefined, peer, signal)) ??
        await requestViaFetch(target, "OPTIONS", headers, undefined, peer, signal)
      : recordAndReturn(modern.url, "OPTIONS", modern.status, modern.headers, await bufferBody(modern), modern.setCookies, modern.addressSpace);
    signal?.throwIfAborted();
    if (target.protocol === "https:") {
      hsts.observe(target.hostname, res.headers["strict-transport-security"]);
    }
    if (res.status >= 300 && res.status < 400) {
      if (privateNetwork) return { ok: false, reason: "private network preflight cannot redirect" };
      const location = res.headers["location"];
      if (location === undefined || location === "") {
        return { ok: false, reason: `preflight status ${res.status} without Location` };
      }
      if (redirects >= 5) {
        return { ok: false, reason: "preflight redirect chain too long" };
      }
      let next: URL;
      try {
        next = new URL(location, target);
      } catch {
        return { ok: false, reason: `preflight redirect to invalid URL '${location}'` };
      }
      if (next.protocol !== "http:" && next.protocol !== "https:") {
        return { ok: false, reason: `preflight redirect to unsupported scheme ${next.protocol}` };
      }
      const nextPeer = await networkPeer(next);
      if (isMorePrivate(peer.addressSpace, nextPeer.addressSpace)) {
        return { ok: false, reason: "preflight redirect crosses into a less public address space" };
      }
      return corsPreflight(next, method, requestHeaders, origin, withCredentials, nextPeer, false, signal, redirects + 1);
    }
    if (privateNetwork && res.headers["access-control-allow-private-network"]?.trim() !== "true") {
      return { ok: false, reason: "response lacks Access-Control-Allow-Private-Network: true" };
    }
    const verdict = validatePreflight(res, {
      origin,
      method,
      headerNames,
      withCredentials,
    });
    // Only a direct preflight is cached: a redirected one is validated at the
    // redirected URL, and the cache is keyed by the URL the caller will ask
    // about (the original target), which would be stale.
    if (verdict.ok && redirects === 0 && origin !== "null") {
      const preflightCache = privateNetwork ? privatePreflightCache : corsCache;
      preflightCache.store(origin, preflightKey(target, peer, privateNetwork), withCredentials, res.headers);
    }
    return verdict;
  }

  function preflightKey(target: URL, peer: NetworkPeer, privateNetwork: boolean): string {
    return privateNetwork ? `${target.href}\u0000${peer.addressSpace}\u0000${peer.addresses.map((value) => value.address).join(",")}` : target.href;
  }

  function requirePreflight(
    target: URL, peer: NetworkPeer, method: string, headers: Readonly<Record<string, string>>,
    origin: string, withCredentials: boolean, privateNetwork: boolean, signal?: AbortSignal,
  ): void | Promise<void> {
    const preflightCache = privateNetwork ? privatePreflightCache : corsCache;
    if (origin !== "null" && preflightCache.lookup(origin, preflightKey(target, peer, privateNetwork),
      withCredentials, method, nonSafelistedHeaderNames(headers))) return;
    return corsPreflight(target, method, headers, origin, withCredentials, peer, privateNetwork, signal).then(verdict => {
      if (!verdict.ok) {
        const boundary = privateNetwork ? "private-network" : "cors-preflight";
        throw new Error(`network:${boundary}: ${verdict.reason ?? "preflight failed"} for ${method} ${target.href}`);
      }
    });
  }

  const stack: BrowserNetworkStack = {
    dispose() {
      if (lifetime.signal.aborted) return;
      lifetime.abort(new DOMException("Network stack disposed", "AbortError"));
      wire.close();
      localHttp1?.close();
      resolvedPeers.clear();
      cache.clear();
    },
    forkCredentiallessPartition(partitionJar) {
      const { baseUrl, userAgent, timeoutMs, redirect, transport, resolveAddresses } = options;
      return createBrowserNetworkStack({
        jar: partitionJar,
        hsts,
        credentiallessPartition: true,
        ...(baseUrl !== undefined ? { baseUrl } : {}),
        ...(userAgent !== undefined ? { userAgent } : {}),
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
        ...(redirect !== undefined ? { redirect } : {}),
        ...(transport !== undefined ? { transport } : {}),
        ...(resolveAddresses !== undefined ? { resolveAddresses } : {}),
      });
    },
    async authorizeWebSocket(url, client) {
      lifetime.signal.throwIfAborted();
      if (options.transport !== undefined) throw new Error("Virtual HTTP transport does not provide a WebSocket endpoint");
      const target = new URL(url);
      target.protocol = url.protocol === "wss:" ? "https:" : "http:";
      const peer = await networkPeer(target);
      const cookieLoad = jar.prepare(target);
      if (cookieLoad) await cookieLoad;
      lifetime.signal.throwIfAborted();
      const source = client.initiatorAddressSpace ?? literalAddressSpace(client.initiator);
      if (!isMorePrivate(source, peer.addressSpace)) return peer;
      if (!isPotentiallyTrustworthyUrl(client.initiator)) {
        throw new Error(`network:private-network: insecure context cannot open ${url.href}`);
      }
      const mixed = mixedContentVerdict(target.href, client.initiator, "empty", "websocket");
      if (mixed.action === "block") throw new Error(mixed.reason);
      const origin = client.opaqueInitiator === true ? "null" : new URL(client.initiator).origin;
      await requirePreflight(target, peer, "GET", {}, origin, true, true, lifetime.signal);
      lifetime.signal.throwIfAborted();
      return peer;
    },
    jar,
    cache,
    hsts,
    ...(options.serviceWorker !== undefined ? { serviceWorker: options.serviceWorker } : {}),
    ...(options.sharedWorkers !== undefined ? { sharedWorkers: options.sharedWorkers } : {}),
    get events() {
      return events;
    },
    get progress() {
      return progress;
    },
    async request(req: NetworkRequest): Promise<NetworkResponse> {
      const out = await trackedRequest(req, false);
      return out as NetworkResponse;
    },
    async requestStream(req: NetworkRequest): Promise<StreamingNetworkResponse> {
      const out = await trackedRequest(req, true);
      if ((out as StreamingNetworkResponse).bodyStream !== undefined) {
        return out as StreamingNetworkResponse;
      }
      // Cache hits, SW-synthesized answers and 304 merges never touched the
      // wire — the buffered payload is replayed as a one-chunk stream so the
      // consumer-facing contract stays uniform.
      const buffered = out as NetworkResponse;
      const total = buffered.body.byteLength;
      let received = 0;
      const bodyStream = (async function* (): AsyncGenerator<Uint8Array> {
        await Promise.resolve(); // yield asynchronously like a wire chunk
        received = total;
        record(progress, { url: buffered.url, receivedBytes: total, totalBytes: total });
        yield buffered.body;
      })();
      return {
        url: buffered.url,
        ...(buffered.crossOrigin !== undefined ? { crossOrigin: buffered.crossOrigin } : {}),
        ...(buffered.setCookieHeaders !== undefined ? { setCookieHeaders: buffered.setCookieHeaders } : {}),
        ...(buffered.addressSpace !== undefined ? { addressSpace: buffered.addressSpace } : {}),
        status: buffered.status,
        ok: buffered.ok,
        headers: buffered.headers,
        bodyStream,
        bytesReceived: () => received,
        totalBytes: total,
        cancel: () => undefined,
        collect: () => Promise.resolve(buffered.body),
      };
    },
  };
  return stack;

  function trackedRequest(req: NetworkRequest, streamBody: boolean): Promise<NetworkResponse | StreamingNetworkResponse> {
    const trace = mediaRequestTrace(req);
    const signal = AbortSignal.any(req.signal === undefined ? [lifetime.signal] : [lifetime.signal, req.signal]);
    const response = requestImpl({ ...req, signal }, streamBody, trace);
    const reportErrors = process.env["SHIA_NETWORK_ERRORS"] === "1";
    if (trace === undefined && !reportErrors) return response;
    return response.catch((error: unknown) => {
      trace?.("error");
      if (reportErrors) {
        const url = URL.canParse(req.url) ? new URL(req.url) : undefined;
        console.error("[shia-network-error]", JSON.stringify({ url: url === undefined ? "" : url.origin + url.pathname,
          message: error instanceof Error ? error.message : String(error), cause: error instanceof Error && error.cause instanceof Error ? error.cause.message : undefined }));
      }
      throw error;
    });
  }

  async function requestImpl(req: NetworkRequest, streamBody: boolean, mediaTrace?: MediaNetworkTrace): Promise<NetworkResponse | StreamingNetworkResponse> {
      const signal = req.signal;
      signal?.throwIfAborted();
      const timingSink = req.resourceTiming;
      const measureTiming = timingSink !== undefined || mediaTrace !== undefined;
      const startTime = measureTiming ? performance.now() : 0;
      let parsed: URL;
      try {
        parsed = new URL(req.url);
      } catch {
        try {
          const base = baseUrl ?? "https://localhost/";
          parsed = new URL(req.url, base);
        } catch {
          throw new NotImplemented("network:invalid-url", {
            category: "other",
            detail: `not an absolute URL: ${req.url}`,
          });
        }
      }
      if (!SUPPORTED_SCHEMES.has(parsed.protocol)) {
        throw new NotImplemented(`network:scheme:${parsed.protocol}`, {
          category: "other",
          detail: `only http(s) is supported by the reused stack; got ${parsed.protocol}`,
        });
      }
      let method = (req.method ?? "GET").toUpperCase();
      let body = req.body;
      // RFC 0028: CORS mode + credentials mode resolved once per request.
      // The initiator's ORIGIN is the CORS principal; initiatorless requests
      // (internal callers) skip CORS entirely.
      const mode = req.mode ?? (req.destination === undefined && method === "GET" ? "navigate" : "cors");
      const credentials = req.credentials ?? (req.mode === "navigate" ? "include" : "same-origin");
      const initiator = req.initiator ?? baseUrl;
      let origin: string | null = null;
      try {
        if (initiator !== undefined) origin = new URL(initiator).origin;
      } catch {
        origin = null;
      }
      if (req.opaqueInitiator === true) origin = "null";
      // RFC 0029: HSTS upgrades http: → https: BEFORE any policy check or
      // wire byte — navigations and subresources alike; everything below
      // (CORS origin math, cache key, Referer) sees the UPGRADED URL.
      hsts.upgrade(parsed);
      // RFC 0029: baseline Mixed Content Level 2 — blockable destinations
      // (scripts/styles/frames/fetch…) hard-fail from a secure initiator;
      // optionally-blockable media upgrades a posteriori. Runs AFTER HSTS:
      // an STS-bearing site rescues its own http: subresources.
      const mixed = mixedContentVerdict(parsed.href, initiator, req.destination, mode);
      if (mixed.action === "block") throw new Error(mixed.reason);
      if (mixed.action === "upgrade") parsed = new URL(mixed.url);
      const requestedUrl = parsed.href;
      let crossOrigin = origin !== null && parsed.origin !== origin;
      if (mode === "same-origin" && crossOrigin) {
        throw new Error(
          `network:same-origin: cross-origin request to ${parsed.href} blocked (mode "same-origin")`,
        );
      }
      const checkCorsResponse = (res: NetworkResponse, target: URL): void => {
        if (mode !== "cors" || origin === null || target.origin === origin) return;
        if (!acaoAllows(res.headers, origin, credentials === "include")) {
          throw new Error(`network:cors: response from ${target.href} lacks Access-Control-Allow-Origin for ${origin}`);
        }
      };
      const noCors = mode === "no-cors";
      const redirectMode =
        req.redirect === "follow" || req.redirect === "error" || req.redirect === "manual"
          ? req.redirect
          : redirect;
      let timingAllowed = true;
      let timingOrigin = origin;
      let fetchStart = startTime;
      let domainLookupStart = 0;
      let domainLookupEnd = 0;
      let requestStart = 0;
      let responseStart = 0;
      let nextHopProtocol = "";
      let redirectEnd = 0;
      let encodedBodySize: number | undefined;
      const checkTiming = (res: NetworkResponse): void => {
        if (timingSink === undefined || !timingAllowed) return;
        if (crossOrigin && !timingAllowsOrigin(res.headers["timing-allow-origin"], timingOrigin)) {
          timingAllowed = false;
        }
      };
      const reportTiming = !measureTiming ? undefined : (
        res: NetworkResponse,
        bytes: number,
        cacheKind: "" | "local" | "validated" = "",
        synthesized = false,
      ): void => {
        const responseEnd = performance.now();
        if (mediaTrace !== undefined) {
          mediaTrace("end", { start: performance.timeOrigin + startTime,
            headers: responseStart === 0 ? null : performance.timeOrigin + responseStart,
            end: performance.timeOrigin + responseEnd, status: res.status, bytes,
            cache: cacheKind, protocol: nextHopProtocol });
        } else if (process.env["SHIA_RENDER_TRACE"] === "1" && (
          /^(audio|video)\//i.test(res.headers["content-type"] ?? "") ||
          /\.(?:m4s|mp4|webm)$/i.test(parsed.pathname)
        )) {
          const timeOrigin = performance.timeOrigin;
          console.error("[shia-media-network]", JSON.stringify({ start: timeOrigin + startTime,
            headers: responseStart === 0 ? null : timeOrigin + responseStart, end: timeOrigin + responseEnd,
            status: res.status, bytes, cache: cacheKind, protocol: nextHopProtocol,
            initiator: req.initiatorType ?? resourceInitiatorType(req.destination) }));
        }
        if (timingSink === undefined) return;
        const manualRedirect = redirectMode === "manual" && isRedirectStatus(res.status);
        const bodyAllowed = timingAllowed && !(crossOrigin && noCors) && !manualRedirect;
        const contentLength = res.headers["content-length"];
        const hasBody = method !== "HEAD" && res.status !== 204 && res.status !== 205 && res.status !== 304;
        const encoded = bodyAllowed && hasBody
          ? (encodedBodySize ?? (contentLength !== undefined && /^\d+$/.test(contentLength)
              ? Number(contentLength) : res.headers["content-encoding"] ? 0 : bytes))
          : 0;
        timingSink({
          name: requestedUrl,
          initiatorType: req.initiatorType ?? resourceInitiatorType(req.destination),
          startTime,
          redirectStart: timingAllowed && redirectEnd !== 0 ? startTime : 0,
          redirectEnd: timingAllowed ? redirectEnd : 0,
          fetchStart: timingAllowed ? fetchStart : startTime,
          domainLookupStart: timingAllowed && cacheKind !== "local" && !synthesized ? domainLookupStart : 0,
          domainLookupEnd: timingAllowed && cacheKind !== "local" && !synthesized ? domainLookupEnd : 0,
          nextHopProtocol: timingAllowed && cacheKind !== "local" && !synthesized ? nextHopProtocol : "",
          requestStart: timingAllowed ? requestStart || fetchStart : 0,
          responseStart: timingAllowed ? responseStart || responseEnd : 0,
          responseEnd,
          transferSize: !timingAllowed || cacheKind === "local" || synthesized || manualRedirect
            ? 0 : 300 + (cacheKind === "validated" ? 0 : encoded),
          encodedBodySize: encoded,
          decodedBodySize: bodyAllowed && hasBody ? bytes : 0,
          responseStatus: (crossOrigin && noCors) || manualRedirect ? 0 : res.status,
          deliveryType: timingAllowed && cacheKind !== "" ? "cache" : "",
        });
      };
      if (noCors && !CORS_SAFELISTED_METHODS.has(method)) {
        throw new Error(
          `network:no-cors-method: ${method} is not a CORS-safelisted method`,
        );
      }
      const clientSpace = req.initiatorAddressSpace ?? literalAddressSpace(initiator);
      const enforcePrivateNetwork = initiator !== undefined &&
        (mode !== "navigate" || isEmbeddedDestination(req.destination) || req.navigationFromDocument === true);
      const checkPreflight = (target: URL, targetPeer: NetworkPeer): void | Promise<void> => {
        const privateNetwork = enforcePrivateNetwork && isMorePrivate(clientSpace, targetPeer.addressSpace);
        if (privateNetwork && !isPotentiallyTrustworthyUrl(initiator)) {
          throw new Error(`network:private-network: insecure context cannot request ${target.href}`);
        }
        const corsPreflightNeeded = mode === "cors" && origin !== null && target.origin !== origin
          && needsCorsPreflight(method, req.headers ?? {});
        if (!privateNetwork && !corsPreflightNeeded) return;
        const requestHeaders = corsPreflightNeeded ? req.headers ?? {} : {};
        return requirePreflight(target, targetPeer, method, requestHeaders, origin ?? "null", credentials === "include", privateNetwork, signal);
      };
      const resolvePeer = (target: URL): NetworkPeer | Promise<NetworkPeer> => {
        if (timingSink !== undefined) domainLookupStart = performance.now();
        const resolved = networkPeer(target);
        const report = (peer: NetworkPeer): NetworkPeer => {
          if (timingSink !== undefined) domainLookupEnd = performance.now();
          return peer;
        };
        return resolved instanceof Promise ? resolved.then(report) : report(resolved);
      };
      const initialPeer = resolvePeer(parsed);
      let peer = initialPeer instanceof Promise ? await initialPeer : initialPeer;
      signal?.throwIfAborted();
      const preflight = checkPreflight(parsed, peer);
      if (preflight !== undefined) await preflight;
      signal?.throwIfAborted();
      // RFC 0031 COEP: does this request answer to the initiator's
      // embedder policy? (no-cors subresources + iframe navigations only.)
      const initiatorCoep = req.initiatorCoep ?? "unsafe-none";
      const embeddedNavigation = mode === "navigate" && isEmbeddedDestination(req.destination);
      const credentiallessIframe = embeddedNavigation && req.credentiallessIframe === true && options.credentiallessPartition === true;
      const coepGated =
        !credentiallessIframe && initiatorCoep !== "unsafe-none" && coepApplies(mode, req.destination);
      const reportPolicy = req.initiatorCoepReportOnly;
      const checkCoepReportOnly = (response: NetworkResponse, target: URL, includedCredentials: boolean): void => {
        if (credentiallessIframe || reportPolicy?.endpoint === undefined) return;
        const blockedURL = serializePolicyReportUrl(response.url || target.href);
        if (embeddedNavigation && parseCoep(response.headers["cross-origin-embedder-policy"]) === "unsafe-none") {
          sendIsolationReport(stack, "coep", reportPolicy, { type: "navigation", blockedURL });
        }
        const worker = req.destination === "worker";
        if (worker && parseCoep(response.headers["cross-origin-embedder-policy"]) === "unsafe-none") {
          sendIsolationReport(stack, "coep", reportPolicy, { type: "worker initialization", blockedURL });
        }
        if (!coepApplies(mode, req.destination) || origin === target.origin) return;
        const corp = parseCorp(response.headers["cross-origin-resource-policy"]);
        const explicitlyBlocked = corp !== null && !corpAllows(corp, origin ?? "", target.href);
        if (!embeddedNavigation && explicitlyBlocked) return;
        if (explicitlyBlocked || (corp === null && (embeddedNavigation || includedCredentials || reportPolicy.value === "require-corp"))) {
          sendIsolationReport(stack, "coep", reportPolicy, { type: "corp", blockedURL, destination: req.destination ?? "" });
        }
      };
      const enforceResponsePolicy = (response: NetworkResponse, target: URL, final: boolean): void => {
        const corp = parseCorp(response.headers["cross-origin-resource-policy"]);
        if (noCors && origin !== null && corp !== null && !corpAllows(corp, origin, target.href)) {
          throw new Error(`network:corp: response from ${target.href} disallows this origin`);
        }
        if (!coepGated) return;
        if ((initiatorCoep === "require-corp" || embeddedNavigation) && origin !== target.origin &&
          !corpAllows(corp, origin ?? "", target.href)) {
          throw new Error(`network:coep: response from ${target.href} lacks an allowing Cross-Origin-Resource-Policy`);
        }
        if (embeddedNavigation && final && parseCoep(response.headers["cross-origin-embedder-policy"]) === "unsafe-none") {
          throw new Error(`network:coep: iframe ${target.href} lacks a compatible Cross-Origin-Embedder-Policy`);
        }
      };
      // Per-hop credentials decision: "omit" ⇒ never attach; "same-origin"
      // ⇒ only while the hop stays on the initiator's origin; "include" ⇒
      // always (SameSite rules in the jar still apply on top).
      // COEP `credentialless`: cross-origin hops of gated requests go out
      // anonymous (the whole point of the mode — no CORP needed in return).
      let credentialsStripped = false;
      const hopCredentialsAllowed = (): boolean =>
        !(
          coepGated &&
          noCors &&
          initiatorCoep === "credentialless" &&
          origin !== null &&
          parsed.origin !== origin
        ) &&
        (credentials === "include" ||
          (credentials === "same-origin" && !crossOrigin && (origin !== null || mode === "navigate")));
      // RFC 0034: service-worker interception — post request-gates, pre HTTP
      // cache. A synthesized/`caches`-matched answer never reaches the wire;
      // `networkFetch` re-enters request() with the recursion marker set so a
      // handler calling fetch(e.request) passes every gate and hits the wire.
      if (options.serviceWorker !== undefined && req.skipServiceWorker !== true &&
        (req.opaqueInitiator !== true || mode === "navigate")) {
        const networkFetch = (r: NetworkRequest): Promise<NetworkResponse> =>
          stack.request({ ...r, skipServiceWorker: true, ...(r.signal === undefined && signal !== undefined ? { signal } : {}) });
        const intercepted = options.serviceWorker.handle(req, networkFetch);
        const synthesized = intercepted instanceof Promise ? await intercepted : intercepted;
        signal?.throwIfAborted();
        if (synthesized !== null) {
          if (synthesized.url !== "" && synthesized.url !== requestedUrl && req.allowRedirect?.(synthesized.url) === false) {
            throw new NetworkRedirectBlocked();
          }
          record(events, {
            url: requestedUrl,
            method,
            status: synthesized.status,
            ok: synthesized.ok,
            byteLength: synthesized.body.byteLength,
            setCookie: 0,
          });
          crossOrigin ||= origin !== null && synthesized.url !== "" && new URL(synthesized.url).origin !== origin;
          const target = synthesized.url === "" ? parsed : new URL(synthesized.url);
          checkCoepReportOnly(synthesized, target, hopCredentialsAllowed());
          enforceResponsePolicy(synthesized, target, true);
          if (crossOrigin) timingAllowed = false;
          reportTiming?.(synthesized, synthesized.body.byteLength, "", true);
          return { ...synthesized, crossOrigin };
        }
      }
      // RFC 0009: the redirect loop is ours — every hop re-derives headers for
      // its target origin, stores that hop's Set-Cookie, and rewrites the
      // method per Fetch semantics. Transports follow NOTHING themselves.
      let refererFrom = req.referrer ?? initiator;
      const cacheMode = req.cache ?? "default";
      const redirectLimit = Math.max(0, Math.min(MAX_HTTP_REDIRECTS, req.redirectLimit ?? MAX_HTTP_REDIRECTS));
      let receivedEarlyHints = false;
      const onEarlyHints = streamBody && mode === "navigate" && req.onEarlyHints !== undefined
        ? (headers: Readonly<Record<string, string>>): void => {
            if (receivedEarlyHints || signal?.aborted === true) return;
            receivedEarlyHints = true;
            req.onEarlyHints?.({ url: parsed.href, headers, addressSpace: peer.addressSpace });
          }
        : undefined;
      for (let hop = 0; hop <= redirectLimit; hop += 1) {
        signal?.throwIfAborted();
        const acceptCookies = hopCredentialsAllowed();
        const cookieLoad = acceptCookies ? jar.prepare(parsed) : undefined;
        if (cookieLoad) {
          await cookieLoad;
          signal?.throwIfAborted();
        }
        let headers = buildHeaders(
          req,
          parsed,
          refererFrom,
          acceptCookies,
          method,
          noCors,
        );
        const cacheReq = { ...req, method, headers, ...(initiator === undefined ? {} : { initiator }),
          credentials: acceptCookies ? credentials : "omit" };
        const hit = cacheMode === "no-store" || cacheMode === "reload" ? null : cache.lookup(parsed.href, cacheReq);
        const usable = hit !== null && hit.kind !== "miss" && hit.entry.responseUrl === parsed.href &&
          (hit.entry.addressSpace ?? literalAddressSpace(hit.entry.responseUrl)) === peer.addressSpace;
        if (cacheMode === "only-if-cached" && !usable) {
          throw new Error(`network:cache: only-if-cached miss for ${parsed.href}`);
        }
        let cacheKind: "" | "local" | "validated" = "";
        let modernPush = false;
        let revalidating: CacheEntry | null = null;
        let res: NetworkResponse & { readonly live?: LiveHead };
        if (measureTiming) {
          requestStart = performance.now();
          responseStart = 0;
          nextHopProtocol = "";
          encodedBodySize = undefined;
        }
        if (usable && (cacheMode === "only-if-cached" || cacheMode === "force-cache" ||
          (hit.kind === "fresh" && cacheMode !== "no-cache"))) {
          res = cache.toResponse(hit.entry);
          cacheKind = "local";
          record(events, {
            url: res.url, method, status: res.status, ok: res.ok, byteLength: res.body.byteLength, setCookie: 0,
          });
        } else {
          if (usable) {
            revalidating = hit.entry;
            headers = { ...headers, ...cache.revalidationHeaders(revalidating) };
          }
          mediaTrace?.("dispatch", { hop });
          const modernRequest = requestHeadViaModernTransport(parsed, method, headers, body, peer,
            revalidating === null && cacheMode !== "reload" && cacheMode !== "no-cache" && cacheMode !== "no-store" &&
            headers["cache-control"] === undefined && method === "GET", signal, onEarlyHints);
          const modern = modernRequest === null ? null : await modernRequest;
          modernPush = modern?.fromPush === true;
          const viaCurl = hasNetworkService() || streamBody || modern !== null || !useCurl(parsed, peer) ? null : await requestViaCurl(parsed, method, headers, body, peer, signal,
            !measureTiming ? undefined : (timing) => {
              responseStart = timing.responseStart;
              encodedBodySize = timing.encodedBodySize;
              nextHopProtocol = timing.nextHopProtocol;
            });
          const applyCookies = (lines: readonly string[]): readonly string[] => {
            if (!acceptCookies || modernPush || signal?.aborted) return [];
            if (lines.length) jar.storeFromSetCookie(parsed.href, lines);
            return lines;
          };
          if (viaCurl !== null) {
            res = viaCurl;
            if (viaCurl.setCookieHeaders !== undefined && !applyCookies(viaCurl.setCookieHeaders).length) {
              const { setCookieHeaders: _ignored, ...rest } = viaCurl;
              res = rest;
            }
            mediaTrace?.("headers", { hop, status: res.status, protocol: nextHopProtocol, transport: "curl",
              receivedAt: responseStart === 0 ? null : performance.timeOrigin + responseStart });
          } else {
            const incoming = modern ?? ((streamBody || hasNetworkService()) && useCurl(parsed, peer) ? await requestHeadViaCurl(parsed, method, headers, body, peer, undefined, signal,
              parsed.protocol === "https:" ? onEarlyHints : undefined) : null)
              ?? await requestHeadViaFetch(parsed, method, headers, body, peer, signal);
            const cookies = applyCookies(incoming.setCookies);
            const head = cookies === incoming.setCookies ? incoming : { ...incoming, setCookies: cookies };
            if (measureTiming) {
              responseStart = head.receivedAt === undefined ? performance.now() : Math.max(requestStart, head.receivedAt - performance.timeOrigin);
              nextHopProtocol = head.nextHopProtocol ?? "";
            }
            mediaTrace?.("headers", { hop, status: head.status, protocol: nextHopProtocol, transport: head.transport ?? "virtual",
              ...(head.threadId !== undefined ? { threadId: head.threadId } : {}),
              receivedAt: performance.timeOrigin + responseStart });
            if (streamBody) {
              res = {
                url: head.url, addressSpace: head.addressSpace, status: head.status,
                ok: head.status >= 200 && head.status < 300, headers: head.headers, body: new Uint8Array(), live: head,
              };
            } else {
              res = recordAndReturn(head.url, method, head.status, head.headers,
                await bufferBody(head), head.setCookies, head.addressSpace);
            }
          }
        }
        try {
        signal?.throwIfAborted();
        // RFC 0029: Strict-Transport-Security is honored ONLY over secure
        // transports (RFC 6797 §8.1) — an http hop cannot plant a policy.
        if (parsed.protocol === "https:" && cacheKind !== "local") {
          hsts.observe(parsed.hostname, res.headers["strict-transport-security"]);
          http3.observe(parsed, res.headers["alt-svc"], res.headers["age"]);
        }
        if (res.status === 304 && revalidating !== null) {
          res.live?.cancel();
          const merged = cache.revalidated(parsed.href, cacheReq, res, revalidating);
          if (merged !== null) {
            res = merged;
            encodedBodySize = undefined;
            cacheKind = "validated";
          }
        }
        if (method !== "GET" && method !== "HEAD" && method !== "OPTIONS" && res.status >= 200 && res.status < 400) {
          cache.invalidate(parsed.href);
        }
        checkCorsResponse(res, parsed);
        checkTiming(res);
        const location = res.headers["location"];
        const canFollow =
          redirectMode === "follow" &&
          isRedirectStatus(res.status) &&
          location !== undefined &&
          location !== "";
        if (!canFollow) checkCoepReportOnly(res, parsed, hopCredentialsAllowed());
        enforceResponsePolicy(res, parsed, !canFollow);
        if (!canFollow) {
          if (redirectMode === "error" && isRedirectStatus(res.status)) {
            throw new Error(
              `network:redirect: redirect mode "error" hit status ${res.status} for ${parsed.href}`,
            );
          }
          if (nosniffBlocks(req.destination, res.headers)) {
            throw new NotImplemented("network:nosniff", {
              category: "other",
              detail: `X-Content-Type-Options: nosniff blocks ${req.destination ?? "unknown"} response type "${res.headers["content-type"] ?? ""}" for ${parsed.href}`,
            });
          }
          if (res.live === undefined) {
            if (cacheKind === "" && modernPush === false) cache.store(parsed.href, cacheReq, res);
            reportTiming?.(res, res.body.byteLength, cacheKind);
            return { ...res, crossOrigin };
          }
          return streamingResult(res.live, cacheReq, parsed, crossOrigin,
            reportTiming === undefined ? undefined : (received) => reportTiming(res, received), mediaTrace);
        }
        // A redirect hop's live body is never consumed — drop it and its
        // timeout before the next wire hit.
        const next = redirectTarget(location, parsed);
        res.live?.cancel();
        if (!SUPPORTED_SCHEMES.has(next.protocol) || next.username || next.password) throw new NetworkRedirectBlocked();
        if (cacheKind === "" && (res.live === undefined || res.headers["content-length"] === "0")) {
          cache.store(parsed.href, cacheReq, res);
        }
        const rewrite = redirectRewrite(res.status, method);
        method = rewrite.method;
        if (rewrite.dropBody) body = undefined;
        const previousOrigin = parsed.origin;
        if (req.referrer !== "") refererFrom = parsed.href;
        parsed = next;
        // RFC 0029: redirect hops re-run HSTS + mixed-content — a redirect
        // to http: on a secure page is itself mixed content, and an HSTS
        // target upgrades before the next wire hit.
        if (parsed.protocol === "http:") {
          hsts.upgrade(parsed);
          const hopMixed = mixedContentVerdict(parsed.href, initiator, req.destination, mode);
          if (hopMixed.action === "block") throw new Error(hopMixed.reason);
          if (hopMixed.action === "upgrade") parsed = new URL(hopMixed.url);
        }
        credentialsStripped ||= previousOrigin !== parsed.origin;
        if (req.headers && (credentialsStripped || rewrite.dropBody)) {
          const outgoing = { ...req.headers };
          for (const key of Object.keys(outgoing)) {
            const name = key.toLowerCase();
            if ((credentialsStripped && ["cookie", "cookie2", "authorization", "proxy-authorization"].includes(name)) ||
                (rewrite.dropBody && ["content-encoding", "content-language", "content-location", "content-type", "content-length"].includes(name))) {
              delete outgoing[key];
            }
          }
          req = { ...req, headers: outgoing };
        }
        if (mode === "same-origin" && origin !== null && parsed.origin !== origin) {
          throw new Error(`network:same-origin: redirect to ${parsed.href} blocked (mode "same-origin")`);
        }
        if (req.allowRedirect?.(parsed.href) === false) throw new NetworkRedirectBlocked();
        if (hop < redirectLimit && req.handoffRedirect?.({
          url: parsed.href, method, retainsBody: body !== undefined, referrer: refererFrom ?? "",
          remaining: redirectLimit - hop - 1,
        }) === true) throw new NetworkRedirectBlocked();
        if (receivedEarlyHints && previousOrigin !== parsed.origin) {
          receivedEarlyHints = false;
          req.onEarlyHints?.(null);
        }
        if (previousOrigin !== parsed.origin && previousOrigin !== origin) timingOrigin = "null";
        crossOrigin ||= origin !== null && parsed.origin !== origin;
        if (timingSink !== undefined) {
          fetchStart = performance.now();
          redirectEnd = fetchStart;
        }
        const redirectedPeer = resolvePeer(parsed);
        peer = redirectedPeer instanceof Promise ? await redirectedPeer : redirectedPeer;
        const redirectedPreflight = checkPreflight(parsed, peer);
        if (redirectedPreflight !== undefined) await redirectedPreflight;
        } catch (e) {
          // RFC 0040: a gate rejection with a live body in flight releases
          // the transport — a leaking curl child or undici socket hangs the
          // caller's event loop long after the error propagates.
          res.live?.cancel();
          throw e;
        }
      }
      throw new NotImplemented("network:redirect-loop", {
        category: "other",
        detail: `redirect chain exceeded ${redirectLimit} hops for ${requestedUrl}`,
      });
    }
}

/**
 * System proxy for the curl transport, matching what a desktop browser uses:
 * env `HTTPS_PROXY`/`HTTP_PROXY`/`ALL_PROXY` first, then the macOS system
 * configuration (`scutil --proxy`). `NO_PROXY` bypasses are honoured by curl
 * itself via the env var. Cached for the process lifetime.
 */
let systemProxyCache: string | null | undefined;

export function transportCapabilities(): import("./network-wire-protocol.js").WireCapabilities {
  return { curl: curlIsAvailable(), http3: curlSupportsHttp3(), proxy: systemProxyUrl() !== null };
}

function systemProxyUrl(): string | null {
  if (systemProxyCache !== undefined) return systemProxyCache;
  systemProxyCache = null;
  const env =
    process.env["HTTPS_PROXY"] ?? process.env["https_proxy"] ??
    process.env["HTTP_PROXY"] ?? process.env["http_proxy"] ??
    process.env["ALL_PROXY"] ?? process.env["all_proxy"];
  if (env !== undefined && env !== "") {
    systemProxyCache = env.includes("://") ? env : `http://${env}`;
    return systemProxyCache;
  }
  if (process.platform === "darwin") {
    try {
      const out = execFileSync("scutil", ["--proxy"], { encoding: "utf8", timeout: 3_000 });
      const enabled = /HTTPSEnable\s*:\s*1/.test(out);
      const host = /HTTPSProxy\s*:\s*(\S+)/.exec(out)?.[1];
      const port = /HTTPSPort\s*:\s*(\d+)/.exec(out)?.[1];
      if (enabled && host !== undefined && port !== undefined) {
        systemProxyCache = `http://${host}:${port}`;
      }
    } catch {
      // No system proxy readable — direct connection.
    }
  }
  return systemProxyCache;
}

/** Prepend `-x <proxy>` when a system proxy exists and the caller set none. */
function curlTransportArgs(args: string[]): string[] {
  const verification = ["--disable", "--no-insecure", "--no-proxy-insecure"];
  if (args.includes("-x") || args.includes("--proxy")) return [...verification, ...args];
  const proxy = systemProxyUrl();
  return proxy === null ? [...verification, ...args] : [...verification, "-x", proxy, ...args];
}

function curlPeerArgs(url: URL, peer: NetworkPeer, forcedPort?: number): string[] {
  const direct = peer.addressSpace !== "public";
  const proxyArgs = direct ? ["--noproxy", "*"] : [];
  if (peer.addresses.length === 0) return proxyArgs;
  const port = forcedPort ?? (url.port || (url.protocol === "https:" ? "443" : "80"));
  const addresses = peer.addresses.map(({ address, family }) => family === 6 ? `[${address}]` : address);
  return [...proxyArgs, "--resolve", `${url.hostname}:${port}:${addresses.join(",")}`];
}

let curlAvailableCache: boolean | null = null;
let curlHttp3Cache = false;

function curlIsAvailable(): boolean {
  if (hasNetworkService()) return networkCapabilities()?.curl === true;
  if (curlAvailableCache !== null) return curlAvailableCache;
  try {
    const result = spawnSync("curl", ["--version"], { encoding: "utf8" });
    curlAvailableCache = result.status === 0;
    curlHttp3Cache = curlAvailableCache && /^Features:.*\bHTTP3\b/m.test(result.stdout);
  } catch {
    curlAvailableCache = false;
  }
  return curlAvailableCache;
}

function curlSupportsHttp3(): boolean {
  return hasNetworkService() ? networkCapabilities()?.http3 === true : curlIsAvailable() && curlHttp3Cache;
}

function runCurl(
  args: readonly string[],
  killAfterMs: number,
  signal?: AbortSignal,
): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn("curl", args, { stdio: ["ignore", "pipe", "pipe"], signal });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Guest/page code may throw here; swallowed by design.
      }
    }, killAfterMs);
    child.stdout.on("data", (chunk: Buffer | string) => {
      stdout += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.stderr.on("data", (chunk: Buffer | string) => {
      stderr += typeof chunk === "string" ? chunk : chunk.toString("utf8");
    });
    child.on("error", () => {
      clearTimeout(timer);
      resolve({ code: 1, stdout, stderr });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, stdout, stderr });
    });
  });
}

export function networkStackToFetchFn(
  stack: NetworkStack,
  context: {
    readonly initiator?: string;
    readonly referrer?: string;
    readonly opaqueInitiator?: boolean;
    readonly initiatorAddressSpace?: AddressSpace;
    readonly resourceTiming?: ResourceTimingSink;
    readonly initiatorType?: string;
    readonly acceptResponse?: (requested: string, response: NetworkResponse) => boolean;
    readonly allowRedirect?: (requested: string, target: string) => boolean;
    /** Static policy or a lazy getter (document meta may not be parsed yet). */
    readonly referrerPolicy?: string | (() => string | undefined);
    readonly destination?: string;
    /**
     * RFC 0028: fetch `mode`/`credentials` for every request this adapter
     * issues (e.g. `mode:"cors"` + `credentials:"same-origin"` for
     * `@font-face` — fonts are ALWAYS CORS anonymous fetches). Per-URL
     * overrides ride `requestFor` (a `crossorigin` attribute map).
     */
    readonly mode?: string;
    readonly credentials?: string;
    /** Per-URL request overrides — e.g. a crossorigin-attribute map or a
     *  destination map (RFC 0029: mixed content needs the real destination). */
    readonly requestFor?: (
      url: string,
    ) => {
      readonly mode?: string;
      readonly credentials?: string;
      readonly destination?: string;
      readonly referrerPolicy?: string;
    } | undefined;
    /**
     * RFC 0031: the document's COEP — forwarded as `initiatorCoep` on every
     * request so require-corp/credentialless rules apply to subresources.
     */
    readonly initiatorCoep?: Coep;
  } = {},
): (url: string, signal?: AbortSignal) => Promise<Uint8Array | undefined> {
  return async (url: string, signal?: AbortSignal): Promise<Uint8Array | undefined> => {
    try {
      const perUrl = context.requestFor?.(url);
      const policy = perUrl?.referrerPolicy ?? (
        typeof context.referrerPolicy === "function"
          ? context.referrerPolicy()
          : context.referrerPolicy);
      const res = await stack.request({
        url,
        ...(signal !== undefined ? { signal } : {}),
        ...(context.resourceTiming !== undefined ? { resourceTiming: context.resourceTiming } : {}),
        ...(context.initiatorType !== undefined ? { initiatorType: context.initiatorType } : {}),
        ...(context.initiator !== undefined ? { initiator: context.initiator } : {}),
        ...(context.referrer !== undefined ? { referrer: context.referrer } : {}),
        ...(context.opaqueInitiator === true ? { opaqueInitiator: true } : {}),
        ...(context.initiatorAddressSpace !== undefined ? { initiatorAddressSpace: context.initiatorAddressSpace } : {}),
        ...(policy !== undefined ? { referrerPolicy: policy } : {}),
        ...(context.allowRedirect !== undefined
          ? { allowRedirect: (target: string) => context.allowRedirect!(url, target) }
          : {}),
        ...(perUrl?.destination !== undefined || context.destination !== undefined
          ? { destination: perUrl?.destination ?? context.destination! }
          : {}),
        ...(perUrl?.mode !== undefined || context.mode !== undefined
          ? { mode: perUrl?.mode ?? context.mode! }
          : {}),
        ...(perUrl?.credentials !== undefined || context.credentials !== undefined
          ? { credentials: perUrl?.credentials ?? context.credentials! }
          : {}),
        ...(context.initiatorCoep !== undefined
          ? { initiatorCoep: context.initiatorCoep }
          : {}),
      });
      if (!res.ok || context.acceptResponse?.(url, res) === false) return undefined;
      return res.body;
    } catch {
      return undefined;
    }
  };
}


/** Default referrer policy when no meta/attribute overrides (RFC 0009). */
const DEFAULT_REFERRER_POLICY = "strict-origin-when-cross-origin";

/**
 * Referrer computation per Referrer-Policy. `refererFrom` is the URL that
 * caused the request (page/initiator URL, or the previous hop after a
 * redirect); `target` is the request URL. Returns the `Referer` value or null.
 * Downgrade = secure initiator → insecure target.
 */
export function computeReferer(policy: string, refererFrom: string | undefined, target: URL): string | null {
  if (refererFrom === undefined) return null;
  let from: URL;
  try {
    from = new URL(refererFrom);
  } catch {
    return null;
  }
  const p = policy.trim().toLowerCase();
  const sameOrigin = from.origin === target.origin;
  const downgrade = from.protocol === "https:" && target.protocol === "http:";
  // Never leak credentials/fragment in a Referer (spec strips them anyway).
  const full = (): string => {
    const u = new URL(from.href);
    u.username = "";
    u.password = "";
    u.hash = "";
    return u.href;
  };
  const origin = (): string => `${from.origin}/`;
  switch (p) {
    case "":
    case "strict-origin-when-cross-origin":
      if (downgrade) return null;
      return sameOrigin ? full() : origin();
    case "no-referrer":
      return null;
    case "no-referrer-when-downgrade":
      return downgrade ? null : full();
    case "origin":
      return origin();
    case "origin-when-cross-origin":
      return sameOrigin ? full() : origin();
    case "same-origin":
      return sameOrigin ? full() : null;
    case "strict-origin":
      return downgrade ? null : origin();
    case "unsafe-url":
      return full();
    default:
      return downgrade ? null : sameOrigin ? full() : origin();
  }
}

/** Whether a response is a redirect the stack should follow. */
function isRedirectStatus(status: number): boolean {
  return status === 301 || status === 302 || status === 303 || status === 307 || status === 308;
}

function httpProtocol(version: string): string {
  if (version === "2" || version === "3") return `h${version}`;
  return /^1\.\d$/.test(version) ? `http/${version}` : "";
}

function redirectTarget(location: string, current: URL): URL {
  const target = new URL(location, current);
  const inherited = current.href.indexOf("#");
  if (inherited !== -1 && !target.href.includes("#")) target.hash = current.href.slice(inherited);
  return target;
}

/** Method/body rewrite on redirect (Fetch spec + browser behavior). */
function redirectRewrite(
  status: number,
  method: string,
): { method: string; dropBody: boolean } {
  if (status === 303) {
    return method === "HEAD" ? { method, dropBody: false } : { method: "GET", dropBody: true };
  }
  if ((status === 301 || status === 302) && method === "POST") {
    return { method: "GET", dropBody: true };
  }
  return { method, dropBody: false };
}

const JAVASCRIPT_MIMES: ReadonlySet<string> = new Set([
  "application/javascript",
  "application/ecmascript",
  "application/x-javascript",
  "text/javascript",
  "text/ecmascript",
  "text/jscript",
]);

/**
 * `X-Content-Type-Options: nosniff` enforcement (Fetch §4.4 + WHATWG MIME
 * sniffing): stylesheets must be `text/css`, scripts a JavaScript MIME —
 * anything else is a network-level refusal, never a silent pass.
 */
function nosniffBlocks(destination: string | undefined, headers: Readonly<Record<string, string>>): boolean {
  const nosniff = headers["x-content-type-options"];
  if (nosniff === undefined || !nosniff.toLowerCase().includes("nosniff")) return false;
  const ct = (headers["content-type"] ?? "").split(";")[0]!.trim().toLowerCase();
  if (destination === "style") return ct !== "text/css";
  if (destination === "script") return !JAVASCRIPT_MIMES.has(ct);
  return false;
}

/** Fetch Metadata §4.3 Sec-Fetch-Site: the request initiator's relationship to the target. */
function secFetchSite(parsed: URL, baseUrl: string | undefined): string {
  if (baseUrl === undefined) return "none";
  try {
    const base = new URL(baseUrl);
    if (base.origin === parsed.origin) return "same-origin";
    // same-site = same registrable domain (Public Suffix List).
    return sameSiteHost(base.hostname, parsed.hostname) ? "same-site" : "cross-site";
  } catch {
    return "none";
  }
}

/**
 * `networkStackToBrowserFetch` (RFC 0019): the engine's REAL guest `fetch` —
 * the shared {@link makeFetchApi} facade over {@link NetworkStack.request}.
 *
 * Full init fidelity now reaches the wire: `method`, `headers` (any init
 * shape — tuples, record, Headers), `body` (string/BufferSource/FormData/
 * URLSearchParams), `mode`/`credentials`, `referrerPolicy`; `input` may be a
 * `Request` object. The response is a real guest `Response` instance —
 * `instanceof`, `clone()`, `bodyUsed`, `body` stream, enumerable `headers`
 * (XHR's `getAllResponseHeaders` reads them). `res.url` is the LAST hop —
 * the stack owns the redirect loop, so `redirected` is observable.
 *
 * Per-request `redirect`, `cache`, and `integrity` reach the stack: `error`
 * fails the fetch, `manual` returns the 3xx, cache modes bypass or force the
 * HTTP cache, and a non-empty integrity metadata must match the body.
 */
export function networkStackToBrowserFetch(
  stack: NetworkStack,
  baseUrl?: string,
  /** RFC 0031: the calling document's COEP — gates cross-origin fetches. */
  initiatorCoep?: Coep,
  defaultReferrerPolicy?: string,
  opaqueInitiator = false,
  initiatorAddressSpace?: AddressSpace,
  resourceTiming?: ResourceTimingSink,
  documentLoadSignal?: AbortSignal,
  suppressReferrer = false,
): (input: unknown, init?: unknown, initiatorType?: string) => Promise<{
  ok: boolean;
  status: number;
  url: string;
  headers: { get: (name: unknown) => string | null; has: (name: unknown) => boolean };
  text: () => Promise<string>;
  json: () => Promise<unknown>;
  arrayBuffer: () => Promise<ArrayBuffer>;
}> {
  const api = makeFetchApi(baseUrl ?? "https://localhost/");
  const makeFetch = (initiatorType: string) => api.makeFetch(async (req) => {
    const referrerPolicy = req.referrerPolicy || defaultReferrerPolicy;
    const netReq: NetworkRequest = {
      url: req.url.split("#", 1)[0] ?? req.url,
      ...(documentLoadSignal === undefined ? {} : { signal: documentLoadSignal }),
      method: req.method,
      headers: req.headers,
      ...(req.body !== undefined ? { body: req.body } : {}),
      destination: "empty",
      mode: req.mode,
      credentials: req.credentials,
      redirect: req.redirect,
      cache: req.cache,
      integrity: req.integrity,
      ...(resourceTiming !== undefined && initiatorType !== "worker" ? { resourceTiming, initiatorType } : {}),
      ...(opaqueInitiator ? { opaqueInitiator } : {}),
      ...(initiatorAddressSpace !== undefined ? { initiatorAddressSpace } : {}),
      ...(baseUrl !== undefined ? { initiator: baseUrl } : {}),
      ...(suppressReferrer ? { referrer: "" } : req.referrer !== "about:client" ? { referrer: req.referrer } : {}),
      ...(referrerPolicy !== undefined ? { referrerPolicy } : {}),
      ...(initiatorCoep !== undefined ? { initiatorCoep } : {}),
    };
    // SRI needs the whole body before script can observe it, so an integrity
    // check takes the buffered path even when a live stream is available.
    const checkIntegrity = (req.integrity ?? "").trim() !== "";
    // RFC 0040: streamed stacks resolve at headers — the guest Response's
    // `body` yields wire chunks as they land. Buffered-only stacks (or an
    // adapter that lacks requestStream) keep the old collect-then-serve path.
    const streamingStack =
      !checkIntegrity && typeof (stack as { requestStream?: unknown }).requestStream === "function"
        ? (stack as unknown as { requestStream(r: NetworkRequest): Promise<StreamingNetworkResponse> })
        : null;
    const filtered = (type: "opaque" | "opaqueredirect", url = "") => ({
      status: 0, url, headers: {}, body: new Uint8Array(), redirected: false, type,
    });
    const responseType = (res: { readonly url: string; readonly crossOrigin?: boolean }): "basic" | "cors" | "opaque" => {
      const foreign = res.crossOrigin ?? (opaqueInitiator ||
        (baseUrl !== undefined && new URL(res.url || req.url).origin !== new URL(baseUrl).origin));
      if (foreign && req.mode === "no-cors") return "opaque";
      if (foreign && req.mode === "cors") return "cors";
      return "basic";
    };
    if (streamingStack !== null) {
      const sres = await streamingStack.requestStream(netReq);
      const type = responseType(sres);
      const isManual = req.redirect === "manual" && isRedirectStatus(sres.status);
      if (type === "opaque" || isManual) {
        void (async () => {
          const reader = sres.bodyStream[Symbol.asyncIterator]();
          let next = await reader.next();
          while (!next.done) next = await reader.next();
        })().catch(() => undefined);
        return isManual ? filtered("opaqueredirect", sres.url) : filtered("opaque");
      }
      // Bridge the wire AsyncIterable into the guest channel stream. A
      // cancelled channel stops the pump, which terminates the wire read
      // (for-await return → transport cancel) instead of draining a body
      // nobody will consume.
      const ch = makeChannelStream();
      ch.onCancel(() => sres.cancel?.());
      // Fetch §4.7.4: abort propagates to the wire — cancel kills the curl
      // child / undici body so the socket is released, not just the promise.
      // Consumers of the partial body reject AbortError, matching Fetch's
      // "abort the fetch" on the response body stream.
      const sig = req.signal as
        | { aborted?: boolean; addEventListener?: (t: string, fn: () => void) => void }
        | null
        | undefined;
      const abortNow = (): void => {
        sres.cancel?.();
        ch.error(new DOMException("The operation was aborted.", "AbortError"));
      };
      if (sig?.aborted === true) {
        abortNow();
      } else {
        sig?.addEventListener?.("abort", abortNow);
      }
      // Pump wire bytes into the guest channel. `ch.closed` short-circuits
      // the loop on consumer cancellation; the for-await return then runs
      // the transport's own cleanup (curl kill / undici body cancel).
      void (async (): Promise<void> => {
        try {
          for await (const chunk of sres.bodyStream) {
            if (ch.closed) return;
            ch.push(chunk);
          }
          ch.close();
        } catch (e) {
          if (!ch.closed) ch.error(e);
        }
      })();
      return {
        status: sres.status,
        url: sres.url,
        headers: type === "cors" ? filterCorsResponseHeaders(sres.headers, req.credentials === "include") : sres.headers,
        body: new Uint8Array(),
        bodyStream: ch,
        redirected: sres.url !== req.url,
        type,
      };
    }
    const res = await stack.request(netReq);
    const type = responseType(res);
    const isManual = req.redirect === "manual" && isRedirectStatus(res.status);
    if (checkIntegrity && (type === "opaque" || isManual || !integrityMatches(res.body, req.integrity))) {
      throw new Error("network:integrity: response body failed the request integrity check");
    }
    if (isManual) return filtered("opaqueredirect", res.url);
    if (type === "opaque") return filtered("opaque");
    return {
      status: res.status,
      url: res.url,
      headers: type === "cors" ? filterCorsResponseHeaders(res.headers, req.credentials === "include") : res.headers,
      body: res.body,
      redirected: res.url !== req.url,
      type,
    };
  }, opaqueInitiator);
  const fetch = makeFetch("fetch");
  const xhr = resourceTiming === undefined ? fetch : makeFetch("xmlhttprequest");
  const worker = resourceTiming === undefined ? fetch : makeFetch("worker");
  return (input, init, initiatorType) => {
    if (initiatorType === "xmlhttprequest") return xhr(input, init);
    if (initiatorType === "worker") return worker(input, init);
    return fetch(input, init);
  };
}

interface LiveHead {
  readonly addressSpace: AddressSpace;
  readonly url: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly setCookies: readonly string[];
  readonly nextHopProtocol?: string;
  readonly fromPush?: true;
  readonly receivedAt?: number;
  readonly transport?: string;
  readonly threadId?: number;
  readonly chunks: AsyncIterable<Uint8Array>;
  readonly cancel: () => void;
}

export async function openCurlStream(timeoutMs: number, userAgent: string, strict: boolean, parsed: URL, method: string,
  headers: Record<string, string>, body: Uint8Array | undefined, peer: NetworkPeer, http3Port?: number,
  signal?: AbortSignal, onEarlyHints?: (headers: Readonly<Record<string, string>>) => void): Promise<LiveHead | null> {
  signal?.throwIfAborted();
  const dir = mkdtempSync(join(tmpdir(), "be-net-stream-"));
  const headerPath = join(dir, "headers.txt");
  const bodyInPath = join(dir, "body-in.bin");
  const args: string[] = [
    "-sS",
    "-N",
    "--globoff",
    "--compressed",
    // Never let a proxy CONNECT block satisfy the header poll below.
    "--suppress-connect-headers",
    "-D",
    headerPath,
    "-o",
    "-",
    "--max-time",
    String(Math.max(1, Math.ceil(timeoutMs / 1000))),
    "-X",
    method,
    "-A",
    userAgent,
  ];
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === "user-agent") continue;
    args.push("-H", `${key}: ${value}`);
  }
  if (body !== undefined && body.byteLength > 0) {
    writeFileSync(bodyInPath, body);
    args.push("--data-binary", `@${bodyInPath}`);
  }
  args.push(parsed.href);
  const connection = http3Port === undefined ? curlPeerArgs(parsed, peer) : [
    "--http3-only", "--connect-timeout", String(Math.min(2, timeoutMs / 1000)), "--noproxy", "*",
    ...curlPeerArgs(parsed, peer, http3Port),
    ...(String(http3Port) === (parsed.port || "443") ? [] : ["--connect-to", `${parsed.hostname}:${parsed.port || "443"}:${parsed.hostname}:${http3Port}`]),
  ];
  let watcher: FSWatcher | undefined;
  let wake: (() => void) | undefined;
  const notify = (): void => wake?.();
  try {
    watcher = watch(dir, { persistent: false }, notify);
    watcher.on("error", () => {
      watcher?.close();
      watcher = undefined;
      notify();
    });
  } catch {
    watcher = undefined;
  }
  const proc = spawn("curl", curlTransportArgs([...connection, ...args]), { stdio: ["ignore", "pipe", "pipe"], signal });
  const output = proc.stdout.pipe(new PassThrough({ highWaterMark: 64 * 1024 }));
  const cleanup = (): void => {
    watcher?.close();
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Guest/page code may throw here; swallowed by design.
    }
  };
  const deadline = Date.now() + timeoutMs;
  const state: { closed: boolean; cancelled: boolean; error: Error | null; exitCode: number | null } = {
    closed: false,
    cancelled: false,
    error: null,
    exitCode: null,
  };
  let diagnostic = "";
  proc.stderr.on("data", (chunk: Buffer) => {
    if (diagnostic.length < 2_048) diagnostic += chunk.toString("utf8").slice(0, 2_048 - diagnostic.length);
  });
  proc.stdout.on("error", (e) => {
    state.error = e;
    output.destroy(e);
  });
  output.on("error", (e) => {
    state.error = e;
  });
  proc.on("error", (e) => {
    state.error = e;
    notify();
  });
  const exited = new Promise<void>((resolve) => {
    proc.once("close", (code, signal) => {
      state.closed = true;
      state.exitCode = code;
      notify();
      if (code !== 0) state.error ??= new Error(`network:curl exited ${String(code ?? signal)} mid-body for ${parsed.href}`);
      resolve();
    });
  });
  let blockLines: string[];
  let status: number;
  let protocol = "";
  let observedHints = false;
  let fallbackMs = 4;
  for (;;) {
    let rawHeaders = "";
    try {
      rawHeaders = readFileSync(headerPath, "utf8");
    } catch {
      rawHeaders = "";
    }
    if (/\r?\n\r?\n$/.test(rawHeaders)) {
      const blocks = responseBlocks(rawHeaders);
      if (onEarlyHints !== undefined && !observedHints) {
        const hint = blocks.find(block => /^HTTP\/[23](?:\.0)?\s+103(?:\s|$)/.test(block));
        if (hint !== undefined) {
          observedHints = true;
          onEarlyHints(curlResponseHeaders(hint.split(/\r?\n/).slice(1)).outHeaders);
        }
      }
      blockLines = (blocks.at(-1) ?? "").split(/\r?\n/);
      const statusMatch = /^HTTP\/(\d(?:\.\d)?)\s+(\d{3})/.exec(blockLines[0] ?? "");
      protocol = httpProtocol(statusMatch?.[1] ?? "");
      status = Number(statusMatch?.[2] ?? 0);
      if (status >= 200 || status === 101) break;
    }
    if (signal?.aborted || state.closed || state.error !== null || Date.now() > deadline) {
      if (!state.closed) proc.kill();
      proc.stdout.destroy();
      output.destroy();
      cleanup();
      signal?.throwIfAborted();
      const reason = curlCertificateReason(state.exitCode, diagnostic);
      if (reason !== undefined) {
        throw new NetworkCertificateError(parsed.href, reason, strict);
      }
      if (!["GET", "HEAD", "OPTIONS"].includes(method)) throw new Error("Network request failed before response headers");
      return null;
    }
    await new Promise<void>(resolve => {
      const timer = setTimeout(() => wake?.(), Math.min(watcher ? 125 : fallbackMs, Math.max(1, deadline - Date.now())));
      fallbackMs = Math.min(40, fallbackMs * 2);
      wake = () => {
        clearTimeout(timer);
        wake = undefined;
        resolve();
      };
    });
  }
  watcher?.close();
  const { outHeaders, setCookies } = curlResponseHeaders(blockLines.slice(1));
  const receivedAt = statSync(headerPath, { throwIfNoEntry: false })?.mtimeMs;
  const cancel = (): void => {
    if (state.cancelled) return;
    state.cancelled = true;
    if (!state.closed) proc.kill();
    proc.stdout.destroy();
    output.destroy();
    cleanup();
  };
  const chunks = (async function* (): AsyncGenerator<Uint8Array> {
    try {
      for await (const chunk of output as AsyncIterable<Buffer>) {
        if (state.cancelled) return;
        yield new Uint8Array(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      }
      await exited;
      if (!state.cancelled && state.error !== null) throw state.error;
    } catch (error) {
      if (!state.cancelled) throw error;
    } finally {
      cancel();
    }
  })();
  return {
    addressSpace: peer.addressSpace,
    url: parsed.href,
    status,
    nextHopProtocol: protocol,
    transport: http3Port === undefined ? "curl" : "curl-http3",
    ...(receivedAt !== undefined ? { receivedAt } : {}),
    headers: outHeaders,
    setCookies,
    chunks,
    cancel,
  };
}
