/**
 * RFC 0006 evidence: `@font-face` end-to-end — a `data:`-embedded font inside
 * a real document reaches the registry under the page's scope, `font-family`
 * resolves it, and the DisplayList carries ITS (faceIndex, glyphId) — the
 * compiled fixture's `a` is glyph 1 on the registered face slot.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { compileTrueType } from "@browser-engine/font";

import { FineSession } from "./fine.js";
import { runScriptsOnSessionReal } from "./event-loop.js";
import { pipelineFontRegistry, pipelineShaperFor } from "./fonts.js";
import { renderUrlToPng } from "./render.js";
import { px, type PaintCmd } from "@browser-engine/ir";

function dataFont(family: string, coverage: number[] = [0x61], advance = 900, ascent = 800): string {
  const bytes = compileTrueType({
    unitsPerEm: 1000,
    ascent,
    descent: -200,
    glyphs: [
      { contours: [], advanceWidth: 300 }, // 0
      { contours: [], advanceWidth: advance },
    ],
    cmap: new Map(coverage.map((codePoint) => [codePoint, 1])),
    names: { family },
  });
  return `data:font/ttf;base64,${Buffer.from(bytes).toString("base64")}`;
}

void test("document fonts readiness waits for CSS fonts, layout and later load cycles", { timeout: 5000 }, async () => {
  const deferred = <T>() => {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((done) => { resolve = done; });
    return { promise, resolve };
  };
  const first = deferred<Uint8Array>();
  const second = deferred<Uint8Array>();
  const started = deferred<void>();
  const laterStarted = deferred<void>();
  const requested: string[] = [];
  const session = new FineSession(`
    <!doctype html><style>
      @font-face { font-family: ReadyFirst; src: url(/initial.ttf) }
      @font-face { font-family: ReadyLater; src: url(/missing.ttf), url(/later.ttf) }
      @font-face { font-family: Unused; src: url(/unused.ttf) }
      span { font-family: ReadyFirst; font-size: 20px }
    </style><span id="probe">aa</span>`, "https://font-ready.test/", {
    fontScope: {},
    webFontOptions: { fetchBytes: (url) => {
      const path = new URL(url).pathname;
      requested.push(path);
      if (path === "/initial.ttf") {
        started.resolve();
        return first.promise;
      }
      if (path === "/later.ttf") {
        laterStarted.resolve();
        return second.promise;
      }
      return Promise.resolve(undefined);
    } },
  });
  const run = await runScriptsOnSessionReal(session, [`
    const fonts = document.fonts;
    const initial = fonts.ready;
    window.progress = [initial instanceof Promise, initial === fonts.ready, document.readyState];
    window.finished = initial.then(async set => {
      const probe = document.getElementById("probe");
      progress.push(set === fonts, fonts.status, probe.getBoundingClientRect().width);
      probe.style.fontFamily = "ReadyLater, ReadyFirst";
      const later = fonts.ready;
      progress.push(later !== initial, later === fonts.ready, fonts.status);
      await later;
      progress.push(fonts.status, probe.getBoundingClientRect().width, later === fonts.ready);
      return JSON.stringify(progress);
    });
  `], undefined, { keepAlive: true });
  try {
    assert.equal(run.error, null);
    const finished = run.sandbox?.["finished"] as Promise<string>;
    await Promise.race([started.promise, finished]);
    assert.deepEqual(Array.from(run.sandbox?.["progress"] as unknown[]), [true, true, "loading"]);
    first.resolve(Buffer.from(dataFont("Initial").split(",")[1]!, "base64"));
    await Promise.race([laterStarted.promise, finished]);
    assert.deepEqual(Array.from(run.sandbox?.["progress"] as unknown[]),
      [true, true, "loading", true, "loaded", 36, true, true, "loading"]);
    second.resolve(Buffer.from(dataFont("Later", [0x61], 600).split(",")[1]!, "base64"));
    assert.deepEqual(JSON.parse(await finished),
      [true, true, "loading", true, "loaded", 36, true, true, "loading", "loaded", 24, true]);
    assert.deepEqual(requested, ["/initial.ttf", "/missing.ttf", "/later.ttf"]);
  } finally {
    run.disposeWorkers?.();
  }
});

void test("explicit CSS font loading selects Unicode ranges and shares face identity", { timeout: 5000 }, async () => {
  let releaseFont!: (data: Uint8Array) => void;
  const response = new Promise<Uint8Array>((resolve) => { releaseFont = resolve; });
  let reportRequest!: () => void;
  const requested = new Promise<void>((resolve) => { reportRequest = resolve; });
  const paths: string[] = [];
  const session = new FineSession(`<!doctype html><style>
    @font-face { font-family: Selected; src: url(/a.ttf); unicode-range: U+61; font-display: optional }
    @font-face { font-family: Selected; src: url(/b.ttf); unicode-range: U+62 }
    @font-face { font-family: Selected; src: url(/bold.ttf); font-weight: 700 }
    @font-face { font-family: Broken; src: url(/bad.ttf) }
    </style><canvas></canvas>`, "https://explicit-font.test/", {
    fontScope: {},
    webFontOptions: { displayTimeline: true, fetchBytes: (url) => {
      const path = new URL(url).pathname;
      paths.push(path);
      if (path !== "/a.ttf") return Promise.resolve(undefined);
      reportRequest();
      return response;
    } },
  });
  const run = await runScriptsOnSessionReal(session, [`
    const fonts = document.fonts;
    const face = fonts.values().next().value;
    const before = face.family === "Selected" && face.status === "unloaded" &&
      !fonts.check("20px Selected", "a") && fonts.check("20px Selected", "c");
    window.probe = (async () => {
      const pending = fonts.load("20px Selected", "a");
      await Promise.resolve();
      const loading = face.status === "loading" && fonts.status === "loading";
      const [result, repeated] = await Promise.all([pending, fonts.load("20px Selected", "a")]);
      const ctx = document.querySelector("canvas").getContext("2d");
      ctx.font = "20px Selected";
      let invalid;
      try { await fonts.load("16px initial"); } catch (error) { invalid = error.name; }
      let failed;
      try { await fonts.load("16px Broken"); } catch (error) { failed = error.name; }
      return JSON.stringify([before, loading, result instanceof Array, result.length,
        result[0] === face, repeated[0] === face, await face.loaded === face,
        fonts.check("20px Selected", "a"), !fonts.check("16px Broken"), invalid, failed,
        (await fonts.load('12px ""')).length, ctx.measureText("a").width]);
    })();`], undefined, { keepAlive: true });
  try {
    assert.equal(run.error, null);
    const probe = run.sandbox?.["probe"] as Promise<string>;
    await Promise.race([requested, probe]);
    releaseFont(Buffer.from(dataFont("Selected").split(",")[1]!, "base64"));
    assert.deepEqual(JSON.parse(await probe), [true, true, true, 1, true, true, true,
      true, true, "SyntaxError", "NetworkError", 0, 18]);
    assert.deepEqual(paths, ["/a.ttf", "/bad.ttf"]);
  } finally {
    run.disposeWorkers?.();
  }
});

void test("loading a script-created font is independent of adding it to the document font set", async () => {
  const session = new FineSession("<!doctype html><canvas></canvas>", "https://scripted-font.test/", { fontScope: {} });
  const source = dataFont("Scripted").split(",")[1]!;
  const run = await runScriptsOnSessionReal(session, [`
    const bytes = Uint8Array.from(atob(${JSON.stringify(source)}), c => c.charCodeAt(0));
    const face = new FontFace("Scripted", bytes);
    bytes.fill(0);
    window.done = (async () => {
      const ready = await face.loaded;
      const fonts = document.fonts;
      const ctx = document.querySelector("canvas").getContext("2d");
      ctx.font = "20px Scripted";
      const before = ctx.measureText("a").width;
      const disconnected = !fonts.has(face) && ready === face;
      fonts.add(face);
      const selected = await fonts.load("20px Scripted", "a");
      const linked = selected[0] === face && fonts.has(face) && fonts.size === 1;
      const active = ctx.measureText("a").width;
      const removed = fonts.delete(face) && fonts.size === 0;
      return JSON.stringify([disconnected, linked, active, removed, ctx.measureText("a").width === before]);
    })();`], undefined, { keepAlive: true });
  try {
    assert.equal(run.error, null);
    assert.deepEqual(JSON.parse(await (run.sandbox?.["done"] as Promise<string>)), [true, true, 18, true, true]);
  } finally {
    run.disposeWorkers?.();
  }
});

/** Collect every text command's (faceIndex, glyphId) pairs from a list. */
function textGlyphs(list: { commands: readonly { op: string; glyphs?: readonly { glyphId: number; faceIndex?: number }[] }[] }) {
  const out: { glyphId: number; faceIndex: number }[] = [];
  for (const cmd of list.commands) {
    if (cmd.op !== "text") continue;
    for (const g of cmd.glyphs ?? []) {
      out.push({ glyphId: g.glyphId, faceIndex: g.faceIndex ?? -1 });
    }
  }
  return out;
}

