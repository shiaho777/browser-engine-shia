import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { TabHost, TabSession } from "@browser-engine/app";
import { createTestDriver, testDriverVendor } from "./wpt-testdriver.mjs";

const viewport = { width: 800, height: 600, devicePixelRatio: 1 };

const reportTitlePrefix = "shia-wpt-report:";

function reporter(tabHost) {
  return `
setup({output:false});
add_completion_callback((tests, status) => {
  const report = JSON.stringify({
    status: status.status,
    message: status.message,
    tests: tests.map(({name, status, message}) => ({name, status, message}))
  });
  window.__shiaWptReport = report;
  ${tabHost ? `document.title = ${JSON.stringify(reportTitlePrefix)} + encodeURIComponent(report);` : ""}
});
`;
}

async function startServer(root, tls, testDriver, tabHost) {
  const temp = await mkdtemp(join(tmpdir(), "shia-wpt-"));
  const config = join(temp, "config.json");
  await writeFile(join(temp, "testharnessreport.js"), "\uFEFF" + reporter(tabHost));
  const aliases = [{ "url-path": "/resources/testharnessreport.js", "local-dir": temp }];
  if (testDriver) {
    await writeFile(join(temp, "testdriver-vendor.js"), testDriverVendor);
    aliases.push({ "url-path": "/resources/testdriver-vendor.js", "local-dir": temp });
  }
  await writeFile(config, JSON.stringify({
    browser_host: "localhost",
    alternate_hosts: { alt: "127.0.0.1" },
    server_host: "127.0.0.1",
    check_subdomains: false,
    ports: { http: ["auto", "auto"], https: ["auto", "auto"] },
    ...(tls === undefined ? {} : { ssl: tls.wptConfig }),
    aliases,
  }));
  const server = spawn(process.env.WPT_PYTHON ?? "python3", [
    join(root, "wpt"), "serve", "--config", config, "--no-h2",
  ], { cwd: root, stdio: ["ignore", "pipe", "pipe"] });
  let failure;
  let log = "";
  const exited = new Promise((resolve) => {
    server.on("error", (error) => { failure = error.message; });
    server.on("close", (code, signal) => { failure ??= `exit ${code ?? signal}`; resolve(); });
  });
  const collect = (chunk) => { log = (log + chunk.toString()).slice(-16_384); };
  server.stdout.on("data", collect);
  server.stderr.on("data", collect);
  const close = async () => {
    if (failure === undefined) {
      server.kill("SIGINT");
      await Promise.race([exited, delay(5_000, undefined, { ref: false })]);
      if (failure === undefined) server.kill("SIGTERM");
    }
    await exited;
    await rm(temp, { recursive: true, force: true });
  };
  try {
    const deadline = performance.now() + 90_000;
    while (failure === undefined && performance.now() < deadline) {
      const port = /\bhttp on port (\d+)\]/.exec(log)?.[1];
      if (port !== undefined) {
        const response = await fetch(`http://127.0.0.1:${port}/common/get-host-info.sub.js`, {
          signal: AbortSignal.timeout(500),
        }).catch(() => null);
        const source = await response?.text().catch(() => "");
        const firstPort = /\bHTTP_PORT = '(\d+)'/.exec(source ?? "")?.[1];
        const securePort = /\bHTTPS_PORT = '(\d+)'/.exec(source ?? "")?.[1];
        if (response?.ok && firstPort !== undefined && (tls === undefined || securePort !== undefined)) {
          const secureOrigin = tls === undefined ? undefined : `https://localhost:${securePort}`;
          const secure = secureOrigin === undefined ? null : await fetch(
            `${secureOrigin}/common/get-host-info.sub.js`, { signal: AbortSignal.timeout(500) },
          ).catch(() => null);
          if (secureOrigin === undefined || secure?.ok) {
            await secure?.body?.cancel();
            return { origin: `http://localhost:${firstPort}`, secureOrigin, close };
          }
        }
      }
      await delay(75);
    }
    throw new Error(`WPT ${tls === undefined ? "HTTP" : "HTTP/HTTPS"} server failed to start (${failure ?? "timeout"}):\n${log}`);
  } catch (error) {
    await close();
    throw error;
  }
}

function testUrl(file, root, origin, variant) {
  const path = relative(root, file);
  if (isAbsolute(path) || path === ".." || path.startsWith(`..${sep}`)) {
    throw new Error(`WPT test escaped the checkout: ${file}`);
  }
  if (/(?:^|\.)h2\./.test(path) || (/(?:^|\.)https\./.test(path) && !origin.startsWith("https:"))) {
    throw new Error(`WPT transport cannot run ${path}`);
  }
  if (variant !== undefined) {
    const url = new URL(variant, origin);
    if (!variant.startsWith("/") || url.origin !== origin) throw new Error(`Invalid WPT URL ${variant}`);
    return url;
  }
  return new URL(path.split(sep).map(encodeURIComponent).join("/").replace(/\.(any|window)\.js$/, ".$1.html"), origin);
}

