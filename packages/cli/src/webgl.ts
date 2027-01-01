/**
 * webgl.ts — RFC 0036: the guest `WebGLRenderingContext` IDL surface over
 * {@link WebGLCore} (the software-GL device in `@browser-engine/gpu`).
 *
 * The wrapper is thin by design: every method delegates to the core context;
 * GL object handles (WebGLBuffer/Shader/Program/Texture/Framebuffer/
 * UniformLocation) are the core's own objects passed through opaquely — the
 * guest can store and hand them back, but they carry no guest-visible state
 * beyond identity (close enough to the opaque-handle spec shape).
 *
 * The full WebGL1 constant set is installed as enumerable own properties so
 * `gl.TRIANGLES` etc. read exactly like the platform.
 */
import { createRequire } from "node:module";
import type { WebGLCore, GLContextAttributes, NativeWebGLDevice } from "@browser-engine/gpu/webgl";
import { DOMException } from "@browser-engine/guest";
import type { DecodedImage } from "@browser-engine/ir";
import { types } from "node:util";

let devices: typeof import("@browser-engine/gpu/webgl") | undefined;
function webglDevices(): typeof import("@browser-engine/gpu/webgl") {
  return devices ??= createRequire(import.meta.url)("@browser-engine/gpu/webgl");
}

export interface WebGLContextOptions {
  readonly invalidate?: () => void;
  readonly queueContextTask?: (task: () => void) => void;
  readonly contextEvent?: (type: "webglcontextlost" | "webglcontextrestored") => boolean;
  /** Resolve a canvas/img element's decoded bitmap for `texImage2D(source)`. */
  readonly imageSource?: (el: unknown) => DecodedImage | undefined;
  readonly originClean?: (source: unknown) => boolean;
}

/** The shared prototype behind `WebGLRenderingContext.prototype` — ctx
 * objects carry it so `gl instanceof WebGLRenderingContext` is true. */
export const WebGLRenderingContextProto: object = {};

