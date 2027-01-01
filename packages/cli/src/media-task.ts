import { AsyncLocalStorage } from "node:async_hooks";

const depths = new AsyncLocalStorage<number>();

export function mediaTaskDepth(): number {
  return depths.getStore() ?? 0;
}

export function runMediaTask<T>(callback: () => T, depth = 2): T {
  return depths.run(depth, callback);
}
