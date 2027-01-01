/**
 * RFC 0031 — cross-origin *embedder/opener/resource* policies:
 *
 * - **COEP** (`Cross-Origin-Embedder-Policy`): `require-corp` makes every
 *   cross-origin `no-cors` subresource (and cross-origin iframe navigation)
 *   carry an allowing `Cross-Origin-Resource-Policy`; `credentialless`
 *   substitutes credential stripping for the CORP requirement.
 * - **CORP** (`Cross-Origin-Resource-Policy`): the resource's reply —
 *   `same-origin` / `same-site` / `cross-origin`.
 * - **COOP** (`Cross-Origin-Opener-Policy`): decides whether a `window.open`/
 *   `_blank` pair keeps an opener relationship or is severed into separate
 *   browsing-context groups (HTML §7.1.3.1 "obtain a browsing context group").
 * - **`Origin-Agent-Cluster: ?1`** — requests an origin-keyed agent cluster;
 *   this engine's site isolation is ALWAYS origin-keyed, so the flag is
 *   observational (`window.originAgentCluster`), not behavioral.
 *
 * Pure policy — no I/O, like cors.ts/hsts.ts.
 */

import { registrableDomain } from "./psl.js";
import { isEmbeddedDestination, isPotentiallyTrustworthyUrl } from "./hsts.js";

export type Coep = "unsafe-none" | "require-corp" | "credentialless";
export type Coop =
  | "unsafe-none"
  | "same-origin"
  | "same-origin-allow-popups"
  | "noopener-allow-popups";
export type Corp = "same-origin" | "same-site" | "cross-origin";

