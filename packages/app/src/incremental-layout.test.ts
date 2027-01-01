import assert from "node:assert/strict";
import { test } from "node:test";
import { packLiveSurface } from "./static-page.js";
import { fastScrollPaint, loadPage, pumpFrame, releaseLayoutCaches, repaintPage, scrollLayoutStats, setPageMemoryBudget, surfaceGeneration, trimBackgroundLayouts, trimIdleRendering, withFrameFields } from "./page.js";

const VIEWPORT = { width: 320, height: 240, devicePixelRatio: 1 };

void test("live geometry follows the viewport accepted by the renderer", async () => {
  const page = await loadPage(`<style>
    #box { width: 30px }
    @media (min-width: 400px) { #box { width: 60px } }
    </style><div id="box"></div>
    <script>window.readBox = () => document.getElementById('box').offsetWidth;</script>`,
  { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  assert.ok(page);
  try {
    const readBox = page.runtime?.globals?.["readBox"] as () => number;
    assert.equal(readBox(), 30);
    await repaintPage(page, { ...VIEWPORT, width: 480 });
    assert.equal(readBox(), 60);
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

/**
 * A page with two BFC-root panels (`overflow:hidden`) and a plain-flow
 * footer: mutating inside `.b` must replay `.a` from the fragment cache
 * while `.b` re-lays out — and the painted result must be BYTE-IDENTICAL
 * to a fresh full load of the post-mutation document.
 */
const PANELS = `<!doctype html><html><head><style>
  .a { overflow: hidden; background: #204060; color: #fff; }
  .b { overflow: hidden; background: #603020; color: #fff; padding: 4px; }
  </style></head><body>
  <div class="a"><p>alpha panel content</p></div>
  <div class="b"><p id="t">beta original</p></div>
  <footer>tail</footer>
  </body></html>`;

const PANELS_AFTER = `<!doctype html><html><head><style>
  .a { overflow: hidden; background: #204060; color: #fff; }
  .b { overflow: hidden; background: #603020; color: #fff; padding: 4px; }
  </style></head><body>
  <div class="a"><p>alpha panel content</p></div>
  <div class="b"><p id="t">beta MUTATED much longer so it definitely wraps onto a second line now</p></div>
  <footer>tail</footer>
  </body></html>`;

void test("incremental layout replays undamaged boundaries; PNG identical to fresh load", async () => {
  const page = await loadPage(
    `${PANELS}<script>window.__mutate = () => {
      document.getElementById('t').textContent =
        'beta MUTATED much longer so it definitely wraps onto a second line now';
      return true;
    };</script>`,
    { viewport: VIEWPORT, runScripts: true, keepAlive: true },
  );
  assert.ok(page !== null);
  try {
    const win = page.runtime?.globals as Record<string, unknown> | null;
    const mutate = win?.["__mutate"] as (() => boolean) | undefined;
    assert.ok(mutate !== undefined);
    assert.equal(mutate(), true);
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    const stats = next.layoutDamage?.stats;
    assert.ok(stats !== undefined, "repaint must carry the damage store");
    assert.ok(stats.hits >= 1, `expected ≥1 boundary replay, got ${JSON.stringify(stats)}`);
    assert.ok(stats.stores >= 1, `the damaged boundary must re-store, got ${JSON.stringify(stats)}`);

    // Ground truth: a fresh load of the already-mutated document paints the
    // same pixels — the replayed fragments must be geometrically exact.
    const fresh = await loadPage(PANELS_AFTER, { viewport: VIEWPORT, runScripts: false });
    assert.ok(fresh !== null);
    assert.deepEqual(next.pngBytes, fresh.pngBytes);
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("attribute mutation deep inside a boundary taints only that subtree", async () => {
  const page = await loadPage(
    `${PANELS}<script>window.__mutate = () => {
      document.getElementById('t').setAttribute('style', 'color:#ffff00');
      return true;
    };</script>`,
    { viewport: VIEWPORT, runScripts: true, keepAlive: true },
  );
  assert.ok(page !== null);
  try {
    const win = page.runtime?.globals as Record<string, unknown> | null;
    (win?.["__mutate"] as () => boolean)();
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    const stats = next.layoutDamage?.stats;
    // The edit lands inside `.b` — `.b` re-lays out, `.a` replays clean.
    assert.ok(stats !== undefined && stats.hits >= 1, JSON.stringify(stats));
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("scroll repaint bumps the epoch — pinned/fixed geometry never serves stale entries", async () => {
  const page = await loadPage(
    `<!doctype html><body style="margin:0">
      <div style="overflow:hidden;height:400px"><p>tall</p></div>
      <div style="overflow:hidden;position:fixed;top:0">pinned</div>
    </body>`,
    { viewport: VIEWPORT, runScripts: true, keepAlive: true },
  );
  assert.ok(page !== null);
  try {
    const before = page.layoutDamage?.stats.hits ?? 0;
    const next = await repaintPage(page, page.viewport, page.focus, 120);
    const stats = next.layoutDamage?.stats;
    // The scroll-Y change bumped the epoch: this frame may not hit at all.
    assert.ok(stats !== undefined && stats.hits === before, JSON.stringify(stats));
    assert.equal(next.layoutInputs, "320,240,120,1");
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("inserted <style> marks global damage — nothing replays stale", async () => {
  const page = await loadPage(
    `${PANELS}<script>window.__mutate = () => {
      const st = document.createElement('style');
      st.textContent = '.a { background: #660000; }';
      document.head.appendChild(st); return true;
    };</script>`,
    { viewport: VIEWPORT, runScripts: true, keepAlive: true },
  );
  assert.ok(page !== null);
  try {
    const win = page.runtime?.globals as Record<string, unknown> | null;
    (win?.["__mutate"] as () => boolean)();
    // The inserted <style> is a global restyle source — every boundary must
    // miss on the next layout rather than replay against the new sheet.
    assert.equal(page.layoutDamage?.global, true);
    const next = await repaintPage(page, page.viewport, page.focus, page.scrollY);
    assert.ok(next.pngBytes !== undefined);
    assert.ok(next.layoutDamage !== undefined);
    // consume() ran during the render — the flag cleared for the next frame.
    assert.equal(next.layoutDamage?.global, false);
  } finally {
    page.runtime?.disposeWorkers?.();
  }
});

void test("pinned scroll reuses stable subtrees and matches a fresh paint after cache eviction", async () => {
  const html = `<!doctype html><style>header{position:sticky;top:0;background:red}
    aside{position:fixed;right:6px;top:30px;background:blue}section{height:43px;overflow:hidden}
    section:nth-child(odd){background:#fe8}</style><header>Header</header><aside>Pin</aside>
    ${Array.from({ length: 40 }, (_, i) => `<section><p>Card ${i}</p></section>`).join("")}<script>window.live=1</script>`;
  const load = () => loadPage(html, { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  const page = await load();
  const reference = await load();
  assert.ok(page && reference);
  try {
    const first = await fastScrollPaint(page, VIEWPORT, 45);
    const original = Buffer.from(first.raster!.pixels);
    const next = await fastScrollPaint(first, VIEWPORT, 320);
    assert.equal(scrollLayoutStats(next)?.projections, 2);
    let shared = 0;
    for (const [id, fragment] of next.fragmentTree.fragments) {
      if (first.fragmentTree.fragments.get(id) === fragment && next.dom.nodes.get(fragment.node)?.tag === "section") shared++;
    }
    assert.equal(shared, 40);
    const full = await repaintPage(reference, VIEWPORT, reference.focus, 320);
    assert.equal(Buffer.compare(Buffer.from(next.raster!.pixels), Buffer.from(full.raster!.pixels)), 0);
    releaseLayoutCaches(next);
    assert.equal(scrollLayoutStats(next), undefined);
    const back = await fastScrollPaint(next, VIEWPORT, 45);
    assert.equal(Buffer.compare(Buffer.from(back.raster!.pixels), original), 0);
  } finally {
    page.runtime?.disposeWorkers?.();
    reference.runtime?.disposeWorkers?.();
  }
});

void test("background layout retains bounded clean boundaries while replaying edits at resume", async t => {
  const page = await loadPage(PANELS + '<script>window.change = () => document.querySelector(".b").textContent = "new text"</script>',
    { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  assert.ok(page?.layoutDamage);
  t.after(() => page.runtime?.disposeWorkers?.());
  const before = page.layoutDamage.stats.hits;
  page.runtime?.setHidden?.(true);
  setPageMemoryBudget(page, true);
  (page.runtime?.globals?.["change"] as () => void)();
  assert.ok(page.layoutDamage.entries.size <= 2048);
  page.runtime?.setHidden?.(false);
  setPageMemoryBudget(page, false);
  const resumed = await repaintPage(page, page.viewport);
  assert.ok(page.layoutDamage.stats.hits > before);
  releaseLayoutCaches(resumed);
  const fresh = await repaintPage(resumed, resumed.viewport);
  assert.deepEqual(resumed.pngBytes, fresh.pngBytes);
});

void test("local card restyle retains unaffected painted rows under nth-child and matches fresh pixels", async t => {
  const feed = (active: boolean, sibling = false) => `<!doctype html><style>
    body{margin:0}section{height:18px;display:flex;background:#fcd}
    section:nth-child(even){background:#fc8}section.large{height:35px;background:#ace}
    ${sibling ? "section.large + section{height:28px;background:#ef2}" : ""}
  </style><main>${Array.from({length:40}, (_, i) =>
    `<section id="r${i}" class="${i === 3 && active ? "large" : ""}"><span>Card ${i}</span></section>`).join("")}</main>
  <script>window.change = () => document.getElementById("r3").className = "large"</script>`;
  for (const sibling of [false, true]) {
    const options = { viewport: VIEWPORT, runScripts: true, keepAlive: true };
    const page = await loadPage(feed(false, sibling), options);
    assert.ok(page?.layoutDamage);
    t.after(() => page.runtime?.disposeWorkers?.());
    const prior = page.layoutDamage.flow?.sequence;
    assert.ok(prior);
    (page.runtime?.globals?.["change"] as () => void)();
    if (!sibling) assert.equal(page.layoutDamage.content.size, 1);
    const next = await repaintPage(page, VIEWPORT);
    const reference = await loadPage(feed(true, sibling), options);
    assert.ok(reference?.pngBytes);
    t.after(() => reference.runtime?.disposeWorkers?.());
    assert.equal(Buffer.compare(Buffer.from(next.pngBytes), Buffer.from(reference.pngBytes)), 0);
    if (!sibling) assert.ok(next.layoutDamage?.flow?.sequence?.ids === prior.ids);
  }
});

void test("coalesced mutations keep the earliest repaint deadline and flush the final change", async t => {
  const page = await loadPage(`<div id="box">a</div><script>
    window.change = text => document.getElementById("box").textContent = text;
  </script>`, { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  assert.ok(page?.runtime);
  try {
    const change = page.runtime.globals?.["change"] as (text: string) => void;
    const start = performance.now();
    let now = start;
    t.mock.method(performance, "now", () => now);
    const initial = withFrameFields(page, { lastFullPumpPaintAt: start, lastFullPumpPaintCostMs: 4 });
    change("b");
    const pending = await pumpFrame(initial, 0);
    const due = pending.pumpPaintDueAt;
    assert.ok(due !== undefined && due > now && due < start + 17);
    assert.equal(pending.frameRev, initial.frameRev);
    now += 5;
    change("c");
    const busy = withFrameFields(pending, { lastFullPumpPaintCostMs: 80 });
    const second = await pumpFrame(busy, 0);
    assert.equal(second.pumpPaintDueAt, due);
    now = due;
    const final = await pumpFrame(second, 0);
    assert.equal(final.pumpPaintPending, false);
    assert.equal(final.pumpPaintDueAt, undefined);
    assert.ok(final.frameRev > initial.frameRev);
    assert.equal(final.layoutMutationCount, page.runtime.mutations());
  } finally {
    page.runtime.disposeWorkers?.();
  }
});

void test("first update after a costly initial layout reserves time and paints before draining again", async t => {
  const page = await loadPage('<div id="a">old</div><script>window.edit=()=>document.getElementById("a").textContent="new"</script>',
    { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  assert.ok(page?.runtime);
  const runtime = page.runtime;
  t.after(() => runtime.disposeWorkers?.());
  let now = performance.now();
  t.mock.method(performance, "now", () => now);
  let calls = 0;
  t.mock.method(runtime, "drainClassic", (deadline: number) => {
    calls++;
    assert.equal(deadline, now + 4);
    (runtime.globals?.["edit"] as () => void)();
    now += 5;
    return Promise.resolve();
  });
  const first = await pumpFrame(withFrameFields(page, { layoutCostMs: 30 }), 0);
  assert.equal(first.pumpLayoutBeforeTasks, true);
  assert.equal(first.frameRev, page.frameRev);
  const painted = await pumpFrame(first, 0);
  assert.equal(calls, 1);
  assert.equal(painted.layoutMutationCount, runtime.mutations());
  assert.equal(painted.pumpPaintPending, false);
  assert.ok(painted.frameRev > page.frameRev);
});

void test("overdue playback timers get extra time only while video needs more data", async t => {
  const page = await loadPage('<video></video><script>window.loaded=true</script>',
    { viewport: VIEWPORT, runScripts: true, keepAlive: true });
  assert.ok(page?.runtime && page.media);
  const runtime = page.runtime;
  t.after(() => runtime.disposeWorkers?.());
  const now = performance.now();
  let low = false;
  const budgets: number[] = [];
  t.mock.method(performance, "now", () => now);
  t.mock.method(page.media, "isPlaying", () => true);
  t.mock.method(page.media, "hasOpenVideoSource", () => true);
  t.mock.method(page.media, "needsVideoData", () => low);
  const playing = withFrameFields(page, { runtime: withFrameFields(runtime, {
    nextClassicTaskAt: () => performance.timeOrigin + now - 500,
    drainClassic: (deadline = Infinity) => { budgets.push(deadline - now); return Promise.resolve(); },
  }) });
  await pumpFrame(playing, 0);
  low = true;
  await pumpFrame(playing, 0);
  assert.equal(budgets.length, 2);
  assert.ok(budgets[0]! > 0 && budgets[0]! <= 12.001);
  assert.ok(Math.abs(budgets[1]! - 64) < 0.001);
});

void test("idle pages divide the renderer fragment budget and restore the same pixels", async t => {
  const html = "<!doctype html><style>section{display:flex;height:20px}</style>" +
    "<section><span>hello</span><span>world</span></section>".repeat(240) + "<script>window.ready=true</script>";
  const pages = await Promise.all([0, 1].map(async () => {
    const page = await loadPage(html, { viewport: VIEWPORT, runScripts: true, keepAlive: true });
    assert.ok(page?.layoutDamage);
    t.after(() => page.runtime?.disposeWorkers?.());
    page.runtime?.setHidden?.(true);
    setPageMemoryBudget(page, true);
    return page;
  }));
  const cost = (packed: boolean) => pages.reduce((total, page) => {
    for (const entry of page.layoutDamage!.entries.values()) {
      const shared = packed && entry.descendants.size <= 8 && [...entry.descendants].every(
        ([key, fragment]) => page.fragmentTree.fragments.get(key) === fragment);
      total += shared ? 1 : entry.descendants.size + 1;
    }
    return total;
  }, 0);
  assert.ok(cost(false) > 2048);
  trimBackgroundLayouts(pages);
  const packedCost = cost(true);
  assert.ok(packedCost <= 2048);
  trimIdleRendering(pages);
  assert.equal(cost(true), packedCost);
  assert.ok(pages.every(page => page.layoutDamage!.entries.size >= 200));
  const page = pages[0]!;
  const hits = page.layoutDamage!.stats.hits;
  page.runtime?.setHidden?.(false);
  setPageMemoryBudget(page, false);
  const resumed = await repaintPage(page, page.viewport);
  assert.ok(page.layoutDamage!.stats.hits >= hits + 200);
  releaseLayoutCaches(resumed);
  const fresh = await repaintPage(resumed, resumed.viewport);
  assert.deepEqual(resumed.pngBytes, fresh.pngBytes);
});

void test("a released native surface can repair a changed region from its compressed frame", async t => {
  const page = await loadPage(`<!doctype html><style>body{margin:0}.mark{width:40px;height:40px;background:red}</style>
    <div class="mark"></div><script>window.change=()=>document.querySelector(".mark").style.backgroundColor="blue"</script>`,
  { viewport: { width: 600, height: 400, devicePixelRatio: 1 }, runScripts: true, keepAlive: true, nativeSurface: true });
  assert.ok(page?.nativePixels);
  t.after(() => page.runtime?.disposeWorkers?.());
  const original = page.nativePixels.peekRaster();
  assert.ok(original);
  const packed = packLiveSurface(original.pixels);
  if (!packed) return t.skip("Zstandard unavailable");
  page.nativePixels.rememberCompressed(original.pixels, packed.pixels);
  setPageMemoryBudget(page, true);
  assert.equal(page.nativePixels.peekRaster(), undefined);
  (page.runtime?.globals?.["change"] as () => void)();
  setPageMemoryBudget(page, false);
  const resumed = await repaintPage(page, page.viewport);
  assert.ok(resumed.paintDamage?.repaired);
  assert.deepEqual([...resumed.raster!.pixels.slice(0, 4)], [0, 0, 255, 255]);
});

void test("restored frame ownership can be released again after a second hide", async t => {
  const page = await loadPage("<!doctype html><body style='background:green'>", {
    viewport: { width: 512, height: 320, devicePixelRatio: 1 }, nativeSurface: true,
  });
  assert.ok(page?.nativePixels);
  const original = page.nativePixels.peekRaster()!;
  const packed = packLiveSurface(original.pixels);
  if (!packed) return t.skip("Zstandard unavailable");
  const generation = surfaceGeneration(original.pixels);
  page.nativePixels.rememberCompressed(original.pixels, packed.pixels);
  assert.equal(page.nativePixels.compressedSurface(), undefined);
  setPageMemoryBudget(page, true);
  setPageMemoryBudget(page, false);
  assert.deepEqual(page.nativePixels.compressedSurface(), { width: 512, height: 320, generation, bytes: packed.pixels });
  assert.equal(page.nativePixels.peekRaster(), undefined);
  assert.equal(page.nativePixels.restoreRaster(1024, 640), undefined);
  const restored = page.nativePixels.restoreRaster(512, 320);
  assert.ok(restored);
  assert.equal(restored.pixels.byteLength, 512 * 320 * 4);
  assert.equal(page.nativePixels.rasterForTransfer(), restored);
  assert.equal(surfaceGeneration(restored.pixels), generation);
  assert.equal(page.nativePixels.compressedFor(original.pixels), undefined);
  assert.ok(page.nativePixels.compressedFor(restored.pixels));
  setPageMemoryBudget(page, true);
  assert.equal(page.nativePixels.peekRaster(), undefined);
  setPageMemoryBudget(page, false);
  const exposed = page.nativePixels.raster;
  assert.equal(exposed.pixels[1], 128);
  assert.equal(page.nativePixels.compressedFor(exposed.pixels), undefined);
});

void test("compressed initial frame releases only unpinned pixels and restores the same generation", async t => {
  const page = await loadPage("<!doctype html><body style='background:#124567'>", {
    viewport: { width: 600, height: 400, devicePixelRatio: 1 }, nativeSurface: true,
  });
  assert.ok(page?.nativePixels);
  const native = page.nativePixels;
  const source = native.rasterForTransfer().pixels;
  const original = source.slice();
  const generation = surfaceGeneration(source);
  const packed = packLiveSurface(source);
  if (!packed) return t.skip("Zstandard unavailable");
  native.rememberCompressed(source, packed.pixels, true);
  assert.equal(native.peekRaster(), undefined);
  assert.equal(native.compressedSurface()?.generation, generation);
  const restored = native.raster.pixels;
  assert.deepEqual(restored, original);
  assert.equal(surfaceGeneration(restored), generation);
  native.rememberCompressed(restored, packed.pixels, true);
  assert.equal(native.peekRaster()?.pixels, restored);
  assert.deepEqual(restored, original);
});
