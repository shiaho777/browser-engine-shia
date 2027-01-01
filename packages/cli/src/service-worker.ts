/**
 * RFC 0034 — parent side of Service Workers: the registry + the
 * `navigator.serviceWorker` container face.
 *
 * {@link ServiceWorkerRegistry} is attached to a `BrowserNetworkStack` (one
 * per tab session → registrations survive in-tab navigations) and does two
 * jobs:
 *
 *  1. **Interception** — it implements the guest stack's
 *     `ServiceWorkerInterceptor`: every gated request whose client is
 *     controlled (see below) is dispatched to the active worker's realm as a
 *     `fetch` event; `respondWith` resolves to a real `NetworkResponse`,
 *     absence falls through to the wire. The worker's own `fetch()` arrives
 *     as a `swFetch` port message and re-enters the stack via the
 *     `networkFetch` the stack handed us (marked `skipServiceWorker`).
 *
 *  2. **Registration** — `createServiceWorkerContainer` produces the
 *     `navigator.serviceWorker` object the sandbox sees: `register()`
 *     resolves scope, fetches the script through the page's stack
 *     (`destination:"serviceworker"`, `mode:"same-origin"`), spawns the
 *     `sw-realm` worker, then drives install → activate → activated.
 *
 * Control model (documented approximation): a client is "controlled" when an
 * ACTIVE registration's scope prefix-matches the client's URL — for
 * navigations the request URL itself, for subresources/fetch the `initiator`
 * URL. Spec additionally requires the page to have been claimed at load
 * time; our model intercepts a page's post-activation requests immediately
 * (equivalent to `clients.claim()` having run — `claim()` is a no-op that
 * resolves, the effect is already in force).
 */
import { Worker as NodeWorker } from "node:worker_threads";
import { createHash } from "node:crypto";
import { coerceGuestString, DOMException, Event, EventTarget, MessageEvent } from "@browser-engine/guest";
import type { AddressSpace, NetworkRequest, NetworkResponse } from "@browser-engine/guest";
import { CspContext, cspFromHeaders } from "./csp.js";
import { decodeDataUrl } from "./images.js";
import { answerWorkerImport, type WorkerImportRequest } from "./worker-script-import.js";

/** Wire shape of a dispatch to the SW realm. */
interface RealmRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  mode?: string;
  destination?: string;
  credentials?: string;
  body?: Uint8Array;
  clientId?: string;
}
interface RealmResponse {
  url: string;
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: Uint8Array;
}

/** Fetches the SW script bytes — routes through the page's network stack. */
export type SwScriptFetcher = (
  scriptUrl: string, pageUrl: string, initiatorAddressSpace?: AddressSpace,
) => Promise<Uint8Array | {
  readonly bytes: Uint8Array;
  readonly addressSpace?: AddressSpace;
  readonly allowedScope?: string;
  readonly responseHeaders?: Readonly<Record<string, string>>;
}>;

export type SwState = "installing" | "installed" | "activating" | "activated" | "redundant";

/** Host-seam push payload: text or raw bytes (no vendor push encryption). */
export type PushPayload = string | Uint8Array | null;

export interface PushSubscriptionRecord {
  readonly id: string;
  readonly endpoint: string;
  readonly expirationTime: number | null;
  readonly keys: { readonly p256dh: string; readonly auth: string };
}

function b64url(text: string): string {
  return Buffer.from(text, "utf8").toString("base64url");
}

