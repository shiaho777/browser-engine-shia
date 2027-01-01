/**
 * context.ts — a software WebGL1 device: the GL state machine + rasterizer
 * behind the guest `WebGLRenderingContext`.
 *
 * This is the WARP/SwiftShader path — a REAL renderer on CPU: vertex shading
 * per vertex through the GLSL interpreter, perspective-correct varying
 * interpolation (λ·(1/w) weights), edge-function triangle coverage, Bresenham
 * lines, `gl_PointSize` points, the fixed-function depth/blend/scissor/color-
 * mask stages, textures with NEAREST/LINEAR filtering and all three wrap
 * modes, and FBO-lite (texture color attachments). The framebuffer IS the
 * canvas bitmap — `snapshot()` hands it to paint as a `DecodedImage`.
 *
 * Honest boundaries (documented in RFC 0036):
 *  - WebGL1 only; no WebGL2, no compressed textures.
 *  - Framebuffer objects support RGBA/UNSIGNED_BYTE texture color attachments
 *    and renderbuffer attachments; no multisample storage.
 *  - Stencil is real (8-bit, front/back share one state).
 *  - `dFdx`/`dFdy`/`fwidth` use triangle screen-space gradients.
 *  - Triangles are 4×-coverage antialiased (opt-out via `antialias:false`);
 *    wide aliased lines/points use a square brush.
 *  - Cube maps are real (six faces + per-face mip chains; no seamless edge
 *    filtering).
 */
import type { DecodedImage } from "@browser-engine/ir";

import { compileGlsl, type GLSLProgram, type GLSLStructDef } from "./glsl.js";
import {
  DiscardSignal,
  GlslRunner,
  type GLValue,
  type ShaderEnv,
} from "./interp.js";

// ---------------------------------------------------------------------------
// GL enum values (Khronos-specified constants — stable ABI)
// ---------------------------------------------------------------------------

export const GL = {
  // clear bits
  DEPTH_BUFFER_BIT: 0x0100, STENCIL_BUFFER_BIT: 0x0400, COLOR_BUFFER_BIT: 0x4000,
  // primitives
  POINTS: 0x0000, LINES: 0x0001, LINE_LOOP: 0x0002, LINE_STRIP: 0x0003,
  TRIANGLES: 0x0004, TRIANGLE_STRIP: 0x0005, TRIANGLE_FAN: 0x0006,
  // types
  BYTE: 0x1400, UNSIGNED_BYTE: 0x1401, SHORT: 0x1402, UNSIGNED_SHORT: 0x1403,
  INT: 0x1404, UNSIGNED_INT: 0x1405, FLOAT: 0x1406,
  // buffer targets/usages
  ARRAY_BUFFER: 0x8892, ELEMENT_ARRAY_BUFFER: 0x8893,
  STREAM_DRAW: 0x88e0, STATIC_DRAW: 0x88e4, DYNAMIC_DRAW: 0x88e8,
  // depth funcs
  NEVER: 0x0200, LESS: 0x0201, EQUAL: 0x0202, LEQUAL: 0x0203, GREATER: 0x0204,
  NOTEQUAL: 0x0205, GEQUAL: 0x0206, ALWAYS: 0x0207,
  KEEP: 0x1e00, REPLACE: 0x1e01, INCR: 0x1e02, DECR: 0x1e03,
  INVERT: 0x150a, INCR_WRAP: 0x8507, DECR_WRAP: 0x8508,
  STENCIL_FUNC: 0x0b92, STENCIL_REF: 0x0b97, STENCIL_VALUE_MASK: 0x0b93,
  STENCIL_FAIL: 0x0b94, STENCIL_PASS_DEPTH_FAIL: 0x0b95,
  STENCIL_PASS_DEPTH_PASS: 0x0b96, STENCIL_WRITEMASK: 0x0b98,
  STENCIL_BITS: 0x0d57, STENCIL_BACK_FUNC: 0x8800, STENCIL_BACK_FAIL: 0x8801,
  STENCIL_BACK_PASS_DEPTH_FAIL: 0x8802, STENCIL_BACK_PASS_DEPTH_PASS: 0x8803,
  STENCIL_BACK_REF: 0x8ca3, STENCIL_BACK_VALUE_MASK: 0x8ca4,
  STENCIL_BACK_WRITEMASK: 0x8ca5,
  // blend
  ZERO: 0, ONE: 1,
  SRC_COLOR: 0x0300, ONE_MINUS_SRC_COLOR: 0x0301, SRC_ALPHA: 0x0302,
  ONE_MINUS_SRC_ALPHA: 0x0303, DST_ALPHA: 0x0304, ONE_MINUS_DST_ALPHA: 0x0305,
  DST_COLOR: 0x0306, ONE_MINUS_DST_COLOR: 0x0307, SRC_ALPHA_SATURATE: 0x0308,
  CONSTANT_COLOR: 0x8001, ONE_MINUS_CONSTANT_COLOR: 0x8002,
  CONSTANT_ALPHA: 0x8003, ONE_MINUS_CONSTANT_ALPHA: 0x8004,
  FUNC_ADD: 0x8006, FUNC_SUBTRACT: 0x800a, FUNC_REVERSE_SUBTRACT: 0x800b,
  // caps
  CULL_FACE: 0x0b44, BLEND: 0x0be2, DITHER: 0x0bd0, STENCIL_TEST: 0x0b90,
  DEPTH_TEST: 0x0b71, SCISSOR_TEST: 0x0c11, POLYGON_OFFSET_FILL: 0x8037,
  // face/winding
  FRONT: 0x0404, BACK: 0x0405, FRONT_AND_BACK: 0x0408, CW: 0x0900, CCW: 0x0901,
  // texture
  TEXTURE_2D: 0x0de1, TEXTURE0: 0x84c0, NEAREST: 0x2600, LINEAR: 0x2601,
  TEXTURE_CUBE_MAP: 0x8513, TEXTURE_BINDING_CUBE_MAP: 0x8514,
  TEXTURE_CUBE_MAP_POSITIVE_X: 0x8515, TEXTURE_CUBE_MAP_NEGATIVE_X: 0x8516,
  TEXTURE_CUBE_MAP_POSITIVE_Y: 0x8517, TEXTURE_CUBE_MAP_NEGATIVE_Y: 0x8518,
  TEXTURE_CUBE_MAP_POSITIVE_Z: 0x8519, TEXTURE_CUBE_MAP_NEGATIVE_Z: 0x851a,
  NEAREST_MIPMAP_NEAREST: 0x2700, LINEAR_MIPMAP_NEAREST: 0x2701,
  NEAREST_MIPMAP_LINEAR: 0x2702, LINEAR_MIPMAP_LINEAR: 0x2703,
  TEXTURE_MAG_FILTER: 0x2800, TEXTURE_MIN_FILTER: 0x2801,
  TEXTURE_WRAP_S: 0x2802, TEXTURE_WRAP_T: 0x2803,
  CLAMP_TO_EDGE: 0x812f, MIRRORED_REPEAT: 0x8370, REPEAT: 0x2901,
  // formats
  ALPHA: 0x1906, RGB: 0x1907, RGBA: 0x1908, LUMINANCE: 0x1909,
  LUMINANCE_ALPHA: 0x190a, DEPTH_COMPONENT: 0x1902,
  UNSIGNED_SHORT_4_4_4_4: 0x8033, UNSIGNED_SHORT_5_5_5_1: 0x8034,
  UNSIGNED_SHORT_5_6_5: 0x8363,
  // state/params
  VIEWPORT: 0x0ba2, SCISSOR_BOX: 0x0c10, COLOR_CLEAR_VALUE: 0x0c22,
  COLOR_WRITEMASK: 0x0c23, DEPTH_CLEAR_VALUE: 0x0b73, DEPTH_WRITEMASK: 0x0b72, STENCIL_CLEAR_VALUE: 0x0b91,
  MAX_TEXTURE_SIZE: 0x0d33, MAX_VIEWPORT_DIMS: 0x0d3a,
  MAX_VERTEX_ATTRIBS: 0x8869, MAX_TEXTURE_IMAGE_UNITS: 0x8872,
  MAX_VERTEX_TEXTURE_IMAGE_UNITS: 0x8b4c, MAX_COMBINED_TEXTURE_IMAGE_UNITS: 0x8b4d,
  ALIASED_POINT_SIZE_RANGE: 0x846d, ALIASED_LINE_WIDTH_RANGE: 0x846e,
  VENDOR: 0x1f00, RENDERER: 0x1f01, VERSION: 0x1f02,
  SHADING_LANGUAGE_VERSION: 0x8b8c, UNPACK_FLIP_Y_WEBGL: 0x9240,
  UNPACK_PREMULTIPLY_ALPHA_WEBGL: 0x9241,
  FRAMEBUFFER: 0x8d40, RENDERBUFFER: 0x8d41, COLOR_ATTACHMENT0: 0x8ce0, FRAMEBUFFER_BINDING: 0x8ca6,
  RGBA4: 0x8056, RGB5_A1: 0x8057, RGB565: 0x8d62,
  DEPTH_COMPONENT16: 0x81a5, STENCIL_INDEX8: 0x8d48, DEPTH_STENCIL: 0x84f9,
  DEPTH_STENCIL_ATTACHMENT: 0x821a,
  RENDERBUFFER_WIDTH: 0x8d42, RENDERBUFFER_HEIGHT: 0x8d43,
  RENDERBUFFER_INTERNAL_FORMAT: 0x8d44,
  DEPTH_ATTACHMENT: 0x8d00, STENCIL_ATTACHMENT: 0x8d20,
  FRAMEBUFFER_COMPLETE: 0x8cd5, FRAMEBUFFER_INCOMPLETE_ATTACHMENT: 0x8cd6,
  FRAMEBUFFER_UNSUPPORTED: 0x8cdd,
  COMPILE_STATUS: 0x8b81, LINK_STATUS: 0x8b82, VALIDATE_STATUS: 0x8b83,
  DELETE_STATUS: 0x8b80,
  SHADER_TYPE: 0x8b4f, VERTEX_SHADER: 0x8b31, FRAGMENT_SHADER: 0x8b30,
  ACTIVE_ATTRIBUTES: 0x8b89, ACTIVE_UNIFORMS: 0x8b86, ATTACHED_SHADERS: 0x8b85,
  // errors
  NO_ERROR: 0, INVALID_ENUM: 0x0500, INVALID_VALUE: 0x0501,
  INVALID_OPERATION: 0x0502, OUT_OF_MEMORY: 0x0505,
  INVALID_FRAMEBUFFER_OPERATION: 0x0506,
  CONTEXT_LOST_WEBGL: 0x9242,
} as const;

const TYPE_BYTES: Record<number, number> = {
  [GL.BYTE]: 1, [GL.UNSIGNED_BYTE]: 1, [GL.SHORT]: 2, [GL.UNSIGNED_SHORT]: 2,
  [GL.INT]: 4, [GL.UNSIGNED_INT]: 4, [GL.FLOAT]: 4,
};

// ---------------------------------------------------------------------------
// Objects
// ---------------------------------------------------------------------------

export interface GLBuffer { id: number; data: Uint8Array }
export interface GLShader {
  id: number;
  type: number;
  source: string;
  compiled: GLSLProgram | null;
  infoLog: string;
}
export interface GLProgram {
  id: number;
  vs: GLShader | null;
  fs: GLShader | null;
  linked: boolean;
  infoLog: string;
  /** attribute name → generic index (getAttribLocation). */
  attribs: Map<string, number>;
  /** uniform name → handle (getUniformLocation). */
  uniforms: Map<string, number>;
}
// ---------------------------------------------------------------------------
// S3TC (DXT1/3/5) software decode — `WEBGL_compressed_texture_s3tc`
// ---------------------------------------------------------------------------

const S3TC_RGB_DXT1 = 0x83f0;
const S3TC_RGBA_DXT1 = 0x83f1;
const S3TC_RGBA_DXT3 = 0x83f2;
const S3TC_RGBA_DXT5 = 0x83f3;

function expand5(v: number): number {
  return (v << 3) | (v >> 2);
}

function expand6(v: number): number {
  return (v << 2) | (v >> 4);
}

function color565(c: number): [number, number, number] {
  return [expand5((c >> 11) & 31), expand6((c >> 5) & 63), expand5(c & 31)];
}

function byteView(data: unknown): Uint8Array | null {
  if (ArrayBuffer.isView(data)) {
    return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
  }
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return null;
}

