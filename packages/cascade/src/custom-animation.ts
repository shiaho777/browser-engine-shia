import { computeRegisteredValue, CSS_PROPERTIES, parseCssColor, parseLength, parsePropertyValue, serializeCssColor, type CssPropertyDef } from "@browser-engine/generator";
import { isSpecifiedCalc, isSpecifiedLength, linearLengthPercentage, splitCssAtTopLevel, type Color, type PropertyRegistration, type PropertySyntaxComponent } from "@browser-engine/ir";
import { interpolateValue } from "./interpolate.js";

type Operation = "interpolate" | "add" | "accumulate";

export function customAnimationProperty(name: string): CssPropertyDef {
  return { name, field: name, inherited: true, initial: "", syntax: { kind: "string" },
    computeValue: value => value, animationType: "by-computed-value", tsType: "string" };
}

const transformProperty = CSS_PROPERTIES.find(property => property.name === "transform")!;
const numericUnits: Readonly<Record<string, string>> = { number: "", integer: "", angle: "deg", percentage: "%", resolution: "dppx", time: "s" };
const decimal = (value: number): string => String(Number(value.toPrecision(9)));
const clamp = (value: number, max: number): number => Math.max(0, Math.min(max, value));

function lengthTerms(value: string): { pixels: number; percentage: number; hasPercentage: boolean } | null {
  const parsed = parseLength(value, true);
  if (!parsed.ok) return null;
  if (typeof parsed.value === "number") return { pixels: parsed.value, percentage: 0, hasPercentage: false };
  if (isSpecifiedLength(parsed.value) && parsed.value.unit === "%") return { pixels: 0, percentage: parsed.value.value, hasPercentage: true };
  return isSpecifiedCalc(parsed.value) ? linearLengthPercentage(parsed.value.ast) : null;
}

function color(value: string): Color | null {
  const parsed = parseCssColor(value);
  return parsed.ok && typeof parsed.value === "object" && "r" in parsed.value ? parsed.value : null;
}

function scalar(type: string, from: string, to: string, a: number, b: number, identity = 0): string | null {
  if (type === "length" || type === "length-percentage") {
    const first = lengthTerms(from);
    const last = lengthTerms(to);
    if (first === null || last === null) return null;
    const pixels = decimal(first.pixels * a + last.pixels * b);
    const percentage = decimal(first.percentage * a + last.percentage * b);
    if (!first.hasPercentage && !last.hasPercentage) return `${pixels}px`;
    if (pixels === "0") return `${percentage}%`;
    return `calc(${percentage}% ${pixels.startsWith("-") ? "- " + pixels.slice(1) : "+ " + pixels}px)`;
  }
  if (type === "color") {
    const first = color(from);
    const last = color(to);
    if (first === null || last === null) return null;
    const alpha = clamp(first.a * a + last.a * b, 1);
    const channel = (name: "r" | "g" | "b"): number => alpha === 0 ? 0 : Math.round(clamp((first[name] * first.a * a + last[name] * last.a * b) / alpha, 255));
    return serializeCssColor({ r: channel("r"), g: channel("g"), b: channel("b"), a: Number(decimal(alpha)) });
  }
  const unit = numericUnits[type];
  if (unit === undefined || !from.endsWith(unit) || !to.endsWith(unit)) return null;
  const start = Number(unit === "" ? from : from.slice(0, -unit.length));
  const end = Number(unit === "" ? to : to.slice(0, -unit.length));
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  const value = (start - identity) * a + (end - identity) * b + identity;
  return `${decimal(type === "integer" ? Math.round(value) : value)}${unit}`;
}

function transformFunction(value: string): { name: string; args: string[] } | null {
  const parsed = /^([a-z0-9]+)\(([\s\S]*)\)$/i.exec(value);
  return parsed === null ? null : { name: parsed[1]!, args: splitCssAtTopLevel(parsed[2]!, ",").map(part => part.trim()) };
}

function parameterType(value: string): string {
  if (value.endsWith("deg")) return "angle";
  if (value.endsWith("px") || value.endsWith("%") || value.startsWith("calc(")) return "length-percentage";
  return "number";
}

function transformIdentity(value: string): string | null {
  const fn = transformFunction(value);
  if (fn === null || fn.name.toLowerCase() === "perspective") return null;
  const lower = fn.name.toLowerCase();
  const args = fn.args.map((arg, index) => {
    const type = parameterType(arg);
    if (lower === "matrix" || lower === "matrix3d") return index % (lower === "matrix" ? 3 : 5) === 0 && index < (lower === "matrix" ? 4 : 16) ? "1" : "0";
    if (lower.startsWith("scale")) return "1";
    if (lower === "rotate3d" && index < 3) return arg;
    return type === "angle" ? "0deg" : type === "length-percentage" ? arg.endsWith("%") ? "0%" : "0px" : "0";
  });
  return `${fn.name}(${args.join(", ")})`;
}

