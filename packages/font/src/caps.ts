export type CapsTransform = "lowercase" | "uppercase" | "all";

export interface CapsPlan {
  readonly features: readonly string[];
  readonly transform?: CapsTransform;
  readonly nativeUppercaseFallback?: true;
}

const LOWERCASE = /\p{Lowercase}/u;
const UPPERCASE = /\p{Uppercase}|\p{Lt}/u;
export const SMALL_CAPS_SCALE = 0.7;

export function capsPlan(variant: string, features: readonly string[], synthesize: boolean): CapsPlan {
  const has = (...tags: string[]): boolean => tags.every((tag) => features.includes(tag));
  switch (variant) {
    case "petite-caps":
      if (has("pcap")) return { features: ["pcap"] };
      return capsPlan("small-caps", features, synthesize);
    case "all-petite-caps":
      if (has("pcap", "c2pc")) return { features: ["pcap", "c2pc"] };
      return capsPlan("all-small-caps", features, synthesize);
    case "small-caps":
      if (has("smcp")) return { features: ["smcp"] };
      return synthesize ? { features: [], transform: "lowercase" } : { features: [] };
    case "all-small-caps":
      if (has("smcp", "c2sc")) return { features: ["smcp", "c2sc"] };
      return synthesize ? { features: [], transform: "all" } : { features: [] };
    case "unicase":
      if (has("unic")) return { features: ["unic"] };
      if (!synthesize) return { features: [] };
      return has("smcp") ? { features: [], transform: "uppercase", nativeUppercaseFallback: true }
        : { features: [], transform: "uppercase" };
    case "titling-caps":
      return { features: ["titl"] };
    default:
      return { features: [] };
  }
}

export function matchesCapsCase(text: string, transform: CapsTransform): boolean {
  if (transform === "uppercase") return UPPERCASE.test(text);
  if (transform === "lowercase") return LOWERCASE.test(text);
  return LOWERCASE.test(text) || UPPERCASE.test(text);
}

