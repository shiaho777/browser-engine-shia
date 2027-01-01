# Site adaptation manifests

One JSON manifest per site the engine is being adapted to, in the
"adapt one site fully, then the next" methodology. Each manifest lists the
capability claims and concrete checks that the engine must pass for that
site, and is verified with:

```bash
node packages/app/bin/site-check.mjs docs/sites/bilibili.json
```

The runner loads the URL with guest ESM + keepAlive, pumps continuous
frames, and fails loudly on any unmet check (no silent classification).
Reports are runtime artifacts (network-dependent) and stay out of git;
commit the manifest, not the report.

## Visual comparison

`pixel-bench.json` selects public pages and fixes the viewport and pixel
tolerance. Run a fresh capture with a local Chromium or Chrome executable,
plus Python with Pillow and NumPy.

```bash
npm run build
SHIA_SITE_BENCH_OUT=/tmp/shia-visual-check node tools/site-bench.mjs --update-chrome
```

Set `SHIA_CHROMIUM` to choose a specific installed executable. A fresh
capture uses a clean browser profile per page and verifies the page title.
Both screenshots must have the exact viewport dimensions at DPR 1. The
report records browser version, capture time, title, mean channel delta,
and similarity. Similarity is the percentage of pixels with every RGB
channel within the configured tolerance.

The recorded images and heatmaps live in [baselines](baselines/).
Omit `--update-chrome` to compare against those saved references.
`--gate` returns a failure for a score below its target or a regression.

## Paired journeys

[journeys.json](journeys.json) pins Chrome 158.0.8127.37, viewport profiles,
checkpoints, and SHA-256 digests for the local HTTP fixtures. Each browser
starts a clean session. The report puts checkpoint outcomes, element boxes,
computed styles, and original PNGs alongside the comparison. Fixture runs
record the exact response digests served to both browsers. For live runs the
report flags response identity as unverified. An access interstitial is
recorded separately from a failed action.

Use a checkpoint action's `at` to replay fixed CSS coordinates in both
browsers. The report records the actual point. A case or checkpoint can
also define fixed CSS-pixel `regions` for separate pixel gates. Use
`atByViewport` when fixed coordinates differ by viewport, and
`deltaYByViewport` when a scroll target starts at different vertical positions. The geometry
gate compares four box edges and the scroll offset. In fixture mode both
browsers must receive the same set of successful fixture responses, including
the navigation and any routes in `resources`. An observed request outside
the fixture origin invalidates the same-response verdict.

Use a `move` action with a fixed point or a target selector to exercise
pointer motion. A `leave` action clears the document's hover. Check the
next element state, resource or visual region as part of the subsequent
checkpoint. Native replays require fixed points for both moves and clicks.

A fixture can use `redirect` instead of `file` to serve a 302 to another
fixture route. Its digest is the SHA-256 of the compact JSON object with
`status` set to 302 followed by `location` set to the target route. List
both routes in the journey to verify the redirect, terminal response and
request counts.

Set a fixture case's `fragment` to start at a deep link. Use the same
response path and digest as the unfragmented URL, and check the initial
fragment, scroll position and visible target before sending any input.

```bash
shia_reference_tools=$(mktemp -d)
npm install --prefix "$shia_reference_tools" playwright-core@1.66.0-alpha-2026-11-18
export SHIA_PLAYWRIGHT_CORE="$shia_reference_tools/node_modules/playwright-core/index.mjs"
npm run build
NODE_OPTIONS=--experimental-vm-modules node tools/site-journeys.mjs --out /tmp/shia-fixtures
NODE_OPTIONS=--experimental-vm-modules node tools/site-journeys.mjs --mode live --out /tmp/shia-live
```

Use `SHIA_CHROMIUM` for the absolute path to the pinned executable when it
differs from the installed Chrome. `--case` selects comma-separated IDs
and `--viewport` selects a profile. The `narrow-retina` profile repeats the
narrow actions at 390×844 CSS pixels and DPR 2. `--gate` checks successful actions
and applies the manifest's pixel and box thresholds to frozen inputs.
`--manifest` takes another manifest whose fixture files are under its
own directory. A changed fixture digest is rejected. Save only authorized
fixtures and omit account data and credentials.

Browser-session checkpoints can require images using `expect.images`. The
runner waits for each selected image to finish with nonzero intrinsic
dimensions. It records source paths without queries and verifies the
observed content and geometry around screenshot capture.

