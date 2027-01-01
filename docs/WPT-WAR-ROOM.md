# WPT War Room

Official Web Platform Tests are the compatibility battlefield. This project can
keep self-tests for local invariants, but browser-class claims must come from
official WPT files or WPT-format fixtures.

## Commands

Run the vendored WPT-format fixtures:

```bash
npm run wpt
```

Run a local WPT checkout or subdirectory:

```bash
npm run wpt -- /path/to/web-platform-tests/dom --limit 100
```

Emit machine-readable JSON:

```bash
npm run wpt -- /path/to/web-platform-tests/html --limit 50 --json
```

Attach fine-grained query evidence to the WPT report:

```bash
npm run wpt -- /path/to/web-platform-tests/dom --limit 100 --trace
```

Run maintained subset manifests and enforce their stored pass-count baselines:

```bash
npm run wpt:subsets
```

Run maintained subsets with trace evidence:

```bash
npm run wpt:subsets -- --trace
```

Run the official compatibility gates using the Git commit pinned in
`wpt-subsets-official/*.json`.

```bash
npm run wpt:official -- /path/to/web-platform-tests
```

The observer, custom element, Shadow DOM and form subsets load the checkout's
`resources/testharness.js`. They execute the listed files unmodified and
report passing assertions, failures and harness errors. For a sparse
checkout, include `resources`, `common`, `css/css-values`, `css/support`,
`dom/nodes`, `custom-elements`, `shadow-dom`, `html/resources`, and
`html/semantics/forms`. For the text, writing-mode, and internationalization
subsets, also include `fonts`, `css/reference`, `css/css-text`,
`css/css-writing-modes`, `html/dom/directionality`,
`html/dom/elements/global-attributes`, and
`html/semantics/text-level-semantics/the-bdi-element`.

The official command serves the reftest files over loopback HTTP and opens them
in live Shia tabs at 800×600 and DPR 1. It waits for requested fonts and paints,
honors `reftest-wait`, and compares each reference using the test's match,
mismatch, and fuzzy metadata. The three text-related gates each require 60%
across their selected assertions and reference screenshots. Missing resources,
unsupported reference chains, and harness failures count in the reports.

The CSP, CORS, Worker, Canvas, and line-height manifests run in live Shia tabs on the pinned checkout's
`wpt serve`. The server binds to loopback and uses WPT's own generated
test pages, response headers, Python handlers, and cross-origin ports.
The Shia reporter collects testharness results. This runner requires
Python 3.9 or newer and lets WPT provision its environment. When using a
sparse checkout, add `tools`, `docs`, `content-security-policy/script-src`,
`content-security-policy/support`, `fetch/api/cors`, `fetch/api/resources`,
`workers`, `images`, and `html/canvas`. The line-height subset also needs
`css/css-inline/parsing` and `css/cssom`. The image-rendering reftests and
their assets are under `css/css-images`. The selector list and hidden
attribute subsets need `css/selectors` and `html/editing/the-hidden-attribute`.
The image mask subset needs `css/css-masking` and `images`.

The first paired comparison runs the HTTP testharness manifests against
both Shia and pinned Chrome on the same upstream server. It aligns
assertions by file, name, and occurrence index. The JSON contains any
missing assertions, browser-specific results, and harness failures.
Set up the reference browser as described in [the site guide](sites/README.md).

```bash
NODE_OPTIONS=--experimental-vm-modules node tools/wpt-compare.mjs \
  --wpt-root /path/to/web-platform-tests --out /tmp/wpt-paired.json --gate
```

Repeat `--subset` to select particular manifests. Use `--scope all` to include
manifests without the HTTP testharness flag, including reference-only families.
`--limit` is for diagnostics. Each family's JSON reports testharness and reference
results separately under `kinds`. Each configured kind must reach 98% of Chrome's
passing assertions or reference cases with zero harness errors. A file that
reports no assertions is a harness error.

