import { createServer } from "node:http";
import { once } from "node:events";
import { readFile, realpath } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep, extname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TabSession } from "@browser-engine/app";
import { pendingWebFonts, pipelineFontRegistry, webFontRevision, parseNavigationXmlTree } from "@browser-engine/cli";
import { parseHtml } from "@browser-engine/html-parser";
import { decodePng } from "@browser-engine/test-harness";

const types = new Map(Object.entries({
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".xht": "application/xhtml+xml; charset=utf-8",
  ".xhtml": "application/xhtml+xml; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
}));

function inside(root, file) {
  const path = relative(root, file);
  if (path === ".." || path.startsWith(`..${sep}`) || isAbsolute(path)) {
    throw new Error(`WPT resource escaped the checkout: ${file}`);
  }
  return path;
}

async function startServer(root) {
  const missing = new Set();
  const server = createServer(async (request, response) => {
    try {
      const path = decodeURIComponent(new URL(request.url, "http://127.0.0.1").pathname);
      const candidate = resolve(root, `.${path}`);
      inside(root, candidate);
      const file = await realpath(candidate);
      inside(root, file);
      response.setHeader("Content-Type", types.get(extname(candidate)) ?? "application/octet-stream");
      response.end(await readFile(file));
    } catch {
      if (request.url === "/favicon.ico") {
        response.writeHead(204).end();
        return;
      }
      missing.add(request.url);
      response.writeHead(404).end("WPT resource unavailable");
    }
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    origin: `http://127.0.0.1:${server.address().port}`,
    missing,
    close: () => new Promise((resolveClose) => {
      server.close(resolveClose);
      server.closeAllConnections();
    }),
  };
}

function metadata(bytes, path) {
  const references = [];
  const fuzzy = new Map();
  const mime = types.get(extname(path))?.split(";", 1)[0];
  const xml = mime === "application/xhtml+xml" || mime === "image/svg+xml";
  const dom = xml ? parseNavigationXmlTree(new TextDecoder().decode(bytes), mime) : parseHtml(bytes);
  if (dom === null) throw new Error(`Invalid WPT reference metadata in ${path}`);
  for (const node of dom.nodes.values()) {
    const attrs = node.attrs;
    if (attrs === undefined || xml && node.namespaceURI !== "http://www.w3.org/1999/xhtml") continue;
    if (node.tag === "link" && ["match", "mismatch"].includes(attrs.get("rel")) && attrs.has("href")) {
      references.push({ relation: attrs.get("rel"), href: attrs.get("href") });
    } else if (node.tag === "meta" && attrs.get("name") === "fuzzy") {
      const content = attrs.get("content") ?? "";
      const colon = content.lastIndexOf(":");
      const key = colon < 0 ? "" : content.slice(0, colon).trim();
      const ranges = new Map();
      for (const [index, part] of content.slice(colon + 1).split(";").entries()) {
        const match = /^(?:(maxDifference|totalPixels)\s*=\s*)?(\d+)(?:\s*-\s*(\d+))?$/.exec(part.trim());
        if (match === null) throw new Error(`Invalid WPT fuzzy metadata: ${content}`);
        const name = match[1] ?? ["maxDifference", "totalPixels"][index];
        if (name === undefined || ranges.has(name)) throw new Error(`Invalid WPT fuzzy metadata: ${content}`);
        const low = Number(match[2]);
        const high = Number(match[3] ?? match[2]);
        if (low > high || !Number.isSafeInteger(high)) throw new Error(`Invalid WPT fuzzy range: ${part}`);
        ranges.set(name, [low, high]);
      }
      if (ranges.size !== 2 || fuzzy.has(key)) throw new Error(`Invalid WPT fuzzy metadata: ${content}`);
      fuzzy.set(key, [ranges.get("maxDifference"), ranges.get("totalPixels")]);
    }
  }
  return { references, fuzzy };
}

async function settlePaint(tab) {
  const scope = tab.page.documentFonts.scope;
  const deadline = performance.now() + 8_000;
  do {
    await tab.pump(1);
    const fonts = pendingWebFonts(pipelineFontRegistry, scope);
    if (fonts.length === 0 && !tab.page.pumpPaintPending &&
      webFontRevision(pipelineFontRegistry, scope) === tab.page.documentFonts.revision) return;
    if (performance.now() >= deadline) throw new Error(`Paint did not settle at ${tab.url}`);
    if (fonts.length !== 0) {
      await Promise.all(fonts);
    } else {
      await delay(16);
    }
  } while (true);
}

async function capture(url, server) {
  server.missing?.clear();
  const tab = new TabSession();
  try {
    await tab.navigate(url.href, { viewport: { width: 800, height: 600, devicePixelRatio: 1 } });
    const requested = url.href.split("#", 1)[0];
    if (tab.url !== url.href || tab.page === null ||
        !tab.network.events.some((event) => event.ok && event.method === "GET" && event.url.split("#", 1)[0] === requested)) {
      throw new Error(`Navigation did not load ${url.pathname}`);
    }
    await settlePaint(tab);
    const { document, Event } = tab.context.globals ?? {};
    const root = document?.documentElement;
    if (root?.classList.contains("reftest-wait")) {
      root.dispatchEvent(new Event("TestRendered", { bubbles: true }));
      const deadline = performance.now() + 5_000;
      while (root.classList.contains("reftest-wait")) {
        if (performance.now() >= deadline) throw new Error(`reftest-wait timed out at ${url.pathname}`);
        await delay(16);
        await tab.pump(1);
      }
      await settlePaint(tab);
    }
    if (tab.page.scripts.error !== null) throw new Error(`${url.pathname}: ${tab.page.scripts.error}`);
    const missing = server.missing ?? new Set(tab.network.events
      .filter((event) => event.status === 404 && new URL(event.url).pathname !== "/favicon.ico").map((event) => event.url));
    if (missing.size !== 0) throw new Error(`Missing WPT resources: ${[...missing].join(", ")}`);
    if (tab.pngBytes === null) throw new Error(`No screenshot for ${url.pathname}`);
    const screenshot = decodePng(tab.pngBytes);
    if (screenshot.width !== 800 || screenshot.height !== 600) throw new Error(`Invalid screenshot size for ${url.pathname}`);
    return screenshot;
  } finally {
    tab.dispose();
  }
}

async function captureChrome(url, server, browser) {
  const missing = server.missing ?? new Set();
  missing.clear();
  const context = await browser.newContext({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  try {
    const page = await context.newPage();
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    if (server.missing === undefined) {
      page.on("response", (response) => {
        if (response.status() === 404 && new URL(response.url()).pathname !== "/favicon.ico") missing.add(response.url());
      });
    }
    const response = await page.goto(url.href, { waitUntil: "load", timeout: 8_000 });
    if (!response?.ok() || page.url() !== url.href) throw new Error(`Chrome did not load ${url.pathname}`);
    await page.evaluate(() => {
      if (document.documentElement.classList.contains("reftest-wait")) {
        document.documentElement.dispatchEvent(new Event("TestRendered", { bubbles: true }));
      }
    });
    await page.waitForFunction(() => !document.documentElement.classList.contains("reftest-wait"), undefined, { timeout: 5_000 });
    await page.waitForFunction(() => document.fonts.status === "loaded", undefined, { timeout: 8_000 });
    const screenshot = decodePng(await page.screenshot({ timeout: 8_000, scale: "device" }));
    if (errors.length !== 0) throw new Error(errors[0]);
    if (missing.size !== 0) throw new Error(`Missing WPT resources: ${[...missing].join(", ")}`);
    if (screenshot.width !== 800 || screenshot.height !== 600) throw new Error(`Invalid screenshot size for ${url.pathname}`);
    return screenshot;
  } finally {
    await context.close();
  }
}

function compare(actual, expected) {
  if (actual.width !== expected.width || actual.height !== expected.height) throw new Error("WPT screenshot dimensions differ");
  let difference = 0;
  let pixels = 0;
  for (let offset = 0; offset < actual.data.length; offset += 4) {
    const delta = Math.max(
      Math.abs(actual.data[offset] - expected.data[offset]),
      Math.abs(actual.data[offset + 1] - expected.data[offset + 1]),
      Math.abs(actual.data[offset + 2] - expected.data[offset + 2]),
    );
    difference = Math.max(difference, delta);
    if (delta !== 0) pixels += 1;
  }
  return [difference, pixels];
}

async function withReftest(file, resourceRoot, run, variant, upstreamOrigin) {
  const root = await realpath(resourceRoot);
  const path = inside(root, await realpath(file)).split(sep).map(encodeURIComponent).join("/");
  const server = upstreamOrigin === undefined ? await startServer(root) : { origin: upstreamOrigin };
  const readMetadata = async (url, source) => {
    if (upstreamOrigin === undefined) return metadata(await readFile(source), url.pathname);
    const response = await fetch(url, { redirect: "error", signal: AbortSignal.timeout(8_000) });
    if (!response.ok) throw new Error(`Could not read WPT reference metadata from ${url.pathname}: ${response.status}`);
    return metadata(new Uint8Array(await response.arrayBuffer()), url.pathname);
  };
  try {
    const url = new URL(variant ?? `/${path}`, server.origin);
    if (url.origin !== server.origin || decodeURIComponent(url.pathname) !== "/" + decodeURIComponent(path)) {
      throw new Error(`WPT reftest variant does not match its source: ${variant}`);
    }
    const { references, fuzzy } = await readMetadata(url, file);
    if (references.length === 0) throw new Error(`No WPT reftest references in ${path}`);
    const targets = [];
    for (const { relation, href } of references) {
      const target = new URL(href, url);
      if (target.origin !== server.origin) throw new Error(`External WPT reftest reference: ${href}`);
      const targetFile = await realpath(resolve(root, `.${decodeURIComponent(target.pathname)}`));
      inside(root, targetFile);
      targets.push({ relation, href, target, limits: fuzzy.get(href) ?? fuzzy.get("") ?? [[0, 0], [0, 0]] });
    }
    return await run(url, targets, server);
  } finally {
    await server.close?.();
  }
}

async function measureReftest(url, targets, captureImage) {
  const actual = await captureImage(url);
  let matchRequired = false;
  let matched = false;
  let allMismatched = true;
  const comparisons = [];
  for (const { relation, href, target, limits } of targets) {
    const values = compare(actual, await captureImage(target));
    const equal = values.every((value, index) => value >= limits[index][0] && value <= limits[index][1]);
    if (relation === "match") {
      matchRequired = true;
      matched ||= equal;
    } else {
      allMismatched &&= !equal;
    }
    comparisons.push(`${relation} ${href}: maxDifference=${values[0]}, totalPixels=${values[1]}`);
  }
  const pass = (!matchRequired || matched) && allMismatched;
  return {
    subtests: [{ name: "Reference screenshot", status: pass ? "PASS" : "FAIL", message: comparisons.join("\n") }],
    passed: pass ? 1 : 0,
    failed: pass ? 0 : 1,
    harnessError: null,
  };
}

export function runWptReftest(file, resourceRoot) {
  return withReftest(file, resourceRoot, (url, targets, server) =>
    measureReftest(url, targets, (target) => capture(target, server)));
}

export function runWptReftestPair(file, resourceRoot, browser, variant, upstreamOrigin) {
  const record = (measurement) => measurement.catch((error) => ({
    subtests: [], harnessError: String(error.message ?? error),
  }));
  return withReftest(file, resourceRoot, async (url, targets, server) => {
    const chrome = await record(measureReftest(url, targets, (target) => captureChrome(target, server, browser)));
    const shia = await record(measureReftest(url, targets, (target) => capture(target, server)));
    return { chrome, shia };
  }, variant, upstreamOrigin);
}
