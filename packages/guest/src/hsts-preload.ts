import { readFileSync } from "node:fs";
import { brotliDecompressSync } from "node:zlib";

type PreloadTable = { readonly entries: string; readonly expiresAt: number };

let table: PreloadTable | undefined;

function loadTable(): PreloadTable {
  const data = brotliDecompressSync(readFileSync(new URL("../data/hsts-preload.br", import.meta.url))).toString("ascii");
  const separator = data.indexOf("\n");
  const expiresAt = Number(data.slice(0, separator));
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0 || !data.endsWith("\n")) {
    throw new Error("Invalid bundled HSTS preload list");
  }
  return { entries: data.slice(separator + 1), expiresAt };
}

export function preloadIncludesSubdomains(host: string, now: number): boolean | undefined {
  const { entries, expiresAt } = table ??= loadTable();
  if (now >= expiresAt) return undefined;
  let low = 0;
  let high = entries.length;
  while (low < high) {
    const midpoint = (low + high) >>> 1;
    const start = midpoint === 0 ? 0 : entries.lastIndexOf("\n", midpoint - 1) + 1;
    const end = entries.indexOf("\n", start);
    const name = entries.slice(start, end - 2);
    if (host === name) return entries[end - 1] === "1";
    if (host < name) high = start;
    else low = end + 1;
  }
  return undefined;
}
