/**
 * glsl.ts — a real GLSL ES 1.00 front-end: lexer → recursive-descent parser →
 * typed AST consumed by {@link ./interp.ts}.
 *
 * Honest scope: the shading-language SUBSET real pages use — a preprocessor
 * (`#define` object/function-like macros with recursive expansion, `#undef`,
 * `#if`/`#ifdef`/`#ifndef`/`#elif`/`#else`/`#endif` with integer constant
 * expressions and `defined`), global `attribute`/`uniform`/`varying`/`const`
 * declarations, user `struct` definitions (constructors, fields, params,
 * struct uniforms), function definitions, `main()`, declarations/assignments
 * (`=` `+=` `-=` `*=` `/=` and swizzle l-values), `if/else`, `for`, `while`,
 * `do/while`, `return`, `discard`, `break`/`continue`, the full expression
 * grammar (ternary, short-circuit `&&`/`||`, swizzles, indexing, constructors
 * `vec4(...)`, calls), and `precision` statements (parsed, semantically
 * ignored — everything runs fp64). NOT implemented: `#include`/token pasting/
 * variadic macros, arrays beyond `type name[N]` declarations for uniforms,
 * function-overload resolution, full static type checking, and `#version`/
 * `#extension` semantics.
 *
 * Compile diagnostics are real: parse/semantic errors land in `infoLog` with
 * 1-based line numbers, so `getShaderInfoLog` reports like a real driver.
 */

// ---------------------------------------------------------------------------
// Lexer
// ---------------------------------------------------------------------------

export interface Token {
  readonly kind: "ident" | "num" | "punct" | "eof";
  readonly text: string;
  readonly line: number;
}

const KEYWORDS = new Set([
  "attribute", "uniform", "varying", "const", "precision", "highp", "mediump",
  "lowp", "invariant", "struct", "if", "else", "for", "while", "do", "return",
  "discard", "break", "continue", "void", "bool", "int", "float", "vec2",
  "vec3", "vec4", "bvec2", "bvec3", "bvec4", "ivec2", "ivec3", "ivec4",
  "mat2", "mat3", "mat4", "sampler2D", "samplerCube", "in", "out", "inout",
  "true", "false",
]);

// ---------------------------------------------------------------------------
// Preprocessor — object/function macros + conditional compilation
// ---------------------------------------------------------------------------

interface MacroDef {
  /** `null` for object-like macros. */
  readonly params: readonly string[] | null;
  readonly body: string;
}

/** Expand object/function-like macros (recursive, depth-capped). */
function expandMacros(text: string, macros: ReadonlyMap<string, MacroDef>, depth = 0): string {
  if (depth > 32) return text;
  let out = "";
  let i = 0;
  while (i < text.length) {
    const c = text[i] as string;
    if (!/[A-Za-z_]/u.test(c)) {
      out += c;
      i += 1;
      continue;
    }
    let j = i + 1;
    while (j < text.length && /[A-Za-z0-9_]/u.test(text[j] as string)) j += 1;
    const name = text.slice(i, j);
    const macro = macros.get(name);
    if (macro === undefined) {
      out += name;
      i = j;
      continue;
    }
    if (macro.params === null) {
      out += expandMacros(macro.body, macros, depth + 1);
      i = j;
      continue;
    }
    // Function-like macro: only expands when immediately invoked.
    let k = j;
    while (k < text.length && /\s/u.test(text[k] as string)) k += 1;
    if (text[k] !== "(") {
      out += name;
      i = j;
      continue;
    }
    const args: string[] = [];
    let cur = "";
    let paren = 0;
    let closed = false;
    for (k += 1; k < text.length; k += 1) {
      const ch = text[k] as string;
      if (ch === "(") {
        paren += 1;
        cur += ch;
      } else if (ch === ")") {
        if (paren === 0) {
          args.push(cur);
          closed = true;
          break;
        }
        paren -= 1;
        cur += ch;
      } else if (ch === "," && paren === 0) {
        args.push(cur);
        cur = "";
      } else {
        cur += ch;
      }
    }
    if (!closed) {
      out += name;
      i = j;
      continue;
    }
    const actual = args.length === 1 && (args[0] as string).trim() === ""
      ? []
      : args.map((a) => a.trim());
    if (actual.length !== macro.params.length) {
      out += name;
      i = j;
      continue;
    }
    let body = macro.body;
    macro.params.forEach((p, idx) => {
      body = body.replace(new RegExp(`\\b${p}\\b`, "gu"), actual[idx] ?? "");
    });
    out += expandMacros(body, macros, depth + 1);
    i = k + 1;
  }
  return out;
}

