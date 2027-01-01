import { readCssEscape, readCssString, serializeCssString } from "./css-string.js";

interface CssText {
  readonly text: string;
  readonly end: number;
}

const whitespace = /[ \t\n\r\f]/;
const nameCharacter = /[a-z0-9_\u0080-\uFFFF-]/i;
const lineBreak = /[\r\n\f]/;

function skipSpace(input: string, start: number): number {
  while (start < input.length && whitespace.test(input[start]!)) start += 1;
  return start;
}

function urlArgument(input: string, start: number): CssText | null {
  let index = skipSpace(input, start);
  if (input[index] === '"' || input[index] === "'") {
    const quoted = readCssString(input, index);
    if (quoted === null) return null;
    const close = skipSpace(input, quoted.end);
    return input[close] === ")" ? { text: quoted.text, end: close + 1 } : null;
  }
  let text = "";
  while (index < input.length) {
    const character = input[index]!;
    if (character === ")") return { text, end: index + 1 };
    if (whitespace.test(character)) {
      const close = skipSpace(input, index);
      return input[close] === ")" ? { text, end: close + 1 } : null;
    }
    const code = character.charCodeAt(0);
    if (character === '"' || character === "'" || character === "(" || code < 0x20 || code === 0x7f) return null;
    if (character === "\\") {
      if (input[index + 1] === undefined || lineBreak.test(input[index + 1]!)) return null;
      const escaped = readCssEscape(input, index + 1);
      text += escaped.text;
      index = escaped.end;
    } else {
      text += character;
      index += 1;
    }
  }
  return null;
}

function readName(input: string, start: number): CssText {
  let index = start;
  let text = "";
  while (index < input.length) {
    const character = input[index]!;
    if (character === "\\") {
      const escaped = readCssEscape(input, index + 1);
      text += escaped.text;
      index = escaped.end;
    } else if (nameCharacter.test(character)) {
      text += character;
      index += 1;
    } else {
      break;
    }
  }
  return { text, end: index };
}

export function readCssUrl(input: string, start: number): CssText | null {
  const name = readName(input, start);
  return name.text.toLowerCase() === "url" && input[name.end] === "("
    ? urlArgument(input, name.end + 1) : null;
}

function visitCssUrls(
  input: string,
  visit: (source: CssText, start: number) => boolean,
  visitResolution?: (resolution: CssText, start: number) => void,
): void {
  const functions: Array<{ readonly imageSet: boolean; first: boolean }> = [];
  for (let index = 0; index < input.length;) {
    const character = input[index]!;
    if (whitespace.test(character)) {
      index += 1;
      continue;
    }
    if (input.startsWith("/*", index)) {
      const end = input.indexOf("*/", index + 2);
      if (end === -1) return;
      index = end + 2;
      continue;
    }
    const current = functions.at(-1);
    if (visitResolution !== undefined && current?.imageSet === true && !current.first &&
        /[+\-.0-9]/.test(character)) {
      const resolution = /^[+-]?(?:\d*\.\d+|\d+)(?:e[+-]?\d+)?x(?![a-z\d_\\-])/i.exec(input.slice(index))?.[0];
      if (resolution !== undefined) {
        const end = index + resolution.length;
        visitResolution({ text: resolution.slice(0, -1) + "dppx", end }, index);
        index = end;
        continue;
      }
    }
    if (character === '"' || character === "'") {
      const quoted = readCssString(input, index);
      if (quoted === null) return;
      if (current?.imageSet === true && current.first && !visit(quoted, index)) return;
      if (current !== undefined) current.first = false;
      index = quoted.end;
      continue;
    }
    if (nameCharacter.test(character) || character === "\\") {
      const name = readName(input, index);
      if (current !== undefined) current.first = false;
      if (input[name.end] !== "(") {
        index = name.end;
        continue;
      }
      const lower = name.text.toLowerCase();
      if (lower === "url") {
        const source = urlArgument(input, name.end + 1);
        if (source === null || !visit(source, index)) return;
        index = source.end;
      } else {
        functions.push({ imageSet: lower === "image-set" || lower === "-webkit-image-set", first: true });
        index = name.end + 1;
      }
      continue;
    }
    if (character === "(") functions.push({ imageSet: false, first: false });
    else if (character === ")") functions.pop();
    else if (current !== undefined) current.first = character === ",";
    index += 1;
  }
}

export function resolveCssUrls(value: string, base: string | undefined): string {
  if (base === undefined || !/(?:url\(|image-set\(|\\)/i.test(value)) return value;
  let output = "";
  let cursor = 0;
  const replace = (source: CssText, start: number): void => {
    output += value.slice(cursor, start) + source.text;
    cursor = source.end;
  };
  visitCssUrls(value, (source, start) => {
    const text = source.text;
    const resolved = text !== "" && !text.startsWith("#") && URL.canParse(text, base)
      ? new URL(text, base).href : text;
    replace({ text: "url(" + serializeCssString(resolved) + ")", end: source.end }, start);
    return true;
  }, replace);
  return cursor === 0 ? value : output + value.slice(cursor);
}

export function firstCssUrl(value: string): string | null {
  let url: string | null = null;
  visitCssUrls(value, (source) => {
    url = source.text;
    return false;
  });
  return url;
}
