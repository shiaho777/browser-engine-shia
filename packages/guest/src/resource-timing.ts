export interface NetworkResourceTiming {
  readonly name: string;
  readonly initiatorType: string;
  readonly startTime: number;
  readonly redirectStart: number;
  readonly redirectEnd: number;
  readonly fetchStart: number;
  readonly domainLookupStart: number;
  readonly domainLookupEnd: number;
  readonly nextHopProtocol: string;
  readonly requestStart: number;
  readonly responseStart: number;
  readonly responseEnd: number;
  readonly encodedBodySize: number;
  readonly decodedBodySize: number;
  readonly transferSize: number;
  readonly responseStatus: number;
  readonly deliveryType: "" | "cache";
}

export type ResourceTimingSink = (timing: NetworkResourceTiming) => void;

export function timingAllowsOrigin(header: string | undefined, origin: string | null): boolean {
  return header?.split(",").some((part) => {
    const value = part.trim();
    return value === "*" || value === origin;
  }) ?? false;
}

export function resourceInitiatorType(destination: string | undefined): string {
  switch (destination) {
    case "image": return "img";
    case "style":
    case "font": return "css";
    case undefined:
    case "empty": return "other";
    default: return destination;
  }
}