const PREPROC_BINARY_PREC: Record<string, number> = {
  "||": 1,
  "&&": 2,
  "|": 3,
  "^": 4,
  "&": 5,
  "==": 6,
  "!=": 6,
  "<": 7,
  "<=": 7,
  ">": 7,
  ">=": 7,
  "<<": 8,
  ">>": 8,
  "+": 9,
  "-": 9,
  "*": 10,
  "/": 10,
  "%": 10,
};

/** Evaluate a `#if` expression (integer arithmetic + `defined`). */
function evalPreprocessorExpr(expr: string, macros: ReadonlyMap<string, MacroDef>): boolean {
  let text = expr
    .replace(/\bdefined\s*\(\s*([A-Za-z_][A-Za-z0-9_]*)\s*\)/gu, (_m, n: string) =>
      macros.has(n) ? "1" : "0",
    )
    .replace(/\bdefined\s+([A-Za-z_][A-Za-z0-9_]*)/gu, (_m, n: string) =>
      macros.has(n) ? "1" : "0",
    );
  text = expandMacros(text, macros);
  text = text.replace(/[A-Za-z_][A-Za-z0-9_]*/gu, "0");
  const tokens =
    text.match(/\d+(?:\.\d+)?|&&|\|\||==|!=|<=|>=|<<|>>|[()!~+\-*/%<>&|^]/gu) ?? [];
  let pos = 0;
  const peek = (): string | undefined => tokens[pos];
  const parseUnary = (): number => {
    const t = peek();
    if (t === "(") {
      pos += 1;
      const v = parseExpr(0);
      if (peek() === ")") pos += 1;
      return v;
    }
    if (t === "!") {
      pos += 1;
      return parseUnary() === 0 ? 1 : 0;
    }
    if (t === "~") {
      pos += 1;
      return ~parseUnary();
    }
    if (t === "-") {
      pos += 1;
      return -parseUnary();
    }
    if (t === "+") {
      pos += 1;
      return parseUnary();
    }
    pos += 1;
    return t === undefined ? 0 : Number(t) || 0;
  };
  const parseExpr = (minPrec: number): number => {
    let lhs = parseUnary();
    for (;;) {
      const op = peek();
      const prec = op === undefined ? undefined : PREPROC_BINARY_PREC[op];
      if (op === undefined || prec === undefined || prec < minPrec) break;
      pos += 1;
      const rhs = parseExpr(prec + 1);
      switch (op) {
        case "||": lhs = lhs !== 0 || rhs !== 0 ? 1 : 0; break;
        case "&&": lhs = lhs !== 0 && rhs !== 0 ? 1 : 0; break;
        case "|": lhs |= rhs; break;
        case "^": lhs ^= rhs; break;
        case "&": lhs &= rhs; break;
        case "==": lhs = lhs === rhs ? 1 : 0; break;
        case "!=": lhs = lhs !== rhs ? 1 : 0; break;
        case "<": lhs = lhs < rhs ? 1 : 0; break;
        case "<=": lhs = lhs <= rhs ? 1 : 0; break;
        case ">": lhs = lhs > rhs ? 1 : 0; break;
        case ">=": lhs = lhs >= rhs ? 1 : 0; break;
        case "<<": lhs <<= rhs; break;
        case ">>": lhs >>= rhs; break;
        case "+": lhs += rhs; break;
        case "-": lhs -= rhs; break;
        case "*": lhs *= rhs; break;
        case "/": lhs = rhs === 0 ? 0 : Math.trunc(lhs / rhs); break;
        case "%": lhs = rhs === 0 ? 0 : lhs % rhs; break;
      }
    }
    return lhs;
  };
  return parseExpr(0) !== 0;
}

/**
 * Strip/interpret preprocessor directives, preserving one output line per
 * physical input line (so parser line numbers stay honest). Macro
 * continuation lines collapse into the first line with blank placeholders.
 */
