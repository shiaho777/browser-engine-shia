import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, symlinkSync } from "node:fs";
import { dirname, join } from "node:path";

export function snapshotPackageSource(root, source) {
  const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  const tracked = new Set(git(["ls-files", "-z", "--cached"]).split("\0").filter(Boolean));
  const untracked = git(["ls-files", "-z", "--others", "--exclude-standard"]).split("\0").filter(Boolean);
  const worktreeDirectories = new Map();
  function insideWorktree(path) {
    const parent = dirname(path);
    if (parent === ".") return false;
    if (worktreeDirectories.has(parent)) return worktreeDirectories.get(parent);
    const nested = lstatSync(join(root, parent, ".git"), { throwIfNoEntry: false }) !== undefined || insideWorktree(parent);
    worktreeDirectories.set(parent, nested);
    return nested;
  }
  const paths = [...new Set([...tracked, ...untracked.filter(path => !insideWorktree(path))])].sort();
  const digest = createHash("sha256");
  for (const path of paths) {
    const original = join(root, path);
    if (!existsSync(original)) continue;
    const stat = lstatSync(original);
    if (!stat.isFile() && !stat.isSymbolicLink()) continue;
    const dest = join(source, path);
    mkdirSync(dirname(dest), { recursive: true });
    digest.update(path + "\0");
    if (stat.isSymbolicLink()) {
      const target = readlinkSync(original);
      symlinkSync(target, dest);
      digest.update("link:" + target + "\0");
    } else {
      copyFileSync(original, dest);
      const mode = stat.mode & 0o777;
      chmodSync(dest, mode);
      const hash = createHash("sha256").update(readFileSync(dest)).digest("hex");
      digest.update(`${mode}:${hash}\0`);
    }
  }
  return { gitHead: git(["rev-parse", "HEAD"]).trim(), snapshotSha256: digest.digest("hex") };
}