/** `canvas.getContext("webgl")` — real software-GL rendering. */
export function makeWebGLContext(
  core: WebGLCore,
  canvasEl: object,
  options: WebGLContextOptions = {},
): object {
  const { GL } = webglDevices();
  const n = (v: unknown): number => (typeof v === "number" ? v : Number(v) || 0);
  const bool = (v: unknown): boolean => v === true || v === 1;

  const gl: Record<string, unknown> = {
    canvas: canvasEl,
    get drawingBufferWidth(): number {
      return core.canvasWidth;
    },
    get drawingBufferHeight(): number {
      return core.canvasHeight;
    },
    getContextAttributes: () => core.getParameter(GL.VERSION) !== null
      ? { alpha: true, depth: true, stencil: true, antialias: core.antialias, premultipliedAlpha: true, preserveDrawingBuffer: false }
      : null,

    // ---- object lifecycle ----
    createBuffer: () => core.createBuffer(),
    deleteBuffer: (b: never) => core.deleteBuffer(b),
    isBuffer: (b: unknown) => typeof b === "object" && b !== null,
    createShader: (t: unknown) => core.createShader(n(t)),
    shaderSource: (s: never, src: unknown) => core.shaderSource(s, String(src)),
    compileShader: (s: never) => core.compileShader(s),
    getShaderParameter: (s: never, p: unknown) => core.getShaderParameter(s, n(p)),
    getShaderInfoLog: (s: never) => core.getShaderInfoLog(s),
    getShaderSource: (s: { source?: string }) => s?.source ?? "",
    deleteShader: (s: never) => core.deleteShader(s),
    isShader: (s: unknown) => typeof s === "object" && s !== null,
    createProgram: () => core.createProgram(),
    attachShader: (p: never, s: never) => core.attachShader(p, s),
    detachShader: (p: never, s: never) => core.detachShader(p, s),
    linkProgram: (p: never) => core.linkProgram(p),
    getProgramParameter: (p: never, n2: unknown) => core.getProgramParameter(p, n(n2)),
    getProgramInfoLog: (p: never) => core.getProgramInfoLog(p),
    useProgram: (p: never) => core.useProgram(p ?? null),
    validateProgram: (p: never) => core.validateProgram(p),
    isProgram: (p: unknown) => typeof p === "object" && p !== null,
    deleteProgram: (p: { id?: number }) => void p,
    createTexture: () => core.createTexture(),
    deleteTexture: (t: never) => core.deleteTexture(t),
    isTexture: (t: unknown) => typeof t === "object" && t !== null,
    createFramebuffer: () => core.createFramebuffer(),
    deleteFramebuffer: (f: never) => core.deleteFramebuffer(f),
    isFramebuffer: (f: unknown) => typeof f === "object" && f !== null,
    createRenderbuffer: () => core.createRenderbuffer(),
    deleteRenderbuffer: (r: never) => core.deleteRenderbuffer(r ?? null),
    isRenderbuffer: (r: unknown) => typeof r === "object" && r !== null,
    getRenderbufferParameter: (t: unknown, p: unknown) => core.getRenderbufferParameter(n(t), n(p)),

    // ---- bindings ----
    bindBuffer: (t: unknown, b: never) => core.bindBuffer(n(t), b ?? null),
    bindTexture: (t: unknown, x: never) => core.bindTexture(n(t), x ?? null),
    bindFramebuffer: (t: unknown, f: never) => core.bindFramebuffer(n(t), f ?? null),
    bindRenderbuffer: (t: unknown, r: never) => core.bindRenderbuffer(n(t), r ?? null),
    activeTexture: (u: unknown) => core.activeTexture(n(u)),
    framebufferTexture2D: (t: unknown, a: unknown, tt: unknown, tex: never, lvl: unknown) =>
      core.framebufferTexture2D(n(t), n(a), n(tt), tex ?? null, n(lvl)),
    checkFramebufferStatus: (t: unknown) => core.checkFramebufferStatus(n(t)),
    framebufferRenderbuffer: (t: unknown, a: unknown, rt: unknown, r: never) =>
      core.framebufferRenderbuffer(n(t), n(a), n(rt), r ?? null),
    renderbufferStorage: (t: unknown, f: unknown, w: unknown, h: unknown) =>
      core.renderbufferStorage(n(t), n(f), n(w), n(h)),

    // ---- buffers ----
    bufferData: (t: unknown, d: unknown, u: unknown) => {
      if (typeof d === "number") core.bufferData(n(t), d, n(u));
      else if (ArrayBuffer.isView(d) || d instanceof ArrayBuffer) core.bufferData(n(t), d, n(u));
      else core.bufferData(n(t), 0, n(u));
    },
    bufferSubData: (t: unknown, off: unknown, d: unknown) => {
      if (ArrayBuffer.isView(d) || d instanceof ArrayBuffer) core.bufferSubData(n(t), n(off), d);
    },
    getBufferParameter: (_t: unknown, _p: unknown) => null,

    // ---- vertex attribs ----
    vertexAttribPointer: (i: unknown, size: unknown, type: unknown, norm: unknown, stride: unknown, off: unknown) =>
      core.vertexAttribPointer(n(i), n(size), n(type), bool(norm), n(stride), n(off)),
    enableVertexAttribArray: (i: unknown) => core.enableVertexAttribArray(n(i)),
    disableVertexAttribArray: (i: unknown) => core.disableVertexAttribArray(n(i)),
    getVertexAttrib: () => null,
    getVertexAttribOffset: () => 0,
    vertexAttrib1f: (i: unknown, x: unknown) => core.vertexAttrib1f(n(i), n(x)),
    vertexAttrib2f: (i: unknown, x: unknown, y: unknown) => core.vertexAttrib2f(n(i), n(x), n(y)),
    vertexAttrib3f: (i: unknown, x: unknown, y: unknown, z: unknown) => core.vertexAttrib3f(n(i), n(x), n(y), n(z)),
    vertexAttrib4f: (i: unknown, x: unknown, y: unknown, z: unknown, w: unknown) =>
      core.vertexAttrib4f(n(i), n(x), n(y), n(z), n(w)),
    vertexAttrib1fv: (i: unknown, v: ArrayLike<number>) => core.vertexAttribfv(n(i), v),
    vertexAttrib2fv: (i: unknown, v: ArrayLike<number>) => core.vertexAttribfv(n(i), v),
    vertexAttrib3fv: (i: unknown, v: ArrayLike<number>) => core.vertexAttribfv(n(i), v),
    vertexAttrib4fv: (i: unknown, v: ArrayLike<number>) => core.vertexAttribfv(n(i), v),

    // ---- program introspection ----
    getAttribLocation: (p: never, name: unknown) => core.getAttribLocation(p, String(name)),
    getUniformLocation: (p: never, name: unknown) => core.getUniformLocation(p, String(name)),
    bindAttribLocation: (p: never, i: unknown, name: unknown) => core.bindAttribLocation(p, n(i), String(name)),
    getActiveAttrib: (p: { attribs?: Map<string, number> }, i: number) => {
      const entry = [...(p.attribs?.entries() ?? [])].find(([, loc]) => loc === i);
      return entry === undefined ? null : { name: entry[0], size: 1, type: 0x8b52 /* FLOAT_VEC4 */ };
    },
    getActiveUniform: (p: { uniforms?: Map<string, number> }, i: number) => {
      const entry = [...(p.uniforms?.entries() ?? [])].find(([, loc]) => loc === i);
      return entry === undefined ? null : { name: entry[0], size: 1, type: 0x8b52 /* FLOAT_VEC4 */ };
    },
    getAttachedShaders: () => [],

    // ---- uniforms ----
    uniform1f: (l: object | null, x: unknown) => core.uniform1f(l, n(x)),
    uniform2f: (l: object | null, x: unknown, y: unknown) => core.uniform2f(l, n(x), n(y)),
    uniform3f: (l: object | null, x: unknown, y: unknown, z: unknown) => core.uniform3f(l, n(x), n(y), n(z)),
    uniform4f: (l: object | null, x: unknown, y: unknown, z: unknown, w: unknown) => core.uniform4f(l, n(x), n(y), n(z), n(w)),
    uniform1i: (l: object | null, x: unknown) => core.uniform1i(l, n(x)),
    uniform2i: (l: object | null, x: unknown, _y: unknown) => core.uniform1i(l, n(x)), // 2i+ collapses to slot
    uniform3i: (l: object | null, x: unknown, _y: unknown, _z: unknown) => core.uniform1i(l, n(x)),
    uniform4i: (_l: object | null) => undefined,
    uniform1fv: (l: object | null, v: ArrayLike<number>) => core.uniform1fv(l, v),
    uniform2fv: (l: object | null, v: ArrayLike<number>) => core.uniform2fv(l, v),
    uniform3fv: (l: object | null, v: ArrayLike<number>) => core.uniform3fv(l, v),
    uniform4fv: (l: object | null, v: ArrayLike<number>) => core.uniform4fv(l, v),
    uniform1iv: (l: object | null, v: ArrayLike<number>) => core.uniform1i(l, n(v[0])),
    uniform2iv: (l: object | null, v: ArrayLike<number>) => core.uniform1i(l, n(v[0])),
    uniform3iv: (l: object | null, v: ArrayLike<number>) => core.uniform1i(l, n(v[0])),
    uniform4iv: (l: object | null, v: ArrayLike<number>) => core.uniform1i(l, n(v[0])),
    uniformMatrix2fv: (l: object | null, t: unknown, v: ArrayLike<number>) => core.uniformMatrix2fv(l, bool(t), v),
    uniformMatrix3fv: (l: object | null, t: unknown, v: ArrayLike<number>) => core.uniformMatrix3fv(l, bool(t), v),
    uniformMatrix4fv: (l: object | null, t: unknown, v: ArrayLike<number>) => core.uniformMatrix4fv(l, bool(t), v),

    // ---- textures ----
    texImage2D: (t: unknown, lvl: unknown, internal: unknown, a: unknown, b: unknown, c: unknown, d: unknown, e: unknown, f?: unknown) => {
      if (f !== undefined) {
        core.texImage2D(n(t), n(lvl), n(internal), n(a), n(b), n(c), n(d), e, f);
        return;
      }
      // source form: (target, level, internalformat, format, type, source) —
      // core reads a6 as the source; resolve DOM sources via imageSource.
      const decoded = textureSource(e, options);
      const src = decoded ?? (e as { width?: number; height?: number; pixels?: Uint8ClampedArray; data?: Uint8ClampedArray } | null);
      core.texImage2D(n(t), n(lvl), n(internal), n(a), n(b), src, 0, 0);
    },
    texSubImage2D: (t: unknown, lvl: unknown, x: unknown, y: unknown, a: unknown, b: unknown, c: unknown, d?: unknown, e?: unknown) => {
      if (e !== undefined) {
        core.texSubImage2D(n(t), n(lvl), n(x), n(y), n(a), n(b), n(c), n(d), e);
      } else {
        core.texSubImage2D(n(t), n(lvl), n(x), n(y), n(a), n(b), textureSource(c, options) ?? c);
      }
    },
    copyTexImage2D: (t: unknown, lvl: unknown, internal: unknown, x: unknown, y: unknown, w: unknown, h: unknown, border?: unknown) =>
      core.copyTexImage2D(n(t), n(lvl), n(internal), n(x), n(y), n(w), n(h), border === undefined ? 0 : n(border)),
    copyTexSubImage2D: (t: unknown, lvl: unknown, xoff: unknown, yoff: unknown, x: unknown, y: unknown, w: unknown, h: unknown) =>
      core.copyTexSubImage2D(n(t), n(lvl), n(xoff), n(yoff), n(x), n(y), n(w), n(h)),
    texParameteri: (t: unknown, p: unknown, v: unknown) => core.texParameteri(n(t), n(p), n(v)),
    texParameterf: (t: unknown, p: unknown, v: unknown) => core.texParameterf(n(t), n(p), n(v)),
    getTexParameter: () => null,
    generateMipmap: (t: unknown) => core.generateMipmap(n(t)),
    pixelStorei: (p: unknown, v: unknown) => core.pixelStorei(n(p), n(v)),
    compressedTexImage2D: (t: unknown, lvl: unknown, fmt: unknown, w: unknown, h: unknown, border: unknown, data: unknown) =>
      core.compressedTexImage2D(n(t), n(lvl), n(fmt), n(w), n(h), n(border), data),
    compressedTexSubImage2D: (t: unknown, lvl: unknown, x: unknown, y: unknown, w: unknown, h: unknown, fmt: unknown, data: unknown) =>
      core.compressedTexSubImage2D(n(t), n(lvl), n(x), n(y), n(w), n(h), n(fmt), data),

    // ---- state ----
    enable: (c: unknown) => core.enable(n(c)),
    disable: (c: unknown) => core.disable(n(c)),
    isEnabled: (c: unknown) => core.isEnabled(n(c)),
    viewport: (x: unknown, y: unknown, w: unknown, h: unknown) => core.viewport(n(x), n(y), n(w), n(h)),
    scissor: (x: unknown, y: unknown, w: unknown, h: unknown) => core.scissor(n(x), n(y), n(w), n(h)),
    clearColor: (r: unknown, g: unknown, b: unknown, a: unknown) => core.clearColor(n(r), n(g), n(b), n(a)),
    clearDepth: (d: unknown) => core.clearDepth(n(d)),
    clearStencil: (v: unknown) => core.clearStencil(n(v)),
    depthFunc: (f: unknown) => core.depthFunc(n(f)),
    depthMask: (m: unknown) => core.depthMask(bool(m)),
    depthRange: () => undefined,
    colorMask: (r: unknown, g: unknown, b: unknown, a: unknown) => core.colorMask(bool(r), bool(g), bool(b), bool(a)),
    blendFunc: (s2: unknown, d: unknown) => core.blendFunc(n(s2), n(d)),
    blendFuncSeparate: (sr: unknown, dr: unknown, sa: unknown, da: unknown) =>
      core.blendFuncSeparate(n(sr), n(dr), n(sa), n(da)),
    blendEquation: (e: unknown) => core.blendEquation(n(e)),
    blendEquationSeparate: (rgb: unknown, a: unknown) => { core.blendEquation(n(rgb)); void a; },
    blendColor: (r: unknown, g: unknown, b: unknown, a: unknown) => core.blendColor(n(r), n(g), n(b), n(a)),
    frontFace: (f: unknown) => core.frontFace(n(f)),
    cullFace: (f: unknown) => core.cullFace(n(f)),
    lineWidth: (w: unknown) => core.lineWidth(n(w)),
    polygonOffset: (f: unknown, u: unknown) => core.polygonOffset(n(f), n(u)),
    hint: (t: unknown, h: unknown) => core.hint(n(t), n(h)),
    stencilFunc: (f: unknown, ref: unknown, mask: unknown) => core.stencilFunc(n(f), n(ref), n(mask)),
    stencilFuncSeparate: (face: unknown, f: unknown, ref: unknown, mask: unknown) =>
      core.stencilFuncSeparate(n(face), n(f), n(ref), n(mask)),
    stencilMask: (mask: unknown) => core.stencilMask(n(mask)),
    stencilMaskSeparate: (face: unknown, mask: unknown) => core.stencilMaskSeparate(n(face), n(mask)),
    stencilOp: (fail: unknown, zfail: unknown, zpass: unknown) =>
      core.stencilOp(n(fail), n(zfail), n(zpass)),
    stencilOpSeparate: (face: unknown, fail: unknown, zfail: unknown, zpass: unknown) =>
      core.stencilOpSeparate(n(face), n(fail), n(zfail), n(zpass)),

    // ---- clear/draw/read ----
    clear: (m: unknown) => core.clear(n(m)),
    drawArrays: (m: unknown, f: unknown, c: unknown) => core.drawArrays(n(m), n(f), n(c)),
    drawElements: (m: unknown, c: unknown, t: unknown, o: unknown) => core.drawElements(n(m), n(c), n(t), n(o)),
    readPixels: (x: unknown, y: unknown, w: unknown, h: unknown, fmt: unknown, t: unknown, out: ArrayBufferView) => {
      core.readPixels(n(x), n(y), n(w), n(h), n(fmt), n(t), out as Uint8Array);
    },

    // ---- queries/misc ----
    getError: () => core.getError(),
    getParameter: (p: unknown) => core.getParameter(n(p)),
    getSupportedExtensions: () => core.getSupportedExtensions(),
    getExtension: (name: unknown) => core.getExtension(String(name)),
    isContextLost: () => core.isContextLost(),
    getShaderPrecisionFormat: () => ({ rangeMin: 127, rangeMax: 127, precision: 23 }), // fp64 backing.
    finish: () => undefined,
    flush: () => undefined,
  };

  // The full WebGL1 enum surface as own properties.
  for (const [k, v] of Object.entries(GL)) {
    gl[k] = v;
  }
  // Extra constants the guest reads that live outside GL.
  Object.assign(gl, {
    FLOAT_VEC2: 0x8b50, FLOAT_VEC3: 0x8b51, FLOAT_VEC4: 0x8b52,
    INT_VEC2: 0x8b53, INT_VEC3: 0x8b54, INT_VEC4: 0x8b55,
    BOOL: 0x8b56, BOOL_VEC2: 0x8b57, BOOL_VEC3: 0x8b58, BOOL_VEC4: 0x8b59,
    FLOAT_MAT2: 0x8b5a, FLOAT_MAT3: 0x8b5b, FLOAT_MAT4: 0x8b5c,
    SAMPLER_2D: 0x8b5e, SAMPLER_CUBE: 0x8b60,
    LOW_FLOAT: 0x8df0, MEDIUM_FLOAT: 0x8df1, HIGH_FLOAT: 0x8df2,
    LOW_INT: 0x8df3, MEDIUM_INT: 0x8df4, HIGH_INT: 0x8df5,
    BUFFER_SIZE: 0x8764, BUFFER_USAGE: 0x8765,
    CURRENT_PROGRAM: 0x8b8d, TEXTURE_BINDING_2D: 0x8069,
    ACTIVE_TEXTURE: 0x84e0, CURRENT_VERTEX_ATTRIB: 0x8626,
    VERTEX_ATTRIB_ARRAY_ENABLED: 0x8622, VERTEX_ATTRIB_ARRAY_SIZE: 0x8623,
    VERTEX_ATTRIB_ARRAY_STRIDE: 0x8624, VERTEX_ATTRIB_ARRAY_TYPE: 0x8625,
    VERTEX_ATTRIB_ARRAY_NORMALIZED: 0x886a, VERTEX_ATTRIB_ARRAY_POINTER: 0x8645,
    VERTEX_ATTRIB_ARRAY_BUFFER_BINDING: 0x889f,
    DEPTH_RANGE: 0x0b70, DEPTH_WRITEMASK: 0x0b72, DEPTH_FUNC: 0x0b74,
    STENCIL_FUNC: 0x0b92, STENCIL_VALUE_MASK: 0x0b93, STENCIL_FAIL: 0x0b94,
    STENCIL_PASS_DEPTH_FAIL: 0x0b95, STENCIL_PASS_DEPTH_PASS: 0x0b96,
    STENCIL_REF: 0x0b97, STENCIL_WRITEMASK: 0x0b98,
    STENCIL_BACK_FUNC: 0x8800, STENCIL_BACK_FAIL: 0x8801,
    STENCIL_BACK_PASS_DEPTH_FAIL: 0x8802, STENCIL_BACK_PASS_DEPTH_PASS: 0x8803,
    STENCIL_BACK_REF: 0x8ca3, STENCIL_BACK_VALUE_MASK: 0x8ca4,
    STENCIL_BACK_WRITEMASK: 0x8ca5,
    COLOR_WRITEMASK: 0x0c23, BLEND_COLOR: 0x8005, BLEND_EQUATION: 0x8009,
    BLEND_EQUATION_RGB: 0x8009, BLEND_EQUATION_ALPHA: 0x883d,
    BLEND_SRC_RGB: 0x80c9, BLEND_DST_RGB: 0x80c8,
    BLEND_SRC_ALPHA: 0x80ca, BLEND_DST_ALPHA: 0x80cb,
    BLEND_SRC: 0x0be1, BLEND_DST: 0x0be0,
    SAMPLE_COVERAGE: 0x80a0, SAMPLE_ALPHA_TO_COVERAGE: 0x809e,
    GENERATE_MIPMAP_HINT: 0x8192, SUBPIXEL_BITS: 0x0d50,
    MAX_RENDERBUFFER_SIZE: 0x84e8, RED_BITS: 0x0d52, GREEN_BITS: 0x0d53,
    BLUE_BITS: 0x0d54, ALPHA_BITS: 0x0d55, DEPTH_BITS: 0x0d56, STENCIL_BITS: 0x0d57,
    RGB565: 0x8d62, RGBA4: 0x8056, RGB5_A1: 0x8057, DEPTH_COMPONENT16: 0x81a5,
    STENCIL_INDEX8: 0x8d48,
    FRAMEBUFFER_BINDING: 0x8ca6, RENDERBUFFER_BINDING: 0x8ca7,
    RENDERBUFFER_WIDTH: 0x8d42, RENDERBUFFER_HEIGHT: 0x8d43,
    RENDERBUFFER_RED_SIZE: 0x8d50, RENDERBUFFER_GREEN_SIZE: 0x8d51,
    RENDERBUFFER_BLUE_SIZE: 0x8d52, RENDERBUFFER_ALPHA_SIZE: 0x8d53,
    RENDERBUFFER_DEPTH_SIZE: 0x8d54, RENDERBUFFER_STENCIL_SIZE: 0x8d55,
    RENDERBUFFER_INTERNAL_FORMAT: 0x8d44,
    INVERT: 0x150a,
    KEEP: 0x1e00, REPLACE: 0x1e01, INCR: 0x1e02, DECR: 0x1e03,
    INCR_WRAP: 0x8507, DECR_WRAP: 0x8508,
    NEAREST_MIPMAP_LINEAR: 0x2702,
    UNPACK_COLORSPACE_CONVERSION_WEBGL: 0x9243, BROWSER_DEFAULT_WEBGL: 0x9244,
  });
  // instanceof + [[Prototype]] — own props shadow, proto carries the brand.
  Object.setPrototypeOf(gl, WebGLRenderingContextProto);
  return gl;
}

