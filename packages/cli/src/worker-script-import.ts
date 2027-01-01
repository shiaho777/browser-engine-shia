import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const capacity = 8 * 1024 * 1024;
const headerBytes = Int32Array.BYTES_PER_ELEMENT * 3;

export interface WorkerImportRequest {
  readonly t: "importFetch";
  readonly url: string;
  readonly sab: SharedArrayBuffer;
}

export function loadWorkerImport(url: string, owner: string, post: (request: WorkerImportRequest) => void): Uint8Array | undefined {
  try {
    if (url.startsWith("file:")) {
      return new URL(owner).protocol === "file:" ? new Uint8Array(readFileSync(fileURLToPath(url))) : undefined;
    }
    return requestWorkerImport(url, post);
  } catch {
    return undefined;
  }
}

export function requestWorkerImport(url: string, post: (request: WorkerImportRequest) => void): Uint8Array | undefined {
  try {
    const sab = new SharedArrayBuffer(headerBytes + capacity);
    const header = new Int32Array(sab, 0, 3);
    post({ t: "importFetch", url, sab });
    if (Atomics.wait(header, 0, 0, 15_000) === "timed-out" || Atomics.load(header, 2) !== 1) return undefined;
    return new Uint8Array(sab, headerBytes, Atomics.load(header, 1)).slice();
  } catch {
    return undefined;
  }
}

export async function answerWorkerImport(
  request: WorkerImportRequest,
  fetchSource: (url: string) => Promise<Uint8Array | undefined>,
): Promise<void> {
  const header = new Int32Array(request.sab, 0, 3);
  try {
    const bytes = await fetchSource(request.url);
    if (bytes === undefined || bytes.length > Math.min(capacity, request.sab.byteLength - headerBytes)) return;
    new Uint8Array(request.sab, headerBytes, bytes.length).set(bytes);
    Atomics.store(header, 1, bytes.length);
    Atomics.store(header, 2, 1);
  } catch {
    Atomics.store(header, 2, 0);
  } finally {
    Atomics.store(header, 0, 1);
    Atomics.notify(header, 0);
  }
}
