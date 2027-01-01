/**
 * `CSS.supports` and the CSSOM rule for dropping a declaration the engine
 * cannot parse. Known properties accept only values their grammar accepts,
 * plus the CSS-wide keywords. Custom properties accept any value.
 */
import { CSS_PROPERTIES, isSpecifiedCalc, isSpecifiedLength, parseCssTime, parsePropertyValue, serializeCssColor, supportsCssDeclaration } from "@browser-engine/generator";
import type { CssColor } from "@browser-engine/generator";
import { supportsConditionMatches } from "@browser-engine/css-parser";
import { readCssIdentifier, readCssString, serializeCssCalc, splitCssAtTopLevel } from "@browser-engine/ir";

export { serializeCssCalc } from "@browser-engine/ir";

const CSS_WIDE_KEYWORDS = new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);

export function cssValueAccepted(property: string, value: string): boolean {
  const name = property.trim();
  return supportsCssDeclaration(name.startsWith("--") ? name : name.toLowerCase(), value);
}

/** The specified value CSSOM stores, or null when the declaration is dropped. */
export function canonicalCssValue(property: string, value: string): string | null {
  const name = property.trim().toLowerCase();
  const text = value.trim();
  if (!cssValueAccepted(name, text)) return null;
  if (name.startsWith("--") || /var\(/i.test(text)) return text;
  const wide = text.toLowerCase();
  if (CSS_WIDE_KEYWORDS.has(wide)) return wide;
  try {
    const result = parsePropertyValue(name, text);
    if (!result.ok) return null;
    if (name === "outline-color") return /^[a-z-]+$/i.test(text) ? wide : serializeCssColor(result.value as CssColor);
    if (name === "animation-delay" || name === "animation-duration") {
      return wide.split(",").map(part => {
        const time = parseCssTime(part);
        return time === null ? part.trim() : part.trim().endsWith("ms") ? `${time}ms` : `${time / 1000}s`;
      }).join(", ");
    }
    if (name === "animation-name") {
      const names = splitCssAtTopLevel(text, ",").map(part => {
        const token = part.trim();
        const quoted = readCssString(token, 0);
        const identifier = quoted ?? readCssIdentifier(token, 0);
        if (identifier?.end !== token.length) return null;
        const keyword = identifier.text.toLowerCase();
        if (quoted !== null && (keyword === "none" || keyword === "default" || CSS_WIDE_KEYWORDS.has(keyword))) return token;
        return keyword === "none" ? "none" : cssEscape(identifier.text);
      });
      return names.includes(null) ? null : names.join(", ");
    }
    if (name === "zoom") {
      if (isSpecifiedCalc(result.value)) return wide;
      if (wide === "normal") return wide;
      if (wide.endsWith("%")) return `${Number(wide.slice(0, -1))}%`;
    }
    const absolute = /^([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?)(in|cm|mm|q|pt|pc)$/.exec(wide);
    if (typeof result.value === "number" && absolute !== null) return `${Number(absolute[1])}${absolute[2]}`;
    const canonical = canonicalizeParsed(name, result.value);
    if (typeof result.value === "number" && /^(?:calc|min|max|clamp)\(/i.test(text)) return `calc(${canonical})`;
    return canonical === "" ? text : canonical;
  } catch {
    return null;
  }
}

function sideText(value: unknown): string {
  if (typeof value === "number") return `${value}px`;
  if (typeof value === "string") return value;
  if (isSpecifiedLength(value)) return `${value.value}${value.unit}`;
  if (isSpecifiedCalc(value)) return serializeCssCalc(value.ast);
  return "";
}

/** One specified value when every side canonicalizes to the same text. */
function uniformQuad(value: unknown): string | null {
  if (typeof value !== "object" || value === null) return null;
  const quad = value as { top?: unknown; right?: unknown; bottom?: unknown; left?: unknown; kind?: unknown };
  if (quad.kind !== undefined || quad.top === undefined) return null;
  const sides = [quad.top, quad.right, quad.bottom, quad.left].map(sideText);
  if (sides.some((side) => side === "") || !sides.every((side) => side === sides[0])) return null;
  return sides[0] ?? null;
}

export function serializeOverflowClipMargin(box: string, offset: unknown): string {
  const value = sideText(offset);
  return box === "padding-box" ? value : value === "0px" ? box : `${box} ${value}`;
}

export function serializeCssLengthPair(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null || !("horizontal" in value) || !("vertical" in value)) return "";
  const horizontal = sideText(value.horizontal);
  const vertical = sideText(value.vertical);
  if (horizontal === "" || vertical === "") return "";
  return horizontal === vertical ? horizontal : `${horizontal} ${vertical}`;
}

function canonicalizeParsed(name: string, value: unknown): string {
  if (name === "overflow-clip-margin" && typeof value === "object" && value !== null &&
    "box" in value && typeof value.box === "string" && "offset" in value) {
    return serializeOverflowClipMargin(value.box, value.offset);
  }
  const uniform = uniformQuad(value);
  if (uniform !== null) return uniform;
  if (typeof value === "object" && value !== null && "horizontal" in value && "vertical" in value) {
    return serializeCssLengthPair(value);
  }
  if (typeof value === "string") return value;
  if (typeof value === "number") {
    const property = CSS_PROPERTIES.find((row) => row.name === name);
    const kind = property?.syntax.kind;
    // Integers and numbers stay bare (`z-index: 123`, `opacity: 0.5`).
    // Lengths gain a px unit (`top: 10` → `10px`).
    if (kind === "integer" || kind === "number" || property?.tsType === "number") return String(value);
    return `${value}px`;
  }
  if (isSpecifiedLength(value)) return `${value.value}${value.unit}`;
  if (isSpecifiedCalc(value)) return serializeCssCalc(value.ast);
  return "";
}


function cssString(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  return "";
}

export function cssSupports(propertyOrCondition: unknown, value?: unknown): boolean {
  if (value !== undefined) return cssValueAccepted(cssString(propertyOrCondition), cssString(value));
  return supportsConditionMatches(cssString(propertyOrCondition));
}

function cssEscape(value: unknown): string {
  if (arguments.length === 0) throw new TypeError("CSS.escape requires an argument");
  const text = String(value);
  if (text === "-") return "\\-";
  let escaped = "";
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    const character = text[index]!;
    if (code === 0) {
      escaped += "\ufffd";
    } else if (code <= 0x1f || code === 0x7f ||
        (code >= 0x30 && code <= 0x39 && (index === 0 || (index === 1 && text[0] === "-")))) {
      escaped += `\\${code.toString(16)} `;
    } else {
      escaped += code >= 0x80 || /[a-z0-9_-]/i.test(character) ? character : "\\" + character;
    }
  }
  return escaped;
}

export const CSS = {
  supports: cssSupports,
  escape: cssEscape,
};
