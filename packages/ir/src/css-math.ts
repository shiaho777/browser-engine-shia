export interface SpecifiedLength {
  readonly kind: "specified-length";
  readonly value: number;
  readonly unit: "em" | "rem" | "ex" | "ch" | "ic" | "lh" | "rlh" | "vw" | "vh" | "vi" | "vb" | "vmin" | "vmax" | "%";
}

export type TreeCountingFunction = "sibling-index" | "sibling-count";

export type CalcNode =
  | { readonly type: "px"; readonly value: number }
  | { readonly type: "num"; readonly value: number }
  | { readonly type: "len"; readonly value: number; readonly unit: SpecifiedLength["unit"] }
  | { readonly type: "tree-count"; readonly name: TreeCountingFunction }
  | { readonly type: "sign"; readonly value: CalcNode }
  | { readonly type: "abs"; readonly value: CalcNode }
  | { readonly type: "add" | "sub" | "mul" | "div" | "mod" | "rem"; readonly left: CalcNode; readonly right: CalcNode }
  | { readonly type: "round"; readonly strategy: "nearest" | "up" | "down" | "to-zero"; readonly value: CalcNode; readonly step: CalcNode }
  | { readonly type: "min"; readonly values: readonly CalcNode[] }
  | { readonly type: "max"; readonly values: readonly CalcNode[] }
  | { readonly type: "clamp"; readonly lower: CalcNode; readonly value: CalcNode; readonly upper: CalcNode };

export interface SpecifiedCalc {
  readonly kind: "specified-calc";
  readonly ast: CalcNode;
  readonly resultType?: "number" | "integer";
  readonly bounds?: { readonly min?: number; readonly max?: number };
}

export function isSpecifiedLength(value: unknown): value is SpecifiedLength {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "specified-length";
}

export function isSpecifiedCalc(value: unknown): value is SpecifiedCalc {
  return typeof value === "object" && value !== null && (value as { kind?: unknown }).kind === "specified-calc";
}

export function automaticTextDecorationInset(fontSize: number): number {
  return Math.min(2, Math.max(1, fontSize * 0.05));
}

export function resolveLengthPercentage(length: unknown, basis: number): number | null {
  if (typeof length === "number") return length;
  if (isSpecifiedLength(length) && length.unit === "%") return length.value * basis / 100;
  if (isSpecifiedCalc(length)) return evaluateCalc(length.ast, (amount, unit) => unit === "%" ? amount * basis / 100 : null);
  return null;
}

export function linearLengthPercentage(node: CalcNode): { pixels: number; percentage: number; hasPercentage: boolean } | null {
  if (node.type === "px") return { pixels: node.value, percentage: 0, hasPercentage: false };
  if (node.type === "len" && node.unit === "%") return { pixels: 0, percentage: node.value, hasPercentage: true };
  if (node.type === "mul" || node.type === "div") {
    const scalarOnLeft = node.type === "mul" && node.left.type === "num";
    const scalar = scalarOnLeft ? node.left : node.right;
    const operand = scalarOnLeft ? node.right : node.left;
    if (scalar.type !== "num" || node.type === "div" && scalar.value === 0) return null;
    const terms = linearLengthPercentage(operand);
    const factor = node.type === "div" ? 1 / scalar.value : scalar.value;
    return terms === null ? null : { ...terms, pixels: terms.pixels * factor, percentage: terms.percentage * factor };
  }
  if (node.type !== "add" && node.type !== "sub") return null;
  const first = linearLengthPercentage(node.left);
  const last = linearLengthPercentage(node.right);
  if (first === null || last === null) return null;
  const sign = node.type === "sub" ? -1 : 1;
  return { pixels: first.pixels + sign * last.pixels, percentage: first.percentage + sign * last.percentage,
    hasPercentage: first.hasPercentage || last.hasPercentage };
}

export function textDecorationInsets(value: unknown, basis: number, fontSize: number, zoom = 1): readonly [number, number] {
  if (value === "auto") {
    const inset = automaticTextDecorationInset(fontSize / zoom) * zoom;
    return [inset, inset];
  }
  if (typeof value !== "object" || value === null || !("horizontal" in value) || !("vertical" in value)) return [0, 0];
  return [resolveLengthPercentage(value.horizontal, basis) ?? 0, resolveLengthPercentage(value.vertical, basis) ?? 0];
}

export function usesTreeCounting(node: CalcNode): boolean {
  switch (node.type) {
    case "tree-count":
      return true;
    case "px":
    case "num":
    case "len":
      return false;
    case "sign":
    case "abs":
      return usesTreeCounting(node.value);
    case "round":
      return usesTreeCounting(node.value) || usesTreeCounting(node.step);
    case "min":
    case "max":
      return node.values.some(usesTreeCounting);
    case "clamp":
      return usesTreeCounting(node.lower) || usesTreeCounting(node.value) || usesTreeCounting(node.upper);
    default:
      return usesTreeCounting(node.left) || usesTreeCounting(node.right);
  }
}

