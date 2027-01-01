/**
 * Disk-backed CacheStorage for service workers (RFC 0034 follow-up).
 *
 * One JSON file per cache name under the profile's `service-worker-caches`
 * directory. Every worker for the same profile origin reads/writes the same
 * directory, so caches survive a restart and are shared by different service
 * worker realms (the spec's per-origin CacheStorage).
 *
 * Honest bound: concurrent read-modify-write from two workers is last-writer
 * wins (no cross-process lock); service workers for one profile are normally
 * one active worker per scope, and the write is atomic (tmp + rename) so a
 * crash cannot truncate an existing file.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface StoredCacheEntry {
  readonly url: string;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: Uint8Array;
}

interface FileEntry {
  readonly url: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  /** base64 body. */
  readonly body: string;
}

interface FileShape {
  version: 1;
  entries: Record<string, FileEntry>;
}

/** Filesystem view of CacheStorage; `dir` must be absolute. */
export class CacheDirectory {
  readonly #dir: string;

  constructor(dir: string, scriptUrl?: string) {
    if (scriptUrl === undefined) {
      this.#dir = dir;
      return;
    }
    this.#dir = CacheDirectory.originPath(dir, scriptUrl);
  }

  static originPath(dir: string, scriptUrl: string): string {
    const origin = new URL(scriptUrl).origin;
    if (origin === "null") throw new TypeError("Opaque origin cannot persist caches");
    return join(dir, "origin-" + createHash("sha256").update(origin).digest("hex"));
  }

  #path(name: string): string {
    // Cache names are arbitrary strings; base64url keeps the filename valid
    // and collision-free without length surprises for normal names.
    return join(this.#dir, `cache-${Buffer.from(name, "utf8").toString("base64url")}.json`);
  }

  #ensureDir(): void {
    mkdirSync(this.#dir, { recursive: true });
  }

  names(): string[] {
    let files: string[];
    try {
      files = readdirSync(this.#dir);
    } catch {
      return [];
    }
    const out: string[] = [];
    for (const file of files) {
      if (!file.startsWith("cache-") || !file.endsWith(".json")) continue;
      try {
        out.push(
          Buffer.from(file.slice("cache-".length, -".json".length), "base64url").toString("utf8"),
        );
      } catch {
        // Ignore files that are not our base64url cache names.
      }
    }
    return out;
  }

  has(name: string): boolean {
    try {
      readFileSync(this.#path(name));
      return true;
    } catch {
      return false;
    }
  }

  delete(name: string): boolean {
    try {
      unlinkSync(this.#path(name));
      return true;
    } catch {
      return false;
    }
  }

  read(name: string): Map<string, StoredCacheEntry> {
    const out = new Map<string, StoredCacheEntry>();
    let parsed: FileShape;
    try {
      parsed = JSON.parse(readFileSync(this.#path(name), "utf8")) as FileShape;
    } catch {
      return out;
    }
    if (!parsed || parsed.version !== 1 || typeof parsed.entries !== "object" || parsed.entries === null) {
      return out;
    }
    for (const [key, entry] of Object.entries(parsed.entries)) {
      if (entry === null || typeof entry !== "object") continue;
      out.set(key, {
        url: typeof entry.url === "string" ? entry.url : key,
        status: Number.isFinite(entry.status) ? entry.status : 200,
        headers: entry.headers ?? {},
        body: new Uint8Array(Buffer.from(entry.body ?? "", "base64")),
      });
    }
    return out;
  }

  write(name: string, entries: ReadonlyMap<string, StoredCacheEntry>): void {
    this.#ensureDir();
    const encoded: Record<string, FileEntry> = {};
    for (const [key, entry] of entries) {
      encoded[key] = {
        url: entry.url,
        status: entry.status,
        headers: { ...entry.headers },
        body: Buffer.from(entry.body).toString("base64"),
      };
    }
    const file: FileShape = { version: 1, entries: encoded };
    const path = this.#path(name);
    const tmp = join(this.#dir, randomUUID() + ".tmp");
    try {
      writeFileSync(tmp, JSON.stringify(file), { flag: "wx", mode: 0o600 });
      renameSync(tmp, path);
    } finally {
      rmSync(tmp, { force: true });
    }
  }
}
