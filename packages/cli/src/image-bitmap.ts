import { DOMException, getGuestBlobData } from "@browser-engine/guest";
import type { DecodedImage } from "@browser-engine/ir";
import { imageDataObject } from "./image-data.js";

export function createImageBitmapApi(
  promise: () => PromiseConstructor,
  resolveSource?: (source: unknown) => DecodedImage | undefined,
  typeError: (message: string) => Error = message => new TypeError(message),
) {
  const bitmapImages = new WeakMap<object, DecodedImage>();
  const branded = new WeakSet<object>();
  const assertBitmap = (value: object): void => {
    if (!branded.has(value)) throw typeError("Illegal invocation");
  };
  class ImageBitmap {
    constructor() { throw typeError("Illegal constructor"); }
    get width(): number {
      assertBitmap(this);
      return bitmapImages.get(this)?.width ?? 0;
    }
    get height(): number {
      assertBitmap(this);
      return bitmapImages.get(this)?.height ?? 0;
    }
    close(): void {
      assertBitmap(this);
      bitmapImages.delete(this);
    }
    get [Symbol.toStringTag](): string { return "ImageBitmap"; }
  }
  const makeImageBitmap = (image: DecodedImage): object => {
    const bitmap = Object.create(ImageBitmap.prototype) as object;
    branded.add(bitmap);
    bitmapImages.set(bitmap, image);
    return bitmap;
  };
  const copyPixels = (image: DecodedImage): DecodedImage =>
    ({ width: image.width, height: image.height, pixels: image.pixels.slice() });
  const createImageBitmap = (source: unknown): Promise<object> => promise().resolve().then(async () => {
    if (typeof source !== "object" || source === null) throw typeError("createImageBitmap: unsupported image source");
    if (branded.has(source)) {
      const existing = bitmapImages.get(source);
      if (existing === undefined) throw new DOMException("The image bitmap is closed.", "InvalidStateError");
      return makeImageBitmap(copyPixels(existing));
    }
    const blob = getGuestBlobData(source);
    if (blob !== undefined) {
      if (blob.bytes.length === 0) throw new DOMException("The source image could not be decoded.", "InvalidStateError");
      const [{ sniffImageFormat }, { warmDecodeImageBytes }] = await Promise.all([
        import("@browser-engine/backend"), import("./images.js"),
      ]);
      const decoded = sniffImageFormat(blob.bytes) === "svg" ? undefined : await warmDecodeImageBytes(blob.bytes);
      if (decoded === undefined) throw new DOMException("The source image could not be decoded.", "InvalidStateError");
      return makeImageBitmap({ width: decoded.width, height: decoded.height, pixels: decoded.pixels });
    }
    const resolved = resolveSource?.(source);
    if (resolved !== undefined) return makeImageBitmap(resolved);
    if (!imageDataObject(source)) throw typeError("createImageBitmap: unsupported image source");
    const { width, height, data } = source;
    if (width === 0 || height === 0 || data.length !== width * height * 4) {
      throw new DOMException("The image data has no pixels.", "InvalidStateError");
    }
    return makeImageBitmap({ width, height, pixels: Uint8ClampedArray.from(data) });
  });
  return { ImageBitmap, bitmapImages, makeImageBitmap, createImageBitmap };
}
