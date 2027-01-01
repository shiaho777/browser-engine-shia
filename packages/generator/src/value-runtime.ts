/**
 * Runtime value-parsing helpers (design.md §8.5).
 *
 * These are the small, hand-written primitives that the *generated* CSS parser
 * delegates to. The generator emits one parsing function per property whose
 * body is a single call into the matching helper here (chosen by the property's
 * {@link ValueGrammar}). Keeping the primitives hand-written and the per-
 * property wiring generated is what makes "add a property = add a data row"
 * true (Requirement 6.5): a new property reuses an existing primitive, so no
 * new hand-written parsing code is required.
 *
 * Every helper returns a discriminated {@link ParseResult} rather than throwing,
 * so the generated parser can report a parse failure for one declaration
 * without derailing the rest of the stylesheet (Requirement 13.1, applied by
 * the CSS parser in task 3.3).
 */
import { evaluateCalc, fontObliqueAngle, isSpecifiedCalc, isSpecifiedLength, px, readCssIdentifier, readCssString, serializeCssString, serializeCssCalc, splitCssAtTopLevel, usesTreeCounting, type CalcNode, type Color, type DisplayValue, type Edges, type Px, type SpecifiedCalc, type SpecifiedLength } from "@browser-engine/ir";
import type { LengthOrAuto, LengthPercentagePairOrAuto, TransformValue } from "./value-grammar.js";

/** A successful or failed parse of one CSS value. */
export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: string };

/** Build a success result. */
export function ok<T>(value: T): ParseResult<T> {
  return { ok: true, value };
}

/** Build a failure result carrying a human-readable reason. */
export function err<T>(reason: string): ParseResult<T> {
  return { ok: false, reason };
}

/** Collapse runs of whitespace and trim, lowercasing for keyword matching. */
function normalize(input: string): string {
  return input.trim().replace(/\s+/g, " ");
}

// ---- keyword ---------------------------------------------------------------

/**
 * Parse `input` as one of `keywords` (case-insensitive). The returned string is
 * the canonical (lowercased) keyword.
 */
export function parseKeyword(
  input: string,
  keywords: readonly string[],
): ParseResult<string> {
  const token = normalize(input).toLowerCase();
  return keywords.includes(token)
    ? ok(token)
    : err(`expected one of ${keywords.join(" | ")}, got "${input.trim()}"`);
}

export const WHITE_SPACE_COLLAPSES = ["collapse", "preserve", "preserve-breaks", "preserve-spaces", "break-spaces", "discard"] as const;
export const TEXT_WRAP_MODES = ["wrap", "nowrap"] as const;
export const TEXT_WRAP_STYLES = ["auto", "balance", "pretty", "stable"] as const;
const WHITE_SPACE_TRIMS = ["discard-before", "discard-after", "discard-inner"] as const;

const LEGACY_WHITE_SPACE = new Map<string, readonly [string, string]>([
  ["normal", ["collapse", "wrap"]],
  ["nowrap", ["collapse", "nowrap"]],
  ["pre", ["preserve", "nowrap"]],
  ["pre-wrap", ["preserve", "wrap"]],
  ["pre-line", ["preserve-breaks", "wrap"]],
  ["break-spaces", ["break-spaces", "wrap"]],
]);

export function parseWhiteSpaceTrim(input: string): ParseResult<string> {
  const value = normalize(input).toLowerCase();
  if (value === "none") return ok(value);
  const parts = value.split(" ");
  const canonical = WHITE_SPACE_TRIMS.filter((trim) => parts.includes(trim));
  return canonical.length === parts.length
    ? ok(canonical.join(" "))
    : err(`invalid white-space-trim: ${input}`);
}

export function whiteSpaceComponents(input: string): readonly [string, string, string] | null {
  const value = normalize(input).toLowerCase();
  const legacy = LEGACY_WHITE_SPACE.get(value);
  if (legacy !== undefined) return [...legacy, "none"];
  let collapse: string | undefined;
  let mode: string | undefined;
  const trims: string[] = [];
  for (const part of value.split(" ")) {
    if (WHITE_SPACE_COLLAPSES.some((keyword) => keyword === part) && collapse === undefined) collapse = part;
    else if (TEXT_WRAP_MODES.some((keyword) => keyword === part) && mode === undefined) mode = part;
    else trims.push(part);
  }
  const trim = trims.length === 0 ? ok("none") : parseWhiteSpaceTrim(trims.join(" "));
  if (!trim.ok || (trims.length > 0 && trim.value === "none")) return null;
  return [collapse ?? "collapse", mode ?? "wrap", trim.value];
}

export function textWrapComponents(input: string): readonly [string, string] | null {
  let mode: string | undefined;
  let style: string | undefined;
  for (const part of normalize(input).toLowerCase().split(" ")) {
    if (TEXT_WRAP_MODES.some((keyword) => keyword === part) && mode === undefined) mode = part;
    else if (TEXT_WRAP_STYLES.some((keyword) => keyword === part) && style === undefined) style = part;
    else return null;
  }
  return [mode ?? "wrap", style ?? "auto"];
}

export function serializeWhiteSpace(collapse: string, mode: string, trim: string): string {
  if (trim === "none") {
    for (const [keyword, [c, m]] of LEGACY_WHITE_SPACE) {
      if (c === collapse && m === mode) return keyword;
    }
  }
  return [
    collapse === "collapse" ? "" : collapse,
    mode === "wrap" ? "" : mode,
    trim === "none" ? "" : trim,
  ].filter(Boolean).join(" ") || "normal";
}

export function serializeTextWrap(mode: string, style: string): string {
  return [mode === "wrap" ? "" : mode, style === "auto" ? "" : style].filter(Boolean).join(" ") || "wrap";
}

export function parseWhiteSpace(input: string): ParseResult<string> {
  const components = whiteSpaceComponents(input);
  return components === null ? err(`invalid white-space: ${input}`) : ok(serializeWhiteSpace(...components));
}

export function parseTextWrap(input: string): ParseResult<string> {
  const components = textWrapComponents(input);
  return components === null ? err(`invalid text-wrap: ${input}`) : ok(serializeTextWrap(...components));
}

export function parseBackgroundRepeat(input: string): ParseResult<string> {
  const layers = input.toLowerCase().split(",").map(normalize);
  const repeatStyle = /^(?:repeat-[xy]|(?:repeat|no-repeat|space|round)(?: (?:repeat|no-repeat|space|round))?)$/;
  return layers.every((layer) => repeatStyle.test(layer))
    ? ok(layers.join(", "))
    : err(`invalid background-repeat: ${input}`);
}

export function parseTouchAction(input: string): ParseResult<string> {
  const tokens = splitCssAtTopLevel(input, CSS_VALUE_WHITESPACE).filter(Boolean);
  if (tokens.length === 0) return err(`invalid touch-action: ${input}`);
  const axes = ["", "", ""];
  for (const atom of tokens) {
    const identifier = readCssIdentifier(atom, 0);
    if (identifier?.end !== atom.length) return err(`invalid touch-action: ${input}`);
    const token = identifier.text.toLowerCase();
    if (tokens.length === 1 && (token === "auto" || token === "none" || token === "manipulation")) return ok(token);
    const index = /^(pan-x|pan-left|pan-right)$/.test(token) ? 0 :
      /^(pan-y|pan-up|pan-down)$/.test(token) ? 1 : token === "pinch-zoom" ? 2 : -1;
    if (index < 0 || axes[index] !== "") return err(`invalid touch-action: ${input}`);
    axes[index] = token;
  }
  return ok(axes.filter(Boolean).join(" "));
}

const COUNTER_STYLE_KEYWORDS = new Set([
  "none", "disc", "circle", "square", "decimal", "decimal-leading-zero",
  "lower-roman", "upper-roman", "lower-alpha", "upper-alpha",
]);
const COUNTER_STYLE_RESERVED = new Set(["inherit", "initial", "unset", "revert", "revert-layer", "default"]);
const COUNTER_SYMBOL_SYSTEMS = new Set(["cyclic", "numeric", "alphabetic", "symbolic", "fixed"]);
const COUNTER_STYLE_IDENT = /^(?:--|-?[a-z_\u0080-\uffff])[-a-z_\d\u0080-\uffff]*$/i;
const CSS_VALUE_WHITESPACE = /[\t\n\r\f ]/;

