/**
 * Tests for the HTML parser.
 *
 * Built by `tsc` then run with: `node --test packages/html-parser/dist/*.test.js`.
 *
 * The original block (task 3.1) covers the Phase 1 supported subset and the IR
 * contract from design.md §4.1/§6 and Requirements 14.1, 18.1, 2.7, 3.2.
 *
 * Task 5.1 (Phase 2-4, Requirement 15.1) upgraded the minimal string scanner to
 * a genuine tokenizer + tree-construction algorithm. The block at the end of
 * this file exercises that fuller behaviour:
 *   - 15.1: real tree construction — implied end tags, optional-tag
 *     auto-closing (`<p>`/`<li>`/`<dd>`…), the stack of open elements, and
 *     explicit `<html>`/`<head>`/`<body>` handling.
 *   - 13.1/18.6: malformed input is recovered (mismatched/unclosed/stray tags)
 *     and the parser keeps producing a best-effort DomTree.
 *   - 13.2/18.6: each recovery is recorded in the recovery metric exposed by
 *     `parseHtmlWithMetrics`.
 *
 * The task-3.1 assertions are retained verbatim: the `<div>hello</div>` →
 * document → div → text shape the downstream pipeline depends on MUST survive
 * the upgrade (top-level elements are parented directly to `document`; no forced
 * `html`/`head`/`body` wrappers — a deliberate, documented divergence).
 *
 * Covers the IR contract from design.md §4.1/§6 and Requirements 14.1, 18.1, 2.7:
 *   - 18.1: a valid HTML byte stream parses into a DomTree.
 *   - 14.1: the Phase 1 minimal document `<div>hello</div>` is representable.
 *   - 2.7:  parseHtml is a pure function — same bytes ⇒ equal DomTree.
 *   - 3.2:  the returned DomTree is deep-frozen (downstream cannot mutate it).
 */
import test from "node:test";
import assert from "node:assert/strict";

import type { DomNode, DomTree, NodeId } from "@browser-engine/ir";

import { IncrementalHtmlParser, parseHtml, parseHtmlInto, parseHtmlText, parseHtmlWithMetrics, serializeDom, domTreesEquivalent } from "./index.js";

const encode = (html: string): Uint8Array => new TextEncoder().encode(html);
const parse = (html: string): DomTree => parseHtml(encode(html));

void test("shared attributes and child lists are immutable and local to the parsed document", () => {
  const tree = parse('<div class="row"></div><div class=row></div><div class=row class=x id="a"></div><i></i><b></b>');
  const [first, second, mixed, i, b] = [...tree.nodes.values()].filter(node => node.kind === "element");
  assert.equal(first!.attrs, second!.attrs);
  assert.equal(i!.attrs, b!.attrs);
  assert.equal(first!.children, i!.children);
  assert.ok(Object.isFrozen(first!.children));
  assert.throws(() => (first!.attrs as Map<string, string>).set("id", "leak"), TypeError);
  assert.throws(() => (i!.attrs as Map<string, string>).clear(), TypeError);
  assert.deepEqual([...second!.attrs!], [["class", "row"]]);
  assert.deepEqual([...mixed!.attrs!], [["class", "row"], ["id", "a"]]);
  const other = [...parse('<div class="row"></div>').nodes.values()].find(node => node.tag === "div");
  assert.notEqual(other!.attrs, first!.attrs);
});

/** The single child of `id` (asserting there is exactly one). */
function onlyChild(tree: DomTree, id: NodeId): DomNode {
  const node = tree.nodes.get(id);
  assert.ok(node !== undefined, "node must exist");
  assert.equal(node.children.length, 1, "expected exactly one child");
  const childId = node.children[0];
  assert.ok(childId !== undefined);
  const child = tree.nodes.get(childId);
  assert.ok(child !== undefined, "child node must be in the map");
  return child;
}

/** Resolve a node by id, asserting presence. */
function nodeAt(tree: DomTree, id: NodeId): DomNode {
  const node = tree.nodes.get(id);
  assert.ok(node !== undefined, "node must exist");
  return node;
}

/** The synthesized <body> element — the content parent of every document. */
function bodyId(tree: DomTree): NodeId {
  const root = nodeAt(tree, tree.root);
  const html = root.children.map((id) => nodeAt(tree, id)).find((n) => n.tag === "html");
  assert.ok(html !== undefined, "synthesized <html> must exist");
  const body = html.children.map((id) => nodeAt(tree, id)).find((n) => n.tag === "body");
  assert.ok(body !== undefined, "synthesized <body> must exist");
  return body.id;
}

