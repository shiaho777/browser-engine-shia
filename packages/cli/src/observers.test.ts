/**
 * Real observers (RFC 0016): MutationObserver records ride the microtask queue;
 * ResizeObserver/IntersectionObserver evaluate actual layout geometry at
 * rendering-step boundaries. None of the three are stubs — records carry real
 * targets/siblings/old-values, and geometry comes from the FragmentTree.
 *
 * Built by `tsc` then run with: `node --test packages/cli/dist/*.test.js`.
 */
import test from "node:test";
import assert from "node:assert/strict";

import { FineSession } from "./fine.js";
import { runScriptsOnSession } from "./event-loop.js";

const DOC =
  '<html><body><div id="a" style="width:100px;height:100px"><span id="s">hi</span></div>' +
  '<div id="far" style="margin-top:2000px;width:50px;height:50px"></div></body></html>';

const run = (session: FineSession, src: string): string => {
  const r = runScriptsOnSession(session, [src]);
  assert.equal(r.error, null);
  const sandbox = r.sandbox as Record<string, unknown>;
  // vm-realm arrays/objects fail cross-realm deepStrictEqual — compare JSON.
  return JSON.stringify(sandbox["__r"]);
};

void test("MutationObserver: childList record carries target/addedNodes/siblings, delivered on a microtask", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    new MutationObserver((records) => {
      for (const r of records) {
        log.push({
          type: r.type, id: r.target.id, added: r.addedNodes.length,
          removed: r.removedNodes.length,
          prev: r.previousSibling === null ? null : (r.previousSibling.id ?? "text"),
          next: r.nextSibling === null ? null : (r.nextSibling.id ?? "text"),
        });
      }
    }).observe(a, { childList: true });
    const b = document.createElement("b");
    a.appendChild(b);
    log.push("sync-after-append"); // mutation callback must NOT have run yet
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify([
    "sync-after-append",
    { type: "childList", id: "a", added: 1, removed: 0, prev: "s", next: null },
  ]));
});

