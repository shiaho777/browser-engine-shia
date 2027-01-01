/**
 * Session layer (RFC 0010): the per-tab browsing context state that survives
 * navigation — structured session history, the guest↔host navigation bridge,
 * and storage with correct lifetimes.
 *
 * A real tab owns ONE network stack, ONE sessionStorage, and a history of
 * structured entries (URL + scroll position + document state) — not a list of
 * strings that reloads blindly. This module is that ownership boundary; the
 * sandbox-side `location`/`history` objects delegate here so guest code
 * (`location.assign`, `history.pushState`, …) drives REAL navigations.
 */

import { disposeMessage, prepareWindowMessage } from "@browser-engine/cli/transport";
import type { CspContext, NavigationDocument, NavigationHost, StorageAreaLike, StorageChange, WindowMessage } from "@browser-engine/cli";
import type { AddressSpace, Coop, ReportOnlyPolicy } from "@browser-engine/guest";
import { fragmentTarget } from "@browser-engine/ir/dom";
import { localStorageOrigin, StorageAreaState, type StorageLink, type StorageMutation, type StorageObserver, type StorageUpdate } from "./local-storage.js";

export { LocalStorageRegistry, localStorageOrigin } from "./local-storage.js";

export type StorageArea = StorageAreaLike;

export function createMemoryStorageArea(onChange?: (key: string | null, value: string | null) => void): StorageArea {
  return new StorageAreaState("about:blank", undefined, undefined, onChange).area;
}

/**
 * Per-(tab, origin) sessionStorage (RFC 0013): same-origin frames in a tab
 * share; cross-origin frames isolate. Owned by the TabSession so all contexts
 * in one tab resolve through ONE registry.
 */
export class SessionStorageRegistry {
  readonly #stores = new Map<string, StorageAreaState>();
  readonly #subscriptions = new Map<string, Promise<void>>();
  #revision = 0;
  #applying = false;

  constructor(private readonly onChange?: (origin: string, key: string | null, value: string | null) => void,
    private readonly link?: StorageLink) {}

  get revision(): number {
    return this.#revision;
  }

  #createStore(origin: string): StorageAreaState {
    return new StorageAreaState(origin, undefined, this.link, (key, value) => {
      this.#revision += 1;
      if (!this.#applying) this.onChange?.(origin, key, value);
    });
  }

  forOrigin(url: string, scope?: "inline"): StorageArea {
    const origin = localStorageOrigin(url);
    return this.#area(scope === undefined ? origin : `inline:${origin}`).area;
  }

  prime(url: string, scope?: "inline"): Promise<void> | undefined {
    if (this.link === undefined) return undefined;
    const origin = (scope ? "inline:" : "") + localStorageOrigin(url);
    const pending = this.#subscriptions.get(origin);
    if (pending !== undefined) return pending;
    const subscription = this.link.load(origin).then(entries => this.#area(origin).hydrate(entries)).catch((error: unknown) => {
      this.#subscriptions.delete(origin);
      throw error;
    });
    this.#subscriptions.set(origin, subscription);
    return subscription;
  }

  flush(): Promise<void> {
    return this.link?.flush?.() ?? Promise.resolve();
  }

  snapshotArea(origin: string): readonly (readonly [string, string])[] {
    return this.#stores.get(origin)?.entries() ?? [];
  }

  applyArea(origin: string, change: StorageMutation, source?: StorageObserver): StorageChange | null {
    return this.#area(origin).apply(change, source);
  }

  observeArea(origin: string, observer: StorageObserver): () => void {
    return this.#area(origin).observe(observer);
  }

  receive(update: Extract<StorageUpdate, { kind: "storage-update" }>): void {
    this.#area(update.origin).receive(update);
  }

  #area(origin: string): StorageAreaState {
    let store = this.#stores.get(origin);
    if (store === undefined) {
      store = this.#createStore(origin);
      this.#stores.set(origin, store);
    }
    return store;
  }

  /** Distinct origins with live stores (diagnostics). */
  get originCount(): number {
    return this.#stores.size;
  }

  /**
   * Serialize every origin's store (RFC: sessionStorage cloning — when a new
   * top-level browsing context is created by duplication/`_blank`, it starts
   * with a COPY of the opener's stores; afterwards the two diverge).
   */
  snapshot(): SessionStorageSnapshot {
    const areas: { origin: string; keys: string[]; values: string[] }[] = [];
    for (const [origin, store] of this.#stores) {
      const entries = store.entries();
      const keys = entries.map(([key]) => key);
      const values = entries.map(([, value]) => value);
      areas.push({ origin, keys, values });
    }
    return { areas };
  }

  /** Rebuild stores from `snapshot` — the clone starts equal, then diverges. */
  restore(snapshot: SessionStorageSnapshot): void {
    for (const area of snapshot.areas) {
      const store = this.#area(area.origin);
      const entries = new Map(store.entries());
      let changed = false;
      for (let index = 0; index < area.keys.length; index += 1) {
        const key = area.keys[index]!;
        const value = area.values[index]!;
        if (entries.get(key) === value) continue;
        entries.set(key, value);
        changed = true;
      }
      if (changed) {
        store.hydrate([...entries]);
        this.#revision += 1;
      }
    }
  }

  applyChange(origin: string, key: string | null, value: string | null): void {
    const area = this.#area(origin);
    this.#applying = true;
    try {
      area.commit({ key, newValue: value, url: origin });
    } finally {
      this.#applying = false;
    }
  }
}

