import { execFileSync } from "node:child_process";
import { createHash, createPrivateKey } from "node:crypto";
import {
  copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync,
  readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { signPackage, versionNumber } from "./shia-update.mjs";
import { snapshotPackageSource } from "./package-source.mjs";

const root = fileURLToPath(new URL("..", import.meta.url));
const platform = `${process.platform}-${process.arch}`;
const nodeArchives = {
  "darwin-arm64": ["tar.gz", "61736b6519adcc3142aba5a7cffe0763cd750f96b58a27ea4c95f109d9fe6515"],
  "linux-x64": ["tar.xz", "382e7f8a496c242fcfa2063d23d7904cb5b0629a6cb059e26548f047511e41ae"],
};
if (!(platform in nodeArchives)) throw new Error(`Unsupported package target ${platform}`);
if (process.argv.length !== 3) throw new Error("Usage: node tools/package-native.mjs OUTPUT_DIRECTORY");

const output = resolve(process.argv[2]);
const mac = process.platform === "darwin";
const release = process.env.SHIA_RELEASE_VERSION !== undefined;
const version = process.env.SHIA_RELEASE_VERSION ?? process.env.SHIA_LOCAL_VERSION ?? "0.0.0";
const channel = release ? "release" : "local";
const signingIdentity = process.env.SHIA_SIGNING_IDENTITY;
const notary = process.env.SHIA_NOTARY_PROFILE;
const keyFile = process.env.SHIA_UPDATE_PRIVATE_KEY_FILE;
const sequence = versionNumber(version);
if (release && (!sequence || !keyFile)) throw new Error("Release requires a positive version and SHIA_UPDATE_PRIVATE_KEY_FILE");
if (keyFile && (realpathSync(keyFile).startsWith(realpathSync(root) + "/") || (lstatSync(keyFile).mode & 0o077))) {
  throw new Error("Keep the update key in a private file outside the checkout");
}
const signingKey = keyFile ? createPrivateKey(readFileSync(keyFile)) : null;
if (signingKey && signingKey.asymmetricKeyType !== "ed25519") throw new Error("Ed25519 update key required");
if (mac && release) {
  if (!signingIdentity?.startsWith("Developer ID Application: ") || !notary ||
      !execFileSync("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"], { encoding: "utf8" }).includes('"' + signingIdentity + '"')) {
    throw new Error("Release requires an installed Developer ID Application and SHIA_NOTARY_PROFILE");
  }
}
if (release && process.env.SHIA_MEDIA_CACHE) throw new Error("Build release media from locked sources");
const jobs = String(Math.min(availableParallelism(), 8));
const nodeVersion = "26.15.1";
const nodeDirectory = `node-v${nodeVersion}-${platform}`;
const nodeArchive = `${nodeDirectory}.${nodeArchives[platform][0]}`;
const components = {
  node: [`https://nodejs.org/dist/v${nodeVersion}/${nodeArchive}`, nodeArchives[platform][1]],
  sdl: ["https://github.com/libsdl-org/SDL/releases/download/release-3.4.20/SDL3-3.4.20.tar.gz",
    "f3bb06f55bed9557227a700af2ea62e49497ebdf58037732a731a5fb3ef8581f"],
  ffmpeg: ["https://ffmpeg.org/releases/ffmpeg-9.1.tar.xz",
    "1a4d394ae63d190a526cd052eb4415c156b5c5e2df37efab41a7de0b8fde2433"],
  dav1d: ["https://download.videolan.org/pub/videolan/dav1d/1.5.4/dav1d-1.5.4.tar.xz",
    "686616b7c69eb88d44459391ab25cac13b6647a3b288835c5784e71c1514a5c5"],
};
const linuxRuntimeSources = mac ? {} : {
  libatomic: ["https://launchpad.net/ubuntu/+archive/primary/+files/libatomic1_14.2.0-4ubuntu2~24.04.1_amd64.deb",
    "fe49cbbc7be753528380c724a8eef5f1e31dffa9221f692c5069048d81c7449d"],
  gccBase: ["https://launchpad.net/ubuntu/+archive/primary/+files/gcc-14-base_14.2.0-4ubuntu2~24.04.1_amd64.deb",
    "b95c172411a7fdae70307cf33a9f5320ba5e056b556454543dd5b679d5ce1c4f"],
};
const packageName = `Shia-${platform}`;
const archive = `${packageName}.${mac ? "dmg" : "tar.gz"}`;
const mediaSources = `${packageName}-media-sources.tar.gz`;
const checksums = `${packageName}.sha256`;
for (const name of [archive, mediaSources, checksums, packageName + ".update.json"]) {
  if (existsSync(join(output, name))) throw new Error(`Output already exists: ${join(output, name)}`);
}

