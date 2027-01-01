# RFC 0039 — Paint Invalidation + Retained Surface

Phase 6 (perf). Before this RFC every repaint rasterized the full display
list into a fresh pixel buffer — a no-change repaint did the same work as a
first paint, and a single-character edit repainted the whole viewport.

This RFC adds **display-list diffing → damage rects → scissored repair into
a retained surface**. The output contract is unchanged: every frame still
produces a complete, correct `Uint8ClampedArray`; damage only restricts which
pixels are recomputed.

## Data flow

```
prev clipped commands ─┐
                        ├─ diffCommands ──► damage = ∪ bounds(changed middle)
next clipped commands ─┘        + prev/next focus-overlay bounds
                                     │
        ┌────────────────────────────┤
        ▼                            ▼
  damage = null               renderDisplayListOnGpu(list, …,
  → retained pixels as-is         { damage, into: prev.pixels })
                                   ├─ translate: skip draw ops whose
                                   │   bounds miss the damage rect
                                   └─ renderProgram: clipStack[0]=damage
                                       fills scissored · layer composite
                                       clipped · damage rect cleared to bg
```

## The differ (`ir/display-diff.ts`)

Prefix/suffix trim, then a longest-common-subsequence pass over the
divergent middle. Insertions and localized edits realign through the LCS;
a reorder damages only the commands that did not survive the alignment
(the DP is capped at 4M cells, with a conservative "all middle changed"
fallback beyond that). A middle containing clip/layer envelope commands
skips LCS entirely — those commands have no paint bound and their order is
semantic, so pairing one with an identical command elsewhere would
under-damage the pixels it governs.

- `paintCmdEqual` deep-compares per op. `image`/`tile` compare `src` by
  **identity**: every producer mints a fresh `DecodedImage` when pixels
  change (canvas rasterize returns a new object when dirty, media
  materializes a new frame per timestamp, decoded `<img>`s are stable), so
  identity equality is the correct change detector.
- `paintCmdBounds` gives each draw op's paint footprint. `text` bounds are
  computed from glyph offsets+advances+fontSize — not a fixed box guess —
  and cover the glyph band BELOW the baseline (the rasterizer places quads
  at `baseline + ascent - glyphTop`). An empty run is a zero-area rect at
  its origin, not "unbounded": blank lines between blocks are common and
  must not disable the diff.
- The diff returns **damage clusters** (`damages`): each changed command's
  bound, with overlapping clusters merged. Two far-apart edits stay two
  rects. A `damage` union is still reported for callers that need one rect.
