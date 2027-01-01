import { Script, type Context } from "node:vm";
import { types } from "node:util";
import { MessageChannel as NativeChannel, MessagePort as NativePort } from "node:worker_threads";
import {
  coerceGuestString, DOMException, EventTarget, getGuestBlobData, makeBlobClass, makeFileClass, MessageEvent,
} from "@browser-engine/guest/transport";
import { defaultImageData, imageDataObject, type CanvasImageData, type CanvasImageDataConstructor } from "./image-data.js";

type BlobData = NonNullable<ReturnType<typeof getGuestBlobData>>;
type ImageDataPixels = Pick<CanvasImageData, "data" | "width" | "height">;
type DOMExceptionData = Pick<DOMException, "name" | "message">;

export interface MessagePacket {
  readonly data: unknown;
  readonly ports: readonly NativePort[];
  readonly blobs: ReadonlyMap<object, BlobData>;
  readonly images?: ReadonlyMap<object, ImageDataPixels>;
  readonly domExceptions?: ReadonlyMap<object, DOMExceptionData>;
  readonly portQueues: readonly (readonly MessagePacket[])[];
}

export interface WindowMessage {
  readonly targetOrigin: string;
  readonly packet: MessagePacket;
}

export interface MessageChannelDeps {
  readonly schedule: (fn: () => void) => void;
}

interface MessageRealm extends MessageChannelDeps {
  constructors?: Readonly<Record<string, { readonly prototype: object }>>;
  window?: unknown;
  readonly Port?: typeof MessagePort;
  readonly ports?: Set<WeakRef<MessagePort>>;
  disposed?: boolean;
  readonly Blob?: ReturnType<typeof makeBlobClass>;
  readonly File?: ReturnType<typeof makeFileClass>;
  readonly ImageData?: CanvasImageDataConstructor;
}

const realms = new WeakMap<object, MessageRealm>();
const handles = new WeakMap<object, NativePort>();
const queues = new WeakMap<object, MessagePacket[]>();
interface PortRegistration {
  readonly ports: Set<WeakRef<MessagePort>>;
  readonly reference: WeakRef<MessagePort>;
}
const registeredPorts = new WeakMap<object, PortRegistration>();
const collectedPorts = new FinalizationRegistry<PortRegistration>(({ ports, reference }) => ports.delete(reference));
const brandedPorts = new WeakSet<object>();
const portBrand = Symbol("MessagePort");
const mainRealm: MessageRealm = { schedule: queueMicrotask };

function unregisterPort(port: object): void {
  const registration = registeredPorts.get(port);
  if (registration === undefined) return;
  registration.ports.delete(registration.reference);
  registeredPorts.delete(port);
  collectedPorts.unregister(port);
}

function cloneError(message: string): DOMException {
  return new DOMException(message, "DataCloneError");
}

function cloneableBuffer(value: object): boolean {
  return types.isArrayBuffer(value) || (ArrayBuffer.isView(value) && !types.isSharedArrayBuffer(value.buffer));
}

