/**
 * @browser-engine/html-parser
 *
 * Parses a source byte stream into the {@link DomTree} IR, exposed (by the cli
 * wiring layer) as the memoized pure query `qDom`. See design.md §4.1, §6,
 * §7.2.
 *
 * ## Task 5.1 — the full HTML5 tree-construction algorithm
 *
 * Task 3.1 shipped a *minimal* single-pass string scanner. Task 5.1 (Phase 2-4,
 * Requirement 15.1) replaces it with a genuine two-stage HTML5 implementation:
 *
 *   1. A **tokenizer** — a real character-by-character state machine
 *      (`tokenize`) modelled on the WHATWG "12.2.5 Tokenization" states: data,
 *      tag-open/end-tag-open, tag-name, the attribute states (before-name,
 *      name, after-name, before-value, the three value states, after-value),
 *      self-closing, markup-declaration (comment / DOCTYPE / bogus comment),
 *      and RAWTEXT / RCDATA for raw-text and escapable raw-text elements. It
 *      emits a token stream and records tokenizer-level parse errors as
 *      recovery events.
 *
 *   2. A **tree-construction** stage (`buildTree`) — the stack of open elements,
 *      the standard element categories (void, raw-text, escapable raw-text),
 *      optional-tag auto-closing (`<p>`, `<li>`, `<dd>`/`<dt>`, `<option>`,
 *      table sections/cells), implied end tags, and the common error-recovery
 *      behaviours (mismatched end tags force-close intervening elements, stray
 *      end tags are dropped, elements left open at EOF are closed).
 *
 * ### Recovery metric (Requirements 13.1, 13.2, 18.6)
 *
 * Malformed input never throws: the parser applies error recovery and keeps
 * producing a best-effort {@link DomTree}. Every recovery is recorded as a
 * {@link RecoveryEvent}. The pipeline-facing {@link parseHtml} returns only the
 * tree (so it stays a drop-in pure `qDom`), while {@link parseHtmlWithMetrics}
 * additionally surfaces the recovery list. `recoveries.length` is the recovery
 * count (Requirement 13.2).
 *
 * ### Deliberate, documented divergences from the letter of the spec
 *
 * The north star is compat-per-LOC and test stability, not html5lib bug-for-bug
 * fidelity (the task explicitly sanctions a "reasonable, well-tested
 * approximation"). Two divergences are intentional:
 *
 *   - **No forced `html`/`head`/`body` insertion.** The real algorithm wraps a
 *     bare `<div>hello</div>` in implied `<html><head></head><body>…`. We do
 *     NOT: top-level elements are parented directly to the `document`, so
 *     `<div>hello</div>` stays `document → div → text "hello"` (the node shape
 *     the whole downstream pipeline — cli pipeline/render/phase1 WPT checks —
 *     depends on). When the input DOES contain explicit `<html>`/`<head>`/
 *     `<body>` tags they are honoured as ordinary elements. The `document` node
 *     therefore acts as the implicit root container, fragment-style.
 *
 *   - **No adoption-agency reparenting.** A mismatched end tag (`<b><i></b>`)
 *     force-closes the intervening open elements and records a recovery instead
 *     of running the full "adoption agency" formatting-element reconstruction.
 *
 * Optional-tag auto-closing (omitting `</p>`, `</li>`, …) is *valid* HTML, not
 * an error, so it is performed but NOT counted as a recovery; only genuine
 * malformedness (stray/mismatched end tags, unclosed elements, bad tag
 * characters, truncated comments/tags) increments the recovery metric.
 *
 * ### Invariants preserved from task 3.1
 *
 *   - Requirement 18.1 — a valid HTML byte stream parses into a DomTree.
 *   - Requirement 2.7 — `parseHtml` is a *pure* function of its input bytes, so
 *     it is safe as the memoized `qDom` query: no side effects, no shared
 *     mutable state, deterministic output. The result is `deepFreeze`-d so a
 *     downstream stage can never mutate upstream IR (Requirement 3.2).
 *
 * This module imports ONLY the frozen IR (`@browser-engine/ir`) — the single
 * sanctioned inter-stage channel — so it never reaches across a stage boundary
 * (`local/no-cross-stage-import`).
 */
import { decodeHTML, decodeHTMLAttribute } from "entities/decode";
import { deepFreeze, nodeId, HTML_NAMESPACE, SVG_NAMESPACE, MATHML_NAMESPACE } from "@browser-engine/ir";
import type { DocumentMode, DocumentTypeData, DomNode, DomNodeKind, DomTree, NodeId } from "@browser-engine/ir";
import { classifyDoctype, parseDocumentType } from "./doctype-mode.js";
import { decodeDocumentWithEncoding, decodeHtmlBytes, htmlMetaEncoding, type DocumentEncodingOptions } from "./document-encoding.js";

export const PACKAGE_NAME = "@browser-engine/html-parser" as const;

// The Pretty_Printer (DomTree → HTML, Requirement 18.3) and the round-trip
// structural-equality oracle (Requirement 18.4) live in `./serialize.ts` and
// are re-exported here so the package entry point exposes the full
// parse/print/equivalence surface (task 5.2).
export { serializeDom, domTreesEquivalent } from "./serialize.js";
export { serializeDocumentType } from "./doctype-mode.js";
export { decodeXmlDocument } from "./document-encoding.js";

// ---------------------------------------------------------------------------
// Recovery metric (Requirements 13.1, 13.2, 18.6)
// ---------------------------------------------------------------------------

/**
 * The kinds of spec error-recovery the parser performs on malformed input. Each
 * is a genuine HTML parse error (NOT a valid-but-terse construct such as an
 * omitted optional end tag, which is handled silently).
 */
export type RecoveryKind =
  /** A `<` not introducing a valid tag, or a stray `<!`/`<?`. */
  | "invalid-tag-character"
  /** `</>` with no tag name. */
  | "missing-end-tag-name"
  /** A `<!-- … ` comment that never closed before EOF. */
  | "eof-in-comment"
  /** A `<!… >` / `<?…>` parsed as a bogus comment. */
  | "bogus-comment"
  /** A tag or attribute list truncated by EOF. */
  | "eof-in-tag"
  /** An end tag with no matching open element (dropped). */
  | "stray-end-tag"
  /** An end tag that force-closed intervening, differently-named elements. */
  | "mismatched-end-tag"
  /** An end tag for a void element (which can never be open). */
  | "end-tag-for-void-element"
  | "unexpected-start-tag"
  /** An element still open when the input ended (closed implicitly). */
  | "unclosed-element";

/** A single recovery the parser applied while reading malformed input. */
export interface RecoveryEvent {
  readonly kind: RecoveryKind;
  /** The tag name involved, when the recovery is about a specific element. */
  readonly tag?: string;
  /** The source character offset where the recovery occurred. */
  readonly position: number;
}

/** The full output of {@link parseHtmlWithMetrics}: tree + recovery metric. */
export interface ParseResult {
  readonly tree: DomTree;
  readonly recoveries: readonly RecoveryEvent[];
  /**
   * The document's rendering mode, determined from the DOCTYPE (HTML §13.2.6.1).
   * `"no-quirks"` (standards) for `<!DOCTYPE html>` or a modern public/system id;
   * `"quirks"` when the DOCTYPE is ABSENT or a legacy form; `"limited-quirks"`
   * for the few legacy DOCTYPEs that trigger almost-standards mode. Drives
   * quirks-mode layout behaviours (task 9.4; Requirement 17.4).
   */
  readonly mode: DocumentMode;
}

export type { DocumentMode } from "@browser-engine/ir";

/**
 * Parser options. `allowDeclarativeShadowRoots` is the HTML parser flag of
 * the same name: document loads default it on, so `<template shadowrootmode>`
 * attaches a shadow root. Fragment APIs (`innerHTML`, `outerHTML`,
 * `insertAdjacentHTML`) must pass `false` — the template then stays a
 * template, which is what the fragment parsing algorithm requires.
 */
export interface HtmlParseOptions {
  readonly allowDeclarativeShadowRoots?: boolean;
  readonly fragment?: boolean;
  readonly fragmentContext?: Pick<DomNode, "tag" | "namespaceURI" | "attrs">;
  readonly documentMode?: DocumentMode;
  readonly documentBytes?: DocumentEncodingOptions;
}

export function decodeHtmlDocument(
  source: Uint8Array,
  options: DocumentEncodingOptions = {},
): { text: string; encoding: string; tentative: boolean } {
  return decodeHtmlBytes(source, options, (prefix) => {
    const tokens = tokenize(prefix, () => {}, { final: false, afterScript: Infinity, scriptEnd: 0 });
    for (const token of tokens) {
      if (token.position >= 1024) break;
      if (token.type !== "start" || token.name !== "meta") continue;
      const encoding = htmlMetaEncoding(token.attrs);
      if (encoding !== undefined) return encoding;
    }
    return undefined;
  });
}

/**
 * Parse a source byte stream into the {@link DomTree} IR (design.md §4.1, §6).
 *
 * The returned tree is rooted at a `document` node whose children are the
 * top-level parsed nodes (mirroring the DOM, where `document` is the root). The
 * whole graph is deep-frozen for runtime immutability (Requirement 3.2). This
 * is the pipeline-facing entry point (`qDom`); use {@link parseHtmlWithMetrics}
 * when the recovery metric is also wanted.
 *
 * @param source raw bytes of the document, decoded as UTF-8.
 * @returns a frozen, branded {@link DomTree}.
 */
export function parseHtml(source: Uint8Array, options?: HtmlParseOptions): DomTree {
  return parseDocument(source, options, false).tree;
}

