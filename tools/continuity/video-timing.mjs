import assert from "node:assert/strict";

export function nativeVideoTiming(events, trace, headless, fragmented) {
  const device = events.find((item) => item.event === "audio-device");
  if (headless) assert.equal(device?.driver, "dummy");
  else assert.ok(device && !["disk", "dummy"].includes(device.driver));
  const sharedWindows = events.filter((item) => item.event === "audio-window" && item.shared && item.frames > 0).length;
  const pcmWindows = events.filter(item => item.event === "audio-window" && item.frames > 0).length;
  assert.ok(pcmWindows > 0);
  const phase = (name) => events.find((item) => item.event === "page" && item.phase === name);
  const start = phase("stall-start");
  const end = phase("stall-end");
  const scroll = phase("scroll");
  const overlayEdit = phase("overlay-edit");
  const pause = phase("pause");
  const seek = phase("seek");
  assert.ok(start && end && scroll && overlayEdit && pause && seek && end.wall - start.wall >= 800, "Expected the full test route to execute");
  const during = events.filter((item) => item.received >= start.wall + 20 && item.received <= end.wall - 20);
  const video = during.filter((item) => item.event === "video-presented");
  const audio = during.filter((item) => item.event === "audio-state");
  assert.ok(video.length >= 12 && audio.length >= 10, "Expected video and audio to advance inside the long task");
  assert.ok(video.at(-1).mediaTime - video[0].mediaTime > 0.6);
  assert.ok(audio.every((item) => item.shortReads === audio[0].shortReads));
  let prefetch;
  if (fragmented) {
    const prefix = "[shia-video-decode] ";
    const handoff = trace.filter((line) => line.startsWith(prefix)).map((line) => JSON.parse(line.slice(prefix.length)))
      .find((entry) => entry.prefetch === true);
    assert.ok(handoff && handoff.start > 1.9 && handoff.start < 2.2, "Expected the second frame ring to be prepared early");
    prefetch = handoff.start;
    assert.ok(video[0].mediaTime < handoff.start && video.at(-1).mediaTime > handoff.start + 0.2,
      "Expected a segment transition inside the long task");
  }
  const stamps = video.map((item) => Number(item.sdlTicksNS) / 1e6);
  const gaps = stamps.slice(1).map((time, i) => time - stamps[i]).sort((a, b) => a - b);
  const p95 = gaps[Math.ceil(gaps.length * 0.95) - 1];
  assert.ok(p95 <= 62.5, `SDL submission p95 ${p95} ms`);
  assert.ok(gaps.at(-1) <= 100, `SDL submission gap ${gaps.at(-1)} ms`);
  const confirmed = new Set(events.filter((item) => item.event === "presented").map((item) => item.token));
  const scenes = events.filter((item) => item.event === "video-scene" && confirmed.has(item.token));
  assert.ok(scenes.some((item) => item.received >= scroll.wall && item.received < pause.wall
    && item.rect[1] < scenes[0].rect[1] - 40 && item.reusedFrame === true));
  const patches = scenes.filter((item) => item.overlayRects > 0 && confirmed.has(item.baseToken));
  assert.ok(patches.some((item) => item.received >= overlayEdit.wall && item.received < pause.wall
    && item.overlayBytes < item.width * item.height * 4), "Expected the active native window to acknowledge an overlay patch");
  assert.ok(events.filter((item) => item.event === "video-presented"
    && item.received > scroll.wall + 100 && item.received < pause.wall).length >= 12);
  assert.ok(!events.some((item) => item.event === "video-presented" && item.received > pause.wall + 300 && item.received < seek.wall - 20));
  const recovered = events.filter((item) => item.event === "video-presented" && item.received > seek.wall + 100);
  assert.ok(recovered.length >= 12 && recovered.every((item) => item.revision !== video[0].revision && item.mediaTime >= 7.2));
  assert.ok(events.some((item) => item.event === "audio-state" && item.received > seek.wall + 100 && item.mediaTime >= 7.2));
  return { headless, pcmWindows, audioDriver: device.driver, fragmented, stallMs: end.wall - start.wall, videoFramesInStall: video.length, audioSnapshotsInStall: audio.length,
    prefetch, mediaStart: video[0].mediaTime, mediaEnd: video.at(-1).mediaTime,
    videoSubmissionP95Ms: p95, videoSubmissionMaxMs: gaps.at(-1), audioShortReadsDuringStall: 0,
    mappedVideoScenes: scenes.filter(item => item.mapped === true).length,
    videoFramesAfterSeek: recovered.length, videoFrames: events.filter(item => item.event === "video-presented").length, sharedWindows, overlayPatches: patches.length,
    overlayBytes: scenes.reduce((total, item) => total + item.overlayBytes, 0),
    fullOverlayBytes: scenes.reduce((total, item) => total + item.width * item.height * 4, 0) };
}
