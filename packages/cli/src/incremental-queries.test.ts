import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_MEDIA_ENVIRONMENT } from "@browser-engine/css-parser";
import { FineSession } from "./fine.js";
import { buildDocumentApi, runScript } from "./script.js";
import vm from "node:vm";

const view = { width: 800, height: 600, scrollX: 0, scrollY: 0, scrollOffsets: undefined };

void test("incremental class indices isolate live collections, snapshots and document order", () => {
  const session = new FineSession("<main>" + '<i class="row"></i>'.repeat(700) + "</main><i></i>");
  runScript(session, `
    const root = document.querySelector("main");
    const nodes = Array.from(root.getElementsByTagName("i"));
    const live = root.getElementsByClassName("chosen");
    const pair = root.getElementsByClassName("chosen row chosen");
    const check = (ok, message) => { if (!ok) throw new Error(message) };
    check(!live.length && !pair.length && !root.querySelectorAll("i.chosen.row").length, "empty");
    for (const i of [0, 31, 32, 63, 255, 699]) nodes[i].className = "chosen row";
    const rows = root.querySelectorAll(".row");
    nodes[32].id = "target";
    const before = root.querySelectorAll(".chosen");
    const compound = root.querySelectorAll("i.chosen.row");
    check(live.namedItem("target") === nodes[32] && live.item(3) === nodes[63], "initial rank");
    nodes[31].className = "row chosen\\u00a0a";
    const names = nodes[31].classList;
    check(names === nodes[31].classList && !names.contains("chosen") && names.contains("chosen\\u00a0a"), "token boundaries");
    nodes[32].classList.remove("chosen");
    nodes[64].className = "row\\tchosen";
    root.className = "chosen";
    document.getElementsByTagName("i")[700].className = "chosen";
    check(live.length === 5 && pair.length === 5 && live[2] === nodes[64] && !live.namedItem("target"), "updated ranks");
    check(before[2] === nodes[32] && compound.item(1) === nodes[31] && before.length === 6, "snapshot");
    check(root.matches(":has(> i.row.chosen)") && !root.matches(":has(> b.chosen)"), "projected relation");
    const again = root.querySelectorAll("i.chosen.row");
    check(again.length === 5 && again[2] === nodes[64] && root.querySelector("i.chosen.row") === nodes[0], "compiled selector");
    const large = root.querySelectorAll(".row");
    nodes[690].className = "other";
    check(root.querySelectorAll(".row").length === 699 && large[690] === nodes[690] && rows.length === 700, "copy on write");
    for (let i = 0; i < 257; i++) nodes[i].className = "row chosen";
    check(live.length === 258 && pair.length === 258 && again.length === 5, "journal gap");
    root.prepend(nodes[699]);
    check(live[0] === nodes[699] && pair[1] === nodes[0], "tree order");
    const child = nodes[699];
    child.remove();
    child.className = "row";
    check(live[0] === nodes[0] && compound[5] === child, "detached snapshot");
    root.remove();
    nodes[0].className = "row";
    check(live[0] === nodes[1] && live.length === 256, "detached root");
  `);
});

void test("incremental relational selectors distinguish direct children and descendants through moves", () => {
  const session = new FineSession('<!doctype html><style>main{width:400px}main:has(.hit){width:300px}' +
    'main:has(> section.row.hit){width:200px}</style><main>' + '<section class="row"><b></b></section>'.repeat(320) + '</main>');
  const main = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
  const child = main.children[299]!;
  const inner = session.dom.nodes.get(child)!.children[0]!;
  const width = () => session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0).compute(main.id)["width"];
  assert.equal(width(), 400);
  session.setClassName(inner, "hit");
  assert.equal(width(), 300);
  session.setClassName(child, "row hit");
  assert.equal(width(), 200);
  session.setClassName(child, "row");
  assert.equal(width(), 300);
  session.removeChild(child, inner);
  assert.equal(width(), 400);
  session.appendChild(main.id, inner);
  assert.equal(width(), 300);
  session.removeAttribute(inner, "class");
  assert.equal(width(), 400);
});

