/**
 * Stage 5b: display-list DIFFING — the paint-invalidation input for the
 * retained-surface rasterizer (RFC 0039).
 *
 * Two consecutive display lists for the same document+scroll state are
 * compared command-by-command. The identical prefix and suffix are trimmed,
 * then a longest-common-subsequence pass over the divergent middle aligns
 * surviving commands; the unmatched commands' paint bounds union into the
 * damage rect the rasterizer must repair. A pure reorder now damages only the
 * moved commands, not the whole middle span.
 *
 * Honest model, deliberately conservative:
 *  - `image`/`tile` commands compare `src` by IDENTITY. Engines mint a fresh
 *    `DecodedImage` when pixels change (canvas rasterize returns a new object
 *    when dirty; media materializes a new frame per timestamp), so identity
 *    change ⇒ changed pixels. A mutable-in-place bitmap would defeat this —
 *    no producer does that.
 *  - Commands with no paint bound (`pop-clip`, `push-layer`, `pop-layer`)
 *    matched by the LCS are not damaged; an UNMATCHED envelope command damages
 *    the whole unbounded region the caller supplies (a changed clip/layer
 *    envelope can redirect output far from its own origin).
 */
import type { DecodedImage, Matrix, PaintCmd, TilePattern } from "./display-list.js";
import type { Point, Rect } from "./geometry.js";
import type { Color, Edges, Px } from "./values.js";

/** Paint bounds of one command — `null` ⇒ unbounded (conservative). */
export function paintCmdBounds(cmd: PaintCmd): Rect | null {
  switch (cmd.op) {
    case "rect":
    case "border":
    case "image":
      return cmd.rect;
    case "linear-gradient":
    case "radial-gradient":
    case "conic-gradient":
      return cmd.pattern?.area ?? cmd.rect;
    case "tile":
      return cmd.area;
    case "push-clip":
      return cmd.rect;
    case "text":
      return textBounds(cmd);
    case "line": {
      const half = Number(cmd.width) / 2;
      const x0 = Math.min(Number(cmd.from.x), Number(cmd.to.x)) - half;
      const y0 = Math.min(Number(cmd.from.y), Number(cmd.to.y)) - half;
      const x1 = Math.max(Number(cmd.from.x), Number(cmd.to.x)) + half;
      const y1 = Math.max(Number(cmd.from.y), Number(cmd.to.y)) + half;
      return { x: x0 as Rect["x"], y: y0 as Rect["y"], width: x1 - x0 as Rect["width"], height: y1 - y0 as Rect["height"] };
    }
    case "pop-clip":
    case "push-layer":
    case "pop-layer":
      return null;
  }
}

function textBounds(cmd: Extract<PaintCmd, { op: "text" }>): Rect | null {
  // An empty run paints nothing — zero area, not "unbounded". Treating it as
  // unbounded would make every frame with a blank line damage the viewport
  // and disable the LCS (blank text runs are common between blocks).
  if (cmd.glyphs.length === 0) {
    return { x: cmd.at.x, y: cmd.at.y, width: 0 as Rect["width"], height: 0 as Rect["height"] };
  }
  const ax = Number(cmd.at.x);
  // `at.y` is the BASELINE; the glyph quads are placed at
  // `baseline + ascent - glyphTop`, so ink extends mostly BELOW it (and a
  // little above for accents/negative tops). The band must include both
  // directions or a two-cluster repair leaves the glyph bodies stale.
  const ay = Number(cmd.at.y);
  const fs = Number(cmd.fontSize);
  let x0 = 0;
  let x1 = 0;
  let y0 = 0;
  let y1 = 0;
  const above = fs * (cmd.ascentEm === 0 ? 1.2 : 0.25);
  const below = fs * 1.35;
  for (const g of cmd.glyphs) {
    const gx = Number(g.offset.x);
    const gy = Number(g.offset.y);
    x0 = Math.min(x0, gx);
    x1 = Math.max(x1, gx + (g.rotation === undefined ? Math.max(Number(g.advance), fs * 0.5) : fs));
    y0 = Math.min(y0, gy - above);
    y1 = Math.max(y1, gy + (g.rotation === undefined ? below : Math.max(below, Number(g.advance) + above)));
  }
  return {
    x: (ax + x0) as Rect["x"],
    y: (ay + y0) as Rect["y"],
    width: (x1 - x0) as Rect["width"],
    height: (y1 - y0) as Rect["height"],
  };
}

