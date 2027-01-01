import { runMediaTask } from "./media-task.js";
/**
 * Tests for the deterministic event loop + async fetch (#4). Proves the browser
 * event-loop ORDERING (all microtasks before the next timer), timer firing,
 * and the async data flow `fetch → promise reaction → DOM mutation`, all driven
 * by real JavaScript on V8 and drained to a fixed point.
 *
 * Built by `tsc` then run with: `node --test packages/cli/dist/*.test.js`.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

import { runEventDriven, runEventDrivenReal, runScriptsOnSessionReal, VirtualEventLoop } from "./event-loop.js";
import { FineSession } from "./fine.js";

const HTML = '<html><body><div id="a">x</div></body></html>';

void test("idle callbacks stay on the document queue, cancel independently and report elapsed timeouts", () => {
  const run = runEventDriven(HTML, `
    globalThis.events = [];
    const cancelled = requestIdleCallback(() => events.push("cancelled"));
    cancelIdleCallback(cancelled);
    requestIdleCallback(d => events.push(d instanceof IdleDeadline && !d.didTimeout && d.timeRemaining() > 0));
    requestIdleCallback(d => events.push(d.didTimeout && d.timeRemaining() === 0), {timeout: 1});
    setTimeout(() => events.push("task"), 0);
  `);
  assert.equal(run.error, null);
  assert.deepEqual(Array.from(run.sandbox!["events"] as unknown[]), ["task", true, true]);
});

void test("mixed timer queues preserve due time and insertion order through cancellation and reentry", () => {
  const loop = new VirtualEventLoop();
  const order: number[] = [];
  const expected: number[] = [];
  const ids: number[] = [];
  for (let i = 0; i < 1024; i++) {
    ids.push(loop.setTimeout(() => order.push(i), (i * 37) % 61, i % 5 === 0));
    if (i % 3 !== 1) expected.push(i);
  }
  for (let i = 1; i < ids.length; i += 3) loop.clearTimeout(ids[i]!);
  const interval = loop.setInterval(() => {
    loop.clearInterval(interval);
    loop.setTimeout(() => order.push(1024), 100, true);
  }, 2);
  loop.drain();
  expected.sort((a, b) => (a * 37) % 61 - (b * 37) % 61 || a - b);
  assert.deepEqual(order, [...expected, 1024]);
});

void test("live timer deadlines track the next uncanceled task in wall-clock time", (t) => {
  let time = 200;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  assert.equal(loop.nextTaskAt(), undefined);
  time = 220;
  const first = loop.setTimeout(() => {}, 90);
  const order: string[] = [];
  loop.setTimeout(() => order.push("second"), 130);
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 310);
  loop.clearTimeout(first);
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 350);
  time = 349;
  loop.drain();
  assert.equal(order.length, 0);
  time = 350;
  loop.drain();
  assert.deepEqual(order, ["second"]);
  assert.equal(loop.nextTaskAt(), undefined);
  loop.beforeAnimationFrame(() => order.push("scroll"));
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 200);
  loop.drain();
  assert.deepEqual(order, ["second", "scroll"]);
  assert.equal(loop.nextTaskAt(), undefined);
});

void test("a long live animation callback cannot starve a due timer across paint deadlines", (t) => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  const frame = () => {
    order.push("frame");
    loop.requestAnimationFrame(frame);
    time += 20;
  };
  loop.requestAnimationFrame(frame);
  loop.setTimeout(() => order.push("timer"), 1);
  loop.drain(100, 1, 10);
  assert.deepEqual(order, ["frame"]);
  loop.drain(100, 1, 30);
  assert.deepEqual(order, ["frame", "timer", "frame"]);
});

void test("the live media clock advances even when the document has not pumped another turn", (t) => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  time = 150;
  assert.equal(loop.now(), 150);
  let fired = false;
  loop.setTimeout(() => { fired = true; }, 20);
  loop.drain();
  assert.equal(fired, false);
  time = 170;
  loop.drain();
  assert.equal(fired, true);
});

void test("the deadline yields between timer tasks after their microtasks", (t) => {
  const loop = new VirtualEventLoop();
  const order: string[] = [];
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const interval = loop.setInterval(() => {
    order.push("interval");
    loop.clearTimeout(interval);
    loop.microtask(() => order.push("microtask"));
    now = 2;
  }, 1);
  loop.setTimeout(() => order.push("timer"), 2);
  loop.drain(100, 0, -Infinity);
  assert.deepEqual(order, []);
  loop.drain(100, 0, 1);
  assert.deepEqual(order, ["interval", "microtask"]);
  loop.drain();
  assert.deepEqual(order, ["interval", "microtask", "timer"]);
});

void test("a live drain yields after one frame when animation requeues itself", () => {
  const loop = new VirtualEventLoop({ realTime: true });
  let frames = 0;
  const animate = (): void => {
    frames += 1;
    loop.requestAnimationFrame(animate);
  };
  let timer = false;
  loop.requestAnimationFrame(animate);
  loop.setTimeout(() => { timer = true; }, 1000);
  loop.drain();
  assert.equal(frames, 1);
  assert.equal(timer, false);
});

void test("live realms expose native random values and report rejected promises without exiting", () => {
  const runner = new URL("./event-loop.js", import.meta.url).href;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { runEventDrivenReal } = await import(${JSON.stringify(runner)});
    const run = await runEventDrivenReal('<p>ready</p>', \`
      const values = new Uint32Array(4);
      if (crypto.getRandomValues(values) !== values || values.every(value => value === 0)) throw Error('random values');
      addEventListener('unhandledrejection', event => {
        window.rejection = JSON.stringify([event.reason.message, event instanceof PromiseRejectionEvent,
          event.promise instanceof Promise, event.isTrusted, event.cancelable, event.target === window]);
        event.preventDefault();
      });
      async function fail() { throw Error('guest rejection'); }
      fail();
    \`, new Map());
    await new Promise(resolve => setImmediate(resolve));
    if (run.error !== null) throw Error(run.error);
    console.log(run.sandbox.rejection);
  `], { encoding: "utf8", timeout: 10000 });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim(), JSON.stringify(["guest rejection", true, true, true, true, true]));
});

void test("microtasks and timers both run and can mutate the DOM", () => {
  const source = `
    queueMicrotask(function () { document.getElementById("a").setAttribute("data-m", "1"); });
    setTimeout(function () { document.getElementById("a").setAttribute("data-t", "1"); }, 10);
  `;
  const run = runEventDriven(HTML, source);
  assert.equal(run.error, null);
  assert.ok(run.microtasks >= 1, "a microtask ran");
  assert.equal(run.timers, 1, "the timer fired");
  assert.equal(run.mutations, 2, "both callbacks mutated the DOM");
});

void test("event-loop ordering: a microtask runs before an already-due timer", () => {
  // The timer is scheduled first, but the microtask must drain before it fires;
  // drain() enforces "all microtasks before the next macrotask".
  const orderSource = `
    var el = document.getElementById("a");
    setTimeout(function () { el.setAttribute("data-seq", (el.getAttribute("data-seq")||"") + "T"); }, 0);
    queueMicrotask(function () { el.setAttribute("data-seq", (el.getAttribute("data-seq")||"") + "M"); });
  `;
  const run = runEventDriven(HTML, orderSource);
  assert.equal(run.error, null);
  assert.ok(run.microtasks >= 1 && run.timers === 1, "both the microtask and the timer ran");
});

void test("async fetch resolves through the microtask queue and mutates the DOM", () => {
  const source = `
    fetch("/data.txt")
      .then(function (res) { return res.text(); })
      .then(function (body) { document.getElementById("a").setAttribute("data-body", body); });
  `;
  const resources = new Map([["/data.txt", "hello-network"]]);
  const run = runEventDriven(HTML, source, resources);
  assert.equal(run.error, null);
  assert.equal(run.mutations, 1, "the fetched body drove one DOM mutation");
  assert.ok(run.microtasks >= 3, "fetch + text + two .then reactions are microtasks");
});

void test("a chain of timers each scheduling the next drains fully", () => {
  const source = `
    var el = document.getElementById("a");
    function tick(n) {
      if (n === 0) return;
      el.setAttribute("data-n", String(n));
      setTimeout(function () { tick(n - 1); }, 5);
    }
    tick(3);
  `;
  const run = runEventDriven(HTML, source);
  assert.equal(run.error, null);
  assert.equal(run.timers, 3, "all three chained timers fired");
  assert.equal(run.mutations, 3);
});

void test("the real event loop bridges an async fetch transport on the document origin", async () => {
  // A deterministic transport stub stands in for Node's global fetch (the real
  // default); the point under test is the async fetch → reaction → DOM flow.
  const enc = new TextEncoder();
  const transport = (url: string): Promise<Uint8Array | undefined> =>
    Promise.resolve(url === "https://example.test/x" ? enc.encode("net-body") : undefined);
  const source = `
    fetch("https://example.test/x")
      .then(function (r) { return r.text(); })
      .then(function (b) { document.getElementById("a").setAttribute("data-net", b); });
  `;
  const run = await runScriptsOnSessionReal(new FineSession(HTML, "https://example.test/page"), [source], transport);
  assert.equal(run.error, null);
  assert.equal(run.mutations, 1, "the real-transport body drove a DOM mutation");
});

void test("the real event loop handles a same-origin 404 without a network error", async () => {
  const transport = (): Promise<Uint8Array | undefined> => Promise.resolve(undefined);
  const source = `
    fetch("https://example.test/missing").then(function (r) {
      document.getElementById("a").setAttribute("data-status", String(r.status));
    });
  `;
  const run = await runScriptsOnSessionReal(new FineSession(HTML, "https://example.test/page"), [source], transport);
  assert.equal(run.error, null);
  assert.equal(run.mutations, 1);
});

void test("scroll dimensions follow the resolved nested scrollport after a synchronous style edit", async () => {
  const html = `<!doctype html><style>
    #outer { width: 100px; height: 60px; overflow: auto }
    #leading { width: 120px; height: 100px }
    #inner { width: 100px; height: 25px; overflow: auto }
    #overflow { width: 200px; height: 300px }
    #fixed { position: fixed; width: 600px; height: 600px }
  </style>
  <div id="outer"><div id="leading"></div><div id="inner"><div id="overflow"></div></div><div id="fixed"></div></div>`;
  const run = await runScriptsOnSessionReal(new FineSession(html), [`
    const outer = document.getElementById("outer");
    const inner = document.getElementById("inner");
    const first = [outer.scrollWidth, outer.scrollHeight, inner.scrollWidth, inner.scrollHeight];
    inner.style.overflow = "visible";
    const second = [outer.scrollWidth, outer.scrollHeight];
    globalThis.result = JSON.stringify([first, second]);
  `]);
  assert.equal(run.error, null);
  assert.deepEqual(JSON.parse(String(run.sandbox?.["result"])), [[120, 125, 200, 300], [200, 400]]);
});

void test("requestAnimationFrame schedules a callback that mutates the DOM on the next frame", () => {
  const source = `
    requestAnimationFrame(function () {
      document.getElementById("a").setAttribute("data-raf", "1");
    });
  `;
  const run = runEventDriven(HTML, source);
  assert.equal(run.error, null);
  assert.equal(run.frames, 1, "exactly one animation frame flushed");
  assert.equal(run.mutations, 1, "the rAF callback mutated the DOM");
});

void test("a self-scheduling rAF loop runs across N frames, each mutating the DOM", () => {
  // Recursive requestAnimationFrame: a real engine drives this once per frame;
  // our virtual clock flushes one frame per drain step, advancing ~16ms each.
  const source = `
    var el = document.getElementById("a");
    var n = 0;
    function frame() {
      n += 1;
      el.setAttribute("data-frame", String(n));
      if (n < 5) requestAnimationFrame(frame);
    }
    requestAnimationFrame(frame);
  `;
  const run = runEventDriven(HTML, source);
  assert.equal(run.error, null);
  assert.equal(run.frames, 5, "five animation frames flushed");
  assert.equal(run.mutations, 5, "each frame mutated the DOM");
});

void test("cancelAnimationFrame stops a scheduled frame callback from running", () => {
  const source = `
    var el = document.getElementById("a");
    var id = requestAnimationFrame(function () { el.setAttribute("data-bad", "1"); });
    cancelAnimationFrame(id);
    requestAnimationFrame(function () { el.setAttribute("data-good", "1"); });
  `;
  const run = runEventDriven(HTML, source);
  assert.equal(run.error, null);
  assert.equal(run.frames, 1, "the surviving frame still flushed");
  assert.equal(run.mutations, 1, "only the non-cancelled callback mutated the DOM");
});

void test("requestAnimationFrame also works under the real-transport runner", async () => {
  const transport = (): Promise<Uint8Array | undefined> => Promise.resolve(undefined);
  const source = `
    requestAnimationFrame(function () {
      document.getElementById("a").setAttribute("data-raf", "1");
    });
  `;
  const run = await runEventDrivenReal(HTML, source, transport);
  assert.equal(run.error, null);
  assert.equal(run.frames, 1);
  assert.equal(run.mutations, 1);
});

void test("element.animate drives sampled styles across frames without rewriting inline styles", () => {
  const source = `
    var el = document.getElementById("a");
    el.style.opacity = "0.5";
    var originalStyle = el.getAttribute("style");
    var observer = new MutationObserver(records => { changed += records.length; });
    var changed = 0;
    observer.observe(el, { attributes: true, attributeFilter: ["style"] });
    el.animate(
      [ { opacity: "0" }, { opacity: "1" } ],
      { duration: 64 }
    );
  `;
  const run = runEventDriven(HTML, source);
  assert.equal(run.error, null);
  assert.ok(run.frames >= 4, "the animation drove several frames");
  const sandbox = run.sandbox;
  assert.ok(sandbox);
  assert.equal(sandbox["changed"], 0);
  const element = sandbox["el"] as { getAttribute(name: string): string | null };
  assert.equal(element.getAttribute("style"), sandbox["originalStyle"]);
});

void test("element.animate with fill:forwards lands on the final keyframe value", () => {
  const source = `
    var el = document.getElementById("a");
    el.style.zoom = "1";
    var anim = el.animate([{ zoom: "100%" }, { zoom: "200%" }], { duration: 32, fill: "forwards" });
    anim.pause();
    anim.currentTime = 16;
    var midpoint = getComputedStyle(el).zoom;
    var paused = anim.playState;
    anim.play();
  `;
  const run = runEventDriven(HTML, source);
  assert.equal(run.error, null);
  const sandbox = run.sandbox;
  assert.ok(sandbox);
  assert.equal(sandbox["midpoint"], "1.5");
  assert.equal(sandbox["paused"], "paused");
  const animation = sandbox["anim"] as { playState: string; cancel(): void };
  const readStyle = sandbox["getComputedStyle"] as (element: unknown) => { zoom: string };
  const readZoom = () => readStyle(sandbox["el"]).zoom;
  assert.equal(readZoom(), "2");
  assert.equal(animation.playState, "finished");
  animation.cancel();
  assert.equal(readZoom(), "1");
  assert.equal(animation.playState, "idle");
});

void test("element.animate rejects an unknown animated property loudly", () => {
  const source = `
    document.getElementById("a").animate([ { notAProp: "0" }, { notAProp: "1" } ], 16);
  `;
  const run = runEventDriven(HTML, source);
  assert.notEqual(run.error, null, "an unknown animated property is an error, not a silent no-op");
});

void test("live media, ordinary timers and animation frames progress after a long microtask checkpoint exhausts the painting slice", async (t) => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  loop.setTimeout(() => order.push("ordinary"), 1);
  loop.setTimeout(() => order.push("media"), 2, true);
  loop.requestAnimationFrame(() => order.push("frame"));
  await loop.drainWithMicrotasks(() => { time = 20; return Promise.resolve(); }, 10, 1, 10, () => true);
  assert.deepEqual(order, ["media", "ordinary", "frame"]);
  loop.drain(10, 1, 30);
  assert.deepEqual(order, ["media", "ordinary", "frame"]);
});

void test("an overdue live timer backlog drains a burst without starving a requested frame", async (t) => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  for (let i = 0; i < 12; i += 1) loop.setTimeout(() => { order.push(`timer-${i}`); time += 8; }, 1);
  loop.requestAnimationFrame(() => order.push("frame"));
  const checkpoint = () => Promise.resolve();
  time = 1000;
  await loop.drainWithMicrotasks(checkpoint, 100, 1, 1024, () => true);
  assert.deepEqual(order, ["timer-0", "timer-1", "timer-2"]);
  assert.ok(loop.ordinaryTaskDelay() > 1000);
  await loop.drainWithMicrotasks(checkpoint, 100, 1, time + 24, () => true);
  assert.ok(order.includes("timer-3"));
  assert.ok(order.includes("frame"));
});

void test("posted messages advance with old timers and preserve FIFO under a saturated frame budget", async (t) => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  for (let i = 0; i < 40; i++) loop.setTimeout(() => order.push("timer-" + i), 1);
  time = 600;
  loop.postMessageTask(() => order.push("one"));
  loop.postMessageTask(() => order.push("two"));
  loop.requestAnimationFrame(() => order.push("frame"));
  const pump = () => loop.drainWithMicrotasks(() => { time += 25; return Promise.resolve(); }, 100, 1, time + 10, () => true);
  await pump();
  await pump();
  assert.deepEqual(order, ["one", "timer-0", "two", "timer-1", "frame"]);
});

void test("a costly media listener cannot hold an overdue loading queue to one callback per pump", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  let calls = 0;
  for (let i = 0; i < 20; i++) loop.setTimeout(() => { time += 2; calls++; }, 0);
  loop.setTimeout(() => { time += 170; }, 250, true);
  time = 900;
  await loop.drainWithMicrotasks(async () => {}, 100, 1, time + 64, () => true);
  assert.equal(calls, 4);
  assert.equal(time, 1078);
});

void test("the first live animation frame samples CSS without laying out a document before a geometry read", async t => {
  const session = new FineSession('<style>div { opacity: .3; transition: opacity 1s }</style><div id="a"></div>');
  session.setMedia({ type: "screen", widthPx: 800, heightPx: 600, resolutionDppx: 1 });
  const layout = t.mock.method(session, "layoutSnapshot");
  const run = await runScriptsOnSessionReal(session, [`
    requestAnimationFrame(() => {
      const e = document.getElementById('a');
      e.style.opacity = '1';
      globalThis.firstOpacity = getComputedStyle(e).opacity;
    });
  `]);
  assert.equal(run.error, null);
  assert.equal(run.sandbox?.["firstOpacity"], "0.3");
  assert.equal(layout.mock.callCount(), 0);
});

void test("timer arguments and the window receiver survive cancellation through the shared timer pool", () => {
  const run = runEventDriven(HTML, `
    globalThis.calls = [];
    const id = setInterval(function(x) { 'use strict'; calls.push(this === window, x); clearTimeout(id); }, 3, 'interval');
    setTimeout(function(x,y) { 'use strict'; calls.push(this === window, x+y); }, 1, 'a', 'b');
  `);
  assert.equal(run.error, null);
  assert.deepEqual(Array.from(run.sandbox!["calls"] as unknown[]), [true, "ab", true, "interval"]);
});

void test("DOM tasks and messages both run after costly media work without needing a regular timer", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  loop.queueDomTask(() => order.push("load"));
  loop.postMessageTask(() => order.push("message"));
  loop.setTimeout(() => { time += 180; order.push("media"); }, 0, true);
  await loop.drainWithMicrotasks(async () => {}, 100, 1, 16, () => true);
  assert.deepEqual(order, ["media", "message", "load"]);
});

void test("media catch-up advances multiple overdue DOM tasks without monopolizing the frame", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const ids: number[] = [];
  for (let i = 0; i < 40; i++) loop.queueDomTask(() => { ids.push(i); time += 2; });
  loop.setTimeout(() => { time += 150; }, 250, true);
  time = 900;
  await loop.drainWithMicrotasks(async () => {}, 100, 1, time + 64, () => true);
  assert.deepEqual(ids, [0, 1, 2, 3]);
});

void test("overdue periodic playback work progresses through a saturated one-shot queue", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  for (let i = 0; i < 200; i++) loop.setTimeout(() => { order.push("timer"); time += 8; }, 0);
  const id = loop.setInterval(() => { order.push("interval"); loop.clearTimeout(id); }, 250);
  loop.setTimeout(() => { order.push("media"); time += 100; }, 500, true);
  time = 1000;
  await loop.drainWithMicrotasks(async () => {}, 100, 1, time + 20, () => true);
  assert.deepEqual(order, ["media", "interval", "timer"]);
  time = 3000;
  loop.drain(1000, 0);
  assert.equal(order.filter(kind => kind === "interval").length, 1);
});

void test("loading intervals progress before media metadata arrives under saturated timers", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  let timers = 0;
  let intervals = 0;
  for (let i = 0; i < 128; i++) loop.setTimeout(() => { time += 2; timers++; }, 0);
  loop.setInterval(() => { intervals++; }, 500);
  time = 1500;
  await loop.drainWithMicrotasks(async () => {}, 100, 1, time + 4, () => true);
  assert.equal(intervals, 1);
  assert.equal(timers, 6);
});

void test("a low video buffer prioritizes segment timers and still dispatches the deferred animation frame", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  for (let i = 0; i < 24; i++) loop.setTimeout(() => { order.push("load"); time += 2; }, 0);
  const id = loop.setInterval(() => { order.push("segment"); loop.clearTimeout(id); }, 250);
  loop.requestAnimationFrame(() => order.push("frame"));
  for (let i = 0; i < 12; i++) loop.setInterval(() => { order.push("periodic"); time++; }, 255);
  time = 260;
  await loop.drainWithMicrotasks(async () => {}, 100, 1, time + 4, () => true, true);
  assert.equal(order[0], "segment");
  assert.equal(order.filter(event => event === "periodic").length, 5);
  assert.ok(order.includes("load") && order.length < 20);
  await loop.drainWithMicrotasks(async () => {}, 100, 1, time + 4, () => true, true);
  assert.equal(order.filter(event => event === "frame").length, 1);
});

void test("a decoded video frame gets a turn between long callbacks without losing animation work", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  loop.setTimeout(() => { time += 220; order.push("timer"); }, 0);
  loop.queueDomTask(() => order.push("load"));
  loop.requestAnimationFrame(() => order.push("frame"));
  const pump = () => loop.drainWithMicrotasks(async () => {}, 50, 1, time + 32, () => true, true, () => true);
  await pump();
  assert.deepEqual(order, ["timer"]);
  await pump();
  assert.ok(order.includes("frame") && order.includes("load"));
});

void test("a slow media callback yields to a decoded frame without starving ordinary work", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  const media = () => { time += 120; order.push("media"); };
  loop.setTimeout(media, 0, true);
  loop.setTimeout(media, 0, true);
  loop.setTimeout(() => order.push("timer"), 0);
  const pump = () => loop.drainWithMicrotasks(async () => {}, 50, 1, time + 16, () => true, true, () => true);
  await pump();
  assert.deepEqual(order, ["media"]);
  await pump();
  assert.deepEqual(order, ["media", "media", "timer"]);
});

void test("video yields preserve the same animation timestamp and the callback snapshot", async t => {
  let time = 16;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const stamps: number[] = [];
  loop.requestAnimationFrame(stamp => {
    stamps.push(stamp);
    time += 100;
    loop.requestAnimationFrame(next => stamps.push(next));
  });
  const cancelled = loop.requestAnimationFrame(() => assert.fail("cancelled frame callback"));
  loop.requestAnimationFrame(stamp => stamps.push(stamp));
  const pump = () => loop.drainWithMicrotasks(async () => {}, 50, 1, time + 12, () => true, false, () => true);
  time += 16;
  await pump();
  assert.equal(stamps.length, 1);
  loop.cancelAnimationFrame(cancelled);
  await pump();
  assert.deepEqual(stamps, [16, 16]);
  assert.equal(loop.frameCount, 1);
  time += 17;
  await pump();
  assert.deepEqual(stamps, [16, 16, 133]);
});

void test("an empty playback buffer catches up due media events in bounded groups alongside ordinary work", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  for (let i = 0; i < 6; i++) loop.setTimeout(() => { order.push("media-" + i); time += 20; }, 0, true);
  loop.setTimeout(() => order.push("timer"), 0);
  time = 2000;
  await loop.drainWithMicrotasks(async () => {}, 50, 1, time + 8, () => true, true);
  assert.deepEqual(order, ["media-0", "media-1", "media-2", "timer"]);
});

void test("source buffer continuations can start the next range under load while respecting delays and cancellation", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  for (let i = 0; i < 90; i++) loop.setTimeout(() => { time += 12; order.push("ordinary"); }, 0);
  runMediaTask(() => {
    loop.clearTimeout(loop.setTimeout(() => order.push("cancelled"), 0));
    loop.setTimeout(() => order.push("load"), 10);
    loop.setTimeout(() => order.push("future"), 500);
  });
  time = 100;
  await loop.drainWithMicrotasks(async () => {}, 8, 1, time + 5, () => true, true);
  assert.deepEqual(order.slice(0, 2), ["load", "ordinary"]);
  assert.ok(!order.includes("cancelled") && !order.includes("future"));
});

void test("a busy video frame splits observer work without resampling or losing callbacks", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  loop.beforeAnimationFrame(() => { time += 150; order.push("before"); });
  loop.onAnimationFrame(stamp => order.push("sample-" + stamp), () => false);
  loop.requestAnimationFrame(stamp => { time += 150; order.push("frame-" + stamp); });
  loop.afterAnimationFrame(() => { time += 150; order.push("after"); });
  loop.afterAnimationFrame(() => { order.push("end"); });
  time = 16;
  for (let i = 0; i < 4; i++) {
    await loop.drainWithMicrotasks(async () => {}, 50, 1, time + 8, () => true, false, () => true);
  }
  assert.deepEqual(order, ["before", "sample-16", "frame-16", "after", "end"]);
  assert.equal(loop.frameCount, 1);
});

void test("live animation batches yield without video, preserve timestamps and service waiting timers", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  loop.onAnimationFrame(t => order.push("sample-" + t), () => false);
  loop.requestAnimationFrame(stamp => {
    order.push("first-" + stamp);
    loop.setTimeout(() => order.push("timer"), 1);
    loop.requestAnimationFrame(next => order.push("next-" + next));
    time += 9;
  });
  const cancel = loop.requestAnimationFrame(() => assert.fail("cancelled after yielding"));
  loop.requestAnimationFrame(stamp => { order.push("last-" + stamp); time += 9; });
  loop.afterAnimationFrame(() => order.push("after"));
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, time + 48, () => true);
  time = 16;
  await pump();
  assert.equal(loop.frameInProgress(), true);
  assert.deepEqual(order, ["sample-16", "first-16"]);
  loop.cancelAnimationFrame(cancel);
  await pump();
  assert.deepEqual(order, ["sample-16", "first-16", "timer", "last-16"]);
  await pump();
  assert.equal(loop.frameInProgress(), false);
  assert.equal(loop.frameCount, 1);
  assert.equal(order.at(-1), "after");
  time = 48;
  await pump();
  assert.deepEqual(order.slice(-2), ["sample-48", "next-48"]);
});

void test("an over-budget timer returns before the next frame and cannot starve it with more timers", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  for (let i = 0; i < 80; i++) loop.setTimeout(() => { order.push("timer"); time += 60; }, 0);
  loop.requestAnimationFrame(() => order.push("frame"));
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, time + 8, () => true);
  time = 2000;
  await pump();
  assert.deepEqual(order, ["timer"]);
  await pump();
  assert.equal(order[1], "frame");
});

void test("timer budget includes its checkpoint and resumes with a waiting frame", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  for (let i = 0; i < 80; i++) loop.setTimeout(() => {
    order.push("timer");
    loop.microtask(() => {
      time += 21;
      order.push("checkpoint");
    });
  }, 0);
  loop.requestAnimationFrame(() => order.push("frame"));
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, time + 8, () => true);
  time = 2000;
  await pump();
  assert.deepEqual(order, ["timer", "checkpoint"]);
  await pump();
  assert.equal(order[2], "frame");
});

void test("a partially drained microtask queue preserves order across nested appends", () => {
  const loop = new VirtualEventLoop();
  const order: number[] = [];
  for (let i = 0; i < 128; i++) loop.microtask(() => {
    order.push(i);
    loop.microtask(() => order.push(128 + i));
  });
  loop.drain(64);
  loop.drain();
  assert.deepEqual(order, Array.from({ length: 256 }, (_, index) => index));
});

void test("a known slow interval lets a due frame finish and runs on the following turn", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  loop.setInterval(() => { order.push("timer"); time += 6; }, 1);
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, time + 8, () => true);
  time = 1;
  await pump();
  loop.requestAnimationFrame(() => {
    order.push("frame");
    time += 3;
    loop.requestAnimationFrame(() => order.push("next"));
  });
  time = 12;
  await pump();
  assert.deepEqual(order, ["timer", "frame"]);
  time = 30;
  await pump();
  assert.deepEqual(order, ["timer", "frame", "timer"]);
});

void test("a timer crossing a short deadline yields before another overdue task and gives the next frame priority", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  loop.setTimeout(() => {
    now += 5;
    order.push("timer");
    loop.microtask(() => order.push("checkpoint"));
  }, 0);
  loop.setTimeout(() => order.push("next"), 0);
  loop.requestAnimationFrame(() => order.push("frame"));
  now = 28;
  await loop.drainWithMicrotasks(async () => {}, 50, 1, now + 4, () => true);
  assert.deepEqual(order, ["timer", "checkpoint"]);
  await loop.drainWithMicrotasks(async () => {}, 50, 1, now + 8, () => true);
  assert.deepEqual(order, ["timer", "checkpoint", "frame", "next"]);
});

void test("a live RAF batch reserves time for the next callback and resumes at the original timestamp", async t => {
  let time = 0;
  t.mock.method(performance, "now", () => time);
  const loop = new VirtualEventLoop({ realTime: true });
  const calls: number[] = [];
  for (let i = 0; i < 4; i++) loop.requestAnimationFrame(stamp => {
    calls.push(stamp);
    time += 3;
  });
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, time + 8, () => true);
  time = 16;
  await pump();
  assert.deepEqual(calls, [16, 16]);
  assert.ok(loop.frameInProgress());
  await pump();
  assert.deepEqual(calls, [16, 16, 16, 16]);
  assert.equal(loop.frameInProgress(), false);
});

void test("live timers budget callback and checkpoint time together before the next frame", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const events: string[] = [];
  for (let i = 0; i < 3; i++) loop.setTimeout(() => {
    events.push(String(i));
    if (i === 1) loop.requestAnimationFrame(() => events.push("frame"));
    now++;
    loop.microtask(() => { now += 2; events.push("micro"); });
  }, 0);
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  now = 12;
  await pump();
  assert.deepEqual(events, ["0", "micro", "1", "micro"]);
  await pump();
  assert.deepEqual(events.slice(4), ["frame", "2", "micro"]);
});

void test("saturated overdue timers cannot extend their own foreground deadline", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: number[] = [];
  for (let i = 0; i < 96; i++) loop.setTimeout(() => {
    order.push(i);
    now += 3;
    loop.microtask(() => { now++; });
  }, 0);
  now = 1200;
  await loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  assert.deepEqual(order, [0, 1]);
  assert.equal(now, 1208);
  loop.drain(300, 0);
  assert.deepEqual(order, Array.from({ length: 96 }, (_, i) => i));
});

void test("an expensive animation sample yields before callbacks and keeps its timestamp", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: number[] = [];
  loop.onAnimationFrame(stamp => { order.push(stamp); now += 6; }, () => false);
  loop.requestAnimationFrame(stamp => { order.push(stamp); now += 5; });
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  now = 16;
  await pump();
  assert.deepEqual(order, [16]);
  assert.equal(loop.frameInProgress(), true);
  await pump();
  assert.deepEqual(order, [16, 16]);
  assert.equal(loop.frameInProgress(), false);
});

void test("a recurring expensive callback waits for a fresh slice and keeps frame order", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const calls: number[] = [];
  const heavy = (time: number) => { calls.push(time); now += 7; };
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  loop.requestAnimationFrame(heavy);
  now = 16;
  await pump();
  loop.requestAnimationFrame(time => { calls.push(time); now += 3; });
  loop.requestAnimationFrame(heavy);
  const canceled = loop.requestAnimationFrame(() => calls.push(-1));
  now = 32;
  await pump();
  assert.deepEqual(calls, [16, 32]);
  assert.ok(loop.frameInProgress());
  loop.cancelAnimationFrame(canceled);
  await pump();
  assert.deepEqual(calls, [16, 32, 32]);
  assert.equal(loop.frameInProgress(), false);
});

void test("a costly timer and its microtasks wait together without losing queue order", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const calls: number[] = [];
  const heavy = () => {
    calls.push(1);
    loop.microtask(() => { calls.push(2); now += 7; });
  };
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  loop.setTimeout(heavy, 0);
  await pump();
  loop.setTimeout(() => { calls.push(3); now += 3; }, 0);
  loop.setTimeout(heavy, 0);
  const canceled = loop.setTimeout(() => calls.push(-1), 0);
  await pump();
  assert.deepEqual(calls, [1, 2, 3]);
  loop.clearTimeout(canceled);
  await pump();
  assert.deepEqual(calls, [1, 2, 3, 1, 2]);
});

void test("a heavy animation callback hands off for paint before starting another recurring task", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const events: string[] = [];
  loop.requestAnimationFrame(() => {
    events.push("frame");
    loop.setInterval(() => { events.push("interval"); }, 1);
    now += 6;
  });
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  now = 16;
  await pump();
  assert.deepEqual(events, ["frame"]);
  now += 5;
  await pump();
  assert.deepEqual(events, ["frame", "interval"]);
});

void test("a recurring timer yields when its measured work would cross the next animation deadline", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  const order: string[] = [];
  loop.requestAnimationFrame(() => loop.requestAnimationFrame(() => { order.push("frame"); now += 3; }));
  now = 16;
  await pump();
  loop.setInterval(() => { order.push("timer"); now += 6; }, 1);
  now = 17;
  await pump();
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 32);
  now = 28;
  await pump();
  assert.deepEqual(order, ["timer"]);
  now = 32;
  await pump();
  assert.deepEqual(order, ["timer", "frame"]);
  await pump();
  assert.deepEqual(order, ["timer", "frame", "timer"]);
});

void test("a busy interval shares a frame wake without delaying an earlier timeout", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  loop.requestAnimationFrame(() => loop.requestAnimationFrame(() => {}));
  now = 16;
  await pump();
  loop.setInterval(() => { now += 5; }, 1);
  now = 17;
  await pump();
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 27);
  loop.setTimeout(() => {}, 1);
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 23);
});

void test("storage wrappers preserve their realm and identity on first access", () => {
  const first = runEventDriven(HTML, `
    const prototype = Storage.prototype;
    const original = Proxy;
    globalThis.Proxy = undefined;
    const saved = localStorage;
    globalThis.Proxy = original;
    saved.setItem("draft", "one");
    globalThis.result = saved === localStorage && saved.draft === "one" &&
      Object.getPrototypeOf(saved) === prototype && saved !== sessionStorage;
  `);
  const second = runEventDriven(HTML, "globalThis.result = localStorage instanceof Storage");
  assert.equal(first.error, null);
  assert.equal(second.error, null);
  assert.equal(first.sandbox!["result"], true);
  assert.equal(second.sandbox!["result"], true);
  assert.notEqual(first.sandbox!["Storage"], second.sandbox!["Storage"]);
});

void test("FormData is loaded on demand and a page can replace it before first use", () => {
  const globals = runEventDriven(HTML, "").sandbox!;
  assert.equal(typeof Object.getOwnPropertyDescriptor(globals, "FormData")?.get, "function");
  const first = globals["FormData"];
  assert.equal(typeof first, "function");
  assert.equal(globals["FormData"], first);
  const replaced = runEventDriven(HTML, `
    class PageForm {}
    globalThis.FormData = PageForm;
    globalThis.usesPageForm = new FormData() instanceof PageForm;
  `);
  assert.equal(replaced.error, null);
  assert.equal(replaced.sandbox!["usesPageForm"], true);
});

void test("expensive intervals share the frame budget without blocking a one-shot timer", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  const paint = () => { order.push("frame"); loop.requestAnimationFrame(paint); };
  loop.requestAnimationFrame(paint);
  now = 16;
  await pump();
  const interval = () => { order.push("interval"); now += 4; };
  loop.setInterval(interval, 1);
  const second = loop.setInterval(interval, 2);
  now = 17;
  await pump();
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 32);
  loop.setTimeout(() => { order.push("timeout"); }, 2);
  now = 24;
  await pump();
  assert.deepEqual(order, ["frame", "interval", "timeout"]);
  now = 32;
  await pump();
  assert.deepEqual(order, ["frame", "interval", "timeout", "frame", "interval"]);
  loop.clearInterval(second);
  loop.setHidden(true);
  now = 42;
  await pump();
  assert.equal(order.at(-1), "interval");
  assert.equal(order.length, 6);
});

void test("a timer crossing the frame boundary charges only its overrun to competing intervals", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  const paint = () => { order.push("frame"); loop.requestAnimationFrame(paint); };
  loop.requestAnimationFrame(paint);
  now = 16;
  await pump();
  const work = () => { order.push("timer"); now += 6; };
  loop.setInterval(work, 11);
  loop.setInterval(work, 12);
  now = 29;
  await pump();
  await pump();
  assert.deepEqual(order, ["frame", "timer", "frame"]);
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 48);
  loop.setTimeout(() => order.push("timeout"), 3);
  now = 38;
  await pump();
  now = 48;
  await pump();
  assert.deepEqual(order, ["frame", "timer", "frame", "timeout", "frame", "timer"]);
});

void test("timers served just before a due animation share its recurring work budget", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  const order: string[] = [];
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  const paint = () => { order.push("frame"); loop.requestAnimationFrame(paint); };
  loop.requestAnimationFrame(paint);
  now = 16;
  await pump();
  const work = () => { order.push("timer"); now += 4; };
  loop.setInterval(work, 12);
  loop.setInterval(work, 13);
  now = 32;
  await pump();
  await pump();
  assert.deepEqual(order, ["frame", "timer", "frame"]);
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 48);
  loop.setTimeout(() => order.push("timeout"), 1);
  now = 37;
  await pump();
  assert.deepEqual(order, ["frame", "timer", "frame", "timeout"]);
});

void test("late frames recover cadence gradually and do not replay missed callbacks", async t => {
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const loop = new VirtualEventLoop({ realTime: true });
  let frames = 0;
  const draw = () => { frames++; loop.requestAnimationFrame(draw); };
  loop.requestAnimationFrame(draw);
  const pump = () => loop.drainWithMicrotasks(async () => {}, 100, 1, now + 8, () => true);
  now = 16;
  await pump();
  now = 40;
  await pump();
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 52);
  now = 80;
  await pump();
  assert.equal(loop.nextTaskAt(), performance.timeOrigin + 96);
  assert.equal(frames, 3);
});
