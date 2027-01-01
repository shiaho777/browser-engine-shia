import { mkdir } from "node:fs/promises";
import { isBuiltin } from "node:module";
import { spawn } from "node:child_process";
import { homedir, platform } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import vm from "node:vm";

import type { AppServerOptions } from "./server.js";
import { currentArtifact } from "./build-cache.js";
import { openWindow } from "./window-process.js";

export interface RunAppOptions {
  readonly host?: string;
  readonly port?: number;
  readonly open?: boolean;
  readonly native?: boolean;
  readonly initialUrl?: string;
  readonly profileDir?: string | null;
  readonly argv?: readonly string[];
}

const USAGE =
  "usage: browser-engine-app [--native [--url URL] | --web [--port N] [--host 127.0.0.1] [--no-open]] [--profile DIR | --temp-profile] [--version | --clear-site-data | --clear-history | --import-bookmarks FILE | --export-bookmarks FILE]";

const DEFAULT_PROFILE_DIR = join(homedir(), ".browser-engine-shia", "profile");

interface ParsedArgs {
  host?: string;
  port?: number;
  open: boolean;
  native: boolean;
  initialUrl?: string;
  profileDir: string | null;
  clearSiteData?: boolean;
  clearHistory?: boolean;
  transfer?: { action: "import" | "export"; file: string };
}

function parseArgs(argv: readonly string[]): ParsedArgs {
  const parsed: ParsedArgs = { open: true, native: false, profileDir: DEFAULT_PROFILE_DIR };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === "--import-bookmarks" || arg === "--export-bookmarks") {
      if (!value || parsed.transfer) throw new Error(USAGE);
      parsed.transfer = { action: arg === "--import-bookmarks" ? "import" : "export", file: resolve(value) };
      i++;
    } else if (arg === "--clear-site-data") {
      parsed.clearSiteData = true;
    } else if (arg === "--clear-history") {
      parsed.clearHistory = true;
    } else if (arg === "--host") {
      if (value === undefined) throw new Error("--host needs a value");
      parsed.host = value;
      i += 1;
    } else if (arg === "--port") {
      const port = Number(value);
      if (!Number.isInteger(port) || port < 0 || port > 65535) {
        throw new Error(`invalid --port ${String(value)}`);
      }
      parsed.port = port;
      i += 1;
    } else if (arg === "--profile") {
      if (value === undefined) throw new Error("--profile needs a directory");
      parsed.profileDir = resolve(value);
      i += 1;
    } else if (arg === "--temp-profile") {
      parsed.profileDir = null;
    } else if (arg === "--no-open") {
      parsed.open = false;
    } else if (arg === "--open") {
      parsed.open = true;
    } else if (arg === "--native") {
      parsed.native = true;
    } else if (arg === "--url") {
      if (value === undefined) throw new Error("--url needs a URL");
      parsed.initialUrl = value;
      i += 1;
    } else if (arg === "--web") {
      parsed.native = false;
    } else if (arg === "--help" || arg === "-h") {
      throw new Error(USAGE);
    } else if (arg !== undefined) {
      throw new Error(`unknown option ${arg}\n${USAGE}`);
    }
  }
  return parsed;
}

function openInAppWindow(url: string): void {
  const os = platform();
  if (os === "darwin") {
    const chrome = spawn("open", ["-na", "Google Chrome", "--args", `--app=${url}`], {
      detached: true,
      stdio: "ignore",
    });
    chrome.on("error", () => {
      spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
    });
    chrome.unref();
    return;
  }
  if (os === "win32") {
    spawn("cmd", ["/c", "start", "", url], { detached: true, stdio: "ignore" }).unref();
    return;
  }
  spawn("xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
}

const ESM_FLAG = "--experimental-vm-modules";

function esmReady(): boolean {
  const vmModule = (vm as unknown as { SourceTextModule?: unknown }).SourceTextModule;
  return typeof vmModule === "function";
}

function relaunchWithEsmFlag(): Promise<never> {
  const args = [...process.execArgv, ESM_FLAG, ...process.argv.slice(1)];
  const childEnv: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_OPTIONS: `${process.env["NODE_OPTIONS"] ?? ""} ${ESM_FLAG}`.trim(),
  };
  const child = spawn(process.execPath, args, { stdio: "inherit", env: childEnv });
  child.on("exit", (code) => process.exit(code ?? 0));
  child.on("error", (error) => {
    console.error(`failed to relaunch with ${ESM_FLAG}: ${error.message}`);
    process.exit(1);
  });
  return new Promise<never>(() => {});
}

type Desktop = typeof import("./native-desktop.js");

async function loadDesktop(): Promise<Desktop> {
  const name = "./desktop-engine.js";
  if (currentArtifact(name)) {
    try {
      return await import(name) as Desktop;
    } catch (error) {
      if (process.env["SHIA_RENDER_TRACE"] === "1") console.error("Desktop cache unavailable", error);
    }
  }
  return import("./native-desktop.js");
}

