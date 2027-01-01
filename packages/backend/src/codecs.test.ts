/**
 * `codecs.ts` — the Skia-backed image decode surface (RFC 0007).
 *
 * Fixtures are self-produced: PNG via the in-repo encoder, JPEG/WebP/ICO as
 * small embedded base64 constants (generated once with jpeg-js/cwebp/magick —
 * no host-tool dependency at test time), GIF/BMP hand-constructed byte-for-byte
 * below. AVIF is sniffed but its decode is build-dependent and NOT claimed here.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { presentedImage, rasterImageViewport } from "@browser-engine/ir";

import { createSurface } from "./surface.js";
import { encodeSurfaceToPng } from "./png.js";
import {
  decodeImageBytes,
  decodeImageBytesAsync,
  pngIsAnimated,
  sniffImageFormat,
} from "./codecs.js";
import { loadCanvasKit } from "./skia.js";
import { rasterImageBodyComplete, readRasterImageHeader } from "./raster-header.js";

function fromBase64(b64: string): Uint8Array {
  return Uint8Array.from(Buffer.from(b64, "base64"));
}

/** A 4×4 opaque tile PNG written by the in-repo encoder. */
function pngFixture(): Uint8Array {
  const surface = createSurface(4, 4);
  for (let y = 0; y < 4; y += 1) {
    for (let x = 0; x < 4; x += 1) {
      const i = (y * 4 + x) * 4;
      surface.pixels[i] = 255;
      surface.pixels[i + 1] = x * 64;
      surface.pixels[i + 2] = y * 64;
      surface.pixels[i + 3] = 255;
    }
  }
  return encodeSurfaceToPng(surface);
}

/** 8×8 JPEG (jpeg-js encode of a gradient; lossy — we assert size only). */
const JPEG = fromBase64(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wCEAAMCAgMCAgMDAwMEAwMEBQgFBQQEBQoHBwYIDAoMDAsKCwsNDhIQDQ4RDgsLEBYQERMUFRUVDA8XGBYUGBIUFRQBAwQEBQQFCQUFCRQNCw0UFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFBQUFP/AABEIAAgACAMBEQACEQEDEQH/xAGiAAABBQEBAQEBAQAAAAAAAAAAAQIDBAUGBwgJCgsQAAIBAwMCBAMFBQQEAAABfQECAwAEEQUSITFBBhNRYQcicRQygZGhCCNCscEVUtHwJDNicoIJChYXGBkaJSYnKCkqNDU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6g4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2drh4uPk5ebn6Onq8fLz9PX29/j5+gEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoLEQACAQIEBAMEBwUEBAABAncAAQIDEQQFITEGEkFRB2FxEyIygQgUQpGhscEJIzNS8BVictEKFiQ04SXxFxgZGiYnKCkqNTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqCg4SFhoeIiYqSk5SVlpeYmZqio6Slpqeoqaqys7S1tre4ubrCw8TFxsfIycrS09TV1tfY2dri4+Tl5ufo6ery8/T19vf4+fr/2gAMAwEAAhEDEQA/AOZ+FH7Kn+p/0P0/hr1c54w394jw249+D3z/AP/Z",
);

/** 8×8 WebP (cwebp of a flat tile). */
const WEBP = fromBase64(
  "UklGRjoAAABXRUJQVlA4IC4AAACwAQCdASoIAAgAAgA0JaACdLoABDAAAP7sl4/4DdfFtMv/sZv/ozf/Rm/rKAAA",
);

/** 8×8 ICO wrapping a BGRA bitmap (magick of a flat tile). */
const ICO = fromBase64(
  "AAABAAEACAgAAAEAIABIAQAAFgAAACgAAAAIAAAAEAAAAAEAIAAAAAAAAAEAAAAAAAAAAAAAAAAAAAAAAABm5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/ZuYz/2bmM/9m5jP/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=",
);

/** Minimal GIF89a: 2×1, two opaque pixels. */
const GIF = fromBase64("R0lGODlhAgABAPAAAP///wAAACH5BAEAAAAALAAAAAACAAEAAAICRAEAOw==");