void test("@font-face data: URL registers and resolves inside the page scope", () => {
  const url = "fine://webfont-page";
  const session = new FineSession(
    `<style>
       @font-face { font-family: "WebA"; src: url("${dataFont("WebA Real")}") }
       p { font-family: "WebA" }
     </style><p>a</p>`,
    url,
  );
  const list = session.render();
  const glyphs = textGlyphs(list);
  assert.ok(glyphs.length > 0, "text emitted");

  const webIdx = pipelineFontRegistry.resolve(["weba"], { weight: 400 }, url)[0]!;
  assert.ok(webIdx >= 0);
  assert.ok(
    glyphs.some((g) => g.faceIndex === webIdx && g.glyphId === 1),
    `the 'a' glyph is the WEB font's gid 1 on face ${webIdx}, not a system face`,
  );
  const face = pipelineFontRegistry.faces[webIdx]!;
  // The registered face carries the COMPILED table — 900-unit advance for 'a'.
  assert.equal(face.metricsOf(1).advanceWidth, 900);
});

void test("a @font-face family does not leak into another page's scope", () => {
  const urlA = "fine://page-a";
  const urlB = "fine://page-b";
  new FineSession(
    `<style>@font-face { font-family: "OnlyA"; src: url("${dataFont("OnlyA")}") }</style><p>x</p>`,
    urlA,
  ).render();
  const sessionB = new FineSession(`<p style="font-family: OnlyA">a</p>`, urlB);
  const glyphs = textGlyphs(sessionB.render());
  const leaked = glyphs.some(
    (g) => g.faceIndex === pipelineFontRegistry.resolve(["onlya"], {}, urlA)[0],
  );
  assert.equal(leaked, false, "page B's identical font-family cannot see page A's webfont");
});

