import assert from "node:assert/strict";
import test from "node:test";

import { GL, WebGLCore } from "./gl/context.js";
import { compileGlsl } from "./gl/glsl.js";

const VS_POS = "attribute vec2 aPos; void main(){ gl_Position = vec4(aPos, 0.0, 1.0); }";
const FS_SOLID = "precision mediump float; uniform vec4 uColor; void main(){ gl_FragColor = uColor; }";
const VS_VARY = "attribute vec2 aPos; attribute vec3 aCol; varying vec3 vCol; void main(){ vCol = aCol; gl_Position = vec4(aPos,0,1); }";
const FS_VARY = "precision mediump float; varying vec3 vCol; void main(){ gl_FragColor = vec4(vCol, 1.0); }";

function program(gl: WebGLCore, vsSrc: string, fsSrc: string): ReturnType<WebGLCore["createProgram"]> {
  const vs = gl.createShader(GL.VERTEX_SHADER);
  assert.ok(vs !== null);
  gl.shaderSource(vs, vsSrc);
  gl.compileShader(vs);
  assert.equal(gl.getShaderParameter(vs, GL.COMPILE_STATUS), true, gl.getShaderInfoLog(vs));
  const fs = gl.createShader(GL.FRAGMENT_SHADER);
  assert.ok(fs !== null);
  gl.shaderSource(fs, fsSrc);
  gl.compileShader(fs);
  assert.equal(gl.getShaderParameter(fs, GL.COMPILE_STATUS), true, gl.getShaderInfoLog(fs));
  const p = gl.createProgram();
  gl.attachShader(p, vs);
  gl.attachShader(p, fs);
  gl.linkProgram(p);
  assert.equal(gl.getProgramParameter(p, GL.LINK_STATUS), true, gl.getProgramInfoLog(p));
  return p;
}

function fullTri(gl: WebGLCore, p: NonNullable<ReturnType<WebGLCore["createProgram"]>>): void {
  gl.useProgram(p);
  const buf = gl.createBuffer();
  gl.bindBuffer(GL.ARRAY_BUFFER, buf);
  gl.bufferData(GL.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, 0, 1]), GL.STATIC_DRAW);
  const loc = gl.getAttribLocation(p, "aPos");
  gl.vertexAttribPointer(loc, 2, GL.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(loc);
}

function pixel(gl: WebGLCore, x: number, y: number): number[] {
  const out = new Uint8Array(4);
  gl.readPixels(x, y, 1, 1, GL.RGBA, GL.UNSIGNED_BYTE, out);
  return [...out];
}
void test("reports GLSL compile errors through infoLog and refuses to link", () => {
    const gl = new WebGLCore(8, 8);
    const vs = gl.createShader(GL.VERTEX_SHADER);
    assert.ok(vs !== null);
    gl.shaderSource(vs, "attribute vec2 aPos void main() {}");
    gl.compileShader(vs);
    assert.equal(gl.getShaderParameter(vs, GL.COMPILE_STATUS), false);
    assert.match(gl.getShaderInfoLog(vs), /GLSL/u);
    const p = gl.createProgram();
    const fs = gl.createShader(GL.FRAGMENT_SHADER);
    assert.ok(fs !== null);
    gl.shaderSource(fs, FS_SOLID);
    gl.compileShader(fs);
    gl.attachShader(p, vs);
    gl.attachShader(p, fs);
    gl.linkProgram(p);
    assert.equal(gl.getProgramParameter(p, GL.LINK_STATUS), false);
    assert.match(gl.getProgramInfoLog(p), /compile/u);
  });
void test("rejects a program without main()", () => {
    const r = compileGlsl("attribute vec2 p; void helper() {}");
    assert.equal(r.ok, false);
    assert.match(r.infoLog, /main/u);
  });
void test("rasterizes a triangle — inside lit, clear color outside", () => {
    const gl = new WebGLCore(64, 64);
    const p = program(gl, VS_POS, FS_SOLID);
    fullTri(gl, p);
    gl.uniform4f(gl.getUniformLocation(p, "uColor"), 1, 0, 0, 1);
    gl.clearColor(0, 0, 1, 1);
    gl.clear(GL.COLOR_BUFFER_BIT);
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    assert.equal(gl.getError(), GL.NO_ERROR);
    // GL bottom-up: y=2 is near bottom → inside the -1..1 triangle.
    assert.deepEqual(pixel(gl, 32, 2), [255, 0, 0, 255]);
    assert.deepEqual(pixel(gl, 3, 60), [0, 0, 255, 255]);
  });
