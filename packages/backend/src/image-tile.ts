import { minifyImage } from "./image-crop.js";
import { shade, tileImageFragment } from "@browser-engine/gpu/raster";
import type { Color, ImageTileCommand } from "@browser-engine/ir";

export function imageTileSampler(command: ImageTileCommand, scaleX = 1, scaleY = 1): (x: number, y: number) => Color {
  const src = command.sampling === "linear"
    ? minifyImage(command.src, command.tile.width * scaleX, command.tile.height * scaleY) : command.src;
  const fragment = tileImageFragment({ ...command, src });
  return (x, y) => shade(fragment, (x - command.area.x) / command.area.width, (y - command.area.y) / command.area.height);
}
