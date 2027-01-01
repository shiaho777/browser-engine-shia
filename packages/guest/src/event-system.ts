/**
 * Event system: Event, EventTarget (addEventListener/removeEventListener/
 * dispatchEvent), MouseEvent, KeyboardEvent, and related event types.
 *
 * Event dispatch follows the DOM spec: capture phase (root → target),
 * target phase, bubble phase (target → root). Listeners can be registered
 * for capture or bubble. `stopPropagation()` halts dispatch; `preventDefault()`
 * cancels the default action.
 *
 * All event classes are guest-constructible (new Event("click"), etc.) so
 * guest JS can create and dispatch synthetic events.
 */
import { DataTransfer } from "./data-transfer.js";
import { coerceGuestString } from "./coerce.js";

// ---------------------------------------------------------------------------
// Event
// ---------------------------------------------------------------------------

const passiveEvents = new WeakSet<Event>();

export function withPassiveListener(event: unknown, passive: boolean, invoke: () => void): void {
  if (!passive || !(event instanceof Event) || passiveEvents.has(event)) {
    invoke();
    return;
  }
  passiveEvents.add(event);
  try { invoke(); }
  finally { passiveEvents.delete(event); }
}

export function defaultsToPassive(type: string): boolean {
  return type === "wheel" || type === "mousewheel" || type === "touchstart" || type === "touchmove";
}

export class Event {
  #type: string;
  #bubbles: boolean;
  #cancelable: boolean;
  #composed: boolean;
  #composedPathCache: unknown[] = [];
  #defaultPrevented = false;
  #propagationStopped = false;
  #immediatePropagationStopped = false;
  #target: unknown = null;
  #currentTarget: unknown = null;
  #eventPhase = 0; // 0=none, 1=capturing, 2=at_target, 3=bubbling
  #trusted = false;
  readonly #timeStamp = performance.now();

  constructor(type?: string, init?: EventInit) {
    // WebIDL: the `type` argument is mandatory and converted via DOMString,
    // so a non-string (or its exotic toString) coerces here.
    if (type === undefined) {
      throw new TypeError("Failed to construct 'Event': 1 argument required, but only 0 present.");
    }
    this.#type = String(type);
    this.#bubbles = init?.bubbles ?? false;
    this.#cancelable = init?.cancelable ?? false;
    this.#composed = init?.composed ?? false;
  }

