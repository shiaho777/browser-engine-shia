import { readCssEscape, readCssIdentifier, readCssString, readCssUrl } from "@browser-engine/ir";

export type CustomPropertyMap = ReadonlyMap<string, string>;

export const emptyCustomProperties: CustomPropertyMap = new Map();

export function isCustomProperty(name: string): boolean {
  return name.startsWith("--");
}

interface VariableFunction {
  readonly start: number;
  readonly body: number;
}

function afterComment(value: string, start: number): number {
  const end = value.indexOf("*/", start + 2);
  return end === -1 ? value.length : end + 2;
}

function skipTrivia(value: string, start: number): number {
  let cursor = start;
  while (cursor < value.length) {
    if (/[\t\n\f\r ]/.test(value[cursor]!)) cursor += 1;
    else if (value.startsWith("/*", cursor)) cursor = afterComment(value, cursor);
    else break;
  }
  return cursor;
}

function nextVariable(value: string, offset: number): VariableFunction | undefined {
  for (let cursor = offset; cursor < value.length;) {
    if (value.startsWith("/*", cursor)) {
      cursor = afterComment(value, cursor);
      continue;
    }
    const quote = readCssString(value, cursor);
    if (quote !== null) {
      cursor = quote.end;
      continue;
    }
    const identifier = readCssIdentifier(value, cursor);
    if (identifier === null) {
      cursor += 1;
      continue;
    }
    if (value[identifier.end] === "(" && !/[0-9#@]/.test(value[cursor - 1] ?? "")) {
      const name = identifier.text.toLowerCase();
      if (name === "var") return { start: cursor, body: identifier.end + 1 };
      if (name === "url") {
        const url = readCssUrl(value, cursor);
        if (url !== null) {
          cursor = url.end;
          continue;
        }
      }
    }
    cursor = identifier.end;
  }
  return undefined;
}

function variableName(value: string, start: number): { readonly text: string; readonly end: number } | undefined {
  const name = readCssIdentifier(value, skipTrivia(value, start));
  if (name === null || !isCustomProperty(name.text) || name.text.length <= 2) return undefined;
  const end = skipTrivia(value, name.end);
  return value[end] === "," || value[end] === ")" ? { text: name.text, end } : undefined;
}

function variableEnd(value: string, start: number): number {
  const stack = [")"];
  for (let cursor = start; cursor < value.length;) {
    const char = value[cursor];
    if (value.startsWith("/*", cursor)) {
      cursor = afterComment(value, cursor);
      continue;
    }
    if (char === "\\") {
      cursor = readCssEscape(value, cursor + 1).end;
      continue;
    }
    const quoted = readCssString(value, cursor);
    if (quoted !== null) {
      cursor = quoted.end;
      continue;
    }
    if (char === "(") stack.push(")");
    if (char === "[") stack.push("]");
    if (char === "{") stack.push("}");
    if (char === stack.at(-1)) {
      stack.pop();
      if (stack.length === 0) return cursor;
    }
    cursor += 1;
  }
  return -1;
}

const variableSyntax = /var\(|\\/i;

type Substitution = Generator<string, string | null, string | null>;

export type RollbackKeyword = "revert" | "revert-layer";

export interface CustomPropertyCandidate {
  readonly value: string;
  readonly sourceUrl?: string | undefined;
  readonly rollback?: ((keyword: RollbackKeyword) => CustomPropertyCandidate | undefined) | undefined;
}

export function rollbackKeyword(value: string): RollbackKeyword | undefined {
  const text = value.trim();
  if (text.length > 12 && !text.includes("\\")) return undefined;
  const token = text.includes("\\") ? readCssIdentifier(text, 0) : null;
  if (token !== null && token.end !== text.length) return undefined;
  const keyword = (token?.text ?? text).toLowerCase();
  return keyword === "revert" || keyword === "revert-layer" ? keyword : undefined;
}

function* substitute(value: string): Substitution {
  if (!variableSyntax.test(value)) return value;
  const inputs = [{ value, offset: 0 }];
  let result = "";
  let invalid = false;
  while (inputs.length > 0) {
    const input = inputs.at(-1)!;
    const fn = nextVariable(input.value, input.offset);
    if (fn === undefined) {
      result += input.value.slice(input.offset);
      inputs.pop();
      continue;
    }
    const name = variableName(input.value, fn.body);
    if (name === undefined) return null;
    const hasFallback = input.value[name.end] === ",";
    const end = hasFallback ? variableEnd(input.value, name.end + 1) : name.end;
    if (end < 0) return null;
    result += input.value.slice(input.offset, fn.start);
    input.offset = end + 1;
    const replacement = yield name.text;
    if (replacement !== null) result += replacement;
    else if (hasFallback) inputs.push({ value: input.value.slice(name.end + 1, end).trim(), offset: 0 });
    else invalid = true;
  }
  return invalid ? null : result;
}

function* evaluateCandidate(
  first: CustomPropertyCandidate,
): Generator<string, { value: string | null; sourceUrl: string | undefined }, string | null> {
  let candidate: CustomPropertyCandidate | undefined = first;
  while (candidate !== undefined) {
    const value: string | null = yield* substitute(candidate.value);
    const keyword: RollbackKeyword | undefined = value === null ? undefined : rollbackKeyword(value);
    if (keyword === undefined) return { value, sourceUrl: candidate.sourceUrl };
    candidate = candidate.rollback?.(keyword);
  }
  return { value: "unset", sourceUrl: undefined };
}

function* substituteWithRollback(candidate: CustomPropertyCandidate): Substitution {
  return (yield* evaluateCandidate(candidate)).value;
}

interface PendingProperty {
  readonly name: string;
  readonly evaluation: Substitution;
  cyclic: boolean;
}

interface RegisteredEvaluation {
  readonly evaluate: (name: string, candidate: CustomPropertyCandidate) => Substitution;
  readonly invalid: (name: string) => string | null;
}

function resolveDeclarations(
  local: ReadonlyMap<string, CustomPropertyCandidate | null>, inherited: CustomPropertyMap, registered?: RegisteredEvaluation,
): ReadonlyMap<string, string | null> {
  const values = new Map<string, string | null>();
  const active = new Map<string, number>();
  const pending: PendingProperty[] = [];
  const begin = (name: string, candidate: CustomPropertyCandidate): void => {
    active.set(name, pending.length);
    const evaluation = registered?.evaluate(name, candidate) ?? (candidate.rollback === undefined
      ? substitute(candidate.value) : substituteWithRollback(candidate));
    pending.push({ name, evaluation, cyclic: false });
  };
  for (const [root, value] of local) {
    if (values.has(root)) continue;
    if (value === null) {
      values.set(root, null);
      continue;
    }
    begin(root, value);
    let replacement: string | null = null;
    while (pending.length > 0) {
      const property = pending.at(-1)!;
      const step = property.evaluation.next(replacement);
      if (step.done === true) {
        if (registered !== undefined) replacement = property.cyclic ? registered.invalid(property.name) : step.value;
        else {
          const substituted = property.cyclic ? null : step.value;
          const keyword = substituted?.trim().toLowerCase();
          if (keyword === "initial") replacement = null;
          else if (keyword === "inherit" || keyword === "unset") replacement = inherited.get(property.name) ?? null;
          else replacement = substituted;
        }
        values.set(property.name, replacement);
        active.delete(property.name);
        pending.pop();
        continue;
      }
      const ref = step.value;
      const raw = local.get(ref);
      const cycle = active.get(ref);
      if (cycle !== undefined) {
        for (let index = cycle; index < pending.length; index += 1) pending[index]!.cyclic = true;
        replacement = null;
      } else if (values.has(ref)) {
        replacement = values.get(ref) ?? null;
      } else if (raw === undefined) {
        replacement = inherited.get(ref) ?? null;
      } else {
        replacement = null;
        if (raw === null) values.set(ref, null);
        else begin(ref, raw);
      }
    }
  }
  return values;
}

interface ComputedPropertyRegistration {
  readonly inherits: boolean;
  readonly universal: boolean;
  readonly initialValue: string | null;
}

export interface RegisteredCustomProperties {
  readonly definitions: ReadonlyMap<string, ComputedPropertyRegistration>;
  readonly compute: (name: string, value: string, fontSize: number | undefined, sourceUrl: string | undefined) => {
    value: string | null; needsFontSize: boolean;
  };
  readonly resolveFontSize: (value: string | null) => number;
}

export function collectRegisteredCustomProperties(
  winners: ReadonlyMap<string, CustomPropertyCandidate>, parent: CustomPropertyMap, registration: RegisteredCustomProperties,
): CustomPropertyMap {
  const { definitions } = registration;
  let defaults: Map<string, string> | undefined;
  for (const [name, definition] of definitions) {
    const inherited = parent.get(name);
    const value = definition.inherits ? inherited ?? definition.initialValue : definition.initialValue;
    if ((value ?? undefined) === inherited) continue;
    defaults ??= new Map(parent);
    if (value === null) defaults.delete(name);
    else defaults.set(name, value);
  }
  const defaultValues = defaults ?? parent;
  const local = new Map<string, CustomPropertyCandidate>();
  for (const [name, candidate] of winners) {
    if (isCustomProperty(name)) local.set(name, candidate);
  }
  if (local.size === 0) return defaultValues;
  const font = winners.get("font-size");
  if (font !== undefined) local.set("font-size", font);
  const invalid = (name: string): string | null => name === "font-size"
    ? String(registration.resolveFontSize(null))
    : definitions.get(name)?.universal === false ? defaultValues.get(name) ?? null : null;
  const evaluated = resolveDeclarations(local, defaultValues, {
    invalid,
    *evaluate(name, candidate): Substitution {
      const { value: substituted, sourceUrl } = yield* evaluateCandidate(candidate);
      if (name === "font-size") return String(registration.resolveFontSize(substituted));
      const definition = definitions.get(name);
      const keyword = substituted?.trim().toLowerCase();
      if (keyword === "initial") return definition?.initialValue ?? null;
      if (keyword === "inherit") return parent.get(name) ?? definition?.initialValue ?? null;
      if (keyword === "unset" || keyword === "revert" || keyword === "revert-layer") return defaultValues.get(name) ?? null;
      if (substituted === null) return definition === undefined ? null : invalid(name);
      if (definition === undefined) return substituted;
      const first = registration.compute(name, substituted, undefined, sourceUrl);
      if (!first.needsFontSize) return first.value ?? invalid(name);
      const resolvedFont = yield "font-size";
      return registration.compute(name, substituted,
        resolvedFont === null ? registration.resolveFontSize(null) : Number(resolvedFont), sourceUrl).value ?? invalid(name);
    },
  });
  for (const [name, value] of evaluated) {
    if (!isCustomProperty(name) || (value ?? undefined) === defaultValues.get(name)) continue;
    defaults ??= new Map(parent);
    if (value === null) defaults.delete(name);
    else defaults.set(name, value);
  }
  return defaults ?? defaultValues;
}

export function collectCustomProperties(
  winners: ReadonlyMap<string, CustomPropertyCandidate>,
  parentCustom: CustomPropertyMap,
): CustomPropertyMap {
  let declarations: Map<string, CustomPropertyCandidate | null> | undefined;
  let hasReferences = false;
  for (const [name, candidate] of winners) {
    if (!isCustomProperty(name)) continue;
    const keyword = candidate.value.trim().toLowerCase();
    if (keyword === "inherit" || keyword === "unset" || keyword === "revert" || keyword === "revert-layer") continue;
    const declaration = keyword === "initial" ? null : candidate;
    if (declaration?.value === parentCustom.get(name)) continue;
    (declarations ??= new Map()).set(name, declaration);
    if (declaration !== null && (declaration.rollback !== undefined || variableSyntax.test(declaration.value))) hasReferences = true;
  }
  if (declarations === undefined) return parentCustom;
  const computed = hasReferences ? resolveDeclarations(declarations, parentCustom) : undefined;
  let map: Map<string, string> | undefined;
  for (const [name, declaration] of declarations) {
    const value = computed === undefined ? declaration?.value ?? null : computed.get(name) ?? null;
    if ((value ?? undefined) === parentCustom.get(name)) continue;
    map ??= new Map(parentCustom);
    if (value === null) map.delete(name);
    else map.set(name, value);
  }
  return map ?? parentCustom;
}

export function substituteVars(value: string, custom: CustomPropertyMap): string | null {
  if (!variableSyntax.test(value)) return value;
  const evaluation = substitute(value);
  let step = evaluation.next();
  while (step.done !== true) step = evaluation.next(custom.get(step.value) ?? null);
  return step.value;
}
