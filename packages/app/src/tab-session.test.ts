import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { decodePng } from "@browser-engine/test-harness";
import { compileTrueType } from "@browser-engine/font";
import type { Fragment, FragmentId, LaidGlyph, ListMarker, TextRun } from "@browser-engine/ir";
import { fragmentBorderBox } from "@browser-engine/layout";

import { loadPage, pumpFrame, type PageState } from "./page.js";
import { TabSession } from "./tab-session.js";

void test("ordered markers use the same font glyphs as the corresponding document text", async () => {
  const source = new TextEncoder().encode(`<!doctype html><style>body{font:18px/30px Arial,sans-serif}</style>
    <ol start="26" type="A"><li id="start">First</li><li id="next">Next</li></ol>
    <ol reversed><li id="reversed">First</li><li id="value" value="7">Reset</li><li id="previous">Previous</li></ol>
    <span id="copy-start">Z.</span><span id="copy-next">AA.</span><span id="copy-reversed">3.</span>
    <span id="copy-value">7.</span><span id="copy-previous">6.</span>`);
  const page = await loadPage("https://lists.test/", { fetchFn: () => Promise.resolve(source), runScripts: false });
  assert.ok(page);
  const nodeWithId = (id: string) => {
    const node = [...page.dom.nodes.values()].find((candidate) => candidate.attrs?.get("id") === id);
    assert.ok(node, id);
    return node;
  };
  const glyphKeys = (glyphs: readonly LaidGlyph[]) => glyphs.map(({ glyphId, faceIndex }) => [glyphId, faceIndex]);
  for (const id of ["start", "next", "reversed", "value", "previous"]) {
    const item = nodeWithId(id);
    const copy = nodeWithId(`copy-${id}`);
    const placed: readonly [FragmentId, Fragment] | undefined = [...page.fragmentTree.fragments]
      .find(([, fragment]) => fragment.node === item.id);
    const text: TextRun | undefined = [...page.fragmentTree.fragments.values()]
      .find((fragment) => fragment.node === copy.children[0])?.text;
    assert.ok(placed && text, id);
    const marker: ListMarker | undefined = page.fragmentTree.listMarkers?.get(placed[0]);
    assert.ok(marker, id);
    assert.deepEqual(glyphKeys(marker.run.glyphs.slice(0, text.glyphs.length)), glyphKeys(text.glyphs), id);
    assert.ok(marker.offset.x < 0 && marker.offset.y > 0, id);
  }
});

void test("replacement closes an old stylesheet before its document commits", { timeout: 12_000 }, async (t) => {
  let stylesheetRequested!: () => void;
  let stylesheetCancelled!: () => void;
  const reachedStyle = new Promise<void>(resolve => { stylesheetRequested = resolve; });
  const closedStyle = new Promise<void>(resolve => { stylesheetCancelled = resolve; });
  const origin = createServer((request, response) => {
    response.setHeader("cache-control", "no-store");
    if (request.url === "/slow.css") {
      response.setHeader("content-type", "text/css");
      response.once("close", () => { if (!response.writableEnded) stylesheetCancelled(); });
      response.flushHeaders();
      stylesheetRequested();
    } else {
      response.setHeader("content-type", "text/html");
      if (request.url === "/seed") response.end(`<!doctype html><title>Seed</title><script>
        window.hidden = 0;
        addEventListener("pagehide", () => window.hidden++);
      </script>`);
      else if (request.url === "/delayed") response.end('<!doctype html><title>Delayed</title><link rel="stylesheet" href="/slow.css">');
      else response.end("<!doctype html><title>Next</title>");
    }
  });
  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  t.after(() => { origin.closeAllConnections(); origin.close(); });
  const address = origin.address();
  assert.ok(address !== null && typeof address !== "string");
  const url = `http://127.0.0.1:${address.port}`;
  const tab = new TabSession();
  t.after(() => tab.dispose());
  await tab.navigate(url + "/seed");
  const seed = tab.context.globals;
  assert.ok(seed);
  const old = assert.rejects(tab.navigate(url + "/delayed"), { name: "AbortError", message: "Navigation superseded" });
  await reachedStyle;
  assert.equal(seed["hidden"], 0);
  assert.equal(tab.url, url + "/seed");
  await tab.navigate(url + "/next");
  await Promise.all([old, closedStyle]);
  assert.equal(seed["hidden"], 1);
  assert.equal(tab.url, url + "/next");
  await tab.back();
  assert.equal(tab.url, url + "/seed");
  assert.equal(tab.context.globals, seed);
});

