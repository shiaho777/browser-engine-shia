import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { arch, cpus, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";

const cli = new URL("../../packages/cli/", import.meta.url);
const baseline = process.env.SHIA_BASELINE;
const fixturePath = process.env.SHIA_DOCUMENT;
const files = ["cli/dist/script", "cli/dist/fine", "cascade/dist/index", "cascade/dist/rule-index", "layout/dist/index"];
const onlyDocument = process.env.SHIA_WORKLOAD === "document";
if (onlyDocument && !fixturePath) throw new Error("SHIA_WORKLOAD=document requires SHIA_DOCUMENT");
const sizes = onlyDocument ? [] : [800, 8192, 65536, 131072];
const steps = sizes.map(() => 256);
const digest = input => createHash("sha256").update(input).digest("hex");
const read = file => readFileSync(file, "utf8");
const modules = new Map(files.map(path => [new URL("../" + path + ".js", cli).href, path.replaceAll("/", "-") + ".js"]));

if (process.argv[2] === "--save-baseline") {
  const dir = process.argv[3];
  mkdirSync(dir, { recursive: true });
  for (const [url, name] of modules) writeFileSync(join(dir, name), read(new URL(url)), { flag: "wx" });
  process.exit(0);
}

async function loadEngine(before) {
  const hooks = before ? registerHooks({
    load(url, context, next) {
      const file = modules.get(url);
      if (!file) return next(url, context);
      return { shortCircuit: true, format: "module", source: read(join(baseline, file)) };
    },
  }) : undefined;
  try {
    const { buildDocumentApi } = await import(new URL("dist/script.js", cli));
    const { FineSession } = await import(new URL("dist/fine.js", cli));
    return html => buildDocumentApi(new FineSession(html), { geometryMode: "cached" });
  } finally {
    hooks?.deregister();
  }
}

function highlight(document, now, rounds) {
  const all = document.getElementsByTagName("a");
  const size = all.length;
  if (size < rounds) throw new Error("Expected a document with at least " + rounds + " links");
  const links = Array.from({ length: rounds }, (_, i) => all.item(Math.floor((i + 0.5) * size / rounds)));
  const values = [];
  const start = now();
  const live = document.getElementsByClassName("shia-highlight");
  const initial = live.length;
  const snapshots = [document.querySelectorAll("a.shia-highlight")];
  const first = now();
  let two;
  for (let i = 0; i < rounds; i++) {
    if (i) links[i - 1].classList.remove("shia-highlight");
    links[i].classList.add("shia-highlight");
    const selected = document.querySelectorAll("a.shia-highlight");
    values.push(live.length, live[0] === links[i], selected.length, selected[0] === links[i]);
    snapshots.push(selected);
    if (i === 1) two = now();
  }
  const end = now();
  if (initial || snapshots[0].length || snapshots.slice(1).some((s, i) => s.length !== 1 || s[0] !== links[i])) {
    throw new Error("Stale document snapshot");
  }
  return { size, initial, values, firstReadMs: first - start, firstTwoMs: two - first, updatesMs: end - first, queryAndUpdatesMs: end - start };
}

function filterRows(document, now, rounds) {
  const main = document.querySelector("main");
  const rows = document.querySelectorAll(".row");
  const values = [];
  const start = now();
  const initial = main.offsetHeight;
  const first = now();
  let two;
  for (let i = 0; i < rounds; i++) {
    const index = (i * 79) % (rows.length - 1);
    rows[index].classList.add("off");
    values.push(main.offsetHeight, rows[rows.length - 1].getBoundingClientRect().top, rows[index].offsetHeight);
    if (i === 1) two = now();
  }
  const end = now();
  return { initial, values, firstReadMs: first - start, firstTwoMs: two - first, updatesMs: end - first, queryAndUpdatesMs: end - start };
}

function listDocument(count) {
  return '<!doctype html><style>body{margin:0}.row{display:flex;height:20px}.row.off{display:none}</style><main>' +
    Array.from({length: count}, (_, i) => '<section class="row k' + i + '" data-id="' + i + '"></section>').join("") + '</main>';
}

function fixture(size) {
  let html = "<!doctype html><title>pending</title><main>";
  for (let i = 0; i < size; i++) html += '<i id="r' + i + '" class="' + (i % 3 === 0 ? "row chosen" : "row") + '"></i>';
  return html + "</main>";
}

function workload(document, now, rounds) {
  const all = document.getElementsByTagName("i");
  const size = all.length;
  const changes = [];
  let seed = 123456;
  for (let i = 0; i < rounds; i++) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    changes.push(all.item(seed % size));
  }
  const values = [];
  const start = now();
  const live = document.getElementsByClassName("chosen");
  const initial = live.length;
  const first = now();
  let two, batch;
  for (let i = 0; i < rounds; i++) {
    const row = changes[i];
    row.className = row.className === "row" ? "row chosen" : "row";
    const count = live.length;
    const rank = (i * 7919 + 31) % count;
    values.push(count, live.item(rank).id);
    if (i === 1) two = now();
    if (i === 255) batch = now();
  }
  const end = now();
  return { initial, values, firstReadMs: first - start, firstTwoMs: two - first, first256Ms: batch - first, updatesMs: end - first, queryAndUpdatesMs: end - start };
}