export function preprocess(src: string): string {
  const macros = new Map<string, MacroDef>();
  interface Cond {
    readonly parentActive: boolean;
    active: boolean;
    taken: boolean;
  }
  const cond: Cond[] = [];
  const active = (): boolean => cond.every((c) => c.active);
  const outerActive = (): boolean => cond.slice(0, -1).every((c) => c.active);
  const lines = src.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    let line = lines[i] as string;
    let consumed = 0;
    while (/\\[ \t]*$/u.test(line) && i + 1 < lines.length) {
      line = line.replace(/\\[ \t]*$/u, " ");
      i += 1;
      consumed += 1;
      line += lines[i] as string;
    }
    const dir = /^\s*#\s*([A-Za-z_][A-Za-z0-9_]*)(.*)$/u.exec(line);
    if (dir !== null) {
      const name = dir[1] as string;
      const rest = (dir[2] ?? "").trim();
      switch (name) {
        case "define": {
          if (active()) {
            const dm = /^([A-Za-z_][A-Za-z0-9_]*)/u.exec(rest);
            if (dm !== null) {
              const macroName = dm[1] as string;
              let idx = macroName.length;
              let params: string[] | null = null;
              if (rest[idx] === "(") {
                const close = rest.indexOf(")", idx + 1);
                if (close > idx) {
                  params = rest
                    .slice(idx + 1, close)
                    .split(",")
                    .map((s) => s.trim())
                    .filter((s) => s !== "");
                  idx = close + 1;
                }
              }
              macros.set(macroName, { params, body: rest.slice(idx).trim() });
            }
          }
          break;
        }
        case "undef":
          if (active()) macros.delete(rest.split(/\s+/u)[0] ?? "");
          break;
        case "ifdef":
        case "ifndef": {
          const parent = active();
          const defined = macros.has(rest.split(/\s+/u)[0] ?? "");
          const on = parent && (name === "ifdef" ? defined : !defined);
          cond.push({ parentActive: parent, active: on, taken: on });
          break;
        }
        case "if": {
          const parent = active();
          const on = parent && evalPreprocessorExpr(rest, macros);
          cond.push({ parentActive: parent, active: on, taken: on });
          break;
        }
        case "elif": {
          const top = cond[cond.length - 1];
          if (top !== undefined) {
            if (!top.parentActive || top.taken || !outerActive()) {
              top.active = false;
            } else {
              const on = evalPreprocessorExpr(rest, macros);
              top.active = on;
              top.taken = on;
            }
          }
          break;
        }
        case "else": {
          const top = cond[cond.length - 1];
          if (top !== undefined) {
            top.active = top.parentActive && outerActive() && !top.taken;
            top.taken = true;
          }
          break;
        }
        case "endif":
          cond.pop();
          break;
        // #version / #extension / #pragma / #line / #error are ignored —
        // the language subset is fixed at GLSL ES 1.00.
        default:
          break;
      }
      out.push("");
      for (let k = 0; k < consumed; k += 1) out.push("");
      continue;
    }
    out.push(active() ? expandMacros(line, macros) : "");
    for (let k = 0; k < consumed; k += 1) out.push("");
  }
  return out.join("\n");
}

export function tokenize(source: string): Token[] {
  const src = preprocess(source);
  const out: Token[] = [];
  let i = 0;
  let line = 1;
  const push = (kind: Token["kind"], text: string): void => {
    out.push({ kind, text, line });
  };
  while (i < src.length) {
    const c = src[i] as string;
    if (c === "\n") {
      line += 1;
      i += 1;
      continue;
    }
    if (c === " " || c === "\t" || c === "\r") {
      i += 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "/") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && src[i + 1] === "*") {
      i += 2;
      while (i < src.length && !(src[i] === "*" && src[i + 1] === "/")) {
        if (src[i] === "\n") line += 1;
        i += 1;
      }
      i += 2;
      continue;
    }
    // Preprocessor directives are stripped (no macro expansion — documented).
    if (c === "#") {
      while (i < src.length && src[i] !== "\n") i += 1;
      continue;
    }
    if (/[0-9.]/.test(c)) {
      const m = /^(?:[0-9]+\.[0-9]*|[0-9]*\.[0-9]+|[0-9]+)(?:[eE][+-]?[0-9]+)?[fF]?/u.exec(src.slice(i));
      if (m !== null && m[0].length > 0) {
        push("num", m[0]);
        i += m[0].length;
        continue;
      }
    }
    if (/[A-Za-z_]/.test(c)) {
      const m = /^[A-Za-z_][A-Za-z0-9_]*/u.exec(src.slice(i)) as RegExpExecArray;
      push("ident", m[0]);
      i += m[0].length;
      continue;
    }
    const three = src.slice(i, i + 3);
    const two = src.slice(i, i + 2);
    if (["<<=", ">>="].includes(three)) {
      push("punct", three);
      i += 3;
      continue;
    }
    if (["++", "--", "+=", "-=", "*=", "/=", "%=", "==", "!=", "<=", ">=", "&&", "||", "^^", "<<", ">>", "&=", "|=", "^="].includes(two)) {
      push("punct", two);
      i += 2;
      continue;
    }
    push("punct", c);
    i += 1;
  }
  out.push({ kind: "eof", text: "", line });
  return out;
}