function encodeData(
  value: unknown,
  ports: ReadonlyMap<object, NativePort>,
  records: { blobs: Map<object, BlobData>; images: Map<object, ImageDataPixels>; domExceptions?: Map<object, DOMExceptionData> },
  seen = new Map<object, unknown>(),
): unknown {
  if ((typeof value !== "object" || value === null) && typeof value !== "function") return value;
  if (brandedPorts.has(value)) {
    const port = ports.get(value);
    if (port === undefined) throw cloneError("A MessagePort must be transferred");
    return port;
  }
  if (seen.has(value)) return seen.get(value);
  if (
    typeof value === "function" || types.isProxy(value) || types.isPromise(value) ||
    types.isWeakMap(value) || types.isWeakSet(value) || types.isSharedArrayBuffer(value) ||
    (ArrayBuffer.isView(value) && types.isSharedArrayBuffer(value.buffer)) || value instanceof NativePort
  ) throw cloneError("The value cannot be cloned");
  const blob = getGuestBlobData(value);
  if (blob !== undefined) {
    const placeholder = {};
    seen.set(value, placeholder);
    records.blobs.set(placeholder, blob);
    return placeholder;
  }
  if (imageDataObject(value)) {
    const placeholder = {};
    seen.set(value, placeholder);
    records.images.set(placeholder, { data: value.data, width: value.width, height: value.height });
    return placeholder;
  }
  if (value instanceof DOMException) {
    const placeholder = {};
    seen.set(value, placeholder);
    records.domExceptions ??= new Map();
    records.domExceptions.set(placeholder, { name: value.name, message: value.message });
    return placeholder;
  }
  if (cloneableBuffer(value) || types.isDate(value) || types.isRegExp(value) ||
    types.isBoxedPrimitive(value) || value instanceof Blob) return value;
  if (types.isNativeError(value)) {
    const error = new Error(value.message);
    error.name = value.name;
    if (value.stack !== undefined) error.stack = value.stack;
    seen.set(value, error);
    if (Object.hasOwn(value, "cause")) error.cause = encodeData(value.cause, ports, records, seen);
    return error;
  }
  if (types.isMap(value)) {
    const result = new Map<unknown, unknown>();
    seen.set(value, result);
    for (const [key, item] of value) result.set(encodeData(key, ports, records, seen), encodeData(item, ports, records, seen));
    return result;
  }
  if (types.isSet(value)) {
    const result = new Set<unknown>();
    seen.set(value, result);
    for (const item of value) result.add(encodeData(item, ports, records, seen));
    return result;
  }
  const result: object = Array.isArray(value) ? new Array<unknown>(value.length) : {};
  seen.set(value, result);
  for (const [key, item] of Object.entries(value)) {
    Object.defineProperty(result, key, {
      value: encodeData(item, ports, records, seen), enumerable: true, writable: true, configurable: true,
    });
  }
  return result;
}

function normalizeTransfer(values: unknown, source?: NativePort, typeError: (message: string) => Error = (message) => new TypeError(message)): {
  readonly ports: Map<object, NativePort>;
  readonly transferable: (ArrayBuffer | NativePort)[];
} {
  if (values === undefined) return { ports: new Map(), transferable: [] };
  if (typeof values !== "object" || values === null || !(Symbol.iterator in values)) {
    throw typeError("The transfer list must be iterable");
  }
  const ports = new Map<object, NativePort>();
  const transferable: (ArrayBuffer | NativePort)[] = [];
  const seen = new Set<object>();
  for (const value of values as Iterable<unknown>) {
    if (typeof value !== "object" || value === null) throw typeError("Transferable objects must be objects");
    if (seen.has(value)) throw cloneError("Duplicate transferable");
    seen.add(value);
    const port = handles.get(value);
    if (port !== undefined) {
      if (port === source) throw cloneError("A port cannot transfer itself through its own channel");
      ports.set(value, port);
      transferable.push(port);
    } else if (types.isArrayBuffer(value)) {
      transferable.push(value);
    } else {
      throw cloneError("The object is not transferable");
    }
  }
  return { ports, transferable };
}

function cloneMessage(data: unknown, transfer?: unknown, source?: NativePort, typeError?: (message: string) => Error): MessagePacket {
  const { ports, transferable } = normalizeTransfer(transfer, source, typeError);
  const blobs = new Map<object, BlobData>();
  const images = new Map<object, ImageDataPixels>();
  const portQueues = [...ports.keys()].map((wrapper) => [...(queues.get(wrapper) ?? [])]);
  const records: Parameters<typeof encodeData>[2] = { blobs, images };
  const encoded = encodeData(data, ports, records);
  const input: MessagePacket = {
    data: encoded, ports: [...ports.values()], blobs, portQueues,
    ...(images.size > 0 ? { images } : {}),
    ...(records.domExceptions !== undefined ? { domExceptions: records.domExceptions } : {}),
  };
  for (const queue of portQueues) {
    for (const pending of queue) transferable.push(...messageTransferList(pending));
  }
  let packet: MessagePacket;
  try {
    packet = structuredClone(input, {
      transfer: transferable as unknown as NonNullable<NonNullable<Parameters<typeof structuredClone>[1]>["transfer"]>,
    });
  } catch (error) {
    throw cloneError(error instanceof Error ? error.message : "The value cannot be cloned");
  }
  for (const wrapper of ports.keys()) {
    unregisterPort(wrapper);
    handles.delete(wrapper);
    const queue = queues.get(wrapper);
    if (queue !== undefined) queue.length = 0;
  }
  return packet;
}

