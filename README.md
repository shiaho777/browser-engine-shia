# browser-engine-shia

A from-scratch browser engine built to be read front-to-back. North star:
**highest compat-per-LOC** (passing WPT subset tests per hand-written line),
not feature count.

The current codebase is a working experimental engine, not a production browser:
it can parse HTML/CSS, cascade generated CSS properties, lay out block/inline
content plus several advanced branches, paint a backend-agnostic DisplayList,
and rasterize that list to PNG through the software/GPU backend.

## Monorepo layout

The engine is a single-direction, compiler-style pipeline. Each package is a
stage that communicates only through frozen IR (design.md §4, §6):

| Package | Role |
| --- | --- |
| `app` | Native SDL3 desktop, web shell, tab and profile management |
| `ipc` | Typed renderer protocol and message channels |
| `ir` | Strongly-typed immutable inter-stage IR boundary |
| `kernel` | Incremental computation kernel (queries, no manual stale-marking) |
| `generator` | Platform-as-Data code generator (CSS table + WebIDL → code) |
| `html-parser` | HTML5 tree construction → DomTree (`qDom`) |
| `css-parser` | CSS → Stylesheet IR (`qSheets`) |
| `cascade` | Cascade / computed style → ComputedStyle (`qComputed`) |
| `layout` | Layout → FragmentTree, the sole source of geometry (`qLayout`) |
| `paint` | Paint → DisplayList, backend-agnostic commands (`qPaint`) |
| `font` | Built-in glyph coverage/rasterization seam for future native shaping |
| `gpu` | Software/GPU-style command execution and compositing |
| `backend` | Screenshot backend + PNG encoder consuming only DisplayList commands |
| `guest` | Guest DOM/runtime surface, event loop, fetch, FontFace support |
| `cli` | `render <html> -o out.png` pipeline entry point |
| `scoreboard` | compat-per-LOC + WPT pass-count publisher |
| `test-harness` | WPT subset runner, reftest, naive-vs-incremental diff |
| `benchmark` | Live repository metrics + cited Chromium comparison report |

## Strategic docs

- `ROADMAP.md` — the phase plan for turning this into a universal,
  browser-class open-source engine.
- `ARCHITECTURE.md` — the constitution: IR boundaries, incrementality, geometry,
  backend, runtime, and WPT contracts.
- `CONTRIBUTING.md` — how to add CSS, DOM, layout, paint, backend, and WPT
  features without breaking the mechanism.
- `docs/EVIDENCE.md` — public evidence artifacts, commands, CI gate, and review
  rules.
- `docs/GOOD-FIRST-ISSUES.md` — small real compatibility and evidence tasks
  for new contributors.
- `docs/RFC-PROCESS.md` — decision process for new seams, generated surfaces,
  backends, and public evidence workflows.
- `docs/WPT-WAR-ROOM.md` — official WPT workflow and failure classification.

## Development

```bash
npm install
npm run app          # browser shell (tabs, address bar, scrolling, input) in a local web UI
npm run app:native -- --temp-profile --url https://example.com/
npm run app:no-open  # same server, without opening a window
npm run typecheck   # tsc --strict across the whole monorepo
npm run lint        # ESLint baseline (constitution rules attach here)
npm run ci          # typecheck + lint + tests, mirrors the CI entry point
npm run test:open-source
                    # labels/templates/RFC/good-first metadata guard
npm run benchmark   # recompute BENCHMARK.md from live repository metrics
npm run evidence    # traced maintained WPT subsets + public evidence artifacts
npm run wpt         # run vendored WPT-format fixtures
npm run wpt -- /path/to/web-platform-tests/dom --limit 100
npm run wpt -- /path/to/web-platform-tests/dom --limit 100 --trace
npm run wpt:subsets # run maintained WPT subset manifests + baseline gates
npm run wpt:subsets -- --trace

node packages/cli/dist/index.js render input.html -o out.png --trace
```