async function serve(parsed: ParsedArgs, window?: ReturnType<typeof openWindow>, desktop?: Desktop): Promise<number> {
  const serverOptions: AppServerOptions = {
    ...(parsed.host !== undefined ? { host: parsed.host } : {}),
    ...(parsed.port !== undefined ? { port: parsed.port } : {}),
    ...(parsed.profileDir !== null
      ? { profileDir: parsed.profileDir, downloadsDir: join(parsed.profileDir, "downloads") }
      : {}),
  };
  if (desktop && window) return await desktop.runDesktop(serverOptions, parsed.initialUrl, window);
  if (parsed.initialUrl !== undefined) throw new Error("--url requires --native");
  const server = await (await import("./server.js")).startAppServer(serverOptions);
  console.log(`browser-engine-shia on ${server.url}`);
  console.log(parsed.profileDir !== null ? `profile: ${parsed.profileDir}` : "profile: temporary (nothing is saved)");
  if (parsed.open) openInAppWindow(server.url);
  let stopping = false;
  const stop = (): void => {
    if (stopping) return;
    stopping = true;
    void server.close().finally(() => process.exit(0));
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
  await new Promise(() => {});
  return 0;
}

const profileLocks = new Set<import("node:sqlite").DatabaseSync>();

async function lockProfile(dir: string | null) {
  if (!dir || !isBuiltin("node:sqlite")) return;
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, ".profile-lock.sqlite"));
  try {
    db.exec("BEGIN IMMEDIATE");
    profileLocks.add(db);
    return db;
  } catch (error) {
    db.close();
    throw new Error("Cannot lock this profile. Close other Shia windows or use --profile DIR", { cause: error });
  }
}

export async function runApp(options: RunAppOptions = {}): Promise<number> {
  try {
    if (options.argv?.includes("--version")) {
      console.log("Shia " + (await import("./about.js")).version);
      return 0;
    }
    const parsed: ParsedArgs =
      options.argv !== undefined
        ? parseArgs(options.argv)
        : {
            open: options.open ?? true,
            native: options.native ?? false,
            profileDir: options.profileDir === undefined ? DEFAULT_PROFILE_DIR : options.profileDir,
            ...(options.host !== undefined ? { host: options.host } : {}),
            ...(options.port !== undefined ? { port: options.port } : {}),
          };
    if (options.argv !== undefined) {
      if (options.open !== undefined) parsed.open = options.open;
      if (options.native !== undefined) parsed.native = options.native;
      if (options.host !== undefined) parsed.host = options.host;
      if (options.port !== undefined) parsed.port = options.port;
      if (options.profileDir !== undefined) parsed.profileDir = options.profileDir;
    }
    if (options.initialUrl !== undefined) parsed.initialUrl = options.initialUrl;
    const clearing = parsed.clearSiteData || parsed.clearHistory;
    if (clearing && (parsed.transfer || parsed.initialUrl || !parsed.profileDir)) throw new Error(USAGE);
    if (!clearing && !parsed.transfer && !esmReady()) return await relaunchWithEsmFlag();
    const window = parsed.native && !clearing && !parsed.transfer ? openWindow(parsed.initialUrl, parsed.profileDir) : undefined;
    let lock: Awaited<ReturnType<typeof lockProfile>>;
    try {
      const acquiring = lockProfile(parsed.profileDir);
      const desktop = window ? loadDesktop() : undefined;
      void desktop?.catch(() => {});
      lock = await acquiring;
      if (clearing) {
        if (!lock || !parsed.profileDir) throw new Error("Cannot clear data without an exclusive profile lock");
        const { clearProfileData } = await import("./profile-files.js");
        const removed = await clearProfileData(parsed.profileDir, !!parsed.clearSiteData, !!parsed.clearHistory);
        console.log("Removed profile entries", removed.length);
        return 0;
      }
      if (!parsed.transfer) return await serve(parsed, window, await desktop);
      if (!parsed.profileDir) throw new Error("A persistent profile is required");
      const { Bookmarks } = await import("./profile-files.js");
      const bookmarks = new Bookmarks(parsed.profileDir);
      await bookmarks.load();
      console.log(parsed.transfer.action, await bookmarks.transfer(parsed.transfer.action, parsed.transfer.file));
      return 0;
    } finally {
      if (window && window.child.exitCode === null && window.child.signalCode === null) window.child.kill();
      if (lock) {
        profileLocks.delete(lock);
        lock.close();
        window?.afterUnlock?.();
      }
    }
  } catch (error: unknown) {
    console.error(error instanceof Error ? error.message : String(error));
    return 1;
  }
}

if (import.meta.main || (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href)) {
  process.exitCode = await runApp({ argv: process.argv.slice(2) });
}
