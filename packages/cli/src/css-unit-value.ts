type Dimension = "length" | "angle" | "time" | "frequency" | "resolution" | "flex" | "percent";

interface UnitDefinition {
  readonly dimension?: Dimension;
  readonly factor?: number;
  readonly suffix: string;
}

const units = new Map<string, UnitDefinition>([
  ["number", { factor: 1, suffix: "" }],
  ["percent", { dimension: "percent", factor: 1, suffix: "%" }],
  ...Object.entries({ px: 1, cm: 96 / 2.54, mm: 96 / 25.4, Q: 96 / 101.6, in: 96, pt: 96 / 72, pc: 16 })
    .map(([unit, factor]): [string, UnitDefinition] => [unit, { dimension: "length", factor, suffix: unit }]),
  ..."em rem ex rex ch rch cap rcap ic ric lh rlh vw vh vi vb vmin vmax svw svh svi svb svmin svmax lvw lvh lvi lvb lvmin lvmax dvw dvh dvi dvb dvmin dvmax cqw cqh cqi cqb cqmin cqmax".split(" ")
    .map((unit): [string, UnitDefinition] => [unit, { dimension: "length", suffix: unit }]),
  ...Object.entries({ deg: 1, grad: .9, rad: 180 / Math.PI, turn: 360 })
    .map(([unit, factor]): [string, UnitDefinition] => [unit, { dimension: "angle", factor, suffix: unit }]),
  ["ms", { dimension: "time", factor: 1, suffix: "ms" }],
  ["s", { dimension: "time", factor: 1000, suffix: "s" }],
  ["Hz", { dimension: "frequency", factor: 1, suffix: "Hz" }],
  ["kHz", { dimension: "frequency", factor: 1000, suffix: "kHz" }],
  ["dpi", { dimension: "resolution", factor: 1, suffix: "dpi" }],
  ["dpcm", { dimension: "resolution", factor: 2.54, suffix: "dpcm" }],
  ["dppx", { dimension: "resolution", factor: 96, suffix: "dppx" }],
  ["fr", { dimension: "flex", factor: 1, suffix: "fr" }],
]);

export interface CSSUnitValueLike {
  value: number;
  readonly unit: string;
  toString(): string;
  type(): Record<string, number>;
  to(unit: string): CSSUnitValueLike;
  equals(...values: unknown[]): boolean;
}

export function cssUnitValues(typeError: (message: string) => Error): {
  readonly CSSUnitValue: new (value: number, unit: string) => CSSUnitValueLike;
  readonly functions: Record<string, (value: number) => CSSUnitValueLike>;
} {
  const normalize = (input: unknown): string => {
    const unit = String(input);
    const lower = unit.toLowerCase();
    const canonical = lower === "q" ? "Q" : lower === "hz" ? "Hz" : lower === "khz" ? "kHz" : lower;
    if (!units.has(canonical)) throw typeError(`Unknown CSS unit: ${unit}`);
    return canonical;
  };
  const finite = (input: unknown): number => {
    const value = Number(input);
    if (!Number.isFinite(value)) throw typeError("Expected a finite CSS numeric value");
    return value === 0 ? 0 : value;
  };
  class CSSUnitValue implements CSSUnitValueLike {
    #value: number;
    readonly #unit: string;

    constructor(value: number, unit: string) {
      this.#value = finite(value);
      this.#unit = normalize(unit);
    }

    get value(): number { return this.#value; }
    set value(value: number) { this.#value = finite(value); }
    get unit(): string { return this.#unit; }
    toString(): string { return `${this.#value}${units.get(this.#unit)!.suffix}`; }
    type(): Record<string, number> {
      const dimension = units.get(this.#unit)!.dimension;
      return dimension === undefined ? {} : { [dimension]: 1 };
    }
    to(unit: string): CSSUnitValue {
      const target = normalize(unit);
      if (target === this.#unit) return new CSSUnitValue(this.#value, target);
      const from = units.get(this.#unit)!;
      const to = units.get(target)!;
      if (from.dimension !== to.dimension || from.factor === undefined || to.factor === undefined) {
        throw typeError(`Cannot convert ${this.#unit} to ${target}`);
      }
      return new CSSUnitValue(this.#value * from.factor / to.factor, target);
    }
    equals(...values: unknown[]): boolean {
      return values.every(value => {
        if (!(value instanceof CSSUnitValue)) return false;
        try { return value.to(this.#unit).value === this.#value; } catch { return false; }
      });
    }
  }
  const functions = Object.fromEntries([...units.keys()].map(unit => [unit, (value: number) => new CSSUnitValue(value, unit)]));
  return { CSSUnitValue, functions };
}