export function parseListStyleType(input: string): ParseResult<string> {
  const text = input.trim();
  const keyword = text.toLowerCase();
  if (COUNTER_STYLE_KEYWORDS.has(keyword)) return ok(keyword);
  if (COUNTER_STYLE_IDENT.test(text) && !COUNTER_STYLE_RESERVED.has(keyword)) return ok(text);
  const quoted = readCssString(text, 0);
  if (quoted !== null && quoted.end === text.length && text.at(-1) === text[0]) return ok(serializeCssString(quoted.text));
  const call = /^symbols\(([\s\S]*)\)$/i.exec(text);
  if (call === null) return err(`invalid list-style-type: ${input}`);
  const tokens = splitCssAtTopLevel(call[1]!, CSS_VALUE_WHITESPACE).filter(Boolean);
  const first = tokens[0]?.toLowerCase() ?? "";
  const system = COUNTER_SYMBOL_SYSTEMS.has(first) ? tokens.shift()!.toLowerCase() : "symbolic";
  if (tokens.length < (system === "numeric" || system === "alphabetic" ? 2 : 1)) {
    return err(`not enough symbols: ${input}`);
  }
  const symbols: string[] = [];
  for (const token of tokens) {
    const value = readCssString(token, 0);
    if (value !== null && value.end === token.length && token.at(-1) === token[0]) {
      symbols.push(serializeCssString(value.text));
    } else {
      const image = parseListStyleImage(token);
      if (!image.ok || image.value === "none") return err(`invalid counter symbol: ${token}`);
      symbols.push(image.value);
    }
  }
  return ok(`symbols(${system === "symbolic" ? "" : system + " "}${symbols.join(" ")})`);
}

