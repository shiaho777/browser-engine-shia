/**
 * HSTS + baseline mixed content (RFC 0029) — `Strict-Transport-Security`
 * parsing/storage and the Mixed Content Level 2 block/upgrade decision.
 * Pure policy: the network stack consults this before the wire and
 * observes STS headers on live HTTPS responses.
 *
 */

import { isIP } from "node:net";
import { domainToASCII } from "node:url";
import { preloadIncludesSubdomains } from "./hsts-preload.js";

interface HstsEntry {
  readonly expiresAt: number;
  readonly includeSubDomains: boolean;
}

export interface HstsChange {
  readonly host: string;
  readonly entry: HstsEntry | null;
}

function hstsHostname(host: string): string {
  const name = domainToASCII(host.replace(/\.$/, "")).toLowerCase();
  return name.startsWith("[") || isIP(name) !== 0 ? "" : name;
}

/**
 * Per-origin HSTS policy store (RFC 6797 §6.1). `max-age=0` deletes;
 * entries over insecure transports are ignored by the caller (the stack
 * only observes HTTPS hops).
 */
export class HstsStore {
  readonly #entries = new Map<string, HstsEntry | null>();

  constructor(private readonly changed?: (change: HstsChange) => void) {}

  applyChange({ host, entry }: HstsChange, now = Date.now()): void {
    if (typeof host !== "string" || !host || host !== hstsHostname(host)) return;
    if (entry !== null && (!entry || !Number.isFinite(entry.expiresAt) || typeof entry.includeSubDomains !== "boolean")) return;
    if (entry && entry.expiresAt > now) this.#entries.set(host, entry);
    else if (preloadIncludesSubdomains(host, now) !== undefined) this.#entries.set(host, null);
    else this.#entries.delete(host);
  }

  snapshot(now = Date.now()): HstsChange[] {
    const entries: HstsChange[] = [];
    for (const [host, entry] of this.#entries) {
      if (entry && entry.expiresAt > now) entries.push({ host, entry });
      else if (preloadIncludesSubdomains(host, now) !== undefined) entries.push({ host, entry: null });
      else this.#entries.delete(host);
    }
    return entries;
  }

  /** Record a `Strict-Transport-Security` header value for `host`. */
  observe(host: string, header: string | undefined, now: number = Date.now()): void {
    if (header === undefined) return;
    const h = hstsHostname(host);
    if (h === "") return;
    let maxAge = 0;
    let includeSubDomains = false;
    let valid = false;
    for (const part of header.split(";")) {
      const eq = part.indexOf("=");
      const name = (eq === -1 ? part : part.slice(0, eq)).trim().toLowerCase();
      const value = eq === -1 ? "" : part.slice(eq + 1).trim().replace(/^"|"$/g, "");
      // First directive wins for duplicates (RFC 6797 §6.1) — only the
      // FIRST max-age seen is authoritative.
      if (name === "max-age") {
        const n = Number(value);
        if (!valid && /^\d+$/.test(value) && Number.isFinite(n)) {
          maxAge = n;
          valid = true;
        }
      } else if (name === "includesubdomains") {
        includeSubDomains = true;
      }
    }
    if (!valid) return;
    const entry = maxAge === 0 ? null : { expiresAt: Math.min(now + maxAge * 1000, Number.MAX_SAFE_INTEGER), includeSubDomains };
    const change = { host: h, entry };
    this.applyChange(change, now);
    this.changed?.(change);
  }

  /** Whether an http:// request to `host` must upgrade to https:. */
  shouldUpgrade(host: string, now: number = Date.now()): boolean {
    const lower = hstsHostname(host);
    if (lower === "") return false;
    let h = lower;
    for (;;) {
      const entry = this.#entries.get(h);
      if (entry === undefined) {
        const preload = preloadIncludesSubdomains(h, now);
        if (preload !== undefined && (h === lower || preload)) return true;
      } else if (entry !== null) {
        if (now < entry.expiresAt) {
          // Exact-host hits always apply; an ancestor entry only covers when
          // it declared includeSubDomains — and a non-ISD ancestor does NOT
          // stop the walk (a higher ISD ancestor can still cover).
          if (h === lower || entry.includeSubDomains) return true;
        } else {
          if (preloadIncludesSubdomains(h, now) === undefined) this.#entries.delete(h);
          else this.#entries.set(h, null);
        }
      }
      const dot = h.indexOf(".");
      if (dot === -1) return false;
      h = h.slice(dot + 1);
    }
  }

  upgrade(url: URL): void {
    if ((url.protocol === "http:" || url.protocol === "ws:") && this.shouldUpgrade(url.hostname)) {
      url.protocol = url.protocol === "http:" ? "https:" : "wss:";
    }
  }

  upgradeUrl(url: string): string {
    if (!/^(?:http|ws):/i.test(url) || !URL.canParse(url)) return url;
    const target = new URL(url);
    this.upgrade(target);
    return target.href;
  }