function parseReport(serialized) {
  const { status, message, tests } = JSON.parse(serialized);
  const subtests = tests.map((test) => ({
    name: test.name,
    status: test.status === 0 ? "PASS" : test.status === 1 ? "FAIL" : "ERROR",
    message: test.message ?? null,
  }));
  return {
    subtests,
    passed: subtests.filter((test) => test.status === "PASS").length,
    failed: subtests.filter((test) => test.status === "FAIL").length,
    harnessError: status !== 0 ? message ?? `WPT testharness completed with status ${status}`
      : subtests.length === 0 ? "WPT testharness did not register any tests" : null,
  };
}

function testDriverTransport(call, input, deadline) {
  return createTestDriver({
    ...input,
    async take() {
      const request = await call("take");
      return typeof request === "string" ? JSON.parse(request) : null;
    },
    center: ({ documentId, id }, index) => call("center", documentId, id, index),
    prepare: ({ documentId, id, operation }, x, y) => call("prepare", documentId, id, operation, x, y),
    complete: ({ documentId, id }, error) => call("complete", documentId, id, error),
  }, viewport, deadline);
}

async function runBrowserTest(file, root, origin, timeout, variant, testDriver) {
  const url = testUrl(file, root, origin, variant);
  const tab = new TabSession();
  try {
    await tab.navigate(url.href, { viewport });
    if (tab.page?.url !== url.href) throw new Error(`Navigation did not load ${url.pathname}`);
    const deadline = performance.now() + timeout;
    const driver = testDriver ? testDriverTransport(
      (method, ...args) => tab.context.globals?.__shiaWptDriver?.[method](...args),
      {
        move: (x, y, modifiers, sample) => tab.movePointer(x, y, false, { ...modifiers, ...sample }),
        button: (x, y, pressed, modifiers, sample) => tab.pointerButtonAt(x, y, pressed ? "down" : "up", { ...modifiers, ...sample }),
        wheel: (x, y, dx, dy, modifiers) => tab.wheelAt(x, y, dx, dy, modifiers),
        key: ({ key, code, repeat }, phase, modifiers) => tab.pressKey(key, code, { phase, repeat, ...modifiers }),
      }, deadline) : undefined;
    const readReport = () => tab.context.globals?.__shiaWptReport;
    let serialized = readReport();
    while (typeof serialized !== "string" && performance.now() < deadline) {
      if (tab.page.scripts.error !== null && typeof tab.context.globals?.add_completion_callback !== "function") break;
      await driver?.step();
      await delay(10);
      await tab.pump(1);
      serialized = readReport();
    }
    const result = typeof serialized === "string" ? parseReport(serialized) : {
      subtests: [], passed: 0, failed: 0,
      harnessError: tab.page.scripts.error ?? `Timed out waiting for WPT testharness at ${url.pathname}`,
    };
    if (typeof serialized === "string" && result.harnessError !== null && tab.page.scripts.error !== null) {
      result.harnessError += ` (${tab.page.scripts.error})`;
    }
    return driver === undefined ? result : { ...result, testDriver: driver.operations };
  } finally {
    tab.dispose();
  }
}

async function runTabHostTest(file, root, origin, timeout, variant) {
  const url = testUrl(file, root, origin, variant);
  const host = new TabHost();
  const entry = host.active;
  try {
    await entry.navigate(url.href, { viewport });
    if (entry.url !== url.href) throw new Error(`Navigation did not load ${url.pathname}`);
    const deadline = performance.now() + timeout;
    while (performance.now() < deadline) {
      const title = entry.title;
      if (title.startsWith(reportTitlePrefix)) return parseReport(decodeURIComponent(title.slice(reportTitlePrefix.length)));
      for (const { id } of host.list()) {
        try {
          await host.tab(id)?.pump(1, { settleMs: 5 });
        } catch (error) {
          if (host.tab(id) !== undefined) throw error;
        }
      }
      await delay(10);
    }
    return {
      subtests: [], passed: 0, failed: 0,
      harnessError: `Timed out waiting for WPT testharness at ${url.pathname} with ${host.list().length} open tabs`,
    };
  } finally {
    await host.dispose();
  }
}