void test("raster headers publish dimensions before the compressed pixels, including JPEG orientation", async () => {
  for (const [bytes, prefix, width, height] of [
    [pngFixture(), 43, 4, 4], [WEBP, 30, 8, 8], [GIF, 38, 2, 1],
  ] as const) {
    const header = readRasterImageHeader(bytes.subarray(0, prefix));
    assert.ok(header);
    assert.deepEqual([header.width, header.height], [width, height]);
    assert.equal(rasterImageBodyComplete(header, bytes.subarray(0, prefix), prefix), false);
    assert.equal(rasterImageBodyComplete(header, bytes, bytes.length), true);
  }

  const orientation = Buffer.from("ffe1002245786966000049492a0008000000010012010300010000000600000000000000", "hex");
  const rotated = Buffer.concat([JPEG.subarray(0, 2), orientation, JPEG.subarray(2)]);
  const startOfFrame = rotated.indexOf(Buffer.from([0xff, 0xc0]));
  rotated.writeUInt16BE(4, startOfFrame + 5);
  const firstScan = rotated.indexOf(Buffer.from([0xff, 0xda]));
  assert.equal(readRasterImageHeader(rotated.subarray(0, firstScan + 3)), undefined);
  assert.deepEqual(readRasterImageHeader(rotated.subarray(0, firstScan + 16)), { format: "jpeg", width: 4, height: 8 });
  const final = await decodeImageBytesAsync(rotated);
  assert.deepEqual([final?.width, final?.height], [4, 8]);

  const damaged = pngFixture();
  damaged[29] = damaged[29]! ^ 1;
  assert.equal(readRasterImageHeader(damaged.subarray(0, 43)), null);
});

/** Hand-constructed 2×2 24bpp BMP (bottom-up rows). */
function bmpFixture(): Uint8Array {
  const w = 2, h = 2;
  const rowSize = 8; // 2px × 3B padded to 4
  const b = Buffer.alloc(54 + rowSize * h);
  b.write("BM");
  b.writeUInt32LE(b.length, 2);
  b.writeUInt32LE(54, 10); // pixel-data offset
  b.writeUInt32LE(40, 14); // BITMAPINFOHEADER
  b.writeInt32LE(w, 18);
  b.writeInt32LE(h, 22); // positive = bottom-up
  b.writeUInt16LE(1, 26); // planes
  b.writeUInt16LE(24, 28); // bpp
  for (let i = 0; i < w * h; i += 1) {
    b[54 + i * 3] = 64; // B
    b[54 + i * 3 + 1] = 128; // G
    b[54 + i * 3 + 2] = 255; // R
  }
  return new Uint8Array(b);
}

void test("sniffImageFormat recognizes every supported container", () => {
  assert.equal(sniffImageFormat(pngFixture()), "png");
  assert.equal(sniffImageFormat(JPEG), "jpeg");
  assert.equal(sniffImageFormat(WEBP), "webp");
  assert.equal(sniffImageFormat(GIF), "gif");
  assert.equal(sniffImageFormat(bmpFixture()), "bmp");
  assert.equal(sniffImageFormat(ICO), "ico");
  assert.equal(sniffImageFormat(new Uint8Array([1, 2, 3, 4])), undefined);
  assert.equal(sniffImageFormat(new Uint8Array()), undefined);
});

void test("decodeImageBytesAsync decodes png/jpeg/webp/gif/bmp/ico through Skia", async () => {
  await loadCanvasKit();
  const cases: [string, Uint8Array, number, number][] = [
    ["png", pngFixture(), 4, 4],
    ["jpeg", JPEG, 8, 8],
    ["webp", WEBP, 8, 8],
    ["gif", GIF, 2, 1],
    ["bmp", bmpFixture(), 2, 2],
    ["ico", ICO, 8, 8],
  ];
  for (const [format, bytes, w, h] of cases) {
    const decoded = await decodeImageBytesAsync(bytes);
    assert.ok(decoded !== undefined, `${format} decodes`);
    assert.equal(decoded.width, w, `${format} width`);
    assert.equal(decoded.height, h, `${format} height`);
    assert.equal(decoded.pixels.length, w * h * 4);
    assert.equal(decoded.format, format);
    assert.equal(decoded.frames, undefined, `${format} still has no frame list`);
  }
});

/**
 * Two full-frame GIF89a pictures, 2×1, delays of 100ms.
 * Frame 0 is red/red, frame 1 is blue/blue. Netscape loop count 0 (forever).
 */
