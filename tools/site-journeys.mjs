import { createHash } from "node:crypto";
import { once } from "node:events";
import { readFile, writeFile, mkdir, mkdtemp, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { TabSession } from "@browser-engine/app";
import { compareRawImages, decodePng } from "@browser-engine/test-harness";
import { openReferenceBrowser, newReferenceContext } from "./reference-browser.mjs";
import { recordNativeJourney } from "./site-journey-native.mjs";
import { checkpointError, checkpointPixelError, formatJourneyState, inspectPage, observedSelectors, readJourneyImages, readJourneyPage, visible } from "./site-journey-state.mjs";
import { chromeWindowProcess, fitChromeWindow, prepareWindowCapture } from "./site-journey-window.mjs";

const manifestPath = resolve(argument("--manifest", fileURLToPath(new URL("../docs/sites/journeys.json", import.meta.url))));
const root = await realpath(dirname(manifestPath));
const manifestBytes = await readFile(manifestPath);
const suite = JSON.parse(manifestBytes);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const mime = new Map(Object.entries({
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
}));

async function serveFixtures() {
  const files = new Map(await Promise.all(Object.entries(suite.fixtures).map(async ([route, entry]) => {
    if (entry.redirect !== undefined) {
      if (entry.file !== undefined || typeof entry.redirect !== "string" || !entry.redirect.startsWith("/") ||
          entry.redirect.startsWith("//") || !Object.hasOwn(suite.fixtures, entry.redirect)) {
        throw new Error("Invalid fixture redirect: " + route);
      }
      const sha256 = hash(JSON.stringify({ status: 302, location: entry.redirect }));
      if (sha256 !== entry.sha256) throw new Error("Fixture digest changed: " + route);
      return [route, { status: 302, location: entry.redirect, hash: sha256 }];
    }
    const file = await realpath(resolve(root, entry.file));
    const path = relative(root, file);
    if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) {
      throw new Error("Fixture escapes the manifest directory: " + route);
    }
    const bytes = await readFile(file);
    const sha256 = hash(bytes);
    if (sha256 !== entry.sha256) throw new Error("Fixture digest changed: " + route);
    const type = mime.get(extname(file)) ?? "application/octet-stream";
    return [route, { status: 200, bytes, hash: sha256, type }];
  })));
  let requests = [];
  const server = createServer((request, response) => {
    const item = files.get(request.url);
    if (item === undefined && request.url === "/favicon.ico") {
      response.writeHead(204).end();
      return;
    }
    const status = request.method === "GET" ? item?.status ?? 404 : 404;
    requests.push({ method: request.method, path: request.url, status, sha256: item?.hash,
      ...(status === 302 ? { location: item.location } : {}) });
    if (status === 302) {
      response.writeHead(302, { location: item.location, "cache-control": "no-store" }).end();
      return;
    }
    if (status !== 200) {
      response.writeHead(status).end();
      return;
    }
    response.writeHead(200, { "content-type": item.type, "cache-control": "no-store" });
    response.end(item.bytes);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: "http://127.0.0.1:" + server.address().port,
    hashes: Object.fromEntries([...files].map(([path, file]) => [path, file.hash])),
    takeRequests() {
      const result = requests;
      requests = [];
      return result;
    },
    close: () => new Promise((done) => {
      server.close(done);
      server.closeAllConnections();
    }),
  };
}

function externalHttpRequests(urls, origin) {
  return [...new Set(urls.flatMap((value) => {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && url.origin !== origin
      ? [url.origin + url.pathname] : [];
  }))].sort();
}

async function openChrome(browser, viewport, fixtureOrigin, captureWindow) {
  const nativeViewport = captureWindow !== undefined;
  const context = await newReferenceContext(browser, suite.environment, viewport, { nativeViewport });
  const page = await context.newPage();
  page.setDefaultTimeout(8_000);
  const errors = [];
  const requested = [];
  page.on("pageerror", (error) => errors.push(error.message));
  if (fixtureOrigin !== undefined) context.on("request", (request) => requested.push(request.url()));
  let status;
  let windowId;
  page.on("response", (response) => {
    const request = response.request();
    if (request.isNavigationRequest() && request.frame() === page.mainFrame()) status = response.status();
  });
  return {
    async navigate(url) {
      if (nativeViewport) await fitChromeWindow(page, viewport);
      await page.goto(url, { timeout: 25_000, waitUntil: "domcontentloaded" });
    },
    async reload() { await page.reload({ timeout: 25_000, waitUntil: "domcontentloaded" }); },
    async inspect(selectors, expectedStorage = null, images = []) {
      const args = [selectors, expectedStorage, images].map((value) => JSON.stringify(value)).join(", ");
      const data = await page.evaluate("(" + inspectPage.toString() + ")(window, " + args + ", " +
        readJourneyPage.toString() + ", " + readJourneyImages.toString() + ")");
      return { ...formatJourneyState(data, selectors), url: page.url(), status, errors: [...errors] };
    },
    async tick() { await delay(50); },
    async click(x, y) { await page.mouse.click(x, y); },
    async move(x, y) { await page.mouse.move(x, y); },
    async leave() { await page.mouse.move(-1, -1); },
    async type(x, y, text) {
      await page.mouse.click(x, y);
      await page.keyboard.insertText(text);
    },
    async key(key, code) { await page.keyboard.press(code ?? key); },
    async scroll(x, y) { await page.mouse.wheel(x, y); },
    async screenshot() {
      await page.evaluate(() => Promise.race([
        document.fonts.ready.then(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))),
        new Promise((done) => setTimeout(done, 2000)),
      ]));
      return page.screenshot({ timeout: 8000, scale: "device", caret: "hide" });
    },
    captureWindow: captureWindow === undefined ? undefined : async (path) => {
      const captured = await captureWindow(path, viewport, windowId);
      windowId = captured.windowId;
      return captured;
    },
    outside: () => externalHttpRequests(requested, fixtureOrigin),
    close: () => context.close(),
  };
}

