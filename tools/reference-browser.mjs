import { access } from "node:fs/promises";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

async function executablePath() {
  if (process.env.SHIA_CHROMIUM) return resolve(process.env.SHIA_CHROMIUM);
  const macChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  try {
    await access(macChrome);
    return macChrome;
  } catch {
    return "channel";
  }
}

export async function openReferenceBrowser(expectedVersion, { certificateSpki, headless = true, test262Gc = false } = {}) {
  const installed = process.env.SHIA_PLAYWRIGHT_CORE;
  const moduleURL = installed ? pathToFileURL(resolve(installed)).href : "playwright-core";
  const { chromium } = await import(moduleURL).catch((error) => {
    throw new Error("Install playwright-core or point SHIA_PLAYWRIGHT_CORE to its index.mjs.", { cause: error });
  });
  const executable = await executablePath();
  const browser = await chromium.launch({
    ...(executable === "channel" ? { channel: "chrome" } : { executablePath: executable }),
    headless,
    chromiumSandbox: true,
    args: [
      ...(certificateSpki === undefined ? [] : [`--ignore-certificate-errors-spki-list=${certificateSpki}`]),
      ...(test262Gc ? ["--js-flags=--expose-gc"] : []),
    ],
  });
  const version = browser.version();
  if (version !== expectedVersion) {
    await browser.close();
    throw new Error(`Expected Chrome ${expectedVersion}, launched ${version}`);
  }
  return browser;
}

export function newReferenceContext(browser, environment, viewport, { nativeViewport = false } = {}) {
  return browser.newContext({
    ...(nativeViewport ? { viewport: null } : {
      viewport: { width: viewport.width, height: viewport.height },
      deviceScaleFactor: viewport.devicePixelRatio,
    }),
    colorScheme: environment.colorScheme,
    reducedMotion: "reduce",
    locale: environment.locale,
    timezoneId: environment.timezone,
  });
}
