import { isIP } from "node:net";
import { isPublicSuffix, sameSiteHost } from "./psl.js";

export interface StoredCookie {
  readonly name: string;
  readonly value: string;
  readonly domain: string;
  readonly path: string;
  readonly secure: boolean;
  readonly httpOnly: boolean;
  readonly expires: number | null;
  /**
   * RFC 6265 §5.3: a Set-Cookie WITHOUT a `Domain` attribute is host-only —
   * it must NOT match subdomains. A `Domain=` attribute opts into suffix
   * matching (the leading dot is ignored by spec since 2011).
   */
  readonly hostOnly: boolean;
  /**
   * SameSite enforcement tier. "lax" is the modern default (Chrome 80+);
   * "none" requires `Secure` per spec — a non-Secure `None` is treated as
   * `lax`. Unknown values fall back to `lax`.
   */
  readonly sameSite: "lax" | "strict" | "none";
}

/**
 * The initiator context for a cookie send decision. `initiator` is the URL of
 * the page/frame that caused the request; `topLevelNavigate` marks the
 * document navigation case (SameSite=Lax allows top-level cross-site GETs).
 */
export interface CookieSendContext {
  /** URL of the initiating page/frame. Absent ⇒ same-site assumed (legacy). */
  readonly initiator?: string | undefined;
  /** True when this request is a top-level navigation (mode "navigate"). */
  readonly topLevelNavigate?: boolean;
}

function defaultPath(pathname: string): string {
  if (!pathname || pathname === "/") return "/";
  const idx = pathname.lastIndexOf("/");
  if (idx <= 0) return "/";
  return pathname.slice(0, idx);
}

function domainMatches(cookie: StoredCookie, host: string): boolean {
  const cd = cookie.domain.toLowerCase();
  const h = host.toLowerCase();
  if (h === cd) return true;
  // Host-only cookies never suffix-match; Domain cookies do.
  return !cookie.hostOnly && h.endsWith("." + cd);
}

function pathMatches(cookiePath: string, pathname: string): boolean {
  if (cookiePath === "/") return true;
  if (pathname === cookiePath) return true;
  if (!pathname.startsWith(cookiePath)) return false;
  if (cookiePath.endsWith("/")) return true;
  return pathname.charAt(cookiePath.length) === "/";
}

/**
 * Same-site test per the cookies spec's registrable-domain notion: same origin
 * is same-site; otherwise the PUBLIC SUFFIX LIST supplies the eTLD so
 * `a.example.co.uk` and `b.example.co.uk` match while `a.github.io` and
 * `b.github.io` do not.
 */
function sameSiteAs(requestHost: string, initiatorHost: string): boolean {
  return sameSiteHost(requestHost, initiatorHost);
}

export function validStoredCookie(c: StoredCookie): boolean {
  if (!c || (c.expires !== null && !Number.isFinite(c.expires)) ||
    typeof c.domain !== "string" || !c.domain || !URL.canParse("https://" + c.domain) ||
    new URL("https://" + c.domain).hostname !== c.domain || (!c.hostOnly && isPublicSuffix(c.domain)) ||
    typeof c.hostOnly !== "boolean" || typeof c.httpOnly !== "boolean" || typeof c.secure !== "boolean" ||
    !["lax", "strict", "none"].includes(c.sameSite) || (c.sameSite === "none" && !c.secure) ||
    typeof c.name !== "string" || !c.name || c.name.includes("=") ||
    typeof c.value !== "string" || typeof c.path !== "string" || !c.path.startsWith("/") ||
    /[;\r\n\0]/.test(c.name + c.value + c.path)) return false;
  if (Buffer.byteLength(c.name + c.value) > 4096 || !validPrefix(c.name, c.secure, c.hostOnly, c.path === "/", c.httpOnly)) return false;
  return c.domain.length <= 253 && c.path.length <= 8192;
}

export function cookieMatchesOrigin(cookie: StoredCookie, url: URL): boolean {
  return (url.protocol === "https:" || (!cookie.secure && url.protocol === "http:")) &&
    domainMatches(cookie, url.hostname);
}

export class CookieJar {
  readonly #cookies: StoredCookie[] = [];

  readonly #subscriptions = new Map<string, Promise<void> | null>();
  readonly #observers = new Set<(cookie: StoredCookie) => void>();

  constructor(private readonly onChange?: (cookie: StoredCookie) => void,
    private readonly subscribe?: (origin: string) => Promise<readonly StoredCookie[]>) {}