void test("MutationObserver: attributes + attributeOldValue + attributeFilter + subtree scoping", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    const s = document.getElementById("s");
    const obs = new MutationObserver((records) => {
      for (const r of records) log.push(\`\${r.type}@\${r.target.id}:\${r.attributeName}=\${r.oldValue}\`);
    });
    // subtree watch on #a picks up attribute changes on descendants.
    obs.observe(a, { attributes: true, attributeOldValue: true, subtree: true, attributeFilter: ["data-x"] });
    a.setAttribute("data-x", "1");
    a.setAttribute("class", "filtered-out"); // filtered: not in attributeFilter
    s.setAttribute("data-x", "2");          // subtree hit
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["attributes@a:data-x=null", "attributes@s:data-x=null"]));
});

void test("MutationObserver: characterData + oldValue; reparent emits removal+addition records", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    const s = document.getElementById("s");
    const far = document.getElementById("far");
    new MutationObserver((records) => {
      for (const r of records) {
        log.push(\`\${r.type}@\${r.target.id || "?"}+\${r.addedNodes.length}-\${r.removedNodes.length} old=\${JSON.stringify(r.oldValue)}\`);
      }
    }).observe(document.body, { childList: true, characterData: true, characterDataOldValue: true, subtree: true });
    s.childNodes[0].data = "bye";     // characterData on the text node
    far.appendChild(s);               // reparent: removal@a + addition@far
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify([
    'characterData@?+0-0 old="hi"',
    "childList@a+0-1 old=null",
    "childList@far+1-0 old=null",
  ]));
});

void test("MutationObserver: takeRecords drains the queue; disconnect cancels delivery", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    const obs = new MutationObserver((records) => log.push("cb:" + records.length));
    obs.observe(a, { childList: true });
    a.appendChild(document.createElement("i"));
    const pending = obs.takeRecords(); // drain BEFORE delivery ⇒ callback sees nothing
    log.push("took:" + pending.length + ":" + pending[0].type);
    a.appendChild(document.createElement("u"));
    obs.disconnect();
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["took:1:childList"]));
});

void test("MutationObserver: a removed subtree keeps subtree observers until notification", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    const s = document.getElementById("s");
    new MutationObserver((records) => {
      for (const r of records) log.push(r.type + "@" + (r.target.id || "?") + ":" + (r.attributeName || ""));
    }).observe(a, { subtree: true, childList: true, attributes: true, characterData: true });
    a.removeChild(s);
    s.setAttribute("data-x", "1");
    s.appendChild(document.createElement("i"));
    s.firstChild.data = "yo";
    log.push("sync");
    queueMicrotask(() => { s.setAttribute("data-y", "2"); });
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify([
    "sync",
    "childList@a:",
    "attributes@s:data-x",
    "childList@s:",
    "characterData@?:",
  ]));
});

void test("MutationObserver: subtree:false does not follow a removed node", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    const s = document.getElementById("s");
    new MutationObserver((records) => {
      for (const r of records) log.push(r.type + "@" + (r.target.id || "?"));
    }).observe(a, { childList: true, attributes: true });
    a.removeChild(s);
    s.setAttribute("data-x", "1");
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["childList@a"]));
});

void test("MutationObserver: attribute-only subtree still watches until the checkpoint, then stops", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    const s = document.getElementById("s");
    new MutationObserver((records) => {
      for (const r of records) log.push(r.attributeName);
    }).observe(a, { subtree: true, attributes: true });
    a.removeChild(s);
    s.setAttribute("data-x", "1");
    log.push("sync");
    queueMicrotask(() => { s.setAttribute("data-y", "2"); log.push("after"); });
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["sync", "data-x", "after"]));
});

void test("MutationObserver: observe() without any observation flag throws; bad target throws", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const obs = new MutationObserver(() => {});
    try { obs.observe(document.body, {}); } catch (e) { log.push("empty:" + (e.name === "TypeError")); }
    try { obs.observe(42, { childList: true }); } catch (e) { log.push("nontarget:" + (e.name === "TypeError")); }
    try { new MutationObserver(0); } catch (e) { log.push("ctor:" + (e.name === "TypeError")); }
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["empty:true", "nontarget:true", "ctor:true"]));
});

void test("ResizeObserver: initial delivery, then fires only when the observed box changes", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    new ResizeObserver((entries) => {
      for (const e of entries) {
        log.push(\`\${e.target.id}:\${e.contentRect.width}x\${e.contentRect.height}/bb:\${e.borderBoxSize[0].inlineSize}x\${e.borderBoxSize[0].blockSize}\`);
      }
    }).observe(a);
    __r = log;
    // First flush happens via the observer microtask during drain.
    queueMicrotask(() => {}); // ensure the queue has guest work too
    setTimeout(() => {
      a.style.width = "250px";  // layout-affecting mutation ⇒ size change
      setTimeout(() => {
        a.setAttribute("class", "x"); // non-layout mutation ⇒ no RO entry
        __r = log;
      }, 0);
    }, 0);
    `,
  );
  assert.equal(out, JSON.stringify(["a:100x100/bb:100x100", "a:250x100/bb:250x100"]));
});

void test("ResizeObserver: box option and disconnect/unobserve", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    const ro = new ResizeObserver((entries) => {
      for (const e of entries) log.push(e.target.id + ":" + e.contentRect.width + "x" + e.contentRect.height);
    });
    ro.observe(a);
    ro.unobserve(a);
    ro.observe(a);                       // re-observe resets: delivers again
    setTimeout(() => {
      ro.disconnect();
      a.style.width = "999px";           // after disconnect ⇒ never delivered
      setTimeout(() => { __r = log; }, 0);
    }, 0);
    `,
  );
  assert.equal(out, JSON.stringify(["a:100x100"]));
});

void test("ResizeObserver: scroll pinning preserves the observed box size", () => {
  const out = run(
    new FineSession(
      '<html><body><div id="s" style="position:sticky;top:0;width:80px;height:30px;margin-top:300px"></div>' +
        '<div style="height:2000px"></div></body></html>',
    ),
    `
    const log = [];
    new ResizeObserver((entries) => {
      for (const e of entries) log.push(e.contentRect.y + "x" + e.contentRect.height);
    }).observe(document.getElementById("s"));
    queueMicrotask(() => {
      window.scrollTo(0, 400);
      log.push("scrolled");
    });
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["scrolled", "0x30"]));
});