void test("a pending webfont can swap or block paint while retaining usable fallback geometry", { timeout: 4000 }, async () => {
  const url = "https://font-swap.test/";
  const bytes = compileTrueType({
    unitsPerEm: 1000,
    ascent: 800,
    descent: -200,
    cmap: new Map([[0x61, 1]]),
    glyphs: [
      { contours: [], advanceWidth: 500 },
      { contours: [[{ x: 40, y: 0, onCurve: true }, { x: 800, y: 0, onCurve: true },
        { x: 800, y: 600, onCurve: true }, { x: 40, y: 600, onCurve: true }]], advanceWidth: 950 },
    ],
    names: { family: "Delayed Fixture" },
  });
  let release: ((data: Uint8Array) => void) | undefined;
  const fontResponse = new Promise<Uint8Array>((resolve) => { release = resolve; });
  const html = new TextEncoder().encode(`<!doctype html><style>
      @font-face { font-family: Delayed; src: url(delayed.ttf); font-display: swap }
      @font-face { font-family: Blocked; src: url(delayed.ttf); font-display: block; unicode-range: U+61 }
      span { display: inline-block; font-size: 40px; line-height: 40px }
      #swap { font-family: Delayed, monospace; color: blue }
      #block { font-family: Blocked, monospace; color: red }
    </style><div><span id="swap">aa</span></div><div><span id="block">ab</span></div>`);
  let requests = 0;
  const load = async (address: string): Promise<Uint8Array | undefined> => {
    if (address === url) return html;
    if (address !== `${url}delayed.ttf`) return undefined;
    requests += 1;
    return fontResponse;
  };
  const width = (page: PageState, id: string): number => {
    const node = [...page.dom.nodes.values()].find((part) => part.attrs?.get("id") === id);
    assert.ok(node !== undefined);
    return fragmentBorderBox(page.fragmentTree, node.id)!.width;
  };
  const ink = (page: PageState, channel: "r" | "b"): number => page.displayList.commands.reduce(
    (count, cmd) => cmd.op === "text" && cmd.fill[channel] > 0 ? count + cmd.glyphs.length : count, 0);
  try {
    const pending = await loadPage(url, { fetchFn: load, keepAlive: true, runScripts: false });
    assert.ok(pending !== null);
    assert.equal(requests, 1);
    assert.equal(ink(pending, "b"), 2);
    assert.equal(ink(pending, "r"), 1);
    assert.ok(width(pending, "swap") > 0 && width(pending, "swap") < 70);
    assert.ok(width(pending, "block") > 0);
    release!(bytes);
    await new Promise<void>((resolve) => setImmediate(resolve));
    const loaded = await pumpFrame(pending);
    assert.equal(loaded.dom, pending.dom);
    assert.ok(loaded.frameRev > pending.frameRev);
    assert.equal(width(loaded, "swap"), 76);
    assert.equal(ink(loaded, "r"), 2);
    assert.ok(width(loaded, "block") > width(pending, "block"));
    assert.notDeepEqual(loaded.pngBytes, pending.pngBytes);
  } finally {
    release!(bytes);
  }
});

void test("editing an overflowing search input sends the live value to its submit listener", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html>
      <div style="width:100px;height:20px"><input style="width:200px;height:40px" id="query" value="old"></div>
      <button style="position:absolute;top:70px;left:10px;width:100px;height:40px">Search</button>
      <script>
        const query = document.getElementById('query');
        let keyword = query.value;
        query.addEventListener('input', event => { keyword = event.target.value; });
        query.addEventListener('beforeinput', event => {
          if (event.data === 'blocked') event.preventDefault();
        });
        document.querySelector('button').onclick = () => document.body.dataset.query = keyword;
      </script>`, "search.html", { width: 600, height: 400 });
    const field = await tab.clickAt(25, 17);
    assert.equal(field.editable?.tag, "input");
    await tab.commitText(field.editable.nodeId, "机器学习");
    await tab.commitText(field.editable.nodeId, "blocked");
    await tab.clickAt(25, 85);
    const nodes = [...tab.page!.dom.nodes.values()];
    assert.equal(nodes.find((node) => node.tag === "body")?.attrs?.get("data-query"), "机器学习");
    assert.equal(nodes.find((node) => node.tag === "input")?.attrs?.get("value"), "old");
  } finally {
    tab.dispose();
  }
});

void test("scrolling publishes the page offset and dispatches scroll events", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><div style="height:1800px"></div><script>
      let windowEvents = 0;
      let documentEvents = 0;
      addEventListener("scroll", () => document.body.dataset.windowScroll = [scrollY, ++windowEvents].join(","));
      document.addEventListener("scroll", () => document.body.dataset.documentScroll = [pageYOffset, ++documentEvents].join(","));
    </script>`, "scroll.html", { width: 600, height: 400 });
    await tab.scrollBy(0, 0.2);
    await tab.scrollBy(0, 0.2);
    assert.equal(tab.scrollY, 0);
    await tab.scrollBy(0, 0.2);
    const read = (attribute: string) => [...tab.page!.dom.nodes.values()].find((node) => node.tag === "body")?.attrs?.get(attribute);
    const pumpToScrollEvent = async (expected: string): Promise<void> => {
      const deadline = performance.now() + 600;
      do {
        await tab.pump();
        if (read("data-window-scroll") === expected) return;
        await delay(10);
      } while (performance.now() < deadline);
    };
    await pumpToScrollEvent("1,1");
    assert.equal(tab.scrollY, 1);
    assert.equal(read("data-window-scroll"), "1,1");
    assert.equal(read("data-document-scroll"), "1,1");
    await tab.scrollBy(0, 499, { settle: true });
    await pumpToScrollEvent("500,2");
    assert.equal(read("data-window-scroll"), "500,2");
    assert.equal(read("data-document-scroll"), "500,2");
    assert.equal(tab.scrollY, 500);
  } finally {
    tab.dispose();
  }
});

