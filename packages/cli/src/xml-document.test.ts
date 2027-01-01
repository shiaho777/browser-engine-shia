/**
 * XML documents used by XHR responseXML.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { isXmlMimeType, parseXmlDocument, xhrResponseDocument } from "./xml-document.js";

void test("parseXmlDocument keeps elements, attributes, entities, and self-closing tags", () => {
  const doc = parseXmlDocument(
    `<?xml version="1.0"?><root id="r"><item name="a&amp;b">hi</item><br/></root>`,
  );
  assert.ok(doc !== null);
  assert.equal(doc.documentElement?.tagName, "root");
  assert.equal(doc.documentElement?.getAttribute("id"), "r");
  const items = doc.getElementsByTagName("item");
  assert.equal(items.length, 1);
  assert.equal(items[0]?.getAttribute("name"), "a&b");
  assert.equal(items[0]?.textContent, "hi");
  assert.equal(doc.querySelector("root > br")?.tagName, "br");
  assert.equal(doc.querySelector("item")?.parentNode?.nodeName, "root");
});

void test("malformed XML is null; mime gate matches +xml and document HTML", () => {
  assert.equal(parseXmlDocument("<a></b>"), null);
  assert.equal(parseXmlDocument("<a></a><b></b>"), null);
  assert.equal(isXmlMimeType("application/xhtml+xml; charset=utf-8"), true);
  assert.equal(isXmlMimeType("text/plain"), false);
  const xml = xhrResponseDocument("<note>n</note>", "text/xml", "");
  assert.equal(xml?.documentElement?.textContent, "n");
  assert.equal(xhrResponseDocument("<note/>", "text/plain", ""), null);
  const html = xhrResponseDocument("<p id='x'>hi</p>", "text/html", "document");
  assert.equal(html?.querySelector("p")?.getAttribute("id"), "x");
  assert.equal(html?.querySelector("p")?.textContent, "hi");
  assert.equal(xhrResponseDocument("<p>hi</p>", "text/html", ""), null);
});
