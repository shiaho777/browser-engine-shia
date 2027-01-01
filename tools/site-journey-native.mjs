import { spawn } from "node:child_process";
import { once } from "node:events";
import { writeFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { encodePng } from "@browser-engine/test-harness";
import { checkpointError, checkpointPixelError, formatJourneyState, observedSelectors } from "./site-journey-state.mjs";

const app = fileURLToPath(new URL("../packages/app/dist/launch.js", import.meta.url));
const tracePrefix = "[shia-desktop] ";
const requestPrefix = "[shia-journey-request] ";

export async function recordNativeJourney(entry, url, viewport, view, prefix, launcher, windowCapture) {
  const selectors = [...new Set(entry.checkpoints.flatMap((step) => observedSelectors(entry, step)))];
  const execution = launcher ? [launcher, []] : [process.execPath, ["--experimental-vm-modules", app, "--native"]];
  const child = spawn(execution[0], [...execution[1], "--temp-profile", "--url", url], {
    env: {
      ...process.env,
      ...(launcher === undefined ? {} : { PATH: "/usr/bin:/bin" }),
      SHIA_RENDER_TRACE: "1",
      SHIA_NATIVE_JOURNEY: "1",
      SHIA_NATIVE_JOURNEY_POINTER_SOURCE: "replay",
      SHIA_NATIVE_JOURNEY_SIZE: viewport.width + "x" + viewport.height,
      SHIA_NATIVE_JOURNEY_SELECTORS: JSON.stringify(selectors),
    },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let transportError;
  child.stdin.on("error", (error) => { transportError = error; });
  const closed = once(child, "close").catch((error) => {
    transportError = error;
    return [1, null];
  });
  const diagnostics = [];
  const events = [];
  const navigation = new URL(url);
  const outside = new Set();
  let sawNavigationRequest = false;
  const lines = createInterface({ input: child.stderr });
  lines.on("line", (line) => {
    diagnostics.push(line);
    if (line.startsWith(tracePrefix)) {
      events.push({ ...JSON.parse(line.slice(tracePrefix.length)), observedAt: performance.now() });
    }
    if (line.startsWith(requestPrefix)) {
      const target = new URL(JSON.parse(line.slice(requestPrefix.length)));
      if (target.origin !== navigation.origin) outside.add(target.origin + target.pathname);
      else if (target.pathname === navigation.pathname) sawNavigationRequest = true;
    }
  });
  let readback;
  child.stdout.on("data", (chunk) => {
    if (readback === undefined || readback.offset + chunk.length > readback.buffer.length) {
      transportError = new Error("Unexpected native capture data");
      return;
    }
    chunk.copy(readback.buffer, readback.offset);
    readback.offset += chunk.length;
  });

  async function waitFor(find, detail) {
    const deadline = performance.now() + 8000;
    do {
      if (transportError !== undefined) throw transportError;
      const result = await find();
      if (result) return result;
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("Native window closed before " + detail);
      await delay(20);
    } while (performance.now() < deadline);
    throw new Error("Timed out waiting for " + detail);
  }

  function sendClick(token, { x, y }) {
    child.stdin.write(`click ${token} ${x} ${y}\n`);
  }

  async function screenshot(frame) {
    const width = frame.width * frame.dpr;
    const height = frame.height * frame.dpr;
    readback = { buffer: Buffer.alloc(12 + width * height * 4), offset: 0 };
    const start = events.length;
    child.stdin.write(`capture ${frame.token}\n`);
    const { buffer } = readback;
    try {
      const result = await waitFor(() => {
        if (events.slice(start).some((event) => event.event === "journey-capture-rejected" && event.token === frame.token)) {
          return { rejected: true };
        }
        return readback.offset === buffer.length ? { rejected: false } : null;
      }, "capture of frame " + frame.token);
      if (result.rejected) return null;
    } finally {
      readback = undefined;
    }
    if (buffer.readUInt32LE(0) !== frame.token || buffer.readUInt32LE(4) !== width || buffer.readUInt32LE(8) !== height) {
      throw new Error("Capture does not match the submitted frame");
    }
    return encodePng({ width, height, data: buffer.subarray(12) });
  }

  const steps = [];
  let staleRejected = false;
  let mismatch;
  let windowId;
  try {
    for (const step of entry.checkpoints) {
      mismatch = undefined;
      const stepSelectors = observedSelectors(entry, step);
      const previous = steps.at(-1);
      const point = step.action?.atByViewport?.[view] ?? step.action?.at;
      const action = step.action?.type;
      const start = events.length;
      let inputAt;
      if (previous !== undefined) {
        if (point !== undefined && action !== "leave") {
          inputAt = performance.now();
          child.stdin.write(`${action} ${previous.frame.token} ${point.x} ${point.y}\n`);
        } else if (action === "leave") {
          inputAt = performance.now();
          child.stdin.write(`leave ${previous.frame.token}\n`);
        } else if (action === "key") {
          inputAt = performance.now();
          child.stdin.write(`key ${previous.frame.token} ${step.action.code ?? step.action.key}\n`);
        }
      }
      if (step.settleMs !== undefined) await delay(step.settleMs);
      const target = new URL(step.urlSuffix ?? url, url).href;
      const path = prefix + "-" + step.id + ".png";
      const supersededCaptures = [];
      let checkedToken;
      const { frame, state, pixels, osWindow } = await waitFor(async () => {
        const frame = events.findLast((event) => event.event === "presented");
        if (frame?.url !== target || frame.inspection === undefined || frame.token === checkedToken ||
            (previous !== undefined && frame.token <= previous.frame.token)) return null;
        const state = formatJourneyState(frame.inspection.state, stepSelectors);
        if (state.status >= 400 || state.scriptError !== null) {
          throw new Error(state.scriptError ?? "Navigation failed with HTTP " + state.status);
        }
        let detail = checkpointError(state, step, previous?.state, viewport);
        if (detail !== null) {
          mismatch = { detail, state, token: frame.token, frameRev: frame.inspection.frameRev };
          return null;
        }
        if (frame.width !== viewport.width || frame.height !== viewport.height || frame.dpr !== viewport.devicePixelRatio ||
            state.viewport.width !== frame.width || state.viewport.height !== frame.height || state.viewport.dpr !== frame.dpr) {
          throw new Error(`Viewport mismatch for ${view}: SDL ${frame.width}×${frame.height} DPR ${frame.dpr}, document ${state.viewport.width}×${state.viewport.height} DPR ${state.viewport.dpr}`);
        }
        checkedToken = frame.token;
        const pixels = await screenshot(frame);
        if (pixels === null) {
          supersededCaptures.push(frame.token);
          return null;
        }
        detail = checkpointPixelError(pixels, step, viewport);
        if (detail !== null) {
          mismatch = { detail, state, token: frame.token, frameRev: frame.inspection.frameRev };
          return null;
        }
        let capturedWindow;
        if (windowCapture !== undefined) {
          const pid = events.find((event) => event.event === "journey-window")?.pid;
          capturedWindow = await windowCapture.capture(pid, prefix + "-" + step.id + "-window.png", viewport, windowId);
          windowId = capturedWindow.windowId;
          if (events.findLast((event) => event.event === "presented")?.token !== frame.token) {
            supersededCaptures.push(frame.token);
            return null;
          }
        }
        return { frame, state, pixels, osWindow: capturedWindow };
      }, "submitted checkpoint " + step.id + " at " + target);
      mismatch = undefined;
      const hit = inputAt === undefined ? undefined : await waitFor(() => events.slice(start).find((event) => {
        if (action === "key") return event.event === "key" && event.phase === "down" &&
          event.code === (step.action.code ?? step.action.key);
        return event.token === previous?.frame.token && (action === "click" ? event.event === "click" :
          event.event === "pointer" && event.leave === (action === "leave")) &&
          (point === undefined || (Math.abs(event.x - point.x) <= 0.0005 && Math.abs(event.y - point.y) <= 0.0005));
      }), "native " + action);
      await writeFile(path, pixels);
      const { inspection, observedAt, ...presented } = frame;
      steps.push({ id: step.id, status: "pass", frame: { ...presented, frameRev: inspection.frameRev },
        state, point, hit, screenshot: path,
        ...(supersededCaptures.length === 0 ? {} : { supersededCaptures }),
        ...(osWindow === undefined ? {} : { osWindow }),
        ...(inputAt === undefined ? {} : action === "click" ? { clickToInspectionMs: observedAt - inputAt }
          : { inputToInspectionMs: observedAt - inputAt }) });
    }
    const first = steps[0].frame;
    const last = steps.at(-1);
    const point = steps.findLast((step) => step.point !== undefined)?.point ?? { x: 0, y: 0 };
    const start = events.length;
    const hasPointerMove = entry.checkpoints.some((step) => step.action?.type === "move");
    sendClick(first.token, point);
    if (hasPointerMove) child.stdin.write(`move ${first.token} ${point.x} ${point.y}\n`);
    child.stdin.write(`capture ${first.token}\n`);
    await waitFor(() => {
      const recent = events.slice(start);
      return recent.some((event) => event.event === "click-rejected" && event.token === first.token && event.presented >= last.frame.token)
        && (!hasPointerMove || recent.some((event) => event.event === "pointer-rejected" && event.token === first.token && event.presented >= last.frame.token))
        && recent.some((event) => event.event === "journey-capture-rejected" && event.token === first.token);
    }, "rejection of stale input and capture");
    staleRejected = true;
  } catch (error) {
    steps.push({ id: entry.checkpoints[steps.length]?.id, status: "error", detail: error.message, ...(mismatch ? { mismatch } : {}) });
  } finally {
    child.stdin.end();
    child.kill("SIGTERM");
    const exit = await Promise.race([closed, delay(3000, null, { ref: false })]);
    const timedOut = exit === null && child.exitCode === null && child.signalCode === null;
    if (timedOut) {
      child.kill("SIGKILL");
    }
    const [code, signal] = exit ?? await closed;
    if (timedOut || code !== 0) steps.push({
      status: "error", detail: timedOut ? "Native launcher exceeded the 3000 ms shutdown budget"
        : "Native launcher exited with " + (signal ?? code),
    });
    lines.close();
    await writeFile(prefix + "-native.log", diagnostics.join("\n") + "\n");
  }
  return { steps, staleRejected, outside: sawNavigationRequest ? [...outside].sort() : null };
}