function reference(size, rounds) {
  const chosen = Array.from({ length: size }, (_, i) => i % 3 === 0);
  const values = [];
  let state = 123456;
  let count = Math.ceil(size / 3);
  for (let i = 0; i < rounds; i++) {
    state = (1664525 * state + 1013904223) % 4294967296;
    const row = state % size;
    count += chosen[row] ? -1 : 1;
    chosen[row] = !chosen[row];
    let rank = (i * 7919 + 31) % count;
    for (let j = 0; j < size; j++) {
      if (chosen[j] && rank-- === 0) {
        values.push(count, "r" + j);
        break;
      }
    }
  }
  return values;
}

function check(document) {
  const root = document.querySelector("main");
  const all = Array.from(root.getElementsByTagName("i"));
  const live = root.getElementsByClassName("chosen row row");
  const whole = document.getElementsByClassName("chosen");
  const expected = () => all.filter(node => node.className.split(/[\t\n\f\r ]+/).includes("chosen"));
  const verify = () => {
    const wanted = expected();
    assert.equal(live.length, wanted.length);
    assert.equal(live.item(wanted.length), null);
    assert.equal(live[wanted.length], undefined);
    for (let i = 0; i < wanted.length; i++) {
      assert.equal(live.item(i), wanted[i]);
      assert.equal(live[i], wanted[i]);
    }
    assert.deepEqual(Array.from(live), wanted);
    if (wanted.length) assert.equal(live.namedItem(wanted[0].id), wanted[0]);
  };
  verify();
  root.className = "chosen row";
  assert.equal(whole.length, expected().length + 1);
  const outside = document.createElement("i");
  outside.className = "row chosen";
  const shadow = document.createElement("div").attachShadow({ mode: "open" });
  shadow.appendChild(outside);
  verify();
  outside.className = "row";
  root.className = "row";
  verify();
  for (const i of [0, 1, 31, 32, 63, 64, 255, 511, 799]) {
    all[i].className = "row chosen";
    all[i].className = "row chosen\u00a0x";
    all[i].className = i & 1 ? "row\tchosen" : "row";
  }
  verify();
  assert.equal(whole.length, expected().length);
  for (let i = 0; i < 256; i++) all[i].className = "row";
  verify();
  for (let i = 0; i < 257; i++) all[i].className = "row chosen";
  verify();
  all[0].removeAttribute("class");
  verify();
  const first = all.shift();
  root.appendChild(first);
  all.push(first);
  verify();
  first.className = "row chosen";
  verify();
  root.removeChild(first);
  all.pop();
  verify();
  const middle = all.splice(300, 1)[0];
  root.appendChild(middle);
  all.push(middle);
  verify();
  middle.className = "row chosen";
  verify();
  root.remove();
  all[33].className = "row";
  verify();
  assert.equal(whole.length, 0);
}