/** The canvas-bitmap adapter — framebuffer snapshot for the paint channel. */
export function webglBitmap(core: WebGLCore): DecodedImage {
  return core.snapshot();
}

export interface CanvasWebGLSurface {
  readonly api: object;
  resize(width: number, height: number): void;
  snapshot(): DecodedImage;
  clearDrawingBuffer(): void;
  dispose(): void;
}

const standardMethods = `activeTexture attachShader bindAttribLocation bindBuffer bindFramebuffer bindRenderbuffer bindTexture
  blendColor blendEquation blendEquationSeparate blendFunc blendFuncSeparate bufferData bufferSubData checkFramebufferStatus
  clear clearColor clearDepth clearStencil colorMask compileShader compressedTexImage2D compressedTexSubImage2D
  copyTexImage2D copyTexSubImage2D createBuffer createFramebuffer createProgram createRenderbuffer createShader createTexture
  cullFace deleteBuffer deleteFramebuffer deleteProgram deleteRenderbuffer deleteShader deleteTexture depthFunc depthMask depthRange
  detachShader disable disableVertexAttribArray drawArrays drawElements enable enableVertexAttribArray finish flush
  framebufferRenderbuffer framebufferTexture2D frontFace generateMipmap getActiveAttrib getActiveUniform getAttachedShaders
  getAttribLocation getBufferParameter getContextAttributes getError getFramebufferAttachmentParameter getParameter
  getProgramInfoLog getProgramParameter getRenderbufferParameter getShaderInfoLog getShaderParameter getShaderPrecisionFormat
  getShaderSource getTexParameter getUniform getUniformLocation getVertexAttrib getVertexAttribOffset hint isBuffer
  isContextLost isEnabled isFramebuffer isProgram isRenderbuffer isShader isTexture lineWidth linkProgram pixelStorei
  polygonOffset readPixels renderbufferStorage sampleCoverage scissor shaderSource stencilFunc stencilFuncSeparate stencilMask
  stencilMaskSeparate stencilOp stencilOpSeparate texImage2D texParameterf texParameteri texSubImage2D
  uniform1f uniform1fv uniform1i uniform1iv uniform2f uniform2fv uniform2i uniform2iv uniform3f uniform3fv uniform3i uniform3iv
  uniform4f uniform4fv uniform4i uniform4iv uniformMatrix2fv uniformMatrix3fv uniformMatrix4fv useProgram validateProgram
  vertexAttrib1f vertexAttrib1fv vertexAttrib2f vertexAttrib2fv vertexAttrib3f vertexAttrib3fv vertexAttrib4f vertexAttrib4fv
  vertexAttribPointer viewport`.split(/\s+/);

