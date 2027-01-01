import { UIEvent, type UIEventInit } from "./event-system.js";

export interface TouchInit {
  identifier: number;
  target: object;
  clientX?: number;
  clientY?: number;
  screenX?: number;
  screenY?: number;
  pageX?: number;
  pageY?: number;
  radiusX?: number;
  radiusY?: number;
  rotationAngle?: number;
  force?: number;
}

export class Touch {
  readonly #values: Required<TouchInit>;

  constructor(init: TouchInit, TypeErrorClass: new (message: string) => Error = TypeError) {
    const target = init?.target as { addEventListener?: unknown } | undefined;
    if (init == null || init.identifier === undefined || typeof target?.addEventListener !== "function") {
      throw new TypeErrorClass("Touch requires an identifier and an event target");
    }
    this.#values = {
      identifier: +init.identifier | 0,
      target: init.target,
      clientX: +(init.clientX ?? 0),
      clientY: +(init.clientY ?? 0),
      screenX: +(init.screenX ?? 0),
      screenY: +(init.screenY ?? 0),
      pageX: +(init.pageX ?? 0),
      pageY: +(init.pageY ?? 0),
      radiusX: Math.fround(init.radiusX ?? 0),
      radiusY: Math.fround(init.radiusY ?? 0),
      rotationAngle: Math.fround(init.rotationAngle ?? 0),
      force: Math.fround(init.force ?? 0),
    };
  }

  get identifier(): number { return this.#values.identifier; }
  get target(): object { return this.#values.target; }
  get clientX(): number { return this.#values.clientX; }
  get clientY(): number { return this.#values.clientY; }
  get screenX(): number { return this.#values.screenX; }
  get screenY(): number { return this.#values.screenY; }
  get pageX(): number { return this.#values.pageX; }
  get pageY(): number { return this.#values.pageY; }
  get radiusX(): number { return this.#values.radiusX; }
  get radiusY(): number { return this.#values.radiusY; }
  get rotationAngle(): number { return this.#values.rotationAngle; }
  get force(): number { return this.#values.force; }
  get [Symbol.toStringTag](): string { return "Touch"; }
}

const touchListToken = Symbol();

export class TouchList implements Iterable<Touch> {
  readonly [index: number]: Touch;
  readonly #items: readonly Touch[];
  readonly #TypeError: new (message: string) => Error;

  constructor(token?: symbol, source?: Iterable<Touch>, TypeErrorClass: new (message: string) => Error = TypeError) {
    if (token !== touchListToken) throw new TypeErrorClass("Illegal constructor");
    this.#TypeError = TypeErrorClass;
    this.#items = source === undefined ? [] : [...source];
    for (const [index, touch] of this.#items.entries()) {
      if (!(touch instanceof Touch)) throw new TypeErrorClass("Touch list entries must be Touch objects");
      Object.defineProperty(this, index, { value: touch, enumerable: true, configurable: true });
    }
  }

  get length(): number { return this.#items.length; }
  get [Symbol.toStringTag](): string { return "TouchList"; }

  item(index: number): Touch | null {
    if (arguments.length === 0) throw new this.#TypeError("TouchList.item requires an index");
    return this.#items[+index >>> 0] ?? null;
  }

  [Symbol.iterator](): Iterator<Touch> { return this.#items.values(); }
}

export interface TouchEventInit extends UIEventInit {
  touches?: Iterable<Touch>;
  targetTouches?: Iterable<Touch>;
  changedTouches?: Iterable<Touch>;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
}

export class TouchEvent extends UIEvent {
  readonly #touches: TouchList;
  readonly #targetTouches: TouchList;
  readonly #changedTouches: TouchList;
  readonly #altKey: boolean;
  readonly #ctrlKey: boolean;
  readonly #metaKey: boolean;
  readonly #shiftKey: boolean;

  constructor(type: string, init?: TouchEventInit, List: typeof TouchList = TouchList) {
    if (arguments.length === 0) throw new TypeError("TouchEvent requires an event type");
    super(type, init);
    this.#touches = new List(touchListToken, init?.touches);
    this.#targetTouches = new List(touchListToken, init?.targetTouches);
    this.#changedTouches = new List(touchListToken, init?.changedTouches);
    this.#altKey = Boolean(init?.altKey);
    this.#ctrlKey = Boolean(init?.ctrlKey);
    this.#metaKey = Boolean(init?.metaKey);
    this.#shiftKey = Boolean(init?.shiftKey);
  }

  get touches(): TouchList { return this.#touches; }
  get targetTouches(): TouchList { return this.#targetTouches; }
  get changedTouches(): TouchList { return this.#changedTouches; }
  get altKey(): boolean { return this.#altKey; }
  get ctrlKey(): boolean { return this.#ctrlKey; }
  get metaKey(): boolean { return this.#metaKey; }
  get shiftKey(): boolean { return this.#shiftKey; }
  get [Symbol.toStringTag](): string { return "TouchEvent"; }
}