function twoFrameGif(): Uint8Array {
  const minCodeSize = 2;
  const clearCode = 1 << minCodeSize;
  const eoiCode = clearCode + 1;

  function lzw(indices: readonly number[]): Uint8Array {
    let codeSize = minCodeSize + 1;
    let nextCode = eoiCode + 1;
    const dict = new Map<string, number>();
    const reset = (): void => {
      dict.clear();
      codeSize = minCodeSize + 1;
      nextCode = eoiCode + 1;
    };
    reset();
    const bytes: number[] = [];
    let acc = 0;
    let bits = 0;
    const write = (code: number): void => {
      acc |= code << bits;
      bits += codeSize;
      while (bits >= 8) {
        bytes.push(acc & 0xff);
        acc >>= 8;
        bits -= 8;
      }
    };
    write(clearCode);
    const first = indices[0];
    if (first === undefined) return new Uint8Array();
    let prefix = first;
    for (let i = 1; i < indices.length; i += 1) {
      const k = indices[i] ?? 0;
      const key = `${String(prefix)},${String(k)}`;
      const found = dict.get(key);
      if (found !== undefined) {
        prefix = found;
        continue;
      }
      write(prefix);
      if (nextCode < 4096) {
        dict.set(key, nextCode);
        nextCode += 1;
        if (nextCode === 1 << codeSize && codeSize < 12) codeSize += 1;
      } else {
        write(clearCode);
        reset();
      }
      prefix = k;
    }
    write(prefix);
    write(eoiCode);
    if (bits > 0) bytes.push(acc & 0xff);
    const blocks: number[] = [minCodeSize];
    for (let i = 0; i < bytes.length; i += 255) {
      const slice = bytes.slice(i, i + 255);
      blocks.push(slice.length, ...slice);
    }
    blocks.push(0);
    return Uint8Array.from(blocks);
  }

  function frame(indices: readonly number[], delayCs: number): Uint8Array {
    const image = lzw(indices);
    const gce = Uint8Array.from([
      0x21, 0xf9, 0x04,
      0x08, // disposal 2: replace the canvas, so frames do not composite
      delayCs & 0xff, (delayCs >> 8) & 0xff,
      0x00, 0x00,
    ]);
    const descriptor = Uint8Array.from([
      0x2c,
      0x00, 0x00, 0x00, 0x00,
      0x02, 0x00, 0x01, 0x00,
      0x00,
    ]);
    const out = new Uint8Array(gce.length + descriptor.length + image.length);
    out.set(gce, 0);
    out.set(descriptor, gce.length);
    out.set(image, gce.length + descriptor.length);
    return out;
  }

  const header = Uint8Array.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61,
    0x02, 0x00, 0x01, 0x00,
    0xf1, // global color table, 4 entries
    0x00, 0x00,
    0x00, 0x00, 0x00,
    0xff, 0x00, 0x00,
    0x00, 0x00, 0xff,
    0xff, 0xff, 0xff,
    0x21, 0xff, 0x0b,
    ..."NETSCAPE2.0".split("").map((ch) => ch.charCodeAt(0)),
    0x03, 0x01, 0x00, 0x00, 0x00,
  ]);
  const a = frame([1, 1], 10);
  const b = frame([2, 2], 10);
  const out = new Uint8Array(header.length + a.length + b.length + 1);
  out.set(header, 0);
  out.set(a, header.length);
  out.set(b, header.length + a.length);
  out[out.length - 1] = 0x3b;
  return out;
}

const APNG = fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAACGFjVEwAAAACAAAAAPONk3AAAAAaZmNUTAAAAAAAAAACAAAAAQAAAAAAAAAAAAoAZAAAzLBhQgAAAA5JREFUeJxj+M/A8B+EARH3A/3jxfXvAAAAGmZjVEwAAAABAAAAAgAAAAEAAAAAAAAAAAAZAGQAAHCDZsQAAAASZmRBVAAAAAJ4nGNgYPj/H4QBDfsD/a6UELEAAAAASUVORK5CYII=",
);

void test("pngIsAnimated identifies control chunks without matching text payloads", () => {
  assert.equal(pngIsAnimated(pngFixture()), false);
  assert.equal(pngIsAnimated(GIF), false);
  const marked = fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAAEHRFWHREZXNjcmlwdGlvbgBhY1RMl4Z5eAAAAA5JREFUeJxj+M/A8B+EARH3A/3jxfXvAAAAAElFTkSuQmCC");
  assert.equal(pngIsAnimated(marked), false);
  assert.equal(pngIsAnimated(APNG), true);
  assert.equal(pngIsAnimated(APNG.subarray(0, 45)), false);
});