void test("Req 14.1/18.1: <div>hello</div> parses into the expected DomTree", () => {
  const tree = parse("<div>hello</div>");

  const root = nodeAt(tree, tree.root);
  assert.equal(root.kind, "document");
  assert.equal(root.parent, null);

  const body = nodeAt(tree, bodyId(tree));
  assert.equal(body.tag, "body");
  const div = onlyChild(tree, body.id);
  assert.equal(div.kind, "element");
  assert.equal(div.tag, "div");
  assert.equal(div.parent, body.id);

  const text = onlyChild(tree, div.id);
  assert.equal(text.kind, "text");
  assert.equal(text.text, "hello");
  assert.equal(text.parent, div.id);
  assert.deepEqual([...text.children], []);
});

void test("nested elements build a parent/child tree", () => {
  const tree = parse("<div><p><span>hi</span></p></div>");

  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.tag, "div");

  const p = onlyChild(tree, div.id);
  assert.equal(p.tag, "p");
  assert.equal(p.parent, div.id);

  const span = onlyChild(tree, p.id);
  assert.equal(span.tag, "span");
  assert.equal(span.parent, p.id);

  const text = onlyChild(tree, span.id);
  assert.equal(text.kind, "text");
  assert.equal(text.text, "hi");
});

void test("attributes are parsed (quoted, unquoted, valueless, lowercased names)", () => {
  const tree = parse(
    `<div id="main" CLASS='a b' data-x=42 hidden>x</div>`,
  );
  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.tag, "div");
  assert.ok(div.attrs !== undefined);

  assert.equal(div.attrs.get("id"), "main");
  assert.equal(div.attrs.get("class"), "a b");
  assert.equal(div.attrs.get("data-x"), "42");
  assert.equal(div.attrs.get("hidden"), "");
});

void test("multiple sibling text and element nodes preserve document order", () => {
  const tree = parse("<div>a<span>b</span>c</div>");
  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.children.length, 3);

  const kinds = div.children.map((id) => nodeAt(tree, id).kind);
  assert.deepEqual(kinds, ["text", "element", "text"]);

  const first = nodeAt(tree, div.children[0]!);
  const middle = nodeAt(tree, div.children[1]!);
  const last = nodeAt(tree, div.children[2]!);
  assert.equal(first.text, "a");
  assert.equal(middle.tag, "span");
  assert.equal(onlyChild(tree, middle.id).text, "b");
  assert.equal(last.text, "c");
});

void test("text-only documents and whitespace are preserved", () => {
  const tree = parse("hello world");
  const text = onlyChild(tree, bodyId(tree));
  assert.equal(text.kind, "text");
  assert.equal(text.text, "hello world");
});

void test("HTML entities in text and attributes are decoded", () => {
  const tree = parse(`<a title="x &amp; y">5 &lt; 10 &#65;</a>`);
  const a = onlyChild(tree, bodyId(tree));
  assert.equal(a.attrs?.get("title"), "x & y");
  const text = onlyChild(tree, a.id);
  assert.equal(text.text, "5 < 10 A");
});

void test("void elements have no children and do not capture following siblings", () => {
  const tree = parse("<div><br>after</div>");
  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.children.length, 2);

  const br = nodeAt(tree, div.children[0]!);
  assert.equal(br.tag, "br");
  assert.deepEqual([...br.children], []);

  const after = nodeAt(tree, div.children[1]!);
  assert.equal(after.kind, "text");
  assert.equal(after.text, "after");
  assert.equal(after.parent, div.id);
});

void test("self-closing syntax is treated as a childless element", () => {
  const tree = parse("<div><custom-thing/>tail</div>");
  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.children.length, 2);
  const custom = nodeAt(tree, div.children[0]!);
  assert.equal(custom.tag, "custom-thing");
  assert.deepEqual([...custom.children], []);
});

void test("comments become comment nodes carrying their text", () => {
  const tree = parse("<div><!-- note -->x</div>");
  const div = onlyChild(tree, bodyId(tree));
  const comment = nodeAt(tree, div.children[0]!);
  assert.equal(comment.kind, "comment");
  assert.equal(comment.text, " note ");
});

void test("DOCTYPE declarations are skipped (not emitted as nodes)", () => {
  const tree = parse("<!DOCTYPE html><div>hi</div>");
  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.tag, "div");
});

void test("raw-text elements (script/style) keep their content verbatim", () => {
  const tree = parse("<style>.a > .b { color: red }</style>");
  // <style> is head-eligible: the synthesized outline files it under head.
  const html = nodeAt(tree, tree.root).children.map((id) => nodeAt(tree, id)).find((n) => n.tag === "html");
  assert.ok(html !== undefined);
  const head = nodeAt(tree, html.children[0]!);
  const style = onlyChild(tree, head.id);
  assert.equal(style.tag, "style");
  const text = onlyChild(tree, style.id);
  assert.equal(text.kind, "text");
  assert.equal(text.text, ".a > .b { color: red }");
});

void test("tag names are lowercased", () => {
  const tree = parse("<DIV><SPAN>x</SPAN></DIV>");
  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.tag, "div");
  assert.equal(onlyChild(tree, div.id).tag, "span");
});