void test("incremental flow handles sparse filters, dense filters, positional rules and metadata", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}.row{display:flex;height:20px;column-gap:4px}' +
    '.row:nth-child(even){height:24px}.row.open{height:36px}.row.off{display:none}' +
    '.label{width:40px}.score{width:16px}.open .score{width:32px}</style><main>' +
    Array.from({length: 320}, (_, i) => '<section id="id' + i + '" data-key="' + i + '" class="row k' + i +
      '">\n<span class="label"></span><!--gap--> <span class="score"></span></section>').join("") + '</main>');
  const main = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
  const box = (id: typeof main.id) => session.measureFlowBox(id, view)!.borderBox;
  const heights: number[] = main.children.map((_, i) => i % 2 ? 24 : 20);
  const check = () => {
    let top = 0;
    for (let i = 0; i < heights.length; i++) {
      const row = box(main.children[i]!);
      assert.equal(row.y, heights[i] ? top : 0);
      assert.equal(row.height, heights[i]);
      top += heights[i]!;
    }
    assert.equal(box(main.id).height, top);
  };
  const set = (i: number, flag: string) => {
    session.setClassName(main.children[i]!, "k" + i + " row " + flag);
    heights[i] = flag === "open" ? 36 : flag === "off" ? 0 : i % 2 ? 24 : 20;
  };
  check();
  set(31, "off");
  set(32, "open");
  const last = session.dom.nodes.get(main.children[32]!)!.children.at(-1)!;
  assert.equal(box(last).width, 32);
  assert.equal(box(last).x, 44);
  check();
  for (let i = 0; i < heights.length; i++) set(i, "off");
  check();
  assert.equal(box(last).width, 0);
  for (let i = 0; i < heights.length; i++) set(i, "");
  check();
  assert.equal(box(last).width, 16);
});

void test("incremental row keys keep selector-visible attributes and distinct class spellings", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}section{display:flex;height:10px}' +
    '[class="item hot"]{height:20px}section[data-wide]{height:30px}#last{height:40px}</style><main>' +
    '<section class="item hot"></section>'.repeat(40) +
    '<section class="hot item"></section><section data-wide></section><section id="last"></section></main>');
  const main = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
  const height = () => session.measureFlowBox(main.id, view)!.height;
  assert.equal(height(), 880);
  session.setClassName(main.children[0]!, "hot item");
  assert.equal(height(), 870);
  session.removeAttribute(main.children[41]!, "data-wide");
  assert.equal(height(), 850);
});

void test("compiled subjects distinguish link presence, attribute values and ancestor selectors", () => {
  const session = new FineSession('<!doctype html><style>a{width:1px}a:any-link{width:4px}' +
    '.x{height:11px}.special .x{height:22px}a[href="other"]{width:6px}</style>' +
    '<div><a class=x href="one"></a><a class=x></a></div><div class=special><a class=x href="other"></a></div>' +
    '<div><a href="two"></a><a href="other"></a></div>');
  const links = [...session.dom.nodes.values()].filter(n => n.tag === "a");
  const read = () => {
    const { compute } = session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0);
    return links.map(n => compute(n.id)["width"]);
  };
  assert.deepEqual(read(), [4, 1, 6, 4, 6]);
  assert.equal(session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0).compute(links[2]!.id)["height"], 22);
  session.removeAttribute(links[0]!.id, "href");
  session.setAttribute(links[1]!.id, "href", "other");
  assert.deepEqual(read(), [1, 6, 6, 4, 6]);
});

void test("fixed block measurements reject nested content even with a cached sibling style", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}.row{height:16px}.row.high{height:24px}</style>' +
    '<main>' + '<div class="row">text</div>'.repeat(80) + '</main>');
  const main = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
  assert.equal(session.measureFlowBox(main.id, view)?.height, 1280);
  session.setClassName(main.children[2]!, "row high");
  assert.equal(session.measureFlowBox(main.children[3]!, view)?.borderBox.y, 56);
  session.appendChild(main.children[6]!, session.createElement("div"));
  assert.equal(session.measureFlowBox(main.id, view), undefined);
});

