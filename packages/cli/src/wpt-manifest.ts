/**
 * WPT subset manifests.
 *
 * A manifest turns exploratory WPT runs into a maintained compatibility gate:
 * it declares the files, the owning stage, and the forward-only baseline pass
 * count. Running a manifest compares the live pass count against that baseline.
 */
import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { checkWptRegression, type WptRegressionResult } from "@browser-engine/scoreboard";

import { runWptFiles, type WptSuiteReport } from "./wpt-suite.js";
import type { WptPageRunner, WptSuiteOptions } from "./wpt-suite.js";

/** The on-disk JSON shape under `wpt-subsets/*.json`. */
export interface WptSubsetManifest {
  /** Stable subset name, e.g. `dom-core`. */
  readonly name: string;
  /** Owning stage/package for triage, e.g. `guest`, `cascade`, `layout`. */
  readonly owner: string;
  /** Root containing the files. Relative paths resolve from the repository root. */
  readonly root: string;
  /** WPT files to run, relative to `root`. */
  readonly files: readonly string[];
  /** Forward-only baseline. A candidate below this count blocks. */
  readonly baselinePassCount: number;
  /**
   * Optional forward-only pass-percentage floor (0–100) against discovered
   * subtests. Used by official-WPT subsets where the file set is pinned but the
   * absolute count may grow as upstream tests are added.
   */
  readonly minPassPercent?: number;
  readonly minSubtestCount?: number;
  readonly pinnedCommit?: string;
  readonly upstreamHarness?: true;
  readonly reftests?: readonly string[];
  readonly browserHarness?: true;
}

export interface WptSubsetOptions {
  readonly repoRoot?: string;
  readonly wptRootOverride?: string;
  readonly trace?: boolean;
  readonly runReftest?: WptPageRunner;
  readonly runBrowserTest?: WptPageRunner;
}

/** Result of one manifest run plus its regression-gate verdict. */
export interface WptSubsetManifestRun {
  readonly manifest: WptSubsetManifest;
  readonly root: string;
  readonly report: WptSuiteReport;
  readonly regression: WptRegressionResult;
  /** passed / discovered subtests × 100 (0 when nothing discovered). */
  readonly passPercent: number;
  readonly passedGate: boolean;
}

/** Aggregate result of running every manifest in a directory. */
export interface WptSubsetManifestRunSummary {
  readonly manifestDir: string;
  readonly runs: readonly WptSubsetManifestRun[];
  readonly passedGate: boolean;
}

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");

/** Default subset directory at the repository root. */
export function defaultWptSubsetDir(repoRoot: string = REPO_ROOT): string {
  return path.join(repoRoot, "wpt-subsets");
}

/** Load and validate one manifest JSON file. */
export function loadWptSubsetManifest(file: string): WptSubsetManifest {
  const parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  if (!isRecord(parsed)) {
    throw new Error(`WPT subset manifest ${file} must be a JSON object`);
  }

  const name = readString(parsed, "name", file);
  const owner = readString(parsed, "owner", file);
  const root = readString(parsed, "root", file);
  const files = readStringArray(parsed, "files", file);
  if (new Set(files).size !== files.length) throw new Error(`WPT subset manifest ${file} repeats a test file`);
  const baselinePassCount = readNonNegativeInteger(parsed, "baselinePassCount", file);
  const pinnedCommit = parsed["pinnedCommit"];
  if (pinnedCommit !== undefined && (typeof pinnedCommit !== "string" || !/^[a-f0-9]{40}$/.test(pinnedCommit))) {
    throw new Error(`WPT subset manifest ${file} field pinnedCommit must be a full Git commit SHA`);
  }
  const upstreamHarness = parsed["upstreamHarness"];
  if (upstreamHarness !== undefined && (upstreamHarness !== true || pinnedCommit === undefined)) {
    throw new Error(`WPT subset manifest ${file} requires pinnedCommit when using upstreamHarness`);
  }
  const reftests = parsed["reftests"] === undefined ? undefined : readStringArray(parsed, "reftests", file);
  if (reftests !== undefined && (pinnedCommit === undefined || reftests.length === 0)) {
    throw new Error(`WPT subset manifest ${file} requires a pinned commit and at least one reftest`);
  }
  if (reftests !== undefined && new Set([...files, ...reftests]).size !== files.length + reftests.length) {
    throw new Error(`WPT subset manifest ${file} repeats a test file`);
  }
  const browserHarness = parsed["browserHarness"];
  if (browserHarness !== undefined && (browserHarness !== true || pinnedCommit === undefined || upstreamHarness === true)) {
    throw new Error(`WPT subset manifest ${file} requires a pinned commit and a single script harness`);
  }
  let minPassPercent: number | undefined;
  if (parsed["minPassPercent"] !== undefined) {
    const value = parsed["minPassPercent"];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || value > 100) {
      throw new Error(`WPT subset manifest ${file} field minPassPercent must be a number in [0, 100]`);
    }
    minPassPercent = value;
  }
  const minSubtestCount = parsed["minSubtestCount"] === undefined ? undefined : readNonNegativeInteger(parsed, "minSubtestCount", file);

  return {
    name, owner, root, files, baselinePassCount,
    ...(minPassPercent !== undefined ? { minPassPercent } : {}),
    ...(minSubtestCount !== undefined ? { minSubtestCount } : {}),
    ...(pinnedCommit !== undefined ? { pinnedCommit } : {}),
    ...(upstreamHarness === true ? { upstreamHarness } : {}),
    ...(reftests !== undefined ? { reftests } : {}),
    ...(browserHarness === true ? { browserHarness } : {}),
  };
}

