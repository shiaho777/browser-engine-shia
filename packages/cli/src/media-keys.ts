import { randomBytes } from "node:crypto";
import { types } from "node:util";
import { coerceGuestString, DOMException, Event, EventTarget, type EventInit } from "@browser-engine/guest";

const clearKeySystem = "org.w3.clearkey";
const commonPssh = "1077efecc0b24d02ace33c1e52e2fb4b";
const construct = Symbol();
const maxMessageBytes = 1024 * 1024;
const maxKeys = 256;
type ClosedReason = "closed-by-application" | "internal-error";
type SessionEventHandler = ((evt: Event) => void) | null;
type Requirements = "optional" | "required" | "not-allowed";

interface Capability {
  readonly contentType: string;
  readonly robustness: string;
  readonly encryptionScheme: "cenc" | null;
}

interface Configuration {
  readonly label: string;
  readonly initDataTypes: string[];
  readonly distinctiveIdentifier: Requirements;
  readonly persistentState: Requirements;
  readonly sessionTypes: string[];
  readonly audioCapabilities: Capability[];
  readonly videoCapabilities: Capability[];
}

function dictionary(value: unknown): Record<string, unknown> {
  if (value == null) return {};
  if (typeof value !== "object") throw new TypeError("Expected a dictionary");
  return value as Record<string, unknown>;
}

function sequence(value: unknown): unknown[] {
  if (value == null || (typeof value !== "object" && typeof value !== "function") ||
    typeof (value as Iterable<unknown>)[Symbol.iterator] !== "function") throw new TypeError("Expected a sequence");
  return Array.from(value as Iterable<unknown>);
}

function requirement(value: unknown): Requirements {
  const text = value === undefined ? "optional" : coerceGuestString(value);
  if (text === "optional" || text === "required" || text === "not-allowed") return text;
  throw new TypeError("Invalid MediaKeys requirement");
}

function selectConfiguration(candidate: unknown, supports: (mime: string) => boolean): Configuration | null {
  const config = dictionary(candidate);
  const label = config["label"] === undefined ? "" : coerceGuestString(config["label"]);
  const identifiers = requirement(config["distinctiveIdentifier"]);
  const persistence = requirement(config["persistentState"]);
  const types = config["initDataTypes"] === undefined ? [] : sequence(config["initDataTypes"]).map(coerceGuestString);
  const sessions = config["sessionTypes"] === undefined ? ["temporary"] : sequence(config["sessionTypes"]).map(coerceGuestString);
  const initDataTypes = types.filter((type) => type === "cenc" || type === "keyids");
  if (identifiers === "required" || persistence === "required" || sessions.some((type) => type !== "temporary") ||
    (types.length > 0 && initDataTypes.length === 0)) return null;
  const selectCapabilities = (type: "audio" | "video"): Capability[] | null => {
    const raw = config[`${type}Capabilities`];
    const items = raw === undefined ? [] : sequence(raw);
    const supported: Capability[] = [];
    for (const item of items) {
      const entry = dictionary(item);
      const contentType = entry["contentType"] === undefined ? "" : coerceGuestString(entry["contentType"]);
      const robustness = entry["robustness"] === undefined ? "" : coerceGuestString(entry["robustness"]);
      const scheme = entry["encryptionScheme"] == null ? null : coerceGuestString(entry["encryptionScheme"]);
      if (robustness !== "" || (scheme !== null && scheme !== "cenc") ||
        contentType.split(";", 1)[0]?.trim().toLowerCase() !== `${type}/mp4` || !supports(contentType)) continue;
      supported.push({ contentType, robustness, encryptionScheme: scheme });
    }
    return items.length > 0 && supported.length === 0 ? null : supported;
  };
  const audioCapabilities = selectCapabilities("audio");
  const videoCapabilities = selectCapabilities("video");
  if (audioCapabilities === null || videoCapabilities === null) return null;
  return { label, initDataTypes, sessionTypes: sessions, distinctiveIdentifier: "not-allowed", persistentState: "not-allowed",
    audioCapabilities, videoCapabilities };
}

function copyBuffer(value: unknown, limit = maxMessageBytes): Uint8Array<ArrayBuffer> {
  let buffer: ArrayBuffer;
  let offset = 0;
  let length: number;
  if (types.isArrayBuffer(value)) {
    buffer = value;
    length = value.byteLength;
  } else if (ArrayBuffer.isView(value) && types.isArrayBuffer(value.buffer)) {
    buffer = value.buffer;
    offset = value.byteOffset;
    length = value.byteLength;
  } else throw new TypeError("Expected a BufferSource");
  if (length > limit) throw new TypeError("Media key message exceeds the size limit");
  return new Uint8Array(buffer, offset, length).slice();
}