void test("stray/mismatched end tags are tolerated without throwing", () => {
  const tree = parse("<div>hi</span></div>");
  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.tag, "div");
  assert.equal(onlyChild(tree, div.id).text, "hi");
});

void test("unclosed tags still produce a well-formed tree", () => {
  const tree = parse("<div><p>text");
  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.tag, "div");
  const p = onlyChild(tree, div.id);
  assert.equal(p.tag, "p");
  assert.equal(onlyChild(tree, p.id).text, "text");
});

void test("an empty byte stream yields the synthesized document outline", () => {
  const tree = parse("");
  const root = nodeAt(tree, tree.root);
  assert.equal(root.kind, "document");
  // document → html → [head, body]: the HTML5 implied structure.
  const html = nodeAt(tree, root.children[0]!);
  assert.equal(html.tag, "html");
  assert.deepEqual(
    html.children.map((id) => nodeAt(tree, id).tag),
    ["head", "body"],
  );
  assert.equal(tree.nodes.size, 4);
});

// ---------------------------------------------------------------------------
// Req 3.2 — the result is deep-frozen so a downstream stage cannot mutate it.
// ---------------------------------------------------------------------------
void test("Req 3.2: the returned DomTree is deep-frozen", () => {
  const tree = parse(`<div id="main">hello</div>`);
  assert.ok(Object.isFrozen(tree));
  assert.ok(Object.isFrozen(tree.nodes));
  for (const node of tree.nodes.values()) {
    assert.ok(Object.isFrozen(node));
    assert.ok(Object.isFrozen(node.children));
    if (node.attrs !== undefined) {
      assert.ok(Object.isFrozen(node.attrs));
    }
  }

  const div = onlyChild(tree, bodyId(tree));
  assert.throws(() => {
    (div as unknown as Record<string, unknown>)["tag"] = "span";
  }, TypeError);
});

// ---------------------------------------------------------------------------
// Req 2.7 — parseHtml is a pure function: same bytes ⇒ structurally equal IR.
// ---------------------------------------------------------------------------
void test("Req 2.7: parseHtml is deterministic for identical input", () => {
  const html = `<div id="x"><p>hello</p><br>world</div>`;

  const serialize = (tree: DomTree): string => {
    const parts: string[] = [`root=${tree.root}`];
    for (const [id, node] of [...tree.nodes.entries()].sort((a, b) => a[0] - b[0])) {
      const attrs = node.attrs ? [...node.attrs.entries()].sort() : [];
      parts.push(
        `${id}:${node.kind}:${node.tag ?? ""}:${node.text ?? ""}:${JSON.stringify(attrs)}:[${node.children.join(",")}]:${node.parent}`,
      );
    }
    return parts.join("|");
  };

  assert.equal(serialize(parse(html)), serialize(parse(html)));
});

// ===========================================================================
// Task 5.1 — full HTML5 tree-construction algorithm (Requirement 15.1) and the
// recovery metric (Requirements 13.1, 13.2, 18.6).
// ===========================================================================

/** All element nodes in document order, by tag name. */
function elementTags(tree: DomTree): string[] {
  const tags: string[] = [];
  for (const node of tree.nodes.values()) {
    if (node.kind === "element" && node.tag !== undefined) tags.push(node.tag);
  }
  return tags;
}

/** The children (resolved) of a node. */
function childrenOf(tree: DomTree, id: NodeId): DomNode[] {
  return nodeAt(tree, id).children.map((c) => nodeAt(tree, c));
}

/** The first element with `tag`, asserting it exists. */
function firstElement(tree: DomTree, tag: string): DomNode {
  for (const node of tree.nodes.values()) {
    if (node.kind === "element" && node.tag === tag) return node;
  }
  throw new Error(`expected an <${tag}> element`);
}

// ---------------------------------------------------------------------------
// Req 15.1 — the HTML5 implied structure: bare documents ARE wrapped in
// html/head/body, exactly as a browser's tree construction builds them.
// ---------------------------------------------------------------------------
void test("Req 15.1: a bare document IS wrapped in implied html/head/body", () => {
  const tree = parse("<div>hello</div>");
  // document → html → [head, body]; the div lands inside body.
  const root = nodeAt(tree, tree.root);
  assert.equal(root.children.length, 1);
  const html = nodeAt(tree, root.children[0]!);
  assert.equal(html.tag, "html");
  const head = nodeAt(tree, html.children[0]!);
  assert.equal(head.tag, "head");
  const body = nodeAt(tree, html.children[1]!);
  assert.equal(body.tag, "body");
  const div = nodeAt(tree, body.children[0]!);
  assert.equal(div.tag, "div");
  assert.deepEqual(new Set(elementTags(tree)), new Set(["html", "head", "body", "div"]));
});

