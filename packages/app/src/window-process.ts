import { spawn } from "node:child_process";
import { fstatSync, existsSync } from "node:fs";
import { Socket } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const executable = process.platform === "darwin" ? "./shia-window.app/Contents/MacOS/shia-window" : "./shia-window";

function prepareStandby(spec: string | undefined, elapsedMs: number, home: boolean) {
  const policy = process.env["SHIA_STANDBY"] ?? "auto";
  if (!spec || !/^[0-9a-f]{1,16}:[0-9a-f]{1,16}:[0-9a-f]{1,16}:[0-3]$/.test(spec) ||
      !["auto", "light", "window", "texture"].includes(policy)) return;
  const previous = Number(spec.slice(-1));
  const recent = previous > 0 && elapsedMs < 120000;
  const level = policy === "auto" ? recent ? Math.min(home ? 3 : 2, previous + 1) : 1 :
    policy === "texture" ? 3 : policy === "window" ? 2 : 1;
  const seconds = Math.max(1, Math.min(60, Math.floor(Number(process.env["SHIA_STANDBY_SECONDS"]) || (recent ? 30 : 15))));
  const env: NodeJS.ProcessEnv = {};
  for (const name of ["HOME", "USER", "PATH", "LANG", "LC_ALL", "LC_CTYPE", "TMPDIR", "DISPLAY", "WAYLAND_DISPLAY",
    "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_SESSION_TYPE", "XDG_CURRENT_DESKTOP", "DBUS_SESSION_BUS_ADDRESS", "PULSE_SERVER",
    "SDL_VIDEO_DRIVER", "SDL_RENDER_DRIVER", "SDL_AUDIO_DRIVER", "LD_LIBRARY_PATH"]) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  const trace = process.env["SHIA_RENDER_TRACE"] === "1";
  const args = ["--standby", spec.slice(0, -1) + level + ":" + seconds];
  try {
    const spare = spawn(fileURLToPath(new URL(executable, import.meta.url)), args,
      { detached: true, env, stdio: "ignore" });
    spare.on("error", () => { if (trace) console.error("Standby unavailable"); });
    spare.unref();
    if (trace) console.error("[shia-desktop]", JSON.stringify({ event: "standby-requested", pid: spare.pid, level, seconds }));
  } catch {
    if (trace) console.error("Standby unavailable");
  }
}

function inheritWindow(info: string, spec: string | undefined) {
  const fields = info.split(",").map(Number);
  if (fields.length !== 5 || !fields.every(Number.isSafeInteger) || new Set(fields.slice(0, 3)).size !== 3 ||
      !fields.slice(0, 3).every(fd => fd >= 3 && fstatSync(fd).isSocket())) throw new Error("Invalid window transport");
  const stdin = new Socket({ fd: fields[0]!, readable: false, writable: true });
  const stdout = new Socket({ fd: fields[1]!, readable: true, writable: false });
  const audio = new Socket({ fd: fields[2]!, readable: false, writable: true });
  let result = 1;
  const child = {
    stdin, stdout, stdio: [stdin, stdout, null, audio, null] as const, pid: fields[3]!,
    exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
    kill(signal: NodeJS.Signals = "SIGTERM") {
      if (child.exitCode !== null || child.signalCode !== null) return false;
      child.signalCode = signal;
      stdin.destroy();
      audio.destroy();
      stdout.destroy();
      return true;
    },
  };
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(resolve => {
    stdout.on("error", () => { result = 1; });
    stdout.once("close", () => {
      if (!child.signalCode) child.exitCode = result;
      resolve({ code: child.exitCode, signal: child.signalCode });
    });
  });
  const started = fields[4]! - performance.timeOrigin;
  let resumeHome: boolean | undefined;
  return {
    child, exited, started,
    windowResult(code: number) { result = code === 0 ? 0 : 1; },
    allowStandby(home: boolean) { resumeHome = home; },
    afterUnlock() {
      if (resumeHome !== undefined && child.exitCode === 0 && !child.signalCode) {
        prepareStandby(spec, performance.now() - started, resumeHome);
        resumeHome = undefined;
      }
    },
  };
}

export function openWindow(url?: string, profile?: string | null) {
  if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Shia desktop requires macOS or Linux.");
  const journey = process.env["SHIA_NATIVE_JOURNEY"] === "1";
  const info = process.env["SHIA_WINDOW_FDS"];
  delete process.env["SHIA_WINDOW_FDS"];
  const spec = process.env["SHIA_WINDOW_STANDBY"];
  delete process.env["SHIA_WINDOW_STANDBY"];
  if (info && !journey) return inheritWindow(info, profile ? spec : undefined);
  const home = !journey && (url === "engine://home" || url === undefined && (profile === null ||
    profile !== undefined && !existsSync(join(profile, "session.json")) && !existsSync(join(profile, "session.json.bak"))));
  const started = performance.now();
  const child = spawn(fileURLToPath(new URL(executable, import.meta.url)), home ? ["--audio-pipe", "--home"] : ["--audio-pipe"], {
    stdio: ["pipe", "pipe", "inherit", "pipe", journey ? "pipe" : "ignore"],
  });
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
    child.once("error", error => reject(Object.assign(new Error("Could not launch Shia window", { cause: error }), { code: 1 })));
    child.once("exit", (code, signal) => resolve({ code, signal }));
  });
  void exited.catch(() => {});
  return { child, exited, started, windowResult: undefined, allowStandby: undefined, afterUnlock: undefined };
}