void test("ResizeObserver: scrolling a static box does not deliver again", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    new ResizeObserver((entries) => {
      for (const e of entries) log.push(e.contentRect.width + "x" + e.contentRect.height);
    }).observe(document.getElementById("a"));
    queueMicrotask(() => {
      window.scrollTo(0, 500);
      log.push("scrolled");
    });
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["scrolled", "100x100"]));
});

void test("IntersectionObserver: real geometry — in-viewport intersects, far-off does not", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    new IntersectionObserver((entries) => {
      for (const e of entries) {
        log.push(e.target.id + ":" + e.isIntersecting + ":" + e.intersectionRatio.toFixed(2));
      }
    }).observe(document.getElementById("a")), io2 = null;
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) log.push("far:" + e.isIntersecting);
    });
    io.observe(document.getElementById("far"));
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["a:true:1.00", "far:false"]));
});

void test("IntersectionObserverEntry exposes native feature checks and reports a revealed target", () => {
  const out = run(new FineSession(DOC), `
    const prototype = IntersectionObserverEntry.prototype;
    __r = ["intersectionRatio" in prototype, "isIntersecting" in prototype,
      PerformanceObserver.supportedEntryTypes.includes("resource")];
    const target = document.getElementById("far");
    const observer = new IntersectionObserver(([entry]) => {
      __r.push([entry instanceof IntersectionObserverEntry, entry.target === target,
        entry.isIntersecting, entry.intersectionRatio]);
      if (!entry.isIntersecting) window.scrollTo(0, 2000);
    });
    observer.observe(target);
  `);
  assert.equal(out, JSON.stringify([true, true, true, [true, true, false, 0], [true, true, true, 1]]));
});