/** Deep equality between two paint commands. */
export function paintCmdEqual(a: PaintCmd, b: PaintCmd): boolean {
  if (a === b) return true;
  if (a.op !== b.op) return false;
  switch (a.op) {
    case "rect": {
      const c = b as Extract<PaintCmd, { op: "rect" }>;
      return eqRect(a.rect, c.rect) && eqColor(a.fill, c.fill) && a.radius === c.radius;
    }
    case "border": {
      const c = b as Extract<PaintCmd, { op: "border" }>;
      return (
        eqRect(a.rect, c.rect) &&
        a.radius === c.radius &&
        eqEdges(a.edges, c.edges)
      );
    }
    case "text": {
      const c = b as Extract<PaintCmd, { op: "text" }>;
      if (
        !eqPoint(a.at, c.at) ||
        !eqColor(a.fill, c.fill) ||
        a.fontSize !== c.fontSize ||
        a.fontPalette !== c.fontPalette ||
        a.ascentEm !== c.ascentEm ||
        a.fontWeight !== c.fontWeight ||
        a.fontStyle !== c.fontStyle ||
        a.synthesizeBold !== c.synthesizeBold ||
        a.synthesizeStyle !== c.synthesizeStyle ||
        a.glyphs.length !== c.glyphs.length
      ) {
        return false;
      }
      for (let i = 0; i < a.glyphs.length; i += 1) {
        const ga = a.glyphs[i] as (typeof a.glyphs)[number];
        const gb = c.glyphs[i] as (typeof c.glyphs)[number];
        if (
          ga.glyphId !== gb.glyphId ||
          ga.faceIndex !== gb.faceIndex ||
          ga.advance !== gb.advance ||
          ga.rotation !== gb.rotation ||
          (ga.variations !== gb.variations && (
            ga.variations?.length !== gb.variations?.length || ga.variations?.some((axis, index) =>
              axis.tag !== gb.variations?.[index]?.tag || axis.value !== gb.variations[index]?.value) === true
          )) ||
          ga.offset.x !== gb.offset.x ||
          ga.offset.y !== gb.offset.y
        ) {
          return false;
        }
      }
      return true;
    }
    case "line": {
      const c = b as Extract<PaintCmd, { op: "line" }>;
      return eqPoint(a.from, c.from) && eqPoint(a.to, c.to) && eqColor(a.fill, c.fill) && a.width === c.width;
    }
    case "linear-gradient": {
      const c = b as Extract<PaintCmd, { op: "linear-gradient" }>;
      if (!eqRect(a.rect, c.rect) || !samePattern(a.pattern, c.pattern) ||
          a.angle !== c.angle || a.stops.length !== c.stops.length) return false;
      for (let i = 0; i < a.stops.length; i += 1) {
        const sa = a.stops[i]!;
        const sb = c.stops[i]!;
        if (sa.offset !== sb.offset || !eqColor(sa.color, sb.color)) return false;
      }
      return true;
    }
    case "radial-gradient": {
      const c = b as Extract<PaintCmd, { op: "radial-gradient" }>;
      if (!eqRect(a.rect, c.rect) || !samePattern(a.pattern, c.pattern) || a.stops.length !== c.stops.length) return false;
      if (a.cx !== c.cx || a.cy !== c.cy || a.rx !== c.rx || a.ry !== c.ry) return false;
      for (let i = 0; i < a.stops.length; i += 1) {
        const sa = a.stops[i]!;
        const sb = c.stops[i]!;
        if (sa.offset !== sb.offset || !eqColor(sa.color, sb.color)) return false;
      }
      return true;
    }
    case "conic-gradient": {
      const c = b as Extract<PaintCmd, { op: "conic-gradient" }>;
      if (!eqRect(a.rect, c.rect) || !samePattern(a.pattern, c.pattern) ||
          a.from !== c.from || a.cx !== c.cx || a.cy !== c.cy || a.stops.length !== c.stops.length) {
        return false;
      }
      for (let i = 0; i < a.stops.length; i += 1) {
        const sa = a.stops[i]!;
        const sb = c.stops[i]!;
        if (sa.offset !== sb.offset || !eqColor(sa.color, sb.color)) return false;
      }
      return true;
    }
    case "image": {
      const c = b as Extract<PaintCmd, { op: "image" }>;
      // `src` compares by IDENTITY — see the file header. Equal-identity
      // images are the same bitmap; different identity could still decode
      // equal but we cannot prove it, so it counts as changed.
      return eqRect(a.rect, c.rect) && a.src === c.src && a.radius === c.radius &&
        a.sampling === c.sampling && sameRect(a.srcRect, c.srcRect);
    }
    case "tile": {
      const c = b as Extract<PaintCmd, { op: "tile" }>;
      return (
        samePattern(a, c) &&
        a.src === c.src &&
        a.tile.width === c.tile.width &&
        a.tile.height === c.tile.height &&
        eqPoint(a.origin, c.origin) &&
        a.sampling === c.sampling
      );
    }
    case "push-clip": {
      const c = b as Extract<PaintCmd, { op: "push-clip" }>;
      return eqRect(a.rect, c.rect) && a.radius === c.radius && sameRect(a.exclude, c.exclude);
    }
    case "pop-clip":
    case "pop-layer":
      return true;
    case "push-layer": {
      const c = b as Extract<PaintCmd, { op: "push-layer" }>;
      return a.opacity === c.opacity && eqMatrix(a.transform, c.transform) && a.filter === c.filter && a.blend === c.blend &&
        (a.mask === c.mask || (a.mask !== undefined && c.mask !== undefined &&
          a.mask.unclipped === c.mask.unclipped && paintCmdEqual(a.mask, c.mask)));
    }
  }
}