- Envelope ops (`pop-clip`, `push-layer`, `pop-layer`) inside a changed span
  contribute the caller's `unbounded` rect — a changed clip or layer
  envelope can redirect output arbitrarily far. (`push-clip` carries the
  clip's own rect as its bound.)

## Scissored repair (`gpu/executor.ts`)

`renderProgram(program, { damage, into })`:

- `into` is the previous frame's `pixels` — reused only when its size
  matches. Otherwise, or when `damage` is absent, a fresh buffer is
  allocated and fully cleared (exactly the old behaviour).
- With damage: only the damage rect is re-cleared to the background, the
  clip stack seeds at the damage rect, and every fill op is scissored
  through it. `compositeLayer` is clipped to the damage rect — pixels
  outside damage provably retain the previous frame's content.
- **Self-enforcing guard**: the executor pre-scans for `push-layer` commands
  with a non-identity `transform` or a `filter`. Both resample/write outside
  their own content bounds (transform samples anywhere; blur bleeds at
  edges), so a NON-REUSABLE one drops the damage hint to a full render.
  Retained layers with identical content/params are safe: their output
  outside the damage is provably unchanged.

Translate-level skip in `renderDisplayListOnGpu` removes draw ops whose
bounds miss the damage rect entirely; envelope commands are never skipped
(a clip's bounds are not the bounds of the content it gates, and dropping
`push-clip` alone would orphan its `pop-clip`).

`applyCommand`'s `clear` now honours the clip stack — previously it ignored
clips and would have wiped a retained buffer whole.

## Retained layer surfaces

Compositing layers with a `transform` or `filter` resample or bleed outside
their content bounds. Previously their mere presence dropped the damage hint
and re-rasterized every layer each frame. Now:

- `ListDiff` also reports `layerCount`, `layersStable` (the push-layer
  sequence/params are identical) and `changedLayers` (ordinals whose
  content or envelope changed). `mergeRects` is unchanged.
- The executor retains a transformed/filtered layer's **post-filter**
  full-canvas buffer plus its region. On the next frame, a layer whose
  ordinal is `reuseLayers[i]` is skipped (its commands, including nested
  layers) and the retained surface is composited with the current
  opacity/transform. Nested layers render WITHOUT the base damage scissor so
  a retained parent surface is complete.
- The damage hint survives only when **every** transformed/filtered layer is
  reusable; otherwise the frame falls back to a full render (a changed
  transformed layer's on-screen footprint can move outside any source
  bounds). `renderDisplayListOnGpu` decides this before its destructive
  translate-level command culling, so a dropped hint always renders the
  complete list.
- Reused layers carry forward into the next frame's cache; rendered ones
  replace their entry. Opacity-only layers are not retained (they do not
  force a full render, so the cache would only add memory).

## Page wiring (`app/page.ts`)

- `PageState.raster` retains `{ commands (clipped list), pixels, w, h,
  focusRect }`; `PageState.paintDamage` reports the last render's diff
  stats (`unchangedCommands`, `changedCommands`, `damageArea`,
  `identical`, `repaired`) for the benchmark surface.
- `renderWithDamage` collects `diff.damages ∪ prev.focusRect ∪
  next.focusRect` into viewport-clipped clusters (overlap-merged, capped at
  eight; extras fold into the first). The focus overlay paints post-raster
  into the same buffer, so its bounds must damage or stale ring/caret
  pixels persist. Zero clusters short-circuits: the retained buffer is
  returned untouched (`identical: true`), skipping rasterization entirely.
- Each cluster is one scissored pass into the SAME retained buffer
  (`renderDisplayListOnGpu({damage, into})`). Draw ops whose bounds miss a
  cluster are skipped for that pass, so the pixels between far-apart
  clusters are never touched. If a pass drops the damage hint (a changed
  transformed layer), it returns a fresh fully-rendered buffer and the loop
  stops.
- Both repaint paths (`renderDom` via `repaintPage`, and `fastScrollPaint`)
  go through it. Scroll shifts nearly all command positions, so scrolling
  correctly degrades to ~full-viewport damage.

## Evidence

`benchmark-evidence.json → paintDamage`: 120 static panels + one text edit
→ `repaired: true`, `partialCorrect: true` (byte-identical to a fresh full
load), no-change repaint is a raster no-op, damage ≈ 2% of viewport.
`partial-paint.test.ts` also mutates two distant bands: the repaired buffer
stays byte-identical to a fresh load while `damageArea` excludes the gap
between the clusters. A transformed layer + an edit outside it keeps the
retained buffer in place (layer surface reused); editing the layer's own
content falls back to a full render and still matches a fresh load.
`partial-render.test.ts` covers the executor seam directly (reused vs
changed transformed layer), and `display-diff.test.ts` pins
`layersStable`/`changedLayers`.
`warmRepaintMs`/`coldRepaintMs` are whole-`repaintPage` wall-times —
dominated by layout+PNG encode — reported as context, not as a raster
speedup claim. The fill-level savings scale with damage area, not repaint
time.

## Honest boundaries

- **What is saved**: per-pixel fill work inside the undamaged region, layer
  compositing outside damage, and the whole raster pass on identical frames.
  Command translation, layout, style, and PNG encode still run per frame.
- **Multiple disjoint damage rects** (overlap-merged clusters, capped at
  eight) — two far-apart edits repair two bands and leave the gap between
  them untouched. Still rectangular (no tile grid); more than eight
  clusters fold together, and a changed envelope still damages the whole
  viewport.
- A **changed** transformed/filtered layer still forces a full render: its
  transformed output can move outside the source damage. Retained surfaces
  make unchanged layers free, not changed ones. The cache is a full-canvas
  buffer per transformed/filtered layer (no tile grid), and opacity-only
  layers are not retained.
- The differ trims the common prefix/suffix and then runs an LCS over the
  middle (4M-cell cap, conservative fallback); a reorder of equal content
  aligns the moved commands instead of damaging both middles.
- `<canvas>`/media/`img` change detection depends on producers minting new
  `DecodedImage` objects on mutation — true today; a future in-place
  mutating producer must go through a version channel or images will diff
  clean when they shouldn't.
- GPU-command `clear` is now clip-scissored — a semantic fix the retained
  path requires; band-parallel clearing unchanged.
