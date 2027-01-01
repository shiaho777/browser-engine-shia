import { evaluateCalc, isSpecifiedCalc, isSpecifiedLength, readCssEscape, readCssIdentifier, readCssString, readCssUrl,
  serializeCssString, splitCssAtTopLevel, type PropertyRegistration, type PropertySyntaxComponent,
  type SpecifiedCalc, type SpecifiedLength } from "@browser-engine/ir";
import { computeNumericMath, parseCssColor, parseInteger, parseLength, parseListStyleImage, parseNumber,
  serializeCssColor } from "./value-runtime.js";

const syntaxTypes = new Set([
  "angle", "color", "custom-ident", "image", "integer", "length", "length-percentage", "number",
  "percentage", "resolution", "string", "time", "transform-function", "transform-list", "url",
]);
const cssWide = new Set(["inherit", "initial", "unset", "revert", "revert-layer"]);

function customIdentifier(value: string): string | null {
  const token = readCssIdentifier(value, 0);
  if (token === null || token.end !== value.length) return null;
  const keyword = token.text.toLowerCase();
  return keyword === "default" || cssWide.has(keyword) ? null : token.text;
}

export function parsePropertySyntax(syntax: string): readonly PropertySyntaxComponent[] | null | undefined {
  if (syntax.trim() === "*") return null;
  const components: PropertySyntaxComponent[] = [];
  for (const raw of syntax.split("|")) {
    const part = raw.trim();
    const last = part.at(-1);
    const multiplier = last === "+" || last === "#" ? last : "";
    const base = multiplier === "" ? part : part.slice(0, -1);
    const type = /^<([a-z-]+)>$/.exec(base)?.[1];
    if (type !== undefined) {
      if (!syntaxTypes.has(type) || (type === "transform-list" && multiplier !== "")) return undefined;
      components.push({ name: type, type: true, multiplier });
    } else {
      const name = customIdentifier(base);
      if (name === null) return undefined;
      components.push({ name, type: false, multiplier });
    }
  }
  return components;
}

const dimensions: Readonly<Record<string, readonly [string, Readonly<Record<string, number>>]>> = {
  angle: ["deg", { deg: 1, grad: 0.9, rad: 180 / Math.PI, turn: 360 }],
  percentage: ["%", { "%": 1 }],
  resolution: ["dppx", { dppx: 1, x: 1, dpi: 1 / 96, dpcm: 2.54 / 96 }],
  time: ["s", { s: 1, ms: 0.001 }],
};

export interface RegisteredValueContext {
  readonly length: (length: SpecifiedLength | SpecifiedCalc, raw: string) => string | null;
  readonly baseUrl?: string | undefined;
}

const transforms = new Map<string, { readonly name: string; readonly parameters: readonly string[]; readonly required: number }>();
for (const [name, parameters, required] of [
  ["matrix", Array<string>(6).fill("number"), 6],
  ["matrix3d", Array<string>(16).fill("number"), 16],
  ["perspective", ["length"], 1],
  ["rotate", ["angle"], 1], ["rotateX", ["angle"], 1], ["rotateY", ["angle"], 1], ["rotateZ", ["angle"], 1],
  ["rotate3d", ["number", "number", "number", "angle"], 4],
  ["scale", ["number", "number"], 1], ["scaleX", ["number"], 1], ["scaleY", ["number"], 1], ["scaleZ", ["number"], 1],
  ["scale3d", ["number", "number", "number"], 3],
  ["skew", ["angle", "angle"], 1], ["skewX", ["angle"], 1], ["skewY", ["angle"], 1],
  ["translate", ["length-percentage", "length-percentage"], 1],
  ["translateX", ["length-percentage"], 1], ["translateY", ["length-percentage"], 1], ["translateZ", ["length"], 1],
  ["translate3d", ["length-percentage", "length-percentage", "length"], 3],
] as const) transforms.set(name.toLowerCase(), { name, parameters, required });

function computeTransform(text: string, context: RegisteredValueContext, single: boolean): string | null {
  const result: string[] = [];
  for (let index = 0; index < text.length;) {
    if (text[index]!.trim() === "") { index += 1; continue; }
    const identifier = readCssIdentifier(text, index);
    const definition = identifier === null ? undefined : transforms.get(identifier.text.toLowerCase());
    if (identifier === null || definition === undefined || text[identifier.end] !== "(") return null;
    let depth = 1;
    let end = identifier.end + 1;
    for (; end < text.length && depth > 0; end += 1) {
      if (text[end] === "(") depth += 1;
      if (text[end] === ")") depth -= 1;
    }
    if (depth !== 0 || (single && result.length > 0)) return null;
    const input = splitCssAtTopLevel(text.slice(identifier.end + 1, end - 1), ",");
    if (input.length < definition.required || input.length > definition.parameters.length) return null;
    const parameters = input.map((part, position) => {
      const type = definition.parameters[position]!;
      const value = part.trim();
      return type === "angle" && /^[-+]?0(?:\.0+)?$/.test(value) ? "0deg"
        : computeComponent({ name: type, type: true, multiplier: "" }, value, context);
    });
    if (parameters.includes(null) || (definition.name === "perspective" && parameters[0]?.startsWith("-"))) return null;
    result.push(`${definition.name}(${parameters.join(", ")})`);
    index = end;
  }
  return result.length === 0 ? null : result.join(" ");
}