export function evaluateCalc(
  node: CalcNode,
  resolveLength: (value: number, unit: SpecifiedLength["unit"]) => number | null,
  resolveTreeCount?: (name: TreeCountingFunction) => number,
): number | null {
  const evaluate = (entry: CalcNode): number | null => evaluateCalc(entry, resolveLength, resolveTreeCount);
  switch (node.type) {
    case "px":
    case "num":
      return node.value;
    case "len":
      return resolveLength(node.value, node.unit);
    case "tree-count":
      return resolveTreeCount?.(node.name) ?? null;
    case "min":
    case "max": {
      const compare = node.type === "min" ? Math.min : Math.max;
      let result = node.type === "min" ? Infinity : -Infinity;
      for (const operand of node.values) {
        const value = evaluate(operand);
        if (value === null) return null;
        result = compare(result, value);
      }
      return result;
    }
    case "clamp": {
      const lower = evaluate(node.lower);
      const value = evaluate(node.value);
      const upper = evaluate(node.upper);
      return lower === null || value === null || upper === null ? null : Math.max(lower, Math.min(value, upper));
    }
    case "sign":
    case "abs": {
      const value = evaluate(node.value);
      return value === null ? null : node.type === "sign" ? Math.sign(value) : Math.abs(value);
    }
    case "round": {
      const value = evaluate(node.value);
      const step = evaluate(node.step);
      if (value === null || step === null || step === 0) return null;
      const round = node.strategy === "up" ? Math.ceil : node.strategy === "down" ? Math.floor :
        node.strategy === "to-zero" ? Math.trunc : Math.round;
      return round(value / step) * step;
    }
    default: {
      const left = evaluate(node.left);
      const right = evaluate(node.right);
      if (left === null || right === null) return null;
      if (node.type === "add") return left + right;
      if (node.type === "sub") return left - right;
      if (node.type === "mul") return left * right;
      if (right === 0) return null;
      if (node.type === "div") return left / right;
      const quotient = node.type === "mod" ? Math.floor(left / right) : Math.trunc(left / right);
      return left - quotient * right;
    }
  }
}

function serializeNumericSum(node: CalcNode): string | null {
  const terms = new Map<string, number>();
  const add = (entry: CalcNode, sign: number): boolean => {
    if (entry.type === "add" || entry.type === "sub") {
      return add(entry.left, sign) && add(entry.right, entry.type === "add" ? sign : -sign);
    }
    if (entry.type !== "px" && entry.type !== "len" && entry.type !== "num") return false;
    const unit = entry.type === "px" ? "px" : entry.type === "len" ? entry.unit : "";
    terms.set(unit, (terms.get(unit) ?? 0) + sign * entry.value);
    return true;
  };
  if (!add(node, 1)) return null;
  return [...terms.keys()].sort().map((unit, index) => {
    const value = terms.get(unit)!;
    if (index === 0) return `${value}${unit}`;
    return value < 0 ? ` - ${-value}${unit}` : ` + ${value}${unit}`;
  }).join("");
}

function serializeCalc(node: CalcNode, parentPrecedence = 0): string {
  switch (node.type) {
    case "px":
      return `${node.value}px`;
    case "len":
      return `${node.value}${node.unit}`;
    case "num":
      return String(node.value);
    case "tree-count":
      return `${node.name}()`;
    case "add":
    case "sub": {
      const sign = node.type === "add" ? "+" : "-";
      const sum = serializeNumericSum(node) ?? `${serializeCalc(node.left, 1)} ${sign} ${serializeCalc(node.right, 2)}`;
      return parentPrecedence > 1 ? `(${sum})` : sum;
    }
    case "mul":
    case "div": {
      const sign = node.type === "mul" ? "*" : "/";
      const swap = node.type === "mul" && node.left.type === "sign" && (node.right.type === "len" || node.right.type === "px" || node.right.type === "num");
      const product = `${serializeCalc(swap ? node.right : node.left, 2)} ${sign} ${serializeCalc(swap ? node.left : node.right, 3)}`;
      return parentPrecedence > 2 ? `(${product})` : product;
    }
    case "sign":
    case "abs":
      return `${node.type}(${serializeCalc(node.value)})`;
    case "round":
      return `round(${node.strategy}, ${serializeCalc(node.value)}, ${serializeCalc(node.step)})`;
    case "mod":
      return `mod(${serializeCalc(node.left)}, ${serializeCalc(node.right)})`;
    case "rem":
      return `rem(${serializeCalc(node.left)}, ${serializeCalc(node.right)})`;
    case "min":
    case "max":
      return `${node.type}(${node.values.map(value => serializeCalc(value)).join(", ")})`;
    case "clamp":
      return `clamp(${serializeCalc(node.lower)}, ${serializeCalc(node.value)}, ${serializeCalc(node.upper)})`;
  }
}

export function serializeCssCalc(node: CalcNode): string {
  const value = serializeCalc(node);
  return node.type === "min" || node.type === "max" || node.type === "clamp" || node.type === "tree-count" || node.type === "sign" || node.type === "abs" ? value : `calc(${value})`;
}