async function runChromeTest(browser, file, root, origin, timeout, variant, testDriver) {
  const url = testUrl(file, root, origin, variant);
  const context = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, deviceScaleFactor: viewport.devicePixelRatio });
  try {
    const page = await context.newPage();
    await page.addInitScript(() => {
      Object.defineProperty(window, "__shiaWptInitialUrl", { value: location.href });
    });
    const response = await page.goto(url.href, { waitUntil: "domcontentloaded", timeout });
    if (!response?.ok() || await page.evaluate(() => window.__shiaWptInitialUrl) !== url.href) {
      throw new Error(`Chrome did not load ${url.pathname}`);
    }
    if (testDriver) {
      const deadline = performance.now() + timeout;
      let inputSession;
      let touchEnabled = false;
      const activeTouches = new Set();
      const buttonNames = ["left", "middle", "right"];
      const penEvent = async (type, x, y, pressed, held, sample) => {
        inputSession ??= await context.newCDPSession(page);
        const modifiers = (held.altKey ? 1 : 0) | (held.ctrlKey ? 2 : 0) | (held.metaKey ? 4 : 0) | (held.shiftKey ? 8 : 0);
        const { pressure, tangentialPressure, tiltX, tiltY, twist } = sample;
        await inputSession.send("Input.dispatchMouseEvent", {
          pointerType: "pen", type, x, y, modifiers,
          button: type === "mouseMoved" ? "none" : buttonNames[sample.button],
          buttons: pressed ? [1, 4, 2][sample.button] : 0,
          clickCount: type === "mouseMoved" ? 0 : 1,
          force: pressed ? pressure ?? 0.5 : 0, tangentialPressure, tiltX, tiltY, twist,
        });
      };
      const touchEvent = async (type, x, y, held, sample) => {
        inputSession ??= await context.newCDPSession(page);
        if (!touchEnabled) {
          await inputSession.send("Emulation.setTouchEmulationEnabled", { enabled: true, maxTouchPoints: 16 });
          touchEnabled = true;
        }
        const { pointerId: id, radiusX, radiusY, pressure: force } = sample;
        const modifiers = (held.altKey ? 1 : 0) | (held.ctrlKey ? 2 : 0) | (held.metaKey ? 4 : 0) | (held.shiftKey ? 8 : 0);
        const touchPoints = type === "touchEnd" && activeTouches.size === 1 ? [] : [{ x, y, id, radiusX, radiusY, force }];
        await inputSession.send("Input.dispatchTouchEvent", { type, touchPoints, modifiers });
        if (type === "touchStart") activeTouches.add(id);
        else if (type === "touchEnd") activeTouches.delete(id);
      };
      const driver = testDriverTransport(
        (method, ...args) => page.evaluate(({ method, args }) => window.__shiaWptDriver?.[method](...args), { method, args }),
        {
          move: (x, y, held, sample) => {
            if (sample?.pointerType === "pen") return penEvent("mouseMoved", x, y, sample.button !== undefined, held, sample);
            if (sample?.pointerType === "touch") return sample.button === undefined ? undefined : touchEvent("touchMove", x, y, held, sample);
            return page.mouse.move(x, y);
          },
          button: (x, y, pressed, held, sample) => {
            if (sample.pointerType === "pen") return penEvent(pressed ? "mousePressed" : "mouseReleased", x, y, pressed, held, sample);
            if (sample.pointerType === "touch") return touchEvent(pressed ? "touchStart" : "touchEnd", x, y, held, sample);
            const button = buttonNames[sample.button];
            return pressed ? page.mouse.down({ button }) : page.mouse.up({ button });
          },
          wheel: async (x, y, deltaX, deltaY, flags) => {
            inputSession ??= await context.newCDPSession(page);
            const modifiers = (flags & 8 ? 1 : 0) | (flags & 1 ? 2 : 0) | (flags & 2 ? 4 : 0) | (flags & 4 ? 8 : 0);
            await inputSession.send("Input.dispatchMouseEvent", { type: "mouseWheel", x, y, deltaX, deltaY, modifiers });
          },
          key: ({ name }, phase) => phase === "down" ? page.keyboard.down(name) : page.keyboard.up(name),
        }, deadline);
      while (performance.now() < deadline) {
        const report = await page.evaluate(() => window.__shiaWptReport);
        if (typeof report === "string") return { ...parseReport(report), testDriver: driver.operations };
        await driver.step();
        await delay(10);
      }
      return { subtests: [], passed: 0, failed: 0,
        harnessError: `Timed out waiting for Chrome WPT testharness at ${url.pathname}`, testDriver: driver.operations };
    }
    const handle = await page.waitForFunction(() => window.__shiaWptReport, undefined, { timeout });
    return parseReport(await handle.jsonValue());
  } finally {
    await context.close();
  }
}

export function createWptBrowserRunner({ referenceBrowser, tls, timeout = 12_000, testDriver = false, tabHost = false } = {}) {
  const servers = new Map();
  const originFor = async (root, secure) => {
    let pending = servers.get(root);
    if (pending === undefined) {
      pending = startServer(root, tls, testDriver, tabHost);
      servers.set(root, pending);
    }
    const { origin, secureOrigin } = await pending;
    if (secure && secureOrigin === undefined) throw new Error("WPT test requires HTTPS");
    return secure ? secureOrigin : origin;
  };
  return {
    originFor,
    run: async (file, root, variant, secure) => {
      const origin = await originFor(root, secure);
      return tabHost ? runTabHostTest(file, root, origin, timeout, variant)
        : runBrowserTest(file, root, origin, timeout, variant, testDriver);
    },
    runReference: async (file, root, variant, secure) =>
      runChromeTest(referenceBrowser, file, root, await originFor(root, secure), timeout, variant, testDriver),
    close: async () => {
      for (const result of await Promise.allSettled(servers.values())) {
        if (result.status === "fulfilled") await result.value.close();
      }
    },
  };
}