Both desktop shells launch web content in separate processes. On macOS this requires `/usr/bin/sandbox-exec`. On Linux x64, `npm run build` compiles a helper with the system C compiler and Linux headers. The helper requires Landlock ABI 3 or newer and seccomp. If the host or container cannot enforce the policy, the renderer refuses to start. Direct CLI rendering and in-process test sessions have a different trust boundary. See [isolation coverage and limits](docs/REMAINING.md#从哪里开始).

The native development entry needs CMake and a C toolchain. It can use an installed SDL3 3.4.20 CMake package. Otherwise the build downloads the same release and checks its SHA-256 digest. The window presents Shia's RGBA output and shares the tab controller with the web shell. The default and software presentation paths have both been exercised on macOS arm64. [Native verification](docs/REMAINING.md#本轮已有验证记录) · [SDL build dependencies](https://wiki.libsdl.org/SDL3/README-cmake)

Phase 0 is the "constitution": architectural invariants are enforced by the
type system and CI (`.github/workflows/ci.yml`), not by convention.

## Desktop preview

Use `npm run app:native -- --temp-profile` for an isolated trial, or pass
`--profile DIR` to keep bookmarks, storage and the last session together.
The start page includes offline examples. Search submits to DuckDuckGo.
Avoid entering sensitive information while site isolation remains in development.

After a normal window close with a persistent profile, Shia prepares a fresh
native process for 15 seconds. Quick reopens can extend this to 30 seconds.
Explicit quit and temporary profiles skip standby. Set `SHIA_STANDBY=off` to
disable it, `SHIA_STANDBY=light` to prepare only the process, or
`SHIA_STANDBY_SECONDS` to select a timeout from 1 to 60 seconds.
See [desktop startup and standby](docs/DESKTOP-STANDBY.md) for measurements.
Use `SHIA_REBUILD=1` with `npm run app:native` after changing build tools.

Use Command on macOS and Control on Linux.

| Shortcut | Action |
| --- | --- |
| Mod + L | Focus and select the address |
| Mod + D | Add or remove a bookmark |
| Mod + Shift + B | Browse bookmarks. Use arrows and Enter in the native window, or filter by title and URL in the web shell |
| Mod + Shift + T | Reopen a recently closed tab from history during the current session |

Reopening reloads the page. Unsaved fields and uploaded HTML are not restored.
The desktop preview uses a local ad hoc signature on macOS. See
[release criteria](docs/REMAINING.md) for outstanding checks.

## Public evidence

`BENCHMARK.md`, `benchmark-evidence.json`, and `evidence-dashboard.html` are
generated, not hand-written. They currently report live repository metrics plus
maintained WPT trace, incremental edit-sequence trace, script-driven DOM
mutation trace, resource-loaded page evidence, and real-site smoke evidence.
CI uploads the same files as a `public-evidence` artifact, and default-branch
pushes publish the dashboard to GitHub Pages.

```bash
npm run evidence
shasum -a 256 BENCHMARK.md benchmark-evidence.json evidence-dashboard.html
```

Contributors should update all generated evidence artifacts when their change
affects LOC, feature counts, WPT outcomes, trace counts, resource evidence, or
smoke evidence. See `docs/EVIDENCE.md` and `CONTRIBUTING.md` for the evidence
ladder.

## Current status

- `npm run ci` is the main gate: strict TypeScript, ESLint constitution rules,
  deliberate violation fixtures, WPT subset checks, reftests, and differential
  tests.
- CSS Platform-as-Data is live for hundreds of properties; real cascade output
  can trigger layout/compositing fields such as `position`, `float`, `flex`,
  `grid`, `opacity`, `transform`, `z-index`, padding/border/overflow, and more.
- Text output currently uses the engine's built-in glyph coverage path. Native
  HarfBuzz/FreeType integration remains a future backend/shaping upgrade.
- WPT coverage is a curated subset plus imported-suite tooling, not a claim of
  full official WPT or browser compatibility.
