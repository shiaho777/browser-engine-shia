import { AsyncLocalStorage } from "node:async_hooks";
import { threadId } from "node:worker_threads";

export const renderTracing = process.env["SHIA_RENDER_TRACE"] === "1";

interface RenderRequest {
  readonly tab: number;
  readonly operation: string;
  readonly sequence: number;
}

const current = new AsyncLocalStorage<RenderRequest>();
let sequence = 0;

export function traceRenderPhase(name: string, start: number, end: number, cpu?: NodeJS.CpuUsage): void {
  if (!renderTracing) return;
  const request = current.getStore();
  const sample = request?.operation === "load" && (name === "ipc-queue" || name === "boot" ||
    name === "layout+cascade" || name === "layout-reuse" || name === "layout-shared" || name === "gpu-bands-reuse" || name === "paint" || name === "paint-shared" || name === "gpu" || name === "gpu-bands" || name === "ipc-dispatch");
  const event = {
    name,
    cat: "shia.renderer",
    ph: "X",
    pid: process.pid,
    tid: threadId,
    ts: Math.round((performance.timeOrigin + start) * 1000),
    dur: Math.round((end - start) * 1000),
    ...(request === undefined && cpu === undefined ? {} : {
      args: { ...request, ...(cpu === undefined ? {} : { threadUserUs: cpu.user, threadSystemUs: cpu.system }),
        ...(sample ? { memory: process.memoryUsage(), peakRssKiB: process.resourceUsage().maxRSS } : {}) },
    }),
  };
  console.error("[shia-trace]", JSON.stringify(event));
}

export function traceRenderSpan<T>(name: string, work: () => Promise<T>): Promise<T> {
  if (!renderTracing) return work();
  return runRenderSpan(name, work);
}

async function runRenderSpan<T>(name: string, work: () => Promise<T>): Promise<T> {
  const start = performance.now();
  const cpu = process.threadCpuUsage?.();
  try {
    return await work();
  } finally {
    traceRenderPhase(name, start, performance.now(), cpu === undefined ? undefined : process.threadCpuUsage(cpu));
  }
}

export function traceRenderRequest<T>(
  tab: number,
  operation: string,
  arrival: number,
  work: () => Promise<T>,
): Promise<T> {
  if (!renderTracing) return work();
  return current.run({ tab, operation, sequence: ++sequence }, () => {
    traceRenderPhase("ipc-queue", arrival, performance.now());
    return runRenderSpan("ipc-dispatch", work);
  });
}
