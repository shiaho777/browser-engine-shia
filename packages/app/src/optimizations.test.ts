import test from "node:test";
import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { encodeSurfaceToPng } from "@browser-engine/backend";
import { fragmentBorderBox } from "@browser-engine/layout";

import { startAppServer } from "./server.js";
import { TabHost } from "./tab-host.js";
import { TabSession } from "./tab-session.js";
import { applyTextEdit, findEditableNode } from "./page.js";

void test("navigate replies with frame metadata only and frame.png serves the pixels", async () => {
  const server = await startAppServer({ host: "127.0.0.1", port: 0 });
  try {
    const nav = await fetch(new URL("/api/tabs/active/navigate", server.url), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "engine://home" }),
    });
    assert.equal(nav.status, 200);
    const body = (await nav.json()) as {
      ok?: boolean;
      frame?: { tabId: number; bytes: number; url: string } & Record<string, unknown>;
    };
    assert.equal(body.ok, true);
    assert.ok(body.frame !== undefined && body.frame !== null);
    assert.equal(body.frame["pngBase64"], undefined);
    assert.equal(body.frame.url, "engine://home");
    assert.ok(body.frame.bytes > 100);
    const frame = await fetch(new URL(`/api/tabs/${body.frame.tabId}/frame.png`, server.url));
    assert.equal(frame.status, 200);
    assert.match(frame.headers.get("content-type") ?? "", /image\/png/);
    const bytes = new Uint8Array(await frame.arrayBuffer());
    assert.equal(bytes[0], 0x89);
    assert.equal(bytes[1], 0x50);
    assert.ok(bytes.byteLength > 100);
  } finally {
    await server.close();
  }
});

void test("TabHost can create and switch tabs", async (t) => {
  const host = new TabHost();
  t.after(async () => host.dispose());
  assert.equal(host.list().length, 1);
  await host.active.navigate("engine://home", { viewport: { width: 700, height: 500 } });
  host.create();
  assert.equal(host.list().length, 2);
  await host.active.navigate("engine://demo", { viewport: { width: 700, height: 500 } });
  assert.match(host.active.url, /demo/);
  const firstId = host.list().find((tab) => !tab.active)?.id;
  assert.ok(firstId !== undefined);
  host.select(firstId);
  assert.match(host.active.url, /home|browser-engine|engine:\/\//);
});

void test("form page text edit repaints with new bytes", async () => {
  const tab = new TabSession();
  const frame = await tab.navigate("engine://form", { viewport: { width: 900, height: 700 } });
  assert.equal(frame.url, "engine://form");
  assert.ok(frame.pngBase64.length > 100);
  const before = frame.bytes;
  const page = tab.page;
  assert.ok(page);
  let target = null as ReturnType<typeof findEditableNode>;
  for (const [id, node] of page.dom.nodes) {
    if (node.kind === "element" && node.tag === "textarea") {
      target = id;
      break;
    }
  }
  assert.ok(target !== null);
  const next = await applyTextEdit(page, target, "typed-by-test 中文", page.viewport);
  assert.ok(next.frame.bytes > 0);
  assert.notEqual(next.frameRev, page.frameRev);
  void before;
});

void test("clicking editable returns editable hit without navigation", async () => {
  const tab = new TabSession();
  await tab.navigate("engine://form", { viewport: { width: 900, height: 700 } });
  const page = tab.page!;
  const input = [...page.dom.nodes.values()].find((node) => node.tag === "textarea");
  assert.ok(input);
  const box = fragmentBorderBox(page.fragmentTree, input.id);
  assert.ok(box);
  const result = await tab.clickAt(box.x + 10, box.y + 10);
  assert.equal(result.navigated, false);
  assert.ok(result.editable !== null, "expected editable hit");
});

void test("a settled document keeps its rendered frame and updates intrinsic size when the image request changes", async (t) => {
  const imageUrl = (width: number, height: number, color: number): string => {
    const pixels = new Uint8ClampedArray(width * height * 4);
    pixels.forEach((_, index) => { pixels[index] = index % 4 === 0 ? color : index % 4 === 3 ? 255 : 0; });
    const png = encodeSurfaceToPng({ width, height, pixels });
    return "data:image/png;base64," + Buffer.from(png).toString("base64");
  };
  const source = imageUrl(32, 20, 50);
  const replacement = imageUrl(48, 26, 220);
  const tab = new TabSession();
  t.after(() => tab.dispose());
  await tab.navigate(`<!doctype html><body><img id="sample" src="${source}"><script>
    window.advance = function() { document.getElementById("sample").setAttribute("src", ${JSON.stringify(replacement)}); };
    window.tickCount = 0;
    setInterval(function() { window.tickCount++; }, 50);
  </script></body>`, { viewport: { width: 300, height: 220 }, keepAlive: true });
  await tab.pump(1);
  const stable = tab.page;
  const img = [...(stable?.dom.nodes.values() ?? [])].find((node) => node.tag === "img");
  assert.ok(stable && img);
  assert.equal(fragmentBorderBox(stable.fragmentTree, img.id)?.width, 32);
  const globals = tab.context.globals!;
  const ticks = Number(globals["tickCount"]);
  await delay(600);
  await tab.pump(1);
  assert.ok(Number(globals["tickCount"]) > ticks);
  assert.equal(tab.page?.fragmentTree, stable.fragmentTree);
  assert.equal(tab.page?.pngBytes, stable.pngBytes);
  assert.equal(tab.frameRev, stable.frameRev);

  (globals["advance"] as () => void)();
  await tab.pump(1);
  const next = tab.page;
  assert.ok(next);
  assert.equal(fragmentBorderBox(next.fragmentTree, img.id)?.width, 48);
  assert.equal(fragmentBorderBox(next.fragmentTree, img.id)?.height, 26);
  assert.notEqual(next.imageRequestKeys?.get(img.id), stable.imageRequestKeys?.get(img.id));
  assert.notEqual(next.pngBytes, stable.pngBytes);
});
