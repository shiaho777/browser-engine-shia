import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { constants, brotliCompressSync } from "node:zlib";

const [revision, localFile] = process.argv.slice(2);
if (!/^[a-f0-9]{40}$/.test(revision ?? "")) {
  throw new Error("Usage: node tools/generate-hsts-preload.mjs <firefox-commit> [nsSTSPreloadList.inc]");
}

const source = `https://raw.githubusercontent.com/mozilla-firefox/firefox/${revision}/security/manager/ssl/nsSTSPreloadList.inc`;
const readSource = async () => {
  if (localFile !== undefined) return readFileSync(localFile);
  const response = await fetch(source, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`Firefox preload source returned HTTP ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
};
const bytes = await readSource();
const text = bytes.toString("utf8");
const expiry = /gPreloadListExpirationTime\s*=\s*INT64_C\((\d+)\)/.exec(text)?.[1];
const sections = text.split(/^%%[ \t]*\r?$/m);
if (expiry === undefined || sections.length !== 3) {
  throw new Error("Unrecognized Firefox preload list format");
}
const expiresAt = Number(BigInt(expiry) / 1000n);
if (expiresAt <= Date.now()) throw new Error("The Firefox preload source has expired");

const hosts = new Map();
for (const line of sections[1].trim().split(/\r?\n/)) {
  const match = /^([a-z0-9._-]+),\s*([01])$/.exec(line);
  if (match === null) throw new Error(`Unrecognized preload entry: ${line}`);
  const [, host, subdomains] = match;
  if (hosts.has(host)) throw new Error(`Duplicate preload entry: ${host}`);
  hosts.set(host, subdomains);
}

const data = [...hosts.keys()].sort().map((host) => `${host}\t${hosts.get(host)}\n`).join("");
const directory = new URL("../packages/guest/data/", import.meta.url);
const sha256 = createHash("sha256").update(bytes).digest("hex");
const payload = `${expiresAt}\n${data}`;
const compressed = brotliCompressSync(payload, {
  params: { [constants.BROTLI_PARAM_QUALITY]: 11, [constants.BROTLI_PARAM_MODE]: constants.BROTLI_MODE_TEXT },
});
mkdirSync(directory, { recursive: true });
writeFileSync(new URL("hsts-preload.br", directory), compressed);
writeFileSync(new URL("hsts-preload.json", directory), JSON.stringify({
  source, sha256, expiresAt: new Date(expiresAt).toISOString(), entries: hosts.size, license: "MPL-2.0",
}, null, 2) + "\n");