// ---------------------------------------------------------------------------
// Req 18.1 — well-formed nested documents build the expected tree.
// ---------------------------------------------------------------------------
void test("Req 18.1: a well-formed nested document builds the full tree", () => {
  const tree = parse(
    "<section><h1>Title</h1><p>Para <em>one</em></p><ul><li>a</li><li>b</li></ul></section>",
  );
  const section = onlyChild(tree, bodyId(tree));
  assert.equal(section.tag, "section");

  const kids = childrenOf(tree, section.id);
  assert.deepEqual(kids.map((k) => k.tag), ["h1", "p", "ul"]);

  const ul = kids[2]!;
  const lis = childrenOf(tree, ul.id);
  assert.deepEqual(lis.map((k) => k.tag), ["li", "li"]);
  assert.equal(onlyChild(tree, lis[0]!.id).text, "a");
  assert.equal(onlyChild(tree, lis[1]!.id).text, "b");

  const p = kids[1]!;
  const pKids = childrenOf(tree, p.id);
  assert.equal(pKids[0]!.text, "Para ");
  assert.equal(pKids[1]!.tag, "em");
});

// ---------------------------------------------------------------------------
// Req 15.1 — explicit html/head/body are honoured as ordinary elements.
// ---------------------------------------------------------------------------
void test("Req 15.1: explicit <html>/<head>/<body> are honoured (not duplicated)", () => {
  const tree = parse(
    "<html><head><title>T</title></head><body><div>x</div></body></html>",
  );
  const html = onlyChild(tree, tree.root);
  assert.equal(html.tag, "html");

  const htmlKids = childrenOf(tree, html.id);
  assert.deepEqual(htmlKids.map((k) => k.tag), ["head", "body"]);

  const head = htmlKids[0]!;
  assert.equal(onlyChild(tree, head.id).tag, "title");

  const body = htmlKids[1]!;
  assert.equal(onlyChild(tree, body.id).tag, "div");

  // Exactly one of each — no implied duplicates.
  assert.equal(elementTags(tree).filter((t) => t === "html").length, 1);
  assert.equal(elementTags(tree).filter((t) => t === "head").length, 1);
  assert.equal(elementTags(tree).filter((t) => t === "body").length, 1);
});

void test("an omitted head takes leading metadata without moving styles after body content", () => {
  const tree = parse('<!doctype html><html lang=en>\n<meta charset=utf-8><title>Theme</title>' +
    '<style>p{color:blue}</style>\n<p>Body</p><style>p{color:red}</style><script>ready()</script>');
  const [doctype, html] = childrenOf(tree, tree.root);
  assert.equal(doctype?.documentType?.name, "html");
  const [head, body] = childrenOf(tree, html!.id);
  assert.deepEqual(childrenOf(tree, head!.id).map((node) => node.tag), ["meta", "title", "style"]);
  assert.deepEqual(childrenOf(tree, body!.id).filter((node) => node.kind === "element").map((node) => node.tag),
    ["p", "style", "script"]);
});

void test("an omitted head end tag leaves content and late styles in the body", () => {
  const tree = parse("<!doctype html><head><title>Theme</title><style>body{color:green}</style>\n" +
    "<main>Text</main><style>main{display:block}</style>");
  const html = childrenOf(tree, tree.root).find((node) => node.tag === "html")!;
  const [head, body] = childrenOf(tree, html.id);
  assert.deepEqual(childrenOf(tree, head!.id).filter((node) => node.kind === "element").map((node) => node.tag), ["title", "style"]);
  assert.deepEqual(childrenOf(tree, body!.id).map((node) => node.tag), ["main", "style"]);

  const text = parse("<!doctype html><head><title>Theme</title>\n Text");
  const bodyText = onlyChild(text, bodyId(text));
  assert.equal(bodyText.text, "Text");
});

// ---------------------------------------------------------------------------
// Req 15.1 — optional-tag auto-closing (VALID HTML, not a recovery).
// ---------------------------------------------------------------------------
void test("Req 15.1: implicit <p> closing — a block start tag closes an open <p>", () => {
  const { tree, recoveries } = parseHtmlWithMetrics(
    new TextEncoder().encode("<p>one<p>two<div>three</div>"),
  );
  // Three siblings under body: p, p, div — the <p>s auto-closed.
  const top = childrenOf(tree, bodyId(tree));
  assert.deepEqual(top.map((k) => k.tag), ["p", "p", "div"]);
  assert.equal(onlyChild(tree, top[0]!.id).text, "one");
  assert.equal(onlyChild(tree, top[1]!.id).text, "two");
  assert.equal(onlyChild(tree, top[2]!.id).text, "three");
  // Auto-closing optional tags is valid HTML — no recovery recorded.
  assert.deepEqual([...recoveries], []);
});

