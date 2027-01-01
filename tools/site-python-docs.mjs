import { readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { TabSession } from "../packages/app/dist/tab-session.js";

const suite = JSON.parse(await readFile(new URL("../docs/sites/journeys.json", import.meta.url), "utf8"));
const viewport = suite.viewports.desktop;
const start = suite.cases.find(entry => entry.id === "python-docs").url;
const output = process.argv[2] ?? "python-docs-results.json";
const tab = new TabSession();
const report = { started: new Date().toISOString(), viewport, steps: [] };
const save = () => writeFile(output, JSON.stringify(report, null, 2) + "\n");
const document = () => tab.context.globals?.document;
function visible(selector) {
  for (const node of document()?.querySelectorAll(selector) ?? []) {
    const { left, top, right, bottom } = node.getBoundingClientRect();
    const x0 = Math.max(0, left), y0 = Math.max(0, top);
    const x1 = Math.min(viewport.width, right), y1 = Math.min(viewport.height, bottom);
    if (x0 < x1 && y0 < y1) return { node, x: (x0 + x1) / 2, y: (y0 + y1) / 2 };
  }
}
async function wait(id, check) {
  const until = performance.now() + 18000;
  let result = check();
  while (!result && performance.now() < until) {
    await tab.pump(1, { settleMs: 160 });
    result = check();
    if (!result) await delay(80);
  }
  const url = new URL(tab.url);
  const status = tab.network.events.findLast(e => e.url.split("#")[0] === tab.url.split("#")[0] && e.status)?.status;
  report.steps.push({ id, url: url.origin + url.pathname, status, title: tab.title, ok: !!result });
  await save();
  if (!result) throw new Error("Missing " + id);
  return result;
}
async function click(target) {
  const { hit, editable } = await tab.clickAt(target.x, target.y);
  report.steps.at(-1).click = { x: target.x, y: target.y, tag: hit.tag };
  return editable;
}

try {
  await tab.navigate(start, { keepAlive: true, viewport });
  const control = await wait("pathlib", () => visible("select.version-select"));
  const select = await click(control);
  const option = select?.choices?.find(row => !row.disabled && !row.selected && /^3\.1[34]\b/.test(row.label));
  if (!option) throw new Error("Missing alternate Python version");
  const version = option.label.match(/^3\.\d+/)[0];
  report.version = version;
  await tab.commitSelect(select.nodeId, option.id);
  const search = await wait("version", () => new URL(tab.url).pathname === "/" + version + "/library/pathlib.html" &&
    document()?.querySelector("h1")?.textContent.includes("pathlib") && visible("input[name=q]"));
  const input = await click(search);
  if (!input) throw new Error("Search did not receive focus");
  await tab.commitText(input.nodeId, "zipfile");
  await tab.pressKey("Enter", "Enter");
  const result = await wait("search", () => new URL(tab.url).searchParams.get("q") === "zipfile" &&
    visible('#search-results a[href*="library/zipfile.html"]'));
  const target = new URL(result.node.getAttribute("href"), tab.url);
  const resultsUrl = tab.url;
  if (target.origin !== new URL(start).origin) throw new Error("Unexpected result origin");
  await click(result);
  await wait("detail", () => tab.url.split("#")[0] === target.href.split("#")[0] &&
    document()?.querySelector("h1")?.textContent.includes("zipfile"));
  await tab.back();
  await wait("back", () => tab.url === resultsUrl && visible('#search-results a[href*="library/zipfile.html"]'));
  report.result = "returned-to-search";
} catch (error) {
  report.result = "incomplete";
  report.reason = String(error).slice(0, 160);
  process.exitCode = 1;
} finally {
  tab.dispose();
  await save();
  console.log(report.result, report.reason ?? "");
}