function jsonMessage(bytes: Uint8Array): Record<string, unknown> {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  try {
    const value: unknown = JSON.parse(text);
    if (Array.isArray(value) || value == null || typeof value !== "object") throw new TypeError();
    return dictionary(value);
  } catch { throw new TypeError("Invalid Clear Key message"); }
}

function base64url(value: unknown): string | null {
  if (typeof value !== "string" || value.length > 684 || !/^[A-Za-z0-9_-]+$/.test(value)) return null;
  const bytes = Buffer.from(value, "base64url");
  return bytes.byteLength > 0 && bytes.toString("base64url") === value ? value : null;
}

function initializationKids(type: string, bytes: Uint8Array): readonly string[] {
  if (type === "keyids") {
    const { kids } = jsonMessage(bytes);
    if (!Array.isArray(kids) || kids.length === 0 || kids.length > maxKeys) throw new TypeError("Invalid Key IDs initialization data");
    const ids: string[] = [];
    for (const id of kids) {
      const kid = base64url(id);
      if (kid === null) throw new TypeError("Invalid Clear Key ID");
      ids.push(kid);
    }
    return [...new Set(ids)];
  }
  if (type !== "cenc") throw new DOMException("Unsupported initialization data type", "NotSupportedError");
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  for (let offset = 0; offset + 8 <= data.byteLength;) {
    const size = data.readUInt32BE(offset);
    const end = offset + size;
    if (size < 32 || end > data.byteLength || data.toString("ascii", offset + 4, offset + 8) !== "pssh") break;
    if (data[offset + 8] === 1 && data.toString("hex", offset + 12, offset + 28) === commonPssh) {
      const count = data.readUInt32BE(offset + 28);
      if (count === 0 || count > maxKeys || offset + 36 + 16 * count > end) break;
      const ids: string[] = [];
      for (let i = offset + 32; i < offset + 32 + 16 * count; i += 16) ids.push(data.toString("base64url", i, i + 16));
      return [...new Set(ids)];
    }
    offset = end;
  }
  throw new DOMException("No common protection system header", "NotSupportedError");
}

class MediaKeyMessageEvent extends Event {
  readonly messageType: "license-request" | "license-renewal" | "license-release" | "individualization-request";
  readonly message: ArrayBuffer;
  constructor(type: string, init: EventInit & { messageType: MediaKeyMessageEvent["messageType"]; message: ArrayBuffer }) {
    super(type, init);
    this.messageType = init.messageType;
    this.message = copyBuffer(init.message).buffer;
  }
}

export class MediaEncryptedEvent extends Event {
  readonly initDataType: string;
  readonly initData: ArrayBuffer | null;
  constructor(type: string, init: EventInit & { initDataType?: string; initData?: ArrayBuffer | null } = {}) {
    super(type, init);
    this.initDataType = init.initDataType === undefined ? "" : coerceGuestString(init.initDataType);
    this.initData = init.initData == null ? null : copyBuffer(init.initData).buffer;
  }
}

