import type { ImageMaskCommand } from "@browser-engine/ir";
import type { ImageLayerMask } from "@browser-engine/gpu";

export function rasterImageLayerMask(mask: ImageMaskCommand, pixelRatio = 1): ImageLayerMask {
  const { area, origin, tile, step, src, repeatX, repeatY, sampling } = mask;
  return {
    area: mask.unclipped ? null : {
      x0: area.x * pixelRatio,
      y0: area.y * pixelRatio,
      x1: (area.x + area.width) * pixelRatio,
      y1: (area.y + area.height) * pixelRatio,
    },
    x: origin.x * pixelRatio,
    y: origin.y * pixelRatio,
    tileWidth: tile.width * pixelRatio,
    tileHeight: tile.height * pixelRatio,
    stepX: step.x * pixelRatio,
    stepY: step.y * pixelRatio,
    repeatX,
    repeatY,
    image: {
      kind: "image",
      width: src.width,
      height: src.height,
      rgba: src.pixels,
      ...(sampling === undefined ? {} : { sampling }),
    },
  };
}