const scratch = mkdtempSync(join(tmpdir(), "shia-package-"));
const cache = process.env.SHIA_PACKAGE_CACHE ? resolve(process.env.SHIA_PACKAGE_CACHE) : join(scratch, "downloads");
const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const run = (command, args, options = {}) => execFileSync(command, args, { stdio: "inherit", ...options });
const copyModules = (source, target) => cpSync(source, target, {
  recursive: true, verbatimSymlinks: true, filter: (path) => basename(path) !== ".bin",
});

function signMac(path, entitlements) {
  run("/usr/bin/codesign", ["--force", "--sign", signingIdentity, "--timestamp", "--options", "runtime",
    ...(entitlements ? ["--entitlements", entitlements] : []), path]);
}

function notarize(file, target) {
  run("/usr/bin/xcrun", ["notarytool", "submit", file, "--keychain-profile", notary, "--wait"]);
  run("/usr/bin/xcrun", ["stapler", "staple", target]);
  run("/usr/bin/xcrun", ["stapler", "validate", target]);
}

function verifiedArchive([url, digest]) {
  const path = join(cache, basename(url));
  if (existsSync(path)) {
    if (sha256(path) !== digest) throw new Error(`Checksum mismatch: ${path}`);
    return path;
  }
  const temporary = path + "." + process.pid;
  try {
    run("curl", ["--fail", "--silent", "--show-error", "--location", "--retry", "2", url, "-o", temporary]);
    if (sha256(temporary) !== digest) throw new Error(`Checksum mismatch: ${url}`);
    renameSync(temporary, path);
    return path;
  } finally {
    rmSync(temporary, { force: true });
  }
}

