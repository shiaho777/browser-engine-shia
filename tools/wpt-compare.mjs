import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, readdir, writeFile, stat } from "node:fs/promises";
import { appendFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { openReferenceBrowser } from "./reference-browser.mjs";
import { createWptBrowserRunner } from "./wpt-browser.mjs";
import { localWptTls, runWithLocalWptTls } from "./wpt-local-tls.mjs";
import { runWptReftestPair } from "./wpt-reftest.mjs";
import { runWptCrashtestPair } from "./wpt-crashtest.mjs";

const args = parseArgs({ options: {
  "wpt-root": { type: "string" },
  subset: { type: "string", multiple: true },
  inventory: { type: "string" },
  against: { type: "string" },
  limit: { type: "string" },
  out: { type: "string" },
  journal: { type: "string" },
  resume: { type: "boolean", default: false },
  gate: { type: "boolean", default: false },
  https: { type: "boolean", default: false },
  testdriver: { type: "boolean", default: false },
  "tab-host": { type: "boolean", default: false },
  scope: { type: "string", default: "http" },
} }).values;
if (!args["wpt-root"] || !args.out) throw new Error("Specify --wpt-root and --out");
if (args.resume && !args.journal) throw new Error("--resume requires --journal");
if (!["http", "all"].includes(args.scope)) throw new Error("Specify --scope http or all");
if (args.inventory && args.subset) throw new Error("Use --inventory for upstream cases or --subset for local sets");
if ((args.https || args.testdriver) && !args.inventory) throw new Error("--https and --testdriver require an upstream inventory");
if (args["tab-host"] && args.testdriver) throw new Error("Tab host mode requires tests without testdriver");
const limit = args.limit === undefined ? undefined : Number(args.limit);
if (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1 || args.gate)) {
  throw new Error("--limit must be positive and is only available for diagnostic runs");
}
const root = resolve(args["wpt-root"]);
const pin = execFileSync("git", ["-C", root, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const tls = args.https ? await localWptTls() : undefined;
if (tls === null) process.exit(await runWithLocalWptTls());

async function configuredSuites() {
  const directory = new URL("../wpt-subsets-official/", import.meta.url);
  const available = await Promise.all((await readdir(directory)).filter((file) => file.endsWith(".json")).sort()
    .map(async (file) => JSON.parse(await readFile(new URL(file, directory)))));
  const wanted = args.subset ?? available.filter((manifest) => args.scope === "all" || manifest.browserHarness)
    .map((manifest) => manifest.name);
  return wanted.map((name) => {
    const manifest = available.find((candidate) => candidate.name === name);
    if (manifest === undefined) throw new Error("Unknown WPT manifest: " + name);
    if (manifest.pinnedCommit !== pin) throw new Error("WPT commit mismatch for " + name + ": " + pin);
    return {
      ...manifest,
      cases: [
        ...manifest.files.map((name) => ({ name, type: "testharness" })),
        ...(manifest.reftests ?? []).map((name) => ({ name, type: "reftest" })),
      ],
    };
  });
}

function variantFlags(variant) {
  const url = new URL(variant, "http://localhost");
  return new Set([
    ...url.pathname.split("/").at(-1).split(".").slice(1, -1),
    ...url.searchParams.getAll("wpt_flags"),
  ]);
}

function unsupportedCase(type, flags, metadata, secure) {
  if (type === "manual" || type === "visual" || type === "aamtest") return "Requires separate observation";
  if (type !== "testharness" && type !== "reftest" && type !== "test262" && type !== "crashtest") return "No comparable runner for " + type;
  if (flags.has("h2") || flags.has("websocket-h3")) return "Requires HTTP/2 or HTTP/3";
  if (flags.has("www")) return "Requires the WPT www origin";
  const extras = metadata.at(-1);
  if (extras?.testdriver && (!args.testdriver || type !== "testharness")) return "Requires testdriver";
  if (extras?.jsshell) return "Requires a JS shell";
  if (extras?.pac) return "Requires a proxy configuration";
  if (secure && !tls) return "Requires HTTPS for " + type;
  return null;
}

let inventoryIdentity;
async function upstreamSuites() {
  const source = await readFile(resolve(args.inventory));
  const inventory = JSON.parse(source);
  if (inventory.schemaVersion !== 1 || inventory.pin !== pin || !inventory.files?.length) {
    throw new Error("WPT inventory must contain cases for this checkout revision");
  }
  inventoryIdentity = {
    scope: inventory.scope,
    selection: inventory.selection,
    sha256: createHash("sha256").update(source).digest("hex"),
    manifestSha256: inventory.manifestSha256,
  };
  const suites = new Map();
  for (const { family, kind, path, cases } of inventory.files) {
    if (!suites.has(family)) suites.set(family, { name: family, root: "", cases: [] });
    for (const { url, metadata } of cases) {
      const flags = variantFlags(url);
      const secure = flags.has("https") || flags.has("serviceworker") || flags.has("serviceworker-module");
      suites.get(family).cases.push({
        name: path, type: kind, variant: url, secure, blockedBy: unsupportedCase(kind, flags, metadata, secure),
        timeout: metadata.at(-1)?.timeout === "long" ? 60000 : 12000,
      });
    }
  }
  return [...suites.values()];
}

const suites = args.inventory ? await upstreamSuites() : await configuredSuites();

async function candidateIdentity() {
  const project = fileURLToPath(new URL("../", import.meta.url));
  const files = ["package-lock.json", "package.json", "docs/sites/journeys.json", "tools/reference-browser.mjs"];
  for (const name of await readdir(join(project, "tools"))) {
    if (name.startsWith("wpt-") && name.endsWith(".mjs")) files.push("tools/" + name);
  }
  for (const workspace of await readdir(join(project, "packages"))) {
    for (const directory of ["dist", "bin"]) {
      const base = join(project, "packages", workspace, directory);
      const entries = await readdir(base, { recursive: true, withFileTypes: true }).catch(error => {
        if (error.code === "ENOENT") return [];
        throw error;
      });
      for (const entry of entries) {
        if (entry.isFile() && /\.(?:js|mjs|cjs|node|wasm|dylib|so)$/.test(entry.name) && !entry.name.endsWith(".test.js")) {
          const file = join(entry.parentPath, entry.name);
          files.push(file.slice(project.length));
        }
      }
    }
  }
  const hash = createHash("sha256");
  hash.update(JSON.stringify({ executable: process.version, versions: process.versions, platform: process.platform, arch: process.arch }));
  for (const file of files.sort()) {
    hash.update(file + "\0");
    hash.update(createHash("sha256").update(await readFile(join(project, file))).digest());
  }
  return hash.digest("hex");
}

const candidateSha256 = await candidateIdentity();
const caseIdentity = (family, type, file, variant) => JSON.stringify([family, type, file, variant ?? null]);
const journalPath = args.journal === undefined ? undefined : resolve(args.journal);
const completed = new Map();
if (journalPath !== undefined) {
  const identities = suites.flatMap(suite => suite.cases.slice(0, limit)
    .map(entry => caseIdentity(suite.name, entry.type, entry.name, entry.variant)));
  const expected = new Set(identities);
  const header = { schemaVersion: 1, pin, candidateSha256, inventory: inventoryIdentity ?? null,
    testdriver: Boolean(args.testdriver), tabHost: Boolean(args["tab-host"]), https: Boolean(args.https),
    identitiesSha256: createHash("sha256").update(JSON.stringify(identities)).digest("hex") };
  if (args.resume) {
    const lines = (await readFile(journalPath, "utf8")).trim().split("\n");
    if (JSON.stringify(JSON.parse(lines.shift())) !== JSON.stringify(header)) throw new Error("WPT journal identity changed");
    for (const line of lines) {
      const entry = JSON.parse(line);
      const key = caseIdentity(entry.family, entry.file.type, entry.file.file, entry.file.variant);
      if (!expected.has(key) || completed.has(key)) throw new Error("Invalid case in WPT journal");
      completed.set(key, entry.file);
    }
  } else writeFileSync(journalPath, JSON.stringify(header) + "\n");
}

function journalFile(family, file) {
  if (journalPath !== undefined) appendFileSync(journalPath, JSON.stringify({ family, file }) + "\n");
  return file;
}

async function observe(run, file, variant, secure) {
  try {
    return await run(file, root, variant, secure);
  } catch (error) {
    return { subtests: [], harnessError: String(error.message ?? error) };
  }
}

function assertions(subtests) {
  const occurrences = new Map();
  const named = new Map();
  for (const test of subtests) {
    const index = (occurrences.get(test.name) ?? 0) + 1;
    occurrences.set(test.name, index);
    named.set(JSON.stringify([test.name, index]), test);
  }
  return named;
}

function align(chrome, shia) {
  const reference = assertions(chrome.subtests);
  const actual = assertions(shia.subtests);
  return [...new Set([...reference.keys(), ...actual.keys()])].map((key) => {
    const [name, occurrence] = JSON.parse(key);
    return { name, occurrence, chrome: reference.get(key) ?? null, shia: actual.get(key) ?? null };
  });
}

function comparisonCounts(files) {
  const assertions = files.flatMap((file) => file.assertions);
  const referencePasses = assertions.filter((test) => test.chrome?.status === "PASS").length;
  const commonPasses = assertions.filter((test) => test.chrome?.status === "PASS" && test.shia?.status === "PASS").length;
  const shiaOnlyPasses = assertions.filter((test) => test.chrome?.status !== "PASS" && test.shia?.status === "PASS").length;
  const errors = {
    chrome: files.filter((file) => file.errors.chrome !== null).length,
    shia: files.filter((file) => file.errors.shia !== null).length,
  };
  return {
    fileCount: files.length,
    assertionCount: assertions.length,
    referencePasses,
    commonPasses,
    shiaOnlyPasses,
    unexecutedCount: files.filter((file) => file.blockedBy !== undefined).length,
    errors,
    missing: {
      chrome: assertions.filter((test) => test.chrome === null).length,
      shia: assertions.filter((test) => test.shia === null).length,
    },
    ratio: referencePasses === 0 ? null : commonPasses / referencePasses,
  };
}

function comparisonError(result) {
  const unsupported = result.testDriver?.find(({ status }) => status === "unsupported");
  return unsupported?.error ?? result.harnessError ??
    (result.subtests.length === 0 ? "No assertions were reported" : null);
}

function passingIdentities(families) {
  const passes = new Map();
  for (const family of families) {
    for (const file of family.files) {
      for (const test of file.assertions) {
        if (test.shia?.status !== "PASS") continue;
        const identity = {
          family: family.name, type: file.type, path: file.file, variant: file.variant ?? null,
          assertion: test.name, occurrence: test.occurrence,
        };
        const key = JSON.stringify(identity);
        if (passes.has(key)) throw new Error("Repeated passing assertion identity: " + key);
        passes.set(key, identity);
      }
    }
  }
  return passes;
}

const { chromeVersion } = JSON.parse(await readFile(new URL("../docs/sites/journeys.json", import.meta.url)));
let previous;
if (args.against !== undefined) {
  const source = await readFile(resolve(args.against));
  const report = JSON.parse(source);
  if (report.schemaVersion !== 1 || report.pin !== pin || report.chromeVersion !== chromeVersion ||
      report.platform !== process.platform || report.architecture !== process.arch ||
      (args.gate && report.scope === "limited sample")) {
    throw new Error("Comparison baseline must match the WPT pin, Chrome version and platform");
  }
  previous = {
    sha256: createHash("sha256").update(source).digest("hex"),
    passing: passingIdentities(report.families),
  };
  if (previous.passing.size === 0) throw new Error("The comparison baseline has no passing assertions");
}
const browser = await openReferenceBrowser(chromeVersion, { certificateSpki: tls?.spki });
const runner = createWptBrowserRunner({ referenceBrowser: browser, tls, testDriver: args.testdriver, tabHost: args["tab-host"] });
try {
  const families = [];
  for (const manifest of suites) {
    const files = [];
    const { cases } = manifest;
    for (const { name, type, variant, blockedBy, secure, timeout } of cases.slice(0, limit)) {
      const previousFile = completed.get(caseIdentity(manifest.name, type, name, variant));
      if (previousFile !== undefined) {
        files.push(previousFile);
        continue;
      }
      if (blockedBy) {
        files.push(journalFile(manifest.name, { file: name, type, variant, blockedBy, errors: { chrome: null, shia: null }, assertions: [] }));
        continue;
      }
      const file = join(root, manifest.root, name);
      const present = await stat(file).then((entry) => entry.isFile(), () => false);
      let chrome;
      let shia;
      if (!present) {
        chrome = shia = { subtests: [], harnessError: "Test file missing from WPT checkout" };
      } else if (type === "crashtest") {
        try {
          const origin = await runner.originFor(root, secure);
          ({ chrome, shia } = await runWptCrashtestPair(browser, new URL(variant ?? name, origin).href, timeout));
        } catch (error) {
          chrome = shia = { subtests: [], harnessError: String(error.message ?? error) };
        }
      } else if (type === "reftest") {
        try {
          const origin = args.inventory ? await runner.originFor(root, secure) : undefined;
          ({ chrome, shia } = await runWptReftestPair(file, root, browser, variant, origin));
        } catch (error) {
          chrome = shia = { subtests: [], harnessError: String(error.message ?? error) };
        }
      } else {
        chrome = await observe(runner.runReference, file, variant, secure);
        shia = await observe(runner.run, file, variant, secure);
      }
      files.push(journalFile(manifest.name, {
        file: name, type, ...(variant === undefined ? {} : { variant, transport: secure ? "https" : "http" }),
        errors: { chrome: comparisonError(chrome), shia: comparisonError(shia) },
        ...(chrome.testDriver === undefined && shia.testDriver === undefined ? {} : {
          testDriver: { chrome: chrome.testDriver ?? [], shia: shia.testDriver ?? [] },
        }),
        assertions: align(chrome, shia),
      }));
    }
    const totals = comparisonCounts(files);
    const kinds = {};
    for (const type of new Set(["testharness", "reftest", ...cases.map((entry) => entry.type)])) {
      const expectedFileCount = cases.filter((entry) => entry.type === type).length;
      const counts = comparisonCounts(files.filter((file) => file.type === type));
      const gate = expectedFileCount === 0 ? null :
        limit === undefined && counts.fileCount === expectedFileCount &&
        counts.unexecutedCount === 0 && counts.errors.chrome === 0 && counts.errors.shia === 0 &&
        counts.ratio !== null && counts.ratio >= 0.98;
      kinds[type] = { ...counts, expectedFileCount, gate };
      if (expectedFileCount > 0) {
        console.error(manifest.name, type, counts.commonPasses + "/" + counts.referencePasses,
          "common passes", JSON.stringify(counts.errors),
          ...(counts.unexecutedCount === 0 ? [] : [counts.unexecutedCount, "unexecuted"]));
      }
    }
    families.push({
      name: manifest.name,
      expectedFileCount: cases.length,
      ...totals,
      kinds,
      gate: cases.length > 0 && Object.values(kinds).every(({ gate }) => gate !== false) &&
        totals.assertionCount >= (manifest.minSubtestCount ?? 0) &&
        totals.commonPasses + totals.shiaOnlyPasses >= (manifest.baselinePassCount ?? 0),
      files,
    });
  }
  let baseline;
  if (previous !== undefined) {
    const passing = passingIdentities(families);
    const regressions = [...previous.passing].filter(([key]) => !passing.has(key)).map(([, identity]) => identity);
    baseline = { sha256: previous.sha256, previousPassCount: previous.passing.size, regressions };
    if (regressions.length > 0) console.error(regressions.length, "previous passing assertions did not pass");
  }
  const candidateChanged = await candidateIdentity() !== candidateSha256;
  await writeFile(resolve(args.out), JSON.stringify({
    schemaVersion: 1,
    basis: tls ? "pinned WPT via upstream loopback HTTP/HTTPS testharness and reference pages"
      : "pinned WPT via HTTP testharness and reference pages",
    chromeVersion, pin, candidateSha256, ...(candidateChanged ? { candidateChanged: true } : {}),
    ...(journalPath === undefined ? {} : { journal: journalPath }),
    ...(args["tab-host"] ? { testharnessSubject: "browser tab host" } : {}),
    ...(args.testdriver ? { testDriver: "loopback testharness input" } : {}),
    scope: limit === undefined ? inventoryIdentity?.scope ?? "selected HTTP manifests" : "limited sample",
    ...(inventoryIdentity === undefined ? {} : { inventory: inventoryIdentity }),
    ...(baseline === undefined ? {} : { baseline }),
    platform: process.platform, architecture: process.arch, families,
  }, null, 2) + "\n");
  if (candidateChanged || args.gate && (families.some((family) => !family.gate) || baseline?.regressions.length > 0)) process.exitCode = 1;
} finally {
  await runner.close();
  await browser.close();
}
