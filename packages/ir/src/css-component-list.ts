import { readCssEscape } from "./css-string.js";

export function splitCssAtTopLevel(input: string, separator: string | RegExp): string[] {
  const parts: string[] = [];
  const len = input.length;
  let current = "";
  let depth = 0;
  let quote: string | null = null;

  for (let i = 0; i < len; i += 1) {
    const ch = input[i];
    if (ch === undefined) break;

    if (ch === "\\") {
      const end = readCssEscape(input, i + 1).end;
      current += input.slice(i, end);
      i = end - 1;
      continue;
    }
    if (quote !== null) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      depth += 1;
      current += ch;
      continue;
    }
    if (ch === ")" || ch === "]" || ch === "}") {
      if (depth > 0) depth -= 1;
      current += ch;
      continue;
    }
    if (depth === 0 && (typeof separator === "string" ? ch === separator : separator.test(ch))) {
      parts.push(current);
      current = "";
      continue;
    }
    current += ch;
  }

  parts.push(current);
  return parts;
}