void test("interpolates varyings across the triangle (barycentric)", () => {
    const gl = new WebGLCore(64, 64);
    const p = program(gl, VS_VARY, FS_VARY);
    gl.useProgram(p);
    const buf = gl.createBuffer();
    gl.bindBuffer(GL.ARRAY_BUFFER, buf);
    gl.bufferData(GL.ARRAY_BUFFER, new Float32Array([
      -1, -1, 1, 0, 0,
      1, -1, 0, 1, 0,
      0, 1, 0, 0, 1,
    ]), GL.STATIC_DRAW);
    const aPos = gl.getAttribLocation(p, "aPos");
    const aCol = gl.getAttribLocation(p, "aCol");
    gl.vertexAttribPointer(aPos, 2, GL.FLOAT, false, 20, 0);
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aCol, 3, GL.FLOAT, false, 20, 8);
    gl.enableVertexAttribArray(aCol);
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    const [r, g, b] = pixel(gl, 32, 2); // bottom-center: r+g mix
    assert.ok((r ?? 0) > 60 && (r ?? 0) < 200);
    assert.ok((g ?? 0) > 60 && (g ?? 0) < 200);
    assert.ok((b ?? 0) < 60);
    const top = pixel(gl, 32, 60); // near apex → blue dominant
    assert.ok((top[2] ?? 0) > 150 && (top[0] ?? 0) < 100);
  });
void test("honors DEPTH_TEST — nearer fragment wins, LESS is default", () => {
    const gl = new WebGLCore(16, 16);
    const vs = "attribute vec4 aPos; void main(){ gl_Position = aPos; }";
    const p = program(gl, vs, FS_SOLID);
    gl.useProgram(p);
    gl.enable(GL.DEPTH_TEST);
    const loc = gl.getAttribLocation(p, "aPos");
    const draw = (z: number, r: number, g: number, b: number): void => {
      const buf = gl.createBuffer();
      gl.bindBuffer(GL.ARRAY_BUFFER, buf);
      gl.bufferData(GL.ARRAY_BUFFER, new Float32Array([
        -1, -1, z, 1, 1, -1, z, 1, 0, 1, z, 1,
      ]), GL.STATIC_DRAW);
      gl.vertexAttribPointer(loc, 4, GL.FLOAT, false, 0, 0);
      gl.enableVertexAttribArray(loc);
      gl.uniform4f(gl.getUniformLocation(p, "uColor"), r, g, b, 1);
      gl.drawArrays(GL.TRIANGLES, 0, 3);
    };
    gl.clearColor(0, 0, 0, 1);
    gl.clear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
    draw(0.5, 0, 1, 0); // far green first
    draw(0.0, 1, 0, 0); // near red second → wins
    assert.deepEqual(pixel(gl, 8, 2), [255, 0, 0, 255]);
    gl.clear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT);
    draw(0.0, 1, 0, 0); // near first
    draw(0.5, 0, 1, 0); // far second → rejected
    assert.deepEqual(pixel(gl, 8, 2), [255, 0, 0, 255]);
    gl.disable(GL.DEPTH_TEST);
    draw(0.5, 0, 1, 0); // no depth → last writer wins
    assert.deepEqual(pixel(gl, 8, 2), [0, 255, 0, 255]);
  });
void test("blends SRC_ALPHA/ONE_MINUS_SRC_ALPHA over the clear color", () => {
    const gl = new WebGLCore(16, 16);
    const p = program(gl, VS_POS, FS_SOLID);
    fullTri(gl, p);
    gl.enable(GL.BLEND);
    gl.blendFunc(GL.SRC_ALPHA, GL.ONE_MINUS_SRC_ALPHA);
    gl.clearColor(0, 0, 1, 1);
    gl.clear(GL.COLOR_BUFFER_BIT);
    gl.uniform4f(gl.getUniformLocation(p, "uColor"), 1, 0, 0, 0.5);
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    const [r, g, b, a] = pixel(gl, 8, 2);
    assert.ok(Math.abs((r ?? 0) - 128) <= 4, `r=${r}`);
    assert.equal(g, 0);
    assert.ok(Math.abs((b ?? 0) - 128) <= 4, `b=${b}`);
    // a = srcA*SRC_ALPHA + dstA*ONE_MINUS_SRC_ALPHA = .25 + .5 = .75 → 191
    assert.ok(Math.abs((a ?? 0) - 191) <= 4, `a=${a}`);
  });