function openShia(viewport, fixtureOrigin) {
  const tab = new TabSession();
  return {
    async navigate(url) {
      await tab.navigate(url, {
        keepAlive: true,
        viewport: { ...viewport, prefersColorScheme: suite.environment.colorScheme, prefersReducedMotion: true },
      });
    },
    async reload() { await tab.reload(); },
    async inspect(selectors, expectedStorage = null, images = []) {
      const window = tab.context.globals;
      if (window?.document === undefined || tab.page === null) throw new Error("Shia did not commit a live document");
      const entry = tab.network.events.findLast((event) => event.url === tab.url && event.status !== undefined);
      return {
        ...formatJourneyState(inspectPage(window, selectors, expectedStorage, images, readJourneyPage, readJourneyImages), selectors),
        url: tab.url,
        status: entry?.status,
        errors: [tab.page.scripts.error].filter(Boolean),
      };
    },
    async tick() { await delay(40); await tab.pump(1); },
    async click(x, y) {
      const { hit } = await tab.clickAt(x, y);
      return { tag: hit.tag, href: hit.href };
    },
    async move(x, y) {
      const { tag, href } = await tab.movePointer(x, y);
      return { tag, href };
    },
    async leave() { await tab.movePointer(-1, -1, true); },
    async type(x, y, text) {
      const { hit, editable } = await tab.clickAt(x, y);
      if (editable === null) throw new Error("Shia did not focus an editable control");
      await tab.commitText(editable.nodeId, text);
      return { tag: hit.tag, href: hit.href };
    },
    async key(key, code) { await tab.pressKey(key, code ?? key); },
    async scroll(x, y) { await tab.scrollBy(x, y, { settle: true }); },
    async screenshot() {
      const deadline = performance.now() + 2000;
      do {
        await tab.pump(1);
        const page = tab.page;
        if (page === null) throw new Error("Shia did not paint a frame");
        if (fixtureOrigin === undefined || (page.pumpPaintPending !== true &&
          (page.runtime === undefined || page.layoutMutationCount === page.runtime.mutations()))) {
          return page.pngBytes;
        }
        await delay(16);
      } while (performance.now() < deadline);
      throw new Error("Shia did not paint the current document state before the fixture screenshot deadline");
    },
    outside: () => fixtureOrigin === undefined ? [] : externalHttpRequests(tab.network.events.map((event) => event.url), fixtureOrigin),
    close: () => tab.dispose(),
  };
}

