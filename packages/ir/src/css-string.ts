const CSS_WHITESPACE = /[\t\n\r\f ]/;
const CSS_NEWLINE = /[\n\r\f]/;
const HEX_ESCAPE = /^[\da-f]{1,6}/i;

export function readCssEscape(source: string, start: number): { readonly text: string; readonly end: number } {
  const next = source[start];
  if (next === undefined) return { text: "\uFFFD", end: start };
  if (CSS_NEWLINE.test(next)) {
    return { text: "", end: start + (next === "\r" && source[start + 1] === "\n" ? 2 : 1) };
  }
  const hex = HEX_ESCAPE.exec(source.slice(start, start + 6))?.[0];
  if (hex === undefined) return { text: next === "\0" ? "\uFFFD" : next, end: start + 1 };
  const codePoint = Number.parseInt(hex, 16);
  const text = codePoint === 0 || codePoint > 0x10FFFF || (codePoint >= 0xD800 && codePoint <= 0xDFFF)
    ? "\uFFFD" : String.fromCodePoint(codePoint);
  let end = start + hex.length;
  const separator = source[end];
  if (separator !== undefined && CSS_WHITESPACE.test(separator)) {
    end += separator === "\r" && source[end + 1] === "\n" ? 2 : 1;
  }
  return { text, end };
}

function cssNameStart(char: string | undefined): boolean {
  return char !== undefined && (/^[a-z_]/i.test(char) || char.charCodeAt(0) >= 0x80);
}

function cssValidEscape(source: string, start: number): boolean {
  return source[start] === "\\" && !CSS_NEWLINE.test(source[start + 1] ?? "");
}

export function readCssIdentifier(
  source: string,
  start: number,
): { readonly text: string; readonly end: number } | null {
  const initial = source[start];
  const nameStart = initial === "-" ? start + 1 : start;
  if (!cssNameStart(source[nameStart]) && !cssValidEscape(source, nameStart) &&
      !(initial === "-" && source[nameStart] === "-")) return null;
  let text = "";
  let end = start;
  while (end < source.length) {
    const char = source[end]!;
    if (cssNameStart(char) || char === "-" || (char >= "0" && char <= "9")) {
      text += char;
      end += 1;
    } else if (cssValidEscape(source, end)) {
      const escaped = readCssEscape(source, end + 1);
      text += escaped.text;
      end = escaped.end;
    } else {
      break;
    }
  }
  return { text, end };
}

export function readCssString(
  source: string,
  start: number,
): { readonly text: string; readonly end: number } | null {
  const quote = source[start];
  if (quote !== '"' && quote !== "'") return null;
  let text = "";
  let cursor = start + 1;
  while (cursor < source.length) {
    const char = source[cursor++]!;
    if (char === quote) return { text, end: cursor };
    if (CSS_NEWLINE.test(char)) return null;
    if (char !== "\\") {
      text += char === "\0" ? "\uFFFD" : char;
      continue;
    }
    if (cursor === source.length) break;
    const escaped = readCssEscape(source, cursor);
    text += escaped.text;
    cursor = escaped.end;
  }
  return { text, end: cursor };
}

export function serializeCssString(text: string): string {
  let result = '"';
  for (const char of text) {
    const codePoint = char.codePointAt(0)!;
    if (codePoint <= 0x1F || codePoint === 0x7F) result += `\\${codePoint.toString(16)} `;
    else result += char === '"' || char === "\\" ? `\\${char}` : char;
  }
  return result + '"';
}