void test("Req 15.1: implicit <li> closing — a sibling <li> closes the open one", () => {
  const { tree, recoveries } = parseHtmlWithMetrics(
    new TextEncoder().encode("<ul><li>a<li>b<li>c</ul>"),
  );
  const ul = onlyChild(tree, bodyId(tree));
  assert.equal(ul.tag, "ul");
  const lis = childrenOf(tree, ul.id);
  assert.deepEqual(lis.map((k) => k.tag), ["li", "li", "li"]);
  // Each <li> nests its own text only (not its siblings).
  assert.equal(onlyChild(tree, lis[0]!.id).text, "a");
  assert.equal(onlyChild(tree, lis[1]!.id).text, "b");
  assert.equal(onlyChild(tree, lis[2]!.id).text, "c");
  // </ul> closing the last open <li> is valid HTML — no recovery.
  assert.deepEqual([...recoveries], []);
});

void test("Req 15.1: implicit <dd>/<dt> and <option> closing", () => {
  const tree = parse("<dl><dt>term<dd>def</dl><select><option>a<option>b</select>");
  const dl = firstElement(tree, "dl");
  assert.deepEqual(childrenOf(tree, dl.id).map((k) => k.tag), ["dt", "dd"]);
  const select = firstElement(tree, "select");
  assert.deepEqual(childrenOf(tree, select.id).map((k) => k.tag), ["option", "option"]);
});

// ---------------------------------------------------------------------------
// Req 13.1/13.2/18.6 — malformed-input recovery + recovery metric.
// ---------------------------------------------------------------------------
void test("Req 13.1/13.2: a mismatched end tag force-closes and records a recovery", () => {
  const { tree, recoveries } = parseHtmlWithMetrics(
    new TextEncoder().encode("<b><i>x</b>y"),
  );
  // <i> is force-closed by </b>; the tree still has both elements.
  const b = firstElement(tree, "b");
  const i = firstElement(tree, "i");
  assert.equal(i.parent, b.id);
  // A recovery for the mismatched (force-closed) <i> was recorded.
  assert.ok(recoveries.some((r) => r.kind === "mismatched-end-tag" && r.tag === "i"));
});

void test("Req 13.1/13.2: a stray end tag is dropped and recorded", () => {
  const { tree, recoveries } = parseHtmlWithMetrics(
    new TextEncoder().encode("<div>hi</span></div>"),
  );
  const div = onlyChild(tree, bodyId(tree));
  assert.equal(div.tag, "div");
  assert.equal(onlyChild(tree, div.id).text, "hi");
  assert.ok(recoveries.some((r) => r.kind === "stray-end-tag" && r.tag === "span"));
});

void test("Req 13.1/13.2: unclosed non-optional elements are closed at EOF and recorded", () => {
  const { tree, recoveries } = parseHtmlWithMetrics(
    new TextEncoder().encode("<div><span>text"),
  );
  const div = onlyChild(tree, bodyId(tree));
  const span = onlyChild(tree, div.id);
  assert.equal(span.tag, "span");
  assert.equal(onlyChild(tree, span.id).text, "text");
  // Both <div> and <span> were left open → two unclosed-element recoveries.
  const unclosed = recoveries.filter((r) => r.kind === "unclosed-element");
  assert.deepEqual(unclosed.map((r) => r.tag).sort(), ["div", "span"]);
});

void test("Req 13.2: an end tag for a void element is recorded as a recovery", () => {
  const { recoveries } = parseHtmlWithMetrics(new TextEncoder().encode("<div></br></div>"));
  assert.ok(recoveries.some((r) => r.kind === "end-tag-for-void-element" && r.tag === "br"));
});

void test("Req 18.6: an unterminated comment is recovered and recorded", () => {
  const { tree, recoveries } = parseHtmlWithMetrics(
    new TextEncoder().encode("<div><!-- oops"),
  );
  const div = onlyChild(tree, bodyId(tree));
  const comment = nodeAt(tree, div.children[0]!);
  assert.equal(comment.kind, "comment");
  assert.equal(comment.text, " oops");
  assert.ok(recoveries.some((r) => r.kind === "eof-in-comment"));
});

void test("Req 13.1: well-formed input records ZERO recoveries", () => {
  const { recoveries } = parseHtmlWithMetrics(
    new TextEncoder().encode("<div><p>hi</p><br><span>x</span></div>"),
  );
  assert.deepEqual([...recoveries], []);
});

void test("Req 18.6: the recovery metric (count) accumulates across multiple errors", () => {
  const { recoveries } = parseHtmlWithMetrics(
    new TextEncoder().encode("</p><b><i>x</b></u>"),
  );
  // stray </p>, mismatched </b> (force-closes <i>), stray </u>, plus the
  // unclosed <b> at EOF (… actually <b> is closed by </b>): at least 3 events.
  assert.ok(recoveries.length >= 3, `expected ≥3 recoveries, got ${recoveries.length}`);
  // The metric is a list of structured events with positions.
  for (const r of recoveries) {
    assert.equal(typeof r.position, "number");
    assert.ok(typeof r.kind === "string" && r.kind.length > 0);
  }
});