function nativeMembers(object: object): Set<string> {
  const names = new Set<string>();
  let current: object | null = object;
  while (current !== null && current !== Object.prototype) {
    for (const key of Object.getOwnPropertyNames(current)) if (!key.startsWith("_") && key !== "constructor") names.add(key);
    current = Object.getPrototypeOf(current) as object | null;
  }
  return names;
}

function textureSource(source: unknown, options: WebGLContextOptions): DecodedImage | undefined {
  if (options.originClean?.(source) === false) throw new DOMException("The image source is not origin-clean", "SecurityError");
  const resolved = options.imageSource?.(source);
  if (resolved !== undefined || typeof source !== "object" || source === null) return resolved;
  const { width, height, data } = source as { width?: unknown; height?: unknown; data?: unknown };
  if (typeof width !== "number" || typeof height !== "number" || !Number.isSafeInteger(width) || !Number.isSafeInteger(height) ||
    width < 1 || height < 1 || !types.isUint8ClampedArray(data) || data.byteLength !== width * height * 4) return undefined;
  return { width, height, pixels: data };
}

function nativeArray(value: ArrayBufferView): ArrayBufferView {
  const { buffer, byteOffset, byteLength } = value;
  if (types.isFloat32Array(value)) return new Float32Array(buffer, byteOffset, byteLength / 4);
  if (types.isInt32Array(value)) return new Int32Array(buffer, byteOffset, byteLength / 4);
  if (types.isUint32Array(value)) return new Uint32Array(buffer, byteOffset, byteLength / 4);
  if (types.isInt16Array(value)) return new Int16Array(buffer, byteOffset, byteLength / 2);
  if (types.isUint16Array(value)) return new Uint16Array(buffer, byteOffset, byteLength / 2);
  if (types.isInt8Array(value)) return new Int8Array(buffer, byteOffset, byteLength);
  if (types.isUint8ClampedArray(value)) return new Uint8ClampedArray(buffer, byteOffset, byteLength);
  if (types.isFloat64Array(value)) return new Float64Array(buffer, byteOffset, byteLength / 8);
  return new Uint8Array(buffer, byteOffset, byteLength);
}

