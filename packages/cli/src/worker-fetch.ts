import type { WorkerFetchInit, WorkerFetchResult } from "./worker-global.js";

export interface WorkerFetchRequest {
  readonly t: "fetch";
  readonly id: number;
  readonly url: string;
  readonly init: WorkerFetchInit;
  readonly destination?: "font";
}

export interface WorkerFetchReply {
  readonly t: "fetchResult" | "fetchError";
  readonly id?: number;
  readonly result?: WorkerFetchResult;
  readonly message?: string;
}

export type WorkerFetchBroker = (url: string, init: WorkerFetchInit) => Promise<WorkerFetchResult>;

export async function answerWorkerFetch(
  request: WorkerFetchRequest,
  broker: WorkerFetchBroker | undefined,
  reply: (frame: WorkerFetchReply) => void,
  fontResource?: (url: string) => Promise<Uint8Array | undefined>,
): Promise<void> {
  try {
    if (request.destination === "font") {
      const body = await fontResource?.(request.url);
      if (body === undefined) throw new TypeError("Font resource is unavailable");
      reply({ t: "fetchResult", id: request.id, result: {
        body, url: request.url, status: 200, statusText: "OK", headers: {}, redirected: false,
      } });
      return;
    }
    if (broker === undefined) throw new TypeError("fetch is unavailable in this worker host");
    const result = await broker(request.url, request.init);
    reply({ t: "fetchResult", id: request.id, result });
  } catch (error) {
    reply({ t: "fetchError", id: request.id, message: error instanceof Error ? error.message : String(error) });
  }
}

interface FetchWaiter {
  resolve: (result: WorkerFetchResult) => void;
  reject: (error: Error) => void;
}

function normalizeHeaders(raw: unknown): [string, string][] {
  if (raw === undefined || raw === null) return [];
  if (raw instanceof Headers) return [...raw.entries()];
  if (Array.isArray(raw)) {
    return raw.map((pair) => {
      if (!Array.isArray(pair) || pair.length !== 2) throw new TypeError("fetch: invalid headers");
      return [String(pair[0]), String(pair[1])];
    });
  }
  if (typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>).map(([k, v]) => [k, String(v)]);
  }
  throw new TypeError("fetch: invalid headers");
}

function normalizeBody(raw: unknown): string | Uint8Array | null {
  if (raw === undefined || raw === null) return null;
  if (typeof raw === "string") return raw;
  if (raw instanceof URLSearchParams) return raw.toString();
  if (raw instanceof ArrayBuffer) return new Uint8Array(raw);
  if (ArrayBuffer.isView(raw)) {
    return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength).slice();
  }
  throw new TypeError("fetch: unsupported request body inside a worker");
}

function responseFor(result: WorkerFetchResult): Response {
  if (result.status === 0) {
    const response = Response.error();
    Object.defineProperty(response, "type", { value: result.type ?? "opaque" });
    return response;
  }
  const headers = new Headers();
  for (const [k, v] of Object.entries(result.headers)) headers.set(k, v);
  const responseBody = result.status === 204 || result.status === 205 || result.status === 304
    ? null
    : result.body;
  const response = new Response(responseBody, {
    status: result.status,
    statusText: result.statusText,
    headers,
  });
  Object.defineProperties(response, {
    url: { value: result.url, enumerable: true },
    redirected: { value: result.redirected, enumerable: true },
    type: { value: result.type ?? "basic", enumerable: true },
  });
  return response;
}

export function createWorkerFetchClient(
  baseUrl: string,
  send: (frame: WorkerFetchRequest) => void,
  typeError: (message: string) => Error,
) {
  const waiters = new Map<number, FetchWaiter>();
  let nextId = 0;
  const request = (url: string, init: WorkerFetchInit, destination?: "font"): Promise<WorkerFetchResult> => {
    const id = nextId++;
    return new Promise<WorkerFetchResult>((resolve, reject) => {
      waiters.set(id, { resolve, reject });
      try {
        send({ t: "fetch", id, url, init, ...(destination === undefined ? {} : { destination }) });
      } catch (error) {
        waiters.delete(id);
        reject(typeError(error instanceof Error ? error.message : String(error)));
      }
    });
  };
  return {
    async fontBytes(url: string): Promise<Uint8Array> {
      return (await request(url, {}, "font")).body;
    },
    async fetch(this: void, input: unknown, init?: unknown): Promise<Response> {
      const requestLike = input as {
        url?: unknown;
        method?: unknown;
        headers?: unknown;
        body?: unknown;
      } | null;
      let rawUrl: string;
      if (typeof input === "string") rawUrl = input;
      else if (input instanceof URL) rawUrl = input.href;
      else if (requestLike !== null && typeof requestLike === "object" && typeof requestLike.url === "string") {
        rawUrl = requestLike.url;
      } else {
        rawUrl = String(input);
      }
      const url = new URL(rawUrl, baseUrl).href;
      const i = (init ?? {}) as {
        method?: unknown;
        headers?: unknown;
        body?: unknown;
        credentials?: unknown;
        mode?: unknown;
        redirect?: unknown;
      };
      const asString = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
      const method = (asString(i.method) ?? asString(requestLike?.method) ?? "GET").toUpperCase();
      const headerPairs =
        i.headers !== undefined
          ? normalizeHeaders(i.headers)
          : requestLike?.headers !== undefined
            ? normalizeHeaders(requestLike.headers)
            : [];
      let body =
        i.body !== undefined
          ? normalizeBody(i.body)
          : requestLike?.body !== undefined
            ? normalizeBody(requestLike.body)
            : null;
      const hasContentType = headerPairs.some(([k]) => k.toLowerCase() === "content-type");
      const searchParamsBody =
        i.body instanceof URLSearchParams || requestLike?.body instanceof URLSearchParams;
      if (searchParamsBody && !hasContentType) {
        headerPairs.push(["content-type", "application/x-www-form-urlencoded;charset=UTF-8"]);
      }
      if (method === "GET" || method === "HEAD") body = null;
      const requestInit: WorkerFetchInit = {
        method,
        headers: headerPairs,
        body,
        ...(typeof i.credentials === "string" ? { credentials: i.credentials } : {}),
        ...(typeof i.mode === "string" ? { mode: i.mode } : {}),
        ...(typeof i.redirect === "string" ? { redirect: i.redirect } : {}),
      };

      const raw = await request(url, requestInit);
      return responseFor(raw);
    },
    accept(frame: WorkerFetchReply): void {
      if (frame.id === undefined) return;
      const waiter = waiters.get(frame.id);
      if (waiter === undefined) return;
      waiters.delete(frame.id);
      if (frame.t === "fetchResult" && frame.result !== undefined) waiter.resolve(frame.result);
      else waiter.reject(typeError(frame.message ?? "Worker fetch failed"));
    },
  };
}
