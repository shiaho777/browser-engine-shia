/**
 * Bidirectional text ordering + complex-script support (task 9.1; design.md §5
 * Phase 8+; Requirement 17.1 — "THE Layout_Engine SHALL support bidirectional
 * text ordering and complex-script shaping").
 *
 * ## What this module owns vs reuses (the §11 boundary)
 *
 * The reuse boundary (Requirement 8.1, design.md §11) says complex-script
 * SHAPING (glyph selection, ligatures, mark positioning, reordering within a
 * cluster) is reused from HarfBuzz at the {@link TextShaper} seam. What the
 * ENGINE owns is the part that demonstrates "reading the Web": the **bidi
 * algorithm** that decides the VISUAL order of runs (UAX #9), and the
 * segmentation of a paragraph into directional + script runs that the shaper is
 * then invoked on. So this module:
 *
 *   1. classifies each character into the UAX #9 bidi classes — strongs
 *      (L / R / AL), weak types (EN / ES / ET / AN / CS / NSM), neutrals
 *      (B / S / WS / ON), boundary neutrals (BN) and the explicit-format
 *      characters (LRE / RLE / PDF / LRO / RLO / LRI / RLI / FSI / PDI);
 *   2. assigns each paragraph's base direction (explicit, or the first strong
 *      character — UAX #9 rules P1–P3);
 *   3. resolves per-character embedding levels: explicit embeddings,
 *      overrides and isolates on a directional-status stack (X1–X10), weak
 *      types (W1–W7), paired brackets and neutrals (N0–N2), and the implicit
 *      level assignment (I1/I2);
 *   4. produces the VISUAL run order by reversing maximal sequences at or
 *      above each level (the UAX #9 L2 reordering), so an RTL run inside LTR
 *      text is emitted right-to-left;
 *   5. itemizes multi-owner text — layout feeds a paragraph as ordered pieces
 *      (text members + U+FFFC placeholders for atomic inline boxes + injected
 *      element-scope control characters), and {@link visualOrderParts} hands
 *      back visual-order fragments tagged with their owner so each piece is
 *      shaped/measured with its own font.
 *
 * It also segments a string into **script runs** (Latin / Arabic / Hebrew /
 * Han / …) so a complex-script shaper is invoked per homogeneous run — the
 * standard "itemize, then shape each item" pipeline HarfBuzz expects.
 *
 * This module is part of the *layout* stage and imports ONLY the frozen IR plus
 * this stage's generated UCD tables — it reaches across no stage boundary
 * (`local/no-cross-stage-import`).
 */

import { bidiClass, BIDI_BRACKET_PAIRS, type BidiClass } from "@browser-engine/ir";

export { bidiClass, type BidiClass };

/** The base direction of a paragraph. */
export type Direction = "ltr" | "rtl";

/** The explicit-format control code points (UAX #9 X rules / HTML bidi). */
export const BIDI_CTRL = {
  LRE: 0x202a,
  RLE: 0x202b,
  PDF: 0x202c,
  LRO: 0x202d,
  RLO: 0x202e,
  LRI: 0x2066,
  RLI: 0x2067,
  FSI: 0x2068,
  PDI: 0x2069,
} as const;

/** One contiguous run of text at a single resolved embedding level. */
export interface BidiRun {
  /** Source start index (inclusive) of the run, in code points. */
  readonly start: number;
  /** Source end index (exclusive) of the run, in code points. */
  readonly end: number;
  /** The run's resolved embedding level (even = LTR, odd = RTL). */
  readonly level: number;
  /** The run's substring, in LOGICAL (source) order, control chars removed. */
  readonly text: string;
}

function isJoiningControl(character: string): boolean {
  return character === "\u200c" || character === "\u200d";
}

function isLayoutControl(character: string): boolean {
  return isJoiningControl(character) || character === "\u00ad" || character === "\u200b" ||
    character === "\u2060" || character === "\ufeff";
}

/** Whether a bidi class is a strong right-to-left type (R or AL). */
function isRtlStrong(cls: BidiClass): boolean {
  return cls === "R" || cls === "AL";
}

/** Strong-type direction for neutral/bracket resolution: EN/AN count as R. */
function strongOf(cls: BidiClass): "L" | "R" | null {
  if (cls === "L") return "L";
  if (cls === "R" || cls === "AL" || cls === "EN" || cls === "AN") return "R";
  return null;
}

// ---------------------------------------------------------------------------
// Base direction (UAX #9 P2/P3): first strong character decides, default LTR.
// ---------------------------------------------------------------------------

/**
 * Determine a paragraph's base direction (UAX #9 P2/P3): the direction of the
 * first STRONG character (L ⇒ ltr, R/AL ⇒ rtl); with no strong character the
 * base is LTR. An explicit `override` short-circuits the heuristic.
 */
export function baseDirection(text: string, override?: Direction): Direction {
  return override ?? firstStrongDirection(text) ?? "ltr";
}