For coverage beyond the maintained subsets, generate the manifest with WPT's
own discovery tool from a complete, clean checkout. Set `WPT_ROOT` to that
checkout. The inventory checks source paths and Git blob hashes against its
revision and preserves each variant URL with the upstream metadata. Without
`--path` it records the whole manifest. Repeat `--path` to select a diagnostic
batch of source files or directories. [WPT runner documentation](https://web-platform-tests.org/running-tests/custom-runner.html)

```bash
(cd "$WPT_ROOT" && python3 wpt manifest --no-download --path /tmp/shia-wpt-manifest.json)
node tools/wpt-inventory.mjs --wpt-root "$WPT_ROOT" \
  --manifest /tmp/shia-wpt-manifest.json --path css/css-tables/parsing \
  --out /tmp/shia-wpt-inventory.json
NODE_OPTIONS=--experimental-vm-modules node tools/wpt-compare.mjs \
  --wpt-root "$WPT_ROOT" --inventory /tmp/shia-wpt-inventory.json \
  --out /tmp/shia-wpt-pair.json --gate
```

Reports include a reason for every selected variant the runner could not
execute. Such variants fail the gate. Add `--against` with an earlier paired
report from the same platform and pins to fail on any previously passing Shia
assertion that is now missing or failing.

Add `--tab-host` for testharness cases that open windows or share profile data
across tabs. Shia runs those cases through the browser tab host with a fresh
profile per case. The report records the Shia entry point as
`testharnessSubject`. Use this mode for cases that run without `--testdriver`.

Add `--testdriver` to run testharness input on both browsers. The loopback
server provides a vendor adapter for the pinned upstream `testdriver.js`.
Click, send-keys and action-sequence commands use the browsers' input paths.
The adapter covers the active test document, ordinary keyboard input, instant
mouse moves and timed pauses. Unsupported commands and action types appear
in the file's `testDriver` records and block its comparison gate. Mouse
button phases in action sequences, wheel and touch actions, cross-context
input and BiDi still require coverage. [Testdriver documentation](https://web-platform-tests.org/writing-tests/testdriver.html)

```bash
node tools/wpt-inventory.mjs --wpt-root "$WPT_ROOT" \
  --manifest /tmp/shia-wpt-manifest.json \
  --path uievents/order-of-events/mouse-events/click-on-div.html \
  --path html/semantics/forms/the-input-element/input-whitespace.html \
  --path pointerevents/mouse-pointer-boundary-events-for-shadowdom.html \
  --out /tmp/shia-wpt-input-inventory.json
NODE_OPTIONS=--experimental-vm-modules node tools/wpt-compare.mjs \
  --wpt-root "$WPT_ROOT" --inventory /tmp/shia-wpt-input-inventory.json \
  --testdriver --gate --out /tmp/shia-wpt-input.json
```

Inventory runs use the upstream server for testharness and reference pages,
including the metadata served with the reference variant. Add `--https`
to execute HTTPS variants. The runner generates a temporary CA and leaf for
`localhost` and `127.0.0.1`. Shia's test process and its curl subprocesses
use the temporary CA. The isolated Chrome instance accepts the generated
leaf public key. The system trust store is left untouched. The server uses
loopback throughout. Each file in the paired report records its transport.

```bash
node tools/wpt-inventory.mjs --wpt-root "$WPT_ROOT" \
  --manifest /tmp/shia-wpt-manifest.json \
  --path workers/interfaces/WorkerGlobalScope/self.any.js \
  --path service-workers/service-worker/activation-after-registration.https.html \
  --path service-workers/service-worker/registration-basic.https.html \
  --out /tmp/shia-wpt-worker-inventory.json
NODE_OPTIONS=--experimental-vm-modules node tools/wpt-compare.mjs \
  --wpt-root "$WPT_ROOT" --inventory /tmp/shia-wpt-worker-inventory.json \
  --https --out /tmp/shia-wpt-worker-pair.json --gate
```

The upstream `infrastructure/reftest/reftest.https.html` can check the
reference transport. Its screenshot matches only on HTTPS. Additional
WPT hostnames, chained references, HTTP/2 and HTTP/3 cases and extended testdriver coverage
remain tracked in [REMAINING.md](REMAINING.md).

Regenerate the public evidence report after maintained WPT, resource, smoke, or
incremental evidence changes:

```bash
npm run evidence
```

Run the same manifests against an external checkout root:

```bash
npm run wpt:subsets -- --wpt-root /path/to/web-platform-tests
```

The command exits with:

- `0` when every discovered subtest passes
- `1` when any subtest fails/errors or no tests are discovered

For `npm run wpt`, a non-zero exit is expected when exploring unsupported WPT
areas. The subset commands enforce their pass-count, assertion-count and
percentage floors when present. Their summary reports individual harness
errors alongside the gate result.

## Workflow

1. Pick a small official WPT directory or file set.
2. Run it with a limit first.
3. Classify every failure by owning stage.
4. Fix the highest-leverage missing mechanism.
5. Re-run the subset.
6. When the pass count is stable, add the subset to the scoreboard and make it
   forward-only.

## Failure Classification

Use these buckets in issues and PR descriptions:

| Bucket | Meaning |
| --- | --- |
| `harness-gap` | The WPT runner lacks a harness feature needed by the test |
| `parser-gap` | HTML/CSS parser does not produce the right IR |
| `cascade-gap` | Selector/cascade/computed value mismatch |
| `layout-gap` | Fragment geometry or layout algorithm mismatch |
| `paint-gap` | DisplayList command stream mismatch |
| `backend-gap` | Raster/composite/output mismatch |
| `guest-gap` | DOM/event/JS/WebIDL runtime missing behavior |
| `network-gap` | Fetch/origin/storage/security behavior missing |
| `engine-bug` | The mechanism exists but returns the wrong result |

Map the bucket to labels from `.github/labels.json`: add `compatibility`,
`wpt`, the owning `stage:*` label, the relevant `phase:*` label, and a
`subset:*` label when a maintained subset is involved.

## Maintained Subsets

Maintained subsets live under `wpt-subsets/*.json`. Each manifest contains:

```json
{
  "name": "dom-core",
  "owner": "guest",
  "root": "packages/cli/wpt-fixtures",
  "files": [
    "dom/getelementbyid.html"
  ],
  "baselinePassCount": 3
}
```

Rules:

- A manifest is a CI contract.
- `root` is resolved from the repository root by default.
- `--wpt-root /path/to/web-platform-tests` replaces the repository root as the
  base for `root`, so future official subsets can point at a real checkout.
- Lowering `baselinePassCount` is a compatibility regression unless the test was
  removed upstream and the PR explains why.
- Expanding a manifest is the preferred way to make compatibility progress
  visible.
- `--trace` adds the actual fine-grained query graph evidence for the WPT run
  (`qFineSheets`, `qFineComputed`, `qFineLayout`, `qFinePaint`): calls,
  recomputes, cache hits, dependency reads, and timing.
- `npm run evidence` embeds only deterministic WPT trace counts and related
  execution evidence in `BENCHMARK.md`, `benchmark-evidence.json`, and
  `evidence-dashboard.html`; wall-clock timings stay in command output because
  they are environment-dependent.

## What Not To Do

- Do not copy a WPT assertion into a local test and claim official coverage.
- Do not skip failing subtests without classifying them.
- Do not make the runner hide missing APIs.
- Do not increase pass count by weakening assertions or faking browser APIs.
- Do not mix broad WPT exploration with a regression gate in the same PR.

## First Target Subsets

1. `dom-core`: create/query/mutate nodes, attributes, text, classList, dataset.
2. `css-cascade`: selectors, attribute selectors, specificity, inheritance,
   initial values.
3. `events`: EventTarget, capture/bubble, default prevention.
4. `css-values`: lengths, percentages, `calc()`, colors, transforms.
5. `layout-block-inline`: block flow, inline flow, margin collapse, line boxes.
6. `layout-flex-grid`: flex and grid algorithm subsets.
7. `paint-compositing`: backgrounds, borders, overflow, transforms, opacity.
8. `html-parser`: tree construction, quirks, serialization recovery.

Maintained today:

- `wpt-subsets/dom-core.json`
- `wpt-subsets/css-cascade.json`

Starter tasks that expand these gates live in `docs/GOOD-FIRST-ISSUES.md`.
