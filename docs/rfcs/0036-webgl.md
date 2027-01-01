# RFC 0036 — WebGL 1: hardware and software rendering

Status: implemented. `canvas.getContext("webgl")` uses ANGLE with an available
hardware driver and falls back to Shia's software device. In software, GLSL ES 1.00 is
lexed, parsed to a typed AST, and interpreted per vertex and per fragment;
triangles rasterize with perspective-correct barycentric varyings through a
fixed-function depth/blend/scissor/color-mask stage. Both devices submit an
RGBA canvas bitmap through the same `imageOf` channel as Canvas 2D.

## Decision

### Hardware device (`packages/gpu/src/gl/native.ts`)

The optional [`@kmamal/gl` 9.1.0 binding](https://github.com/kmamal/headless-gl/releases/tag/v9.1.0)
creates an offscreen ANGLE context. The adapter verifies the backend renderer
and rejects software adapters. WebGL commands reach the native binding through
the WebGL1 facade. Guest resource handles are opaque and the binding's
maintenance extensions are hidden. The device caches readback between default
framebuffer writes, flips the readback to the canvas's top-left origin, and
releases the context on document teardown.

To enable the hardware device, install the optional binding for the Node
runtime that runs Shia. A separate prefix keeps the project's lockfile and
portable install independent of native build tools.

```sh
npm install --prefix /absolute/path/to/webgl-runtime @kmamal/gl@9.1.0
NODE_PATH=/absolute/path/to/webgl-runtime/node_modules npm run app
```

`BROWSER_ENGINE_WEBGL_BACKEND=hardware` requires ANGLE to find hardware.
`BROWSER_ENGINE_WEBGL_BACKEND=software` selects the software device.
The default tries hardware first. A context requested with
`failIfMajorPerformanceCaveat` requires hardware.

### Software pipeline (`packages/gpu/src/gl/`)

```
shader source ──► tokenize/parse (glsl.ts) ──► GLSLProgram AST
                     │ compileShader / linkProgram
                     ▼
attribute buffers ──► GlslRunner (interp.ts) per vertex ──► gl_Position + varyings
                     │ clip→NDC→viewport (y-flip), cull
                     ▼
rasterizer (context.ts): edge-function tri coverage · Bresenham lines · points
                     │ perspective-correct varying lerp (λ·(1/w))
                     ▼
GlslRunner per fragment ──► gl_FragColor ──► depth test → blend → colorMask
                     ▼
               RGBA8888 buffer ──► snapshot() = DecodedImage ──► imageOf → paint
```

**`glsl.ts`** — a real GLSL ES 1.00 front-end: full lexer (comments,
`0.`/`.5`/exponent literals), a preprocessor (`#define` object/function-like
macros with recursive expansion, `#undef`, `#if`/`#ifdef`/`#ifndef`/`#elif`/
`#else`/`#endif` with integer constant expressions and `defined`), and a
recursive-descent parser producing a typed AST (`GLSLProgram` — structs,
globals, functions, statements, expressions). Compile diagnostics are
`infoLog`-shaped with line numbers (`"GLSL <line>: <message>"`). Covers
`attribute`/`uniform`/`varying`/`const`/`precision`, scalar/vector/matrix/
sampler types, user `struct` definitions/constructors/fields/parameters,
arrays, swizzles, constructors, `if/else/for/while/return/break/continue/
discard`, ternary, and the full operator precedence table.
`main()` is required — a program without it fails to link like a real driver.

**`interp.ts`** — `GlslRunner` executes the AST against a `ShaderEnv`
(read/write/sample callbacks that bind attributes, uniforms, varyings and
built-ins). Cell-based lvalues make swizzle writes (`v.xy = …`), indexed
array writes, and `inout` parameters real. Built-ins implemented: `vec2–4`/
`mat2–4` constructors, `dot`, `cross`, `normalize`, `mix`, `clamp`, `step`,
`smoothstep`, `min`, `max`, `abs`, `floor`, `ceil`, `fract`, `sqrt`, `pow`,
`exp`, `log`, `sin`, `cos`, `tan`, `asin`/`acos`/`atan`, `length`,
`distance`, `reflect`, `refract`, `mod`, `sign`, `texture2D`/`textureCube`
(delegate to `env.sample`). Struct values are copied on assignment/coercion;
uniform structs compose their leaf locations (`uLight.color`, …) into one
value. `discard` throws `DiscardSignal`.

**`context.ts`** — `WebGLCore`: the GL state machine + rasterizer.

- Object lifecycle: `createShader/shaderSource/compileShader` (infoLog per
  spec), `createProgram/attachShader/linkProgram` — link enforces the
  varying contract (name AND type must match across stages) and assigns
  attribute/uniform locations in declaration order.
- Buffers are real byte stores; `vertexAttribPointer` reads through the
  bound `ARRAY_BUFFER` at draw time (size/type/normalize/stride/offset,
  `BYTE…FLOAT` with GL normalization rules); disabled attribs read the
  `vertexAttrib*f` constant.
- Vertex shading caches per-vertex results per draw call (shared triangle
  corners shade once — real GL behavior).
- Rasterization: `TRIANGLES`/`_STRIP`/`_FAN` via edge functions, `LINES`/
  `_STRIP`/`_LOOP` via interpolated segments, `POINTS`. Culling honors
  `CULL_FACE`/`FRONT_AND_BACK`/`frontFace(CW|CCW)` in screen space.
- Perspective-correct interpolation: varying = Σλᵢ·vᵢ·(1/wᵢ) / Σλᵢ·(1/wᵢ).
- Depth: full `LESS…ALWAYS` function set + `depthMask` + `DEPTH_TEST` cap.
- Blend: `blendFuncSeparate`/`blendEquation` — all 15 factors incl.
  `CONSTANT_*` and `SRC_ALPHA_SATURATE`, add/subtract/reverse-subtract.
- Scissor + `colorMask` + `viewport` (bottom-up → framebuffer's top-down
  flip happens at the viewport transform, and `readPixels` flips rows back
  to GL's bottom-up convention).
- Textures: `texImage2D` both forms (raw bytes incl. `RGB`/`LUMINANCE`/
  `UNSIGNED_SHORT_5_6_5` unpacking; DOM-source form resolved by the host
  hook), `NEAREST`/`LINEAR` filtering, `REPEAT`/`CLAMP_TO_EDGE`/
  `MIRRORED_REPEAT` wraps, `UNPACK_FLIP_Y_WEBGL`/`PREMULTIPLY_ALPHA` honored
  on upload.
- FBO-lite: `createFramebuffer`/`framebufferTexture2D(COLOR_ATTACHMENT0)`
  retargets rendering to a texture's RGBA surface; `checkFramebufferStatus`
  is real.
- `readPixels` — RGBA/UNSIGNED_BYTE, bottom-up rows.
- Errors queue through `getError` per spec (`INVALID_ENUM`/`INVALID_VALUE`/
  `INVALID_OPERATION`…); shader faults inside a draw flag
  `INVALID_OPERATION` instead of throwing into guest code.
- `preserveDrawingBuffer` semantics: `snapshot()` marks the buffer
  presented; the next draw clears unless the attribute was set.

### Guest surface (`packages/cli/src/webgl.ts` + script.ts)

`getContext("webgl"|"experimental-webgl")` returns the same ctx object on
repeat calls; **first-call mode lock**: a canvas that got `"2d"` returns
`null` for `"webgl"` and vice versa (spec). `WebGLRenderingContext` is a
non-constructible interface object; ctx objects carry its prototype so
`instanceof` works. The full WebGL1 enum set installs as own properties.
`canvasBitmaps()` collects snapshots from either device. `width`/`height`
writes resize the drawing
buffer. `OffscreenCanvas` supports `"webgl"` too. `texImage2D(domSource)`
resolves `img`/`canvas`/`OffscreenCanvas` through the same registries
`drawImage` uses.

## Implementation boundaries

1. **Hardware drawing with bitmap compositing.** ANGLE submits the WebGL1
   work to the GPU. Compositing reads the drawing buffer back to the CPU.
   The verified host is macOS on Apple M4 Pro with Node 24.12.0. The details
   in items 3–13 describe the software device. ANGLE exposes its supported
   WebGL1 extensions.
2. **WebGL 1 only.** No `WebGL2RenderingContext`; `getContext("webgl2")`
   returns `null`.
3. **Four extensions** — `WEBGL_lose_context` (lose/restore flag + transparent
   buffer), `OES_element_index_uint` (UNSIGNED_INT indices already work),
   `WEBGL_compressed_texture_s3tc` (DXT1/3/5 decoded at upload), and
   `WEBGL_debug_renderer_info` (unmasked vendor/renderer strings). No other
   `OES_*`/`WEBGL_*`/`ANGLE_*` extension is exposed.
4. **Mipmaps are box-filtered and LOD-approximate** — `generateMipmap`
   builds a 2×2 average chain (NPOT textures are accepted, unlike WebGL1's
   POT restriction). Minification LOD comes from the triangle's largest
   screen-space vec2-varying gradient; `*_MIPMAP_*` filters sample the
   nearest level (no trilinear blend between levels).
5. **Stencil is real** — an 8-bit stencil buffer on the default framebuffer and
   FBOs; `stencilFunc`/`stencilOp`/`stencilMask` (and the Separate forms)
   execute before depth. Front/back faces share one state (no per-face split).
6. **Renderbuffers attach** — `createRenderbuffer`/`renderbufferStorage`
   allocate RGBA or depth/stencil storage; `framebufferRenderbuffer` attaches
   COLOR_ATTACHMENT0, DEPTH_ATTACHMENT and STENCIL_ATTACHMENT. FBO color
   attachments may be a texture or a renderbuffer, but there is no
   multisample renderbuffer.
7. **`texSubImage2D`, `copyTex*` and compressed uploads are real** —
   source/long forms, UNPACK flip/premultiply, framebuffer rect copy; S3TC
   `compressedTexImage2D`/`compressedTexSubImage2D` decode DXT1 (RGB/RGBA),
   DXT3 and DXT5 to RGBA at upload. Other compressed families (ETC/ASTC) and
   compressed cube uploads beyond the S3TC path remain boundaries.
8. **Derivative builtins are implemented** — `dFdx`/`dFdy`/`fwidth` use the
   triangle's screen-space varying gradients (swizzles included; lines/points
   and non-varying expressions yield 0).
9. **Aliased wide lines and point sprites are approximations**: `lineWidth`
   accepts 1..8 and paints a square brush along the centreline (no joins/
   caps); `gl_PointSize` produces a square point up to 64px. `ALIASED_LINE_
   WIDTH_RANGE` is [1,8], `ALIASED_POINT_SIZE_RANGE` [1,64]. No smoothing.
10. **Triangles are 4×-coverage antialiased** when `antialias` is not `false`
    (the default); edge pixels resolve coverage against the framebuffer.
    Lines and points are still binary (no coverage AA).
11. `uniform[234]i[v]` collapse to the first component (ivec uniforms are a
    rare path); `getActiveAttrib/Uniform` report `FLOAT_VEC4` types only.
12. **Cube maps are real** — `bindTexture(TEXTURE_CUBE_MAP)` + six face
    uploads (`texImage2D`/`texSubImage2D`), direction-based face selection in
    `textureCube`, and per-face mip chains from `generateMipmap`. No seamless
    edge filtering across faces and no compressed cube faces.
13. GLSL subset honesty: the preprocessor has no `#include`, token pasting or
    variadic macros; `#version`/`#extension` are accepted but ignored (the
    dialect is fixed at ES 1.00). No function-overload resolution (last
    definition wins), and static type checking stays shallow. Out-of-range
    array indexing follows the GLSL "safe" semantics by clamping.
