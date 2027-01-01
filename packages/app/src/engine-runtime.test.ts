import assert from "node:assert/strict";
import test from "node:test";

import { parseHtml } from "@browser-engine/html-parser";

import { bootFineSession, collectDocumentScripts } from "./engine-runtime.js";
import { LIVE_HTML } from "./home.js";

void test("collectDocumentScripts finds inline scripts", () => {
  const html = "<html><body><script>var a=1</script><script src='x.js'></script></body></html>";
  const dom = parseHtml(new TextEncoder().encode(html));
  const collected = collectDocumentScripts(dom, "https://example.test/");
  assert.equal(collected.sources.length, 1);
  assert.equal(collected.externalUrls.length, 1);
  assert.match(collected.externalUrls[0]!, /x\.js$/);
});

void test("bootFineSession runs live page scripts", async () => {
  const { session, scripts } = await bootFineSession(LIVE_HTML, "engine://live");
  assert.ok(scripts.scripts >= 1);
  assert.ok(scripts.mutations >= 1);
  assert.equal(scripts.error, null);
  assert.ok(session.dom.nodes.size > 5);
});

void test("static script execution does not depend on words in the resource URL", async () => {
  const { scripts, session } = await bootFineSession(`
    <script src="/log-reporter/bootstrap.js"></script>
    <script>document.body.dataset.ready = String(window.bootValue);</script>
  `, "https://example.test/video", {
    fetchFn: () => Promise.resolve(new TextEncoder().encode("window.bootValue = 42;")),
  });
  assert.equal(scripts.error, null);
  const body = [...session.dom.nodes.values()].find((node) => node.tag === "body");
  assert.equal(body?.attrs?.get("data-ready"), "42");
});

void test("collectDocumentScripts keeps external integrity metadata", () => {
  const dom = parseHtml(
    new TextEncoder().encode(
      `<html><body><script src="/x.js" integrity="sha384-abc"></script></body></html>`,
    ),
  );
  const collected = collectDocumentScripts(dom, "https://example.test/");
  assert.equal(collected.integrityByUrl.get("https://example.test/x.js"), "sha384-abc");
});

void test("loadExternalScripts enforces SRI before returning source", async () => {
  const { createHash } = await import("node:crypto");
  const { loadExternalScripts } = await import("./engine-runtime.js");
  const bytes = new TextEncoder().encode("globalThis.sri = 1;");
  const digest = createHash("sha256").update(bytes).digest("base64");
  const url = "https://cdn.example/app.js";
  const fetchFn = (): Promise<Uint8Array> => Promise.resolve(bytes);

  const ok = await loadExternalScripts([url], fetchFn, new Map([[url, `sha256-${digest}`]]));
  assert.deepEqual(ok.loaded, [url]);
  assert.equal(ok.sources[0], "globalThis.sri = 1;");

  const bad = await loadExternalScripts(
    [url],
    fetchFn,
    new Map([[url, "sha256-AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA="]]),
  );
  assert.deepEqual(bad.loaded, [], "a digest mismatch is a load failure");
  assert.deepEqual(bad.failed, [url]);
});
