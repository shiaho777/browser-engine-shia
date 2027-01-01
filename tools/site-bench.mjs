#!/usr/bin/env node
// Pixel-score benchmark: engine vs headless Chrome on the maintained site list.
//
//   node tools/site-bench.mjs                 # render engine, diff vs stored baselines
//   node tools/site-bench.mjs --update-chrome # re-capture Chrome baselines (explicit)
//   node tools/site-bench.mjs --gate          # exit 1 if any score < stored baseline
//
// Outputs docs/sites/baselines/site-bench.json (scores + metadata) and per-site
// contact sheets under docs/sites/baselines/diff/. Chrome baselines are captured
// with --blink-settings=preferredColorScheme=1 (light) at the manifest viewport.
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const manifestPath = join(repoRoot, "docs/sites/pixel-bench.json");
const storedBaselineDir = join(repoRoot, "docs/sites/baselines");
const baselineDir = process.env.SHIA_SITE_BENCH_OUT === undefined
  ? storedBaselineDir : resolve(process.env.SHIA_SITE_BENCH_OUT);
const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
const args = new Set(process.argv.slice(2));
const updateChrome = args.has("--update-chrome");
const gate = args.has("--gate");
const languages = "zh-CN,zh,en";

const CHROME_CANDIDATES = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "google-chrome",
  "chromium",
];
function findChrome() {
  for (const executable of process.env.SHIA_CHROMIUM === undefined
    ? CHROME_CANDIDATES : [process.env.SHIA_CHROMIUM]) {
    const check = spawnSync(executable, ["--version"], { encoding: "utf8", timeout: 5000 });
    if (check.status === 0) return { executable, version: check.stdout.trim() };
  }
  throw new Error("No Chromium executable found. Set SHIA_CHROMIUM to its path.");
}

mkdirSync(baselineDir, { recursive: true });
mkdirSync(join(baselineDir, "diff"), { recursive: true });

const { loadPage } = await import(join(repoRoot, "packages/app/dist/page.js"));

function captureChrome(site, outPath, profile) {
  const { executable, version } = findChrome();
  const { width, height } = manifest.viewport;
  const res = spawnSync(
    executable,
    [
      "--headless=new",
      "--disable-gpu",
      "--hide-scrollbars",
      "--force-device-scale-factor=1",
      "--blink-settings=preferredColorScheme=1",
      "--lang=zh-CN",
      `--accept-lang=${languages}`,
      `--user-data-dir=${profile}`,
      "--dump-dom",
      `--window-size=${width},${height}`,
      "--timeout=20000",
      `--screenshot=${outPath}`,
      site.url,
    ],
    { timeout: 120000, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 },
  );
  if (res.status !== 0 || !existsSync(outPath)) {
    throw new Error(`Chromium capture failed (${res.error?.message ?? res.status})`);
  }
  const title = /<title[^>]*>([^<]*)<\/title>/i.exec(res.stdout)?.[1]?.trim() ?? "";
  if (!title.includes(site.titleContains)) throw new Error(`Chromium title mismatch: "${title}"`);
  return { browser: version, capturedAt: new Date().toISOString(), title };
}

function visualDiff(enginePng, chromePng, outDir) {
  const res = spawnSync(
    "python3",
    [join(repoRoot, "tools/visual-diff.py"), enginePng, chromePng, "--tol", String(manifest.tolerance),
      "--size", String(manifest.viewport.width), String(manifest.viewport.height), "--out", outDir],
    { timeout: 120000, encoding: "utf8" },
  );
  if (res.status !== 0) throw new Error(`visual-diff failed: ${res.stderr}`);
  const values = Object.fromEntries(res.stdout.trim().split("\n").map((line) => line.split("=")));
  const score = Number(values.similarity_score);
  const meanChannelDelta = Number(values.mean_abs_delta);
  if (!Number.isFinite(score) || !Number.isFinite(meanChannelDelta)) {
    throw new Error(`visual-diff output unparsable: ${res.stdout}`);
  }
  return { score, meanChannelDelta };
}

const previous = existsSync(join(storedBaselineDir, "site-bench.json"))
  ? JSON.parse(readFileSync(join(storedBaselineDir, "site-bench.json"), "utf8"))
  : null;

const results = [];
let gateFailed = false;
for (const site of manifest.sites) {
  const appPng = join(baselineDir, `${site.name}-app.png`);
  const chromePng = join(baselineDir, `${site.name}-chrome900.png`);
  const storedChromePng = join(storedBaselineDir, `${site.name}-chrome900.png`);
  const entry = { name: site.name, url: site.url, targetScore: site.targetScore, score: null, status: "ok" };
  const temp = mkdtempSync(join(tmpdir(), "shia-site-bench-"));
  try {
    let state = null;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      state = await loadPage(site.url, {
        viewport: { ...manifest.viewport, devicePixelRatio: 1, prefersColorScheme: manifest.colorScheme },
        runScripts: true,
      });
      if (state && String(state.title ?? "").includes(site.titleContains)) break;
      state = null;
    }
    if (state === null) throw new Error("engine render failed or title mismatch");
    const currentAppPng = join(temp, `${site.name}-app.png`);
    const currentChromePng = join(temp, `${site.name}-chrome900.png`);
    writeFileSync(currentAppPng, state.pngBytes);
    const last = previous?.sites?.find((s) => s.name === site.name);
    const fresh = updateChrome || !existsSync(storedChromePng);
    const reference = fresh ? captureChrome(site, currentChromePng, join(temp, "profile")) : last?.reference;
    if (!fresh) copyFileSync(storedChromePng, currentChromePng);
    const comparison = visualDiff(currentAppPng, currentChromePng, join(baselineDir, "diff"));
    copyFileSync(currentAppPng, appPng);
    if (fresh || chromePng !== storedChromePng) copyFileSync(currentChromePng, chromePng);
    Object.assign(entry, comparison, { engineTitle: state.title, reference });
    const prev = last?.score;
    if (entry.score < site.targetScore) {
      entry.status = "below-target";
      if (gate) gateFailed = true;
    } else if (gate && prev !== null && prev !== undefined && entry.score < prev - 0.005) {
      entry.status = "regression";
      gateFailed = true;
    }
    console.log(`${site.name}: score=${entry.score} target=${site.targetScore} ${entry.status}`);
  } catch (err) {
    entry.status = "error";
    gateFailed = true;
    entry.error = String(err.message ?? err);
    console.error(`[site-bench] ${site.name}: ${entry.error}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
  results.push(entry);
}

const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  viewport: manifest.viewport,
  devicePixelRatio: 1,
  colorScheme: manifest.colorScheme,
  languages: languages.split(","),
  tolerance: manifest.tolerance,
  sites: results,
};
writeFileSync(join(baselineDir, "site-bench.json"), JSON.stringify(report, null, 2) + "\n");
console.log(`report: ${join(baselineDir, "site-bench.json")}`);
process.exit(gateFailed ? 1 : 0);