async function waitForCheckpoint(adapter, entry, step, previous, viewport) {
  const selectors = observedSelectors(entry, step);
  const deadline = performance.now() + 8_000;
  do {
    let state;
    try {
      state = await adapter.inspect(selectors, step.expect.storage, step.expect.images);
    } catch (error) {
      if (!/Execution context was destroyed|Cannot find context/i.test(error.message) ||
          performance.now() >= deadline) throw error;
      await adapter.tick();
      continue;
    }
    if ([401, 403, 412, 429, 451].includes(state.status) ||
        entry.blockedTitleContains?.some((title) => state.title.includes(title)) ||
        entry.blockedPaths?.includes(new URL(state.url).pathname)) {
      return { status: "blocked", state, detail: "Access interstitial or refusal" };
    }
    if (state.status >= 400 || state.title === "Load error" || state.url.startsWith("engine:")) {
      return { status: "error", state, detail: "Navigation failed" };
    }
    const detail = checkpointError(state, step, previous, viewport);
    if (detail === null) return { status: "pass", state };
    if (performance.now() >= deadline) return { status: "fail", state, detail };
    await adapter.tick();
  } while (true);
}

function stateForCapture(state) {
  const { url, title, scrollY, viewport, nodes, images } = state;
  return JSON.stringify({ url, title, scrollY, viewport, nodes, images });
}

function changedCaptureState(before, after) {
  const fields = ["url", "title", "scrollY", "viewport", "images"];
  const changes = Object.fromEntries(fields.filter((field) => JSON.stringify(before[field]) !== JSON.stringify(after[field]))
    .map((field) => [field, { before: before[field], after: after[field] }]));
  const selectors = new Set([...Object.keys(before.nodes), ...Object.keys(after.nodes)]);
  changes.nodes = [...selectors].filter((selector) => JSON.stringify(before.nodes[selector]) !== JSON.stringify(after.nodes[selector]))
    .map((selector) => ({ selector, before: before.nodes[selector], after: after.nodes[selector] }));
  return changes;
}

async function captureCheckpoint(adapter, entry, step, previous, viewport, result) {
  const checksPointer = step.action?.type === "move" || step.action?.type === "leave";
  if ((step.expect.images === undefined && step.expect.pixels === undefined && !checksPointer) || result.status !== "pass") {
    return adapter.screenshot();
  }
  const deadline = performance.now() + 8000;
  let pixelError;
  let pixels;
  do {
    pixels = await adapter.screenshot();
    const state = await adapter.inspect(observedSelectors(entry, step), step.expect.storage, step.expect.images);
    if (stateForCapture(state) === stateForCapture(result.state)) {
      result.state = state;
      pixelError = checkpointPixelError(pixels, step, viewport);
      if (pixelError === null) return pixels;
      await adapter.tick();
      continue;
    }
    result.captureChanges = changedCaptureState(result.state, state);
    const settled = await waitForCheckpoint(adapter, entry, step, previous, viewport);
    Object.assign(result, settled);
    if (result.status !== "pass") return adapter.screenshot();
  } while (performance.now() < deadline);
  result.status = "fail";
  result.detail = pixelError ?? "Observed content moved while capturing the checkpoint";
  return pixels;
}