void test("IntersectionObserver: threshold crossing and root option identity", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const a = document.getElementById("a");
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) log.push(e.target.id + ":" + e.isIntersecting + ":" + e.intersectionRatio.toFixed(2));
      if (log.length === 1) queueMicrotask(() => {
        a.style.marginTop = "-60px";
      });
    }, { threshold: [0, 0.5, 1] });
    io.observe(a);
    __r = log;
    `,
  );
  // margin-top:-60 pulls #a's border box to y=-52 (body margin contributes 8)
  // ⇒ 48 of 100 px visible ⇒ ratio 0.48, threshold index drops.
  assert.equal(out, JSON.stringify(["a:true:1.00", "a:true:0.48"]));
});

void test("IntersectionObserver: document scroll moves the viewport and delivers on the next microtask", () => {
  const out = run(
    new FineSession(DOC),
    `
    const log = [];
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) log.push(e.target.id + ":" + e.isIntersecting);
    });
    io.observe(document.getElementById("a"));
    io.observe(document.getElementById("far"));
    window.scrollTo(0, 2000);
    log.push("sync");
    __r = log;
    `,
  );
  // Same-turn scroll is visible to the first observation. The callback runs
  // after the script, not inside scrollTo.
  assert.equal(out, JSON.stringify(["sync", "a:false", "far:true"]));
});

void test("IntersectionObserver: scrolling an element root reveals a child after the checkpoint", () => {
  const out = run(
    new FineSession(
      '<html><body><div id="clip" style="width:100px;height:40px;overflow:auto">' +
        '<div id="inner" style="width:20px;height:20px;margin-top:500px"></div></div></body></html>',
    ),
    `
    const log = [];
    const clip = document.getElementById("clip");
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) log.push(e.isIntersecting ? "in" : "out");
      if (entries.some(e => !e.isIntersecting)) queueMicrotask(() => {
        clip.scrollTop = 500;
        log.push("sync2");
      });
    }, { root: clip });
    io.observe(document.getElementById("inner"));
    log.push("sync1");
    __r = log;
    `,
  );
  assert.equal(out, JSON.stringify(["sync1", "out", "sync2", "in"]));
});

void test("IntersectionObserver: element root bounds clip the intersection", () => {
  const out = run(
    new FineSession(
      '<html><body><div id="clip" style="width:100px;height:100px;overflow:hidden">' +
        '<div id="inner" style="margin-top:60px;width:50px;height:100px"></div></div></body></html>',
    ),
    `
    const log = [];
    const io = new IntersectionObserver((entries) => {
      for (const e of entries) {
        log.push(e.isIntersecting + ":" + e.intersectionRatio.toFixed(2) + ":" + e.rootBounds.width + "x" + e.rootBounds.height);
      }
    }, { root: document.getElementById("clip") });
    io.observe(document.getElementById("inner"));
    __r = log;
    `,
  );
  // inner is 50x100 at y=60 inside a 100px-tall clip root ⇒ 40% visible.
  assert.equal(out, JSON.stringify(["true:0.40:100x100"]));
});

void test("intersection margins include nested scrollports and exclude unrelated roots", () => {
  const out = run(new FineSession(
    '<html><body><div id="port" style="width:200px;height:50px;overflow:auto;border:3px solid">' +
    '<div style="height:60px"></div><div id="target" style="height:10px"></div></div><div id="other">other</div></body></html>'
  ), `
    const port = document.getElementById("port");
    const target = document.getElementById("target");
    const log = [];
    const observer = new IntersectionObserver(entries => {
      log.push(entries.map(e => [e.target.id, e.isIntersecting, e.intersectionRatio, e.rootBounds.height]));
      observer.observe(target);
    }, { root: port, rootMargin: "10% 0px", threshold: [] });
    observer.observe(target);
    observer.observe(document.getElementById("other"));
    const nested = new IntersectionObserver(([entry]) => log.push(entry.intersectionRatio), {scrollMargin: "20px"});
    nested.observe(target);
    __r = [observer.thresholds, nested.scrollMargin, log];
  `);
  assert.equal(out, JSON.stringify([[0], "20px 20px 20px 20px", [[["target", true, 1, 90], ["other", false, 0, 90]], 1]]));
});

void test("intersection observers reject malformed margins and preserve duplicate thresholds", () => {
  const out = run(new FineSession(DOC), `
    const log = [];
    for (const margin of ["2em", "0 0", "1px 2px 3px 4px 5px"]) {
      try { new IntersectionObserver(() => {}, {scrollMargin:margin}); } catch (e) { log.push(e.name); }
    }
    const io = new IntersectionObserver(() => {}, {root:document, threshold:new Set([.5,0])});
    __r = [log, io.root === document, io.thresholds, new IntersectionObserver(() => {}, {threshold:[.5,.5]}).thresholds];
  `);
  assert.equal(out, JSON.stringify([["SyntaxError","SyntaxError","SyntaxError"], true, [0,.5], [.5,.5]]));
});

void test("user timing measures marks, clones detail and delivers buffered records", () => {
  const out = run(new FineSession(DOC), `
    const log = [];
    const detail = { value: 3 };
    const a = performance.mark("begin", {startTime: 4, detail});
    detail.value++;
    const obs = new PerformanceObserver(list => log.push(list.getEntries().map(row => row.entryType)));
    obs.observe({type:"mark", buffered:true});
    obs.observe({type:"measure"});
    const b = performance.measure("delta", {start:"begin", end:11});
    performance.clearMarks("begin");
    let error;
    try { performance.measure("bad", "begin"); } catch(e) { error = e.name; }
    __r = [a.detail.value, b.duration, performance.getEntriesByType("mark").length, error, log];
  `);
  assert.equal(out, JSON.stringify([3, 7, 0, "SyntaxError", [["mark","measure"]]]));
});

void test("long tasks go only to the active observer with a snapshot of attribution", () => {
  const out = run(new FineSession(DOC), `
    __r = [];
    const obs = new PerformanceObserver((list, observer) => {
      observer.disconnect();
      const entry = list.getEntriesByName("self", "longtask")[0];
      __r.push(list instanceof PerformanceObserverEntryList, entry instanceof PerformanceLongTaskTiming,
        entry.duration >= 50, entry.attribution[0] instanceof TaskAttributionTiming,
        performance.getEntriesByType("longtask").length, observer.takeRecords().length);
    });
    obs.observe({type:"longtask"});
    setTimeout(() => { const end = performance.now() + 52; while (performance.now() < end) {} }, 0);
  `);
  assert.equal(out, JSON.stringify([true, true, true, true, 0, 0]));
});
