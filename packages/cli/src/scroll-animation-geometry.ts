import { evaluateCalc, type SpecifiedLength } from "@browser-engine/ir";
import { isSpecifiedCalc, isSpecifiedLength, parseLength } from "@browser-engine/generator";

interface TimelineLengthContext {
  readonly zoom: number;
  readonly fontSize: number;
  readonly rootFontSize: number;
  readonly width: number;
  readonly height: number;
}

export function timelineLength(input: string, basis: number, context: TimelineLengthContext): number | null {
  const length = parseLength(input);
  if (!length.ok) return null;
  const resolve = (value: number, unit: SpecifiedLength["unit"]): number | null => {
    switch (unit) {
      case "%": return value * basis / 100;
      case "em": return value * context.fontSize * context.zoom;
      case "rem": return value * context.rootFontSize * context.zoom;
      case "vw": return value * context.width / 100;
      case "vh": return value * context.height / 100;
      case "vmin": return value * Math.min(context.width, context.height) / 100;
      case "vmax": return value * Math.max(context.width, context.height) / 100;
      default: return null;
    }
  };
  if (isSpecifiedCalc(length.value)) {
    const value = evaluateCalc(length.value.ast, (size, unit) => {
      const result = resolve(size, unit);
      return result === null ? null : result / context.zoom;
    });
    return value === null ? null : value * context.zoom;
  }
  if (isSpecifiedLength(length.value)) return resolve(length.value.value, length.value.unit);
  return length.value * context.zoom;
}

type Interval = readonly [number, number];
export interface TimelineGeometry {
  readonly offset: number;
  readonly maximum: number;
  readonly context: TimelineLengthContext;
  readonly view?: { readonly firstEntering: number; readonly lastEntering: number; readonly firstExiting: number; readonly lastExiting: number };
}

export function timelineBoundary(input: string, isEnd: boolean, geometry: TimelineGeometry): number | null {
  const { maximum, view, context } = geometry;
  const cover: Interval = view === undefined ? [0, maximum] : [view.firstEntering, view.lastExiting];
  const contain: Interval = view === undefined ? cover :
    [Math.min(view.lastEntering, view.firstExiting), Math.max(view.lastEntering, view.firstExiting)];
  if (input === "normal") return isEnd ? cover[1] : cover[0];
  const range = /^(cover|contain|entry(?:-crossing)?|exit(?:-crossing)?|scroll)(?:\s+(.*))?$/.exec(input);
  let interval = cover;
  switch (range?.[1]) {
    case "scroll": interval = [0, maximum]; break;
    case "contain": interval = contain; break;
    case "entry": interval = [cover[0], contain[0]]; break;
    case "exit": interval = [contain[1], cover[1]]; break;
    case "entry-crossing": interval = [cover[0], view?.lastEntering ?? maximum]; break;
    case "exit-crossing": interval = [view?.firstExiting ?? 0, cover[1]]; break;
  }
  const length = range === null ? input : range[2];
  if (length === undefined) return isEnd ? interval[1] : interval[0];
  const pixels = timelineLength(length, interval[1] - interval[0], context);
  return pixels === null ? null : interval[0] + pixels;
}