void test("unicode-range restricts shaping and combines same-style rules in source order", () => {
  const url = "fine://unicode-range";
  const full = dataFont("Range Base", [0x20, 0x61, 0x62, 0x35c, 0x6c34]);
  const partition = dataFont("Range Partition", [0x20, 0x61, 0x62, 0x6c34], 600, 660);
  const session = new FineSession(`<style>
    @font-face { font-family: Partitioned; src: url("${full}") }
    @font-face { font-family: Partitioned; src: url("${partition}"); unicode-range: U+61, U+35C, U+6C?? }
    @font-face { font-family: Partitioned; src: url("${partition}"); font-weight: 700; unicode-range: U+62 }
    p { font-family: Partitioned; font-size: 20px }
    </style><p>ba水a͜a</p>`, url);
  const list = session.render();
  const [restricted, base] = pipelineFontRegistry.resolve(["partitioned"], { weight: 400 }, url);
  assert.notEqual(restricted, base);
  assert.deepEqual(textGlyphs(list).map((g) => g.faceIndex), [base, restricted, restricted, base, base, restricted]);
  assert.equal(pipelineFontRegistry.faces[restricted!]?.glyphIdForCodePoint(0x62), 0);
  assert.equal(pipelineFontRegistry.faces[restricted!]?.glyphIdForCodePoint(0x35c), 0);
  const bold = pipelineFontRegistry.resolve(["partitioned"], { weight: 700 }, url)[0]!;
  assert.notEqual(bold, restricted);
  assert.equal(pipelineFontRegistry.faces[bold]?.glyphIdForCodePoint(0x62), 1);
  assert.equal(pipelineFontRegistry.faces[bold]?.glyphIdForCodePoint(0x61), 0);
  const shaper = pipelineShaperFor(url);
  const font = { fontSize: px(20), css: { family: "Partitioned" } };
  assert.equal(shaper.fontMetrics?.(font)?.ascentEm, 0.8);
  assert.deepEqual(shaper.shapeLine("ba水", { ...font, direction: "rtl" }).glyphs.map((g) => [g.faceIndex, g.cluster]),
    [[restricted, 2], [restricted, 1], [base, 0]]);
  assert.deepEqual(shaper.shapeLine("ba水", { ...font, vertical: "standard" }).glyphs.map((g) => g.faceIndex),
    [base, restricted, restricted]);
});