export class SwRealmWorker {
  readonly scope: string;
  readonly scriptUrl: string;
  /** Live `worker_threads` handle — null until spawn, dead after dispose. */
  worker: NodeWorker | null = null;
  #state: SwState = "installing";
  readonly stateObservers = new Set<(state: SwState) => void>();
  #seq = 0;
  readonly #pending = new Map<number, { resolve: (v: RealmResponse | null) => void; reject: (e: unknown) => void }>();
  #evaluatedResolve: (() => void) | null = null;
  #evaluatedReject: ((error: Error) => void) | null = null;
  #evaluated = new Promise<void>((resolve, reject) => {
    this.#evaluatedResolve = resolve;
    this.#evaluatedReject = reject;
  });

  constructor(scope: string, scriptUrl: string, sourceHash = "", readonly addressSpace?: AddressSpace,
    readonly csp = new CspContext([], scriptUrl)) {
    this.scope = scope;
    this.scriptUrl = scriptUrl;
    this.sourceHash = sourceHash;
  }

  /** SHA-256 of the script bytes — the update check's identity. */
  readonly sourceHash: string;
  /** `skipWaiting()` called before this worker reached `waiting`. */
  wantsSkipWaiting = false;

  get state(): SwState {
    return this.#state;
  }

  set state(next: SwState) {
    if (next === this.#state) return;
    this.#state = next;
    for (const observer of this.stateObservers) observer(next);
    if (next === "redundant") this.stateObservers.clear();
  }

  evaluated(): Promise<void> {
    return this.#evaluated;
  }

  noteEvaluated(): void {
    this.#evaluatedResolve?.();
    this.#evaluatedResolve = null;
    this.#evaluatedReject = null;
  }

  /** Dispatch install/activate/message/push/sync; resolves when waitUntil settles. */
  dispatch(
    event: "install" | "activate" | "message" | "push" | "sync",
    extra?: { data?: unknown; clientId?: string; tag?: string; lastChance?: boolean },
  ): Promise<RealmResponse | null> {
    return this.#dispatch(event, undefined, extra);
  }

  /** Dispatch a `fetch` event; resolves with respondWith's response or null. */
  dispatchFetch(req: RealmRequest): Promise<RealmResponse | null> {
    return this.#dispatch("fetch", req, undefined);
  }

  #dispatch(
    event: string,
    request?: RealmRequest,
    extra?: { data?: unknown; clientId?: string; tag?: string; lastChance?: boolean },
  ): Promise<RealmResponse | null> {
    const worker = this.worker;
    if (worker === null || this.state === "redundant") return Promise.resolve(null);
    const id = this.#seq++;
    const p = new Promise<RealmResponse | null>((resolve, reject) =>
      this.#pending.set(id, { resolve, reject }),
    );
    worker.postMessage({
      type: "dispatch",
      id,
      event,
      ...(request !== undefined ? { request } : {}),
      ...(extra?.data !== undefined ? { data: extra.data } : {}),
      ...(extra?.clientId !== undefined ? { clientId: extra.clientId } : {}),
      ...(extra?.tag !== undefined ? { tag: extra.tag } : {}),
      ...(extra?.lastChance !== undefined ? { lastChance: extra.lastChance } : {}),
    });
    return p;
  }

  /** Realm replied to a dispatch. */
  settle(id: number, response: RealmResponse | null | undefined, error?: string): void {
    const pending = this.#pending.get(id);
    if (pending === undefined) return;
    this.#pending.delete(id);
    if (error !== undefined) pending.reject(new Error(error));
    else pending.resolve(response ?? null);
  }

  rejectAll(reason: string): void {
    const error = new Error(reason);
    this.#evaluatedReject?.(error);
    this.#evaluatedReject = null;
    this.#evaluatedResolve = null;
    for (const p of this.#pending.values()) p.reject(error);
    this.#pending.clear();
  }
}

/**
 * One scope's registration: an active worker, an optional waiting update,
 * and an optional installing worker. The registration survives worker
 * replacement (the active/waiting slots move).
 */
class RegistrationRecord {
  readonly scope: string;
  readonly scriptUrl: string;
  active: SwRealmWorker | null = null;
  waiting: SwRealmWorker | null = null;
  installing: SwRealmWorker | null = null;
  readonly updateObservers = new Set<(worker: SwRealmWorker) => void>();
  /** One host-seam subscription per registration (Push API). */
  pushSubscription: PushSubscriptionRecord | null = null;
  /** Background Sync tags waiting for (or being) dispatched. */
  readonly syncTags = new Set<string>();

  constructor(scope: string, scriptUrl: string) {
    this.scope = scope;
    this.scriptUrl = scriptUrl;
  }

  /** Aggregate state — the page's `registration.active?.state ?? …`. */
  get state(): SwState {
    return (
      this.active?.state ??
      this.waiting?.state ??
      this.installing?.state ??
      "redundant"
    );
  }

  dispose(reason: string): void {
    for (const worker of [this.active, this.waiting, this.installing]) {
      if (worker === null) continue;
      worker.state = "redundant";
      worker.rejectAll(reason);
      void worker.worker?.terminate();
      worker.worker = null;
    }
    this.active = null;
    this.waiting = null;
    this.installing = null;
    this.updateObservers.clear();
  }
}

export interface ServiceWorkerRegistryDeps {
  /** Fetch the worker script through the page's stack. */
  readonly fetchScript: SwScriptFetcher;
  /** Profile directory for disk-backed CacheStorage; absent ⇒ in-memory. */
  readonly cachesDir?: string;
  /** Push permission answer (`permissionState`); defaults to "granted". */
  readonly pushPermission?: "granted" | "denied" | "prompt";
}

/**
 * Whether `url` falls inside a service worker `scope` URL. The scope is a URL
 * prefix on a PATH-SEGMENT boundary: `/app/` covers `/app/page` but not
 * `/application`; `/app` covers `/app` and `/app/page` but not `/application`.
 */
export function serviceWorkerScopeMatches(scope: string, url: string): boolean {
  if (!url.startsWith(scope)) return false;
  if (url.length === scope.length) return true;
  if (scope.endsWith("/")) return true;
  return url[scope.length] === "/";
}

