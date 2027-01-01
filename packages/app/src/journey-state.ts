import type { JourneySnapshot } from "@browser-engine/ipc";

interface JourneyRoot {
  querySelector(selector: string): JourneyElement | null;
}

interface JourneyElement {
  readonly shadowRoot: JourneyRoot | null;
  readonly tagName: string;
  readonly type?: string;
  readonly value?: string;
  readonly textContent: string | null;
  getBoundingClientRect(): { x: number; y: number; width: number; height: number };
}

export interface JourneyWindow {
  readonly document: JourneyRoot & { readonly title: string };
  readonly scrollY: number;
  readonly innerWidth: number;
  readonly innerHeight: number;
  readonly devicePixelRatio: number;
  getComputedStyle(element: JourneyElement): { getPropertyValue(name: string): string };
}

export function readJourneyPage(
  window: JourneyWindow,
  selectors: readonly string[],
): Pick<JourneySnapshot, "title" | "scrollY" | "viewport" | "nodes"> {
  const nodes = [];
  for (const selector of selectors) {
    const element = selector.split(" >>> ").reduce<JourneyElement | null>((current, part, index) =>
      (index === 0 ? window.document : current?.shadowRoot)?.querySelector(part) ?? null, null);
    if (element === null) continue;
    const { x, y, width, height } = element.getBoundingClientRect();
    const style = window.getComputedStyle(element);
    const isControl = ["INPUT", "TEXTAREA", "SELECT"].includes(element.tagName);
    const value = isControl ? (element.type === "password" ? "" : element.value) : element.textContent;
    nodes.push({
      selector, text: String(value ?? "").replace(/\s+/g, " ").trim().slice(0, 180), x, y, width, height,
      display: style.getPropertyValue("display"),
      fontFamily: style.getPropertyValue("font-family"),
      fontSize: style.getPropertyValue("font-size"),
      lineHeight: style.getPropertyValue("line-height"),
      color: style.getPropertyValue("color"),
      visibility: style.getPropertyValue("visibility"),
    });
  }
  return {
    title: window.document.title, scrollY: window.scrollY, nodes,
    viewport: { width: window.innerWidth, height: window.innerHeight, devicePixelRatio: window.devicePixelRatio },
  };
}