// ---------------------------------------------------------------------------
// RCDATA elements (textarea/title): verbatim markup, but entities decode.
// ---------------------------------------------------------------------------
void test("Req 15.1: RCDATA elements keep markup verbatim but decode entities", () => {
  const tree = parse("<textarea><b>not a tag</b> &amp; more</textarea>");
  const ta = onlyChild(tree, bodyId(tree));
  assert.equal(ta.tag, "textarea");
  const text = onlyChild(tree, ta.id);
  assert.equal(text.kind, "text");
  assert.equal(text.text, "<b>not a tag</b> & more");
});

// ---------------------------------------------------------------------------
// Pure-function metric: same bytes ⇒ structurally equal recovery metric.
// ---------------------------------------------------------------------------
void test("Req 2.7: parseHtmlWithMetrics is deterministic (tree + recovery metric)", () => {
  const bytes = new TextEncoder().encode("<b><i>x</b><div><p>y");
  const a = parseHtmlWithMetrics(bytes);
  const b = parseHtmlWithMetrics(bytes);
  assert.deepEqual(
    a.recoveries.map((r) => `${r.kind}:${r.tag ?? ""}:${r.position}`),
    b.recoveries.map((r) => `${r.kind}:${r.tag ?? ""}:${r.position}`),
  );
  // The result (tree + metric) is deep-frozen.
  assert.ok(Object.isFrozen(a));
  assert.ok(Object.isFrozen(a.recoveries));
});

function elementById(tree: DomTree, id: string): DomNode {
  for (const node of tree.nodes.values()) {
    if (node.kind === "element" && node.attrs?.get("id") === id) return node;
  }
  assert.fail(`missing #${id}`);
}

void test("declarative shadow DOM: shadowrootmode attaches a shadow root, not a template", () => {
  const tree = parse(
    '<div id="h"><span id="light" slot="s">L</span><template shadowrootmode="open"><b id="in">IN</b></template></div>',
  );
  const host = elementById(tree, "h");
  assert.equal(host.children.length, 1, "light DOM keeps the span; the template is not inserted");
  assert.equal(nodeAt(tree, host.children[0]!).attrs?.get("id"), "light");
  assert.ok(host.shadow !== undefined);
  const shadow = nodeAt(tree, host.shadow);
  assert.equal(shadow.tag, "#shadow-root");
  assert.equal(shadow.parent, host.id);
  assert.equal(shadow.attrs?.get("mode"), "open");
  assert.equal(shadow.attrs?.get("slotAssignment"), "named");
  assert.equal(host.children.includes(shadow.id), false);
  const inner = nodeAt(tree, shadow.children[0]!);
  assert.equal(inner.attrs?.get("id"), "in");
  assert.equal(onlyChild(tree, inner.id).text, "IN");
  // No template element remains.
  for (const node of tree.nodes.values()) assert.notEqual(node.tag, "template");
});

void test("declarative shadow DOM: closed mode, flags, custom element, nested root", () => {
  const tree = parse(
    '<my-el id="ce"><template shadowrootmode="CLOSED" shadowrootdelegatesfocus shadowrootserializable shadowrootclonable shadowrootslotassignment="MANUAL" shadowrootcustomelementregistry><span><template shadowrootmode="open"><em id="deep">D</em></template></span></template></my-el>',
  );
  const host = elementById(tree, "ce");
  const shadow = nodeAt(tree, host.shadow!);
  assert.equal(shadow.attrs?.get("mode"), "closed");
  assert.equal(shadow.attrs?.get("delegatesFocus"), "true");
  assert.equal(shadow.attrs?.get("serializable"), "true");
  assert.equal(shadow.attrs?.get("clonable"), "true");
  assert.equal(shadow.attrs?.get("slotAssignment"), "manual");
  assert.equal(shadow.attrs?.get("customElementRegistry"), "");
  const span = nodeAt(tree, shadow.children[0]!);
  assert.equal(span.tag, "span");
  const nested = nodeAt(tree, span.shadow!);
  assert.equal(nested.attrs?.get("mode"), "open");
  assert.equal(nodeAt(tree, nested.children[0]!).tag, "em");
});

