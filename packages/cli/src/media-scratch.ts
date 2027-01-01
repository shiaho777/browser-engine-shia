import { AsyncLocalStorage } from "node:async_hooks";
import { tmpdir } from "node:os";

export const mediaScratch = new AsyncLocalStorage<string>();

export function mediaDirectory(): string {
  return mediaScratch.getStore() ?? tmpdir();
}

export function decoderEnvironment(): NodeJS.ProcessEnv | undefined {
  const dir = mediaScratch.getStore();
  return dir ? { ...process.env, TMPDIR: dir, TMP: dir, TEMP: dir, HOME: dir } : undefined;
}