async function recordJourney(adapter, entry, url, viewport, view, filePrefix) {
  const results = [];
  let outside;
  try {
    await adapter.navigate(url);
    for (const step of entry.checkpoints) {
      const previous = results.at(-1)?.state;
      let hit;
      let point;
      if (step.action?.type === "scroll") {
        const deltaY = step.action.deltaYByViewport?.[view] ?? step.action.deltaY;
        if (!Number.isFinite(deltaY)) throw new Error("Invalid scroll distance");
        await adapter.scroll(0, deltaY);
      } else if (step.action?.type === "key") {
        await adapter.key(step.action.key, step.action.code);
      } else if (step.action?.type === "reload") {
        await adapter.reload();
      } else if (step.action?.type === "leave") {
        await adapter.leave();
      } else if (step.action?.type === "click" || step.action?.type === "type" || step.action?.type === "move") {
        const { selector } = step.action;
        const at = step.action.atByViewport?.[view] ?? step.action.at;
        await adapter.tick();
        if (at === undefined) {
          const target = (await adapter.inspect([selector])).nodes[selector];
          if (target === null || !visible(target, viewport)) {
            results.push({ id: step.id, status: "fail", detail: "Click target is missing or outside the viewport: " + selector });
            break;
          }
          const { x, y, width, height } = target.rect;
          point = {
            x: (Math.max(0, x) + Math.min(viewport.width, x + width)) / 2,
            y: (Math.max(0, y) + Math.min(viewport.height, y + height)) / 2,
          };
        } else {
          if (!Number.isFinite(at.x) || !Number.isFinite(at.y) || at.x < 0 || at.y < 0 ||
              at.x >= viewport.width || at.y >= viewport.height) throw new Error("Invalid viewport input point");
          point = at;
        }
        if (step.action.type === "type") hit = await adapter.type(point.x, point.y, step.action.text);
        else if (step.action.type === "move") hit = await adapter.move(point.x, point.y);
        else hit = await adapter.click(point.x, point.y);
      }
      if (step.settleMs !== undefined) await delay(step.settleMs);
      const result = await waitForCheckpoint(adapter, entry, step, previous, viewport);
      const screenshot = filePrefix + "-" + step.id + ".png";
      const captured = { id: step.id, ...result, point, hit };
      results.push(captured);
      if (result.state !== undefined) {
        const bytes = await captureCheckpoint(adapter, entry, step, previous, viewport, captured);
        const image = decodePng(bytes);
        if (image.width !== viewport.width * viewport.devicePixelRatio || image.height !== viewport.height * viewport.devicePixelRatio) {
          throw new Error("Unexpected screenshot dimensions: " + image.width + "×" + image.height);
        }
        await writeFile(screenshot, bytes);
        captured.screenshot = screenshot;
        if (adapter.captureWindow !== undefined && captured.status === "pass") {
          try {
            captured.osWindow = await adapter.captureWindow(filePrefix + "-" + step.id + "-window.png");
            const state = await adapter.inspect(observedSelectors(entry, step), step.expect.storage, step.expect.images);
            if (stateForCapture(captured.state) !== stateForCapture(state)) {
              captured.status = "fail";
              captured.detail = "Observed content moved while capturing the OS window";
              captured.captureChanges = changedCaptureState(captured.state, state);
            }
          } catch (error) {
            captured.status = "error";
            captured.detail = String(error.message ?? error);
          }
        }
      }
      if (captured.status !== "pass") break;
    }
  } catch (error) {
    results.push({ status: "error", detail: String(error.message ?? error) });
  } finally {
    outside = adapter.outside();
    await adapter.close();
  }
  return { steps: results, outside };
}

function cropImage(image, region, dpr) {
  const { x, y, width, height } = Object.fromEntries(
    ["x", "y", "width", "height"].map((key) => [key, region[key] * dpr]),
  );
  if (![x, y, width, height].every(Number.isInteger) || x < 0 || y < 0 || width <= 0 || height <= 0 ||
      x + width > image.width || y + height > image.height) throw new Error("Invalid region: " + region.id);
  const data = new Uint8Array(width * height * 4);
  for (let row = 0; row < height; row += 1) {
    const start = ((row + y) * image.width + x) * 4;
    data.set(image.data.subarray(start, start + width * 4), row * width * 4);
  }
  return { width, height, data };
}

function imageDiff(actual, expected) {
  const { diffRatio, diffPixels } = compareRawImages(actual, expected, { colorTolerance: suite.pixelGate.colorTolerance });
  const similarity = (1 - diffRatio) * 100;
  return { similarity, diffPixels, pixelPass: similarity >= suite.pixelGate.minSimilarity };
}

