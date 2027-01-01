import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import { layout, layoutSegments } from "@browser-engine/layout";
import { SurfaceCompositor } from "../../packages/app/dist/compositor.js";
import { applySurfacePatch, markScroll, packSurface, patchPixelBytes } from "../../packages/app/dist/surface-patch.js";
import { hitTestPaintBounds } from "@browser-engine/paint";
import { hitTestPage, loadPage, fastScrollPaint, repaintPage, surfaceGeneration } from "../../packages/app/dist/page.js";

const viewport = { width: 360, height: 240, devicePixelRatio: 1 };
const html = `<!doctype html><style>body{margin:0}section{height:42px;background:#bbf}section:nth-child(odd){background:#fca}
  aside{position:fixed;right:5px;top:5px;background:#fff}main{padding:1px}</style><aside>fixed</aside><main>${
  Array.from({length:480}, (_,i)=>`<section>Item ${i}</section>`).join("")
}</main><script>window.live = true</script>`;
const load = () => loadPage(html, { viewport, keepAlive: true, nativeSurface: true, runScripts: true });
const page = await load();
const reference = await load();
const compositor = new SurfaceCompositor();
try {
  const style = page.runtime.layoutStyles({ type: "screen", widthPx: 360, heightPx: 240, resolutionDppx: 1 }, 0).compute;
  const options = {viewportWidth: 360, viewportHeight: 240};
  const sync = { entries: new Map(), clean: () => true, epoch: 0 };
  const baseline = layout(page.dom, style, { ...options, incremental: sync });
  const incremental = { entries: new Map(), clean: () => true, epoch: 0 };
  const steps = layoutSegments(page.dom, style, { ...options, incremental });
  let slices = 0;
  for (;;) {
    const step = steps.next();
    if (step.done) {
      assert.deepEqual(step.value, baseline);
      break;
    }
    slices++;
    await setImmediate();
  }
  assert(slices > 10);
  assert(incremental.entries.size > 0);
  const warm = layout(page.dom, style, { ...options, incremental });
  assert.deepEqual(warm, layout(page.dom, style, { ...options, incremental: sync }));
  const geometry = tree => Array.from(tree.fragments.values(), f => [f.node, f.box]).sort(([a], [b]) => a - b);
  assert.deepEqual(geometry(warm), geometry(baseline));
  let frame = page;
  const backing = Buffer.from(frame.raster.pixels);
  let base = surfaceGeneration(frame.raster.pixels);
  await compositor.compose({ ...viewport, pixels: Uint8Array.from(backing), patch: false, generation: base, token: 0 });
  let transferred = 0, shifts = 0;
  const damage = [];
  for (const y of [24, 48, 25, 0]) {
    frame = await fastScrollPaint(frame, viewport, y);
    const pixels = Buffer.from(frame.raster.pixels);
    const generation = surfaceGeneration(frame.raster.pixels);
    const update = frame.raster.update;
    const bytes = update && patchPixelBytes(update.rects, viewport.width, viewport.height);
    const patch = bytes !== undefined && update.base === base;
    const packet = patch ? packSurface(pixels, viewport.width, update.rects, bytes, 0) : pixels;
    if (patch && update.scrollRows) {
      markScroll(packet, update.scrollRows);
      shifts++;
    }
    if (patch) applySurfacePatch(packet, viewport.width, viewport.height, backing);
    else pixels.copy(backing);
    assert(backing.equals(pixels));
    transferred += packet.length;
    await compositor.compose({ ...viewport, pixels: Uint8Array.from(packet), patch, generation, base, token: 1 });
    const parts = await compositor.restoreParts({ ...viewport, generation });
    assert(parts && Buffer.concat(parts).equals(pixels));
    base = generation;
    const full = await repaintPage(reference, viewport, null, y);
    assert(pixels.equals(Buffer.from(full.raster.pixels)), "Pixels differ at " + y);
    for (const [x, local] of [[10, 3], [313, 16], [135, 115], [39, 239]]) {
      const direct = hitTestPaintBounds(frame.fragmentTree, frame.paintStyleOf, x, local + frame.scrollY, frame.dom, true);
      assert.deepEqual(hitTestPage(frame, x, local, true), direct);
    }
    damage.push(frame.paintDamage.damageArea / (viewport.width * viewport.height));
  }
  console.log({slices, fragments: baseline.fragments.size, damage, shifts, transferred, fullBytes: backing.length * damage.length});
  assert(shifts && transferred < backing.length * damage.length);
  assert(damage.some(v => v < 0.75));
} finally {
  compositor.close();
  page.runtime?.disposeWorkers?.();
  reference.runtime?.disposeWorkers?.();
}

const rows = `<!doctype html><style>body{margin:0}section{height:42px;background:linear-gradient(white,orange)}</style><main>${
  Array.from({length:480}, (_,i)=>`<section>Item ${i}</section>`).join("")
}</main>`;
const open = source => loadPage(source, { viewport, keepAlive: true, nativeSurface: true, runScripts: true });
const eager = await open(rows);
let lazy = await open(rows.replace("42px;", "42px;content-visibility:auto;"));
try {
  const initial = lazy.fragmentTree.fragments.size, full = eager.fragmentTree.fragments.size;
  assert(initial < full && lazy.fragmentTree.deferredTop > viewport.height);
  assert.equal(eager.contentHeight, lazy.contentHeight);
  for (const y of [0, 84, 480, 8400, 19920, 15540, 15120, 140]) {
    lazy = await fastScrollPaint(lazy, viewport, y);
    const expected = await repaintPage(eager, viewport, null, y);
    assert(lazy.fragmentTree.fragments.size < full * 0.6);
    if (y > 1000) assert(lazy.fragmentTree.deferredBottom > 0);
    const tree = lazy.fragmentTree;
    assert.equal(new Set(tree.fragments.keys()).size, tree.fragments.size);
    for (const fragment of tree.fragments.values()) for (const child of fragment.children) assert(tree.fragments.has(child));
    for (const top of [5, 73, 213]) assert.equal(hitTestPage(lazy, 12, top)?.node, hitTestPage(expected, 12, top)?.node);
    if (y === 8400) assert(lazy.fragmentTree.deferredTop > y + viewport.height * 3);
    if (y === 15540) assert(lazy.fragmentTree.deferredBottom < y - viewport.height * 2);
    assert(Buffer.from(lazy.raster.pixels).equals(Buffer.from(expected.raster.pixels)), "Viewport mismatch at " + y);
  }
  console.log({ initial, full, height: lazy.contentHeight });
} finally {
  lazy.runtime?.disposeWorkers?.();
  eager.runtime?.disposeWorkers?.();
}