class MediaKeyStatusMap {
  readonly #keys: ReadonlyMap<string, Buffer>;
  constructor(token: symbol, keys: ReadonlyMap<string, Buffer>) {
    if (token !== construct) throw new TypeError("Illegal constructor");
    this.#keys = keys;
  }
  get size(): number { return this.#keys.size; }
  has(keyId: unknown): boolean { return this.#keys.has(Buffer.from(copyBuffer(keyId, 512)).toString("base64url")); }
  get(keyId: unknown): "usable" | undefined { return this.has(keyId) ? "usable" : undefined; }
  *entries(): IterableIterator<[ArrayBuffer, "usable"]> {
    for (const id of this.#keys.keys()) yield [Uint8Array.from(Buffer.from(id, "base64url")).buffer, "usable"];
  }
  *keys(): IterableIterator<ArrayBuffer> { for (const [id] of this.entries()) yield id; }
  *values(): IterableIterator<"usable"> { for (const [, status] of this.entries()) yield status; }
  [Symbol.iterator](): IterableIterator<[ArrayBuffer, "usable"]> { return this.entries(); }
  forEach(callback: (value: "usable", key: ArrayBuffer, map: MediaKeyStatusMap) => void, thisArg?: unknown): void {
    if (typeof callback !== "function") throw new TypeError("Expected a callback");
    for (const [key, value] of this.entries()) callback.call(thisArg, value, key, this);
  }
}

const sessionStates = new WeakMap<MediaKeySession, { readonly keys: Map<string, Buffer>; close: (reason: ClosedReason) => void }>();
const mediaKeysStates = new WeakMap<MediaKeys, { readonly sessions: Set<MediaKeySession>; readonly listeners: Set<() => void> }>();

class MediaKeySession extends EventTarget {
  #new = true;
  #callable = false;
  #closed = false;
  #sessionId = "";
  #resolveClosed!: (reason: ClosedReason) => void;
  readonly #closedPromise = new Promise<ClosedReason>((resolve) => { this.#resolveClosed = resolve; });
  readonly #keys = new Map<string, Buffer>();
  readonly #statuses = new MediaKeyStatusMap(construct, this.#keys);
  readonly #owner: MediaKeys;
  onmessage: SessionEventHandler = null;
  onkeystatuseschange: SessionEventHandler = null;

  constructor(token: symbol, owner: MediaKeys) {
    super();
    if (token !== construct || !mediaKeysStates.has(owner)) throw new TypeError("Illegal constructor");
    this.#owner = owner;
    sessionStates.set(this, { keys: this.#keys, close: (reason) => this.#finish(reason) });
  }

  get closed(): Promise<ClosedReason> { return this.#closedPromise; }
  get sessionId(): string { return this.#sessionId; }
  get expiration(): number { return NaN; }
  get keyStatuses(): MediaKeyStatusMap { return this.#statuses; }

  #signal(event: Event): void {
    setTimeout(() => {
      if (this.#closed && event.type === "message") return;
      event._setTrusted(true);
      this.dispatchEvent(event);
      const handler = event.type === "message" ? this.onmessage : this.onkeystatuseschange;
      try { handler?.call(this, event); } catch { return; }
    }, 0);
  }

  #changed(): void {
    this.#signal(new Event("keystatuseschange"));
    for (const listener of mediaKeysStates.get(this.#owner)?.listeners ?? []) listener();
  }

  async generateRequest(initDataType: string, initData: unknown): Promise<void> {
    if (!this.#new || this.#closed) throw new DOMException("Session has already been initialized", "InvalidStateError");
    this.#new = false;
    const type = coerceGuestString(initDataType);
    const data = copyBuffer(initData);
    if (type === "" || data.byteLength === 0) throw new TypeError("Initialization data cannot be empty");
    await Promise.resolve();
    if (this.#closed) throw new DOMException("Session was closed", "InvalidStateError");
    const kids = initializationKids(type, data);
    this.#sessionId = String(randomBytes(4).readUInt32BE());
    this.#callable = true;
    this.#signal(new MediaKeyMessageEvent("message", { messageType: "license-request",
      message: new TextEncoder().encode(JSON.stringify({ kids, type: "temporary" })).buffer }));
  }

  async update(response: unknown): Promise<void> {
    if (!this.#callable || this.#closed) throw new DOMException("Session is not active", "InvalidStateError");
    const data = copyBuffer(response);
    await Promise.resolve();
    if (this.#closed) throw new DOMException("Session was closed", "InvalidStateError");
    const { keys, type } = jsonMessage(data);
    if (!Array.isArray(keys) || keys.length === 0 || keys.length > maxKeys || (type !== undefined && type !== "temporary")) {
      throw new TypeError("Invalid Clear Key license");
    }
    const safeKeys = new Map<string, Buffer>();
    for (const key of keys) {
      const item = dictionary(key);
      const id = base64url(item["kid"]);
      const encoded = base64url(item["k"]);
      if (item["kty"] !== "oct" || id === null || encoded === null) throw new TypeError("Invalid Clear Key license entry");
      const bytes = Buffer.from(encoded, "base64url");
      if (bytes.byteLength !== 16) throw new TypeError("Invalid AES key length");
      safeKeys.set(id, bytes);
    }
    if (new Set([...this.#keys.keys(), ...safeKeys.keys()]).size > maxKeys) throw new TypeError("Too many session keys");
    for (const [id, key] of safeKeys) {
      this.#keys.get(id)?.fill(0);
      this.#keys.set(id, key);
    }
    this.#changed();
  }

  async load(sessionId: string): Promise<boolean> {
    if (!this.#new || this.#closed) throw new DOMException("Session has already been initialized", "InvalidStateError");
    this.#new = false;
    if (coerceGuestString(sessionId) === "") throw new TypeError("The session ID cannot be empty");
    return Promise.reject(new TypeError("Temporary sessions cannot be loaded"));
  }

  remove(): Promise<void> {
    if (!this.#callable || this.#closed) return Promise.reject(new DOMException("Session is not active", "InvalidStateError"));
    return Promise.reject(new TypeError("Temporary sessions cannot be removed"));
  }

  async close(): Promise<void> {
    if (this.#closed) return;
    if (!this.#callable) throw new DOMException("Session is not active", "InvalidStateError");
    this.#finish("closed-by-application");
    await this.#closedPromise;
  }

  #finish(reason: ClosedReason): void {
    this.#closed = true;
    this.#callable = false;
    for (const key of this.#keys.values()) key.fill(0);
    this.#keys.clear();
    mediaKeysStates.get(this.#owner)?.sessions.delete(this);
    this.#resolveClosed(reason);
    if (reason === "closed-by-application") this.#changed();
  }
}

export class MediaKeys {
  constructor(token: symbol) {
    if (token !== construct) throw new TypeError("Illegal constructor");
    mediaKeysStates.set(this, { sessions: new Set(), listeners: new Set() });
  }

  createSession(type = "temporary"): MediaKeySession {
    if (coerceGuestString(type) !== "temporary") throw new DOMException("Only temporary sessions are available", "NotSupportedError");
    const sessions = mediaKeysStates.get(this)!.sessions;
    if (sessions.size >= 64) throw new DOMException("Too many active media key sessions", "QuotaExceededError");
    const session = new MediaKeySession(construct, this);
    sessions.add(session);
    return session;
  }

  async setServerCertificate(certificate: unknown): Promise<boolean> {
    if (copyBuffer(certificate).byteLength === 0) throw new TypeError("Certificate cannot be empty");
    return Promise.resolve(false);
  }

  getStatusForPolicy(): Promise<"usable"> { return Promise.resolve("usable"); }
}

class MediaKeySystemAccess {
  readonly #configuration: Configuration;
  readonly #createKeys: () => MediaKeys;
  constructor(token: symbol, configuration: Configuration, createKeys: () => MediaKeys) {
    if (token !== construct) throw new TypeError("Illegal constructor");
    this.#configuration = configuration;
    this.#createKeys = createKeys;
  }
  get keySystem(): string { return clearKeySystem; }
  getConfiguration(): Configuration { return structuredClone(this.#configuration); }
  createMediaKeys(): Promise<MediaKeys> { return Promise.resolve().then(this.#createKeys); }
}

export function observeMediaKeys(keys: MediaKeys, listener: () => void): () => void {
  const listeners = mediaKeysStates.get(keys)!.listeners;
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function clearKeyForIds(keys: MediaKeys, ids: readonly string[]): Buffer | null {
  let shared: Buffer | undefined;
  for (const id of ids) {
    let found: Buffer | undefined;
    for (const session of mediaKeysStates.get(keys)?.sessions ?? []) {
      found = sessionStates.get(session)?.keys.get(id);
      if (found !== undefined) break;
    }
    if (found === undefined || (shared !== undefined && !found.equals(shared))) return null;
    shared = found;
  }
  return shared ?? null;
}

export function createMediaKeysApi(available: boolean | (() => boolean), permitted: boolean, supports: (mime: string) => boolean) {
  const owned = new Set<MediaKeys>();
  let disposed = false;
  return {
    globals: { MediaKeySystemAccess, MediaKeys, MediaKeySession, MediaKeyStatusMap, MediaKeyMessageEvent, MediaEncryptedEvent },
    owns: (keys: MediaKeys): boolean => owned.has(keys),
    async request(this: void, keySystem: string, configurations: unknown): Promise<MediaKeySystemAccess> {
      const name = coerceGuestString(keySystem);
      const candidates = sequence(configurations);
      if (name === "" || candidates.length === 0) throw new TypeError("A key system and configurations are required");
      if (!permitted) throw new DOMException("Encrypted media is blocked by document policy", "SecurityError");
      if (disposed || name !== clearKeySystem || !(typeof available === "function" ? available() : available)) throw new DOMException("Unsupported key system", "NotSupportedError");
      for (const candidate of candidates) {
        const config = selectConfiguration(candidate, supports);
        if (config === null) continue;
        return Promise.resolve(new MediaKeySystemAccess(construct, config, () => {
          if (disposed) throw new DOMException("Document is inactive", "InvalidStateError");
          const keys = new MediaKeys(construct);
          owned.add(keys);
          return keys;
        }));
      }
      throw new DOMException("No supported key system configuration", "NotSupportedError");
    },
    dispose(): void {
      disposed = true;
      for (const keys of owned) {
        const state = mediaKeysStates.get(keys)!;
        for (const session of state.sessions) sessionStates.get(session)?.close("internal-error");
        state.listeners.clear();
      }
      owned.clear();
    },
  };
}