void test("declarative shadow DOM: invalid mode, invalid host, and a second root stay templates", () => {
  const tree = parse(
    '<div id="h"><template shadowrootmode="open"><b id="a">A</b></template><template shadowrootmode="open"><i id="b">B</i></template></div>' +
      '<ul id="bad"><template shadowrootmode="open"><li id="no">N</li></template></ul>' +
      '<p id="none"><template shadowrootmode="sideways"><span id="t">T</span></template></p>' +
      '<font-face id="reserved"><template shadowrootmode="open"><span>no</span></template></font-face>',
  );
  const host = elementById(tree, "h");
  const shadow = nodeAt(tree, host.shadow!);
  assert.equal(nodeAt(tree, shadow.children[0]!).attrs?.get("id"), "a");
  assert.equal(host.children.length, 1);
  const second = nodeAt(tree, host.children[0]!);
  assert.equal(second.tag, "template");
  assert.equal(nodeAt(tree, second.children[0]!).attrs?.get("id"), "b");

  const ul = elementById(tree, "bad");
  assert.equal(ul.shadow, undefined);
  assert.equal(nodeAt(tree, ul.children[0]!).tag, "template");

  const none = elementById(tree, "none");
  assert.equal(none.shadow, undefined);
  assert.equal(nodeAt(tree, none.children[0]!).tag, "template");

  const reserved = elementById(tree, "reserved");
  assert.equal(reserved.shadow, undefined);
  assert.equal(nodeAt(tree, reserved.children[0]!).tag, "template");
});

void test("declarative shadow DOM: an end tag inside the shadow does not close the host", () => {
  const tree = parse('<div id="outer"><span id="h"><template shadowrootmode="open"></div><b id="in">x</b></template></span></div>');
  const outer = elementById(tree, "outer");
  const host = elementById(tree, "h");
  assert.equal(host.parent, outer.id);
  const shadow = nodeAt(tree, host.shadow!);
  assert.equal(nodeAt(tree, shadow.children[0]!).attrs?.get("id"), "in");
});

void test("declarative shadow DOM: fragment parsing does not attach, and serialization round-trips", () => {
  const html = '<div id="h"><template shadowrootmode="open" shadowrootdelegatesfocus><span id="in">IN</span></template>light</div>';
  const doc = parse(html);
  assert.ok(elementById(doc, "h").shadow !== undefined);
  const again = parse(serializeDom(doc));
  assert.equal(domTreesEquivalent(doc, again), true);

  const fragment = parseHtml(encode(html), { allowDeclarativeShadowRoots: false });
  const host = elementById(fragment, "h");
  assert.equal(host.shadow, undefined);
  assert.equal(nodeAt(fragment, host.children[0]!).tag, "template");
  assert.equal(nodeAt(fragment, nodeAt(fragment, host.children[0]!).children[0]!).attrs?.get("id"), "in");
});

void test("implicit wrappers preserve many sibling positions and document comments", () => {
  const tree = parse("<!doctype html><!--outer--><title>Catalog</title>" + "<i>a</i>".repeat(4096) + "<b>end</b>");
  const root = childrenOf(tree, tree.root);
  assert.deepEqual(root.map(node => node.kind), ["doctype", "comment", "element"]);
  const head = firstElement(tree, "head");
  assert.equal(onlyChild(tree, head.id).tag, "title");
  const body = firstElement(tree, "body");
  assert.equal(body.children.length, 4097);
  assert.equal(nodeAt(tree, body.children[4096]!).tag, "b");
  assert.ok(body.children.every(id => tree.nodes.get(id)?.parent === body.id));
});

void test("late charset candidates survive token release only inside the head", () => {
  const prefix = "<!doctype html><html><head>" + " ".repeat(1100);
  for (const inHead of [true, false]) {
    const html = prefix + (inHead ? "<meta charset=utf-8></head><body>" : "</head><body><meta charset=utf-8>") + "<p>é</p>";
    const tree = parseHtml(encode(html), { documentBytes: { inherited: "windows-1252" } });
    assert.equal(onlyChild(tree, firstElement(tree, "p").id).text, inHead ? "é" : "Ã©");
  }
});

void test("direct tree emission preserves token recovery, text normalization and document modes", () => {
  for (const source of ["", "<html></html>", "<!--a--> \n<!doctype html><p>a<p>b", "\ufeff😀\ud800&amp;\udfff",
    "<table><tr><td>李<td>华</table>", "<template><div><template shadowrootmode=open><p>x</template></div></template>",
    "<style>p{color:red}</style><script>if(a<b)x++</script><textarea>&lt;&amp;</textarea>",
    "<!DOCTYPE html PUBLIC '-//W3C//DTD HTML 4.01 Transitional//EN'><div>x</span>",
    "<svg><linearGradient id=g></linearGradient></svg><div class=a class=b>ok"]) {
    const reference = parseHtmlWithMetrics(encode(source)).tree;
    assert.deepEqual(parseHtmlText(source), reference);
    assert.deepEqual(parse(source), reference);
    const nodes = new Map<NodeId, DomNode>();
    assert.deepEqual({ root: parseHtmlInto(source, nodes), nodes }, reference);
    assert.throws(() => parseHtmlInto(source, nodes), TypeError);
    for (const node of nodes.values()) assert.ok(Object.isFrozen(node) && Object.isFrozen(node.children));
  }
});

