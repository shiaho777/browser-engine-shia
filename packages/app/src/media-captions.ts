import { cuePresentation, pipelineShaperFor, type CueFormat, type MediaEngine, type VTTCue } from "@browser-engine/cli/runtime";
import { px, type Glyph, type NodeId, type PaintCmd, type Rect } from "@browser-engine/ir";
import { shapeLineCached, type ShapedRun, type ShapingFont, type TextShaper } from "@browser-engine/layout";

let words: Intl.Segmenter | undefined;
let graphemes: Intl.Segmenter | undefined;
const background = { r: 0, g: 0, b: 0, a: 0.8 };
const foreground = { r: 255, g: 255, b: 255, a: 1 };
const empty: readonly PaintCmd[] = [];
type CuePresentation = ReturnType<typeof cuePresentation>;

interface CaptionRun {
  readonly shape: ShapedRun;
  readonly font: ShapingFont;
  readonly format: CueFormat;
}

interface CaptionLine {
  readonly runs: readonly CaptionRun[];
  readonly advance: number;
}

function wrap(presentation: CuePresentation, width: number, maxLines: number, shaper: TextShaper, base: ShapingFont): CaptionLine[] {
  const { text, spans } = presentation;
  const lines: CaptionLine[] = [];
  const shape = (start: number, end: number): CaptionLine => {
    const runs: CaptionRun[] = [];
    let lo = 0;
    let hi = spans.length;
    while (lo < hi) {
      const index = Math.floor((lo + hi) / 2);
      if (spans[index]!.end <= start) lo = index + 1;
      else hi = index;
    }
    let advance = 0;
    for (let i = lo; i < spans.length; i += 1) {
      const span = spans[i]!;
      if (span.start >= end) break;
      const format = span.format;
      const font: ShapingFont = {
        ...base, ...(format.bold ? { fontWeight: 700 } : {}),
        css: { family: format.fontFamily ?? "sans-serif", ...(format.italic ? { style: "italic" } : {}) },
      };
      const run = shapeLineCached(shaper, text.slice(Math.max(start, span.start), Math.min(end, span.end)), font);
      advance += run.advance;
      runs.push({ shape: run, font, format });
    }
    if (base.direction === "rtl" && base.vertical === undefined) runs.reverse();
    return { runs, advance };
  };
  let paragraphStart = 0;
  for (const paragraph of text.split("\n")) {
    let start = paragraphStart;
    let end = start;
    const finish = (): void => {
      lines.push(shape(start, start + text.slice(start, end).trimEnd().length));
    };
    const wrapSegment = (segment: string, at: number): void => {
      const next = at + segment.length;
      if (start !== end && shape(start, next).advance > width) {
        finish();
        start = end = at;
      }
      if (start === end) start = next - segment.trimStart().length;
      end = next;
    };
    for (const { segment, index } of (words ??= new Intl.Segmenter(undefined, { granularity: "word" })).segment(paragraph)) {
      const at = paragraphStart + index;
      if (segment.length < 256 && shape(at, at + segment.length).advance <= width) {
        wrapSegment(segment, at);
      } else {
        for (const { segment: character, index: offset } of (graphemes ??= new Intl.Segmenter()).segment(segment)) {
          wrapSegment(character, at + offset);
          if (lines.length >= maxLines) return lines;
        }
      }
      if (lines.length >= maxLines) return lines;
    }
    finish();
    if (lines.length >= maxLines) break;
    paragraphStart += paragraph.length + 1;
  }
  return lines;
}

function cueInline(cue: VTTCue, extent: number, rtl: boolean): { left: number; width: number; align: number } {
  const align = cue.align === "center" ? 0.5 : Number(cue.align === "right" || (cue.align === (rtl ? "start" : "end")));
  const position = cue.position === "auto" ? align : cue.position / 100;
  const anchor = cue.positionAlign === "auto" ? align : cue.positionAlign === "center" ? 0.5 : Number(cue.positionAlign === "line-right");
  const available = Math.min(anchor > 0 ? position / anchor : 1, anchor < 1 ? (1 - position) / (1 - anchor) : 1);
  const width = Math.min(cue.size / 100, available) * extent;
  return { left: position * extent - anchor * width, width, align };
}

function paintCueRun(run: ShapedRun, x: number, y: number, height: number, font: ShapingFont, style: CueFormat,
  backdrops: PaintCmd[], out: PaintCmd[], vertical: boolean): void {
  if (run.glyphs.length === 0) return;
  let pen = 0;
  const glyphs: Glyph[] = [];
  for (const glyph of run.glyphs) {
    const origin = glyph.verticalOrigin;
    if (glyph.invisible !== true) glyphs.push({
      glyphId: glyph.glyphId,
      faceIndex: glyph.faceIndex,
      advance: glyph.advance,
      offset: vertical ? { x: px(origin?.x ?? -Number(glyph.yOffset)), y: px(pen + (origin?.y ?? glyph.xOffset)) }
        : { x: px(pen + glyph.xOffset), y: glyph.yOffset },
      ...(vertical && origin === undefined ? { rotation: 90 as const } : {}),
      ...(glyph.variations === undefined ? {} : { variations: glyph.variations }),
    });
    pen += glyph.advance;
  }
  const padding = font.fontSize * 0.2;
  const margin = (height - font.fontSize) / 2;
  const rect = vertical ? { x: px(x), y: px(y - padding), width: px(height), height: px(run.advance + padding * 2) }
    : { x: px(x - padding), y: px(y), width: px(run.advance + padding * 2), height: px(height) };
  const fill = style.fill ?? foreground;
  backdrops.push({ op: "rect", rect, fill: style.background ?? background });
  out.push({ op: "text", glyphs, at: { x: px(x + (vertical ? margin : 0)), y: px(y + (vertical ? 0 : margin)) }, fill,
    fontSize: font.fontSize, ...(font.vertical === undefined ? {} : { ascentEm: 0 }),
    ...(style.bold ? { fontWeight: 700 } : {}), ...(style.italic ? { fontStyle: "italic" as const } : {}) });
  if (style.underline) {
    const from = { x: px(x + (vertical ? height - margin : 0)), y: px(y + (vertical ? 0 : height - margin)) };
    out.push({ op: "line", from, to: { x: px(from.x + (vertical ? 0 : run.advance)), y: px(from.y + (vertical ? run.advance : 0)) },
      fill, width: px(Math.max(1, font.fontSize / 16)) });
  }
}

