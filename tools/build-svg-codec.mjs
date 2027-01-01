import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const crate = fileURLToPath(new URL("../packages/backend/native/svg/", import.meta.url));
const runtime = fileURLToPath(new URL("../packages/backend/bin/svg/", import.meta.url));
const cargoHome = resolve(process.env.CARGO_HOME ?? join(homedir(), ".cargo"));
const sysroot = execFileSync("rustc", ["--print", "sysroot"], { cwd: crate, encoding: "utf8" }).trim();
const target = "wasm32-unknown-unknown";
const bindgen = process.env.SHIA_WASM_BINDGEN ?? "wasm-bindgen";
const env = {
  ...process.env,
  CARGO_ENCODED_RUSTFLAGS: [
    `--remap-path-prefix=${crate}=shia-svg/`,
    `--remap-path-prefix=${cargoHome}=cargo`,
    `--remap-path-prefix=${sysroot}=rust`,
  ].join("\x1f"),
};
const output = mkdtempSync(join(tmpdir(), "shia-svg-build-"));

try {
  const metadata = JSON.parse(execFileSync("cargo", [
    "metadata", "--locked", "--format-version", "1", "--filter-platform", target,
  ], { cwd: crate, env, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 }));
  const bindgenVersion = metadata.packages.find(({ name }) => name === "wasm-bindgen").version;
  if (execFileSync(bindgen, ["--version"], { encoding: "utf8" }).trim() !== `wasm-bindgen ${bindgenVersion}`) {
    throw new Error(`The SVG codec requires wasm-bindgen ${bindgenVersion}`);
  }
  const usvg = metadata.packages.find(({ name }) => name === "usvg");
  const simplecss = metadata.packages.find(({ name }) => name === "simplecss");
  const patched = join(output, "usvg");
  const patchedCss = join(output, "simplecss");
  const staged = join(output, "codec");
  cpSync(dirname(usvg.manifest_path), patched, { recursive: true });
  execFileSync("patch", ["-p1", "-i", join(crate, "usvg-relative-viewport.patch")], { cwd: patched, stdio: "inherit" });
  execFileSync("patch", ["-p1", "-i", join(crate, "usvg-css-cascade.patch")], { cwd: patched, stdio: "inherit" });
  execFileSync("patch", ["-p1", "-i", join(crate, "usvg-text-spans.patch")], { cwd: patched, stdio: "inherit" });
  cpSync(dirname(simplecss.manifest_path), patchedCss, { recursive: true });
  execFileSync("patch", ["-p1", "-i", join(crate, "simplecss-root.patch")], { cwd: patchedCss, stdio: "inherit" });
  execFileSync("patch", ["-p1", "-i", join(crate, "simplecss-empty-declarations.patch")], { cwd: patchedCss, stdio: "inherit" });
  mkdirSync(staged);
  cpSync(join(crate, "src"), join(staged, "src"), { recursive: true });
  const manifest = readFileSync(join(crate, "Cargo.toml"), "utf8");
  writeFileSync(join(staged, "Cargo.toml"), `${manifest}\n[patch.crates-io]\nusvg = { path = "../usvg" }\nsimplecss = { path = "../simplecss" }\n`);
  const locked = readFileSync(join(crate, "Cargo.lock"), "utf8");
  writeFileSync(join(staged, "Cargo.lock"), locked);
  const patchedEnv = { ...env, CARGO_ENCODED_RUSTFLAGS: [env.CARGO_ENCODED_RUSTFLAGS,
    `--remap-path-prefix=${staged}=shia-svg/`, `--remap-path-prefix=${patched}=cargo/usvg-${usvg.version}/`,
    `--remap-path-prefix=${patchedCss}=cargo/simplecss-${simplecss.version}/`].join("\x1f") };
  execFileSync("cargo", ["metadata", "--offline", "--format-version", "1", "--filter-platform", target], {
    cwd: staged, env: patchedEnv, stdio: ["ignore", "ignore", "inherit"],
  });
  const expectedLock = locked.replace(/(\[\[package\]\]\nname = "(?:usvg|simplecss)"\nversion = "[^"]+"\n)source = "[^"]+"\nchecksum = "[^"]+"\n/g, "$1");
  if (readFileSync(join(staged, "Cargo.lock"), "utf8") !== expectedLock) {
    throw new Error("Patching the SVG codec changed the locked dependency graph");
  }
  execFileSync("cargo", ["build", "--target", target, "--release", "--locked", "--offline", "--target-dir", metadata.target_directory],
    { cwd: staged, env: patchedEnv, stdio: "inherit" });
  execFileSync(bindgen, [
    join(metadata.target_directory, target, "release", "shia_svg.wasm"),
    "--target", "nodejs", "--out-dir", output, "--out-name", "raster",
  ], { stdio: "inherit" });
  const resolved = new Set(metadata.resolve.nodes.map(({ id }) => id));
  const notices = new Map();
  for (const pkg of metadata.packages) {
    if (pkg.source === null || !resolved.has(pkg.id)) continue;
    const root = dirname(pkg.manifest_path);
    const files = readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && /^(LICENSE|LICENCE|COPYING|NOTICE|UNLICENSE)(?:[._-]|$)/i.test(entry.name))
      .map((entry) => entry.name).sort();
    if (pkg.license_file !== null && !files.includes(pkg.license_file)) files.push(pkg.license_file);
    if (files.length === 0) throw new Error(`Missing license file for ${pkg.name} ${pkg.version}`);
    for (const file of files) {
      const license = readFileSync(join(root, file), "utf8").trimEnd();
      const owners = notices.get(license) ?? new Set();
      owners.add(`${pkg.name} ${pkg.version} (${pkg.license ?? file})`);
      notices.set(license, owners);
    }
  }
  mkdirSync(runtime, { recursive: true });
  for (const [source, target] of [
    ["raster.js", "raster.cjs"], ["raster.d.ts", "raster.d.cts"], ["raster_bg.wasm", "raster_bg.wasm"],
  ]) copyFileSync(join(output, source), join(runtime, target));
  writeFileSync(join(runtime, "THIRD-PARTY.txt"), [...notices.entries()].map(([license, owners]) =>
    [...owners].sort().join("\n") + "\n\n" + license + "\n").join("\n"));
  const digest = createHash("sha256").update(readFileSync(join(runtime, "raster_bg.wasm"))).digest("hex");
  console.log(`SVG WASM SHA-256 ${digest}`);
} finally {
  rmSync(output, { recursive: true, force: true });
}