function normalizedText(source: string): string {
  const text = source.charCodeAt(0) === 0xfeff ? source.slice(1) : source;
  return text.replace(/[\ud800-\udfff]/gu, "\ufffd");
}

export function parseHtmlText(source: string, options?: Omit<HtmlParseOptions, "documentBytes">): DomTree {
  return parseDecodedHtml(normalizedText(source), options, undefined, undefined, false).tree;
}

export function parseHtmlInto(source: string, target: Map<NodeId, DomNode>): NodeId {
  if (target.size) throw new TypeError("Expected an empty DOM node map");
  const text = normalizedText(source);
  return buildTree(text, text.length, ignoreRecovery, true, false, undefined, undefined, undefined, undefined, target).root;
}

export function parseCompletedHtmlHead(source: Uint8Array, options: DocumentEncodingOptions): DomTree | undefined {
  const decoded = decodeHtmlDocument(source, options);
  if (decoded.tentative && source.byteLength < 1024) return undefined;
  let possibleBoundary = false;
  for (const candidate of decoded.text.matchAll(/<(\/?)([a-z][^\t\n\f\r />]*)[\t\n\f\r />]/gi)) {
    const tag = candidate[2]?.toLowerCase();
    if (tag !== undefined && (candidate[1] === "/" ? tag === "head" : startsDocumentBody(tag))) {
      possibleBoundary = true;
      break;
    }
  }
  if (!possibleBoundary) return undefined;
  const tokens = tokenize(decoded.text, () => {}, { final: false, afterScript: Infinity, scriptEnd: 0 });
  let templateDepth = 0;
  let headTextContainer: "noscript" | "noframes" | undefined;
  for (const token of tokens) {
    if (headTextContainer !== undefined) {
      if (token.type === "end" && token.name === headTextContainer) headTextContainer = undefined;
      continue;
    }
    if (token.type === "start" && (token.name === "noscript" || token.name === "noframes")) headTextContainer = token.name;
    if (token.type === "start" && token.name === "template") templateDepth += 1;
    if (token.type === "end" && token.name === "template") templateDepth = Math.max(0, templateDepth - 1);
    const closesHead = token.type === "end" && token.name === "head" || token.type === "start" && startsDocumentBody(token.name);
    if (templateDepth !== 0 || !closesHead) continue;
    return parseDecodedHtml(decoded.text.slice(0, token.position), undefined, decoded.encoding, undefined, false).tree;
  }
  return undefined;
}

/**
 * Detect the document rendering mode for a source byte stream (task 9.4;
 * Requirement 17.4) without retaining the parsed tree. A convenience over
 * {@link parseHtmlWithMetrics}'s `mode` for callers that only need the mode
 * (e.g. the quirks-mode layout switch).
 *
 * @param source raw bytes of the document, decoded as UTF-8.
 */
export function detectDocumentMode(source: Uint8Array): DocumentMode {
  return parseHtmlWithMetrics(source).mode;
}

/**
 * Parse like {@link parseHtml}, additionally returning the recovery metric — the
 * list of spec error-recoveries applied to malformed input (Requirements 13.1,
 * 13.2, 18.6). Both the tree and the recovery list are deep-frozen. Pure: same
 * bytes ⇒ structurally equal result.
 *
 * @param source raw bytes of the document, decoded as UTF-8.
 */
export function parseHtmlWithMetrics(source: Uint8Array, options?: HtmlParseOptions): ParseResult {
  return parseDocument(source, options, true);
}

const ignoreRecovery: RecordRecovery = () => {};

function parseDocument(source: Uint8Array, options: HtmlParseOptions | undefined, metrics: boolean): ParseResult {
  const document = options?.documentBytes === undefined || options.fragment === true
    ? undefined : decodeHtmlDocument(source, options.documentBytes);
  return parseDecodedHtml(document?.text ?? new TextDecoder().decode(source), options, document?.encoding,
    document?.tentative === true ? source : undefined, metrics);
}

function parseDecodedHtml(html: string, options: HtmlParseOptions | undefined, encoding?: string, tentativeBytes?: Uint8Array,
  metrics = true): ParseResult {
  const recoveries: RecoveryEvent[] = [];
  const record = !metrics ? ignoreRecovery : (kind: RecoveryKind, position: number, tag?: string): void => {
    recoveries.push(tag === undefined ? { kind, position } : { kind, tag, position });
  };

  const fragment = options?.fragment === true;
  const context = fragment ? options.fragmentContext : undefined;
  const contextTag = context?.namespaceURI === undefined || context.namespaceURI === HTML_NAMESPACE
    ? context?.tag ?? "" : "";
  const rcdata = RCDATA_ELEMENTS.has(contextTag);
  const literal = rcdata || RAW_TEXT_ELEMENTS.has(contextTag) ||
    ["iframe", "xmp", "noembed", "noframes", "noscript", "plaintext"].includes(contextTag);
  const tokens: Token[] | string = literal && html !== ""
    ? [{ type: "characters", data: (rcdata ? decodeHTML(html) : html).replaceAll("\0", "\ufffd"), position: 0 }]
    : metrics ? tokenize(html, record) : html;
  const allowDeclarativeShadowRoots = options?.allowDeclarativeShadowRoots ?? !fragment;
  const mode = options?.documentMode ?? (typeof tokens === "string" ? undefined : determineDocumentMode(tokens));
  const candidates: StartTagToken[] | undefined = tentativeBytes === undefined ? undefined : [];
  const tree = buildTree(tokens, html.length, record, allowDeclarativeShadowRoots, fragment, fragment ? undefined : mode,
    encoding, context, candidates);

  if (tentativeBytes !== undefined && candidates?.length) {
    const htmlNode = tree.nodes.get(tree.root)?.children.map((id) => tree.nodes.get(id)).find((node) => node?.tag === "html");
    const head = htmlNode?.children.map((id) => tree.nodes.get(id)).find((node) => node?.tag === "head");
    const metadata = new Set((head?.children ?? []).map((id) => tree.nodes.get(id)).filter((node) => node?.tag === "meta").map((node) => node?.attrs));
    if (metadata.size > 0) {
      for (const token of candidates) {
        if (!metadata.has(token.attrs)) continue;
        const declared = htmlMetaEncoding(token.attrs);
        if (declared === undefined) continue;
        if (declared !== encoding) return parseDecodedHtml(decodeDocumentWithEncoding(tentativeBytes, declared).text, options, declared, undefined, metrics);
        break;
      }
    }
  }
  return metrics ? deepFreeze({ tree, recoveries, mode: mode ?? "quirks" })
    : { tree, recoveries, mode: mode ?? tree.nodes.get(tree.root)?.documentMode ?? "quirks" };
}

export function readHtmlInput(source: string, options: HtmlParseOptions, final: boolean, afterScript: number): {
  tree: DomTree | null;
  script: { node: NodeId; end: number } | null;
} {
  const scan = { final, afterScript, scriptEnd: 0 };
  const ignore: RecordRecovery = () => {};
  const tokens = tokenize(source, ignore, scan);
  if (tokens.length === 0 && !final) return { tree: null, script: null };
  const fragment = options.fragment === true;
  const mode = fragment ? undefined : options.documentMode ?? determineDocumentMode(tokens);
  const tree = buildTree(tokens, scan.scriptEnd || source.length, ignore,
    options.allowDeclarativeShadowRoots ?? !fragment, fragment, mode);
  let script: { node: NodeId; end: number } | null = null;
  if (scan.scriptEnd !== 0) {
    for (const [node, entry] of tree.nodes) {
      if (entry.tag === "script") script = { node, end: scan.scriptEnd };
    }
  }
  return { tree, script };
}

/**
 * RFC 0040: incremental document parser — the document loader feeds wire
 * chunks in via {@link write} and polls {@link snapshot} for the DOM of the
 * bytes received so far. `finish()` produces the final parse (identical to
 * {@link parseHtmlWithMetrics} on the complete buffer).
 */
export class IncrementalHtmlParser {
  #parts: Uint8Array[] = [];
  #received = 0;
  #done = false;
  #lastSnapshotBytes = -1;
  #lastSnapshot: ParseResult | null = null;
  #final: ParseResult | null = null;
  #snapshotCount = 0;
  #tree: DomTree | undefined;
  #nextPreview = 1;
  #stream: StreamingTree | null | undefined;
  #consumed = 0;
  #partIndex = 0;
  #treeOnly = false;

  static forTree(options?: HtmlParseOptions): Pick<IncrementalHtmlParser,
      "write" | "pollTree" | "finishTree" | "receivedBytes" | "snapshots"> {
    const parser = new IncrementalHtmlParser(options);
    parser.#treeOnly = true;
    return parser;
  }

  constructor(private readonly options?: HtmlParseOptions) {}