function compareContent(actual, expected, regions, dpr) {
  return { ...imageDiff(actual, expected), regions: regions.map((region) => ({ ...region, ...imageDiff(
    cropImage(actual, region, dpr), cropImage(expected, region, dpr),
  ) })) };
}

async function windowContent(window) {
  const image = decodePng(await readFile(window.path));
  if (image.width !== window.width || image.height !== window.height) {
    throw new Error("Window capture dimensions changed: " + window.path);
  }
  return cropImage(image, window.content, 1);
}

function pixelsPassed(comparison) {
  return comparison.pixelPass && comparison.regions.every((region) => region.pixelPass);
}

function edges({ x, y, width, height }) {
  return { left: x, top: y, right: x + width, bottom: y + height };
}

async function compareSteps(chrome, shia, viewport, entry) {
  const comparisons = [];
  for (const reference of chrome) {
    const subject = shia.find((step) => step.id === reference.id);
    if (reference.status !== "pass" || subject?.status !== "pass" || !reference.screenshot || !subject.screenshot) continue;
    const actualImage = decodePng(await readFile(subject.screenshot));
    const referenceImage = decodePng(await readFile(reference.screenshot));
    const regions = entry.checkpoints.find((step) => step.id === reference.id)?.regions ?? entry.regions ?? [];
    const content = compareContent(actualImage, referenceImage, regions, viewport.devicePixelRatio);
    let osWindow;
    if (reference.osWindow !== undefined && subject.osWindow !== undefined) {
      const [actual, expected] = await Promise.all([windowContent(subject.osWindow), windowContent(reference.osWindow)]);
      osWindow = compareContent(actual, expected, regions, viewport.devicePixelRatio);
    }
    const geometry = subject.state === undefined ? null : Object.entries(reference.state.nodes).map(([selector, expected]) => {
      const actual = subject.state.nodes[selector];
      if (!expected || !actual) return { selector, deltaCssPx: null, missing: true };
      const actualEdges = edges(actual.rect);
      const referenceEdges = edges(expected.rect);
      const edgeDeltas = Object.fromEntries(Object.keys(referenceEdges).map((key) =>
        [key, Math.abs(actualEdges[key] - referenceEdges[key])]));
      return { selector, deltaCssPx: Math.max(...Object.values(edgeDeltas)), edgeDeltas, missing: false };
    });
    const scrollDeltaCssPx = subject.state === undefined ? null : Math.abs(reference.state.scrollY - subject.state.scrollY);
    comparisons.push({ id: reference.id, ...content, ...(osWindow === undefined ? {} : { osWindow }),
      scrollDeltaCssPx, viewport, geometry,
      boxesPass: geometry === null ? null : scrollDeltaCssPx <= suite.boxToleranceCssPx &&
        geometry.every(({ deltaCssPx, missing }) => !missing && deltaCssPx <= suite.boxToleranceCssPx),
    });
  }
  return comparisons;
}

function verifyReplay(entry, requests, outside) {
  const required = [entry.path, ...(entry.resources ?? [])];
  const responseSet = (rows) => [...new Set(rows.map((row) => JSON.stringify(row)))].sort().join("\n");
  const matchesFixture = (row) => {
    const fixture = suite.fixtures[row.path];
    return fixture !== undefined && row.sha256 === fixture.sha256 &&
      row.status === (fixture.redirect === undefined ? 200 : 302) && row.location === fixture.redirect;
  };
  const missing = Object.fromEntries(Object.entries(requests).map(([browser, rows]) => [
    browser, required.filter((route) => !rows.some((row) => row.path === route && matchesFixture(row))),
  ]));
  const unexpected = Object.fromEntries(Object.entries(requests).map(([browser, rows]) => [
    browser, [...new Set(rows.filter((row) => !required.includes(row.path)).map((row) => row.path))],
  ]));
  const countMismatches = Object.fromEntries(Object.entries(requests).map(([browser, rows]) => [
    browser, Object.entries(entry.requestCounts ?? {}).flatMap(([path, expected]) => {
      const actual = rows.filter((row) => row.path === path && matchesFixture(row)).length;
      return actual === expected ? [] : [{ path, expected, actual }];
    }),
  ]));
  const serverResponsesMatch = responseSet(requests.chrome) === responseSet(requests.shia) &&
    Object.values(requests).every((rows) => rows.every(matchesFixture)) &&
    Object.values(missing).every((routes) => routes.length === 0) &&
    Object.values(unexpected).every((routes) => routes.length === 0);
  const verified = serverResponsesMatch && Object.values(outside).every((urls) => urls?.length === 0) &&
    Object.values(countMismatches).every((routes) => routes.length === 0);
  return { verified, serverResponsesMatch, missing, unexpected, countMismatches, outside };
}

