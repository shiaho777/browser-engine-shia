/**
 * Line breaking (UAX #14) — RFC 0024. Two layers under test:
 *
 *   1. The engine-owned classifier + pair table in `@browser-engine/layout`'s
 *      `linebreak.ts`: break classes over the pragmatic range set, the pair
 *      rules (BK mandatory, GL/WJ glue, closing/opening punctuation
 *      protection, number groups, ideographic × ideographic, CJ starters,
 *      soft hyphens, ZWSP), and the `word-break`/`line-break`/
 *      `overflow-wrap`/`hyphens` keyword adjustments.
 *   2. Layout integration through the real pipeline (`parseHtml` → `cascade`
 *      → `layout`): CJK char-level wrapping, punctuation that must not start
 *      a line, `word-break: keep-all`/`break-all`, `line-break: loose`,
 *      ZWSP breaks, and soft-hyphen hyphen rendering.
 *
 * Glyph ids are source code points under the placeholder shaper (8px each at
 * the default 16px font), so a fragment's glyph sequence + y-coordinates show
 * both emitted text and line assignment directly.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { px, type DomTree, type FragmentId, type FragmentTree, type NodeId } from "@browser-engine/ir";
import { parseHtml } from "@browser-engine/html-parser";
import { parseCss } from "@browser-engine/css-parser";
import { cascade } from "@browser-engine/cascade";
import {
  breakUnits,
  lbClass,
  layout,
  metricsShaper,
  pairBreak,
  type TextShaper,
} from "@browser-engine/layout";
import { uaStylesheet } from "./stylesheets.js";

const enc = (s: string): Uint8Array => new TextEncoder().encode(s);
const cp = String.fromCodePoint;

/** parseHtml → cascade(UA + author) → layout for `html`. */
function lay(html: string, css = "", w = 800, shaper?: TextShaper): { dom: DomTree; tree: FragmentTree } {
  const dom: DomTree = parseHtml(enc(html));
  const sheets = [uaStylesheet(), ...(css !== "" ? [parseCss(enc(css))] : [])];
  const styleOf = (n: NodeId) => cascade(dom, sheets, n);
  return { dom, tree: layout(dom, styleOf, { viewportWidth: px(w), ...(shaper === undefined ? {} : { shaper }) }) };
}

/**
 * Glyphs as `text@y` lines — group by line-top, order by x — showing the
 * visual line contents of every text fragment.
 */
function lines({ dom, tree }: { dom: DomTree; tree: FragmentTree }): string[] {
  const pts: { ch: string; x: number; y: number }[] = [];
  const visit = (id: FragmentId, x: number, y: number): void => {
    const f = tree.fragments.get(id);
    if (f === undefined) return;
    const n = dom.nodes.get(f.node);
    if (n !== undefined && n.kind === "text" && f.text !== undefined) {
      for (const g of f.text.glyphs) {
        pts.push({
          ch: cp(g.glyphId),
          x: x + Number(g.x) + Number(f.box.contentBox.x),
          y: y + Number(g.y) + Number(f.box.contentBox.y),
        });
      }
    }
    for (const child of f.children) visit(child, x + Number(f.box.marginBox.x), y + Number(f.box.marginBox.y));
  };
  visit(tree.root, 0, 0);
  pts.sort((a, b) => a.y - b.y || a.x - b.x);
  const out: string[] = [];
  let lastY = Number.NaN;
  for (const g of pts) {
    if (g.y !== lastY) {
      out.push("");
      lastY = g.y;
    }
    out[out.length - 1] += g.ch;
  }
  return out.filter((s) => s !== "");
}