void test("samples a texture via texture2D + sampler2D", () => {
    const gl = new WebGLCore(16, 16, { antialias: false });
    const vs = "attribute vec2 aPos; varying vec2 vUv; void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos,0,1); }";
    const fs = "precision mediump float; varying vec2 vUv; uniform sampler2D tex; void main(){ gl_FragColor = texture2D(tex, vUv); }";
    const p = program(gl, vs, fs);
    fullTri(gl, p);
    // 2x2 texture: TL red, TR green, BL blue, BR white
    const tex = gl.createTexture();
    gl.bindTexture(GL.TEXTURE_2D, tex);
    gl.texImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 2, 2, 0, GL.RGBA, GL.UNSIGNED_BYTE,
      new Uint8Array([
        255, 0, 0, 255, 0, 255, 0, 255,
        0, 0, 255, 255, 255, 255, 255, 255,
      ]));
    gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
    gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
    gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_S, GL.CLAMP_TO_EDGE);
    gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_WRAP_T, GL.CLAMP_TO_EDGE);
    gl.uniform1i(gl.getUniformLocation(p, "tex"), 0);
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    // GL textures are bottom-up: data row 0 (red|green) is v≈0, row 1 (blue|white) v≈1.
    const bottom = pixel(gl, 8, 1); // v≈0, u≈0.5 → row 0 → red/green (b≈0)
    assert.ok((bottom[0] ?? 0) + (bottom[1] ?? 0) > 150 && (bottom[2] ?? 0) < 60);
    const top = pixel(gl, 8, 14); // v≈0.9 → row 1 → blue/white (b high)
    assert.ok((top[2] ?? 0) > 200);
  });
void test("drawElements indexes ELEMENT_ARRAY_BUFFER", () => {
    const gl = new WebGLCore(16, 16, { antialias: false });
    const p = program(gl, VS_POS, FS_SOLID);
    gl.useProgram(p);
    const vb = gl.createBuffer();
    gl.bindBuffer(GL.ARRAY_BUFFER, vb);
    // quad corners
    gl.bufferData(GL.ARRAY_BUFFER, new Float32Array([
      -1, -1, 1, -1, 1, 1, -1, 1,
    ]), GL.STATIC_DRAW);
    const ib = gl.createBuffer();
    gl.bindBuffer(GL.ELEMENT_ARRAY_BUFFER, ib);
    gl.bufferData(GL.ELEMENT_ARRAY_BUFFER, new Uint16Array([0, 1, 2, 0, 2, 3]), GL.STATIC_DRAW);
    const loc = gl.getAttribLocation(p, "aPos");
    gl.vertexAttribPointer(loc, 2, GL.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(loc);
    gl.uniform4f(gl.getUniformLocation(p, "uColor"), 0, 1, 0, 1);
    gl.drawElements(GL.TRIANGLES, 6, GL.UNSIGNED_SHORT, 0);
    assert.equal(gl.getError(), GL.NO_ERROR);
    assert.deepEqual(pixel(gl, 8, 8), [0, 255, 0, 255]); // center covered
  });
void test("snapshot() hands the framebuffer out as a DecodedImage", () => {
    const gl = new WebGLCore(8, 8);
    gl.clearColor(1, 0, 0, 1);
    gl.clear(GL.COLOR_BUFFER_BIT);
    const img = gl.snapshot();
    assert.equal(img.width, 8);
    assert.equal(img.pixels[0], 255);
    assert.equal(img.pixels[3], 255);
  });
void test("records INVALID_ENUM/INVALID_OPERATION in getError", () => {
    const gl = new WebGLCore(8, 8);
    gl.bindBuffer(0xdead, null);
    assert.equal(gl.getError(), GL.INVALID_ENUM);
    gl.drawArrays(GL.TRIANGLES, 0, 3); // no program
    assert.equal(gl.getError(), GL.INVALID_OPERATION);
    assert.equal(gl.getError(), GL.NO_ERROR);
  });

void test("texSubImage2D patches the bound texture (long and source forms)", () => {
  const gl = new WebGLCore(16, 16);
  const tex = gl.createTexture();
  gl.bindTexture(GL.TEXTURE_2D, tex);
  gl.texImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, new Uint8Array(4 * 4 * 4));
  // Long form: a 2×2 red block at (1,1).
  gl.texSubImage2D(
    GL.TEXTURE_2D, 0, 1, 1, 2, 2, GL.RGBA, GL.UNSIGNED_BYTE,
    new Uint8Array(2 * 2 * 4).fill(255),
  );
  const at = (x: number, y: number): number[] => {
    const i = (y * 4 + x) * 4;
    return [...tex.pixels.subarray(i, i + 4)];
  };
  assert.deepEqual(at(1, 1), [255, 255, 255, 255]);
  assert.deepEqual(at(3, 3), [0, 0, 0, 0]);
  // Source form: a 1×1 green pixel at (0,0).
  gl.texSubImage2D(
    GL.TEXTURE_2D, 0, 0, 0, GL.RGBA, GL.UNSIGNED_BYTE,
    { width: 1, height: 1, pixels: new Uint8ClampedArray([0, 255, 0, 255]) },
  );
  assert.deepEqual(at(0, 0), [0, 255, 0, 255]);
});

