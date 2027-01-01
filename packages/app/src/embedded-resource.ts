import { cspFromHeaders, type CspPolicy } from "@browser-engine/cli/runtime";
import { decodeHtmlDocument, parseHtml } from "@browser-engine/html-parser";
import { sniffImageFormat } from "@browser-engine/backend";
import { isHtmlElement } from "@browser-engine/ir";
import type { DomNode, DomTree, EmbeddedSvgSizing } from "@browser-engine/ir";
import { svgLength, svgViewBox } from "@browser-engine/layout";
import type { PageState } from "./page.js";

export type EmbeddedResourceElement = "object" | "embed";
export interface EmbeddedResourcePolicy {
  readonly policies: readonly CspPolicy[];
  readonly documentUrl: string;
}

export function embeddedResourceElement(node: DomNode | undefined): EmbeddedResourceElement | undefined {
  if (isHtmlElement(node) && (node.tag === "object" || node.tag === "embed")) return node.tag;
  return undefined;
}

export function mimeEssence(value: string | undefined): string {
  return value?.split(";", 1)[0]?.trim().toLowerCase() ?? "";
}

export function documentResourceType(mime: string): boolean {
  return mime === "text/html" || mime === "application/xhtml+xml" || mime === "image/svg+xml" ||
    textResourceType(mime) || imageResourceType(mime);
}

export function textResourceType(mime: string): mime is "text/plain" | "application/json" {
  return mime === "text/plain" || mime === "application/json";
}

export function imageResourceType(mime: string): mime is `image/${string}` {
  return mime.startsWith("image/") && !mime.endsWith("+xml");
}

export function embeddedImageHint(url: string): boolean {
  return /\.(?:apng|avif|bmp|gif|ico|jpe?g|png|webp)$/i.test(new URL(url).pathname);
}

export function embeddedResponseMime(headers: Readonly<Record<string, string>>, bytes: Uint8Array): string {
  const supplied = mimeEssence(headers["content-type"]);
  const detect = headers["x-content-type-options"]?.split(",", 1)[0]?.trim().toLowerCase() !== "nosniff";
  if (supplied !== "" && (supplied !== "text/plain" || !detect)) return supplied;
  const prefix = bytes.subarray(0, 1445);
  if (prefix[0] === 0xef && prefix[1] === 0xbb && prefix[2] === 0xbf ||
      prefix[0] === 0xfe && prefix[1] === 0xff || prefix[0] === 0xff && prefix[1] === 0xfe) return "text/plain";
  if (supplied === "" && detect) {
    const text = new TextDecoder().decode(prefix).replace(/^[\t\n\f\r ]+/, "");
    if (/^<(?:!doctype html|html|head|script|iframe|h1|div|font|table|a|style|title|b|body|br|p)[ >]/i.test(text) ||
        text.startsWith("<!--")) return "text/html";
    const image = sniffImageFormat(prefix);
    if (image !== undefined && image !== "svg") return image === "ico" ? "image/x-icon" : `image/${image}`;
  }
  return prefix.some(byte => byte <= 8 || byte === 11 || byte >= 14 && byte <= 26 || byte >= 28 && byte <= 31)
    ? "application/octet-stream" : "text/plain";
}

export function embeddedViewer(
  bytes: Uint8Array,
  url: string,
  header: string | undefined,
): { dom: DomTree; image?: readonly [string, Uint8Array] } | undefined {
  const mime = mimeEssence(header);
  const escape = (value: string): string => value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  let html: string;
  let image: readonly [string, Uint8Array] | undefined;
  let documentEncoding: string | undefined;
  if (textResourceType(mime)) {
    const decoded = decodeHtmlDocument(bytes, { contentType: header });
    documentEncoding = decoded.encoding;
    html = `<pre style="white-space:pre-wrap;overflow-wrap:break-word"><span>${escape(decoded.text)}</span></pre>`;
  } else if (imageResourceType(mime)) {
    const source = new URL(url);
    source.hash = "";
    image = [source.href, bytes];
    html = `<style>html,body{height:100%;margin:0;background:#0e0e0e}body{display:grid;place-items:center}img{max-width:100%;max-height:100%}</style><img src="${escape(source.href)}">`;
  } else {
    return undefined;
  }
  const dom = parseHtml(new TextEncoder().encode(`<!doctype html><meta charset="utf-8">${html}`));
  const nodes = new Map(dom.nodes);
  nodes.set(dom.root, {
    ...nodes.get(dom.root)!, documentContentType: mime,
    ...(documentEncoding === undefined ? {} : { documentEncoding }),
  });
  return { dom: { ...dom, nodes }, ...(image === undefined ? {} : { image }) };
}

export function embeddedResourceUrl(node: DomNode, element: EmbeddedResourceElement, base: string): string | null {
  const raw = node.attrs?.get(element === "object" ? "data" : "src")?.trim();
  if (!raw || !URL.canParse(raw, base)) return null;
  const url = new URL(raw, base);
  return url.protocol === "http:" || url.protocol === "https:" ? url.href : null;
}

export function permitsEmbeddedNavigation(
  headers: Readonly<Record<string, string>>,
  url: string,
  ancestors: readonly string[],
): boolean {
  const options = headers["x-frame-options"];
  if (options === undefined || cspFromHeaders(headers).some(
    (policy) => !policy.reportOnly && policy.directives.has("frame-ancestors"),
  )) return true;
  const directives = options.toLowerCase().split(",").map((part) => part.trim());
  const origin = new URL(url).origin;
  return !directives.includes("deny") &&
    (!directives.includes("sameorigin") || ancestors.every((ancestor) => ancestor === origin));
}

export function svgDocumentSizing(page: PageState | null | undefined): EmbeddedSvgSizing | undefined {
  const dom = page?.dom;
  const document = dom?.nodes.get(dom.root);
  const root = document?.children[0];
  if (document?.documentContentType !== "image/svg+xml" || root === undefined) return undefined;
  const node = dom?.nodes.get(root);
  if (node?.tag !== "svg") return undefined;
  const style = page?.paintStyleOf?.(root);
  const length = (name: "width" | "height"): number | undefined => {
    const value = style?.[name];
    if (typeof value === "number") return value >= 0 && Number.isFinite(value) ? value : undefined;
    if (value !== undefined && value !== "auto") return undefined;
    const attribute = svgLength(node.attrs?.get(name));
    return attribute !== undefined && attribute.unit !== "%" && attribute.value >= 0 ? attribute.value : undefined;
  };
  const width = length("width");
  const height = length("height");
  const viewBox = svgViewBox(node);
  const ratio = width !== undefined && width > 0 && height !== undefined && height > 0
    ? width / height : viewBox === undefined ? undefined : viewBox[2] / viewBox[3];
  return {
    kind: "svg",
    ...(width === undefined ? {} : { width }),
    ...(height === undefined ? {} : { height }),
    ...(ratio === undefined || !Number.isFinite(ratio) || ratio <= 0 ? {} : { aspectRatio: ratio }),
  };
}