/** Per-line content widths in px, ordered top to bottom. */
function lineWidths({ dom, tree }: { dom: DomTree; tree: FragmentTree }): number[] {
  // A fragment's box is relative to its containing block, so first accumulate
  // every fragment's margin-box origin from the root down.
  const origins = new Map<FragmentId, { x: number; y: number }>();
  const visit = (id: FragmentId, ox: number, oy: number): void => {
    const f = tree.fragments.get(id);
    if (f === undefined) return;
    const x = ox + Number(f.box.marginBox.x);
    const y = oy + Number(f.box.marginBox.y);
    origins.set(id, { x, y });
    for (const child of f.children) visit(child, x, y);
  };
  visit(tree.root, 0, 0);

  const rows = new Map<number, { x0: number; x1: number }>();
  for (const [id, f] of tree.fragments) {
    const origin = origins.get(id);
    if (origin === undefined) continue;
    const n = dom.nodes.get(f.node);
    if (n === undefined || n.kind !== "text" || f.text === undefined) continue;
    const ox = origin.x + Number(f.box.contentBox.x) - Number(f.box.marginBox.x);
    const oy = origin.y + Number(f.box.contentBox.y) - Number(f.box.marginBox.y);
    for (const g of f.text.glyphs) {
      const x = ox + Number(g.x);
      const y = oy + Number(g.y);
      const row = rows.get(y) ?? { x0: Number.POSITIVE_INFINITY, x1: Number.NEGATIVE_INFINITY };
      row.x0 = Math.min(row.x0, x);
      row.x1 = Math.max(row.x1, x + Number(g.advance));
      rows.set(y, row);
    }
  }
  return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row.x1 - row.x0);
}

// ---------------------------------------------------------------------------
// lbClass coverage
// ---------------------------------------------------------------------------

void test("lbClass covers the pragmatic UAX #14 class set", () => {
  assert.equal(lbClass(0x0a), "BK"); // \n
  assert.equal(lbClass(0x20), "SP");
  assert.equal(lbClass(0x09), "SP"); // tab folds into the space run
  assert.equal(lbClass(0x200b), "ZW");
  assert.equal(lbClass(0x2060), "WJ");
  assert.equal(lbClass(0x00a0), "GL"); // NBSP
  assert.equal(lbClass(0x00ad), "SHY");
  assert.equal(lbClass(0x2014), "BA"); // em dash
  assert.equal(lbClass(0x2d), "HY"); // hyphen-minus
  assert.equal(lbClass(0x29), "CL"); // )
  assert.equal(lbClass(0x3002), "CL"); // 。
  assert.equal(lbClass(0xff0c), "CL"); // 、-ish fullwidth comma
  assert.equal(lbClass(0x28), "OP"); // (
  assert.equal(lbClass(0x300a), "OP"); // 《
  assert.equal(lbClass(0x21), "EX"); // !
  assert.equal(lbClass(0x2c), "IS"); // ,
  assert.equal(lbClass(0x22), "QU"); // "
  assert.equal(lbClass(0x35), "NU");
  assert.equal(lbClass(0x24), "PR"); // $
  assert.equal(lbClass(0x25), "PO"); // %
  assert.equal(lbClass(0x4e2d), "ID"); // 中
  assert.equal(lbClass(0x3042), "ID"); // あ
  assert.equal(lbClass(0x3041), "CJ"); // ぁ small kana
  assert.equal(lbClass(0x1f1fa), "RI"); // regional indicator
  assert.equal(lbClass(0x61), "AL"); // a
});

// ---------------------------------------------------------------------------
// pairBreak — the pair table
// ---------------------------------------------------------------------------

void test("pairBreak: ideographic × ideographic, and keep-all joins them", () => {
  assert.equal(pairBreak("ID", "ID", {}), true);
  assert.equal(pairBreak("ID", "ID", { keepAll: true }), false);
  // keep-all does NOT suppress a CJK–Latin boundary.
  assert.equal(pairBreak("ID", "AL", { keepAll: true }), true);
  assert.equal(pairBreak("AL", "ID", {}), true);
});

void test("pairBreak: closing/opening punctuation protection", () => {
  assert.equal(pairBreak("ID", "CL", {}), false, "no break before 、。");
  assert.equal(pairBreak("AL", "CL", {}), false);
  assert.equal(pairBreak("ID", "EX", {}), false, "no break before !？");
  assert.equal(pairBreak("OP", "ID", {}), false, "no break after (《");
  assert.equal(pairBreak("OP", "AL", {}), false);
});

void test("pairBreak: number groups and currency stay glued", () => {
  assert.equal(pairBreak("NU", "NU", {}), false);
  assert.equal(pairBreak("NU", "IS", {}), false); // 1,
  assert.equal(pairBreak("IS", "NU", {}), false); // ,234
  assert.equal(pairBreak("NU", "PO", {}), false); // 50%
  assert.equal(pairBreak("PR", "NU", {}), false); // $12
  assert.equal(pairBreak("HY", "NU", {}), false); // 1-2 (LB22)
  assert.equal(pairBreak("HY", "AL", {}), true); // foo-bar
});

