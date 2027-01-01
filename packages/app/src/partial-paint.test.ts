import assert from "node:assert/strict";
import { test } from "node:test";
import { loadPage, repaintPage, surfaceGeneration } from "./page.js";

const VIEWPORT = { width: 320, height: 240, devicePixelRatio: 1 };

/**
 * RFC 0039 retained raster: a repaint after a small DOM mutation must repair
 * the SAME pixel buffer in place (damage-scissored) and produce output that
 * is byte-identical to a from-scratch load of the mutated document.
 */
const PANELS = (label: string) => `<!doctype html><html><head><style>
  .band { background: #204060; height: 40px; }
  .edit { background: #603020; color: #fff; }
  </style></head><body>
  <div class="band"></div>
  <div class="edit"><p id="t">${label}</p></div>
  <div class="band"></div>
  </body></html>`;

void test("partial repaint repairs the retained buffer — PNG identical to fresh", async () => {
  const page = await loadPage(
    `${PANELS("before")}<script>window.__mutate = () => {
      document.getElementById('t').textContent = 'after MUTATED content';
      return true;
    };</script>`,
    { viewport: VIEWPORT, runScripts: true, keepAlive: true },
  );
  assert.ok(page !== null);
  try {
    const retained = page.raster;
    assert.ok(retained != null, "first render must publish its raster");
    const win = page.runtime?.globals as Record<string, unknown> | null;
    const mutate = win?.["__mutate"] as (() => boolean) | undefined;
    assert.ok(mutate !== undefined);
    mutate();
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    // The retained buffer is repaired IN PLACE — same allocation survives.
    assert.ok(next.raster != null);
    assert.equal(next.raster?.pixels, retained.pixels, "partial repaint reused the buffer");
    const fresh = await loadPage(PANELS("after MUTATED content"), {
      viewport: VIEWPORT,
      runScripts: false,
    });
    assert.ok(fresh !== null);
    assert.deepEqual(next.pngBytes, fresh.pngBytes, "damaged render == full render");
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("a no-change repaint short-circuits to the retained pixels", async () => {
  const page = await loadPage(PANELS("static"), { viewport: VIEWPORT });
  assert.ok(page !== null);
  const retained = page.raster;
  const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
  assert.equal(next.raster?.pixels, retained?.pixels);
  assert.deepEqual(next.pngBytes, page.pngBytes, "unchanged input ⇒ unchanged frame");
});

void test("two distant edits repair two damage clusters, not the gap between", async () => {
  const SPLIT = (a: string, b: string) => `<!doctype html><html><head><style>
    body { margin: 0 }
    p { margin: 0; height: 30px; background: #eee; }
    .gap { height: 140px; }
    </style></head><body>
    <p id="t">${a}</p>
    <div class="gap"></div>
    <p id="b">${b}</p>
    </body></html>`;
  const page = await loadPage(
    `${SPLIT("top", "bottom")}<script>window.__mutate = () => {
      document.getElementById('t').textContent = 'TOP changed text';
      document.getElementById('b').textContent = 'BOTTOM changed text';
      return true;
    };</script>`,
    { viewport: VIEWPORT, runScripts: true, keepAlive: true },
  );
  assert.ok(page !== null);
  try {
    const retained = page.raster;
    const win = page.runtime?.globals as Record<string, unknown> | null;
    (win?.["__mutate"] as (() => boolean) | undefined)?.();
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    assert.equal(next.raster?.pixels, retained?.pixels, "partial repair kept the buffer");
    assert.equal(next.paintDamage?.repaired, true);
    // Two 30px bands (plus glyph slack) must stay well under the full frame;
    // the union of the two sites would be ~240px tall.
    const area = next.paintDamage?.damageArea ?? 0;
    assert.ok(area > 0, "some damage was repaired");
    assert.ok(
      area <= VIEWPORT.width * VIEWPORT.height / 2,
      `damage area ${area} should exclude the untouched middle`,
    );
    const fresh = await loadPage(SPLIT("TOP changed text", "BOTTOM changed text"), {
      viewport: VIEWPORT,
      runScripts: false,
    });
    assert.ok(fresh !== null);
    assert.deepEqual(next.pngBytes, fresh.pngBytes, "multi-cluster repair == full render");
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("an unchanged transformed layer reuses its surface; outside edits stay partial", async () => {
  const LAYERED = (layerText: string, outside: string) => `<!doctype html><html><head><style>
    body { margin: 0 }
    .layer { transform: translateX(12px); background: #ddd; padding: 6px; width: 220px; }
    .outside { margin: 0; height: 30px; background: #eee; }
    </style></head><body>
    <div class="layer"><p id="t">${layerText}</p></div>
    <p class="outside" id="o">${outside}</p>
    </body></html>`;
  const page = await loadPage(
    `${LAYERED("layer text", "before")}<script>window.__mutate = () => {
      document.getElementById('o').textContent = 'outside changed';
      return true;
    };</script>`,
    { viewport: VIEWPORT, runScripts: true, keepAlive: true },
  );
  assert.ok(page !== null);
  try {
    const retained = page.raster;
    assert.ok(retained?.layers?.[0] != null, "transformed layer retained");
    const win = page.runtime?.globals as Record<string, unknown> | null;
    (win?.["__mutate"] as (() => boolean) | undefined)?.();
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    assert.equal(next.raster?.pixels, retained?.pixels, "damage kept and repaired in place");
    assert.equal(next.paintDamage?.repaired, true);
    const fresh = await loadPage(LAYERED("layer text", "outside changed"), {
      viewport: VIEWPORT,
      runScripts: false,
    });
    assert.ok(fresh !== null);
    assert.deepEqual(next.pngBytes, fresh.pngBytes, "reused layer == fresh full render");
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("editing inside a transformed layer falls back to a full render", async () => {
  const LAYERED = (layerText: string) => `<!doctype html><html><head><style>
    body { margin: 0 }
    .layer { transform: translateX(12px); background: #ddd; padding: 6px; width: 220px; }
    </style></head><body><div class="layer"><p id="t">${layerText}</p></div></body></html>`;
  const page = await loadPage(
    `${LAYERED("short")}<script>window.__mutate = () => {
      document.getElementById('t').textContent = 'a much longer layer text that changes the layer';
      return true;
    };</script>`,
    { viewport: VIEWPORT, runScripts: true, keepAlive: true },
  );
  assert.ok(page !== null);
  try {
    const win = page.runtime?.globals as Record<string, unknown> | null;
    (win?.["__mutate"] as (() => boolean) | undefined)?.();
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    const fresh = await loadPage(LAYERED("a much longer layer text that changes the layer"), {
      viewport: VIEWPORT,
      runScripts: false,
    });
    assert.ok(fresh !== null);
    assert.deepEqual(next.pngBytes, fresh.pngBytes, "changed layer render == fresh");
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("native repairs recycle exclusive storage and keep published pixels stable", async t => {
  const page = await loadPage(`${PANELS("old")}<script>
    window.edit = value => { document.getElementById("t").textContent = value }
  </script>`, { viewport: VIEWPORT, runScripts: true, keepAlive: true, nativeSurface: true });
  assert.ok(page?.runtime && page.nativePixels);
  t.after(() => page.runtime?.disposeWorkers?.());
  const edit = page.runtime.globals?.["edit"] as (value: string) => void;
  const old = page.nativePixels.peekRaster()!;
  const generation = surfaceGeneration(old.pixels);
  const bytes = (data: Uint8ClampedArray) => Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  const original = old.pixels.slice();
  edit("replacement");
  const next = await repaintPage(page, VIEWPORT);
  const snapshot = next.raster!;
  assert.ok(snapshot.pixels.buffer === old.pixels.buffer);
  assert.notEqual(surfaceGeneration(snapshot.pixels), generation);
  assert.equal(snapshot.update?.base, generation);
  assert.ok(Buffer.compare(bytes(page.raster!.pixels), bytes(original)) === 0);
  const pinned = snapshot.pixels.slice();
  edit("new");
  const last = await repaintPage(next, VIEWPORT);
  assert.ok(last.raster!.pixels.buffer !== snapshot.pixels.buffer);
  assert.ok(Buffer.compare(bytes(pinned), bytes(snapshot.pixels)) === 0);
  const reference = await loadPage(PANELS("new"), { viewport: VIEWPORT, nativeSurface: true });
  assert.ok(reference?.raster && Buffer.compare(bytes(last.raster!.pixels), bytes(reference.raster.pixels)) === 0);
});