interface LayerRange {
  readonly ordinal: number;
  readonly start: number;
  end: number;
  readonly command: Extract<PaintCmd, { op: "push-layer" }>;
  firstDraw?: PaintCmd;
}

function layerRanges(commands: readonly PaintCmd[]): LayerRange[] {
  const all: LayerRange[] = [];
  const stack: LayerRange[] = [];
  for (const [index, command] of commands.entries()) {
    if (command.op === "push-layer") {
      const layer = { ordinal: all.length, start: index, end: -1, command };
      all.push(layer);
      stack.push(layer);
    } else if (command.op === "pop-layer") {
      const layer = stack.pop();
      if (layer === undefined) continue;
      layer.end = index;
      const parent = stack.at(-1);
      if (parent !== undefined && parent.firstDraw === undefined && layer.firstDraw !== undefined) parent.firstDraw = layer.firstDraw;
    } else if (command.op !== "push-clip" && command.op !== "pop-clip") {
      const layer = stack.at(-1);
      if (layer !== undefined && layer.firstDraw === undefined) layer.firstDraw = command;
    }
  }
  return all;
}

function layerRangeKey(layer: LayerRange): string {
  const first = layer.firstDraw;
  const rect = first === undefined ? null : paintCmdBounds(first);
  const command = layer.command;
  return `${layer.end - layer.start}/${command.transform.join(",")}/${command.filter ?? ""}/${command.blend ?? ""}/${command.mask !== undefined}/${first?.op ?? ""}/${rect?.x}/${rect?.y}/${rect?.width}/${rect?.height}`;
}

export function matchRetainedLayers(previous: readonly PaintCmd[], next: readonly PaintCmd[], available: readonly boolean[]): (number | null)[] {
  const old = layerRanges(previous);
  const candidates = new Map<string, LayerRange[]>();
  for (const layer of old) {
    if (!available[layer.ordinal] || layer.end < 0) continue;
    const key = layerRangeKey(layer);
    const group = candidates.get(key) ?? [];
    group.push(layer);
    candidates.set(key, group);
  }
  return layerRanges(next).map(layer => {
    if (layer.end < 0 || layer.command.opacity <= 0) return null;
    const group = candidates.get(layerRangeKey(layer));
    if (group === undefined) return null;
    const matches = (candidate: LayerRange): boolean => {
      if (!paintCmdEqual({ ...candidate.command, opacity: layer.command.opacity }, layer.command)) return false;
      for (let i = 1; i < layer.end - layer.start; i += 1) {
        if (!paintCmdEqual(previous[candidate.start + i]!, next[layer.start + i]!)) return false;
      }
      return true;
    };
    const sameOrdinal = group.find(candidate => candidate.ordinal === layer.ordinal);
    if (sameOrdinal !== undefined && matches(sameOrdinal)) return sameOrdinal.ordinal;
    for (const candidate of group.slice(0, 12)) {
      if (candidate !== sameOrdinal && matches(candidate)) return candidate.ordinal;
    }
    return null;
  });
}

