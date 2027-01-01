import { coerceGuestString } from "@browser-engine/guest";

interface Length {
  value: number;
  unit: "px" | "%";
}

export class IntersectionMargin {
  readonly text: string;
  readonly #values: readonly [Length, Length, Length, Length];

  constructor(value: unknown) {
    const input = value === undefined ? "" : coerceGuestString(value).trim();
    const parts = (input || "0px").split(/[\t\n\f\r ]+/);
    if (parts.length > 4) throw new DOMException("Expected one to four margins", "SyntaxError");
    const lengths = parts.map((item): Length => {
      const match = /^([+-]?(?:[0-9]*\.)?[0-9]+(?:e[+-]?[0-9]+)?)(px|%)$/i.exec(item);
      if (!match || !Number.isFinite(Number(match[1]))) throw new DOMException("Expected a pixel length or percentage", "SyntaxError");
      return { value: Number(match[1]), unit: match[2] === "%" ? "%" : "px" };
    });
    const [top, right = top, bottom = top, left = right] = lengths;
    this.#values = [top!, right!, bottom!, left!];
    this.text = this.#values.map(item => String(item.value) + item.unit).join(" ");
  }

  resolve(width: number): readonly [number, number, number, number] {
    const px = (v: Length): number => v.unit === "%" ? width * v.value / 100 : v.value;
    const [t, r, b, l] = this.#values;
    return [px(t), px(r), px(b), px(l)];
  }
}