  /** Serialisable state for host-level persistence (explicit opt-in). */
  serialize(now: number = Date.now()): Record<string, { maxAgeSeconds: number; includeSubDomains: boolean }> {
    const out = Object.create(null) as Record<string, { maxAgeSeconds: number; includeSubDomains: boolean }>;
    for (const [host, entry] of this.#entries) {
      const remaining = entry === null ? 0 : Math.ceil((entry.expiresAt - now) / 1000);
      if (entry !== null && remaining > 0) {
        out[host] = { maxAgeSeconds: remaining, includeSubDomains: entry.includeSubDomains };
      } else if (preloadIncludesSubdomains(host, now) !== undefined) {
        out[host] = { maxAgeSeconds: 0, includeSubDomains: false };
      }
    }
    return out;
  }

  /** Restore a {@link serialize} payload (host-opt-in persistence). */
  restore(data: Record<string, { maxAgeSeconds: number; includeSubDomains: boolean }>, now: number = Date.now()): void {
    for (const [host, entry] of Object.entries(data)) {
      const name = hstsHostname(host);
      if (name === "" || entry === null || !Number.isFinite(entry.maxAgeSeconds)) continue;
      if (entry.maxAgeSeconds > 0) {
        this.#entries.set(name, {
          expiresAt: now + entry.maxAgeSeconds * 1000,
          includeSubDomains: entry.includeSubDomains === true,
        });
      } else if (entry.maxAgeSeconds === 0 && preloadIncludesSubdomains(name, now) !== undefined) {
        this.#entries.set(name, null);
      }
    }
  }
}

/** Destinations Mixed Content Level 2 blocks outright ("blockable" content). */
const BLOCKABLE_DESTINATIONS: ReadonlySet<string> = new Set([
  "script", "style", "font", "iframe", "object", "embed", "manifest",
  "worker", "sharedworker", "serviceworker", "track", "xslt", "audioworklet",
  // fetch()/XHR/EventSource/beacon land on the empty destination.
  "empty",
]);

/** Passive content modern browsers UPGRADE a posteriori instead of blocking. */
const UPGRADABLE_DESTINATIONS: ReadonlySet<string> = new Set([
  "image", "audio", "video",
]);

/**
 * Whether a URL describes a potentially trustworthy context (Secure
 * Contexts §3.2 — https, wss, localhost/loopback, file:).
 */
export function isPotentiallyTrustworthyUrl(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === "https:" || u.protocol === "wss:" || u.protocol === "file:") return true;
    if (u.protocol === "http:" || u.protocol === "ws:") {
      const host = u.hostname.toLowerCase().replace(/\.$/, "");
      return host === "localhost" || host.endsWith(".localhost") || /^127\.\d+\.\d+\.\d+$/.test(host) || host === "[::1]";
    }
    return false;
  } catch {
    return false;
  }
}

export type MixedContentVerdict =
  | { readonly action: "allow" }
  | { readonly action: "upgrade"; readonly url: string }
  | { readonly action: "block"; readonly reason: string };

export function isEmbeddedDestination(destination: string | undefined): boolean {
  return destination === "iframe" || destination === "object" || destination === "embed";
}

/**
 * Mixed Content Level 2 for a SUBRESOURCE request issued from a secure
 * context. `initiator` is the requesting page; `destination` the Fetch
 * destination; `mode` distinguishes navigations (exempt) from subresource
 * fetch. HSTS has already been applied by the caller — a still-http target
 * is genuinely insecure.
 */
export function mixedContentVerdict(
  targetUrl: string,
  initiator: string | undefined,
  destination: string | undefined,
  mode: string | undefined,
): MixedContentVerdict {
  // Only http: targets of secure-context initiators are mixed content;
  // navigations (top-level) are exempt — framing subloads use dest iframe.
  if (initiator === undefined || !isPotentiallyTrustworthyUrl(initiator)) {
    return { action: "allow" };
  }
  let target: URL;
  try {
    target = new URL(targetUrl);
  } catch {
    return { action: "allow" };
  }
  // Only INSECURE http targets count — a loopback/localhost http URL is
  // itself potentially trustworthy (Secure Contexts §3.2), not mixed.
  if (target.protocol !== "http:" || isPotentiallyTrustworthyUrl(targetUrl)) {
    return { action: "allow" };
  }
  if (mode === "navigate" && !isEmbeddedDestination(destination)) return { action: "allow" };
  const dest = destination ?? "empty";
  if (BLOCKABLE_DESTINATIONS.has(dest)) {
    return {
      action: "block",
      reason: `mixed-content:block: ${dest} request to insecure ${targetUrl} from secure ${initiator}`,
    };
  }
  if (UPGRADABLE_DESTINATIONS.has(dest)) {
    const upgraded = new URL(targetUrl);
    upgraded.protocol = "https:";
    return { action: "upgrade", url: upgraded.href };
  }
  return { action: "allow" };
}