void test("copyTexImage2D / copyTexSubImage2D copy the framebuffer", () => {
  const gl = new WebGLCore(8, 8);
  gl.clearColor(1, 0, 0, 1);
  gl.clear(GL.COLOR_BUFFER_BIT);
  const tex = gl.createTexture();
  gl.bindTexture(GL.TEXTURE_2D, tex);
  gl.copyTexImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 0, 0, 2, 2, 0);
  assert.equal(tex.width, 2);
  assert.equal(tex.height, 2);
  assert.deepEqual([...tex.pixels.subarray(0, 4)], [255, 0, 0, 255]);

  gl.bindTexture(GL.TEXTURE_2D, null);
  const big = gl.createTexture();
  gl.bindTexture(GL.TEXTURE_2D, big);
  gl.texImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, new Uint8Array(4 * 4 * 4));
  gl.copyTexSubImage2D(GL.TEXTURE_2D, 0, 1, 1, 0, 0, 2, 2);
  const i = (1 * 4 + 1) * 4;
  assert.deepEqual([...big.pixels.subarray(i, i + 4)], [255, 0, 0, 255]);
  assert.deepEqual([...big.pixels.subarray(0, 4)], [0, 0, 0, 0]);
});

void test("gl_PointSize produces a square point larger than one pixel", () => {
  const gl = new WebGLCore(16, 16);
  const vs = `attribute vec2 aPos; void main(){ gl_Position = vec4(aPos, 0.0, 1.0); gl_PointSize = 5.0; }`;
  const p = program(gl, vs, FS_SOLID);
  gl.useProgram(p);
  const buf = gl.createBuffer();
  gl.bindBuffer(GL.ARRAY_BUFFER, buf);
  gl.bufferData(GL.ARRAY_BUFFER, new Float32Array([0, 0]), GL.STATIC_DRAW);
  const loc = gl.getAttribLocation(p, "aPos");
  gl.vertexAttribPointer(loc, 2, GL.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(loc);
  gl.uniform4f(gl.getUniformLocation(p, "uColor"), 1, 0, 0, 1);
  gl.clearColor(0, 0, 0, 1);
  gl.clear(GL.COLOR_BUFFER_BIT);
  gl.drawArrays(GL.POINTS, 0, 1);
  let lit = 0;
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      if ((pixel(gl, x, y)[0] ?? 0) > 200) lit += 1;
    }
  }
  assert.ok(lit >= 16, `a 5×5 point should light multiple pixels, got ${lit}`);
  assert.ok(lit <= 36, `the point must stay a bounded square, got ${lit}`);
});

