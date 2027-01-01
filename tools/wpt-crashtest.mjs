import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { fileURLToPath } from "node:url";
import { TabSession } from "@browser-engine/app";
import { pendingWebFonts, pipelineFontRegistry } from "@browser-engine/cli";

const viewport = { width: 800, height: 600, devicePixelRatio: 1 };
const execute = promisify(execFile);
const completion = (status, message = null) => ({ subtests: [{ name: "crashtest completed", status, message }], harnessError: null });

async function runSubject(url, timeout) {
  const tab = new TabSession();
  try {
    const deadline = performance.now() + timeout;
    await tab.navigate(url, { viewport, keepAlive: true });
    const requested = url.split("#", 1)[0];
    if (tab.page === null || !tab.network.events.some(event => event.ok && event.method === "GET" &&
        event.url.split("#", 1)[0] === requested)) throw new Error("Crash test did not load its requested document");
    const tick = async () => {
      if (performance.now() >= deadline) throw new Error("Crash test timed out");
      await tab.pump(1, { settleMs: 10 });
      await delay(12);
    };
    const document = () => tab.context.globals?.document;
    if (document() === undefined) throw new Error("Crash test did not expose its document");
    while (document()?.readyState !== "complete" ||
        pendingWebFonts(pipelineFontRegistry, tab.page.documentFonts.scope).length > 0) await tick();
    await tick();
    await tick();
    const root = document()?.documentElement;
    if (root?.classList.contains("test-wait")) {
      const Event = tab.context.globals.Event;
      root.dispatchEvent(new Event("TestRendered", { bubbles: true }));
      while (document()?.documentElement?.classList.contains("test-wait")) await tick();
      await tick();
      await tick();
    }
    const raster = tab.page.raster;
    if (raster === undefined || raster.pixels.length !== raster.w * raster.h * 4) {
      throw new Error("Crash test did not produce a complete rendering surface");
    }
    return { ...completion("PASS"), scriptError: tab.page.scripts.error };
  } finally {
    tab.dispose();
  }
}

async function runReference(browser, url, timeout) {
  const page = await browser.newPage({ viewport });
  let crashed = false;
  page.on("crash", () => { crashed = true; });
  try {
    const response = await page.goto(url, { waitUntil: "load", timeout });
    if (!response?.ok()) throw new Error("Chrome crash test did not load its document");
    await page.waitForFunction(async () => {
      await document.fonts?.ready;
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      if (document.documentElement?.classList.contains("test-wait")) {
        document.documentElement.dispatchEvent(new Event("TestRendered", { bubbles: true }));
      }
      return true;
    }, null, { timeout });
    await page.waitForFunction(() => !document.documentElement?.classList.contains("test-wait"), null, { timeout });
    await page.screenshot({ timeout });
    return completion(crashed ? "FAIL" : "PASS", crashed ? "Chrome renderer crashed" : null);
  } catch (error) {
    if (crashed) return completion("FAIL", "Chrome renderer crashed");
    return { subtests: [], harnessError: String(error.message ?? error) };
  } finally {
    await page.close().catch(() => undefined);
  }
}

export async function runWptCrashtestPair(browser, url, timeout = 12000) {
  const chrome = await runReference(browser, url, timeout);
  let shia;
  try {
    const result = await execute(process.execPath, ["--experimental-vm-modules", fileURLToPath(import.meta.url),
      "--subject", url, String(timeout)], { timeout: timeout + 3000, maxBuffer: 1024 * 1024 });
    shia = JSON.parse(result.stdout);
  } catch (error) {
    if (error.killed && error.signal === "SIGTERM") {
      shia = { subtests: [], harnessError: "Shia crash test timed out" };
    } else if (error.signal !== undefined || typeof error.code === "number") {
      shia = completion("FAIL", "Shia test process exited: " + String(error.signal ?? error.code));
    } else shia = { subtests: [], harnessError: String(error.message ?? error) };
  }
  return { chrome, shia };
}

if (process.argv[2] === "--subject") {
  try {
    console.log(JSON.stringify(await runSubject(process.argv[3], Number(process.argv[4]))));
  } catch (error) {
    console.log(JSON.stringify({ subtests: [], harnessError: String(error.message ?? error) }));
  }
}