void test("URL rendering fetches only the demanded webfont ranges, walking source and cmap fallbacks", async () => {
  const url = "https://font-range.test/watch.html";
  const encoder = new TextEncoder();
  const fontBytes = (name: string, coverage: number[]): Uint8Array =>
    Buffer.from(dataFont(name, coverage).split(",")[1]!, "base64");
  const resources = new Map([
    ["/watch.html", encoder.encode(`<!doctype html><link rel="stylesheet" href="/style/subsets.css">
      <p class="probe">ba</p><script type="text/plain">Z</script><div style="display:none" class="probe">Z</div><p>Z</p>`)],
    ["/style/subsets.css", encoder.encode(`
      @font-face{font-family:Probe;src:url(fonts/latin.ttf);unicode-range:U+61-62}
      @font-face{font-family:Probe;src:url(fonts/missing.ttf),url(fonts/top.ttf);unicode-range:U+61-62}
      @font-face{font-family:Probe;src:url(fonts/unused.ttf);unicode-range:U+5A}
      @font-face{font-family:NeverApplied;src:url(fonts/other.ttf);unicode-range:U+61-62}
      .probe{font-family:Probe,monospace}`)],
    ["/style/fonts/top.ttf", fontBytes("Top Range", [0x61])],
    ["/style/fonts/latin.ttf", fontBytes("Lower Range", [0x61, 0x62])],
  ]);
  const requests: string[] = [];
  const result = await renderUrlToPng(url, (address) => {
    const pathname = new URL(address).pathname;
    requests.push(pathname);
    return Promise.resolve(resources.get(pathname));
  });
  assert.ok(result.png.length > 0);
  assert.deepEqual(requests, ["/watch.html", "/style/subsets.css", "/style/fonts/missing.ttf",
    "/style/fonts/top.ttf", "/style/fonts/latin.ttf"]);
});

void test("src: local() resolves a registered family without fetch", () => {
  const url = "fine://local-page";
  const builtinName = "browser-engine-builtin";
  const session = new FineSession(
    `<style>
       @font-face { font-family: "Alias"; src: local("${builtinName}") }
       p { font-family: "Alias" }
     </style><p>a</p>`,
    url,
  );
  const glyphs = textGlyphs(session.render());
  const aliasIdx = pipelineFontRegistry.resolve(["alias"], {}, url)[0]!;
  const builtinIdx = pipelineFontRegistry.findLocal(builtinName);
  assert.ok(glyphs.some((g) => g.faceIndex === aliasIdx));
  assert.equal(
    pipelineFontRegistry.faces[aliasIdx],
    pipelineFontRegistry.faces[builtinIdx],
    "local() re-registers the SAME FontFace object under the declared name",
  );
});