/**
 * `window.open(url, target, features)` tokens (HTML §7.2 "rules for choosing
 * a navigable"): `popup`/`width`/`height`/`left`/`top` shape the chrome hint;
 * `noopener` returns null and severs opener linkage; `noreferrer` suppresses
 * Referer on the opened navigation.
 */
export interface WindowFeatures {
  readonly popup: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly left?: number;
  readonly top?: number;
  readonly noopener: boolean;
  readonly noreferrer: boolean;
}

const NUMERIC_FEATURE = /^-?\d+$/;

export function parseWindowFeatures(raw: string): WindowFeatures {
  const out: { [k: string]: string | boolean } = {};
  for (const token of raw.split(/[,\s]+/)) {
    if (token === "") continue;
    const eq = token.indexOf("=");
    const name = (eq === -1 ? token : token.slice(0, eq)).trim().toLowerCase();
    const value = eq === -1 ? "true" : token.slice(eq + 1).trim();
    // Bare name ⇒ true; yes/true ⇒ true; no/false/0 ⇒ false; else the value.
    out[name] =
      value === "" || /^(yes|true)$/i.test(value)
        ? true
        : /^(no|false|0)$/i.test(value)
          ? false
          : value;
  }
  const num = (k: string): number | undefined => {
    const v = out[k];
    if (v === undefined || typeof v === "boolean") return undefined;
    return NUMERIC_FEATURE.test(v) ? Number.parseInt(v, 10) : undefined;
  };
  const flag = (k: string): boolean => out[k] === true;
  const width = num("width");
  const height = num("height");
  return {
    // spec: any of popup/width/height/left/top present ⇒ popup-shaped request.
    popup:
      flag("popup") ||
      width !== undefined ||
      height !== undefined ||
      out["left"] !== undefined ||
      out["top"] !== undefined,
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
    ...(num("left") !== undefined ? { left: num("left")! } : {}),
    ...(num("top") !== undefined ? { top: num("top")! } : {}),
    // spec: noreferrer implies noopener — they travel together.
    noopener: flag("noopener") || flag("noreferrer"),
    noreferrer: flag("noreferrer"),
  };
}

/** Wire-friendly sessionStorage snapshot (origin → key/value pairs). */
export interface SessionStorageSnapshot {
  readonly areas: readonly {
    origin: string;
    keys: readonly string[];
    values: readonly string[];
  }[];
}

export interface SrcdocHistory {
  readonly html: string;
  readonly baseUrl: string;
  readonly requestUrl: string;
  readonly referrer: string;
  readonly referrerPolicy?: string;
}

/** One entry in the session history — what `history.back()` actually restores. */
export interface SessionEntry {
  /** The committed post-redirect URL (what the address bar shows). */
  readonly url: string;
  readonly title: string;
  /** Scroll position captured when the entry was left — restored on traverse. */
  readonly scrollY: number;
  /** `history.state` payload (pushState/replaceState). */
  readonly state: unknown;
  /**
   * Entries that share a `documentKey` are same-document — traversing between
   * them fires popstate/hashchange WITHOUT reloading (pushState hops).
   */
  readonly documentKey: number;
  /**
   * Joint-history identity (RFC 0013): unique per pushed entry, stable across
   * recordScroll/replaceCurrent spreads — the tab-level joint log references
   * entries by this id, immune to object replacement.
   */
  readonly stepId: number;
  readonly srcdoc?: SrcdocHistory;
}

/** Serializable form of one session entry — survives process restarts. */
export interface SessionEntrySnapshot {
  readonly url: string;
  readonly title: string;
  readonly scrollY: number;
  /** `history.state` as JSON — null when absent or unserializable. */
  readonly stateJson: string | null;
  /** Serialized so same-document (pushState) grouping survives a restart. */
  readonly docKey: number;
  readonly srcdoc?: SrcdocHistory;
}

/** Wire/disk-friendly whole-history snapshot (RFC: history persistence). */
export interface SessionHistorySnapshot {
  readonly entries: readonly SessionEntrySnapshot[];
  readonly index: number;
}

export function snapshotSessionEntry(entry: SessionEntry): SessionEntrySnapshot {
  let stateJson: string | null = null;
  try {
    if (entry.state !== null && entry.state !== undefined) stateJson = JSON.stringify(entry.state) ?? null;
  } catch {
    stateJson = null;
  }
  return {
    url: entry.url,
    title: entry.title,
    scrollY: entry.scrollY,
    stateJson,
    docKey: entry.documentKey,
    ...(entry.srcdoc === undefined ? {} : { srcdoc: entry.srcdoc }),
  };
}

