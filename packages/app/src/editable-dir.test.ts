import test from "node:test";
import assert from "node:assert/strict";

import { parseHtml } from "@browser-engine/html-parser";
import type { NodeId } from "@browser-engine/ir";

import { editableDirectionOf } from "./page.js";

const dom = parseHtml(
  new TextEncoder().encode(
    "<div dir='rtl'><textarea id='inherit'>x</textarea></div>" +
      "<textarea id='auto' dir='auto'>שלום</textarea>" +
      "<textarea id='plain'>x</textarea>" +
      "<div dir='ltr'><textarea id='own' dir='auto'>x</textarea></div>" +
      "<input id='field' dir='auto' value='x'>",
  ),
);

function byId(id: string): NodeId {
  for (const [nodeId, node] of dom.nodes) {
    if (node.kind === "element" && node.attrs?.get("id") === id) return nodeId;
  }
  throw new Error(`missing #${id}`);
}

void test("editableDirectionOf: a control's own dir=auto wins over ancestors", () => {
  assert.equal(editableDirectionOf(dom, byId("auto")), "auto");
  assert.equal(editableDirectionOf(dom, byId("own")), "auto");
});

void test("editableDirectionOf: explicit ancestor direction is inherited", () => {
  assert.equal(editableDirectionOf(dom, byId("inherit")), "rtl");
  assert.equal(editableDirectionOf(dom, byId("plain")), "ltr");
});

void test("editableDirectionOf: dir=auto applies to single-line controls too", () => {
  assert.equal(editableDirectionOf(dom, byId("field")), "auto");
});