function nativeTexturePixels(image: DecodedImage, format: number, type: number, alignment: number): Uint8Array | Uint16Array | Float32Array {
  const { GL } = webglDevices();
  if (format === GL.RGBA && type === GL.UNSIGNED_BYTE && image.width * 4 % alignment === 0) return new Uint8Array(image.pixels);
  const channels = format === GL.RGBA ? 4 : format === GL.RGB ? 3 : format === GL.LUMINANCE_ALPHA ? 2 : 1;
  const packed = type === GL.UNSIGNED_SHORT_4_4_4_4 || type === GL.UNSIGNED_SHORT_5_5_5_1 || type === GL.UNSIGNED_SHORT_5_6_5;
  const componentSize = packed ? 2 : type === GL.FLOAT ? 4 : 1;
  const unpaddedSize = image.width * (packed ? 1 : channels) * componentSize;
  const rowSize = Math.ceil(unpaddedSize / alignment) * alignment;
  const buffer = new ArrayBuffer(rowSize * image.height);
  const output = packed ? new Uint16Array(buffer) : type === GL.FLOAT ? new Float32Array(buffer) : new Uint8Array(buffer);
  const stride = rowSize / componentSize;
  const normalize = type === GL.FLOAT ? 255 : 1;
  for (let y = 0; y < image.height; y += 1) {
    for (let x = 0; x < image.width; x += 1) {
      const i = (y * image.width + x) * 4;
      const offset = y * stride + x * (packed ? 1 : channels);
      const r = image.pixels[i]!;
      const g = image.pixels[i + 1]!;
      const b = image.pixels[i + 2]!;
      const a = image.pixels[i + 3]!;
      switch (type) {
        case GL.UNSIGNED_SHORT_4_4_4_4: output[offset] = ((r >>> 4) << 12) | ((g >>> 4) << 8) | ((b >>> 4) << 4) | (a >>> 4); break;
        case GL.UNSIGNED_SHORT_5_5_5_1: output[offset] = ((r >>> 3) << 11) | ((g >>> 3) << 6) | ((b >>> 3) << 1) | (a >>> 7); break;
        case GL.UNSIGNED_SHORT_5_6_5: output[offset] = ((r >>> 3) << 11) | ((g >>> 2) << 5) | (b >>> 3); break;
        default:
          output[offset] = (format === GL.ALPHA ? a : r) / normalize;
          if (format === GL.LUMINANCE_ALPHA) output[offset + 1] = a / normalize;
          if (channels >= 3) {
            output[offset + 1] = g / normalize;
            output[offset + 2] = b / normalize;
          }
          if (channels === 4) output[offset + 3] = a / normalize;
      }
    }
  }
  return output;
}

