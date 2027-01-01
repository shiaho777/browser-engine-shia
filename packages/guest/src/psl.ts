/**
 * Public Suffix List matching (registrable domain / "site").
 *
 * `same-site` is not "the last two labels": `a.example.co.uk` and
 * `b.example.co.uk` share `example.co.uk`, while `a.github.io` and
 * `b.github.io` are different sites because `github.io` is a public suffix.
 * The rule data is generated from the PSL (`generated/public-suffixes.ts`);
 * this module applies the prevailing-rule algorithm (exact > wildcard,
 * exception rules carve out their parent).
 */

import { createRequire } from "node:module";
import { isIP } from "node:net";
import { domainToASCII } from "node:url";

type RuleData = typeof import("./generated/public-suffixes.js");
let rules: RuleData | undefined;

function containsRule(rules: readonly string[], name: string): boolean {
  let begin = 0, end = rules.length;
  while (begin < end) {
    const mid = (begin + end) >>> 1;
    const value = rules[mid]!;
    if (value === name) return true;
    if (value < name) begin = mid + 1;
    else end = mid;
  }
  return false;
}

const recentHosts = new Map<string, { suffix: number; domain: string; publicSuffix: boolean }>();

/** Lowercase, strip brackets/trailing dots, and convert IDN labels to ASCII. */
function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith("[")) h = h.slice(1, -1);
  if (h.startsWith(".")) h = h.slice(1);
  if (h.endsWith(".")) h = h.slice(0, -1);
  if (/[^\p{ASCII}]/u.test(h)) {
    const ascii = domainToASCII(h);
    if (ascii !== "") h = ascii;
  }
  return h;
}

function resolveHost(host: string) {
  const h = normalizeHost(host);
  const hit = recentHosts.get(h);
  if (hit) return hit;
  if (!h || isIP(h)) return { suffix: 0, domain: h, publicSuffix: false };
  const { PSL_EXCEPTION, PSL_EXACT, PSL_WILDCARD } =
    rules ??= createRequire(import.meta.url)("./generated/public-suffixes.js") as RuleData;
  const labels = h.split(".");
  let candidate = h;
  let suffix = 1;
  for (let n = labels.length; n > 0; n--) {
    if (containsRule(PSL_EXCEPTION, "!" + candidate)) {
      suffix = n - 1;
      break;
    }
    if (containsRule(PSL_EXACT, candidate)) {
      suffix = n;
      break;
    }
    if (n === 1) break;
    candidate = candidate.slice(candidate.indexOf(".") + 1);
    if (containsRule(PSL_WILDCARD, candidate)) {
      suffix = n;
      break;
    }
  }
  const result = { suffix, domain: labels.length <= suffix + 1 ? h : labels.slice(-suffix - 1).join("."),
    publicSuffix: labels.length <= suffix };
  if (h.length <= 253) {
    if (recentHosts.size >= 256) recentHosts.delete(recentHosts.keys().next().value!);
    recentHosts.set(h, result);
  }
  return result;
}

export function publicSuffixLength(host: string): number {
  return resolveHost(host).suffix;
}

export function registrableDomain(host: string): string {
  return resolveHost(host).domain;
}

export function isPublicSuffix(host: string): boolean {
  return resolveHost(host).publicSuffix;
}

/** Whether two hostnames share a registrable domain. */
export function sameSiteHost(a: string, b: string): boolean {
  return registrableDomain(a) === registrableDomain(b);
}

/** `scheme://registrable-domain` for `url`, or null for opaque origins. */
export function siteOfUrl(url: string): string | null {
  try {
    const u = new URL(url);
    if (u.origin === "null") return null;
    return `${u.protocol}//${registrableDomain(u.hostname)}`;
  } catch {
    return null;
  }
}