void test("lineWidth thickens aliased lines beyond one pixel", () => {
  const gl = new WebGLCore(16, 16);
  const p = program(gl, VS_POS, FS_SOLID);
  gl.useProgram(p);
  const buf = gl.createBuffer();
  gl.bindBuffer(GL.ARRAY_BUFFER, buf);
  gl.bufferData(GL.ARRAY_BUFFER, new Float32Array([-0.5, 0, 0.5, 0]), GL.STATIC_DRAW);
  const loc = gl.getAttribLocation(p, "aPos");
  gl.vertexAttribPointer(loc, 2, GL.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(loc);
  gl.uniform4f(gl.getUniformLocation(p, "uColor"), 1, 0, 0, 1);
  gl.clearColor(0, 0, 0, 1);
  gl.clear(GL.COLOR_BUFFER_BIT);
  gl.lineWidth(5);
  gl.drawArrays(GL.LINES, 0, 2);
  let lit = 0;
  for (let y = 0; y < 16; y += 1) {
    for (let x = 0; x < 16; x += 1) {
      if ((pixel(gl, x, y)[0] ?? 0) > 200) lit += 1;
    }
  }
  assert.ok(lit > 16, `a 5px line covers more than a 1px line, got ${lit}`);
});

void test("extensions: lose-context, uint indices, debug renderer", () => {
  const gl = new WebGLCore(8, 8);
  const supported = gl.getSupportedExtensions();
  for (const name of ["WEBGL_lose_context", "OES_element_index_uint", "WEBGL_debug_renderer_info"]) {
    assert.ok(supported.includes(name), `missing ${name}`);
  }
  const debug = gl.getExtension("WEBGL_debug_renderer_info") as {
    UNMASKED_VENDOR_WEBGL: number;
    UNMASKED_RENDERER_WEBGL: number;
  };
  assert.equal(debug.UNMASKED_VENDOR_WEBGL, 0x9245);
  assert.equal(gl.getParameter(0x9246), "software-gl (SwiftShader-style)");
  assert.ok(gl.getExtension("OES_element_index_uint") !== null);
  assert.equal(gl.getExtension("EXT_nonexistent_extension"), null);

  const lose = gl.getExtension("WEBGL_lose_context") as {
    loseContext: () => void;
    restoreContext: () => void;
  };
  lose.loseContext();
  assert.equal(gl.isContextLost(), true);
  assert.equal(gl.getError(), GL.CONTEXT_LOST_WEBGL);
  lose.restoreContext();
  assert.equal(gl.isContextLost(), false);
  assert.equal(gl.getError(), GL.NO_ERROR);
});

void test("stencil test gates fragments and REPLACE writes the mask", () => {
  const gl = new WebGLCore(16, 16);
  const p = program(gl, VS_POS, FS_SOLID);
  gl.useProgram(p);
  const loc = gl.getAttribLocation(p, "aPos");
  const color = gl.getUniformLocation(p, "uColor");
  const drawQuad = (x0: number, y0: number, x1: number, y1: number, rgba: number[]): void => {
    const buf = gl.createBuffer();
    gl.bindBuffer(GL.ARRAY_BUFFER, buf);
    gl.bufferData(
      GL.ARRAY_BUFFER,
      new Float32Array([
        x0, y0, x1, y0, x1, y1,
        x0, y0, x1, y1, x0, y1,
      ]),
      GL.STATIC_DRAW,
    );
    gl.vertexAttribPointer(loc, 2, GL.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(loc);
    gl.uniform4f(color, rgba[0]!, rgba[1]!, rgba[2]!, rgba[3]!);
    gl.drawArrays(GL.TRIANGLES, 0, 6);
  };
  gl.clearColor(0, 0, 0, 1);
  gl.enable(GL.STENCIL_TEST);
  gl.clear(GL.COLOR_BUFFER_BIT | GL.STENCIL_BUFFER_BIT);
  // Left half writes stencil=1 and paints red.
  gl.stencilFunc(GL.ALWAYS, 1, 0xff);
  gl.stencilOp(GL.KEEP, GL.KEEP, GL.REPLACE);
  drawQuad(-1, -1, 0, 1, [1, 0, 0, 1]);
  // Full screen blue is gated by stencil==1: only the left half changes.
  gl.stencilFunc(GL.EQUAL, 1, 0xff);
  gl.stencilOp(GL.KEEP, GL.KEEP, GL.KEEP);
  drawQuad(-1, -1, 1, 1, [0, 0, 1, 1]);
  const left = pixel(gl, 4, 8);
  const right = pixel(gl, 12, 8);
  assert.deepEqual(left, [0, 0, 255, 255], "left half passes the stencil test");
  assert.deepEqual(right, [0, 0, 0, 255], "right half keeps the cleared colour");
  assert.equal(gl.getParameter(GL.STENCIL_BITS), 8);
});

void test("renderbuffers attach as FBO colour/depth/stencil targets", () => {
  const gl = new WebGLCore(16, 16);
  const fbo = gl.createFramebuffer();
  const color = gl.createRenderbuffer();
  gl.bindRenderbuffer(GL.RENDERBUFFER, color);
  gl.renderbufferStorage(GL.RENDERBUFFER, GL.RGBA4, 8, 8);
  assert.equal(gl.getRenderbufferParameter(GL.RENDERBUFFER, GL.RENDERBUFFER_WIDTH), 8);
  assert.equal(gl.getRenderbufferParameter(GL.RENDERBUFFER, GL.RENDERBUFFER_HEIGHT), 8);
  gl.bindFramebuffer(GL.FRAMEBUFFER, fbo);
  gl.framebufferRenderbuffer(GL.FRAMEBUFFER, GL.COLOR_ATTACHMENT0, GL.RENDERBUFFER, color);
  const depth = gl.createRenderbuffer();
  gl.bindRenderbuffer(GL.RENDERBUFFER, depth);
  gl.renderbufferStorage(GL.RENDERBUFFER, GL.DEPTH_COMPONENT16, 8, 8);
  gl.framebufferRenderbuffer(GL.FRAMEBUFFER, GL.DEPTH_ATTACHMENT, GL.RENDERBUFFER, depth);
  const stencil = gl.createRenderbuffer();
  gl.bindRenderbuffer(GL.RENDERBUFFER, stencil);
  gl.renderbufferStorage(GL.RENDERBUFFER, GL.STENCIL_INDEX8, 8, 8);
  gl.framebufferRenderbuffer(GL.FRAMEBUFFER, GL.STENCIL_ATTACHMENT, GL.RENDERBUFFER, stencil);
  assert.equal(gl.checkFramebufferStatus(GL.FRAMEBUFFER), GL.FRAMEBUFFER_COMPLETE);
  gl.viewport(0, 0, 8, 8);
  gl.clearColor(1, 0, 0, 1);
  gl.clear(GL.COLOR_BUFFER_BIT | GL.DEPTH_BUFFER_BIT | GL.STENCIL_BUFFER_BIT);
  assert.deepEqual([...color.pixels.subarray(0, 4)], [255, 0, 0, 255]);
  assert.equal(depth.depth?.[0], 1);
  assert.equal(stencil.stencil?.[0], 0);
  gl.bindFramebuffer(GL.FRAMEBUFFER, null);
});

void test("generateMipmap builds a box-filtered chain", () => {
  const gl = new WebGLCore(8, 8);
  const tex = gl.createTexture();
  gl.bindTexture(GL.TEXTURE_2D, tex);
  const px4 = new Uint8Array(4 * 4 * 4);
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      const red = (x < 2) === (y < 2);
      const o = (y * 4 + x) * 4;
      px4[o] = red ? 255 : 0;
      px4[o + 2] = red ? 0 : 255;
      px4[o + 3] = 255;
    }
  }
  gl.texImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 4, 4, 0, GL.RGBA, GL.UNSIGNED_BYTE, px4);
  gl.generateMipmap(GL.TEXTURE_2D);
  assert.equal(tex.mips?.length, 3, "4→2→1 levels");
  assert.equal(tex.mips?.[1]?.width, 2);
  assert.equal(tex.mips?.[2]?.width, 1);
  // The 4 quadrants average to purple at the 1×1 level.
  const last = tex.mips?.[2]?.pixels ?? [];
  assert.ok((last[0] ?? 0) > 100 && (last[0] ?? 0) < 160);
  assert.ok((last[2] ?? 0) > 100 && (last[2] ?? 0) < 160);
});