/**
 * Type-only link to PageState (RFC 0012 bfcache): session.ts must not import
 * page.ts's runtime deps — the retained page is opaque to the history.
 */
export interface RetainedPage {
  /** Marker property — the history stores/returns it opaquely. */
  readonly url: string;
  readonly discard?: () => void;
}

/**
 * Init fields a submitted navigation can carry (RFC 0011): form POSTs ride a
 * real method+body through the owned redirect loop.
 */
export interface NavigationInit {
  readonly replace?: boolean;
  readonly method?: string;
  readonly body?: string;
  readonly contentType?: string;
  /** `a[download]` filename hint — set ⇒ download the target, don't navigate. */
  readonly download?: string;
  /** Referrer-policy override (window.open "noreferrer"). */
  readonly referrerPolicy?: string;
  readonly suppressAttachment?: boolean;
  readonly opaqueInitiator?: boolean;
  readonly initiator?: string;
  readonly initiatorAddressSpace?: AddressSpace;
  readonly navigationFromDocument?: boolean;
  readonly formActionPolicy?: string;
}

export type NewTabInit = NavigationInit & {
  readonly popup?: boolean;
  readonly width?: number;
  readonly height?: number;
  readonly name?: string | null;
  readonly scriptOpened?: boolean;
  readonly noopener?: boolean;
  readonly windowReferenceId?: string;
  readonly sandboxTokens?: string;
};

export type LoadNavigationOptions = Omit<NavigationInit, "download"> & {
  readonly navigationReferrer?: string;
  readonly redirectLimit?: number;
  readonly push?: boolean;
  readonly keepAlive?: boolean;
  readonly replaceLoadingDocument?: boolean;
};

const supersededNavigationMessage = "Navigation superseded";

export function supersededNavigation(): DOMException {
  return new DOMException(supersededNavigationMessage, "AbortError");
}

export function isSupersededNavigation(error: unknown): boolean {
  return error instanceof Error && error.message === supersededNavigationMessage;
}

export interface WindowMessageTransfer {
  readonly targetTabId: number;
  readonly fromTabId: number;
  readonly origin: string;
  readonly message: WindowMessage;
}

export interface WindowMessageEnvelope {
  readonly kind: "window-message";
  readonly transfer: WindowMessageTransfer;
}

export type AuxiliaryReferenceUpdate = { readonly kind: "auxiliary-window"; readonly referenceId: string } & (
  | { readonly state: "connected"; readonly tabId: number }
  | { readonly state: "ready" | "closed" }
);

export type AuxiliaryWindowUpdate = AuxiliaryReferenceUpdate |
  { readonly kind: "auxiliary-window"; readonly state: "opener-detached"; readonly openerTabId: number };

export interface WindowOpenerPolicy {
  readonly origin: string | null;
  readonly coop: string;
  readonly isolated: boolean;
}

export function crossesOpenerBoundary(previous: WindowOpenerPolicy | null, policy: WindowOpenerPolicy): boolean {
  return previous !== null && (previous.coop !== policy.coop || previous.isolated !== policy.isolated ||
    policy.coop !== "unsafe-none" && previous.origin !== policy.origin);
}

/** The traversal request the host queues when guest code calls history.go. */
export type NavigationIntent =
  | (NavigationInit & {
      readonly kind: "navigate";
      readonly url: string;
      readonly replace: boolean;
      readonly scrolledFragment?: { readonly document: NavigationDocument; readonly previousY: number };
    })
  | { readonly kind: "reload" }
  | { readonly kind: "close" }
  | { readonly kind: "traverse"; readonly delta: number }
  | { readonly kind: "push-state"; readonly url: string; readonly state: unknown; readonly scrollY?: number }
  | { readonly kind: "replace-state"; readonly url: string; readonly state: unknown };

/** Strip the fragment: two URLs differing ONLY by `#` are the same document. */
export function sameDocumentUrl(a: string, b: string): boolean {
  try {
    const ua = new URL(a);
    const ub = new URL(b);
    ua.hash = "";
    ub.hash = "";
    return ua.href === ub.href;
  } catch {
    return a.split("#")[0] === b.split("#")[0];
  }
}

export function fragmentOf(url: string): string | null {
  const i = url.indexOf("#");
  return i === -1 ? null : url.slice(i + 1);
}

/**
 * Structured session history (HTML §7.4). Entries carry scroll position and
 * document state so traversal restores what the user saw, and pushState hops
 * stay same-document.
 */
export class SessionHistory {
  #entries: SessionEntry[] = [];
  #index = -1;
  #nextDocumentKey = 1;
  #nextStepId = 1;
  #revision = 0;
  /**
   * RFC 0012 bfcache: live pages retained by the entry's documentKey (stable
   * across recordScroll/pushState entry replacement). LRU-capped; an evicted
   * or absent page means traversal falls back to reloading.
   */
  #retained = new Map<number, RetainedPage>();
  /** Max retained pages (bfcache size bound). */
  retainLimit = 3;
  #background = false;

