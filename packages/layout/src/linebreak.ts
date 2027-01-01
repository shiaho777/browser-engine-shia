/**
 * Line breaking (UAX #14) — RFC 0024; Requirement 17.x "THE Layout_Engine
 * SHALL break lines per the Unicode Line Breaking Algorithm for the supported
 * script coverage".
 *
 * ## What this module owns
 *
 * The greedy line packer in `index.ts` consumes maximal *unbreakable units*;
 * producing them from raw text is the UAX #14 pair-table's job, and that job
 * lives here:
 *
 *   1. {@link lbClass} classifies a code point into a pragmatic subset of the
 *      UAX #14 classes (BK, SP, ZW, WJ, GL, SHY, BA, HY, CL, OP, EX, IS, QU,
 *      NU, PR, PO, ID, CJ, RI, AL) over range tables;
 *   2. {@link pairBreak} answers "may a line break between class A and class
 *      B" — the UAX #14 pair rules (mandatory after BK, around spaces, the
 *      closing-punctuation/open-bracket protections, number groups,
 *      ideographic × ideographic, soft hyphens, …) as adjusted by the
 *      `word-break` / `line-break` / `overflow-wrap` keywords;
 *   3. {@link breakUnits} consumes a paragraph piece and emits the ordered
 *      {@link BreakUnit}s — each boundary it creates is a legal break, so the
 *      packer never has to consult the table again.
 *
 * This module is part of the *layout* stage and imports only its own types —
 * no stage boundary is crossed (`local/no-cross-stage-import`).
 */

import { segmentGraphemes } from "@browser-engine/ir";
import { hyphenateWord } from "./hyphen.js";

// ---------------------------------------------------------------------------
// Break classes (UAX #14 subset)
// ---------------------------------------------------------------------------

export type LBClass =
  | "BK" // mandatory break (newline etc.)
  | "SP" // space
  | "ZW" // zero-width space (invisible break point)
  | "WJ" // word joiner
  | "GL" // glue (NBSP etc.)
  | "SHY" // soft hyphen (break shows a visible hyphen)
  | "BA" // break-after (dashes)
  | "HY" // hyphen-minus (break-after except before digits)
  | "CL" // closing punctuation
  | "OP" // opening punctuation
  | "EX" // exclamation / interrogation
  | "IS" // infix separators (, . : ;)
  | "QU" // quotation marks
  | "NU" // digits
  | "PR" // numeric prefix ($ € £ ¥)
  | "PO" // numeric postfix (% ° ‰)
  | "ID" // ideographic / wide (CJK, Hangul, emoji, fullwidth)
  | "CJ" // conditional Japanese starters (small kana, iteration marks)
  | "RI" // regional indicators (flags)
  | "AL"; // alphabetic / everything else

const inRanges = (cp: number, ranges: readonly (readonly [number, number])[]): boolean => {
  for (const [a, b] of ranges) {
    if (cp >= a && cp <= b) return true;
  }
  return false;
};

const ID_RANGES: readonly (readonly [number, number])[] = [
  [0x2e80, 0x2fdf], [0x2ff0, 0x2fff], [0x3000, 0x3000], [0x3040, 0x309f],
  [0x30a0, 0x30ff], [0x3400, 0x9fff], [0xac00, 0xd7af], [0xf900, 0xfaff],
  [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1100, 0x11ff], [0xa960, 0xa97f],
  [0xd7b0, 0xd7ff], [0x1f300, 0x1faff], [0x20000, 0x2ffff],
];

/** Small kana / iteration marks — no break BEFORE them unless `loose`. */
const CJ_POINTS: ReadonlySet<number> = new Set([
  0x3041, 0x3043, 0x3045, 0x3047, 0x3049, 0x3063, 0x3083, 0x3085, 0x3087,
  0x308e, 0x3095, 0x3096, 0x30a1, 0x30a3, 0x30a5, 0x30a7, 0x30a9, 0x30c3,
  0x30e3, 0x30e5, 0x30e7, 0x30ee, 0x30f5, 0x30f6, 0x3005, 0x303b, 0x309d,
  0x309e, 0x30fd, 0x30fe,
]);