void test("mipmapped sampling selects a minified level", () => {
  const gl = new WebGLCore(16, 16);
  const vs = "attribute vec2 aPos; varying vec2 vUv; void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos,0,1); }";
  const fs = "precision mediump float; varying vec2 vUv; uniform sampler2D tex; void main(){ gl_FragColor = texture2D(tex, vUv); }";
  const p = program(gl, vs, fs);
  gl.useProgram(p);
  const buf = gl.createBuffer();
  gl.bindBuffer(GL.ARRAY_BUFFER, buf);
  gl.bufferData(
    GL.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]),
    GL.STATIC_DRAW,
  );
  const loc = gl.getAttribLocation(p, "aPos");
  gl.vertexAttribPointer(loc, 2, GL.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(loc);
  // A 64×64 red/blue checker: level 0 is saturated, mip level 2 averages.
  const tex = gl.createTexture();
  gl.bindTexture(GL.TEXTURE_2D, tex);
  const px = new Uint8Array(64 * 64 * 4);
  for (let y = 0; y < 64; y += 1) {
    for (let x = 0; x < 64; x += 1) {
      const o = (y * 64 + x) * 4;
      px[o] = (x + y) % 2 === 0 ? 255 : 0;
      px[o + 2] = (x + y) % 2 === 0 ? 0 : 255;
      px[o + 3] = 255;
    }
  }
  gl.texImage2D(GL.TEXTURE_2D, 0, GL.RGBA, 64, 64, 0, GL.RGBA, GL.UNSIGNED_BYTE, px);
  gl.generateMipmap(GL.TEXTURE_2D);
  gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR_MIPMAP_NEAREST);
  gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
  gl.uniform1i(gl.getUniformLocation(p, "tex"), 0);
  gl.drawArrays(GL.TRIANGLES, 0, 6);
  const c = pixel(gl, 8, 8);
  assert.ok((c[0] ?? 0) > 80 && (c[0] ?? 0) < 180, `red averaged, got ${c[0]}`);
  assert.ok((c[2] ?? 0) > 80 && (c[2] ?? 0) < 180, `blue averaged, got ${c[2]}`);
});

void test("dFdx/dFdy/fwidth use the triangle's screen-space gradients", () => {
  const gl = new WebGLCore(16, 16, { antialias: false });
  const vs = "attribute vec2 aPos; varying vec2 vUv; void main(){ vUv = aPos * 0.5 + 0.5; gl_Position = vec4(aPos,0,1); }";
  const fs = `precision mediump float; varying vec2 vUv;
    void main(){
      gl_FragColor = vec4(dFdx(vUv.x) * 16.0, dFdy(vUv.y) * 16.0, fwidth(vUv.x) * 16.0, 1.0);
    }`;
  const p = program(gl, vs, fs);
  gl.useProgram(p);
  const buf = gl.createBuffer();
  gl.bindBuffer(GL.ARRAY_BUFFER, buf);
  gl.bufferData(
    GL.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, 1, 1, -1, -1, 1, 1, -1, 1]),
    GL.STATIC_DRAW,
  );
  const loc = gl.getAttribLocation(p, "aPos");
  gl.vertexAttribPointer(loc, 2, GL.FLOAT, false, 0, 0);
  gl.enableVertexAttribArray(loc);
  gl.drawArrays(GL.TRIANGLES, 0, 6);
  const c = pixel(gl, 8, 8);
  assert.ok(Math.abs((c[0] ?? 0) - 255) <= 3, `dFdx should be 1/16, got ${c[0]}`);
  assert.ok(Math.abs((c[1] ?? 0) - 255) <= 3, `dFdy should be 1/16, got ${c[1]}`);
  assert.ok(Math.abs((c[2] ?? 0) - 255) <= 3, `fwidth should be 1/16, got ${c[2]}`);
});