function validServiceWorkerUrl(url: URL): boolean {
  return (url.protocol === "https:" || url.protocol === "http:") && !/%(?:2f|5c)/i.test(url.pathname);
}

function isWorkerScriptMime(contentType: string | undefined): boolean {
  const mime = contentType?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
  return /^(?:application\/(?:x-)?(?:javascript|ecmascript)|text\/(?:javascript(?:1\.[0-5])?|ecmascript|x-javascript|x-ecmascript|jscript|livescript))$/.test(mime);
}

export class ServiceWorkerRegistry {
  readonly #deps: ServiceWorkerRegistryDeps;
  /** origin → scope-prefix → registration. */
  readonly #regs = new Map<string, Map<string, RegistrationRecord>>();
  readonly #jobs = new Map<string, Promise<void>>();
  #disposed = false;
  /** pageUrl → the container's inbound-message sink (worker → page postMessage). */
  readonly #clientSinks = new Map<string, (msg: unknown, worker?: SwRealmWorker) => void>();
  /**
   * The networkFetch handed to us by the in-flight intercept — the worker's
   * own `fetch()` loopback resolves against it. A single stack serializes
   * requests through this registry, so the last-seen closure is the right one.
   */
  #networkFetch: ((req: NetworkRequest) => Promise<NetworkResponse>) | null = null;
  /** Background Sync online state — the host flips this; queued tags flush. */
  #online = true;
  #pushSeq = 0;

  constructor(deps: ServiceWorkerRegistryDeps) {
    this.#deps = deps;
  }

  get online(): boolean {
    return this.#online;
  }

  /** Host seam: connectivity changes flush queued Background Sync tags. */
  setOnline(online: boolean): void {
    const was = this.#online;
    this.#online = online;
    if (online && !was) this.#flushSync();
  }