void test("APNG keeps full frames and their original delays", async () => {
  const image = await decodeImageBytesAsync(APNG);
  assert.ok(image?.frames !== undefined);
  assert.deepEqual(image.frames.map(({ delayMs }) => delayMs), [100, 250]);
  assert.deepEqual([...image.frames[0]!.pixels], [255, 0, 0, 255, 255, 0, 0, 255]);
  assert.deepEqual([...image.frames[1]!.pixels], [0, 0, 255, 255, 0, 0, 255, 255]);
  assert.equal(image.loopCount, undefined);
});

void test("APNG composes subframes, restores previous pixels and excludes a separate default image", async () => {
  const bytes = fromBase64(
    "iVBORw0KGgoAAAANSUhEUgAAAAIAAAABCAYAAAD0In+KAAAACGFjVEwAAAAEAAAAApLDB/wAAAAMSURBVHicY2D4D4EAD/kD/dg5cUEAAAAaZmNUTAAAAAAAAAABAAAAAQAAAAAAAAAAAAEABQAAUSN37QAAABFmZEFUAAAAAXicY/jPwPAfAAUAAf/m9La/AAAAGmZjVEwAAAACAAAAAQAAAAEAAAAAAAAAAAABAAUCAfmE9hAAAAARZmRBVAAAAAN4nGNgYPjfAAACgwGAzbi3DAAAABpmY1RMAAAABAAAAAEAAAABAAAAAQAAAAAAAQAFAQCJ6jj/AAAAEWZkQVQAAAAFeJxjYPjP8B8ABAEB/wcqQ1wAAAAaZmNUTAAAAAYAAAABAAAAAQAAAAAAAAAAAAEABQAAvOkFlwAAABFmZEFUAAAAB3icY2Bg+P8fAAMCAf9x2Mu6AAAAAElFTkSuQmCC",
  );
  const image = await decodeImageBytesAsync(bytes);
  assert.equal(image?.loopCount, 2);
  assert.deepEqual(image?.frames?.map(({ delayMs }) => delayMs), [200, 200, 200, 200]);
  assert.deepEqual(image?.frames?.map(({ pixels }) => [...pixels]), [
    [255, 0, 0, 255, 0, 0, 0, 0],
    [127, 0, 128, 255, 0, 0, 0, 0],
    [255, 0, 0, 255, 0, 255, 0, 255],
    [0, 0, 255, 255, 0, 0, 0, 0],
  ]);

  const damaged = bytes.slice();
  const control = Buffer.from(damaged).indexOf("fcTL");
  assert.ok(control > 0);
  damaged[control + 4] = 1;
  const fallback = await decodeImageBytesAsync(damaged);
  assert.equal(fallback?.frames, undefined);
  assert.deepEqual(fallback?.pixels && [...fallback.pixels], [0, 255, 0, 255, 0, 255, 0, 255]);
});

void test("an animated GIF keeps every frame and its delay", async () => {
  await loadCanvasKit();
  const decoded = decodeImageBytes(twoFrameGif());
  assert.ok(decoded !== undefined, "the two-frame GIF decodes");
  assert.equal(decoded.width, 2);
  assert.equal(decoded.height, 1);
  assert.equal(decoded.frames?.length, 2);
  const frame0 = decoded.frames?.[0];
  const frame1 = decoded.frames?.[1];
  assert.ok(frame0 !== undefined && frame1 !== undefined);
  assert.equal(frame0.delayMs, 100);
  assert.equal(frame1.delayMs, 100);
  assert.equal(frame0.pixels[0], 255, "frame 0 is red");
  assert.equal(frame0.pixels[2], 0);
  assert.equal(frame1.pixels[2], 255, "frame 1 is blue");
  assert.equal(frame1.pixels[0], 0);
  assert.equal(decoded.pixels, frame0.pixels);
  assert.equal(decoded.loopCount, undefined, "Netscape loop 0 plays forever");
});

void test("decoded pixels are STRAIGHT-alpha RGBA (the DecodedImage contract)", async () => {
  // A semi-transparent pixel must read back alpha-preserving, NOT premultiplied.
  const surface = createSurface(1, 1);
  surface.pixels[0] = 255;
  surface.pixels[1] = 0;
  surface.pixels[2] = 0;
  surface.pixels[3] = 128; // straight-alpha 50%
  const png = encodeSurfaceToPng(surface);
  const decoded = await decodeImageBytesAsync(png);
  assert.ok(decoded !== undefined);
  assert.equal(decoded.pixels[0], 255, "R stays 255 — straight, not premul");
  assert.equal(decoded.pixels[3], 128, "alpha survives");
});