function firstStrongDirection(text: string): Direction | undefined {
  let isolateDepth = 0;
  for (const ch of text) {
    const cls = bidiClass(ch);
    if (isIsolateInitiator(cls)) {
      isolateDepth += 1;
      continue;
    }
    if (cls === "PDI") {
      isolateDepth = Math.max(0, isolateDepth - 1);
      continue;
    }
    if (isolateDepth !== 0) continue;
    if (cls === "L") return "ltr";
    if (isRtlStrong(cls)) return "rtl";
  }
  return undefined;
}

// ---------------------------------------------------------------------------
// Embedding-level resolution — UAX #9 X + W + N + I rules.
// ---------------------------------------------------------------------------

/** Max explicit embedding depth (UAX #9 X2 note / implementations cap at 125). */
const MAX_DEPTH = 125;

/** One entry of the directional-status stack used by the X rules. */
interface StatusFrame {
  readonly level: number;
  readonly override: "L" | "R" | "neutral";
  readonly isolate: boolean;
}

/** The least embedding level above `cur` with parity `even`. */
function bumpLevel(cur: number, even: boolean): number {
  const next = cur + 1;
  return next % 2 === (even ? 0 : 1) ? next : next + 1;
}

/**
 * The first strong type inside the isolate opened at `fsiIndex` (UAX #9 X5c):
 * scan forward to the matching PDI counting only depth-1 content (nested
 * isolates' interiors are skipped); default "L" when none is found.
 */
function isolateInnerDirection(
  classes: readonly BidiClass[],
  fsiIndex: number,
  matching: ReadonlyMap<number, number>,
): "L" | "R" {
  const end = matching.get(fsiIndex) ?? classes.length;
  for (let i = fsiIndex + 1; i < end; i += 1) {
    const type = classes[i]!;
    if (isIsolateInitiator(type)) {
      i = matching.get(i) ?? end;
      continue;
    }
    if (type === "L") return "L";
    if (isRtlStrong(type)) return "R";
  }
  return "L";
}

function isIsolateInitiator(type: BidiClass): boolean {
  return type === "LRI" || type === "RLI" || type === "FSI";
}

function isIsolateControl(type: BidiClass): boolean {
  return isIsolateInitiator(type) || type === "PDI";
}

function isolateMarker(character: string): LogicalPart["isolate"] {
  const code = character.charCodeAt(0);
  if (code === BIDI_CTRL.PDI) return "close";
  return code >= BIDI_CTRL.LRI && code <= BIDI_CTRL.FSI ? "open" : undefined;
}

function matchingIsolates(classes: readonly BidiClass[]): Map<number, number> {
  const initiators: number[] = [];
  const matching = new Map<number, number>();
  for (const [index, type] of classes.entries()) {
    if (isIsolateInitiator(type)) {
      initiators.push(index);
    } else if (type === "PDI") {
      const initiator = initiators.pop();
      if (initiator !== undefined) {
        matching.set(initiator, index);
        matching.set(index, initiator);
      }
    }
  }
  return matching;
}

interface ResolvedParagraph {
  /** Per-index final embedding level (removed chars get the paragraph base). */
  readonly levels: number[];
  /** Per-index removal flag (explicit-format + BN characters; X9/X10). */
  readonly removed: boolean[];
}

/**
 * Pair-matching brackets from the UCD's BidiBrackets.txt (rule BD16) — every
 * code point with `Bidi_Paired_Bracket_Type=Open/Close`, not an ASCII subset.
 */
const BRACKET_OPEN = new Map<number, number>();
const BRACKET_CLOSE = new Set<number>();
for (const [open, close] of BIDI_BRACKET_PAIRS) {
  BRACKET_OPEN.set(open, close);
  BRACKET_CLOSE.add(close);
}

/**
 * Resolve embedding levels for ONE paragraph (`classes`/`chars` are parallel
 * code-point arrays with no B-class entries) under base level `baseLevel`.
 * Runs X1–X10 (explicit embeddings/overrides/isolates), W1–W7 (weak types),
 * N0–N2 (brackets + neutrals) and I1/I2 (implicit levels) in order.
 */
