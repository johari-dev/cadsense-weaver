/** Units and constants Onshape accepts in an expression, in the spellings it documents. */
const WORDS = new Set(
  `mm cm m in ft yd millimeter millimeters centimeter centimeters meter meters inch inches foot feet
   yard yards deg degree degrees rad radian radians g kg gram grams kilogram kilograms oz ounce ounces
   lb pound pounds N newton newtons lbf kgf Pa kPa MPa GPa pascal psi ksi s sec second seconds min
   minute minutes hr hour hours unitless PI true false undefined`.split(/\s+/),
);
/** Meters in each length unit. */
export const METERS: ReadonlyMap<string, number> = new Map(
  (
    [
      [["mm", "millimeter", "millimeters"], 0.001],
      [["cm", "centimeter", "centimeters"], 0.01],
      [["m", "meter", "meters"], 1],
      [["in", "inch", "inches"], 0.0254],
      [["ft", "foot", "feet"], 0.3048],
      [["yd", "yard", "yards"], 0.9144],
    ] as const
  ).flatMap(([names, meters]) => names.map((name) => [name, meters] as const)),
);
const TOKEN =
  /\s*(?:(?<number>(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?)|#(?<variable>[\p{L}_][\p{L}\p{N}_]*)|(?<word>[A-Za-z_]\w*)|(?<string>"(?:[^"\\]|\\.)*")|(?<operator>&&|\|\||\?\?|==|!=|<=|>=|[-+*/%^~<>!?:.,()[\]]))/uy;
const CLOSES: Readonly<Record<string, string>> = { ")": "(", "]": "[" };

export interface ParsedExpression {
  readonly variables: ReadonlyArray<string>;
  /** Why it does not parse, or null when it does. */
  readonly problem: string | null;
}

/**
 * Reads what Onshape accepts in a number field, such as `#width / 2 + 3 mm`. It decides only whether
 * the text is well formed: units are not checked against the input they are for.
 */
export const parseExpression = (text: string): ParsedExpression => {
  const variables: Array<string> = [];
  const open: Array<string> = [];
  const fail = (problem: string): ParsedExpression => ({ variables, problem });
  /** What the last token left behind: a finished value, or a need for one. */
  let last: "start" | "operator" | "value" | "member" = "start";
  let previous = "";
  /** Whether a number may follow the last token: `3 ft 2 in` and `1 1/2 in`, but not `2 2 mm`. */
  const continues = (at: number) =>
    WORDS.has(previous) || (/^\d+$/.test(previous) && /^\s+\d+\s*\/\s*\d/.test(text.slice(at)));
  const end = text.trimEnd().length;
  if (end === 0) return fail("it is empty");

  TOKEN.lastIndex = 0;
  while (TOKEN.lastIndex < end) {
    const at = TOKEN.lastIndex;
    const groups = TOKEN.exec(text)?.groups;
    if (!groups) return fail(`"${text.slice(at).trim()}" cannot be read`);
    const { number, variable, word, string, operator } = groups;
    if (operator === undefined) {
      const isCall = word !== undefined && /^\s*\(/.test(text.slice(TOKEN.lastIndex));
      const isUnit = word !== undefined && !isCall;
      if (last === "member") {
        if (word === undefined) return fail('a name must follow "."');
      } else if (last === "value" && !isUnit && !(number !== undefined && continues(at))) {
        return fail(
          `an operator is missing before "${(variable ? "#" : "") + (number ?? variable ?? word ?? string)}"`,
        );
      } else if (isUnit && !WORDS.has(word)) {
        return fail(`"${word}" is not a unit; a variable is written #${word}`);
      }
      if (variable !== undefined) variables.push(variable);
      last = "value";
      previous = number ?? word ?? "";
      continue;
    }
    previous = operator;
    if (operator === "(" || operator === "[") {
      if (operator === "[" && last !== "value") return fail('"[" must follow a value');
      open.push(operator);
      last = "start";
    } else if (operator === ")" || operator === "]") {
      const emptyCall =
        last === "start" &&
        operator === ")" &&
        /\w\s*\(\s*\)$/.test(text.slice(0, TOKEN.lastIndex));
      if (open.pop() !== CLOSES[operator]) return fail(`"${operator}" has no opening bracket`);
      if (last !== "value" && !emptyCall) return fail(`a value is missing before "${operator}"`);
      last = "value";
    } else if (operator === ".") {
      if (last !== "value") return fail('a value is missing before "."');
      last = "member";
    } else if (last === "value" ? operator === "!" : !["-", "+", "!"].includes(operator)) {
      return fail(
        operator === "!"
          ? 'an operator is missing before "!"'
          : `a value is missing before "${operator}"`,
      );
    } else if (operator === "," && !["(", "["].includes(open.at(-1) ?? "")) {
      return fail('"," is only allowed between the arguments of a function');
    } else {
      if (operator === "?") open.push(operator);
      if (operator === ":" && open.pop() !== "?") return fail('":" has no "?" before it');
      last = "operator";
    }
  }
  const unclosed = open.at(-1);
  if (unclosed !== undefined)
    return fail(unclosed === "?" ? '"?" has no ":" after it' : `"${unclosed}" is never closed`);
  return last === "value"
    ? { variables, problem: null }
    : fail("it ends where a value is expected");
};

interface Quantity {
  readonly value: number;
  /** 0 for a plain number, 1 for a length, 2 for an area. */
  readonly power: number;
}

/** Longer ones are not worth reading, and could nest too deep to. */
const MAX_LENGTH_TEXT = 500;

/** Bounded arithmetic on lengths and counts. Keep units through intermediate areas and ratios. */
export const quantityOf = (
  text: string,
  variables: ReadonlyMap<string, number>,
  counts?: ReadonlyMap<string, number>,
): Quantity | null => {
  if (text.length > MAX_LENGTH_TEXT) return null;
  const tokens = [...text.trim().matchAll(new RegExp(TOKEN.source, "guy"))];
  if (tokens.map(([token]) => token).join("") !== text.trim()) return null;
  let at = 0;
  const take = (...operators: ReadonlyArray<string>) => {
    const operator = tokens[at]?.groups?.operator;
    if (operator === undefined || !operators.includes(operator)) return null;
    at += 1;
    return operator;
  };
  const unit = () => {
    const meters = METERS.get(tokens[at]?.groups?.word ?? "");
    if (meters !== undefined) at += 1;
    return meters;
  };
  const raised = (base: Quantity): Quantity | null => {
    if (!Number.isFinite(base.value)) return null;
    if (!take("^")) return base;
    const exponent = Number(tokens[at++]?.groups?.number);
    if (!Number.isSafeInteger(exponent) || exponent > 8) return null;
    const value = base.value ** exponent;
    const power = base.power * exponent;
    return Number.isFinite(value) && Number.isSafeInteger(power) ? { value, power } : null;
  };
  const operand = (): Quantity | null => {
    if (take("-")) {
      const inner = operand();
      return inner && { ...inner, value: -inner.value };
    }
    const word = tokens[at]?.groups?.word;
    if (word === "sqrt" || word === "floor" || word === "ceil") {
      at++;
      if (!take("(")) return null;
      const inner = sum();
      if (!take(")") || !inner || inner.power % 2 !== 0) return null;
      if (word === "sqrt")
        return inner.value < 0
          ? null
          : withUnit({ value: Math.sqrt(inner.value), power: inner.power / 2 });
      return inner.power === 0 ? withUnit({ value: Math[word](inner.value), power: 0 }) : null;
    }
    if (take("(")) {
      const inner = sum();
      return take(")") ? withUnit(inner) : null;
    }
    const alone = unit();
    if (alone !== undefined) return raised({ value: alone, power: 1 });
    const { number, variable } = tokens[at++]?.groups ?? {};
    if (word === "PI") return raised({ value: Math.PI, power: 0 });
    if (number !== undefined) return withUnit({ value: Number(number), power: 0 });
    if (!variable) return null;
    const value = variables.get(variable);
    if (value !== undefined) return raised({ value, power: 1 });
    const count = counts?.get(variable);
    return count === undefined ? null : raised({ value: count, power: 0 });
  };
  const withUnit = (quantity: Quantity | null): Quantity | null => {
    const meters = unit();
    if (!quantity || !Number.isFinite(quantity.value)) return null;
    if (meters === undefined) return raised(quantity);
    // As in FeatureScript, 4 mm^2 means 4 * (mm^2).
    const factor = raised({ value: meters, power: 1 });
    if (!factor) return null;
    const value = quantity.value * factor.value;
    return Number.isFinite(value) ? { value, power: quantity.power + factor.power } : null;
  };
  const product = () => {
    let left = operand();
    for (let sign = take("*", "/"); sign !== null; sign = take("*", "/")) {
      const right = operand();
      if (!left || !right || (sign === "/" && right.value === 0)) return null;
      left =
        sign === "*"
          ? { value: left.value * right.value, power: left.power + right.power }
          : { value: left.value / right.value, power: left.power - right.power };
      if (!Number.isFinite(left.value) || !Number.isSafeInteger(left.power)) return null;
    }
    return left;
  };
  const sum = (): Quantity | null => {
    let left = product();
    for (let sign = take("+", "-"); sign !== null; sign = take("+", "-")) {
      const right = product();
      if (!left || !right || left.power !== right.power) return null;
      left = { power: left.power, value: left.value + (sign === "+" ? right.value : -right.value) };
      if (!Number.isFinite(left.value)) return null;
    }
    return left;
  };
  const result = sum();
  return result && at === tokens.length && Number.isFinite(result.value) ? result : null;
};

/** A length in meters, or null if its value or units are unknown. */
export const lengthOf = (text: string, variables: ReadonlyMap<string, number>): number | null => {
  const result = quantityOf(text, variables);
  return result?.power === 1 ? result.value : null;
};