void test("compiled flex dimensions respect winner order, positional styles and all child constraints", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}.list{width:480px}.card{display:flex;height:32px}' +
    '.card:nth-child(even){background:#eee}.card.open{height:60px}.card .score{width:39px}' +
    '.list .open .score{width:64px;color:red}.score{width:20px}.score[data-special]{width:75px}</style>' +
    '<main class="list">' + '<section class="card"><span data-key="x" class="score">8</span></section>'.repeat(60) + '</main>');
  const main = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
  const item = (i: number) => session.dom.nodes.get(main.children[i]!)!.children[0]!;
  assert.equal(session.measureFlowBox(main.id, view)?.height, 1920);
  for (const index of [1, 4, 9]) {
    session.setClassName(main.children[index]!, "card open");
    assert.equal(session.measureFlowBox(item(index), view)?.width, 64);
    assert.equal(session.measureFlowBox(main.id, view)?.height, 1948);
    session.setClassName(main.children[index]!, "card");
    assert.equal(session.measureFlowBox(item(index), view)?.width, 39);
  }
  session.setAttribute(item(6), "data-special", "");
  assert.equal(session.measureFlowBox(item(6), view)?.width, 75);
  const tree = session.layoutSnapshot(view);
  const cells = new Map([...tree.fragments.values()].map(f => [f.node, f.box.width]));
  assert.equal(cells.get(item(5)), 39);
  assert.equal(cells.get(item(6)), 75);
  assert.equal(cells.get(item(7)), 39);
});

void test("initial binding order follows the active tree and falls back after insertion", () => {
  const session = new FineSession('<!doctype html><style>main{display:block}</style><script></script><main>' +
    '<section><template><input autofocus><select></select></template>' + '<b></b>'.repeat(72) +
    '<details open></details><input autofocus><script></script><select></select></section></main>');
  const bindings = session.initialBindingNodes!;
  assert.deepEqual(bindings.map(id => session.dom.nodes.get(id)?.tag), ["script", "details", "input", "script", "select"]);
  const main = [...session.dom.nodes.values()].find(node => node.tag === "main")!;
  session.appendChild(main.id, session.createElement("select"));
  assert.equal(session.initialBindingNodes, undefined);
});

void test("intrinsic line widths preserve collapsed spaces across inline spans and language changes", () => {
  const session = new FineSession('<!doctype html><style>div{width:max-content}span{word-spacing:3px}</style>' +
    '<div><span lang=en>alpha beta</span> \n <span>gamma</span> </div>' +
    '<div><span lang=en style="unicode-bidi:embed">alpha beta</span> \n <span>gamma</span> </div>');
  const ids = [...session.dom.nodes.values()].filter(node => node.tag === "div").map(node => node.id);
  const widths = [...session.layoutSnapshot(view).fragments.values()].filter(f => ids.includes(f.node)).map(f => f.box.width);
  assert.equal(widths.length, 2);
  assert.ok(widths[0]! > 0);
  assert.equal(widths[0], widths[1]);
});

void test("compiled flex class switches guard the winning height and dependent child widths", () => {
  for (const [extra, height] of [
    ["", 46], [".grid .tile:nth-child(even){height:35px}", 35],
    [".tile{height:17px!important}", 17], [".raised{height:59px!important}", 59],
  ] as const) {
    const session = new FineSession('<!doctype html><style>body{margin:0}.grid{width:410px}' +
      '.grid .tile{display:flex;height:25px}.grid .tile.raised{height:46px}.grid .tile:nth-child(even){background:#eee}' +
      '.grid .tile .number{width:18px}.page .grid .raised .number{width:88px}' + extra + '</style>' +
      '<body class="page"><main class="grid">' +
      '<section class="tile"><span class="number">12</span></section>'.repeat(32) + '</main>');
    const main = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
    const row = main.children[1]!;
    const number = session.dom.nodes.get(row)!.children[0]!;
    const before = session.measureFlowBox(main.id, view)!.height;
    const old = session.measureFlowBox(row, view)!.height;
    session.setClassName(row, "tile raised");
    assert.equal(session.measureFlowBox(number, view)?.width, 88);
    assert.equal(session.measureFlowBox(row, view)?.height, height);
    assert.equal(session.measureFlowBox(main.id, view)?.height, before - old + height);
    session.setClassName(row, "tile");
    assert.equal(session.measureFlowBox(number, view)?.width, 18);
    assert.equal(session.measureFlowBox(main.id, view)?.height, before);
    session.setClassName(main.parent!, "other");
    session.setClassName(row, "raised tile");
    assert.equal(session.measureFlowBox(number, view)?.width, 18);
  }
});

