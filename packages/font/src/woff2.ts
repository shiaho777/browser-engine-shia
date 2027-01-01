import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { createRequire } from "node:module";

interface Woff2Decoder {
  decompress(bytes: Uint8Array): Uint8Array | false;
}

let decoder: Woff2Decoder | undefined;

function loadDecoder(): Woff2Decoder {
  const file = createRequire(import.meta.url).resolve("wawoff2/build/decompress_binding.js");
  const scope: { Module?: Woff2Decoder } & Record<string, unknown> = {
    console, atob, TextDecoder, TextEncoder, Uint8Array, setTimeout, clearTimeout,
  };
  runInNewContext(`
    WebAssembly.instantiate = (bytes, imports) => {
      const module = new WebAssembly.Module(bytes);
      return { module, instance: new WebAssembly.Instance(module, imports) };
    };
    ${readFileSync(file, "utf8")}
  `, scope, { filename: file, microtaskMode: "afterEvaluate" });
  if (typeof scope.Module?.decompress !== "function") throw new Error("WOFF2 decoder did not initialize");
  return scope.Module;
}

const HEADER_SIZE = 48;
const MAX_FONT_SIZE = 64 * 1024 * 1024;

export function isWoff2(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x77 && bytes[1] === 0x4f && bytes[2] === 0x46 && bytes[3] === 0x32;
}

export function unwrapWoff2(bytes: Uint8Array): Uint8Array {
  if (!isWoff2(bytes) || bytes.length < HEADER_SIZE || bytes.length > MAX_FONT_SIZE) {
    throw new Error("Invalid WOFF2 header");
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(8) !== bytes.length || view.getUint32(20) > bytes.length - HEADER_SIZE) {
    throw new Error("Invalid WOFF2 length");
  }
  const input = Uint8Array.from(bytes);
  new DataView(input.buffer).setUint32(16, 0);
  const result = (decoder ??= loadDecoder()).decompress(input);
  if (result === false || result.length > MAX_FONT_SIZE) {
    throw new Error("Could not decompress WOFF2 font");
  }
  return Uint8Array.from(result);
}
