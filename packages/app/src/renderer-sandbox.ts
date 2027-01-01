import { rendererMemoryFlags, rendererMemoryPath } from "./renderer-memory.js";
import { CacheDirectory } from "@browser-engine/cli/transport";
import { existsSync, mkdirSync, realpathSync, lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { currentArtifact } from "./build-cache.js";
import { rendererEnvironment } from "./renderer-env.js";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const entry = fileURLToPath(new URL("./renderer-host.js", import.meta.url));

const networkEntry = fileURLToPath(new URL("./network-service.js", import.meta.url));
const cachedEngine = currentArtifact("./renderer-engine.js");

function directory(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const info = lstatSync(path);
  if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("Invalid renderer directory");
  return realpathSync(path);
}

function macPolicy(read: string[], write: string[], programs: string[], network: boolean): string {
  const libraries = [join(root, "packages/font/dist/coretext-fonts-" + process.arch + ".node")];
  if (!network && existsSync(rendererMemoryPath)) libraries.push(rendererMemoryPath);
  const clauses = (kind: string, paths: string[]) =>
    paths.map(path => "(" + kind + " " + JSON.stringify(path) + ")").join(" ");
  return [
    "(version 1)", "(deny default)", '(import "dyld-support.sb")',
    "(allow sysctl-read process-fork process-info-pidinfo)",
    "(allow file-read-metadata)",
    "(allow file-read* " + clauses("subpath", [...read, ...write, "/System/Library", "/usr/lib", "/usr/share",
      "/private/etc/ssl", "/private/var/db/timezone", "/Library/Fonts", "/Library/Apple/System/Library"]) +
      " " + clauses("literal", [...programs, "/dev/null", "/dev/urandom", "/dev/random",
        "/private/etc/hosts", "/private/etc/resolv.conf", "/private/var/run/resolv.conf", "/private/etc/localtime"]) + ")",
    '(allow file-write* (literal "/dev/null") ' + clauses("subpath", write) + ")",
    "(allow file-map-executable " + clauses("literal", libraries) + ")",
    '(allow mach-lookup (global-name "com.apple.FontObjectsServer") (global-name "com.apple.FontRegistry"))',
    "(allow process-exec " + clauses("literal", programs) + ")",
    '(allow mach-lookup (global-name "com.apple.system.logger") (global-name "com.apple.system.notification_center") ' +
      '(global-name "com.apple.system.opendirectoryd.libinfo") (global-name "com.apple.SystemConfiguration.configd") ' +
      '(global-name "com.apple.trustd") (global-name "com.apple.trustd.agent") (global-name "com.apple.SecurityServer"))',
    ...(network ? [
      '(allow network-outbound (remote tcp "*:*") (remote udp "*:*") (literal "/private/var/run/mDNSResponder"))',
    ] : [
      '(allow network-outbound (remote tcp "localhost:*"))',
      '(allow network-bind (local tcp "localhost:*"))',
      '(allow network-inbound (local tcp "localhost:*"))',
    ]),
  ].join("\n");
}

export function sandboxCommand(scratch: string, profile?: string, origin?: string, network = false) {
  const node = realpathSync(process.execPath);
  const bin = dirname(node);
  const temp = realpathSync(scratch);
  const env = rendererEnvironment(temp);
  const cache = join(root, "packages/app/dist/renderer-cache");
  const args = ["--experimental-vm-modules"];
  let script = network ? networkEntry : entry;
  if (existsSync(join(cache, process.version + "-" + process.arch + ".ready"))) {
    if (cachedEngine) {
      if (!network) env["SHIA_RENDERER_BUNDLE"] = "1";
      const linked = join(root, "packages/app/dist", network ? "renderer-wire.js" : "renderer-control.js");
      if (existsSync(linked)) script = linked;
    }
    env["NODE_COMPILE_CACHE"] = cache;
    env["NODE_COMPILE_CACHE_PORTABLE"] = "1";
  }
  if (!network) args.push(...rendererMemoryFlags());
  args.push(script);
  const read = ["packages", "node_modules", "package.json", "runtime-libs", "licenses", "build.json"].map(name => resolve(root, name)).filter(existsSync);
  const helpers = network ? ["curl"] : ["ffmpeg", "ffprobe"];
  const programs = [node, ...helpers.flatMap(name =>
    [join(bin, name), join("/usr/bin", name)]).filter(existsSync).map(path => realpathSync(path))];
  env["PATH"] = bin + ":/usr/bin:/bin";
  env["HOME"] = temp;
  env["SHIA_RENDERER_CHILD"] = "1";
  const libraries = join(root, "runtime-libs");
  if (existsSync(libraries)) env["LD_LIBRARY_PATH"] = libraries;
  const options = { env, cwd: temp };
  const write = [temp];
  if (profile && origin) {
    const caches = directory(join(profile, "service-worker-caches"));
    write.push(directory(CacheDirectory.originPath(caches, origin)));
  }
  if (process.platform === "darwin") {
    return { command: "/usr/bin/sandbox-exec", args: ["-p", macPolicy(read, write, programs, network), node, ...args], options };
  }
  if (process.platform === "linux") {
    const command = [join(bin, "shia-sandbox"), join(root, "packages/app/dist/shia-sandbox"), join(root, "packages/app/dist/native/shia-sandbox")].find(existsSync);
    if (!command) throw new Error("Linux renderer sandbox helper is missing");
    return { command, args: [...(network ? ["--network-service"] : []), ...read.map(x => "r" + x), ...write.map(x => "w" + x),
      ...programs.map(x => "x" + x), "--", node, ...args], options };
  }
  throw new Error("Renderer sandbox is unavailable on this platform");
}