function resolveParagraph(
  chars: readonly string[],
  classes: readonly BidiClass[],
  baseLevel: number,
): ResolvedParagraph {
  const n = chars.length;
  const types: BidiClass[] = classes.slice();
  const levels = new Array<number>(n).fill(baseLevel);
  const removed = new Array<boolean>(n).fill(false);
  const matches = matchingIsolates(classes);

  // ---- X rules: embeddings, overrides, isolates on a status stack ---------
  const stack: StatusFrame[] = [{ level: baseLevel, override: "neutral", isolate: false }];
  const top = (): StatusFrame => stack[stack.length - 1]!;
  let overflowIsolates = 0;
  let overflowEmbeddings = 0;
  let validIsolates = 0;
  const assign = (index: number): void => {
    const { level, override } = top();
    levels[index] = level;
    if (override !== "neutral") types[index] = override;
  };
  for (let i = 0; i < n; i += 1) {
    const cls = classes[i]!;
    switch (cls) {
      case "LRE":
      case "RLE":
      case "LRO":
      case "RLO": {
        removed[i] = true;
        const even = cls === "LRE" || cls === "LRO";
        const newLevel = bumpLevel(top().level, even);
        if (newLevel <= MAX_DEPTH && overflowIsolates === 0 && overflowEmbeddings === 0) {
          const override = cls === "LRO" ? "L" : cls === "RLO" ? "R" : "neutral";
          stack.push({ level: newLevel, override, isolate: false });
        } else if (overflowIsolates === 0) overflowEmbeddings += 1;
        break;
      }
      case "LRI":
      case "RLI":
      case "FSI": {
        assign(i);
        const dir = cls === "LRI" ? "L" : cls === "RLI" ? "R" : isolateInnerDirection(classes, i, matches);
        const newLevel = bumpLevel(top().level, dir === "L");
        if (newLevel <= MAX_DEPTH && overflowIsolates === 0 && overflowEmbeddings === 0) {
          stack.push({ level: newLevel, override: "neutral", isolate: true });
          validIsolates += 1;
        } else overflowIsolates += 1;
        break;
      }
      case "PDI": {
        if (overflowIsolates > 0) {
          overflowIsolates -= 1;
        } else if (validIsolates > 0) {
          overflowEmbeddings = 0;
          while (!top().isolate) stack.pop();
          stack.pop();
          validIsolates -= 1;
        }
        assign(i);
        break;
      }
      case "PDF": {
        removed[i] = true;
        if (overflowIsolates > 0) break;
        if (overflowEmbeddings > 0) overflowEmbeddings -= 1;
        else if (!top().isolate && stack.length > 1) {
          stack.pop();
        }
        break;
      }
      case "BN": {
        // Boundary neutrals (X9): they still live inside embeddings but carry
        // no glyph — dropped from runs like the explicit controls.
        removed[i] = true;
        break;
      }
      default: {
        assign(i);
        break;
      }
    }
  }

  // Indices that participate in W/N/I (all non-removed characters).
  const kept: number[] = [];
  for (let i = 0; i < n; i += 1) {
    if (!removed[i]) kept.push(i);
  }
  if (kept.length === 0) {
    return { levels, removed };
  }
  const runs: { start: number; end: number }[] = [];
  const firstIndexToRun = new Map<number, number>();
  let start = 0;
  for (let end = 1; end <= kept.length; end += 1) {
    if (end === kept.length || levels[kept[end]!] !== levels[kept[start]!]) {
      firstIndexToRun.set(kept[start]!, runs.length);
      runs.push({ start, end });
      start = end;
    }
  }
  const joinedRuns = new Map<number, number>();
  const continuations = new Set<number>();
  for (const [runIndex, run] of runs.entries()) {
    const index = kept[run.end - 1]!;
    const match = matches.get(index);
    if (!isIsolateInitiator(classes[index]!) || match === undefined) continue;
    const next = firstIndexToRun.get(match);
    if (next !== undefined) {
      joinedRuns.set(runIndex, next);
      continuations.add(next);
    }
  }
  for (const [runIndex, run] of runs.entries()) {
    if (continuations.has(runIndex)) continue;
    const sequence = kept.slice(run.start, run.end);
    let end = run.end;
    let next = joinedRuns.get(runIndex);
    while (next !== undefined) {
      const continued = runs[next]!;
      for (let i = continued.start; i < continued.end; i += 1) sequence.push(kept[i]!);
      end = continued.end;
      next = joinedRuns.get(next);
    }
    const embedding = levels[kept[run.start]!]!;
    const previous = run.start === 0 ? baseLevel : levels[kept[run.start - 1]!]!;
    const unmatchedIsolate = isIsolateInitiator(classes[kept[end - 1]!]!);
    const following = unmatchedIsolate || end === kept.length ? baseLevel : levels[kept[end]!]!;
    resolveSequence(chars, classes, types, sequence, embedding,
      Math.max(embedding, previous) % 2 ? "R" : "L",
      Math.max(embedding, following) % 2 ? "R" : "L");
  }
  for (const i of kept) {
    const type = types[i]!;
    const level = levels[i]!;
    if (level % 2 === 0) {
      if (type === "R") levels[i] = level + 1;
      else if (type === "AN" || type === "EN") levels[i] = level + 2;
    } else if (type === "L" || type === "EN" || type === "AN") {
      levels[i] = level + 1;
    }
  }
  return { levels, removed };
}

