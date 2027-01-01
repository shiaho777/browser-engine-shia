import test from "node:test";
import assert from "node:assert/strict";

import { detectDocumentMode, parseHtml, parseHtmlWithMetrics } from "./index.js";

const encode = (s: string): Uint8Array => new TextEncoder().encode(s);

void test("Req 17.4: a document with NO DOCTYPE is quirks mode", () => {
  assert.equal(detectDocumentMode(encode("<div>hello</div>")), "quirks");
  assert.equal(detectDocumentMode(encode("<html><body>x</body></html>")), "quirks");
});

void test("Req 17.4: <!DOCTYPE html> is no-quirks (standards) mode", () => {
  assert.equal(detectDocumentMode(encode("<!DOCTYPE html><div>x</div>")), "no-quirks");
  // Case-insensitive DOCTYPE keyword + name.
  assert.equal(detectDocumentMode(encode("<!doctype HTML><p>x</p>")), "no-quirks");
});

void test("Req 17.4: a legacy HTML 3.2 public DOCTYPE is quirks mode", () => {
  const html = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 3.2 Final//EN"><div>x</div>';
  assert.equal(detectDocumentMode(encode(html)), "quirks");
});

void test("Req 17.4: HTML4 transitional WITH a system id is limited-quirks", () => {
  const html =
    '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN" ' +
    '"http://www.w3.org/TR/html4/loose.dtd"><div>x</div>';
  assert.equal(detectDocumentMode(encode(html)), "limited-quirks");
});

void test("Req 17.4: XHTML 1.0 frameset WITH a system id is limited-quirks", () => {
  const html =
    '<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Frameset//EN" ' +
    '"http://www.w3.org/TR/xhtml1/DTD/xhtml1-frameset.dtd"><div>x</div>';
  assert.equal(detectDocumentMode(encode(html)), "limited-quirks");
});

void test("HTML 4.01 and XHTML transitional doctypes treat absent system identifiers differently", () => {
  const html = '<!DOCTYPE HTML PUBLIC "-//W3C//DTD HTML 4.01 Transitional//EN"';
  assert.equal(detectDocumentMode(encode(html + ">")), "quirks");
  assert.equal(detectDocumentMode(encode(html + ' "">')), "quirks");
  assert.equal(detectDocumentMode(encode('<!DOCTYPE HTML PUBLIC "-//W3C//DTD XHTML 1.0 Transitional//EN">')), "limited-quirks");
});

void test("Req 17.4: a bare <!DOCTYPE> with no name is quirks", () => {
  assert.equal(detectDocumentMode(encode("<!DOCTYPE><div>x</div>")), "quirks");
});

void test("parseHtmlWithMetrics surfaces the mode alongside the tree and recoveries", () => {
  const result = parseHtmlWithMetrics(encode("<!DOCTYPE html><div>hi</div>"));
  assert.equal(result.mode, "no-quirks");
  assert.equal(result.tree.nodes.get(result.tree.root)?.documentMode, result.mode);
  assert.ok(result.tree.nodes.size > 0);
  assert.deepEqual(result.recoveries, []);
});

void test("the first significant token and legacy identifiers determine the HTML mode", () => {
  assert.equal(detectDocumentMode(encode('<!-- first --><!DOCTYPE html SYSTEM "about:legacy-compat">')), "no-quirks");
  assert.equal(detectDocumentMode(encode('<!DOCTYPE html PUBLIC "-//W3C//DTD HTML 4.01//EN">')), "no-quirks");
  assert.equal(detectDocumentMode(encode("<p>first</p><!DOCTYPE html>")), "quirks");
  assert.equal(detectDocumentMode(encode("<!DOCTYPE html")), "quirks");
});

void test("quirks detection does not disturb the produced DomTree", () => {
  const withDoctype = parseHtml(encode("<!DOCTYPE html><div>hello</div>"));
  const withoutDoctype = parseHtml(encode("<div>hello</div>"));
  const contentOf = (tree: ReturnType<typeof parseHtml>) => [...tree.nodes.values()]
    .filter((node) => node.kind !== "doctype")
    .map(({ kind, tag, text }) => [kind, tag, text]);
  assert.deepEqual(contentOf(withDoctype), contentOf(withoutDoctype));
  const first = withDoctype.nodes.get(withDoctype.root)?.children[0];
  assert.deepEqual(first === undefined ? undefined : withDoctype.nodes.get(first)?.documentType,
    { name: "html", publicId: "", systemId: "" });
});
