import type { SfntFaceInfo } from "./names.js";
import type { WebFontDefinition } from "./registry.js";
import { includesCodePoint } from "./types.js";

export interface FontSelect {
  readonly weight?: number;
  readonly italic?: boolean;
  readonly widthClass?: number;
}

const normalizedFamilies = new Map<string, string>();

export function normalizeFontFamily(name: string): string {
  const known = normalizedFamilies.get(name);
  if (known !== undefined) return known;
  const normalized = name.trim().toLowerCase().replace(/\s+/g, " ");
  if (name.length <= 256) {
    if (normalizedFamilies.size >= 512) normalizedFamilies.delete(normalizedFamilies.keys().next().value!);
    normalizedFamilies.set(name, normalized);
  }
  return normalized;
}

type FontStyleInfo = Pick<Partial<SfntFaceInfo>, "weightClass" | "widthClass" | "weightRange" | "italic">;

export function fontMatchScore(info: FontStyleInfo, selection: Required<FontSelect>): number {
  const range = info.weightRange;
  const weight = info.weightClass ?? 400;
  const lower = range?.[0] ?? weight;
  const upper = range?.[1] ?? weight;
  const weightDistance = Math.max(0, lower - selection.weight, selection.weight - upper);
  const styleDistance = (info.italic ?? false) === selection.italic ? 0 : 400;
  const widthDistance = Math.abs((info.widthClass ?? 5) - selection.widthClass) * 25;
  return weightDistance + styleDistance + widthDistance;
}

export function sameFontStyle(a: FontStyleInfo, b: FontStyleInfo): boolean {
  return (a.italic ?? false) === (b.italic ?? false) && (a.widthClass ?? 5) === (b.widthClass ?? 5) &&
    (a.weightRange?.[0] ?? a.weightClass ?? 400) === (b.weightRange?.[0] ?? b.weightClass ?? 400) &&
    (a.weightRange?.[1] ?? a.weightClass ?? 400) === (b.weightRange?.[1] ?? b.weightClass ?? 400);
}

export function matchWebFontDefinitions(
  families: readonly string[], selection: FontSelect, text: string,
  definitionsForFamily: (family: string) => readonly WebFontDefinition[] | undefined,
): WebFontDefinition[] {
  if (text === "") return [];
  const codePoints = [...new Set(Array.from(text, (character) => character.codePointAt(0)!))];
  const requested = {
    weight: selection.weight ?? 400,
    italic: selection.italic ?? false,
    widthClass: selection.widthClass ?? 5,
  };
  const matching = new Set<WebFontDefinition>();
  for (const family of families) {
    const definitions = definitionsForFamily(normalizeFontFamily(family));
    if (definitions === undefined) continue;
    let best: WebFontDefinition | undefined;
    let bestScore = Infinity;
    for (const definition of definitions) {
      const score = fontMatchScore(definition.info, requested);
      if (score < bestScore) {
        best = definition;
        bestScore = score;
      }
    }
    if (best === undefined) continue;
    for (const definition of definitions) {
      if (!sameFontStyle(definition.info, best.info)) continue;
      const ranges = definition.info.unicodeRanges;
      if (ranges === undefined || codePoints.some((point) => includesCodePoint(ranges, point))) matching.add(definition);
    }
  }
  return [...matching];
}
