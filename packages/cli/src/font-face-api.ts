import { types } from "node:util";

import { coerceGuestString, DOMException } from "@browser-engine/guest";
import type { FontSelect } from "@browser-engine/font";

import { parseFontQuery, type WebFont } from "./webfont-state.js";

interface FontFaceSetSource {
  create(family: string, source: string | Uint8Array, descriptors: readonly { property: string; value: string }[]): WebFont;
  fonts(families?: readonly string[], selection?: FontSelect, text?: string): WebFont[];
  set(font: WebFont, enabled: boolean): boolean;
  ready(): Promise<object>;
  status(): "loading" | "loaded";
}

interface FontFaceRealm {
  array(): ArrayConstructor;
  promise(): PromiseConstructor;
  typeError(message: string): Error;
}

export function createFontFaceSet(source: FontFaceSetSource, realm: FontFaceRealm): {
  FontFace: new (family: unknown, source: unknown, descriptors?: unknown) => object;
  fonts: object;
} {
  const cssFaceToken = Symbol();
  const cssFontFaces = new WeakMap<WebFont, FontFace>();
  const webFontsByFace = new WeakMap<object, WebFont>();
  class FontFace {
    readonly #font: WebFont;
    #loaded: Promise<FontFace> | undefined;

    constructor(family: unknown, input: unknown, descriptors?: unknown) {
      if (family === cssFaceToken) {
        this.#font = input as WebFont;
      } else {
        if (arguments.length < 2) throw realm.typeError("FontFace requires a family and source");
        const familyName = coerceGuestString(family);
        let data: string | Uint8Array;
        if (ArrayBuffer.isView(input) || types.isAnyArrayBuffer(input)) {
          const buffer = ArrayBuffer.isView(input) ? input.buffer : input;
          if (types.isSharedArrayBuffer(buffer)) throw realm.typeError("FontFace source cannot be shared");
          try {
            data = ArrayBuffer.isView(input)
              ? new Uint8Array(buffer, input.byteOffset, input.byteLength).slice()
              : new Uint8Array(buffer).slice();
          } catch {
            throw realm.typeError("Invalid FontFace buffer");
          }
        } else data = coerceGuestString(input);
        const declared: { property: string; value: string }[] = [];
        if (typeof descriptors === "object" && descriptors !== null) {
          const dict = descriptors as Record<string, unknown>;
          for (const [attribute, property] of [
            ["display", "font-display"], ["stretch", "font-stretch"], ["style", "font-style"],
            ["unicodeRange", "unicode-range"], ["variationSettings", "font-variation-settings"], ["weight", "font-weight"],
          ] as const) {
            const value = dict[attribute];
            if (value !== undefined) declared.push({ property, value: coerceGuestString(value) });
          }
        }
        this.#font = source.create(familyName, data, declared);
      }
      cssFontFaces.set(this.#font, this);
      webFontsByFace.set(this, this.#font);
    }

    get [Symbol.toStringTag](): string { return "FontFace"; }
    get family(): string { return this.#font.descriptor.familyName ?? this.#font.descriptor.family; }
    get style(): string { return this.#font.descriptor.italic ? "italic" : "normal"; }
    get weight(): string {
      const { lo, hi } = this.#font.descriptor.weight;
      return lo === hi ? String(lo) : `${lo} ${hi}`;
    }
    get status(): WebFont["status"] { return this.#font.status; }
    get loaded(): Promise<FontFace> {
      this.#loaded ??= new (realm.promise())((resolve, reject) => {
        void this.#font.finished.then((event) => {
          if (event.status === "registered") resolve(this);
          else reject(new DOMException("The font could not be loaded", this.#font.errorName));
        });
      });
      return this.#loaded;
    }
    load(): Promise<FontFace> {
      this.#font.request(true);
      return this.loaded;
    }
  }
  const cssFontFace = (font: WebFont): FontFace => cssFontFaces.get(font) ?? new FontFace(cssFaceToken, font);
  const fontDefinition = (face: unknown): WebFont => {
    const font = typeof face === "object" && face !== null ? webFontsByFace.get(face) : undefined;
    if (font === undefined) throw realm.typeError("Expected a FontFace");
    return font;
  };
  const selectCssFonts = (font: string, sample: string): WebFont[] => {
    const query = parseFontQuery(font);
    if (query === null) throw new DOMException("Invalid font shorthand", "SyntaxError");
    return source.fonts(query.families, query.selection, sample);
  };
  const fonts = {
    get [Symbol.toStringTag](): string { return "FontFaceSet"; },
    load(...args: unknown[]): Promise<FontFace[]> {
      if (args.length === 0) throw realm.typeError("FontFaceSet.load requires a font");
      const font = coerceGuestString(args[0]);
      const sample = args[1] === undefined ? " " : coerceGuestString(args[1]);
      const RealmPromise = realm.promise();
      try {
        return RealmPromise.all(selectCssFonts(font, sample).map(entry => cssFontFace(entry).load()))
          .then(faces => realm.array().from(faces));
      } catch (error) {
        return RealmPromise.reject(error);
      }
    },
    check(...args: unknown[]): boolean {
      if (args.length === 0) throw realm.typeError("FontFaceSet.check requires a font");
      const font = coerceGuestString(args[0]);
      const sample = args[1] === undefined ? " " : coerceGuestString(args[1]);
      return selectCssFonts(font, sample).every((entry) => entry.status === "loaded");
    },
    get size(): number { return source.fonts().length; },
    add(face: unknown): object {
      const font = fontDefinition(face);
      const collection = source.fonts();
      if (!collection.includes(font)) {
        if (!font.scripted) throw new DOMException("CSS-connected font cannot be added", "InvalidModificationError");
        source.set(font, true);
      }
      return this;
    },
    delete(face: unknown): boolean {
      return source.set(fontDefinition(face), false);
    },
    clear(): void {
      for (const font of source.fonts()) source.set(font, false);
    },
    has(face: unknown): boolean {
      return source.fonts().includes(fontDefinition(face));
    },
    values(): IterableIterator<FontFace> {
      return realm.array().from(source.fonts(), cssFontFace).values();
    },
    keys(): IterableIterator<FontFace> { return this.values(); },
    entries(): IterableIterator<FontFace[]> {
      const Array = realm.array();
      return Array.from(this.values(), (face) => Array.of(face, face)).values();
    },
    forEach(callback: unknown, receiver?: unknown): void {
      if (typeof callback !== "function") throw realm.typeError("FontFaceSet.forEach requires a callback");
      for (const face of this.values()) Reflect.apply(callback, receiver, [face, face, this]);
    },
    [Symbol.iterator](): IterableIterator<FontFace> { return this.values(); },
    get ready(): Promise<object> { return source.ready(); },
    get status(): "loading" | "loaded" {
      return source.status();
    },
  };
  return { FontFace, fonts };
}