void test("pairBreak: letters never split without break-all", () => {
  assert.equal(pairBreak("AL", "AL", {}), false);
  assert.equal(pairBreak("AL", "NU", {}), false);
  assert.equal(pairBreak("NU", "AL", {}), false);
  assert.equal(pairBreak("AL", "AL", { breakAll: true }), true);
});

void test("pairBreak: glue classes and CJ starters", () => {
  assert.equal(pairBreak("AL", "GL", {}), false, "NBSP is glue");
  assert.equal(pairBreak("GL", "AL", {}), false);
  assert.equal(pairBreak("WJ", "ID", {}), false);
  assert.equal(pairBreak("ID", "WJ", {}), false);
  assert.equal(pairBreak("ID", "CJ", {}), false, "small kana never starts a line");
  assert.equal(pairBreak("ID", "CJ", { lineBreak: "loose" }), true);
  assert.equal(pairBreak("ID", "CJ", { lineBreak: "strict" }), false);
  assert.equal(pairBreak("RI", "RI", {}), false, "flags stay paired");
  assert.equal(pairBreak("AL", "EX", { anywhere: true }), true, "anywhere overrides all");
});

// ---------------------------------------------------------------------------
// breakUnits — whitespace fold, ZW, SHY, hard breaks
// ---------------------------------------------------------------------------

void test("breakUnits: whitespace folds to spaceBefore, never into text", () => {
  const u = breakUnits("a  b\tc", {});
  assert.deepEqual(
    u.map((x) => [x.text, x.spaceBefore]),
    [["a", false], ["b", true], ["c", true]],
  );
});

for (const { language, words } of [
  { language: "th", words: ["ภาษา", "ไทย"] },
  { language: "lo", words: ["ພາສາ", "ລາວ"] },
  { language: "km", words: ["ភាសាខ្មែរ", "មាន"] },
  { language: "my", words: ["မြန်မာဘာသာ", "စကား"] },
]) {
  void test(`dictionary line breaking handles ${language} text without spaces`, () => {
    const text = words.join("");
    const width = 8 * Math.max(...words.map((word) => word.length)) + 1;
    assert.deepEqual(breakUnits(text, {}).map(({ text }) => text), words);
    assert.deepEqual(lines(lay(`<p lang="${language}">${text}</p>`, `p{width:${width}px}`)), words);
    assert.deepEqual(lines(lay(`<p>${text}</p>`, `p{width:${width}px;word-break:keep-all}`)), words);
    assert.deepEqual(lines(lay(`<p>${text}</p>`, `p{width:${width}px;white-space:nowrap}`)), [text]);
  });
}

void test("dictionary line breaking keeps punctuation and combining marks with their words", () => {
  assert.deepEqual(breakUnits("ภาษาไทย!ภาษา", {}).map(({ text }) => text), ["ภาษา", "ไทย!", "ภาษา"]);
  assert.deepEqual(breakUnits("กิจก", { breakAll: true }).map(({ text }) => text), ["กิ", "จ", "ก"]);
  assert.deepEqual(lines(lay('<p lang="th">กิจก</p>', "p{width:12px;overflow-wrap:anywhere}")), ["กิ", "จ", "ก"]);
});

void test("dictionary words keep their line break opportunities across styled text nodes", () => {
  const rendered = lay('<p lang="th">X ภา<span style="color:red">ษา</span>ไทย</p>', "p{width:40px}");
  assert.deepEqual(lines(rendered), ["X", "ภาษา", "ไทย"]);
});

void test("emergency wrapping respects full emoji clusters and combining marks", () => {
  const clusters = ["👩🏽‍💻", "❤️‍🔥", "🇯🇵", "a\u0301"];
  for (const options of [{ breakAll: true }, { anywhere: true }, { lineBreak: "anywhere" as const }]) {
    assert.deepEqual(breakUnits(clusters.join(""), options).map(({ text }) => text), clusters);
  }
});

