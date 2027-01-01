import { isAscii } from "node:buffer";
import { MIMEType } from "node:util";

export interface DocumentEncodingOptions {
  readonly contentType?: string | undefined;
  readonly fallback?: "UTF-8" | "windows-1252";
  readonly inherited?: string;
}

const asciiPrefixDecoder = new TextDecoder("iso-8859-1");
const utf8Decoder = new TextDecoder();
const strictUtf8Decoder = new TextDecoder("utf-8", { fatal: true });
const windows1252HighBytes = "€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ";

function encodingForLabel(label: string | undefined): string | undefined {
  if (label === undefined) return undefined;
  const normalized = label.replace(/^[\t\n\f\r ]+|[\t\n\f\r ]+$/g, "").toLowerCase();
  if (normalized === "x-user-defined") return normalized;
  if (/^(?:replacement|csiso2022kr|hz-gb-2312|iso-2022-cn(?:-ext)?|iso-2022-kr)$/.test(normalized)) return "replacement";
  try {
    const name = new TextDecoder(normalized).encoding;
    if (name === "shift_jis") return "Shift_JIS";
    if (name === "big5") return "Big5";
    if (name === "gb18030" || name === "macintosh" || name.startsWith("windows-") || name.startsWith("x-")) return name;
    return name.toUpperCase();
  } catch {
    return undefined;
  }
}

function transportEncoding(contentType: string | undefined): string | undefined {
  if (contentType === undefined) return undefined;
  try {
    return encodingForLabel(new MIMEType(contentType).params.get("charset") ?? undefined);
  } catch {
    return undefined;
  }
}

function byteOrderMark(source: Uint8Array): string | undefined {
  if (source[0] === 0xef && source[1] === 0xbb && source[2] === 0xbf) return "UTF-8";
  if (source[0] === 0xff && source[1] === 0xfe) return "UTF-16LE";
  if (source[0] === 0xfe && source[1] === 0xff) return "UTF-16BE";
  return undefined;
}

function utf16XmlSignature(source: Uint8Array): string | undefined {
  if (source[0] === 0x3c && source[1] === 0 && source[2] === 0x3f && source[3] === 0 &&
      source[4] === 0x78 && source[5] === 0) return "UTF-16LE";
  if (source[0] === 0 && source[1] === 0x3c && source[2] === 0 && source[3] === 0x3f &&
      source[4] === 0 && source[5] === 0x78) return "UTF-16BE";
  return undefined;
}

function xmlDeclarationEncoding(source: Uint8Array): string | undefined {
  if (source[0] !== 0x3c || source[1] !== 0x3f || source[2] !== 0x78 || source[3] !== 0x6d || source[4] !== 0x6c) return undefined;
  const end = source.indexOf(0x3e, 5);
  if (end < 0) return undefined;
  const declaration = asciiPrefixDecoder.decode(source.subarray(5, end));
  const attribute = declaration.indexOf("encoding");
  if (attribute < 0) return undefined;
  let position = attribute + "encoding".length;
  while (declaration.charCodeAt(position) <= 0x20) position += 1;
  if (declaration[position] !== "=") return undefined;
  position += 1;
  while (declaration.charCodeAt(position) <= 0x20) position += 1;
  const quote = declaration[position];
  if (quote !== '"' && quote !== "'") return undefined;
  const close = declaration.indexOf(quote, position + 1);
  if (close < 0) return undefined;
  const value = declaration.slice(position + 1, close);
  for (let i = 0; i < value.length; i += 1) if (value.charCodeAt(i) <= 0x20) return undefined;
  return encodingForLabel(value);
}

export function htmlMetaEncoding(attrs: ReadonlyMap<string, string>): string | undefined {
  let label = attrs.get("charset");
  if (label === undefined && attrs.get("http-equiv")?.toLowerCase() === "content-type") {
    const value = attrs.get("content") ?? "";
    const charset = /charset[\t\n\f\r ]*=[\t\n\f\r ]*(?:"([^"]*)"|'([^']*)'|([^\t\n\f\r ;]+))/i.exec(value);
    label = charset?.[1] ?? charset?.[2] ?? charset?.[3];
  }
  const encoding = encodingForLabel(label);
  if (encoding === "UTF-16LE" || encoding === "UTF-16BE") return "UTF-8";
  return encoding === "x-user-defined" ? "windows-1252" : encoding;
}

export function decodeDocumentWithEncoding(source: Uint8Array, encoding: string): { text: string; encoding: string } {
  if (encoding === "replacement") return { text: source.length === 0 ? "" : "\uFFFD", encoding };
  if (encoding === "x-user-defined") {
    let text = "";
    for (const byte of source) text += String.fromCharCode(byte < 0x80 ? byte : 0xf700 + byte);
    return { text, encoding };
  }
  const text = (encoding === "UTF-8" ? utf8Decoder : new TextDecoder(encoding)).decode(source);
  return {
    text: encoding === "windows-1252" ? text.replace(/[\u0080-\u009f]/g, (char) =>
      windows1252HighBytes[char.charCodeAt(0) - 0x80]!) : text,
    encoding,
  };
}

export function decodeHtmlBytes(
  source: Uint8Array,
  options: DocumentEncodingOptions,
  prescan: (prefix: string) => string | undefined,
): { text: string; encoding: string; tentative: boolean } {
  const known = byteOrderMark(source) ?? transportEncoding(options.contentType) ?? utf16XmlSignature(source);
  if (known !== undefined) return { ...decodeDocumentWithEncoding(source, known), tentative: false };
  const xml = xmlDeclarationEncoding(source);
  const declared = prescan(asciiPrefixDecoder.decode(source.subarray(0, 2048))) ??
    (xml === "UTF-16LE" || xml === "UTF-16BE" ? "UTF-8" : xml);
  if (declared !== undefined) return { ...decodeDocumentWithEncoding(source, declared), tentative: false };
  const inherited = encodingForLabel(options.inherited);
  if (inherited !== undefined && inherited !== "UTF-16BE" && inherited !== "UTF-16LE") {
    return { ...decodeDocumentWithEncoding(source, inherited), tentative: true };
  }
  const fallback = options.fallback ?? "windows-1252";
  if (fallback === "windows-1252" && !isAscii(source)) {
    try {
      return { text: strictUtf8Decoder.decode(source), encoding: "UTF-8", tentative: true };
    } catch {
      return { ...decodeDocumentWithEncoding(source, fallback), tentative: true };
    }
  }
  return { ...decodeDocumentWithEncoding(source, fallback), tentative: true };
}

export function decodeXmlDocument(source: Uint8Array, contentType?: string): { text: string; encoding: string } {
  const encoding = byteOrderMark(source) ?? transportEncoding(contentType) ?? utf16XmlSignature(source) ??
    xmlDeclarationEncoding(source) ?? "UTF-8";
  return decodeDocumentWithEncoding(source, encoding);
}
