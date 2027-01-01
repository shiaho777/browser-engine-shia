import {
  acaoAllows,
  filterCorsResponseHeaders,
  needsCorsPreflight,
  nonSafelistedHeaderNames,
  validatePreflight,
  type NormalizedRequest,
  type NetworkTransport,
  type RawFetchResult,
} from "@browser-engine/guest";

export type VirtualResource = string | {
  readonly status?: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | Uint8Array;
};

const encoder = new TextEncoder();

function headerMap(headers: RawFetchResult["headers"]): Record<string, string> {
  return Symbol.iterator in headers ? Object.fromEntries(headers) : headers;
}

export function virtualResourceResponse(
  resource: VirtualResource | undefined,
  url: string,
): RawFetchResult & { readonly headers: Record<string, string> } {
  if (resource === undefined) return { url, status: 404, headers: {}, body: new Uint8Array() };
  if (typeof resource === "string") {
    return { url, status: 200, headers: { "content-type": "text/plain; charset=utf-8" }, body: encoder.encode(resource) };
  }
  const headers = Object.fromEntries(
    Object.entries(resource.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value] as const),
  );
  return {
    url,
    status: resource.status ?? 200,
    headers,
    body: typeof resource.body === "string" ? encoder.encode(resource.body) : resource.body ?? new Uint8Array(),
  };
}

export function virtualResourceBytes(resource: VirtualResource | undefined): Uint8Array | undefined {
  const { status, body } = virtualResourceResponse(resource, "");
  return status >= 200 && status < 300 ? body : undefined;
}

export function virtualNetworkTransport(resources: ReadonlyMap<string, VirtualResource>): NetworkTransport {
  return ({ url, method }) => {
    const resource = resources.get(`${method} ${url}`) ?? (method === "OPTIONS" ? undefined : resources.get(url));
    return Promise.resolve(virtualResourceResponse(resource, url));
  };
}

export function virtualCorsOrigin(requestUrl: string, documentUrl: string, opaque: boolean): string | undefined {
  const initiator = new URL(documentUrl);
  if (opaque) return "null";
  const target = new URL(requestUrl);
  if (initiator.origin !== "null") return initiator.origin === target.origin ? undefined : initiator.origin;
  return initiator.protocol === target.protocol && initiator.host !== "" && initiator.host === target.host
    ? undefined : "null";
}

export function checkVirtualPreflight(
  request: Pick<NormalizedRequest, "method" | "credentials"> & { readonly headers: RawFetchResult["headers"] },
  origin: string,
  options: { readonly status: number; readonly headers: Record<string, string> } | undefined,
): void {
  const headers = headerMap(request.headers);
  if (!needsCorsPreflight(request.method, headers)) return;
  const verdict = options === undefined ? undefined : validatePreflight(options, {
    origin,
    method: request.method,
    headerNames: nonSafelistedHeaderNames(headers),
    withCredentials: request.credentials === "include",
  });
  if (verdict?.ok !== true) throw new TypeError(verdict?.reason ?? "Virtual transport has no preflight response");
}

export function filterVirtualCors(raw: RawFetchResult, origin: string, withCredentials: boolean): RawFetchResult {
  const headers = headerMap(raw.headers);
  if (!acaoAllows(headers, origin, withCredentials)) {
    throw new TypeError("Virtual response lacks a matching Access-Control-Allow-Origin");
  }
  return { ...raw, headers: filterCorsResponseHeaders(headers, withCredentials), type: "cors" };
}
