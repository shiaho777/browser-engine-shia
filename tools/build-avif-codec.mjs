import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const sourceRoot = resolve(process.argv[2] ?? "artifacts/tool-cache/avif-build");
const lock = JSON.parse(readFileSync(new URL("../packages/backend/native/avif/sources.json", import.meta.url)));
const sources = {
  libavif: { directory: join(sourceRoot, "libavif"), revision: lock.libavif.revision },
  aom: { directory: join(sourceRoot, "aom"), revision: lock.aom.revision },
};
const emscripten = lock.emscripten.version;
const version = execFileSync("emcc", ["--version"], { encoding: "utf8" });
if (!version.includes(emscripten)) throw new Error(`AVIF build requires Emscripten ${emscripten}`);
for (const { directory, revision } of Object.values(sources)) {
  const actual = execFileSync("git", ["-C", directory, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (actual !== revision || execFileSync("git", ["-C", directory, "status", "--porcelain", "--untracked-files=no"], { encoding: "utf8" }) !== "") {
    throw new Error(`AVIF source checkout must be clean and pinned to ${revision}`);
  }
}

const binding = fileURLToPath(new URL("../packages/backend/native/avif/decoder.c", import.meta.url));
const runtime = fileURLToPath(new URL("../packages/backend/bin/avif/", import.meta.url));
const scratch = process.argv[3] === undefined ? mkdtempSync(join(tmpdir(), "shia-avif-build-")) : resolve(process.argv[3]);
mkdirSync(scratch, { recursive: true });
const prefix = join(scratch, "prefix");
const flags = ["-DCMAKE_BUILD_TYPE=Release", "-DCMAKE_INSTALL_LIBDIR=lib", `-DCMAKE_INSTALL_PREFIX=${prefix}`,
  "-DCMAKE_C_FLAGS=-msimd128", "-DBUILD_SHARED_LIBS=OFF"];
const env = { ...process.env, PKG_CONFIG_LIBDIR: join(prefix, "lib/pkgconfig"), PKG_CONFIG_PATH: "" };
const run = (command, arguments_) => execFileSync(command, arguments_, { cwd: scratch, env, stdio: "inherit" });
const configure = (directory, build, settings) => run("emcmake", ["cmake", "-G", "Ninja", "-S", directory, "-B", build, ...flags, ...settings]);
const build = (directory) => {
  run("cmake", ["--build", directory, "--parallel", process.env.SHIA_AVIF_BUILD_JOBS ?? "4"]);
  run("cmake", ["--install", directory]);
};
try {
  const aomBuild = join(scratch, "aom");
  configure(sources.aom.directory, aomBuild, ["-DAOM_TARGET_CPU=generic", "-DCONFIG_AV1_ENCODER=0",
    "-DCONFIG_MULTITHREAD=0", "-DCONFIG_RUNTIME_CPU_DETECT=0", "-DENABLE_TESTS=0", "-DENABLE_DOCS=0",
    "-DENABLE_TOOLS=0", "-DENABLE_EXAMPLES=0"]);
  build(aomBuild);
  const avifBuild = join(scratch, "libavif");
  configure(sources.libavif.directory, avifBuild, ["-DAVIF_CODEC_AOM=SYSTEM", "-DAVIF_CODEC_AOM_ENCODE=OFF",
    "-DAVIF_LIBYUV=OFF", "-DAVIF_LIBSHARPYUV=OFF", "-DAVIF_BUILD_APPS=OFF", "-DAVIF_BUILD_TESTS=OFF",
    `-DAOM_INCLUDE_DIR=${join(prefix, "include")}`, `-DAOM_LIBRARY=${join(prefix, "lib/libaom.a")}`]);
  build(avifBuild);
  run("emcc", [binding, "-O3", "-msimd128", "-I", join(prefix, "include"), "-L", join(prefix, "lib"), "-lavif", "-laom",
    "--no-entry", "-sMODULARIZE=1", "-sEXPORT_ES6=1", "-sENVIRONMENT=node", "-sFILESYSTEM=0",
    "-sEXPORTED_FUNCTIONS=['_malloc','_free']", "-sEXPORTED_RUNTIME_METHODS=['HEAPU8','HEAPU32']",
    "-sALLOW_MEMORY_GROWTH=1", "-sMAXIMUM_MEMORY=536870912", "-sABORTING_MALLOC=0", "-o", join(scratch, "decoder.mjs")]);
  mkdirSync(runtime, { recursive: true });
  for (const file of ["decoder.mjs", "decoder.wasm"]) copyFileSync(join(scratch, file), join(runtime, file));
  const notices = [
    ["libavif", sources.libavif.directory, "LICENSE"],
    ["libaom", sources.aom.directory, "LICENSE"],
    ["libaom patent license", sources.aom.directory, "PATENTS"],
  ].map(([name, directory, file]) => `${name}\n\n${readFileSync(join(directory, file), "utf8").trimEnd()}`);
  const emcc = execFileSync("which", ["emcc"], { encoding: "utf8" }).trim();
  notices.push(`Emscripten ${emscripten}\n\n${readFileSync(resolve(emcc, "../LICENSE"), "utf8").trimEnd()}`);
  writeFileSync(join(runtime, "THIRD-PARTY.txt"), notices.join("\n\n") + "\n");
  const digest = createHash("sha256").update(readFileSync(join(runtime, "decoder.wasm"))).digest("hex");
  console.log(`AVIF WASM SHA-256 ${digest}`);
} finally {
  if (process.argv[3] === undefined) rmSync(scratch, { recursive: true, force: true });
}
