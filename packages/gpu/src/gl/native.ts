import { createRequire } from "node:module";
import type { DecodedImage } from "@browser-engine/ir";
import { GL, type GLContextAttributes } from "./context.js";

type NativeObject = Record<string, unknown>;
type NativeFactory = (width: number, height: number, attrs: Record<string, unknown>) => NativeObject | null;
const require = createRequire(import.meta.url);
let factory: NativeFactory | null | undefined;

const call = (target: NativeObject, method: string, args: readonly unknown[] = []): unknown => {
  const implementation = target[method];
  return typeof implementation === "function" ? (implementation as (...values: unknown[]) => unknown).apply(target, [...args]) : undefined;
};

function loadFactory(): NativeFactory | null {
  if (factory !== undefined) return factory;
  try {
    const loaded: unknown = require("@kmamal/gl");
    factory = typeof loaded === "function" ? loaded as NativeFactory : null;
  } catch { factory = null; }
  return factory;
}

function asObject(value: unknown): NativeObject | undefined {
  return typeof value === "object" && value !== null ? value as NativeObject : undefined;
}

const drawingMethods = new Set(["clear", "drawArrays", "drawElements", "drawArraysInstancedANGLE", "drawElementsInstancedANGLE"]);
const clampSide = (side: number): number => Math.max(1, Math.floor(side));
const maxSurfacePixels = 16 * 1024 * 1024;

export class NativeWebGLDevice {
  #bitmap: DecodedImage | undefined;
  #dirty = true;
  #presented = false;
  #disposed = false;
  #framebuffer: unknown = null;

  constructor(readonly context: NativeObject, readonly renderer: string, private readonly preserve: boolean) {}

