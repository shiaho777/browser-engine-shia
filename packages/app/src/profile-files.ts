import { escapeHtml } from "./about.js";
import { readFileSync, statSync } from "node:fs";
import { CookieJar, HstsStore, type HstsChange, type StoredCookie } from "@browser-engine/guest/transport";
import type { HistorySnapshot } from "@browser-engine/ipc";
import { mkdir, open, readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { randomUUID } from "node:crypto";

export interface Bookmark {
  readonly title: string;
  readonly url: string;
}

export async function writeProfileFile(path: string, data: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = path + "." + randomUUID();
  try {
    await writeFile(tmp, JSON.stringify(data), { flag: "wx", mode: 0o600, flush: true });
    await rename(tmp, path);
    const dir = await open(dirname(path), "r");
    try {
      await dir.sync();
    } finally {
      await dir.close();
    }
  } finally {
    await rm(tmp, { force: true });
  }
}

export function bookmarkable(url: string): boolean {
  if (!URL.canParse(url)) return false;
  const parsed = new URL(url);
  return ["https:", "http:", "engine:"].includes(parsed.protocol) &&
    !parsed.username && !parsed.password && Buffer.byteLength(url) <= 8192 && !Array.from(url).some(c => c.charCodeAt(0) < 32);
}

export class Bookmarks {
  #path: string | undefined;
  #entries = new Map<string, Bookmark>();
  #pending = Promise.resolve();
  #readable = true;

  constructor(profile?: string) {
    if (profile !== undefined) this.#path = join(profile, "bookmarks.json");
  }

  async load(): Promise<void> {
    if (this.#path === undefined) return;
    try {
      const data: unknown = JSON.parse(await readFile(this.#path, "utf8"));
      if (!Array.isArray(data)) throw new Error("Invalid bookmarks");
      for (const item of data as Bookmark[]) {
        if (typeof item?.url === "string" && typeof item.title === "string" && bookmarkable(item.url)) {
          this.#entries.set(item.url, { url: item.url, title: item.title.slice(0, 512) });
        }
      }
    } catch (error) {
      this.#readable = (error as NodeJS.ErrnoException).code === "ENOENT";
    }
  }

  list(): readonly Bookmark[] {
    return [...this.#entries.values()].reverse();
  }

  has(url: string): boolean {
    return this.#entries.has(url);
  }

  set(url: string, title: string, saved: boolean): Promise<void> {
    const write = this.#pending.then(async () => {
      if (!this.#readable) throw new Error("Cannot overwrite unreadable bookmarks");
      if (!bookmarkable(url)) throw new Error("Unsupported bookmark address");
      if (this.has(url) === saved) return;
      const next = new Map(this.#entries);
      if (saved) next.set(url, { url, title: title.slice(0, 512) });
      else next.delete(url);
      if (this.#path !== undefined) await writeProfileFile(this.#path, [...next.values()]);
      this.#entries = next;
    });
    this.#pending = write.catch(() => {});
    return write;
  }

  async transfer(action: "import" | "export", file: string): Promise<number> {
    await this.#pending;
    if (!this.#path || !this.#readable) throw new Error("A readable persistent profile is required");
    if (action === "export") {
      const links = [...this.#entries.values()].map(item =>
        `<DT><A HREF="${escapeHtml(item.url)}">${escapeHtml(item.title)}</A>`);
      await writeFile(file, ['<!DOCTYPE NETSCAPE-Bookmark-file-1>', '<META HTTP-EQUIV="Content-Type" CONTENT="text/html; charset=UTF-8">',
        "<TITLE>Shia</TITLE>", "<H1>Shia</H1>", "<DL><p>", ...links, "</DL><p>", ""].join("\n"),
      { flag: "wx", mode: 0o600, flush: true });
      return links.length;
    }
    const [{ parseHtml }, bytes] = await Promise.all([import("@browser-engine/html-parser"), readFile(file)]);
    const tree = parseHtml(bytes);
    const next = new Map(this.#entries);
    for (const node of tree.nodes.values()) {
      if (node.tag !== "a") continue;
      const url = node.attrs?.get("href")?.trim();
      if (!url || !bookmarkable(url) || next.has(url)) continue;
      let title = "";
      const stack = [...node.children].reverse();
      while (stack.length && title.length < 512) {
        const child = tree.nodes.get(stack.pop()!);
        if (child?.kind === "text") title += child.text ?? "";
        else if (child) for (let i = child.children.length - 1; i >= 0; i--) stack.push(child.children[i]!);
      }
      next.set(url, { url, title: (title.trim() || url).slice(0, 512) });
    }
    const added = next.size - this.#entries.size;
    if (added) await writeProfileFile(this.#path, [...next.values()]);
    this.#entries = next;
    return added;
  }

  settled(): Promise<void> {
    return this.#pending;
  }
}

export class ProfileHsts extends HstsStore {
  #file?: string;
  #timer?: NodeJS.Timeout | undefined;
  #pending = Promise.resolve();
  #dirty = false;

  constructor(profile?: string) {
    super();
    if (!profile) return;
    const file = join(profile, "hsts.json");
    try {
      const data: unknown = JSON.parse(readFileSync(file, "utf8"));
      if (!data || typeof data !== "object") throw new Error("Invalid HSTS data");
      if (Array.isArray(data)) {
        for (const change of data) this.applyChange(change);
      } else {
        this.restore(data as ReturnType<HstsStore["serialize"]>, statSync(file).mtimeMs);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("Unreadable HSTS store, leaving it untouched");
        return;
      }
    }
    this.#file = file;
  }

  update(change: HstsChange): void {
    this.applyChange(change);
    if (!this.#file) return;
    this.#dirty = true;
    if (this.#timer) return;
    this.#timer = setTimeout(() => {
      void this.flush().catch(() => console.error("HSTS store write failed"));
    }, 150);
    this.#timer.unref();
  }

  flush(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const file = this.#file;
    if (!file) return this.#pending;
    this.#pending = this.#pending.catch(() => {}).then(async () => {
      if (!this.#dirty) return;
      this.#dirty = false;
      try {
        await writeProfileFile(file, this.snapshot());
      } catch (error) {
        this.#dirty = true;
        throw error;
      }
    });
    return this.#pending;
  }
}

export class ProfileCookies extends CookieJar {
  #file?: string;
  #timer?: NodeJS.Timeout | undefined;
  #pending = Promise.resolve();
  #stored = "[]";

  constructor(profile?: string) {
    super();
    if (!profile) return;
    const file = join(profile, "cookies.json");
    try {
      const data: unknown = JSON.parse(readFileSync(file, "utf8"));
      this.restorePersistent(data);
      this.#stored = JSON.stringify(data);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        console.error("Unreadable cookie store, leaving it untouched");
        return;
      }
    }
    this.#file = file;
    if (this.#stored !== JSON.stringify(this.persistent())) this.#schedule();
  }

  override update(cookie: StoredCookie): void {
    super.update(cookie);
    this.#schedule();
  }

  #schedule(): void {
    if (!this.#file || this.#timer) return;
    this.#timer = setTimeout(() => {
      void this.flush().catch(() => console.error("Cookie store write failed"));
    }, 150);
    this.#timer.unref();
  }

  async flush(): Promise<void> {
    clearTimeout(this.#timer);
    this.#timer = undefined;
    const file = this.#file;
    if (!file) return;
    this.#pending = this.#pending.catch(() => {}).then(async () => {
      const cookies = this.persistent();
      const next = JSON.stringify(cookies);
      if (next === this.#stored) return;
      await writeProfileFile(file, cookies);
      this.#stored = next;
    });
    return this.#pending;
  }
}

type SavedSession = { tabs: { history: HistorySnapshot }[]; activeIndex: number };

function validSession(data: SavedSession): boolean {
  return Array.isArray(data?.tabs) && data.tabs.length > 0 &&
    Number.isInteger(data.activeIndex) && data.activeIndex >= 0 && data.activeIndex < data.tabs.length &&
    data.tabs.every(tab => {
      const history = tab?.history;
      return Array.isArray(history?.entries) && Number.isInteger(history.index) &&
        history.index >= (history.entries.length ? 0 : -1) && history.index < history.entries.length &&
        history.entries.every(entry => entry && typeof entry.url === "string" && typeof entry.title === "string" &&
          Number.isFinite(entry.scrollY) && Number.isInteger(entry.docKey) &&
          (entry.stateJson === null || typeof entry.stateJson === "string"));
    });
}

export class SessionFile {
  #previous?: string;
  #readable = true;

  constructor(readonly path: string) {}

  async load(): Promise<SavedSession | null> {
    for (const path of [this.path, this.path + ".bak"]) {
      try {
        const data = JSON.parse(await readFile(path, "utf8")) as SavedSession;
        if (!validSession(data)) throw new Error("Invalid session");
        this.#previous = JSON.stringify({ tabs: data.tabs, activeIndex: data.activeIndex });
        if (path !== this.path) {
          await writeProfileFile(this.path, data);
          this.#readable = true;
        }
        return data;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          this.#readable = false;
          console.error("Unreadable session file", path);
        }
      }
    }
    return null;
  }

  async save(session: SavedSession): Promise<boolean> {
    if (!this.#readable || !validSession(session)) return false;
    const next = JSON.stringify(session);
    if (next === this.#previous) return true;
    if (this.#previous) await writeProfileFile(this.path + ".bak", JSON.parse(this.#previous));
    const history = session.tabs[session.activeIndex]!.history;
    const entry = history.entries[history.index];
    const home = entry?.url === "engine://home" && entry.scrollY === 0 && entry.stateJson === null;
    await writeProfileFile(this.path, home ? { home: true, ...session } : session);
    this.#previous = next;
    return true;
  }
}

export async function clearProfileData(profile: string, siteData: boolean, history: boolean): Promise<string[]> {
  const removed: string[] = [];
  for (const entry of await readdir(profile, { withFileTypes: true })) {
    const name = entry.name;
    const cache = siteData && name === "service-worker-caches";
    const stored = siteData && /^(?:cookies|local-storage)\.json(?:\.(?:corrupt-)?[a-f0-9-]{36}(?:\.tmp)?|\.tmp)?$/.test(name);
    const session = history && /^session\.json(?:\.bak)?(?:\.[a-f0-9-]{36})?$/.test(name);
    if (!(cache || stored || session) || (!cache && entry.isDirectory())) continue;
    await rm(join(profile, name), { recursive: cache && entry.isDirectory(), force: true });
    removed.push(name);
  }
  return removed;
}