function paintCueLine(line: CaptionLine, x: number, y: number, height: number, out: PaintCmd[], vertical = false): void {
  const backdrops: PaintCmd[] = [];
  const glyphs: PaintCmd[] = [];
  let at = 0;
  for (const { shape, font, format } of line.runs) {
    paintCueRun(shape, x + (vertical ? 0 : at), y + (vertical ? at : 0), height, font, format, backdrops, glyphs, vertical);
    at += shape.advance;
  }
  out.push(...backdrops, ...glyphs);
}

export function captionPainter(media: MediaEngine | null | undefined, fontScope: unknown): ((node: NodeId, rect: Rect) => readonly PaintCmd[]) | undefined {
  if (media?.textTracks.hasShowingCaptions !== true) return undefined;
  const shaper = pipelineShaperFor(fontScope);
  return (node, rect) => {
    const cues = media.textTracks.activeCaptions(node);
    if (cues === undefined || rect.width <= 0 || rect.height <= 0) return empty;
    const commands: PaintCmd[] = [{ op: "push-clip", rect }];
    const fontSize = px(Math.max(1, rect.height * 0.05));
    const lineHeight = fontSize * 1.25;
    const regions = new Map<NonNullable<VTTCue["region"]>, { line: CaptionLine; align: number }[]>();
    const autoLines = new Map<VTTCue["vertical"], number>();
    const time = media.textTracks.captionTime(node);
    for (const cue of cues) {
      const style = cuePresentation(cue, time);
      const text = style.text;
      const rtl = /^[^\p{L}]*[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(text);
      const vertical = cue.vertical !== "";
      const font: ShapingFont = {
        fontSize, direction: rtl ? "rtl" : "ltr",
        ...(vertical && /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text) && !/\p{Script=Latin}/u.test(text)
          ? { vertical: "alternate" as const } : {}),
      };
      if (cue.region !== null && !vertical) {
        const width = rect.width * cue.region.width / 100;
        if (width <= 0 || cue.region.lines <= 0) continue;
        let entries = regions.get(cue.region);
        if (entries === undefined) {
          entries = [];
          regions.set(cue.region, entries);
        }
        const { align } = cueInline(cue, width, rtl);
        for (const line of wrap(style, width, Math.ceil(rect.height / lineHeight), shaper, font)) entries.push({ line, align });
        continue;
      }
      const inlineExtent = vertical ? rect.height : rect.width;
      const blockExtent = vertical ? rect.width : rect.height;
      const { left, width, align } = cueInline(cue, inlineExtent, rtl);
      if (width < 1) continue;
      const runs = wrap(style, width, Math.ceil(blockExtent / lineHeight), shaper, font);
      const blockHeight = runs.length * lineHeight;
      const autoEdge = autoLines.get(cue.vertical) ?? blockExtent - lineHeight * 0.5;
      const rawLine = cue.line === "auto" ? autoEdge - blockHeight : cue.snapToLines
        ? cue.line < 0 ? blockExtent + (cue.line + 1) * lineHeight - blockHeight : cue.line * lineHeight
        : cue.line / 100 * blockExtent - (cue.lineAlign === "center" ? 0.5 : Number(cue.lineAlign === "end")) * blockHeight;
      const top = Math.max(0, Math.min(blockExtent - blockHeight, rawLine));
      if (cue.line === "auto") autoLines.set(cue.vertical, top);
      runs.forEach((run, index) => {
        const inline = left + (width - run.advance) * align;
        const block = top + index * lineHeight;
        if (vertical) {
          const column = cue.vertical === "rl" ? blockExtent - block - lineHeight : block;
          paintCueLine(run, rect.x + column, rect.y + inline, lineHeight, commands, true);
        } else paintCueLine(run, rect.x + inline, rect.y + block, lineHeight, commands);
      });
    }
    for (const [region, entries] of regions) {
      const width = rect.width * region.width / 100;
      const height = Math.min(rect.height, region.lines * lineHeight);
      const x = rect.x + (rect.width * region.viewportAnchorX - width * region.regionAnchorX) / 100;
      const y = rect.y + (rect.height * region.viewportAnchorY - height * region.regionAnchorY) / 100;
      commands.push({ op: "push-clip", rect: { x: px(x), y: px(y), width: px(width), height: px(height) } });
      const shown = region.scroll === "up" ? entries.slice(-region.lines) : entries.slice(0, region.lines);
      const top = y + (region.scroll === "up" ? Math.max(0, height - shown.length * lineHeight) : 0);
      shown.forEach(({ line, align }, index) => paintCueLine(line, x + (width - line.advance) * align, top + index * lineHeight, lineHeight, commands));
      commands.push({ op: "pop-clip" });
    }
    commands.push({ op: "pop-clip" });
    return commands;
  };
}
