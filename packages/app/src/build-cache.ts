import { existsSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

let latest: number | undefined;

export function currentArtifact(name: string): boolean {
  const built = statSync(new URL(name, import.meta.url), { throwIfNoEntry: false })?.mtimeMs;
  if (!built) return false;
  if (latest === undefined) {
    const projects = fileURLToPath(new URL("../../", import.meta.url));
    latest = 0;
    if (existsSync(join(projects, "app/tsconfig.tsbuildinfo"))) {
      for (const project of readdirSync(projects)) {
        const file = statSync(join(projects, project, "tsconfig.tsbuildinfo"), { throwIfNoEntry: false });
        latest = Math.max(latest, file?.mtimeMs ?? 0);
      }
    }
  }
  return built >= latest;
}