function nativeWebGLContext(device: NativeWebGLDevice, canvas: object, options: WebGLContextOptions): object {
  const { GL } = webglDevices();
  const raw = device.context;
  const nativeHandles = new WeakMap<object, object>();
  const scriptHandles = new WeakMap<object, object>();
  const extensions = new Map<string, object>();
  const copiedResults = new Set(["getActiveAttrib", "getActiveUniform", "getContextAttributes", "getShaderPrecisionFormat"]);
  const copyFields = ["name", "size", "type", "rangeMin", "rangeMax", "precision", "alpha", "depth", "stencil", "antialias",
    "premultipliedAlpha", "preserveDrawingBuffer", "failIfMajorPerformanceCaveat", "powerPreference"];
  const toScript = (value: unknown, fields = false): unknown => {
    if (value === null || typeof value !== "object" || ArrayBuffer.isView(value)) return value;
    if (Array.isArray(value)) return value.map((item: unknown) => toScript(item));
    if (fields) {
      const data = value as Record<string, unknown>;
      return Object.fromEntries(copyFields.flatMap((key) => {
        const item = data[key];
        return typeof item === "string" || typeof item === "number" || typeof item === "boolean" ? [[key, item]] : [];
      }));
    }
    let handle = scriptHandles.get(value);
    if (handle === undefined) {
      handle = Object.create(null) as object;
      Object.defineProperty(handle, Symbol.toStringTag, { value: value.constructor.name });
      nativeHandles.set(handle, value);
      scriptHandles.set(value, handle);
    }
    return handle;
  };
  const toNative = (value: unknown): unknown => {
    if (ArrayBuffer.isView(value)) return nativeArray(value);
    if (types.isArrayBuffer(value)) return new Uint8Array(value);
    if (value === null || typeof value !== "object" || Array.isArray(value)) return value;
    return nativeHandles.get(value) ?? Object.create(null) as object;
  };
  const invoke = (name: string, args: readonly unknown[], target = raw): unknown => {
    if (device.lost) {
      if (name === "isContextLost") return true;
      return name === "getError" ? GL.CONTEXT_LOST_WEBGL : null;
    }
    const imageIndex = name === "texImage2D" && args.length === 6 ? 5 : name === "texSubImage2D" && args.length === 7 ? 6 : -1;
    if (imageIndex !== -1) {
      const image = textureSource(args[imageIndex], options);
      if (image === undefined) throw new TypeError("Unsupported WebGL texture source");
      const format = Number(args[imageIndex - 2]);
      const type = Number(args[imageIndex - 1]);
      const alignment = Number(device.invoke("getParameter", [raw["UNPACK_ALIGNMENT"]])) || 4;
      const pixels = nativeTexturePixels(image, format, type, alignment);
      const header = [...args.slice(0, imageIndex - 2), image.width, image.height];
      if (name === "texImage2D") header.push(0);
      return device.invoke(name, [...header, format, type, pixels]);
    }
    return toScript(device.invoke(name, args.map(toNative), target), copiedResults.has(name));
  };
  const gl = Object.create(WebGLRenderingContextProto) as Record<string, unknown>;
  Object.defineProperties(gl, {
    canvas: { value: canvas, enumerable: true },
    drawingBufferWidth: { get: () => device.width, enumerable: true },
    drawingBufferHeight: { get: () => device.height, enumerable: true },
  });
  for (const key of nativeMembers(raw)) {
    if (/^[A-Z][A-Z0-9_]*$/.test(key) && typeof raw[key] === "number") gl[key] = raw[key];
  }
  for (const name of standardMethods) if (typeof raw[name] === "function") gl[name] = (...args: unknown[]) => invoke(name, args);
  gl["getSupportedExtensions"] = () => {
    const names = device.invoke("getSupportedExtensions", []);
    return Array.isArray(names) ? names.filter((name: unknown): name is string => typeof name === "string" && !name.startsWith("STACKGL_")) : null;
  };
  gl["getExtension"] = (name: unknown): object | null => {
    const key = String(name).toLowerCase();
    if (key.startsWith("stackgl_")) return null;
    const prior = extensions.get(key);
    if (prior !== undefined) return prior;
    const target = device.invoke("getExtension", [key]);
    if (typeof target !== "object" || target === null) return null;
    const extension: Record<string, unknown> = {};
    const implementation = target as Record<string, unknown>;
    for (const field of nativeMembers(target)) {
      const value = implementation[field];
      if (/^[A-Z][A-Z0-9_]*$/.test(field) && typeof value === "number") extension[field] = value;
      else if (typeof value === "function" && /(?:ANGLE|OES|EXT|WEBGL)$/.test(field)) extension[field] = (...args: unknown[]) => invoke(field, args, implementation);
    }
    extensions.set(key, extension);
    return extension;
  };
  return gl;
}