const policyItem = /^([A-Za-z*][A-Za-z0-9_.*:/!-]*)(?<parameters>(?: *; *[a-z*][a-z0-9_.*-]*(?:=(?:"(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\["\\])*"|[A-Za-z*][A-Za-z0-9_.*:/!-]*|[?][01]|-?\d+(?:\.\d{1,3})?|:[A-Za-z0-9+/=]*:))?)*)$/;
const policyParameter = /; *([a-z*][a-z0-9_.*-]*)(?:=("(?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\["\\])*"|[A-Za-z*][A-Za-z0-9_.*:/!-]*|[?][01]|-?\d+(?:\.\d{1,3})?|:[A-Za-z0-9+/=]*:))?/g;

export interface ReportOnlyPolicy<Value extends Coep | Coop> {
  readonly value: Value;
  readonly documentUrl: string;
  readonly endpoint?: string;
}

export function parseReportingEndpoints(header: string | undefined): ReadonlyMap<string, string> {
  const endpoints = new Map<string, string>();
  if (header === undefined) return endpoints;
  const items = /(?:^|,) *([a-z*][a-z0-9_.*-]*) *= *"((?:[\x20-\x21\x23-\x5b\x5d-\x7e]|\\["\\])*)"/g;
  for (const item of header.matchAll(items)) {
    endpoints.set(item[1]!, item[2]!.replace(/\\(["\\])/g, "$1"));
  }
  return endpoints;
}

export function serializePolicyReportUrl(value: string): string {
  if (!URL.canParse(value)) return "";
  const url = new URL(value);
  if (url.protocol !== "http:" && url.protocol !== "https:") return url.protocol;
  url.username = "";
  url.password = "";
  url.hash = "";
  return url.href;
}

function readReportOnlyPolicy<Value extends Coep | Coop>(
  raw: string | undefined,
  parse: (value: string | null | undefined) => Value,
  documentUrl: string,
  endpoints: ReadonlyMap<string, string>,
): ReportOnlyPolicy<Value> | undefined {
  const value = parse(raw);
  if (value === "unsafe-none" || raw === undefined) return undefined;
  const parameters = policyItem.exec(raw.trim())?.groups?.["parameters"] ?? "";
  let group: string | undefined;
  for (const parameter of parameters.matchAll(policyParameter)) {
    if (parameter[1] !== "report-to") continue;
    const rawValue = parameter[2];
    group = rawValue?.startsWith('"') === true ? rawValue.slice(1, -1).replace(/\\(["\\])/g, "$1") : undefined;
  }
  const candidate = group === undefined ? undefined : endpoints.get(group);
  const url = candidate !== undefined && URL.canParse(candidate, documentUrl) ? new URL(candidate, documentUrl) : null;
  const endpoint = url !== null && (url.protocol === "http:" || url.protocol === "https:") &&
    url.username === "" && url.password === "" && isPotentiallyTrustworthyUrl(url.href)
    ? serializePolicyReportUrl(url.href) : undefined;
  return { value, documentUrl, ...(endpoint !== undefined ? { endpoint } : {}) };
}

export function readIsolationReportOnlyPolicies(headers: Readonly<Record<string, string>> | undefined, url: string): {
  readonly coep?: ReportOnlyPolicy<Coep>;
  readonly coop?: ReportOnlyPolicy<Coop>;
} {
  if (headers === undefined || !isPotentiallyTrustworthyUrl(url)) return {};
  const normalized = Object.fromEntries(Object.entries(headers).map(([name, value]) => [name.toLowerCase(), value]));
  const endpoints = parseReportingEndpoints(normalized["reporting-endpoints"]);
  const coep = readReportOnlyPolicy(normalized["cross-origin-embedder-policy-report-only"], parseCoep, url, endpoints);
  const coop = readReportOnlyPolicy(normalized["cross-origin-opener-policy-report-only"], parseCoop, url, endpoints);
  return { ...(coep !== undefined ? { coep } : {}), ...(coop !== undefined ? { coop } : {}) };
}

export function parseCoep(value: string | null | undefined): Coep {
  const v = value == null ? undefined : policyItem.exec(value.trim())?.[1]?.toLowerCase();
  if (v === "require-corp") return "require-corp";
  if (v === "credentialless") return "credentialless";
  return "unsafe-none";
}

export function parseCoop(value: string | null | undefined): Coop {
  const v = value == null ? undefined : policyItem.exec(value.trim())?.[1]?.toLowerCase();
  if (v === "same-origin") return "same-origin";
  if (v === "same-origin-allow-popups") return "same-origin-allow-popups";
  if (v === "noopener-allow-popups") return "noopener-allow-popups";
  return "unsafe-none";
}

export function parseCorp(value: string | null | undefined): Corp | null {
  const v = value?.trim();
  if (v === "same-origin" || v === "same-site" || v === "cross-origin") return v;
  return null;
}

function originOf(url: string): string | null {
  try {
    const origin = new URL(url).origin;
    return origin === "null" ? null : origin;
  } catch {
    return null;
  }
}

/**
 * `corpAllows` — whether a CORP response header permits the cross-origin
 * fetch (Fetch §"cross-origin resource policy check"):
 *  - `cross-origin` allows everyone;
 *  - `same-site` requires same site;
 *  - `same-origin` requires same origin;
 *  - absent ⇒ only same-origin requests pass (the header's default).
 */
export function corpAllows(
  corp: Corp | null,
  requestOrigin: string,
  resourceOrigin: string,
): boolean {
  const req = originOf(requestOrigin);
  const res = originOf(resourceOrigin);
  if (req === null || res === null) return corp === "cross-origin";
  const sameOrigin = req === res;
  switch (corp) {
    case "cross-origin":
      return true;
    case "same-site": {
      const source = new URL(req);
      const target = new URL(res);
      return registrableDomain(source.hostname) === registrableDomain(target.hostname) &&
        (source.protocol === "https:" || target.protocol !== "https:");
    }
    case "same-origin":
      return sameOrigin;
    default:
      return sameOrigin;
  }
}

/**
 * Whether `initiatorCoep` subjects a request to CORP/credentialless rules.
 * Per Fetch: only `no-cors` cross-origin fetches and cross-origin iframe
 * navigations are gated (CORS requests authorize via CORS itself;
 * `mode:"navigate"` top-level loads are exempt, but `destination:"iframe"`
 * subloads are not).
 */
export function coepApplies(mode: string, destination?: string): boolean {
  return mode === "no-cors" || (mode === "navigate" && isEmbeddedDestination(destination));
}

/**
 * `coopSeversOpenerLink` — the HTML spec table for whether an opened
 * auxiliary context keeps `window.opener`:
 *  - `same-origin`: severs unless BOTH docs are same-origin AND the openee
 *    also carries `same-origin`.
 *  - `same-origin-allow-popups`: severs unless same-origin openee whose
 *    coop is `unsafe-none`/`same-origin-allow-popups` — OR a cross-origin
 *    *popup* whose coop is `unsafe-none`.
 *  - `noopener-allow-popups`: severs unless the openee is a popup (any
 *    origin) — popups keep a window reference but no opener.
 *  - `unsafe-none`: never severs.
 *
 * `sameOrigin` compares the two DOCUMENT origins; `popup` is the
 * `window.open` feature bit (target=_blank links are not popups).
 */
export function coopSeversOpenerLink(
  openerCoop: Coop,
  openedCoop: Coop,
  sameOrigin: boolean,
  popup: boolean,
): boolean {
  switch (openerCoop) {
    case "unsafe-none":
      return false;
    case "same-origin":
      return !(sameOrigin && openedCoop === "same-origin");
    case "same-origin-allow-popups":
      return !(
        (sameOrigin &&
          (openedCoop === "unsafe-none" || openedCoop === "same-origin-allow-popups")) ||
        (!sameOrigin && popup && openedCoop === "unsafe-none")
      );
    case "noopener-allow-popups":
      return !popup;
  }
}

/**
 * `crossOriginIsolated` — the gate real browsers put on SharedArrayBuffer /
 * high-res timers: top-level COOP `same-origin` AND COEP `require-corp`
 * (or `credentialless`). Ancestor COEP consistency is enforced separately
 * (a require-corp embedder already blocks non-CORP'd children).
 */
export function crossOriginIsolated(coep: Coep, coop: Coop): boolean {
  return coop === "same-origin" && (coep === "require-corp" || coep === "credentialless");
}
