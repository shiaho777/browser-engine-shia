import type { ImageIntrinsicSize } from "@browser-engine/ir";

interface Box {
  readonly type: string;
  readonly start: number;
  readonly end: number;
}

export interface AvifImageGeometry {
  readonly encoded: ImageIntrinsicSize;
  readonly aperture?: ImageIntrinsicSize;
  readonly rotation: number;
  readonly mirror?: number;
}

function cleanAperture(bytes: DataView, box: Box, encoded: ImageIntrinsicSize): ImageIntrinsicSize | undefined {
  if (box.end - box.start !== 32) return undefined;
  const widthN = bytes.getInt32(box.start);
  const widthD = bytes.getInt32(box.start + 4);
  const heightN = bytes.getInt32(box.start + 8);
  const heightD = bytes.getInt32(box.start + 12);
  const xN = bytes.getInt32(box.start + 16);
  const xD = bytes.getInt32(box.start + 20);
  const yN = bytes.getInt32(box.start + 24);
  const yD = bytes.getInt32(box.start + 28);
  if (widthN <= 0 || widthD <= 0 || heightN <= 0 || heightD <= 0 || xD <= 0 || yD <= 0 ||
      widthN % widthD !== 0 || heightN % heightD !== 0) return undefined;
  const width = widthN / widthD;
  const height = heightN / heightD;
  if (width > encoded.width || height > encoded.height ||
      2n * BigInt(xN) !== BigInt(width - encoded.width) * BigInt(xD) ||
      2n * BigInt(yN) !== BigInt(height - encoded.height) * BigInt(yD)) return undefined;
  return width === encoded.width && height === encoded.height ? undefined : { width, height };
}

export function avifDisplaySize(geometry: AvifImageGeometry): ImageIntrinsicSize {
  const size = geometry.aperture ?? geometry.encoded;
  return geometry.rotation % 2 === 0 ? size : { width: size.height, height: size.width };
}

function fourcc(bytes: DataView, offset: number): string {
  return String.fromCharCode(bytes.getUint8(offset), bytes.getUint8(offset + 1),
    bytes.getUint8(offset + 2), bytes.getUint8(offset + 3));
}

function readBox(bytes: DataView, offset: number, limit: number): Box | null | undefined {
  if (offset + 8 > limit) return null;
  if (offset + 8 > bytes.byteLength) return undefined;
  let length = bytes.getUint32(offset);
  let header = 8;
  if (length === 1) {
    header = 16;
    if (offset + header > limit) return null;
    if (offset + header > bytes.byteLength) return undefined;
    if (bytes.getUint32(offset + 8) !== 0) return null;
    length = bytes.getUint32(offset + 12);
  }
  if (length < header || offset + length > limit) return null;
  return { type: fourcc(bytes, offset + 4), start: offset + header, end: offset + length };
}

function children(bytes: DataView, start: number, end: number): readonly Box[] | null {
  const boxes: Box[] = [];
  for (let offset = start; offset < end;) {
    const box = readBox(bytes, offset, end);
    if (box == null) return null;
    boxes.push(box);
    offset = box.end;
  }
  return boxes;
}

function child(bytes: DataView, parent: Box | undefined, type: string): Box | undefined {
  return parent === undefined ? undefined : children(bytes, parent.start, parent.end)?.find(box => box.type === type);
}

function geometryForProperties(bytes: DataView, size: ImageIntrinsicSize, properties: readonly Box[]): AvifImageGeometry | null {
  let clap: Box | undefined;
  let rotation: number | undefined;
  let mirror: number | undefined;
  for (const property of properties) {
    if (property.type === "clap") {
      if (clap !== undefined) return null;
      clap = property;
    } else if (property.type === "irot" || property.type === "imir") {
      if (property.end - property.start !== 1) return null;
      const value = bytes.getUint8(property.start);
      if (property.type === "irot") {
        if (rotation !== undefined || value > 3) return null;
        rotation = value;
      } else {
        if (mirror !== undefined || value > 1) return null;
        mirror = value;
      }
    } else if (property.type === "pasp" && property.end - property.start !== 8) return null;
  }
  const aperture = clap === undefined ? undefined : cleanAperture(bytes, clap, size);
  return { encoded: size, rotation: rotation ?? 0, ...(aperture === undefined ? {} : { aperture }),
    ...(mirror === undefined ? {} : { mirror }) };
}

function associations(bytes: DataView, box: Box, primary: number): readonly number[] | null {
  if (box.end - box.start < 8) return null;
  const header = bytes.getUint32(box.start);
  const version = header >>> 24;
  if (version > 1 || (header & 0xfffffe) !== 0) return null;
  const idLength = version === 0 ? 2 : 4;
  const indexLength = (header & 1) === 0 ? 1 : 2;
  const count = bytes.getUint32(box.start + 4);
  const indexes: number[] = [];
  let offset = box.start + 8;
  for (let i = 0; i < count; i += 1) {
    if (offset + idLength + 1 > box.end) return null;
    const item = idLength === 2 ? bytes.getUint16(offset) : bytes.getUint32(offset);
    const size = bytes.getUint8(offset + idLength);
    offset += idLength + 1;
    const end = offset + size * indexLength;
    if (end > box.end) return null;
    if (item === primary) {
      for (let entry = offset; entry < end; entry += indexLength) {
        const index = indexLength === 1 ? bytes.getUint8(entry) & 0x7f : bytes.getUint16(entry) & 0x7fff;
        if (index > 0) indexes.push(index);
      }
    }
    offset = end;
  }
  return offset === box.end ? indexes : null;
}

