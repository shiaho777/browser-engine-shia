import { types } from "node:util";
import { DOMException } from "@browser-engine/guest/transport";

export interface CanvasImageData {
  readonly width: number;
  readonly height: number;
  readonly data: Uint8ClampedArray;
  readonly colorSpace: string;
}

export type CanvasImageDataConstructor = new (pixelsOrWidth: unknown, widthOrHeight?: unknown, height?: unknown) => CanvasImageData;
const imageDataObjects = new WeakSet<object>();

export function imageDataObject(value: unknown): value is CanvasImageData {
  return typeof value === "object" && value !== null && imageDataObjects.has(value);
}

export function imageDataInteger(value: unknown, typeError: (message: string) => Error, unsigned = false): number {
  if (typeof value === "bigint" || typeof value === "symbol") throw typeError("Invalid ImageData coordinate");
  const number = Math.trunc(Number(value));
  if (!Number.isFinite(number) || number < (unsigned ? 0 : -0x80000000) || number > (unsigned ? 0xffffffff : 0x7fffffff)) {
    throw typeError("ImageData coordinate is outside the allowed range");
  }
  return number;
}

export function makeImageDataConstructor(
  arrayType: () => Uint8ClampedArrayConstructor,
  typeError: (message: string) => Error,
): CanvasImageDataConstructor {
  return class ImageData implements CanvasImageData {
    readonly #width: number;
    readonly #height: number;
    readonly #data: Uint8ClampedArray;

    constructor(pixelsOrWidth: unknown, widthOrHeight?: unknown, height?: unknown) {
      if (types.isUint8ClampedArray(pixelsOrWidth)) {
        this.#data = pixelsOrWidth;
        this.#width = imageDataInteger(widthOrHeight, typeError, true);
        if (this.#width === 0 || this.#data.length === 0) throw new DOMException("ImageData is empty", "InvalidStateError");
        this.#height = height === undefined ? this.#data.length / (this.#width * 4) : imageDataInteger(height, typeError, true);
        if (!Number.isInteger(this.#height) || this.#data.length !== this.#width * this.#height * 4) {
          throw new DOMException("ImageData dimensions do not match its pixels", "IndexSizeError");
        }
      } else {
        if (ArrayBuffer.isView(pixelsOrWidth)) throw typeError("ImageData requires Uint8ClampedArray");
        this.#width = imageDataInteger(pixelsOrWidth, typeError, true);
        this.#height = imageDataInteger(widthOrHeight, typeError, true);
        if (this.#width === 0 || this.#height === 0) throw new DOMException("ImageData dimensions must be positive", "IndexSizeError");
        const PixelArray = arrayType();
        this.#data = new PixelArray(this.#width * this.#height * 4);
      }
      imageDataObjects.add(this);
    }

    get width(): number { return this.#width; }
    get height(): number { return this.#height; }
    get data(): Uint8ClampedArray { return this.#data; }
    get colorSpace(): string { return "srgb"; }
    get [Symbol.toStringTag](): string { return "ImageData"; }
  };
}

export const defaultImageData = makeImageDataConstructor(() => Uint8ClampedArray, (message) => new TypeError(message));