void test("the line packers pass intact ZWJ sequences to the shaper", () => {
  const emoji = "👩🏽‍💻";
  const seen: string[] = [];
  const shaper: TextShaper = {
    shapeLine(text, font) {
      seen.push(text);
      return metricsShaper.shapeLine(text === emoji ? "X" : text, font);
    },
  };
  assert.deepEqual(lines(lay(`<p>A${emoji}B</p>`, "p{width:9px;overflow-wrap:break-word}", 800, shaper)), ["A", "X", "B"]);
  assert.deepEqual(lines(lay(`<p dir="rtl">א<span>${emoji}</span>ב</p>`, "p{width:100px}", 800, shaper)), ["בXא"]);
  assert.ok(seen.includes(emoji));
  assert.ok(!seen.some((text) => text !== emoji && /[\u200d\p{Extended_Pictographic}]/u.test(text)));
});

void test("a ZWJ across styled nodes does not introduce a line break inside its cluster", () => {
  const shaper: TextShaper = {
    shapeLine(text, font) {
      return metricsShaper.shapeLine(text.replaceAll("👩", "UV").replaceAll("💻", "WX").replaceAll("\u200d", ""), font);
    },
  };
  const html = "<p>A 👩<span style=\"color:red\">\u200d</span>💻 B</p>";
  assert.deepEqual(lines(lay(html, "p{width:36px}", 800, shaper)), ["A", "UVWX", "B"]);
});

void test("breakUnits: CJK splits per char, ZWSP is a zero-width boundary", () => {
  const u = breakUnits("中中文", {});
  assert.deepEqual(u.map((x) => x.text), ["中", "中", "文"]);
  const z = breakUnits("ab​cd", {});
  assert.deepEqual(
    z.map((x) => [x.text, x.spaceBefore]),
    [["ab", false], ["cd", false]],
  );
});

void test("breakUnits: soft hyphen is a flagged break; none keeps it silent", () => {
  const u = breakUnits("dis­play", {});
  assert.deepEqual(
    u.map((x) => [x.text, x.shyAfter]),
    [["dis", true], ["play", false]],
  );
  const n = breakUnits("dis­play", { hyphens: "none" });
  assert.deepEqual(
    n.map((x) => [x.text, x.shyAfter]),
    [["display", false]],
    "hyphens:none — the shy vanishes and never breaks",
  );
});

void test("breakUnits: word joiner glues and vanishes from unit text", () => {
  const u = breakUnits("a⁠b", {});
  assert.equal(u.length, 1, "WJ prevents the break");
  assert.equal(u[0]!.text, "ab", "WJ itself never reaches the shaper");
});

void test("breakUnits: newlines count as hardBreaksBefore", () => {
  const u = breakUnits("a\n\nb", {});
  assert.deepEqual(
    u.map((x) => [x.text, x.hardBreaksBefore]),
    [["a", 0], ["b", 2]],
  );
});

// ---------------------------------------------------------------------------
// Layout integration
// ---------------------------------------------------------------------------

void test("layout: CJK text wraps between any two ideographs", () => {
  // p width 24 → three 8px glyphs per line.
  const out = lines(lay("<p>中中中中中</p>", "p{width:24px}", 200));
  assert.deepEqual(out, ["中中中", "中中"]);
});

void test("layout: a closing punctuation never starts a line", () => {
  // Width 40 fits exactly five glyphs: 中中中中、…
  const out = lines(lay("<p>中中中中、中中中</p>", "p{width:40px}", 200));
  assert.deepEqual(out, ["中中中中、", "中中中"], "、 rides with its line");
});

void test("layout: opening punctuation never ends a line", () => {
  const out = lines(lay("<p>中中中中（中中</p>", "p{width:40px}", 200));
  assert.deepEqual(out, ["中中中中", "（中中"], "（ wraps to the next line");
});

void test("layout: word-break:keep-all suppresses CJK breaks", () => {
  const out = lines(
    lay("<p style='word-break:keep-all'>中中中中中</p>", "p{width:24px}", 200),
  );
  assert.deepEqual(out, ["中中中中中"], "one unbreakable run overflows");
});

void test("layout: word-break:break-all splits latin per character", () => {
  const out = lines(
    lay("<p style='word-break:break-all'>hello</p>", "p{width:24px}", 200),
  );
  assert.deepEqual(out, ["hel", "lo"]);
});

void test("layout: ZWSP is an invisible break opportunity", () => {
  const out = lines(lay("<p>ab​cd</p>", "p{width:24px}", 200));
  assert.deepEqual(out, ["ab", "cd"]);
});

