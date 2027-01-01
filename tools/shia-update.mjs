import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, randomUUID, sign, verify } from "node:crypto";
import { closeSync, existsSync, fsyncSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const platform = process.platform + "-" + process.arch;
const mac = platform === "darwin-arm64";
const productName = mac ? "Shia.app" : "Shia";
const packageFile = target => "Shia-" + target + (target === "darwin-arm64" ? ".dmg" : ".tar.gz");
const json = path => JSON.parse(readFileSync(path, "utf8"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const generation = /^build-[a-f0-9-]{36}$/;
const command = (name, args) => execFileSync(name, args, { stdio: ["ignore", "pipe", "inherit"] });

export function versionNumber(version) {
  if (typeof version !== "string" || !/^(0|[1-9]\d{0,3})(\.(0|[1-9]\d{0,3})){2}$/.test(version)) throw new Error("Invalid version");
  return version.split(".").reduce((n, part) => n * 10000 + Number(part), 0);
}

export function signPackage(dir, build, key) {
  if (key.asymmetricKeyType !== "ed25519") throw new Error("Expected an Ed25519 signing key");
  const { platform, version, channel, snapshotSha256, packageLockSha256 } = build;
  versionNumber(version);
  const bytes = readFileSync(join(dir, packageFile(platform)));
  const payload = JSON.stringify({ schema: 1, product: "org.browser-engine-shia.desktop", platform, channel, version,
    snapshotSha256, packageLockSha256, size: bytes.length, sha256: digest(bytes) });
  const signature = sign(null, Buffer.from(payload), key).toString("base64");
  const path = join(dir, "Shia-" + platform + ".update.json");
  writeFileSync(path, JSON.stringify({ payload, signature }, null, 2) + "\n", { flag: "wx", flush: true });
  return path;
}

function authenticate(envelope, pem) {
  const key = createPublicKey(pem);
  if (key.asymmetricKeyType !== "ed25519" || typeof envelope.payload !== "string" ||
      !verify(null, Buffer.from(envelope.payload), key, Buffer.from(envelope.signature, "base64"))) {
    throw new Error("Invalid update signature");
  }
  const meta = JSON.parse(envelope.payload);
  if (meta.schema !== 1 || meta.product !== "org.browser-engine-shia.desktop" || meta.platform !== platform ||
      !["release", "local"].includes(meta.channel) || ![meta.sha256, meta.snapshotSha256, meta.packageLockSha256].every(
        value => typeof value === "string" && /^[0-9a-f]{64}$/.test(value))) throw new Error("Incompatible update");
  versionNumber(meta.version);
  return meta;
}

function checkedBytes(file, meta) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size !== meta.size) throw new Error("Invalid package size");
  const bytes = readFileSync(file);
  if (digest(bytes) !== meta.sha256) throw new Error("Invalid package digest");
  return bytes;
}

function unpack(archive, stage, meta) {
  const product = join(stage, productName);
  if (mac) {
    const mount = mkdtempSync(join(tmpdir(), "shia-mount-"));
    try {
      command("/usr/bin/hdiutil", ["attach", "-nobrowse", "-readonly", "-mountpoint", mount, archive]);
      try {
        command("/usr/bin/ditto", [join(mount, productName), product]);
      } finally {
        command("/usr/bin/hdiutil", ["detach", mount]);
      }
    } finally {
      if (existsSync(mount)) rmdirSync(mount);
    }
    command("/usr/bin/codesign", ["--verify", "--deep", "--strict", product]);
    if (meta.channel === "release") command("/usr/sbin/spctl", ["--assess", "--type", "execute", product]);
  } else {
    command("/usr/bin/tar", ["--no-same-owner", "--no-same-permissions", "-xzf", archive, "-C", stage, "Shia"]);
  }
  const prefix = realpathSync(product) + "/";
  if (!lstatSync(product).isDirectory()) throw new Error("Invalid product directory");
  for (const entry of readdirSync(product, { recursive: true, withFileTypes: true })) {
    if (entry.isSymbolicLink() && !realpathSync(join(entry.parentPath, entry.name)).startsWith(prefix)) throw new Error("External link in product");
  }
  const payload = join(product, mac ? "Contents/Resources" : "lib");
  const build = json(join(payload, "build.json"));
  if (build.platform !== platform || (build.channel ?? "local") !== meta.channel ||
      (build.version ?? "0.0.0") !== meta.version || build.snapshotSha256 !== meta.snapshotSha256 ||
      build.packageLockSha256 !== meta.packageLockSha256) throw new Error("Build identity mismatch");
  const launcher = join(product, mac ? "Contents/MacOS/Shia" : "shia");
  if (!lstatSync(launcher).isFile() || !(lstatSync(launcher).mode & 0o111)) throw new Error("Invalid launcher");
  if (build.channel && !command(launcher, ["--version"]).toString().startsWith("Shia ")) throw new Error("Launcher failed version check");
}

function syncDir(dir) {
  const fd = openSync(dir, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function manage(action, root, manifest, publicKey) {
  const current = join(root, "current");
  const id = lstatSync(current, { throwIfNoEntry: false }) ? readlinkSync(current) : null;
  if (id && !generation.test(id)) throw new Error("Unrecognized installation");
  if ((action === "install") === Boolean(id)) throw new Error(id ? "Already installed" : "No installation");
  const state = id ? json(join(current, "install.json")) : null;
  const pem = state ? state.pem : createPublicKey(readFileSync(publicKey)).export({ format: "pem", type: "spki" });
  const active = state && authenticate(state.envelope, pem);
  const previous = state?.previous;
  if (previous && !generation.test(previous)) throw new Error("Invalid rollback path");
  const removeBuild = name => {
    if (generation.test(name)) {
      const path = join(root, name);
      if (existsSync(join(path, "install.json")) || (lstatSync(path).isDirectory() && readdirSync(path).length === 0)) {
        rmSync(path, { recursive: true });
      }
    }
    if (/^\.next-[a-f0-9-]{36}$/.test(name) && lstatSync(join(root, name)).isSymbolicLink()) unlinkSync(join(root, name));
  };
  if (action === "status") return { ...active, rollbackAvailable: Boolean(previous) };
  if (action === "uninstall") {
    unlinkSync(current);
    syncDir(root);
    for (const name of readdirSync(root)) removeBuild(name);
    return { uninstalled: true };
  }
  if (action === "rollback" && !previous) throw new Error("No previous version");
  const path = action === "rollback" ? join(root, previous, "install.json") : resolve(manifest);
  const envelope = action === "rollback" ? json(path).envelope : json(path);
  const meta = authenticate(envelope, pem);
  if (active && meta.channel !== active.channel) throw new Error("Channel change refused");
  if (action === "update" && versionNumber(meta.version) <= versionNumber(state.highest)) throw new Error("Update must advance the highest installed version");
  const bytes = checkedBytes(join(dirname(path), packageFile(platform)), meta);
  const next = "build-" + randomUUID();
  const stage = join(root, next);
  const link = join(root, ".next-" + randomUUID());
  mkdirSync(stage, { mode: 0o700 });
  let committed = false;
  try {
    const archive = join(stage, packageFile(platform));
    const record = { envelope, pem, highest: action === "rollback" ? state.highest : meta.version, previous: id };
    writeFileSync(join(stage, "install.json"), JSON.stringify(record), { mode: 0o600, flush: true });
    writeFileSync(archive, bytes, { mode: 0o600, flush: true });
    unpack(archive, stage, meta);
    syncDir(stage);
    symlinkSync(next, link);
    renameSync(link, current);
    committed = true;
    syncDir(root);
    for (const name of readdirSync(root)) if (name !== id && name !== next) removeBuild(name);
    return { ...meta, path: join(current, productName) };
  } finally {
    rmSync(link, { force: true });
    if (!committed) rmSync(stage, { recursive: true, force: true });
  }
}

export async function update([action, dir, manifest, publicKey, ...extra]) {
  if (!mac && platform !== "linux-x64") throw new Error("Unsupported platform");
  const arity = new Map([["install", 4], ["verify", 3], ["update", 3], ["rollback", 2], ["status", 2], ["uninstall", 2]]);
  if (arity.get(action) !== [action, dir, manifest, publicKey, ...extra].filter(Boolean).length) {
    throw new Error("shia-update verify MANIFEST PUBLIC_KEY | install ROOT MANIFEST PUBLIC_KEY | update ROOT MANIFEST | rollback|status|uninstall ROOT");
  }
  if (action === "verify") {
    const meta = authenticate(json(dir), readFileSync(manifest));
    checkedBytes(join(dirname(dir), packageFile(platform)), meta);
    return meta;
  }
  const root = resolve(dir);
  if (action === "install") mkdirSync(root, { recursive: true, mode: 0o700 });
  const stat = lstatSync(root);
  if (!stat.isDirectory() || stat.uid !== process.getuid() || (stat.mode & 0o022)) throw new Error("Use an owned, private installation directory");
  const lock = join(root, ".shia.sqlite");
  if (!existsSync(lock) && (action !== "install" || readdirSync(root).length)) throw new Error("Use an empty installation directory");
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(lock);
  try {
    db.exec("BEGIN IMMEDIATE");
    return manage(action, root, manifest, publicKey);
  } finally {
    db.close();
  }
}

if (import.meta.main) {
  try {
    console.log(JSON.stringify(await update(process.argv.slice(2)), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