  #flushSync(): void {
    for (const scopes of this.#regs.values()) {
      for (const reg of scopes.values()) {
        for (const tag of [...reg.syncTags]) void this.#fireSync(reg, tag);
      }
    }
  }

  async #fireSync(reg: RegistrationRecord, tag: string): Promise<boolean> {
    if (!this.#online) return false;
    const worker = reg.active;
    if (worker === null || worker.state !== "activated") return false;
    reg.syncTags.delete(tag);
    try {
      await worker.dispatch("sync", { tag, lastChance: false });
      return true;
    } catch {
      return false;
    }
  }

  /** Deliver a host-injected push to the active worker (requires a subscription). */
  async deliverPush(url: string, payload: PushPayload): Promise<boolean> {
    const reg = this.activeFor(url);
    const worker = reg?.active ?? null;
    if (reg === null || worker === null || reg.pushSubscription === null) return false;
    try {
      await worker.dispatch("push", { data: payload });
      return true;
    } catch {
      return false;
    }
  }

  pushPermission(): "granted" | "denied" | "prompt" {
    return this.#deps.pushPermission ?? "granted";
  }

  /** `PushManager.subscribe` — a host-seam subscription (no vendor service). */
  subscribePush(
    reg: RegistrationRecord,
    opts: { userVisibleOnly?: unknown } | undefined,
  ): PushSubscriptionRecord {
    if (this.pushPermission() === "denied") throw new Error("NotAllowedError: push permission denied");
    if (opts?.userVisibleOnly !== true) {
      throw new Error("NotSupportedError: userVisibleOnly must be true");
    }
    if (reg.pushSubscription !== null) return reg.pushSubscription;
    const id = `${Date.now().toString(36)}-${(this.#pushSeq++).toString(36)}`;
    const origin = new URL(reg.scope).origin;
    const rec: PushSubscriptionRecord = {
      id,
      endpoint: `https://push.invalid/${encodeURIComponent(origin)}/${id}`,
      expirationTime: null,
      keys: { p256dh: b64url(`p256dh:${id}`), auth: b64url(`auth:${id}`) },
    };
    reg.pushSubscription = rec;
    return rec;
  }

  unsubscribePush(reg: RegistrationRecord): boolean {
    if (reg.pushSubscription === null) return false;
    reg.pushSubscription = null;
    return true;
  }

  getPushSubscription(reg: RegistrationRecord): PushSubscriptionRecord | null {
    return reg.pushSubscription;
  }

  /** `SyncManager.register` — queue the tag; fire now when online. */
  registerSync(reg: RegistrationRecord, tag: string): Promise<void> {
    if (typeof tag !== "string" || tag === "") {
      return Promise.reject(new Error("TypeError: sync tag must be a non-empty string"));
    }
    reg.syncTags.add(tag);
    if (this.#online) void this.#fireSync(reg, tag);
    return Promise.resolve();
  }

  getSyncTags(reg: RegistrationRecord): string[] {
    return [...reg.syncTags];
  }

  /** Active registration covering `url` — longest matching scope wins. */
  activeFor(url: string): RegistrationRecord | null {
    return this.registrationFor(url, true);
  }

  registrationFor(url: string, activeOnly = false): RegistrationRecord | null {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return null;
    }
    const scopes = this.#regs.get(parsed.origin);
    if (scopes === undefined) return null;
    let best: RegistrationRecord | null = null;
    for (const [scope, reg] of scopes) {
      if (activeOnly && reg.active?.state !== "activated") continue;
      if (serviceWorkerScopeMatches(scope, parsed.href) && (best === null || scope.length > best.scope.length)) {
        best = reg;
      }
    }
    return best;
  }

  /** `navigator.serviceWorker.register` — fetch → install → (wait | activate). */
  async register(
    scriptUrl: string,
    opts: { scope?: string } | undefined,
    pageUrl: string,
    initiatorAddressSpace?: AddressSpace,
  ): Promise<RegistrationRecord> {
    const page = new URL(pageUrl);
    const scriptUrlObject = new URL(scriptUrl, page);
    scriptUrlObject.hash = "";
    const resolvedScript = scriptUrlObject.href;
    if (!validServiceWorkerUrl(scriptUrlObject)) throw new TypeError("Invalid Service Worker script URL");
    if (scriptUrlObject.origin !== page.origin) {
      throw new DOMException("Service Worker script URL must be same-origin", "SecurityError");
    }
    const scopeUrl = opts?.scope === undefined ? new URL("./", scriptUrlObject) : new URL(opts.scope, page);
    scopeUrl.hash = "";
    const scope = scopeUrl.href;
    if (!validServiceWorkerUrl(scopeUrl)) throw new TypeError("Invalid Service Worker scope URL");
    if (scopeUrl.origin !== page.origin) {
      throw new DOMException("Service Worker scope URL must be same-origin", "SecurityError");
    }
    return new Promise((resolve, reject) => {
      const job = (this.#jobs.get(scope) ?? Promise.resolve()).then(() =>
        this.#install(resolvedScript, scope, page, resolve, initiatorAddressSpace),
      ).catch(reject).finally(() => {
        if (this.#jobs.get(scope) === job) this.#jobs.delete(scope);
      });
      this.#jobs.set(scope, job);
    });
  }

  unregister(reg: RegistrationRecord): boolean {
    const scopes = this.#regs.get(new URL(reg.scope).origin);
    if (scopes?.get(reg.scope) !== reg) return false;
    scopes.delete(reg.scope);
    reg.dispose("service worker unregistered");
    return true;
  }

  async #install(
    resolvedScript: string,
    scope: string,
    page: URL,
    publish: (registration: RegistrationRecord) => void,
    initiatorAddressSpace?: AddressSpace,
  ): Promise<void> {
    if (this.#disposed) throw new Error("service worker registry disposed");
    const script = await this.#deps.fetchScript(resolvedScript, page.href, initiatorAddressSpace);
    if (!(script instanceof Uint8Array) && script.responseHeaders !== undefined &&
        !isWorkerScriptMime(script.responseHeaders["content-type"])) {
      throw new TypeError("Service worker script does not have a JavaScript MIME type");
    }
    if (this.#disposed) throw new Error("service worker registry disposed");
    const maxScopeValue = script instanceof Uint8Array ? "./" : script.allowedScope ?? "./";
    const maxScope = URL.canParse(maxScopeValue, resolvedScript) ? new URL(maxScopeValue, resolvedScript) : null;
    if (maxScope?.origin !== page.origin || !new URL(scope).pathname.startsWith(maxScope.pathname)) {
      throw new DOMException("Service Worker scope exceeds its allowed path", "SecurityError");
    }
    const bytes = script instanceof Uint8Array ? script : script.bytes;
    const addressSpace = script instanceof Uint8Array ? undefined : script.addressSpace;
    const sourceHash = createHash("sha256").update(bytes).digest("base64");
    const origin = page.origin;
    let scopes = this.#regs.get(origin);
    if (scopes === undefined) {
      scopes = new Map();
      this.#regs.set(origin, scopes);
    }
    const existing = scopes.get(scope);
    // Unchanged script: the active worker is already the update (or an update
    // with the same bytes is already waiting).
    if (existing !== undefined) {
      const current = existing.active ?? existing.waiting;
      if (
        current !== null &&
        current.scriptUrl === resolvedScript &&
        current.sourceHash === sourceHash &&
        current.addressSpace === addressSpace &&
        existing.waiting === null
      ) {
        publish(existing);
        return;
      }
      if (
        existing.waiting !== null &&
        existing.waiting.scriptUrl === resolvedScript &&
        existing.waiting.sourceHash === sourceHash &&
        existing.waiting.addressSpace === addressSpace
      ) {
        publish(existing);
        return;
      }
    }

    const headers = script instanceof Uint8Array ? {} : script.responseHeaders ?? {};
    const worker = this.#spawn(bytes, resolvedScript, scope, sourceHash, addressSpace, headers);
    const reg = existing ?? new RegistrationRecord(scope, resolvedScript);
    scopes.set(scope, reg);
    reg.installing = worker;
    try {
      await worker.evaluated();
      publish(reg);
      setImmediate(() => {
        for (const observer of reg.updateObservers) observer(worker);
      });
      await worker.dispatch("install");
    } catch (error) {
      if (reg.installing === worker) reg.installing = null;
      if (reg.active === null && reg.waiting === null && reg.installing === null && scopes.get(scope) === reg) {
        scopes.delete(scope);
      }
      worker.state = "redundant";
      void worker.worker?.terminate();
      worker.worker = null;
      throw error;
    }
    worker.state = "installed";
    if (reg.installing === worker) reg.installing = null;

    if (reg.active === null) {
      await this.#activate(reg, worker);
    } else {
      // An update waits for `skipWaiting()` (or for the incumbent to be
      // replaced); the active worker keeps serving fetches meanwhile.
      if (reg.waiting !== null) {
        reg.waiting.state = "redundant";
        reg.waiting.rejectAll("superseded update");
        void reg.waiting.worker?.terminate();
        reg.waiting = null;
      }
      reg.waiting = worker;
      if (worker.wantsSkipWaiting) await this.#activate(reg, worker);
    }
  }

  /** Spawn the realm worker (shared by first install and updates). */
  #spawn(
    bytes: Uint8Array,
    resolvedScript: string,
    scope: string,
    sourceHash: string,
    addressSpace: AddressSpace | undefined,
    headers: Readonly<Record<string, string>>,
  ): SwRealmWorker {
    const reg = new SwRealmWorker(scope, resolvedScript, sourceHash, addressSpace, new CspContext(cspFromHeaders(headers), resolvedScript));
    const worker = new NodeWorker(new URL("./sw-realm.js", import.meta.url), {
      workerData: {
        source: new TextDecoder().decode(bytes),
        url: resolvedScript,
        scope,
        ...(this.#deps.cachesDir !== undefined ? { cachesDir: this.#deps.cachesDir } : {}),
      },
    });
    reg.worker = worker;
    worker.on("message", (msg: unknown) => this.#onWorkerMessage(reg, msg));
    worker.on("error", (error) => {
      reg.state = "redundant";
      reg.rejectAll(error.message);
    });
    worker.on("exit", () => {
      if (reg.state !== "redundant") reg.state = "redundant";
      reg.rejectAll("service worker exited");
    });
    worker.unref();
    return reg;
  }

  /** Promote a worker to active, terminating the previous active worker. */
  async #activate(reg: RegistrationRecord, worker: SwRealmWorker): Promise<void> {
    const previous = reg.active;
    reg.active = worker;
    reg.waiting = null;
    worker.state = "activating";
    try {
      await worker.dispatch("activate");
    } catch (error) {
      if (reg.active === worker) reg.active = previous;
      worker.state = "redundant";
      void worker.worker?.terminate();
      worker.worker = null;
      throw error;
    }
    worker.state = "activated";
    if (previous !== null && previous !== worker) {
      previous.state = "redundant";
      previous.rejectAll("replaced by update");
      void previous.worker?.terminate();
    }
    // Notify containers whose pages fall in scope so `controller` lands.
    for (const [url, sink] of this.#clientSinks) {
      if (serviceWorkerScopeMatches(reg.scope, url)) sink({ type: "__swActivated", scope: reg.scope });
    }
    if (this.#online) {
      for (const tag of [...reg.syncTags]) void this.#fireSync(reg, tag);
    }
  }

  /**
   * The guest-stack seam: dispatch `fetch` to the active worker for the
   * controlled client, or return null to fall through to the wire.
   */
  handle(
    req: NetworkRequest,
    networkFetch: (req: NetworkRequest) => Promise<NetworkResponse>,
  ): Promise<NetworkResponse | null> | null {
    this.#networkFetch = networkFetch;
    const clientUrl = req.mode === "navigate" ? req.url : req.initiator;
    if (clientUrl === undefined) return null;
    const reg = this.activeFor(clientUrl);
    if (reg === null || reg.active === null) return null;
    const wire: RealmRequest = {
      url: req.url,
      method: req.method ?? "GET",
      headers: { ...(req.headers ?? {}) },
      ...(req.mode !== undefined ? { mode: req.mode } : {}),
      ...(req.destination !== undefined ? { destination: req.destination } : {}),
      ...(req.credentials !== undefined ? { credentials: req.credentials } : {}),
      ...(req.body !== undefined ? { body: req.body } : {}),
      clientId: clientUrl,
    };
    return reg.active.dispatchFetch(wire).then(res => res === null ? null : {
      url: req.mode === "navigate" || res.url === "" ? req.url : res.url,
      status: res.status, ok: res.ok, headers: res.headers, body: res.body,
    });
  }

  /** `ServiceWorker.postMessage(page → worker)` — the registration's active face. */
  postToWorker(reg: SwRealmWorker, msg: unknown, clientId: string): void {
    void reg.dispatch("message", { data: msg, clientId });
  }

  addClientSink(pageUrl: string, sink: (msg: unknown, worker?: SwRealmWorker) => void): void {
    this.#clientSinks.set(pageUrl, sink);
  }

  removeClientSink(pageUrl: string): void {
    this.#clientSinks.delete(pageUrl);
  }

  #onWorkerMessage(worker: SwRealmWorker, raw: unknown): void {
    if ((raw as { t?: string })?.t === "importFetch") {
      void answerWorkerImport(raw as WorkerImportRequest, async url => {
        if (worker.state === "redundant") return undefined;
        const gated = worker.csp.gateSubresourceUrl(url);
        if (gated.blocked || !worker.csp.check("script", gated.url).allowed) return undefined;
        const target = new URL(gated.url);
        if (target.protocol === "data:") {
          const mime = target.href.slice(5, target.href.indexOf(","));
          return isWorkerScriptMime(mime) ? decodeDataUrl(target.href) : undefined;
        }
        if (target.protocol !== "http:" && target.protocol !== "https:") return undefined;
        if (this.#networkFetch === null) {
          if (target.origin !== new URL(worker.scriptUrl).origin) return undefined;
          const resource = await this.#deps.fetchScript(target.href, worker.scriptUrl, worker.addressSpace);
          return resource instanceof Uint8Array ? resource : resource.bytes;
        }
        const response = await this.#networkFetch({
          url: target.href,
          initiator: worker.scriptUrl,
          ...(worker.addressSpace !== undefined ? { initiatorAddressSpace: worker.addressSpace } : {}),
          destination: "script",
          mode: "no-cors",
          credentials: "same-origin",
          skipServiceWorker: true,
          allowRedirect: redirect => !worker.csp.gateSubresourceUrl(redirect).blocked &&
            worker.csp.check("script", redirect, "elem", { redirected: true }).allowed,
        });
        return response.ok && isWorkerScriptMime(response.headers["content-type"]) ? response.body : undefined;
      });
      return;
    }
    const msg = raw as {
      type?: string;
      id?: number;
      response?: RealmResponse | null;
      error?: string;
      req?: RealmRequest;
      msg?: unknown;
      clientId?: string;
    };
    if (msg.type === "evaluated") {
      worker.noteEvaluated();
      return;
    }
    if (msg.type === "result" && msg.id !== undefined) {
      worker.settle(msg.id, msg.response ?? null, msg.error);
      return;
    }
    if (msg.type === "swFetch" && msg.id !== undefined && msg.req !== undefined) {
      const id = msg.id;
      const fetcher = this.#networkFetch;
      const finish = (payload: object): void => worker.worker?.postMessage({ type: "swFetchResult", id, ...payload });
      if (fetcher === null) {
        finish({ ok: false, error: "no network channel" });
        return;
      }
      const gated = worker.csp.gateSubresourceUrl(msg.req.url);
      if (gated.blocked || !worker.csp.check("connect", gated.url).allowed) {
        finish({ ok: false, error: "Service worker fetch was blocked by Content Security Policy" });
        return;
      }
      const req: NetworkRequest = {
        url: gated.url,
        initiator: worker.scriptUrl,
        ...(worker.addressSpace !== undefined ? { initiatorAddressSpace: worker.addressSpace } : {}),
        mode: msg.req.mode ?? "cors",
        destination: msg.req.destination ?? "empty",
        ...(msg.req.credentials !== undefined ? { credentials: msg.req.credentials } : {}),
        method: msg.req.method,
        headers: msg.req.headers,
        ...(msg.req.body !== undefined ? { body: msg.req.body } : {}),
        skipServiceWorker: true,
        allowRedirect: redirect => !worker.csp.gateSubresourceUrl(redirect).blocked &&
          worker.csp.check("connect", redirect, "elem", { redirected: true }).allowed,
      };
      fetcher(req).then(
        (res) =>
          finish({
            ok: true,
            response: { url: res.url, status: res.status, ok: res.ok, headers: { ...res.headers }, body: res.body },
          }),
        (err: unknown) => finish({ ok: false, error: String(err) }),
      );
      return;
    }
    if (msg.type === "clientMessage") {
      const sink = msg.clientId !== undefined ? this.#clientSinks.get(msg.clientId) : undefined;
      sink?.(msg.msg, worker);
      return;
    }
    if (msg.type === "skipWaiting") {
      worker.wantsSkipWaiting = true;
      for (const scopes of this.#regs.values()) {
        for (const registration of scopes.values()) {
          if (registration.waiting === worker) {
            void this.#activate(registration, worker).catch(() => undefined);
            return;
          }
          // Still installing: `register` checks the flag when install settles.
          if (registration.installing === worker) return;
        }
      }
    }
  }

  /** Terminate every live worker — called on session teardown. */
  dispose(): void {
    this.#disposed = true;
    for (const scopes of this.#regs.values()) {
      for (const reg of scopes.values()) reg.dispose("registry disposed");
    }
    this.#regs.clear();
    this.#clientSinks.clear();
  }
}

