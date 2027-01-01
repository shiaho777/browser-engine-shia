import { createRequire } from "node:module";

const requireModule = createRequire(import.meta.url);
let codec: typeof import("jpeg-js") | undefined;
export function jpegCodec(): typeof import("jpeg-js") {
  return codec ??= requireModule("jpeg-js") as typeof import("jpeg-js");
}