void test("layout: soft hyphen shows '-' at the break", () => {
  const out = lines(lay("<p>dis­play</p>", "p{width:40px}", 200));
  assert.deepEqual(out, ["dis-", "play"]);
  const none = lines(
    lay("<p>dis­play</p>", "p{width:40px;hyphens:none}", 200),
  );
  assert.deepEqual(none, ["display"], "hyphens:none keeps the run glued");
});

void test("layout: line-break:loose allows a break before small kana", () => {
  // きゃ pairs: normal keeps them together; loose can split the pair.
  const normal = lines(lay("<p>きゃきゅきょきゃ</p>", "p{width:56px}", 200));
  assert.deepEqual(normal, ["きゃきゅきょ", "きゃ"]);
  const loose = lines(
    lay("<p style='line-break:loose'>きゃきゅきょきゃ</p>", "p{width:56px}", 200),
  );
  assert.deepEqual(loose, ["きゃきゅきょき", "ゃ"], "loose splits き|ゃ");
});

void test("layout: adjacent text nodes get no phantom space", () => {
  const rendered = lay("<p>he<span>x</span>llo</p>", "", 800);
  assert.deepEqual(lines(rendered), ["hexllo"]);
  assert.deepEqual(lineWidths(rendered), [48]);
});

void test("layout: a real space still breaks with its gap", () => {
  const { dom, tree } = lay("<p>a b</p>", "p{width:80px}", 200);
  // Find the 'b' glyph: it sits one space-advance (8px) after 'a'.
  let ax = -1;
  let bx = -1;
  for (const f of tree.fragments.values()) {
    const n = dom.nodes.get(f.node);
    if (n?.kind === "text" && f.text) {
      for (const g of f.text.glyphs) {
        const x = Number(g.x) + Number(f.box.contentBox.x);
        if (g.glyphId === 0x61) ax = x;
        if (g.glyphId === 0x62) bx = x;
      }
    }
  }
  assert.equal(bx - ax, 16, "8px glyph + 8px space gap");
});

void test("layout: long latin word with break-word splits on overflow only", () => {
  const out = lines(
    lay("<p style='overflow-wrap:break-word'>supercalifragilistic</p>", "p{width:48px}", 200),
  );
  // 48px → 6 glyphs/line; an unbreakable word splits at the line edge.
  assert.deepEqual(out, ["superc", "alifra", "gilist", "ic"]);
});

void test("breakUnits: line-break strict keeps prohibited characters off the line start", () => {
  // U+30FC (ー) is class ID, so `normal` may break before it; `strict` may not.
  const normal = breakUnits("あーい", { lineBreak: "normal" }).map((u) => u.text);
  const strict = breakUnits("あーい", { lineBreak: "strict" }).map((u) => u.text);
  assert.deepEqual(normal, ["あ", "ー", "い"], "normal allows a break before the prolonged mark");
  assert.deepEqual(strict, ["あー", "い"], "strict glues it to the preceding unit");
  // KATAKANA MIDDLE DOT is also line-start prohibited under strict.
  assert.deepEqual(breakUnits("あ・い", { lineBreak: "normal" }).map((u) => u.text), ["あ", "・", "い"]);
  assert.deepEqual(breakUnits("あ・い", { lineBreak: "strict" }).map((u) => u.text), ["あ・", "い"]);
});

void test("breakUnits: regional indicators pair into flags and split between them", () => {
  // Each flag is two RI code points; the boundary is allowed only after an even
  // number of RIs (UAX #29 GB12/GB13).
  const two = breakUnits("\u{1F1E8}\u{1F1F3}\u{1F1FA}\u{1F1F8}", {}).map((u) => u.text);
  assert.deepEqual(two, ["\u{1F1E8}\u{1F1F3}", "\u{1F1FA}\u{1F1F8}"], "two flags, one unit each");
  const one = breakUnits("\u{1F1E8}\u{1F1F3}", {}).map((u) => u.text);
  assert.deepEqual(one, ["\u{1F1E8}\u{1F1F3}"], "a lone flag never splits");
  const three = breakUnits("\u{1F1E8}\u{1F1F3}\u{1F1FA}", {}).map((u) => u.text);
  assert.deepEqual(three, ["\u{1F1E8}\u{1F1F3}", "\u{1F1FA}"], "the third RI starts a new unit");
});