void test("antialias coverage softens triangle edges (and can be disabled)", () => {
  const countPartial = (antialias: boolean): number => {
    const gl = new WebGLCore(16, 16, { antialias });
    const p = program(gl, VS_POS, FS_SOLID);
    fullTri(gl, p);
    gl.uniform4f(gl.getUniformLocation(p, "uColor"), 1, 0, 0, 1);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(GL.COLOR_BUFFER_BIT);
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    let partial = 0;
    for (let y = 0; y < 16; y += 1) {
      for (let x = 0; x < 16; x += 1) {
        const a = pixel(gl, x, y)[3] ?? 0;
        if (a > 0 && a < 255) partial += 1;
      }
    }
    return partial;
  };
  assert.ok(countPartial(true) > 0, "coverage produces partial edge pixels");
  assert.equal(countPartial(false), 0, "antialias:false keeps binary coverage");
});

void test("GLSL preprocessor expands macros and drops inactive #if branches", () => {
  const gl = new WebGLCore(16, 16, { antialias: false });
  const fs = `precision mediump float;
#define SCALE 0.5
#define MUL(a, b) ((a) * (b))
#ifdef SCALE
#define RED 1.0
#else
#define RED 0.0
#endif
#if defined(SCALE) && SCALE > 0
#define GREEN 0.25
#else
#define GREEN 0.75
#endif
#if 0
this is not glsl at all $$$
#endif
void main(){ gl_FragColor = vec4(MUL(RED, SCALE), GREEN, 0.0, 1.0); }`;
  const p = program(gl, VS_POS, fs);
  fullTri(gl, p);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(GL.COLOR_BUFFER_BIT);
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  const c = pixel(gl, 8, 8);
  assert.ok(Math.abs((c[0] ?? 0) - 128) <= 2, `RED*SCALE should be 0.5, got ${c[0]}`);
  assert.ok(Math.abs((c[1] ?? 0) - 64) <= 2, `GREEN should be 0.25, got ${c[1]}`);
});

void test("GLSL structs: constructors, fields, function params, uniform structs", () => {
  const gl = new WebGLCore(16, 16, { antialias: false });
  const vs = `attribute vec2 aPos;
struct Light { vec3 color; float power; };
varying vec3 vTint;
vec3 tint(Light l) { return l.color * l.power; }
void main() {
  Light l = Light(vec3(0.1, 0.2, 0.3), 2.0);
  vTint = tint(l);
  gl_Position = vec4(aPos, 0.0, 1.0);
}`;
  const fs = `precision mediump float;
struct Light { vec3 color; float power; };
uniform Light uLight;
varying vec3 vTint;
void main(){ gl_FragColor = vec4(vTint + uLight.color * uLight.power, 1.0); }`;
  const p = program(gl, vs, fs);
  gl.useProgram(p);
  gl.uniform3f(gl.getUniformLocation(p, "uLight.color"), 0.1, 0.2, 0.3);
  gl.uniform1f(gl.getUniformLocation(p, "uLight.power"), 1.0);
  fullTri(gl, p);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(GL.COLOR_BUFFER_BIT);
  gl.drawArrays(GL.TRIANGLES, 0, 3);
  const c = pixel(gl, 8, 8);
  assert.ok(Math.abs((c[0] ?? 0) - 77) <= 2, `red channel ${c[0]}`);
  assert.ok(Math.abs((c[1] ?? 0) - 153) <= 2, `green channel ${c[1]}`);
  assert.ok(Math.abs((c[2] ?? 0) - 230) <= 2, `blue channel ${c[2]}`);
});

