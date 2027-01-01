import assert from "node:assert/strict";
import test from "node:test";

import {
  applyAnimationRange,
  parseAnimationTimeline,
  scrollTimelineProgress,
  timelineProgress,
  viewTimelineProgress,
} from "./scroll-timeline.js";

void test("animation-timeline parses scroll(), view(), and names", () => {
  assert.deepEqual(parseAnimationTimeline("auto"), { kind: "auto" });
  assert.deepEqual(parseAnimationTimeline("none"), { kind: "none" });
  assert.deepEqual(parseAnimationTimeline("scroll()"), {
    kind: "scroll",
    source: "nearest",
    axis: "block",
  });
  assert.deepEqual(parseAnimationTimeline("scroll(root inline)"), {
    kind: "scroll",
    source: "root",
    axis: "inline",
  });
  assert.deepEqual(parseAnimationTimeline("view(x 10px 20px)"), {
    kind: "view",
    axis: "x",
    insetStart: 10,
    insetEnd: 20,
  });
  assert.deepEqual(parseAnimationTimeline("--gallery"), { kind: "name", name: "--gallery" });
});

void test("scroll() progress follows the overflow and a zero range is at the end", () => {
  assert.equal(scrollTimelineProgress({ offset: 0, max: 200 }), 0);
  assert.equal(scrollTimelineProgress({ offset: 50, max: 200 }), 0.25);
  assert.equal(scrollTimelineProgress({ offset: 200, max: 200 }), 1);
  assert.equal(scrollTimelineProgress({ offset: 0, max: 0 }), 1, "no overflow is already at 100%");
});

void test("view() progress covers entering and leaving the scrollport", () => {
  // Port is 0..100. A 20px subject just touching the end edge has not entered.
  assert.equal(
    viewTimelineProgress({ subjectStart: 100, subjectEnd: 120, portStart: 0, portEnd: 100 }),
    0,
  );
  // Halfway through the cover range (span = 100 + 20).
  assert.equal(
    viewTimelineProgress({ subjectStart: 40, subjectEnd: 60, portStart: 0, portEnd: 100 }),
    0.5,
  );
  // The subject has left through the start edge.
  assert.equal(
    viewTimelineProgress({ subjectStart: -20, subjectEnd: 0, portStart: 0, portEnd: 100 }),
    1,
  );
});

void test("animation-range slices a timeline and none does not sample", () => {
  assert.equal(applyAnimationRange(0.25, 0.25, 0.75), 0);
  assert.equal(applyAnimationRange(0.5, 0.25, 0.75), 0.5);
  assert.equal(applyAnimationRange(0.75, 0.25, 0.75), 1);
  const scroll = parseAnimationTimeline("scroll(self block)");
  assert.equal(timelineProgress(scroll, { scroll: { offset: 40, max: 80 } }), 0.5);
  assert.equal(timelineProgress(parseAnimationTimeline("none"), { scroll: { offset: 40, max: 80 } }), null);
  assert.equal(timelineProgress(parseAnimationTimeline("auto"), { scroll: { offset: 40, max: 80 } }), null);
});
