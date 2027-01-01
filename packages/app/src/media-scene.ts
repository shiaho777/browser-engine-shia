import { packSurface, overlayChanges, patchPixelBytes, videoPatches } from "./surface-patch.js";
import { randomUUID } from "node:crypto";
import { Buffer } from "node:buffer";
import { encodeSurfaceToPng } from "@browser-engine/backend/png";
import type { Surface } from "@browser-engine/backend";
import type { DecodedImage, DisplayList, PaintCmd } from "@browser-engine/ir";
import type { AudioPlayback, VideoPresentation } from "@browser-engine/cli";

export interface VideoScene {
  readonly id: string;
  readonly track: string;
  readonly overlay: Surface;
  readonly rect: readonly [number, number, number, number];
  readonly update?: { readonly base: string; readonly rects: readonly VideoOverlayRect[] };
}

export type VideoOverlayRect = readonly [x: number, y: number, width: number, height: number];

export interface MediaOutputUpdate {
  readonly kind: "media-output";
  readonly url: string;
  readonly audio: readonly AudioPlayback[];
  readonly presentation: VideoPresentation | null;
  readonly scene?: VideoScene | null;
}

export function videoSceneCommand(list: DisplayList, image: DecodedImage, flatten?: Map<number, PaintCmd | null>): Extract<PaintCmd, { op: "image" }> | undefined {
  const stack: number[] = [];
  const wrappers = new Set<number>();
  const clips = new Map<number, PaintCmd>();
  let found: Extract<PaintCmd, { op: "image" }> | undefined;
  let lastBlend = -1;
  let translated = -1;
  let offsetX = 0, offsetY = 0;
  for (let index = 0; index < list.commands.length; index++) {
    const command = list.commands[index]!;
    if (command.op === "push-layer") {
      if (command.blend && command.blend !== "normal") {
        if (found && stack.some(start => wrappers.has(start))) return;
        lastBlend = index;
      }
      stack.push(index);
    } else if (command.op === "pop-layer") {
      const start = stack.pop();
      if (start === undefined) return;
      if (wrappers.has(start)) wrappers.add(index);
      if (start === translated) {
        let x = 0, y = 0, depth = 0, pastVideo = false;
        const levels: number[] = [];
        for (let i = start; i < index; i++) {
          const current = list.commands[i]!;
          if (wrappers.has(i) && current.op === "push-layer") {
            levels.push(depth);
            x += current.transform[4];
            y += current.transform[5];
            if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return;
          } else if (wrappers.has(i) && current.op === "pop-layer") {
            if (depth !== levels.pop()) return;
          } else if (current.op === "push-clip" && !pastVideo) {
            depth++;
            const shift = (rect: typeof current.rect) => ({ ...rect,
              x: (rect.x + x) as typeof rect.x, y: (rect.y + y) as typeof rect.y });
            clips.set(i, { ...current, rect: shift(current.rect),
              ...(current.exclude ? { exclude: shift(current.exclude) } : {}) });
          } else if (current.op === "pop-clip" && pastVideo && depth > 0) {
            depth--;
          } else if (current === found) pastVideo = true;
          else return;
        }
        if (depth || levels.length !== 1) return;
      }
    } else if (command.op === "image" && command.src === image) {
      if (found || command.srcRect !== undefined) return;
      for (const start of stack) {
        const layer = list.commands[start]!;
        if (layer.op !== "push-layer" || lastBlend >= start || layer.opacity !== 1 || layer.mask ||
            layer.filter && layer.filter !== "none" ||
            !layer.transform.every((value, i) => i >= 4 ? Number.isSafeInteger(value) : value === (i === 0 || i === 3 ? 1 : 0))) return;
        if (layer.transform[4] || layer.transform[5]) {
          if (translated < 0) translated = start;
          offsetX += layer.transform[4];
          offsetY += layer.transform[5];
        }
        wrappers.add(start);
      }
      const { x, y, width, height } = command.rect;
      if (width <= 0 || height <= 0 || ![x, y, width, height].every(Number.isFinite)) return;
      found = command;
    }
  }
  if (stack.length) return;
  if (flatten) {
    for (const index of wrappers) flatten.set(index, null);
    for (const [index, clip] of clips) flatten.set(index, clip);
  }
  if (found && (offsetX || offsetY)) {
    const { x, y } = found.rect;
    if (!Number.isSafeInteger(offsetX) || !Number.isSafeInteger(offsetY)) return;
    return { ...found, rect: { ...found.rect, x: (x + offsetX) as typeof x, y: (y + offsetY) as typeof y } };
  }
  return found;
}

const encoded = new WeakMap<VideoScene, Uint8Array>();

export function videoScenePng(scene: VideoScene): Uint8Array {
  let png = encoded.get(scene);
  if (png === undefined) {
    png = encodeSurfaceToPng(scene.overlay, { level: 1 });
    encoded.set(scene, png);
  }
  return png;
}

export function copyVideoOverlayPixels(pixels: Uint8ClampedArray): Uint8ClampedArray<SharedArrayBuffer> {
  const shared = new Uint8ClampedArray(new SharedArrayBuffer(pixels.byteLength));
  shared.set(pixels);
  return shared;
}

export function videoScene(track: string, overlay: Surface, cutout: Extract<PaintCmd, { op: "image" }>, pixelRatio: number,
  update?: VideoScene["update"]): VideoScene {
  const { x, y, width, height } = cutout.rect;
  const pixels = overlay.pixels.buffer instanceof SharedArrayBuffer ? overlay.pixels : copyVideoOverlayPixels(overlay.pixels);
  return { id: randomUUID(), track, overlay: { pixels, width: overlay.width, height: overlay.height },
    rect: [x * pixelRatio, y * pixelRatio, width * pixelRatio, height * pixelRatio], ...(update === undefined ? {} : { update }) };
}

export function videoScenePatch(scene: VideoScene, baseId: string, baseToken: number, previous?: Surface):
  { bytes: Buffer; pixelBytes: number; source: "renderer" | "pixels" } | undefined {
  const { pixels, width, height } = scene.overlay;
  if (pixels.byteLength !== width * height * 4) return undefined;
  const raw = Buffer.from(pixels.buffer, pixels.byteOffset, pixels.byteLength);
  let rects = scene.update?.base === baseId ? scene.update.rects : [];
  let pixelBytes = patchPixelBytes(rects, width, height);
  const prepared = videoPatches.get(scene);
  if (prepared && pixelBytes !== undefined) {
    videoPatches.delete(scene);
    prepared.writeUInt32LE(baseToken, 0);
    scene.rect.forEach((value, index) => prepared.writeFloatLE(value, 8 + index * 4));
    return { bytes: prepared, pixelBytes, source: "renderer" };
  }
  let source: "renderer" | "pixels" = "renderer";
  if (pixelBytes === undefined && previous?.width === width && previous.height === height && previous.pixels.byteLength === raw.byteLength) {
    const old = previous.pixels;
    rects = overlayChanges(raw, Buffer.from(old.buffer, old.byteOffset, old.byteLength), width, height);
    pixelBytes = patchPixelBytes(rects, width, height);
    source = "pixels";
  }
  if (pixelBytes === undefined) return undefined;
  return { bytes: packSurface(raw, width, rects, pixelBytes, baseToken, scene.rect), pixelBytes, source };
}