const child = process.argv[2];
const modes = baseline ? ["before", "production"] : ["production"];
const filters = 32;
const rows = 800;
const edits = 256;
if (modes.includes(child)) {
  const create = await loadEngine(child === "before");
  const measure = (html, fn, count) => {
    const start = performance.now();
    const api = create(html);
    const domMs = performance.now() - start;
    const run = vm.runInNewContext('(' + fn + ')');
    try {
      const before = performance.now();
      const sample = run(api.document, () => performance.now(), count);
      return { ...sample, domMs, domAndWorkloadMs: domMs + performance.now() - before };
    } finally {
      api.disposeDocumentResources();
    }
  };
  const result = sizes.map((size, i) => measure(fixture(size), workload, steps[i]));
  if (!onlyDocument) result.push(measure(listDocument(rows), filterRows, filters));
  if (fixturePath) result.push(measure(read(fixturePath), highlight, edits));
  if (!onlyDocument) {
    const api = create(fixture(800));
    try { check(api.document); } finally { api.disposeDocumentResources(); }
  }
  process.stdout.write(JSON.stringify(result));
} else {
  const exec = (bin, args, timeout = 240000) => execFileSync(bin, args, { encoding: "utf8", timeout, maxBuffer: 16 << 20, stdio: ["ignore", "pipe", "inherit"] }).trim();
  const report = {
    platform: platform(), arch: arch(), cpu: cpus()[0].model, node: process.version,
    inputs: Object.fromEntries([...modules].map(([url, name]) => [name, {
      production: digest(read(new URL(url))), before: baseline ? digest(read(join(baseline, name))) : undefined,
    }])),
    indexHash: digest(read(new URL("dist/ranked-classes.js", cli))),
    documentHash: fixturePath ? digest(read(fixturePath)) : undefined,
  };
  for (const mode of modes) {
    report[mode] = JSON.parse(exec(process.execPath, ["--experimental-vm-modules", fileURLToPath(import.meta.url), mode]));
    if (process.env.SHIA_SAMPLES) writeFileSync(join(process.env.SHIA_SAMPLES, mode + ".samples.json"), JSON.stringify(report[mode]));
  }
  if (process.env.SHIA_ONLY !== "1") {
    const browser = process.env.CHROME_BIN ?? (platform() === "darwin" ? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" : "google-chrome");
    report.browser = exec(browser, ["--version"]);
    const dir = mkdtempSync(join(tmpdir(), "shia-live-chrome-"));
    try {
      const path = join(dir, "test.html");
      const html = sizes.map(size => fixture(size).split("<main>")[1].split("</main>")[0]);
      const source = fixturePath ? JSON.stringify(read(fixturePath)).replaceAll("<", "\\u003c") : "null";
      writeFileSync(path, `<!doctype html><meta charset="utf-8">
        <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'">
        <title>pending</title><main></main><script>
        const main = document.querySelector("main");
        const run = ${workload};
        const now = () => performance.now();
        const results = [];
        const steps = ${JSON.stringify(steps)};
        for (const rows of ${JSON.stringify(html)}) {
          main.innerHTML = rows;
          results.push(run(document, now, steps[results.length]));
        }
        if (!${onlyDocument}) {
          main.outerHTML = ${JSON.stringify(listDocument(rows).slice("<!doctype html>".length))};
          results.push((${filterRows})(document, now, ${filters}));
        }
        const source = ${source};
        if (source) {
          const doc = new DOMParser().parseFromString(source, "text/html");
          results.push((${highlight})(doc, now, ${edits}));
        }
        document.title = JSON.stringify(results);
        document.body.replaceChildren();
        </script>`);
      const output = exec(browser, ["--headless=new", "--no-first-run", "--no-default-browser-check", "--disable-background-networking", "--user-data-dir=" + join(dir, "profile"), "--dump-dom", pathToFileURL(path).href]);
      report.chrome = JSON.parse(output.match(/<title>([^<]+)<\/title>/)?.[1]);
      if (process.env.SHIA_SAMPLES) writeFileSync(join(process.env.SHIA_SAMPLES, "chrome.samples.json"), JSON.stringify(report.chrome));
    } finally {
      rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
    }
  }
  const cases = sizes.map((size, i) => ({
    name: "live", size, rounds: steps[i], initial: Math.ceil(size / 3), expected: reference(size, steps[i]),
  }));
  if (!onlyDocument) cases.push({
    name: "filter", size: rows, rounds: filters, initial: rows * 20,
    expected: Array.from({length: filters}, (_, i) => [(rows-i-1)*20, (rows-i-2)*20, 0]).flat(),
  });
  if (fixturePath) cases.push({
    name: "highlight", size: report.production.at(-1).size, rounds: edits, initial: 0,
    expected: Array.from({length: edits}, () => [1, true, 1, true]).flat(),
  });
  report.results = cases.map(({expected, ...info}, i) => {
    const result = { ...info, checkedValues: expected.length, valuesHash: digest(JSON.stringify(expected)) };
    for (const mode of [...modes, "chrome"]) {
      const sample = report[mode]?.[i];
      if (!sample) continue;
      const { initial, values, size, ...times } = sample;
      if (size !== undefined) assert.equal(size, info.size);
      assert.equal(initial, info.initial);
      assert.deepEqual(values, expected);
      result[mode] = Object.fromEntries(Object.entries(times).map(([key, value]) => [key, +value.toFixed(5)]));
    }
    if (baseline) for (const key of ["updatesMs", "queryAndUpdatesMs", "domAndWorkloadMs"]) {
      result[key.replace("Ms", "Speedup")] = +(report.before[i][key] / report.production[i][key]).toFixed(2);
    }
    return result;
  });
  for (const key of [...modes, "chrome"]) delete report[key];
  console.log(JSON.stringify(report, null, 2));
}
