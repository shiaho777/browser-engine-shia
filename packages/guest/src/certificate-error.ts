export type CertificateErrorReason =
  | "untrusted"
  | "hostname-mismatch"
  | "expired"
  | "not-yet-valid"
  | "revoked"
  | "invalid"
  | "trust-store";

const description: Readonly<Record<CertificateErrorReason, string>> = {
  untrusted: "The certificate was issued by an authority Shia does not trust.",
  "hostname-mismatch": "The certificate does not identify this site.",
  expired: "The site's certificate has expired.",
  "not-yet-valid": "The site's certificate is not valid yet.",
  revoked: "The site's certificate has been revoked.",
  invalid: "Shia could not verify the site's certificate.",
  "trust-store": "Shia could not read the certificate trust store.",
};

export class NetworkCertificateError extends Error {
  constructor(
    readonly url: string,
    readonly reason: CertificateErrorReason,
    readonly hsts: boolean,
    options?: ErrorOptions,
  ) {
    super(description[reason], options);
    this.name = "NetworkCertificateError";
  }
}

const nodeReasons = new Map<string, CertificateErrorReason>([
  ["ERR_TLS_CERT_ALTNAME_INVALID", "hostname-mismatch"],
  ["CERT_HAS_EXPIRED", "expired"],
  ["CERT_NOT_YET_VALID", "not-yet-valid"],
  ["CERT_REVOKED", "revoked"],
  ["DEPTH_ZERO_SELF_SIGNED_CERT", "untrusted"],
  ["SELF_SIGNED_CERT_IN_CHAIN", "untrusted"],
  ["UNABLE_TO_GET_ISSUER_CERT", "untrusted"],
  ["UNABLE_TO_GET_ISSUER_CERT_LOCALLY", "untrusted"],
  ["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "untrusted"],
  ["CERT_UNTRUSTED", "untrusted"],
  ["CERT_REJECTED", "invalid"],
  ["CERT_SIGNATURE_FAILURE", "invalid"],
  ["INVALID_CA", "invalid"],
  ["INVALID_PURPOSE", "invalid"],
  ["PATH_LENGTH_EXCEEDED", "invalid"],
]);

export function nodeCertificateReason(error: unknown): CertificateErrorReason | undefined {
  const seen = new Set<object>();
  let current = error;
  while (typeof current === "object" && current !== null && !seen.has(current)) {
    seen.add(current);
    const entry = current as { code?: unknown; cause?: unknown };
    const reason = typeof entry.code === "string" ? nodeReasons.get(entry.code) : undefined;
    if (reason !== undefined) return reason;
    current = entry.cause;
  }
  return undefined;
}

export function curlCertificateReason(code: number | null, diagnostic: string): CertificateErrorReason | undefined {
  if (code === 77) return "trust-store";
  if (code === 90 || code === 91) return "invalid";
  if (code !== 51 && code !== 60) return undefined;
  if (/subject name.*match|host ?name.*mismatch|certificate subject.*does not match/i.test(diagnostic)) return "hostname-mismatch";
  if (/certificate.*expir/i.test(diagnostic)) return "expired";
  if (/not yet valid/i.test(diagnostic)) return "not-yet-valid";
  if (/revoked/i.test(diagnostic)) return "revoked";
  if (/self.sign|issuer|certificate chain|certificate authority|unable to verify/i.test(diagnostic)) return "untrusted";
  return "invalid";
}