function resolveSequence(
  chars: readonly string[],
  classes: readonly BidiClass[],
  types: BidiClass[],
  kept: readonly number[],
  embedding: number,
  sos: "L" | "R",
  eos: "L" | "R",
): void {

  // ---- W1: NSM takes the preceding character's class ----------------------
  for (let k = 0; k < kept.length; k += 1) {
    const i = kept[k]!;
    if (types[i] === "NSM") {
      const previous = k === 0 ? sos : types[kept[k - 1]!]!;
      types[i] = isIsolateControl(previous) ? "ON" : previous;
    }
  }

  // ---- W2: EN preceded by AL becomes AN ------------------------------------
  {
    let lastStrong: "L" | "R" | "AL" = sos === "R" ? "R" : "L";
    for (const i of kept) {
      const t = types[i]!;
      if (t === "EN" && lastStrong === "AL") {
        types[i] = "AN";
      } else if (t === "L" || t === "R" || t === "AL") {
        lastStrong = t;
      }
    }
  }

  for (const i of kept) {
    if (types[i] === "AL") types[i] = "R";
  }

  // ---- W4: single ES/CS between matching digits ----------------------------
  for (let k = 1; k + 1 < kept.length; k += 1) {
    const i = kept[k]!;
    const t = types[i]!;
    const prev = types[kept[k - 1]!]!;
    const next = types[kept[k + 1]!]!;
    if (t === "ES" && prev === "EN" && next === "EN") {
      types[i] = "EN";
    } else if (t === "CS" && ((prev === "EN" && next === "EN") || (prev === "AN" && next === "AN"))) {
      types[i] = prev;
    }
  }

  // ---- W5: ET adjacent to EN becomes EN ------------------------------------
  for (let k = 0; k < kept.length; k += 1) {
    const i = kept[k]!;
    if (types[i] !== "ET") continue;
    let end = k;
    while (end + 1 < kept.length && types[kept[end + 1]!] === "ET") end += 1;
    const touches =
      (k > 0 && types[kept[k - 1]!] === "EN") ||
      (end + 1 < kept.length && types[kept[end + 1]!] === "EN");
    if (touches) {
      for (let j = k; j <= end; j += 1) types[kept[j]!] = "EN";
    }
    k = end;
  }

  // ---- W6: remaining ES/ET/CS become ON ------------------------------------
  for (const i of kept) {
    const t = types[i]!;
    if (t === "ES" || t === "ET" || t === "CS") types[i] = "ON";
  }

  // ---- W7: EN preceded by an L strong becomes L ----------------------------
  {
    let lastStrong: "L" | "R" = sos;
    for (const i of kept) {
      const t = types[i]!;
      if (t === "EN" && lastStrong === "L") {
        types[i] = "L";
      } else if (t === "L" || t === "R") {
        lastStrong = t === "L" ? "L" : "R";
      }
    }
  }

  const embeddingType = embedding % 2 === 0 ? "L" : "R";
  resolveBrackets(chars, classes, types, kept, embeddingType, sos);
  let previous = sos;
  let start = 0;
  while (start < kept.length) {
    const strong = strongOf(types[kept[start]!]!);
    if (strong !== null) {
      previous = strong;
      start += 1;
      continue;
    }
    let end = start + 1;
    let following: "L" | "R" | null = null;
    while (end < kept.length && (following = strongOf(types[kept[end]!]!)) === null) end += 1;
    following ??= eos;
    const resolved = previous === following ? previous : embeddingType;
    for (let i = start; i < end; i += 1) types[kept[i]!] = resolved;
    start = end;
  }
}

function canonicalBracket(code: number): number {
  if (code === 0x2329) return 0x3008;
  if (code === 0x232a) return 0x3009;
  return code;
}

function resolveBrackets(
  chars: readonly string[],
  classes: readonly BidiClass[],
  types: BidiClass[],
  indices: readonly number[],
  embedding: "L" | "R",
  sos: "L" | "R",
): void {
  const open: { position: number; close: number }[] = [];
  const pairs: [number, number][] = [];
  for (const [position, index] of indices.entries()) {
    if (types[index] !== "ON") continue;
    const code = canonicalBracket(chars[index]!.codePointAt(0)!);
    const close = BRACKET_OPEN.get(code);
    if (close !== undefined) {
      if (open.length === 63) return;
      open.push({ position, close: canonicalBracket(close) });
    } else if (BRACKET_CLOSE.has(code)) {
      for (let j = open.length - 1; j >= 0; j -= 1) {
        if (open[j]!.close !== code) continue;
        pairs.push([open[j]!.position, position]);
        open.length = j;
        break;
      }
    }
  }
  pairs.sort(([a], [b]) => a - b);
  for (const [start, end] of pairs) {
    let opposite: "L" | "R" | null = null;
    let direction: "L" | "R" | null = null;
    for (let i = start + 1; i < end; i += 1) {
      const strong = strongOf(types[indices[i]!]!);
      if (strong === embedding) {
        direction = strong;
        break;
      }
      if (strong !== null) opposite = strong;
    }
    if (direction === null && opposite !== null) {
      let preceding = sos;
      for (let i = start - 1; i >= 0; i -= 1) {
        const strong = strongOf(types[indices[i]!]!);
        if (strong !== null) {
          preceding = strong;
          break;
        }
      }
      direction = preceding === opposite ? opposite : embedding;
    }
    if (direction === null) continue;
    for (const position of [start, end]) {
      types[indices[position]!] = direction;
      for (let i = position + 1; i < indices.length && classes[indices[i]!] === "NSM"; i += 1) {
        types[indices[i]!] = direction;
      }
    }
  }
}