function argument(name, fallback) {
  const index = process.argv.indexOf(name);
  if (index < 0) return fallback;
  const value = process.argv[index + 1];
  if (value === undefined || value.startsWith("--")) throw new Error("No value for " + name);
  return value;
}

const mode = argument("--mode", "fixture");
if (!["fixture", "live", "all"].includes(mode)) throw new Error("Use --mode fixture, live or all");
const subject = argument("--shia", "session");
if (!["session", "native"].includes(subject)) throw new Error("Use --shia session or native");
const chromeMode = argument("--chrome", "headless");
if (!["headless", "headed"].includes(chromeMode)) throw new Error("Use --chrome headless or headed");
const osWindowCapture = process.argv.includes("--os-window-capture");
if (osWindowCapture && (chromeMode !== "headed" || subject !== "native")) {
  throw new Error("OS window capture requires --chrome headed and --shia native");
}
const launcher = process.env.SHIA_PACKAGE_LAUNCHER;
const only = argument("--case")?.split(",");
const entries = suite.cases.filter((entry) => (only === undefined || only.includes(entry.id)) &&
  (mode === "all" || (mode === "fixture") === (entry.path !== undefined)));
const view = argument("--viewport");
if (view !== undefined && !Object.hasOwn(suite.viewports, view)) throw new Error("Unknown viewport: " + view);
if (entries.length === 0) throw new Error("No matching journeys");
const nativeReplayKeys = new Set(["Enter", "NumpadEnter", "Tab", "ArrowUp", "ArrowDown", "Home", "End", "Backspace",
  "ArrowLeft", "ArrowRight", "Delete", "PageUp", "PageDown", "Space"]);
