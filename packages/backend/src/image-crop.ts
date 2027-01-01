import type { DecodedImage, Rect } from "@browser-engine/ir";

export function cropDecoded(src: DecodedImage, srcRect: Rect | undefined): DecodedImage {
  if (srcRect === undefined) return src;
  const x0 = Math.max(0, Math.min(src.width, Math.floor(Number(srcRect.x))));
  const y0 = Math.max(0, Math.min(src.height, Math.floor(Number(srcRect.y))));
  const x1 = Math.max(x0, Math.min(src.width, Math.ceil(Number(srcRect.x) + Number(srcRect.width))));
  const y1 = Math.max(y0, Math.min(src.height, Math.ceil(Number(srcRect.y) + Number(srcRect.height))));
  const width = x1 - x0;
  const height = y1 - y0;
  if (width <= 0 || height <= 0 || (width === src.width && height === src.height)) return src;
  const pixels = new Uint8ClampedArray(width * height * 4);
  for (let y = 0; y < height; y += 1) {
    const from = ((y0 + y) * src.width + x0) * 4;
    pixels.set(src.pixels.subarray(from, from + width * 4), y * width * 4);
  }
  return { width, height, pixels };
}

const scaledImages = new WeakMap<DecodedImage, DecodedImage>();

export function minifyImage(src: DecodedImage, targetWidth: number, targetHeight: number): DecodedImage {
  if (!(targetWidth > 0 && targetHeight > 0)) return src;
  const width = src.width >= 2 * targetWidth ? Math.max(1, Math.round(targetWidth)) : src.width;
  const height = src.height >= 2 * targetHeight ? Math.max(1, Math.round(targetHeight)) : src.height;
  if ((width === src.width && height === src.height) || !width || !height) return src;
  const cached = scaledImages.get(src);
  if (cached && cached.width === width && cached.height === height) return cached;
  const pixels = new Uint8ClampedArray(width * height * 4);
  const dx = src.width / width;
  const dy = src.height / height;
  const area = dx * dy;
  const data = src.pixels;
  let offset = 0;
  for (let y = 0; y < height; y++) {
    const y0 = y * dy;
    const y1 = Math.min(src.height, (y + 1) * dy);
    for (let x = 0; x < width; x++) {
      const x0 = x * dx;
      const x1 = Math.min(src.width, (x + 1) * dx);
      let r = 0, g = 0, b = 0, a = 0;
      for (let j = Math.floor(y0); j < y1; j++) {
        const sy = Math.min(y1, j + 1) - Math.max(y0, j);
        let index = (j * src.width + Math.floor(x0)) * 4;
        for (let i = Math.floor(x0); i < x1; i++, index += 4) {
          const weight = (Math.min(x1, i + 1) - Math.max(x0, i)) * sy * data[index + 3]!;
          a += weight;
          r += data[index]! * weight;
          g += data[index + 1]! * weight;
          b += data[index + 2]! * weight;
        }
      }
      if (a) {
        pixels[offset] = r / a;
        pixels[offset + 1] = g / a;
        pixels[offset + 2] = b / a;
        pixels[offset + 3] = a / area;
      }
      offset += 4;
    }
  }
  const reduced = { width, height, pixels };
  if (src.format && !src.frames && pixels.byteLength <= 4 * 1024 * 1024) scaledImages.set(src, reduced);
  return reduced;
}
