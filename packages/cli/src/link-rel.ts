import { DEFAULT_MEDIA_ENVIRONMENT, mediaQueryListMatches, type MediaEnvironment } from "@browser-engine/css-parser";
import type { DomNode } from "@browser-engine/ir";

export function isActiveStylesheetLink(link: DomNode, environment: MediaEnvironment = DEFAULT_MEDIA_ENVIRONMENT): boolean {
  const media = link.attrs?.get("media");
  return isEnabledStylesheetLink(link) &&
    (media === undefined || media.trim() === "" || mediaQueryListMatches(media, environment));
}

export function isEnabledStylesheetLink(link: DomNode): boolean {
  return isPreferredStylesheetLink(link) && link.attrs?.has("disabled") !== true;
}

export function isPreferredStylesheetLink(link: DomNode): boolean {
  if (link.kind !== "element" || link.tag !== "link") {
    return false;
  }
  const tokens = relTokens(link.attrs);
  return tokens.has("stylesheet") && !tokens.has("alternate");
}

/** Lowercase rel tokens split on ASCII whitespace. */
function relTokens(attrs: ReadonlyMap<string, string> | undefined): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const token of (attrs?.get("rel") ?? "").toLowerCase().split(/\s+/)) {
    if (token.length > 0) {
      tokens.add(token);
    }
  }
  return tokens;
}