void test("keyboard scrolling follows the viewport, the clicked scrollport, and prevented default actions", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      body{margin:0;height:1200px}section{height:190px;width:280px;overflow:auto}main{height:900px;width:650px}
    </style><section><main><div style="height:40px">Select the scrollport</div><button>Activate</button></main></section><script>
      const section = document.querySelector("section");
      const button = document.querySelector("button");
      let clicks = 0;
      button.onclick = () => clicks++;
      document.body.addEventListener("keydown", event => {
        if (event.key === "ArrowRight") event.preventDefault();
      });
      window.snapshot = () => JSON.stringify([scrollY, section.scrollTop, section.scrollLeft, clicks]);
      window.focusButton = () => button.focus();
    </script>`, "keyboard-scroll.html", { width: 640, height: 440 });
    const win = tab.context.globals!;
    const snapshot = win["snapshot"] as () => string;
    await tab.pressKey("PageDown", "PageDown");
    assert.equal(snapshot(), "[400,0,0,0]");
    await tab.pressKey("Home", "Home");
    await tab.clickAt(12, 10);
    await tab.pressKey("ArrowDown", "ArrowDown");
    await tab.pressKey("ArrowRight", "ArrowRight");
    assert.equal(snapshot(), "[0,40,0,0]");
    (win["focusButton"] as () => void)();
    await tab.pressKey(" ", "Space", { phase: "down" });
    assert.equal(snapshot(), "[0,40,0,0]");
    await tab.pressKey(" ", "Space", { phase: "up" });
    assert.equal(snapshot(), "[0,40,0,1]");
  } finally {
    tab.dispose();
  }
});

void test("a contents link keeps keyboard scrolling in its sidebar after a fragment navigation", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      body{margin:0;height:1600px}nav{position:fixed;inset:0 auto auto 0;width:220px;height:140px;overflow:auto}
      nav div{height:600px}h2{margin:700px 0 0 240px}
    </style><nav><div><a href="#topic">Topic</a></div></nav><h2 id="topic">Topic</h2><script>
      window.sidebarScroll = () => document.querySelector("nav").scrollTop;
    </script>`, "keyboard-fragment.html", { width: 640, height: 440 });
    await tab.clickAt(14, 8);
    assert.ok(tab.url.endsWith("#topic"));
    const topic = tab.scrollY;
    assert.ok(topic > 0);
    await tab.pressKey("ArrowDown", "ArrowDown");
    const sidebarScroll = tab.context.globals?.["sidebarScroll"] as () => number;
    assert.equal(sidebarScroll(), 40);
    assert.equal(tab.scrollY, topic);
  } finally {
    tab.dispose();
  }
});

void test("script reads the committed scroll position immediately for the window and nested scrollports", async () => {
  for (const devicePixelRatio of [1, 2]) {
    for (const direction of ["ltr", "rtl"]) {
      const tab = new TabSession();
      try {
        await tab.loadHtml(`<!doctype html><style>
          html { direction:${direction}; } body { margin:0 }
          #port { width:100px; height:100px; overflow:auto }
          #port div { width:120.75px; height:120.75px }
          #outer { width:590.75px; height:350.75px }
        </style><div id="port"><div></div></div><div id="outer"></div><script>
          const port = document.getElementById("port");
          const sign = "${direction}" === "rtl" ? -1 : 1;
          const sample = (x, y) => {
            window.scrollTo(sign*x, y);
            port.scrollLeft = sign*x;
            port.scrollTop = y;
            return [scrollX, scrollY, port.scrollLeft, port.scrollTop];
          };
          document.body.dataset.positions = JSON.stringify([sample(.5,.49), sample(4000,4000)]);
        </script>`, "script-scroll.html", { width: 390, height: 200, devicePixelRatio });
        const body = [...tab.page!.dom.nodes.values()].find((node) => node.tag === "body");
        assert.equal(body?.attrs?.get("data-positions"), direction === "rtl"
          ? "[[0,0,0,0],[-200,251,-20,21]]" : "[[1,0,1,0],[201,251,21,21]]");
        assert.equal(tab.scrollY, 251);
        assert.equal(tab.page?.scrollX, direction === "rtl" ? -200 : 201);
      } finally {
        tab.dispose();
      }
    }
  }
});