try {
  mkdirSync(output, { recursive: true });
  mkdirSync(cache, { recursive: true });
  const archives = Object.fromEntries(Object.entries(components).map(([name, spec]) => [name, verifiedArchive(spec)]));
  const linuxRuntimeRoot = join(scratch, "linux-runtime");
  if (!mac) {
    mkdirSync(linuxRuntimeRoot, { recursive: true });
    for (const spec of Object.values(linuxRuntimeSources)) run("dpkg-deb", ["-x", verifiedArchive(spec), linuxRuntimeRoot]);
  }
  for (const path of Object.values(archives)) run("tar", ["-xf", path, "-C", scratch]);
  const nodeRoot = join(scratch, nodeDirectory);
  const sdl = join(scratch, "SDL3-3.4.20");
  const ffmpeg = join(scratch, "ffmpeg-9.1");
  const dav1d = join(scratch, "dav1d-1.5.4");
  const systemEnv = { ...process.env, PATH: `${join(nodeRoot, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}` };
  delete systemEnv.SHIA_UPDATE_PRIVATE_KEY_FILE;
  delete systemEnv.SHIA_NOTARY_PROFILE;
  const source = join(scratch, "source");
  const identity = snapshotPackageSource(root, source);
  const packageLock = join(source, "package-lock.json");
  const packageLockSha256 = sha256(packageLock);
  const sourceOptions = { cwd: source, env: systemEnv };
  const npm = join(nodeRoot, "bin", "npm");
  run(npm, ["ci", "--no-audit", "--no-fund"], sourceOptions);
  run(npm, ["run", "build"], sourceOptions);
  run(npm, ["prune", "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], sourceOptions);

  const volume = join(scratch, "image");
  const product = join(volume, mac ? "Shia.app" : "Shia");
  const payload = join(product, mac ? "Contents/Resources" : "lib");
  mkdirSync(payload, { recursive: true });
  const lock = JSON.parse(readFileSync(packageLock, "utf8"));
  copyFileSync(join(source, "package.json"), join(payload, "package.json"));
  copyModules(join(source, "node_modules"), join(payload, "node_modules"));
  for (const workspace of readdirSync(join(source, "packages"))) {
    const from = join(source, "packages", workspace);
    if (!existsSync(join(from, "package.json"))) continue;
    const to = join(payload, "packages", workspace);
    mkdirSync(to, { recursive: true });
    copyFileSync(join(from, "package.json"), join(to, "package.json"));
    cpSync(join(from, "dist"), join(to, "dist"), {
      recursive: true,
      filter: (path) => lstatSync(path).isDirectory() || path.endsWith(".node")
        || (workspace === "app" && path.startsWith(join(from, "dist/renderer-cache") + "/") && lstatSync(path).isFile())
        || (path.endsWith(".js") && !path.endsWith(".test.js")),
    });
    if (existsSync(join(from, "node_modules"))) copyModules(join(from, "node_modules"), join(to, "node_modules"));
  }
  cpSync(join(source, "packages", "app", "client"), join(payload, "packages", "app", "client"), { recursive: true });
  cpSync(join(source, "packages", "guest", "data"), join(payload, "packages", "guest", "data"), { recursive: true });
  const svgCodec = join(source, "packages", "backend", "bin", "svg");
  const avifCodec = join(source, "packages", "backend", "bin", "avif");
  cpSync(svgCodec, join(payload, "packages", "backend", "bin", "svg"), {
    recursive: true, filter: (path) => !path.endsWith(".d.cts"),
  });
  cpSync(avifCodec, join(payload, "packages", "backend", "bin", "avif"), {
    recursive: true, filter: (path) => !path.endsWith(".d.mts"),
  });
  const payloadPath = realpathSync(payload);
  for (const entry of readdirSync(payload, { recursive: true, withFileTypes: true })) {
    if (!entry.isSymbolicLink()) continue;
    const symlink = join(entry.parentPath, entry.name);
    if (!realpathSync(symlink).startsWith(payloadPath + "/")) throw new Error(`Runtime link escapes the package: ${symlink}`);
  }
  run(join(nodeRoot, "bin/node"), ["--experimental-vm-modules", "--input-type=module", "--eval", [
    'import assert from "node:assert/strict";',
    'import { createRequire } from "node:module";',
    'import { readFileSync } from "node:fs";',
    'import { rendererMemoryPath } from "./packages/app/dist/renderer-memory.js";',
    'const hook = createRequire(import.meta.url)(rendererMemoryPath);',
    'hook.background(true); hook.trim(); hook.background(false);',
    'const stamp = "./packages/app/dist/renderer-cache/" + process.version + "-" + process.arch + ".ready";',
    'assert.equal(readFileSync(stamp, "utf8"), process.version);',
    'import { HstsStore } from "@browser-engine/guest";',
    'import { decodeImageBytesAsync } from "@browser-engine/backend";',
    'await import("./packages/app/dist/renderer-engine.js");',
    'await import("./packages/app/dist/launch.js");',
    'await import("./packages/app/dist/index.js");',
    'assert.equal(new HstsStore().shouldUpgrade("github.com", 0), true);',
    'const svg = new TextEncoder().encode(\'<svg xmlns="http://www.w3.org/2000/svg" width="20" viewBox="0 0 2 2"/>\');',
    'const image = await decodeImageBytesAsync(svg);',
    'assert.deepEqual([image?.width, image?.height], [20, 20]);',
  ].join("\n")], { cwd: payload, env: systemEnv });

  const nativeStage = join(payload, "packages/app/dist");
  const nativeBuild = join(scratch, "window");
  run("cmake", ["-S", join(source, "packages/app/native"), "-B", nativeBuild, "-DCMAKE_BUILD_TYPE=Release",
    `-DSHIA_HOME_DIR=${nativeStage}/renderer-cache`, "-DCMAKE_DISABLE_FIND_PACKAGE_SDL3=ON", `-DFETCHCONTENT_SOURCE_DIR_SDL3=${sdl}`]);
  if (!mac) {
    run("cmake", ["--build", nativeBuild, "--target", "shia-sandbox", "--parallel", jobs]);
    copyFileSync(join(nativeBuild, "shia-sandbox"), join(nativeStage, "shia-sandbox"));
  }

  const configure = ["--disable-autodetect", "--disable-doc", "--disable-ffplay", "--disable-devices",
    "--disable-gpl", "--disable-nonfree", "--enable-libdav1d", "--pkg-config-flags=--static"];
  const mediaCache = process.env.SHIA_MEDIA_CACHE;
  const binaries = mediaCache ? join(resolve(mediaCache), platform) : ffmpeg;
  const programs = ["ffmpeg", "ffprobe"];
  if (mediaCache) {
    const cached = JSON.parse(readFileSync(join(binaries, "build.json"), "utf8"));
    if (cached.platform !== platform || JSON.stringify(cached.ffmpegConfigure) !== JSON.stringify(configure)
        || ["ffmpeg", "dav1d"].some(name => cached.components[name][1] !== components[name][1])
        || programs.some(name => cached.mediaSha256[name] !== sha256(join(binaries, name)))) {
      throw new Error("Media cache does not match locked components, configuration or hashes");
    }
  } else {
    const davBuild = join(scratch, "dav1d-build");
    const codecs = join(scratch, "codecs");
    run("meson", ["setup", davBuild, dav1d, "--buildtype=release", "--default-library=static",
      `--prefix=${codecs}`, "--libdir=lib", "-Denable_tools=false", "-Denable_tests=false"]);
    run("meson", ["compile", "-C", davBuild, "-j", jobs]);
    run("meson", ["install", "-C", davBuild]);
    const codecEnv = { ...systemEnv, PKG_CONFIG_LIBDIR: join(codecs, "lib/pkgconfig"), PKG_CONFIG_PATH: "" };
    run("./configure", configure, { cwd: ffmpeg, env: codecEnv });
    run("make", ["-j", jobs, "ffmpeg", "ffprobe"], { cwd: ffmpeg, env: codecEnv });
  }

  const execute = join(payload, "bin");
  const licenses = join(payload, "licenses");
  mkdirSync(execute, { recursive: true });
  mkdirSync(licenses);
  copyFileSync(join(nodeRoot, "bin/node"), join(execute, "node"));
  let linuxRuntime;
  if (!mac) {
    const runtimeLibraries = join(payload, "runtime-libs");
    mkdirSync(runtimeLibraries);
    const atomic = join(runtimeLibraries, "libatomic.so.1");
    copyFileSync(join(linuxRuntimeRoot, "usr/lib/x86_64-linux-gnu/libatomic.so.1.2.0"), atomic);
    copyFileSync(join(linuxRuntimeRoot, "usr/share/doc/gcc-14-base/copyright"), join(licenses, "GCC-runtime.txt"));
    linuxRuntime = {
      components: linuxRuntimeSources,
      libatomicSha256: sha256(atomic),
      source: "https://launchpad.net/ubuntu/+source/gcc-14/14.2.0-4ubuntu2~24.04.1",
    };
  }
  for (const name of programs) copyFileSync(join(binaries, name), join(execute, name));
  for (const [original, name] of [[join(nodeRoot, "LICENSE"), "Node"],
    [join(sdl, "LICENSE.txt"), "SDL"], [join(ffmpeg, "COPYING.LGPLv2.1"), "FFmpeg"], [join(dav1d, "COPYING"), "dav1d"]]) {
    copyFileSync(original, join(licenses, name + ".txt"));
  }
  const dependencies = Object.fromEntries(Object.entries(lock.packages)
    .filter(([path, entry]) => path.includes("node_modules/") && !entry.dev && !entry.link)
    .map(([path, { version, license, resolved, integrity }]) => [path, { version, license, resolved, integrity }]));
  for (const path of Object.keys(dependencies)) {
    const folder = join(payload, path);
    if (!existsSync(folder)) continue;
    const license = readdirSync(folder).find(name => /^licen[cs]e(?:\.md|\.txt)?$/i.test(name));
    if (license && lstatSync(join(folder, license)).isFile()) {
      copyFileSync(join(folder, license), join(licenses, path.replaceAll("node_modules/", "").replaceAll("/", "-") + ".txt"));
    }
  }
  copyFileSync(join(source, "tools/shia-update.mjs"), join(payload, "shia-update.mjs"));
  writeFileSync(join(execute, "shia-update"), [
    "#!/bin/sh", "set -eu", 'here=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)',
    'export LD_LIBRARY_PATH="$here/../runtime-libs${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"',
    'exec "$here/node" "$here/../shia-update.mjs" "$@"', "",
  ].join("\n"), { mode: 0o755 });
  if (release && mac) {
    const entitlements = join(scratch, "jit.plist");
    writeFileSync(entitlements, '<plist version="1.0"><dict><key>com.apple.security.cs.allow-jit</key><true/></dict></plist>');
    signMac(join(execute, "node"), entitlements);
    for (const name of programs) signMac(join(execute, name));
    for (const entry of readdirSync(payload, { recursive: true, withFileTypes: true })) {
      if (entry.isFile() && /\.(node|dylib)$/.test(entry.name)) signMac(join(entry.parentPath, entry.name));
    }
  }
  const manifest = {
    version, channel, platform, ...identity, packageLockSha256, runtimeLockSha256: sha256(packageLock), components, dependencies,
    ...(linuxRuntime === undefined ? {} : { linuxRuntime }),
    svgCodec: {
      wasmSha256: sha256(join(svgCodec, "raster_bg.wasm")),
      cargoLockSha256: sha256(join(source, "packages", "backend", "native", "svg", "Cargo.lock")),
    },
    avifCodec: {
      wasmSha256: sha256(join(avifCodec, "decoder.wasm")),
      sourceLockSha256: sha256(join(source, "packages", "backend", "native", "avif", "sources.json")),
      sources: JSON.parse(readFileSync(join(source, "packages", "backend", "native", "avif", "sources.json"), "utf8")),
    },
    projectLicense: lock.packages[""].license,
    mediaSha256: Object.fromEntries(programs.map(name => [name, sha256(join(execute, name))])),
    ffmpegConfigure: configure, mediaSources, signing: release ? (mac ? "Developer ID + Ed25519" : "Ed25519") : (mac ? "local ad hoc" : "SHA-256"),
  };
  writeFileSync(join(payload, "build.json"), JSON.stringify(manifest, null, 2) + "\n");
  run(join(nodeRoot, "bin/node"), ["--experimental-vm-modules", join(source, "tools/compile-home.mjs"), join(payload, "packages")],
    { cwd: payload, env: systemEnv });

  run("cmake", ["--build", nativeBuild, "--config", "Release", "--parallel", jobs]);
  run("cmake", ["--install", nativeBuild, "--config", "Release", "--prefix", nativeStage]);
  rmSync(join(nativeStage, "renderer-cache/home-program.h"));
  if (mac) {
    rmSync(join(nativeStage, "shia-start"));
    if (release) signMac(join(nativeStage, "shia-window.app"));
  }
  const launcher = mac ? join(product, "Contents/MacOS/Shia") : join(product, "shia");
  mkdirSync(dirname(launcher), { recursive: true });
  if (mac) {
    run("xcrun", ["clang", "-std=c11", "-Os", "-Wl,-dead_strip", "-Wall", "-Wextra", join(source, "packages/app/native/launcher-macos.c"),
      "-o", launcher]);
    writeFileSync(join(product, "Contents/Info.plist"), `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>org.browser-engine-shia.desktop</string>
<key>CFBundleName</key><string>Shia</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleExecutable</key><string>Shia</string>
<key>CFBundleVersion</key><string>${release ? version : "1"}</string>
<key>CFBundleShortVersionString</key><string>${version}</string>
</dict></plist>
`);
    if (release) {
      signMac(product);
      const zip = join(scratch, "Shia.zip");
      run("/usr/bin/ditto", ["-c", "-k", "--keepParent", product, zip]);
      notarize(zip, product);
      run("/usr/sbin/spctl", ["--assess", "--type", "execute", product]);
    } else run("codesign", ["--force", "--sign", "-", product]);
    run("codesign", ["--verify", "--deep", "--strict", product]);
    symlinkSync("/Applications", join(volume, "Applications"));
    run("hdiutil", ["create", "-format", "UDZO", "-volname", "Shia", "-srcfolder", volume, join(scratch, archive)]);
    if (release) {
      const image = join(scratch, archive);
      run("/usr/bin/codesign", ["--force", "--timestamp", "--sign", signingIdentity, image]);
      notarize(image, image);
      run("/usr/sbin/spctl", ["--assess", "--type", "open", "--context", "context:primary-signature", image]);
    }
  } else {
    writeFileSync(launcher, `#!/bin/sh
set -eu
app_dir=$(CDPATH= cd -- "$(dirname "$0")" && pwd -P)
payload="$app_dir/lib"
export PATH="$payload/bin:\${PATH:-/usr/bin:/bin}"
export LD_LIBRARY_PATH="$payload/runtime-libs\${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
exec "$payload/packages/app/dist/shia-start" "$payload/packages/app/dist" "$payload/bin/node" "$@"
`, { mode: 0o755 });
    run("tar", ["--sort=name", "--mtime=@0", "--owner=0", "--group=0", "--numeric-owner", "-czf", join(scratch, archive), "-C", volume, "Shia"]);
  }

  const sources = join(scratch, "media-sources");
  mkdirSync(sources);
  for (const path of [archives.ffmpeg, archives.dav1d]) copyFileSync(path, join(sources, basename(path)));
  copyFileSync(join(payload, "build.json"), join(sources, "build.json"));
  run("tar", ["-czf", join(scratch, mediaSources), "-C", sources, "."]);
  if (signingKey) signPackage(scratch, manifest, signingKey);
  const deliverables = [archive, mediaSources, ...(signingKey ? [packageName + ".update.json"] : [])];
  for (const name of deliverables) copyFileSync(join(scratch, name), join(output, name));
  writeFileSync(join(output, checksums), deliverables.map((name) =>
    `${sha256(join(output, name))}  ${name}\n`).join(""));
} finally {
  rmSync(scratch, { recursive: true, force: true });
}
