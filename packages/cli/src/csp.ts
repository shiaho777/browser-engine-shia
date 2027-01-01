/**
 * csp.ts — Content-Security-Policy enforcement (RFC 0027).
 *
 * A document carries a POLICY LIST (every `Content-Security-Policy` and
 * `…-Report-Only` response header is a separate policy — comma-separated
 * headers split — plus `<meta http-equiv>` policies). Enforcement is a
 * conjunction: a fetch directive check passes only when EVERY enforce-mode
 * policy allows it; report-only policies still observe and report.
 *
 * This module is pure policy: parse → match → verdict. The wiring points
 * (script collection, stylesheet collection, subresource discovery, guest
 * connect-src, iframe navigation, frame-ancestors) live in their call sites
 * — the engine's CSP boundary is the call sites' job, exactly like a real
 * browser where the policy container sits on the environment and each
 * fetch/script/parse step consults it.
 */
import { createHash } from "node:crypto";

import { Event, type EventInit } from "@browser-engine/guest/transport";
import { isHtmlElement, type DomTree } from "@browser-engine/ir/dom";

/** One parsed policy: a directive map plus where it came from. */
export interface CspPolicy {
  readonly source: "header" | "meta";
  /** `Content-Security-Policy-Report-Only`: observes, never blocks. */
  readonly reportOnly: boolean;
  /** directive-name → source-expression list (names lowercased). */
  readonly directives: ReadonlyMap<string, readonly string[]>;
}

/** Fetch-destination families CSP gates. */
export type CspFetchKind =
  | "script"
  | "style"
  | "img"
  | "connect"
  | "font"
  | "frame"
  | "worker"
  | "media"
  | "manifest"
  | "object"
  | "prefetch";

/** What an inline check is gated on (a `<script>`/`<style>` block's contents or a `style=` attribute). */
export interface CspInlineTarget {
  /** The element's `nonce` attribute (HTML strips it from getAttribute; the DOM keeps it). */
  readonly nonce?: string | undefined;
  /** The inline text being executed/applied — hashed against `'sha256-…'` sources. */
  readonly text?: string | undefined;
  /** `'strict-dynamic'`: created by a script that was itself trusted. */
  readonly trusted?: boolean | undefined;
}

/** Extra per-request facts for `check()` (script nonces / strict-dynamic trust). */
export interface CspRequestOptions {
  /** A nonce on the requesting element (`<script nonce=…>`). */
  readonly nonce?: string | undefined;
  /** `'strict-dynamic'`: inserted by a script that was itself trusted. */
  readonly trusted?: boolean | undefined;
  readonly redirected?: boolean;
}

/** One policy's verdict plus the violation it would report (when blocked). */
export interface CspViolation {
  /** The directive name as written (`script-src`), or the resolved fallback (`default-src`). */
  readonly directive: string;
  /** The directive the match was decided by after fallback resolution. */
  readonly effectiveDirective: string;
  readonly blockedUrl: string;
  readonly documentUrl: string;
  readonly disposition: "enforce" | "report";
  /** ≤40-char sample of the blocked inline source (spec's `sample` field). */
  readonly sample?: string;
}

interface SecurityPolicyViolationEventInit extends EventInit {
  readonly documentURI?: string;
  readonly referrer?: string;
  readonly blockedURI?: string;
  readonly effectiveDirective?: string;
  readonly violatedDirective?: string;
  readonly originalPolicy?: string;
  readonly disposition?: "enforce" | "report";
  readonly sourceFile?: string;
  readonly statusCode?: number;
  readonly lineNumber?: number;
  readonly columnNumber?: number;
  readonly sample?: string;
}

export class SecurityPolicyViolationEvent extends Event {
  readonly #data: SecurityPolicyViolationEventInit;

  constructor(type: string, init: SecurityPolicyViolationEventInit = {}) {
    super(type, init);
    this.#data = { ...init };
  }

