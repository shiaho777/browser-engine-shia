import { IDENTITY_MATRIX, mulMatrix, originRelativeMatrix, SVG_NAMESPACE } from "@browser-engine/ir";
import type { DomNode, Matrix, Rect } from "@browser-engine/ir";

const numberToken = "[+-]?(?:\\d+(?:\\.\\d*)?|\\.\\d+)(?:[Ee][+-]?\\d+)?";
const lengthPattern = new RegExp(`^(${numberToken})(%|px)?$`);

export function svgLength(value: string | undefined): { value: number; unit: "" | "%" | "px" } | undefined {
  const match = lengthPattern.exec(value?.trim() ?? "");
  if (match === null || !Number.isFinite(Number(match[1]))) return undefined;
  return { value: Number(match[1]), unit: (match[2] ?? "") as "" | "%" | "px" };
}

export function svgViewBox(node: DomNode): [number, number, number, number] | undefined {
  const raw = node.attrs?.get("viewBox") ?? node.attrs?.get("viewbox");
  const values = raw?.trim().split(/[\s,]+/).map(Number);
  if (values?.length !== 4 || values.some((value) => !Number.isFinite(value)) || values[2]! <= 0 || values[3]! <= 0) {
    return undefined;
  }
  return values as [number, number, number, number];
}

export function svgViewport(node: DomNode, box: Rect): { width: number; height: number; transform: Matrix } {
  const viewBox = svgViewBox(node);
  if (viewBox === undefined) {
    return { width: box.width, height: box.height, transform: [1, 0, 0, 1, box.x, box.y] };
  }
  const [left, top, width, height] = viewBox;
  const aspect = node.attrs?.get("preserveAspectRatio") ?? node.attrs?.get("preserveaspectratio") ?? "";
  const [align, fit] = aspect.trim().replace(/^defer\s+/, "").split(/\s+/);
  let sx = box.width / width;
  let sy = box.height / height;
  let x = box.x as number;
  let y = box.y as number;
  if (align !== "none") {
    sx = sy = fit === "slice" ? Math.max(sx, sy) : Math.min(sx, sy);
    const match = /^x(Min|Mid|Max)Y(Min|Mid|Max)$/.exec(align ?? "");
    const fraction = (axis: string | undefined): number => axis === "Min" ? 0 : axis === "Max" ? 1 : 0.5;
    x += (box.width - width * sx) * fraction(match?.[1]);
    y += (box.height - height * sy) * fraction(match?.[2]);
  }
  return { width, height, transform: [sx, 0, 0, sy, x - left * sx, y - top * sy] };
}

export function svgTransform(node: DomNode): Matrix {
  const raw = node.attrs?.get("transform");
  if (node.namespaceURI !== SVG_NAMESPACE || raw === undefined) return IDENTITY_MATRIX;
  const pattern = /(matrix|translate|scale|rotate|skewX|skewY)\(([^()]*)\)/g;
  if (raw.replace(pattern, "").replace(/[\s,]/g, "") !== "") return IDENTITY_MATRIX;
  let matrix = IDENTITY_MATRIX;
  for (const [, method, parameters] of raw.matchAll(pattern)) {
    const values = parameters!.trim().split(/[\s,]+/).map(Number);
    if (values.some((value) => !Number.isFinite(value))) return IDENTITY_MATRIX;
    const [x = 0, y = 0, z = 0] = values;
    const count = values.length;
    let next: Matrix;
    if (method === "matrix" && count === 6) next = values as unknown as Matrix;
    else if (method === "translate" && count <= 2) next = [1, 0, 0, 1, x, y];
    else if (method === "scale" && count <= 2) next = [x, 0, 0, count === 1 ? x : y, 0, 0];
    else if (method === "rotate" && (count === 1 || count === 3)) {
      const angle = x * Math.PI / 180;
      const sin = Math.sin(angle);
      const cos = Math.cos(angle);
      next = originRelativeMatrix([cos, sin, -sin, cos, 0, 0], { x: y, y: z });
    } else if (method === "skewX" && count === 1) next = [1, 0, Math.tan(x * Math.PI / 180), 1, 0, 0];
    else if (method === "skewY" && count === 1) next = [1, Math.tan(x * Math.PI / 180), 0, 1, 0, 0];
    else return IDENTITY_MATRIX;
    matrix = mulMatrix(matrix, next);
  }
  return matrix;
}