export interface ListDiff {
  /**
   * Union of the changed commands' paint bounds — `null` when the lists are
   * identical (no repaint needed at all). May equal `unbounded` when the
   * changed span contains envelope commands whose effect can't be bounded.
   */
  readonly damage: Rect | null;
  /**
   * The change set as disjoint-ish per-cluster rects. Two edits far apart
   * yield two rects, so a repaint never has to touch the pixels between
   * them. Always covers `damage`; empty ⇔ no damage.
   */
  readonly damages: readonly Rect[];
  /** Commands aligned identical in the trimmed prefix+suffix. */
  readonly unchanged: number;
  /** Commands inside the changed spans (prev + next). */
  readonly changed: number;
  /** Number of `push-layer` commands in the NEXT list. */
  readonly layerCount: number;
  /** Whether the push-layer command sequence (params + order) is identical. */
  readonly layersStable: boolean;
  /** Layer ordinals whose content/params changed (empty ⇒ all reusable). */
  readonly changedLayers: readonly number[];
}

function containsEnvelope(commands: readonly PaintCmd[], start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const op = commands[i]!.op;
    if (op === "pop-clip" || op === "push-layer" || op === "pop-layer") return true;
  }
  return false;
}

function sparseEdits(
  prev: readonly PaintCmd[], next: readonly PaintCmd[], start: number, n: number, m: number,
  removed: number[], added: number[], limit = 32,
): boolean {
  if (Math.abs(n - m) > limit) return false;
  const stride = limit * 2 + 3;
  const trace = new Int32Array((limit + 1) * stride);
  const center = limit + 1;
  let budget = 1024 + (n + m) * 2;
  for (let distance = 0; distance <= limit; distance++) {
    const row = distance * stride + center;
    for (let k = -distance; k <= distance; k += 2) {
      const prior = row - stride + k;
      let x = distance === 0 ? 0 : k === -distance || k !== distance && trace[prior - 1]! < trace[prior + 1]!
        ? trace[prior + 1]! : trace[prior - 1]! + 1;
      let y = x - k;
      while (x < n && y < m) {
        if (--budget < 0) return false;
        if (!paintCmdEqual(prev[start + x]!, next[start + y]!)) break;
        x++;
        y++;
      }
      trace[row + k] = x;
      if (x !== n || y !== m) continue;
      let diagonal = k;
      for (let d = distance; d > 0; d--) {
        const index = (d - 1) * stride + center + diagonal;
        if (diagonal === -d || diagonal !== d && trace[index - 1]! < trace[index + 1]!) {
          diagonal++;
          added.push(start + trace[index + 1]! - diagonal);
        } else {
          diagonal--;
          removed.push(start + trace[index - 1]!);
        }
      }
      return true;
    }
  }
  return false;
}

type ImageCommand = Extract<PaintCmd, { op: "image" }>;

interface ImageSlots {
  readonly positions: readonly number[];
  readonly flat: boolean;
}

const imageSlots = new WeakMap<readonly PaintCmd[], ImageSlots>();

export function replaceImageSources(commands: readonly PaintCmd[], replacements: ReadonlyMap<DecodedImage, DecodedImage>):
    readonly PaintCmd[] | undefined {
  if (!replacements.size) return;
  let slots = imageSlots.get(commands);
  if (!slots) {
    const positions: number[] = [];
    let flat = true;
    for (let i = 0; i < commands.length; i++) {
      const cmd = commands[i]!;
      if (cmd.op === "image" || cmd.op === "tile") positions.push(i);
      else if (cmd.op === "push-layer") {
        if (cmd.mask) positions.push(i);
        flat = false;
      } else if (cmd.op === "pop-layer") flat = false;
    }
    slots = { positions, flat };
  }
  let next: PaintCmd[] | undefined;
  const updated = replacements.size > 1 ? new Set<DecodedImage>() : undefined;
  for (const i of slots.positions) {
    const cmd = commands[i]!;
    if (cmd.op === "tile" || cmd.op === "push-layer") {
      const source = cmd.op === "tile" ? cmd.src : cmd.mask?.src;
      if (source && replacements.has(source)) return;
      continue;
    }
    if (cmd.op !== "image") return;
    const src = replacements.get(cmd.src);
    if (!src) continue;
    next ??= commands.slice();
    next[i] = { ...cmd, src };
    updated?.add(cmd.src);
  }
  if (!next || updated && updated.size !== replacements.size) return;
  imageSlots.set(commands, slots);
  imageSlots.set(next, slots);
  return next;
}