void test("compiled table descendants preserve parent styles, tag alternatives and structural changes", () => {
  const session = new FineSession('<!doctype html><style>:is(td, th) :where(ul, ol) {width:82px}' +
    ':is(ul,ol) :is(ul,ol){width:46px}td:last-child a{height:13px}th a{height:16px}</style>' +
    '<table><tr><td><ul><li><a href="x">x</a><ol><li>y</li></ol></li></ul></td>' +
    '<th><ul><li><a href="y">y</a></li></ul></th></tr></table>');
  const nodes = [...session.dom.nodes.values()];
  const lists = nodes.filter(n => n.tag === "ol" || n.tag === "ul");
  const links = nodes.filter(n => n.tag === "a");
  const read = () => {
    const { compute } = session.layoutStyles(DEFAULT_MEDIA_ENVIRONMENT, 0);
    for (const n of session.dom.nodes.values()) if (n.kind === "element" || n.kind === "text") compute(n.id);
    return [...lists.map(n => compute(n.id)["width"]), ...links.map(n => compute(n.id)["height"])];
  };
  assert.deepEqual(read(), [82, 46, 82, "auto", 16]);
  session.appendChild(nodes.find(n => n.tag === "tr")!.id, nodes.find(n => n.tag === "td")!.id);
  assert.deepEqual(read(), [82, 46, 82, 13, 16]);
});

void test("projected flex columns preserve observer values, metadata and changes to live child classes", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}.rows{width:300px}.rows .line{display:flex;height:18px}' +
    '.rows .line.large{height:36px}.rows .line .value{width:31px}.rows .large .value{width:70px}' +
    '.rows .large .other{width:47px}</style><main class="rows">' +
    '<section class="line"><span class="value">x</span></section>'.repeat(32) +
    '<section class="line" data-k="last"><span class="value">y</span></section></main>');
  const main = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
  const row = main.children[9]!;
  const child = session.dom.nodes.get(row)!.children[0]!;
  const last = main.children.at(-1)!;
  const old: (string | null)[] = [];
  const stop = session.onMutation(m => { if (m.attributeName === "class") old.push(m.oldValue); });
  assert.equal(session.measureFlowBox(main.id, view)?.height, 594);
  session.setClassName(row, "line large");
  assert.equal(session.measureFlowBox(child, view)?.width, 70);
  session.setClassName(child, "other");
  assert.equal(session.measureFlowBox(child, view)?.width, 47);
  session.setClassName(row, "line");
  session.setClassName(last, "line large");
  assert.equal(session.dom.nodes.get(last)?.attrs?.get("data-k"), "last");
  assert.equal(session.measureFlowBox(main.id, view)?.height, 612);
  assert.deepEqual(old, ["line", "value", "line large", "line"]);
  stop();
});

void test("compiled flex width validates column order, duplicate cells and available width", () => {
  for (const width of [280, 175, 110]) {
    const cell = '<span class="key">a</span>';
    const value = '<span class="value">1</span>';
    const session = new FineSession('<!doctype html><style>body{margin:0}.rows{width:' + width +
      'px}.rows .line{display:flex;column-gap:5px;height:18px}.rows .line.large{height:36px}.rows .line .key{width:50px}' +
      '.rows .line .value{width:30px}.rows .large .value{width:70px}</style><main class="rows">' +
      ('<section class="line">' + cell + cell + value + '</section>').repeat(32) +
      '<section class="line">' + value + cell + cell + '</section></main>');
    const main = [...session.dom.nodes.values()].find(n => n.tag === "main")!;
    assert.equal(session.measureFlowBox(main.id, view, true)?.height, 594);
    for (const [i, column] of [[1, 2], [32, 0]] as const) {
      const row = main.children[i]!;
      const target = session.dom.nodes.get(row)!.children[column]!;
      session.setClassName(row, "line large");
      const item = session.measureFlowBox(target, view);
      assert.deepEqual(item && [item.x, item.y, item.width, item.height],
        width === 280 ? [column * 55, i * 18, 70, 36] : undefined);
      assert.equal(session.measureFlowBox(target, view, true)?.width, width === 280 ? 70 : undefined);
      session.setClassName(row, "line");
    }
  }
});

