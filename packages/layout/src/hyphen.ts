/**
 * Hyphenation (`hyphens: auto`) — Liang's pattern algorithm over the TeX
 * en-US pattern table (generated in `generated/hyphen-en-us.ts`).
 *
 * CSS Text §5.3 says `auto` lets the UA hyphenate using the content
 * language. This module supplies the language data and the break search; the
 * line breaker merges the resulting points into `BreakUnit`s with
 * `shyAfter` markers, so a taken break renders the same visible hyphen as a
 * SOFT HYPHEN.
 *
 * Honest bounds: only American English ships (the `en`/`en-us` tags); other
 * languages fall back to `manual` behaviour, and non-alphabetic tokens are
 * never hyphenated. Patterns are Liang's; exceptions come from the same file.
 */

import {
  HYPHEN_EN_US_EXCEPTIONS,
  HYPHEN_EN_US_LEFT,
  HYPHEN_EN_US_PATTERNS,
  HYPHEN_EN_US_RIGHT,
} from "./generated/hyphen-en-us.js";

const cache = new Map<string, readonly number[]>();
let dictionary: ReturnType<typeof buildPatterns> | undefined;

function buildPatterns() {
  let capacity = 1;
  for (const pattern of HYPHEN_EN_US_PATTERNS) capacity += pattern.length + 1;
  const Index = capacity <= 65536 ? Uint16Array : Uint32Array;
  const first = new Index(128);
  const child = new Index(capacity);
  const sibling = new Index(capacity);
  const letter = new Uint8Array(capacity);
  const values = new Index(capacity);
  const weights = new Uint8Array(capacity);
  let count = 0, cursor = 1;
  for (const pattern of HYPHEN_EN_US_PATTERNS) {
    const start = cursor;
    let node = 0;
    for (let i = 0; i < pattern.length; i++) {
      const ch = pattern.charCodeAt(i);
      if (ch >= 48 && ch <= 57) {
        weights[cursor] = ch - 48;
        continue;
      }
      cursor++;
      if (!node) {
        node = first[ch] ||= ++count;
        continue;
      }
      let next = child[node]!;
      while (next && letter[next] !== ch) next = sibling[next]!;
      if (!next) {
        next = ++count;
        letter[next] = ch;
        sibling[next] = child[node]!;
        child[node] = next;
      }
      node = next;
    }
    values[node] = start;
    cursor++;
  }
  return { first, child, sibling, letter, values, weights };
}

const EXCEPTIONS = new Map<string, readonly number[]>(HYPHEN_EN_US_EXCEPTIONS);

/** Whether this engine has a hyphenation dictionary for `lang`. */
export function hyphenationLanguageSupported(lang: string | undefined): boolean {
  if (lang === undefined) return false;
  const tag = lang.trim().toLowerCase();
  return tag === "en" || tag === "en-us" || tag.startsWith("en-us-");
}

/**
 * Liang break points for one word: indices `k` mean a hyphen may be inserted
 * BEFORE `word[k]`. Empty when the language has no dictionary, the token is not
 * pure ASCII letters, or no interior point survives the prefix/suffix minima.
 */
export function hyphenateWord(word: string, lang: string | undefined): readonly number[] {
  if (!hyphenationLanguageSupported(lang)) return [];
  const lower = word.toLowerCase();
  if (lower.length < 5 || !/^[a-z]+$/.test(lower)) return [];
  const exception = EXCEPTIONS.get(lower);
  if (exception !== undefined) return exception;

  const cached = cache.get(lower);
  if (cached) return cached;
  const padded = `.${lower}.`;
  const points = new Uint8Array(padded.length + 1);
  const { first, child, sibling, letter, values, weights } = dictionary ??= buildPatterns();
  for (let i = 0; i < padded.length; i++) {
    let node = first[padded.charCodeAt(i)]!;
    for (let j = i; node; j++) {
      const start = values[node]!;
      if (start) {
        for (let k = i; k <= j + 1; k++) {
          const value = weights[start + k - i]!;
          if (value > points[k]!) points[k] = value;
        }
      }
      node = child[node]!;
      if (!node || j + 1 === padded.length) break;
      const ch = padded.charCodeAt(j + 1);
      while (node && letter[node] !== ch) node = sibling[node]!;
    }
  }

  const breaks: number[] = [];
  const last = lower.length - HYPHEN_EN_US_RIGHT;
  for (let k = HYPHEN_EN_US_LEFT; k <= last; k += 1) {
    // A break before word[k] is the pattern position between padded[k] and
    // padded[k + 1] → points[k + 1].
    if (points[k + 1]! % 2 === 1) breaks.push(k);
  }
  if (lower.length <= 64) {
    if (cache.size >= 4096) cache.delete(cache.keys().next().value!);
    cache.set(lower, Object.freeze(breaks));
  }
  return breaks;
}
