/**
 * `npm run benchmark` entry point — scan the real repository, compute live
 * metrics, judge every dimension against Chromium's cited figures, and write
 * the complete `BENCHMARK.md` at the repo root
 * (compete-with-google-benchmark spec; Requirement 4, task 7).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { computeLiveMetrics } from "../metrics.js";
import { scanRepositorySources } from "../scan.js";
import {
  buildSnapshot,
  renderBenchmarkJson,
  renderBenchmarkMarkdown,
  renderEvidenceDashboardHtml,
  type SiteScoreEvidence,
} from "../report.js";
import { liveWptPassCount } from "../self-test.js";
import { collectExecutionEvidence, collectSubtreeReuseEvidence } from "../evidence.js";

/** Resolve the repository root from this file's location (packages/benchmark/dist/bin). */
function repoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  // dist/bin -> dist -> benchmark -> packages -> repo root
  return path.resolve(here, "..", "..", "..", "..");
}

async function main(): Promise<void> {
  if (process.argv.includes("--layout-timing")) {
    const evidence = await collectSubtreeReuseEvidence();
    console.log(JSON.stringify(evidence, null, 2));
    if (!evidence.replayCorrect || evidence.matchingFrames !== evidence.rounds ||
        evidence.boundaryMisses >= evidence.fullLayoutMisses) process.exitCode = 1;
    return;
  }
  const root = repoRoot();
  const files = scanRepositorySources(root);
  const wptPassCount = liveWptPassCount();
  const evidence = await collectExecutionEvidence(root);
  const metrics = computeLiveMetrics(files, wptPassCount, evidence);
  const snapshot = buildSnapshot(metrics);
  const markdown = renderBenchmarkMarkdown(snapshot);
  const json = renderBenchmarkJson(snapshot);
  const siteBenchSource = path.join(root, "docs/sites/baselines/site-bench.json");
  const siteBenchJson = existsSync(siteBenchSource) ? readFileSync(siteBenchSource, "utf8") : undefined;
  const siteScores = siteBenchJson === undefined
    ? []
    : (JSON.parse(siteBenchJson) as { readonly sites: readonly SiteScoreEvidence[] }).sites;
  const dashboard = renderEvidenceDashboardHtml(snapshot, siteScores);

  const outPath = path.join(root, "BENCHMARK.md");
  const jsonPath = path.join(root, "benchmark-evidence.json");
  const dashboardPath = path.join(root, "evidence-dashboard.html");
  writeFileSync(outPath, markdown);
  writeFileSync(jsonPath, json);
  writeFileSync(dashboardPath, dashboard);
  if (siteBenchJson !== undefined) {
    writeFileSync(path.join(root, "site-bench.json"), siteBenchJson);
  }
  console.log(
    `wrote ${outPath}, ${jsonPath}, and ${dashboardPath} — handWritten=${metrics.handWrittenLines}, features=${metrics.platformFeatureCount}, compat/LOC=${metrics.compatPerLoc?.toFixed(4) ?? "—"}`,
  );
}

await main();