  get type(): string { return this.#type; }
  get bubbles(): boolean { return this.#bubbles; }
  get cancelable(): boolean { return this.#cancelable; }
  /** DOM §2.7: whether the event crosses shadow-tree boundaries. */
  get composed(): boolean { return this.#composed; }
  /** The full propagation path recorded during dispatch (retargeting-free). */
  composedPath(): unknown[] { return [...this.#composedPathCache]; }
  /** @internal */ _setComposedPath(path: unknown[]): void { this.#composedPathCache = path; }
  get defaultPrevented(): boolean { return this.#defaultPrevented; }
  get target(): unknown { return this.#target; }
  /** Legacy alias of {@link target}. */
  get srcElement(): unknown { return this.#target; }
  get currentTarget(): unknown { return this.#currentTarget; }
  get eventPhase(): number { return this.#eventPhase; }
  get isTrusted(): boolean { return this.#trusted; }

  /** Platform-dispatched events are trusted; guest-constructed ones are not. @internal */
  _setTrusted(value: boolean): void { this.#trusted = value; }
  get timeStamp(): number { return this.#timeStamp; }

  /** Legacy `returnValue`: mirrors (and can clear) the canceled flag. */
  get returnValue(): boolean { return !this.#defaultPrevented; }
  set returnValue(value: unknown) {
    if (!value) this.preventDefault();
  }

  /**
   * Legacy `cancelBubble`: reads the stop-propagation flag; setting `true`
   * stops propagation (setting `false` never revives a stopped event).
   */
  get cancelBubble(): boolean { return this.#propagationStopped || this.#immediatePropagationStopped; }
  set cancelBubble(value: unknown) {
    if (value) this.stopPropagation();
  }

  /** @internal */
  _setTarget(t: unknown): void { this.#target = t; }
  /** @internal */
  _setCurrentTarget(t: unknown): void { this.#currentTarget = t; }
  /** @internal */
  _setPhase(p: number): void { this.#eventPhase = p; }
  /** @internal */
  _propagationStopped(): boolean { return this.#propagationStopped || this.#immediatePropagationStopped; }
  /** @internal */
  _immediatePropagationStopped(): boolean { return this.#immediatePropagationStopped; }
  /** @internal */
  _resetDispatchState(): void {
    this.#propagationStopped = false;
    this.#immediatePropagationStopped = false;
    this.#eventPhase = 0;
  }

  preventDefault(): void {
    if (this.#cancelable && !passiveEvents.has(this)) this.#defaultPrevented = true;
  }

  stopPropagation(): void {
    this.#propagationStopped = true;
  }

  stopImmediatePropagation(): void {
    this.#propagationStopped = true;
    this.#immediatePropagationStopped = true;
  }

  /**
   * The legacy initializer (DOM §2.2 initEvent): re-type the event and reset
   * every dispatch flag. A no-op while the event is being dispatched.
   */
  initEvent(type?: unknown, bubbles?: unknown, cancelable?: unknown): void {
    if (this.#eventPhase !== 0) return;
    this.#type = String(type);
    this.#bubbles = Boolean(bubbles);
    this.#cancelable = Boolean(cancelable);
    this.#defaultPrevented = false;
    this.#trusted = false;
    this.#target = null;
    this.#propagationStopped = false;
    this.#immediatePropagationStopped = false;
    this.#eventPhase = 0;
  }

  /** Phase constants shared with EventTarget (DOM §3.1). */
  static readonly NONE = 0;
  static readonly CAPTURING_PHASE = 1;
  static readonly AT_TARGET = 2;
  static readonly BUBBLING_PHASE = 3;
}

export interface EventInit {
  bubbles?: boolean;
  cancelable?: boolean;
  composed?: boolean;
}

// ---------------------------------------------------------------------------
// UIEvent
// ---------------------------------------------------------------------------

export class UIEvent extends Event {
  #detail: number;
  #view: unknown;

  constructor(type?: string, init?: UIEventInit & EventInit) {
    super(type, init);
    this.#detail = init?.detail ?? 0;
    this.#view = UIEvent.#window(init?.view);
  }

  static #window(view: unknown): unknown {
    if (view !== undefined && view !== null && (typeof view !== "object" || typeof (view as { addEventListener?: unknown }).addEventListener !== "function")) {
      throw new TypeError("Failed to construct 'UIEvent': member view is not of type Window.");
    }
    return view ?? null;
  }

  initUIEvent(type: unknown, bubbles = false, cancelable = false, view: unknown = null, detail = 0): void {
    if (arguments.length === 0) throw new TypeError("initUIEvent requires an event type.");
    if (this.eventPhase !== Event.NONE) return;
    const convertedView = UIEvent.#window(view);
    const convertedDetail = +detail | 0;
    this.initEvent(type, bubbles, cancelable);
    this.#detail = convertedDetail;
    this.#view = convertedView;
  }

  get detail(): number { return this.#detail; }
  get view(): unknown { return this.#view; }
}

export interface UIEventInit extends EventInit {
  detail?: number;
  view?: unknown;
}

// ---------------------------------------------------------------------------
// MouseEvent
// ---------------------------------------------------------------------------

export class MouseEvent extends UIEvent {
  #screenX: number;
  #screenY: number;
  #clientX: number;
  #clientY: number;
  #button: number;
  #buttons: number;
  #ctrlKey: boolean;
  #shiftKey: boolean;
  #altKey: boolean;
  #metaKey: boolean;
  #relatedTarget: unknown;

  constructor(type?: string, init?: MouseEventInit & UIEventInit & EventInit) {
    super(type, init);
    this.#screenX = init?.screenX ?? 0;
    this.#screenY = init?.screenY ?? 0;
    this.#clientX = init?.clientX ?? 0;
    this.#clientY = init?.clientY ?? 0;
    this.#button = init?.button ?? 0;
    this.#buttons = init?.buttons ?? 0;
    this.#ctrlKey = init?.ctrlKey ?? false;
    this.#shiftKey = init?.shiftKey ?? false;
    this.#altKey = init?.altKey ?? false;
    this.#metaKey = init?.metaKey ?? false;
    this.#relatedTarget = init?.relatedTarget ?? null;
  }

  initMouseEvent(
    type: unknown, bubbles = false, cancelable = false, view: unknown = null, detail = 0,
    screenX = 0, screenY = 0, clientX = 0, clientY = 0,
    ctrlKey = false, altKey = false, shiftKey = false, metaKey = false,
    button = 0, relatedTarget: unknown = null,
  ): void {
    if (arguments.length === 0) throw new TypeError("initMouseEvent requires an event type.");
    if (this.eventPhase !== Event.NONE) return;
    if (relatedTarget !== null && (typeof relatedTarget !== "object" ||
        typeof (relatedTarget as { addEventListener?: unknown }).addEventListener !== "function")) {
      throw new TypeError("initMouseEvent requires an EventTarget or null.");
    }
    const nextScreenX = +screenX | 0;
    const nextScreenY = +screenY | 0;
    const nextClientX = +clientX | 0;
    const nextClientY = +clientY | 0;
    const nextButton = (+button << 16) >> 16;
    this.initUIEvent(type, bubbles, cancelable, view, detail);
    this.#screenX = nextScreenX;
    this.#screenY = nextScreenY;
    this.#clientX = nextClientX;
    this.#clientY = nextClientY;
    this.#button = nextButton === -1 || this.type === "mousemove" ? 0 : nextButton;
    this.#buttons = 0;
    this.#ctrlKey = Boolean(ctrlKey);
    this.#altKey = Boolean(altKey);
    this.#shiftKey = Boolean(shiftKey);
    this.#metaKey = Boolean(metaKey);
    this.#relatedTarget = relatedTarget;
  }

  get screenX(): number { return this.#screenX; }
  get screenY(): number { return this.#screenY; }
  get clientX(): number { return this.#clientX; }
  get clientY(): number { return this.#clientY; }
  get pageX(): number { return this.#clientX; }
  get pageY(): number { return this.#clientY; }
  get button(): number { return this.#button; }
  get buttons(): number { return this.#buttons; }
  get ctrlKey(): boolean { return this.#ctrlKey; }
  get shiftKey(): boolean { return this.#shiftKey; }
  get altKey(): boolean { return this.#altKey; }
  get metaKey(): boolean { return this.#metaKey; }
  get relatedTarget(): unknown { return this.#relatedTarget; }
  _setRelatedTarget(target: unknown): void { this.#relatedTarget = target; }

  getModifierState(keyArg: string): boolean {
    switch (keyArg) {
      case "Control": return this.#ctrlKey;
      case "Shift": return this.#shiftKey;
      case "Alt": return this.#altKey;
      case "Meta": return this.#metaKey;
      default: return false;
    }
  }
}

export interface MouseEventInit extends UIEventInit {
  screenX?: number;
  screenY?: number;
  clientX?: number;
  clientY?: number;
  button?: number;
  buttons?: number;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  relatedTarget?: unknown;
}

// ---------------------------------------------------------------------------
// PointerEvent — Pointer Events Level 3
// ---------------------------------------------------------------------------

export class PointerEvent extends MouseEvent {
  readonly #pointerId: number;
  readonly #width: number;
  readonly #height: number;
  readonly #pressure: number;
  readonly #tangentialPressure: number;
  readonly #tiltX: number;
  readonly #tiltY: number;
  readonly #twist: number;
  readonly #pointerType: string;
  readonly #isPrimary: boolean;
  readonly #coalesced: PointerEvent[];
  readonly #predicted: PointerEvent[];

  constructor(type?: string, init?: PointerEventInit & MouseEventInit & UIEventInit & EventInit) {
    super(type, init);
    this.#pointerId = init?.pointerId ?? 0;
    this.#width = init?.width ?? 1;
    this.#height = init?.height ?? 1;
    this.#pressure = init?.pressure ?? 0;
    this.#tangentialPressure = init?.tangentialPressure ?? 0;
    this.#tiltX = init?.tiltX ?? 0;
    this.#tiltY = init?.tiltY ?? 0;
    this.#twist = init?.twist ?? 0;
    this.#pointerType = init?.pointerType ?? "";
    this.#isPrimary = init?.isPrimary ?? false;
    const eventType = type ?? "";
    this.#coalesced = PointerEvent.#childEvents(eventType, init?.coalescedEvents);
    this.#predicted = PointerEvent.#childEvents(eventType, init?.predictedEvents);
  }

  /** Build un-dispatched pointer samples. Nested coalesced lists are dropped. */
  static #childEvents(type: string, list: PointerEventInit["coalescedEvents"]): PointerEvent[] {
    if (list === undefined || list.length === 0) return [];
    const out: PointerEvent[] = [];
    for (const sample of list) {
      if (sample instanceof PointerEvent) out.push(sample);
      else out.push(new PointerEvent(type, sample));
    }
    return out;
  }

  get pointerId(): number { return this.#pointerId; }
  get width(): number { return this.#width; }
  get height(): number { return this.#height; }
  get pressure(): number { return this.#pressure; }
  get tangentialPressure(): number { return this.#tangentialPressure; }
  get tiltX(): number { return this.#tiltX; }
  get tiltY(): number { return this.#tiltY; }
  get twist(): number { return this.#twist; }
  get pointerType(): string { return this.#pointerType; }
  get isPrimary(): boolean { return this.#isPrimary; }
  get altitudeAngle(): number {
    if (Math.abs(this.#tiltX) === 90 || Math.abs(this.#tiltY) === 90) return 0;
    const x = Math.tan(this.#tiltX * Math.PI / 180);
    const y = Math.tan(this.#tiltY * Math.PI / 180);
    return Math.atan2(1, Math.hypot(x, y));
  }
  get azimuthAngle(): number {
    if (this.#tiltX === 0) return this.#tiltY === 0 ? 0 : this.#tiltY > 0 ? Math.PI / 2 : 3 * Math.PI / 2;
    if (this.#tiltY === 0) return this.#tiltX > 0 ? 0 : Math.PI;
    if (Math.abs(this.#tiltX) === 90 || Math.abs(this.#tiltY) === 90) return 0;
    const angle = Math.atan2(Math.tan(this.#tiltY * Math.PI / 180), Math.tan(this.#tiltX * Math.PI / 180));
    return angle < 0 ? angle + 2 * Math.PI : angle;
  }

  /**
   * Pointer Events §5.2: only `pointermove` / `pointerrawupdate` expose
   * coalesced samples. The list is a fresh array; the dispatched event is
   * included when the input source did not supply its own samples.
   */
  getCoalescedEvents(): PointerEvent[] {
    if (!PointerEvent.#tracksSamples(this.type)) return [];
    const list = this.#coalesced.length > 0 ? this.#coalesced : [this];
    return list.map((ev) => PointerEvent.#trustLike(this, ev));
  }

  /** Predicted samples are not dispatched. Empty when the source has none. */
  getPredictedEvents(): PointerEvent[] {
    if (!PointerEvent.#tracksSamples(this.type)) return [];
    return this.#predicted.map((ev) => PointerEvent.#trustLike(this, ev));
  }

  static #tracksSamples(type: string): boolean {
    return type === "pointermove" || type === "pointerrawupdate";
  }

  static #trustLike(parent: PointerEvent, child: PointerEvent): PointerEvent {
    if (parent.isTrusted) child._setTrusted(true);
    return child;
  }
}

export interface PointerEventInit extends MouseEventInit {
  pointerId?: number;
  width?: number;
  height?: number;
  pressure?: number;
  tangentialPressure?: number;
  tiltX?: number;
  tiltY?: number;
  twist?: number;
  pointerType?: string;
  isPrimary?: boolean;
  /** Earlier `pointermove` samples folded into this event, oldest first. */
  coalescedEvents?: readonly PointerEventInit[];
  /** Undispatched predicted samples that follow this event. */
  predictedEvents?: readonly PointerEventInit[];
}

// ---------------------------------------------------------------------------
// KeyboardEvent
// ---------------------------------------------------------------------------

export class KeyboardEvent extends UIEvent {
  readonly #key: string;
  readonly #code: string;
  readonly #location: number;
  readonly #ctrlKey: boolean;
  readonly #shiftKey: boolean;
  readonly #altKey: boolean;
  readonly #metaKey: boolean;
  readonly #repeat: boolean;
  readonly #isComposing: boolean;
  // Legacy key-state attributes (UI Events spec §4): 0 unless initialized.
  readonly #charCode: number;
  readonly #keyCode: number;

  constructor(type?: string, init?: KeyboardEventInit & UIEventInit & EventInit) {
    super(type, init);
    this.#key = init?.key ?? "";
    this.#code = init?.code ?? "";
    this.#location = init?.location ?? 0;
    this.#ctrlKey = init?.ctrlKey ?? false;
    this.#shiftKey = init?.shiftKey ?? false;
    this.#altKey = init?.altKey ?? false;
    this.#metaKey = init?.metaKey ?? false;
    this.#repeat = init?.repeat ?? false;
    this.#isComposing = init?.isComposing ?? false;
    const legacy = init as { charCode?: number; keyCode?: number } | undefined;
    this.#charCode = legacy?.charCode ?? 0;
    this.#keyCode = legacy?.keyCode ?? 0;
  }

  get charCode(): number { return this.#charCode; }
  get keyCode(): number { return this.#keyCode; }
  /** Legacy alias: mirrors keyCode when present, else charCode. */
  get which(): number { return this.#keyCode || this.#charCode; }
  get key(): string { return this.#key; }
  get code(): string { return this.#code; }
  get location(): number { return this.#location; }
  get ctrlKey(): boolean { return this.#ctrlKey; }
  get shiftKey(): boolean { return this.#shiftKey; }
  get altKey(): boolean { return this.#altKey; }
  get metaKey(): boolean { return this.#metaKey; }
  get repeat(): boolean { return this.#repeat; }
  get isComposing(): boolean { return this.#isComposing; }

  getModifierState(keyArg: string): boolean {
    switch (keyArg) {
      case "Control": return this.#ctrlKey;
      case "Shift": return this.#shiftKey;
      case "Alt": return this.#altKey;
      case "Meta": return this.#metaKey;
      default: return false;
    }
  }
}

export interface KeyboardEventInit extends UIEventInit {
  key?: string;
  code?: string;
  location?: number;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
}

// ---------------------------------------------------------------------------
// CustomEvent
// ---------------------------------------------------------------------------

export class CustomEvent extends Event {
  #detail: unknown = null;

  constructor(type?: string, init?: CustomEventInit & EventInit) {
    super(type, init);
    this.#detail = init?.detail ?? null;
  }

  get detail(): unknown { return this.#detail; }

  /** The legacy initializer; `type` is mandatory (WebIDL required argument). */
  initCustomEvent(type?: unknown, bubbles?: unknown, cancelable?: unknown, detail?: unknown): void {
    if (type === undefined) {
      throw new TypeError("Failed to execute 'initCustomEvent': 1 argument required, but only 0 present.");
    }
    this.initEvent(type, bubbles, cancelable);
    this.#detail = detail ?? null;
  }
}

export interface CustomEventInit extends EventInit {
  detail?: unknown;
}

export class AnimationEvent extends Event {
  readonly #animationName: string;
  readonly #elapsedTime: number;
  readonly #pseudoElement: string;
  readonly #animation: unknown;

  constructor(type: string, init: EventInit & { animationName?: string; elapsedTime?: number; pseudoElement?: string; animation?: unknown } = {}) {
    super(type, init);
    this.#animationName = coerceGuestString(init.animationName);
    this.#elapsedTime = Number(init.elapsedTime ?? 0);
    if (!Number.isFinite(this.#elapsedTime)) throw new TypeError("Expected a finite elapsed time");
    this.#pseudoElement = coerceGuestString(init.pseudoElement);
    this.#animation = init.animation ?? null;
  }

  get animationName(): string { return this.#animationName; }
  get elapsedTime(): number { return this.#elapsedTime; }
  get pseudoElement(): string { return this.#pseudoElement; }
  get animation(): unknown { return this.#animation; }
}

export class TransitionEvent extends Event {
  #propertyName: string;
  #elapsedTime: number;
  #pseudoElement: string;
  #animation: unknown;

  constructor(type: string, init: EventInit & { propertyName?: string; elapsedTime?: number; pseudoElement?: string; animation?: unknown } = {}) {
    super(type, init);
    this.#propertyName = String(init.propertyName ?? "");
    this.#elapsedTime = Number(init.elapsedTime ?? 0);
    this.#pseudoElement = String(init.pseudoElement ?? "");
    this.#animation = init.animation ?? null;
  }

  get propertyName(): string { return this.#propertyName; }
  get elapsedTime(): number { return this.#elapsedTime; }
  get pseudoElement(): string { return this.#pseudoElement; }
  get animation(): unknown { return this.#animation; }
}

// ---------------------------------------------------------------------------
// MessageEvent (HTML §9.4.2) — postMessage and WebSocket/BroadcastChannel data
// ---------------------------------------------------------------------------

export interface MessageEventInit extends EventInit {
  data?: unknown;
  origin?: string;
  lastEventId?: string;
  source?: unknown;
  ports?: readonly unknown[];
}

export class MessageEvent extends Event {
  readonly #data: unknown;
  readonly #origin: string;
  readonly #lastEventId: string;
  readonly #source: unknown;
  readonly #ports: readonly unknown[];

  constructor(type?: string, init?: MessageEventInit) {
    super(type, init);
    this.#data = init !== undefined && Object.hasOwn(init, "data") ? init.data : null;
    this.#origin = init?.origin ?? "";
    this.#lastEventId = init?.lastEventId ?? "";
    this.#source = init?.source ?? null;
    this.#ports = init?.ports ?? [];
  }

  get data(): unknown { return this.#data; }
  get origin(): string { return this.#origin; }
  get lastEventId(): string { return this.#lastEventId; }
  get source(): unknown { return this.#source; }
  get ports(): readonly unknown[] { return this.#ports; }
}

export interface ErrorEventInit extends EventInit {
  message?: string;
  filename?: string;
  lineno?: number;
  colno?: number;
  error?: unknown;
}

export class ErrorEvent extends Event {
  readonly #details: ErrorEventInit;

  constructor(type?: string, init?: ErrorEventInit) {
    super(type, init);
    this.#details = { ...init };
  }

  get message(): string { return this.#details.message ?? ""; }
  get filename(): string { return this.#details.filename ?? ""; }
  get lineno(): number { return this.#details.lineno ?? 0; }
  get colno(): number { return this.#details.colno ?? 0; }
  get error(): unknown { return this.#details.error ?? null; }
  get [Symbol.toStringTag](): string { return "ErrorEvent"; }
}

export interface PromiseRejectionEventInit extends EventInit {
  promise: object;
  reason?: unknown;
}

export class PromiseRejectionEvent extends Event {
  readonly #promise: object;
  readonly #reason: unknown;

  constructor(type: string, init: PromiseRejectionEventInit) {
    if (arguments.length < 2) throw new TypeError("PromiseRejectionEvent requires two arguments");
    super(String(type), init);
    const promise = init?.promise;
    if (promise === null || (typeof promise !== "object" && typeof promise !== "function")) {
      throw new TypeError("PromiseRejectionEvent requires an object-valued promise");
    }
    this.#promise = promise;
    this.#reason = init.reason;
  }

  get promise(): object { return this.#promise; }
  get reason(): unknown { return this.#reason; }
  get [Symbol.toStringTag](): string { return "PromiseRejectionEvent"; }
}

export class ToggleEvent extends Event {
  readonly #oldState: string;
  readonly #newState: string;
  readonly #source: object | null;

  constructor(type: string, init: EventInit & { oldState?: string; newState?: string; source?: object | null } = {}) {
    super(type, init);
    this.#oldState = String(init.oldState ?? "");
    this.#newState = String(init.newState ?? "");
    this.#source = init.source ?? null;
  }

  get oldState(): string { return this.#oldState; }
  get newState(): string { return this.#newState; }
  get source(): object | null { return this.#source; }
  get [Symbol.toStringTag](): string { return "ToggleEvent"; }
}

// ---------------------------------------------------------------------------
// CloseEvent (HTML §9.3.9) — WebSocket close handshake result
// ---------------------------------------------------------------------------

export interface CloseEventInit extends EventInit {
  code?: number;
  reason?: string;
  wasClean?: boolean;
}

export class CloseEvent extends Event {
  readonly #code: number;
  readonly #reason: string;
  readonly #wasClean: boolean;

  constructor(type?: string, init?: CloseEventInit) {
    super(type, init);
    this.#code = init?.code ?? 0;
    this.#reason = init?.reason ?? "";
    this.#wasClean = init?.wasClean ?? false;
  }

  get code(): number { return this.#code; }
  get reason(): string { return this.#reason; }
  get wasClean(): boolean { return this.#wasClean; }
}

// ---------------------------------------------------------------------------
// FocusEvent
// ---------------------------------------------------------------------------

export class FocusEvent extends UIEvent {
  readonly #relatedTarget: unknown;

  constructor(type?: string, init?: FocusEventInit & UIEventInit & EventInit) {
    super(type, init);
    this.#relatedTarget = init?.relatedTarget ?? null;
  }

  get relatedTarget(): unknown { return this.#relatedTarget; }
}

export interface FocusEventInit extends UIEventInit {
  relatedTarget?: unknown;
}

// ---------------------------------------------------------------------------
// InputEvent
// ---------------------------------------------------------------------------

export class InputEvent extends UIEvent {
  readonly #data: string | null;
  readonly #dataTransfer: DataTransfer | null;
  readonly #inputType: string;
  readonly #isComposing: boolean;

  constructor(type?: string, init?: InputEventInit & UIEventInit & EventInit) {
    super(type, init);
    this.#data = init?.data ?? null;
    this.#dataTransfer = init?.dataTransfer ?? null;
    this.#inputType = init?.inputType ?? "";
    this.#isComposing = init?.isComposing ?? false;
  }

  get data(): string | null { return this.#data; }
  get dataTransfer(): DataTransfer | null { return this.#dataTransfer; }
  get inputType(): string { return this.#inputType; }
  get isComposing(): boolean { return this.#isComposing; }
}

export interface InputEventInit extends UIEventInit {
  data?: string | null;
  dataTransfer?: DataTransfer | null;
  inputType?: string;
  isComposing?: boolean;
}

export class ClipboardEvent extends Event {
  readonly #clipboardData: DataTransfer | null;

  constructor(type?: string, init?: EventInit & { readonly clipboardData?: DataTransfer | null }) {
    super(type, init);
    const data = init?.clipboardData ?? null;
    if (data !== null && !(data instanceof DataTransfer)) throw new TypeError("Expected a DataTransfer object");
    this.#clipboardData = data;
  }

  get clipboardData(): DataTransfer | null { return this.#clipboardData; }
}

// ---------------------------------------------------------------------------
// WheelEvent
// ---------------------------------------------------------------------------

export class WheelEvent extends MouseEvent {
  readonly #deltaX: number;
  readonly #deltaY: number;
  readonly #deltaZ: number;
  readonly #deltaMode: number;

  constructor(type?: string, init?: WheelEventInit & MouseEventInit & UIEventInit & EventInit) {
    super(type, init);
    this.#deltaX = init?.deltaX ?? 0;
    this.#deltaY = init?.deltaY ?? 0;
    this.#deltaZ = init?.deltaZ ?? 0;
    this.#deltaMode = init?.deltaMode ?? 0;
  }

  get deltaX(): number { return this.#deltaX; }
  get deltaY(): number { return this.#deltaY; }
  get deltaZ(): number { return this.#deltaZ; }
  get deltaMode(): number { return this.#deltaMode; }

  static readonly DOM_DELTA_PIXEL = 0;
  static readonly DOM_DELTA_LINE = 1;
  static readonly DOM_DELTA_PAGE = 2;
}

export interface WheelEventInit extends MouseEventInit {
  deltaX?: number;
  deltaY?: number;
  deltaZ?: number;
  deltaMode?: number;
}

// ---------------------------------------------------------------------------
// CompositionEvent
// ---------------------------------------------------------------------------

export class CompositionEvent extends UIEvent {
  readonly #data: string | null;
  readonly #locale: string;

  constructor(type?: string, init?: CompositionEventInit & UIEventInit & EventInit) {
    super(type, init);
    this.#data = init?.data ?? "";
    this.#locale = init?.locale ?? "";
  }

  get data(): string | null { return this.#data; }
  get locale(): string { return this.#locale; }
}

export interface CompositionEventInit extends UIEventInit {
  data?: string | null;
  locale?: string;
}

for (const eventType of [Event, UIEvent, MouseEvent, PointerEvent, KeyboardEvent, FocusEvent, InputEvent,
  CustomEvent, ErrorEvent, MessageEvent, AnimationEvent, TransitionEvent, ClipboardEvent, WheelEvent, CompositionEvent, CloseEvent]) {
  const prototype = eventType.prototype;
  for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(prototype))) {
    if (key !== "constructor" && !key.startsWith("_")) Object.defineProperty(prototype, key, { ...descriptor, enumerable: true });
  }
}

// ---------------------------------------------------------------------------
// EventTarget — the event registration + dispatch engine
// ---------------------------------------------------------------------------

interface EventListenerEntry {
  readonly type: string;
  readonly listener: EventListenerCallback | object;
  readonly capture: boolean;
  readonly once: boolean;
  readonly passive: boolean;
}

type EventListenerCallback = (event: Event) => void;

/**
 * A mixin/implementation of EventTarget. Any object can have event listeners
 * by delegating to an EventTarget instance.
 */
export class EventTarget {
  static readonly NONE = 0;
  static readonly CAPTURING_PHASE = 1;
  static readonly AT_TARGET = 2;
  static readonly BUBBLING_PHASE = 3;

  readonly #listeners = new Map<string, EventListenerEntry[]>();

  addEventListener(type: string, listener: unknown, options?: AddEventListenerOptions | boolean): void {
    if (listener === null || (typeof listener !== "function" && typeof listener !== "object")) return;
    const capture = typeof options === "boolean" ? options : (options?.capture ?? false);
    const once = typeof options === "boolean" ? false : (options?.once ?? false);
    const passive = typeof options === "boolean" ? false : (options?.passive ?? false);
    const signal = typeof options === "boolean" ? undefined : options?.signal;

    // DOM §3.2: an already-aborted signal means the listener is never added.
    if (signal?.aborted) return;

    let entries = this.#listeners.get(type);
    if (entries === undefined) {
      entries = [];
      this.#listeners.set(type, entries);
    }
    // Avoid duplicate registration of the same listener+capture combination.
    for (const e of entries) {
      if (e.listener === listener && e.capture === capture) return;
    }
    entries.push({ type, listener, capture, once, passive });
    signal?.addEventListener("abort", () => {
      this.removeEventListener(type, listener, capture);
    }, { once: true });
  }

  removeEventListener(type: string, listener: unknown, options?: AddEventListenerOptions | boolean): void {
    if (listener === null || (typeof listener !== "function" && typeof listener !== "object")) return;
    const capture = typeof options === "boolean" ? options : (options?.capture ?? false);
    const entries = this.#listeners.get(type);
    if (entries === undefined) return;
    const idx = entries.findIndex((e) => e.listener === listener && e.capture === capture);
    if (idx !== -1) entries.splice(idx, 1);
  }

  dispatchEvent(event: Event): boolean {
    if (event.eventPhase !== 0) throw new DOMException("The event is already being dispatched", "InvalidStateError");
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const target = this;
    const ancestors: EventTarget[] = [];
    for (let parent = this.#parent; parent !== null; parent = parent.#parent) ancestors.push(parent);
    event._resetDispatchState();
    event._setTarget(target);
    event._setComposedPath([target, ...ancestors]);
    for (let index = ancestors.length - 1; index >= 0 && !event._propagationStopped(); index--) {
      ancestors[index]!.dispatchEventCapture(event);
    }
    if (!event._propagationStopped()) {
      event._setCurrentTarget(target);
      event._setPhase(2);
      invokeListeners(this.#listeners, event.type, event, true);
      invokeListeners(this.#listeners, event.type, event, false);
    }
    if (event.bubbles && !event._propagationStopped()) {
      event._setPhase(3);
      for (const parent of ancestors) {
        if (event._propagationStopped()) break;
        event._setCurrentTarget(parent);
        parent.dispatchEventInternal(event);
      }
    }

    event._setCurrentTarget(null);
    event._setComposedPath([]);
    event._resetDispatchState();
    return !event.defaultPrevented;
  }

  /**
   * Internal dispatch: invoke listeners without re-bubbling (the caller
   * manages the bubble walk). Invokes both capture and bubble listeners
   * depending on the current phase.
   */
  dispatchEventInternal(event: Event): void {
    const phase = event.eventPhase;
    if (phase === 1) {
      // Capturing: invoke capture listeners.
      invokeListeners(this.#listeners, event.type, event, true);
    } else if (phase === 3) {
      // Bubbling: invoke bubble listeners.
      invokeListeners(this.#listeners, event.type, event, false);
    }
  }

  /**
   * Dispatch an event in capture phase from root to target.
   * Called by the top-level dispatchEvent to walk the capture path.
   */
  dispatchEventCapture(event: Event): void {
    event._setPhase(1); // CAPTURING_PHASE
    event._setCurrentTarget(this);
    invokeListeners(this.#listeners, event.type, event, true);
  }

  /** Parent in the event propagation path. Set by the DOM integration. */
  #parent: EventTarget | null = null;

  /** @internal */
  _setParent(p: EventTarget | null): void { this.#parent = p; }

  /** @internal */
  _getListeners(): Map<string, EventListenerEntry[]> { return this.#listeners; }
}

function invokeListeners(
  listeners: Map<string, EventListenerEntry[]>,
  type: string,
  event: Event,
  capture: boolean,
): void {
  const entries = listeners.get(type);
  if (entries === undefined) return;
  // Copy to allow removal during iteration.
  const copy = [...entries];
  for (const entry of copy) {
    if (entry.capture !== capture || !entries.includes(entry)) continue;
    if (event._immediatePropagationStopped()) break;
    if (entry.once) {
      const idx = entries.indexOf(entry);
      if (idx !== -1) entries.splice(idx, 1);
    }
    try {
      withPassiveListener(event, entry.passive, () => {
        if (typeof entry.listener === "function") Reflect.apply(entry.listener, event.currentTarget, [event]);
        else {
          const handler = (entry.listener as { handleEvent?: unknown }).handleEvent;
          if (typeof handler === "function") Reflect.apply(handler, entry.listener, [event]);
        }
      });
    } catch {
      // Listeners that throw should not prevent other listeners from running.
      // In a real browser, the error is reported but dispatch continues.
    }
  }
}

export interface AddEventListenerOptions {
  capture?: boolean;
  once?: boolean;
  passive?: boolean;
  /** Structurally typed so the event system does not import the abort module. */
  signal?: {
    readonly aborted: boolean;
    addEventListener(type: string, listener: () => void, options?: { once?: boolean }): void;
  };
}

// ---------------------------------------------------------------------------
// Exports
// ---------------------------------------------------------------------------