void test("horizontal viewport scrolling moves painted and clickable sticky content together", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      html,body{margin:0} main{width:700px;height:55px}
      #pin{position:sticky;left:12px;margin-left:60px;width:42px;height:32px;background:#cf251d}
      #fixed{position:fixed;left:5px;top:75px;width:20px;height:15px}
      aside{width:1200px;height:10px}
    </style><main><div id="pin"></div></main><aside></aside><div id="fixed"></div><script>
      document.getElementById('pin').onclick = () => document.body.dataset.clicked = String(scrollX);
    </script>`, "horizontal-scroll.html", { width: 600, height: 400 });
    const nodes = () => [...tab.page!.dom.nodes.values()];
    const pin = nodes().find((node) => node.attrs?.get("id") === "pin")!;
    const fixed = nodes().find((node) => node.attrs?.get("id") === "fixed")!;
    assert.equal(tab.hitTestAt(70, 15).nodeId, String(pin.id));
    await tab.scrollBy(150, 0);
    assert.equal(tab.page?.scrollX, 150);
    assert.equal(tab.hitTestAt(20, 15).nodeId, String(pin.id));
    assert.equal(tab.hitTestAt(12, 79).nodeId, String(fixed.id));
    const png = decodePng(tab.page.pngBytes);
    const sample = (15 * png.width + 20) * 4;
    assert.deepEqual(Array.from(png.data.slice(sample, sample + 4)), [207, 37, 29, 255]);
    await tab.clickAt(20, 15);
    assert.equal(nodes().find((node) => node.tag === "body")?.attrs?.get("data-clicked"), "150");
    await tab.scrollBy(450, 0, { settle: true });
    assert.equal(tab.page?.scrollX, 600);
    assert.equal(tab.hitTestAt(20, 15).nodeId, String(pin.id));
    await tab.scrollBy(-600, 0, { settle: true });
    assert.equal(tab.hitTestAt(70, 15).nodeId, String(pin.id));
  } finally {
    tab.dispose();
  }
});

void test("scripted scrolling uses the nearest scrollport in horizontal and vertical writing", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      html,body{margin:0} section{width:160px;height:80px;overflow:auto;border:2px solid}
      article{width:500px;height:50px} #vertical{writing-mode:vertical-rl}
      .pin{position:sticky;width:40px;height:30px;background:red}
      #left{left:10px;margin-left:70px}#right{inset-block-start:12px;margin-right:70px}
    </style><section id="horizontal"><div id="left" class="pin"></div><article></article></section>
    <section id="vertical"><article><div id="right" class="pin"></div></article></section><script>
      const e=id => document.getElementById(id);
      e('horizontal').scrollLeft=300;
      e('vertical').scrollLeft=-150;
      const x=id => e(id).getBoundingClientRect().left;
      document.body.dataset.scroll = [e('horizontal').scrollLeft,x('left')-x('horizontal'),e('vertical').scrollLeft,x('right')-x('vertical')].join(',');
    </script>`, "nested-sticky.html", { width: 600, height: 400 });
    const nodes = [...tab.page!.dom.nodes.values()];
    assert.equal(nodes.find((node) => node.tag === "body")?.attrs?.get("data-scroll"), "300,12,-150,110");
    const left = nodes.find((node) => node.attrs?.get("id") === "left")!;
    const right = nodes.find((node) => node.attrs?.get("id") === "right")!;
    assert.equal(tab.hitTestAt(20, 15).nodeId, String(left.id));
    assert.equal(tab.hitTestAt(120, 98).nodeId, String(right.id));
  } finally {
    tab.dispose();
  }
});

void test("published viewport scroll dimensions invalidate synchronously after a style edit", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>body{margin:0}main{width:700px;height:1800px}</style><main></main>
      <script>
        window.readRange = resize => {
          const root = document.documentElement;
          if (resize) document.querySelector("main").style.height = "900px";
          window.scrollTo(9000, 9000);
          return [root.scrollWidth, root.scrollHeight, window.scrollX, window.scrollY].join(",");
        };
      </script>`, "range.html", { width: 600, height: 400 });
    const read = tab.context.globals?.["readRange"] as (resize: boolean) => string;
    assert.equal(read(false), "700,1800,100,1400");
    assert.equal(read(true), "700,900,100,500");
  } finally {
    tab.dispose();
  }
});

void test("root scroll ranges include absolute overflow and keep fixed descendants in the window", async () => {
  const cases = [
    {
      mode: "vertical-lr",
      direction: "ltr",
      target: "left:100px;top:5000px;width:100px;height:100px",
      flow: "width:0;height:0",
      extent: [600, 5100],
      start: [100, 5000],
      scroll: [0, 4700],
      visible: [100, 300],
    },
    {
      mode: "vertical-rl",
      direction: "rtl",
      target: "right:7px;bottom:500px;width:25px;height:50px",
      flow: "width:1000px;height:900px",
      extent: [1016, 908],
      start: [568, -150],
      scroll: [-7, -150],
      visible: [575, 0],
    },
  ] as const;
  for (const entry of cases) {
    const tab = new TabSession();
    try {
      await tab.loadHtml(`<!doctype html><style>
        html {writing-mode:${entry.mode}; direction:${entry.direction}}
        #jump {position:fixed;left:5px;top:5px;width:30px;height:30px;background:blue}
        #jumptail {position:absolute;left:9000px;top:9000px;width:100px;height:100px}
        #target {position:absolute;background:red;${entry.target}}
      </style><a href="#target" id="jump"><span id="jumptail"></span></a>
      <div id="target"></div><div style="${entry.flow}"></div><script>
        window.inspectRootScroll = () => {
          const root = document.documentElement;
          const box = document.getElementById("target").getBoundingClientRect();
          return [root.scrollWidth, root.scrollHeight, scrollX, scrollY, box.x, box.y];
        };
      </script>`, "root-scroll.html", { width: 600, height: 400 });
      const inspect = tab.context.globals?.["inspectRootScroll"] as () => number[];
      assert.equal(JSON.stringify(inspect()), JSON.stringify([...entry.extent, 0, 0, ...entry.start]));
      const clicked = await tab.clickAt(10, 10);
      assert.equal(clicked.hit?.tag, "a");
      await tab.relayout();
      assert.equal(JSON.stringify(inspect()), JSON.stringify([...entry.extent, ...entry.scroll, ...entry.visible]));
      assert.equal(tab.page?.scrollX, entry.scroll[0]);
      assert.equal(tab.scrollY, entry.scroll[1]);
      assert.equal(tab.hitTestAt(10, 10).tag, "a");
      const [x, y] = entry.visible;
      const target = [...tab.page.dom.nodes.values()].find((node) => node.attrs?.get("id") === "target");
      assert.ok(target);
      assert.equal(tab.hitTestAt(x + 5, y + 5).nodeId, String(target.id));
    } finally {
      tab.dispose();
    }
  }
});

void test("a viewport-sized sticky flex directory remains clickable and restores reading position", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      body{margin:0}
      header{height:140px}
      .columns{display:flex}
      aside{display:flex;position:sticky;top:0;width:min(25vw,240px);
        max-height:clamp(80px,40vh,160px);flex-shrink:0}
      nav{flex-grow:1;height:100%;overflow-y:auto}
      a{display:block;width:90px;height:24px}
      main{flex:1;min-width:0}
      section{height:800px}
    </style><header></header><div class="columns">
    <aside id="directory"><nav id="entries"><a href="#chapter">Chapter</a><div style="height:300px"></div></nav></aside>
    <main><section></section><section id="chapter">Chapter text</section><section></section></main>
    </div><script>
      const directory = document.getElementById('directory');
      const entries = document.getElementById('entries');
      document.body.dataset.sizes = [
        directory.offsetWidth,
        directory.offsetHeight,
        getComputedStyle(directory).maxHeight,
        entries.clientHeight
      ].join(',');
    </script>`, "sticky-directory.html", { width: 800, height: 300 });
    const directory = [...tab.page!.dom.nodes.values()].find((node) => node.attrs?.get("id") === "directory");
    const body = [...tab.page!.dom.nodes.values()].find((node) => node.tag === "body");
    assert.ok(directory);
    assert.equal(body?.attrs?.get("data-sizes"), "200,120,120px,120");
    await tab.scrollBy(0, 700, { settle: true });
    assert.equal(fragmentBorderBox(tab.page!.fragmentTree, directory.id)?.y, 700);
    assert.equal(tab.hitTestAt(25, 12).href, "#chapter");
    await tab.clickAt(25, 12);
    assert.equal(new URL(tab.url).hash, "#chapter");
    const document = tab.context.globals?.["document"] as { URL: string; baseURI: string };
    assert.equal(document.URL, tab.url);
    assert.equal(document.baseURI, tab.url);
    assert.equal(tab.scrollY, 940);
    await tab.back();
    assert.equal(new URL(tab.url).hash, "");
    assert.equal(document.URL, tab.url);
    assert.equal(document.baseURI, tab.url);
    assert.equal(tab.scrollY, 700);
  } finally {
    tab.dispose();
  }
});