function diffImageSlots(prev: readonly PaintCmd[], next: readonly PaintCmd[], slots: ImageSlots): ListDiff | undefined {
  let damage: Rect | null = null;
  const damages: Rect[] = [];
  let changed = 0;
  for (const i of slots.positions) {
    const a = prev[i]!, b = next[i]!;
    if (a === b) continue;
    if (a.op !== "image" || b.op !== "image") return;
    if (a.src === b.src) continue;
    const region = imageDamage(a, b);
    if (region === undefined) return;
    changed += 2;
    if (!region) continue;
    damage = unionRect(damage, region);
    appendDamage(damages, region, 8);
  }
  return { damage, damages, unchanged: next.length * 2 - changed, changed,
    layerCount: 0, layersStable: true, changedLayers: [] };
}

function solidRegions({ src }: ImageCommand) {
  if (!src.solidColor) return src.opaqueRects;
  return [{ left: 0, top: 0, right: src.width, bottom: src.height, color: src.solidColor }];
}

function imageDamage(a: ImageCommand, b: ImageCommand): Rect | null | undefined {
  const { x, y, width, height } = a.rect;
  if (!eqRect(a.rect, b.rect) || a.srcRect || b.srcRect || a.radius || b.radius || a.sampling !== b.sampling ||
      !Number.isInteger(x) || !Number.isInteger(y) || width !== a.src.width || height !== a.src.height ||
      width !== b.src.width || height !== b.src.height) return;
  if (a.src.solidColor && b.src.solidColor) {
    return width <= 0 || height <= 0 || eqColor(a.src.solidColor, b.src.solidColor) ? null : a.rect;
  }
  const before = solidRegions(a);
  const after = solidRegions(b);
  if (!before || !after) return;
  let damage: Rect | null = null;
  for (let i = 0; i < Math.max(before.length, after.length); i++) {
    const u = before[i], v = after[i];
    if (u && v && u.left === v.left && u.top === v.top && u.right === v.right && u.bottom === v.bottom &&
        eqColor(u.color, v.color)) continue;
    for (const area of [u, v]) {
      if (!area || area.right <= area.left || area.bottom <= area.top) continue;
      damage = unionRect(damage, { x: (x + area.left) as Px, y: (y + area.top) as Px,
        width: (area.right - area.left) as Px, height: (area.bottom - area.top) as Px });
    }
  }
  return damage;
}

/**
 * Diff two command lists; `unbounded` is the rect unbounded commands damage
 * (the caller passes the viewport). Screen-space of the list coordinates.
 */
