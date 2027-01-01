import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { parseArgs } from "node:util";

const args = parseArgs({ options: {
  inventory: { type: "string" },
  report: { type: "string", multiple: true },
  ledger: { type: "string" },
  out: { type: "string" },
} }).values;
if (!args.inventory || !args.report?.length || !args.ledger || !args.out) {
  throw new Error("Specify --inventory, --report, --ledger and --out");
}

const inventory = JSON.parse(await readFile(resolve(args.inventory), "utf8"));
if (inventory.schemaVersion !== 1 || inventory.scope !== "entire upstream manifest") {
  throw new Error("An entire upstream inventory is required");
}
const identity = (family, type, file, variant) => JSON.stringify([family, type, file, variant]);
const cases = new Map();
for (const file of inventory.files) {
  for (const variant of file.cases) {
    const key = identity(file.family, file.kind, file.path, variant.url);
    if (cases.has(key)) throw new Error("Duplicate inventory identity " + key);
    cases.set(key, { family: file.family, type: file.kind, file: file.path, variant: variant.url, observations: [] });
  }
}
if (cases.size !== inventory.totals.variants) throw new Error("Inventory count mismatch");

let candidate;
const reports = [];
const emptyAssertions = () => ({ total: 0, paired: 0, chromePass: 0, shiaPass: 0, commonPass: 0, missingChrome: 0, missingShia: 0 });
function compare(file) {
  const assertions = emptyAssertions();
  for (const assertion of file.assertions) {
    assertions.total++;
    if (assertion.chrome && assertion.shia) assertions.paired++;
    if (!assertion.chrome) assertions.missingChrome++;
    if (!assertion.shia) assertions.missingShia++;
    if (assertion.chrome?.status === "PASS") assertions.chromePass++;
    if (assertion.shia?.status === "PASS") assertions.shiaPass++;
    if (assertion.chrome?.status === "PASS" && assertion.shia?.status === "PASS") assertions.commonPass++;
  }
  const status = file.blockedBy ? "blocked" : file.errors.chrome || file.errors.shia ? "execution-error" :
    assertions.total === 0 ? "no-assertions" : "compared";
  const signature = JSON.stringify([status, file.blockedBy ?? null, Boolean(file.errors.chrome), Boolean(file.errors.shia),
    file.assertions.map(a => [a.name, a.occurrence, a.chrome?.status ?? null, a.shia?.status ?? null])]);
  return { status, blockedBy: file.blockedBy, errors: file.errors, assertions, signature };
}

for (const path of args.report) {
  const source = await readFile(resolve(path));
  const report = JSON.parse(source);
  const current = { candidateSha256: report.candidateSha256, chromeVersion: report.chromeVersion,
    platform: report.platform, architecture: report.architecture };
  if (report.pin !== inventory.pin || report.inventory?.manifestSha256 !== inventory.manifestSha256 ||
      typeof current.candidateSha256 !== "string" || report.candidateChanged === true) {
    throw new Error("Report lacks a stable identity for this inventory: " + path);
  }
  if (candidate !== undefined && JSON.stringify(candidate) !== JSON.stringify(current)) {
    throw new Error("Cannot aggregate different candidates: " + path);
  }
  candidate = current;
  const reportIndex = reports.length;
  reports.push({ path: resolve(path), sha256: createHash("sha256").update(source).digest("hex") });
  const seen = new Set();
  for (const family of report.families) {
    for (const file of family.files) {
      const key = identity(family.name, file.type, file.file, file.variant);
      const entry = cases.get(key);
      if (entry === undefined || seen.has(key)) throw new Error("Unknown or duplicate report identity " + key);
      seen.add(key);
      entry.observations.push({ report: reportIndex, ...compare(file) });
    }
  }
}

const newCounts = () => ({ variants: 0, recorded: 0, unrecorded: 0, blocked: 0, compared: 0,
  executionErrors: 0, noAssertions: 0, conflicting: 0, errors: { chrome: 0, shia: 0 }, assertions: emptyAssertions() });
const totals = newCounts();
const families = {};
const kinds = {};
function accumulate(counts, selected, conflicting) {
  counts.variants++;
  if (selected === undefined) { counts.unrecorded++; return; }
  counts.recorded++;
  if (conflicting) counts.conflicting++;
  if (selected.status === "compared") counts.compared++;
  if (selected.status === "blocked") counts.blocked++;
  if (selected.status === "execution-error") counts.executionErrors++;
  if (selected.status === "no-assertions") counts.noAssertions++;
  if (selected.errors.chrome) counts.errors.chrome++;
  if (selected.errors.shia) counts.errors.shia++;
  for (const key of Object.keys(counts.assertions)) counts.assertions[key] += selected.assertions[key];
}

const output = createWriteStream(resolve(args.ledger), { flags: "w" });
const header = { schemaVersion: 1, pin: inventory.pin, manifestSha256: inventory.manifestSha256, ...candidate, reports,
  selection: "last supplied report per identity; all observations retained" };
async function write(value) {
  if (!output.write(JSON.stringify(value) + "\n")) await once(output, "drain");
}
await write(header);
for (const entry of cases.values()) {
  const selected = entry.observations.at(-1);
  const conflicting = new Set(entry.observations.map(row => row.signature)).size > 1;
  accumulate(totals, selected, conflicting);
  accumulate(families[entry.family] ??= newCounts(), selected, conflicting);
  accumulate(kinds[entry.type] ??= newCounts(), selected, conflicting);
  const observations = entry.observations.map(({ signature, ...observation }) => observation);
  await write({ ...entry, status: selected?.status ?? "unrecorded", conflicting, observations });
}
output.end();
await once(output, "finish");
await writeFile(resolve(args.out), JSON.stringify({ ...header, ledger: resolve(args.ledger), totals, families, kinds }, null, 2) + "\n");