void test("float sizing retains inline spaces and the minimum width of an unbreakable run", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      body{margin:0;font:16px/30px Arial,sans-serif}
      nav{width:330px}
      span.float{display:inline;float:right}
      label{white-space:nowrap}
      input{display:inline-block;box-sizing:border-box;width:65px;height:20px;vertical-align:middle}
      .narrow{width:30px}
    </style><nav id="row">
      <span id="link" class="float"><a href="#target">Next</a> |</span>
      <span id="controls" class="float"><label>Filter <input><input></label></span>
      <a href="#target">Target</a><div style="clear:both"></div>
    </nav><span id="reference"><a>Next</a> |</span>
    <div class="narrow"><span class="float" id="overflow">Unbreakable</span></div>
    <script>
      const box = id => document.getElementById(id).getBoundingClientRect();
      document.body.dataset.sizing = [
        box("row").height, box("link").height, box("controls").height,
        Math.abs(box("reference").width - box("link").width) < 0.1,
        box("overflow").left < 0 && Math.abs(box("overflow").right - 30) < 0.1,
        getComputedStyle(document.getElementById("link")).display
      ].join(",");
    </script>`, "float-nav.html", { width: 480, height: 360 });
    const body = [...tab.page!.dom.nodes.values()].find((node) => node.tag === "body");
    assert.equal(body?.attrs?.get("data-sizing"), "30,30,30,true,true,block");
  } finally {
    tab.dispose();
  }
});

void test("scrollIntoView reveals a nested image whose click reaches the enclosing button", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      html{scroll-padding-top:12px}body{margin:0}
      #outer{width:200px;height:100px;overflow:auto}
      #inner{width:150px;height:80px;overflow:auto;scroll-padding-top:8px}
      button{position:relative;display:block;width:50px;height:35px;border:0;padding:0;scroll-margin:5px}
      img{position:absolute;top:0;left:0;width:32px;height:24px}
    </style><div style="height:800px"></div>
    <section id="outer"><div style="height:200px"></div>
      <section id="inner"><div style="height:180px"></div>
        <button><img alt="Open" src="data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+XmFcAAAAASUVORK5CYII="></button>
        <div style="height:300px"></div>
      </section><div style="height:300px"></div>
    </section><div style="height:600px"></div>
    <script>
      const button = document.querySelector('button');
      const outer = document.getElementById('outer');
      const inner = document.getElementById('inner');
      button.scrollIntoView({container:'nearest'});
      document.body.dataset.nearest = [scrollY,outer.scrollTop,inner.scrollTop].join(',');
      button.scrollIntoView();
      const position = button.getBoundingClientRect();
      document.body.dataset.all = [scrollY,outer.scrollTop,inner.scrollTop,position.y].join(',');
      button.onclick = event => { document.body.dataset.target = event.target.tagName; };
    </script>`, "scroll-reveal.html", { width: 320, height: 240, devicePixelRatio: 2 });
    const body = () => [...tab.page!.dom.nodes.values()].find((node) => node.tag === "body")?.attrs;
    assert.equal(body()?.get("data-nearest"), "0,0,167");
    const offsets = body()?.get("data-all")?.split(",").map(Number);
    assert.deepEqual(offsets, [788, 208, 167, 17]);
    assert.equal(tab.scrollY, offsets[0]);
    const click = await tab.clickAt(10, 25);
    assert.equal(click.hit.tag, "img");
    assert.equal(body()?.get("data-target"), "IMG");
  } finally {
    tab.dispose();
  }
});

