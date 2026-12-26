import {
  type CadVariable,
  readExpression,
  type ExpressionToken,
  sizesOf,
  type VariableSource,
  variablesOf,
} from "./cadFeatures";
import { sharedValue } from "./sharedSizes";

/** A number in meters and radians, with how often each is multiplied into it. */
interface Quantity {
  readonly value: number;
  readonly lengths: number;
  readonly angles: number;
}
const plain = (value: number): Quantity => ({ value, lengths: 0, angles: 0 });
const length = (value: number): Quantity => ({ value, lengths: 1, angles: 0 });
const angle = (value: number): Quantity => ({ value, lengths: 0, angles: 1 });

const UNITS: Readonly<Record<string, Quantity>> = {
  mm: length(0.001),
  millimeter: length(0.001),
  cm: length(0.01),
  centimeter: length(0.01),
  m: length(1),
  meter: length(1),
  in: length(0.0254),
  inch: length(0.0254),
  ft: length(0.3048),
  foot: length(0.3048),
  yd: length(0.9144),
  yard: length(0.9144),
  mil: length(0.0000254),
  deg: angle(Math.PI / 180),
  degree: angle(Math.PI / 180),
  rad: angle(1),
  radian: angle(1),
};

/** Sums and products with brackets. Null for anything else, such as a power or a function. */
const calculate = (
  tokens: ReadonlyArray<ExpressionToken>,
  variable: (name: string) => Quantity | null,
): Quantity | null => {
  let at = 0;
  const take = (...others: ReadonlyArray<string>) => {
    const { other } = tokens[at] ?? {};
    if (other === undefined || !others.includes(other)) return null;
    at += 1;
    return other;
  };
  const times = (a: Quantity, b: Quantity, sign: 1 | -1): Quantity => ({
    value: sign === 1 ? a.value * b.value : a.value / b.value,
    lengths: a.lengths + sign * b.lengths,
    angles: a.angles + sign * b.angles,
  });

  const amount = (): Quantity | null => {
    if (take("+")) return amount();
    if (take("-")) {
      const next = amount();
      return next && { ...next, value: -next.value };
    }
    const token = tokens[at++];
    let read: Quantity | null = null;
    if (token?.number !== undefined) read = plain(Number(token.number));
    else if (token?.unit !== undefined) return UNITS[token.unit.toLowerCase()] ?? null;
    else if (token?.value !== undefined) {
      return token.value.startsWith("#") ? variable(token.value.slice(1)) : plain(Math.PI);
    } else if (token?.open?.trim() === "(") {
      read = sum();
      if (take(")") === null) return null;
    }
    return read;
  };
  /** The unit right after a number or bracket, as in `3 mm`. */
  const unitHere = (): Quantity | null => {
    const unit = tokens[at]?.unit;
    if (unit === undefined) return plain(1);
    at += 1;
    return UNITS[unit.toLowerCase()] ?? null;
  };
  const product = (): Quantity | null => {
    const first = amount();
    const firstUnit = unitHere();
    let total = first && firstUnit && times(first, firstUnit, 1);
    for (let sign = take("*", "/"); total && sign; sign = take("*", "/")) {
      const next = amount();
      const unit = unitHere();
      if (!next || !unit) return null;
      const hasUnit = unit.lengths + unit.angles > 0;
      const isPlain = total.lengths === 0 && total.angles === 0;
      // `3/8 in` can only mean three eighths of an inch. `12 mm / 2 mm` can be read in two ways.
      if (sign === "/" && hasUnit && !isPlain) return null;
      total = times(times(total, next, sign === "*" ? 1 : -1), unit, 1);
    }
    return total;
  };
  const sum = (): Quantity | null => {
    let total = product();
    for (let sign = take("+", "-"); total && sign; sign = take("+", "-")) {
      const next = product();
      const isSameKind = next?.lengths === total.lengths && next.angles === total.angles;
      total = isSameKind
        ? { ...total, value: total.value + (sign === "+" ? next.value : -next.value) }
        : null;
    }
    return total;
  };
  const result = sum();
  return at === tokens.length ? result : null;
};

/** What a size in a Variable Studio comes to. Its formula means the rows above it and nothing of the part. */
const quantityIn = (
  draft: VariableSource,
  studio: NonNullable<CadVariable["studio"]>,
  name: string,
): Quantity | null => {
  const { variables = [] } =
    draft.variableStudios.find(({ elementId }) => elementId === studio) ?? {};
  const at = variables.findLastIndex((row) => row.name === name);
  const isAbove = (other: string) => variables.findLastIndex((row) => row.name === other) < at;
  const tokens = readExpression(sharedValue(draft, studio, name) ?? "");
  return (
    tokens &&
    calculate(tokens, (other) => (isAbove(other) ? quantityIn(draft, studio, other) : null))
  );
};

const quantityOf = (expression: string, draft: VariableSource, above: number): Quantity | null => {
  const tokens = readExpression(expression);
  return (
    tokens &&
    calculate(tokens, (name) => {
      const own = draft.workingFeatures.findLastIndex(
        (feature, index) =>
          index < above &&
          feature.suppressed !== true &&
          variablesOf({ ...draft, workingFeatures: [feature], variableTables: [] }).some(
            (each) => each.name === name && each.featureId !== null,
          ),
      );
      if (own !== -1) {
        const [size] = sizesOf(draft.workingFeatures[own]!).sizes;
        return size === undefined ? null : quantityOf(size.expression, draft, own);
      }
      const shared = variablesOf(draft).filter(
        (each) => each.name === name && each.featureId === null,
      );
      // With nothing above it, a table's variable can only use plain numbers here.
      const [only] = shared;
      if (only === undefined || shared.length > 1 || only.evaluated === null) return null;
      return only.studio === null
        ? quantityOf(only.evaluated, draft, 0)
        : quantityIn(draft, only.studio, name);
    })
  );
};

/**
 * What a size comes to in meters or radians, for drawing only: Onshape evaluates every expression
 * itself. `above` is how many features count as defined before it. Null unless it is certain.
 */
export const evaluateSize = (
  expression: string,
  draft: VariableSource,
  above: number,
  kind: "length" | "angle",
): number | null => {
  const found = quantityOf(expression, draft, above);
  const isKind =
    found?.lengths === (kind === "length" ? 1 : 0) && found.angles === 1 - found.lengths;
  return isKind && Number.isFinite(found.value) ? found.value : null;
};
