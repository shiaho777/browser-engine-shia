export interface MediaRegion {
  readonly slot: number;
  readonly version: number;
  readonly bytes: number;
}

type Allocate = (bytes: number, video: boolean) => [SharedArrayBuffer, number, number] | undefined;
let acquire: Allocate | undefined;
const regions = new WeakMap<SharedArrayBuffer, MediaRegion>();

export function setMediaAllocator(allocate: Allocate): void {
  acquire = allocate;
}

export function mediaStorage(bytes: number, video: boolean): SharedArrayBuffer {
  const allocation = acquire?.(bytes, video);
  if (!allocation) return new SharedArrayBuffer(bytes);
  const [buffer, slot, version] = allocation;
  regions.set(buffer, { slot, version, bytes });
  return buffer;
}

export function mediaRegion(buffer: SharedArrayBuffer): MediaRegion | undefined {
  return regions.get(buffer);
}