// ---- navigator.serviceWorker container --------------------------------------

export interface SwContainerDeps {
  readonly registry: ServiceWorkerRegistry;
  readonly pageUrl: string;
  readonly initiatorAddressSpace?: AddressSpace;
  /** Schedule an inbound (worker→page) message task on the page's loop. */
  readonly postTask: (fn: () => void) => void;
  readonly typeError?: (message: string) => Error;
}

export class ServiceWorker extends EventTarget {
  #state: SwState;
  readonly #send: (message: unknown) => void;
  readonly #postTask: SwContainerDeps["postTask"];
  readonly scriptURL: string;
  onstatechange: ((event: Event) => void) | null = null;

  constructor(worker: SwRealmWorker, deps: SwContainerDeps) {
    super();
    this.#state = worker.state;
    this.#send = (message) => deps.registry.postToWorker(worker, message, deps.pageUrl);
    this.#postTask = deps.postTask;
    this.scriptURL = worker.scriptUrl;
    const handle = new WeakRef(this);
    worker.stateObservers.add((state) => {
      const current = handle.deref();
      if (current !== undefined) current.#queueState(state);
    });
  }

  get state(): SwState { return this.#state; }
  get [Symbol.toStringTag](): string { return "ServiceWorker"; }

  postMessage(message: unknown): void {
    this.#send(message);
  }

  #queueState(state: SwState): void {
    this.#postTask(() => {
      this.#state = state;
      const event = new Event("statechange");
      event._setTrusted(true);
      this.dispatchEvent(event);
      this.onstatechange?.(event);
    });
  }
}