/**
 * Split classified indices into paragraphs at B-class entries. Each paragraph
 * is `[start,end)` index ranges into the shared arrays; the B indices
 * themselves are returned separately so callers can emit hard-break markers.
 */
interface ParagraphSpan {
  readonly start: number;
  readonly end: number;
}

function paragraphSpans(classes: readonly BidiClass[]): {
  readonly spans: readonly ParagraphSpan[];
  readonly breaks: readonly number[];
} {
  const spans: ParagraphSpan[] = [];
  const breaks: number[] = [];
  let start = 0;
  for (let i = 0; i <= classes.length; i += 1) {
    if (i === classes.length || classes[i] === "B") {
      spans.push({ start, end: i });
      if (i < classes.length) breaks.push(i);
      start = i + 1;
    }
  }
  return { spans, breaks };
}

function isLineWhitespace(type: BidiClass): boolean {
  return type === "WS" || isIsolateControl(type);
}

function resetLineLevels(
  classes: readonly BidiClass[],
  levels: number[],
  removed: readonly boolean[],
  baseLevel: number,
  start: number,
  end: number,
): void {
  let whitespaceStart = end;
  for (let i = end - 1; i >= start; i -= 1) {
    const type = classes[i]!;
    if (type === "S" || type === "B") {
      levels[i] = baseLevel;
      whitespaceStart = i;
    } else if (isLineWhitespace(type)) {
      if (whitespaceStart === i + 1) {
        levels[i] = baseLevel;
        whitespaceStart = i;
      }
    } else if (removed[i] && whitespaceStart === i + 1) {
      whitespaceStart = i;
    }
  }
}

/**
 * Resolve a per-character embedding level for `text` under base direction
 * `base` (UAX #9: X + W + N + I over each paragraph; explicit-format chars
 * resolve to the paragraph level and are marked removed for run extraction).
 */
export function resolveLevels(text: string, base: Direction): number[] {
  const { levels } = resolveText(text, base);
  return levels;
}

interface ResolvedText {
  readonly levels: number[];
  /** X9/X10-removed characters (format controls + BN). */
  readonly removed: boolean[];
  /** Per-paragraph base level actually used (index = span order). */
  readonly paraBases: readonly number[];
  readonly spans: readonly ParagraphSpan[];
}

/** Shared resolver: classify, split paragraphs, resolve each. */
function resolveText(text: string, override?: Direction, plaintextFallback?: Direction): ResolvedText {
  const chars = [...text];
  const classes = chars.map(bidiClass);
  if (override !== "rtl" && (override === "ltr" || plaintextFallback !== "rtl" || classes.includes("L")) &&
      classes.every(type => type === "L" || type === "EN" || type === "WS" || type === "ON" ||
        type === "ES" || type === "ET" || type === "CS")) {
    return { levels: new Array<number>(chars.length).fill(0), removed: new Array<boolean>(chars.length).fill(false),
      paraBases: [0], spans: [{ start: 0, end: chars.length }] };
  }
  const { spans, breaks } = paragraphSpans(classes);
  const levels = new Array<number>(chars.length).fill(0);
  const removed = new Array<boolean>(chars.length).fill(false);
  const paraBases: number[] = [];
  for (const span of spans) {
    const slice = chars.slice(span.start, span.end).join("");
    const base = override ?? firstStrongDirection(slice) ?? plaintextFallback ?? "ltr";
    if (plaintextFallback !== undefined) plaintextFallback = base;
    const baseLevel = base === "rtl" ? 1 : 0;
    paraBases.push(baseLevel);
    const sub = resolveParagraph(
      chars.slice(span.start, span.end),
      classes.slice(span.start, span.end),
      baseLevel,
    );
    for (let i = 0; i < sub.levels.length; i += 1) {
      levels[span.start + i] = sub.levels[i]!;
      removed[span.start + i] = sub.removed[i]!;
    }
    let lineStart = span.start;
    for (let i = span.start; i < span.end; i += 1) {
      if (chars[i] === "\u2028") {
        levels[i] = baseLevel;
        resetLineLevels(classes, levels, removed, baseLevel, lineStart, i);
        lineStart = i + 1;
      }
    }
    resetLineLevels(classes, levels, removed, baseLevel, lineStart, span.end);
  }
  // B characters render at their paragraph's base level and are neither
  // removed nor part of a directional run.
  for (let k = 0; k < breaks.length; k += 1) {
    const idx = breaks[k]!;
    levels[idx] = paraBases[Math.min(k, paraBases.length - 1)]!;
  }
  return { levels, removed, paraBases, spans };
}