void test("scrolling and clicking a scoped shadow button expands its reply panel", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><body style="margin:0"><div style="height:800px"></div>
      <reply-panel><template shadowrootmode="open">
        <style>:host{display:block} button{display:block;width:100px;height:44px;cursor:pointer}</style>
        <button>展开回复</button><div hidden id="reply">评论正文</div>
      </template></reply-panel><div style="height:400px"></div>
      <script>
        const root = document.querySelector('reply-panel').shadowRoot;
        const listener = {
          clicks: 0,
          handleEvent() {
            const reply = root.querySelector('#reply');
            reply.removeAttribute('hidden');
            reply.setAttribute('data-clicks', String(++this.clicks));
          }
        };
        root.querySelector('button').addEventListener('click', listener, { once: true });
      </script>`, "replies.html", { width: 600, height: 400 });
    await tab.scrollBy(0, 720, { settle: true });
    assert.equal(tab.hitTestAt(45, 95).cursor, "pointer");
    await tab.clickAt(45, 95);
    await tab.clickAt(45, 95);
    await tab.pump();
    const reply = [...tab.page!.dom.nodes.values()].find((node) => node.attrs?.get("id") === "reply");
    assert.ok(reply);
    assert.equal(reply.attrs?.has("hidden"), false);
    assert.equal(reply.attrs?.get("data-clicks"), "1");
    assert.ok([...tab.page!.fragmentTree.fragments.values()].some((fragment) => fragment.node === reply.id));
  } finally {
    tab.dispose();
  }
});

void test("a fixed dialog receives the click ahead of a smaller link behind it after scrolling", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      body{margin:0} a{position:absolute;top:530px;left:50px;font-size:10px}
      #mask{position:fixed;inset:0;z-index:10;background:#0008}
      #close,#caption{position:absolute;top:15px;left:25px;width:90px;height:50px}
      #close{z-index:2}
      </style><div style="height:1200px"></div><a href="/behind">link</a>
      <div id="mask"><button id="close" onclick="this.parentNode.remove()">Close</button><div id="caption">Title</div></div>`,
      "dialog.html", { width: 600, height: 400 });
    await tab.scrollBy(0, 500, { settle: false });
    assert.equal(tab.hitTestAt(55, 35).href, null);
    const click = await tab.clickAt(55, 35);
    assert.equal(click.navigated, false);
    await tab.pump();
    assert.equal(tab.hitTestAt(55, 35).href, "/behind");
  } finally {
    tab.dispose();
  }
});

void test("inline flex controls stay on the same line and keep separate hit targets", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><html><body style="margin:0">
      <style>span{display:inline-flex;width:48px;height:24px;align-items:center;justify-content:center}</style>
      <div><span onclick="document.body.dataset.order='hot'">最热</span><span onclick="document.body.dataset.order='recent'">最新</span></div>
      </body></html>`, "sort.html", { width: 600, height: 400 });
    await tab.clickAt(65, 12);
    assert.equal([...tab.page!.dom.nodes.values()].find((node) => node.tag === "body")?.attrs?.get("data-order"), "recent");
  } finally {
    tab.dispose();
  }
});

void test("painted stacking order also controls pointer targets after a DOM reorder", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
      body { margin: 0 }
      #frame { position:relative; display:flex; width:100px; height:50px }
      #decoration { position:absolute; inset:0; background:red }
      #tile { position:relative; width:100px; height:50px; background:blue }
      </style><div id="frame">
        <div id="decoration"></div><div id="tile"></div>
      </div><script>
        const frame = document.getElementById("frame");
        const decoration = document.getElementById("decoration");
        frame.addEventListener("click", event => { window.clicked = event.target.id; });
        window.point = () => document.elementFromPoint(42, 21).id;
        window.moveDecoration = () => frame.append(decoration);
      </script>`, "paint-order.html", { width: 180, height: 100 });
    const globals = tab.context.globals!;
    const point = globals["point"] as () => string;
    const readPixel = () => {
      const png = decodePng(tab.pngBytes!);
      const start = (21 * png.width + 42) * 4;
      return [...png.data.subarray(start, start + 4)];
    };
    assert.deepEqual(readPixel(), [0, 0, 255, 255]);
    assert.equal(point(), "tile");
    await tab.clickAt(42, 21);
    assert.equal(globals["clicked"], "tile");

    (globals["moveDecoration"] as () => void)();
    await tab.pump();
    assert.deepEqual(readPixel(), [255, 0, 0, 255]);
    assert.equal(point(), "decoration");
    await tab.clickAt(42, 21);
    assert.equal(globals["clicked"], "decoration");
  } finally {
    tab.dispose();
  }
});