function registrationApis(registry: ServiceWorkerRegistry, reg: RegistrationRecord) {
  const subscriptionView = (rec: PushSubscriptionRecord): object => ({
    endpoint: rec.endpoint,
    expirationTime: rec.expirationTime,
    options: { userVisibleOnly: true },
    getKey(name: unknown): ArrayBuffer | null {
      const key = rec.keys[String(name) as keyof PushSubscriptionRecord["keys"]];
      return key === undefined ? null : new TextEncoder().encode(key).buffer;
    },
    toJSON(): object {
      return {
        endpoint: rec.endpoint,
        expirationTime: rec.expirationTime,
        keys: { ...rec.keys },
      };
    },
    unsubscribe(): Promise<boolean> {
      return Promise.resolve(registry.unsubscribePush(reg));
    },
  });
  return {
    pushManager: {
      subscribe(opts?: { userVisibleOnly?: unknown }): Promise<object> {
        try {
          return Promise.resolve(subscriptionView(registry.subscribePush(reg, opts)));
        } catch (e) {
          return Promise.reject(e instanceof Error ? e : new Error(String(e)));
        }
      },
      getSubscription(): Promise<object | null> {
        const rec = registry.getPushSubscription(reg);
        return Promise.resolve(rec === null ? null : subscriptionView(rec));
      },
      permissionState(): Promise<string> {
        return Promise.resolve(registry.pushPermission());
      },
    },
    sync: {
      register(tag: unknown): Promise<void> {
        if (typeof tag !== "string") {
          return Promise.reject(new Error("TypeError: sync tag must be a string"));
        }
        return registry.registerSync(reg, tag);
      },
      getTags(): Promise<string[]> {
        return Promise.resolve(registry.getSyncTags(reg));
      },
    },
  };
}