function levelsForLayout(chars: readonly string[], resolved: ResolvedText): readonly number[] {
  if (!chars.some(isLayoutControl)) return resolved.levels;
  const levels = resolved.levels.slice();
  for (const { start, end } of resolved.spans) {
    let preceding: number | undefined;
    const leading: number[] = [];
    for (let i = start; i < end; i += 1) {
      if (!resolved.removed[i]) {
        preceding = levels[i]!;
        for (const control of leading) levels[control] = preceding;
        leading.length = 0;
      } else if (isLayoutControl(chars[i]!)) {
        if (preceding === undefined) leading.push(i);
        else levels[i] = preceding;
      }
    }
  }
  return levels;
}

// ---------------------------------------------------------------------------
// Visual reordering (UAX #9 rule L2).
// ---------------------------------------------------------------------------

/** Reverse `arr[from..to]` in place (inclusive). */
function reverseRange<T>(arr: T[], from: number, to: number): void {
  let a = from;
  let b = to;
  while (a < b) {
    const tmp = arr[a]!;
    arr[a] = arr[b]!;
    arr[b] = tmp;
    a += 1;
    b -= 1;
  }
}

export function reorderLine<T extends { readonly level: number }>(items: T[]): void {
  let maxLevel = 0;
  let minOdd = Number.POSITIVE_INFINITY;
  for (const { level } of items) {
    maxLevel = Math.max(maxLevel, level);
    if (level % 2 === 1) minOdd = Math.min(minOdd, level);
  }
  for (let level = maxLevel; level >= minOdd; level -= 1) {
    let start = 0;
    while (start < items.length) {
      if (items[start]!.level < level) {
        start += 1;
        continue;
      }
      let end = start + 1;
      while (end < items.length && items[end]!.level >= level) end += 1;
      reverseRange(items, start, end - 1);
      start = end;
    }
  }
}

/**
 * Reorder `text` from LOGICAL into VISUAL order (UAX #9 rule L2): from the
 * highest level down to the lowest odd level, reverse every contiguous run at
 * or above that level — applied per paragraph at each paragraph's resolved
 * base. Explicit-format and BN characters are dropped from the output (they
 * carry no glyph). The result is the sequence of code points in the order
 * they should be painted left-to-right.
 */
export function reorderVisual(text: string, override?: Direction): string {
  const chars = [...text];
  const { levels, removed, spans } = resolveText(text, override);
  const paragraphs: string[] = [];
  for (const { start, end } of spans) {
    const line: { text: string; level: number }[] = [];
    const flush = (separator: string): void => {
      reorderLine(line);
      paragraphs.push(line.map(({ text }) => text).join("") + separator);
      line.length = 0;
    };
    for (let i = start; i < end; i += 1) {
      if (chars[i] === "\u2028") flush("\u2028");
      else if (!removed[i]) {
        const character = chars[i]!;
        line.push({ text: isolateMarker(character) === undefined ? character : "", level: levels[i]! });
      }
    }
    flush(chars[end] ?? "");
  }
  return paragraphs.join("");
}

// ---------------------------------------------------------------------------
// Directional run segmentation (for per-run shaping).
// ---------------------------------------------------------------------------

/**
 * Split `text` into maximal {@link BidiRun}s of equal resolved embedding level,
 * in LOGICAL order. Each run is homogeneous in direction, so a complex-script
 * shaper can be invoked once per run (the "itemize then shape" pipeline).
 * Removed characters (explicit controls, BN) keep their indices so runs still
 * cover the source contiguously, but contribute no text.
 */
export function bidiRuns(text: string, override?: Direction): readonly BidiRun[] {
  if (text.length === 0) return [];
  if (override !== "rtl" && /^[\x20-\x7e]+$/.test(text)) return [{ start: 0, end: text.length, level: 0, text }];
  const chars = [...text];
  const resolved = resolveText(text, override);
  const { removed } = resolved;
  const levels = levelsForLayout(chars, resolved);

  const runs: BidiRun[] = [];
  let start = 0;
  for (let i = 1; i <= chars.length; i += 1) {
    if (i === chars.length || levels[i] !== levels[start]) {
      runs.push({
        start,
        end: i,
        level: levels[start]!,
        text: chars
          .slice(start, i)
          .filter((character, k) => (!removed[start + k] || isJoiningControl(character)) && isolateMarker(character) === undefined)
          .join(""),
      });
      start = i;
    }
  }
  return runs;
}

/**
 * The runs of {@link bidiRuns} reordered into VISUAL order — UAX #9 rule L2
 * applied at RUN granularity: from the highest level down to the lowest odd
 * level, reverse every contiguous run of runs at or above that level. This is
 * the order the shaper's per-run output is concatenated into the painted glyph
 * sequence (RFC 0002); runs with even levels are already left-to-right.
 */
export function bidiVisualRuns(text: string, override?: Direction): readonly BidiRun[] {
  const runs = bidiRuns(text, override).slice();
  reorderLine(runs);
  return runs;
}