  get documentURI(): string { return this.#data.documentURI ?? ""; }
  get referrer(): string { return this.#data.referrer ?? ""; }
  get blockedURI(): string { return this.#data.blockedURI ?? ""; }
  get effectiveDirective(): string { return this.#data.effectiveDirective ?? ""; }
  get violatedDirective(): string { return this.#data.violatedDirective ?? ""; }
  get originalPolicy(): string { return this.#data.originalPolicy ?? ""; }
  get disposition(): "enforce" | "report" { return this.#data.disposition ?? "enforce"; }
  get sourceFile(): string { return this.#data.sourceFile ?? ""; }
  get statusCode(): number { return this.#data.statusCode ?? 0; }
  get lineNumber(): number { return this.#data.lineNumber ?? 0; }
  get columnNumber(): number { return this.#data.columnNumber ?? 0; }
  get sample(): string { return this.#data.sample ?? ""; }
}

function violationUrl(source: string, documentUrl?: string): string {
  if (!URL.canParse(source)) return source;
  const url = new URL(source);
  if (url.protocol !== "http:" && url.protocol !== "https:") return url.protocol.slice(0, -1);
  if (documentUrl !== undefined && URL.canParse(documentUrl) && new URL(documentUrl).origin !== url.origin) {
    return url.origin;
  }
  url.username = "";
  url.password = "";
  url.hash = "";
  return url.href;
}

export interface CspVerdict {
  readonly allowed: boolean;
  readonly violations: readonly CspViolation[];
}

/** One CSP report destination: legacy `report-uri` URL or a `report-to` group. */
export interface CspReportTarget {
  readonly url: string;
  readonly kind: "report-uri" | "report-to";
  readonly group?: string;
}

/** The legacy `csp-report` fields shared by both delivery formats. */
function legacyCspReport(v: CspViolation): Record<string, unknown> {
  return {
    "document-uri": v.documentUrl,
    "violated-directive": v.directive,
    "effective-directive": v.effectiveDirective,
    "blocked-uri": v.blockedUrl,
    disposition: v.disposition,
    ...(v.sample !== undefined ? { "script-sample": v.sample } : {}),
  };
}

/**
 * Directive fallback chain (CSP3 §6.1.14): `frame-src`/`worker-src` fall
 * through `child-src` (worker also through `script-src`); the `-elem`/`-attr`
 * split directives refine their parent. `frame-ancestors` and the
 * reporting/navigation directives have NO default-src fallback.
 */
const FALLBACK: Readonly<Record<string, readonly string[]>> = {
  "script-src-elem": ["script-src-elem", "script-src", "default-src"],
  "script-src-attr": ["script-src-attr", "script-src", "default-src"],
  "style-src-elem": ["style-src-elem", "style-src", "default-src"],
  "style-src-attr": ["style-src-attr", "style-src", "default-src"],
  "script-src": ["script-src", "default-src"],
  "style-src": ["style-src", "default-src"],
  "img-src": ["img-src", "default-src"],
  "connect-src": ["connect-src", "default-src"],
  "font-src": ["font-src", "default-src"],
  "media-src": ["media-src", "default-src"],
  "manifest-src": ["manifest-src", "default-src"],
  "object-src": ["object-src", "default-src"],
  "prefetch-src": ["prefetch-src", "default-src"],
  "frame-src": ["frame-src", "child-src", "default-src"],
  "worker-src": ["worker-src", "child-src", "script-src", "default-src"],
  "form-action": ["form-action"],
};

const KIND_DIRECTIVE: Readonly<Record<CspFetchKind, string>> = {
  script: "script-src",
  style: "style-src",
  img: "img-src",
  connect: "connect-src",
  font: "font-src",
  frame: "frame-src",
  worker: "worker-src",
  media: "media-src",
  manifest: "manifest-src",
  object: "object-src",
  prefetch: "prefetch-src",
};

/** Parse one header/meta value into its (comma-separated) policy list. */
export function parseCspValue(value: string, source: "header" | "meta"): CspPolicy[] {
  const policies: CspPolicy[] = [];
  for (const policyText of value.split(",")) {
    const directives = new Map<string, string[]>();
    for (const part of policyText.split(";")) {
      const tokens = part.trim().split(/\s+/).filter(Boolean);
      if (tokens.length === 0) continue;
      const name = tokens[0]!.toLowerCase();
      // First occurrence wins per spec ("the first directive wins").
      if (!directives.has(name)) directives.set(name, tokens.slice(1));
    }
    if (directives.size > 0) {
      policies.push(
        Object.freeze({
          source,
          reportOnly: false,
          directives,
        }),
      );
    }
  }
  return policies;
}

/** Parse a response-header map into the enforcing + reporting policy list. */
export function cspFromHeaders(headers: Readonly<Record<string, string>>): CspPolicy[] {
  const out: CspPolicy[] = [];
  const enforce = headers["content-security-policy"];
  const reportOnly = headers["content-security-policy-report-only"];
  if (enforce !== undefined) {
    out.push(...parseCspValue(enforce, "header"));
  }
  if (reportOnly !== undefined) {
    out.push(...parseCspValue(reportOnly, "header").map((p) => ({ ...p, reportOnly: true })));
  }
  return out;
}

export function intersectSandboxTokens(
  ...groups: readonly (Iterable<string> | undefined)[]
): ReadonlySet<string> | undefined {
  let result: Set<string> | undefined;
  for (const group of groups) {
    if (group === undefined) continue;
    const tokens = new Set(Array.from(group, (token) => token.toLowerCase()));
    if (tokens.has("allow-top-navigation")) tokens.add("allow-top-navigation-by-user-activation");
    result = result === undefined ? tokens : new Set([...result].filter((token) => tokens.has(token)));
  }
  return result;
}

function sandboxTokensForPolicies(policies: readonly CspPolicy[], inherited?: ReadonlySet<string>): ReadonlySet<string> | undefined {
  return intersectSandboxTokens(
    inherited,
    ...policies.filter((policy) => policy.source === "header" && !policy.reportOnly)
      .map((policy) => policy.directives.get("sandbox")),
  );
}

export function workerSandboxAllows(headers: Readonly<Record<string, string>>): boolean {
  const tokens = sandboxTokensForPolicies(cspFromHeaders(headers));
  return tokens === undefined || (tokens.has("allow-scripts") && tokens.has("allow-same-origin"));
}

/**
 * `<meta http-equiv="Content-Security-Policy" content="…">` — meta policies
 * cannot carry `frame-ancestors`/`report-uri`/`sandbox` (the tokenizer keeps
 * them but enforcement ignores them — matching spec §meta-element behavior).
 */
export function cspFromMeta(dom: DomTree): CspPolicy[] {
  const out: CspPolicy[] = [];
  const visit = (id: DomTree["root"]): void => {
    const node = dom.nodes.get(id);
    if (node === undefined) return;
    if (isHtmlElement(node) && node.tag === "template" && node.templateContent === undefined) return;
    if (isHtmlElement(node) && node.tag === "meta") {
      const equiv = node.attrs?.get("http-equiv")?.trim().toLowerCase();
      const content = node.attrs?.get("content");
      if (equiv === "content-security-policy" && content !== undefined) {
        for (const p of parseCspValue(content, "meta")) {
          const directives = new Map(p.directives);
          directives.delete("frame-ancestors");
          directives.delete("report-uri");
          directives.delete("sandbox");
          if (directives.size > 0) out.push(Object.freeze({ ...p, directives }));
        }
      }
    }
    for (const c of node.children) visit(c);
  };
  visit(dom.root);
  return out;
}

function originOf(url: string): string | null {
  try {
    const u = new URL(url);
    return u.origin === "null" ? null : u.origin;
  } catch {
    return null;
  }
}

/**
 * `'self'`: same origin — and per CSP3 an http(s) document's `self` ALSO
 * matches the `ws:`/`wss:` socket schemes of the same host (websocket
 * connections are same-site even though the scheme differs).
 */
function matchesSelf(url: string, documentUrl: string): boolean {
  const doc = new URL(documentUrl);
  const target = new URL(url);
  if (target.origin === doc.origin && target.origin !== "null") return true;
  const docIsHttp = doc.protocol === "http:" || doc.protocol === "https:";
  const sameHost =
    target.hostname === doc.hostname &&
    (target.port || defaultPort(target.protocol)) === (doc.port || defaultPort(doc.protocol));
  if (!docIsHttp || !sameHost) return false;
  if (doc.protocol === "http:") return target.protocol === "ws:";
  return target.protocol === "wss:" || target.protocol === "https:";
}

function defaultPort(protocol: string): string {
  return protocol === "https:" || protocol === "wss:" ? "443" : protocol === "http:" || protocol === "ws:" ? "80" : "";
}

/**
 * Does a single source-expression match `url`? Scheme sources (`https:`),
 * host sources (`*.x.com`, `x.com`, `x.com:8443`, ports `x.com:*`), `*`,
 * and `'self'`; everything else (`'nonce-*'`, hashes, `'unsafe-*'`) is not a
 * URL source.
 */
function matchesSourcePath(source: string, path: string): boolean {
  if (source === "") return true;
  const prefix = source.endsWith("/");
  const parts = source.split("/");
  if (prefix) parts.pop();
  const candidate = path.split("/");
  if (prefix ? candidate.length <= parts.length : candidate.length !== parts.length) return false;
  try {
    return parts.every((part, index) => decodeURIComponent(part) === decodeURIComponent(candidate[index]!));
  } catch {
    return false;
  }
}

function sourceMatchesUrl(source: string, url: string, documentUrl: string, redirected = false): boolean {
  const s = source.toLowerCase();
  if (s === "'none'" || s.startsWith("'")) return false;
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return false;
  }
  if (s === "*") {
    // `*` matches any URL except the non-network schemes (CSP3: data:, blob:,
    // filesystem: are never covered by a bare wildcard).
    return ["http:", "https:", "ws:", "wss:"].includes(target.protocol) ||
      (target.origin !== "null" && URL.canParse(documentUrl) && target.protocol === new URL(documentUrl).protocol);
  }
  if (/^[a-z][a-z\d+.-]*:$/.test(s)) {
    // scheme source — `https:` ALSO admits `wss:`? No: scheme matching is
    // exact except that `http:`/`https:` upgrade-matches (http: source covers
    // https: targets per CSP3 scheme-source rules).
    const scheme = s.slice(0, -1);
    if (scheme === "http") return target.protocol === "http:" || target.protocol === "https:";
    if (scheme === "ws") return target.protocol === "ws:" || target.protocol === "wss:";
    return target.protocol === `${scheme}:`;
  }
  if (s === "'self'") return false; // handled earlier — defensive
  // host-source: [*.]host[:port]  (optionally scheme://host[:port])
  const expression = /^(?:([a-z][a-z\d+.-]*):\/\/)?(\[[a-f\d:.]+\]|[a-z\d.*-]+)(?::(\*|\d+))?(\/[^?#]*)?$/i.exec(source);
  if (expression === null) return false;
  const [, scheme, hostname, port, path = ""] = expression;
  const protocol = scheme === undefined && URL.canParse(documentUrl) ? new URL(documentUrl).protocol : `${scheme?.toLowerCase() ?? ""}:`;
  const upgrade = protocol === "http:" && target.protocol === "https:" ||
    protocol === "ws:" && target.protocol === "wss:";
  if (target.protocol !== protocol && !upgrade) return false;
  const host = hostname!.toLowerCase();
  if (host.startsWith("*.")) {
    if (!target.hostname.endsWith(host.slice(1))) return false;
  } else if (host !== "*" && target.hostname !== host) {
    return false;
  }
  if (port === undefined && target.port !== "") return false;
  if (port !== undefined && port !== "*" && port !== (target.port || defaultPort(target.protocol)) &&
    !(upgrade && port === "80" && target.port === "")) return false;
  return redirected || matchesSourcePath(path, target.pathname);
}

/** Base64 digest of the inline source under `alg` ("sha256" | "sha384" | "sha512"). */
export function cspHash(alg: string, text: string): string {
  return createHash(alg).update(text, "utf8").digest("base64");
}

/** The directive's source list, following the fallback chain; `undefined` = unrestricted. */
function directiveSources(policy: CspPolicy, directive: string): readonly string[] | undefined {
  for (const name of FALLBACK[directive] ?? [directive, "default-src"]) {
    const v = policy.directives.get(name);
    if (v !== undefined) return v;
  }
  return undefined;
}

function resolvedDirectiveName(policy: CspPolicy, directive: string): string {
  for (const name of FALLBACK[directive] ?? [directive, "default-src"]) {
    if (policy.directives.has(name)) return name;
  }
  return directive;
}

/**
 * `'unsafe-inline'` is ignored when the SAME directive also lists a nonce or
 * hash source (CSP3 §6.7.2.4 — you cannot opt back into inline code you
 * just opted out of by committing to nonces); `'strict-dynamic'` likewise
 * suppresses it for script-src.
 */
function unsafeInlineEffective(sources: readonly string[]): boolean {
  if (!sources.includes("'unsafe-inline'")) return false;
  if (sources.includes("'strict-dynamic'")) return false;
  const hasNonceOrHash = sources.some(
    (s) => s.startsWith("'nonce-") || s.startsWith("'sha256-") || s.startsWith("'sha384-") || s.startsWith("'sha512-"),
  );
  return !hasNonceOrHash;
}

/** `'strict-dynamic'` applies to script fetch directives only (not `-attr`). */
function strictDynamicIn(policy: CspPolicy, directive: string, kind: "elem" | "attr"): boolean {
  if (kind === "attr" || (directive !== "script-src" && directive !== "script-src-elem")) return false;
  const name = resolvedDirectiveName(policy, directive);
  if (name !== "script-src" && name !== "script-src-elem" && name !== "default-src") return false;
  return directiveSources(policy, directive)?.includes("'strict-dynamic'") ?? false;
}

/** A nonce source matches exactly; the `'nonce-` prefix is case-insensitive. */
function nonceMatches(sources: readonly string[], nonce: string | undefined): boolean {
  if (nonce === undefined || nonce === "") return false;
  return sources.some((source) => /^'nonce-(.+)'$/i.exec(source)?.[1] === nonce);
}

function inlineAllowedBy(
  policy: CspPolicy,
  directive: string,
  target: CspInlineTarget,
): boolean {
  const sources = directiveSources(policy, directive);
  if (sources === undefined) return true;
  // `'strict-dynamic'`: a script created by a trusted script runs even without
  // its own nonce. `'unsafe-inline'` is ignored below.
  if (target.trusted === true && strictDynamicIn(policy, directive, "elem")) return true;
  if (unsafeInlineEffective(sources)) return true;
  // Attributes vs elements (CSP3 §6.7.2.3): nonces apply to ELEMENTS only —
  // `style=`/`on*=` attributes carry no nonce; attribute blocks instead open
  // hash matching only when the list carries 'unsafe-hashes'.
  const isAttr = directive.endsWith("-attr");
  if (!isAttr && nonceMatches(sources, target.nonce)) return true;
  const hashApplies = !isAttr || sources.includes("'unsafe-hashes'");
  if (hashApplies && target.text !== undefined) {
    for (const s of sources) {
      // The algorithm prefix is case-insensitive; the base64 DIGEST is not —
      // lowercasing the whole source would corrupt it.
      const m = /^'(sha256|sha384|sha512)-(.+)'$/i.exec(s);
      if (m !== null && m[2] === cspHash(m[1]!.toLowerCase(), target.text)) return true;
    }
  }
  return false;
}

function urlAllowedBy(
  policy: CspPolicy,
  directive: string,
  url: string,
  documentUrl: string,
  options?: CspRequestOptions,
  redirected = false,
): boolean {
  const sources = directiveSources(policy, directive);
  if (sources === undefined) return true;
  // CSP3 §6.7.2.4 `'strict-dynamic'`: host-source, scheme-source, `'self'` and
  // `'unsafe-inline'` are ignored for script fetches. Only a matching nonce or
  // a script created by an already-trusted script may load.
  if (strictDynamicIn(policy, directive, "elem")) {
    return options?.trusted === true || nonceMatches(sources, options?.nonce);
  }
  if ((directive === "script-src" || directive === "script-src-elem") && nonceMatches(sources, options?.nonce)) return true;
  for (const s of sources) {
    if (s.toLowerCase() === "'self'") {
      try {
        if (matchesSelf(url, documentUrl)) return true;
      } catch {
        /* unparsable doc URL — cannot be self */
      }
      continue;
    }
    if (sourceMatchesUrl(s, url, documentUrl, redirected)) return true;
  }
  return false;
}

function makeViolation(
  policy: CspPolicy,
  directive: string,
  url: string,
  documentUrl: string,
  sample?: string,
): CspViolation {
  return {
    directive,
    effectiveDirective: resolvedDirectiveName(policy, directive),
    blockedUrl: url,
    documentUrl,
    disposition: policy.reportOnly ? "report" : "enforce",
    ...(sample !== undefined ? { sample: sample.slice(0, 40) } : {}),
  };
}

/**
 * The document's enforcement context: every check returns allowed?
 * + violations; the caller posts `reportViolation`s through its own
 * reporter so this module never does I/O itself.
 */
interface FormActionSnapshot {
  readonly url: string;
  readonly policies: readonly {
    readonly source: CspPolicy["source"];
    readonly reportOnly: boolean;
    readonly directives: readonly [string, readonly string[]][];
  }[];
  readonly endpoints: readonly [string, string][];
}

export class CspContext {
  readonly policies: readonly CspPolicy[];
  readonly documentUrl: string;
  /** `Reporting-Endpoints` group → URL (empty when the header is absent). */
  readonly reportingEndpoints: ReadonlyMap<string, string>;
  readonly violations: CspViolation[] = [];
  readonly sandboxTokens: ReadonlySet<string> | undefined;
  readonly #violationPolicy = new WeakMap<CspViolation, CspPolicy>();
  readonly #violationListeners = new Set<() => void>();
  onFormActionViolation?: (violation: CspViolation) => void;

  constructor(
    policies: readonly CspPolicy[],
    documentUrl: string,
    reportingEndpoints: ReadonlyMap<string, string> = new Map(),
    inheritedSandbox?: ReadonlySet<string>,
  ) {
    this.policies = policies;
    this.documentUrl = documentUrl;
    this.reportingEndpoints = reportingEndpoints;
    this.sandboxTokens = sandboxTokensForPolicies(policies, inheritedSandbox);
  }

  #record(violation: CspViolation, policy?: CspPolicy): void {
    if (policy !== undefined) this.#violationPolicy.set(violation, policy);
    this.violations.push(violation);
    for (const listener of this.#violationListeners) listener();
  }

  observeViolations(listener: () => void): () => void {
    this.#violationListeners.add(listener);
    return () => { this.#violationListeners.delete(listener); };
  }

  violationEvent(violation: CspViolation, referrer = ""): SecurityPolicyViolationEvent {
    const policy = this.#violationPolicy.get(violation);
    const event = new SecurityPolicyViolationEvent("securitypolicyviolation", {
      bubbles: true,
      composed: true,
      documentURI: violationUrl(violation.documentUrl),
      blockedURI: violationUrl(violation.blockedUrl, violation.documentUrl),
      effectiveDirective: violation.directive,
      violatedDirective: violation.directive,
      referrer: violationUrl(referrer),
      originalPolicy: policy === undefined ? "" : [...policy.directives].map(([name, values]) => [name, ...values].join(" ")).join("; "),
      disposition: violation.disposition,
      sample: violation.sample ?? "",
    });
    event._setTrusted(true);
    return event;
  }

  /** True when no CSP applies at all — fast path for policy-free documents. */
  get empty(): boolean {
    return this.policies.length === 0 && this.sandboxTokens === undefined;
  }

  get treatsAddressAsPublic(): boolean {
    return this.policies.some((policy) => policy.source === "header" && !policy.reportOnly && policy.directives.has("treat-as-public-address"));
  }

  allowsSandbox(token: string): boolean {
    return this.sandboxTokens?.has(token) ?? true;
  }

  allowsUntrustedScriptSink(sink: string, input: string): boolean {
    let allowed = true;
    const directive = "require-trusted-types-for";
    for (const policy of this.policies) {
      if (!policy.directives.get(directive)?.includes("'script'")) continue;
      this.#record({
        directive,
        effectiveDirective: directive,
        blockedUrl: "trusted-types-sink",
        documentUrl: this.documentUrl,
        disposition: policy.reportOnly ? "report" : "enforce",
        sample: `${sink}|${input.trim().slice(0, 40)}`,
      }, policy);
      if (!policy.reportOnly) allowed = false;
    }
    return allowed;
  }

  checkFormAction(url: string, redirected = false): CspVerdict {
    const verdict = this.#checkUrl("form-action", url, undefined, redirected);
    for (const violation of verdict.violations) this.onFormActionViolation?.(violation);
    return verdict;
  }

  formActionSnapshot(): string | undefined {
    const policies = this.policies.filter((policy) => policy.directives.has("form-action"));
    if (policies.length === 0) return undefined;
    return JSON.stringify({
      url: this.documentUrl,
      policies: policies.map(({ source, reportOnly, directives }) => ({
        source, reportOnly,
        directives: [...directives].filter(([name]) => ["form-action", "report-to", "report-uri"].includes(name)),
      })),
      endpoints: [...this.reportingEndpoints],
    } satisfies FormActionSnapshot);
  }

  static fromFormActionSnapshot(snapshot: string): CspContext {
    const { url, policies, endpoints } = JSON.parse(snapshot) as FormActionSnapshot;
    return new CspContext(policies.map(({ source, reportOnly, directives }) => ({
      source, reportOnly, directives: new Map(directives),
    })), url, new Map(endpoints));
  }

  /**
   * Fetch-directive check for a subresource URL (`script-src`, `img-src`,
   * `connect-src`, …). Allowed only when EVERY enforce-mode policy allows;
   * report-only policies still record a violation.
   */
  check(kind: CspFetchKind, url: string, variant?: "elem" | "attr", options?: CspRequestOptions): CspVerdict {
    if (kind === "script" && !this.allowsSandbox("allow-scripts")) return { allowed: false, violations: [] };
    // `-elem`/`-attr` refine the fetch directive for element-originated
    // requests (`<script src>` is a script-src-elem fetch; a module specifier
    // import is plain script-src) — the fallback table supplies the chain.
    const directive =
      variant !== undefined ? `${KIND_DIRECTIVE[kind]}-${variant}` : KIND_DIRECTIVE[kind];
    return this.#checkUrl(directive, url, options, options?.redirected);
  }

  #checkUrl(directive: string, url: string, options?: CspRequestOptions, redirected = false): CspVerdict {
    const violations: CspViolation[] = [];
    const sourceUrl = directive === "object-src" && url === "" ? this.documentUrl : url;
    let blocked = false;
    for (const policy of this.policies) {
      if (urlAllowedBy(policy, directive, sourceUrl, this.documentUrl, options, redirected)) continue;
      const violation = makeViolation(policy, directive, url, this.documentUrl);
      violations.push(violation);
      this.#record(violation, policy);
      if (!policy.reportOnly) blocked = true;
    }
    return { allowed: !blocked, violations };
  }

  /**
   * Inline check for `<script>`/`<style>` element bodies and `style=`
   * attributes. `elemKind` refines the directive (`style-src-attr` for
   * attributes, `…-elem` for elements).
   */
  checkInline(
    kind: "script" | "style",
    target: CspInlineTarget,
    variant: "elem" | "attr" = "elem",
  ): CspVerdict {
    if (kind === "script" && !this.allowsSandbox("allow-scripts")) return { allowed: false, violations: [] };
    const directive = `${kind}-src-${variant}`;
    const violations: CspViolation[] = [];
    let blocked = false;
    for (const policy of this.policies) {
      if (inlineAllowedBy(policy, directive, target)) continue;
      const sample = directiveSources(policy, directive)?.includes("'report-sample'") === true ? target.text : undefined;
      const violation = makeViolation(policy, directive, "inline", this.documentUrl, sample);
      violations.push(violation);
      this.#record(violation, policy);
      if (!policy.reportOnly) blocked = true;
    }
    return { allowed: !blocked, violations };
  }

  inlineStylePolicyStable(before: string | null, after: string | null): boolean {
    return this.policies.every(policy => policy.reportOnly ||
      inlineAllowedBy(policy, "style-src-attr", { text: before ?? "" }) ===
      inlineAllowedBy(policy, "style-src-attr", { text: after ?? "" }));
  }

  /**
   * `frame-ancestors`: this document's OWN policies gate the ancestor
   * origins embedding it — the check runs on the EMBEDDED document. Every
   * ancestor origin must match SOME source in the list (`self` = the
   * document's own origin). No `default-src` fallback (spec: it is a
   * navigation directive).
   */
  checkAncestors(ancestorOrigins: readonly string[]): boolean {
    if (ancestorOrigins.length === 0) return true;
    for (const policy of this.policies) {
      if (policy.reportOnly) continue;
      const sources = policy.directives.get("frame-ancestors");
      if (sources === undefined) continue;
      if (sources.length === 0 || sources.includes("'none'")) return false;
      for (const origin of ancestorOrigins) {
        const ok = sources.some((s) => {
          if (s === "'self'") return origin === originOf(this.documentUrl);
          if (s === "*") return true;
          return sourceMatchesUrl(s, origin, this.documentUrl);
        });
        if (!ok) return false;
      }
    }
    return true;
  }

  /**
   * `upgrade-insecure-requests` (CSP3 §upgrade): with the directive present
   * on ANY enforce policy, `http:` subresource URLs of a secure document are
   * rewritten to `https:` before fetch — same-site AND cross-site for
   * subresources (the nav-only exemption is a documented bound).
   */
  get upgradeInsecure(): boolean {
    if (!/^https:/i.test(this.documentUrl)) return false;
    return this.policies.some((p) => p.directives.has("upgrade-insecure-requests"));
  }

  /** `block-all-mixed-content`: http subresources of a secure doc hard-block. */
  get blockMixed(): boolean {
    if (!/^https:/i.test(this.documentUrl)) return false;
    return this.policies.some((p) => p.directives.has("block-all-mixed-content"));
  }

  /** Apply `upgrade-insecure-requests` to a subresource URL. */
  upgrade(url: string): string {
    if (!this.upgradeInsecure || !/^http:\/\//i.test(url)) return url;
    return `https://${url.slice(7)}`;
  }

  /**
   * Mixed-content + upgrade gate ahead of a subresource fetch. Upgrade first
   * (it can rescue an http URL), then hard-block under
   * `block-all-mixed-content`; an http target on an https doc without
   * `block-all-mixed-content` passes through here — the network stack then
   * applies the BASELINE Mixed Content Level 2 rules (RFC 0029: blockable
   * destinations reject, optionally-blockable media upgrades).
   */
  gateSubresourceUrl(url: string): { url: string; blocked: boolean } {
    const upgraded = this.upgrade(url);
    if (this.blockMixed && /^http:\/\//i.test(upgraded)) {
      this.#record({
        directive: "block-all-mixed-content",
        effectiveDirective: "block-all-mixed-content",
        blockedUrl: url,
        documentUrl: this.documentUrl,
        disposition: "enforce",
      });
      return { url: upgraded, blocked: true };
    }
    return { url: upgraded, blocked: false };
  }

  /**
   * `unsafe-eval` — guest `eval()`/`new Function()` are allowed only when no
   * enforcing `script-src`/`default-src` policy omits the keyword. With no
   * policy the realm behaves as today (allowed).
   */
  get allowsEval(): boolean {
    for (const p of this.policies) {
      if (p.reportOnly) continue;
      const name = resolvedDirectiveName(p, "script-src");
      const sources = directiveSources(p, name);
      if (sources !== undefined && !sources.includes("'unsafe-eval'")) return false;
    }
    return true;
  }

  recordBlockedEval(): void {
    for (const policy of this.policies) {
      const sources = directiveSources(policy, "script-src");
      if (sources !== undefined && !sources.includes("'unsafe-eval'")) {
        this.#record(makeViolation(policy, "script-src", "eval", this.documentUrl), policy);
      }
    }
  }

  /**
   * Whether `nonce` satisfies an enforcing `script-src` nonce source. The
   * runtime uses this to seed `'strict-dynamic'` trust: a nonced bootstrap
   * script may create further scripts without nonces.
   */
  nonceAllowsScript(nonce: string | undefined): boolean {
    if (nonce === undefined || nonce === "") return false;
    for (const policy of this.policies) {
      if (policy.reportOnly) continue;
      if (nonceMatches(directiveSources(policy, "script-src") ?? [], nonce)) return true;
    }
    return false;
  }

  /** All report-uri endpoints across the policy list. */
  reportEndpoints(): string[] {
    return [...new Set(this.reportTargets().map((t) => t.url))];
  }

  /**
   * Every delivery target: legacy `report-uri` URLs plus `report-to` groups
   * resolved through the document's `Reporting-Endpoints` header.
   */
  reportTargets(violation?: CspViolation): CspReportTarget[] {
    const out: CspReportTarget[] = [];
    const seen = new Set<string>();
    const matchingPolicy = violation === undefined ? undefined : this.#violationPolicy.get(violation);
    for (const p of matchingPolicy === undefined ? this.policies : [matchingPolicy]) {
      for (const u of p.directives.get("report-uri") ?? []) {
        const key = `uri\u0000${u}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ url: u, kind: "report-uri" });
      }
      for (const group of p.directives.get("report-to") ?? []) {
        const url = this.reportingEndpoints.get(group);
        if (url === undefined) continue; // unknown group: no endpoint.
        const key = `to\u0000${group}\u0000${url}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push({ url, kind: "report-to", group });
      }
    }
    return out;
  }

  /**
   * The report JSON body for one violation: the legacy `csp-report` shape for
   * `report-uri`, or the Reporting API batch shape for `report-to`.
   */
  reportBody(v: CspViolation, kind: "report-uri" | "report-to" = "report-uri"): string {
    if (kind === "report-to") return this.reportToBody([v]);
    return JSON.stringify({ "csp-report": legacyCspReport(v) });
  }

  /** One Reporting API POST body for a whole violation batch. */
  reportToBody(violations: readonly CspViolation[]): string {
    return JSON.stringify(
      violations.map((v) => ({
        type: "csp-violation",
        url: v.documentUrl,
        body: {
          documentURL: v.documentUrl,
          blockedURL: v.blockedUrl,
          effectiveDirective: v.effectiveDirective,
          disposition: v.disposition,
          ...(v.sample !== undefined ? { sample: v.sample } : {}),
        },
      })),
    );
  }
}

/**
 * Parse the Reporting API's `Reporting-Endpoints` header:
 * `group="https://…", group2="https://…"`. Unknown/malformed entries are
 * ignored; the map is group name → URL.
 */
export function parseReportingEndpoints(header: string | undefined): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  if (header === undefined || header.trim() === "") return out;
  const re = /([^=,\s]+)\s*=\s*"([^"]*)"/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(header)) !== null) {
    const group = match[1]!.trim();
    const url = match[2]!.trim();
    if (group !== "" && url !== "") out.set(group, url);
  }
  return out;
}

/** Case-insensitive header lookup (response-header maps vary by caller). */
function headerValue(
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
): string | undefined {
  if (headers === undefined) return undefined;
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/**
 * Assemble a document's policy context from its response headers + meta
 * elements. `headers` may be absent (harness/static paths) — meta policies
 * still apply. `Reporting-Endpoints` resolves `report-to` groups.
 */
export function documentCsp(
  dom: DomTree,
  documentUrl: string,
  headers?: Readonly<Record<string, string>>,
  inheritedSandbox?: ReadonlySet<string>,
  inheritedCsp?: CspContext,
): CspContext {
  const policies: CspPolicy[] = [
    ...(inheritedCsp?.policies.map((policy) => {
      const directives = new Map(policy.directives);
      directives.delete("frame-ancestors");
      return { ...policy, directives };
    }) ?? []),
    ...(headers !== undefined ? cspFromHeaders(headers) : []),
    ...cspFromMeta(dom),
  ];
  const reporting = new Map([
    ...(inheritedCsp?.reportingEndpoints ?? []),
    ...parseReportingEndpoints(headerValue(headers, "reporting-endpoints")),
  ]);
  return new CspContext(
    policies, documentUrl === "about:blank" ? inheritedCsp?.documentUrl ?? documentUrl : documentUrl, reporting, inheritedSandbox,
  );
}