void test("samplerCube: textureCube selects the face for each direction", () => {
  const gl = new WebGLCore(16, 16, { antialias: false });
  const fs = `precision mediump float;
uniform samplerCube uCube;
uniform vec3 uDir;
void main(){ gl_FragColor = textureCube(uCube, uDir); }`;
  const p = program(gl, VS_POS, fs);
  gl.useProgram(p);
  gl.uniform1i(gl.getUniformLocation(p, "uCube"), 0);

  const tex = gl.createTexture();
  assert.ok(tex !== null);
  gl.activeTexture(GL.TEXTURE0);
  gl.bindTexture(GL.TEXTURE_CUBE_MAP, tex);
  const faces = [
    [255, 0, 0, 255], // +X
    [0, 255, 0, 255], // -X
    [0, 0, 255, 255], // +Y
    [255, 255, 0, 255], // -Y
    [255, 0, 255, 255], // +Z
    [0, 255, 255, 255], // -Z
  ];
  const targets = [
    GL.TEXTURE_CUBE_MAP_POSITIVE_X, GL.TEXTURE_CUBE_MAP_NEGATIVE_X,
    GL.TEXTURE_CUBE_MAP_POSITIVE_Y, GL.TEXTURE_CUBE_MAP_NEGATIVE_Y,
    GL.TEXTURE_CUBE_MAP_POSITIVE_Z, GL.TEXTURE_CUBE_MAP_NEGATIVE_Z,
  ];
  faces.forEach((rgba, i) => {
    gl.texImage2D(targets[i] as number, 0, GL.RGBA, 1, 1, 0, GL.RGBA, GL.UNSIGNED_BYTE, new Uint8Array(rgba));
  });
  gl.texParameteri(GL.TEXTURE_CUBE_MAP, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
  gl.texParameteri(GL.TEXTURE_CUBE_MAP, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
  fullTri(gl, p);
  const dirs: [number, number, number][] = [
    [1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1],
  ];
  for (let i = 0; i < dirs.length; i += 1) {
    const d = dirs[i] as [number, number, number];
    gl.uniform3f(gl.getUniformLocation(p, "uDir"), d[0], d[1], d[2]);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(GL.COLOR_BUFFER_BIT);
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    const c = pixel(gl, 8, 8);
    assert.deepEqual(c, faces[i], `face ${i} for dir ${d.join(",")}`);
  }
});

void test("WEBGL_compressed_texture_s3tc decodes DXT1/DXT5 and sub-uploads", () => {
  const gl = new WebGLCore(16, 16, { antialias: false });
  const ext = gl.getExtension("WEBGL_compressed_texture_s3tc") as {
    COMPRESSED_RGB_S3TC_DXT1_EXT: number;
    COMPRESSED_RGBA_S3TC_DXT5_EXT: number;
  };
  assert.ok(ext !== null);
  assert.ok(gl.getSupportedExtensions().includes("WEBGL_compressed_texture_s3tc"));

  const fs = `precision mediump float;
uniform sampler2D uTex;
uniform vec2 uUv;
void main(){ gl_FragColor = texture2D(uTex, uUv); }`;
  const p = program(gl, VS_POS, fs);
  gl.useProgram(p);
  gl.uniform1i(gl.getUniformLocation(p, "uTex"), 0);
  const tex = gl.createTexture();
  assert.ok(tex !== null);
  gl.bindTexture(GL.TEXTURE_2D, tex);
  // 4×4 solid red DXT1: c0 = 0xF800 (red), c1 = 0, indices all 0.
  gl.compressedTexImage2D(
    GL.TEXTURE_2D, 0, ext.COMPRESSED_RGB_S3TC_DXT1_EXT, 4, 4, 0,
    new Uint8Array([0x00, 0xf8, 0x00, 0x00, 0, 0, 0, 0]),
  );
  // 2×2 solid green DXT1 in the (2,2) corner.
  gl.compressedTexSubImage2D(
    GL.TEXTURE_2D, 0, 2, 2, 2, 2, ext.COMPRESSED_RGB_S3TC_DXT1_EXT,
    new Uint8Array([0xe0, 0x07, 0x00, 0x00, 0, 0, 0, 0]),
  );
  gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.NEAREST);
  gl.texParameteri(GL.TEXTURE_2D, GL.TEXTURE_MAG_FILTER, GL.NEAREST);
  fullTri(gl, p);
  const uvLoc = gl.getUniformLocation(p, "uUv");
  const sample = (u: number, v: number): number[] => {
    gl.uniform2f(uvLoc, u, v);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(GL.COLOR_BUFFER_BIT);
    gl.drawArrays(GL.TRIANGLES, 0, 3);
    return pixel(gl, 8, 8);
  };
  assert.deepEqual(sample(0.1, 0.1), [255, 0, 0, 255]);
  assert.deepEqual(sample(0.9, 0.9), [0, 255, 0, 255]);
  assert.deepEqual(sample(0.6, 0.1), [255, 0, 0, 255], "outside the sub-rect stays red");

  // DXT5 alpha: a0=0, a1=255, indices 0 ⇒ alpha 0; red color block.
  gl.compressedTexImage2D(
    GL.TEXTURE_2D, 0, ext.COMPRESSED_RGBA_S3TC_DXT5_EXT, 4, 4, 0,
    new Uint8Array([
      0, 255, 0, 0, 0, 0, 0, 0,
      0x00, 0xf8, 0x00, 0x00, 0, 0, 0, 0,
    ]),
  );
  assert.deepEqual(sample(0.5, 0.5), [255, 0, 0, 0]);

  // Short payloads are INVALID_VALUE, unknown formats INVALID_ENUM.
  gl.getError();
  gl.compressedTexImage2D(GL.TEXTURE_2D, 0, ext.COMPRESSED_RGB_S3TC_DXT1_EXT, 4, 4, 0, new Uint8Array(4));
  assert.equal(gl.getError(), GL.INVALID_VALUE);
  gl.compressedTexImage2D(GL.TEXTURE_2D, 0, 0x9999, 4, 4, 0, new Uint8Array(8));
  assert.equal(gl.getError(), GL.INVALID_ENUM);
});