  get width(): number { return Number(this.context["drawingBufferWidth"]); }
  get height(): number { return Number(this.context["drawingBufferHeight"]); }
  get lost(): boolean { return this.#disposed || call(this.context, "isContextLost") === true; }

  invoke(method: string, args: readonly unknown[], target = this.context): unknown {
    if (this.#disposed) return undefined;
    if (drawingMethods.has(method) && this.#framebuffer === null) {
      if (this.#presented && !this.preserve) this.#clearPresentedBuffer();
      this.#presented = false;
      this.#dirty = true;
    }
    const result = call(target, method, args);
    if (target === this.context && (method === "bindFramebuffer" || method === "deleteFramebuffer")) {
      this.#framebuffer = call(this.context, "getParameter", [GL.FRAMEBUFFER_BINDING]) ?? null;
    }
    return result;
  }

  #clearPresentedBuffer(): void {
    const context = this.context;
    const clear = call(context, "getParameter", [GL.COLOR_CLEAR_VALUE]);
    const mask = call(context, "getParameter", [GL.COLOR_WRITEMASK]);
    const depth = call(context, "getParameter", [GL.DEPTH_CLEAR_VALUE]);
    const depthMask = call(context, "getParameter", [GL.DEPTH_WRITEMASK]);
    const stencil = call(context, "getParameter", [GL.STENCIL_CLEAR_VALUE]);
    const stencilFront = call(context, "getParameter", [GL.STENCIL_WRITEMASK]);
    const stencilBack = call(context, "getParameter", [GL.STENCIL_BACK_WRITEMASK]);
    const scissored = call(context, "isEnabled", [GL.SCISSOR_TEST]) === true;
    if (scissored) call(context, "disable", [GL.SCISSOR_TEST]);
    call(context, "colorMask", [true, true, true, true]);
    call(context, "depthMask", [true]);
    call(context, "stencilMask", [0xff]);
    call(context, "clearColor", [0, 0, 0, 0]);
    call(context, "clearDepth", [1]);
    call(context, "clearStencil", [0]);
    call(context, "clear", [GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT | GL.STENCIL_BUFFER_BIT]);
    if (Array.isArray(clear) || clear instanceof Float32Array) call(context, "clearColor", Array.from(clear));
    if (Array.isArray(mask)) call(context, "colorMask", mask);
    call(context, "clearDepth", [depth]);
    call(context, "depthMask", [depthMask]);
    call(context, "clearStencil", [stencil]);
    call(context, "stencilMaskSeparate", [GL.FRONT, stencilFront]);
    call(context, "stencilMaskSeparate", [GL.BACK, stencilBack]);
    if (scissored) call(context, "enable", [GL.SCISSOR_TEST]);
  }

  resize(width: number, height: number): void {
    const w = clampSide(width);
    const h = clampSide(height);
    if (this.#disposed || !Number.isSafeInteger(w * h) || w * h > maxSurfacePixels || (w === this.width && h === this.height)) return;
    const extension = asObject(call(this.context, "getExtension", ["STACKGL_resize_drawingbuffer"]));
    if (extension === undefined) return;
    call(extension, "resize", [w, h]);
    this.#dirty = true;
    this.#presented = false;
  }

  snapshot(): DecodedImage {
    const width = this.width;
    const height = this.height;
    if (this.#dirty || this.#bitmap === undefined) {
      const pixels = new Uint8ClampedArray(width * height * 4);
      if (!this.lost) {
        const raw = new Uint8Array(pixels.length);
        if (this.#framebuffer !== null) call(this.context, "bindFramebuffer", [GL.FRAMEBUFFER, null]);
        try { call(this.context, "readPixels", [0, 0, width, height, GL.RGBA, GL.UNSIGNED_BYTE, raw]); }
        finally { if (this.#framebuffer !== null) call(this.context, "bindFramebuffer", [GL.FRAMEBUFFER, this.#framebuffer]); }
        const stride = width * 4;
        for (let row = 0; row < height; row += 1) {
          pixels.set(raw.subarray((height - row - 1) * stride, (height - row) * stride), row * stride);
        }
      }
      this.#bitmap = { width, height, pixels };
      this.#dirty = false;
    }
    this.#presented = true;
    return this.#bitmap;
  }

  clearDrawingBuffer(): void {
    if (this.lost) return;
    if (this.#framebuffer !== null) call(this.context, "bindFramebuffer", [GL.FRAMEBUFFER, null]);
    try { this.#clearPresentedBuffer(); }
    finally { if (this.#framebuffer !== null) call(this.context, "bindFramebuffer", [GL.FRAMEBUFFER, this.#framebuffer]); }
    this.#dirty = true;
    this.#presented = false;
  }

  dispose(): void {
    if (this.#disposed) return;
    this.#disposed = true;
    this.#dirty = true;
    this.#bitmap = undefined;
    const extension = asObject(call(this.context, "getExtension", ["STACKGL_destroy_context"]));
    if (extension !== undefined) call(extension, "destroy");
  }
}

export function nativeWebGLMode(): "auto" | "software" | "hardware" {
  const value = process.env["BROWSER_ENGINE_WEBGL_BACKEND"];
  return value === "software" || value === "hardware" ? value : "auto";
}

export function createNativeWebGLDevice(width: number, height: number, attrs: GLContextAttributes = {}): NativeWebGLDevice | null {
  if (nativeWebGLMode() === "software") return null;
  const w = clampSide(width);
  const h = clampSide(height);
  if (!Number.isSafeInteger(w * h) || w * h > maxSurfacePixels) return null;
  try {
    const context = loadFactory()?.(w, h, {
      alpha: attrs.alpha === undefined || Boolean(attrs.alpha),
      depth: attrs.depth === undefined || Boolean(attrs.depth),
      stencil: Boolean(attrs.stencil),
      antialias: attrs.antialias === undefined || Boolean(attrs.antialias),
      premultipliedAlpha: attrs.premultipliedAlpha === undefined || Boolean(attrs.premultipliedAlpha),
      preserveDrawingBuffer: Boolean(attrs.preserveDrawingBuffer),
      window: {},
      failIfMajorPerformanceCaveat: true,
    });
    if (context == null) return null;
    const renderer = call(context, "_getParameterDirect", [GL.RENDERER]);
    const device = new NativeWebGLDevice(context, typeof renderer === "string" ? renderer : "", attrs.preserveDrawingBuffer === true);
    if (device.renderer === "" || /^(angle|opengl)$/i.test(device.renderer) || /swiftshader|llvmpipe|softpipe|swrast|software/i.test(device.renderer)) {
      device.dispose();
      return null;
    }
    return device;
  } catch { return null; }
}