/** The `synthesizeBold` flag each text command carries (undefined = allowed). */
function synthFlags(list: { commands: readonly { op: string; synthesizeBold?: boolean }[] }): (boolean | undefined)[] {
  return list.commands.filter((c) => c.op === "text").map((c) => c.synthesizeBold);
}

void test("font-synthesis:none puts synthesizeBold:false on the text command", () => {
  const url = "fine://synth-page";
  const session = new FineSession(
    `<style>
       .no { font-weight: 700; font-synthesis: none }
       .yes { font-weight: 700 }
     </style><p class="no">a</p><p class="yes">b</p>`,
    url,
  );
  const flags = synthFlags(session.render());
  assert.ok(flags.includes(false), "font-synthesis:none suppresses fake bold on the command");
  assert.ok(
    flags.some((f) => f === undefined),
    "default synthesis leaves the flag unset (synthesis allowed)",
  );
});

void test("synthetic caps paint at a shared baseline and respect shorthand, inheritance and pseudos", () => {
  const url = "fine://small-caps";
  const session = new FineSession(`<style>
    @font-face { font-family: ShapeFixture; src: local(browser-engine-builtin) }
    p { font-family: ShapeFixture; font-size: 40px; font-variant-caps: small-caps }
    .normal { font-synthesis: none; color: red }
    .enabled { font-synthesis: none; font-synthesis-small-caps: auto; color: blue }
    .letter { color: green }
    .letter::first-letter { font-synthesis-small-caps: none }
    .line { color: purple; font-variant-caps: normal }
    .line::first-line { font-variant-caps: small-caps }
    </style><p class="normal"><span>aA</span></p><p class="enabled">aA</p>
    <p class="letter">abC</p><p class="line">aA<br>aa</p>`, url);
  const commands = session.render().commands.filter((command): command is Extract<PaintCmd, { op: "text" }> =>
    command.op === "text" && command.glyphs.length !== 0);
  const sizes = (r: number, g: number, b: number): number[] => commands
    .filter((command) => command.fill.r === r && command.fill.g === g && command.fill.b === b)
    .flatMap((command) => command.glyphs.map(() => Number(command.fontSize)));
  assert.deepEqual(sizes(255, 0, 0), [40, 40]);
  assert.deepEqual(sizes(0, 0, 255), [28, 40]);
  assert.deepEqual(sizes(0, 128, 0), [40, 28, 40]);
  assert.deepEqual(sizes(128, 0, 128), [28, 40, 40, 40]);
  const blue = commands.filter((command) => command.fill.b === 255);
  assert.equal(blue[0]!.glyphs[0]!.glyphId, blue[1]!.glyphs[0]!.glyphId);
  const baselines = blue.map((command) => command.at.y + command.glyphs[0]!.offset.y +
    (command.ascentEm ?? 0) * command.fontSize);
  assert.ok(Math.abs(baselines[0]! - baselines[1]!) < 0.00001);
});

void test("alternating shaping plans keep scripts and directions separate", () => {
  const scope = {};
  const shaper = pipelineShaperFor(scope);
  const font = { fontSize: px(16), css: Object.freeze({ family: "sans-serif" }) };
  const latin = { ...font, script: "Latn", direction: "ltr" as const };
  const common = { ...font, script: "Zyyy", direction: "ltr" as const };
  const rtl = { ...font, script: "Latn", direction: "rtl" as const };
  const first = shaper.shapeLine("abcd", latin);
  const second = shaper.shapeLine("1234", common);
  assert.deepEqual(shaper.shapeLine("abcd", latin), first);
  assert.deepEqual(shaper.shapeLine("1234", common), second);
  assert.deepEqual(shaper.shapeLine("abcd", rtl).glyphs.map(g => g.cluster), [3, 2, 1, 0]);
  assert.deepEqual(shaper.shapeLine("abcd", latin), first);
  assert.deepEqual(shaper.shapeLine("1234", common), second);
});
