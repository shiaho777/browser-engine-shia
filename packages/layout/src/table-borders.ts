import { px } from "@browser-engine/ir";
import type { BorderSide, Color, ComputedStyle, Edges, NodeId, Px } from "@browser-engine/ir";

type TableEdge = keyof Edges<Px>;

export interface TableBorderArea {
  readonly node: NodeId;
  readonly row: number;
  readonly col: number;
  readonly rows: number;
  readonly cols: number;
  readonly style: ComputedStyle | null;
}

interface ResolvedBorder {
  readonly side: BorderSide;
  readonly precedence: number;
}

interface TableBorderTrack extends ResolvedBorder {
  readonly line: number;
  readonly segment: number;
  readonly source: { readonly node: NodeId; readonly edge: TableEdge };
}

const edgeNames = { top: "Top", right: "Right", bottom: "Bottom", left: "Left" } as const;
const stylePrecedence = ["none", "inset", "groove", "outset", "ridge", "dotted", "dashed", "solid", "double", "hidden"];
const hidden = stylePrecedence.length - 1;

function readSide(style: ComputedStyle, edge: TableEdge): ResolvedBorder | null {
  const name = edgeNames[edge];
  const longhand = style[`border${name}Style`];
  const shorthand = style["border"] as Edges<BorderSide> | undefined;
  const keyword = typeof longhand === "string" && longhand !== "none" ? longhand :
    shorthand?.[edge]?.style ?? style["borderStyle"];
  const precedence = typeof keyword === "string" ? stylePrecedence.indexOf(keyword) : -1;
  if (precedence <= 0) return null;
  const rawWidth = style[`border${name}Width`];
  const width = typeof rawWidth === "number" && rawWidth > 0 ? rawWidth :
    shorthand?.[edge]?.width ?? (style["borderWidth"] as Edges<Px> | undefined)?.[edge] ?? 0;
  if (width <= 0 && precedence !== hidden) return null;
  const rawColor = style[`border${name}Color`] as Color | undefined;
  const color = rawColor ?? shorthand?.[edge]?.color ?? style.color;
  const paint = keyword === "dotted" || keyword === "dashed" || keyword === "double" ? keyword : "solid";
  return { side: { width: px(precedence === hidden ? 0 : width), style: paint, color }, precedence };
}

const compareBorders = (a: ResolvedBorder, b: ResolvedBorder): number => {
  if (a.precedence === hidden || b.precedence === hidden) return a.precedence - b.precedence;
  return a.side.width - b.side.width || a.precedence - b.precedence;
};

export function resolveTableBorders(
  cells: readonly TableBorderArea[],
  structures: readonly TableBorderArea[],
  table: TableBorderArea,
  cellAt: (row: number, col: number) => number | undefined,
  rtl: boolean,
): { insets: readonly Edges<Px>[]; outer: Edges<Px>; horizontal: readonly TableBorderTrack[]; vertical: readonly TableBorderTrack[] } {
  const horizontal = new Map<number, TableBorderTrack>();
  const vertical = new Map<number, TableBorderTrack>();
  const add = (axis: "horizontal" | "vertical", line: number, start: number, end: number, area: TableBorderArea, side: TableEdge): void => {
    const edge = area.style === null ? null : readSide(area.style, side);
    if (edge === null) return;
    const acrossRows = axis === "horizontal";
    const tracks = acrossRows ? horizontal : vertical;
    const count = acrossRows ? table.cols : table.rows;
    for (let segment = start; segment < end; segment += 1) {
      const before = acrossRows ? cellAt(line - 1, segment) : cellAt(segment, line - 1);
      const after = acrossRows ? cellAt(line, segment) : cellAt(segment, line);
      if (before !== undefined && before === after) continue;
      const key = line * count + segment;
      const old = tracks.get(key);
      if (old === undefined || compareBorders(edge, old) > 0) tracks.set(key, { ...edge, line, segment, source: { node: area.node, edge: side } });
    }
  };
  for (const area of [...cells, ...structures, table]) {
    if (area.style === null) continue;
    const { row, col, rows, cols } = area;
    add("horizontal", row, col, col + cols, area, "top");
    add("horizontal", row + rows, col, col + cols, area, "bottom");
    add("vertical", col, row, row + rows, area, rtl ? "right" : "left");
    add("vertical", col + cols, row, row + rows, area, rtl ? "left" : "right");
  }
  const halfWidth = (tracks: ReadonlyMap<number, TableBorderTrack>, stride: number, line: number, start: number, end: number): Px => {
    let width = 0;
    for (let i = start; i < end; i += 1) width = Math.max(width, tracks.get(line * stride + i)?.side.width ?? 0);
    return px(width / 2);
  };
  const insetsOf = ({ row, col, rows, cols }: TableBorderArea): Edges<Px> => {
    const start = halfWidth(vertical, table.rows, col, row, row + rows);
    const end = halfWidth(vertical, table.rows, col + cols, row, row + rows);
    return {
      top: halfWidth(horizontal, table.cols, row, col, col + cols),
      right: rtl ? start : end,
      bottom: halfWidth(horizontal, table.cols, row + rows, col, col + cols),
      left: rtl ? end : start,
    };
  };
  const visible = (tracks: ReadonlyMap<number, TableBorderTrack>): TableBorderTrack[] =>
    [...tracks.values()].filter((edge) => edge.side.width > 0).sort(compareBorders);
  return { insets: cells.map(insetsOf), outer: insetsOf(table), horizontal: visible(horizontal), vertical: visible(vertical) };
}
