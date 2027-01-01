export type MediaInterval = readonly [number, number];

export interface MovieBox {
  readonly type: string;
  readonly start: number;
  readonly body: number;
  readonly end: number;
}

interface FragmentTrack {
  readonly timescale: number;
  readonly type: "audio" | "video" | "other";
  readonly duration: number;
  readonly flags: number;
}

export interface FragmentSample {
  readonly track: number;
  readonly start: number;
  readonly end: number;
  readonly sync: boolean;
}

export type MovieTracks = ReadonlyMap<number, FragmentTrack>;

export function* movieBoxes(data: Buffer, start = 0, end = data.length): IterableIterator<MovieBox> {
  for (let at = start; at + 8 <= end;) {
    const narrow = data.readUInt32BE(at);
    const body = at + (narrow === 1 ? 16 : 8);
    if (body > end) return;
    const size = narrow === 0 ? end - at : narrow === 1 ? Number(data.readBigUInt64BE(at + 8)) : narrow;
    if (!Number.isSafeInteger(size) || size < body - at || size > end - at) return;
    const box = { start: at, body, end: at + size, type: data.toString("ascii", at + 4, at + 8) };
    yield box;
    at = box.end;
  }
}

function boxOf(data: Buffer, parent: MovieBox, type: string): MovieBox | undefined {
  for (const box of movieBoxes(data, parent.body, parent.end)) if (box.type === type) return box;
  return undefined;
}

export function movieTracks(data: Buffer, movie: MovieBox): MovieTracks {
  const tracks = new Map<number, FragmentTrack>();
  const defaults = new Map<number, Pick<FragmentTrack, "duration" | "flags">>();
  const extension = boxOf(data, movie, "mvex");
  if (extension !== undefined) for (const box of movieBoxes(data, extension.body, extension.end)) {
    if (box.type === "trex" && box.end - box.body >= 24) {
      defaults.set(data.readUInt32BE(box.body + 4), { duration: data.readUInt32BE(box.body + 12), flags: data.readUInt32BE(box.body + 20) });
    }
  }
  for (const track of movieBoxes(data, movie.body, movie.end)) {
    if (track.type !== "trak") continue;
    const header = boxOf(data, track, "tkhd");
    const media = boxOf(data, track, "mdia");
    if (header === undefined || media === undefined) continue;
    const clock = boxOf(data, media, "mdhd");
    const handler = boxOf(data, media, "hdlr");
    if (clock === undefined || handler === undefined || handler.end - handler.body < 12) continue;
    const trackIdOffset = header.body + (data[header.body] === 1 ? 20 : 12);
    const timescaleOffset = clock.body + (data[clock.body] === 1 ? 20 : 12);
    if (trackIdOffset + 4 > header.end || timescaleOffset + 4 > clock.end) continue;
    const trackId = data.readUInt32BE(trackIdOffset);
    const timescale = data.readUInt32BE(timescaleOffset);
    const kind = data.toString("ascii", handler.body + 8, handler.body + 12);
    if (trackId !== 0 && timescale !== 0) tracks.set(trackId, { timescale,
      type: kind === "vide" ? "video" : kind === "soun" ? "audio" : "other", ...(defaults.get(trackId) ?? { duration: 0, flags: 0 }),
    });
  }
  return tracks;
}

export function fragmentSamples(data: Buffer, fragment: MovieBox, tracks: MovieTracks, offset: number): FragmentSample[] {
  const samples: FragmentSample[] = [];
  for (const container of movieBoxes(data, fragment.body, fragment.end)) {
    if (container.type !== "traf") continue;
    const header = boxOf(data, container, "tfhd");
    const timestamp = boxOf(data, container, "tfdt");
    if (header === undefined || timestamp === undefined || header.body + 8 > header.end || timestamp.body + 8 > timestamp.end) {
      throw new RangeError("The movie fragment has no complete track header or timestamp");
    }
    const track = data.readUInt32BE(header.body + 4);
    const metadata = tracks.get(track);
    if (metadata === undefined || metadata.type === "other") continue;
    const flags = data.readUIntBE(header.body + 1, 3);
    const longTimestamp = data[timestamp.body] === 1;
    if (longTimestamp && timestamp.body + 12 > timestamp.end) throw new RangeError("Media decode time is truncated");
    let decode = longTimestamp ? Number(data.readBigUInt64BE(timestamp.body + 4)) : data.readUInt32BE(timestamp.body + 4);
    const shift = Math.round(offset * metadata.timescale);
    if (!Number.isSafeInteger(decode) || !Number.isSafeInteger(decode + shift)) throw new RangeError("Media decode time is out of range");
    const defaultDurationOffset = header.body + 8 + ((flags & 1) === 1 ? 8 : 0) + ((flags & 2) === 2 ? 4 : 0);
    const defaultFlagsOffset = defaultDurationOffset + ((flags & 8) === 8 ? 4 : 0) + ((flags & 16) === 16 ? 4 : 0);
    if ((flags & 8) === 8 && defaultDurationOffset + 4 > header.end || (flags & 32) === 32 && defaultFlagsOffset + 4 > header.end) {
      throw new RangeError("Fragment defaults are truncated");
    }
    const defaultDuration = (flags & 8) === 8 ? data.readUInt32BE(defaultDurationOffset) : metadata.duration;
    const defaultFlags = (flags & 32) === 32 ? data.readUInt32BE(defaultFlagsOffset) : metadata.flags;
    for (const run of movieBoxes(data, container.body, container.end)) {
      if (run.type !== "trun" || run.body + 8 > run.end) continue;
      const options = data.readUIntBE(run.body + 1, 3);
      const count = data.readUInt32BE(run.body + 4);
      if (samples.length + count > 200_000) throw new RangeError("Too many samples in one media fragment");
      let at = run.body + 8 + ((options & 1) === 1 ? 4 : 0);
      const firstFlags = (options & 4) === 4 && at + 4 <= run.end ? data.readUInt32BE(at) : defaultFlags;
      if ((options & 4) === 4) at += 4;
      const durationPresent = (options & 0x100) !== 0;
      const sizePresent = (options & 0x200) !== 0;
      const flagsPresent = (options & 0x400) !== 0;
      const compositionPresent = (options & 0x800) !== 0;
      const stride = (Number(durationPresent) + Number(sizePresent) + Number(flagsPresent) + Number(compositionPresent)) * 4;
      if (at + stride * count > run.end) throw new RangeError("Sample table is truncated");
      for (let i = 0; i < count; i += 1, at += stride) {
        const duration = durationPresent ? data.readUInt32BE(at) : defaultDuration;
        const startFlags = at + (Number(durationPresent) + Number(sizePresent)) * 4;
        const sampleFlags = flagsPresent ? data.readUInt32BE(startFlags) : i === 0 ? firstFlags : defaultFlags;
        const composition = compositionPresent ? (data[run.body] === 1 ? data.readInt32BE(at + stride - 4) : data.readUInt32BE(at + stride - 4)) : 0;
        const startTime = decode + composition + shift;
        if (duration > 0) samples.push({ track, start: startTime / metadata.timescale, end: (startTime + duration) / metadata.timescale,
          sync: metadata.type === "audio" || (sampleFlags & 0x10000) === 0,
        });
        decode += duration;
      }
    }
  }
  return samples;
}