  setBackground(background: boolean): void {
    this.#background = background;
    this.#trimRetained();
  }

  get length(): number {
    return this.#entries.length;
  }

  get index(): number {
    return this.#index;
  }

  get revision(): number {
    return this.#revision;
  }

  get current(): SessionEntry | undefined {
    return this.#index >= 0 ? this.#entries[this.#index] : undefined;
  }

  /** Read-only view — joint-log rebuild and tests iterate this. */
  get entries(): readonly SessionEntry[] {
    return this.#entries;
  }

  canGoBack(): boolean {
    return this.#index > 0;
  }

  canGoForward(): boolean {
    return this.#index >= 0 && this.#index < this.#entries.length - 1;
  }

  /** The entry `delta` steps away WITHOUT moving the index (beforeunload peek). */
  peek(delta: number): SessionEntry | undefined {
    const i = this.#index + delta;
    return i >= 0 && i < this.#entries.length ? this.#entries[i] : undefined;
  }

  /** The index of `entry` (by stable stepId), or -1 if it was truncated away. */
  locateEntry(entry: SessionEntry): number {
    return this.#entries.findIndex((e) => e.stepId === entry.stepId);
  }

  /** A full document load commits a NEW entry (truncating forward entries). */
  push(url: string, title: string, scrollY = 0, state: unknown = null, srcdoc?: SrcdocHistory): SessionEntry {
    const entry: SessionEntry = {
      url,
      title,
      scrollY,
      state,
      documentKey: this.#nextDocumentKey++,
      stepId: this.#nextStepId++,
      ...(srcdoc === undefined ? {} : { srcdoc }),
    };
    this.#truncateForward();
    this.#entries.push(entry);
    this.#index = this.#entries.length - 1;
    this.#revision += 1;
    return entry;
  }

  /**
   * pushState: a new entry sharing the CURRENT document — same-document
   * traversal between the two never reloads.
   */
  pushStateEntry(url: string, state: unknown, scrollY = 0): SessionEntry {
    const cur = this.current;
    const entry: SessionEntry = {
      url,
      title: cur?.title ?? "",
      scrollY,
      state,
      documentKey: cur?.documentKey ?? this.#nextDocumentKey++,
      stepId: this.#nextStepId++,
      ...(cur?.srcdoc === undefined ? {} : { srcdoc: cur.srcdoc }),
    };
    this.#truncateForward();
    this.#entries.push(entry);
    this.#index = this.#entries.length - 1;
    this.#revision += 1;
    return entry;
  }