Set `expect.pixels` to sample a rendered checkpoint by CSS coordinates and
expected RGB values. Both browser and native journeys wait for that capture
within the checkpoint deadline. Use solid interior pixels for CSS images that
arrive after the action updates the document. The full-region comparison still
runs on the accepted capture.

### Native window checkpoint

Run the document, deep-link, catalog, component, embedded preview, RTL
inventory, offline report, availability form, archive directory, archive
print preview, reading theme, stylesheet catalog, and canvas backdrop fixtures
from the installed launcher on a DPR 2 display after setting up the pinned
reference browser above. Use `--viewport narrow-retina`
for the narrow window, `--case frame-viewport-fixture` for the preview resize,
or `--case inventory-fixture` for the border mutation and horizontal scroll.
The offline report fixture saves a resource through a service worker and
opens it under a URL the fixture server cannot serve.
The availability form verifies an invalid submit, a corrected check state,
and a single request to the exact confirmation URL.
The archive directory uses an HTML 4.01 Transitional document and fixed
coordinates to check the open-hours link after two line breaks. The fixture
server records the directory and schedule responses once each.
The archive print preview loads that schedule and regenerates the existing
iframe document after a fixed click. It verifies written script execution,
the completed document state, and the displayed preview region. Removing the
call to `close()` leaves the final checkpoint failing in both engines.
The reading theme clicks request two external stylesheets in order and then
remove the link to restore the default. Each checkpoint inspects the rendered
preview and its geometry. A valid response with the wrong width leaves the
theme checkpoint failing in both engines.
The stylesheet catalog loads a redirected stylesheet, paints its relative
cover image and then loads and paints the detail image after a fixed click.
The gate checks the response chain, one request for each image and both
image regions at the configured device scale.
The canvas backdrop uses the body image across the document canvas.
Three fixed clicks scroll the page, switch to a fixed root image, and
scroll again while that image stays anchored to the viewport. The gate
checks the backdrop region, the scroll offsets, and one response per image.
The gallery retains the parsed URLs of the existing stylesheet and inline
declarations when its button changes the document base. The same click
inserts a rule into the existing sheet and appends a new sheet. The gate
checks the original and new image paths, displayed tiles, and action result.
The imported gallery opens a cover styled by a redirected nested sheet.
A fixed click inserts an import into the linked sheet and waits for its
CSSOM association and detail tile. The gate verifies both redirect chains,
the two image requests, and the displayed gallery.

```bash
SHIA_PACKAGE_LAUNCHER="/path/to/Shia.app/Contents/MacOS/Shia" \
  node tools/site-journeys.mjs --shia native \
  --viewport retina --out /tmp/shia-native-journey --gate
```

Linux launchers use the same option. Omitting the variable uses the local
native development build. The run uses a temporary profile, dispatches a
fixed CSS point through the Shia window, and reads SDL's content pixels
for the acknowledged surface token. The report includes the fixture
server's response digests, DOM and geometry inspected with the renderer
surface, and the rejection of replayed input and captures from the prior
token. The replay isolates its pointer samples from desktop mouse activity.
The gate requires the document viewport to match the SDL viewport.
The request trace records origin and path at network dispatch, including
requests from isolated child frames. The fixture server separately
records delivered response digests. [SDL readback](https://wiki.libsdl.org/SDL3/SDL_RenderReadPixels)

On macOS 14 or later, add `--chrome headed --os-window-capture` to compare
the window system's output as well. This requires the Swift compiler and
screen recording permission. Chrome uses a real content viewport, checked
at the requested size and display scale. Select a profile the display and
Chrome window support, such as `retina` on a DPR 2 screen. Both browsers
keep the whole window PNG, the window and process IDs, the content crop
and capture times. The same pixel gate applies to the content crop and
its checkpoint regions. The report identifies Playwright and Shia's native
journey IPC as the input sources. [ScreenCaptureKit](https://developer.apple.com/documentation/screencapturekit/capturing-screen-content-in-macos)

To inspect the actual Chrome fonts for a text node, enable the DOM and CSS
domains in a Playwright CDP session, find the node with `DOM.querySelector`,
and call `CSS.getPlatformFontsForNode`. Keep the PostScript face names and glyph
counts with the screenshot checkpoint. For the component fixture, inspect
the heading, status and the button inside the open shadow root.

Set `SHIA_RENDER_TRACE=1` on the Shia host to log renderer stages as
`[shia-trace]` followed by JSON. Events have Chrome trace duration fields
in microseconds and a tab, worker, operation, and request sequence. The trace
records renderer queue and dispatch time, layout/cascade, image loading,
paint, raster, and PNG encoding. These times describe renderer work.