const CJ_RANGES: readonly (readonly [number, number])[] = [
  [0x31f0, 0x31ff], [0xff67, 0xff70],
];

const CL_RANGES: readonly (readonly [number, number])[] = [
  [0x3001, 0x3002], [0x3009, 0x3009], [0x300b, 0x300b], [0x300d, 0x300d],
  [0x300f, 0x300f], [0x3011, 0x3011], [0x3015, 0x3015], [0x3017, 0x3017],
  [0x3019, 0x301b], [0x301e, 0x301f], [0xff01, 0xff02], [0xff09, 0xff09],
  [0xff0c, 0xff0d], [0xff0e, 0xff0e], [0xff1a, 0xff1b], [0xff1d, 0xff1d],
  [0xff1f, 0xff20], [0xff3d, 0xff3d], [0xff5d, 0xff5d], [0xff60, 0xff61],
  [0xff63, 0xff65], [0xfe50, 0xfe52], [0xfe54, 0xfe58],
];

const OP_RANGES: readonly (readonly [number, number])[] = [
  [0x3008, 0x3008], [0x300a, 0x300a], [0x300c, 0x300c], [0x300e, 0x300e],
  [0x3010, 0x3010], [0x3014, 0x3014], [0x3016, 0x3016], [0x3018, 0x3018],
  [0x301a, 0x301a], [0x301d, 0x301d], [0xff08, 0xff08], [0xff3b, 0xff3b],
  [0xff5b, 0xff5b], [0xff5f, 0xff5f], [0xff62, 0xff62],
];

const COMBINING_RANGES: readonly (readonly [number, number])[] = [[0x0300, 0x036f], [0x0483, 0x0489], [0x0591, 0x05bd],
    [0x05bf, 0x05bf], [0x05c1, 0x05c2], [0x05c4, 0x05c5], [0x05c7, 0x05c7],
    [0x0610, 0x061a], [0x064b, 0x065f], [0x0670, 0x0670], [0x20d0, 0x20f0],
    [0xfe00, 0xfe0f], [0xfe20, 0xfe2f]];

const lineBreakKeys = new Uint32Array(4096);
const lineBreakValues = new Array<LBClass | undefined>(4096);

/** Classify a code point into the pragmatic UAX #14 class set. */
export function lbClass(cp: number): LBClass {
  const index = cp & 4095;
  const value = lineBreakValues[index];
  if (value !== undefined && lineBreakKeys[index] === cp) return value;
  const result = classifyLineBreak(cp);
  if ((cp >>> 0) === cp) {
    lineBreakKeys[index] = cp;
    lineBreakValues[index] = result;
  }
  return result;
}