  /** replace/replaceState: overwrite the current entry in place. */
  replaceCurrent(url: string, title?: string, state?: unknown): void {
    if (this.#index < 0) {
      this.push(url, title ?? "", 0, state ?? null);
      return;
    }
    const cur = this.#entries[this.#index]!;
    this.#entries[this.#index] = {
      ...cur,
      url,
      title: title ?? cur.title,
      state: state === undefined ? cur.state : state,
    };
    this.#revision += 1;
  }

  replaceDocument(url: string, title: string, srcdoc?: SrcdocHistory): SessionEntry {
    const current = this.current;
    if (current === undefined) return this.push(url, title, 0, null, srcdoc);
    const entry: SessionEntry = {
      url, title, scrollY: 0, state: null, documentKey: this.#nextDocumentKey++, stepId: current.stepId,
      ...(srcdoc === undefined ? {} : { srcdoc }),
    };
    this.#entries[this.#index] = entry;
    this.#revision += 1;
    return entry;
  }

  /** Remember where the user scrolled before leaving the entry. */
  recordScroll(scrollY: number): void {
    if (this.#index < 0) return;
    const cur = this.#entries[this.#index]!;
    if (cur.scrollY === scrollY) return;
    this.#entries[this.#index] = { ...cur, scrollY };
    this.#revision += 1;
  }

  /** Move by `delta` entries; returns the entry to activate (null = no move). */
  traverse(delta: number): SessionEntry | null {
    const next = this.#index + delta;
    if (next < 0 || next >= this.#entries.length) return null;
    this.#index = next;
    this.#revision += 1;
    return this.#entries[next]!;
  }

  /**
   * Serialize the entry list + cursor. `state` goes through JSON — payloads
   * that don't round-trip degrade to null (structured clone is broader than
   * JSON; a persisted store can't do better without a binary format).
   * `documentKey`s are exported as-is — `restore` remaps them to fresh keys
   * so same-document grouping survives without colliding with live keys.
   */
  snapshot(): SessionHistorySnapshot {
    return {
      entries: this.#entries.map(snapshotSessionEntry),
      index: this.#index,
    };
  }

  /**
   * Rebuild from a snapshot: retained pages are dropped (live VMs don't
   * serialize), documentKeys remap fresh (grouping preserved, no collision
   * with keys this history already minted), the index clamps into range.
   */
  restore(snapshot: SessionHistorySnapshot): void {
    this.clearRetained();
    this.#revision += 1;
    const docKeyMap = new Map<number, number>();
    this.#entries = snapshot.entries.map((e) => {
      let key = docKeyMap.get(e.docKey);
      if (key === undefined) {
        key = this.#nextDocumentKey++;
        docKeyMap.set(e.docKey, key);
      }
      let state: unknown = null;
      if (e.stateJson !== null) {
        try {
          state = JSON.parse(e.stateJson);
        } catch {
          state = null;
        }
      }
      return {
        url: e.url,
        title: e.title,
        scrollY: e.scrollY,
        state,
        documentKey: key,
        stepId: this.#nextStepId++,
        ...(e.srcdoc === undefined ? {} : { srcdoc: e.srcdoc }),
      };
    });
    this.#index =
      snapshot.index >= 0 && snapshot.index < this.#entries.length
        ? snapshot.index
        : this.#entries.length - 1;
  }

  /** Drop forward entries and any pages they retained (bfcache dies with them). */
  #truncateForward(): void {
    const dropped = this.#entries.slice(this.#index + 1);
    if (dropped.length === 0) return;
    this.#entries = this.#entries.slice(0, this.#index + 1);
    const survivingDocuments = new Set(this.#entries.map((entry) => entry.documentKey));
    for (const entry of dropped) {
      if (!survivingDocuments.has(entry.documentKey)) this.dropRetained(entry.documentKey);
    }
  }

  // ---- bfcache (RFC 0012) ----------------------------------------------------

  /**
   * Retain `page` on the CURRENT entry (about to be left). LRU: the oldest
   * retained page drops when the cap is exceeded.
   */
  stashPage(page: RetainedPage): void {
    const cur = this.current;
    if (cur === undefined || this.retainLimit <= 0) return;
    this.dropRetained(cur.documentKey);
    this.#retained.set(cur.documentKey, page);
    this.#trimRetained();
  }

  #trimRetained(): void {
    const limit = this.#background ? Math.min(this.retainLimit, 1) : this.retainLimit;
    while (this.#retained.size > limit) {
      const oldest = this.#retained.keys().next().value;
      if (oldest === undefined) break;
      this.dropRetained(oldest);
    }
  }

  /** Detach + return the page retained on `entry` (null = reload path). */
  takePage(entry: SessionEntry): RetainedPage | null {
    const page = this.#retained.get(entry.documentKey) ?? null;
    if (page !== null) this.#retained.delete(entry.documentKey);
    return page;
  }

  hasRetainedPage(documentKey: number): boolean {
    return this.#retained.has(documentKey);
  }

  /** Drop any page retained under `key` (reload discards the cached copy). */
  dropRetained(documentKey: number): void {
    const retained = this.#retained.get(documentKey);
    this.#retained.delete(documentKey);
    retained?.discard?.();
  }

  clearRetained(): void {
    for (const key of this.#retained.keys()) this.dropRetained(key);
  }

  /** Retained-page count (diagnostics/tests). */
  get retainedCount(): number {
    return this.#retained.size;
  }
}

/**
 * The guest↔host navigation bridge (RFC 0010). The sandbox's `location` and
 * `history` delegate here: state reads (`href`, `length`, `state`) reflect the
 * current entry synchronously — as the spec requires pushState to — while
 * navigations queue as {@link NavigationIntent}s the session drains after the
 * guest task completes (real navigation is asynchronous).
 */
export class SessionHost {
  documentCsp: CspContext | null = null;
  coop: Coop = "unsafe-none";
  coopReportOnly: ReportOnlyPolicy<Coop> | undefined;
  reportOpenerAccess: ((property: string) => void) | undefined;
  parentWindow: unknown;
  topWindow: unknown;
  credentialless = false;
  #addressSpace: AddressSpace | undefined;
  #activationExpires = 0;

  setDocumentCsp(csp: CspContext | null, addressSpace?: AddressSpace): void {
    this.documentCsp = csp;
    this.#addressSpace = addressSpace;
    this.#activationExpires = 0;
  }

  setOpenerPolicy(coop: Coop, reportOnly?: ReportOnlyPolicy<Coop>): void {
    this.coop = coop;
    this.coopReportOnly = reportOnly;
  }

  activate(): void {
    this.#activationExpires = performance.now() + 5000;
  }

  allowsTopNavigation(): boolean {
    return this.documentCsp?.allowsSandbox("allow-top-navigation") !== false ||
      (performance.now() < this.#activationExpires &&
        this.documentCsp.allowsSandbox("allow-top-navigation-by-user-activation"));
  }