function createDrawingSurface(width: number, height: number, canvas: object,
  attrs: GLContextAttributes = {}, options: WebGLContextOptions = {}): CanvasWebGLSurface | null {
  const { createNativeWebGLDevice, nativeWebGLMode, WebGLCore } = webglDevices();
  const native = createNativeWebGLDevice(width, height, attrs);
  if (native !== null) return { api: nativeWebGLContext(native, canvas, options), resize: (w, h) => native.resize(w, h),
    snapshot: () => native.snapshot(), clearDrawingBuffer: () => native.clearDrawingBuffer(), dispose: () => native.dispose() };
  if (nativeWebGLMode() === "hardware" || attrs.failIfMajorPerformanceCaveat === true) return null;
  const core = new WebGLCore(width, height, attrs);
  return { api: makeWebGLContext(core, canvas, options), resize: (w, h) => core.resize(w, h),
    snapshot: () => core.snapshot(), clearDrawingBuffer: () => core.clearDrawingBuffer(), dispose: () => undefined };
}

export function makeCanvasWebGLSurface(width: number, height: number, canvas: object,
  attrs: GLContextAttributes = {}, options: WebGLContextOptions = {}): CanvasWebGLSurface | null {
  const { GL } = webglDevices();
  let surface = createDrawingSurface(width, height, canvas, attrs, options);
  if (!surface) return null;
  const queue = options.queueContextTask ?? queueMicrotask;
  const api = Object.create(WebGLRenderingContextProto) as Record<string, unknown>;
  const resources = new WeakMap<object, number>();
  let generation = 1;
  let closed = false;
  let restoring = false;
  let permitted: boolean | undefined;
  let error: number = GL.NO_ERROR;
  let empty: DecodedImage | undefined;
  const invoke = (name: string, args: unknown[]): unknown => {
    const target = surface?.api as Record<string, unknown> | undefined;
    const fn = target?.[name];
    if (typeof fn !== "function") return null;
    return Reflect.apply(fn, target, args);
  };
  const restore = () => {
    if (closed || restoring || surface) return;
    restoring = true;
    queue(() => {
      restoring = false;
      if (closed || surface || !permitted) return;
      const fresh = createDrawingSurface(width, height, canvas, attrs, options);
      if (!fresh) return;
      surface = fresh;
      options.invalidate?.();
      generation++;
      empty = undefined;
      error = GL.NO_ERROR;
      options.contextEvent?.("webglcontextrestored");
    });
  };
  const lose = (automatic: boolean) => {
    if (!surface || closed) return;
    const current = surface;
    surface = null;
    current.dispose();
    options.invalidate?.();
    error = GL.CONTEXT_LOST_WEBGL;
    permitted = undefined;
    queue(() => {
      if (closed) return;
      permitted = options.contextEvent?.("webglcontextlost") === false;
      if (automatic && permitted) restore();
    });
  };
  const extension = { loseContext: () => lose(false), restoreContext: restore };
  const checkLoss = () => {
    if (surface && invoke("isContextLost", []) === true) lose(true);
    return !surface;
  };
  const dispatch = (name: string, args: unknown[]) => {
    if (name === "isContextLost") return checkLoss();
    if (name === "getError") {
      checkLoss();
      if (error !== GL.NO_ERROR) {
        const prior = error;
        error = GL.NO_ERROR;
        return prior;
      }
      return surface ? invoke(name, args) : GL.NO_ERROR;
    }
    if (!surface) return name.startsWith("is") ? false : name.startsWith("get") || name.startsWith("create") ? null : undefined;
    if (name === "getExtension" && String(args[0]).toLowerCase() === "webgl_lose_context") return extension;
    if (generation > 1) {
      for (const arg of args) {
        if (!arg || typeof arg !== "object") continue;
        const owner = resources.get(arg);
        if (owner === undefined || owner === generation) continue;
        if (name.startsWith("is")) return false;
        if (error === GL.NO_ERROR) error = GL.INVALID_OPERATION;
        return undefined;
      }
    }
    const result = invoke(name, args);
    if (name === "drawArrays" || name === "drawElements" || name === "clear") options.invalidate?.();
    if (name === "getSupportedExtensions" && Array.isArray(result) && !result.includes("WEBGL_lose_context")) {
      return [...(result as string[]), "WEBGL_lose_context"];
    }
    if (result && typeof result === "object" && (name.startsWith("create") || name === "getUniformLocation")) {
      resources.set(result, generation);
    }
    return result;
  };
  for (const name of Object.keys(surface.api)) {
    if (name === "drawingBufferWidth" || name === "drawingBufferHeight") {
      Object.defineProperty(api, name, { enumerable: true, get: () => surface ? Reflect.get(surface.api, name) as unknown : 0 });
    } else {
      const member: unknown = Reflect.get(surface.api, name);
      api[name] = typeof member === "function" ? (...args: unknown[]) => dispatch(name, args) : member;
    }
  }
  return {
    api,
    resize(w, h) {
      width = w;
      height = h;
      surface?.resize(w, h);
      options.invalidate?.();
    },
    snapshot() {
      if (!checkLoss() && surface) return surface.snapshot();
      return empty ??= { width: 1, height: 1, pixels: new Uint8ClampedArray(4) };
    },
    clearDrawingBuffer() { surface?.clearDrawingBuffer(); },
    dispose() {
      closed = true;
      surface?.dispose();
      surface = null;
      empty = undefined;
    },
  };
}