void test("measured flex class writes notify observers and live lists through the script bridge", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}.grid{width:300px}.grid .row{display:flex;height:20px}' +
    '.grid .row.active{height:40px}.grid .row .n{width:41px}.grid .active .n{width:51px}</style>' +
    '<main class="grid">' + '<section class="row"><span class="n">one</span></section>'.repeat(48) + '</main>');
  const api = buildDocumentApi(session, { geometryMode: "cached", viewport: () => view });
  try {
    const result: unknown = vm.runInNewContext(`
      const root = document.querySelector("main"), row = root.children[3], n = row.firstElementChild;
      const list = root.getElementsByClassName("active");
      const observer = new MutationObserver(() => {});
      observer.observe(root, {subtree:true,attributes:true,attributeOldValue:true});
      const result = [root.offsetHeight, list.length];
      row.className = "row active";
      result.push(n.offsetWidth, root.offsetHeight, list.length, list.item(0) === row);
      row.className = "row";
      result.push(list.length, root.offsetHeight, n.offsetWidth);
      result.push(observer.takeRecords().map(r => [r.target === row, r.attributeName, r.oldValue]));
      observer.disconnect();
      JSON.stringify(result);
    `, { document: api.document, ...api.globals });
    assert.equal(result, JSON.stringify([960, 0, 51, 980, 1, true, 0, 960, 41,
      [[true, "class", "row"], [true, "class", "row active"]]]));
  } finally {
    api.disposeDocumentResources();
  }
});

void test("indented flex rows preserve offsets through sparse edits, gaps and dense promotion", () => {
  for (const irregular of [false, true]) {
    const rows = Array.from({ length: 160 }, (_, i) =>
      (irregular && i === 67 ? '<!--extra-->' : '') +
      '\n<section class="line">\n<span class="key">k</span><!--gap--> <span class="value">v</span>\n</section>');
    const session = new FineSession('<!doctype html><style>body{margin:0}.rows{width:200px}' +
      '.rows .line{display:flex;height:20px;column-gap:5px}.rows .line.large{height:36px}' +
      '.rows .line .key{width:50px}.rows .line .value{width:30px}.rows .large .value{width:70px}</style>' +
      '<main class="rows"><!--start-->' + rows.join("") + '\n<!--end--></main>');
    const main = [...session.dom.nodes.values()].find(node => node.tag === "main")!;
    const lines = [...session.dom.nodes.values()].filter(node => node.tag === "section");
    const measure = (id: typeof main.id) => session.measureFlowBox(id, view)!;
    assert.equal(measure(main.id).height, 3200);
    for (let i = 0; i < 24; i++) {
      const row = lines[i * 4]!;
      session.setClassName(row.id, "line large");
      const item = measure(row.children[4]!);
      assert.deepEqual([item.x, item.y, item.width, item.height], [55, i * 96, 70, 36]);
      assert.equal(measure(lines[159]!.id).y, 3180 + (i + 1) * 16);
    }
    for (let i = 0; i < 24; i++) session.setClassName(lines[i * 4]!.id, "line");
    assert.equal(measure(main.id).height, 3200);
    assert.equal(measure(lines[159]!.id).y, 3180);
  }
});

void test("compiled flex columns survive independent row edits and intervening height reads", () => {
  const session = new FineSession('<!doctype html><style>body{margin:0}.list{width:300px}.list .row{display:flex;height:18px}' +
    '.list .row.large{height:30px}.list .row .key{width:22px}.list .row .value{width:26px}' +
    '.list .large .value{width:65px}.list .large .other{width:35px}</style>' +
    '<main class="list">' + '<section class="row"><span class="key">a</span><span class="value">b</span></section>'.repeat(96) + '</main>');
  const owner = [...session.dom.nodes.values()].find(node => node.tag === "main")!;
  const first = owner.children[8]!, second = owner.children[51]!;
  const value = session.dom.nodes.get(first)!.children[1]!;
  const measure = (id: typeof first) => session.measureFlowBox(id, view)!.borderBox;
  assert.equal(measure(owner.id).height, 1728);
  session.setClassName(first, "row large");
  session.setClassName(second, "row large");
  assert.equal(measure(owner.id).height, 1752);
  assert.equal(measure(second).y, 930);
  assert.equal(measure(value).width, 65);
  assert.equal(measure(value).x, 22);
  session.setClassName(value, "other");
  assert.equal(measure(value).width, 35);
  session.setAttribute(second, "data-item", "preserved");
  session.setClassName(second, "row");
  assert.equal(session.dom.nodes.get(second)?.attrs?.get("data-item"), "preserved");
  session.setClassName(first, "row");
  assert.equal(measure(owner.id).height, 1728);
});