  navigationInit(init: NavigationInit = {}): NavigationInit {
    return {
      ...init,
      initiator: this.currentUrl,
      navigationFromDocument: true,
      ...(this.#addressSpace !== undefined ? { initiatorAddressSpace: this.#addressSpace } : {}),
      ...(this.documentCsp?.allowsSandbox("allow-downloads") === false ? { suppressAttachment: true } : {}),
      ...(this.documentCsp?.allowsSandbox("allow-same-origin") === false ? { opaqueInitiator: true } : {}),
    };
  }

  openAuxiliary(url: string, init: NewTabInit = {}): void {
    const policy = this.documentCsp;
    if (policy?.allowsSandbox("allow-popups") === false) return;
    const sandboxTokens = policy?.allowsSandbox("allow-popups-to-escape-sandbox") === false
      ? [...policy.sandboxTokens!].join(" ") : undefined;
    this.onNewTab?.(url, {
      ...init,
      ...this.navigationInit(init),
      ...(policy?.sandboxTokens !== undefined ? { name: null } : {}),
      ...(sandboxTokens !== undefined ? { sandboxTokens } : {}),
      ...(this.credentialless ? { name: null, noopener: true } : {}),
    });
  }
  /** The committed URL guest `location.href` observes; mutated on commit. */
  currentUrl = "about:blank";
  /** `history.state` — mutated synchronously by pushState/replaceState. */
  currentState: unknown = null;
  /** `history.scrollRestoration` — "manual" suppresses scroll restore. */
  scrollRestoration: "auto" | "manual" = "auto";
  /**
   * RFC 0011: `target=_blank` — the tab owner installs this to open a real new
   * tab. Unset ⇒ the navigation stays in the current context.
   */
  onNewTab:
    | ((url: string, init?: NewTabInit) => void)
    | null = null;
  /**
   * RFC 0013: `target=_parent`/`_top` from a nested context delegates upward.
   * Unset ⇒ root context: navigates self.
   */
  navigateParent: ((url: string, init?: NavigationInit) => void) | null = null;
  navigateRoot: ((url: string, init?: NavigationInit) => void) | null = null;
  /**
   * RFC 0013: `target="name"` — the owning BrowsingContext resolves the name
   * against its child frames (name/id on the iframe element) and returns
   * true when it routed the navigation into that frame.
   */
  navigateNamed: ((url: string, name: string, init?: NavigationInit) => boolean) | null = null;
  /**
   * `window.open` (RFC 0013): synchronous — the owning context routes the
   * target and returns the opened window's proxy (or null for noopener /
   * un-marshallable remote tabs). Unset ⇒ `open` returns null.
   */
  onOpenWindow: ((url: string, target: string, features: string) => unknown) | null = null;
  /**
   * The caller's own WindowProxy (the sandbox's `window` object) — installed
   * when the navigation globals boot so `window.open(url,'_self')` returns
   * THE identical proxy the spec promises, not a fresh wrapper.
   */
  selfWindow: unknown = null;
  /**
   * The opener tab's id when this context lives in a script-opened tab —
   * feeds `window.opener` (null ⇒ no opener / noopener).
   */
  openerTabId: number | null = null;
  openerDisowned = false;
  /**
   * Whether this tab was created by `window.open` — only script-opened
   * contexts may `window.close()` themselves (HTML §7.2.1 "script-closable").
   */
  scriptOpened = false;
  /** The owning tab's id — tags outbound cross-tab postMessages. */
  tabId = 0;
  /** Shell hook: a script-opened tab asks to be closed (`window.close`). */
  onCloseTab: (() => void) | null = null;
  /**
   * Cross-tab postMessage sink: the message is tagged with this tab's id and
   * routed by the shell to `targetTabId`'s renderer (worker→worker messaging
   * is always mediated by the browser process).
   */
  onPostMessageRemote: ((msg: WindowMessageTransfer) => void) | null = null;
  #historyLength = 0;
  #intents: NavigationIntent[] = [];
  #document: NavigationDocument | null = null;
  publishWindow?: NonNullable<NavigationHost["publishWindow"]>;
  hasDocumentView?: NonNullable<NavigationHost["hasDocumentView"]>;
  windowViewFor?: NonNullable<NavigationHost["windowViewFor"]>;
  windowName?: string;
  onWindowNameChange?: (name: string) => void;
  windowReferenceFor?: (tabId: number) => object | undefined;

  setWindowName(name: string): void {
    if (this.windowName === name) return;
    this.windowName = name;
    this.onWindowNameChange?.(name);
  }

  get navigationDocument(): NavigationDocument | null {
    return this.#document;
  }

  get historyLength(): number {
    return this.#historyLength;
  }

  setHistoryLength(n: number): void {
    this.#historyLength = n;
  }

  /** Commit a navigation: the visible URL/state now reflect the new entry. */
  commit(url: string, state: unknown = null, document?: NavigationDocument | null): void {
    if (document !== undefined) this.#document = document;
    this.currentUrl = url;
    this.currentState = state;
    this.#document?.setDocumentUrl(url);
  }

  get intents(): readonly NavigationIntent[] {
    return this.#intents;
  }

  drainIntents(): NavigationIntent[] {
    const out = this.#intents;
    this.#intents = [];
    return out;
  }

  // ---- location delegation -------------------------------------------------

  assign(url: string): void {
    this.submitFromDocument(url);
  }

  replace(url: string): void {
    this.submitFromDocument(url, { replace: true });
  }

  submitFromDocument(url: string, init: NavigationInit = {}): void {
    if (init.download !== undefined && this.documentCsp?.allowsSandbox("allow-downloads") === false) return;
    this.submit(url, this.navigationInit(init));
  }

  /**
   * Queue a navigation with full init (RFC 0011) — activation behavior and
   * form submission call this with the resolved target semantics applied by
   * the caller (target already dispatched to new-tab/parent/root).
   */
  submit(url: string, init: NavigationInit = {}): void {
    const abs = this.resolve(url);
    if (abs === null) return;
    const document = this.#document;
    const fragment = fragmentOf(abs);
    const previousY = document !== null && fragment !== null && init.navigationFromDocument === true &&
        (init.method ?? "GET").toUpperCase() === "GET" && init.download === undefined &&
        sameDocumentUrl(abs, this.currentUrl) ? document.navigationScrollY : undefined;
    const scrolledFragment = previousY !== undefined && document !== null ? { document, previousY } : undefined;
    this.#intents.push({
      kind: "navigate",
      url: abs,
      replace: init.replace ?? false,
      ...(scrolledFragment === undefined ? {} : { scrolledFragment }),
      ...(init.method !== undefined ? { method: init.method } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
      ...(init.contentType !== undefined ? { contentType: init.contentType } : {}),
      ...(init.download !== undefined ? { download: init.download } : {}),
      ...(init.referrerPolicy !== undefined ? { referrerPolicy: init.referrerPolicy } : {}),
      ...(init.suppressAttachment === true ? { suppressAttachment: true } : {}),
      ...(init.opaqueInitiator === true ? { opaqueInitiator: true } : {}),
      ...(init.formActionPolicy !== undefined ? { formActionPolicy: init.formActionPolicy } : {}),
      ...(init.initiator !== undefined ? { initiator: init.initiator } : {}),
      ...(init.initiatorAddressSpace !== undefined ? { initiatorAddressSpace: init.initiatorAddressSpace } : {}),
      ...(init.navigationFromDocument === true ? { navigationFromDocument: true } : {}),
    });
    if (scrolledFragment !== undefined) {
      if (abs !== this.currentUrl) this.commit(abs);
      scrolledFragment.document.scrollToFragment(fragmentTarget(scrolledFragment.document.dom, fragment));
    }
  }