void test("flex and grid order changes update painted pixels and pointer targets together", async () => {
  for (const display of ["flex", "grid"]) {
    const tab = new TabSession();
    try {
      await tab.loadHtml(`<!doctype html><style>
        body { margin: 0 }
        #stage { display: ${display}; position: relative; width: 100px; height: 50px }
        #overlay { position: absolute; inset: 0; background: red; order: 60 }
        #contents { display: contents }
        #item { width: 100px; height: 50px; order: -1 }
        #target { position: relative; width: 100px; height: 50px; background: blue }
      </style><div id="stage">
        <div id="overlay"></div>
        <div id="contents"><div id="item"><div id="target"></div></div></div>
      </div><script>
        document.getElementById("stage").addEventListener("click", event => { window.clicked = event.target.id; });
        window.point = () => document.elementFromPoint(42, 21).id;
        window.moveItem = () => { document.getElementById("item").style.order = "1"; };
      </script>`, "ordered-items.html", { width: 180, height: 100, devicePixelRatio: 2 });
      const globals = tab.context.globals!;
      const check = async (target: string, rgba: number[]): Promise<void> => {
        const png = decodePng(tab.pngBytes!);
        const start = (42 * png.width + 84) * 4;
        assert.deepEqual([...png.data.subarray(start, start + 4)], rgba, display);
        assert.equal((globals["point"] as () => string)(), target, display);
        await tab.clickAt(42, 21);
        assert.equal(globals["clicked"], target, display);
      };
      await check("overlay", [255, 0, 0, 255]);
      (globals["moveItem"] as () => void)();
      await tab.pump();
      await check("target", [0, 0, 255, 255]);
    } finally {
      tab.dispose();
    }
  }
});

void test("pointer targets follow rotated boxes and rounded overflow clips", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
        body { margin:0 }
        section { position:absolute; top:20px; width:100px; height:100px; background:red }
        #rotate { left:20px }
        #rotate div { position:absolute; left:20px; top:20px; width:60px; height:60px;
          transform:rotate(45deg); background:blue }
        #clip { left:130px }
        aside { width:80px; height:80px; overflow:hidden; border-radius:32px }
        aside div { width:100px; height:100px; background:blue }
      </style>
      <section id="rotate"><div id="diamond"></div></section>
      <section id="clip"><aside><div id="clipped"></div></aside></section>
      <script>
        document.addEventListener("click", e => { window.clicked = e.target.id; });
        window.point = (x, y) => document.elementFromPoint(x, y).id;
      </script>`, "paint-shape.html", { width: 260, height: 150 });
    const globals = tab.context.globals!;
    const point = globals["point"] as (x: number, y: number) => string;
    const probes = [[34, 34, "rotate"], [70, 70, "diamond"], [133, 23, "clip"], [160, 60, "clipped"]] as const;
    for (const [x, y, target] of probes) {
      assert.equal(point(x, y), target);
      await tab.clickAt(x, y);
      assert.equal(globals["clicked"], target);
    }
  } finally {
    tab.dispose();
  }
});

void test("touch contacts retain separate capture, targets, and release state", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><style>
        body { margin: 0; } div { height: 100px; touch-action: none; }
      </style><div id="a"></div><div id="b"></div><script>
        const a = document.getElementById("a"), b = document.getElementById("b");
        window.events = [];
        window.held = () => [a.hasPointerCapture(3), b.hasPointerCapture(4)];
        document.addEventListener("pointerdown", e => events.push([e.target.id, e.pointerId, e.isPrimary, e.isTrusted]));
        for (const type of ["touchstart", "touchmove", "touchend"]) document.addEventListener(type, e => {
          events.push([type, e.target.id, Array.from(e.touches, t => t.identifier),
            Array.from(e.targetTouches, t => t.identifier), e.changedTouches[0].identifier, e.isTrusted]);
        });
        document.addEventListener("click", () => events.push(["click"]));
      </script>`, "contacts.html", { width: 300, height: 260 });
    const globals = tab.context.globals!;
    const held = globals["held"] as () => boolean[];
    await tab.touchAt(20, 36, "down", 0.5, 3);
    await tab.touchAt(60, 130, "down", 0.5, 4);
    assert.equal(JSON.stringify(held()), "[true,true]");
    await tab.touchAt(35, 122, "move", 0.5, 3);
    await tab.touchAt(60, 130, "up", 0, 4);
    assert.equal(JSON.stringify(held()), "[true,false]");
    await tab.touchAt(35, 122, "up", 0, 3);
    assert.equal(JSON.stringify(held()), "[false,false]");
    assert.equal(JSON.stringify(globals["events"]), JSON.stringify([
      ["a", 3, true, true], ["touchstart", "a", [3], [3], 3, true],
      ["b", 4, false, true], ["touchstart", "b", [3, 4], [4], 4, true],
      ["touchmove", "a", [3, 4], [3], 3, true], ["touchend", "b", [3], [], 4, true],
      ["touchend", "a", [], [], 3, true],
    ]));
  } finally {
    tab.dispose();
  }
});

void test("pointer-events all re-enables a control inside an inert hit area", async () => {
  const tab = new TabSession();
  try {
    await tab.loadHtml(`<!doctype html><html><body style="margin:0">
      <div style="pointer-events:none"><button style="display:block;margin:0;pointer-events:all;width:100px;height:40px"
      onclick="document.body.dataset.selected='cover'">Recommended video</button></div>
      </body></html>`, "covers.html", { width: 600, height: 400 });
    await tab.clickAt(45, 12);
    assert.equal([...tab.page!.dom.nodes.values()].find((node) => node.tag === "body")?.attrs?.get("data-selected"), "cover");
  } finally {
    tab.dispose();
  }
});

