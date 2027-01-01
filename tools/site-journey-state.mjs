import { readJourneyPage } from "../packages/app/dist/journey-state.js";
import { decodePng } from "@browser-engine/test-harness";

export { readJourneyPage };

export function inspectPage(window, selectors, expectedStorage, images, read, readImages) {
  return {
    ...read(window, selectors),
    ...(images.length === 0 ? {} : { images: readImages(window, images) }),
    ...(expectedStorage === null ? {} : {
      stored: window.localStorage.getItem(expectedStorage.key)?.includes(expectedStorage.text) === true,
    }),
  };
}

export function readJourneyImages(window, selectors) {
  return selectors.map((selector) => {
    const image = window.document.querySelector(selector);
    if (image?.tagName !== "IMG") return { selector, state: "missing" };
    const width = Number(image.naturalWidth) || 0;
    const height = Number(image.naturalHeight) || 0;
    const source = image.currentSrc || image.src;
    const url = /^https?:\/\//.test(source) && URL.canParse(source) ? new URL(source) : null;
    const state = image.complete !== true ? "pending" : width > 0 && height > 0 ? "loaded" : "unavailable";
    return { selector, state, width, height, path: url === null ? null : url.origin + url.pathname };
  });
}

export function formatJourneyState(snapshot, selectors) {
  const { viewport, nodes: observed, ...rest } = snapshot;
  const entries = new Map(observed.map((node) => [node.selector, node]));
  const nodes = Object.fromEntries(selectors.map((selector) => {
    const node = entries.get(selector);
    return [selector, node === undefined ? null : {
      text: node.text,
      rect: { x: node.x, y: node.y, width: node.width, height: node.height },
      style: { display: node.display, "font-family": node.fontFamily, "font-size": node.fontSize,
        "line-height": node.lineHeight, color: node.color, visibility: node.visibility },
    }];
  }));
  return { ...rest, viewport: { width: viewport.width, height: viewport.height, dpr: viewport.devicePixelRatio }, nodes };
}

export function observedSelectors(entry, step) {
  return [...new Set([...(step.observe ?? entry.observe), step.expect.selector, step.changes].filter(Boolean))];
}

export function visible(target, viewport) {
  const { x, y, width, height } = target.rect;
  return width > 0 && height > 0 && x + width > 0 && y + height > 0 && x < viewport.width && y < viewport.height;
}

export function checkpointError(state, step, previous, viewport) {
  const target = state.nodes[step.expect.selector];
  if (target == null) return "Missing " + step.expect.selector;
  if (step.expect.nonempty && !target.text?.trim()) return "Empty text in " + step.expect.selector;
  if (step.expect.text !== undefined && !target.text.includes(step.expect.text)) return "Unexpected text in " + step.expect.selector;
  if (step.expect.storage !== undefined && state.stored !== true) return "The updated value has not reached localStorage";
  for (const selector of step.expect.images ?? []) {
    if (state.images?.find((image) => image.selector === selector)?.state !== "loaded") {
      return "The expected image has not loaded: " + selector;
    }
  }
  if (step.expect.visible && (!visible(target, viewport) || target.style.visibility === "hidden")) {
    return "Outside the visible viewport: " + step.expect.selector;
  }
  if (step.urlSuffix !== undefined && !state.url.endsWith(step.urlSuffix)) return "Navigation target was not reached";
  if (step.minScrollY !== undefined && state.scrollY < step.minScrollY) return "Document did not scroll";
  if (step.changes !== undefined && state.nodes[step.changes]?.text === previous?.nodes[step.changes]?.text) {
    return "Content was not refreshed: " + step.changes;
  }
  return null;
}

export function checkpointPixelError(png, step, viewport) {
  const expected = step.expect.pixels;
  if (expected === undefined) return null;
  const { width, height, data } = decodePng(png);
  for (const { x, y, rgb } of expected) {
    if (!Array.isArray(rgb) || rgb.length !== 3 || !rgb.every(channel => Number.isInteger(channel) && channel >= 0 && channel <= 255)) {
      throw new Error(`Invalid checkpoint RGB at ${x},${y}`);
    }
    const deviceX = Math.floor(x * viewport.devicePixelRatio);
    const deviceY = Math.floor(y * viewport.devicePixelRatio);
    if (!(deviceX >= 0 && deviceX < width && deviceY >= 0 && deviceY < height)) {
      throw new Error(`Checkpoint pixel lies outside the capture at ${x},${y}`);
    }
    const offset = 4 * (deviceY * width + deviceX);
    const actual = [...data.subarray(offset, offset + 3)];
    if (actual.some((channel, index) => Math.abs(channel - rgb[index]) > 4)) {
      return `Expected pixel ${rgb.join(",")} at ${x},${y}. Observed ${actual.join(",")}`;
    }
  }
  return null;
}