void test("breakUnits: a ZWJ emoji sequence stays one unit and keeps its joiner", () => {
  const family = "\u{1F468}\u200D\u{1F469}\u200D\u{1F467}"; // 👨‍👩‍👧
  const units = breakUnits(family, {});
  assert.equal(units.length, 1, "the joiner glues the sequence into one unit");
  assert.equal(units[0]!.text, family, "the ZWJ itself survives for the shaper");
});

void test("layout: text-wrap balance evens the lines without adding one", () => {
  const doc = (wrap: string): string =>
    `<p style="width:160px;text-wrap:${wrap}">aaa bbb ccc ddd eee fff</p>`;
  const css = "p{margin:0;line-height:1}";
  // Three-char words at 8px + 8px spaces: greedy fills 5 words then orphans one.
  assert.deepEqual(lineWidths(lay(doc("wrap"), css)), [152, 24]);
  // Balance keeps the two-line count and narrows the widest line to 3 words.
  assert.deepEqual(lineWidths(lay(doc("balance"), css)), [88, 88]);
});

void test("layout: text-wrap pretty fixes only a one-word last line", () => {
  const css = "p{margin:0;line-height:1}";
  const orphan = (wrap: string): string =>
    `<p style="width:160px;text-wrap:${wrap}">aaa bbb ccc ddd eee fff</p>`;
  assert.deepEqual(lineWidths(lay(orphan("pretty"), css)), [88, 88], "the orphan is pulled down");
  // A two-word last line is not an orphan: pretty leaves the greedy breakpoints.
  const even = (wrap: string): string =>
    `<p style="width:120px;text-wrap:${wrap}">aaa bbb ccc ddd eee fff</p>`;
  assert.deepEqual(lineWidths(lay(even("wrap"), css)), [120, 56]);
  assert.deepEqual(lineWidths(lay(even("pretty"), css)), [120, 56]);
});

void test("layout: text-wrap nowrap keeps the whole run on one line", () => {
  const out = lineWidths(
    lay('<p style="width:160px;text-wrap:nowrap">aaa bbb ccc ddd eee fff</p>', "p{margin:0;line-height:1}"),
  );
  assert.deepEqual(out, [184], "nowrap overflows instead of wrapping");
});

void test("layout: a soft hyphen at a member boundary shows at the break", () => {
  const html = '<p>hy\u00AD<span>phen</span></p>';
  const css = "p{margin:0;line-height:1}";
  // 40px: "hy" (16) + "-" (8) fills the first line, "phen" (32) wraps.
  assert.deepEqual(lineWidths(lay(html, css + "p{width:40px}", 200)), [24, 32]);
  // Wide enough: the soft hyphen leaves no glyph and no break.
  assert.deepEqual(lineWidths(lay(html, css + "p{width:100px}", 200)), [48]);
});

void test("layout: hyphens auto uses the language dictionary at line breaks", () => {
  const doc = (attrs: string): string => `<p ${attrs} style="width:60px">hyphenation</p>`;
  const css = "p{margin:0;line-height:1}";
  // en-US breaks hy-phen-ation: 60px fits "hy"+"phen", the hyphen lands at 56.
  assert.deepEqual(lineWidths(lay(doc('lang="en-US"'), css + " p{hyphens:auto}", 200)), [56, 40]);
  assert.deepEqual(lines(lay(doc('lang="en-US"'), css + " p{hyphens:auto}", 200)), ["hyphen-", "ation"]);
  // `manual` only honours SOFT HYPHEN, so the word overflows as one unit.
  assert.deepEqual(lineWidths(lay(doc('lang="en-US"'), css + " p{hyphens:manual}", 200)), [88]);
  // A language without a dictionary keeps manual behaviour.
  assert.deepEqual(lineWidths(lay(doc('lang="fr"'), css + " p{hyphens:auto}", 200)), [88]);
});

void test("line breaking keeps UTF-16 boundaries across punctuation, joiners and soft hyphens", () => {
  const words = breakUnits("a.b@host/2\tco\u00adop x\u2060y\n👩‍💻界", { hyphens: "none" });
  assert.deepEqual(words.map(w => w.text), ["a.b@host/2", "coop", "xy", "👩‍💻", "界"]);
  assert.equal(words[1]?.spaceBefore, true);
  assert.equal(words[3]?.hardBreaksBefore, 1);
  assert.deepEqual(breakUnits("ab\u00adcd\ufeffef", {}).map(w => [w.text, w.shyAfter]), [["ab", true], ["cdef", false]]);
});
