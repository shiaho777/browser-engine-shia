import type { DecodedImage } from "@browser-engine/ir";

const reversed = Uint8Array.from({ length: 256 }, (_, value) => {
  let bits = 0;
  for (let i = 0; i < 8; i++) bits = (bits << 1) | ((value >> i) & 1);
  return bits;
});

export function encodeLosslessWebP({ width, height, pixels }: Pick<DecodedImage, "width" | "height" | "pixels">): Uint8Array | undefined {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1 || width > 16384 || height > 16384 ||
      pixels.length !== width * height * 4 || pixels.length > 256 * 1024 * 1024) return undefined;
  const channels = [1, 0, 2, 3];
  const varying = channels.filter(index => {
    for (let i = index + 4; i < pixels.length; i += 4) if (pixels[i] !== pixels[index]) return true;
    return false;
  });
  const data = Buffer.alloc(224 + width * height * varying.length);
  data.write("RIFF", 0);
  data.write("WEBPVP8L", 8);
  data[20] = 0x2f;
  const alpha = varying.includes(3) || pixels[3] !== 255;
  data.writeUInt32LE((width - 1) | ((height - 1) << 14) | (Number(alpha) << 28), 21);
  let bit = 25 * 8 + 3;
  const put = (value: number, length: number) => {
    const index = bit >>> 3;
    const offset = bit & 7;
    data[index] = data[index]! | (value << offset);
    if (offset + length > 8) data[index + 1] = value >>> (8 - offset);
    bit += length;
  };
  const single = (value: number) => {
    put(5, 3);
    put(value, 8);
  };
  for (const channel of channels) {
    if (!varying.includes(channel)) {
      single(pixels[channel]!);
      continue;
    }
    put(0, 1);
    put(8, 4);
    for (let i = 0; i < 12; i++) put(i === 2 || i === 11 ? 1 : 0, 3);
    put(0, 1);
    for (let i = 0; i < 32; i++) put(255, 8);
    if (channel === 1) bit += 24;
  }
  single(0);
  if (varying.length > 0) {
    for (let i = 0; i < pixels.length; i += 4) {
      for (let j = 0; j < varying.length; j++) put(reversed[pixels[i + varying[j]!]!]!, 8);
    }
  }
  const end = Math.ceil(bit / 8);
  const size = end + (end % 2);
  data.writeUInt32LE(size - 8, 4);
  data.writeUInt32LE(end - 20, 16);
  return data.subarray(0, size);
}