export function relocatableVideoFragment(data: Buffer, fragment: MovieBox): boolean {
  let header = false;
  for (const container of movieBoxes(data, fragment.body, fragment.end)) {
    if (container.type !== "traf") continue;
    if (header) return false;
    const track = boxOf(data, container, "tfhd");
    const run = boxOf(data, container, "trun");
    if (!track || !run || track.body + 8 > track.end || run.body + 12 > run.end ||
        (data.readUIntBE(track.body + 1, 3) & 0x020001) !== 0x020000 ||
        (data.readUIntBE(run.body + 1, 3) & 1) === 0) return false;
    const first = fragment.start + data.readInt32BE(run.body + 8);
    if (first < fragment.end + 8 || first >= data.byteLength) return false;
    header = true;
  }
  return header;
}

export function shiftFragment(data: Buffer, fragment: MovieBox, tracks: MovieTracks, offset: number): boolean {
  if (offset === 0) return true;
  const shifts: { at: number; value: number; long: boolean }[] = [];
  for (const container of movieBoxes(data, fragment.body, fragment.end)) {
    if (container.type !== "traf") continue;
    const header = boxOf(data, container, "tfhd");
    const timestamp = boxOf(data, container, "tfdt");
    if (header === undefined || timestamp === undefined || header.body + 8 > header.end || timestamp.body + 8 > timestamp.end) return false;
    const track = tracks.get(data.readUInt32BE(header.body + 4));
    if (track === undefined) continue;
    const long = data[timestamp.body] === 1;
    if (long && timestamp.body + 12 > timestamp.end) return false;
    const at = timestamp.body + 4;
    const value = (long ? Number(data.readBigUInt64BE(at)) : data.readUInt32BE(at)) + Math.round(offset * track.timescale);
    if (!Number.isSafeInteger(value) || value < 0 || (!long && value > 0xffffffff)) return false;
    shifts.push({ at, value, long });
  }
  for (const { at, long, value } of shifts) {
    if (long) data.writeBigUInt64BE(BigInt(value), at);
    else data.writeUInt32BE(value, at);
  }
  return true;
}

export function shiftSegmentIndex(data: Buffer, box: MovieBox, offset: number): boolean {
  if (offset === 0) return true;
  const wide = data[box.body] === 1;
  const at = box.body + 12;
  if (at + (wide ? 8 : 4) > box.end) return false;
  const scale = data.readUInt32BE(box.body + 8);
  const value = (wide ? Number(data.readBigUInt64BE(at)) : data.readUInt32BE(at)) + Math.round(offset * scale);
  if (scale === 0 || !Number.isSafeInteger(value) || value < 0 || (!wide && value > 0xffffffff)) return false;
  if (wide) data.writeBigUInt64BE(BigInt(value), at);
  else data.writeUInt32BE(value, at);
  return true;
}

export function mergeTimeline(intervals: readonly MediaInterval[], sampleClock = false): MediaInterval[] {
  const merged: [number, number][] = [];
  for (const [start, end] of [...intervals].sort((a, b) => a[0] - b[0])) {
    if (!(end > start)) continue;
    const tail = merged.at(-1);
    const tolerance = sampleClock && tail !== undefined ? Math.min(0.001, (end - start) / 8, (tail[1] - tail[0]) / 8) : 1e-6;
    if (tail !== undefined && start <= tail[1] + tolerance) tail[1] = Math.max(tail[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

export function intersectTimelines(first: readonly MediaInterval[], second: readonly MediaInterval[]): MediaInterval[] {
  const result: MediaInterval[] = [];
  let i = 0;
  let j = 0;
  while (i < first.length && j < second.length) {
    const a = first[i]!;
    const b = second[j]!;
    const start = Math.max(a[0], b[0]);
    const end = Math.min(a[1], b[1]);
    if (end > start) result.push([start, end]);
    if (a[1] <= b[1]) i += 1;
    else j += 1;
  }
  return result;
}
