interface KerningSubtable {
  readonly start: number;
  readonly count: number;
  readonly replace: boolean;
}

export function readLegacyKerning(table: Uint8Array): ((left: number, right: number) => number) | null {
  const view = new DataView(table.slice().buffer);
  if (view.byteLength < 4) return null;
  const apple = view.getUint32(0) === 0x00010000;
  if (apple ? view.byteLength < 8 : view.getUint16(0) !== 0) return null;
  const subtables: KerningSubtable[] = [];
  const count = apple ? view.getUint32(4) : view.getUint16(2);
  const headerSize = apple ? 8 : 6;
  for (let index = 0, offset = apple ? 8 : 4; index < count; index += 1) {
    if (offset + headerSize > view.byteLength) return null;
    const length = apple ? view.getUint32(offset) : view.getUint16(offset + 2);
    if (length < headerSize || offset + length > view.byteLength) return null;
    const coverage = view.getUint16(offset + 4);
    const supported = apple ? coverage === 0 : view.getUint16(offset) === 0 && (coverage === 1 || coverage === 9);
    if (supported) {
      const pairsOffset = headerSize + 8;
      if (length < pairsOffset) return null;
      const pairs = view.getUint16(offset + headerSize);
      if (pairsOffset + pairs * 6 > length) return null;
      subtables.push({ start: offset + pairsOffset, count: pairs, replace: !apple && coverage === 9 });
    }
    offset += length;
  }
  if (subtables.length === 0) return null;
  return (left, right) => {
    const pair = left * 0x10000 + right;
    let adjustment = 0;
    for (const { start, count, replace } of subtables) {
      let first = 0;
      let end = count;
      while (first < end) {
        const middle = Math.floor((first + end) / 2);
        const offset = start + middle * 6;
        const key = view.getUint32(offset);
        if (key < pair) first = middle + 1;
        else if (key > pair) end = middle;
        else {
          const value = view.getInt16(offset + 4);
          adjustment = replace ? value : adjustment + value;
          break;
        }
      }
    }
    return adjustment;
  };
}