function computeComponent(component: PropertySyntaxComponent, text: string, context: RegisteredValueContext): string | null {
  if (!component.type) return customIdentifier(text) === component.name ? text : null;
  const dimension = dimensions[component.name];
  if (dimension !== undefined) {
    const match = /^([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?)([a-z]+|%)$/i.exec(text);
    const factor = match === null ? undefined : dimension[1][match[2]!.toLowerCase()];
    const result = factor === undefined || match === null ? computeNumericMath(text, dimension[1]) : Number(match[1]) * factor;
    return result !== null && Number.isFinite(result) && (component.name !== "resolution" || result >= 0) ? `${result}${dimension[0]}` : null;
  }
  switch (component.name) {
    case "custom-ident":
      return customIdentifier(text) === null ? null : text;
    case "length":
    case "length-percentage": {
      const parsed = parseLength(text, component.name === "length-percentage");
      if (!parsed.ok) return null;
      return typeof parsed.value === "number" ? `${parsed.value}px` : context.length(parsed.value, text);
    }
    case "number":
    case "integer": {
      const parsed = component.name === "number" ? parseNumber(text) : parseInteger(text);
      if (parsed.ok && typeof parsed.value !== "object") return String(parsed.value);
      const computed = computeNumericMath(text);
      return computed === null ? null : String(component.name === "integer" ? Math.round(computed) : computed);
    }
    case "color": {
      const parsed = parseCssColor(text);
      return parsed.ok ? serializeCssColor(parsed.value) : null;
    }
    case "string": {
      const parsed = readCssString(text, 0);
      return parsed !== null && parsed.end === text.length ? serializeCssString(parsed.text) : null;
    }
    case "url": {
      const url = readCssUrl(text, 0);
      if (url === null || url.end !== text.length) return null;
      try {
        return `url(${serializeCssString(new URL(url.text, context.baseUrl).href)})`;
      } catch {
        return `url(${serializeCssString(url.text)})`;
      }
    }
    case "image": {
      const url = readCssUrl(text, 0);
      if (url !== null && url.end === text.length) return computeComponent({ ...component, name: "url" }, text, context);
      if (/^light-dark\(/i.test(text) && text.endsWith(")")) {
        const layers = splitCssAtTopLevel(text.slice(11, -1), ",");
        if (layers.length !== 2) return null;
        const images = layers.map((layer) => layer.trim().toLowerCase() === "none" ? "none" : computeComponent(component, layer.trim(), context));
        return images.includes(null) ? null : `light-dark(${images.join(", ")})`;
      }
      const parsed = parseListStyleImage(text);
      return parsed.ok && parsed.value !== "none" ? parsed.value : null;
    }
    case "transform-function":
    case "transform-list":
      return computeTransform(text, context, component.name === "transform-function");
    default:
      return null;
  }
}

export function computeRegisteredValue(registration: PropertyRegistration, value: string, context: RegisteredValueContext): string | null {
  if (registration.components === null) return value;
  const text = value.trim();
  for (const component of registration.components) {
    const items = component.multiplier === "" ? [text]
      : splitCssAtTopLevel(text, component.multiplier === "#" ? "," : /\s/u);
    const computed: string[] = [];
    for (const item of items) {
      const result = computeComponent(component, item.trim(), context);
      if (result === null) break;
      computed.push(result);
    }
    if (items.length > 0 && computed.length === items.length) return computed.join(component.multiplier === "#" ? ", " : " ");
  }
  return null;
}

const independentLength: RegisteredValueContext["length"] = (length, raw) => {
  const independent = (unit: SpecifiedLength["unit"]): boolean => /^v|%$/.test(unit);
  if (isSpecifiedLength(length)) return independent(length.unit) ? raw : null;
  return isSpecifiedCalc(length) && evaluateCalc(length.ast, (_value, unit) => independent(unit) ? 1 : null) !== null ? raw : null;
};

function independentInitialValue(value: string): string | null {
  const blocks: string[] = [];
  let result = "";
  for (let i = 0; i < value.length;) {
    const char = value[i]!;
    if (value.startsWith("/*", i)) {
      const end = value.indexOf("*/", i + 2);
      if (end === -1) break;
      result += " ";
      i = end + 2;
      continue;
    }
    if (char === '"' || char === "'") {
      const quote = readCssString(value, i);
      if (quote === null) return null;
      result += value.slice(i, quote.end);
      i = quote.end;
      continue;
    }
    const identifier = readCssIdentifier(value, i);
    if (identifier !== null) {
      const keyword = identifier.text.toLowerCase();
      let end = identifier.end;
      if (value[end] === "(") {
        if (keyword === "var" || keyword === "attr" || keyword === "env") return null;
        if (keyword === "url") {
          const url = readCssUrl(value, i);
          if (url === null) return null;
          end = url.end;
        }
      }
      result += value.slice(i, end);
      i = end;
      continue;
    }
    if (char === "\\") {
      const escape = readCssEscape(value, i + 1);
      result += value.slice(i, escape.end);
      i = escape.end;
      continue;
    }
    if (blocks.length === 0 && (char === ";" || char === "!")) return null;
    if (char === "(" || char === "[" || char === "{") blocks.push(char === "(" ? ")" : char === "[" ? "]" : "}");
    if ((char === ")" || char === "]" || char === "}") && blocks.pop() !== char) return null;
    result += char;
    i += 1;
  }
  const normalized = result.trim();
  return cssWide.has(normalized.toLowerCase()) ? null : normalized;
}

export function defineCustomProperty(
  name: string, syntax: string, inherits: boolean, initialValue?: string,
): PropertyRegistration | null {
  const components = parsePropertySyntax(syntax);
  if (!name.startsWith("--") || name.length <= 2 || components === undefined) return null;
  const initial = initialValue === undefined ? undefined : independentInitialValue(initialValue);
  if (initial === null) return null;
  const registration: PropertyRegistration = { name, syntax, components, inherits, initialValue: initial };
  if (initial !== undefined && computeRegisteredValue(registration, initial, { length: independentLength }) === null) return null;
  return registration;
}