// ---------------------------------------------------------------------------
// Multi-owner paragraph itemization (layout's text-member bidi).
// ---------------------------------------------------------------------------

/**
 * One piece of a paragraph as layout feeds it: raw text belonging to a single
 * layout member (a text node, an injected element-scope control string, or a
 * U+FFFC placeholder standing in for an atomic inline box). Piece index in the
 * array is the piece's owner tag.
 */
export interface BidiPiece {
  readonly text: string;
}

/**
 * A visual-order fragment of a resolved paragraph: text belonging to piece
 * `owner` at embedding `level`, or a paragraph-separator marker
 * (`hardBreak`). Fragments arrive in paint order; an odd level means the
 * fragment's own word order must additionally be reversed by the caller.
 */
export interface VisualPart {
  readonly owner: number;
  readonly level: number;
  readonly text: string;
  readonly hardBreak?: true;
}

/**
 * Resolve a whole paragraph built from several pieces and return its fragments
 * in VISUAL order (UAX #9 P + X + W + N + I + L2), each tagged with the piece
 * index it came from. B-class characters inside any piece split the stream
 * into separate paragraphs — each with its own first-strong base when
 * `baseOverride` is absent — and surface as `hardBreak` parts at their visual
 * position. Removed characters never appear in fragment text.
 */
export function visualOrderParts(
  pieces: readonly BidiPiece[],
  baseOverride?: Direction,
): readonly VisualPart[] {
  const out: VisualPart[] = [];
  let runs: { level: number; parts: VisualPart[] }[] = [];
  const flush = (): void => {
    reorderLine(runs);
    for (const run of runs) out.push(...run.parts);
    runs = [];
  };
  for (const part of logicalOrderParts(pieces, baseOverride)) {
    const { owner, level, text, hardBreak, isolate } = part;
    if (hardBreak) {
      flush();
      out.push({ owner, level, text, hardBreak });
      continue;
    }
    const last = runs.at(-1);
    if (last?.level === level) {
      if (isolate === undefined) last.parts.push({ owner, level, text });
    } else {
      runs.push({ level, parts: isolate === undefined ? [{ owner, level, text }] : [] });
    }
  }
  flush();
  return out;
}

export interface LogicalPart extends VisualPart {
  readonly baseLevel: number;
  readonly isolate?: "open" | "close";
}

export function simpleLtrText(text: string): boolean {
  return /^[\x20-\x7e\u00c0-\u02af\u2010-\u2027\u3000-\u303f\u3040-\u30ff\u3400-\u9fff\uac00-\ud7a3\uff01-\uff60\ufffc]*$/.test(text);
}

export function logicalOrderParts(
  pieces: readonly BidiPiece[],
  baseOverride?: Direction,
  plaintextFallback?: Direction,
): readonly LogicalPart[] {
  if (baseOverride !== "rtl" && (baseOverride === "ltr" || plaintextFallback !== "rtl") &&
      pieces.every(piece => simpleLtrText(piece.text) || /^[\t\n\r\x20-\x7e]*$/.test(piece.text))) {
    const plain: LogicalPart[] = [];
    for (let owner = 0; owner < pieces.length; owner++) {
      const text = pieces[owner]!.text;
      if (!text.length) continue;
      if (!/[\r\n]/.test(text)) {
        plain.push({ owner, level: 0, baseLevel: 0, text });
        continue;
      }
      let start = 0;
      for (let end = 0; end < text.length; end++) {
        const code = text.charCodeAt(end);
        if (code !== 10 && code !== 13) continue;
        if (end > start) plain.push({ owner, level: 0, baseLevel: 0, text: text.slice(start, end) });
        plain.push({ owner, level: 0, baseLevel: 0, text: "", hardBreak: true });
        start = end + 1;
      }
      if (start < text.length) plain.push({ owner, level: 0, baseLevel: 0, text: text.slice(start) });
    }
    return plain;
  }
  const text = pieces.map(({ text }) => text).join("");
  if (text === "") return [];
  const chars = [...text];
  const resolved = resolveText(text, baseOverride, plaintextFallback);
  const { removed, spans, paraBases } = resolved;
  const levels = levelsForLayout(chars, resolved);
  const owners = new Array<number>(chars.length);
  let at = 0;
  for (const [owner, piece] of pieces.entries()) {
    const end = at + [...piece.text].length;
    owners.fill(owner, at, end);
    at = end;
  }

  const parts: LogicalPart[] = [];
  for (const [paragraph, span] of spans.entries()) {
    const baseLevel = paraBases[paragraph]!;
    let owner = -1;
    let level = baseLevel;
    let content = "";
    for (let i = span.start; i < span.end; i += 1) {
      if (removed[i] && !isLayoutControl(chars[i]!)) continue;
      const nextOwner = owners[i]!;
      const nextLevel = levels[i]!;
      if (chars[i] === "\u2028") {
        if (content !== "") parts.push({ owner, level, text: content, baseLevel });
        parts.push({ owner: nextOwner, level: baseLevel, text: "", hardBreak: true, baseLevel });
        content = "";
        continue;
      }
      const isolate = isolateMarker(chars[i]!);
      if (isolate !== undefined) {
        if (content !== "") parts.push({ owner, level, text: content, baseLevel });
        parts.push({ owner: nextOwner, level: nextLevel, text: "", baseLevel, isolate });
        content = "";
        continue;
      }
      if (owner !== nextOwner || level !== nextLevel) {
        if (content !== "") parts.push({ owner, level, text: content, baseLevel });
        owner = nextOwner;
        level = nextLevel;
        content = "";
      }
      content += chars[i]!;
    }
    if (content !== "") parts.push({ owner, level, text: content, baseLevel });
    if (span.end < chars.length) {
      parts.push({ owner: owners[span.end]!, level: baseLevel, text: "", hardBreak: true, baseLevel });
    }
  }
  return parts;
}

