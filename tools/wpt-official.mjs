import { runWptSubsetsCommand } from "@browser-engine/cli";
import { createWptBrowserRunner } from "./wpt-browser.mjs";
import { runWptReftest } from "./wpt-reftest.mjs";

const browser = createWptBrowserRunner();
try {
  process.exitCode = await runWptSubsetsCommand(
    process.argv.slice(2),
    { runReftest: runWptReftest, runBrowserTest: browser.run },
    "wpt-subsets-official",
  );
} finally {
  await browser.close();
}