const supportedNativeAction = (step) => {
  const action = step.action;
  if (action === undefined || action.type === "leave") return true;
  if (action.type === "key") return nativeReplayKeys.has(action.code ?? action.key);
  return ["click", "move"].includes(action.type) && (action.atByViewport?.[view] ?? action.at) !== undefined;
};
if (subject === "native" && (view === undefined || entries.some((entry) => entry.path === undefined ||
  entry.checkpoints.length < 2 || entry.checkpoints[0].action !== undefined ||
  entry.checkpoints.some((step) => step.expect.storage !== undefined || step.expect.images !== undefined) ||
  entry.checkpoints.slice(1).some((step) => !supportedNativeAction(step))))) {
  throw new Error("Native replay requires one viewport and document checkpoints using supported keys or fixed pointer coordinates");
}
process.env.TZ = suite.environment.timezone;
const output = resolve(argument("--out") ?? await mkdtemp(join(tmpdir(), "shia-journeys-")));
await mkdir(output, { recursive: true });
const windowCapture = osWindowCapture ? await prepareWindowCapture() : undefined;
let browser;
try {
  browser = await openReferenceBrowser(suite.chromeVersion, { headless: chromeMode === "headless" });
  const chromePid = windowCapture === undefined ? undefined : await chromeWindowProcess(browser);
  const captureChrome = windowCapture === undefined ? undefined : (path, viewport, windowId) =>
    windowCapture.capture(chromePid, path, viewport, windowId);
  const server = await serveFixtures();
  const runs = [];
  try {
    for (const entry of entries) {
      const views = view ? [view] : entry.path ? Object.keys(suite.viewports) : ["desktop"];
      for (const name of views) {
        const viewport = suite.viewports[name];
        const target = new URL(entry.url ?? entry.path, server.origin);
        if (entry.fragment !== undefined) target.hash = entry.fragment;
        const url = target.href;
        const prefix = join(output, entry.id + "-" + name);
        const fixtureOrigin = entry.path ? server.origin : undefined;
        const chromeResult = await recordJourney(await openChrome(browser, viewport, fixtureOrigin, captureChrome), entry, url, viewport, name, prefix + "-chrome");
        const chromeRequests = server.takeRequests();
        const shiaResult = subject === "native" ? await recordNativeJourney(entry, url, viewport, name, prefix + "-shia", launcher, windowCapture)
          : await recordJourney(openShia(viewport, fixtureOrigin), entry, url, viewport, name, prefix + "-shia");
        const shiaRequests = server.takeRequests();
        const { steps: chrome } = chromeResult;
        const { steps: shia } = shiaResult;
        const requests = { chrome: chromeRequests, shia: shiaRequests };
        const replay = entry.path ? verifyReplay(entry, requests, { chrome: chromeResult.outside, shia: shiaResult.outside ?? null }) : undefined;
        const comparisons = await compareSteps(chrome, shia, viewport, entry);
        runs.push({ id: entry.id, mode: entry.path ? "fixture" : "live",
          inputIdentity: replay === undefined ? "unverified-live-responses" :
            replay.verified ? "same-http-fixtures" :
              replay.serverResponsesMatch ? "same-fixture-server-responses" : "unverified-fixture-responses",
          view: name, chrome, shia, comparisons,
          ...(subject === "native" ? { staleRejected: shiaResult.staleRejected } : {}),
          ...(replay === undefined ? {} : { requests, replay }),
        });
        console.log(entry.id, name, "Chrome", chrome.map((step) => step.status).join(","),
          "Shia", shia.map((step) => step.status).join(","),
          comparisons.map((step) => step.id + "=" + step.similarity.toFixed(2) + "%").join(" "));
      }
    }
    const report = { schemaVersion: 1, chromeVersion: browser.version(), platform: process.platform, architecture: process.arch,
      reference: { entry: chromeMode, viewport: osWindowCapture ? "native" : "emulated",
        input: "playwright", capture: "page-screenshot" },
      ...(windowCapture === undefined ? {} : { osWindowCapture: {
        backend: "ScreenCaptureKit", preflight: windowCapture.preflight, timeOriginMs: performance.timeOrigin,
      } }),
      subject: subject === "native" ? {
        entry: launcher === undefined ? "native-development" : "native-package", launcher,
        input: "native-journey-ipc", capture: "sdl-readback",
        compared: ["window-readback", "fixed-viewport-input", "frame-bound-dom-state", "geometry", "scroll",
          "network-requests", "fixture-server-responses", "stale-generation-rejection"],
      } : { entry: "session" },
      manifestSha256: hash(manifestBytes), environment: suite.environment, fixtures: server.hashes, runs };
    await writeFile(join(output, "journeys.json"), JSON.stringify(report, null, 2) + "\n");
    console.log("Report:", join(output, "journeys.json"));
    if (process.argv.includes("--gate") && runs.some((run) =>
      run.chrome.some((step) => step.status !== "pass") || run.shia.some((step) => step.status !== "pass") ||
      (osWindowCapture && [...run.chrome, ...run.shia].some((step) => step.osWindow === undefined)) ||
      (subject === "native" && !run.staleRejected) ||
      (run.mode === "fixture" && (!run.replay.verified || run.comparisons.length !== run.chrome.length ||
        run.comparisons.some((step) => !pixelsPassed(step) || !step.boxesPass ||
          (osWindowCapture && (step.osWindow === undefined || !pixelsPassed(step.osWindow)))))))) {
      process.exitCode = 1;
    }
  } finally {
    await server.close();
  }
} finally {
  try {
    await browser?.close();
  } finally {
    await windowCapture?.close();
  }
}
