import { shade, type ClipRect, type Fragment } from "./pipeline.js";

export interface ImageLayerMask {
  readonly area: ClipRect | null;
  readonly x: number;
  readonly y: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly stepX: number;
  readonly stepY: number;
  readonly repeatX: boolean;
  readonly repeatY: boolean;
  readonly image: Extract<Fragment, { kind: "image" }>;
}

export function applyImageLayerMask(
  pixels: Uint8ClampedArray, width: number, region: ClipRect, mask: ImageLayerMask,
  originX = 0, originY = 0, scaleX = 1, scaleY = 1,
): void {
  const { area, tileWidth, tileHeight, image } = mask;
  const tiled = mask.stepX > 0 && mask.stepY > 0 && tileWidth > 0 && tileHeight > 0;
  for (let row = region.y0; row < region.y1; row += 1) {
    const y = (row + 0.5 - originY) / scaleY;
    const relativeY = y - mask.y;
    const sampleY = mask.repeatY ? relativeY - Math.floor(relativeY / mask.stepY) * mask.stepY : relativeY;
    const activeRow = tiled && (area === null || (y >= area.y0 && y < area.y1)) && sampleY >= 0 && sampleY < tileHeight;
    for (let column = region.x0; column < region.x1; column += 1) {
      const alpha = (row * width + column) * 4 + 3;
      if (pixels[alpha] === 0) continue;
      const x = (column + 0.5 - originX) / scaleX;
      const relativeX = x - mask.x;
      const sampleX = mask.repeatX ? relativeX - Math.floor(relativeX / mask.stepX) * mask.stepX : relativeX;
      pixels[alpha] = activeRow && (area === null || (x >= area.x0 && x < area.x1)) && sampleX >= 0 && sampleX < tileWidth
        ? pixels[alpha]! * shade(image, sampleX / tileWidth, sampleY / tileHeight).a : 0;
    }
  }
}