export function prepareWindowMessage(data: unknown, target?: unknown, transfer?: unknown): WindowMessage {
  const options = typeof target === "object" && target !== null
    ? target as { readonly targetOrigin?: unknown; readonly transfer?: unknown }
    : undefined;
  const raw = options === undefined ? target ?? undefined : options.targetOrigin;
  let targetOrigin = raw === undefined ? "/" : coerceGuestString(raw);
  if (targetOrigin !== "/" && targetOrigin !== "*") {
    if (!URL.canParse(targetOrigin)) throw new DOMException("Invalid target origin", "SyntaxError");
    targetOrigin = new URL(targetOrigin).origin;
  }
  return { targetOrigin, packet: cloneMessage(data, options === undefined ? transfer : options.transfer) };
}

export function prepareWorkerMessage(args: readonly unknown[], typeError: (message: string) => Error): MessagePacket {
  if (args.length === 0) throw typeError("Worker.postMessage requires a value");
  const options = args[1];
  const transfer = typeof options === "object" && options !== null && !(Symbol.iterator in options)
    ? (options as { readonly transfer?: unknown }).transfer : options ?? undefined;
  return cloneMessage(args[0], transfer, undefined, typeError);
}

export function disposeMessage(packet: MessagePacket): void {
  for (const port of messageTransferList(packet)) port.close();
}

export function messageTransferList(packet: MessagePacket): NativePort[] {
  const ports = [...packet.ports];
  for (const queue of packet.portQueues) {
    for (const pending of queue) ports.push(...messageTransferList(pending));
  }
  return ports;
}

function restoreData(
  value: unknown,
  ports: ReadonlyMap<NativePort, MessagePort>,
  realm: MessageRealm,
  replacements: ReadonlyMap<object, unknown>,
  seen = new Set<object>(),
): unknown {
  if (typeof value !== "object" || value === null) return value;
  if (value instanceof NativePort) return ports.get(value);
  if (replacements.has(value)) return replacements.get(value);
  if (seen.has(value)) return value;
  seen.add(value);
  if (types.isMap(value)) {
    const entries = [...value];
    value.clear();
    for (const [key, item] of entries) {
      value.set(restoreData(key, ports, realm, replacements, seen), restoreData(item, ports, realm, replacements, seen));
    }
  } else if (types.isSet(value)) {
    const items = [...value];
    value.clear();
    for (const item of items) value.add(restoreData(item, ports, realm, replacements, seen));
  } else if (ArrayBuffer.isView(value)) {
    restoreData(value.buffer, ports, realm, replacements, seen);
  } else if (types.isNativeError(value)) {
    if (Object.hasOwn(value, "cause")) value.cause = restoreData(value.cause, ports, realm, replacements, seen);
  } else if (!cloneableBuffer(value) && !types.isDate(value) && !types.isRegExp(value) && !types.isBoxedPrimitive(value)) {
    for (const [key, item] of Object.entries(value)) {
      const restored = restoreData(item, ports, realm, replacements, seen);
      if (item !== restored) Object.defineProperty(value, key, {
        value: restored, enumerable: true, configurable: true, writable: true,
      });
    }
  }
  const name = types.isNativeError(value) ? value.name : Object.prototype.toString.call(value).slice(8, -1);
  const ctor = realm.constructors?.[name] ?? (types.isNativeError(value) ? realm.constructors?.["Error"] : undefined);
  if (ctor !== undefined) Object.setPrototypeOf(value, ctor.prototype);
  return value;
}