export function parseListStyleImage(input: string): ParseResult<string> {
  const text = input.trim();
  if (text.toLowerCase() === "none") return ok("none");
  const call = /^([a-z-]+)\(([\s\S]+)\)$/i.exec(text);
  if (call === null) return err(`invalid list-style-image: ${input}`);
  const kind = call[1]!.toLowerCase();
  const argument = call[2]!.trim();
  if (kind === "url") {
    const quoted = readCssString(argument, 0);
    if (quoted !== null && quoted.end === argument.length && argument.at(-1) === argument[0]) {
      return ok(`url(${serializeCssString(quoted.text)})`);
    }
    return argument !== "" && !/[\s"')(]/.test(argument)
      ? ok(`url(${serializeCssString(argument)})`) : err(`invalid list image URL: ${input}`);
  }
  if (/^(?:-webkit-)?image-set$/.test(kind)) return ok(text);
  if (!/^(?:repeating-)?(?:linear|radial|conic)-gradient$/.test(kind)) return err(`invalid list image: ${input}`);
  const stops = splitCssAtTopLevel(argument, ",").map((part) => part.trim());
  if (stops.length < 2 || stops.some((part) => part === "")) return err(`invalid list image gradient: ${input}`);
  const canonical = stops.map((part) => {
    const value = /^#[\da-f]+(?=\s|$)/i.exec(part)?.[0];
    if (value === undefined) return part;
    const parsed = parseCssColor(value);
    return parsed.ok ? serializeCssColor(parsed.value) + part.slice(value.length) : part;
  });
  return ok(`${kind}(${canonical.join(", ")})`);
}

/**
 * Parse `input` as a {@link DisplayValue}. A thin wrapper over
 * {@link parseKeyword} that narrows the result to the IR's display union, used
 * by the generated `display` parser.
 */
export function parseDisplay(
  input: string,
  keywords: readonly string[],
): ParseResult<DisplayValue> {
  const result = parseKeyword(input, keywords);
  return result.ok ? ok(result.value as DisplayValue) : result;
}

// ---- length ----------------------------------------------------------------

export { isSpecifiedCalc, isSpecifiedLength } from "@browser-engine/ir";
export type { CalcNode, SpecifiedCalc, SpecifiedLength } from "@browser-engine/ir";

/**
 * Tokenize a `calc()` inner expression into numbers, units, operators, and
 * parentheses. Whitespace is collapsed; `+` and `-` need surrounding whitespace
 * per spec (to disambiguate from signs), but `*` and `/` do not.
 */
function tokenizeCalc(expr: string): string[] | null {
  const tokens: string[] = [];
  let i = 0;
  const len = expr.length;
  while (i < len) {
    const ch = expr[i];
    if (ch === undefined) break;
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f") {
      i += 1;
      continue;
    }
    if (ch === "/" && expr[i + 1] === "*") {
      const end = expr.indexOf("*/", i + 2);
      if (end === -1) return null;
      i = end + 2;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === ",") {
      tokens.push(ch);
      i += 1;
      continue;
    }
    // Function names / rounding-strategy keywords (round/mod/rem, nearest/up/
    // down/to-zero): an identifier optionally fused with its opening "(".
    const identMatch = /^[a-z][a-z0-9-]*/.exec(expr.slice(i));
    if (identMatch !== null) {
      let j = i + identMatch[0].length;
      if (expr[j] === "(") {
        tokens.push(identMatch[0] + "(");
        j += 1;
      } else {
        tokens.push(identMatch[0]);
      }
      i = j;
      continue;
    }
    // * and / are single-char operators.
    if (ch === "*" || ch === "/") {
      tokens.push(ch);
      i += 1;
      continue;
    }
    // + and - are operators ONLY when preceded by whitespace or at the start
    // of a sub-expression; otherwise they are part of a signed number.
    if (ch === "+" || ch === "-") {
      const prev = tokens[tokens.length - 1];
      const isOperator =
        prev === undefined || prev.endsWith("(") || prev === "," ||
        prev === "+" || prev === "-" || prev === "*" || prev === "/";
      if (isOperator) {
        // Could be a sign on the next number. Peek ahead: if the next non-space
        // char is a digit or dot, treat this as part of a signed number.
        let j = i + 1;
        while (j < len && (expr[j] === " " || expr[j] === "\t")) j += 1;
        const nextCh = expr[j];
        if (nextCh !== undefined && ((nextCh >= "0" && nextCh <= "9") || nextCh === ".")) {
          // Signed number — fall through to number parsing.
        } else {
          tokens.push(ch);
          i += 1;
          continue;
        }
      } else {
        tokens.push(ch);
        i += 1;
        continue;
      }
    }
    // Number (possibly signed) + optional unit.
    const numMatch = /^[-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?/.exec(expr.slice(i));
    if (numMatch !== null) {
      const numStr = numMatch[0];
      let j = i + numStr.length;
      // Optional unit.
      const unitMatch = /^[a-z%]+/.exec(expr.slice(j));
      const unitStr = unitMatch !== null ? unitMatch[0] : "";
      if (unitStr.length > 0) j += unitStr.length;
      tokens.push(numStr + unitStr);
      i = j;
      continue;
    }
    return null; // unrecognized token
  }
  return tokens;
}

/** Parser state for recursive-descent parsing of calc() expressions. */
interface CalcParser {
  readonly tokens: readonly string[];
  readonly unitFactors?: Readonly<Record<string, number>> | undefined;
  pos: number;
}

/** Peek the current token without consuming. */
function peek(p: CalcParser): string | undefined {
  return p.tokens[p.pos];
}

/** Consume and return the current token. */
function consume(p: CalcParser): string | undefined {
  return p.tokens[p.pos++];
}

/**
 * Parse a `calc()` expression with standard operator precedence:
 * `*` and `/` bind tighter than `+` and `-`. Parentheses group.
 * Returns the AST root or `null` on a parse error.
 */
function parseCalcExpr(p: CalcParser): CalcNode | null {
  return parseAddSub(p);
}

/** Parse addition and subtraction (lowest precedence). */
function parseAddSub(p: CalcParser): CalcNode | null {
  let left = parseMulDiv(p);
  if (left === null) return null;
  while (peek(p) === "+" || peek(p) === "-") {
    const op = consume(p)!;
    const right = parseMulDiv(p);
    if (right === null) return null;
    left = op === "+" ? { type: "add", left, right } : { type: "sub", left, right };
  }
  return left;
}

/** Parse multiplication and division (higher precedence). */
function parseMulDiv(p: CalcParser): CalcNode | null {
  let left = parsePrimary(p);
  if (left === null) return null;
  while (peek(p) === "*" || peek(p) === "/") {
    const op = consume(p)!;
    const right = parsePrimary(p);
    if (right === null) return null;
    left = op === "*" ? { type: "mul", left, right } : { type: "div", left, right };
  }
  return left;
}

/** Parse a primary: a number+unit, or a parenthesized sub-expression. */
function parsePrimary(p: CalcParser): CalcNode | null {
  const tok = peek(p);
  if (tok === undefined) return null;
  if (tok === "(" || tok === "calc(") {
    consume(p);
    const inner = parseCalcExpr(p);
    if (peek(p) !== ")") return null;
    consume(p); // consume )
    return inner;
  }
  if (tok === "sibling-index(" || tok === "sibling-count(") {
    consume(p);
    if (consume(p) !== ")") return null;
    return { type: "tree-count", name: tok === "sibling-index(" ? "sibling-index" : "sibling-count" };
  }
  // CSS Values 4 §10.9 rounding / remainder functions: round(), mod(), rem().
  if (tok === "min(" || tok === "max(" || tok === "clamp(") {
    consume(p);
    const values: (CalcNode | null)[] = [];
    do {
      if (values.length > 0) consume(p);
      if (tok === "clamp(" && values.length !== 1 && peek(p) === "none") {
        consume(p);
        values.push(null);
      } else {
        const value = parseCalcExpr(p);
        if (value === null) return null;
        values.push(value);
      }
    } while (peek(p) === ",");
    if (consume(p) !== ")") return null;
    if (tok === "clamp(") {
      if (values.length !== 3) return null;
      const lower = values[0] ?? null;
      const value = values[1]!;
      const upper = values[2] ?? null;
      if (lower === null) return upper === null ? value : { type: "min", values: [value, upper] };
      return upper === null ? { type: "max", values: [lower, value] } : { type: "clamp", lower, value, upper };
    }
    return { type: tok === "min(" ? "min" : "max", values: values.filter(value => value !== null) };
  }
  if (tok === "sign(" || tok === "abs(") {
    consume(p);
    const value = parseCalcExpr(p);
    if (value === null || consume(p) !== ")") return null;
    return { type: tok === "sign(" ? "sign" : "abs", value };
  }
  const fn = /^(round|mod|rem)\($/.exec(tok);
  if (fn !== null) {
    consume(p);
    let strategy: "nearest" | "up" | "down" | "to-zero" = "nearest";
    if (fn[1] === "round") {
      const s = peek(p);
      if (s === "nearest" || s === "up" || s === "down" || s === "to-zero") {
        strategy = s;
        consume(p);
        if (peek(p) !== ",") return null;
        consume(p);
      }
    }
    const a = parseCalcExpr(p);
    if (a === null || peek(p) !== ",") return null;
    consume(p);
    const b = parseCalcExpr(p);
    if (b === null || peek(p) !== ")") return null;
    consume(p);
    if (fn[1] === "round") return { type: "round", strategy, value: a, step: b };
    if (fn[1] === "mod") return { type: "mod", left: a, right: b };
    return { type: "rem", left: a, right: b };
  }
  // A number + optional unit.
  const match = /^([-+]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?)([a-z%]*)$/.exec(tok);
  if (match === null) return null;
  consume(p);
  const n = Number(match[1]);
  if (!Number.isFinite(n)) return null;
  const unit = match[2] ?? "";
  if (unit === "") {
    return { type: "num", value: n };
  }
  if (p.unitFactors !== undefined) {
    const factor = p.unitFactors[unit];
    return factor === undefined ? null : { type: "px", value: n * factor };
  }
  const factor = ABSOLUTE_PX_PER_UNIT[unit];
  if (factor !== undefined) {
    return { type: "px", value: n * factor };
  }
  const relative = relativeLengthUnits.get(unit);
  if (relative !== undefined) return { type: "len", value: n, unit: relative };
  return null; // unsupported unit
}

/**
 * Try to evaluate a calc() AST to a pure number (when all leaves are `px` or
 * `num`). Returns `null` if the AST contains relative-length leaves that need
 * cascade context to resolve.
 */
function tryEvalCalc(ast: CalcNode): number | SpecifiedCalc {
  return evaluateCalc(ast, () => null) ?? { kind: "specified-calc", ast };
}

/**
 * Parse a `calc(...)` expression string (without the `calc` prefix — just the
 * inner expression). Returns a {@link SpecifiedCalc} (if it contains relative
 * lengths) or a resolved `Px` (if all operands are absolute). Returns `null`
 * on a parse failure.
 */
function parseCalcAst(expr: string, unitFactors?: Readonly<Record<string, number>>): CalcNode | null {
  const tokens = tokenizeCalc(expr);
  if (tokens === null || tokens.length === 0) return null;
  const parser: CalcParser = { tokens, pos: 0, unitFactors };
  const ast = parseCalcExpr(parser);
  return parser.pos === tokens.length ? ast : null;
}

function calcLengthPower(ast: CalcNode): number | null {
  if (ast.type === "num" || ast.type === "tree-count") return 0;
  if (ast.type === "sign" || ast.type === "abs") {
    const power = calcLengthPower(ast.value);
    return power === null ? null : ast.type === "sign" ? 0 : power;
  }
  if (ast.type === "px" || ast.type === "len") return 1;
  if (ast.type === "min" || ast.type === "max" || ast.type === "clamp") {
    const operands = ast.type === "clamp" ? [ast.lower, ast.value, ast.upper] : ast.values;
    const powers = new Set(operands.map(calcLengthPower));
    return powers.size === 1 ? powers.values().next().value ?? null : null;
  }
  const left = calcLengthPower(ast.type === "round" ? ast.value : ast.left);
  const right = calcLengthPower(ast.type === "round" ? ast.step : ast.right);
  if (left === null || right === null) return null;
  if (ast.type === "mul") return left + right;
  if (ast.type === "div") return left - right;
  return left === right ? left : null;
}

export function computeNumericMath(value: string, unitFactors?: Readonly<Record<string, number>>): number | null {
  const text = value.trim().toLowerCase();
  if (!/^(?:calc|min|max|clamp|round|mod|rem|sign|abs)\(/.test(text) || !text.endsWith(")")) return null;
  const ast = parseCalcAst(text, unitFactors ?? {});
  if (ast === null || calcLengthPower(ast) !== (unitFactors === undefined ? 0 : 1)) return null;
  const computed = evaluateCalc(ast, () => null);
  return computed !== null && Number.isFinite(computed) ? computed : null;
}

/**
 * Absolute length units and their ratio to one CSS pixel (CSS Values 4 §6.2).
 * `1in = 96px`; the rest derive from that exact definition.
 */
const ABSOLUTE_PX_PER_UNIT: Readonly<Record<string, number>> = {
  px: 1,
  in: 96,
  pc: 16, // 1pc = 1/6 in
  pt: 96 / 72, // 1pt = 1/72 in
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 25.4 / 4, // 1Q = 1/40 cm
};

const relativeLengthUnits = new Map<string, SpecifiedLength["unit"]>();
for (const unit of ["em", "rem", "ex", "ch", "ic", "lh", "rlh", "%"] as const) relativeLengthUnits.set(unit, unit);
for (const unit of ["vw", "vh", "vi", "vb", "vmin", "vmax"] as const) {
  for (const prefix of ["", "s", "l", "d"]) relativeLengthUnits.set(prefix + unit, unit);
}

/**
 * Parse `input` as a CSS `<length>`. Absolute units (`px`/`in`/`pc`/`pt`/`cm`/
 * `mm`/`Q`) and a bare `0` resolve to a branded {@link Px} immediately; the
 * font-relative units `em`/`rem` cannot be resolved without context, so they
 * return a {@link SpecifiedLength} the cascade resolves once the font size is
 * known. A `calc()` expression is parsed into an AST; if all operands are
 * absolute it resolves immediately to `Px`, otherwise it returns a
 * {@link SpecifiedCalc} the cascade resolves. An unknown unit, or a missing
 * unit on a non-zero number, fails.
 */
export function parseLength(input: string, allowPercentage = true): ParseResult<Px | SpecifiedLength | SpecifiedCalc> {
  const token = normalize(input).toLowerCase();
  if (!allowPercentage && token.includes("%")) return err(`expected a <length>, got "${input.trim()}"`);
  if (token === "0") {
    return ok(px(0));
  }
  // calc() / round() / mod() / rem() expressions (CSS Values 4 §10).
  const fnPrefix = /^(calc|min|max|clamp|round|mod|rem|sign|abs)\(/.exec(token);
  if (fnPrefix !== null && token.endsWith(")")) {
    const inner = fnPrefix[1] === "calc" ? token.slice(5, -1) : token;
    const ast = parseCalcAst(inner);
    if (ast === null || calcLengthPower(ast) !== 1) {
      return err(`invalid ${fnPrefix[1]}() expression "${input.trim()}"`);
    }
    const result = tryEvalCalc(ast);
    return ok(typeof result === "number" ? px(result) : result);
  }
  const match = /^([+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?)([a-z%]+)$/.exec(token);
  if (match === null) {
    return err(`expected a <length>, got "${input.trim()}"`);
  }
  const n = Number(match[1]);
  const unit = match[2] ?? "";
  if (!Number.isFinite(n)) {
    return err(`invalid number in "${input.trim()}"`);
  }
  const factor = ABSOLUTE_PX_PER_UNIT[unit];
  if (factor !== undefined) {
    return ok(px(n * factor));
  }
  const relative = relativeLengthUnits.get(unit);
  if (relative !== undefined) return ok({ kind: "specified-length", value: n, unit: relative });
  return err(`unsupported <length> unit "${unit}" in "${input.trim()}"`);
}

type SpecifiedLineHeight = string | Px | SpecifiedLength | SpecifiedCalc;

export function parseLineHeight(input: string): ParseResult<SpecifiedLineHeight> {
  const token = normalize(input).toLowerCase();
  if (token === "normal") return ok(token);
  const invalid = () => err<SpecifiedLineHeight>(`invalid line-height "${input.trim()}"`);
  if (/^[+-]?(?:\d+|\d*\.\d+)(?:e[+-]?\d+)?$/.test(token)) {
    const number = Number(token);
    return Number.isFinite(number) && number >= 0 ? ok(String(number)) : invalid();
  }
  if (/^(?:calc|min|max|clamp|round|mod|rem|sign|abs)\(/.test(token)) {
    if (!token.endsWith(")")) return invalid();
    const ast = parseCalcAst(token.startsWith("calc(") ? token.slice(5, -1) : token);
    if (ast === null) return invalid();
    const power = calcLengthPower(ast);
    if (power !== 0 && power !== 1) return invalid();
    const result = tryEvalCalc(ast);
    if (typeof result === "number") {
      if (!Number.isFinite(result)) return invalid();
      const clamped = Math.max(0, result);
      return ok(power === 0 ? String(clamped) : px(clamped));
    }
    return ok(power === 0 ? { ...result, resultType: "number" } : result);
  }
  const length = parseLength(token.replace(/^\+/, ""));
  if (!length.ok || isSpecifiedCalc(length.value)) return invalid();
  const numeric = typeof length.value === "number" ? length.value : length.value.value;
  return Number.isFinite(numeric) && numeric >= 0 ? length : invalid();
}

export function parseZoom(input: string): ParseResult<number | SpecifiedCalc> {
  const token = normalize(input).toLowerCase();
  if (token === "normal") return ok(1);
  if (/^(?:calc|min|max|clamp|round|mod|rem|sign|abs|sibling-index|sibling-count)\(/.test(token) && token.endsWith(")")) {
    const ast = parseCalcAst(token.startsWith("calc(") ? token.slice(5, -1) : token, { "%": 0.01 });
    const power = ast === null ? null : calcLengthPower(ast);
    if (ast !== null && (power === 0 || power === 1)) {
      const value = evaluateCalc(ast, () => null);
      if (value !== null && Number.isFinite(value)) return ok(Math.max(0, value));
      if (usesTreeCounting(ast)) return ok({ kind: "specified-calc", ast, resultType: "number" });
    }
    return err(`invalid zoom "${input.trim()}"`);
  }
  const percent = token.endsWith("%");
  if (percent && /\s%$/.test(token)) return err(`invalid zoom "${input.trim()}"`);
  const number = parseNumber(percent ? token.slice(0, -1) : token);
  if (!number.ok || number.value < 0) return err(`invalid zoom "${input.trim()}"`);
  return ok(percent ? number.value / 100 : number.value);
}

/**
 * Parse `input` as a `<length>` or one of `keywords` (e.g. `width: auto`).
 * Keywords are returned verbatim (lowercased); lengths are returned as {@link Px}
 * (absolute) or a {@link SpecifiedLength} (relative, resolved by the cascade).
 */
export function parseLengthOrKeyword(
  input: string,
  keywords: readonly string[],
  nonnegative = false,
): ParseResult<LengthOrAuto | SpecifiedLength | SpecifiedCalc> {
  const token = normalize(input).toLowerCase();
  if (keywords.includes(token)) {
    return ok(token as LengthOrAuto);
  }
  const len = nonnegative ? parseNonnegativeLength(input) : parseLength(input);
  return len.ok ? ok(len.value) : err(`expected <length> or ${keywords.join(" | ")}`);
}

export const LINE_WIDTH_KEYWORDS = { thin: px(1), medium: px(3), thick: px(5) } as const;

export function parseNonnegativeLength(input: string, allowPercentage = true): ReturnType<typeof parseLength> {
  const value = parseLength(input, allowPercentage);
  if (!value.ok || !normalize(input).startsWith("-")) return value;
  const parsed = value.value;
  const negative = typeof parsed === "number" ? parsed < 0 : isSpecifiedLength(parsed) && parsed.value < 0;
  return negative ? err("length must be nonnegative") : value;
}

export function parseLineWidth(input: string): ParseResult<Px | SpecifiedLength | SpecifiedCalc | keyof typeof LINE_WIDTH_KEYWORDS> {
  const token = normalize(input).toLowerCase();
  if (token === "thin" || token === "medium" || token === "thick") return ok(token);
  const parsed = parseLength(token.replace(/^\+/, ""), false);
  if (!parsed.ok) return parsed;
  const value = parsed.value;
  const negative = typeof value === "number" ? value < 0 : isSpecifiedLength(value) && value.value < 0;
  return negative && !token.includes("(") ? err(`invalid line width: ${input.trim()}`) : ok(value);
}

export function parseNonnegativeLengthPair(input: string):
  ParseResult<{ horizontal: Px | SpecifiedLength | SpecifiedCalc; vertical: Px | SpecifiedLength | SpecifiedCalc }> {
  const tokens = splitEdgeTokens(normalize(input));
  if (tokens.length < 1 || tokens.length > 2 || tokens.some((token) => token.includes("%"))) {
    return err("expected one or two nonnegative lengths");
  }
  const horizontal = parseLength(tokens[0]!);
  const vertical = tokens.length === 1 ? horizontal : parseLength(tokens[1]!);
  if (!horizontal.ok) return err(horizontal.reason);
  if (!vertical.ok) return err(vertical.reason);
  const values = [horizontal.value, vertical.value];
  if (values.some((value, index) => {
    const raw = tokens[index] ?? tokens[0]!;
    return raw.startsWith("-") && (typeof value === "number" ? value < 0 : isSpecifiedLength(value) && value.value < 0);
  })) return err("lengths must be nonnegative");
  return ok({ horizontal: horizontal.value, vertical: vertical.value });
}

export function parseLengthPercentagePairOrAuto(input: string): ParseResult<LengthPercentagePairOrAuto> {
  const tokens = splitEdgeTokens(normalize(input));
  if (tokens.length === 1 && tokens[0]!.toLowerCase() === "auto") return ok("auto");
  if (tokens.length < 1 || tokens.length > 2) return err("expected one or two lengths or auto");
  const component = (token: string): ReturnType<typeof parseLength> => {
    const length = parseLength(token);
    if (!length.ok || !/^calc\(/i.test(token)) return length;
    return ok(typeof length.value === "number"
      ? { kind: "specified-calc", ast: { type: "px", value: length.value } }
      : isSpecifiedCalc(length.value) ? { ...length.value, ast: simplifyCalc(length.value.ast) } : length.value);
  };
  const horizontal = component(tokens[0]!);
  const vertical = tokens.length === 1 ? horizontal : component(tokens[1]!);
  if (!horizontal.ok) return err(horizontal.reason);
  if (!vertical.ok) return err(vertical.reason);
  return ok({ horizontal: horizontal.value, vertical: vertical.value });
}

function simplifyCalc(node: CalcNode): CalcNode {
  if (!("left" in node)) return node;
  const left = simplifyCalc(node.left);
  const right = simplifyCalc(node.right);
  if ((left.type === "px" || left.type === "len" || left.type === "num") && right.type === "num") {
    if (node.type === "mul") return { ...left, value: left.value * right.value };
    if (node.type === "div" && right.value !== 0) return { ...left, value: left.value / right.value };
  }
  if (node.type === "mul" && left.type === "num" && (right.type === "px" || right.type === "len")) {
    return { ...right, value: left.value * right.value };
  }
  if ((node.type === "add" || node.type === "sub") && left.type === "px" && right.type === "px") {
    return { type: "px", value: node.type === "add" ? left.value + right.value : left.value - right.value };
  }
  return { ...node, left, right };
}

export function parseOverflowClipMargin(value: string):
  ParseResult<{ box: string; offset: Px | SpecifiedLength | SpecifiedCalc }> {
  const tokens = splitEdgeTokens(normalize(value));
  let box: string | undefined;
  let offset: Px | SpecifiedLength | SpecifiedCalc | undefined;
  if (tokens.length === 0 || tokens.length > 2) return err("expected a clip box or length");
  for (const token of tokens) {
    const keyword = token.toLowerCase();
    if (keyword === "border-box" || keyword === "padding-box" || keyword === "content-box") {
      if (box !== undefined) return err("duplicate clip box");
      box = keyword;
    } else {
      const length = parseLength(token);
      if (!length.ok || offset !== undefined || token.includes("%")) return err("expected a length");
      offset = typeof length.value === "number" && /^calc\(/i.test(token)
        ? { kind: "specified-calc", ast: { type: "px", value: length.value } }
        : length.value;
    }
  }
  return ok({ box: box ?? "padding-box", offset: offset ?? px(0) });
}

// ---- edges (1-to-4 length quad) --------------------------------------------

/**
 * Parse `input` as a 1-to-4 `<length>` quad and expand it to four edges, per
 * the CSS shorthand rules:
 *   - `a`           → top=right=bottom=left=a
 *   - `a b`         → top=bottom=a, right=left=b
 *   - `a b c`       → top=a, right=left=b, bottom=c
 *   - `a b c d`     → top=a, right=b, bottom=c, left=d
 */
export function parseEdgesLength(
  input: string,
  keywords: readonly string[] = [],
): ParseResult<Edges<Px | SpecifiedLength | SpecifiedCalc | string>> {
  // Split on top-level spaces, respecting parentheses (calc() contains spaces).
  const tokens = splitEdgeTokens(normalize(input));
  if (tokens.length < 1 || tokens.length > 4) {
    return err(`expected 1 to 4 <length> values, got ${tokens.length}`);
  }
  const lengths: (Px | SpecifiedLength | SpecifiedCalc | string)[] = [];
  for (const token of tokens) {
    const keyword = keywords.find((word) => word.toLowerCase() === token.toLowerCase());
    if (keyword !== undefined) {
      lengths.push(keyword);
      continue;
    }
    const len = parseLength(token);
    if (!len.ok) {
      return err(len.reason);
    }
    lengths.push(len.value);
  }
  const [a, b = a, c = a, d = b] = lengths as [
    Px | SpecifiedLength | SpecifiedCalc,
    (Px | SpecifiedLength | SpecifiedCalc)?,
    (Px | SpecifiedLength | SpecifiedCalc)?,
    (Px | SpecifiedLength | SpecifiedCalc)?,
  ];
  return ok({ top: a, right: b, bottom: c, left: d });
}

/**
 * Split a 1-to-4 edge value on top-level spaces, respecting parentheses so
 * `calc(10px + 5px)` is treated as a single token. After `normalize`, runs of
 * whitespace are single spaces; we split on a space that is NOT inside `()`.
 */
function splitEdgeTokens(normalized: string): string[] {
  const tokens: string[] = [];
  let depth = 0;
  let current = "";
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i];
    if (ch === undefined) break;
    if (ch === "(") {
      depth += 1;
      current += ch;
    } else if (ch === ")") {
      if (depth > 0) depth -= 1;
      current += ch;
    } else if (ch === " " && depth === 0) {
      if (current.length > 0) {
        tokens.push(current);
        current = "";
      }
    } else {
      current += ch;
    }
  }
  if (current.length > 0) tokens.push(current);
  return tokens;
}

// ---- integer / number ------------------------------------------------------

/** Clamp `n` to the optional inclusive `[min, max]` bounds. */
function clampToBounds(n: number, min?: number, max?: number): number {
  let v = n;
  if (min !== undefined && v < min) v = min;
  if (max !== undefined && v > max) v = max;
  return v;
}

/**
 * Parse `input` as a CSS `<integer>` (an optional sign + decimal digits),
 * clamped to the optional inclusive `[min, max]` bounds. Used by any property
 * whose value is an integer (e.g. `z-index`, a grid track count) — a single
 * reusable primitive, so adding such a property needs no new parsing code.
 */
export function parseInteger(
  input: string,
  bounds: { readonly min?: number; readonly max?: number } = {},
  keywords: readonly string[] = [],
): ParseResult<number | string | SpecifiedCalc> {
  const token = normalize(input);
  const keyword = keywords.find((word) => word.toLowerCase() === token.toLowerCase());
  if (keyword !== undefined) return ok(keyword);
  if (/^(?:calc|sibling-index|sibling-count)\(/i.test(token) && token.endsWith(")")) {
    const ast = parseCalcAst(token.toLowerCase());
    if (ast !== null) {
      const folded = tryEvalCalc(ast);
      if (typeof folded === "number" && Number.isInteger(folded)) return ok(clampToBounds(folded, bounds.min, bounds.max));
      if (typeof folded !== "number" && calcLengthPower(ast) === 0 && usesTreeCounting(ast)) {
        return ok({ ...folded, resultType: "integer", bounds });
      }
    }
    return err(`expected an <integer>, got "${input.trim()}"`);
  }
  if (!/^[+-]?\d+$/.test(token)) {
    return err(`expected an <integer>, got "${input.trim()}"`);
  }
  const n = Number.parseInt(token, 10);
  if (!Number.isFinite(n)) {
    return err(`invalid integer "${input.trim()}"`);
  }
  return ok(clampToBounds(n, bounds.min, bounds.max));
}

/**
 * Parse `input` as a CSS `<number>` (a decimal, optionally signed, with an
 * optional fractional part), clamped to the optional inclusive `[min, max]`
 * bounds. Used by any numeric property (e.g. `opacity` with `{min:0,max:1}`) —
 * a single reusable primitive.
 */
export function parseNumber(
  input: string,
  bounds: { readonly min?: number; readonly max?: number } = {},
): ParseResult<number> {
  const token = normalize(input);
  if (!/^[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?$/i.test(token)) {
    return err(`expected a <number>, got "${input.trim()}"`);
  }
  const n = Number(token);
  if (!Number.isFinite(n)) {
    return err(`invalid number "${input.trim()}"`);
  }
  return ok(clampToBounds(n, bounds.min, bounds.max));
}

// ---- transform -------------------------------------------------------------

/**
 * Parse `input` as a CSS `<transform>`: the keyword `none`, or a SPACE-separated
 * list of transform FUNCTIONS — `translate[XY]`, `scale[XY]`, `rotate`,
 * `skew[XY]`, and `matrix` — composed (left-to-right) into a single 2D affine
 * {@link TransformValue} matrix `[a,b,c,d,e,f]`. Lengths are `px` (or bare `0`);
 * angles accept `deg`/`rad`/`grad`/`turn`. A `%` translate (which needs the box
 * size) or any malformed/unknown function fails the whole value, so the cascade
 * falls back to the initial rather than fabricating a wrong matrix (no stub).
 */
export function parseTransform(input: string): ParseResult<TransformValue> {
  const token = normalize(input).toLowerCase();
  if (token === "none" || token === "") {
    return ok("none");
  }
  const fnRe = /([a-z0-9]+)\(([^)]*)\)/g;
  let acc: Matrix6 = [1, 0, 0, 1, 0, 0];
  let widthBasis: Matrix6 = acc;
  let heightBasis: Matrix6 = acc;
  const relative = token.includes("%");
  let matched = false;
  let consumed = 0;
  let m: RegExpExecArray | null;
  while ((m = fnRe.exec(token)) !== null) {
    matched = true;
    consumed += m[0].length;
    const fn = m[1] as string;
    const args = (m[2] ?? "").split(/[\s,]+/).filter((p) => p.length > 0);
    const next = transformFunctionMatrix(fn, args);
    if (next === null) {
      return err(`unsupported or malformed transform function "${fn}(...)"`);
    }
    acc = multiplyMatrix(acc, next);
    if (relative) {
      const width = transformFunctionMatrix(fn, args, 1, 0);
      const height = transformFunctionMatrix(fn, args, 0, 1);
      if (width === null || height === null) return err(`unresolvable transform "${input.trim()}"`);
      widthBasis = multiplyMatrix(widthBasis, width);
      heightBasis = multiplyMatrix(heightBasis, height);
    }
  }
  if (!matched) {
    return err(`expected "none" or transform functions, got "${input.trim()}"`);
  }
  // Reject trailing garbage between/after functions (only whitespace allowed).
  const leftover = token.replace(fnRe, "").replace(/\s+/g, "");
  if (leftover.length > 0 || consumed === 0) {
    return err(`malformed transform "${input.trim()}"`);
  }
  return ok(relative ? [
    ...acc, widthBasis[4] - acc[4], widthBasis[5] - acc[5], heightBasis[4] - acc[4], heightBasis[5] - acc[5],
  ] : acc);
}

type Matrix6 = readonly [number, number, number, number, number, number];

/** Compose two affine matrices: result applies `n` then `mtx` (CSS left-outermost). */
function multiplyMatrix(mtx: Matrix6, n: Matrix6): Matrix6 {
  const [a1, b1, c1, d1, e1, f1] = mtx;
  const [a2, b2, c2, d2, e2, f2] = n;
  return [
    a1 * a2 + c1 * b2,
    b1 * a2 + d1 * b2,
    a1 * c2 + c1 * d2,
    b1 * c2 + d1 * d2,
    a1 * e2 + c1 * f2 + e1,
    b1 * e2 + d1 * f2 + f1,
  ];
}

/** Build the affine matrix for one transform function, or `null` if invalid. */
function transformFunctionMatrix(fn: string, args: readonly string[], w = 0, h = 0): Matrix6 | null {
  const len = (s: string | undefined, basis: number): number | null => {
    if (s === undefined) return null;
    if (s === "0") return 0;
    if (s.endsWith("px")) {
      const n = Number(s.slice(0, -2));
      return Number.isFinite(n) ? n : null;
    }
    if (/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%$/.test(s)) return (Number(s.slice(0, -1)) / 100) * basis;
    return null;
  };
  const num = (s: string | undefined): number | null => {
    if (s === undefined) return null;
    const n = Number(s);
    return Number.isFinite(n) ? n : null;
  };
  const ang = (s: string | undefined): number | null => {
    if (s === undefined) return null;
    const match = /^(-?[\d.]+)(deg|rad|grad|turn)?$/.exec(s);
    if (match === null) return null;
    const v = Number(match[1]);
    if (!Number.isFinite(v)) return null;
    switch (match[2]) {
      case "rad":
        return v;
      case "grad":
        return (v * Math.PI) / 200;
      case "turn":
        return v * 2 * Math.PI;
      case "deg":
      default:
        return (v * Math.PI) / 180;
    }
  };
  switch (fn) {
    case "translate": {
      const x = len(args[0], w);
      const y = args.length > 1 ? len(args[1], h) : 0;
      return x === null || y === null ? null : [1, 0, 0, 1, x, y];
    }
    case "translatex": {
      const x = len(args[0], w);
      return x === null ? null : [1, 0, 0, 1, x, 0];
    }
    case "translatey": {
      const y = len(args[0], h);
      return y === null ? null : [1, 0, 0, 1, 0, y];
    }
    case "scale": {
      const x = num(args[0]);
      const y = args.length > 1 ? num(args[1]) : x;
      return x === null || y === null ? null : [x, 0, 0, y, 0, 0];
    }
    case "scalex": {
      const x = num(args[0]);
      return x === null ? null : [x, 0, 0, 1, 0, 0];
    }
    case "scaley": {
      const y = num(args[0]);
      return y === null ? null : [1, 0, 0, y, 0, 0];
    }
    case "rotate":
    case "rotatez": {
      const a = ang(args[0]);
      if (a === null) return null;
      const cos = Math.cos(a);
      const sin = Math.sin(a);
      return [cos, sin, -sin, cos, 0, 0];
    }
    case "skew": {
      const ax = ang(args[0]);
      const ay = args.length > 1 ? ang(args[1]) : 0;
      return ax === null || ay === null ? null : [1, Math.tan(ay), Math.tan(ax), 1, 0, 0];
    }
    case "skewx": {
      const ax = ang(args[0]);
      return ax === null ? null : [1, 0, Math.tan(ax), 1, 0, 0];
    }
    case "skewy": {
      const ay = ang(args[0]);
      return ay === null ? null : [1, Math.tan(ay), 0, 1, 0, 0];
    }
    case "matrix": {
      if (args.length !== 6) return null;
      const nums = args.map(Number);
      if (nums.some((x) => !Number.isFinite(x))) return null;
      return [nums[0]!, nums[1]!, nums[2]!, nums[3]!, nums[4]!, nums[5]!];
    }
    default:
      return null;
  }
}

// ---- string ----------------------------------------------------------------

/**
 * Parse `input` as a free-form string value: any non-empty token, trimmed with
 * internal whitespace collapsed. A single reusable primitive that unlocks a
 * whole class of string-valued properties (font-family, content, cursor, …)
 * with no new per-property parser. An empty value fails to parse.
 */
export function parseFontStyle(input: string): ParseResult<string> {
  const token = normalize(input).toLowerCase();
  if (token === "normal" || token === "italic" || token === "oblique") return ok(token);
  const angle = token.startsWith("oblique ") ? fontObliqueAngle(token.slice(8)) : undefined;
  if (angle === undefined) return err(`invalid font-style "${token}"`);
  return ok(angle === 14 ? "oblique" : `oblique ${angle}deg`);
}

export function parseCssTime(input: string): number | null {
  const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(ms|s)$/i.exec(input.trim());
  if (match === null) return null;
  const time = Number(match[1]) * (match[2]!.toLowerCase() === "s" ? 1000 : 1);
  return Number.isFinite(time) ? time : null;
}

export function parseTimeList(input: string, allowNegative: boolean, allowAuto = false): ParseResult<string> {
  const values: string[] = [];
  for (const part of input.split(",")) {
    if (allowAuto && part.trim().toLowerCase() === "auto") {
      values.push("auto");
      continue;
    }
    const time = parseCssTime(part);
    if (time === null || (!allowNegative && time < 0)) return err(`invalid time: ${part.trim()}`);
    values.push(`${time / 1000}s`);
  }
  return ok(values.join(", "));
}

export function parseKeywordList(input: string, keywords: readonly string[]): ParseResult<string> {
  const values = input.split(",").map(part => part.trim().toLowerCase());
  return values.every(value => keywords.includes(value)) ? ok(values.join(", ")) : err("invalid keyword list");
}

export function parseKeywordSet(input: string, keywords: readonly string[], exclusive: readonly string[],
  groups: readonly (readonly string[])[]): ParseResult<string> {
  const values = normalize(input).toLowerCase().split(/\s+/);
  const set = new Set(values);
  if (set.size !== values.length || values.some(value => !keywords.includes(value))) return err("invalid keyword set");
  if (values.length !== 1 && values.some(value => exclusive.includes(value))) return err("exclusive keyword cannot be combined");
  if (groups.some(group => group.filter(value => set.has(value)).length > 1)) return err("conflicting keywords");
  return ok(keywords.filter(value => set.has(value)).join(" "));
}

export function parseAnimationNameList(input: string): ParseResult<string> {
  const values: string[] = [];
  for (const part of splitCssAtTopLevel(input, ",")) {
    const value = part.trim();
    const quoted = readCssString(value, 0);
    const name = quoted ?? readCssIdentifier(value, 0);
    if (name?.end !== value.length || quoted === null && /^(?:initial|inherit|unset|revert|revert-layer|default)$/i.test(name.text)) {
      return err("invalid animation name");
    }
    values.push(quoted === null && name.text.toLowerCase() === "none" ? "none" : value);
  }
  return values.length > 0 ? ok(values.join(", ")) : err("expected animation names");
}

export function parseAnimationIterationList(input: string): ParseResult<string> {
  const values: string[] = [];
  for (const part of splitCssAtTopLevel(input, ",")) {
    const value = part.trim().toLowerCase();
    if (value === "infinite") {
      values.push(value);
      continue;
    }
    const number = parseNumber(value);
    const count = number.ok ? number.value : computeNumericMath(value);
    if (count === null || count < 0) return err("invalid animation iteration count");
    values.push(String(count));
  }
  return values.length > 0 ? ok(values.join(", ")) : err("expected animation iteration counts");
}

export type AnimationTimelineAxis = "block" | "inline" | "x" | "y";
export type CssAnimationTimeline =
  | { readonly kind: "auto" }
  | { readonly kind: "none" }
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "scroll"; readonly axis: AnimationTimelineAxis; readonly source: "nearest" | "root" | "self" }
  | { readonly kind: "view"; readonly axis: AnimationTimelineAxis; readonly insets: readonly string[] };

export function parseCssAnimationTimeline(input: string): CssAnimationTimeline | null {
  const value = input.trim();
  const keyword = value.toLowerCase();
  if (keyword === "auto" || keyword === "none") return { kind: keyword };
  const name = readCssIdentifier(value, 0);
  if (name?.end === value.length && name.text.startsWith("--") && name.text.length > 2) return { kind: "name", name: value };
  const functionValue = /^(scroll|view)\(([\s\S]*)\)$/i.exec(value);
  if (functionValue === null) return null;
  const kind = functionValue[1]!.toLowerCase();
  const tokens = splitCssAtTopLevel(functionValue[2]!.trim(), /\s/).filter(Boolean);
  let axis: AnimationTimelineAxis | undefined;
  let source: "nearest" | "root" | "self" | undefined;
  const insets: string[] = [];
  for (const [index, token] of tokens.entries()) {
    const lower = token.toLowerCase();
    if (lower === "block" || lower === "inline" || lower === "x" || lower === "y") {
      if (axis !== undefined || kind === "view" && index > 0 && index < tokens.length - 1) return null;
      axis = lower;
    } else if (kind === "scroll") {
      if (source !== undefined || lower !== "nearest" && lower !== "root" && lower !== "self") return null;
      source = lower;
    } else {
      if (insets.length === 2 || lower !== "auto" && !parseLength(lower).ok) return null;
      insets.push(lower === "0" ? "0px" : lower);
    }
  }
  return kind === "scroll" ? { kind, axis: axis ?? "block", source: source ?? "nearest" }
    : { kind: "view", axis: axis ?? "block", insets };
}

export function serializeCssAnimationTimeline(timeline: CssAnimationTimeline): string {
  if (timeline.kind === "name") return timeline.name;
  if (timeline.kind === "auto" || timeline.kind === "none") return timeline.kind;
  const axis = timeline.axis === "block" ? [] : [timeline.axis];
  if (timeline.kind === "scroll") return `scroll(${[...(timeline.source === "nearest" ? [] : [timeline.source]), ...axis].join(" ")})`;
  const { insets } = timeline;
  const first = insets[0] ?? "auto";
  const last = insets[1] ?? first;
  const offsets = first === last ? (first === "auto" ? [] : [first]) : [first, last];
  return `view(${[...axis, ...offsets].join(" ")})`;
}

export function parseAnimationTimelineList(input: string): ParseResult<string> {
  const values: string[] = [];
  for (const part of splitCssAtTopLevel(input, ",")) {
    const timeline = parseCssAnimationTimeline(part);
    if (timeline === null) return err("invalid animation timeline");
    values.push(serializeCssAnimationTimeline(timeline));
  }
  return values.length > 0 ? ok(values.join(", ")) : err("expected animation timelines");
}

const animationRangeNames = new Set(["cover", "contain", "entry", "exit", "entry-crossing", "exit-crossing", "scroll"]);

export function isAnimationRangeName(value: string): boolean {
  return animationRangeNames.has(value);
}

export function parseAnimationRangeList(input: string, end = false, computed = false): ParseResult<string> {
  const values: string[] = [];
  for (const part of splitCssAtTopLevel(input, ",")) {
    const tokens = splitCssAtTopLevel(part.trim().toLowerCase(), /\s/).filter(Boolean);
    const first = tokens[0];
    if (first === undefined) return err("expected animation range boundary");
    const named = isAnimationRangeName(first);
    if (tokens.length > (named ? 2 : 1)) return err("invalid animation range boundary");
    const offset = named ? tokens[1] : first;
    if (offset === undefined) { values.push(first); continue; }
    if (offset === "normal") {
      if (named) return err("invalid animation range boundary");
      values.push(offset);
      continue;
    }
    const parsed = parseLength(offset);
    if (!parsed.ok) return err("invalid animation range boundary");
    let canonical = offset === "0" ? "0px" : offset;
    if (isSpecifiedCalc(parsed.value)) canonical = serializeCssCalc(parsed.value.ast);
    else if (/^calc\(/i.test(offset) && typeof parsed.value === "number") canonical = computed ? `${parsed.value}px` : `calc(${parsed.value}px)`;
    if (computed) {
      const simple = /^calc\(([+-]?(?:\d*\.\d+|\d+)(?:e[-+]?\d+)?(?:%|px))\)$/i.exec(canonical);
      if (simple !== null) canonical = simple[1]!;
    }
    values.push(named ? canonical === (end ? "100%" : "0%") ? first : `${first} ${canonical}` : canonical);
  }
  return values.length > 0 ? ok(values.join(", ")) : err("expected animation range boundaries");
}

export function timelineName(input: string): string | null {
  const token = input.trim();
  if (token.toLowerCase() === "none") return "none";
  const identifier = readCssIdentifier(token, 0);
  return identifier?.end === token.length && identifier.text.startsWith("--") && identifier.text.length > 2 ? token : null;
}

export function parseTimelineNameList(input: string, scope = false): ParseResult<string> {
  const values = splitCssAtTopLevel(input, ",").map(value => value.trim());
  if (scope && values.length === 1 && values[0]!.toLowerCase() === "all") return ok("all");
  const names = values.map(timelineName);
  if (names.length === 0 || names.some(name => name === null) || scope && names.length > 1 && names.includes("none")) {
    return err("invalid timeline name list");
  }
  return ok(names.join(", "));
}

export function parseViewTimelineInsetList(input: string): ParseResult<string> {
  const values: string[] = [];
  for (const part of splitCssAtTopLevel(input, ",")) {
    const tokens = splitCssAtTopLevel(part.trim(), /\s/).filter(Boolean).map(token => token.toLowerCase());
    if (tokens.length === 0 || tokens.length > 2 || tokens.some(token => token !== "auto" && !parseLength(token).ok)) {
      return err("invalid view timeline inset");
    }
    const first = tokens[0] === "0" ? "0px" : tokens[0]!;
    const second = tokens[1] === "0" ? "0px" : tokens[1];
    values.push(second === undefined || first === second ? first : `${first} ${second}`);
  }
  return values.length === 0 ? err("expected view timeline insets") : ok(values.join(", "));
}

export function parseString(input: string): ParseResult<string> {
  const token = normalize(input);
  return token.length > 0 ? ok(token) : err("expected a non-empty value");
}

/** The complete CSS Color 4 named-color keyword table (spec §4.3), plus
 * `transparent`. Stored once as data; `gray`/`grey` and `aqua`/`cyan`-style
 * spec synonyms are separate entries. */
const NAMED_COLORS: Readonly<Record<string, Color>> = Object.fromEntries(
  ([
    ["aliceblue", "#f0f8ff"], ["antiquewhite", "#faebd7"], ["aqua", "#00ffff"],
    ["aquamarine", "#7fffd4"], ["azure", "#f0ffff"], ["beige", "#f5f5dc"],
    ["bisque", "#ffe4c4"], ["black", "#000000"], ["blanchedalmond", "#ffebcd"],
    ["blue", "#0000ff"], ["blueviolet", "#8a2be2"], ["brown", "#a52a2a"],
    ["burlywood", "#deb887"], ["cadetblue", "#5f9ea0"], ["chartreuse", "#7fff00"],
    ["chocolate", "#d2691e"], ["coral", "#ff7f50"], ["cornflowerblue", "#6495ed"],
    ["cornsilk", "#fff8dc"], ["crimson", "#dc143c"], ["cyan", "#00ffff"],
    ["darkblue", "#00008b"], ["darkcyan", "#008b8b"], ["darkgoldenrod", "#b8860b"],
    ["darkgray", "#a9a9a9"], ["darkgreen", "#006400"], ["darkgrey", "#a9a9a9"],
    ["darkkhaki", "#bdb76b"], ["darkmagenta", "#8b008b"], ["darkolivegreen", "#556b2f"],
    ["darkorange", "#ff8c00"], ["darkorchid", "#9932cc"], ["darkred", "#8b0000"],
    ["darksalmon", "#e9967a"], ["darkseagreen", "#8fbc8f"], ["darkslateblue", "#483d8b"],
    ["darkslategray", "#2f4f4f"], ["darkslategrey", "#2f4f4f"], ["darkturquoise", "#00ced1"],
    ["darkviolet", "#9400d3"], ["deeppink", "#ff1493"], ["deepskyblue", "#00bfff"],
    ["dimgray", "#696969"], ["dimgrey", "#696969"], ["dodgerblue", "#1e90ff"],
    ["firebrick", "#b22222"], ["floralwhite", "#fffaf0"], ["forestgreen", "#228b22"],
    ["fuchsia", "#ff00ff"], ["gainsboro", "#dcdcdc"], ["ghostwhite", "#f8f8ff"],
    ["gold", "#ffd700"], ["goldenrod", "#daa520"], ["gray", "#808080"],
    ["green", "#008000"], ["greenyellow", "#adff2f"], ["grey", "#808080"],
    ["honeydew", "#f0fff0"], ["hotpink", "#ff69b4"], ["indianred", "#cd5c5c"],
    ["indigo", "#4b0082"], ["ivory", "#fffff0"], ["khaki", "#f0e68c"],
    ["lavender", "#e6e6fa"], ["lavenderblush", "#fff0f5"], ["lawngreen", "#7cfc00"],
    ["lemonchiffon", "#fffacd"], ["lightblue", "#add8e6"], ["lightcoral", "#f08080"],
    ["lightcyan", "#e0ffff"], ["lightgoldenrodyellow", "#fafad2"], ["lightgray", "#d3d3d3"],
    ["lightgreen", "#90ee90"], ["lightgrey", "#d3d3d3"], ["lightpink", "#ffb6c1"],
    ["lightsalmon", "#ffa07a"], ["lightseagreen", "#20b2aa"], ["lightskyblue", "#87cefa"],
    ["lightslategray", "#778899"], ["lightslategrey", "#778899"], ["lightsteelblue", "#b0c4de"],
    ["lightyellow", "#ffffe0"], ["lime", "#00ff00"], ["limegreen", "#32cd32"],
    ["linen", "#faf0e6"], ["magenta", "#ff00ff"], ["maroon", "#800000"],
    ["mediumaquamarine", "#66cdaa"], ["mediumblue", "#0000cd"], ["mediumorchid", "#ba55d3"],
    ["mediumpurple", "#9370db"], ["mediumseagreen", "#3cb371"], ["mediumslateblue", "#7b68ee"],
    ["mediumspringgreen", "#00fa9a"], ["mediumturquoise", "#48d1cc"], ["mediumvioletred", "#c71585"],
    ["midnightblue", "#191970"], ["mintcream", "#f5fffa"], ["mistyrose", "#ffe4e1"],
    ["moccasin", "#ffe4b5"], ["navajowhite", "#ffdead"], ["navy", "#000080"],
    ["oldlace", "#fdf5e6"], ["olive", "#808000"], ["olivedrab", "#6b8e23"],
    ["orange", "#ffa500"], ["orangered", "#ff4500"], ["orchid", "#da70d6"],
    ["palegoldenrod", "#eee8aa"], ["palegreen", "#98fb98"], ["paleturquoise", "#afeeee"],
    ["palevioletred", "#db7093"], ["papayawhip", "#ffefd5"], ["peachpuff", "#ffdab9"],
    ["peru", "#cd853f"], ["pink", "#ffc0cb"], ["plum", "#dda0dd"],
    ["powderblue", "#b0e0e6"], ["purple", "#800080"], ["rebeccapurple", "#663399"],
    ["red", "#ff0000"], ["rosybrown", "#bc8f8f"], ["royalblue", "#4169e1"],
    ["saddlebrown", "#8b4513"], ["salmon", "#fa8072"], ["sandybrown", "#f4a460"],
    ["seagreen", "#2e8b57"], ["seashell", "#fff5ee"], ["sienna", "#a0522d"],
    ["silver", "#c0c0c0"], ["skyblue", "#87ceeb"], ["slateblue", "#6a5acd"],
    ["slategray", "#708090"], ["slategrey", "#708090"], ["snow", "#fffafa"],
    ["springgreen", "#00ff7f"], ["steelblue", "#4682b4"], ["tan", "#d2b48c"],
    ["teal", "#008080"], ["thistle", "#d8bfd8"], ["tomato", "#ff6347"],
    ["turquoise", "#40e0d0"], ["violet", "#ee82ee"], ["wheat", "#f5deb3"],
    ["white", "#ffffff"], ["whitesmoke", "#f5f5f5"], ["yellow", "#ffff00"],
    ["yellowgreen", "#9acd32"],
  ] as const).map(([name, hex]) => {
    const v = parseHexColor(hex);
    if (!v.ok) throw new Error(`bad named color ${name}`);
    return [name, v.value];
  }),
);
(NAMED_COLORS as Record<string, Color>)["transparent"] = { r: 0, g: 0, b: 0, a: 0 };

function clampChannel(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function clampAlpha(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function parseHexColor(token: string): ParseResult<Color> {
  const hex = token.slice(1);
  const expand = (s: string): string => s + s;
  if (hex.length === 3 || hex.length === 4) {
    const [r, g, b, a = "f"] = [...hex];
    return ok({
      r: parseInt(expand(r as string), 16),
      g: parseInt(expand(g as string), 16),
      b: parseInt(expand(b as string), 16),
      a: parseInt(expand(a), 16) / 255,
    });
  }
  if (hex.length === 6 || hex.length === 8) {
    const r = parseInt(hex.slice(0, 2), 16);
    const g = parseInt(hex.slice(2, 4), 16);
    const b = parseInt(hex.slice(4, 6), 16);
    const a = hex.length === 8 ? parseInt(hex.slice(6, 8), 16) / 255 : 1;
    return ok({ r, g, b, a });
  }
  return err(`invalid hex color "${token}"`);
}

function parseFunctionalColor(token: string): ParseResult<Color> {
  const match = /^rgba?\(([^)]*)\)$/.exec(token);
  if (match === null) {
    return err(`invalid color "${token}"`);
  }
  const parts = (match[1] ?? "")
    .split(/[\s,/]+/)
    .filter((p) => p.length > 0)
    .map(Number);
  if (parts.length < 3 || parts.length > 4 || parts.some((n) => !Number.isFinite(n))) {
    return err(`invalid rgb()/rgba() components in "${token}"`);
  }
  const [r, g, b, a = 1] = parts as [number, number, number, number?];
  return ok({
    r: clampChannel(r),
    g: clampChannel(g),
    b: clampChannel(b),
    a: clampAlpha(a),
  });
}

/**
 * Parse `input` as a `<color>`: a named color, a `#hex` (3/4/6/8 digit), or an
 * `rgb()/rgba()` function. Channels are clamped to 0..255 and alpha to 0..1.
 */
export function parseColor(input: string): ParseResult<Color> {
  const token = normalize(input).toLowerCase();
  if (token.length === 0) {
    return err("expected a <color>, got empty value");
  }
  if (Object.prototype.hasOwnProperty.call(NAMED_COLORS, token)) {
    return ok(NAMED_COLORS[token] as Color);
  }
  if (token.startsWith("#")) {
    return parseHexColor(token);
  }
  if (token.startsWith("rgb")) {
    return parseFunctionalColor(token);
  }
  return err(`unrecognized <color> "${input.trim()}"`);
}

export type CssColor = Color | "currentcolor" | ColorSchemeChoice;

export interface ColorSchemeChoice {
  readonly kind: "light-dark";
  readonly light: CssColor;
  readonly dark: CssColor;
}

export function parseCssColor(input: string): ParseResult<CssColor> {
  const value = input.trim();
  if (value.toLowerCase() === "currentcolor") return ok("currentcolor");
  if (!/^light-dark\(/i.test(value) || !value.endsWith(")")) return parseColor(value);
  const argumentsText = value.slice(11, -1);
  let separator = -1;
  let depth = 0;
  for (let i = 0; i < argumentsText.length; i += 1) {
    const character = argumentsText[i];
    if (character === "(") depth += 1;
    if (character === ")") depth -= 1;
    if (depth < 0) return err("unbalanced light-dark() value");
    if (character === "," && depth === 0) {
      if (separator !== -1) return err("light-dark() takes two colors");
      separator = i;
    }
  }
  if (depth !== 0 || separator === -1) return err("light-dark() takes two colors");
  const light = parseCssColor(argumentsText.slice(0, separator));
  const dark = parseCssColor(argumentsText.slice(separator + 1));
  if (!light.ok) return light;
  if (!dark.ok) return dark;
  return ok({ kind: "light-dark", light: light.value, dark: dark.value });
}

export function usedColorScheme(value: string, preferred: "light" | "dark"): "light" | "dark" {
  const schemes = value.toLowerCase().split(/\s+/u);
  if (schemes.includes(preferred)) return preferred;
  return schemes.includes("dark") ? "dark" : "light";
}

export function selectCssColor(value: CssColor, scheme: "light" | "dark"): Color | "currentcolor" {
  while (value !== "currentcolor" && "kind" in value) value = value[scheme];
  return value;
}

export function serializeCssColor(value: CssColor): string {
  if (value === "currentcolor") return value;
  if ("kind" in value) return `light-dark(${serializeCssColor(value.light)}, ${serializeCssColor(value.dark)})`;
  const { r, g, b, a } = value;
  return a >= 1 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${a})`;
}