export function diffCommands(
  prev: readonly PaintCmd[],
  next: readonly PaintCmd[],
  unbounded: Rect,
  boundsOf: (cmd: PaintCmd) => Rect | null = paintCmdBounds,
  pixelRatio?: number,
): ListDiff {
  if (pixelRatio === 1 && prev.length === next.length) {
    const slots = imageSlots.get(next);
    if (slots?.flat && slots === imageSlots.get(prev)) {
      const diff = diffImageSlots(prev, next, slots);
      if (diff) return diff;
    }
  }
  // Trim the identical prefix/suffix first: identical lists stay O(n), and
  // the LCS below only runs over the truly divergent middle.
  let lo = 0;
  const minLen = Math.min(prev.length, next.length);
  while (lo < minLen && paintCmdEqual(prev[lo] as PaintCmd, next[lo] as PaintCmd)) lo += 1;
  let hiPrev = prev.length;
  let hiNext = next.length;
  while (
    hiPrev > lo &&
    hiNext > lo &&
    paintCmdEqual(prev[hiPrev - 1] as PaintCmd, next[hiNext - 1] as PaintCmd)
  ) {
    hiPrev -= 1;
    hiNext -= 1;
  }

  const n = hiPrev - lo;
  const m = hiNext - lo;
  const changedPrev: number[] = [];
  const changedNext: number[] = [];
  // Envelope commands (clip/layer) have no paint bound and their ORDER is
  // semantic; LCS must not pair a changed envelope with an identical one
  // elsewhere (that would leave the pixels it governs undamaged). If the
  // divergent middle contains any envelope, keep the conservative
  // "everything changed" behaviour for that middle.
  const align = n > 0 && m > 0 && n + m > 2 &&
    !containsEnvelope(prev, lo, hiPrev) && !containsEnvelope(next, lo, hiNext);
  const sparse = align && n * m > 1024 && sparseEdits(prev, next, lo, n, m, changedPrev, changedNext, n * m <= 65536 ? 16 : 32);
  if (align && !sparse && n * m <= 65536) {
    const width = m + 1;
    const dp = new Uint16Array((n + 1) * width);
    for (let i = 1; i <= n; i += 1) {
      for (let j = 1; j <= m; j += 1) {
        dp[i * width + j] = paintCmdEqual(prev[lo + i - 1] as PaintCmd, next[lo + j - 1] as PaintCmd)
          ? dp[(i - 1) * width + (j - 1)]! + 1
          : Math.max(dp[(i - 1) * width + j]!, dp[i * width + (j - 1)]!);
      }
    }
    let i = n;
    let j = m;
    while (i > 0 && j > 0) {
      if (
        paintCmdEqual(prev[lo + i - 1] as PaintCmd, next[lo + j - 1] as PaintCmd) &&
        dp[i * width + j] === dp[(i - 1) * width + (j - 1)]! + 1
      ) {
        i -= 1;
        j -= 1;
      } else if (dp[(i - 1) * width + j]! >= dp[i * width + (j - 1)]!) {
        i -= 1;
        changedPrev.push(lo + i);
      } else {
        j -= 1;
        changedNext.push(lo + j);
      }
    }
    while (i > 0) {
      i -= 1;
      changedPrev.push(lo + i);
    }
    while (j > 0) {
      j -= 1;
      changedNext.push(lo + j);
    }
  } else if (!sparse) {
    if (align && n === m) {
      for (let i = lo; i < hiPrev; i++) {
        if (paintCmdEqual(prev[i]!, next[i]!)) continue;
        changedPrev.push(i);
        changedNext.push(i);
      }
    } else {
      for (let i = 0; i < n; i += 1) changedPrev.push(lo + i);
      for (let j = 0; j < m; j += 1) changedNext.push(lo + j);
    }
  }

  // ---- compositing-layer stability (RFC 0039 partial repaint) -------------
  const layerCommands = (cmds: readonly PaintCmd[]): Extract<PaintCmd, { op: "push-layer" }>[] =>
    cmds.filter((c): c is Extract<PaintCmd, { op: "push-layer" }> => c.op === "push-layer");
  const prevLayers = layerCommands(prev);
  const nextLayers = layerCommands(next);
  const layerCount = nextLayers.length;
  const layersStable =
    prevLayers.length === nextLayers.length &&
    prevLayers.every((c, i) => paintCmdEqual(c, nextLayers[i] as PaintCmd));
  const changedLayerSet = layerCount ? new Set<number>() : undefined;
  if (changedLayerSet && !layersStable) {
    for (let i = 0; i < layerCount; i += 1) changedLayerSet.add(i);
  } else if (changedLayerSet) {
    const markChanged = (cmds: readonly PaintCmd[], changedIndices: ReadonlySet<number>): void => {
      const stack: number[] = [];
      let ordinal = 0;
      for (let i = 0; i < cmds.length; i += 1) {
        const cmd = cmds[i] as PaintCmd;
        if (cmd.op === "push-layer") {
          if (changedIndices.has(i)) changedLayerSet.add(ordinal);
          stack.push(ordinal);
          ordinal += 1;
        } else if (cmd.op === "pop-layer") {
          if (changedIndices.has(i)) for (const l of stack) changedLayerSet.add(l);
          stack.pop();
        } else if (changedIndices.has(i)) {
          for (const l of stack) changedLayerSet.add(l);
        }
      }
    };
    markChanged(prev, new Set(changedPrev));
    markChanged(next, new Set(changedNext));
  }
  const changedLayers = changedLayerSet ? [...changedLayerSet].sort((a, b) => a - b) : [];

  const changed = changedPrev.length + changedNext.length;
  const unchanged = prev.length + next.length - changed;
  if (changed === 0) {
    return { damage: null, damages: [], unchanged, changed: 0, layerCount, layersStable, changedLayers };
  }
  let damage: Rect | null = null;
  const rects: Rect[] = [];
  let hasUnbounded = false;
  const acc = (cmd: PaintCmd): void => {
    const b = boundsOf(cmd);
    if (b === null) {
      hasUnbounded = true;
      return;
    }
    damage = unionRect(damage, b);
    appendDamage(rects, b, 8);
  };
  const paired = pixelRatio === 1 && !layerCount && layersStable && n === m &&
    changedPrev.length === changedNext.length && changedPrev.every((index, i) => index === changedNext[i]);
  for (const i of changedPrev) {
    const old = prev[i]!;
    if (paired) {
      const current = next[i]!;
      if (old.op === "image" && current.op === "image") {
        const region = imageDamage(old, current);
        if (region !== undefined) {
          if (region) {
            damage = unionRect(damage, region);
            appendDamage(rects, region, 8);
          }
          continue;
        }
      }
      acc(current);
    }
    acc(old);
    if (hasUnbounded) break;
  }
  if (!paired && !hasUnbounded) for (const j of changedNext) {
    acc(next[j]!);
    if (hasUnbounded) break;
  }
  if (hasUnbounded) {
    // An envelope changed — its effect can't be bounded. One rect.
    return { damage: unbounded, damages: [unbounded], unchanged, changed, layerCount, layersStable, changedLayers };
  }
  return { damage, damages: rects, unchanged, changed, layerCount, layersStable, changedLayers };
}