void test("decodeImageBytes (sync) works once the module is warm; garbage is rejected", async () => {
  await loadCanvasKit();
  const decoded = decodeImageBytes(WEBP);
  assert.ok(decoded !== undefined, "webp decodes synchronously when ck is warm");
  assert.equal(decoded.width, 8);
  assert.equal(decodeImageBytes(new Uint8Array([0, 1, 2, 3])), undefined);
  assert.equal(decodeImageBytes(new Uint8Array()), undefined);
});

void test("SVG images decode to intrinsic size and straight-alpha pixels", async () => {
  const svg = new TextEncoder().encode(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" width="4" height="3"><rect width="4" height="3" fill="red" opacity="0.5"/></svg>`);
  assert.equal(sniffImageFormat(svg), "svg");
  const decoded = await decodeImageBytesAsync(svg);
  assert.ok(decoded !== undefined);
  assert.deepEqual([decoded.width, decoded.height, decoded.format], [4, 3, "svg"]);
  assert.deepEqual(Array.from(decoded.pixels.subarray(0, 4)), [255, 0, 0, 128]);
  assert.deepEqual(decodeImageBytes(svg), decoded);
});

void test("SVG decodes a missing width or height from the viewBox without changing CSS selectors", async () => {
  const encode = (source: string) => new TextEncoder().encode(source);
  const cases = [
    { attribute: 'width="40"', missing: "height", viewBox: "-1 -1 8 3", width: 40, height: 15 },
    { attribute: 'height="16"', missing: "width", viewBox: "-1 -1 3 4", width: 12, height: 16 },
  ];
  for (const { attribute, missing, viewBox, width, height } of cases) {
    const source = encode(`<?xml version="1.0"?><svg xmlns="http://www.w3.org/2000/svg" ${attribute} viewBox="${viewBox}">
      <style>svg[${missing}] rect { fill: green }</style>
      <rect x="-1" y="-1" width="8" height="8" fill="red" opacity="0.5"/>
    </svg>`);
    for (const scale of [1, 2, 8192]) {
      const decoded = await decodeImageBytesAsync(source, scale);
      assert.ok(decoded);
      const actualScale = scale === 2 ? 2 : 1;
      assert.deepEqual([decoded.width, decoded.height], [width * actualScale, height * actualScale]);
      assert.deepEqual(decoded.intrinsicSize ?? { width: decoded.width, height: decoded.height }, { width, height });
      assert.equal(decoded.pixels.length, decoded.width * decoded.height * 4);
      assert.deepEqual([...decoded.pixels.subarray(0, 4)], [255, 0, 0, 128]);
      assert.deepEqual([...decoded.pixels.subarray(-4)], [255, 0, 0, 128]);
    }
  }
});

void test("alternating SVG images preserve independent raster dimensions and pixels", async () => {
  const encode = (width: number, height: number, fill: string): Uint8Array => new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
      <rect width="${width}" height="${height}" fill="${fill}"/>
    </svg>`,
  );
  const small = encode(40, 52, "blue");
  const large = encode(220, 80, "#e8bc70");
  const first = await decodeImageBytesAsync(small, 2);
  const second = await decodeImageBytesAsync(large, 2);
  assert.ok(first && second);
  assert.deepEqual([first.width, first.height, first.pixels.length], [80, 104, 80 * 104 * 4]);
  assert.deepEqual([second.width, second.height, second.pixels.length], [440, 160, 440 * 160 * 4]);
  assert.deepEqual(second.intrinsicSize, { width: 220, height: 80 });
  assert.deepEqual([...first.pixels.subarray(-4)], [0, 0, 255, 255]);
  assert.deepEqual([...second.pixels.subarray(-4)], [232, 188, 112, 255]);
  assert.deepEqual(await decodeImageBytesAsync(small, 2), first);
});

void test("SVG relative dimensions and the concrete drawing viewport remain independent", async () => {
  const encode = (attributes: string): Uint8Array => new TextEncoder().encode(
    `<svg xmlns="http://www.w3.org/2000/svg" ${attributes}>
      <rect width="100%" height="100%" fill="red"/>
      <rect x="4" y="4" width="10" height="10" fill="blue"/>
    </svg>`,
  );
  const square = await decodeImageBytesAsync(encode('viewBox="0 0 30 30"'));
  const percent = await decodeImageBytesAsync(encode('width="50%" height="50%"'));
  assert.ok(square && percent);
  assert.deepEqual(square.intrinsicSize, { width: 150, height: 150, aspectRatio: 1, relativeWidth: true, relativeHeight: true });
  assert.deepEqual(percent.intrinsicSize, { width: 300, height: 150, relativeWidth: true, relativeHeight: true });
  const squareTile = rasterImageViewport(square, 70, 50);
  const percentTile = rasterImageViewport(percent, 70, 50);
  assert.deepEqual([squareTile.width, squareTile.height, percentTile.width, percentTile.height], [70, 50, 70, 50]);
  const pixel = (image: typeof squareTile, x: number, y: number): number[] =>
    Array.from(image.pixels.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4));
  assert.deepEqual(pixel(squareTile, 0, 0), [0, 0, 0, 0]);
  assert.deepEqual(pixel(squareTile, 10, 0), [255, 0, 0, 255]);
  assert.deepEqual(pixel(percentTile, 20, 20), [0, 0, 255, 255]);
  assert.deepEqual(pixel(percentTile, 69, 49), [255, 0, 0, 255]);
  assert.equal(rasterImageViewport(square, 70, 50), squareTile);
});

void test("SVG root selectors and author cascade apply while external sheets stay unavailable", async () => {
  const source = new TextEncoder().encode(`<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10" id="icon">
    <style xmlns="http://www.w3.org/1999/xhtml">
      :root { background-color: red !important }
      #icon { background: green !important }
      :root > rect { fill: blue }
    </style>
    <link xmlns="http://www.w3.org/1999/xhtml" rel="stylesheet" href="https://example.test/foreign.css"/>
    <rect width="5" height="10"/>
  </svg>`);
  const image = await decodeImageBytesAsync(source);
  assert.ok(image);
  assert.deepEqual(Array.from(image.pixels.subarray(0, 4)), [0, 0, 255, 255]);
  assert.deepEqual(Array.from(image.pixels.subarray(-4)), [0, 128, 0, 255]);
});

void test("AVIF decodes in-process when the bundled Skia codec cannot decode it", async () => {
  const bytes = Buffer.from(
    "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAADybWV0YQAAAAAAAAAoaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAGxpYmF2aWYAAAAADnBpdG0AAAAAAAEAAAAeaWxvYwAAAABEAAABAAEAAAABAAABGgAAACEAAAAoaWluZgAAAAAAAQAAABppbmZlAgAAAAABAABhdjAxQ29sb3IAAAAAamlwcnAAAABLaXBjbwAAABRpc3BlAAAAAAAAAAQAAAADAAAAEHBpeGkAAAAAAwgICAAAAAxhdjFDgSAAAAAAABNjb2xybmNseAACAAIAAIAAAAAXaXBtYQAAAAAAAAABAAEEAQKDBAAAACltZGF0EgAKCDgEeYQICAJAMhMQAAAAD/iTrkq5Yr636DpzbraA",
    "base64",
  );
  assert.equal(sniffImageFormat(bytes), "avif");
  const data = bytes.indexOf("mdat") - 4;
  assert.equal(readRasterImageHeader(bytes.subarray(0, 20)), undefined);
  assert.equal(readRasterImageHeader(bytes.subarray(0, data - 1)), undefined);
  assert.deepEqual(readRasterImageHeader(bytes.subarray(0, data)), { format: "avif", width: 4, height: 3 });
  const compatibleBrand = Buffer.from(bytes.subarray(0, data));
  compatibleBrand.write("mif1", 8, "ascii");
  assert.deepEqual(readRasterImageHeader(compatibleBrand), { format: "avif", width: 4, height: 3 });
  compatibleBrand.write("avis", 8, "ascii");
  assert.equal(readRasterImageHeader(compatibleBrand), undefined);
  const image = await decodeImageBytesAsync(bytes);
  assert.ok(image);
  assert.deepEqual([image.width, image.height, image.format], [4, 3, "avif"]);
  assert.deepEqual([...image.pixels.subarray(0, 4)], [17, 159, 224, 255]);
});

void test("AVIF primary item crop, rotation and mirror share the early geometry and decoded pixel mapping", async () => {
  const fixtures = {
    "base": "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASEAAAArAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAABAAAAAKAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EgAAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAAzbWRhdAoGOBV/nbBAMiFEAADVnYdDKlvEfrnjDrK2hl7wsAvL3bbemVpNXzXusqU=",
    "rot90": "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAEDbWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASsAAAArAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAHRpcHJwAAAAVGlwY28AAAAUaXNwZQAAAAAAAABAAAAAKAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EgAAAAAAATY29scm5jbHgAAgACAAIAAAAACWlyb3QBAAAAGGlwbWEAAAAAAAAAAQABBQECgwSFAAAAM21kYXQKBjgVf52wQDIhRAAA1Z2HQypbxH654w6ytoZe8LALy9223plaTV817rKl",
    "mirror": "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAEDbWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAASsAAAArAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAHRpcHJwAAAAVGlwY28AAAAUaXNwZQAAAAAAAABAAAAAKAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EgAAAAAAATY29scm5jbHgAAgACAAIAAAAACWltaXIBAAAAGGlwbWEAAAAAAAAAAQABBQECgwSFAAAAM21kYXQKBjgVf52wQDIhRAAA1Z2HQypbxH654w6ytoZe8LALy9223plaTV817rKl",
    "crop-rotate-mirror": "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAE2bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAAV4AAAArAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAKdpcHJwAAAAhWlwY28AAAAUaXNwZQAAAAAAAABAAAAAKAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EgAAAAAAATY29scm5jbHgAAgACAAIAAAAAKGNsYXAAAAAoAAAAAQAAABgAAAAB////9AAAAAH////4AAAAAQAAAAlpcm90AQAAAAlpbWlyAAAAABppcG1hAAAAAAAAAAEAAQcBAoMEhYaHAAAAM21kYXQKBjgVf52wQDIhRAAA1Z2HQypbxH654w6ytoZe8LALy9223plaTV817rKl",
    "crop-centered": "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAEsbWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAAVQAAAArAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAJ1pcHJwAAAAfGlwY28AAAAUaXNwZQAAAAAAAABAAAAAKAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EgAAAAAAATY29scm5jbHgAAgACAAIAAAAAKGNsYXAAAAAoAAAAAQAAABgAAAABAAAAAAAAAAEAAAAAAAAAAQAAAAlpcm90AwAAABlpcG1hAAAAAAAAAAEAAQYBAoMEhYYAAAAzbWRhdAoGOBV/nbBAMiFEAADVnYdDKlvEfrnjDrK2hl7wsAvL3bbemVpNXzXusqU=",
    "pasp": "AAAAIGZ0eXBhdmlmAAAAAGF2aWZtaWYxbWlhZk1BMUEAAAEKbWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAATIAAAArAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAHtpcHJwAAAAW2lwY28AAAAUaXNwZQAAAAAAAABAAAAAKAAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EgAAAAAAATY29scm5jbHgAAgACAAIAAAAAEHBhc3AAAAACAAAAAQAAABhpcG1hAAAAAAAAAAEAAQUBAoMEBQAAADNtZGF0CgY4FX+dsEAyIUQAANWdh0MqW8R+ueMOsraGXvCwC8vdtt6ZWk1fNe6ypQ==",
  };
  const decoded = new Map<string, Awaited<ReturnType<typeof decodeImageBytesAsync>>>();
  const dimensions: Record<string, readonly [number, number]> = {
    base: [64, 40], rot90: [40, 64], mirror: [64, 40], "crop-rotate-mirror": [24, 40],
    "crop-centered": [40, 64], pasp: [64, 40],
  };
  for (const [name, encoded] of Object.entries(fixtures)) {
    const bytes = Buffer.from(encoded, "base64");
    const boundary = bytes.indexOf("mdat") - 4;
    const [width, height] = dimensions[name]!;
    assert.deepEqual(readRasterImageHeader(bytes.subarray(0, boundary)), { format: "avif", width, height });
    const image = await decodeImageBytesAsync(bytes);
    assert.ok(image);
    assert.deepEqual([image.width, image.height], [width, height]);
    decoded.set(name, image);
  }
  const base = decoded.get("base")!;
  const pixel = (image: NonNullable<typeof base>, x: number, y: number): number[] =>
    [...image.pixels.subarray((y * image.width + x) * 4, (y * image.width + x) * 4 + 4)];
  const rotated = decoded.get("rot90")!;
  const mirrored = decoded.get("mirror")!;
  const cropped = decoded.get("crop-rotate-mirror")!;
  const centered = decoded.get("crop-centered")!;
  for (const [x, y] of [[0, 0], [13, 9], [23, 39]] as const) {
    assert.deepEqual(pixel(rotated, x, y), pixel(base, base.width - 1 - y, x));
    assert.deepEqual(pixel(mirrored, x, y), pixel(base, base.width - 1 - x, y));
    assert.deepEqual(pixel(cropped, x, y), pixel(base, y, x));
    assert.deepEqual(pixel(centered, x, y), pixel(base, y, base.height - 1 - x));
  }
  assert.deepEqual(decoded.get("pasp")!.pixels, base.pixels);
});

void test("AVIF sequences publish track dimensions, defer frame decoding and honor finite repetitions", async () => {
  const bytes = Buffer.from("AAAALGZ0eXBhdmlzAAAAAGF2aXNhdmlmbXNmMWlzbzhtaWYxbWlhZk1BMUEAAAD5bWV0YQAAAAAAAAAvaGRscgAAAAAAAAAAcGljdAAAAAAAAAAAAAAAAFBpY3R1cmVIYW5kbGVyAAAAAA5waXRtAAAAAAABAAAAHmlsb2MAAAAARAAAAQABAAAAAQAAA9AAAAAgAAAAKGlpbmYAAAAAAAEAAAAaaW5mZQIAAAAAAQAAYXYwMUNvbG9yAAAAAGppcHJwAAAAS2lwY28AAAAUaXNwZQAAAAAAAAAIAAAABgAAABBwaXhpAAAAAAMICAgAAAAMYXYxQ4EgAAAAAAATY29scm5jbHgAAgACAAIAAAAAF2lwbWEAAAAAAAAAAQABBAECgwQAAAKjbW9vdgAAAGxtdmhkAAAAAAAAAAAAAAAAAAAD6AAAAlgAAQAAAQAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAAi90cmFrAAAAXHRraGQAAAADAAAAAAAAAAAAAAABAAAAAAAABLAAAAAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAgAAAAGAAAAAAAkZWR0cwAAABxlbHN0AAAAAQAAAAEAAAJYAAAAAAABAAAAAAGnbWRpYQAAACBtZGhkAAAAAAAAAAAAAAAAAAAoAAAAGABVxAAAAAAAL2hkbHIAAAAAAAAAAHBpY3QAAAAAAAAAAAAAAABQaWN0dXJlSGFuZGxlcgAAAAFQbWluZgAAABR2bWhkAAAAAQAAAAAAAAAAAAAAJGRpbmYAAAAcZHJlZgAAAAAAAAABAAAADHVybCAAAAABAAABEHN0YmwAAACMc3RzZAAAAAAAAAABAAAAfGF2MDEAAAAAAAAAAQAAAAAAAAAAAAAAAAAAAAAACAAGAEgAAABIAAAAAAAAAAEXTGF2YzYwLjMuMTAwIGxpYmFvbS1hdjEAAAAAAAAAAAAY//8AAAAMYXYxQ4EgAAAAAAAKZmllbAEAAAAAEGNjc3QAAAAAfAAAAAAAABhzdHRzAAAAAAAAAAEAAAADAAAIAAAAABRzdHNzAAAAAAAAAAEAAAABAAAAHHN0c2MAAAAAAAAAAQAAAAEAAAADAAAAAQAAACBzdHN6AAAAAAAAAAAAAAADAAAAIAAAABkAAAAcAAAAFHN0Y28AAAAAAAAAAQAAA9AAAABdbWRhdAoJIAAAARen/8wQMhMQAIAAAA/6QAx3sepIjQyns1N3MhcwA8CAAABGgAEA8ciroE9BCGqSi16nQDIaMAXBBAAARoABAAAAlY+ptrkpn6EWjWH9buA=", "base64");
  const boundary = bytes.indexOf("mdat") - 4;
  assert.equal(readRasterImageHeader(bytes.subarray(0, boundary - 1)), undefined);
  assert.deepEqual(readRasterImageHeader(bytes.subarray(0, boundary)), { format: "avif", width: 8, height: 6 });
  const image = await decodeImageBytesAsync(bytes);
  assert.ok(image?.animation);
  assert.equal(image.frames, undefined);
  assert.deepEqual(Array.from(image.animation.delaysMs), [200, 200, 200]);
  assert.equal(image.loopCount, 2);
  const color = (time: number): string => {
    const pixel = presentedImage(image, time).pixels;
    return pixel[0]! > 240 ? "red" : pixel[1]! > 100 ? "green" : pixel[2]! > 240 ? "blue" : "unknown";
  };
  assert.deepEqual([0, 210, 410, 610, 810, 1010, 1300, 2000].map(color),
    ["red", "green", "blue", "red", "green", "blue", "blue", "blue"]);
  const sample = presentedImage(image, 250);
  assert.equal(presentedImage(image, 270), sample);
  assert.equal(image.animation.pixelsAt(-1), undefined);
});
