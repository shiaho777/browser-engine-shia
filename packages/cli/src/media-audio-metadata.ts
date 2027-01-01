export type PortableAudioCodec = "mp3" | "flac" | "opus" | "vorbis";

export interface PortableAudioMetadata {
  readonly codec: PortableAudioCodec;
  readonly sampleRate: number;
  readonly channels: number;
  readonly frames: number;
  readonly mime: string;
  readonly dataStart: number;
}

function id3End(bytes: Buffer): number {
  if (bytes.length < 10 || bytes.toString("ascii", 0, 3) !== "ID3") return 0;
  const size = (bytes[6]! & 127) * 0x200000 + (bytes[7]! & 127) * 0x4000 + (bytes[8]! & 127) * 0x80 + (bytes[9]! & 127);
  return 10 + size + (bytes[3] === 4 && (bytes[5]! & 0x10) !== 0 ? 10 : 0);
}

const mpeg1Rates = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320];
const mpeg2Rates = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160];

function mpegFrame(data: Buffer, at: number) {
  if (at + 4 > data.length || data[at] !== 255 || (data[at + 1]! & 0xe6) !== 0xe2) return null;
  const version = (data[at + 1]! >> 3) & 3;
  if (version === 1) return null;
  const full = version === 3;
  const rate = [44100, 48000, 32000][(data[at + 2]! >> 2) & 3];
  const bitrate = (full ? mpeg1Rates : mpeg2Rates)[data[at + 2]! >> 4];
  if (rate === undefined || bitrate === undefined || bitrate === 0) return null;
  const sampleRate = rate / (full ? 1 : version === 2 ? 2 : 4);
  const channels = data[at + 3]! >> 6 === 3 ? 1 : 2;
  const length = Math.floor((full ? 144_000 : 72_000) * bitrate / sampleRate) + ((data[at + 2]! >> 1) & 1);
  if (length < 4 || at + length > data.length) return null;
  return { sampleRate, channels, length, samples: full ? 1152 : 576, crc: (data[at + 1]! & 1) === 0, full };
}

function mpegMetadata(data: Buffer, dataStart: number): PortableAudioMetadata | null {
  const first = mpegFrame(data, dataStart);
  if (first === null) return null;
  const info = dataStart + 4 + (first.crc ? 2 : 0) + (first.full ? first.channels === 1 ? 17 : 32 : first.channels === 1 ? 9 : 17);
  let frames = 0;
  if (info + 12 <= dataStart + first.length && ["Xing", "Info"].includes(data.toString("ascii", info, info + 4))) {
    const flags = data.readUInt32BE(info + 4);
    if ((flags & 1) !== 0) {
      frames = data.readUInt32BE(info + 8) * first.samples;
      const encoder = info + 12 + ((flags & 2) !== 0 ? 4 : 0) + ((flags & 4) !== 0 ? 100 : 0) + ((flags & 8) !== 0 ? 4 : 0);
      if (encoder + 24 <= dataStart + first.length && /^(LAME|Lavc|Lavf)/.test(data.toString("ascii", encoder, encoder + 4))) {
        const trim = data.readUIntBE(encoder + 21, 3);
        frames -= (trim >> 12) + (trim & 0xfff);
      }
    }
  }
  if (frames <= 0 || frames > data.byteLength * 1152 / 20) {
    frames = 0;
    for (let at = dataStart; at + 4 <= data.length;) {
      const frame = mpegFrame(data, at);
      if (frame === null || frame.sampleRate !== first.sampleRate || frame.channels !== first.channels) break;
      at += frame.length;
      frames += frame.samples;
    }
  }
  return frames > 0 ? { codec: "mp3", channels: first.channels, sampleRate: first.sampleRate, frames, mime: "audio/mpeg", dataStart } : null;
}

function flacMetadata(data: Buffer, dataStart: number): PortableAudioMetadata | null {
  if (dataStart + 42 > data.length || (data[dataStart + 4]! & 0x7f) !== 0 || data.readUIntBE(dataStart + 5, 3) !== 34) return null;
  const stream = data.readBigUInt64BE(dataStart + 18);
  const sampleRate = Number(stream >> 44n);
  const channels = Number((stream >> 41n) & 7n) + 1;
  const frames = Number(stream & 0xfffffffffn);
  return frames !== 0 && sampleRate > 0 && sampleRate <= 384_000 ? { codec: "flac", sampleRate, channels, frames, mime: "audio/flac", dataStart } : null;
}

function oggMetadata(data: Buffer): PortableAudioMetadata | null {
  let format: Omit<PortableAudioMetadata, "frames"> | undefined;
  let serial: number | undefined;
  let skip = 0;
  let granule = 0;
  let completed = 0;
  for (let at = 0; at + 27 <= data.length;) {
    if (data.toString("ascii", at, at + 4) !== "OggS" || data[at + 4] !== 0) break;
    const flags = data[at + 5]!;
    const pageId = data.readUInt32LE(at + 14);
    const body = at + 27 + data[at + 26]!;
    if (body > data.length) break;
    let end = body;
    for (let i = at + 27; i < body; i += 1) end += data[i]!;
    if (end > data.length) break;
    if ((flags & 2) !== 0 && serial === undefined) {
      let next: typeof format;
      if (end - body >= 19 && data.toString("ascii", body, body + 8) === "OpusHead") {
        next = { codec: "opus", sampleRate: 48_000, channels: data[body + 9]!, dataStart: 0, mime: "audio/ogg" };
        skip = data.readUInt16LE(body + 10);
      } else if (end - body >= 30 && data[body] === 1 && data.toString("ascii", body + 1, body + 7) === "vorbis") {
        next = { codec: "vorbis", sampleRate: data.readUInt32LE(body + 12), channels: data[body + 11]!, dataStart: 0, mime: "audio/ogg" };
        skip = 0;
      }
      if (next !== undefined && next.channels > 0 && next.channels <= 8 && next.sampleRate > 0 && next.sampleRate <= 384_000) {
        if (format !== undefined && (format.codec !== next.codec || format.channels !== next.channels || format.sampleRate !== next.sampleRate)) return null;
        format = next;
        serial = pageId;
        granule = 0;
      }
    }
    if (pageId === serial) {
      const position = Number(data.readBigInt64LE(at + 6));
      if (Number.isSafeInteger(position) && position >= 0) granule = position;
      if ((flags & 4) !== 0) { completed += Math.max(0, granule - skip); serial = undefined; }
    }
    at = end;
  }
  const frames = completed + (serial === undefined ? 0 : Math.max(0, granule - skip));
  return format !== undefined && frames > 0 ? { ...format, frames } : null;
}

export function portableAudioMetadata(bytes: Uint8Array): PortableAudioMetadata | null {
  const source = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const dataStart = id3End(source);
  if (dataStart >= source.length) return null;
  const tag = source.toString("ascii", dataStart, dataStart + 4);
  if (tag === "fLaC") return flacMetadata(source, dataStart);
  if (tag === "OggS" && dataStart === 0) return oggMetadata(source);
  return mpegMetadata(source, dataStart);
}
