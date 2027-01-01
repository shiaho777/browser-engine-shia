import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

if (process.platform === "darwin") {
  const source = fileURLToPath(new URL("../packages/font/native/coretext.c", import.meta.url));
  const target = fileURLToPath(new URL(`../packages/font/dist/coretext-fonts-${process.arch}.node`, import.meta.url));
  const nodeRoot = dirname(dirname(realpathSync(process.execPath)));
  const candidates = [join(nodeRoot, "include", "node"), "/usr/local/include/node", "/opt/homebrew/include/node"];
  if (process.env.npm_config_nodedir) {
    const root = resolve(process.env.npm_config_nodedir);
    candidates.unshift(join(root, "include", "node"), join(root, "src"));
  }
  const headers = candidates.find((directory) => existsSync(join(directory, "node_api.h")));
  if (!existsSync(target) || statSync(target).mtimeMs < Math.max(statSync(source).mtimeMs, statSync(fileURLToPath(import.meta.url)).mtimeMs)) {
    if (headers === undefined) {
      console.error("CoreText font matcher build skipped because Node C API headers are missing.");
      process.exit(0);
    }
    if (spawnSync("xcode-select", ["--print-path"], { stdio: "ignore" }).status !== 0) {
      console.error("CoreText font matcher build skipped because Xcode command line tools are missing.");
      process.exit(0);
    }
    const architecture = process.arch === "x64" ? "x86_64" : process.arch;
    const temporary = target + "." + process.pid;
    mkdirSync(dirname(target), { recursive: true });
    try {
      execFileSync("xcrun", [
        "clang", "-std=c11", "-O2", "-Wall", "-Wextra", "-arch", architecture, "-bundle", "-undefined", "dynamic_lookup",
        "-I", headers, "-framework", "CoreFoundation", "-framework", "CoreText", "-framework", "CoreGraphics", source, "-o", temporary,
      ], { stdio: "inherit" });
      renameSync(temporary, target);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