function combineTransformFunctions(from: string, to: string, a: number, b: number): string | null {
  const first = transformFunction(from);
  const last = transformFunction(to);
  if (first === null || last === null || first.name !== last.name || first.args.length !== last.args.length) return null;
  const lower = first.name.toLowerCase();
  if (lower === "matrix" || lower === "matrix3d" || lower === "perspective") return null;
  const parts = first.args.map((value, index) => {
    const other = last.args[index]!;
    const type = parameterType(value);
    if (type !== parameterType(other)) return null;
    if (lower === "rotate3d" && index < 3) return value === other ? value : null;
    return scalar(type, value, other, a, b, lower.startsWith("scale") ? 1 : 0);
  });
  return parts.includes(null) ? null : `${first.name}(${parts.join(", ")})`;
}

function combineTransforms(type: string, from: string, to: string, a: number, b: number, operation: Operation): string | null {
  if (type === "transform-list" && operation === "add") return `${from} ${to}`;
  const first = splitCssAtTopLevel(from, /\s/u).filter(Boolean);
  const last = splitCssAtTopLevel(to, /\s/u).filter(Boolean);
  const parts: string[] = [];
  for (let i = 0; i < Math.max(first.length, last.length); i++) {
    const left = first[i] ?? transformIdentity(last[i]!);
    const right = last[i] ?? transformIdentity(first[i]!);
    const combined = left === null || right === null ? null : combineTransformFunctions(left, right, a, b);
    if (combined === null) break;
    parts.push(combined);
  }
  if (parts.length === Math.max(first.length, last.length)) return parts.join(" ");
  if (operation !== "interpolate") return null;
  const left = parsePropertyValue("transform", from);
  const right = parsePropertyValue("transform", to);
  if (!left.ok || !right.ok) return null;
  const result = interpolateValue(transformProperty, left.value, right.value, b);
  if (!Array.isArray(result) || result.length !== 6 || !result.every((n): n is number => typeof n === "number" && Number.isFinite(n))) return null;
  return `matrix(${result.map(value => decimal(Math.abs(value) < 1e-10 ? 0 : value)).join(", ")})`;
}

function matchingComponent(registration: PropertyRegistration, value: string): PropertySyntaxComponent | undefined {
  return registration.components?.find(component => computeRegisteredValue({ ...registration, components: [component] }, value,
    { length: (_length, raw) => raw }) !== null);
}

function combine(registration: PropertyRegistration | undefined, from: string | null, to: string | null,
  a: number, b: number, operation: Operation): string | null {
  if (registration === undefined || registration.components === null || from === null || to === null) return null;
  const firstType = matchingComponent(registration, from);
  const lastType = matchingComponent(registration, to);
  if (firstType === undefined || lastType === undefined || firstType !== lastType || !firstType.type) return null;
  const separator = firstType.multiplier === "#" ? "," : /\s/u;
  const left = firstType.multiplier === "" ? [from] : splitCssAtTopLevel(from, separator).map(value => value.trim());
  const right = firstType.multiplier === "" ? [to] : splitCssAtTopLevel(to, separator).map(value => value.trim());
  if (left.length !== right.length) return null;
  const values = left.map((value, index) => firstType.name === "transform-function" || firstType.name === "transform-list"
    ? combineTransforms(firstType.name, value, right[index]!, a, b, operation) : scalar(firstType.name, value, right[index]!, a, b));
  return values.includes(null) ? null : values.join(firstType.multiplier === "#" ? ", " : " ");
}

export function canInterpolateCustomValue(registration: PropertyRegistration | undefined, from: string | null, to: string | null): boolean {
  return combine(registration, from, to, 0.5, 0.5, "interpolate") !== null;
}

export function interpolateCustomValue(registration: PropertyRegistration | undefined, from: string | null, to: string | null, progress: number): string | null {
  return combine(registration, from, to, 1 - progress, progress, "interpolate") ?? (progress < 0.5 ? from : to);
}

export function composeCustomValue(registration: PropertyRegistration | undefined, underlying: string | null, value: string | null,
  operation: "add" | "accumulate", count = 1): string | null {
  return combine(registration, underlying, value, 1, count, operation) ?? value;
}