  /**
   * Target-dispatching navigation (RFC 0011): `_blank` → new-tab hook (or
   * self when no tab strip), `_parent`/`_top` → delegate upward when nested.
   */
  navigateTarget(url: string, target: string, init: NavigationInit = {}): void {
    // `a[download]` wins over target — a download never opens a context.
    if (init.download !== undefined) {
      this.submitFromDocument(url, init);
      return;
    }
    const t = target.toLowerCase();
    if (t === "_blank" && this.onNewTab !== null) {
      const abs = this.resolve(url);
      if (abs !== null) this.openAuxiliary(abs, init);
      return;
    }
    if (t === "_parent" && this.navigateParent !== null) {
      const abs = this.resolve(url);
      if (abs !== null) this.navigateParent(abs, this.navigationInit(init));
      return;
    }
    if (t === "_top" && this.navigateRoot !== null) {
      const abs = this.resolve(url);
      if (abs !== null) this.navigateRoot(abs, this.navigationInit(init));
      return;
    }
    if (target === (this.selfWindow as { name?: unknown } | null | undefined)?.name) {
      this.submitFromDocument(url, init);
      return;
    }
    if (
      t !== "_self" &&
      t !== "_parent" &&
      t !== "_top" &&
      t !== "_blank" &&
      this.navigateNamed !== null
    ) {
      const abs = this.resolve(url);
      if (abs !== null && this.navigateNamed(abs, target, this.navigationInit(init))) return;
      // Unknown name ⇒ create a named traversable which LATER opens with the
      // same name reuse (HTML §7.1.2.3 "rules for choosing a navigable").
      if (abs !== null && this.onNewTab !== null) {
        this.openAuxiliary(abs, { ...init, name: target });
        return;
      }
    }
    this.submitFromDocument(url, init);
  }

  reload(): void {
    this.#intents.push({ kind: "reload" });
  }

  /**
   * `window.close()` — queues a close intent so it applies after the current
   * task like every other navigation-affecting op. Spec gate: only
   * script-opened contexts may close themselves (`scriptOpened`).
   */
  closeWindow(): void {
    if (!this.scriptOpened) return; // non-script-closable — silently ignored
    this.#intents.push({ kind: "close" });
  }