function unpackMessage(packet: MessagePacket, realm: MessageRealm): { data: unknown; ports: readonly MessagePort[] } {
  const Port = realm.Port ?? MessagePort;
  const ports = new Map(packet.ports.map((port, index) => [
    port, new Port(portBrand, port, realm, packet.portQueues[index] ?? []),
  ]));
  const result = [...ports.values()];
  const array = realm.constructors?.["Array"];
  if (array !== undefined) Object.setPrototypeOf(result, array.prototype);
  const replacements = new Map<object, unknown>();
  for (const [placeholder, blob] of packet.blobs) {
    if (blob.name === undefined) {
      const BlobCtor = realm.Blob ?? makeBlobClass();
      replacements.set(placeholder, new BlobCtor([blob.bytes], { type: blob.type }));
    } else {
      const FileCtor = realm.File ?? makeFileClass();
      replacements.set(placeholder, new FileCtor([blob.bytes], blob.name, blob));
    }
  }
  if (packet.images !== undefined) {
    const ImageData = realm.ImageData ?? defaultImageData;
    for (const [placeholder, pixels] of packet.images) {
      restoreData(pixels.data, ports, realm, replacements);
      replacements.set(placeholder, new ImageData(pixels.data, pixels.width, pixels.height));
    }
  }
  if (packet.domExceptions !== undefined) {
    for (const [placeholder, error] of packet.domExceptions) {
      replacements.set(placeholder, new DOMException(error.message, error.name));
    }
  }
  return { data: restoreData(packet.data, ports, realm, replacements), ports: Object.freeze(result) };
}

export function receiveWindowMessage(packet: MessagePacket, sandbox: Record<string, unknown> | null | undefined): {
  data: unknown; ports: readonly unknown[];
} {
  return unpackMessage(packet, sandbox == null ? mainRealm : realms.get(sandbox) ?? mainRealm);
}

export function scheduleWindowMessage(sandbox: Record<string, unknown> | null, task: () => void): void {
  const realm = sandbox === null ? mainRealm : realms.get(sandbox) ?? mainRealm;
  realm.schedule(task);
}

let closeRealmPort: (port: MessagePort) => void;

class MessagePort extends EventTarget {
  static {
    closeRealmPort = (port) => port.#close();
  }

  onmessageerror: ((ev: MessageEvent) => void) | null = null;
  #handler: ((ev: MessageEvent) => void) | null = null;
  #started = false;
  #closed = false;
  readonly #realm: MessageRealm;
  readonly #queue: MessagePacket[];
  readonly #handleMessage = (event: MessageEvent) => this.#handler?.call(this, event);

