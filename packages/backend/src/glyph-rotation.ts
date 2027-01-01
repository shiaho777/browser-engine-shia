import type { GlyphRaster } from "@browser-engine/font";

export function rotatedGlyphOrigin(
  x: number, y: number, size: number, ascent: number, advance: number, rotation: 90 | -90,
): { x: number; y: number } {
  return rotation === 90 ? { x: x + size - ascent, y } : { x: x + ascent, y: y + advance };
}

export function rotateGlyphRaster(raster: GlyphRaster<Float64Array | Uint8Array>, rotation: 90 | -90): GlyphRaster<Float64Array | Uint8Array> {
  const { width, height, coverage, left, top, rgba } = raster;
  const rotated = coverage.BYTES_PER_ELEMENT === 1 ? new Uint8Array(width * height) : new Float64Array(width * height);
  const pixels = rgba === undefined ? undefined : new Uint8ClampedArray(rgba.length);
  const clockwise = rotation === 90;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const index = clockwise ? x * height + (height - 1 - y) : (width - 1 - x) * height + y;
      rotated[index] = coverage[y * width + x]!;
      if (pixels !== undefined && rgba !== undefined) {
        const source = (y * width + x) * 4;
        pixels.set(rgba.subarray(source, source + 4), index * 4);
      }
    }
  }
  return {
    width: height, height: width, coverage: rotated,
    ...(pixels === undefined ? {} : { rgba: pixels }),
    left: clockwise ? top - height : -top,
    top: clockwise ? -left : left + width,
  };
}