void test("TabSession home render and link hit-test", async () => {
  const tab = new TabSession();
  const frame = await tab.navigate("engine://home", { viewport: { width: 900, height: 700 } });
  assert.equal(frame.url, "engine://home");
  assert.ok(frame.pngBase64.length > 100);
  assert.ok(frame.width >= 900);
  assert.equal(tab.viewport.width, 900);
  assert.equal(frame.engine, "fine");
  assert.ok(frame.scriptsRun >= 1);

  let found: { x: number; y: number; href: string } | null = null;
  for (let y = 0; y < frame.height; y += 8) {
    for (let x = 0; x < Math.min(frame.width, 500); x += 8) {
      const hit = tab.hitTestAt(x, y);
      if (hit.href !== null) {
        found = { x, y, href: hit.href };
        break;
      }
    }
    if (found !== null) break;
  }
  assert.ok(found !== null, "expected a link hit on the home page");
  const click = await tab.clickAt(found.x, found.y);
  assert.equal(click.navigated, true);
  assert.ok(click.frame.url.length > 0);
});

void test("TabSession demo navigation runs scripts", async () => {
  const tab = new TabSession();
  const frame = await tab.navigate("engine://demo");
  assert.equal(frame.url, "engine://demo");
  assert.match(frame.title, /demo/i);
  assert.ok(frame.scriptsRun >= 1);
  assert.equal(frame.scriptError, null);
});

void test("TabSession live page drains timers via FineSession", async () => {
  const tab = new TabSession();
  const frame = await tab.navigate("engine://live", { viewport: { width: 900, height: 700 } });
  assert.equal(frame.url, "engine://live");
  assert.ok(frame.scriptsRun >= 1);
  assert.ok(frame.mutations >= 1, "expected DOM mutations from live script");
  assert.equal(frame.scriptError, null);
});

void test("TabSession viewport relayout grows canvas", async () => {
  const tab = new TabSession();
  await tab.navigate("engine://home", { viewport: { width: 800, height: 600 } });
  const small = tab.frame;
  assert.ok(small !== null);
  const grown = await tab.applyViewport({ width: 1200, height: 800 });
  assert.ok(grown !== null);
  assert.ok(grown.width >= 1200);
  assert.equal(tab.viewport.width, 1200);
});

void test("keepAlive page pumps guest timers into new frames", async () => {
  const tab = new TabSession();
  const html = `<!doctype html><html><body><div id="out">0</div><script>
      var n = 0;
      setInterval(function () { n += 1; document.getElementById("out").textContent = String(n); }, 30);
    </script></body></html>`;
  await tab.navigate(html, { viewport: { width: 600, height: 400 }, keepAlive: true });
  const before = tab.page;
  assert.ok(before !== null);
  assert.ok(before.runtime !== undefined, "keepAlive navigate must expose a runtime");
  const baseline = before.runtime.mutations();

  await new Promise((resolve) => setTimeout(resolve, 120));
  const first = await tab.pump(3, { settleMs: 120, idleStop: false });
  assert.ok(first.frames >= 1);
  assert.ok(first.frameRev > (before.frameRev ?? 1));
  assert.equal(tab.page?.runtime, before.runtime);
  assert.ok(before.runtime.mutations() > baseline, "pumping must run the due guest interval");

  // The interval text must have actually changed: find the #out node and check
  // its text is now a positive integer (it started as "0").
  let outText: string | null = null;
  const nodes = tab.page?.dom.nodes;
  if (nodes !== undefined) {
    for (const node of nodes.values()) {
      if (node.kind === "element" && node.tag === "div" && node.attrs?.get("id") === "out") {
        for (const child of node.children) {
          const t = nodes.get(child);
          if (t?.text !== undefined) outText = t.text;
        }
      }
    }
  }
  assert.ok(outText !== null && outText !== "0" && Number(outText) > 0, "interval must have ticked");
  assert.ok((tab.page?.pngBytes.byteLength ?? 0) > 100);
});

void test("native background pumps leave an input turn between queued document tasks", async (t) => {
  const tab = new TabSession(1, undefined, undefined, undefined, undefined, undefined, true);
  t.after(() => tab.dispose());
  await tab.navigate(`<!doctype html><button style="width:100px;height:40px" onclick="window.inputAt = order.length">Open</button>
    <script>
      window.order = [];
      window.startTasks = () => {
        for (let index = 0; index < 24; index += 1) {
          setTimeout(() => {
            const until = Date.now() + 3;
            while (Date.now() < until) {}
            order.push(index * 2);
            Promise.resolve().then(() => order.push(index * 2 + 1));
          }, 0);
        }
      };
    </script>`, { viewport: { width: 800, height: 600 }, keepAlive: true });
  const globals = tab.context.globals as { order: number[]; startTasks: () => void; inputAt?: number };
  globals.startTasks();
  await tab.pump(1, { settleMs: 8 });
  assert.ok(globals.order.length > 0 && globals.order.length < 48);
  assert.equal(globals.order.length % 2, 0);
  assert.equal((await tab.clickAt(20, 20)).hit.tag, "button");
  assert.ok(globals.inputAt !== undefined && globals.inputAt < 48);
  for (let turn = 0; turn < 32 && globals.order.length < 48; turn += 1) {
    await tab.pump(1, { settleMs: 8 });
  }
  assert.deepEqual([...globals.order], Array.from({ length: 48 }, (_, index) => index));
});