export class ServiceWorkerRegistration extends EventTarget {
  readonly #record: RegistrationRecord;
  readonly #registry: ServiceWorkerRegistry;
  readonly #handleOf: (worker: SwRealmWorker | null) => ServiceWorker | null;
  readonly #postTask: SwContainerDeps["postTask"];
  #notifyingWorker: SwRealmWorker | null = null;
  onupdatefound: ((event: Event) => void) | null = null;
  readonly pushManager;
  readonly sync;

  constructor(
    registry: ServiceWorkerRegistry,
    record: RegistrationRecord,
    handleOf: (worker: SwRealmWorker | null) => ServiceWorker | null,
    postTask: SwContainerDeps["postTask"],
  ) {
    super();
    this.#record = record;
    this.#registry = registry;
    this.#handleOf = handleOf;
    this.#postTask = postTask;
    const { pushManager, sync } = registrationApis(registry, record);
    this.pushManager = pushManager;
    this.sync = sync;
    const view = new WeakRef(this);
    const observer = (worker: SwRealmWorker): void => {
      const current = view.deref();
      if (current === undefined) {
        record.updateObservers.delete(observer);
        return;
      }
      current.#queueUpdate(worker);
    };
    record.updateObservers.add(observer);
  }

  get scope(): string { return this.#record.scope; }
  get active(): ServiceWorker | null { return this.#handleOf(this.#record.active); }
  get installing(): ServiceWorker | null { return this.#handleOf(this.#notifyingWorker ?? this.#record.installing); }
  get waiting(): ServiceWorker | null { return this.#handleOf(this.#record.waiting); }
  get updateViaCache(): string { return "imports"; }
  get [Symbol.toStringTag](): string { return "ServiceWorkerRegistration"; }

  #queueUpdate(worker: SwRealmWorker): void {
    const view = new WeakRef(this);
    this.#postTask(() => {
      const current = view.deref();
      if (current !== undefined) current.#dispatchUpdate(worker);
    });
  }

  #dispatchUpdate(worker: SwRealmWorker): void {
    this.#notifyingWorker = worker;
    const event = new Event("updatefound");
    event._setTrusted(true);
    try {
      this.dispatchEvent(event);
      this.onupdatefound?.(event);
    } finally {
      this.#notifyingWorker = null;
    }
  }

