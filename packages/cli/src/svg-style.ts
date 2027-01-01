import { createComputedStyleResolver, svgDeclaredProperty, inheritsStyleField } from "@browser-engine/cascade";
import { encodeSurfaceToPng, sniffImageFormat, type SvgFontSource } from "@browser-engine/backend";
import { isSpecifiedCalc, isSpecifiedLength, serializeCssColor, toCamelCase } from "@browser-engine/generator";
import { readCssString, contentLanguageOf, resolveLengthPercentage, serializeCssCalc, SVG_NAMESPACE, SVG_PRESENTATION_PROPERTIES, svgGeometryField, svgGeometryProperties, type Color, type ComputedStyle, type DomNode, type DomTree, type ImageIntrinsicSize, type NodeId } from "@browser-engine/ir";
import { decodeDataUrl, svgImageHref, tryDecode, type ImageLoader } from "./images.js";
import { svgLength, svgViewBox } from "@browser-engine/layout";
import { browserFontPreferences, pipelineFontRegistry, svgTextFonts } from "./fonts.js";
import { parseNavigationXmlTree } from "./xml-document.js";
import { documentStylesheets } from "./stylesheets.js";
import { registerFontFacesSync } from "./webfonts.js";

function attributeValue(value: unknown): string | undefined {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (isSpecifiedLength(value)) return `${value.value}${value.unit}`;
  if (isSpecifiedCalc(value)) return serializeCssCalc(value.ast);
  if (value !== null && typeof value === "object" && "r" in value && "g" in value && "b" in value && "a" in value) {
    return serializeCssColor(value as Color);
  }
  return undefined;
}

export function normalizedSvgPath(data: string): string {
  const error = /[0-9]\.(?![0-9])/.exec(data);
  if (error !== null) {
    let end = error.index;
    while (end > 0 && /[0-9]/.test(data[end - 1]!)) end--;
    data = data.slice(0, end);
  }
  return data.replaceAll("\f", " ");
}

