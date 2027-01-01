/**
 * The shared HTTP cache (RFC 0009; RFC 9111 semantics). In-memory, per
 * network-stack instance — a real browser cache slice: freshness lifetimes,
 * validator revalidation (ETag/Last-Modified → conditional requests → 304
 * body reuse), `no-store`/`no-cache`, `Vary` keying, and heuristic freshness
 * (10% of Date−Last-Modified) when a response carries no explicit directive.
 */

import type { NetworkRequest, NetworkResponse } from "./network.js";
import type { AddressSpace } from "./private-network.js";
import { createHash } from "node:crypto";

export interface CacheEntry {
  readonly url: string;
  readonly responseUrl: string;
  readonly addressSpace?: AddressSpace;
  readonly status: number;
  /** Response headers (lowercased names), minus per-request `Set-Cookie`. */
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
  /** Wall-clock ms when the response completed (freshness baseline). */
  readonly storedAt: number;
  readonly varyKey: readonly string[];
  /** `Vary` field names this entry keys on. */
  readonly varyFields: readonly string[];
}

export type LookupResult =
  | { readonly kind: "fresh"; readonly entry: CacheEntry }
  | { readonly kind: "revalidate"; readonly entry: CacheEntry }
  | { readonly kind: "miss" };

function parseCacheControl(header: string | undefined): Map<string, string | true> {
  const out = new Map<string, string | true>();
  if (header === undefined) return out;
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq === -1) {
      const k = part.trim().toLowerCase();
      if (k !== "") out.set(k, true);
    } else {
      const k = part.slice(0, eq).trim().toLowerCase();
      const v = part.slice(eq + 1).trim().replace(/^"|"$/g, "");
      if (k !== "") out.set(k, v);
    }
  }
  return out;
}

/** `httpDate` → ms epoch, or NaN when unparseable. */
function parseHttpDate(value: string | undefined): number {
  if (value === undefined) return Number.NaN;
  const t = Date.parse(value);
  return Number.isNaN(t) ? Number.NaN : t;
}

/** The set of methods a cache may serve/store (safe + reusable by spec). */
const CACHEABLE_METHODS: ReadonlySet<string> = new Set(["GET", "HEAD"]);
const STORABLE_STATUS: ReadonlySet<number> = new Set([200, 203, 204, 301, 308, 404, 410]);

function isRangeRequest(req: NetworkRequest): boolean {
  return Object.keys(req.headers ?? {}).some((name) => name.toLowerCase() === "range");
}

/**
 * Credential partition for the cache key. The HTTP spec keys entries by URL +
 * `Vary`; a browser additionally must not let one credential context read a
 * response stored by another. The credentials mode and a digest of the
 * `Authorization` header are part of the key (the header is hashed so the
 * map never retains the secret in a diagnostic dump).
 */
function partitionKey(url: string, req: NetworkRequest): string {
  const credentials = req.credentials ?? "same-origin";
  const method = (req.method ?? "GET").toUpperCase();
  const auth = varyValue(req, "authorization");
  const cookies = varyValue(req, "cookie");
  const origin = req.initiator && URL.canParse(req.initiator) ? new URL(req.initiator).origin : "";
  return [method, origin, credentials, auth, cookies, url].join("\0");
}

export class HttpCache {
  readonly #entries = new Map<string, CacheEntry[]>();
  readonly #usage = new Map<CacheEntry, string>();
  #bytes = 0;
  #background = false;