  prepare(url: URL): Promise<void> | undefined {
    if (!this.subscribe || (url.protocol !== "https:" && url.protocol !== "http:")) return;
    const origin = url.origin;
    const existing = this.#subscriptions.get(origin);
    if (existing !== undefined) return existing ?? undefined;
    const ready = this.subscribe(origin).then(cookies => {
      this.applySharedChanges(cookies);
      this.#subscriptions.set(origin, null);
    }, error => {
      this.#subscriptions.delete(origin);
      throw error;
    });
    this.#subscriptions.set(origin, ready);
    return ready;
  }

  observe(observer: (cookie: StoredCookie) => void): () => void {
    this.#observers.add(observer);
    return () => this.#observers.delete(observer);
  }

  update(cookie: StoredCookie): void {
    this.#upsert(cookie);
  }

  get size(): number {
    return this.#cookies.length;
  }

  #prune(now: number): void {
    let write = 0;
    for (const c of this.#cookies) {
      if (c.expires !== null && c.expires <= now) continue;
      this.#cookies[write++] = c;
    }
    this.#cookies.length = write;
  }

  clear(): void {
    this.#cookies.length = 0;
  }

  storeFromSetCookie(pageUrl: string, setCookieLines: readonly string[]): void {
    let page: URL;
    try {
      page = new URL(pageUrl);
    } catch {
      return;
    }
    if (page.protocol !== "http:" && page.protocol !== "https:") return;
    for (const line of setCookieLines) {
      const parsed = parseSetCookie(line, page);
      if (parsed === null) continue;
      this.#upsert(parsed, page.protocol, true, false);
    }
  }

  storeFromDocument(pageUrl: string, line: string): void {
    let page: URL;
    try {
      page = new URL(pageUrl);
    } catch {
      return;
    }
    if (page.protocol !== "http:" && page.protocol !== "https:") return;
    const cookie = parseSetCookie(line, page);
    if (cookie === null || cookie.httpOnly || (cookie.secure && page.protocol !== "https:")) return;
    this.#upsert(cookie, page.protocol);
  }

  documentCookie(pageUrl: string): string {
    return this.#cookieHeader(pageUrl, {}, true);
  }

  cookieHeader(requestUrl: string, context: CookieSendContext = {}): string {
    return this.#cookieHeader(requestUrl, context, false);
  }

  #cookieHeader(requestUrl: string, context: CookieSendContext, document: boolean): string {
    let req: URL;
    try {
      req = new URL(requestUrl);
    } catch {
      return "";
    }
    if (!["https:", "http:", "wss:", "ws:"].includes(req.protocol)) return "";
    if (req.protocol === "wss:" || req.protocol === "ws:") req.protocol = req.protocol === "wss:" ? "https:" : "http:";
    let initiator: URL | null = null;
    if (context.initiator !== undefined) {
      try {
        initiator = new URL(context.initiator);
      } catch {
        initiator = null;
      }
    }
    const crossSite =
      initiator !== null &&
      (req.protocol !== initiator.protocol || !sameSiteAs(req.hostname, initiator.hostname));
    const now = Date.now();
    const cookies: StoredCookie[] = [];
    for (const c of this.#cookies) {
      if (document && c.httpOnly) continue;
      if (c.expires !== null && c.expires <= now) continue;
      if (c.secure && req.protocol !== "https:") continue;
      if (!domainMatches(c, req.hostname)) continue;
      if (!pathMatches(c.path, req.pathname || "/")) continue;
      // SameSite enforcement (Cookies spec §5.5 / modern defaults):
      //   cross-site ⇒ None+Secure only, plus Lax on top-level navigations.
      if (crossSite) {
        if (c.sameSite === "strict") continue;
        if (c.sameSite === "lax" && context.topLevelNavigate !== true) continue;
        if (c.sameSite === "none" && !c.secure) continue;
      }
      cookies.push(c);
    }
    cookies.sort((a, b) => b.path.length - a.path.length);
    return cookies.map((cookie) => `${cookie.name}=${cookie.value}`).join("; ");
  }

  persistent(now = Date.now()): readonly StoredCookie[] {
    return this.#cookies.filter(c => c.expires !== null && c.expires > now && Number.isFinite(c.expires));
  }

  restorePersistent(data: unknown): void {
    if (!Array.isArray(data)) throw new Error("Invalid cookie store");
    const now = Date.now();
    for (const c of data as StoredCookie[]) {
      if (!validStoredCookie(c) || c.expires === null || c.expires <= now) continue;
      this.#upsert(c, undefined, false);
    }
  }

  snapshot(): readonly StoredCookie[] {
    this.#prune(Date.now());
    return [...this.#cookies];
  }

  applySharedChanges(cookies: readonly StoredCookie[]): void {
    for (const cookie of cookies) this.#upsert(cookie, undefined, false);
  }

  #upsert(cookie: StoredCookie, documentProtocol?: string, notify = true, fromDocument = true): void {
    if (documentProtocol === "http:" && this.#cookies.some(existing => existing.secure &&
      existing.name === cookie.name && (existing.expires === null || existing.expires > Date.now()) &&
      (domainMatches(existing, cookie.domain) || domainMatches(cookie, existing.domain)) &&
      pathMatches(existing.path, cookie.path))) return;
    const idx = this.#cookies.findIndex(
      (c) => c.name === cookie.name && c.domain === cookie.domain && c.path === cookie.path,
    );
    if (documentProtocol !== undefined && idx >= 0) {
      const existing = this.#cookies[idx]!;
      const existingProtected = (fromDocument && existing.httpOnly) || (existing.secure && documentProtocol !== "https:");
      if (existingProtected && (existing.expires === null || existing.expires > Date.now())) return;
    }
    if (cookie.expires !== null && cookie.expires <= Date.now()) {
      if (idx >= 0) this.#cookies.splice(idx, 1);
    } else if (idx >= 0) {
      this.#cookies[idx] = cookie;
    } else {
      if (this.#cookies.length >= 3000) {
        this.#prune(Date.now());
        if (this.#cookies.length >= 3000) this.#cookies.shift();
      }
      this.#cookies.push(cookie);
    }
    if (notify) {
      this.onChange?.(cookie);
      for (const observer of this.#observers) observer(cookie);
    }
  }
}

