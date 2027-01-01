import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TabSession } from "../packages/app/dist/tab-session.js";
import { LocalStorageRegistry } from "../packages/app/dist/local-storage.js";

const suite = JSON.parse(await readFile(new URL("../docs/sites/journeys.json", import.meta.url), "utf8"));
const viewport = suite.viewports.desktop;
const output = process.argv[2] ?? "site-tasks.json";
const report = { started: new Date().toISOString(), viewport, tasks: {} };
const save = () => writeFile(output, JSON.stringify(report, null, 2) + "\n");
const starts = new Map(suite.cases.map(entry => [entry.id, entry.url]));
starts.set("rust-book", "https://doc.rust-lang.org/book/ch01-02-hello-world.html");

function find(tab, selector) {
  return selector.split(" >>> ").reduce((root, key, i) =>
    (i ? root?.shadowRoot : root)?.querySelector(key), tab.context.globals?.document);
}

async function wait(tab, check, message) {
  const until = performance.now() + 12000;
  do {
    const value = check();
    if (value) return value;
    await tab.pump(1, { settleMs: 150 });
    await delay(70);
  } while (performance.now() < until);
  throw new Error(message);
}

async function click(tab, selector) {
  const node = await wait(tab, () => find(tab, selector), "Missing " + selector);
  let rect = node.getBoundingClientRect();
  if (rect.top < 0 || rect.bottom > viewport.height) {
    await tab.scrollBy(0, rect.top - viewport.height * 0.4, { settle: true });
    rect = node.getBoundingClientRect();
  }
  const x = (Math.max(0, rect.left) + Math.min(viewport.width, rect.right)) / 2;
  const y = (Math.max(0, rect.top) + Math.min(viewport.height, rect.bottom)) / 2;
  if (!rect.width || !rect.height || x < 0 || y < 0 || x >= viewport.width || y >= viewport.height) throw new Error("Target outside viewport");
  return tab.clickAt(x, y);
}

async function readSelection(tab, task, mode) {
  const selector = mode === "rust-book" ? "main p" : "#mw-content-text p";
  const doc = tab.context.globals.document;
  const paragraph = await wait(tab, () => Array.from(doc.querySelectorAll(selector)).find(p =>
    p.textContent.trim().length > 50 && p.getBoundingClientRect().width > 150), "Missing paragraph");
  await tab.scrollBy(0, Math.max(0, paragraph.getBoundingClientRect().top - 180), { settle: true });
  const range = doc.createRange();
  range.selectNodeContents(paragraph);
  const rect = Array.from(range.getClientRects()).find(box => box.width > 80 && box.top > 0 && box.bottom < viewport.height);
  if (!rect) throw new Error("No visible text range");
  const x = rect.left + 2, end = Math.min(rect.right - 2, x + 140), y = rect.top + rect.height / 2;
  await tab.pointerButtonAt(x, y, "down");
  await tab.movePointer(end, y);
  await tab.pointerButtonAt(end, y, "up");
  const selection = doc.getSelection().toString();
  const copied = (await tab.clipboard("copy")).text;
  const normalized = s => s.replace(/\s+/g, "");
  task.selection = { x, end, y, length: selection.length, copied: copied === selection,
    inParagraph: normalized(paragraph.textContent).includes(normalized(selection)) };
  if (!selection.trim() || !task.selection.copied || !task.selection.inParagraph) throw new Error("Selection and copy diverged");
  const before = paragraph.getBoundingClientRect().top;
  await tab.wheelAt(x, y, 0, 450);
  task.scroll = before - paragraph.getBoundingClientRect().top;
  if (task.scroll <= 0 || doc.getSelection().toString() !== selection) throw new Error("Reading position or selection lost");
}

async function product(tab, task) {
  await click(tab, ".side_categories a[href*='travel_2']");
  const title = await wait(tab, () => find(tab, ".product_pod h3 a"), "Missing product");
  const url = new URL(title.getAttribute("href"), tab.url).href;
  const expected = title.getAttribute("title");
  task.category = find(tab, "h1")?.textContent.trim();
  if (task.category !== "Travel" || !expected || new URL(url).origin !== new URL(tab.url).origin) throw new Error("Invalid category");
  await click(tab, ".product_pod .image_container a");
  await wait(tab, () => find(tab, ".carousel-inner img")?.naturalWidth > 0, "Missing cover");
  task.detail = tab.url === url && find(tab, ".product_main h1")?.textContent.trim() === expected;
  if (!task.detail) throw new Error("Wrong product");
  await tab.back();
  task.back = find(tab, ".product_pod h3 a")?.getAttribute("title") === expected;
  if (!task.back) throw new Error("Wrong category after return");
}

