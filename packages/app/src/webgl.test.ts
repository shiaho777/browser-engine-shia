/**
 * RFC 0036 — `<canvas>` + `getContext("webgl")` end-to-end: a guest script
 * drives the software GL device (GLSL compile → vertex shading → barycentric
 * raster → depth/blend → framebuffer); the framebuffer rides the same
 * `imageOf` canvas channel as Canvas 2D into the rendered page PNG.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";

import { loadCanvasKit } from "@browser-engine/backend";
import { createNativeWebGLDevice, nativeWebGLMode } from "@browser-engine/gpu";
import { decodePng } from "@browser-engine/test-harness";

import { loadPage } from "./page.js";

const VIEWPORT = { width: 800, height: 600, devicePixelRatio: 1 };

function pixelAt(png: Uint8Array, w: number, x: number, y: number): [number, number, number, number] {
  const d = decodePng(png).data;
  const i = (y * w + x) * 4;
  return [d[i]!, d[i + 1]!, d[i + 2]!, d[i + 3]!];
}

void test("a guest WebGL triangle paints into the rendered page PNG", async () => {
  const html = `<!doctype html><title>t</title><body style="margin:0">
    <canvas id="c" width="64" height="64"></canvas>
    <script>
      const gl = document.getElementById("c").getContext("webgl");
      const vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs, "attribute vec2 p; void main(){ gl_Position=vec4(p,0.,1.); }");
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs, "precision mediump float; void main(){ gl_FragColor=vec4(1.,0.,0.,1.); }");
      gl.compileShader(fs);
      const pr = gl.createProgram();
      gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr);
      gl.useProgram(pr);
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, 0,1]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(pr, "p");
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      gl.enableVertexAttribArray(loc);
      gl.clearColor(0,0,1,1); gl.clear(gl.COLOR_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    </script></body>`;
  const page = await loadPage(html, { viewport: VIEWPORT, runScripts: true });
  assert.ok(page !== null && page.pngBytes !== undefined);
  // Locate the painted canvas box by its blue clear color, then assert
  // relative to it (inline canvas can shift with the text run before it).
  const d = decodePng(page.pngBytes).data;
  let cx = -1;
  let cy = -1;
  outer: for (let y = 0; y < 120; y++) {
    for (let x = 0; x < 160; x++) {
      const i = (y * VIEWPORT.width + x) * 4;
      if (d[i] === 0 && d[i + 1] === 0 && d[i + 2] === 255 && d[i + 3] === 255) {
        cx = x;
        cy = y;
        break outer;
      }
    }
  }
  assert.ok(cx >= 0 && cy >= 0, "blue-cleared canvas should appear in the PNG");
  // bottom-center of the canvas: inside the triangle → red.
  const inside = pixelAt(page.pngBytes, VIEWPORT.width, cx + 30, cy + 55);
  assert.deepEqual(inside, [255, 0, 0, 255], `inside px ${inside.join(",")}`);
  // top-left of the canvas box: outside the triangle → blue clear color.
  const outside = pixelAt(page.pngBytes, VIEWPORT.width, cx, cy);
  assert.deepEqual(outside, [0, 0, 255, 255], `outside px ${outside.join(",")}`);
});

void test("varyings + depth test reach the page PNG (gradient, nearer wins)", async () => {
  const html = `<!doctype html><title>t</title><body style="margin:0">
    <canvas id="c" width="32" height="32"></canvas>
    <script>
      const gl = document.getElementById("c").getContext("webgl");
      const vs = gl.createShader(gl.VERTEX_SHADER);
      gl.shaderSource(vs,
        "attribute vec4 p; attribute vec3 c; varying vec3 v; void main(){ v=c; gl_Position=p; }");
      gl.compileShader(vs);
      const fs = gl.createShader(gl.FRAGMENT_SHADER);
      gl.shaderSource(fs,
        "precision mediump float; varying vec3 v; void main(){ gl_FragColor=vec4(v,1.); }");
      gl.compileShader(fs);
      const pr = gl.createProgram();
      gl.attachShader(pr, vs); gl.attachShader(pr, fs); gl.linkProgram(pr);
      gl.useProgram(pr);
      gl.enable(gl.DEPTH_TEST);
      const b = gl.createBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      // two overlapping tris: far blue, near green — near must win.
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([
        -1,-1, 0.6,1,  0,0,1,   1,-1, 0.6,1,  0,0,1,   0,1, 0.6,1,  0,0,1,
        -1,-1, 0.0,1,  0,1,0,   1,-1, 0.0,1,  0,1,0,   0,1, 0.0,1,  0,1,0,
      ]), gl.STATIC_DRAW);
      const pl = gl.getAttribLocation(pr, "p");
      const cl = gl.getAttribLocation(pr, "c");
      gl.vertexAttribPointer(pl, 4, gl.FLOAT, false, 28, 0);
      gl.enableVertexAttribArray(pl);
      gl.vertexAttribPointer(cl, 3, gl.FLOAT, false, 28, 16);
      gl.enableVertexAttribArray(cl);
      gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
      gl.drawArrays(gl.TRIANGLES, 0, 6);
    </script></body>`;
  const page = await loadPage(html, { viewport: VIEWPORT, runScripts: true });
  assert.ok(page !== null);
  const p = pixelAt(page.pngBytes, VIEWPORT.width, 16, 26);
  assert.ok(p[1] > 150 && p[0] < 60, `near green should win, got ${p.join(",")}`);
});

void test("hardware WebGL renders an HTTP page and exports its drawing buffers", async (t) => {
  const device = createNativeWebGLDevice(4, 4);
  if (device === null) {
    if (nativeWebGLMode() === "hardware") assert.fail("hardware WebGL was requested but no driver was available");
    t.skip("No optional ANGLE hardware driver");
    return;
  }
  t.diagnostic(device.renderer);
  device.dispose();
  await loadCanvasKit();

  const html = `<!doctype html><title>pending</title>
    <style>body{margin:0}canvas{display:block}#copy{position:absolute;top:24px;left:0}</style>
    <canvas id="gpu" width="32" height="12"></canvas><canvas id="copy" width="4" height="4"></canvas>
    <script>
      const c = document.getElementById("gpu");
      const gl = c.getContext("webgl", { preserveDrawingBuffer: true, failIfMajorPerformanceCaveat: true });
      function check(result, message) { if (!result) { document.title = message; throw new Error(message); } }
      check(gl instanceof WebGLRenderingContext, "context");
      check(c.getContext("experimental-webgl") === gl && c.getContext("2d") === null, "mode");
      check(gl.getExtension("STACKGL_destroy_context") === null &&
            gl.getSupportedExtensions().every(name => !name.startsWith("STACKGL_")), "native extensions");
      c.setAttribute("height", "16");
      check(gl.drawingBufferWidth === 32 && gl.drawingBufferHeight === 16, "resize");
      gl.clearColor(0, 0, 1, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
      const shader = (type, source) => {
        const value = gl.createShader(type);
        check(Object.getOwnPropertyNames(value).length === 0, "opaque shader handle");
        gl.shaderSource(value, source);
        gl.compileShader(value);
        check(gl.getShaderParameter(value, gl.COMPILE_STATUS), gl.getShaderInfoLog(value));
        return value;
      };
      const program = gl.createProgram();
      const vertex = shader(gl.VERTEX_SHADER, "void main(){gl_Position=vec4(0.,0.,0.,1.);gl_PointSize=32.;}");
      gl.attachShader(program, vertex);
      gl.attachShader(program, shader(gl.FRAGMENT_SHADER, "precision mediump float;void main(){gl_FragColor=vec4(1.,0.,0.,1.);}"));
      gl.linkProgram(program);
      check(gl.getProgramParameter(program, gl.LINK_STATUS), "link");
      check(gl.getAttachedShaders(program).length === 2, "attached shaders");
      gl.useProgram(program);
      gl.viewport(0, 0, 32, 16);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, 0, 32, 8);
      gl.drawArrays(gl.POINTS, 0, 1);
      gl.disable(gl.SCISSOR_TEST);
      const pixel = new Uint8Array(4);
      gl.readPixels(16, 2, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      check(pixel.join() === "255,0,0,255", "shader output");
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      const output = document.getElementById("copy").getContext("2d");
      const source = output.createImageData(1, 1);
      source.data.set([13, 29, 47, 255]);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      const fb = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fb);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      check(gl.checkFramebufferStatus(gl.FRAMEBUFFER) === gl.FRAMEBUFFER_COMPLETE, "texture framebuffer");
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      check(pixel.join() === "13,29,47,255", "DOM-source upload");
      check(c.toDataURL().startsWith("data:image/png;base64,iVBORw0KGgo"), "PNG export");
      check(gl.getParameter(gl.FRAMEBUFFER_BINDING) === fb && gl.getError() === gl.NO_ERROR, "readback restores framebuffer");
      const rgb = output.createImageData(2, 1);
      rgb.data.set([11, 22, 33, 1, 41, 59, 79, 2]);
      gl.bindTexture(gl.TEXTURE_2D, gl.createTexture());
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGB, gl.RGB, gl.UNSIGNED_BYTE, rgb);
      const sampler = gl.createProgram();
      gl.attachShader(sampler, vertex);
      gl.attachShader(sampler, shader(gl.FRAGMENT_SHADER,
        "precision mediump float;uniform sampler2D image;void main(){gl_FragColor=texture2D(image,vec2(.75,.5));}"));
      gl.linkProgram(sampler);
      gl.useProgram(sampler);
      gl.viewport(0, 0, 1, 1);
      gl.drawArrays(gl.POINTS, 0, 1);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      check(pixel.join() === "41,59,79,255", "aligned RGB upload");
      gl.texSubImage2D(gl.TEXTURE_2D, 0, 1, 0, gl.RGB, gl.UNSIGNED_BYTE, source);
      gl.drawArrays(gl.POINTS, 0, 1);
      gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, pixel);
      check(pixel.join() === "13,29,47,255", "texture sub-upload");
      const off = new OffscreenCanvas(4, 4);
      const offgl = off.getContext("webgl", { failIfMajorPerformanceCaveat: true });
      offgl.clearColor(0, 1, 0, 1);
      offgl.clear(offgl.COLOR_BUFFER_BIT);
      output.drawImage(off.transferToImageBitmap(), 0, 0);
      check(output.getImageData(0, 0, 1, 1).data.join() === "0,255,0,255", "bitmap copy");
      offgl.readPixels(0, 0, 1, 1, offgl.RGBA, offgl.UNSIGNED_BYTE, pixel);
      check(pixel.join() === "0,0,0,0", "transferred drawing buffer");
      document.title = "hardware WebGL verified";
    </script>`;
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", resolve); });
  try {
    const address = server.address();
    assert.ok(address !== null && typeof address === "object");
    const page = await loadPage(`http://127.0.0.1:${address.port}/hardware`, { viewport: VIEWPORT, runScripts: true, keepAlive: true });
    assert.ok(page !== null);
    try {
      assert.equal(page.title, "hardware WebGL verified", page.frame.scriptError ?? undefined);
      assert.deepEqual(pixelAt(page.pngBytes, VIEWPORT.width, 16, 2), [0, 0, 255, 255]);
      assert.deepEqual(pixelAt(page.pngBytes, VIEWPORT.width, 16, 13), [255, 0, 0, 255]);
      assert.deepEqual(pixelAt(page.pngBytes, VIEWPORT.width, 2, 26), [0, 255, 0, 255]);
    } finally {
      page.runtime?.disposeWorkers?.();
    }
  } finally {
    await new Promise<void>((resolve, reject) => { server.close((error) => { if (error) reject(error); else resolve(); }); });
  }
});