  constructor(brand: symbol, handle: NativePort | undefined, realm: MessageRealm, queued: readonly MessagePacket[] = []) {
    super();
    if (brand !== portBrand) throw new TypeError("Illegal constructor");
    this.#realm = realm;
    this.#queue = [...queued];
    brandedPorts.add(this);
    queues.set(this, this.#queue);
    if (handle !== undefined) handles.set(this, handle);
    if (realm.disposed === true || handle === undefined) {
      this.#close();
      return;
    }
    if (realm.ports !== undefined) {
      const reference = new WeakRef(this);
      const registration = { ports: realm.ports, reference };
      realm.ports.add(reference);
      registeredPorts.set(this, registration);
      collectedPorts.register(this, registration, this);
    }
    handle.unref();
  }

  get onmessage(): ((ev: MessageEvent) => void) | null {
    return this.#handler;
  }

  set onmessage(handler: ((ev: MessageEvent) => void) | null) {
    if (typeof handler !== "function") {
      this.#handler = null;
      this.removeEventListener("message", this.#handleMessage);
      return;
    }
    if (this.#handler === null) this.addEventListener("message", this.#handleMessage);
    this.#handler = handler;
    this.start();
  }

  get [Symbol.toStringTag](): string { return "MessagePort"; }

  postMessage(data: unknown, transfer?: unknown): void {
    const handle = handles.get(this);
    if (handle === undefined || this.#closed) return;
    const packet = cloneMessage(data, transfer, handle);
    try {
      handle.postMessage(packet, messageTransferList(packet));
    } catch (error) {
      disposeMessage(packet);
      throw cloneError(error instanceof Error ? error.message : "The message could not be sent");
    }
  }

  start(): void {
    const handle = handles.get(this);
    if (handle === undefined || this.#started || this.#closed) return;
    this.#started = true;
    for (let i = 0; i < this.#queue.length; i++) this.#scheduleDelivery(handle);
    handle.on("message", (packet: MessagePacket) => {
      if (this.#closed || handles.get(this) !== handle) {
        disposeMessage(packet);
        return;
      }
      this.#queue.push(packet);
      this.#scheduleDelivery(handle);
    });
    handle.on("messageerror", () => this.#realm.schedule(() => {
      if (this.#closed || handles.get(this) !== handle) return;
      const event = new MessageEvent("messageerror");
      this.onmessageerror?.call(this, event);
      this.dispatchEvent(event);
    }));
    handle.start();
    handle.unref();
  }

  #scheduleDelivery(handle: NativePort): void {
    this.#realm.schedule(() => {
      if (this.#closed || handles.get(this) !== handle) return;
      const packet = this.#queue.shift();
      if (packet === undefined) return;
      this.dispatchEvent(new MessageEvent("message", unpackMessage(packet, this.#realm)));
    });
  }

  close(): void {
    this.#close();
  }

  #close(): void {
    if (this.#closed) return;
    this.#closed = true;
    unregisterPort(this);
    handles.get(this)?.close();
    for (const packet of this.#queue.splice(0)) disposeMessage(packet);
  }
}

export function makeMessageChannelCtor(realm: MessageRealm): new () => {
  readonly port1: MessagePort;
  readonly port2: MessagePort;
} {
  const Port = realm.Port ?? MessagePort;
  return class MessageChannel {
    readonly port1: MessagePort;
    readonly port2: MessagePort;
    constructor() {
      const channel = realm.disposed === true ? undefined : new NativeChannel();
      this.port1 = new Port(portBrand, channel?.port1, realm);
      this.port2 = new Port(portBrand, channel?.port2, realm);
    }
  };
}

export function installMessageChannel(sandbox: Record<string, unknown>, schedule: MessageChannelDeps["schedule"],
  windowMessaging = true): void {
  const Port = class extends MessagePort {};
  Object.defineProperty(Port, "name", { value: "MessagePort" });
  const realm: MessageRealm = {
    schedule,
    Port,
    ports: new Set(),
    ...(typeof sandbox["Blob"] === "function" ? { Blob: sandbox["Blob"] as ReturnType<typeof makeBlobClass> } : {}),
    ...(typeof sandbox["File"] === "function" ? { File: sandbox["File"] as ReturnType<typeof makeFileClass> } : {}),
    ...(typeof sandbox["ImageData"] === "function" ? { ImageData: sandbox["ImageData"] as CanvasImageDataConstructor } : {}),
  };
  realms.set(sandbox, realm);
  sandbox["MessageChannel"] = makeMessageChannelCtor(realm);
  sandbox["MessagePort"] = Port;
  const dispatch = sandbox["dispatchEvent"] as ((event: MessageEvent) => boolean) | undefined;
  if (windowMessaging && Object.hasOwn(sandbox, "dispatchEvent") && typeof dispatch === "function") {
    sandbox["postMessage"] = (data: unknown, target?: unknown, transfer?: unknown): void => {
      const { targetOrigin, packet } = prepareWindowMessage(data, target, transfer);
      const origin = typeof sandbox["origin"] === "string" ? sandbox["origin"] : "null";
      schedule(() => {
        if (targetOrigin !== "*" && targetOrigin !== "/" && (targetOrigin === "null" || targetOrigin !== origin)) {
          disposeMessage(packet);
          return;
        }
        dispatch(new MessageEvent("message", { ...unpackMessage(packet, realm), origin, source: realm.window }));
      });
    };
  }
}

export function disposeMessageRealm(sandbox: Record<string, unknown>): void {
  const realm = realms.get(sandbox);
  if (realm === undefined || realm.disposed === true) return;
  realm.disposed = true;
  if (realm.ports === undefined) return;
  for (const reference of realm.ports) {
    const port = reference.deref();
    if (port !== undefined) closeRealmPort(port);
  }
  realm.ports.clear();
}

let messageIntrinsics: Script | undefined;

export function bindMessageRealm(sandbox: Record<string, unknown>, context: Context): object {
  messageIntrinsics ??= new Script(`({ window: this, constructors: {
    Array, Object, Map, Set, Date, RegExp, Error, TypeError, RangeError, SyntaxError, ReferenceError, EvalError, URIError,
    ArrayBuffer, DataView, Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array,
    Float32Array, Float64Array, BigInt64Array, BigUint64Array, Number, String, Boolean
  } })`);
  const { window, constructors } = messageIntrinsics.runInContext(context) as {
    window: object;
    constructors: NonNullable<MessageRealm["constructors"]>;
  };
  const realm = realms.get(sandbox);
  if (realm) {
    realm.window = window;
    realm.constructors = constructors;
  }
  return window;
}
