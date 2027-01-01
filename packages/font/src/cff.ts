import * as hb from "harfbuzzjs";
import { harfBuzzFaceFor } from "./harfbuzz.js";
import type { GlyphOutline, GlyphPoint } from "./types.js";

export function cffOutlineReader(bytes: Uint8Array, faceIndex: number, unitsPerEm: number): (glyphId: number) => GlyphOutline {
  let font: InstanceType<typeof hb.Font> | undefined;
  return (glyphId) => {
    if (!font) {
      font = new hb.Font(harfBuzzFaceFor(hb, bytes, faceIndex));
      font.setScale(unitsPerEm, unitsPerEm);
    }
    return outlineFromHarfBuzz(font, glyphId);
  };
}

export function outlineFromHarfBuzz(font: InstanceType<typeof hb.Font>, glyphId: number): GlyphOutline {
  const contours: GlyphPoint[][] = [];
  let contour: GlyphPoint[] = [];
  const close = (): void => {
    if (contour.length > 1) contours.push(contour);
    contour = [];
  };
  for (const { type, values } of font.glyphToJson(glyphId)) {
    if (type === "M") {
      close();
      contour.push({ x: values[0]!, y: values[1]!, onCurve: true });
    } else if (type === "L") {
      contour.push({ x: values[0]!, y: values[1]!, onCurve: true });
    } else if (type === "Q") {
      contour.push({ x: values[0]!, y: values[1]!, onCurve: false }, { x: values[2]!, y: values[3]!, onCurve: true });
    } else if (type === "C") {
      contour.push(
        { x: values[0]!, y: values[1]!, onCurve: false, cubic: true },
        { x: values[2]!, y: values[3]!, onCurve: false, cubic: true },
        { x: values[4]!, y: values[5]!, onCurve: true },
      );
    } else if (type === "Z") {
      close();
    }
  }
  close();
  const bounds = font.glyphExtents(glyphId);
  const x = bounds?.xBearing ?? 0;
  const y = bounds?.yBearing ?? 0;
  const xEnd = x + (bounds?.width ?? 0);
  const yEnd = y + (bounds?.height ?? 0);
  return { contours, xMin: Math.min(x, xEnd), yMin: Math.min(y, yEnd), xMax: Math.max(x, xEnd), yMax: Math.max(y, yEnd) };
}