function classifyLineBreak(cp: number): LBClass {
  // Mandatory breaks.
  if (cp === 0x000a || cp === 0x000b || cp === 0x000c || cp === 0x000d ||
      cp === 0x0085 || cp === 0x2028 || cp === 0x2029) {
    return "BK";
  }
  if (cp === 0x0020) return "SP";
  if (cp === 0x0009) return "SP"; // tab folds into the space run here.
  if (cp === 0x200b) return "ZW";
  // ZWNJ/ZWJ glue their neighbours: an emoji ZWJ sequence must stay ONE break
  // unit (and one shaped cluster). GL is the "no break on either side" class
  // whose text survives into the unit.
  if (cp === 0x200c || cp === 0x200d) return "GL";
  if (cp === 0x2060 || cp === 0xfeff) return "WJ";
  if (cp === 0x00a0 || cp === 0x2011 || cp === 0x202f || cp === 0x0f0c) return "GL";
  if (cp === 0x00ad) return "SHY";
  // Break-after dashes.
  if ((cp >= 0x2010 && cp <= 0x2015) || cp === 0x2e17 || cp === 0x2e40) return "BA";
  // Hyphen-minus / hebrew maqaf.
  if (cp === 0x002d || cp === 0x058a || cp === 0x05be) return "HY";
  // Combining marks inherit the preceding class (UAX #14 LB9 spirit).
  if (inRanges(cp, COMBINING_RANGES)) {
    return "AL"; // fold into the preceding letter — AL never splits words.
  }
  if (cp === 0x0029 || cp === 0x005d || cp === 0x007d) return "CL";
  if (inRanges(cp, CL_RANGES)) return "CL";
  if (cp === 0x0028 || cp === 0x005b || cp === 0x007b) return "OP";
  if (inRanges(cp, OP_RANGES)) return "OP";
  if (cp === 0x0021 || cp === 0x003f) return "EX";
  if (cp === 0x002c || cp === 0x002e || cp === 0x003a || cp === 0x003b ||
      cp === 0x0589 || cp === 0x037e) {
    return "IS";
  }
  if (cp === 0x0022 || cp === 0x0027 || cp === 0x00ab || cp === 0x00bb ||
      (cp >= 0x2018 && cp <= 0x201d)) {
    return "QU";
  }
  if ((cp >= 0x0030 && cp <= 0x0039) || (cp >= 0x0660 && cp <= 0x0669) ||
      (cp >= 0x06f0 && cp <= 0x06f9) || (cp >= 0xff10 && cp <= 0xff19)) {
    return "NU";
  }
  if (cp === 0x0024 || cp === 0x00a3 || cp === 0x00a5 || cp === 0x058f ||
      cp === 0x060b || (cp >= 0x20a0 && cp <= 0x20bf) || cp === 0xff04 ||
      cp === 0xffe1 || cp === 0xffe5 || cp === 0xffe6) {
    return "PR";
  }
  if (cp === 0x0025 || cp === 0x00a2 || cp === 0x00b0 || cp === 0x2030 ||
      cp === 0x2031 || (cp >= 0x2032 && cp <= 0x2037) || cp === 0xff05 ||
      cp === 0xffe0) {
    return "PO";
  }
  if (cp >= 0x1f1e6 && cp <= 0x1f1ff) return "RI";
  if (CJ_POINTS.has(cp) || inRanges(cp, CJ_RANGES)) return "CJ";
  if (inRanges(cp, ID_RANGES)) return "ID";
  return "AL";
}

// ---------------------------------------------------------------------------
// Options: CSS Text `word-break` / `line-break` / `overflow-wrap` / `hyphens`.
// ---------------------------------------------------------------------------

export interface BreakOptions {
  /** `word-break: break-all` — break between any two letters. */
  readonly breakAll?: boolean;
  /** `word-break: keep-all` — suppress ideographic × ideographic breaks. */
  readonly keepAll?: boolean;
  /** `line-break` keyword (`strict` resolves to `normal` — see module docs). */
  readonly lineBreak?: "auto" | "loose" | "normal" | "strict" | "anywhere";
  /** `overflow-wrap: anywhere` — every boundary is a break. */
  readonly anywhere?: boolean;
  /** `hyphens`: `none` disables soft-hyphen breaks, `manual` honours only
   *  SOFT HYPHEN, `auto` also hyphenates words in a supported language. */
  readonly hyphens?: "none" | "manual" | "auto";
  /** Content language (`lang` / `xml:lang`) for `hyphens: auto`, e.g. `en-US`. */
  readonly lang?: string;
}

/**
 * The UAX #14 pair rule (subset): whether a break is ALLOWED between a unit
 * ending in class `a` and a unit starting in class `b`. `opts` carries the
 * CSS keyword adjustments; both callers pass classified neighbours.
 */