// ---------------------------------------------------------------------------
// Script itemization (for complex-script shaping — Requirement 17.1).
// ---------------------------------------------------------------------------

/** A recognised script for itemization (a pragmatic subset). */
export type Script = "latin" | "arabic" | "hebrew" | "han" | "bopomofo" | "common";

/** One contiguous run of a single script, in logical order. */
export interface ScriptRun {
  readonly start: number;
  readonly end: number;
  readonly script: Script;
  readonly text: string;
}

/** Classify a code point's script (pragmatic subset; `common` for shared chars). */
export function scriptOf(ch: string): Script {
  return scriptForCodePoint(ch.codePointAt(0) ?? 0);
}

function scriptForCodePoint(cp: number): Script {
  if (
    (cp >= 0x0600 && cp <= 0x06ff) ||
    (cp >= 0x0750 && cp <= 0x077f) ||
    (cp >= 0xfb50 && cp <= 0xfdff) ||
    (cp >= 0xfe70 && cp <= 0xfeff)
  ) {
    return "arabic";
  }
  if (cp >= 0x0590 && cp <= 0x05ff) return "hebrew";
  if ((cp >= 0x3100 && cp <= 0x312f) || (cp >= 0x31a0 && cp <= 0x31bf)) return "bopomofo";
  if (cp >= 0x2e80 && cp <= 0x9fff) return "han";
  if (
    (cp >= 0x0041 && cp <= 0x005a) ||
    (cp >= 0x0061 && cp <= 0x007a) ||
    (cp >= 0x00c0 && cp <= 0x024f)
  ) {
    return "latin";
  }
  return "common"; // digits, punctuation, whitespace — shaped with neighbours.
}

/**
 * Itemize `text` into maximal {@link ScriptRun}s of one script (a `common`
 * character extends the current run rather than splitting it, so "abc 123"
 * stays one Latin run). This is the segmentation a complex-script shaper
 * (HarfBuzz) is invoked on per run (Requirement 17.1).
 */
export function scriptRuns(text: string): readonly ScriptRun[] {
  const chars = [...text];
  if (chars.length === 0) {
    return [];
  }
  const runs: ScriptRun[] = [];
  let start = 0;
  let current: Script = firstNonCommon(chars) ?? "common";
  // Recompute current as we go, but a `common` char never forces a split.
  current = scriptOf(chars[0]!) === "common" ? current : scriptOf(chars[0]!);

  for (let i = 1; i <= chars.length; i += 1) {
    if (i === chars.length) {
      runs.push({ start, end: i, script: current, text: chars.slice(start, i).join("") });
      break;
    }
    const s = scriptOf(chars[i]!);
    if (s !== "common" && s !== current) {
      runs.push({ start, end: i, script: current, text: chars.slice(start, i).join("") });
      start = i;
      current = s;
    }
  }
  return runs;
}

/** The first non-`common` script in the string, or null. */
function firstNonCommon(chars: readonly string[]): Script | null {
  for (const ch of chars) {
    const s = scriptOf(ch);
    if (s !== "common") return s;
  }
  return null;
}

/** OpenType/ISO-15924 script tags the shaper (`hb_buffer_set_script`) takes. */
const OT_SCRIPT_TAG: Record<Script, string> = {
  latin: "Latn",
  arabic: "Arab",
  hebrew: "Hebr",
  han: "Hani",
  bopomofo: "Bopo",
  common: "Zyyy",
};

/**
 * The dominant script of a run as an OpenType tag: the first non-`common`
 * script in `text`, `"Zyyy"` (common) when there is none. Itemization feeds
 * this to the shaper alongside the run's direction (RFC 0002).
 */
export function runScriptTag(text: string): string {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 128) {
      if ((code | 32) >= 97 && (code | 32) <= 122) return OT_SCRIPT_TAG.latin;
      continue;
    }
    const point = text.codePointAt(i)!;
    const script = scriptForCodePoint(point);
    if (script !== "common") return OT_SCRIPT_TAG[script];
    if (point > 0xffff) i++;
  }
  return OT_SCRIPT_TAG.common;
}