  /** Append a wire chunk. Throws once {@link finish} has run. */
  write(chunk: Uint8Array): void {
    if (this.#done) throw new Error("IncrementalHtmlParser: write() after finish()");
    if (chunk.byteLength === 0) return;
    this.#tree = undefined;
    this.#lastSnapshot = null;
    this.#parts.push(chunk);
    this.#received += chunk.byteLength;
    if (this.#received <= 32768 || this.#stream === null || this.#stream && this.#received - this.#consumed < 32768) return;
    if (this.#stream === undefined) {
      const options = this.options;
      if (options?.fragment || options?.documentBytes && !fixedUtf8(this.#collect(2048), options.documentBytes)) {
        this.#stream = null;
        return;
      }
      this.#stream = new StreamingTree(options);
    }
    this.#stream.write(this.#collect(this.#received - this.#consumed, this.#partIndex));
    this.#consumed = this.#received;
    if (this.#treeOnly) this.#parts.length = 0;
    else this.#partIndex = this.#parts.length;
  }

  pollTree(): DomTree | undefined {
    if (this.#tree || this.#done || this.#received < this.#nextPreview || this.#received > 32768) return this.#tree;
    this.#tree = parseHtml(this.#collect(), this.options);
    this.#snapshotCount++;
    this.#nextPreview = this.#snapshotCount < 2 ? this.#received + 1 : Math.max(1024, this.#received * 2);
    return this.#tree;
  }

  finishTree(): DomTree {
    this.#done = true;
    if (this.#tree) {
      this.#stream = null;
      if (this.#lastSnapshot || this.#treeOnly) this.#parts.length = 0;
      return this.#tree;
    }
    const stream = this.#stream;
    this.#stream = null;
    this.#tree = stream
      ? stream.finish(this.#collect(this.#received - this.#consumed, this.#partIndex))
      : parseHtml(this.#collect(), this.options);
    if (this.#treeOnly) this.#parts.length = 0;
    return this.#tree;
  }

  get receivedBytes(): number {
    return this.#received;
  }

  /** How many snapshots this parser has produced (evidence counter). */
  get snapshots(): number {
    return this.#snapshotCount;
  }

  /**
   * Parse the received prefix — memoized per byte count so polling without
   * new bytes costs nothing. Returns null before any byte arrives.
   */
  snapshot(): ParseResult | null {
    if (this.#done) return this.finish();
    if (this.#received === 0) return null;
    if (this.#lastSnapshotBytes === this.#received && this.#lastSnapshot !== null) {
      return this.#lastSnapshot;
    }
    const buf = this.#collect();
    const result = parseHtmlWithMetrics(buf, this.options);
    this.#tree = result.tree;
    this.#lastSnapshotBytes = this.#received;
    this.#lastSnapshot = result;
    this.#snapshotCount += 1;
    return result;
  }

  /**
   * Seal the input and produce the final parse — byte-identical to parsing
   * the whole buffer in one shot (proven by construction: it IS that call).
   */
  finish(): ParseResult {
    if (this.#final !== null) return this.#final;
    this.#done = true;
    this.#stream = null;
    this.#final = this.#lastSnapshot ?? parseHtmlWithMetrics(this.#collect(), this.options);
    this.#parts.length = 0;
    this.#tree = this.#final.tree;
    return this.#final;
  }

  #collect(length = this.#received, start = 0): Uint8Array {
    const first = this.#parts[start];
    if (!first) return new Uint8Array();
    if (first.byteLength >= length) return first.byteLength === length ? first : first.subarray(0, length);
    let contiguous = first.byteLength;
    for (let i = start + 1; i < this.#parts.length; i++) {
      const next = this.#parts[i]!;
      if (next.buffer !== first.buffer || next.byteOffset !== first.byteOffset + contiguous) break;
      contiguous += next.byteLength;
      if (contiguous >= length) return new Uint8Array(first.buffer, first.byteOffset, length);
    }
    const out = new Uint8Array(length);
    for (let i = start, off = 0; off < length; i++) {
      const part = this.#parts[i]!;
      out.set(part.byteLength > length - off ? part.subarray(0, length - off) : part, off);
      off += part.byteLength;
    }
    return out;
  }
}

function fixedUtf8(prefix: Uint8Array, options: DocumentEncodingOptions): boolean {
  const encoding = decodeHtmlDocument(prefix, options);
  return !encoding.tentative && encoding.encoding === "UTF-8";
}

interface TokenCursor {
  offset: number;
  raw?: string;
  attributes: ReturnType<typeof tokenAttributes>;
}

class StreamingTree {
  readonly #decoder = new TextDecoder();
  readonly #builder: ReturnType<typeof treeBuilder>;
  readonly #cursor: TokenCursor = { offset: 0, attributes: tokenAttributes() };
  #tail = "";
  #length = 0;
  #retry = 0;

  constructor(options?: HtmlParseOptions) {
    this.#builder = treeBuilder(ignoreRecovery, options?.allowDeclarativeShadowRoots ?? true, false,
      options?.documentMode, "UTF-8");
  }

  write(bytes: Uint8Array): void {
    const chunk = this.#decoder.decode(bytes, { stream: true });
    this.#length += chunk.length;
    const text = this.#tail + chunk;
    if (text.length < this.#retry) {
      this.#tail = text;
      return;
    }
    tokenize(text, ignoreRecovery, undefined, this.#builder, this.#cursor);
    this.#tail = text.slice(this.#cursor.offset);
    this.#retry = this.#tail.length > 16384 ? this.#tail.length * 2 : 0;
  }

  finish(bytes: Uint8Array): DomTree {
    const last = this.#decoder.decode(bytes);
    const text = this.#tail + last;
    const raw = this.#cursor.raw;
    const start = raw ? tokenizeRawText(text, 0, raw, { push: this.#builder.consume }, ignoreRecovery,
      RCDATA_ELEMENTS.has(raw), true) : 0;
    if (start < text.length) tokenize(text.slice(start), ignoreRecovery, undefined, this.#builder, undefined, this.#cursor.attributes);
    return this.#builder.finish(this.#length + last.length);
  }
}

function determineDocumentMode(tokens: readonly Token[]): DocumentMode {
  for (const token of tokens) {
    if (token.type === "comment") continue;
    if (token.type === "characters" && /^[\t\n\f\r ]*$/.test(token.data)) continue;
    return token.type === "doctype" ? classifyDoctype(token.raw, token.closed) : "quirks";
  }
  return "quirks";
}

// ---------------------------------------------------------------------------
// Element categories (WHATWG §3.2.5 / §13.2.6 content + parser categories).
// ---------------------------------------------------------------------------

/** Void elements: never have children; closed implicitly; self-closing-ok. */
const VOID_ELEMENTS: ReadonlySet<string> = new Set([
  "area", "base", "br", "col", "embed", "hr", "img", "input",
  "link", "meta", "param", "source", "track", "wbr",
]);

/** Raw-text elements: content is verbatim, no markup, no character references. */
const RAW_TEXT_ELEMENTS: ReadonlySet<string> = new Set(["script", "style"]);

/** Escapable raw-text (RCDATA) elements: verbatim markup, but entities decode. */
const RCDATA_ELEMENTS: ReadonlySet<string> = new Set(["textarea", "title"]);

/**
 * Elements whose END tag is optional (HTML §13.1.1). Leaving one of these open
 * at EOF is valid HTML, so it does NOT count as a recovery; any OTHER element
 * left open is a genuine "unclosed-element" error.
 */
const OPTIONAL_END_TAG: ReadonlySet<string> = new Set([
  "html", "head", "body", "p", "li", "dd", "dt", "option", "optgroup",
  "thead", "tbody", "tfoot", "tr", "td", "th", "colgroup", "caption",
]);

/**
 * Elements auto-closed by "generate implied end tags". Used both when closing a
 * `<p>` and when a later end tag legitimately closes terser optional children
 * (e.g. `</ul>` closing an open `<li>`).
 */
const IMPLIED_END_TAGS: ReadonlySet<string> = new Set([
  "dd", "dt", "li", "optgroup", "option", "p", "rb", "rp", "rt", "rtc",
]);

/**
 * Start tags that close an open `<p>` (HTML "in body" insertion mode). Seeing
 * any of these while a `<p>` is in button scope auto-closes that `<p>`.
 */
const P_CLOSING_START_TAGS: ReadonlySet<string> = new Set([
  "address", "article", "aside", "blockquote", "center", "details", "dialog",
  "dir", "div", "dl", "fieldset", "figcaption", "figure", "footer", "header",
  "hgroup", "main", "menu", "nav", "ol", "p", "section", "summary", "ul",
  "h1", "h2", "h3", "h4", "h5", "h6", "hr", "pre", "table", "form",
]);

/**
 * Boundary elements for "button scope" lookups (HTML "has an element in button
 * scope"). Scanning the open-element stack for a `<p>` stops at any of these.
 */
const BUTTON_SCOPE_BOUNDARIES: ReadonlySet<string> = new Set([
  "html", "table", "caption", "td", "th", "marquee", "object",
  "template", "button", "applet", "#shadow-root",
]);

/**
 * Built-in elements that may host a shadow root (DOM "valid shadow host
 * name"), plus any valid custom element name. `html` is intentionally absent.
 */
const SHADOW_HOST_TAGS: ReadonlySet<string> = new Set([
  "article", "aside", "blockquote", "body", "div", "footer",
  "h1", "h2", "h3", "h4", "h5", "h6", "header", "main", "nav",
  "p", "section", "span",
]);

/** Hyphenated SVG/MathML names that are not custom elements (HTML §4.13). */
const CE_RESERVED_NAMES: ReadonlySet<string> = new Set([
  "annotation-xml", "color-profile", "font-face", "font-face-src",
  "font-face-uri", "font-face-format", "font-face-name", "missing-glyph",
]);

const FOREIGN_HTML_START_TAGS = new Set([
  "b", "big", "blockquote", "body", "br", "center", "code", "dd", "div", "dl", "dt", "em", "embed",
  "h1", "h2", "h3", "h4", "h5", "h6", "head", "hr", "i", "img", "li", "listing", "menu", "meta",
  "nobr", "ol", "p", "pre", "ruby", "s", "small", "span", "strong", "strike", "sub", "sup", "table",
  "tt", "u", "ul", "var",
]);
const SVG_HTML_INTEGRATION_TAGS = new Set(["foreignObject", "desc", "title"]);
const MATH_TEXT_INTEGRATION_TAGS = new Set(["mi", "mo", "mn", "ms", "mtext"]);
const SVG_TAG_CASE = new Map([
  "altGlyph", "altGlyphDef", "altGlyphItem", "animateColor", "animateMotion", "animateTransform", "clipPath", "feBlend",
  "feColorMatrix", "feComponentTransfer", "feComposite", "feConvolveMatrix", "feDiffuseLighting", "feDisplacementMap",
  "feDistantLight", "feDropShadow", "feFlood", "feFuncA", "feFuncB", "feFuncG", "feFuncR", "feGaussianBlur", "feImage",
  "feMerge", "feMergeNode", "feMorphology", "feOffset", "fePointLight", "feSpecularLighting", "feSpotLight", "feTile",
  "feTurbulence", "foreignObject", "glyphRef", "linearGradient", "radialGradient", "textPath",
].map(name => [name.toLowerCase(), name]));
const SVG_ATTRIBUTE_CASE = new Map([
  "attributeName", "attributeType", "baseFrequency", "baseProfile", "calcMode", "clipPathUnits", "diffuseConstant", "edgeMode",
  "filterUnits", "glyphRef", "gradientTransform", "gradientUnits", "kernelMatrix", "kernelUnitLength", "keyPoints", "keySplines",
  "keyTimes", "lengthAdjust", "limitingConeAngle", "markerHeight", "markerUnits", "markerWidth", "maskContentUnits", "maskUnits",
  "numOctaves", "pathLength", "patternContentUnits", "patternTransform", "patternUnits", "pointsAtX", "pointsAtY", "pointsAtZ",
  "preserveAlpha", "preserveAspectRatio", "primitiveUnits", "refX", "refY", "repeatCount", "repeatDur", "requiredExtensions",
  "requiredFeatures", "specularConstant", "specularExponent", "spreadMethod", "startOffset", "stdDeviation", "stitchTiles",
  "surfaceScale", "systemLanguage", "tableValues", "targetX", "targetY", "textLength", "viewBox", "viewTarget", "xChannelSelector",
  "yChannelSelector", "zoomAndPan",
].map(name => [name.toLowerCase(), name]));

function isHtmlIntegrationPoint(node: Pick<DomNode, "namespaceURI" | "tag" | "attrs">): boolean {
  return node.namespaceURI === SVG_NAMESPACE && SVG_HTML_INTEGRATION_TAGS.has(node.tag ?? "") ||
    node.namespaceURI === MATHML_NAMESPACE && node.tag === "annotation-xml" &&
      /^(text\/html|application\/xhtml\+xml)$/i.test(node.attrs?.get("encoding") ?? "");
}

function isMathTextIntegrationPoint(node: Pick<DomNode, "namespaceURI" | "tag">): boolean {
  return node.namespaceURI === MATHML_NAMESPACE && MATH_TEXT_INTEGRATION_TAGS.has(node.tag ?? "");
}

function opensInForeignNamespace(parent: Pick<DomNode, "namespaceURI" | "tag" | "attrs">, name: string): boolean {
  if (parent.namespaceURI === undefined || parent.namespaceURI === HTML_NAMESPACE || isHtmlIntegrationPoint(parent)) return false;
  if (parent.namespaceURI === MATHML_NAMESPACE && parent.tag === "annotation-xml" && name === "svg") return false;
  return !isMathTextIntegrationPoint(parent) || name === "mglyph" || name === "malignmark";
}

/** HTML valid custom element name (ASCII-lower start, contains `-`, not reserved). */
function isValidCustomElementName(local: string): boolean {
  if (local.length === 0 || CE_RESERVED_NAMES.has(local)) return false;
  const first = local.codePointAt(0) ?? 0;
  if (first < 0x61 || first > 0x7a) return false;
  let hasHyphen = false;
  for (let i = 0; i < local.length; ) {
    const cp = local.codePointAt(i) ?? 0;
    if (cp >= 0x41 && cp <= 0x5a) return false;
    if (cp === 0x2d) hasHyphen = true;
    if (cp === 0 || cp === 0x2f || cp === 0x3e || cp === 0x09 || cp === 0x0a || cp === 0x0c || cp === 0x0d || cp === 0x20) {
      return false;
    }
    i += cp > 0xffff ? 2 : 1;
  }
  return hasHyphen;
}

function isShadowHostTag(tag: string): boolean {
  return SHADOW_HOST_TAGS.has(tag) || isValidCustomElementName(tag);
}

/**
 * `shadowrootmode` is an enumerated attribute: only the ASCII
 * case-insensitive keywords `open` and `closed` attach a shadow root.
 * Anything else (missing, empty, unknown) is the none state.
 */
function declarativeShadowMode(attrs: ReadonlyMap<string, string>): "open" | "closed" | null {
  const raw = attrs.get("shadowrootmode");
  if (raw === undefined) return null;
  const value = raw.toLowerCase();
  if (value === "open" || value === "closed") return value;
  return null;
}

/** Shadow-root attributes recorded on the `#shadow-root` node (not the template). */
function declarativeShadowAttrs(
  attrs: ReadonlyMap<string, string>,
  mode: "open" | "closed",
): Map<string, string> {
  const out = new Map<string, string>();
  out.set("mode", mode);
  if (attrs.has("shadowrootdelegatesfocus")) out.set("delegatesFocus", "true");
  if (attrs.has("shadowrootserializable")) out.set("serializable", "true");
  if (attrs.has("shadowrootclonable")) out.set("clonable", "true");
  const assignment = attrs.get("shadowrootslotassignment");
  out.set(
    "slotAssignment",
    assignment !== undefined && assignment.toLowerCase() === "manual" ? "manual" : "named",
  );
  if (attrs.has("shadowrootcustomelementregistry")) out.set("customElementRegistry", "");
  return out;
}

/** Whitespace characters that terminate a tag/attribute name (HTML §13.2.5). */
function isSpace(ch: string): boolean {
  return ch === " " || ch === "\t" || ch === "\n" || ch === "\r" || ch === "\f";
}

/** A tag name must start with an ASCII letter (HTML "tag open state"). */
function isAsciiAlpha(ch: string): boolean {
  return (ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z");
}

// ===========================================================================
// Stage 1: Tokenizer (HTML §13.2.5 tokenization, character-by-character).
// ===========================================================================

/** A start tag token (`<div …>` / `<br …/>`). */
interface StartTagToken {
  readonly type: "start";
  readonly name: string;
  readonly attrs: ReadonlyMap<string, string>;
  readonly selfClosing: boolean;
  readonly position: number;
}

/** An end tag token (`</div>`). */
interface EndTagToken {
  readonly type: "end";
  readonly name: string;
  readonly position: number;
}

/** A run of character data (already entity-decoded for non-raw content). */
interface CharactersToken {
  readonly type: "characters";
  readonly data: string;
  readonly position: number;
}

/** A comment token. `bogus` marks `<! … >` / `<? … >` recovered as a comment. */
interface CommentToken {
  readonly type: "comment";
  readonly data: string;
  readonly position: number;
}

/** A DOCTYPE token (no node is emitted for it; kept so the driver can skip it). */
interface DoctypeToken {
  readonly type: "doctype";
  readonly position: number;
  readonly closed: boolean;
  /** The raw DOCTYPE contents between `<!` and `>` (e.g. `doctype html`). */
  readonly raw: string;
}

type Token =
  | StartTagToken
  | EndTagToken
  | CharactersToken
  | CommentToken
  | DoctypeToken;

/** Signature of the recovery-recording callback threaded through both stages. */
type RecordRecovery = (kind: RecoveryKind, position: number, tag?: string) => void;

interface StartPattern {
  prefix: string;
  tag: string;
  attribute: string | undefined;
  quote: string;
}

function tokenAttributes() {
  return { empty: sealedAttributes(new Map<string, string>()), classes: new Map<string, ReadonlyMap<string, string>>(),
    starts: [] as (StartPattern | undefined)[] };
}

function rememberStart(html: string, start: number, token: StartTagToken, patterns: (StartPattern | undefined)[]): void {
  const tag = token.name;
  if (token.selfClosing || token.attrs.size > 1 || !directElement(tag)) return;
  let prefix = "<" + tag;
  const attribute = token.attrs.size ? token.attrs.keys().next().value : undefined;
  let quote = "";
  if (attribute !== undefined) {
    if (attribute === "class" || attribute.length > 32) return;
    prefix += " " + attribute + "=";
    quote = html[start + prefix.length] ?? "";
    if (quote !== '"' && quote !== "'") return;
    prefix += quote;
  } else prefix += ">";
  if (html.startsWith(prefix, start)) patterns[tag.charCodeAt(0)] = { prefix, tag, attribute, quote };
}

function directElement(name: string): boolean {
  return name === "a" || name === "span" || name === "strong" || name === "em" || name === "code" ||
    name === "b" || name === "li" || name === "i" || name === "small" || name === "label" || name === "time";
}

/**
 * Run the HTML tokenizer over `html`, returning the token stream. The tree
 * builder decides RAWTEXT/RCDATA transitions, so the tokenizer exposes a hook
 * via the returned tokens: when a start tag for a raw-text/RCDATA element is
 * emitted, this function itself switches the relevant state (it knows the
 * element categories), keeping a single pass.
 */
function tokenize(html: string, record: RecordRecovery, scan?: { final: boolean; afterScript: number; scriptEnd: number },
  builder?: ReturnType<typeof treeBuilder>, cursor?: TokenCursor,
  attributes = cursor?.attributes ?? tokenAttributes()): Token[] {
  const partial = cursor !== undefined || scan?.final === false;
  const tokens: Token[] = [];
  const sink = builder ? { push: builder.consume } : tokens;
  const len = html.length;
  let i = 0;
  if (cursor?.raw) {
    const raw = cursor.raw;
    delete cursor.raw;
    i = tokenizeRawText(html, 0, raw, sink, record, RCDATA_ELEMENTS.has(raw), false, cursor);
    if (cursor.raw) return tokens;
  }

  /** Accumulator for the current run of character data. */
  let textStart = -1;
  let textBuf = "";

  const flushText = (): void => {
    if (textBuf.length > 0) {
      if (builder) builder.characters(textBuf);
      else tokens.push({ type: "characters", data: textBuf, position: textStart });
    }
    textBuf = "";
    textStart = -1;
  };

  const pushText = (s: string, at: number): void => {
    if (s.length === 0) return;
    if (textStart === -1) textStart = at;
    textBuf += s;
  };

  while (i < len) {
    const ch = html[i] ?? "";

    if (ch !== "<") {
      // ---- data state: consume a run up to the next '<' -------------------
      const nextTag = html.indexOf("<", i + 1);
      const j = nextTag < 0 ? len : nextTag;
      if (cursor && j === len) break;
      let text = html.slice(i, j);
      if (scan?.final === false && j === len) text = text.replace(/&(?:#x[\da-f]*|#\d*|[a-z][a-z\d]*|)$/i, "");
      pushText(text.includes("&") ? decodeHTML(text) : text, i);
      i = j;
      continue;
    }

    // ch === "<": markup. Decide which construct by the next character.
    const next = html[i + 1];
    if (partial && next === undefined) break;

    if (next === "!") {
      flushText();
      if (partial && (html.startsWith("<!--", i)
        ? html.indexOf("-->", i + 4) === -1 : html.indexOf(">", i + 2) === -1)) break;
      i = tokenizeMarkupDeclaration(html, i, sink, record);
      continue;
    }

    if (next === "/") {
      flushText();
      if (builder) {
        const end = builder.closeCurrent(html, i);
        if (end !== undefined) {
          i = end;
          continue;
        }
      }
      if (partial && html.indexOf(">", i + 2) === -1) break;
      i = tokenizeEndTag(html, i, sink, record);
      continue;
    }

    if (next === "?") {
      // Bogus comment (HTML: a '?' here is a parse error → comment).
      flushText();
      record("bogus-comment", i);
      const end = html.indexOf(">", i);
      if (partial && end === -1) break;
      const stop = end === -1 ? len : end;
      sink.push({ type: "comment", data: html.slice(i + 1, stop), position: i });
      i = end === -1 ? len : end + 1;
      continue;
    }

    if (next !== undefined && isAsciiAlpha(next)) {
      flushText();
      if (builder) {
        const pattern = attributes.starts[html.charCodeAt(i + 1)];
        if (pattern && html.startsWith(pattern.prefix, i)) {
          const end = builder.openPattern(html, i + pattern.prefix.length, pattern, attributes.empty);
          if (end !== undefined) {
            i = end;
            continue;
          }
        }
      }
      const result = tokenizeStartTag(html, i, record, attributes);
      if ((scan || cursor) && !result.closed) break;
      if (builder) rememberStart(html, i, result.token, attributes.starts);
      sink.push(result.token);
      i = result.nextIndex;

      // The tokenizer owns RAWTEXT/RCDATA: after a non-self-closing raw-text or
      // escapable-raw-text start tag, consume content verbatim up to its end
      // tag (HTML §13.2.5.2 RAWTEXT/RCDATA states).
      if (!result.token.selfClosing) {
        const name = result.token.name;
        if (RAW_TEXT_ELEMENTS.has(name)) {
          const previous = tokens.length;
          i = tokenizeRawText(html, i, name, sink, record, false, !partial, cursor);
          if (cursor?.raw) return tokens;
          if (scan !== undefined && name === "script" && i > scan.afterScript &&
              tokens.length > previous && tokens.at(-1)?.type === "end" && html[i - 1] === ">") {
            scan.scriptEnd = i;
            break;
          }
        } else if (RCDATA_ELEMENTS.has(name)) {
          i = tokenizeRawText(html, i, name, sink, record, true, !partial, cursor);
          if (cursor?.raw) return tokens;
        }
      }
      continue;
    }

    // A '<' not introducing a tag/comment/declaration (e.g. "a < b"): the spec
    // emits it as a literal character and stays in the data state.
    record("invalid-tag-character", i);
    pushText("<", i);
    i += 1;
  }

  if (cursor) cursor.offset = textStart < 0 ? i : textStart;
  else flushText();
  return tokens;
}

/**
 * Tokenize a markup declaration beginning at `start` (the `<`, with `html[start
 * + 1] === "!"`): a comment (`<!-- … -->`), a DOCTYPE, or a bogus comment
 * (`<!…>`). Returns the index just past the construct.
 */
function tokenizeMarkupDeclaration(
  html: string,
  start: number,
  tokens: { push(token: Token): void },
  record: RecordRecovery,
): number {
  const len = html.length;

  if (html.startsWith("<!--", start)) {
    const end = html.indexOf("-->", start + 4);
    if (end === -1) {
      // Unterminated comment: take the rest of the input as its data.
      record("eof-in-comment", start);
      tokens.push({ type: "comment", data: html.slice(start + 4), position: start });
      return len;
    }
    tokens.push({ type: "comment", data: html.slice(start + 4, end), position: start });
    return end + 3;
  }

  // `<!DOCTYPE …>` (case-insensitive). Emitted as a doctype token; no node.
  if (/^<!doctype/i.test(html.slice(start, start + 9))) {
    const end = html.indexOf(">", start);
    const stop = end === -1 ? len : end;
    tokens.push({ type: "doctype", position: start, raw: html.slice(start + 2, stop), closed: end !== -1 });
    return end === -1 ? len : end + 1;
  }

  // Anything else after `<!` (e.g. `<![CDATA[…]]>`, `<!foo>`): bogus comment.
  record("bogus-comment", start);
  const end = html.indexOf(">", start);
  const stop = end === -1 ? len : end;
  tokens.push({ type: "comment", data: html.slice(start + 2, stop), position: start });
  return end === -1 ? len : end + 1;
}

/**
 * Tokenize an end tag beginning at `start` (the `<`, with `html[start + 1] ===
 * "/"`). Returns the index just past the closing `>`.
 */
function tokenizeEndTag(
  html: string,
  start: number,
  tokens: { push(token: Token): void },
  record: RecordRecovery,
): number {
  const len = html.length;
  const after = html[start + 2];

  if (after === ">") {
    // `</>`: missing end tag name (parse error). Per spec this is ignored.
    record("missing-end-tag-name", start);
    return start + 3;
  }

  if (after === undefined) {
    // `</` at EOF.
    record("eof-in-tag", start);
    return len;
  }

  if (!isAsciiAlpha(after)) {
    // `</1>` etc.: not a valid end tag name → bogus comment per spec.
    record("bogus-comment", start);
    const bad = html.indexOf(">", start);
    const stop = bad === -1 ? len : bad;
    tokens.push({ type: "comment", data: html.slice(start + 2, stop), position: start });
    return bad === -1 ? len : bad + 1;
  }

  let i = start + 2;
  const nameStart = i;
  while (i < len) {
    const c = html[i] ?? "";
    if (isSpace(c) || c === ">" || c === "/") break;
    i += 1;
  }
  const name = html.slice(nameStart, i).toLowerCase();

  // Skip any junk (attributes are ignored on end tags) up to '>'.
  const gt = html.indexOf(">", i);
  if (gt === -1) {
    record("eof-in-tag", start, name);
    tokens.push({ type: "end", name, position: start });
    return len;
  }
  tokens.push({ type: "end", name, position: start });
  return gt + 1;
}

/** Result of {@link tokenizeStartTag}. */
interface StartTagResult {
  readonly token: StartTagToken;
  readonly nextIndex: number;
  readonly closed: boolean;
}

/**
 * Tokenize a start tag beginning at `start` (the `<`). Implements the tag-name
 * and attribute states: lowercased name, attribute names lowercased, values
 * entity-decoded, first declaration of a duplicate attribute wins (HTML parse
 * error on the duplicate, but we keep the first quietly to match the DOM).
 */
function rejectAttributeWrite(): never {
  throw new TypeError("Parsed attributes are read-only");
}

function sealedAttributes(map: Map<string, string>): ReadonlyMap<string, string> {
  const method = { value: rejectAttributeWrite };
  return Object.freeze(Object.defineProperties(map, { set: method, delete: method, clear: method }));
}

function tokenizeStartTag(html: string, start: number, record: RecordRecovery,
  shared: { empty: ReadonlyMap<string, string>; classes: Map<string, ReadonlyMap<string, string>> }): StartTagResult {
  const len = html.length;
  let i = start + 1;

  // ---- tag name -----------------------------------------------------------
  const nameStart = i;
  while (i < len) {
    const c = html[i] ?? "";
    if (isSpace(c) || c === ">" || c === "/") break;
    i += 1;
  }
  const name = html.slice(nameStart, i).toLowerCase();
  if (html[i] === ">") {
    return { token: { type: "start", name, attrs: shared.empty, selfClosing: false, position: start },
      nextIndex: i + 1, closed: true };
  }

  let attrs: Map<string, string> | undefined;
  let selfClosing = false;

  // ---- attribute list -----------------------------------------------------
  while (i < len) {
    while (i < len && isSpace(html[i] ?? "")) i += 1;
    if (i >= len) {
      record("eof-in-tag", start, name);
      break;
    }

    const c = html[i];
    if (c === ">") {
      i += 1;
      return { token: { type: "start", name, attrs: attrs ?? shared.empty, selfClosing, position: start }, nextIndex: i, closed: true };
    }
    if (c === "/") {
      // Self-closing solidus. Spec: only meaningful right before '>'.
      i += 1;
      while (i < len && isSpace(html[i] ?? "")) i += 1;
      if (html[i] === ">") {
        selfClosing = true;
        i += 1;
        return {
          token: { type: "start", name, attrs: attrs ?? shared.empty, selfClosing, position: start },
          nextIndex: i,
          closed: true,
        };
      }
      // A stray '/' not before '>': treat as an attribute-name boundary.
      selfClosing = true;
      continue;
    }

    // ---- attribute name ---------------------------------------------------
    const attrNameStart = i;
    while (i < len) {
      const a = html[i] ?? "";
      if (isSpace(a) || a === "=" || a === ">" || a === "/") break;
      i += 1;
    }
    const attrName = html.slice(attrNameStart, i).toLowerCase();

    // ---- optional value ---------------------------------------------------
    while (i < len && isSpace(html[i] ?? "")) i += 1;
    let value = "";
    let hasValue = false;
    if (html[i] === "=") {
      hasValue = true;
      i += 1;
      while (i < len && isSpace(html[i] ?? "")) i += 1;
      const quote = html[i];
      if (quote === '"' || quote === "'") {
        const valueStart = i + 1;
        const close = html.indexOf(quote, valueStart);
        const valueEnd = close === -1 ? len : close;
        value = html.slice(valueStart, valueEnd);
        if (value.includes("&")) value = decodeHTMLAttribute(value);
        if (close === -1) record("eof-in-tag", start, name);
        i = close === -1 ? len : close + 1;
      } else {
        const valueStart = i;
        while (i < len) {
          const v = html[i] ?? "";
          if (isSpace(v) || v === ">") break;
          i += 1;
        }
        value = html.slice(valueStart, i);
        if (value.includes("&")) value = decodeHTMLAttribute(value);
      }
    }

    if (!attrs && attrName === "class" && value.length <= 128 && html[i] === ">") {
      let cached = shared.classes.get(value);
      if (!cached && shared.classes.size < 64) {
        cached = sealedAttributes(new Map([["class", value]]));
        shared.classes.set(value, cached);
      }
      if (cached) return { token: { type: "start", name, attrs: cached, selfClosing, position: start },
        nextIndex: i + 1, closed: true };
    }
    if (attrName.length > 0 && !attrs?.has(attrName)) {
      // A valueless attribute carries the empty string (HTML boolean attr).
      (attrs ??= new Map<string, string>()).set(attrName, hasValue ? value : "");
    }
  }

  // Reached EOF inside the tag.
  return { token: { type: "start", name, attrs: attrs ?? shared.empty, selfClosing, position: start }, nextIndex: len, closed: false };
}

/**
 * Consume RAWTEXT / RCDATA content for `name` starting at `start`, up to its
 * matching `</name>` end tag (case-insensitive). Emits a characters token for
 * the content (entity-decoded only for RCDATA) and the end tag token. Returns
 * the index just past the end tag (or EOF).
 */
function tokenizeRawText(
  html: string,
  start: number,
  name: string,
  tokens: { push(token: Token): void },
  record: RecordRecovery,
  decodeRefs: boolean,
  final: boolean,
  cursor?: TokenCursor,
): number {
  const len = html.length;
  const tag = new RegExp(`</${name}(?=[\\t\\n\\f\\r />])`, "gi");
  tag.lastIndex = start;
  const idx = tag.exec(html)?.index ?? -1;
  const gt = idx === -1 ? -1 : html.indexOf(">", idx);

  if (gt === -1) {
    if (!final) {
      if (cursor) {
        cursor.raw = name;
        cursor.offset = start;
      }
      return len;
    }
    // No end tag before EOF: take the rest as content, leave element open.
    const content = html.slice(start);
    if (content.length > 0) {
      tokens.push({
        type: "characters",
        data: decodeRefs ? decodeHTML(content) : content,
        position: start,
      });
    }
    record("eof-in-tag", start, name);
    return len;
  }

  const content = html.slice(start, idx);
  if (content.length > 0) {
    tokens.push({
      type: "characters",
      data: decodeRefs ? decodeHTML(content) : content,
      position: start,
    });
  }
  tokens.push({ type: "end", name, position: idx });
  return gt + 1;
}

// ===========================================================================
// Stage 2: Tree construction (HTML §13.2.6 — stack of open elements, implied
// end tags, optional-tag auto-closing, error recovery).
// ===========================================================================

/** A node under construction. Optional fields are populated per `kind`. */
interface MutableNode {
  readonly id: NodeId;
  readonly kind: DomNodeKind;
  tag?: string;
  namespaceURI?: string;
  attrs?: ReadonlyMap<string, string>;
  text?: string;
  children: NodeId[];
  readonly parent: NodeId | null;
  /** Host only: side-attached `#shadow-root` (never listed in `children`). */
  shadow?: NodeId;
  documentType?: DocumentTypeData;
  /** Set on a `#shadow-root` opened by `<template shadowrootmode>`. `</template>` pops it. */
  declarativeTemplate?: boolean;
}

/**
 * Build the DomTree from the token stream. Maintains the stack of open
 * elements (index 0 is always the `document` root, so the stack never empties);
 * the element at the top is the current insertion point.
 *
 * @param tokens   the token stream from {@link tokenize}.
 * @param eofPos   the source length (position attributed to EOF recoveries).
 * @param record   the recovery-recording callback.
 */
function buildTree(
  tokens: Token[] | string,
  eofPos: number,
  record: RecordRecovery,
  allowDeclarativeShadowRoots: boolean,
  fragment: boolean,
  documentMode: DocumentMode | undefined,
  documentEncoding?: string,
  context?: HtmlParseOptions["fragmentContext"],
  candidates?: StartTagToken[],
  target?: Map<NodeId, DomNode>,
): DomTree {
  const builder = treeBuilder(record, allowDeclarativeShadowRoots, fragment, documentMode, documentEncoding, context, candidates);
  if (typeof tokens === "string") tokenize(tokens, record, undefined, builder);
  else {
    for (const token of tokens) builder.consume(token);
    tokens.length = 0;
  }
  return builder.finish(eofPos, target);
}

function treeBuilder(record: RecordRecovery, allowDeclarativeShadowRoots: boolean, fragment: boolean,
  documentMode: DocumentMode | undefined, documentEncoding?: string,
  context?: HtmlParseOptions["fragmentContext"], candidates?: StartTagToken[]) {
  const nodes: MutableNode[] = [];
  const impliedAttributes = sealedAttributes(new Map<string, string>());

  const create = (kind: DomNodeKind, parent: NodeId | null): MutableNode => {
    const id = nodeId(nodes.length);
    const node: MutableNode = kind === "text" || kind === "comment"
      ? { id, kind, text: "", children: noChildren, parent }
      : kind === "element"
        ? { id, kind, tag: "", attrs: impliedAttributes, children: noChildren, parent }
        : { id, kind, children: [], parent };
    nodes.push(node);
    return node;
  };

  const root = create("document", null);
  const stack: MutableNode[] = [root];
  const top = (): MutableNode => stack[stack.length - 1] ?? root;

  const appendChildTo = (parent: MutableNode, kind: DomNodeKind): MutableNode => {
    const node = create(kind, parent.id);
    const list = parent.children;
    if (!list.length) parent.children = [node.id];
    else if (list.length === 1) parent.children = [list[0]!, node.id];
    else list.push(node.id);
    return node;
  };

  /**
   * Index of the nearest open `name`, or -1 when none exists before a
   * `<template>` / declarative shadow root. Those are "in scope" boundaries:
   * an end tag inside a shadow tree must not close the host's ancestors.
   */
  const nearestInTemplateScope = (name: string): number => {
    for (let k = stack.length - 1; k >= 1; k -= 1) {
      const tag = stack[k]?.tag;
      if (tag?.toLowerCase() === name) return k;
      if (tag === "template" || tag === "#shadow-root") return -1;
    }
    return -1;
  };

  /**
   * Attach a declarative shadow root to the current element and push it as
   * the insertion parent. Returns false when the template must be inserted
   * as an ordinary `<template>` (flag off, mode none, host already has a
   * shadow, or the host cannot have one). The template element itself is
   * not inserted — its contents are the shadow root (HTML §13.2.6.4.7).
   */
  const tryAttachDeclarativeShadow = (token: StartTagToken): boolean => {
    if (!allowDeclarativeShadowRoots) return false;
    const mode = declarativeShadowMode(token.attrs);
    if (mode === null) return false;
    const host = top();
    if (host.kind !== "element" || host.tag === undefined || host.tag === "#shadow-root") return false;
    if (host.namespaceURI !== undefined && host.namespaceURI !== HTML_NAMESPACE) return false;
    if (host.shadow !== undefined || !isShadowHostTag(host.tag)) return false;
    const shadow = create("element", host.id);
    shadow.tag = "#shadow-root";
    shadow.declarativeTemplate = true;
    shadow.attrs = declarativeShadowAttrs(token.attrs, mode);
    host.shadow = shadow.id;
    stack.push(shadow);
    return true;
  };

  /** "Has a `<p>` in button scope" (HTML scope rules, used for p auto-close). */
  const hasParagraphInButtonScope = (): boolean => {
    for (let k = stack.length - 1; k >= 1; k -= 1) {
      const el = stack[k];
      if (el === undefined) continue;
      if (el.tag === "p") return true;
      if (el.tag !== undefined && BUTTON_SCOPE_BOUNDARIES.has(el.tag)) return false;
    }
    return false;
  };

  /**
   * Pop the stack down to (and including) the nearest element named `name`.
   * Records a `mismatched-end-tag` recovery for each intervening element that
   * is force-closed. Returns true if a match was found.
   */
  const closeNamedElement = (name: string, position: number): boolean => {
    let target = -1;
    for (let k = stack.length - 1; k >= 1; k -= 1) {
      if (stack[k]?.tag?.toLowerCase() === name) {
        target = k;
        break;
      }
    }
    if (target === -1) return false;
    // Anything above the target was left open by malformed nesting — unless it
    // is an optional-end-tag element legitimately closed by this ancestor's end
    // tag (e.g. `</ul>` closing an open `<li>`, `</table>` closing `<tr>`/`<td>`),
    // which is valid HTML and recorded as no recovery.
    for (let k = stack.length - 1; k > target; k -= 1) {
      const el = stack[k];
      if (el?.tag !== undefined && !OPTIONAL_END_TAG.has(el.tag)) {
        record("mismatched-end-tag", position, el.tag);
      }
    }
    stack.length = target;
    return true;
  };

  /** Generate implied end tags (optionally except `keep`) — HTML §13.2.6. */
  const generateImpliedEndTags = (keep?: string): void => {
    while (stack.length > 1) {
      const el = top();
      if (el.tag !== undefined && el.tag !== keep && IMPLIED_END_TAGS.has(el.tag)) {
        stack.pop();
      } else {
        break;
      }
    }
  };

  /** Auto-close an open `<p>` (in button scope) before a block-level start. */
  const closeParagraphIfOpen = (): void => {
    if (hasParagraphInButtonScope()) {
      generateImpliedEndTags("p");
      // Pop up to and including the <p>.
      while (stack.length > 1) {
        const popped = stack.pop();
        if (popped?.tag === "p") break;
      }
    }
  };

  /**
   * Optional-tag auto-closing on a NEW start tag (HTML §13.1.1): a sibling
   * `<li>`, `<dd>`/`<dt>`, `<option>`, table row/cell, etc. closes the open one.
   * This is VALID HTML, so it is performed silently (no recovery recorded).
   */
  const autoCloseForStartTag = (name: string): void => {
    const current = top().tag;
    if (current === undefined) return;

    if (name === "li" && current === "li") {
      stack.pop();
      return;
    }
    if ((name === "dd" || name === "dt") && (current === "dd" || current === "dt")) {
      stack.pop();
      return;
    }
    if (name === "option" && current === "option") {
      stack.pop();
      return;
    }
    if (name === "optgroup" && (current === "option" || current === "optgroup")) {
      if (current === "option") stack.pop();
      if (top().tag === "optgroup") stack.pop();
      return;
    }
    const cell = name === "td" || name === "th";
    const row = name === "tr";
    const section = ["thead", "tbody", "tfoot", "caption", "colgroup", "col"].includes(name);
    if (cell || row || section) {
      for (let k = stack.length - 1; k >= 1; k--) {
        const tag = stack[k]?.tag;
        if (tag === "table" || tag === "template" || tag === "#shadow-root") break;
        if (tag === "td" || tag === "th" || (row || section) && tag === "tr" ||
          section && ["thead", "tbody", "tfoot", "caption"].includes(tag ?? "") ||
          name !== "col" && tag === "colgroup") stack.length = k;
      }
      return;
    }

    if (P_CLOSING_START_TAGS.has(name)) {
      closeParagraphIfOpen();
    }
  };

  const inDocumentHead = (): boolean => {
    const head = top();
    if (fragment || head.tag !== "head" || head.parent === null) return false;
    const parent = nodes[head.parent];
    return parent === root || (parent?.tag === "html" && parent.parent === root.id);
  };
  let canInsertDoctype = !fragment;
  const characters = (data: string): void => {
    if ((canInsertDoctype || !fragment && documentMode === undefined) && /[^\t\n\f\r ]/.test(data)) {
      canInsertDoctype = false;
      if (!fragment) documentMode ??= "quirks";
    }
    if (inDocumentHead()) {
      const firstContent = data.search(/[^\t\n\f\r ]/);
      if (firstContent !== -1) {
        if (firstContent > 0) appendChildTo(top(), "text").text = data.slice(0, firstContent);
        stack.pop();
        data = data.slice(firstContent);
      }
    }
    appendChildTo(top(), "text").text = data;
  };
  const openPattern = (html: string, end: number, pattern: StartPattern,
    empty: ReadonlyMap<string, string>): number | undefined => {
    const parent = top();
    const { tag, attribute, quote } = pattern;
    if (parent === root || parent.namespaceURI !== undefined || parent.tag === "head" ||
        tag === "li" && parent.tag === "li") return;
    let attrs = empty;
    if (attribute !== undefined) {
      const close = html.indexOf(quote, end);
      if (close === -1 || html[close + 1] !== ">") return;
      const value = html.slice(end, close);
      attrs = new Map<string, string>().set(attribute, value.includes("&") ? decodeHTMLAttribute(value) : value);
      end = close + 2;
    }
    const element = appendChildTo(parent, "element");
    element.tag = tag;
    element.attrs = attrs;
    const next = html.indexOf("<", end);
    if (next >= end && html[next + 1] === "/" && html[next + tag.length + 2] === ">" && html.startsWith(tag, next + 2)) {
      if (next > end) {
        const text = html.slice(end, next);
        appendChildTo(element, "text").text = text.includes("&") ? decodeHTML(text) : text;
      }
      return next + tag.length + 3;
    }
    stack.push(element);
    return end;
  };
  const closeCurrent = (html: string, start: number): number | undefined => {
    const current = top();
    const name = current.tag;
    if (!name || current.namespaceURI !== undefined || name === "template" || current.declarativeTemplate ||
        name === "head" || html[start + 2 + name.length] !== ">" || !html.startsWith(name, start + 2)) return;
    stack.pop();
    return start + 3 + name.length;
  };
  const consume = (token: Token): void => {
    if (!fragment && documentMode === undefined && token.type !== "comment" &&
        (token.type !== "characters" || /[^\t\n\f\r ]/.test(token.data))) {
      documentMode = token.type === "doctype" ? classifyDoctype(token.raw, token.closed) : "quirks";
    }
    if (candidates) {
      if (token.type === "end" && token.name === "head") candidates = undefined;
      else if (token.type === "start" && token.name === "meta") candidates.push(token);
    }
    switch (token.type) {
      case "doctype":
        if (canInsertDoctype) appendChildTo(root, "doctype").documentType = parseDocumentType(token.raw);
        canInsertDoctype = false;
        break;

      case "characters":
        characters(token.data);
        break;

      case "comment": {
        const node = appendChildTo(top(), "comment");
        node.text = token.data;
        break;
      }

      case "start": {
        canInsertDoctype = false;
        if (inDocumentHead()) {
          if (token.name === "head") {
            record("unexpected-start-tag", token.position, token.name);
            break;
          }
          if (startsDocumentBody(token.name)) stack.pop();
        }
        const parent = top() === root ? context ?? root : top();
        if (parent.namespaceURI === undefined && directElement(token.name) && (token.name !== "li" || top().tag !== "li")) {
          const child = appendChildTo(top(), "element");
          child.tag = token.name;
          child.attrs = token.attrs;
          if (!token.selfClosing) stack.push(child);
          break;
        }
        let foreign = opensInForeignNamespace(parent, token.name);
        if (foreign && (FOREIGN_HTML_START_TAGS.has(token.name) ||
            token.name === "font" && (token.attrs.has("color") || token.attrs.has("face") || token.attrs.has("size")))) {
          record("unexpected-start-tag", token.position, token.name);
          while (top() !== root && opensInForeignNamespace(top(), token.name)) stack.pop();
          foreign = false;
        }
        if (!foreign) autoCloseForStartTag(token.name);

        // HTML5 tree construction: row/cell content inside <table> is adopted
        // by an implied <tbody> ("in table" → "in table body" insertion mode).
        if (
          !foreign && (token.name === "tr" || token.name === "td" || token.name === "th") &&
          (top() === root ? context?.tag : top().tag) === "table"
        ) {
          const tbody = appendChildTo(top(), "element");
          tbody.tag = "tbody";
          stack.push(tbody);
        }
        if (!foreign && (token.name === "td" || token.name === "th") &&
          ["thead", "tbody", "tfoot"].includes((top() === root ? context?.tag : top().tag) ?? "")) {
          const row = appendChildTo(top(), "element");
          row.tag = "tr";
          stack.push(row);
        }
        if (!foreign && token.name === "col" && (top() === root ? context?.tag : top().tag) === "table") {
          const group = appendChildTo(top(), "element");
          group.tag = "colgroup";
          stack.push(group);
        }

        if (!foreign && token.name === "template" && tryAttachDeclarativeShadow(token)) {
          // The shadow root is the open element. A trailing `/>` is ignored
          // for non-void elements (HTML tokenization): content continues
          // until `</template>`.
          break;
        }

        const el = appendChildTo(top(), "element");
        el.tag = token.name;
        el.attrs = token.attrs;
        if (foreign) el.namespaceURI = parent.namespaceURI!;
        else if (token.name === "svg") el.namespaceURI = SVG_NAMESPACE;
        else if (token.name === "math") el.namespaceURI = MATHML_NAMESPACE;
        if (el.namespaceURI === SVG_NAMESPACE) {
          el.tag = SVG_TAG_CASE.get(token.name) ?? token.name;
          el.attrs = new Map([...token.attrs].map(([name, value]) => [SVG_ATTRIBUTE_CASE.get(name) ?? name, value]));
        } else if (el.namespaceURI === MATHML_NAMESPACE && token.attrs.has("definitionurl")) {
          el.attrs = new Map([...token.attrs].map(([name, value]) => [name === "definitionurl" ? "definitionURL" : name, value]));
        }

        // `<template>` is not void; a solidus does not close it.
        if ((VOID_ELEMENTS.has(token.name) || token.selfClosing) && token.name !== "template") {
          // Childless; never pushed onto the open-element stack.
          break;
        }
        // Ordinary, raw-text, and RCDATA elements all push onto the stack. For
        // raw-text/RCDATA the tokenizer has already emitted this element's
        // verbatim content as a characters token followed by its end tag, so
        // the content attaches as a child and the end tag pops it normally.
        stack.push(el);
        break;
      }

      case "end": {
        canInsertDoctype = false;
        const name = token.name;
        if ((name === "p" || name === "br") && opensInForeignNamespace(top(), name)) {
          record("stray-end-tag", token.position, name);
          while (top() !== root && opensInForeignNamespace(top(), name)) stack.pop();
          if (name === "br" || nearestInTemplateScope("p") === -1) {
            const element = appendChildTo(top(), "element");
            element.tag = name;
            element.attrs = new Map();
            break;
          }
        }
        if (inDocumentHead() && (name === "body" || name === "html" || name === "br")) stack.pop();

        if (VOID_ELEMENTS.has(name)) {
          // `</br>`, `</img>`, … — void elements are never open.
          record("end-tag-for-void-element", token.position, name);
          break;
        }

        if (name === "template") {
          let target = -1;
          for (let k = stack.length - 1; k >= 1; k -= 1) {
            const el = stack[k];
            if (el?.tag === "template" || el?.declarativeTemplate === true) {
              target = k;
              break;
            }
          }
          if (target === -1) {
            record("stray-end-tag", token.position, name);
            break;
          }
          for (let k = stack.length - 1; k > target; k -= 1) {
            const el = stack[k];
            if (el?.tag !== undefined && el.tag !== "#shadow-root" && !OPTIONAL_END_TAG.has(el.tag)) {
              record("mismatched-end-tag", token.position, el.tag);
            }
          }
          stack.length = target;
          break;
        }

        if (top().tag === name) {
          stack.pop();
          break;
        }
        if (nearestInTemplateScope(name) === -1) {
          // Stray, or a match that sits outside the open template/shadow.
          record("stray-end-tag", token.position, name);
          break;
        }

        // Closing a `<p>`/`<li>`/… first generates implied end tags.
        generateImpliedEndTags(name);
        closeNamedElement(name, token.position);
        break;
      }

      default: {
        // Exhaustiveness guard: every token kind is handled above.
        const _exhaustive: never = token;
        return _exhaustive;
      }
    }
  };
  function finish(eofPos: number, target?: Map<NodeId, DomNode>): DomTree {
    // ---- EOF: close everything still open -----------------------------------
    for (let k = stack.length - 1; k >= 1; k -= 1) {
      const el = stack[k];
      if (el?.declarativeTemplate === true) {
        record("unclosed-element", eofPos, "template");
        continue;
      }
      if (el?.tag !== undefined && !OPTIONAL_END_TAG.has(el.tag)) {
        record("unclosed-element", eofPos, el.tag);
      }
    }

    if (!fragment) synthesizeDocumentStructure(root, nodes);

    return freezeTree(root.id, nodes, fragment ? undefined : documentMode ?? "quirks", documentEncoding, target);
  }
  return { consume, characters, openPattern, closeCurrent, finish };
}

/** Elements that belong in `<head>` when they appear before body content. */
const HEAD_ELEMENTS: ReadonlySet<string> = new Set([
  "base",
  "basefont",
  "bgsound",
  "link",
  "meta",
  "noframes",
  "noscript",
  "script",
  "style",
  "template",
  "title",
]);

function startsDocumentBody(tag: string): boolean {
  return tag !== "html" && tag !== "head" && !HEAD_ELEMENTS.has(tag);
}

/**
 * Normalize the finished tree to the HTML5 document outline: every document
 * ends up as document → html → [head?, body?], exactly what the "in head"/
 * "in body" insertion modes build for a browser. Documents that already spell
 * out their structure are untouched except for misplaced siblings (moved to
 * `<body>`); documents written without the wrapper get it synthesized, so
 * `document.body` / `document.head` exist everywhere.
 */
function synthesizeDocumentStructure(root: MutableNode, nodes: MutableNode[]): void {
  // `parent` is readonly in the IR-facing type; synthesis owns the tree until
  // it freezes, so re-parenting goes through this writable view.
  const mutableParent = (node: MutableNode): { parent: NodeId | null } => node;
  const appendNode = (parent: MutableNode, node: MutableNode): void => {
    mutableParent(node).parent = parent.id;
    if (parent.children.length) parent.children.push(node.id);
    else parent.children = [node.id];
  };
  const createElement = (tag: string, parent: MutableNode): MutableNode => {
    const node: MutableNode = { id: nodeId(nodes.length), kind: "element", tag, children: [], parent: parent.id };
    nodes.push(node);
    if (parent.children.length) parent.children.push(node.id);
    else parent.children = [node.id];
    return node;
  };

  const existing = root.children.find(id => nodes[id]?.tag === "html");
  const html = existing === undefined ? createElement("html", root) : nodes[existing]!;
  if (!html.children.length) html.children = [];
  const outside: MutableNode[] = [];
  let kept = 0;
  for (const id of root.children) {
    const child = nodes[id]!;
    if (child === html || child.kind === "comment" || child.kind === "doctype") root.children[kept++] = id;
    else if (existing === undefined) appendNode(html, child);
    else outside.push(child);
  }
  root.children.length = kept;

  let head: MutableNode | undefined;
  let body: MutableNode | undefined;
  for (const id of html.children) {
    const child = nodes[id]!;
    if (child.tag === "head") head ??= child;
    if (child.tag === "body") body ??= child;
    if (head && body) break;
  }
  if (!head) {
    head = createElement("head", html);
    html.children.pop();
    html.children.unshift(head.id);
  }
  body ??= createElement("body", html);
  let bodyStarted = false;
  kept = 0;
  for (const id of html.children) {
    const stray = nodes[id]!;
    if (stray === head || stray === body || stray.kind === "comment") {
      html.children[kept++] = id;
      if (stray === body) bodyStarted = true;
    } else if (!bodyStarted && stray.kind === "element" && HEAD_ELEMENTS.has(stray.tag ?? "")) {
      appendNode(head, stray);
    } else {
      if (stray.kind === "element" || /[^\t\n\f\r ]/.test(stray.text ?? "")) bodyStarted = true;
      appendNode(body, stray);
    }
  }
  html.children.length = kept;
  for (const node of outside) {
    appendNode(node.kind === "element" && HEAD_ELEMENTS.has(node.tag ?? "") ? head : body, node);
  }

  const mergeAdjacentTextIn = (parent: MutableNode): void => {
    if (parent.children.length < 2) return;
    let size = 0;
    let previous: MutableNode | undefined;
    for (const id of parent.children) {
      const child = nodes[id]!;
      if (child.kind === "text" && previous?.kind === "text") {
        previous.text = (previous.text ?? "") + (child.text ?? "");
      } else {
        parent.children[size++] = id;
        previous = child;
      }
    }
    parent.children.length = size;
  };
  mergeAdjacentTextIn(head);
  mergeAdjacentTextIn(body);
}

// ---------------------------------------------------------------------------
// Freeze: materialise the mutable scaffolding into the frozen, branded IR.
// ---------------------------------------------------------------------------

const noChildren: NodeId[] = [];
Object.freeze(noChildren);

function freezeTree(
  root: NodeId, mutable: readonly MutableNode[], documentMode: DocumentMode | undefined, documentEncoding: string | undefined,
  target?: Map<NodeId, DomNode>,
): DomTree {
  const nodes = target ?? new Map<NodeId, DomNode>();

  for (const n of mutable) {
    if (!n.children.length) n.children = noChildren;
    else {
      if (n.children.length >= 3 && n.children.length <= 4) n.children = n.children.slice();
      Object.freeze(n.children);
    }
    let node: DomNode;
    if (n.kind === "element") {
      if (n.declarativeTemplate) delete n.declarativeTemplate;
      n.attrs ??= new Map<string, string>();
      if (!Object.isFrozen(n.attrs)) Object.freeze(n.attrs);
      node = n;
    } else if (n.kind === "text" || n.kind === "comment") {
      node = n;
    } else {
      node = {
        id: n.id,
        kind: n.kind,
        children: n.children,
        parent: n.parent,
        ...(n.documentType === undefined ? {} : { documentType: deepFreeze(n.documentType) }),
        ...(n.id === root && documentMode !== undefined ? { documentMode } : {}),
        ...(n.id === root && documentEncoding !== undefined && documentEncoding !== "UTF-8" ? { documentEncoding } : {}),
      };
    }
    nodes.set(n.id, Object.freeze(node));
  }

  return Object.freeze({ root, nodes: target ?? Object.freeze(nodes) }) as unknown as DomTree;
}
