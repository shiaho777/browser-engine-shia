import { EFFECTIVE_ZOOM, isSpecifiedCalc, ZOOMED_LENGTHS, type CalcNode } from "@browser-engine/ir";
import { CSS_PROPERTIES } from "@browser-engine/generator";

const lengthGrammars = new Set([
  "length", "length-or-keyword", "edges", "line-width", "nonnegative-length-pair", "length-percentage-pair-auto", "overflow-clip-margin", "line-height",
]);
const additionalLengths = new Set([
  "backgroundPosition", "backgroundPositionX", "backgroundPositionY", "backgroundSize",
  "borderRadius", "boxShadow", "columnRuleWidth", "containIntrinsicSize",
  "gridTemplate", "gridTemplateColumns", "gridTemplateRows", "gridAutoColumns", "gridAutoRows",
  "maskPosition", "maskSize", "objectPosition", "perspectiveOrigin", "textShadow",
  "transformOrigin", "translate", "firstLetterFontSize", "firstLineFontSize", "firstLetterLineHeight",
  "firstLineLineHeight", "firstLetterMargin", "firstLetterPadding", "firstLineMargin", "firstLinePadding",
  "firstLetterLetterSpacing", "firstLineLetterSpacing", "firstLetterWordSpacing", "firstLineWordSpacing",
]);
const pixelToken = /([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?)px\b/gi;
const pixelFields = CSS_PROPERTIES.filter(({ syntax, field }) =>
  lengthGrammars.has(syntax.kind) || additionalLengths.has(field));
const pseudoPixelFields = [...additionalLengths].filter(field => field.startsWith("first"));

export function computedZoom(local: unknown, parentZoom: number): number {
  return Math.min(1e6, Math.max(1e-6, parentZoom * (Number(local) || 1)));
}

export function applyEffectiveZoom(style: Record<string | symbol, unknown>, zoom: number): void {
  if (zoom === 1) {
    if (EFFECTIVE_ZOOM in style) {
      delete style[EFFECTIVE_ZOOM];
      delete style[ZOOMED_LENGTHS];
    }
    return;
  }
  style[EFFECTIVE_ZOOM] = zoom;
  const lengths: Record<string, unknown> = {};
  for (const { field, syntax } of pixelFields) {
    const value = style[field];
    const scaled = syntax.kind === "line-width" && typeof value === "number" && value > 0
      ? Math.max(1, Math.floor(value * zoom)) : scaleLength(value, zoom);
    if (scaled !== value) lengths[field] = scaled;
  }
  for (const field of pseudoPixelFields) {
    if (style[field] !== undefined) lengths[field] = scaleLength(style[field], zoom);
  }
  const matrix = style["transform"];
  if (Array.isArray(matrix) && matrix.length === 6) {
    lengths["transform"] = [matrix[0], matrix[1], matrix[2], matrix[3], Number(matrix[4]) * zoom, Number(matrix[5]) * zoom];
  }
  style[ZOOMED_LENGTHS] = lengths;
}

function scaleLength(value: unknown, zoom: number): unknown {
  if (typeof value === "number") return value * zoom;
  if (typeof value === "string") return value.replace(pixelToken, (_token, amount: string) => `${Number(amount) * zoom}px`);
  if (isSpecifiedCalc(value)) return { ...value, ast: scaleCalc(value.ast, zoom) };
  if (value === null || typeof value !== "object" || "unit" in value) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, scaleLength(entry, zoom)]));
}

function scaleCalc(node: CalcNode, zoom: number): CalcNode {
  switch (node.type) {
    case "px":
      return { ...node, value: node.value * zoom };
    case "len":
    case "num":
    case "tree-count":
      return node;
    case "sign":
    case "abs":
      return { ...node, value: scaleCalc(node.value, zoom) };
    case "round":
      return { ...node, value: scaleCalc(node.value, zoom), step: scaleCalc(node.step, zoom) };
    case "clamp":
      return { ...node, lower: scaleCalc(node.lower, zoom), value: scaleCalc(node.value, zoom), upper: scaleCalc(node.upper, zoom) };
    case "min":
    case "max":
      return { ...node, values: node.values.map(value => scaleCalc(value, zoom)) };
    default:
      return { ...node, left: scaleCalc(node.left, zoom), right: scaleCalc(node.right, zoom) };
  }
}