/** Discover manifest files in a directory, sorted for deterministic reports. */
export function collectWptSubsetManifestFiles(dir: string): readonly string[] {
  return readdirSync(dir)
    .filter((entry) => entry.endsWith(".json"))
    .sort()
    .map((entry) => path.join(dir, entry));
}

/**
 * Run one manifest. `wptRootOverride`, when supplied, replaces the repository
 * root as the base for manifest `root` paths, so the same manifest can target a
 * real `web-platform-tests` checkout.
 */
export async function runWptSubsetManifest(
  manifest: WptSubsetManifest,
  options: WptSubsetOptions = {},
): Promise<WptSubsetManifestRun> {
  const baseRoot = options.wptRootOverride ?? options.repoRoot ?? REPO_ROOT;
  const root = path.resolve(baseRoot, manifest.root);
  if (manifest.pinnedCommit !== undefined) {
    const commit = execFileSync("git", ["-C", baseRoot, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    if (commit !== manifest.pinnedCommit) {
      throw new Error(`${manifest.name} requires WPT at ${manifest.pinnedCommit}, found ${commit} in ${baseRoot}`);
    }
  }
  const suiteOptions: WptSuiteOptions = {
    ...(options.trace === true ? { trace: true } : {}),
    ...(options.wptRootOverride !== undefined ? { resourceRoot: baseRoot } : {}),
    ...(manifest.upstreamHarness === true ? { officialHarness: readFileSync(path.join(baseRoot, "resources", "testharness.js"), "utf8") } : {}),
  };
  if (manifest.reftests !== undefined && options.runReftest === undefined) {
    throw new Error(`${manifest.name} requires a browser reftest runner. Use npm run wpt:official.`);
  }
  if (manifest.browserHarness === true && options.runBrowserTest === undefined) {
    throw new Error(`${manifest.name} requires a browser testharness runner. Use npm run wpt:official.`);
  }
  const reftests = new Set(manifest.reftests);
  const pageFiles = new Set([...reftests, ...(manifest.browserHarness === true ? manifest.files : [])]);
  const runPage: WptPageRunner = (file, resourceRoot) => {
    const key = path.relative(root, file).split(path.sep).join("/");
    const runner = reftests.has(key) ? options.runReftest : options.runBrowserTest;
    if (runner === undefined) throw new Error(`Missing WPT page runner for ${key}`);
    return runner(file, resourceRoot);
  };
  const report = await runWptFiles(root, [...manifest.files, ...(manifest.reftests ?? [])], {
    ...suiteOptions,
    ...(pageFiles.size !== 0 ? { runPage, pageFiles } : {}),
  });
  const regression = checkWptRegression(manifest.baselinePassCount, report.passed);
  const passPercent = report.subtests > 0 ? (report.passed / report.subtests) * 100 : 0;
  const percentBlocked = manifest.minPassPercent !== undefined && passPercent < manifest.minPassPercent;
  return {
    manifest,
    root,
    report,
    regression,
    passPercent,
    passedGate: !regression.blocked && !percentBlocked && report.subtests >= (manifest.minSubtestCount ?? 0),
  };
}

/** Load and run every manifest in a directory. */
export async function runWptSubsetManifestDir(
  manifestDir: string = defaultWptSubsetDir(),
  options: WptSubsetOptions = {},
): Promise<WptSubsetManifestRunSummary> {
  const runs: WptSubsetManifestRun[] = [];
  for (const file of collectWptSubsetManifestFiles(manifestDir)) {
    runs.push(await runWptSubsetManifest(loadWptSubsetManifest(file), options));
  }
  return {
    manifestDir,
    runs,
    passedGate: runs.length > 0 && runs.every((run) => run.passedGate),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(record: Record<string, unknown>, field: string, file: string): string {
  const value = record[field];
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`WPT subset manifest ${file} field ${field} must be a non-empty string`);
  }
  return value;
}

function readStringArray(record: Record<string, unknown>, field: string, file: string): readonly string[] {
  const value = record[field];
  if (!Array.isArray(value) || !value.every((item): item is string => typeof item === "string" && item !== "")) {
    throw new Error(`WPT subset manifest ${file} field ${field} must be a non-empty string array`);
  }
  return value;
}

function readNonNegativeInteger(record: Record<string, unknown>, field: string, file: string): number {
  const value = record[field];
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new Error(`WPT subset manifest ${file} field ${field} must be a non-negative integer`);
  }
  return value;
}