/** Decode an S3TC payload to RGBA8888 (null ⇒ unsupported/short data). */
function decodeDxt(
  format: number,
  width: number,
  height: number,
  bytes: Uint8Array,
): Uint8ClampedArray | null {
  const dxt1 = format === S3TC_RGB_DXT1 || format === S3TC_RGBA_DXT1;
  if (!dxt1 && format !== S3TC_RGBA_DXT3 && format !== S3TC_RGBA_DXT5) return null;
  const blockBytes = dxt1 ? 8 : 16;
  const blocksX = Math.ceil(width / 4);
  const blocksY = Math.ceil(height / 4);
  if (bytes.length < blocksX * blocksY * blockBytes) return null;
  const out = new Uint8ClampedArray(width * height * 4);
  let p = 0;
  for (let by = 0; by < blocksY; by += 1) {
    for (let bx = 0; bx < blocksX; bx += 1) {
      let alpha: number[] | null = null;
      if (format === S3TC_RGBA_DXT3) {
        alpha = [];
        for (let i = 0; i < 8; i += 1) {
          const b = bytes[p + i] ?? 0;
          alpha.push((b & 15) * 17, (b >> 4) * 17);
        }
        p += 8;
      } else if (format === S3TC_RGBA_DXT5) {
        const a0 = bytes[p] ?? 0;
        const a1 = bytes[p + 1] ?? 0;
        const pal = new Array<number>(8);
        pal[0] = a0;
        pal[1] = a1;
        if (a0 > a1) {
          for (let i = 2; i < 8; i += 1) pal[i] = Math.round(((8 - i) * a0 + (i - 1) * a1) / 7);
        } else {
          for (let i = 2; i < 6; i += 1) pal[i] = Math.round(((6 - i) * a0 + (i - 1) * a1) / 5);
          pal[6] = 0;
          pal[7] = 255;
        }
        let bits = 0;
        for (let i = 0; i < 6; i += 1) bits += (bytes[p + 2 + i] ?? 0) * 2 ** (8 * i);
        alpha = [];
        for (let i = 0; i < 16; i += 1) {
          alpha.push(pal[Math.floor(bits / 2 ** (3 * i)) % 8] ?? 255);
        }
        p += 8;
      }
      const c0 = (bytes[p] ?? 0) | ((bytes[p + 1] ?? 0) << 8);
      const c1 = (bytes[p + 2] ?? 0) | ((bytes[p + 3] ?? 0) << 8);
      const [r0, g0, b0] = color565(c0);
      const [r1, g1, b1] = color565(c1);
      const pal: [number, number, number, number][] = [
        [r0, g0, b0, 255],
        [r1, g1, b1, 255],
      ];
      if (!dxt1 || c0 > c1) {
        pal.push(
          [Math.round((2 * r0 + r1) / 3), Math.round((2 * g0 + g1) / 3), Math.round((2 * b0 + b1) / 3), 255],
          [Math.round((r0 + 2 * r1) / 3), Math.round((g0 + 2 * g1) / 3), Math.round((b0 + 2 * b1) / 3), 255],
        );
      } else {
        pal.push([Math.round((r0 + r1) / 2), Math.round((g0 + g1) / 2), Math.round((b0 + b1) / 2), 255], [0, 0, 0, 0]);
      }
      let bits = 0;
      for (let i = 0; i < 4; i += 1) bits += (bytes[p + 4 + i] ?? 0) * 2 ** (8 * i);
      for (let i = 0; i < 16; i += 1) {
        const x = bx * 4 + (i % 4);
        const y = by * 4 + Math.floor(i / 4);
        if (x >= width || y >= height) continue;
        const col = pal[Math.floor(bits / 2 ** (2 * i)) % 4] as [number, number, number, number];
        const o = (y * width + x) * 4;
        out[o] = col[0];
        out[o + 1] = col[1];
        out[o + 2] = col[2];
        out[o + 3] = alpha !== null ? (alpha[i] ?? 255) : col[3];
      }
      p += 8;
    }
  }
  return out;
}

/** Default value for one built-in GLSL type (struct uniforms compose). */
function defaultUniformValue(type: string): GLValue {
  if (type === "bool") return false;
  if (type === "sampler2D" || type === "samplerCube") return { sampler: 0 };
  if (type.startsWith("bvec")) return { b: new Array<boolean>(Number(type.slice(4))).fill(false) };
  if (type.startsWith("mat")) {
    const d = Number(type.slice(3));
    return { m: new Array<number>(d * d).fill(0), dim: d };
  }
  if (type.startsWith("vec") || type.startsWith("ivec")) {
    return new Array<number>(Number(type.slice(3))).fill(0);
  }
  return 0;
}

/** Read a struct uniform as nested field values from its leaf locations. */
function readStructUniform(
  def: GLSLStructDef,
  prefix: string,
  structs: ReadonlyMap<string, GLSLStructDef>,
  uniforms: ReadonlyMap<number, GLValue>,
  locations: ReadonlyMap<string, number>,
): GLValue {
  const fields: Record<string, GLValue> = {};
  for (const f of def.fields) {
    const path = `${prefix}${f.name}`;
    const nested = structs.get(f.type);
    if (nested !== undefined) {
      fields[f.name] = readStructUniform(nested, `${path}.`, structs, uniforms, locations);
    } else {
      const v = uniforms.get(locations.get(path) ?? -1);
      fields[f.name] = v ?? defaultUniformValue(f.type);
    }
  }
  return { struct: def.name, fields };
}

/** 2×2 box-filter mip chain, level 0 included. */
function buildMipChain(
  width: number,
  height: number,
  pixels: Uint8ClampedArray,
): { width: number; height: number; pixels: Uint8ClampedArray }[] {
  const levels: { width: number; height: number; pixels: Uint8ClampedArray }[] = [
    { width, height, pixels: new Uint8ClampedArray(pixels) },
  ];
  let prev = levels[0]!;
  while (prev.width > 1 || prev.height > 1) {
    const w = Math.max(1, prev.width >> 1);
    const h = Math.max(1, prev.height >> 1);
    const src = prev.pixels;
    const out = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y += 1) {
      for (let x = 0; x < w; x += 1) {
        const x0 = Math.min(prev.width - 1, x * 2);
        const x1 = Math.min(prev.width - 1, x * 2 + 1);
        const y0 = Math.min(prev.height - 1, y * 2);
        const y1 = Math.min(prev.height - 1, y * 2 + 1);
        for (let c = 0; c < 4; c += 1) {
          const sum =
            (src[(y0 * prev.width + x0) * 4 + c] ?? 0) +
            (src[(y0 * prev.width + x1) * 4 + c] ?? 0) +
            (src[(y1 * prev.width + x0) * 4 + c] ?? 0) +
            (src[(y1 * prev.width + x1) * 4 + c] ?? 0);
          out[(y * w + x) * 4 + c] = Math.round(sum / 4);
        }
      }
    }
    prev = { width: w, height: h, pixels: out };
    levels.push(prev);
  }
  return levels;
}

export interface GLTexture {
  id: number;
  width: number;
  height: number;
  /** RGBA8888 straight-alpha, row-major, bottom-up as GL stores. */
  pixels: Uint8ClampedArray;
  minFilter: number;
  magFilter: number;
  wrapS: number;
  wrapT: number;
  /** Target fixed by the first `bindTexture` (TEXTURE_2D or CUBE_MAP). */
  target?: number;
  /** Cube faces +X,−X,+Y,−Y,+Z,−Z (null until uploaded). */
  faces?: (Uint8ClampedArray | undefined)[] | undefined;
  /** Mip chain (level 0 included) built by `generateMipmap`. */
  mips?: { width: number; height: number; pixels: Uint8ClampedArray }[] | undefined;
  /** Per-face mip chains for cube maps. */
  faceMips?: { width: number; height: number; pixels: Uint8ClampedArray }[][] | undefined;
}
export interface GLRenderbuffer {
  id: number;
  width: number;
  height: number;
  format: number;
  pixels: Uint8ClampedArray;
  depth?: Float32Array | undefined;
  stencil?: Uint8Array | undefined;
}
interface GLFramebuffer {
  id: number;
  color: GLTexture | null;
  colorRb: GLRenderbuffer | null;
  depthRb: GLRenderbuffer | null;
  stencilRb: GLRenderbuffer | null;
}

interface AttribState {
  enabled: boolean;
  buffer: GLBuffer | null;
  size: number;
  type: number;
  normalized: boolean;
  stride: number;
  offset: number;
  value: number[];
}

export interface GLContextAttributes {
  readonly alpha?: boolean;
  readonly depth?: boolean;
  readonly stencil?: boolean;
  readonly antialias?: boolean;
  readonly premultipliedAlpha?: boolean;
  readonly preserveDrawingBuffer?: boolean;
  readonly failIfMajorPerformanceCaveat?: boolean;
}

// ---------------------------------------------------------------------------
// The context
// ---------------------------------------------------------------------------

export class WebGLCore {
  #w: number;
  #h: number;
  #attrs: GLContextAttributes;
  /** RGBA8888 straight alpha, row-major, TOP-left origin (canvas convention —
   *  GL's bottom-up is handled at the viewport transform + readPixels flip). */
  #color: Uint8ClampedArray;
  #depth: Float32Array;
  #stencil: Uint8Array;

  #nextId = 1;
  #buffers = new Map<number, GLBuffer>();
  #shaders = new Map<number, GLShader>();
  #programs = new Map<number, GLProgram>();
  #textures = new Map<number, GLTexture>();
  #framebuffers = new Map<number, GLFramebuffer>();
  #renderbuffers = new Map<number, GLRenderbuffer>();
  #boundRenderbuffer: GLRenderbuffer | null = null;
  /** Currently-bound FBO (null = canvas drawing buffer). */
  #boundFbo: GLFramebuffer | null = null;
  #fboColor: Uint8ClampedArray | null = null;
  #fboDepth: Float32Array | null = null;
  #fboStencil: Uint8Array | null = null;
  #fboW = 0;
  #fboH = 0;

  #arrayBuffer: GLBuffer | null = null;
  #elementBuffer: GLBuffer | null = null;
  #boundTexture2D = new Map<number, GLTexture | null>(); // per texture unit
  #textureUnits = 8;
  #activeTexture = 0;
  #program: GLProgram | null = null;
  #uniformValues = new Map<number, Map<number, GLValue>>(); // program → loc → value
  #attribs: AttribState[];

  #errors: number[] = [];
  #viewport = { x: 0, y: 0, w: 0, h: 0 };
  #scissor = { x: 0, y: 0, w: 0, h: 0 };
  #clearColor = [0, 0, 0, 0];
  #clearDepth = 1;
  #clearStencil = 0;
  #enabled = new Set<number>();
  #depthFunc: number = GL.LESS;
  #depthMask = true;
  #stencilFunc: number = GL.ALWAYS;
  #stencilRef = 0;
  #stencilValueMask = 0xff;
  #stencilWriteMask = 0xff;
  #stencilFail: number = GL.KEEP;
  #stencilZFail: number = GL.KEEP;
  #stencilZPass: number = GL.KEEP;
  #colorMask = [true, true, true, true];
  #blendSrc: number = GL.ONE;
  #blendDst: number = GL.ZERO;
  #blendSrcA: number = GL.ONE;
  #blendDstA: number = GL.ZERO;
  #blendEqRgb: number = GL.FUNC_ADD;
  #blendEqA: number = GL.FUNC_ADD;
  #blendColor = [0, 0, 0, 0];
  /** Aliased line width in pixels; `lineWidth` accepts 1..8. */
  #lineWidth = 1;
  #frontFace: number = GL.CCW;
  #cullFace: number = GL.BACK;
  #flipY = false;
  #premultiplyUnpack = false;
  /** presented+!preserve ⇒ next draw clears (spec drawing-buffer semantics). */
  #needsClearAfterPresent = false;
  #contextLost = false;