  /**
   * `window.opener.postMessage` / `e.source.postMessage` — the payload is
   * JSON-cloned (structured clone can't cross our process boundary) and
   * queued for the shell to route to the target tab's renderer.
   */
  postMessageRemote(targetTabId: number, data: unknown, targetOrigin?: unknown, transfer?: unknown): void {
    const message = prepareWindowMessage(data, targetOrigin, transfer);
    if (this.onPostMessageRemote === null) {
      disposeMessage(message.packet);
      return;
    }
    const origin = this.documentCsp?.allowsSandbox("allow-same-origin") !== false && URL.canParse(this.currentUrl)
      ? new URL(this.currentUrl).origin : "null";
    this.onPostMessageRemote({
      targetTabId,
      fromTabId: this.tabId,
      origin,
      message,
    });
  }

  /** `window.focus()` on this window — asks the shell to activate our tab. */
  focusWindow(): void {
    this.onFocusRequest?.(this.tabId);
  }

  /** `opener.focus()` / `e.source.focus()` — focus a REMOTE tab via shell. */
  focusRemote(targetTabId: number): void {
    this.onFocusRequest?.(targetTabId);
  }

  /**
   * Shell hook: a `window.focus()` target (this tab or a remote one) asks to
   * become active — the tab strip's `select` answers it.
   */
  onFocusRequest: ((tabId: number) => void) | null = null;

  /**
   * `window.open` — synchronous per spec (the return value is a WindowProxy,
   * not a promise). The caller's context routes target + features.
   */
  openWindow(
    url: string | undefined,
    target: string | undefined,
    features: string | undefined,
  ): unknown {
    const raw = url ?? "";
    const absolute = raw === "" ? "" : this.resolve(raw);
    if (absolute === null) return null;
    return this.onOpenWindow?.(absolute, target ?? "_blank", features ?? "") ?? null;
  }

  /** `location.hash = x` — resolves to a same-document navigate when possible. */
  setHash(fragment: string): void {
    if (!URL.canParse(this.currentUrl)) return;
    const target = new URL(this.currentUrl);
    const previous = target.hash;
    target.hash = `#${fragment.replace(/^#/, "")}`;
    if (target.hash === previous) return;
    this.assign(target.href);
    if (this.#document?.navigationScrollY === undefined) this.commit(target.href);
  }

  // ---- history delegation --------------------------------------------------

  back(): void {
    this.#intents.push({ kind: "traverse", delta: -1 });
  }

  forward(): void {
    this.#intents.push({ kind: "traverse", delta: 1 });
  }

  go(delta = 0): void {
    if (delta === 0) {
      this.#intents.push({ kind: "reload" });
      return;
    }
    this.#intents.push({ kind: "traverse", delta });
  }

  /**
   * pushState (HTML §7.4.1.2): synchronously updates the visible URL and state
   * WITHOUT fetching — the URL change is observable immediately. Queues an
   * intent so the session commits the new history entry after the task.
   *
   * @throws TypeError-style on cross-origin targets (spec SecurityError).
   */
  pushState(state: unknown, url: string | null | undefined): void {
    const abs = this.#resolveHistoryUrl(url);
    if (abs === null || !this.sameOrigin(abs)) {
      throw new DOMExceptionShim(
        `pushState cannot create a history entry for a different origin: ${url}`,
      );
    }
    this.commit(abs, state);
    const scrollY = this.#document?.navigationScrollY;
    this.#intents.push({ kind: "push-state", url: abs, state, ...(scrollY === undefined ? {} : { scrollY }) });
  }

  replaceState(state: unknown, url: string | null | undefined): void {
    const abs = this.#resolveHistoryUrl(url);
    if (abs === null || !this.sameOrigin(abs)) {
      throw new DOMExceptionShim(
        `replaceState cannot rewrite a history entry to a different origin: ${url}`,
      );
    }
    this.commit(abs, state);
    this.#intents.push({ kind: "replace-state", url: abs, state });
  }

  #resolveHistoryUrl(url: string | null | undefined): string | null {
    if (url === null || url === undefined || url === "") return this.currentUrl;
    const base = this.#document?.baseUrl ?? this.currentUrl;
    return URL.canParse(url, base) ? new URL(url, base).href : null;
  }

  private resolve(url: string): string | null {
    try {
      return new URL(url, this.currentUrl).href;
    } catch {
      // `about:`-scheme and other non-hierarchical bases aren't URL-parseable
      // — an absolute input still resolves, a relative one is dropped (same
      // as the DOM's behavior resolving against an opaque base).
      try {
        return new URL(url).href;
      } catch {
        return null;
      }
    }
  }

  private sameOrigin(url: string): boolean {
    try {
      const a = new URL(this.currentUrl);
      const b = new URL(url);
      if (a.origin !== "null" && b.origin !== "null") return a.origin === b.origin;
      return a.protocol === b.protocol && a.host === b.host;
    } catch {
      return false;
    }
  }
}

/**
 * A SecurityError thrown where the spec throws `SecurityError` DOMException —
 * we don't carry the DOMException class into the app layer, so the shim names
 * it for guest-visible fidelity.
 */
export class DOMExceptionShim extends Error {
  override readonly name = "SecurityError";
}
