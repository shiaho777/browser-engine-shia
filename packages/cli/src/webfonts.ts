import { hash } from "node:crypto";
import { rendererGroupOrigin } from "./renderer-fonts.js";
import { faceFromSourceBytes, type FontFace, type FontRegistry, isWoff, isWoff2 } from "@browser-engine/font";
import type { StyleSheet } from "@browser-engine/ir";

import { prepareWebFontState, syncDefinitions, type WebFontEvent, type WebFontOptions } from "./webfont-state.js";

export {
  createScriptedWebFont, documentWebFonts, fetchDocumentFontResource, layoutWithWebFonts, matchDocumentWebFonts,
  parseFontQuery, pendingWebFonts, setScriptedWebFont, webFontLoadingCycle, webFontRevision,
  type WebFont, type WebFontEvent, type WebFontOptions,
} from "./webfont-state.js";

const decodedFonts = new Map<string, WeakRef<FontFace>>();

export function decodeDocumentFont(bytes: Uint8Array): FontFace | null {
  if (!rendererGroupOrigin || bytes.length < 1024 || bytes.length > 16 * 1024 * 1024) return faceFromSourceBytes(bytes);
  const key = hash("sha256", bytes);
  const hit = decodedFonts.get(key)?.deref();
  if (hit) return hit;
  const face = faceFromSourceBytes(isWoff(bytes) || isWoff2(bytes) ? bytes : Uint8Array.from(bytes));
  if (face) {
    if (decodedFonts.size >= 128) decodedFonts.delete(decodedFonts.keys().next().value!);
    decodedFonts.set(key, new WeakRef(face));
  }
  return face;
}

export function prepareWebFonts(
  sheets: readonly StyleSheet[], registry: FontRegistry, baseUrl: string, scope: unknown, options: WebFontOptions = {},
): ReturnType<typeof prepareWebFontState> {
  return prepareWebFontState(sheets, registry, baseUrl, scope, { ...options, decode: decodeDocumentFont });
}

export async function registerFontFaces(
  sheets: readonly StyleSheet[], registry: FontRegistry, baseUrl: string, scope: unknown, options: WebFontOptions = {},
): Promise<WebFontEvent[]> {
  const state = syncDefinitions(sheets, registry, baseUrl, scope, { ...options, decode: decodeDocumentFont }, true);
  return Promise.all([...state.definitions.values()].map(async (font) => {
    font.request(true);
    return font.completion === undefined ? font.event! : await font.completion;
  }));
}

export function registerFontFacesSync(
  sheets: readonly StyleSheet[], registry: FontRegistry, baseUrl: string, scope: unknown,
  options: Pick<WebFontOptions, "cache" | "load" | "csp"> = {},
): WebFontEvent[] {
  const state = syncDefinitions(sheets, registry, baseUrl, scope, { ...options, decode: decodeDocumentFont }, false);
  const events: WebFontEvent[] = [];
  for (const font of state.definitions.values()) {
    if (!font.context.network) font.request();
    if (font.event !== undefined) events.push(font.event);
  }
  return events;
}