  constructor(width: number, height: number, attrs: GLContextAttributes = {}) {
    this.#w = Math.max(1, Math.floor(width));
    this.#h = Math.max(1, Math.floor(height));
    this.#attrs = { alpha: true, depth: true, stencil: true, antialias: true, ...attrs };
    this.#color = new Uint8ClampedArray(this.#w * this.#h * 4);
    this.#depth = new Float32Array(this.#w * this.#h).fill(1);
    this.#stencil = new Uint8Array(this.#w * this.#h);
    this.#viewport = { x: 0, y: 0, w: this.#w, h: this.#h };
    this.#scissor = { x: 0, y: 0, w: this.#w, h: this.#h };
    this.#attribs = Array.from({ length: 8 }, () => ({
      enabled: false, buffer: null, size: 4, type: GL.FLOAT,
      normalized: false, stride: 0, offset: 0, value: [0, 0, 0, 1],
    }));
    for (let u = 0; u < this.#textureUnits; u += 1) this.#boundTexture2D.set(u, null);
  }

  resize(w: number, h: number): void {
    if (w === this.#w && h === this.#h) return;
    this.#w = Math.max(1, Math.floor(w));
    this.#h = Math.max(1, Math.floor(h));
    this.#color = new Uint8ClampedArray(this.#w * this.#h * 4);
    this.#depth = new Float32Array(this.#w * this.#h).fill(1);
    this.#stencil = new Uint8Array(this.#w * this.#h);
    this.#viewport = { x: 0, y: 0, w: this.#w, h: this.#h };
    this.#scissor = { x: 0, y: 0, w: this.#w, h: this.#h };
  }

  get canvasWidth(): number {
    return this.#w;
  }
  get canvasHeight(): number {
    return this.#h;
  }

  /** Context attribute `antialias` (default true, like a WebGL canvas). */
  get antialias(): boolean {
    return this.#attrs.antialias !== false;
  }

  #setError(code: number): void {
    if (code !== GL.NO_ERROR) this.#errors.push(code);
  }

  getError(): number {
    if (this.#contextLost) return GL.CONTEXT_LOST_WEBGL;
    return this.#errors.shift() ?? GL.NO_ERROR;
  }

  // ---- buffers ----

  createBuffer(): GLBuffer {
    const b: GLBuffer = { id: this.#nextId++, data: new Uint8Array(0) };
    this.#buffers.set(b.id, b);
    return b;
  }

  deleteBuffer(b: GLBuffer | null): void {
    if (b !== null) this.#buffers.delete(b.id);
  }

  bindBuffer(target: number, b: GLBuffer | null): void {
    if (target === GL.ARRAY_BUFFER) this.#arrayBuffer = b;
    else if (target === GL.ELEMENT_ARRAY_BUFFER) this.#elementBuffer = b;
    else this.#setError(GL.INVALID_ENUM);
  }

  bufferData(target: number, data: ArrayBuffer | ArrayBufferView | number, usage: number): void {
    void usage; // STATIC/DYNAMIC hints don't change a CPU renderer.
    const bound = target === GL.ARRAY_BUFFER ? this.#arrayBuffer
      : target === GL.ELEMENT_ARRAY_BUFFER ? this.#elementBuffer : null;
    if (bound === null) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    if (typeof data === "number") {
      bound.data = new Uint8Array(Math.max(0, data));
      return;
    }
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    bound.data = new Uint8Array(view);
  }

  bufferSubData(target: number, offset: number, data: ArrayBuffer | ArrayBufferView): void {
    const bound = target === GL.ARRAY_BUFFER ? this.#arrayBuffer
      : target === GL.ELEMENT_ARRAY_BUFFER ? this.#elementBuffer : null;
    if (bound === null) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    const view = ArrayBuffer.isView(data)
      ? new Uint8Array(data.buffer, data.byteOffset, data.byteLength)
      : new Uint8Array(data);
    bound.data.set(view.subarray(0, Math.max(0, bound.data.length - offset)), offset);
  }

  // ---- shaders/programs ----

  createShader(type: number): GLShader | null {
    if (type !== GL.VERTEX_SHADER && type !== GL.FRAGMENT_SHADER) {
      this.#setError(GL.INVALID_ENUM);
      return null;
    }
    const s: GLShader = { id: this.#nextId++, type, source: "", compiled: null, infoLog: "" };
    this.#shaders.set(s.id, s);
    return s;
  }

  shaderSource(s: GLShader, src: string): void {
    s.source = src;
    s.compiled = null;
    s.infoLog = "";
  }

  compileShader(s: GLShader): void {
    const r = compileGlsl(s.source);
    if (r.ok && r.program !== null) {
      // Stage sanity: `attribute` in a fragment shader is a link-time smell —
      // refuse at compile time like real drivers do.
      const bad = r.program.globals.find((g) => g.qualifier === "attribute" && s.type === GL.FRAGMENT_SHADER);
      if (bad !== undefined) {
        s.compiled = null;
        s.infoLog = `GLSL ${bad.line}: 'attribute' not allowed in a fragment shader`;
        return;
      }
      s.compiled = r.program;
      s.infoLog = "";
      return;
    }
    s.compiled = null;
    s.infoLog = r.infoLog;
  }

  getShaderParameter(s: GLShader, pname: number): unknown {
    if (pname === GL.COMPILE_STATUS) return s.compiled !== null;
    if (pname === GL.SHADER_TYPE) return s.type;
    if (pname === GL.DELETE_STATUS) return false;
    return null;
  }

  getShaderInfoLog(s: GLShader): string {
    return s.infoLog;
  }

  deleteShader(s: GLShader | null): void {
    if (s !== null) this.#shaders.delete(s.id);
  }

  createProgram(): GLProgram {
    const p: GLProgram = {
      id: this.#nextId++, vs: null, fs: null, linked: false, infoLog: "",
      attribs: new Map(), uniforms: new Map(),
    };
    this.#programs.set(p.id, p);
    return p;
  }

  attachShader(p: GLProgram, s: GLShader): void {
    if (s.type === GL.VERTEX_SHADER) p.vs = s;
    else if (s.type === GL.FRAGMENT_SHADER) p.fs = s;
    else {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    p.linked = false;
  }

  detachShader(p: GLProgram, s: GLShader): void {
    if (p.vs === s) p.vs = null;
    if (p.fs === s) p.fs = null;
    p.linked = false;
  }

  linkProgram(p: GLProgram): void {
    p.infoLog = "";
    p.linked = false;
    p.attribs.clear();
    p.uniforms.clear();
    if (p.vs === null || p.fs === null) {
      p.infoLog = "link: needs a vertex AND a fragment shader";
      return;
    }
    if (p.vs.compiled === null || p.fs.compiled === null) {
      p.infoLog = "link: an attached shader failed to compile";
      return;
    }
    // Varying contract: fragment reads must be declared on both sides.
    const vsVary = new Map(p.vs.compiled.globals.filter((g) => g.qualifier === "varying").map((g) => [g.name, g.type]));
    for (const g of p.fs.compiled.globals) {
      if (g.qualifier !== "varying") continue;
      const t = vsVary.get(g.name);
      if (t === undefined) {
        p.infoLog = `link: varying '${g.name}' read by fragment shader is not written by vertex shader`;
        return;
      }
      if (t !== g.type) {
        p.infoLog = `link: varying '${g.name}' type mismatch (${t} vs ${g.type})`;
        return;
      }
    }
    // Attribute/uniform location assignment — stable declaration order.
    let ai = 0;
    for (const g of p.vs.compiled.globals) {
      if (g.qualifier === "attribute" && !p.attribs.has(g.name)) {
        p.attribs.set(g.name, ai++);
      }
    }
    let ui = 0;
    const structs = new Map<string, GLSLStructDef>();
    for (const def of [...p.vs.compiled.structs, ...p.fs.compiled.structs]) structs.set(def.name, def);
    const addUniform = (name: string): void => {
      if (!p.uniforms.has(name)) p.uniforms.set(name, ui++);
    };
    const addStructLeaves = (defName: string, prefix: string): void => {
      const def = structs.get(defName);
      if (def === undefined) return;
      for (const f of def.fields) {
        if (structs.has(f.type)) addStructLeaves(f.type, `${prefix}${f.name}.`);
        else addUniform(`${prefix}${f.name}`);
      }
    };
    for (const g of [...p.vs.compiled.globals, ...p.fs.compiled.globals]) {
      if (g.qualifier !== "uniform") continue;
      if (structs.has(g.type)) addStructLeaves(g.type, `${g.name}.`);
      else addUniform(g.name);
    }
    p.linked = true;
    this.#uniformValues.set(p.id, new Map());
  }

  getProgramParameter(p: GLProgram, pname: number): unknown {
    if (pname === GL.LINK_STATUS) return p.linked;
    if (pname === GL.ATTACHED_SHADERS) return (p.vs !== null ? 1 : 0) + (p.fs !== null ? 1 : 0);
    if (pname === GL.ACTIVE_ATTRIBUTES) return p.attribs.size;
    if (pname === GL.ACTIVE_UNIFORMS) return p.uniforms.size;
    if (pname === GL.VALIDATE_STATUS) return p.linked;
    if (pname === GL.DELETE_STATUS) return false;
    return null;
  }

  getProgramInfoLog(p: GLProgram): string {
    return p.infoLog;
  }

  useProgram(p: GLProgram | null): void {
    if (p !== null && !p.linked) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    this.#program = p;
  }

  validateProgram(p: GLProgram): void {
    void p;
  }

  getAttribLocation(p: GLProgram, name: string): number {
    return p.attribs.get(name) ?? -1;
  }

  getUniformLocation(p: GLProgram, name: string): object | null {
    const loc = p.uniforms.get(name);
    if (loc === undefined) return null;
    return { __glUniform: p.id, loc };
  }

  bindAttribLocation(p: GLProgram, index: number, name: string): void {
    p.attribs.set(name, index);
  }

  // ---- vertex attribs ----

  enableVertexAttribArray(i: number): void {
    const a = this.#attribs[i];
    if (a === undefined) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    a.enabled = true;
  }

  disableVertexAttribArray(i: number): void {
    const a = this.#attribs[i];
    if (a !== undefined) a.enabled = false;
  }

  vertexAttribPointer(i: number, size: number, type: number, normalized: boolean, stride: number, offset: number): void {
    const a = this.#attribs[i];
    if (a === undefined || size < 1 || size > 4 || stride < 0 || offset < 0 || TYPE_BYTES[type] === undefined) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    a.buffer = this.#arrayBuffer;
    a.size = size;
    a.type = type;
    a.normalized = normalized;
    a.stride = stride;
    a.offset = offset;
    if (this.#arrayBuffer === null) {
      this.#setError(GL.INVALID_OPERATION);
    }
  }

  vertexAttrib1f(i: number, x: number): void {
    this.#attribConstant(i, [x, 0, 0, 1]);
  }
  vertexAttrib2f(i: number, x: number, y: number): void {
    this.#attribConstant(i, [x, y, 0, 1]);
  }
  vertexAttrib3f(i: number, x: number, y: number, z: number): void {
    this.#attribConstant(i, [x, y, z, 1]);
  }
  vertexAttrib4f(i: number, x: number, y: number, z: number, w: number): void {
    this.#attribConstant(i, [x, y, z, w]);
  }
  vertexAttribfv(i: number, v: ArrayLike<number>): void {
    const arr = [0, 0, 0, 1];
    for (let k = 0; k < Math.min(4, v.length); k += 1) arr[k] = v[k] as number;
    this.#attribConstant(i, arr);
  }

  #attribConstant(i: number, v: number[]): void {
    const a = this.#attribs[i];
    if (a === undefined) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    a.value = [...v];
    a.enabled = false;
  }

  // ---- uniforms ----

  #uniformSet(locObj: unknown, v: GLValue): void {
    const p = this.#program;
    if (p === null || locObj === null || typeof locObj !== "object" || !("__glUniform" in locObj)) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    const loc = (locObj as { __glUniform: number; loc: number }).loc;
    const store = this.#uniformValues.get(p.id);
    if (store !== undefined) store.set(loc, v);
  }

  uniform1f(l: object | null, x: number): void {
    this.#uniformSet(l, x);
  }
  uniform2f(l: object | null, x: number, y: number): void {
    this.#uniformSet(l, [x, y]);
  }
  uniform3f(l: object | null, x: number, y: number, z: number): void {
    this.#uniformSet(l, [x, y, z]);
  }
  uniform4f(l: object | null, x: number, y: number, z: number, w: number): void {
    this.#uniformSet(l, [x, y, z, w]);
  }
  uniform1i(l: object | null, x: number): void {
    this.#uniformSet(l, { sampler: Math.trunc(x) });
  }
  uniform1fv(l: object | null, v: ArrayLike<number>): void {
    this.#uniformSet(l, v.length > 1 ? Array.from(v as number[]) : (v[0] ?? 0));
  }
  uniform2fv(l: object | null, v: ArrayLike<number>): void {
    this.#uniformSet(l, [v[0] ?? 0, v[1] ?? 0]);
  }
  uniform3fv(l: object | null, v: ArrayLike<number>): void {
    this.#uniformSet(l, [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0]);
  }
  uniform4fv(l: object | null, v: ArrayLike<number>): void {
    this.#uniformSet(l, [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 0]);
  }
  uniformMatrix2fv(l: object | null, transpose: boolean, v: ArrayLike<number>): void {
    if (transpose) {
      this.#setError(GL.INVALID_VALUE); // spec: transpose must be false.
      return;
    }
    this.#uniformSet(l, { m: Array.from({ length: 4 }, (_x, i) => v[i] ?? 0), dim: 2 });
  }
  uniformMatrix3fv(l: object | null, transpose: boolean, v: ArrayLike<number>): void {
    if (transpose) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    this.#uniformSet(l, { m: Array.from({ length: 9 }, (_x, i) => v[i] ?? 0), dim: 3 });
  }
  uniformMatrix4fv(l: object | null, transpose: boolean, v: ArrayLike<number>): void {
    if (transpose) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    this.#uniformSet(l, { m: Array.from({ length: 16 }, (_x, i) => v[i] ?? 0), dim: 4 });
  }

  // ---- textures ----

  createTexture(): GLTexture {
    const t: GLTexture = {
      id: this.#nextId++, width: 0, height: 0, pixels: new Uint8ClampedArray(0),
      minFilter: GL.NEAREST_MIPMAP_LINEAR, magFilter: GL.LINEAR,
      wrapS: GL.REPEAT, wrapT: GL.REPEAT,
    };
    this.#textures.set(t.id, t);
    return t;
  }

  deleteTexture(t: GLTexture | null): void {
    if (t !== null) this.#textures.delete(t.id);
  }

  bindTexture(target: number, t: GLTexture | null): void {
    if (target !== GL.TEXTURE_2D && target !== GL.TEXTURE_CUBE_MAP) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    if (t !== null) {
      if (t.target !== undefined && t.target !== target) {
        this.#setError(GL.INVALID_OPERATION);
        return;
      }
      t.target = target;
    }
    this.#boundTexture2D.set(this.#activeTexture, t);
  }

  activeTexture(unit: number): void {
    const i = unit - GL.TEXTURE0;
    if (i < 0 || i >= this.#textureUnits) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    this.#activeTexture = i;
  }

  texParameteri(target: number, pname: number, value: number): void {
    const t = this.#boundTexture2D.get(this.#activeTexture) ?? null;
    const okTarget = target === GL.TEXTURE_2D || target === GL.TEXTURE_CUBE_MAP;
    if (!okTarget || t === null) {
      this.#setError(okTarget ? GL.INVALID_OPERATION : GL.INVALID_ENUM);
      return;
    }
    if (pname === GL.TEXTURE_MIN_FILTER) t.minFilter = value;
    else if (pname === GL.TEXTURE_MAG_FILTER) t.magFilter = value;
    else if (pname === GL.TEXTURE_WRAP_S) t.wrapS = value;
    else if (pname === GL.TEXTURE_WRAP_T) t.wrapT = value;
    else this.#setError(GL.INVALID_ENUM);
  }

  texParameterf(target: number, pname: number, value: number): void {
    this.texParameteri(target, pname, Math.trunc(value));
  }

  /**
   * `texImage2D` — two overload shapes:
   *   (target, level, internal, w, h, border, format, type, ArrayBufferView)
   *   (target, level, internal, format, type, TexImageSource-like)
   * The source form accepts `{width,height,pixels|data}` — DecodedImage,
   * ImageData-shaped objects, canvas bitmaps from `canvasImageSource`.
   */
  texImage2D(
    target: number,
    level: number,
    internalformat: number,
    a4: number,
    a5: number,
    a6: unknown,
    a7: number,
    a8: unknown,
    a9?: unknown,
  ): void {
    void internalformat; // internal vs format must match in WebGL1 — stored RGBA always.
    const face = target - GL.TEXTURE_CUBE_MAP_POSITIVE_X;
    const isFace = face >= 0 && face < 6;
    const is2D = target === GL.TEXTURE_2D;
    if (!is2D && !isFace) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    const t = this.#boundTexture2D.get(this.#activeTexture) ?? null;
    if (t === null || (isFace && t.target !== GL.TEXTURE_CUBE_MAP) || (is2D && t.target === GL.TEXTURE_CUBE_MAP)) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    if (level !== 0) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    let w: number;
    let h: number;
    let out: Uint8ClampedArray;
    if (a9 !== undefined) {
      // long form: (w, h, border, format, type, pixels)
      w = a4;
      h = a5;
      const format = a7;
      const type = a8 as number;
      out = this.#unpackPixels(w, h, format, type, a9);
    } else {
      // source form: (format, type, source)
      const src = a6 as { width?: number; height?: number; pixels?: Uint8ClampedArray; data?: Uint8ClampedArray } | null;
      w = src?.width ?? 0;
      h = src?.height ?? 0;
      const px = src?.pixels ?? src?.data;
      out = px !== undefined ? new Uint8ClampedArray(px) : new Uint8ClampedArray(w * h * 4);
      if (this.#flipY && px !== undefined) {
        const flipped = new Uint8ClampedArray(w * h * 4);
        for (let y = 0; y < h; y += 1) {
          flipped.set(out.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
        }
        out = flipped;
      }
      if (this.#premultiplyUnpack && px !== undefined) {
        for (let i = 0; i < out.length; i += 4) {
          const a = (out[i + 3] ?? 0) / 255;
          out[i] = Math.round((out[i] ?? 0) * a);
          out[i + 1] = Math.round((out[i + 1] ?? 0) * a);
          out[i + 2] = Math.round((out[i + 2] ?? 0) * a);
        }
      }
    }
    t.width = w;
    t.height = h;
    t.mips = undefined;
    t.faceMips = undefined;
    if (isFace) {
      t.faces ??= new Array<Uint8ClampedArray | undefined>(6).fill(undefined);
      t.faces[face] = out;
    } else {
      t.pixels = out;
    }
  }

  /**
   * `compressedTexImage2D` — S3TC payloads are decoded to RGBA at upload
   * (DXT1 RGB/RGBA, DXT3, DXT5). Unsupported formats are INVALID_ENUM;
   * short payloads are INVALID_VALUE.
   */
  compressedTexImage2D(
    target: number,
    level: number,
    internalformat: number,
    width: number,
    height: number,
    border: number,
    data: unknown,
  ): void {
    const face = target - GL.TEXTURE_CUBE_MAP_POSITIVE_X;
    const isFace = face >= 0 && face < 6;
    const is2D = target === GL.TEXTURE_2D;
    if (!is2D && !isFace) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    const t = this.#boundTexture2D.get(this.#activeTexture) ?? null;
    if (t === null || (isFace && t.target !== GL.TEXTURE_CUBE_MAP) || (is2D && t.target === GL.TEXTURE_CUBE_MAP)) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    if (level !== 0 || border !== 0 || width <= 0 || height <= 0) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    const bytes = byteView(data);
    if (bytes === null) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    const decoded = decodeDxt(internalformat, width, height, bytes);
    if (decoded === null) {
      this.#setError(
        internalformat >= S3TC_RGB_DXT1 && internalformat <= S3TC_RGBA_DXT5
          ? GL.INVALID_VALUE
          : GL.INVALID_ENUM,
      );
      return;
    }
    t.width = width;
    t.height = height;
    t.mips = undefined;
    t.faceMips = undefined;
    if (isFace) {
      t.faces ??= new Array<Uint8ClampedArray | undefined>(6).fill(undefined);
      t.faces[face] = decoded;
    } else {
      t.pixels = decoded;
    }
  }

  /** `compressedTexSubImage2D` — decode the sub-rect and blit it. */
  compressedTexSubImage2D(
    target: number,
    level: number,
    xoffset: number,
    yoffset: number,
    width: number,
    height: number,
    format: number,
    data: unknown,
  ): void {
    const face = target - GL.TEXTURE_CUBE_MAP_POSITIVE_X;
    const isFace = face >= 0 && face < 6;
    const t = this.#boundTexture2D.get(this.#activeTexture) ?? null;
    if (target !== GL.TEXTURE_2D && !isFace) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    if (t === null || (isFace && t.faces?.[face] === undefined) ||
        (!isFace && t.target === GL.TEXTURE_CUBE_MAP)) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    if (level !== 0 || width <= 0 || height <= 0 || xoffset < 0 || yoffset < 0 ||
        xoffset + width > t.width || yoffset + height > t.height) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    const bytes = byteView(data);
    if (bytes === null) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    const decoded = decodeDxt(format, width, height, bytes);
    if (decoded === null) {
      this.#setError(
        format >= S3TC_RGB_DXT1 && format <= S3TC_RGBA_DXT5 ? GL.INVALID_VALUE : GL.INVALID_ENUM,
      );
      return;
    }
    const dst = isFace ? (t.faces?.[face] as Uint8ClampedArray) : t.pixels;
    for (let row = 0; row < height; row += 1) {
      const srcOff = row * width * 4;
      const dstOff = ((yoffset + row) * t.width + xoffset) * 4;
      dst.set(decoded.subarray(srcOff, srcOff + width * 4), dstOff);
    }
    t.mips = undefined;
    t.faceMips = undefined;
  }

  #unpackPixels(w: number, h: number, format: number, type: number, pixels: unknown): Uint8ClampedArray {
    const out = new Uint8ClampedArray(w * h * 4);
    let src: Uint8Array | Uint8ClampedArray | Uint16Array | null = null;
    if (pixels !== null && pixels !== undefined) {
      if (ArrayBuffer.isView(pixels)) {
        src = pixels as Uint8Array;
      } else if (pixels instanceof ArrayBuffer) {
        src = new Uint8Array(pixels);
      }
    }
    if (src === null) return out;
    if (type === GL.UNSIGNED_BYTE && format === GL.RGBA) {
      out.set(src.subarray(0, Math.min(out.length, src.length)));
      return out;
    }
    if (type === GL.UNSIGNED_BYTE && format === GL.RGB) {
      for (let i = 0; i < w * h; i += 1) {
        out[i * 4] = src[i * 3] ?? 0;
        out[i * 4 + 1] = src[i * 3 + 1] ?? 0;
        out[i * 4 + 2] = src[i * 3 + 2] ?? 0;
        out[i * 4 + 3] = 255;
      }
      return out;
    }
    if (type === GL.UNSIGNED_BYTE && format === GL.LUMINANCE) {
      for (let i = 0; i < w * h; i += 1) {
        const l = src[i] ?? 0;
        out[i * 4] = l;
        out[i * 4 + 1] = l;
        out[i * 4 + 2] = l;
        out[i * 4 + 3] = 255;
      }
      return out;
    }
    if (type === GL.UNSIGNED_SHORT_5_6_5) {
      const u16 = src as unknown as Uint16Array;
      for (let i = 0; i < w * h; i += 1) {
        const px = u16[i] ?? 0;
        out[i * 4] = ((px >> 11) & 0x1f) * 255 / 31;
        out[i * 4 + 1] = ((px >> 5) & 0x3f) * 255 / 63;
        out[i * 4 + 2] = (px & 0x1f) * 255 / 31;
        out[i * 4 + 3] = 255;
      }
      return out;
    }
    // Other packed types — silent boundary → INVALID via caller's check? We
    // document: only the unpacked conversions above; other formats land as-is.
    out.set(src.subarray(0, Math.min(out.length, src.length)));
    return out;
  }

  /**
   * `texSubImage2D` — patch a sub-rectangle of the bound texture. Long form
   * `(target, level, x, y, w, h, format, type, pixels)` and source form
   * `(target, level, x, y, format, type, source)`.
   */
  texSubImage2D(
    target: number,
    level: number,
    xoffset: number,
    yoffset: number,
    a: number,
    b: number,
    c: unknown,
    d?: unknown,
    e?: unknown,
  ): void {
    const face = target - GL.TEXTURE_CUBE_MAP_POSITIVE_X;
    const isFace = face >= 0 && face < 6;
    const t = this.#boundTexture2D.get(this.#activeTexture) ?? null;
    if (target !== GL.TEXTURE_2D && !isFace) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    if (t === null || (isFace && t.faces?.[face] === undefined) ||
        (!isFace && t.target === GL.TEXTURE_CUBE_MAP)) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    if (level !== 0) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    let w: number;
    let h: number;
    let format: number;
    let type: number;
    let pixels: unknown;
    let sourceWidth: number;
    let sourceHeight: number;
    if (d !== undefined) {
      w = a;
      h = b;
      format = c as number;
      type = d as number;
      pixels = e;
      sourceWidth = w;
      sourceHeight = h;
    } else {
      const src = c as { width?: number; height?: number; pixels?: Uint8ClampedArray; data?: Uint8ClampedArray } | null;
      w = src?.width ?? 0;
      h = src?.height ?? 0;
      format = a;
      type = b;
      pixels = src?.pixels ?? src?.data;
      sourceWidth = w;
      sourceHeight = h;
    }
    const dstPixels = isFace ? (t.faces?.[face] as Uint8ClampedArray) : t.pixels;
    if (xoffset < 0 || yoffset < 0 || xoffset + w > t.width || yoffset + h > t.height) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    const sub = this.#uploadPixels(w, h, this.#unpackPixels(sourceWidth, sourceHeight, format, type, pixels));
    for (let row = 0; row < h; row += 1) {
      const dst = ((yoffset + row) * t.width + xoffset) * 4;
      dstPixels.set(sub.subarray(row * w * 4, (row + 1) * w * 4), dst);
    }
    t.mips = undefined;
    t.faceMips = undefined;
  }

  /** Copy a rectangle of the current framebuffer into the bound texture. */
  copyTexImage2D(
    target: number,
    level: number,
    internalformat: number,
    x: number,
    y: number,
    w: number,
    h: number,
    border: number,
  ): void {
    void internalformat;
    const t = this.#boundTexture2D.get(this.#activeTexture) ?? null;
    if (target !== GL.TEXTURE_2D || t === null) {
      this.#setError(target === GL.TEXTURE_2D ? GL.INVALID_OPERATION : GL.INVALID_ENUM);
      return;
    }
    if (level !== 0 || border !== 0 || w <= 0 || h <= 0) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    const rect = this.#readColorRect(x, y, w, h);
    t.width = w;
    t.height = h;
    t.pixels = rect;
    t.mips = undefined;
  }

  /** Copy a rectangle of the framebuffer into a sub-rectangle of the texture. */
  copyTexSubImage2D(
    target: number,
    level: number,
    xoffset: number,
    yoffset: number,
    x: number,
    y: number,
    w: number,
    h: number,
  ): void {
    const t = this.#boundTexture2D.get(this.#activeTexture) ?? null;
    if (target !== GL.TEXTURE_2D || t === null) {
      this.#setError(target === GL.TEXTURE_2D ? GL.INVALID_OPERATION : GL.INVALID_ENUM);
      return;
    }
    if (level !== 0 || w <= 0 || h <= 0) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    if (xoffset < 0 || yoffset < 0 || xoffset + w > t.width || yoffset + h > t.height) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    const rect = this.#readColorRect(x, y, w, h);
    for (let row = 0; row < h; row += 1) {
      const dst = ((yoffset + row) * t.width + xoffset) * 4;
      t.pixels.set(rect.subarray(row * w * 4, (row + 1) * w * 4), dst);
    }
    t.mips = undefined;
  }

  /** UNPACK_FLIP_Y / UNPACK_PREMULTIPLY_ALPHA for a freshly unpacked image. */
  #uploadPixels(w: number, h: number, px: Uint8ClampedArray): Uint8ClampedArray {
    let out = new Uint8ClampedArray(px);
    if (this.#flipY) {
      const flipped = new Uint8ClampedArray(w * h * 4);
      for (let y = 0; y < h; y += 1) {
        flipped.set(out.subarray((h - 1 - y) * w * 4, (h - y) * w * 4), y * w * 4);
      }
      out = flipped;
    }
    if (this.#premultiplyUnpack) {
      for (let i = 0; i < out.length; i += 4) {
        const alpha = (out[i + 3] ?? 0) / 255;
        out[i] = Math.round((out[i] ?? 0) * alpha);
        out[i + 1] = Math.round((out[i + 1] ?? 0) * alpha);
        out[i + 2] = Math.round((out[i + 2] ?? 0) * alpha);
      }
    }
    return out;
  }

  /** The current framebuffer's RGBA bytes, top-down (readPixels' flip). */
  #readColorRect(x: number, y: number, w: number, h: number): Uint8ClampedArray {
    const src = this.#fboColor ?? this.#color;
    const sw = this.#fboColor !== null ? this.#fboW : this.#w;
    const sh = this.#fboColor !== null ? this.#fboH : this.#h;
    const out = new Uint8ClampedArray(w * h * 4);
    for (let row = 0; row < h; row += 1) {
      const sy = sh - 1 - (y + row);
      if (sy < 0 || sy >= sh) continue;
      for (let col = 0; col < w; col += 1) {
        const sx = x + col;
        if (sx < 0 || sx >= sw) continue;
        const si = (sy * sw + sx) * 4;
        out.set(src.subarray(si, si + 4), (row * w + col) * 4);
      }
    }
    return out;
  }

  generateMipmap(target: number): void {
    const t = this.#boundTexture2D.get(this.#activeTexture) ?? null;
    if (target !== GL.TEXTURE_2D && target !== GL.TEXTURE_CUBE_MAP) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    if (t === null || (target === GL.TEXTURE_CUBE_MAP && t.target !== GL.TEXTURE_CUBE_MAP)) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    if (t.width === 0 || t.height === 0) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    if (target === GL.TEXTURE_CUBE_MAP) {
      if (t.faces === undefined || t.faces.some((f) => f === undefined)) {
        this.#setError(GL.INVALID_OPERATION);
        return;
      }
      t.faceMips = t.faces.map((f) => buildMipChain(t.width, t.height, f as Uint8ClampedArray));
      return;
    }
    t.mips = buildMipChain(t.width, t.height, t.pixels);
  }
  pixelStorei(pname: number, param: number): void {
    if (pname === GL.UNPACK_FLIP_Y_WEBGL) this.#flipY = param !== 0;
    else if (pname === GL.UNPACK_PREMULTIPLY_ALPHA_WEBGL) this.#premultiplyUnpack = param !== 0;
  }

  // ---- framebuffers (lite) ----

  createFramebuffer(): GLFramebuffer {
    const f: GLFramebuffer = {
      id: this.#nextId++,
      color: null,
      colorRb: null,
      depthRb: null,
      stencilRb: null,
    };
    this.#framebuffers.set(f.id, f);
    return f;
  }

  deleteFramebuffer(f: GLFramebuffer | null): void {
    if (f !== null) this.#framebuffers.delete(f.id);
  }

  createRenderbuffer(): GLRenderbuffer {
    const rb: GLRenderbuffer = {
      id: this.#nextId++,
      width: 0,
      height: 0,
      format: GL.RGBA4,
      pixels: new Uint8ClampedArray(0),
    };
    this.#renderbuffers.set(rb.id, rb);
    return rb;
  }

  deleteRenderbuffer(rb: GLRenderbuffer | null): void {
    if (rb !== null) this.#renderbuffers.delete(rb.id);
  }

  bindRenderbuffer(target: number, rb: GLRenderbuffer | null): void {
    if (target !== GL.RENDERBUFFER) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    this.#boundRenderbuffer = rb;
  }

  renderbufferStorage(target: number, format: number, width: number, height: number): void {
    if (target !== GL.RENDERBUFFER || this.#boundRenderbuffer === null) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    const w = Math.max(0, Math.floor(width));
    const h = Math.max(0, Math.floor(height));
    const rb = this.#boundRenderbuffer;
    rb.width = w;
    rb.height = h;
    rb.format = format;
    rb.pixels = new Uint8ClampedArray(w * h * 4);
    if (format === GL.DEPTH_COMPONENT16) {
      rb.depth = new Float32Array(w * h).fill(1);
      rb.stencil = undefined;
    } else if (format === GL.STENCIL_INDEX8) {
      rb.stencil = new Uint8Array(w * h);
      rb.depth = undefined;
    } else if (format === GL.DEPTH_STENCIL) {
      rb.depth = new Float32Array(w * h).fill(1);
      rb.stencil = new Uint8Array(w * h);
    }
  }

  getRenderbufferParameter(target: number, pname: number): unknown {
    if (target !== GL.RENDERBUFFER || this.#boundRenderbuffer === null) return null;
    const rb = this.#boundRenderbuffer;
    switch (pname) {
      case GL.RENDERBUFFER_WIDTH: return rb.width;
      case GL.RENDERBUFFER_HEIGHT: return rb.height;
      case GL.RENDERBUFFER_INTERNAL_FORMAT: return rb.format;
      default: return null;
    }
  }

  bindFramebuffer(target: number, f: GLFramebuffer | null): void {
    if (target !== GL.FRAMEBUFFER) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    this.#boundFbo = f;
    const colorSrc = f?.color ?? f?.colorRb ?? null;
    const dims = colorSrc ?? f?.depthRb ?? f?.stencilRb ?? null;
    this.#fboW = dims?.width ?? 0;
    this.#fboH = dims?.height ?? 0;
    if (f !== null && colorSrc !== null) {
      this.#fboColor = colorSrc.pixels;
      this.#fboDepth =
        f.depthRb?.depth ??
        new Float32Array(colorSrc.width * colorSrc.height).fill(1);
      this.#fboStencil =
        f.stencilRb?.stencil ??
        new Uint8Array(colorSrc.width * colorSrc.height);
    } else {
      this.#fboColor = null;
      this.#fboDepth = null;
      this.#fboStencil = null;
    }
  }

  framebufferTexture2D(target: number, attachment: number, textarget: number, tex: GLTexture | null, level: number): void {
    if (target !== GL.FRAMEBUFFER || textarget !== GL.TEXTURE_2D || level !== 0) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    if (this.#boundFbo === null) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    if (attachment !== GL.COLOR_ATTACHMENT0) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    this.#boundFbo.color = tex;
    this.#boundFbo.colorRb = null;
    this.#fboColor = tex !== null ? tex.pixels : null;
    this.#fboW = tex?.width ?? 0;
    this.#fboH = tex?.height ?? 0;
    this.#fboDepth = tex !== null ? new Float32Array(tex.width * tex.height).fill(1) : null;
    this.#fboStencil = tex !== null ? new Uint8Array(tex.width * tex.height) : null;
  }

  framebufferRenderbuffer(
    target: number,
    attachment: number,
    renderbufferTarget: number,
    rb: GLRenderbuffer | null,
  ): void {
    if (target !== GL.FRAMEBUFFER || renderbufferTarget !== GL.RENDERBUFFER) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    if (this.#boundFbo === null) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    if (attachment === GL.COLOR_ATTACHMENT0) {
      this.#boundFbo.colorRb = rb;
      this.#boundFbo.color = null;
    } else if (attachment === GL.DEPTH_ATTACHMENT) {
      this.#boundFbo.depthRb = rb;
    } else if (attachment === GL.STENCIL_ATTACHMENT) {
      this.#boundFbo.stencilRb = rb;
    } else {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    // Rebind synchronously so the target arrays reflect the attachment.
    this.bindFramebuffer(GL.FRAMEBUFFER, this.#boundFbo);
  }

  checkFramebufferStatus(target: number): number {
    if (target !== GL.FRAMEBUFFER) return GL.FRAMEBUFFER_UNSUPPORTED;
    if (this.#boundFbo === null) return GL.FRAMEBUFFER_COMPLETE;
    const f = this.#boundFbo;
    const color = f.color ?? f.colorRb;
    if (color === null || color.width === 0 || color.height === 0) {
      return GL.FRAMEBUFFER_INCOMPLETE_ATTACHMENT;
    }
    return GL.FRAMEBUFFER_COMPLETE;
  }

  // ---- state ----

  enable(cap: number): void {
    this.#enabled.add(cap);
  }
  disable(cap: number): void {
    this.#enabled.delete(cap);
  }
  isEnabled(cap: number): boolean {
    return this.#enabled.has(cap);
  }

  viewport(x: number, y: number, w: number, h: number): void {
    this.#viewport = { x, y, w, h };
  }

  scissor(x: number, y: number, w: number, h: number): void {
    this.#scissor = { x, y, w, h };
  }

  clearColor(r: number, g: number, b: number, a: number): void {
    this.#clearColor = [r, g, b, a];
  }
  clearDepth(d: number): void {
    this.#clearDepth = Math.min(1, Math.max(0, d));
  }
  clearStencil(s: number): void {
    this.#clearStencil = s;
  }
  depthFunc(f: number): void {
    this.#depthFunc = f;
  }
  depthMask(m: boolean): void {
    this.#depthMask = m;
  }
  stencilFunc(func: number, ref: number, mask: number): void {
    this.#stencilFunc = func;
    this.#stencilRef = Math.max(0, Math.min(255, Math.floor(ref)));
    this.#stencilValueMask = mask & 0xff;
  }
  stencilFuncSeparate(_face: number, func: number, ref: number, mask: number): void {
    this.stencilFunc(func, ref, mask);
  }
  stencilMask(mask: number): void {
    this.#stencilWriteMask = mask & 0xff;
  }
  stencilMaskSeparate(_face: number, mask: number): void {
    this.stencilMask(mask);
  }
  stencilOp(fail: number, zfail: number, zpass: number): void {
    this.#stencilFail = fail;
    this.#stencilZFail = zfail;
    this.#stencilZPass = zpass;
  }
  stencilOpSeparate(_face: number, fail: number, zfail: number, zpass: number): void {
    this.stencilOp(fail, zfail, zpass);
  }
  colorMask(r: boolean, g: boolean, b: boolean, a: boolean): void {
    this.#colorMask = [r, g, b, a];
  }
  blendFunc(s: number, d: number): void {
    this.#blendSrc = s;
    this.#blendDst = d;
    this.#blendSrcA = s;
    this.#blendDstA = d;
  }
  blendFuncSeparate(srgb: number, drgb: number, sa: number, da: number): void {
    this.#blendSrc = srgb;
    this.#blendDst = drgb;
    this.#blendSrcA = sa;
    this.#blendDstA = da;
  }
  blendEquation(eq: number): void {
    this.#blendEqRgb = eq;
    this.#blendEqA = eq;
  }
  blendColor(r: number, g: number, b: number, a: number): void {
    this.#blendColor = [r, g, b, a];
  }
  frontFace(f: number): void {
    this.#frontFace = f;
  }
  cullFace(f: number): void {
    this.#cullFace = f;
  }
  lineWidth(w: number): void {
    if (!Number.isFinite(w) || w <= 0) {
      this.#setError(GL.INVALID_VALUE);
      return;
    }
    this.#lineWidth = Math.min(8, Math.max(1, w));
  }
  polygonOffset(_f: number, _u: number): void {
    // boundary.
  }
  hint(_t: number, _h: number): void {}

  clear(mask: number): void {
    const { color, depth, stencil, w, h } = this.#target();
    if ((mask & GL.COLOR_BUFFER_BIT) !== 0) {
      const [r, g, b, a] = this.#clearColor as [number, number, number, number];
      for (let i = 0; i < w * h; i += 1) {
        color[i * 4] = Math.round(r * 255);
        color[i * 4 + 1] = Math.round(g * 255);
        color[i * 4 + 2] = Math.round(b * 255);
        color[i * 4 + 3] = Math.round(a * 255);
      }
    }
    if ((mask & GL.DEPTH_BUFFER_BIT) !== 0) depth.fill(this.#clearDepth);
    if ((mask & GL.STENCIL_BUFFER_BIT) !== 0) stencil.fill(this.#clearStencil & 0xff);
    this.#needsClearAfterPresent = false;
  }

  #target(): { color: Uint8ClampedArray; depth: Float32Array; stencil: Uint8Array; w: number; h: number } {
    if (this.#boundFbo !== null && this.#fboColor !== null) {
      return {
        color: this.#fboColor,
        depth: this.#fboDepth ?? new Float32Array(this.#fboW * this.#fboH).fill(1),
        stencil: this.#fboStencil ?? new Uint8Array(this.#fboW * this.#fboH),
        w: this.#fboW,
        h: this.#fboH,
      };
    }
    return { color: this.#color, depth: this.#depth, stencil: this.#stencil, w: this.#w, h: this.#h };
  }

  getParameter(pname: number): unknown {
    switch (pname) {
      case GL.VIEWPORT: return [this.#viewport.x, this.#viewport.y, this.#viewport.w, this.#viewport.h];
      case GL.SCISSOR_BOX: return [this.#scissor.x, this.#scissor.y, this.#scissor.w, this.#scissor.h];
      case GL.COLOR_CLEAR_VALUE: return [...this.#clearColor];
      case GL.DEPTH_CLEAR_VALUE: return this.#clearDepth;
      case GL.STENCIL_CLEAR_VALUE: return this.#clearStencil;
      case GL.STENCIL_FUNC:
      case GL.STENCIL_BACK_FUNC: return this.#stencilFunc;
      case GL.STENCIL_REF:
      case GL.STENCIL_BACK_REF: return this.#stencilRef;
      case GL.STENCIL_VALUE_MASK:
      case GL.STENCIL_BACK_VALUE_MASK: return this.#stencilValueMask;
      case GL.STENCIL_WRITEMASK:
      case GL.STENCIL_BACK_WRITEMASK: return this.#stencilWriteMask;
      case GL.STENCIL_FAIL:
      case GL.STENCIL_BACK_FAIL: return this.#stencilFail;
      case GL.STENCIL_PASS_DEPTH_FAIL:
      case GL.STENCIL_BACK_PASS_DEPTH_FAIL: return this.#stencilZFail;
      case GL.STENCIL_PASS_DEPTH_PASS:
      case GL.STENCIL_BACK_PASS_DEPTH_PASS: return this.#stencilZPass;
      case GL.STENCIL_BITS: return 8;
      case GL.MAX_TEXTURE_SIZE: return 4096;
      case GL.MAX_VIEWPORT_DIMS: return [4096, 4096];
      case GL.MAX_VERTEX_ATTRIBS: return this.#attribs.length;
      case GL.MAX_TEXTURE_IMAGE_UNITS: return this.#textureUnits;
      case GL.MAX_VERTEX_TEXTURE_IMAGE_UNITS: return 0;
      case GL.MAX_COMBINED_TEXTURE_IMAGE_UNITS: return this.#textureUnits;
      case GL.ALIASED_POINT_SIZE_RANGE: return [1, 64];
      case GL.ALIASED_LINE_WIDTH_RANGE: return [1, 8];
      case GL.VENDOR: return "browser-engine-shia";
      case GL.RENDERER: return "software-gl (SwiftShader-style)";
      case 0x9245: return "browser-engine-shia"; // UNMASKED_VENDOR_WEBGL
      case 0x9246: return "software-gl (SwiftShader-style)"; // UNMASKED_RENDERER_WEBGL
      case GL.VERSION: return "WebGL 1.0 (software)";
      case GL.SHADING_LANGUAGE_VERSION: return "WebGL GLSL ES 1.0 (subset)";
      case GL.ARRAY_BUFFER: return this.#arrayBuffer;
      case GL.ELEMENT_ARRAY_BUFFER: return this.#elementBuffer;
      case GL.TEXTURE_2D: return this.#boundTexture2D.get(this.#activeTexture) ?? null;
      case GL.FRAMEBUFFER: return this.#boundFbo;
      case GL.CULL_FACE: return this.#enabled.has(GL.CULL_FACE);
      case GL.BLEND: return this.#enabled.has(GL.BLEND);
      case GL.DEPTH_TEST: return this.#enabled.has(GL.DEPTH_TEST);
      case GL.SCISSOR_TEST: return this.#enabled.has(GL.SCISSOR_TEST);
      case GL.STENCIL_TEST: return this.#enabled.has(GL.STENCIL_TEST);
      case GL.DITHER: return this.#enabled.has(GL.DITHER);
      default: return null;
    }
  }

  getSupportedExtensions(): string[] {
    return [
      "OES_element_index_uint",
      "WEBGL_compressed_texture_s3tc",
      "WEBGL_debug_renderer_info",
      "WEBGL_lose_context",
    ];
  }

  getExtension(name: string): object | null {
    switch (name.toLowerCase()) {
      case "oes_element_index_uint":
        return {}; // UNSIGNED_INT indices are implemented in drawElements.
      case "webgl_compressed_texture_s3tc":
        return {
          COMPRESSED_RGB_S3TC_DXT1_EXT: S3TC_RGB_DXT1,
          COMPRESSED_RGBA_S3TC_DXT1_EXT: S3TC_RGBA_DXT1,
          COMPRESSED_RGBA_S3TC_DXT3_EXT: S3TC_RGBA_DXT3,
          COMPRESSED_RGBA_S3TC_DXT5_EXT: S3TC_RGBA_DXT5,
        };
      case "webgl_debug_renderer_info":
        return { UNMASKED_VENDOR_WEBGL: 0x9245, UNMASKED_RENDERER_WEBGL: 0x9246 };
      case "webgl_lose_context":
        return {
          loseContext: (): void => this.loseContext(),
          restoreContext: (): void => this.restoreContext(),
        };
      default:
        return null;
    }
  }

  /** `WEBGL_lose_context.loseContext()` — drops the drawing buffer/state. */
  loseContext(): void {
    this.#contextLost = true;
    this.#color.fill(0);
    this.#errors.length = 0;
  }

  /** `WEBGL_lose_context.restoreContext()` — clears the lost flag; resources
   *  stay logically lost (the caller must recreate them, per WebGL). */
  restoreContext(): void {
    this.#contextLost = false;
  }

  isContextLost(): boolean {
    return this.#contextLost;
  }

  // ---- drawing ----

  drawArrays(mode: number, first: number, count: number): void {
    this.#draw(mode, (i) => first + i, count);
  }

  drawElements(mode: number, count: number, type: number, offset: number): void {
    const eb = this.#elementBuffer;
    if (eb === null) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    const read = (i: number): number => {
      const at = offset + i;
      if (type === GL.UNSIGNED_BYTE) return eb.data[at] ?? 0;
      if (type === GL.UNSIGNED_SHORT) return ((eb.data[at * 2] ?? 0) | ((eb.data[at * 2 + 1] ?? 0) << 8)) >>> 0;
      if (type === GL.UNSIGNED_INT) {
        return (((eb.data[at * 4] ?? 0) | ((eb.data[at * 4 + 1] ?? 0) << 8) |
          ((eb.data[at * 4 + 2] ?? 0) << 16) | ((eb.data[at * 4 + 3] ?? 0) << 24)) >>> 0);
      }
      this.#setError(GL.INVALID_ENUM);
      return 0;
    };
    this.#draw(mode, read, count);
  }

  #draw(mode: number, indexOf: (i: number) => number, count: number): void {
    if (this.#contextLost) return;
    if (this.#needsClearAfterPresent && !this.#attrs.preserveDrawingBuffer) {
      this.clear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
    }
    const p = this.#program;
    const vsProgram = p?.vs?.compiled;
    const fsProgramEarly = p?.fs?.compiled;
    if (p === null || vsProgram == null || fsProgramEarly == null) {
      this.#setError(GL.INVALID_OPERATION);
      return;
    }
    const { w, h } = this.#target();

    // ---- 1. vertex shading ----
    interface Vtx {
      clip: number[]; // x,y,z,w
      varyings: Map<string, GLValue>;
      pointSize: number;
    }
    const vtxCache = new Map<number, Vtx>();
    const uniforms = this.#uniformValues.get(p.id) ?? new Map<number, GLValue>();
    const vsStructs = new Map(vsProgram.structs.map((d) => [d.name, d]));
    const fsStructs = new Map(fsProgramEarly.structs.map((d) => [d.name, d]));
    const vertexOf = (idx: number): Vtx => {
      const hit = vtxCache.get(idx);
      if (hit !== undefined) return hit;
      const varyings = new Map<string, GLValue>();
      let clip = [0, 0, 0, 1];
      let pointSize = 1;
      const env: ShaderEnv = {
        read: (name) => {
          if (name === "gl_Position") return clip;
          if (name === "gl_PointSize") return pointSize;
          if (name === "gl_FragCoord") return [0, 0, 0, 1];
          const g = vsProgram.globals.find((x) => x.name === name);
          if (g === undefined) return undefined;
          if (g.qualifier === "attribute") return this.#readAttrib(idx, p, name);
          if (g.qualifier === "uniform") {
            const def = vsStructs.get(g.type);
            if (def !== undefined) {
              return readStructUniform(def, `${name}.`, vsStructs, uniforms, p.uniforms);
            }
            return uniforms.get(p.uniforms.get(name) ?? -1);
          }
          if (g.qualifier === "varying") return varyings.get(name) ?? 0;
          return undefined;
        },
        write: (name, v) => {
          if (name === "gl_Position") {
            clip = Array.isArray(v) ? (v as number[]).slice(0, 4) : clip;
            return;
          }
          if (name === "gl_PointSize") {
            if (typeof v === "number" && Number.isFinite(v)) {
              pointSize = Math.min(64, Math.max(1, v));
            }
            return;
          }
          const g = vsProgram.globals.find((x) => x.name === name);
          if (g !== undefined && g.qualifier === "varying") varyings.set(name, v);
        },
        sample: () => [0, 0, 0, 1], // vertex texture fetch: boundary (units=0).
      };
      try {
        new GlslRunner(vsProgram, env).run("main");
      } catch {
        // shader fault → vertex is degenerate; flagged via getError.
        this.#setError(GL.INVALID_OPERATION);
      }
      const vtx: Vtx = { clip, varyings, pointSize };
      vtxCache.set(idx, vtx);
      return vtx;
    };

    // ---- 2. clip → screen ----
    const vp = this.#viewport;
    const ndcToScreen = (v: Vtx): { x: number; y: number; z: number; w: number } => {
      const [cx, cy, cz, cw] = v.clip as [number, number, number, number];
      const iw = cw !== 0 ? 1 / cw : 0;
      const nx = cx * iw;
      const ny = cy * iw;
      const nz = cz * iw;
      // GL viewport y is bottom-up; framebuffer rows are top-down → flip.
      return {
        x: vp.x + ((nx + 1) / 2) * vp.w,
        y: h - (vp.y + ((ny + 1) / 2) * vp.h),
        z: (nz + 1) / 2,
        w: iw,
      };
    };

    // ---- 3. fragment env ----
    const fsProgram = fsProgramEarly;
    const fsGlobals = fsProgram.globals;
    const texUnit = (sampler: GLValue): GLTexture | null => {
      if (typeof sampler === "object" && sampler !== null && "sampler" in sampler) {
        return this.#boundTexture2D.get((sampler).sampler) ?? null;
      }
      return null;
    };
    let currentLod = 0;
    let currentGradients = new Map<string, { dx: number[]; dy: number[] }>();
    const isMipFilter = (t: GLTexture): boolean =>
      t.minFilter === GL.NEAREST_MIPMAP_NEAREST ||
      t.minFilter === GL.LINEAR_MIPMAP_NEAREST ||
      t.minFilter === GL.NEAREST_MIPMAP_LINEAR ||
      t.minFilter === GL.LINEAR_MIPMAP_LINEAR;
    const wrapCoord = (x: number, m: number): number => {
      if (m === GL.REPEAT) return x - Math.floor(x);
      if (m === GL.MIRRORED_REPEAT) {
        const f = x - Math.floor(x);
        return Math.floor(x) % 2 === 0 ? f : 1 - f;
      }
      return Math.min(Math.max(x, 0), 1); // CLAMP_TO_EDGE
    };
    const sampleLevel = (
      levelTex: { width: number; height: number; pixels: Uint8ClampedArray },
      u: number,
      v: number,
      linear: boolean,
    ): number[] => {
      const fetch = (px: number, py: number): number[] => {
        const cx = Math.min(Math.max(px, 0), levelTex.width - 1);
        const cy = Math.min(Math.max(py, 0), levelTex.height - 1);
        const o = (cy * levelTex.width + cx) * 4;
        return [
          (levelTex.pixels[o] ?? 0) / 255,
          (levelTex.pixels[o + 1] ?? 0) / 255,
          (levelTex.pixels[o + 2] ?? 0) / 255,
          (levelTex.pixels[o + 3] ?? 255) / 255,
        ];
      };
      const tx = u * levelTex.width - 0.5;
      const ty = v * levelTex.height - 0.5;
      if (!linear) return fetch(Math.round(tx), Math.round(ty));
      const x0 = Math.floor(tx);
      const y0 = Math.floor(ty);
      const fx = tx - x0;
      const fy = ty - y0;
      const c00 = fetch(x0, y0);
      const c10 = fetch(x0 + 1, y0);
      const c01 = fetch(x0, y0 + 1);
      const c11 = fetch(x0 + 1, y0 + 1);
      return [0, 1, 2, 3].map((i) =>
        (c00[i] ?? 0) * (1 - fx) * (1 - fy) + (c10[i] ?? 0) * fx * (1 - fy) +
        (c01[i] ?? 0) * (1 - fx) * fy + (c11[i] ?? 0) * fx * fy,
      );
    };
    /** GL cube-map face selection from a direction vector. */
    const cubeFace = (x: number, y: number, z: number): { face: number; u: number; v: number } => {
      const ax = Math.abs(x);
      const ay = Math.abs(y);
      const az = Math.abs(z);
      let face: number;
      let sc: number;
      let tc: number;
      if (ax >= ay && ax >= az) {
        if (x > 0) { face = 0; sc = -z / ax; tc = -y / ax; }
        else { face = 1; sc = z / ax; tc = -y / ax; }
      } else if (ay >= az) {
        if (y > 0) { face = 2; sc = x / ay; tc = z / ay; }
        else { face = 3; sc = x / ay; tc = -z / ay; }
      } else if (z > 0) {
        face = 4; sc = x / az; tc = -y / az;
      } else {
        face = 5; sc = -x / az; tc = -y / az;
      }
      return { face, u: (sc + 1) / 2, v: (tc + 1) / 2 };
    };
    const sampleCube = (t: GLTexture, uv: number[]): number[] => {
      const facePixels = t.faces?.[cubeFace(uv[0] ?? 0, uv[1] ?? 0, uv[2] ?? 1).face];
      if (facePixels === undefined) return [0, 0, 0, 1];
      const sel = cubeFace(uv[0] ?? 0, uv[1] ?? 0, uv[2] ?? 1);
      const chain = t.faceMips?.[sel.face];
      const level = isMipFilter(t) && chain !== undefined
        ? Math.min(chain.length - 1, Math.max(0, Math.round(currentLod)))
        : 0;
      const levelTex = chain?.[level] ?? { width: t.width, height: t.height, pixels: facePixels };
      const linear = level > 0
        ? (t.minFilter === GL.LINEAR_MIPMAP_NEAREST || t.minFilter === GL.LINEAR_MIPMAP_LINEAR)
        : t.magFilter === GL.LINEAR;
      return sampleLevel(levelTex, sel.u, sel.v, linear);
    };
    const sampleTex = (sampler: GLValue, uv: number[]): number[] => {
      const t = texUnit(sampler);
      if (t === null) return [0, 0, 0, 1];
      if (t.target === GL.TEXTURE_CUBE_MAP) return sampleCube(t, uv);
      if (t.width === 0) return [0, 0, 0, 1];
      const level = isMipFilter(t) && t.mips !== undefined
        ? Math.min(t.mips.length - 1, Math.max(0, Math.round(currentLod)))
        : 0;
      const levelTex = t.mips?.[level] ?? { width: t.width, height: t.height, pixels: t.pixels };
      const u = wrapCoord(uv[0] ?? 0, t.wrapS);
      const v = wrapCoord(uv[1] ?? 0, t.wrapT);
      const linear = level > 0
        ? (t.minFilter === GL.LINEAR_MIPMAP_NEAREST || t.minFilter === GL.LINEAR_MIPMAP_LINEAR)
        : t.magFilter === GL.LINEAR;
      return sampleLevel(levelTex, u, v, linear);
    };
    const { color, depth, stencil } = this.#target();
    const varyDefaults = fsGlobals.filter((g) => g.qualifier === "varying");
    const emitFragment = (
      sx: number,
      sy: number,
      z: number,
      lerp: (name: string) => GLValue,
      coverage = 1,
    ): void => {
      let frag: GLValue = [0, 0, 0, 0];
      const env: ShaderEnv = {
        read: (name) => {
          if (name === "gl_FragColor") return frag;
          if (name === "gl_FragCoord") return [sx, sy, z, 1];
          const g = fsGlobals.find((x) => x.name === name);
          if (g === undefined) return undefined;
          if (g.qualifier === "uniform") {
            const def = fsStructs.get(g.type);
            if (def !== undefined) {
              return readStructUniform(def, `${name}.`, fsStructs, uniforms, p.uniforms);
            }
            return uniforms.get(p.uniforms.get(name) ?? -1);
          }
          if (g.qualifier === "varying") return lerp(name);
          return undefined;
        },
        write: (name, v) => {
          if (name === "gl_FragColor") frag = v;
        },
        sample: sampleTex,
        deriv: (value, axis) => {
          for (const [name, grad] of currentGradients) {
            const cur = lerp(name);
            if (Array.isArray(cur) && Array.isArray(value)) {
              if (cur.length === value.length && cur.every((v, i) => v === value[i])) {
                return axis === "x" ? grad.dx.slice() : grad.dy.slice();
              }
            } else if (Array.isArray(cur) && typeof value === "number") {
              // A scalar swizzle (`vUv.x`): pick the matching component.
              for (let k = 0; k < cur.length; k += 1) {
                if (cur[k] === value) return (axis === "x" ? grad.dx[k] : grad.dy[k]) ?? 0;
              }
            } else if (cur === value) {
              return (axis === "x" ? grad.dx[0] : grad.dy[0]) ?? 0;
            }
          }
          return Array.isArray(value) ? value.map(() => 0) : 0;
        },
        derivVar: (name, swizzle, axis) => {
          const grad = currentGradients.get(name);
          if (grad === undefined) {
            return swizzle !== null && swizzle.length > 1
              ? new Array(swizzle.length).fill(0)
              : 0;
          }
          const vec = axis === "x" ? grad.dx : grad.dy;
          if (swizzle === null) return vec.slice();
          const idx = (ch: string): number => {
            const xyzw = "xyzw".indexOf(ch);
            if (xyzw >= 0) return xyzw;
            const rgba = "rgba".indexOf(ch);
            return rgba >= 0 ? rgba : -1;
          };
          const out = [...swizzle].map((ch) => vec[idx(ch)] ?? 0);
          return out.length === 1 ? out[0]! : out;
        },
      };
      try {
        new GlslRunner(fsProgram, env).run("main");
      } catch (e) {
        if (e instanceof DiscardSignal) return;
        this.#setError(GL.INVALID_OPERATION);
        return;
      }
      this.#writePixel(Math.floor(sx), Math.floor(sy), z, frag, color, depth, stencil, coverage, w, h);
    };

    // ---- 4. primitives ----
    const scissorOn = this.#enabled.has(GL.SCISSOR_TEST);
    const inScissor = (x: number, y: number): boolean => {
      if (!scissorOn) return true;
      const gy = h - y - 1; // scissor rect is bottom-up
      return x >= this.#scissor.x && x < this.#scissor.x + this.#scissor.w &&
        gy >= this.#scissor.y && gy < this.#scissor.y + this.#scissor.h;
    };
    void inScissor;

    const triangleAt = (a: Vtx, b: Vtx, c: Vtx): void => {
      const A = ndcToScreen(a);
      const B = ndcToScreen(b);
      const C = ndcToScreen(c);
      // Culling: signed area vs frontFace.
      const area = (B.x - A.x) * (C.y - A.y) - (C.x - A.x) * (B.y - A.y);
      const ccw = area < 0; // screen-space y flipped
      const front = this.#frontFace === GL.CCW ? !ccw : ccw;
      if (this.#enabled.has(GL.CULL_FACE)) {
        const mode = this.#cullFace;
        if (mode === GL.FRONT_AND_BACK) return;
        if (mode === GL.FRONT && front) return;
        if (mode === GL.BACK && !front) return;
      }
      const minX = Math.max(0, Math.floor(Math.min(A.x, B.x, C.x)));
      const maxX = Math.min(w - 1, Math.ceil(Math.max(A.x, B.x, C.x)));
      const minY = Math.max(0, Math.floor(Math.min(A.y, B.y, C.y)));
      const maxY = Math.min(h - 1, Math.ceil(Math.max(A.y, B.y, C.y)));
      const den = (B.x - A.x) * (C.y - A.y) - (C.x - A.x) * (B.y - A.y);
      if (den === 0) return;
      // Screen-space LOD for mipmapped samplers: take the largest UV gradient
      // across the triangle's vec2 varyings (the software rasterizer's
      // derivative approximation; other varying shapes are ignored).
      currentLod = 0;
      currentGradients = new Map();
      const mipTextures = [...this.#boundTexture2D.values()].filter(
        (tex): tex is GLTexture => tex !== null && tex.mips !== undefined && tex.mips.length > 1,
      );
      {
        let lod = 0;
        for (const name of new Set([...a.varyings.keys(), ...b.varyings.keys(), ...c.varyings.keys()])) {
          const va = a.varyings.get(name);
          const vb = b.varyings.get(name);
          const vc = c.varyings.get(name);
          if (!Array.isArray(va) || !Array.isArray(vb) || !Array.isArray(vc)) continue;
          const fa = va as number[];
          const fb = vb as number[];
          const fc = vc as number[];
          const n = Math.min(fa.length, fb.length, fc.length);
          if (n === 0) continue;
          const dx = new Array<number>(n).fill(0);
          const dy = new Array<number>(n).fill(0);
          for (let k = 0; k < n; k += 1) {
            dx[k] = ((fb[k]! - fa[k]!) * (C.y - A.y) - (fc[k]! - fa[k]!) * (B.y - A.y)) / den;
            // GL window y is bottom-up; our screen y is top-down → negate.
            dy[k] = -((fc[k]! - fa[k]!) * (B.x - A.x) - (fb[k]! - fa[k]!) * (C.x - A.x)) / den;
          }
          currentGradients.set(name, { dx, dy });
          if (n < 2) continue;
          for (const tex of mipTextures) {
            const lx = Math.hypot(dx[0]! * tex.width, dx[1]! * tex.height);
            const ly = Math.hypot(dy[0]! * tex.width, dy[1]! * tex.height);
            lod = Math.max(lod, Math.log2(Math.max(1e-6, lx, ly)));
          }
        }
        currentLod = Math.max(0, lod);
      }
      for (let py = minY; py <= maxY; py += 1) {
        for (let px = minX; px <= maxX; px += 1) {
          let l0: number;
          let l1: number;
          let l2: number;
          let coverage = 1;
          if (this.antialias) {
            // 4× coverage samples; shade with the average covered barycentric.
            let n = 0;
            let s0 = 0;
            let s1 = 0;
            let s2 = 0;
            for (const [ox, oy] of [[0.25, 0.25], [0.75, 0.25], [0.25, 0.75], [0.75, 0.75]] as const) {
              const sx = px + ox;
              const sy = py + oy;
              const a = ((B.x - sx) * (C.y - sy) - (C.x - sx) * (B.y - sy)) / den;
              const b = ((C.x - sx) * (A.y - sy) - (A.x - sx) * (C.y - sy)) / den;
              const c = 1 - a - b;
              if (a < 0 || b < 0 || c < 0) continue;
              n += 1;
              s0 += a;
              s1 += b;
              s2 += c;
            }
            if (n === 0) continue;
            l0 = s0 / n;
            l1 = s1 / n;
            l2 = s2 / n;
            coverage = n / 4;
          } else {
            const cx = px + 0.5;
            const cy = py + 0.5;
            l0 = ((B.x - cx) * (C.y - cy) - (C.x - cx) * (B.y - cy)) / den;
            l1 = ((C.x - cx) * (A.y - cy) - (A.x - cx) * (C.y - cy)) / den;
            l2 = 1 - l0 - l1;
            if (l0 < 0 || l1 < 0 || l2 < 0) continue;
          }
          // Perspective-correct: λ/w weights.
          const iwSum = l0 * A.w + l1 * B.w + l2 * C.w;
          const iw = iwSum !== 0 ? 1 / iwSum : 0;
          const z = (l0 * A.z + l1 * B.z + l2 * C.z) / (iwSum !== 0 ? iwSum : 1);
          const lerp = (name: string): GLValue => {
            const va = a.varyings.get(name);
            const vb = b.varyings.get(name);
            const vc = c.varyings.get(name);
            const def = varyDefaults.find((g) => g.name === name);
            if (va === undefined || vb === undefined || vc === undefined) {
              return def !== undefined ? this.#zeroValueForType(def.type) : 0;
            }
            const wa = l0 * A.w * iw;
            const wb = l1 * B.w * iw;
            const wc = l2 * C.w * iw;
            const blend = (x: GLValue): GLValue => {
              if (Array.isArray(x) && typeof (x as number[])[0] === "number") {
                const n = (x as number[]).length;
                const out = new Array<number>(n).fill(0);
                for (let i = 0; i < n; i += 1) {
                  out[i] = wa * ((va as number[])[i] ?? 0) + wb * ((vb as number[])[i] ?? 0) + wc * ((vc as number[])[i] ?? 0);
                }
                return out;
              }
              if (typeof x === "number") return wa * (va as number) + wb * (vb as number) + wc * (vc as number);
              return x; // samplers/bvecs interpolate flat — take A's.
            };
            return blend(va);
          };
          emitFragment(px + 0.5, py + 0.5, z, lerp, coverage);
        }
      }
    };

    const pointAt = (v: Vtx): void => {
      currentLod = 0;
      currentGradients = new Map();
      const s = ndcToScreen(v);
      const lerp = (name: string): GLValue => v.varyings.get(name) ?? 0;
      const size = Math.max(1, Math.round(v.pointSize));
      const half = Math.floor(size / 2);
      // Square points (WebGL's aliased point sprite is a square).
      for (let dy = -half; dy < size - half; dy += 1) {
        for (let dx = -half; dx < size - half; dx += 1) {
          emitFragment(s.x + dx, s.y + dy, s.z, lerp);
        }
      }
    };

    const lineAt = (a: Vtx, b: Vtx): void => {
      currentLod = 0;
      currentGradients = new Map();
      const A = ndcToScreen(a);
      const B = ndcToScreen(b);
      const lw = Math.max(1, Math.round(this.#lineWidth));
      const half = Math.floor(lw / 2);
      const steps = Math.max(1, Math.ceil(Math.max(Math.abs(B.x - A.x), Math.abs(B.y - A.y)) * 2));
      for (let i = 0; i <= steps; i += 1) {
        const t = i / steps;
        const iw = (1 - t) * A.w + t * B.w;
        const x = A.x + (B.x - A.x) * t;
        const y = A.y + (B.y - A.y) * t;
        const z = (A.z + (B.z - A.z) * t);
        const lerp = (name: string): GLValue => {
          const va = a.varyings.get(name);
          const vb = b.varyings.get(name);
          if (typeof va === "number" && typeof vb === "number") return (va * (1 - t) + vb * t);
          if (Array.isArray(va) && Array.isArray(vb)) {
            return (va as number[]).map((x1, k) => x1 * (1 - t) + ((vb as number[])[k] ?? 0) * t);
          }
          return va ?? 0;
        };
        void iw;
        // Square brush along the centreline — a documented approximation of
        // GL's wide aliased lines (no joins/caps).
        for (let dy = -half; dy < lw - half; dy += 1) {
          for (let dx = -half; dx < lw - half; dx += 1) {
            emitFragment(x + dx, y + dy, z, lerp);
          }
        }
      }
    };

    switch (mode) {
      case GL.POINTS:
        for (let i = 0; i < count; i += 1) pointAt(vertexOf(indexOf(i)));
        break;      case GL.LINES:
        for (let i = 0; i + 1 < count; i += 2) lineAt(vertexOf(indexOf(i)), vertexOf(indexOf(i + 1)));
        break;
      case GL.LINE_STRIP:
        for (let i = 0; i + 1 < count; i += 1) lineAt(vertexOf(indexOf(i)), vertexOf(indexOf(i + 1)));
        break;
      case GL.LINE_LOOP:
        for (let i = 0; i + 1 < count; i += 1) lineAt(vertexOf(indexOf(i)), vertexOf(indexOf(i + 1)));
        if (count > 2) lineAt(vertexOf(indexOf(count - 1)), vertexOf(indexOf(0)));
        break;
      case GL.TRIANGLES:
        for (let i = 0; i + 2 < count; i += 3) {
          triangleAt(vertexOf(indexOf(i)), vertexOf(indexOf(i + 1)), vertexOf(indexOf(i + 2)));
        }
        break;
      case GL.TRIANGLE_STRIP:
        for (let i = 0; i + 2 < count; i += 1) {
          const a = vertexOf(indexOf(i));
          const b = vertexOf(indexOf(i + 1));
          const c = vertexOf(indexOf(i + 2));
          // alternate winding keeps strips consistent
          if (i % 2 === 0) triangleAt(a, b, c); else triangleAt(b, a, c);
        }
        break;
      case GL.TRIANGLE_FAN:
        for (let i = 1; i + 1 < count; i += 1) {
          triangleAt(vertexOf(indexOf(0)), vertexOf(indexOf(i)), vertexOf(indexOf(i + 1)));
        }
        break;
      default:
        this.#setError(GL.INVALID_ENUM);
    }
  }

  #zeroValueForType(t: string): GLValue {
    if (t.startsWith("vec") || t.startsWith("ivec")) return new Array<number>(Number(t.slice(3))).fill(0);
    if (t.startsWith("bvec")) return { b: new Array<boolean>(Number(t.slice(4))).fill(false) };
    if (t.startsWith("mat")) return { m: new Array<number>(Number(t.slice(3)) ** 2).fill(0), dim: Number(t.slice(3)) };
    if (t === "bool") return false;
    return 0;
  }

  #readAttrib(vertexIndex: number, p: GLProgram, name: string): GLValue {
    const loc = p.attribs.get(name);
    if (loc === undefined) return 0;
    const a = this.#attribs[loc];
    if (a === undefined) return 0;
    if (!a.enabled) return [...a.value];
    const buf = a.buffer;
    if (buf === null || buf.data.length === 0) return [...a.value];
    const bytesPerComp = TYPE_BYTES[a.type] ?? 4;
    const stride = a.stride > 0 ? a.stride : a.size * bytesPerComp;
    const base = a.offset + vertexIndex * stride;
    const dv = new DataView(buf.data.buffer, buf.data.byteOffset, buf.data.byteLength);
    const out: number[] = [];
    for (let i = 0; i < a.size; i += 1) {
      const at = base + i * bytesPerComp;
      if (at + bytesPerComp > buf.data.length) {
        out.push(0);
        continue;
      }
      let v: number;
      switch (a.type) {
        case GL.BYTE: v = dv.getInt8(at); break;
        case GL.UNSIGNED_BYTE: v = dv.getUint8(at); break;
        case GL.SHORT: v = dv.getInt16(at, true); break;
        case GL.UNSIGNED_SHORT: v = dv.getUint16(at, true); break;
        case GL.INT: v = dv.getInt32(at, true); break;
        case GL.UNSIGNED_INT: v = dv.getUint32(at, true); break;
        default: v = dv.getFloat32(at, true); break;
      }
      if (a.normalized && a.type !== GL.FLOAT) {
        const maxPos = a.type === GL.UNSIGNED_BYTE ? 255 : a.type === GL.UNSIGNED_SHORT ? 65535 : a.type === GL.UNSIGNED_INT ? 4294967295 : 127;
        v = a.type === GL.UNSIGNED_BYTE || a.type === GL.UNSIGNED_SHORT || a.type === GL.UNSIGNED_INT
          ? v / maxPos
          : Math.max(-1, v / maxPos);
      }
      out.push(v);
    }
    while (out.length < 4) out.push(out.length === 3 ? 1 : 0);
    return out;
  }

  #writePixel(
    x: number,
    y: number,
    z: number,
    frag: GLValue,
    color: Uint8ClampedArray,
    depth: Float32Array,
    stencil: Uint8Array,
    coverage: number,
    w: number,
    h: number,
  ): void {
    if (x < 0 || y < 0 || x >= w || y >= h) return;
    const sc = this.#enabled.has(GL.SCISSOR_TEST) ? this.#scissor : null;
    if (sc !== null) {
      const gy = h - y - 1;
      if (x < sc.x || x >= sc.x + sc.w || gy < sc.y || gy >= sc.y + sc.h) return;
    }
    const i = y * w + x;
    const stencilOn = this.#enabled.has(GL.STENCIL_TEST);
    const ref = this.#stencilRef & this.#stencilValueMask;
    if (stencilOn) {
      const stored = (stencil[i] ?? 0) & this.#stencilValueMask;
      if (!this.#stencilPass(this.#stencilFunc, ref, stored)) {
        this.#applyStencilOp(i, stencil, this.#stencilFail, ref);
        return;
      }
    }
    // depth
    if (this.#enabled.has(GL.DEPTH_TEST)) {
      const pass = this.#depthTest(z, depth[i] ?? 1);
      if (!pass) {
        if (stencilOn) this.#applyStencilOp(i, stencil, this.#stencilZFail, ref);
        return;
      }
      if (this.#depthMask) depth[i] = Math.min(1, Math.max(0, z));
    }
    if (stencilOn) this.#applyStencilOp(i, stencil, this.#stencilZPass, ref);
    // fragment color (vec4 0..1)
    let rgba = [0, 0, 0, 0];
    if (Array.isArray(frag)) {
      const v = frag as number[];
      rgba = [v[0] ?? 0, v[1] ?? 0, v[2] ?? 0, v[3] ?? 1];
    } else if (typeof frag === "number") {
      rgba = [frag, frag, frag, 1];
    }
    // premultiplied? GLSL writes straight alpha; store straight.
    const src = rgba.map((c) => Math.min(1, Math.max(0, c)));
    const cov = Math.min(1, Math.max(0, coverage));
    if (cov < 1) {
      // Multisample resolve: blend the covered fraction over the existing
      // pixel even when GL_BLEND is off (coverage is rasterizer state).
      const out = [0, 1, 2, 3].map((k) => {
        const dst = (color[i * 4 + k] ?? 0) / 255;
        return (src[k] ?? 0) * cov + dst * (1 - cov);
      });
      const cm = this.#colorMask;
      if (cm[0] === true) color[i * 4] = Math.round((out[0] ?? 0) * 255);
      if (cm[1] === true) color[i * 4 + 1] = Math.round((out[1] ?? 0) * 255);
      if (cm[2] === true) color[i * 4 + 2] = Math.round((out[2] ?? 0) * 255);
      if (cm[3] === true) color[i * 4 + 3] = Math.round((out[3] ?? 0) * 255);
      return;
    }
    if (this.#enabled.has(GL.BLEND)) {
      const dstR = (color[i * 4] ?? 0) / 255;
      const dstG = (color[i * 4 + 1] ?? 0) / 255;
      const dstB = (color[i * 4 + 2] ?? 0) / 255;
      const dstA = (color[i * 4 + 3] ?? 0) / 255;
      const srcN = [src[0] ?? 0, src[1] ?? 0, src[2] ?? 0, src[3] ?? 0];
      const dstN = [dstR, dstG, dstB, dstA];
      const out = [0, 1, 2, 3].map((k) =>
        this.#blendChannel(
          srcN[k] ?? 0, dstN[k] ?? 0,
          k === 3 ? this.#blendSrcA : this.#blendSrc,
          k === 3 ? this.#blendDstA : this.#blendDst,
          k === 3 ? this.#blendEqA : this.#blendEqRgb,
          srcN, dstN,
        ),
      );
      const cm = this.#colorMask;
      if (cm[0] === true) color[i * 4] = Math.round((out[0] ?? 0) * 255);
      if (cm[1] === true) color[i * 4 + 1] = Math.round((out[1] ?? 0) * 255);
      if (cm[2] === true) color[i * 4 + 2] = Math.round((out[2] ?? 0) * 255);
      if (cm[3] === true) color[i * 4 + 3] = Math.round((out[3] ?? 0) * 255);
      return;
    }
    const cm = this.#colorMask;
    if (cm[0] === true) color[i * 4] = Math.round((src[0] ?? 0) * 255);
    if (cm[1] === true) color[i * 4 + 1] = Math.round((src[1] ?? 0) * 255);
    if (cm[2] === true) color[i * 4 + 2] = Math.round((src[2] ?? 0) * 255);
    if (cm[3] === true) color[i * 4 + 3] = Math.round((src[3] ?? 1) * 255);
  }

  #stencilPass(func: number, ref: number, stored: number): boolean {
    switch (func) {
      case GL.NEVER: return false;
      case GL.ALWAYS: return true;
      case GL.LESS: return ref < stored;
      case GL.LEQUAL: return ref <= stored;
      case GL.EQUAL: return ref === stored;
      case GL.NOTEQUAL: return ref !== stored;
      case GL.GREATER: return ref > stored;
      case GL.GEQUAL: return ref >= stored;
      default: return true;
    }
  }

  #applyStencilOp(i: number, stencil: Uint8Array, op: number, ref: number): void {
    const cur = stencil[i] ?? 0;
    let next: number;
    switch (op) {
      case GL.ZERO: next = 0; break;
      case GL.REPLACE: next = ref; break;
      case GL.INCR: next = Math.min(255, cur + 1); break;
      case GL.INCR_WRAP: next = (cur + 1) & 0xff; break;
      case GL.DECR: next = Math.max(0, cur - 1); break;
      case GL.DECR_WRAP: next = (cur + 255) & 0xff; break;
      case GL.INVERT: next = cur ^ 0xff; break;
      case GL.KEEP:
      default:
        return;
    }
    const mask = this.#stencilWriteMask;
    stencil[i] = ((cur & ~mask) | (next & mask)) & 0xff;
  }

  #depthTest(z: number, stored: number): boolean {
    switch (this.#depthFunc) {
      case GL.NEVER: return false;
      case GL.ALWAYS: return true;
      case GL.LESS: return z < stored;
      case GL.LEQUAL: return z <= stored;
      case GL.EQUAL: return z === stored;
      case GL.NOTEQUAL: return z !== stored;
      case GL.GREATER: return z > stored;
      case GL.GEQUAL: return z >= stored;
      default: return z < stored;
    }
  }

  #blendFactor(kind: number, src: readonly number[], dst: readonly number[], channel: number): number {
    const sA = src[3] ?? 0;
    const dA = dst[3] ?? 0;
    switch (kind) {
      case GL.ZERO: return 0;
      case GL.ONE: return 1;
      case GL.SRC_COLOR: return src[channel] ?? 0;
      case GL.ONE_MINUS_SRC_COLOR: return 1 - (src[channel] ?? 0);
      case GL.DST_COLOR: return dst[channel] ?? 0;
      case GL.ONE_MINUS_DST_COLOR: return 1 - (dst[channel] ?? 0);
      case GL.SRC_ALPHA: return sA;
      case GL.ONE_MINUS_SRC_ALPHA: return 1 - sA;
      case GL.DST_ALPHA: return dA;
      case GL.ONE_MINUS_DST_ALPHA: return 1 - dA;
      case GL.CONSTANT_COLOR: return this.#blendColor[channel] ?? 0;
      case GL.ONE_MINUS_CONSTANT_COLOR: return 1 - (this.#blendColor[channel] ?? 0);
      case GL.CONSTANT_ALPHA: return this.#blendColor[3] ?? 0;
      case GL.ONE_MINUS_CONSTANT_ALPHA: return 1 - (this.#blendColor[3] ?? 0);
      case GL.SRC_ALPHA_SATURATE: return channel === 3 ? 1 : Math.min(sA, 1 - dA);
      default: return 1;
    }
  }

  #blendChannel(s: number, d: number, sFactor: number, dFactor: number, eq: number, src: readonly number[], dst: readonly number[], channel = 0): number {
    const sf = this.#blendFactor(sFactor, src, dst, channel);
    const df = this.#blendFactor(dFactor, src, dst, channel);
    const a = s * sf;
    const b = d * df;
    switch (eq) {
      case GL.FUNC_SUBTRACT: return a - b;
      case GL.FUNC_REVERSE_SUBTRACT: return b - a;
      default: return a + b;
    }
  }

  // ---- read-back / present ----

  readPixels(x: number, y: number, w: number, h: number, format: number, type: number, out: Uint8Array | Uint8ClampedArray): void {
    if (format !== GL.RGBA || type !== GL.UNSIGNED_BYTE) {
      this.#setError(GL.INVALID_ENUM);
      return;
    }
    const { color, w: tw, h: th } = this.#target();
    for (let row = 0; row < h; row += 1) {
      for (let col = 0; col < w; col += 1) {
        // GL readPixels y is bottom-up — row 0 = bottom of the buffer.
        const sx = x + col;
        const sy = th - 1 - (y + row);
        const di = (row * w + col) * 4;
        if (sx < 0 || sy < 0 || sx >= tw || sy >= th) {
          out[di] = 0;
          out[di + 1] = 0;
          out[di + 2] = 0;
          out[di + 3] = 0;
          continue;
        }
        const si = (sy * tw + sx) * 4;
        out[di] = color[si] ?? 0;
        out[di + 1] = color[si + 1] ?? 0;
        out[di + 2] = color[si + 2] ?? 0;
        out[di + 3] = color[si + 3] ?? 0;
      }
    }
  }

  /** The drawing buffer as a DecodedImage for the canvas paint channel. */
  snapshot(): DecodedImage {
    const alpha = this.#attrs.alpha !== false;
    if (!alpha) {
      const c = new Uint8ClampedArray(this.#color);
      for (let i = 3; i < c.length; i += 4) c[i] = 255;
      this.#needsClearAfterPresent = true;
      return { width: this.#w, height: this.#h, pixels: c };
    }
    this.#needsClearAfterPresent = true;
    return { width: this.#w, height: this.#h, pixels: new Uint8ClampedArray(this.#color) };
  }

  clearDrawingBuffer(): void {
    this.#color.fill(0);
    this.#depth.fill(1);
    this.#stencil.fill(0);
    this.#needsClearAfterPresent = false;
  }
}