function primaryImageGeometry(bytes: DataView, meta: Box): AvifImageGeometry | null {
  if (meta.end - meta.start < 4 || bytes.getUint32(meta.start) !== 0) return null;
  const entries = children(bytes, meta.start + 4, meta.end);
  const pitm = entries?.filter(box => box.type === "pitm");
  const iprp = entries?.filter(box => box.type === "iprp");
  if (pitm?.length !== 1 || iprp?.length !== 1) return null;
  const item = pitm[0]!;
  if (item.end - item.start < 6) return null;
  const itemHeader = bytes.getUint32(item.start);
  const primary = itemHeader === 0 ? bytes.getUint16(item.start + 4)
    : itemHeader === 0x01000000 && item.end - item.start >= 8 ? bytes.getUint32(item.start + 4) : 0;
  if (primary === 0) return null;
  const propertyBoxes = children(bytes, iprp[0]!.start, iprp[0]!.end);
  const containers = propertyBoxes?.filter(box => box.type === "ipco");
  if (containers?.length !== 1 || propertyBoxes === null) return null;
  const properties = children(bytes, containers[0]!.start, containers[0]!.end);
  if (properties === null) return null;
  let size: ImageIntrinsicSize | null = null;
  const linkedProperties: Box[] = [];
  for (const box of propertyBoxes) {
    if (box.type !== "ipma") continue;
    const linked = associations(bytes, box, primary);
    if (linked === null) return null;
    for (const index of linked) {
      const property = properties[index - 1];
      if (property === undefined) return null;
      linkedProperties.push(property);
      if (property.type !== "ispe") continue;
      if (size !== null || property.end - property.start !== 12 || bytes.getUint32(property.start) !== 0) return null;
      const width = bytes.getUint32(property.start + 4);
      const height = bytes.getUint32(property.start + 8);
      if (width === 0 || height === 0 || width * height > 0xffffffff) return null;
      size = { width, height };
    }
  }
  if (size === null) return null;
  return geometryForProperties(bytes, size, linkedProperties);
}

function sequenceGeometry(bytes: DataView, movie: Box): AvifImageGeometry | null {
  for (const track of children(bytes, movie.start, movie.end) ?? []) {
    if (track.type !== "trak" || child(bytes, child(bytes, track, "tref"), "auxl") !== undefined) continue;
    const header = child(bytes, track, "tkhd");
    const table = child(bytes, child(bytes, child(bytes, track, "mdia"), "minf"), "stbl");
    const descriptions = child(bytes, table, "stsd");
    if (header === undefined || descriptions === undefined || descriptions.end - descriptions.start < 8) continue;
    const entry = children(bytes, descriptions.start + 8, descriptions.end)?.find(box => box.type === "av01");
    if (entry === undefined || entry.end - entry.start < 78) continue;
    const version = bytes.getUint8(header.start);
    const dimensions = header.start + (version === 0 ? 76 : 88);
    if (version > 1 || dimensions + 8 > header.end) return null;
    const width = bytes.getUint32(dimensions) >>> 16;
    const height = bytes.getUint32(dimensions + 4) >>> 16;
    if (width === 0 || height === 0) return null;
    const properties = children(bytes, entry.start + 78, entry.end);
    return properties === null ? null : geometryForProperties(bytes, { width, height }, properties);
  }
  return null;
}

export function readAvifImageGeometry(bytes: DataView): AvifImageGeometry | null | undefined {
  const fileType = readBox(bytes, 0, Infinity);
  if (fileType == null) return fileType;
  if (fileType.type !== "ftyp" || fileType.end - fileType.start < 8 || (fileType.end - fileType.start) % 4 !== 0) return null;
  if (fileType.end > bytes.byteLength) return undefined;
  const major = fourcc(bytes, fileType.start);
  let still = major === "avif";
  let sequence = major === "avis";
  for (let offset = fileType.start + 8; offset < fileType.end; offset += 4) {
    const brand = fourcc(bytes, offset);
    if (brand === "avis") sequence = true;
    if (brand === "avif") still = true;
  }
  if (!still && !sequence) return null;
  const needsTrack = major !== "avif" && sequence;
  for (let offset = fileType.end; offset < bytes.byteLength;) {
    const box = readBox(bytes, offset, Infinity);
    if (box == null) return box;
    if (box.end > bytes.byteLength) return undefined;
    if (box.type === "meta" && !needsTrack) return primaryImageGeometry(bytes, box);
    if (box.type === "moov" && needsTrack) return sequenceGeometry(bytes, box);
    offset = box.end;
  }
  return undefined;
}

export function readAvifIntrinsicSize(bytes: DataView): ImageIntrinsicSize | null | undefined {
  const geometry = readAvifImageGeometry(bytes);
  return geometry == null ? geometry : avifDisplaySize(geometry);
}