// ---------------------------------------------------------------------------
// AST
// ---------------------------------------------------------------------------

/** Built-in scalar/vector/matrix/sampler types. */
export type GLSLScalarType =
  | "void" | "bool" | "int" | "float"
  | "vec2" | "vec3" | "vec4"
  | "bvec2" | "bvec3" | "bvec4"
  | "ivec2" | "ivec3" | "ivec4"
  | "mat2" | "mat3" | "mat4"
  | "sampler2D" | "samplerCube";

/** Any declared type name: a built-in ({@link GLSLScalarType}) or a struct. */
export type GLSLType = string;

export interface GLSLStructField {
  readonly type: GLSLType;
  readonly name: string;
}

export interface GLSLStructDef {
  readonly name: string;
  readonly fields: readonly GLSLStructField[];
}

export interface GLSLDecl {
  readonly kind: "decl";
  readonly type: GLSLType;
  readonly name: string;
  readonly arraySize: number | null;
  readonly init: GLSLExpr | null;
  /** Storage class — "" for locals, or attribute/uniform/varying/const. */
  readonly qualifier: "" | "attribute" | "uniform" | "varying" | "const";
  readonly line: number;
}

export type GLSLStmt =
  | GLSLDecl
  | { readonly kind: "expr"; readonly expr: GLSLExpr }
  | { readonly kind: "if"; readonly cond: GLSLExpr; readonly then: GLSLStmt[]; readonly else: GLSLStmt[] | null }
  | {
      readonly kind: "for";
      readonly init: GLSLStmt | null;
      readonly cond: GLSLExpr | null;
      readonly step: GLSLExpr | null;
      readonly body: GLSLStmt[];
    }
  | { readonly kind: "while"; readonly cond: GLSLExpr; readonly body: GLSLStmt[] }
  | { readonly kind: "do"; readonly body: GLSLStmt[]; readonly cond: GLSLExpr }
  | { readonly kind: "return"; readonly value: GLSLExpr | null }
  | { readonly kind: "discard" }
  | { readonly kind: "break" }
  | { readonly kind: "continue" };

export type GLSLExpr =
  | { readonly kind: "num"; readonly value: number; readonly isInt: boolean }
  | { readonly kind: "bool"; readonly value: boolean }
  | { readonly kind: "ident"; readonly name: string; readonly line: number }
  | {
      readonly kind: "call";
      readonly callee: string;
      readonly args: readonly GLSLExpr[];
      readonly line: number;
    }
  | { readonly kind: "member"; readonly obj: GLSLExpr; readonly swizzle: string; readonly line: number }
  | { readonly kind: "index"; readonly obj: GLSLExpr; readonly index: GLSLExpr; readonly line: number }
  | { readonly kind: "unary"; readonly op: string; readonly operand: GLSLExpr }
  | { readonly kind: "postfix"; readonly op: "++" | "--"; readonly operand: GLSLExpr }
  | { readonly kind: "binary"; readonly op: string; readonly l: GLSLExpr; readonly r: GLSLExpr; readonly line: number }
  | { readonly kind: "cond"; readonly c: GLSLExpr; readonly t: GLSLExpr; readonly f: GLSLExpr }
  | { readonly kind: "assign"; readonly op: string; readonly target: GLSLExpr; readonly value: GLSLExpr; readonly line: number };

export interface GLSLFunction {
  readonly returnType: GLSLType;
  readonly name: string;
  readonly params: readonly { readonly dir: "in" | "out" | "inout"; readonly type: GLSLType; readonly name: string }[];
  readonly body: readonly GLSLStmt[];
  readonly line: number;
}

