import { METERS } from "./expression.ts";

/**
 * A length in a step, in mm: what it is now, and how Onshape is told, so that it follows its variables. Bare
 * numbers are mm, also beside variables: `#width - 10` becomes `#width - 10 mm`.
 */
export interface Formula {
  readonly text: string;
  readonly mm: number;
  /** A number that follows nothing. */
  readonly isPlain: boolean;
}

const numberText = (value: number) => String(Number(value.toPrecision(10)));
export const plain = (mm: number): Formula => ({ text: `${numberText(mm)} mm`, mm, isPlain: true });

const TOKEN = /\s*(?:(\d+\.?\d*|\.\d+)|(#\w+)|([a-z]+)|([-+*/()]))/iy;

/** Part of a formula. A `length` has a unit already, and everything else is a mere number. */
interface Term {
  readonly text: string;
  readonly value: number;
  readonly isLength: boolean;
  readonly isPlain: boolean;
  /** A sum needs brackets inside a product, and a product behind a division. */
  readonly kind: "one" | "product" | "sum";
}

/** Reads a length. `lengths` has the variables in meters. Throws a message for the agent. */
export const readFormula = (
  text: string,
  lengths: ReadonlyMap<string, number>,
  missing?: (name: string) => string,
): Formula => {
  const tokens: Array<string> = [];
  for (TOKEN.lastIndex = 0; TOKEN.lastIndex < text.trimEnd().length;) {
    const found = TOKEN.exec(text);
    if (found === null) throw new Error(`"${text}" is no length`);
    tokens.push(found[0].trim());
  }
  let at = 0;
  // A second division can turn an infinite divisor back into a finite result.
  const finite = (value: number) => {
    if (!Number.isFinite(value)) throw new Error(`"${text}" is no length`);
    return value;
  };
  const inBrackets = ({ text: one, kind }: Term) => (kind === "sum" ? `(${one})` : one);
  /** Behind an operator, where two signs in a row are hard to read. */
  const behind = (term: Term, operator: string) =>
    term.kind === "sum" ||
    term.text.startsWith("-") ||
    (term.kind === "product" && operator === "/")
      ? `(${term.text})`
      : term.text;
  const asLength = (term: Term): Term =>
    term.isLength
      ? term
      : /^[\d.]+$/.test(term.text)
        ? { ...term, text: `${term.text} mm`, isLength: true }
        : { ...term, text: `${inBrackets(term)} * 1 mm`, isLength: true, kind: "product" };
  const factor = (): Term => {
    const token = tokens[at++];
    if (token === "-") {
      const term = factor();
      return { ...term, text: `-${behind(term, "-")}`, value: -term.value, kind: "product" };
    }
    if (token === "(") {
      const inside = sum();
      if (tokens[at++] !== ")") throw new Error(`a bracket in "${text}" does not close`);
      return inside;
    }
    if (token?.startsWith("#")) {
      const meters = lengths.get(token.slice(1));
      if (meters === undefined)
        throw new Error(
          missing?.(token.slice(1)) ?? `there is no length ${token} before this step`,
        );
      return {
        text: token,
        value: finite(meters * 1000),
        isLength: true,
        isPlain: false,
        kind: "one",
      };
    }
    if (token === "PI")
      return { text: token, value: Math.PI, isLength: false, isPlain: true, kind: "one" };
    if (token === undefined || !/^[\d.]/.test(token)) throw new Error(`"${text}" is no length`);
    const meters = METERS.get(tokens[at] ?? "");
    const written = meters === undefined ? token : `${token} ${tokens[at++]}`;
    return {
      text: written,
      value: finite(Number(token) * (meters === undefined ? 1 : meters * 1000)),
      isLength: meters !== undefined,
      isPlain: true,
      kind: "one",
    };
  };
  const product = (): Term => {
    let left = factor();
    while (tokens[at] === "*" || tokens[at] === "/") {
      const operator = tokens[at++]!;
      const right = factor();
      if (right.isLength && (left.isLength || operator === "/"))
        throw new Error(`"${text}" is no length, because it multiplies or divides by one`);
      left = {
        text: `${inBrackets(left)} ${operator} ${behind(right, operator)}`,
        value: finite(operator === "*" ? left.value * right.value : left.value / right.value),
        isLength: left.isLength || right.isLength,
        isPlain: left.isPlain && right.isPlain,
        kind: "product",
      };
    }
    return left;
  };
  const sum = (): Term => {
    let left = product();
    while (tokens[at] === "+" || tokens[at] === "-") {
      const operator = tokens[at++]!;
      const right = product();
      const isLength = left.isLength || right.isLength;
      const [one, other] = isLength ? [asLength(left), asLength(right)] : [left, right];
      left = {
        text: `${one.text} ${operator} ${behind(other, operator)}`,
        value: finite(operator === "+" ? one.value + other.value : one.value - other.value),
        isLength,
        isPlain: one.isPlain && other.isPlain,
        kind: "sum",
      };
    }
    return left;
  };
  const read = asLength(sum());
  if (at < tokens.length) throw new Error(`"${text}" is no length`);
  return read.isPlain ? plain(read.value) : { text: read.text, mm: read.value, isPlain: false };
};

const isSum = ({ text, isPlain }: Formula) => !isPlain && / [-+] /.test(text);
/** Behind a plus or a minus, where only a bare term can stand by itself. */
const behind = (formula: Formula) =>
  isSum(formula) || formula.text.startsWith("-") ? `(${formula.text})` : formula.text;
export const plus = (a: Formula, b: Formula): Formula => {
  const mm = a.mm + b.mm;
  if (a.isPlain && b.isPlain) return plain(mm);
  if (a.isPlain && a.mm === 0) return b;
  if (b.isPlain && b.mm === 0) return a;
  return b.isPlain && b.mm < 0
    ? { text: `${a.text} - ${plain(-b.mm).text}`, mm, isPlain: false }
    : { text: `${a.text} + ${behind(b)}`, mm, isPlain: false };
};
/** `by` is a mere number. */
export const times = (a: Formula, by: number): Formula => {
  if (a.isPlain || by === 0) return plain(a.mm * by);
  if (by === 1) return a;
  const number = by < 0 ? `(${numberText(by)})` : numberText(by);
  return {
    text: `${isSum(a) ? `(${a.text})` : a.text} * ${number}`,
    mm: a.mm * by,
    isPlain: false,
  };
};
/** The text inside `-(…)` when the brackets hold all of it. */
const insideMinus = (text: string) => {
  if (!text.startsWith("-(") || !text.endsWith(")")) return null;
  const inside = text.slice(2, -1);
  let open = 0;
  for (const one of inside) {
    open += one === "(" ? 1 : one === ")" ? -1 : 0;
    if (open < 0) return null;
  }
  return inside;
};
export const minus = (a: Formula, b: Formula): Formula => {
  if (b.isPlain) return plus(a, plain(-b.mm));
  const mm = a.mm - b.mm;
  if (!a.isPlain || a.mm !== 0) return { text: `${a.text} - ${behind(b)}`, mm, isPlain: false };
  // Two signs in a row are none.
  const text =
    insideMinus(b.text) ?? (/^-[^-+]*$/.test(b.text) ? b.text.slice(1) : `-${behind(b)}`);
  return { text, mm, isPlain: false };
};