function appendDamage(out: Rect[], incoming: Rect, limit: number): void {
  let region = incoming;
  let i = 0;
  while (i < out.length) {
    if (rectsOverlap(out[i]!, region)) {
      region = unionRect(out[i]!, region)!;
      out.splice(i, 1);
      i = 0;
    } else i++;
  }
  if (out.length < limit) {
    out.push(region);
    return;
  }
  const first = out.shift()!;
  appendDamage(out, unionRect(first, region)!, limit);
}

export function mergeRects(rects: readonly Rect[], limit = 8): Rect[] {
  const out: Rect[] = [];
  const capacity = Math.max(1, Math.trunc(limit) || 1);
  for (const r of rects) appendDamage(out, r, capacity);
  return out;
}

function rectsOverlap(a: Rect, b: Rect): boolean {
  return (
    Number(a.x) < Number(b.x) + Number(b.width) &&
    Number(b.x) < Number(a.x) + Number(a.width) &&
    Number(a.y) < Number(b.y) + Number(b.height) &&
    Number(b.y) < Number(a.y) + Number(a.height)
  );
}

export function unionRect(a: Rect | null, b: Rect | null): Rect | null {
  if (a === null) return b;
  if (b === null) return a;
  const x0 = Math.min(Number(a.x), Number(b.x));
  const y0 = Math.min(Number(a.y), Number(b.y));
  const x1 = Math.max(Number(a.x) + Number(a.width), Number(b.x) + Number(b.width));
  const y1 = Math.max(Number(a.y) + Number(a.height), Number(b.y) + Number(b.height));
  return { x: x0 as Rect["x"], y: y0 as Rect["y"], width: (x1 - x0) as Rect["width"], height: (y1 - y0) as Rect["height"] };
}

function eqRect(a: Rect, b: Rect): boolean {
  return a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;
}
function sameRect(a: Rect | undefined, b: Rect | undefined): boolean {
  if (a === undefined || b === undefined) return a === b;
  return eqRect(a, b);
}
function samePattern(a: TilePattern | undefined, b: TilePattern | undefined): boolean {
  return a === b || a !== undefined && b !== undefined &&
    eqRect(a.area, b.area) && eqPoint(a.step, b.step) &&
    a.repeatX === b.repeatX && a.repeatY === b.repeatY && a.radius === b.radius;
}
function eqPoint(a: Point, b: Point): boolean {
  return a.x === b.x && a.y === b.y;
}
function eqColor(a: Color, b: Color): boolean {
  return a.r === b.r && a.g === b.g && a.b === b.b && a.a === b.a;
}
function eqEdges(a: Edges<BorderSideLike>, b: Edges<BorderSideLike>): boolean {
  return eqSide(a.top, b.top) && eqSide(a.right, b.right) && eqSide(a.bottom, b.bottom) && eqSide(a.left, b.left);
}
type BorderSideLike = { readonly width: Px; readonly style: string; readonly color: Color };
function eqSide(a: BorderSideLike, b: BorderSideLike): boolean {
  return a.width === b.width && a.style === b.style && eqColor(a.color, b.color);
}
function eqMatrix(a: Matrix, b: Matrix): boolean {
  return a[0] === b[0] && a[1] === b[1] && a[2] === b[2] && a[3] === b[3] && a[4] === b[4] && a[5] === b[5];
}