export type GLSLGlobal = GLSLDecl;

export interface GLSLProgram {
  readonly globals: readonly GLSLGlobal[];
  readonly functions: readonly GLSLFunction[];
  readonly structs: readonly GLSLStructDef[];
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

export class GLSLParseError extends Error {
  readonly line: number;
  constructor(msg: string, line: number) {
    super(`GLSL ${line}: ${msg}`);
    this.line = line;
  }
}

const TYPE_NAMES = new Set<GLSLScalarType>([
  "void", "bool", "int", "float", "vec2", "vec3", "vec4",
  "bvec2", "bvec3", "bvec4", "ivec2", "ivec3", "ivec4",
  "mat2", "mat3", "mat4", "sampler2D", "samplerCube",
]);

class Parser {
  #toks: readonly Token[];
  #i = 0;
  readonly #structs = new Map<string, GLSLStructDef>();
  constructor(src: string) {
    this.#toks = tokenize(src);
  }

  #isTypeName(name: string): boolean {
    return TYPE_NAMES.has(name as GLSLScalarType) || this.#structs.has(name);
  }

  #expectTypeName(): Token {
    const t = this.#peek();
    if (t.kind !== "ident" || !this.#isTypeName(t.text)) {
      throw new GLSLParseError(`expected a type name, got '${t.text === "" ? "EOF" : t.text}'`, t.line);
    }
    return this.#next();
  }

  #peek(): Token {
    return this.#toks[this.#i] as Token;
  }

  #next(): Token {
    return this.#toks[this.#i++] as Token;
  }

  #isPunct(p: string): boolean {
    const t = this.#peek();
    return t.kind === "punct" && t.text === p;
  }

  #expectPunct(p: string): Token {
    const t = this.#peek();
    if (t.kind !== "punct" || t.text !== p) {
      throw new GLSLParseError(`expected '${p}', got '${t.text === "" ? "EOF" : t.text}'`, t.line);
    }
    return this.#next();
  }

  #expectIdent(): Token {
    const t = this.#peek();
    if (t.kind !== "ident" || KEYWORDS.has(t.text) && !TYPE_NAMES.has(t.text as GLSLScalarType)) {
      throw new GLSLParseError(`expected identifier, got '${t.text}'`, t.line);
    }
    return this.#next();
  }

  parse(): GLSLProgram {
    const globals: GLSLGlobal[] = [];
    const functions: GLSLFunction[] = [];
    for (;;) {
      const t = this.#peek();
      if (t.kind === "eof") break;
      // precision statement — parsed and ignored (everything is fp64). The
      // precision word itself is a keyword (lowp/mediump/highp), so read raw
      // idents rather than #expectIdent.
      if (t.text === "precision") {
        this.#next();
        for (let n = 0; n < 2; n += 1) {
          const w = this.#next();
          if (w.kind !== "ident") {
            throw new GLSLParseError(`precision: expected a word, got '${w.text}'`, w.line);
          }
        }
        this.#expectPunct(";");
        continue;
      }
      if (t.text === "invariant") {
        this.#next(); // `invariant varying vec4 v;` — qualifier ignored.
        continue;
      }
      if (t.text === "struct") {
        globals.push(...this.#structDecl());
        continue;
      }
      let qualifier: GLSLGlobal["qualifier"] = "";
      if (t.text === "const") {
        this.#next();
        qualifier = "const";
      } else if (t.text === "attribute" || t.text === "uniform" || t.text === "varying") {
        qualifier = this.#next().text as GLSLGlobal["qualifier"];
      }
      // `const float X = 1.0;` — const + base/struct type.
      const typeTok = this.#expectTypeName();
      const type = typeTok.text;
      const nameTok = this.#expectIdent();
      // function definition?
      if (this.#isPunct("(")) {
        if (qualifier !== "") {
          throw new GLSLParseError("function cannot have a storage qualifier", nameTok.line);
        }
        functions.push(this.#function(type, nameTok));
        continue;
      }
      // Variable declaration (possibly comma-separated).
      const decl = this.#declarator(qualifier, type, nameTok);
      globals.push(decl);
      while (this.#isPunct(",")) {
        this.#next();
        const nTok = this.#expectIdent();
        globals.push(this.#declarator(qualifier, type, nTok));
      }
      this.#expectPunct(";");
    }
    return { globals, functions, structs: [...this.#structs.values()] };
  }

  /** `struct Name { type field; … };` (plus optional trailing declarators). */
  #structDecl(): GLSLGlobal[] {
    this.#next(); // struct
    const nameTok = this.#expectIdent();
    if (this.#structs.has(nameTok.text)) {
      throw new GLSLParseError(`redefinition of struct '${nameTok.text}'`, nameTok.line);
    }
    this.#expectPunct("{");
    const fields: GLSLStructField[] = [];
    while (!this.#isPunct("}")) {
      if (this.#peek().kind === "eof") {
        throw new GLSLParseError("unterminated struct", this.#peek().line);
      }
      const ft = this.#expectTypeName();
      const fn = this.#expectIdent();
      this.#expectPunct(";");
      fields.push({ type: ft.text, name: fn.text });
    }
    this.#expectPunct("}");
    this.#structs.set(nameTok.text, { name: nameTok.text, fields });
    const out: GLSLGlobal[] = [];
    if (!this.#isPunct(";")) {
      out.push(this.#declarator("", nameTok.text, this.#expectIdent()));
      while (this.#isPunct(",")) {
        this.#next();
        out.push(this.#declarator("", nameTok.text, this.#expectIdent()));
      }
    }
    this.#expectPunct(";");
    return out;
  }

  /** Parse one declarator: `name`, `name[N]`, `name = expr`, `name[N] = expr`. */
  #declarator(qualifier: GLSLGlobal["qualifier"], type: GLSLType, nameTok: Token): GLSLGlobal {
    let arraySize: number | null = null;
    let init: GLSLExpr | null = null;
    if (this.#isPunct("[")) {
      this.#next();
      const sz = this.#expr();
      this.#expectPunct("]");
      if (sz.kind !== "num" || !Number.isInteger(sz.value)) {
        throw new GLSLParseError("array size must be a constant integer", nameTok.line);
      }
      arraySize = sz.value;
    }
    if (this.#isPunct("=")) {
      this.#next();
      init = this.#expr();
    }
    return { kind: "decl", qualifier, type, name: nameTok.text, arraySize, init, line: nameTok.line };
  }

  #function(ret: GLSLType, nameTok: Token): GLSLFunction {
    this.#expectPunct("(");
    const params: GLSLFunction["params"][number][] = [];
    if (!this.#isPunct(")")) {
      for (;;) {
        let dir: "in" | "out" | "inout" = "in";
        const t = this.#peek();
        if (t.text === "in" || t.text === "out" || t.text === "inout") {
          dir = this.#next().text as typeof dir;
        }
        const pt = this.#expectTypeName();
        const pn = this.#expectIdent();
        // array param suffix `float v[4]` — treat as unindexed (documented).
        if (this.#isPunct("[")) {
          this.#next();
          this.#expectPunct("]");
        }
        params.push({ dir, type: pt.text, name: pn.text });
        if (!this.#isPunct(",")) break;
        this.#next();
      }
    }
    this.#expectPunct(")");
    this.#expectPunct("{");
    const body = this.#block();
    return { returnType: ret, name: nameTok.text, params, body, line: nameTok.line };
  }

  #block(): GLSLStmt[] {
    const out: GLSLStmt[] = [];
    while (!this.#isPunct("}")) {
      if (this.#peek().kind === "eof") {
        throw new GLSLParseError("unterminated block", this.#peek().line);
      }
      const st = this.#stmt();
      out.push(st);
      // `float a, b = 1.0, c[4];` desugars to one decl per statement — the
      // parser queues the tail declarators on a side channel.
      const extra = this.takePendingDecls();
      if (extra !== null) {
        for (const d of extra) out.push(d);
      }
    }
    this.#expectPunct("}");
    return out;
  }

  #stmt(): GLSLStmt {
    const t = this.#peek();
    if (this.#isPunct("{")) {
      // A bare nested block — desugar to a statement list via a synthetic
      // `if (true)` so #block's pending-decl splice still applies.
      this.#next();
      return { kind: "if", cond: { kind: "bool", value: true }, then: this.#block(), else: null };
    }
    if (t.text === "if") {
      this.#next();
      this.#expectPunct("(");
      const cond = this.#expr();
      this.#expectPunct(")");
      const then = this.#stmtOrBlock();
      let els: GLSLStmt[] | null = null;
      if (this.#peek().text === "else") {
        this.#next();
        els = this.#stmtOrBlock();
      }
      return { kind: "if", cond, then, else: els };
    }
    if (t.text === "for") {
      this.#next();
      this.#expectPunct("(");
      const init = this.#isPunct(";") ? null : this.#declOrExprStmt();
      this.#expectPunct(";");
      const cond = this.#isPunct(";") ? null : this.#expr();
      this.#expectPunct(";");
      const step = this.#isPunct(")") ? null : this.#expr();
      this.#expectPunct(")");
      return { kind: "for", init, cond, step, body: this.#stmtOrBlock() };
    }
    if (t.text === "while") {
      this.#next();
      this.#expectPunct("(");
      const cond = this.#expr();
      this.#expectPunct(")");
      return { kind: "while", cond, body: this.#stmtOrBlock() };
    }
    if (t.text === "do") {
      this.#next();
      const body = this.#stmtOrBlock();
      const w = this.#next();
      if (w.text !== "while") throw new GLSLParseError("expected 'while' after do-body", w.line);
      this.#expectPunct("(");
      const cond = this.#expr();
      this.#expectPunct(")");
      this.#expectPunct(";");
      return { kind: "do", body, cond };
    }
    if (t.text === "return") {
      this.#next();
      const value = this.#isPunct(";") ? null : this.#expr();
      this.#expectPunct(";");
      return { kind: "return", value };
    }
    if (t.text === "discard") {
      this.#next();
      this.#expectPunct(";");
      return { kind: "discard" };
    }
    if (t.text === "break") {
      this.#next();
      this.#expectPunct(";");
      return { kind: "break" };
    }
    if (t.text === "continue") {
      this.#next();
      this.#expectPunct(";");
      return { kind: "continue" };
    }
    // declaration or expression statement
    const stmt = this.#declOrExprStmt();
    this.#expectPunct(";");
    return stmt;
  }

  #stmtOrBlock(): GLSLStmt[] {
    if (this.#isPunct("{")) {
      this.#next();
      return this.#block();
    }
    return [this.#stmt()];
  }

  #declOrExprStmt(): GLSLStmt {
    const t = this.#peek();
    if (t.text === "const" || this.#isTypeName(t.text)) {
      let qualifier: GLSLDecl["qualifier"] = "";
      if (t.text === "const") {
        this.#next();
        qualifier = "const";
      }
      const typeTok = this.#expectTypeName();
      const type = typeTok.text;
      const nameTok = this.#expectIdent();
      const decl = this.#declarator(qualifier, type, nameTok);
      // Multi-declarator `float a, b;` — emit as a synthetic comma chain is
      // overkill; wrap extra declarators as expr-less decls in sequence is not
      // representable in a single GLSLStmt, so support ONE decl per statement
      // when comma-separated by desugaring inside blocks (see #block guard).
      if (this.#isPunct(",")) {
        // Comma-separated declarators share the type+qualifier: `float a, b=1.0;`
        // desugars to sequential decls, queued for #block to splice in order.
        this.#pendingDecls = [decl];
        while (this.#isPunct(",")) {
          this.#next();
          const nTok = this.#expectIdent();
          this.#pendingDecls.push(this.#declarator(qualifier, type, nTok));
        }
      }
      return decl;
    }
    const e = this.#expr();
    return { kind: "expr", expr: e };
  }

  #pendingDecls: GLSLDecl[] | null = null;

  /** Consume declarators queued by a comma-separated declaration. */
  takePendingDecls(): GLSLDecl[] | null {
    const d = this.#pendingDecls;
    this.#pendingDecls = null;
    return d;
  }

  // ---- expression grammar (precedence climbing) ----

  #expr(): GLSLExpr {
    return this.#assign();
  }

  #assign(): GLSLExpr {
    const l = this.#cond();
    const t = this.#peek();
    if (t.kind === "punct" && ["=", "+=", "-=", "*=", "/=", "%="].includes(t.text)) {
      this.#next();
      const r = this.#assign();
      return { kind: "assign", op: t.text, target: l, value: r, line: t.line };
    }
    return l;
  }

  #cond(): GLSLExpr {
    const c = this.#binary(0);
    if (this.#isPunct("?")) {
      this.#next();
      const t = this.#expr();
      this.#expectPunct(":");
      const f = this.#cond();
      return { kind: "cond", c, t, f };
    }
    return c;
  }

  static readonly #PRECEDENCE: readonly (readonly string[])[] = [
    ["||"],
    ["^^"],
    ["&&"],
    ["|"],
    ["^"],
    ["&"],
    ["==", "!="],
    ["<", "<=", ">", ">="],
    ["<<", ">>"],
    ["+", "-"],
    ["*", "/", "%"],
  ];

  #binary(level: number): GLSLExpr {
    if (level >= Parser.#PRECEDENCE.length) return this.#unary();
    let l = this.#binary(level + 1);
    for (;;) {
      const t = this.#peek();
      if (t.kind !== "punct" || !Parser.#PRECEDENCE[level]!.includes(t.text)) break;
      this.#next();
      const r = this.#binary(level + 1);
      l = { kind: "binary", op: t.text, l, r, line: t.line };
    }
    return l;
  }

  #unary(): GLSLExpr {
    const t = this.#peek();
    if (t.kind === "punct" && ["-", "!", "~", "+", "++", "--"].includes(t.text)) {
      this.#next();
      return { kind: "unary", op: t.text, operand: this.#unary() };
    }
    return this.#postfix();
  }

  #postfix(): GLSLExpr {
    let e = this.#primary();
    for (;;) {
      const t = this.#peek();
      if (t.kind === "punct" && t.text === ".") {
        this.#next();
        const m = this.#expectIdent();
        e = { kind: "member", obj: e, swizzle: m.text, line: m.line };
        continue;
      }
      if (t.kind === "punct" && t.text === "[") {
        this.#next();
        const idx = this.#expr();
        this.#expectPunct("]");
        e = { kind: "index", obj: e, index: idx, line: t.line };
        continue;
      }
      if (t.kind === "punct" && (t.text === "++" || t.text === "--")) {
        this.#next();
        e = { kind: "postfix", op: t.text, operand: e };
        continue;
      }
      break;
    }
    return e;
  }

  #primary(): GLSLExpr {
    const t = this.#peek();
    if (t.kind === "num") {
      this.#next();
      const txt = t.text.replace(/f$/u, "");
      const isInt = !txt.includes(".") && !/[eE]/u.test(txt);
      return { kind: "num", value: Number(txt), isInt };
    }
    if (t.kind === "ident") {
      if (t.text === "true" || t.text === "false") {
        this.#next();
        return { kind: "bool", value: t.text === "true" };
      }
      this.#next();
      if (this.#isPunct("(")) {
        this.#next();
        const args: GLSLExpr[] = [];
        if (!this.#isPunct(")")) {
          for (;;) {
            args.push(this.#expr());
            if (!this.#isPunct(",")) break;
            this.#next();
          }
        }
        this.#expectPunct(")");
        return { kind: "call", callee: t.text, args, line: t.line };
      }
      return { kind: "ident", name: t.text, line: t.line };
    }
    if (this.#isPunct("(")) {
      this.#next();
      const e = this.#expr();
      this.#expectPunct(")");
      return e;
    }
    throw new GLSLParseError(`unexpected '${t.text === "" ? "EOF" : t.text}'`, t.line);
  }
}

export interface GLSLCompileResult {
  readonly ok: boolean;
  readonly program: GLSLProgram | null;
  readonly infoLog: string;
}

/** Compile a GLSL ES source string into a typed AST + diagnostics. */
export function compileGlsl(source: string): GLSLCompileResult {
  try {
    const program = new Parser(source).parse();
    const errors: string[] = [];
    // Semantic pass: global names unique; a `main` function exists; no
    // attribute in a fragment shader's place (caller enforces per-stage).
    const seen = new Set<string>();
    for (const g of program.globals) {
      if (seen.has(g.name)) {
        errors.push(`GLSL ${g.line}: redefinition of '${g.name}'`);
      }
      seen.add(g.name);
    }
    for (const f of program.functions) {
      if (seen.has(f.name)) {
        errors.push(`GLSL ${f.line}: '${f.name}' is both a variable and a function`);
      }
      seen.add(f.name);
    }
    if (!program.functions.some((f) => f.name === "main")) {
      errors.push("GLSL: no main() function");
    }
    if (errors.length > 0) {
      return { ok: false, program: null, infoLog: errors.join("\n") };
    }
    return { ok: true, program, infoLog: "" };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { ok: false, program: null, infoLog: msg };
  }
}
