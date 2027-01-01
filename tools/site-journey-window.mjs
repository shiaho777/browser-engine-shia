import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function prepareWindowCapture() {
  if (process.platform !== "darwin") throw new Error("OS window capture currently requires macOS 14 or later");
  const directory = await mkdtemp(join(tmpdir(), "shia-window-capture-"));
  const executable = join(directory, "capture");
  const source = fileURLToPath(new URL("site-journey-window-macos.swift", import.meta.url));
  const close = () => rm(directory, { recursive: true, force: true });
  try {
    await run("/usr/bin/xcrun", ["swiftc", "-parse-as-library", "-target", process.arch === "arm64"
      ? "arm64-apple-macosx14.0" : "x86_64-apple-macosx14.0", source, "-o", executable], { timeout: 45_000 });
    const { stdout } = await run(executable, ["--check"], { timeout: 8_000 });
    const preflight = JSON.parse(stdout);
    if (preflight.screenCapture !== true) throw new Error("macOS screen capture permission is unavailable");
    return {
      preflight,
      close,
      async capture(pid, path, viewport, windowId = 0) {
        if (!Number.isSafeInteger(pid) || pid <= 0) throw new Error("Window capture requires a valid browser process ID");
        const startedAtMs = performance.now();
        const { stdout } = await run(executable,
          [String(pid), String(viewport.width), String(viewport.height), String(windowId), path], { timeout: 8_000 });
        const window = JSON.parse(stdout);
        const width = viewport.width * viewport.devicePixelRatio;
        const height = viewport.height * viewport.devicePixelRatio;
        if (window.width !== width || window.height <= height || window.scale !== viewport.devicePixelRatio) {
          throw new Error(`OS window is ${window.width}×${window.height} at scale ${window.scale}. ` +
            `It must contain the ${width}×${height} content viewport at scale ${viewport.devicePixelRatio}.`);
        }
        return { path, ...window, content: { x: 0, y: window.height - height, width, height },
          startedAtMs, finishedAtMs: performance.now() };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}

export async function chromeWindowProcess(browser) {
  const session = await browser.newBrowserCDPSession();
  try {
    const { processInfo } = await session.send("SystemInfo.getProcessInfo");
    const root = processInfo.find((process) => process.type === "browser");
    if (!Number.isSafeInteger(root?.id) || root.id <= 0) throw new Error("Chrome did not report its window process ID");
    return root.id;
  } finally {
    await session.detach();
  }
}

export async function fitChromeWindow(page, viewport) {
  const session = await page.context().newCDPSession(page);
  const { width, height, devicePixelRatio } = viewport;
  try {
    const { windowId } = await session.send("Browser.getWindowForTarget");
    await session.send("Browser.setContentsSize", { windowId, width, height });
    await page.waitForFunction(({ width, height, dpr }) =>
      window.innerWidth === width && window.innerHeight === height && window.devicePixelRatio === dpr,
    { width, height, dpr: devicePixelRatio }, { timeout: 3000 });
  } catch (error) {
    const actual = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight, dpr: window.devicePixelRatio }));
    throw new Error(`Chrome window content is ${actual.width}×${actual.height} DPR ${actual.dpr}. ` +
      `Requested ${width}×${height} DPR ${devicePixelRatio}. ${error.message}`, { cause: error });
  } finally {
    await session.detach();
  }
}
