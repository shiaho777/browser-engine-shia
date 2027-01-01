import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "linux" && process.arch === "x64") {
  const source = fileURLToPath(new URL("../packages/app/native/renderer-sandbox.c", import.meta.url));
  const target = fileURLToPath(new URL("../packages/app/dist/shia-sandbox", import.meta.url));
  const built = statSync(target, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (built < Math.max(statSync(source).mtimeMs, statSync(fileURLToPath(import.meta.url)).mtimeMs)) {
    mkdirSync(dirname(target), { recursive: true });
    const staging = target + "." + process.pid;
    try {
      execFileSync(process.env.CC || "cc", ["-std=c11", "-O2", "-Wall", "-Wextra", "-fstack-protector-strong",
        "-D_FORTIFY_SOURCE=2", "-fPIE", "-pie", "-Wl,-z,relro,-z,now", source, "-o", staging], { stdio: "inherit" });
      renameSync(staging, target);
    } finally {
      rmSync(staging, { force: true });
    }
  }
}

if (["darwin", "linux"].includes(process.platform) && Number(process.versions.node.split(".")[0]) >= 24) {
  const source = fileURLToPath(new URL("../packages/app/native/renderer-memory.cc", import.meta.url));
  const target = fileURLToPath(new URL(`../packages/app/dist/renderer-memory-${process.arch}-${process.versions.modules}.node`, import.meta.url));
  const roots = [dirname(dirname(realpathSync(process.execPath)))];
  if (process.env.npm_config_nodedir) roots.unshift(resolve(process.env.npm_config_nodedir));
  const headers = roots.map(root => join(root, "include", "node")).find(path => {
    const version = join(path, "node_version.h");
    if (!existsSync(join(path, "node.h")) || !existsSync(version)) return false;
    return /^#\s*define\s+NODE_MODULE_VERSION[ \t]+(\d+)/m.exec(readFileSync(version, "utf8"))?.[1] === process.versions.modules;
  });
  const built = statSync(target, { throwIfNoEntry: false })?.mtimeMs ?? 0;
  if (!headers) {
    console.warn("Renderer memory management unavailable without matching Node headers");
  } else if (built < Math.max(statSync(source).mtimeMs, statSync(fileURLToPath(import.meta.url)).mtimeMs)) {
    mkdirSync(dirname(target), { recursive: true });
    const temporary = target + "." + process.pid;
    try {
      const flags = process.platform === "darwin"
        ? ["-arch", process.arch === "x64" ? "x86_64" : process.arch, "-bundle", "-undefined", "dynamic_lookup"]
        : ["-shared", "-fPIC", "-Wl,-z,relro,-z,now"];
      execFileSync(process.env.CXX || "c++", ["-std=c++20", "-O2", "-fstack-protector-strong",
        "-isystem", headers, "-DNODE_GYP_MODULE_NAME=renderer_memory", ...flags, source, "-o", temporary], { stdio: "inherit" });
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}

await import("./build-renderer-cache.mjs");