export function pairBreak(a: LBClass, b: LBClass, opts: BreakOptions): boolean {
  if (opts.anywhere === true) return true;
  // Word joiner / glue never separates (LB8a, LB11).
  if (a === "WJ" || b === "WJ" || a === "GL" || b === "GL") return false;
  // Spaces are consumed by the caller's fold logic.
  if (a === "SP" || b === "SP") return a === "SP";
  // ZW, SHY, BA, HY — break after (HY not before a digit: LB22).
  if (a === "ZW" || b === "ZW") return true;
  if (a === "BA") return true;
  if (a === "HY") return b !== "NU";
  // No break before closing punctuation / exclamation (LB13/LB30ish).
  if (b === "CL" || b === "EX") return false;
  // No break after an opening bracket (LB14).
  if (a === "OP") return false;
  // Quotes bind to adjacent letters/digits like AL (pragmatic QU).
  const quoteBound =
    (a === "QU" || b === "QU") &&
    ((a === "QU" && (b === "AL" || b === "NU" || b === "QU" || b === "ID")) ||
      (b === "QU" && (a === "AL" || a === "NU" || a === "PR" || a === "ID")));
  if (quoteBound) return opts.breakAll === true && (a === "AL" || b === "AL");
  // Conditional Japanese starters: no break before (LB30) unless loose.
  if (b === "CJ") {
    return opts.lineBreak === "loose" || opts.lineBreak === "anywhere";
  }
  // Number groups: NU can't split from NU/IS/PO, PR/IS can't split to NU.
  if (a === "NU" && (b === "NU" || b === "IS" || b === "PO")) return false;
  if ((a === "PR" || a === "IS") && b === "NU") return false;
  if (a === "NU" && b === "PR") return false;
  if (a === "PR" && b === "AL") return false;
  // Regional indicators: TWO of them form one flag and must not split inside a
  // pair; `breakUnits` allows the boundary BETWEEN pairs (GB12/GB13).
  if (a === "RI" && b === "RI") return false;
  if (opts.breakAll && (a === "RI" || b === "RI")) return true;
  // Ideographic / wide: free breaks either side, unless keep-all joins them.
  if (a === "ID" || b === "ID" || a === "CJ") {
    if (opts.keepAll === true && a === "ID" && b === "ID") return false;
    return true;
  }
  // Alphabetic words and digits: intact unless break-all/anywhere.
  if (
    (a === "AL" || a === "NU" || a === "QU") &&
    (b === "AL" || b === "NU" || b === "QU")
  ) {
    return opts.breakAll === true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Unit production
// ---------------------------------------------------------------------------

/**
 * `line-break: strict` additionally forbids a break BEFORE these characters
 * (CSS Text §5.1 "strict" / JLREQ line-start prohibitions): the prolonged
 * sound mark, iteration marks and spacing voiced marks. Small kana are already
 * CJ (no break before unless `loose`).
 */
const STRICT_NO_BREAK_BEFORE: ReadonlySet<number> = new Set([
  0x30fc, // ー KATAKANA-HIRAGANA PROLONGED SOUND MARK
  0x3005, // 々 IDEOGRAPHIC ITERATION MARK
  0x303b, // 〻 VERTICAL IDEOGRAPHIC ITERATION MARK
  0x309d, 0x309e, // ゝ ゞ hiragana iteration marks
  0x30fd, 0x30fe, // ヽ ヾ katakana iteration marks
  0x309b, 0x309c, // ゛ ゜ spacing voiced / semi-voiced marks
  0x30fb, // ・ KATAKANA MIDDLE DOT
]);

function strictForbidsBreakBefore(cp: number, opts: BreakOptions): boolean {
  if (opts.lineBreak !== "strict") return false;
  return STRICT_NO_BREAK_BEFORE.has(cp);
}

const DICTIONARY_SCRIPT = /\p{Script=Thai}|\p{Script=Lao}|\p{Script=Khmer}|\p{Script=Myanmar}/u;
const COMPLEX_GRAPHEME =
  /\p{Mark}|\p{Emoji_Modifier}|\p{Regional_Indicator}|\u200c|\u200d|[\u1100-\u11ff\ua960-\ua97f\ud7b0-\ud7ff]/u;
const DICTIONARY_LANGUAGES = new Set(["th", "lo", "km", "my"]);
const wordSegmenters = new Map<string, Intl.Segmenter>();

export function hasDictionaryText(text: string): boolean {
  return DICTIONARY_SCRIPT.test(text);
}

export function hasContextualBreaks(text: string): boolean {
  return COMPLEX_GRAPHEME.test(text) || hasDictionaryText(text);
}

export function graphemeSegments(text: string): string[] {
  return Array.from(segmentGraphemes(text), ({ segment }) => segment);
}

export function graphemeBreakPositions(text: string): Set<number> | undefined {
  if (!COMPLEX_GRAPHEME.test(text)) return;
  const positions = new Set<number>();
  for (const { index } of segmentGraphemes(text)) positions.add(index);
  return positions;
}

interface DictionaryWord {
  readonly start: number;
  readonly end: number;
}

export function dictionaryWords(text: string, language?: string): DictionaryWord[] {
  if (!hasDictionaryText(text)) return [];
  const primary = language?.split("-", 1)[0]?.toLowerCase() ?? "";
  const locale = DICTIONARY_LANGUAGES.has(primary) ? primary : "und";
  let segmenter = wordSegmenters.get(locale);
  if (segmenter === undefined) {
    segmenter = new Intl.Segmenter(locale, { granularity: "word" });
    wordSegmenters.set(locale, segmenter);
  }
  const words: DictionaryWord[] = [];
  for (const { segment, index, isWordLike } of segmenter.segment(text)) {
    if (isWordLike && hasDictionaryText(segment)) words.push({ start: index, end: index + segment.length });
  }
  return words;
}

export interface DictionaryBreakContext {
  readonly positions: ReadonlySet<number>;
  readonly offset: number;
}

export function dictionaryBreakPositions(words: readonly DictionaryWord[]): Set<number> {
  const positions = new Set<number>();
  for (const { start, end } of words) {
    positions.add(start);
    positions.add(end);
  }
  return positions;
}

function permitsDictionaryBreak(before: LBClass, after: LBClass): boolean {
  return !["OP", "QU", "WJ", "GL", "PR"].includes(before) &&
    !["CL", "EX", "IS", "QU", "WJ", "GL", "PO"].includes(after);
}

/**
 * A maximal unbreakable unit of a line. `spaceBefore` records that real
 * whitespace separated this unit from the previous one (the packer inserts
 * the space advance — a unit boundary alone never implies a space).
 * `hardBreaksBefore` counts mandatory breaks (B-class characters) preceding
 * the unit; `shyAfter` marks a soft-hyphen break point — a break taken there
 * shows a visible hyphen at the line end.
 */
export interface BreakUnit {
  readonly text: string;
  readonly spaceBefore: boolean;
  readonly hardBreaksBefore: number;
  readonly shyAfter: boolean;
  readonly autoHyphen?: true;
}

/**
 * Produce the ordered {@link BreakUnit}s for `text`. Whitespace runs fold
 * into `spaceBefore`; BK characters fold into `hardBreaksBefore`; ZW and
 * SHY emit boundaries without text; every other boundary comes from
 * {@link pairBreak}. Surrogate-pair-safe (iterates code points).
 */
export function breakUnits(text: string, opts: BreakOptions, context?: DictionaryBreakContext): BreakUnit[] {
  if (context === undefined && !opts.breakAll && !opts.anywhere && opts.lineBreak !== "anywhere" &&
      opts.hyphens !== "auto" && /^[\t\x20-\x2c\x2e-\x7e]*$/.test(text)) {
    const words: BreakUnit[] = [];
    let start = 0;
    for (let i = 0; i <= text.length; i++) {
      if (i < text.length && text.charCodeAt(i) > 32) continue;
      if (start < i) words.push({ text: text.slice(start, i), spaceBefore: start > 0, hardBreaksBefore: 0, shyAfter: false });
      start = i + 1;
    }
    return words;
  }
  const dictionary = context ?? (hasDictionaryText(text)
    ? { positions: dictionaryBreakPositions(dictionaryWords(text, opts.lang)), offset: 0 }
    : undefined);
  const graphemeBreaks = graphemeBreakPositions(text);
  const moreBreaks = opts.anywhere === true || opts.lineBreak === "anywhere";
  interface MutableUnit {
    text: string;
    spaceBefore: boolean;
    hardBreaksBefore: number;
    shyAfter: boolean;
    autoHyphen?: true;
  }
  const units: MutableUnit[] = [];
  let curStart = -1;
  let pendingSpace = false;
  let pendingBreaks = 0;
  let invisible = false;
  const flush = (end: number): void => {
    if (curStart < 0) return;
    const piece = text.slice(curStart, end);
    units.push({
      text: invisible ? piece.replace(/[\u2060\ufeff\u00ad]/g, "") : piece,
      spaceBefore: pendingSpace,
      hardBreaksBefore: pendingBreaks,
      shyAfter: false,
    });
    invisible = false;
    pendingSpace = false;
    pendingBreaks = 0;
    curStart = -1;
  };

  const shyAllowed = opts.hyphens !== "none";
  let prevCls: LBClass | null = null;
  // Consecutive regional indicators seen so far — UAX #29 GB12/GB13: an RI pair
  // (one flag) sticks together, but a break IS allowed between pairs.
  let riRun = 0;
  for (let offset = 0; offset < text.length;) {
    const position = offset;
    const cp = text.codePointAt(offset)!;
    const cls = lbClass(cp);
    offset += cp > 0xffff ? 2 : 1;
    if (cls === "BK") {
      flush(position);
      pendingBreaks += 1;
      prevCls = null;
      continue;
    }
    if (cls === "SP") {
      flush(position);
      pendingSpace = true;
      prevCls = "SP";
      continue;
    }
    if (cls === "ZW") {
      flush(position);
      prevCls = null; // ZW permits a break AFTER it too.
      continue;
    }
    if (cls === "SHY") {
      if (!shyAllowed) {
        if (curStart >= 0) invisible = true;
        continue;
      }
      flush(position);
      if (units.length > 0) {
        units[units.length - 1]!.shyAfter = true;
      }
      prevCls = null; // the shy boundary itself is the break.
      continue;
    }
    if (curStart < 0) {
      invisible = cls === "WJ";
      curStart = position;
      prevCls = cls;
      riRun = cls === "RI" ? riRun + 1 : 0;
      continue;
    }
    const riPairBoundary = prevCls === "RI" && cls === "RI" && riRun % 2 === 0;
    const dictionaryBoundary = prevCls !== null && dictionary !== undefined &&
      dictionary.positions.has(dictionary.offset + position) && permitsDictionaryBreak(prevCls, cls);
    if (
      prevCls !== null &&
      (graphemeBreaks === undefined || graphemeBreaks.has(position)) &&
      (moreBreaks || pairBreak(prevCls, cls, opts) || riPairBoundary || dictionaryBoundary) &&
      !strictForbidsBreakBefore(cp, opts)
    ) {
      flush(position);
      curStart = position;
    }
    if (cls === "WJ") invisible = true;
    prevCls = cls;
    riRun = cls === "RI" ? riRun + 1 : 0;
  }
  flush(text.length);
  if (opts.hyphens === "auto" && opts.lang !== undefined) {
    const out: MutableUnit[] = [];
    for (const unit of units) {
      const token = /^([“‘"'([]*)([a-zA-Z]+)[.,!?:;’”"'\])]*$/.exec(unit.text);
      const prefix = token?.[1]?.length ?? 0;
      const breaks = token ? hyphenateWord(token[2]!, opts.lang) : [];
      if (breaks.length === 0) {
        out.push(unit);
        continue;
      }
      let start = 0;
      for (const point of breaks) {
        const at = point + prefix;
        out.push({
          text: unit.text.slice(start, at),
          spaceBefore: start === 0 ? unit.spaceBefore : false,
          hardBreaksBefore: start === 0 ? unit.hardBreaksBefore : 0,
          shyAfter: true,
          autoHyphen: true,
        });
        start = at;
      }
      out.push({
        text: unit.text.slice(start),
        spaceBefore: false,
        hardBreaksBefore: 0,
        shyAfter: unit.shyAfter,
      });
    }
    return out;
  }
  return units;
}