function parseSetCookie(line: string, page: URL): StoredCookie | null {
  if (line.length > 8192) return null;
  const segments = line.split(";").map((s) => s.trim());
  const first = segments[0];
  if (first === undefined || first === "") return null;
  const eq = first.indexOf("=");
  if (eq <= 0) return null;
  const name = first.slice(0, eq).trim();
  const value = first.slice(eq + 1).trim();
  if (name === "" || /[\r\n\0]/.test(line)) return null;

  if (/[\x00-\x20\x7f(),:<>@\[\\\]{}"]/.test(name) || /[\x00-\x08\x0a-\x1f\x7f]/.test(value) ||
      Buffer.byteLength(name + value) > 4096) return null;
  let domain = page.hostname;
  let hasDomain = false;
  let rootPath = false;
  let hostOnly = true;
  let path = defaultPath(page.pathname || "/");
  let secure = false;
  let httpOnly = false;
  let sameSite: StoredCookie["sameSite"] = "lax";
  let expires: number | null = null;
  let maxAge: number | null = null;

  for (let i = 1; i < segments.length; i += 1) {
    const seg = segments[i] ?? "";
    const e = seg.indexOf("=");
    const key = (e >= 0 ? seg.slice(0, e) : seg).trim().toLowerCase();
    const val = e >= 0 ? seg.slice(e + 1).trim() : "";
    if (key === "domain" && val !== "") {
      hasDomain = true;
      const d = val.replace(/^\./, "").toLowerCase();
      const h = page.hostname.toLowerCase();
      if (h !== d && (isIP(h) !== 0 || !h.endsWith("." + d))) return null;
      if (isPublicSuffix(d) && h !== d) return null;
      if (!isPublicSuffix(d)) {
        domain = d;
        hostOnly = false;
      }
    } else if (key === "path" && val !== "") {
      rootPath = val === "/";
      if (val.startsWith("/")) path = val;
    } else if (key === "secure") {
      secure = true;
    } else if (key === "httponly") {
      httpOnly = true;
    } else if (key === "samesite") {
      const v = val.toLowerCase();
      sameSite = v === "strict" ? "strict" : v === "none" ? "none" : "lax";
    } else if (key === "max-age") {
      if (/^-?\d+$/.test(val)) maxAge = Number(val);
    } else if (key === "expires") {
      const t = Date.parse(val);
      if (!Number.isNaN(t)) expires = t;
    }
  }

  if (sameSite === "none" && !secure) return null;
  if (secure && page.protocol !== "https:" && !["localhost", "127.0.0.1", "[::1]"].includes(page.hostname)) return null;
  if (!validPrefix(name, secure && page.protocol === "https:", !hasDomain, rootPath, httpOnly)) return null;
  const now = Date.now();
  if (maxAge !== null) expires = maxAge <= 0 ? 0 : now + maxAge * 1000;
  if (expires !== null) expires = Math.min(expires, now + 400 * 86400000);
  return { name, value, domain, path, secure, httpOnly, expires, hostOnly, sameSite };
}

function validPrefix(name: string, secure: boolean, hostOnly: boolean, rootPath: boolean, httpOnly: boolean): boolean {
  const prefix = name.toLowerCase();
  if (!secure && /^(?:__secure-|__host-|__http-)/.test(prefix)) return false;
  if (prefix.startsWith("__host-") && (!hostOnly || !rootPath)) return false;
  return httpOnly || !(prefix.startsWith("__host-http-") || prefix.startsWith("__http-"));
}