  unregister(): Promise<boolean> {
    return Promise.resolve().then(() => this.#registry.unregister(this.#record));
  }
}

export function installServiceWorkerGlobals(sandbox: Record<string, unknown>): void {
  sandbox["ServiceWorker"] = ServiceWorker;
  sandbox["ServiceWorkerRegistration"] = ServiceWorkerRegistration;
}

export function createServiceWorkerContainer(deps: SwContainerDeps): object {
  const { registry, pageUrl, postTask } = deps;
  const handles = new WeakMap<SwRealmWorker, ServiceWorker>();
  const registrations = new WeakMap<RegistrationRecord, ServiceWorkerRegistration>();
  let ready: Promise<ServiceWorkerRegistration> | undefined;
  let resolveReady: ((registration: ServiceWorkerRegistration) => void) | undefined;
  const handleOf = (worker: SwRealmWorker | null): ServiceWorker | null => {
    if (worker === null) return null;
    const existing = handles.get(worker);
    if (existing !== undefined) return existing;
    const handle = new ServiceWorker(worker, deps);
    handles.set(worker, handle);
    return handle;
  };
  const registrationOf = (record: RegistrationRecord): ServiceWorkerRegistration => {
    const existing = registrations.get(record);
    if (existing !== undefined) return existing;
    const view = new ServiceWorkerRegistration(registry, record, handleOf, postTask);
    registrations.set(record, view);
    return view;
  };
  const settleReady = (): void => {
    if (resolveReady === undefined) return;
    const record = registry.activeFor(pageUrl);
    if (record === null) return;
    resolveReady(registrationOf(record));
    resolveReady = undefined;
  };
  const origin = new URL(pageUrl).origin;

  class Container extends EventTarget {
    onmessage: ((event: MessageEvent) => void) | null = null;

    register(scriptURL: unknown, opts?: { scope?: string }): Promise<ServiceWorkerRegistration> {
      return registry.register(String(scriptURL), opts, pageUrl, deps.initiatorAddressSpace).then(
        registrationOf,
        (error: unknown) => {
          if (error instanceof TypeError && deps.typeError !== undefined) throw deps.typeError(error.message);
          throw error;
        },
      );
    }

    getRegistration(clientURL?: unknown): Promise<ServiceWorkerRegistration | undefined> {
      return Promise.resolve().then(() => {
        const address = clientURL === undefined ? pageUrl : clientURL === null ? "null" : coerceGuestString(clientURL);
        const url = new URL(address, pageUrl);
        if (url.origin !== origin) throw new DOMException("Service worker lookup must be same-origin", "SecurityError");
        url.hash = "";
        const record = registry.registrationFor(url.href);
        return record === null ? undefined : registrationOf(record);
      });
    }

    get ready(): Promise<ServiceWorkerRegistration> {
      if (ready === undefined) {
        ready = new Promise((resolve) => { resolveReady = resolve; });
        settleReady();
      }
      return ready;
    }

    get controller(): ServiceWorker | null {
      return handleOf(registry.activeFor(pageUrl)?.active ?? null);
    }
  }

  const container = new Container();
  registry.addClientSink(pageUrl, (data, worker) => {
    if (worker === undefined) {
      postTask(settleReady);
      return;
    }
    postTask(() => {
      const event = new MessageEvent("message", { data, origin, source: handleOf(worker) });
      event._setTrusted(true);
      container.dispatchEvent(event);
      container.onmessage?.(event);
    });
  });
  return container;
}