void test("streamed trees bound prefix work and reuse only the current bytes", () => {
  const parser = new IncrementalHtmlParser();
  const bytes = encode("<!doctype html><p>中😀</p>".repeat(1800));
  for (let i = 0; i < bytes.length; i += 151) {
    parser.write(bytes.subarray(i, i + 151));
    parser.pollTree();
  }
  assert.ok(parser.snapshots > 1 && parser.snapshots <= 8);
  assert.deepEqual(parser.finishTree(), parseHtml(bytes));
  assert.throws(() => parser.write(bytes));
  const last = new IncrementalHtmlParser();
  last.write(encode("<p>a"));
  const first = last.pollTree();
  last.write(encode("b"));
  const second = last.pollTree();
  assert.notEqual(first, second);
  assert.equal(second, last.finishTree());
  assert.deepEqual(last.finish().tree, second);
});

void test("streaming resumes at split UTF-8, references, raw text, declarations and incomplete tags", () => {
  const prefix = '<!doctype html><meta charset=utf-8><body><main>' + ' '.repeat(33000);
  const blocks = [
    ["a < b &am", "p; 😀中文</main>"],
    ['<a class="x" href="a>', 'b&amp;c">go</a>'],
    ["<!--embedded > text --", "><span>ok</span>"],
    ["<script>if (a < b) t='</scr", "iptX>';</ScRiPt><b>next</b>"],
    ["<textarea>test &l", "t; </textarea><title>a &amp; b</title>"],
    ["<table><tr><td>word</t", "d><td>x</table>"],
    ["<div><template shadowrootmode=op", "en><slot></slot></template></div>"],
    ["<div><span>head<", "3 tail</span></div>"],
    ["<script>", "x".repeat(65000) + "</script><a>x</a>"],
    ["<a href='incomplete", " &amp; still open"],
  ] as const;
  const options = { documentBytes: {} };
  for (const [before, after] of blocks) {
    const bytes = encode(prefix + before + after);
    const split = encode(prefix + before).length;
    const parser = new IncrementalHtmlParser(options);
    parser.write(bytes.slice(0, 731));
    parser.write(bytes.slice(731, split));
    parser.write(bytes.slice(split));
    assert.deepEqual(parser.finishTree(), parseHtmlWithMetrics(bytes, options).tree);
  }
  const bytes = encode(prefix + "😀后续<b>1</b>");
  const split = encode(prefix).length + 2;
  const parser = new IncrementalHtmlParser(options);
  parser.write(bytes.subarray(0, split));
  const first = parser.snapshot()!;
  parser.write(bytes.subarray(split));
  const result = parser.finishTree();
  assert.equal(parser.finishTree(), result);
  assert.deepEqual(result, parser.finish().tree);
  assert.deepEqual(first, parseHtmlWithMetrics(bytes.subarray(0, split), options));
});

void test("streaming preserves tentative and non-UTF-8 encodings and handles separate chunk buffers", () => {
  for (const options of [{ documentBytes: {} }, { documentBytes: { contentType: "text/html;charset=windows-1252" } }]) {
    const bytes = encode("<html><head>" + " ".repeat(42000) + '<meta charset="UTF-8"></head><body>é<a>go</a>');
    const parser = new IncrementalHtmlParser(options);
    for (let i = 0; i < bytes.length; i += 137) parser.write(bytes.slice(i, i + 137));
    assert.deepEqual(parser.finishTree(), parseHtml(bytes, options));
    assert.equal(parser.receivedBytes, bytes.length);
  }
});

void test("tree-only streaming releases consumed blocks and checks repeated element patterns at chunk boundaries", () => {
  const options = { documentBytes: { contentType: "text/html; charset=utf-8" } };
  const prefix = '<!doctype html><body><ul><li><a href="x">x</a></li>';
  const repeat = '<li><a href="a&amp;b">李&lt;华</a><span>😀</span></li>';
  const html = prefix + repeat.repeat(700) + '<li><a href="a>b" id=z><em>x</em></a><li>next</li></ul>' +
    '<svg><a href="x">x</a></svg><a href="b"><a href="x">c</a>' + repeat.repeat(600) + '<a href="end';
  const bytes = encode(html);
  const parser = IncrementalHtmlParser.forTree(options);
  const split = encode(prefix + repeat.repeat(600) + '<li><a href="a&').length;
  parser.write(bytes.slice(0, split));
  for (let i = split; i < bytes.length; i += 172) {
    parser.write(bytes.slice(i, i + 172));
    parser.pollTree();
  }
  const tree = parser.finishTree();
  assert.deepEqual(tree, parseHtmlWithMetrics(bytes, options).tree);
  assert.equal(parser.receivedBytes, bytes.length);
  assert.equal(parser.finishTree(), tree);
});
