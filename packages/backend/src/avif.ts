import { readFile } from "node:fs/promises";
import type { DecodedImage, ImageAnimation } from "@browser-engine/ir";
import type { AvifModule } from "../bin/avif/decoder.mjs";
import { avifDisplaySize, type AvifImageGeometry } from "./avif-header.js";

let decoder: AvifModule | undefined;
let initialization: Promise<void> | undefined;
const animationHandles = new FinalizationRegistry<{ readonly decoder: AvifModule; readonly handle: number }>(({ decoder, handle }) => {
  decoder._shia_avif_close(handle);
});

export function loadAvifDecoder(): Promise<void> {
  initialization ??= (async () => {
    const { default: create } = await import("../bin/avif/decoder.mjs");
    const wasmBinary = new Uint8Array(await readFile(new URL("../bin/avif/decoder.wasm", import.meta.url)));
    decoder = await create({ wasmBinary });
  })().catch((error: unknown) => {
    initialization = undefined;
    throw error;
  });
  return initialization;
}

function transformPixels(frame: { width: number; height: number; data: Uint8ClampedArray }, geometry: AvifImageGeometry): DecodedImage {
  const crop = geometry.aperture ?? geometry.encoded;
  const { width, height } = avifDisplaySize(geometry);
  const pixels = new Uint8ClampedArray(width * height * 4);
  const data = frame.data.byteOffset % 4 === 0 ? frame.data : new Uint8ClampedArray(frame.data);
  const source = new Uint32Array(data.buffer, data.byteOffset, frame.width * frame.height);
  const dest = new Uint32Array(pixels.buffer);
  for (let y = 0; y < height; y += 1) {
    const ry = geometry.mirror === 0 ? height - 1 - y : y;
    for (let x = 0; x < width; x += 1) {
      const rx = geometry.mirror === 1 ? width - 1 - x : x;
      let sx = rx;
      let sy = ry;
      switch (geometry.rotation) {
        case 1: sx = crop.width - 1 - ry; sy = rx; break;
        case 2: sx = crop.width - 1 - rx; sy = crop.height - 1 - ry; break;
        case 3: sx = ry; sy = crop.height - 1 - rx; break;
      }
      dest[y * width + x] = source[sy * frame.width + sx]!;
    }
  }
  return { width, height, pixels, format: "avif" };
}

function frameAt(decoder: AvifModule, handle: number, geometry: AvifImageGeometry, index: number): DecodedImage | undefined {
  const pointer = decoder._shia_avif_frame(handle, index);
  if (pointer === 0) return undefined;
  const { width, height } = geometry.encoded;
  const data = new Uint8ClampedArray(decoder.HEAPU8.buffer, pointer, width * height * 4);
  if (geometry.rotation !== 0 || geometry.mirror !== undefined || geometry.aperture !== undefined) {
    return transformPixels({ width, height, data }, geometry);
  }
  return { width, height, pixels: new Uint8ClampedArray(data), format: "avif" };
}

export function decodeAvif(bytes: Uint8Array): DecodedImage | undefined {
  const module = decoder;
  if (module === undefined || bytes.byteLength === 0) return undefined;
  let handle = 0;
  try {
    const input = module._malloc(bytes.byteLength);
    if (input === 0) return undefined;
    module.HEAPU8.set(bytes, input);
    handle = module._shia_avif_open(input, bytes.byteLength);
    if (handle === 0) return undefined;
    const location = module._shia_avif_geometry(handle) / 4;
    const [width, height, cropWidth, cropHeight, rotation, mirror] = module.HEAPU32.subarray(location, location + 6);
    const geometry: AvifImageGeometry = {
      encoded: { width: width!, height: height! },
      rotation: rotation!,
      ...(cropWidth === width && cropHeight === height ? {} : { aperture: { width: cropWidth!, height: cropHeight! } }),
      ...(mirror === 0 ? {} : { mirror: mirror! - 1 }),
    };
    const first = frameAt(module, handle, geometry, 0);
    if (first === undefined) return undefined;
    const count = module._shia_avif_count(handle);
    if (count < 2) return first;
    const delaysMs = new Float64Array(count);
    for (let index = 0; index < count; index += 1) {
      const delay = module._shia_avif_duration(handle, index);
      if (!Number.isFinite(delay) || delay < 0) return undefined;
      delaysMs[index] = delay;
    }
    const sequence = handle;
    const repetition = module._shia_avif_repetition(sequence);
    const animation: ImageAnimation = {
      delaysMs,
      retainedBytes: bytes.byteLength + delaysMs.byteLength + geometry.encoded.width * geometry.encoded.height * 16,
      pixelsAt(index) {
        if (!Number.isInteger(index) || index < 0 || index >= count) return undefined;
        if (index === 0) return first.pixels;
        try {
          return frameAt(module, sequence, geometry, index)?.pixels;
        } catch {
          return undefined;
        }
      },
    };
    animationHandles.register(animation, { decoder: module, handle: sequence });
    handle = 0;
    return { ...first, animation, ...(repetition < 0 ? {} : { loopCount: repetition + 1 }) };
  } catch {
    return undefined;
  } finally {
    if (handle !== 0) module._shia_avif_close(handle);
  }
}