  get #byteLimit(): number {
    return this.#background ? Math.min(this.maxBytes, 4 * 1024 * 1024) : this.maxBytes;
  }

  get #entryLimit(): number {
    return this.#background ? Math.min(this.maxEntries, 96) : this.maxEntries;
  }

  setBackground(background: boolean): void {
    this.#background = background;
    this.#makeRoom(0, 0);
  }

  constructor(readonly maxBytes = 32 * 1024 * 1024, readonly maxEntries = 512) {}

  get size(): number {
    return this.#usage.size;
  }

  get byteLength(): number {
    return this.#bytes;
  }

  clear(): void {
    this.#entries.clear();
    this.#usage.clear();
    this.#bytes = 0;
  }

  #remove(entry: CacheEntry): void {
    const key = this.#usage.get(entry);
    if (key === undefined) return;
    this.#usage.delete(entry);
    this.#bytes -= entry.body.byteLength;
    const list = this.#entries.get(key)!;
    list.splice(list.indexOf(entry), 1);
    if (!list.length) this.#entries.delete(key);
  }

  invalidate(url: string): void {
    for (const entry of this.#usage.keys()) if (entry.url === url) this.#remove(entry);
  }

  #makeRoom(bytes: number, count: number): void {
    while (this.#usage.size + count > this.#entryLimit || this.#bytes + bytes > this.#byteLimit) {
      const oldest = this.#usage.keys().next().value;
      if (!oldest) break;
      this.#remove(oldest);
    }
  }

  #put(key: string, entry: CacheEntry): void {
    if (entry.body.byteLength > this.#byteLimit || this.#entryLimit < 1) return;
    this.#makeRoom(entry.body.byteLength, 1);
    const list = this.#entries.get(key);
    if (list) list.unshift(entry);
    else this.#entries.set(key, [entry]);
    this.#usage.set(entry, key);
    this.#bytes += entry.body.byteLength;
  }

  /**
   * Look up `req` in the cache. `fresh` ⇒ serve without hitting the network;
   * `revalidate` ⇒ the caller must make a conditional request (attach the
   * validators from {@link HttpCache.revalidationHeaders}) and call
   * {@link HttpCache.revalidated} on a 304.
   */
  lookup(url: string, req: NetworkRequest): LookupResult {
    const method = (req.method ?? "GET").toUpperCase();
    if (req.opaqueInitiator || req.cache === "no-store" || !CACHEABLE_METHODS.has(method) || isRangeRequest(req)) return { kind: "miss" };
    const key = partitionKey(url, req);
    const list = this.#entries.get(key);
    if (list === undefined || list.length === 0) return { kind: "miss" };
    const entry = list.find((e) => varyMatches(e, req));
    if (entry === undefined) return { kind: "miss" };
    this.#usage.delete(entry);
    this.#usage.set(entry, key);
    // A request `Cache-Control: no-cache` forces revalidation regardless.
    const reqCc = parseCacheControl(req.headers?.["cache-control"]);
    if (reqCc.has("no-cache") || reqCc.has("no-store")) {
      return reqCc.has("no-store") ? { kind: "miss" } : { kind: "revalidate", entry };
    }
    return this.#isFresh(entry) ? { kind: "fresh", entry } : { kind: "revalidate", entry };
  }

  /**
   * Store a response under `url` if the response is cacheable. `no-store`
   * (either direction) and `Vary: *` never cache; non-storable statuses drop.
   */
  store(url: string, req: NetworkRequest, res: NetworkResponse): void {
    const method = (req.method ?? "GET").toUpperCase();
    if (req.opaqueInitiator || !CACHEABLE_METHODS.has(method) || isRangeRequest(req) || req.cache === "no-store") return;
    const key = partitionKey(url, req);
    const matching = this.#entries.get(key)?.filter(entry => varyMatches(entry, req));
    if (matching) for (const entry of matching) this.#remove(entry);
    if (!STORABLE_STATUS.has(res.status) || res.body.byteLength > this.#byteLimit) return;
    const cc = parseCacheControl(res.headers["cache-control"]);
    const reqCc = parseCacheControl(req.headers?.["cache-control"]);
    if (cc.has("no-store") || reqCc.has("no-store") || req.cache === "no-store") return;
    const varyHeader = res.headers["vary"];
    const varyFields =
      varyHeader === undefined
        ? []
        : varyHeader.split(",").map((v) => v.trim().toLowerCase()).filter((v) => v !== "");
    if (varyFields.includes("*")) return;
    const varyKey = varyFields.map((field) => varyValue(req, field));
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(res.headers)) {
      if (/^set-cookie2?$/i.test(k)) continue; // set-cookie is state, not representation
      headers[k] = v;
    }
    const entry: CacheEntry = {
      url,
      responseUrl: res.url || url,
      ...(res.addressSpace !== undefined ? { addressSpace: res.addressSpace } : {}),
      status: res.status,
      headers,
      body: res.body.buffer.byteLength > res.body.byteLength * 2 ? new Uint8Array(res.body) : res.body,
      storedAt: Date.now(),
      varyKey,
      varyFields,
    };
    this.#put(key, entry);
  }

  /** Conditional request headers for a stale entry. */
  revalidationHeaders(entry: CacheEntry): Record<string, string> {
    const headers: Record<string, string> = {};
    const etag = entry.headers["etag"];
    const lastMod = entry.headers["last-modified"];
    if (etag !== undefined) headers["if-none-match"] = etag;
    if (lastMod !== undefined) headers["if-modified-since"] = lastMod;
    return headers;
  }

  /**
   * A 304 to a conditional request refreshes the stored headers (RFC 9111
   * §4.3.4) and returns the response the caller should serve: stored body,
   * merged headers, status 200.
   */
  revalidated(url: string, req: NetworkRequest, res304: NetworkResponse, source?: CacheEntry): NetworkResponse | null {
    const key = partitionKey(url, req);
    const prior = source ?? this.#entries.get(key)?.find(e => varyMatches(e, req));
    if (!prior) return null;
    const merged = { ...prior.headers };
    for (const [k, v] of Object.entries(res304.headers)) {
      if (/^set-cookie2?$/i.test(k)) continue;
      merged[k] = v;
    }
    const varyFields = (merged["vary"] ?? "").split(",").map(v => v.trim().toLowerCase()).filter(Boolean);
    const refreshed: CacheEntry = {
      ...prior, headers: merged, storedAt: Date.now(), varyFields, varyKey: varyFields.map(field => varyValue(req, field)),
      ...(res304.addressSpace !== undefined ? { addressSpace: res304.addressSpace } : {}),
    };
    if (this.#usage.get(prior) === key) {
      this.#remove(prior);
      if (!varyFields.includes("*") && !parseCacheControl(merged["cache-control"]).has("no-store")) this.#put(key, refreshed);
    }
    return this.toResponse(refreshed);
  }

  /** Rebuild the served response for a fresh hit. */
  toResponse(entry: CacheEntry): NetworkResponse {
    const prior = Number(entry.headers["age"] ?? 0);
    const resident = Math.max(0, Math.floor((Date.now() - entry.storedAt) / 1000));
    const headers = { ...entry.headers, age: String(prior + resident) };
    return {
      url: entry.responseUrl, status: entry.status, ok: entry.status >= 200 && entry.status < 300, headers, body: entry.body,
      ...(entry.addressSpace !== undefined ? { addressSpace: entry.addressSpace } : {}),
    };
  }

  #isFresh(entry: CacheEntry): boolean {
    const cc = parseCacheControl(entry.headers["cache-control"]);
    // `no-cache`/`must-revalidate` ⇒ always revalidate when stale (and our
    // entries age, so this effectively means always revalidate once stale).
    if (cc.has("no-cache")) return false;
    const now = Date.now();
    let lifetime = Number.NaN;
    const maxAge = cc.get("max-age");
    if (typeof maxAge === "string") lifetime = Number(maxAge) * 1000;
    else {
      const exp = parseHttpDate(entry.headers["expires"]);
      const date = parseHttpDate(entry.headers["date"]);
      if (!Number.isNaN(exp)) {
        lifetime = exp - (Number.isNaN(date) ? entry.storedAt : date);
      } else {
        const lastMod = parseHttpDate(entry.headers["last-modified"]);
        if (!Number.isNaN(lastMod) && !Number.isNaN(date)) {
          lifetime = Math.max(0, (date - lastMod) * 0.1);
        }
      }
    }
    if (Number.isNaN(lifetime) || lifetime <= 0) return false;
    // Apparent age: now − Date header, corrected by resident time (§4.2.3).
    const date = parseHttpDate(entry.headers["date"]);
    const apparent = Number.isNaN(date) ? 0 : Math.max(0, entry.storedAt - date);
    const age = Math.max(apparent, Number(entry.headers["age"] ?? 0) * 1000) + now - entry.storedAt;
    return age < lifetime;
  }
}

function varyValue(req: NetworkRequest, field: string): string {
  const headers = req.headers;
  if (headers === undefined) return "";
  const key = Object.hasOwn(headers, field) ? field : Object.keys(headers).find(name => name.toLowerCase() === field);
  const value = key === undefined ? undefined : headers[key];
  return value === undefined ? "" : createHash("sha256").update(value.trim()).digest("base64");
}

function varyMatches(entry: CacheEntry, req: NetworkRequest): boolean {
  return entry.varyFields.every((field, index) => entry.varyKey[index] === varyValue(req, field));
}