async function run(mode, task) {
  const profile = await mkdtemp(join(tmpdir(), "shia-site-"));
  const path = join(profile, "storage.json");
  let registry = new LocalStorageRegistry(path);
  let tab = new TabSession(1, registry);
  const url = starts.get(mode);
  const load = async () => {
    await tab.navigate(url, { viewport, keepAlive: true });
    const keys = [url, tab.url, tab.page?.url].filter(Boolean).map(value => new URL(value).href.split("#")[0]);
    const response = tab.network.events.findLast(e => keys.includes(e.url.split("#")[0]) && e.status === 200);
    task.status = response?.status;
    task.path = new URL(tab.url).pathname;
    if (!response) task.requestPaths = tab.network.events.slice(0, 4).map(e => [new URL(e.url).pathname, e.status]);
    if (task.status !== 200) throw new Error("Navigation failed");
  };
  try {
    await load();
    if (mode === "books") return await product(tab, task);
    if (!mode.startsWith("todo-")) return await readSelection(tab, task, mode);
    const shadow = mode === "todo-components";
    const control = shadow ? "todo-app >>> todo-topbar >>> input.new-todo-input" : ".new-todo";
    const item = shadow ? "todo-app >>> todo-list >>> todo-item >>> .todo-item-text" : ".todo-list li label";
    const text = "Shia 本地保存 42";
    const { editable } = await click(tab, control);
    if (!editable) throw new Error("Missing editable focus");
    await tab.insertText(editable.nodeId, text);
    await tab.pressKey("Enter", "Enter");
    const saved = () => find(tab, item)?.textContent.trim() === text && find(tab, item)?.getBoundingClientRect().width > 0;
    task.added = await wait(tab, saved, "Missing added item");
    const origin = new URL(tab.url).origin;
    const stored = () => registry.snapshotArea(origin).some(([,value]) => value.includes(text));
    const deadline = performance.now() + 3000;
    while (!shadow && !stored() && performance.now() < deadline) {
      await tab.pump(1, { settleMs: 180 });
      await delay(100);
    }
    task.persisted = stored();
    task.entries = registry.snapshotArea(origin).length;
    registry.flush();
    tab.dispose();
    registry = new LocalStorageRegistry(path);
    task.loadedFromDisk = stored();
    tab = new TabSession(2, registry);
    await load();
    if (shadow) {
      await wait(tab, () => find(tab, control)?.getBoundingClientRect().width > 0, "Component failed to initialize on reopen");
      await tab.pump(2, { settleMs: 200 });
      task.emptyOnReopen = !find(tab, item);
      if (!task.emptyOnReopen || task.persisted) throw new Error("Expected an in-memory list");
    } else {
      if (!task.persisted || !task.loadedFromDisk) throw new Error("Local storage write did not survive reopening");
      task.reopened = await wait(tab, saved, "Missing item after reopening");
    }
  } finally {
    task.title = tab.title;
    const scripts = tab.page?.scripts;
    if (scripts) task.scripts = { loaded: scripts.scriptsLoaded, failed: scripts.scriptsFailed, modules: scripts.modulesEvaluated,
      error: scripts.error?.slice(0, 160) };
    task.failedRequests = tab.network.events.filter(e => e.status >= 400 || !e.status)
      .map(e => ({ path: new URL(e.url).pathname, status: e.status })).slice(0, 8);
    tab.dispose();
    await rm(profile, { force: true, recursive: true });
  }
}

const modes = ["rust-book", "wiki-zh", "books", "todo-components", "todo-persistence"];
for (const mode of process.argv.length > 3 ? process.argv.slice(3) : modes) {
  if (!modes.includes(mode)) throw new Error("Unknown site task");
  const task = report.tasks[mode] = {};
  try { await run(mode, task); task.ok = true; }
  catch (error) { task.ok = false; task.error = String(error).slice(0, 180); process.exitCode = 1; }
  await save();
  console.log(mode, task);
}
