import { constants } from "node:fs";
import { mkdir, open, unlink, type FileHandle } from "node:fs/promises";
import { basename, extname, join } from "node:path";
import type { AppReply, DownloadEvent } from "@browser-engine/ipc";

async function reserve(directory: string, name: string): Promise<{ file: FileHandle; path: string }> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const extension = extname(name);
  const stem = name.slice(0, name.length - extension.length);
  for (let copy = 0; copy < 10000; copy++) {
    const path = join(directory, copy ? stem + " (" + copy + ")" + extension : name);
    try {
      const file = await open(path, "wx", 0o600);
      return { file, path };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
  }
  throw new Error("Download name unavailable");
}

async function save(scratch: string, directory: string, event: DownloadEvent): Promise<string> {
  const name = event.filename;
  if (!name || name === "." || name === ".." || basename(name) !== name || name.includes("\\") ||
      name.startsWith(".") || Array.from(name).some(c => c < " " || c === "\x7f")) throw new Error("Invalid download name");
  const staging = join(scratch, name);
  if (staging !== event.path) throw new Error("Invalid download source");
  const source = await open(staging, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = await source.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.size !== event.bytes) throw new Error("Invalid download size");
    const target = await reserve(directory, name);
    try {
      const buffer = Buffer.allocUnsafe(128 * 1024);
      let remaining = stat.size;
      while (remaining) {
        const { bytesRead } = await source.read(buffer, 0, Math.min(remaining, buffer.length), null);
        if (!bytesRead) throw new Error("Unexpected end of download");
        await target.file.writeFile(buffer.subarray(0, bytesRead));
        remaining -= bytesRead;
      }
      await target.file.close();
      return target.path;
    } catch (error) {
      await target.file.close().catch(() => undefined);
      await unlink(target.path).catch(() => undefined);
      throw error;
    }
  } finally {
    await source.close();
    await unlink(staging).catch(() => undefined);
  }
}

export async function deliverDownloads(reply: AppReply, scratch: string, directory?: string): Promise<AppReply> {
  if (!("nav" in reply) || !reply.nav.pendingDownloads.length) return reply;
  const paths = new Map<string, string>();
  for (const event of reply.nav.pendingDownloads) {
    if (event.state !== "completed" || !directory || paths.has(event.path)) continue;
    paths.set(event.path, await save(scratch, directory, event).catch(() => ""));
  }
  const pendingDownloads = reply.nav.pendingDownloads.map((event): DownloadEvent => {
    const path = paths.get(event.path);
    if (path) return { ...event, filename: basename(path), path };
    if (event.state === "completed") return { ...event, path: "", state: "failed", error: "Download could not be saved" };
    return { ...event, path: "" };
  });
  return { ...reply, nav: { ...reply.nav, pendingDownloads } };
}