export function svgComputedAttributes(node: DomNode, style: ComputedStyle, root: boolean,
  viewport?: { width: number; height: number }): Map<string, string> {
  const attrs = new Map<string, string>();
  const geometry = svgGeometryProperties(node.tag ?? "");
  for (const name of [...geometry, ...SVG_PRESENTATION_PROPERTIES]) {
    const declared = svgDeclaredProperty(style, name);
    if (name === "d") {
      if (node.tag !== "path" || !declared) continue;
      const value = String(style["d"]).trim();
      if (value === "none") attrs.set("d", "");
      else if (/^path\(/i.test(value)) {
        const args = value.slice(5).trim();
        const data = readCssString(args, 0);
        if (data !== null && args.slice(data.end).trim() === ")") attrs.set("d", normalizedSvgPath(data.text));
      }
      continue;
    }
    const field = toCamelCase(svgGeometryField(name));
    if (!declared && !(root && inheritsStyleField(style, field))) continue;
    const basis = viewport === undefined ? undefined : name === "r" ? Math.hypot(viewport.width, viewport.height) / Math.SQRT2
      : ["y", "cy", "ry", "height"].includes(name) ? viewport.height : viewport.width;
    const used = geometry.includes(name) && basis !== undefined ? resolveLengthPercentage(style[field], basis) : null;
    const value = used === null ? attributeValue(style[field]) : String(used);
    if (value !== undefined) attrs.set(name, root && name === "opacity" ? "1" : value);
  }
  if (viewport !== undefined && (node.tag === "ellipse" || node.tag === "rect")) {
    const rx = resolveLengthPercentage(style["rx"], viewport.width);
    const ry = resolveLengthPercentage(style["ry"], viewport.height);
    if (rx === null || ry === null) {
      attrs.set("rx", String(Math.max(0, rx ?? ry ?? 0)));
      attrs.set("ry", String(Math.max(0, ry ?? rx ?? 0)));
    }
  }
  return attrs;
}

type SvgStyleReader = (id: NodeId) => ComputedStyle | null;

function textFonts(dom: DomTree, node: DomNode, style: ComputedStyle, scope: unknown): SvgFontSource[] {
  let text = "";
  for (const id of node.children) {
    const child = dom.nodes.get(id);
    if (child?.kind === "text") text += child.text ?? "";
  }
  return text === "" ? [] : svgTextFonts(scope, style, text, contentLanguageOf(dom, node));
}

export function prepareSvgTextFonts(dom: DomTree, root: DomNode, styleOf: SvgStyleReader, scope: unknown): void {
  const containsText = (node: DomNode): boolean => node.tag === "text" || node.children.some(id => {
    const child = dom.nodes.get(id);
    return child?.namespaceURI === SVG_NAMESPACE && containsText(child);
  });
  if (!containsText(root)) return;
  const visit = (node: DomNode, inText: boolean): void => {
    if (node.kind !== "element" || node.namespaceURI !== SVG_NAMESPACE) return;
    const style = styleOf(node.id);
    if (style === null || style.display === "none") return;
    inText ||= node.tag === "text";
    if (inText) textFonts(dom, node, style, scope);
    for (const id of node.children) {
      const child = dom.nodes.get(id);
      if (child !== undefined) visit(child, inText);
    }
  };
  visit(root, false);
}

function escapeXml(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll('"', "&quot;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

export function serializeSvgImage(dom: DomTree, root: DomNode, width: number, height: number, scale: number,
  styleOf: SvgStyleReader, loadImage: ImageLoader, fontScope: unknown,
  target?: { readonly node: NodeId; readonly id: string }): { bytes: Uint8Array; fonts: readonly SvgFontSource[] } {
  return serializeSvgTree(dom, root, styleOf, fontScope, { width, height, scale, loadImage, target });
}

interface SvgRenderViewport {
  readonly width: number;
  readonly height: number;
  readonly scale: number;
  readonly loadImage: ImageLoader;
  readonly target: { readonly node: NodeId; readonly id: string } | undefined;
}

function serializeSvgTree(dom: DomTree, root: DomNode, styleOf: SvgStyleReader, fontScope: unknown,
  render?: SvgRenderViewport): { bytes: Uint8Array; fonts: readonly SvgFontSource[] } {
  const fonts = new Set<SvgFontSource>();
  const part = (node: DomNode, viewport: { width: number; height: number } | undefined, inText: boolean): string => {
    if (node.kind === "text") return escapeXml(node.text ?? "");
    if (node.kind !== "element" || node.namespaceURI !== SVG_NAMESPACE) return "";
    const attrs = new Map(node.attrs);
    attrs.delete("xmlns");
    if (!attrs.has("href") && attrs.has("xlink:href")) attrs.set("href", attrs.get("xlink:href")!);
    attrs.delete("xlink:href");
    inText ||= node.tag === "text";
    const style = render === undefined && !inText ? null : styleOf(node.id);
    if (render !== undefined && style === null) return "";
    const computed = render === undefined || style === null ? new Map<string, string>() : svgComputedAttributes(node, style, node === root, viewport);
    if (inText && style !== null && style.display !== "none") {
      const selected = textFonts(dom, node, style, fontScope);
      if (selected.length > 0) {
        for (const font of selected) fonts.add(font);
        computed.set("font-family", selected.map(font => font.family).join(","));
      }
    }
    if (node.tag === "image") {
      const src = svgImageHref(node)?.trim();
      const bytes = src ? render === undefined ? decodeDataUrl(src) : render.loadImage(src, node.id) : undefined;
      const prepared = bytes !== undefined && sniffImageFormat(bytes) === "svg" ? prepareExternalSvgImage(bytes) : undefined;
      for (const font of prepared?.fonts ?? []) fonts.add(font);
      const href = embeddedSvgImageHref(node, () => prepared?.bytes ?? bytes);
      if (href === undefined && render !== undefined) return "";
      if (href !== undefined) attrs.set("href", href);
      if (style !== null && viewport !== undefined && (style["width"] === "auto" || style["height"] === "auto")) {
        const image = bytes === undefined ? undefined : tryDecode(bytes);
        const size = svgImageUsedSize(style, viewport, image?.intrinsicSize ?? image);
        computed.set("width", String(size.width));
        computed.set("height", String(size.height));
      }
    }
    if (node === root) {
      attrs.set("xmlns", SVG_NAMESPACE);
      attrs.set("xmlns:xlink", "http://www.w3.org/1999/xlink");
      if (render !== undefined) {
        const { width, height, scale } = render;
        computed.set("width", String(width * scale));
        computed.set("height", String(height * scale));
        if (scale !== 1 && !attrs.has("viewBox")) attrs.set("viewBox", `0 0 ${width} ${height}`);
      }
    }
    if (render?.target?.node === node.id) attrs.set("id", render.target.id);
    const geometry = svgGeometryProperties(node.tag ?? "");
    if (computed.has("d")) {
      attrs.set("d", computed.get("d")!);
      computed.delete("d");
    }
    const declarations = [...computed].map(([name, value]) => {
      if (render !== undefined) attrs.set(name, value);
      const length = geometry.includes(name) || ["font-size", "stroke-width", "stroke-dashoffset", "letter-spacing", "word-spacing"].includes(name);
      const css = length && /^[-+]?\d*(?:\.\d+)?$/.test(value) ? `${value}px` : value;
      return `${name}:${css}!important`;
    });
    if (declarations.length > 0) {
      const original = attrs.get("style")?.trim();
      attrs.set("style", original ? `${original};${declarations.join(";")}` : declarations.join(";"));
    }
    const view = node === root ? svgViewBox(root) : undefined;
    const childViewport = viewport === undefined ? undefined : node === root ? view === undefined ? viewport : { width: view[2], height: view[3] }
      : node.tag === "svg" && style !== null ? svgGeometryViewport(node, style, viewport) : viewport;
    const declaration = [...attrs].map(([name, value]) => ` ${name}="${escapeXml(value)}"`).join("");
    const children = node.children.map((id) => {
      const child = dom.nodes.get(id);
      return child === undefined ? "" : part(child, childViewport, inText);
    }).join("");
    return `<${node.tag}${declaration}>${children}</${node.tag}>`;
  };
  return { bytes: new TextEncoder().encode(part(root, render, false)), fonts: [...fonts] };
}

const externalSvgFonts = new WeakMap<Uint8Array, ReturnType<typeof serializeSvgTree>>();

export function prepareExternalSvgImage(bytes: Uint8Array): ReturnType<typeof serializeSvgTree> {
  const cached = externalSvgFonts.get(bytes);
  if (cached !== undefined) return cached;
  const unchanged = { bytes, fonts: [] };
  const raw = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (!raw.includes("text") && !raw.includes("image")) return unchanged;
  const source = new TextDecoder().decode(bytes);
  if (!/<(?:[\w.-]+:)?(?:text|image)(?:[\s/>])/u.test(source)) return unchanged;
  try {
    const dom = parseNavigationXmlTree(source, "image/svg+xml");
    if (dom === null) return unchanged;
    const root = dom.nodes.get(dom.root)?.children.map(id => dom.nodes.get(id)).find(node => node?.tag === "svg" && node.namespaceURI === SVG_NAMESPACE);
    if (root === undefined) return unchanged;
    const sheets = documentStylesheets(dom);
    const scope = {};
    registerFontFacesSync(sheets, pipelineFontRegistry, "about:blank", scope);
    const styleOf = createComputedStyleResolver(dom, sheets, undefined, undefined, undefined, browserFontPreferences);
    const serialized = serializeSvgTree(dom, root, styleOf, scope);
    const result = serialized.fonts.length === 0 ? unchanged : serialized;
    externalSvgFonts.set(bytes, result);
    return result;
  } catch {
    return unchanged;
  }
}

export function svgGeometryViewport(node: DomNode, style: ComputedStyle, parent: { width: number; height: number }): { width: number; height: number } {
  const viewBox = svgViewBox(node);
  if (viewBox !== undefined) return { width: viewBox[2], height: viewBox[3] };
  const axis = (name: "width" | "height"): number => {
    const declared = resolveLengthPercentage(style[name], parent[name]);
    if (declared !== null) return Math.max(0, declared);
    const raw = svgLength(node.attrs?.get(name));
    return Math.max(0, raw === undefined ? parent[name] : raw.unit === "%" ? raw.value * parent[name] / 100 : raw.value);
  };
  return { width: axis("width"), height: axis("height") };
}

export function svgImageUsedSize(style: ComputedStyle, viewport: { width: number; height: number }, intrinsic?: ImageIntrinsicSize): { width: number; height: number } {
  const width = resolveLengthPercentage(style["width"], viewport.width);
  const height = resolveLengthPercentage(style["height"], viewport.height);
  const ratio = intrinsic?.aspectRatio ?? (intrinsic !== undefined && !intrinsic.relativeWidth && !intrinsic.relativeHeight && intrinsic.height > 0
    ? intrinsic.width / intrinsic.height : undefined);
  return {
    width: Math.max(0, width ?? (height !== null && ratio !== undefined && ratio > 0 ? height * ratio : intrinsic?.width ?? 0)),
    height: Math.max(0, height ?? (width !== null && ratio !== undefined && ratio > 0 ? width / ratio : intrinsic?.height ?? 0)),
  };
}

const encodedSvgImages = new WeakMap<Uint8Array, string>();

export function embeddedSvgImageHref(node: DomNode, loadImage: ImageLoader): string | undefined {
  const href = svgImageHref(node)?.trim();
  if (!href) return undefined;
  const bytes = loadImage(href, node.id);
  if (bytes === undefined) return undefined;
  const cached = encodedSvgImages.get(bytes);
  if (cached !== undefined) return cached;
  const format = sniffImageFormat(bytes);
  let media = format === "svg" ? "image/svg+xml" : format === undefined ? undefined : `image/${format}`;
  let data = bytes;
  if (format === "avif" || format === "bmp" || format === "ico") {
    const image = tryDecode(bytes);
    if (image === undefined) return undefined;
    data = encodeSurfaceToPng(image, { level: 1 });
    media = "image/png";
  }
  if (media === undefined) return undefined;
  const encoded = `data:${media};base64,${Buffer.from(data).toString("base64")}`;
  if (encoded.length <= 262_144) encodedSvgImages.set(bytes, encoded);
  return encoded;
}
